import io
import json
import unittest
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse

from infrastructure import external_book_search as search


class ExternalBookSearchTests(unittest.TestCase):
    @patch.object(search, "_fetch_json")
    def test_open_library_isbn_resolves_only_matching_edition(self, fetch):
        fetch.return_value = {
            "key": "/books/OL123M", "title": "Edition", "isbn_13": ["9780140328721"],
            "publish_date": "2007", "publishers": ["Edition publisher"], "number_of_pages": 96,
            "first_publish_year": 1970, "number_of_pages_median": 200,
            "authors": [{"key": "/authors/OL1A"}], "edition_name": "Second",
        }
        result = search.search_open_library(isbn="978-0-14-032872-1", title="Other", limit=500)[0]
        self.assertEqual(fetch.call_args.args[0], "https://openlibrary.org/isbn/9780140328721.json")
        fetch.assert_called_once()
        self.assertEqual((result.publication_year, result.pages, result.publisher), (2007, 96, "Edition publisher"))
        self.assertEqual(result.edition_match, "exact_isbn")
        self.assertEqual(result.source_urls, ["https://openlibrary.org/books/OL123M"])
        self.assertEqual(result.authors, [])

    @patch.object(search, "_fetch_json")
    def test_open_library_isbn_mismatch_is_not_a_match(self, fetch):
        fetch.return_value = {"title": "Wrong edition", "isbn_13": ["9780000000000"]}
        self.assertEqual(search.search_open_library(isbn="9780140328721"), [])

    @patch.object(search, "_fetch_json")
    def test_open_library_missing_isbn_is_empty(self, fetch):
        fetch.side_effect = HTTPError("https://openlibrary.org", 404, "Not found", {}, None)
        self.assertEqual(search.search_open_library(isbn="9780140328721"), [])

    @patch.object(search, "_fetch_json")
    def test_open_library_title_does_not_mix_edition_metadata(self, fetch):
        fetch.return_value = {"docs": [{
            "key": "/works/OL123W", "title": "Work", "author_name": ["Author"],
            "isbn": ["9780140328721"], "publisher": ["Random publisher"],
            "first_publish_year": 1970, "number_of_pages_median": 200, "cover_i": 123,
            "language": ["eng", "hun"],
        }] * 8}
        results = search.search_open_library(title="Work", limit=100)
        self.assertEqual(len(results), 5)
        self.assertEqual(parse_qs(urlparse(fetch.call_args.args[0]).query)["limit"], ["5"])
        result = results[0]
        self.assertEqual(result.edition_match, "work_only")
        for name in ("isbn", "publisher", "publication_year", "pages", "language", "cover_url"):
            self.assertIsNone(getattr(result, name), name)
        self.assertEqual(result.source_urls, ["https://openlibrary.org/works/OL123W"])

    @patch.object(search, "GOOGLE_BOOKS_API_KEY", "unit-test-key")
    @patch.object(search, "_fetch_json")
    def test_google_books_filters_isbn_mismatch_and_preserves_source(self, fetch):
        fetch.return_value = {"items": [
            {"id": "wrong", "volumeInfo": {"title": "Wrong", "industryIdentifiers": [{"type": "ISBN_13", "identifier": "9780000000000"}]}},
            {"id": "right", "volumeInfo": {"title": "Right", "industryIdentifiers": [{"type": "ISBN_13", "identifier": "9780140328721"}], "publishedDate": "2007-02", "pageCount": 96, "infoLink": "https://books.google.com/books?id=right"}},
        ]}
        result, = search.search_google_books(isbn="978-0-14-032872-1", limit=20)
        query = parse_qs(urlparse(fetch.call_args.args[0]).query)
        self.assertEqual(query["maxResults"], ["5"])
        self.assertEqual(query["q"], ["isbn:9780140328721"])
        self.assertEqual((result.title, result.isbn, result.edition_match), ("Right", "9780140328721", "exact_isbn"))
        self.assertIn("https://books.google.com/books?id=right", result.source_urls)
        self.assertIsNone(result.width)

    @patch.object(search, "GOOGLE_BOOKS_API_KEY", "unit-test-key")
    @patch.object(search, "_fetch_json")
    def test_google_books_exact_edition_dimensions_in_centimeters(self, fetch):
        fetch.return_value = {"items": [{"id": "edition", "volumeInfo": {
            "title": "Book", "industryIdentifiers": [{"type": "ISBN_13", "identifier": "9780140328721"}],
            "dimensions": {"width": "14.2", "height": " 21.5 cm ", "thickness": "2.3 CM"},
        }}]}
        result, = search.search_google_books(isbn="9780140328721")
        self.assertEqual((result.width_mm, result.height_mm, result.thickness_mm), (142, 215, 23))
        self.assertEqual(result.edition_match, "exact_isbn")
        self.assertIn("https://www.googleapis.com/books/v1/volumes/edition", result.source_urls)
        self.assertIsNone(result.width)
        self.assertIsNone(result.height)

    @patch.object(search, "GOOGLE_BOOKS_API_KEY", "unit-test-key")
    @patch.object(search, "_fetch_json")
    def test_google_books_ambiguous_dimensions_stay_unknown(self, fetch):
        for dimensions in ({"width": "8 in", "height": "210 mm", "thickness": "2-3 cm"},
                           {"width": "nan", "height": "inf", "thickness": "1e2"},
                           {"width": "0", "height": "-2", "thickness": "1000.1 cm"},
                           {"width": "14,2", "height": "14 x 21 cm", "thickness": True},
                           {"width": "9" * 400}, "unknown", None):
            with self.subTest(dimensions=dimensions):
                fetch.return_value = {"items": [{"id": "edition", "volumeInfo": {
                    "title": "Book", "dimensions": dimensions,
                }}]}
                result, = search.search_google_books(title="Book")
                self.assertIsNone(result.width_mm)
                self.assertIsNone(result.height_mm)
                self.assertIsNone(result.thickness_mm)

    @patch.object(search, "GOOGLE_BOOKS_API_KEY", "unit-test-key")
    @patch.object(search, "_fetch_json", side_effect=ValueError("URL with unit-test-key"))
    def test_google_books_failure_does_not_expose_key(self, fetch):
        with self.assertRaisesRegex(RuntimeError, "^Google Books request failed$"):
            search.search_google_books(title="Book")

    @patch.object(search, "GOOGLE_BOOKS_API_KEY", None)
    @patch.object(search, "GEMINI_API_KEY", "gemini-only-key")
    def test_google_books_does_not_reuse_gemini_key(self):
        self.assertFalse(search.google_books_available())
        with self.assertRaisesRegex(RuntimeError, "GOOGLE_BOOKS_API_KEY"):
            search.search_google_books(title="Book")

    def test_mokka_isbn_does_not_fall_back_to_title_or_wrong_edition(self):
        record = MagicMock()
        record.get_fields.side_effect = lambda *tags: [{"a": "9780000000000 (paperback)"}] if tags == ("020",) else []
        connection = MagicMock()
        raw_record = MagicMock(data=b"marc")
        connection.search.return_value = [raw_record]
        fake_zoom = MagicMock()
        fake_zoom.Connection.return_value = connection
        with patch.object(search, "MOKKA_Z3950_AVAILABLE", True), \
                patch.object(search, "zoom", fake_zoom), \
                patch.object(search, "MARCReader", return_value=iter([record])), \
                patch.object(search, "_build_mokka_queries", return_value=[("PQF", "isbn-query")]) as build:
            self.assertEqual(search.search_mokka_z3950(isbn="9780140328721", title="Title"), [])
        build.assert_called_once_with("9780140328721", None, None)
        connection.close.assert_called_once()

    def _gemini_result(self, grounding=None):
        candidate = {"content": {"parts": [{"text": json.dumps([{
            "title": "Book", "sources": ["https://publisher.example/book"], "links": ["https://example.com/extra"]
        }])}]}}
        if grounding is not None:
            candidate["groundingMetadata"] = grounding
        body = json.dumps({"candidates": [candidate]}).encode()
        with patch.object(search, "GEMINI_API_KEY", "test-key"), \
                patch.object(search, "GEMINI_ENABLE_SEARCH", True), \
                patch.object(search, "_GEMINI_COOLDOWN_UNTIL", 0), \
                patch.object(search, "_log_event"), \
                patch.object(search, "urlopen", return_value=io.BytesIO(body)):
            return search.search_google_gemini(title="Book")[0]

    def test_gemini_search_enabled_is_not_grounding_evidence(self):
        result = self._gemini_result()
        self.assertFalse(result.search_grounded)
        self.assertEqual(result.source_urls, ["https://publisher.example/book"])
        self.assertEqual(result.links, ["https://example.com/extra"])
        self.assertEqual(result.edition_match, "unverified")

    def test_gemini_preserves_actual_grounding_urls(self):
        result = self._gemini_result({"groundingChunks": [{"web": {"uri": "https://source.example/book"}}]})
        self.assertTrue(result.search_grounded)
        self.assertEqual(result.source_urls, ["https://publisher.example/book", "https://source.example/book"])


if __name__ == "__main__":
    unittest.main()
