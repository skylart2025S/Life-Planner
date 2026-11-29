# LP-104A2 — revision-bound AI proposals

- Updated: 2026-11-29 UTC. State: source reviewed; publication and remote CI pending.
- Base: `6c358f2333ba770bcfd19a6c9c068695a964a5b4` (PR #6, merged-main CI passed).
- Branch: `agent/LP-104A2-revision-bound-ai-proposals`.
- Owners: plan_discovery (storage.py and test_storage.py); ai_meeting (separate handoff module/tests); coordinator (documentation and integration); api_ui_review (independent review report only).
- Authority: reviewed passing merges authorized; no deployments, purchases or live AI calls.

## Coordination and acceptance

The team selected the documented next task: prevent an interpretation based on an old calendar from being silently turned into a proposal against a new revision. The storage check and proposal creation must occur within one owner-scoped locked transaction. An internal handoff must verify trusted scope separately from result metadata. No model receives database access, and no provider call occurs under a database lock.

Acceptance: a fresh move creates a durable before/after preview without applying it; an outdated or mismatched result does not create a proposal or modify items, revisions, receipts, history or outbox; malformed revisions fail before opening storage; existing direct callers remain compatible. Verify a real PostgreSQL lock-wait race, ownership isolation and deterministic move validation. Non-move outcomes never create proposals.

## Evidence and handoff

Independent source review accepted the storage and handoff changes after resolving one malformed failure-code edge case. The reviewer recorded SHA-256 hashes for all four implementation/test files in `2026-11-28-revision-bound-ai-review.md`. The complete local Python suite found 146 tests: 99 passed and 47 PostgreSQL integration tests skipped because no local test database is configured. The focused post-fix handoff and pre-connection validation tests passed 8/8; `git diff --check` passed. The PostgreSQL ownership, no-write, and lock-wait race tests are included but require remote CI's disposable database. Exact implementation commit, push, PR and remote check results remain pending.

This slice creates a durable preview only; it never applies the change. The browser remains device-only and chat remains disconnected. Controlled test providers do not demonstrate live AI quality. Live activation still needs approved credentials/budget, quotas, authenticated sessions, clarification/confirmation UI and held-out evaluations. Next slice will expose the tested handoff through a bounded authenticated chat service before browser integration.
