import importlib.util
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient

from api.auth import COOKIE_NAME, OwnerAuth, hash_password, install_owner_auth


class RemoteServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "a long test password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        environment = patch.dict(os.environ, {"MEDIA_CATALOG_PASSWORD": "", "MEDIA_CATALOG_PASSWORD_HASH": ""})
        environment.start()
        self.addCleanup(environment.stop)
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.media = Path(self.directory.name)
        (self.media / "cover.txt").write_text("private cover")
        self.now = 100.0
        self.auth = OwnerAuth(self.password_hash, clock=lambda: self.now, idle_seconds=60,
                              origins=["https://client.example.test"])
        self.client = self.make_client(self.auth)

    def make_client(self, auth, *, root_path=""):
        app = FastAPI()
        install_owner_auth(app, auth)
        app.mount("/media", StaticFiles(directory=self.media))

        @app.get("/api/items")
        def items():
            return [{"title": "Central catalog"}]

        @app.post("/api/items")
        def create_item():
            return {"saved": True}

        client = TestClient(app, base_url="https://catalog.example.test", root_path=root_path)
        self.addCleanup(client.close)
        return client

    def login(self, client="native", password=None, origin=None):
        headers = {"Origin": origin or "https://catalog.example.test"}
        return self.client.post("/api/auth/login", headers=headers,
                                json={"password": password or self.password, "client": client})

    def bearer(self):
        return {"Authorization": "Bearer " + self.login().json()["token"]}

    def test_info_and_all_private_routes(self):
        self.assertEqual(self.client.get("/api/server-info").json(), {
            "product": "media-catalog", "api_version": 1, "app_version": (Path(__file__).resolve().parents[1] / "VERSION").read_text().strip(), "server_name": "Media Catalog",
            "auth_required": True, "remote_enabled": True, "scoped_client_access": 1, "api_key_management": 1,
            "game_library": 1, "game_library_ui": 1})
        for route in ("/api/items", "/api/people", "/api/auth/session", "/api/anything-new",
                      "/media/cover.txt", "/media/missing.txt"):
            self.assertEqual(self.client.get(route).status_code, 401, route)
        self.assertEqual(self.client.post("/api/items").status_code, 401)

    def test_proxy_root_path_protects_api_and_media(self):
        for root_path in ("/library", "/api"):
            with self.subTest(root_path=root_path):
                client = self.make_client(self.auth, root_path=root_path)
                self.assertEqual(client.get(root_path + "/api/server-info").status_code, 200)
                for route in ("/api/items", "/api/auth/session", "/media/cover.txt"):
                    self.assertEqual(client.get(root_path + route).status_code, 401)
                self.assertEqual(client.post(root_path + "/api/items").status_code, 401)
                response = client.post(root_path + "/api/auth/login", json={
                    "password": self.password, "client": "native"},
                    headers={"Origin": "https://localhost"})
                self.assertEqual(response.status_code, 200)
                headers = {"Authorization": "Bearer " + response.json()["token"]}
                self.assertEqual(client.get(root_path + "/api/items", headers=headers).status_code, 200)
                cover = client.get(root_path + "/media/cover.txt", headers=headers)
                self.assertEqual(cover.text, "private cover")
                self.assertEqual(cover.headers["cache-control"], "no-store")

        # Some ASGI integrations pass an already-stripped path. Match Starlette's
        # treatment of that form too, without stripping a second path component.
        stripped = self.make_client(self.auth, root_path="/library")
        self.assertEqual(stripped.get("/api/server-info").status_code, 200)
        self.assertEqual(stripped.get("/api/items").status_code, 401)
        self.assertEqual(stripped.get("/media/cover.txt").status_code, 401)

    def test_proxy_root_path_browser_login_and_same_origin_mutations(self):
        client = self.make_client(self.auth, root_path="/library")
        same_origin = {"Origin": "https://catalog.example.test"}
        credentials = {"password": self.password, "client": "web"}
        login = client.post("/library/api/auth/login", headers=same_origin, json=credentials)
        self.assertEqual(login.status_code, 200)
        self.assertIn("Secure", login.headers["set-cookie"])
        self.assertEqual(client.get("/library/api/auth/session").status_code, 200)
        self.assertEqual(client.post("/library/api/items", headers=same_origin).status_code, 200)
        for origin in ("https://evil.example.test", "https://catalog.example.test/library",
                       "http://catalog.example.test", "https://catalog.example.test:8443"):
            with self.subTest(origin=origin):
                headers = {"Origin": origin}
                self.assertEqual(client.post("/library/api/items", headers=headers).status_code, 403)
                self.assertEqual(client.post("/library/api/auth/login", headers=headers,
                                             json=credentials).status_code, 403)
        self.assertEqual(client.post("/library/api/auth/logout", headers=same_origin).status_code, 200)
        self.assertEqual(client.get("/library/api/items").status_code, 401)

    def test_environment_password_enables_remote_login_without_a_precomputed_hash(self):
        password = "  shared $catalog# password  "
        with patch.dict(os.environ, {"MEDIA_CATALOG_PASSWORD": password}):
            auth = OwnerAuth.from_environment()
        self.assertNotIn(password, vars(auth).values())
        self.assertTrue(auth.password_hash.startswith("pbkdf2_sha256$"))
        client = self.make_client(auth)
        info = client.get("/api/server-info")
        self.assertTrue(info.json()["remote_enabled"])
        self.assertTrue(info.json()["auth_required"])
        self.assertNotIn(password, info.text)
        self.assertEqual(client.get("/api/items").status_code, 401)
        for attempt, status in ((password.strip(), 401), (password, 200)):
            login = client.post("/api/auth/login", headers={"Origin": "https://localhost"},
                                json={"password": attempt, "client": "native"})
            self.assertEqual(login.status_code, status)
        self.assertEqual(client.get("/api/items", headers={
            "Authorization": "Bearer " + login.json()["token"]}).status_code, 200)

    def test_environment_password_invalid_or_conflicting_settings_do_not_echo_secrets(self):
        for password, encoded in (("too short", ""), ("x" * 1025, ""),
                                  (self.password, self.password_hash)):
            with self.subTest(length=len(password), conflict=bool(encoded)), patch.dict(os.environ, {
                "MEDIA_CATALOG_PASSWORD": password, "MEDIA_CATALOG_PASSWORD_HASH": encoded,
            }):
                with self.assertRaises(ValueError) as error:
                    OwnerAuth.from_environment()
                self.assertNotIn(password, str(error.exception))
                if encoded:
                    self.assertNotIn(encoded, str(error.exception))

    def test_environment_password_hash_remains_supported_and_empty_disables_remote(self):
        self.assertFalse(OwnerAuth.from_environment().enabled)
        with patch.dict(os.environ, {"MEDIA_CATALOG_PASSWORD_HASH": self.password_hash}):
            auth = OwnerAuth.from_environment()
        self.assertEqual(auth.password_hash, self.password_hash)
        self.assertTrue(auth.enabled)

    def test_native_login_media_logout_and_invalid_token(self):
        self.assertEqual(self.login(password="incorrect").status_code, 401)
        headers = self.bearer()
        self.assertNotIn(COOKIE_NAME, self.client.cookies)
        self.assertEqual(self.client.get("/api/items", headers=headers).status_code, 200)
        response = self.client.get("/media/cover.txt", headers=headers)
        self.assertEqual(response.text, "private cover")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.client.post("/api/auth/logout", headers=headers).status_code, 200)
        self.assertEqual(self.client.get("/api/items", headers=headers).status_code, 401)
        self.assertEqual(self.client.get("/media/cover.txt?token=anything").status_code, 401)

    def test_cookie_session_and_csrf(self):
        response = self.login(client="web")
        cookie = response.headers["set-cookie"]
        for flag in ("HttpOnly", "SameSite=strict", "Secure"):
            self.assertIn(flag, cookie)
        self.assertNotIn("token", response.json())
        self.assertTrue(self.client.get("/api/auth/session").json()["authenticated"])
        self.assertEqual(self.client.get("/media/cover.txt").status_code, 200)
        for origin in ("https://evil.example.test", "https://localhost", "null"):
            self.assertEqual(self.client.post("/api/items", headers={"Origin": origin}).status_code, 403)
            self.assertEqual(self.client.get("/api/items", headers={"Origin": origin}).status_code, 403)
        self.assertEqual(self.client.post("/api/items").status_code, 403)
        same_origin = {"Origin": "https://catalog.example.test"}
        self.assertEqual(self.client.post("/api/items", headers=same_origin).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/logout", headers=same_origin).status_code, 200)
        self.assertEqual(self.client.get("/api/auth/session").status_code, 401)

    def test_credential_types_are_not_interchangeable(self):
        native_token = self.login().json()["token"]
        self.client.cookies.set(COOKIE_NAME, native_token)
        self.assertEqual(self.client.get("/api/items").status_code, 401)
        self.client.cookies.clear()
        self.login(client="web")
        web_token = self.client.cookies.get(COOKIE_NAME)
        self.client.cookies.clear()
        self.assertEqual(self.client.get("/api/items", headers={
            "Authorization": "Bearer " + web_token}).status_code, 401)

    def test_idle_expiry_and_activity_refresh(self):
        headers = self.bearer()
        self.now += 59
        self.assertEqual(self.client.get("/api/items", headers=headers).status_code, 200)
        self.now += 59
        self.assertEqual(self.client.get("/media/cover.txt", headers=headers).status_code, 200)
        self.now += 60
        self.assertEqual(self.client.get("/api/auth/session", headers=headers).status_code, 401)

    def test_sessions_bounded_and_restart_revokes(self):
        self.auth.max_sessions = 1
        first = self.bearer()
        second = self.bearer()
        self.assertEqual(self.client.get("/api/items", headers=first).status_code, 401)
        self.assertEqual(self.client.get("/api/items", headers=second).status_code, 200)
        fresh = self.make_client(OwnerAuth(self.password_hash))
        self.assertEqual(fresh.get("/api/items", headers=second).status_code, 401)

    def test_login_rate_limit_recovers(self):
        self.auth.login_limit = 2
        for _ in range(2):
            self.assertEqual(self.login(password="wrong").status_code, 401)
        response = self.login()
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers["retry-after"], "60")
        self.now += 60
        self.assertEqual(self.login().status_code, 200)

    def test_cors_native_origins_and_forbidden_origins(self):
        for origin in ("http://127.0.0.1:39125", "https://localhost", "https://client.example.test"):
            response = self.client.options("/api/items", headers={
                "Origin": origin, "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "Authorization"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["access-control-allow-origin"], origin)
            self.assertNotIn("access-control-allow-credentials", response.headers)
            response = self.client.get("/api/items", headers={"Origin": origin})
            self.assertEqual(response.status_code, 401)
            self.assertEqual(response.headers["access-control-allow-origin"], origin)
            self.assertEqual(self.login(origin=origin).status_code, 200)
            self.assertEqual(self.login(client="web", origin=origin).status_code, 403)
        for origin in ("https://evil.example.test", "http://127.0.0.1:3.evil.example.test", "null"):
            self.assertEqual(self.login(origin=origin).status_code, 403)
            response = self.client.options("/api/items", headers={
                "Origin": origin, "Access-Control-Request-Method": "GET"})
            self.assertEqual(response.status_code, 400)
            self.assertNotIn("access-control-allow-origin", response.headers)

    def test_legacy_standalone_mode(self):
        client = self.make_client(OwnerAuth())
        self.assertFalse(client.get("/api/server-info").json()["remote_enabled"])
        self.assertFalse(client.get("/api/auth/session").json()["auth_required"])
        self.assertEqual(client.get("/api/items").status_code, 200)
        self.assertEqual(client.get("/media/cover.txt").status_code, 200)
        self.assertEqual(client.post("/api/auth/login", json={
            "password": self.password, "client": "native"}).status_code, 409)

    def test_invalid_security_configuration_fails_closed(self):
        for value in ("plaintext", "pbkdf2_sha256$1$bad$bad"):
            with self.assertRaises(ValueError):
                OwnerAuth(value)
        with self.assertRaises(ValueError):
            OwnerAuth(origins=["https://*.example.test"])

    def test_legacy_compose_wildcard_starts_without_allowing_arbitrary_origins(self):
        for password_hash in ("", self.password_hash):
            with self.subTest(authenticated=bool(password_hash)), patch.dict(os.environ, {
                "MEDIA_CATALOG_PASSWORD_HASH": password_hash,
                "ALLOWED_ORIGINS": "*,https://client.example.test",
            }):
                with self.assertLogs("api.auth", level="WARNING") as logs:
                    auth = OwnerAuth.from_environment()
                self.assertEqual(auth.origins, ["https://client.example.test"])
                self.assertIn("Ignoring legacy", logs.output[0])
                client = self.make_client(auth)
                self.assertEqual(client.get("/api/server-info").status_code, 200)
                self.assertEqual(client.get("/api/items").status_code, 401 if password_hash else 200)
                for origin in ("http://127.0.0.1:39125", "https://localhost", "https://client.example.test"):
                    response = client.options("/api/items", headers={
                        "Origin": origin, "Access-Control-Request-Method": "GET"})
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.headers["access-control-allow-origin"], origin)
                response = client.options("/api/items", headers={
                    "Origin": "https://untrusted.example.test", "Access-Control-Request-Method": "GET"})
                self.assertEqual(response.status_code, 400)
                self.assertNotIn("access-control-allow-origin", response.headers)
                self.assertNotIn("access-control-allow-credentials", response.headers)

    def test_real_app_info_never_initializes_database(self):
        # Isolate legacy search-module import side effects (private .env and logs).
        external = types.ModuleType("infrastructure.external_book_search")
        oszk = types.ModuleType("infrastructure.oszk_book_search")
        oszk.search_oszk = Mock(return_value=[])
        oszk.oszk_available = Mock(return_value=True)
        for name in ("search_open_library", "import_remote_cover", "search_mokka_z3950",
                     "search_google_gemini", "search_google_books", "build_mokka_query_debug", "gemini_available", "google_books_available"):
            setattr(external, name, Mock())
        source = Path(__file__).parents[1] / "src" / "api" / "main.py"
        spec = importlib.util.spec_from_file_location("remote_test_main", source)
        module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MEDIA_CATALOG_ENV_FILE": "",
                                    "MEDIA_CATALOG_PASSWORD_HASH": self.password_hash,
                                    "MEDIA_CATALOG_MEDIA_DIR": str(self.media),
                                    "ALLOWED_ORIGINS": ""}), patch.dict(sys.modules, {
                                        "infrastructure.external_book_search": external,
                                        "infrastructure.oszk_book_search": oszk}):
            spec.loader.exec_module(module)
        # Startup integrity checks must inspect this disposable catalog, never the
        # real library.db in the checkout where the test runner was launched.
        cwd = patch.object(module.Path, "cwd", return_value=self.media)
        cwd.start()
        self.addCleanup(cwd.stop)
        with patch.object(module, "SQLiteItemRepository", side_effect=AssertionError("DB accessed")), \
             patch.object(module, "SQLitePersonRepository", side_effect=AssertionError("DB accessed")), \
             patch.object(module, "SQLiteItemPersonRepository", side_effect=AssertionError("DB accessed")), \
             TestClient(module.app) as client:
            self.assertEqual(client.get("/api/server-info").status_code, 200)
            self.assertEqual(client.get("/api/items").status_code, 401)
            self.assertEqual(client.get("/media/cover.txt").status_code, 401)
            token = client.post("/api/auth/login", json={
                "password": self.password, "client": "native"}).json()["token"]
            repository = Mock()
            repository.get_all.return_value = []
            module.app.dependency_overrides[module.get_item_repository] = lambda: repository
            self.assertEqual(client.get("/api/items", headers={
                "Authorization": "Bearer " + token}).json(), [])
            repository.search.return_value = []
            self.assertEqual(client.get("/api/items/search?query=example", headers={
                "Authorization": "Bearer " + token}).json(), [])
            module.app.dependency_overrides[module.get_person_repository] = lambda: repository
            self.assertEqual(client.get("/api/people/search?query=example", headers={
                "Authorization": "Bearer " + token}).json(), [])
            external.search_open_library.return_value = []
            headers = {"Authorization": "Bearer " + token}
            self.assertEqual(client.get('/api/book-search?isbn=9780140328721', headers=headers).status_code, 200)
            throttled = client.get('/api/book-search?isbn=9780140328721', headers=headers)
            self.assertEqual(throttled.status_code, 429)
            self.assertEqual(throttled.headers['retry-after'], '2')
            sources = client.get('/api/book-search/sources', headers=headers).json()
            self.assertTrue(any(s['id'] == 'oszk' and s['available'] for s in sources))
            self.assertEqual(client.get('/api/book-search?source=oszk&isbn=9637485198', headers=headers).status_code, 200)
            oszk.search_oszk.assert_called_once_with(title=None, author=None, isbn='9637485198')
            throttled = client.get('/api/book-search?source=oszk&isbn=9637485198', headers=headers)
            self.assertEqual(throttled.status_code, 429)
            self.assertEqual(throttled.headers['retry-after'], '5')
            self.assertEqual(oszk.search_oszk.call_count, 1)
            module._SEARCH_NEXT['oszk'] = 0
            oszk.search_oszk.side_effect = ValueError('Invalid ISBN checksum')
            self.assertEqual(client.get('/api/book-search?source=oszk&isbn=bad', headers=headers).status_code, 422)
            module._SEARCH_NEXT['oszk'] = 0
            oszk.search_oszk.side_effect = TimeoutError('timed out')
            self.assertEqual(client.get('/api/book-search?source=oszk&isbn=9637485198', headers=headers).status_code, 504)
            module._SEARCH_NEXT['oszk'] = 0
            oszk.oszk_available.return_value = False
            self.assertEqual(client.get('/api/book-search?source=oszk&isbn=9637485198', headers=headers).status_code, 503)
        self.assertFalse((self.media / "library.db").exists())
        # Both remote clients and the existing browser operate on one repository.
        from infrastructure.sqlite_item_repository import SQLiteItemRepository
        repository = SQLiteItemRepository(str(self.media / "library.db"))
        self.addCleanup(repository.engine.dispose)
        module.app.dependency_overrides[module.get_item_repository] = lambda: repository
        with TestClient(module.app) as desktop, TestClient(module.app) as android, \
             TestClient(module.app) as browser:
            credentials = {"password": self.password, "client": "native"}
            desktop_token = desktop.post("/api/auth/login", json=credentials).json()["token"]
            android_token = android.post("/api/auth/login", json=credentials).json()["token"]
            desktop.headers["Authorization"] = "Bearer " + desktop_token
            android.headers["Authorization"] = "Bearer " + android_token
            browser.post("/api/auth/login", json={"password": self.password, "client": "web"},
                         headers={"Origin": "http://testserver"}).raise_for_status()
            created = desktop.post("/api/items", json={"title": "Shared title", "media_type": "game"})
            self.assertEqual(created.status_code, 200)
            item_id = created.json()["id"]
            self.assertEqual(android.get("/api/items").json()[0]["title"], "Shared title")
            self.assertEqual(android.put(f"/api/items/{item_id}", json={"title": "Edited remotely"}).status_code, 200)
            self.assertEqual(browser.get(f"/api/items/{item_id}").json()["title"], "Edited remotely")
            self.assertEqual(desktop.delete(f"/api/items/{item_id}").status_code, 200)
            self.assertEqual(android.get("/api/items").json(), [])


if __name__ == "__main__":
    unittest.main()
