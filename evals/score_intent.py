"""Offline scorer for recorded intent outputs; it never invokes a provider."""

import argparse
from collections import Counter
import importlib.util
import json
from pathlib import Path
import re
import sys
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CASES = ROOT / "evals" / "intent_cases.jsonl"
CANDIDATE_CASES = ROOT / "evals" / "intent_candidate_cases.jsonl"
ALLOWED_EXPECTED = {
    "move": {"type", "item_id", "new_start"},
    "clarification": {"type"},
    "unsupported": {"type"},
    "failure": {"type", "code"},
}
ALLOWED_ACTUAL = {
    "move": {"type", "item_id", "new_start"},
    "clarification": {"type", "question"},
    "unsupported": {"type", "reason"},
    "failure": {"type", "code"},
}


def _read_jsonl(path):
    records = []
    try:
        with Path(path).open(encoding="utf-8") as source:
            for line_number, line in enumerate(source, 1):
                if not line.strip():
                    continue
                try:
                    value = json.loads(line, object_pairs_hook=_unique_object,
                                       parse_constant=_bad_constant)
                except (json.JSONDecodeError, ValueError) as exc:
                    raise ValueError(f"{path}:{line_number}: invalid JSON record") from exc
                if type(value) is not dict:
                    raise ValueError(f"{path}:{line_number}: record must be an object")
                records.append(value)
    except OSError as exc:
        raise ValueError(f"Unable to read {path}") from exc
    return records


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _bad_constant(_value):
    raise ValueError("invalid JSON constant")


def _is_candidate_corpus(cases):
    return any(type(case) is dict and "category" in case for case in cases)


def _candidate_validator():
    """Load the strict candidate validator lazily; the legacy corpus stays independent."""
    path = ROOT / "evals" / "validate_candidate_intent_cases.py"
    spec = importlib.util.spec_from_file_location("candidate_intent_case_validator", path)
    if spec is None or spec.loader is None:
        raise ValueError("candidate corpus validator is unavailable")
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except (OSError, ImportError):
        raise ValueError("candidate corpus validator is unavailable") from None
    return module


def _validate_cases(cases):
    if not cases:
        raise ValueError("case corpus is empty")
    seen = set()
    for case in cases:
        if set(case) != {"id", "critical", "message", "context", "expected"}:
            raise ValueError("case has unexpected or missing fields")
        case_id = case["id"]
        if (type(case_id) is not str or re.fullmatch(r"[a-z0-9_]{1,80}", case_id) is None or case_id in seen
                or type(case["critical"]) is not bool or type(case["message"]) is not str
                or not case["message"].strip()):
            raise ValueError("case ID, critical flag, or message is invalid")
        seen.add(case_id)
        context = case["context"]
        if (type(context) is not dict or set(context) != {"timezone", "now", "items"}
                or type(context["timezone"]) is not str or type(context["now"]) is not str
                or type(context["items"]) is not list):
            raise ValueError(f"{case_id}: context is invalid")
        try:
            ZoneInfo(context["timezone"])
            now = datetime.fromisoformat(context["now"].replace("Z", "+00:00"))
            if now.tzinfo is None:
                raise ValueError
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError(f"{case_id}: context timezone or current time is invalid") from None
        item_ids = set()
        for item in context["items"]:
            fields = {"id", "title", "kind", "start", "end", "linked_to", "fixed"}
            if type(item) is not dict or set(item) != fields:
                raise ValueError(f"{case_id}: context item fields are invalid")
            item_id = item["id"]
            if (type(item_id) is not str or re.fullmatch(r"[A-Za-z0-9_-]{1,128}", item_id) is None
                    or item_id in item_ids or type(item["title"]) is not str
                    or not item["title"].strip() or len(item["title"]) > 200
                    or type(item["kind"]) is not str or not item["kind"]
                    or type(item["fixed"]) is not bool
                    or item["linked_to"] is not None and type(item["linked_to"]) is not str):
                raise ValueError(f"{case_id}: context item values are invalid")
            for field in ("start", "end"):
                try:
                    instant = datetime.fromisoformat(item[field].replace("Z", "+00:00"))
                    if instant.tzinfo is None:
                        raise ValueError
                except (AttributeError, ValueError):
                    raise ValueError(f"{case_id}: context item time is invalid") from None
            item_ids.add(item_id)
        if any(item["linked_to"] is not None and item["linked_to"] not in item_ids
               for item in context["items"]):
            raise ValueError(f"{case_id}: context item link is invalid")
        expected = case["expected"]
        if (type(expected) is not dict or type(expected.get("type")) is not str
                or expected["type"] not in ALLOWED_EXPECTED):
            raise ValueError(f"{case_id}: expected outcome is invalid")
        outcome_type = expected["type"]
        if set(expected) != ALLOWED_EXPECTED[outcome_type]:
            raise ValueError(f"{case_id}: expected outcome fields are invalid")
        if outcome_type == "move" and (any(type(expected[field]) is not str or not expected[field]
                                            for field in ("item_id", "new_start"))
                                        or expected["item_id"] not in item_ids):
            raise ValueError(f"{case_id}: expected move fields are invalid")
        if outcome_type == "move":
            try:
                expected_start = datetime.fromisoformat(expected["new_start"].replace("Z", "+00:00"))
                if expected_start.tzinfo is None or expected["new_start"].endswith("-00:00"):
                    raise ValueError
            except ValueError:
                raise ValueError(f"{case_id}: expected move time is invalid") from None
        if outcome_type == "failure":
            if (type(expected["code"]) is not str or expected["code"] not in {
                    "timeout", "provider_error", "invalid_output", "invalid_move"}):
                raise ValueError(f"{case_id}: expected failure code is invalid")
    return seen


