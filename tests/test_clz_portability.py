"""Selected CLZ image attachments through the real shared, authenticated API."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from domain.clz_import_service import CLZImportService
import test_clz_import as legacy
from test_clz_import import book_xml


class CLZPortabilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        legacy.CLZImportTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        legacy.CLZImportTests.tearDownClass.__func__(cls)

    setUp = legacy.CLZImportTests.setUp
    snapshot = legacy.CLZImportTests.snapshot

    def upload(self, xml, paths=(), images=(), *, preview=True):
        files = [('file', ('export.xml', xml, 'application/xml'))]
        files.extend(('covers', (f'image-{index}.png', content, 'image/png'))
                     for index, content in enumerate(images))
        data = {} if paths is None else {'cover_paths': json.dumps(paths)}
        return self.client.post('/api/import-clz/preview' if preview else '/api/import-clz',
                                files=files, data=data)

    def test_selected_preview_and_cancel_do_not_stage_or_write_catalog(self):
        xml = book_xml({'cover': r'C:\old export\Covers\Őrjárat.PNG'})
        before = self.snapshot()
        with patch.object(self.module.tempfile, 'TemporaryDirectory', side_effect=AssertionError('preview staging')), \
             patch.object(CLZImportService, '_import_cover_images', side_effect=AssertionError('preview copy')):
            response = self.upload(xml, ['portable-export/covers/Őrjárat.png'], [b'selected-image'])
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['cover_selection'], {
            'selected_count': 1, 'matched_count': 1, 'missing_count': 0,
            'ambiguous_count': 0, 'unused_count': 0})
        self.assertEqual(self.snapshot(), before)

    def test_manual_cover_uploads_keep_immutable_distinct_paths_and_bytes(self):
        item = self.client.post('/api/items', json={'title': 'Two covers', 'media_type': 'book'}).json()
        paths = []
        for content in (b'first-image', b'second-image'):
            response = self.client.post(f"/api/items/{item['id']}/covers",
                files={'cover': ('same-name.jpg', content, 'image/jpeg')})
            self.assertEqual(response.status_code, 200, response.text)
            paths.append(response.json()['cover_path'])
        self.assertNotEqual(*paths)
        self.assertEqual((self.module.MEDIA_DIR / paths[0]).read_bytes(), b'first-image')
        self.assertEqual((self.module.MEDIA_DIR / paths[1]).read_bytes(), b'second-image')
        saved = self.client.get(f"/api/items/{item['id']}").json()
        self.assertEqual(json.loads(saved['covers']), paths)

    def test_confirmed_cover_is_durable_and_repeat_retains_cover_and_source_identity(self):
        server_cover = self.work / 'same-name.png'
        server_cover.write_bytes(b'legacy-server-image')
        xml = book_xml({'title': 'Portable source', 'cover': str(server_cover)})
        original_exists = os.path.exists

        def no_xml_path_read(path):
            if str(path) == str(server_cover):
                raise AssertionError('XML path was read')
            return original_exists(path)

        with patch('domain.clz_import_service.os.path.exists', no_xml_path_read):
            response = self.upload(xml, ['selected/same-name.png'], [b'uploaded-image'], preview=False)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((response.json()['imported_count'], response.json()['partial_count']), (1, 0))
        item = self.items.get_all()[0]
        covers = json.loads(item.covers)
        self.assertEqual(len(covers), 1)
        self.assertEqual((self.media / covers[0]).read_bytes(), b'uploaded-image')
        origins = self.client.get(f'/api/items/{item.id}/origins').json()
        self.assertEqual(origins[0]['snapshots'][0]['parsed_record']['coverfront'], str(server_cover))
        repeated = self.upload(xml, ['selected/same-name.png'], [b'replacement-must-not-copy'], preview=False)
        self.assertEqual((repeated.json()['imported_count'], repeated.json()['skipped_count']), (0, 1))
        self.assertEqual(len(self.items.get_all()), 1)
        self.assertEqual(json.loads(self.items.get_all()[0].covers), covers)
        self.assertEqual((self.media / covers[0]).read_bytes(), b'uploaded-image')
        self.assertEqual(self.client.get(f'/api/items/{item.id}/origins').json(), origins)
        self.assertEqual(server_cover.read_bytes(), b'legacy-server-image')

    def test_suffix_resolves_folders_but_ambiguous_basename_warns_without_guessing(self):
        paths = ['export/one/cover.png', 'export/two/cover.png']
        images = [b'one', b'two']
        xml = book_xml({'index': 1, 'title': 'Folder match', 'cover': r'C:\old\one\cover.png'},
                       {'index': 2, 'title': 'Ambiguous', 'cover': r'C:\old\cover.png'})
        before = self.snapshot()
        preview = self.upload(xml, paths, images)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()['cover_selection']['ambiguous_count'], 1)
        self.assertEqual(preview.json()['cover_selection']['matched_count'], 1)
        self.assertTrue(any('Ambiguous' in warning for warning in preview.json()['warnings']))
        self.assertEqual(self.snapshot(), before)
        result = self.upload(xml, paths, images, preview=False).json()
        self.assertEqual((result['imported_count'], result['partial_count']), (2, 1))
        items = {item.title: item for item in self.items.get_all()}
        self.assertIsNone(items['Ambiguous'].covers)
        cover = json.loads(items['Folder match'].covers)[0]
        self.assertEqual((self.media / cover).read_bytes(), b'one')

    def test_explicit_empty_selection_never_reads_xml_filesystem_path_and_legacy_still_works(self):
        server_cover = self.work / 'legacy.png'
        server_cover.write_bytes(b'legacy-cover')
        with patch('domain.clz_import_service.os.path.exists', side_effect=AssertionError('exported path read')):
            result = self.upload(book_xml({'cover': str(server_cover)}), preview=False).json()
        self.assertEqual((result['imported_count'], result['partial_count']), (1, 1))
        self.assertIsNone(self.items.get_all()[0].covers)
        self.assertTrue(any('No selected image matches' in warning for warning in result['warnings']))
        legacy = self.upload(book_xml({'index': 2, 'title': 'Legacy path', 'cover': str(server_cover)}),
                             paths=None, preview=False)
        self.assertEqual(legacy.status_code, 200, legacy.text)
        item = next(item for item in self.items.get_all() if item.title == 'Legacy path')
        self.assertEqual((self.media / json.loads(item.covers)[0]).read_bytes(), b'legacy-cover')

    def test_mapping_rejects_traversal_absolute_duplicates_and_invalid_attachment_contract(self):
        cases = [(['../cover.png'], [b'x']), (['folder/../cover.png'], [b'x']),
                 (['C:\\private\\cover.png'], [b'x']), (['/cover.png'], [b'x']),
                 (['folder//cover.png'], [b'x']), (['cover.txt'], [b'x']),
                 (['cover.png', 'COVER.PNG'], [b'x', b'y']),
                 (['cover.png'], []), (None, [b'x']), (['cover.png'], [b''])]
        before = self.snapshot()
        for paths, images in cases:
            for preview in (True, False):
                with self.subTest(paths=paths, preview=preview):
                    response = self.upload(book_xml(), paths, images, preview=preview)
                    self.assertEqual(response.status_code, 400, response.text)
                    self.assertEqual(self.snapshot(), before)

    def test_count_individual_and_total_byte_limits_reject_before_catalog_writes(self):
        before = self.snapshot()
        for preview in (True, False):
            with patch.object(self.module, 'CLZ_COVER_MAX_FILES', 1):
                response = self.upload(book_xml(), ['one.png', 'two.png'], [b'x', b'y'], preview=preview)
                self.assertEqual(response.status_code, 413, response.text)
            with patch.object(self.module, 'CLZ_COVER_MAX_BYTES', 3):
                response = self.upload(book_xml(), ['one.png'], [b'1234'], preview=preview)
                self.assertEqual(response.status_code, 413, response.text)
            with patch.object(self.module, 'CLZ_COVERS_MAX_BYTES', 3):
                response = self.upload(book_xml(), ['one.png', 'two.png'], [b'12', b'34'], preview=preview)
                self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(self.snapshot(), before)

    def test_staged_files_are_cleaned_on_parser_failure_copy_failure_and_success(self):
        temporary_directories = []
        original_temporary = tempfile.TemporaryDirectory

        def capture_temporary(*args, **kwargs):
            directory = original_temporary(*args, **kwargs)
            temporary_directories.append(directory.name)
            return directory

        xml = book_xml({'cover': r'C:\old\cover.png'})
        with patch.object(self.module.tempfile, 'TemporaryDirectory', side_effect=capture_temporary):
            failed = self.upload(b'<bad', ['cover.png'], [b'image'], preview=False)
            self.assertEqual(failed.status_code, 400, failed.text)
            with patch('domain.clz_import_service.shutil.copy2', side_effect=OSError('fixture copy failed')):
                partial = self.upload(xml, ['cover.png'], [b'image'], preview=False)
            self.assertEqual(partial.json()['partial_count'], 1)
            good_xml = book_xml({'index': 2, 'title': 'Copied', 'cover': r'C:\old\cover.png'})
            self.assertEqual(self.upload(good_xml, ['cover.png'], [b'image'], preview=False).json()['imported_count'], 1)
        self.assertEqual(len(temporary_directories), 3)
        self.assertTrue(all(not Path(directory).exists() for directory in temporary_directories))


if __name__ == '__main__':
    unittest.main()
