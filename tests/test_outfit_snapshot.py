"""Offline tests for immutable, revision-bound outfit snapshots."""

from copy import deepcopy
from types import SimpleNamespace
import unittest

from life_planner.outfit_recommendation import InvalidRecommendation
from life_planner.outfit_snapshot import OutfitSnapshot, build_outfit_snapshot


def wardrobe(revision=12):
    garments = (
        {"id": "top-1", "name": "Blue shirt", "category": "top", "color": "blue",
         "occasion": "any", "available": True},
        {"id": "bottom-1", "name": "Black trousers", "category": "bottom", "color": "black",
         "occasion": "work", "available": True},
        {"id": "shoe-1", "name": "Leather shoes", "category": "shoes", "color": "brown",
         "occasion": "any", "available": True},
        {"id": "dress-1", "name": "Green dress", "category": "one-piece", "color": "green",
         "occasion": "casual", "available": True},
        {"id": "shoe-2", "name": "White sneakers", "category": "shoes", "color": "white",
         "occasion": "casual", "available": True},
        {"id": "coat-1", "name": "Unavailable coat", "category": "layer", "color": "tan",
         "occasion": "any", "available": False},
        {"id": "work-only-top", "name": "Uniform shirt", "category": "top", "color": "navy",
         "occasion": "work", "available": True},
    )
    outfits = (
        {"id": "office", "name": "Office set", "items": {"top": "top-1", "bottom": "bottom-1",
                                                              "shoes": "shoe-1"}},
        {"id": "dress-look", "name": "Garden dress", "items": {"onePiece": "dress-1",
                                                                      "shoes": "shoe-2"}},
        {"id": "coat-look", "name": "Coat set", "items": {"top": "top-1", "bottom": "bottom-1",
                                                             "shoes": "shoe-1", "layer": "coat-1"}},
        {"id": "uniform", "name": "Work uniform", "items": {"top": "work-only-top",
                                                               "bottom": "bottom-1",
                                                               "shoes": "shoe-1"}},
    )
    return SimpleNamespace(revision=revision, garments=garments, outfits=outfits)


class OutfitSnapshotTests(unittest.TestCase):
    def test_separates_snapshot_contains_exact_stored_fields_and_is_immutable(self):
        source = wardrobe()
        before = deepcopy(source)

        result = build_outfit_snapshot(source, "office", "work", 12)

        self.assertIsInstance(result, OutfitSnapshot)
        self.assertEqual((12, "work", "office", "Office set"),
                         (result.wardrobe_revision, result.occasion, result.outfit_id, result.name))
        self.assertEqual(
            (
                ("top", "top-1", "Blue shirt", "top", "blue"),
                ("bottom", "bottom-1", "Black trousers", "bottom", "black"),
                ("shoes", "shoe-1", "Leather shoes", "shoes", "brown"),
            ),
            tuple((item.slot, item.garment_id, item.name, item.category, item.color)
                  for item in result.items),
        )
        self.assertEqual(before, source, "snapshot builder must not mutate source data")
        with self.assertRaises(AttributeError):
            result.name = "invented outfit"
        with self.assertRaises(AttributeError):
            result.items[0].name = "invented garment"
        with self.assertRaises(TypeError):
            result.items[0]["name"] = "invented garment"

    def test_one_piece_snapshot_is_supported(self):
        result = build_outfit_snapshot(wardrobe(), "dress-look", "casual", 12)
        self.assertEqual("Garden dress", result.name)
        self.assertEqual(("onePiece", "dress-1", "Green dress", "one-piece", "green"),
                         (result.items[0].slot, result.items[0].garment_id,
                          result.items[0].name, result.items[0].category,
                          result.items[0].color))

    def test_stale_revision_fails_closed(self):
        for expected in (11, 13, True, -1):
            with self.subTest(expected=expected), self.assertRaises(InvalidRecommendation):
                build_outfit_snapshot(wardrobe(), "office", "work", expected)

    def test_unknown_outfit_fails_closed(self):
        with self.assertRaises(InvalidRecommendation):
            build_outfit_snapshot(wardrobe(), "not-owned", "work", 12)

    def test_unavailable_outfit_fails_closed(self):
        with self.assertRaises(InvalidRecommendation):
            build_outfit_snapshot(wardrobe(), "coat-look", "work", 12)

    def test_wrong_occasion_outfit_fails_closed(self):
        with self.assertRaises(InvalidRecommendation):
            build_outfit_snapshot(wardrobe(), "uniform", "casual", 12)

    def test_malformed_wardrobe_fails_closed(self):
        source = wardrobe()
        malformed = dict(source.outfits[0], items={"top": "absent", "bottom": "bottom-1",
                                                  "shoes": "shoe-1"})
        bad_source = SimpleNamespace(revision=12, garments=source.garments, outfits=(malformed,))
        with self.assertRaises(InvalidRecommendation):
            build_outfit_snapshot(bad_source, "office", "work", 12)

    def test_revision_is_checked_before_occasion_or_outfit_lookup(self):
        with self.assertRaises(InvalidRecommendation):
            build_outfit_snapshot(wardrobe(), "not-owned", "unsupported", 11)


if __name__ == "__main__":
    unittest.main()
