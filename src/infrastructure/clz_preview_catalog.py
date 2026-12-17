"""Read only source identities and legacy matching fields; never migrate SQLite."""
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
import sqlite3


class CLZPreviewConflict(Exception):
    """A catalog state that cannot be previewed without possible sidecar writes."""


@dataclass(frozen=True)
class CLZDuplicateItem:
    legacy_index: int | None
    title: str
    media_type: str
    id: int | None = None
    issue_no: str | None = None


class ReadOnlyCLZCatalog:
    def __init__(self, database: Path):
        self.database = database

    def _connect(self):
        if not self.database.exists() and not self.database.is_symlink():
            return None
        database = self.database.resolve()
        # SQLite mode=ro can create/update -shm while reading WAL data. Inspect
        # the header and sidecar before opening SQLite, even for a checkpointed
        # WAL database whose current -wal file is absent. Never use immutable=1:
        # it could ignore pending WAL rows and fabricate duplicate estimates.
        with database.open('rb') as source:
            header = source.read(20)
        wal = Path(str(database) + '-wal')
        if (len(header) >= 20 and (header[18] == 2 or header[19] == 2)) or wal.exists() or wal.is_symlink():
            raise CLZPreviewConflict(
                'CLZ preview requires a catalog in rollback-journal mode; this catalog uses SQLite WAL '
                'or has a WAL sidecar. Ask the catalog operator to prepare a checkpointed rollback-journal '
                'catalog before preview. No checkpoint, mode change or catalog write was performed.'
            )
        uri = database.as_uri() + '?mode=ro'
        return sqlite3.connect(uri, uri=True)

    def get_all(self) -> list[CLZDuplicateItem]:
        connection = self._connect()
        if connection is None:
            return []
        with closing(connection):
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('books', 'media_items')"
            )}
            counts = {table: connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                      for table in tables}
            if counts.get('books', 0) and counts.get('media_items', 0):
                raise RuntimeError('Both legacy books and media_items contain data; resolve the catalog conflict before import.')
            # This matches the confirmed import's existing migration choice,
            # but leaves legacy table names and missing columns untouched.
            table = 'books' if counts.get('books', 0) else ('media_items' if 'media_items' in tables else 'books')
            if table not in tables:
                return []
            columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
            if 'title' not in columns:
                raise RuntimeError('Catalog item table has no title column.')
            index = 'legacy_index' if 'legacy_index' in columns else 'NULL'
            media_type = "COALESCE(NULLIF(media_type, ''), 'book')" if 'media_type' in columns else "'book'"
            item_id = 'id' if 'id' in columns else 'rowid'
            issue_no = 'issue_no' if 'issue_no' in columns else 'NULL'
            return [CLZDuplicateItem(*row) for row in connection.execute(
                f'SELECT {index}, title, {media_type}, {item_id}, {issue_no} FROM "{table}"'
            )]

    def get_import_origins(self, item_id: int | None = None) -> list[dict]:
        if item_id is not None and (type(item_id) is not int or item_id <= 0):
            raise ValueError('Import origin target item must be a positive integer')
        connection = self._connect()
        if connection is None:
            return []
        with closing(connection):
            if not connection.execute(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='item_import_origins'"
            ).fetchone():
                return []
            names = ('id', 'item_id', 'source_namespace', 'source_key')
            origins = [dict(zip(names, row)) for row in connection.execute(
                'SELECT id, item_id, source_namespace, source_key FROM item_import_origins'
            )]
            groups = {}
            if connection.execute(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='item_import_volume_members'"
            ).fetchone():
                for origin_id, target, part_number, part_count in connection.execute(
                        'SELECT origin_id, item_id, part_number, part_count '
                        'FROM item_import_volume_members ORDER BY part_number'):
                    groups.setdefault(origin_id, []).append({
                        'item_id': target, 'part_number': part_number, 'part_count': part_count})
            for origin in origins:
                if origin['id'] in groups:
                    origin['volume_members'] = groups[origin['id']]
                    origin['associated_item_ids'] = [member['item_id'] for member in origin['volume_members']]
            return [origin for origin in origins if item_id is None or origin['item_id'] == item_id
                    or item_id in origin.get('associated_item_ids', [])]
