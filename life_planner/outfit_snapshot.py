"""Immutable, revision-bound snapshots of selected owned wardrobe outfits.

The caller must obtain ``WardrobeSnapshot`` through the authenticated
owner-scoped storage boundary. This module validates the requested outfit
against the same wardrobe revision and copies only validated stored values;
it has no persistence, provider, or planning side effects.
"""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from life_planner.outfit_recommendation import (
    InvalidRecommendation,
    MissingOutfitContext,
    build_outfit_candidates,
    validate_outfit_selection,
)

if TYPE_CHECKING:
    from life_planner.storage import WardrobeSnapshot


_CATEGORY_FOR_SLOT = {
    "top": "top",
    "bottom": "bottom",
    "onePiece": "one-piece",
    "shoes": "shoes",
    "layer": "layer",
}


@dataclass(frozen=True)
class OutfitSnapshotPiece:
    """Immutable stored garment fields for one outfit slot."""

    slot: str
    garment_id: str
    name: str
    category: str
    color: str


@dataclass(frozen=True)
class OutfitSnapshot:
    """A selected outfit copied from one exact wardrobe revision."""

    wardrobe_revision: int
    occasion: str
    outfit_id: str
    name: str
    items: tuple[OutfitSnapshotPiece, ...]


def build_outfit_snapshot(
    snapshot: "WardrobeSnapshot",
    outfit_id: str,
    occasion: str,
    expected_wardrobe_revision: int,
) -> OutfitSnapshot:
    """Return an immutable snapshot for an eligible stored outfit.

    ``snapshot`` must already be owner-scoped by the caller. A stale wardrobe,
    malformed source, missing outfit, or outfit excluded for availability or
    occasion fails closed with ``InvalidRecommendation``. No labels or garment
    data are inferred or synthesized.
    """
    if (type(expected_wardrobe_revision) is not int
            or expected_wardrobe_revision < 0
            or type(getattr(snapshot, "revision", None)) is not int
            or snapshot.revision != expected_wardrobe_revision):
        raise InvalidRecommendation("Wardrobe revision changed; reload before snapshotting")

    candidate_set = build_outfit_candidates(snapshot, occasion)
    if isinstance(candidate_set, MissingOutfitContext):
        raise InvalidRecommendation(candidate_set.question)

    # Route the chosen ID through the same strict candidate selection validator
    # used for future AI ranking, binding it to the exact advertised revision.
    recommendation = validate_outfit_selection(
        candidate_set,
        {"wardrobe_revision": expected_wardrobe_revision, "candidate_ids": [outfit_id]},
    )
    candidate = recommendation.candidates[0]
    pieces = tuple(
        OutfitSnapshotPiece(
            slot=piece.slot,
            garment_id=piece.id,
            name=piece.name,
            category=_CATEGORY_FOR_SLOT[piece.slot],
            color=piece.color,
        )
        for piece in candidate.items
    )
    return OutfitSnapshot(
        wardrobe_revision=recommendation.wardrobe_revision,
        occasion=occasion,
        outfit_id=candidate.id,
        name=candidate.name,
        items=pieces,
    )
