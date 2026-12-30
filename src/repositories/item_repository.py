from abc import ABC, abstractmethod
from typing import Any, Collection, List, Optional, Dict
from domain.models import MediaItem, MediaItemCreate, MediaItemUpdate


class ItemRepository(ABC):
    """Abstract repository interface for media item operations."""

    @abstractmethod
    def get_all(self, media_type: Optional[str] = None) -> List[MediaItem]:
        """Get all items, optionally filtered by media type."""
        pass

    @abstractmethod
    def get_item_summaries(self, item_ids: List[int], *,
                           allowed_media_types: Collection[str]) -> List[Dict[str, Any]]:
        """Return the permitted shelf facts in request order."""
        pass

    @abstractmethod
    def get_creator_summary(self) -> Dict[int, str]:
        """Return primary creator labels by item ID, excluding free-text authors."""
        pass

    @abstractmethod
    def get_by_id(self, item_id: int) -> Optional[MediaItem]:
        """Get an item by ID."""
        pass

    @abstractmethod
    def get_by_isbn(self, isbn: str) -> Optional[MediaItem]:
        """Get a book by ISBN."""
        pass

    @abstractmethod
    def get_by_legacy_index(self, legacy_index: int) -> Optional[MediaItem]:
        """Get a book by legacy index."""
        pass

    @abstractmethod
    def get_by_title(self, title: str) -> Optional[MediaItem]:
        """Get a book by exact title (case-insensitive)."""
        pass

    @abstractmethod
    def create(self, book_data: MediaItemCreate, *,
               allowed_media_types: Optional[Collection[str]] = None) -> MediaItem:
        """Create a new book."""
        pass

    def get_import_origins(self, item_id: Optional[int] = None, *, include_snapshots: bool = False) -> List[Dict[str, Any]]:
        """Read immutable import identities, optionally including their source evidence."""
        raise NotImplementedError("This repository does not support import origins")

    def attach_import_origin(self, item_id: int, origin: Dict[str, Any]) -> None:
        """Append evidence without rewrites; empty raw XML denotes parsed-only input."""
        raise NotImplementedError("This repository does not support import origins")

    def create_with_import_origin(self, item_data: MediaItemCreate, origin: Dict[str, Any]) -> MediaItem:
        """Atomically create a catalog item and its immutable import evidence."""
        raise NotImplementedError("This repository does not support import origins")

    @abstractmethod
    def update(self, item_id: int, item_data: MediaItemUpdate, *,
               allowed_media_types: Optional[Collection[str]] = None,
               cover_delete_types: Collection[str] = ()) -> Optional[MediaItem]:
        """Update an existing item."""
        pass

    @abstractmethod
    def delete(self, item_id: int, *, allowed_media_types: Optional[Collection[str]] = None) -> bool:
        """Delete an item by ID."""
        pass

    @abstractmethod
    def search(self, query: str) -> List[MediaItem]:
        """Search books by title, author, etc."""
        pass

    @abstractmethod
    def get_item_metadata(self, item_id: int) -> Dict[str, str]:
        """Get type-specific metadata for an item."""
        pass

    @abstractmethod
    def set_item_metadata(self, item_id: int, meta_dict: Dict[str, str], *,
                          allowed_media_types: Optional[Collection[str]] = None) -> None:
        """Set type-specific metadata for an item (upsert)."""
        pass

    @abstractmethod
    def delete_item_metadata_keys(self, item_id: int, keys: List[str]) -> None:
        """Delete specific metadata keys for an item."""
        pass

    @abstractmethod
    def update_media_type(self, item_id: int, media_type: str, *,
                          clear_previous_type_metadata: bool = False) -> Optional[MediaItem]:
        """Change the media type of an item."""
        pass
