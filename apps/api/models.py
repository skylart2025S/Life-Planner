"""Strict transport schemas. Scheduling rules remain in life_planner."""

from __future__ import annotations

from datetime import datetime
import re
import unicodedata
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from typing import Annotated, Literal

from pydantic import (BaseModel, BeforeValidator, ConfigDict, Field, StrictBool,
                      StrictInt, field_validator, model_validator)

from life_planner.planning import utc


ID_PATTERN = r"^[A-Za-z0-9_-]{1,128}$"
Identifier = Annotated[str, Field(strict=True, min_length=1, max_length=128, pattern=ID_PATTERN)]


def parse_time(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)", value
    ):
        raise ValueError("An RFC3339 timestamp with offset is required")
    local = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not 2000 <= local.year <= 2100:
        raise ValueError("Timestamp outside supported range")
    result = utc(local)
    if not 2000 <= result.year <= 2100:
        raise ValueError("Timestamp outside supported range")
    return result


Timestamp = Annotated[datetime, BeforeValidator(parse_time)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ItemInput(StrictModel):
    id: Identifier
    title: Annotated[str, Field(strict=True, min_length=1, max_length=200)]
    kind: Annotated[str, Field(strict=True, min_length=1, max_length=32)]
    start: Timestamp
    end: Timestamp
    linked_to: Identifier | None = None
    fixed: StrictBool = False

    @field_validator("title", "kind")
    @classmethod
    def database_text(cls, value):
        if "\x00" in value:
            raise ValueError("Text cannot contain NUL")
        return value

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("End must follow start")
        return self


class CreatePlan(StrictModel):
    items: Annotated[list[ItemInput], Field(max_length=500)]


class AddPlanItemInput(StrictModel):
    """One complete root item; fields are mandatory and cannot carry snapshots."""

    id: Identifier
    title: Annotated[str, Field(strict=True, min_length=1, max_length=200)]
    kind: Annotated[str, Field(strict=True, min_length=1, max_length=32)]
    start: Timestamp
    end: Timestamp
    linked_to: None
    fixed: StrictBool

    @field_validator("title", "kind")
    @classmethod
    def database_text(cls, value):
        if "\x00" in value:
            raise ValueError("Text cannot contain NUL")
        return value

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("End must follow start")
        return self


class AddPlanItemProposalRequest(StrictModel):
    type: Literal["add_item"]
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    item: AddPlanItemInput


class MoveRequest(StrictModel):
    type: Literal["move_item"]
    item_id: Identifier
    new_start: Timestamp


class ChatClarificationContinuation(StrictModel):
    plan_id: Identifier
    revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    original_request: Annotated[str, Field(strict=True, min_length=1, max_length=4_000)]
    question: Annotated[str, Field(strict=True, min_length=1, max_length=500)]
    answer: Annotated[str, Field(strict=True, min_length=1, max_length=4_000)]

    @field_validator("original_request", "question", "answer")
    @classmethod
    def valid_continuation_text(cls, value):
        if not value.strip() or "\x00" in value:
            raise ValueError("Continuation text must be non-empty text")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Continuation text must be valid text") from None
        return value


class ChatIntentRequest(StrictModel):
    message: Annotated[str, Field(strict=True, min_length=1, max_length=4_000)]
    timezone: Annotated[str, Field(strict=True, min_length=1, max_length=128)]
    share_plan_with_ai: StrictBool
    continuation: ChatClarificationContinuation | None = None

    @field_validator("message")
    @classmethod
    def valid_message(cls, value):
        if not value.strip() or "\x00" in value:
            raise ValueError("Message must be non-empty text")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Message must be valid text") from None
        return value

    @field_validator("timezone")
    @classmethod
    def valid_timezone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("A valid IANA timezone is required") from None
        return value

    @field_validator("share_plan_with_ai")
    @classmethod
    def explicit_external_sharing_consent(cls, value):
        if value is not True:
            raise ValueError("Explicit AI sharing consent is required")
        return value

    @model_validator(mode="after")
    def answer_matches_message(self):
        if self.continuation is not None and self.continuation.answer != self.message:
            raise ValueError("Continuation answer must match the message")
        return self


class UndoPreviewRequest(StrictModel):
    """Undo preview accepts only an empty JSON object; changes are server-derived."""


class ApplyRequest(StrictModel):
    confirmed: StrictBool

    @field_validator("confirmed")
    @classmethod
    def explicitly_confirmed(cls, value):
        if value is not True:
            raise ValueError("Explicit confirmation is required")
        return value


WardrobeCategory = Literal["top", "bottom", "one-piece", "shoes", "layer"]
WardrobeOccasion = Literal["casual", "work", "workout", "any"]
WardrobeSlot = Literal["top", "bottom", "onePiece", "shoes", "layer"]
WardrobeStyleTags = Annotated[list[Annotated[str, Field(strict=True, min_length=1, max_length=40)]],
                              Field(max_length=10)]
WardrobeID = Annotated[str, Field(strict=True, min_length=1, max_length=64,
                                  pattern=r"^[A-Za-z0-9-]{1,64}$")]
OutfitOccasion = Literal["casual", "work", "workout"]
OutfitSlot = Literal["top", "bottom", "onePiece", "shoes", "layer"]


class OutfitSnapshotPieceResponse(StrictModel):
    slot: OutfitSlot
    garment_id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    category: WardrobeCategory
    color: Annotated[str, Field(strict=True, min_length=1, max_length=40)]


class OutfitSnapshotResponse(StrictModel):
    wardrobe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    occasion: OutfitOccasion
    outfit_id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    items: Annotated[list[OutfitSnapshotPieceResponse], Field(min_length=1, max_length=5)]


class ItemResponse(StrictModel):
    id: str
    title: str
    kind: str
    start: datetime
    end: datetime
    linked_to: str | None
    fixed: bool
    outfit_snapshot: OutfitSnapshotResponse | None = None
    meal_snapshot: MealSnapshotResponse | None = None


class PlanResponse(StrictModel):
    plan_id: str
    revision: int
    items: list[ItemResponse]


class PlanSummaryResponse(StrictModel):
    plan_id: Identifier
    revision: Annotated[int, Field(strict=True, ge=0)]


class PlanListResponse(StrictModel):
    plans: Annotated[list[PlanSummaryResponse], Field(max_length=100)]
    next_after: Identifier | None


class ChangeResponse(StrictModel):
    before: ItemResponse | None
    after: ItemResponse | None


class PlanHistoryEntryResponse(StrictModel):
    proposal_id: Identifier
    applied_revision: Annotated[int, Field(strict=True, ge=1)]
    created_at: datetime
    proposal_type: Literal["move", "outfit_attachment", "meal_attachment", "item_add", "undo"]
    change_count: Annotated[int, Field(strict=True, ge=1, le=500)]
    undoable: StrictBool


class PlanHistoryResponse(StrictModel):
    plan_id: Identifier
    revision: Annotated[int, Field(strict=True, ge=0)]
    entries: Annotated[list[PlanHistoryEntryResponse], Field(max_length=20)]
    next_before: Annotated[int, Field(strict=True, ge=1)] | None


class ProposalResponse(StrictModel):
    plan_id: str
    proposal_id: str
    base_revision: int
    changes: list[ChangeResponse]
    explanation: str


class ChatClarificationResponse(StrictModel):
    type: Literal["clarification"]
    question: Annotated[str, Field(strict=True, min_length=1, max_length=500)]


class ChatUnsupportedResponse(StrictModel):
    type: Literal["unsupported"]
    reason: Annotated[str, Field(strict=True, min_length=1, max_length=500)]


class ChatProposalResponse(StrictModel):
    type: Literal["proposal"]
    plan_id: Identifier
    proposal_id: Identifier
    base_revision: Annotated[int, Field(strict=True, ge=0)]
    changes: Annotated[list[ChangeResponse], Field(max_length=500)]
    explanation: Annotated[str, Field(strict=True, min_length=1, max_length=1_000)]


ChatIntentResponse = Annotated[
    ChatClarificationResponse | ChatUnsupportedResponse | ChatProposalResponse,
    Field(discriminator="type"),
]


class ApplyResponse(StrictModel):
    plan_id: str
    proposal_id: str
    applied_revision: int


class OutfitAttachmentResponse(StrictModel):
    plan_id: Identifier
    item_id: Identifier
    applied_revision: Annotated[int, Field(strict=True, ge=1)]
    snapshot: OutfitSnapshotResponse


class AttachOutfitRequest(StrictModel):
    outfit_id: WardrobeID
    occasion: OutfitOccasion
    expected_plan_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    expected_wardrobe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    confirmed: StrictBool

    @field_validator("confirmed")
    @classmethod
    def explicitly_confirmed(cls, value):
        if value is not True:
            raise ValueError("Explicit confirmation is required")
        return value


# These transport contracts intentionally match apps/web/wardrobe-domain.js.
# The authenticated owner is supplied by the token dependency, never by JSON.
class WardrobeGarment(StrictModel):
    id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    category: WardrobeCategory
    color: Annotated[str, Field(strict=True, min_length=1, max_length=40)]
    occasion: WardrobeOccasion
    available: StrictBool
    # Optional on input for compatibility with older saved/browser records;
    # always present in validated API responses.
    style_tags: WardrobeStyleTags = Field(default_factory=list)

    @field_validator("name", "color")
    @classmethod
    def valid_text(cls, value):
        if value != value.strip() or any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("Text must be trimmed and contain no control characters")
        return value

    @field_validator("style_tags")
    @classmethod
    def valid_style_tags(cls, values):
        if any(value != value.strip()
               or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)
               for value in values):
            raise ValueError("Style tags must be trimmed and contain no control characters")
        folded = [value.casefold() for value in values]
        if len(set(folded)) != len(folded):
            raise ValueError("Style tags must be unique ignoring case")
        return values


