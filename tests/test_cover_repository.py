import hashlib
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from PIL import Image, PngImagePlugin
from sqlalchemy import event

from domain.cover_assets import CoverError, CoverSelection, CoverUploadOptions
from domain.models import MediaItemCreate, MediaItemUpdate
from infrastructure.catalog_backup import create_backup, restore_backup, verify_backup
from infrastructure.cover_repository import CoverRepository
from infrastructure.cover_validation import validate_cover
from infrastructure.models import CoverAssetModel, CoverOperationModel, MediaItemModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository


class CoverRepositoryTests(unittest.TestCase):
    def setUp(self):
        build = Path(__file__).resolve().parents[1] / ".build"
        build.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=build)
        self.root = Path(self.temp.name)
        self.db_path = self.root / "library.db"
        self.media = self.root / "media"
        self.repo = SQLiteItemRepository(str(self.db_path))
        self.covers = CoverRepository(self.repo, self.media)
        self.item = self.repo.create(MediaItemCreate(title="Synthetic Cover Game", media_type="game"))
        self.data = self.image("red")

    def tearDown(self):
        self.repo.engine.dispose()
        self.temp.cleanup()

    @staticmethod
    def image(color, image_format="PNG"):
        buffer = BytesIO()
        info = PngImagePlugin.PngInfo()
        info.add_text("Source", "Synthetic preserved cover metadata árvíz")
        Image.new("RGB", (13, 19), color).save(buffer, format=image_format, pnginfo=info)
        return buffer.getvalue()

    def upload(self, data=None, options=None, request_id=None, item_id=None, principal="fixture-agent", allowed=None):
        data = self.data if data is None else data
        return self.covers.upload(item_id or self.item.id, data, validate_cover(data),
            options or CoverUploadOptions(), request_id or uuid4(), principal, allowed)

    def assert_error(self, status, code, function, *args, **kwargs):
        with self.assertRaises(CoverError) as caught:
            function(*args, **kwargs)
        self.assertEqual((caught.exception.status, caught.exception.code), (status, code))

    def raw_covers(self):
        with self.repo.SessionLocal() as db:
            return db.get(MediaItemModel, self.item.id).covers

    def selection(self, position):
        state = self.covers.list(self.item.id)
        return CoverSelection(expected_revision=state.revision, position=position,
                              cover_id=state.covers[position].id)

    def test_action_rechecks_type_principal_and_deleted_item_identity(self):
        self.upload()
        key = uuid4()
        args = (self.item.id, "primary", self.selection(0), key)
        for principal in ("one", "two"):
            self.assertFalse(self.covers.apply_action(*args, principal, {"game"}).replayed)
        self.covers.preflight(self.item.id, {"game"})
        self.repo.update_media_type(self.item.id, "movie")
        for principal in ("one", "new"):
            self.assert_error(403, "media_type_forbidden", self.covers.apply_action, *args, principal, {"game"})
        self.assertTrue(self.repo.delete(self.item.id))
        replacement = self.repo.create(MediaItemCreate(title="Reused integer", media_type="game"))
        self.assertEqual(replacement.id, self.item.id)
        self.assert_error(410, "cover_detached", self.covers.apply_action, *args, "one", {"game"})

    def test_concurrent_unlink_retries_remove_one_occurrence(self):
        self.repo.update(self.item.id, MediaItemUpdate(covers='["a.png","a.png","a.png"]'))
        args = (self.item.id, "unlink", self.selection(1), uuid4(), "fixture-agent")
        ready = threading.Barrier(4)

        def unlink(_):
            ready.wait(timeout=10)
            return self.covers.apply_action(*args)

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(unlink, range(4)))
        self.assertEqual(sum(result.replayed for result in results), 3)
        self.assertEqual(len({result.revision for result in results}), 1)
        self.assertEqual(json.loads(self.raw_covers()), ["a.png", "a.png"])

    def test_first_delivery_after_id_reuse_rejects_empty_and_identical_legacy_lists(self):
        for raw in (None, '["a.png","b.png"]'):
            self.repo.update(self.item.id, MediaItemUpdate(covers=raw))
            state = self.covers.list(self.item.id)
            selected = self.selection(1) if raw else None
            self.assertTrue(self.repo.delete(self.item.id))
            replacement = self.repo.create(MediaItemCreate(title=self.item.title, media_type="game", covers=raw))
            self.assertEqual(replacement.id, self.item.id)
            actual = self.covers.list(self.item.id)
            self.assertEqual(state.covers, actual.covers)
            self.assertNotEqual(state.item_instance, actual.item_instance)
            self.assertNotEqual(state.revision, actual.revision)
            for primary in (False, True):
                options = CoverUploadOptions(expected_revision=state.revision, replace_primary=primary)
                self.assert_error(409, "cover_revision_conflict", self.upload, options=options)
            if selected:
                for action in ("primary", "unlink"):
                    self.assert_error(409, "cover_revision_conflict", self.covers.apply_action,
                                      self.item.id, action, selected, uuid4(), "fixture-agent")
            self.assertEqual(self.raw_covers(), raw)
            self.assertFalse(self.media.exists())

    def test_existing_catalog_backfills_once_and_gets_do_not_write(self):
        receipt = self.upload()
        original = self.raw_covers()
        self.repo.engine.dispose()
        with closing(sqlite3.connect(self.db_path)) as db:
            db.executescript("DROP TRIGGER item_instance_insert; DROP TABLE item_instances;")
        self.repo = SQLiteItemRepository(str(self.db_path))
        self.covers = CoverRepository(self.repo, self.media)
        with closing(sqlite3.connect(self.db_path)) as db:
            before = db.execute("PRAGMA data_version").fetchone()
            state = self.covers.list(self.item.id)
            self.assertRegex(state.item_instance, "^[a-f0-9]{32}$")
            self.assertEqual(self.repo.get_by_id(self.item.id).item_instance, state.item_instance)
            self.assertEqual(self.raw_covers(), original)
            self.assertEqual(self.covers.list(self.item.id), state)
            self.assertEqual(db.execute("PRAGMA data_version").fetchone(), before)
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(str(self.db_path))
        self.covers = CoverRepository(self.repo, self.media)
        self.assertEqual(self.covers.list(self.item.id), state)
        self.assertEqual(self.covers.receipt(self.item.id, receipt.request_id, "fixture-agent").asset_id,
                         receipt.asset_id)

    def test_failed_unlink_commit_rolls_back_receipt_and_tombstones(self):
        receipt = self.upload()
        args = (self.item.id, "unlink", self.selection(0), uuid4(), "fixture-agent")
        with patch.object(self.repo.SessionLocal.class_, "commit", side_effect=RuntimeError("test")):
            self.assert_error(500, "cover_save_failed", self.covers.apply_action, *args)
        self.assertEqual(self.covers.content(self.item.id, str(receipt.asset_id)), (self.data, "image/png"))
        self.assertEqual(self.covers.receipt(self.item.id, receipt.request_id, "fixture-agent").asset_id,
                         receipt.asset_id)
        self.assertFalse(self.covers.apply_action(*args).replayed)

    def test_append_preserves_legacy_strings_objects_order_and_bytes(self):
        legacy = ["covers/legacy.jpg", {"path": "covers/legacy.png", "caption": "Kept", "unknown": [1, False]}]
        raw = json.dumps(legacy, indent=3)
        self.repo.update(self.item.id, MediaItemUpdate(covers=raw))
        receipt = self.upload(options=CoverUploadOptions(source_reference="Fixture!A2"), allowed={"game"})
        self.assertEqual(json.loads(self.raw_covers()), [*legacy, receipt.path])
        self.assertEqual((self.media / receipt.path).read_bytes(), self.data)
        self.assertEqual(self.covers.content(self.item.id, str(receipt.asset_id), {"game"}), (self.data, "image/png"))
        listed = self.covers.list(self.item.id, {"game"})
        self.assertEqual(listed.item_instance, self.item.item_instance)
        self.assertRegex(listed.revision, "^[a-f0-9]{64}$")
        self.assertEqual([cover.path for cover in listed.covers], [*map(lambda entry: entry if isinstance(entry, str) else entry["path"], legacy), receipt.path])
        self.assertEqual(listed.covers[0].id, "legacy-" + hashlib.sha256(legacy[0].encode()).hexdigest())
        self.assertTrue(listed.covers[0].is_primary)
        self.assertEqual(listed.covers[2].source_reference, "Fixture!A2")
        self.assertEqual(listed.covers[2].content_url, f"/api/items/{self.item.id}/covers/{receipt.asset_id}/content")

    def test_legacy_content_is_item_linked_and_detects_actual_image_type(self):
        directory = self.media / "covers"
        directory.mkdir(parents=True)
        (directory / "wrong-extension.jpg").write_bytes(self.data)
        self.repo.update(self.item.id, MediaItemUpdate(covers='[{"path":"covers/wrong-extension.jpg","caption":"Original"}]'))
        listed = self.covers.list(self.item.id)
        self.assertEqual(self.covers.content(self.item.id, listed.covers[0].id), (self.data, "image/png"))
        other = self.repo.create(MediaItemCreate(title="Other", media_type="game"))
        self.assert_error(404, "cover_not_found", self.covers.content, other.id, listed.covers[0].id)

    def test_malformed_existing_state_is_not_overwritten(self):
        for raw in ('{"path":"covers/a.png"}', '[null]', '[{"url":"covers/a.png"}]', 'broken'):
            with self.repo.SessionLocal() as db:
                db.get(MediaItemModel, self.item.id).covers = raw
                db.commit()
            self.assert_error(409, "invalid_cover_state", self.upload)
            self.assertEqual(self.raw_covers(), raw)
        self.assertFalse(self.media.exists())

    def test_primary_revision_preserves_prior_covers_and_replay_does_not_reapply(self):
        first = self.upload()
        revision = self.covers.list(self.item.id).revision
        key = uuid4()
        options = CoverUploadOptions(replace_primary=True, expected_revision=revision)
        promoted = self.upload(self.image("blue"), options, key)
        self.assertEqual(json.loads(self.raw_covers()), [promoted.path, first.path])
        self.repo.update(self.item.id, MediaItemUpdate(covers=json.dumps([first.path, promoted.path])))
        before = self.raw_covers()
        self.assertTrue(self.upload(self.image("blue"), options, key).replayed)
        self.assertEqual(self.raw_covers(), before)
        self.assert_error(409, "cover_revision_conflict", self.upload, self.image("green"), options)
        self.assertEqual(self.raw_covers(), before)

    def test_replay_conflicts_restart_and_principal_isolation(self):
        key = uuid4()
        receipt = self.upload(request_id=key)
        self.repo.engine.dispose()
        self.repo = SQLiteItemRepository(str(self.db_path))
        self.covers = CoverRepository(self.repo, self.media)
        self.assertTrue(self.upload(request_id=key).replayed)
        self.assertEqual(self.covers.receipt(self.item.id, key, "fixture-agent").asset_id, receipt.asset_id)
        self.assert_error(409, "idempotency_conflict", self.upload, self.image("blue"), request_id=key)
        self.assert_error(409, "idempotency_conflict", self.upload, options=CoverUploadOptions(source_reference="Changed"), request_id=key)
        other = self.repo.create(MediaItemCreate(title="Other", media_type="game"))
        self.assert_error(409, "idempotency_conflict", self.upload, request_id=key, item_id=other.id)
        self.assert_error(404, "cover_request_not_found", self.covers.receipt, self.item.id, key, "other-agent")
        self.assertFalse(self.upload(request_id=key, principal="other-agent").replayed)
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(CoverAssetModel).count(), 1)
            self.assertEqual(db.query(CoverOperationModel).count(), 2)

    def test_dedup_retains_first_source_and_existing_json_metadata(self):
        first = self.upload(options=CoverUploadOptions(source_reference="Original source"))
        entry = {"path": first.path, "caption": "Reviewed caption"}
        raw = json.dumps([entry], indent=4)
        self.repo.update(self.item.id, MediaItemUpdate(covers=raw))
        second = self.upload(options=CoverUploadOptions(source_reference="Second source"))
        self.assertEqual(first.asset_id, second.asset_id)
        self.assertEqual(self.raw_covers(), raw)
        self.assertEqual(self.covers.list(self.item.id).covers[0].source_reference, "Original source")
        self.assertEqual(len(list((self.media / "covers").iterdir())), 1)

    def test_deleted_item_and_integer_id_reuse_never_resurrect_receipt(self):
        key = uuid4()
        receipt = self.upload(request_id=key)
        self.assertTrue(self.repo.delete(self.item.id))
        replacement = self.repo.create(MediaItemCreate(title="Reused integer", media_type="game"))
        self.assertEqual(replacement.id, self.item.id)
        self.assert_error(410, "cover_detached", self.upload, request_id=key)
        self.assert_error(410, "cover_detached", self.covers.receipt, self.item.id, key, "fixture-agent")
        self.assert_error(410, "cover_detached", self.covers.content, self.item.id, str(receipt.asset_id))
        self.assertIsNone(self.repo.get_by_id(replacement.id).covers)
        self.assertEqual(self.covers.list(replacement.id).covers, [])
        self.assertEqual((self.media / receipt.path).read_bytes(), self.data)

    def test_detachment_is_a_tombstone_even_after_manual_path_reattachment(self):
        key = uuid4()
        receipt = self.upload(request_id=key)
        self.repo.update(self.item.id, MediaItemUpdate(covers="[]"))
        self.repo.update(self.item.id, MediaItemUpdate(covers=json.dumps([receipt.path])))
        self.assert_error(410, "cover_detached", self.covers.receipt, self.item.id, key, "fixture-agent")
        self.assert_error(410, "cover_detached", self.covers.content, self.item.id, str(receipt.asset_id))
        self.assert_error(410, "cover_detached", self.upload, request_id=key)
        legacy_id = "legacy-" + hashlib.sha256(receipt.path.encode()).hexdigest()
        self.assert_error(404, "cover_not_found", self.covers.content, self.item.id, legacy_id)

    def test_managed_path_copied_to_another_item_is_not_legacy_content(self):
        receipt = self.upload()
        other = self.repo.create(MediaItemCreate(title="Another item", media_type="game", covers=json.dumps([receipt.path])))
        self.assert_error(410, "cover_detached", self.covers.list, other.id)
        self.assert_error(404, "cover_not_found", self.covers.content, other.id, str(receipt.asset_id))
        legacy_id = "legacy-" + hashlib.sha256(receipt.path.encode()).hexdigest()
        self.assert_error(404, "cover_not_found", self.covers.content, other.id, legacy_id)

    def test_unknown_scoped_path_never_falls_back_to_legacy_content(self):
        path = f"covers/scoped-{uuid4()}.png"
        (self.media / "covers").mkdir(parents=True)
        (self.media / path).write_bytes(self.data)
        self.repo.update(self.item.id, MediaItemUpdate(covers=json.dumps([path])))
        self.assert_error(409, "cover_unavailable", self.covers.list, self.item.id)
        self.assert_error(409, "cover_unavailable", self.upload)
        legacy_id = "legacy-" + hashlib.sha256(path.encode()).hexdigest()
        self.assert_error(404, "cover_not_found", self.covers.content, self.item.id, legacy_id)

    def test_actual_type_scope_is_rechecked_after_preflight_and_for_receipts(self):
        self.covers.preflight(self.item.id, {"game"})
        key = uuid4()
        receipt = self.upload(request_id=key, allowed={"game"})
        self.repo.update_media_type(self.item.id, "movie")
        for function, args in ((self.covers.preflight, (self.item.id, {"game"})),
                               (self.covers.list, (self.item.id, {"game"})),
                               (self.covers.content, (self.item.id, str(receipt.asset_id), {"game"})),
                               (self.covers.receipt, (self.item.id, key, "fixture-agent", {"game"}))):
            self.assert_error(403, "media_type_forbidden", function, *args)
        self.assert_error(403, "media_type_forbidden", self.upload, allowed={"game"})
        self.assertEqual(len(self.covers.list(self.item.id, {"movie"}).covers), 1)
        self.repo.delete(self.item.id)
        self.assert_error(403, "media_type_forbidden", self.covers.receipt, self.item.id, key, "fixture-agent", {"game"})
        self.assert_error(410, "cover_detached", self.covers.receipt, self.item.id, key, "fixture-agent", {"movie"})

    def test_detachment_receipt_uses_type_at_detachment(self):
        key = uuid4()
        self.upload(request_id=key, allowed={"game"})
        self.repo.update(self.item.id, MediaItemUpdate(media_type="movie", covers="[]"))
        self.assert_error(403, "media_type_forbidden", self.covers.receipt,
                          self.item.id, key, "fixture-agent", {"game"})
        self.assert_error(410, "cover_detached", self.covers.receipt,
                          self.item.id, key, "fixture-agent", {"movie"})

    def test_missing_changed_and_unsafe_cover_files_fail_safely(self):
        receipt = self.upload()
        location = self.media / receipt.path
        location.write_bytes(self.image("blue"))
        self.assert_error(409, "cover_changed", self.covers.content, self.item.id, str(receipt.asset_id))
        location.unlink()
        self.assert_error(409, "cover_unavailable", self.covers.content, self.item.id, str(receipt.asset_id))
        for path in ("../outside.png", "/absolute.png", "C:/outside.png", "covers/../outside.png", "covers\\outside.png"):
            self.repo.update(self.item.id, MediaItemUpdate(covers=json.dumps([path])))
            self.assert_error(409, "unsafe_cover_path", self.covers.list, self.item.id)
            self.assert_error(409, "unsafe_cover_path", self.upload)

    def test_filesystem_symlink_is_rejected_if_supported(self):
        self.media.mkdir()
        outside = self.root / "outside"
        outside.mkdir()
        try:
            (self.media / "covers").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("Creating symlinks requires an unavailable Windows privilege")
        self.assert_error(409, "unsafe_cover_path", self.upload)
        self.assertEqual(list(outside.iterdir()), [])

    def test_failed_sql_commit_removes_only_the_new_upload_file(self):
        original = self.upload()

        def fail_commit(session):
            raise RuntimeError("Synthetic commit failure")

        event.listen(self.repo.SessionLocal.class_, "before_commit", fail_commit)
        try:
            self.assert_error(500, "cover_save_failed", self.upload, self.image("blue"))
        finally:
            event.remove(self.repo.SessionLocal.class_, "before_commit", fail_commit)
        self.assertEqual([path.name for path in (self.media / "covers").iterdir()], [Path(original.path).name])
        self.assertEqual(json.loads(self.raw_covers()), [original.path])
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(CoverAssetModel).count(), 1)
            self.assertEqual(db.query(CoverOperationModel).count(), 1)

    def test_partial_file_write_is_removed_when_fsync_fails(self):
        with patch("infrastructure.cover_repository.os.fsync", side_effect=OSError("Synthetic storage failure")):
            self.assert_error(500, "cover_save_failed", self.upload)
        self.assertEqual(list((self.media / "covers").iterdir()), [])
        self.assertIsNone(self.raw_covers())
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(CoverAssetModel).count(), 0)
            self.assertEqual(db.query(CoverOperationModel).count(), 0)

    def test_lost_acknowledgement_preserves_committed_bytes_receipt_and_later_edits(self):
        key = uuid4()
        options = CoverUploadOptions(replace_primary=True, expected_revision=self.covers.list(self.item.id).revision)
        original_commit = self.repo.SessionLocal.class_.commit

        def commit_then_lose_acknowledgement(session):
            original_commit(session)
            raise RuntimeError("Synthetic acknowledgement loss after successful commit")

        with patch.object(self.repo.SessionLocal.class_, "commit", commit_then_lose_acknowledgement):
            self.assert_error(500, "cover_save_failed", self.upload, options=options, request_id=key)

        recovered = self.covers.receipt(self.item.id, key, "fixture-agent")
        self.assertTrue(recovered.replayed)
        self.assertEqual((self.media / recovered.path).read_bytes(), self.data)
        self.assertEqual(self.covers.content(self.item.id, str(recovered.asset_id)), (self.data, "image/png"))
        later = self.upload(self.image("blue"))
        reviewed_order = json.dumps([later.path, recovered.path], indent=3)
        self.repo.update(self.item.id, MediaItemUpdate(covers=reviewed_order))

        replay = self.upload(options=options, request_id=key)
        self.assertTrue(replay.replayed)
        self.assertEqual(replay.asset_id, recovered.asset_id)
        self.assertEqual(self.raw_covers(), reviewed_order)
        self.assertEqual((self.media / recovered.path).read_bytes(), self.data)
        with self.repo.SessionLocal() as db:
            self.assertEqual(db.query(CoverAssetModel).count(), 2)
            self.assertEqual(db.query(CoverOperationModel).count(), 2)

    def test_list_and_content_work_while_another_connection_owns_write_reservation(self):
        receipt = self.upload()
        with closing(sqlite3.connect(self.db_path)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            try:
                self.assertEqual(len(self.covers.list(self.item.id).covers), 1)
                self.assertEqual(self.covers.content(self.item.id, str(receipt.asset_id)), (self.data, "image/png"))
            finally:
                writer.rollback()

    def test_concurrent_retries_have_one_asset_and_one_operation(self):
        key = uuid4()
        barrier = threading.Barrier(6)
        validated = validate_cover(self.data)

        def upload(_):
            barrier.wait()
            return self.covers.upload(self.item.id, self.data, validated, CoverUploadOptions(), key, "fixture-agent")

        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(upload, range(6)))
        self.assertEqual(len({result.asset_id for result in results}), 1)
        self.assertEqual(sum(not result.replayed for result in results), 1)
        self.assertEqual(len(self.covers.list(self.item.id).covers), 1)
        self.assertEqual(len(list((self.media / "covers").iterdir())), 1)

    def test_concurrent_primary_changes_cannot_silently_overwrite_each_other(self):
        self.upload()
        revision = self.covers.list(self.item.id).revision
        barrier = threading.Barrier(2)
        images = {color: self.image(color) for color in ("blue", "green")}
        validated = {color: validate_cover(data) for color, data in images.items()}

        def promote(color):
            barrier.wait()
            try:
                return self.covers.upload(self.item.id, images[color], validated[color],
                    CoverUploadOptions(replace_primary=True, expected_revision=revision), uuid4(), "fixture-agent")
            except CoverError as error:
                return error

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(promote, ("blue", "green")))
        failures = [result for result in results if isinstance(result, CoverError)]
        self.assertEqual([(error.status, error.code) for error in failures], [(409, "cover_revision_conflict")])
        self.assertEqual(len(self.covers.list(self.item.id).covers), 2)

    def test_backup_restore_preserves_bytes_and_durable_receipts(self):
        key = uuid4()
        receipt = self.upload(request_id=key)
        self.upload(self.image("green"))
        args = (self.item.id, "primary", self.selection(1), uuid4(), "fixture-agent")
        action = self.covers.apply_action(*args)
        package = self.root / "synthetic-backup.zip"
        create_backup(self.db_path, self.media, package)
        verify_backup(package)
        restored = self.root / "restored"
        restore_backup(package, restored)
        restored_repo = SQLiteItemRepository(str(restored / "library.db"))
        try:
            covers = CoverRepository(restored_repo, restored / "media")
            self.assertEqual(covers.list(self.item.id), self.covers.list(self.item.id))
            self.assertEqual(covers.content(self.item.id, str(receipt.asset_id)), (self.data, "image/png"))
            self.assertEqual(covers.receipt(self.item.id, key, "fixture-agent").asset_id, receipt.asset_id)
            self.assertEqual(covers.apply_action(*args), action.model_copy(update={"replayed": True}))
            with closing(sqlite3.connect(restored / "library.db")) as db:
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        finally:
            restored_repo.engine.dispose()


if __name__ == "__main__":
    unittest.main()
