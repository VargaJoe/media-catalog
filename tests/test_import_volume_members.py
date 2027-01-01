"""Synthetic source-to-physical-volume groups through real XML and SQLite."""
from contextlib import closing
import io
from pathlib import Path
import sqlite3
import tempfile
import unittest
from xml.sax.saxutils import escape

from sqlalchemy import event

from domain.clz_identity import CLZIdentityIndex, ImportVolumeGroupConflict
from domain.clz_import_service import CLZImportService
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.clz_preview_catalog import ReadOnlyCLZCatalog
from infrastructure.clz_xml_parser import parse_clz_xml
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository


def synthetic_export(*records):
    rows = [f'<book><id>{escape(record[0])}</id><index>{number}</index>'
            f'<mainsection><title>{escape(record[1])}</title></mainsection>'
            f'<quantity>{record[2] if len(record) > 2 else 1}</quantity></book>'
            for number, record in enumerate(records, 1)]
    return ('<bookinfo><booklist>' + ''.join(rows) + '</booklist></bookinfo>').encode()


class ImportVolumeMembersTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix='import-volumes-fixture-')
        self.addCleanup(work.cleanup)
        self.database = Path(work.name) / 'catalog.db'
        self.items = SQLiteItemRepository(str(self.database))
        people = SQLitePersonRepository(str(self.database))
        credits = SQLiteItemPersonRepository(str(self.database))
        for repository in (self.items, people, credits):
            self.addCleanup(repository.engine.dispose)
        self.readonly = ReadOnlyCLZCatalog(self.database)
        self.service = CLZImportService(self.items, people, credits, Path(work.name) / 'media')
        self.preview = CLZImportService(self.readonly, people, credits)

    def state(self):
        with closing(sqlite3.connect(self.database)) as connection:
            return self.database.read_bytes(), tuple(connection.iterdump()), sorted(
                path.name for path in self.database.parent.iterdir())

    def execute(self, statement, parameters=()):
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute(statement, parameters)

    def import_xml(self, payload):
        rows, kind = parse_clz_xml(io.BytesIO(payload))
        return self.service.import_items_with_result(rows, kind)

    def split_fixture(self):
        payload = synthetic_export(('two-volumes', 'Synthetic aggregate I-II'))
        self.assertEqual(self.import_xml(payload)['imported_count'], 1)
        before = self.items.get_import_origins(include_snapshots=True)[0]
        anchor = before['item_id']
        secondary = self.items.create(MediaItemCreate(title='Synthetic volume II')).id
        self.items.attach_import_volume_members(before['id'], [anchor, secondary])
        return payload, before, anchor, secondary

    def assert_refused_without_writes(self, payload):
        rows, kind = parse_clz_xml(io.BytesIO(payload))
        before = self.state()
        preview = self.preview.preview_items(rows, kind)
        self.assertEqual((preview['new_count'], preview['skipped_count'], preview['invalid_count']), (0, 0, 1))
        result = self.service.import_items_with_result(rows, kind)
        self.assertEqual((result['imported_count'], result['skipped_count'], result['failed_count']), (0, 0, 1))
        self.assertIn('volume group', result['rows'][0]['message'])
        self.assertEqual(self.state(), before)

    def test_both_volumes_read_one_unchanged_origin_and_raw_snapshots(self):
        _, before, anchor, secondary = self.split_fixture()
        all_origins = self.items.get_import_origins(include_snapshots=True)
        self.assertEqual(len(all_origins), 1)
        group = all_origins[0]
        self.assertEqual({key: group[key] for key in before}, before)
        self.assertEqual(group['item_id'], anchor)
        self.assertEqual(group['associated_item_ids'], [anchor, secondary])
        self.assertEqual(group['volume_members'], [
            {'item_id': anchor, 'part_number': 1, 'part_count': 2},
            {'item_id': secondary, 'part_number': 2, 'part_count': 2}])
        for item_id in (anchor, secondary):
            self.assertEqual(self.items.get_import_origins(item_id, include_snapshots=True), all_origins)
            self.assertEqual(self.readonly.get_import_origins(item_id), self.items.get_import_origins(item_id))
        self.assertEqual(self.items.get_import_origins(999999), [])
        original_state = self.state()
        self.items.attach_import_volume_members(before['id'], [anchor, secondary])
        self.assertEqual(self.state(), original_state)

    def test_full_source_reimport_after_four_splits_and_catalog_edits_has_zero_writes(self):
        payload = synthetic_export(*[(f'group-{number}', f'Synthetic aggregate {number} I-II')
                                     for number in range(4)],
                                   ('bound-works', 'Two works in a single physical book'),
                                   ('copies', 'Three identical copies', 3))
        self.assertEqual(self.import_xml(payload)['imported_count'], 6)
        original_origins = self.items.get_import_origins(include_snapshots=True)
        for number, origin in enumerate(row for row in original_origins if row['source_key'].startswith('id:group-')):
            anchor = origin['item_id']
            secondary = self.items.create(MediaItemCreate(title=f'Edited secondary {number}',
                                                          legacy_index=500 + number)).id
            self.items.attach_import_volume_members(origin['id'], [anchor, secondary])
            for item_id in (anchor, secondary):
                self.items.update(item_id, MediaItemUpdate(title=f'Edited catalog title {item_id}',
                                                          legacy_index=900 + item_id,
                                                          clz_source_id=f'edited-visible-id-{item_id}'))
                self.items.update_media_type(item_id, 'comic')
        rows, kind = parse_clz_xml(io.BytesIO(payload))
        before = self.state()
        writes = []

        def capture_writes(connection, cursor, statement, parameters, context, many):
            if statement.lstrip().split()[0].upper() in ('INSERT', 'UPDATE', 'DELETE', 'REPLACE'):
                writes.append(statement)

        event.listen(self.items.engine, 'before_cursor_execute', capture_writes)
        try:
            preview = self.preview.preview_items(rows, kind)
            result = self.service.import_items_with_result(rows, kind)
        finally:
            event.remove(self.items.engine, 'before_cursor_execute', capture_writes)
        self.assertEqual((preview['new_count'], preview['skipped_count'], preview['invalid_count']), (0, 6, 0))
        self.assertEqual((result['imported_count'], result['skipped_count'], result['failed_count']), (0, 6, 0))
        self.assertEqual(writes, [])
        self.assertEqual(self.state(), before)
        self.assertEqual(len(self.items.get_all()), 10)
        current_origins = self.items.get_import_origins(include_snapshots=True)
        self.assertEqual(sum(len(origin.get('volume_members', [])) for origin in current_origins), 8)
        copies = next(origin for origin in current_origins if origin['source_key'] == 'id:copies')
        bound = next(origin for origin in current_origins if origin['source_key'] == 'id:bound-works')
        self.assertEqual(self.items.get_by_id(copies['item_id']).quantity, 3)
        self.assertNotIn('volume_members', copies)
        self.assertNotIn('volume_members', bound)
        for current, original in zip(current_origins, original_origins):
            self.assertEqual({key: current[key] for key in original}, original)

    def test_secondary_volume_cannot_be_adopted_by_a_different_source_record(self):
        _, _, _, secondary = self.split_fixture()
        self.items.update(secondary, MediaItemUpdate(title='Synthetic other source', legacy_index=1))
        payload = synthetic_export(('other-source', 'Synthetic other source'))
        rows, kind = parse_clz_xml(io.BytesIO(payload))
        self.assertEqual(self.preview.preview_items(rows, kind)['new_count'], 1)
        self.assertEqual(self.import_xml(payload)['imported_count'], 1)
        self.assertEqual(len(self.items.get_all()), 3)
        self.assertEqual(len(self.items.get_import_origins(secondary)), 1)

    def test_new_export_appends_shared_snapshot_without_changing_group_or_old_evidence(self):
        _, original, anchor, secondary = self.split_fixture()
        payload = synthetic_export(('two-volumes', 'Updated source aggregate I-II'))
        before_group = self.items.get_import_origins()[0]
        result = self.import_xml(payload)
        self.assertEqual((result['imported_count'], result['skipped_count'], result['failed_count']), (0, 1, 0))
        self.assertEqual(self.items.get_import_origins()[0], before_group)
        snapshots = self.items.get_import_origins(secondary, include_snapshots=True)[0]['snapshots']
        self.assertEqual(len(snapshots), 2)
        self.assertIn(original['snapshots'][0], snapshots)
        self.assertEqual({snapshot['origin_id'] for snapshot in snapshots}, {original['id']})
        self.assertEqual(self.items.get_import_origins(anchor, include_snapshots=True),
                         self.items.get_import_origins(secondary, include_snapshots=True))

    def test_missing_secondary_item_refuses_preview_and_reimport(self):
        payload, _, _, secondary = self.split_fixture()
        # Simulate pre-existing damage from a connection with FK enforcement off.
        self.execute('DELETE FROM media_items WHERE id=?', (secondary,))
        self.assert_refused_without_writes(payload)

    def test_missing_anchor_item_refuses_preview_and_reimport(self):
        payload, _, anchor, _ = self.split_fixture()
        self.execute('DELETE FROM media_items WHERE id=?', (anchor,))
        self.assert_refused_without_writes(payload)

    def test_missing_member_link_refuses_preview_and_reimport(self):
        payload, _, _, secondary = self.split_fixture()
        self.execute('DELETE FROM item_import_volume_members WHERE item_id=?', (secondary,))
        self.assert_refused_without_writes(payload)

    def test_inconsistent_expected_count_refuses_preview_and_reimport(self):
        payload, _, _, secondary = self.split_fixture()
        self.execute('UPDATE item_import_volume_members SET part_count=3 WHERE item_id=?', (secondary,))
        self.assert_refused_without_writes(payload)

    def test_noncontiguous_parts_refuse_preview_and_reimport(self):
        payload, _, _, secondary = self.split_fixture()
        self.execute('UPDATE item_import_volume_members SET part_count=3')
        self.execute('UPDATE item_import_volume_members SET part_number=3 WHERE item_id=?', (secondary,))
        self.assert_refused_without_writes(payload)

    def test_snapshot_attachment_also_refuses_a_damaged_group(self):
        _, original, anchor, secondary = self.split_fixture()
        self.execute('DELETE FROM item_import_volume_members WHERE item_id=?', (secondary,))
        snapshot = original['snapshots'][0]
        evidence = {key: value for key, value in snapshot.items() if key not in ('id', 'origin_id')}
        evidence.update(source_namespace=original['source_namespace'], source_key=original['source_key'],
                        export_sha256='b' * 64)
        before = self.state()
        with self.assertRaises(ImportVolumeGroupConflict):
            self.items.attach_import_origin(anchor, evidence)
        self.assertEqual(self.state(), before)

    def test_delete_blocks_both_parts_before_any_cleanup_but_ordinary_delete_still_works(self):
        _, _, anchor, secondary = self.split_fixture()
        self.items.set_item_metadata(secondary, {'isbn': 'synthetic metadata'})
        before = self.state()
        for item_id in (anchor, secondary):
            with self.subTest(item_id=item_id), self.assertRaisesRegex(ImportVolumeGroupConflict, 'coordinated group change'):
                self.items.delete(item_id)
            self.assertEqual(self.state(), before)
        self.assertEqual(self.import_xml(synthetic_export(('ordinary', 'Synthetic ordinary item')))['imported_count'], 1)
        ordinary = next(row for row in self.items.get_import_origins() if row['source_key'] == 'id:ordinary')
        self.assertEqual(set(ordinary), {'id', 'item_id', 'source_namespace', 'source_key'})
        self.assertTrue(self.items.delete(ordinary['item_id']))
        self.assertFalse(self.items.delete(ordinary['item_id']))
        self.assertEqual(self.items.get_import_origins(ordinary['item_id'], include_snapshots=True), [])
        # Successful create/delete changes SQLite's page/header bytes, while
        # leaving the grouped items and evidence logically unchanged.
        # Personal targets intentionally survive inventory deletion. The import
        # grouping and original catalog evidence must remain identical.
        without_tracking = lambda dump: tuple(line for line in dump if 'tracking_' not in line)
        self.assertEqual(without_tracking(self.state()[1]), without_tracking(before[1]))

    def test_authenticated_http_delete_returns_409_for_both_parts_without_writes_and_missing_is_404(self):
        # Reuse the isolated API bootstrap: it masks owner configuration and
        # external search providers, while exercising the actual routes/auth.
        from test_clz_import import CLZImportTests
        CLZImportTests.setUpClass()
        self.addCleanup(CLZImportTests.tearDownClass)
        api_fixture = CLZImportTests()
        self.addCleanup(api_fixture.doCleanups)
        api_fixture.setUp()
        api_fixture.module.app.dependency_overrides[api_fixture.module.get_item_repository] = lambda: self.items
        _, _, anchor, secondary = self.split_fixture()
        before = self.state()
        for item_id in (anchor, secondary):
            response = api_fixture.client.delete(f'/api/items/{item_id}')
            self.assertEqual(response.status_code, 409, response.text)
            self.assertIn('coordinated group change', response.json()['detail'])
            self.assertEqual(self.state(), before)
        missing = api_fixture.client.delete('/api/items/999999')
        self.assertEqual(missing.status_code, 404, missing.text)
        self.assertEqual(missing.json(), {'detail': 'Item not found'})
        self.assertEqual(self.state(), before)

    def test_group_registration_rejects_invalid_or_replaced_members_atomically(self):
        _, origin, anchor, secondary = self.split_fixture()
        third = self.items.create(MediaItemCreate(title='Synthetic third item')).id
        before = self.state()
        for origin_id, targets in ((origin['id'], [anchor]), (origin['id'], [anchor, anchor]),
                                   (origin['id'], [secondary, anchor]), (origin['id'], [anchor, 999999]),
                                   ('missing-origin', [anchor, secondary]), (origin['id'], [anchor, True]),
                                   (origin['id'], [anchor, third])):
            with self.subTest(targets=targets), self.assertRaises(ImportVolumeGroupConflict):
                self.items.attach_import_volume_members(origin_id, targets)
            self.assertEqual(self.state(), before)

    def test_original_eight_table_catalog_preview_never_creates_association_table(self):
        payload = synthetic_export(('legacy', 'Synthetic unsplit source'))
        self.assertEqual(self.import_xml(payload)['imported_count'], 1)
        self.execute('DROP TABLE item_import_volume_members')
        # Reconstruct the historical eight-table catalog, rather than counting
        # the additive tracking/game/cover/shelf tables from the current initializer.
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute('DROP TRIGGER item_instance_insert')
            connection.execute('DROP TRIGGER shelf_preserve_private')
            for name in ('shelf_private', 'shelf_groups', 'game_profiles', 'game_source_identities', 'game_ownerships',
                         'cover_actions', 'cover_operations', 'cover_assets', 'item_instances'):
                connection.execute(f'DROP TABLE "{name}"')
            objects = connection.execute("SELECT type,name FROM sqlite_schema WHERE name LIKE 'tracking_%' AND type IN ('trigger','table') ORDER BY type DESC").fetchall()
            for kind, name in objects:
                self.assertRegex(name, r'^tracking_[a-z_]+$')
                connection.execute(f'DROP {kind.upper()} "{name}"')
        with closing(sqlite3.connect(self.database)) as connection:
            tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        self.assertEqual(len(tables), 8)
        before = self.state()
        rows, kind = parse_clz_xml(io.BytesIO(payload))
        result = self.preview.preview_items(rows, kind)
        self.assertEqual((result['new_count'], result['skipped_count'], result['invalid_count']), (0, 1, 0))
        self.assertEqual(set(self.readonly.get_import_origins()[0]), {'id', 'item_id', 'source_namespace', 'source_key'})
        self.assertEqual(self.state(), before)

    def test_identity_rejects_wrong_anchor_or_disagreeing_association_ids(self):
        _, _, anchor, secondary = self.split_fixture()
        items = self.items.get_all()
        source = self.items.get_import_origins()[0]
        for changed in ({'item_id': secondary}, {'associated_item_ids': [secondary, anchor]},
                        {'volume_members': []}, {'volume_members': None},
                        {'volume_members': [source['volume_members'][0]]}):
            origin = dict(source, **changed)
            index = CLZIdentityIndex(items, [origin])
            with self.subTest(changed=changed), self.assertRaises(ImportVolumeGroupConflict):
                index.find({'title': 'Source', 'index': 1}, origin, 'book')


if __name__ == '__main__':
    unittest.main()
