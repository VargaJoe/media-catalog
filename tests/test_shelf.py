"""Disposable owner API checks for shelf projection, manual lists and saved rules."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.agent_auth import AgentAuth
from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.shelf import create_shelf_router
from domain.models import MEDIA_TYPES, MediaItemCreate
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository


class ShelfTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix='shelf-test-')
        self.addCleanup(directory.cleanup)
        path = str(Path(directory.name) / 'fixture.db')
        self.items = SQLiteItemRepository(path)
        self.addCleanup(self.items.engine.dispose)
        self.tracking = SQLiteTrackingRepository(path)
        self.catalog = self.tracking.catalog_id
        self.client = self.make_client(OwnerAuth(), AgentAuth())

    def make_client(self, owner, agents):
        app = FastAPI()
        install_owner_auth(app, owner, agent_auth=agents)
        app.include_router(create_shelf_router(lambda: self.items))
        app.state.shelf_tools = 1
        client = TestClient(app, base_url='https://fixture.test')
        self.addCleanup(client.close)
        return client

    def add(self, media_type='book'):
        return self.items.create(MediaItemCreate(title=f'Fixture {media_type}', media_type=media_type))

    def command(self, operation, **payload):
        return self.tracking.command(str(uuid4()), self.catalog, operation, payload)['result']

    def snapshot(self):
        response = self.client.get('/api/shelf')
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_owner_only_and_native_access(self):
        agents = AgentAuth()
        owner = OwnerAuth(hash_password('fixture password'))
        client = self.make_client(owner, agents)
        self.assertEqual(client.get('/api/server-info').json()['shelf_tools'], 1)
        self.assertEqual(client.get('/api/shelf').status_code, 401)
        with patch.object(agents, 'authenticate') as authenticate:
            authenticate.return_value.all_read = True
            authenticate.return_value.types_for.return_value = MEDIA_TYPES
            for method, suffix in [('GET', ''), ('PUT', '/items/1/privacy'), ('PUT', '/items/1/lists'),
                                   ('POST', '/groups'), ('PUT', '/groups/example'), ('DELETE', '/groups/example')]:
                self.assertEqual(client.request(method, '/api/shelf' + suffix).status_code, 403)
        token = owner.login('fixture password', 'native')
        response = client.get('/api/shelf', headers={'Authorization': 'Bearer ' + token})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(response.json(), self.snapshot())

    def test_projection_is_bounded_and_matches_inventory(self):
        fixtures = {'book': ('is_audiobook', False), 'comic': ('barcode', '001298'),
                    'movie': ('runtime', 96), 'game': ('developer', 'Studio'),
                    'music': ('track_count', 11), 'board_game': ('max_players', 4)}
        expected = []
        for media_type, (key, value) in fixtures.items():
            item = self.add(media_type)
            self.items.set_item_metadata(item.id, {key: value, 'tracks_json': '[]', 'extra': 'omitted'})
            expected.append((item.id, item.item_instance, {key: 'false' if value is False else str(value)}))
        snapshot = self.snapshot()
        self.assertEqual(snapshot['catalog_id'], self.catalog)
        self.assertEqual([(i['id'], i['item_instance'], i['meta']) for i in snapshot['items']], expected)
        self.assertTrue(all(not i['private'] and not i['list_ids'] for i in snapshot['items']))
        # A shelf read must not run a legacy tracking migration for every new item.
        with self.tracking.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM tracking_legacy_pending').fetchone()[0], 6)

    def test_privacy_is_explicit_and_never_transfers_to_a_reused_id(self):
        item = self.add()
        url = f'/api/shelf/items/{item.id}/privacy'
        body = dict(catalog_id=self.catalog, item_instance=item.item_instance, private=True)
        self.assertEqual(self.client.put(url, json=dict(body, catalog_id=str(uuid4()))).status_code, 409)
        self.assertEqual(self.client.put(url, json=dict(body, private='true')).status_code, 422)
        for value in (True, True, False, True):
            self.assertEqual(self.client.put(url, json=dict(body, private=value)).json(), {'private': value})
            self.assertIs(self.snapshot()['items'][0]['private'], value)
        self.items.delete(item.id)
        replacement = self.add()
        self.assertEqual(replacement.id, item.id)
        self.assertNotEqual(replacement.item_instance, item.item_instance)
        self.assertEqual(self.client.put(url, json=body).status_code, 409)
        self.assertFalse(self.snapshot()['items'][0]['private'])

    def test_shared_target_memberships_keep_components_order_and_notes(self):
        first, second, third = self.add(), self.add(), self.add()
        target, other, tail = [row['target_id'] for row in self.snapshot()['items']]
        self.command('link_targets', id=target, expected_revision=1, other_id=other, other_expected_revision=1)
        chapter = self.command('create_component', target_id=target, kind='chapter', title='One')
        manual = self.command('create_list', name='Queue')
        self.command('set_list_members', id=manual['id'], expected_revision=1, members=[
            dict(target_id=target, note='Direct'),
            dict(target_id=target, component_id=chapter['id'], note='Chapter'),
            dict(target_id=tail, note='Tail')])
        url = f'/api/shelf/items/{second.id}/lists'
        body = dict(catalog_id=self.catalog, item_instance=second.item_instance, target_id=target,
                    changes=[dict(id=manual['id'], revision=2, member=False)], new_name='  Later  ')
        self.assertEqual(self.client.put(url, json=dict(body, target_id=other)).status_code, 409)
        self.assertEqual(self.client.put(url, json=dict(body, item_instance=first.item_instance)).status_code, 409)
        new_list = self.client.put(url, json=body).json()['new_list']
        self.assertEqual(new_list['name'], 'Later')
        rows = self.snapshot()['items']
        self.assertEqual([row['id'] for row in rows], [first.id, second.id, third.id])
        for row in rows[:2]:
            self.assertCountEqual(row['list_ids'], [manual['id'], new_list['id']])
            self.assertEqual(row['direct_list_ids'], [new_list['id']])
        detail = self.tracking.collections('list', manual['id'])
        self.assertEqual([(m['position'], m['note'], m['component_id']) for m in detail['members']],
                         [(0, 'Chapter', chapter['id']), (1, 'Tail', None)])
        self.assertEqual(detail['revision'], 3)
        self.assertEqual(self.client.put(url, json=body).status_code, 409)
        self.assertEqual(len(self.snapshot()['lists']), 2)
        body['changes'] = [dict(id=manual['id'], revision=3, member=True)]
        del body['new_name']
        self.assertEqual(self.client.put(url, json=body).status_code, 200)
        detail = self.tracking.collections('list', manual['id'])
        self.assertEqual([m['note'] for m in detail['members']], ['Chapter', 'Tail', ''])
        self.assertEqual(detail['members'][-1]['target_id'], target)

    def test_only_active_manual_lists_are_eligible_and_edits_are_atomic(self):
        item = self.add()
        manual = self.command('create_list', name='Manual')
        goal = self.command('create_list', name='Goal', kind='goal')
        archive = self.command('create_list', name='Archived', archived=True)
        deleted = self.command('create_list', name='Deleted')
        self.command('delete_list', id=deleted['id'], expected_revision=1)
        initial = self.snapshot()
        self.assertEqual(initial['lists'], [dict(id=manual['id'], name='Manual', revision=1)])
        change = dict(id=manual['id'], revision=1, member=True)
        url = f'/api/shelf/items/{item.id}/lists'
        body = dict(catalog_id=self.catalog, item_instance=item.item_instance,
                    target_id=initial['items'][0]['target_id'], new_name='New')
        for unavailable in (goal, archive, deleted):
            changes = [change, dict(change, id=unavailable['id'])]
            self.assertEqual(self.client.put(url, json=dict(body, changes=changes)).status_code, 409)
            group = dict(catalog_id=self.catalog, name='Test', version=1, rules={'listId': unavailable['id']})
            self.assertEqual(self.client.post('/api/shelf/groups', json=group).status_code, 409)
        self.assertEqual(self.client.put(url, json=dict(body, changes=[change, change])).status_code, 422)
        self.assertEqual(self.snapshot(), initial)

    def test_saved_group_roundtrip_and_conflicts(self):
        manual = self.command('create_list', name='Manual')
        rules = dict(mediaType='movie', listId=manual['id'], genre=['Drama', ''], yearMin=2000,
                     yearMax=2000, ratingMin=0, is_tv_series=False, missing=['runtime'])
        body = dict(catalog_id=self.catalog, name='Queue', description='A filter', version=1, rules=rules)
        url = '/api/shelf/groups'
        group = self.client.post(url, json=body).json()
        self.assertEqual(group['rules'], rules)
        self.assertEqual(self.snapshot()['groups'], [group])
        url += '/' + group['id']
        edited = dict(body, revision=1, name='Edited', rules={'maxMinutes': 30, 'players': 2})
        self.assertEqual(self.client.put(url, json=dict(edited, catalog_id=str(uuid4()))).status_code, 409)
        updated = self.client.put(url, json=edited).json()
        self.assertEqual(updated, dict(group, revision=2, name='Edited', rules=edited['rules']))
        self.assertEqual(self.client.put(url, json=edited).status_code, 409)
        delete = dict(catalog_id=self.catalog, revision=1)
        self.assertEqual(self.client.request('DELETE', url, json=delete).status_code, 409)
        self.assertEqual(self.client.request('DELETE', url, json=dict(delete, revision=2)).json(), {'deleted': True})
        self.assertEqual(self.snapshot()['groups'], [])

    def test_unknown_versions_preserved_and_invalid_rules_rejected(self):
        url = '/api/shelf/groups'
        body = dict(catalog_id=self.catalog, name='Queue', version=1, rules={'query': 'example'})
        for invalid in ({}, {'query': '  '}, {'format': []}, {'ratingMax': 11}, {'players': 0},
                        {'is_expansion': 0}, {'issue_no': [1]}, {'tpb': None}, {'yearMin': True},
                        {'missing': ['private']}, {'gameKind': 'other'}, {'ownership': 'other'},
                        {'unknown': 'filter'}, {'pagesMin': 50, 'pagesMax': 20}):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.client.post(url, json=dict(body, rules=invalid)).status_code, 422)
        self.assertEqual(self.client.post(url, json=dict(body, version=2)).status_code, 422)
        group = self.client.post(url, json=body).json()
        url += '/' + group['id']
        with self.tracking.connection() as db:
            db.execute('UPDATE shelf_groups SET version=2, rules_json=?', ('{"future":true}',))
        self.assertEqual(self.client.put(url, json=dict(body, revision=1)).status_code, 409)
        delete = dict(catalog_id=self.catalog, revision=1)
        self.assertEqual(self.client.request('DELETE', url, json=delete).status_code, 409)
        self.assertEqual(self.snapshot()['groups'], [dict(group, version=2, rules={'future': True})])
