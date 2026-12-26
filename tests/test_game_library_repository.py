import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date
from pathlib import Path
from uuid import uuid4

from domain.game_library import (
    GameConflict, GameDetails, GameGone, GameOwnership, GameOwnershipUpdate, SourceIdentity,
)
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.catalog_backup import create_backup, restore_backup, verify_backup
from infrastructure.models import ItemPersonModel, PersonModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository


class GameLibraryRepositoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.temp.name) / "synthetic-library.db")
        self.repo = SQLiteItemRepository(self.path)

    def tearDown(self):
        self.repo.engine.dispose()
        self.temp.cleanup()

    def create_data(self, key="row-1", **changes):
        values = {"title": "Synthetic Game", "media_type": "game",
                  "source_identity": SourceIdentity(namespace="fixture:sheet", key=key)}
        values.update(changes)
        return MediaItemCreate(**values)

    def test_multiple_stores_unknowns_and_raw_values_survive_restart(self):
        ownerships = [
            GameOwnership(key="steam:pc", store="Steam", platform="PC",
                          acquired_on=date(2025, 1, 2), price="0 EUR", acquisition_status="f",
                          source_reference="Fixture!A2", source_payload={"Bought": "f", "unknown": [None, "árvíz"]}),
            GameOwnership(key="gog:pc", store="GOG", platform="PC", external_id="00042",
                          url="https://example.test/game", source_payload={"Bought": ""}),
        ]
        item = self.repo.create(self.create_data(ownerships=ownerships))
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(self.path)
        self.assertEqual(self.repo.list_game_ownerships(item.id), sorted(ownerships, key=lambda value: value.key))
        self.assertEqual(self.repo.get_game_details(item.id), GameDetails())
        self.assertEqual(self.repo.lookup_source_identity(self.create_data().source_identity).id, item.id)

    def test_create_replay_returns_current_item_without_overwriting_edits(self):
        payload = self.create_data(ownerships=[GameOwnership(key="initial", store="Steam")])
        item = self.repo.create(payload)
        self.repo.update(item.id, MediaItemUpdate(title="Reviewed Game"))
        self.repo.update_game_ownership(item.id, "initial", GameOwnershipUpdate(store="GOG"))
        self.repo.set_game_details(item.id, GameDetails(is_dlc=True))
        replay = self.repo.create(payload)
        self.assertEqual(replay.id, item.id)
        self.assertEqual(replay.title, "Reviewed Game")
        self.assertEqual(self.repo.list_game_ownerships(item.id)[0].store, "GOG")
        self.assertTrue(self.repo.get_game_details(item.id).is_dlc)
        with self.assertRaises(GameConflict):
            self.repo.create(self.create_data(title="Changed request"))
        self.assertEqual(len(self.repo.get_all()), 1)

    def test_concurrent_identity_create_has_one_item(self):
        barrier = threading.Barrier(6)
        payload = self.create_data()

        def create():
            barrier.wait()
            return self.repo.create(payload).id

        with ThreadPoolExecutor(max_workers=6) as pool:
            ids = list(pool.map(lambda _: create(), range(6)))
        self.assertEqual(len(set(ids)), 1)
        self.assertEqual(len(self.repo.get_all()), 1)

    def test_aliases_are_idempotent_and_globally_reserved(self):
        first = self.repo.create(self.create_data())
        second = self.repo.create(self.create_data(key="row-2"))
        alias = SourceIdentity(namespace="fixture:other", key="other-id")
        self.repo.attach_source_identity(first.id, alias)
        self.assertEqual(len(self.repo.attach_source_identity(first.id, alias)), 2)
        self.assertEqual(self.repo.lookup_source_identity(alias).id, first.id)
        with self.assertRaises(GameConflict):
            self.repo.attach_source_identity(second.id, alias)
        with self.assertRaises(GameConflict):
            self.repo.create(self.create_data(source_identity=alias))
        self.assertIsNone(self.repo.lookup_source_identity(SourceIdentity(namespace="fixture:other", key="unknown")))

    def test_ownership_replay_patch_nulls_and_tombstone(self):
        item = self.repo.create(self.create_data())
        ownership = GameOwnership(key="store-1", store="Steam", platform="PC", price="unknown",
                                  source_payload={"preserved": True})
        self.assertEqual(self.repo.create_game_ownership(item.id, ownership), ownership)
        edited = self.repo.update_game_ownership(item.id, "store-1", GameOwnershipUpdate(price=None))
        self.assertIsNone(edited.price)
        self.assertEqual(edited.store, "Steam")
        self.assertEqual(edited.source_payload, {"preserved": True})
        self.assertEqual(self.repo.create_game_ownership(item.id, ownership), edited)
        with self.assertRaises(GameConflict):
            self.repo.create_game_ownership(item.id, ownership.model_copy(update={"store": "GOG"}))
        self.assertTrue(self.repo.delete_game_ownership(item.id, "store-1"))
        self.assertFalse(self.repo.delete_game_ownership(item.id, "store-1"))
        self.assertFalse(self.repo.delete_game_ownership(item.id, "missing"))
        self.assertEqual(self.repo.list_game_ownerships(item.id), [])
        with self.assertRaises(GameGone):
            self.repo.create_game_ownership(item.id, ownership)
        with self.assertRaises(KeyError):
            self.repo.update_game_ownership(item.id, "store-1", GameOwnershipUpdate(store="GOG"))

    def test_dlc_can_start_unresolved_then_link_but_base_stays_protected(self):
        base = self.repo.create(self.create_data())
        dlc = self.repo.create(self.create_data(key="dlc", game=GameDetails(is_dlc=True)))
        linked = self.repo.set_game_details(dlc.id, GameDetails(is_dlc=True, base_game_id=base.id))
        self.assertEqual(linked.base_game_id, base.id)
        with self.assertRaises(GameConflict):
            self.repo.delete(base.id)
        with self.assertRaises(GameConflict):
            self.repo.set_game_details(base.id, GameDetails(is_dlc=True))
        with self.assertRaises(GameConflict):
            self.repo.set_game_details(base.id, GameDetails(is_dlc=True, base_game_id=dlc.id))
        with self.assertRaises(GameConflict):
            self.repo.set_game_details(dlc.id, GameDetails(is_dlc=True, base_game_id=dlc.id))
        self.repo.set_game_details(dlc.id, GameDetails(is_dlc=True))
        self.assertTrue(self.repo.delete(base.id))

    def test_invalid_parent_rolls_back_whole_create(self):
        with self.assertRaises(KeyError):
            self.repo.create(self.create_data(game=GameDetails(is_dlc=True, base_game_id=900)))
        self.assertEqual(self.repo.get_all(), [])
        self.assertIsNone(self.repo.lookup_source_identity(self.create_data().source_identity))

    def test_duplicate_ownership_keys_are_rejected_without_writes(self):
        with self.assertRaises(ValueError):
            self.repo.create(self.create_data(ownerships=[
                GameOwnership(key="same", store="Steam"), GameOwnership(key="same", store="GOG")]))
        self.assertEqual(self.repo.get_all(), [])

    def test_delete_retains_tombstones_without_linking_reused_integer_id(self):
        payload = self.create_data(ownerships=[GameOwnership(key="store-1", store="Steam")])
        item = self.repo.create(payload)
        self.assertTrue(self.repo.delete(item.id))
        replacement = self.repo.create(MediaItemCreate(title="Replacement", media_type="game"))
        self.assertEqual(replacement.id, item.id)
        with self.assertRaises(GameGone):
            self.repo.lookup_source_identity(payload.source_identity)
        with self.assertRaises(GameGone):
            self.repo.create(payload)
        with self.assertRaises(GameConflict):
            self.repo.attach_source_identity(replacement.id, payload.source_identity)
        self.assertEqual(self.repo.get_source_identities(replacement.id), [])
        self.assertEqual(self.repo.list_game_ownerships(replacement.id), [])
        self.repo.create_game_ownership(replacement.id, GameOwnership(key="store-1", store="GOG"))
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute(
                "SELECT item_id, deleted FROM game_ownerships WHERE item_id IS NULL").fetchall(), [(None, 1)])

    def test_normal_type_change_protects_structured_state_and_dlc_parent(self):
        structured = self.repo.create(self.create_data())
        self.repo.set_item_metadata(structured.id, {"platform": "PC", "custom": "Keep"})
        for change in (lambda: self.repo.update(structured.id, MediaItemUpdate(media_type="book")),
                       lambda: self.repo.update_media_type(structured.id, "book", clear_previous_type_metadata=True)):
            with self.assertRaises(GameConflict):
                change()
        self.assertEqual(self.repo.get_item_metadata(structured.id), {"platform": "PC", "custom": "Keep"})
        plain = self.repo.create(MediaItemCreate(title="Plain Game", media_type="game"))
        self.repo.create(self.create_data(key="dlc", game=GameDetails(is_dlc=True, base_game_id=plain.id)))
        with self.assertRaises(GameConflict):
            self.repo.update_media_type(plain.id, "book")
        unrelated = self.repo.create(MediaItemCreate(title="Unstructured Game", media_type="game"))
        self.repo.set_item_metadata(unrelated.id, {"platform": "PC", "custom": "Keep"})
        self.assertEqual(self.repo.update_media_type(unrelated.id, "book", clear_previous_type_metadata=True).media_type, "book")
        self.assertEqual(self.repo.get_item_metadata(unrelated.id), {"custom": "Keep"})

    def test_delete_also_detaches_tombstones_when_fk_enforcement_was_disabled(self):
        item = self.repo.create(self.create_data(ownerships=[GameOwnership(key="store-1")]))
        with self.repo.engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
            connection.commit()
        self.assertTrue(self.repo.delete(item.id))
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT item_id FROM game_source_identities").fetchall(), [(None,)])
            self.assertEqual(connection.execute("SELECT item_id, deleted FROM game_ownerships").fetchall(), [(None, 1)])
            self.assertEqual(connection.execute("SELECT count(*) FROM game_profiles").fetchone()[0], 0)

    def test_permission_checks_precede_game_checks_and_preserve_state(self):
        game = self.repo.create(self.create_data())
        book = self.repo.create(MediaItemCreate(title="Unchanged Book"))
        denied_calls = [
            lambda: self.repo.get_game_details(game.id, allowed_media_types={"book"}),
            lambda: self.repo.set_game_details(game.id, GameDetails(is_dlc=True), allowed_media_types={"book"}),
            lambda: self.repo.get_source_identities(game.id, allowed_media_types={"book"}),
            lambda: self.repo.attach_source_identity(game.id, SourceIdentity(namespace="fixture", key="alias"), allowed_media_types={"book"}),
            lambda: self.repo.lookup_source_identity(self.create_data().source_identity, allowed_media_types={"book"}),
            lambda: self.repo.list_game_ownerships(game.id, allowed_media_types={"book"}),
            lambda: self.repo.create_game_ownership(game.id, GameOwnership(key="denied"), allowed_media_types={"book"}),
            lambda: self.repo.update_game_ownership(game.id, "missing", GameOwnershipUpdate(store="GOG"), allowed_media_types={"book"}),
            lambda: self.repo.delete_game_ownership(game.id, "missing", allowed_media_types={"book"}),
            lambda: self.repo.create(self.create_data(), allowed_media_types={"book"}),
            lambda: self.repo.delete(game.id, allowed_media_types={"book"}),
            lambda: self.repo.get_game_details(book.id, allowed_media_types={"game"}),
        ]
        for call in denied_calls:
            with self.subTest(call=call), self.assertRaises(PermissionError):
                call()
        with self.assertRaises(GameConflict):
            self.repo.get_game_details(book.id, allowed_media_types={"book"})
        self.assertEqual(self.repo.get_by_id(book.id).title, "Unchanged Book")
        self.assertEqual(self.repo.list_game_ownerships(game.id), [])
        self.assertFalse(self.repo.get_game_details(game.id).is_dlc)

    def test_read_permission_uses_current_item_type_for_replay(self):
        item = self.repo.create(self.create_data())
        # Simulate a separate legacy writer; permission must use persisted type,
        # rather than trusting the create request or an earlier HTTP preflight.
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("UPDATE media_items SET media_type='book' WHERE id=?", (item.id,))
        with self.assertRaises(PermissionError):
            self.repo.create(self.create_data(), allowed_media_types={"game"})
        with self.assertRaises(PermissionError):
            self.repo.lookup_source_identity(self.create_data().source_identity, allowed_media_types={"game"})

    def test_extension_schema_preserves_existing_core_and_metadata(self):
        book = self.repo.create(MediaItemCreate(title="Synthetic Legacy Book", notes="Keep notes", clz_source_id="fixture-only"))
        self.repo.set_item_metadata(book.id, {"edition": "Unchanged"})
        before = self.repo.get_by_id(book.id).model_dump(mode="json")
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(self.path)
        self.assertEqual(self.repo.get_by_id(book.id).model_dump(mode="json"), before)
        self.assertEqual(self.repo.get_item_metadata(book.id), {"edition": "Unchanged"})
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM game_profiles").fetchone()[0], 0)
        with self.repo.engine.connect() as connection:
            self.assertEqual(connection.exec_driver_sql("PRAGMA foreign_keys").scalar(), 1)

    def test_prechange_startup_and_verified_backup_preserve_legacy_and_structured_data(self):
        root = Path(self.temp.name)
        media = root / "media"
        (media / "covers").mkdir(parents=True)
        cover_bytes = b"\x89PNG\r\n\x1a\nSynthetic preservation fixture\x00\xff"
        (media / "covers" / "legacy.png").write_bytes(cover_bytes)
        extension_tables = {"game_profiles", "game_source_identities", "game_ownerships"}

        def logical_snapshot(path, tables=None):
            with closing(sqlite3.connect(path)) as connection:
                names = tables or [row[0] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
                snapshot = {}
                for name in names:
                    quoted = '"' + name.replace('"', '""') + '"'
                    columns = tuple(row[1] for row in connection.execute(f"PRAGMA table_info({quoted})"))
                    rows = tuple(sorted(connection.execute(f"SELECT * FROM {quoted}").fetchall(), key=repr))
                    snapshot[name] = (columns, rows)
                return snapshot

        def assert_healthy(path):
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
                self.assertEqual(connection.execute("PRAGMA integrity_check").fetchall(), [("ok",)])

        legacy_items = []
        for position, media_type in enumerate(("book", "comic", "game"), 1):
            origin = {
                "source_namespace": f"clz:{media_type}", "source_key": f"fixture:{position}",
                "export_sha256": "a" * 64, "source_position": position,
                "source_record_id": f"00{position}", "legacy_index": position,
                "source_timestamp": "2020. 01. 02. 03:04:05",
                "raw_record_xml": f'<{media_type} id="00{position}"><title>Fixture</title></{media_type}>',
                "parsed_record": {"title": f"Fixture {media_type}", "unknown": None, "raw": ["árvíz", 0]},
            }
            item = self.repo.create_with_import_origin(MediaItemCreate(
                title=f"Fixture {media_type}", media_type=media_type, clz_source_id=f"00{position}",
                notes="Preserve exact notes: árvíz", quantity=0, acquisition_price="unknown",
                covers=json.dumps([{"path": "covers/legacy.png", "label": "front"}]),
                links=json.dumps([{"url": f"https://example.test/{media_type}", "label": "Source"}]),
            ), origin)
            self.repo.set_item_metadata(item.id, {
                "fixture_unknown": {"raw": [None, "x", 0]},
                {"book": "edition", "comic": "barcode", "game": "platform"}[media_type]:
                    {"book": "First", "comic": "0000123", "game": "PC"}[media_type],
            })
            legacy_items.append(item)
        with self.repo._get_db() as session, session.begin():
            person = PersonModel(name="Synthetic Creator")
            session.add(person)
            session.flush()
            session.add_all(ItemPersonModel(item_id=item.id, person_id=person.id, role_type=role)
                            for item, role in zip(legacy_items, ("author", "writer", "programmer")))
        tracking = SQLiteTrackingRepository(self.path)
        target = tracking.detail(item_id=legacy_items[0].id)["target"]

        def command(operation, payload):
            return tracking.command(str(uuid4()), tracking.catalog_id, operation, payload)["result"]

        cycle = command("create_cycle", {"target_id": target["id"], "unit": "page", "total": 120})
        command("create_checkpoint", {"cycle_id": cycle["id"], "unit": "page", "amount": 37})
        collection = command("create_list", {"name": "Synthetic saved list"})
        command("set_list_members", {"id": collection["id"], "expected_revision": 1,
                                    "members": [{"target_id": target["id"], "note": "Keep position"}]})

        # Emulate the immediately preceding schema, then take a real verified
        # portable backup before allowing the new repository to open it.
        self.repo.engine.dispose()
        with closing(sqlite3.connect(self.path)) as connection, connection:
            for name in sorted(extension_tables):
                connection.execute(f'DROP TABLE "{name}"')
        legacy_before = logical_snapshot(self.path)
        self.assertTrue(extension_tables.isdisjoint(legacy_before))
        assert_healthy(self.path)
        prechange_package = root / "prechange.mcbackup"
        create_backup(Path(self.path), media, prechange_package)
        verify_backup(prechange_package)
        prechange_restore = root / "prechange-restored"
        restore_backup(prechange_package, prechange_restore)
        self.path = str(prechange_restore / "library.db")
        self.assertEqual(logical_snapshot(self.path), legacy_before)
        self.repo = SQLiteItemRepository(self.path)
        after_startup = logical_snapshot(self.path)
        self.assertEqual(set(after_startup) - set(legacy_before), extension_tables)
        self.assertEqual({name: after_startup[name] for name in legacy_before}, legacy_before)
        self.assertTrue(all(not after_startup[name][1] for name in extension_tables))
        self.assertEqual((prechange_restore / "media" / "covers" / "legacy.png").read_bytes(), cover_bytes)
        self.assertEqual((media / "covers" / "legacy.png").read_bytes(), cover_bytes)
        assert_healthy(self.path)

        base = legacy_items[2]
        self.repo.set_game_details(base.id, GameDetails())
        dlc_payload = self.create_data(key="new-dlc", title="Synthetic DLC",
                                      game=GameDetails(is_dlc=True, base_game_id=base.id),
                                      ownerships=[GameOwnership(key="steam", store="Steam", platform="PC",
                                                               source_payload={"Bought": "f", "raw": [None, "x"]}),
                                                  GameOwnership(key="gog", store="GOG", platform="PC")])
        dlc = self.repo.create(dlc_payload)
        alias = SourceIdentity(namespace="fixture:alias", key="dlc-alias")
        self.repo.attach_source_identity(dlc.id, alias)
        self.repo.delete_game_ownership(dlc.id, "gog")
        deleted_payload = self.create_data(key="deleted-game", ownerships=[GameOwnership(key="retained")])
        deleted_game = self.repo.create(deleted_payload)
        self.repo.delete(deleted_game.id)
        structured_before = logical_snapshot(self.path)
        assert_healthy(self.path)
        structured_package = root / "structured.mcbackup"
        create_backup(Path(self.path), prechange_restore / "media", structured_package)
        verify_backup(structured_package)
        structured_restore = root / "structured-restored"
        restore_backup(structured_package, structured_restore)
        self.repo.engine.dispose()
        self.path = str(structured_restore / "library.db")
        self.repo = SQLiteItemRepository(self.path)
        self.assertEqual(logical_snapshot(self.path), structured_before)
        self.assertEqual((structured_restore / "media" / "covers" / "legacy.png").read_bytes(), cover_bytes)
        self.assertEqual(self.repo.lookup_source_identity(alias).id, dlc.id)
        self.assertEqual(self.repo.create(dlc_payload).id, dlc.id)
        self.assertEqual(self.repo.get_game_details(dlc.id), dlc_payload.game)
        self.assertEqual(self.repo.list_game_ownerships(dlc.id), [dlc_payload.ownerships[0]])
        with self.assertRaises(GameGone):
            self.repo.create_game_ownership(dlc.id, dlc_payload.ownerships[1])
        with self.assertRaises(GameGone):
            self.repo.lookup_source_identity(deleted_payload.source_identity)
        with self.assertRaises(GameGone):
            self.repo.create(deleted_payload)
        with self.assertRaises(GameConflict):
            self.repo.delete(base.id)
        restored_tracking = SQLiteTrackingRepository(self.path)
        self.assertEqual(restored_tracking.catalog_id, tracking.catalog_id)
        self.assertEqual(restored_tracking.cycle_detail(cycle["id"])["progress"]["amount"], 37)
        self.assertEqual(restored_tracking.collections("list", collection["id"])["total"], 1)
        assert_healthy(self.path)


if __name__ == "__main__":
    unittest.main()
