"""Offline consent, eligibility, and source-integrity tests for meal ranking."""

import os
import unittest
from dataclasses import replace
from unittest.mock import patch

from test_auth import ISSUER, SignedIdentityFixture
from test_wardrobe_api import LocalASGIClient


MEAL_PREFERENCES = {
    "dietary_restrictions": [], "allergies": [],
    "avoided_ingredients": [], "preferred_cuisines": [],
}
PANTRY = [{"id": "rice", "name": "Rice"}, {"id": "beans", "name": "Beans"}]
RECIPES = [
    {"id": "rice_bowl", "name": "Rice bowl",
     "ingredients": PANTRY, "cuisine": "Latin", "dietary_tags": ["vegan"]},
    {"id": "bean_rice", "name": "Bean rice",
     "ingredients": PANTRY, "cuisine": "Latin", "dietary_tags": ["vegan"]},
]


class MealRankingASGIClient(LocalASGIClient):
    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)


class FakeMealRanker:
    def __init__(self, candidate_ids=None, failure=None):
        self.candidate_ids = candidate_ids
        self.failure = failure
        self.calls = []
        self.on_call = None

    async def rank(self, candidates):
        self.calls.append(candidates)
        if self.on_call:
            self.on_call(candidates)
        if self.failure:
            raise self.failure
        return self.candidate_ids or [candidate.id for candidate in candidates]


