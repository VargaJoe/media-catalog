"""Disposable real API/repository checks for read-only CLZ preview and import receipts."""
import importlib.util
import io
import os
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import shutil
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import Mock, patch
from xml.sax.saxutils import escape

from fastapi.testclient import TestClient

from domain.clz_import_service import CLZImportService, IMPORT_RESULT_ROW_LIMIT
from domain.models import MediaItemCreate
from infrastructure.clz_xml_parser import parse_clz_xml
from infrastructure.clz_preview_catalog import CLZPreviewConflict, ReadOnlyCLZCatalog
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository


def book_xml(*items):
    records = []
    for item in items:
        title = escape(item.get('title', 'Example'))
        cover = escape(item.get('cover', ''))
        credit = escape(item.get('person', ''))
        records.append(f'''<book><index>{item.get('index', 1)}</index>
            <mainsection><title>{title}</title><bpid>source</bpid>
            <authors><author><person><displayname>{credit}</displayname></person><roleid>dfAuthor</roleid></author></authors>
            </mainsection>
            <coverfront>{cover}</coverfront><isbn>9780140328721</isbn>
            </book>''')
    return ('<bookinfo><booklist>' + ''.join(records) + '</booklist></bookinfo>').encode()


class CLZImportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root_temp = tempfile.TemporaryDirectory(prefix='clz-api-fixture-')
        cls.root = Path(cls.root_temp.name)
        cls.root.joinpath('media').mkdir()
        external = types.ModuleType('infrastructure.external_book_search')
        for name in ('search_open_library', 'import_remote_cover', 'search_mokka_z3950',
                     'search_google_gemini', 'search_google_books', 'build_mokka_query_debug',
                     'gemini_available', 'google_books_available'):
            setattr(external, name, Mock())
        oszk = types.ModuleType('infrastructure.oszk_book_search')
        oszk.search_oszk = Mock(return_value=[])
        oszk.oszk_available = Mock(return_value=False)
        source = Path(__file__).resolve().parents[1] / 'src' / 'api' / 'main.py'
        spec = importlib.util.spec_from_file_location('clz_fixture_main', source)
        cls.module = importlib.util.module_from_spec(spec)
        config_path = source.parents[2] / 'library-config.json'
        original_exists = Path.exists

        def fixture_exists(path):
            # Main's legacy default config must not read owner configuration.
            return False if path == config_path else original_exists(path)

        with patch.dict(os.environ, {'MEDIA_CATALOG_ENV_FILE': '',
                                   'MEDIA_CATALOG_PASSWORD': 'clz-fixture-password',
                                   'MEDIA_CATALOG_PASSWORD_HASH': '',
                                   'MEDIA_CATALOG_MEDIA_DIR': str(cls.root / 'media'),
                                   'ALLOWED_ORIGINS': ''}), \
             patch.dict(sys.modules, {'infrastructure.external_book_search': external,
                                      'infrastructure.oszk_book_search': oszk}), \
             patch.object(Path, 'exists', fixture_exists):
            spec.loader.exec_module(cls.module)
        cls.module.app.state.owner_auth.login_limit = 1000

    @classmethod
    def tearDownClass(cls):
        cls.root_temp.cleanup()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.media = self.work / 'media'
        self.media.mkdir()
        self.database = self.work / 'library.db'
        self.items = SQLiteItemRepository(str(self.database))
        self.people = SQLitePersonRepository(str(self.database))
        self.links = SQLiteItemPersonRepository(str(self.database))
        for repository in (self.items, self.people, self.links):
            self.addCleanup(repository.engine.dispose)
        self.service = CLZImportService(self.items, self.people, self.links, self.media)
        self.module.MEDIA_DIR = self.media
        self.module.app.dependency_overrides.update({
            self.module.get_item_repository: lambda: self.items,
            self.module.get_clz_preview_repository: lambda: self.items,
            self.module.get_person_repository: lambda: self.people,
            self.module.get_item_person_repository: lambda: self.links,
        })
        self.addCleanup(self.module.app.dependency_overrides.clear)
        # Startup checks stay in the disposable directory even though pytest/
        # unittest is launched in the canonical checkout.
        cwd = patch.object(self.module.Path, 'cwd', return_value=self.work)
        cwd.start()
        self.addCleanup(cwd.stop)
        self.client = TestClient(self.module.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        login = self.client.post('/api/auth/login', json={
            'password': 'clz-fixture-password', 'client': 'native'})
        self.assertEqual(login.status_code, 200, login.text)
        self.client.headers['Authorization'] = 'Bearer ' + login.json()['token']

    def upload(self, xml, *, preview=True, filename='export.xml'):
        endpoint = '/api/import-clz/preview' if preview else '/api/import-clz'
        return self.client.post(endpoint, files={'file': (filename, xml, 'application/xml')})

    def snapshot(self):
        with closing(sqlite3.connect(self.database)) as connection:
            dump = tuple(connection.iterdump())
        return (self.database.read_bytes(), dump,
                tuple(sorted(str(path.relative_to(self.media)) for path in self.media.rglob('*'))))

    def test_preview_and_cancel_have_zero_writes_or_cover_access(self):
        cover = self.work / 'local-cover.jpg'
        cover.write_bytes(b'disposable cover content')
        before = self.snapshot()
        xml = book_xml({'title': 'Preview only', 'cover': str(cover), 'person': 'Fixture Author'})
        with patch.object(CLZImportService, '_import_cover_images', side_effect=AssertionError('cover path entered')), \
             patch.object(self.items, 'create', side_effect=AssertionError('item write')), \
             patch.object(self.items, 'create_with_import_origin', side_effect=AssertionError('origin item write')), \
             patch.object(self.items, 'attach_import_origin', side_effect=AssertionError('origin write')), \
             patch.object(self.people, 'create', side_effect=AssertionError('person write')), \
             patch.object(self.links, 'add_person_to_item', side_effect=AssertionError('link write')), \
             patch.object(self.module, 'SQLitePersonRepository', side_effect=AssertionError('person repository created')), \
             patch.object(self.module, 'SQLiteItemPersonRepository', side_effect=AssertionError('link repository created')):
            response = self.upload(xml)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()['new_count'], 1)
            self.assertEqual(response.json()['rows'][0]['status'], 'new')
            # Cancellation simply omits the separate confirmation POST. The
            # catalog readback after repeated preview must still be empty.
            self.assertEqual(self.upload(xml).status_code, 200)
            self.assertEqual(self.client.get('/api/items').json(), [])
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(any('not checked or copied' in warning for warning in response.json()['warnings']))

    def test_preview_real_dependency_adds_no_schema_or_catalog_effects(self):
        self.module.app.dependency_overrides.pop(self.module.get_clz_preview_repository)
        before = self.snapshot()
        with patch.object(self.module, 'SQLiteItemRepository', side_effect=AssertionError('write-capable repository created')):
            response = self.upload(book_xml({'title': 'Read only'}))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.snapshot(), before)

    def test_concurrent_first_api_reads_and_person_write_initialize_one_fresh_catalog(self):
        empty = self.work / 'concurrent-first-requests'
        empty.mkdir()
        database = empty / 'library.db'
        before = self.snapshot()
        self.assertFalse(database.exists())
        repositories = []

        def item_factory():
            repository = SQLiteItemRepository(str(database))
            repositories.append(repository)
            return repository

        def person_factory():
            repository = SQLitePersonRepository(str(database))
            repositories.append(repository)
            return repository

        start = threading.Barrier(3)

        def request(write=False):
            start.wait(timeout=10)
            if write:
                return self.client.post('/api/people', json={'name': 'Concurrent first-request person'})
            return self.client.get('/api/items')

        try:
            # Exercise the real repository dependencies, using absolute
            # disposable paths so relative default constructors cannot open
            # the owner's catalog. Concurrent API requests start from no DB.
            with patch.dict(self.module.app.dependency_overrides, {}, clear=True), \
                 patch.object(self.module, 'SQLiteItemRepository', item_factory), \
                 patch.object(self.module, 'SQLitePersonRepository', person_factory), \
                 ThreadPoolExecutor(max_workers=3) as executor:
                futures = [executor.submit(request), executor.submit(request), executor.submit(request, True)]
                responses = [future.result(timeout=30) for future in futures]
                for response in responses:
                    self.assertTrue(200 <= response.status_code < 300, response.text)
                self.assertEqual(responses[0].json(), [])
                self.assertEqual(responses[1].json(), [])
                person = responses[2].json()
                self.assertEqual(person['name'], 'Concurrent first-request person')
                self.assertEqual(self.client.get('/api/items').json(), [])
                self.assertEqual(self.client.get('/api/people').json(), [person])
        finally:
            for repository in repositories:
                repository.engine.dispose()
        self.assertTrue(database.exists())
        # The dependency overrides are restored and the normal test catalog is
        # unchanged; the parallel writes exist only in the disposable fixture.
        self.assertIs(self.module.app.dependency_overrides[self.module.get_item_repository](), self.items)
        self.assertEqual(self.snapshot(), before)

    def test_preview_first_request_does_not_create_missing_database(self):
        self.module.app.dependency_overrides.pop(self.module.get_clz_preview_repository)
        empty = self.work / 'empty-catalog'
        empty.mkdir()
        with patch.object(self.module.Path, 'cwd', return_value=empty):
            response = self.upload(book_xml({'title': 'First preview'}))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['new_count'], 1)
        self.assertEqual(list(empty.iterdir()), [])

    def test_preview_legacy_database_reads_keys_without_migration(self):
        self.module.app.dependency_overrides.pop(self.module.get_clz_preview_repository)
        legacy = self.work / 'legacy-catalog'
        legacy.mkdir()
        database = legacy / 'library.db'
        with closing(sqlite3.connect(database)) as connection:
            connection.execute('CREATE TABLE books (legacy_index INTEGER, title TEXT)')
            connection.execute('INSERT INTO books VALUES (5, ?)', (' Legacy title ',))
            connection.commit()
        before = database.read_bytes()
        with patch.object(self.module.Path, 'cwd', return_value=legacy):
            response = self.upload(book_xml({'index': 5, 'title': 'LEGACY TITLE'}))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['skipped_count'], 1)
        self.assertEqual(database.read_bytes(), before)
        self.assertEqual([path.name for path in legacy.iterdir()], ['library.db'])

    def test_preview_wal_rejects_before_sqlite_open_with_bytes_and_paths_untouched(self):
        self.module.app.dependency_overrides.pop(self.module.get_clz_preview_repository)
        wal_root = self.work / 'wal-catalog'
        wal_root.mkdir()
        database = wal_root / 'library.db'
        writer = sqlite3.connect(database)
        self.addCleanup(writer.close)
        writer.execute('PRAGMA journal_mode=WAL')
        writer.execute('CREATE TABLE media_items (legacy_index INTEGER, title TEXT, media_type TEXT)')
        writer.execute("INSERT INTO media_items VALUES (5, 'Committed WAL duplicate', 'book')")
        writer.commit()

        def files():
            return {path.name: path.read_bytes() for path in wal_root.iterdir()}

        before = files()
        self.assertEqual(set(before), {'library.db', 'library.db-wal', 'library.db-shm'})
        with patch.object(self.module.Path, 'cwd', return_value=wal_root), \
             patch('infrastructure.clz_preview_catalog.sqlite3.connect', side_effect=AssertionError('SQLite opened')):
            response = self.upload(book_xml({'index': 5, 'title': 'Committed WAL duplicate'}))
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn('WAL', response.json()['detail'])
        self.assertNotIn('new_count', response.json())
        self.assertNotIn('skipped_count', response.json())
        self.assertEqual(files(), before)

        # The same copied live database without -shm used to create it on read.
        copied = self.work / 'wal-copy'
        copied.mkdir()
        copy_database = copied / 'library.db'
        shutil.copyfile(database, copy_database)
        shutil.copyfile(Path(str(database) + '-wal'), Path(str(copy_database) + '-wal'))
        copy_before = {path.name: path.read_bytes() for path in copied.iterdir()}
        with patch('infrastructure.clz_preview_catalog.sqlite3.connect', side_effect=AssertionError('SQLite opened')):
            with self.assertRaises(CLZPreviewConflict):
                ReadOnlyCLZCatalog(copy_database).get_all()
        self.assertEqual({path.name: path.read_bytes() for path in copied.iterdir()}, copy_before)

    def test_preview_wal_header_without_sidecar_and_rollback_header_with_sidecar_both_reject(self):
        wal_database = self.work / 'checkpointed.db'
        with closing(sqlite3.connect(wal_database)) as connection:
            connection.execute('PRAGMA journal_mode=WAL')
            connection.execute('CREATE TABLE media_items (legacy_index INTEGER, title TEXT, media_type TEXT)')
            connection.commit()
        self.assertFalse(Path(str(wal_database) + '-wal').exists())
        self.assertEqual(wal_database.read_bytes()[18:20], b'\x02\x02')
        stale_wal = Path(str(self.database) + '-wal')
        stale_wal.write_bytes(b'disposable leftover WAL marker')
        before = {path.name: path.read_bytes() for path in self.work.iterdir() if path.is_file()}
        with patch('infrastructure.clz_preview_catalog.sqlite3.connect', side_effect=AssertionError('SQLite opened')):
            for database in (wal_database, self.database):
                with self.subTest(database=database.name), self.assertRaises(CLZPreviewConflict):
                    ReadOnlyCLZCatalog(database).get_all()
        self.assertEqual({path.name: path.read_bytes() for path in self.work.iterdir() if path.is_file()}, before)

    def test_preview_preserves_exact_dedupe_and_sequential_repeated_keys(self):
        self.items.create(MediaItemCreate(title=' Existing ', legacy_index=9, media_type='book'))
        self.items.create(MediaItemCreate(title='Type specific', legacy_index=8, media_type='movie'))
        xml = book_xml({'index': 9, 'title': 'existing'}, {'index': 8, 'title': 'Type specific'},
                       {'index': 3, 'title': 'First'}, {'index': 3, 'title': ' FIRST '},
                       {'index': 4, 'title': 'First'}, {'index': 3, 'title': 'Different'})
        before = self.snapshot()
        result = self.upload(xml).json()
        self.assertEqual((result['total_count'], result['new_count'], result['skipped_count'], result['invalid_count']),
                         (6, 4, 2, 0))
        self.assertEqual([row['legacy_index'] for row in result['rows']], [3, 3, 3, 4, 8, 9])
        self.assertEqual(self.snapshot(), before)

    def test_confirmed_import_reads_back_items_credits_covers_and_repeat_skips(self):
        cover = self.work / 'local-cover.JPG'
        cover.write_bytes(b'disposable cover content')
        xml = book_xml({'index': 5, 'title': 'Confirmed', 'cover': str(cover), 'person': 'Fixture Author'},
                       {'index': 5, 'title': ' confirmed '})
        self.assertEqual(self.upload(xml).json()['new_count'], 1)
        response = self.upload(xml, preview=False)
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual((result['imported_count'], result['skipped_count'], result['failed_count'], result['partial_count']),
                         (1, 1, 0, 0))
        self.assertEqual([row['status'] for row in result['rows']], ['imported', 'skipped'])
        items = self.client.get('/api/items').json()
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]['title'], 'Confirmed')
        self.assertEqual(len(self.people.get_all()), 1)
        self.assertEqual(len(self.links.get_people_for_item(items[0]['id'])), 1)
        self.assertEqual(len(list((self.media / 'covers').iterdir())), 1)
        self.assertEqual(result['rows'][0]['item_id'], items[0]['id'])
        repeated = self.upload(xml, preview=False).json()
        self.assertEqual((repeated['imported_count'], repeated['skipped_count']), (0, 2))
        self.assertEqual(len(self.items.get_all()), 1)

    def test_delete_person_removes_links_but_preserves_imported_item(self):
        result = self.upload(book_xml({'title': 'Linked fixture item', 'person': 'Delete fixture person'}),
                             preview=False).json()
        item_id = result['rows'][0]['item_id']
        person_id = self.people.get_all()[0].id
        self.assertEqual(len(self.client.get(f'/api/people/{person_id}/items').json()), 1)
        response = self.client.delete(f'/api/people/{person_id}')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.client.get(f'/api/items/{item_id}').status_code, 200)
        self.assertEqual(self.client.get(f'/api/items/{item_id}/people').json(), [])
        self.assertEqual(self.client.get(f'/api/people/{person_id}').status_code, 404)

    def test_bounded_rows_keep_full_preview_and_actual_counts(self):
        count = IMPORT_RESULT_ROW_LIMIT + 3
        xml = book_xml(*({'index': number, 'title': f'Bounded {number}'} for number in range(count)))
        preview = self.upload(xml).json()
        self.assertEqual((preview['total_count'], preview['new_count']), (count, count))
        self.assertEqual(len(preview['rows']), IMPORT_RESULT_ROW_LIMIT)
        self.assertTrue(preview['truncated'])
        result = self.upload(xml, preview=False).json()
        self.assertEqual((result['total_count'], result['imported_count']), (count, count))
        self.assertEqual(len(result['rows']), IMPORT_RESULT_ROW_LIMIT)
        self.assertEqual(len(result['warnings']), IMPORT_RESULT_ROW_LIMIT)
        self.assertTrue(result['truncated'])
        self.assertTrue(result['warnings_truncated'])
        self.assertEqual(len(self.items.get_all()), count)

    def test_malformed_unknown_invalid_index_extension_and_empty_upload_are_read_only(self):
        cases = ((b'<bookinfo>', 'export.xml', 'Malformed'),
                 (b'<unknown/>', 'export.xml', 'Unknown'),
                 (book_xml({'index': 'bad'}), 'export.xml', 'invalid literal'),
                 (b'', 'export.xml', 'Malformed'),
                 (b'<bookinfo/>', 'export.txt', 'Only XML'))
        before = self.snapshot()
        for preview in (True, False):
            for xml, filename, message in cases:
                with self.subTest(preview=preview, filename=filename, message=message):
                    response = self.upload(xml, preview=preview, filename=filename)
                    self.assertEqual(response.status_code, 400, response.text)
                    self.assertIn(message, response.json()['detail'])
                    self.assertEqual(self.snapshot(), before)

    def test_oversize_upload_rejects_before_parser_or_domain_writes(self):
        before = self.snapshot()
        with patch.object(self.module, 'CLZ_UPLOAD_MAX_BYTES', 100), \
             patch.object(self.module, 'parse_clz_xml', side_effect=AssertionError('oversize parsed')):
            for preview in (True, False):
                response = self.upload(b'x' * 101, preview=preview)
                self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(self.snapshot(), before)

    def test_exact_upload_limit_uppercase_extension_and_empty_export(self):
        xml = b'<bookinfo><booklist/></bookinfo>'
        with patch.object(self.module, 'CLZ_UPLOAD_MAX_BYTES', len(xml)):
            response = self.upload(xml, filename='EXPORT.XML')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['total_count'], 0)
        self.assertTrue(any('no items' in warning for warning in response.json()['warnings']))

    def test_authentication_required_for_preview_and_confirmation(self):
        self.client.headers.pop('Authorization')
        before = self.snapshot()
        self.assertEqual(self.upload(book_xml()).status_code, 401)
        self.assertEqual(self.upload(book_xml(), preview=False).status_code, 401)
        self.assertEqual(self.snapshot(), before)

    def test_origins_survive_real_api_edit_type_change_and_readonly_reimport_preview(self):
        xml = b"""<bookinfo><booklist><book><id>42</id><index>7</index>
            <mainsection><title>Source identity fixture</title></mainsection>
            <isbn>9780140328721</isbn><dateadded><date>2016. 01. 02. 11:56:43</date></dateadded>
            </book></booklist></bookinfo>"""
        response = self.upload(xml, preview=False)
        self.assertEqual(response.status_code, 200, response.text)
        imported = response.json()
        item_id = imported['rows'][0]['item_id']
        origins_url = f'/api/items/{item_id}/origins'
        origin = self.client.get(origins_url).json()[0]
        self.assertEqual((origin['source_namespace'], origin['source_key']), ('clz:book', 'id:42'))
        self.assertEqual(origin['snapshots'][0]['source_timestamp'], '2016. 01. 02. 11:56:43')
        self.assertIn('<id>42</id>', origin['snapshots'][0]['raw_record_xml'])
        self.assertEqual(self.client.put(f'/api/items/{item_id}', json={
            'title': 'Owner edited title', 'legacy_index': 99}).status_code, 200)
        self.assertEqual(self.client.patch(f'/api/items/{item_id}/media-type',
                                         json={'media_type': 'comic'}).status_code, 200)
        # Exercise the actual write-free reader, not an ORM preview substitute.
        self.module.app.dependency_overrides.pop(self.module.get_clz_preview_repository)
        before = self.snapshot()
        preview = self.upload(xml)
        self.assertEqual((preview.json()['new_count'], preview.json()['skipped_count']), (0, 1))
        self.assertEqual(self.snapshot(), before)
        altered_export = xml.replace(b'9780140328721', b'9780156012195')
        repeated = self.upload(altered_export, preview=False).json()
        self.assertEqual((repeated['imported_count'], repeated['skipped_count']), (0, 1))
        item = self.client.get(f'/api/items/{item_id}').json()
        self.assertEqual((item['media_type'], item['title'], item['legacy_index'], item['isbn']),
                         ('comic', 'Owner edited title', 99, '9780140328721'))
        origins = self.client.get(origins_url).json()
        self.assertEqual(len(origins), 1)
        self.assertEqual({s['parsed_record']['isbn'] for s in origins[0]['snapshots']},
                         {'9780140328721', '9780156012195'})
        self.assertEqual(len(self.items.get_all()), 1)
        self.assertEqual(self.client.post(origins_url, json={}).status_code, 405)
        self.assertEqual(self.client.get('/api/items/99999/origins').status_code, 404)
        self.client.headers.pop('Authorization')
        self.assertEqual(self.client.get(origins_url).status_code, 401)

    def test_person_failure_reports_saved_item_and_created_person_truthfully(self):
        xml = book_xml({'title': 'Credit warning', 'person': 'Orphaned fixture person'})
        with patch.object(self.links, 'add_person_to_item', side_effect=RuntimeError('credit storage unavailable')):
            response = self.upload(xml, preview=False)
        result = response.json()
        self.assertEqual((result['imported_count'], result['partial_count'], result['failed_count']), (1, 1, 0))
        self.assertEqual(result['rows'][0]['status'], 'partial')
        self.assertIn('credit storage unavailable', result['rows'][0]['message'])
        self.assertEqual(len(self.items.get_all()), 1)
        self.assertEqual(len(self.people.get_all()), 1)
        self.assertEqual(self.links.get_people_for_item(result['rows'][0]['item_id']), [])

    def test_metadata_failure_retains_item_and_warns_before_retry(self):
        xml = book_xml({'title': 'Metadata warning'})
        with patch.object(self.items, 'set_item_metadata', side_effect=RuntimeError('metadata storage unavailable')):
            result = self.upload(xml, preview=False).json()
        self.assertEqual((result['imported_count'], result['partial_count'], result['failed_count']), (0, 1, 0))
        self.assertEqual(result['rows'][0]['status'], 'partial')
        self.assertIn('may remain', result['rows'][0]['message'])
        self.assertEqual(self.client.get('/api/items').json()[0]['title'], 'Metadata warning')
        self.assertEqual(self.upload(xml).json()['skipped_count'], 1)

    def test_create_readback_failure_reports_possible_commit(self):
        original_create = self.items.create_with_import_origin

        def committed_failure(item, origin):
            original_create(item, origin)
            raise RuntimeError('readback failed after commit')

        with patch.object(self.items, 'create_with_import_origin', committed_failure):
            result = self.upload(book_xml({'title': 'Committed'}), preview=False).json()
        self.assertEqual(result['partial_count'], 1)
        self.assertEqual(result['failed_count'], 0)
        self.assertIn('inspect the catalog', result['rows'][0]['message'])
        self.assertEqual(self.items.get_all()[0].title, 'Committed')

    def test_missing_unsupported_and_failed_copy_cover_warnings_are_visible(self):
        unsupported = self.work / 'cover.txt'
        unsupported.write_text('fixture', encoding='utf-8')
        cover = self.work / 'cover.jpg'
        cover.write_bytes(b'fixture')
        xml = book_xml({'index': 1, 'title': 'Missing', 'cover': str(self.work / 'absent.jpg')},
                       {'index': 2, 'title': 'Unsupported', 'cover': str(unsupported)},
                       {'index': 3, 'title': 'Copy failed', 'cover': str(cover)})
        with patch('domain.clz_import_service.shutil.copy2', side_effect=OSError('copy denied')):
            result = self.upload(xml, preview=False).json()
        self.assertEqual((result['imported_count'], result['partial_count']), (3, 3))
        messages = ' '.join(result['warnings'])
        for text in ('unavailable on this server', 'unsupported extension', 'copy denied'):
            self.assertIn(text, messages)
        self.assertEqual(len(self.items.get_all()), 3)

    def test_shared_validation_failure_does_not_reserve_duplicate_key_or_copy_covers(self):
        invalid = {'index': 1, 'title': 'Invalid then valid', 'date_added': 'bad-date', 'coverfront': 'unused.jpg'}
        valid = {'index': 1, 'title': 'Invalid then valid'}
        before = self.snapshot()
        with patch.object(CLZImportService, '_import_cover_images', side_effect=AssertionError('preview cover access')):
            preview = self.service.preview_items([invalid, valid])
        self.assertEqual((preview['invalid_count'], preview['new_count'], preview['skipped_count']), (1, 1, 0))
        self.assertEqual(self.snapshot(), before)
        with patch.object(CLZImportService, '_import_cover_images', return_value=None) as covers:
            result = self.service.import_items_with_result([invalid, valid])
        self.assertEqual((result['failed_count'], result['imported_count'], result['partial_count']), (1, 1, 0))
        self.assertEqual(covers.call_count, 1)

    def test_visible_details_are_bounded_without_truncating_imported_title(self):
        title = 'Long ' + 'x' * 3000
        xml = book_xml({'title': title})
        preview = self.upload(xml).json()
        self.assertLess(len(preview['rows'][0]['title']), 550)
        result = self.upload(xml, preview=False).json()
        self.assertLess(len(result['rows'][0]['message']), 1550)
        self.assertLess(len(result['warnings'][0]), 1550)
        self.assertEqual(self.items.get_all()[0].title, title)

    def test_parser_accepts_stream_and_rejects_malformed_with_value_error(self):
        with self.assertRaisesRegex(ValueError, 'Malformed CLZ XML'):
            parse_clz_xml(io.BytesIO(b'<bookinfo>'))
        with self.assertRaisesRegex(ValueError, 'Unknown CLZ XML format'):
            parse_clz_xml(io.BytesIO(b'<other/>'))
        for root, container, entry, media_type in (
            ('bookinfo', 'booklist', 'book', 'book'),
            ('comicinfo', 'comiclist', 'comic', 'comic'),
            ('movieinfo', 'movielist', 'movie', 'movie'),
            ('gameinfo', 'gamelist', 'game', 'game'),
            ('musicinfo', 'musiclist', 'music', 'music'),
        ):
            with self.subTest(media_type=media_type):
                xml = f'<{root}><{container}><{entry}><index>1</index><title>Typed</title></{entry}></{container}></{root}>'.encode()
                parsed, detected = parse_clz_xml(io.BytesIO(xml))
                self.assertEqual(detected, media_type)
                self.assertEqual(len(parsed), 1)
                self.assertEqual(self.upload(xml).json()['media_type'], media_type)


if __name__ == '__main__':
    unittest.main()
