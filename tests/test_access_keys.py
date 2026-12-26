"""Owner API key settings and independent item permissions on disposable catalogs."""
import copy
import hashlib
import json
import os
import secrets
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.agent_auth import AgentAuth, ACTIONS, validate_registry
from api.auth import OwnerAuth, install_owner_auth
from api import credential_registry as registry
from domain.models import MEDIA_TYPES, MediaItemCreate
import test_agent_auth as fixtures
import test_catalog_access_cli as cli_fixtures


class AccessKeyTests(unittest.TestCase):
    setUpClass = classmethod(fixtures.AgentAuthTests.setUpClass.__func__)
    load_main = fixtures.AgentAuthTests.load_main
    save = fixtures.AgentAuthTests.save
    owner_headers = fixtures.AgentAuthTests.owner_headers

    def setUp(self):
        fixtures.AgentAuthTests.setUp(self)
        registry.publish_registry(self.registry_path, self.document)
        self.owner = self.owner_headers()

    def request_key(self, identifier='new-client', permissions=None, **extra):
        return self.client.post('/api/access/keys', headers=self.owner, json={
            'id': identifier, 'permissions': permissions or {'game': ['read']}, **extra})

    def scoped(self, permissions):
        response = self.request_key('scoped-' + secrets.token_hex(4), permissions)
        self.assertEqual(response.status_code, 200, response.text)
        return {'Authorization': 'Bearer ' + response.json()['token']}

    def test_owner_lifecycle_returns_secret_once_and_never_reactivates_or_reuses_id(self):
        info = self.client.get('/api/server-info').json()
        self.assertEqual(info['api_key_management'], 1)
        initial = self.client.get('/api/access/keys', headers=self.owner)
        self.assertEqual(initial.status_code, 200, initial.text)
        self.assertEqual({key: initial.json()[key] for key in ('configured', 'writable', 'capacity', 'media_types')},
                         {'configured': True, 'writable': True, 'capacity': 64, 'media_types': MEDIA_TYPES})
        created = self.request_key(permissions={'game': ['read', 'create']})
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.headers['cache-control'], 'no-store')
        token, key = created.json()['token'], created.json()['key']
        self.assertEqual(set(key), {'id', 'catalog_id', 'permissions', 'expires_at', 'enabled'})
        self.assertEqual(key['catalog_id'], self.catalog)
        self.assertEqual(datetime.fromisoformat(key['expires_at']).year, datetime.now(timezone.utc).year + 10)
        stored = self.registry_path.read_text()
        self.assertNotIn(token, stored)
        digest = hashlib.sha256(token.encode()).hexdigest()
        self.assertIn(digest, stored)
        listed = self.client.get('/api/access/keys', headers=self.owner)
        self.assertNotIn(token, listed.text)
        self.assertNotIn(digest, listed.text)
        self.assertNotIn('token_sha256', listed.text)
        updated = self.client.put('/api/access/keys/new-client', headers=self.owner,
                                  json={'permissions': {'book': ['update']}})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertNotIn('token', updated.json())
        self.assertEqual(updated.json()['key']['expires_at'], key['expires_at'])
        self.assertEqual(self.request_key().status_code, 409)
        revoked = self.client.delete('/api/access/keys/new-client', headers=self.owner)
        self.assertEqual(revoked.status_code, 200)
        self.assertFalse(revoked.json()['key']['enabled'])
        self.assertEqual(self.client.get('/api/auth/session', headers={'Authorization': 'Bearer ' + token}).status_code, 401)
        self.assertEqual(self.client.put('/api/access/keys/new-client', headers=self.owner,
                         json={'permissions': {'game': ['read']}}).status_code, 409)
        self.assertEqual(self.request_key().status_code, 409)
        self.assertFalse(self.client.delete('/api/access/keys/new-client', headers=self.owner).json()['key']['enabled'])

    def test_owner_only_and_web_csrf_protect_every_management_route(self):
        for headers in ({}, self.headers, self.scoped({'game': list(ACTIONS)})):
            for method, route, payload in (
                ('GET', '/api/access/keys', None),
                ('POST', '/api/access/keys', {'id': 'blocked', 'permissions': {'game': ['read']}}),
                ('PUT', '/api/access/keys/fixture-client', {'permissions': {'game': ['read']}}),
                ('DELETE', '/api/access/keys/fixture-client', None),
            ):
                response = self.client.request(method, route, headers=headers, json=payload)
                self.assertEqual(response.status_code, 403 if headers else 401, response.text)
        login = self.client.post('/api/auth/login', headers={'Origin': 'https://catalog.example.test'},
                                  json={'password': self.password, 'client': 'web'})
        self.assertEqual(login.status_code, 200)
        payload = {'id': 'web-key', 'permissions': {'game': ['read']}}
        for headers in ({}, {'Origin': 'https://attacker.example'}, {'Sec-Fetch-Site': 'cross-site'}):
            self.assertEqual(self.client.post('/api/access/keys', headers=headers, json=payload).status_code, 403)
        self.assertEqual(self.client.post('/api/access/keys', headers={'Sec-Fetch-Site': 'same-origin'}, json=payload).status_code, 200)

    def test_legacy_upgrade_preserves_tokens_binding_expiry_state_and_effective_access(self):
        original = copy.deepcopy(self.document['credentials'][0])
        second = dict(original, id='other-catalog', catalog_id=str(uuid4()), enabled=False,
                      expires_at='2000-01-01T00:00:00Z', token_sha256=hashlib.sha256(b'synthetic-other').hexdigest(),
                      scopes=['catalog:read', 'items:write'], media_types=['book', 'movie'])
        self.document['credentials'].append(second)
        registry.publish_registry(self.registry_path, self.document)
        self.assertEqual(self.request_key().status_code, 200)
        payload = json.loads(self.registry_path.read_text())
        self.assertEqual(payload['schema_version'], 2)
        for before in (original, second):
            after = next(entry for entry in payload['credentials'] if entry['id'] == before['id'])
            for field in ('token_sha256', 'catalog_id', 'expires_at', 'enabled'):
                self.assertEqual(after[field], before[field])
            self.assertEqual(set(after['permissions']), set(MEDIA_TYPES))
            for media_type in MEDIA_TYPES:
                self.assertEqual(after['permissions'][media_type], list(ACTIONS) if (
                    'items:write' in before['scopes'] and media_type in before['media_types']) else ['read'])
        self.assertEqual(self.client.get('/api/items', headers=self.headers).status_code, 200)
        self.assertEqual(self.client.get('/api/tracking/info', headers=self.headers).status_code, 200)
        snapshot = copy.deepcopy(payload['credentials'][1])
        self.client.put('/api/access/keys/new-client', headers=self.owner, json={'permissions': {'game': ['create']}})
        self.assertEqual(json.loads(self.registry_path.read_text())['credentials'][1], snapshot)

    def test_independent_actions_and_identity_without_read_permission(self):
        game = self.items.create(MediaItemCreate(title='Action fixture', media_type='game'))
        for action in ACTIONS:
            headers = self.scoped({'game': [action]})
            self.assertEqual(self.client.get('/api/auth/session', headers=headers).status_code, 200)
            reads = self.client.get(f'/api/items/{game.id}', headers=headers)
            self.assertEqual(reads.status_code, 200 if action == 'read' else 403)
            created = self.client.post('/api/items', headers=headers, json={'title': 'Created fixture', 'media_type': 'game'})
            self.assertEqual(created.status_code, 200 if action == 'create' else 403, created.text)
            updated = self.client.put(f'/api/items/{game.id}', headers=headers, json={'notes': 'Allowed only by update'})
            self.assertEqual(updated.status_code, 200 if action == 'update' else 403, updated.text)
            metadata = self.client.put(f'/api/items/{game.id}/metadata', headers=headers, json={'platform': 'PC'})
            self.assertEqual(metadata.status_code, 200 if action == 'update' else 403, metadata.text)
            disposable = self.items.create(MediaItemCreate(title='Delete fixture', media_type='game'))
            deleted = self.client.delete(f'/api/items/{disposable.id}', headers=headers)
            self.assertEqual(deleted.status_code, 200 if action == 'delete' else 403, deleted.text)
            self.assertEqual(self.client.post('/api/items', headers=headers, json={'title': 'Blocked book', 'media_type': 'book'}).status_code, 403)

    def test_owner_upgrade_retains_legacy_cli_selection_without_granting_hint_permissions(self):
        self.assertEqual(self.request_key().status_code, 200)
        summary = cli_fixtures.cli.run(['set-scope', '--registry', str(self.registry_path),
                                       '--id', 'fixture-client', '--scope', 'write'])
        self.assertEqual(summary['permissions']['game'], list(ACTIONS))
        self.assertTrue(all(summary['permissions'][media_type] == ['read']
                            for media_type in MEDIA_TYPES if media_type != 'game'))
        self.assertEqual(self.client.post('/api/items', headers=self.headers,
                         json={'title': 'Legacy book denied', 'media_type': 'book'}).status_code, 403)
        with self.assertRaises(ValueError):
            cli_fixtures.cli.run(['set-scope', '--registry', str(self.registry_path),
                                 '--id', 'new-client', '--scope', 'write'])
        payload = registry.read_registry(self.registry_path)
        record = next(entry for entry in payload['credentials'] if entry['id'] == 'fixture-client')
        record['permissions'] = {'game': ['create']}
        record['legacy_media_types'] = ['book']
        registry.publish_registry(self.registry_path, payload)
        self.assertEqual(self.client.post('/api/items', headers=self.headers,
                         json={'title': 'Actual grant', 'media_type': 'game'}).status_code, 200)
        self.assertEqual(self.client.post('/api/items', headers=self.headers,
                         json={'title': 'Hint never grants', 'media_type': 'book'}).status_code, 403)
        for hint in ([], ['unknown'], ['game', 'game'], None, True):
            malformed = copy.deepcopy(payload)
            malformed['credentials'][0]['legacy_media_types'] = hint
            with self.assertRaises(ValueError):
                validate_registry(malformed)

    def test_restricted_reads_filter_before_counts_pagination_and_deny_aggregate_leaks(self):
        books, games = [], []
        for index in range(3):
            books.append(self.items.create(MediaItemCreate(title=f'Hidden fixture {index}', media_type='book')))
            games.append(self.items.create(MediaItemCreate(title=f'Visible fixture {index}', media_type='game')))
        headers = self.scoped({'game': ['read']})
        for route in ('/api/items', '/api/items/search?query=fixture', '/api/items?media_type=all'):
            response = self.client.get(route, headers=headers)
            self.assertEqual([entry['id'] for entry in response.json()], [game.id for game in games])
        first = self.client.get('/api/catalog-page?limit=1', headers=headers).json()
        self.assertEqual(first['total'], 3)
        self.assertEqual(first['items'][0]['id'], games[0].id)
        second = self.client.get('/api/catalog-page?limit=1&after_id=' + str(first['next_after_id']), headers=headers).json()
        self.assertEqual(second['total'], 3)
        self.assertEqual(second['items'][0]['id'], games[1].id)
        offset = self.client.get('/api/catalog-page?limit=1&offset=2', headers=headers).json()
        self.assertEqual(offset['items'][0]['id'], games[2].id)
        self.assertIsNone(offset['next_offset'])
        hidden = self.client.get('/api/catalog-page?media_type=book', headers=headers).json()
        self.assertEqual(hidden['total'], 0)
        self.assertEqual(hidden['items'], [])
        for suffix in ('', '/metadata', '/origins', '/people'):
            self.assertEqual(self.client.get(f'/api/items/{books[0].id}' + suffix, headers=headers).status_code, 403)
            self.assertEqual(self.client.get(f'/api/items/{games[0].id}' + suffix, headers=headers).status_code, 200)
        for route in ('/api/people', '/api/people/1/items', '/api/people/search?query=fixture',
                      '/api/tracking/info', '/api/tracking/export', '/api/tracking/items/1', '/media/cover.txt'):
            for method in ('GET', 'HEAD'):
                self.assertEqual(self.client.request(method, route, headers=headers).status_code, 403, route)

    def test_conversion_requires_update_permission_on_old_and_new_type(self):
        game = self.items.create(MediaItemCreate(title='Conversion fixture', media_type='game'))
        headers = self.scoped({'game': ['update'], 'book': ['read', 'create', 'delete']})
        response = self.client.put(f'/api/items/{game.id}', headers=headers, json={'media_type': 'book'})
        self.assertEqual(response.status_code, 403)
        allowed = self.scoped({'game': ['update'], 'book': ['update']})
        self.assertEqual(self.client.put(f'/api/items/{game.id}', headers=allowed, json={'media_type': 'book'}).status_code, 200)

    def test_unconfigured_missing_unprotected_and_busy_registries_cannot_mutate(self):
        agents = self.app.state.agent_auth
        configured = agents.credentials_file
        agents.credentials_file = ''
        info = self.client.get('/api/access/keys', headers=self.owner).json()
        self.assertFalse(info['configured'])
        self.assertFalse(info['writable'])
        self.assertEqual(info['keys'], [])
        self.assertEqual(self.request_key().status_code, 409)
        agents.credentials_file = configured
        with registry.registry_lock(self.registry_path):
            before = self.registry_path.read_bytes()
            self.assertEqual(self.request_key().status_code, 409)
            self.assertEqual(self.registry_path.read_bytes(), before)
        with patch('api.access_keys.protected_writable', return_value=False):
            self.assertFalse(self.client.get('/api/access/keys', headers=self.owner).json()['writable'])
            self.assertEqual(self.request_key().status_code, 409)
        self.registry_path.write_text('{invalid')
        self.assertEqual(self.client.get('/api/access/keys', headers=self.owner).status_code, 503)
        self.assertEqual(self.request_key().status_code, 409)
        self.assertEqual(self.registry_path.read_text(), '{invalid')
        self.registry_path.unlink()
        self.assertEqual(self.client.get('/api/access/keys', headers=self.owner).status_code, 503)
        self.assertEqual(self.request_key().status_code, 409)

    def test_capacity_and_strict_v2_permissions_fail_closed(self):
        for permissions in ({}, {'game': []}, {'unknown': ['read']}, {'game': ['admin']},
                            {'game': ['read', 'read']}, {'game': [True]}):
            response = self.client.post('/api/access/keys', headers=self.owner,
                        json={'id': 'invalid', 'permissions': permissions})
            self.assertEqual(response.status_code, 422, response.text)
        base = registry.version_two(self.document)['credentials'][0]
        document = {'schema_version': 2, 'credentials': [dict(base, id='full-' + str(index),
                    token_sha256=hashlib.sha256(str(index).encode()).hexdigest()) for index in range(64)]}
        registry.publish_registry(self.registry_path, document)
        self.assertEqual(self.request_key().status_code, 409)
        self.assertEqual(len(json.loads(self.registry_path.read_text())['credentials']), 64)
        for permissions in ({}, {'book': []}, {'book': ['read', 'read']}, {'book': ['READ']}, {'invalid': ['read']}):
            malformed = copy.deepcopy(document)
            malformed['credentials'][0]['permissions'] = permissions
            with self.assertRaises(ValueError):
                validate_registry(malformed)

    def test_disabled_owner_auth_cannot_manage_local_keys(self):
        app = FastAPI()
        install_owner_auth(app, OwnerAuth(), agent_auth=AgentAuth())
        with TestClient(app) as client:
            self.assertEqual(client.get('/api/access/keys').status_code, 403)


