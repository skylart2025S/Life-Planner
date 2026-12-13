"""Transactional PostgreSQL planner. Caller identity must come from authentication.

Each operation opens a fresh connection and transaction. All service access to a
snapshot takes its row lock, ensuring consistent reads and serial application.
Plan discovery reads only bounded metadata without locking individual plans.
The database role and DSN are trusted deployment configuration, not user input.
"""

from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from life_planner.planning import (Change, MealSnapshot, MealSnapshotIngredient,
                                   PlanItem, Planner, Proposal, utc)
from life_planner.outfit_snapshot import (
    OutfitSnapshot,
    OutfitSnapshotPiece,
    build_outfit_snapshot,
)
from life_planner.outfit_recommendation import InvalidRecommendation
from life_planner.meal_recommendation import (
    IngredientSnapshot, MealCandidate, MealRecommendation, RecipeSnapshot,
    InvalidMealRecommendation, validate_meal_recommendations,
)


class StaleProposalError(ValueError):
    """The caller's view of a plan is older than its current revision."""


class UndoConflictError(ValueError):
    """The current plan state has no single safe, latest change to undo."""


_EXPECTED_REVISION_OMITTED = object()


@dataclass(frozen=True)
class PlanSnapshot:
    revision: int
    items: tuple[PlanItem, ...]


@dataclass(frozen=True)
class PlanSummary:
    plan_id: str
    revision: int


@dataclass(frozen=True)
class PlanPage:
    plans: tuple[PlanSummary, ...]
    next_after: str | None


@dataclass(frozen=True)
class PlanHistoryEntry:
    proposal_id: str
    applied_revision: int
    created_at: datetime
    proposal_type: str
    change_count: int
    undoable: bool


@dataclass(frozen=True)
class PlanHistoryPage:
    revision: int
    entries: tuple[PlanHistoryEntry, ...]
    next_before: int | None


@dataclass(frozen=True)
class WardrobeSnapshot:
    revision: int
    garments: tuple[dict, ...]
    outfits: tuple[dict, ...]


@dataclass(frozen=True)
class PreferencesSnapshot:
    revision: int
    meal: dict
    wardrobe: dict


@dataclass(frozen=True)
class PantrySnapshot:
    revision: int
    ingredients: tuple[dict, ...]


@dataclass(frozen=True)
class RecipeCatalogSnapshot:
    revision: int
    recipes: tuple[dict, ...]


@dataclass(frozen=True)
class WeeklyRoutineSnapshot:
    revision: int
    routines: tuple[dict, ...]


@dataclass(frozen=True)
class MealCandidateContext:
    pantry: PantrySnapshot
    preferences: PreferencesSnapshot
    recipes: RecipeCatalogSnapshot


@dataclass(frozen=True)
class OutfitAttachmentResult:
    applied_revision: int
    snapshot: OutfitSnapshot


@dataclass(frozen=True)
class MealAttachmentResult:
    applied_revision: int
    snapshot: MealSnapshot


class StaleWardrobeError(ValueError):
    """The wardrobe changed after the caller read its current revision."""


class StalePreferencesError(ValueError):
    """Account preferences changed after the caller read their current revision."""


class StalePantryError(ValueError):
    """The pantry changed after the caller read its current revision."""


class StaleRoutinesError(ValueError):
    """The account routines changed after the caller read their revision."""


class StaleRecipesError(ValueError):
    """The account recipes changed after the caller read their current revision."""


_EMPTY_MEAL_PREFERENCES = {
    "dietary_restrictions": [], "allergies": [], "avoided_ingredients": [],
    "preferred_cuisines": []
}
_EMPTY_WARDROBE_PREFERENCES = {"preferred_colors": [], "preferred_styles": []}
_PANTRY_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,64}")
_RECIPE_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,64}")
_PLAN_ITEM_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,128}")
_WARDROBE_ID_PATTERN = re.compile(r"[A-Za-z0-9-]{1,64}")
_WARDROBE_CATEGORIES = frozenset(("top", "bottom", "one-piece", "shoes", "layer"))
_WARDROBE_OCCASIONS = frozenset(("casual", "work", "workout", "any"))
_ROUTINE_ID_PATTERN = re.compile(r"[A-Za-z0-9-]{1,64}")
_ROUTINE_KINDS = frozenset(("workout", "study", "meal", "clothing", "personal"))
_ROUTINE_DATE_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}")
_ROUTINE_TIME_PATTERN = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d")
_ROUTINE_INSTANT_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")
_MAX_ACCOUNT_ROUTINES = 100
_MAX_ROUTINE_OCCURRENCES = 256
_MAX_ACTIVE_ROUTINE_OCCURRENCES = 500
_MAX_ROUTINE_SNAPSHOT_BYTES = 500_000


def _routine_date(value, label: str) -> date:
    if type(value) is not str or _ROUTINE_DATE_PATTERN.fullmatch(value) is None:
        raise ValueError(f"Invalid routine {label}")
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        raise ValueError(f"Invalid routine {label}") from None
    if parsed.isoformat() != value or not 2000 <= parsed.year <= 2100:
        raise ValueError(f"Invalid routine {label}")
    return parsed


def _routine_instant_text(value: datetime) -> str:
    utc_value = value.astimezone(timezone.utc)
    return utc_value.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _routine_dst_options(rule: dict, date_value: date) -> tuple[set[str], bool]:
    """Return explicit gap/fold instants; a normal wall time has no choices."""
    try:
        zone = ZoneInfo(rule["timeZone"])
    except (TypeError, ValueError, ZoneInfoNotFoundError):
        raise ValueError("Invalid routine timezone") from None
    hour, minute = (int(value) for value in rule["localStartTime"].split(":"))
    wall = datetime(date_value.year, date_value.month, date_value.day, hour, minute)
    candidates, in_range, shifted, shifted_in_range = set(), set(), set(), set()
    for fold in (0, 1):
        instant = wall.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc)
        round_trip = instant.astimezone(zone).replace(tzinfo=None)
        instant_text = _routine_instant_text(instant)
        if round_trip == wall:
            candidates.add(instant_text)
            if 2000 <= instant.year <= 2100:
                in_range.add(instant_text)
        else:
            shifted.add(instant_text)
            if 2000 <= instant.year <= 2100:
                shifted_in_range.add(instant_text)
    if candidates:
        # Ordinary local times produce the same instant for both folds and may
        # not carry an invented resolution. Ambiguous folds have two options.
        if len(candidates) > 1:
            return in_range, True
        return (in_range, False) if in_range else (set(), True)
    # For a gap, fold=0/1 map to the explicit shift-forward/backward options
    # produced by the device RecurrenceDomain. The client cannot assert either.
    if len(shifted) != len(shifted_in_range):
        return set(), True
    return shifted_in_range, bool(shifted)


def _validate_weekly_routines(value) -> list[dict]:
    """Strictly validate the account-backed version-1 device routine shape."""
    if type(value) is not list or len(value) > _MAX_ACCOUNT_ROUTINES:
        raise ValueError("Routine collection supports at most 100 routines")
    result, routine_ids = [], set()
    active_resolved = 0
    for item in value:
        if type(item) is not dict or set(item) != {"rule", "paused", "choices", "skippedDates"}:
            raise ValueError("Invalid weekly routine fields")
        rule = item["rule"]
        rule_keys = {"id", "title", "kind", "timeZone", "startDate", "endDate",
                     "localStartTime", "durationMinutes", "weekdays"}
        if type(rule) is not dict or set(rule) != rule_keys:
            raise ValueError("Invalid weekly rule fields")
        identifier = rule["id"]
        if (type(identifier) is not str or _ROUTINE_ID_PATTERN.fullmatch(identifier) is None
                or identifier in routine_ids):
            raise ValueError("Duplicate or invalid routine ID")
        title = rule["title"]
        if (type(title) is not str or not 1 <= len(title) <= 200 or not title.strip()
                or title != title.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in title)):
            raise ValueError("Invalid routine title")
        try:
            title.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Invalid routine title") from None
        if type(rule["kind"]) is not str or rule["kind"] not in _ROUTINE_KINDS:
            raise ValueError("Invalid routine kind")
        zone_name = rule["timeZone"]
        if (type(zone_name) is not str or len(zone_name) > 128
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in zone_name)
                or not (zone_name == "UTC" or "/" in zone_name)):
            raise ValueError("Invalid routine timezone")
        try:
            ZoneInfo(zone_name)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("Invalid routine timezone") from None
        start = _routine_date(rule["startDate"], "start date")
        end = _routine_date(rule["endDate"], "end date")
        if end < start or (end - start).days >= 366:
            raise ValueError("Routine date range cannot exceed 366 days")
        if type(rule["localStartTime"]) is not str or _ROUTINE_TIME_PATTERN.fullmatch(rule["localStartTime"]) is None:
            raise ValueError("Invalid routine local time")
        duration = rule["durationMinutes"]
        if type(duration) is not int or not 1 <= duration <= 1440:
            raise ValueError("Invalid routine duration")
        weekdays = rule["weekdays"]
        if (type(weekdays) is not list or not 1 <= len(weekdays) <= 7
                or any(type(day) is not int or not 0 <= day <= 6 for day in weekdays)
                or len(set(weekdays)) != len(weekdays)):
            raise ValueError("Invalid routine weekdays")
        weekdays = sorted(weekdays)
        if type(item["paused"]) is not bool:
            raise ValueError("Invalid routine pause state")

        skipped_input = item["skippedDates"]
        if type(skipped_input) is not list or len(skipped_input) > 366:
            raise ValueError("A routine can have no more than 366 skipped dates")
        skipped_dates = set()
        for text in skipped_input:
            skipped = _routine_date(text, "skipped date")
            if (skipped < start or skipped > end or (skipped.weekday() + 1) % 7 not in weekdays
                    or text in skipped_dates):
                raise ValueError("Invalid or duplicate skipped routine date")
            skipped_dates.add(text)

        # Keep active rules within the browser v1 recurrence domain's per-rule
        # expansion bound. That domain expands unresolved DST dates as well,
        # so count all generated dates before resolution/choices. Device state
        # validation exempts paused rules; preserve that round-trip behavior.
        if not item["paused"]:
            generated_count = 0
            day = start
            while day <= end:
                if ((day.weekday() + 1) % 7 in weekdays
                        and day.isoformat() not in skipped_dates):
                    generated_count += 1
                    if generated_count > _MAX_ROUTINE_OCCURRENCES:
                        raise ValueError("Active routine rule exceeds 256 generated occurrences")
                day += timedelta(days=1)

        choices_input = item["choices"]
        if type(choices_input) is not list or len(choices_input) > 366:
            raise ValueError("A routine can have no more than 366 DST choices")
        choices_by_date, choices = {}, []
        normalized_rule = {**rule, "weekdays": weekdays}
        for choice in choices_input:
            if type(choice) is not dict or set(choice) != {"date", "instant"}:
                raise ValueError("Invalid routine DST choice")
            choice_date = _routine_date(choice["date"], "DST choice date")
            instant = choice["instant"]
            if (choice_date < start or choice_date > end or (choice_date.weekday() + 1) % 7 not in weekdays
                    or type(instant) is not str or _ROUTINE_INSTANT_PATTERN.fullmatch(instant) is None
                    or choice["date"] in choices_by_date):
                raise ValueError("Invalid or duplicate routine DST choice")
            try:
                parsed_instant = datetime.strptime(instant, "%Y-%m-%dT%H:%M:%S.%fZ").replace(
                    tzinfo=timezone.utc)
            except ValueError:
                raise ValueError("Invalid routine DST choice instant") from None
            if not 2000 <= parsed_instant.year <= 2100:
                raise ValueError("Routine DST choice instant is outside the supported range")
            allowed, unresolved = _routine_dst_options(normalized_rule, choice_date)
            if not unresolved or instant not in allowed:
                raise ValueError("Routine DST choice is not a valid option for its local time")
            choices_by_date[choice["date"]] = instant
            choices.append({"date": choice["date"], "instant": instant})

        normalized = {"rule": normalized_rule, "paused": item["paused"],
                      "choices": choices, "skippedDates": sorted(skipped_dates)}
        if not item["paused"]:
            day = start
            while day <= end:
                date_text = day.isoformat()
                # Python Monday=0, device Sunday=0.
                weekday = (day.weekday() + 1) % 7
                if weekday in weekdays and date_text not in skipped_dates:
                    allowed, unresolved = _routine_dst_options(normalized_rule, day)
                    if not unresolved or choices_by_date.get(date_text) in allowed:
                        active_resolved += 1
                        if active_resolved > _MAX_ACTIVE_ROUTINE_OCCURRENCES:
                            raise ValueError("Routine collection exceeds 500 active resolved occurrences")
                day += timedelta(days=1)
        routine_ids.add(identifier)
        result.append(normalized)
    try:
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, UnicodeEncodeError):
        raise ValueError("Invalid routine collection") from None
    if len(encoded) > _MAX_ROUTINE_SNAPSHOT_BYTES:
        raise ValueError("Routine collection exceeds 500 KB")
    return result


