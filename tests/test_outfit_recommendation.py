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


def preferences(revision=4, colors=(), styles=()):
    return SimpleNamespace(
        revision=revision,
        wardrobe={"preferred_colors": list(colors), "preferred_styles": list(styles)},
    )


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

    def test_saved_colors_rank_exact_case_insensitive_matches_stably(self):
        source = wardrobe()
        before = deepcopy(source)
        result = build_outfit_candidates(source, "casual", preferences(12, ["WHITE", "BLUE"]))

        # Casual has both a blue top and blue jeans, but blue is only one
        # distinct preference; its white shoes supply the second match.
        self.assertEqual(["casual"], [candidate.id for candidate in result.candidates])
        self.assertEqual(7, result.wardrobe_revision)
        self.assertEqual(12, result.preference_revision)
        self.assertIn("exact case-insensitive matches", result.provenance)
        self.assertEqual(before, source, "ranking must preserve the supplied wardrobe snapshot")
        self.assertEqual("Blue shirt", result.candidates[0].items[0].name)

    def test_duplicate_saved_colors_and_duplicate_garment_colors_do_not_inflate_score(self):
        source = wardrobe()
        garments = tuple(
            dict(garment, occasion="any") if garment["id"] in {"pants", "shoes"} else garment
            for garment in source.garments
        )
        source = SimpleNamespace(revision=source.revision, garments=garments, outfits=source.outfits[:2])
        result = build_outfit_candidates(source, "casual", preferences(9, ["blue", "BLUE"]))

        # Both outfits contain blue. The casual outfit has two blue garments,
        # but repeated preference or garment values cannot multiply one match.
        self.assertEqual(["office", "casual"], [candidate.id for candidate in result.candidates])

    def test_matching_is_exact_not_substring(self):
        source = wardrobe()
        garments = [dict(garment, occasion="any") if garment["id"] in {"pants", "shoes"} else garment
                    for garment in source.garments]
        garments.append({"id": "dark-shirt", "name": "Dark blue shirt", "category": "top",
                         "color": "darkblue", "occasion": "any", "available": True})
        outfits = (
            {"id": "partial", "name": "Partial color", "items": {"top": "dark-shirt", "bottom": "pants", "shoes": "shoes"}},
            {"id": "exact", "name": "Exact color", "items": {"top": "shirt", "bottom": "pants", "shoes": "shoes"}},
        )
        source = SimpleNamespace(revision=source.revision, garments=tuple(garments), outfits=outfits)

        result = build_outfit_candidates(source, "casual", preferences(2, ["blue"]))

        self.assertEqual(["exact", "partial"], [candidate.id for candidate in result.candidates])

    def test_no_saved_preferences_and_empty_saved_colors_are_truthfully_unpersonalized(self):
        source = wardrobe()
        absent = build_outfit_candidates(source, "casual")
        empty = build_outfit_candidates(source, "casual", preferences(15))

        self.assertEqual(["casual"], [candidate.id for candidate in absent.candidates])
        self.assertEqual(["casual"], [candidate.id for candidate in empty.candidates])
        self.assertIsNone(absent.preference_revision)
        self.assertEqual(15, empty.preference_revision)
        self.assertIn("no saved preference snapshot", absent.provenance)
        self.assertIn("preferred colors are empty", empty.provenance)

    def test_styles_are_validated_but_do_not_affect_color_ranking(self):
        source = wardrobe()
        garments = tuple(
            dict(garment, occasion="any") if garment["id"] in {"pants", "shoes"} else garment
            for garment in source.garments
        )
        source = SimpleNamespace(revision=source.revision, garments=garments, outfits=source.outfits[:2])
        no_style = build_outfit_candidates(source, "casual", preferences(3, [], []))
        style_only = build_outfit_candidates(source, "casual", preferences(3, [], ["white"]))

        self.assertEqual([candidate.id for candidate in no_style.candidates],
                         [candidate.id for candidate in style_only.candidates])
        self.assertEqual(no_style.provenance, style_only.provenance)

    def test_preference_revision_is_required_and_bound_on_selection(self):
        result = build_outfit_candidates(wardrobe(), "casual", preferences(21, ["blue"]))
        for selection in (
            {"wardrobe_revision": 7, "candidate_ids": ["casual"]},
            {"wardrobe_revision": 7, "preference_revision": 22, "candidate_ids": ["casual"]},
            {"wardrobe_revision": 7, "preference_revision": True, "candidate_ids": ["casual"]},
        ):
            with self.subTest(selection=selection), self.assertRaises(InvalidRecommendation):
                validate_outfit_selection(result, selection)

        selected = validate_outfit_selection(
            result,
            {"wardrobe_revision": 7, "preference_revision": 21, "candidate_ids": ["casual"]},
        )
        self.assertEqual(21, selected.preference_revision)
        self.assertEqual(result.provenance, selected.provenance)
        self.assertEqual((result.candidates[0],), selected.candidates)

    def test_malformed_preference_snapshot_and_revision_fail_closed(self):
        valid_wardrobe = {"preferred_colors": ["blue"], "preferred_styles": []}
        malformed = (
            SimpleNamespace(revision=True, wardrobe=valid_wardrobe),
            SimpleNamespace(revision=-1, wardrobe=valid_wardrobe),
            SimpleNamespace(revision=1.0, wardrobe=valid_wardrobe),
            SimpleNamespace(revision=2, wardrobe={"preferred_colors": [" "], "preferred_styles": []}),
            SimpleNamespace(revision=2, wardrobe={"preferred_colors": [None], "preferred_styles": []}),
            SimpleNamespace(revision=2, wardrobe={"preferred_colors": "blue", "preferred_styles": []}),
            SimpleNamespace(revision=2, wardrobe={"preferred_colors": [], "preferred_styles": ["\x00"]}),
            SimpleNamespace(revision=2, wardrobe={"preferred_colors": [], "preferred_styles": [], "extra": []}),
        )
        for preference_snapshot in malformed:
            with self.subTest(preference_snapshot=preference_snapshot), self.assertRaises(InvalidRecommendation):
                build_outfit_candidates(wardrobe(), "casual", preference_snapshot)

    def test_empty_eligible_wardrobe_returns_question_without_provider_or_storage(self):
        source = wardrobe()
        empty = SimpleNamespace(revision=source.revision, garments=source.garments, outfits=())
        before = deepcopy(empty)
        result = build_outfit_candidates(empty, "work")
        self.assertIsInstance(result, MissingOutfitContext)
        self.assertEqual("clarification", result.type)
        self.assertIn("no complete available work outfit", result.question)
        self.assertEqual(before, empty)

    def test_empty_eligible_wardrobe_keeps_existing_clarification_with_preferences(self):
        source = wardrobe()
        empty = SimpleNamespace(revision=source.revision, garments=source.garments, outfits=())
        result = build_outfit_candidates(empty, "work", preferences(6, ["blue"]))

        self.assertIsInstance(result, MissingOutfitContext)
        self.assertEqual("clarification", result.type)
        self.assertIn("no complete available work outfit", result.question)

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

    def test_preference_ranking_still_filters_unavailable_and_wrong_occasion_items(self):
        result = build_outfit_candidates(wardrobe(), "work", preferences(8, ["blue", "tan"]))

        self.assertEqual(["office"], [candidate.id for candidate in result.candidates])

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
