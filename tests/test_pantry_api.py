"""Owner-scoped pantry schema, route, and optional PostgreSQL contracts."""

import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import unittest
from uuid import uuid4
from unittest.mock import patch

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.types.json import Jsonb

from test_wardrobe_api import LocalASGIClient
from test_auth import ISSUER, SignedIdentityFixture


PANTRY = [
    {"id": "oats_1", "name": "Rolled oats"},
    {"id": "milk-2", "name": "Oat milk"},
]


class PantryModelTests(unittest.TestCase):
    def test_accepts_explicit_facts_and_preserves_entered_names(self):
        from apps.api.models import PantryPutRequest

        request = PantryPutRequest.model_validate({"expected_revision": 4,
                                                   "ingredients": PANTRY})
        self.assertEqual(4, request.expected_revision)
        self.assertEqual(PANTRY, [item.model_dump() for item in request.ingredients])

    def test_duplicate_names_match_lp_107c4_casefold_and_whitespace_key(self):
        from apps.api.models import PantryPutRequest, _pantry_name_key
        from life_planner.storage import _normalize_pantry_name, _validate_pantry_ingredients

        def consumer_key(value):
            return " ".join(value.casefold().split())

        self.assertEqual(consumer_key("Straße"), _pantry_name_key("STRASSE"))
        self.assertEqual(consumer_key("Peanut   butter"), _pantry_name_key("Peanut butter"))
        self.assertEqual(consumer_key("Straße"), _normalize_pantry_name("STRASSE"))
        duplicate_names = [
            {"id": "a", "name": "Straße"}, {"id": "b", "name": "STRASSE"},
        ]
        with self.assertRaises(ValueError):
            PantryPutRequest.model_validate({"expected_revision": 0,
                                             "ingredients": duplicate_names})
        with self.assertRaisesRegex(ValueError, "Duplicate or empty pantry ingredient"):
            _validate_pantry_ingredients(duplicate_names)

    def test_rejects_unknown_or_coerced_fields_and_invalid_bounded_values(self):
        from apps.api.models import PantryPutRequest

        invalid = [
            {"expected_revision": True, "ingredients": []},
            {"expected_revision": 0, "ingredients": [], "owner_id": "bob"},
            {"expected_revision": 0, "ingredients": [{**PANTRY[0], "extra": "x"}]},
            {"expected_revision": 0, "ingredients": [{"id": 12, "name": "oats"}]},
            {"expected_revision": 0, "ingredients": [{"id": "bad/id", "name": "oats"}]},
            {"expected_revision": 0, "ingredients": [{"id": "item\n", "name": "oats"}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": ""}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": " "}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": " rice"}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": "rice "}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": "o\nats"}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": "a" * 101}]},
            {"expected_revision": 0, "ingredients": [*PANTRY, *PANTRY]},
            {"expected_revision": 0, "ingredients": [
                {"id": "x", "name": "Peanut butter"},
                {"id": "y", "name": "PEANUT   BUTTER"},
            ]},
            {"expected_revision": 0, "ingredients": [
                {"id": "same", "name": "First"}, {"id": "same", "name": "Second"},
            ]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": "bad\x00name"}]},
            {"expected_revision": 0, "ingredients": [{"id": "x", "name": "bad\ud800name"}]},
            {"expected_revision": 0, "ingredients": [
                {"id": str(i), "name": f"item {i}"} for i in range(51)
            ]},
        ]
        for payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                PantryPutRequest.model_validate(payload)


class PantryRouteTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.storage import PantrySnapshot

        self.owner = derive_owner(ISSUER, "alice")
        self.app = create_app(self.settings())
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.empty = PantrySnapshot(0, ())
        self.saved = PantrySnapshot(1, tuple(PANTRY))
        self.read = self.enterContext(patch.object(self.app.state.planner,
                                                   "read_pantry", return_value=self.empty))
        self.put = self.enterContext(patch.object(self.app.state.planner,
                                                  "put_pantry", return_value=self.saved))

    def test_get_defaults_to_empty_revision_zero_and_uses_verified_owner(self):
        response = self.client.get("/v1/pantry", headers={**self.headers, "X-User-ID": "bob"})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 0, "ingredients": []}, response.json())
        self.read.assert_called_once_with(self.owner)

    def test_put_replaces_snapshot_for_verified_owner_at_expected_revision(self):
        response = self.client.put("/v1/pantry", headers=self.headers,
                                   json={"expected_revision": 0, "ingredients": PANTRY})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"revision": 1, "ingredients": PANTRY}, response.json())
        self.put.assert_called_once_with(self.owner, 0, PANTRY)

    def test_auth_query_and_unknown_body_owner_never_reach_storage(self):
        self.assertEqual(401, self.client.get("/v1/pantry").status_code)
        self.assertEqual(401, self.client.put("/v1/pantry", json={
            "expected_revision": 0, "ingredients": []}).status_code)
        self.assertEqual(400, self.client.get("/v1/pantry?owner=bob",
                                               headers=self.headers).status_code)
        self.assertEqual(400, self.client.put("/v1/pantry?owner=bob", headers=self.headers,
            json={"expected_revision": 0, "ingredients": []}).status_code)
        self.assertEqual(400, self.client.put("/v1/pantry", headers=self.headers,
            json={"expected_revision": 0, "ingredients": [], "user_id": "bob"}).status_code)
        self.read.assert_not_called()
        self.put.assert_not_called()

    def test_bad_payload_and_media_type_fail_before_storage(self):
        malformed = self.client.put("/v1/pantry", headers=self.headers,
            json={"expected_revision": 0, "ingredients": [{"id": "x", "name": "one"},
                                                             {"id": "y", "name": " ONE "}]})
        self.assertEqual(400, malformed.status_code, malformed.text)
        self.assertEqual("invalid_request", malformed.json()["error"]["code"])
        missing_type = self.client.put("/v1/pantry", headers=self.headers,
            content='{"expected_revision":0,"ingredients":[]}')
        self.assertEqual(415, missing_type.status_code)
        self.put.assert_not_called()

    def test_stale_revision_returns_sanitized_conflict(self):
        from life_planner.storage import StalePantryError

        self.put.side_effect = StalePantryError("private ingredient details")
        response = self.client.put("/v1/pantry", headers=self.headers,
                                   json={"expected_revision": 0, "ingredients": PANTRY})
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("pantry_conflict", response.json()["error"]["code"])
        self.assertNotIn("private", response.text.lower())

    def test_storage_outage_uses_neutral_pantry_guidance(self):
        self.read.side_effect = psycopg.OperationalError("PRIVATE DATABASE URI")
        read_response = self.client.get("/v1/pantry", headers=self.headers)
        self.put.side_effect = psycopg.OperationalError("PRIVATE DATABASE URI")
        write_response = self.client.put("/v1/pantry", headers=self.headers,
            json={"expected_revision": 0, "ingredients": PANTRY})
        for response in (read_response, write_response):
            self.assertEqual(503, response.status_code, response.text)
            message = response.json()["error"]["message"].lower()
            self.assertNotIn("private", message)
            self.assertNotIn("apply", message)
            self.assertNotIn("idempotency", message)
            self.assertIn("pantry", message)


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class PantryPostgresTests(unittest.TestCase):
    def setUp(self):
        from life_planner.storage import PostgresPlanner, migrate

        self.schema = "lp_pantry_test_" + uuid4().hex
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

    def test_empty_owner_isolation_atomic_revision_and_migration_restart_durability(self):
        from life_planner.storage import PantrySnapshot, StalePantryError, migrate

        self.assertEqual(PantrySnapshot(0, ()), self.planner.read_pantry("alice"))
        first = self.planner.put_pantry("alice", 0, PANTRY)
        self.assertEqual(PantrySnapshot(1, tuple(PANTRY)), first)
        self.assertEqual(PantrySnapshot(0, ()), self.planner.read_pantry("bob"))
        with self.assertRaises(StalePantryError):
            self.planner.put_pantry("alice", 0, [{"id": "other", "name": "Other"}])
        self.assertEqual(first, self.planner.read_pantry("alice"), "stale write must not overwrite")
        migrate(self.dsn)
        restarted = self.Planner(self.dsn)
        self.assertEqual(first, restarted.read_pantry("alice"))
        second = restarted.put_pantry("alice", 1, [{"id": "x", "name": "New item"}])
        self.assertEqual(2, second.revision)
        self.assertEqual(second, self.planner.read_pantry("alice"),
                         "replacement must be visible across planner instances")

    def test_database_constraints_reject_malformed_or_duplicate_direct_writes(self):
        invalid = [
            ["Rice"],
            [{"id": "bad/id", "name": "Rice"}],
            [{"id": "x", "name": "Rice"}, {"id": "x", "name": "Beans"}],
            [{"id": "x", "name": "Peanut butter"},
             {"id": "y", "name": "PEANUT   BUTTER"}],
            [{"id": "x", "name": "line\nbreak"}],
            [{"id": "x", "name": ""}],
            [{"id": "x", "name": " Rice"}],
            [{"id": "x", "name": "Rice "}],
            [{"id": "x", "name": "x" * 101}],
            [{"id": "x", "name": "Rice", "extra": "value"}],
            [{"id": "x", "name": 9}],
            [{"id": str(index), "name": f"item {index}"} for index in range(51)],
        ]
        for index, ingredients in enumerate(invalid):
            with self.subTest(ingredients=ingredients), self.assertRaises(psycopg.errors.CheckViolation):
                with psycopg.connect(self.dsn) as connection:
                    connection.execute("INSERT INTO lp_account_pantry (user_id, ingredients) VALUES (%s, %s)",
                                       (f"bad-{index}", Jsonb(ingredients)))

    def test_pg16_lower_guard_is_partial_but_storage_read_rejects_c4_duplicate(self):
        ingredients = [{"id": "de-one", "name": "Straße"},
                       {"id": "de-two", "name": "STRASSE"}]
        with psycopg.connect(self.dsn) as connection:
            connection.execute("""INSERT INTO lp_account_pantry
                (user_id, revision, ingredients) VALUES (%s, 1, %s)""",
                ("lowercase-owner", Jsonb(ingredients)))
        # PG16 lower() does not encode full case-fold expansions such as ß -> ss.
        # The stricter API/storage validator still fails closed on direct DB writes.
        with self.assertRaisesRegex(ValueError, "Duplicate or empty pantry ingredient"):
            self.planner.read_pantry("lowercase-owner")

    def test_api_accepted_unicode_names_pass_the_database_constraint(self):
        ingredients = [{"id": "cafe", "name": "Crème brûlée"},
                       {"id": "rice", "name": "Rice"}]
        saved = self.planner.put_pantry("unicode-owner", 0, ingredients)
        self.assertEqual(1, saved.revision)
        self.assertEqual(saved, self.planner.read_pantry("unicode-owner"))

    def test_concurrent_writers_with_same_revision_allow_only_one_commit(self):
        from life_planner.storage import StalePantryError

        barrier = Barrier(2)

        def replace(name):
            barrier.wait(timeout=10)
            try:
                return self.planner.put_pantry(
                    "race-owner", 0, [{"id": "item", "name": name}]).revision
            except StalePantryError:
                return "stale"

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(replace, ("First item", "Second item")))
        self.assertEqual(1, results.count(1), results)
        self.assertEqual(1, results.count("stale"), results)
        self.assertEqual(1, self.planner.read_pantry("race-owner").revision)


if __name__ == "__main__":
    unittest.main()
