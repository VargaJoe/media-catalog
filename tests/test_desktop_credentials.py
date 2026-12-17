"""Real current-user Windows DPAPI checks, using generated profiles only."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from desktop_catalog import DesktopCatalog
from desktop_credentials import RememberedLoginError, RememberedLoginStore, _atomic_bytes, _protect


class RememberedLoginValidationTests(unittest.TestCase):
    def test_bridge_requires_the_selected_remote_endpoint(self):
        with tempfile.TemporaryDirectory() as temporary:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(temporary))
            for selected in [False, True]:
                if selected:
                    bridge.open_catalog({"mode": "remote", "url": "https://other.example.test"})
                for action in [lambda: bridge.load_remembered_login("https://catalog.example.test"),
                               lambda: bridge.store_remembered_login("https://catalog.example.test", "Synthetic password"),
                               lambda: bridge.forget_remembered_login("https://catalog.example.test")]:
                    with self.subTest(selected=selected), self.assertRaises(RememberedLoginError) as caught:
                        action()
                    self.assertEqual(caught.exception.code, "REMEMBER_INVALID_SERVER")

    def test_invalid_inputs_never_write_or_echo_supplied_secrets(self):
        with tempfile.TemporaryDirectory() as temporary:
            profile = Path(temporary) / "profile"
            store = RememberedLoginStore(profile)
            servers = [None, {}, "", "http://remote.example.test", "https://user:private@catalog.example.test",
                       "https://catalog.example.test?token=private", "https://catalog.example.test#private",
                       "https://catalog.example.test:65536", "https://catalog.example.test/\ud800"]
            for server in servers:
                for action in [lambda: store.load(server), lambda: store.store(server, "Synthetic password"),
                               lambda: store.forget(server)]:
                    with self.subTest(server=repr(server)), self.assertRaises(RememberedLoginError) as caught:
                        action()
                    self.assertEqual(str(caught.exception), "REMEMBER_INVALID_SERVER")
                    self.assertEqual(caught.exception.code, "REMEMBER_INVALID_SERVER")
            for password in [None, [], "", " \t\r\n", "\u00a0", "x" * 1025, "\ud800", "\udfff"]:
                with self.subTest(password=repr(password)), self.assertRaises(RememberedLoginError) as caught:
                    store.store("https://catalog.example.test", password)
                self.assertEqual(str(caught.exception), "REMEMBER_INVALID_PASSWORD")
            self.assertFalse(profile.exists())


@unittest.skipUnless(os.name == "nt", "Remembered login requires real Windows current-user DPAPI")
class WindowsRememberedLoginTests(unittest.TestCase):
    server = "https://catalog.example.test/collection"
    other = "https://another.example.test/collection"
    password = "  Synthetic őrzött 🔑 password  "

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.profile = Path(self.temporary.name) / "generated-profile"
        self.store = RememberedLoginStore(self.profile / "remembered-logins")

    def tearDown(self):
        self.temporary.cleanup()

    def test_absent_load_never_creates_profile_and_explicit_forget_persists_only_a_tombstone(self):
        self.assertEqual(self.store.load(self.server), {"remembered": False})
        self.assertFalse(self.profile.exists())
        self.assertEqual(self.store.forget(self.server), {"forgotten": True})
        self.assertEqual(list(self.store.directory.iterdir()), [self.store._blocked_path(self.server)])
        self.assertEqual(self.store._blocked_path(self.server).read_bytes(), b"blocked-v1\n")

    def test_dpapi_survives_cold_process_and_preserves_exact_unicode_secret_without_plaintext(self):
        self.assertEqual(self.store.store(self.server + "/api/", self.password), {"remembered": True})
        restarted = RememberedLoginStore(self.store.directory)
        self.assertEqual(restarted.load(self.server), {"remembered": True, "password": self.password})
        record = restarted._path(self.server).read_bytes()
        self.assertLess(len(record), 16384)
        self.assertNotIn(self.password.encode("utf-8"), record)
        self.assertNotIn(self.password.encode("utf-16le"), record)
        self.assertNotIn(self.server.encode("utf-8"), record)
        code = ("import json,sys; from pathlib import Path; from desktop_credentials import RememberedLoginStore; "
                "value=json.load(sys.stdin); result=RememberedLoginStore(Path(value['path'])).load(value['server']); "
                "assert result == {'remembered':True,'password':value['password']}")
        cold = subprocess.run([sys.executable, "-c", code],
                              input=json.dumps({"path": str(self.store.directory), "server": self.server,
                                                "password": self.password}), text=True, encoding="utf-8",
                              capture_output=True, timeout=20)
        self.assertEqual(cold.returncode, 0, "Cold-process DPAPI recovery failed")
        self.assertEqual(cold.stdout, "")
        self.assertNotIn(self.password, cold.stderr)
        # The API's 1024-character bound counts astral characters correctly.
        self.store.store(self.server, "🔑" * 1024)
        self.assertEqual(restarted.load(self.server)["password"], "🔑" * 1024)

    def test_blobs_are_bound_to_exact_normalized_server_and_tamper_fails_closed(self):
        self.store.store(self.server, self.password)
        first_path = self.store._path(self.server)
        original = first_path.read_bytes()
        self.assertEqual(self.store.load(self.other), {"remembered": False})
        other_path = self.store._path(self.other)
        other_path.write_bytes(original)
        for server, content in [(self.other, original),
                                (self.server, original[:-1] + bytes([original[-1] ^ 1]))]:
            target = self.store._path(server)
            target.write_bytes(content)
            with self.subTest(server=server), self.assertRaises(RememberedLoginError) as caught:
                self.store.load(server)
            self.assertEqual(caught.exception.code, "REMEMBER_STORED_LOGIN_INVALID")
            self.assertEqual(target.read_bytes(), content)
        self.assertEqual(self.store.forget(self.other), {"forgotten": True})
        self.assertFalse(other_path.exists())
        self.assertTrue(first_path.exists())

    def test_oversized_unsupported_and_corrupt_records_are_preserved_until_explicit_forget(self):
        self.store.directory.mkdir(parents=True)
        target = self.store._path(self.server)
        for content in [b"", b"unsupported-v2", b"MC-LOGIN-1\x00", b"MC-LOGIN-1\x00corrupt", b"x" * 16385]:
            target.write_bytes(content)
            with self.subTest(size=len(content)), self.assertRaises(RememberedLoginError) as caught:
                self.store.load(self.server)
            self.assertEqual(caught.exception.code, "REMEMBER_STORED_LOGIN_INVALID")
            self.assertEqual(target.read_bytes(), content)
        self.assertEqual(self.store.forget(self.server), {"forgotten": True})
        self.assertEqual(self.store.load(self.server), {"remembered": False})

    def test_atomic_failure_keeps_previous_ciphertext_and_cleans_encrypted_temporary_file(self):
        self.store.store(self.server, self.password)
        target = self.store._path(self.server)
        original = target.read_bytes()
        replacement = "Synthetic replacement password"

        def failed_replace(source, destination):
            temporary = Path(source).read_bytes()
            self.assertNotIn(replacement.encode(), temporary)
            raise OSError("Synthetic full disk")

        with patch("desktop_credentials.os.replace", side_effect=failed_replace), \
                self.assertRaises(RememberedLoginError) as caught:
            self.store.store(self.server, replacement)
        self.assertEqual(str(caught.exception), "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertEqual(target.read_bytes(), original)
        self.assertEqual(self.store.load(self.server)["password"], self.password)
        self.assertEqual(list(self.store.directory.iterdir()), [target])

    def test_dpapi_and_file_errors_do_not_claim_success_or_log_secret(self):
        with patch("desktop_credentials._protect", side_effect=OSError("Synthetic failure")), \
                self.assertRaises(RememberedLoginError) as caught:
            self.store.store(self.server, self.password)
        self.assertEqual(str(caught.exception), "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertFalse(self.profile.exists())
        self.store.directory.mkdir(parents=True)
        target = self.store._path(self.server)
        target.mkdir()
        for action in [lambda: self.store.load(self.server), lambda: self.store.store(self.server, self.password),
                       lambda: self.store.forget(self.server)]:
            with self.assertRaises(RememberedLoginError) as caught:
                action()
            self.assertEqual(str(caught.exception), "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertTrue(target.is_dir())

    def test_desktop_session_history_close_and_exit_do_not_expose_or_forget_password(self):
        first = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        first.open_catalog({"mode": "remote", "url": self.server})
        self.assertEqual(first.store_remembered_login(self.server, self.password), {"remembered": True})
        first.close_catalog()
        first.open_catalog({"mode": "remote", "url": self.other})
        self.assertEqual(first.store_remembered_login(self.other, "Other synthetic secret"), {"remembered": True})
        first.close_catalog()
        first.open_catalog({"mode": "remote", "url": self.server})
        first.set_catalog_resume(True)
        first._shutdown()
        restarted = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        for state in [restarted.load_catalog_session(), restarted.close_catalog(), restarted.load_operation_markers()]:
            serialized = json.dumps(state)
            self.assertNotIn(self.password, serialized)
            self.assertNotIn('"password"', serialized)
            self.assertNotIn('"remembered"', serialized)
        with self.assertRaises(RememberedLoginError):
            restarted.load_remembered_login(self.server)
        restarted.open_catalog({"mode": "remote", "url": self.server})
        self.assertEqual(restarted.load_remembered_login(self.server),
                         {"remembered": True, "password": self.password})
        self.assertEqual(restarted.forget_remembered_login(self.server), {"forgotten": True})
        self.assertEqual(restarted.load_remembered_login(self.server), {"remembered": False})
        restarted.close_catalog()
        restarted.open_catalog({"mode": "remote", "url": self.other})
        self.assertEqual(restarted.load_remembered_login(self.other)["password"], "Other synthetic secret")
        for path in self.profile.rglob("*"):
            if path.is_file():
                self.assertNotIn(self.password.encode(), path.read_bytes())

    def test_failed_ciphertext_delete_blocks_cold_load_until_explicit_new_store(self):
        self.store.store(self.server, self.password)
        target = self.store._path(self.server)
        original = target.read_bytes()
        unlink = Path.unlink

        def failed_delete(path, *args, **kwargs):
            if path == target:
                raise PermissionError("Synthetic locked ciphertext")
            return unlink(path, *args, **kwargs)

        with patch("desktop_credentials.Path.unlink", autospec=True, side_effect=failed_delete), \
                self.assertRaises(RememberedLoginError) as caught:
            self.store.forget(self.server)
        self.assertEqual(caught.exception.code, "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertEqual(target.read_bytes(), original)
        restarted = RememberedLoginStore(self.store.directory)
        self.assertEqual(restarted.load(self.server), {"remembered": False})
        self.assertEqual(restarted.store(self.server, "Explicit synthetic replacement"), {"remembered": True})
        self.assertFalse(restarted._blocked_path(self.server).exists())
        self.assertFalse(restarted._policy_path(self.server).exists())
        self.assertEqual(restarted.load(self.server)["password"], "Explicit synthetic replacement")

    def test_before_tombstone_failure_is_blocked_by_native_profile_policy_after_cold_resume(self):
        bridge = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        bridge.open_catalog({"mode": "remote", "url": self.server})
        bridge.set_catalog_resume(True)
        bridge.store_remembered_login(self.server, self.password)
        original = self.store._path(self.server).read_bytes()

        def deny_ciphertext_directory(path, content):
            if path.parent == self.store.directory:
                raise PermissionError("Synthetic read-only ciphertext directory")
            return _atomic_bytes(path, content)

        with patch("desktop_credentials._atomic_bytes", side_effect=deny_ciphertext_directory), \
                self.assertRaises(RememberedLoginError) as caught:
            bridge.forget_remembered_login(self.server)
        self.assertEqual(caught.exception.code, "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertFalse(self.store._blocked_path(self.server).exists())
        self.assertEqual(self.store._policy_path(self.server).read_bytes(), b"blocked-v1\n")
        self.assertEqual(self.store._path(self.server).read_bytes(), original)
        bridge._shutdown()
        cold = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        state = cold.load_catalog_session()
        self.assertEqual(state["active"]["url"], self.server)
        self.assertEqual(cold.load_remembered_login(self.server), {"remembered": False})
        self.assertNotIn("remembered", json.dumps(state))
        cold.store_remembered_login(self.server, "Explicit synthetic replacement")
        self.assertEqual(cold.load_remembered_login(self.server)["password"], "Explicit synthetic replacement")
        self.assertFalse(self.store._policy_path(self.server).exists())

    def test_total_native_write_failure_reports_error_and_blocks_same_process_load_retry(self):
        self.store.store(self.server, self.password)
        target = self.store._path(self.server)
        original = target.read_bytes()
        with patch("desktop_credentials._atomic_bytes", side_effect=PermissionError("Synthetic total write failure")), \
                self.assertRaises(RememberedLoginError) as caught:
            self.store.forget(self.server)
        self.assertEqual(caught.exception.code, "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertEqual(self.store.load(self.server), {"remembered": False})
        self.assertEqual(target.read_bytes(), original)
        self.assertFalse(self.store._policy_path(self.server).exists())
        # With every durable write denied, no new process can learn this new
        # suppression decision. The API reports failure instead of promising it.

    def test_failed_tombstone_removal_never_enables_a_new_login(self):
        self.store.forget(self.server)
        tombstone = self.store._blocked_path(self.server)
        unlink = Path.unlink

        def failed_delete(path, *args, **kwargs):
            if path == tombstone:
                raise PermissionError("Synthetic locked tombstone")
            return unlink(path, *args, **kwargs)

        with patch("desktop_credentials.Path.unlink", autospec=True, side_effect=failed_delete), \
                self.assertRaises(RememberedLoginError) as caught:
            self.store.store(self.server, self.password)
        self.assertEqual(caught.exception.code, "REMEMBER_STORAGE_UNAVAILABLE")
        self.assertEqual(RememberedLoginStore(self.store.directory).load(self.server), {"remembered": False})

    def test_cross_instance_forget_waits_for_store_and_blocks_its_completed_ciphertext(self):
        other = RememberedLoginStore(self.store.directory)
        encrypting, release, forgetting, tombstone = (threading.Event() for _ in range(4))

        def protect(data, entropy):
            encrypting.set()
            if not release.wait(5):
                raise TimeoutError("Synthetic store was not released")
            return _protect(data, entropy)

        def atomic(path, content):
            if path.suffix == ".blocked":
                tombstone.set()
            return _atomic_bytes(path, content)

        def forget():
            forgetting.set()
            return other.forget(self.server)

        with patch("desktop_credentials._protect", side_effect=protect), \
                patch("desktop_credentials._atomic_bytes", side_effect=atomic), \
                ThreadPoolExecutor(max_workers=2) as workers:
            stored = workers.submit(self.store.store, self.server, self.password)
            try:
                self.assertTrue(encrypting.wait(3))
                forgotten = workers.submit(forget)
                self.assertTrue(forgetting.wait(3))
                self.assertFalse(tombstone.wait(.2), "Forget overtook an in-progress store in another shell")
            finally:
                release.set()
            self.assertEqual(stored.result(5), {"remembered": True})
            self.assertEqual(forgotten.result(5), {"forgotten": True})
        self.assertEqual(RememberedLoginStore(self.store.directory).load(self.server), {"remembered": False})


if __name__ == "__main__":
    unittest.main()
