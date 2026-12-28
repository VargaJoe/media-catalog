from datetime import date
from sqlalchemy import Column, Index, Integer, String, Boolean, Date, Text, ForeignKey, Float, UniqueConstraint, CheckConstraint, select
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import column_property

Base = declarative_base()


class PersonModel(Base):
    """SQLAlchemy model for people table."""
    __tablename__ = "people"

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(200), nullable=False)
    # role_type is NOT stored here - it's in the book_people linking table


class ItemPersonModel(Base):
    """SQLAlchemy model for item-person relationships (linking table)."""
    __tablename__ = "item_people"

    id = Column(Integer, primary_key=True, autoincrement=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), nullable=False)
    person_id = Column(Integer, ForeignKey("people.id", ondelete="CASCADE"), nullable=False)
    role_type = Column(String(100), nullable=False)
    character_name = Column(String(200))  # optional: for movie actors (character played)


class ItemMetadataModel(Base):
    """Type-specific metadata key-value store for any media item."""
    __tablename__ = "item_metadata"

    id = Column(Integer, primary_key=True, autoincrement=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), nullable=False)
    meta_key = Column(String(100), nullable=False)
    meta_value = Column(Text)

    __table_args__ = (
        Index("ix_item_metadata_item_key", "item_id", "meta_key"),
        Index("ix_item_metadata_key_value", "meta_key", "meta_value"),
    )


class ItemInstanceModel(Base):
    """Permanent identity for one lifetime of a reusable integer item ID."""
    __tablename__ = "item_instances"

    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), primary_key=True)
    instance = Column(String(32), nullable=False, unique=True)


class MediaItemModel(Base):
    """SQLAlchemy model for media_items table (books, comics, movies, games, etc.)."""
    __tablename__ = "media_items"

    id = Column(Integer, primary_key=True, autoincrement=True)
    item_instance = column_property(
        select(ItemInstanceModel.instance).where(ItemInstanceModel.item_id == id)
        .correlate_except(ItemInstanceModel).scalar_subquery())

    # Media type is validated by the domain layer (book, comic, movie, game,
    # music, or board_game).
    media_type = Column(String(20), default="book")
    # Hidden creation identity used by durable photo-save receipts. Integer IDs
    # may be reused after deletion; an old receipt must never resolve to one.
    photo_save_token = Column(String(36))
    # Unified CLZ source ID (replaces clz_book_id for all types)
    clz_source_id = Column(String(100))

    # Core metadata
    title = Column(String(500), nullable=False)
    subtitle = Column(String(500))
    isbn = Column(String(20))
    genre = Column(String(100))
    collection_status = Column(Boolean, default=True)  # in_collection
    location = Column(String(200))
    quantity = Column(Integer)

    # Author & publication (Main tab)
    authors = Column(Text)  # Free text for now (story02: person management)
    publication_year = Column(Integer)
    publisher = Column(String(200))
    language = Column(String(100))
    country = Column(String(100))  # Publication country of this edition

    # Physical properties (Main tab)
    format = Column(String(100))  # Hardcover, Paperback, etc.
    pages = Column(Integer)

    # Series & edition (Details tab)
    series = Column(String(200))
    issue_no = Column(String(50))
    edition = Column(String(200))
    printed_by = Column(String(200))
    width = Column(String(50))  # Store as string for flexibility (e.g., "8.5 in")
    height = Column(String(50))
    width_mm = Column(Float)
    height_mm = Column(Float)
    thickness_mm = Column(Float)
    weight_g = Column(Float)

    # Original publication (Details tab)
    original_title = Column(String(500))
    original_subtitle = Column(String(500))
    original_publisher = Column(String(200))
    original_publish_date = Column(Date)
    original_country = Column(String(100))
    original_language = Column(String(100))
    extras = Column(Text)

    # Personal metadata (Personal tab)
    owner = Column(String(200))
    condition = Column(String(100))
    signed_by = Column(String(200))
    current_value = Column(String(50))
    read_it = Column(Boolean, default=False)
    reading_dates = Column(Text)  # JSON string
    tags = Column(Text)  # Comma-separated

    # Acquisition metadata (Personal tab)
    acquisition_date = Column(Date)
    acquisition_source = Column(String(200))  # Library, Bookstore, Gift, etc.
    acquisition_price = Column(String(50))  # Store as text (currency variations)

    # User's collection metadata
    rating = Column(Integer)  # 0-10 scale

    # Plot & Notes (Plot&Notes tab)
    plot = Column(Text)
    notes = Column(Text)

    # Characters (Characters tab) - placeholder
    characters = Column(Text)  # JSON string

    # Covers (Covers tab) - placeholder
    covers = Column(Text)  # JSON string

    # Links (Links tab) - placeholder
    links = Column(Text)  # JSON string

    # Collection status
    rare = Column(Boolean, default=False)
    legacy_index = Column(Integer)

    # CLZ-specific reference fields
    clz_book_id = Column(String(100))
    subjects = Column(Text)  # Comma-separated subject/topic tags

    # Timestamps
    date_added = Column(Date)
    last_modified = Column(Date)


