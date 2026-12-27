"""Scoped cover routes with bounded multipart input and byte-preserving storage."""
import asyncio
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartParser
from starlette.requests import ClientDisconnect

from api.agent_auth import agent_identity
from domain.cover_assets import (CoverError, CoverList, CoverReceipt, CoverUploadOptions,
                                 MAX_COVER_BYTES, MAX_MULTIPART_BYTES)
from infrastructure.cover_repository import CoverRepository
from infrastructure.cover_validation import validate_cover

BODY_TIMEOUT_SECONDS = 30
MAX_OPTIONS_BYTES = 16 * 1024
_PRIVATE_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


class CoverRoute(APIRoute):
    """Apply safe diagnostics and private response headers to every cover route."""
    def get_route_handler(self):
        original = super().get_route_handler()

        async def route(request):
            try:
                response = await original(request)
            except CoverError as error:
                response = JSONResponse({"detail": {"code": error.code, "message": error.message}},
                                        status_code=error.status)
            except RequestValidationError:
                response = JSONResponse({"detail": {"code": "invalid_payload",
                                                     "message": "Invalid cover request parameters"}}, status_code=422)
            for name, value in _PRIVATE_HEADERS.items():
                response.headers[name] = value
            return response

        return route


class MemoryCoverParser(MultiPartParser):
    # Input is capped before parsing, so every file remains in memory. Keeping
    # the complete request bounded also covers multipart headers and framing.
    spool_max_size = MAX_MULTIPART_BYTES
    max_file_size = MAX_MULTIPART_BYTES

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.complete = False

    def on_end(self):
        self.complete = True
        super().on_end()


def _permissions(request, action):
    credential = agent_identity(request)
    return (credential.types_for(action) if credential is not None else None,
            "agent:" + credential.id if credential is not None else "owner")


def _request_uuid(value):
    try:
        if not isinstance(value, str) or len(value) != 36:
            raise ValueError()
        result = UUID(value)
        if str(result) != value.lower():
            raise ValueError()
        return result
    except (ValueError, TypeError, AttributeError):
        raise CoverError(422, "invalid_request_id", "A canonical UUID request identifier is required") from None


async def _body(request):
    lengths = request.headers.getlist("content-length")
    if len(lengths) > 1:
        raise CoverError(422, "invalid_payload", "Invalid request size")
    if lengths:
        length = lengths[0]
        if not length.isascii() or not length.isdecimal() or len(length) > 20:
            raise CoverError(422, "invalid_payload", "Invalid request size")
        if int(length) > MAX_MULTIPART_BYTES:
            raise CoverError(413, "cover_too_large", "Cover multipart request exceeds its size limit")
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "multipart/form-data":
        raise CoverError(415, "invalid_content_type", "Use multipart/form-data with one file field")
    data = bytearray()
    try:
        async with asyncio.timeout(BODY_TIMEOUT_SECONDS):
            async for chunk in request.stream():
                if len(data) + len(chunk) > MAX_MULTIPART_BYTES:
                    raise CoverError(413, "cover_too_large", "Cover multipart request exceeds its size limit")
                data.extend(chunk)
    except TimeoutError:
        raise CoverError(408, "request_timeout", "Cover upload exceeded its time limit") from None
    except ClientDisconnect:
        raise CoverError(400, "invalid_payload", "Cover upload was interrupted") from None
    return bytes(data)


async def _multipart(request):
    data = await _body(request)

    async def stream():
        yield data
        yield b""

    parser = MemoryCoverParser(request.headers, stream(), max_files=1, max_fields=1,
                               max_part_size=MAX_OPTIONS_BYTES)
    form = None
    try:
        try:
            form = await parser.parse()
        except Exception:
            raise CoverError(422, "invalid_payload", "Invalid multipart cover fields") from None
        if not parser.complete:
            raise CoverError(422, "invalid_payload", "Incomplete multipart cover fields")
        entries = list(form.multi_items())
        if (len(entries) not in (1, 2) or len({name for name, _ in entries}) != len(entries)
                or any(name not in {"file", "options"} for name, _ in entries)):
            raise CoverError(422, "invalid_payload", "Provide one file and at most one options field")
        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            raise CoverError(422, "invalid_payload", "One file field is required")
        options = form.get("options", "{}")
        if not isinstance(options, str) or len(options.encode("utf-8")) > MAX_OPTIONS_BYTES:
            raise CoverError(422, "invalid_options", "Invalid cover upload options")
        try:
            parsed_options = CoverUploadOptions.model_validate_json(options)
        except (ValidationError, ValueError, RecursionError):
            raise CoverError(422, "invalid_options", "Invalid cover upload options") from None
        content = await upload.read(MAX_COVER_BYTES + 1)
        if len(content) > MAX_COVER_BYTES:
            raise CoverError(413, "cover_too_large", "A cover must be at most 5 MiB")
        return content, parsed_options
    finally:
        if form is not None:
            await form.close()
        # A truncated part can create a file that never reaches FormData.
        # Older Starlette versions also leave some parser-error files open.
        for file in parser._files_to_close_on_error:
            if not file.closed:
                file.close()


