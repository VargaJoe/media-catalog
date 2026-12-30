"""Real catalog subprocess and durable lifecycle checks, always in isolated data."""
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
from types import SimpleNamespace
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from unittest.mock import Mock, patch

from desktop_catalog import CatalogSession, DesktopCatalog, _load_operation_markers


class SessionTests(unittest.TestCase):
    def test_orders_survive_origin_changes_and_reject_stale_writes(self):
        with tempfile.TemporaryDirectory() as work:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(work))
            first = {"mode": "remote", "url": "https://first.example.test"}
            second = DesktopCatalog("http://127.0.0.1:43112", Path(work))
            key = bridge.open_catalog(first)["order_key"]
            bridge.save_catalog_order(key, "author:desc")
            bridge.close_catalog()
            other = bridge.open_catalog({"mode": "remote", "url": "https://other.example.test"})
            self.assertIsNone(other["order"])
            with self.assertRaises(ValueError):
                bridge.save_catalog_order(key, "recent:asc")
            with self.assertRaises(ValueError):
                bridge.save_catalog_order(other["order_key"], "unexpected")
            bridge.save_catalog_order(other["order_key"], "modified:asc")
            bridge.close_catalog()
            second.open_catalog({"mode": "remote", "url": "https://third.example.test"})
            second.save_catalog_page("library")
            second.close_catalog()
            restarted = DesktopCatalog("http://127.0.0.1:45222", Path(work))
            session = restarted.open_catalog(first)
            self.assertEqual(session["order"], "author:desc")
            restarted.close_catalog()
            self.assertEqual(restarted.open_catalog(other["active"])["order"], "modified:asc")

    def test_personal_pages_survive_native_session_restart(self):
        with tempfile.TemporaryDirectory() as work:
            for page in ("history", "progress", "lists"):
                with self.subTest(page=page):
                    bridge = DesktopCatalog("http://127.0.0.1:43111", Path(work))
                    bridge.set_catalog_resume(True)
                    bridge.open_catalog({"mode": "remote", "url": "https://catalog.example.test"})
                    bridge.save_catalog_page(page)
                    resumed = DesktopCatalog("http://127.0.0.1:45222", Path(work))
                    self.assertEqual(resumed.load_catalog_session()["active"]["page"], page)

    def test_close_is_distinct_from_exit_and_history(self):
        with tempfile.TemporaryDirectory() as work:
            profile = Path(work) / "profile"
            first = DesktopCatalog("http://127.0.0.1:43111", profile)
            self.assertIsNone(first.load_catalog_session()["active"])
            first.set_catalog_resume(True)
            first.open_catalog({"mode": "remote", "url": "https://catalog.example.test"})
            first.save_catalog_page("people")
            first._shutdown()  # exit keeps an open catalog recoverable
            resumed = DesktopCatalog(first._origin, profile)
            self.assertEqual(resumed.load_catalog_session()["active"]["page"], "people")
            resumed.close_catalog()
            closed = DesktopCatalog(first._origin, profile).load_catalog_session()
            self.assertIsNone(closed["active"])
            self.assertEqual(len(closed["history"]), 1)
            self.assertTrue(closed["resume_on_start"])

    def test_disabled_resume_consumes_session_without_using_history(self):
        with tempfile.TemporaryDirectory() as work:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(work))
            bridge.open_catalog({"mode": "remote", "url": "https://catalog.example.test"})
            state = DesktopCatalog(bridge._origin, Path(work)).load_catalog_session()
            self.assertIsNone(state["active"])
            self.assertEqual(len(state["history"]), 1)

    def test_missing_local_never_creates_or_falls_back(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            bridge = DesktopCatalog("http://127.0.0.1:43111", root / "profile")
            with self.assertRaises(ValueError):
                bridge.open_catalog({"mode": "local", "path": str(root / "missing")})
            self.assertFalse((root / "missing").exists())
            self.assertIsNone(bridge._active)
            self.assertIsNone(bridge._runtime.process)
            bridge.open_catalog({"mode": "remote", "url": "https://unreachable.example.test"})
            self.assertEqual(bridge._active["mode"], "remote")
            self.assertIsNone(bridge._runtime.process)

    def test_profile_rejects_credentials_and_atomic_failure_preserves_state(self):
        with tempfile.TemporaryDirectory() as work:
            state = CatalogSession(Path(work) / "session.json")
            state.activate({"mode": "remote", "url": "https://catalog.example.test"})
            old = state.data.copy()
            with patch("desktop_catalog.os.replace", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    state.update(active=None)
            self.assertEqual(state.data, old)
            self.assertEqual(CatalogSession(state.path).data, old)
            with self.assertRaises(ValueError):
                state.activate({"mode": "remote", "url": "https://catalog.example.test", "token": "secret"})
            self.assertNotIn("secret", state.path.read_text())


class SkinLibraryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.profile = Path(temporary.name) / "profile"
        self.bridge = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        self.options = {"order": ["title", "links"], "fields": ["title", "isbn_13", "3D"]}
        self.payload = json.dumps({"packages": {"vmcs-example": "UEsDBA=="},
                                   "preferences": {"dense-v1": self.options, "vmcs-example": self.options}})

    def test_library_survives_catalog_switches_and_changes_of_origin(self):
        self.assertEqual(self.bridge.read_skin_library(), "")
        self.assertFalse(self.profile.exists())
        self.assertTrue(self.bridge.save_skin_library(self.payload))
        for host in ("one", "two"):
            self.bridge.open_catalog({"mode": "remote", "url": f"https://{host}.example.test"})
            self.assertEqual(self.bridge.read_skin_library(), self.payload)
            self.bridge.close_catalog()
        self.assertNotIn("packages", (self.profile / "catalog-session.json").read_text())
        self.assertEqual(DesktopCatalog("http://127.0.0.1:45222", self.profile).read_skin_library(), self.payload)

    def test_second_window_cannot_overwrite_changes_it_has_not_loaded(self):
        second = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        empty = '{"packages":{},"preferences":{}}'
        self.assertEqual(second.read_skin_library(), "")
        self.bridge.save_skin_library(self.payload)
        with self.assertRaises(ValueError):
            second.save_skin_library(empty)
        self.assertEqual(second.read_skin_library(), self.payload)
        self.assertTrue(second.save_skin_library(empty))
        with self.assertRaises(ValueError):
            self.bridge.save_skin_library(self.payload)
        self.assertEqual(self.bridge.read_skin_library(), empty)

    def test_v2_profile_isolated_atomic_and_separate_from_v1(self):
        data = {"version": 2, "packages": {"vmcs-next": "QQ=="}, "preferences": {"vmcs-next": self.options},
                "display": {"vmcs-next": {"card.opacity": 92, "rating.visible": False, "cover.width": 120}},
                "selected": "vmcs-next"}
        self.assertEqual(self.bridge.read_skin_library_v2(), "")
        self.bridge.save_skin_library(self.payload)
        other = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        self.assertEqual(other.read_skin_library(), self.payload)
        saved = json.dumps(data)
        self.bridge.save_skin_library_v2(saved)
        self.assertEqual((self.profile / "skin-library-v2.json").read_text(), saved)
        self.assertEqual(self.bridge.read_skin_library(), self.payload)
        isolated = DesktopCatalog("http://127.0.0.1:45222", self.profile / "another")
        self.assertEqual(isolated.read_skin_library_v2(), "")
        with self.assertRaises(ValueError):
            other.save_skin_library(self.payload)
        self.assertEqual(other.read_skin_library_v2(), saved)
        with patch("desktop_catalog.os.replace", side_effect=OSError()), self.assertRaises(OSError):
            other.save_skin_library_v2(json.dumps({**data, "selected": ""}))
        for invalid in [{"version": 1}, {"selected": "vmcs-missing"}, {"preferences": {"dense-v1": self.options}},
                        {"display": {"vmcs-next": {"rating.visible": 1}}},
                        {"display": {"vmcs-next": {"cover.width": 241}}},
                        {"display": {"vmcs-next": {"card.opacity": 87}}},
                        {"display": {"vmcs-next": {"unknown": 1}}},
                        {"packages": {"vmcs-next": "QQ==", "vmcs-example": "QQ=="}},
                        {"packages": {"vmcs-next": "QQ==", **{f"vmcs-key{i}": "QQ==" for i in range(23)}}}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                other.save_skin_library_v2(json.dumps({**data, **invalid}))
        with self.assertRaises(ValueError):
            other.save_skin_library_v2(saved.ljust(4 * 1024 * 1024))
        self.assertEqual(other.read_skin_library_v2(), saved)
        self.assertEqual(other.read_skin_library(), self.payload)

    def test_display_preferences_accept_only_builtins_and_community_ids(self):
        longest = "vmcs-" + "a" * 48
        for layout in ("dense-v1", "comfortable-v1", "detailed-v1", "timeline-v1", "vmcs-a0-", longest):
            selection = {"layout": layout, "appearance": "dark"}
            self.bridge.save_catalog_preferences(selection)
            restarted = DesktopCatalog("http://127.0.0.1:45222", self.profile)
            self.assertEqual(restarted.load_catalog_session()["preferences"], selection)
        for layout in ("vmcs-a0", "vmcs-0ab", "vmcs-Test", "vmcs-őab", "vmcs-abc\n",
                       "vmcs-../test", "vmcs-a_b", longest + "a", [], None):
            with self.subTest(layout=layout), self.assertRaises(ValueError):
                self.bridge.save_catalog_preferences({"layout": layout, "appearance": "system"})
        with self.assertRaises(ValueError):
            self.bridge.save_catalog_preferences({"layout": "dense-v1", "appearance": "vmcs-abc"})
        self.assertEqual(self.bridge.load_catalog_session()["preferences"], selection)

    def test_invalid_or_failed_writes_preserve_library(self):
        self.bridge.save_skin_library(self.payload)
        invalid = [
            None, {}, "", "[]", self.payload + "ő", '{"packages": {}, "preferences": {}, "packages": {}}',
            json.dumps({"packages": {}, "preferences": {}, "path": "/elsewhere"}),
        ]
        for packages in ([], {"dense-v1": "QQ=="}, {"vmcs-../save": "QQ=="}, {"vmcs-abc": "QQ="},
                         {"vmcs-abc": ""}, {"vmcs-abc": []}, {f"vmcs-key{i}": "QQ==" for i in range(25)}):
            invalid.append(json.dumps({"packages": packages, "preferences": {}}))
        for preferences in ([], {"unknown": self.options}, {"vmcs-abc": {**self.options, "token": "test"}},
                            {"dense-v1": {"fields": []}}, {"dense-v1": {**self.options, "order": "title"}},
                            *({"dense-v1": {**self.options, "fields": [key]}}
                              for key in ("../path", "", "a" * 65, "ő", 2, {}))):
            invalid.append(json.dumps({"packages": {}, "preferences": preferences}))
        for index, value in enumerate(invalid):
            with self.subTest(index=index), self.assertRaises(ValueError):
                self.bridge.save_skin_library(value)
        with patch("desktop_catalog.os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.bridge.save_skin_library('{"packages":{},"preferences":{}}')
        self.assertEqual(self.bridge.read_skin_library(), self.payload)
        self.assertEqual(list(self.profile.glob("*.tmp")), [])

    def test_exact_library_limit_and_corrupt_file_recovery(self):
        library = {"packages": {f"vmcs-key{i}": "QQ==" for i in range(24)}, "preferences": {}}
        payload = json.dumps(library).ljust(4 * 1024 * 1024)
        self.assertTrue(self.bridge.save_skin_library(payload))
        self.assertEqual(self.bridge.read_skin_library(), payload)
        with self.assertRaises(ValueError):
            self.bridge.save_skin_library(payload + " ")
        path = self.profile / "skin-library.json"
        self.assertEqual(path.read_bytes(), payload.encode("ascii"))
        for corrupt in (b"\xff", b"{}", (payload + " ").encode("ascii")):
            path.write_bytes(corrupt)
            with self.assertRaises(ValueError):
                self.bridge.read_skin_library()
            self.assertEqual(path.read_bytes(), corrupt)


class OperationMarkerTests(unittest.TestCase):
    photo_key = "media-catalog.photo-save.v1"
    import_key = "media-catalog.pending-import.v1"
    catalog = "local:windows:" + "a" * 64

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.profile = Path(self.temporary.name) / "profile"
        self.path = self.profile / "catalog-operations.json"
        self.bridge = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        self.photo = json.dumps({"id": "12345678-1234-4234-8234-123456789012",
                                 "catalog": self.catalog, "server": "Őrzött katalógus"}, ensure_ascii=False)
        self.imported = json.dumps({"catalog": self.catalog, "server": "Őrzött katalógus"}, ensure_ascii=False)

    def tearDown(self):
        self.temporary.cleanup()

    def test_absent_read_does_not_create_profile_or_storage(self):
        self.assertEqual(self.bridge.load_operation_markers(), {})
        self.assertFalse(self.profile.exists())

    def test_markers_survive_new_origin_and_catalog_close_separately_from_session(self):
        expected = {self.photo_key: self.photo, self.import_key: self.imported}
        self.bridge.save_operation_marker(self.photo_key, self.photo)
        self.assertEqual(self.bridge.save_operation_marker(self.import_key, self.imported), expected)
        self.bridge.open_catalog({"mode": "remote", "url": "https://catalog.example.test"})
        self.bridge.close_catalog()
        restarted = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        self.assertIsNone(restarted.load_catalog_session()["active"])
        self.assertEqual(restarted.load_operation_markers(), expected)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), expected)
        self.assertNotIn("operations", restarted.load_catalog_session())

    def test_deleting_one_marker_preserves_other_and_unknown_keys_cannot_delete(self):
        self.bridge.save_operation_marker(self.photo_key, self.photo)
        self.bridge.save_operation_marker(self.import_key, self.imported)
        self.assertEqual(self.bridge.save_operation_marker(self.photo_key, None, self.photo), {self.import_key: self.imported})
        before = self.path.read_bytes()
        for key in ["token", "../client.json", None, [], 1]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.bridge.save_operation_marker(key, None)
            self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.bridge.save_operation_marker(self.import_key, None, self.imported), {})
        self.assertEqual(self.bridge.load_operation_markers(), {})

    def test_native_remote_and_unidentified_legacy_owners_are_preserved_without_inference(self):
        owners = [self.catalog, "local:android:12345678-1234-3234-8234-123456789012",
                  "https://catalog.example.test/library", "http://127.0.0.1:43111"]
        for owner in owners:
            serialized = json.dumps({"catalog": owner, "server": "Selected catalog"})
            with self.subTest(owner=owner):
                self.assertEqual(self.bridge.save_operation_marker(self.import_key, serialized)[self.import_key], serialized)
                self.bridge.save_operation_marker(self.import_key, None, serialized)
        legacy = json.dumps({"server": "http://127.0.0.1:43111"})
        self.bridge.save_operation_marker(self.import_key, legacy)
        self.assertEqual(json.loads(self.bridge.load_operation_markers()[self.import_key]),
                         {"server": "http://127.0.0.1:43111"})
        photo_legacy = json.dumps({"id": "12345678-1234-4234-8234-123456789012", "server": "https://catalog.example.test"})
        self.bridge.save_operation_marker(self.photo_key, photo_legacy)
        self.assertEqual(self.bridge.load_operation_markers()[self.photo_key], photo_legacy)

    def test_typed_bounded_payload_validation_never_overwrites_good_state(self):
        self.bridge.save_operation_marker(self.import_key, self.imported)
        before = self.path.read_bytes()
        invalid = [[], {}, 123, "", "null", "[]", "{broken", "[" * 1500 + "]" * 1500, " " * 4097,
                   json.dumps({"server": "x", "photo": "private bytes"}),
                   json.dumps({"server": "x", "token": "private credential"}),
                   json.dumps({"server": "x", "password": "private credential"}),
                   json.dumps({"server": []}), json.dumps({"server": ""}),
                   json.dumps({"server": "x" * 2049}),
                   json.dumps({"server": "x", "catalog": None}),
                   json.dumps({"server": "x", "catalog": "local:windows:" + "a" * 63}),
                   json.dumps({"server": "x", "catalog": "local:android:not-a-uuid"}),
                   json.dumps({"server": "x", "catalog": "https://user:password@catalog.example.test"}),
                   json.dumps({"server": "x", "catalog": "https://catalog.example.test?token=private"}),
                   json.dumps({"server": "x", "catalog": "https://catalog.example.test/"}),
                   json.dumps({"server": "x", "catalog": "http://remote.example.test"}),
                   '{"server":"x","server":"y"}',
                   json.dumps({"server": "界" * 1500}, ensure_ascii=False)]
        for serialized in invalid:
            with self.subTest(serialized=repr(serialized)[:100]), self.assertRaises(ValueError):
                self.bridge.save_operation_marker(self.import_key, serialized)
            self.assertEqual(self.path.read_bytes(), before)
        for identifier in [None, 1, "not-a-uuid", "12345678-1234-1234-8234-123456789012",
                           "{12345678-1234-4234-8234-123456789012}"]:
            with self.subTest(identifier=identifier), self.assertRaises(ValueError):
                self.bridge.save_operation_marker(self.photo_key, json.dumps({"id": identifier, "server": "x"}))
            self.assertEqual(self.path.read_bytes(), before)
        with self.assertRaises(ValueError):
            self.bridge.save_operation_marker(self.import_key, self.photo)
        self.assertEqual(self.path.read_bytes(), before)

    def test_corrupt_existing_file_blocks_reads_saves_and_deletes_without_wiping_bytes(self):
        self.profile.mkdir()
        invalid = [b"broken JSON", b"[]", b"[" * 1500 + b"]" * 1500,
                   b'{"token":"private"}', b'{}' + b" " * 16384,
                   json.dumps({self.photo_key: {"server": "x"}}).encode(),
                   json.dumps({self.photo_key: json.dumps({"id": "bad", "server": "x"})}).encode(),
                   json.dumps({self.import_key: json.dumps({"server": "x", "token": "private"})}).encode(),
                   json.dumps({self.import_key: " " * 4097}).encode(),
                   ('{"' + self.import_key + '":"{\\"server\\":\\"x\\"}","' + self.import_key + '":"{\\"server\\":\\"y\\"}"}').encode(),
                   b"\xff"]
        for content in invalid:
            self.path.write_bytes(content)
            with self.subTest(content=repr(content)[:100]):
                for operation in [self.bridge.load_operation_markers,
                                  lambda: self.bridge.save_operation_marker(self.photo_key, self.photo),
                                  lambda: self.bridge.save_operation_marker(self.photo_key, None)]:
                    with self.assertRaisesRegex(ValueError, "catalog-operations.json"):
                        operation()
                    self.assertEqual(self.path.read_bytes(), content)
                    self.assertEqual(list(self.profile.iterdir()), [self.path])

    def test_failed_atomic_replace_preserves_both_markers_and_removes_temporary_file(self):
        self.bridge.save_operation_marker(self.photo_key, self.photo)
        self.bridge.save_operation_marker(self.import_key, self.imported)
        before = self.path.read_bytes()
        with patch("desktop_catalog.os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.bridge.save_operation_marker(self.photo_key, None, self.photo)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.bridge.load_operation_markers(), {self.photo_key: self.photo, self.import_key: self.imported})
        self.assertEqual(list(self.profile.iterdir()), [self.path])

    def test_stale_instance_cannot_replace_or_clear_another_pending_operation(self):
        stale = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        self.assertEqual(stale.load_operation_markers(), {})
        self.bridge.save_operation_marker(self.photo_key, self.photo)
        self.bridge.save_operation_marker(self.import_key, self.imported)
        before = self.path.read_bytes()
        replacement = json.dumps({"id": "87654321-1234-4234-8234-123456789012",
                                  "catalog": self.catalog, "server": "Next operation"})
        for value, expected in [(replacement, None), (None, None), (replacement, self.photo), (self.photo, None)]:
            with self.subTest(value=value, expected=expected), self.assertRaisesRegex(ValueError, "Töltsd újra"):
                stale.save_operation_marker(self.photo_key, value, expected)
            self.assertEqual(self.path.read_bytes(), before)
        # Identical CLZ owner strings cannot authorize a second import from a
        # stale empty instance: unlike photo IDs, they are shared by operations.
        with self.assertRaisesRegex(ValueError, "Töltsd újra"):
            stale.save_operation_marker(self.import_key, self.imported, None)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(stale.save_operation_marker(self.photo_key, self.photo, self.photo),
                         {self.photo_key: self.photo, self.import_key: self.imported})
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(stale.save_operation_marker(self.photo_key, None, self.photo), {self.import_key: self.imported})
        self.assertEqual(stale.save_operation_marker(self.photo_key, replacement),
                         {self.photo_key: replacement, self.import_key: self.imported})
        after = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, "Töltsd újra"):
            self.bridge.save_operation_marker(self.photo_key, None, self.photo)
        self.assertEqual(self.path.read_bytes(), after)

    def test_old_import_ack_cannot_clear_a_new_operation_on_the_same_catalog(self):
        first = json.dumps({"server": "Same catalog", "catalog": self.catalog,
                            "id": "12345678-1234-4234-8234-123456789012"})
        second = json.dumps({"server": "Same catalog", "catalog": self.catalog,
                             "id": "87654321-1234-4234-8234-123456789012"})
        self.bridge.save_operation_marker(self.import_key, first)
        self.bridge.save_operation_marker(self.import_key, None, first)
        self.bridge.save_operation_marker(self.import_key, second)
        before = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, "Töltsd újra"):
            self.bridge.save_operation_marker(self.import_key, None, first)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.bridge.load_operation_markers()[self.import_key], second)

    def test_failed_first_write_can_be_retried_after_windows_mutex_release(self):
        with patch("desktop_catalog.os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.bridge.save_operation_marker(self.photo_key, self.photo)
        self.assertFalse(self.path.exists())
        other = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        with ThreadPoolExecutor(max_workers=1) as worker:
            self.assertEqual(worker.submit(other.save_operation_marker, self.photo_key, self.photo).result(12),
                             {self.photo_key: self.photo})

    @unittest.skipUnless(os.name == "nt", "Cross-instance locking is a Windows shell boundary")
    def test_windows_profile_mutex_serializes_separate_instance_read_check_write(self):
        other = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        first_read, second_read, release_first = threading.Event(), threading.Event(), threading.Event()
        first_thread = []

        def load(path):
            if threading.get_ident() == first_thread[0]:
                value = _load_operation_markers(path)
                first_read.set()
                if not release_first.wait(5):
                    raise TimeoutError("Test did not release its first writer")
                return value
            second_read.set()
            return _load_operation_markers(path)

        def first_save():
            first_thread.append(threading.get_ident())
            return self.bridge.save_operation_marker(self.photo_key, self.photo)

        with patch("desktop_catalog._load_operation_markers", side_effect=load), ThreadPoolExecutor(max_workers=2) as workers:
            first = workers.submit(first_save)
            self.assertTrue(first_read.wait(3))
            second = workers.submit(other.save_operation_marker, self.import_key, self.imported)
            try:
                self.assertFalse(second_read.wait(.2), "Second instance read stale state before the first write completed")
            finally:
                release_first.set()
            first.result(5)
            second.result(5)
        self.assertEqual(self.bridge.load_operation_markers(), {self.photo_key: self.photo, self.import_key: self.imported})


class PersonalOperationMarkerTests(unittest.TestCase):
    key = "media-catalog.personal.pending.v1"
    catalog = "12345678-1234-4234-8234-123456789012"
    other_catalog = "22345678-1234-4234-8234-123456789012"

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir=Path.cwd() / ".build")
        self.profile = Path(self.temporary.name) / "profile"
        self.path = self.profile / "catalog-operations.json"
        self.bridge = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        self.addCleanup(self.temporary.cleanup)

    def body(self, catalog=None, **changes):
        return json.dumps({"request_id": self.catalog, "catalog_id": catalog or self.catalog,
                           "operation": "create_entry", "payload": {"note": "Őrzött pontos szöveg"}, **changes},
                          ensure_ascii=False)

    def marker(self, body=None, catalog=None):
        return json.dumps([{"catalog_id": catalog or self.catalog, "body": body or self.body()}], ensure_ascii=False)

    def test_exact_commands_survive_restart_and_new_port_without_changing_old_markers(self):
        old_key, old = "media-catalog.pending-import.v1", '{"server":"Generated catalog"}'
        self.bridge.save_operation_marker(old_key, old)
        body = " \n" + self.body(payload={"note": "界" * 2000, "members": [{"note": "quoted \\\"text\\\""}]}) + " \n"
        raw = " \n" + self.marker(body) + " \n"
        self.bridge.save_operation_marker(self.key, raw)
        restarted = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        self.assertEqual(restarted.load_operation_markers(), {old_key: old, self.key: raw})
        self.assertEqual(json.loads(restarted.load_operation_markers()[self.key])[0]["body"], body)

    def test_personal_array_replacement_requires_exact_cas_and_legacy_markers_stay_immutable(self):
        first = self.marker()
        stale = DesktopCatalog("http://127.0.0.1:45222", self.profile)
        self.assertEqual(stale.load_operation_markers(), {})
        self.bridge.save_operation_marker(self.key, first)
        records = json.loads(first) + [{"catalog_id": self.other_catalog, "body": self.body(self.other_catalog)}]
        second = json.dumps(records, ensure_ascii=False)
        self.bridge.save_operation_marker(self.key, second, first)
        before = self.path.read_bytes()
        for value, expected in [(None, first), (first, None), ("[]", first)]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                stale.save_operation_marker(self.key, value, expected)
            self.assertEqual(self.path.read_bytes(), before)
        stale.save_operation_marker(self.key, "[]", second)
        self.assertEqual(stale.load_operation_markers()[self.key], "[]")
        stale.save_operation_marker(self.key, None, "[]")
        old_key, old = "media-catalog.pending-import.v1", '{"server":"Generated"}'
        self.bridge.save_operation_marker(old_key, old)
        with self.assertRaises(ValueError):
            self.bridge.save_operation_marker(old_key, '{"server":"Replacement"}', old)
        self.assertEqual(self.bridge.load_operation_markers(), {old_key: old})

    def test_invalid_records_commands_and_nonfinite_or_excessive_json_preserve_existing_bytes(self):
        good = self.marker()
        self.bridge.save_operation_marker(self.key, good)
        before = self.path.read_bytes()
        invalid_bodies = [
            "{}", "[]", self.body(request_id="bad"), self.body(catalog_id=self.other_catalog),
            self.body(operation=""), self.body(operation="not an operation"), self.body(payload=[]),
            self.body(token="private credential"), self.body(payload={"amount": float("nan")}),
            self.body(payload={"amount": float("inf")}), self.body(payload={"amount": 10 ** 400}),
            self.body(payload={"note": "\ud800"}), self.body(payload={"note": "界" * 90000}),
            self.body().replace('"operation":', '"operation":"other","operation":'),
            self.body(payload={"nested": json.loads("[" * 34 + "0" + "]" * 34)}),
        ]
        invalid = ["{}", "null", "[{broken]", "[{},]", json.dumps([{}]),
                   self.marker(catalog="local:windows:" + "a" * 64),
                   json.dumps([{"catalog_id": self.catalog, "body": self.body(), "token": "credential"}]),
                   json.dumps([{"catalog_id": self.catalog, "body": {}}]),
                   json.dumps(json.loads(good) * 2),
                   json.dumps([{"catalog_id": f"{index}2345678-1234-4234-8234-123456789012", "body": self.body()}
                               for index in range(5)]),
                   good + " " * 1100000]
        # ensure_ascii keeps the escaped surrogate representable while native validation rejects it.
        invalid.extend(json.dumps([{"catalog_id": self.catalog, "body": body}]) for body in invalid_bodies)
        for serialized in invalid:
            with self.subTest(serialized=repr(serialized)[:100]), self.assertRaises(ValueError):
                self.bridge.save_operation_marker(self.key, serialized, good)
            self.assertEqual(self.path.read_bytes(), before)

    def test_four_maximum_bodies_are_durable_and_fifth_catalog_is_rejected(self):
        records = []
        for index in range(4):
            catalog = f"{index}2345678-1234-4234-8234-123456789012"
            body = self.body(catalog)
            body += " " * (262144 - len(body.encode("utf-8")))
            records.append({"catalog_id": catalog, "body": body})
        raw = json.dumps(records, ensure_ascii=False)
        self.bridge.save_operation_marker(self.key, raw)
        self.assertEqual(DesktopCatalog("http://127.0.0.1:45222", self.profile).load_operation_markers()[self.key], raw)
        records.append({"catalog_id": self.other_catalog, "body": self.body(self.other_catalog)})
        with self.assertRaises(ValueError):
            self.bridge.save_operation_marker(self.key, json.dumps(records, ensure_ascii=False), raw)
        self.assertEqual(self.bridge.load_operation_markers()[self.key], raw)
        empty = json.dumps({self.key: "[]"}).encode("utf-8")
        exact = empty + b" " * (1200000 - len(empty))
        self.path.write_bytes(exact)
        self.assertEqual(self.bridge.load_operation_markers()[self.key], "[]")
        self.path.write_bytes(exact + b" ")
        with self.assertRaises(ValueError):
            self.bridge.load_operation_markers()
        with self.assertRaises(ValueError):
            self.bridge.save_operation_marker(self.key, None, "[]")
        self.assertEqual(self.path.read_bytes(), exact + b" ")


class CatalogFolderTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.profile = self.root / "profile"
        self.user = self.root / "generated-user"
        self.user.mkdir()
        self.bridge = DesktopCatalog("http://127.0.0.1:43111", self.profile)
        self.bridge._window = Mock()
        self.webview = SimpleNamespace(FileDialog=SimpleNamespace(FOLDER="folder", OPEN="open"))

    def tearDown(self):
        self.bridge._shutdown()
        self.temporary.cleanup()

    def test_default_read_and_all_picker_cancellations_never_create_folders_or_profile(self):
        self.bridge._window.create_file_dialog.return_value = None
        expected = self.user / "Media Catalog"
        with patch.dict(os.environ, {"USERPROFILE": str(self.user)}), \
                patch.dict("sys.modules", {"webview": self.webview}):
            self.assertEqual(self.bridge.get_catalog_folder(), {"path": str(expected)})
            for operation in [self.bridge.choose_catalog_folder,
                              lambda: self.bridge.choose_catalog(True), lambda: self.bridge.choose_catalog(False)]:
                self.assertIsNone(operation())
            for call in self.bridge._window.create_file_dialog.call_args_list:
                self.assertEqual(call.kwargs["directory"], str(self.user))
        self.assertFalse(expected.exists())
        self.assertFalse(self.profile.exists())

    def test_custom_folder_choice_survives_cold_instance_without_creating_a_catalog(self):
        chosen = self.root / "custom parent"
        chosen.mkdir()
        self.bridge._window.create_file_dialog.return_value = (str(chosen),)
        with patch.dict("sys.modules", {"webview": self.webview}):
            self.assertEqual(self.bridge.choose_catalog_folder(), {"path": str(chosen)})
            restarted = DesktopCatalog(self.bridge._origin, self.profile)
            self.assertEqual(restarted.get_catalog_folder(), {"path": str(chosen)})
            self.bridge._window.create_file_dialog.return_value = None
            before = self.bridge._catalog_folder_path.read_bytes()
            self.assertIsNone(self.bridge.choose_catalog_folder())
            self.assertEqual(self.bridge._catalog_folder_path.read_bytes(), before)
            self.assertEqual(self.bridge._window.create_file_dialog.call_args.kwargs["directory"], str(chosen))
        self.assertEqual(list(chosen.iterdir()), [])
        self.assertIsNone(self.bridge._active)

    def test_named_creation_preserves_parent_and_returns_the_normal_session_shape(self):
        parent = self.root / "catalogues"
        with patch.object(self.bridge._runtime, "start"):
            state = self.bridge.create_named_catalog("Family collection", str(parent))
        folder = parent / "Family collection"
        self.assertEqual(state["active"]["path"], str(folder))
        self.assertEqual(set(state), {"version", "resume_on_start", "active", "history", "preferences",
                                      "connection", "order_key", "order"})
        self.assertRegex(state["order_key"], r"^[0-9a-f]{64}$")
        self.assertIsNone(state["order"])
        self.bridge.save_catalog_order(state["order_key"], "title:desc")
        self.assertTrue((folder / "library.db").is_file())
        self.assertTrue((folder / "media").is_dir())
        self.bridge.close_catalog()
        restarted = DesktopCatalog(self.bridge._origin, self.profile)
        self.assertEqual(restarted.get_catalog_folder(), {"path": str(parent)})
        with patch.object(restarted._runtime, "start"):
            other = restarted.create_named_catalog("Second collection")
        self.assertEqual(other["active"]["path"], str(parent / "Second collection"))
        self.assertNotEqual(other["order_key"], state["order_key"])
        self.assertIsNone(other["order"])
        restarted.close_catalog()
        with patch.object(restarted._runtime, "start"):
            reopened = restarted.open_catalog(state["active"])
        self.assertEqual(reopened["order"], "title:desc")

    def test_named_default_folder_is_created_only_by_explicit_creation(self):
        parent = self.user / "Media Catalog"
        with patch.dict(os.environ, {"USERPROFILE": str(self.user)}), patch.object(self.bridge._runtime, "start"):
            self.assertEqual(self.bridge.get_catalog_folder(), {"path": str(parent)})
            self.assertFalse(parent.exists())
            state = self.bridge.create_named_catalog("My books")
        self.assertEqual(state["active"]["path"], str(parent / "My books"))
        self.assertTrue((parent / "My books" / "library.db").is_file())
        self.assertEqual(self.bridge.get_catalog_folder(), {"path": str(parent)})

    def test_invalid_names_and_existing_folders_never_overwrite_or_start_a_catalog(self):
        parent = self.root / "not-created"
        names = [None, "", " ", ".", "..", "../escape", "a\\b", "a/b", "C:other", 'bad"name',
                 "bad?name", "bad*name", "bad|name", "bad<name", "bad>name", "bad\nname", "bad\x00name",
                 "trailing.", "trailing ", " leading", "CON", "con.txt", "AUX", "NUL", "PRN",
                 "COM1", "com9.db", "LPT1", "lpt².txt", "CONIN$", "CONOUT$", "x" * 101,
                 "CON .txt", "NUL .db", "COM1 .db", "LPT1 .db"]
        for name in names:
            with self.subTest(name=repr(name)), self.assertRaises(ValueError):
                self.bridge.create_named_catalog(name, str(parent))
            self.assertFalse(parent.exists())
            self.assertFalse(self.profile.exists())
        existing = self.root / "Existing"
        existing.mkdir()
        for with_data in [False, True]:
            if with_data:
                (existing / "preserved.txt").write_text("Synthetic original data", encoding="utf-8")
            with self.subTest(with_data=with_data), self.assertRaisesRegex(ValueError, "már létezik"):
                self.bridge.create_named_catalog("Existing", str(self.root))
            self.assertEqual([path.name for path in existing.iterdir()], ["preserved.txt"] if with_data else [])
        self.assertFalse(self.profile.exists())
        self.assertIsNone(self.bridge._active)

    def test_legacy_picker_creation_and_open_remain_compatible_with_directory_defaults(self):
        folder = self.root / "Legacy"
        folder.mkdir()
        with patch.dict(os.environ, {"USERPROFILE": str(self.user)}), \
                patch.dict("sys.modules", {"webview": self.webview}), patch.object(self.bridge._runtime, "start"):
            self.bridge._window.create_file_dialog.return_value = (str(folder),)
            created = self.bridge.choose_catalog(True)
            self.assertEqual(created["active"]["path"], str(folder))
            self.bridge.close_catalog()
            self.bridge._window.create_file_dialog.return_value = (str(folder / "library.db"),)
            reopened = self.bridge.choose_catalog(False)
            self.assertEqual(reopened["active"]["path"], str(folder))
            self.assertEqual(self.bridge._window.create_file_dialog.call_args.kwargs["directory"], str(folder))
            self.bridge.close_catalog()
            self.bridge._window.create_file_dialog.return_value = (str(folder / "other.db"),)
            with self.assertRaisesRegex(ValueError, "library.db"):
                self.bridge.choose_catalog(False)
        self.assertIsNone(self.bridge._active)


class RealLocalRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.bridge = DesktopCatalog("http://127.0.0.1:43111", self.root / "profile")

    def tearDown(self):
        self.bridge._shutdown()
        self.temporary.cleanup()

    def request(self, path, value=None, method=None, headers=None):
        connection = self.bridge._runtime.connection
        request = Request(connection["base"] + path,
                          data=json.dumps(value).encode() if value is not None else None,
                          method=method, headers=headers or {"Authorization": "Bearer " + connection["token"],
                                                            "Content-Type": "application/json"})
        with urlopen(request, timeout=15) as response:
            return json.load(response)

    def test_full_engine_durability_isolation_and_private_boundary(self):
        catalog = self.root / "catalog"
        state = self.bridge.create_named_catalog("catalog", str(self.root))
        self.assertEqual(state["active"]["mode"], "local")
        identity = state["connection"]["catalog_id"]
        old_token = state["connection"]["token"]
        self.assertRegex(identity, r"^local:windows:[0-9a-f]{64}$")
        for media_type in ["book", "comic", "movie", "music", "game", "board_game"]:
            self.request("/api/items", {"title": "Local " + media_type, "media_type": media_type})
        self.assertEqual(len(self.request("/api/items")), 6)
        self.request("/api/people", {"name": "Local person"})
        for headers, status in [({"Origin": "https://hostile.example"}, 403),
                                ({"Authorization": "Bearer wrong"}, 401),
                                ({"Host": "hostile.example"}, 403)]:
            with self.subTest(headers=headers), self.assertRaises(HTTPError) as error:
                self.request("/api/items", headers=headers)
            self.assertEqual(error.exception.code, status)
        self.bridge.set_catalog_resume(True)
        self.bridge.save_catalog_page("library")
        self.bridge._shutdown()
        self.bridge = DesktopCatalog(self.bridge._origin, self.root / "profile")
        reopened = self.bridge.load_catalog_session()
        self.assertEqual(reopened["active"]["page"], "library")
        self.assertEqual(reopened["connection"]["catalog_id"], identity)
        self.assertNotEqual(reopened["connection"]["token"], old_token)
        self.assertEqual(len(self.request("/api/items")), 6)
        self.assertEqual(self.request("/api/people")[0]["name"], "Local person")
        old_connection = self.bridge._runtime.connection.copy()
        self.bridge.close_catalog()
        self.assertIsNone(self.bridge._runtime.process)
        try:
            with urlopen(Request(old_connection["base"] + "/api/server-info",
                                 headers={"Authorization": "Bearer " + old_connection["token"]}), timeout=2):
                self.fail("Closed catalog interpreter still serves its listener")
        except HTTPError:
            self.fail("Closed catalog listener still answers HTTP")
        except (URLError, ConnectionResetError):
            pass
        other = self.bridge.create_named_catalog("second")
        self.assertNotEqual(other["connection"]["catalog_id"], identity)
        self.assertEqual(self.request("/api/items"), [])
        self.bridge.close_catalog()
        with closing(sqlite3.connect(catalog / "library.db")) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_failed_open_retains_selection_without_creating_an_empty_catalog(self):
        catalog = self.root / "corrupt"
        catalog.mkdir()
        (catalog / "media").mkdir()
        (catalog / "library.db").write_bytes(b"Not a SQLite catalog")
        with self.assertRaises(RuntimeError):
            self.bridge.open_catalog({"mode": "local", "path": str(catalog)})
        self.assertIsNone(self.bridge._runtime.process)
        self.assertEqual((catalog / "library.db").read_bytes(), b"Not a SQLite catalog")
        with self.assertRaises(ValueError):
            self.bridge.create_catalog(str(catalog))


if __name__ == "__main__":
    unittest.main()
