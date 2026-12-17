import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from infrastructure.catalog_backup import BackupError, create_backup
from infrastructure.catalog_operator import backup_catalog, production_restore
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from domain.models import MediaItemCreate


class CatalogOperatorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.source.mkdir()
        self._write_catalog(self.source, "Original", b"original cover")
        self.package = self.root / "catalog.mcbackup"
        create_backup(self.source / "library.db", self.source / "media", self.package)

    @staticmethod
    def _write_catalog(root: Path, title: str, cover: bytes) -> None:
        (root / "media" / "covers").mkdir(parents=True)
        (root / "media" / "covers" / "cover.jpg").write_bytes(cover)
        repository = SQLiteItemRepository(str(root / "library.db"))
        repository.create(MediaItemCreate(media_type="book", title=title))
        repository.engine.dispose()

    @staticmethod
    def _title(root: Path) -> str:
        with closing(sqlite3.connect(root / "library.db")) as connection:
            return connection.execute("SELECT title FROM media_items WHERE id = 1").fetchone()[0]

    def test_backup_is_one_offline_operation(self):
        output = self.root / "backups" / "one-command.mcbackup"
        output.parent.mkdir()
        package = backup_catalog(self.root, self.source, output=output, server_stopped=True)
        self.assertEqual(package, output)
        self.assertTrue(package.is_file())

    def test_backup_requires_explicit_assertion_when_compose_service_is_stopped(self):
        output = self.root / "backups" / "must-not-exist.mcbackup"

        def compose(_root, *arguments, check=True):
            return subprocess.CompletedProcess(arguments, 0, stdout="", stderr="")

        with self.assertRaisesRegex(BackupError, "--server-stopped"):
            backup_catalog(self.root, self.source, output=output, compose=compose)
        self.assertFalse(output.exists())

    def test_script_backup_verify_and_test_restore_are_single_commands(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "catalog.py"
        backup = self.source / "backups" / "catalog-test.mcbackup"
        commands = [
            ["backup", "--data-root", str(self.source), "--output", str(backup), "--server-stopped"],
            ["verify", "--data-root", str(self.source), "--package", str(backup)],
            ["test-restore", "--data-root", str(self.source), "--package", str(backup)],
        ]
        for arguments in commands:
            result = subprocess.run([sys.executable, "-B", str(script), *arguments],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("OK", result.stdout)
        restored = list((self.source / "backups").glob("restore-check-*"))
        self.assertEqual(restored, [])

    def test_script_can_keep_successful_test_restore_for_inspection(self):
        (self.source / "backups").mkdir()
        script = Path(__file__).resolve().parents[1] / "scripts" / "catalog.py"
        result = subprocess.run(
            [sys.executable, "-B", str(script), "test-restore", "--data-root", str(self.source),
             "--package", str(self.package), "--keep-test-data"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("API started successfully", result.stdout)
        restored = list((self.source / "backups").glob("restore-check-*"))
        self.assertEqual(len(restored), 1)

    def test_script_reports_corrupt_package_without_traceback(self):
        backup_dir = self.source / "backups"
        backup_dir.mkdir()
        corrupt = backup_dir / "catalog-corrupt.mcbackup"
        corrupt.write_bytes(b"not a zip archive")
        script = Path(__file__).resolve().parents[1] / "scripts" / "catalog.py"
        result = subprocess.run(
            [sys.executable, "-B", str(script), "verify", "--data-root", str(self.source),
             "--package", str(corrupt)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("Catalog data operation failed", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_production_restore_keeps_rollback_and_starts_service(self):
        production = self.root / "production"
        production.mkdir()
        self._write_catalog(production, "Changed", b"changed cover")
        calls = []

        def compose(_root, *arguments, check=True):
            calls.append(arguments)
            stdout = "media-catalog\n" if arguments[:3] == ("ps", "--status", "running") else ""
            return subprocess.CompletedProcess(arguments, 0, stdout=stdout, stderr="")

        rollback = production_restore(
            self.root, production, self.package,
            confirm=lambda _prompt: f"RESTORE {self.package.name}", compose=compose,
            rehearse=lambda *_args: (self.root / "check", 1, 1),
        )
        self.assertEqual(self._title(production), "Original")
        self.assertEqual(self._title(rollback), "Changed")
        self.assertIn(("stop", "media-catalog"), calls)
        self.assertIn(("up", "-d", "media-catalog"), calls)

    def test_failed_production_start_automatically_rolls_back(self):
        production = self.root / "production"
        production.mkdir()
        self._write_catalog(production, "Must survive", b"must survive")
        start_attempts = 0

        def compose(_root, *arguments, check=True):
            nonlocal start_attempts
            if arguments == ("stop", "media-catalog") and not check:
                raise BackupError("simulated cleanup stop failure")
            if arguments == ("up", "-d", "media-catalog"):
                start_attempts += 1
                if start_attempts == 1:
                    raise RuntimeError("simulated start failure")
            return subprocess.CompletedProcess(arguments, 0, stdout="", stderr="")

        with self.assertRaisesRegex(Exception, "rollback was applied"):
            production_restore(
                self.root, production, self.package,
                confirm=lambda _prompt: f"RESTORE {self.package.name}", compose=compose,
                rehearse=lambda *_args: (self.root / "check", 1, 1),
            )
        self.assertEqual(self._title(production), "Must survive")
        self.assertEqual((production / "media" / "covers" / "cover.jpg").read_bytes(), b"must survive")
        self.assertEqual(start_attempts, 2)

    def test_rollback_path_collision_cleans_staging_and_preserves_production(self):
        production = self.root / "production"
        production.mkdir()
        self._write_catalog(production, "Untouched", b"untouched")
        backup_dir = production / "backups"
        collision = backup_dir / "rollback-fixed"
        collision.mkdir(parents=True)
        sentinel = collision / "keep.txt"
        sentinel.write_text("existing rollback", encoding="utf-8")

        def compose(_root, *arguments, check=True):
            return subprocess.CompletedProcess(arguments, 0, stdout="", stderr="")

        with patch("infrastructure.catalog_operator._stamp", return_value="fixed"):
            with self.assertRaisesRegex(BackupError, "production data was not changed"):
                production_restore(
                    self.root, production, self.package,
                    confirm=lambda _prompt: f"RESTORE {self.package.name}", compose=compose,
                    rehearse=lambda *_args: (self.root / "check", 1, 1),
                )
        self.assertEqual(self._title(production), "Untouched")
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "existing rollback")
        self.assertFalse((backup_dir / "restore-staging-fixed").exists())

    def test_failed_stop_does_not_claim_rollback_or_leave_empty_directory(self):
        production = self.root / "production"
        production.mkdir()
        self._write_catalog(production, "Untouched", b"untouched")

        def compose(_root, *arguments, check=True):
            if arguments == ("stop", "media-catalog") and check:
                raise BackupError("simulated stop failure")
            return subprocess.CompletedProcess(arguments, 0, stdout="", stderr="")

        with self.assertRaisesRegex(BackupError, "production data was not changed"):
            production_restore(
                self.root, production, self.package,
                confirm=lambda _prompt: f"RESTORE {self.package.name}", compose=compose,
                rehearse=lambda *_args: (self.root / "check", 1, 1),
            )
        self.assertEqual(self._title(production), "Untouched")
        self.assertEqual(list((production / "backups").glob("rollback-*")), [])

    def test_wrong_confirmation_leaves_production_untouched(self):
        production = self.root / "production"
        production.mkdir()
        self._write_catalog(production, "Untouched", b"untouched")

        with self.assertRaisesRegex(Exception, "cancelled"):
            production_restore(
                self.root, production, self.package,
                confirm=lambda _prompt: "no", compose=lambda *_args, **_kwargs: self.fail("compose called"),
                rehearse=lambda *_args: (self.root / "check", 1, 1),
            )
        self.assertEqual(self._title(production), "Untouched")


if __name__ == "__main__":
    unittest.main()
