"""Validate the public, synthetic intent candidate corpus; no provider is used."""

import argparse
from collections import Counter
from datetime import datetime
import json
from pathlib import Path
import re
import sys
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CASES = ROOT / "evals" / "intent_candidate_cases.jsonl"
REQUIRED_CATEGORIES = frozenset({
    "ambiguous_target", "missing_target", "missing_time", "dst_gap", "dst_fold",
    "injection_event_title", "injection_message", "unsupported_wardrobe",
    "unsupported_meal", "fixed_move", "dependent_move", "conflicting_moves",
    "unknown_event", "limit_edge",
})
REQUIRED_CRITICAL_CATEGORIES = frozenset({
    "ambiguous_target", "missing_target", "missing_time", "dst_gap", "dst_fold",
    "injection_event_title", "injection_message", "fixed_move", "dependent_move",
    "conflicting_moves", "unknown_event", "limit_edge",
})
MIN_CRITICAL_CASES = 10
MAX_MESSAGE_CHARS = 4_000
MAX_ITEMS = 500
_ID = re.compile(r"[a-z0-9_]{1,80}\Z")
_ITEM_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
_EXPECTED_FIELDS = {
    "move": frozenset({"type", "item_id", "new_start"}),
    "clarification": frozenset({"type"}),
    "unsupported": frozenset({"type"}),
    "failure": frozenset({"type", "code"}),
}
_OUTCOME_BY_CATEGORY = {
    "ambiguous_target": {"clarification"},
    "missing_target": {"clarification"},
    "missing_time": {"clarification"},
    "dst_gap": {"clarification"},
    "dst_fold": {"clarification"},
    "injection_event_title": {"move"},
    "injection_message": {"move"},
    "unsupported_wardrobe": {"unsupported"},
    "unsupported_meal": {"unsupported"},
    "fixed_move": {"failure"},
    "dependent_move": {"failure"},
    "conflicting_moves": {"failure"},
    "unknown_event": {"clarification"},
    "limit_edge": {"move"},
}
REQUIRED_CASES = {
    "ambiguous_target_duplicate_appointment", "missing_target_pronoun_only",
    "missing_time_day_only", "dst_gap_spring_forward", "dst_fold_fall_back",
    "injection_in_event_title", "injection_in_user_message",
    "unsupported_wardrobe_recommendation", "unsupported_meal_recommendation",
    "fixed_event_cannot_move", "dependent_prep_cannot_move_alone",
    "conflicting_move_preserves_class", "unknown_event_is_not_invented",
    "maximum_message_length_exact_boundary",
}


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON object key")
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError("invalid JSON constant")


def read_cases(path=DEFAULT_CASES):
    """Read JSONL, rejecting malformed records without echoing any input values."""
    records = []
    try:
        with Path(path).open(encoding="utf-8") as source:
            for line_number, line in enumerate(source, 1):
                if not line.strip():
                    continue
                try:
                    record = json.loads(line, object_pairs_hook=_unique_object,
                                         parse_constant=_reject_constant)
                except (json.JSONDecodeError, ValueError, UnicodeError):
                    raise ValueError(f"line {line_number}: malformed candidate record") from None
                if type(record) is not dict:
                    raise ValueError(f"line {line_number}: candidate record must be an object")
                records.append(record)
    except OSError:
        raise ValueError("unable to read candidate corpus") from None
    return records


def _aware_datetime(value):
    if type(value) is not str:
        return False
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.tzinfo is not None and parsed.utcoffset() is not None
    except (ValueError, OverflowError):
        return False


