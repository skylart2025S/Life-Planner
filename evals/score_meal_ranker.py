"""Check LP-107C8 output shape against a public synthetic candidate corpus.

This is a structural conformance scaffold only. The public synthetic set is
NOT held out and this script makes no network/provider call. A passing report
does not prove model quality, practical fit, safety, or injection resistance;
it does not score allergy safety, preference grounding, tie quality, or rank
quality. Human quality review criteria belong in separate evaluation docs.
"""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys

from validate_meal_candidate_cases import DEFAULT_CASES, read_jsonl, validate_cases


_CASE_ID = re.compile(r"[a-z0-9_]{1,80}\Z")
_ENTITY_ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
MAX_PREDICTION_BYTES = 65_536


def score(cases, predictions):
    """Validate exact coverage and full permutations; do not assess ranking.

    Each prediction record is the adapter's bounded ``candidate_ids`` output
    associated with one corpus case. The public synthetic corpus is not held
    out. This function has no network/provider calls and no scoring for saved
    preference fit, tied choices, practical ranking quality, safety, injection
    resistance, or allergies. Empty candidate cases are excluded because C8's
    preflight returns clarification without invoking the ranker.
    """
    validate_cases(cases)
    if type(predictions) is not list:
        raise ValueError("predictions must be a JSONL record list")
    if len(predictions) != len(cases):
        raise ValueError("prediction coverage mismatch")

    cases_by_id = {case["id"]: case for case in cases}
    predictions_by_id = {}
    for prediction in predictions:
        if type(prediction) is not dict or set(prediction) != {"id", "candidate_ids"}:
            raise ValueError("prediction record must contain exactly id and candidate_ids")
        case_id = prediction["id"]
        if (type(case_id) is not str or _CASE_ID.fullmatch(case_id) is None
                or case_id in predictions_by_id):
            raise ValueError("prediction IDs must be safe and unique")
        if case_id not in cases_by_id:
            raise ValueError("prediction coverage mismatch")
        candidate_ids = prediction["candidate_ids"]
        if type(candidate_ids) is not list:
            raise ValueError("prediction candidate IDs are invalid")
        offered_ids = [candidate["id"] for candidate in cases_by_id[case_id]["candidates"]]
        if len(candidate_ids) != len(offered_ids):
            raise ValueError("prediction must be a complete permutation of the exact offered IDs")
        if any(type(candidate_id) is not str or _ENTITY_ID.fullmatch(candidate_id) is None
               for candidate_id in candidate_ids):
            raise ValueError("prediction candidate IDs are invalid")
        if (len(set(candidate_ids)) != len(candidate_ids)
                or set(candidate_ids) != set(offered_ids)):
            raise ValueError("prediction must be a complete permutation of the exact offered IDs")
        predictions_by_id[case_id] = candidate_ids

        encoded_size = len(json.dumps(prediction, ensure_ascii=False,
                                      separators=(",", ":")).encode("utf-8", errors="strict"))
        if encoded_size > MAX_PREDICTION_BYTES:
            raise ValueError("prediction record exceeds the size limit")

    if set(predictions_by_id) != set(cases_by_id):
        raise ValueError("prediction coverage mismatch")

    by_category = Counter(case["category"] for case in cases)
    outcomes = Counter(case["category"] for case in cases)
    case_outcomes = [
        {"id": case["id"], "category": case["category"],
         "outcome": "complete_candidate_permutation"}
        for case in cases
    ]
    return {
        "evidence_kind": "public_synthetic_structural_only",
        "quality_scored": False,
        "rank_quality_scored": False,
        "total": len(cases),
        "valid_permutations": len(predictions_by_id),
        "by_category": {
            category: {"cases": by_category[category],
                       "valid_permutations": outcomes[category]}
            for category in sorted(by_category)
        },
        "case_outcomes": case_outcomes,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", default=str(DEFAULT_CASES), help="public synthetic JSONL candidate corpus")
    parser.add_argument("--predictions", required=True,
                        help="JSONL records with exactly id and candidate_ids fields")
    args = parser.parse_args(argv)
    try:
        report = score(read_jsonl(Path(args.cases)), read_jsonl(Path(args.predictions)))
    except (ValueError, UnicodeEncodeError) as exc:
        parser.error(str(exc))
    print(json.dumps(report, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
