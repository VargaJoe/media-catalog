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


MAX_REGISTRY_BYTES = 128 * 1024
MAX_CREDENTIALS = 64
SCOPES = frozenset({"catalog:read", "items:write"})
ACTIONS = ("read", "create", "update", "delete")
READ_ROUTES = tuple(re.compile(pattern + r"\Z") for pattern in (
    r"/api/(?:server-info|auth/session|catalog-page|items|items/search|enrichment-fields)",
    r"/api/items/by-source",
    r"/api/game-library/summary",
    r"/api/items/[0-9]+(?:/(?:metadata|origins|people|game|ownerships|source-identities))?",
    r"/api/items/[0-9]+/covers(?:/[A-Za-z0-9-]+/content)?",
    r"/api/people(?:/search|/[0-9]+(?:/items)?)?",
    r"/api/tracking/(?:info|targets|history|progress|lists|collections|series-preview|groups|export)",
    r"/api/tracking/items/[0-9]+",
    r"/api/tracking/targets/[^/]+(?:/components)?",
    r"/api/tracking/cycles/[^/]+(?:/checkpoints)?",
    r"/api/tracking/(?:lists|groups|series-preview)/[^/]+",
    r"/media(?:/.*)?",
))
WRITE_ROUTES = {
    "POST": re.compile(r"/api/items(?:/[0-9]+/ownerships)?\Z"),
    "PUT": re.compile(r"/api/items/[0-9]+(?:/metadata|/game|/source-identities|/ownerships/[A-Za-z0-9._:-]+)?\Z"),
    "DELETE": re.compile(r"/api/items/[0-9]+(?:/ownerships/[A-Za-z0-9._:-]+)?\Z"),
}

# Cover grants follow the action on the existing item, regardless of HTTP verb.
COVER_UPDATE_ROUTE = re.compile(r"/api/items/[0-9]+/covers/(?:upload|primary)\Z")
COVER_UNLINK_ROUTE = re.compile(r"/api/items/[0-9]+/covers/unlink\Z")
COVER_RECEIPT_ROUTE = re.compile(r"/api/items/[0-9]+/cover-operations/[A-Fa-f0-9-]+\Z")


@dataclass(frozen=True)
class AgentCredential:
    id: str
    token_sha256: str
    catalog_id: str
    permissions: dict[str, tuple[str, ...]]
    expires_at: datetime
    enabled: bool
    legacy_media_types: tuple[str, ...] | None = None

    def types_for(self, action):
        return tuple(media_type for media_type in MEDIA_TYPES
                     if action in self.permissions.get(media_type, ()))

    @property
    def scopes(self):
        return (("catalog:read",) if self.types_for("read") else ()) + (
            ("items:write",) if any(self.types_for(action) for action in ACTIONS[1:]) else ())

    @property
    def media_types(self):
        """Compatibility summary; enforce mutations with types_for(action)."""
        if self.legacy_media_types is not None:
            return self.legacy_media_types
        return tuple(media_type for media_type in MEDIA_TYPES
                     if any(action in self.permissions.get(media_type, ()) for action in ACTIONS[1:]))

    @property
    def all_read(self):
        return set(self.types_for("read")) == set(MEDIA_TYPES)

    def metadata(self):
        return {"id": self.id, "catalog_id": self.catalog_id,
                "permissions": {key: list(value) for key, value in self.permissions.items()},
                "expires_at": self.expires_at.isoformat(), "enabled": self.enabled}

    def caller(self):
        return {"type": "agent", "id": self.id, "catalog_id": self.catalog_id,
                "scopes": list(self.scopes), "media_types": list(self.media_types),
                "permissions": {key: list(value) for key, value in self.permissions.items()}}


def validate_permissions(permissions):
    if not isinstance(permissions, dict) or not permissions:
        raise ValueError("Invalid media permissions")
    result = {}
    for media_type, actions in permissions.items():
        if (media_type not in MEDIA_TYPES or not isinstance(actions, list) or not actions
                or any(not isinstance(action, str) or action not in ACTIONS for action in actions)
                or len(set(actions)) != len(actions)):
            raise ValueError("Invalid media permissions")
        result[media_type] = tuple(action for action in ACTIONS if action in actions)
    return result


def legacy_permissions(scopes, media_types):
    permissions = {media_type: ["read"] for media_type in MEDIA_TYPES}
    if "items:write" in scopes:
        for media_type in media_types:
            permissions[media_type].extend(ACTIONS[1:])
    return validate_permissions(permissions)


