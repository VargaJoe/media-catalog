"""One-command operator workflows for catalog backup and restore."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from infrastructure.catalog_backup import BackupError, create_backup, restore_backup, verify_backup


SERVICE = "media-catalog"


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%SZ")


def _latest_package(backup_dir: Path) -> Path:
    packages = sorted(backup_dir.glob("catalog-*.mcbackup"), key=lambda path: path.stat().st_mtime_ns)
    if not packages:
        raise BackupError(f"No catalog backup found in {backup_dir}")
    return packages[-1]


def _package(package: Path | None, backup_dir: Path) -> Path:
    selected = Path(package) if package else _latest_package(backup_dir)
    if not selected.is_file():
        raise BackupError(f"Backup package does not exist: {selected}")
    return selected.resolve()


def _compose(project_root: Path, *arguments: str, check: bool = True) -> subprocess.CompletedProcess:
    try:
        result = subprocess.run(
            ["docker", "compose", *arguments], cwd=project_root,
            capture_output=True, text=True, check=False,
        )
    except FileNotFoundError as exc:
        raise BackupError("Docker Compose is unavailable; use --server-stopped only after stopping all writers") from exc
    if check and result.returncode:
        detail = (result.stderr or result.stdout).strip()
        raise BackupError(f"docker compose {' '.join(arguments)} failed: {detail}")
    return result


def backup_catalog(
    project_root: Path,
    data_root: Path,
    output: Path | None = None,
    server_stopped: bool = False,
    compose: Callable[..., subprocess.CompletedProcess] = _compose,
) -> Path:
    """Create one package, stopping and restarting the Compose service when needed."""
    project_root, data_root = Path(project_root).resolve(), Path(data_root).resolve()
    backup_dir = data_root / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    output = Path(output).resolve() if output else backup_dir / f"catalog-{_stamp()}.mcbackup"
    was_running = False
    if not server_stopped:
        result = compose(project_root, "ps", "--status", "running", "--services")
        was_running = SERVICE in {line.strip() for line in result.stdout.splitlines()}
        if not was_running:
            raise BackupError(
                f"Compose service {SERVICE} is not running; use --server-stopped only after stopping all writers"
            )
        compose(project_root, "stop", SERVICE)
    try:
        create_backup(data_root / "library.db", data_root / "media", output)
    finally:
        if was_running:
            compose(project_root, "up", "-d", SERVICE)
    return output


def test_restore(
    project_root: Path, data_root: Path, package: Path | None = None, keep: bool = False,
) -> tuple[Path, int, int]:
    """Restore to a new directory and prove its database and media through the real API."""
    project_root, data_root = Path(project_root).resolve(), Path(data_root).resolve()
    backup_dir = data_root / "backups"
    selected = _package(package, backup_dir)
    target = backup_dir / f"restore-check-{_stamp()}"
    restore_backup(selected, target)

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    environment = os.environ.copy()
    old_pythonpath = environment.get("PYTHONPATH")
    environment.update({
        "PYTHONPATH": os.pathsep.join(filter(None, [str(project_root / "src"), old_pythonpath])),
        "MEDIA_CATALOG_ENV_FILE": "",
        "MEDIA_CATALOG_MEDIA_DIR": str(target / "media"),
        "MEDIA_CATALOG_PASSWORD": "",
        "MEDIA_CATALOG_PASSWORD_HASH": "",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    process = subprocess.Popen(
        [sys.executable, "-B", "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", str(port)],
        cwd=target, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    validated = False
    try:
        deadline = time.monotonic() + 20
        items = None
        while time.monotonic() < deadline:
            if process.poll() is not None:
                error = process.stderr.read().decode(errors="replace")[-2000:]
                raise BackupError(f"Restored server exited before validation: {error}")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/items", timeout=1) as response:
                    items = json.load(response)
                break
            except (OSError, ValueError):
                time.sleep(0.2)
        if items is None:
            raise BackupError("Restored server did not become ready within 20 seconds")
        if not isinstance(items, list):
            raise BackupError("Restored server returned an invalid item list")

        media_files = sorted(path for path in (target / "media").rglob("*") if path.is_file())
        if media_files:
            relative = media_files[0].relative_to(target / "media").as_posix()
            url = f"http://127.0.0.1:{port}/media/{urllib.parse.quote(relative)}"
            with urllib.request.urlopen(url, timeout=2) as response:
                if not response.read(1):
                    raise BackupError(f"Restored media file is empty: {relative}")
        validated = True
        return target, len(items), len(media_files)
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        if process.stderr:
            process.stderr.close()
        if validated and not keep and target.exists():
            deadline = time.monotonic() + 5
            while target.exists():
                try:
                    shutil.rmtree(target)
                except OSError as exc:
                    if time.monotonic() >= deadline:
                        raise BackupError(f"Could not remove temporary test data: {target}") from exc
                    time.sleep(0.2)


def production_restore(
    project_root: Path,
    data_root: Path,
    package: Path | None = None,
    confirm: Callable[[str], str] = input,
    compose: Callable[..., subprocess.CompletedProcess] = _compose,
    rehearse: Callable[[Path, Path, Path | None], tuple[Path, int, int]] = test_restore,
) -> Path:
    """Replace stopped Compose data and retain a dated rollback copy."""
    project_root, data_root = Path(project_root).resolve(), Path(data_root).resolve()
    backup_dir = data_root / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    selected = _package(package, backup_dir)
    verify_backup(selected)
    # Production restore always proves the same package in a separate API
    # process first. Operators cannot accidentally skip the rehearsal.
    rehearse(project_root, data_root, selected)
    stamp = _stamp()
    staged = backup_dir / f"restore-staging-{stamp}"
    rollback = backup_dir / f"rollback-{stamp}"
    failed = backup_dir / f"failed-restore-{stamp}"
    restore_backup(selected, staged)
    token = f"RESTORE {selected.name}"
    if confirm(f"Type {token} to replace {data_root / 'library.db'} and {data_root / 'media'}: ").strip() != token:
        shutil.rmtree(staged)
        raise BackupError("Production restore cancelled; confirmation did not match")

    old_database_moved = False
    old_media_moved = False
    new_database_moved = False
    new_media_moved = False
    try:
        rollback.mkdir()
        compose(project_root, "stop", SERVICE)
        database, media = data_root / "library.db", data_root / "media"
        if not database.is_file() or not media.is_dir():
            raise BackupError("Production library.db or media directory is missing")
        shutil.move(str(database), rollback / "library.db")
        old_database_moved = True
        shutil.move(str(media), rollback / "media")
        old_media_moved = True
        shutil.move(str(staged / "library.db"), database)
        new_database_moved = True
        shutil.move(str(staged / "media"), media)
        new_media_moved = True
        compose(project_root, "up", "-d", SERVICE)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            result = compose(project_root, "ps", "--status", "running", "--services")
            if SERVICE in {line.strip() for line in result.stdout.splitlines()}:
                break
            time.sleep(0.5)
        else:
            raise BackupError("Restored Compose service did not become running")
    except Exception as exc:
        production_changed = old_database_moved or old_media_moved or new_database_moved or new_media_moved
        recovery_warnings = []
        try:
            compose(project_root, "stop", SERVICE, check=False)
        except Exception as recovery_exc:
            recovery_warnings.append(f"could not stop service during recovery: {recovery_exc}")
        if new_database_moved or new_media_moved:
            failed.mkdir(exist_ok=True)
            if new_database_moved and (data_root / "library.db").exists():
                shutil.move(str(data_root / "library.db"), failed / "library.db")
            if new_media_moved and (data_root / "media").exists():
                shutil.move(str(data_root / "media"), failed / "media")
        if old_database_moved and (rollback / "library.db").exists():
            shutil.move(str(rollback / "library.db"), data_root / "library.db")
        if old_media_moved and (rollback / "media").exists():
            shutil.move(str(rollback / "media"), data_root / "media")
        try:
            compose(project_root, "up", "-d", SERVICE, check=False)
        except Exception as recovery_exc:
            recovery_warnings.append(f"could not restart service after recovery: {recovery_exc}")
        if rollback.exists() and not any(rollback.iterdir()):
            rollback.rmdir()
        outcome = "rollback was applied" if production_changed else "production data was not changed"
        warning = f"; {'; '.join(recovery_warnings)}" if recovery_warnings else ""
        raise BackupError(f"Production restore failed; {outcome}: {exc}{warning}") from exc
    finally:
        if staged.exists():
            shutil.rmtree(staged)
    return rollback
