# LP-107C5 cycle coordination review — 2026-12-09

## Current journey gap and selection

Grounded meal work needs a user's own, explicitly entered pantry context. LP-107C4 supplies an offline recommendation boundary but cannot safely act on pantry facts until those facts have an authenticated, durable, owner-scoped source. The next independent deliverable is LP-107C5: a revision-guarded pantry snapshot API/storage slice. It does not add a recipe source, browser editor, model/provider call, allergy validation, or safety guarantee.

## Acceptance

- Derive the owner solely from the verified bearer token; reject query/body owner injection.
- Read an absent owner's pantry as revision 0 with an empty list.
- Replace at most 50 strict `{id,name}` user-entered facts atomically when `expected_revision` matches; preserve exact entered names, detect C4-compatible duplicate IDs/names, and return a sanitized conflict without overwriting on stale revisions.
- Persist across process/migration restart; isolate owners; prove concurrent same-revision writes serialize to one winner.
- Enforce database structural constraints and fail closed when a direct database write bypasses the conservative Unicode duplicate guard.
- Keep API error guidance accurate to pantry reads/writes and avoid returning database details.
- Independently review final source hashes and require current-head CI to run route/model and PostgreSQL migration, direct-write, restart and concurrency tests before merge.

## Ownership and review

- Implementation owner: `migrations/008_owned_pantry.sql`, `life_planner/storage.py`, `apps/api/models.py`, `apps/api/app.py`, `apps/api/errors.py`, and `tests/test_pantry_api.py`.
- Independent reviewer: read-only review of those final files and updates to `docs/reports/2026-12-09-LP-107C5-review.md` only.
- Coordinator: project state, backlog/status and delivery/coordination documentation, GitHub PR workflow.

The reviewer approved the final source review contingent on current-head CI, and recorded file hashes plus a documented limitation: PostgreSQL 16 C-collation lowercasing is only a conservative ASCII duplicate guard; API writes and storage reads use the complete C4 casefold/whitespace key. CI remains necessary to validate SQL and runtime behavior.

## Repository and blocker observations

The cycle began from clean `main` at `e1e5a92` and uses `agent/LP-107C5-owner-pantry-api`. At the last successful remote PR inspection, PR #93 for LP-107C4 was still open, both Foundation checks passed on `b1303d06fd8fe7207455a047bc0cd141c3abc36e`, and no GitHub review metadata was present. A new open-PR query during this cycle failed with a GitHub API connectivity error, so no newer remote state is claimed. The user authorizes merges after independent review and passing current-head checks; neither missing remote review evidence nor branch protection is to be bypassed.

The local environment cannot import the focused API/PostgreSQL suite (`psycopg` absent; compatible FastAPI/httpx/Pydantic and PostgreSQL executables also unavailable). The new PR's CI is the required runtime gate. No provider calls, key/config/quota changes, spending, or deployment are part of this slice.

## Cycle resolution

Implementation commit `90dcd78f12dad9bbbe08727fe56b6678800ecb44` and test/doc follow-up `d702b0615f42c3d204f422a8b335864da674303d` are pushed on `agent/LP-107C5-owner-pantry-api`; PR [#94](https://github.com/skylart2025S/Life-Planner/pull/94) is attached and open. First CI at `9723f25` failed only at the cross-instance durability expectation; the stale-write preservation assertion was unaffected. The test-only correction was independently reviewed. Both current implementation-head Foundation workflows passed: run [48375168575](https://github.com/skylart2025S/Life-Planner/actions/runs/48375168575) succeeded initially, while run [48375152086](https://github.com/skylart2025S/Life-Planner/actions/runs/48375152086) passed after rerunning its intermittent Chrome-startup failure. GitHub PR review metadata remains empty; no merge was attempted. The database/API runtime gate is now satisfied by CI on `d702b06`, not by local testing.
