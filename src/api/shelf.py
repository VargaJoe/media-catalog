"""Owner shelf preferences and catalog-local saved filters."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from infrastructure.shelf import ShelfConflict, ShelfRepository


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Identity = Annotated[str, Field(min_length=1, max_length=64)]
Revision = Annotated[int, Field(ge=1, le=2**63 - 1)]
ItemID = Annotated[int, Path(ge=1, le=2**63 - 1)]
Search = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Choices = Annotated[list[Annotated[str, Field(max_length=1000)]], Field(min_length=1, max_length=500)]
Number = Annotated[int, Field(ge=0, le=2**31 - 1)]
Positive = Annotated[int, Field(ge=1, le=2**31 - 1)]
Rating = Annotated[int, Field(ge=0, le=10)]
Missing = Literal['year', 'rating', 'pages', 'runtime', 'trackCount', 'players', 'maxMinutes',
                  'is_audiobook', 'tpb', 'is_tv_series', 'is_expansion']


class Rules(StrictModel):
    query: Search | None = None
    mediaType: Literal['book', 'comic', 'movie', 'game', 'music', 'board_game'] | None = None
    ownership: Literal['owned', 'missing'] | None = None
    listId: Identity | None = None
    gameStore: Search | None = None
    gamePlatform: Search | None = None
    gameKind: Literal['base', 'dlc', 'linked', 'unlinked'] | None = None
    format: Choices | None = None
    genre: Choices | None = None
    publisher: Choices | None = None
    language: Choices | None = None
    country: Choices | None = None
    series: Choices | None = None
    issue_no: Choices | None = None
    tags: Choices | None = None
    series_group: Choices | None = None
    album_artist: Choices | None = None
    label: Choices | None = None
    yearMin: Number | None = None
    yearMax: Number | None = None
    ratingMin: Rating | None = None
    ratingMax: Rating | None = None
    pagesMin: Number | None = None
    pagesMax: Number | None = None
    runtimeMin: Number | None = None
    runtimeMax: Number | None = None
    trackCountMin: Number | None = None
    trackCountMax: Number | None = None
    players: Positive | None = None
    maxMinutes: Positive | None = None
    is_audiobook: bool | None = None
    tpb: bool | None = None
    is_tv_series: bool | None = None
    is_expansion: bool | None = None
    missing: Annotated[list[Missing], Field(min_length=1, max_length=11)] | None = None

    @model_validator(mode='after')
    def check_rules(self):
        rules = self.model_dump(exclude_unset=True)
        if not rules or None in rules.values():
            raise ValueError('Specify at least one rule and omit inactive rules')
        for field in ('year', 'rating', 'pages', 'runtime', 'trackCount'):
            if rules.get(field + 'Min', 0) > rules.get(field + 'Max', 2**31 - 1):
                raise ValueError(f'Invalid {field} range')
        return self


class CatalogCommand(StrictModel):
    catalog_id: Identity


class Privacy(CatalogCommand):
    item_instance: Identity
    private: bool


class Membership(StrictModel):
    id: Identity
    revision: Revision
    member: bool


class Lists(CatalogCommand):
    item_instance: Identity
    target_id: Identity
    changes: list[Membership] = Field(max_length=500)
    new_name: Name | None = None

    @model_validator(mode='after')
    def check_changes(self):
        if not self.changes and not self.new_name:
            raise ValueError('Specify a change or create a list')
        if len({change.id for change in self.changes}) != len(self.changes):
            raise ValueError('Specify each list only once')
        return self


class Group(CatalogCommand):
    name: Name
    description: str = Field(default='', max_length=4000)
    version: int = Field(ge=1, le=1)
    rules: Rules


class UpdateGroup(Group):
    revision: Revision


class DeleteGroup(CatalogCommand):
    revision: Revision


def create_shelf_router(item_repository_dependency):
    router = APIRouter(prefix='/api/shelf', tags=['Shelf'])

    def repository(items=Depends(item_repository_dependency)):
        try:
            yield ShelfRepository(items.db_path)
        except ShelfConflict as error:
            raise HTTPException(409, str(error)) from error

    @router.get('')
    def snapshot(repo=Depends(repository)):
        return repo.snapshot()

    @router.put('/items/{item_id}/privacy')
    def set_privacy(item_id: ItemID, body: Privacy, repo=Depends(repository)):
        return repo.set_privacy(item_id, **body.model_dump())

    @router.put('/items/{item_id}/lists')
    def set_lists(item_id: ItemID, body: Lists, repo=Depends(repository)):
        return repo.set_lists(item_id, **body.model_dump())

    @router.post('/groups')
    def create_group(body: Group, repo=Depends(repository)):
        return repo.save_group(**body.model_dump(exclude_none=True))

    @router.put('/groups/{group_id}')
    def update_group(group_id: str, body: UpdateGroup, repo=Depends(repository)):
        return repo.save_group(group_id=group_id, **body.model_dump(exclude_none=True))

    @router.delete('/groups/{group_id}')
    def delete_group(group_id: str, body: DeleteGroup, repo=Depends(repository)):
        return repo.delete_group(group_id, **body.model_dump())

    return router
