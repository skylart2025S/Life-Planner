"""Pure contract tests for owner-recipe snapshot construction and history encoding."""

import unittest
from dataclasses import replace
from datetime import datetime, timezone

from life_planner.planning import Change, MealSnapshot, MealSnapshotIngredient, PlanItem
from life_planner.storage import (
    MealCandidateContext, PantrySnapshot, PreferencesSnapshot, RecipeCatalogSnapshot,
    PostgresPlanner, _decode_changes, _decode_meal_snapshot, _encode_changes,
    _encode_meal_snapshot,
)


def recipe_context(*, allergies=(), recipe_revision=7, pantry_revision=4,
                   preferences_revision=3, pantry=None):
    recipe = {"id": "rice_bowl", "name": "Rice and beans",
              "ingredients": [{"id": "rice", "name": "Rice"},
                              {"id": "beans", "name": "Beans"}],
              "cuisine": "Latin", "dietary_tags": ["vegan"]}
    return MealCandidateContext(
        PantrySnapshot(pantry_revision, tuple(pantry or recipe["ingredients"])),
        PreferencesSnapshot(preferences_revision, {
            "dietary_restrictions": [], "allergies": list(allergies),
            "avoided_ingredients": [], "preferred_cuisines": []},
            {"preferred_colors": [], "preferred_styles": []}),
        RecipeCatalogSnapshot(recipe_revision, (recipe,)),
    )


class MealAttachmentStorageContractTests(unittest.TestCase):
    def test_builds_snapshot_from_exact_current_recipe_facts_and_catalog_revisions(self):
        snapshot = PostgresPlanner._build_meal_snapshot(recipe_context(), "rice_bowl")
        self.assertEqual(MealSnapshot(
            recipe_id="rice_bowl", recipe_revision=7, recipe_source_revision=7,
            name="Rice and beans",
            ingredients=(MealSnapshotIngredient("rice", "Rice"),
                        MealSnapshotIngredient("beans", "Beans")),
            cuisine="Latin", dietary_tags=("vegan",)), snapshot)

    def test_unknown_recipe_incomplete_pantry_and_allergy_uncertainty_fail_closed(self):
        cases = (
            (recipe_context(), "foreign_recipe"),
            (recipe_context(pantry=[{"id": "rice", "name": "Rice"}]), "rice_bowl"),
            (recipe_context(allergies=("beans",)), "rice_bowl"),
        )
        for context, recipe_id in cases:
            with self.subTest(recipe_id=recipe_id, context=context), self.assertRaises(ValueError):
                PostgresPlanner._build_meal_snapshot(context, recipe_id)

    def test_snapshot_round_trip_is_strict_and_changes_keep_snapshot_for_undo(self):
        snapshot = PostgresPlanner._build_meal_snapshot(recipe_context(), "rice_bowl")
        encoded = _encode_meal_snapshot(snapshot)
        self.assertEqual(snapshot, _decode_meal_snapshot(encoded))
        item = PlanItem("lunch", "owner-a", "Lunch", "meal",
                        datetime(2026, 12, 12, 17, tzinfo=timezone.utc),
                        datetime(2026, 12, 12, 18, tzinfo=timezone.utc),
                        meal_snapshot=snapshot)
        moved = replace(item, start=datetime(2026, 12, 12, 18, tzinfo=timezone.utc),
                        end=datetime(2026, 12, 12, 19, tzinfo=timezone.utc))
        changes = (Change(item, moved),)
        decoded = _decode_changes(_encode_changes(changes), owner="owner-a")
        self.assertEqual(changes, decoded)
        inverse = Change(moved, item)
        self.assertEqual(snapshot, inverse.after.meal_snapshot)

    def test_decoder_rejects_unexpected_or_ambiguous_snapshot_facts(self):
        snapshot = _encode_meal_snapshot(
            PostgresPlanner._build_meal_snapshot(recipe_context(), "rice_bowl"))
        bad_values = (
            {**snapshot, "client_verified": True},
            {**snapshot, "recipe_revision": True},
            {**snapshot, "ingredients": [snapshot["ingredients"][0],
                                         snapshot["ingredients"][0]]},
            {**snapshot, "dietary_tags": ["vegan", " Vegan "]},
        )
        for value in bad_values:
            with self.subTest(value=value), self.assertRaises(ValueError):
                _decode_meal_snapshot(value)


if __name__ == "__main__":
    unittest.main()
