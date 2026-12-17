"""Remote desktop boundary checks, using only the Python standard library."""
import ast
import http.client
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from desktop import AssetServer, ClientProfile, NavigationGuard, validate_server_url, test_debugging_port


class PackagedSmokeConfigurationTests(unittest.TestCase):
    def test_remote_debugging_is_explicit_and_validated(self):
        self.assertIsNone(test_debugging_port([]))
        self.assertEqual(test_debugging_port(['--test-debugging-port', '43111']), 43111)
        for port in ['0', '80', '65536']:
            with self.subTest(port=port), self.assertRaises(SystemExit):
                test_debugging_port(['--test-debugging-port', port])


class DesktopAssetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "client-ui"
        (self.root / "static").mkdir(parents=True)
        (self.root / "layouts").mkdir()
        (self.root / "index.html").write_text("offline connection screen", encoding="utf-8")
        (self.root / "static/app.js").write_text("bundled UI", encoding="utf-8")
        (self.root / "layouts/dense.css").write_text("body{}", encoding="utf-8")
        (self.root / "static/credentials.env").write_text("secret", encoding="utf-8")
        (self.root.parent / "outside.js").write_text("outside secret", encoding="utf-8")
        self.server = AssetServer(self.root)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, path, host=None, method="GET"):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            headers = {} if host is None else {"Host": host}
            connection.request(method, path, headers=headers)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_offline_ui_and_assets_serve_without_api(self):
        for path in ["/", "/index.html", "/static/app.js?v=1", "/layouts/dense.css"]:
            with self.subTest(path=path):
                status, headers, body = self.request(path)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertTrue(body)
        self.assertEqual(self.request("/api/items")[0], 404)

    def test_bundled_recognition_models_and_wasm_are_accessible(self):
        ocr = self.root / "static/photo-ocr"
        ocr.mkdir()
        for name in ["engine.wasm", "hun.traineddata", "manifest.json", "NOTICE.txt"]:
            (ocr / name).write_bytes(b"bundled recognition")
            self.assertEqual(self.request("/static/photo-ocr/" + name)[0], 200)
        self.assertEqual(self.request("/static/photo-ocr/engine.wasm")[1]["Content-Type"], "application/wasm")
        (self.root / "static/private.traineddata").write_bytes(b"not allowlisted")
        self.assertEqual(self.request("/static/private.traineddata")[0], 404)

    def test_paths_do_not_expose_repository_or_parent_files(self):
        for path in ["/../outside.js", "/static/../../outside.js", "/static/%2e%2e/%2e%2e/outside.js",
                     "/static/%252e%252e/outside.js", "/static/..%5c..%5coutside.js",
                     "/static/%00.js", "/.env", "/library.db", "/static/credentials.env",
                     "/static/", "/static/app.js/extra"]:
            with self.subTest(path=path):
                self.assertEqual(self.request(path)[0], 404)

    def test_resolved_outside_target_is_rejected(self):
        outside = self.root.parent / "outside.js"
        original = Path.resolve

        def resolve(path, *args, **kwargs):
            if path == self.root / "static/app.js":
                return outside
            return original(path, *args, **kwargs)

        with patch.object(Path, "resolve", resolve):
            self.assertEqual(self.request("/static/app.js")[0], 404)

    def test_rebinding_host_and_writes_are_rejected(self):
        for host in ["example.test", "localhost", "127.0.0.1", "127.0.0.1:1"]:
            with self.subTest(host=host):
                self.assertEqual(self.request("/", host=host)[0], 403)
        self.assertEqual(self.request("/", method="POST")[0], 501)
        self.assertEqual(self.request("http://example.test/static/app.js")[0], 403)
        self.assertEqual(self.request("/", method="HEAD")[2], b"")


