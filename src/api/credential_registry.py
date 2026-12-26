"""Protected atomic credential storage shared by owner HTTP routes and the CLI."""
import copy
import csv
import io
import json
import os
from pathlib import Path
import secrets
import hashlib
import subprocess
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone

from api.agent_auth import MAX_REGISTRY_BYTES, MAX_CREDENTIALS, _unique_object, validate_registry, parse_expiry


def current_sid():
    result = subprocess.run(['whoami', '/user', '/fo', 'csv', '/nh'],
                            capture_output=True, text=True, check=True)
    sid = next(csv.reader(io.StringIO(result.stdout.strip())))[-1]
    if not sid.startswith('S-1-'):
        raise ValueError('Cannot identify the credential file owner')
    return sid


def secure_empty(path: Path) -> int:
    descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        if os.name == 'nt':
            subprocess.run(['icacls', str(path), '/inheritance:r', '/grant:r',
                            '*' + current_sid() + ':(F)', '*S-1-5-18:(F)'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        return descriptor
    except BaseException:
        os.close(descriptor)
        path.unlink(missing_ok=True)
        raise


def protected_writable(path: Path):
    """Existing files must retain private permissions before owner mutations."""
    if path.is_symlink() or any(parent.is_symlink() for parent in path.parents) or not path.is_file():
        return False
    if os.name == 'nt':
        literal = str(path).replace("'", "''")
        command = ("$ErrorActionPreference='Stop'; $a=[System.IO.File]::GetAccessControl('" + literal + "'); "
                   "@{protected=$a.AreAccessRulesProtected;owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;"
                   "rules=@($a.Access | ForEach-Object { @{sid=$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value;"
                   "rights=[int]$_.FileSystemRights;allow=($_.AccessControlType -eq 'Allow');inherited=$_.IsInherited} })} | ConvertTo-Json -Compress -Depth 4")
        # A PowerShell 7 host can pass module paths incompatible with Windows
        # PowerShell. Let that interpreter select its own built-in modules.
        environment = {key: value for key, value in os.environ.items() if key.upper() != 'PSMODULEPATH'}
        result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command],
                                capture_output=True, text=True, check=True, env=environment)
        acl, sid = json.loads(result.stdout), current_sid()
        if not acl['protected'] or acl['owner'] != sid or not acl['rules']:
            return False
        if any(rule['sid'] not in {sid, 'S-1-5-18'} or not rule['allow'] or rule['inherited'] for rule in acl['rules']):
            return False
        if not any(rule['sid'] == sid and rule['rights'] & 2 for rule in acl['rules']):
            return False
    else:
        stat = path.stat()
        if os.geteuid() not in (0, stat.st_uid) or stat.st_mode & 0o077 or not stat.st_mode & 0o200:
            return False
    return os.access(path, os.W_OK) and os.access(path.parent, os.W_OK)


def write_private_new(path: Path, payload: dict):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(secure_empty(path), 'w', encoding='utf-8') as stream:
        json.dump(payload, stream, indent=2)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())


def read_registry(path: Path, *, allow_missing=False):
    if path.is_symlink() or any(parent.is_symlink() for parent in path.parents):
        raise ValueError('Credential registry is unavailable')
    if not path.exists() and allow_missing:
        return {'schema_version': 2, 'credentials': []}
    with path.open('rb') as stream:
        document = stream.read(MAX_REGISTRY_BYTES + 1)
    if len(document) > MAX_REGISTRY_BYTES:
        raise ValueError('Invalid credential registry')
    payload = json.loads(document, object_pairs_hook=_unique_object)
    validate_registry(payload)
    return payload


def version_two(payload):
    """Preserve every verifier and effective permission when upgrading legacy data."""
    credentials = validate_registry(payload)
    if payload['schema_version'] == 2:
        return copy.deepcopy(payload)
    result = []
    for source, credential in zip(payload['credentials'], credentials):
        result.append({**{key: source[key] for key in ('id', 'token_sha256', 'catalog_id', 'expires_at', 'enabled')},
                       'permissions': {key: list(value) for key, value in credential.permissions.items()},
                       'legacy_media_types': source['media_types']})
    return {'schema_version': 2, 'credentials': result}


def publish_registry(path: Path, payload: dict):
    validate_registry(payload)
    if path.is_symlink() or any(parent.is_symlink() for parent in path.parents):
        raise ValueError('Credential registry is unavailable')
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
        if os.name != 'nt' and os.geteuid() == 0 and path.exists():
            previous = path.stat()
            # A root-run server must not take ownership away from the operator
            # who maintains the same registry through the shared CLI.
            os.chown(temporary, previous.st_uid, previous.st_gid)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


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


def default_expiry():
    now = datetime.now(timezone.utc)
    try:
        return now.replace(year=now.year + 10).isoformat()
    except ValueError:
        return now.replace(year=now.year + 10, day=28).isoformat()


def issue_record(payload, *, identifier, catalog_id, permissions, expires_at=None):
    if len(payload['credentials']) >= MAX_CREDENTIALS:
        raise ValueError('Credential capacity reached')
    if any(record['id'] == identifier for record in payload['credentials']):
        raise ValueError('Credential ID already exists; choose a different ID')
    expiry = expires_at or default_expiry()
    if parse_expiry(expiry) <= datetime.now(timezone.utc):
        raise ValueError('New credentials must expire in the future')
    token = secrets.token_urlsafe(48)
    record = {'id': identifier, 'catalog_id': catalog_id, 'permissions': permissions,
              'token_sha256': hashlib.sha256(token.encode()).hexdigest(),
              'expires_at': expiry, 'enabled': True}
    payload['credentials'].append(record)
    validate_registry(payload)
    return record, token
