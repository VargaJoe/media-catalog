from typing import List, Optional
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, Session
from sqlalchemy import text

from domain.models import ItemPerson, ItemPersonCreate, ItemPersonUpdate
from repositories.item_person_repository import ItemPersonRepository
from infrastructure.models import Base, ItemPersonModel


class SQLiteItemPersonRepository(ItemPersonRepository):
    """SQLite implementation of BookPersonRepository."""

    def __init__(self, db_path: str = "library.db"):
        """Initialize repository with database path."""
        self.db_path = db_path
        self.engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
        Base.metadata.create_all(self.engine)
        self.SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=self.engine)
        # Enable foreign key enforcement
        with self.engine.connect() as conn:
            conn.execute(text("PRAGMA foreign_keys=ON"))
            conn.commit()

    def _get_db(self) -> Session:
        """Get database session."""
        return self.SessionLocal()

    def _model_to_domain(self, model: ItemPersonModel) -> ItemPerson:
        """Convert SQLAlchemy model to domain model."""
        return ItemPerson(
            id=model.id,
            item_id=model.item_id,
            person_id=model.person_id,
            role_type=model.role_type,
            character_name=model.character_name,
        )

    def _domain_to_model(self, item_id: int, domain: ItemPersonCreate) -> ItemPersonModel:
        """Convert domain model to SQLAlchemy model."""
        return ItemPersonModel(
            item_id=item_id,
            person_id=domain.person_id,
            role_type=domain.role_type,
            character_name=domain.character_name,
        )

    def add_person_to_item(self, item_id: int, person_data: ItemPersonCreate) -> ItemPerson:
        """Add a person to a book with a specific role."""
        with self._get_db() as db:
            model = self._domain_to_model(item_id, person_data)
            db.add(model)
            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    def get_people_for_item(self, item_id: int) -> List[ItemPerson]:
        """Get all people associated with a book."""
        with self._get_db() as db:
            models = db.query(ItemPersonModel).filter(ItemPersonModel.item_id == item_id).all()
            return [self._model_to_domain(model) for model in models]

    def get_item_person(self, item_id: int, person_id: int) -> Optional[ItemPerson]:
        """Get a specific book-person relationship."""
        with self._get_db() as db:
            model = db.query(ItemPersonModel).filter(
                (ItemPersonModel.item_id == item_id) &
                (ItemPersonModel.person_id == person_id)
            ).first()
            return self._model_to_domain(model) if model else None

    def update_person_role(self, item_id: int, person_id: int, role_data: ItemPersonUpdate) -> Optional[ItemPerson]:
        """Update the role of a person in a book."""
        with self._get_db() as db:
            model = db.query(ItemPersonModel).filter(
                (ItemPersonModel.item_id == item_id) &
                (ItemPersonModel.person_id == person_id)
            ).first()
            if not model:
                return None

            model.role_type = role_data.role_type
            model.character_name = role_data.character_name
            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    def remove_person_from_item(self, item_id: int, person_id: int) -> bool:
        """Remove a person from a book."""
        with self._get_db() as db:
            model = db.query(ItemPersonModel).filter(
                (ItemPersonModel.item_id == item_id) &
                (ItemPersonModel.person_id == person_id)
            ).first()
            if not model:
                return False
            db.delete(model)
            db.commit()
            return True

    def get_books_for_person(self, person_id: int) -> List[ItemPerson]:
        """Get all books associated with a person."""
        with self._get_db() as db:
            models = db.query(ItemPersonModel).filter(ItemPersonModel.person_id == person_id).all()
            return [self._model_to_domain(model) for model in models]
