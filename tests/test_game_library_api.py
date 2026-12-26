"""Synthetic game-library acceptance checks through the authenticated HTTP API.

Every test owns its database, bearer credential and media directory. No owner
catalogue, external provider, import source or running service is used.
"""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile
import types
import unittest
from contextlib import closing
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from api.auth import hash_password
from domain.models import MediaItemCreate
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository


def game_payload(source_key="row:1", **changes):
    """Use explicit source facts, including deliberately uninterpreted values."""
    payload = {
        "title": "Synthetic orbital game", "media_type": "game",
        "source_identity": {"namespace": "synthetic-sheet", "key": source_key},
        "game": {"is_dlc": False, "base_game_id": None},
        "ownerships": [
            {"key": "steam:pc", "store": "Steam", "platform": "PC",
             "external_id": "fixture-17", "url": "https://example.test/steam/17",
             "acquired_on": "2026-12-25", "price": "unknown",
             "acquisition_status": "x", "source_reference": "synthetic-sheet!A2:H2",
             "source_payload": {"Bought": "x", "row": 2, "date": "2026-12-25"}},
            {"key": "gog:pc", "store": "GOG", "platform": "PC",
             "external_id": "fixture-gog-17", "url": "https://example.test/gog/17",
             "acquired_on": None, "price": None, "acquisition_status": "f",
             "source_reference": "synthetic-sheet!A2:H2",
             "source_payload": {"Bought": "f", "Date": "uncertain", "cell": None}},
        ],
    }
    payload.update(changes)
    return payload


class GameLibraryApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "disposable game library acceptance password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="media-game-api-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.media = self.work / "media"
        (self.media / "covers").mkdir(parents=True)
        (self.media / "covers" / "fixture.txt").write_text("synthetic cover", encoding="utf-8")
        self.database = self.work / "library.db"
        self.items = SQLiteItemRepository(str(self.database))
        self.people = SQLitePersonRepository(str(self.database))
        self.relations = SQLiteItemPersonRepository(str(self.database))
        for repository in (self.items, self.people, self.relations):
            self.addCleanup(repository.engine.dispose)
        with closing(sqlite3.connect(self.database)) as database:
            self.catalog = database.execute("SELECT catalog_id FROM tracking_meta").fetchone()[0]
        self.token = secrets.token_urlsafe(48)
        self.registry_path = self.work / "private-clients.json"
        self.document = {"schema_version": 2, "credentials": [{
            "id": "synthetic-game-agent", "token_sha256": hashlib.sha256(self.token.encode()).hexdigest(),
            "catalog_id": self.catalog, "permissions": {"game": ["read", "create", "update", "delete"]},
            "expires_at": "2036-12-25T00:00:00Z", "enabled": True,
        }]}
        self.save_permissions()
        self.headers = {"Authorization": "Bearer " + self.token}
        self.open_app()

    def save_permissions(self, *actions):
        if actions:
            self.document["credentials"][0]["permissions"] = {"game": list(actions)}
        self.registry_path.write_text(json.dumps(self.document), encoding="utf-8")

    def open_app(self):
        # Provider imports read private environment settings. Substitute them
        # before importing main, and never invoke the production startup hook.
        external = types.ModuleType("infrastructure.external_book_search")
        for name in ("search_open_library", "import_remote_cover", "search_mokka_z3950",
                     "search_google_gemini", "search_google_books", "build_mokka_query_debug",
                     "gemini_available", "google_books_available"):
            setattr(external, name, Mock(return_value=[]))
        oszk = types.ModuleType("infrastructure.oszk_book_search")
        oszk.search_oszk = Mock(return_value=[])
        oszk.oszk_available = Mock(return_value=False)
        source = Path(__file__).parents[1] / "src" / "api" / "main.py"
        spec = importlib.util.spec_from_file_location("game_library_test_main_" + uuid4().hex, source)
        self.module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {
            "MEDIA_CATALOG_ENV_FILE": "", "MEDIA_CATALOG_PASSWORD": "",
            "MEDIA_CATALOG_PASSWORD_HASH": self.password_hash,
            "MEDIA_CATALOG_AGENT_CREDENTIALS_FILE": str(self.registry_path),
            "MEDIA_CATALOG_MEDIA_DIR": str(self.media), "ALLOWED_ORIGINS": "",
        }), patch.dict(sys.modules, {"infrastructure.external_book_search": external,
                                   "infrastructure.oszk_book_search": oszk}):
            spec.loader.exec_module(self.module)
        self.app = self.module.app
        self.addCleanup(self.app.state.clz_cover_uploads.close)
        self.app.state.agent_auth.database_path = self.database
        self.app.dependency_overrides[self.module.get_item_repository] = lambda: self.items
        self.app.dependency_overrides[self.module.get_person_repository] = lambda: self.people
        self.app.dependency_overrides[self.module.get_item_person_repository] = lambda: self.relations
        self.client = TestClient(self.app, base_url="https://catalog.example.test")
        self.addCleanup(self.client.close)

    def request(self, method, route, payload=None, *, status=200, headers=None):
        response = self.client.request(method, route, headers=self.headers if headers is None else headers,
                                       json=payload)
        self.assertEqual(response.status_code, status, method + " " + route + ": " + response.text[:1000])
        return response.json()

    def create(self, payload=None, **changes):
        return self.request("POST", "/api/items", game_payload(**changes) if payload is None else payload)

    def owner_headers(self):
        response = self.client.post("/api/auth/login", json={"password": self.password, "client": "native"})
        self.assertEqual(response.status_code, 200, response.text)
        return {"Authorization": "Bearer " + response.json()["token"]}

    def lookup(self, identity, *, status=200):
        response = self.client.get("/api/items/by-source", params=identity, headers=self.headers)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def test_base_two_stores_and_linked_dlc_roundtrip_without_duplicate_imports(self):
        payload = game_payload()
        base = self.create(payload)
        dlc_payload = game_payload("row:2", title="Synthetic orbital expansion", ownerships=[],
                                   game={"is_dlc": True, "base_game_id": base["id"]})
        dlc = self.create(dlc_payload)
        for expected, submitted in ((base, payload), (dlc, dlc_payload)):
            item_id = expected["id"]
            self.assertEqual(self.create(copy.deepcopy(submitted))["id"], item_id)
            self.assertEqual(self.lookup(submitted["source_identity"])["id"], item_id)
            self.assertEqual(self.request("GET", f"/api/items/{item_id}/game"), submitted["game"])
        owners = self.request("GET", f"/api/items/{base['id']}/ownerships")
        self.assertEqual({owner["key"]: owner for owner in owners},
                         {owner["key"]: owner for owner in payload["ownerships"]})
        self.assertEqual(self.request("GET", f"/api/items/{dlc['id']}/ownerships"), [])
        self.assertEqual(len(self.request("GET", "/api/items?media_type=game")), 2)
        # Later purchases use ordinary item CRUD and a separate ownership row.
        self.request("PUT", f"/api/items/{base['id']}", {"notes": "Synthetic later purchase"})
        self.request("PUT", f"/api/items/{base['id']}/metadata", {"platform": "PC", "developer": "Fixture studio"})
        later = {"key": "xbox:360", "store": "Synthetic retail", "platform": "XBOX360"}
        self.assertEqual(self.request("POST", f"/api/items/{base['id']}/ownerships", later), {"key": "xbox:360"})
        self.assertEqual(len(self.request("GET", f"/api/items/{base['id']}/ownerships")), 3)
        self.assertEqual(self.create(payload)["notes"], "Synthetic later purchase")

    def test_identity_and_ownership_survive_repository_and_application_reopen(self):
        payload = game_payload()
        item = self.create(payload)
        self.client.close()
        self.items.engine.dispose()
        self.items = SQLiteItemRepository(str(self.database))
        self.addCleanup(self.items.engine.dispose)
        self.open_app()
        self.assertEqual(self.lookup(payload["source_identity"])["id"], item["id"])
        self.assertEqual(self.create(payload)["id"], item["id"])
        self.assertEqual(len(self.request("GET", f"/api/items/{item['id']}/ownerships")), 2)
        self.assertEqual(len(self.items.get_all()), 1)

    def test_identified_post_conflicts_on_changed_payload_but_legacy_post_stays_additive(self):
        payload = game_payload()
        original = self.create(payload)
        for changed in ({"title": "Different source content"}, {"ownerships": []},
                        {"game": {"is_dlc": True, "base_game_id": None}}):
            self.request("POST", "/api/items", dict(payload, **changed), status=409)
        self.assertEqual(self.lookup(payload["source_identity"])["id"], original["id"])
        legacy = {"title": "Synthetic legacy duplicate", "media_type": "game"}
        first, second = self.create(legacy), self.create(legacy)
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(len(self.items.get_all()), 3)

    def test_source_aliases_are_exact_and_cannot_rebind_or_resurrect(self):
        first = self.create()
        second = self.create(game_payload("row:2"))
        alias = {"namespace": "synthetic-other-source", "key": "row / 7 ? & edition=one"}
        route = f"/api/items/{first['id']}/source-identities"
        self.assertEqual(self.request("PUT", route, alias), alias)
        self.assertEqual(self.request("PUT", route, alias), alias)
        identities = self.request("GET", route)
        self.assertEqual({(entry["namespace"], entry["key"]) for entry in identities},
                         {("synthetic-sheet", "row:1"), (alias["namespace"], alias["key"])})
        self.assertEqual(self.lookup(alias)["id"], first["id"])
        self.request("PUT", f"/api/items/{second['id']}/source-identities", alias, status=409)
        self.lookup(dict(alias, key=alias["key"].upper()), status=404)
        self.request("DELETE", f"/api/items/{first['id']}")
        self.lookup(alias, status=410)
        self.lookup(game_payload()["source_identity"], status=410)
        self.request("POST", "/api/items", game_payload(), status=410)
        self.request("PUT", f"/api/items/{second['id']}/source-identities", alias, status=409)

    def test_distinct_editions_platforms_and_same_titles_remain_separate(self):
        first = self.create(game_payload("edition:standard", edition="Standard"))
        second = self.create(game_payload("edition:deluxe", edition="Deluxe", ownerships=[
            {"key": "xbox360", "platform": "XBOX360", "store": "Synthetic retail"}]))
        self.assertEqual(first["title"], second["title"])
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(self.lookup({"namespace": "synthetic-sheet", "key": "edition:deluxe"})["edition"], "Deluxe")

    def test_unknown_bought_price_date_and_raw_source_facts_are_not_inferred(self):
        for position, bought in enumerate(("x", "f", "a", "")):
            raw = {"Bought": bought, "date": "maybe spring", "price": "?",
                   "DLC": "?", "tags": ["fixture", None], "owned": {"uncertain": True}}
            ownership = {"key": "unknown", "acquisition_status": bought, "price": "?",
                         "acquired_on": None, "source_payload": raw}
            item = self.create(game_payload(f"unknown:{position}", ownerships=[ownership]))
            actual = self.request("GET", f"/api/items/{item['id']}/ownerships")[0]
            self.assertEqual(actual["source_payload"], raw)
            self.assertEqual(actual["acquisition_status"], bought)
            self.assertEqual(actual["price"], "?")
            self.assertIsNone(actual["acquired_on"])
            self.assertIsNone(actual["store"])
            self.assertEqual(self.request("GET", f"/api/items/{item['id']}/game"),
                             {"is_dlc": False, "base_game_id": None})

    def test_ownership_keys_replay_edit_clear_and_retain_deletion_tombstones(self):
        item = self.create(game_payload(ownerships=[]))
        route = f"/api/items/{item['id']}/ownerships"
        payload = game_payload()["ownerships"][0]
        self.assertEqual(self.request("POST", route, payload), {"key": payload["key"]})
        self.assertEqual(self.request("POST", route, dict(reversed(list(payload.items())))), {"key": payload["key"]})
        self.request("POST", route, dict(payload, store="Changed store"), status=409)
        self.assertEqual(self.request("PUT", route + "/steam:pc", {"price": None, "store": "Edited store"}),
                         {"key": "steam:pc"})
        actual = self.request("GET", route)[0]
        self.assertIsNone(actual["price"])
        self.assertEqual(actual["store"], "Edited store")
        self.assertEqual(actual["source_payload"], payload["source_payload"])
        self.assertEqual(self.request("POST", route, payload), {"key": "steam:pc"})
        self.assertEqual(self.request("GET", route)[0], actual)
        self.assertEqual(self.request("DELETE", route + "/steam:pc"), {"key": "steam:pc"})
        self.assertEqual(self.request("GET", route), [])
        self.request("POST", route, payload, status=410)
        self.request("PUT", route + "/steam:pc", {"price": "1"}, status=404)
        self.request("DELETE", route + "/steam:pc", status=404)

    def test_dlc_link_requires_existing_non_dlc_game_and_blocks_invalid_chains(self):
        base = self.create()
        unlinked = self.create(game_payload("unlinked", game={"is_dlc": True, "base_game_id": None}))
        book = self.items.create(MediaItemCreate(title="Synthetic parent book", media_type="book"))
        route = f"/api/items/{unlinked['id']}/game"
        self.request("PUT", route, {"is_dlc": True, "base_game_id": unlinked["id"]}, status=409)
        self.request("PUT", route, {"is_dlc": True, "base_game_id": 999999}, status=404)
        self.request("PUT", route, {"is_dlc": True, "base_game_id": book.id}, status=403)
        self.request("PUT", route, {"is_dlc": True, "base_game_id": book.id}, status=409,
                     headers=self.owner_headers())
        linked = {"is_dlc": True, "base_game_id": base["id"]}
        self.assertEqual(self.request("PUT", route, linked), linked)
        self.request("POST", "/api/items", game_payload("chain", game={
            "is_dlc": True, "base_game_id": unlinked["id"]}), status=409)
        self.assertEqual(self.request("GET", route), linked)

    def test_referenced_parent_cannot_be_deleted_retyped_or_become_dlc(self):
        base = self.create()
        dlc = self.create(game_payload("child", game={"is_dlc": True, "base_game_id": base["id"]}))
        route = f"/api/items/{base['id']}"
        owner = self.owner_headers()
        self.request("DELETE", route, status=409)
        self.request("PUT", route, {"media_type": "book"}, status=409, headers=owner)
        self.request("PATCH", route + "/media-type", {"media_type": "book"}, status=409, headers=owner)
        self.request("PUT", route + "/game", {"is_dlc": True, "base_game_id": None}, status=409)
        self.assertEqual(self.request("GET", route)["media_type"], "game")
        self.request("DELETE", f"/api/items/{dlc['id']}")
        self.request("DELETE", route)
        self.lookup(game_payload()["source_identity"], status=410)

    def test_extensions_require_game_and_legacy_metadata_rejects_unstructured_stores(self):
        owner = self.owner_headers()
        for extension in ({"source_identity": game_payload()["source_identity"]},
                          {"game": {"is_dlc": False}}, {"ownerships": [{"key": "fixture"}]}):
            for kind in ("book", "comic"):
                self.request("POST", "/api/items", {"title": "Synthetic invalid extension", "media_type": kind,
                                                     **extension}, status=422, headers=owner)
        item = self.create()
        self.request("PUT", f"/api/items/{item['id']}/metadata", {"stores": ["Steam", "GOG"], "dlc": True}, status=422)
        self.assertEqual(self.request("GET", f"/api/items/{item['id']}/metadata"), {})

    def test_read_only_agent_reads_extensions_and_rejects_mutations_before_body(self):
        item = self.create()
        self.save_permissions("read")
        self.assertEqual(self.lookup(game_payload()["source_identity"])["id"], item["id"])
        for suffix in ("game", "source-identities", "ownerships"):
            self.request("GET", f"/api/items/{item['id']}/{suffix}")
        for method, suffix in (("POST", ""), ("PUT", f"/{item['id']}/game"),
                               ("PUT", f"/{item['id']}/source-identities"),
                               ("POST", f"/{item['id']}/ownerships"),
                               ("PUT", f"/{item['id']}/ownerships/steam:pc"),
                               ("DELETE", f"/{item['id']}/ownerships/steam:pc")):
            response = self.client.request(method, "/api/items" + suffix,
                                           headers=self.headers, content=b"not-json")
            self.assertEqual(response.status_code, 403, method + suffix + response.text)

    def test_create_only_replays_never_disclose_later_item_or_ownership_edits(self):
        payload = game_payload()
        item = self.create(payload)
        owner = self.owner_headers()
        route = f"/api/items/{item['id']}"
        self.request("PUT", route, {"title": "Owner private later title", "notes": "Owner private later notes"}, headers=owner)
        self.request("PUT", route + "/ownerships/steam:pc", {"price": "Owner private later price"}, headers=owner)
        self.save_permissions("create")
        replay = self.create(payload)
        self.assertEqual(replay["id"], item["id"])
        self.assertEqual(replay["title"], payload["title"])
        self.assertNotIn("Owner private", json.dumps(replay))
        self.assertEqual(self.request("POST", route + "/ownerships", payload["ownerships"][0]), {"key": "steam:pc"})
        self.assertEqual(self.request("POST", route + "/ownerships", {"key": "new:create-only"}), {"key": "new:create-only"})
        for suffix in ("", "/game", "/source-identities", "/ownerships"):
            self.request("GET", route + suffix, status=403)
        self.lookup(payload["source_identity"], status=403)
        self.request("PUT", route + "/game", {"is_dlc": True}, status=403)
        self.request("PUT", route + "/source-identities", {"namespace": "fixture", "key": "alias"}, status=403)
        self.request("DELETE", route, status=403)

    def test_update_only_uses_replacement_or_receipts_without_read_create_or_delete(self):
        item = self.create()
        self.save_permissions("update")
        route = f"/api/items/{item['id']}"
        details = {"is_dlc": True, "base_game_id": None}
        alias = {"namespace": "fixture-alias", "key": "update-only"}
        self.assertEqual(self.request("PUT", route + "/game", details), details)
        self.assertEqual(self.request("PUT", route + "/source-identities", alias), alias)
        self.assertEqual(self.request("PUT", route + "/ownerships/steam:pc", {"price": "edited"}), {"key": "steam:pc"})
        for suffix in ("", "/game", "/source-identities", "/ownerships"):
            self.request("GET", route + suffix, status=403)
        self.lookup(alias, status=403)
        self.request("POST", "/api/items", game_payload("forbidden-create"), status=403)
        self.request("POST", route + "/ownerships", {"key": "forbidden-create"}, status=403)
        self.request("DELETE", route + "/ownerships/steam:pc", status=403)
        self.request("DELETE", route, status=403)

    def test_delete_only_can_delete_known_keys_without_reading_or_other_mutations(self):
        item = self.create()
        self.save_permissions("delete")
        route = f"/api/items/{item['id']}"
        self.assertEqual(self.request("DELETE", route + "/ownerships/steam:pc"), {"key": "steam:pc"})
        self.request("GET", route + "/ownerships", status=403)
        self.request("POST", route + "/ownerships", {"key": "denied"}, status=403)
        self.request("PUT", route + "/game", {"is_dlc": True}, status=403)
        self.request("DELETE", route)
        self.assertIsNone(self.items.get_by_id(item["id"]))

    def test_game_agent_leaves_book_comic_metadata_covers_origins_and_history_unchanged(self):
        tracking = SQLiteTrackingRepository(str(self.database))
        protected = []
        for kind in ("book", "comic"):
            item = self.items.create_with_import_origin(MediaItemCreate(
                title="Synthetic protected " + kind, media_type=kind, covers='["covers/fixture.txt"]',
                notes="Synthetic protected notes"), {
                    "source_namespace": "clz:" + kind, "source_key": "fixture:" + kind,
                    "export_sha256": "a" * 64, "source_position": 0,
                    "raw_record_xml": "<fixture>synthetic</fixture>", "parsed_record": {"title": "original " + kind},
                })
            self.items.set_item_metadata(item.id, {"isbn": "fixture-isbn"} if kind == "book" else {"barcode": "fixture-barcode"})
            target = tracking.detail(item_id=item.id)["target"]["id"]
            tracking.command(str(uuid4()), tracking.catalog_id, "create_entry", {
                "target_id": target, "kind": "session", "note": "Synthetic protected history"})
            protected.append((item.id, target, {
                "item": self.items.get_by_id(item.id).model_dump(mode="json"),
                "metadata": self.items.get_item_metadata(item.id),
                "origins": self.items.get_import_origins(item.id, include_snapshots=True),
                "history": tracking.history(target_id=target),
            }))
        for item_id, _, _ in protected:
            route = f"/api/items/{item_id}"
            for suffix in ("", "/metadata", "/origins", "/game", "/source-identities", "/ownerships"):
                self.request("GET", route + suffix, status=403)
            for method, suffix, payload in (("PUT", "", {"notes": "Forbidden"}),
                                             ("DELETE", "", None),
                                             ("PUT", "/game", {"is_dlc": True}),
                                             ("PUT", "/source-identities", {"namespace": "fixture", "key": str(item_id)}),
                                             ("POST", "/ownerships", {"key": "forbidden"}),
                                             ("PUT", "/ownerships/forbidden", {"price": "1"}),
                                             ("DELETE", "/ownerships/forbidden", None)):
                self.request(method, route + suffix, payload, status=403)
        imported = self.create()
        self.request("PUT", f"/api/items/{imported['id']}/ownerships/steam:pc", {"price": "2"})
        self.request("DELETE", f"/api/items/{imported['id']}")
        for item_id, target, expected in protected:
            self.assertEqual({
                "item": self.items.get_by_id(item_id).model_dump(mode="json"),
                "metadata": self.items.get_item_metadata(item_id),
                "origins": self.items.get_import_origins(item_id, include_snapshots=True),
                "history": tracking.history(target_id=target),
            }, expected)
        self.assertEqual((self.media / "covers" / "fixture.txt").read_text(encoding="utf-8"), "synthetic cover")

    def test_malformed_extension_paths_are_not_granted_by_prefix(self):
        item = self.create()
        root = f"/api/items/{item['id']}"
        for method, route in (("PUT", root + "/game/"), ("PUT", root + "//game"),
                              ("PUT", root + "/game/extra"), ("POST", root + "/ownerships/"),
                              ("PUT", root + "/ownerships/a/b"), ("PUT", root + "/ownerships/a%2Fb"),
                              ("PUT", root + "/ownerships/bad%20key"), ("PUT", root + "/ownerships/ümlaut"),
                              ("PUT", root + "/source-identities/"), ("DELETE", "/api/items/-1/ownerships/key")):
            response = self.client.request(method, route, headers=self.headers, content=b"not-json")
            self.assertEqual(response.status_code, 403, method + route + response.text)

    def test_ownership_and_game_payload_validation_is_machine_readable_and_atomic(self):
        item = self.create(game_payload(ownerships=[]))
        route = f"/api/items/{item['id']}"
        for changes in ({"key": "bad/key"}, {"key": "bad key"}, {"key": "x" * 201},
                        {"url": "javascript:alert(1)"}, {"url": "https://user:pass@example.test"},
                        {"acquired_on": "maybe spring"}, {"source_payload": ["not", "an object"]},
                        {"source_payload": {"large": "x" * 65537}}, {"unknown_field": True}):
            self.request("POST", route + "/ownerships", {"key": "invalid", **changes}, status=422)
        for details in ({"is_dlc": False, "base_game_id": item["id"]}, {"is_dlc": "true"},
                        {"is_dlc": True, "base_game_id": 0}, {"is_dlc": True, "unknown": True}):
            self.request("PUT", route + "/game", details, status=422)
        self.request("PUT", route + "/source-identities", {"namespace": "Bad namespace", "key": "x"}, status=422)
        self.request("PUT", route + "/source-identities", {"namespace": "fixture", "key": "  "}, status=422)
        self.assertEqual(self.request("GET", route + "/ownerships"), [])
        self.assertEqual(self.request("GET", route + "/game"), {"is_dlc": False, "base_game_id": None})

    def test_missing_extension_items_and_ownership_keys_return_not_found(self):
        self.lookup({"namespace": "fixture", "key": "absent"}, status=404)
        for suffix in ("game", "source-identities", "ownerships"):
            self.request("GET", "/api/items/999999/" + suffix, status=404)
        item = self.create(game_payload(ownerships=[]))
        self.request("PUT", f"/api/items/{item['id']}/ownerships/absent", {"price": "1"}, status=404)
        self.request("DELETE", f"/api/items/{item['id']}/ownerships/absent", status=404)

    def test_extensions_check_actual_media_type_when_it_changes_before_repository_access(self):
        for operation, method, suffix, payload in (
            ("get_game_details", "GET", "/game", None),
            ("get_source_identities", "GET", "/source-identities", None),
            ("list_game_ownerships", "GET", "/ownerships", None),
            ("set_game_details", "PUT", "/game", {"is_dlc": True}),
            ("attach_source_identity", "PUT", "/source-identities", {"namespace": "fixture", "key": "race"}),
            ("create_game_ownership", "POST", "/ownerships", {"key": "race"}),
        ):
            # A legacy game has no extension state and may legitimately be
            # reclassified by its owner before the agent reaches storage.
            item = self.items.create(MediaItemCreate(title="Synthetic race fixture", media_type="game"))
            original = getattr(self.items, operation)

            def reclassify_before_access(*args, **kwargs):
                self.items.update_media_type(item.id, "book")
                return original(*args, **kwargs)

            with patch.object(self.items, operation, side_effect=reclassify_before_access):
                self.request(method, f"/api/items/{item.id}" + suffix, payload, status=403)
            self.assertEqual(self.items.get_by_id(item.id).media_type, "book")
            self.assertEqual(self.items.get_by_id(item.id).title, "Synthetic race fixture")

    def test_openapi_publishes_typed_game_source_and_ownership_contracts(self):
        document = self.request("GET", "/openapi.json")
        schemas = document["components"]["schemas"]
        paths = document["paths"]
        create = schemas["MediaItemCreate"]["properties"]
        self.assertIn("source_identity", create)
        self.assertIn("game", create)
        self.assertIn("ownerships", create)
        for name in ("SourceIdentity", "GameDetails", "GameOwnership", "GameOwnershipUpdate"):
            self.assertEqual(schemas[name]["additionalProperties"], False, name)
        self.assertEqual(schemas["GameOwnership"]["properties"]["key"]["maxLength"], 200)
        self.assertIn("date", json.dumps(schemas["GameOwnership"]["properties"]["acquired_on"]))
        expected = {
            "/api/items/by-source": ("get",),
            "/api/items/{item_id}/source-identities": ("get", "put"),
            "/api/items/{item_id}/game": ("get", "put"),
            "/api/items/{item_id}/ownerships": ("get", "post"),
            "/api/items/{item_id}/ownerships/{key}": ("put", "delete"),
        }
        for route, methods in expected.items():
            for method in methods:
                operation = paths[route][method]
                response_schema = operation["responses"]["200"]["content"]["application/json"]["schema"]
                self.assertTrue(response_schema.get("$ref") or response_schema.get("type"), route)
                if method in ("post", "put"):
                    request_schema = operation["requestBody"]["content"]["application/json"]["schema"]
                    self.assertIn("$ref", request_schema, route)


if __name__ == "__main__":
    unittest.main()
