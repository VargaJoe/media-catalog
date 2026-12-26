"""Owner API-key issuance and lifecycle without exposing stored verifiers."""
import sqlite3
import subprocess
from datetime import datetime, timezone

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictStr, field_validator

from api.agent_auth import MAX_CREDENTIALS, parse_expiry, validate_permissions, validate_registry
from api.credential_registry import (issue_record, protected_writable, publish_registry,
                                     read_registry, registry_lock, version_two)
from domain.models import MEDIA_TYPES


class KeyPermissions(BaseModel):
    model_config = ConfigDict(extra='forbid')
    permissions: dict[StrictStr, list[StrictStr]]
    expires_at: StrictStr | None = None

    @field_validator('permissions')
    @classmethod
    def valid_permissions(cls, value):
        validate_permissions(value)
        return value

    @field_validator('expires_at')
    @classmethod
    def valid_expiry(cls, value):
        if value is not None and parse_expiry(value) <= datetime.now(timezone.utc):
            raise ValueError('Expiry must be in the future')
        return value


class KeyIssue(KeyPermissions):
    id: StrictStr = Field(pattern=r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')


def install_access_key_routes(app, owner_auth, agents):
    def require_owner(request):
        if not owner_auth.enabled or not owner_auth.authenticated(request):
            raise HTTPException(403, 'Owner authentication required')

    @app.get('/api/access/keys')
    def list_keys(request: Request):
        require_owner(request)
        result = {'configured': agents.configured, 'writable': False, 'capacity': MAX_CREDENTIALS,
                  'media_types': list(MEDIA_TYPES), 'keys': []}
        if not agents.configured:
            return result
        try:
            path = agents._credentials_path()
            result['keys'] = [credential.metadata() for credential in validate_registry(read_registry(path))]
            result['writable'] = protected_writable(path)
            return result
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            raise HTTPException(503, 'API key registry is unavailable; check its private configuration') from None

    def mutate(request, operation, identifier, payload=None):
        require_owner(request)
        if not agents.configured:
            raise HTTPException(409, 'API key registry is not configured')
        try:
            path = agents._credentials_path()
            if not protected_writable(path):
                raise HTTPException(409, 'API key registry requires protected writable storage')
            with registry_lock(path):
                if not protected_writable(path):
                    raise HTTPException(409, 'API key registry requires protected writable storage')
                document = version_two(read_registry(path))
                record = next((entry for entry in document['credentials'] if entry['id'] == identifier), None)
                token = None
                if operation == 'issue':
                    record, token = issue_record(document, identifier=identifier, catalog_id=agents.catalog_id(),
                                                permissions=payload.permissions, expires_at=payload.expires_at)
                else:
                    if record is None:
                        raise HTTPException(404, 'API key not found')
                    if operation == 'revoke':
                        record['enabled'] = False
                    else:
                        if not record['enabled']:
                            raise HTTPException(409, 'A revoked API key cannot be changed')
                        record['permissions'] = payload.permissions
                        if payload.expires_at is not None:
                            record['expires_at'] = payload.expires_at
                credentials = validate_registry(document)
                metadata = next(entry.metadata() for entry in credentials if entry.id == identifier)
                publish_registry(path, document)
                return {'key': metadata, **({'token': token} if token is not None else {})}
        except FileExistsError:
            raise HTTPException(409, 'API key registry is busy; retry after the current change') from None
        except ValueError:
            # Never include paths, raw registry data, verifiers or tokens in errors.
            raise HTTPException(409, 'API key change rejected; check the ID, permissions, capacity and registry') from None
        except (OSError, RuntimeError, sqlite3.Error, subprocess.SubprocessError):
            raise HTTPException(503, 'API key registry is unavailable') from None

    @app.post('/api/access/keys')
    def issue_key(payload: KeyIssue, request: Request):
        return mutate(request, 'issue', payload.id, payload)

    @app.put('/api/access/keys/{identifier}')
    def update_key(identifier: str, payload: KeyPermissions, request: Request):
        return mutate(request, 'update', identifier, payload)

    @app.delete('/api/access/keys/{identifier}')
    def revoke_key(identifier: str, request: Request):
        return mutate(request, 'revoke', identifier)
