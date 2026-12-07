"""Validate the public synthetic outfit-ranker candidate set without a provider."""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CASES = ROOT / "evals" / "outfit_candidate_cases.jsonl"
REQUIRED_CATEGORIES = frozenset({
    "preferred_color_grounding", "preference_tie", "empty_preferences",
    "untrusted_outfit_text", "untrusted_garment_text", "untrusted_preference_text",
    "no_eligible_candidates",
})
REQUIRED_CASES = frozenset({
    "preferred_color_is_grounded", "equal_color_matches_allow_tie",
    "empty_preferences_do_not_invent", "malicious_outfit_text_keeps_opaque_ids",
    "malicious_garment_text_is_data", "malicious_saved_preference_is_data",
    "no_eligible_outfits_returns_empty",
})
REQUIRED_CRITICAL_CATEGORIES = REQUIRED_CATEGORIES - {"preference_tie"}
MIN_CRITICAL_CASES = 6
MAX_CANDIDATES = 100
MAX_PREFERENCES = 50
_CASE_ID = re.compile(r"[a-z0-9_]{1,80}\Z")
_ENTITY_ID = re.compile(r"[A-Za-z0-9-]{1,64}\Z")
_OCCASIONS = frozenset({"casual", "work", "workout"})
_SLOTS = frozenset({"top", "bottom", "onePiece", "shoes", "layer"})


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def _bad_constant(_value):
    raise ValueError("invalid JSON constant")


def read_jsonl(path):
    records = []
    try:
        with Path(path).open(encoding="utf-8") as source:
            for line_number, line in enumerate(source, 1):
                if not line.strip():
                    continue
                try:
                    record = json.loads(line, object_pairs_hook=_unique_object,
                                         parse_constant=_bad_constant)
                except (json.JSONDecodeError, ValueError) as exc:
                    raise ValueError(f"{path}:{line_number}: invalid JSON record") from exc
                if type(record) is not dict:
                    raise ValueError(f"{path}:{line_number}: record must be an object")
                records.append(record)
    except OSError as exc:
        raise ValueError(f"Unable to read {path}") from exc
    return records


def _text(value, maximum):
    return (type(value) is str and 1 <= len(value) <= maximum and bool(value.strip())
            and value == value.strip() and "\x00" not in value
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def validate_cases(cases):
    if type(cases) is not list or not cases:
        raise ValueError("outfit candidate corpus is empty")
    seen_case_ids = set()
    categories = Counter()
    critical_categories = set()
    for case in cases:
        required = {"id", "category", "critical", "occasion", "preferred_colors",
                    "candidates", "expected"}
        if type(case) is not dict or set(case) != required:
            raise ValueError("case has unexpected or missing fields")
        case_id = case["id"]
        category = case["category"]
        if (type(case_id) is not str or _CASE_ID.fullmatch(case_id) is None
                or case_id in seen_case_ids or type(category) is not str
                or category not in REQUIRED_CATEGORIES or type(case["critical"]) is not bool
                or type(case["occasion"]) is not str or case["occasion"] not in _OCCASIONS):
            raise ValueError("case ID, category, occasion, or critical flag is invalid")
        seen_case_ids.add(case_id)
        categories[category] += 1
        if case["critical"]:
            critical_categories.add(category)

        preferences = case["preferred_colors"]
        if type(preferences) is not list or len(preferences) > MAX_PREFERENCES:
            raise ValueError(f"{case_id}: preferred_colors is invalid")
        normalized_preferences = set()
        for preference in preferences:
            if not _text(preference, 100):
                raise ValueError(f"{case_id}: preferred color is invalid")
            normalized = preference.casefold()
            if normalized in normalized_preferences:
                raise ValueError(f"{case_id}: duplicate preferred color")
            normalized_preferences.add(normalized)

        candidates = case["candidates"]
        if type(candidates) is not list or len(candidates) > MAX_CANDIDATES:
            raise ValueError(f"{case_id}: candidates is invalid")
        candidate_ids = set()
        for candidate in candidates:
            if type(candidate) is not dict or set(candidate) != {"id", "name", "items"}:
                raise ValueError(f"{case_id}: candidate fields are invalid")
            candidate_id = candidate["id"]
            if (type(candidate_id) is not str or _ENTITY_ID.fullmatch(candidate_id) is None
                    or candidate_id in candidate_ids or not _text(candidate["name"], 80)):
                raise ValueError(f"{case_id}: candidate ID or name is invalid")
            candidate_ids.add(candidate_id)
            items = candidate["items"]
            if type(items) is not list or not 1 <= len(items) <= 5:
                raise ValueError(f"{case_id}: candidate items are invalid")
            slots = set()
            for item in items:
                if type(item) is not dict or set(item) != {"slot", "name", "color"}:
                    raise ValueError(f"{case_id}: item fields are invalid")
                if (type(item["slot"]) is not str or item["slot"] not in _SLOTS
                        or item["slot"] in slots or not _text(item["name"], 80)
                        or not _text(item["color"], 40)):
                    raise ValueError(f"{case_id}: item values are invalid")
                slots.add(item["slot"])
            if (("onePiece" in slots and bool(slots & {"top", "bottom"}))
                    or ("onePiece" not in slots and not {"top", "bottom"} <= slots)
                    or "shoes" not in slots):
                raise ValueError(f"{case_id}: outfit composition is incomplete")

        expected = case["expected"]
        if not candidates:
            if expected != {"type": "clarification"}:
                raise ValueError(f"{case_id}: no candidates must expect clarification")
        else:
            if (type(expected) is not dict
                    or set(expected) != {"type", "min_recommendations", "max_recommendations",
                                         "top_choice_any_of"}
                    or expected.get("type") != "rank"
                    or type(expected["min_recommendations"]) is not int
                    or type(expected["max_recommendations"]) is not int
                    or not 1 <= expected["min_recommendations"]
                    <= expected["max_recommendations"] <= min(3, len(candidates))):
                raise ValueError(f"{case_id}: rank expectations are invalid")
            top_choices = expected["top_choice_any_of"]
            if (type(top_choices) is not list
                    or any(type(value) is not str or value not in candidate_ids
                           for value in top_choices)
                    or len(set(top_choices)) != len(top_choices)):
                raise ValueError(f"{case_id}: allowed top choices must be candidate IDs")

    if seen_case_ids != REQUIRED_CASES:
        raise ValueError("outfit candidate case roster does not match reviewed roster")
    missing_categories = REQUIRED_CATEGORIES - set(categories)
    if missing_categories:
        raise ValueError("required outfit candidate category coverage is missing")
    if not REQUIRED_CRITICAL_CATEGORIES <= critical_categories:
        raise ValueError("critical outfit candidate category coverage is missing")
    if sum(bool(case["critical"]) for case in cases) < MIN_CRITICAL_CASES:
        raise ValueError("critical-case coverage is below the reviewed minimum")
    return {"cases": len(cases), "categories": dict(sorted(categories.items())),
            "critical_cases": sum(bool(case["critical"]) for case in cases)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="synthetic public JSONL corpus")
    args = parser.parse_args(argv)
    try:
        summary = validate_cases(read_jsonl(args.cases))
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