class EnrichmentProposalModel(Base):
    """Durable field proposals and their atomic apply/undo history."""
    __tablename__ = "enrichment_proposals"
    id = Column(String(36), primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), nullable=False, index=True)
    state = Column(String(20), nullable=False, default="pending")
    created_at = Column(String(40), nullable=False)
    updated_at = Column(String(40), nullable=False)
    payload = Column(Text, nullable=False)
    before_values = Column(Text)
    after_values = Column(Text)


class PhotoSaveReceiptModel(Base):
    """Durable idempotency receipt; a null item_id is a retained tombstone."""
    __tablename__ = "photo_save_receipts"
    id = Column(String(36), primary_key=True)
    fingerprint = Column(String(64), nullable=False)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), nullable=True, index=True)
    item_snapshot = Column(Text, nullable=False)
    provenance = Column(Text, nullable=False)
    created_at = Column(String(40), nullable=False)


class CoverAssetModel(Base):
    """Immutable uploaded bytes; detached rows remain durable tombstones."""
    __tablename__ = "cover_assets"

    id = Column(String(36), primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), index=True)
    original_item_id = Column(Integer, nullable=False)
    detached = Column(Boolean, nullable=False, default=False)
    path = Column(Text, nullable=False, unique=True)
    sha256 = Column(String(64), nullable=False, index=True)
    mime_type = Column(String(40), nullable=False)
    size_bytes = Column(Integer, nullable=False)
    width = Column(Integer, nullable=False)
    height = Column(Integer, nullable=False)
    source_reference = Column(Text)
    created_at = Column(String(40), nullable=False)


class CoverOperationModel(Base):
    """Principal-scoped upload receipts survive item deletion and ID reuse."""
    __tablename__ = "cover_operations"

    request_id = Column(String(36), primary_key=True)
    principal = Column(String(200), primary_key=True)
    fingerprint = Column(String(64), nullable=False)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), index=True)
    original_item_id = Column(Integer, nullable=False)
    # Refreshed at deletion to retain the last actual type for tombstone access.
    original_media_type = Column(String(20), nullable=False)
    asset_id = Column(String(36), ForeignKey("cover_assets.id"), nullable=False)
    tombstoned = Column(Boolean, nullable=False, default=False)
    receipt_json = Column(Text, nullable=False)
    created_at = Column(String(40), nullable=False)


class CoverActionModel(Base):
    """Cover list receipts remain replayable after the selected asset is detached."""
    __tablename__ = "cover_actions"

    request_id = Column(String(36), primary_key=True)
    principal = Column(String(200), primary_key=True)
    fingerprint = Column(String(64), nullable=False)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), index=True)
    receipt_json = Column(Text, nullable=False)
    created_at = Column(String(40), nullable=False)


