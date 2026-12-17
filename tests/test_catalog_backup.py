import json
import importlib.util
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
import zipfile
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from infrastructure.catalog_backup import BackupError, check_database, create_backup, restore_backup, verify_backup


class CatalogBackupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.database = self.root / "library.db"
        self.media = self.root / "media"
        (self.media / "covers").mkdir(parents=True)
        (self.media / "covers" / "cover.jpg").write_bytes(b"cover image")
        self.package = self.root / "catalog.mcbackup"
        (self.root / ".env").write_text("MEDIA_CATALOG_PASSWORD=private", encoding="utf-8")
        with closing(sqlite3.connect(self.database)) as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("CREATE TABLE media_items (id INTEGER PRIMARY KEY, title TEXT NOT NULL, cover_path TEXT)")
            connection.execute("INSERT INTO media_items VALUES (1, 'Original', 'covers/cover.jpg')")
            connection.commit()

    def test_live_wal_backup_and_isolated_restore_roundtrip(self):
        writer = sqlite3.connect(self.database)
        self.addCleanup(writer.close)
        writer.execute("INSERT INTO media_items VALUES (2, 'Uncommitted', NULL)")
        create_backup(self.database, self.media, self.package)
        writer.rollback()
        self.assertEqual([file["path"] for file in verify_backup(self.package)["files"]],
                         ["library.db", "media/covers/cover.jpg"])

        # The source can change after the snapshot without changing the package.
        with closing(sqlite3.connect(self.database)) as connection:
            connection.execute("UPDATE media_items SET title = 'Later' WHERE id = 1")
            connection.commit()
        (self.media / "covers" / "cover.jpg").write_bytes(b"later cover")

        restored = self.root / "restored"
        restore_backup(self.package, restored)
        with closing(sqlite3.connect(restored / "library.db")) as connection:
            rows = connection.execute("SELECT id, title, cover_path FROM media_items").fetchall()
        self.assertEqual(rows, [(1, "Original", "covers/cover.jpg")])
        self.assertEqual((restored / "media" / "covers" / "cover.jpg").read_bytes(), b"cover image")

    def test_changed_media_checksum_rejected_before_restore(self):
        create_backup(self.database, self.media, self.package)
        tampered = self.root / "tampered.mcbackup"
        with zipfile.ZipFile(self.package) as source, zipfile.ZipFile(tampered, "w") as output:
            for info in source.infolist():
                contents = source.read(info.filename)
                output.writestr(info.filename, b"wrong image" if info.filename.endswith("cover.jpg") else contents)
        with self.assertRaisesRegex(BackupError, "mismatch"):
            verify_backup(tampered)
        with self.assertRaises(BackupError):
            restore_backup(tampered, self.root / "restored")
        self.assertFalse((self.root / "restored").exists())

    def test_restore_refuses_existing_target(self):
        create_backup(self.database, self.media, self.package)
        existing = self.root / "production"
        existing.mkdir()
        sentinel = existing / "keep.txt"
        sentinel.write_text("untouched", encoding="utf-8")
        with self.assertRaisesRegex(BackupError, "already exists"):
            restore_backup(self.package, existing)
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "untouched")

    @staticmethod
    def _rename_denied(code):
        error = PermissionError("simulated Windows publication denial")
        error.winerror = code
        return error

    def test_windows_transient_publication_denials_restore_intact_database_and_media(self):
        create_backup(self.database, self.media, self.package)
        original_rename = Path.rename
        for code in [5, 32]:
            target = self.root / f"restored-{code}"
            attempts = []
            denied = self._rename_denied(code)

            def rename(staging, destination):
                attempts.append(staging)
                if len(attempts) <= 2:
                    raise denied
                return original_rename(staging, destination)

            with self.subTest(code=code), patch("infrastructure.catalog_backup.sys.platform", "win32"), \
                    patch.object(Path, "rename", rename), patch("infrastructure.catalog_backup.time.sleep") as sleep:
                restore_backup(self.package, target)
                self.assertEqual(sleep.call_args_list, [unittest.mock.call(0.05), unittest.mock.call(0.1)])
            self.assertEqual(len(attempts), 3)
            self.assertEqual(len(set(attempts)), 1, "Only the same verified staging directory may be retried")
            with closing(sqlite3.connect(target / "library.db")) as connection:
                self.assertEqual(connection.execute("SELECT title FROM media_items WHERE id=1").fetchone()[0], "Original")
            self.assertEqual((target / "media/covers/cover.jpg").read_bytes(), b"cover image")
        self.assertEqual(list(self.root.glob(".catalog-restore-*")), [])

    def test_windows_permanent_publication_denial_is_bounded_and_preserves_source(self):
        create_backup(self.database, self.media, self.package)
        original_database, original_package = self.database.read_bytes(), self.package.read_bytes()
        target = self.root / "restored"
        denied = self._rename_denied(5)
        with patch("infrastructure.catalog_backup.sys.platform", "win32"), \
                patch.object(Path, "rename", side_effect=denied) as rename, \
                patch("infrastructure.catalog_backup.time.sleep") as sleep:
            with self.assertRaises(PermissionError) as caught:
                restore_backup(self.package, target)
            self.assertIs(caught.exception, denied)
            self.assertEqual(rename.call_count, 5)
            self.assertEqual(sleep.call_args_list, [unittest.mock.call(delay) for delay in [0.05, 0.1, 0.2, 0.4]])
        self.assertFalse(target.exists())
        self.assertEqual(self.database.read_bytes(), original_database)
        self.assertEqual(self.package.read_bytes(), original_package)
        self.assertEqual((self.media / "covers/cover.jpg").read_bytes(), b"cover image")
        self.assertEqual(list(self.root.glob(".catalog-restore-*")), [])

    def test_target_appearing_before_publication_is_preserved_without_rename(self):
        create_backup(self.database, self.media, self.package)
        target = self.root / "restored"

        def checked(path):
            check_database(path)
            if path.parent.name.startswith(".catalog-restore-"):
                target.mkdir()
                (target / "keep.txt").write_text("competing target", encoding="utf-8")

        with patch("infrastructure.catalog_backup.check_database", side_effect=checked), \
                patch.object(Path, "rename") as rename, patch("infrastructure.catalog_backup.time.sleep") as sleep:
            with self.assertRaisesRegex(BackupError, "already exists"):
                restore_backup(self.package, target)
            rename.assert_not_called()
            sleep.assert_not_called()
        self.assertEqual((target / "keep.txt").read_text(encoding="utf-8"), "competing target")
        self.assertEqual(list(target.iterdir()), [target / "keep.txt"])
        self.assertEqual(list(self.root.glob(".catalog-restore-*")), [])

    def test_target_appearing_after_denial_or_during_wait_is_never_replaced(self):
        create_backup(self.database, self.media, self.package)
        for arrival in ["denial", "wait"]:
            target = self.root / f"restored-{arrival}"

            def collide():
                target.mkdir()
                (target / "keep.txt").write_text("competing target", encoding="utf-8")

            def denied_rename(*_args):
                if arrival == "denial":
                    collide()
                raise self._rename_denied(32)

            with self.subTest(arrival=arrival), patch("infrastructure.catalog_backup.sys.platform", "win32"), \
                    patch.object(Path, "rename", side_effect=denied_rename) as rename, \
                    patch("infrastructure.catalog_backup.time.sleep", side_effect=lambda _delay: collide()) as sleep:
                with self.assertRaisesRegex(BackupError, "already exists"):
                    restore_backup(self.package, target)
                self.assertEqual(rename.call_count, 1)
                self.assertEqual(sleep.call_count, 1 if arrival == "wait" else 0)
            self.assertEqual((target / "keep.txt").read_text(encoding="utf-8"), "competing target")
            self.assertEqual(list(target.iterdir()), [target / "keep.txt"])
        self.assertEqual(list(self.root.glob(".catalog-restore-*")), [])

    def test_non_windows_and_unrelated_publication_errors_are_not_retried(self):
        create_backup(self.database, self.media, self.package)
        cases = [("linux", self._rename_denied(5)), ("win32", self._rename_denied(33)),
                 ("win32", PermissionError("ordinary permission error")), ("win32", OSError("other failure"))]
        for index, (platform, error) in enumerate(cases):
            target = self.root / f"restored-{index}"
            with self.subTest(platform=platform, error=error), patch("infrastructure.catalog_backup.sys.platform", platform), \
                    patch.object(Path, "rename", side_effect=error) as rename, patch("infrastructure.catalog_backup.time.sleep") as sleep:
                with self.assertRaises(OSError) as caught:
                    restore_backup(self.package, target)
                self.assertIs(caught.exception, error)
                self.assertEqual(rename.call_count, 1)
                sleep.assert_not_called()
            self.assertFalse(target.exists())
        self.assertEqual(list(self.root.glob(".catalog-restore-*")), [])

    def test_archive_path_traversal_is_rejected(self):
        with zipfile.ZipFile(self.package, "w") as archive:
            archive.writestr("library.db", self.database.read_bytes())
            archive.writestr("media/../../outside", b"bad")
            archive.writestr("manifest.json", json.dumps({
                "format": "media-catalog-backup", "version": 1,
                "files": [{"path": "library.db", "size": 0, "sha256": "0" * 64},
                          {"path": "media/../../outside", "size": 3, "sha256": "0" * 64}],
            }))
        with self.assertRaisesRegex(BackupError, "Unsafe archive path"):
            restore_backup(self.package, self.root / "restored")
        self.assertFalse((self.root / "outside").exists())

    def test_backup_output_cannot_be_inside_media(self):
        with self.assertRaisesRegex(BackupError, "outside the media"):
            create_backup(self.database, self.media, self.media / "backup.mcbackup")

    def test_documented_cli_backup_verify_restore(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "catalog_backup.py"
        commands = [
            ["backup", "--db", str(self.database), "--media", str(self.media), "--output", str(self.package)],
            ["verify", str(self.package)],
            ["restore", str(self.package), "--target", str(self.root / "cli-restored")],
        ]
        for arguments in commands:
            result = subprocess.run([sys.executable, "-B", str(script), *arguments],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("SQLite integrity OK", result.stdout)
        self.assertTrue((self.root / "cli-restored" / "media" / "covers" / "cover.jpg").is_file())

    @unittest.skipUnless(importlib.util.find_spec("fastapi") and importlib.util.find_spec("uvicorn"),
                         "server dependencies are not installed")
    def test_restored_catalog_served_in_separate_process(self):
        from domain.models import MediaItemCreate
        from infrastructure.sqlite_item_repository import SQLiteItemRepository

        source = self.root / "api-source"
        source.mkdir()
        media = source / "media"
        (media / "covers").mkdir(parents=True)
        (media / "covers" / "proof.jpg").write_bytes(b"restored cover proof")
        repo = SQLiteItemRepository(str(source / "library.db"))
        item = repo.create(MediaItemCreate(media_type="book", title="Restored catalog proof"))
        repo.engine.dispose()
        package = self.root / "api-catalog.mcbackup"
        create_backup(source / "library.db", media, package)
        restored = self.root / "api-restored"
        restore_backup(package, restored)

        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        environment = os.environ.copy()
        environment.update({
            "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
            "MEDIA_CATALOG_ENV_FILE": "",
            "MEDIA_CATALOG_MEDIA_DIR": str(restored / "media"),
            "MEDIA_CATALOG_PASSWORD": "",
            "MEDIA_CATALOG_PASSWORD_HASH": "",
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        server = subprocess.Popen(
            [sys.executable, "-B", "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", str(port)],
            cwd=restored, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            base = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if server.poll() is not None:
                    self.fail(f"Restored server exited: {server.stderr.read().decode(errors='replace')[-2000:]}")
                try:
                    with urllib.request.urlopen(f"{base}/api/items/{item.id}", timeout=1) as response:
                        result = json.load(response)
                    break
                except (OSError, ValueError):
                    time.sleep(0.2)
            else:
                self.fail("Restored server did not start")
            self.assertEqual(result["title"], "Restored catalog proof")
            with urllib.request.urlopen(f"{base}/media/covers/proof.jpg", timeout=2) as response:
                self.assertEqual(response.read(), b"restored cover proof")
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stderr.close()

        # A damaged restored database must prevent the server from starting.
        (restored / "library.db").write_bytes(b"not a SQLite database")
        rejected = subprocess.Popen(
            [sys.executable, "-B", "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", str(port)],
            cwd=restored, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            # Drain the traceback while waiting: a full stderr pipe can otherwise
            # block the child before it exits, especially on Windows. Allow the
            # same import/startup budget as the healthy server above.
            _, rejected_error = rejected.communicate(timeout=20)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("database", rejected_error.decode(errors="replace").lower())
        finally:
            if rejected.poll() is None:
                rejected.terminate()
                rejected.wait(timeout=10)
            rejected.stderr.close()


if __name__ == "__main__":
    unittest.main()
