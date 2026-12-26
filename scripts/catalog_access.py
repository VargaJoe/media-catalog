"""Manage catalog client credentials without printing bearer tokens."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from contextlib import closing
from urllib.parse import urlsplit
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from api.agent_auth import ACTIONS, _unique_object, validate_registry, legacy_permissions
from api.credential_registry import (default_expiry, issue_record, protected_writable, publish_registry,
                                    read_registry, registry_lock, version_two, write_private_new)
from domain.models import MEDIA_TYPES


def private_path(path: Path, database: Path | None = None) -> Path:
    path = path.absolute()
    if path.is_symlink() or any(parent.is_symlink() for parent in path.parents):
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


def run(argv=None) -> dict:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    for operation in ('init', 'issue', 'set-scope', 'revoke', 'inspect'):
        command = commands.add_parser(operation)
        command.add_argument('--registry', required=True, type=Path)
        if operation not in ('init', 'inspect'):
            command.add_argument('--id', required=True)
        if operation in ('issue', 'set-scope'):
            command.add_argument('--scope', choices=('read', 'write'), default='read')
            command.add_argument('--media-type', action='append', default=None)
            command.add_argument('--permission', action='append', metavar='TYPE:ACTION',
                                 help='Exact granular matrix; repeat for each media type and action')
        if operation == 'issue':
            command.add_argument('--database', required=True, type=Path)
            command.add_argument('--output', required=True, type=Path)
            command.add_argument('--url', required=True)
            command.add_argument('--expires', default=default_expiry())
    args = parser.parse_args(argv)
    database = getattr(args, 'database', None)
    registry = private_path(args.registry, database)
    if args.operation == 'inspect':
        return execute(args, registry)
    with registry_lock(registry):
        return execute(args, registry)


def execute(args, registry: Path) -> dict:
    database = getattr(args, 'database', None)
    if args.operation == 'init':
        write_private_new(registry, {'schema_version': 2, 'credentials': []})
        return {'configured': True, 'credentials': []}
    original = read_registry(registry, allow_missing=args.operation == 'issue')
    normalized = validate_registry(original)
    if args.operation != 'inspect' and registry.exists() and not protected_writable(registry):
        raise ValueError('Credential registry requires protected writable storage')
    payload = version_two(original)
    if args.operation == 'inspect':
        return {'credentials': [entry.metadata() for entry in normalized]}
    credential = next((entry for entry in payload['credentials'] if entry['id'] == args.id), None)
    previous = next((entry for entry in original['credentials'] if entry['id'] == args.id), None)
    if args.operation in ('issue', 'set-scope'):
        if args.permission:
            if args.media_type or args.scope != 'read':
                raise ValueError('Use either granular permissions or legacy scope/media-type flags')
            permissions = {}
            for value in args.permission:
                media_type, separator, action = value.partition(':')
                if not separator or media_type not in MEDIA_TYPES or action not in ACTIONS:
                    raise ValueError('Invalid granular permission')
                permissions.setdefault(media_type, []).append(action)
        else:
            hint = ((previous.get('media_types') or previous.get('legacy_media_types')) if previous else None)
            writable_types = (
                [media_type for media_type, actions in credential['permissions'].items()
                 if any(action in actions for action in ACTIONS[1:])] if credential else None)
            if credential and not args.media_type and not hint and not writable_types:
                raise ValueError('Specify --media-type when changing legacy scope on a granular read-only key')
            selected = args.media_type or hint or writable_types or ['game']
            if any(media_type not in MEDIA_TYPES for media_type in selected) or len(set(selected)) != len(selected):
                raise ValueError('Invalid media types')
            permissions = {key: list(value) for key, value in legacy_permissions(
                ['catalog:read'] + (['items:write'] if args.scope == 'write' else []), selected).items()}
    if args.operation == 'issue':
        output = private_path(args.output, database)
        if output == registry:
            raise ValueError('Client output and server registry must be separate files')
        url = server_url(args.url)
        credential, token = issue_record(payload, identifier=args.id, catalog_id=catalog_identity(database),
                                         permissions=permissions, expires_at=args.expires)
        if not args.permission:
            credential['legacy_media_types'] = selected
        client = {key: value for key, value in credential.items()
                  if key not in ('token_sha256', 'enabled', 'legacy_media_types')}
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
            credential['permissions'] = permissions
            if args.permission:
                credential.pop('legacy_media_types', None)
            else:
                credential['legacy_media_types'] = selected
    publish_registry(registry, payload)
    result = next(entry for entry in validate_registry(payload) if entry.id == args.id)
    return dict(result.metadata(), scopes=list(result.scopes),
                media_types=(selected if args.operation in ('issue', 'set-scope') and not args.permission else list(result.media_types)))


if __name__ == '__main__':
    try:
        print(json.dumps(run()))
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError):
        print('Credential operation failed; check the selected private paths, identity and registry.', file=sys.stderr)
        sys.exit(1)
