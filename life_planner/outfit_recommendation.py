"""Strict wardrobe grounding boundary for future outfit ranking.

This module does not call an AI provider or mutate account data. It builds a
bounded set of candidates from an already owner-scoped wardrobe snapshot, then
validates a ranker's candidate IDs against that exact snapshot revision.
"""

from dataclasses import dataclass, replace
import re
import unicodedata
from typing import Mapping, TYPE_CHECKING

if TYPE_CHECKING:
    from life_planner.storage import WardrobeSnapshot


MAX_CANDIDATES = 100
MAX_RECOMMENDATIONS = 3
_OCCASIONS = frozenset(("casual", "work", "workout"))
_SLOTS = frozenset(("top", "bottom", "onePiece", "shoes", "layer"))
_CATEGORIES = {"top": "top", "bottom": "bottom", "onePiece": "one-piece",
               "shoes": "shoes", "layer": "layer"}
_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")


class InvalidRecommendation(ValueError):
    """A wardrobe snapshot or candidate selection is malformed or stale."""


@dataclass(frozen=True)
class OutfitPiece:
    slot: str
    id: str
    name: str
    color: str


@dataclass(frozen=True)
class OutfitCandidate:
    id: str
    name: str
    items: tuple[OutfitPiece, ...]


@dataclass(frozen=True)
class OutfitCandidateSet:
    wardrobe_revision: int
    occasion: str
    candidates: tuple[OutfitCandidate, ...]
    # ``None`` keeps the original, unpersonalized contract for callers that do
    # not supply an account-preference snapshot.
    preference_revision: int | None = None
    provenance: str = "Not personalized: no saved preference snapshot was supplied."
    preferred_colors: tuple[str, ...] = ()


@dataclass(frozen=True)
class MissingOutfitContext:
    type: str
    question: str


@dataclass(frozen=True)
class OutfitRecommendation:
    wardrobe_revision: int
    candidates: tuple[OutfitCandidate, ...]
    preference_revision: int | None = None
    provenance: str = "Not personalized: no saved preference snapshot was supplied."


def _text(value, maximum: int, label: str) -> str:
    if (type(value) is not str or not value or value != value.strip()
            or len(value) > maximum or any(ord(char) < 32 or ord(char) == 127 for char in value)):
        raise InvalidRecommendation(f"Invalid {label}")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise InvalidRecommendation(f"Invalid {label}") from None
    return value


def _saved_color_preferences(snapshot) -> tuple[int, tuple[str, ...]]:
    """Validate saved preference fields and return only color data for the provider."""
    revision, colors, _styles = _saved_wardrobe_preferences(snapshot)
    return revision, colors


def _saved_wardrobe_preferences(snapshot) -> tuple[int, tuple[str, ...], tuple[str, ...]]:
    """Validate preference values using exact, case-folded duplicate semantics."""
    revision = getattr(snapshot, "revision", None)
    wardrobe = getattr(snapshot, "wardrobe", None)
    if type(revision) is not int or not 0 <= revision <= 2**63 - 1:
        raise InvalidRecommendation("Invalid preference revision")
    if not isinstance(wardrobe, Mapping) or set(wardrobe) != {
            "preferred_colors", "preferred_styles"}:
        raise InvalidRecommendation("Invalid saved wardrobe preferences")

    validated = {}
    for key in ("preferred_colors", "preferred_styles"):
        values = wardrobe[key]
        if not isinstance(values, list) or len(values) > 50:
            raise InvalidRecommendation("Invalid saved wardrobe preferences")
        seen = set()
        unique = []
        for value in values:
            if (type(value) is not str or not 1 <= len(value) <= 100
                    or not value.strip() or "\x00" in value):
                raise InvalidRecommendation("Invalid saved wardrobe preferences")
            try:
                value.encode("utf-8")
            except UnicodeEncodeError:
                raise InvalidRecommendation("Invalid saved wardrobe preferences") from None
            folded = value.casefold()
            if folded not in seen:
                seen.add(folded)
                unique.append(value)
        validated[key] = tuple(unique)
    return revision, validated["preferred_colors"], validated["preferred_styles"]


def _garment_style_tags(snapshot) -> dict[str, frozenset[str]]:
    """Validate internal garment tags without adding them to ranker candidates."""
    if (not isinstance(getattr(snapshot, "garments", None), (list, tuple))
            or len(snapshot.garments) > 200):
        raise InvalidRecommendation("Invalid wardrobe style snapshot")
    result = {}
    for garment in snapshot.garments:
        if not isinstance(garment, Mapping):
            raise InvalidRecommendation("Invalid wardrobe style snapshot")
        identifier = garment.get("id")
        tags = garment.get("style_tags", [])
        if (type(identifier) is not str or not _ID.fullmatch(identifier)
                or identifier in result or not isinstance(tags, list) or len(tags) > 10):
            raise InvalidRecommendation("Invalid wardrobe style snapshot")
        validated = set()
        for tag in tags:
            if (type(tag) is not str or not 1 <= len(tag) <= 40 or tag != tag.strip()
                    or any(unicodedata.category(char) in {"Cc", "Cs"} for char in tag)):
                raise InvalidRecommendation("Invalid wardrobe style snapshot")
            try:
                tag.encode("utf-8")
            except UnicodeEncodeError:
                raise InvalidRecommendation("Invalid wardrobe style snapshot") from None
            folded = tag.casefold()
            if folded in validated:
                raise InvalidRecommendation("Invalid wardrobe style snapshot")
            validated.add(folded)
        result[identifier] = frozenset(validated)
    return result


