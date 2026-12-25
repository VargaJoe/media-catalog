"""Catalog-bound bearer credentials with explicitly limited client permissions."""
import hashlib
import hmac
import json
import os
import re
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from fastapi import HTTPException, Request

from domain.models import MEDIA_TYPES


MAX_REGISTRY_BYTES = 64 * 1024
MAX_CREDENTIALS = 64
SCOPES = frozenset({"catalog:read", "items:write"})
READ_ROUTES = tuple(re.compile(pattern + r"\Z") for pattern in (
    r"/api/(?:server-info|auth/session|catalog-page|items|items/search|enrichment-fields)",
    r"/api/items/[0-9]+(?:/(?:metadata|origins|people))?",
    r"/api/people(?:/search|/[0-9]+(?:/items)?)?",
    r"/api/tracking/(?:info|targets|history|progress|lists|collections|series-preview|groups|export)",
    r"/api/tracking/items/[0-9]+",
    r"/api/tracking/targets/[^/]+(?:/components)?",
    r"/api/tracking/cycles/[^/]+(?:/checkpoints)?",
    r"/api/tracking/(?:lists|groups|series-preview)/[^/]+",
    r"/media(?:/.*)?",
))
WRITE_ROUTES = {
    "POST": re.compile(r"/api/items\Z"),
    "PUT": re.compile(r"/api/items/[0-9]+(?:/metadata)?\Z"),
    "DELETE": re.compile(r"/api/items/[0-9]+\Z"),
}


@dataclass(frozen=True)
class AgentCredential:
    id: str
    token_sha256: str
    catalog_id: str
    scopes: tuple[str, ...]
    media_types: tuple[str, ...]
    expires_at: datetime
    enabled: bool

    def caller(self):
        return {"type": "agent", "id": self.id, "catalog_id": self.catalog_id,
                "scopes": list(self.scopes), "media_types": list(self.media_types)}


def canonical_uuid(value):
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("Invalid catalog identifier")
    return value


def validate_registry(payload) -> tuple[AgentCredential, ...]:
    """Validate the entire registry; never accept a partially valid document."""
    try:
        if (not isinstance(payload, dict) or set(payload) != {"schema_version", "credentials"}
                or type(payload["schema_version"]) is not int or payload["schema_version"] != 1):
            raise ValueError
        records = payload["credentials"]
        if not isinstance(records, list) or len(records) > MAX_CREDENTIALS:
            raise ValueError
        result, ids, hashes = [], set(), set()
        fields = {"id", "token_sha256", "catalog_id", "scopes", "media_types", "expires_at", "enabled"}
        for record in records:
            if not isinstance(record, dict) or set(record) != fields:
                raise ValueError
            identifier, digest = record["id"], record["token_sha256"]
            if (not isinstance(identifier, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", identifier) is None
                    or not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
                    or identifier in ids or digest in hashes or type(record["enabled"]) is not bool):
                raise ValueError
            scopes, media_types = record["scopes"], record["media_types"]
            for values, allowed in ((scopes, SCOPES), (media_types, MEDIA_TYPES)):
                if (not isinstance(values, list) or not values
                        or any(not isinstance(value, str) or value not in allowed for value in values)
                        or len(set(values)) != len(values)):
                    raise ValueError
            if "catalog:read" not in scopes:
                raise ValueError
            expiry = record["expires_at"]
            if not isinstance(expiry, str) or re.fullmatch(
                    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)", expiry) is None:
                raise ValueError
            expires_at = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
            result.append(AgentCredential(identifier, digest, canonical_uuid(record["catalog_id"]),
                                          tuple(scopes), tuple(media_types), expires_at, record["enabled"]))
            ids.add(identifier)
            hashes.add(digest)
        return tuple(result)
    except (ValueError, TypeError, KeyError, OverflowError) as error:
        raise ValueError("Invalid agent credential registry") from error


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Invalid agent credential registry")
        result[key] = value
    return result


class AgentAuth:
    def __init__(self, credentials_file=None, *, database_path=None, public_directories=()):
        self.credentials_file = str(credentials_file) if credentials_file else ""
        self.database_path = Path(database_path) if database_path is not None else None
        self.public_directories = tuple(Path(path) for path in public_directories)
        if self.configured:
            self._credentials_path()

    @classmethod
    def from_environment(cls, *, public_directories=()):
        return cls(os.getenv("MEDIA_CATALOG_AGENT_CREDENTIALS_FILE", ""),
                   public_directories=public_directories)

    @property
    def configured(self):
        return bool(self.credentials_file)

    def _credentials_path(self):
        path = Path(self.credentials_file)
        if not self.configured or not path.is_absolute():
            raise ValueError("Agent credential registry is unavailable")
        resolved = path.resolve()
        if any(resolved.is_relative_to(directory.resolve()) for directory in self.public_directories):
            raise ValueError("Agent credential registry is unavailable")
        return resolved

    def registry(self):
        resolved = self._credentials_path()
        if not resolved.is_file():
            raise ValueError("Agent credential registry is unavailable")
        with resolved.open("rb") as source:
            document = source.read(MAX_REGISTRY_BYTES + 1)
        if len(document) > MAX_REGISTRY_BYTES:
            raise ValueError("Invalid agent credential registry")
        return validate_registry(json.loads(document, object_pairs_hook=_unique_object))

    def catalog_id(self):
        # mode=ro must be applied before connecting: a missing database must not
        # be created and the repository's schema installers must never run here.
        path = self.database_path if self.database_path is not None else Path.cwd() / "library.db"
        database_uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(database_uri, uri=True, timeout=1)) as database:
            rows = database.execute("SELECT catalog_id FROM tracking_meta LIMIT 2").fetchall()
        if len(rows) != 1:
            raise ValueError("Catalog identity is unavailable")
        return canonical_uuid(rows[0][0])

    def authenticate(self, request: Request):
        headers = request.headers.getlist("authorization")
        if not self.configured or len(headers) != 1:
            return None
        scheme, separator, token = headers[0].partition(" ")
        if (scheme.lower() != "bearer" or not separator or not 1 <= len(token) <= 1024
                or any(not 33 <= ord(character) <= 126 for character in token)):
            return None
        digest = hashlib.sha256(token.encode("ascii")).hexdigest()
        try:
            credentials = self.registry()
            matched = None
            for credential in credentials:
                if hmac.compare_digest(digest, credential.token_sha256):
                    matched = credential
            if (matched is None or not matched.enabled
                    or matched.expires_at <= datetime.now(timezone.utc)
                    or not hmac.compare_digest(matched.catalog_id, self.catalog_id())):
                return None
            return matched
        except (OSError, ValueError, TypeError, sqlite3.Error, RuntimeError):
            # Registry failures affect agent access only. Neither paths nor
            # registry content belong in an authentication error or server log.
            return None

    @staticmethod
    def permits(credential: AgentCredential, method: str, path: str):
        if method in {"GET", "HEAD"}:
            return any(route.fullmatch(path) for route in READ_ROUTES)
        route = WRITE_ROUTES.get(method)
        return bool("items:write" in credential.scopes and route and route.fullmatch(path))


def agent_identity(request: Request | None):
    return getattr(request.state, "agent_credential", None) if request is not None else None


def require_agent_media_type(request: Request | None, proposed_type, *, existing_type=None):
    """Run after request model validation and before any item mutation."""
    credential = agent_identity(request)
    if credential is not None and (proposed_type not in credential.media_types
                                   or existing_type is not None and existing_type not in credential.media_types):
        raise HTTPException(403, "Media type is outside the client permissions")
