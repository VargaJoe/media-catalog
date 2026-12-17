"""Transactional, additive personal tracking schema. No inventory renumbering."""
import json
import uuid
from datetime import datetime, timezone

SCHEMA_VERSION = 2


SERIES_STATEMENTS = [
    '''CREATE TABLE tracking_series_links (candidate_id TEXT PRIMARY KEY,
       media_family TEXT NOT NULL, source_field TEXT NOT NULL, series TEXT NOT NULL, group_id TEXT NOT NULL,
       created_at TEXT NOT NULL, FOREIGN KEY(group_id) REFERENCES tracking_groups(id))''',
    '''CREATE TABLE tracking_series_provenance (candidate_id TEXT NOT NULL,
       target_id TEXT NOT NULL, item_id INTEGER NOT NULL, source_fingerprint TEXT NOT NULL,
       source_json TEXT NOT NULL, linked_at TEXT NOT NULL,
       PRIMARY KEY(candidate_id,item_id,source_fingerprint),
       FOREIGN KEY(candidate_id) REFERENCES tracking_series_links(candidate_id),
       FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
    'CREATE INDEX tracking_series_provenance_target ON tracking_series_provenance(target_id)',
]


def install_tracking(engine):
    raw = engine.raw_connection()
    try:
        cursor = raw.cursor()

        def versions():
            if cursor.execute("SELECT 1 FROM sqlite_master WHERE name='tracking_migrations'").fetchone():
                return [row[0] for row in cursor.execute('SELECT version FROM tracking_migrations ORDER BY version')]
            return None

        current = versions()
        if current in ([SCHEMA_VERSION], [1, SCHEMA_VERSION]):
            return
        if current not in (None, [1]):
            raise RuntimeError('Unsupported personal tracking schema; use a compatible application version')
        cursor.execute('BEGIN IMMEDIATE')
        # Another initializer may have completed while this connection waited.
        current = versions()
        if current is not None:
            if current in ([SCHEMA_VERSION], [1, SCHEMA_VERSION]):
                raw.rollback()
                return
            if current != [1]:
                raise RuntimeError('Unsupported personal tracking schema; use a compatible application version')
            for statement in SERIES_STATEMENTS:
                cursor.execute(statement)
            cursor.execute('UPDATE tracking_meta SET schema_version=?', (SCHEMA_VERSION,))
            cursor.execute('INSERT INTO tracking_migrations VALUES (?,?)',
                           (SCHEMA_VERSION, datetime.now(timezone.utc).isoformat()))
            raw.commit()
            return
        statements = [
            'CREATE TABLE tracking_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
            'CREATE TABLE tracking_meta (catalog_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL)',
            '''CREATE TABLE tracking_targets (id TEXT PRIMARY KEY, item_id INTEGER UNIQUE,
               title TEXT NOT NULL, media_type TEXT NOT NULL, profile_id TEXT, linked_to TEXT, snapshot_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1,
               FOREIGN KEY(item_id) REFERENCES media_items(id) ON DELETE SET NULL)''',
            '''CREATE TABLE tracking_item_links (item_id INTEGER PRIMARY KEY, target_id TEXT NOT NULL,
               FOREIGN KEY(item_id) REFERENCES media_items(id) ON DELETE CASCADE,
               FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
            '''CREATE TABLE tracking_legacy_pending (target_id TEXT PRIMARY KEY,
               FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
            '''CREATE TABLE tracking_observations (id TEXT PRIMARY KEY, target_id TEXT NOT NULL,
               field TEXT NOT NULL, raw_json TEXT NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL,
               UNIQUE(target_id,field), FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
            '''CREATE TABLE tracking_cycles (id TEXT PRIMARY KEY, target_id TEXT NOT NULL,
               data_json TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
               FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
            '''CREATE TABLE tracking_components (id TEXT PRIMARY KEY, target_id TEXT NOT NULL,
               data_json TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
               FOREIGN KEY(target_id) REFERENCES tracking_targets(id))''',
            '''CREATE TABLE tracking_entries (id TEXT PRIMARY KEY, target_id TEXT NOT NULL,
               cycle_id TEXT, component_id TEXT, date_sort TEXT, usage_sort TEXT, date_precision TEXT NOT NULL,
               data_json TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT,
               source_key TEXT UNIQUE, FOREIGN KEY(target_id) REFERENCES tracking_targets(id),
               FOREIGN KEY(cycle_id) REFERENCES tracking_cycles(id),
               FOREIGN KEY(component_id) REFERENCES tracking_components(id))''',
            '''CREATE TABLE tracking_checkpoints (id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL,
               date_sort TEXT, usage_sort TEXT, date_precision TEXT NOT NULL, data_json TEXT NOT NULL,
               revision INTEGER NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT,
               FOREIGN KEY(cycle_id) REFERENCES tracking_cycles(id))''',
            '''CREATE TABLE tracking_lists (id TEXT PRIMARY KEY, data_json TEXT NOT NULL,
               revision INTEGER NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT)''',
            '''CREATE TABLE tracking_groups (id TEXT PRIMARY KEY, data_json TEXT NOT NULL,
               revision INTEGER NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT)''',
            '''CREATE TABLE tracking_members (owner_id TEXT NOT NULL, owner_kind TEXT NOT NULL,
               position INTEGER NOT NULL, target_id TEXT NOT NULL, component_id TEXT,
               note TEXT NOT NULL, PRIMARY KEY(owner_kind,owner_id,position),
               FOREIGN KEY(target_id) REFERENCES tracking_targets(id),
               FOREIGN KEY(component_id) REFERENCES tracking_components(id))''',
            '''CREATE TABLE tracking_receipts (request_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
               response_json TEXT NOT NULL, created_at TEXT NOT NULL)''',
            'CREATE INDEX tracking_history_order ON tracking_entries(deleted_at,date_sort DESC,usage_sort DESC,created_at DESC,id)',
            'CREATE INDEX tracking_history_target ON tracking_entries(target_id,deleted_at,date_sort DESC)',
            'CREATE INDEX tracking_history_cycle ON tracking_entries(cycle_id,deleted_at)',
            'CREATE INDEX tracking_cycles_target ON tracking_cycles(target_id)',
            'CREATE INDEX tracking_components_target ON tracking_components(target_id)',
            'CREATE INDEX tracking_checkpoints_cycle ON tracking_checkpoints(cycle_id,deleted_at)',
            'CREATE INDEX tracking_members_target ON tracking_members(target_id)',
            '''INSERT INTO tracking_targets(id,item_id,title,media_type)
               SELECT lower(hex(randomblob(16))),id,title,media_type FROM media_items''',
            'INSERT INTO tracking_item_links SELECT item_id,id FROM tracking_targets',
            'INSERT INTO tracking_legacy_pending SELECT id FROM tracking_targets',
            '''CREATE TRIGGER tracking_inventory_insert AFTER INSERT ON media_items BEGIN
               INSERT INTO tracking_targets(id,item_id,title,media_type)
               VALUES(lower(hex(randomblob(16))),NEW.id,NEW.title,NEW.media_type);
               INSERT INTO tracking_item_links SELECT NEW.id,id FROM tracking_targets WHERE item_id=NEW.id;
               INSERT INTO tracking_legacy_pending SELECT id FROM tracking_targets WHERE item_id=NEW.id;
               END''',
            '''CREATE TRIGGER tracking_inventory_update AFTER UPDATE OF title,media_type ON media_items BEGIN
               UPDATE tracking_targets SET title=NEW.title,media_type=NEW.media_type
               WHERE item_id=NEW.id; END''',
            '''CREATE TRIGGER tracking_music_metadata_insert AFTER INSERT ON item_metadata
               WHEN NEW.meta_key='tracks_json' BEGIN
               INSERT OR IGNORE INTO tracking_legacy_pending SELECT target_id FROM tracking_item_links WHERE item_id=NEW.item_id;
               END''',
            '''CREATE TRIGGER tracking_music_metadata_update AFTER UPDATE OF meta_value ON item_metadata
               WHEN NEW.meta_key='tracks_json' AND NEW.meta_value IS NOT OLD.meta_value BEGIN
               INSERT OR IGNORE INTO tracking_legacy_pending SELECT target_id FROM tracking_item_links WHERE item_id=NEW.item_id;
               END''',
            '''CREATE TRIGGER tracking_inventory_delete BEFORE DELETE ON media_items BEGIN
               UPDATE tracking_targets SET snapshot_json=json_object('item',json_object('format',OLD.format),
               'metadata',json(COALESCE((SELECT json_group_object(meta_key,meta_value) FROM item_metadata WHERE item_id=OLD.id),'{}')))
               WHERE item_id=OLD.id AND snapshot_json='{}';
               UPDATE tracking_targets SET item_id=NULL WHERE item_id=OLD.id;
               DELETE FROM tracking_item_links WHERE item_id=OLD.id; END''',
        ]
        for statement in statements:
            cursor.execute(statement)
        for statement in SERIES_STATEMENTS:
            cursor.execute(statement)
        cursor.execute('INSERT INTO tracking_meta VALUES (?,?)', (str(uuid.uuid4()), SCHEMA_VERSION))
        cursor.execute('INSERT INTO tracking_migrations VALUES (?,?)',
                       (SCHEMA_VERSION, datetime.now(timezone.utc).isoformat()))
        raw.commit()
    except BaseException:
        raw.rollback()
        raise
    finally:
        raw.close()
