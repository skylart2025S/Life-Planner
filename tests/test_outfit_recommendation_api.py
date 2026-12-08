"""Offline tests for authenticated, consent-gated wardrobe outfit ranking."""

import unittest
from unittest.mock import patch

from apps.api.app import create_app
from test_api_bounds import LocalASGIClient
from test_auth import SignedIdentityFixture
from life_planner.storage import WardrobeSnapshot, PreferencesSnapshot


class FakeRanker:
    def __init__(self, result, on_call=None):
        self.result = result
        self.on_call = on_call
        self.calls = []

    async def rank(self, candidate_set):
        self.calls.append(candidate_set)
        if self.on_call is not None:
            self.on_call(candidate_set)
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def sample_wardrobe(*, available=True):
    garments = (
        {"id": "shirt", "name": "Linen shirt", "category": "top", "color": "Blue",
         "occasion": "work", "available": available},
        {"id": "trousers", "name": "Trousers", "category": "bottom", "color": "Black",
         "occasion": "work", "available": available},
        {"id": "shoes", "name": "Loafers", "category": "shoes", "color": "Brown",
         "occasion": "any", "available": available},
    )
    outfits = ({"id": "office", "name": "Office look",
                "items": {"top": "shirt", "bottom": "trousers", "shoes": "shoes"}},)
    return WardrobeSnapshot(7, garments, outfits)


def sample_preferences():
    return PreferencesSnapshot(3, {}, {"preferred_colors": ["Blue"], "preferred_styles": []})


class OutfitRecommendationAPITests(SignedIdentityFixture, unittest.TestCase):
    url = "/v1/wardrobe/outfit-recommendations"

    def setUp(self):
        super().setUp()
        from apps.api.auth import derive_owner
        self.owner = derive_owner("https://identity.example.test", "alice")
        self.ranker = FakeRanker(["office"])
        settings = self.settings(ai_outfit_ranking_enabled=True,
                                 ai_daily_request_limit_per_account=5,
                                 ai_short_window_request_limit_per_account=5,
                                 ai_short_window_seconds=60,
                                 openai_api_key="test-only-key", openai_model="unit-test")
        self.app = create_app(settings, outfit_ranker=self.ranker)
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.body = {"occasion": "work", "share_wardrobe_with_ai": True}
        self.context = self.enterContext(patch.object(
            self.app.state.planner, "read_outfit_context",
            return_value=(sample_wardrobe(), sample_preferences())))
        self.admit = self.enterContext(patch.object(
            self.app.state.planner, "admit_ai_request", return_value=True))

    def test_owner_scoped_context_is_ranked_and_only_validated_candidates_return(self):
        with patch.object(self.app.state.planner, "attach_outfit") as attach, \
                patch.object(self.app.state.planner, "put_wardrobe") as put_wardrobe, \
                patch.object(self.app.state.planner, "put_preferences") as put_preferences:
            response = self.client.post(self.url, headers=self.headers, json=self.body)
            attach.assert_not_called()
            put_wardrobe.assert_not_called()
            put_preferences.assert_not_called()
        self.assertEqual(200, response.status_code, response.text)
        result = response.json()
        self.assertEqual("recommendations", result["type"])
        self.assertEqual(7, result["wardrobe_revision"])
        self.assertEqual(3, result["preference_revision"])
        self.assertEqual(["office"], [item["id"] for item in result["candidates"]])
        self.assertEqual("Linen shirt", result["candidates"][0]["items"][0]["name"])
        self.assertIn("nothing was added to a plan", result["provenance"])
        self.assertIn("using your saved preferred colors", result["provenance"])
        self.admit.assert_called_once_with(self.owner, 5, 5, 60)
        self.assertEqual(2, self.context.call_count)
        self.assertEqual([self.owner, self.owner],
                         [call.args[0] for call in self.context.call_args_list])
        self.assertEqual(1, len(self.ranker.calls))
        candidate_set = self.ranker.calls[0]
        self.assertEqual(("Blue",), candidate_set.preferred_colors)
        self.assertEqual(7, candidate_set.wardrobe_revision)
        self.assertNotIn(self.owner, repr(candidate_set))

    def test_empty_saved_colors_are_omitted_and_provenance_is_not_personalized(self):
        self.context.return_value = (
            sample_wardrobe(),
            PreferencesSnapshot(8, {}, {"preferred_colors": [], "preferred_styles": []}))
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(200, response.status_code, response.text)
        result = response.json()
        self.assertIn("No preferred colors are saved", result["provenance"])
        self.assertNotIn("using your saved preferred colors", result["provenance"])
        self.assertEqual((), self.ranker.calls[0].preferred_colors)

    def test_changed_owner_snapshot_during_ranking_returns_reload_conflict(self):
        def change_owner_snapshot(_candidate_set):
            current = sample_wardrobe()
            self.context.return_value = (
                WardrobeSnapshot(8, current.garments, current.outfits),
                PreferencesSnapshot(9, {}, {"preferred_colors": ["Blue"], "preferred_styles": []}))

        self.ranker.on_call = change_owner_snapshot
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("outfit_context_changed", response.json()["error"]["code"])
        self.assertEqual(2, self.context.call_count)

    def test_consent_validation_and_disabled_provider_fail_before_private_reads(self):
        for body in ({"occasion": "work", "share_wardrobe_with_ai": False},
                     {"occasion": "work"},
                     {**self.body, "user_id": "other-owner"}):
            response = self.client.post(self.url, headers=self.headers, json=body)
            self.assertEqual(400, response.status_code, response.text)
        self.admit.assert_not_called()
        self.context.assert_not_called()
        self.assertEqual([], self.ranker.calls)

        disabled = create_app(self.settings())
        client = LocalASGIClient(disabled)
        with patch.object(disabled.state.planner, "read_outfit_context") as read_context, \
                patch.object(disabled.state.planner, "admit_ai_request") as admit:
            response = client.post(self.url, headers=self.headers, json=self.body)
            self.assertEqual(503, response.status_code, response.text)
            read_context.assert_not_called()
            admit.assert_not_called()

    def test_zero_or_exhausted_quota_fails_before_wardrobe_reads(self):
        self.admit.return_value = False
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(429, response.status_code, response.text)
        self.admit.assert_called_once_with(self.owner, 5, 5, 60)
        self.context.assert_not_called()
        self.assertEqual([], self.ranker.calls)

    def test_empty_eligible_wardrobe_returns_clarification_without_provider_call(self):
        self.context.return_value = (sample_wardrobe(available=False), sample_preferences())
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("clarification", response.json()["type"])
        self.assertIn("no complete available work outfit", response.json()["question"])
        self.assertEqual(7, response.json()["wardrobe_revision"])
        self.assertEqual(3, response.json()["preference_revision"])
        self.assertEqual([], self.ranker.calls)
        self.assertEqual(2, self.context.call_count)

    def test_untrusted_ids_and_provider_errors_are_sanitized_and_never_write(self):
        self.ranker.result = ["office", "unknown"]
        with patch.object(self.app.state.planner, "attach_outfit") as attach, \
                patch.object(self.app.state.planner, "put_wardrobe") as put_wardrobe, \
                patch.object(self.app.state.planner, "put_preferences") as put_preferences:
            response = self.client.post(self.url, headers=self.headers, json=self.body)
            attach.assert_not_called()
            put_wardrobe.assert_not_called()
            put_preferences.assert_not_called()
        self.assertEqual(503, response.status_code, response.text)
        self.assertNotIn("unknown", response.text)
        self.assertEqual("ai_unavailable", response.json()["error"]["code"])
        self.assertEqual(["office"], [candidate.id for candidate in self.ranker.calls[0].candidates])

        self.ranker.calls.clear()
        self.ranker.result = RuntimeError("PRIVATE GARMENT AND API KEY")
        with patch.object(self.app.state.planner, "attach_outfit") as attach, \
                patch.object(self.app.state.planner, "put_wardrobe") as put_wardrobe, \
                patch.object(self.app.state.planner, "put_preferences") as put_preferences:
            response = self.client.post(self.url, headers=self.headers, json=self.body)
            attach.assert_not_called()
            put_wardrobe.assert_not_called()
            put_preferences.assert_not_called()
        self.assertEqual(503, response.status_code, response.text)
        self.assertNotIn("PRIVATE", response.text)
        self.assertNotIn("test-only-key", response.text)


