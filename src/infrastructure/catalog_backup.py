"""Portable, verified backups of the server-owned SQLite and media data."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


CHUNK_SIZE = 1024 * 1024
MANIFEST = "manifest.json"
DATABASE = "library.db"


class BackupError(Exception):
    """An unsafe or invalid backup operation."""


def check_database(path: Path) -> None:
    """Read a database without creating it and run SQLite's full integrity check."""
    if not path.is_file() or path.is_symlink():
        raise BackupError(f"Database is missing or is a link: {path}")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        result = connection.execute("PRAGMA integrity_check").fetchall()
    if result != [("ok",)]:
        raise BackupError(f"SQLite integrity check failed: {result[:3]}")


def _hash_copy(source, destination) -> tuple[int, str]:
    digest = hashlib.sha256()
    total = 0
    while chunk := source.read(CHUNK_SIZE):
        digest.update(chunk)
        destination.write(chunk)
        total += len(chunk)
    return total, digest.hexdigest()


def _media_files(media: Path) -> list[tuple[str, Path]]:
    if not media.is_dir() or media.is_symlink():
        raise BackupError(f"Media directory is missing or is a link: {media}")
    media_root = media.resolve()
    files = []
    for root, directories, filenames in os.walk(media, followlinks=False):
        for name in directories + filenames:
            candidate = Path(root) / name
            if candidate.is_symlink() or not candidate.resolve().is_relative_to(media_root):
                raise BackupError(f"Media links cannot be backed up: {candidate}")
        for name in filenames:
            path = Path(root) / name
            relative = path.relative_to(media).as_posix()
            archive_name = f"media/{relative}"
            _validate_name(archive_name)
            files.append((archive_name, path))
    return sorted(files)


def _validate_name(name: str) -> None:
    parts = name.split("/")
    if (not name or "\\" in name or name.startswith("/") or
            any(part in ("", ".", "..") or re.search(r'[<>:"|?*\x00-\x1f]', part)
                or part.endswith((".", " "))
                for part in parts) or
            (name != DATABASE and (len(parts) < 2 or parts[0] != "media"))):
        raise BackupError(f"Unsafe archive path: {name}")
    for part in parts:
        if part.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}:
            raise BackupError(f"Non-portable archive path: {name}")


def create_backup(db: Path, media: Path, output: Path) -> dict:
    db, media, output = Path(db), Path(media), Path(output)
    if not db.is_file() or db.is_symlink():
        raise BackupError(f"Database is missing or is a link: {db}")
    if output.exists() or output.is_symlink():
        raise BackupError(f"Backup already exists: {output}")
    if not output.parent.is_dir():
        raise BackupError(f"Backup parent directory does not exist: {output.parent}")
    if output.resolve().is_relative_to(media.resolve()):
        raise BackupError("Backup output must be outside the media directory")
    media_files = _media_files(media)
    names = [name.casefold() for name, _ in media_files]
    if len(names) != len(set(names)):
        raise BackupError("Media paths collide on case-insensitive filesystems")

    with tempfile.TemporaryDirectory(prefix="media-catalog-snapshot-") as directory:
        snapshot = Path(directory) / DATABASE
        with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as source:
            with closing(sqlite3.connect(snapshot)) as destination:
                source.backup(destination)
        check_database(snapshot)
        fd, temporary = tempfile.mkstemp(prefix=".catalog-backup-", suffix=".tmp", dir=output.parent)
        os.close(fd)
        try:
            records = []
            with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
                for name, path in [(DATABASE, snapshot), *media_files]:
                    if path.is_symlink():
                        raise BackupError(f"Media links cannot be backed up: {path}")
                    before = path.stat()
                    if not stat.S_ISREG(before.st_mode):
                        raise BackupError(f"Not a regular file: {path}")
                    with path.open("rb") as source, archive.open(name, "w", force_zip64=True) as destination:
                        size, digest = _hash_copy(source, destination)
                    after = path.stat()
                    if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino) or size != before.st_size:
                        raise BackupError(f"File changed during backup; pause media writes and retry: {path}")
                    records.append({"path": name, "size": size, "sha256": digest})
                manifest = {"format": "media-catalog-backup", "version": 1,
                            "created_utc": datetime.now(timezone.utc).isoformat(), "files": records}
                archive.writestr(MANIFEST, json.dumps(manifest, indent=2) + "\n")
            verify_backup(Path(temporary))
            # A same-directory hard link publishes the completed file only if
            # the destination is still absent. It cannot replace another backup.
            try:
                os.link(temporary, output)
            except FileExistsError as exc:
                raise BackupError(f"Backup already exists: {output}") from exc
            return manifest
        finally:
            Path(temporary).unlink(missing_ok=True)


