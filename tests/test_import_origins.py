"""Disposable SQLite checks for immutable source identities and raw export evidence."""
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from uuid import UUID

from sqlalchemy import event

from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.models import ItemImportSnapshotModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository


def source_record(**changes):
    payload = {
        'source_namespace': 'clz:book', 'source_key': 'id:17',
        'export_sha256': 'a' * 64, 'source_position': 0,
        'source_record_id': '17', 'legacy_index': 6,
        'source_timestamp': '2016. 01. 02. 11:56:43',
        'raw_record_xml': '<book id="17"><isbn>9780000000001</isbn><isbn>9780000000002</isbn></book>',
        'parsed_record': {'title': 'Synthetic source', 'isbn_values': ['9780000000001', '9780000000002'],
                          'quantity': 0, 'read_it': False, 'optional': None},
    }
    payload.update(changes)
    return payload


class ImportOriginRepositoryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='import-origins-fixture-')
        self.path = str(Path(self.directory.name) / 'catalog.db')
        self.repo = SQLiteItemRepository(self.path)

    def tearDown(self):
        self.repo.engine.dispose()
        self.directory.cleanup()

    def counts(self):
        with closing(sqlite3.connect(self.path)) as connection:
            return tuple(connection.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0]
                         for table in ('media_items', 'item_import_origins', 'item_import_snapshots'))

    def test_repeated_evidence_is_idempotent_and_snapshot_read_is_opt_in(self):
        origin = source_record()
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Synthetic item'), origin)
        before = self.repo.get_import_origins(item.id, include_snapshots=True)
        self.repo.attach_import_origin(item.id, origin)
        self.assertEqual(self.repo.get_import_origins(item.id, include_snapshots=True), before)
        self.assertEqual(self.counts(), (1, 1, 1))
        self.assertEqual(set(self.repo.get_import_origins(item.id)[0]),
                         {'id', 'item_id', 'source_namespace', 'source_key'})
        self.assertEqual(self.repo.get_import_origins(), self.repo.get_import_origins(item.id))
        self.assertEqual(UUID(before[0]['id']).version, 4)
        self.assertEqual(UUID(before[0]['snapshots'][0]['id']).version, 4)
        self.assertEqual(before[0]['snapshots'][0]['parsed_record'], origin['parsed_record'])
        self.assertEqual(before[0]['snapshots'][0]['source_timestamp'], origin['source_timestamp'])

    def test_changed_values_in_new_export_append_without_rewriting_old_evidence(self):
        first = source_record()
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Current catalog title'), first)
        original = self.repo.get_import_origins(item.id, include_snapshots=True)[0]['snapshots'][0]
        second = source_record(export_sha256='b' * 64, source_timestamp=None, legacy_index=9,
                               raw_record_xml='<book id="17"><isbn>9780000000003</isbn></book>',
                               parsed_record={'title': 'Changed source', 'isbn_values': ['9780000000003']})
        self.repo.attach_import_origin(item.id, second)
        snapshots = self.repo.get_import_origins(item.id, include_snapshots=True)[0]['snapshots']
        self.assertEqual(snapshots[0], original)
        self.assertEqual(snapshots[1]['raw_record_xml'], second['raw_record_xml'])
        self.assertEqual(snapshots[1]['parsed_record'], second['parsed_record'])
        self.assertIsNone(snapshots[1]['source_timestamp'])
        self.assertEqual(self.repo.get_by_id(item.id).title, 'Current catalog title')
        self.assertEqual(self.counts(), (1, 1, 2))

    def test_same_export_different_position_is_separate_evidence(self):
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Synthetic item'), source_record())
        self.repo.attach_import_origin(item.id, source_record(source_position=1))
        self.assertEqual(self.counts(), (1, 1, 2))

    def test_parsed_only_internal_input_preserves_unavailable_raw_xml_as_empty(self):
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Parsed-only input'),
                                                  source_record(raw_record_xml=''))
        snapshot = self.repo.get_import_origins(item.id, include_snapshots=True)[0]['snapshots'][0]
        self.assertEqual(snapshot['raw_record_xml'], '')
        self.assertEqual(snapshot['parsed_record'], source_record()['parsed_record'])

    def test_concurrent_attachment_of_same_source_evidence_is_idempotent(self):
        item = self.repo.create(MediaItemCreate(title='Synthetic item'))
        ready = threading.Barrier(2)

        def attach():
            ready.wait(timeout=5)
            self.repo.attach_import_origin(item.id, source_record())

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(attach) for _ in range(2)]
            for future in futures:
                future.result(timeout=10)
        self.assertEqual(self.counts(), (1, 1, 1))

    def test_changed_payload_for_identical_snapshot_identity_is_rejected(self):
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Synthetic item'), source_record())
        before = self.repo.get_import_origins(include_snapshots=True)
        changes = ({'raw_record_xml': '<book>Changed</book>'}, {'source_record_id': '18'},
                   {'legacy_index': 7}, {'source_timestamp': '2016. 01. 02. 11:56:44'},
                   {'parsed_record': {'quantity': False}})
        for change in changes:
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'different evidence'):
                self.repo.attach_import_origin(item.id, source_record(**change))
            self.assertEqual(self.repo.get_import_origins(include_snapshots=True), before)

    def test_identity_collision_cannot_move_origin_or_leave_a_created_item(self):
        first = self.repo.create_with_import_origin(MediaItemCreate(title='First item'), source_record())
        second = self.repo.create(MediaItemCreate(title='Second item'))
        before = self.repo.get_import_origins(include_snapshots=True)
        with self.assertRaisesRegex(ValueError, 'different item'):
            self.repo.attach_import_origin(second.id, source_record(export_sha256='b' * 64))
        with self.assertRaisesRegex(ValueError, 'different item'):
            self.repo.create_with_import_origin(MediaItemCreate(title='Must roll back'), source_record())
        self.assertEqual(self.counts(), (2, 1, 1))
        self.assertEqual(self.repo.get_import_origins(include_snapshots=True), before)
        self.assertEqual(self.repo.get_import_origins(first.id), self.repo.get_import_origins())

    def test_snapshot_insert_failure_rolls_back_base_origin_and_snapshot(self):
        def fail_insert(mapper, connection, target):
            raise RuntimeError('Injected snapshot persistence failure')

        event.listen(ItemImportSnapshotModel, 'before_insert', fail_insert)
        try:
            with self.assertRaisesRegex(RuntimeError, 'snapshot persistence failure'):
                self.repo.create_with_import_origin(MediaItemCreate(title='Must roll back'), source_record())
        finally:
            event.remove(ItemImportSnapshotModel, 'before_insert', fail_insert)
        self.assertEqual(self.counts(), (0, 0, 0))

    def test_catalog_edits_and_type_changes_do_not_rewrite_source_evidence(self):
        item = self.repo.create_with_import_origin(
            MediaItemCreate(title='Original title', legacy_index=6, clz_source_id='collector-id'), source_record())
        before = self.repo.get_import_origins(item.id, include_snapshots=True)
        self.repo.update(item.id, MediaItemUpdate(title='Edited title', legacy_index=44, clz_source_id='edited-id'))
        self.repo.update_media_type(item.id, 'comic')
        self.assertEqual(self.repo.get_import_origins(item.id, include_snapshots=True), before)
        self.repo.attach_import_origin(item.id, source_record())
        self.assertEqual(self.repo.get_import_origins(item.id, include_snapshots=True), before)

    def test_same_local_source_id_in_book_and_comic_namespaces_is_distinct(self):
        book = self.repo.create_with_import_origin(MediaItemCreate(title='Book'), source_record())
        comic = self.repo.create_with_import_origin(MediaItemCreate(title='Comic', media_type='comic'),
                                                     source_record(source_namespace='clz:comic'))
        self.assertNotEqual(self.repo.get_import_origins(book.id)[0]['id'],
                            self.repo.get_import_origins(comic.id)[0]['id'])
        self.assertEqual(self.counts(), (2, 2, 2))

    def test_multiple_raw_isbns_false_zero_and_missing_values_survive_repository_reopen(self):
        origin = source_record(source_record_id=None, legacy_index=None, source_timestamp='')
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Synthetic item', isbn='9780000000001'), origin)
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(self.path)
        snapshot = self.repo.get_import_origins(item.id, include_snapshots=True)[0]['snapshots'][0]
        self.assertEqual(snapshot['raw_record_xml'], origin['raw_record_xml'])
        self.assertEqual(snapshot['parsed_record'], origin['parsed_record'])
        self.assertIs(snapshot['parsed_record']['read_it'], False)
        self.assertEqual(snapshot['parsed_record']['quantity'], 0)
        self.assertIsNone(snapshot['parsed_record']['optional'])
        self.assertEqual(snapshot['source_timestamp'], '')

    def test_existing_items_are_not_automatically_backfilled(self):
        item = self.repo.create(MediaItemCreate(title='Existing item', legacy_index=5, clz_source_id='known'))
        before = item.model_dump()
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(self.path)
        self.assertEqual(self.repo.get_by_id(item.id).model_dump(), before)
        self.assertEqual(self.repo.get_import_origins(include_snapshots=True), [])

    def test_invalid_origin_fields_reject_before_creating_any_rows(self):
        cases = [
            {'source_namespace': 'clz:board_game'}, {'source_namespace': None}, {'source_key': '  '},
            {'export_sha256': 'a' * 63}, {'export_sha256': 'g' * 64},
            {'source_position': -1}, {'source_position': True}, {'source_position': 1.2},
            {'source_position': 2**63}, {'source_record_id': 17}, {'legacy_index': False},
            {'legacy_index': 2**63}, {'source_timestamp': date(2016, 1, 2)},
            {'raw_record_xml': None}, {'parsed_record': []}, {'parsed_record': {'date': date(2016, 1, 2)}},
            {'parsed_record': {1: 'non-string key'}}, {'parsed_record': {'value': float('nan')}},
            {'unexpected': 'field'},
        ]
        for change in cases:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.repo.create_with_import_origin(MediaItemCreate(title='Invalid source'), source_record(**change))
            self.assertEqual(self.counts(), (0, 0, 0))
        for missing in source_record():
            if missing in ('source_record_id', 'legacy_index', 'source_timestamp'):
                continue
            incomplete = source_record()
            del incomplete[missing]
            with self.subTest(missing=missing), self.assertRaises(ValueError):
                self.repo.create_with_import_origin(MediaItemCreate(title='Incomplete source'), incomplete)
            self.assertEqual(self.counts(), (0, 0, 0))

    def test_missing_target_and_invalid_target_ids_do_not_create_origins(self):
        for item_id in (999, 0, -1, True, '1'):
            with self.subTest(item_id=item_id), self.assertRaises(ValueError):
                self.repo.attach_import_origin(item_id, source_record())
            self.assertEqual(self.counts(), (0, 0, 0))

    def test_repository_delete_cleans_evidence_even_on_connection_without_fk_enforcement(self):
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Disposable item'), source_record())
        self.repo.engine.dispose()
        with self.repo.engine.connect() as connection:
            # Deliberately simulate a legacy connection without FK enforcement.
            connection.exec_driver_sql('PRAGMA foreign_keys=OFF')
            self.assertEqual(connection.exec_driver_sql('PRAGMA foreign_keys').scalar_one(), 0)
        self.assertTrue(self.repo.delete(item.id))
        self.assertEqual(self.counts(), (0, 0, 0))
        replacement = self.repo.create(MediaItemCreate(title='Replacement item'))
        self.assertEqual(replacement.id, item.id)
        self.assertEqual(self.repo.get_import_origins(replacement.id, include_snapshots=True), [])

    def test_declared_foreign_keys_cascade_both_evidence_tables(self):
        item = self.repo.create_with_import_origin(MediaItemCreate(title='Disposable item'), source_record())
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute('PRAGMA foreign_keys=ON')
            connection.execute('DELETE FROM media_items WHERE id=?', (item.id,))
            self.assertEqual(connection.execute('PRAGMA foreign_key_check').fetchall(), [])
        self.assertEqual(self.counts(), (0, 0, 0))


if __name__ == '__main__':
    unittest.main()
