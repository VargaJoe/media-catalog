import os
import asyncio
from contextlib import suppress
from contextlib import asynccontextmanager
from pathlib import Path
from dotenv import load_dotenv

# Load explicit configuration before importing modules that read environment settings.
PROJECT_ROOT = Path(os.getenv("MEDIA_CATALOG_RESOURCE_DIR", str(Path(__file__).resolve().parents[2])))
env_file = os.getenv("MEDIA_CATALOG_ENV_FILE", str(PROJECT_ROOT / ".env"))
if env_file:
    load_dotenv(env_file, override=False, interpolate=False)

from api.auth import OwnerAuth, install_owner_auth
from api.agent_auth import (AgentAuth, agent_identity, require_agent_media_type,
                            require_agent_item_read, filter_agent_items)
from api.book_photo import create_photo_router
from api.game_library import create_game_library_router, game_operation
from api.cover_assets import create_cover_router
from api.shelf import create_shelf_router
from domain.game_library import GameConflict
from api.clz_uploads import CLZCoverUploads, receive_cover_batch, upload_owner

from fastapi import FastAPI, HTTPException, Depends, UploadFile, File, Form, Query, Response, Request
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from typing import List, Optional
import shutil
import json
import base64
import uuid
import threading
import time
import tempfile
from io import BytesIO
from pydantic import BaseModel
from domain.enrichment import SourceDetails

from domain.models import (
    CoverListConflict,
    MEDIA_TYPES,
    TYPE_METADATA_MODELS,
    ItemPerson,
    ItemPersonCreate,
    ItemPersonUpdate,
    MediaItem,
    MediaItemCreate,
    MediaItemUpdate,
    Person,
    PersonCreate,
    PersonUpdate,
)
from repositories.item_repository import ItemRepository
from repositories.person_repository import PersonRepository
from repositories.item_person_repository import ItemPersonRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.catalog_backup import check_database
from infrastructure.clz_xml_parser import parse_clz_xml
from infrastructure.clz_preview_catalog import CLZPreviewConflict, ReadOnlyCLZCatalog
from infrastructure.oszk_book_search import search_oszk, oszk_available
from domain.clz_import_service import CLZImportService, COVER_EXTENSIONS, normalize_cover_reference
from domain.clz_identity import ImportVolumeGroupConflict
from infrastructure.external_book_search import (
    search_open_library,
    import_remote_cover,
    search_mokka_z3950,
    search_google_gemini,
    build_mokka_query_debug,
    gemini_available,
    google_books_available,
    search_google_books,
)

# Load configuration
CONFIG_FILE = PROJECT_ROOT / "library-config.json"
if CONFIG_FILE.exists():
    with open(CONFIG_FILE, 'r') as f:
        config = json.load(f)
else:
    config = {"media_dir": "media"}

# Set media directory - can be absolute or relative to project root
media_dir_path = Path(os.getenv("MEDIA_CATALOG_MEDIA_DIR", config["media_dir"]))
if media_dir_path.is_absolute():
    MEDIA_DIR = media_dir_path
else:
    MEDIA_DIR = PROJECT_ROOT / media_dir_path

STATIC_DIR = PROJECT_ROOT / "static"

@asynccontextmanager
async def catalog_lifespan(_app: FastAPI):
    # The repositories use library.db relative to the server working directory.
    # Check an existing catalog before any repository can migrate or write to it.
    database = Path.cwd() / "library.db"
    if database.exists() or database.is_symlink():
        check_database(database)
    async def expire_cover_uploads():
        while True:
            await asyncio.sleep(60)
            _app.state.clz_cover_uploads.expire()

    expiry_task = asyncio.create_task(expire_cover_uploads())
    try:
        yield
    finally:
        expiry_task.cancel()
        with suppress(asyncio.CancelledError):
            await expiry_task
        _app.state.clz_cover_uploads.close()


from api.version import APP_VERSION

app = FastAPI(title="media-catalog", version=APP_VERSION, lifespan=catalog_lifespan)

install_owner_auth(app, OwnerAuth.from_environment(), agent_auth=AgentAuth.from_environment(
    public_directories=(STATIC_DIR, MEDIA_DIR)))
app.state.clz_staged_covers = True
app.state.clz_cover_uploads = CLZCoverUploads()

# Dependency injection for repositories
repository_init_lock = threading.RLock()

