import os
from datetime import date
from typing import Any, Collection, List, Optional, Dict
import json
import re
import uuid
from sqlalchemy import bindparam, create_engine, event, or_, text
from sqlalchemy.orm import sessionmaker, Session

from domain.models import CoverListConflict, MediaItem, MediaItemCreate, MediaItemUpdate, TYPE_METADATA_MODELS
from domain.clz_identity import ImportVolumeGroupConflict, import_volume_item_ids
from repositories.item_repository import ItemRepository
from infrastructure.models import (Base, MediaItemModel, ItemMetadataModel, ItemPersonModel,
                                   EnrichmentProposalModel, PhotoSaveReceiptModel,
                                   ItemImportOriginModel, ItemImportSnapshotModel, ItemImportVolumeMemberModel,
                                   CoverAssetModel, CoverOperationModel)
from infrastructure.game_library import GameLibraryMixin


class SQLiteItemRepository(GameLibraryMixin, ItemRepository):
    """SQLite implementation of BookRepository."""

    def __init__(self, db_path: str = "library.db"):
        """Initialize repository with database path."""
        self.db_path = db_path
        self.engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
        @event.listens_for(self.engine, "connect")
        def enable_foreign_keys(connection, _record):
            connection.execute("PRAGMA foreign_keys=ON")
        self._migrate_legacy_table_names()
        Base.metadata.create_all(self.engine)
        self.SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=self.engine)
        # Enable foreign key enforcement
        with self.engine.connect() as conn:
            conn.execute(text("PRAGMA foreign_keys=ON"))
            conn.commit()
        self._migrate_schema()
        self._install_item_instances()
        from infrastructure.tracking_schema import install_tracking
        from infrastructure.shelf import install_shelf
        install_tracking(self.engine)
        install_shelf(self.engine)

    def _migrate_legacy_table_names(self):
        """Upgrade book-centric table names before ORM table creation.

        Running this first is important: ``create_all`` would otherwise create
        empty item-centric tables next to the populated legacy tables, making
        the existing collection appear empty.  The migration also repairs that
        partially-upgraded state when the newly-created tables are still empty.
        """
        with self.engine.begin() as conn:
            def table_exists(table_name: str) -> bool:
                return conn.execute(
                    text(
                        "SELECT 1 FROM sqlite_master "
                        "WHERE type = 'table' AND name = :table_name"
                    ),
                    {"table_name": table_name},
                ).first() is not None

            def row_count(table_name: str) -> int:
                return int(conn.execute(text(f'SELECT COUNT(*) FROM "{table_name}"')).scalar_one())

            def column_names(table_name: str) -> set[str]:
                return {
                    row[1]
                    for row in conn.execute(text(f'PRAGMA table_info("{table_name}")')).fetchall()
                }

            has_legacy_items = table_exists("books")
            has_current_items = table_exists("media_items")

            if has_legacy_items and row_count("books") > 0:
                if has_current_items:
                    current_count = row_count("media_items")
                    if current_count > 0:
                        raise RuntimeError(
                            "Cannot automatically migrate legacy books: both books and "
                            "media_items contain data. Preserve both tables and resolve "
                            "the conflicting collections explicitly."
                        )
                    if table_exists("item_people") and row_count("item_people") > 0:
                        raise RuntimeError(
                            "Cannot replace empty media_items while item_people contains data."
                        )
                    if table_exists("item_people"):
                        conn.execute(text("DROP TABLE item_people"))
                    conn.execute(text("DROP TABLE media_items"))

                conn.execute(text("ALTER TABLE books RENAME TO media_items"))

            has_legacy_people = table_exists("book_people")
            has_current_people = table_exists("item_people")
            if has_legacy_people and row_count("book_people") > 0:
                if has_current_people:
                    if row_count("item_people") > 0:
                        raise RuntimeError(
                            "Cannot automatically migrate legacy relationships: both "
                            "book_people and item_people contain data."
                        )
                    conn.execute(text("DROP TABLE item_people"))
                conn.execute(text("ALTER TABLE book_people RENAME TO item_people"))

            if table_exists("item_people"):
                columns = column_names("item_people")
                if "book_id" in columns and "item_id" not in columns:
                    conn.execute(text("ALTER TABLE item_people RENAME COLUMN book_id TO item_id"))

            if table_exists("item_metadata"):
                columns = column_names("item_metadata")
                if "book_id" in columns and "item_id" not in columns:
                    conn.execute(text("ALTER TABLE item_metadata RENAME COLUMN book_id TO item_id"))

    def _migrate_schema(self):
        """Apply any missing column additions to existing databases (additive-only migration)."""
        new_columns = [
            ("photo_save_token", "VARCHAR(36)"),
            ("width_mm", "FLOAT"),
            ("height_mm", "FLOAT"),
            ("thickness_mm", "FLOAT"),
            ("weight_g", "FLOAT"),
            ("clz_book_id", "VARCHAR(100)"),
            ("subjects", "TEXT"),
            ("country", "VARCHAR(100)"),
            ("media_type", "VARCHAR(20) DEFAULT 'book'"),
            ("clz_source_id", "VARCHAR(100)"),
        ]
        with self.engine.connect() as conn:
            # Try to add columns to both old (books) and new (media_items) table names
            for table_name in ["books", "media_items"]:
                for col_name, col_type in new_columns:
                    try:
                        conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_type}"))
                        conn.commit()
                    except Exception:
                        pass

            # item_people: add character_name if missing (try both old and new table names)
            for table_name in ["book_people", "item_people"]:
                try:
                    conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN character_name VARCHAR(200)"))
                    conn.commit()
                except Exception:
                    pass

            # item_metadata table
            conn.execute(text("""
                CREATE TABLE IF NOT EXISTS item_metadata (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
                    meta_key VARCHAR(100) NOT NULL,
                    meta_value TEXT
                )
            """))
            conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_item_metadata_item_key ON item_metadata (item_id, meta_key)"
            ))
            conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_item_metadata_key_value ON item_metadata (meta_key, meta_value)"
            ))
            conn.commit()

    def _install_item_instances(self):
        """Backfill once and assign an identity on every insert, including raw SQL imports."""
        with self.engine.begin() as conn:
            if conn.execute(text("SELECT 1 FROM sqlite_master WHERE type='trigger' "
                                 "AND name='item_instance_insert'")).first():
                return
            conn.execute(text("BEGIN IMMEDIATE"))
            conn.execute(text("""
                CREATE TRIGGER IF NOT EXISTS item_instance_insert AFTER INSERT ON media_items BEGIN
                    INSERT INTO item_instances(item_id, instance)
                    VALUES (NEW.id, lower(hex(randomblob(16))))
                    ON CONFLICT(item_id) DO UPDATE SET instance=excluded.instance;
                END
            """))
            conn.execute(text("""
                INSERT INTO item_instances(item_id, instance)
                SELECT id, lower(hex(randomblob(16))) FROM media_items
                WHERE NOT EXISTS (SELECT 1 FROM item_instances WHERE item_id = media_items.id)
            """))

    def _get_db(self) -> Session:
        """Get database session."""
        return self.SessionLocal()

    def _model_to_domain(self, model: MediaItemModel) -> MediaItem:
        """Convert SQLAlchemy model to domain model."""
        return MediaItem(
            id=model.id,
            item_instance=model.item_instance,
            media_type=model.media_type or "book",
            clz_source_id=model.clz_source_id,
            title=model.title,
            subtitle=model.subtitle,
            isbn=model.isbn,
            genre=model.genre,
            collection_status=model.collection_status,
            location=model.location,
            quantity=model.quantity,
            authors=model.authors,
            publication_year=model.publication_year,
            publisher=model.publisher,
            language=model.language,
            country=model.country,
            format=model.format,
            pages=model.pages,
            series=model.series,
            issue_no=model.issue_no,
            edition=model.edition,
            printed_by=model.printed_by,
            width=model.width,
            height=model.height,
            width_mm=model.width_mm,
            height_mm=model.height_mm,
            thickness_mm=model.thickness_mm,
            weight_g=model.weight_g,
            original_title=model.original_title,
            original_subtitle=model.original_subtitle,
            original_publisher=model.original_publisher,
            original_publish_date=model.original_publish_date,
            original_country=model.original_country,
            original_language=model.original_language,
            extras=model.extras,
            owner=model.owner,
            condition=model.condition,
            signed_by=model.signed_by,
            current_value=model.current_value,
            read_it=model.read_it,
            reading_dates=model.reading_dates,
            tags=model.tags,
            acquisition_date=model.acquisition_date,
            acquisition_source=model.acquisition_source,
            acquisition_price=model.acquisition_price,
            rating=model.rating,
            plot=model.plot,
            notes=model.notes,
            characters=model.characters,
            covers=self._validate_covers_json(model.covers),
            links=model.links,
            rare=model.rare,
            legacy_index=model.legacy_index,
            clz_book_id=model.clz_book_id,
            subjects=model.subjects,
            date_added=model.date_added,
            last_modified=model.last_modified,
        )

    def _validate_covers_json(self, covers: Optional[str]) -> Optional[str]:
        """Validate and fix covers JSON string."""
        if not covers:
            return covers
        try:
            json.loads(covers)
            return covers
        except json.JSONDecodeError:
            # If invalid, return empty array JSON
            return "[]"

    def _domain_to_model(self, domain: MediaItemCreate) -> MediaItemModel:
        """Convert domain model to SQLAlchemy model."""
        return MediaItemModel(
            media_type=domain.media_type,
            clz_source_id=domain.clz_source_id,
            title=domain.title,
            subtitle=domain.subtitle,
            isbn=domain.isbn,
            genre=domain.genre,
            collection_status=domain.collection_status,
            location=domain.location,
            quantity=domain.quantity,
            authors=domain.authors,
            publication_year=domain.publication_year,
            publisher=domain.publisher,
            language=domain.language,
            country=domain.country,
            format=domain.format,
            pages=domain.pages,
            series=domain.series,
            issue_no=domain.issue_no,
            edition=domain.edition,
            printed_by=domain.printed_by,
            width=domain.width,
            height=domain.height,
            width_mm=domain.width_mm,
            height_mm=domain.height_mm,
            thickness_mm=domain.thickness_mm,
            weight_g=domain.weight_g,
            original_title=domain.original_title,
            original_subtitle=domain.original_subtitle,
            original_publisher=domain.original_publisher,
            original_publish_date=domain.original_publish_date,
            original_country=domain.original_country,
            original_language=domain.original_language,
            extras=domain.extras,
            owner=domain.owner,
            condition=domain.condition,
            signed_by=domain.signed_by,
            current_value=domain.current_value,
            read_it=domain.read_it,
            reading_dates=domain.reading_dates,
            tags=domain.tags,
            acquisition_date=domain.acquisition_date,
            acquisition_source=domain.acquisition_source,
            acquisition_price=domain.acquisition_price,
            rating=domain.rating,
            plot=domain.plot,
            notes=domain.notes,
            characters=domain.characters,
            covers=domain.covers,
            links=domain.links,
            rare=domain.rare,
            legacy_index=domain.legacy_index,
            clz_book_id=domain.clz_book_id,
            subjects=domain.subjects,
            date_added=domain.date_added or date.today(),
            last_modified=domain.last_modified or date.today(),
        )

    def get_all(self, media_type: Optional[str] = None) -> List[MediaItem]:
        """Get all books, optionally filtered by media_type."""
        with self._get_db() as db:
            query = db.query(MediaItemModel)
            if media_type and media_type != "all":
                query = query.filter(MediaItemModel.media_type == media_type)
            models = query.all()
            return [self._model_to_domain(model) for model in models]

    def get_item_summaries(self, item_ids: List[int], *,
                           allowed_media_types: Collection[str]) -> List[Dict[str, Any]]:
        """Read only the fields used on shelf cards, in one catalog snapshot."""
        query = text("""
            SELECT i.id, COALESCE(NULLIF(i.media_type, ''), 'book') AS media_type,
                   i.pages, i.issue_no, m.meta_key, m.meta_value
            FROM media_items i
            LEFT JOIN item_metadata m ON m.item_id = i.id AND (
                (i.media_type = 'movie' AND m.meta_key = 'runtime') OR
                (i.media_type = 'music' AND m.meta_key = 'track_count') OR
                (i.media_type = 'game' AND m.meta_key = 'platform') OR
                (i.media_type = 'board_game' AND m.meta_key IN ('min_players', 'max_players'))
            )
            WHERE i.id IN :ids AND COALESCE(NULLIF(i.media_type, ''), 'book') IN :types
            ORDER BY i.id, m.id
        """).bindparams(bindparam("ids", expanding=True), bindparam("types", expanding=True))
        summaries = {}
        with self._get_db() as db:
            rows = db.execute(query, {"ids": item_ids, "types": list(allowed_media_types)})
            for item_id, media_type, pages, issue_no, key, value in rows:
                summary = summaries.setdefault(item_id, {"id": item_id, "media_type": media_type})
                if media_type == "book":
                    key, value = "pages", pages
                elif media_type == "comic":
                    key, value = "issue_no", issue_no
                if value is None:
                    continue
                value = str(value).strip()
                if key in ("issue_no", "platform"):
                    if value:
                        summary[key] = value
                elif re.fullmatch(r"[0-9]{1,19}", value):
                    summary[key] = int(value)
        return [summaries[item_id] for item_id in item_ids if item_id in summaries]

    def get_creator_summary(self) -> Dict[int, str]:
        """Read credits and type-specific fallbacks in one catalog snapshot."""
        query = text("""
            SELECT l.item_id, p.name, 0 AS fallback, l.id AS source_id
            FROM item_people l
            JOIN people p ON p.id = l.person_id
            JOIN media_items i ON i.id = l.item_id
            WHERE l.role_type = CASE COALESCE(NULLIF(i.media_type, ''), 'book')
                WHEN 'book' THEN 'author'
                WHEN 'comic' THEN 'writer'
                WHEN 'movie' THEN 'director'
                WHEN 'music' THEN 'album_artist'
                WHEN 'board_game' THEN 'designer'
                WHEN 'game' THEN 'designer'
            END
            UNION ALL
            SELECT m.item_id, m.meta_value, 1, m.id
            FROM item_metadata m
            JOIN media_items i ON i.id = m.item_id
            WHERE (i.media_type = 'music' AND m.meta_key = 'album_artist')
               OR (i.media_type = 'game' AND m.meta_key = 'developer')
            ORDER BY item_id, fallback, source_id
        """)
        # Preserve link order and collapse duplicate credits before joining names.
        names: Dict[int, Dict[str, None]] = {}
        with self._get_db() as db:
            for item_id, value, fallback, _ in db.execute(query):
                name = (value or "").strip()
                if name and not (fallback and item_id in names):
                    names.setdefault(item_id, {})[name] = None
        return {item_id: ", ".join(credits) for item_id, credits in names.items()}

    def get_by_id(self, item_id: int) -> Optional[MediaItem]:
        """Get a book by ID."""
        with self._get_db() as db:
            model = db.query(MediaItemModel).filter(MediaItemModel.id == item_id).first()
            return self._model_to_domain(model) if model else None

    def get_by_isbn(self, isbn: str) -> Optional[MediaItem]:
        """Get a book by ISBN."""
        with self._get_db() as db:
            model = db.query(MediaItemModel).filter(MediaItemModel.isbn == isbn).first()
            return self._model_to_domain(model) if model else None

    def get_by_legacy_index(self, legacy_index: int) -> Optional[MediaItem]:
        """Get a book by legacy index."""
        with self._get_db() as db:
            model = db.query(MediaItemModel).filter(MediaItemModel.legacy_index == legacy_index).first()
            return self._model_to_domain(model) if model else None

    def get_by_title(self, title: str) -> Optional[MediaItem]:
        """Get a book by exact title (case-insensitive)."""
        with self._get_db() as db:
            # Use case-insensitive search
            model = db.query(MediaItemModel).filter(MediaItemModel.title.ilike(title)).first()
            return self._model_to_domain(model) if model else None

    def create(self, item_data: MediaItemCreate, *,
               allowed_media_types: Optional[Collection[str]] = None) -> MediaItem:
        """Create a new book."""
        if allowed_media_types is not None:
            from infrastructure.cover_repository import require_scoped_cover_paths
            require_scoped_cover_paths(item_data.covers)
        if item_data.source_identity is not None or item_data.game is not None or item_data.ownerships:
            return self.create_identified_game(item_data, allowed_media_types=allowed_media_types)
        if allowed_media_types is not None and item_data.media_type not in allowed_media_types:
            raise PermissionError('Media type is outside the client permissions')
        with self._get_db() as db:
            model = self._domain_to_model(item_data)
            db.add(model)
            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    @staticmethod
    def _validate_import_origin(origin: Dict[str, Any]) -> Dict[str, Any]:
        """Validate evidence; empty XML honestly marks a parsed-only internal caller."""
        required = {'source_namespace', 'source_key', 'export_sha256', 'source_position',
                    'raw_record_xml', 'parsed_record'}
        optional = {'source_record_id', 'legacy_index', 'source_timestamp'}
        if not isinstance(origin, dict) or not required.issubset(origin) or set(origin) - required - optional:
            raise ValueError('Import origin contains missing or unsupported fields')
        namespaces = {'clz:book', 'clz:comic', 'clz:movie', 'clz:game', 'clz:music'}
        namespace = origin['source_namespace']
        if not isinstance(namespace, str) or namespace not in namespaces:
            raise ValueError('Unsupported import source namespace')
        if not isinstance(origin['source_key'], str) or not origin['source_key'].strip():
            raise ValueError('Import source key must be nonempty text')
        export_hash = origin['export_sha256']
        if not isinstance(export_hash, str) or re.fullmatch(r'[0-9a-fA-F]{64}', export_hash) is None:
            raise ValueError('Export SHA-256 must contain exactly 64 hexadecimal characters')
        if type(origin['source_position']) is not int or not 0 <= origin['source_position'] <= 2**63 - 1:
            raise ValueError('Import source position must be a nonnegative integer')
        for field in ('source_record_id', 'source_timestamp'):
            if origin.get(field) is not None and not isinstance(origin[field], str):
                raise ValueError(f'{field} must be text or null')
        if origin.get('legacy_index') is not None and (type(origin['legacy_index']) is not int
                                                       or not -(2**63) <= origin['legacy_index'] <= 2**63 - 1):
            raise ValueError('legacy_index must be an integer or null')
        if not isinstance(origin['raw_record_xml'], str):
            raise ValueError('Raw import record must be text')
        if not isinstance(origin['parsed_record'], dict):
            raise ValueError('Parsed import record must be a JSON object')

        def validate_json(value):
            if isinstance(value, dict):
                if any(not isinstance(key, str) for key in value):
                    raise ValueError('Parsed import record JSON object keys must be text')
                for child in value.values():
                    validate_json(child)
            elif isinstance(value, list):
                for child in value:
                    validate_json(child)
            elif value is not None and type(value) not in (str, int, float, bool):
                raise ValueError('Parsed import record contains a non-JSON value')

        try:
            validate_json(origin['parsed_record'])
            parsed_json = json.dumps(origin['parsed_record'], ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':'), allow_nan=False)
        except (TypeError, ValueError, RecursionError) as error:
            raise ValueError('Parsed import record must contain valid JSON values') from error
        return {
            'source_namespace': namespace, 'source_key': origin['source_key'],
            'export_sha256': export_hash.lower(), 'source_position': origin['source_position'],
            'source_record_id': origin.get('source_record_id'), 'legacy_index': origin.get('legacy_index'),
            'source_timestamp': origin.get('source_timestamp'), 'raw_record_xml': origin['raw_record_xml'],
            'parsed_record_json': parsed_json,
        }

    @staticmethod
    def _volume_members(db: Session, origin_ids) -> Dict[str, List[Dict[str, int]]]:
        groups = {}
        if origin_ids:
            for member in db.query(ItemImportVolumeMemberModel).filter(
                    ItemImportVolumeMemberModel.origin_id.in_(origin_ids)).order_by(
                        ItemImportVolumeMemberModel.part_number):
                groups.setdefault(member.origin_id, []).append({
                    'item_id': member.item_id, 'part_number': member.part_number,
                    'part_count': member.part_count})
        return groups

    @staticmethod
    def _origin_record(origin, members=()) -> Dict[str, Any]:
        record = {'id': origin.id, 'item_id': origin.item_id,
                  'source_namespace': origin.source_namespace, 'source_key': origin.source_key}
        if members:
            record['associated_item_ids'] = [member['item_id'] for member in members]
            record['volume_members'] = members
        return record

    def attach_import_volume_members(self, origin_id: str, item_ids: List[int]) -> None:
        """Register a reviewed split atomically, retaining the original anchor.

        Order defines part numbers. Existing groups may only be repeated
        identically; replacing or deleting a group needs a coordinated workflow.
        This operation never edits items, origins, or immutable source snapshots.
        """
        if (not isinstance(origin_id, str) or not origin_id.strip()
                or not isinstance(item_ids, (list, tuple)) or len(item_ids) < 2
                or any(type(item_id) is not int or item_id <= 0 for item_id in item_ids)):
            raise ImportVolumeGroupConflict('A volume group requires an origin and at least two positive item IDs')
        members = [{'item_id': item_id, 'part_number': number, 'part_count': len(item_ids)}
                   for number, item_id in enumerate(item_ids, 1)]
        with self._get_db() as db, db.begin():
            db.execute(text('BEGIN IMMEDIATE'))
            origin = db.get(ItemImportOriginModel, origin_id)
            if origin is None:
                raise ImportVolumeGroupConflict('Import volume group origin does not exist')
            targets = {row[0] for row in db.query(MediaItemModel.id).filter(MediaItemModel.id.in_(item_ids))}
            import_volume_item_ids(self._origin_record(origin, members), targets)
            previous = self._volume_members(db, [origin_id]).get(origin_id, [])
            if previous:
                import_volume_item_ids(self._origin_record(origin, previous), targets)
                if previous != members:
                    raise ImportVolumeGroupConflict('Import volume group already has different members')
                return
            db.add_all(ItemImportVolumeMemberModel(origin_id=origin_id, **member) for member in members)

    @staticmethod
    def _attach_import_origin(db: Session, item_id: int, origin: Dict[str, Any]) -> None:
        if db.get(MediaItemModel, item_id) is None:
            raise ValueError('Import origin target item does not exist')
        existing = db.query(ItemImportOriginModel).filter_by(
            source_namespace=origin['source_namespace'], source_key=origin['source_key']).first()
        if existing is not None and existing.item_id != item_id:
            raise ValueError('Import source identity already belongs to a different item')
        if existing is not None:
            members = SQLiteItemRepository._volume_members(db, [existing.id]).get(existing.id, [])
            if members:
                targets = {row[0] for row in db.query(MediaItemModel.id).filter(
                    MediaItemModel.id.in_([member['item_id'] for member in members]))}
                import_volume_item_ids(SQLiteItemRepository._origin_record(existing, members), targets)
        if existing is None:
            existing = ItemImportOriginModel(id=str(uuid.uuid4()), item_id=item_id,
                                            source_namespace=origin['source_namespace'],
                                            source_key=origin['source_key'])
            db.add(existing)
            db.flush()
        evidence = {key: value for key, value in origin.items()
                    if key not in ('source_namespace', 'source_key')}
        snapshot = db.query(ItemImportSnapshotModel).filter_by(
            origin_id=existing.id, export_sha256=origin['export_sha256'],
            source_position=origin['source_position']).first()
        if snapshot is not None:
            if any(getattr(snapshot, key) != value for key, value in evidence.items()):
                raise ValueError('Import snapshot identity already has different evidence')
            return
        db.add(ItemImportSnapshotModel(id=str(uuid.uuid4()), origin_id=existing.id, **evidence))

    def attach_import_origin(self, item_id: int, origin: Dict[str, Any]) -> None:
        if type(item_id) is not int or item_id <= 0:
            raise ValueError('Import origin target item must be a positive integer')
        evidence = self._validate_import_origin(origin)
        with self._get_db() as db, db.begin():
            # Serialize source-identity lookups and appends before reading their keys.
            db.execute(text('BEGIN IMMEDIATE'))
            self._attach_import_origin(db, item_id, evidence)

    def create_with_import_origin(self, item_data: MediaItemCreate, origin: Dict[str, Any]) -> MediaItem:
        evidence = self._validate_import_origin(origin)
        with self._get_db() as db, db.begin():
            db.execute(text('BEGIN IMMEDIATE'))
            model = self._domain_to_model(item_data)
            db.add(model)
            db.flush()
            self._attach_import_origin(db, model.id, evidence)
            db.flush()
            # Readback validation is also inside the transaction, so its failure rolls back.
            return self._model_to_domain(model)

    def get_import_origins(self, item_id: Optional[int] = None, *, include_snapshots: bool = False) -> List[Dict[str, Any]]:
        if item_id is not None and (type(item_id) is not int or item_id <= 0):
            raise ValueError('Import origin target item must be a positive integer')
        with self._get_db() as db:
            query = db.query(ItemImportOriginModel)
            if item_id is not None:
                member_origins = db.query(ItemImportVolumeMemberModel.origin_id).filter_by(item_id=item_id)
                query = query.filter(or_(ItemImportOriginModel.item_id == item_id,
                                         ItemImportOriginModel.id.in_(member_origins)))
            origins = query.order_by(ItemImportOriginModel.source_namespace,
                                    ItemImportOriginModel.source_key).all()
            groups = self._volume_members(db, [origin.id for origin in origins])
            snapshots = {}
            if include_snapshots and origins:
                for snapshot in db.query(ItemImportSnapshotModel).filter(
                        ItemImportSnapshotModel.origin_id.in_([origin.id for origin in origins])).order_by(
                            ItemImportSnapshotModel.export_sha256, ItemImportSnapshotModel.source_position):
                    snapshots.setdefault(snapshot.origin_id, []).append({
                        'id': snapshot.id, 'origin_id': snapshot.origin_id,
                        'export_sha256': snapshot.export_sha256, 'source_position': snapshot.source_position,
                        'source_record_id': snapshot.source_record_id, 'legacy_index': snapshot.legacy_index,
                        'source_timestamp': snapshot.source_timestamp, 'raw_record_xml': snapshot.raw_record_xml,
                        'parsed_record': json.loads(snapshot.parsed_record_json),
                    })
            result = []
            for origin in origins:
                record = self._origin_record(origin, groups.get(origin.id, []))
                if include_snapshots:
                    record['snapshots'] = snapshots.get(origin.id, [])
                result.append(record)
            return result

    def update(self, item_id: int, item_data: MediaItemUpdate, *,
               allowed_media_types: Optional[Collection[str]] = None,
               cover_delete_types: Collection[str] = ()) -> Optional[MediaItem]:
        """Update an existing book."""
        with self._get_db() as db:
            # Type changes and permission checks share the mutation's write lock.
            db.execute(text('BEGIN IMMEDIATE'))
            model = db.query(MediaItemModel).filter(MediaItemModel.id == item_id).first()
            if not model:
                return None

            # Update only provided fields
            update_data = item_data.model_dump(exclude_unset=True)
            if allowed_media_types is not None and (
                    model.media_type not in allowed_media_types
                    or update_data.get('media_type', model.media_type) not in allowed_media_types):
                raise PermissionError('Media type is outside the client permissions')
            self._check_game_type_change(db, model, update_data.get('media_type', model.media_type))
            if 'expected_covers' in update_data and update_data.pop('expected_covers') != model.covers:
                raise CoverListConflict('The cover list changed. Reopen the item to review it.')
            if 'covers' in update_data:
                if allowed_media_types is not None:
                    from infrastructure.cover_repository import require_scoped_cover_paths
                    can_remove = (model.media_type in cover_delete_types and
                                  update_data.get('media_type', model.media_type) in cover_delete_types)
                    require_scoped_cover_paths(update_data['covers'], model.covers, can_remove=can_remove)
                update_data['covers'] = self._validate_covers_json(update_data['covers'])
                from infrastructure.cover_repository import tombstone_detached_cover_assets
                tombstone_detached_cover_assets(db, item_id, update_data['covers'],
                                               update_data.get('media_type', model.media_type))
            for field, value in update_data.items():
                setattr(model, field, value)
            model.last_modified = date.today()

            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    def delete(self, item_id: int, *, allowed_media_types: Optional[Collection[str]] = None) -> bool:
        """Delete a book by ID."""
        with self._get_db() as db:
            db.execute(text('BEGIN IMMEDIATE'))
            model = db.query(MediaItemModel).filter(MediaItemModel.id == item_id).first()
            if not model:
                return False
            if allowed_media_types is not None and model.media_type not in allowed_media_types:
                raise PermissionError('Media type is outside the client permissions')
            anchor_origins = db.query(ItemImportOriginModel.id).filter_by(item_id=item_id)
            if db.query(ItemImportVolumeMemberModel).filter(or_(
                    ItemImportVolumeMemberModel.item_id == item_id,
                    ItemImportVolumeMemberModel.origin_id.in_(anchor_origins))).first() is not None:
                raise ImportVolumeGroupConflict(
                    'This item belongs to an import physical-volume group. '
                    'Deleting it requires a coordinated group change to preserve source identity.')
            self._prepare_game_delete(db, item_id)
            # Explicit cleanup also protects SQLite connections without FK enforcement.
            # Reused integer IDs must never inherit another item's proposals or links.
            # Retain media interpretation before dependent metadata is removed.
            snapshot = {"item": self._model_to_domain(model).model_dump(mode="json"),
                        "metadata": {row.meta_key: row.meta_value for row in
                                     db.query(ItemMetadataModel).filter_by(item_id=item_id)}}
            db.execute(text('UPDATE tracking_targets SET snapshot_json=:snapshot WHERE item_id=:item_id'),
                       {"snapshot": json.dumps(snapshot, ensure_ascii=False), "item_id": item_id})
            db.query(PhotoSaveReceiptModel).filter_by(item_id=item_id).update({"item_id": None})
            db.query(CoverOperationModel).filter_by(item_id=item_id).update(
                {"item_id": None, "tombstoned": True,
                 "original_media_type": model.media_type or "book"})
            db.query(CoverAssetModel).filter_by(item_id=item_id).update(
                {"item_id": None, "detached": True})
            db.query(EnrichmentProposalModel).filter_by(item_id=item_id).delete()
            db.query(ItemMetadataModel).filter_by(item_id=item_id).delete()
            db.query(ItemPersonModel).filter_by(item_id=item_id).delete()
            origin_ids = db.query(ItemImportOriginModel.id).filter_by(item_id=item_id)
            db.query(ItemImportSnapshotModel).filter(
                ItemImportSnapshotModel.origin_id.in_(origin_ids)).delete(synchronize_session=False)
            db.query(ItemImportOriginModel).filter_by(item_id=item_id).delete(synchronize_session=False)
            db.delete(model)
            db.commit()
            return True

    def search(self, query: str) -> List[MediaItem]:
        """Search books by title, author, and all relevant metadata fields."""
        with self._get_db() as db:
            models = db.query(MediaItemModel).filter(
                or_(
                    MediaItemModel.title.contains(query),
                    MediaItemModel.subtitle.contains(query),
                    MediaItemModel.publisher.contains(query),
                    MediaItemModel.isbn.contains(query),
                    MediaItemModel.series.contains(query),
                    MediaItemModel.genre.contains(query),
                    MediaItemModel.tags.contains(query),
                    MediaItemModel.subjects.contains(query),
                    MediaItemModel.original_title.contains(query),
                    MediaItemModel.notes.contains(query),
                    MediaItemModel.location.contains(query),
                    MediaItemModel.owner.contains(query),
                )
            ).all()
            return [self._model_to_domain(model) for model in models]

    # ------------------------------------------------------------------
    # Item metadata (type-specific key-value store)
    # ------------------------------------------------------------------

    def get_item_metadata(self, item_id: int) -> Dict[str, str]:
        """Return all metadata entries for an item as a {key: value} dict."""
        with self._get_db() as db:
            rows = db.query(ItemMetadataModel).filter(
                ItemMetadataModel.item_id == item_id
            ).all()
            return {row.meta_key: row.meta_value for row in rows}

    def set_item_metadata(self, item_id: int, meta_dict: Dict[str, str], *,
                          allowed_media_types: Optional[Collection[str]] = None) -> None:
        """Upsert metadata for an item. Existing keys are updated; new ones inserted."""
        with self._get_db() as db:
            if allowed_media_types is not None:
                db.execute(text('BEGIN IMMEDIATE'))
                item = db.query(MediaItemModel).filter(MediaItemModel.id == item_id).first()
                if item is None or item.media_type not in allowed_media_types:
                    raise PermissionError('Media type is outside the client permissions')
            existing = {
                row.meta_key: row
                for row in db.query(ItemMetadataModel).filter(
                    ItemMetadataModel.item_id == item_id
                ).all()
            }
            for key, value in meta_dict.items():
                if value is None:
                    if key in existing:
                        db.delete(existing[key])
                    continue
                if isinstance(value, bool):
                    str_value = "true" if value else "false"
                else:
                    str_value = str(value) if not isinstance(value, str) else value
                if key in existing:
                    existing[key].meta_value = str_value
                else:
                    db.add(ItemMetadataModel(
                        item_id=item_id,
                        meta_key=key,
                        meta_value=str_value,
                    ))
            db.commit()

    def delete_item_metadata_keys(self, item_id: int, keys: List[str]) -> None:
        """Delete specific metadata keys for an item (used on type-switch cleanup)."""
        with self._get_db() as db:
            db.query(ItemMetadataModel).filter(
                ItemMetadataModel.item_id == item_id,
                ItemMetadataModel.meta_key.in_(keys),
            ).delete(synchronize_session=False)
            db.commit()

    def update_media_type(self, item_id: int, media_type: str, *,
                          clear_previous_type_metadata: bool = False) -> Optional[MediaItem]:
        """Change the media_type of an item."""
        with self._get_db() as db:
            db.execute(text('BEGIN IMMEDIATE'))
            model = db.query(MediaItemModel).filter(MediaItemModel.id == item_id).first()
            if not model:
                return None
            self._check_game_type_change(db, model, media_type)
            if clear_previous_type_metadata and model.media_type != media_type:
                previous_type = TYPE_METADATA_MODELS.get(model.media_type)
                if previous_type is not None:
                    db.query(ItemMetadataModel).filter(
                        ItemMetadataModel.item_id == item_id,
                        ItemMetadataModel.meta_key.in_(previous_type.model_fields),
                    ).delete(synchronize_session=False)
            model.media_type = media_type
            model.last_modified = date.today()
            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)
