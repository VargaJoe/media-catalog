"""Collector identity regressions through real XML, service and SQLite storage.

Fixtures are synthetic, have no cover paths, and never open owner configuration,
the application, a network service, or the default catalog database.
"""
from contextlib import closing
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

from domain.clz_import_service import CLZImportService
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.clz_preview_catalog import ReadOnlyCLZCatalog
from infrastructure.clz_xml_parser import parse_clz_xml
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository


STAMP = '2021. 03. 04. 12:34:56'


def export_xml(media_type='book', *records):
    """Use nested dates for Book/Comic and direct dates for the other formats."""
    elements = []
    for position, record in enumerate(records):
        title = escape(record.get('title', 'Synthetic series'))
        issue = escape(record.get('issue', '1'))
        record_id = record.get('record_id', f'fixture-{position}')
        local_id = '' if record_id is None else f'<id>{escape(record_id)}</id>'
        timestamp = escape(record.get('timestamp', STAMP))
        title_fields = (f'<mainsection><title>{title}</title><issuenr>{issue}</issuenr>'
                        '<bpid>shared-core-id</bpid></mainsection>'
                        if media_type in ('book', 'comic') else f'<title>{title}</title>')
        date_field = (f'<dateadded><date>{timestamp}</date></dateadded>'
                      if media_type in ('book', 'comic') else f'<dateadded>{timestamp}</dateadded>')
        isbn = escape(record.get('isbn', '9780140328721'))
        elements.append(f'<{media_type}>{local_id}<index>{record.get("index", 7)}</index>'
                        f'{title_fields}<issuenr>{issue}</issuenr><isbn>{isbn}</isbn>'
                        f'<barcode>{isbn}</barcode>{date_field}</{media_type}>')
    return (f'<{media_type}info><{media_type}list>' + ''.join(elements) +
            f'</{media_type}list></{media_type}info>').encode('utf-8')