def get_item_repository() -> ItemRepository:
    with repository_init_lock:
        return SQLiteItemRepository()

app.include_router(create_photo_router(get_item_repository, MEDIA_DIR))
app.include_router(create_game_library_router(get_item_repository))
app.include_router(create_cover_router(get_item_repository, MEDIA_DIR))
app.state.scoped_covers = 1
app.state.cover_actions = 1
app.state.cover_list_guard = 1
from api.tracking import create_tracking_router
app.include_router(create_tracking_router(get_item_repository))
app.state.personal_tracking = 1
app.include_router(create_shelf_router(get_item_repository))
app.state.shelf_tools = 1
app.state.creator_summary = 1

def get_person_repository() -> PersonRepository:
    with repository_init_lock:
        return SQLitePersonRepository()

def get_item_person_repository() -> ItemPersonRepository:
    with repository_init_lock:
        return SQLiteItemPersonRepository()

class ClientFiles(StaticFiles):
    """Revalidate the web client together after a server update."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if path.endswith((".html", ".js", ".css")):
            response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", ClientFiles(directory=str(STATIC_DIR)), name="static")

# Serve layouts separately for better organization
layouts_dir = STATIC_DIR / "layouts"
if layouts_dir.exists():
    app.mount("/layouts", ClientFiles(directory=str(layouts_dir)), name="layouts")

# Serve media files (covers, etc.)
app.mount("/media", StaticFiles(directory=str(MEDIA_DIR)), name="media")

# Root route - serve index.html
@app.get("/")
async def root():
    """Serve the main SPA index.html"""
    return FileResponse(str(STATIC_DIR / "index.html"), headers={"Cache-Control": "no-cache"})

# ============== Cover Upload API ==============

class BookSearchResultModel(BaseModel):
    title: str
    subtitle: Optional[str] = None
    authors: List[str] = []
    publisher: Optional[str] = None
    publication_year: Optional[int] = None
    isbn: Optional[str] = None
    cover_url: Optional[str] = None
    language: Optional[str] = None
    genre: Optional[str] = None
    series: Optional[str] = None
    issue_no: Optional[str] = None
    edition: Optional[str] = None
    format: Optional[str] = None
    pages: Optional[int] = None
    printed_by: Optional[str] = None
    original_title: Optional[str] = None
    original_subtitle: Optional[str] = None
    original_publisher: Optional[str] = None
    original_publish_date: Optional[str] = None
    original_country: Optional[str] = None
    original_language: Optional[str] = None
    width: Optional[str] = None
    height: Optional[str] = None
    extras: Optional[str] = None
    links: List[str] = []
    search_grounded: Optional[bool] = None
    source: str
    source_id: Optional[str] = None
    source_urls: List[str] = []
    edition_match: str = "unverified"
    width_mm: Optional[float] = None
    height_mm: Optional[float] = None
    thickness_mm: Optional[float] = None
    source_details: Optional[SourceDetails] = None
    translators: List[str] = []
    illustrators: List[str] = []
    editors: List[str] = []
    cover_artists: List[str] = []
    subjects: Optional[str] = None


class CoverImportRequest(BaseModel):
    cover_url: str

@app.post("/api/upload-cover")
async def upload_cover(file: UploadFile = File(...)):
    """Upload a cover image file."""
    # Validate file type
    if not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="File must be an image")

    # Validate file size (max 5MB)
    file_size = 0
    content = await file.read()
    file_size = len(content)

    if file_size > 5 * 1024 * 1024:  # 5MB
        raise HTTPException(status_code=400, detail="File size must be less than 5MB")

    # Generate unique filename
    file_extension = os.path.splitext(file.filename)[1]
    import uuid
    unique_filename = f"{uuid.uuid4()}{file_extension}"

    # Save file
    covers_dir = MEDIA_DIR / "covers"
    covers_dir.mkdir(exist_ok=True)
    file_path = covers_dir / unique_filename

    with open(file_path, "wb") as buffer:
        buffer.write(content)

    return {"filename": unique_filename, "message": "Cover uploaded successfully"}

# ============== External Search API ==============

# Bound internal-provider work even when an external agent runs a catalog batch.
# This budget is per server process, not a promise about the agent's own web tools.
_SEARCH_LOCKS = {source: threading.Lock() for source in ("openlibrary", "mokka", "gemini", "googlebooks", "oszk")}
_SEARCH_NEXT = {source: 0.0 for source in _SEARCH_LOCKS}

@app.get("/api/book-search", response_model=List[BookSearchResultModel])
def search_books_external(
    response: Response,
    isbn: Optional[str] = None,
    title: Optional[str] = None,
    author: Optional[str] = None,
    source: str = "openlibrary"
):
    if not isbn and not title and not author:
        raise HTTPException(status_code=400, detail="Provide ISBN or title/author")

    if source not in _SEARCH_LOCKS:
        raise HTTPException(status_code=400, detail="Unsupported source")
    lock = _SEARCH_LOCKS[source]
    if not lock.acquire(blocking=False):
        raise HTTPException(429, "A search is already running for this source", headers={"Retry-After": "5" if source == "oszk" else "2"})
    if time.monotonic() < _SEARCH_NEXT[source]:
        lock.release()
        raise HTTPException(429, "Wait before the next search", headers={"Retry-After": "5" if source == "oszk" else "2"})

    try:
        if source == "openlibrary":
            results = search_open_library(title=title, author=author, isbn=isbn)
        elif source == "oszk":
            if not oszk_available():
                raise HTTPException(status_code=503, detail="OSZK search requires PyZ3950 and pymarc")
            results = search_oszk(title=title, author=author, isbn=isbn)
        elif source == "mokka":
            if response is not None:
                debug_queries = build_mokka_query_debug(isbn, title, author)
                if debug_queries:
                    encoded = base64.b64encode(
                        json.dumps(debug_queries, ensure_ascii=False).encode("utf-8")
                    ).decode("ascii")
                    response.headers["X-Mokka-Queries-Base64"] = encoded
                    response.headers["X-Mokka-Query-Count"] = str(len(debug_queries))
            results = search_mokka_z3950(title=title, author=author, isbn=isbn)
        elif source == "gemini":
            results = search_google_gemini(title=title, author=author, isbn=isbn)
        elif source == "googlebooks":
            if not google_books_available():
                raise HTTPException(status_code=503, detail="Google Books API key is not configured")
            results = search_google_books(title=title, author=author, isbn=isbn)
        else:
            raise HTTPException(status_code=400, detail="Unsupported source")
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except TimeoutError:
        raise HTTPException(status_code=504, detail="Search timed out. Please try again.")
    except Exception as exc:
        message = str(exc)
        if "rate limit" in message.lower():
            raise HTTPException(status_code=429, detail="Rate limit reached. Please try again later.", headers={"Retry-After": "60"})
        if "timeout" in message.lower():
            raise HTTPException(status_code=504, detail="Search timed out. Please try again.")
        raise HTTPException(status_code=500, detail=f"Search failed: {exc}")
    finally:
        _SEARCH_NEXT[source] = time.monotonic() + (5.0 if source == "oszk" else 1.0)
        lock.release()

    return [BookSearchResultModel(**result.__dict__) for result in results]


@app.get("/api/book-search/sources")
def get_book_search_sources():
    sources = [
        {
            "id": "oszk",
            "label": "OSZK NEKTÁR (Hungarian editions)",
            "available": oszk_available(),
            "description": "Hungarian national library; bibliographic data and approximate height, not full physical dimensions",
        },
        {
            "id": "openlibrary",
            "label": "Open Library",
            "available": True,
            "description": "Open data catalog",
        },
        {
            "id": "mokka",
            "label": "MOKKA (Z39.50)",
            "available": True,
            "description": "Hungarian union catalog",
        },
    ]

    if google_books_available():
        sources.append({"id": "googlebooks", "label": "Google Books", "available": True,
                        "description": "Edition metadata (separate Google Books API key)"})

    if gemini_available():
        sources.append({
            "id": "gemini",
            "label": "Google Gemini",
            "available": True,
            "description": "AI-assisted metadata search",
        })

    return sources


@app.post("/api/book-search/cover")
def import_cover_from_search(payload: CoverImportRequest):
    try:
        cover_path = import_remote_cover(payload.cover_url, MEDIA_DIR)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to import cover: {exc}")

    return {"cover_path": cover_path}

# ============== Items API ==============

# Item routes
@app.get("/api/items", response_model=List[MediaItem])
def get_items(
    response: Response,
    media_type: Optional[str] = None,
    repo: ItemRepository = Depends(get_item_repository), request: Request = None
):
    """Get all items, optionally filtered by a supported media type."""
    if media_type and media_type != "all" and media_type not in MEDIA_TYPES:
        raise HTTPException(status_code=400, detail=f"Invalid media_type. Allowed: {MEDIA_TYPES}")
    if agent_identity(request) is None:
        response.headers["X-Catalog-Features"] = "summary.byType/1"
    return filter_agent_items(request, repo.get_all(media_type=media_type))


class ItemSummary(BaseModel):
    id: int
    media_type: str
    pages: Optional[int] = None
    issue_no: Optional[str] = None
    runtime: Optional[int] = None
    track_count: Optional[int] = None
    platform: Optional[str] = None
    min_players: Optional[int] = None
    max_players: Optional[int] = None


@app.get("/api/item-summaries", response_model=List[ItemSummary], response_model_exclude_none=True)
def get_item_summaries(
    request: Request,
    ids: str = Query(max_length=2000, pattern=r"^[1-9][0-9]{0,18}(,[1-9][0-9]{0,18})*$"),
    repo: ItemRepository = Depends(get_item_repository),
):
    """Return one shelf summary per requested item, for up to 100 distinct IDs."""
    if request.query_params.multi_items() != [("ids", ids)]:
        raise HTTPException(422, "Expected a single comma-separated ids parameter")
    item_ids = list(dict.fromkeys(int(value) for value in ids.split(",")))
    if len(item_ids) > 100 or any(value > 2**63 - 1 for value in item_ids):
        raise HTTPException(422, "Expected up to 100 unique positive SQLite item IDs")
    credential = agent_identity(request)
    allowed_types = credential.types_for("read") if credential is not None else MEDIA_TYPES
    return repo.get_item_summaries(item_ids, allowed_media_types=allowed_types)


@app.get("/api/items/search", response_model=List[MediaItem])
def search_items(query: str, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Search items."""
    return filter_agent_items(request, repo.search(query))


