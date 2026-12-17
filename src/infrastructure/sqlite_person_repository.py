from typing import List, Optional
from sqlalchemy import create_engine, or_, text
from sqlalchemy.orm import sessionmaker, Session

from domain.models import Person, PersonCreate, PersonUpdate
from repositories.person_repository import PersonRepository
from infrastructure.models import Base, PersonModel


class SQLitePersonRepository(PersonRepository):
    """SQLite implementation of PersonRepository."""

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

    def _model_to_domain(self, model: PersonModel) -> Person:
        """Convert SQLAlchemy model to domain model."""
        return Person(
            id=model.id,
            name=model.name,
        )

    def _domain_to_model(self, domain: PersonCreate) -> PersonModel:
        """Convert domain model to SQLAlchemy model."""
        return PersonModel(
            name=domain.name,
        )

    def get_all(self) -> List[Person]:
        """Get all people."""
        with self._get_db() as db:
            models = db.query(PersonModel).all()
            return [self._model_to_domain(model) for model in models]

    def get_by_id(self, person_id: int) -> Optional[Person]:
        """Get a person by ID."""
        with self._get_db() as db:
            model = db.query(PersonModel).filter(PersonModel.id == person_id).first()
            return self._model_to_domain(model) if model else None

    def create(self, person_data: PersonCreate) -> Person:
        """Create a new person."""
        with self._get_db() as db:
            model = self._domain_to_model(person_data)
            db.add(model)
            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    def update(self, person_id: int, person_data: PersonUpdate) -> Optional[Person]:
        """Update an existing person."""
        with self._get_db() as db:
            model = db.query(PersonModel).filter(PersonModel.id == person_id).first()
            if not model:
                return None

            # Update only provided fields
            update_data = person_data.model_dump(exclude_unset=True)
            for field, value in update_data.items():
                setattr(model, field, value)

            db.commit()
            db.refresh(model)
            return self._model_to_domain(model)

    def delete(self, person_id: int) -> bool:
        """Delete a person by ID."""
        with self._get_db() as db:
            model = db.query(PersonModel).filter(PersonModel.id == person_id).first()
            if not model:
                return False
            db.delete(model)
            db.commit()
            return True

    def get_by_name(self, name: str) -> Optional[Person]:
        """Get a person by exact name."""
        with self._get_db() as db:
            model = db.query(PersonModel).filter(PersonModel.name == name).first()
            return self._model_to_domain(model) if model else None

    def search(self, query: str) -> List[Person]:
        """Search people by name."""
        with self._get_db() as db:
            models = db.query(PersonModel).filter(
                PersonModel.name.contains(query)
            ).all()
            return [self._model_to_domain(model) for model in models]
