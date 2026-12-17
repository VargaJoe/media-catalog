import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.enrichment import install_enrichment_routes
from domain.enrichment import ApplyEnrichment, EnrichmentRequest
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.enrichment_repository import EnrichmentRepository
from infrastructure.models import EnrichmentProposalModel, ItemPersonModel, PersonModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository


def proposal(**values):
    return {"source": "external research agent", "edition_note": "ISBN and publisher matched to this copy",
            "changes": {key: {"value": value, "kind": "source", "evidence": [{
                "url": "https://publisher.example/book", "title": "Edition page",
                "excerpt": f"Edition states {key}: {value}", "accessed_at": "2026-09-27T10:00:00Z"}]
            } for key, value in values.items()}}


class EnrichmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = SQLiteItemRepository(str(Path(self.temp.name) / 'catalog.db'))
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.repo.engine.dispose)
        self.item = self.repo.create(MediaItemCreate(title="Old title", isbn="9780140328721", language="Hungarian", genre="Science fiction"))
        self.app = FastAPI()
        self.search = Mock(return_value=[])
        install_enrichment_routes(self.app, lambda: self.repo, self.search)
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def create(self, **values):
        response = self.client.post(f'/api/items/{self.item.id}/enrichment', json=proposal(**values))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def apply(self, view, **choices):
        return self.client.post(f'/api/enrichment/{view["id"]}/apply', json={
            "revision": view['revision'], "choices": choices or {row['field']: 'proposed' for row in view['rows']}})

    def test_dry_run_and_propose_never_modify_item(self):
        response = self.client.post(f'/api/items/{self.item.id}/enrichment/preview', json=proposal(title="New"))
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['rows'][0]['conflict'])
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(EnrichmentProposalModel).count(), 0)
        view = self.create(title="New", height_mm=215)
        self.assertEqual(view['state'], 'pending')
        self.assertEqual(self.repo.get_by_id(self.item.id).title, 'Old title')
        self.assertIsNone(self.repo.get_by_id(self.item.id).height_mm)
        self.assertEqual(view['rows'][0]['evidence'][0]['url'], 'https://publisher.example/book')

    def test_explicit_choices_partial_accept_and_atomic_undo(self):
        view = self.create(title="New", height_mm=215, thickness_mm=24)
        result = self.apply(view, title='current', height_mm='proposed', thickness_mm='proposed')
        self.assertEqual(result.status_code, 200, result.text)
        item = self.repo.get_by_id(self.item.id)
        self.assertEqual(item.title, 'Old title')
        self.assertEqual(item.height_mm, 215)
        applied = result.json()
        self.assertTrue(applied['can_undo'])
        self.assertEqual(applied['before'], {'height_mm': None, 'thickness_mm': None})
        undone = self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']})
        self.assertEqual(undone.status_code, 200, undone.text)
        self.assertEqual(undone.json()['state'], 'undone')
        self.assertIsNone(self.repo.get_by_id(self.item.id).height_mm)

    def test_catalog_height_conflict_apply_and_undo_preserve_measured_height(self):
        self.repo.update(self.item.id, MediaItemUpdate(height='21 cm', height_mm=215))
        self.repo.set_item_metadata(self.item.id, {'height': '22 cm'})
        self.assertIn('height', self.client.get('/api/enrichment-fields').json()['fields'])
        view = self.create(height='25 cm')
        row = view['rows'][0]
        self.assertTrue(row['conflict'])
        self.assertEqual([value['value'] for value in row['current_variants']], ['21 cm', '22 cm'])
        self.assertEqual(row['proposed'], '25 cm')
        applied = self.apply(view).json()
        item = self.repo.get_by_id(self.item.id)
        self.assertEqual(item.height, '25 cm')
        self.assertEqual(item.height_mm, 215)
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['height'], '25 cm')
        self.assertEqual(applied['rows'][0]['evidence'], row['evidence'])
        undone = self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']})
        self.assertEqual(undone.status_code, 200, undone.text)
        self.assertEqual(self.repo.get_by_id(self.item.id).height, '21 cm')
        self.assertEqual(self.repo.get_by_id(self.item.id).height_mm, 215)
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['height'], '22 cm')

    def test_source_details_are_retained_once_and_never_written_to_catalog_extras(self):
        self.repo.update(self.item.id, MediaItemUpdate(extras='Owner book notes'))
        body = proposal(series='Example series')
        body['source_details'] = {'record_id': 'source-id', 'database': 'provider/catalog',
            'raw_record': '=490 $aExample series',
            'field_evidence': {'series': '=490 $aExample series'},
            'notes': [{'field': 'height_mm', 'label': 'Height', 'value': '24 cm',
                       'reason': 'Approximate catalog description, not a measured value.'}]}
        preview = self.client.post(f'/api/items/{self.item.id}/enrichment/preview', json=body).json()
        self.assertEqual(preview['source_details'], body['source_details'])
        self.assertEqual([row['field'] for row in preview['rows']], ['series'])
        view = self.client.post(f'/api/items/{self.item.id}/enrichment', json=body).json()
        self.assertEqual(self.client.get(f'/api/enrichment/{view["id"]}').json()['source_details'], body['source_details'])
        applied = self.apply(view).json()
        self.assertEqual(applied['source_details'], body['source_details'])
        self.assertEqual(self.repo.get_by_id(self.item.id).extras, 'Owner book notes')
        undone = self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']}).json()
        self.assertEqual(undone['source_details'], body['source_details'])
        self.assertEqual(self.repo.get_by_id(self.item.id).extras, 'Owner book notes')
        body['source_details']['raw_record'] = 'x' * 20001
        self.assertEqual(self.client.post(f'/api/items/{self.item.id}/enrichment', json=body).status_code, 422)

    def test_role_choices_conflicts_atomic_apply_and_undo_preserve_other_roles(self):
        with self.repo.SessionLocal() as db:
            original = PersonModel(name='Existing translator')
            db.add(original); db.flush()
            original_id = original.id
            db.add_all([ItemPersonModel(item_id=self.item.id, person_id=original.id, role_type='translator'),
                        ItemPersonModel(item_id=self.item.id, person_id=original.id, role_type='narrator')])
            db.commit()
        view = self.create(translators='New translator', illustrators='New translator', editors='Editor')
        self.assertTrue(next(row for row in view['rows'] if row['field'] == 'translators')['conflict'])
        self.assertEqual(next(row for row in view['rows'] if row['field'] == 'translators')['current'], 'Existing translator')
        applied = self.apply(view, translators='proposed', illustrators='proposed', editors='current').json()
        self.assertEqual(applied['after']['translators'], 'New translator')
        with self.repo.SessionLocal() as db:
            rows = db.query(ItemPersonModel).filter_by(item_id=self.item.id).all()
            self.assertEqual({row.role_type for row in rows}, {'translator', 'illustrator', 'narrator'})
            self.assertEqual(len({row.person_id for row in rows if row.role_type != 'narrator'}), 1)
        undo = self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']})
        self.assertEqual(undo.status_code, 200, undo.text)
        with self.repo.SessionLocal() as db:
            rows = db.query(ItemPersonModel).filter_by(item_id=self.item.id).all()
            self.assertEqual({row.role_type for row in rows}, {'translator', 'narrator'})
            self.assertTrue(all(row.person_id == original_id for row in rows))

    def test_role_failures_roll_back_all_updates_and_stale_undo_is_rejected(self):
        view = self.create(title='New title', translators='Translator')
        service = EnrichmentRepository(self.repo)
        request = ApplyEnrichment(revision=view['revision'], choices={'title':'proposed','translators':'proposed'})
        with patch.object(service, '_set_people', side_effect=HTTPException(409, 'Failure')):
            with self.assertRaises(HTTPException): service.apply(view['id'], request)
        self.assertEqual(self.repo.get_by_id(self.item.id).title, 'Old title')
        self.assertEqual(service.get(view['id'])['state'], 'pending')
        applied = self.apply(view).json()
        with self.repo.SessionLocal() as db:
            linked = db.query(ItemPersonModel).filter_by(item_id=self.item.id, role_type='translator').one()
            db.get(PersonModel, linked.person_id).name = 'Renamed translator'
            db.commit()
        self.assertEqual(self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']}).status_code, 409)
        self.assertEqual(self.client.post(f'/api/items/{self.item.id}/enrichment', json=proposal(translators='x'*201)).status_code, 422)

    def test_exact_contributor_link_routes_and_missing_role_filter(self):
        with self.repo.SessionLocal() as db:
            person = PersonModel(name='Multi-role person'); db.add(person); db.flush()
            links = [ItemPersonModel(item_id=self.item.id, person_id=person.id, role_type=role)
                     for role in ('author','translator')]
            db.add_all(links); db.commit()
            author_id, translator_id = [link.id for link in links]
        for missing in ('authors', 'translators'):
            self.assertEqual(self.client.get('/api/catalog-page', params={'missing':missing}).json()['total'], 0)
        self.assertEqual(self.client.get('/api/catalog-page?missing=illustrators').json()['total'], 1)
        route = f'/api/items/{self.item.id}/people-links/{translator_id}'
        self.assertEqual(self.client.put(route, json={'role_type':'illustrator'}).status_code, 200)
        self.assertEqual(self.client.delete(f'/api/items/{self.item.id+1}/people-links/{author_id}').status_code, 404)
        self.assertEqual(self.client.delete(route).status_code, 200)
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(ItemPersonModel).filter_by(item_id=self.item.id).one().id, author_id)

    def test_all_choices_required_and_replay_rejected(self):
        view = self.create(title="New", height_mm=215)
        self.assertEqual(self.apply(view, title='proposed').status_code, 422)
        self.assertEqual(self.apply(view).status_code, 200)
        self.assertEqual(self.apply(view).status_code, 409)

    def test_stale_preview_never_overwrites_concurrent_edit(self):
        view = self.create(title="New")
        self.repo.update(self.item.id, MediaItemUpdate(title="Manual correction"))
        self.assertEqual(self.apply(view).status_code, 409)
        self.assertEqual(self.repo.get_by_id(self.item.id).title, 'Manual correction')
        fresh = self.client.get(f'/api/enrichment/{view["id"]}').json()
        self.assertEqual(fresh['rows'][0]['current'], 'Manual correction')
        self.assertEqual(self.apply(fresh, title='current').json()['state'], 'rejected')

    def test_undo_refuses_overwriting_later_updates(self):
        applied = self.apply(self.create(height_mm=215)).json()
        self.repo.update(self.item.id, MediaItemUpdate(height_mm=216))
        fresh = self.client.get(f'/api/enrichment/{applied["id"]}').json()
        self.assertFalse(fresh['can_undo'])
        response = self.client.post(f'/api/enrichment/{applied["id"]}/undo', json={'revision': fresh['revision']})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.repo.get_by_id(self.item.id).height_mm, 216)

    def test_authors_and_duplicate_metadata_apply_undo_together(self):
        self.repo.set_item_metadata(self.item.id, {'isbn': self.item.isbn, 'is_audiobook': False})
        with self.repo.SessionLocal() as db:
            author = PersonModel(name="Original Author")
            db.add(author)
            db.flush()
            original_id = author.id
            db.add(ItemPersonModel(item_id=self.item.id, person_id=author.id, role_type='author'))
            db.commit()
        applied = self.apply(self.create(isbn="9780143129448", authors="New Author; Second Author")).json()
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['isbn'], '9780143129448')
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(ItemPersonModel).filter_by(item_id=self.item.id).count(), 2)
        response = self.client.post(f'/api/enrichment/{applied["id"]}/undo', json={'revision': applied['revision']})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['isbn'], self.item.isbn)
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(ItemPersonModel).filter_by(item_id=self.item.id).one().person_id, original_id)

    def test_failed_apply_rolls_back_catalog_and_proposal(self):
        view = self.create(title='New', authors='Author')
        service = EnrichmentRepository(self.repo)
        request = ApplyEnrichment(revision=view['revision'], choices={'title': 'proposed', 'authors': 'proposed'})
        with patch.object(service, '_set_authors', side_effect=HTTPException(409, 'simulated failure')):
            with self.assertRaises(HTTPException):
                service.apply(view['id'], request)
        self.assertEqual(self.repo.get_by_id(self.item.id).title, 'Old title')
        self.assertEqual(service.get(view['id'])['state'], 'pending')

    def test_deleted_item_cannot_transfer_proposals_to_reused_id(self):
        view = self.create(title='Should never reach another book')
        self.repo.delete(self.item.id)
        replacement = self.repo.create(MediaItemCreate(title='Unrelated book'))
        self.assertEqual(replacement.id, self.item.id)  # Reproduce SQLite's ID reuse.
        self.assertEqual(self.client.get(f'/api/enrichment/{view["id"]}').status_code, 404)
        self.assertEqual(self.repo.get_by_id(replacement.id).title, 'Unrelated book')

    def test_conflicts_include_hidden_author_links_and_metadata(self):
        self.repo.set_item_metadata(self.item.id, {'isbn': 'different stored ISBN'})
        with self.repo.SessionLocal() as db:
            person = PersonModel(name='Existing linked author')
            db.add(person)
            db.flush()
            db.add(ItemPersonModel(item_id=self.item.id, person_id=person.id, role_type='author'))
            db.commit()
        view = self.create(isbn=self.item.isbn, authors='New author')
        self.assertTrue(all(row['conflict'] for row in view['rows']))
        self.assertIn('Existing linked author', str(view['rows']))
        self.assertIn('different stored ISBN', str(view['rows']))
        response = self.apply(view, isbn='proposed', authors='current')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['isbn'], self.item.isbn)
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(ItemPersonModel).filter_by(item_id=self.item.id).count(), 1)
        applied = response.json()
        self.assertEqual(self.client.post(f'/api/enrichment/{view["id"]}/undo', json={'revision': applied['revision']}).status_code, 200)
        self.assertEqual(self.repo.get_item_metadata(self.item.id)['isbn'], 'different stored ISBN')

    def test_validation_protects_personal_fields_units_and_evidence(self):
        for values in ({'owner': 'Agent'}, {'notes': 'Overwrite'}, {'height_mm': -2},
                       {'height_mm': 'nan'}, {'title': ''}, {'pages': 0}, {'publisher': {'bad': 'value'}}):
            response = self.client.post(f'/api/items/{self.item.id}/enrichment', json=proposal(**values))
            self.assertEqual(response.status_code, 422, response.text)
        payload = proposal(title='New')
        payload['changes']['title']['evidence'][0]['url'] = 'javascript:alert(1)'
        self.assertEqual(self.client.post(f'/api/items/{self.item.id}/enrichment', json=payload).status_code, 422)
        payload['changes']['title']['evidence'][0]['url'] = None
        self.assertEqual(self.client.post(f'/api/items/{self.item.id}/enrichment', json=payload).status_code, 422)

    def test_measurements_without_url_and_persistence(self):
        payload = proposal(height_mm=215)
        payload['changes']['height_mm']['kind'] = 'measured'
        payload['changes']['height_mm']['evidence'][0]['url'] = None
        view = self.client.post(f'/api/items/{self.item.id}/enrichment', json=payload).json()
        self.assertEqual(self.apply(view).status_code, 200)
        reopened = SQLiteItemRepository(self.repo.db_path)
        try:
            self.assertEqual(EnrichmentRepository(reopened).get(view['id'])['state'], 'applied')
            self.assertEqual(reopened.get_by_id(self.item.id).height_mm, 215)
        finally:
            reopened.engine.dispose()

    def test_legacy_dimensions_remain_readable_without_unit_guessing(self):
        legacy = self.repo.create(MediaItemCreate(title='Legacy measurement', width='8.5 in', height='215'))
        stored = self.repo.get_by_id(legacy.id)
        self.assertEqual(stored.width, '8.5 in')
        self.assertEqual(stored.height, '215')
        self.assertIsNone(stored.height_mm)
        self.assertEqual(self.client.get('/api/catalog-page').status_code, 200)

    def test_additive_migration_preserves_catalog_without_measurement_columns(self):
        import sqlite3
        from contextlib import closing
        old_path = str(Path(self.temp.name) / 'pre-measurements.db')
        old = SQLiteItemRepository(old_path)
        original = old.create(MediaItemCreate(title='Preserved', width='8.5 in'))
        old.engine.dispose()
        with closing(sqlite3.connect(old_path)) as connection:
            for column in ('width_mm', 'height_mm', 'thickness_mm', 'weight_g'):
                connection.execute(f'ALTER TABLE media_items DROP COLUMN {column}')
            connection.execute('DROP TABLE enrichment_proposals')
            connection.commit()
        upgraded = SQLiteItemRepository(old_path)
        try:
            self.assertEqual(upgraded.get_by_id(original.id).title, 'Preserved')
            self.assertEqual(upgraded.get_by_id(original.id).width, '8.5 in')
            self.assertIsNone(upgraded.get_by_id(original.id).thickness_mm)
            self.assertEqual(EnrichmentRepository(upgraded).history(original.id), [])
        finally:
            upgraded.engine.dispose()

    def test_real_openapi_adapter_can_preview_apply_and_undo(self):
        import asyncio
        import httpx
        from infrastructure.catalog_mcp import CatalogAdapter

        async def run():
            adapter = CatalogAdapter('http://127.0.0.1', transport=httpx.ASGITransport(app=self.app))
            try:
                listing = await adapter.discover()
                self.assertTrue(listing['ok'], listing)
                schema = self.app.openapi()
                def operation(path, method):
                    return schema['paths'][path][method]['operationId']
                created = await adapter.call(operation('/api/items/{item_id}/enrichment', 'post'),
                    read_only=False, path_params={'item_id': self.item.id}, body=proposal(height_mm=222))
                self.assertTrue(created['ok'], created)
                view = created['data']
                applied = await adapter.call(operation('/api/enrichment/{proposal_id}/apply', 'post'),
                    read_only=False, path_params={'proposal_id': view['id']},
                    body={'revision': view['revision'], 'choices': {'height_mm': 'proposed'}})
                self.assertTrue(applied['ok'], applied)
                page = await adapter.call(operation('/api/catalog-page', 'get'), read_only=True, query={'limit': 1})
                self.assertEqual(page['data']['items'][0]['height_mm'], 222)
                undone = await adapter.call(operation('/api/enrichment/{proposal_id}/undo', 'post'),
                    read_only=False, path_params={'proposal_id': view['id']}, body={'revision': applied['data']['revision']})
                self.assertEqual(undone['data']['state'], 'undone')
            finally:
                await adapter.close()
        asyncio.run(run())

    def test_bounded_catalog_filters_and_selected_search(self):
        self.repo.create(MediaItemCreate(title='Another', media_type='board_game', genre='Science fiction'))
        first = self.client.get('/api/catalog-page?limit=1').json()
        self.assertEqual(first['total'], 2)
        self.assertEqual(first['next_offset'], 1)
        second = self.client.get('/api/catalog-page?limit=1&offset=1').json()
        self.assertIsNone(second['next_offset'])
        filtered = self.client.get('/api/catalog-page', params={'media_type': 'book', 'language': 'hungarian', 'genre': 'science fiction', 'missing': 'height_mm'}).json()
        self.assertEqual([item['id'] for item in filtered['items']], [self.item.id])
        self.assertEqual(self.client.get('/api/catalog-page?limit=101').status_code, 422)
        self.assertEqual(self.client.get('/api/catalog-page?missing=owner').status_code, 422)
        self.assertEqual(self.client.get(f'/api/items/{self.item.id}/metadata-search').status_code, 200)
        self.assertEqual(self.search.call_args.kwargs['isbn'], self.item.isbn)
        self.assertIsNone(self.search.call_args.kwargs['title'])
        self.assertEqual(self.repo.get_by_id(self.item.id).title, 'Old title')

    def test_non_book_research_is_explicit_not_silently_book_search(self):
        game = self.repo.create(MediaItemCreate(title='Game', media_type='board_game'))
        self.assertEqual(self.client.get(f'/api/items/{game.id}/metadata-search').status_code, 422)
        self.assertEqual(self.client.post(f'/api/items/{game.id}/enrichment', json=proposal(title='New')).status_code, 422)

    def test_batch_cursor_does_not_skip_when_missing_fields_are_filled(self):
        second = self.repo.create(MediaItemCreate(title='Second'))
        first = self.client.get('/api/catalog-page?missing=height_mm&limit=1&after_id=0').json()
        self.repo.update(self.item.id, MediaItemUpdate(height_mm=200))
        following = self.client.get('/api/catalog-page', params={
            'missing': 'height_mm', 'limit': 1, 'after_id': first['next_after_id']}).json()
        self.assertEqual(following['items'][0]['id'], second.id)
        self.assertIsNone(following['next_after_id'])

    def test_routes_use_existing_owner_authorization(self):
        app = FastAPI()
        install_owner_auth(app, OwnerAuth(hash_password('long test password')))
        install_enrichment_routes(app, lambda: self.repo, self.search)
        with TestClient(app, base_url='https://catalog.test') as client:
            self.assertEqual(client.get('/api/catalog-page').status_code, 401)
            self.assertEqual(client.post(f'/api/items/{self.item.id}/enrichment', json=proposal(title='New')).status_code, 401)
            token = client.post('/api/auth/login', json={'password': 'long test password', 'client': 'native'}).json()['token']
            self.assertEqual(client.get('/api/catalog-page', headers={'Authorization': f'Bearer {token}'}).status_code, 200)


if __name__ == '__main__':
    unittest.main()
