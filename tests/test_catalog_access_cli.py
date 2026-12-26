"""Credential lifecycle checks using generated keys and disposable catalogs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('catalog_access_cli', ROOT / 'scripts/catalog_access.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class CatalogAccessCliTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / '.build' / 'agent-cli-tests'
        scratch.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=scratch)
        self.root = Path(self.temporary.name)
        self.database = self.root / 'library.db'
        self.registry = self.root / 'private' / 'registry.json'
        self.output = self.root / 'private' / 'connection.json'
        self.catalog_id = str(uuid4())
        with closing(sqlite3.connect(self.database)) as db:
            db.execute('CREATE TABLE tracking_meta(catalog_id TEXT PRIMARY KEY, schema_version INTEGER)')
            db.execute('INSERT INTO tracking_meta VALUES (?,2)', (self.catalog_id,))
            db.commit()
        self.database_hash = hashlib.sha256(self.database.read_bytes()).hexdigest()

    def tearDown(self):
        self.assertTrue(self.root.resolve().is_relative_to((ROOT / '.build').resolve()))
        self.temporary.cleanup()

    def issue_args(self, identity='reader', output=None):
        return ['issue', '--registry', str(self.registry), '--database', str(self.database),
                '--output', str(output or self.output), '--url', 'https://catalog.example',
                '--id', identity, '--expires', '2036-12-25T00:00:00Z']

    def test_issue_keeps_token_only_in_private_client_file_and_database_unchanged(self):
        summary = cli.run(self.issue_args())
        connection = json.loads(self.output.read_text())
        registry = json.loads(self.registry.read_text())
        self.assertEqual(summary['catalog_id'], self.catalog_id)
        self.assertEqual(summary['scopes'], ['catalog:read'])
        self.assertEqual(summary['media_types'], ['game'])
        self.assertNotIn(connection['token'], json.dumps(summary))
        self.assertNotIn(connection['token'], self.registry.read_text())
        self.assertEqual(registry['credentials'][0]['token_sha256'], hashlib.sha256(connection['token'].encode()).hexdigest())
        self.assertEqual(hashlib.sha256(self.database.read_bytes()).hexdigest(), self.database_hash)
        if os.name != 'nt':
            self.assertEqual(self.registry.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)

    def test_init_and_granular_permissions_share_the_owner_registry_format(self):
        cli.run(['init', '--registry', str(self.registry)])
        with self.assertRaises(FileExistsError):
            cli.run(['init', '--registry', str(self.registry)])
        summary = cli.run(self.issue_args() + ['--permission', 'game:create'])
        self.assertEqual(summary['permissions'], {'game': ['create']})
        self.assertEqual(summary['scopes'], ['items:write'])
        payload = json.loads(self.registry.read_text())
        self.assertEqual(payload['schema_version'], 2)
        before = payload['credentials'][0]['token_sha256']
        updated = cli.run(['set-scope', '--registry', str(self.registry), '--id', 'reader',
                          '--permission', 'book:read', '--permission', 'game:update'])
        self.assertEqual(updated['permissions'], {'book': ['read'], 'game': ['update']})
        self.assertEqual(json.loads(self.registry.read_text())['credentials'][0]['token_sha256'], before)

    def test_scope_and_revocation_preserve_key_and_other_credentials(self):
        cli.run(self.issue_args())
        second = self.root / 'private' / 'second.json'
        cli.run(self.issue_args('second', second))
        before = json.loads(self.registry.read_text())
        changed = cli.run(['set-scope', '--registry', str(self.registry), '--id', 'reader', '--scope', 'write'])
        self.assertEqual(changed['scopes'], ['catalog:read', 'items:write'])
        current = json.loads(self.registry.read_text())
        self.assertEqual(before['credentials'][0]['token_sha256'], current['credentials'][0]['token_sha256'])
        self.assertEqual(before['credentials'][1], current['credentials'][1])
        cli.run(['revoke', '--registry', str(self.registry), '--id', 'reader'])
        with self.assertRaises(ValueError):
            cli.run(['set-scope', '--registry', str(self.registry), '--id', 'reader', '--scope', 'write'])
        inspection = cli.run(['inspect', '--registry', str(self.registry)])
        self.assertNotIn('token_sha256', json.dumps(inspection))
        self.assertFalse(inspection['credentials'][0]['enabled'])

    def test_existing_client_output_or_identity_cannot_be_overwritten(self):
        cli.run(self.issue_args())
        before_registry = self.registry.read_bytes()
        before_client = self.output.read_bytes()
        with self.assertRaises(FileExistsError):
            cli.run(self.issue_args('second'))
        with self.assertRaises(ValueError):
            cli.run(self.issue_args('reader', self.root / 'private' / 'new.json'))
        self.assertEqual(self.registry.read_bytes(), before_registry)
        self.assertEqual(self.output.read_bytes(), before_client)

    def test_invalid_or_public_destination_never_publishes_credentials(self):
        with patch.object(cli, 'ROOT', self.root):
            with self.assertRaises(ValueError):
                cli.run(self.issue_args(output=self.root / 'static' / 'connection.json'))
        for value in ('http://remote.example', 'https://user:password@catalog.example',
                      'https://catalog.example/?token=value'):
            arguments = self.issue_args()
            arguments[arguments.index('--url') + 1] = value
            with self.assertRaises(ValueError):
                cli.run(arguments)
        self.assertFalse(self.registry.exists())
        self.assertFalse(self.output.exists())

    def test_missing_database_and_invalid_registry_are_not_created_or_replaced(self):
        arguments = self.issue_args()
        missing = self.root / 'missing.db'
        arguments[arguments.index('--database') + 1] = str(missing)
        with self.assertRaises(ValueError):
            cli.run(arguments)
        self.assertFalse(missing.exists())
        self.registry.parent.mkdir(exist_ok=True)
        self.registry.write_text('{"wrong":true}')
        before = self.registry.read_bytes()
        with self.assertRaises(ValueError):
            cli.run(self.issue_args())
        self.assertEqual(self.registry.read_bytes(), before)

    def test_equivalent_registry_output_paths_are_rejected_before_publication(self):
        alias = self.registry.parent / 'nested' / '..' / self.registry.name
        with self.assertRaises(ValueError):
            cli.run(self.issue_args(output=alias))
        self.assertFalse(self.registry.exists())

    def test_configured_and_relative_media_directories_cannot_receive_client_files(self):
        (self.root / 'library-config.json').write_text('{"media_dir":"custom-media"}')
        with patch.object(cli, 'ROOT', self.root), patch.dict(os.environ, {}, clear=False):
            old_media = os.environ.pop('MEDIA_CATALOG_MEDIA_DIR', None)
            try:
                with self.assertRaises(ValueError):
                    cli.run(self.issue_args(output=self.root / 'custom-media' / 'client.json'))
                with patch.dict(os.environ, {'MEDIA_CATALOG_MEDIA_DIR': 'relative-media'}):
                    with self.assertRaises(ValueError):
                        cli.run(self.issue_args(output=self.root / 'relative-media' / 'client.json'))
            finally:
                if old_media is not None:
                    os.environ['MEDIA_CATALOG_MEDIA_DIR'] = old_media
        self.assertFalse(self.registry.exists())

    def test_duplicate_registry_json_keys_cannot_be_normalized_by_a_mutation(self):
        cli.run(self.issue_args())
        payload = self.registry.read_text()
        ambiguous = payload.replace('"enabled": true', '"enabled": false, "enabled": true')
        self.assertNotEqual(payload, ambiguous)
        self.registry.write_text(ambiguous)
        with self.assertRaises(ValueError):
            cli.run(['set-scope', '--registry', str(self.registry), '--id', 'reader', '--scope', 'write'])
        self.assertEqual(self.registry.read_text(), ambiguous)

    def test_new_expired_credential_is_never_published(self):
        arguments = self.issue_args()
        arguments[arguments.index('--expires') + 1] = '2000-01-01T00:00:00Z'
        with self.assertRaises(ValueError):
            cli.run(arguments)
        self.assertFalse(self.registry.exists())
        self.assertFalse(self.output.exists())

    def test_failed_publication_preserves_registry_and_retains_inactive_private_client(self):
        cli.run(self.issue_args())
        before = self.registry.read_bytes()
        second = self.root / 'private' / 'second.json'
        with patch.object(cli, 'publish_registry', side_effect=OSError('Synthetic publication failure')):
            with self.assertRaises(OSError):
                cli.run(self.issue_args('second', second))
        self.assertEqual(self.registry.read_bytes(), before)
        self.assertTrue(second.is_file())
        self.assertNotIn(hashlib.sha256(json.loads(second.read_text())['token'].encode()).hexdigest(), self.registry.read_text())

    def test_concurrent_operator_cannot_replace_an_inflight_registry_change(self):
        entered, release = threading.Event(), threading.Event()
        original = cli.publish_registry

        def delayed(*args):
            entered.set()
            if not release.wait(10):
                raise TimeoutError('Synthetic synchronization timeout')
            return original(*args)

        with ThreadPoolExecutor(max_workers=1) as pool, patch.object(cli, 'publish_registry', delayed):
            first = pool.submit(cli.run, self.issue_args())
            self.assertTrue(entered.wait(10))
            try:
                with self.assertRaises(FileExistsError):
                    cli.run(self.issue_args('second', self.root / 'private' / 'second.json'))
            finally:
                release.set()
            first.result(timeout=10)
        self.assertEqual(len(json.loads(self.registry.read_text())['credentials']), 1)
        self.assertFalse((self.root / 'private' / 'second.json').exists())


if __name__ == '__main__':
    unittest.main()