def _inspect_archive(archive: zipfile.ZipFile) -> tuple[dict, dict[str, zipfile.ZipInfo]]:
    infos = archive.infolist()
    if len(infos) != len({info.filename.casefold() for info in infos}):
        raise BackupError("Duplicate archive entries")
    entries = {}
    for info in infos:
        if info.is_dir() or ((info.external_attr >> 16) & 0o170000) == stat.S_IFLNK:
            raise BackupError(f"Archive contains a directory or link: {info.filename}")
        if info.filename != MANIFEST:
            _validate_name(info.filename)
        if info.flag_bits & 1:
            raise BackupError("Encrypted entries are not supported")
        entries[info.filename] = info
    if MANIFEST not in entries or entries[MANIFEST].file_size > 5 * 1024 * 1024:
        raise BackupError("Missing or oversized manifest")
    manifest = json.loads(archive.read(MANIFEST))
    if not isinstance(manifest, dict) or manifest.get("format") != "media-catalog-backup" or manifest.get("version") != 1:
        raise BackupError("Unsupported backup format")
    records = manifest.get("files")
    if not isinstance(records, list) or not all(isinstance(r, dict) for r in records):
        raise BackupError("Invalid manifest file list")
    paths = [r.get("path") for r in records]
    if not all(isinstance(p, str) for p in paths) or set(paths) != set(entries) - {MANIFEST} or DATABASE not in paths or len(paths) != len(set(paths)):
        raise BackupError("Manifest and archive entries do not match")
    for record in records:
        if not isinstance(record.get("size"), int) or record["size"] < 0 or not isinstance(record.get("sha256"), str) or len(record["sha256"]) != 64:
            raise BackupError("Invalid manifest file metadata")
    return manifest, entries


def verify_backup(package: Path) -> dict:
    with zipfile.ZipFile(package) as archive, tempfile.TemporaryDirectory(prefix="media-catalog-verify-") as directory:
        manifest, entries = _inspect_archive(archive)
        for record in manifest["files"]:
            name = record["path"]
            if entries[name].file_size != record["size"]:
                raise BackupError(f"Size mismatch: {name}")
            with archive.open(name) as source:
                if name == DATABASE:
                    with (Path(directory) / DATABASE).open("wb") as destination:
                        size, digest = _hash_copy(source, destination)
                else:
                    size, digest = _hash_copy(source, _Discard())
            if size != record["size"] or digest != record["sha256"]:
                raise BackupError(f"Checksum mismatch: {name}")
        check_database(Path(directory) / DATABASE)
    return manifest


class _Discard:
    def write(self, chunk: bytes) -> None:
        pass


def _publish_restore_directory(staging: Path, target: Path) -> None:
    # Windows can briefly deny a directory rename after all our file handles
    # close. Retry only this owned staging publication, never the restore work.
    delays = (0.05, 0.1, 0.2, 0.4)
    for attempt in range(len(delays) + 1):
        if target.exists() or target.is_symlink():
            raise BackupError(f"Restore target already exists: {target}")
        try:
            staging.rename(target)
            return
        except PermissionError as error:
            if sys.platform != "win32" or getattr(error, "winerror", None) not in {5, 32} or attempt == len(delays):
                raise
            if target.exists() or target.is_symlink():
                raise BackupError(f"Restore target already exists: {target}") from error
            time.sleep(delays[attempt])


def restore_backup(package: Path, target: Path) -> dict:
    target = Path(target)
    if target.exists() or target.is_symlink():
        raise BackupError(f"Restore target already exists: {target}")
    if not target.parent.is_dir():
        raise BackupError(f"Restore parent directory does not exist: {target.parent}")
    manifest = verify_backup(package)
    staging = Path(tempfile.mkdtemp(prefix=".catalog-restore-", dir=target.parent))
    try:
        with zipfile.ZipFile(package) as archive:
            for record in manifest["files"]:
                name = record["path"]
                destination = staging.joinpath(*name.split("/"))
                destination.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(name) as source, destination.open("wb") as output:
                    size, digest = _hash_copy(source, output)
                if size != record["size"] or digest != record["sha256"]:
                    raise BackupError(f"Checksum mismatch while restoring: {name}")
        (staging / "media").mkdir(exist_ok=True)
        check_database(staging / DATABASE)
        _publish_restore_directory(staging, target)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    backup = commands.add_parser("backup", help="Create a consistent SQLite snapshot and archive media")
    backup.add_argument("--db", type=Path, default=Path("library.db"))
    backup.add_argument("--media", type=Path, default=Path("media"))
    backup.add_argument("--output", type=Path, required=True)
    verify = commands.add_parser("verify", help="Check hashes and SQLite integrity")
    verify.add_argument("package", type=Path)
    restore = commands.add_parser("restore", help="Restore only to a new directory")
    restore.add_argument("package", type=Path)
    restore.add_argument("--target", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "backup":
            manifest = create_backup(args.db, args.media, args.output)
        elif args.command == "verify":
            manifest = verify_backup(args.package)
        else:
            manifest = restore_backup(args.package, args.target)
    except (BackupError, OSError, sqlite3.Error, zipfile.BadZipFile, json.JSONDecodeError) as exc:
        print(f"Backup operation failed: {exc}", file=sys.stderr)
        return 1
    print(f"{args.command} OK: {len(manifest['files'])} files; SQLite integrity OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