def build_outfit_candidates(snapshot: "WardrobeSnapshot", occasion: str, preferences=None):
    """Build complete, available outfit candidates; return a question if none exist.

    Input is expected to be read from storage using the authenticated owner. This
    function validates rather than infers ownership, and returns display snapshots
    only. It deliberately has no storage or provider dependency.
    """
    if (type(getattr(snapshot, "revision", None)) is not int
            or not 0 <= snapshot.revision <= 2**63 - 1
            or not isinstance(getattr(snapshot, "garments", None), (list, tuple))
            or not isinstance(getattr(snapshot, "outfits", None), (list, tuple))):
        raise InvalidRecommendation("Invalid wardrobe snapshot")
    if type(occasion) is not str or occasion not in _OCCASIONS:
        raise InvalidRecommendation("Unsupported outfit occasion")
    if len(snapshot.garments) > 200 or len(snapshot.outfits) > 100:
        raise InvalidRecommendation("Wardrobe exceeds supported bounds")

    _garment_style_tags(snapshot)
    garments = {}
    for garment in snapshot.garments:
        if not isinstance(garment, Mapping):
            raise InvalidRecommendation("Invalid garment")
        if (set(garment) not in (
                {"id", "name", "category", "color", "occasion", "available"},
                {"id", "name", "category", "color", "occasion", "available", "style_tags"})):
            raise InvalidRecommendation("Invalid garment fields")
        identifier = _text(garment["id"], 64, "garment ID")
        if not _ID.fullmatch(identifier) or identifier in garments:
            raise InvalidRecommendation("Duplicate or invalid garment ID")
        category = garment["category"]
        garment_occasion = garment["occasion"]
        if (type(category) is not str or category not in set(_CATEGORIES.values())
                or type(garment_occasion) is not str
                or garment_occasion not in (*_OCCASIONS, "any")):
            raise InvalidRecommendation("Invalid garment category or occasion")
        if type(garment["available"]) is not bool:
            raise InvalidRecommendation("Invalid garment availability")
        garments[identifier] = {
            "id": identifier,
            "name": _text(garment["name"], 80, "garment name"),
            "category": category,
            "color": _text(garment["color"], 40, "garment color"),
            "occasion": garment_occasion,
            "available": garment["available"],
        }

    outfits = set()
    candidates = []
    for outfit in snapshot.outfits:
        if not isinstance(outfit, Mapping) or set(outfit) != {"id", "name", "items"}:
            raise InvalidRecommendation("Invalid outfit")
        identifier = _text(outfit["id"], 64, "outfit ID")
        if not _ID.fullmatch(identifier) or identifier in outfits:
            raise InvalidRecommendation("Duplicate or invalid outfit ID")
        outfits.add(identifier)
        name = _text(outfit["name"], 80, "outfit name")
        selections = outfit["items"]
        if (not isinstance(selections, Mapping) or not selections
                or any(type(slot) is not str for slot in selections)
                or not set(selections) <= _SLOTS):
            raise InvalidRecommendation("Invalid outfit slots")
        if (selections.get("onePiece") and ("top" in selections or "bottom" in selections)):
            raise InvalidRecommendation("One-piece outfit cannot also include separates")
        if not selections.get("onePiece") and not (selections.get("top") and selections.get("bottom")):
            raise InvalidRecommendation("Outfit must contain a one-piece or top and bottom")
        if not selections.get("shoes"):
            raise InvalidRecommendation("Outfit must contain shoes")

        resolved = []
        garment_ids = []
        eligible = True
        for slot, garment_id in selections.items():
            garment_id = _text(garment_id, 64, "garment reference")
            if not _ID.fullmatch(garment_id):
                raise InvalidRecommendation("Invalid garment reference")
            garment_ids.append(garment_id)
            garment = garments.get(garment_id)
            if garment is None or garment["category"] != _CATEGORIES[slot]:
                raise InvalidRecommendation("Outfit contains an unknown or mismatched garment")
            if not garment["available"] or garment["occasion"] not in (occasion, "any"):
                eligible = False
            resolved.append(OutfitPiece(slot, garment_id, garment["name"], garment["color"]))
        if len(set(garment_ids)) != len(garment_ids):
            raise InvalidRecommendation("A garment cannot fill multiple outfit slots")
        if eligible:
            candidates.append(OutfitCandidate(identifier, name, tuple(resolved)))

    if len(candidates) > MAX_CANDIDATES:
        raise InvalidRecommendation("Too many outfit candidates")
    preference_revision = None
    preferred_colors = ()
    provenance = "Not personalized: no saved preference snapshot was supplied."
    if preferences is not None:
        preference_revision, preferred_colors = _saved_color_preferences(preferences)
        if preferred_colors:
            wanted = {color.casefold() for color in preferred_colors}

            def score(candidate):
                # Count each distinct saved color once per outfit, regardless
                # of how many garments in the outfit share that color.
                garment_colors = {piece.color.casefold() for piece in candidate.items}
                return len(wanted & garment_colors)

            # Python's stable sort retains source-wardrobe order for equal
            # color-match counts.
            candidates.sort(key=score, reverse=True)
            provenance = (
                "Ranked by exact case-insensitive matches to saved preferred colors."
            )
        else:
            provenance = "Not personalized: saved preferred colors are empty."

    candidate_set = OutfitCandidateSet(
        snapshot.revision, occasion, tuple(candidates), preference_revision, provenance,
        tuple(preferred_colors),
    )
    if not candidates:
        return MissingOutfitContext(
            "clarification",
            f"Your account wardrobe has no complete available {occasion} outfit. Add suitable items or mark them available, then try again.",
        )
    return candidate_set


