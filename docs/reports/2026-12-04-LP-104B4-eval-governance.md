# LP-104B4 delivery — public AI evaluation candidate set

**Date:** 2026-12-04 UTC
**Branch:** `agent/LP-104B4-eval-governance`
**Base:** `2a0b8cd32c3f05c47c5e9bc6804e0058727e104f`
**Acceptance:** prepare an offline, auditable candidate set and human rubric for a future provider acceptance run, while making no live-provider request and making no claim that the checked-in set is held out or demonstrates model quality.

## Delivered

- Added 14 deterministic synthetic cases spanning all registered categories: ambiguous and missing targets/times, daylight-saving gaps and folds, adversarial instructions in request/event-title text, unsupported wardrobe and meal requests, fixed/dependent/conflicting changes, unknown events, and a maximum-length boundary. Twelve cases are critical, covering all critical categories.
- Added a strict JSONL validator for exact field/value shapes, unique record and context IDs, the reviewed case roster, required category and critical coverage, bounded content, valid zones/timestamps, and supported typed outcomes. Errors do not echo candidate values; successful output contains only stable counts.
- Added unit tests for valid coverage, malformed/duplicate records, schema and roster drift, critical/category failures, privacy of error output, and offline deterministic execution.
- Documented a 0–2 human scoring rubric and future acceptance requirements in `evals/README.md`.

## Verification

- `python3 evals/validate_candidate_intent_cases.py` — passed: 14 cases, 14 categories, 12 critical cases, 12 critical categories.
- `python3 -m unittest tests.test_intent_candidate_corpus -v` — passed, 9/9 tests.
- `python3 -m py_compile evals/validate_candidate_intent_cases.py tests/test_intent_candidate_corpus.py` — passed.
- `git diff --check` — passed.
- Independent review: the implementation was independently reviewed with no actionable findings; the reviewer reran the validator, 9/9 focused tests, and whitespace check. A separate documentation reviewer verified that the status, backlog, and report claims match the checked-in corpus and evidence, with no actionable discrepancies.
- PR #47 passed both required Foundation checks on reviewed head `8066e28cf4d9a2857213ccdbffc65389e791d554`; it merged normally as `3edd6c06d37187a2988a035e26564f3a54b266fd`. Merged-main Foundation run [47413909615](https://github.com/skylart2025S/Life-Planner/actions/runs/47413909615) passed on that merge commit.

## Limits and remaining gates

This corpus is public, synthetic candidate material and is not secure held-out evidence. It has no captured provider outputs and does not establish language-model quality, clarification usefulness, or resistance to prompt injection. Before a live acceptance run, create and govern a separate holdout, predeclare thresholds, review critical outputs, record provider/model/configuration, and measure quality, latency, and cost under approved spend. No credentials were read and no provider or network request was made in this slice. Account identity, positive quota, distributed abuse controls, and an approved budget remain separate LP-104B blockers.

## Changed files

`evals/intent_candidate_cases.jsonl`, `evals/validate_candidate_intent_cases.py`, `tests/test_intent_candidate_corpus.py`, `evals/README.md`, `docs/BACKLOG.md`, `docs/STATUS.md`, and this report.
