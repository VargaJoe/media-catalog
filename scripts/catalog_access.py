"""Manage catalog client credentials without printing bearer tokens."""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from api.agent_auth import MAX_REGISTRY_BYTES, _unique_object, validate_registry


def private_path(path: Path, database: Path | None = None) -> Path:
    path = path.absolute()
    if path.is_symlink() or path.parent.is_symlink():
        raise ValueError('Credential paths must not be symbolic links')
    configuration = ROOT / 'library-config.json'
    settings = json.loads(configuration.read_bytes(), object_pairs_hook=_unique_object) if configuration.exists() else {'media_dir': 'media'}
    media = Path(os.getenv('MEDIA_CATALOG_MEDIA_DIR', settings['media_dir']))
    if not media.is_absolute():
        media = ROOT / media
    public = [ROOT / 'static', media]
    if database:
        public.append(database.absolute().parent / 'media')
    if any(path.resolve().is_relative_to(directory.resolve()) for directory in public):
        raise ValueError('Credential files must be outside public asset directories')
    return path.resolve()


def secure_empty(path: Path) -> int:
    descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        if os.name == 'nt':
            result = subprocess.run(['whoami', '/user', '/fo', 'csv', '/nh'],
                                    capture_output=True, text=True, check=True)
            sid = next(csv.reader(io.StringIO(result.stdout.strip())))[-1]
            if not sid.startswith('S-1-'):
                raise ValueError('Cannot identify the credential file owner')
            subprocess.run(['icacls', str(path), '/inheritance:r', '/grant:r',
                            '*' + sid + ':(F)', '*S-1-5-18:(F)'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        return descriptor
    except BaseException:
        os.close(descriptor)
        path.unlink(missing_ok=True)
        raise


def write_private_new(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(secure_empty(path), 'w', encoding='utf-8') as stream:
        json.dump(payload, stream, indent=2)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())


def read_registry(path: Path) -> dict:
    if not path.exists():
        return {'schema_version': 1, 'credentials': []}
    if not path.is_file() or path.stat().st_size > MAX_REGISTRY_BYTES:
        raise ValueError('Invalid credential registry')
    payload = json.loads(path.read_bytes(), object_pairs_hook=_unique_object)
    validate_registry(payload)
    return payload


def publish_registry(path: Path, payload: dict) -> None:
    validate_registry(payload)
    encoded = json.dumps(payload, indent=2) + '\n'
    if len(encoded.encode('utf-8')) > MAX_REGISTRY_BYTES:
        raise ValueError('Credential registry exceeds its size limit')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary_name = tempfile.mkstemp(prefix='.catalog-access-', dir=path.parent)
    os.close(descriptor)
    temporary = Path(temporary_name)
    temporary.unlink()
    try:
        write_private_new(temporary, payload)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def catalog_identity(path: Path) -> str:
    if not path.is_file() or path.is_symlink():
        raise ValueError('An existing catalog database is required')
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        rows = db.execute('SELECT catalog_id FROM tracking_meta').fetchall()
    if len(rows) != 1 or str(UUID(rows[0][0])) != rows[0][0]:
        raise ValueError('The selected catalog has no valid identity')
    return rows[0][0]


def server_url(value: str) -> str:
    parsed = urlsplit(value)
    if (parsed.username or parsed.password or parsed.query or parsed.fragment or
            not parsed.hostname or parsed.path not in ('', '/') or
            (parsed.scheme != 'https' and not (parsed.scheme == 'http' and
                parsed.hostname in ('127.0.0.1', 'localhost', '::1')))):
        raise ValueError('Use an HTTPS server origin or a loopback HTTP origin')
    return value.rstrip('/')


@contextmanager
def registry_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = path.with_name(path.name + '.lock')
    descriptor = secure_empty(lock)
    try:
        with os.fdopen(descriptor, 'w', encoding='ascii') as stream:
            stream.write(str(os.getpid()) + '\n')
        yield
    finally:
        lock.unlink(missing_ok=True)


def run(argv=None) -> dict:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    for operation in ('issue', 'set-scope', 'revoke', 'inspect'):
        command = commands.add_parser(operation)
        command.add_argument('--registry', required=True, type=Path)
        if operation != 'inspect':
            command.add_argument('--id', required=True)
        if operation in ('issue', 'set-scope'):
            command.add_argument('--scope', choices=('read', 'write'), default='read')
            command.add_argument('--media-type', action='append', default=None)
        if operation == 'issue':
            command.add_argument('--database', required=True, type=Path)
            command.add_argument('--output', required=True, type=Path)
            command.add_argument('--url', required=True)
            command.add_argument('--expires', default=(datetime.now(timezone.utc) + timedelta(days=3650)).isoformat())
    args = parser.parse_args(argv)
    database = getattr(args, 'database', None)
    registry = private_path(args.registry, database)
    if args.operation == 'inspect':
        return execute(args, registry)
    with registry_lock(registry):
        return execute(args, registry)


def execute(args, registry: Path) -> dict:
    database = getattr(args, 'database', None)
    payload = read_registry(registry)
    if args.operation == 'inspect':
        return {'credentials': [{key: value for key, value in credential.items() if key != 'token_sha256'}
                                for credential in payload['credentials']]}
    credential = next((entry for entry in payload['credentials'] if entry['id'] == args.id), None)
    if args.operation == 'issue':
        if credential:
            raise ValueError('Credential ID already exists; use a different ID or revoke it')
        output = private_path(args.output, database)
        if output == registry:
            raise ValueError('Client output and server registry must be separate files')
        url = server_url(args.url)
        token = secrets.token_urlsafe(48)
        credential = {'id': args.id, 'catalog_id': catalog_identity(database),
            'token_sha256': hashlib.sha256(token.encode()).hexdigest(),
            'scopes': ['catalog:read'] + (['items:write'] if args.scope == 'write' else []),
            'media_types': args.media_type or ['game'], 'expires_at': args.expires, 'enabled': True}
        payload['credentials'].append(credential)
        normalized = validate_registry(payload)
        if next(entry for entry in normalized if entry.id == args.id).expires_at <= datetime.now(timezone.utc):
            raise ValueError('New credentials must expire in the future')
        client = {key: value for key, value in credential.items() if key not in ('token_sha256', 'enabled')}
        client.update(server_url=url, token=token)
        # Publish the protected client file first. A registry publication failure
        # leaves an inactive client file rather than an inaccessible active key.
        write_private_new(output, client)
    else:
        if credential is None:
            raise ValueError('Credential ID not found')
        if args.operation == 'revoke':
            credential['enabled'] = False
        else:
            if not credential['enabled']:
                raise ValueError('A revoked credential cannot be re-enabled by changing scope')
            credential['scopes'] = ['catalog:read'] + (['items:write'] if args.scope == 'write' else [])
            if args.media_type:
                credential['media_types'] = args.media_type
    publish_registry(registry, payload)
    return {'id': credential['id'], 'catalog_id': credential['catalog_id'],
            'scopes': credential['scopes'], 'media_types': credential['media_types'],
            'enabled': credential['enabled'], 'expires_at': credential['expires_at']}


if __name__ == '__main__':
    try:
        print(json.dumps(run()))
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError):
        print('Credential operation failed; check the selected private paths, identity and registry.', file=sys.stderr)
        sys.exit(1)
