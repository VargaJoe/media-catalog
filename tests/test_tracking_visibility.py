"""Disposable owner-view fixtures for shelf filtering in personal tracking."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.tracking import create_tracking_router
from domain.models import MediaItemCreate
from infrastructure.shelf import ShelfRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository


class TrackingVisibilityTests(TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / 'temp' / 'tracking-tests'
        root.mkdir(parents=True, exist_ok=True)
        directory = TemporaryDirectory(dir=root)
        self.addCleanup(directory.cleanup)
        self.path = str(Path(directory.name) / 'fixture.db')
        self.items = SQLiteItemRepository(self.path)
        self.addCleanup(self.items.engine.dispose)
        self.shelf = ShelfRepository(self.path)
        app = FastAPI()
        app.include_router(create_tracking_router(lambda: self.items))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def item(self, title, private=False, series=None):
        item = self.items.create(MediaItemCreate(title=title, media_type='book', series=series))
        self.repo = SQLiteTrackingRepository(self.path)
        if private:
            row = next(i for i in self.shelf.snapshot()['items'] if i['id'] == item.id)
            self.shelf.set_privacy(item.id, self.repo.catalog_id, row['item_instance'], True)
        return self.repo.detail(item_id=item.id)['target']

    def command(self, operation, **payload):
        return self.repo.command(str(uuid4()), self.repo.catalog_id, operation, payload)['result']

    def read(self, path, visibility='normal', status=200, **params):
        if visibility:
            params['visibility'] = visibility
        response = self.client.get('/api/tracking/'+path, params=params)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def test_scoped_counts_and_pagination_preserve_full_history(self):
        first = self.item('Alpha')
        second = self.item('Bravo', private=True)
        third = self.item('Charlie')
        for target in (first, second, third):
            self.command('create_entry', target_id=target['id'])
            self.command('create_cycle', target_id=target['id'], unit='page')
        for path in ('targets', 'history', 'progress'):
            with self.subTest(path=path):
                result = self.read(path, limit=1, offset=1)
                self.assertEqual(result['total'], 2)
                self.assertEqual(len(result['items']), 1)
                self.assertNotIn('Bravo', str(result))
                self.assertEqual(self.read(path, 'private', q='Bravo')['total'], 1)
                self.assertEqual(self.read(path, q='Bravo')['total'], 0)
                self.assertEqual(self.read(path, None), self.read(path, 'all'))
                self.assertEqual(self.read(path, None)['total'], 3)
        self.read('targets/'+second['id'], status=404)
        self.read('targets', visibility='invalid', status=422)
        self.items.delete(second['item_id'])
        self.items.delete(first['item_id'])
        self.assertEqual(self.read('history', q='Bravo')['total'], 0)
        self.assertEqual(self.read('history', 'private', q='Bravo')['total'], 1)
        self.assertEqual(self.read('history', q='Alpha')['total'], 1)

    def test_visible_representative_supplies_cover_and_search_key(self):
        primary = self.item('Hidden edition', private=True)
        other = self.item('Visible edition')
        with self.repo.connection() as db:
            # The tracking reader also accepts a legacy single-cover field.
            db.execute("ALTER TABLE media_items ADD COLUMN cover_image TEXT")
            db.execute("UPDATE media_items SET cover_image=title || '.jpg'")
        self.command('link_targets', id=primary['id'], expected_revision=primary['revision'],
                     other_id=other['id'], other_expected_revision=other['revision'])
        self.command('create_entry', target_id=primary['id'])
        self.assertEqual(self.read('targets', q='Hidden')['total'], 0)
        self.read('items/'+str(primary['item_id']), status=404)
        for result in (self.read('items/'+str(other['item_id']))['target'],
                       self.read('targets', q='Visible')['items'][0],
                       self.read('history')['items'][0]['target']):
            self.assertEqual(result['item_ids'], [other['item_id']])
            self.assertEqual(result['title'], 'Visible edition')
            self.assertEqual(result['cover_image'], 'Visible edition.jpg')
        self.assertEqual(self.read('history', 'private')['items'][0]['target']['title'], 'Hidden edition')

    def test_mixed_list_temporarily_hides_members_without_renumbering_for_edits(self):
        hidden = self.item('Hidden', private=True)
        visible = self.item('Visible')
        self.command('create_entry', target_id=hidden['id'], kind='completed')
        for name, members in [('Mixed', (hidden, visible)), ('Private list', (hidden,))]:
            record = self.command('create_list', name=name, kind='goal')
            self.command('set_list_members', id=record['id'], expected_revision=record['revision'],
                         members=[{'target_id': m['id']} for m in members])
        collections = self.read('collections')
        self.assertEqual(collections['total'], 1)
        self.assertEqual(self.read('lists')['total'], 1)
        summary = collections['items'][0]
        self.assertEqual((summary['total'], summary['completed']), (1, 0))
        path = 'lists/'+summary['id']
        record = self.read(path, limit=1)
        self.assertTrue(record['partial'])
        self.assertEqual(record['members'][0]['target']['title'], 'Visible')
        self.command('update_list_member', id=record['id'], expected_revision=record['revision'],
                     position=record['members'][0]['position'], note='Changed')
        self.assertEqual([m['note'] for m in self.read(path, 'all')['members']], ['', 'Changed'])

    def test_legacy_series_counts_and_subset_linking(self):
        self.item('Hidden', private=True, series='Shared')
        self.item('Hidden again', private=True, series='Other')
        self.item('Visible', series='Shared')
        preview = self.read('series-preview')
        self.assertEqual(preview['total'], 1)
        candidate = self.read('series-preview/'+preview['items'][0]['candidate_id'])
        self.assertEqual(candidate['item_total'], 1)
        self.assertEqual(candidate['member_total'], 1)
        self.assertIn('partial_visibility', candidate['warnings'])
        self.assertNotIn('Hidden', str(candidate))
        full = self.read('series-preview/'+candidate['candidate_id'], 'all')
        self.assertNotEqual(candidate['source_fingerprint'], full['source_fingerprint'])
        self.command('link_legacy_series', candidate_id=full['candidate_id'],
                     source_fingerprint=full['source_fingerprint'], name='Shared')
        group = self.read('groups')['items'][0]
        self.assertEqual(group['total'], 1)
        self.assertNotIn('Hidden', str(self.read('groups/'+group['id'])))
