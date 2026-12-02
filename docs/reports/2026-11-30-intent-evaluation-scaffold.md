# LP-104A3 — offline intent evaluation scaffold

**Date:** 2026-12-02
**Status:** Integrated in PR #17.

## Acceptance

- Add a synthetic, provider-neutral corpus for move, clarification, unsupported, and deterministic validation-failure cases.
- Cover ambiguity/missing information, daylight-saving fold and gap, fixed/dependent/conflicting items, unknown events, malicious event-title instructions, and unsupported wardrobe/meal requests.
- Add a scorer that performs no provider or network calls; requires complete one-to-one prediction coverage; validates typed outcomes; reports by-category rates; and exits unsuccessfully for any mismatch or critical failure.
- State clearly that synthetic scaffolding is not a held-out benchmark or live model-quality evidence.
- Keep live provider configuration disabled and make no live request.

## Delivered

- `evals/intent_cases.jsonl`: 12 synthetic records, including seven critical safety cases.
- `evals/score_intent.py`: standard-library scorer for independently recorded results. It validates the corpus, rejects duplicate/missing/extra IDs and malformed output, compares exact move targets, scores other cases by typed result/code, and reports critical mismatches.
- `evals/README.md`: run instructions and limits, including that clarification usefulness requires human review.
- `tests/test_intent_eval_fixtures.py`: schema/coverage, scoring, malformed output, and critical regression tests.
- Corrected stale AI disclosure status text: disclosure is delivered; per-request consent and authenticated connection remain open.

## Verification

- `python3 -m unittest tests.test_intent_eval_fixtures tests.test_intent tests.test_planning -v`: 63 passed.
- Seven dedicated evaluation tests pass independently.
- `python3 -m py_compile` passes when Python cache output is directed to `/tmp`.
- The scorer run on synthesized outputs matching the fixture expectations reports 12/12 with zero critical failures. This verifies scorer behavior only; the outputs are not model predictions.
- A broader optional adapter/handoff test command could not import `httpx` and `psycopg` because those dependencies are absent from this local environment. No relevant files changed in that command. CI remains required for full repository evidence.
- No model request, paid call, credential use, deployment, or user data was involved.

## Integration

- PR #17 implementation head: `0bc1b78c72d6ab9693a1865db5d5733774d8d1cc`.
- Both PR checks passed on that head; the pull request merged as `ac3af5c7612f833a6592c742e126f24ace41c2ec`.
- Merged-main [CI run 46976915378](https://github.com/skylart2025S/Life-Planner/actions/runs/46976915378) passed on the merge commit: 169 Python/PostgreSQL tests and 24 JavaScript tests, with no skips.

## Independent review

The separate `lp104a3_review` agent read the full implementation, all 12 cases, tests, and changed docs. It accepted with no blocking findings. It confirmed no provider/network path, strict schemas and one-to-one prediction coverage, critical mismatch handling, and truthful quality limitations. Optional future hardening: validate that fixture timestamp UTC offsets agree with the declared IANA timezone; all current fixtures are consistent.

## Remaining limits and next blocker

This corpus is synthetic development data, not a reviewed held-out set. It does not measure model behavior or prompt-injection resistance; the scorer does not semantically judge clarification wording. The live browser journey still requires an identity/session provider, API-backed plan selection, per-request sharing consent, approved spend limits and credentials, plus distributed abuse controls. No sign-in or paid provider choice is inferred.
