"""Catalog operations shared by the UI, REST clients and the MCP adapter."""
from fastapi import Depends, HTTPException, Query, Response, Request
from api.agent_auth import agent_identity
from sqlalchemy import or_

from domain.enrichment import CONTRIBUTOR_FIELDS, ENRICHMENT_FIELDS, ApplyEnrichment, EnrichmentRequest, RevisionRequest
from domain.models import MEDIA_TYPES, ItemPersonUpdate
from infrastructure.enrichment_repository import EnrichmentRepository
from infrastructure.models import ItemPersonModel, MediaItemModel


def install_enrichment_routes(app, get_repository, search_books):
    @app.put("/api/items/{item_id}/people-links/{link_id}", tags=["catalog"])
    def update_contributor_link(item_id: int, link_id: int, payload: ItemPersonUpdate,
                                repo=Depends(get_repository)):
        """Update one exact relationship, including a person's multiple roles."""
        with repo.SessionLocal() as db:
            link = db.query(ItemPersonModel).filter_by(id=link_id, item_id=item_id).first()
            if link is None:
                raise HTTPException(404, "Contributor link not found")
            link.role_type = payload.role_type
            link.character_name = payload.character_name
            result = {"id": link.id, "item_id": item_id, "person_id": link.person_id,
                      "role_type": link.role_type, "character_name": link.character_name}
            db.commit()
            return result

    @app.delete("/api/items/{item_id}/people-links/{link_id}", tags=["catalog"])
    def delete_contributor_link(item_id: int, link_id: int, repo=Depends(get_repository)):
        """Remove one role without deleting another role of the same person."""
        with repo.SessionLocal() as db:
            link = db.query(ItemPersonModel).filter_by(id=link_id, item_id=item_id).first()
            if link is None:
                raise HTTPException(404, "Contributor link not found")
            db.delete(link)
            db.commit()
            return {"message": "Contributor link removed"}

    @app.get("/api/catalog-page", tags=["catalog"])
    def catalog_page(media_type: str | None = None, language: str | None = None,
                     genre: str | None = None, q: str | None = None,
                     missing: str | None = None,
                     after_id: int | None = Query(None, ge=0),
                     offset: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=100),
                     repo=Depends(get_repository), request: Request = None):
        """Bounded catalog read for agents/batches. Language and genre are literal case-insensitive matches.

        Use next_after_id for batches that fill missing fields while traversing;
        offset pagination is for stable browsing. No external search is performed.
        """
        if media_type and media_type not in MEDIA_TYPES:
            raise HTTPException(422, "Unsupported media type")
        if missing and missing not in ENRICHMENT_FIELDS:
            raise HTTPException(422, "Unsupported missing-field filter")
        with repo.SessionLocal() as db:
            query = db.query(MediaItemModel)
            credential = agent_identity(request)
            if credential is not None:
                query = query.filter(MediaItemModel.media_type.in_(credential.types_for("read")))
            if media_type:
                query = query.filter(MediaItemModel.media_type == media_type)
            if language:
                query = query.filter(MediaItemModel.language.ilike(language.replace("%", "\\%").replace("_", "\\_"), escape="\\"))
            if genre:
                query = query.filter(MediaItemModel.genre.ilike(genre.replace("%", "\\%").replace("_", "\\_"), escape="\\"))
            if q:
                pattern = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
                query = query.filter(or_(MediaItemModel.title.ilike(pattern, escape="\\"),
                                        MediaItemModel.authors.ilike(pattern, escape="\\"),
                                        MediaItemModel.isbn.ilike(pattern, escape="\\")))
            if missing:
                if missing in CONTRIBUTOR_FIELDS:
                    linked = db.query(ItemPersonModel).filter(
                        ItemPersonModel.item_id == MediaItemModel.id,
                        ItemPersonModel.role_type == CONTRIBUTOR_FIELDS[missing]).exists()
                    query = query.filter(~linked)
                    if missing == "authors":
                        query = query.filter(or_(MediaItemModel.authors.is_(None), MediaItemModel.authors == ""))
                else:
                    column = getattr(MediaItemModel, missing)
                    query = query.filter(or_(column.is_(None), column == ""))
            total = query.count()
            if after_id is not None:
                if offset:
                    raise HTTPException(422, "Use after_id or offset, not both")
                query = query.filter(MediaItemModel.id > after_id)
            rows = query.order_by(MediaItemModel.id).offset(offset).limit(limit).all()
            has_more = bool(rows) and query.filter(MediaItemModel.id > rows[-1].id).first() is not None
            return {"items": [repo._model_to_domain(row) for row in rows], "total": total,
                    "next_offset": offset + len(rows) if after_id is None and has_more else None,
                    "next_after_id": rows[-1].id if has_more else None}

    @app.get("/api/enrichment-fields", tags=["enrichment"])
    def enrichment_fields():
        """Writable researched fields. Original measurements have unknown units; use explicit *_mm fields."""
        return {"media_types": ["book"], "fields": sorted(ENRICHMENT_FIELDS),
                "units": {"width_mm": "mm", "height_mm": "mm", "thickness_mm": "mm", "weight_g": "g"},
                "authors_separator": ";", "contributor_roles": CONTRIBUTOR_FIELDS,
                "evidence_verified_by_server": False}

    @app.get("/api/items/{item_id}/metadata-search", tags=["enrichment"])
    def metadata_search(item_id: int, response: Response, source: str = "openlibrary",
                        repo=Depends(get_repository)):
        """Search one selected book using its ISBN or title/author; never modifies the catalog.

        External agents may research independently when no usable result is returned,
        then submit sourced proposals through the same enrichment API.
        """
        item = repo.get_by_id(item_id)
        if not item:
            raise HTTPException(404, "Item not found")
        if item.media_type != "book":
            raise HTTPException(422, "Internal metadata search currently supports books")
        return search_books(response=response, source=source, isbn=item.isbn,
                            title=None if item.isbn else item.title,
                            author=None if item.isbn else item.authors)

    @app.post("/api/items/{item_id}/enrichment/preview", tags=["enrichment"])
    def preview_enrichment(item_id: int, payload: EnrichmentRequest, repo=Depends(get_repository)):
        """Dry-run: validate evidence/fields and compare current/proposed values without saving anything."""
        return EnrichmentRepository(repo).preview(item_id, payload)

    @app.post("/api/items/{item_id}/enrichment", tags=["enrichment"])
    def propose_enrichment(item_id: int, payload: EnrichmentRequest, repo=Depends(get_repository)):
        """Save a proposal for UI or agent review. No catalog fields change."""
        return EnrichmentRepository(repo).create(item_id, payload)

    @app.get("/api/items/{item_id}/enrichment", tags=["enrichment"])
    def enrichment_history(item_id: int, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100),
                           repo=Depends(get_repository)):
        return EnrichmentRepository(repo).history(item_id, offset, limit)

    @app.get("/api/enrichment/{proposal_id}", tags=["enrichment"])
    def get_enrichment(proposal_id: str, repo=Depends(get_repository)):
        """Fresh comparison and revision. Re-read after 409; never blindly retry an apply."""
        return EnrichmentRepository(repo).get(proposal_id)

    @app.post("/api/enrichment/{proposal_id}/apply", tags=["enrichment"])
    def apply_enrichment(proposal_id: str, payload: ApplyEnrichment, repo=Depends(get_repository)):
        """Apply explicit current/proposed choices atomically with history. Same operation for UI and agents."""
        return EnrichmentRepository(repo).apply(proposal_id, payload)

    @app.post("/api/enrichment/{proposal_id}/undo", tags=["enrichment"])
    def undo_enrichment(proposal_id: str, payload: RevisionRequest, repo=Depends(get_repository)):
        """Undo only if changed fields still equal their applied values; otherwise return 409."""
        return EnrichmentRepository(repo).undo(proposal_id, payload)
