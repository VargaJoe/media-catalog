"""Explicit, additive links from untouched inventory series to tracking groups.

Current inventory is always the preview source. The separate provenance ledger
is immutable evidence, never a synchronization instruction for manual members.
"""
import hashlib
import json
import re
from decimal import Decimal

from infrastructure.sqlite_tracking_repository import TrackingError, dump, now

# Match the effective inventory edition used by SQLiteTrackingRepository._target,
# including its fallback when the original primary inventory item was deleted.
CANONICAL_FAMILY_SQL = '''COALESCE(
    (SELECT i.media_type FROM media_items i WHERE i.id=t.item_id),
    (SELECT i.media_type FROM media_items i JOIN tracking_item_links a ON a.item_id=i.id
     WHERE a.target_id=t.id ORDER BY i.id LIMIT 1),t.media_type)'''


class LegacySeries:
    def __init__(self, repository):
        self.repo = repository

    @staticmethod
    def identity(media_type, source_field, series):
        return hashlib.sha256(dump([media_type, source_field, series]).encode()).hexdigest()

    @staticmethod
    def metadata_text(value):
        # Older callers store strings directly; other import paths store a JSON
        # string. Decode only that string envelope, retaining exact storage in
        # the source fingerprint and provenance. Numeric-looking names stay text.
        if isinstance(value, str):
            try:
                decoded = json.loads(value)
                if isinstance(decoded, str):
                    return decoded
            except (ValueError, TypeError):
                pass
        return value

    @classmethod
    def keys(cls, db, q=''):
        # Source fields and names stay separate, including whitespace, case and
        # punctuation. This intentionally makes no delimiter or fuzzy guesses.
        rows = db.execute('''SELECT media_type,'series' AS source_field,series FROM media_items
            UNION SELECT m.media_type,'series_group',v.meta_value FROM media_items m
            JOIN item_metadata v ON v.item_id=m.id WHERE v.meta_key='series_group' ''').fetchall()
        keys, warnings = set(), set()
        for row in rows:
            value = cls.metadata_text(row['series']) if row['source_field'] == 'series_group' else row['series']
            if value is None:
                continue
            if not isinstance(value, str):
                warnings.add('invalid_series_skipped')
            elif not value.strip():
                warnings.add('empty_series_skipped')
            elif not q or q.casefold() in value.casefold():
                keys.add((row['media_type'], row['source_field'], value))
        keys = sorted(keys, key=lambda key: (key[2].casefold(), str(key[0]), key[1], key[2]))
        return keys, sorted(warnings)

    @staticmethod
    def _issue(value):
        # Decimal digits are the only unambiguous numeric convention accepted.
        # Raw values always remain available; Roman numbers, ranges and labels
        # retain deterministic inventory order instead of guessed semantics.
        if isinstance(value, str) and re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', value.strip()):
            return Decimal(value.strip())
        return None

    def _build(self, db, key):
        media_type, source_field, series = key
        candidate_id = self.identity(*key)
        db.create_function('legacy_source_text', 1, self.metadata_text)
        source = 'm.series=?' if source_field == 'series' else '''EXISTS(SELECT 1 FROM item_metadata v
            WHERE v.item_id=m.id AND v.meta_key='series_group' AND legacy_source_text(v.meta_value)=?)'''
        rows = db.execute('''SELECT m.*,l.target_id,t.revision AS target_revision,
            t.item_id AS primary_item_id,t.profile_id,t.linked_to,'''+CANONICAL_FAMILY_SQL+''' AS canonical_media_type FROM media_items m
            JOIN tracking_item_links l ON l.item_id=m.id JOIN tracking_targets t ON t.id=l.target_id
            WHERE m.media_type IS ? AND '''+source+' ORDER BY m.id', (media_type, series)).fetchall()
        if not rows:
            raise TrackingError('Legacy series no longer exists. Reload the preview.', 409)
        inventories = [dict(row) for row in rows]
        # Include all inventory fields, type metadata and people in the source
        # fingerprint. A command rechecks this inside its write transaction.
        metadata = [dict(row) for row in db.execute('''SELECT v.* FROM item_metadata v JOIN media_items m
            ON m.id=v.item_id WHERE m.media_type IS ? AND '''+source+' ORDER BY v.id', (media_type, series))]
        people = [dict(row) for row in db.execute('''SELECT p.*,n.name FROM item_people p JOIN people n ON n.id=p.person_id
            JOIN media_items m ON m.id=p.item_id WHERE m.media_type IS ? AND '''+source+' ORDER BY p.id', (media_type, series))]
        fingerprint = hashlib.sha256(dump([key, inventories, metadata, people]).encode()).hexdigest()
        link = db.execute('SELECT * FROM tracking_series_links WHERE candidate_id=?', (candidate_id,)).fetchone()
        provenance = [dict(row) for row in db.execute('SELECT * FROM tracking_series_provenance WHERE candidate_id=?', (candidate_id,))]
        prior_targets = {row['target_id'] for row in provenance}
        # A deleted inventory integer id may later be reused. Pair it with its
        # original target, or canonical successor, rather than treating the id
        # alone as durable source identity.
        for row in provenance:
            target = db.execute('SELECT linked_to FROM tracking_targets WHERE id=?', (row['target_id'],)).fetchone()
            while target and target['linked_to']:
                prior_targets.add(target['linked_to'])
                target = db.execute('SELECT linked_to FROM tracking_targets WHERE id=?', (target['linked_to'],)).fetchone()
        linked_group = None
        warnings = set()
        if self.repo.visibility != 'all':
            # Linking requires consent to the complete source. A preview with
            # hidden editions is useful to browse but cannot authorize a write.
            count = db.execute('SELECT count(*) FROM main.media_items m WHERE m.media_type IS ? AND '+source,
                               (media_type, series)).fetchone()[0]
            changed_primary = db.execute('''SELECT 1 FROM main.tracking_targets t
                JOIN tracking_targets visible ON visible.id=t.id
                JOIN tracking_item_links l ON l.target_id=t.id JOIN media_items m ON m.id=l.item_id
                WHERE t.item_id IS NOT visible.item_id AND m.media_type IS ? AND '''+source+' LIMIT 1',
                (media_type, series)).fetchone()
            hidden_link = not link and db.execute(
                'SELECT 1 FROM main.tracking_series_links WHERE candidate_id=?', (candidate_id,)).fetchone()
            if count != len(rows) or changed_primary or hidden_link:
                warnings.add('partial_visibility')
        present = set()
        if link:
            group_row = db.execute('SELECT * FROM tracking_groups WHERE id=?', (link['group_id'],)).fetchone()
            if not group_row or group_row['deleted_at']:
                warnings.add('linked_group_deleted')
            else:
                linked_group = self.repo._collection_summary(db, 'group', link['group_id'])
                present = {row[0] for row in db.execute("SELECT target_id FROM tracking_members WHERE owner_kind='group' AND owner_id=?", (link['group_id'],))}
        matching, matching_total = [], 0
        db.create_function('legacy_group_name', 1, lambda value: str(value or '').strip().casefold())
        for row in db.execute('''SELECT id FROM tracking_groups WHERE deleted_at IS NULL
                AND json_extract(data_json,'$.kind')='series'
                AND legacy_group_name(json_extract(data_json,'$.name'))=? ORDER BY created_at,id''', (series.strip().casefold(),)):
            if self.compatible(db, row['id'], media_type or 'unknown'):
                matching_total += 1
                if len(matching) < 50:
                    matching.append(self.repo._collection_summary(db, 'group', row['id']))
        if matching_total > len(matching):
            warnings.add('matching_groups_truncated')
        metadata_by_item = {}
        for row in metadata:
            if row['meta_key'] == 'series_group':
                metadata_by_item[row['item_id']] = row['meta_value']
        members = {}
        for row in inventories:
            target_id = row['target_id']
            if row['linked_to']:
                raise TrackingError('Edition links changed. Reopen the preview.', 409)
            member = members.setdefault(target_id, {'target_id': target_id, 'title': row['title'],
                'media_type': row['media_type'], 'item_ids': [], 'legacy': [],
                'linked': target_id in present, 'previously_linked': target_id in prior_targets, 'warnings': []})
            member['item_ids'].append(row['id'])
            if (row['canonical_media_type'] or 'unknown') != (media_type or 'unknown'):
                member['warnings'].append('edition_media_family_mismatch')
            member['legacy'].append({'item_id': row['id'], 'source_field': source_field,
                'series': row['series'], 'series_group': self.metadata_text(metadata_by_item.get(row['id'])),
                'series_group_storage': metadata_by_item.get(row['id']), 'issue_no': row['issue_no']})
            # Observations belong to the primary edition only. Comparing another
            # edition's values against it would create a false change warning.
            if row['id'] == row['primary_item_id']:
                for observation in db.execute("SELECT field,raw_json FROM tracking_observations WHERE target_id=? AND field IN ('series','issue_no')", (target_id,)):
                    if json.loads(observation['raw_json']) != row[observation['field']]:
                        member['warnings'].append('changed_legacy_value')
        numeric_counts = {}
        for member in members.values():
            values = [entry['issue_no'] for entry in member['legacy']]
            numbers = [self._issue(value) for value in values]
            if any(value is None or value == '' or (isinstance(value, str) and not value.strip()) for value in values):
                member['warnings'].append('missing_issue_no')
            if any(value is not None and value != '' and (not isinstance(value, str) or value.strip()) and number is None for value, number in zip(values, numbers)):
                member['warnings'].append('ambiguous_issue_no')
            if len(values) > 1:
                member['warnings'].append('multiple_editions')
            if len({dump(value) for value in values}) > 1:
                member['warnings'].append('conflicting_edition_issue_no')
            if member['previously_linked'] and not member['linked']:
                member['warnings'].append('manually_removed_member')
            number = numbers[0] if len(set(numbers)) == 1 else None
            member['_order'] = (number is None, number or Decimal(0), member['item_ids'][0])
            if number is not None:
                numeric_counts[number] = numeric_counts.get(number, 0) + 1
        ordered = sorted(members.values(), key=lambda member: member['_order'])
        for member in ordered:
            order = member.pop('_order')
            if not order[0] and numeric_counts[order[1]] > 1:
                member['warnings'].append('duplicate_issue_no')
            member['warnings'] = sorted(set(member['warnings']))
            warnings.update(member['warnings'])
        if len(series) > 200:
            warnings.add('name_too_long')
        return {'candidate_id': candidate_id, 'source_field': source_field, 'media_family': media_type or 'unknown',
            'series': series, 'source_fingerprint': fingerprint, 'member_total': len(ordered),
            'item_total': len(inventories), 'linked_group': linked_group, 'matching_groups': matching,
            'matching_group_total': matching_total,
            'warnings': sorted(warnings), 'members': ordered}

    def preview(self, limit=50, offset=0, q='', candidate_id=None):
        with self.repo.connection() as db:
            # A consistent read snapshot spans source, provenance and summaries.
            if not db.in_transaction:
                db.execute('BEGIN')
            keys, warnings = self.keys(db, q)
            if candidate_id is not None:
                key = next((key for key in keys if self.identity(*key) == candidate_id), None)
                if key is None:
                    raise TrackingError('Legacy series not found. Reload the preview.', 404)
                result = self._build(db, key)
                result.update(catalog_id=self.repo.catalog_id, total=result['member_total'], limit=limit, offset=offset)
                result['members'] = result['members'][offset:offset+limit]
                return result
            items = []
            for key in keys[offset:offset+limit]:
                candidate = self._build(db, key)
                candidate['members'] = candidate['members'][:5]
                items.append(candidate)
            return {'items': items, 'total': len(keys), 'limit': limit, 'offset': offset,
                    'catalog_id': self.repo.catalog_id, 'warnings': warnings}

    @staticmethod
    def compatible(db, group_id, media_family):
        if db.execute('SELECT 1 FROM tracking_series_links WHERE group_id=? AND media_family<>? LIMIT 1', (group_id, media_family)).fetchone():
            return False
        return not db.execute('''SELECT 1 FROM tracking_members m JOIN tracking_targets t ON t.id=m.target_id
            WHERE m.owner_kind='group' AND m.owner_id=? AND COALESCE(NULLIF('''+CANONICAL_FAMILY_SQL+''',''),'unknown')<>? LIMIT 1''', (group_id, media_family)).fetchone()

    def apply(self, db, payload):
        self.repo._keys(payload, {'candidate_id', 'source_fingerprint', 'group_id', 'name'})
        candidate_id, expected = payload.get('candidate_id'), payload.get('source_fingerprint')
        if not isinstance(candidate_id, str) or not re.fullmatch('[a-f0-9]{64}', candidate_id) or not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected):
            raise TrackingError('A reviewed candidate and source fingerprint are required')
        keys, _ = self.keys(db)
        key = next((key for key in keys if self.identity(*key) == candidate_id), None)
        if key is None:
            raise TrackingError('Legacy series changed or was removed. Reload the preview.', 409)
        candidate = self._build(db, key)
        if candidate['source_fingerprint'] != expected:
            raise TrackingError('Inventory changed after the preview. Reload and review it again.', 409)
        if 'edition_media_family_mismatch' in candidate['warnings']:
            raise TrackingError('Linked editions have different media families. Review their catalog types before linking this series.', 409)
        link = db.execute('SELECT * FROM tracking_series_links WHERE candidate_id=?', (candidate_id,)).fetchone()
        group_id = payload.get('group_id')
        if link and group_id != link['group_id']:
            raise TrackingError('This source is already linked. Select its existing group and reload its revision.', 409)
        if group_id is not None:
            if 'name' in payload:
                raise TrackingError('Rename an existing group separately')
            if type(payload.get('expected_revision')) is not int:
                raise TrackingError('expected_revision is required for an existing group')
            try:
                group = self.repo._get(db, 'group', group_id, payload['expected_revision'])
            except TrackingError as error:
                if error.status == 404:
                    raise TrackingError('The selected group was deleted. Reload before linking.', 409) from error
                raise
            if group['kind'] != 'series' or not self.compatible(db, group_id, candidate['media_family']):
                raise TrackingError('Select a series group with the same media family')
        else:
            if 'expected_revision' in payload:
                raise TrackingError('A new group has no expected revision')
            name = self.repo._text(payload.get('name', candidate['series']), 'name', 200, True)
            if any(json.loads(row[0])['name'].strip().casefold() == name.strip().casefold() for row in db.execute('SELECT data_json FROM tracking_groups WHERE deleted_at IS NULL')):
                raise TrackingError('A group with this name exists. Explicitly select it or choose a distinct name.', 409)
            group = self.repo._collection(db, {'name': name}, None, 'group')
            group_id = group['id']
        if not link:
            db.execute('INSERT INTO tracking_series_links VALUES (?,?,?,?,?,?)',
                (candidate_id, candidate['media_family'], candidate['source_field'], candidate['series'], group_id, now()))
        existing = {row[0] for row in db.execute("SELECT target_id FROM tracking_members WHERE owner_kind='group' AND owner_id=?", (group_id,))}
        next_position = db.execute("SELECT COALESCE(max(position)+1,0) FROM tracking_members WHERE owner_kind='group' AND owner_id=?", (group_id,)).fetchone()[0]
        additions = [member for member in candidate['members'] if member['target_id'] not in existing and not member['previously_linked']]
        if len(existing) + len(additions) > 10000:
            raise TrackingError('A collection supports at most 10000 members')
        for position, member in enumerate(additions, next_position):
            self.repo._target(db, member['target_id'])
            db.execute("INSERT INTO tracking_members VALUES (?,'group',?,?,NULL,'')", (group_id, position, member['target_id']))
        stamp = now()
        # Record evidence only for present or newly added targets. A manually
        # removed member remains removed, even after its source value changes.
        retained = existing | {member['target_id'] for member in additions}
        for member in candidate['members']:
            if member['target_id'] in retained:
                for source in member['legacy']:
                    encoded = dump(source)
                    if not db.execute('''SELECT 1 FROM tracking_series_provenance
                            WHERE candidate_id=? AND target_id=? AND item_id=? AND source_json=? LIMIT 1''',
                            (candidate_id, member['target_id'], source['item_id'], encoded)).fetchone():
                        db.execute('INSERT OR IGNORE INTO tracking_series_provenance VALUES (?,?,?,?,?,?)',
                            (candidate_id, member['target_id'], source['item_id'], expected, encoded, stamp))
        if additions or not link:
            db.execute('UPDATE tracking_groups SET revision=revision+1 WHERE id=?', (group_id,))
        return {'group': self.repo._collection_detail(db, 'group', group_id), 'added_count': len(additions),
            'already_linked_count': sum(member['target_id'] in existing for member in candidate['members']),
            'previously_removed_count': sum(member['previously_linked'] and member['target_id'] not in existing for member in candidate['members']),
            'candidate_id': candidate_id, 'source_fingerprint': expected}
