import concurrent.futures
import io
import json
import socket
import struct
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

from api import book_photo as routes
from api.auth import OwnerAuth, hash_password, install_owner_auth
from domain.book_photo import PhotoSavePayload
from domain.models import MediaItemCreate
from infrastructure import public_cover
from infrastructure.book_photo_repository import BookPhotoRepository, normalize_isbn
from infrastructure.cover_comparison import compare_images, decode_image
from infrastructure.models import ItemMetadataModel, ItemPersonModel, MediaItemModel, PersonModel, PhotoSaveReceiptModel
from infrastructure.sqlite_item_repository import SQLiteItemRepository


def image_bytes(image=None):
    from PIL import Image
    image = image or Image.new("RGB", (160, 240), "steelblue")
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


def reviewed(**values):
    payload = {"item": {"title": "A reviewed book", "isbn": "9780140328721", "height": "21 cm"},
        "contributors": [{"name": "Test Author", "role_type": "author"}],
        "provenance": {"recognition": {"engine": "android-mlkit-latin", "raw_text": "observed text", "isbns": ["9780140328721"]},
            "source_result": {"title": "Source title", "source": "open_library", "source_id": "OL1M"},
            "visual_match": {"state": "possible", "score": 0.7}, "edition_status": "unverified"},
        "allow_duplicate": False, "cover_choice": "none"}
    payload.update(values)
    return payload


class PhotoApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = SQLiteItemRepository(str(Path(self.temp.name) / "catalog.db"))
        self.addCleanup(self.repo.engine.dispose)
        self.media = Path(self.temp.name) / "media"
        self.app = FastAPI()
        self.app.include_router(routes.create_photo_router(lambda: self.repo, self.media))
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)
        self.service = BookPhotoRepository(self.repo, self.media)

    def save(self, payload=None, key=None, image=None):
        files = {"payload": (None, json.dumps(payload or reviewed()))}
        if image is not None:
            files["file"] = ("book.png", image, "image/png")
        return self.client.post("/api/book-photo/save", files=files, headers={"Idempotency-Key": key or str(uuid4())})

    def compare(self, image=None, candidates=None):
        return self.client.post("/api/book-photo/compare-covers", files={
            "file": ("book.png", image if image is not None else image_bytes(), "image/png"),
            "candidates": (None, json.dumps(candidates if candidates is not None else [{"candidate_id": "one", "cover_url": "https://public.example/cover.png"}]))})

    def counts(self):
        with self.repo.SessionLocal() as db:
            return tuple(db.query(model).count() for model in (MediaItemModel, PersonModel, ItemPersonModel, PhotoSaveReceiptModel))

    def test_atomic_book_metadata_authors_and_provenance(self):
        result = self.save()
        self.assertEqual(result.status_code, 200, result.text)
        saved = result.json()
        self.assertFalse(saved["replayed"])
        item = self.repo.get_by_id(saved["item_id"])
        self.assertEqual((item.title, item.authors, item.height), ("A reviewed book", "Test Author", "21 cm"))
        self.assertIsNone(item.height_mm)
        self.assertEqual(saved["provenance"]["recognition"]["raw_text"], "observed text")
        self.assertEqual(saved["provenance"]["source_result"]["title"], "Source title")
        self.assertEqual(self.repo.get_item_metadata(item.id)["height"], "21 cm")
        self.assertEqual(self.counts(), (1, 1, 1, 1))
        self.assertFalse(self.media.exists())

    def test_idempotent_receipt_retry_and_payload_or_image_change_conflict(self):
        key = str(uuid4())
        first = self.save(key=key, image=image_bytes())
        retry = self.save(key=key, image=image_bytes())
        self.assertEqual(retry.status_code, 200, retry.text)
        self.assertTrue(retry.json()["replayed"])
        self.assertEqual(first.json()["item_id"], retry.json()["item_id"])
        view = self.client.get("/api/book-photo/saves/" + key)
        self.assertEqual(view.status_code, 200)
        self.assertEqual(view.json()["item_id"], first.json()["item_id"])
        altered = reviewed()
        altered["item"]["title"] = "Changed payload"
        changed = self.save(altered, key, image_bytes())
        self.assertEqual(changed.status_code, 409)
        self.assertEqual(changed.json()["detail"]["code"], "idempotency_conflict")
        missing_image = self.save(key=key)
        self.assertEqual(missing_image.status_code, 409)
        self.assertEqual(self.counts(), (1, 1, 1, 1))
        self.assertFalse(self.media.exists(), "Recognition-only image must be discarded")

    def test_deleted_receipt_cannot_resolve_to_recycled_id_or_resurrect(self):
        key = str(uuid4())
        saved_id = self.save(key=key).json()["item_id"]
        self.assertTrue(self.repo.delete(saved_id))
        replacement = self.repo.create(MediaItemCreate(title="Replacement"))
        self.assertEqual(replacement.id, saved_id, "Exercise SQLite integer ID reuse")
        response = self.client.get("/api/book-photo/saves/" + key)
        self.assertEqual(response.status_code, 410)
        self.assertEqual(response.json()["detail"]["code"], "item_deleted")
        retry = self.save(key=key)
        self.assertEqual(retry.status_code, 409)
        self.assertEqual(retry.json()["detail"]["code"], "item_deleted")
        self.assertEqual(self.repo.get_by_id(saved_id).title, "Replacement")
        self.assertEqual(self.client.get("/api/book-photo/saves/" + str(uuid4())).status_code, 404)

    def test_creation_token_also_rejects_unrelated_recycled_row(self):
        key = str(uuid4())
        saved = self.save(key=key).json()
        with self.repo.SessionLocal() as db:
            db.query(MediaItemModel).filter_by(id=saved["item_id"]).update({"photo_save_token": None})
            db.commit()
        self.assertEqual(self.client.get("/api/book-photo/saves/" + key).status_code, 410)

    def test_duplicate_isbn10_13_and_title_author_or_relationship(self):
        existing = self.repo.create(MediaItemCreate(title="A reviewed book", isbn="0-14-032872-6", authors="Test Author"))
        self.assertEqual(normalize_isbn("0140328726"), "9780140328721")
        by_isbn = self.client.get("/api/book-photo/duplicates", params={"isbn": "978-0-14-032872-1"}).json()["matches"]
        self.assertEqual([book["id"] for book in by_isbn], [existing.id])
        response = self.save()
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"]["code"], "duplicates")
        self.assertEqual(self.counts(), (1, 0, 0, 0))
        allowed = self.save(reviewed(allow_duplicate=True))
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertNotEqual(allowed.json()["item_id"], existing.id)
        with self.repo.SessionLocal() as db:
            db.query(MediaItemModel).filter_by(id=existing.id).update({"authors": None, "isbn": None})
            person = PersonModel(name="Tést  Author")
            db.add(person); db.flush()
            db.add(ItemPersonModel(item_id=existing.id, person_id=person.id, role_type="author")); db.commit()
        by_name = self.client.get("/api/book-photo/duplicates", params={"title": " A REVIEWED-book ", "author": "TÉST Author"}).json()["matches"]
        self.assertEqual([book["id"] for book in by_name], [existing.id])
        for params in ({}, {"title": "A reviewed book"}, {"author": "Test Author"}, {"isbn": "junk"}):
            self.assertEqual(self.client.get("/api/book-photo/duplicates", params=params).json()["matches"], [])

    def test_concurrent_same_key_and_different_keys_do_not_duplicate(self):
        payload = PhotoSavePayload.model_validate(reviewed())
        key = str(uuid4())
        barrier = threading.Barrier(4)
        def save_same(_):
            barrier.wait()
            return self.service.save(payload, key)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(save_same, range(4)))
        self.assertEqual(len({result["item_id"] for result in results}), 1)
        self.assertEqual(sum(not result["replayed"] for result in results), 1)
        self.assertEqual(self.counts(), (1, 1, 1, 1))
        # Different keys still reserve the DB writer before checking duplicates.
        def save_new(_):
            try:
                return self.service.save(payload, str(uuid4()))
            except HTTPException as exc:
                return exc.status_code, exc.detail["code"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(save_new, range(3)))
        self.assertEqual(results, [(409, "duplicates")] * 3)
        self.assertEqual(self.counts(), (1, 1, 1, 1))

    def test_duplicate_guard_checks_persisted_free_text_and_contributor_authors(self):
        existing = self.repo.create(MediaItemCreate(title="Same book", authors="Author One"))
        payload = reviewed(item={"title": "Same book", "authors": "Author One"},
            contributors=[{"name": "Author Two", "role_type": "author"}])
        response = self.save(payload)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"]["matches"][0]["id"], existing.id)
        self.assertEqual(self.counts(), (1, 0, 0, 0))

    def test_crash_orphan_does_not_block_same_key_retry_or_overwrite_file(self):
        key = str(uuid4())
        covers = self.media / "covers"
        covers.mkdir(parents=True)
        orphan = covers / f"photo-{key}.jpg"
        orphan.write_bytes(b"Prior attempt or shared file; do not overwrite")
        first = self.save(reviewed(cover_choice="photo"), key, image_bytes())
        retry = self.save(reviewed(cover_choice="photo"), key, image_bytes())
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(retry.status_code, 200, retry.text)
        self.assertEqual(first.json()["item_id"], retry.json()["item_id"])
        self.assertEqual(orphan.read_bytes(), b"Prior attempt or shared file; do not overwrite")
        self.assertNotEqual(json.loads(first.json()["item"]["covers"])[0], f"covers/{orphan.name}")
        self.assertEqual(self.counts(), (1, 1, 1, 1))

    def test_photo_cover_is_sanitized_and_metadata_only_image_discarded(self):
        from PIL import Image
        original = Image.new("RGB", (160, 240), "steelblue")
        exif = Image.Exif()
        exif[274] = 6  # A real capture orientation must be applied before stripping.
        exif[315] = "PRIVATE capture author"
        capture = io.BytesIO()
        original.save(capture, format="JPEG", exif=exif)
        result = self.save(reviewed(cover_choice="photo"), image=capture.getvalue())
        self.assertEqual(result.status_code, 200, result.text)
        cover = json.loads(result.json()["item"]["covers"])[0]
        path = self.media / cover
        self.assertTrue(path.is_file())
        self.assertTrue(path.read_bytes().startswith(b"\xff\xd8"))
        with Image.open(path) as image:
            self.assertEqual(dict(image.getexif()), {})
            self.assertEqual(image.size, (240, 160))
        self.assertEqual(len(list(self.media.rglob("*.jpg"))), 1)

    def test_write_and_commit_failures_leave_no_book_or_cover(self):
        payload = PhotoSavePayload.model_validate(reviewed(cover_choice="photo"))
        with patch.object(self.service, "_write_cover", side_effect=OSError("private path")):
            with self.assertRaises(HTTPException) as error:
                self.service.save(payload, str(uuid4()), image_bytes())
        self.assertEqual(error.exception.status_code, 500)
        self.assertNotIn("private path", str(error.exception.detail))
        self.assertEqual(self.counts(), (0, 0, 0, 0))
        with patch("sqlalchemy.orm.Session.commit", side_effect=RuntimeError("commit failed")):
            with self.assertRaises(HTTPException):
                self.service.save(payload, str(uuid4()), image_bytes())
        self.assertEqual(self.counts(), (0, 0, 0, 0))
        self.assertEqual(list(self.media.rglob("*.jpg")), [])

    def test_partial_filesystem_write_is_cleaned(self):
        real_open = Path.open
        class FailedWriter:
            def __init__(self, handle): self.handle = handle
            def __enter__(self): return self
            def __exit__(self, *args): self.handle.close()
            def write(self, data):
                self.handle.write(data[:20])
                raise OSError("Simulated storage exhaustion")
        def open_with_failure(path, *args, **kwargs):
            handle = real_open(path, *args, **kwargs)
            return FailedWriter(handle) if path.name.startswith("photo-") and args == ("xb",) else handle
        with patch.object(Path, "open", open_with_failure):
            response = self.save(reviewed(cover_choice="photo"), image=image_bytes())
        self.assertEqual(response.status_code, 500)
        self.assertEqual(self.counts(), (0, 0, 0, 0))
        self.assertEqual(list(self.media.rglob("*.jpg")), [])

    def test_source_cover_is_public_fetch_only_and_identical_retry_skips_fetch(self):
        key = str(uuid4())
        payload = reviewed(cover_choice="source", cover_url="https://public.example/cover.png")
        with patch("infrastructure.book_photo_repository.fetch_public_cover", return_value=image_bytes()) as fetch:
            first = self.save(payload, key, image_bytes())
            retry = self.save(payload, key, image_bytes())
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(retry.status_code, 200, retry.text)
        fetch.assert_called_once_with(payload["cover_url"])
        self.assertEqual(len(list(self.media.rglob("*.jpg"))), 1)

    def test_source_failure_and_invalid_upload_abort_without_writes(self):
        with patch("infrastructure.book_photo_repository.fetch_public_cover", side_effect=public_cover.CoverUnavailable("private URL")):
            response = self.save(reviewed(cover_choice="source", cover_url="https://public.example/cover.png"))
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("private URL", response.text)
        for image in (b"not an image", b""):
            self.assertEqual(self.save(image=image).status_code, 422)
        self.assertEqual(self.save(reviewed(cover_choice="photo")).status_code, 422)
        self.assertEqual(self.counts(), (0, 0, 0, 0))

    def test_payload_key_size_and_image_validation(self):
        self.assertEqual(self.save(key="not-uuid").status_code, 422)
        changed = reviewed(); changed["item"]["media_type"] = "movie"
        self.assertEqual(self.save(changed).status_code, 422)
        changed = reviewed(); changed["contributors"][0]["role_type"] = "editor"
        self.assertEqual(self.save(changed).status_code, 422)
        changed = reviewed(); changed["item"]["covers"] = '["/unsafe"]'
        self.assertEqual(self.save(changed).status_code, 422)
        changed = reviewed(); changed["provenance"]["recognition"]["raw_text"] = "x" * 20001
        self.assertEqual(self.save(changed).status_code, 422)
        changed = reviewed(); changed["provenance"]["visual_match"]["state"] = "exact_edition"
        self.assertEqual(self.save(changed).status_code, 422)
        self.assertEqual(self.save(image=b"x" * (public_cover.MAX_IMAGE_BYTES + 1)).status_code, 413)
        self.assertEqual(self.compare(candidates=[]).status_code, 422)
        choices = [{"candidate_id": str(i), "cover_url": "https://public.example/c.png"} for i in range(6)]
        self.assertEqual(self.compare(candidates=choices).status_code, 422)
        self.assertEqual(self.compare(image=b"not an image").status_code, 422)

    def test_decoded_pixel_limit_rejects_image_header_before_loading(self):
        def chunk(kind, data):
            return struct.pack("!I", len(data)) + kind + data + struct.pack("!I", zlib.crc32(kind + data))
        image = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack("!IIBBBBB", 5000, 5000, 8, 2, 0, 0, 0))
        image += chunk(b"IDAT", zlib.compress(b"\0")) + chunk(b"IEND", b"")
        self.assertEqual(self.compare(image=image).status_code, 422)

    def test_streamed_multipart_body_is_bounded_before_save(self):
        boundary = "bounded-photo-test"
        def body():
            yield (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"large.png\"\r\n"
                   "Content-Type: image/png\r\n\r\n").encode()
            for _ in range(85):
                yield b"x" * 65536
            yield (f"\r\n--{boundary}--\r\n").encode()
        response = self.client.post("/api/book-photo/save", content=body(), headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}", "Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(self.counts(), (0, 0, 0, 0))

    def test_recognition_photo_above_default_spool_threshold_stays_in_memory(self):
        import numpy as np
        from PIL import Image
        from starlette import formparsers
        original = formparsers.SpooledTemporaryFile
        uploads = []
        def capture(*args, **kwargs):
            handle = original(*args, **kwargs)
            uploads.append(handle)
            return handle
        image = image_bytes(Image.fromarray(np.random.default_rng(9).integers(0, 256, (800, 800, 3), dtype=np.uint8)))
        self.assertGreater(len(image), 1024 * 1024)
        with patch.object(formparsers, "SpooledTemporaryFile", side_effect=capture):
            response = self.save(image=image)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(uploads)
        self.assertTrue(all(not handle._rolled and handle.closed for handle in uploads))
        self.assertFalse(self.media.exists())

    def test_missing_optional_dependencies_is_actionable_without_breaking_catalog(self):
        with patch("infrastructure.cover_comparison.image_modules", side_effect=HTTPException(503, {"code": "image_dependency_unavailable"})):
            self.assertEqual(self.compare().status_code, 503)
        self.assertEqual(self.save().status_code, 200)

    def test_busy_comparison_returns429_and_unavailable_is_per_candidate(self):
        routes._image_work_gate.acquire()
        try:
            response = self.compare()
        finally:
            routes._image_work_gate.release()
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.json()["detail"]["code"], "busy")
        with patch.object(routes, "fetch_public_cover", side_effect=public_cover.CoverUnavailable("secret URL")) as fetch:
            response = self.compare()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["matches"][0]["state"], "unavailable")
        self.assertNotIn("secret URL", response.text)
        fetch.assert_called_once()

    def test_image_saves_share_busy_gate_and_failures_release_it(self):
        started, release = threading.Event(), threading.Event()
        def delayed_cover(_):
            started.set()
            release.wait(5)
            return image_bytes()
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            with patch("infrastructure.book_photo_repository.clean_cover", side_effect=delayed_cover):
                first = pool.submit(self.save, reviewed(cover_choice="photo"), str(uuid4()), image_bytes())
                try:
                    self.assertTrue(started.wait(3))
                    self.assertEqual(self.save(reviewed(allow_duplicate=True), image=image_bytes()).status_code, 429)
                    self.assertEqual(self.compare().status_code, 429)
                    metadata = reviewed(item={"title": "Metadata only", "authors": "Another author"}, contributors=[])
                    self.assertEqual(self.save(metadata).status_code, 200)
                finally:
                    release.set()
                self.assertEqual(first.result(timeout=5).status_code, 200)
        self.assertEqual(self.save(image=b"invalid image").status_code, 422)
        with patch.object(routes, "fetch_public_cover", side_effect=public_cover.CoverUnavailable("unavailable")):
            self.assertEqual(self.compare().status_code, 200, "Failure must release the shared image-work gate")

    def test_routes_are_protected_by_existing_owner_auth(self):
        app = FastAPI()
        install_owner_auth(app, OwnerAuth(hash_password("unit-test-owner-password")))
        app.include_router(routes.create_photo_router(lambda: self.repo, self.media))
        with TestClient(app) as client:
            for path in ("/api/book-photo/duplicates", "/api/book-photo/saves/" + str(uuid4())):
                self.assertEqual(client.get(path).status_code, 401)
            self.assertEqual(client.post("/api/book-photo/save").status_code, 401)
            self.assertEqual(client.post("/api/book-photo/compare-covers").status_code, 401)


