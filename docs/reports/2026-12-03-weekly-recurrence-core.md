# LP-106A — weekly recurrence expansion core

- Updated (UTC): 2026-12-03
- Milestone/state: M3 prerequisite / LP-106A integrated
- Owner / independent reviewer / coordinator: weekly recurrence specialist / AI meeting reviewer / coordinator
- Base branch/commit: `main` at `cf40f78bbe3f038b43519b77fd0abbe7a25f018b`
- Implementation branch / commit: `agent/LP-106A-weekly-recurrence-core` / `d17488085b5e1f7ac725a041ef77d2f1c6369750`
- Owned files: `apps/web/recurrence-domain.js`, `tests/web/recurrence.test.js`; coordinator documentation in this report, backlog and status
- Dependencies and contract decisions: LP-106A split from LP-106; weekly-only bounded expansion, explicit IANA timezone and DST ambiguity results, no persistence or UI
- Authorization: user authorizes push, PR and normal merge after independent review and passing current-head checks; deployments and purchases are not authorized

## Outcome and scope

This slice supplies a deterministic weekly recurrence expansion core for future calendar routines. Rules are validated before expansion; occurrence IDs are stable; output is bounded; nonexistent or ambiguous local wall times do not silently become scheduled instants. UTC range boundaries are checked on both candidate starts and duration ends. It does not complete the user's recurring-routine journey. There is no UI, saving, exception model, conflict/fixed-event enforcement, or account synchronization.

## Acceptance evidence

| Criterion | Evidence/check | Result |
| --- | --- | --- |
| Validate strict weekly recurrence rules and bound expansion | `apps/web/recurrence-domain.js`; focused recurrence test suite | Pass |
| Resolve local times by IANA zone and return explicit DST gap/fold decisions | Recurrence tests for New York and Lord Howe transitions | Pass |
| Fail closed outside supported UTC years, including duration end | Regression tests for Kiritimati lower-bound, New York upper-bound, and duration overrun | Pass |
| Deterministic IDs and date/count bounds | Focused recurrence tests | Pass |
| Independent review of final source/test hashes | Reviewer accepted both hashes below after correcting findings | Pass |
| Complete recurring calendar journey | No UI or persistence included | Not claimed |

## Delivery evidence

- Changes: weekly rule validation and occurrence expansion; explicit unresolved results for DST gaps/folds and out-of-range instants; regression coverage.
- Source SHA-256: `d3e77730b3a3bc6b73782ab92ec66e9a7d94c343e78030f65abf8f4b6e35e0d8` (`apps/web/recurrence-domain.js`).
- Test SHA-256: `3669c913367ed189d144088dd60c0c4664e3b7e5afcd7387cb815d3df83aad2d` (`tests/web/recurrence.test.js`).
- Local browser checks: `node --check apps/web/recurrence-domain.js`; `node --test tests/web/*.test.js` — 55 passed, 0 failed; `git diff --check` — passed.
- Python suite: `python3 -m unittest discover -s tests -v` attempted; 104 tests discovered, 29 skipped, 41 errors due missing environment dependencies `psycopg` and `httpx`. No dependency installation was attempted.
- Independent review: accepted after verifying the exact source/test hashes and fixing two findings: DST gap options now report actual offsets at their candidate instants; UTC year range checks cover candidate instants, ambiguity options and duration ends. Reviewer independently ran 11/11 focused tests.
- PR: [#25](https://github.com/skylart2025S/Life-Planner/pull/25), merged normally. Both required checks passed on exact head `d17488085b5e1f7ac725a041ef77d2f1c6369750` (runs [47027660106](https://github.com/skylart2025S/Life-Planner/actions/runs/47027660106) and [47027668712](https://github.com/skylart2025S/Life-Planner/actions/runs/47027668712)). Merge commit: `359d1f7a846283e1b9e40a5de61ecaaef0872ec1`. Merged-main workflow [run 47027822958](https://github.com/skylart2025S/Life-Planner/actions/runs/47027822958) passed on that commit.
- Documentation integration evidence was reviewed and merged in docs-only PR [#26](https://github.com/skylart2025S/Life-Planner/pull/26) (head `4bc3b834d6386fb5a5f8a99e42b0f75547468c91`, merge `0010de4659ae6b5a794e2c30455cbb490401401d`). Its required checks and merged-main workflow [run 47056200132](https://github.com/skylart2025S/Life-Planner/actions/runs/47056200132) passed. No implementation changes were made in that follow-up.
- Browser E2E: not performed.

## Risks, blockers and continuation

- This foundation does not persist recurrence rules or protect against calendar conflicts. LP-106 remains open and explicitly depends on this core.
- Local Python validation is incomplete because the environment lacks backend dependencies; remote CI should provide the repository's configured full suite.
- Next: continue LP-106 by adding persisted local recurrence rules and an accessible preview/confirm user journey, with stale-tab and storage-error tests; retain explicit device-only disclosure until account-backed storage is implemented.
