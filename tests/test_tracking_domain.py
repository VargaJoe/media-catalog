import copy
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from domain.models import MEDIA_TYPES
from domain.tracking import UsageDate, assert_date_order, date_bounds, list_profiles, register_profile, resolve_profile


class TrackingProfilesTest(unittest.TestCase):
    def setUp(self):
        # A registered fixture must not change another test's application config.
        registry_patch = patch.dict("domain.tracking._PROFILES")
        registry_patch.start()
        self.addCleanup(registry_patch.stop)

    def test_existing_media_and_supported_subtypes(self):
        cases = [
            ({"media_type": "book"}, {}, "book"),
            ({"media_type": "book"}, {"is_audiobook": "true"}, "audiobook"),
            ({"media_type": "book", "format": "Audio book MP3"}, {}, "audiobook"),
            ({"media_type": "comic"}, {}, "comic"),
            ({"media_type": "comic", "format": "Digital Manga"}, {}, "manga"),
            ({"media_type": "comic"}, {"subtype": "Manhwa"}, "manga"),
            ({"media_type": "comic"}, {"type": "Manhua"}, "manga"),
            ({"media_type": "movie"}, {}, "movie"),
            ({"media_type": "movie"}, {"is_tv_series": "1"}, "tv_series"),
            ({"media_type": "movie", "subtype": "Anime"}, {}, "tv_series"),
            ({"media_type": "movie", "format": "TV-series DVD"}, {}, "tv_series"),
            ({"media_type": "game"}, {}, "game"),
            ({"media_type": "game"}, {"is_hardware": "true"}, "hardware"),
            ({"media_type": "game"}, {"media_kind": "hardware"}, "hardware"),
            ({"media_type": "game"}, {"hardware_category": "controller"}, "hardware"),
            ({"media_type": "music"}, {}, "music"),
            ({"media_type": "board_game"}, {}, "board_game"),
            ({"media_type": "board_game", "subtype": "Collectible cardgame"}, {}, "card_game"),
        ]
        for item, metadata, expected in cases:
            with self.subTest(item=item, metadata=metadata):
                self.assertEqual(resolve_profile(item, metadata)["id"], expected)
        self.assertEqual(MEDIA_TYPES, ["book", "comic", "movie", "game", "music", "board_game"])

    def test_false_string_flags_titles_and_genres_do_not_change_profile(self):
        self.assertEqual(resolve_profile({"media_type": "game"}, {"is_hardware": "false"})["id"], "game")
        self.assertEqual(resolve_profile({"media_type": "book"}, {"is_audiobook": "0"})["id"], "book")
        self.assertEqual(resolve_profile({"media_type": "movie", "title": "Anime TV show", "genre": "anime"})["id"], "movie")

    def test_capabilities_preserve_independent_units_and_open_ended_sessions(self):
        comic = resolve_profile({"media_type": "comic"})
        self.assertIn("volume", comic["allowed_units"])
        self.assertIn("chapter", comic["allowed_units"])
        for media_type in ("board_game", "card_game"):
            profile = resolve_profile({"media_type": media_type})
            self.assertTrue(profile["recurring"])
            self.assertFalse(profile["can_complete"])
            self.assertIn("session", profile["allowed_units"])
        hardware = resolve_profile({"media_type": "game"}, {"is_hardware": True})
        self.assertFalse(hardware["can_track"])
        self.assertFalse(hardware["can_complete"])
        self.assertEqual(hardware["allowed_units"], [])

    def test_explicit_override_and_nested_metadata(self):
        item = {"media_type": "book", "format": "Paperback", "type_metadata": {"is_audiobook": True}}
        self.assertEqual(resolve_profile(item)["id"], "audiobook")
        self.assertEqual(resolve_profile(item, {"is_audiobook": False})["id"], "book")
        self.assertEqual(resolve_profile(item, override="manga")["id"], "manga")
        for invalid in ("missing", "", 42, {}):
            with self.subTest(override=invalid), self.assertRaises(ValueError):
                resolve_profile(item, override=invalid)

    def test_future_profile_is_data_only_and_registry_is_not_mutable_by_callers(self):
        profile = {
            "id": "podcast", "label": "Podcast", "allowed_units": ["episode", "second"],
            "component_kinds": ["episode"], "can_complete": True,
            "can_track": True, "recurring": False,
        }
        register_profile("podcast", profile)
        profile["allowed_units"].clear()
        resolved = resolve_profile({"media_type": "podcast"})
        self.assertEqual(resolved["allowed_units"], ["episode", "second"])
        resolved["allowed_units"].append("page")
        self.assertEqual(resolve_profile({"media_type": "podcast"})["allowed_units"], ["episode", "second"])
        listed = list_profiles()
        listed[0]["component_kinds"].clear()
        self.assertEqual(resolve_profile({"media_type": "book"})["component_kinds"], ["chapter"])
        self.assertEqual(resolve_profile({"media_type": "unregistered_media"})["id"], "unknown")

    def test_invalid_profiles_are_not_registered(self):
        base = {
            "id": "invalid_fixture", "label": "Fixture", "allowed_units": ["episode"],
            "component_kinds": ["episode"], "can_complete": True,
            "can_track": True, "recurring": False,
        }
        changes = [
            {"id": "wrong"}, {"label": " "}, {"can_track": 1},
            {"allowed_units": ["hours"]}, {"allowed_units": ["page", "page"]},
            {"allowed_units": [lambda: 1]}, {"allowed_units": []},
            {"component_kinds": ["../../script"]}, {"recurring": True},
            {"can_track": False}, {"untrusted_code": "run()"},
        ]
        for change in changes:
            with self.subTest(change=change), self.assertRaises(ValueError):
                register_profile("invalid_fixture", {**copy.deepcopy(base), **change})
        self.assertEqual(resolve_profile({"media_type": "invalid_fixture"})["id"], "unknown")


