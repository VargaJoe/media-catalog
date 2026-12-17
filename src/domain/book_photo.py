"""Bounded user-reviewed book-photo inputs; observations are not source metadata."""
import json
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from domain.models import MediaItemCreate


class PhotoItemCreate(MediaItemCreate):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=500)

    @model_validator(mode="after")
    def photo_book_boundary(self):
        self.title = self.title.strip()
        if not self.title or self.media_type != "book":
            raise ValueError("A nonempty book title is required")
        if self.covers:
            raise ValueError("Choose the cover through cover_choice")
        for value in self.model_dump().values():
            if isinstance(value, str) and (len(value) > 20000 or "\x00" in value):
                raise ValueError("Book text exceeds the supported limits")
        for name in ("width", "height"):
            value = getattr(self, name)
            if value is not None and len(str(value)) > 50:
                raise ValueError("Physical description exceeds 50 characters")
        return self


class PhotoContributor(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)
    role_type: Literal["author"] = "author"

    @field_validator("name")
    @classmethod
    def nonempty_name(cls, value):
        if not value.strip() or "\x00" in value:
            raise ValueError("A contributor name is required")
        return value.strip()


class PhotoRecognition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    engine: str = Field(default="manual", max_length=100)
    raw_text: str = Field(default="", max_length=20000)
    isbns: list[str] = Field(default_factory=list, max_length=16)

    @field_validator("isbns")
    @classmethod
    def bounded_isbns(cls, values):
        if any(len(value) > 40 for value in values):
            raise ValueError("ISBN observation exceeds the supported limits")
        return values


class PhotoProvenance(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recognition: PhotoRecognition = Field(default_factory=PhotoRecognition)
    source_result: dict[str, Any] | None = None
    visual_match: dict[str, Any] | None = None
    edition_status: Literal["unverified", "user_confirmed"] = "unverified"

    @model_validator(mode="after")
    def bounded_evidence(self):
        for name, limit in (("source_result", 40000), ("visual_match", 4000)):
            value = getattr(self, name)
            if value is not None:
                encoded = json.dumps(value, allow_nan=False, ensure_ascii=False)
                if len(encoded.encode("utf-8")) > limit:
                    raise ValueError("Evidence exceeds the supported limits")
        if self.visual_match is not None:
            state = self.visual_match.get("state")
            if state is not None and state not in {"strong", "possible", "different", "unavailable"}:
                raise ValueError("Visual matching cannot establish an exact edition")
        return self


class PhotoSavePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item: PhotoItemCreate
    contributors: list[PhotoContributor] = Field(default_factory=list, max_length=20)
    provenance: PhotoProvenance = Field(default_factory=PhotoProvenance)
    allow_duplicate: bool = False
    cover_choice: Literal["photo", "source", "none"] = "none"
    cover_url: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def source_cover_boundary(self):
        if self.cover_choice == "source" and not self.cover_url:
            raise ValueError("A selected source cover URL is required")
        if self.cover_choice != "source" and self.cover_url is not None:
            raise ValueError("cover_url is only used with a source cover")
        return self


class CoverCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    candidate_id: str = Field(min_length=1, max_length=100)
    cover_url: str = Field(min_length=1, max_length=2048)
