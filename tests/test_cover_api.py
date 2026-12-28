"""Real scoped cover HTTP routes against disposable catalogs and credentials."""
import asyncio
import base64
from contextlib import closing
import hashlib
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image

from api.agent_auth import AgentAuth
from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.cover_assets import create_cover_router, MemoryCoverParser
from domain.cover_assets import MAX_COVER_BYTES, MAX_MULTIPART_BYTES
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.cover_validation import _decode_gate
from infrastructure.catalog_mcp import CatalogAdapter
from infrastructure.sqlite_item_repository import SQLiteItemRepository


def png_bytes(color="red"):
    output = BytesIO()
    with Image.new("RGB", (1, 1), color) as image:
        image.save(output, format="PNG")
    return output.getvalue()


def multipart(data):
    boundary = "synthetic-cover-boundary"
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"cover.png\"\r\n"
            "Content-Type: image/png\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
    return body, "multipart/form-data; boundary=" + boundary


class CoverApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "disposable scoped cover test password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="cover-api-", dir=Path(__file__).parents[1] / ".build")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.media = self.work / "media"
        self.media.mkdir()
        self.database = self.work / "library.db"
        self.items = SQLiteItemRepository(str(self.database))
        self.addCleanup(self.items.engine.dispose)
        self.game = self.items.create(MediaItemCreate(title="Synthetic covered game", media_type="game"))
        self.book = self.items.create(MediaItemCreate(title="Synthetic protected book", media_type="book"))
        with closing(sqlite3.connect(self.database)) as database:
            self.catalog = database.execute("SELECT catalog_id FROM tracking_meta").fetchone()[0]
        self.token = secrets.token_urlsafe(48)
        self.registry_path = self.work / "private-clients.json"
        self.document = {"schema_version": 2, "credentials": [{
            "id": "synthetic-cover-agent", "token_sha256": hashlib.sha256(self.token.encode()).hexdigest(),
            "catalog_id": self.catalog, "permissions": {"game": ["read", "update"]},
            "expires_at": "2036-12-25T00:00:00Z", "enabled": True,
        }]}
        self.save_permissions()
        self.headers = {"Authorization": "Bearer " + self.token}
        self.app = FastAPI()
        install_owner_auth(self.app, OwnerAuth(self.password_hash),
                           agent_auth=AgentAuth(self.registry_path, database_path=self.database,
                                                public_directories=(self.media,)))
        self.app.include_router(create_cover_router(lambda: self.items, self.media))
        self.client = TestClient(self.app, base_url="https://catalog.example.test")
        self.addCleanup(self.client.close)
        self.data = png_bytes()

    def save_permissions(self, *actions):
        if actions:
            self.document["credentials"][0]["permissions"] = {"game": list(actions)}
        self.registry_path.write_text(json.dumps(self.document), encoding="utf-8")

    def full_app(self):
        # Import the real app without starting its lifecycle or reading private
        # provider configuration. All catalog access still uses this fixture.
        external = types.ModuleType("infrastructure.external_book_search")
        for name in ("search_open_library", "import_remote_cover", "search_mokka_z3950",
                     "search_google_gemini", "search_google_books", "build_mokka_query_debug",
                     "gemini_available", "google_books_available"):
            setattr(external, name, Mock(return_value=[]))
        oszk = types.ModuleType("infrastructure.oszk_book_search")
        oszk.search_oszk = Mock(return_value=[])
        oszk.oszk_available = Mock(return_value=False)
        source = Path(__file__).parents[1] / "src" / "api" / "main.py"
        spec = importlib.util.spec_from_file_location("cover_test_main_" + uuid4().hex, source)
        module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MEDIA_CATALOG_ENV_FILE": "", "MEDIA_CATALOG_PASSWORD": "",
                                     "MEDIA_CATALOG_PASSWORD_HASH": self.password_hash,
                                     "MEDIA_CATALOG_AGENT_CREDENTIALS_FILE": str(self.registry_path),
                                     "MEDIA_CATALOG_MEDIA_DIR": str(self.media), "ALLOWED_ORIGINS": ""}), \
                patch.dict(sys.modules, {"infrastructure.external_book_search": external,
                                         "infrastructure.oszk_book_search": oszk}):
            spec.loader.exec_module(module)
        self.addCleanup(module.app.state.clz_cover_uploads.close)
        module.app.state.agent_auth.database_path = self.database
        module.app.dependency_overrides[module.get_item_repository] = lambda: self.items
        return module.app

    def upload(self, *, item=None, data=None, options=None, key=None, status=201, headers=None, files=None):
        selected_headers = dict(self.headers if headers is None else headers)
        selected_headers["Idempotency-Key"] = str(key or uuid4())
        fields = files if files is not None else [("file", ("untrusted-name.exe", self.data if data is None else data,
                                                          "application/octet-stream"))]
        if options is not None:
            fields.append(("options", (None, json.dumps(options))))
        response = self.client.post(f"/api/items/{item or self.game.id}/covers/upload",
                                    headers=selected_headers, files=fields)
        self.assertEqual(response.status_code, status, response.text)
        self.assert_safe(response)
        return response

    def get(self, route, status=200, headers=None):
        response = self.client.get(route, headers=self.headers if headers is None else headers)
        self.assertEqual(response.status_code, status, response.text)
        self.assert_safe(response)
        return response

    def selection(self, position):
        state = self.get(f"/api/items/{self.game.id}/covers").json()
        return {"expected_revision": state["revision"], "position": position,
                "cover_id": state["covers"][position]["id"]}

    def action(self, action, selection, *, key=None, item=None, status=200):
        response = self.client.post(f"/api/items/{item or self.game.id}/covers/{action}",
            headers={**self.headers, "Idempotency-Key": str(key or uuid4())}, json=selection)
        self.assertEqual(response.status_code, status, response.text)
        self.assert_safe(response)
        return response.json()

    def assert_safe(self, response):
        self.assertIn("no-store", response.headers.get("cache-control", ""))
        if response.status_code != 403 or response.headers.get("content-type", "").startswith("image/"):
            self.assertEqual(response.headers.get("x-content-type-options"), "nosniff")
        if not response.headers.get("content-type", "").startswith("image/"):
            for value in (self.token, self.document["credentials"][0]["token_sha256"],
                          self.password, str(self.registry_path), "SECRET"):
                self.assertNotIn(value, response.text)

    def test_scoped_upload_list_content_and_receipt_preserve_exact_bytes(self):
        key = uuid4()
        result = self.upload(key=key, options={"source_reference": "synthetic-sheet!A2"}).json()
        self.assertEqual(result["sha256"], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(result["mime_type"], "image/png")
        self.assertEqual((result["width"], result["height"]), (1, 1))
        self.assertNotIn("untrusted", result["path"])
        covers = self.get(f"/api/items/{self.game.id}/covers").json()
        self.assertEqual(len(covers["covers"]), 1)
        self.assertEqual(covers["covers"][0]["source_reference"], "synthetic-sheet!A2")
        content = self.get(result["content_url"])
        self.assertEqual(content.content, self.data)
        self.assertEqual(content.headers["content-type"], "image/png")
        receipt = self.get(f"/api/items/{self.game.id}/cover-operations/{key}").json()
        self.assertEqual(receipt["asset_id"], result["asset_id"])
        self.assertTrue(receipt["replayed"])
        self.assertEqual((self.media / result["path"]).read_bytes(), self.data)

    def test_primary_and_unlink_address_one_occurrence_and_replay_original_result(self):
        self.save_permissions("read", "update", "delete")
        entries = [{"path": "covers/a.png", "tags": ["first"]}, "covers/b.png",
                   {"path": "covers/a.png", "tags": ["last"], "label": "hátsó"}]
        self.items.update(self.game.id, MediaItemUpdate(covers=json.dumps(entries)))
        selected = self.selection(2)
        self.assertEqual(selected["cover_id"], self.selection(0)["cover_id"])
        promote, remove = uuid4(), uuid4()
        result = self.action("primary", selected, key=promote)
        self.assertEqual(json.loads(self.items.get_by_id(self.game.id).covers), [entries[2], *entries[:2]])
        current = self.selection(0)
        self.assertEqual(result, {"request_id": str(promote), "item_id": self.game.id, "action": "primary",
                                  "revision": current["expected_revision"], "replayed": False})
        self.action("unlink", selected, status=409)
        removed = self.action("unlink", current, key=remove)
        self.assertEqual(removed, {"request_id": str(remove), "item_id": self.game.id, "action": "unlink",
                                   "revision": self.selection(0)["expected_revision"], "replayed": False})
        self.assertEqual(json.loads(self.items.get_by_id(self.game.id).covers), entries[:2])
        self.action("primary", self.selection(1))
        self.assertEqual(self.action("primary", selected, key=promote), dict(result, replayed=True))
        self.assertEqual(self.action("unlink", current, key=remove), dict(removed, replayed=True))
        self.assertEqual(json.loads(self.items.get_by_id(self.game.id).covers), [entries[1], entries[0]])
        self.action("primary", current, key=promote, status=409)
        self.action("unlink", selected, key=promote, status=409)
        other = self.items.create(MediaItemCreate(title="Other", media_type="game"))
        self.action("primary", selected, item=other.id, key=promote, status=409)

    def test_unlink_tombstones_only_final_reference_without_removing_bytes(self):
        self.save_permissions("read", "update", "delete")
        upload_key, unlink_key = uuid4(), uuid4()
        uploaded = self.upload(key=upload_key).json()
        path = uploaded["path"]
        self.items.update(self.game.id, MediaItemUpdate(covers=json.dumps([path, {"path": path}])))
        self.action("unlink", self.selection(0), key=upload_key, status=409)
        self.action("unlink", self.selection(0))
        self.assertEqual(self.get(uploaded["content_url"]).content, self.data)
        self.upload(key=upload_key, status=200)
        last = self.selection(0)
        self.action("unlink", last, key=unlink_key)
        self.assertTrue(self.action("unlink", last, key=unlink_key)["replayed"])
        self.assertEqual(self.get(f"/api/items/{self.game.id}/covers").json()["covers"], [])
        self.get(uploaded["content_url"], 410)
        self.get(f"/api/items/{self.game.id}/cover-operations/{upload_key}", 410)
        self.upload(key=upload_key, status=410)
        self.upload(key=unlink_key, status=409)
        self.assertEqual((self.media / path).read_bytes(), self.data)

    def test_action_grants_are_independent_and_checked_on_every_replay(self):
        self.upload()
        selection = self.selection(0)
        key = uuid4()
        self.save_permissions("update")
        self.action("primary", selection, key=key)
        self.action("primary", selection, item=self.book.id, status=403)
        self.action("unlink", selection, status=403)
        self.save_permissions("read", "create")
        self.action("primary", selection, key=key, status=403)
        self.action("unlink", selection, status=403)
        self.save_permissions("delete")
        self.action("primary", selection, status=403)
        self.action("unlink", selection, item=self.book.id, status=403)
        self.action("unlink", selection)
        self.get(f"/api/items/{self.game.id}/covers", status=403)

    def test_action_rejects_bad_selection_or_key_before_mutating(self):
        self.upload()
        selected = self.selection(0)
        for value in (True, "0", -1, 0.0, None):
            self.action("primary", dict(selected, position=value), status=422)
        self.action("primary", dict(selected, extra="SECRET"), status=422)
        self.action("primary", dict(selected, expected_revision="bad"), status=422)
        self.action("primary", dict(selected, position=1), status=409)
        self.action("primary", dict(selected, cover_id=str(uuid4())), status=409)
        self.action("primary", selected, key="invalid", status=422)
        url = f"/api/items/{self.game.id}/covers/primary"
        headers = {**self.headers, "Idempotency-Key": str(uuid4()), "Content-Type": "application/json"}
        self.assertEqual(self.client.post(url, json=selected).status_code, 401)
        self.assertEqual(self.client.post(url, headers=self.headers, json=selected).status_code, 422)
        self.assertEqual(self.client.post(url, headers=[*headers.items(), ("Idempotency-Key", str(uuid4()))],
                                          json=selected).status_code, 422)
        duplicate = '{"position":1,' + json.dumps(selected)[1:]
        self.assertEqual(self.client.post(url, headers=headers, content=duplicate).status_code, 422)
        self.assertEqual(self.client.post(url, headers=headers, content=b"x" * 4097).status_code, 413)
        self.assertEqual(self.selection(0), selected)

    def test_exact_replay_is_200_but_changed_bytes_or_options_conflict(self):
        key = uuid4()
        first = self.upload(key=key).json()
        replay = self.upload(key=key, status=200).json()
        self.assertEqual(first["asset_id"], replay["asset_id"])
        self.assertTrue(replay["replayed"])
        self.upload(key=key, data=png_bytes("blue"), status=409)
        self.upload(key=key, options={"source_reference": "different"}, status=409)
        self.assertEqual(len(self.get(f"/api/items/{self.game.id}/covers").json()["covers"]), 1)

    def test_permissions_use_update_for_upload_and_own_receipt_and_read_for_content(self):
        key = uuid4()
        original = self.upload(key=key).json()
        self.save_permissions("update")
        self.get(f"/api/items/{self.game.id}/cover-operations/{key}")
        self.upload()
        self.get(f"/api/items/{self.game.id}/covers", status=403)
        self.get(original["content_url"], status=403)
        self.document["credentials"][0]["id"] = "different-synthetic-agent"
        self.save_permissions()
        self.get(f"/api/items/{self.game.id}/cover-operations/{key}", status=404)
        self.save_permissions("read")
        self.upload(status=403)
        self.get(f"/api/items/{self.game.id}/cover-operations/{key}", status=403)

    def test_actual_book_type_is_denied_before_body_parsing(self):
        with patch("api.cover_assets._multipart") as parse:
            self.upload(item=self.book.id, status=403)
            parse.assert_not_called()
        self.get(f"/api/items/{self.book.id}/covers", status=403)
        self.get(f"/api/items/{self.book.id}/covers/{uuid4()}/content", status=403)
        self.get(f"/api/items/{self.book.id}/cover-operations/{uuid4()}", status=403)

    def test_content_cannot_be_read_through_another_item_and_owner_cannot_read_agent_receipt(self):
        result = self.upload().json()
        another = self.items.create(MediaItemCreate(title="Synthetic second game", media_type="game"))
        self.get(f"/api/items/{another.id}/covers/{result['asset_id']}/content", status=404)
        owner = self.client.post("/api/auth/login", json={"password": self.password, "client": "native"})
        self.assertEqual(owner.status_code, 200)
        owner_headers = {"Authorization": "Bearer " + owner.json()["token"]}
        self.get(result["content_url"], headers=owner_headers)
        self.get(f"/api/items/{self.game.id}/cover-operations/{result['request_id']}", status=404,
                 headers=owner_headers)

    def test_idempotency_header_is_mandatory_unique_and_a_uuid(self):
        route = f"/api/items/{self.game.id}/covers/upload"
        for extra in ({}, {"Idempotency-Key": "SECRET"}):
            response = self.client.post(route, headers=dict(self.headers, **extra),
                                        files={"file": ("cover.png", self.data)})
            self.assertEqual(response.status_code, 422, response.text)
            self.assert_safe(response)
        headers = list(self.headers.items()) + [("Idempotency-Key", str(uuid4())),
                                                ("Idempotency-Key", str(uuid4()))]
        response = self.client.post(route, headers=headers, files={"file": ("cover.png", self.data)})
        self.assertEqual(response.status_code, 422, response.text)
        self.assert_safe(response)

    def test_exact_multipart_fields_options_and_closing_boundary_are_required(self):
        single = ("file", ("cover.png", self.data, "image/png"))
        for fields in ([single, single], [("file", (None, "SECRET"))], [("options", (None, "{}"))],
                       [single, ("extra", (None, "SECRET"))],
                       [single, ("options", (None, "{}")), ("options", (None, "{}"))],
                       [single, ("options", (None, '{"replace_primary":"SECRET"}'))],
                       [single, ("options", (None, '{"SECRET":true}'))],
                       [single, ("options", (None, "x" * (17 * 1024)))]):
            with self.subTest(fields=[name for name, _ in fields]):
                self.upload(files=fields, status=422)
        body, content_type = multipart(self.data)
        response = self.client.post(f"/api/items/{self.game.id}/covers/upload", content=body[:-8],
                                    headers=dict(self.headers, **{"Idempotency-Key": str(uuid4()),
                                                                 "Content-Type": content_type}))
        self.assertEqual(response.status_code, 422, response.text)
        self.assert_safe(response)

    def test_json_options_reject_replacement_without_revision_and_stale_revision(self):
        self.upload(options={"replace_primary": True}, status=422)
        self.upload(options={"replace_primary": True, "expected_revision": "0" * 64}, status=409)
        self.assertEqual(self.get(f"/api/items/{self.game.id}/covers").json()["covers"], [])

    def test_invalid_images_and_byte_limits_do_not_add_covers(self):
        self.upload(data=b"SECRET is not an image", status=422)
        self.upload(data=b"x" * (MAX_COVER_BYTES + 1), status=413)
        headers = dict(self.headers, **{"Idempotency-Key": str(uuid4()),
                                       "Content-Type": "multipart/form-data; boundary=fixture",
                                       "Content-Length": str(MAX_MULTIPART_BYTES + 1)})
        response = self.client.post(f"/api/items/{self.game.id}/covers/upload", headers=headers, content=b"")
        self.assertEqual(response.status_code, 413, response.text)
        self.assert_safe(response)
        self.assertEqual(self.get(f"/api/items/{self.game.id}/covers").json()["covers"], [])

    def test_chunked_request_bound_and_overall_body_timeout(self):
        async def submit(*, slow=False):
            body, content_type = multipart(b"x" * MAX_MULTIPART_BYTES if not slow else self.data)

            async def chunks():
                for position in range(0, len(body), 32768):
                    if slow:
                        await asyncio.sleep(0.1)
                    yield body[position:position + 32768]

            headers = dict(self.headers, **{"Idempotency-Key": str(uuid4()), "Content-Type": content_type})
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                         base_url="https://catalog.example.test") as client:
                return await client.post(f"/api/items/{self.game.id}/covers/upload", headers=headers, content=chunks())

        response = asyncio.run(submit())
        self.assertEqual(response.status_code, 413, response.text)
        self.assert_safe(response)
        with patch("api.cover_assets.BODY_TIMEOUT_SECONDS", 0.01):
            response = asyncio.run(submit(slow=True))
        self.assertEqual(response.status_code, 408, response.text)
        self.assert_safe(response)

    def test_decoder_busy_is_429_for_upload_content_and_receipt(self):
        key = uuid4()
        result = self.upload(key=key).json()
        self.assertTrue(_decode_gate.acquire(blocking=False))
        try:
            self.upload(status=429)
            self.get(result["content_url"], status=429)
            self.get(f"/api/items/{self.game.id}/cover-operations/{key}", status=429)
        finally:
            _decode_gate.release()
        self.get(result["content_url"])

    def test_form_files_are_closed_after_success_and_bad_options(self):
        parsers = []

        def capture(*args, **kwargs):
            parser = MemoryCoverParser(*args, **kwargs)
            parsers.append(parser)
            return parser

        with patch("api.cover_assets.MemoryCoverParser", side_effect=capture):
            self.upload()
            self.upload(options={"SECRET": True}, status=422)
            body, content_type = multipart(self.data)
            response = self.client.post(f"/api/items/{self.game.id}/covers/upload", content=body[:-8],
                                        headers=dict(self.headers, **{"Idempotency-Key": str(uuid4()),
                                                                     "Content-Type": content_type}))
            self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(len(parsers), 3)
        for parser in parsers:
            self.assertTrue(parser._files_to_close_on_error)
            self.assertTrue(all(file.closed for file in parser._files_to_close_on_error))

    def test_openapi_exposes_multipart_file_options_and_uuid_key(self):
        operation = self.app.openapi()["paths"]["/api/items/{item_id}/covers/upload"]["post"]
        schema = operation["requestBody"]["content"]["multipart/form-data"]["schema"]
        self.assertEqual(schema["required"], ["file"])
        self.assertEqual(schema["properties"]["file"]["format"], "binary")
        self.assertIn("replace_primary", schema["properties"]["options"]["contentSchema"]["properties"])
        header = next(field for field in operation["parameters"] if field["name"] == "Idempotency-Key")
        self.assertTrue(header["required"])
        self.assertEqual(header["schema"]["format"], "uuid")

    def test_application_installs_safe_cover_routes_and_capability(self):
        client = TestClient(self.full_app(), base_url="https://catalog.example.test")
        self.addCleanup(client.close)
        info = client.get("/api/server-info").json()
        self.assertEqual(info["scoped_covers"], 1)
        self.assertEqual(info["cover_actions"], 1)
        self.save_permissions("read", "update", "create")
        created = client.post("/api/items", headers=self.headers,
                              json={"title": "Synthetic instance", "media_type": "game"}).json()
        url = f"/api/items/{created['id']}"
        self.assertRegex(created["item_instance"], "^[a-f0-9]{32}$")
        for route in (url, url + "/covers"):
            self.assertEqual(client.get(route, headers=self.headers).json()["item_instance"],
                             created["item_instance"])
        items = client.get("/api/items", headers=self.headers).json()
        self.assertIn(created["item_instance"], [item["item_instance"] for item in items])
        for action in ("primary", "unlink"):
            preflight = client.options(f"/api/items/{self.game.id}/covers/{action}", headers={
                "Origin": "https://localhost", "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type,idempotency-key"})
            self.assertEqual(preflight.status_code, 200, preflight.text)
            self.assertIn("idempotency-key", preflight.headers["access-control-allow-headers"].lower())
        response = client.post(f"/api/items/{self.game.id}/covers/upload",
                               headers=dict(self.headers, **{"Idempotency-Key": str(uuid4())}),
                               files={"file": ("SECRET", b"SECRET", "image/png")})
        self.assertEqual(response.status_code, 422, response.text)
        self.assert_safe(response)
        response = client.post(f"/api/items/{self.game.id}/covers/upload",
                               headers=dict(self.headers, **{"Idempotency-Key": str(uuid4())}),
                               files={"file": ("cover.png", self.data)})
        self.assertEqual(response.status_code, 201, response.text)
        self.assert_safe(response)

    def test_existing_mcp_adapter_discovers_upload_and_reads_exact_scoped_content(self):
        app = self.full_app()
        local = self.work / "synthetic-mcp-cover.png"
        local.write_bytes(self.data)
        key = str(uuid4())

        async def scenario():
            adapter = CatalogAdapter("https://catalog.example.test", token=self.token,
                                     transport=httpx.ASGITransport(app=app))
            try:
                discovery = await adapter.discover(search="covers", limit=100)
                self.assertTrue(discovery["ok"], discovery)
                upload = next(operation for operation in discovery["operations"]
                              if operation["path"].endswith("/covers/upload") and operation["method"] == "POST")
                detail = await adapter.discover(upload["operationId"])
                self.assertIn("multipart/form-data", detail["operation"]["requestBody"]["content"])
                arguments = {"read_only": False, "path_params": {"item_id": self.game.id},
                             "files": {"file": str(local.resolve())},
                             "form": {"options": json.dumps({"source_reference": "synthetic-mcp"})},
                             "idempotency_key": key}
                created = await adapter.call(upload["operationId"], **arguments)
                self.assertEqual(created["status"], 201, created)
                self.assertTrue(created["ok"])
                replay = await adapter.call(upload["operationId"], **arguments)
                self.assertEqual(replay["status"], 200, replay)
                self.assertEqual(created["data"]["asset_id"], replay["data"]["asset_id"])
                self.assertTrue(replay["data"]["replayed"])
                content = next(operation for operation in discovery["operations"]
                               if operation["path"].endswith("/content") and operation["method"] == "GET")
                binary = await adapter.call(content["operationId"], read_only=True,
                                            path_params={"item_id": self.game.id,
                                                         "cover_id": created["data"]["asset_id"]})
                self.assertEqual(binary["status"], 200, binary)
                self.assertEqual(binary["data"]["encoding"], "base64")
                self.assertEqual(binary["data"]["mime_type"], "image/png")
                self.assertEqual(base64.b64decode(binary["data"]["content"], validate=True), self.data)
                receipts = await adapter.discover(search="cover-operations", limit=100)
                receipt = await adapter.call(receipts["operations"][0]["operationId"], read_only=True,
                                             path_params={"item_id": self.game.id, "request_id": key})
                self.assertEqual(receipt["status"], 200, receipt)
                self.assertEqual(receipt["data"]["asset_id"], created["data"]["asset_id"])
                general = await adapter.cover(created["data"]["path"])
                self.assertFalse(general["ok"])
                self.assertEqual(general["status"], 403, general)
            finally:
                await adapter.close()

        asyncio.run(scenario())
        self.assertEqual(len(self.get(f"/api/items/{self.game.id}/covers").json()["covers"]), 1)


if __name__ == "__main__":
    unittest.main()