class WardrobeGarmentResponse(WardrobeGarment):
    """Response shape always includes the persisted tag list, including legacy []."""
    style_tags: WardrobeStyleTags


class WardrobeOutfit(StrictModel):
    id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    items: dict[WardrobeSlot, WardrobeID]

    @field_validator("name")
    @classmethod
    def valid_name(cls, value):
        if value != value.strip() or any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("Name must be trimmed and contain no control characters")
        return value

    @model_validator(mode="after")
    def complete_slots(self):
        slots = self.items
        if len(set(slots.values())) != len(slots):
            raise ValueError("A garment cannot fill more than one outfit slot")
        if slots.get("onePiece"):
            if "top" in slots or "bottom" in slots:
                raise ValueError("Choose a one-piece or top and bottom")
        elif not slots.get("top") or not slots.get("bottom"):
            raise ValueError("Choose a top and bottom, or a one-piece")
        if not slots.get("shoes"):
            raise ValueError("Choose shoes to complete the outfit")
        return self


class WardrobePutRequest(StrictModel):
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    garments: Annotated[list[WardrobeGarment], Field(max_length=200)]
    outfits: Annotated[list[WardrobeOutfit], Field(max_length=100)]

    @model_validator(mode="after")
    def unique_and_grounded(self):
        garment_ids = [item.id for item in self.garments]
        outfit_ids = [item.id for item in self.outfits]
        if len(set(garment_ids)) != len(garment_ids) or len(set(outfit_ids)) != len(outfit_ids):
            raise ValueError("Duplicate wardrobe record IDs")
        garments = {item.id: item for item in self.garments}
        expected_category = {"top": "top", "bottom": "bottom", "onePiece": "one-piece",
                             "shoes": "shoes", "layer": "layer"}
        for outfit in self.outfits:
            for slot, garment_id in outfit.items.items():
                garment = garments.get(garment_id)
                if (garment is None or not garment.available
                        or garment.category != expected_category[slot]):
                    raise ValueError("Outfit selections must reference available garments in the matching category")
        return self


