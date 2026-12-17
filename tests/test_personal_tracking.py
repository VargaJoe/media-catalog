"""Disposable integration checks for additive, catalog-scoped personal tracking.

These exercise the real inventory repository, SQLite transactions and portable
database copies. No user catalog or external service is opened.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import asyncio
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.auth import OwnerAuth, hash_password, install_owner_auth
from api.tracking import create_tracking_router
from domain.models import MediaItemCreate, MediaItemUpdate
from domain.tracking import register_profile
from infrastructure.catalog_backup import create_backup, restore_backup, verify_backup
from infrastructure.catalog_mcp import CatalogAdapter
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository, TrackingError
from infrastructure.tracking_schema import SCHEMA_VERSION, install_tracking


def usage(value=None, precision="day"):
    return {"precision": precision if value else "unknown", "value": value, "timezone": None}


def fixture_directory(prefix):
    root = Path(__file__).resolve().parents[1] / "temp" / "tracking-tests"
    root.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(prefix=prefix, dir=root)


class PersonalTrackingTests(unittest.TestCase):
    def setUp(self):
        self.directory = fixture_directory("repository-")
        self.path = str(Path(self.directory.name) / "catalog.db")
        self.items = SQLiteItemRepository(self.path)
        self.tracking = SQLiteTrackingRepository(self.path)

    def tearDown(self):
        self.items.engine.dispose()
        self.directory.cleanup()

    def add_item(self, title="Fixture book", media_type="book", metadata=None, **fields):
        item = self.items.create(MediaItemCreate(title=title, media_type=media_type, **fields))
        if metadata:
            self.items.set_item_metadata(item.id, metadata)
        self.tracking = SQLiteTrackingRepository(self.path)
        return item, self.tracking.detail(item_id=item.id)["target"]

    def command(self, operation, payload, repository=None, request_id=None, catalog_id=None):
        repository = repository or self.tracking
        return repository.command(request_id or str(uuid4()), catalog_id or repository.catalog_id,
                                  operation, payload)["result"]

    def cycle(self, target, unit="page", **fields):
        return self.command("create_cycle", {"target_id": target["id"], "unit": unit, **fields})

    def entry(self, target, **fields):
        return self.command("create_entry", {"target_id": target["id"], **fields})

    def checkpoint(self, cycle, amount, unit=None, **fields):
        return self.command("create_checkpoint", {"cycle_id": cycle["id"], "unit": unit or cycle["unit"],
                                                  "amount": amount, **fields})

    def component(self, target, title="Known chapter", kind="chapter", **fields):
        return self.command("create_component", {"target_id": target["id"], "title": title,
                                                 "kind": kind, **fields})

    def assert_error(self, status, operation, payload, **kwargs):
        with self.assertRaises(TrackingError) as raised:
            self.command(operation, payload, **kwargs)
        self.assertEqual(raised.exception.status, status)
        return str(raised.exception)

    def progress(self, cycle):
        return self.tracking.cycle_detail(cycle["id"])["progress"]

    def sql_count(self, table):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT count(*) FROM " + table).fetchone()[0]

    def test_info_is_public_serializable_capability_data_and_identity_is_durable(self):
        first = self.tracking.info()
        self.assertEqual(UUID(first["catalog_id"]).version, 4)
        self.assertEqual(first["schema_version"], SCHEMA_VERSION)
        self.assertIn("hardware", {profile["id"] for profile in first["profiles"]})
        json.dumps(first, allow_nan=False)
        self.assertEqual(SQLiteTrackingRepository(self.path).info(), first)
        first["profiles"][0]["allowed_units"].clear()
        self.assertTrue(self.tracking.info()["profiles"][0]["allowed_units"])

    def test_receipt_replay_survives_reopen_and_rejects_reuse_or_wrong_catalog(self):
        _, target = self.add_item()
        request_id = str(uuid4())
        payload = {"target_id": target["id"], "kind": "completed", "occurred": usage("2024-06-07")}
        first = self.command("create_entry", payload, request_id=request_id)
        reopened = SQLiteTrackingRepository(self.path)
        replay = self.command("create_entry", payload, request_id=request_id, repository=reopened)
        self.assertEqual(first, replay)
        self.assertEqual(self.sql_count("tracking_entries"), 1)
        self.assert_error(409, "create_entry", {**payload, "note": "different"}, request_id=request_id)
        self.assert_error(409, "create_entry", payload, catalog_id=str(uuid4()))
        self.assertEqual(self.sql_count("tracking_receipts"), 1)

    def test_stale_revision_on_independent_connections_cannot_overwrite_correction(self):
        _, target = self.add_item()
        entry = self.entry(target, note="Original")
        other = SQLiteTrackingRepository(self.path)
        updated = self.command("update_entry", {"id": entry["id"], "expected_revision": 1,
                                                "note": "Corrected"})
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["created_at"], entry["created_at"])
        self.assert_error(409, "update_entry", {"id": entry["id"], "expected_revision": 1,
                                               "note": "Stale edit"}, repository=other)
        self.assertEqual(other.history()["items"][0]["note"], "Corrected")

    def test_concurrent_same_revision_has_exactly_one_winner(self):
        _, target = self.add_item()
        entry = self.entry(target)
        barrier = threading.Barrier(2)

        def update(note):
            repository = SQLiteTrackingRepository(self.path)
            barrier.wait(timeout=10)
            try:
                result = self.command("update_entry", {"id": entry["id"], "expected_revision": 1,
                                                       "note": note}, repository=repository)
                return result["revision"]
            except TrackingError as error:
                return error.status

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(update, ("First", "Second")))
        self.assertCountEqual(results, [2, 409])
        self.assertEqual(self.sql_count("tracking_receipts"), 2)

    def test_repeated_cycles_preserve_old_progress_and_independent_units(self):
        _, target = self.add_item(metadata={"is_audiobook": True})
        old = self.cycle(target, "second", total=3600, label="First listen")
        self.checkpoint(old, 1800, occurred=usage("2025-01-01"))
        self.checkpoint(old, 25, unit="percent", occurred=usage("2025-01-02"))
        self.checkpoint(old, 12, unit="minute", occurred=usage("2025-01-03"))
        self.command("update_cycle", {"id": old["id"], "expected_revision": 1, "status": "completed"})
        repeat = self.cycle(target, "second", label="Reread")
        self.assertEqual(self.progress(old)["amount"], 1800)
        self.assertEqual(self.progress(old)["percent"], 50)
        self.assertEqual(self.progress(old)["values"]["percent"]["amount"], 25)
        self.assertEqual(self.progress(old)["values"]["minute"]["amount"], 12)
        self.assertEqual(self.progress(repeat)["amount"], 0)
        self.assertIsNone(self.progress(repeat)["total"])
        self.assertIsNone(self.progress(repeat)["percent"])
        self.assertEqual(self.tracking.progress(target_id=target["id"])["total"], 2)
        self.assert_error(409, "update_cycle", {"id": old["id"], "expected_revision": 2, "unit": "minute"})

    def test_backdated_absolute_positions_and_versioned_correction_delete_restore(self):
        _, target = self.add_item()
        cycle = self.cycle(target, total=300)
        newest = self.checkpoint(cycle, 120, occurred=usage("2025-03-10"))
        self.checkpoint(cycle, 220, occurred=usage("2025-02-01"))
        self.assertEqual(self.progress(cycle)["amount"], 120)
        corrected = self.command("update_checkpoint", {"id": newest["id"], "expected_revision": 1,
                                                       "amount": 125})
        self.assertEqual(corrected["id"], newest["id"])
        self.assertEqual(corrected["created_at"], newest["created_at"])
        self.assertEqual(self.progress(cycle)["amount"], 125)
        deleted = self.command("delete_checkpoint", {"id": newest["id"], "expected_revision": 2})
        self.assertEqual(self.progress(cycle)["amount"], 220)
        self.assert_error(409, "restore_checkpoint", {"id": newest["id"], "expected_revision": 2})
        restored = self.command("restore_checkpoint", {"id": newest["id"], "expected_revision": deleted["revision"]})
        self.assertIsNone(restored["deleted_at"])
        self.assertEqual(self.progress(cycle)["amount"], 125)
        self.assertEqual(self.sql_count("tracking_checkpoints"), 2)

    def test_checkpoint_restore_revalidates_current_total_without_losing_deleted_record(self):
        _, target = self.add_item()
        cycle = self.cycle(target, total=100)
        checkpoint = self.checkpoint(cycle, 90)
        self.command("delete_checkpoint", {"id": checkpoint["id"], "expected_revision": 1})
        self.command("update_cycle", {"id": cycle["id"], "expected_revision": 1, "total": 10})
        restore_id = str(uuid4())
        payload = {"id": checkpoint["id"], "expected_revision": 2}
        with self.assertRaises(TrackingError) as rejected:
            self.command("restore_checkpoint", payload, request_id=restore_id)
        self.assertIn(rejected.exception.status, (409, 422))
        self.assertEqual(self.progress(cycle)["amount"], 0)
        exported = next(row for row in self.tracking.export()["tables"]["tracking_checkpoints"] if row["id"] == checkpoint["id"])
        self.assertIsNotNone(exported["deleted_at"])
        self.assertEqual(exported["revision"], 2)
        self.command("update_cycle", {"id": cycle["id"], "expected_revision": 2, "total": 100})
        restored = self.command("restore_checkpoint", payload, request_id=restore_id)
        self.assertEqual(restored["revision"], 3)
        self.assertIsNone(restored["deleted_at"])
        self.assertEqual(self.progress(cycle)["amount"], 90)

    def test_first_activity_preserves_profile_when_inventory_metadata_later_changes(self):
        for first_activity in ("cycle", "entry", "component", "legacy_completion"):
            with self.subTest(first_activity=first_activity):
                item, target = self.add_item(first_activity, read_it=first_activity == "legacy_completion")
                checkpoint = None
                if first_activity == "cycle":
                    cycle = self.cycle(target, total=100)
                    checkpoint = self.checkpoint(cycle, 10)
                elif first_activity == "entry":
                    self.entry(target)
                elif first_activity == "component":
                    self.component(target)
                self.items.set_item_metadata(item.id, {"is_audiobook": True})
                updated = self.tracking.detail(item_id=item.id)["target"]
                self.assertEqual(updated["profile"]["id"], "book")
                self.assertTrue(updated["profile_metadata_changed"])
                if checkpoint:
                    corrected = self.command("update_checkpoint", {"id": checkpoint["id"], "expected_revision": 1,
                                                                   "note": "Correction after inventory edit"})
                    self.assertEqual(corrected["unit"], "page")
        item, target = self.add_item("Failed activity must not freeze interpretation")
        self.assert_error(422, "create_cycle", {"target_id": target["id"], "unit": "minute"})
        self.items.set_item_metadata(item.id, {"is_audiobook": True})
        self.assertEqual(self.tracking.detail(item_id=item.id)["target"]["profile"]["id"], "audiobook")

    def test_legacy_edits_keep_original_observations_and_expose_current_conflicts_without_events(self):
        original_dates = '["2021-02-03"]'
        item, target = self.add_item(read_it=True, reading_dates=original_dates)
        explicit = self.entry(target, kind="completed", occurred=usage("2025-03-04"), note="Explicit new history")
        before_ids = {row["id"] for row in self.tracking.detail(target["id"])["entries"]}
        self.items.update(item.id, MediaItemUpdate(read_it=False, reading_dates=None))
        reopened = SQLiteTrackingRepository(self.path)
        detail = reopened.detail(item_id=item.id)
        self.assertEqual({row["id"] for row in detail["entries"]}, before_ids)
        self.assertIn(explicit["id"], before_ids)
        observations = {row["field"]: row for row in detail["legacy"]}
        self.assertEqual(observations["read_it"]["raw"], 1)
        self.assertEqual(observations["reading_dates"]["raw"], original_dates)
        self.assertEqual(observations["read_it"]["current_raw"], 0)
        self.assertIsNone(observations["reading_dates"]["current_raw"])
        self.assertTrue(observations["read_it"]["changed"])
        self.assertTrue(observations["reading_dates"]["changed"])
        self.assertEqual(observations["read_it"]["status"], "review")
        self.assertEqual(observations["reading_dates"]["status"], "review")
        # A later old-client edit is another compatibility observation, never
        # an instruction to fabricate a newly asserted reading event.
        self.items.update(item.id, MediaItemUpdate(read_it=True, reading_dates='["2026-01-02"]'))
        current = SQLiteTrackingRepository(self.path).detail(item_id=item.id)
        self.assertEqual({row["id"] for row in current["entries"]}, before_ids)
        self.assertEqual(next(row for row in current["legacy"] if row["field"] == "reading_dates")["raw"], original_dates)

    def test_music_metadata_arriving_after_first_tracking_read_migrates_once_with_stable_components(self):
        item, target = self.add_item("Metadata arrives later", "music")
        self.assertEqual(self.tracking.detail(target["id"])["components"], [])
        raw = json.dumps([{"disc": 1, "track": 1, "title": "First", "length_seconds": 60},
                          {"disc": 1, "track": 3, "title": "Third", "length_seconds": 90}])
        self.items.set_item_metadata(item.id, {"tracks_json": raw})
        self.tracking = SQLiteTrackingRepository(self.path)
        detail = self.tracking.detail(target["id"])
        self.assertEqual(len(detail["components"]), 3)
        self.assertEqual(detail["entries"], [])
        before = {component["id"]: component for component in detail["components"]}
        track = next(component for component in detail["components"] if component["kind"] == "track")
        cycle = self.cycle(target, "track")
        played = self.entry(target, cycle_id=cycle["id"], component_id=track["id"], kind="completed")
        self.items.set_item_metadata(item.id, {"tracks_json": raw})
        self.tracking = SQLiteTrackingRepository(self.path)
        repeated = self.tracking.detail(target["id"])
        self.assertEqual({component["id"]: component for component in repeated["components"]}, before)
        self.assertEqual([entry["id"] for entry in repeated["entries"]], [played["id"]])
        self.assertEqual(self.progress(cycle)["session_count"], 1)

    def test_undated_entries_remain_unknown_and_partial_dates_overlap_ranges(self):
        _, target = self.add_item(collection_status=False)
        undated = self.entry(target, kind="completed")
        year = self.entry(target, kind="completed", occurred=usage("2024", "year"))
        month = self.entry(target, occurred=usage("2024-02", "month"))
        local = self.entry(target, occurred={"precision": "day", "value": "2024-02-29", "timezone": "Pacific/Honolulu"})
        self.assertEqual(self.tracking.history(dated="unknown")["items"][0]["id"], undated["id"])
        filtered = self.tracking.history(date_from="2024-02-29", date_to="2024-02-29")
        self.assertCountEqual([row["id"] for row in filtered["items"]], [year["id"], month["id"], local["id"]])
        self.assertEqual(filtered["total"], 3)
        changed = self.command("update_entry", {"id": undated["id"], "expected_revision": 1,
                                               "occurred": usage("2001-02-03")})
        self.assertEqual(changed["created_at"], undated["created_at"])
        self.assertEqual(self.tracking.history(dated="unknown")["total"], 0)

    def test_hardware_is_listable_and_recurring_games_have_sessions_without_completion(self):
        _, hardware = self.add_item("Console", "game", metadata={"is_hardware": True})
        _, board = self.add_item("Table game", "board_game")
        self.assertFalse(hardware["profile"]["can_track"])
        self.assert_error(422, "create_cycle", {"target_id": hardware["id"], "unit": "session"})
        self.assert_error(422, "create_entry", {"target_id": hardware["id"]})
        self.assert_error(422, "create_entry", {"target_id": board["id"], "kind": "completed"})
        self.assert_error(422, "create_cycle", {"target_id": board["id"], "unit": "session", "status": "completed"})
        cycle = self.cycle(board, "session")
        self.entry(board, cycle_id=cycle["id"])
        self.entry(board, cycle_id=cycle["id"])
        progress = self.progress(cycle)
        self.assertEqual(progress["amount"], 2)
        self.assertEqual(progress["session_count"], 2)
        self.assertIsNone(progress["percent"])
        collection = self.command("create_list", {"name": "Mixed library"})
        members = self.command("set_list_members", {"id": collection["id"], "expected_revision": 1,
                                                    "members": [{"target_id": hardware["id"]}, {"target_id": board["id"]}]})
        self.assertEqual(members["total"], 2)

    def test_components_gaps_repeats_and_bulk_failure_roll_back_all_entries(self):
        _, target = self.add_item("Known episodes", "movie", metadata={"is_tv_series": True, "episode_count": 100})
        self.assertEqual(self.tracking.detail(target["id"])["components"], [])
        cycle = self.cycle(target, "episode")
        season = self.component(target, "Season 1", "season")
        episodes = [self.component(target, f"Episode {number}", "episode", parent_id=season["id"], position=number)
                    for number in (1, 2, 4)]
        unavailable = self.component(target, "Announced", "episode", position=5, available=False)
        optional = self.component(target, "Bonus", "episode", position=6, required=False)
        for component in (episodes[0], episodes[0], episodes[2]):
            self.entry(target, cycle_id=cycle["id"], component_id=component["id"], kind="completed")
        progress = self.progress(cycle)
        self.assertEqual(progress["amount"], 2)
        self.assertEqual(progress["session_count"], 3)
        self.assertEqual(progress["next_component_id"], episodes[1]["id"])
        self.assertFalse(progress["up_to_date"])
        self.assertEqual(progress["known_component_count"], 3)
        self.assertNotIn(unavailable["id"], progress["completed_component_ids"])
        self.assertNotIn(optional["id"], progress["completed_component_ids"])
        _, other = self.add_item("Other show", "movie", metadata={"is_tv_series": True})
        foreign = self.component(other, "Foreign episode", "episode")
        before_entries, before_receipts = self.sql_count("tracking_entries"), self.sql_count("tracking_receipts")
        self.assert_error(422, "bulk_complete", {"cycle_id": cycle["id"], "component_ids": [episodes[1]["id"], foreign["id"]]})
        self.assertEqual(self.sql_count("tracking_entries"), before_entries)
        self.assertEqual(self.sql_count("tracking_receipts"), before_receipts)
        self.command("bulk_complete", {"cycle_id": cycle["id"], "component_ids": [episodes[1]["id"]]})
        self.assertTrue(self.progress(cycle)["up_to_date"])
        self.assertFalse(self.progress(cycle)["structure_complete"])

    def test_components_under_unavailable_or_optional_containers_do_not_block_progress(self):
        _, target = self.add_item("Container availability", "movie", metadata={"is_tv_series": True})
        cycle = self.cycle(target, "episode")
        season = self.component(target, "Unavailable season", "season", available=False)
        excluded = self.component(target, "Unavailable by parent", "episode", parent_id=season["id"])
        bonus = self.component(target, "Optional season", "season", required=False)
        self.component(target, "Optional by parent", "episode", parent_id=bonus["id"])
        required = self.component(target, "Required episode", "episode", position=10)
        self.entry(target, cycle_id=cycle["id"], component_id=required["id"], kind="completed")
        progress = self.progress(cycle)
        self.assertEqual(progress["known_component_count"], 1)
        self.assertTrue(progress["up_to_date"])
        self.assertIsNone(progress["next_component_id"])
        self.assertNotIn(excluded["id"], progress["completed_component_ids"])

    def test_board_game_scenario_completion_does_not_complete_whole_recurring_game(self):
        _, board = self.add_item("Campaign game", "board_game")
        scenario = self.component(board, "Scenario 1", "scenario")
        cycle = self.cycle(board, "scenario")
        completed = self.entry(board, cycle_id=cycle["id"], component_id=scenario["id"], kind="completed")
        self.assertEqual(self.progress(cycle)["completed_component_ids"], [scenario["id"]])
        self.assertEqual(self.progress(cycle)["session_count"], 1)
        self.assertEqual(completed["kind"], "completed")
        self.assert_error(422, "create_entry", {"target_id": board["id"], "kind": "completed"})
        self.assertEqual(self.tracking.cycle_detail(cycle["id"])["status"], "active")

    def test_same_day_instant_checkpoints_choose_usage_time_instead_of_recorded_order(self):
        _, target = self.add_item()
        cycle = self.cycle(target, total=100)
        self.checkpoint(cycle, 70, occurred=usage("2025-01-02T12:00:00Z", "instant"))
        self.checkpoint(cycle, 40, occurred=usage("2025-01-02T10:00:00Z", "instant"))
        self.assertEqual(self.progress(cycle)["amount"], 70)

    def test_cross_target_references_and_component_cycles_rejected(self):
        _, first = self.add_item("First")
        _, second = self.add_item("Second")
        cycle = self.cycle(first)
        parent = self.component(first)
        child = self.component(first, parent_id=parent["id"])
        self.assert_error(422, "create_entry", {"target_id": second["id"], "cycle_id": cycle["id"]})
        self.assert_error(422, "create_entry", {"target_id": second["id"], "component_id": parent["id"]})
        self.assert_error(422, "create_component", {"target_id": second["id"], "kind": "chapter", "title": "Invalid", "parent_id": parent["id"]})
        self.assert_error(422, "update_component", {"id": parent["id"], "expected_revision": 1, "parent_id": child["id"]})
        self.assert_error(422, "update_component", {"id": child["id"], "expected_revision": 1, "parent_id": child["id"]})
        self.assertEqual(self.sql_count("tracking_entries"), 0)
        self.assertEqual(self.sql_count("tracking_components"), 2)

    def test_lists_keep_order_notes_goal_completion_archive_delete_and_restore(self):
        _, book = self.add_item()
        _, movie = self.add_item("Film", "movie")
        chapter = self.component(book)
        completion = self.entry(book, kind="completed")
        goal = self.command("create_list", {"name": "Goals", "kind": "goal"})
        member_spec = [{"target_id": movie["id"], "note": "First"}, {"target_id": book["id"], "note": "Second"},
                       {"target_id": book["id"], "component_id": chapter["id"], "note": "One chapter"}]
        goal = self.command("set_list_members", {"id": goal["id"], "expected_revision": 1, "members": member_spec})
        self.assertEqual([member["note"] for member in goal["members"]], ["First", "Second", "One chapter"])
        self.assertEqual([member["position"] for member in goal["members"]], [0, 1, 2])
        self.assertEqual([member["completed"] for member in goal["members"]], [False, True, False])
        self.assertEqual(goal["completed"], 1)
        self.command("delete_entry", {"id": completion["id"], "expected_revision": 1})
        self.assertEqual(self.tracking.collections("list", goal["id"])["completed"], 0)
        self.command("restore_entry", {"id": completion["id"], "expected_revision": 2})
        self.assertEqual(self.tracking.collections("list", goal["id"])["completed"], 1)
        self.assert_error(422, "set_list_members", {"id": goal["id"], "expected_revision": 2,
                                                   "members": [member_spec[0], member_spec[0]]})
        self.assertEqual(self.tracking.collections("list", goal["id"])["revision"], 2)
        archived = self.command("update_list", {"id": goal["id"], "expected_revision": 2, "archived": True})
        self.assertEqual(self.tracking.collections("list")["total"], 0)
        self.assertEqual(self.tracking.collections("list", archived=True)["total"], 1)
        deleted = self.command("delete_list", {"id": goal["id"], "expected_revision": archived["revision"]})
        self.assertEqual(self.tracking.collections("list", archived=True)["total"], 0)
        restored = self.command("restore_list", {"id": goal["id"], "expected_revision": deleted["revision"]})
        self.assertIsNone(restored["deleted_at"])
        self.assertEqual(self.tracking.collections("list", goal["id"])["members"], goal["members"])

    def test_groups_have_independent_membership_order_and_known_complete_state(self):
        _, first = self.add_item("First")
        _, second = self.add_item("Second")
        groups = [self.command("create_group", {"name": name, "kind": "series", "state": "ended", "known_complete": True})
                  for name in ("Publication", "Story")]
        for group, order in zip(groups, ([first, second], [second, first])):
            result = self.command("set_group_members", {"id": group["id"], "expected_revision": 1,
                                                        "members": [{"target_id": target["id"]} for target in order]})
            self.assertEqual([row["target_id"] for row in result["members"]], [target["id"] for target in order])
        self.assertEqual(len(self.tracking.detail(first["id"])["groups"]), 2)
        cycle = self.cycle(first)
        self.assertTrue(self.progress(cycle)["structure_complete"])
        self.assertEqual(self.tracking.collections("list")["total"], 0)

    def test_inventory_delete_preserves_history_and_reused_id_has_a_new_target(self):
        item, target = self.add_item("Old title")
        entry = self.entry(target, kind="completed")
        self.items.update(item.id, MediaItemUpdate(title="Renamed title"))
        self.assertEqual(self.tracking.history()["items"][0]["target"]["title"], "Renamed title")
        self.assertTrue(self.items.delete(item.id))
        historical = self.tracking.detail(target["id"])
        self.assertIsNone(historical["target"]["item_id"])
        self.assertEqual(historical["target"]["title"], "Renamed title")
        self.assertEqual(historical["entries"][0]["id"], entry["id"])
        replacement, fresh_target = self.add_item("Replacement")
        self.assertEqual(replacement.id, item.id, "Fixture must exercise SQLite integer id reuse")
        self.assertNotEqual(fresh_target["id"], target["id"])
        self.assertEqual(self.tracking.detail(item_id=replacement.id)["entries"], [])
        self.assertEqual(self.tracking.history()["total"], 1)

    def test_inventory_deletion_preserves_audiobook_hardware_and_tv_interpretations(self):
        fixtures = [("book", {"is_audiobook": True}, "audiobook"),
                    ("game", {"is_hardware": True}, "hardware"),
                    ("movie", {"is_tv_series": True}, "tv_series")]
        for media_type, metadata, profile in fixtures:
            with self.subTest(profile=profile):
                item, target = self.add_item(profile, media_type, metadata=metadata)
                self.assertEqual(target["profile"]["id"], profile)
                self.items.delete(item.id)
                retained = self.tracking.detail(target["id"])["target"]
                self.assertEqual(retained["profile"]["id"], profile)

    def test_profile_override_is_compatible_with_inventory_media(self):
        _, target = self.add_item()
        corrected = self.command("set_profile", {"target_id": target["id"], "expected_revision": 1,
                                                "profile_id": "audiobook"})
        self.assertEqual(corrected["profile"]["id"], "audiobook")
        self.assert_error(422, "set_profile", {"target_id": target["id"], "expected_revision": 2,
                                              "profile_id": "hardware"})

    def test_explicit_edition_link_does_not_merge_active_other_target(self):
        first_item, first = self.add_item("Same title")
        second_item, second = self.add_item("Same title")
        self.assertNotEqual(first["id"], second["id"])
        linked = self.command("link_targets", {"id": first["id"], "expected_revision": 1,
                                               "other_id": second["id"], "other_expected_revision": 1})
        self.assertCountEqual(linked["item_ids"], [first_item.id, second_item.id])
        self.assertEqual(self.tracking.detail(item_id=second_item.id)["target"]["id"], first["id"])
        self.assertNotIn(second["id"], {row["id"] for row in self.tracking.targets()["items"]})
        with self.assertRaises(TrackingError) as redirected:
            self.tracking.detail(second["id"])
        self.assertEqual(redirected.exception.status, 409)
        self.assert_error(409, "create_entry", {"target_id": second["id"]})
        _, active = self.add_item("Another edition")
        self.entry(active)
        self.assert_error(409, "link_targets", {"id": first["id"], "expected_revision": 2,
                                               "other_id": active["id"], "other_expected_revision": 1})
        self.assertEqual(self.tracking.detail(active["id"])["entries"][0]["target_id"], active["id"])

    def test_hot_target_detail_is_bounded_and_component_checkpoint_pages_recover_all_records(self):
        _, target = self.add_item()
        cycle = self.cycle(target, total=100)
        created = "2024-01-01T00:00:00+00:00"
        components = [str(uuid4()) for _ in range(205)]
        with self.tracking.connection() as db:
            db.executemany("INSERT INTO tracking_components (id,target_id,data_json,revision,created_at) VALUES (?,?,?,?,?)",
                [(identity, target["id"], json.dumps({"parent_id": None, "kind": "chapter", "title": f"Chapter {index:03d}",
                  "position": index, "required": True, "available": True, "duration_seconds": None}), 1, created)
                 for index, identity in enumerate(components)])
            db.executemany("""INSERT INTO tracking_entries
                (id,target_id,cycle_id,date_sort,date_precision,data_json,revision,created_at)
                VALUES (?,?,?,?,?,?,?,?)""",
                [(str(uuid4()), target["id"], cycle["id"], "2024-01-01", "day",
                  json.dumps({"kind": "session", "occurred": usage("2024-01-01"), "note": "Fixture", "duration_seconds": None}),
                  1, created) for _ in range(65)])
            db.executemany("""INSERT INTO tracking_checkpoints
                (id,cycle_id,date_sort,date_precision,data_json,revision,created_at)
                VALUES (?,?,?,?,?,?,?)""",
                [(str(uuid4()), cycle["id"], "2024-01-01", "day",
                  json.dumps({"unit": "page", "amount": index, "occurred": usage("2024-01-01"), "note": "Fixture"}),
                  1, created) for index in range(65)])
        detail = self.tracking.detail(target["id"])
        self.assertEqual(detail["counts"], {"cycles": 1, "entries": 65, "components": 205, "checkpoints": 65})
        self.assertEqual(len(detail["entries"]), 50)
        self.assertEqual(len(detail["checkpoints"]), 50)
        self.assertEqual(len(detail["components"]), 200)
        cycle_detail = self.tracking.cycle_detail(cycle["id"])
        self.assertEqual(cycle_detail["checkpoint_count"], 65)
        self.assertEqual(len(cycle_detail["checkpoints"]), 50)
        self.assertEqual(len(cycle_detail["components"]), 200)
        self.assertEqual(cycle_detail["progress"]["session_count"], 65)
        component_pages = [self.tracking.components(target["id"], limit=100, offset=offset) for offset in (0, 100, 200)]
        self.assertEqual([row["id"] for page in component_pages for row in page["items"]], components)
        self.assertTrue(all(page["total"] == 205 for page in component_pages))
        matches = self.tracking.components(target["id"], q="Chapter 20")
        self.assertEqual(matches["total"], 5)
        checkpoint_pages = [self.tracking.checkpoints(cycle["id"], limit=30, offset=offset) for offset in (0, 30, 60)]
        checkpoint_ids = [row["id"] for page in checkpoint_pages for row in page["items"]]
        self.assertEqual(len(checkpoint_ids), 65)
        self.assertEqual(len(set(checkpoint_ids)), 65)

    def test_partial_collection_member_commands_preserve_unloaded_order_and_notes(self):
        with self.tracking.connection() as db:
            db.executemany("INSERT INTO media_items (title,media_type,collection_status,read_it) VALUES (?,?,?,?)",
                           [(f"Pagination fixture {index:03d}", "book", 1, 0) for index in range(126)])
        self.tracking = SQLiteTrackingRepository(self.path)
        targets = self.tracking.targets(limit=200)["items"]
        original = [{"target_id": target["id"], "note": f"Original {index:03d}"} for index, target in enumerate(targets[:125])]
        for entity in ("list", "group"):
            with self.subTest(entity=entity):
                expected = [dict(member) for member in original]
                collection = self.command(f"create_{entity}", {"name": f"Paged {entity}"})
                collection = self.command(f"set_{entity}_members", {"id": collection["id"], "expected_revision": 1,
                                                                     "members": expected})
                self.assertEqual(collection["total"], 125)
                self.assertEqual(len(collection["members"]), 100)
                summary = self.tracking.collections(entity)["items"][0]
                self.assertEqual(summary["total"], 125)
                self.assertNotIn("members", summary)
                page = self.tracking.collections(entity, collection["id"], limit=40, offset=80)
                self.assertEqual([row["note"] for row in page["members"]], [row["note"] for row in expected[80:120]])
                collection = self.command(f"update_{entity}_member", {"id": collection["id"], "expected_revision": 2,
                                                                       "position": 120, "note": "Corrected off-page"})
                expected[120]["note"] = "Corrected off-page"
                extra = {"target_id": targets[125]["id"], "note": "Inserted off-page"}
                collection = self.command(f"insert_{entity}_member", {"id": collection["id"], "expected_revision": 3,
                                                                       "position": 121, "member": extra})
                expected.insert(121, extra)
                collection = self.command(f"move_{entity}_member", {"id": collection["id"], "expected_revision": 4,
                                                                     "position": 121, "to_position": 0})
                expected.insert(0, expected.pop(121))
                collection = self.command(f"remove_{entity}_member", {"id": collection["id"], "expected_revision": 5,
                                                                       "position": 1})
                expected.pop(1)
                full = self.tracking.collections(entity, collection["id"], limit=200)
                self.assertEqual([{key: row[key] for key in ("target_id", "note")} for row in full["members"]], expected)
                self.assertEqual([row["position"] for row in full["members"]], list(range(125)))
                self.assert_error(409, f"remove_{entity}_member", {"id": collection["id"], "expected_revision": 5, "position": 0})
                self.assert_error(422, f"insert_{entity}_member", {"id": collection["id"], "expected_revision": 6, "member": extra})
                self.assertEqual(self.tracking.collections(entity, collection["id"], limit=200), full)

    def test_bad_values_and_unknown_references_leave_no_receipt_or_partial_record(self):
        _, target = self.add_item()
        cycle = self.cycle(target, total=100)
        before = self.sql_count("tracking_receipts")
        bad = [
            ("create_checkpoint", {"cycle_id": cycle["id"], "amount": -1}),
            ("create_checkpoint", {"cycle_id": cycle["id"], "amount": True}),
            ("create_checkpoint", {"cycle_id": cycle["id"], "amount": 101}),
            ("create_cycle", {"target_id": target["id"], "unit": "session"}),
            ("create_entry", {"target_id": target["id"], "duration_seconds": -1}),
            ("create_entry", {"target_id": target["id"], "unrecognized": True}),
        ]
        for operation, payload in bad:
            with self.subTest(operation=operation, payload=payload):
                self.assert_error(422, operation, payload)
        self.assert_error(404, "create_entry", {"target_id": str(uuid4())})
        self.assertEqual(self.sql_count("tracking_checkpoints"), 0)
        self.assertEqual(self.sql_count("tracking_entries"), 0)
        self.assertEqual(self.sql_count("tracking_receipts"), before)

    def test_nested_or_falsey_reference_values_are_rejected_without_poisoning_records(self):
        _, target = self.add_item()
        cycle = self.cycle(target)
        collection = self.command('create_list', {'name': 'Reference validation'})
        before = self.sql_count('tracking_receipts')
        for invalid in ([], {}, False, ''):
            with self.subTest(reference=invalid):
                self.assert_error(404, 'create_entry', {'target_id': target['id'], 'component_id': invalid})
                self.assert_error(404, 'set_list_members', {'id': collection['id'], 'expected_revision': 1,
                    'members': [{'target_id': target['id'], 'component_id': invalid}]})
                self.assert_error(422, 'bulk_complete', {'cycle_id': cycle['id'], 'component_ids': [invalid]})
        _, unused = self.add_item('Unused interpretation')
        self.assert_error(422, 'set_profile', {'target_id': unused['id'], 'expected_revision': 1, 'profile_id': {}})
        self.assertEqual(self.sql_count('tracking_receipts'), before)
        self.assertEqual(self.tracking.collections('list', collection['id'])['total'], 0)
        self.assertEqual(self.tracking.history()['total'], 0)

    def test_database_copy_and_export_preserve_identity_history_deletions_and_observations(self):
        _, target = self.add_item(read_it=True, reading_dates='["2024-02-03"]', series="Legacy series", issue_no="IV", rating=4)
        cycle = self.cycle(target, total=100)
        self.checkpoint(cycle, 50)
        entry = self.entry(target, note="Keep deleted observation")
        self.command("delete_entry", {"id": entry["id"], "expected_revision": 1})
        collection = self.command("create_list", {"name": "Saved"})
        self.command("set_list_members", {"id": collection["id"], "expected_revision": 1,
                                          "members": [{"target_id": target["id"], "note": "Preserve"}]})
        exported = self.tracking.export()
        self.assertEqual(exported["catalog_id"], self.tracking.catalog_id)
        self.assertEqual(exported["schema_version"], SCHEMA_VERSION)
        self.assertEqual(len(exported["tables"]["tracking_entries"]), 2)
        self.assertEqual(sum(bool(row["deleted_at"]) for row in exported["tables"]["tracking_entries"]), 1)
        observations = {row["field"]: json.loads(row["raw_json"]) for row in exported["tables"]["tracking_observations"]}
        self.assertEqual(observations["reading_dates"], '["2024-02-03"]')
        self.assertEqual(observations["rating"], 4)
        json.dumps(exported, allow_nan=False)
        restored_path = str(Path(self.directory.name) / "restored.db")
        with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(restored_path)) as destination:
            source.backup(destination)
        restored_items = SQLiteItemRepository(restored_path)
        try:
            restored = SQLiteTrackingRepository(restored_path)
            self.assertEqual(restored.catalog_id, self.tracking.catalog_id)
            self.assertEqual(restored.export()["tables"], exported["tables"])
            self.assertEqual(restored.history()["total"], 1)
            self.assertEqual(restored.cycle_detail(cycle["id"])["progress"]["amount"], 50)
        finally:
            restored_items.engine.dispose()

    def test_existing_backup_package_engine_roundtrips_tracking_and_receipts(self):
        _, target = self.add_item(read_it=True)
        cycle = self.cycle(target, total=200)
        self.checkpoint(cycle, 75)
        expected = self.tracking.export()["tables"]
        media = Path(self.directory.name) / "media"
        media.mkdir()
        (media / "cover.txt").write_text("Fixture cover", encoding="utf-8")
        package = Path(self.directory.name) / "snapshot.mcbackup"
        create_backup(Path(self.path), media, package)
        verify_backup(package)
        destination = Path(self.directory.name) / "isolated-restore"
        restore_backup(package, destination)
        restored = SQLiteTrackingRepository(destination / "library.db")
        self.assertEqual(restored.catalog_id, self.tracking.catalog_id)
        self.assertEqual(restored.export()["tables"], expected)
        self.assertEqual(restored.cycle_detail(cycle["id"])["progress"]["amount"], 75)
        self.assertEqual((destination / "media" / "cover.txt").read_text(encoding="utf-8"), "Fixture cover")
        with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(destination / "library.db")) as restored_db:
            self.assertEqual(source.execute("SELECT * FROM tracking_receipts ORDER BY request_id").fetchall(),
                             restored_db.execute("SELECT * FROM tracking_receipts ORDER BY request_id").fetchall())


class PersonalTrackingMigrationTests(unittest.TestCase):
    def setUp(self):
        self.directory = fixture_directory("legacy-")
        self.path = str(Path(self.directory.name) / "old-catalog.db")
        # This is an actual pre-tracking catalog: inventory schema and data exist
        # before any tracking DDL, triggers or migration ledger are installed.
        with patch("infrastructure.tracking_schema.install_tracking"):
            self.items = SQLiteItemRepository(self.path)

    def tearDown(self):
        self.items.engine.dispose()
        self.directory.cleanup()

    def test_legacy_migration_retains_raw_values_partial_dates_and_runs_once(self):
        dates = '["2021-02-03","2022-04","2023"]'
        dated = self.items.create(MediaItemCreate(title="Dates", read_it=True, reading_dates=dates, series="Series", issue_no="2", rating=5))
        undated = self.items.create(MediaItemCreate(title="Unknown", read_it=True))
        malformed = self.items.create(MediaItemCreate(title="Review", read_it=True, reading_dates='["03/04/2022"]'))
        install_tracking(self.items.engine)
        tracking = SQLiteTrackingRepository(self.path)
        migrated = tracking.detail(item_id=dated.id)
        self.assertEqual({row["occurred"]["value"]: row["occurred"]["precision"] for row in migrated["entries"]},
                         {"2021-02-03": "day", "2022-04": "month", "2023": "year"})
        self.assertEqual(len(tracking.detail(item_id=undated.id)["entries"]), 1)
        review = tracking.detail(item_id=malformed.id)
        self.assertEqual(review["entries"][0]["occurred"], usage())
        self.assertEqual(next(row for row in review["legacy"] if row["field"] == "reading_dates")["status"], "review")
        self.assertEqual(self.items.get_by_id(dated.id).reading_dates, dates)
        self.assertEqual(self.items.get_by_id(dated.id).rating, 5)
        before = tracking.export()["tables"]
        install_tracking(self.items.engine)
        self.assertEqual(SQLiteTrackingRepository(self.path).export()["tables"], before)

    def test_duplicate_legacy_dates_require_review_instead_of_inventing_two_confirmed_rereads(self):
        item = self.items.create(MediaItemCreate(title="Ambiguous duplicate", read_it=True,
                                                reading_dates='["2024-01-02","2024-01-02"]'))
        install_tracking(self.items.engine)
        tracking = SQLiteTrackingRepository(self.path)
        detail = tracking.detail(item_id=item.id)
        observation = next(row for row in detail["legacy"] if row["field"] == "reading_dates")
        self.assertEqual(observation["status"], "review")
        self.assertLessEqual(len([row for row in detail["entries"] if row["occurred"]["precision"] != "unknown"]), 1)

    def test_additive_schema_failure_rolls_back_ddl_and_leaves_existing_inventory_intact(self):
        item = self.items.create(MediaItemCreate(title="Survives failed migration", rating=4))
        # A conflicting table encountered after several CREATE statements forces
        # SQLite's actual DDL transaction to fail; none of those statements may leak.
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("CREATE TABLE tracking_components (owner_fixture TEXT)")
            db.commit()
        with self.assertRaises(sqlite3.OperationalError):
            install_tracking(self.items.engine)
        with closing(sqlite3.connect(self.path)) as db:
            names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE name LIKE 'tracking_%'")}
            self.assertEqual(names, {"tracking_components"})
            db.execute("DROP TABLE tracking_components")
            db.commit()
        self.assertEqual(self.items.get_by_id(item.id).title, "Survives failed migration")
        install_tracking(self.items.engine)
        self.assertEqual(SQLiteTrackingRepository(self.path).detail(item_id=item.id)["target"]["title"], item.title)

    def test_future_registered_profile_uses_existing_schema_without_inventory_taxonomy_change(self):
        item = self.items.create(MediaItemCreate(title="Future feed"))
        # Imported future media can be retained in SQLite even before the normal
        # inventory create model knows its taxonomy; registration grants tracking.
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("UPDATE media_items SET media_type='podcast_fixture' WHERE id=?", (item.id,))
            db.commit()
        register_profile("podcast_fixture", {"id": "podcast_fixture", "label": "Future podcast",
                         "allowed_units": ["episode", "second"], "component_kinds": ["episode"],
                         "can_track": True, "can_complete": True, "recurring": False})
        install_tracking(self.items.engine)
        tracking = SQLiteTrackingRepository(self.path)
        target = tracking.detail(item_id=item.id)["target"]
        self.assertEqual(target["profile"]["id"], "podcast_fixture")
        result = tracking.command(str(uuid4()), tracking.catalog_id, "create_cycle",
                                  {"target_id": target["id"], "unit": "episode"})["result"]
        self.assertEqual(result["unit"], "episode")

    def test_existing_music_disc_track_structure_is_reused_without_inventing_plays(self):
        item = self.items.create(MediaItemCreate(title="Known release", media_type="music"))
        raw = json.dumps([{"disc": 1, "track": 1, "title": "First", "length_seconds": 180},
                          {"disc": 1, "track": 3, "title": "", "length_seconds": None},
                          {"disc": 2, "track": 1, "title": "Second disc", "length_seconds": 240}])
        self.items.set_item_metadata(item.id, {"tracks_json": raw, "track_count": 99})
        install_tracking(self.items.engine)
        tracking = SQLiteTrackingRepository(self.path)
        detail = tracking.detail(item_id=item.id)
        discs = [component for component in detail["components"] if component["kind"] == "disc"]
        tracks = [component for component in detail["components"] if component["kind"] == "track"]
        self.assertEqual(len(discs), 2)
        self.assertEqual(len(tracks), 3)
        self.assertEqual([component["title"] for component in tracks], ["First", "Track 3", "Second disc"])
        self.assertEqual([component["duration_seconds"] for component in tracks], [180, None, 240])
        self.assertTrue(all(component["parent_id"] in {disc["id"] for disc in discs} for component in tracks))
        self.assertEqual(detail["entries"], [])
        self.assertEqual(detail["cycles"], [])
        self.assertEqual(tracking.history()["total"], 0)
        self.assertEqual(self.items.get_item_metadata(item.id)["tracks_json"], raw)
        before = tracking.export()["tables"]
        self.assertEqual(SQLiteTrackingRepository(self.path).export()["tables"], before)

    def test_ambiguous_music_track_identity_is_preserved_for_review_without_partial_components(self):
        item = self.items.create(MediaItemCreate(title="Duplicate identities", media_type="music"))
        raw = json.dumps([{"disc": 1, "track": 1, "title": "First", "length_seconds": 60},
                          {"disc": 1, "track": 1, "title": "Ambiguous", "length_seconds": 70}])
        self.items.set_item_metadata(item.id, {"tracks_json": raw})
        install_tracking(self.items.engine)
        detail = SQLiteTrackingRepository(self.path).detail(item_id=item.id)
        self.assertEqual(detail["components"], [])
        self.assertEqual(detail["entries"], [])
        observation = next(row for row in detail["legacy"] if row["field"] == "tracks_json")
        self.assertEqual(observation["status"], "review")
        self.assertEqual(observation["raw"], raw)


class PersonalTrackingApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = "tracking isolated owner password"
        cls.password_hash = hash_password(cls.password)

    def setUp(self):
        self.directory = fixture_directory("api-")
        self.path = str(Path(self.directory.name) / "catalog.db")
        self.items = SQLiteItemRepository(self.path)
        self.active_items = self.items
        self.item = self.items.create(MediaItemCreate(title="API fixture"))
        self.tracking = SQLiteTrackingRepository(self.path)
        self.target = self.tracking.detail(item_id=self.item.id)["target"]
        self.app = FastAPI()
        self.app.state.personal_tracking = 1
        install_owner_auth(self.app, OwnerAuth(self.password_hash))
        self.app.include_router(create_tracking_router(lambda: self.active_items))
        self.client = TestClient(self.app, base_url="https://catalog.example.test")

    def tearDown(self):
        self.client.close()
        self.items.engine.dispose()
        self.directory.cleanup()

    def login(self, client="native"):
        response = self.client.post("/api/auth/login", headers={"Origin": "https://catalog.example.test"},
                                    json={"password": self.password, "client": client})
        self.assertEqual(response.status_code, 200)
        return response.json()

    def headers(self):
        return {"Authorization": "Bearer " + self.login()["token"]}

    def body(self, operation="create_entry", payload=None):
        return {"request_id": str(uuid4()), "catalog_id": self.tracking.catalog_id, "operation": operation,
                "payload": payload if payload is not None else {"target_id": self.target["id"], "kind": "completed"}}

    def test_owner_auth_covers_all_new_routes_and_exposes_only_capability_publicly(self):
        paths = ("info", "targets", f"items/{self.item.id}", f"targets/{self.target['id']}",
                 f"targets/{self.target['id']}/components", "history", "progress",
                 "cycles/unknown", "cycles/unknown/checkpoints", "lists", "lists/unknown", "groups", "groups/unknown", "export")
        for path in paths:
            with self.subTest(path=path):
                response = self.client.get("/api/tracking/" + path)
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.client.post("/api/tracking/commands", json=self.body()).status_code, 401)
        public = self.client.get("/api/server-info").json()
        self.assertEqual(public["personal_tracking"], 1)
        self.assertNotIn("catalog_id", public)
        headers = self.headers()
        self.assertEqual(self.client.get("/api/tracking/info", headers=headers).json()["catalog_id"], self.tracking.catalog_id)
        exported = self.client.get("/api/tracking/export", headers=headers)
        self.assertEqual(exported.status_code, 200)
        self.assertIn("attachment", exported.headers["content-disposition"])

    def test_web_cookie_mutation_requires_same_origin(self):
        self.login("web")
        body = self.body()
        self.assertEqual(self.client.post("/api/tracking/commands", json=body).status_code, 403)
        self.assertEqual(self.client.post("/api/tracking/commands", headers={"Origin": "https://untrusted.example"}, json=body).status_code, 403)
        saved = self.client.post("/api/tracking/commands", headers={"Origin": "https://catalog.example.test"}, json=body)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(self.tracking.history()["total"], 1)

    def test_api_validation_bounds_body_size_and_conflicts_are_explicit(self):
        headers = self.headers()
        for path in ("targets?limit=0", "history?limit=201", "progress?offset=-1", "targets?offset=1000001",
                     "history?dated=ambiguous", "history?date_from=2025-02-29", "progress?status=unknown"):
            with self.subTest(path=path):
                self.assertEqual(self.client.get("/api/tracking/" + path, headers=headers).status_code, 422)
        self.assertEqual(self.client.get("/api/tracking/targets/unknown", headers=headers).status_code, 404)
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, content="{broken").status_code, 422)
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json={**self.body(), "unexpected": True}).status_code, 422)
        oversized = self.body(payload={"target_id": self.target["id"], "note": "x" * 270000})
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=oversized).status_code, 413)
        body = self.body()
        first = self.client.post("/api/tracking/commands", headers=headers, json=body)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=body).json(), first.json())
        changed = {**body, "payload": {**body["payload"], "note": "Different body"}}
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=changed).status_code, 409)
        entry = first.json()["result"]
        stale = self.body("update_entry", {"id": entry["id"], "expected_revision": 0, "note": "Stale"})
        self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=stale).status_code, 409)

    def test_explicit_malformed_dates_are_rejected_instead_of_silently_recorded_as_unknown(self):
        headers = self.headers()
        for invalid in ([], "", False, 0):
            with self.subTest(occurred=invalid):
                body = self.body(payload={"target_id": self.target["id"], "occurred": invalid})
                self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=body).status_code, 422)
        self.assertEqual(self.tracking.history()["total"], 0)

    def test_malformed_falsy_component_parent_references_cannot_poison_progress_reads(self):
        headers = self.headers()
        created = self.client.post("/api/tracking/commands", headers=headers,
                                   json=self.body("create_cycle", {"target_id": self.target["id"], "unit": "page"}))
        self.assertEqual(created.status_code, 200)
        cycle = created.json()["result"]
        for invalid in ([], {}, False, 0, ""):
            with self.subTest(parent_id=invalid):
                body = self.body("create_component", {"target_id": self.target["id"], "kind": "chapter",
                                                       "title": "Invalid reference", "parent_id": invalid})
                self.assertEqual(self.client.post("/api/tracking/commands", headers=headers, json=body).status_code, 422)
        self.assertEqual(self.tracking.detail(self.target["id"])["components"], [])
        self.assertEqual(self.client.get("/api/tracking/progress", headers=headers).status_code, 200)
        self.assertEqual(self.client.get("/api/tracking/cycles/" + cycle["id"], headers=headers).status_code, 200)

    def test_catalog_switch_race_rejects_old_command_without_writing_either_catalog(self):
        headers = self.headers()
        old_command = self.body()
        other_path = str(Path(self.directory.name) / "another-catalog.db")
        other = SQLiteItemRepository(other_path)
        try:
            other_tracking = SQLiteTrackingRepository(other_path)
            self.assertNotEqual(other_tracking.catalog_id, self.tracking.catalog_id)
            self.active_items = other
            response = self.client.post("/api/tracking/commands", headers=headers, json=old_command)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(other_tracking.history()["total"], 0)
            self.assertEqual(self.tracking.history()["total"], 0)
            self.assertEqual(self.client.get("/api/tracking/info", headers=headers).json()["catalog_id"], other_tracking.catalog_id)
        finally:
            self.active_items = self.items
            other.engine.dispose()

    def test_actual_openapi_mcp_bridge_preserves_read_write_boundary_and_exact_retry(self):
        token = self.login()["token"]
        schema = self.app.openapi()
        read_id = schema["paths"]["/api/tracking/history"]["get"]["operationId"]
        write_id = schema["paths"]["/api/tracking/commands"]["post"]["operationId"]
        body = self.body()

        async def verify():
            adapter = CatalogAdapter("https://catalog.example.test", token,
                                     transport=httpx.ASGITransport(app=self.app))
            try:
                discovered = await adapter.discover(search="tracking", limit=100)
                ids = {operation["operationId"] for operation in discovered["operations"]}
                self.assertIn(read_id, ids)
                self.assertIn(write_id, ids)
                self.assertFalse((await adapter.call(write_id, read_only=True, body=body))["ok"])
                self.assertFalse((await adapter.call(read_id, read_only=False))["ok"])
                self.assertEqual(self.tracking.history()["total"], 0)
                saved = await adapter.call(write_id, read_only=False, body=body)
                self.assertTrue(saved["ok"], saved)
                self.assertEqual(saved["status"], 200)
                replay = await adapter.call(write_id, read_only=False, body=body)
                self.assertEqual(saved, replay)
                history = await adapter.call(read_id, read_only=True)
                self.assertEqual(history["data"]["total"], 1)
            finally:
                await adapter.close()

        asyncio.run(verify())


if __name__ == "__main__":
    unittest.main()
