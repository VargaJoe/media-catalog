"""Validate the actual pinned pywebview bridge generator and native dialog filter."""
from base64 import b64encode
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from desktop import install_close_guard
from desktop_catalog import DesktopCatalog

try:
    import webview
    from webview.util import inject_pywebview, parse_file_type
except ImportError:
    webview = None


@unittest.skipUnless(webview, "Native bridge checks require the Windows packaging environment")
class BridgeTests(unittest.TestCase):
    def test_actual_generator_exposes_only_the_explicit_lifecycle_methods(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(directory))
            scripts = []
            events = SimpleNamespace(**{name: threading.Event() for name in ["before_load", "_pywebviewready", "loaded"]})
            window = SimpleNamespace(_js_api=bridge, _functions={}, _expose_lock=threading.Lock(),
                                     events=events, run_js=scripts.append)
            with patch("webview.util.load_js_files", return_value=("bootstrap", "%(functions)s")):
                inject_pywebview("edgechromium", window)
                self.assertTrue(events._pywebviewready.wait(3))
            self.assertEqual({row["func"] for row in json.loads(scripts[-1])}, {
                "load_catalog_session", "choose_catalog", "create_catalog", "open_catalog", "close_catalog",
                "set_catalog_resume", "save_catalog_page", "save_catalog_preferences", "save_catalog_order", "exit_app",
                "read_skin_library", "save_skin_library", "read_skin_library_v2", "save_skin_library_v2",
                "export_skin_package",
                "load_operation_markers", "save_operation_marker", "load_remembered_login", "store_remembered_login",
                "forget_remembered_login", "get_catalog_folder", "choose_catalog_folder", "create_named_catalog"})

    def test_skin_export_uses_only_the_native_save_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(directory))
            target = Path(directory) / "chosen.vmcs"
            chosen = None
            calls = []

            def dialog(kind, **kwargs):
                calls.append(kind)
                self.assertEqual(kind, webview.FileDialog.SAVE)
                self.assertEqual(kwargs["save_filename"], "vmcs-example.vmcs")
                self.assertEqual(parse_file_type(kwargs["file_types"][0])[1], "*.vmcs")
                return chosen

            bridge._window = SimpleNamespace(create_file_dialog=dialog)
            maximum = bytes(2 * 1024 * 1024)
            encoded = b64encode(maximum).decode("ascii")
            for name, payload in (("dense-v1", encoded), ("vmcs-../save", encoded), ("vmcs-example", "!!"),
                                  ("vmcs-example", encoded.replace("=", "A"))):
                with self.assertRaises(ValueError):
                    bridge.export_skin_package(name, payload)
            self.assertEqual(calls, [])
            self.assertFalse(bridge.export_skin_package("vmcs-example", encoded))
            self.assertFalse(target.exists())
            chosen = (str(target.with_suffix(".db")),)
            with self.assertRaises(ValueError):
                bridge.export_skin_package("vmcs-example", encoded)
            self.assertFalse(target.with_suffix(".db").exists())
            chosen = (str(target),)
            self.assertTrue(bridge.export_skin_package("vmcs-example", encoded))
            self.assertEqual(target.read_bytes(), maximum)
            with patch("desktop_catalog.os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
                bridge.export_skin_package("vmcs-example", "QQ==")
            self.assertEqual(target.read_bytes(), maximum)

    def test_native_existing_picker_uses_valid_filter_and_never_substitutes_other_db(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = DesktopCatalog("http://127.0.0.1:43111", Path(directory))
            def dialog(kind, **kwargs):
                for value in kwargs["file_types"]:
                    self.assertEqual(parse_file_type(value)[1], "*.db")
                return [str(Path(directory) / "0library.db")]
            bridge._window = SimpleNamespace(create_file_dialog=dialog)
            with self.assertRaisesRegex(ValueError, "library.db"):
                bridge.choose_catalog(False)


class CloseGuardTests(unittest.TestCase):
    def test_ui_thread_returns_before_evaluate_js_and_cancel_is_respected(self):
        handlers = []
        class Closing:
            def __iadd__(self, handler):
                handlers.append(handler)
                return self
        started, release, destroyed = threading.Event(), threading.Event(), threading.Event()
        ui_thread = threading.get_ident()
        def evaluate(script):
            self.assertNotEqual(threading.get_ident(), ui_thread)
            started.set()
            release.wait(3)
            return False
        window = SimpleNamespace(events=SimpleNamespace(closing=Closing()), evaluate_js=evaluate,
                                 destroy=destroyed.set)
        install_close_guard(window)
        self.assertFalse(handlers[0]())
        self.assertTrue(started.wait(3))
        self.assertFalse(destroyed.is_set())
        release.set()
        self.assertFalse(destroyed.wait(.1))


if __name__ == "__main__":
    unittest.main()
