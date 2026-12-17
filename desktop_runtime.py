"""Private per-catalog process. The launcher imports no catalog engine at startup."""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import socket
import sys
import threading
import time


def run() -> None:
    if sys.stdout is None or sys.stderr is None:
        output = (Path(os.environ["MEDIA_CATALOG_LOG_DIR"]) / "runtime.log").open("a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or output
        sys.stderr = sys.stderr or output
    # Only the parent supplies these ephemeral credentials through the environment.
    token = os.environ.pop("MEDIA_CATALOG_LOCAL_TOKEN")
    shell_origin = os.environ.pop("MEDIA_CATALOG_SHELL_ORIGIN")
    parent = int(os.environ.pop("MEDIA_CATALOG_PARENT_PID"))
    sys.path.insert(0, str(Path(__file__).resolve().parent / "src"))
    import uvicorn
    from api.main import app, get_item_repository, get_person_repository, get_item_person_repository
    from fastapi import Request
    from fastapi.responses import JSONResponse

    @app.middleware("http")
    async def local_boundary(request: Request, call_next):
        if request.headers.get("host") != f"127.0.0.1:{listener.getsockname()[1]}":
            return JSONResponse({"detail": "Invalid host"}, status_code=403)
        origin = request.headers.get("origin")
        if origin and origin != shell_origin:
            return JSONResponse({"detail": "Invalid origin"}, status_code=403)
        if request.method != "OPTIONS" and not secrets.compare_digest(
                request.headers.get("authorization", ""), "Bearer " + token):
            return JSONResponse({"detail": "Local session required"}, status_code=401)
        return await call_next(request)

    # Initialize the SAME repositories/migrations before reporting ready, after
    # the lifespan integrity check. Nothing is created by merely opening the shell.
    original_lifespan = app.router.lifespan_context
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def lifespan(application):
        async with original_lifespan(application):
            get_item_repository()
            get_person_repository()
            get_item_person_repository()
            yield
    app.router.lifespan_context = lifespan
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))

    def watch_parent():
        # Covers forced native app termination as well as normal close/exit.
        if os.name == "nt":
            import ctypes
            kernel = ctypes.windll.kernel32
            kernel.OpenProcess.restype = ctypes.c_void_p
            handle = kernel.OpenProcess(0x00100000, False, parent)  # SYNCHRONIZE
            if not handle:
                server.should_exit = True
                return
            try:
                kernel.WaitForSingleObject(ctypes.c_void_p(handle), 0xFFFFFFFF)
            finally:
                kernel.CloseHandle(ctypes.c_void_p(handle))
            server.should_exit = True
        else:
            while os.getppid() == parent:
                time.sleep(1)
            server.should_exit = True

    threading.Thread(target=watch_parent, daemon=True).start()
    # Frozen windowed executables have no stdout; readiness uses a parent-owned
    # temporary file outside the catalog, containing only the port (no secret).
    ready = Path(os.environ.pop("MEDIA_CATALOG_READY_FILE"))
    ready.write_text(json.dumps({"port": listener.getsockname()[1]}), encoding="ascii")
    try:
        server.run(sockets=[listener])
    finally:
        listener.close()
