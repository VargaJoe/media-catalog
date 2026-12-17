"""Pure capability configuration and precision-aware personal usage dates.

Profiles describe tracking; they do not extend the inventory's MEDIA_TYPES.
Only trusted application configuration should call ``register_profile``.
"""

from __future__ import annotations

import calendar
from copy import deepcopy
from datetime import date, datetime, time
from fractions import Fraction
import re
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, model_validator


TRACKING_UNITS = (
    "page", "chapter", "volume", "episode", "second", "minute",
    "percent", "session", "track", "scenario",
)
_PROFILE_FIELDS = {
    "id", "label", "allowed_units", "component_kinds",
    "can_complete", "can_track", "recurring",
}
_IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,63}\Z")
_PROFILES: dict[str, dict[str, Any]] = {}


def register_profile(key: str, profile: dict) -> dict:
    """Validate and copy a data-only profile into the application registry.

    Registration may replace a profile during trusted application setup.
    Neither the supplied dictionary nor returned dictionaries expose the
    registry's mutable state. Units are stable shared identifiers; component
    kinds may be extended with another safe identifier by application code.
    """
    if not isinstance(key, str) or not _IDENTIFIER.fullmatch(key):
        raise ValueError("Profile key must be a lowercase identifier")
    if not isinstance(profile, dict) or set(profile) != _PROFILE_FIELDS:
        raise ValueError("Profile must contain exactly the supported capability fields")
    if not isinstance(profile["id"], str) or profile["id"] != key:
        raise ValueError("Profile id must match its registry key")
    label = profile["label"]
    if not isinstance(label, str) or not label.strip() or len(label) > 120:
        raise ValueError("Profile label must be nonempty and at most 120 characters")
    for field in ("can_complete", "can_track", "recurring"):
        if type(profile[field]) is not bool:
            raise ValueError(f"{field} must be a boolean")
    for field in ("allowed_units", "component_kinds"):
        values = profile[field]
        if not isinstance(values, list) or len(values) > 32:
            raise ValueError(f"{field} must be a bounded list")
        if any(not isinstance(value, str) or not _IDENTIFIER.fullmatch(value) for value in values):
            raise ValueError(f"{field} must contain identifiers only")
        if len(values) != len(set(values)):
            raise ValueError(f"{field} cannot contain duplicates")
    if any(unit not in TRACKING_UNITS for unit in profile["allowed_units"]):
        raise ValueError("Profile contains an unsupported tracking unit")
    if not profile["can_track"] and (
        profile["allowed_units"] or profile["component_kinds"]
        or profile["can_complete"] or profile["recurring"]
    ):
        raise ValueError("A non-trackable profile cannot expose tracking capabilities")
    if profile["can_track"] and not profile["allowed_units"]:
        raise ValueError("A trackable profile requires at least one unit")
    if profile["recurring"] and profile["can_complete"]:
        raise ValueError("An open-ended recurring profile cannot require completion")
    _PROFILES[key] = deepcopy(profile)
    return deepcopy(_PROFILES[key])


def list_profiles() -> list[dict]:
    """Return independent JSON-ready profile descriptions in registration order."""
    return deepcopy(list(_PROFILES.values()))


def _profile(key: str, label: str, units: list[str], components: list[str], *,
             complete: bool = True, track: bool = True, recurring: bool = False) -> dict:
    return {
        "id": key, "label": label, "allowed_units": units,
        "component_kinds": components, "can_complete": complete,
        "can_track": track, "recurring": recurring,
    }


for _definition in (
    _profile("book", "Book", ["page", "chapter", "percent"], ["chapter"]),
    _profile("audiobook", "Audiobook", ["second", "minute", "chapter", "percent"], ["chapter", "track"]),
    _profile("comic", "Comic", ["page", "chapter", "volume", "percent"], ["issue", "volume", "chapter"]),
    _profile("manga", "Manga / manhwa / manhua", ["page", "chapter", "volume", "percent"], ["volume", "chapter"]),
    _profile("movie", "Movie", ["second", "minute", "percent"], []),
    _profile("tv_series", "TV / anime series", ["episode", "second", "minute", "percent"], ["season", "episode"]),
    _profile("game", "Video game", ["percent", "session", "minute", "second"], ["chapter", "scenario"]),
    _profile("music", "Music", ["track", "second", "minute", "percent"], ["disc", "track"]),
    _profile("board_game", "Board game", ["session", "scenario"], ["scenario"], complete=False, recurring=True),
    _profile("card_game", "Card game", ["session", "scenario"], ["scenario"], complete=False, recurring=True),
    _profile("hardware", "Game hardware", [], [], complete=False, track=False),
    _profile("unknown", "Unsupported media", [], [], complete=False, track=False),
):
    register_profile(_definition["id"], _definition)
