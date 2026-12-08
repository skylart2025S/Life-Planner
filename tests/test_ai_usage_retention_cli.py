"""Fake-only tests for the explicit AI-usage retention operator CLI."""

from datetime import date, datetime
import io
import json
import unittest

from scripts.ai_usage_retention import (
    MAX_BATCH_ROWS,
    RetentionCLIError,
    cleanup_ai_usage,
    main,
    parse_cutoff,
    parse_max_rows,
)


class FakePlanner:
    def __init__(self, *, preview_count=0, execute_count=0, failure=None):
        self.preview_count = preview_count
        self.execute_count = execute_count
        self.failure = failure
        self.preview_calls = []
        self.execute_calls = []

    def preview_ai_usage_cleanup(self, cutoff, max_rows):
        self.preview_calls.append((cutoff, max_rows))
        if self.failure:
            raise self.failure
        return self.preview_count

    def execute_ai_usage_cleanup(self, cutoff, max_rows):
        self.execute_calls.append((cutoff, max_rows))
        if self.failure:
            raise self.failure
        return self.execute_count


class AiUsageRetentionCLITests(unittest.TestCase):
    def make_main(self, argv, planner, env=None):
        stdout, stderr = io.StringIO(), io.StringIO()
        factory_calls = []

        def factory(dsn):
            factory_calls.append(dsn)
            return planner

        environment = ({"DATABASE_URL": "postgresql://private-user:secret@db/app"}
                       if env is None else env)
        status = main(argv, env=environment,
                      planner_factory=factory, stdout=stdout, stderr=stderr)
        return status, stdout.getvalue(), stderr.getvalue(), factory_calls

    def test_missing_required_arguments_return_safe_validation_error(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        status = main([], env={"DATABASE_URL": "unused-secret"}, stdout=stdout, stderr=stderr)

        self.assertEqual(2, status)
        self.assertEqual("", stdout.getvalue())
        self.assertEqual({"error": "invalid_arguments"}, json.loads(stderr.getvalue()))
        self.assertNotIn("unused-secret", stderr.getvalue())

    def test_cutoff_requires_exact_iso_calendar_date(self):
        self.assertEqual(date(2026, 12, 8), parse_cutoff("2026-12-08"))
        for invalid in ("20261208", "2026-2-08", "2026-12-8", "2026-02-30",
                        "2026-12-08T00:00:00Z", "2026/12/08", "postgresql://secret@host"):
            with self.subTest(invalid=invalid), self.assertRaises(RetentionCLIError):
                parse_cutoff(invalid)

    def test_max_rows_requires_bounded_positive_ascii_integer(self):
        self.assertEqual(1, parse_max_rows("1"))
        self.assertEqual(MAX_BATCH_ROWS, parse_max_rows(str(MAX_BATCH_ROWS)))
        for invalid in ("0", "-1", "+1", "1.0", "1e2", "１２", "1001", "9" * 5000):
            with self.subTest(invalid=invalid[:20]), self.assertRaises(RetentionCLIError):
                parse_max_rows(invalid)

    def test_dry_run_is_default_and_only_calls_preview(self):
        planner = FakePlanner(preview_count=7, execute_count=9)
        status, stdout, stderr, factories = self.make_main(
            ["--before", "2026-12-01", "--max-rows", "10"], planner)

        self.assertEqual(0, status)
        self.assertEqual("", stderr)
        self.assertEqual([], planner.execute_calls)
        self.assertEqual([(date(2026, 12, 1), 10)], planner.preview_calls)
        self.assertEqual(["postgresql://private-user:secret@db/app"], factories)
        self.assertEqual({"mode": "dry_run", "before": "2026-12-01", "max_rows": 10,
                          "count": 7, "batch_full": False}, json.loads(stdout))

    def test_execute_requires_the_separate_flag_and_calls_one_bounded_batch(self):
        planner = FakePlanner(preview_count=2, execute_count=4)
        status, stdout, stderr, _ = self.make_main(
            ["--before", "2026-12-01", "--max-rows", "4", "--execute"], planner)

        self.assertEqual(0, status)
        self.assertEqual("", stderr)
        self.assertEqual([], planner.preview_calls)
        self.assertEqual([(date(2026, 12, 1), 4)], planner.execute_calls)
        self.assertEqual("execute", json.loads(stdout)["mode"])
        self.assertTrue(json.loads(stdout)["batch_full"])

    def test_invalid_cli_values_do_not_echo_input_or_create_database_client(self):
        secret = "postgresql://operator:super-secret@db/private"
        for args in (("--before", secret, "--max-rows", "1"),
                     ("--before", "2026-12-01", "--max-rows", secret),
                     ("--before", "2026-12-01", "--max-rows", "1001")):
            with self.subTest(args=args):
                planner = FakePlanner()
                status, stdout, stderr, factories = self.make_main(list(args), planner)
                self.assertEqual(2, status)
                self.assertEqual("", stdout)
                self.assertEqual({"error": "invalid_arguments"}, json.loads(stderr))
                self.assertNotIn(secret, stderr)
                self.assertEqual([], factories)
                self.assertEqual([], planner.preview_calls)
                self.assertEqual([], planner.execute_calls)

    def test_database_url_is_required_but_never_echoed(self):
        planner = FakePlanner()
        status, stdout, stderr, factories = self.make_main(
            ["--before", "2026-12-01", "--max-rows", "1"], planner, env={})

        self.assertEqual(1, status)
        self.assertEqual("", stdout)
        self.assertEqual({"error": "database_url_missing"}, json.loads(stderr))
        self.assertEqual([], factories)

    def test_database_errors_are_generic_and_redacted(self):
        secret_error = RuntimeError("password=top-secret dsn=postgresql://private/db")
        planner = FakePlanner(failure=secret_error)
        for execute, args in ((False, []), (True, ["--execute"])):
            with self.subTest(execute=execute):
                status, stdout, stderr, _ = self.make_main(
                    ["--before", "2026-12-01", "--max-rows", "2", *args], planner)
                self.assertEqual(1, status)
                self.assertEqual("", stdout)
                self.assertEqual({"error": "database_operation_failed"}, json.loads(stderr))
                self.assertNotIn("top-secret", stderr)
                self.assertNotIn("private/db", stderr)

    def test_output_contains_only_aggregate_fields_and_never_dsn_or_owner(self):
        planner = FakePlanner(preview_count=0)
        status, stdout, _, _ = self.make_main(
            ["--before", "2026-12-01", "--max-rows", "1"], planner)
        payload = json.loads(stdout)

        self.assertEqual(0, status)
        self.assertEqual({"mode", "before", "max_rows", "count", "batch_full"},
                         set(payload))
        self.assertNotIn("postgresql", stdout)
        self.assertNotIn("secret", stdout)
        self.assertNotIn("user_id", stdout)
        self.assertNotIn("provider", stdout)

    def test_helper_boundary_rejects_bool_datetime_and_invalid_flag(self):
        planner = FakePlanner()
        for cutoff, max_rows, execute in (
                (datetime(2026, 12, 1), 1, False),
                (date(2026, 12, 1), True, False),
                (date(2026, 12, 1), 1, 1),
                (date(2026, 12, 1), MAX_BATCH_ROWS + 1, False)):
            with self.subTest(cutoff=cutoff, max_rows=max_rows, execute=execute):
                with self.assertRaises(RetentionCLIError):
                    cleanup_ai_usage(cutoff=cutoff, max_rows=max_rows, execute=execute,
                                     env={"DATABASE_URL": "unused"},
                                     planner_factory=lambda _dsn: planner)
        self.assertEqual([], planner.preview_calls)
        self.assertEqual([], planner.execute_calls)

    def test_invalid_storage_counts_fail_closed_without_echoing_rows(self):
        for value in (True, -1, MAX_BATCH_ROWS + 1, "private-row"):
            with self.subTest(value=value):
                planner = FakePlanner(preview_count=value)
                with self.assertRaises(RetentionCLIError) as caught:
                    cleanup_ai_usage(cutoff=date(2026, 12, 1), max_rows=5,
                                     execute=False, env={"DATABASE_URL": "unused"},
                                     planner_factory=lambda _dsn: planner)
                self.assertEqual("invalid_storage_result", caught.exception.code)
                self.assertNotIn("private-row", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
