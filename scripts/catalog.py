#!/usr/bin/env python3
"""Guided backup and restore for a Media Catalog server."""

import argparse
import json
import sqlite3
import sys
import zipfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "src"))

from infrastructure.catalog_backup import BackupError, verify_backup
from infrastructure.catalog_operator import backup_catalog, production_restore, test_restore, _latest_package


def _choose_action() -> str:
    print("Media Catalog data manager")
    print("1. Create backup")
    print("2. Verify latest backup")
    print("3. Test latest backup (safe; temporary copy is removed after success)")
    print("4. Restore latest backup to production (replaces live data after confirmation)")
    choices = {"1": "backup", "2": "verify", "3": "test-restore", "4": "production-restore"}
    choice = input("Choose 1-4: ").strip()
    if choice not in choices:
        raise BackupError("Invalid menu choice")
    return choices[choice]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", nargs="?", choices=("backup", "verify", "test-restore", "production-restore"))
    parser.add_argument("--package", type=Path, help="Package to use; defaults to the latest backup")
    parser.add_argument("--data-root", type=Path, default=PROJECT_ROOT, help="Directory containing library.db and media/")
    parser.add_argument("--output", type=Path, help="Backup output path; defaults to backups/catalog-<UTC>.mcbackup")
    parser.add_argument("--server-stopped", action="store_true", help="Skip Docker control because all writers are already stopped")
    parser.add_argument("--keep-test-data", action="store_true",
                        help="Keep the isolated restore-check directory after a successful test")
    args = parser.parse_args(argv)
    action = args.action or _choose_action()
    data_root = args.data_root.resolve()
    try:
        if action == "backup":
            package = backup_catalog(PROJECT_ROOT, data_root, args.output, args.server_stopped)
            print(f"Backup OK: {package}")
        elif action == "verify":
            package = args.package.resolve() if args.package else _latest_package(data_root / "backups")
            manifest = verify_backup(package)
            print(f"Verify OK: {package} ({len(manifest['files'])} files; SQLite integrity OK)")
        elif action == "test-restore":
            target, items, media = test_restore(
                PROJECT_ROOT, data_root, args.package, keep=args.keep_test_data,
            )
            location = str(target) if args.keep_test_data else "temporary test data removed"
            print(f"Test restore OK: {items} items; {media} media files; "
                  f"API started successfully; {location}")
        else:
            rollback = production_restore(PROJECT_ROOT, data_root, args.package)
            print(f"Production restore OK. Rollback retained at: {rollback}")
    except (BackupError, OSError, sqlite3.Error, zipfile.BadZipFile, json.JSONDecodeError) as exc:
        print(f"Catalog data operation failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