class WardrobeResponse(StrictModel):
    version: Literal[1] = 1
    revision: Annotated[int, Field(strict=True, ge=0)]
    garments: Annotated[list[WardrobeGarmentResponse], Field(max_length=200)]
    outfits: Annotated[list[WardrobeOutfit], Field(max_length=100)]


RoutineID = Annotated[str, Field(strict=True, min_length=1, max_length=64,
                                 pattern=r"^[A-Za-z0-9-]{1,64}$")]
RoutineDate = Annotated[str, Field(strict=True, pattern=r"^\d{4}-\d{2}-\d{2}$")]
RoutineKind = Literal["workout", "study", "meal", "clothing", "personal"]


class WeeklyRoutineRule(StrictModel):
    id: RoutineID
    title: Annotated[str, Field(strict=True, min_length=1, max_length=200)]
    kind: RoutineKind
    timeZone: Annotated[str, Field(strict=True, min_length=1, max_length=128)]
    startDate: RoutineDate
    endDate: RoutineDate
    localStartTime: Annotated[str, Field(strict=True, pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
    durationMinutes: Annotated[StrictInt, Field(ge=1, le=1440)]
    weekdays: Annotated[list[StrictInt], Field(min_length=1, max_length=7)]

    @field_validator("title")
    @classmethod
    def valid_title(cls, value):
        if (value != value.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)):
            raise ValueError("Title must be trimmed and contain no control characters")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Title must be valid text") from None
        return value

    @field_validator("timeZone")
    @classmethod
    def valid_time_zone(cls, value):
        if value != "UTC" and "/" not in value:
            raise ValueError("Use UTC or an IANA timezone such as America/New_York")
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("A supported IANA timezone is required") from None
        return value

    @model_validator(mode="after")
    def valid_rule_dates_and_weekdays(self):
        try:
            start = datetime.strptime(self.startDate, "%Y-%m-%d").date()
            end = datetime.strptime(self.endDate, "%Y-%m-%d").date()
        except ValueError:
            raise ValueError("Rule dates must be valid calendar dates") from None
        if (start.isoformat() != self.startDate or end.isoformat() != self.endDate
                or not 2000 <= start.year <= 2100 or not 2000 <= end.year <= 2100
                or end < start or (end - start).days >= 366):
            raise ValueError("Rule dates must be ordered and span no more than 366 days")
        if (any(type(day) is not int or not 0 <= day <= 6 for day in self.weekdays)
                or len(set(self.weekdays)) != len(self.weekdays)):
            raise ValueError("Choose distinct weekdays from 0 through 6")
        return self


class WeeklyRoutineDSTChoice(StrictModel):
    date: RoutineDate
    instant: Annotated[str, Field(strict=True,
        pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")]

    @field_validator("date")
    @classmethod
    def valid_choice_date(cls, value):
        try:
            parsed = datetime.strptime(value, "%Y-%m-%d").date()
        except ValueError:
            raise ValueError("Choice date must be a valid calendar date") from None
        if parsed.isoformat() != value or not 2000 <= parsed.year <= 2100:
            raise ValueError("Choice date is outside the supported range")
        return value


class WeeklyRoutine(StrictModel):
    rule: WeeklyRoutineRule
    paused: StrictBool
    skippedDates: Annotated[list[RoutineDate], Field(max_length=366)]
    choices: Annotated[list[WeeklyRoutineDSTChoice], Field(max_length=366)]


class RoutinesPutRequest(StrictModel):
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    routines: Annotated[list[WeeklyRoutine], Field(max_length=100)]

    @model_validator(mode="after")
    def unique_routine_ids(self):
        identifiers = [item.rule.id for item in self.routines]
        if len(set(identifiers)) != len(identifiers):
            raise ValueError("Routine IDs must be unique")
        # Keep application/API semantics (especially exact DST option checks)
        # centralized with storage reads and writes. Provider data is not used.
        from life_planner.storage import _validate_weekly_routines
        _validate_weekly_routines([item.model_dump(mode="json") for item in self.routines])
        return self


class RoutinesResponse(StrictModel):
    version: Literal[1] = 1
    revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    routines: Annotated[list[WeeklyRoutine], Field(max_length=100)]


class OutfitRecommendationRequest(StrictModel):
    occasion: OutfitOccasion
    share_wardrobe_with_ai: StrictBool

    @field_validator("share_wardrobe_with_ai")
    @classmethod
    def explicit_external_sharing_consent(cls, value):
        if value is not True:
            raise ValueError("Explicit AI sharing consent is required")
        return value


class OutfitRecommendationPiece(StrictModel):
    slot: OutfitSlot
    garment_id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    color: Annotated[str, Field(strict=True, min_length=1, max_length=40)]


class OutfitRecommendationCandidate(StrictModel):
    id: WardrobeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=80)]
    items: Annotated[list[OutfitRecommendationPiece], Field(min_length=1, max_length=5)]


class OutfitRecommendationResponse(StrictModel):
    type: Literal["recommendations"]
    wardrobe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preference_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    candidates: Annotated[list[OutfitRecommendationCandidate], Field(min_length=1, max_length=3)]
    provenance: Annotated[str, Field(strict=True, min_length=1, max_length=500)]


class OutfitRecommendationClarificationResponse(StrictModel):
    type: Literal["clarification"]
    question: Annotated[str, Field(strict=True, min_length=1, max_length=500)]
    wardrobe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preference_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]


