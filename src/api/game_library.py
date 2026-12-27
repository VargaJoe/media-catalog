"""Game library routes using the normal per-media item permissions."""
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Request
from pydantic import BaseModel

from api.agent_auth import agent_identity, require_agent_media_type
from domain.game_library import (GameConflict, GameContract, GameDetails, GameGone, GameOwnership,
                                 GameOwnershipUpdate, OwnershipKey, SourceIdentity)
from domain.models import MediaItem


class OwnershipReceipt(BaseModel):
    key: OwnershipKey


class GameOwnershipSummary(GameContract):
    """Card and filter fields without source evidence or purchase details."""
    key: OwnershipKey
    store: str | None
    platform: str | None


class GameSummaryItem(GameContract):
    item_id: int
    is_dlc: bool
    base_game_id: int | None
    base_game_title: str | None
    ownerships: list[GameOwnershipSummary]


class GameLibrarySummary(GameContract):
    items: list[GameSummaryItem]


def game_operation(operation, *args, **kwargs):
    """Keep expected conflicts and missing records out of server error responses."""
    try:
        return operation(*args, **kwargs)
    except GameGone as error:
        raise HTTPException(410, str(error)) from error
    except GameConflict as error:
        raise HTTPException(409, str(error)) from error
    except PermissionError as error:
        raise HTTPException(403, "Media type is outside the client permissions") from error
    except KeyError as error:
        raise HTTPException(404, "Game or ownership not found") from error


def game_permissions(request, action):
    require_agent_media_type(request, "game", action=action)
    credential = agent_identity(request)
    return credential.types_for(action) if credential is not None else None


def create_game_library_router(get_repository):
    router = APIRouter(tags=["Game library"])

    @router.get("/api/game-library/summary", response_model=GameLibrarySummary)
    def summary(request: Request, repo=Depends(get_repository)):
        return game_operation(repo.game_library_summary,
                              allowed_media_types=game_permissions(request, "read"))

    @router.get("/api/items/by-source", response_model=MediaItem)
    def lookup(namespace: str, key: str, request: Request, repo=Depends(get_repository)):
        allowed = game_permissions(request, "read")
        # Use the same validation for query parameters as for create/attach bodies.
        from pydantic import ValidationError
        try:
            identity = SourceIdentity(namespace=namespace, key=key)
        except ValidationError as error:
            raise HTTPException(422, "Invalid source identity") from error
        item = game_operation(repo.lookup_source_identity, identity, allowed_media_types=allowed)
        if item is None:
            raise HTTPException(404, "Source identity not found")
        return item

    @router.get("/api/items/{item_id}/source-identities", response_model=list[SourceIdentity])
    def identities(item_id: int, request: Request, repo=Depends(get_repository)):
        return game_operation(repo.get_source_identities, item_id,
                              allowed_media_types=game_permissions(request, "read"))

    @router.put("/api/items/{item_id}/source-identities", response_model=SourceIdentity)
    def attach(item_id: int, identity: SourceIdentity, request: Request, repo=Depends(get_repository)):
        game_operation(repo.attach_source_identity, item_id, identity,
                       allowed_media_types=game_permissions(request, "update"))
        return identity

    @router.get("/api/items/{item_id}/game", response_model=GameDetails)
    def details(item_id: int, request: Request, repo=Depends(get_repository)):
        return game_operation(repo.get_game_details, item_id,
                              allowed_media_types=game_permissions(request, "read"))

    @router.put("/api/items/{item_id}/game", response_model=GameDetails)
    def set_details(item_id: int, details: GameDetails, request: Request, repo=Depends(get_repository)):
        return game_operation(repo.set_game_details, item_id, details,
                              allowed_media_types=game_permissions(request, "update"))

    @router.get("/api/items/{item_id}/ownerships", response_model=list[GameOwnership])
    def ownerships(item_id: int, request: Request, repo=Depends(get_repository)):
        return game_operation(repo.list_game_ownerships, item_id,
                              allowed_media_types=game_permissions(request, "read"))

    @router.post("/api/items/{item_id}/ownerships", response_model=OwnershipReceipt)
    def add_ownership(item_id: int, ownership: GameOwnership, request: Request, repo=Depends(get_repository)):
        game_operation(repo.create_game_ownership, item_id, ownership,
                       allowed_media_types=game_permissions(request, "create"))
        return OwnershipReceipt(key=ownership.key)

    @router.put("/api/items/{item_id}/ownerships/{key}", response_model=OwnershipReceipt)
    def edit_ownership(item_id: int, key: Annotated[str, Path(min_length=1, max_length=200,
                       pattern=r"^[A-Za-z0-9._:-]+$")], changes: GameOwnershipUpdate,
                       request: Request, repo=Depends(get_repository)):
        game_operation(repo.update_game_ownership, item_id, key, changes,
                       allowed_media_types=game_permissions(request, "update"))
        return OwnershipReceipt(key=key)

    @router.delete("/api/items/{item_id}/ownerships/{key}", response_model=OwnershipReceipt)
    def remove_ownership(item_id: int, key: Annotated[str, Path(min_length=1, max_length=200,
                         pattern=r"^[A-Za-z0-9._:-]+$")], request: Request, repo=Depends(get_repository)):
        deleted = game_operation(repo.delete_game_ownership, item_id, key,
                                 allowed_media_types=game_permissions(request, "delete"))
        if not deleted:
            raise HTTPException(404, "Ownership not found")
        return OwnershipReceipt(key=key)

    return router
