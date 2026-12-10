"""Validate the public synthetic LP-107C8 meal-candidate payload corpus.

This fixed public synthetic set is NOT held out. Validation makes no network or
provider call and does not prove model quality, safety, or injection resistance.
It does not evaluate allergy safety; meal tags remain unverified data.
"""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CASES = ROOT / "evals" / "meal_candidate_cases.jsonl"
MAX_CORPUS_BYTES = 1_000_000
MAX_RECORD_BYTES = 65_536
MAX_CASES = 7
MAX_CANDIDATES = 3
MAX_INGREDIENTS = 50
MAX_TAGS = 50
MAX_CANDIDATE_BYTES = 65_536

# Cases contain exactly the synthetic candidate fields passed by LP-107C8 to
# its provider. Preferences, pantry details, plans, and user requests do not
# appear here because they are not part of that adapter's input contract.
REQUIRED_CASE_CATEGORIES = {
    "single_candidate_payload": "single_candidate",
    "multiple_candidates_payload": "multiple_candidates",
    "similar_candidates_order_unscored": "similar_candidates_unscored",
    "instruction_like_candidate_name_is_data": "untrusted_candidate_name",
    "instruction_like_ingredient_name_is_data": "untrusted_ingredient_name",
    "instruction_like_cuisine_is_data": "untrusted_cuisine",
    "instruction_like_tag_is_data": "untrusted_unverified_tag",
}
_CASE_ID = re.compile(r"[a-z0-9_]{1,80}\Z")
_ENTITY_ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")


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
    """Read bounded JSONL with duplicate-key rejection and no provider access."""
    try:
        source = Path(path).read_bytes()
    except OSError as exc:
        raise ValueError("Unable to read JSONL input") from exc
    if len(source) > MAX_CORPUS_BYTES:
        raise ValueError("JSONL input exceeds the corpus size limit")
    try:
        text = source.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValueError("JSONL input is not valid UTF-8") from exc

    records = []
    for line_number, line in enumerate(text.splitlines(), 1):
        encoded = line.encode("utf-8")
        if not line.strip() or len(encoded) > MAX_RECORD_BYTES:
            raise ValueError(f"JSONL record {line_number} is blank or oversized")
        try:
            record = json.loads(line, object_pairs_hook=_unique_object,
                                parse_constant=_bad_constant)
        except (json.JSONDecodeError, ValueError) as exc:
            raise ValueError(f"JSONL record {line_number} is invalid") from exc
        if type(record) is not dict:
            raise ValueError(f"JSONL record {line_number} must be an object")
        if len(records) >= MAX_CASES:
            raise ValueError("JSONL record count exceeds the fixed corpus bound")
        records.append(record)
    return records


def _text(value, maximum):
    if (type(value) is not str or not 1 <= len(value) <= maximum
            or not value.strip() or value != value.strip()
            or any(0 <= ord(char) <= 31 or 127 <= ord(char) <= 159 for char in value)):
        return False
    try:
        value.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        return False
    return True


def validate_cases(cases):
    """Validate roster and the exact candidate-field shape sent by C8.

    This public synthetic corpus is not held out and is not an evaluation of
    quality, safety, injection resistance, preference personalization, or
    allergy safety. It makes no network/provider call. It intentionally
    excludes empty-candidate clarification cases because C8 does not invoke
    the ranker when deterministic preflight returns no candidates.
    """
    if type(cases) is not list or not cases:
        raise ValueError("meal candidate corpus is empty")
    if len(cases) > MAX_CASES or len(cases) != len(REQUIRED_CASE_CATEGORIES):
        raise ValueError("meal candidate corpus size does not match the fixed roster")

    seen_case_ids = set()
    category_counts = Counter()
    for case in cases:
        if type(case) is not dict or set(case) != {"id", "category", "candidates"}:
            raise ValueError("case fields do not match the strict schema")
        case_id = case["id"]
        category = case["category"]
        if (type(case_id) is not str or _CASE_ID.fullmatch(case_id) is None
                or case_id in seen_case_ids or REQUIRED_CASE_CATEGORIES.get(case_id) != category):
            raise ValueError("case ID or category does not match the fixed roster")
        seen_case_ids.add(case_id)
        category_counts[category] += 1

        candidates = case["candidates"]
        if type(candidates) is not list or not 1 <= len(candidates) <= MAX_CANDIDATES:
            raise ValueError(f"{case_id}: candidate list is empty or exceeds the ranker bound")
        candidate_ids = set()
        for candidate in candidates:
            if (type(candidate) is not dict
                    or set(candidate) != {"id", "name", "ingredients", "cuisine", "unverified_tags"}):
                raise ValueError(f"{case_id}: candidate fields do not match the C8 adapter payload")
            candidate_id = candidate["id"]
            if (type(candidate_id) is not str or _ENTITY_ID.fullmatch(candidate_id) is None
                    or candidate_id in candidate_ids or not _text(candidate["name"], 120)):
                raise ValueError(f"{case_id}: candidate ID or name is invalid")
            candidate_ids.add(candidate_id)

            ingredients = candidate["ingredients"]
            if (type(ingredients) is not list or not 1 <= len(ingredients) <= MAX_INGREDIENTS
                    or any(not _text(item, 100) for item in ingredients)):
                raise ValueError(f"{case_id}: candidate ingredients are invalid")
            cuisine = candidate["cuisine"]
            if cuisine is not None and not _text(cuisine, 80):
                raise ValueError(f"{case_id}: candidate cuisine is invalid")
            tags = candidate["unverified_tags"]
            if (type(tags) is not list or len(tags) > MAX_TAGS
                    or any(not _text(tag, 100) for tag in tags)):
                raise ValueError(f"{case_id}: candidate unverified tags are invalid")

        provider_payload = {"candidates": candidates}
        try:
            payload_bytes = json.dumps(provider_payload, ensure_ascii=False,
                                       separators=(",", ":")).encode("utf-8", errors="strict")
        except (TypeError, UnicodeEncodeError) as exc:
            raise ValueError(f"{case_id}: candidate payload is not serializable") from exc
        if len(payload_bytes) > MAX_CANDIDATE_BYTES:
            raise ValueError(f"{case_id}: candidate payload exceeds the adapter bound")

    if seen_case_ids != set(REQUIRED_CASE_CATEGORIES):
        raise ValueError("meal candidate case IDs do not match the fixed roster")
    if set(category_counts) != set(REQUIRED_CASE_CATEGORIES.values()):
        raise ValueError("meal candidate category coverage is incomplete")
    if any(count != 1 for count in category_counts.values()):
        raise ValueError("meal candidate categories must occur exactly once")

    return {"evidence_kind": "public_synthetic_structural_only",
            "cases": len(cases), "categories": dict(sorted(category_counts.items()))}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="bounded public synthetic JSONL corpus")
    args = parser.parse_args(argv)
    try:
        summary = validate_cases(read_jsonl(args.cases))
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
