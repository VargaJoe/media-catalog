"""Projected game-library summaries against disposable catalogs and scoped keys."""
import hashlib
import json
import secrets
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import event

from api.agent_auth import AgentAuth
from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.game_library import GameLibrarySummary, create_game_library_router
from domain.game_library import GameDetails, GameOwnership, SourceIdentity
from domain.models import MediaItemCreate
from infrastructure.models import GameOwnershipModel, GameProfileModel, MediaItemModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository


class GameLibrarySummaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "disposable game summary owner password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="media-game-summary-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.database = self.work / "library.db"
        self.repo = SQLiteItemRepository(str(self.database))
        self.addCleanup(self.repo.engine.dispose)
        with closing(sqlite3.connect(self.database)) as database:
            self.catalog_id = database.execute("SELECT catalog_id FROM tracking_meta").fetchone()[0]
        self.token = secrets.token_urlsafe(48)
        self.registry_path = self.work / "private-clients.json"
        self.set_permissions({"game": ["read"]})
        self.app = FastAPI()
        install_owner_auth(self.app, OwnerAuth(self.password_hash), agent_auth=AgentAuth(
            self.registry_path, database_path=self.database))
        self.app.include_router(create_game_library_router(lambda: self.repo))
        self.client = TestClient(self.app, base_url="https://catalog.example.test")
        self.addCleanup(self.client.close)
        self.headers = {"Authorization": "Bearer " + self.token}

    def set_permissions(self, permissions):
        self.registry_path.write_text(json.dumps({"schema_version": 2, "credentials": [{
            "id": "synthetic-game-summary-agent",
            "token_sha256": hashlib.sha256(self.token.encode()).hexdigest(),
            "catalog_id": self.catalog_id, "permissions": permissions,
            "expires_at": "2036-12-25T00:00:00Z", "enabled": True,
        }]}), encoding="utf-8")

    def create_game(self, title="Synthetic game", **changes):
        return self.repo.create(MediaItemCreate(title=title, media_type="game", **changes))

    def summary(self, *, status=200, headers=None):
        response = self.client.get("/api/game-library/summary",
                                   headers=self.headers if headers is None else headers)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def snapshot(self):
        with closing(sqlite3.connect(self.database)) as database:
            return list(database.iterdump())

    def test_summary_has_ordered_stores_nulls_linked_and_unresolved_dlc_and_legacy_games(self):
        base = self.create_game("Synthetic base", game=GameDetails(), ownerships=[
            GameOwnership(key="steam:pc", store="Steam", platform="PC"),
            GameOwnership(key="gog:unknown", store="GOG"),
            GameOwnership(key="unknown", platform="XBOX360"),
        ])
        linked = self.create_game("Synthetic DLC", game=GameDetails(is_dlc=True, base_game_id=base.id))
        unresolved = self.create_game("Synthetic unresolved DLC", game=GameDetails(is_dlc=True))
        legacy = self.create_game("Synthetic legacy game")
        self.repo.set_item_metadata(legacy.id, {"platform": "Legacy PC", "developer": "Legacy studio"})
        self.repo.create(MediaItemCreate(title="Synthetic book", media_type="book"))
        self.assertEqual(self.summary(), {"items": [
            {"item_id": base.id, "is_dlc": False, "base_game_id": None, "base_game_title": None,
             "ownerships": [{"key": "gog:unknown", "store": "GOG", "platform": None},
                            {"key": "steam:pc", "store": "Steam", "platform": "PC"},
                            {"key": "unknown", "store": None, "platform": "XBOX360"}]},
            {"item_id": linked.id, "is_dlc": True, "base_game_id": base.id,
             "base_game_title": "Synthetic base", "ownerships": []},
            {"item_id": unresolved.id, "is_dlc": True, "base_game_id": None,
             "base_game_title": None, "ownerships": []},
            {"item_id": legacy.id, "is_dlc": False, "base_game_id": None,
             "base_game_title": None, "ownerships": []},
        ]})
        with closing(sqlite3.connect(self.database)) as database:
            self.assertIsNone(database.execute("SELECT item_id FROM game_profiles WHERE item_id=?",
                                               (legacy.id,)).fetchone())

    def test_deleted_ownerships_and_detached_tombstones_do_not_follow_reused_ids(self):
        kept = self.create_game(ownerships=[GameOwnership(key="active"), GameOwnership(key="deleted")])
        self.repo.delete_game_ownership(kept.id, "deleted")
        deleted = self.create_game("Deleted synthetic game", source_identity=SourceIdentity(
            namespace="summary-fixture", key="old-row"), ownerships=[GameOwnership(key="old-source")])
        self.repo.delete(deleted.id)
        replacement = self.create_game("Synthetic replacement")
        self.assertEqual(replacement.id, deleted.id)
        self.assertEqual(self.summary(), {"items": [
            {"item_id": kept.id, "is_dlc": False, "base_game_id": None, "base_game_title": None,
             "ownerships": [{"key": "active", "store": None, "platform": None}]},
            {"item_id": replacement.id, "is_dlc": False, "base_game_id": None,
             "base_game_title": None, "ownerships": []},
        ]})
        with closing(sqlite3.connect(self.database)) as database:
            self.assertEqual(database.execute("SELECT item_id, deleted FROM game_ownerships "
                                              "WHERE ownership_key='old-source'").fetchall(), [(None, 1)])
            self.assertEqual(database.execute("SELECT item_id FROM game_source_identities").fetchall(), [(None,)])

    def test_summary_requires_exact_game_read_permission_and_excludes_private_source_fields(self):
        self.create_game(source_identity=SourceIdentity(namespace="private-fixture", key="private-source-key"),
                         ownerships=[GameOwnership(key="visible", store="Steam", platform="PC",
                            source_payload={"raw": "private raw marker"}, source_reference="private sheet marker",
                            url="https://example.test/private-url", external_id="private external marker",
                            price="private price marker", acquisition_status="private status marker")])
        self.repo.create(MediaItemCreate(title="Private book title", media_type="book"))
        encoded = json.dumps(self.summary())
        for value in ("private", "Private", "source", "external_id", "price", "url", "acquisition_status"):
            self.assertNotIn(value, encoded)
        self.summary(status=401, headers={})
        for permissions in ({"book": ["read"]}, {"game": ["create"]},
                            {"game": ["update"], "book": ["read"]}):
            self.set_permissions(permissions)
            self.summary(status=403)
        for route in ("/api/game-library/summary/", "/api/game-library/summary/extra",
                      "/api/game-library", "/api/game-library/summaries"):
            self.set_permissions({"game": ["read"]})
            self.assertEqual(self.client.get(route, headers=self.headers).status_code, 403, route)
        self.assertEqual(self.client.post("/api/game-library/summary", headers=self.headers).status_code, 403)
        for allowed in ((), ("book",)):
            with self.assertRaises(PermissionError):
                self.repo.game_library_summary(allowed_media_types=allowed)

    def test_owner_access_and_empty_game_catalog_remain_available(self):
        self.repo.create(MediaItemCreate(title="Synthetic book", media_type="book"))
        self.assertEqual(self.summary(), {"items": []})
        self.create_game()
        self.set_permissions({"book": ["read"]})
        login = self.client.post("/api/auth/login", json={"password": self.password, "client": "native"})
        self.assertEqual(login.status_code, 200, login.text)
        owner = {"Authorization": "Bearer " + login.json()["token"]}
        self.assertEqual(len(self.summary(headers=owner)["items"]), 1)

    def test_base_titles_are_only_resolved_from_current_game_rows(self):
        base = self.create_game("Synthetic former game", game=GameDetails())
        dlc = self.create_game("Synthetic linked DLC", game=GameDetails(is_dlc=True, base_game_id=base.id))
        # A separate legacy writer may bypass the normal game relationship guards.
        with self.repo.engine.begin() as database:
            database.execute(MediaItemModel.__table__.update().where(
                MediaItemModel.id == base.id).values(media_type="book", title="Private book parent"))
        self.assertEqual(self.summary(), {"items": [
            {"item_id": dlc.id, "is_dlc": True, "base_game_id": base.id,
             "base_game_title": None, "ownerships": []},
        ]})

    def test_summary_uses_bounded_projected_sql_without_writes_or_provenance_changes(self):
        source = self.repo.create_with_import_origin(MediaItemCreate(
            title="Synthetic original import", media_type="game", notes="Original notes"), {
                "source_namespace": "clz:game", "source_key": "synthetic-summary-original-row",
                "export_sha256": "a" * 64, "source_position": 0,
                "raw_record_xml": "<fixture>Original raw source</fixture>",
                "parsed_record": {"title": "Original source title"},
            })
        self.repo.attach_source_identity(source.id, SourceIdentity(namespace="summary-fixture", key="receipt-row"))
        self.repo.create_game_ownership(source.id, GameOwnership(key="source", store="Steam",
            source_payload={"raw": "Preserve source data"}, source_reference="Fixture!A2"))
        with self.repo.SessionLocal.begin() as database:
            for position in range(220):
                item = MediaItemModel(title=f"Synthetic summary game {position}", media_type="game")
                database.add(item)
                database.flush()
                database.add(GameProfileModel(item_id=item.id, is_dlc=False))
        before = self.snapshot()
        statements = []

        def capture(_connection, _cursor, statement, _parameters, _context, _many):
            statements.append(statement)

        event.listen(self.repo.engine, "before_cursor_execute", capture)
        try:
            result = self.repo.game_library_summary(allowed_media_types=("game",))
        finally:
            event.remove(self.repo.engine, "before_cursor_execute", capture)
        self.assertEqual(len(result["items"]), 221)
        self.assertEqual(len(statements), 3, statements)
        self.assertEqual(statements[0], "BEGIN IMMEDIATE")
        self.assertTrue(all(statement.lstrip().upper().startswith("SELECT ") for statement in statements[1:]))
        for statement in statements[1:]:
            for column in ("source_payload", "create_fingerprint", "source_reference", "external_id",
                           "item_metadata", "notes", "price", "url", "game_source_identities"):
                self.assertNotIn(column, statement)
        self.assertEqual(self.snapshot(), before)

    def test_concurrent_delete_cannot_split_the_games_and_ownerships_snapshot(self):
        item = self.create_game(ownerships=[GameOwnership(key="snapshot", store="Steam")])
        writer_attempted = threading.Event()
        results = []
        writer = None

        def delete():
            try:
                results.append(self.repo.delete(item.id))
            except Exception as error:
                results.append(error)

        def capture_begin(_connection, _cursor, statement, _parameters, _context, _many):
            if threading.current_thread() is writer and statement == "BEGIN IMMEDIATE":
                writer_attempted.set()

        def begin_delete(_connection, _cursor, statement, _parameters, _context, _many):
            nonlocal writer
            if writer is None and statement.lstrip().upper().startswith("SELECT ") and "game_profiles" in statement:
                writer = threading.Thread(target=delete)
                writer.start()
                self.assertTrue(writer_attempted.wait(5), "Concurrent delete did not attempt its transaction")

        event.listen(self.repo.engine, "before_cursor_execute", capture_begin)
        event.listen(self.repo.engine, "after_cursor_execute", begin_delete)
        try:
            result = self.repo.game_library_summary()
        finally:
            if writer is not None:
                writer.join(10)
            event.remove(self.repo.engine, "before_cursor_execute", capture_begin)
            event.remove(self.repo.engine, "after_cursor_execute", begin_delete)
        self.assertIsNotNone(writer)
        self.assertFalse(writer.is_alive())
        self.assertEqual(results, [True])
        self.assertEqual(result, {"items": [{
            "item_id": item.id, "is_dlc": False, "base_game_id": None, "base_game_title": None,
            "ownerships": [{"key": "snapshot", "store": "Steam", "platform": None}],
        }]})
        self.assertEqual(self.repo.game_library_summary(), {"items": []})

    def test_openapi_declares_the_complete_summary_shape_and_capability(self):
        document = self.client.get("/openapi.json").json()
        response = document["paths"]["/api/game-library/summary"]["get"]["responses"]["200"]
        self.assertEqual(response["content"]["application/json"]["schema"],
                         {"$ref": "#/components/schemas/GameLibrarySummary"})
        expected = {
            "GameLibrarySummary": {"items"},
            "GameSummaryItem": {"item_id", "is_dlc", "base_game_id", "base_game_title", "ownerships"},
            "GameOwnershipSummary": {"key", "store", "platform"},
        }
        for name, fields in expected.items():
            schema = document["components"]["schemas"][name]
            self.assertEqual(set(schema["properties"]), fields)
            self.assertEqual(set(schema["required"]), fields)
            self.assertIs(schema["additionalProperties"], False)
        for payload in ({"items": [], "source_payload": {}}, {"items": [{
                "item_id": 1, "is_dlc": False, "base_game_id": None, "base_game_title": None,
                "ownerships": [{"key": "fixture", "store": None, "platform": None, "price": "1"}]}]}):
            with self.assertRaises(ValidationError):
                GameLibrarySummary.model_validate(payload)
        info = self.client.get("/api/server-info").json()
        self.assertEqual(info["game_library"], 1)
        self.assertEqual(info["game_library_ui"], 1)


if __name__ == "__main__":
    unittest.main()
