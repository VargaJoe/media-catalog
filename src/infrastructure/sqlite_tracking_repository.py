"""Catalog-scoped personal activity, progression and ordered collections."""
import hashlib
import json
import math
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone

from domain.tracking import UsageDate, assert_date_order, date_bounds, resolve_profile
from infrastructure.tracking_schema import SCHEMA_VERSION


def now():
    return datetime.now(timezone.utc).isoformat()


def dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def usage_order(occurred):
    """A deterministic sort aid; it never replaces the supplied usage date."""
    if occurred['precision'] == 'unknown':
        return None
    if occurred['precision'] != 'instant':
        return date_bounds(occurred)[0] + 'T00:00:00.0'
    value = occurred['value'].upper()
    fraction = re.search(r'\.([0-9]+)', value)
    digits = fraction[1].rstrip('0') if fraction else ''
    second = datetime.fromisoformat(value).replace(microsecond=0).astimezone(timezone.utc)
    return second.strftime('%Y-%m-%dT%H:%M:%S') + '.' + (digits or '0')


class TrackingError(ValueError):
    def __init__(self, detail, status=422):
        super().__init__(detail)
        self.status = status


class SQLiteTrackingRepository:
    TABLES = {'cycle': 'tracking_cycles', 'entry': 'tracking_entries',
              'checkpoint': 'tracking_checkpoints', 'component': 'tracking_components',
              'list': 'tracking_lists', 'group': 'tracking_groups'}

    def __init__(self, db_path='library.db', *, visibility='all'):
        self.db_path = str(db_path)
        if visibility not in ('all', 'normal', 'private'):
            raise TrackingError('Unknown visibility')
        # Migrations always read the full catalog, even on a filtered first visit.
        self.visibility = 'all'
        with self.connection() as db:
            row = db.execute('SELECT * FROM tracking_meta').fetchone()
            self.catalog_id = row['catalog_id']
            if row['schema_version'] != SCHEMA_VERSION:
                raise TrackingError('Unsupported tracking schema', 409)
            if db.execute('SELECT 1 FROM tracking_legacy_pending LIMIT 1').fetchone():
                db.execute('BEGIN IMMEDIATE')
                self._migrate_legacy(db)
        self.visibility = visibility

    def _visible_catalog(self, db):
        """Connection-local read views filter counts, searches and pages at source.

        Shadow only on opt-in reads. Commands, exports and migration receipts
        always use the full tables. Member positions remain absolute for edits.
        """
        private = int(self.visibility == 'private')
        db.execute(f'''CREATE TEMP VIEW media_items AS SELECT i.* FROM main.media_items i
            WHERE EXISTS (SELECT 1 FROM main.item_instances x JOIN main.shelf_private p
                ON p.item_id=x.item_id AND p.item_instance=x.instance WHERE x.item_id=i.id)={private}''')
        db.execute('''CREATE TEMP VIEW tracking_item_links AS
            SELECT l.* FROM main.tracking_item_links l JOIN media_items i ON i.id=l.item_id''')
        # A shared work keeps its original primary if visible. Otherwise the
        # first visible edition supplies both the search key and display data.
        # Only a genuinely removed work may fall back to its retained snapshot.
        db.execute(f'''CREATE TEMP VIEW tracking_targets AS
            SELECT t.id,i.id AS item_id,coalesce(i.title,t.title) AS title,
                coalesce(i.media_type,t.media_type) AS media_type,t.profile_id,t.linked_to,t.snapshot_json,t.revision
            FROM main.tracking_targets t LEFT JOIN media_items i ON i.id=coalesce(
                (SELECT id FROM media_items WHERE id=t.item_id),
                (SELECT item_id FROM tracking_item_links WHERE target_id=t.id ORDER BY item_id LIMIT 1))
            WHERE i.id IS NOT NULL OR (
                t.item_id IS NULL AND NOT EXISTS (SELECT 1 FROM main.tracking_item_links WHERE target_id=t.id)
                AND coalesce(json_extract(t.snapshot_json,'$.shelf_private'),0)={private})''')
        db.execute('''CREATE TEMP VIEW tracking_observations AS
            SELECT o.* FROM main.tracking_observations o JOIN tracking_targets t ON t.id=o.target_id
            JOIN main.tracking_targets original ON original.id=t.id AND original.item_id IS t.item_id''')
        db.execute('''CREATE TEMP VIEW tracking_members AS
            SELECT m.* FROM main.tracking_members m JOIN tracking_targets t ON t.id=m.target_id''')
        for kind in ('list', 'group'):
            # Empty collections must remain available when adding the first item.
            db.execute(f'''CREATE TEMP VIEW tracking_{kind}s AS SELECT c.* FROM main.tracking_{kind}s c
                WHERE NOT EXISTS (SELECT 1 FROM main.tracking_members WHERE owner_kind='{kind}' AND owner_id=c.id)
                   OR EXISTS (SELECT 1 FROM tracking_members WHERE owner_kind='{kind}' AND owner_id=c.id)''')
        db.execute('''CREATE TEMP VIEW tracking_series_provenance AS
            SELECT p.* FROM main.tracking_series_provenance p JOIN tracking_item_links l
            ON l.item_id=p.item_id AND l.target_id=p.target_id''')
        db.execute('''CREATE TEMP VIEW tracking_series_links AS
            SELECT s.* FROM main.tracking_series_links s WHERE EXISTS (
                SELECT 1 FROM tracking_series_provenance p WHERE p.candidate_id=s.candidate_id)''')
        db.execute('PRAGMA query_only=ON')

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.db_path, timeout=30)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            if self.visibility != 'all':
                self._visible_catalog(db)
                db.execute('BEGIN')
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def _text(value, name, maximum=4000, required=False):
        if not isinstance(value, str) or len(value) > maximum or (required and not value.strip()):
            raise TrackingError(f'{name} must be {"non-empty " if required else ""}text, at most {maximum} characters')
        return value

    @staticmethod
    def _number(value, name, nullable=False):
        if nullable and value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0 or value > 1e12:
            raise TrackingError(f'{name} must be finite and between 0 and 1e12')
        return value

    @staticmethod
    def _date(value=None):
        return UsageDate.model_validate({'precision': 'unknown'} if value is None else value).model_dump()

    @staticmethod
    def _keys(payload, allowed):
        extra = set(payload) - set(allowed) - {'id', 'expected_revision'}
        if extra:
            raise TrackingError(f'Unsupported fields: {", ".join(sorted(extra))}')

    def _target(self, db, target_id):
        if not isinstance(target_id, str) or not 1 <= len(target_id) <= 64:
            raise TrackingError('A valid target id is required', 404)
        row = db.execute('SELECT * FROM tracking_targets WHERE id=?', (target_id,)).fetchone()
        if not row:
            raise TrackingError('Tracking target does not exist in this catalog', 404)
        target = dict(row)
        if target['linked_to']:
            raise TrackingError('This edition now shares another target. Reopen it from the catalog.', 409)
        links = db.execute('SELECT item_id FROM tracking_item_links WHERE target_id=? ORDER BY item_id', (target_id,)).fetchall()
        target['item_ids'] = [r[0] for r in links]
        item = db.execute('SELECT * FROM media_items WHERE id=?', (target['item_id'],)).fetchone()
        if item is None and links:
            item = db.execute('SELECT * FROM media_items WHERE id=?', (links[0][0],)).fetchone()
            target['item_id'] = links[0][0]
        snapshot = json.loads(target.pop('snapshot_json'))
        metadata = snapshot.get('metadata', {}) if not item else {}
        if item:
            for entry in db.execute('SELECT meta_key,meta_value FROM item_metadata WHERE item_id=?', (item['id'],)):
                try:
                    metadata[entry[0]] = json.loads(entry[1])
                except (ValueError, TypeError):
                    metadata[entry[0]] = entry[1]
            target['title'], target['media_type'] = item['title'], item['media_type']
            target['cover_image'] = dict(item).get('cover_image')
            target['collection_status'] = dict(item).get('collection_status')
        if not item:
            target['cover_image'] = snapshot.get('item', {}).get('cover_image')
        target['profile'] = resolve_profile(dict(item) if item else {**snapshot.get('item', {}), **target}, metadata, target['profile_id'])
        inferred = resolve_profile(dict(item) if item else {**snapshot.get('item', {}), **target}, metadata)
        target['profile_metadata_changed'] = bool(target['profile_id'] and target['profile_id'] != inferred['id'])
        return target

    @staticmethod
    def _freeze_profile(db, target):
        if target['profile_id'] is None:
            db.execute('UPDATE tracking_targets SET profile_id=?,revision=revision+1 WHERE id=? AND profile_id IS NULL',
                       (target['profile']['id'], target['id']))

    def info(self):
        from domain.tracking import list_profiles
        return {'catalog_id': self.catalog_id, 'schema_version': SCHEMA_VERSION, 'profiles': list_profiles()}

    @staticmethod
    def _record(row):
        if row is None:
            raise TrackingError('Tracking record not found', 404)
        record = dict(row)
        record.update(json.loads(record.pop('data_json')))
        return record

    def _get(self, db, entity, identity, expected=None, include_deleted=False):
        if not isinstance(identity, str) or not 1 <= len(identity) <= 64:
            raise TrackingError('A valid record id is required', 404)
        row = db.execute(f'SELECT * FROM {self.TABLES[entity]} WHERE id=?', (identity,)).fetchone()
        record = self._record(row)
        if record.get('deleted_at') and not include_deleted:
            raise TrackingError('This record was deleted', 404)
        if expected is not None and (type(expected) is not int or expected != record['revision']):
            raise TrackingError('This record changed in another client. Reload before editing.', 409)
        return record

    def _insert(self, db, entity, data, **columns):
        identity = str(uuid.uuid4())
        values = {'id': identity, **columns, 'data_json': dump(data), 'revision': 1, 'created_at': now()}
        db.execute(f'INSERT INTO {self.TABLES[entity]} ({",".join(values)}) VALUES ({",".join("?" for _ in values)})', tuple(values.values()))
        return self._get(db, entity, identity)

    def _update(self, db, entity, old, data, **columns):
        values = {'data_json': dump(data), 'revision': old['revision'] + 1, **columns}
        db.execute(f'UPDATE {self.TABLES[entity]} SET {",".join(k+"=?" for k in values)} WHERE id=?', (*values.values(), old['id']))
        return self._get(db, entity, old['id'], include_deleted=True)

    def _migrate_legacy(self, db):
        for pending in db.execute('SELECT target_id FROM tracking_legacy_pending').fetchall():
            target_id = pending[0]
            target = self._target(db, target_id)
            item = db.execute('SELECT * FROM media_items WHERE id=?', (target['item_id'],)).fetchone()
            if not item:
                db.execute('DELETE FROM tracking_legacy_pending WHERE target_id=?', (target_id,))
                continue
            item = dict(item)
            if db.execute('SELECT 1 FROM tracking_observations WHERE target_id=? LIMIT 1', (target_id,)).fetchone():
                # Metadata may arrive after an import's base-item commit. Reuse
                # its structure, but never reinterpret later legacy field edits
                # as another reading/listening event.
                if target['profile']['id'] == 'music':
                    self._migrate_music_components(db, target_id, target['item_id'])
                db.execute('DELETE FROM tracking_legacy_pending WHERE target_id=?', (target_id,))
                continue
            dates = []
            raw = item.get('reading_dates')
            status, detail = 'preserved', 'Original catalog value retained without rewriting it.'
            if raw:
                try:
                    parsed = json.loads(raw)
                    if not isinstance(parsed, list) or not all(isinstance(v, str) for v in parsed):
                        raise ValueError()
                    for value in parsed:
                        precision = {4: 'year', 7: 'month', 10: 'day'}.get(len(value))
                        if precision is None:
                            raise ValueError()
                        dates.append(self._date({'precision': precision, 'value': value}))
                    if len({dump(date) for date in dates}) != len(dates):
                        raise ValueError('Duplicate legacy dates need review')
                    status, detail = 'converted', 'Unambiguous dates converted; original text retained.'
                except ValueError:
                    dates = []
                    status, detail = 'review', 'Ambiguous or malformed reading dates require review; no dates invented.'
            for field in ('read_it', 'reading_dates', 'series', 'issue_no', 'rating'):
                db.execute('INSERT OR IGNORE INTO tracking_observations VALUES (?,?,?,?,?,?)',
                           (str(uuid.uuid4()), target_id, field, dump(item.get(field)), status if field == 'reading_dates' else 'preserved', detail))
            if target['profile']['can_track'] and target['profile']['can_complete']:
                if not dates and item.get('read_it'):
                    dates = [self._date()]
                if dates:
                    self._freeze_profile(db, target)
                for index, occurred in enumerate(dates):
                    source_key = f'legacy:{target_id}:{index}'
                    if db.execute('SELECT 1 FROM tracking_entries WHERE source_key=?', (source_key,)).fetchone():
                        continue
                    bounds = date_bounds(occurred)
                    self._insert(db, 'entry', {'kind': 'completed', 'occurred': occurred, 'note': 'Imported legacy reading history', 'duration_seconds': None},
                                 target_id=target_id, cycle_id=None, component_id=None, date_sort=bounds[0], usage_sort=usage_order(occurred), date_precision=occurred['precision'], source_key=source_key)
            if target['profile']['id'] == 'music':
                self._migrate_music_components(db, target_id, target['item_id'])
            db.execute('DELETE FROM tracking_legacy_pending WHERE target_id=?', (target_id,))

    def _migrate_music_components(self, db, target_id, item_id):
        row = db.execute("SELECT meta_value FROM item_metadata WHERE item_id=? AND meta_key='tracks_json'", (item_id,)).fetchone()
        if not row:
            return
        raw = row[0]
        try:
            tracks = json.loads(raw)
            if isinstance(tracks, str):
                tracks = json.loads(tracks)
            if not isinstance(tracks, list) or len(tracks) > 10000:
                raise ValueError('Track list must contain at most 10000 tracks')
            known = set()
            for track in tracks:
                if not isinstance(track, dict) or type(track.get('disc')) is not int or type(track.get('track')) is not int or min(track['disc'], track['track']) < 1:
                    raise ValueError('Track identity requires positive disc and track numbers')
                if (track['disc'], track['track']) in known:
                    raise ValueError('Duplicate disc/track identity needs review')
                known.add((track['disc'], track['track']))
                self._text(track.get('title', ''), 'track title', 300)
                self._number(track.get('length_seconds'), 'track duration', True)
        except ValueError as error:
            db.execute('INSERT OR IGNORE INTO tracking_observations VALUES (?,?,?,?,?,?)',
                       (str(uuid.uuid4()), target_id, 'tracks_json', dump(raw), 'review', str(error)))
            return
        discs = {}
        for track in tracks:
            disc = track['disc']
            if disc not in discs:
                source_key = f'music:{target_id}:disc:{disc}'
                existing = db.execute("SELECT * FROM tracking_components WHERE target_id=? AND json_extract(data_json,'$.source_key')=?", (target_id, source_key)).fetchone()
                component = self._record(existing) if existing else self._insert(db, 'component', {'parent_id': None, 'kind': 'disc', 'title': f'Disc {disc}',
                    'position': disc * 1000000, 'required': True, 'available': True, 'duration_seconds': None,
                    'source_key': source_key}, target_id=target_id)
                discs[disc] = component['id']
            source_key = f'music:{target_id}:disc:{disc}:track:{track["track"]}'
            if db.execute("SELECT 1 FROM tracking_components WHERE target_id=? AND json_extract(data_json,'$.source_key')=?", (target_id, source_key)).fetchone():
                continue
            self._insert(db, 'component', {'parent_id': discs[disc], 'kind': 'track',
                'title': track.get('title') or f'Track {track["track"]}', 'position': disc * 1000000 + track['track'],
                'required': True, 'available': True, 'duration_seconds': track.get('length_seconds'),
                'source_key': source_key}, target_id=target_id)
        if tracks:
            self._freeze_profile(db, self._target(db, target_id))
        db.execute('INSERT OR IGNORE INTO tracking_observations VALUES (?,?,?,?,?,?)',
                   (str(uuid.uuid4()), target_id, 'tracks_json', dump(raw), 'converted', 'Existing disc/track identities reused without creating play events.'))

    def command(self, request_id, catalog_id, operation, payload):
        try:
            uuid.UUID(request_id)
        except (ValueError, TypeError, AttributeError):
            raise TrackingError('request_id must be a UUID')
        if catalog_id != self.catalog_id:
            raise TrackingError('The selected catalog changed. Reload this view.', 409)
        if not isinstance(payload, dict) or len(dump(payload).encode()) > 256000:
            raise TrackingError('Command payload is too large')
        fingerprint = hashlib.sha256(dump([catalog_id, operation, payload]).encode()).hexdigest()
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            receipt = db.execute('SELECT * FROM tracking_receipts WHERE request_id=?', (request_id,)).fetchone()
            if receipt:
                if receipt['request_hash'] != fingerprint:
                    raise TrackingError('This request id was already used for a different operation', 409)
                return json.loads(receipt['response_json'])
            result = self._dispatch(db, operation, payload)
            response = {'catalog_id': self.catalog_id, 'result': result}
            db.execute('INSERT INTO tracking_receipts VALUES (?,?,?,?)', (request_id, fingerprint, dump(response), now()))
            return response

    def _dispatch(self, db, operation, p):
        if operation == 'link_legacy_series':
            from infrastructure.legacy_series import LegacySeries
            return LegacySeries(self).apply(db, p)
        if operation in {f'{action}_{entity}_member' for action in ('insert', 'move', 'update', 'remove') for entity in ('list', 'group')}:
            return self._member_command(db, operation, p)
        if operation in ('set_list_members', 'set_group_members'):
            return self._set_members(db, operation.split('_')[1], p)
        if operation == 'set_profile':
            self._keys(p, {'target_id', 'profile_id'})
            target = self._target(db, p.get('target_id'))
            if type(p.get('expected_revision')) is not int or p['expected_revision'] != target['revision']:
                raise TrackingError('Target changed; reload before editing', 409)
            # Existing history cannot be made invalid by a profile reinterpretation.
            if any(db.execute(f'SELECT 1 FROM {table} WHERE target_id=? LIMIT 1', (target['id'],)).fetchone()
                   for table in ('tracking_cycles', 'tracking_entries', 'tracking_components')):
                raise TrackingError('Choose a tracking interpretation before recording activity', 409)
            compatible = {'book': {'book', 'audiobook'}, 'comic': {'comic', 'manga'},
                          'movie': {'movie', 'tv_series'}, 'game': {'game', 'hardware'},
                          'board_game': {'board_game', 'card_game'}, 'music': {'music'}}
            if not isinstance(p.get('profile_id'), str) or p['profile_id'] not in compatible.get(target['media_type'], {target['profile']['id']}):
                raise TrackingError('Choose a compatible interpretation for this inventory media type')
            resolve_profile(target, {}, p.get('profile_id'))
            db.execute('UPDATE tracking_targets SET profile_id=?,revision=revision+1 WHERE id=?', (p['profile_id'], target['id']))
            return self._target(db, target['id'])
        if operation == 'link_targets':
            return self._link(db, p)
        if operation == 'bulk_complete':
            self._keys(p, {'cycle_id', 'component_ids', 'occurred', 'note'})
            cycle = self._get(db, 'cycle', p.get('cycle_id'))
            ids = p.get('component_ids')
            if not isinstance(ids, list) or not 1 <= len(ids) <= 500 or any(not isinstance(identity, str) or not identity for identity in ids) or len(set(ids)) != len(ids):
                raise TrackingError('Select 1 to 500 distinct known components')
            return [self._dispatch(db, 'create_entry', {'target_id': cycle['target_id'], 'cycle_id': cycle['id'],
                    'component_id': component_id, 'kind': 'completed', 'occurred': p.get('occurred'), 'note': p.get('note', '')}) for component_id in ids]
        try:
            action, entity = operation.split('_', 1)
        except ValueError:
            raise TrackingError('Unknown tracking operation')
        if entity not in self.TABLES or action not in ('create', 'update', 'delete', 'restore'):
            raise TrackingError('Unknown tracking operation')
        old = None
        if action != 'create':
            if type(p.get('expected_revision')) is not int:
                raise TrackingError('expected_revision is required')
            old = self._get(db, entity, p.get('id'), p['expected_revision'], include_deleted=action == 'restore')
        if action in ('delete', 'restore'):
            self._keys(p, set())
            if entity not in ('entry', 'checkpoint', 'list', 'group'):
                raise TrackingError('This record cannot be deleted; preserve its history')
            if action == 'restore' and entity == 'checkpoint':
                cycle = self._get(db, 'cycle', old['cycle_id'])
                total = 100 if old['unit'] == 'percent' else cycle['total'] if old['unit'] == cycle['unit'] else None
                if total is not None and old['amount'] > total:
                    raise TrackingError('This checkpoint exceeds the current total. Correct the total before restoring it.', 409)
            db.execute(f'UPDATE {self.TABLES[entity]} SET deleted_at=?,revision=revision+1 WHERE id=?',
                       (now() if action == 'delete' else None, old['id']))
            return self._get(db, entity, old['id'], include_deleted=True)
        handlers = {'cycle': self._cycle, 'entry': self._entry, 'checkpoint': self._checkpoint,
                    'component': self._component, 'list': self._collection, 'group': self._collection}
        return handlers[entity](db, p, old, entity)

    def _cycle(self, db, p, old, entity):
        self._keys(p, {'target_id', 'label', 'unit', 'total', 'status', 'started', 'ended'})
        data = {k: (old or {}).get(k, default) for k, default in {'label': '', 'unit': None, 'total': None,
                'status': 'active', 'started': self._date(), 'ended': self._date()}.items()}
        data.update({k: v for k, v in p.items() if k in data})
        target_id = p.get('target_id', (old or {}).get('target_id'))
        target = self._target(db, target_id)
        profile = target['profile']
        if not profile['can_track']:
            raise TrackingError('This item supports lists but has no consumption progress')
        if data['unit'] not in profile['allowed_units']:
            raise TrackingError('This progress unit is not supported by this media profile')
        if data['status'] not in ('active', 'paused', 'abandoned', 'completed'):
            raise TrackingError('Invalid progress status')
        if data['status'] == 'completed' and not profile['can_complete']:
            raise TrackingError('Recurring media use session counts instead of completion')
        data['label'] = self._text(data['label'], 'label', 200)
        data['total'] = self._number(data['total'], 'total', True)
        if data['unit'] == 'percent' and data['total'] not in (None, 100):
            raise TrackingError('Percentage progress has a total of 100')
        if data['unit'] == 'percent':
            data['total'] = 100
        data['started'], data['ended'] = self._date(data['started']), self._date(data['ended'])
        assert_date_order(data['started'], data['ended'])
        if old:
            if data['total'] is not None:
                maximum = db.execute("SELECT max(CAST(json_extract(data_json,'$.amount') AS REAL)) FROM tracking_checkpoints WHERE cycle_id=? AND deleted_at IS NULL AND json_extract(data_json,'$.unit')=?", (old['id'], data['unit'])).fetchone()[0]
                if maximum is not None and maximum > data['total']:
                    raise TrackingError('The total is smaller than existing progress. Correct the checkpoints first.', 409)
            if (target_id != old['target_id'] or data['unit'] != old['unit']) and db.execute(
                    'SELECT 1 FROM tracking_checkpoints WHERE cycle_id=? LIMIT 1', (old['id'],)).fetchone():
                raise TrackingError('A cycle with checkpoints cannot change target or primary unit', 409)
            if target_id != old['target_id']:
                raise TrackingError('Cycle target is immutable')
            return self._update(db, entity, old, data)
        self._freeze_profile(db, target)
        return self._insert(db, entity, data, target_id=target_id)

    def _entry(self, db, p, old, entity):
        self._keys(p, {'target_id', 'cycle_id', 'component_id', 'kind', 'occurred', 'note', 'duration_seconds'})
        data = {k: (old or {}).get(k, default) for k, default in {'kind': 'session', 'occurred': self._date(), 'note': '', 'duration_seconds': None}.items()}
        data.update({k: v for k, v in p.items() if k in data})
        target_id = p.get('target_id', (old or {}).get('target_id'))
        target = self._target(db, target_id)
        if not target['profile']['can_track']:
            raise TrackingError('Hardware is listable but has no consumption history')
        if data['kind'] not in ('session', 'completed'):
            raise TrackingError('Invalid usage kind')
        if data['kind'] == 'completed' and not target['profile']['can_complete'] and not p.get('component_id', (old or {}).get('component_id')):
            raise TrackingError('Record a session for this recurring media')
        cycle_id = p.get('cycle_id', (old or {}).get('cycle_id'))
        component_id = p.get('component_id', (old or {}).get('component_id'))
        for kind, identity in (('cycle', cycle_id), ('component', component_id)):
            if identity is not None and self._get(db, kind, identity)['target_id'] != target_id:
                raise TrackingError(f'{kind} belongs to a different target')
        if old and target_id != old['target_id']:
            raise TrackingError('Entry target is immutable')
        data['occurred'] = self._date(data['occurred'])
        data['note'] = self._text(data['note'], 'note')
        data['duration_seconds'] = self._number(data['duration_seconds'], 'duration_seconds', True)
        columns = dict(target_id=target_id, cycle_id=cycle_id, component_id=component_id,
                       date_sort=date_bounds(data['occurred'])[0], usage_sort=usage_order(data['occurred']), date_precision=data['occurred']['precision'])
        self._freeze_profile(db, target)
        return self._update(db, entity, old, data, **columns) if old else self._insert(db, entity, data, **columns)

    def _checkpoint(self, db, p, old, entity):
        self._keys(p, {'cycle_id', 'unit', 'amount', 'occurred', 'note'})
        cycle_id = p.get('cycle_id', (old or {}).get('cycle_id'))
        cycle = self._get(db, 'cycle', cycle_id)
        target = self._target(db, cycle['target_id'])
        data = {k: (old or {}).get(k, default) for k, default in {'unit': cycle['unit'], 'amount': None, 'occurred': self._date(), 'note': ''}.items()}
        data.update({k: v for k, v in p.items() if k in data})
        if data['unit'] not in target['profile']['allowed_units']:
            raise TrackingError('Unsupported checkpoint unit')
        data['amount'] = self._number(data['amount'], 'amount')
        total = 100 if data['unit'] == 'percent' else cycle['total'] if data['unit'] == cycle['unit'] else None
        if total is not None and data['amount'] > total:
            raise TrackingError('Progress exceeds the known total; correct the total first')
        data['occurred'], data['note'] = self._date(data['occurred']), self._text(data['note'], 'note')
        if old and cycle_id != old['cycle_id']:
            raise TrackingError('Checkpoint cycle is immutable')
        columns = dict(cycle_id=cycle_id, date_sort=date_bounds(data['occurred'])[0], usage_sort=usage_order(data['occurred']), date_precision=data['occurred']['precision'])
        return self._update(db, entity, old, data, **columns) if old else self._insert(db, entity, data, **columns)

    def _component(self, db, p, old, entity):
        self._keys(p, {'target_id', 'parent_id', 'kind', 'title', 'position', 'required', 'available', 'duration_seconds'})
        target_id = p.get('target_id', (old or {}).get('target_id'))
        target = self._target(db, target_id)
        data = {k: (old or {}).get(k, default) for k, default in {'parent_id': None, 'kind': None, 'title': '',
                'position': 0, 'required': True, 'available': True, 'duration_seconds': None}.items()}
        data.update({k: v for k, v in p.items() if k in data})
        if data['kind'] not in target['profile']['component_kinds']:
            raise TrackingError('Unsupported component kind for this media')
        data['title'] = self._text(data['title'], 'title', 300, True)
        data['position'] = self._number(data['position'], 'position')
        data['duration_seconds'] = self._number(data['duration_seconds'], 'duration_seconds', True)
        if type(data['required']) is not bool or type(data['available']) is not bool:
            raise TrackingError('Component availability and required flags must be booleans')
        seen = {old['id']} if old else set()
        parent_id = data['parent_id']
        while parent_id is not None:
            if not isinstance(parent_id, str) or not parent_id or parent_id in seen:
                raise TrackingError('Component hierarchy cannot contain a cycle')
            seen.add(parent_id)
            parent = self._get(db, entity, parent_id)
            if parent['target_id'] != target_id:
                raise TrackingError('Component parent belongs to a different target')
            parent_id = parent['parent_id']
        if old and target_id != old['target_id']:
            raise TrackingError('Component target is immutable')
        self._freeze_profile(db, target)
        return self._update(db, entity, old, data) if old else self._insert(db, entity, data, target_id=target_id)

    def _collection(self, db, p, old, entity):
        defaults = {'name': '', 'description': '', 'kind': 'manual', 'archived': False} if entity == 'list' else {
            'name': '', 'kind': 'series', 'state': 'ongoing', 'known_complete': False}
        self._keys(p, defaults)
        data = {k: (old or {}).get(k, v) for k, v in defaults.items()}
        data.update({k: v for k, v in p.items() if k in data})
        data['name'] = self._text(data['name'], 'name', 200, True)
        if entity == 'list':
            data['description'] = self._text(data['description'], 'description')
            if data['kind'] not in ('manual', 'goal') or type(data['archived']) is not bool:
                raise TrackingError('Invalid list kind or archive flag')
        elif data['kind'] not in ('series', 'season', 'arc', 'franchise') or data['state'] not in ('ongoing', 'ended') or type(data['known_complete']) is not bool:
            raise TrackingError('Invalid structural group definition')
        return self._update(db, entity, old, data) if old else self._insert(db, entity, data)

    def _set_members(self, db, entity, p):
        self._keys(p, {'members'})
        old = self._get(db, entity, p.get('id'), p.get('expected_revision', -1))
        members = p.get('members')
        if not isinstance(members, list) or len(members) > 10000:
            raise TrackingError('A collection supports at most 10000 members')
        seen, rows = set(), []
        for index, member in enumerate(members):
            if not isinstance(member, dict) or set(member) - {'target_id', 'component_id', 'note'}:
                raise TrackingError('Invalid collection member')
            target_id, component_id = member.get('target_id'), member.get('component_id')
            self._target(db, target_id)
            if component_id is not None:
                if entity == 'group' or self._get(db, 'component', component_id)['target_id'] != target_id:
                    raise TrackingError('Component does not belong to this list target')
            key = (target_id, component_id)
            if key in seen:
                raise TrackingError('Duplicate collection member')
            seen.add(key)
            rows.append((old['id'], entity, index, target_id, component_id, self._text(member.get('note', ''), 'member note')))
        db.execute('DELETE FROM tracking_members WHERE owner_kind=? AND owner_id=?', (entity, old['id']))
        db.executemany('INSERT INTO tracking_members VALUES (?,?,?,?,?,?)', rows)
        db.execute(f'UPDATE {self.TABLES[entity]} SET revision=revision+1 WHERE id=?', (old['id'],))
        return self._collection_detail(db, entity, old['id'])

    def _link(self, db, p):
        self._keys(p, {'other_id', 'other_expected_revision'})
        target, other = self._target(db, p.get('id')), self._target(db, p.get('other_id'))
        if target['id'] == other['id']:
            raise TrackingError('Select two distinct targets')
        if type(p.get('expected_revision')) is not int or type(p.get('other_expected_revision')) is not int or p['expected_revision'] != target['revision'] or p['other_expected_revision'] != other['revision']:
            raise TrackingError('Target changed; reload before linking', 409)
        if target['media_type'] != other['media_type'] or target['profile']['id'] != other['profile']['id']:
            raise TrackingError('Only compatible editions can share tracking')
        if any(db.execute(f'SELECT 1 FROM {table} WHERE target_id=? LIMIT 1', (other['id'],)).fetchone()
               for table in ('tracking_cycles', 'tracking_entries', 'tracking_components', 'tracking_members')):
            raise TrackingError('The other target has personal data; review and reconcile it before linking', 409)
        db.execute('UPDATE tracking_item_links SET target_id=? WHERE target_id=?', (target['id'], other['id']))
        db.execute('UPDATE tracking_targets SET item_id=NULL,linked_to=?,revision=revision+1 WHERE id=?', (target['id'], other['id']))
        db.execute('UPDATE tracking_targets SET revision=revision+1 WHERE id=?', (target['id'],))
        return self._target(db, target['id'])

    def targets(self, limit=50, offset=0, q='', media_type=None):
        with self.connection() as db:
            where, args = self._filter(q=q, media_type=media_type)
            total = db.execute('SELECT count(*) FROM tracking_targets t WHERE '+where, args).fetchone()[0]
            rows = db.execute('SELECT t.id FROM tracking_targets t WHERE '+where+' ORDER BY t.title,t.id LIMIT ? OFFSET ?', (*args, limit, offset)).fetchall()
            return {'items': [self._target(db, r[0]) for r in rows], 'total': total, 'limit': limit, 'offset': offset}

    @staticmethod
    def _filter(q='', media_type=None, target_id=None):
        clauses, args = ['t.linked_to IS NULL'], []
        if q:
            clauses.append("t.title LIKE ? ESCAPE '\\'")
            args.append('%'+q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')+'%')
        if media_type:
            clauses.append('t.media_type=?')
            args.append(media_type)
        if target_id:
            clauses.append('t.id=?')
            args.append(target_id)
        return ' AND '.join(clauses), args

    def detail(self, target_id=None, item_id=None):
        with self.connection() as db:
            if item_id is not None:
                link = db.execute('SELECT target_id FROM tracking_item_links WHERE item_id=?', (item_id,)).fetchone()
                if not link:
                    raise TrackingError('Item has no tracking target', 404)
                target_id = link[0]
            target = self._target(db, target_id)
            result = {'target': target, 'counts': {}}
            for entity in ('cycle', 'entry', 'component'):
                deleted = ' AND deleted_at IS NULL' if entity == 'entry' else ''
                plural = {'cycle': 'cycles', 'entry': 'entries', 'component': 'components'}[entity]
                result['counts'][plural] = db.execute(f'SELECT count(*) FROM {self.TABLES[entity]} WHERE target_id=?'+deleted, (target_id,)).fetchone()[0]
                limit = 200 if entity == 'component' else 50
                result[plural] = [self._record(r) for r in db.execute(
                    f'SELECT * FROM {self.TABLES[entity]} WHERE target_id=?'+deleted+' ORDER BY created_at DESC,id LIMIT ?', (target_id, limit))]
            result['checkpoints'] = [self._record(r) for r in db.execute('''SELECT p.* FROM tracking_checkpoints p
                JOIN tracking_cycles c ON p.cycle_id=c.id WHERE c.target_id=? AND p.deleted_at IS NULL ORDER BY p.created_at DESC,p.id LIMIT 50''', (target_id,))]
            result['counts']['checkpoints'] = db.execute('''SELECT count(*) FROM tracking_checkpoints p JOIN tracking_cycles c
                ON p.cycle_id=c.id WHERE c.target_id=? AND p.deleted_at IS NULL''', (target_id,)).fetchone()[0]
            for cycle in result['cycles']:
                cycle['progress'] = self._progress(db, cycle)
            result['components'].sort(key=lambda c: (c['position'], c['id']))
            current_item = db.execute('SELECT * FROM media_items WHERE id=?', (target['item_id'],)).fetchone()
            current_item = dict(current_item) if current_item else None
            result['legacy'] = []
            for row in db.execute('SELECT * FROM tracking_observations WHERE target_id=?', (target_id,)):
                observation = {**dict(row), 'raw': json.loads(row['raw_json'])}
                if current_item is not None:
                    field = row['field']
                    if field == 'tracks_json':
                        current = db.execute("SELECT meta_value FROM item_metadata WHERE item_id=? AND meta_key='tracks_json'", (target['item_id'],)).fetchone()
                        current = current[0] if current else None
                    else:
                        current = current_item.get(field)
                    observation['current_raw'] = current
                    observation['changed'] = current != observation['raw']
                    if observation['changed']:
                        observation['status'] = 'review'
                        observation['detail'] = 'The catalog value changed after migration. Original evidence and personal history are retained; reconcile explicitly without inventing another use.'
                result['legacy'].append(observation)
            for entity, plural in (('list', 'lists'), ('group', 'groups')):
                ids = db.execute(f'''SELECT DISTINCT o.id FROM {self.TABLES[entity]} o JOIN tracking_members m ON m.owner_id=o.id
                   WHERE m.owner_kind=? AND m.target_id=? AND o.deleted_at IS NULL''', (entity, target_id))
                result[plural] = []
                for row in ids.fetchall():
                    collection = self._collection_summary(db, entity, row[0])
                    collection['memberships'] = [dict(r) for r in db.execute('SELECT position,target_id,component_id,note FROM tracking_members WHERE owner_kind=? AND owner_id=? AND target_id=? ORDER BY position', (entity, row[0], target_id))]
                    result[plural].append(collection)
            return result

    def history(self, limit=50, offset=0, q='', media_type=None, target_id=None, dated=None, date_from=None, date_to=None):
        with self.connection() as db:
            where, args = self._filter(q, media_type, target_id)
            where += ' AND e.deleted_at IS NULL'
            if dated:
                where += ' AND e.date_sort IS '+('NULL' if dated == 'unknown' else 'NOT NULL')
            # Partial dates overlap the range instead of becoming exact first-day dates.
            for value in (date_from, date_to):
                if value:
                    UsageDate.model_validate({'precision': 'day', 'value': value})
            if date_to:
                where += ' AND e.date_sort<=?'
                args.append(date_to)
            if date_from:
                where += " AND (CASE e.date_precision WHEN 'year' THEN substr(e.date_sort,1,4)||'-12-31' WHEN 'month' THEN date(e.date_sort,'start of month','+1 month','-1 day') ELSE e.date_sort END)>=?"
                args.append(date_from)
            source = ' FROM tracking_entries e JOIN tracking_targets t ON e.target_id=t.id WHERE '+where
            total = db.execute('SELECT count(*)'+source, args).fetchone()[0]
            records = [self._record(r) for r in db.execute('SELECT e.*'+source+' ORDER BY e.date_sort IS NULL,e.date_sort DESC,e.usage_sort DESC,e.created_at DESC,e.id LIMIT ? OFFSET ?', (*args, limit, offset))]
            targets = {}
            for record in records:
                key = record['target_id']
                if key not in targets:
                    targets[key] = self._target(db, key)
                record['target'] = targets[key]
            return {'items': records, 'total': total, 'limit': limit, 'offset': offset}

    def _progress(self, db, cycle):
        # A window query returns one current absolute position per unit, rather
        # than materializing an arbitrarily long checkpoint history. Bounds are
        # ordering aids only; precision and original date remain intact.
        checkpoints = [self._record(r) for r in db.execute('''SELECT * FROM (
            SELECT p.*,row_number() OVER (PARTITION BY json_extract(data_json,'$.unit')
            ORDER BY COALESCE(usage_sort,date_sort,created_at) DESC,created_at DESC,id DESC) AS position_rank
            FROM tracking_checkpoints p WHERE cycle_id=? AND deleted_at IS NULL) WHERE position_rank=1''', (cycle['id'],))]
        values = {}
        for checkpoint in checkpoints:
            values[checkpoint['unit']] = {'amount': checkpoint['amount'], 'occurred': checkpoint['occurred'], 'checkpoint_id': checkpoint['id']}
        session_count = db.execute('SELECT count(*) FROM tracking_entries WHERE cycle_id=? AND deleted_at IS NULL', (cycle['id'],)).fetchone()[0]
        completed = {r[0] for r in db.execute("SELECT DISTINCT component_id FROM tracking_entries WHERE cycle_id=? AND deleted_at IS NULL AND component_id IS NOT NULL AND json_extract(data_json,'$.kind')='completed'", (cycle['id'],))}
        components = [self._record(r) for r in db.execute('SELECT * FROM tracking_components WHERE target_id=?', (cycle['target_id'],))]
        # Parent containers (season/disc) do not count as leaf episodes/tracks.
        parents = {c['parent_id'] for c in components if c['parent_id']}
        by_id = {c['id']: c for c in components}
        def eligible_component(component):
            while component:
                if not component['required'] or not component['available']:
                    return False
                component = by_id.get(component['parent_id'])
            return True
        eligible = sorted([c for c in components if c['id'] not in parents and eligible_component(c)], key=lambda c: (c['position'], c['id']))
        unit_components = [c for c in eligible if c['kind'] == cycle['unit']]
        next_component = next((c['id'] for c in eligible if c['id'] not in completed), None)
        amount = values.get(cycle['unit'], {}).get('amount', 0)
        total = cycle['total']
        if unit_components:
            amount = sum(c['id'] in completed for c in unit_components)
        if cycle['unit'] == 'session':
            amount = session_count
            total = None
        percent = min(100, amount / total * 100) if total and total > 0 else None
        groups = [self._record(r) for r in db.execute('''SELECT g.* FROM tracking_groups g JOIN tracking_members m
            ON m.owner_id=g.id WHERE m.owner_kind='group' AND m.target_id=? AND g.deleted_at IS NULL''', (cycle['target_id'],))]
        known_complete = any(g['known_complete'] and g['state'] == 'ended' for g in groups)
        return {'unit': cycle['unit'], 'amount': amount, 'total': total, 'percent': percent,
                'values': values, 'session_count': session_count, 'completed_component_ids': sorted(completed),
                'next_component_id': next_component, 'up_to_date': bool(eligible) and next_component is None,
                'structure_complete': known_complete, 'known_component_count': len(eligible)}

    def progress(self, limit=50, offset=0, q='', media_type=None, target_id=None, status=None):
        with self.connection() as db:
            where, args = self._filter(q, media_type, target_id)
            if status:
                where += " AND json_extract(c.data_json,'$.status')=?"
                args.append(status)
            source = ' FROM tracking_cycles c JOIN tracking_targets t ON c.target_id=t.id WHERE '+where
            total = db.execute('SELECT count(*)'+source, args).fetchone()[0]
            records = [self._record(r) for r in db.execute('SELECT c.*'+source+' ORDER BY c.created_at DESC,c.id LIMIT ? OFFSET ?', (*args, limit, offset))]
            for record in records:
                record['target'] = self._target(db, record['target_id'])
                record['progress'] = self._progress(db, record)
            return {'items': records, 'total': total, 'limit': limit, 'offset': offset}

    def cycle_detail(self, identity):
        with self.connection() as db:
            record = self._get(db, 'cycle', identity)
            record['target'] = self._target(db, record['target_id'])
            record['progress'] = self._progress(db, record)
            record['checkpoints'] = [self._record(r) for r in db.execute('SELECT * FROM tracking_checkpoints WHERE cycle_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT 50', (identity,))]
            record['checkpoint_count'] = db.execute('SELECT count(*) FROM tracking_checkpoints WHERE cycle_id=? AND deleted_at IS NULL', (identity,)).fetchone()[0]
            record['components'] = [self._record(r) for r in db.execute('SELECT * FROM tracking_components WHERE target_id=? ORDER BY json_extract(data_json,\'$.position\'),id LIMIT 200', (record['target_id'],))]
            return record

    def _collection_summary(self, db, entity, identity):
        record = self._get(db, entity, identity)
        record['owner_kind'] = entity
        if entity == 'group':
            record['legacy_series_sources'] = [dict(row) for row in db.execute('''SELECT candidate_id,media_family,source_field,series
                FROM tracking_series_links WHERE group_id=? ORDER BY created_at,candidate_id''', (identity,))]
        clause = ''' FROM tracking_members m WHERE m.owner_kind=? AND m.owner_id=?'''
        record['total'] = db.execute('SELECT count(*)'+clause, (entity, identity)).fetchone()[0]
        record['completed'] = db.execute('''SELECT count(*)'''+clause+''' AND (
            EXISTS(SELECT 1 FROM tracking_entries e WHERE e.target_id=m.target_id AND e.deleted_at IS NULL
                AND json_extract(e.data_json,'$.kind')='completed' AND e.component_id IS m.component_id)
            OR (m.component_id IS NULL AND EXISTS(SELECT 1 FROM tracking_cycles c WHERE c.target_id=m.target_id
                AND json_extract(c.data_json,'$.status')='completed')))''', (entity, identity)).fetchone()[0]
        return record

    def _collection_detail(self, db, entity, identity, limit=100, offset=0):
        record = self._collection_summary(db, entity, identity)
        if self.visibility != 'all':
            count = db.execute('SELECT count(*) FROM main.tracking_members WHERE owner_kind=? AND owner_id=?',
                               (entity, identity)).fetchone()[0]
            record['partial'] = record['total'] != count
        members = []
        targets = {}
        for row in db.execute('SELECT * FROM tracking_members WHERE owner_kind=? AND owner_id=? ORDER BY position LIMIT ? OFFSET ?', (entity, identity, limit, offset)):
            member = dict(row)
            key = member['target_id']
            if key not in targets:
                targets[key] = self._target(db, key)
            member['target'] = targets[key]
            clause = ' AND component_id=?' if member['component_id'] else ' AND component_id IS NULL'
            args = (key, member['component_id']) if member['component_id'] else (key,)
            entry_done = bool(db.execute("SELECT 1 FROM tracking_entries WHERE target_id=? AND deleted_at IS NULL AND json_extract(data_json,'$.kind')='completed'"+clause+' LIMIT 1', args).fetchone())
            cycle_done = not member['component_id'] and bool(db.execute("SELECT 1 FROM tracking_cycles WHERE target_id=? AND json_extract(data_json,'$.status')='completed' LIMIT 1", (key,)).fetchone())
            member['completed'] = entry_done or cycle_done
            if entity == 'group':
                member['legacy_series_sources'] = [{**json.loads(source['source_json']),
                    'candidate_id': source['candidate_id'], 'linked_at': source['linked_at']}
                    for source in db.execute('''SELECT p.* FROM tracking_series_provenance p
                        JOIN tracking_series_links s ON s.candidate_id=p.candidate_id
                        WHERE s.group_id=? AND p.target_id=? ORDER BY p.linked_at,p.item_id,p.source_fingerprint''', (identity, key))]
            members.append(member)
        record.update(members=members, limit=limit, offset=offset)
        return record

    def collections(self, entity, identity=None, limit=50, offset=0, archived=False):
        with self.connection() as db:
            if identity:
                return self._collection_detail(db, entity, identity, limit, offset)
            where = 'deleted_at IS NULL'
            if entity == 'list' and archived is not None:
                where += " AND json_extract(data_json,'$.archived')="+('1' if archived else '0')
            total = db.execute(f'SELECT count(*) FROM {self.TABLES[entity]} WHERE '+where).fetchone()[0]
            ids = db.execute(f'SELECT id FROM {self.TABLES[entity]} WHERE '+where+' ORDER BY created_at DESC,id LIMIT ? OFFSET ?', (limit, offset)).fetchall()
            return {'items': [self._collection_summary(db, entity, r[0]) for r in ids], 'total': total, 'limit': limit, 'offset': offset}

    def unified_collections(self, kind='all', limit=50, offset=0, q='', archived=False):
        if kind not in ('all', 'list', 'group'):
            raise TrackingError('Unknown collection kind')
        with self.connection() as db:
            # Unicode casefold keeps Hungarian searches and ordering consistent
            # across all collections before the single global page is selected.
            db.create_function('collection_casefold', 1, lambda value: str(value or '').casefold())
            sources, args = [], []
            for entity in ('list', 'group') if kind == 'all' else (kind,):
                where = 'deleted_at IS NULL'
                if entity == 'list' and archived is not None:
                    where += " AND json_extract(data_json,'$.archived')=?"
                    args.append(int(archived))
                if q:
                    where += " AND instr(collection_casefold(json_extract(data_json,'$.name')),?)>0"
                    args.append(q.casefold())
                sources.append(f"SELECT id,'{entity}' AS owner_kind,collection_casefold(json_extract(data_json,'$.name')) AS sort_name FROM {self.TABLES[entity]} WHERE {where}")
            source = ' UNION ALL '.join(sources)
            total = db.execute('SELECT count(*) FROM ('+source+')', args).fetchone()[0]
            rows = db.execute('SELECT * FROM ('+source+') ORDER BY sort_name,owner_kind,id LIMIT ? OFFSET ?', (*args, limit, offset)).fetchall()
            return {'items': [self._collection_summary(db, row['owner_kind'], row['id']) for row in rows],
                    'total': total, 'limit': limit, 'offset': offset}

    def series_preview(self, limit=50, offset=0, q='', candidate_id=None):
        from infrastructure.legacy_series import LegacySeries
        return LegacySeries(self).preview(limit, offset, q, candidate_id)

    def components(self, target_id, limit=200, offset=0, q=''):
        with self.connection() as db:
            self._target(db, target_id)
            where, args = 'target_id=?', [target_id]
            if q:
                where += " AND instr(lower(json_extract(data_json,'$.title')),lower(?))>0"
                args.append(q)
            count = db.execute('SELECT count(*) FROM tracking_components WHERE '+where, args).fetchone()[0]
            rows = db.execute("SELECT * FROM tracking_components WHERE "+where+" ORDER BY json_extract(data_json,'$.position'),id LIMIT ? OFFSET ?", (*args, limit, offset))
            return {'items': [self._record(r) for r in rows], 'total': count, 'limit': limit, 'offset': offset}

    def checkpoints(self, cycle_id, limit=50, offset=0):
        with self.connection() as db:
            cycle = self._get(db, 'cycle', cycle_id)
            if self.visibility != 'all':
                self._target(db, cycle['target_id'])
            count = db.execute('SELECT count(*) FROM tracking_checkpoints WHERE cycle_id=? AND deleted_at IS NULL', (cycle_id,)).fetchone()[0]
            rows = db.execute('SELECT * FROM tracking_checkpoints WHERE cycle_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT ? OFFSET ?', (cycle_id, limit, offset))
            return {'items': [self._record(r) for r in rows], 'total': count, 'limit': limit, 'offset': offset}

    def _member_command(self, db, operation, p):
        action, entity, _ = operation.split('_')
        self._keys(p, {'member', 'position', 'to_position', 'note'})
        old = self._get(db, entity, p.get('id'), p.get('expected_revision', -1))
        members = [dict(r) for r in db.execute('SELECT target_id,component_id,note FROM tracking_members WHERE owner_kind=? AND owner_id=? ORDER BY position', (entity, old['id']))]
        position = p.get('position', len(members) if action == 'insert' else None)
        maximum = len(members) if action == 'insert' else len(members)-1
        if type(position) is not int or not 0 <= position <= maximum:
            raise TrackingError('Invalid member position; reload the collection')
        if action == 'insert':
            members.insert(position, p.get('member'))
        elif action == 'remove':
            members.pop(position)
        elif action == 'update':
            members[position]['note'] = self._text(p.get('note', ''), 'member note')
        elif action == 'move':
            destination = p.get('to_position')
            if type(destination) is not int or not 0 <= destination < len(members):
                raise TrackingError('Invalid destination position')
            members.insert(destination, members.pop(position))
        return self._set_members(db, entity, {'id': old['id'], 'expected_revision': old['revision'], 'members': members})

    def export(self):
        with self.connection() as db:
            tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tracking_%' ORDER BY name")]
            return {'catalog_id': self.catalog_id, 'schema_version': SCHEMA_VERSION, 'exported_at': now(),
                    'tables': {table: [dict(r) for r in db.execute(f'SELECT * FROM {table}')] for table in tables if table != 'tracking_receipts'}}