class RegistryProtectionTests(unittest.TestCase):
    @unittest.skipUnless(os.name != 'nt' and getattr(os, 'geteuid', lambda: -1)() == 0,
                         'Requires a root-run POSIX process')
    def test_root_publication_preserves_operator_ownership_and_private_mode(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'registry.json'
            document = {'schema_version': 2, 'credentials': []}
            registry.write_private_new(path, document)
            os.chown(path, 1002, 1002)
            self.assertTrue(registry.protected_writable(path))
            registry.publish_registry(path, document)
            self.assertEqual((path.stat().st_uid, path.stat().st_gid), (1002, 1002))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(registry.read_registry(path), document)

    def test_root_can_manage_private_operator_registry_but_never_broad_modes(self):
        path = Mock(spec=Path)
        path.is_symlink.return_value = False
        path.is_file.return_value = True
        path.parents = ()
        path.stat.return_value = SimpleNamespace(st_uid=1002, st_mode=0o100600)
        with patch.object(registry, 'os', wraps=os) as operating_system:
            operating_system.name = 'posix'
            operating_system.geteuid = Mock(return_value=0)
            operating_system.access.return_value = True
            self.assertTrue(registry.protected_writable(path))
            operating_system.geteuid.return_value = 1001
            self.assertFalse(registry.protected_writable(path))
            operating_system.geteuid.return_value = 0
            path.stat.return_value = SimpleNamespace(st_uid=1002, st_mode=0o100644)
            self.assertFalse(registry.protected_writable(path))

    def test_default_expiry_is_ten_calendar_years_with_leap_day_clamping(self):
        for now, expected in ((datetime(2028, 2, 29, tzinfo=timezone.utc), '2038-02-28'),
                              (datetime(2026, 12, 26, tzinfo=timezone.utc), '2036-12-26')):
            with patch.object(registry, 'datetime') as clock:
                clock.now.return_value = now
                self.assertTrue(registry.default_expiry().startswith(expected))


if __name__ == '__main__':
    unittest.main()