del _definition


def _true(value: Any) -> bool:
    # Metadata storage is a string key/value table; never use bool("false").
    return value is True or (type(value) is int and value == 1) or (
        isinstance(value, str) and value.strip().casefold() in {"true", "yes", "1"}
    )


def _hint_text(item: dict, metadata: dict) -> str:
    fields = ("format", "subtype", "media_subtype", "content_type", "type", "category", "media_kind")
    values = [source.get(field) for source in (item, metadata) for field in fields]
    return " ".join(re.sub(r"[^a-z0-9]+", " ", value.casefold())
                    for value in values if isinstance(value, str))


def resolve_profile(item: dict, metadata: dict | None = None, override: str | None = None) -> dict:
    """Resolve existing inventory subtype/format metadata without changing it.

    An explicit registered override supports correcting ambiguous metadata.
    Unknown media remain listable, with tracking disabled, until registered.
    Titles/genres are deliberately excluded from subtype inference.
    """
    if not isinstance(item, dict) or (metadata is not None and not isinstance(metadata, dict)):
        raise ValueError("Item and metadata must be dictionaries")
    if override is not None:
        if not isinstance(override, str) or override not in _PROFILES:
            raise ValueError("Unknown tracking profile override")
        return deepcopy(_PROFILES[override])
    nested = item.get("type_metadata")
    details = dict(nested) if isinstance(nested, dict) else {}
    details.update(metadata or {})
    media_type = item.get("media_type", "book")
    if not isinstance(media_type, str):
        raise ValueError("Media type must be a string")
    media_type = media_type.strip().casefold().replace("-", "_").replace(" ", "_")
    hints = _hint_text(item, details)
    if media_type == "game" and (
        _true(details.get("is_hardware")) or _true(item.get("is_hardware"))
        or re.search(r"\bhardware\b", hints)
        or bool(details.get("hardware_category"))
    ):
        key = "hardware"
    elif media_type == "book" and (
        _true(details.get("is_audiobook")) or _true(item.get("is_audiobook"))
        or re.search(r"\baudio\s*book\b", hints)
    ):
        key = "audiobook"
    elif media_type == "comic" and re.search(r"\b(manga|manhwa|manhua)\b", hints):
        key = "manga"
    elif media_type == "movie" and (
        _true(details.get("is_tv_series")) or _true(item.get("is_tv_series"))
        or re.search(r"\b(tv\s*(series|show)|television|anime)\b", hints)
    ):
        key = "tv_series"
    elif media_type == "board_game" and re.search(r"\bcard\s*game\b", hints):
        key = "card_game"
    else:
        key = {
            "manhwa": "manga", "manhua": "manga", "anime": "tv_series",
            "tv": "tv_series", "tv_show": "tv_series", "cardgame": "card_game",
            "game_hardware": "hardware",
        }.get(media_type, media_type)
    return deepcopy(_PROFILES.get(key, _PROFILES["unknown"]))


_INSTANT = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}"
    r"(?::[0-9]{2}(?:\.[0-9]+)?)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2})\Z"
)


