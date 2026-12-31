"""Owner-authenticated tracking routes shared by web, Windows and Android."""
import json
import sqlite3
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository, TrackingError


class TrackingCommand(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    request_id: str = Field(max_length=36, min_length=32)
    catalog_id: str = Field(max_length=36, min_length=32)
    operation: str = Field(max_length=40)
    payload: dict


PageLimit = Annotated[int, Query(ge=1, le=200)]
PageOffset = Annotated[int, Query(ge=0, le=1000000)]
Search = Annotated[str, Query(max_length=300)]


def create_tracking_router(item_repository_dependency):
    router = APIRouter(prefix='/api/tracking', tags=['Personal tracking'])

    def full_repository(items=Depends(item_repository_dependency)):
        return SQLiteTrackingRepository(items.db_path)

    def repository(visibility: Literal['all', 'normal', 'private'] = 'all',
                   items=Depends(item_repository_dependency)):
        return SQLiteTrackingRepository(items.db_path, visibility=visibility)

    def run(function, *args, **kwargs):
        try:
            return function(*args, **kwargs)
        except TrackingError as error:
            raise HTTPException(error.status, str(error)) from error
        except (ValueError, sqlite3.IntegrityError) as error:
            raise HTTPException(422, str(error)) from error

    @router.get('/info')
    def tracking_info(repo=Depends(full_repository)):
        return run(repo.info)

    @router.get('/targets')
    def tracking_targets(limit: PageLimit = 50, offset: PageOffset = 0, q: Search = '',
                         media_type: Search | None = None, repo=Depends(repository)):
        return run(repo.targets, limit, offset, q, media_type)

    @router.get('/items/{item_id}')
    def tracking_item(item_id: int, repo=Depends(repository)):
        return run(repo.detail, item_id=item_id)

    @router.get('/targets/{target_id}')
    def tracking_target(target_id: str, repo=Depends(repository)):
        return run(repo.detail, target_id=target_id)

    @router.get('/targets/{target_id}/components')
    def tracking_components(target_id: str, limit: PageLimit = 200, offset: PageOffset = 0,
                            q: Search = '', repo=Depends(repository)):
        return run(repo.components, target_id, limit, offset, q)

    @router.get('/history')
    def tracking_history(limit: PageLimit = 50, offset: PageOffset = 0, q: Search = '',
                         media_type: Search | None = None, target_id: Search | None = None,
                         dated: Literal['known', 'unknown'] | None = None,
                         date_from: Search | None = None, date_to: Search | None = None,
                         repo=Depends(repository)):
        return run(repo.history, limit, offset, q, media_type, target_id, dated, date_from, date_to)

    @router.get('/progress')
    def tracking_progress(limit: PageLimit = 50, offset: PageOffset = 0, q: Search = '',
                          media_type: Search | None = None, target_id: Search | None = None,
                          status: Literal['active', 'paused', 'abandoned', 'completed'] | None = None,
                          repo=Depends(repository)):
        return run(repo.progress, limit, offset, q, media_type, target_id, status)

    @router.get('/cycles/{cycle_id}')
    def tracking_cycle(cycle_id: str, repo=Depends(repository)):
        return run(repo.cycle_detail, cycle_id)

    @router.get('/cycles/{cycle_id}/checkpoints')
    def tracking_checkpoints(cycle_id: str, limit: PageLimit = 50, offset: PageOffset = 0, repo=Depends(repository)):
        return run(repo.checkpoints, cycle_id, limit, offset)

    @router.get('/lists')
    def tracking_lists(limit: PageLimit = 50, offset: PageOffset = 0, archived: bool | None = False,
                       repo=Depends(repository)):
        return run(repo.collections, 'list', limit=limit, offset=offset, archived=archived)

    @router.get('/collections')
    def tracking_collections(kind: Literal['all', 'list', 'group'] = 'all',
                             limit: PageLimit = 50, offset: PageOffset = 0, q: Search = '',
                             archived: bool | None = False, repo=Depends(repository)):
        return run(repo.unified_collections, kind, limit, offset, q, archived)

    @router.get('/series-preview')
    def tracking_series_preview(limit: PageLimit = 50, offset: PageOffset = 0, q: Search = '',
                                repo=Depends(repository)):
        return run(repo.series_preview, limit, offset, q)

    @router.get('/series-preview/{candidate_id}')
    def tracking_series_preview_detail(candidate_id: str, limit: PageLimit = 50, offset: PageOffset = 0,
                                       repo=Depends(repository)):
        return run(repo.series_preview, limit, offset, candidate_id=candidate_id)

    @router.get('/lists/{list_id}')
    def tracking_list(list_id: str, limit: PageLimit = 100, offset: PageOffset = 0, repo=Depends(repository)):
        return run(repo.collections, 'list', list_id, limit, offset)

    @router.get('/groups')
    def tracking_groups(limit: PageLimit = 50, offset: PageOffset = 0, repo=Depends(repository)):
        return run(repo.collections, 'group', limit=limit, offset=offset)

    @router.get('/groups/{group_id}')
    def tracking_group(group_id: str, limit: PageLimit = 100, offset: PageOffset = 0, repo=Depends(repository)):
        return run(repo.collections, 'group', group_id, limit, offset)

    @router.get('/export')
    def tracking_export(repo=Depends(full_repository)):
        response = JSONResponse(run(repo.export))
        response.headers['Content-Disposition'] = 'attachment; filename="personal-tracking.json"'
        return response

    @router.post('/commands', openapi_extra={'requestBody': {'required': True, 'content': {
        'application/json': {'schema': TrackingCommand.model_json_schema()}}}})
    async def tracking_command(request: Request, repo=Depends(full_repository)):
        body = bytearray()
        async for part in request.stream():
            body.extend(part)
            if len(body) > 262144:
                raise HTTPException(413, 'Tracking command exceeds 256 KiB')
        try:
            command = TrackingCommand.model_validate_json(body)
        except ValidationError as error:
            raise HTTPException(422, 'Invalid tracking command') from error
        return run(repo.command, command.request_id, command.catalog_id, command.operation, command.payload)

    return router