class OutfitRankingConfigurationTests(SignedIdentityFixture, unittest.TestCase):
    def test_feature_is_default_off_and_opt_in_requires_server_credentials(self):
        import os
        from unittest.mock import patch
        from apps.api.config import Settings
        environment = {"DATABASE_URL": "postgresql://planner:pw@localhost/db",
                      "AUTH_ISSUER": "https://identity.example.test",
                      "AUTH_AUDIENCE": "life-planner-api",
                      "AUTH_JWKS_PATH": str(self.jwks_path)}
        with patch.dict(os.environ, environment, clear=True):
            defaults = Settings.from_env()
        self.assertFalse(defaults.ai_outfit_ranking_enabled)
        self.assertFalse(defaults.ai_provider_enabled)
        with patch.dict(os.environ, {**environment,
                                     "AI_OUTFIT_RANKING_ENABLED": "true"}, clear=True):
            with self.assertRaisesRegex(ValueError, "AI provider configuration"):
                Settings.from_env()
        configured = {**environment, "AI_OUTFIT_RANKING_ENABLED": "true",
                      "OPENAI_API_KEY": "server-only-test-secret", "OPENAI_MODEL": "test-model"}
        with patch.dict(os.environ, configured, clear=True):
            enabled = Settings.from_env()
        self.assertTrue(enabled.ai_outfit_ranking_enabled)
        self.assertNotIn("server-only-test-secret", repr(enabled))

    def test_invalid_flag_fails_closed(self):
        import os
        from unittest.mock import patch
        from apps.api.config import Settings
        environment = {"DATABASE_URL": "postgresql://planner:pw@localhost/db",
                      "AUTH_ISSUER": "https://identity.example.test",
                      "AUTH_AUDIENCE": "life-planner-api",
                      "AUTH_JWKS_PATH": str(self.jwks_path),
                      "AI_OUTFIT_RANKING_ENABLED": "yes"}
        with patch.dict(os.environ, environment, clear=True):
            with self.assertRaisesRegex(ValueError, "AI provider configuration"):
                Settings.from_env()


if __name__ == "__main__":
    unittest.main()
