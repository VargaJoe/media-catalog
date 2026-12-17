from abc import ABC, abstractmethod
from typing import List, Optional

from domain.models import ItemPerson, ItemPersonCreate, ItemPersonUpdate


class ItemPersonRepository(ABC):
    """Abstract repository for managing book-person relationships."""

    @abstractmethod
    def add_person_to_item(self, item_id: int, person_data: ItemPersonCreate) -> ItemPerson:
        """Add a person to an item with a specific role."""
        pass

    @abstractmethod
    def get_people_for_item(self, item_id: int) -> List[ItemPerson]:
        """Get all people associated with an item."""
        pass

    @abstractmethod
    def get_item_person(self, item_id: int, person_id: int) -> Optional[ItemPerson]:
        """Get a specific item-person relationship."""
        pass

    @abstractmethod
    def update_person_role(self, item_id: int, person_id: int, role_data: ItemPersonUpdate) -> Optional[ItemPerson]:
        """Update the role of a person in an item."""
        pass

    @abstractmethod
    def remove_person_from_item(self, item_id: int, person_id: int) -> bool:
        """Remove a person from an item."""
        pass

    @abstractmethod
    def get_books_for_person(self, person_id: int) -> List[ItemPerson]:
        """Get all books associated with a person."""
        pass
