"""Contracts for scoped, byte-preserving media cover attachments."""
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

MAX_COVER_BYTES = 5 * 1024 * 1024
MAX_COVER_PIXELS = 25_000_000
MAX_MULTIPART_BYTES = MAX_COVER_BYTES + 65536
SUPPORTED_COVER_FORMATS = {"JPEG": ("image/jpeg", ".jpg"), "PNG": ("image/png", ".png"),
                           "WEBP": ("image/webp", ".webp")}


class CoverError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


class CoverContract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CoverUploadOptions(CoverContract):
    replace_primary: bool = Field(default=False, strict=True)
    expected_revision: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    source_reference: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def revision_for_replace(self):
        if self.replace_primary and self.expected_revision is None:
            raise ValueError("An expected_revision is required to replace the primary cover")
        return self


class ValidatedCover(CoverContract):
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    mime_type: str
    extension: str
    size_bytes: int = Field(gt=0, le=MAX_COVER_BYTES)
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class CoverInfo(CoverContract):
    id: str
    path: str
    content_url: str
    managed: bool
    is_primary: bool
    mime_type: str | None = None
    sha256: str | None = None
    size_bytes: int | None = None
    width: int | None = None
    height: int | None = None
    source_reference: str | None = None


class CoverList(CoverContract):
    item_id: int
    item_instance: str
    revision: str
    covers: list[CoverInfo]


CoverAction = Literal["primary", "unlink"]


class CoverSelection(CoverContract):
    expected_revision: str = Field(pattern=r"^[a-f0-9]{64}$")
    position: int = Field(strict=True, ge=0)
    cover_id: str = Field(min_length=1, max_length=128)


class CoverActionReceipt(CoverContract):
    item_id: int
    request_id: UUID
    action: CoverAction
    revision: str
    replayed: bool = False


class CoverReceipt(CoverContract):
    request_id: UUID
    item_id: int
    asset_id: UUID
    path: str
    content_url: str
    mime_type: str
    sha256: str
    size_bytes: int
    width: int
    height: int
    replayed: bool = False
