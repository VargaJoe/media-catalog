"""Real authenticated multipart API checks, exclusively disposable catalogues/media."""
import base64
import json
from pathlib import Path
import uuid
import tempfile
import unittest
from unittest.mock import patch

from api import clz_uploads
from domain.clz_import_service import CLZImportService
import test_clz_import as legacy
from test_clz_import import book_xml


PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')


class CLZStagedUploadTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        legacy.CLZImportTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        legacy.CLZImportTests.tearDownClass.__func__(cls)

    setUp = legacy.CLZImportTests.setUp
    snapshot = legacy.CLZImportTests.snapshot

    @property
    def store(self):
        return self.module.app.state.clz_cover_uploads

    def batch(self, paths=(), contents=(), upload_id=None):
        files = [('covers', (f'image-{index}.png', content, 'image/png'))
                 for index, content in enumerate(contents)]
        data = {'cover_paths': json.dumps(paths)}
        if upload_id is not None:
            data['upload_id'] = upload_id
        return self.client.post('/api/import-clz/assets', data=data, files=files)

    def process(self, upload_id, xml=None, *, preview=True, **extra):
        return self.client.post('/api/import-clz/preview' if preview else '/api/import-clz',
                                files={'file': ('export.xml', xml or book_xml({'cover': 'cover.png'}), 'application/xml')},
                                data={'cover_upload_id': upload_id, **extra})

    def test_more_than_500_images_and_100_mib_use_bounded_batches_without_catalog_writes(self):
        before = self.snapshot()
        upload_id = None
        image = PNG + bytes(192 * 1024 - len(PNG))
        # 544 images / 102 MiB crosses both historical whole-selection ceilings.
        for batch in range(17):
            paths = [f'export/covers/{batch * 32 + index}.png' for index in range(32)]
            response = self.batch(paths, [image] * 32, upload_id)
            self.assertEqual(response.status_code, 200, response.text)
            upload_id = response.json()['upload_id']
            self.assertEqual(response.json()['received_files'], (batch + 1) * 32)
            self.assertEqual(response.json()['received_bytes'], (batch + 1) * 32 * len(image))
        session = self.store.sessions[upload_id]
        directory = Path(session.temporary.name)
        self.assertEqual(len(session.files), 544)
        self.assertTrue(all(isinstance(path, Path) and path.is_file() for path in session.files.values()))
        self.assertEqual(self.snapshot(), before)
        xml = book_xml({'cover': r'C:\old\covers\543.png'})
        with patch.object(CLZImportService, '_import_cover_images', side_effect=AssertionError('preview copied a cover')):
            preview = self.process(upload_id, xml)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()['cover_selection']['selected_count'], 544)
        self.assertEqual(preview.json()['cover_selection']['matched_count'], 1)
        self.assertEqual(self.snapshot(), before)
        imported = self.process(upload_id, xml, preview=False)
        self.assertEqual(imported.status_code, 200, imported.text)
        self.assertEqual(imported.json()['imported_count'], 1)
        item = self.items.get_all()[0]
        cover = json.loads(item.covers)[0]
        self.assertEqual((self.media / cover).read_bytes(), image)
        # The shared media route is authenticated too; read back the imported bytes.
        response = self.client.get(f'/media/{cover}')
        # Main's static mount is bound at module startup; point it at this disposable fixture.
        if response.status_code == 404:
            media_mount = next(route for route in self.module.app.routes if getattr(route, 'path', None) == '/media')
            with patch.object(media_mount.app, 'directory', str(self.media)), \
                 patch.object(media_mount.app, 'all_directories', [str(self.media)]):
                response = self.client.get(f'/media/{cover}')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.content, image)
        self.assertFalse(directory.exists())
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))
        self.assertEqual(self.process(upload_id).status_code, 404)
        self.assertEqual(self.process(upload_id, xml, preview=False).status_code, 404)
        self.assertEqual(len(self.items.get_all()), 1)

    def test_duplicate_traversal_and_invalid_mapping_leave_previous_batches_intact(self):
        response = self.batch(['export/Cover.png'], [PNG])
        self.assertEqual(response.status_code, 200, response.text)
        upload_id = response.json()['upload_id']
        session = self.store.sessions[upload_id]
        before = self.snapshot()
        cases = [(['EXPORT/cover.PNG'], [PNG]), (['../private.png'], [PNG]),
                 (['a/../private.png'], [PNG]), (['C:\\private.png'], [PNG]),
                 (['/private.png'], [PNG]), (['a//cover.png'], [PNG]),
                 (['cover.txt'], [PNG]), (['cover.png', 'COVER.PNG'], [PNG, PNG]),
                 (['empty.png'], [b'']), (['cover.png'], [])]
        for paths, contents in cases:
            with self.subTest(paths=paths):
                response = self.batch(paths, contents, upload_id)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(list(session.files), ['export/Cover.png'])
                self.assertEqual(self.store.total_bytes, len(PNG))
                self.assertEqual(len(list(Path(session.temporary.name).iterdir())), 1)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.process(upload_id, cover_paths='[]').status_code, 400)
        self.assertEqual(self.client.delete(f'/api/import-clz/assets/{upload_id}').status_code, 200)
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))

    def test_foreign_login_catalog_expiry_and_unknown_ids_cannot_open_staged_paths(self):
        upload_id = self.batch(['cover.png'], [PNG]).json()['upload_id']
        session = self.store.sessions[upload_id]
        directory = Path(session.temporary.name)
        headers = dict(self.client.headers)
        login = self.client.post('/api/auth/login', json={'password': 'clz-fixture-password', 'client': 'native'})
        self.client.headers['Authorization'] = 'Bearer ' + login.json()['token']
        for response in (self.process(upload_id), self.batch(['new.png'], [PNG], upload_id),
                         self.client.delete(f'/api/import-clz/assets/{upload_id}')):
            self.assertEqual(response.status_code, 404, response.text)
        self.client.headers.update(headers)
        with patch.object(self.module, 'MEDIA_DIR', self.work / 'other-catalog'):
            self.assertEqual(self.process(upload_id).status_code, 404)
        for bad_id in ('../private', 'invalid', str(uuid.uuid1())):
            self.assertEqual(self.process(bad_id).status_code, 400)
        self.assertEqual(self.process(str(uuid.uuid4())).status_code, 404)
        # At this timestamp, subtracting last_used from the deadline rounds down.
        session.last_used = 7100.012
        with patch.object(self.store, 'clock', return_value=session.last_used + clz_uploads.SESSION_IDLE_SECONDS):
            self.assertEqual(self.process(upload_id).status_code, 404)
        self.assertFalse(directory.exists())
        self.assertEqual(self.store.total_bytes, 0)

    def test_busy_selection_survives_expiry_and_rejects_delete_append_and_second_use(self):
        upload_id = self.batch(['cover.png'], [PNG]).json()['upload_id']
        session = self.store.sessions[upload_id]
        with self.store.use(upload_id, session.owner):
            with patch.object(self.store, 'clock', return_value=session.last_used + clz_uploads.SESSION_IDLE_SECONDS + 1):
                self.store.expire()
                self.assertIn(upload_id, self.store.sessions)
                self.assertEqual(self.client.delete(f'/api/import-clz/assets/{upload_id}').status_code, 409)
                self.assertEqual(self.batch(['new.png'], [PNG], upload_id).status_code, 409)
                self.assertEqual(self.process(upload_id).status_code, 409)
        self.assertEqual(self.process(upload_id).status_code, 200)

    def test_batch_disk_and_image_budgets_rollback_only_the_failed_batch(self):
        before = self.snapshot()
        upload_id = self.batch(['cover.png'], [b'old']).json()['upload_id']
        session = self.store.sessions[upload_id]
        cases = [('STAGED_MAX_BYTES', 6), ('BATCH_MAX_BYTES', 3), ('IMAGE_MAX_BYTES', 3)]
        for setting, value in cases:
            with self.subTest(setting=setting), patch.object(clz_uploads, setting, value):
                response = self.batch(['new.png'], [b'1234'], upload_id)
                self.assertEqual(response.status_code, 413, response.text)
            self.assertEqual(self.store.total_bytes, 3)
            self.assertEqual(list(session.files), ['cover.png'])
            self.assertEqual(len(list(Path(session.temporary.name).iterdir())), 1)
        with patch.object(clz_uploads, 'PATHS_MAX_BYTES', self.store.path_bytes):
            response = self.batch(['new.png'], [PNG], upload_id)
            self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(self.batch([f'{i}.png' for i in range(33)], [PNG] * 33, upload_id).status_code, 413)
        self.assertEqual(self.snapshot(), before)

    def test_streamed_body_budget_closes_parser_spools_and_fresh_failed_session_is_cleaned(self):
        before = self.snapshot()
        with patch.object(clz_uploads, 'BATCH_MAX_BYTES', 8):
            # Includes no Content-Length: the stream, rather than its declared length, is bounded.
            boundary = 'synthetic-clz-boundary'
            prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="covers"; filename="cover.png"\r\n'
                      'Content-Type: image/png\r\n\r\n').encode()
            def body():
                yield prefix
                for _ in range(40):
                    yield bytes(4096)
                yield f'\r\n--{boundary}--\r\n'.encode()
            response = self.client.post('/api/import-clz/assets', content=body(),
                                        headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})
            self.assertEqual(response.status_code, 413, response.text)
        with patch.object(clz_uploads, 'IMAGE_MAX_BYTES', 3):
            response = self.batch(['new.png'], [b'1234'])
            self.assertEqual(response.status_code, 413, response.text)
        self.assertFalse(self.store.sessions)
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))
        self.assertEqual(self.snapshot(), before)

    def test_partial_or_uncertain_import_consumes_selection_and_never_allows_replay(self):
        upload_id = self.batch(['cover.png'], [PNG]).json()['upload_id']
        directory = Path(self.store.sessions[upload_id].temporary.name)
        with patch.object(CLZImportService, 'import_items_with_result', side_effect=RuntimeError('uncertain import fixture')):
            response = self.process(upload_id, preview=False)
        self.assertEqual(response.status_code, 500, response.text)
        self.assertFalse(directory.exists())
        self.assertEqual(self.process(upload_id, preview=False).status_code, 404)

    def test_temporary_windows_cleanup_failure_keeps_import_result_and_disk_accounting_until_retry(self):
        upload_id = self.batch(['cover.png'], [PNG]).json()['upload_id']
        session = self.store.sessions[upload_id]
        directory = Path(session.temporary.name)
        with patch.object(session.temporary, 'cleanup', side_effect=PermissionError('temporary fixture lock')), \
             self.assertLogs('api.clz_uploads', level='WARNING'):
            response = self.process(upload_id, preview=False)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['imported_count'], 1)
        self.assertTrue(session.consumed)
        self.assertEqual(self.store.total_bytes, len(PNG))
        self.store.expire()
        self.assertFalse(directory.exists())
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))
        self.assertEqual(self.process(upload_id, preview=False).status_code, 404)

    def test_failed_batch_cleanup_retains_locked_bytes_without_masking_http_error_or_leaking_quota(self):
        before = self.snapshot()
        upload_id = self.batch(['old.png'], [b'old']).json()['upload_id']
        session = self.store.sessions[upload_id]
        directory = Path(session.temporary.name)
        old_file = session.files['old.png']
        original_unlink = Path.unlink
        locked = []

        def locked_first_pending(path, *args, **kwargs):
            if path.parent == directory and path != old_file and not locked:
                locked.append(path)
                raise PermissionError('synthetic Windows pending-file lock')
            return original_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', autospec=True, side_effect=locked_first_pending), \
             self.assertLogs('api.clz_uploads', level='WARNING'):
            response = self.batch(['one.png', 'two.png', 'empty.png'], [b'12', b'34', b''], upload_id)
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn('cannot be empty', response.json()['detail'])
        self.assertEqual((session.received_bytes, session.orphan_bytes, self.store.total_bytes), (3, 2, 5))
        self.assertEqual(list(session.files), ['old.png'])
        self.assertEqual(set(directory.iterdir()), {old_file, locked[0]})
        self.assertEqual(self.batch(['retry.png'], [b'retry'], upload_id).status_code, 200)
        self.assertEqual(self.store.total_bytes, 10)
        self.assertEqual(self.client.delete(f'/api/import-clz/assets/{upload_id}').status_code, 200)
        self.assertFalse(directory.exists())
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))
        self.assertEqual(self.snapshot(), before)

    def test_fresh_failed_batch_keeps_locked_files_charged_until_expiry_cleanup_can_retry(self):
        original_unlink = Path.unlink
        locked = []

        def locked_first_pending(path, *args, **kwargs):
            if path.suffix == '.png' and path.parent.name.startswith('media-catalog-clz-assets-') and not locked:
                locked.append(path)
                raise PermissionError('synthetic Windows pending-file lock')
            return original_unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', autospec=True, side_effect=locked_first_pending), \
             patch.object(tempfile.TemporaryDirectory, 'cleanup', side_effect=PermissionError('synthetic locked directory')), \
             self.assertLogs('api.clz_uploads', level='WARNING'):
            response = self.batch(['one.png', 'two.png', 'empty.png'], [b'12', b'34', b''])
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn('cannot be empty', response.json()['detail'])
        self.assertEqual(len(self.store.sessions), 1)
        upload_id, session = next(iter(self.store.sessions.items()))
        self.assertTrue(session.consumed)
        self.assertEqual((session.received_bytes, session.orphan_bytes, self.store.total_bytes), (0, 2, 2))
        self.assertEqual(list(session.files), [])
        self.assertTrue(locked[0].is_file())
        self.store.expire()
        self.assertFalse(locked[0].parent.exists())
        self.assertEqual((self.store.total_bytes, self.store.path_bytes), (0, 0))
        self.assertNotIn(upload_id, self.store.sessions)


if __name__ == '__main__':
    unittest.main()
