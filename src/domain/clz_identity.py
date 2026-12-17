"""Collector source identity stays independent of mutable catalog type and IDs."""
from datetime import date
import hashlib
import json
from types import SimpleNamespace


class ImportVolumeGroupConflict(ValueError):
    """A physical-volume group requires a coordinated, provenance-safe change."""


def import_volume_item_ids(origin, existing_item_ids):
    """Validate a complete source-to-volume association; return ordered targets.

    Ungrouped origins retain their historical one-item representation. Group
    identity depends on stable database IDs, never editable catalog fields.
    """
    if 'volume_members' not in origin:
        if 'associated_item_ids' in origin:
            raise ImportVolumeGroupConflict('Import volume group has no member evidence')
        return [origin['item_id']]
    members = origin['volume_members']
    if not isinstance(members, list) or len(members) < 2:
        raise ImportVolumeGroupConflict('Import volume group is incomplete; inspect before importing')
    count = len(members)
    if any(not isinstance(member, dict) or
           any(type(member.get(field)) is not int for field in ('item_id', 'part_number', 'part_count'))
           for member in members):
        raise ImportVolumeGroupConflict('Import volume group has invalid member evidence')
    members = sorted(members, key=lambda member: member['part_number'])
    item_ids = [member['item_id'] for member in members]
    if (any(member['part_count'] != count or member['part_number'] != position
            for position, member in enumerate(members, 1))
            or len(set(item_ids)) != count or any(item_id <= 0 for item_id in item_ids)
            or origin['item_id'] != item_ids[0]
            or origin.get('associated_item_ids', item_ids) != item_ids):
        raise ImportVolumeGroupConflict('Import volume group is incomplete or inconsistent; inspect before importing')
    if any(item_id not in existing_item_ids for item_id in item_ids):
        raise ImportVolumeGroupConflict('Import volume group points to a missing catalog item; inspect before importing')
    return item_ids


def json_record(value):
    """Keep parsed dates and raw identifiers without a lossy Python repr."""
    def encode(item):
        if isinstance(item, date):
            return item.isoformat()
        raise TypeError("Unsupported value in Collector source record")
    return json.loads(json.dumps(value, ensure_ascii=False, default=encode))


def legacy_key(index, title, issue_no, media_type):
    title = str(title or '').strip().lower()
    if index is None or not title:
        return None
    return index, title, str(issue_no or '').strip().lower(), media_type


def source_key(record_id, index, title, issue_no, media_type):
    # CLZ core IDs and the non-unique list index are not XML local record IDs.
    local_id = str(record_id or '').strip()
    if local_id and local_id != '0':
        return 'id:' + local_id
    key = legacy_key(index, title, issue_no, media_type)
    if key is None:
        return None
    return 'legacy:' + hashlib.sha256(json.dumps(key, ensure_ascii=False).encode()).hexdigest()


def prepared_records(items, media_type):
    """Give old programmatic callers the same source envelope as XML callers."""
    clean = [json_record({k: v for k, v in item.items() if k != '_clz_source'}) for item in items]
    digest = hashlib.sha256(json.dumps(clean, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    result = []
    for position, item in enumerate(items):
        origin = item.get('_clz_source')
        if origin is None:
            key = source_key(None, item.get('index'), item.get('title'), item.get('issue_no'), media_type)
            if key is None:
                # Title-less records still reach shared validation, but cannot
                # masquerade as another otherwise unidentified source row.
                key = 'record:' + digest + ':' + str(position)
            origin = {'source_namespace': 'clz:' + media_type, 'source_key': key,
                      'export_sha256': digest, 'source_position': position,
                      'source_record_id': None, 'legacy_index': item.get('index'),
                      'source_timestamp': None, 'raw_record_xml': '',
                      'parsed_record': clean[position]}
        if origin['source_namespace'] != 'clz:' + media_type:
            raise ValueError('Collector source namespace disagrees with the export type')
        result.append((item, origin))
    return sorted(result, key=lambda pair: pair[0].get('index', 0))


class CLZIdentityIndex:
    def __init__(self, items, origins):
        self.items = {item.id: item for item in items}
        self.origins = {(r['source_namespace'], r['source_key']): r['item_id'] for r in origins}
        self.tracked_items = set()
        self.volume_errors = {}
        for origin in origins:
            key = origin['source_namespace'], origin['source_key']
            try:
                self.tracked_items.update(import_volume_item_ids(origin, self.items))
            except ImportVolumeGroupConflict as error:
                # Keep the failure on its source row so preview/import can report
                # it normally, and never adopt the broken group's other members.
                self.volume_errors[key] = error
                self.tracked_items.add(origin['item_id'])
                members = origin.get('volume_members', [])
                if isinstance(members, list):
                    self.tracked_items.update(member['item_id'] for member in members
                                              if isinstance(member, dict) and type(member.get('item_id')) is int)
        self.seen = {}

    @staticmethod
    def incoming_key(item, media_type):
        return legacy_key(item.get('index'), item.get('title'), item.get('issue_no'), media_type)

    def find(self, item, origin, media_type):
        key = origin['source_namespace'], origin['source_key']
        signature = self.incoming_key(item, media_type)
        if key in self.volume_errors:
            raise self.volume_errors[key]
        if key in self.seen and self.seen[key] != signature:
            raise ValueError('The same Collector source record ID describes conflicting records in this export')
        if key in self.origins:
            item_id = self.origins[key]
            if item_id not in self.items:
                raise ValueError('Collector origin points to a missing catalog item')
            return item_id
        if signature is None:
            return None
        # Only untracked legacy rows may be adopted. A known different source
        # record must never be silently collapsed by a title/index heuristic.
        matches = [item_id for item_id, existing in self.items.items()
                   if item_id not in self.tracked_items and legacy_key(
                       existing.legacy_index, existing.title,
                       getattr(existing, 'issue_no', None), existing.media_type) == signature]
        if len(matches) > 1:
            raise ValueError('More than one legacy item matches this Collector record; inspect before importing')
        if matches:
            return matches[0]
        # A missing issue is uncertainty, not evidence for a separate volume.
        # Populated different issues remain distinct (the historical skip bug).
        for item_id, existing in self.items.items():
            if item_id in self.tracked_items:
                continue
            previous = legacy_key(existing.legacy_index, existing.title,
                                  getattr(existing, 'issue_no', None), existing.media_type)
            if (previous is not None and previous[:2] == signature[:2]
                    and previous[3] == signature[3]
                    and bool(previous[2]) != bool(signature[2])):
                raise ValueError('A legacy item has a missing or newly supplied issue number; inspect before importing')
        return None

    def remember(self, item_id, item, origin, media_type):
        key = origin['source_namespace'], origin['source_key']
        self.seen[key] = self.incoming_key(item, media_type)
        self.origins[key] = item_id
        self.tracked_items.add(item_id)
        if item_id not in self.items:
            self.items[item_id] = SimpleNamespace(
                id=item_id, legacy_index=item.get('index'), title=item.get('title', ''),
                issue_no=item.get('issue_no'), media_type=media_type)
