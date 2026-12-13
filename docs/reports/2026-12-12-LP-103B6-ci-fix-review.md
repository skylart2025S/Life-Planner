# LP-103B6 CI-fix review — 2026-12-12

## Verdict

**Approved.** The narrowly scoped fix addresses both failures from the first PR check run without weakening the persisted-history validation boundary.

## CI evidence and root causes

Both Foundation workflow runs on implementation head `55d82c71c72e8b33d9578a6ad92a151c0d93654c` stopped in `python -m unittest discover -s tests -v`; each executed 412 tests against the configured PostgreSQL test database and reported the same two failures:

1. Undo preview returned a sanitized 500 rather than 409 when the current appended item no longer matched its immutable add history. `_undo_changes` raised plain `ValueError`, while the route maps `UndoConflictError` to the expected conflict response.
2. An API test expected UTC timestamps encoded as `+00:00`, while the response model emitted the equivalent `Z` encoding. This was a brittle string comparison, not a timestamp or schedule defect.

The web/browser steps in those CI jobs were skipped after the Python test step failed; those runs provide no CI result for the browser suite.

## Reviewed fix

- `life_planner/storage.py`: the valid `item_add` history/current-plan mismatch now raises `UndoConflictError`. Malformed persisted history still raises the existing validation `ValueError` and remains an internal failure. Missing and modified items both fail closed before writes.
- `tests/test_plan_item_add_api.py`: timestamp assertions parse both sides into aware datetimes and compare the instants. A regression deletes the appended item and verifies undo preview returns 409 without additional persistence effects.

The reviewer inspected the exact two-file working-tree diff, approved the behavior and new assertion coverage, and found no remaining findings. Reviewer-observed `git diff --check` passed. Coordinator-observed planning/storage tests passed **31/31**, with Python compilation and whitespace checks passing. PostgreSQL-backed regression execution remains pending on updated CI; this reviewer did not have a configured database locally.

File hashes reviewed:

| File | SHA-256 |
|---|---|
| `life_planner/storage.py` | `203bc28bf1c065fcb70d523fef874870570522ffb4ad97f4c19933b0e94f43ae` |
| `tests/test_plan_item_add_api.py` | `49241babbd2429070bb5b47ca14e237b498b422e24f692a850ef56b141af3654` |

This review covers only the stated CI fix. It does not approve merge until required checks pass on the updated PR head, and does not authorize deployment or live AI activation.

## Subsequent CI outcome

The rerun on the reviewed fix head passed the modified-item and missing-item undo cases, but found a second test-only UTC string comparison in the GET-plan assertion. That assertion is corrected separately on the follow-up branch and awaits independent review and required CI. PR #108 was auto-merged while these checks were pending; both jobs then failed on that remaining assertion. The merge timing did not satisfy the project's check-before-merge gate. See the [delivery report](2026-12-12-LP-103B6-delivery.md) for the recovery state.