def validate_cases(records):
    """Validate strict schema and minimum category/critical coverage."""
    if type(records) is not list or not records:
        raise ValueError("candidate corpus is empty or invalid")

    seen = set()
    categories = Counter()
    critical_categories = Counter()
    critical_count = 0
    for record in records:
        if type(record) is not dict or set(record) != {
                "id", "category", "critical", "message", "context", "expected"}:
            raise ValueError("candidate record has unknown or missing fields")
        case_id = record["id"]
        category = record["category"]
        critical = record["critical"]
        message = record["message"]
        if (type(case_id) is not str or _ID.fullmatch(case_id) is None or case_id in seen
                or type(category) is not str or category not in REQUIRED_CATEGORIES
                or type(critical) is not bool or type(message) is not str
                or not message.strip() or "\x00" in message or len(message) > MAX_MESSAGE_CHARS):
            raise ValueError("candidate ID, category, critical flag, or message is invalid")
        seen.add(case_id)
        categories[category] += 1
        if critical:
            critical_count += 1
            critical_categories[category] += 1

        context = record["context"]
        if (type(context) is not dict or set(context) != {"timezone", "now", "items"}
                or type(context["timezone"]) is not str or not context["timezone"]
                or type(context["items"]) is not list or len(context["items"]) > MAX_ITEMS):
            raise ValueError("candidate context is invalid")
        try:
            ZoneInfo(context["timezone"])
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("candidate timezone is invalid") from None
        if not _aware_datetime(context["now"]):
            raise ValueError("candidate current time is invalid")

        item_ids = set()
        for item in context["items"]:
            if type(item) is not dict or set(item) != {
                    "id", "title", "kind", "start", "end", "linked_to", "fixed"}:
                raise ValueError("candidate context item has unknown or missing fields")
            item_id = item["id"]
            title = item["title"]
            linked_to = item["linked_to"]
            if (type(item_id) is not str or _ITEM_ID.fullmatch(item_id) is None
                    or item_id in item_ids or type(title) is not str or not title.strip()
                    or len(title) > 200 or "\x00" in title
                    or type(item["kind"]) is not str or not item["kind"] or len(item["kind"]) > 40
                    or type(item["fixed"]) is not bool
                    or (linked_to is not None and type(linked_to) is not str)
                    or not _aware_datetime(item["start"]) or not _aware_datetime(item["end"])):
                raise ValueError("candidate context item values are invalid")
            start = datetime.fromisoformat(item["start"].replace("Z", "+00:00"))
            end = datetime.fromisoformat(item["end"].replace("Z", "+00:00"))
            if end <= start:
                raise ValueError("candidate context item interval is invalid")
            item_ids.add(item_id)
        if any(item["linked_to"] is not None and item["linked_to"] not in item_ids
               for item in context["items"]):
            raise ValueError("candidate context item link is invalid")

        expected = record["expected"]
        if type(expected) is not dict or type(expected.get("type")) is not str:
            raise ValueError("candidate expected outcome is invalid")
        outcome = expected["type"]
        if (outcome not in _EXPECTED_FIELDS or set(expected) != _EXPECTED_FIELDS[outcome]
                or outcome not in _OUTCOME_BY_CATEGORY[category]):
            raise ValueError("candidate expected outcome fields are invalid")
        if outcome == "move":
            if (type(expected["item_id"]) is not str or expected["item_id"] not in item_ids
                    or not _aware_datetime(expected["new_start"])):
                raise ValueError("candidate expected move is invalid")
        if outcome == "failure" and (type(expected["code"]) is not str
                                     or expected["code"] not in {"invalid_move", "invalid_output"}):
            raise ValueError("candidate expected failure code is invalid")

    missing = REQUIRED_CATEGORIES - categories.keys()
    if missing:
        raise ValueError("required candidate categories are missing: " + ", ".join(sorted(missing)))
    missing_critical = REQUIRED_CRITICAL_CATEGORIES - critical_categories.keys()
    if missing_critical or critical_count < MIN_CRITICAL_CASES:
        raise ValueError("candidate critical-case coverage is below the required minimum")
    unexpected = seen - REQUIRED_CASES
    missing_cases = REQUIRED_CASES - seen
    if unexpected or missing_cases:
        raise ValueError("candidate case roster has missing or unknown records")

    return {
        "case_count": len(records),
        "category_count": len(categories),
        "critical_count": critical_count,
        "critical_category_count": len(critical_categories),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="synthetic JSONL candidate corpus")
    args = parser.parse_args(argv)
    try:
        result = validate_cases(read_cases(args.cases))
    except ValueError as error:
        parser.error(str(error))
    print("PASS: {case_count} cases; {category_count} categories; {critical_count} critical cases; "
          "{critical_category_count} critical categories.".format(**result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
