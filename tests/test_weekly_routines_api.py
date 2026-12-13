"""Strict API and PostgreSQL contracts for account-backed weekly routines."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
import os
from threading import Barrier
import unittest
from unittest.mock import patch
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from test_auth import ISSUER, SignedIdentityFixture
from test_wardrobe_api import LocalASGIClient


def routine(changes=None, *, rule_changes=None):
    rule = {"id": "monday", "title": "Morning walk", "kind": "personal",
            "timeZone": "UTC", "startDate": "2026-01-05", "endDate": "2026-01-11",
            "localStartTime": "08:30", "durationMinutes": 60, "weekdays": [1]}
    rule.update(rule_changes or {})
    item = {"rule": rule, "paused": False, "skippedDates": [], "choices": []}
    item.update(changes or {})
    return item


class WeeklyRoutineModelTests(unittest.TestCase):
    def test_accepts_version_one_device_shape_and_empty_collection(self):
        from apps.api.models import RoutinesPutRequest

        request = RoutinesPutRequest.model_validate({"expected_revision": 0,
                                                       "routines": [routine()]})
        self.assertEqual("monday", request.routines[0].rule.id)
        self.assertEqual([1], request.routines[0].rule.weekdays)
        self.assertEqual([], RoutinesPutRequest.model_validate({"expected_revision": 0,
                                                                "routines": []}).routines)

    def test_rejects_extra_fields_bad_types_duplicates_and_oversize(self):
        from apps.api.models import RoutinesPutRequest

        invalid = [
            {"expected_revision": True, "routines": []},
            {"expected_revision": 0, "owner_id": "other", "routines": []},
            {"expected_revision": 0, "routines": [{**routine(), "outfit": {}}]},
            {"expected_revision": 0, "routines": [routine(), routine()]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"id": "bad/id"})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"kind": "other"})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"weekdays": [1, 1]})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"durationMinutes": True})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"timeZone": "No/Such_Zone"})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"localStartTime": "25:00"})]},
            {"expected_revision": 0, "routines": [routine(rule_changes={"endDate": "2027-01-06"})]},
            {"expected_revision": 0, "routines": [routine({"paused": 1})]},
            {"expected_revision": 0, "routines": [routine({"generated": []})]},
            {"expected_revision": 0, "routines": [routine({"choices": [{"date": "2026-01-05",
                "instant": "2026-01-05T08:30:00Z", "resolved": True}]})]},
            {"expected_revision": 0, "routines": [routine({"skippedDates": ["2026-01-06"]})]},
            {"expected_revision": 0, "routines": [routine({"skippedDates": ["2026-01-05", "2026-01-05"]})]},
            {"expected_revision": 0, "routines": [routine({"choices": [
                {"date": "2026-01-05", "instant": "2026-01-05T08:30:00.000Z"},
                {"date": "2026-01-05", "instant": "2026-01-05T08:30:00.000Z"}]})]},
            {"expected_revision": 0, "routines": [routine()] * 101},
        ]
        for payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                RoutinesPutRequest.model_validate(payload)

    def test_dst_choice_must_match_exact_zone_options_and_sunday_is_zero(self):
        from life_planner.storage import _validate_weekly_routines

        spring = routine(rule_changes={"id": "spring", "timeZone": "America/New_York",
            "startDate": "2026-03-08", "endDate": "2026-03-08",
            "localStartTime": "02:30", "weekdays": [0]},
            changes={"choices": [{"date": "2026-03-08",
                                  "instant": "2026-03-08T07:30:00.000Z"}]})
        self.assertEqual([spring], _validate_weekly_routines([spring]))
        forged = {**spring, "choices": [{"date": "2026-03-08",
                                         "instant": "2026-03-08T05:30:00.000Z"}]}
        # 05:30Z is not one of the gap shifts for the requested 02:30 wall time.
        with self.assertRaisesRegex(ValueError, "not a valid option"):
            _validate_weekly_routines([forged])
        wrong_weekday = {**spring, "rule": {**spring["rule"], "weekdays": [1]}}
        with self.assertRaisesRegex(ValueError, "DST choice"):
            _validate_weekly_routines([wrong_weekday])

    def test_collection_enforces_active_occurrence_and_storage_size_bounds(self):
        from life_planner.storage import _validate_weekly_routines

        def bounded(identifier):
            start = date(2026, 1, 1)
            return routine({"skippedDates": [
                (start + timedelta(days=index)).isoformat() for index in range(110)
            ]}, rule_changes={"id": identifier, "startDate": "2026-01-01",
                "endDate": "2027-01-01", "weekdays": [0, 1, 2, 3, 4, 5, 6]})

        at_limit = bounded("at-limit")
        self.assertEqual([at_limit], _validate_weekly_routines([at_limit]))
        over_limit = {**at_limit, "skippedDates": []}
        with self.assertRaisesRegex(ValueError, "256 generated occurrences"):
            _validate_weekly_routines([over_limit])
        # The v1 UI skips expansion for paused rules during state validation.
        paused_over_limit = routine({"paused": True}, rule_changes={
            "id": "paused-wide", "startDate": "2026-01-01", "endDate": "2027-01-01",
            "weekdays": [0, 1, 2, 3, 4, 5, 6]})
        self.assertEqual([paused_over_limit], _validate_weekly_routines([paused_over_limit]))

        # Each rule may reach 256 while the collection's active resolved
        # occurrence cap remains 500.
        with self.assertRaisesRegex(ValueError, "500 active"):
            _validate_weekly_routines([bounded("wide"), bounded("wide-two")])
        # Paused definitions do not contribute active instances, so this can
        # exercise the aggregate byte cap without being rejected by occurrence count.
        start = date(2026, 1, 1)
        paused = routine({"paused": True, "skippedDates": [
            (start + timedelta(days=index)).isoformat() for index in range(365)
        ]}, rule_changes={"title": "🧵" * 200, "startDate": "2026-01-01",
                          "endDate": "2026-12-31", "weekdays": [0, 1, 2, 3, 4, 5, 6]})
        # Paused rules with all valid dates skipped stay below the active cap;
        # these maximum-size Unicode entries exceed the aggregate byte limit.
        collection = [{**paused, "rule": {**paused["rule"], "id": f"p-{i}"}}
                      for i in range(100)]
        with self.assertRaises(ValueError):
            _validate_weekly_routines(collection)


class WeeklyRoutineRouteTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.storage import WeeklyRoutineSnapshot

        self.owner = derive_owner(ISSUER, "alice")
        self.app = create_app(self.settings())
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.empty = WeeklyRoutineSnapshot(0, ())
        self.saved = WeeklyRoutineSnapshot(1, (routine(),))
        self.read = self.enterContext(patch.object(
            self.app.state.planner, "read_routines", return_value=self.empty))
        self.write = self.enterContext(patch.object(
            self.app.state.planner, "put_routines", return_value=self.saved))

    def test_read_defaults_to_empty_and_uses_verified_owner_only(self):
        response = self.client.get("/v1/routines", headers={**self.headers, "X-User-ID": "bob"})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual({"version": 1, "revision": 0, "routines": []}, response.json())
        self.read.assert_called_once_with(self.owner)

    def test_put_replaces_rules_and_uses_verified_owner_and_revision(self):
        response = self.client.put("/v1/routines", headers=self.headers,
            json={"expected_revision": 0, "routines": [routine()]})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual(1, response.json()["revision"])
        self.assertEqual("monday", response.json()["routines"][0]["rule"]["id"])
        self.write.assert_called_once_with(self.owner, 0, [routine()])

    def test_auth_query_body_owner_and_forged_dst_choice_fail_closed(self):
        self.assertEqual(401, self.client.get("/v1/routines").status_code)
        self.assertEqual(400, self.client.get("/v1/routines?owner=bob", headers=self.headers).status_code)
        wrong_owner = self.client.put("/v1/routines", headers=self.headers,
            json={"expected_revision": 0, "owner_id": "bob", "routines": []})
        self.assertEqual(400, wrong_owner.status_code)
        forged = routine(rule_changes={"id": "spring", "timeZone": "America/New_York",
            "startDate": "2026-03-08", "endDate": "2026-03-08",
            "localStartTime": "02:30", "weekdays": [0]},
            changes={"choices": [{"date": "2026-03-08",
                                  "instant": "2026-03-08T05:30:00.000Z"}]})
        response = self.client.put("/v1/routines", headers=self.headers,
            json={"expected_revision": 0, "routines": [forged]})
        self.assertEqual(400, response.status_code, response.text)
        self.write.assert_not_called()

    def test_stale_revision_maps_to_conflict_without_leaking_storage_text(self):
        from life_planner.storage import StaleRoutinesError
        self.write.side_effect = StaleRoutinesError("private stale details")
        response = self.client.put("/v1/routines", headers=self.headers,
            json={"expected_revision": 0, "routines": [routine()]})
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("routines_conflict", response.json()["error"]["code"])
        self.assertNotIn("private", response.text.lower())


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class WeeklyRoutinePostgresTests(unittest.TestCase):
    def setUp(self):
        self.schema = "lp_routines_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options +
            f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        from life_planner.storage import PostgresPlanner, migrate
        migrate(self.dsn)
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.schema)))

    def test_empty_owner_cas_and_cross_owner_isolation(self):
        from life_planner.storage import StaleRoutinesError, WeeklyRoutineSnapshot
        self.assertEqual(WeeklyRoutineSnapshot(0, ()), self.planner.read_routines("alice"))
        first = self.planner.put_routines("alice", 0, [routine()])
        self.assertEqual(1, first.revision)
        self.assertEqual(WeeklyRoutineSnapshot(0, ()), self.planner.read_routines("bob"))
        with self.assertRaises(StaleRoutinesError):
            self.planner.put_routines("alice", 0, [])
        self.assertEqual(first, self.planner.read_routines("alice"))
        second = self.planner.put_routines("alice", 1, [])
        self.assertEqual(2, second.revision)
        self.assertEqual(WeeklyRoutineSnapshot(0, ()), self.planner.read_routines("bob"))

    def test_concurrent_first_replacements_allow_only_one_writer(self):
        from life_planner.storage import StaleRoutinesError
        barrier = Barrier(2)
        def save(title):
            candidate = routine(rule_changes={"title": title})
            barrier.wait(timeout=10)
            try:
                return self.planner.put_routines("race-owner", 0, [candidate]).revision
            except StaleRoutinesError:
                return "stale"
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, ("One", "Two")))
        self.assertEqual(1, results.count(1), results)
        self.assertEqual(1, results.count("stale"), results)
        self.assertEqual(1, self.planner.read_routines("race-owner").revision)

    def test_trigger_failure_rolls_back_first_insert_and_revision(self):
        from life_planner.storage import WeeklyRoutineSnapshot
        with psycopg.connect(self.dsn) as connection:
            connection.execute("""CREATE FUNCTION routine_test_reject() RETURNS trigger
                LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced test rollback'; END $$""")
            connection.execute("""CREATE TRIGGER routine_test_reject_update BEFORE UPDATE
                ON lp_account_weekly_routines FOR EACH ROW EXECUTE FUNCTION routine_test_reject()""")
        try:
            with self.assertRaises(psycopg.errors.RaiseException):
                self.planner.put_routines("rollback-owner", 0, [routine()])
        finally:
            with psycopg.connect(self.dsn) as connection:
                connection.execute("DROP TRIGGER routine_test_reject_update ON lp_account_weekly_routines")
                connection.execute("DROP FUNCTION routine_test_reject()")
        self.assertEqual(WeeklyRoutineSnapshot(0, ()), self.planner.read_routines("rollback-owner"))

    def test_migration_constraint_rejects_extra_fields_and_preserves_stored_value(self):
        import json
        from psycopg.types.json import Jsonb

        saved = self.planner.put_routines("alice", 0, [routine()])
        invalid = json.loads(json.dumps(routine()))
        invalid["outfit"] = {"id": "not-in-this-slice"}
        with self.assertRaises(psycopg.errors.CheckViolation):
            with psycopg.connect(self.dsn) as connection:
                connection.execute("UPDATE lp_account_weekly_routines SET routines = %s WHERE user_id = %s",
                                   (Jsonb([invalid]), "alice"))
        too_many = routine(rule_changes={"id": "wide", "startDate": "2026-01-01",
            "endDate": "2027-01-01", "weekdays": [0, 1, 2, 3, 4, 5, 6]})
        with self.assertRaises(psycopg.errors.CheckViolation):
            with psycopg.connect(self.dsn) as connection:
                connection.execute("UPDATE lp_account_weekly_routines SET routines = %s WHERE user_id = %s",
                                   (Jsonb([too_many]), "alice"))
        self.assertEqual(saved, self.planner.read_routines("alice"))


if __name__ == "__main__":
    unittest.main()
