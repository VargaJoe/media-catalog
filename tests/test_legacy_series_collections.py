"""Synthetic-catalog regressions for reviewed, non-destructive series links."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.tracking import create_tracking_router
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository, TrackingError
from infrastructure.tracking_schema import install_tracking


class LegacySeriesCollectionsTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / 'temp' / 'tracking-tests'
        root.mkdir(parents=True, exist_ok=True)
        self.directory = tempfile.TemporaryDirectory(prefix='series-', dir=root)
        self.path = str(Path(self.directory.name) / 'catalog.db')
        self.items = SQLiteItemRepository(self.path)
        self.tracking = SQLiteTrackingRepository(self.path)

    def tearDown(self):
        self.items.engine.dispose()
        self.directory.cleanup()

    def add(self, title='Fixture', series='Exact series', issue_no='1', media_type='book', metadata=None, **fields):
        item = self.items.create(MediaItemCreate(title=title, series=series, issue_no=issue_no, media_type=media_type, **fields))
        if metadata:
            self.items.set_item_metadata(item.id, metadata)
        self.tracking = SQLiteTrackingRepository(self.path)
        return item, self.tracking.detail(item_id=item.id)['target']

    def command(self, operation, payload, request_id=None, repository=None):
        repo = repository or self.tracking
        return repo.command(request_id or str(uuid4()), repo.catalog_id, operation, payload)['result']

    def candidate(self, series='Exact series', media_family='book', source_field='series'):
        return next(candidate for candidate in self.tracking.series_preview()['items']
                    if (candidate['series'], candidate['media_family'], candidate['source_field']) == (series, media_family, source_field))

    @staticmethod
    def payload(candidate, **overrides):
        result = {'candidate_id': candidate['candidate_id'], 'source_fingerprint': candidate['source_fingerprint'], 'group_id': None}
        if candidate['linked_group']:
            result.update(group_id=candidate['linked_group']['id'], expected_revision=candidate['linked_group']['revision'])
        result.update(overrides)
        return result

    def assert_conflict(self, candidate, status=409, **overrides):
        with self.assertRaises(TrackingError) as raised:
            self.command('link_legacy_series', self.payload(candidate, **overrides))
        self.assertEqual(raised.exception.status, status)

    def snapshot(self):
        with closing(sqlite3.connect(self.path)) as db:
            return {table: db.execute('SELECT * FROM '+table+' ORDER BY 1').fetchall()
                    for table in ('media_items', 'item_metadata', 'item_people', 'tracking_entries', 'tracking_cycles')}

    def test_preview_is_read_only_exact_per_field_and_media_family_with_numeric_order_and_warnings(self):
        self.add(title='Ten', issue_no='10')
        self.add(title='Two', issue_no='2')
        self.add(title='Ambiguous', issue_no='Annual 1')
        self.add(title='Missing', issue_no='')
        self.add(title='Other family', media_type='comic', metadata={'series_group': 'Exact series'})
        self.add(series='exact series')
        self.add(series='Exact series / Second')
        self.add(series='   ')
        self.add(series=None)
        before = self.snapshot()
        page = self.tracking.series_preview(limit=2)
        self.assertEqual(page['total'], 5)
        self.assertEqual(len(page['items']), 2)
        self.assertIn('empty_series_skipped', page['warnings'])
        candidate = self.candidate()
        self.assertEqual([member['title'] for member in candidate['members']], ['Two', 'Ten', 'Ambiguous', 'Missing'])
        self.assertEqual(candidate['member_total'], 4)
        self.assertIn('ambiguous_issue_no', candidate['warnings'])
        self.assertIn('missing_issue_no', candidate['warnings'])
        self.assertNotEqual(self.candidate(media_family='comic')['candidate_id'],
                            self.candidate(media_family='comic', source_field='series_group')['candidate_id'])
        detail = self.tracking.series_preview(limit=1, offset=1, candidate_id=candidate['candidate_id'])
        self.assertEqual(detail['total'], 4)
        self.assertEqual([member['title'] for member in detail['members']], ['Ten'])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.tracking.collections('group')['total'], 0)

    def test_explicit_apply_retains_all_inventory_and_history_with_receipt_replay_and_new_request_id(self):
        self.add(title='Ten', issue_no='10', notes='Original note', rating=5)
        self.add(title='Two', issue_no='2', metadata={'arbitrary': 'retained'})
        before = self.snapshot()
        candidate = self.candidate()
        payload = self.payload(candidate)
        request_id = str(uuid4())
        result = self.command('link_legacy_series', payload, request_id)
        self.assertEqual(result['added_count'], 2)
        group = result['group']
        self.assertEqual(group['owner_kind'], 'group')
        self.assertEqual([member['target']['title'] for member in group['members']], ['Two', 'Ten'])
        self.assertEqual(group['legacy_series_sources'][0]['candidate_id'], candidate['candidate_id'])
        self.assertEqual(group['members'][0]['legacy_series_sources'][0]['issue_no'], '2')
        self.assertEqual(self.command('link_legacy_series', payload, request_id), result)
        repeated = self.command('link_legacy_series', self.payload(self.candidate()))
        self.assertEqual(repeated['added_count'], 0)
        self.assertEqual(repeated['group']['revision'], group['revision'])
        self.assertEqual(self.tracking.collections('group')['total'], 1)
        self.assertEqual(self.snapshot(), before)

    def test_existing_name_requires_explicit_compatible_group_choice_and_stale_group_is_rejected(self):
        self.add()
        candidate = self.candidate()
        group = self.command('create_group', {'name': candidate['series']})
        self.assert_conflict(candidate)
        preview = self.candidate()
        self.assertEqual(preview['matching_groups'][0]['id'], group['id'])
        edited = self.command('update_group', {'id': group['id'], 'expected_revision': group['revision'], 'state': 'ended'})
        self.assert_conflict(preview, group_id=group['id'], expected_revision=group['revision'])
        linked = self.command('link_legacy_series', self.payload(preview, group_id=edited['id'], expected_revision=edited['revision']))
        self.assertEqual(linked['group']['state'], 'ended')
        self.assertFalse(linked['group']['known_complete'])
        self.assertEqual(linked['group']['id'], group['id'])

    def test_incompatible_media_and_non_series_groups_do_not_receive_members(self):
        self.add()
        _, comic = self.add(media_type='comic', series=None)
        group = self.command('create_group', {'name': 'Different family'})
        group = self.command('set_group_members', {'id': group['id'], 'expected_revision': group['revision'], 'members': [{'target_id': comic['id']}]})
        self.assert_conflict(self.candidate(), status=422, group_id=group['id'], expected_revision=group['revision'])
        season = self.command('create_group', {'name': 'Season', 'kind': 'season'})
        self.assert_conflict(self.candidate(), status=422, group_id=season['id'], expected_revision=season['revision'])
        self.assertEqual(self.tracking.collections('group', group['id'])['total'], 1)

    def test_append_preserves_manual_order_notes_removal_and_removed_or_changed_source_values(self):
        first, _ = self.add(title='First', issue_no='1')
        second, _ = self.add(title='Second', issue_no='2')
        third, _ = self.add(title='Third', issue_no='3')
        linked = self.command('link_legacy_series', self.payload(self.candidate()))['group']
        moved = self.command('move_group_member', {'id': linked['id'], 'expected_revision': linked['revision'], 'position': 2, 'to_position': 0})
        noted = self.command('update_group_member', {'id': linked['id'], 'expected_revision': moved['revision'], 'position': 0, 'note': 'Keep this manual note'})
        self.command('remove_group_member', {'id': linked['id'], 'expected_revision': noted['revision'], 'position': 2})
        self.items.update(third.id, MediaItemUpdate(series=None))
        self.items.update(first.id, MediaItemUpdate(issue_no='99'))
        self.add(title='New explicit append', issue_no='0')
        candidate = self.candidate()
        self.assertIn('manually_removed_member', candidate['warnings'])
        self.assertIn('changed_legacy_value', candidate['warnings'])
        result = self.command('link_legacy_series', self.payload(candidate))
        self.assertEqual(result['added_count'], 1)
        self.assertEqual(result['previously_removed_count'], 1)
        members = result['group']['members']
        self.assertEqual([member['target']['title'] for member in members], ['Third', 'First', 'New explicit append'])
        self.assertEqual(members[0]['note'], 'Keep this manual note')
        self.assertEqual(self.items.get_by_id(second.id).series, 'Exact series')
        self.assertEqual(self.items.get_by_id(first.id).issue_no, '99')

    def test_each_inventory_metadata_people_membership_and_delete_change_invalidates_review(self):
        for field in ('notes', 'metadata', 'people', 'new_member', 'series', 'issue_no', 'delete'):
            with self.subTest(field=field):
                series = 'Fixture '+field
                item, _ = self.add(series=series)
                candidate = self.candidate(series)
                if field == 'metadata':
                    self.items.set_item_metadata(item.id, {'series_group': 'Changed'})
                elif field == 'people':
                    with closing(sqlite3.connect(self.path)) as db:
                        person_id = db.execute("INSERT INTO people(name) VALUES ('Changed')").lastrowid
                        db.execute("INSERT INTO item_people(item_id,person_id,role_type) VALUES (?,?,'author')", (item.id, person_id))
                        db.commit()
                elif field == 'new_member':
                    self.add(series=series)
                elif field == 'delete':
                    self.items.delete(item.id)
                else:
                    self.items.update(item.id, MediaItemUpdate(**{field: 'Changed'}))
                self.assert_conflict(candidate)
        self.assertEqual(self.tracking.collections('group')['total'], 0)

    def test_deduplicated_linked_editions_keep_raw_provenance_and_ambiguous_numbers(self):
        first, target = self.add(title='First edition', issue_no='02')
        second, other = self.add(title='Second edition', issue_no='2')
        self.command('link_targets', {'id': target['id'], 'expected_revision': target['revision'],
            'other_id': other['id'], 'other_expected_revision': other['revision']})
        candidate = self.candidate()
        self.assertEqual(candidate['member_total'], 1)
        self.assertEqual(candidate['item_total'], 2)
        self.assertIn('multiple_editions', candidate['warnings'])
        self.assertIn('conflicting_edition_issue_no', candidate['warnings'])
        linked = self.command('link_legacy_series', self.payload(candidate))
        self.assertEqual(linked['added_count'], 1)
        sources = linked['group']['members'][0]['legacy_series_sources']
        self.assertEqual({source['item_id'] for source in sources}, {first.id, second.id})
        self.assertEqual({source['issue_no'] for source in sources}, {'02', '2'})

    def test_changed_primary_edition_media_type_is_visible_and_cannot_create_or_pollute_groups(self):
        first, target = self.add(title='Primary edition')
        second, other = self.add(title='Secondary edition')
        self.command('link_targets', {'id': target['id'], 'expected_revision': target['revision'],
            'other_id': other['id'], 'other_expected_revision': other['revision']})
        group = self.command('create_group', {'name': 'Existing compatible series'})
        clean, _ = self.add(title='A separate book', series='Another source')
        old_preview = self.candidate()
        self.items.update(first.id, MediaItemUpdate(media_type='comic'))
        candidate = self.candidate()
        self.assertIn('edition_media_family_mismatch', candidate['warnings'])
        self.assertNotEqual(candidate['source_fingerprint'], old_preview['source_fingerprint'])
        before = self.snapshot()
        self.assert_conflict(candidate)
        self.assert_conflict(candidate, group_id=group['id'], expected_revision=group['revision'])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.tracking.collections('group')['total'], 1)
        self.assertEqual(self.tracking.collections('group', group['id'])['total'], 0)
        # A manual pre-existing group also checks effective canonical types,
        # rather than stale tracking_targets display snapshots.
        self.command('set_group_members', {'id': group['id'], 'expected_revision': group['revision'],
            'members': [{'target_id': target['id']}]})
        different = self.candidate('Another source')
        current = self.tracking.collections('group', group['id'])
        with self.assertRaises(TrackingError):
            self.command('link_legacy_series', self.payload(different, group_id=group['id'], expected_revision=current['revision']))
        self.assertEqual(self.tracking.collections('group', group['id'])['total'], 1)

    def test_series_group_is_an_independent_live_source_and_metadata_changes_invalidate_preview(self):
        item, _ = self.add(media_type='comic', series='Issue series', metadata={'series_group': 'Shared / Exact; Group'})
        candidate = self.candidate('Shared / Exact; Group', 'comic', 'series_group')
        self.assertEqual(candidate['members'][0]['legacy'][0]['series'], 'Issue series')
        self.items.set_item_metadata(item.id, {'series_group': 'Updated group'})
        self.assert_conflict(candidate)
        fresh = self.candidate('Updated group', 'comic', 'series_group')
        linked = self.command('link_legacy_series', self.payload(fresh))
        self.assertEqual(linked['group']['kind'], 'series')
        self.assertEqual(linked['group']['legacy_series_sources'][0]['source_field'], 'series_group')
        self.assertEqual(self.items.get_item_metadata(item.id)['series_group'], 'Updated group')
        self.assertEqual(self.tracking.series_preview()['total'], 2)

    def test_raw_and_json_string_metadata_share_logical_name_but_retain_exact_storage(self):
        raw, _ = self.add(media_type='comic', series=None, metadata={'series_group': 'Exact "quoted" group'})
        encoded, _ = self.add(media_type='comic', series=None,
                              metadata={'series_group': json.dumps('Exact "quoted" group')})
        candidate = self.candidate('Exact "quoted" group', 'comic', 'series_group')
        self.assertEqual(self.tracking.series_preview()['total'], 1)
        self.assertEqual(candidate['member_total'], 2)
        sources = [member['legacy'][0] for member in candidate['members']]
        self.assertEqual({source['series_group'] for source in sources}, {'Exact "quoted" group'})
        self.assertEqual({source['series_group_storage'] for source in sources},
                         {'Exact "quoted" group', json.dumps('Exact "quoted" group')})
        self.command('link_legacy_series', self.payload(candidate))
        self.assertEqual(self.items.get_item_metadata(raw.id)['series_group'], 'Exact "quoted" group')
        self.assertEqual(self.items.get_item_metadata(encoded.id)['series_group'], json.dumps('Exact "quoted" group'))

    def test_reused_inventory_id_is_a_new_target_not_a_previously_removed_import(self):
        item, _ = self.add()
        linked = self.command('link_legacy_series', self.payload(self.candidate()))['group']
        self.command('remove_group_member', {'id': linked['id'], 'expected_revision': linked['revision'], 'position': 0})
        self.items.delete(item.id)
        replacement, _ = self.add(title='New inventory identity')
        self.assertEqual(replacement.id, item.id)
        candidate = self.candidate()
        self.assertFalse(candidate['members'][0]['previously_linked'])
        result = self.command('link_legacy_series', self.payload(candidate))
        self.assertEqual(result['added_count'], 1)
        self.assertEqual(result['group']['members'][0]['target']['title'], 'New inventory identity')

    def test_deleted_linked_group_is_not_silently_recreated_or_reassigned(self):
        self.add()
        result = self.command('link_legacy_series', self.payload(self.candidate()))
        group = result['group']
        self.command('delete_group', {'id': group['id'], 'expected_revision': group['revision']})
        preview = self.candidate()
        self.assertIn('linked_group_deleted', preview['warnings'])
        self.assert_conflict(preview)
        self.assert_conflict(preview, group_id=group['id'], expected_revision=group['revision']+1)
        self.assertEqual(self.tracking.collections('group')['total'], 0)

    def test_unified_collections_use_global_unicode_search_pagination_types_and_archive_rules(self):
        self.command('create_list', {'name': 'Álpha', 'kind': 'goal'})
        self.command('create_group', {'name': 'Álpha'})
        self.command('create_group', {'name': 'Beta'})
        self.command('create_list', {'name': 'Archived', 'archived': True})
        deleted = self.command('create_group', {'name': 'Deleted'})
        self.command('delete_group', {'id': deleted['id'], 'expected_revision': deleted['revision']})
        page = self.tracking.unified_collections(limit=1, offset=1)
        self.assertEqual(page['total'], 3)
        self.assertEqual(page['items'][0]['name'], 'Álpha')
        self.assertEqual(page['items'][0]['owner_kind'], 'group')
        search = self.tracking.unified_collections(q='ÁLPHA')
        self.assertEqual([row['owner_kind'] for row in search['items']], ['group', 'list'])
        self.assertEqual(self.tracking.unified_collections(kind='list')['total'], 1)
        self.assertEqual(self.tracking.unified_collections(archived=True)['total'], 3)
        self.assertEqual(self.tracking.unified_collections(archived=None)['total'], 4)

    def test_concurrent_commands_have_one_group_and_one_membership(self):
        self.add()
        payload = self.payload(self.candidate())
        def apply(_):
            try:
                return self.command('link_legacy_series', payload, repository=SQLiteTrackingRepository(self.path))
            except TrackingError as error:
                return error.status
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(apply, range(2)))
        self.assertEqual(sum(isinstance(result, dict) for result in results), 1)
        self.assertIn(409, results)
        self.assertEqual(self.tracking.collections('group')['total'], 1)
        self.assertEqual(self.tracking.collections('group')['items'][0]['total'], 1)

    def test_candidate_matching_group_choices_are_bounded(self):
        self.add()
        for _ in range(52):
            self.command('create_group', {'name': 'Exact series'})
        candidate = self.candidate()
        self.assertEqual(len(candidate['matching_groups']), 50)
        self.assertEqual(candidate['matching_group_total'], 52)
        self.assertIn('matching_groups_truncated', candidate['warnings'])

    def test_new_routes_keep_owner_auth_bounds_and_command_conflict_status(self):
        self.add()
        app = FastAPI()
        install_owner_auth(app, OwnerAuth(hash_password('fixture owner password')))
        app.include_router(create_tracking_router(lambda: self.items))
        with TestClient(app, base_url='https://catalog.example.test') as client:
            candidate_id = self.candidate()['candidate_id']
            for path in ('collections', 'series-preview', 'series-preview/'+candidate_id):
                self.assertEqual(client.get('/api/tracking/'+path).status_code, 401)
            login = client.post('/api/auth/login', headers={'Origin': 'https://catalog.example.test'},
                                json={'password': 'fixture owner password', 'client': 'native'})
            headers = {'Authorization': 'Bearer '+login.json()['token']}
            for path in ('collections?limit=201', 'collections?kind=unknown', 'series-preview?offset=-1',
                         'series-preview/'+candidate_id+'?limit=0'):
                self.assertEqual(client.get('/api/tracking/'+path, headers=headers).status_code, 422)
            self.assertEqual(client.get('/api/tracking/series-preview', headers=headers).json()['total'], 1)
            self.assertEqual(client.get('/api/tracking/series-preview/'+candidate_id, headers=headers).json()['total'], 1)
            body = {'request_id': str(uuid4()), 'catalog_id': self.tracking.catalog_id, 'operation': 'link_legacy_series',
                    'payload': self.payload(self.candidate())}
            saved = client.post('/api/tracking/commands', headers=headers, json=body)
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(client.post('/api/tracking/commands', headers=headers, json=body).json(), saved.json())
            collections = client.get('/api/tracking/collections', headers=headers).json()
            self.assertEqual(collections['items'][0]['owner_kind'], 'group')


class SeriesSchemaUpgradeTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / 'temp' / 'tracking-tests'
        root.mkdir(parents=True, exist_ok=True)
        self.directory = tempfile.TemporaryDirectory(prefix='series-upgrade-', dir=root)
        self.path = str(Path(self.directory.name) / 'catalog.db')
        # Install the real v1 table layout and migration ledger, with no v2 DDL.
        with patch('infrastructure.tracking_schema.SCHEMA_VERSION', 1), patch('infrastructure.tracking_schema.SERIES_STATEMENTS', []):
            self.items = SQLiteItemRepository(self.path)
        self.item = self.items.create(MediaItemCreate(title='Retain v1 data', series='Old', issue_no='10', notes='Keep'))
        with closing(sqlite3.connect(self.path)) as db:
            self.catalog_id = db.execute('SELECT catalog_id FROM tracking_meta').fetchone()[0]
            db.execute("INSERT INTO tracking_groups VALUES ('old-group',?,7,'original',NULL)",
                       (json.dumps({'name': 'Existing manual', 'kind': 'series', 'state': 'ongoing', 'known_complete': False}),))
            target_id = db.execute('SELECT target_id FROM tracking_item_links WHERE item_id=?', (self.item.id,)).fetchone()[0]
            db.execute("INSERT INTO tracking_members VALUES ('old-group','group',0,?,NULL,'Keep note')", (target_id,))
            db.execute("INSERT INTO tracking_receipts VALUES ('old-request','hash','{}','original')")
            db.commit()

    def tearDown(self):
        self.items.engine.dispose()
        self.directory.cleanup()

    def test_v1_upgrade_is_additive_preserves_catalog_collections_and_receipts_and_is_idempotent(self):
        install_tracking(self.items.engine)
        tracking = SQLiteTrackingRepository(self.path)
        self.assertEqual(tracking.catalog_id, self.catalog_id)
        group = tracking.collections('group', 'old-group')
        self.assertEqual(group['revision'], 7)
        self.assertEqual(group['members'][0]['note'], 'Keep note')
        self.assertEqual(self.items.get_by_id(self.item.id).notes, 'Keep')
        before = tracking.export()['tables']
        install_tracking(self.items.engine)
        self.assertEqual(SQLiteTrackingRepository(self.path).export()['tables'], before)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM tracking_receipts').fetchone()[0], 1)
            self.assertEqual(db.execute('SELECT version FROM tracking_migrations ORDER BY version').fetchall(), [(1,), (2,)])

    def test_failed_upgrade_rolls_back_new_tables_version_and_existing_data(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('CREATE TABLE tracking_series_provenance (conflict TEXT)')
            db.commit()
        with self.assertRaises(sqlite3.OperationalError):
            install_tracking(self.items.engine)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='tracking_series_links'").fetchone())
            self.assertEqual(db.execute('SELECT schema_version FROM tracking_meta').fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT revision FROM tracking_groups WHERE id='old-group'").fetchone()[0], 7)
            self.assertEqual(db.execute('SELECT count(*) FROM tracking_receipts').fetchone()[0], 1)

    def test_two_initializers_upgrade_once_and_current_schema_needs_no_writer_lock(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: install_tracking(self.items.engine), range(2)))
        with closing(sqlite3.connect(self.path, timeout=1)) as db:
            self.assertEqual(db.execute('SELECT version FROM tracking_migrations ORDER BY version').fetchall(), [(1,), (2,)])
            db.execute('BEGIN IMMEDIATE')
            # An unrelated writer cannot block the already-current read path.
            install_tracking(self.items.engine)
            db.rollback()


if __name__ == '__main__':
    unittest.main()