# Preferences are explicit account-provided strings. They are not normalized,
# inferred, or expanded with defaults; unknown fields are rejected by StrictModel.
PreferenceText = Annotated[str, Field(strict=True, min_length=1, max_length=100)]
PreferenceValues = Annotated[list[PreferenceText], Field(max_length=50)]


class MealPreferences(StrictModel):
    dietary_restrictions: PreferenceValues
    allergies: PreferenceValues
    avoided_ingredients: PreferenceValues
    preferred_cuisines: PreferenceValues

    @field_validator("dietary_restrictions", "allergies", "avoided_ingredients", "preferred_cuisines")
    @classmethod
    def valid_preference_text(cls, values):
        if any(not value.strip() or "\x00" in value for value in values):
            raise ValueError("Preference values must be nonblank and contain no NUL")
        return values


class WardrobePreferences(StrictModel):
    preferred_colors: PreferenceValues
    preferred_styles: PreferenceValues

    @field_validator("preferred_colors", "preferred_styles")
    @classmethod
    def valid_preference_text(cls, values):
        if any(not value.strip() or "\x00" in value for value in values):
            raise ValueError("Preference values must be nonblank and contain no NUL")
        return values


class PreferencesPutRequest(StrictModel):
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    meal: MealPreferences
    wardrobe: WardrobePreferences


