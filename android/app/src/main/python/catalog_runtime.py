"""The complete shared catalog API, owned by Android's private catalog process.

No catalog modules are imported until a catalog is explicitly opened. The
WebView never receives a network exception or an unrestricted native HTTP proxy.
"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import threading
import time

_server = None
_thread = None
_folder = None
_port = None
_token = None


def dependency_probe():
    """Real native operations, also exercised by the packaged Android tests."""
    import cv2
    import numpy as np
    import PIL
    from PIL import Image, features
    import pydantic
    import pydantic_core
    import sqlalchemy
    import fastapi
    import PyZ3950.zoom
    import PyZ3950.ccl
    import pymarc
    import ply
    import hashlib
    import re
    import ssl
    from infrastructure.cover_comparison import compare_images

    class Sample(pydantic.BaseModel):
        title: str
        count: int
    assert Sample(title="Árvíztűrő", count="6").count == 6
    pixels = np.random.default_rng(2406).integers(0, 256, (480, 320, 3), dtype=np.uint8)
    image = Image.fromarray(pixels)
    codecs = []
    for codec in ("PNG", "JPEG", "WEBP"):
        data = io.BytesIO()
        image.save(data, format=codec)
        with Image.open(io.BytesIO(data.getvalue())) as decoded:
            decoded.load()
            assert decoded.size == image.size
        codecs.append(codec)
    comparison = compare_images(image, image.copy())
    assert comparison["state"] == "strong", comparison
    with sqlite3.connect(":memory:") as database:
        database.execute("create table probe (title text)")
        database.execute("insert into probe values (?)", ("Őrzött katalógus",))
        assert database.execute("select title from probe").fetchone()[0] == "Őrzött katalógus"
    assert np.dot(np.array([2, 3]), np.array([4, 5])) == 23
    # Chaquopy supplies the refreshed certifi bundle even when its CPython
    # patch version trails upstream. Check the effective default trust store,
    # not only the presence of a PEM asset in the APK.
    # Chaquopy overrides SSLContext.set_default_verify_paths, not OpenSSL's
    # compiled get_default_verify_paths() result (whose cafile can be None).
    # Match initialize_ssl in the pinned Chaquopy 17.2 runtime, then compare
    # against a default context without explicitly supplying this file.
    from java.android import context
    ca_file = Path(str(context.getFilesDir())) / "chaquopy" / "cacert.pem"
    ca_bytes = ca_file.read_bytes()
    bundled = {hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()
               for pem in re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
                                     ca_bytes.decode("ascii"), re.DOTALL)}
    effective = {hashlib.sha256(der).hexdigest()
                 for der in ssl.create_default_context().get_ca_certs(binary_form=True)}
    return {"python": os.sys.version.split()[0], "opencv": cv2.__version__,
            "numpy": np.__version__, "pillow": PIL.__version__,
            "pydantic": pydantic.__version__, "pydantic_core": pydantic_core.__version__,
            "sqlalchemy": sqlalchemy.__version__, "fastapi": fastapi.__version__,
            "sqlite": sqlite3.sqlite_version, "codecs": codecs,
            "cover_comparison": comparison["state"], "webp": features.check("webp"),
            "pyz3950": True, "pymarc": True, "ply": ply.__version__,
            "openssl": ssl.OPENSSL_VERSION, "ssl_ca_sha256": hashlib.sha256(ca_bytes).hexdigest(),
            "ssl_ca_count": len(effective), "ssl_context_uses_bundle": effective == bundled}


def start(folder: str, resources: str, cache: str) -> str:
    global _server, _thread, _folder, _port, _token
    if _server is not None:
        raise RuntimeError("Close the current catalog before opening another.")
    _folder = Path(folder).resolve(strict=True)
    os.chdir(_folder)
    # Never inherit a hosted server's credentials, .env, paths or configuration.
    for key in list(os.environ):
        if key.startswith("MEDIA_CATALOG_") or key == "ALLOWED_ORIGINS":
            del os.environ[key]
    media = _folder / "media"
    media.mkdir(exist_ok=True)
    logs = _folder / "logs"
    logs.mkdir(exist_ok=True)
    os.environ.update(MEDIA_CATALOG_ENV_FILE="", MEDIA_CATALOG_RESOURCE_DIR=resources,
                      MEDIA_CATALOG_MEDIA_DIR=str(media), MEDIA_CATALOG_LOG_DIR=str(logs),
                      ALLOWED_ORIGINS="https://localhost")
    import uvicorn
    from api.main import app, get_item_repository, get_person_repository, get_item_person_repository
    from fastapi.responses import JSONResponse
    from contextlib import asynccontextmanager

    token = secrets.token_urlsafe(32)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    _port, _token = port, token

    @app.middleware("http")
    async def private_boundary(request, call_next):
        if request.headers.get("host") != f"127.0.0.1:{port}":
            return JSONResponse({"detail": "Invalid host"}, status_code=403)
        if request.headers.get("origin") not in (None, "https://localhost"):
            return JSONResponse({"detail": "Invalid origin"}, status_code=403)
        if not secrets.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
            return JSONResponse({"detail": "Private catalog session required"}, status_code=401)
        return await call_next(request)

    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application):
        async with original(application):
            get_item_repository()
            get_person_repository()
            get_item_person_repository()
            yield
    app.router.lifespan_context = lifespan
    _server = uvicorn.Server(uvicorn.Config(app, loop="asyncio", http="h11", ws="none",
                                           log_level="error", access_log=False))
    _thread = threading.Thread(target=_server.run, kwargs={"sockets": [listener]}, daemon=True)
    _thread.start()
    deadline = time.monotonic() + 60
    while not _server.started:
        if not _thread.is_alive() or time.monotonic() >= deadline:
            stop()
            raise RuntimeError("The local catalog could not start. Its data has been preserved.")
        time.sleep(.05)
    return json.dumps({"port": port})


def request(method: str, path: str, headers_json: str, body_path: str | None, response_path: str) -> str:
    """Only the selected process's fixed loopback API. Never an arbitrary HTTP proxy.

    CPython owns both ends of this internal connection. The WebView and Android
    URL-loading policy retain their HTTPS-only configuration.
    """
    import http.client
    from urllib.parse import urlsplit
    target = urlsplit(path)
    if (_server is None or not _server.started or target.scheme or target.netloc
            or target.fragment or not target.path.startswith(("/api/", "/media/"))
            or any(part in {".", ".."} for part in target.path.split("/"))
            or any(char in path for char in "\r\n\\")):
        raise ValueError("Invalid private catalog request")
    if method not in {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}:
        raise ValueError("Invalid catalog method")
    headers = json.loads(headers_json)
    selected = {"Authorization": "Bearer " + _token, "Origin": "https://localhost"}
    for name in ("Content-Type", "Accept", "Idempotency-Key"):
        value = headers.get(name)
        if value:
            if not isinstance(value, str) or "\r" in value or "\n" in value or len(value) > 4096:
                raise ValueError("Invalid catalog header")
            selected[name] = value
    body = Path(body_path) if body_path else None
    size = body.stat().st_size if body else 0
    if size > 128 * 1024 * 1024:
        raise ValueError("Catalog request exceeds 128 MiB")
    selected["Content-Length"] = str(size)
    connection = http.client.HTTPConnection("127.0.0.1", _port,
        timeout=300 if target.path.startswith("/api/import-clz") else 60)
    try:
        with body.open("rb") if body else __import__("contextlib").nullcontext(None) as stream:
            connection.request(method, path, body=stream, headers=selected)
        response = connection.getresponse()
        response_headers = {name: value for name, value in response.getheaders()
            if name.lower() not in {"set-cookie", "connection", "transfer-encoding", "content-encoding"}}
        total = 0
        with Path(response_path).open("wb") as output:
            while chunk := response.read(65536):
                total += len(chunk)
                if total > 64 * 1024 * 1024:
                    raise ValueError("Catalog response exceeds 64 MiB")
                output.write(chunk)
        return json.dumps({"status": response.status, "headers": response_headers})
    finally:
        connection.close()


def snapshot(destination: str) -> str:
    """SQLite backup includes committed WAL contents without copying a live DB."""
    if _folder is None or _server is None or not _server.started:
        raise RuntimeError("No catalog is open.")
    target = Path(destination)
    with sqlite3.connect(_folder / "library.db", timeout=30) as source:
        with sqlite3.connect(target) as backup:
            source.backup(backup)
            if backup.execute("pragma quick_check").fetchone()[0] != "ok":
                raise RuntimeError("Catalog backup integrity check failed.")
    with target.open("rb") as stream:
        os.fsync(stream.fileno())
    return str(target)


def stop():
    global _server, _thread
    if _server is not None:
        _server.should_exit = True
    if _thread is not None:
        _thread.join(timeout=8)
    _server = _thread = None