_UPLOAD_SCHEMA = {
    "parameters": [{"name": "Idempotency-Key", "in": "header", "required": True,
                    "schema": {"type": "string", "format": "uuid"},
                    "description": "Stable request UUID; reuse it only for exactly the same bytes and options."}],
    "requestBody": {"required": True, "content": {"multipart/form-data": {
        "schema": {"type": "object", "required": ["file"], "additionalProperties": False,
                   "properties": {"file": {"type": "string", "format": "binary",
                                             "description": "Static JPEG, PNG or WebP, at most 5 MiB and 25 megapixels."},
                                  "options": {"type": "string", "contentMediaType": "application/json",
                                              "contentSchema": CoverUploadOptions.model_json_schema(),
                                              "description": "Optional JSON object with replace_primary, expected_revision and source_reference."}}},
        "encoding": {"options": {"contentType": "application/json"}}}}},
}


def create_cover_router(get_repository, media_dir):
    router = APIRouter(tags=["Item covers"], route_class=CoverRoute)
    item_path = Annotated[int, Path(gt=0, le=2**63 - 1)]
    request_path = Annotated[str, Path(min_length=36, max_length=36, json_schema_extra={"format": "uuid"})]

    @router.post("/api/items/{item_id}/covers/upload", response_model=CoverReceipt,
                 status_code=201, responses={200: {"model": CoverReceipt, "description": "Idempotent replay"}},
                 openapi_extra=_UPLOAD_SCHEMA)
    async def upload(item_id: item_path, request: Request, response: Response, repo=Depends(get_repository)):
        allowed, principal = _permissions(request, "update")
        covers = CoverRepository(repo, media_dir)
        await run_in_threadpool(covers.preflight, item_id, allowed)
        keys = request.headers.getlist("idempotency-key")
        if len(keys) != 1:
            raise CoverError(422, "invalid_request_id", "One Idempotency-Key UUID header is required")
        request_id = _request_uuid(keys[0])
        data, options = await _multipart(request)
        validated = await run_in_threadpool(validate_cover, data)
        result = await run_in_threadpool(covers.upload, item_id, data, validated, options,
                                         request_id, principal, allowed)
        if result.replayed:
            response.status_code = 200
        return result

    @router.get("/api/items/{item_id}/covers", response_model=CoverList)
    async def list_covers(item_id: item_path, request: Request, repo=Depends(get_repository)):
        allowed, _ = _permissions(request, "read")
        return await run_in_threadpool(CoverRepository(repo, media_dir).list, item_id, allowed)

    @router.get("/api/items/{item_id}/covers/{cover_id}/content", response_class=Response,
                responses={200: {"content": {mime: {"schema": {"type": "string", "format": "binary"}}
                                             for mime in ("image/jpeg", "image/png", "image/webp")}}})
    async def content(item_id: item_path, cover_id: str, request: Request, repo=Depends(get_repository)):
        allowed, _ = _permissions(request, "read")
        data, mime_type = await run_in_threadpool(CoverRepository(repo, media_dir).content,
                                                   item_id, cover_id, allowed)
        return Response(data, media_type=mime_type)

    @router.get("/api/items/{item_id}/cover-operations/{request_id}", response_model=CoverReceipt)
    async def receipt(item_id: item_path, request_id: request_path, request: Request, repo=Depends(get_repository)):
        allowed, principal = _permissions(request, "update")
        return await run_in_threadpool(CoverRepository(repo, media_dir).receipt, item_id,
                                       _request_uuid(request_id), principal, allowed)

    return router