def _validate_wardrobe_style_tags(value) -> list[str]:
    """Validate explicit, bounded user tags without silently normalizing them.

    Python's Unicode casefold is authoritative for app writes and reads. The
    PostgreSQL lower() constraint is a secondary shape/duplicate guard and is
    intentionally not treated as equivalent for every Unicode character.
    """
    if type(value) is not list or len(value) > 10:
        raise ValueError("Garment supports at most 10 style tags")
    validated = []
    seen = set()
    for tag in value:
        if (type(tag) is not str or not 1 <= len(tag) <= 40
                or tag != tag.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in tag)):
            raise ValueError("Invalid wardrobe style tag")
        try:
            tag.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Invalid wardrobe style tag") from None
        folded = tag.casefold()
        if folded in seen:
            raise ValueError("Duplicate wardrobe style tag")
        seen.add(folded)
        validated.append(tag)
    return validated


def _validate_wardrobe_garments(value) -> list[dict]:
    """Validate storage writes too, including callers outside the HTTP layer.

    Missing style_tags is accepted only for backward-compatible legacy records
    and is materialized as an empty list before persistence.
    """
    if type(value) is not list or len(value) > 200:
        raise ValueError("Wardrobe supports at most 200 garments")
    fields = {"id", "name", "category", "color", "occasion", "available"}
    ids = set()
    result = []
    for garment in value:
        if (type(garment) is not dict
                or not fields <= set(garment)
                or set(garment) - fields - {"style_tags"}):
            raise ValueError("Invalid wardrobe garment")
        identifier = garment["id"]
        name, category, color = garment["name"], garment["category"], garment["color"]
        occasion, available = garment["occasion"], garment["available"]
        if (type(identifier) is not str or _WARDROBE_ID_PATTERN.fullmatch(identifier) is None
                or identifier in ids
                or type(name) is not str or not 1 <= len(name) <= 80 or name != name.strip()
                or type(color) is not str or not 1 <= len(color) <= 40 or color != color.strip()
                or type(category) is not str or category not in _WARDROBE_CATEGORIES
                or type(occasion) is not str or occasion not in _WARDROBE_OCCASIONS
                or type(available) is not bool):
            raise ValueError("Invalid wardrobe garment")
        for text in (name, color):
            if any(unicodedata.category(char) in {"Cc", "Cs"} for char in text):
                raise ValueError("Invalid wardrobe garment text")
            try:
                text.encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError("Invalid wardrobe garment text") from None
        tags = _validate_wardrobe_style_tags(garment.get("style_tags", []))
        ids.add(identifier)
        result.append({**garment, "style_tags": tags})
    return result


def _normalize_pantry_name(value: str) -> str:
    """Match the meal consumer's Unicode case-folded, whitespace-collapsed key."""
    return " ".join(value.casefold().split())


def _validate_pantry_ingredients(value) -> list[dict]:
    """Validate the explicit pantry facts accepted by the owner-scoped resource."""
    if type(value) is not list or len(value) > 50:
        raise ValueError("Pantry supports at most 50 ingredients")
    validated = []
    ids, names = set(), set()
    for entry in value:
        if type(entry) is not dict or set(entry) != {"id", "name"}:
            raise ValueError("Invalid pantry ingredient")
        identifier, name = entry["id"], entry["name"]
        if (type(identifier) is not str or _PANTRY_ID_PATTERN.fullmatch(identifier) is None
                or type(name) is not str or not 1 <= len(name) <= 100):
            raise ValueError("Invalid pantry ingredient")
        try:
            name.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Invalid pantry ingredient") from None
        if (name != name.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in name)):
            raise ValueError("Invalid pantry ingredient")
        normalized_name = _normalize_pantry_name(name)
        if not normalized_name or identifier in ids or normalized_name in names:
            raise ValueError("Duplicate or empty pantry ingredient")
        ids.add(identifier)
        names.add(normalized_name)
        validated.append({"id": identifier, "name": name})
    return validated


def _recipe_text(value, maximum: int, label: str) -> str:
    if (type(value) is not str or not 1 <= len(value) <= maximum
            or value != value.strip()
            or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)):
        raise ValueError(f"Invalid recipe {label}")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"Invalid recipe {label}") from None
    return value


def _validate_account_recipes(value) -> list[dict]:
    """Validate bounded owner-entered recipe descriptions as unverified facts."""
    if type(value) is not list or len(value) > 100:
        raise ValueError("Recipe catalog supports at most 100 recipes")
    validated = []
    recipe_ids = set()
    ingredients_by_id = {}
    ids_by_name = {}
    for recipe in value:
        if type(recipe) is not dict or set(recipe) != {
                "id", "name", "ingredients", "cuisine", "dietary_tags"}:
            raise ValueError("Invalid account recipe")
        identifier = recipe["id"]
        if (type(identifier) is not str
                or _RECIPE_ID_PATTERN.fullmatch(identifier) is None
                or identifier in recipe_ids):
            raise ValueError("Duplicate or invalid recipe ID")
        name = _recipe_text(recipe["name"], 120, "name")
        cuisine = recipe["cuisine"]
        if cuisine is not None:
            cuisine = _recipe_text(cuisine, 80, "cuisine")
        raw_ingredients = recipe["ingredients"]
        if type(raw_ingredients) is not list or not 1 <= len(raw_ingredients) <= 50:
            raise ValueError("Each recipe requires 1 to 50 ingredients")
        ingredients, current_ids, current_names = [], set(), set()
        for ingredient in raw_ingredients:
            if type(ingredient) is not dict or set(ingredient) != {"id", "name"}:
                raise ValueError("Invalid recipe ingredient")
            ingredient_id = ingredient["id"]
            if (type(ingredient_id) is not str
                    or _RECIPE_ID_PATTERN.fullmatch(ingredient_id) is None):
                raise ValueError("Invalid recipe ingredient ID")
            ingredient_name = _recipe_text(ingredient["name"], 100, "ingredient name")
            normalized = _normalize_pantry_name(ingredient_name)
            if ingredient_id in current_ids or normalized in current_names:
                raise ValueError("Duplicate recipe ingredient")
            if (ingredient_id in ingredients_by_id
                    and ingredients_by_id[ingredient_id] != ingredient_name):
                raise ValueError("Recipe ingredient IDs must have consistent names")
            if normalized in ids_by_name and ids_by_name[normalized] != ingredient_id:
                raise ValueError("Recipe ingredient names must have consistent IDs")
            current_ids.add(ingredient_id)
            current_names.add(normalized)
            ingredients_by_id[ingredient_id] = ingredient_name
            ids_by_name[normalized] = ingredient_id
            ingredients.append({"id": ingredient_id, "name": ingredient_name})
        tags = recipe["dietary_tags"]
        if type(tags) is not list or len(tags) > 50:
            raise ValueError("Recipe supports at most 50 dietary tags")
        checked_tags = [_recipe_text(tag, 100, "dietary tag") for tag in tags]
        normalized_tags = [_normalize_pantry_name(tag) for tag in checked_tags]
        if len(set(normalized_tags)) != len(normalized_tags):
            raise ValueError("Duplicate recipe dietary tag")
        recipe_ids.add(identifier)
        validated.append({"id": identifier, "name": name, "ingredients": ingredients,
                          "cuisine": cuisine, "dietary_tags": checked_tags})
    if len(ingredients_by_id) > 500:
        raise ValueError("Recipe catalog supports at most 500 unique ingredients")
    return validated


def _postgres_driver():
    """Load PostgreSQL support only for operations that actually use the driver."""
    import psycopg
    from psycopg.rows import dict_row
    from psycopg.types.json import Jsonb
    return psycopg, dict_row, Jsonb


class _LazyPsycopg:
    """Import-compatible proxy preserving patch points without eager imports."""
    def connect(self, *args, **kwargs):
        return _postgres_driver()[0].connect(*args, **kwargs)

    @property
    def errors(self):
        return _postgres_driver()[0].errors


psycopg = _LazyPsycopg()


def _jsonb(value):
    return _postgres_driver()[2](value)


