"""Shared proposal contract for humans and external agents; no model runtime."""
from typing import Annotated, Any, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, HttpUrl


CONTRIBUTOR_FIELDS = {"authors": "author", "translators": "translator",
                      "illustrators": "illustrator", "editors": "editor",
                      "cover_artists": "cover_artist"}

ENRICHMENT_FIELDS = frozenset({
    "title", "subtitle", "isbn", "authors", "publisher", "publication_year",
    "language", "country", "genre", "format", "pages", "series", "issue_no",
    "edition", "printed_by", "original_title", "original_subtitle",
    "original_publisher", "original_publish_date", "original_country",
    "original_language", "subjects", "plot", "extras", "height",
    "width_mm", "height_mm", "thickness_mm", "weight_g",
}) | frozenset(CONTRIBUTOR_FIELDS)


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SourceNote(StrictModel):
    field: str = Field(max_length=100)
    label: str = Field(min_length=1, max_length=200)
    value: str = Field(max_length=2000)
    reason: str = Field(min_length=1, max_length=2000)


class SourceDetails(StrictModel):
    """Provider descriptions retained once, separate from catalog extras."""
    record_id: str | None = Field(default=None, max_length=200)
    database: str | None = Field(default=None, max_length=500)
    raw_record: str = Field(default="", max_length=20000)
    notes: list[SourceNote] = Field(default_factory=list, max_length=30)
    field_evidence: dict[Annotated[str, Field(max_length=100)], Annotated[str, Field(max_length=2000)]] = Field(default_factory=dict, max_length=40)


class Evidence(StrictModel):
    url: HttpUrl | None = None
    title: str = Field(min_length=1, max_length=500)
    excerpt: str = Field(min_length=1, max_length=2000)
    accessed_at: AwareDatetime


class FieldProposal(StrictModel):
    value: Any
    kind: Literal["source", "measured", "estimated"] = "source"
    evidence: list[Evidence] = Field(min_length=1, max_length=5)


class EnrichmentRequest(StrictModel):
    source: str = Field(min_length=1, max_length=200)
    edition_note: str = Field(min_length=1, max_length=2000)
    changes: dict[str, FieldProposal] = Field(min_length=1, max_length=30)
    source_details: SourceDetails | None = None


class ApplyEnrichment(StrictModel):
    revision: str = Field(min_length=64, max_length=64)
    choices: dict[str, Literal["current", "proposed"]] = Field(max_length=30)


class RevisionRequest(StrictModel):
    revision: str = Field(min_length=64, max_length=64)
