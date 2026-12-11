# LP-109A1 coordination review — account-backed undo and history

- Date: 2026-12-11 (UTC)
- Repository: `skylart2025S/Life-Planner`
- Starting main: `5c7aa78` (merged PR #101)
- Open PRs at review start: none returned by the GitHub open-PR query.
- Selected deliverable: first owner-scoped durable history and account-plan undo slice. The device calendar has local-only undo, while the account API has immutable change history but no undo journey. This backend slice is independently implementable without choosing or enabling a production identity host or provider.

## Acceptance

1. Add a bounded, owner-scoped history read that returns compact metadata without exposing owner IDs or full snapshots.
2. Preview an undo only from the latest eligible immutable applied change; accept no client-supplied inverse.
3. Require explicit confirmation and idempotency for apply; atomically restore the exact prior snapshot and append a fresh audit revision, receipt, outbox event, and one-time source link.
4. Reject stale/competing requests as a sanitized 409 with no mutation; return identical not-found behavior for unknown and foreign plans.
5. Independently review the final implementation commit and keep unsupported cases explicit: no create/delete undo, no undo-of-undo/redo, no account UI, no identity provider activation, and no AI/provider call.

## Ownership and evidence

- Implementation owner: account undo migration/storage/API/models/tests; final implementation commits `dbb8ad0` and `a915fb9`.
- Independent reviewer: review-only scope, with ownership of [the hash-bound review report](2026-12-11-LP-109A1-review.md). The reviewer initially found a missing stale-error-to-409 mapping, then verified the one-line fix on final source head `a915fb9ed63b49c03bc8556c356b2ce2a32a2b9` and found no remaining source-level P1/P2 issues.
- Coordinator: this review, delivery/status/backlog documentation, and integration evidence.
- Local verification: account-undo suite discovered eight tests; one pure decoder test passed and seven database/API tests skipped because `PLAN_TEST_DATABASE_URL` is unset and local dependencies are unavailable. Python syntax and whitespace checks passed. The reviewer could not run FastAPI/PostgreSQL behavior.
- Remote CI: pending for the PR's exact final head; it must execute the migration/API tests before merge.

## Integration boundary

This is backend capability, not an account undo browser flow or a live signed-in product. Production identity/session configuration, provider choice/credentials, deployment, purchases, and spend are unchanged and unauthorized by this task. No claim of cross-device runtime verification is made until PostgreSQL-backed CI and merged-main checks pass.
