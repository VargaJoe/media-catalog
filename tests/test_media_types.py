import json
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path

from pydantic import ValidationError
from sqlalchemy import create_engine

from domain.clz_import_service import CLZImportService
from domain.models import (
    MEDIA_TYPES,
    TYPE_METADATA_MODELS,
    ItemPersonCreate,
    MediaItemCreate,
    PersonCreate,
)
from infrastructure.clz_xml_parser import parse_clz_xml
from infrastructure.models import Base
from infrastructure.sqlite_item_person_repository import SQLiteItemPersonRepository
from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_person_repository import SQLitePersonRepository


class MediaTypeTaxonomyTests(unittest.TestCase):
    def test_supported_types_follow_product_taxonomy(self):
        self.assertEqual(
            MEDIA_TYPES,
            ["book", "comic", "movie", "game", "music", "board_game"],
        )
        self.assertNotIn("manga", TYPE_METADATA_MODELS)
        self.assertIn("is_tv_series", TYPE_METADATA_MODELS["movie"].model_fields)
        self.assertIn("is_audiobook", TYPE_METADATA_MODELS["book"].model_fields)

    def test_create_rejects_unknown_media_type(self):
        with self.assertRaises(ValidationError):
            MediaItemCreate(media_type="manga", title="Standalone manga type")

    def test_metadata_models_reject_unknown_and_invalid_fields(self):
        with self.assertRaises(ValidationError):
            TYPE_METADATA_MODELS["music"].model_validate({"forgotten_field": "value"})
        with self.assertRaises(ValidationError):
            TYPE_METADATA_MODELS["movie"].model_validate({"runtime": "not-a-number"})

    def test_manual_forms_cover_every_type_metadata_field(self):
        source = (Path(__file__).parents[1] / "static" / "app.js").read_text(encoding="utf-8")
        form_fields = set(re.findall(r'name="meta_([^"]+)', source))
        # These book metadata values intentionally use the shared MediaItem columns.
        book_core_fields = {
            "isbn", "edition", "printed_by", "width", "height", "subjects", "extras",
            "original_title", "original_subtitle", "original_publisher",
            "original_country", "original_language",
        }
        for media_type, model in TYPE_METADATA_MODELS.items():
            covered = form_fields | (book_core_fields if media_type == "book" else set())
            self.assertEqual(
                set(model.model_fields) - covered,
                set(),
                f"Missing manual fields for {media_type}",
            )

    def test_timeline_sidebar_is_collapsible_and_persistent(self):
        root = Path(__file__).parents[1]
        source = (root / "static" / "app.js").read_text(encoding="utf-8")
        base_css = (root / "static" / "style.css").read_text(encoding="utf-8")
        timeline_css = (root / "static" / "layouts" / "timeline-v1.css").read_text(encoding="utf-8")

        self.assertIn("toggleLibrarySidebar()", source)
        self.assertIn("localStorage.setItem('librarySidebarOpen'", source)
        self.assertIn('aria-controls="library-sidebar"', source)
        self.assertRegex(base_css, r"\.btn-sidebar-toggle\s*\{[^}]*display:\s*none;")
        self.assertRegex(timeline_css, r"\.library-sidebar\s*\{[^}]*width:\s*0;")
        self.assertRegex(timeline_css, r"\.btn-sidebar-toggle\s*\{[^}]*display:\s*inline-flex;")
        self.assertRegex(timeline_css, r"\.library-sidebar\.open\s*\{[^}]*width:\s*280px;")

    def test_metadata_roundtrip_and_clearing_for_each_media_type(self):
        samples = {
            "book": {"is_audiobook": True, "duration_seconds": 1234},
            "comic": {"barcode": "9780000000000", "tpb": True},
            "movie": {"runtime": 142, "is_tv_series": True, "episode_count": 8},
            "game": {"platform": "PC", "is_hardware": False},
            "music": {"album_artist": "Test Artist", "disc_count": 2, "live": True},
            "board_game": {"min_players": 2, "complexity": 3.25, "is_expansion": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            repo = SQLiteItemRepository(str(Path(directory) / "library.db"))
            try:
                for media_type, payload in samples.items():
                    item = repo.create(MediaItemCreate(media_type=media_type, title=f"Test {media_type}"))
                    normalized = TYPE_METADATA_MODELS[media_type].model_validate(payload).model_dump(
                        exclude_unset=True
                    )
                    repo.set_item_metadata(item.id, normalized)
                    stored = repo.get_item_metadata(item.id)
                    for key, value in payload.items():
                        expected = str(value).lower() if isinstance(value, bool) else str(value)
                        self.assertEqual(stored[key], expected)

                    key_to_clear = next(iter(payload))
                    repo.set_item_metadata(item.id, {key_to_clear: None})
                    self.assertNotIn(key_to_clear, repo.get_item_metadata(item.id))
            finally:
                repo.engine.dispose()

    def test_legacy_book_tables_are_upgraded_before_orm_creation(self):
        for partially_upgraded in (False, True):
            with self.subTest(partially_upgraded=partially_upgraded), tempfile.TemporaryDirectory() as directory:
                db_path = str(Path(directory) / "library.db")
                item_repo = SQLiteItemRepository(db_path)
                person_repo = SQLitePersonRepository(db_path)
                relation_repo = SQLiteItemPersonRepository(db_path)
                item = item_repo.create(MediaItemCreate(title="Legacy collection item"))
                person = person_repo.create(PersonCreate(name="Legacy Author"))
                relation_repo.add_person_to_item(
                    item.id,
                    ItemPersonCreate(person_id=person.id, role_type="author"),
                )
                item_repo.engine.dispose()
                person_repo.engine.dispose()
                relation_repo.engine.dispose()

                conn = sqlite3.connect(db_path)
                try:
                    conn.execute("ALTER TABLE media_items RENAME TO books")
                    conn.execute("ALTER TABLE item_people RENAME TO book_people")
                    conn.execute("ALTER TABLE book_people RENAME COLUMN item_id TO book_id")
                    conn.commit()
                finally:
                    conn.close()

                if partially_upgraded:
                    engine = create_engine(f"sqlite:///{db_path}")
                    Base.metadata.create_all(engine)
                    engine.dispose()

                migrated_repo = SQLiteItemRepository(db_path)
                migrated_relation_repo = SQLiteItemPersonRepository(db_path)
                try:
                    visible_items = migrated_repo.get_all()
                    self.assertEqual([stored.title for stored in visible_items], ["Legacy collection item"])
                    self.assertEqual(
                        migrated_relation_repo.get_people_for_item(visible_items[0].id)[0].role_type,
                        "author",
                    )

                    # Reopening exercises idempotency after the table rename.
                    reopened_repo = SQLiteItemRepository(db_path)
                    try:
                        self.assertEqual(len(reopened_repo.get_all()), 1)
                    finally:
                        reopened_repo.engine.dispose()
                finally:
                    migrated_repo.engine.dispose()
                    migrated_relation_repo.engine.dispose()


class CLZMediaParserTests(unittest.TestCase):
    def _parse(self, xml: str):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sample.xml"
            path.write_text(xml, encoding="utf-8")
            return parse_clz_xml(str(path))

    def test_music_album_disc_track_hierarchy(self):
        items, media_type = self._parse(
            """<?xml version="1.0" encoding="utf-8"?>
            <musicinfo>
              <musiclist>
                <music>
                  <index>1</index><title>Album</title>
                  <artists><artist><displayname>Artist</displayname></artist></artists>
                  <releasedate><year><displayname>2024</displayname></year></releasedate>
                  <label><displayname>Label</displayname></label>
                  <format><displayname>CD</displayname></format>
                  <nrdiscs>1</nrdiscs><nrtracks>1</nrtracks><lengthsecs>240</lengthsecs>
                  <collectionstatus listid="3">In Collection</collectionstatus>
                  <details><detail type="disc"><index>1</index><details>
                    <detail type="track"><index>1</index><title>Track One</title>
                      <lengthsecs>240</lengthsecs>
                      <artists><artist><displayname>Artist</displayname></artist></artists>
                    </detail>
                  </details></detail></details>
                </music>
              </musiclist>
            </musicinfo>"""
        )
        self.assertEqual(media_type, "music")
        self.assertEqual(items[0]["album_artist"], "Artist")
        self.assertEqual(json.loads(items[0]["tracks_json"])[0]["title"], "Track One")

    def test_movie_tv_series_is_metadata_not_media_type(self):
        items, media_type = self._parse(
            """<movieinfo><movielist><movie>
              <index>1</index><title>Series</title>
              <istvseries boolvalue="1">Yes</istvseries><episodecount>8</episodecount>
              <cast><star><roleid>dfActor</roleid>
                <person><displayname>Actor</displayname></person>
                <character>Hero</character>
              </star></cast>
            </movie></movielist></movieinfo>"""
        )
        self.assertEqual(media_type, "movie")
        self.assertTrue(items[0]["is_tv_series"])
        self.assertEqual(items[0]["episode_count"], 8)
        self.assertEqual(items[0]["authors"][0]["character_name"], "Hero")

    def test_game_hardware_remains_in_video_game_catalog(self):
        items, media_type = self._parse(
            """<gameinfo><gamelist><game>
              <index>1</index><title>Controller</title>
              <gameshardware><displayname>Hardware</displayname></gameshardware>
              <hardware boolvalue="1">Hardware</hardware>
              <hardwarecategory><displayname>Controllers</displayname></hardwarecategory>
              <platform><displayname>Console</displayname></platform>
            </game></gamelist></gameinfo>"""
        )
        self.assertEqual(media_type, "game")
        self.assertTrue(items[0]["is_hardware"])
        self.assertEqual(items[0]["hardware_category"], "Controllers")

    def test_import_service_builds_music_metadata(self):
        service = CLZImportService(None, None, None)
        metadata = service._build_type_metadata(
            {
                "album_artist": "Artist",
                "disc_count": 2,
                "track_count": 17,
                "live": True,
                "tracks_json": "[]",
            },
            "music",
        )
        self.assertEqual(metadata["album_artist"], "Artist")
        self.assertEqual(metadata["disc_count"], "2")
        self.assertEqual(metadata["live"], "true")

    def test_movie_import_persists_tv_metadata_and_character(self):
        parsed, _ = self._parse(
            """<movieinfo><movielist><movie>
              <index>1</index><title>Series</title><bpmovieid>42</bpmovieid>
              <collectionstatus listid="3">In Collection</collectionstatus>
              <istvseries boolvalue="1">Yes</istvseries><episodecount>8</episodecount>
              <cast><star><roleid>dfActor</roleid>
                <person><displayname>Actor</displayname></person>
                <character>Hero</character>
              </star></cast>
            </movie></movielist></movieinfo>"""
        )
        with tempfile.TemporaryDirectory() as directory:
            db_path = str(Path(directory) / "library.db")
            item_repo = SQLiteItemRepository(db_path)
            person_repo = SQLitePersonRepository(db_path)
            relation_repo = SQLiteItemPersonRepository(db_path)
            service = CLZImportService(
                item_repo,
                person_repo,
                relation_repo,
                Path(directory) / "media",
            )

            try:
                imported, _ = service.import_items(parsed, "movie")

                self.assertEqual(imported, 1)
                item = item_repo.get_all()[0]
                self.assertEqual(item_repo.get_item_metadata(item.id)["is_tv_series"], "true")
                relation = relation_repo.get_people_for_item(item.id)[0]
                self.assertEqual(relation.character_name, "Hero")
            finally:
                item_repo.engine.dispose()
                person_repo.engine.dispose()
                relation_repo.engine.dispose()

    def test_comic_import_preserves_parser_normalized_roles(self):
        parsed, media_type = self._parse(
            """<comicinfo><comiclist><comic>
              <index>1</index>
              <mainsection><title>Role Test Comic</title><bpcomicid>99</bpcomicid></mainsection>
              <allcreators>
                <person><displayname>Writer Person</displayname><roleid>dfWriter</roleid></person>
                <person><displayname>Artist Person</displayname><roleid>dfArtist</roleid></person>
                <person><displayname>Colorist Person</displayname><roleid>dfColorist</roleid></person>
                <person><displayname>Letterer Person</displayname><roleid>dfLetterer</roleid></person>
              </allcreators>
            </comic></comiclist></comicinfo>"""
        )
        self.assertEqual(media_type, "comic")
        self.assertEqual(
            {person["role_type"] for person in parsed[0]["authors"]},
            {"writer", "artist", "colorist", "letterer"},
        )

        with tempfile.TemporaryDirectory() as directory:
            db_path = str(Path(directory) / "library.db")
            item_repo = SQLiteItemRepository(db_path)
            person_repo = SQLitePersonRepository(db_path)
            relation_repo = SQLiteItemPersonRepository(db_path)
            service = CLZImportService(item_repo, person_repo, relation_repo)
            try:
                imported, _ = service.import_items(parsed, media_type)
                self.assertEqual(imported, 1)
                item = item_repo.get_all()[0]
                self.assertEqual(
                    {relation.role_type for relation in relation_repo.get_people_for_item(item.id)},
                    {"writer", "artist", "colorist", "letterer"},
                )
            finally:
                item_repo.engine.dispose()
                person_repo.engine.dispose()
                relation_repo.engine.dispose()


if __name__ == "__main__":
    unittest.main()
