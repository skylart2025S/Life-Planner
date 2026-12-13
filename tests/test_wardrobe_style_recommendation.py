"""Private account garment tags and post-provider shortlist ordering contracts."""

from copy import deepcopy
import os
import unittest
from unittest.mock import patch
from uuid import uuid4

from life_planner.outfit_recommendation import (
    InvalidRecommendation,
    build_outfit_candidates,
    rank_selected_outfits_by_styles,
    validate_outfit_selection,
)
from life_planner.storage import PreferencesSnapshot, WardrobeSnapshot
from test_auth import SignedIdentityFixture


def _garments(tags=None):
    tags = tags or {}
    return (
        {"id": "shirt-a", "name": "Shirt A", "category": "top", "color": "blue",
         "occasion": "any", "available": True, "style_tags": tags.get("shirt-a", [])},
        {"id": "pants-a", "name": "Pants A", "category": "bottom", "color": "black",
         "occasion": "any", "available": True, "style_tags": tags.get("pants-a", [])},
        {"id": "shoe-a", "name": "Shoes A", "category": "shoes", "color": "tan",
         "occasion": "any", "available": True, "style_tags": tags.get("shoe-a", [])},
        {"id": "shirt-b", "name": "Shirt B", "category": "top", "color": "white",
         "occasion": "any", "available": True, "style_tags": tags.get("shirt-b", [])},
        {"id": "pants-b", "name": "Pants B", "category": "bottom", "color": "navy",
         "occasion": "any", "available": True, "style_tags": tags.get("pants-b", [])},
        {"id": "shoe-b", "name": "Shoes B", "category": "shoes", "color": "brown",
         "occasion": "any", "available": True, "style_tags": tags.get("shoe-b", [])},
        {"id": "shirt-c", "name": "Shirt C", "category": "top", "color": "gray",
         "occasion": "any", "available": True, "style_tags": tags.get("shirt-c", [])},
        {"id": "pants-c", "name": "Pants C", "category": "bottom", "color": "gray",
         "occasion": "any", "available": True, "style_tags": tags.get("pants-c", [])},
        {"id": "shoe-c", "name": "Shoes C", "category": "shoes", "color": "gray",
         "occasion": "any", "available": True, "style_tags": tags.get("shoe-c", [])},
    )


def _wardrobe(tags=None, *, legacy=False):
    garments = _garments(tags)
    if legacy:
        garments = tuple({key: value for key, value in garment.items() if key != "style_tags"}
                         for garment in garments)
    outfits = (
        {"id": "alpha", "name": "Alpha", "items": {
            "top": "shirt-a", "bottom": "pants-a", "shoes": "shoe-a"}},
        {"id": "beta", "name": "Beta", "items": {
            "top": "shirt-b", "bottom": "pants-b", "shoes": "shoe-b"}},
        {"id": "gamma", "name": "Gamma", "items": {
            "top": "shirt-c", "bottom": "pants-c", "shoes": "shoe-c"}},
    )
    return WardrobeSnapshot(11, garments, outfits)


def _prefs(styles=(), *, revision=8, colors=()):
    return PreferencesSnapshot(revision, {}, {
        "preferred_colors": list(colors), "preferred_styles": list(styles)})


class WardrobeStyleModelTests(unittest.TestCase):
    def _payload(self, style_tags):
        return {"expected_revision": 0, "garments": [
            {"id": "top", "name": "Top", "category": "top", "color": "blue",
             "occasion": "any", "available": True, "style_tags": style_tags}], "outfits": []}

    def test_tags_are_bounded_trimmed_control_free_and_casefold_unique(self):
        from apps.api.models import WardrobePutRequest

        request = WardrobePutRequest.model_validate(self._payload(["Streetwear", "retro"]))
        self.assertEqual(["Streetwear", "retro"], request.garments[0].style_tags)
        for values in (
            [""], ["  "], [" cozy"], ["cozy "], ["cozy", "COZY"],
            ["x" * 41], ["\x01bad"], ["bad\x85"], ["\ud800"],
            [f"tag-{index}" for index in range(11)], [12], "casual",
        ):
            with self.subTest(values=values), self.assertRaises(ValueError):
                WardrobePutRequest.model_validate(self._payload(values))

    def test_response_requires_tags_and_recommendation_contract_rejects_style_fields(self):
        from apps.api.models import WardrobeResponse, OutfitRecommendationResponse

        base = {"version": 1, "revision": 1, "garments": [{
            "id": "top", "name": "Top", "category": "top", "color": "blue",
            "occasion": "any", "available": True, "style_tags": []}], "outfits": []}
        self.assertEqual([], WardrobeResponse.model_validate(base).garments[0].style_tags)
        invalid = deepcopy(base)
        del invalid["garments"][0]["style_tags"]
        with self.assertRaises(ValueError):
            WardrobeResponse.model_validate(invalid)

        recommendation = {"type": "recommendations", "wardrobe_revision": 1,
            "preference_revision": 1, "candidates": [{"id": "look", "name": "Look",
                "items": [{"slot": "top", "garment_id": "top", "name": "Top", "color": "blue"}]}],
            "provenance": "review"}
        recommendation["candidates"][0]["style_tags"] = ["private"]
        with self.assertRaises(ValueError):
            OutfitRecommendationResponse.model_validate(recommendation)


