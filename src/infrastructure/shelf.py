"""Catalog-local shelf projection, private item flags and saved filter definitions."""
import json
import sqlite3
import uuid
from contextlib import closing, contextmanager

from infrastructure.sqlite_tracking_repository import dump, now


META_KEYS = (
    'original_title', 'barcode', 'upc', 'series_group', 'tpb', 'is_audiobook',
    'runtime', 'is_tv_series', 'studio', 'platform', 'developer', 'album_artist',
    'label', 'track_count', 'min_players', 'max_players', 'max_play_time', 'is_expansion',
)
MANUAL_LISTS = """SELECT id, json_extract(data_json,'$.name') AS name, revision
                  FROM tracking_lists WHERE deleted_at IS NULL
                  AND json_extract(data_json,'$.kind') = 'manual'
                  AND json_extract(data_json,'$.archived') = 0"""


def install_shelf(engine):
    with engine.begin() as db:
        # Inventory-only catalogs can be initialized before tracking is installed.
        if not db.exec_driver_sql("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tracking_meta'").first():
            return
        db.exec_driver_sql('''CREATE TABLE IF NOT EXISTS shelf_private (
            item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
            item_instance TEXT NOT NULL, PRIMARY KEY(item_id, item_instance))''')
        db.exec_driver_sql('''CREATE TABLE IF NOT EXISTS shelf_groups (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
            revision INTEGER NOT NULL, version INTEGER NOT NULL, rules_json TEXT NOT NULL)''')
        db.exec_driver_sql('''CREATE INDEX IF NOT EXISTS tracking_item_links_target
                              ON tracking_item_links(target_id, item_id)''')
        # tracking_inventory_delete detaches the target before the item is removed.
        # Keep its history private after the live flag cascades away.
        db.exec_driver_sql('''CREATE TRIGGER IF NOT EXISTS shelf_preserve_private
            AFTER UPDATE OF item_id ON tracking_targets
            WHEN OLD.item_id IS NOT NULL AND NEW.item_id IS NULL AND NEW.linked_to IS NULL
              AND EXISTS (SELECT 1 FROM shelf_private p JOIN item_instances i
                          ON i.item_id=p.item_id AND i.instance=p.item_instance
                          WHERE p.item_id=OLD.item_id)
            BEGIN
                UPDATE tracking_targets SET snapshot_json=json_set(NEW.snapshot_json,'$.shelf_private',1)
                WHERE id=NEW.id;
            END''')


class ShelfConflict(ValueError):
    """A stale catalog, item, list or rule definition cannot be mutated."""


