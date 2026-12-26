"""Structured game ownership and external identity contracts."""
import json
from datetime import date
from typing import Annotated
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, JsonValue, field_validator, model_validator


class GameConflict(ValueError):
    """The request conflicts with an existing identity or game relationship."""


class GameGone(GameConflict):
    """A durable identity refers to an intentionally deleted record."""


class GameContract(BaseModel):
    model_config = ConfigDict(extra="forbid")


OwnershipKey = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")]


class SourceIdentity(GameContract):
    namespace: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9._:-]*$")
    key: str = Field(min_length=1, max_length=512)

    @field_validator("key")
    @classmethod
    def nonblank_key(cls, value):
        if not value.strip() or any(ord(char) < 32 for char in value):
            raise ValueError("Source keys must be nonblank and contain no control characters")
        return value


class GameDetails(GameContract):
    is_dlc: bool = Field(default=False, strict=True)
    base_game_id: int | None = Field(default=None, gt=0, strict=True)

    @model_validator(mode="after")
    def parent_requires_dlc(self):
        if self.base_game_id is not None and not self.is_dlc:
            raise ValueError("A base game link requires is_dlc=true")
        return self


class GameOwnershipFields(GameContract):
    store: str | None = Field(default=None, max_length=200)
    platform: str | None = Field(default=None, max_length=200)
    external_id: str | None = Field(default=None, max_length=512)
    url: str | None = Field(default=None, max_length=4096)
    acquired_on: date | None = None
    price: str | None = Field(default=None, max_length=200)
    acquisition_status: str | None = Field(default=None, max_length=200)
    source_reference: str | None = Field(default=None, max_length=4096)
    source_payload: dict[str, JsonValue] = Field(default_factory=dict)

    @field_validator("url")
    @classmethod
    def http_url(cls, value):
        if value is not None:
            try:
                parsed = urlsplit(value)
                valid = (parsed.scheme in {"http", "https"} and parsed.hostname
                         and not parsed.username and not parsed.password
                         and not any(ord(char) < 33 for char in value))
                parsed.port
            except ValueError:
                valid = False
            if not valid:
                raise ValueError("Ownership URLs must be HTTP(S) URLs without credentials")
        return value

    @field_validator("source_payload")
    @classmethod
    def bounded_json(cls, value):
        try:
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False)
        except ValueError as error:
            raise ValueError("Source payload must contain finite JSON values") from error
        if len(encoded.encode("utf-8")) > 65536:
            raise ValueError("Source payload exceeds 64 KiB")
        return value


class GameOwnership(GameOwnershipFields):
    key: OwnershipKey


class GameOwnershipUpdate(GameOwnershipFields):
    """Only explicitly supplied fields change; null clears nullable fields."""