class MealRankingRouteTests(SignedIdentityFixture, unittest.TestCase):
    url = "/v1/recipes/meal-recommendations"
    request_body = {
        "pantry_revision": 1,
        "preferences_revision": 0,
        "recipe_revision": 1,
        "share_meal_context_with_ai": True,
    }

    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.storage import (MealCandidateContext, PantrySnapshot,
                                          PreferencesSnapshot, RecipeCatalogSnapshot)

        self.owner = derive_owner(ISSUER, "alice")
        self.context = MealCandidateContext(
            PantrySnapshot(1, tuple(PANTRY)),
            PreferencesSnapshot(0, MEAL_PREFERENCES,
                                {"preferred_colors": [], "preferred_styles": []}),
            RecipeCatalogSnapshot(1, tuple(RECIPES)),
        )
        self.ranker = FakeMealRanker()
        self.settings = self.settings(
            ai_meal_ranking_enabled=True,
            openai_api_key="test-server-key",
            openai_model="test-model",
            ai_daily_request_limit_per_account=5,
            ai_short_window_request_limit_per_account=5,
        )
        self.app = create_app(self.settings, meal_ranker=self.ranker)
        self.client = MealRankingASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.read_context = self.enterContext(patch.object(
            self.app.state.planner, "read_meal_candidate_context",
            return_value=self.context))
        self.admit = self.enterContext(patch.object(
            self.app.state.planner, "admit_ai_request", return_value=True))
        self.writes = [
            self.enterContext(patch.object(self.app.state.planner, method))
            for method in ("put_pantry", "put_recipes", "put_preferences")
        ]

    def rank(self, payload=None, *, headers=None):
        return self.client.post(self.url, headers=self.headers if headers is None else headers,
                                json=payload if payload is not None else self.request_body)

    def test_enabled_request_ranks_only_exact_candidates_and_returns_original_facts(self):
        self.ranker.candidate_ids = ["bean_rice", "rice_bowl"]
        response = self.rank()
        self.assertEqual(200, response.status_code, response.text)
        result = response.json()
        self.assertEqual("ranking", result["type"])
        self.assertEqual(["bean_rice", "rice_bowl"],
                         [candidate["id"] for candidate in result["candidates"]])
        self.assertEqual("Bean rice", result["candidates"][0]["name"])
        self.assertEqual(PANTRY, result["candidates"][0]["ingredients"])
        self.assertIn("unverified", result["provenance"].lower())
        self.assertIn("allergy safety", result["provenance"].lower())
        self.assertIn("nothing was saved", result["provenance"].lower())
        self.assertEqual(1, len(self.ranker.calls))
        self.assertEqual(["bean_rice", "rice_bowl"],
                         [candidate.id for candidate in self.ranker.calls[0]])
        self.admit.assert_called_once_with(self.owner, 5, 5, 60)
        self.assertEqual(2, self.read_context.call_count)
        self.assertTrue(all(call.args == (self.owner,)
                            for call in self.read_context.call_args_list))
        for write in self.writes:
            write.assert_not_called()

    def test_auth_consent_and_disabled_flag_fail_before_private_data(self):
        self.assertEqual(401, self.rank(headers={}).status_code)
        for payload in (
            {key: value for key, value in self.request_body.items()
             if key != "share_meal_context_with_ai"},
            {**self.request_body, "share_meal_context_with_ai": False},
            {**self.request_body, "share_meal_context_with_ai": 1},
            {**self.request_body, "owner_id": "bob"},
        ):
            with self.subTest(payload=payload):
                response = self.rank(payload)
                self.assertEqual(400, response.status_code, response.text)
        self.assertEqual([], self.ranker.calls)
        self.read_context.assert_not_called()
        self.admit.assert_not_called()

        from apps.api.app import create_app
        disabled_settings = replace(self.settings, ai_meal_ranking_enabled=False)
        disabled_ranker = FakeMealRanker()
        disabled = create_app(disabled_settings, meal_ranker=disabled_ranker)
        with patch.object(disabled.state.planner, "read_meal_candidate_context") as read:
            response = MealRankingASGIClient(disabled).post(
                self.url, headers=self.headers, json=self.request_body)
        self.assertEqual(503, response.status_code, response.text)
        self.assertEqual("ai_unavailable", response.json()["error"]["code"])
        self.assertEqual([], disabled_ranker.calls)
        read.assert_not_called()

    def test_zero_or_exhausted_quota_denies_before_owner_context_read(self):
        self.admit.return_value = False
        response = self.rank()
        self.assertEqual(429, response.status_code, response.text)
        self.assertEqual("ai_request_limit", response.json()["error"]["code"])
        self.read_context.assert_not_called()
        self.assertEqual([], self.ranker.calls)

        from apps.api.app import create_app
        no_quota_settings = replace(self.settings, ai_daily_request_limit_per_account=0)
        ranker = FakeMealRanker()
        app = create_app(no_quota_settings, meal_ranker=ranker)
        with patch.object(app.state.planner, "read_meal_candidate_context") as read, \
                patch.object(app.state.planner, "admit_ai_request") as admit:
            response = MealRankingASGIClient(app).post(
                self.url, headers=self.headers, json=self.request_body)
        self.assertEqual(429, response.status_code)
        read.assert_not_called()
        admit.assert_not_called()
        self.assertEqual([], ranker.calls)

    def test_allergy_or_any_deterministic_clarification_returns_zero_without_provider(self):
        from life_planner.storage import (MealCandidateContext, PantrySnapshot,
                                          PreferencesSnapshot)
        contexts = [
            MealCandidateContext(PantrySnapshot(0, ()), self.context.preferences,
                                 self.context.recipes),
            MealCandidateContext(self.context.pantry,
                PreferencesSnapshot(2, {**MEAL_PREFERENCES, "allergies": ["Peanuts"]},
                                    self.context.preferences.wardrobe),
                self.context.recipes),
        ]
        self.read_context.side_effect = [contexts[0], contexts[0], contexts[1], contexts[1]]
        for expected_revision in (0, 2):
            body = {**self.request_body,
                    "pantry_revision": 0 if expected_revision == 0 else 1,
                    "preferences_revision": 0 if expected_revision == 0 else 2}
            response = self.rank(body)
            self.assertEqual(200, response.status_code, response.text)
            self.assertEqual("clarification", response.json()["type"])
            self.assertEqual([], response.json()["candidates"])
        self.assertIn("allergy", response.json()["question"].lower())
        self.assertEqual([], self.ranker.calls)
        self.assertEqual(4, self.read_context.call_count)

    def test_stale_snapshot_after_model_call_returns_sanitized_conflict(self):
        changed = replace(self.context,
                          pantry=replace(self.context.pantry, revision=2))
        self.ranker.candidate_ids = ["not-a-full-permutation"]
        self.read_context.side_effect = [self.context, changed]
        response = self.rank()
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("meal_context_changed", response.json()["error"]["code"])
        self.assertNotIn("Rice bowl", response.text)
        self.assertEqual(1, len(self.ranker.calls))
        self.assertEqual(2, self.read_context.call_count)

    def test_invalid_permutation_and_provider_failure_are_sanitized(self):
        for invalid in (["rice_bowl"], ["rice_bowl", "rice_bowl"],
                        ["rice_bowl", "unknown"], ["rice_bowl", "bean_rice", "extra"]):
            with self.subTest(invalid=invalid):
                self.ranker.candidate_ids = invalid
                self.read_context.reset_mock(side_effect=True)
                self.read_context.return_value = self.context
                response = self.rank()
                self.assertEqual(503, response.status_code, response.text)
                self.assertEqual("ai_unavailable", response.json()["error"]["code"])
                self.assertNotIn("unknown", response.text)
        self.ranker.failure = RuntimeError("PRIVATE RECIPE AND SERVER KEY")
        response = self.rank()
        self.assertEqual(503, response.status_code)
        self.assertNotIn("private", response.text.lower())


class MealRankingConfigTests(unittest.TestCase):
    def test_meal_flag_defaults_off_and_env_rejects_non_boolean(self):
        from apps.api.config import Settings

        base = {
            "DATABASE_URL": "postgresql://unused.invalid/test",
            "AUTH_ISSUER": "https://identity.example.test",
            "AUTH_AUDIENCE": "life-planner-api",
            "AUTH_JWKS_PATH": "/tmp/not-read-by-settings.json",
        }
        with patch.dict(os.environ, base, clear=True):
            settings = Settings.from_env()
        self.assertFalse(settings.ai_meal_ranking_enabled)
        with patch.dict(os.environ, {**base, "AI_MEAL_RANKING_ENABLED": "yes"}, clear=True):
            with self.assertRaisesRegex(ValueError, "AI provider configuration"):
                Settings.from_env()