class PantryIngredient(StrictModel):
    id: Annotated[str, Field(strict=True, min_length=1, max_length=64)]
    name: Annotated[str, Field(strict=True, min_length=1, max_length=100)]

    @field_validator("id")
    @classmethod
    def valid_identifier(cls, value):
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value) is None:
            raise ValueError("ID must contain only ASCII letters, numbers, underscores, or hyphens")
        return value

    @field_validator("name")
    @classmethod
    def valid_user_name(cls, value):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("Name must be valid Unicode text") from None
        if (not " ".join(value.split()) or value != value.strip()
                or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)):
            raise ValueError("Name must be non-empty text without control characters")
        return value


def _pantry_name_key(value: str) -> str:
    return " ".join(value.casefold().split())


class PantryPutRequest(StrictModel):
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    ingredients: Annotated[list[PantryIngredient], Field(max_length=50)]

    @model_validator(mode="after")
    def unique_ingredients(self):
        ids = [item.id for item in self.ingredients]
        names = [_pantry_name_key(item.name) for item in self.ingredients]
        if len(set(ids)) != len(ids) or len(set(names)) != len(names):
            raise ValueError("Duplicate pantry ingredients")
        return self


class PantryResponse(StrictModel):
    revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    ingredients: Annotated[list[PantryIngredient], Field(max_length=50)]