class VisualComparisonTests(unittest.TestCase):
    def cover(self, seed=42):
        import cv2
        import numpy as np
        from PIL import Image
        rng = np.random.default_rng(seed)
        image = np.full((700, 500, 3), (180, 140, 60), dtype=np.uint8)
        for _ in range(100):
            point = tuple(int(x) for x in rng.integers((20, 40), (480, 670)))
            color = tuple(int(x) for x in rng.integers(10, 245, 3))
            cv2.circle(image, point, int(rng.integers(4, 25)), color, -1)
        for i, label in enumerate(("HUNGARIAN BOOK", "SOURCE EDITION", "TEST AUTHOR", "9780140328721")):
            cv2.putText(image, label, (20, 80 + i * 175), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (10, 15, 20), 2)
        return Image.fromarray(image)

    def test_perspective_rotated_brightness_and_noisy_cover_stays_visual_match(self):
        import cv2
        import numpy as np
        from PIL import Image
        cover = self.cover()
        matrix = cv2.getPerspectiveTransform(np.float32([[0, 0], [499, 0], [499, 699], [0, 699]]),
            np.float32([[90, 70], [570, 35], [605, 745], [45, 790]]))
        photo = cv2.warpPerspective(np.asarray(cover), matrix, (680, 850), borderValue=(25, 25, 25))
        noise = np.random.default_rng(2).normal(0, 2, photo.shape)
        photo = np.clip(photo.astype(float) * 0.90 + 9 + noise, 0, 255).astype(np.uint8)
        result = compare_images(Image.fromarray(photo), cover)
        self.assertEqual(result["state"], "strong", result)
        self.assertGreater(result["inliers"], 30)
        self.assertGreater(result["coverage"], 0.25)
        self.assertIn("edition remains unverified", result["note"])

    def test_unrelated_and_same_art_recolored_edition_are_not_strong(self):
        import numpy as np
        from PIL import Image
        cover = self.cover()
        self.assertEqual(compare_images(self.cover(seed=84), cover)["state"], "different")
        altered = np.asarray(cover).copy()
        altered[:300] = 255 - altered[:300]
        result = compare_images(Image.fromarray(altered), cover)
        self.assertNotEqual(result["state"], "strong", result)

    def test_low_detail_and_partial_cover_require_review(self):
        from PIL import Image
        self.assertEqual(compare_images(Image.new("RGB", (500, 700), "white"), self.cover())["state"], "unavailable")
        cover = self.cover()
        self.assertNotEqual(compare_images(cover.crop((80, 160, 420, 600)), cover)["state"], "strong")