class OutfitStyleRecommendationTests(unittest.TestCase):
    def test_exact_casefold_scores_count_distinct_matches_and_preserve_provider_ties(self):
        # alpha repeats "street" on three garments but scores it once; beta gets
        # two distinct preference matches; gamma shares one exact match with
        # alpha, while its "classic-adjacent" value is not exact.
        snapshot = _wardrobe({
            "shirt-a": ["Street"], "pants-a": ["STREET"], "shoe-a": ["street"],
            "shirt-b": ["street", "classic"], "pants-b": ["CLASSIC"],
            "shirt-c": ["classic-adjacent", "street"],
        })
        preferences = _prefs(["street", "classic", "STREET"])
        candidate_set = build_outfit_candidates(snapshot, "work", preferences)
        provider_ids = ["gamma", "alpha", "beta"]
        validated = validate_outfit_selection(candidate_set, {
            "wardrobe_revision": 11, "preference_revision": 8,
            "candidate_ids": provider_ids,
        })
        self.assertEqual(provider_ids, [candidate.id for candidate in validated.candidates])

        ranked = rank_selected_outfits_by_styles(validated, snapshot, preferences)
        self.assertEqual(["beta", "gamma", "alpha"],
                         [candidate.id for candidate in ranked.candidates])

    def test_empty_preferences_or_untagged_legacy_rows_keep_provider_order(self):
        legacy = _wardrobe(legacy=True)
        provider_ids = ["gamma", "alpha", "beta"]
        for preferences in (_prefs([]), _prefs(["street", "classic"])):
            candidate_set = build_outfit_candidates(legacy, "work", preferences)
            validated = validate_outfit_selection(candidate_set, {
                "wardrobe_revision": 11, "preference_revision": 8,
                "candidate_ids": provider_ids,
            })
            ranked = rank_selected_outfits_by_styles(validated, legacy, preferences)
            self.assertEqual(provider_ids, [candidate.id for candidate in ranked.candidates])

    def test_style_preferences_do_not_change_provider_candidate_set_or_payload(self):
        from life_planner.openai_outfit_ranker import _candidate_payload

        snapshot = _wardrobe({"shirt-a": ["street"], "pants-b": ["classic"]})
        first = build_outfit_candidates(snapshot, "work", _prefs(["street"]))
        second = build_outfit_candidates(snapshot, "work", _prefs(["classic", "streetwear"]))
        self.assertEqual(first.candidates, second.candidates)
        self.assertEqual(first.preferred_colors, second.preferred_colors)
        self.assertEqual(first.provenance, second.provenance)
        ids_one, payload_one = _candidate_payload(first)
        ids_two, payload_two = _candidate_payload(second)
        self.assertEqual(ids_one, ids_two)
        self.assertEqual(payload_one, payload_two)
        rendered = repr((first, payload_one))
        self.assertNotIn("preferred_styles", rendered)
        self.assertNotIn("style_tags", rendered)
        self.assertNotIn("streetwear", rendered)

    def test_untrusted_provider_ids_are_rejected_before_style_reordering(self):
        snapshot = _wardrobe({"shirt-a": ["street"]})
        preferences = _prefs(["street"])
        candidate_set = build_outfit_candidates(snapshot, "work", preferences)
        for ids in (["not-offered"], ["alpha", "alpha"], []):
            with self.subTest(ids=ids), self.assertRaises(InvalidRecommendation):
                validate_outfit_selection(candidate_set, {
                    "wardrobe_revision": 11, "preference_revision": 8,
                    "candidate_ids": ids,
                })

    def test_invalid_internal_tags_fail_closed(self):
        valid = _wardrobe({"shirt-a": ["street"]})
        for tags in ([" Street"], ["street", "STREET"], ["x" * 41], ["bad\x85"], ["a"] * 11):
            garments = list(valid.garments)
            garments[0] = {**garments[0], "style_tags": tags}
            malformed = WardrobeSnapshot(valid.revision, tuple(garments), valid.outfits)
            with self.subTest(tags=tags), self.assertRaises(InvalidRecommendation):
                build_outfit_candidates(malformed, "work", _prefs(["street"]))