class CreatorLabel(BaseModel):
    item_id: int
    creator: str


class CreatorSummary(BaseModel):
    items: List[CreatorLabel]


@app.get("/api/items/creator-summary", response_model=CreatorSummary)
def get_creator_summary(repo: ItemRepository = Depends(get_item_repository)):
    """Return creator labels for catalog ordering across media types."""
    return {"items": [{"item_id": item_id, "creator": creator}
                      for item_id, creator in repo.get_creator_summary().items()]}


@app.get("/api/items/{item_id}", response_model=MediaItem)
def get_item(item_id: int, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Get an item by ID."""
    item = repo.get_by_id(item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    require_agent_item_read(request, item)
    return item

@app.post("/api/items", response_model=MediaItem)
def create_item(item: MediaItemCreate, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Create a new item."""
    require_agent_media_type(request, item.media_type, action="create")
    credential = agent_identity(request)
    created = (game_operation(repo.create, item, allowed_media_types=credential.types_for("create"))
               if credential is not None else game_operation(repo.create, item))
    if item.source_identity is not None and credential is not None and "game" not in credential.types_for("read"):
        # A retry returns a stable ID without revealing edits made since create.
        return MediaItem.model_validate({**item.model_dump(exclude={"source_identity", "game", "ownerships"}),
                                         "id": created.id})
    return created

@app.put("/api/items/{item_id}", response_model=MediaItem)
def update_item(item_id: int, item: MediaItemUpdate, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Update an existing item."""
    credential = agent_identity(request)
    if credential is not None:
        existing = repo.get_by_id(item_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Item not found")
        proposed_type = item.media_type if "media_type" in item.model_fields_set else existing.media_type
        require_agent_media_type(request, proposed_type, existing_type=existing.media_type)
    try:
        updated_item = (repo.update(item_id, item, allowed_media_types=credential.types_for("update"),
                                    cover_delete_types=credential.types_for("delete"))
                        if credential is not None else repo.update(item_id, item))
    except PermissionError as error:
        raise HTTPException(403, str(error)) from error
    except (GameConflict, CoverListConflict) as error:
        raise HTTPException(409, str(error)) from error
    if not updated_item:
        raise HTTPException(status_code=404, detail="Item not found")
    return updated_item

@app.delete("/api/items/{item_id}")
def delete_item(item_id: int, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Delete an item."""
    credential = agent_identity(request)
    if credential is not None:
        existing = repo.get_by_id(item_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Item not found")
        require_agent_media_type(request, existing.media_type, action="delete")
    try:
        deleted = (repo.delete(item_id, allowed_media_types=credential.types_for("delete"))
                   if credential is not None else repo.delete(item_id))
    except PermissionError as error:
        raise HTTPException(403, str(error)) from error
    except ImportVolumeGroupConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except GameConflict as error:
        raise HTTPException(409, str(error)) from error
    if not deleted:
        raise HTTPException(status_code=404, detail="Item not found")
    return {"message": "Item deleted"}

@app.post("/api/items/{item_id}/covers")
async def upload_cover(item_id: int, cover: UploadFile = File(...), repo: ItemRepository = Depends(get_item_repository)):
    """Upload a cover image for a book."""
    item = repo.get_by_id(item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    # Validate file type
    if not cover.content_type.startswith('image/'):
        raise HTTPException(status_code=400, detail="Only image files are allowed")

    # Create covers directory if it doesn't exist
    covers_dir = MEDIA_DIR / "covers"
    covers_dir.mkdir(exist_ok=True)

    # Generate filename
    file_extension = Path(cover.filename).suffix
    # Cover paths are immutable: a later upload must not silently overwrite an
    # earlier cover or conflict with a selected Android catalog folder's media.
    cover_filename = f"{item_id}_{uuid.uuid4().hex}_cover{file_extension}"
    cover_path = covers_dir / cover_filename

    # Save the file
    try:
        with open(cover_path, "wb") as buffer:
            shutil.copyfileobj(cover.file, buffer)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to save cover: {str(e)}")

    # Update book with cover path
    current_covers = []
    if item.covers:
        try:
            current_covers = json.loads(item.covers)
        except ValueError:
            current_covers = None
        if not isinstance(current_covers, list):
            cover_path.unlink(missing_ok=True)
            raise HTTPException(409, "Existing cover list cannot be updated")

    # Add new cover to the list
    cover_url = f"covers/{cover_filename}"
    if cover_url not in current_covers:
        current_covers.append(cover_url)

    # Update book
    update_data = MediaItemUpdate(covers=json.dumps(current_covers), expected_covers=item.covers)
    try:
        updated_item = repo.update(item_id, update_data)
    except CoverListConflict as error:
        cover_path.unlink(missing_ok=True)
        raise HTTPException(409, str(error)) from error
    if not updated_item:
        cover_path.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail="Failed to update item with cover")

    return {"message": "Cover uploaded successfully", "cover_path": cover_url}

@app.delete("/api/covers/{cover_path:path}")
def delete_cover(cover_path: str, repo: ItemRepository = Depends(get_item_repository)):
    """Delete a cover image."""
    # Find the book that has this cover
    items = repo.get_all()
    item_to_update = None
    updated_covers = []

    for item in items:
        if item.covers:
            try:
                covers = json.loads(item.covers)
                if cover_path in covers:
                    item_to_update = item
                    updated_covers = [c for c in covers if c != cover_path]
                    break
            except:
                continue

    if not item_to_update:
        raise HTTPException(status_code=404, detail="Cover not found")

    # Delete the file
    cover_file_path = MEDIA_DIR / cover_path
    if cover_file_path.exists():
        try:
            cover_file_path.unlink()
        except Exception as e:
            # Log error but continue
            print(f"Failed to delete cover file: {e}")

    # Update book
    update_data = MediaItemUpdate(covers=json.dumps(updated_covers) if updated_covers else None)
    repo.update(item_to_update.id, update_data)

    return {"message": "Cover deleted successfully"}

# ============== People API ==============

@app.get("/api/people", response_model=List[Person])
def get_people(repo: PersonRepository = Depends(get_person_repository)):
    """Get all people."""
    return repo.get_all()

@app.get("/api/people/search", response_model=List[Person])
def search_people(query: str, repo: PersonRepository = Depends(get_person_repository)):
    """Search people by name."""
    return repo.search(query)


@app.get("/api/people/{person_id}", response_model=Person)
def get_person(person_id: int, repo: PersonRepository = Depends(get_person_repository)):
    """Get a person by ID."""
    person = repo.get_by_id(person_id)
    if not person:
        raise HTTPException(status_code=404, detail="Person not found")
    return person

@app.post("/api/people", response_model=Person)
def create_person(person: PersonCreate, repo: PersonRepository = Depends(get_person_repository)):
    """Create a new person."""
    return repo.create(person)

@app.put("/api/people/{person_id}", response_model=Person)
def update_person(person_id: int, person: PersonUpdate, repo: PersonRepository = Depends(get_person_repository)):
    """Update an existing person."""
    updated_person = repo.update(person_id, person)
    if not updated_person:
        raise HTTPException(status_code=404, detail="Person not found")
    return updated_person

@app.delete("/api/people/{person_id}")
def delete_person(person_id: int, repo: PersonRepository = Depends(get_person_repository)):
    """Delete a person."""
    if not repo.delete(person_id):
        raise HTTPException(status_code=404, detail="Person not found")
    return {"message": "Person deleted"}

# ============== Item-Person Relationships API ==============

@app.get("/api/items/{item_id}/people", response_model=List[ItemPerson])
def get_people_for_item(item_id: int, repo: ItemPersonRepository = Depends(get_item_person_repository),
                        request: Request = None, item_repo: ItemRepository = Depends(get_item_repository)):
    """Get all people associated with a book (with roles)."""
    if agent_identity(request) is not None:
        item = item_repo.get_by_id(item_id)
        if not item:
            raise HTTPException(404, "Item not found")
        require_agent_item_read(request, item)
    return repo.get_people_for_item(item_id)

@app.post("/api/items/{item_id}/people", response_model=ItemPerson)
def add_person_to_item(item_id: int, person_data: ItemPersonCreate, repo: ItemPersonRepository = Depends(get_item_person_repository)):
    """Add a person to a book with a specific role."""
    return repo.add_person_to_item(item_id, person_data)

@app.put("/api/items/{item_id}/people/{person_id}", response_model=ItemPerson)
def update_person_role(item_id: int, person_id: int, role_data: ItemPersonUpdate, repo: ItemPersonRepository = Depends(get_item_person_repository)):
    """Update the role of a person in a book."""
    updated = repo.update_person_role(item_id, person_id, role_data)
    if not updated:
        raise HTTPException(status_code=404, detail="Book-person relationship not found")
    return updated

@app.delete("/api/items/{item_id}/people/{person_id}")
def remove_person_from_item(item_id: int, person_id: int, repo: ItemPersonRepository = Depends(get_item_person_repository)):
    """Remove a person from a book."""
    if not repo.remove_person_from_item(item_id, person_id):
        raise HTTPException(status_code=404, detail="Book-person relationship not found")
    return {"message": "Person removed from item"}

@app.get("/api/people/{person_id}/items", response_model=List[ItemPerson])
def get_items_for_person(person_id: int, repo: ItemPersonRepository = Depends(get_item_person_repository)):
    """Get all items associated with a person (with roles)."""
    return repo.get_books_for_person(person_id)

# ============== Import API ==============

CLZ_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
CLZ_COVER_MAX_FILES = 500
CLZ_COVER_MAX_BYTES = 10 * 1024 * 1024
CLZ_COVERS_MAX_BYTES = 100 * 1024 * 1024


@asynccontextmanager
async def _clz_cover_uploads(covers, cover_paths, *, stage=False):
    """Validate attachments without catalog writes; stage only confirmed imports.

    cover_paths is an ordered JSON array of selected relative client paths,
    paired with repeated covers multipart fields. Its presence, including [],
    selects uploaded-only resolution instead of trusting paths inside the XML.
    """
    covers = covers or []
    temporary = None
    try:
        if cover_paths is None:
            if covers:
                raise HTTPException(status_code=400, detail="Selected covers require cover_paths")
            yield None
            return
        if len(covers) > CLZ_COVER_MAX_FILES:
            raise HTTPException(status_code=413, detail=f"Select at most {CLZ_COVER_MAX_FILES} cover images")
        if len(cover_paths) > 1024 * 1024:
            raise HTTPException(status_code=413, detail="Cover path mapping exceeds the 1 MiB limit")
        try:
            paths = json.loads(cover_paths)
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail="cover_paths must be a JSON array of relative paths") from error
        if not isinstance(paths, list) or len(paths) != len(covers):
            raise HTTPException(status_code=400, detail="cover_paths must contain one relative path for each selected image")
        seen = set()
        for path in paths:
            if not isinstance(path, str) or not path or len(path) > 1024:
                raise HTTPException(status_code=400, detail="Each selected cover needs a relative path of at most 1024 characters")
            normalized = normalize_cover_reference(path)
            parts = normalized.split('/')
            if (normalized.startswith('/') or ':' in normalized or
                    any(part in ('', '.', '..') for part in parts) or
                    any(ord(char) < 32 for char in path)):
                raise HTTPException(status_code=400, detail="Selected cover paths must be relative and cannot contain traversal")
            if Path(normalized).suffix not in COVER_EXTENSIONS:
                raise HTTPException(status_code=400, detail="Selected covers must be JPG, PNG, GIF, BMP or WebP images")
            if normalized in seen:
                raise HTTPException(status_code=400, detail="Selected cover paths must be unique (ignoring case)")
            seen.add(normalized)
        if stage and covers:
            temporary = tempfile.TemporaryDirectory(prefix='media-catalog-clz-')
        selected = {}
        total_bytes = 0
        for index, (path, upload) in enumerate(zip(paths, covers)):
            destination = (Path(temporary.name) / f'{index}{Path(path).suffix.lower()}') if temporary else None
            size = 0
            output = destination.open('wb') if destination else None
            try:
                while chunk := await upload.read(64 * 1024):
                    size += len(chunk)
                    total_bytes += len(chunk)
                    if size > CLZ_COVER_MAX_BYTES or total_bytes > CLZ_COVERS_MAX_BYTES:
                        raise HTTPException(status_code=413, detail="Selected covers exceed the 10 MiB per image or 100 MiB total limit")
                    if output:
                        output.write(chunk)
                if not size:
                    raise HTTPException(status_code=400, detail="Selected cover images cannot be empty")
            finally:
                if output:
                    output.close()
            selected[path] = destination
        yield selected
    finally:
        try:
            for upload in covers:
                await upload.close()
        finally:
            if temporary:
                temporary.cleanup()


@app.post('/api/import-clz/assets')
async def upload_clz_cover_batch(request: Request):
    return await receive_cover_batch(request, app.state.clz_cover_uploads,
                                     upload_owner(request, MEDIA_DIR))


@app.delete('/api/import-clz/assets/{upload_id}')
def cancel_clz_cover_upload(upload_id: str, request: Request):
    app.state.clz_cover_uploads.delete(upload_id, upload_owner(request, MEDIA_DIR))
    return {'deleted': True}


@asynccontextmanager
async def _selected_clz_covers(request, covers, cover_paths, cover_upload_id, *, importing=False):
    if cover_upload_id is not None:
        if covers or cover_paths is not None:
            for cover in covers or []:
                await cover.close()
            raise HTTPException(400, 'cover_upload_id cannot be combined with direct covers or cover_paths')
        with app.state.clz_cover_uploads.use(cover_upload_id, upload_owner(request, MEDIA_DIR),
                                             consume=importing) as selected:
            yield selected
    else:
        async with _clz_cover_uploads(covers, cover_paths, stage=importing) as selected:
            yield selected


def get_clz_preview_repository():
    return ReadOnlyCLZCatalog(Path.cwd() / 'library.db')


async def _parse_clz_upload(file: UploadFile):
    """Bound uploaded XML and parse in memory; preview creates no temp file."""
    try:
        if not file.filename or not file.filename.lower().endswith('.xml'):
            raise HTTPException(status_code=400, detail="Only XML files are supported")
        content = bytearray()
        while chunk := await file.read(64 * 1024):
            content.extend(chunk)
            if len(content) > CLZ_UPLOAD_MAX_BYTES:
                raise HTTPException(status_code=413, detail="CLZ XML upload exceeds the 10 MiB limit")
        try:
            return parse_clz_xml(BytesIO(content))
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
    finally:
        await file.close()


@app.post("/api/import-clz/preview")
async def preview_clz_file(
    request: Request,
    file: UploadFile,
    covers: Optional[List[UploadFile]] = File(None),
    cover_paths: Optional[str] = Form(None),
    cover_upload_id: Optional[str] = Form(None),
    item_repo: ReadOnlyCLZCatalog = Depends(get_clz_preview_repository),
):
    """Estimate CLZ import with only current item reads and shared validation."""
    try:
        async with _selected_clz_covers(request, covers, cover_paths, cover_upload_id) as selected:
            parsed_items, detected_type = await _parse_clz_upload(file)
            service = CLZImportService(item_repo, None, None, MEDIA_DIR, uploaded_covers=selected)
            return service.preview_items(parsed_items, media_type=detected_type)
    except CLZPreviewConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    finally:
        await file.close()


@app.post("/api/import-clz")
async def import_clz_file(
    request: Request,
    file: UploadFile,
    covers: Optional[List[UploadFile]] = File(None),
    cover_paths: Optional[str] = Form(None),
    cover_upload_id: Optional[str] = Form(None),
    item_repo: ItemRepository = Depends(get_item_repository),
    person_repo: PersonRepository = Depends(get_person_repository),
    item_person_repo: ItemPersonRepository = Depends(get_item_person_repository)
):
    """Import supported CLZ Collector XML; the root element selects the media type."""
    try:
        async with _selected_clz_covers(request, covers, cover_paths, cover_upload_id, importing=True) as selected:
            parsed_items, detected_type = await _parse_clz_upload(file)
            service = CLZImportService(item_repo, person_repo, item_person_repo, MEDIA_DIR, uploaded_covers=selected)
            result = service.import_items_with_result(parsed_items, media_type=detected_type)
            result['message'] = (f"Imported {result['imported_count']} {detected_type}(s); "
                                 f"skipped {result['skipped_count']}; failed {result['failed_count']}; "
                                 f"partial or requiring inspection {result['partial_count']}")
            return result
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Import failed: {str(e)}")
    finally:
        await file.close()


class MediaTypeUpdate(BaseModel):
    media_type: str
    clear_previous_type_metadata: bool = False


@app.patch("/api/items/{item_id}/media-type", response_model=MediaItem)
def change_media_type(
    item_id: int,
    payload: MediaTypeUpdate,
    repo: ItemRepository = Depends(get_item_repository),
):
    """Change the media type of an item. Optionally clears old type-specific metadata."""
    if payload.media_type not in MEDIA_TYPES:
        raise HTTPException(status_code=400, detail=f"Invalid media_type. Allowed: {MEDIA_TYPES}")

    # Validate relationships and clear metadata in the same transaction.
    updated = game_operation(repo.update_media_type, item_id, payload.media_type,
                             clear_previous_type_metadata=payload.clear_previous_type_metadata)
    if not updated:
        raise HTTPException(status_code=404, detail="Item not found")
    return updated


@app.get("/api/items/{item_id}/metadata")
def get_item_metadata(item_id: int, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Get type-specific metadata for an item."""
    item = repo.get_by_id(item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    require_agent_item_read(request, item)
    if hasattr(repo, 'get_item_metadata'):
        return repo.get_item_metadata(item_id)
    return {}


@app.get("/api/items/{item_id}/origins")
def get_item_import_origins(item_id: int, repo: ItemRepository = Depends(get_item_repository), request: Request = None):
    """Read immutable Collector sources, including differing raw identifiers."""
    item = repo.get_by_id(item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    require_agent_item_read(request, item)
    return repo.get_import_origins(item_id, include_snapshots=True)


@app.put("/api/items/{item_id}/metadata")
def set_item_metadata(
    item_id: int,
    metadata: dict,
    repo: ItemRepository = Depends(get_item_repository),
    request: Request = None,
):
    """Set (upsert) type-specific metadata for an item."""
    item = repo.get_by_id(item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    require_agent_media_type(request, item.media_type, action="update")
    metadata_model = TYPE_METADATA_MODELS.get(item.media_type)
    if not metadata_model:
        raise HTTPException(status_code=400, detail=f"No metadata model for {item.media_type}")

    try:
        validated = metadata_model.model_validate(metadata)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    normalized_metadata = validated.model_dump(exclude_unset=True)
    if hasattr(repo, 'set_item_metadata'):
        credential = agent_identity(request)
        try:
            if credential is not None:
                repo.set_item_metadata(item_id, normalized_metadata, allowed_media_types=credential.types_for("update"))
            else:
                repo.set_item_metadata(item_id, normalized_metadata)
        except PermissionError as error:
            raise HTTPException(403, str(error)) from error
    return {"message": "Metadata updated"}

from api.enrichment import install_enrichment_routes

install_enrichment_routes(app, get_item_repository, search_books_external)