def _validate_preference_group(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise ValueError("Invalid preference group")
    validated = {}
    for key in keys:
        values = value[key]
        if not isinstance(values, list) or len(values) > 50:
            raise ValueError("Invalid preference values")
        if any(type(item) is not str or not 1 <= len(item) <= 100
               or not item.strip() or "\x00" in item for item in values):
            raise ValueError("Invalid preference values")
        validated[key] = list(values)
    return validated


def _required(value: str, label: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} is required")


def migrate(dsn: str) -> None:
    """Apply checked-in SQL once, atomically, in the DSN's current schema.

    Existing migration checksums must match. An advisory transaction lock also
    serializes concurrent first-time bootstraps, before a migration table exists.
    """
    directory = Path(__file__).resolve().parent.parent / "migrations"
    migration_paths = sorted(directory.glob("*.sql"))
    if not migration_paths:
        raise ValueError("Migration SQL files are missing")
    with psycopg.connect(dsn) as connection:
        connection.execute("SELECT pg_advisory_xact_lock(672901800101)")
        connection.execute("""CREATE TABLE IF NOT EXISTS lp_schema_migrations (
            version text PRIMARY KEY, checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
        for path in migration_paths:
            script = path.read_text(encoding="utf-8")
            checksum = sha256(script.encode("utf-8")).hexdigest()
            existing = connection.execute(
                "SELECT checksum FROM lp_schema_migrations WHERE version = %s", (path.name,)
            ).fetchone()
            if existing:
                if existing[0] != checksum:
                    raise ValueError(f"Migration checksum mismatch: {path.name}")
                continue
            connection.execute(script)
            connection.execute("INSERT INTO lp_schema_migrations (version, checksum) VALUES (%s, %s)",
                               (path.name, checksum))


def _encode_outfit_snapshot(snapshot: OutfitSnapshot | None) -> dict | None:
    if snapshot is None:
        return None
    return {
        "wardrobe_revision": snapshot.wardrobe_revision,
        "occasion": snapshot.occasion,
        "outfit_id": snapshot.outfit_id,
        "name": snapshot.name,
        "items": [{"slot": piece.slot, "garment_id": piece.garment_id,
                   "name": piece.name, "category": piece.category,
                   "color": piece.color} for piece in snapshot.items],
    }


def _decode_outfit_snapshot(value: dict | None) -> OutfitSnapshot | None:
    if value is None:
        return None
    if (not isinstance(value, dict)
            or set(value) != {"wardrobe_revision", "occasion", "outfit_id", "name", "items"}
            or type(value["wardrobe_revision"]) is not int
            or not 0 <= value["wardrobe_revision"] <= 2**63 - 1
            or value["occasion"] not in ("casual", "work", "workout")
            or not isinstance(value["outfit_id"], str)
            or not isinstance(value["name"], str)
            or not isinstance(value["items"], list)
            or not 1 <= len(value["items"]) <= 5):
        raise ValueError("Invalid persisted outfit snapshot")
    identifier_pattern = r"[A-Za-z0-9-]{1,64}"
    def valid_text(text, maximum):
        return (type(text) is str and 1 <= len(text) <= maximum
                and text == text.strip()
                and all(ord(char) >= 32 and ord(char) != 127 for char in text))
    if (re.fullmatch(identifier_pattern, value["outfit_id"]) is None
            or not valid_text(value["name"], 80)):
        raise ValueError("Invalid persisted outfit snapshot")
    pieces = []
    for piece in value["items"]:
        if (not isinstance(piece, dict)
                or set(piece) != {"slot", "garment_id", "name", "category", "color"}
                or any(type(piece[key]) is not str or not piece[key]
                       for key in ("slot", "garment_id", "name", "category", "color"))):
            raise ValueError("Invalid persisted outfit snapshot")
        categories = {"top": "top", "bottom": "bottom", "onePiece": "one-piece",
                      "shoes": "shoes", "layer": "layer"}
        if (piece["slot"] not in categories
                or piece["category"] != categories[piece["slot"]]
                or re.fullmatch(identifier_pattern, piece["garment_id"]) is None
                or not valid_text(piece["name"], 80)
                or not valid_text(piece["color"], 40)):
            raise ValueError("Invalid persisted outfit snapshot")
        pieces.append(OutfitSnapshotPiece(**piece))
    slots = [piece.slot for piece in pieces]
    garment_ids = [piece.garment_id for piece in pieces]
    if (len(set(slots)) != len(slots) or len(set(garment_ids)) != len(garment_ids)
            or "shoes" not in slots
            or ("onePiece" in slots and ({"top", "bottom"} & set(slots)))
            or ("onePiece" not in slots and not {"top", "bottom"} <= set(slots))):
        raise ValueError("Invalid persisted outfit snapshot")
    return OutfitSnapshot(value["wardrobe_revision"], value["occasion"],
                          value["outfit_id"], value["name"], tuple(pieces))


def _encode_meal_snapshot(snapshot: MealSnapshot | None) -> dict | None:
    if snapshot is None:
        return None
    return {
        "recipe_id": snapshot.recipe_id,
        "recipe_revision": snapshot.recipe_revision,
        "recipe_source_revision": snapshot.recipe_source_revision,
        "name": snapshot.name,
        "ingredients": [{"id": item.id, "name": item.name}
                        for item in snapshot.ingredients],
        "cuisine": snapshot.cuisine,
        "dietary_tags": list(snapshot.dietary_tags),
    }


def _decode_meal_snapshot(value: dict | None) -> MealSnapshot | None:
    """Strictly decode a snapshot of explicitly entered, unverified recipe facts."""
    if value is None:
        return None
    expected = {"recipe_id", "recipe_revision", "recipe_source_revision", "name",
                "ingredients", "cuisine", "dietary_tags"}
    if (type(value) is not dict or set(value) != expected
            or type(value["recipe_id"]) is not str
            or _RECIPE_ID_PATTERN.fullmatch(value["recipe_id"]) is None
            or type(value["recipe_revision"]) is not int
            or not 0 <= value["recipe_revision"] <= 2**63 - 1
            or type(value["recipe_source_revision"]) is not int
            or not 0 <= value["recipe_source_revision"] <= 2**63 - 1
            or type(value["name"]) is not str
            or not 1 <= len(value["name"]) <= 120
            or value["name"] != value["name"].strip()
            or type(value["ingredients"]) is not list
            or not 1 <= len(value["ingredients"]) <= 50
            or (value["cuisine"] is not None and type(value["cuisine"]) is not str)
            or type(value["dietary_tags"]) is not list
            or len(value["dietary_tags"]) > 50):
        raise ValueError("Invalid persisted meal snapshot")

    def valid_text(text, maximum):
        if (type(text) is not str or not 1 <= len(text) <= maximum
                or text != text.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in text)):
            return False
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:
            return False
        return True

    if (not valid_text(value["name"], 120)
            or (value["cuisine"] is not None and not valid_text(value["cuisine"], 80))):
        raise ValueError("Invalid persisted meal snapshot")
    ingredients = []
    ids, names = set(), set()
    for item in value["ingredients"]:
        if (type(item) is not dict or set(item) != {"id", "name"}
                or type(item["id"]) is not str
                or _RECIPE_ID_PATTERN.fullmatch(item["id"]) is None
                or not valid_text(item["name"], 100)):
            raise ValueError("Invalid persisted meal snapshot")
        normalized = _normalize_pantry_name(item["name"])
        if item["id"] in ids or normalized in names:
            raise ValueError("Invalid persisted meal snapshot")
        ids.add(item["id"])
        names.add(normalized)
        ingredients.append(MealSnapshotIngredient(item["id"], item["name"]))
    if any(not valid_text(tag, 100) for tag in value["dietary_tags"]):
        raise ValueError("Invalid persisted meal snapshot")
    normalized_tags = [_normalize_pantry_name(tag) for tag in value["dietary_tags"]]
    if len(set(normalized_tags)) != len(normalized_tags):
        raise ValueError("Invalid persisted meal snapshot")
    return MealSnapshot(value["recipe_id"], value["recipe_revision"],
                        value["recipe_source_revision"], value["name"],
                        tuple(ingredients), value["cuisine"],
                        tuple(value["dietary_tags"]))


def _encode_item(item: PlanItem) -> dict:
    return {"id": item.id, "user_id": item.user_id, "title": item.title, "kind": item.kind,
            "start": utc(item.start).isoformat(), "end": utc(item.end).isoformat(),
            "linked_to": item.linked_to, "fixed": item.fixed,
            "outfit_snapshot": _encode_outfit_snapshot(item.outfit_snapshot),
            "meal_snapshot": _encode_meal_snapshot(item.meal_snapshot)}


def _encode_changes(changes: tuple[Change, ...]) -> list[dict]:
    return [{"before": _encode_item(change.before) if change.before is not None else None,
             "after": _encode_item(change.after) if change.after is not None else None}
            for change in changes]


def _decode_item(value: dict) -> PlanItem:
    return PlanItem(**{**value, "start": datetime.fromisoformat(value["start"]),
                       "end": datetime.fromisoformat(value["end"]),
                       "outfit_snapshot": _decode_outfit_snapshot(
                           value.get("outfit_snapshot")),
                       "meal_snapshot": _decode_meal_snapshot(value.get("meal_snapshot"))})


def _decode_changes(value, *, owner: str | None = None,
                    proposal_type: str | None = None) -> tuple[Change, ...]:
    try:
        if type(value) is not list or not 1 <= len(value) <= 500:
            raise ValueError("Invalid persisted changes")
        if proposal_type is not None and proposal_type not in (
                "move", "outfit_attachment", "meal_attachment", "item_add", "undo"):
            raise ValueError("Invalid persisted proposal type")
        decoded = []
        for entry in value:
            if type(entry) is not dict or set(entry) != {"before", "after"}:
                raise ValueError("Invalid persisted changes")
            before = None if entry["before"] is None else _decode_item(entry["before"])
            after = None if entry["after"] is None else _decode_item(entry["after"])
            if before is None and after is None:
                raise ValueError("Invalid persisted changes")
            if before is None and proposal_type != "item_add":
                raise ValueError("Only item-add proposals may create an item")
            if after is None and proposal_type != "undo":
                raise ValueError("Only item-add undo may remove an item")
            if proposal_type == "item_add" and (len(value) != 1 or before is not None
                                                   or after is None or after.linked_to is not None):
                raise ValueError("Invalid persisted item-add proposal")
            if proposal_type == "undo" and after is None and (
                    len(value) != 1 or before is None or before.linked_to is not None):
                raise ValueError("Invalid persisted item-add undo")
            if before is None and (
                    _PLAN_ITEM_ID_PATTERN.fullmatch(after.id) is None
                    or not 1 <= len(after.title) <= 200 or "\x00" in after.title
                    or not 1 <= len(after.kind) <= 32 or "\x00" in after.kind
                    or after.fixed not in (True, False)
                    or after.outfit_snapshot is not None or after.meal_snapshot is not None):
                raise ValueError("Invalid persisted created item")
            if after is None and before is not None and before.linked_to is not None:
                raise ValueError("Only an unlinked root item may be removed")
            decoded.append(Change(before, after))
        changes = tuple(decoded)
        item_ids = set()
        for change in changes:
            identifier = change.before.id if change.before is not None else change.after.id
            items = tuple(item for item in (change.before, change.after) if item is not None)
            if (identifier in item_ids
                    or any(type(field) is not str or not field
                           for item in items
                           for field in (item.id, item.user_id, item.title, item.kind))
                    or any(item.linked_to is not None and type(item.linked_to) is not str
                           for item in items)
                    or any(type(item.fixed) is not bool for item in items)
                    or (owner is not None and any(item.user_id != owner for item in items))
                    or (change.before is not None and change.after is not None
                        and change.before.id != change.after.id)):
                raise ValueError("Invalid persisted changes")
            item_ids.add(identifier)
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Invalid persisted changes") from error
    return changes


def _decode_proposal(row: dict) -> Proposal:
    try:
        changes = _decode_changes(row["changes"], owner=row["user_id"],
                                  proposal_type=row.get("proposal_type", "move"))
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Invalid persisted proposal") from error
    return Proposal(row["proposal_id"], row["user_id"], row["base_revision"], changes,
                    row["explanation"])


class PostgresPlanner:
    """Owner-scoped storage, not an authentication or external-sync service."""

    def __init__(self, dsn: str):
        self._dsn = dsn

    def _connect(self):
        _, dict_row, _ = _postgres_driver()
        return psycopg.connect(self._dsn, row_factory=dict_row)

    @staticmethod
    def _scope(user_id: str, plan_id: str) -> tuple[str, str]:
        _required(user_id, "User ID")
        _required(plan_id, "Plan ID")
        return user_id, plan_id

    @staticmethod
    def _lock(connection, scope: tuple[str, str]) -> int:
        row = connection.execute(
            "SELECT revision FROM lp_plans WHERE user_id = %s AND plan_id = %s FOR UPDATE", scope
        ).fetchone()
        if row is None:
            raise KeyError("Plan not found")
        return row["revision"]

    @staticmethod
    def _items(connection, scope: tuple[str, str]) -> tuple[PlanItem, ...]:
        rows = connection.execute("""SELECT item_id AS id, user_id, title, kind,
            start_at AS start, end_at AS end, linked_to, fixed, outfit_snapshot,
            meal_snapshot FROM lp_items
            WHERE user_id = %s AND plan_id = %s ORDER BY start_at, item_id""", scope).fetchall()
        return tuple(PlanItem(**{**row, "outfit_snapshot":
                                 _decode_outfit_snapshot(row["outfit_snapshot"]),
                                 "meal_snapshot": _decode_meal_snapshot(row["meal_snapshot"])})
                     for row in rows)

    @staticmethod
    def _wardrobe_snapshot(connection, user_id: str, revision: int) -> WardrobeSnapshot:
        garment_rows = connection.execute("""SELECT garment_id AS id, name, category,
            color, occasion, available, style_tags FROM lp_wardrobe_garments
            WHERE user_id = %s ORDER BY ordinal""", (user_id,)).fetchall()
        # Validate persisted JSON as well: migration constraints guard ordinary
        # writes, while the application boundary must fail closed on corruption.
        garment_rows = tuple({**row, "style_tags": _validate_wardrobe_style_tags(
            row.get("style_tags", []))} for row in garment_rows)
        outfits = connection.execute("""SELECT outfit_id AS id, name
            FROM lp_wardrobe_outfits WHERE user_id = %s ORDER BY ordinal""",
            (user_id,)).fetchall()
        slots = connection.execute("""SELECT outfit_id, slot, garment_id
            FROM lp_wardrobe_outfit_slots WHERE user_id = %s
            ORDER BY outfit_id, slot""", (user_id,)).fetchall()
        by_outfit = {outfit["id"]: {**outfit, "items": {}} for outfit in outfits}
        for slot in slots:
            by_outfit[slot["outfit_id"]]["items"][slot["slot"]] = slot["garment_id"]
        return WardrobeSnapshot(revision, tuple(garment_rows), tuple(by_outfit.values()))

    def read_wardrobe(self, user_id: str) -> WardrobeSnapshot:
        """Return an owner-only wardrobe snapshot, with an empty revision-zero default."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            root = connection.execute(
                "SELECT revision FROM lp_wardrobes WHERE user_id = %s", (user_id,)
            ).fetchone()
            if root is None:
                return WardrobeSnapshot(0, (), ())
            return self._wardrobe_snapshot(connection, user_id, root["revision"])

    @staticmethod
    def _preferences_snapshot(connection, user_id: str) -> PreferencesSnapshot:
        row = connection.execute("""SELECT revision, meal, wardrobe
            FROM lp_account_preferences WHERE user_id = %s""", (user_id,)).fetchone()
        if row is None:
            return PreferencesSnapshot(0, _validate_preference_group(
                _EMPTY_MEAL_PREFERENCES, _EMPTY_MEAL_PREFERENCES.keys()),
                _validate_preference_group(_EMPTY_WARDROBE_PREFERENCES,
                                           _EMPTY_WARDROBE_PREFERENCES.keys()))
        return PreferencesSnapshot(
            row["revision"],
            _validate_preference_group(row["meal"], _EMPTY_MEAL_PREFERENCES.keys()),
            _validate_preference_group(row["wardrobe"], _EMPTY_WARDROBE_PREFERENCES.keys()))

    def read_outfit_context(self, user_id: str) -> tuple[WardrobeSnapshot, PreferencesSnapshot]:
        """Read one owner's wardrobe and preferences from the same DB snapshot."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            root = connection.execute(
                "SELECT revision FROM lp_wardrobes WHERE user_id = %s", (user_id,)
            ).fetchone()
            wardrobe = (WardrobeSnapshot(0, (), ()) if root is None else
                        self._wardrobe_snapshot(connection, user_id, root["revision"]))
            preferences = self._preferences_snapshot(connection, user_id)
            return wardrobe, preferences

    def put_wardrobe(self, user_id: str, expected_revision: int,
                     garments: list[dict], outfits: list[dict]) -> WardrobeSnapshot:
        """Replace one owner's wardrobe atomically after an exact revision match."""
        _required(user_id, "User ID")
        if type(expected_revision) is not int or not 0 <= expected_revision <= 2**63 - 2:
            raise ValueError("Invalid wardrobe revision")
        if not isinstance(garments, list) or len(garments) > 200:
            raise ValueError("Wardrobe supports at most 200 garments")
        if not isinstance(outfits, list) or len(outfits) > 100:
            raise ValueError("Wardrobe supports at most 100 outfits")
        garments = _validate_wardrobe_garments(garments)
        category_for_slot = {"top": "top", "bottom": "bottom", "onePiece": "one-piece",
                             "shoes": "shoes", "layer": "layer"}
        with self._connect() as connection:
            # Create-and-lock is serialized by the owner PK, including the first write.
            connection.execute("""INSERT INTO lp_wardrobes (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            root = connection.execute("""SELECT revision FROM lp_wardrobes
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            revision = root["revision"]
            if revision != expected_revision:
                raise StaleWardrobeError("Stale wardrobe; reload before saving")

            # Delete dependents in FK order. Any failure below rolls back both this
            # replacement and the revision increment with the connection context.
            connection.execute("DELETE FROM lp_wardrobe_outfits WHERE user_id = %s", (user_id,))
            connection.execute("DELETE FROM lp_wardrobe_garments WHERE user_id = %s", (user_id,))
            for ordinal, garment in enumerate(garments):
                connection.execute("""INSERT INTO lp_wardrobe_garments
                    (user_id, garment_id, ordinal, name, category, color, occasion, available, style_tags)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (user_id, garment["id"], ordinal, garment["name"], garment["category"],
                     garment["color"], garment["occasion"], garment["available"],
                     _jsonb(garment["style_tags"])))
            for ordinal, outfit in enumerate(outfits):
                connection.execute("""INSERT INTO lp_wardrobe_outfits
                    (user_id, outfit_id, ordinal, name) VALUES (%s, %s, %s, %s)""",
                    (user_id, outfit["id"], ordinal, outfit["name"]))
                for slot, garment_id in outfit["items"].items():
                    category = category_for_slot[slot]
                    connection.execute("""INSERT INTO lp_wardrobe_outfit_slots
                        (user_id, outfit_id, slot, garment_id, category, available)
                        VALUES (%s, %s, %s, %s, %s, true)""",
                        (user_id, outfit["id"], slot, garment_id, category))
            updated_revision = revision + 1
            connection.execute("UPDATE lp_wardrobes SET revision = %s WHERE user_id = %s",
                               (updated_revision, user_id))
        return WardrobeSnapshot(updated_revision, tuple(garments), tuple(outfits))

    def read_preferences(self, user_id: str) -> PreferencesSnapshot:
        """Read only one owner's explicitly saved preferences; absent rows are empty."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return self._preferences_snapshot(connection, user_id)

    def put_preferences(self, user_id: str, expected_revision: int,
                        meal: dict, wardrobe: dict) -> PreferencesSnapshot:
        """Replace explicit preference groups using a serialized revision check."""
        _required(user_id, "User ID")
        if type(expected_revision) is not int or not 0 <= expected_revision <= 2**63 - 2:
            raise ValueError("Invalid preference revision")
        meal = _validate_preference_group(meal, _EMPTY_MEAL_PREFERENCES.keys())
        wardrobe = _validate_preference_group(wardrobe, _EMPTY_WARDROBE_PREFERENCES.keys())
        with self._connect() as connection:
            # Insert-and-lock serializes the first writer as well as later CAS updates.
            connection.execute("""INSERT INTO lp_account_preferences (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            row = connection.execute("""SELECT revision FROM lp_account_preferences
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            revision = row["revision"]
            if revision != expected_revision:
                raise StalePreferencesError("Stale preferences; reload before saving")
            updated_revision = revision + 1
            connection.execute("""UPDATE lp_account_preferences
                SET revision = %s, meal = %s, wardrobe = %s WHERE user_id = %s""",
                (updated_revision, _jsonb(meal), _jsonb(wardrobe), user_id))
        return PreferencesSnapshot(updated_revision, meal, wardrobe)

    @staticmethod
    def _pantry_snapshot(connection, user_id: str) -> PantrySnapshot:
        row = connection.execute(
            "SELECT revision, ingredients FROM lp_account_pantry WHERE user_id = %s",
            (user_id,)).fetchone()
        if row is None:
            return PantrySnapshot(0, ())
        ingredients = _validate_pantry_ingredients(row["ingredients"])
        return PantrySnapshot(row["revision"], tuple(ingredients))

    @staticmethod
    def _recipe_catalog_snapshot(connection, user_id: str) -> RecipeCatalogSnapshot:
        row = connection.execute(
            "SELECT revision, recipes FROM lp_account_recipes WHERE user_id = %s",
            (user_id,)).fetchone()
        if row is None:
            return RecipeCatalogSnapshot(0, ())
        recipes = _validate_account_recipes(row["recipes"])
        return RecipeCatalogSnapshot(row["revision"], tuple(recipes))

    def read_recipes(self, user_id: str) -> RecipeCatalogSnapshot:
        """Read only one authenticated owner's explicitly entered recipe facts."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return self._recipe_catalog_snapshot(connection, user_id)

    def put_recipes(self, user_id: str, expected_revision: int,
                    recipes: list[dict]) -> RecipeCatalogSnapshot:
        """Replace one owner's unverified recipe notes using serialized CAS."""
        _required(user_id, "User ID")
        if type(expected_revision) is not int or not 0 <= expected_revision <= 2**63 - 2:
            raise ValueError("Invalid recipe revision")
        recipes = _validate_account_recipes(recipes)
        with self._connect() as connection:
            connection.execute("""INSERT INTO lp_account_recipes (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            row = connection.execute("""SELECT revision FROM lp_account_recipes
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            revision = row["revision"]
            if revision != expected_revision:
                raise StaleRecipesError("Stale recipes; reload before saving")
            updated_revision = revision + 1
            connection.execute("""UPDATE lp_account_recipes
                SET revision = %s, recipes = %s WHERE user_id = %s""",
                (updated_revision, _jsonb(recipes), user_id))
        return RecipeCatalogSnapshot(updated_revision, tuple(recipes))

    def read_routines(self, user_id: str) -> WeeklyRoutineSnapshot:
        """Read only one authenticated owner's persisted weekly rules."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            row = connection.execute("""SELECT revision, routines
                FROM lp_account_weekly_routines WHERE user_id = %s""", (user_id,)).fetchone()
            if row is None:
                return WeeklyRoutineSnapshot(0, ())
            routines = _validate_weekly_routines(row["routines"])
            return WeeklyRoutineSnapshot(row["revision"], tuple(routines))

    def put_routines(self, user_id: str, expected_revision: int,
                     routines: list[dict]) -> WeeklyRoutineSnapshot:
        """Atomically replace one owner's weekly rules after a revision check."""
        _required(user_id, "User ID")
        if type(expected_revision) is not int or not 0 <= expected_revision <= 2**63 - 2:
            raise ValueError("Invalid routine revision")
        routines = _validate_weekly_routines(routines)
        with self._connect() as connection:
            connection.execute("""INSERT INTO lp_account_weekly_routines (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            row = connection.execute("""SELECT revision FROM lp_account_weekly_routines
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            revision = row["revision"]
            if revision != expected_revision:
                raise StaleRoutinesError("Stale routines; reload before saving")
            updated_revision = revision + 1
            connection.execute("""UPDATE lp_account_weekly_routines
                SET revision = %s, routines = %s WHERE user_id = %s""",
                (updated_revision, _jsonb(routines), user_id))
        return WeeklyRoutineSnapshot(updated_revision, tuple(routines))

    def read_meal_candidate_context(self, user_id: str) -> MealCandidateContext:
        """Read pantry, saved preferences, and recipes in one owner-scoped snapshot."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return MealCandidateContext(
                self._pantry_snapshot(connection, user_id),
                self._preferences_snapshot(connection, user_id),
                self._recipe_catalog_snapshot(connection, user_id),
            )

    def read_pantry(self, user_id: str) -> PantrySnapshot:
        """Read only the authenticated owner's explicit pantry snapshot."""
        _required(user_id, "User ID")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return self._pantry_snapshot(connection, user_id)

    def put_pantry(self, user_id: str, expected_revision: int,
                   ingredients: list[dict]) -> PantrySnapshot:
        """Atomically replace one owner's pantry after an exact revision match."""
        _required(user_id, "User ID")
        if type(expected_revision) is not int or not 0 <= expected_revision <= 2**63 - 2:
            raise ValueError("Invalid pantry revision")
        ingredients = _validate_pantry_ingredients(ingredients)
        with self._connect() as connection:
            # Insert-and-lock serializes the first writer as well as later CAS updates.
            connection.execute("""INSERT INTO lp_account_pantry (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            row = connection.execute("""SELECT revision FROM lp_account_pantry
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            revision = row["revision"]
            if revision != expected_revision:
                raise StalePantryError("Stale pantry; reload before saving")
            updated_revision = revision + 1
            connection.execute("""UPDATE lp_account_pantry
                SET revision = %s, ingredients = %s WHERE user_id = %s""",
                (updated_revision, _jsonb(ingredients), user_id))
        return PantrySnapshot(updated_revision, tuple(ingredients))

    def create_plan(self, user_id: str, plan_id: str, items: list[PlanItem]) -> None:
        scope = self._scope(user_id, plan_id)
        if any(item.user_id != user_id for item in items):
            raise ValueError("Plan ownership mismatch")
        planner = Planner(user_id, list(items))
        unique_violation = psycopg.errors.UniqueViolation
        try:
            with self._connect() as connection:
                connection.execute("INSERT INTO lp_plans (user_id, plan_id) VALUES (%s, %s)", scope)
                for item in planner.read_items(user_id):
                    connection.execute("""INSERT INTO lp_items
                        (user_id, plan_id, item_id, title, kind, start_at, end_at, linked_to, fixed)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                        (*scope, item.id, item.title, item.kind, utc(item.start), utc(item.end),
                         item.linked_to, item.fixed))
        except unique_violation as error:
            raise ValueError("Plan already exists") from error

    def list_plans(self, user_id: str, *, limit: int = 20, after: str | None = None) -> PlanPage:
        """Discover owned metadata using the database's plan-ID ordering.

        This is not a multi-request snapshot: concurrent inserts before the
        cursor require restarting discovery. A cursor need not name an existing
        or owned plan; it is only an exclusive ordering boundary.
        """
        _required(user_id, "User ID")
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("Limit must be an integer from 1 to 100")
        if after is not None and (not isinstance(after, str)
                                  or re.fullmatch(r"[A-Za-z0-9_-]{1,128}", after) is None):
            raise ValueError("Invalid plan cursor")
        with self._connect() as connection:
            if after is None:
                rows = connection.execute("""SELECT plan_id, revision FROM lp_plans
                    WHERE user_id = %s ORDER BY plan_id LIMIT %s""",
                    (user_id, limit + 1)).fetchall()
            else:
                rows = connection.execute("""SELECT plan_id, revision FROM lp_plans
                    WHERE user_id = %s AND plan_id > %s ORDER BY plan_id LIMIT %s""",
                    (user_id, after, limit + 1)).fetchall()
        plans = tuple(PlanSummary(row["plan_id"], row["revision"]) for row in rows[:limit])
        return PlanPage(plans, plans[-1].plan_id if len(rows) > limit else None)

    def admit_ai_request(self, user_id: str, daily_limit: int,
                         short_window_limit: int, short_window_seconds: int) -> bool:
        """Atomically consume one owner-scoped daily and short-window allowance.

        Attempts are counted before plan reads/provider I/O and remain counted if
        a later provider call fails, since a failed external attempt may still cost.
        Both limits constrain request volume; neither is a dollar budget. A single
        PostgreSQL upsert serializes admissions for an account across processes.
        """
        _required(user_id, "User ID")
        if type(daily_limit) is not int or not 0 <= daily_limit <= 10000:
            raise ValueError("AI request limit must be an integer from 0 to 10000")
        if type(short_window_limit) is not int or not 0 <= short_window_limit <= 10000:
            raise ValueError("AI short-window request limit must be an integer from 0 to 10000")
        if type(short_window_seconds) is not int or not 1 <= short_window_seconds <= 86400:
            raise ValueError("AI short-window duration must be an integer from 1 to 86400 seconds")
        if daily_limit == 0 or short_window_limit == 0:
            return False
        with self._connect() as connection:
            row = connection.execute("""INSERT INTO lp_ai_daily_usage
                (user_id, usage_date, request_count, short_window_started_at,
                 short_window_request_count)
                VALUES (%s, timezone('UTC', statement_timestamp())::date, 1,
                        statement_timestamp(), 1)
                ON CONFLICT (user_id, usage_date) DO UPDATE
                SET request_count = lp_ai_daily_usage.request_count + 1
                  , short_window_started_at = CASE
                        WHEN lp_ai_daily_usage.short_window_started_at
                             <= EXCLUDED.short_window_started_at - make_interval(secs => %s)
                        THEN EXCLUDED.short_window_started_at
                        ELSE lp_ai_daily_usage.short_window_started_at
                    END
                  , short_window_request_count = CASE
                        WHEN lp_ai_daily_usage.short_window_started_at
                             <= EXCLUDED.short_window_started_at - make_interval(secs => %s)
                        THEN 1
                        ELSE lp_ai_daily_usage.short_window_request_count + 1
                    END
                WHERE lp_ai_daily_usage.request_count < %s
                  AND (
                    lp_ai_daily_usage.short_window_started_at
                        <= EXCLUDED.short_window_started_at - make_interval(secs => %s)
                    OR lp_ai_daily_usage.short_window_request_count < %s
                  )
                RETURNING request_count""",
                (user_id, short_window_seconds, short_window_seconds,
                 daily_limit, short_window_seconds, short_window_limit)).fetchone()
        return row is not None

    @staticmethod
    def _validate_ai_usage_cleanup(cutoff: date, max_rows: int) -> None:
        # datetime subclasses date, so use exact type checks at this API boundary.
        if type(cutoff) is not date:
            raise ValueError("AI usage cleanup cutoff must be a date")
        if type(max_rows) is not int or not 1 <= max_rows <= 1000:
            raise ValueError("AI usage cleanup batch size must be an integer from 1 to 1000")

    def preview_ai_usage_cleanup(self, cutoff: date, max_rows: int) -> int:
        """Count one bounded cleanup batch without locking or modifying usage rows.

        Cleanup is allowed only for UTC dates strictly before ``cutoff``, and
        ``cutoff`` itself may not be newer than UTC yesterday according to the
        database statement clock. Rows with recent or future short-window state
        remain protected regardless of their usage date.
        """
        self._validate_ai_usage_cleanup(cutoff, max_rows)
        with self._connect() as connection:
            row = connection.execute("""WITH cleanup_clock AS MATERIALIZED (
                    SELECT timezone('UTC', statement_timestamp())::date - 1 AS latest_cutoff,
                           statement_timestamp() - interval '24 hours' AS short_window_floor
                ), candidates AS (
                    SELECT usage.user_id, usage.usage_date
                    FROM lp_ai_daily_usage AS usage CROSS JOIN cleanup_clock AS clock
                    WHERE %s <= clock.latest_cutoff
                      AND usage.usage_date < %s
                      AND usage.short_window_started_at <= clock.short_window_floor
                    ORDER BY usage.usage_date, usage.user_id
                    LIMIT %s
                )
                SELECT (%s <= clock.latest_cutoff) AS cutoff_valid,
                       (SELECT count(*) FROM candidates) AS row_count
                FROM cleanup_clock AS clock""",
                (cutoff, cutoff, max_rows, cutoff)).fetchone()
            if not row["cutoff_valid"]:
                raise ValueError("AI usage cleanup cutoff must be no newer than UTC yesterday")
            return row["row_count"]

    def execute_ai_usage_cleanup(self, cutoff: date, max_rows: int) -> int:
        """Delete at most one indexed, owner-agnostic batch in one transaction.

        ``SKIP LOCKED`` lets concurrent admissions or cleanup workers proceed
        without waiting on rows held by another transaction. The result contains
        only the aggregate deletion count; account IDs are never returned.
        """
        self._validate_ai_usage_cleanup(cutoff, max_rows)
        with self._connect() as connection:
            row = connection.execute("""WITH cleanup_clock AS MATERIALIZED (
                    SELECT timezone('UTC', statement_timestamp())::date - 1 AS latest_cutoff,
                           statement_timestamp() - interval '24 hours' AS short_window_floor
                ), candidates AS MATERIALIZED (
                    SELECT usage.user_id, usage.usage_date
                    FROM lp_ai_daily_usage AS usage CROSS JOIN cleanup_clock AS clock
                    WHERE %s <= clock.latest_cutoff
                      AND usage.usage_date < %s
                      AND usage.short_window_started_at <= clock.short_window_floor
                    ORDER BY usage.usage_date, usage.user_id
                    LIMIT %s
                    FOR UPDATE OF usage SKIP LOCKED
                ), deleted AS (
                    DELETE FROM lp_ai_daily_usage AS usage
                    USING candidates
                    WHERE usage.user_id = candidates.user_id
                      AND usage.usage_date = candidates.usage_date
                    RETURNING 1
                )
                SELECT (%s <= clock.latest_cutoff) AS cutoff_valid,
                       (SELECT count(*) FROM deleted) AS row_count
                FROM cleanup_clock AS clock""",
                (cutoff, cutoff, max_rows, cutoff)).fetchone()
            if not row["cutoff_valid"]:
                raise ValueError("AI usage cleanup cutoff must be no newer than UTC yesterday")
            return row["row_count"]

    def read_plan(self, user_id: str, plan_id: str) -> PlanSnapshot:
        scope = self._scope(user_id, plan_id)
        with self._connect() as connection:
            revision = self._lock(connection, scope)
            return PlanSnapshot(revision, self._items(connection, scope))

    def read_history(self, user_id: str, plan_id: str, *, limit: int = 10,
                     before: int | None = None) -> PlanHistoryPage:
        """Read compact metadata for a bounded page of one owner's history, without writes."""
        scope = self._scope(user_id, plan_id)
        if type(limit) is not int or not 1 <= limit <= 20:
            raise ValueError("History limit must be an integer from 1 to 20")
        if before is not None and (type(before) is not int or not 1 <= before <= 2**63 - 1):
            raise ValueError("History cursor must be a positive revision")
        with self._connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            plan = connection.execute("""SELECT revision FROM lp_plans
                WHERE user_id = %s AND plan_id = %s""", scope).fetchone()
            if plan is None:
                raise KeyError("Plan not found")
            rows = connection.execute("""SELECT c.proposal_id, c.applied_revision,
                    c.created_at, c.changes, p.proposal_type,
                    EXISTS (SELECT 1 FROM lp_undo_links AS undo
                            WHERE undo.user_id = c.user_id AND undo.plan_id = c.plan_id
                              AND undo.source_proposal_id = c.proposal_id) AS was_undone
                FROM lp_changes AS c
                JOIN lp_proposals AS p
                  ON p.user_id = c.user_id AND p.plan_id = c.plan_id
                 AND p.proposal_id = c.proposal_id
                WHERE c.user_id = %s AND c.plan_id = %s
                  AND (%s::bigint IS NULL OR c.applied_revision < %s::bigint)
                ORDER BY c.applied_revision DESC
                LIMIT %s""", (*scope, before, before, limit + 1)).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            entries = []
            for row in rows:
                # Validate persisted history before exposing even metadata; do not
                # return potentially large before/after snapshots from this route.
                changes = _decode_changes(row["changes"], owner=user_id,
                                          proposal_type=row["proposal_type"])
                entries.append(PlanHistoryEntry(
                    proposal_id=row["proposal_id"],
                    applied_revision=row["applied_revision"],
                    created_at=row["created_at"],
                    proposal_type=row["proposal_type"],
                    change_count=len(changes),
                    undoable=(row["applied_revision"] == plan["revision"]
                              and row["proposal_type"] != "undo" and not row["was_undone"]),
                ))
            entries = tuple(entries)
            next_before = entries[-1].applied_revision if has_more and entries else None
            return PlanHistoryPage(plan["revision"], entries, next_before)

    def attach_outfit(self, user_id: str, plan_id: str, item_id: str, outfit_id: str,
                      occasion: str, *, expected_plan_revision: int,
                      expected_wardrobe_revision: int, idempotency_key: str,
                      confirmed: bool = False) -> OutfitAttachmentResult:
        """Attach a current owner-wardrobe snapshot as a confirmed plan change.

        The transaction always locks the plan before the wardrobe. It validates
        both caller revisions while holding those locks, then stores the
        immutable before/after image, receipt, and outbox event atomically.
        """
        scope = self._scope(user_id, plan_id)
        if confirmed is not True:
            raise ValueError("Confirmation is required")
        if (type(expected_plan_revision) is not int
                or not 0 <= expected_plan_revision <= 2**63 - 2):
            raise ValueError("Invalid expected plan revision")
        if (type(expected_wardrobe_revision) is not int
                or not 0 <= expected_wardrobe_revision <= 2**63 - 2):
            raise ValueError("Invalid expected wardrobe revision")
        if type(occasion) is not str or occasion not in ("casual", "work", "workout"):
            raise ValueError("Unsupported outfit occasion")
        _required(item_id, "Item ID")
        _required(outfit_id, "Outfit ID")
        if (not isinstance(idempotency_key, str)
                or re.fullmatch(r"[\x21-\x7e]{1,128}", idempotency_key) is None):
            raise ValueError("Invalid idempotency key")

        request_payload = {
            "operation": "outfit_attachment",
            "item_id": item_id,
            "outfit_id": outfit_id,
            "occasion": occasion,
            "expected_plan_revision": expected_plan_revision,
            "expected_wardrobe_revision": expected_wardrobe_revision,
        }
        with self._connect() as connection:
            # Global lock order for any operation needing both roots is plan,
            # then wardrobe. Wardrobe replacement only locks its wardrobe root.
            plan_revision = self._lock(connection, scope)
            prior = connection.execute("""SELECT r.proposal_id, r.applied_revision,
                o.event_type, o.payload FROM lp_receipts r
                JOIN lp_outbox o USING (user_id, plan_id, proposal_id)
                WHERE r.user_id = %s AND r.plan_id = %s AND r.idempotency_key = %s""",
                (*scope, idempotency_key)).fetchone()
            if prior is not None:
                payload = prior["payload"]
                if (prior["event_type"] != "plan.outfit_attached"
                        or not isinstance(payload, dict)
                        or any(payload.get(key) != value
                               for key, value in request_payload.items())):
                    raise ValueError("Idempotency key is already bound to another operation")
                snapshot = _decode_outfit_snapshot(payload.get("snapshot"))
                if snapshot is None:
                    raise ValueError("Invalid persisted outfit attachment")
                return OutfitAttachmentResult(prior["applied_revision"], snapshot)

            if plan_revision != expected_plan_revision:
                raise StaleProposalError("Stale plan; reload before attaching an outfit")

            # Create-and-lock serializes the empty-wardrobe case with a concurrent
            # first PUT. Any validation failure rolls this insert back.
            connection.execute("""INSERT INTO lp_wardrobes (user_id, revision)
                VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
            wardrobe_root = connection.execute("""SELECT revision FROM lp_wardrobes
                WHERE user_id = %s FOR UPDATE""", (user_id,)).fetchone()
            wardrobe_revision = wardrobe_root["revision"]
            if wardrobe_revision != expected_wardrobe_revision:
                raise StaleWardrobeError("Stale wardrobe; reload before attaching an outfit")
            wardrobe = self._wardrobe_snapshot(connection, user_id, wardrobe_revision)
            try:
                snapshot = build_outfit_snapshot(
                    wardrobe, outfit_id, occasion, expected_wardrobe_revision)
            except InvalidRecommendation as error:
                raise ValueError(str(error)) from None

            current_items = self._items(connection, scope)
            before = next((item for item in current_items if item.id == item_id), None)
            if before is None:
                raise KeyError("Plan item not found")
            after = replace(before, outfit_snapshot=snapshot)
            proposal_id = str(uuid4())
            base_revision = plan_revision
            changes = (Change(before, after),)
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, %s, %s, %s, 'outfit_attachment')""",
                (*scope, proposal_id, base_revision, _jsonb(_encode_changes(changes)),
                 "Attach the selected outfit from the current account wardrobe."))
            connection.execute("""UPDATE lp_items SET outfit_snapshot = %s
                WHERE user_id = %s AND plan_id = %s AND item_id = %s""",
                (_jsonb(_encode_outfit_snapshot(snapshot)), *scope, item_id))
            applied_revision = plan_revision + 1
            connection.execute("UPDATE lp_plans SET revision = %s WHERE user_id = %s AND plan_id = %s",
                               (applied_revision, *scope))
            connection.execute("""INSERT INTO lp_changes
                (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, applied_revision, _jsonb(_encode_changes(changes)),
                 idempotency_key))
            self._record_receipt(connection, scope, idempotency_key, proposal_id,
                                 applied_revision)
            outbox_payload = {**request_payload,
                              "proposal_id": proposal_id,
                              "applied_revision": applied_revision,
                              "snapshot": _encode_outfit_snapshot(snapshot)}
            connection.execute("""INSERT INTO lp_outbox
                (user_id, plan_id, proposal_id, event_id, event_type, payload)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, str(uuid4()), "plan.outfit_attached",
                 _jsonb(outbox_payload)))
            return OutfitAttachmentResult(applied_revision, snapshot)

    @staticmethod
    def _lock_meal_candidate_context(connection, user_id: str) -> MealCandidateContext:
        """Lock all owner meal-input roots in a stable order before reading facts."""
        connection.execute("""INSERT INTO lp_account_pantry (user_id, revision)
            VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
        connection.execute("""INSERT INTO lp_account_preferences (user_id, revision)
            VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
        connection.execute("""INSERT INTO lp_account_recipes (user_id, revision)
            VALUES (%s, 0) ON CONFLICT (user_id) DO NOTHING""", (user_id,))
        # Writers update one root at a time. Keeping this order makes the
        # multi-root attachment serializable with each owner resource update.
        for table in ("lp_account_pantry", "lp_account_preferences", "lp_account_recipes"):
            connection.execute(f"SELECT revision FROM {table} WHERE user_id = %s FOR UPDATE",
                               (user_id,)).fetchone()
        return MealCandidateContext(
            PostgresPlanner._pantry_snapshot(connection, user_id),
            PostgresPlanner._preferences_snapshot(connection, user_id),
            PostgresPlanner._recipe_catalog_snapshot(connection, user_id),
        )

    @staticmethod
    def _build_meal_snapshot(context: MealCandidateContext,
                             recipe_id: str) -> MealSnapshot:
        """Resolve one selected recipe through the same deterministic eligibility rules."""
        ingredient_catalog = {}
        source_recipes = []
        for recipe in context.recipes.recipes:
            for ingredient in recipe["ingredients"]:
                ingredient_catalog[ingredient["id"]] = ingredient
            source_recipes.append({
                "id": recipe["id"],
                "revision": context.recipes.revision,
                "name": recipe["name"],
                "ingredient_ids": [item["id"] for item in recipe["ingredients"]],
                "cuisine": recipe["cuisine"],
                "dietary_tags": recipe["dietary_tags"],
            })
        source = RecipeSnapshot(context.recipes.revision,
                                tuple(ingredient_catalog.values()), tuple(source_recipes))
        selection = [{"recipe_id": recipe_id,
                      "recipe_revision": context.recipes.revision,
                      "recipe_source_revision": context.recipes.revision}]
        eligible = validate_meal_recommendations(
            IngredientSnapshot(context.pantry.revision, context.pantry.ingredients),
            context.preferences, source, selection)
        if (not isinstance(eligible, MealRecommendation) or len(eligible.candidates) != 1
                or eligible.candidates[0].id != recipe_id):
            # Clarification deliberately maps to a closed failure: uncertain
            # allergy or preference matching never becomes a meal attachment.
            raise ValueError("Selected recipe is not eligible in current meal context")
        candidate = eligible.candidates[0]
        return MealSnapshot(
            recipe_id=candidate.id,
            recipe_revision=candidate.recipe_revision,
            recipe_source_revision=eligible.recipe_source_revision,
            name=candidate.name,
            ingredients=tuple(MealSnapshotIngredient(item.id, item.name)
                              for item in candidate.ingredients),
            cuisine=candidate.cuisine,
            dietary_tags=candidate.dietary_tags,
        )

    def attach_meal(self, user_id: str, plan_id: str, item_id: str, recipe_id: str, *,
                    expected_plan_revision: int, pantry_revision: int,
                    preferences_revision: int, recipe_revision: int,
                    idempotency_key: str, confirmed: bool = False) -> MealAttachmentResult:
        """Attach one exact currently eligible owner recipe with immutable history."""
        scope = self._scope(user_id, plan_id)
        if confirmed is not True:
            raise ValueError("Confirmation is required")
        for value in (expected_plan_revision, pantry_revision,
                      preferences_revision, recipe_revision):
            if type(value) is not int or not 0 <= value <= 2**63 - 1:
                raise ValueError("Invalid meal attachment revision")
        _required(item_id, "Item ID")
        if type(recipe_id) is not str or _RECIPE_ID_PATTERN.fullmatch(recipe_id) is None:
            raise ValueError("Invalid recipe ID")
        if (not isinstance(idempotency_key, str)
                or re.fullmatch(r"[\x21-\x7e]{1,128}", idempotency_key) is None):
            raise ValueError("Invalid idempotency key")

        request_payload = {
            "operation": "meal_attachment",
            "item_id": item_id,
            "recipe_id": recipe_id,
            "expected_plan_revision": expected_plan_revision,
            "pantry_revision": pantry_revision,
            "preferences_revision": preferences_revision,
            "recipe_revision": recipe_revision,
        }
        with self._connect() as connection:
            plan_revision = self._lock(connection, scope)
            prior = connection.execute("""SELECT r.proposal_id, r.applied_revision,
                o.event_type, o.payload FROM lp_receipts r
                JOIN lp_outbox o USING (user_id, plan_id, proposal_id)
                WHERE r.user_id = %s AND r.plan_id = %s AND r.idempotency_key = %s""",
                (*scope, idempotency_key)).fetchone()
            if prior is not None:
                payload = prior["payload"]
                if (prior["event_type"] != "plan.meal_attached"
                        or not isinstance(payload, dict)
                        or any(payload.get(key) != value
                               for key, value in request_payload.items())):
                    raise ValueError("Idempotency key is already bound to another operation")
                snapshot = _decode_meal_snapshot(payload.get("snapshot"))
                if snapshot is None:
                    raise ValueError("Invalid persisted meal attachment")
                return MealAttachmentResult(prior["applied_revision"], snapshot)

            if plan_revision != expected_plan_revision:
                raise StaleProposalError("Stale plan; reload before attaching a meal")

            context = self._lock_meal_candidate_context(connection, user_id)
            if context.pantry.revision != pantry_revision:
                raise StalePantryError("Stale pantry; reload before attaching a meal")
            if context.preferences.revision != preferences_revision:
                raise StalePreferencesError("Stale preferences; reload before attaching a meal")
            if context.recipes.revision != recipe_revision:
                raise StaleRecipesError("Stale recipes; reload before attaching a meal")

            current_items = self._items(connection, scope)
            before = next((item for item in current_items if item.id == item_id), None)
            if before is None:
                raise KeyError("Plan item not found")
            if before.kind != "meal":
                raise ValueError("A meal snapshot can only be attached to a meal item")

            try:
                snapshot = self._build_meal_snapshot(context, recipe_id)
            except InvalidMealRecommendation as error:
                raise ValueError("Selected recipe is not eligible in current meal context") from error
            after = replace(before, meal_snapshot=snapshot)
            proposal_id = str(uuid4())
            changes = (Change(before, after),)
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, %s, %s, %s, 'meal_attachment')""",
                (*scope, proposal_id, plan_revision, _jsonb(_encode_changes(changes)),
                 "Attach the selected eligible recipe from the current account meal context."))
            connection.execute("""UPDATE lp_items SET meal_snapshot = %s
                WHERE user_id = %s AND plan_id = %s AND item_id = %s""",
                (_jsonb(_encode_meal_snapshot(snapshot)), *scope, item_id))
            applied_revision = plan_revision + 1
            connection.execute("UPDATE lp_plans SET revision = %s WHERE user_id = %s AND plan_id = %s",
                               (applied_revision, *scope))
            connection.execute("""INSERT INTO lp_changes
                (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, applied_revision, _jsonb(_encode_changes(changes)),
                 idempotency_key))
            self._record_receipt(connection, scope, idempotency_key, proposal_id,
                                 applied_revision)
            outbox_payload = {**request_payload, "proposal_id": proposal_id,
                              "applied_revision": applied_revision,
                              "snapshot": _encode_meal_snapshot(snapshot)}
            connection.execute("""INSERT INTO lp_outbox
                (user_id, plan_id, proposal_id, event_id, event_type, payload)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, str(uuid4()), "plan.meal_attached",
                 _jsonb(outbox_payload)))
            return MealAttachmentResult(applied_revision, snapshot)

    def propose_move(self, user_id: str, plan_id: str, item_id: str, new_start: datetime, *,
                     expected_revision: object = _EXPECTED_REVISION_OMITTED) -> Proposal:
        scope = self._scope(user_id, plan_id)
        if expected_revision is not _EXPECTED_REVISION_OMITTED:
            if (type(expected_revision) is not int
                    or not 0 <= expected_revision <= 2**63 - 1):
                raise ValueError("Expected revision must be an integer from 0 to 2^63-1")
        with self._connect() as connection:
            revision = self._lock(connection, scope)
            if (expected_revision is not _EXPECTED_REVISION_OMITTED
                    and expected_revision != revision):
                raise StaleProposalError("Stale proposal; generate a fresh proposal")
            planner = Planner(user_id, list(self._items(connection, scope)))
            proposal = replace(planner.propose_move(user_id, item_id, new_start),
                               base_revision=revision)
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal.id, proposal.base_revision, _jsonb(_encode_changes(proposal.changes)),
                 proposal.explanation))
            return proposal

    def propose_add_item(self, user_id: str, plan_id: str, item: PlanItem, *,
                         expected_revision: int) -> Proposal:
        """Persist an inert preview for adding one conflict-free root item."""
        scope = self._scope(user_id, plan_id)
        if (type(expected_revision) is not int
                or not 0 <= expected_revision <= 2**63 - 2):
            raise ValueError("Invalid expected plan revision")
        if (not isinstance(item, PlanItem) or item.user_id != user_id
                or type(item.id) is not str
                or _PLAN_ITEM_ID_PATTERN.fullmatch(item.id) is None
                or type(item.title) is not str or not 1 <= len(item.title) <= 200
                or "\x00" in item.title
                or type(item.kind) is not str or not 1 <= len(item.kind) <= 32
                or "\x00" in item.kind
                or type(item.fixed) is not bool
                or item.linked_to is not None
                or item.outfit_snapshot is not None or item.meal_snapshot is not None):
            raise ValueError("Invalid root plan item")
        # PlanItem validates the aware time interval at construction; recheck at
        # this storage boundary in case a foreign caller bypassed that contract.
        utc(item.start)
        utc(item.end)
        if utc(item.end) <= utc(item.start):
            raise ValueError("End must follow start")

        with self._connect() as connection:
            revision = self._lock(connection, scope)
            if revision != expected_revision:
                raise StaleProposalError("Stale proposal; reload before adding an item")
            current_items = self._items(connection, scope)
            if len(current_items) >= 500:
                raise ValueError("A plan may contain at most 500 items")
            if any(current.id == item.id for current in current_items):
                raise ValueError("Item ID is already in use")
            # Pending and undone additions retain immutable history; reusing one
            # of those IDs would make a later undo ambiguous.
            prior_id = connection.execute("""SELECT 1 FROM lp_proposals
                WHERE user_id = %s AND plan_id = %s AND proposal_type = 'item_add'
                  AND changes->0->'after'->>'id' = %s
                LIMIT 1""", (*scope, item.id)).fetchone()
            if prior_id is not None:
                raise ValueError("Item ID was already used by an add proposal")

            planner = Planner(user_id, list(current_items))
            proposal = planner.propose_add_item(user_id, item)
            proposal = replace(proposal, base_revision=revision)
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, %s, %s, %s, 'item_add')""",
                (*scope, proposal.id, revision, _jsonb(_encode_changes(proposal.changes)),
                 proposal.explanation))
            return proposal

    @staticmethod
    def _latest_change(connection, scope: tuple[str, str]):
        return connection.execute("""SELECT c.proposal_id, c.applied_revision, c.changes,
                    p.proposal_type
                FROM lp_changes AS c
                JOIN lp_proposals AS p
                  ON p.user_id = c.user_id AND p.plan_id = c.plan_id
                 AND p.proposal_id = c.proposal_id
                WHERE c.user_id = %s AND c.plan_id = %s
                ORDER BY c.applied_revision DESC
                LIMIT 1""", scope).fetchone()

    def _undo_changes(self, connection, scope: tuple[str, str], revision: int,
                      latest=None) -> tuple[str, tuple[Change, ...]]:
        """Build an inverse only when immutable history exactly matches current items."""
        latest = latest if latest is not None else self._latest_change(connection, scope)
        if latest is None:
            raise UndoConflictError("There is no applied change to undo")
        if latest["applied_revision"] != revision:
            raise ValueError("Persisted undo history does not match the plan revision")
        if latest["proposal_type"] == "undo":
            raise UndoConflictError("Undoing an undo is not supported")
        if latest["proposal_type"] not in (
                "move", "outfit_attachment", "meal_attachment", "item_add"):
            raise ValueError("Invalid persisted change type")
        linked = connection.execute("""SELECT 1 FROM lp_undo_links
            WHERE user_id = %s AND plan_id = %s AND source_proposal_id = %s""",
            (*scope, latest["proposal_id"])).fetchone()
        if linked is not None:
            raise UndoConflictError("The latest change has already been undone")

        source = _decode_changes(latest["changes"], owner=scope[0],
                                 proposal_type=latest["proposal_type"])
        current_items = self._items(connection, scope)
        current_by_id = {item.id: item for item in current_items}
        inverse = []
        for change in source:
            if latest["proposal_type"] == "item_add":
                if change.before is not None or change.after is None:
                    raise ValueError("Invalid persisted item-add history")
                current = current_by_id.get(change.after.id)
                if current is None or current != change.after:
                    raise UndoConflictError(
                        "The added item changed before undo")
                inverse.append(Change(current, None))
            else:
                if change.before is None or change.after is None:
                    raise ValueError("Invalid persisted change history")
                current = current_by_id.get(change.before.id)
                if current is None or current != change.after:
                    raise ValueError("Persisted change does not match the current plan")
                inverse.append(Change(current, change.before))
        inverse = tuple(inverse)
        # Validate the reconstructed result against the trusted current plan. Persisted
        # history and preview JSON never become an alternate scheduling authority.
        planner = Planner(scope[0], list(current_items))
        try:
            planner._validate_changes(inverse)
        except ValueError as error:
            # A later dependent item or conflicting current schedule makes undo
            # unsafe; expose this as an expected plan conflict, not an API 500.
            raise UndoConflictError("The change can no longer be safely undone") from error
        restored = {item.id: item for item in current_items}
        for change in inverse:
            if change.after is None:
                restored.pop(change.before.id, None)
            else:
                restored[change.after.id] = change.after
        Planner(scope[0], list(restored.values()))
        return latest["proposal_id"], inverse

    def propose_undo(self, user_id: str, plan_id: str) -> Proposal:
        """Persist an inert owner-scoped preview of the latest committed change's inverse."""
        scope = self._scope(user_id, plan_id)
        with self._connect() as connection:
            revision = self._lock(connection, scope)
            _, changes = self._undo_changes(connection, scope, revision)
            proposal = Proposal(
                str(uuid4()), user_id, revision, changes,
                "Restore the exact snapshots from the latest confirmed plan change.")
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, %s, %s, %s, 'undo')""",
                (*scope, proposal.id, revision, _jsonb(_encode_changes(changes)),
                 proposal.explanation))
            return proposal

    def apply(self, user_id: str, plan_id: str, proposal_id: str, *,
              idempotency_key: str, confirmed: bool = False) -> int:
        scope = self._scope(user_id, plan_id)
        if confirmed is not True:
            raise ValueError("Confirmation is required")
        _required(idempotency_key, "Idempotency key")
        with self._connect() as connection:
            revision = self._lock(connection, scope)
            row = connection.execute("""SELECT * FROM lp_proposals
                WHERE user_id = %s AND plan_id = %s AND proposal_id = %s""",
                (*scope, proposal_id)).fetchone()
            if row is None:
                raise KeyError("Proposal not found")
            proposal_type = row.get("proposal_type", "move")
            if proposal_type not in (
                    "move", "undo", "outfit_attachment", "meal_attachment", "item_add"):
                raise ValueError("Invalid persisted proposal type")
            if proposal_type in ("outfit_attachment", "meal_attachment"):
                raise ValueError("Proposal is not a scheduling move")
            receipt = connection.execute("""SELECT proposal_id, applied_revision FROM lp_receipts
                WHERE user_id = %s AND plan_id = %s AND idempotency_key = %s""",
                (*scope, idempotency_key)).fetchone()
            if receipt is not None:
                if receipt["proposal_id"] != proposal_id:
                    raise ValueError("Idempotency key is already bound to another proposal")
                return receipt["applied_revision"]
            if proposal_type == "undo":
                return self._apply_undo(connection, scope, revision, row,
                                         idempotency_key=idempotency_key)
            applied = connection.execute("""SELECT applied_revision FROM lp_changes
                WHERE user_id = %s AND plan_id = %s AND proposal_id = %s""",
                (*scope, proposal_id)).fetchone()
            if applied is not None:
                self._record_receipt(connection, scope, idempotency_key, proposal_id,
                                     applied["applied_revision"])
                return applied["applied_revision"]
            proposal = _decode_proposal(row)
            if proposal.base_revision != revision:
                raise StaleProposalError("Stale proposal; generate a fresh proposal")
            # Rebuild from current state: persisted JSON is never mutation
            # authority. The plan row lock serializes proposal application.
            planner = Planner(user_id, list(self._items(connection, scope)))
            if proposal_type == "item_add":
                if (len(proposal.changes) != 1
                        or proposal.changes[0].before is not None
                        or proposal.changes[0].after is None):
                    raise ValueError("Invalid persisted item-add proposal")
                validated = planner.propose_add_item(user_id, proposal.changes[0].after)
                if validated.changes != proposal.changes:
                    raise ValueError("Proposal no longer matches the plan")
                item = validated.changes[0].after
                connection.execute("""INSERT INTO lp_items
                    (user_id, plan_id, item_id, title, kind, start_at, end_at,
                     linked_to, fixed, outfit_snapshot, meal_snapshot)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, NULL, NULL)""",
                    (*scope, item.id, item.title, item.kind, utc(item.start),
                     utc(item.end), item.linked_to, item.fixed))
            else:
                roots = [change for change in proposal.changes
                         if change.before is not None and change.before.linked_to is None]
                if len(roots) != 1 or roots[0].after is None:
                    raise ValueError("Invalid persisted proposal")
                try:
                    validated = planner.propose_move(user_id, roots[0].before.id,
                                                     roots[0].after.start)
                except KeyError as error:
                    raise ValueError("Proposal no longer matches the plan") from error
            if validated.changes != proposal.changes:
                raise ValueError("Proposal no longer matches the plan")
            if proposal_type != "item_add":
                for change in validated.changes:
                    if change.after is None:
                        raise ValueError("Invalid persisted move proposal")
                    connection.execute("""UPDATE lp_items SET start_at = %s, end_at = %s,
                        outfit_snapshot = %s, meal_snapshot = %s
                        WHERE user_id = %s AND plan_id = %s AND item_id = %s""",
                        (utc(change.after.start), utc(change.after.end),
                         _jsonb(_encode_outfit_snapshot(change.after.outfit_snapshot))
                         if change.after.outfit_snapshot is not None else None,
                         _jsonb(_encode_meal_snapshot(change.after.meal_snapshot))
                         if change.after.meal_snapshot is not None else None,
                         *scope, change.after.id))
            applied_revision = revision + 1
            connection.execute("UPDATE lp_plans SET revision = %s WHERE user_id = %s AND plan_id = %s",
                               (applied_revision, *scope))
            connection.execute("""INSERT INTO lp_changes
                (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, applied_revision, _jsonb(_encode_changes(validated.changes)),
                 idempotency_key))
            self._record_receipt(connection, scope, idempotency_key, proposal_id, applied_revision)
            event_payload = {"proposal_id": proposal_id, "revision": applied_revision}
            if proposal_type == "item_add":
                event_payload["change_type"] = "item_add"
            connection.execute("""INSERT INTO lp_outbox
                (user_id, plan_id, proposal_id, event_id, event_type, payload)
                VALUES (%s, %s, %s, %s, %s, %s)""",
                (*scope, proposal_id, str(uuid4()), "plan.changed",
                 _jsonb(event_payload)))
            return applied_revision

    def _apply_undo(self, connection, scope: tuple[str, str], revision: int,
                    row: dict, *, idempotency_key: str) -> int:
        """Rebuild and atomically apply one undo while holding the plan row lock."""
        proposal_id = row["proposal_id"]
        already_applied = connection.execute("""SELECT 1 FROM lp_changes
            WHERE user_id = %s AND plan_id = %s AND proposal_id = %s""",
            (*scope, proposal_id)).fetchone()
        if already_applied is not None:
            raise UndoConflictError("Undo was already applied; retry with its original key")
        if row["base_revision"] != revision:
            raise StaleProposalError("Stale undo; reload before confirming")

        source_proposal_id, changes = self._undo_changes(connection, scope, revision)
        proposal = _decode_proposal(row)
        if proposal.changes != changes:
            raise ValueError("Persisted undo preview does not match current history")

        for change in changes:
            if change.after is None:
                if change.before is None:
                    raise ValueError("Invalid persisted undo proposal")
                deleted = connection.execute("""DELETE FROM lp_items
                    WHERE user_id = %s AND plan_id = %s AND item_id = %s
                      AND title = %s AND kind = %s AND start_at = %s AND end_at = %s
                      AND linked_to IS NULL AND fixed = %s
                      AND outfit_snapshot IS NULL AND meal_snapshot IS NULL""",
                    (*scope, change.before.id, change.before.title, change.before.kind,
                     utc(change.before.start), utc(change.before.end), change.before.fixed))
                if deleted.rowcount != 1:
                    raise UndoConflictError("The added item changed before undo")
            else:
                connection.execute("""UPDATE lp_items SET title = %s, kind = %s,
                        start_at = %s, end_at = %s, linked_to = %s, fixed = %s,
                        outfit_snapshot = %s, meal_snapshot = %s
                    WHERE user_id = %s AND plan_id = %s AND item_id = %s""",
                    (change.after.title, change.after.kind, utc(change.after.start),
                     utc(change.after.end), change.after.linked_to, change.after.fixed,
                     _jsonb(_encode_outfit_snapshot(change.after.outfit_snapshot))
                     if change.after.outfit_snapshot is not None else None,
                     _jsonb(_encode_meal_snapshot(change.after.meal_snapshot))
                     if change.after.meal_snapshot is not None else None,
                     *scope, change.after.id))

        applied_revision = revision + 1
        connection.execute("UPDATE lp_plans SET revision = %s WHERE user_id = %s AND plan_id = %s",
                           (applied_revision, *scope))
        connection.execute("""INSERT INTO lp_changes
            (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
            VALUES (%s, %s, %s, %s, %s, %s)""",
            (*scope, proposal_id, applied_revision, _jsonb(_encode_changes(changes)),
             idempotency_key))
        self._record_receipt(connection, scope, idempotency_key, proposal_id,
                             applied_revision)
        connection.execute("""INSERT INTO lp_outbox
            (user_id, plan_id, proposal_id, event_id, event_type, payload)
            VALUES (%s, %s, %s, %s, %s, %s)""",
            (*scope, proposal_id, str(uuid4()), "plan.changed",
             _jsonb({"proposal_id": proposal_id, "revision": applied_revision,
                     "change_type": "undo", "undoes_proposal_id": source_proposal_id})))
        connection.execute("""INSERT INTO lp_undo_links
            (user_id, plan_id, source_proposal_id, source_revision,
             undo_proposal_id, undo_revision)
            VALUES (%s, %s, %s, %s, %s, %s)""",
            (*scope, source_proposal_id, revision, proposal_id, applied_revision))
        return applied_revision

    @staticmethod
    def _record_receipt(connection, scope, key, proposal_id, revision):
        connection.execute("""INSERT INTO lp_receipts
            (user_id, plan_id, idempotency_key, proposal_id, applied_revision)
            VALUES (%s, %s, %s, %s, %s)""", (*scope, key, proposal_id, revision))