def parse_expiry(expiry):
    if not isinstance(expiry, str) or re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)", expiry) is None:
        raise ValueError("Invalid credential expiry")
    return datetime.fromisoformat(expiry.replace("Z", "+00:00"))


def canonical_uuid(value):
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("Invalid catalog identifier")
    return value


def validate_registry(payload) -> tuple[AgentCredential, ...]:
    """Validate the entire registry; never accept a partially valid document."""
    try:
        if (not isinstance(payload, dict) or set(payload) != {"schema_version", "credentials"}
                or type(payload["schema_version"]) is not int or payload["schema_version"] not in (1, 2)):
            raise ValueError
        records = payload["credentials"]
        if not isinstance(records, list) or len(records) > MAX_CREDENTIALS:
            raise ValueError
        result, ids, hashes = [], set(), set()
        fields = {"id", "token_sha256", "catalog_id", "expires_at", "enabled"} | (
            {"scopes", "media_types"} if payload["schema_version"] == 1 else {"permissions"})
        for record in records:
            if (not isinstance(record, dict) or (set(record) != fields and not (
                    payload['schema_version'] == 2 and set(record) == fields | {'legacy_media_types'}))):
                raise ValueError
            identifier, digest = record["id"], record["token_sha256"]
            if (not isinstance(identifier, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", identifier) is None
                    or not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
                    or identifier in ids or digest in hashes or type(record["enabled"]) is not bool):
                raise ValueError
            if payload["schema_version"] == 1:
                scopes, media_types = record["scopes"], record["media_types"]
                for values, allowed in ((scopes, SCOPES), (media_types, MEDIA_TYPES)):
                    if (not isinstance(values, list) or not values
                            or any(not isinstance(value, str) or value not in allowed for value in values)
                            or len(set(values)) != len(values)):
                        raise ValueError
                if "catalog:read" not in scopes:
                    raise ValueError
                permissions = legacy_permissions(scopes, media_types)
            else:
                permissions = validate_permissions(record["permissions"])
                media_types = record.get('legacy_media_types')
                if media_types is not None and (not isinstance(media_types, list) or not media_types
                        or any(not isinstance(value, str) or value not in MEDIA_TYPES for value in media_types)
                        or len(set(media_types)) != len(media_types)):
                    raise ValueError
                if 'legacy_media_types' in record and media_types is None:
                    raise ValueError
            expires_at = parse_expiry(record["expires_at"])
            result.append(AgentCredential(identifier, digest, canonical_uuid(record["catalog_id"]),
                                          permissions, expires_at, record["enabled"],
                                          tuple(media_types) if media_types is not None else None))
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
        if path.is_symlink() or any(parent.is_symlink() for parent in path.parents):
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
        if method == "POST" and COVER_UNLINK_ROUTE.fullmatch(path):
            return bool(credential.types_for("delete"))
        if ((method == "POST" and COVER_UPDATE_ROUTE.fullmatch(path))
                or (method in {"GET", "HEAD"} and COVER_RECEIPT_ROUTE.fullmatch(path))):
            return bool(credential.types_for("update"))
        if method in {"GET", "HEAD"}:
            if path in {"/api/server-info", "/api/auth/session"}:
                return True
            if not credential.types_for("read"):
                return False
            if not credential.all_read and (path.startswith("/api/people")
                    or path.startswith("/api/tracking/") or path == "/media" or path.startswith("/media/")):
                return False
            return any(route.fullmatch(path) for route in READ_ROUTES)
        route = WRITE_ROUTES.get(method)
        action = {"POST": "create", "PUT": "update", "DELETE": "delete"}.get(method)
        return bool(action and credential.types_for(action) and route and route.fullmatch(path))


def agent_identity(request: Request | None):
    return getattr(request.state, "agent_credential", None) if request is not None else None


def require_agent_media_type(request: Request | None, proposed_type, *, existing_type=None, action="update"):
    """Run after request model validation and before any item mutation."""
    credential = agent_identity(request)
    if credential is not None and (proposed_type not in credential.types_for(action)
                                   or existing_type is not None and existing_type not in credential.types_for(action)):
        raise HTTPException(403, "Media type is outside the client permissions")


def require_agent_item_read(request, item):
    if item is not None:
        require_agent_media_type(request, item.media_type, action="read")


def filter_agent_items(request, items):
    credential = agent_identity(request)
    return items if credential is None else [item for item in items if item.media_type in credential.types_for("read")]