class ShelfRepository:
    def __init__(self, db_path):
        self.db_path = db_path

    @contextmanager
    def _transaction(self, catalog_id=None):
        with closing(sqlite3.connect(self.db_path, timeout=30)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN' if catalog_id is None else 'BEGIN IMMEDIATE')
            current = db.execute('SELECT catalog_id FROM tracking_meta').fetchone()[0]
            if catalog_id is not None and current != catalog_id:
                raise ShelfConflict('Catalog changed. Reload before editing.')
            yield db, current

    def snapshot(self):
        with self._transaction() as (db, catalog_id):
            lists = [dict(row) for row in db.execute(MANUAL_LISTS + ' ORDER BY name COLLATE NOCASE,id')]
            memberships = {}
            for row in db.execute(f'''SELECT m.target_id, m.owner_id, max(m.component_id IS NULL) AS direct
                    FROM tracking_members m JOIN ({MANUAL_LISTS}) l ON l.id=m.owner_id
                    WHERE m.owner_kind='list' GROUP BY m.target_id, m.owner_id'''):
                all_ids, direct_ids = memberships.setdefault(row['target_id'], ([], []))
                all_ids.append(row['owner_id'])
                if row['direct']:
                    direct_ids.append(row['owner_id'])

            items = {}
            for row in db.execute('''SELECT i.item_id AS id, i.instance AS item_instance, l.target_id,
                    p.item_id IS NOT NULL AS private FROM item_instances i
                    JOIN tracking_item_links l ON l.item_id=i.item_id
                    LEFT JOIN shelf_private p ON p.item_id=i.item_id AND p.item_instance=i.instance
                    ORDER BY i.item_id'''):
                all_ids, direct_ids = memberships.get(row['target_id'], ([], []))
                items[row['id']] = dict(row, private=bool(row['private']), list_ids=all_ids,
                                        direct_list_ids=direct_ids, meta={})
            placeholders = ','.join('?' for _ in META_KEYS)
            for item_id, key, value in db.execute(f'''SELECT item_id, meta_key, meta_value FROM item_metadata
                    WHERE meta_key IN ({placeholders}) AND meta_value IS NOT NULL''', META_KEYS):
                if item_id in items:
                    items[item_id]['meta'][key] = value
            groups = []
            for row in db.execute('SELECT * FROM shelf_groups ORDER BY name COLLATE NOCASE,id'):
                group = dict(row)
                group['rules'] = json.loads(group.pop('rules_json'))
                groups.append(group)
            return dict(catalog_id=catalog_id, items=list(items.values()), lists=lists, groups=groups)

    @staticmethod
    def _check_item(db, item_id, item_instance, target_id=None):
        row = db.execute('''SELECT l.target_id FROM item_instances i
                            JOIN tracking_item_links l ON l.item_id=i.item_id
                            WHERE i.item_id=? AND i.instance=?''', (item_id, item_instance)).fetchone()
        if not row or (target_id is not None and row['target_id'] != target_id):
            raise ShelfConflict('Item or target changed. Reload before editing.')

    def set_privacy(self, item_id, catalog_id, item_instance, private):
        with self._transaction(catalog_id) as (db, _):
            self._check_item(db, item_id, item_instance)
            if private:
                db.execute('INSERT OR IGNORE INTO shelf_private(item_id,item_instance) VALUES (?,?)',
                           (item_id, item_instance))
            else:
                db.execute('DELETE FROM shelf_private WHERE item_id=? AND item_instance=?',
                           (item_id, item_instance))
            return {'private': private}

    @staticmethod
    def _check_list(db, list_id, revision=None):
        row = db.execute(MANUAL_LISTS + ' AND id=?', (list_id,)).fetchone()
        if not row or (revision is not None and row['revision'] != revision):
            raise ShelfConflict('Manual list changed or unavailable. Reload before editing.')

    @staticmethod
    def _append(db, list_id, target_id):
        position = db.execute("""SELECT count(*) FROM tracking_members
                                 WHERE owner_kind='list' AND owner_id=?""", (list_id,)).fetchone()[0]
        if position >= 10000:
            raise ShelfConflict('A list supports at most 10000 members.')
        db.execute("""INSERT INTO tracking_members(owner_kind,owner_id,position,target_id,component_id,note)
                      VALUES ('list',?,?,?,NULL,'')""", (list_id, position, target_id))

    def set_lists(self, item_id, catalog_id, item_instance, target_id, changes, new_name=None):
        with self._transaction(catalog_id) as (db, _):
            self._check_item(db, item_id, item_instance, target_id)
            for change in changes:
                list_id = change['id']
                self._check_list(db, list_id, change['revision'])
                existing = db.execute("""SELECT position FROM tracking_members WHERE owner_kind='list'
                    AND owner_id=? AND target_id=? AND component_id IS NULL""", (list_id, target_id)).fetchone()
                if bool(existing) == change['member']:
                    continue
                if change['member']:
                    self._append(db, list_id, target_id)
                else:
                    position = existing['position']
                    db.execute("""DELETE FROM tracking_members WHERE owner_kind='list'
                                  AND owner_id=? AND position=?""", (list_id, position))
                    # Compact in ascending order to avoid colliding with the unique position key.
                    tail = db.execute("""SELECT position FROM tracking_members WHERE owner_kind='list'
                        AND owner_id=? AND position>? ORDER BY position""", (list_id, position)).fetchall()
                    db.executemany("""UPDATE tracking_members SET position=position-1
                        WHERE owner_kind='list' AND owner_id=? AND position=?""", ((list_id, r[0]) for r in tail))
                db.execute('UPDATE tracking_lists SET revision=revision+1 WHERE id=?', (list_id,))
            new_list = None
            if new_name:
                list_id = str(uuid.uuid4())
                data = dump(dict(name=new_name, description='', kind='manual', archived=False))
                db.execute('INSERT INTO tracking_lists(id,data_json,revision,created_at) VALUES (?,?,1,?)',
                           (list_id, data, now()))
                self._append(db, list_id, target_id)
                new_list = dict(id=list_id, name=new_name, revision=1)
            return dict(updated=True, new_list=new_list)

    @staticmethod
    def _check_group(db, group_id, revision):
        row = db.execute('SELECT revision,version FROM shelf_groups WHERE id=?', (group_id,)).fetchone()
        if not row or row['revision'] != revision or row['version'] != 1:
            raise ShelfConflict('Group changed or requires a newer client. Reload before editing.')

    def save_group(self, catalog_id, name, description, version, rules, group_id=None, revision=None):
        with self._transaction(catalog_id) as (db, _):
            if 'listId' in rules:
                self._check_list(db, rules['listId'])
            if group_id is None:
                group_id, revision = str(uuid.uuid4()), 1
                db.execute('''INSERT INTO shelf_groups(id,name,description,revision,version,rules_json)
                              VALUES (?,?,?,?,?,?)''', (group_id, name, description, revision, version, dump(rules)))
            else:
                self._check_group(db, group_id, revision)
                revision += 1
                db.execute('UPDATE shelf_groups SET name=?,description=?,revision=?,rules_json=? WHERE id=?',
                           (name, description, revision, dump(rules), group_id))
            return dict(id=group_id, name=name, description=description, revision=revision,
                        version=version, rules=rules)

    def delete_group(self, group_id, catalog_id, revision):
        with self._transaction(catalog_id) as (db, _):
            self._check_group(db, group_id, revision)
            db.execute('DELETE FROM shelf_groups WHERE id=?', (group_id,))
            return {'deleted': True}
