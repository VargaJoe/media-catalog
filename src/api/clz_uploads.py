"""Bounded, ephemeral selected-cover uploads. No catalogue or XML paths are opened."""
import hashlib
import json
import logging
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import HTTPException
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from domain.clz_import_service import COVER_EXTENSIONS, normalize_cover_reference


BATCH_MAX_FILES = 32
BATCH_MAX_BYTES = 16 * 1024 * 1024
IMAGE_MAX_BYTES = 10 * 1024 * 1024
STAGED_MAX_BYTES = 2 * 1024 * 1024 * 1024  # shared by all sessions in this process
PATHS_MAX_BYTES = 32 * 1024 * 1024  # bound in-memory path metadata independently
SESSION_IDLE_SECONDS = 30 * 60
MAX_SESSIONS = 32
MAX_ACTIVE_BATCHES = 4


def upload_owner(request, media_dir):
    """Bind to the selected catalogue and this authenticated login, without tokens on disk."""
    auth = request.app.state.owner_auth
    token = auth.credential(request)[0] if auth.enabled else 'local-owner'
    return (str((Path.cwd() / 'library.db').resolve()), str(media_dir.resolve()),
            hashlib.sha256(token.encode()).hexdigest())


def validated_paths(raw, count):
    if not isinstance(raw, str) or len(raw) > 64 * 1024:
        raise HTTPException(400, 'cover_paths must be a JSON array of relative paths')
    try:
        paths = json.loads(raw)
    except (ValueError, TypeError) as error:
        raise HTTPException(400, 'cover_paths must be a JSON array of relative paths') from error
    if not isinstance(paths, list) or len(paths) != count:
        raise HTTPException(400, 'cover_paths must contain one relative path for each selected image')
    seen = set()
    for path in paths:
        if not isinstance(path, str) or not path or len(path) > 1024:
            raise HTTPException(400, 'Each selected cover needs a relative path of at most 1024 characters')
        normalized = normalize_cover_reference(path)
        if (normalized.startswith('/') or ':' in normalized or
                any(part in ('', '.', '..') for part in normalized.split('/')) or
                any(ord(char) < 32 for char in path)):
            raise HTTPException(400, 'Selected cover paths must be relative and cannot contain traversal')
        if Path(normalized).suffix not in COVER_EXTENSIONS:
            raise HTTPException(400, 'Selected covers must be JPG, PNG, GIF, BMP or WebP images')
        if normalized in seen:
            raise HTTPException(400, 'Selected cover paths must be unique (ignoring case)')
        seen.add(normalized)
    return paths


@dataclass
class CoverSession:
    owner: tuple
    temporary: object
    last_used: float
    files: dict = field(default_factory=dict)
    normalized: set = field(default_factory=set)
    received_bytes: int = 0
    orphan_bytes: int = 0
    path_bytes: int = 0
    busy: bool = False
    # Once a confirmed import starts, its upload must never authorize a retry.
    consumed: bool = False