class CLZOriginIdentityTests(unittest.TestCase):
    def test_one_sided_missing_legacy_issue_requires_inspection_without_writes(self):
        for stored_issue, incoming_issue in ((None, '1'), ('1', '')):
            with self.subTest(stored=stored_issue, incoming=incoming_issue):
                item = self.items.create(MediaItemCreate(
                    title='Incomplete legacy issue fixture', legacy_index=91, issue_no=stored_issue))
                payload = export_xml('book', {'record_id': 'incoming-issue', 'index': 91,
                                              'title': item.title, 'issue': incoming_issue})
                parsed, kind = self.parse(payload)
                before = self.database.read_bytes(), self.database_state()
                preview = self.preview.preview_items(parsed, kind)
                self.assertEqual((preview['invalid_count'], preview['new_count']), (1, 0))
                self.assertEqual((self.database.read_bytes(), self.database_state()), before)
                result = self.service.import_items_with_result(parsed, kind)
                self.assertEqual((result['failed_count'], result['imported_count']), (1, 0))
                self.assertEqual((self.database.read_bytes(), self.database_state()), before)
                self.items.delete(item.id)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='clz-origin-fixture-')
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.database = self.work / 'catalog.db'
        media = self.work / 'media'
        media.mkdir()
        self.items = SQLiteItemRepository(str(self.database))
        people = SQLitePersonRepository(str(self.database))
        links = SQLiteItemPersonRepository(str(self.database))
        for repository in (self.items, people, links):
            self.addCleanup(repository.engine.dispose)
        self.service = CLZImportService(self.items, people, links, media)
        self.preview = CLZImportService(ReadOnlyCLZCatalog(self.database), people, links, media)

    def sql(self, statement, parameters=()):
        with closing(sqlite3.connect(self.database)) as connection:
            connection.row_factory = sqlite3.Row
            return [dict(row) for row in connection.execute(statement, parameters)]

    def database_state(self):
        with closing(sqlite3.connect(self.database)) as connection:
            return tuple(connection.iterdump())

    def parse(self, payload):
        return parse_clz_xml(io.BytesIO(payload))

    def import_xml(self, payload):
        records, media_type = self.parse(payload)
        result = self.service.import_items_with_result(records, media_type)
        self.assertEqual(result['partial_count'], 0, result)
        return result

    def preview_xml(self, payload):
        records, media_type = self.parse(payload)
        before = self.database.read_bytes(), self.database_state()
        result = self.preview.preview_items(records, media_type)
        self.assertEqual((self.database.read_bytes(), self.database_state()), before)
        return result

    def origin_rows(self):
        return self.sql('SELECT item_id,source_namespace,source_key FROM item_import_origins '
                        'ORDER BY source_namespace,source_key')

    def test_equal_index_title_and_isbn_with_different_issues_import_both_and_repeat_skips(self):
        xml = export_xml('book', {'record_id': 'volume-a', 'issue': '1'},
                         {'record_id': 'volume-b', 'issue': '2'})
        preview = self.preview_xml(xml)
        self.assertEqual((preview['new_count'], preview['invalid_count']), (2, 0))
        first = self.import_xml(xml)
        self.assertEqual((first['imported_count'], first['failed_count'], first['skipped_count']), (2, 0, 0))
        saved = self.sql('SELECT id,legacy_index,title,isbn,issue_no FROM media_items ORDER BY id')
        self.assertEqual([row['issue_no'] for row in saved], ['1', '2'])
        self.assertEqual(len({row['isbn'] for row in saved}), 1)
        self.assertEqual([row['source_key'] for row in self.origin_rows()], ['id:volume-a', 'id:volume-b'])
        before = self.database_state()
        again = self.import_xml(xml)
        self.assertEqual((again['imported_count'], again['skipped_count'], again['failed_count']), (0, 2, 0))
        self.assertEqual(self.database_state(), before)

    def test_different_xml_ids_do_not_collapse_even_when_all_legacy_fields_match(self):
        first = export_xml('book', {'record_id': 'edition-a'})
        second = export_xml('book', {'record_id': 'edition-b'})
        self.assertEqual(self.import_xml(first)['imported_count'], 1)
        self.assertEqual(self.preview_xml(second)['new_count'], 1)
        self.assertEqual(self.import_xml(second)['imported_count'], 1)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 2)
        self.assertEqual(len({row['item_id'] for row in self.origin_rows()}), 2)

    def test_retype_and_catalog_title_index_edits_do_not_change_import_identity(self):
        xml = export_xml('book', {'record_id': 'retained-source'})
        self.assertEqual(self.import_xml(xml)['imported_count'], 1)
        item_id = self.sql('SELECT id FROM media_items')[0]['id']
        self.items.update_media_type(item_id, 'comic')
        self.items.update(item_id, MediaItemUpdate(title='Edited catalog title', legacy_index=800))
        before = self.database_state()
        preview = self.preview_xml(xml)
        self.assertEqual((preview['new_count'], preview['skipped_count']), (0, 1))
        result = self.import_xml(xml)
        self.assertEqual((result['imported_count'], result['skipped_count']), (0, 1))
        self.assertEqual(self.database_state(), before)
        self.assertEqual(self.sql('SELECT id,media_type,title,legacy_index FROM media_items'), [{
            'id': item_id, 'media_type': 'comic', 'title': 'Edited catalog title', 'legacy_index': 800}])
        self.assertEqual(self.origin_rows(), [{'item_id': item_id, 'source_namespace': 'clz:book',
                                               'source_key': 'id:retained-source'}])

    def test_same_local_id_in_book_and_comic_namespaces_is_two_items(self):
        for media_type in ('book', 'comic'):
            xml = export_xml(media_type, {'record_id': 'same-local-id'})
            self.assertEqual(self.import_xml(xml)['imported_count'], 1)
        rows = self.origin_rows()
        self.assertEqual([row['source_namespace'] for row in rows], ['clz:book', 'clz:comic'])
        self.assertEqual({row['source_key'] for row in rows}, {'id:same-local-id'})
        self.assertEqual(len({row['item_id'] for row in rows}), 2)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 2)

    def test_multiple_explicit_origins_on_one_item_both_reimports_skip(self):
        book = export_xml('book', {'record_id': 'book-edition'})
        comic = export_xml('comic', {'record_id': 'comic-edition'})
        self.assertEqual(self.import_xml(book)['imported_count'], 1)
        item_id = self.sql('SELECT id FROM media_items')[0]['id']
        comic_records, _ = self.parse(comic)
        self.items.attach_import_origin(item_id, comic_records[0]['_clz_source'])
        before = self.database_state()
        for xml in (book, comic):
            self.assertEqual(self.preview_xml(xml)['skipped_count'], 1)
            result = self.import_xml(xml)
            self.assertEqual((result['imported_count'], result['skipped_count']), (0, 1))
        self.assertEqual(self.database_state(), before)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 1)
        self.assertEqual([row['item_id'] for row in self.origin_rows()], [item_id, item_id])

    def test_reimport_appends_new_raw_snapshot_without_changing_primary_isbn(self):
        original = export_xml('book', {'record_id': 'stable', 'isbn': '9780140328721'})
        changed = export_xml('book', {'record_id': 'stable', 'isbn': '9780140328738',
                                      'title': 'New export title', 'index': 98,
                                      'timestamp': '2022. 06. 07. 08:09:10'})
        self.assertEqual(self.import_xml(original)['imported_count'], 1)
        primary = self.sql('SELECT * FROM media_items')
        old_snapshot = self.sql('SELECT * FROM item_import_snapshots')
        self.assertEqual(self.preview_xml(changed)['skipped_count'], 1)
        result = self.import_xml(changed)
        self.assertEqual((result['imported_count'], result['skipped_count']), (0, 1))
        self.assertEqual(self.sql('SELECT * FROM media_items'), primary)
        self.assertEqual(primary[0]['isbn'], '9780140328721')
        self.assertEqual(self.sql('SELECT * FROM item_import_snapshots WHERE id=?',
                                  (old_snapshot[0]['id'],)), old_snapshot)
        snapshots = self.sql('SELECT * FROM item_import_snapshots')
        self.assertEqual(len(snapshots), 2)
        changed_snapshot = next(row for row in snapshots if row['export_sha256'] == hashlib.sha256(changed).hexdigest())
        self.assertEqual(changed_snapshot['source_record_id'], 'stable')
        self.assertEqual(changed_snapshot['source_timestamp'], '2022. 06. 07. 08:09:10')
        self.assertEqual(json.loads(changed_snapshot['parsed_record_json'])['isbn'], '9780140328738')
        self.assertEqual(ET.fromstring(changed_snapshot['raw_record_xml']).findtext('isbn'), '9780140328738')
        origins = self.items.get_import_origins(primary[0]['id'], include_snapshots=True)
        self.assertEqual(len(origins), 1)
        self.assertEqual(len(origins[0]['snapshots']), 2)
        before = self.database_state()
        self.assertEqual(self.import_xml(changed)['skipped_count'], 1)
        self.assertEqual(self.database_state(), before)

    def test_single_untracked_legacy_match_is_adopted_without_overwriting_catalog(self):
        item = self.items.create(MediaItemCreate(title='Synthetic series', legacy_index=7,
                                                issue_no='1', isbn='catalog-value'))
        xml = export_xml('book', {'record_id': 'legacy-adoption'})
        before = self.sql('SELECT * FROM media_items')
        self.assertEqual(self.preview_xml(xml)['skipped_count'], 1)
        self.assertEqual(self.import_xml(xml)['skipped_count'], 1)
        self.assertEqual(self.sql('SELECT * FROM media_items'), before)
        self.assertEqual(self.origin_rows(), [{'item_id': item.id, 'source_namespace': 'clz:book',
                                               'source_key': 'id:legacy-adoption'}])

    def test_ambiguous_untracked_legacy_matches_fail_preview_and_import_without_writes(self):
        for _ in range(2):
            self.items.create(MediaItemCreate(title='Synthetic series', legacy_index=7, issue_no='1'))
        xml = export_xml('book', {'record_id': 'ambiguous'})
        before = self.database_state()
        preview = self.preview_xml(xml)
        self.assertEqual((preview['new_count'], preview['skipped_count'], preview['invalid_count']), (0, 0, 1))
        result = self.import_xml(xml)
        self.assertEqual((result['imported_count'], result['skipped_count'], result['failed_count']), (0, 0, 1))
        self.assertEqual(self.database_state(), before)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 2)
        self.assertEqual(self.origin_rows(), [])
        self.assertEqual(self.sql('SELECT id FROM item_import_snapshots'), [])

    def test_conflicting_same_source_id_in_one_export_is_invalid_instead_of_silently_skipped(self):
        xml = export_xml('book', {'record_id': 'conflict', 'issue': '1'},
                         {'record_id': 'conflict', 'issue': '2'})
        preview = self.preview_xml(xml)
        self.assertEqual((preview['new_count'], preview['invalid_count'], preview['skipped_count']), (1, 1, 0))
        result = self.import_xml(xml)
        self.assertEqual((result['imported_count'], result['failed_count'], result['skipped_count']), (1, 1, 0))
        self.assertEqual(self.sql('SELECT issue_no FROM media_items'), [{'issue_no': '1'}])
        self.assertEqual(len(self.origin_rows()), 1)
        self.assertEqual(len(self.sql('SELECT id FROM item_import_snapshots')), 1)

    def test_conflicting_origin_create_rolls_back_new_item_and_all_evidence(self):
        xml = export_xml('book', {'record_id': 'already-owned'})
        self.assertEqual(self.import_xml(xml)['imported_count'], 1)
        records, _ = self.parse(xml)
        before = self.database_state()
        with self.assertRaises(ValueError):
            self.items.create_with_import_origin(MediaItemCreate(title='Must roll back'),
                                                  records[0]['_clz_source'])
        self.assertEqual(self.database_state(), before)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 1)

    def test_parser_all_five_formats_preserve_local_ids_full_timestamps_and_source_evidence(self):
        for media_type in ('book', 'comic', 'movie', 'game', 'music'):
            with self.subTest(media_type=media_type):
                xml = export_xml(media_type, {'record_id': 'local-a', 'index': 42},
                                 {'record_id': 'local-b', 'index': 41})
                records, detected = self.parse(xml)
                self.assertEqual(detected, media_type)
                self.assertEqual(len(records), 2)
                for position, record in enumerate(records):
                    origin = record['_clz_source']
                    record_id = ('local-a', 'local-b')[position]
                    self.assertEqual(origin['source_namespace'], 'clz:' + media_type)
                    self.assertEqual(origin['source_key'], 'id:' + record_id)
                    self.assertEqual(origin['source_record_id'], record_id)
                    self.assertEqual(origin['source_position'], position)
                    self.assertEqual(origin['legacy_index'], (42, 41)[position])
                    self.assertEqual(origin['source_timestamp'], STAMP)
                    self.assertEqual(origin['export_sha256'], hashlib.sha256(xml).hexdigest())
                    raw = ET.fromstring(origin['raw_record_xml'])
                    self.assertEqual(raw.tag, media_type)
                    self.assertEqual(raw.findtext('id'), record_id)
                    self.assertEqual(raw.findtext('dateadded/date') or raw.findtext('dateadded'), STAMP)
                    parsed = json.loads(json.dumps(origin['parsed_record'], allow_nan=False))
                    self.assertEqual(parsed['title'], 'Synthetic series')
                    self.assertEqual(parsed['index'], (42, 41)[position])
                    self.assertNotIn('_clz_source', parsed)

    def test_missing_xml_local_id_uses_stable_legacy_origin_and_keeps_new_evidence(self):
        original = export_xml('book', {'record_id': None})
        changed = export_xml('book', {'record_id': None, 'isbn': '9780140328738'})
        records, _ = self.parse(original)
        origin = records[0]['_clz_source']
        self.assertIsNone(origin['source_record_id'])
        self.assertRegex(origin['source_key'], r'^legacy:[0-9a-f]{64}$')
        self.assertEqual(self.import_xml(original)['imported_count'], 1)
        self.assertEqual(self.import_xml(changed)['skipped_count'], 1)
        self.assertEqual(len(self.sql('SELECT id FROM media_items')), 1)
        self.assertEqual(len(self.origin_rows()), 1)
        self.assertEqual(len(self.sql('SELECT id FROM item_import_snapshots')), 2)
        self.assertEqual(self.sql('SELECT isbn FROM media_items'), [{'isbn': '9780140328721'}])


if __name__ == '__main__':
    unittest.main()