class WardrobeStyleStorageValidationTests(unittest.TestCase):
    def test_invalid_direct_storage_tags_fail_before_connecting(self):
        from life_planner.storage import PostgresPlanner

        planner = PostgresPlanner("malformed DSN should never be parsed")
        base = {"id": "top", "name": "Top", "category": "top", "color": "blue",
                "occasion": "any", "available": True}
        invalid = ([""], [" modern"], ["modern "], ["modern", "MODERN"],
                   ["x" * 41], ["\x00bad"], ["bad\x85"], ["x"] * 11, "modern", [1])
        for tags in invalid:
            with self.subTest(tags=tags), self.assertRaises(ValueError):
                planner.put_wardrobe("owner", 0, [{**base, "style_tags": tags}], [])

    def test_direct_storage_accepts_legacy_missing_tags_as_empty(self):
        from life_planner.storage import _validate_wardrobe_garments

        legacy = {"id": "top", "name": "Top", "category": "top", "color": "blue",
                  "occasion": "any", "available": True}
        self.assertEqual([], _validate_wardrobe_garments([legacy])[0]["style_tags"])


class _FixedRanker:
    def __init__(self, result):
        self.result = result
        self.calls = []

    async def rank(self, candidate_set):
        self.calls.append(candidate_set)
        return list(self.result)