class CLZCoverUploads:
    def __init__(self, *, clock=time.monotonic):
        self.clock = clock
        self.lock = threading.RLock()
        self.sessions = {}
        self.total_bytes = 0
        self.path_bytes = 0
        self.active_batches = 0

    def _drop(self, upload_id):
        session = self.sessions[upload_id]
        # Retain accounting and retry eligibility if Windows temporarily holds a file.
        session.temporary.cleanup()
        self.sessions.pop(upload_id)
        self.total_bytes -= session.received_bytes + session.orphan_bytes
        self.path_bytes -= session.path_bytes

    def expire(self):
        with self.lock:
            for upload_id, session in list(self.sessions.items()):
                if not session.busy and (session.consumed or self.clock() >= session.last_used + SESSION_IDLE_SECONDS):
                    try:
                        self._drop(upload_id)
                    except OSError:
                        logging.getLogger(__name__).warning('Staged cover cleanup deferred; retrying on the next expiry sweep')

    def close(self):
        with self.lock:
            for upload_id, session in list(self.sessions.items()):
                if not session.busy:
                    try:
                        self._drop(upload_id)
                    except OSError:
                        logging.getLogger(__name__).warning('Staged cover cleanup deferred during shutdown')

    def _get(self, upload_id, owner):
        try:
            parsed = uuid.UUID(upload_id)
            valid = parsed.version == 4 and str(parsed) == upload_id
        except (ValueError, TypeError, AttributeError):
            valid = False
        if not valid:
            raise HTTPException(400, 'cover upload ID must be a canonical UUID4')
        session = self.sessions.get(upload_id)
        if not session or session.owner != owner or session.consumed:
            raise HTTPException(404, 'Cover upload is unavailable or expired; select and upload the images again')
        if session.busy:
            raise HTTPException(409, 'Cover upload is in use; wait for the current request')
        return session

    @contextmanager
    def batch_slot(self):
        with self.lock:
            if self.active_batches >= MAX_ACTIVE_BATCHES:
                raise HTTPException(429, 'Cover upload capacity is busy; retry this batch shortly')
            self.active_batches += 1
        try:
            yield
        finally:
            with self.lock:
                self.active_batches -= 1

    @contextmanager
    def use(self, upload_id, owner, *, consume=False):
        self.expire()
        with self.lock:
            session = self._get(upload_id, owner)
            session.busy = True
        try:
            yield session.files
        finally:
            with self.lock:
                session.last_used = self.clock()
                session.busy = False
                if consume:
                    session.consumed = True
                    try:
                        self._drop(upload_id)
                    except OSError:
                        # The catalogue result is authoritative; a locked temporary
                        # file must not turn a completed import into a retry prompt.
                        logging.getLogger(__name__).warning('Consumed cover cleanup deferred; retrying on the next expiry sweep')

    def delete(self, upload_id, owner):
        self.expire()
        with self.lock:
            self._get(upload_id, owner)
            self._drop(upload_id)

    async def append(self, owner, covers, raw_paths, upload_id=None):
        if len(covers) > BATCH_MAX_FILES:
            raise HTTPException(413, 'Upload at most 32 images in each cover batch')
        paths = validated_paths(raw_paths, len(covers))
        self.expire()
        fresh = upload_id is None
        with self.lock:
            if fresh:
                if len(self.sessions) >= MAX_SESSIONS:
                    raise HTTPException(429, 'Too many staged cover selections; cancel an unused selection or retry later')
                upload_id = str(uuid.uuid4())
                session = CoverSession(owner, tempfile.TemporaryDirectory(prefix='media-catalog-clz-assets-'), self.clock())
                self.sessions[upload_id] = session
            else:
                session = self._get(upload_id, owner)
            normalized = {normalize_cover_reference(path) for path in paths}
            if normalized & session.normalized:
                raise HTTPException(400, 'Selected cover paths must be unique across all batches (ignoring case)')
            path_bytes = sum(len(path.encode('utf-8')) + 128 for path in paths)
            if self.path_bytes + path_bytes > PATHS_MAX_BYTES:
                if fresh:
                    self._drop(upload_id)
                raise HTTPException(413, 'Staged cover path metadata exceeds the server 32 MiB budget; cancel unused selections')
            self.path_bytes += path_bytes
            session.busy = True
        pending = {}
        pending_bytes = {}
        batch_bytes = 0
        committed = False
        try:
            for path, upload in zip(paths, covers):
                destination = Path(session.temporary.name) / (str(uuid.uuid4()) + Path(path).suffix.lower())
                pending[path] = destination
                pending_bytes[destination] = 0
                size = 0
                with destination.open('xb') as output:
                    while chunk := await upload.read(64 * 1024):
                        size += len(chunk)
                        if size > IMAGE_MAX_BYTES or batch_bytes + len(chunk) > BATCH_MAX_BYTES:
                            raise HTTPException(413, 'Cover batch exceeds 10 MiB per image or 16 MiB per batch; split the selection into smaller batches')
                        with self.lock:
                            if self.total_bytes + len(chunk) > STAGED_MAX_BYTES:
                                raise HTTPException(413, 'Staged covers exceed the server 2 GiB disk budget; cancel unused selections or import smaller groups')
                            self.total_bytes += len(chunk)
                            batch_bytes += len(chunk)
                            pending_bytes[destination] += len(chunk)
                        output.write(chunk)
                if not size:
                    raise HTTPException(400, 'Selected cover images cannot be empty')
            with self.lock:
                session.files.update(pending)
                session.normalized.update(normalized)
                session.received_bytes += batch_bytes
                session.path_bytes += path_bytes
                committed = True
                return {'upload_id': upload_id, 'received_files': len(session.files),
                        'received_bytes': session.received_bytes}
        finally:
            with self.lock:
                session.busy = False
                session.last_used = self.clock()
                if not committed:
                    retained_bytes = 0
                    for destination in pending.values():
                        try:
                            destination.unlink(missing_ok=True)
                        except OSError:
                            # Keep locked files charged to this session until its
                            # directory can be removed. Never replace the original
                            # validation/upload error with a rollback cleanup error.
                            retained_bytes += pending_bytes[destination]
                            logging.getLogger(__name__).warning('Failed cover batch cleanup deferred until selection cleanup')
                    session.orphan_bytes += retained_bytes
                    self.total_bytes -= batch_bytes - retained_bytes
                    self.path_bytes -= path_bytes
                    if fresh:
                        session.consumed = True
                        try:
                            self._drop(upload_id)
                        except OSError:
                            logging.getLogger(__name__).warning('Failed cover selection cleanup deferred; retrying on the next expiry sweep')


async def receive_cover_batch(request, store, owner):
    """Bound multipart parsing too, including chunked requests and pre-staging spool files."""
    if not request.headers.get('content-type', '').lower().startswith('multipart/form-data;'):
        raise HTTPException(400, 'Cover batches require multipart/form-data')
    # Allow multipart framing and the bounded path mapping in addition to image bytes.
    request_limit = BATCH_MAX_BYTES + 128 * 1024
    received = 0

    async def bounded_stream():
        nonlocal received
        async for chunk in request.stream():
            received += len(chunk)
            if received > request_limit:
                # MultiPartParser closes every partially spooled file for this exception.
                raise MultiPartException('Cover batch request exceeds 16 MiB plus multipart framing')
            yield chunk

    with store.batch_slot():
        try:
            parser = MultiPartParser(request.headers, bounded_stream(), max_files=BATCH_MAX_FILES,
                                     max_fields=2, max_part_size=64 * 1024)
            form = await parser.parse()
        except MultiPartException as error:
            raise HTTPException(413 if received > request_limit or 'Maximum' in str(error) else 400,
                                str(error)) from error
        try:
            if any(key not in {'covers', 'cover_paths', 'upload_id'} for key, _ in form.multi_items()):
                raise HTTPException(400, 'Unexpected cover upload field')
            covers = form.getlist('covers')
            if any(not isinstance(cover, UploadFile) for cover in covers):
                raise HTTPException(400, 'covers must contain image file attachments')
            if len(form.getlist('cover_paths')) != 1 or len(form.getlist('upload_id')) > 1:
                raise HTTPException(400, 'Provide cover_paths once and upload_id at most once')
            upload_id = form.get('upload_id')
            if upload_id is not None and not isinstance(upload_id, str):
                raise HTTPException(400, 'upload_id must be a UUID4')
            return await store.append(owner, covers, form.get('cover_paths'), upload_id)
        finally:
            await form.close()
