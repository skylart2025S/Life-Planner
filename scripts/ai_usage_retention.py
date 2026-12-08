#!/usr/bin/env python3
"""Explicit operator tool for previewing or batching old AI-usage cleanup.

This command has no schedule or automatic retention period. It requires an
exact cutoff date and a bounded batch size. Preview is the default; deletion
requires the separate ``--execute`` flag. Output is aggregate-only.
"""

import argparse
from datetime import date
import json
import os
import re
import sys
from collections.abc import Mapping


MAX_BATCH_ROWS = 1_000
_DATE_FORMAT = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$", re.ASCII)
_POSITIVE_INTEGER = re.compile(r"^[0-9]+$", re.ASCII)
_MAX_NUMERIC_CHARS = 16


class RetentionCLIError(Exception):
    """An error with a safe, non-sensitive message suitable for CLI output."""

    def __init__(self, code: str):
        if code not in {"invalid_arguments", "database_url_missing",
                        "database_operation_failed", "invalid_storage_result"}:
            code = "database_operation_failed"
        self.code = code
        super().__init__(code)


class _SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):  # noqa: ARG002 - don't echo values parsed by argparse
        raise RetentionCLIError("invalid_arguments") from None


def parse_cutoff(value: str) -> date:
    """Parse only the explicitly requested YYYY-MM-DD form."""
    if type(value) is not str or not _DATE_FORMAT.fullmatch(value):
        raise RetentionCLIError("invalid_arguments")
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        raise RetentionCLIError("invalid_arguments") from None
    if parsed.isoformat() != value:
        raise RetentionCLIError("invalid_arguments")
    return parsed


def parse_max_rows(value: str) -> int:
    """Parse a positive, ASCII-decimal row limit no larger than the batch cap."""
    if (type(value) is not str or len(value) > _MAX_NUMERIC_CHARS
            or not _POSITIVE_INTEGER.fullmatch(value)):
        raise RetentionCLIError("invalid_arguments")
    # Bound the string before integer conversion so arbitrarily long input is
    # rejected without relying on Python's integer-string conversion limit.
    normalized = value.lstrip("0") or "0"
    maximum = str(MAX_BATCH_ROWS)
    if len(normalized) > len(maximum) or (
            len(normalized) == len(maximum) and normalized > maximum):
        raise RetentionCLIError("invalid_arguments")
    result = int(normalized)
    if result < 1:
        raise RetentionCLIError("invalid_arguments")
    return result


def _default_planner_factory(dsn: str):
    # Keep this import lazy so argument validation and fake-based tests don't
    # need a database driver or construct a database client.
    from life_planner.storage import PostgresPlanner

    return PostgresPlanner(dsn)


def cleanup_ai_usage(*, cutoff: date, max_rows: int, execute: bool,
                     env: Mapping | None = None, planner_factory=None) -> dict:
    """Preview or execute exactly one bounded batch via the storage contract.

    The returned object contains only aggregate metadata. Callers may inject a
    fake planner for tests; the default planner is created from DATABASE_URL.
    """
    if type(cutoff) is not date:
        raise RetentionCLIError("invalid_arguments")
    if (type(max_rows) is not int or not 1 <= max_rows <= MAX_BATCH_ROWS
            or type(execute) is not bool):
        raise RetentionCLIError("invalid_arguments")

    environment = os.environ if env is None else env
    dsn = environment.get("DATABASE_URL") if isinstance(environment, Mapping) else None
    if type(dsn) is not str or not dsn.strip():
        raise RetentionCLIError("database_url_missing")

    try:
        factory = _default_planner_factory if planner_factory is None else planner_factory
        planner = factory(dsn)
        operation = (planner.execute_ai_usage_cleanup if execute
                     else planner.preview_ai_usage_cleanup)
        count = operation(cutoff, max_rows)
    except Exception:
        # Database exceptions can include DSNs and SQL parameters. Never expose
        # exception text, chained errors, or a traceback from this boundary.
        raise RetentionCLIError("database_operation_failed") from None

    if type(count) is not int or not 0 <= count <= max_rows:
        raise RetentionCLIError("invalid_storage_result")

    return {
        "mode": "execute" if execute else "dry_run",
        "before": cutoff.isoformat(),
        "max_rows": max_rows,
        "count": count,
        # This says the returned batch filled its requested bound. It does not
        # claim that another eligible row exists beyond the batch.
        "batch_full": count == max_rows,
    }


def _parser() -> argparse.ArgumentParser:
    parser = _SafeArgumentParser(
        description="Preview or execute one bounded AI-usage retention cleanup batch."
    )
    parser.add_argument("--before", required=True, metavar="YYYY-MM-DD",
                        help="Delete/check records created before this exact UTC date.")
    parser.add_argument("--max-rows", required=True, metavar="N",
                        help=f"Maximum rows in this batch (1-{MAX_BATCH_ROWS}).")
    parser.add_argument("--execute", action="store_true",
                        help="Execute this one batch. Omit to preview only.")
    return parser


def main(argv=None, *, env=None, planner_factory=None, stdout=None, stderr=None) -> int:
    """CLI entry point; errors are stable codes and never echo secrets/values."""
    output = sys.stdout if stdout is None else stdout
    errors = sys.stderr if stderr is None else stderr
    try:
        args = _parser().parse_args(argv)
        cutoff = parse_cutoff(args.before)
        max_rows = parse_max_rows(args.max_rows)
        result = cleanup_ai_usage(cutoff=cutoff, max_rows=max_rows,
                                  execute=args.execute, env=env,
                                  planner_factory=planner_factory)
    except RetentionCLIError as error:
        errors.write(json.dumps({"error": error.code}, sort_keys=True) + "\n")
        return 2 if error.code == "invalid_arguments" else 1

    output.write(json.dumps(result, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
