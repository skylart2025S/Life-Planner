# LP-104A2 — revision-bound AI proposal review

- Reviewer: `api_ui_review`, independent of the storage and intent-handoff implementers.
- Review date: 2026-11-29 UTC.
- Base: `6c358f2333ba770bcfd19a6c9c068695a964a5b4`.
- Implementation commit: `a3e3fa4e6560219b5230dc99360304627317feba` (verified from `HEAD`; parent `6c358f2333ba770bcfd19a6c9c068695a964a5b4`).
- Scope: `life_planner/storage.py`, `tests/test_storage.py`, `life_planner/intent_handoff.py`, `tests/test_intent_handoff.py`, and coordinator documentation.
- Verdict: **Accepted for the stated internal handoff scope.** R1 was fixed and independently re-reviewed. No remaining ownership bypass, stale-revision race, unintended persistent write, or source/test blocker was found. This does not accept an HTTP/chat integration or live provider behavior.

## Acceptance coverage

- `PostgresPlanner.propose_move` validates an explicitly supplied expected revision before opening a connection, locks the owner/plan row, compares the revision while holding that lock, and only then constructs and inserts a proposal. An omitted revision preserves existing direct-library callers.
- The stale check precedes all writes. Psycopg's transaction context rolls back on the raised `StaleProposalError`; the integration test checks the contents of plans, items, proposals, changes, receipts, and outbox.
- The lock-wait test holds the apply transaction at its outbox insert after the apply already owns the plan lock, then starts a revision-zero proposal and observes it waiting on the plan row. Releasing the barrier lets apply commit first; under PostgreSQL's default read-committed behavior, the waiting `SELECT ... FOR UPDATE` observes the advanced row and the stale proposal is rejected. Cleanup releases the advisory lock in `finally`; the per-test schema cleanup also contains any trigger/function left by a failed assertion.
- The handoff validates exact result type, trusted owner and selected plan equality, bounded integer revision, exact outcome variants, move ID/time bounds, and nonempty bounded clarification/unsupported text. A move sends only trusted caller scope and the result's base revision to storage. Clarification, unsupported, and failure variants return without storage calls. Stale storage errors propagate unchanged.
- The storage lock is not held during interpretation: the handoff accepts an already produced `IntentResult`, and no provider is called in this module.
- `git diff --check` passed during review. The coordinator reports the targeted eight tests passed; this test result is attributed to the coordinator, not independently rerun by this reviewer. PostgreSQL race evidence depends on the real-PostgreSQL integration test running in CI.

## Finding and resolution

| ID | Severity | Location | Trigger and impact | Recommendation |
| --- | --- | --- | --- | --- |
| R1 | Low (P2), resolved | `life_planner/intent_handoff.py`, `_validate_outcome`, `IntentFailure` branch | Initial review found that `IntentFailure([])` raised `TypeError` because the `Literal` annotation did not enforce a runtime string. | Added an exact string-type guard before set membership. `tests/test_intent_handoff.py` now includes `IntentFailure([])` in the malformed-outcome table and verifies `ValueError` with zero store calls. I independently inspected both the fix and regression. |

## Documentation follow-up

Documentation consistency was rechecked after the first review. `life_planner/intent.py` now describes the optional atomic `expected_revision` argument and the internal handoff; `docs/PERSISTENCE.md` documents validation, the owner/plan row lock, stale rejection before insertion, backward-compatible omission, trusted scope, and the fact that provider calls finish first. `docs/AI_INTEGRATION.md` identifies the handoff as internal rather than an HTTP or browser connection.

## Reviewed source hashes

These hashes bind the review to the implementation/test content inspected. I independently recomputed them from the checked-out implementation commit above; all four match:

| File | SHA-256 |
| --- | --- |
| `life_planner/storage.py` | `18af98bcbdd484911c7bd5da0c991435e8763a4f0a8d512bdae16f1a29ed0a35` |
| `tests/test_storage.py` | `91bc3244a985b17ad490bde329da6dd54ee70533c4d1b998dae6cae07c670b99` |
| `life_planner/intent_handoff.py` | `454cd8e9fb25b4601ce94abae0495b85e210fd3f682f080eba7f2ce9225c9ebf` |
| `tests/test_intent_handoff.py` | `f7f16a0c5904c8183a329ab8daa53326a2ae9bb2a8847c00d1611b548c93b03b` |

## Limits and handoff

This review covers a library handoff only. The browser chat is not connected, no API endpoint was added, and no live model call or natural-language quality evaluation was performed. The selected owner and plan must still come from a trusted authenticated caller. The model cannot apply a proposal; a future UI must present it and require explicit confirmation.

The source review is accepted for implementation commit `a3e3fa4e6560219b5230dc99360304627317feba`. PR [#7](https://github.com/skylart2025S/Life-Planner/pull/7) was opened at final PR head `b17094f6175cf09aa603e3e563c76f93ccebbbc2`; both checks passed on that head: [implementation checks](https://github.com/skylart2025S/Life-Planner/actions/runs/46295793805) and [final-head checks](https://github.com/skylart2025S/Life-Planner/actions/runs/46295832891). PR #7 was merged as main commit `17f47b8a6d66bbd397dac7eefaa115c8b56d9a83`. [Merged-main checks](https://github.com/skylart2025S/Life-Planner/actions/runs/46295936391) succeeded with all 146 Python tests and 24 JavaScript tests passing, with no skips. This integration evidence is attributed to the coordinator. No implementation source changed after review; renew review if one does.