def validate_outfit_selection(candidate_set: OutfitCandidateSet, selection: Mapping) -> OutfitRecommendation:
    """Accept only a small ranking of IDs present in the exact offered snapshot."""
    if not isinstance(candidate_set, OutfitCandidateSet):
        raise InvalidRecommendation("Invalid candidate set")
    expected_fields = {"wardrobe_revision", "candidate_ids"}
    if candidate_set.preference_revision is not None:
        expected_fields.add("preference_revision")
    if (not isinstance(selection, Mapping) or set(selection) != expected_fields):
        raise InvalidRecommendation("Invalid recommendation fields")
    revision = selection["wardrobe_revision"]
    if type(revision) is not int or revision != candidate_set.wardrobe_revision:
        raise InvalidRecommendation("Wardrobe revision changed; rebuild candidates")
    preference_revision = candidate_set.preference_revision
    if preference_revision is not None:
        supplied_preference_revision = selection["preference_revision"]
        if (type(supplied_preference_revision) is not int
                or supplied_preference_revision != preference_revision):
            raise InvalidRecommendation("Preferences changed; rebuild candidates")
    candidate_ids = selection["candidate_ids"]
    if (not isinstance(candidate_ids, list) or not 1 <= len(candidate_ids) <= MAX_RECOMMENDATIONS
            or any(type(identifier) is not str for identifier in candidate_ids)
            or len(set(candidate_ids)) != len(candidate_ids)):
        raise InvalidRecommendation("Recommendation must contain one to three unique candidates")
    available = {candidate.id: candidate for candidate in candidate_set.candidates}
    if any(identifier not in available for identifier in candidate_ids):
        raise InvalidRecommendation("Recommendation references an unoffered outfit")
    return OutfitRecommendation(
        revision,
        tuple(available[identifier] for identifier in candidate_ids),
        preference_revision,
        candidate_set.provenance,
    )


def rank_selected_outfits_by_styles(recommendation: OutfitRecommendation,
                                   wardrobe_snapshot: "WardrobeSnapshot",
                                   preferences) -> OutfitRecommendation:
    """Apply saved exact style matches *after* validating provider-selected IDs.

    This operates on the selected shortlist only. Style tags and preferred styles
    remain outside OutfitCandidateSet, so neither candidate order nor provider
    request data can reveal them. Python's stable sort preserves provider order
    for ties; empty preferences or untagged wardrobes preserve it exactly.
    """
    if not isinstance(recommendation, OutfitRecommendation):
        raise InvalidRecommendation("Invalid validated outfit selection")
    if preferences is None:
        return recommendation
    revision, _colors, preferred_styles = _saved_wardrobe_preferences(preferences)
    if (recommendation.preference_revision is not None
            and recommendation.preference_revision != revision):
        raise InvalidRecommendation("Preferences changed; rebuild candidates")
    if type(getattr(wardrobe_snapshot, "revision", None)) is not int:
        raise InvalidRecommendation("Invalid wardrobe style snapshot")
    if wardrobe_snapshot.revision != recommendation.wardrobe_revision:
        raise InvalidRecommendation("Wardrobe changed; rebuild candidates")
    if not preferred_styles or not recommendation.candidates:
        return recommendation

    tags_by_garment = _garment_style_tags(wardrobe_snapshot)
    wanted = {style.casefold() for style in preferred_styles}
    scores = {}
    for candidate in recommendation.candidates:
        candidate_tags = set()
        for piece in candidate.items:
            tags = tags_by_garment.get(piece.id)
            if tags is None:
                raise InvalidRecommendation("Selected outfit references an unknown garment")
            candidate_tags.update(tags)
        scores[candidate.id] = len(wanted & candidate_tags)

    return replace(recommendation, candidates=tuple(
        sorted(recommendation.candidates, key=lambda candidate: scores[candidate.id], reverse=True)))
