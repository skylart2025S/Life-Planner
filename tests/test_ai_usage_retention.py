"""Bounded AI-usage cleanup validation and isolated PostgreSQL transaction tests."""

from datetime import date, datetime, timedelta
import os
import unittest
from uuid import uuid4

class AIUsageCleanupValidationTests(unittest.TestCase):
    def test_inputs_are_strict_and_rejected_before_database_use(self):
        from life_planner.storage import PostgresPlanner
        planner = PostgresPlanner("invalid conninfo must not be parsed")
        invalid_cutoffs = (None, datetime(2026, 12, 1), "2026-12-01", 20261201)
        invalid_batches = (None, True, False, 0, -1, 1001, 1.0, "1")
        for method in (planner.preview_ai_usage_cleanup, planner.execute_ai_usage_cleanup):
            for cutoff in invalid_cutoffs:
                with self.subTest(method=method.__name__, cutoff=cutoff), self.assertRaises(ValueError):
                    method(cutoff, 1)
            for max_rows in invalid_batches:
                with self.subTest(method=method.__name__, max_rows=max_rows), self.assertRaises(ValueError):
                    method(date(2026, 12, 1), max_rows)


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class AIUsageCleanupPostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import conninfo_to_dict, make_conninfo
        cls.psycopg = psycopg
        cls.sql = sql
        cls.conninfo_to_dict = conninfo_to_dict
        cls.make_conninfo = make_conninfo

    def setUp(self):
        from life_planner.storage import PostgresPlanner, migrate
        self.schema = "lp_usage_cleanup_" + uuid4().hex
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("CREATE SCHEMA {}").format(self.sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = type(self).conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = type(self).make_conninfo(TEST_DSN, options=options +
                                 f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        migrate(self.dsn)
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA {} CASCADE").format(self.sql.Identifier(self.schema)))

    def db_clock(self):
        with self.psycopg.connect(self.dsn) as connection:
            return connection.execute("""SELECT timezone('UTC', statement_timestamp())::date,
                statement_timestamp()""").fetchone()

    def insert_row(self, owner, usage_date, short_window_started_at="-infinity"):
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("""INSERT INTO lp_ai_daily_usage
                (user_id, usage_date, request_count, short_window_started_at,
                 short_window_request_count) VALUES (%s, %s, 1, %s, 1)""",
                (owner, usage_date, short_window_started_at))

    def rows(self, owner=None):
        query = "SELECT user_id, usage_date, request_count FROM lp_ai_daily_usage"
        args = ()
        if owner is not None:
            query += " WHERE user_id = %s"
            args = (owner,)
        query += " ORDER BY usage_date, user_id"
        with self.psycopg.connect(self.dsn) as connection:
            return connection.execute(query, args).fetchall()

    def test_preview_is_bounded_aggregate_only_and_never_writes(self):
        today, now = self.db_clock()
        cutoff = today - timedelta(days=1)
        for owner, usage_date in (("a-old", today - timedelta(days=6)),
                                  ("b-old", today - timedelta(days=5)),
                                  ("c-old", today - timedelta(days=4))):
            self.insert_row(owner, usage_date)
        self.insert_row("recent", today - timedelta(days=9), now - timedelta(hours=23))
        before = self.rows()
        result = self.planner.preview_ai_usage_cleanup(cutoff, 2)
        self.assertEqual(2, result)
        self.assertIs(type(result), int)
        self.assertEqual(before, self.rows())

    def test_cutoff_uses_database_utc_yesterday_boundary(self):
        today, _ = self.db_clock()
        yesterday = today - timedelta(days=1)
        self.assertEqual(0, self.planner.preview_ai_usage_cleanup(yesterday, 10))
        with self.assertRaisesRegex(ValueError, "UTC yesterday"):
            self.planner.preview_ai_usage_cleanup(today, 10)
        with self.assertRaisesRegex(ValueError, "UTC yesterday"):
            self.planner.execute_ai_usage_cleanup(today, 10)

    def test_execute_removes_only_expired_rows_up_to_batch_and_is_idempotent(self):
        today, now = self.db_clock()
        yesterday = today - timedelta(days=1)
        expired_dates = [today - timedelta(days=5), today - timedelta(days=4),
                         today - timedelta(days=3), today - timedelta(days=2)]
        for index, usage_date in enumerate(expired_dates):
            self.insert_row(f"expired-{index}", usage_date)
        self.insert_row("active-recent", today - timedelta(days=8), now - timedelta(hours=12))
        self.insert_row("active-near-window", today - timedelta(days=8), now - timedelta(hours=23, minutes=59))
        self.insert_row("active-future", today - timedelta(days=8), now + timedelta(minutes=5))
        self.insert_row("yesterday", yesterday, now - timedelta(days=3))
        self.insert_row("today", today, now - timedelta(days=3))
        self.insert_row("future-day", today + timedelta(days=1), now - timedelta(days=3))

        self.assertEqual(2, self.planner.execute_ai_usage_cleanup(yesterday, 2))
        self.assertEqual(2, len([row for row in self.rows() if row[0].startswith("expired-")]))
        self.assertEqual(2, self.planner.execute_ai_usage_cleanup(yesterday, 2))
        self.assertEqual(0, self.planner.execute_ai_usage_cleanup(yesterday, 2))
        remaining = {row[0] for row in self.rows()}
        self.assertEqual({"active-recent", "active-near-window", "active-future",
                          "yesterday", "today", "future-day"}, remaining)

    def test_current_day_admission_remains_available_after_cleanup(self):
        today, now = self.db_clock()
        self.insert_row("current-admission", today, now)
        self.insert_row("old-eligible", today - timedelta(days=3))
        self.assertEqual(1, self.planner.execute_ai_usage_cleanup(today - timedelta(days=1), 10))
        self.assertTrue(self.planner.admit_ai_request("current-admission", 2, 2, 60))
        current = {row[0]: row for row in self.rows()}["current-admission"]
        self.assertEqual(2, current[2])

    def test_execute_skips_rows_locked_by_other_transactions(self):
        today, _ = self.db_clock()
        cutoff = today - timedelta(days=1)
        self.insert_row("locked-first", today - timedelta(days=5))
        self.insert_row("free-second", today - timedelta(days=4))
        with self.psycopg.connect(self.dsn) as locker:
            locked = locker.execute("""SELECT user_id FROM lp_ai_daily_usage
                WHERE user_id = 'locked-first' FOR UPDATE""").fetchone()
            self.assertEqual("locked-first", locked[0])
            self.assertEqual(1, self.planner.execute_ai_usage_cleanup(cutoff, 1))
            self.assertEqual({"locked-first"}, {row[0] for row in self.rows()})

    def test_delete_failure_rolls_back_the_entire_batch(self):
        today, _ = self.db_clock()
        self.insert_row("rollback-a", today - timedelta(days=5))
        self.insert_row("rollback-b", today - timedelta(days=4))
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("""CREATE FUNCTION reject_usage_cleanup() RETURNS trigger
                LANGUAGE plpgsql AS $$ BEGIN
                    IF OLD.user_id = 'rollback-b' THEN RAISE EXCEPTION 'test rollback'; END IF;
                    RETURN OLD;
                END; $$""")
            connection.execute("""CREATE TRIGGER reject_usage_cleanup_before_delete
                BEFORE DELETE ON lp_ai_daily_usage FOR EACH ROW
                EXECUTE FUNCTION reject_usage_cleanup()""")
        with self.assertRaises(self.psycopg.Error):
            self.planner.execute_ai_usage_cleanup(today - timedelta(days=1), 10)
        self.assertEqual({"rollback-a", "rollback-b"}, {row[0] for row in self.rows()})


if __name__ == "__main__":
    unittest.main()
