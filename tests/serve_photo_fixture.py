"""Disposable authenticated API: fixed public-book lookup, real photo routes.

Never loads the owner's .env, database or media. Bibliographic search results are
explicit fixture records, not live provider responses. Cover comparison/download,
atomic saves, receipts, author relationships and duplicates are the product code.
PHOTO_E2E_OFFLINE_COVERS=1 replaces only public HTTPS download with the supplied
public image files; this mode must be reported separately from a live fetch.
"""
import os
from pathlib import Path
import socket
import sys
import tempfile
import types
from serve_remote_fixture import run_fixture_server

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
PHOTO_FILES = ROOT / "artifacts/photo-fixtures/android"
RECORDS = [
    dict(title="A kis herceg", authors=["Antoine de Saint-Exupéry"], isbn="9789634157939", publisher="Móra",
         publication_year=2019, pages=96, edition="Rónay György fordítása; puha kötés", language="hu",
         source="photo-e2e-fixture", source_id="public-mora-2019", edition_match="unverified",
         source_urls=["https://mora.hu/konyv/a-kis-herceg-ronay-gyorgy-klasszikus-forditasaban-puha-koteses-valtozat"],
         cover_url="https://mora.hu/content/2018/7/Product/300/A-kis-herceg-kartonalt-web.jpg"),
    dict(title="A kis herceg", authors=["Antoine de Saint-Exupéry"], isbn="9789634152828", publisher="Móra",
         publication_year=2016, pages=90, edition="37. kiadás / nyomás", language="hu",
         source="photo-e2e-fixture", source_id="public-antikvarium-2016", edition_match="unverified",
         source_urls=["https://www.antikvarium.hu/konyv/antoine-de-saint-exupery-a-kis-herceg-1198020-0"],
         cover_url="https://cdn.antikvarium.hu/foto/nagy/48108565.jpg"),
]
for record in RECORDS:
    record["source_details"] = {"record_id": record["source_id"], "database": "Explicit E2E fixed lookup: public edition reference",
        "notes": [{"field": "test_boundary", "label": "Test boundary", "value": "Fixed bibliographic record; not a live provider query.",
                   "reason": "Browser integration isolates external search while photo/save APIs remain real."}]}


def lookup(*, isbn=None, title=None, author=None, **_kwargs):
    chosen = [record for record in RECORDS if not isbn or record["isbn"] == isbn.replace("-", "").replace(" ", "")]
    return [types.SimpleNamespace(**record) for record in chosen]


def main():
    import uvicorn
    runtime = ROOT / "artifacts/photo-e2e/runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="media-catalog-photo-e2e-", dir=runtime) as temporary:
        work = Path(temporary)
        os.chdir(work)
        media = work / "media"
        (media / "covers").mkdir(parents=True)
        os.environ.update(MEDIA_CATALOG_ENV_FILE="", MEDIA_CATALOG_PASSWORD="e2e-photo-password",
            MEDIA_CATALOG_PASSWORD_HASH="", MEDIA_CATALOG_MEDIA_DIR=str(media), ALLOWED_ORIGINS="",
            MEDIA_CATALOG_SERVER_NAME="Disposable photo integration")
        external = types.ModuleType("infrastructure.external_book_search")
        for name in ("search_open_library", "search_mokka_z3950", "search_google_gemini", "search_google_books"):
            setattr(external, name, lookup)
        external.import_remote_cover = lambda *_args, **_kwargs: None
        external.build_mokka_query_debug = lambda *_args, **_kwargs: []
        external.gemini_available = external.google_books_available = lambda: False
        sys.modules["infrastructure.external_book_search"] = external
        oszk = types.ModuleType("infrastructure.oszk_book_search")
        oszk.search_oszk = lookup
        oszk.oszk_available = lambda: False
        sys.modules["infrastructure.oszk_book_search"] = oszk
        from api.main import app
        if os.getenv("PHOTO_E2E_OFFLINE_COVERS") == "1":
            import api.book_photo as photo_api
            import infrastructure.book_photo_repository as photo_repo
            from infrastructure.public_cover import CoverUnavailable
            supplied = {RECORDS[0]["cover_url"]: PHOTO_FILES / "mora-2019.jpg", RECORDS[1]["cover_url"]: PHOTO_FILES / "mora-2016.jpg"}
            def fixture_download(url, *_args, **_kwargs):
                if url not in supplied:
                    raise CoverUnavailable("Unknown E2E cover URL")
                return supplied[url].read_bytes()
            photo_api.fetch_public_cover = photo_repo.fetch_public_cover = fixture_download
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        print(f"FIXTURE_PORT={listener.getsockname()[1]}", flush=True)
        run_fixture_server(app, listener)


if __name__ == "__main__":
    main()
