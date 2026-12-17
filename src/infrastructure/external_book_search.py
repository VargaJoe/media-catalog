import json
import os
import re
import time
import uuid
import logging
from datetime import datetime
from dataclasses import dataclass, field
from typing import List, Optional
from pathlib import Path
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import unicodedata

try:
    from PyZ3950 import zoom
    from pymarc import MARCReader
    MOKKA_Z3950_AVAILABLE = True
except ImportError:
    zoom = None
    MARCReader = None
    MOKKA_Z3950_AVAILABLE = False


MAX_COVER_BYTES = 5 * 1024 * 1024
OPEN_LIBRARY_HOST = "openlibrary.org"
OPEN_LIBRARY_COVER_HOST = "covers.openlibrary.org"
GOOGLE_BOOKS_HOST = "www.googleapis.com"
GEMINI_HOST = "generativelanguage.googleapis.com"
MOKKA_HOST = "z3950.mokka.hu"
MOKKA_PORT = 2210
MOKKA_DATABASE = "mokka"

PROJECT_ROOT = Path(__file__).resolve().parents[2]
ENV_FILE = Path(os.getenv("MEDIA_CATALOG_ENV_FILE") or str(PROJECT_ROOT / ".env"))
LOG_DIR = Path(os.getenv("MEDIA_CATALOG_LOG_DIR", str(PROJECT_ROOT / "logs")))
LOG_FILE = LOG_DIR / "external-search.log"


def _setup_search_logger() -> logging.Logger:
    logger = logging.getLogger("external-search")
    if logger.handlers:
        return logger
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    handler = logging.FileHandler(LOG_FILE, encoding="utf-8")
    formatter = logging.Formatter("%(message)s")
    handler.setFormatter(formatter)
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    return logger


_SEARCH_LOGGER = _setup_search_logger()


def _log_event(event: str, payload: dict) -> None:
    try:
        record = {
            "timestamp": datetime.utcnow().isoformat() + "Z",
            "event": event,
            "payload": payload,
        }
        _SEARCH_LOGGER.info(json.dumps(record, ensure_ascii=False))
    except Exception:
        # Logging must never break search
        return


def _redact_key(value: Optional[str]) -> Optional[str]:
    if not value:
        return value
    return "***redacted***"


def _load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key:
            continue
        value = value.strip().strip("\"").strip("'")
        if key not in os.environ:
            os.environ[key] = value


if os.getenv("MEDIA_CATALOG_ENV_FILE") != "":
    _load_env_file(ENV_FILE)

GOOGLE_BOOKS_API_KEY = os.environ.get("GOOGLE_BOOKS_API_KEY")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY")
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
GEMINI_PROMPT = os.environ.get(
    "GEMINI_PROMPT",
    "You are a book metadata assistant. Use web search results when available. "
    "CRITICAL: Search for and include a direct URL to the book's front cover image. "
    "Return JSON only. Return an array of objects with fields: title, subtitle, "
    "authors (array), publisher, publication_year, isbn, cover_url (valid image URL from a reliable source), "
    "language, genre, series, issue_no, edition, format, pages, printed_by, "
    "original_title, original_subtitle, original_publisher, original_publish_date, "
    "original_country, original_language, width, height, extras, links (array), sources (array of URLs). "
    "Use null when unknown. If you cannot provide sources, return an empty array. "
    "Limit to {limit} items. Query: ISBN={isbn}; Title={title}; Author={author}."
)
GEMINI_MAX_RESULTS = int(os.environ.get("GEMINI_MAX_RESULTS", "25"))
GEMINI_MAX_OUTPUT_TOKENS = int(os.environ.get("GEMINI_MAX_OUTPUT_TOKENS", "8192"))
GEMINI_RATE_LIMIT_COOLDOWN_SECONDS = int(
    os.environ.get("GEMINI_RATE_LIMIT_COOLDOWN_SECONDS", "60")
)
GEMINI_ENABLE_SEARCH = os.environ.get("GEMINI_ENABLE_SEARCH", "0").lower() in {"1", "true", "yes"}
GEMINI_REQUIRE_SOURCES = os.environ.get("GEMINI_REQUIRE_SOURCES", "1").lower() in {"1", "true", "yes"}
_GEMINI_COOLDOWN_UNTIL = 0.0


