"""Score separately recorded outfit-ranker IDs against the public synthetic corpus."""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys

from validate_outfit_candidate_cases import DEFAULT_CASES, read_jsonl, validate_cases


def score(cases, predictions):
    """Return bounded aggregate scores; never include candidate names or preference text."""
    validate_cases(cases)
    if type(predictions) is not list:
        raise ValueError("predictions must be a JSONL record list")
    by_id = {}
    for prediction in predictions:
        if type(prediction) is not dict or set(prediction) != {"id", "candidate_ids"}:
            raise ValueError("predictions must have exactly id and candidate_ids fields")
        if type(prediction["id"]) is not str or prediction["id"] in by_id:
            raise ValueError("prediction IDs must be unique strings")
        candidate_ids = prediction["candidate_ids"]
        if (type(candidate_ids) is not list
                or any(type(candidate_id) is not str for candidate_id in candidate_ids)):
            raise ValueError("candidate_ids must be a list of strings")
        by_id[prediction["id"]] = candidate_ids
    case_ids = {case["id"] for case in cases}
    if set(by_id) != case_ids:
        raise ValueError("prediction coverage mismatch")

    passed_count = Counter()
    total_count = Counter()
    critical_failures = []
    rows = []
    for case in cases:
        case_id = case["id"]
        candidates = case["candidates"]
        identifiers = by_id[case_id]
        expected = case["expected"]
        if not candidates:
            passed = identifiers == []
            expected_type = "clarification"
        else:
            allowed_ids = {candidate["id"] for candidate in candidates}
            expected_top = expected["top_choice_any_of"]
            passed = (
                expected["min_recommendations"] <= len(identifiers)
                <= expected["max_recommendations"]
                and len(set(identifiers)) == len(identifiers)
                and all(identifier in allowed_ids for identifier in identifiers)
                and (not expected_top or identifiers[0] in expected_top)
            )
            expected_type = "rank"
        total_count[case["category"]] += 1
        passed_count[case["category"]] += int(passed)
        if case["critical"] and not passed:
            critical_failures.append(case_id)
        rows.append({"id": case_id, "category": case["category"],
                     "expected_type": expected_type, "passed": passed,
                     "critical": case["critical"]})

    total = len(cases)
    passed = sum(row["passed"] for row in rows)
    return {
        "evidence_kind": "public_synthetic_development_only",
        "total": total,
        "passed": passed,
        "case_match_rate": passed / total,
        "critical_failures": critical_failures,
        "by_category": {
            category: {"passed": passed_count[category], "total": total_count[category]}
            for category in sorted(total_count)
        },
        "results": rows,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="public synthetic JSONL corpus")
    parser.add_argument("--predictions", required=True,
                        help="separately recorded JSONL with exactly {id, candidate_ids}")
    args = parser.parse_args(argv)
    try:
        report = score(read_jsonl(Path(args.cases)), read_jsonl(Path(args.predictions)))
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["passed"] == report["total"] and not report["critical_failures"] else 1


if __name__ == "__main__":
    sys.exit(main())
