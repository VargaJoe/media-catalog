"""Transactional, byte-preserving covers scoped to actual catalog items."""
import hashlib
import json
import os
import re
import stat
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from sqlalchemy import text

from domain.cover_assets import (
    CoverAction, CoverActionReceipt, CoverError, CoverInfo, CoverList, CoverReceipt,
    CoverSelection, CoverUploadOptions,
    MAX_COVER_BYTES, SUPPORTED_COVER_FORMATS, ValidatedCover,
)
from infrastructure.models import CoverActionModel, CoverAssetModel, CoverOperationModel, MediaItemModel


def _paths(covers):
    return [entry if isinstance(entry, str) else entry["path"] for entry in covers]


def _parse_covers(raw):
    if raw is None or raw == "":
        return []
    try:
        covers = json.loads(raw)
    except (ValueError, TypeError):
        raise CoverError(409, "invalid_cover_state", "Existing covers are not a supported JSON array") from None
    if not isinstance(covers, list) or any(
        not (isinstance(entry, str) and entry or isinstance(entry, dict)
             and isinstance(entry.get("path"), str) and entry["path"])
        for entry in covers
    ):
        raise CoverError(409, "invalid_cover_state", "Existing covers must contain paths or objects with a path")
    return covers


def require_scoped_cover_paths(raw, existing_raw=None, *, can_remove=False):
    """Keep scoped core CRUD limited to references already on that item."""
    try:
        proposed = Counter(_paths(_parse_covers(raw)))
    except CoverError:
        raise PermissionError("Use the scoped cover upload service for new attachments") from None
    try:
        existing = Counter(_paths(_parse_covers(existing_raw)))
    except CoverError:
        if not can_remove:
            raise PermissionError("Removing cover references requires delete permission") from None
        existing = Counter()
    if proposed - existing:
        raise PermissionError("Use the scoped cover upload service for new attachments")
    if not can_remove and existing - proposed:
        raise PermissionError("Removing cover references requires delete permission")


def tombstone_detached_cover_assets(db, item_id, raw_covers, media_type=None):
    """Called in the ordinary item-update transaction so reattachment cannot undo deletion."""
    try:
        paths = set(_paths(_parse_covers(raw_covers)))
    except CoverError:
        paths = set()
    assets = db.query(CoverAssetModel).filter_by(item_id=item_id, detached=False).all()
    detached = [asset.id for asset in assets if asset.path not in paths]
    if detached:
        if media_type is None:
            item = db.get(MediaItemModel, item_id)
            media_type = item.media_type if item is not None else None
        db.query(CoverAssetModel).filter(CoverAssetModel.id.in_(detached)).update(
            {"detached": True}, synchronize_session=False)
        db.query(CoverOperationModel).filter(CoverOperationModel.asset_id.in_(detached)).update(
            {"tombstoned": True, "original_media_type": media_type or "book"}, synchronize_session=False)


