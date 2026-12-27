import base64
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import httpx

from infrastructure.catalog_mcp import AdapterError, CatalogAdapter, MAX_UPLOAD_BYTES, create_server


def schema():
    return {"openapi": "3.1.0", "paths": {
        "/api/items": {"get": {"operationId": "list_items", "parameters": [
            {"name": "search", "in": "query", "schema": {"type": "string"}},
            {"name": "limit", "in": "query", "schema": {"type": "integer"}}]}},
        "/api/items/{item_id}": {
            "parameters": [{"name": "item_id", "in": "path", "required": True,
                            "schema": {"type": "integer"}}],
            "get": {"operationId": "get_item"},
            "put": {"operationId": "update_item", "requestBody": {"content": {
                "application/json": {"schema": {"$ref": "#/components/schemas/Update"}}}}},
            "delete": {"operationId": "delete_item"}},
        "/api/covers/{cover_path}": {"delete": {"operationId": "delete_cover"}},
        "/api/items/{item_id}/covers": {"post": {"operationId": "upload_cover", "requestBody": {
            "content": {"multipart/form-data": {"schema": {"$ref": "#/components/schemas/Upload"}}}}}},
        "/api/enrichment/future": {"post": {"operationId": "future_action"}},
        "/api/auth/login": {"post": {"operationId": "login"}},
        "/api/auth/session": {"get": {"operationId": "session"}},
        "/api/auth/logout": {"post": {"operationId": "logout"}},
        "/": {"get": {"operationId": "index"}},
    }, "components": {"schemas": {
        "Update": {"type": "object", "properties": {"title": {"type": "string"}}},
        "Upload": {"type": "object", "properties": {"cover": {"type": "string", "format": "binary"}}},
    }}}


class CatalogMcpTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.requests = []
        self.response = httpx.Response(200, json={"id": 7})
        self.document = schema()

        def handle(request):
            self.requests.append(request)
            if request.url.path == "/openapi.json":
                return httpx.Response(200, json=self.document)
            if request.url.path == "/api/auth/login":
                return httpx.Response(200, json={"token": "native-secret-session"})
            return self.response

        self.adapter = CatalogAdapter("https://catalog.example", "secret-session", transport=httpx.MockTransport(handle))
        self.addAsyncCleanup(self.adapter.close)
        self.transport = httpx.MockTransport(handle)

    async def test_discovery_covers_all_domain_methods_and_future_operations(self):
        result = await self.adapter.discover(limit=100)
        ids = {op["operationId"] for op in result["operations"]}
        self.assertEqual(ids, {"list_items", "get_item", "update_item", "delete_item",
                               "delete_cover", "upload_cover", "future_action"})
        self.assertTrue(next(op for op in result["operations"] if op["operationId"] == "get_item")["read_only"])
        self.assertFalse(next(op for op in result["operations"] if op["operationId"] == "future_action")["read_only"])
        detail = await self.adapter.discover("update_item")
        self.assertIn("#/components/schemas/Update", detail["definitions"])
        self.assertEqual(detail["operation"]["parameters"][0]["name"], "item_id")

    async def test_refresh_paging_and_search(self):
        result = await self.adapter.discover(search="items", offset=1, limit=1)
        self.assertEqual(len(result["operations"]), 1)
        self.document["paths"]["/api/new"] = {"get": {"operationId": "new_feature"}}
        result = await self.adapter.discover(search="new_feature", refresh=True)
        self.assertEqual(result["total"], 1)

    async def test_read_uses_exact_route_and_server_search_parameters(self):
        result = await self.adapter.call("get_item", read_only=True, path_params={"item_id": 7})
        self.assertTrue(result["ok"])
        self.assertEqual(self.requests[-1].url.path, "/api/items/7")
        self.assertEqual(self.requests[-1].headers["Authorization"], "Bearer secret-session")
        await self.adapter.call("list_items", read_only=True, query={"search": "A & B", "limit": 2})
        self.assertEqual(self.requests[-1].url.params["search"], "A & B")

    async def test_read_and_write_are_separated_and_unknown_or_auth_ids_are_rejected(self):
        await self.adapter.initialize()
        for operation_id, read_only in (("update_item", True), ("get_item", False),
                                        ("unknown", True), ("login", False), ("session", True)):
            result = await self.adapter.call(operation_id, read_only=read_only)
            self.assertFalse(result["ok"])
        self.assertEqual(len(self.requests), 1)

    async def test_path_escaping_cannot_create_query_or_escape_route(self):
        await self.adapter.call("delete_cover", read_only=False,
                                path_params={"cover_path": "covers/a b?#.jpg"})
        request = self.requests[-1]
        self.assertEqual(request.url.query, b"")
        self.assertIn(b"covers%2Fa%20b%3F%23.jpg", request.url.raw_path)
        before = len(self.requests)
        for path in ("../auth/login", "covers/../../auth/login", "%2e%2e/auth/login",
                     "covers\\..\\auth", "/./auth", "a\nvalue"):
            result = await self.adapter.call("delete_cover", read_only=False, path_params={"cover_path": path})
            self.assertFalse(result["ok"], path)
        self.assertEqual(len(self.requests), before)

    async def test_parameter_keys_must_match_schema(self):
        await self.adapter.initialize()
        for kwargs in ({"path_params": {}}, {"path_params": {"item_id": 7, "extra": 2}},
                       {"path_params": {"item_id": 7}, "query": {"access_token": "override"}}):
            self.assertFalse((await self.adapter.call("get_item", read_only=True, **kwargs))["ok"])
        self.assertEqual(len(self.requests), 1)

    async def test_write_payload_and_http_errors_are_structured_without_retries(self):
        self.response = httpx.Response(409, json={"detail": "Changed since preview"})
        result = await self.adapter.call("update_item", read_only=False, path_params={"item_id": 7},
                                         body={"title": "New title"})
        self.assertEqual(result, {"ok": False, "status": 409, "data": {"detail": "Changed since preview"}})
        self.assertEqual(json.loads(self.requests[-1].content), {"title": "New title"})
        self.assertEqual(len(self.requests), 2)

    async def test_redirect_is_never_followed(self):
        self.response = httpx.Response(307, headers={"Location": "https://other.example/collect"})
        result = await self.adapter.call("get_item", read_only=True, path_params={"item_id": 7})
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], 307)
        self.assertEqual(len(self.requests), 2)
        self.assertNotIn("other.example", json.dumps(result))

    async def test_rate_limit_preserves_retry_after_without_exposing_other_headers_or_retrying(self):
        await self.adapter.initialize()
        for delay in ("2", "60"):
            self.response = httpx.Response(429, json={"detail": "Search rate limit"}, headers={
                "Retry-After": delay, "Authorization": "secret-session", "Set-Cookie": "private-cookie"})
            before = len(self.requests)
            result = await self.adapter.call("list_items", read_only=True)
            self.assertEqual(result, {"ok": False, "status": 429, "retry_after": delay,
                                      "data": {"detail": "Search rate limit"}})
            self.assertEqual(len(self.requests), before + 1)

    async def test_credentials_are_adapter_only_and_redacted_even_when_server_echoes(self):
        adapter = CatalogAdapter("https://catalog.example", password="owner-password", transport=self.transport)
        self.addAsyncCleanup(adapter.close)
        self.response = httpx.Response(500, json={"detail": "native-secret-session owner-password",
                                                 "password": "anything", "authorization": "anything"})
        result = await adapter.call("get_item", read_only=True, path_params={"item_id": 7})
        serialized = json.dumps(result)
        for secret in ("native-secret-session", "owner-password", "anything"):
            self.assertNotIn(secret, serialized)
        self.assertEqual(json.loads(self.requests[0].content), {"password": "owner-password", "client": "native"})
        self.assertEqual(self.requests[-1].headers["Authorization"], "Bearer native-secret-session")
        await adapter.discover(refresh=True)
        self.assertEqual(sum(request.url.path == "/api/auth/login" for request in self.requests), 1)

    async def test_token_takes_precedence_over_password(self):
        adapter = CatalogAdapter("https://catalog.example", "known-session", "unused-password", transport=self.transport)
        self.addAsyncCleanup(adapter.close)
        await adapter.initialize()
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(self.requests[0].headers["Authorization"], "Bearer known-session")

    async def test_lan_http_requires_opt_in_and_upload_limit_is_configurable(self):
        with patch.dict("os.environ", {"MEDIA_CATALOG_URL": "http://192.168.1.10:8000",
                "MEDIA_CATALOG_ALLOW_INSECURE_HTTP": "1", "MEDIA_CATALOG_MAX_UPLOAD_MB": "40"}):
            adapter = CatalogAdapter.from_environment()
            self.addAsyncCleanup(adapter.close)
            self.assertEqual(adapter.url, "http://192.168.1.10:8000")
            self.assertEqual(adapter.max_upload_bytes, 40 * 1024 * 1024)
        for value in ("invalid", "0", "101"):
            with patch.dict("os.environ", {"MEDIA_CATALOG_MAX_UPLOAD_MB": value}):
                with self.assertRaises(AdapterError):
                    CatalogAdapter.from_environment()

    async def test_multipart_upload_uses_file_field_and_rejects_oversized_or_relative_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            file = Path(temporary) / "cover.png"
            file.write_bytes(b"image-content")
            result = await self.adapter.call("upload_cover", read_only=False, path_params={"item_id": 7},
                                             files={"cover": str(file)})
            self.assertTrue(result["ok"])
            request = self.requests[-1]
            self.assertIn("multipart/form-data", request.headers["content-type"])
            self.assertIn(b'name="cover"; filename="cover.png"', request.content)
            self.assertIn(b"image-content", request.content)
            self.assertNotIn(str(file).encode(), request.content)
            before = len(self.requests)
            file.write_bytes(b"x" * (MAX_UPLOAD_BYTES + 1))
            for local in (str(file), "cover.png"):
                self.assertFalse((await self.adapter.call("upload_cover", read_only=False,
                    path_params={"item_id": 7}, files={"cover": local}))["ok"])
            self.assertEqual(len(self.requests), before)

    async def test_declared_multipart_idempotency_key_is_forwarded_without_replacing_auth(self):
        operation = self.document["paths"]["/api/items/{item_id}/covers"]["post"]
        operation["parameters"] = [{"name": "Idempotency-Key", "in": "header", "required": True,
                                    "schema": {"type": "string", "format": "uuid"}}]
        key = "01234567-89ab-cdef-0123-456789abcdef"
        with tempfile.TemporaryDirectory() as temporary:
            file = Path(temporary) / "fixture.png"
            file.write_bytes(b"synthetic-image")
            for _ in range(2):
                result = await self.adapter.call("upload_cover", read_only=False, path_params={"item_id": 7},
                    files={"cover": str(file)}, idempotency_key=key)
                self.assertTrue(result["ok"])
                self.assertEqual(self.requests[-1].headers["Idempotency-Key"], key)
                self.assertEqual(self.requests[-1].headers["Authorization"], "Bearer secret-session")
            before = len(self.requests)
            for bad in ("invalid", key + "\r\nAuthorization: other", {"key": key}):
                result = await self.adapter.call("upload_cover", read_only=False, path_params={"item_id": 7},
                                                 files={"cover": str(file)}, idempotency_key=bad)
                self.assertFalse(result["ok"])
            self.assertFalse((await self.adapter.call("update_item", read_only=False,
                path_params={"item_id": 7}, body={"title": "fixture"}, idempotency_key=key))["ok"])
            self.assertFalse((await self.adapter.call("get_item", read_only=True,
                path_params={"item_id": 7}, idempotency_key=key))["ok"])
            self.assertEqual(len(self.requests), before)

    async def test_cover_is_authenticated_and_restricted_to_catalog_media(self):
        self.response = httpx.Response(200, content=b"image", headers={"Content-Type": "image/png"})
        result = await self.adapter.cover("covers/image.png")
        self.assertEqual(result["data"], {"encoding": "base64", "mime_type": "image/png", "content": "aW1hZ2U="})
        self.assertEqual(self.requests[-1].url.path, "/media/covers/image.png")
        before = len(self.requests)
        for path in ("https://evil.example/image", "covers/../private", "covers/%2e%2e/private"):
            self.assertFalse((await self.adapter.cover(path))["ok"])
        self.assertEqual(before, len(self.requests))

    async def test_binary_cover_is_byte_exact_or_withheld_never_redacted(self):
        for original in (b"\x89PNG\r\n\x1a\n\x00\xff\x80example-image-payload", b"123", b'"image"'):
            self.response = httpx.Response(200, content=original, headers={"Content-Type": "image/png"})
            result = await self.adapter.cover("covers/image.png")
            self.assertTrue(result["ok"])
            self.assertEqual(base64.b64decode(result["data"]["content"]), original)

        self.response = httpx.Response(200, content=b"image-secret-session-payload",
                                       headers={"Content-Type": "image/png"})
        result = await self.adapter.cover("covers/image.png")
        self.assertFalse(result["ok"])
        self.assertNotIn("data", result)
        self.assertNotIn("secret-session", json.dumps(result))

        # A credential can also occur in the base64 text without occurring in bytes.
        adapter = CatalogAdapter("https://catalog.example", "dummy-token", password="aW1h",
                                  transport=self.transport)
        self.addAsyncCleanup(adapter.close)
        self.response = httpx.Response(200, content=b"image", headers={"Content-Type": "image/png"})
        result = await adapter.cover("covers/image.png")
        self.assertFalse(result["ok"])
        self.assertNotIn("data", result)

        adapter = CatalogAdapter("https://catalog.example", "dummy-token", password="x",
                                  transport=self.transport)
        self.addAsyncCleanup(adapter.close)
        self.response = httpx.Response(200, content=b"png-x-bytes", headers={"Content-Type": "image/png"})
        result = await adapter.cover("covers/image.png")
        self.assertFalse(result["ok"])
        self.assertNotIn("data", result)

    async def test_mcp_tools_expose_conservative_annotations_and_no_credentials(self):
        server = create_server(self.adapter)
        tools = {tool.name: tool for tool in await server.list_tools()}
        self.assertEqual(set(tools), {"catalog_discover", "catalog_read", "catalog_write", "catalog_cover"})
        for name, tool in tools.items():
            self.assertEqual(tool.annotations.readOnlyHint, name != "catalog_write")
            self.assertEqual(tool.annotations.destructiveHint, name == "catalog_write")
            self.assertNotIn("password", tool.inputSchema.get("properties", {}))
            self.assertNotIn("token", tool.inputSchema.get("properties", {}))

    async def test_stdio_client_initializes_discovers_and_reads_catalog(self):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        seen = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append((self.path, self.headers.get("Authorization")))
                data = schema() if self.path == "/openapi.json" else {"id": 7, "title": "Test book"}
                content = json.dumps(data).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        script = Path(__file__).resolve().parents[1] / "scripts" / "catalog_mcp.py"
        parameters = StdioServerParameters(command=sys.executable, args=[str(script)], env={
            "MEDIA_CATALOG_URL": f"http://127.0.0.1:{http.server_port}",
            "MEDIA_CATALOG_TOKEN": "stdio-test-token"})
        async with stdio_client(parameters) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                listing = await session.list_tools()
                self.assertEqual(len(listing.tools), 4)
                discovery = await session.call_tool("catalog_discover", {"search": "get_item"})
                self.assertFalse(discovery.isError)
                self.assertEqual(discovery.structuredContent["operations"][0]["operationId"], "get_item")
                response = await session.call_tool("catalog_read", {
                    "operation_id": "get_item", "path_params": {"item_id": 7}})
                self.assertFalse(response.isError)
                self.assertEqual(response.structuredContent["data"]["title"], "Test book")
        self.assertEqual(seen, [("/openapi.json", "Bearer stdio-test-token"),
                                ("/api/items/7", "Bearer stdio-test-token")])

    def test_url_requires_tls_except_loopback_and_forbids_credentials(self):
        for url in ("http://catalog.example", "https://user:password@catalog.example", "file:///tmp/catalog",
                    "https://catalog.example?token=secret", "https://catalog.example/../other"):
            with self.assertRaises(AdapterError):
                CatalogAdapter(url)


if __name__ == "__main__":
    unittest.main()