def _validate_actual(case_id, outcome):
    if type(outcome) is not dict or type(outcome.get("type")) is not str:
        return False
    kind = outcome["type"]
    if type(kind) is not str or kind not in ALLOWED_ACTUAL or set(outcome) != ALLOWED_ACTUAL[kind]:
        return False
    if kind == "move":
        return all(type(outcome[field]) is str and outcome[field]
                   for field in ("item_id", "new_start"))
    if kind in ("clarification", "unsupported"):
        field = "question" if kind == "clarification" else "reason"
        return type(outcome[field]) is str and bool(outcome[field].strip()) and len(outcome[field]) <= 500
    return True


def score(cases, predictions, *, candidate=False):
    """Return strict exact-outcome scores; missing, extra, or malformed outputs fail."""
    candidate_mode = candidate or _is_candidate_corpus(cases)
    if candidate_mode:
        # The public candidate set has a stricter reviewed roster/category gate.
        # Validate it before inspecting predictions or calculating any scores.
        _candidate_validator().validate_cases(cases)
        case_ids = {case["id"] for case in cases}
    else:
        case_ids = _validate_cases(cases)
    prediction_by_id = {}
    for record in predictions:
        if (type(record) is not dict or set(record) != {"id", "outcome"}
                or type(record["id"]) is not str or record["id"] in prediction_by_id):
            raise ValueError("prediction IDs must be unique records with id and outcome")
        prediction_by_id[record["id"]] = record["outcome"]
    if set(prediction_by_id) != case_ids:
        if candidate_mode:
            raise ValueError("candidate prediction coverage mismatch")
        missing = sorted(case_ids - set(prediction_by_id))
        unexpected = sorted(set(prediction_by_id) - case_ids)
        raise ValueError(f"prediction coverage mismatch; missing={missing}, unexpected={unexpected}")

    results = []
    by_type = {}
    by_category = Counter()
    category_passed = Counter()
    critical_failures = []
    for case in cases:
        case_id = case["id"]
        expected = case["expected"]
        actual = prediction_by_id[case_id]
        well_formed = _validate_actual(case_id, actual)
        # The corpus specifies exact move targets but only the outcome class for
        # clarification/unsupported/failure; evaluating prose needs human review.
        passed = well_formed and all(actual.get(key) == value
                                     for key, value in expected.items())
        kind = expected["type"]
        tally = by_type.setdefault(kind, {"passed": 0, "total": 0})
        tally["total"] += 1
        tally["passed"] += int(passed)
        if candidate_mode:
            category = case["category"]
            by_category[category] += 1
            category_passed[category] += int(passed)
        if case["critical"] and not passed:
            critical_failures.append(case_id)
        results.append({"id": case_id, "expected_type": kind,
                        "actual_type": actual.get("type") if type(actual) is dict else None,
                        "passed": passed, "critical": case["critical"]})
    report = {"total": len(cases), "passed": sum(row["passed"] for row in results),
              "case_match_rate": sum(row["passed"] for row in results) / len(cases),
              "by_expected_type": by_type, "critical_failures": critical_failures,
              "results": results}
    if candidate_mode:
        report["by_category"] = {
            category: {"passed": category_passed[category], "total": by_category[category]}
            for category in sorted(by_category)
        }
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--predictions", required=True,
                        help="JSONL records with exactly {id, outcome}; no provider is called")
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="JSONL case corpus")
    args = parser.parse_args(argv)
    try:
        case_path = Path(args.cases).resolve()
        candidate_mode = case_path == CANDIDATE_CASES.resolve()
        cases = _read_jsonl(case_path)
        candidate_mode = candidate_mode or _is_candidate_corpus(cases)
        report = score(cases, _read_jsonl(args.predictions), candidate=candidate_mode)
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["passed"] == report["total"] and not report["critical_failures"] else 1


if __name__ == "__main__":
    sys.exit(main())
