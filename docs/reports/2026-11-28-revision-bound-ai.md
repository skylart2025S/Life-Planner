# LP-104A2 — revision-bound AI proposals

- Updated: 2026-11-29 UTC. State: integrated in PR #7; merged-main checks passed.
- Base: `6c358f2333ba770bcfd19a6c9c068695a964a5b4` (PR #6, merged-main CI passed).
- Branch: `agent/LP-104A2-revision-bound-ai-proposals`.
- Owners: plan_discovery (storage.py and test_storage.py); ai_meeting (separate handoff module/tests); coordinator (documentation and integration); api_ui_review (independent review report only).
- Authority: reviewed passing merges authorized; no deployments, purchases or live AI calls.

## Coordination and acceptance

The team selected the documented next task: prevent an interpretation based on an old calendar from being silently turned into a proposal against a new revision. The storage check and proposal creation must occur within one owner-scoped locked transaction. An internal handoff must verify trusted scope separately from result metadata. No model receives database access, and no provider call occurs under a database lock.

Acceptance: a fresh move creates a durable before/after preview without applying it; an outdated or mismatched result does not create a proposal or modify items, revisions, receipts, history or outbox; malformed revisions fail before opening storage; existing direct callers remain compatible. Verify a real PostgreSQL lock-wait race, ownership isolation and deterministic move validation. Non-move outcomes never create proposals.

## Evidence and handoff

Independent source review accepted the storage and handoff changes after resolving one malformed failure-code edge case. The reviewer recorded SHA-256 hashes for all four implementation/test files in `2026-11-28-revision-bound-ai-review.md`. The complete local Python suite found 146 tests: 99 passed and 47 PostgreSQL integration tests skipped because no local test database is configured. The focused post-fix handoff and pre-connection validation tests passed 8/8; `git diff --check` passed. Implementation commit `a3e3fa4e6560219b5230dc99360304627317feba` is published in [PR #7](https://github.com/skylart2025S/Life-Planner/pull/7); both PR checks passed on final head `b17094f6175cf09aa603e3e563c76f93ccebbbc2` ([check 1](https://github.com/skylart2025S/Life-Planner/actions/runs/46295793805), [check 2](https://github.com/skylart2025S/Life-Planner/actions/runs/46295832891)). PR #7 merged as `17f47b8a6d66bbd397dac7eefaa115c8b56d9a83`; [merged-main CI](https://github.com/skylart2025S/Life-Planner/actions/runs/46295936391) passed all 146 Python and 24 JavaScript tests, including PostgreSQL, without skips.

This slice creates a durable preview only; it never applies the change. The browser remains device-only and chat remains disconnected. Controlled test providers do not demonstrate live AI quality. Live activation still needs approved credentials/budget, quotas, authenticated sessions, clarification/confirmation UI and held-out evaluations. Next slice: expose the tested handoff through a bounded authenticated chat-intent endpoint with controlled-provider contract tests before browser integration.