class PreferencesResponse(StrictModel):
    revision: Annotated[int, Field(strict=True, ge=0)]
    meal: MealPreferences
    wardrobe: WardrobePreferences


# Recipes in this API are explicit account-entered descriptions. Their ingredient
# lists and dietary tags have not been independently verified, and the schemas
# must not be read as a nutrition or allergy-safety guarantee.
RecipeID = Annotated[str, Field(strict=True, min_length=1, max_length=64,
                                pattern=r"^[A-Za-z0-9_-]{1,64}$")]
RecipeText = Annotated[str, Field(strict=True, min_length=1, max_length=120)]


class RecipeIngredientRecord(StrictModel):
    id: RecipeID
    name: Annotated[str, Field(strict=True, min_length=1, max_length=100)]

    @field_validator("name")
    @classmethod
    def valid_recipe_ingredient_name(cls, value):
        return _recipe_text(value, 100, "ingredient name")


def _recipe_text(value, maximum, label):
    if (value != value.strip() or len(value) > maximum
            or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)):
        raise ValueError(f"Invalid recipe {label}")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"Invalid recipe {label}") from None
    return value


class AccountRecipe(StrictModel):
    id: RecipeID
    name: RecipeText
    ingredients: Annotated[list[RecipeIngredientRecord], Field(min_length=1, max_length=50)]
    cuisine: Annotated[str, Field(strict=True, min_length=1, max_length=80)] | None = None
    dietary_tags: Annotated[list[Annotated[str, Field(strict=True, min_length=1, max_length=100)]],
                            Field(max_length=50)]

    @field_validator("name")
    @classmethod
    def valid_recipe_name(cls, value):
        return _recipe_text(value, 120, "name")

    @field_validator("cuisine")
    @classmethod
    def valid_cuisine(cls, value):
        return None if value is None else _recipe_text(value, 80, "cuisine")

    @field_validator("dietary_tags")
    @classmethod
    def valid_dietary_tags(cls, values):
        checked = [_recipe_text(value, 100, "dietary tag") for value in values]
        normalized = [" ".join(value.casefold().split()) for value in checked]
        if len(set(normalized)) != len(normalized):
            raise ValueError("Duplicate recipe dietary tag")
        return checked

    @model_validator(mode="after")
    def unique_ingredients(self):
        ids = [item.id for item in self.ingredients]
        names = [" ".join(item.name.casefold().split()) for item in self.ingredients]
        if len(set(ids)) != len(ids) or len(set(names)) != len(names):
            raise ValueError("Duplicate recipe ingredient")
        return self


def _recipe_name_key(value):
    return " ".join(value.casefold().split())