@dataclass
class BookSearchResult:
    title: str
    subtitle: Optional[str]
    authors: List[str]
    publisher: Optional[str]
    publication_year: Optional[int]
    isbn: Optional[str]
    cover_url: Optional[str]
    language: Optional[str]
    genre: Optional[str]
    series: Optional[str]
    issue_no: Optional[str]
    edition: Optional[str]
    format: Optional[str]
    pages: Optional[int]
    printed_by: Optional[str]
    original_title: Optional[str]
    original_subtitle: Optional[str]
    original_publisher: Optional[str]
    original_publish_date: Optional[str]
    original_country: Optional[str]
    original_language: Optional[str]
    width: Optional[str]
    height: Optional[str]
    extras: Optional[str]
    links: List[str]
    search_grounded: Optional[bool]
    source: str
    source_id: Optional[str]
    source_urls: List[str] = field(default_factory=list)
    edition_match: str = "unverified"
    width_mm: Optional[float] = None
    height_mm: Optional[float] = None
    thickness_mm: Optional[float] = None
    source_details: Optional[dict] = None
    translators: List[str] = field(default_factory=list)
    illustrators: List[str] = field(default_factory=list)
    editors: List[str] = field(default_factory=list)
    cover_artists: List[str] = field(default_factory=list)
    subjects: Optional[str] = None


def _fetch_json(url: str, timeout: int = 10) -> dict:
    request = Request(url, headers={"User-Agent": "media-catalog/0.1"})
    with urlopen(request, timeout=timeout) as response:
        payload = response.read().decode("utf-8")
    return json.loads(payload)


def _first_or_none(values: Optional[List[str]]) -> Optional[str]:
    if not values:
        return None
    return values[0]


def _as_list(value) -> List[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(item) for item in value if item]
    return [str(value)]


def _extract_google_isbn(identifiers: Optional[List[dict]]) -> Optional[str]:
    if not identifiers:
        return None
    isbn_13 = None
    isbn_10 = None
    for identifier in identifiers:
        if identifier.get("type") == "ISBN_13":
            isbn_13 = identifier.get("identifier")
        elif identifier.get("type") == "ISBN_10":
            isbn_10 = identifier.get("identifier")
    return isbn_13 or isbn_10


def _clean_marc_value(value: Optional[str]) -> str:
    if not value:
        return ""
    return value.strip().strip("/ ").strip(":;,")


