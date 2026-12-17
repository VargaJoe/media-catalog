"""New-book-only photo saves with atomic relationships and durable receipts."""
import hashlib
import json
import os
import re
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import text

from domain.models import BookTypeMetadata
from infrastructure.cover_comparison import clean_cover, decode_image
from infrastructure.models import ItemMetadataModel, ItemPersonModel, MediaItemModel, PersonModel, PhotoSaveReceiptModel
from infrastructure.public_cover import CoverUnavailable, fetch_public_cover


def failure(status, code, message, **extra):
    return HTTPException(status, {"code": code, "message": message, **extra})


def normalize_text(value):
    return " ".join("".join(c if c.isalnum() else " " for c in unicodedata.normalize("NFKC", value or "").casefold()).split())


def normalize_isbn(value):
    raw = re.sub(r"[\s\-]", "", value or "").upper()
    if re.fullmatch(r"[0-9]{9}[0-9X]", raw):
        digits = [int(c) if c != "X" else 10 for c in raw]
        if sum((10 - i) * digit for i, digit in enumerate(digits)) % 11:
            return None
        raw = "978" + raw[:9]
        raw += str((-sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(raw))) % 10)
    if not re.fullmatch(r"97[89][0-9]{10}", raw):
        return None
    if sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(raw)) % 10:
        return None
    return raw


def _summary(model):
    return {"id": model.id, "title": model.title, "authors": model.authors, "isbn": model.isbn,
            "publisher": model.publisher, "publication_year": model.publication_year}


def duplicate_matches(db, isbn=None, title=None, author=None):
    wanted_isbn, wanted_title, wanted_author = normalize_isbn(isbn), normalize_text(title), normalize_text(author)
    if not wanted_isbn and not (wanted_title and wanted_author):
        return []
    matches = []
    for model in db.query(MediaItemModel).filter(MediaItemModel.media_type == "book").yield_per(200):
        matched = wanted_isbn and normalize_isbn(model.isbn) == wanted_isbn
        if not matched and wanted_title and wanted_author and normalize_text(model.title) == wanted_title:
            names = [model.authors or "", *re.split(r"[;,|]", model.authors or "")]
            names += [row[0] for row in db.query(PersonModel.name).join(ItemPersonModel, PersonModel.id == ItemPersonModel.person_id)
                      .filter(ItemPersonModel.item_id == model.id, ItemPersonModel.role_type == "author")]
            matched = wanted_author in {normalize_text(name) for name in names}
        if matched:
            matches.append(_summary(model))
            if len(matches) == 20:
                break
    return matches


def receipt_uuid(value):
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise failure(422, "invalid_idempotency_key", "Idempotency-Key must be a UUID") from None


