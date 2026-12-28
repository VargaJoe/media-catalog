from datetime import date
from typing import Optional, List, Dict, Any
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from domain.game_library import GameDetails, GameOwnership, SourceIdentity


# Supported media types
MEDIA_TYPES = ["book", "comic", "movie", "game", "music", "board_game"]

# Role types for item-person relationships (open list, shared across all media types)
ALLOWED_ROLES = [
    # Book / Comic shared
    "author", "editor", "translator", "illustrator", "cover_artist",
    "foreword", "photographer", "narrator", "ghostwriter", "contributor",
    # Comic-specific
    "writer", "artist", "penciller", "inker", "colorist", "letterer",
    "scripter", "plotter", "painter", "separator",
    "cover_penciller", "cover_inker", "cover_colorist", "editor_in_chief",
    # Movie-specific
    "actor", "director", "producer", "cinematographer", "musician",
    # Game-specific
    "programmer", "sound_music", "graphics_designer",
    # Music-specific
    "album_artist", "composer", "conductor", "songwriter", "engineer",
    # Board-game-specific
    "designer",
]


def _validate_media_type(value: Optional[str]) -> Optional[str]:
    if value is not None and value not in MEDIA_TYPES:
        raise ValueError(f"Unsupported media type: {value}. Allowed: {', '.join(MEDIA_TYPES)}")
    return value


# ---------------------------------------------------------------------------
# Type-specific metadata models (validated at application layer)
# ---------------------------------------------------------------------------

class TypeMetadataBase(BaseModel):
    """Shared validation policy for media-type metadata payloads."""

    model_config = ConfigDict(extra="forbid")


class BookTypeMetadata(TypeMetadataBase):
    """Metadata specific to book items."""
    isbn: Optional[str] = None
    edition: Optional[str] = None
    printed_by: Optional[str] = None
    width: Optional[float | str] = None
    height: Optional[float | str] = None
    subjects: Optional[str] = None
    extras: Optional[str] = None
    original_title: Optional[str] = None
    original_subtitle: Optional[str] = None
    original_publisher: Optional[str] = None
    original_country: Optional[str] = None
    original_language: Optional[str] = None
    original_publish_year: Optional[int] = None
    # Audiobooks are book editions, not a separate top-level media type.
    is_audiobook: bool = False
    abridged: bool = False
    audio_files: Optional[str] = None
    duration_seconds: Optional[int] = None


class ComicTypeMetadata(TypeMetadataBase):
    """Metadata specific to comic / manga items."""
    barcode: Optional[str] = None
    series_group: Optional[str] = None
    release_year: Optional[int] = None
    tpb: bool = False
    wraparound_cover: bool = False
    is_key_comic: bool = False
    key_category: Optional[str] = None
    grade: Optional[str] = None
    slabbed: bool = False


class MovieTypeMetadata(TypeMetadataBase):
    """Metadata specific to movie items."""
    imdb_url: Optional[str] = None
    imdb_rating: Optional[float] = None
    imdb_votes: Optional[int] = None
    tmdb_id: Optional[str] = None
    runtime: Optional[int] = None          # minutes
    release_year: Optional[int] = None     # theatrical release
    dvd_release_year: Optional[int] = None
    audience_rating: Optional[str] = None  # MPAA / age rating
    screen_ratio: Optional[str] = None
    color: Optional[str] = None
    hdr: Optional[str] = None
    nr_discs: Optional[int] = None
    original_title: Optional[str] = None
    is_tv_series: bool = False
    episode_count: Optional[int] = None
    studio: Optional[str] = None


class GameTypeMetadata(TypeMetadataBase):
    """Metadata specific to game items."""
    platform: Optional[str] = None
    clz_platform_id: Optional[str] = None
    developer: Optional[str] = None
    audience_rating: Optional[str] = None  # ESRB / PEGI
    review_rating: Optional[int] = None
    nr_disks: Optional[int] = None
    multiplayer: Optional[str] = None
    region: Optional[str] = None
    is_hardware: bool = False
    upc: Optional[str] = None
    description: Optional[str] = None      # game description / plot equivalent
    media_kind: Optional[str] = None       # game | hardware
    hardware_category: Optional[str] = None


class MusicTypeMetadata(TypeMetadataBase):
    """Metadata specific to music releases (album, disc and track hierarchy)."""
    album_artist: Optional[str] = None
    label: Optional[str] = None
    catalog_number: Optional[str] = None
    packaging: Optional[str] = None
    length_seconds: Optional[int] = None
    disc_count: Optional[int] = None
    track_count: Optional[int] = None
    original_release_year: Optional[int] = None
    recording_year: Optional[int] = None
    live: bool = False
    sound: Optional[str] = None
    spar_code: Optional[str] = None
    vinyl_color: Optional[str] = None
    vinyl_weight: Optional[str] = None
    rpm: Optional[str] = None
    upc: Optional[str] = None
    tracks_json: Optional[str] = None