def _extract_year(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    match = re.search(r"\d{4}", value)
    if not match:
        return None
    return int(match.group(0))


def _extract_pages(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    match = re.search(r"\d+", value)
    if not match:
        return None
    return int(match.group(0))


def _gemini_available() -> bool:
    return bool(GEMINI_API_KEY)


def gemini_available() -> bool:
    return _gemini_available()


def _get_marc_subfield(record, tag: str, code: str) -> Optional[str]:
    for field in record.get_fields(tag):
        value = field.get(code)
        if value:
            return value
    return None


def _apply_right_truncation(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    if "*" in trimmed or "?" in trimmed:
        return trimmed
    if len(trimmed) < 3:
        return trimmed
    return f"{trimmed}*"


def _build_ccl_query(isbn: Optional[str], title: Optional[str], author: Optional[str], quoted: bool = True) -> Optional[str]:
    parts = []
    if isbn:
        parts.append(f"ISBN={isbn}")
    if title:
        if quoted:
            parts.append(f"TITL=\"{title}\"")
        else:
            parts.append(f"TITL={title}")
    if author:
        if quoted:
            parts.append(f"AUTH=\"{author}\"")
        else:
            parts.append(f"AUTH={author}")
    if not parts:
        return None
    return " AND ".join(parts)


def _to_ascii_query(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    normalized = unicodedata.normalize("NFKD", value)
    ascii_text = normalized.encode("ascii", "ignore").decode("ascii")
    return ascii_text


def _normalize_isbn(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    cleaned = re.sub(r"[^0-9Xx]", "", value)
    return cleaned or None


def _build_mokka_queries(isbn: Optional[str], title: Optional[str], author: Optional[str]) -> List[tuple[str, str]]:
    queries: List[tuple[str, str]] = []

    isbn_variants = []
    if isbn:
        isbn_variants.append(isbn)
        normalized = _normalize_isbn(isbn)
        if normalized and normalized != isbn:
            isbn_variants.append(normalized)

    def add_query(query_type: str, query_value: Optional[str]) -> None:
        if not query_value:
            return
        queries.append((query_type, query_value))
        ascii_query = _to_ascii_query(query_value)
        if ascii_query and ascii_query != query_value:
            queries.append((query_type, ascii_query))

    for isbn_value in isbn_variants:
        add_query("PQF", _build_pqf_query(isbn_value, None, None))
        add_query("CCL", _build_ccl_query(isbn_value, None, None))

    if title or author:
        combined = None
        if title and author:
            combined = f"{title} {author}"
        else:
            combined = title or author

        # Try mega(1036) first for broader matching, then fall back to truncation.
        add_query("PQF", _build_pqf_query(None, combined, None, use_mega=True))
        add_query("PQF", _build_pqf_query(None, title, None, truncate_title=True))
        add_query("PQF", _build_pqf_query(None, None, author, truncate_author=True))
        add_query("CCL", _build_ccl_query(None, _apply_right_truncation(title), None))
        add_query("CCL", _build_ccl_query(None, None, _apply_right_truncation(author)))

    return queries


def _build_gemini_prompt(isbn: Optional[str], title: Optional[str], author: Optional[str], limit: int) -> str:
    return GEMINI_PROMPT.format(
        isbn=isbn or "",
        title=title or "",
        author=author or "",
        limit=limit,
    )


def _extract_json_from_text(text: str) -> object:
    def _sanitize(value: str) -> str:
        # Remove ASCII control chars that break JSON parsing.
        return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", value)

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        sanitized = _sanitize(text)
        try:
            return json.loads(sanitized)
        except json.JSONDecodeError:
            start = sanitized.find("[")
            end = sanitized.rfind("]")
            if start == -1 or end == -1 or end <= start:
                raise
            return json.loads(sanitized[start:end + 1])


def _build_pqf_query(isbn: Optional[str],
                     title: Optional[str],
                     author: Optional[str],
                     truncate_title: bool = False,
                     truncate_author: bool = False,
                     use_mega: bool = False) -> Optional[str]:
    parts = []
    if use_mega:
        combined = " ".join([value for value in [title, author] if value])
        if combined:
            parts.append(f"@attr 1=1036 \"{combined}\"")
            return parts[0]
    if isbn:
        parts.append(f"@attr 1=7 \"{isbn}\"")
    if title:
        if truncate_title:
            parts.append(f"@attr 1=4 @attr 5=1 \"{title}\"")
        else:
            parts.append(f"@attr 1=4 \"{title}\"")
    if author:
        if truncate_author:
            parts.append(f"@attr 1=1003 @attr 5=1 \"{author}\"")
        else:
            parts.append(f"@attr 1=1003 \"{author}\"")
    if not parts:
        return None
    query = parts[0]
    for clause in parts[1:]:
        query = f"@and {query} {clause}"
    return query


def _book_result(**values) -> BookSearchResult:
    """Create sparse search candidates without inventing unavailable metadata."""
    result = {name: None for name in (
        "subtitle", "publisher", "publication_year", "isbn", "cover_url", "language",
        "genre", "series", "issue_no", "edition", "format", "pages", "printed_by",
        "original_title", "original_subtitle", "original_publisher", "original_publish_date",
        "original_country", "original_language", "width", "height", "extras",
        "search_grounded", "source_id",
    )}
    result.update(title="", authors=[], links=[])
    result.update(values)
    return BookSearchResult(**result)


def search_open_library(title: Optional[str] = None,
                        author: Optional[str] = None,
                        isbn: Optional[str] = None,
                        limit: int = 5) -> List[BookSearchResult]:
    limit = max(0, min(limit, 5))
    if not limit or not any((title, author, isbn)):
        return []
    if isbn:
        normalized = (_normalize_isbn(isbn) or "").upper()
        if not re.fullmatch(r"(?:[0-9]{9}[0-9X]|[0-9]{13})", normalized):
            return []
        url = f"https://{OPEN_LIBRARY_HOST}/isbn/{normalized}.json"
        try:
            doc = _fetch_json(url)
        except HTTPError as exc:
            if exc.code == 404:
                return []
            raise
        identifiers = doc.get("isbn_10", []) + doc.get("isbn_13", [])
        if normalized not in {(_normalize_isbn(value) or "").upper() for value in identifiers}:
            return []
        # Edition records reference authors separately. Keep this request bounded to
        # one edition fetch; absent author names are unknown rather than query text.
        authors = [value["name"] for value in doc.get("authors", [])
                   if isinstance(value, dict) and value.get("name")]
        key = doc.get("key") or ""
        source_url = f"https://{OPEN_LIBRARY_HOST}{key}" if re.fullmatch(r"/books/OL[0-9]+M", key) else url
        covers = [cover for cover in doc.get("covers", []) if isinstance(cover, int) and cover > 0]
        languages = [value.get("key", "").rsplit("/", 1)[-1]
                     for value in doc.get("languages", []) if isinstance(value, dict)]
        return [_book_result(
            title=doc.get("title") or "", subtitle=doc.get("subtitle"), authors=authors,
            publisher=_first_or_none(doc.get("publishers")),
            publication_year=_extract_year(doc.get("publish_date")), isbn=normalized,
            pages=doc.get("number_of_pages") if isinstance(doc.get("number_of_pages"), int) else None,
            edition=doc.get("edition_name"), format=doc.get("physical_format"),
            language=_first_or_none(languages),
            cover_url=f"https://{OPEN_LIBRARY_COVER_HOST}/b/id/{covers[0]}-L.jpg" if covers else None,
            source="openlibrary", source_id=key or None, source_urls=[source_url],
            edition_match="exact_isbn",
        )]

    params = {name: value for name, value in (("title", title), ("author", author)) if value}
    params.update(limit=limit, fields="key,title,subtitle,author_name")
    url = f"https://{OPEN_LIBRARY_HOST}/search.json?{urlencode(params)}"
    data = _fetch_json(url)
    results = []
    for doc in (data.get("docs") or [])[:limit]:
        key = doc.get("key") or ""
        source_urls = [f"https://{OPEN_LIBRARY_HOST}{key}"] if re.fullmatch(r"/works/OL[0-9]+W", key) else [url]
        # Search documents aggregate editions. Neither the first ISBN/publisher nor
        # first publication year / median page count describes a specific copy.
        results.append(_book_result(
            title=doc.get("title") or "", subtitle=doc.get("subtitle"),
            authors=doc.get("author_name") or [], source="openlibrary",
            source_id=key or None, source_urls=source_urls, edition_match="work_only",
        ))
    return results


def google_books_available() -> bool:
    return bool(GOOGLE_BOOKS_API_KEY)


def _google_dimension_mm(value) -> Optional[float]:
    """Google Volume dimensions are strings in cm; other units stay unknown.

    https://developers.google.com/books/docs/v1/reference/volumes
    Only a decimal number with optional explicit cm is accepted, never ranges,
    combined dimensions, locale-dependent separators, or inferred units.
    """
    if not isinstance(value, str):
        return None
    match = re.fullmatch(r"\s*([0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*(?:cm)?\s*", value, re.IGNORECASE)
    if not match:
        return None
    millimeters = float(match.group(1)) * 10
    return millimeters if 0 < millimeters <= 10000 else None


def search_google_books(title: Optional[str] = None,
                        author: Optional[str] = None,
                        isbn: Optional[str] = None,
                        limit: int = 5) -> List[BookSearchResult]:
    if not google_books_available():
        raise RuntimeError("Google Books search requires GOOGLE_BOOKS_API_KEY")
    limit = max(0, min(limit, 5))
    if not limit or not any((title, author, isbn)):
        return []
    normalized = (_normalize_isbn(isbn) or "").upper() if isbn else None
    if isbn and not re.fullmatch(r"(?:[0-9]{9}[0-9X]|[0-9]{13})", normalized):
        return []
    query = f"isbn:{normalized}" if isbn else " ".join(
        f'{prefix}:"{value}"' for prefix, value in (("intitle", title), ("inauthor", author)) if value
    )
    params = {"q": query, "maxResults": limit, "key": GOOGLE_BOOKS_API_KEY}
    # Never log the request URL or propagate an exception URL containing the key.
    try:
        data = _fetch_json(f"https://{GOOGLE_BOOKS_HOST}/books/v1/volumes?{urlencode(params)}")
    except Exception:
        raise RuntimeError("Google Books request failed") from None
    results = []
    for item in (data.get("items") or [])[:limit]:
        info = item.get("volumeInfo") or {}
        identifiers = info.get("industryIdentifiers") or []
        isbns = {(_normalize_isbn(value.get("identifier")) or "").upper()
                 for value in identifiers if value.get("type") in {"ISBN_10", "ISBN_13"}}
        if normalized and normalized not in isbns:
            continue
        volume_id = item.get("id")
        dimensions = info.get("dimensions") or {}
        if not isinstance(dimensions, dict):
            dimensions = {}
        source_urls = [info["infoLink"]] if info.get("infoLink") else []
        if volume_id:
            source_urls.append(f"https://{GOOGLE_BOOKS_HOST}/books/v1/volumes/{volume_id}")
        results.append(_book_result(
            title=info.get("title") or "", subtitle=info.get("subtitle"), authors=info.get("authors") or [],
            publisher=info.get("publisher"), publication_year=_extract_year(info.get("publishedDate")),
            isbn=normalized or _extract_google_isbn(identifiers), language=info.get("language"),
            pages=info.get("pageCount") if isinstance(info.get("pageCount"), int) else None,
            genre=_first_or_none(info.get("categories")),
            cover_url=(info.get("imageLinks") or {}).get("thumbnail"), source="google_books",
            source_id=volume_id, source_urls=source_urls,
            edition_match="exact_isbn" if normalized else "unverified",
            width_mm=_google_dimension_mm(dimensions.get("width")),
            height_mm=_google_dimension_mm(dimensions.get("height")),
            thickness_mm=_google_dimension_mm(dimensions.get("thickness")),
        ))
    return results


def search_google_gemini(title: Optional[str] = None,
                         author: Optional[str] = None,
                         isbn: Optional[str] = None,
                         limit: int = 5) -> List[BookSearchResult]:
    global _GEMINI_COOLDOWN_UNTIL
    if not _gemini_available():
        raise RuntimeError("Gemini search requires GEMINI_API_KEY")

    if not isbn and not title and not author:
        return []

    now = time.time()
    if now < _GEMINI_COOLDOWN_UNTIL:
        raise RuntimeError("Gemini rate limit reached. Please try again later.")

    max_results = max(0, min(limit, GEMINI_MAX_RESULTS, 5))
    if not max_results:
        return []
    prompt = _build_gemini_prompt(isbn, title, author, max_results)
    url = (
        f"https://{GEMINI_HOST}/v1beta/models/{GEMINI_MODEL}:generateContent"
        f"?key={GEMINI_API_KEY}"
    )
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": GEMINI_MAX_OUTPUT_TOKENS,
        },
    }

    if GEMINI_ENABLE_SEARCH:
        payload["tools"] = [{"googleSearch": {}}]
    else:
        payload["generationConfig"]["responseMimeType"] = "application/json"

    _log_event("gemini_request", {
        "url": url.replace(GEMINI_API_KEY or "", _redact_key(GEMINI_API_KEY) or ""),
        "prompt": prompt,
        "payload": payload,
        "search_requested": GEMINI_ENABLE_SEARCH,
    })

    request = Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )

    try:
        with urlopen(request, timeout=60) as response:
            raw = response.read().decode("utf-8")
    except HTTPError as exc:
        if exc.code == 429:
            _GEMINI_COOLDOWN_UNTIL = time.time() + GEMINI_RATE_LIMIT_COOLDOWN_SECONDS
            _log_event("gemini_error", {
                "status": exc.code,
                "message": "rate limit",
            })
            raise RuntimeError("Gemini rate limit reached. Please try again later.") from exc
        _log_event("gemini_error", {
            "status": exc.code,
            "message": str(exc),
        })
        raise

    data = json.loads(raw)
    _log_event("gemini_response", {
        "raw": raw,
    })
    candidates = data.get("candidates") or []
    if not candidates:
        return []
    grounding = candidates[0].get("groundingMetadata") or {}
    grounding_chunks = grounding.get("groundingChunks") or []
    grounded_urls = [chunk["web"]["uri"] for chunk in grounding_chunks
                     if isinstance(chunk, dict) and isinstance(chunk.get("web"), dict)
                     and isinstance(chunk["web"].get("uri"), str)]
    content = candidates[0].get("content") or {}
    parts = content.get("parts") or []
    text = "".join(part.get("text", "") for part in parts)
    if not text:
        _log_event("gemini_empty", {
            "note": "no text in response",
        })
        return []

    items = _extract_json_from_text(text)
    if isinstance(items, dict):
        if isinstance(items.get("items"), list):
            items = items["items"]
        elif isinstance(items.get("results"), list):
            items = items["results"]
    if not isinstance(items, list):
        return []

    results: List[BookSearchResult] = []
    for item in items[:max_results]:
        if not isinstance(item, dict):
            continue
        sources = _as_list(item.get("sources"))
        if GEMINI_REQUIRE_SOURCES and not sources and not grounded_urls and GEMINI_ENABLE_SEARCH:
            continue
        results.append(BookSearchResult(
            title=str(item.get("title") or ""),
            subtitle=item.get("subtitle"),
            authors=_as_list(item.get("authors")),
            publisher=item.get("publisher"),
            publication_year=_extract_year(str(item.get("publication_year"))
                                           if item.get("publication_year") else None),
            isbn=item.get("isbn"),
            cover_url=item.get("cover_url"),
            language=item.get("language"),
            genre=item.get("genre"),
            series=item.get("series"),
            issue_no=item.get("issue_no"),
            edition=item.get("edition"),
            format=item.get("format"),
            pages=_extract_pages(str(item.get("pages")) if item.get("pages") else None),
            printed_by=item.get("printed_by"),
            original_title=item.get("original_title"),
            original_subtitle=item.get("original_subtitle"),
            original_publisher=item.get("original_publisher"),
            original_publish_date=item.get("original_publish_date"),
            original_country=item.get("original_country"),
            original_language=item.get("original_language"),
            width=item.get("width"),
            height=item.get("height"),
            extras=item.get("extras"),
            links=_as_list(item.get("links")),
            search_grounded=bool(grounded_urls),
            source="gemini",
            source_id=None,
            source_urls=list(dict.fromkeys(sources + grounded_urls)),
        ))

    return results


def build_mokka_query_debug(isbn: Optional[str], title: Optional[str], author: Optional[str]) -> List[str]:
    queries = _build_mokka_queries(isbn, title, author)
    return [f"{query_type}: {query_value}" for query_type, query_value in queries]


def search_mokka_z3950(title: Optional[str] = None,
                       author: Optional[str] = None,
                       isbn: Optional[str] = None,
                       limit: int = 15) -> List[BookSearchResult]:
    if not MOKKA_Z3950_AVAILABLE:
        raise RuntimeError("MOKKA search requires PyZ3950 and pymarc to be installed")

    queries = _build_mokka_queries(isbn, None if isbn else title, None if isbn else author)
    if not queries:
        return []

    _log_event("mokka_request", {
        "isbn": isbn,
        "title": title,
        "author": author,
        "query_count": len(queries),
        "queries": [f"{query_type}:{query_value}" for query_type, query_value in queries],
    })

    last_error: Optional[Exception] = None
    for _ in range(2):
        connection = zoom.Connection(MOKKA_HOST, MOKKA_PORT)
        connection.databaseName = MOKKA_DATABASE
        connection.preferredRecordSyntax = "USMARC"
        connection.elementSetName = "F"
        try:
            result_set = None
            for query_type, query_value in queries:
                try:
                    query = zoom.Query(query_type, query_value)
                    result_set = connection.search(query)
                    if len(result_set) > 0:
                        break
                except Exception:
                    continue

            if result_set is None:
                return []
            results: List[BookSearchResult] = []

            try:
                total = len(result_set)
            except Exception:
                total = limit

            for index in range(min(limit, total)):
                record = result_set[index]
                raw = getattr(record, "data", None)
                if raw is None:
                    continue
                if isinstance(raw, str):
                    raw = raw.encode("utf-8", "ignore")
                elif not isinstance(raw, (bytes, bytearray)):
                    raw = bytes(raw)

                reader = MARCReader(raw, to_unicode=True, force_utf8=True)
                marc_record = next(reader, None)
                if not marc_record:
                    continue

                title_field = marc_record.get_fields("245")
                title_value = ""
                subtitle_value = None
                if title_field:
                    title_value = _clean_marc_value(title_field[0].get("a"))
                    subtitle_raw = _clean_marc_value(title_field[0].get("b"))
                    subtitle_value = subtitle_raw or None

                authors = []
                for field in marc_record.get_fields("100", "700"):
                    name = _clean_marc_value(field.get("a"))
                    if name:
                        authors.append(name)

                publisher_value = _clean_marc_value(_get_marc_subfield(marc_record, "264", "b")
                                                     or _get_marc_subfield(marc_record, "260", "b"))
                year_value = _extract_year(_get_marc_subfield(marc_record, "264", "c")
                                           or _get_marc_subfield(marc_record, "260", "c"))
                isbn_value = _clean_marc_value(_get_marc_subfield(marc_record, "020", "a")) or None
                if isbn:
                    requested_isbn = (_normalize_isbn(isbn) or "").upper()
                    record_isbns = []
                    for field in marc_record.get_fields("020"):
                        # MARC ISBN subfields may carry a parenthesized binding qualifier.
                        raw_isbn = (field.get("a") or "").split("(", 1)[0].strip()
                        record_isbns.append((_normalize_isbn(raw_isbn) or "").upper())
                    if not requested_isbn or requested_isbn not in record_isbns:
                        continue
                    isbn_value = requested_isbn
                edition_value = _clean_marc_value(_get_marc_subfield(marc_record, "250", "a")) or None
                series_value = _clean_marc_value(_get_marc_subfield(marc_record, "490", "a")) or None
                pages_value = _extract_pages(_get_marc_subfield(marc_record, "300", "a"))
                language_value = _clean_marc_value(_get_marc_subfield(marc_record, "041", "a")) or None
                genre_value = _clean_marc_value(_get_marc_subfield(marc_record, "650", "a")) or None
                record_id = None
                control = marc_record.get_fields("001")
                if control:
                    record_id = control[0].data

                results.append(BookSearchResult(
                    title=title_value or "",
                    subtitle=subtitle_value,
                    authors=authors,
                    publisher=publisher_value or None,
                    publication_year=year_value,
                    isbn=isbn_value,
                    cover_url=None,
                    language=language_value,
                    genre=genre_value,
                    series=series_value,
                    issue_no=None,
                    edition=edition_value,
                    format=None,
                    pages=pages_value,
                    printed_by=None,
                    original_title=None,
                    original_subtitle=None,
                    original_publisher=None,
                    original_publish_date=None,
                    original_country=None,
                    original_language=None,
                    width=None,
                    height=None,
                    extras=None,
                    links=[],
                    search_grounded=None,
                    source="mokka",
                    edition_match="exact_isbn" if isbn else "unverified",
                    source_id=record_id
                ))

            _log_event("mokka_response", {
                "count": len(results),
            })
            return results
        except Exception as exc:
            last_error = exc
            _log_event("mokka_error", {
                "message": str(exc),
            })
            if "timeout" not in str(exc).lower():
                break
        finally:
            connection.close()

    if last_error:
        raise last_error
    return []


def import_remote_cover(cover_url: str, media_dir) -> str:
    parsed = urlparse(cover_url)
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("Cover URL must be http or https")

    request = Request(cover_url, headers={"User-Agent": "media-catalog/0.1"})
    with urlopen(request, timeout=15) as response:
        content_type = response.headers.get("Content-Type", "").lower()
        if not content_type.startswith("image/"):
            raise ValueError("Cover URL does not point to an image")
        content = response.read()

    if len(content) > MAX_COVER_BYTES:
        raise ValueError("Cover image exceeds maximum size")

    extension = ".jpg"
    if "png" in content_type:
        extension = ".png"
    elif "webp" in content_type:
        extension = ".webp"
    elif "jpeg" in content_type:
        extension = ".jpg"

    filename = f"{uuid.uuid4()}{extension}"
    covers_dir = media_dir / "covers"
    covers_dir.mkdir(exist_ok=True)
    file_path = covers_dir / filename

    with open(file_path, "wb") as handle:
        handle.write(content)

    return f"covers/{filename}"