class UsageDate(BaseModel):
    """A supplied usage date and its precision, separate from recorded_at.

    Extended ISO calendar dates and offset-bearing ISO instants are accepted.
    No input is stripped, normalized, completed, or converted to another zone.
    """

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    precision: Literal["unknown", "year", "month", "day", "instant"] = "unknown"
    value: str | None = None
    timezone: str | None = None

    @model_validator(mode="after")
    def validate_date(self) -> UsageDate:
        if self.timezone is not None:
            try:
                ZoneInfo(self.timezone)
            except (ZoneInfoNotFoundError, ValueError) as exc:
                raise ValueError("timezone must name an installed IANA time zone") from exc
        if self.precision == "unknown":
            if self.value is not None:
                raise ValueError("An unknown usage date must have a null value")
            return self
        if self.value is None:
            raise ValueError("A known usage date requires a value")
        value = self.value
        if self.precision == "year":
            if not re.fullmatch(r"[0-9]{4}", value):
                raise ValueError("Year dates must use YYYY")
            date(int(value), 1, 1)
        elif self.precision == "month":
            if not re.fullmatch(r"[0-9]{4}-[0-9]{2}", value):
                raise ValueError("Month dates must use YYYY-MM")
            date(int(value[:4]), int(value[5:]), 1)
        elif self.precision == "day":
            if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
                raise ValueError("Day dates must use YYYY-MM-DD")
            date.fromisoformat(value)
        else:
            if not _INSTANT.fullmatch(value):
                raise ValueError("Instant dates require an ISO date/time and UTC offset")
            if value[-1].upper() != "Z" and (int(value[-5:-3]) > 23 or int(value[-2:]) > 59):
                # datetime.fromisoformat otherwise normalizes e.g. +00:60.
                raise ValueError("Instant UTC offset is outside its ISO range")
            instant = datetime.fromisoformat(value.upper())
            if instant.utcoffset() is None:
                raise ValueError("Instant dates require a UTC offset")
        return self


def _usage_date(value: UsageDate | dict | None) -> UsageDate:
    return value if isinstance(value, UsageDate) else UsageDate.model_validate(value if value is not None else {})


def date_bounds(value: UsageDate | dict) -> tuple[str | None, str | None]:
    """Inclusive local calendar-day bounds for filtering/sorting, never storage.

    These bounds do not claim that a year/month is an exact event on its first
    day. An instant retains its supplied local day even across UTC midnight.
    """
    supplied = _usage_date(value)
    raw = supplied.value
    if raw is None:
        return None, None
    if supplied.precision == "year":
        return f"{raw}-01-01", f"{raw}-12-31"
    if supplied.precision == "month":
        last_day = calendar.monthrange(int(raw[:4]), int(raw[5:]))[1]
        return f"{raw}-01", f"{raw}-{last_day:02d}"
    return raw[:10], raw[:10]


def _instant_key(value: str) -> Fraction:
    instant = datetime.fromisoformat(value.upper())
    fraction = re.search(r"\.([0-9]+)", value)
    return (Fraction(instant.toordinal() * 86400 + instant.hour * 3600 + instant.minute * 60 + instant.second)
            - int(instant.utcoffset().total_seconds())
            + (Fraction("0." + fraction.group(1)) if fraction else 0))


def _interval(value: UsageDate) -> tuple[Fraction, Fraction]:
    if value.precision == "instant":
        key = _instant_key(value.value)
        return key, key
    first, last = date_bounds(value)
    lower, upper = date.fromisoformat(first), date.fromisoformat(last)
    if value.timezone is None:
        # A partial date without a zone may refer to any local UTC offset.
        return Fraction(lower.toordinal() * 86400 - 86400), Fraction((upper.toordinal() + 1) * 86400 + 86400)
    zone = ZoneInfo(value.timezone)
    lower_offset = datetime.combine(lower, time.min, zone).utcoffset().total_seconds()
    upper_offset = datetime.combine(upper, time.max, zone).utcoffset().total_seconds()
    return Fraction(lower.toordinal() * 86400 - int(lower_offset)), Fraction((upper.toordinal() + 1) * 86400 - int(upper_offset))


def assert_date_order(start: UsageDate | dict | None, end: UsageDate | dict | None) -> None:
    """Reject only definitely inverted ranges; overlapping/unknown dates pass.

    Two partial dates in the same local context compare as calendar ranges.
    Instants and explicitly different zones compare as time ranges; an absent
    zone broadens a partial date rather than inventing a UTC date for it.
    """
    beginning, ending = _usage_date(start), _usage_date(end)
    if beginning.precision == "unknown" or ending.precision == "unknown":
        return
    if beginning.precision != "instant" and ending.precision != "instant" and beginning.timezone == ending.timezone:
        inverted = date_bounds(beginning)[0] > date_bounds(ending)[1]
    else:
        earliest = _interval(beginning)[0]
        latest = _interval(ending)[1]
        inverted = earliest > latest if ending.precision == "instant" else earliest >= latest
    if inverted:
        raise ValueError("Usage start is definitely after usage end")