class UsageDatesTest(unittest.TestCase):
    def test_precision_preserved_and_local_calendar_bounds(self):
        cases = [
            ({}, (None, None)),
            ({"precision": "year", "value": "2024"}, ("2024-01-01", "2024-12-31")),
            ({"precision": "month", "value": "2024-02"}, ("2024-02-01", "2024-02-29")),
            ({"precision": "month", "value": "2025-02"}, ("2025-02-01", "2025-02-28")),
            ({"precision": "day", "value": "2024-02-29"}, ("2024-02-29", "2024-02-29")),
            ({"precision": "instant", "value": "2026-12-07T00:01:02.123456789+14:00"}, ("2026-12-07", "2026-12-07")),
            ({"precision": "instant", "value": "2026-12-07t08:30z"}, ("2026-12-07", "2026-12-07")),
        ]
        for raw, bounds in cases:
            with self.subTest(raw=raw):
                value = UsageDate.model_validate(raw)
                self.assertEqual(value.value, raw.get("value"))
                self.assertEqual(date_bounds(value), bounds)
                self.assertEqual(date_bounds(raw), bounds)

    def test_iana_timezone_validation(self):
        raw = {"precision": "day", "value": "2026-12-07", "timezone": "Europe/Budapest"}
        self.assertEqual(UsageDate.model_validate(raw).model_dump(), raw)
        for timezone in ("Not/AZone", "+02:00", "../UTC", "", 4):
            with self.subTest(timezone=timezone), self.assertRaises(ValidationError):
                UsageDate(timezone=timezone)

    def test_invalid_and_ambiguous_values_rejected(self):
        invalid = [
            {"precision": "unknown", "value": "2026"},
            {"precision": "year"}, {"precision": "year", "value": 2026},
            {"precision": "year", "value": "0000"}, {"precision": "year", "value": "26"},
            {"precision": "month", "value": "2026-13"}, {"precision": "month", "value": "2026-2"},
            {"precision": "day", "value": "2025-02-29"}, {"precision": "day", "value": "2026-12-07 "},
            {"precision": "day", "value": "07/12/2026"}, {"precision": "day", "value": "20261207"},
            {"precision": "instant", "value": "2026-12-07T12:00:00"},
            {"precision": "instant", "value": "2026-12-07 12:00:00Z"},
            {"precision": "instant", "value": "2026-12-07T12:00+25:00"},
            {"precision": "instant", "value": "2026-12-07T12:00+00:60"},
            {"precision": "instant", "value": "2026-12-07T25:00Z"},
            {"precision": "fortnight", "value": "2026"}, {"unexpected": True},
        ]
        for raw in invalid:
            with self.subTest(raw=raw), self.assertRaises(ValidationError):
                UsageDate.model_validate(raw)

    def test_only_definitely_inverted_partial_ranges_are_rejected(self):
        year = {"precision": "year", "value": "2026"}
        january = {"precision": "month", "value": "2026-01"}
        december = {"precision": "day", "value": "2026-12-07"}
        assert_date_order(year, january)
        assert_date_order(december, year)
        assert_date_order({}, january)
        assert_date_order(december, None)
        with self.assertRaises(ValueError):
            assert_date_order(december, january)
        with self.assertRaises(ValueError):
            assert_date_order(year, {"precision": "year", "value": "2025"})

    def test_instant_order_uses_offsets_and_fractional_precision(self):
        early = {"precision": "instant", "value": "2026-12-07T00:30:00+02:00"}
        late = {"precision": "instant", "value": "2026-12-06T23:30:00Z"}
        assert_date_order(early, late)
        with self.assertRaises(ValueError):
            assert_date_order(late, early)
        with self.assertRaises(ValueError):
            assert_date_order(
                {"precision": "instant", "value": "2026-12-07T12:00:00.123456789Z"},
                {"precision": "instant", "value": "2026-12-07T12:00:00.123456788Z"},
            )

    def test_mixed_precision_and_zones_do_not_invent_a_date_context(self):
        start = {"precision": "instant", "value": "2026-12-07T00:30:00+14:00"}
        end = {"precision": "day", "value": "2026-12-06"}
        assert_date_order(start, end)
        with self.assertRaises(ValueError):
            assert_date_order(start, {"precision": "day", "value": "2026-12-01"})
        assert_date_order(
            {"precision": "day", "value": "2026-12-07", "timezone": "Asia/Tokyo"},
            {"precision": "day", "value": "2026-12-06", "timezone": "Pacific/Honolulu"},
        )


if __name__ == "__main__":
    unittest.main()
