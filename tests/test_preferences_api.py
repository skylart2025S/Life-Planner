"""Owner-scoped explicit preference storage and API contract tests."""

import os
import unittest
from uuid import uuid4
from unittest.mock import patch

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.types.json import Jsonb

from test_wardrobe_api import LocalASGIClient
from test_auth import ISSUER, SignedIdentityFixture


EMPTY_MEAL = {
    "dietary_restrictions": [], "allergies": [], "avoided_ingredients": [],
    "preferred_cuisines": [],
}
EMPTY_WARDROBE = {"preferred_colors": [], "preferred_styles": []}
PREFERENCES = {
    "meal": {"dietary_restrictions": ["vegetarian"], "allergies": ["peanuts"],
             "avoided_ingredients": ["olives"], "preferred_cuisines": ["Thai"]},
    "wardrobe": {"preferred_colors": ["navy"], "preferred_styles": ["casual"]},
}


class PreferencesModelTests(unittest.TestCase):
    def test_requires_all_typed_groups_and_rejects_unknown_or_coerced_fields(self):
        from apps.api.models import PreferencesPutRequest
        body = PreferencesPutRequest.model_validate({"expected_revision": 0, **PREFERENCES})
        self.assertEqual(["peanuts"], body.meal.allergies)
        invalid = [
            {"expected_revision": 0, **PREFERENCES, "user_id": "other"},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "extra": []},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": [3]},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": [""]},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": ["  "]},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": ["x\x00y"]},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": ["x" * 101]},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": 0, "meal": {**PREFERENCES["meal"], "allergies": ["x"] * 51},
             "wardrobe": PREFERENCES["wardrobe"]},
            {"expected_revision": True, **PREFERENCES},
            {"expected_revision": 0, "meal": {"allergies": []},
             "wardrobe": PREFERENCES["wardrobe"]},
        ]
        for payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                PreferencesPutRequest.model_validate(payload)


class PreferencesRouteTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.storage import PreferencesSnapshot
        self.owner = derive_owner(ISSUER, "alice")
        self.app = create_app(self.settings())
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.empty = PreferencesSnapshot(0, EMPTY_MEAL, EMPTY_WARDROBE)
        self.saved = PreferencesSnapshot(1, PREFERENCES["meal"], PREFERENCES["wardrobe"])
        self.read = self.enterContext(patch.object(self.app.state.planner, "read_preferences",
                                                   return_value=self.empty))
        self.put = self.enterContext(patch.object(self.app.state.planner, "put_preferences",
                                                  return_value=self.saved))

    def test_get_defaults_to_empty_revision_zero_and_uses_verified_owner(self):
        response = self.client.get("/v1/preferences", headers={**self.headers, "X-User-ID": "bob"})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 0, "meal": EMPTY_MEAL, "wardrobe": EMPTY_WARDROBE}, response.json())
        self.read.assert_called_once_with(self.owner)

    def test_put_saves_all_explicit_values_at_next_revision_for_verified_owner(self):
        response = self.client.put("/v1/preferences", headers=self.headers,
                                   json={"expected_revision": 0, **PREFERENCES})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 1, **PREFERENCES}, response.json())
        args = self.put.call_args.args
        self.assertEqual(self.owner, args[0])
        self.assertEqual(0, args[1])
        self.assertEqual(PREFERENCES["meal"], args[2])
        self.assertEqual(PREFERENCES["wardrobe"], args[3])

    def test_auth_query_and_invalid_body_fail_before_storage(self):
        self.assertEqual(401, self.client.get("/v1/preferences").status_code)
        self.assertEqual(401, self.client.put("/v1/preferences", json={"expected_revision": 0,
                         **PREFERENCES}).status_code)
        self.assertEqual(400, self.client.get("/v1/preferences?owner=bob",
                         headers=self.headers).status_code)
        self.assertEqual(400, self.client.put("/v1/preferences?owner=bob", headers=self.headers,
                         json={"expected_revision": 0, **PREFERENCES}).status_code)
        self.assertEqual(400, self.client.put("/v1/preferences", headers=self.headers,
                         json={"expected_revision": 0, **PREFERENCES, "user_id": "bob"}).status_code)
        self.read.assert_not_called()
        self.put.assert_not_called()

    def test_stale_revision_is_sanitized_conflict(self):
        from life_planner.storage import StalePreferencesError
        self.put.side_effect = StalePreferencesError("private preference details")
        response = self.client.put("/v1/preferences", headers=self.headers,
                                   json={"expected_revision": 0, **PREFERENCES})
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("preferences_conflict", response.json()["error"]["code"])
        self.assertNotIn("private", response.text.lower())


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class PreferencesPostgresTests(unittest.TestCase):
    def setUp(self):
        from life_planner.storage import PostgresPlanner, migrate
        self.schema = "lp_preferences_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options +
                                 f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        migrate(self.dsn)
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.schema)))

    def test_migration_default_owner_isolation_and_stale_update_does_not_overwrite(self):
        from life_planner.storage import PreferencesSnapshot, StalePreferencesError
        self.assertEqual(PreferencesSnapshot(0, EMPTY_MEAL, EMPTY_WARDROBE),
                         self.planner.read_preferences("alice"))
        first = self.planner.put_preferences("alice", 0, PREFERENCES["meal"], PREFERENCES["wardrobe"])
        self.assertEqual(1, first.revision)
        self.assertEqual(first, self.planner.read_preferences("alice"))
        self.assertEqual(PreferencesSnapshot(0, EMPTY_MEAL, EMPTY_WARDROBE),
                         self.planner.read_preferences("bob"))
        replacement = {"dietary_restrictions": ["vegan"], "allergies": [],
                       "avoided_ingredients": [], "preferred_cuisines": ["Greek"]}
        with self.assertRaises(StalePreferencesError):
            self.planner.put_preferences("alice", 0, replacement, EMPTY_WARDROBE)
        self.assertEqual(first, self.planner.read_preferences("alice"))
        second = self.planner.put_preferences("alice", 1, replacement, EMPTY_WARDROBE)
        self.assertEqual(2, second.revision)
        self.assertEqual("vegan", self.planner.read_preferences("alice").meal["dietary_restrictions"][0])
        self.assertEqual(0, self.planner.read_preferences("bob").revision)

    def test_migration_rejects_invalid_direct_database_values(self):
        invalid_meals = [
            {**EMPTY_MEAL, "allergies": ["x"] * 51},
            {**EMPTY_MEAL, "allergies": ["x" * 101]},
            {**EMPTY_MEAL, "allergies": [""]},
            {**EMPTY_MEAL, "allergies": [" \t\n"]},
            {**EMPTY_MEAL, "allergies": [7]},
            {**EMPTY_MEAL, "allergies": [None]},
            {**EMPTY_MEAL, "allergies": ["peanuts"], "unexpected": []},
            {key: value for key, value in EMPTY_MEAL.items() if key != "allergies"},
        ]
        for index, meal in enumerate(invalid_meals):
            with self.subTest(meal=meal), self.assertRaises(psycopg.errors.CheckViolation):
                with psycopg.connect(self.dsn) as connection:
                    connection.execute("""INSERT INTO lp_account_preferences
                        (user_id, meal, wardrobe) VALUES (%s, %s, %s)""",
                        (f"invalid-meal-{index}", Jsonb(meal), Jsonb(EMPTY_WARDROBE)))

        invalid_wardrobe = {**EMPTY_WARDROBE, "preferred_styles": ["\t\n"]}
        with self.assertRaises(psycopg.errors.CheckViolation):
            with psycopg.connect(self.dsn) as connection:
                connection.execute("""INSERT INTO lp_account_preferences
                    (user_id, meal, wardrobe) VALUES (%s, %s, %s)""",
                    ("invalid-wardrobe", Jsonb(EMPTY_MEAL), Jsonb(invalid_wardrobe)))


if __name__ == "__main__":
    unittest.main()