class BoardGameTypeMetadata(TypeMetadataBase):
    """Metadata specific to tabletop board and card games."""
    min_players: Optional[int] = None
    max_players: Optional[int] = None
    min_play_time: Optional[int] = None
    max_play_time: Optional[int] = None
    minimum_age: Optional[int] = None
    complexity: Optional[float] = None
    mechanics: Optional[str] = None
    categories: Optional[str] = None
    is_expansion: bool = False
    base_game: Optional[str] = None


TYPE_METADATA_MODELS: Dict[str, Any] = {
    "book": BookTypeMetadata,
    "comic": ComicTypeMetadata,
    "movie": MovieTypeMetadata,
    "game": GameTypeMetadata,
    "music": MusicTypeMetadata,
    "board_game": BoardGameTypeMetadata,
}


# ---------------------------------------------------------------------------
# Person models
# ---------------------------------------------------------------------------


class Person(BaseModel):
    """Person entity representing a person in the collection (author, editor, translator, etc.)."""
    id: Optional[int] = None
    name: str
    # Role is NOT part of Person - it's part of the Book-Person relationship
    # A person can have multiple roles in different books or even in the same book

    class Config:
        from_attributes = True


class PersonCreate(BaseModel):
    """Data model for creating a new person."""
    name: str


class PersonUpdate(BaseModel):
    """Data model for updating an existing person."""
    name: Optional[str] = None


class ItemPerson(BaseModel):
    """Item-Person relationship with role type (linking table)."""
    id: Optional[int] = None
    item_id: int
    person_id: int
    role_type: str
    character_name: Optional[str] = None  # for movie actors: character played

    class Config:
        from_attributes = True


class ItemPersonCreate(BaseModel):
    """Data model for creating a book-person relationship."""
    person_id: int
    role_type: str
    character_name: Optional[str] = None


class ItemPersonUpdate(BaseModel):
    """Data model for updating a book-person relationship."""
    role_type: str
    character_name: Optional[str] = None


class PhysicalMeasurements(BaseModel):
    """Explicit units; legacy width/height are never silently reinterpreted."""
    width_mm: Optional[float] = Field(default=None, gt=0, le=10000, allow_inf_nan=False)
    height_mm: Optional[float] = Field(default=None, gt=0, le=10000, allow_inf_nan=False)
    thickness_mm: Optional[float] = Field(default=None, gt=0, le=10000, allow_inf_nan=False)
    weight_g: Optional[float] = Field(default=None, gt=0, le=1000000, allow_inf_nan=False)


class MediaItem(PhysicalMeasurements):
    """Media item entity (book, comic, movie, game, etc.)."""
    id: Optional[int] = None
    item_instance: Optional[str] = None

    # Media type
    media_type: str = "book"
    clz_source_id: Optional[str] = None  # unified CLZ ID for all types

    # Core metadata (Main tab)
    title: str
    subtitle: Optional[str] = None
    isbn: Optional[str] = None
    genre: Optional[str] = None
    collection_status: bool = True  # in_collection
    location: Optional[str] = None
    quantity: Optional[int] = None

    # Author & publication (Main tab)
    authors: Optional[str] = None  # Free text for now (story02: person management)
    publication_year: Optional[int] = None
    publisher: Optional[str] = None
    language: Optional[str] = None
    country: Optional[str] = None  # Publication country of this edition

    # Physical properties (Main tab)
    format: Optional[str] = None  # Hardcover, Paperback, etc.
    pages: Optional[int] = None

    # Series & edition (Details tab)
    series: Optional[str] = None
    issue_no: Optional[str] = None
    edition: Optional[str] = None
    printed_by: Optional[str] = None
    width: Optional[float | str] = None
    height: Optional[float | str] = None

    # Original publication (Details tab)
    original_title: Optional[str] = None
    original_subtitle: Optional[str] = None
    original_publisher: Optional[str] = None
    original_publish_date: Optional[date] = None
    original_country: Optional[str] = None
    original_language: Optional[str] = None
    extras: Optional[str] = None

    # Personal metadata (Personal tab)
    owner: Optional[str] = None
    condition: Optional[str] = None
    signed_by: Optional[str] = None
    current_value: Optional[str] = None
    read_it: bool = False
    reading_dates: Optional[str] = None  # JSON string for list of dates
    tags: Optional[str] = None  # Comma-separated tags

    # Acquisition metadata (Personal tab)
    acquisition_date: Optional[date] = None
    acquisition_source: Optional[str] = None  # Library, Bookstore, Gift, etc.
    acquisition_price: Optional[str] = None  # Store as text (currency variations)

    # User's collection metadata
    rating: Optional[int] = None  # 0-10 scale

    # Plot & Notes (Plot&Notes tab)
    plot: Optional[str] = None
    notes: Optional[str] = None

    # Characters (Characters tab) - placeholder for future
    characters: Optional[str] = None  # JSON string for list of characters

    # Covers (Covers tab) - placeholder for future
    covers: Optional[str] = None  # JSON string for list of image paths

    # Links (Links tab) - placeholder for future
    links: Optional[str] = None  # JSON string for list of URLs

    # Collection status
    rare: bool = False
    legacy_index: Optional[int] = None  # CLZ import index for comparison

    # CLZ-specific reference fields (kept for backward compat)
    clz_book_id: Optional[str] = None
    subjects: Optional[str] = None

    # Timestamps
    date_added: Optional[date] = None
    last_modified: Optional[date] = None

    class Config:
        from_attributes = True


