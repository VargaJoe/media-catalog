"""Run the application's idempotent SQLite schema migration explicitly."""

import sys
from pathlib import Path


PROJECT_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(PROJECT_ROOT / "src"))

from infrastructure.sqlite_item_repository import SQLiteItemRepository  # noqa: E402


def migrate_database(db_path: str = "library.db") -> None:
    """Upgrade a legacy database using the same path as application startup."""
    repository = SQLiteItemRepository(db_path)
    try:
        visible_items = len(repository.get_all())
        print(f"Migration completed successfully; {visible_items} media items are visible.")
    finally:
        repository.engine.dispose()


if __name__ == "__main__":
    database_path = sys.argv[1] if len(sys.argv) > 1 else "library.db"
    migrate_database(database_path)