class DesktopProfileTests(unittest.TestCase):
    def test_navigation_keeps_native_bridge_local(self):
        opened = []
        guard = NavigationGuard("http://127.0.0.1:9876", opened.append)
        local = SimpleNamespace(Uri="http://127.0.0.1:9876/#library", Cancel=False)
        guard.navigation_starting(None, local)
        self.assertFalse(local.Cancel)
        remote = SimpleNamespace(Uri="https://example.test/item", Cancel=False)
        guard.navigation_starting(None, remote)
        self.assertTrue(remote.Cancel)
        self.assertEqual(opened, [remote.Uri])
        for url in ["file:///private", "javascript:alert(1)", "https://user:password@example.test"]:
            args = SimpleNamespace(Uri=url, Cancel=False, Handled=False)
            guard.navigation_starting(None, args)
            self.assertTrue(args.Cancel)
            guard.new_window_requested(None, args)
            self.assertTrue(args.Handled)
        self.assertEqual(opened, [remote.Uri])

    def test_profile_persists_only_server_url_and_can_be_forgotten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "nested/client.json"
            profile = ClientProfile(path)
            self.assertEqual(profile.load_profile(), {"server_url": ""})
            profile.save_profile({"server_url": "https://catalog.example.test/"})
            expected = {"server_url": "https://catalog.example.test"}
            self.assertEqual(json.loads(path.read_text()), expected)
            self.assertEqual(ClientProfile(path).load_profile(), expected)
            with self.assertRaises(ValueError):
                profile.save_profile({"server_url": expected["server_url"], "token": "never-save"})
            self.assertNotIn("never-save", path.read_text())
            profile.save_profile({"server_url": ""})
            self.assertEqual(profile.load_profile(), {"server_url": ""})

    def test_profile_corruption_is_recoverable(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "client.json"
            for content in ["broken json", "[]", '{"token":"x"}', '{"server_url":"http://example.test"}', "x" * 4097]:
                path.write_text(content)
                self.assertEqual(ClientProfile(path).load_profile(), {"server_url": ""})

    def test_only_https_and_loopback_origins_are_accepted(self):
        for value in ["https://example.test", "https://example.test:8443", "https://catalog.example.test/library", "http://127.0.0.1:8000", "http://[::1]:8000"]:
            self.assertEqual(validate_server_url(value), value)
        self.assertEqual(validate_server_url("https://catalog.example.test/library/api/"), "https://catalog.example.test/library")
        for value in [None, [], "http://example.test", "file:///etc/passwd", "https://user:pw@example.test",
                      "https://example.test?token=x", "https://example.test#x",
                      "https://example.test:99999", "https://exam ple.test"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_server_url(value)

    def test_failed_atomic_replace_preserves_previous_profile(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "client.json"
            profile = ClientProfile(path)
            profile.save_profile({"server_url": "https://example.test"})
            with patch("desktop.os.replace", side_effect=OSError("disk error")), self.assertRaises(OSError):
                profile.save_profile({"server_url": "https://other.example.test"})
            self.assertEqual(profile.load_profile(), {"server_url": "https://example.test"})
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_launcher_has_no_backend_import_or_database_initialization(self):
        launcher = Path(__file__).resolve().parents[1] / "desktop.py"
        source = launcher.read_text(encoding="utf-8")
        imported = []
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.extend(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.append((node.module or "").split(".")[0])
        self.assertFalse(set(imported) & {"main", "src", "infrastructure", "domain", "fastapi", "sqlalchemy", "sqlite3"})
        # Import in a clean cwd, intercepting even dynamically attempted backend imports.
        check = """
import importlib.abc, importlib.util, pathlib, sys
class Guard(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] in {'main','src','infrastructure','domain','fastapi','sqlalchemy','sqlite3'}:
            raise RuntimeError('Backend import attempted: ' + fullname)
sys.meta_path.insert(0, Guard())
spec = importlib.util.spec_from_file_location('desktop', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
assert not list(pathlib.Path.cwd().rglob('*.db'))
"""
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run([sys.executable, "-B", "-c", check, str(launcher)], cwd=directory,
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