class MediaItemCreate(PhysicalMeasurements):
    """Data model for creating a new media item."""
    media_type: str = "book"
    clz_source_id: Optional[str] = None
    title: str
    subtitle: Optional[str] = None
    isbn: Optional[str] = None
    genre: Optional[str] = None
    collection_status: bool = True
    location: Optional[str] = None
    quantity: Optional[int] = None
    authors: Optional[str] = None
    publication_year: Optional[int] = None
    publisher: Optional[str] = None
    language: Optional[str] = None
    country: Optional[str] = None
    format: Optional[str] = None
    pages: Optional[int] = None
    series: Optional[str] = None
    issue_no: Optional[str] = None
    edition: Optional[str] = None
    printed_by: Optional[str] = None
    width: Optional[float | str] = None
    height: Optional[float | str] = None
    original_title: Optional[str] = None
    original_subtitle: Optional[str] = None
    original_publisher: Optional[str] = None
    original_publish_date: Optional[date] = None
    original_country: Optional[str] = None
    original_language: Optional[str] = None
    extras: Optional[str] = None
    owner: Optional[str] = None
    condition: Optional[str] = None
    signed_by: Optional[str] = None
    current_value: Optional[str] = None
    read_it: bool = False
    reading_dates: Optional[str] = None
    tags: Optional[str] = None
    acquisition_date: Optional[date] = None
    acquisition_source: Optional[str] = None
    acquisition_price: Optional[str] = None
    rating: Optional[int] = None
    plot: Optional[str] = None
    notes: Optional[str] = None
    characters: Optional[str] = None
    covers: Optional[str] = None
    links: Optional[str] = None
    rare: bool = False
    legacy_index: Optional[int] = None
    clz_book_id: Optional[str] = None
    subjects: Optional[str] = None
    date_added: Optional[date] = None
    last_modified: Optional[date] = None
    source_identity: Optional[SourceIdentity] = None
    game: Optional[GameDetails] = None
    ownerships: List[GameOwnership] = Field(default_factory=list, max_length=1000)

    @model_validator(mode="after")
    def validate_game_extensions(self):
        if (self.source_identity is not None or self.game is not None or self.ownerships) and self.media_type != "game":
            raise ValueError("Source identity, game details and ownerships require media_type=game")
        keys = [ownership.key for ownership in self.ownerships]
        if len(keys) != len(set(keys)):
            raise ValueError("Ownership keys must be unique within an item")
        return self

    @field_validator("media_type")
    @classmethod
    def validate_media_type(cls, value: str) -> str:
        return _validate_media_type(value)


class CoverListConflict(Exception):
    """The item acquired a different cover list while the editor was open."""


class MediaItemUpdate(PhysicalMeasurements):
    """Data model for updating an existing media item."""
    expected_covers: Optional[str] = None
    media_type: Optional[str] = None
    clz_source_id: Optional[str] = None
    title: Optional[str] = None
    subtitle: Optional[str] = None
    isbn: Optional[str] = None
    genre: Optional[str] = None
    collection_status: Optional[bool] = None
    location: Optional[str] = None
    quantity: Optional[int] = None
    authors: Optional[str] = None
    publication_year: Optional[int] = None
    publisher: Optional[str] = None
    language: Optional[str] = None
    country: Optional[str] = None
    format: Optional[str] = None
    pages: Optional[int] = None
    series: Optional[str] = None
    issue_no: Optional[str] = None
    edition: Optional[str] = None
    printed_by: Optional[str] = None
    width: Optional[float | str] = None
    height: Optional[float | str] = None
    original_title: Optional[str] = None
    original_subtitle: Optional[str] = None
    original_publisher: Optional[str] = None
    original_publish_date: Optional[date] = None
    original_country: Optional[str] = None
    original_language: Optional[str] = None
    extras: Optional[str] = None
    owner: Optional[str] = None
    condition: Optional[str] = None
    signed_by: Optional[str] = None
    current_value: Optional[str] = None
    read_it: Optional[bool] = None
    reading_dates: Optional[str] = None
    tags: Optional[str] = None
    acquisition_date: Optional[date] = None
    acquisition_source: Optional[str] = None
    acquisition_price: Optional[str] = None
    rating: Optional[int] = None
    plot: Optional[str] = None
    notes: Optional[str] = None
    characters: Optional[str] = None
    covers: Optional[str] = None
    links: Optional[str] = None
    rare: Optional[bool] = None
    legacy_index: Optional[int] = None
    clz_book_id: Optional[str] = None
    subjects: Optional[str] = None

    @field_validator("media_type")
    @classmethod
    def validate_media_type(cls, value: Optional[str]) -> Optional[str]:
        return _validate_media_type(value)
