"""Offline trust-boundary tests for future account-wardrobe outfit ranking."""

from copy import deepcopy
from types import SimpleNamespace
import unittest

from life_planner.outfit_recommendation import (
    InvalidRecommendation,
    MissingOutfitContext,
    build_outfit_candidates,
    validate_outfit_selection,
)


def wardrobe(revision=7):
    garments = (
        {"id": "shirt", "name": "Blue shirt", "category": "top", "color": "blue",
         "occasion": "any", "available": True},
        {"id": "pants", "name": "Black trousers", "category": "bottom", "color": "black",
         "occasion": "work", "available": True},
        {"id": "jeans", "name": "Blue jeans", "category": "bottom", "color": "blue",
         "occasion": "casual", "available": True},
        {"id": "shoes", "name": "Work shoes", "category": "shoes", "color": "black",
         "occasion": "work", "available": True},
        {"id": "sneakers", "name": "Casual sneakers", "category": "shoes", "color": "white",
         "occasion": "casual", "available": True},
        {"id": "coat", "name": "Unavailable coat", "category": "layer", "color": "tan",
         "occasion": "any", "available": False},
    )
    outfits = (
        {"id": "office", "name": "Office", "items": {"top": "shirt", "bottom": "pants", "shoes": "shoes"}},
        {"id": "casual", "name": "Casual", "items": {"top": "shirt", "bottom": "jeans", "shoes": "sneakers"}},
        {"id": "coat-look", "name": "Coat look", "items": {"top": "shirt", "bottom": "pants", "shoes": "shoes", "layer": "coat"}},
    )
    return SimpleNamespace(revision=revision, garments=garments, outfits=outfits)


class OutfitRecommendationTests(unittest.TestCase):
    def test_candidates_are_deterministic_available_and_occasion_grounded(self):
        source = wardrobe()
        before = deepcopy(source)
        result = build_outfit_candidates(source, "work")
        self.assertEqual(["office"], [candidate.id for candidate in result.candidates])
        self.assertEqual(7, result.wardrobe_revision)
        self.assertEqual("Black trousers", result.candidates[0].items[1].name)
        self.assertEqual(before, source, "candidate creation must not mutate account data")
        with self.assertRaises(AttributeError):
            result.candidates[0].items[0].name = "invented"
        self.assertEqual(result, build_outfit_candidates(source, "work"))

    def test_casual_filter_excludes_work_only_garments(self):
        result = build_outfit_candidates(wardrobe(), "casual")
        self.assertEqual(["casual"], [candidate.id for candidate in result.candidates])

    def test_empty_eligible_wardrobe_returns_question_without_provider_or_storage(self):
        source = wardrobe()
        empty = SimpleNamespace(revision=source.revision, garments=source.garments, outfits=())
        before = deepcopy(empty)
        result = build_outfit_candidates(empty, "work")
        self.assertIsInstance(result, MissingOutfitContext)
        self.assertEqual("clarification", result.type)
        self.assertIn("no complete available work outfit", result.question)
        self.assertEqual(before, empty)

    def test_candidate_count_is_bounded(self):
        source = wardrobe()
        many = SimpleNamespace(revision=source.revision, garments=source.garments,
                               outfits=source.outfits * 34)
        with self.assertRaises(InvalidRecommendation):
            build_outfit_candidates(many, "work")

    def test_snapshot_rejects_bad_references_duplicate_ids_and_bad_slots(self):
        source = wardrobe()
        broken = dict(source.outfits[0], items={"top": "not-owned", "bottom": "pants", "shoes": "shoes"})
        with self.assertRaises(InvalidRecommendation):
            build_outfit_candidates(SimpleNamespace(revision=7, garments=source.garments,
                                                    outfits=(broken,)), "work")
        duplicate = SimpleNamespace(revision=7, garments=source.garments,
                                    outfits=(source.outfits[0], source.outfits[0]))
        with self.assertRaises(InvalidRecommendation):
            build_outfit_candidates(duplicate, "work")
        malformed = dict(source.outfits[0], items={"top": [], "bottom": "pants", "shoes": "shoes"})
        with self.assertRaises(InvalidRecommendation):
            build_outfit_candidates(SimpleNamespace(revision=7, garments=source.garments,
                                                    outfits=(malformed,)), "work")

    def test_unsupported_or_malformed_occasion_is_rejected(self):
        for occasion in ("formal", [], None):
            with self.subTest(occasion=occasion), self.assertRaises(InvalidRecommendation):
                build_outfit_candidates(wardrobe(), occasion)

    def test_valid_rank_is_resolved_to_exact_snapshot_and_order(self):
        result = build_outfit_candidates(wardrobe(), "work")
        selected = validate_outfit_selection(result, {"wardrobe_revision": 7,
                                                       "candidate_ids": ["office"]})
        self.assertEqual(7, selected.wardrobe_revision)
        self.assertEqual(result.candidates, selected.candidates)

    def test_stale_or_unoffered_ids_fail_closed(self):
        result = build_outfit_candidates(wardrobe(), "work")
        for selection in (
            {"wardrobe_revision": 8, "candidate_ids": ["office"]},
            {"wardrobe_revision": 7, "candidate_ids": ["not-offered"]},
        ):
            with self.subTest(selection=selection), self.assertRaises(InvalidRecommendation):
                validate_outfit_selection(result, selection)

    def test_duplicate_empty_excess_or_malformed_selection_fails_closed(self):
        result = build_outfit_candidates(wardrobe(), "work")
        selections = (
            {"wardrobe_revision": 7, "candidate_ids": ["office", "office"]},
            {"wardrobe_revision": 7, "candidate_ids": []},
            {"wardrobe_revision": 7, "candidate_ids": ["office"] * 4},
            {"wardrobe_revision": 7, "candidate_ids": ["office"], "reason": "free text"},
            {"wardrobe_revision": True, "candidate_ids": ["office"]},
        )
        for selection in selections:
            with self.subTest(selection=selection), self.assertRaises(InvalidRecommendation):
                validate_outfit_selection(result, selection)


if __name__ == "__main__":
    unittest.main()