class WardrobeStyleAPITests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from test_api_bounds import LocalASGIClient

        self.ranker = _FixedRanker(["gamma", "alpha", "beta"])
        settings = self.settings(ai_outfit_ranking_enabled=True,
                                 ai_daily_request_limit_per_account=5,
                                 ai_short_window_request_limit_per_account=5,
                                 ai_short_window_seconds=60,
                                 openai_api_key="test-only-key", openai_model="unit-test")
        self.app = create_app(settings, outfit_ranker=self.ranker)
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        style_wardrobe = _wardrobe({"shirt-a": ["street"], "shirt-b": ["street"],
                                    "pants-b": ["classic"],
                                    "shirt-c": ["classic-adjacent", "street"]})
        self.context = (style_wardrobe, _prefs(["classic", "street"], colors=["blue"]))

    def test_api_applies_private_style_order_after_provider_and_discloses_local_step(self):
        with patch.object(self.app.state.planner, "read_outfit_context",
                          return_value=self.context) as read, \
             patch.object(self.app.state.planner, "admit_ai_request", return_value=True):
            response = self.client.post("/v1/wardrobe/outfit-recommendations",
                headers=self.headers,
                json={"occasion": "work", "share_wardrobe_with_ai": True})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual(["beta", "gamma", "alpha"],
                         [candidate["id"] for candidate in response.json()["candidates"]])
        self.assertEqual(2, read.call_count)
        self.assertEqual(1, len(self.ranker.calls))
        provider_set = self.ranker.calls[0]
        self.assertEqual(["alpha", "beta", "gamma"],
                         [candidate.id for candidate in provider_set.candidates])
        self.assertNotIn("preferred_styles", repr(provider_set))
        self.assertNotIn("style_tags", repr(provider_set))
        self.assertNotIn("street", repr(provider_set))
        payload = response.json()
        self.assertIn("prioritized exact saved style-tag matches locally", payload["provenance"])
        self.assertIn("Style tags were not shared with OpenAI", payload["provenance"])
        self.assertNotIn("style_tags", response.text)
        self.assertNotIn('"styles"', response.text)
        self.assertNotIn("street", response.text)


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class WardrobeStylePostgresTests(unittest.TestCase):
    def setUp(self):
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import conninfo_to_dict, make_conninfo
        from life_planner.storage import PostgresPlanner, migrate

        self.psycopg, self.sql = psycopg, sql
        self.schema = "lp_style_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options + f" -c search_path={self.schema}")
        migrate(self.dsn)
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA {} CASCADE").format(
                self.sql.Identifier(self.schema)))

    def test_existing_rows_default_to_empty_and_new_tags_round_trip_owner_scoped(self):
        # Simulate a row written by an older application that knew nothing about
        # style_tags: omitting the new column must materialize an empty list.
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("INSERT INTO lp_wardrobes (user_id, revision) VALUES (%s, 1)",
                               ("alice",))
            connection.execute("""INSERT INTO lp_wardrobe_garments
                (user_id, garment_id, ordinal, name, category, color, occasion, available)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                ("alice", "top", 0, "Top", "top", "blue", "any", True))
        self.assertEqual([], self.planner.read_wardrobe("alice").garments[0]["style_tags"])
        self.assertEqual((), self.planner.read_wardrobe("bob").garments)

        # Replacing that owner record persists and returns tags without crossing owners.
        self.planner.put_wardrobe("alice", 1, [{
            "id": "top", "name": "Top", "category": "top", "color": "blue",
            "occasion": "any", "available": True, "style_tags": ["street", "retro"]}], [])
        self.assertEqual(["street", "retro"],
                         self.planner.read_wardrobe("alice").garments[0]["style_tags"])
        self.assertEqual((), self.planner.read_wardrobe("bob").garments)

    def test_migration_constraint_rejects_invalid_json_and_keeps_revision_stable(self):
        from psycopg.types.json import Jsonb

        self.planner.put_wardrobe("alice", 0, [{
            "id": "top", "name": "Top", "category": "top", "color": "blue",
            "occasion": "any", "available": True}], [])
        invalid_values = (["", "retro"], ["modern", "MODERN"], [" x"],
                          ["x" * 41], ["x"] * 11)
        for tags in invalid_values:
            with self.subTest(tags=tags), self.assertRaises(self.psycopg.errors.CheckViolation):
                with self.psycopg.connect(self.dsn) as connection:
                    connection.execute("UPDATE lp_wardrobe_garments SET style_tags = %s "
                                       "WHERE user_id = %s AND garment_id = %s",
                                       (Jsonb(tags), "alice", "top"))
        self.assertEqual(1, self.planner.read_wardrobe("alice").revision)
        self.assertEqual([], self.planner.read_wardrobe("alice").garments[0]["style_tags"])

    def test_unicode_casefold_read_boundary_rejects_values_postgres_lower_allows(self):
        from psycopg.types.json import Jsonb

        self.planner.put_wardrobe("alice", 0, [{
            "id": "top", "name": "Top", "category": "top", "color": "blue",
            "occasion": "any", "available": True}], [])
        with self.psycopg.connect(self.dsn) as connection:
            # PostgreSQL lower() does not perform Python's Unicode casefold:
            # if this database maps these values distinctly, its documented
            # secondary constraint allows the pair, while storage rejects it.
            lower_values = connection.execute(
                "SELECT lower(%s) <> lower(%s)", ("ß", "SS")).fetchone()[0]
            if not lower_values:
                self.skipTest("database lower() already folds this Unicode pair")
            connection.execute("UPDATE lp_wardrobe_garments SET style_tags = %s "
                               "WHERE user_id = %s AND garment_id = %s",
                               (Jsonb(["ß", "SS"]), "alice", "top"))
        with self.assertRaisesRegex(ValueError, "Duplicate wardrobe style tag"):
            self.planner.read_wardrobe("alice")

        # Repair through the authoritative application boundary and prove it
        # remains writable after a direct-SQL row violated the full invariant.
        self.planner.put_wardrobe("alice", 1, [{
            "id": "top", "name": "Top", "category": "top", "color": "blue",
            "occasion": "any", "available": True, "style_tags": ["classic"]}], [])
        self.assertEqual(["classic"], self.planner.read_wardrobe("alice").garments[0]["style_tags"])
