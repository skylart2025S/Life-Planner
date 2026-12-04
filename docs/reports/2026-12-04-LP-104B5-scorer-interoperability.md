# LP-104B5 delivery — candidate-corpus scorer interoperability

**Date:** 2026-12-04 UTC  
**Branch:** `agent/LP-104B5-scorer-candidate-support`  
**Base:** `2d0a1d3fa71a8884907f34886f1fd4a624f27883`  
**Acceptance:** allow future review-authorized recorded outputs to be scored against the public synthetic candidate set, without network/provider access, while preserving legacy scorer behavior and avoiding disclosure of candidate messages or plan context in score reports.

**Pull request:** [#49](https://github.com/skylart2025S/Life-Planner/pull/49), reviewed head `b1effe2216902bb38b2ab5ce67fc2f05397d350b`; both required Foundation checks were still running when this report was updated.

## Delivered

- Extended `evals/score_intent.py` to detect candidate records (or the explicit candidate path), invoke the existing strict validator before scoring, enforce exact prediction coverage, and add deterministically ordered per-category counts.
- Preserved the default legacy corpus and its output shape; added a regression assertion for that shape.
- Added coverage tests for candidate scoring, unknown categories/roster and critical-coverage rejection, missing/duplicate/extra predictions, malformed outcomes, privacy-safe report contents, and a network-denied scoring path.
- Documented the command for separately recorded predictions and reiterated that the public corpus is not held-out evidence.

## Verification

- `python3 -m unittest tests.test_intent_eval_fixtures tests.test_intent_candidate_corpus -v` — passed, 21/21.
- `python3 evals/validate_candidate_intent_cases.py` — passed: 14 cases, 14 categories, 12 critical cases, 12 critical categories.
- `python3 evals/score_intent.py --help` — passed.
- `git diff --check` — passed.
- `python3 -m unittest discover -s tests -v` — attempted, but the local temporary environment lacks backend dependencies including `psycopg` and `httpx`; backend test imports failed before those suites could run (29 skipped). This is not reported as a passing full suite.
- Independent code review found no actionable findings; the reviewer verified the candidate validation path, exact coverage, report privacy, offline behavior, category scoring, documentation limits, focused tests, and whitespace. PR and merged-main CI are pending at the time of this report.

## Limits and remaining gates

No provider/model was called and no credentials were read. This change only establishes that the offline harness can validate and score separately recorded outputs. The checked-in corpus is public, not held out; no quality, clarification usefulness, or injection-resistance result has been measured. A governed held-out set, predeclared human-review thresholds, approved provider configuration and spend, and measured quality/latency/cost remain required before any live-AI acceptance claim.

## Changed files

`evals/README.md`, `evals/score_intent.py`, `tests/test_intent_eval_fixtures.py`, `docs/BACKLOG.md`, `docs/STATUS.md`, and this report.
