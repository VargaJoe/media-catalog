"""Transactional, opt-in game identities, relationships and ownership records."""

import hashlib
import json
import uuid

from sqlalchemy import text

from domain.game_library import (
    GameConflict, GameDetails, GameGone, GameOwnership, SourceIdentity,
)
from infrastructure.models import (
    GameOwnershipModel, GameProfileModel, GameSourceIdentityModel, MediaItemModel,
)


class GameLibraryMixin:
    """Use the repository's mapper and session factory without changing legacy data."""

    @staticmethod
    def _game_fingerprint(value):
        canonical = json.dumps(value.model_dump(mode="json"), ensure_ascii=False,
                               sort_keys=True, separators=(",", ":"), allow_nan=False)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    @staticmethod
    def _game_item(db, item_id, allowed_media_types=None):
        item = db.get(MediaItemModel, item_id)
        if item is None:
            raise KeyError(item_id)
        if allowed_media_types is not None and item.media_type not in allowed_media_types:
            raise PermissionError("Media type is outside the client permissions")
        if item.media_type != "game":
            raise GameConflict("This operation requires a game item")
        return item

    @staticmethod
    def _game_identity(db, identity):
        return db.get(GameSourceIdentityModel, (identity.namespace, identity.key))

    @staticmethod
    def _game_identities(db, item_id):
        return [SourceIdentity(namespace=row.namespace, key=row.source_key) for row in
                db.query(GameSourceIdentityModel).filter_by(item_id=item_id).order_by(
                    GameSourceIdentityModel.namespace, GameSourceIdentityModel.source_key)]

    @staticmethod
    def _game_details(db, item_id):
        row = db.get(GameProfileModel, item_id)
        return GameDetails(is_dlc=row.is_dlc, base_game_id=row.base_game_id) if row else GameDetails()

    def _set_game_details(self, db, item_id, details, allowed_media_types=None):
        if details.base_game_id is not None:
            if not details.is_dlc:
                raise GameConflict("A base game can only be linked to DLC")
            if details.base_game_id == item_id:
                raise GameConflict("A game cannot be its own base game")
            self._game_item(db, details.base_game_id, allowed_media_types)
            if self._game_details(db, details.base_game_id).is_dlc:
                raise GameConflict("The base game must not be DLC")
        if details.is_dlc and db.query(GameProfileModel).filter_by(base_game_id=item_id).first():
            raise GameConflict("A game with linked DLC cannot become DLC")
        profile = db.get(GameProfileModel, item_id)
        if profile is None:
            profile = GameProfileModel(item_id=item_id)
            db.add(profile)
        profile.is_dlc = details.is_dlc
        profile.base_game_id = details.base_game_id
        db.flush()
        return self._game_details(db, item_id)

    @staticmethod
    def _game_ownership(row):
        return GameOwnership(
            key=row.ownership_key, store=row.store, platform=row.platform,
            external_id=row.external_id, url=row.url, acquired_on=row.acquired_on,
            price=row.price, acquisition_status=row.acquisition_status,
            source_reference=row.source_reference,
            source_payload=json.loads(row.source_payload_json),
        )

    @staticmethod
    def _game_ownership_row(db, item_id, key):
        return db.query(GameOwnershipModel).filter_by(item_id=item_id, ownership_key=key).first()

    def _create_game_ownership(self, db, item_id, ownership):
        fingerprint = self._game_fingerprint(ownership)
        row = self._game_ownership_row(db, item_id, ownership.key)
        if row is not None:
            if row.deleted:
                raise GameGone("This ownership key was deleted")
            if row.create_fingerprint != fingerprint:
                raise GameConflict("This ownership key has a different initial create payload")
            return self._game_ownership(row)
        values = ownership.model_dump(exclude={"key", "source_payload"})
        row = GameOwnershipModel(
            id=str(uuid.uuid4()), item_id=item_id, ownership_key=ownership.key,
            create_fingerprint=fingerprint,
            source_payload_json=json.dumps(ownership.source_payload, ensure_ascii=False,
                                           sort_keys=True, separators=(",", ":"), allow_nan=False),
            **values,
        )
        db.add(row)
        db.flush()
        return self._game_ownership(row)

    def create_identified_game(self, item_data, *, allowed_media_types=None):
        """Create all requested game state atomically or replay its original receipt."""
        if allowed_media_types is not None:
            from infrastructure.cover_repository import require_scoped_cover_paths
            require_scoped_cover_paths(item_data.covers)
        fingerprint = self._game_fingerprint(item_data)
        identity = item_data.source_identity
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            if identity is not None:
                previous = self._game_identity(db, identity)
                if previous is not None:
                    if previous.item_id is None:
                        raise GameGone("This source identity was deleted")
                    item = self._game_item(db, previous.item_id, allowed_media_types)
                    if previous.create_fingerprint != fingerprint:
                        raise GameConflict("This source identity has a different initial create payload")
                    return self._model_to_domain(item)
            if allowed_media_types is not None and item_data.media_type not in allowed_media_types:
                raise PermissionError("Media type is outside the client permissions")
            if item_data.media_type != "game":
                raise GameConflict("Structured game data requires a game item")
            item = self._domain_to_model(item_data)
            db.add(item)
            db.flush()
            self._set_game_details(db, item.id, item_data.game or GameDetails(), allowed_media_types)
            for ownership in item_data.ownerships:
                self._create_game_ownership(db, item.id, ownership)
            if identity is not None:
                db.add(GameSourceIdentityModel(
                    namespace=identity.namespace, source_key=identity.key,
                    item_id=item.id, create_fingerprint=fingerprint,
                ))
            db.flush()
            return self._model_to_domain(item)

    def lookup_source_identity(self, identity, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            row = self._game_identity(db, identity)
            if row is None:
                return None
            if row.item_id is None:
                raise GameGone("This source identity was deleted")
            return self._model_to_domain(self._game_item(db, row.item_id, allowed_media_types))

    def get_source_identities(self, item_id, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            return self._game_identities(db, item_id)

    def attach_source_identity(self, item_id, identity, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            row = self._game_identity(db, identity)
            if row is not None and row.item_id != item_id:
                raise GameConflict("This source identity is already reserved")
            if row is None:
                db.add(GameSourceIdentityModel(
                    namespace=identity.namespace, source_key=identity.key, item_id=item_id,
                ))
                db.flush()
            return self._game_identities(db, item_id)

    def get_game_details(self, item_id, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            return self._game_details(db, item_id)

    def set_game_details(self, item_id, details, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            return self._set_game_details(db, item_id, details, allowed_media_types)

    def game_library_summary(self, *, allowed_media_types=None):
        """Read card/filter data in one snapshot without materializing private fields."""
        if allowed_media_types is not None and "game" not in allowed_media_types:
            raise PermissionError("Media type is outside the client permissions")
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            games = db.query(
                MediaItemModel.id, MediaItemModel.title,
                GameProfileModel.is_dlc, GameProfileModel.base_game_id,
            ).outerjoin(GameProfileModel, GameProfileModel.item_id == MediaItemModel.id).filter(
                MediaItemModel.media_type == "game").order_by(MediaItemModel.id).all()
            titles = {row.id: row.title for row in games}
            items = {
                row.id: {"item_id": row.id, "is_dlc": bool(row.is_dlc),
                         "base_game_id": row.base_game_id,
                         "base_game_title": titles.get(row.base_game_id), "ownerships": []}
                for row in games
            }
            ownerships = db.query(
                GameOwnershipModel.item_id, GameOwnershipModel.ownership_key,
                GameOwnershipModel.store, GameOwnershipModel.platform,
            ).join(MediaItemModel, MediaItemModel.id == GameOwnershipModel.item_id).filter(
                MediaItemModel.media_type == "game", GameOwnershipModel.deleted.is_(False),
                GameOwnershipModel.item_id.isnot(None),
            ).order_by(GameOwnershipModel.item_id, GameOwnershipModel.ownership_key)
            for row in ownerships:
                items[row.item_id]["ownerships"].append({
                    "key": row.ownership_key, "store": row.store, "platform": row.platform,
                })
            return {"items": list(items.values())}

    def list_game_ownerships(self, item_id, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            return [self._game_ownership(row) for row in db.query(GameOwnershipModel).filter_by(
                item_id=item_id, deleted=False).order_by(GameOwnershipModel.ownership_key)]

    def create_game_ownership(self, item_id, ownership, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            return self._create_game_ownership(db, item_id, ownership)

    def update_game_ownership(self, item_id, key, changes, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            row = self._game_ownership_row(db, item_id, key)
            if row is None or row.deleted:
                raise KeyError(key)
            for field, value in changes.model_dump(exclude_unset=True).items():
                if field == "source_payload":
                    row.source_payload_json = json.dumps(value or {}, ensure_ascii=False,
                                                         sort_keys=True, separators=(",", ":"), allow_nan=False)
                else:
                    setattr(row, field, value)
            db.flush()
            return self._game_ownership(row)

    def delete_game_ownership(self, item_id, key, *, allowed_media_types=None):
        with self._get_db() as db, db.begin():
            db.execute(text("BEGIN IMMEDIATE"))
            self._game_item(db, item_id, allowed_media_types)
            row = self._game_ownership_row(db, item_id, key)
            if row is None or row.deleted:
                return False
            row.deleted = True
            return True

    @staticmethod
    def _check_game_type_change(db, item, media_type):
        """Protect both owner and agent edit paths from orphaning structured state."""
        if item.media_type != "game" or media_type == "game":
            return
        if (db.get(GameProfileModel, item.id) is not None
                or db.query(GameSourceIdentityModel).filter_by(item_id=item.id).first() is not None
                or db.query(GameOwnershipModel).filter_by(item_id=item.id).first() is not None
                or db.query(GameProfileModel).filter_by(base_game_id=item.id).first() is not None):
            raise GameConflict("A game with structured state cannot change media type")

    @staticmethod
    def _prepare_game_delete(db, item_id):
        """Keep source receipts detached from integer IDs that SQLite may reuse."""
        if db.query(GameProfileModel).filter_by(base_game_id=item_id).first() is not None:
            raise GameConflict("A base game with linked DLC cannot be deleted")
        db.query(GameSourceIdentityModel).filter_by(item_id=item_id).update({"item_id": None})
        db.query(GameOwnershipModel).filter_by(item_id=item_id).update({"item_id": None, "deleted": True})
        db.query(GameProfileModel).filter_by(item_id=item_id).delete()