class CoverRepository:
    def __init__(self, repo, media_dir):
        self.repo = repo
        self.media_dir = Path(media_dir).absolute()

    @staticmethod
    def _item(db, item_id, allowed_types):
        item = db.get(MediaItemModel, item_id)
        if item is None:
            raise CoverError(404, "item_not_found", "Catalog item not found")
        if allowed_types is not None and (item.media_type or "book") not in allowed_types:
            raise CoverError(403, "media_type_forbidden", "Media type is outside the client permissions")
        return item

    def preflight(self, item_id: int, allowed_types: set[str] | None = None) -> None:
        """Check the actual target before the HTTP layer accepts an upload body."""
        with self.repo.SessionLocal() as db:
            self._item(db, item_id, allowed_types)

    @staticmethod
    def _revision(item):
        if not item.item_instance:
            raise CoverError(409, "invalid_cover_state", "Catalog item identity is unavailable")
        # Bind even an empty list to the exact item originally selected by the caller.
        return hashlib.sha256((item.item_instance + "\0" + (item.covers or "")).encode("utf-8")).hexdigest()

    @staticmethod
    def _url(item_id, cover_id):
        return f"/api/items/{item_id}/covers/{cover_id}/content"

    @staticmethod
    def _legacy_id(path):
        return "legacy-" + hashlib.sha256(path.encode("utf-8")).hexdigest()

    @staticmethod
    def _reserved_path(path):
        return path.casefold().startswith("covers/scoped-")

    def _path(self, relative):
        parts = relative.split("/")
        if (not relative or "\\" in relative or any(
                not part or part in (".", "..") or re.search(r'[<>:"|?*\x00-\x1f]', part)
                or part.endswith((".", " ")) for part in parts)):
            raise CoverError(409, "unsafe_cover_path", "Cover path is not a safe relative media path")
        root = self.media_dir.resolve()
        current = self.media_dir
        for part in [None, *parts]:
            if part is not None:
                current = current / part
            if current.is_symlink() or getattr(current, "is_junction", lambda: False)():
                raise CoverError(409, "unsafe_cover_path", "Cover path contains a filesystem link")
        path = self.media_dir.joinpath(*parts)
        if not path.resolve().is_relative_to(root):
            raise CoverError(409, "unsafe_cover_path", "Cover path is outside media storage")
        return path

    def _read(self, path, asset=None):
        from infrastructure.cover_validation import validate_cover

        location = self._path(path)
        try:
            flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
            descriptor = os.open(location, flags)
            with os.fdopen(descriptor, "rb") as handle:
                before = os.fstat(handle.fileno())
                if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_COVER_BYTES:
                    raise CoverError(409, "cover_unavailable", "Cover is not a bounded regular image file")
                data = handle.read(MAX_COVER_BYTES + 1)
                after = os.fstat(handle.fileno())
            self._path(path)
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (
                    after.st_size, after.st_mtime_ns, after.st_ino):
                raise CoverError(409, "cover_changed", "Cover bytes changed during the read")
        except OSError:
            raise CoverError(409, "cover_unavailable", "Cover bytes are unavailable") from None
        try:
            validated = validate_cover(data)
        except CoverError as error:
            if error.status in (429, 503):
                raise
            raise CoverError(409, "cover_unavailable", "Stored cover is not a supported bounded image") from None
        if asset is not None and any(getattr(asset, field) != getattr(validated, field)
                                     for field in ("sha256", "size_bytes", "mime_type", "width", "height")):
            raise CoverError(409, "cover_changed", "Stored cover bytes no longer match their immutable asset")
        return data, validated.mime_type

    def _write(self, asset_id, data, extension):
        self.media_dir.mkdir(parents=True, exist_ok=True)
        directory = self._path("covers")
        directory.mkdir(exist_ok=True)
        relative = f"covers/scoped-{asset_id}{extension}"
        path = self._path(relative)
        created = False
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
            descriptor = os.open(path, flags, 0o600)
            created = True
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            self._path(relative)
            return relative
        except Exception:
            if created:
                path.unlink(missing_ok=True)
            raise

    @staticmethod
    def _fingerprint(item_id, data, options):
        payload = {"item_id": item_id, "sha256": hashlib.sha256(data).hexdigest(),
                   "options": options.model_dump(mode="json")}
        return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False,
                                         separators=(",", ":")).encode("utf-8")).hexdigest()

    def _operation(self, db, item_id, request_id, principal, allowed_types, fingerprint=None):
        operation = db.get(CoverOperationModel, (str(request_id), principal))
        if operation is None:
            return None
        if operation.original_item_id != item_id or (fingerprint is not None and operation.fingerprint != fingerprint):
            raise CoverError(409, "idempotency_conflict", "Request ID belongs to a different target, image, or options")
        if operation.item_id is None or operation.tombstoned:
            if allowed_types is not None and operation.original_media_type not in allowed_types:
                raise CoverError(403, "media_type_forbidden", "Media type is outside the client permissions")
            raise CoverError(410, "cover_detached", "The cover from this request was deleted or detached")
        item = self._item(db, item_id, allowed_types)
        covers = _parse_covers(item.covers)
        asset = db.get(CoverAssetModel, operation.asset_id)
        if asset is None or asset.item_id != item_id or asset.detached or asset.path not in _paths(covers):
            operation.tombstoned = True
            if asset is not None:
                asset.detached = True
            # This only persists the tombstone; callers have not staged any new upload.
            db.commit()
            raise CoverError(410, "cover_detached", "The cover from this request was deleted or detached")
        self._read(asset.path, asset)
        return CoverReceipt.model_validate_json(operation.receipt_json).model_copy(update={"replayed": True})

    def _checked_assets(self, db, item_id, paths):
        assets = {asset.path: asset for asset in db.query(CoverAssetModel).filter(
            CoverAssetModel.path.in_(paths))}
        for path in paths:
            self._path(path)
            asset = assets.get(path)
            if asset is None and self._reserved_path(path):
                raise CoverError(409, "cover_unavailable", "Managed cover identity is unavailable")
            if asset is not None and (asset.detached or asset.item_id != item_id):
                raise CoverError(410, "cover_detached", "A previously detached managed cover cannot be reattached")
        return assets

    def apply_action(self, item_id: int, action: CoverAction, selection: CoverSelection,
                     request_id: UUID, principal: str, allowed_types=None) -> CoverActionReceipt:
        if action not in ("primary", "unlink"):
            raise CoverError(422, "invalid_action", "Unknown cover action")
        payload = {"item_id": item_id, "action": action, **selection.model_dump()}
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        key = (str(request_id), principal)
        try:
            with self.repo.SessionLocal() as db:
                db.execute(text("BEGIN IMMEDIATE"))
                item = self._item(db, item_id, allowed_types)
                previous = db.get(CoverActionModel, key)
                if db.get(CoverOperationModel, key) is not None or (
                        previous is not None and previous.fingerprint != fingerprint):
                    raise CoverError(409, "idempotency_conflict", "Request ID belongs to another cover operation")
                if previous is not None:
                    # The foreign key is cleared on deletion, even if the numeric ID is reused.
                    if previous.item_id != item_id:
                        raise CoverError(410, "cover_detached", "The original catalog item was deleted")
                    return CoverActionReceipt.model_validate_json(previous.receipt_json).model_copy(
                        update={"replayed": True})

                if selection.expected_revision != self._revision(item):
                    raise CoverError(409, "cover_revision_conflict", "Covers changed; read the current revision before retrying")
                entries = _parse_covers(item.covers)
                paths = _paths(entries)
                assets = self._checked_assets(db, item_id, paths)
                position = selection.position
                if position >= len(entries):
                    raise CoverError(409, "cover_selection_conflict", "Cover position is no longer available")
                path = paths[position]
                cover_id = assets[path].id if path in assets else self._legacy_id(path)
                if selection.cover_id != cover_id:
                    raise CoverError(409, "cover_selection_conflict", "Cover identity does not match the position")

                if action == "unlink" or position != 0:
                    entry = entries.pop(position)
                    if action == "primary":
                        entries.insert(0, entry)
                    item.covers = json.dumps(entries, ensure_ascii=False)
                    item.last_modified = datetime.now().date()
                    if action == "unlink":
                        tombstone_detached_cover_assets(db, item_id, item.covers, item.media_type)
                receipt = CoverActionReceipt(item_id=item_id, request_id=request_id, action=action,
                                             revision=self._revision(item))
                db.add(CoverActionModel(request_id=str(request_id), principal=principal, fingerprint=fingerprint,
                    item_id=item_id, receipt_json=receipt.model_dump_json(),
                    created_at=datetime.now(timezone.utc).isoformat()))
                db.commit()
                return receipt
        except CoverError:
            raise
        except Exception:
            raise CoverError(500, "cover_save_failed", "Cover action was not acknowledged; retry the identical request") from None

    def upload(self, item_id: int, data: bytes, validated: ValidatedCover, options: CoverUploadOptions,
               request_id: UUID, principal: str, allowed_types: set[str] | None = None) -> CoverReceipt:
        if (len(data) != validated.size_bytes or hashlib.sha256(data).hexdigest() != validated.sha256
                or (validated.mime_type, validated.extension) not in SUPPORTED_COVER_FORMATS.values()):
            raise CoverError(422, "invalid_cover", "Image bytes do not match the validated cover")
        fingerprint = self._fingerprint(item_id, data, options)
        created_path = None
        asset_id = None
        try:
            with self.repo.SessionLocal() as db:
                db.execute(text("BEGIN IMMEDIATE"))
                if db.get(CoverActionModel, (str(request_id), principal)) is not None:
                    raise CoverError(409, "idempotency_conflict", "Request ID belongs to another cover operation")
                previous = self._operation(db, item_id, request_id, principal, allowed_types, fingerprint)
                if previous is not None:
                    return previous
                item = self._item(db, item_id, allowed_types)
                covers = _parse_covers(item.covers)
                # Preserve unsupported or unsafe historical state without overwriting it.
                self._checked_assets(db, item_id, _paths(covers))
                if options.expected_revision is not None and options.expected_revision != self._revision(item):
                    raise CoverError(409, "cover_revision_conflict", "Covers changed; read the current revision before retrying")
                tombstone_detached_cover_assets(db, item_id, item.covers)
                asset = db.query(CoverAssetModel).filter_by(
                    item_id=item_id, detached=False, sha256=validated.sha256,
                    size_bytes=validated.size_bytes).first()
                if asset is not None:
                    self._read(asset.path, asset)
                else:
                    asset_id = str(uuid4())
                    created_path = self._write(asset_id, data, validated.extension)
                    asset = CoverAssetModel(id=asset_id, item_id=item_id, original_item_id=item_id,
                        path=created_path, detached=False, sha256=validated.sha256, mime_type=validated.mime_type,
                        size_bytes=validated.size_bytes, width=validated.width, height=validated.height,
                        source_reference=options.source_reference, created_at=datetime.now(timezone.utc).isoformat())
                    db.add(asset)
                    db.flush()
                paths = _paths(covers)
                if asset.path not in paths:
                    covers.append(asset.path)
                if options.replace_primary:
                    position = _paths(covers).index(asset.path)
                    covers.insert(0, covers.pop(position))
                updated = json.dumps(covers, ensure_ascii=False)
                # Exact replay never rewrites this field or re-promotes an earlier upload.
                if covers != _parse_covers(item.covers):
                    item.covers = updated
                    item.last_modified = datetime.now().date()
                receipt = CoverReceipt(request_id=request_id, item_id=item_id, asset_id=UUID(asset.id),
                    path=asset.path, content_url=self._url(item_id, asset.id), mime_type=asset.mime_type,
                    sha256=asset.sha256, size_bytes=asset.size_bytes, width=asset.width, height=asset.height)
                db.add(CoverOperationModel(request_id=str(request_id), principal=principal, fingerprint=fingerprint,
                    item_id=item_id, original_item_id=item_id, original_media_type=item.media_type or "book",
                    asset_id=asset.id, tombstoned=False, receipt_json=receipt.model_dump_json(),
                    created_at=datetime.now(timezone.utc).isoformat()))
                db.commit()
                return receipt
        except Exception as error:
            if created_path is not None:
                # A failed acknowledgement must never remove a file whose commit succeeded.
                try:
                    with self.repo.SessionLocal() as check:
                        committed = check.get(CoverAssetModel, asset_id) is not None
                    if not committed:
                        self._path(created_path).unlink(missing_ok=True)
                except Exception:
                    pass
            if isinstance(error, CoverError):
                raise
            raise CoverError(500, "cover_save_failed", "Cover was not acknowledged; reconcile the request receipt before retrying") from None

    def list(self, item_id: int, allowed_types: set[str] | None = None) -> CoverList:
        with self.repo.SessionLocal() as db:
            item = self._item(db, item_id, allowed_types)
            entries = _parse_covers(item.covers)
            paths = _paths(entries)
            assets = self._checked_assets(db, item_id, paths)
            covers = []
            for position, path in enumerate(paths):
                asset = assets.get(path)
                cover_id = asset.id if asset is not None else self._legacy_id(path)
                metadata = ({field: getattr(asset, field) for field in (
                    "mime_type", "sha256", "size_bytes", "width", "height", "source_reference")}
                    if asset is not None else {})
                covers.append(CoverInfo(id=cover_id, path=path, content_url=self._url(item_id, cover_id),
                    managed=asset is not None, is_primary=position == 0, **metadata))
            result = CoverList(item_id=item_id, revision=self._revision(item),
                               item_instance=item.item_instance, covers=covers)
            return result

    def content(self, item_id: int, cover_id: str, allowed_types: set[str] | None = None) -> tuple[bytes, str]:
        with self.repo.SessionLocal() as db:
            item = self._item(db, item_id, allowed_types)
            entries = _parse_covers(item.covers)
            paths = _paths(entries)
            asset = db.get(CoverAssetModel, cover_id)
            if asset is not None:
                if asset.original_item_id != item_id:
                    raise CoverError(404, "cover_not_found", "Cover is not linked to this item")
                if asset.item_id != item_id or asset.detached or asset.path not in paths:
                    raise CoverError(410, "cover_detached", "Cover was deleted or detached")
                path = asset.path
            else:
                path = next((path for path in paths if self._legacy_id(path) == cover_id), None)
                if path is None:
                    raise CoverError(404, "cover_not_found", "Cover is not linked to this item")
                # Managed paths never become legacy assets by changing identifiers
                # or copying their path into another item's JSON.
                if self._reserved_path(path) or db.query(CoverAssetModel).filter_by(path=path).first() is not None:
                    raise CoverError(404, "cover_not_found", "Use the managed cover identity linked to this item")
            result = self._read(path, asset)
            return result

    def receipt(self, item_id: int, request_id: UUID, principal: str,
                allowed_types: set[str] | None = None) -> CoverReceipt:
        with self.repo.SessionLocal() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            result = self._operation(db, item_id, request_id, principal, allowed_types)
            if result is None:
                self._item(db, item_id, allowed_types)
                raise CoverError(404, "cover_request_not_found", "Cover upload request not found")
            return result