class PublicCoverTests(unittest.TestCase):
    def public_entry(self):
        return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", 443))

    def connection(self, data=b"image", status=200, **headers):
        response = Mock(status=status)
        values = {"Content-Type": "image/png", "Content-Length": str(len(data)), **headers}
        response.getheader.side_effect = lambda key: values.get(key)
        response.read1.side_effect = [data, b""]
        connection = Mock()
        connection.getresponse.return_value = response
        return connection

    def test_credentials_private_literal_schemes_ports_and_ambiguous_urls_blocked(self):
        for value in ("http://127.0.0.1/", "https://[::1]/", "http://169.254.169.254/", "https://10.0.0.1/",
                      "https://192.168.1.1/", "https://user:secret@example.com/", "file:///book", "ftp://example.com/x",
                      "https://localhost/", "https://server.local/", "https://example.com:8443/x", "https://example.com\\@127.0.0.1/x",
                      "https://[64:ff9b::7f00:1]/", "https://[fec0::1]/", "https://[4000::1]/",
                      "https://example.com/x#fragment", "https://example.com/\r\nheader"):
            with self.subTest(value=value), self.assertRaises(public_cover.CoverUnavailable):
                public_cover.validate_cover_url(value)

    def test_private_or_mixed_dns_answers_never_connect(self):
        private = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("127.0.0.1", 443))
        for entries in ([private], [self.public_entry(), private]):
            with patch.object(socket, "getaddrinfo", return_value=entries), patch.object(public_cover, "_connect") as connect:
                with self.assertRaises(public_cover.CoverUnavailable):
                    public_cover.fetch_public_cover("https://public.example/cover")
                connect.assert_not_called()
        for address in ("fec0::1", "4000::1"):
            entry = (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443, 0, 0))
            with patch.object(socket, "getaddrinfo", return_value=[entry]), patch.object(public_cover, "_connect") as connect:
                with self.assertRaises(public_cover.CoverUnavailable):
                    public_cover.fetch_public_cover("https://public.example/cover")
                connect.assert_not_called()

    def test_socket_pins_validated_address_and_tls_preserves_hostname(self):
        sock = Mock()
        context = Mock()
        context.wrap_socket.return_value = sock
        with patch.object(socket, "socket", return_value=sock), patch.object(public_cover.ssl, "create_default_context", return_value=context):
            connection = public_cover._connect("public.example", 443, "https", self.public_entry(), time.monotonic() + 3)
        sock.connect.assert_called_once_with(("93.184.216.34", 443))
        context.wrap_socket.assert_called_once_with(sock, server_hostname="public.example")
        self.assertIs(connection.sock, sock)

    def test_dns_deadline_fails_closed_with_at_most_one_outstanding_resolver(self):
        done = threading.Event()
        def stalled(*_):
            done.wait(2)
            return [self.public_entry()]
        try:
            with patch.object(socket, "getaddrinfo", side_effect=stalled):
                with self.assertRaises(public_cover.CoverUnavailable):
                    public_cover._resolve("public.example", 443, time.monotonic() + 0.03)
                with self.assertRaisesRegex(public_cover.CoverUnavailable, "resolver is busy"):
                    public_cover._resolve("public.example", 443, time.monotonic() + 0.03)
        finally:
            done.set()
            public_cover._dns_future.result(timeout=2)

    def test_redirect_revalidation_private_target_and_maximum_bytes(self):
        redirect = self.connection(status=302, Location="http://127.0.0.1/private")
        with patch.object(public_cover, "_resolve", return_value=self.public_entry()), patch.object(public_cover, "_connect", return_value=redirect) as connect:
            with self.assertRaises(public_cover.CoverUnavailable):
                public_cover.fetch_public_cover("https://public.example/cover")
            self.assertEqual(connect.call_count, 1)
        oversized = self.connection(**{"Content-Length": str(public_cover.MAX_IMAGE_BYTES + 1)})
        with patch.object(public_cover, "_resolve", return_value=self.public_entry()), patch.object(public_cover, "_connect", return_value=oversized):
            with self.assertRaises(public_cover.CoverUnavailable):
                public_cover.fetch_public_cover("https://public.example/cover")
        oversized.getresponse.return_value.read1.assert_not_called()

    def test_network_failure_is_single_attempt_without_secret_error(self):
        with patch.object(public_cover, "_resolve", return_value=self.public_entry()), patch.object(public_cover, "_connect", side_effect=OSError("secret provider URL")) as connect:
            with self.assertRaises(public_cover.CoverUnavailable) as caught:
                public_cover.fetch_public_cover("https://public.example/cover")
        self.assertEqual(connect.call_count, 1)
        self.assertNotIn("secret", str(caught.exception))

    def test_response_type_redirect_limit_and_success_budget(self):
        for connection in (self.connection(**{"Content-Type": "text/html"}), self.connection(**{"Content-Encoding": "gzip"}),
                           self.connection(status=302, Location="https://public.example/again")):
            with patch.object(public_cover, "_resolve", return_value=self.public_entry()), patch.object(public_cover, "_connect", return_value=connection):
                with self.assertRaises(public_cover.CoverUnavailable):
                    public_cover.fetch_public_cover("https://public.example/cover")
        connection = self.connection(data=b"five!")
        with patch.object(public_cover, "_resolve", return_value=self.public_entry()), patch.object(public_cover, "_connect", return_value=connection):
            self.assertEqual(public_cover.fetch_public_cover("https://public.example/cover"), b"five!")
            with self.assertRaises(public_cover.CoverUnavailable):
                public_cover.fetch_public_cover("https://public.example/cover", deadline=time.monotonic() - 1)


if __name__ == "__main__":
    unittest.main()
