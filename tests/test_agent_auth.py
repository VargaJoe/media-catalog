"""Client permission checks against real API routes and disposable catalogues."""
import copy
import hashlib
import importlib.util
import json
import os
import secrets
import sqlite3
import sys
import tempfile
import types
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from sqlalchemy import event

from api.agent_auth import AgentAuth, MAX_REGISTRY_BYTES, validate_registry
from api.auth import COOKIE_NAME, OwnerAuth, hash_password, install_owner_auth
from domain.models import ItemPersonCreate, MediaItemCreate, MediaItemUpdate, PersonCreate
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository


class AgentAuthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "isolated client permission test password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="media-catalog-agent-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.media = self.work / "media"
        self.media.mkdir()
        (self.media / "cover.txt").write_text("synthetic cover", encoding="utf-8")
        self.database = self.work / "library.db"
        self.items = SQLiteItemRepository(str(self.database))
        self.people = SQLitePersonRepository(str(self.database))
        self.relations = SQLiteItemPersonRepository(str(self.database))
        self.addCleanup(self.items.engine.dispose)
        self.addCleanup(self.people.engine.dispose)
        self.addCleanup(self.relations.engine.dispose)
        with closing(sqlite3.connect(self.database)) as database, database:
            self.catalog = database.execute("SELECT catalog_id FROM tracking_meta").fetchone()[0]
        self.token = secrets.token_urlsafe(48)
        self.registry_path = self.work / "private-clients.json"
        self.document = {"schema_version": 1, "credentials": [{
            "id": "fixture-client", "token_sha256": hashlib.sha256(self.token.encode()).hexdigest(),
            "catalog_id": self.catalog, "scopes": ["catalog:read"], "media_types": ["game"],
            "expires_at": "2036-12-25T00:00:00Z", "enabled": True,
        }]}
        self.save()
        self.module = self.load_main()
        self.app = self.module.app
        self.addCleanup(self.app.state.clz_cover_uploads.close)
        self.app.state.agent_auth.database_path = self.database
        self.app.dependency_overrides[self.module.get_item_repository] = lambda: self.items
        self.app.dependency_overrides[self.module.get_person_repository] = lambda: self.people
        self.app.dependency_overrides[self.module.get_item_person_repository] = lambda: self.relations
        self.client = TestClient(self.app, base_url="https://catalog.example.test")
        self.addCleanup(self.client.close)
        self.headers = {"Authorization": "Bearer " + self.token}

    def load_main(self):
        # Legacy provider imports read private environment/log settings. These
        # tests never call providers and substitute them before loading main.
        external = types.ModuleType("infrastructure.external_book_search")
        for name in ("search_open_library", "import_remote_cover", "search_mokka_z3950",
                     "search_google_gemini", "search_google_books", "build_mokka_query_debug",
                     "gemini_available", "google_books_available"):
            setattr(external, name, Mock(return_value=[]))
        oszk = types.ModuleType("infrastructure.oszk_book_search")
        oszk.search_oszk = Mock(return_value=[])
        oszk.oszk_available = Mock(return_value=False)
        source = Path(__file__).parents[1] / "src" / "api" / "main.py"
        spec = importlib.util.spec_from_file_location("agent_auth_test_main", source)
        module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {
            "MEDIA_CATALOG_ENV_FILE": "", "MEDIA_CATALOG_PASSWORD": "",
            "MEDIA_CATALOG_PASSWORD_HASH": self.password_hash,
            "MEDIA_CATALOG_AGENT_CREDENTIALS_FILE": str(self.registry_path),
            "MEDIA_CATALOG_MEDIA_DIR": str(self.media), "ALLOWED_ORIGINS": "",
        }), patch.dict(sys.modules, {"infrastructure.external_book_search": external,
                                   "infrastructure.oszk_book_search": oszk}):
            spec.loader.exec_module(module)
        return module

    def save(self):
        self.registry_path.write_text(json.dumps(self.document), encoding="utf-8")

    def writer(self):
        self.document["credentials"][0]["scopes"].append("items:write")
        self.save()

    def owner_headers(self):
        response = self.client.post("/api/auth/login", json={"password": self.password, "client": "native"})
        self.assertEqual(response.status_code, 200, response.text)
        return {"Authorization": "Bearer " + response.json()["token"]}

    def assert_private(self, response):
        for value in (self.token, self.document["credentials"][0]["token_sha256"],
                      self.password, str(self.registry_path)):
            self.assertNotIn(value, response.text)

    def test_reads_real_catalogue_media_tracking_and_explicit_client_identity(self):
        info = self.client.get("/api/server-info")
        self.assertEqual(info.json()["scoped_client_access"], 1)
        self.assert_private(info)
        book = self.items.create(MediaItemCreate(title="Synthetic book", media_type="book"))
        for route in ("/api/items", "/api/items/search?query=Synthetic", "/api/catalog-page?limit=1",
                      f"/api/items/{book.id}", f"/api/items/{book.id}/metadata",
                      f"/api/items/{book.id}/people", f"/api/items/{book.id}/origins",
                      "/api/people", "/api/people/search?query=Synthetic", "/api/enrichment-fields",
                      "/api/tracking/info", "/api/tracking/targets", "/api/tracking/history",
                      "/api/tracking/progress", "/api/tracking/collections", "/api/tracking/groups",
                      "/media/cover.txt", "/openapi.json"):
            response = self.client.get(route, headers=self.headers)
            self.assertEqual(response.status_code, 200, route + response.text[:200])
            self.assert_private(response)
        session = self.client.get("/api/auth/session", headers=self.headers)
        self.assertEqual(session.json(), {"authenticated": True, "auth_required": True, "caller": {
            "type": "agent", "id": "fixture-client", "catalog_id": self.catalog,
            "scopes": ["catalog:read"], "media_types": ["game"],
            "permissions": {media_type: ["read"] for media_type in ("book", "comic", "movie", "game", "music", "board_game")},
        }})
        self.assert_private(session)
        self.assertEqual(self.client.head("/media/cover.txt", headers=self.headers).status_code, 200)
        self.assertEqual(self.client.head("/api/admin", headers=self.headers).status_code, 403)
        self.assertNotIn("caller", self.client.get("/api/auth/session", headers=self.owner_headers()).json())
        self.assertEqual(self.client.get("/api/tracking/info", headers=self.headers).json()["catalog_id"], self.catalog)

    def test_item_summaries_and_discovery_require_owner_access(self):
        route = "/api/item-summaries?ids=1"
        self.assertEqual(self.client.get(route).status_code, 401)
        owner = {**self.owner_headers(), "Origin": "https://localhost"}
        items = self.client.get("/api/items", headers=owner)
        self.assertEqual(items.json(), [])
        self.assertEqual(items.headers["X-Catalog-Features"], "summary.byType/1")
        self.assertIn("X-Catalog-Features", items.headers["Access-Control-Expose-Headers"])
        self.assertEqual(self.client.get(route, headers=owner).json(), [])
        for schema in (1, 2):
            if schema == 2:
                credential = self.document["credentials"][0]
                self.document["schema_version"] = 2
                del credential["scopes"], credential["media_types"]
                credential["permissions"] = {"game": ["read"]}
                self.save()
            items = self.client.get("/api/items", headers=self.headers)
            self.assertEqual(items.status_code, 200)
            self.assertNotIn("X-Catalog-Features", items.headers)
            self.assertEqual(self.client.get(route, headers=self.headers).status_code, 403)

    def test_item_summary_batch_is_bounded_and_fixed(self):
        route = "/api/item-summaries"
        owner = self.owner_headers()
        batch = ",".join(str(i) for i in range(1, 101))
        for query in ("", "ids=", "ids=0", "ids=-1", "ids=1.5", "ids=1,,2", "ids=1,",
                      "ids=9223372036854775808", "ids=1&ids=2", "ids=1&fields=notes",
                      f"ids={batch},101"):
            with self.subTest(query=query):
                response = self.client.get(f"{route}?{query}", headers=owner)
                self.assertEqual(response.status_code, 422, response.text)
        response = self.client.get(f"{route}?ids={batch},100", headers=owner)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), [])
        self.assertEqual(self.client.post(f"{route}?ids=1", headers=owner).status_code, 405)

    def test_item_summaries_project_only_current_type_facts_in_one_query(self):
        expected = []
        for media_type, facts in (("book", {"pages": 312}), ("comic", {"issue_no": "1A"}),
                                  ("movie", {"runtime": 118}), ("music", {"track_count": 0}),
                                  ("game", {"platform": "PC"}),
                                  ("board_game", {"min_players": 2, "max_players": 5})):
            item = self.items.create(MediaItemCreate(
                title="Private", media_type=media_type, pages=312, issue_no="1A"))
            self.items.set_item_metadata(item.id, {
                "runtime": 118, "track_count": 0, "platform": " PC ", "min_players": 2,
                "max_players": 5, "developer": "Private", "description": "Hidden",
            })
            expected.append({"id": item.id, "media_type": media_type, **facts})
        for media_type, data, facts in (("movie", {"runtime": "unknown"}, {}),
                                        ("game", {"platform": "  "}, {}),
                                        ("music", {}, {}),
                                        ("board_game", {"min_players": 3}, {"min_players": 3})):
            item = self.items.create(MediaItemCreate(title="Incomplete", media_type=media_type))
            self.items.set_item_metadata(item.id, data)
            expected.append({"id": item.id, "media_type": media_type, **facts})
        expected.reverse()
        ids = [row["id"] for row in expected]
        self.assertEqual(self.items.get_item_summaries(ids, allowed_media_types=["movie"]),
                         [row for row in expected if row["media_type"] == "movie"])
        owner = self.owner_headers()
        statements = []
        event.listen(self.items.engine, "before_cursor_execute",
                     lambda conn, cursor, statement, *args: statements.append(statement))
        query = ",".join(map(str, [*ids, ids[0], 999999]))
        response = self.client.get(f"/api/item-summaries?ids={query}", headers=owner)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(response.json(), expected)
        self.assertEqual(len(statements), 1)
        self.assertTrue(statements[0].lstrip().startswith("SELECT"))

    def test_creator_summary_requires_owner_access(self):
        route = "/api/items/creator-summary"
        self.assertEqual(self.client.get("/api/server-info").json()["creator_summary"], 1)
        self.assertEqual(self.client.get(route).status_code, 401)
        self.assertEqual(self.client.get(route, headers=self.headers).status_code, 403)
        credential = self.document["credentials"][0]
        self.document["schema_version"] = 2
        del credential["scopes"], credential["media_types"]
        credential["permissions"] = {"game": ["read"]}
        self.save()
        self.assertEqual(self.client.get(route, headers=self.headers).status_code, 403)
        self.assertEqual(self.client.get(route, headers=self.owner_headers()).json(), {"items": []})

    def test_creator_summary_projects_primary_credits_and_fallbacks_in_one_query(self):
        def credit(item, role, name):
            person = self.people.create(PersonCreate(name=name))
            self.relations.add_person_to_item(item.id, ItemPersonCreate(person_id=person.id, role_type=role))

        expected = []
        for media_type, role in (("book", "author"), ("comic", "writer"), ("movie", "director"),
                                 ("music", "album_artist"), ("board_game", "designer"), ("game", "designer")):
            item = self.items.create(MediaItemCreate(title="Private title", media_type=media_type))
            self.items.set_item_metadata(item.id, {"developer": "Hidden studio", "album_artist": "Hidden artist"})
            credit(item, "editor", "Other credit")
            credit(item, role, " Zeta ")
            credit(item, role, "Alpha")
            credit(item, role, "Zeta")
            expected.append({"item_id": item.id, "creator": "Zeta, Alpha"})

        for media_type, key in (("music", "album_artist"), ("game", "developer")):
            item = self.items.create(MediaItemCreate(title="Fallback", media_type=media_type))
            self.items.set_item_metadata(item.id, {key: " Studio ", "private": "Hidden"})
            expected.append({"item_id": item.id, "creator": "Studio"})

        uncredited = self.items.create(MediaItemCreate(title="Legacy", authors="Free text"))
        credit(uncredited, "author", "  ")
        credit(uncredited, "writer", "Wrong role")
        self.items.set_item_metadata(uncredited.id, {"developer": "Wrong type"})
        headers = self.owner_headers()
        statements = []
        event.listen(self.items.engine, "before_cursor_execute",
                     lambda conn, cursor, statement, *args: statements.append(statement))
        response = self.client.get("/api/items/creator-summary", headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"items": expected})
        self.assertEqual(len(statements), 1)

    def test_readonly_rejects_all_item_mutations_before_endpoint_body_processing(self):
        game = self.items.create(MediaItemCreate(title="Existing game", media_type="game"))
        for method, route in (("POST", "/api/items"), ("PUT", f"/api/items/{game.id}"),
                              ("PUT", f"/api/items/{game.id}/metadata"), ("DELETE", f"/api/items/{game.id}")):
            response = self.client.request(method, route, headers=self.headers, content=b"not-json")
            self.assertEqual(response.status_code, 403, route)
            self.assert_private(response)
        self.assertEqual(self.items.get_by_id(game.id).title, "Existing game")

    def test_writer_roundtrips_game_crud_and_validated_metadata(self):
        self.writer()
        created = self.client.post("/api/items", headers=self.headers, json={
            "title": "Synthetic game", "media_type": "game", "notes": "Fixture source",
            "acquisition_source": "Synthetic store", "acquisition_date": "2026-12-25",
            "links": '["https://example.test/game"]',
        })
        self.assertEqual(created.status_code, 200, created.text)
        item_id = created.json()["id"]
        route = f"/api/items/{item_id}"
        edited = self.client.put(route, headers=self.headers, json={"title": "Edited game", "notes": "Updated"})
        self.assertEqual(edited.status_code, 200, edited.text)
        self.assertEqual(edited.json()["title"], "Edited game")
        invalid = self.client.put(route + "/metadata", headers=self.headers, json={"unknown_fixture_field": True})
        self.assertEqual(invalid.status_code, 422)
        metadata = self.client.put(route + "/metadata", headers=self.headers, json={"platform": "PC"})
        self.assertEqual(metadata.status_code, 200, metadata.text)
        self.assertEqual(self.client.get(route + "/metadata", headers=self.headers).json()["platform"], "PC")
        self.assertEqual(self.client.get(route, headers=self.headers).json()["notes"], "Updated")
        self.assertEqual(self.client.delete(route, headers=self.headers).status_code, 200)
        self.assertEqual(self.client.get(route, headers=self.headers).status_code, 404)

    def test_writer_cannot_create_modify_delete_or_convert_other_media(self):
        self.writer()
        game = self.items.create(MediaItemCreate(title="Existing game", media_type="game"))
        book = self.items.create(MediaItemCreate(title="Existing book", media_type="book"))
        for payload in ({"title": "Book", "media_type": "book"}, {"title": "Implicit book"}):
            self.assertEqual(self.client.post("/api/items", headers=self.headers, json=payload).status_code, 403)
        for item, payload in ((game, {"media_type": "book"}), (game, {"media_type": None}),
                              (book, {"title": "Changed"}), (book, {"media_type": "game"})):
            response = self.client.put(f"/api/items/{item.id}", headers=self.headers, json=payload)
            self.assertEqual(response.status_code, 403, response.text)
        self.assertEqual(self.client.delete(f"/api/items/{book.id}", headers=self.headers).status_code, 403)
        self.assertEqual(self.client.put(f"/api/items/{book.id}/metadata", headers=self.headers,
                                         json={"isbn": "fixture"}).status_code, 403)
        self.assertEqual(self.items.get_by_id(book.id).title, "Existing book")
        self.assertEqual(self.items.get_by_id(game.id).media_type, "game")
        invalid = self.client.post("/api/items", headers=self.headers, json={"title": "Unknown", "media_type": "unsupported"})
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(len(self.items.get_all()), 2)

    def test_writer_cannot_use_people_covers_import_tracking_enrichment_or_auth_mutators(self):
        self.writer()
        for method, route in (
            ("POST", "/api/people"), ("PUT", "/api/people/1"), ("DELETE", "/api/people/1"),
            ("POST", "/api/items/1/people"), ("PUT", "/api/items/1/people/1"),
            ("POST", "/api/upload-cover"), ("POST", "/api/items/1/covers"),
            ("DELETE", "/api/covers/fixture.png"), ("POST", "/api/import-clz"),
            ("POST", "/api/import-clz/preview"), ("POST", "/api/import-clz/assets"),
            ("DELETE", "/api/import-clz/assets/fixture"), ("POST", "/api/tracking/commands"),
            ("POST", "/api/enrichment/proposals"), ("PATCH", "/api/items/1/media-type"),
            ("POST", "/api/auth/login"), ("POST", "/api/auth/logout"), ("DELETE", "/api/auth/session"),
        ):
            response = self.client.request(method, route, headers=self.headers)
            self.assertEqual(response.status_code, 403, method + " " + route + response.text)
        for route in ("/api/admin", "/api/admin/config", "/api/credentials", "/api/auth/login"):
            self.assertEqual(self.client.get(route, headers=self.headers).status_code, 403, route)
        self.assertEqual(self.items.get_all(), [])

    def test_external_provider_and_job_reads_are_denied_before_execution(self):
        book = self.items.create(MediaItemCreate(title="Provider fixture", media_type="book"))
        with patch.object(self.module, "search_google_gemini", side_effect=AssertionError("Provider called")) as provider:
            for route in ("/api/book-search?source=gemini&title=Synthetic", "/api/book-search/sources",
                          f"/api/items/{book.id}/metadata-search?source=gemini",
                          f"/api/items/{book.id}/enrichment", "/api/enrichment/fixture",
                          "/api/book-photo/duplicates?title=Synthetic", "/api/future-operation"):
                for method in ("GET", "HEAD"):
                    response = self.client.request(method, route, headers=self.headers)
                    self.assertEqual(response.status_code, 403, method + " " + route)
            provider.assert_not_called()

    def test_reclassification_between_preflight_and_mutation_is_checked_atomically(self):
        self.writer()
        for operation, method, suffix, payload in (
            ("update", "PUT", "", {"title": "Agent change", "media_type": "game"}),
            ("delete", "DELETE", "", None),
            ("set_item_metadata", "PUT", "/metadata", {"platform": "PC"}),
        ):
            game = self.items.create(MediaItemCreate(title="Unchanged fixture", media_type="game"))
            original = getattr(self.items, operation)

            def reclassify_before_mutation(*args, **kwargs):
                self.items.update_media_type(game.id, "book")
                return original(*args, **kwargs)

            with patch.object(self.items, operation, side_effect=reclassify_before_mutation):
                response = self.client.request(method, f"/api/items/{game.id}" + suffix,
                                               headers=self.headers, json=payload)
            self.assertEqual(response.status_code, 403, operation + response.text)
            current = self.items.get_by_id(game.id)
            self.assertEqual(current.media_type, "book")
            self.assertEqual(current.title, "Unchanged fixture")
            self.assertEqual(self.items.get_item_metadata(game.id), {})

    def test_exact_mutation_routes_and_proxy_root_paths_keep_permissions(self):
        self.writer()
        book = self.items.create(MediaItemCreate(title="Existing book", media_type="book"))
        for root_path in ("", "/library", "/api"):
            # Use explicit dependency overrides without invoking main's startup
            # integrity check against the test runner's working directory.
            client = TestClient(self.app, base_url="https://catalog.example.test", root_path=root_path)
            self.addCleanup(client.close)
            for suffix in ("/api/items/", "/api/items//", "/api//items", "/api/items/1/metadata/",
                           "/api/items/1//metadata", "/api/items/-1"):
                response = client.put(root_path + suffix, headers=self.headers, json={"title": "Blocked"})
                self.assertEqual(response.status_code, 403, root_path + suffix)
            response = client.put(root_path + f"/api/items/{book.id}", headers=self.headers, json={"title": "Blocked"})
            self.assertEqual(response.status_code, 403)
            self.assertEqual(client.get(root_path + "/api/auth/session", headers=self.headers).json()["caller"]["id"], "fixture-client")
            created = client.post(root_path + "/api/items", headers=self.headers,
                                  json={"title": "Proxy game", "media_type": "game"})
            self.assertEqual(created.status_code, 200, created.text)
            self.assertEqual(client.delete(root_path + f"/api/items/{created.json()['id']}", headers=self.headers).status_code, 200)
        self.assertEqual(self.items.get_by_id(book.id).title, "Existing book")

    def test_revocation_disabling_scope_changes_and_rotation_apply_without_restart(self):
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 200)
        self.writer()
        self.assertEqual(self.client.post("/api/items", headers=self.headers, json={"title": "Game", "media_type": "game"}).status_code, 200)
        self.document["credentials"][0]["scopes"] = ["catalog:read"]
        self.save()
        self.assertEqual(self.client.post("/api/items", headers=self.headers, json={"title": "Game", "media_type": "game"}).status_code, 403)
        self.document["credentials"][0]["enabled"] = False
        self.save()
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 401)
        self.document["credentials"][0]["enabled"] = True
        replacement = secrets.token_urlsafe(48)
        self.document["credentials"][0]["token_sha256"] = hashlib.sha256(replacement.encode()).hexdigest()
        self.save()
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 401)
        replacement_headers = {"Authorization": "Bearer " + replacement}
        self.assertEqual(self.client.get("/api/items", headers=replacement_headers).status_code, 200)
        self.registry_path.write_text('{"schema_version":1,"credentials":[]}', encoding="utf-8")
        self.assertEqual(self.client.get("/api/items", headers=replacement_headers).status_code, 401)

    def test_multiple_clients_keep_separate_permissions_and_revocations(self):
        second_token = secrets.token_urlsafe(48)
        second = copy.deepcopy(self.document["credentials"][0])
        second.update(id="second-client", token_sha256=hashlib.sha256(second_token.encode()).hexdigest(),
                      scopes=["catalog:read", "items:write"])
        self.document["credentials"].append(second)
        self.save()
        second_headers = {"Authorization": "Bearer " + second_token}
        payload = {"title": "Second client game", "media_type": "game"}
        self.assertEqual(self.client.post("/api/items", headers=second_headers, json=payload).status_code, 200)
        self.assertEqual(self.client.post("/api/items", headers=self.headers, json=payload).status_code, 403)
        second["enabled"] = False
        self.save()
        self.assertEqual(self.client.get("/api/items", headers=second_headers).status_code, 401)
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 200)

    def test_wrong_catalog_expired_disabled_and_unknown_tokens_fail_closed(self):
        original = copy.deepcopy(self.document)
        for field, value in (("catalog_id", str(uuid4())), ("expires_at", "2000-01-01T00:00:00Z"), ("enabled", False)):
            self.document = copy.deepcopy(original)
            self.document["credentials"][0][field] = value
            self.save()
            response = self.client.get("/api/items", headers=self.headers)
            self.assertEqual(response.status_code, 401, field)
            self.assert_private(response)
        self.document = original
        self.save()
        for authorization in ("Bearer unknown", "Basic " + self.token, "Bearer " + self.token + " trailing", "Bearer "):
            response = self.client.get("/api/items", headers={"Authorization": authorization})
            self.assertEqual(response.status_code, 401)
            self.assert_private(response)

    def test_bearer_only_credentials_and_authorization_header_precedence(self):
        self.assertEqual(self.client.get("/api/items?token=" + self.token).status_code, 401)
        self.client.cookies.set(COOKIE_NAME, self.token)
        self.assertEqual(self.client.get("/api/items").status_code, 401)
        self.client.cookies.clear()
        login = self.client.post("/api/auth/login", json={"password": self.password, "client": "web"},
                                 headers={"Origin": "https://catalog.example.test"})
        self.assertEqual(login.status_code, 200)
        response = self.client.post("/api/items", headers={**self.headers, "Origin": "https://catalog.example.test"},
                                    json={"title": "Blocked", "media_type": "game"})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.client.get("/api/auth/session", headers=self.headers).json()["caller"]["type"], "agent")

    def test_malformed_missing_oversized_and_duplicate_registries_preserve_owner_access(self):
        owner = self.owner_headers()
        duplicate = copy.deepcopy(self.document)
        duplicate["credentials"].append(copy.deepcopy(duplicate["credentials"][0]))
        for document in (b"{", b"x" * (MAX_REGISTRY_BYTES + 1), json.dumps(duplicate).encode(),
                         b'{"schema_version":1,"schema_version":1,"credentials":[]}'):
            self.registry_path.write_bytes(document)
            response = self.client.get("/api/items", headers=self.headers)
            self.assertEqual(response.status_code, 401)
            self.assert_private(response)
            self.assertEqual(self.client.get("/api/items", headers=owner).status_code, 200)
        self.registry_path.unlink()
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 401)
        self.assertEqual(self.client.get("/api/auth/session", headers=owner).status_code, 200)
        self.assertEqual(self.client.post("/api/items", headers=owner, json={"title": "Owner book"}).status_code, 200)

    def test_schema_rejects_partial_or_ambiguous_permissions(self):
        original = self.document["credentials"][0]
        variants = []
        for field, value in (("id", "bad identity"), ("scopes", ["catalog:read", "admin:write"]),
                             ("scopes", ["items:write"]), ("scopes", ["catalog:read", "catalog:read"]),
                             ("media_types", ["unknown"]), ("media_types", []),
                             ("catalog_id", "not-a-uuid"), ("expires_at", "2036-01-01T00:00:00"),
                             ("expires_at", "2036-01-01T01:00:00+01:00"), ("enabled", "true"),
                             ("token_sha256", "F" * 64)):
            record = copy.deepcopy(original)
            record[field] = value
            variants.append({"schema_version": 1, "credentials": [record]})
        extra = copy.deepcopy(original)
        extra["token"] = self.token
        variants.extend([{"schema_version": 1, "credentials": [extra]},
                         {"schema_version": True, "credentials": []},
                         {"schema_version": 1, "credentials": [original] * 65}])
        for document in variants:
            with self.assertRaises(ValueError) as error:
                validate_registry(document)
            self.assertNotIn(self.token, str(error.exception))
            self.registry_path.write_text(json.dumps(document), encoding="utf-8")
            self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 401)

    def simple_client(self, owner, agent_auth):
        app = FastAPI()
        install_owner_auth(app, owner, agent_auth=agent_auth)

        @app.get("/api/items")
        def items():
            return []

        app.mount("/media", StaticFiles(directory=str(self.media)))
        client = TestClient(app)
        self.addCleanup(client.close)
        return client

    def test_catalog_binding_never_creates_database_or_migrates_existing_database(self):
        missing = self.work / "missing.db"
        auth = AgentAuth(self.registry_path, database_path=missing)
        client = self.simple_client(OwnerAuth(self.password_hash), auth)
        self.assertEqual(client.get("/api/items", headers=self.headers).status_code, 401)
        self.assertFalse(missing.exists())
        minimal = self.work / "minimal.db"
        with closing(sqlite3.connect(minimal)) as database, database:
            database.execute("CREATE TABLE fixture (value TEXT)")
        before = minimal.read_bytes()
        auth.database_path = minimal
        self.assertEqual(client.get("/api/items", headers=self.headers).status_code, 401)
        self.assertEqual(minimal.read_bytes(), before)
        with closing(sqlite3.connect(minimal)) as database, database:
            database.execute("CREATE TABLE tracking_meta (catalog_id TEXT PRIMARY KEY, schema_version INTEGER)")
            database.execute("INSERT INTO tracking_meta VALUES (?, -1)", (self.catalog,))
        before = minimal.read_bytes()
        self.assertEqual(client.get("/api/items", headers=self.headers).status_code, 200)
        self.assertEqual(minimal.read_bytes(), before)
        with closing(sqlite3.connect(minimal)) as database, database:
            tables = database.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        self.assertEqual(tables, [("fixture",), ("tracking_meta",)])
        self.assertFalse((self.work / "minimal.db-wal").exists())

    def test_registry_requires_owner_auth_and_absent_configuration_preserves_local_mode(self):
        configured = AgentAuth(self.registry_path, database_path=self.database)
        client = self.simple_client(OwnerAuth(), configured)
        for headers in ({}, self.headers):
            self.assertEqual(client.get("/api/items", headers=headers).status_code, 401)
            self.assertEqual(client.get("/api/auth/session", headers=headers).status_code, 401)
        info = client.get("/api/server-info").json()
        self.assertTrue(info["auth_required"])
        self.assertFalse(info["remote_enabled"])
        local = self.simple_client(OwnerAuth(), AgentAuth())
        self.assertEqual(local.get("/api/items").status_code, 200)
        self.assertEqual(local.get("/api/auth/session").json(), {"authenticated": True, "auth_required": False})
        owner_only = self.simple_client(OwnerAuth(self.password_hash), AgentAuth())
        self.assertEqual(owner_only.get("/api/items", headers=self.headers).status_code, 401)

    def test_registry_in_public_directories_is_rejected_before_serving(self):
        for path in (self.media / "registry.json", self.media / "nested" / "registry.json", Path("relative.json")):
            with self.assertRaises(ValueError) as error:
                AgentAuth(path, public_directories=(self.media,))
            self.assertNotIn(str(path), str(error.exception))
        # A public directory can be remapped after startup. Recheck every time.
        self.app.state.agent_auth.public_directories = (self.work,)
        self.assertEqual(self.client.get("/api/items", headers=self.headers).status_code, 401)
        self.assertEqual(self.client.get("/api/items", headers=self.owner_headers()).status_code, 200)

    def test_owner_and_direct_endpoint_calls_keep_existing_behavior(self):
        owner = self.owner_headers()
        created = self.client.post("/api/items", headers=owner, json={"title": "Owner book"})
        self.assertEqual(created.status_code, 200, created.text)
        item_id = created.json()["id"]
        converted = self.client.put(f"/api/items/{item_id}", headers=owner, json={"media_type": "movie"})
        self.assertEqual(converted.status_code, 200, converted.text)
        self.assertEqual(converted.json()["media_type"], "movie")
        direct = self.module.create_item(MediaItemCreate(title="Direct book"), self.items)
        self.assertEqual(direct.media_type, "book")
        self.assertEqual(self.module.delete_item(direct.id, self.items), {"message": "Item deleted"})

    def test_scoped_core_cover_edits_keep_only_existing_item_references(self):
        legacy = self.document["credentials"][0]
        self.document = {"schema_version": 2, "credentials": [{
            key: value for key, value in legacy.items() if key not in {"scopes", "media_types"}
        }]}
        self.document["credentials"][0]["permissions"] = {"game": ["read", "create", "update", "delete"]}
        self.save()
        book = self.items.create(MediaItemCreate(title="Synthetic reference book", media_type="book",
                                                covers='["covers/book.png"]'))
        covers = json.dumps(["covers/book.png"])
        for extension in ({}, {"source_identity": {"namespace": "synthetic-cover", "key": "game"}},
                          {"game": {"is_dlc": False}}):
            result = self.client.post("/api/items", headers=self.headers,
                json={"title": "Synthetic game", "media_type": "game", "covers": covers, **extension})
            self.assertEqual(result.status_code, 403, result.text)
        game = self.items.create(MediaItemCreate(title="Synthetic existing game", media_type="game",
                    covers='["covers/one.png", {"path":"covers/two.png", "role":"alternate"}]'))
        route = f"/api/items/{game.id}"
        before = self.items.get_by_id(game.id).covers
        result = self.client.put(route, headers=self.headers, json={"covers": covers})
        self.assertEqual(result.status_code, 403, result.text)
        self.assertEqual(self.items.get_by_id(game.id).covers, before)
        retained = '[{"path":"covers/two.png", "role":"alternate"}]'
        self.document["credentials"][0]["permissions"] = {"game": ["update"], "book": ["delete"]}
        self.save()
        for value in (retained, None, "[]", '["covers/one.png", "covers/one.png"]'):
            result = self.client.put(route, headers=self.headers, json={"covers": value})
            self.assertEqual(result.status_code, 403, result.text)
        self.assertEqual(self.items.get_by_id(game.id).covers, before)
        reordered = json.dumps(json.loads(before)[::-1])
        result = self.client.put(route, headers=self.headers, json={"covers": reordered})
        self.assertEqual(result.status_code, 200, result.text)
        self.items.update(game.id, MediaItemUpdate(covers=json.dumps([*json.loads(before), "covers/one.png"])))
        result = self.client.put(route, headers=self.headers, json={"covers": before})
        self.assertEqual(result.status_code, 403, result.text)
        self.document["credentials"][0]["permissions"] = {"game": ["update", "delete"]}
        self.save()
        result = self.client.put(route, headers=self.headers, json={"covers": retained})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(json.loads(result.json()["covers"]), json.loads(retained))
        result = self.client.put(route, headers=self.owner_headers(), json={"covers": covers})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.items.get_by_id(book.id).covers, '["covers/book.png"]')


if __name__ == "__main__":
    unittest.main()
