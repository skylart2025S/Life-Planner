# LP-106B — device-only weekly routine editor

- Updated (UTC): 2026-12-03
- Milestone/state: M3 prerequisite / LP-106B integrated
- Owner / independent reviewer / coordinator: routine editor / routine final reviewer / coordinator
- Base branch/commit: `main` at `e762500b6ced3d887d974431e60f34973afb466e`
- Implementation branch / commit: `feature/LP-106B-weekly-routine-ui` / `fe554f6ddd5ee9598eb9153ae2bc863dbb43bd0a`
- Owned files: `apps/web/app.js`, `apps/web/index.html`, `apps/web/recurrence-ui.js`, `tests/web/routines-ui.test.js`; coordinator documentation and backlog/status
- Dependencies and contract decisions: LP-106A weekly expansion core; bounded weekly rules, explicit user DST choice, one-off and routine conflict rejection, browser-local storage only
- Authorization: user authorizes push, PR and normal merge after independent review and passing current-head checks; deployment and purchases are not authorized

## Outcome and scope

The calendar supports a usable weekly recurrence flow on the current browser/device: create or edit a weekly rule, preview occurrences, explicitly choose a daylight-saving gap/fold resolution when required, confirm, and see occurrences in the agenda. Users can pause, resume or delete the rule through a confirmation preview. The UI checks conflicts against one-off/fixed plans and other active routines. A versioned store validates bounded data and reports stale-tab, corrupt-data, unavailable-storage and quota errors without overwriting saved routines. Device-only and no-backup behavior is disclosed.

This does not complete LP-106: per-date exceptions/skipped occurrences and account-backed/shared persistence remain open. There is no live AI integration, cloud sync, external calendar sync, deployment, or account-data claim in this slice.

## Acceptance evidence

| Criterion | Evidence/check | Result |
| --- | --- | --- |
| Create/edit/pause/resume/delete weekly routines behind explicit preview and confirmation | Calendar editor and routine UI tests | Pass |
| Display generated active occurrences alongside one-off plans | Calendar agenda wiring and stable generated event IDs | Pass |
| Preserve DST gaps/folds as unresolved until an explicit choice; retain valid choices on resume | Recurrence and new resume regression tests | Pass |
| Reject overlaps against one-off/fixed plans and other active routines | Conflict validation and tests | Pass |
| Preserve saved state on stale, corrupt, unavailable or quota-failed storage | Versioned device store and regression tests | Pass |
| Disclose device-only storage without account sync or backup | Calendar UI copy | Pass |
| Independent review of exact final source/test files | [Review report](2026-12-03-weekly-routine-ui-review.md), SHA-256 below | Accepted |
| Complete recurring routine product | Exceptions and account storage remain open in LP-106 | Not claimed |

## Delivery evidence

- Changes: added a validated versioned local routine store and calendar UI integration; previews are non-mutating until confirmation. Stored DST choices are reused only if they remain among the domain's valid options.
- Source SHA-256: `cda95aecce0c2df97dc37e90c065ea26566486e131a1cf0138ca8cafa4e6fe2c` (`apps/web/app.js`); `f043a93c4f9bcc8f408403077389dc30781a6ffd499e005662c22fee7e8a9226` (`apps/web/index.html`); `c3b231236492abf3132475a377dd5c2a4b482ec27990ac9358ce7731e3663bd6` (`apps/web/recurrence-ui.js`).
- Test SHA-256: `e4b76f7dae8e15e07a8b6f4139a8fe775aa93353f55826d6385e757a05636a03` (`tests/web/routines-ui.test.js`).
- Local checks: `node --test tests/web/*.test.js` — 61 passed, 0 failed; `node --check apps/web/app.js`; `node --check apps/web/recurrence-ui.js`; `git diff --check` — passed.
- Python suite: `python3 -m unittest discover -s tests -v` attempted; 104 discovered, 29 skipped, 41 errors because `psycopg` and `httpx` are not installed. No dependency installation was attempted.
- Independent review: accepted exact dirty-tree source/test hashes above after the implementer fixed the resume-preview handling for existing DST choices; see review report for verification and limits.
- PR/push/remote CI: [PR #28](https://github.com/skylart2025S/Life-Planner/pull/28) was pushed, independently reviewed and merged normally. Both required checks passed on reviewed implementation head `fe554f6ddd5ee9598eb9153ae2bc863dbb43bd0a` (runs [47139167458](https://github.com/skylart2025S/Life-Planner/actions/runs/47139167458) and [47139297594](https://github.com/skylart2025S/Life-Planner/actions/runs/47139297594)). Merge commit: `903dcbff8ccb1cbd0cfcf734af5b0d50913c3ec2`. Merged-main workflow [run 47139524757](https://github.com/skylart2025S/Life-Planner/actions/runs/47139524757) passed.
- Browser E2E/accessibility audit: not performed.

## Risks and continuation

- Local storage is browser/device scoped, not backed up or synchronized. LP-106 and LP-103B remain incomplete.
- Weekly rules lack per-date exceptions/skipped occurrences; those are an explicit remaining LP-106 acceptance criterion.
- Next: continue LP-106 with per-date exceptions/skipped occurrences and account-backed routine persistence after the connected plan/identity journey is ready. This weekly device-only slice does not close the full recurrence or release gates.
