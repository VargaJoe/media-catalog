"""Atomic, source-preserving metadata proposals with optimistic concurrency."""
import hashlib
import json
import uuid
from datetime import date, datetime, timezone

from fastapi import HTTPException
from sqlalchemy import text

from domain.enrichment import CONTRIBUTOR_FIELDS, ENRICHMENT_FIELDS, EnrichmentRequest
from domain.models import MediaItemUpdate
from infrastructure.models import EnrichmentProposalModel, ItemMetadataModel, ItemPersonModel, MediaItemModel, PersonModel


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str, allow_nan=False)


def now():
    return datetime.now(timezone.utc).isoformat()


class EnrichmentRepository:
    def __init__(self, repo):
        self.repo = repo

    def _item(self, db, item_id):
        item = db.get(MediaItemModel, item_id)
        if item is None:
            raise HTTPException(404, "Item not found")
        return item

    def _proposal(self, db, proposal_id):
        proposal = db.get(EnrichmentProposalModel, proposal_id)
        if proposal is None:
            raise HTTPException(404, "Proposal not found")
        return proposal

    def _people(self, db, item_id, role):
        rows = db.query(ItemPersonModel).filter_by(item_id=item_id, role_type=role).all()
        return sorted([{"person_id": row.person_id, "character_name": row.character_name,
                        "name": db.get(PersonModel, row.person_id).name if db.get(PersonModel, row.person_id) else None}
                       for row in rows], key=lambda row: row["person_id"])

    def _authors(self, db, item_id):
        return self._people(db, item_id, "author")

    def _snapshot(self, db, item):
        values = {column.name: getattr(item, column.name) for column in item.__table__.columns}
        values["_authors"] = self._authors(db, item.id)
        for field, role in CONTRIBUTOR_FIELDS.items():
            if field == "authors":
                continue
            links = self._people(db, item.id, role)
            values["_" + field] = links
            values[field] = "; ".join(row["name"] for row in links if row["name"]) or None
        values["_metadata"] = sorted(
            [{"meta_key": row.meta_key, "meta_value": row.meta_value}
             for row in db.query(ItemMetadataModel).filter_by(item_id=item.id).all()],
            key=lambda row: (row["meta_key"], row["meta_value"] or ""))
        return json.loads(encode(values))

    def _revision(self, snapshot, proposal=None):
        return hashlib.sha256(encode({"item": snapshot, "proposal":
            {"id": proposal.id, "state": proposal.state, "payload": proposal.payload}
            if proposal else None}).encode()).hexdigest()

    def _validated(self, item, request):
        if item.media_type != "book":
            raise HTTPException(422, "Metadata enrichment currently supports books. General catalog API supports all media types.")
        invalid = set(request.changes) - ENRICHMENT_FIELDS
        if invalid:
            raise HTTPException(422, f"Fields are not eligible for enrichment: {', '.join(sorted(invalid))}")
        values = {}
        for name, candidate in request.changes.items():
            if candidate.value is None or isinstance(candidate.value, (dict, list, bool)):
                raise HTTPException(422, f"{name}: provide a non-empty scalar value")
            if isinstance(candidate.value, str) and (not candidate.value.strip() or len(candidate.value) > 20000):
                raise HTTPException(422, f"{name}: empty or oversized value")
            if candidate.kind == "source" and not any(entry.url for entry in candidate.evidence):
                raise HTTPException(422, f"{name}: source-derived values require a source URL")
            values[name] = candidate.value
            if name in CONTRIBUTOR_FIELDS:
                if not isinstance(candidate.value, str):
                    raise HTTPException(422, f"{name}: provide names separated by semicolons")
                names = [part.strip() for part in candidate.value.split(";") if part.strip()]
                if not names or len(names) > 50 or any(len(part) > 200 for part in names):
                    raise HTTPException(422, f"{name}: provide at most 50 names, each at most 200 characters")
                values[name] = "; ".join(dict.fromkeys(names))
        try:
            normalized = MediaItemUpdate.model_validate({key: value for key, value in values.items()
                if key not in CONTRIBUTOR_FIELDS or key == "authors"}).model_dump(mode="json", exclude_unset=True)
            normalized.update({key: value for key, value in values.items()
                               if key in CONTRIBUTOR_FIELDS and key != "authors"})
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        if normalized.get("pages", 1) <= 0 or normalized.get("publication_year", 1) <= 0:
            raise HTTPException(422, "Pages and publication year must be positive")
        payload = request.model_dump(mode="json")
        for name, value in normalized.items():
            payload["changes"][name]["value"] = value
        return payload

    def _view(self, db, item, payload, proposal=None):
        snapshot = self._snapshot(db, item)
        rows = []
        for field, candidate in payload["changes"].items():
            current = snapshot.get(field)
            proposed = candidate["value"]
            variants = self._variants(snapshot, field)
            rows.append({"field": field, "current": current, "proposed": proposed,
                         "current_variants": variants,
                         "conflict": any(row["value"] not in (None, "") and row["value"] != proposed for row in variants),
                         "changed": any(row["value"] != proposed for row in variants),
                         "kind": candidate["kind"], "evidence": candidate["evidence"]})
        after = json.loads(proposal.after_values) if proposal and proposal.after_values else {}
        return {"id": proposal.id if proposal else None, "item_id": item.id, "title": item.title,
                "state": proposal.state if proposal else "preview", "source": payload["source"],
                "edition_note": payload["edition_note"], "rows": rows,
                "source_details": payload.get("source_details"),
                "revision": self._revision(snapshot, proposal),
                "created_at": proposal.created_at if proposal else None,
                "updated_at": proposal.updated_at if proposal else None,
                "before": json.loads(proposal.before_values) if proposal and proposal.before_values else None,
                "after": after or None,
                "can_undo": bool(proposal and proposal.state == "applied" and
                                 all(snapshot.get(key) == value for key, value in after.items()))}

    def _variants(self, snapshot, field):
        if field in CONTRIBUTOR_FIELDS and field != "authors":
            return [{"location": "linked " + field.replace("_", " "), "value": snapshot.get(field)}]
        variants = [{"location": "item", "value": snapshot.get(field)}]
        for row in snapshot["_metadata"]:
            if row["meta_key"] == field:
                value = row["meta_value"]
                try:
                    value = MediaItemUpdate.model_validate({field: value}).model_dump(mode="json", exclude_unset=True)[field]
                except ValueError:
                    pass
                variants.append({"location": "type metadata", "value": value})
        if field == "authors" and snapshot["_authors"]:
            variants.append({"location": "linked authors", "value": "; ".join(
                row["name"] or f'Missing person #{row["person_id"]}' for row in snapshot["_authors"])})
        return variants

    def preview(self, item_id, request):
        with self.repo.SessionLocal() as db:
            item = self._item(db, item_id)
            return self._view(db, item, self._validated(item, request))

    def create(self, item_id, request):
        with self.repo.SessionLocal() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            item = self._item(db, item_id)
            payload = self._validated(item, request)
            timestamp = now()
            proposal = EnrichmentProposalModel(id=str(uuid.uuid4()), item_id=item_id,
                state="pending", created_at=timestamp, updated_at=timestamp, payload=encode(payload))
            db.add(proposal)
            db.flush()
            result = self._view(db, item, payload, proposal)
            db.commit()
            return result

    def get(self, proposal_id):
        with self.repo.SessionLocal() as db:
            proposal = self._proposal(db, proposal_id)
            return self._view(db, self._item(db, proposal.item_id), json.loads(proposal.payload), proposal)

    def history(self, item_id, offset=0, limit=50):
        with self.repo.SessionLocal() as db:
            self._item(db, item_id)
            rows = db.query(EnrichmentProposalModel).filter_by(item_id=item_id).order_by(
                EnrichmentProposalModel.created_at.desc(), EnrichmentProposalModel.id).offset(offset).limit(limit).all()
            return [{"id": row.id, "state": row.state, "created_at": row.created_at,
                     "updated_at": row.updated_at, "source": json.loads(row.payload)["source"]} for row in rows]

    def _restore_people(self, db, item_id, role, links):
        db.query(ItemPersonModel).filter_by(item_id=item_id, role_type=role).delete()
        for link in links:
            person = db.get(PersonModel, link["person_id"])
            if person is None or ("name" in link and person.name != link["name"]):
                raise HTTPException(409, "An original contributor was deleted or renamed; cannot safely undo")
            db.add(ItemPersonModel(item_id=item_id, role_type=role, person_id=link["person_id"],
                                   character_name=link["character_name"]))
        db.flush()

    def _restore_authors(self, db, item_id, links):
        self._restore_people(db, item_id, "author", links)

    def _set_authors(self, db, item_id, value):
        self._set_people(db, item_id, "author", value)

    def _set_people(self, db, item_id, role, value):
        # Semicolon is the explicit separator; commas may be part of a person's name.
        names = list(dict.fromkeys(name.strip() for name in value.split(";") if name.strip()))
        links = []
        for name in names:
            person = db.query(PersonModel).filter(PersonModel.name == name).first()
            if person is None:
                person = PersonModel(name=name)
                db.add(person)
                db.flush()
            links.append({"person_id": person.id, "character_name": None})
        self._restore_people(db, item_id, role, links)

    def apply(self, proposal_id, request):
        with self.repo.SessionLocal() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            proposal = self._proposal(db, proposal_id)
            item = self._item(db, proposal.item_id)
            snapshot = self._snapshot(db, item)
            if proposal.state != "pending" or request.revision != self._revision(snapshot, proposal):
                raise HTTPException(409, "Item or proposal changed. Reload the preview and choose again.")
            payload = self._validated(item, EnrichmentRequest.model_validate_json(proposal.payload))
            if set(request.choices) != set(payload["changes"]):
                raise HTTPException(422, "Choose current or proposed explicitly for every field")
            updates = {field: candidate["value"] for field, candidate in payload["changes"].items()
                       if request.choices[field] == "proposed" and any(
                           row["value"] != candidate["value"] for row in self._variants(snapshot, field))}
            before = {field: snapshot[field] for field in updates}
            typed = MediaItemUpdate.model_validate({key: value for key, value in updates.items()
                if key not in CONTRIBUTOR_FIELDS or key == "authors"}).model_dump(exclude_unset=True)
            for field, value in typed.items():
                setattr(item, field, value)
            if "authors" in updates:
                before["_authors"] = snapshot["_authors"]
                self._set_authors(db, item.id, updates["authors"])
            for field, role in CONTRIBUTOR_FIELDS.items():
                if field != "authors" and field in updates:
                    before["_" + field] = snapshot["_" + field]
                    self._set_people(db, item.id, role, updates[field])
            # Legacy imports can store book fields in both the core item and metadata.
            # Keep existing duplicate values consistent in the same transaction.
            duplicates = db.query(ItemMetadataModel).filter_by(item_id=item.id).filter(
                ItemMetadataModel.meta_key.in_(list(typed))).all()
            if duplicates:
                before["_metadata"] = snapshot["_metadata"]
                for row in duplicates:
                    row.meta_value = str(updates[row.meta_key])
            if updates:
                item.last_modified = date.today()
            db.flush()
            after_snapshot = self._snapshot(db, item)
            proposal.before_values = encode(before)
            proposal.after_values = encode({field: after_snapshot[field] for field in before})
            proposal.state = "applied" if updates else "rejected"
            proposal.updated_at = now()
            result = self._view(db, item, payload, proposal)
            db.commit()
            return result

    def undo(self, proposal_id, request):
        with self.repo.SessionLocal() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            proposal = self._proposal(db, proposal_id)
            item = self._item(db, proposal.item_id)
            snapshot = self._snapshot(db, item)
            after = json.loads(proposal.after_values) if proposal.after_values else {}
            if (proposal.state != "applied" or request.revision != self._revision(snapshot, proposal)
                    or any(snapshot.get(field) != value for field, value in after.items())):
                raise HTTPException(409, "Cannot undo: the item or proposal changed. Reload the preview.")
            before = json.loads(proposal.before_values)
            links = before.pop("_authors", None)
            metadata = before.pop("_metadata", None)
            role_links = {field: before.pop("_" + field) for field in CONTRIBUTOR_FIELDS
                          if field != "authors" and "_" + field in before}
            typed = MediaItemUpdate.model_validate({key: value for key, value in before.items()
                if key not in CONTRIBUTOR_FIELDS or key == "authors"}).model_dump(exclude_unset=True)
            for field, value in typed.items():
                setattr(item, field, value)
            if links is not None:
                self._restore_authors(db, item.id, links)
            for field, original in role_links.items():
                self._restore_people(db, item.id, CONTRIBUTOR_FIELDS[field], original)
            if metadata is not None:
                db.query(ItemMetadataModel).filter_by(item_id=item.id).delete()
                db.add_all([ItemMetadataModel(item_id=item.id, **row) for row in metadata])
            item.last_modified = date.today()
            proposal.state = "undone"
            proposal.updated_at = now()
            db.flush()
            result = self._view(db, item, json.loads(proposal.payload), proposal)
            db.commit()
            return result