class RecipesPutRequest(StrictModel):
    expected_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    recipes: Annotated[list[AccountRecipe], Field(max_length=100)]

    @model_validator(mode="after")
    def unique_and_consistent_ingredients(self):
        ids = [recipe.id for recipe in self.recipes]
        if len(set(ids)) != len(ids):
            raise ValueError("Duplicate recipe IDs")
        # The matching contract uses stable exact ingredient IDs. A name/ID must
        # therefore mean the same explicit fact across all saved recipes.
        ingredients_by_id = {}
        ids_by_name = {}
        for recipe in self.recipes:
            for ingredient in recipe.ingredients:
                normalized = _recipe_name_key(ingredient.name)
                if (ingredient.id in ingredients_by_id
                        and ingredients_by_id[ingredient.id] != ingredient.name):
                    raise ValueError("Recipe ingredient IDs must have consistent names")
                if (normalized in ids_by_name and ids_by_name[normalized] != ingredient.id):
                    raise ValueError("Recipe ingredient names must have consistent IDs")
                ingredients_by_id[ingredient.id] = ingredient.name
                ids_by_name[normalized] = ingredient.id
        if len(ingredients_by_id) > 500:
            raise ValueError("Recipe catalog supports at most 500 unique ingredients")
        return self


class RecipesResponse(StrictModel):
    revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipes: Annotated[list[AccountRecipe], Field(max_length=100)]


class MealCandidateRequest(StrictModel):
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]


class MealRankingRequest(StrictModel):
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    share_meal_context_with_ai: StrictBool

    @field_validator("share_meal_context_with_ai")
    @classmethod
    def explicit_meal_consent(cls, value):
        if value is not True:
            raise ValueError("Explicit meal-context consent is required")
        return value


class MealCandidate(StrictModel):
    id: RecipeID
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    name: RecipeText
    ingredients: Annotated[list[RecipeIngredientRecord], Field(min_length=1, max_length=50)]
    cuisine: Annotated[str, Field(strict=True, min_length=1, max_length=80)] | None
    dietary_tags: Annotated[list[Annotated[str, Field(strict=True, min_length=1, max_length=100)]],
                            Field(max_length=50)]


class MealCandidatesResponse(StrictModel):
    type: Literal["recommendations"]
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_source_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    candidates: Annotated[list[MealCandidate], Field(min_length=1, max_length=3)]
    provenance: Annotated[str, Field(strict=True, min_length=1, max_length=800)]


class MealRankingResponse(StrictModel):
    type: Literal["ranking"]
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_source_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    candidates: Annotated[list[MealCandidate], Field(min_length=1, max_length=3)]
    provenance: Annotated[str, Field(strict=True, min_length=1, max_length=800)]


class MealCandidateClarificationResponse(StrictModel):
    type: Literal["clarification"]
    question: Annotated[str, Field(strict=True, min_length=1, max_length=500)]
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_source_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    candidates: Annotated[list[MealCandidate], Field(max_length=0)] = Field(default_factory=list)


class MealSnapshotResponse(StrictModel):
    """Copied owner-entered facts; explicitly not verified for allergy safety."""

    recipe_id: RecipeID
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_source_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    name: RecipeText
    ingredients: Annotated[list[RecipeIngredientRecord], Field(min_length=1, max_length=50)]
    cuisine: Annotated[str, Field(strict=True, min_length=1, max_length=80)] | None
    dietary_tags: Annotated[list[Annotated[str, Field(strict=True, min_length=1, max_length=100)]],
                            Field(max_length=50)]


class AttachMealRequest(StrictModel):
    recipe_id: RecipeID
    expected_plan_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 2)]
    pantry_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    preferences_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    recipe_revision: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
    confirmed: StrictBool

    @field_validator("confirmed")
    @classmethod
    def explicitly_confirmed(cls, value):
        if value is not True:
            raise ValueError("Explicit confirmation is required")
        return value


class MealAttachmentResponse(StrictModel):
    plan_id: Identifier
    item_id: Identifier
    applied_revision: Annotated[int, Field(strict=True, ge=1, le=2**63 - 1)]
    snapshot: MealSnapshotResponse


# Resolve the forward reference on plan items after recipe schemas are defined.
ItemResponse.model_rebuild()


class ErrorDetail(StrictModel):
    code: str
    message: str
    request_id: str


class ErrorResponse(StrictModel):
    error: ErrorDetail
