"""Account-owned unverified recipes and deterministic meal candidates."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import unittest
from unittest.mock import call, patch
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from test_wardrobe_api import LocalASGIClient
from test_auth import ISSUER, SignedIdentityFixture


class RecipeASGIClient(LocalASGIClient):
    """Local ASGI test client with the POST verb used by recipe routes."""

    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)


RICE_RECIPE = {
    "id": "rice_bowl",
    "name": "Simple rice bowl",
    "ingredients": [{"id": "rice", "name": "Rice"},
                    {"id": "beans", "name": "Beans"}],
    "cuisine": "Latin",
    "dietary_tags": ["vegan"],
}
PANTRY = [
    {"id": "rice", "name": "Rice"},
    {"id": "beans", "name": "Beans"},
]
MEAL_PREFERENCES = {
    "dietary_restrictions": [], "allergies": [],
    "avoided_ingredients": [], "preferred_cuisines": [],
}
EMPTY_WARDROBE_PREFERENCES = {"preferred_colors": [], "preferred_styles": []}


class RecipeModelTests(unittest.TestCase):
    def test_accepts_owner_entered_recipe_shape_and_empty_collection(self):
        from apps.api.models import RecipesPutRequest

        request = RecipesPutRequest.model_validate({"expected_revision": 0,
                                                    "recipes": [RICE_RECIPE]})
        self.assertEqual(RICE_RECIPE, request.recipes[0].model_dump())
        self.assertEqual([], RecipesPutRequest.model_validate({"expected_revision": 0,
                                                               "recipes": []}).recipes)

    def test_rejects_unknown_coerced_unbounded_and_ambiguous_data(self):
        from apps.api.models import RecipesPutRequest

        bad_requests = [
            {"expected_revision": True, "recipes": []},
            {"expected_revision": 0, "recipes": [], "owner_id": "bob"},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "source_url": "https://example.test"}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "id": "bad/id"}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "name": " "}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "name": " Bowl\nname"}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "cuisine": "Latin "}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE,
                "ingredients": [{"id": "rice", "name": "Rice"}, {"id": "rice", "name": "Rice"}]}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE,
                "ingredients": [{"id": "rice", "name": "Rice"}, {"id": "other", "name": "RICE"}]}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "dietary_tags": ["Vegan", " vegan "]}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "dietary_tags": [""]}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "ingredients": []}]},
            {"expected_revision": 0, "recipes": [{**RICE_RECIPE, "ingredients": [
                {"id": str(i), "name": f"ingredient {i}"} for i in range(51)
            ]}]},
            {"expected_revision": 0, "recipes": [RICE_RECIPE, RICE_RECIPE]},
            {"expected_revision": 0, "recipes": [RICE_RECIPE, {
                "id": "another_recipe", "name": "Another bowl",
                "ingredients": [{"id": "beans", "name": "Bean"}],
                "cuisine": None, "dietary_tags": []}]},
        ]
        for payload in bad_requests:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                RecipesPutRequest.model_validate(payload)

    def test_rejects_catalog_over_500_distinct_ingredients(self):
        from apps.api.models import RecipesPutRequest

        recipes = []
        for recipe_index in range(11):
            ingredients = [{"id": f"i{recipe_index}_{index}",
                            "name": f"Ingredient {recipe_index} {index}"}
                           for index in range(50)]
            recipes.append({"id": f"r{recipe_index}", "name": f"Recipe {recipe_index}",
                            "ingredients": ingredients, "cuisine": None, "dietary_tags": []})
        with self.assertRaises(ValueError):
            RecipesPutRequest.model_validate({"expected_revision": 0, "recipes": recipes})


class RecipeRouteTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.storage import (MealCandidateContext, PantrySnapshot,
                                          PreferencesSnapshot, RecipeCatalogSnapshot)

        self.owner = derive_owner(ISSUER, "alice")
        self.app = create_app(self.settings())
        self.client = RecipeASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.empty_recipes = RecipeCatalogSnapshot(0, ())
        self.saved_recipes = RecipeCatalogSnapshot(1, (RICE_RECIPE,))
        self.context = MealCandidateContext(
            PantrySnapshot(1, tuple(PANTRY)),
            PreferencesSnapshot(0, MEAL_PREFERENCES, EMPTY_WARDROBE_PREFERENCES),
            self.saved_recipes,
        )
        self.read_recipes = self.enterContext(patch.object(
            self.app.state.planner, "read_recipes", return_value=self.empty_recipes))
        self.put_recipes = self.enterContext(patch.object(
            self.app.state.planner, "put_recipes", return_value=self.saved_recipes))
        self.read_context = self.enterContext(patch.object(
            self.app.state.planner, "read_meal_candidate_context", return_value=self.context))

    def test_read_defaults_to_empty_and_uses_authenticated_owner(self):
        response = self.client.get("/v1/recipes", headers={**self.headers, "X-User-ID": "bob"})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 0, "recipes": []}, response.json())
        self.read_recipes.assert_called_once_with(self.owner)

    def test_put_replaces_account_recipe_notes_at_expected_revision(self):
        response = self.client.put("/v1/recipes", headers=self.headers,
                                  json={"expected_revision": 0, "recipes": [RICE_RECIPE]})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 1, "recipes": [RICE_RECIPE]}, response.json())
        self.put_recipes.assert_called_once_with(self.owner, 0, [RICE_RECIPE])

    def test_auth_unknown_query_and_body_owner_fail_before_storage(self):
        self.assertEqual(401, self.client.get("/v1/recipes").status_code)
        self.assertEqual(401, self.client.put("/v1/recipes", json={
            "expected_revision": 0, "recipes": []}).status_code)
        self.assertEqual(400, self.client.get("/v1/recipes?owner=bob", headers=self.headers).status_code)
        self.assertEqual(400, self.client.put("/v1/recipes", headers=self.headers,
            json={"expected_revision": 0, "recipes": [], "user_id": "bob"}).status_code)
        self.read_recipes.assert_not_called()
        self.put_recipes.assert_not_called()

    def test_invalid_media_type_payload_and_query_are_safe(self):
        invalid = self.client.put("/v1/recipes", headers=self.headers,
            json={"expected_revision": 0, "recipes": [{**RICE_RECIPE, "owner": "bob"}]})
        self.assertEqual(400, invalid.status_code)
        self.assertEqual("invalid_request", invalid.json()["error"]["code"])
        missing_type = self.client.put("/v1/recipes", headers=self.headers,
            content='{"expected_revision":0,"recipes":[]}')
        self.assertEqual(415, missing_type.status_code)
        query = self.client.put("/v1/recipes?owner=bob", headers=self.headers,
            json={"expected_revision": 0, "recipes": []})
        self.assertEqual(400, query.status_code)
        self.put_recipes.assert_not_called()

    def test_stale_recipe_write_has_sanitized_conflict(self):
        from life_planner.storage import StaleRecipesError
        self.put_recipes.side_effect = StaleRecipesError("private recipe details")
        response = self.client.put("/v1/recipes", headers=self.headers,
            json={"expected_revision": 0, "recipes": [RICE_RECIPE]})
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("recipes_conflict", response.json()["error"]["code"])
        self.assertNotIn("private", response.text.lower())

    def test_candidate_matching_is_deterministic_owner_scoped_and_explicitly_unverified(self):
        payload = {"pantry_revision": 1, "preferences_revision": 0, "recipe_revision": 1}
        first = self.client.post("/v1/recipes/meal-candidates", headers=self.headers, json=payload)
        second = self.client.post("/v1/recipes/meal-candidates", headers=self.headers, json=payload)
        self.assertEqual(200, first.status_code, first.text)
        self.assertEqual(first.json(), second.json())
        self.assertEqual("recommendations", first.json()["type"])
        self.assertEqual({"pantry_revision": 1, "preferences_revision": 0,
                          "recipe_revision": 1, "recipe_source_revision": 1},
                         {key: first.json()[key] for key in (
                             "pantry_revision", "preferences_revision", "recipe_revision",
                             "recipe_source_revision")})
        self.assertEqual([RICE_RECIPE], [{key: candidate[key] for key in RICE_RECIPE}
                                         for candidate in first.json()["candidates"]])
        provenance = first.json()["provenance"].lower()
        self.assertIn("unverified", provenance)
        self.assertIn("not independently verified", provenance)
        self.assertIn("no allergy-safety claim", provenance)
        self.assertIn("without an ai/provider call", provenance)
        self.read_context.assert_has_calls([call(self.owner), call(self.owner)])

    def test_stale_any_context_revision_is_sanitized_and_no_candidate_leaks(self):
        for payload in (
            {"pantry_revision": 0, "preferences_revision": 0, "recipe_revision": 1},
            {"pantry_revision": 1, "preferences_revision": 2, "recipe_revision": 1},
            {"pantry_revision": 1, "preferences_revision": 0, "recipe_revision": 9},
        ):
            response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
                                        json=payload)
            self.assertEqual(409, response.status_code, response.text)
            self.assertEqual("meal_context_changed", response.json()["error"]["code"])
            self.assertNotIn("Simple rice", response.text)
        self.assertEqual(3, self.read_context.call_count, "each stale check reads one atomic account snapshot")
        self.assertTrue(all(item.args == (self.owner,) for item in self.read_context.call_args_list))

    def test_missing_pantry_and_any_saved_allergy_return_clarification_without_candidates(self):
        from life_planner.storage import MealCandidateContext, PantrySnapshot, PreferencesSnapshot
        self.read_context.side_effect = [
            MealCandidateContext(PantrySnapshot(0, ()), self.context.preferences,
                                 self.context.recipes),
            MealCandidateContext(self.context.pantry,
                PreferencesSnapshot(2, {**MEAL_PREFERENCES, "allergies": ["Peanuts"]},
                                    EMPTY_WARDROBE_PREFERENCES), self.context.recipes),
        ]
        response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
            json={"pantry_revision": 0, "preferences_revision": 0, "recipe_revision": 1})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("clarification", response.json()["type"])
        self.assertEqual([], response.json()["candidates"])
        self.assertIn("No pantry is assumed", response.json()["question"])

        response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
            json={"pantry_revision": 1, "preferences_revision": 2, "recipe_revision": 1})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("clarification", response.json()["type"])
        self.assertEqual([], response.json()["candidates"])
        self.assertIn("allergy", response.json()["question"].lower())
        self.assertNotIn("safe", response.json()["question"].lower())

    def test_empty_saved_recipe_library_clarifies_without_trusted_source_language(self):
        from life_planner.storage import MealCandidateContext
        self.read_context.return_value = MealCandidateContext(
            self.context.pantry, self.context.preferences, self.empty_recipes)
        response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
            json={"pantry_revision": 1, "preferences_revision": 0, "recipe_revision": 0})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("clarification", response.json()["type"])
        self.assertEqual([], response.json()["candidates"])
        question = response.json()["question"].lower()
        self.assertIn("saved account recipes", question)
        self.assertNotIn("trusted", question)

    def test_preferences_apply_exact_restrictions_and_avoids(self):
        from life_planner.storage import MealCandidateContext, PreferencesSnapshot
        prefs = {**MEAL_PREFERENCES, "dietary_restrictions": ["vegan"],
                 "avoided_ingredients": ["Beans"], "preferred_cuisines": ["Latin"]}
        self.read_context.return_value = MealCandidateContext(
            self.context.pantry,
            PreferencesSnapshot(3, prefs, EMPTY_WARDROBE_PREFERENCES), self.context.recipes)
        response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
            json={"pantry_revision": 1, "preferences_revision": 3, "recipe_revision": 1})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("clarification", response.json()["type"])
        self.assertEqual([], response.json()["candidates"])

    def test_candidate_request_unknown_or_coerced_revisions_fail_validation(self):
        for payload in (
            {"pantry_revision": True, "preferences_revision": 0, "recipe_revision": 1},
            {"pantry_revision": 1, "preferences_revision": 0, "recipe_revision": 1,
             "recipes": [RICE_RECIPE]},
            {"pantry_revision": -1, "preferences_revision": 0, "recipe_revision": 1},
        ):
            response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers, json=payload)
            self.assertEqual(400, response.status_code)
        self.read_context.assert_not_called()

    def test_storage_failure_is_neutral(self):
        self.read_context.side_effect = psycopg.OperationalError("PRIVATE CONNECTION STRING")
        response = self.client.post("/v1/recipes/meal-candidates", headers=self.headers,
            json={"pantry_revision": 1, "preferences_revision": 0, "recipe_revision": 1})
        self.assertEqual(503, response.status_code, response.text)
        self.assertNotIn("private", response.text.lower())


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class RecipePostgresTests(unittest.TestCase):
    def setUp(self):
        from life_planner.storage import PostgresPlanner, migrate

        self.schema = "lp_recipe_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options +
            f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        migrate(self.dsn)
        self.Planner = PostgresPlanner
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.schema)))

    def test_owner_isolation_restart_durability_and_compare_and_swap(self):
        from life_planner.storage import RecipeCatalogSnapshot, StaleRecipesError, migrate

        self.assertEqual(RecipeCatalogSnapshot(0, ()), self.planner.read_recipes("alice"))
        first = self.planner.put_recipes("alice", 0, [RICE_RECIPE])
        self.assertEqual(RecipeCatalogSnapshot(1, (RICE_RECIPE,)), first)
        self.assertEqual(RecipeCatalogSnapshot(0, ()), self.planner.read_recipes("bob"))
        with self.assertRaises(StaleRecipesError):
            self.planner.put_recipes("alice", 0, [])
        self.assertEqual(first, self.planner.read_recipes("alice"))
        migrate(self.dsn)
        restarted = self.Planner(self.dsn)
        self.assertEqual(first, restarted.read_recipes("alice"))
        second = restarted.put_recipes("alice", 1, [])
        self.assertEqual(2, second.revision)
        self.assertEqual(second, self.planner.read_recipes("alice"))

    def test_concurrent_first_revision_allows_exactly_one_save(self):
        from life_planner.storage import StaleRecipesError

        barrier = Barrier(2)
        def write(value):
            barrier.wait()
            try:
                self.planner.put_recipes("alice", 0, [{**RICE_RECIPE, "name": value}])
                return "saved"
            except StaleRecipesError:
                return "stale"

        with ThreadPoolExecutor(max_workers=2) as executor:
            outcomes = list(executor.map(write, ("Rice one", "Rice two")))
        self.assertCountEqual(["saved", "stale"], outcomes)
        self.assertEqual(1, self.planner.read_recipes("alice").revision)

    def test_database_constraint_rejects_malformed_direct_recipe_write(self):
        invalid = [
            [{"id": "bad/id", "name": "Rice bowl", "ingredients": [
                {"id": "rice", "name": "Rice"}], "cuisine": None, "dietary_tags": []}],
            [{"id": "r", "name": "Rice bowl", "ingredients": [
                {"id": "rice", "name": "Rice"}, {"id": "rice", "name": "Rice"}],
              "cuisine": None, "dietary_tags": []}],
            [{"id": "r", "name": "Rice bowl", "ingredients": [
                {"id": "rice", "name": "Rice"}], "cuisine": None, "dietary_tags": ["vegan", "Vegan"]}],
            [{"id": "r", "name": "Rice bowl", "ingredients": [
                {"id": "rice", "name": "Rice"}], "cuisine": None, "dietary_tags": [], "extra": "x"}],
        ]
        for snapshot in invalid:
            with self.subTest(snapshot=snapshot), self.assertRaises(psycopg.errors.CheckViolation):
                with psycopg.connect(self.dsn) as connection:
                    connection.execute(
                        "INSERT INTO lp_account_recipes (user_id, revision, recipes) "
                        "VALUES (%s, 1, %s::jsonb)", ("direct_writer", json.dumps(snapshot)))

    def test_atomic_meal_context_is_owner_scoped_and_revision_consistent(self):
        from life_planner.storage import MealCandidateContext, PreferencesSnapshot

        self.planner.put_pantry("alice", 0, PANTRY)
        self.planner.put_preferences("alice", 0, MEAL_PREFERENCES, EMPTY_WARDROBE_PREFERENCES)
        self.planner.put_recipes("alice", 0, [RICE_RECIPE])
        context = self.planner.read_meal_candidate_context("alice")
        self.assertIsInstance(context, MealCandidateContext)
        self.assertEqual((1, 1, 1), (context.pantry.revision, context.preferences.revision,
                                    context.recipes.revision))
        self.assertEqual(MealCandidateContext(self.planner.read_pantry("bob"),
                         PreferencesSnapshot(0, {"dietary_restrictions": [], "allergies": [],
                             "avoided_ingredients": [], "preferred_cuisines": []},
                             EMPTY_WARDROBE_PREFERENCES),
                         self.planner.read_recipes("bob"),),
                         self.planner.read_meal_candidate_context("bob"))