class BookPhotoRepository:
    def __init__(self, repo, media_dir):
        self.repo, self.media_dir = repo, Path(media_dir)

    def duplicates(self, isbn=None, title=None, author=None):
        with self.repo.SessionLocal() as db:
            return duplicate_matches(db, isbn, title, author)

    def _receipt(self, db, key, fingerprint=None, replayed=False):
        receipt = db.get(PhotoSaveReceiptModel, key)
        if receipt is None:
            return None
        if fingerprint is not None and receipt.fingerprint != fingerprint:
            raise failure(409, "idempotency_conflict", "This save key belongs to a different reviewed payload or image")
        item = db.get(MediaItemModel, receipt.item_id) if receipt.item_id is not None else None
        if item is None or item.photo_save_token != key:
            raise failure(409 if fingerprint is not None else 410, "item_deleted", "The item from this save was deleted; use a new save key for a new copy")
        return {"item_id": item.id, "item": json.loads(receipt.item_snapshot), "provenance": json.loads(receipt.provenance), "replayed": replayed}

    def get_receipt(self, key):
        with self.repo.SessionLocal() as db:
            result = self._receipt(db, receipt_uuid(key))
            if result is None:
                raise failure(404, "save_not_found", "Photo save receipt not found")
            return result

    def _write_cover(self, key, data):
        self.media_dir.mkdir(parents=True, exist_ok=True)
        directory = self.media_dir / "covers"
        if directory.is_symlink():
            raise OSError("Cover directory must be inside media storage")
        directory.mkdir(exist_ok=True)
        # Each attempt owns a new file. A process crash before DB commit may
        # leave an orphan, but the same idempotency key can still be reconciled
        # and retried without overwriting/deleting an unreferenced shared file.
        path = directory / f"photo-{key}-{uuid4().hex}.jpg"
        # Exclusive creation never overwrites a previous file. A partial write is
        # removed here; the caller removes a complete file if the DB rolls back.
        created = False
        try:
            with path.open("xb") as handle:
                created = True
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            return path
        except Exception:
            if created:
                path.unlink(missing_ok=True)
            raise

    def save(self, payload, key, photo=None):
        key = receipt_uuid(key)
        canonical = json.dumps(payload.model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        image_digest = hashlib.sha256(photo or b"").hexdigest()
        fingerprint = hashlib.sha256((canonical + "\n" + image_digest).encode("utf-8")).hexdigest()
        # Check before downloading a selected cover: a lost response can be
        # reconciled without contacting the provider or rewriting the photo.
        with self.repo.SessionLocal() as db:
            existing = self._receipt(db, key, fingerprint, replayed=True)
            if existing is not None:
                return existing
        if payload.cover_choice == "photo" and photo is None:
            raise failure(422, "photo_required", "Choose a photo before saving it as the cover")
        if photo is not None:
            decode_image(photo)  # Validate but never retain recognition-only images.
        cover = None
        if payload.cover_choice == "photo":
            cover = clean_cover(photo)
        elif payload.cover_choice == "source":
            try:
                cover = clean_cover(fetch_public_cover(payload.cover_url))
            except CoverUnavailable:
                raise failure(422, "source_cover_unavailable", "Selected source cover is unavailable; choose another cover or none") from None
        created_path = None
        try:
            with self.repo.SessionLocal() as db:
                # SQLite's write reservation serializes the duplicate check and
                # receipt creation even across requests/repository instances.
                db.execute(text("BEGIN IMMEDIATE"))
                existing = self._receipt(db, key, fingerprint, replayed=True)
                if existing is not None:
                    return existing
                authors = [person.name for person in payload.contributors]
                lookup_authors = list(dict.fromkeys([*authors, payload.item.authors or "",
                    *re.split(r"[;,|]", payload.item.authors or "")]))
                matches = []
                for author in lookup_authors:
                    for match in duplicate_matches(db, payload.item.isbn, payload.item.title, author):
                        if match not in matches:
                            matches.append(match)
                if matches and not payload.allow_duplicate:
                    raise failure(409, "duplicates", "A matching book is already in the catalog; open it or explicitly save a separate copy", matches=matches[:20])
                model = self.repo._domain_to_model(payload.item)
                model.photo_save_token = key
                if not model.authors and authors:
                    model.authors = "; ".join(authors)
                if cover is not None:
                    created_path = self._write_cover(key, cover)
                    model.covers = json.dumps([f"covers/{created_path.name}"])
                db.add(model)
                db.flush()
                seen = set()
                for contributor in payload.contributors:
                    normalized = normalize_text(contributor.name)
                    if normalized in seen:
                        continue
                    seen.add(normalized)
                    person = next((p for p in db.query(PersonModel).yield_per(200) if normalize_text(p.name) == normalized), None)
                    if person is None:
                        person = PersonModel(name=contributor.name)
                        db.add(person)
                        db.flush()
                    db.add(ItemPersonModel(item_id=model.id, person_id=person.id, role_type="author"))
                for field in BookTypeMetadata.model_fields:
                    value = getattr(model, field, None)
                    if value is not None:
                        db.add(ItemMetadataModel(item_id=model.id, meta_key=field, meta_value=str(value)))
                db.add(ItemMetadataModel(item_id=model.id, meta_key="photo_save_receipt", meta_value=key))
                item = self.repo._model_to_domain(model).model_dump(mode="json")
                provenance = payload.provenance.model_dump(mode="json")
                db.add(PhotoSaveReceiptModel(id=key, fingerprint=fingerprint, item_id=model.id,
                    item_snapshot=json.dumps(item, ensure_ascii=False), provenance=json.dumps(provenance, ensure_ascii=False),
                    created_at=datetime.now(timezone.utc).isoformat()))
                db.commit()
                return {"item_id": item["id"], "item": item, "provenance": provenance, "replayed": False}
        except HTTPException:
            if created_path is not None:
                created_path.unlink(missing_ok=True)
            raise
        except Exception:
            if created_path is not None:
                created_path.unlink(missing_ok=True)
            raise failure(500, "photo_save_failed", "The book was not saved; check storage and retry with the same save key") from None