class ItemImportOriginModel(Base):
    """Stable source-record identity, independent of editable catalog fields."""
    __tablename__ = "item_import_origins"
    id = Column(String(36), primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), nullable=False, index=True)
    source_namespace = Column(String(100), nullable=False)
    source_key = Column(Text, nullable=False)

    __table_args__ = (
        UniqueConstraint("source_namespace", "source_key", name="uq_item_import_origins_namespace_key"),
    )


class ItemImportSnapshotModel(Base):
    """Append-only raw and parsed evidence for an origin in a particular export."""
    __tablename__ = "item_import_snapshots"
    id = Column(String(36), primary_key=True)
    origin_id = Column(String(36), ForeignKey("item_import_origins.id", ondelete="CASCADE"), nullable=False)
    export_sha256 = Column(String(64), nullable=False)
    source_position = Column(Integer, nullable=False)
    source_record_id = Column(Text)
    legacy_index = Column(Integer)
    source_timestamp = Column(Text)
    raw_record_xml = Column(Text, nullable=False)
    parsed_record_json = Column(Text, nullable=False)

    __table_args__ = (
        UniqueConstraint("origin_id", "export_sha256", "source_position", name="uq_item_import_snapshots_export_position"),
    )


class ItemImportVolumeMemberModel(Base):
    """Physical volumes represented by one unchanged aggregate source origin."""
    __tablename__ = "item_import_volume_members"
    origin_id = Column(String(36), ForeignKey("item_import_origins.id", ondelete="RESTRICT"), primary_key=True)
    part_number = Column(Integer, primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="RESTRICT"), nullable=False, index=True)
    part_count = Column(Integer, nullable=False)

    __table_args__ = (
        UniqueConstraint("origin_id", "item_id", name="uq_item_import_volume_members_origin_item"),
        CheckConstraint("part_count >= 2 AND part_number >= 1 AND part_number <= part_count",
                        name="ck_item_import_volume_members_part"),
    )


class GameProfileModel(Base):
    """Optional structured game relationship; existing metadata stays independent."""
    __tablename__ = "game_profiles"

    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="CASCADE"), primary_key=True)
    is_dlc = Column(Boolean, nullable=False, default=False)
    base_game_id = Column(Integer, ForeignKey("media_items.id", ondelete="RESTRICT"), index=True)

    __table_args__ = (
        CheckConstraint("base_game_id IS NULL OR is_dlc = 1", name="ck_game_profiles_parent_requires_dlc"),
        CheckConstraint("base_game_id IS NULL OR base_game_id != item_id", name="ck_game_profiles_no_self_parent"),
    )


class GameSourceIdentityModel(Base):
    """An immutable source key whose null item_id permanently records deletion."""
    __tablename__ = "game_source_identities"

    namespace = Column(String(200), primary_key=True)
    source_key = Column(Text, primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), index=True)
    create_fingerprint = Column(String(64))


class GameOwnershipModel(Base):
    """Per-game ownership keys retain their original create receipt after edits."""
    __tablename__ = "game_ownerships"

    id = Column(String(36), primary_key=True)
    item_id = Column(Integer, ForeignKey("media_items.id", ondelete="SET NULL"), index=True)
    ownership_key = Column(String(200), nullable=False)
    create_fingerprint = Column(String(64), nullable=False)
    deleted = Column(Boolean, nullable=False, default=False)
    store = Column(Text)
    platform = Column(Text)
    external_id = Column(Text)
    url = Column(Text)
    acquired_on = Column(Date)
    price = Column(Text)
    acquisition_status = Column(Text)
    source_reference = Column(Text)
    source_payload_json = Column(Text, nullable=False, default="{}")

    __table_args__ = (
        UniqueConstraint("item_id", "ownership_key", name="uq_game_ownerships_item_key"),
    )
