from abc import ABC, abstractmethod
from typing import List, Optional

from domain.models import Person, PersonCreate, PersonUpdate


class PersonRepository(ABC):
    """Abstract repository for managing people."""

    @abstractmethod
    def get_all(self) -> List[Person]:
        """Get all people."""
        pass

    @abstractmethod
    def get_by_id(self, person_id: int) -> Optional[Person]:
        """Get a person by ID."""
        pass

    @abstractmethod
    def create(self, person_data: PersonCreate) -> Person:
        """Create a new person."""
        pass

    @abstractmethod
    def update(self, person_id: int, person_data: PersonUpdate) -> Optional[Person]:
        """Update an existing person."""
        pass

    @abstractmethod
    def delete(self, person_id: int) -> bool:
        """Delete a person by ID."""
        pass

    @abstractmethod
    def get_by_name(self, name: str) -> Optional[Person]:
        """Get a person by exact name."""
        pass

    @abstractmethod
    def search(self, query: str) -> List[Person]:
        """Search people by name or role."""
        pass
