"""Protected book-photo routes; owner auth is installed by the host application."""
import threading
import time

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, UploadFile
from pydantic import TypeAdapter, ValidationError
from fastapi.routing import APIRoute
from starlette.concurrency import run_in_threadpool
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.exceptions import HTTPException as StarletteHTTPException

from domain.book_photo import CoverCandidate, PhotoSavePayload
from infrastructure.book_photo_repository import BookPhotoRepository, failure
from infrastructure.cover_comparison import METHOD, compare_images, decode_image
from infrastructure.public_cover import FETCH_SECONDS, MAX_IMAGE_BYTES, CoverUnavailable, fetch_public_cover

_image_work_gate = threading.BoundedSemaphore(1)
_MAX_FORM_BYTES = MAX_IMAGE_BYTES + 128 * 1024
_BODY_LIMIT_MESSAGE = "Book-photo multipart request exceeds its size limit"


class MemoryPhotoParser(MultiPartParser):
    # The route body cap is smaller than this spool threshold. Recognition
    # photos therefore stay in memory instead of rolling to an OS temp file.
    spool_max_size = _MAX_FORM_BYTES
    max_file_size = _MAX_FORM_BYTES  # Compatibility with older Starlette names.


class BoundedPhotoRoute(APIRoute):
    """Limit multipart bytes before FastAPI spools an arbitrarily large file."""
    def get_route_handler(self):
        original = super().get_route_handler()
        async def bounded(request):
            parsed_form = None
            if request.method == "POST":
                length = request.headers.get("content-length")
                if length is not None:
                    if not length.isdigit():
                        raise failure(422, "invalid_payload", "Invalid request size")
                    if int(length) > _MAX_FORM_BYTES:
                        raise failure(413, "image_too_large", _BODY_LIMIT_MESSAGE)
                receive, size = request._receive, 0
                async def receive_limited():
                    nonlocal size
                    message = await receive()
                    size += len(message.get("body", b""))
                    if size > _MAX_FORM_BYTES:
                        # Starlette closes its temporary uploads on this parser
                        # exception, including streamed/chunked multipart input.
                        raise MultiPartException(_BODY_LIMIT_MESSAGE)
                    return message
                request._receive = receive_limited
            try:
                if request.method == "POST" and request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
                    parser = MemoryPhotoParser(request.headers, request.stream(), max_files=1, max_fields=2)
                    try:
                        parsed_form = await parser.parse()
                        request._form = parsed_form
                    except MultiPartException as exc:
                        if exc.message == _BODY_LIMIT_MESSAGE:
                            raise failure(413, "image_too_large", _BODY_LIMIT_MESSAGE) from None
                        raise failure(422, "invalid_payload", "Invalid or excessive multipart fields") from None
                return await original(request)
            except StarletteHTTPException as exc:
                if exc.status_code == 400 and exc.detail == _BODY_LIMIT_MESSAGE:
                    raise failure(413, "image_too_large", _BODY_LIMIT_MESSAGE) from None
                raise
            finally:
                if parsed_form is not None:
                    await parsed_form.close()
        return bounded


async def _photo_bytes(file):
    if file is None:
        return None
    try:
        data = await file.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES:
            raise failure(413, "image_too_large", "Image must be at most 5 MiB")
        if not data:
            raise failure(422, "invalid_image", "A nonempty image is required")
        return data
    finally:
        await file.close()


def _parse_json(value, model, limit):
    try:
        if len(value.encode("utf-8")) > limit:
            raise ValueError()
        return TypeAdapter(model).validate_json(value)
    except (ValidationError, ValueError, RecursionError):
        # Never echo a photo OCR payload/source record or raw input in errors.
        raise failure(422, "invalid_payload", "Review the fields and submit a valid bounded JSON payload") from None


def _compare(photo_bytes, candidates):
    photo = decode_image(photo_bytes)
    deadline = time.monotonic() + FETCH_SECONDS
    matches = []
    for candidate in candidates:
        try:
            if time.monotonic() >= deadline:
                raise CoverUnavailable("Comparison time budget exceeded")
            cover = decode_image(fetch_public_cover(candidate.cover_url, deadline), edge=1000)
            result = compare_images(photo, cover)
        except CoverUnavailable:
            result = {"state": "unavailable", "score": 0.0, "inliers": 0, "coverage": 0.0,
                      "note": "Candidate cover is unavailable or outside the request budget"}
        except HTTPException as exc:
            if exc.status_code == 503:
                raise
            result = {"state": "unavailable", "score": 0.0, "inliers": 0, "coverage": 0.0,
                      "note": "Candidate cover is not a supported image"}
        except Exception:
            result = {"state": "unavailable", "score": 0.0, "inliers": 0, "coverage": 0.0,
                      "note": "Candidate could not be compared reliably"}
        matches.append({"candidate_id": candidate.candidate_id, **result})
    return {"matches": matches, "method": METHOD}


def create_photo_router(get_item_repository, media_dir):
    router = APIRouter(prefix="/api/book-photo", tags=["book-photo"], route_class=BoundedPhotoRoute)

    @router.post("/compare-covers")
    async def compare_covers(file: UploadFile = File(...), candidates: str = Form(...)):
        choices = _parse_json(candidates, list[CoverCandidate], 16000)
        if not 1 <= len(choices) <= 5 or len({choice.candidate_id for choice in choices}) != len(choices):
            await file.close()
            raise failure(422, "invalid_candidates", "Choose one to five uniquely identified candidate covers")
        if not _image_work_gate.acquire(blocking=False):
            await file.close()
            raise failure(429, "busy", "Another cover comparison is running; retry only when you choose to")
        try:
            photo = await _photo_bytes(file)
            return await run_in_threadpool(_compare, photo, choices)
        finally:
            _image_work_gate.release()

    @router.get("/duplicates")
    def duplicates(isbn: str | None = Query(default=None, max_length=40), title: str | None = Query(default=None, max_length=500),
                   author: str | None = Query(default=None, max_length=200), repo=Depends(get_item_repository)):
        return {"matches": BookPhotoRepository(repo, media_dir).duplicates(isbn, title, author)}

    @router.post("/save")
    async def save(payload: str = Form(...), file: UploadFile | None = File(default=None),
                   idempotency_key: str = Header(alias="Idempotency-Key"), repo=Depends(get_item_repository)):
        reviewed = _parse_json(payload, PhotoSavePayload, 96000)
        photo = await _photo_bytes(file)
        gate = _image_work_gate if photo is not None or reviewed.cover_choice in {"source", "photo"} else None
        if gate is not None and not gate.acquire(blocking=False):
            raise failure(429, "busy", "Another image operation is running; reconcile this save before retrying")
        try:
            return await run_in_threadpool(BookPhotoRepository(repo, media_dir).save, reviewed, idempotency_key, photo)
        finally:
            if gate is not None:
                gate.release()

    @router.get("/saves/{key}")
    def get_save(key: str, repo=Depends(get_item_repository)):
        return BookPhotoRepository(repo, media_dir).get_receipt(key)

    return router
