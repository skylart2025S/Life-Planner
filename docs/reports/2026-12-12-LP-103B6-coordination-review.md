# LP-103B6 coordination review — 2026-12-12

## Cycle review

- Starting point: clean working tree on the LP-107C10 merge-verification branch. Its parent includes the verified LP-107C10 code delivery; the documentation-only PR #107 merge was observed in the previous cycle, while local `origin/main` has not been refreshed since PR #106. The checked-out documentation already records the PR #107 verification.
- GitHub access is currently unavailable from this runner (`github.com` DNS lookup failed), so the open-PR list and current remote head cannot be rechecked in this cycle. No local uncommitted changes or in-progress local implementation were present at cycle start.
- User-journey gap: the account-plan browser supports creating a new plan, reopening, moving events, attaching grounded outfits/meals, and undoing the latest supported change. It has no way to add a new event to an already existing saved plan.
- Ready slice: let a user add one explicitly entered event to the currently selected owned account plan, review a server-computed preview, cancel without changing the plan, then separately confirm an idempotent append. The action remains owner-scoped, keeps the device-local calendar separate, and makes no AI/provider call.
- This work does not enable live AI, add sign-in, configure credentials or spending, integrate an external calendar, or authorize deployment.

## Acceptance

1. From an already selected account plan, the user can enter one bounded event and request a preview tied to the plan's exact current revision. The server returns the exact proposed item; preview does not alter plan items or revision.
2. Cancel clears the preview and causes no apply. Confirmation is a separate explicit action and uses the server proposal plus a required idempotency key.
3. The API derives the owner only from authentication, locks the owned plan, checks `expected_revision`, validates the item and identifier, limits the plan to 500 items, rejects linked/preparation items in this slice, and rejects time overlap with any current item.
4. Confirmation atomically inserts the event, increments the plan revision, and writes immutable proposal/change history, an idempotency receipt, and an outbox event. A matching retry returns the original result; key reuse for another operation, stale revisions, foreign/missing plans, duplicate IDs, overlap, and malformed input fail closed.
5. The new item is undoable through the existing one-step undo flow. Undo previews the exact removal, cancel has no writes, and separately confirmed undo atomically removes only the newly added item and records its own immutable history. It cannot remove a changed/replaced item or cascade linked items.
6. The browser reconciles an uncertain save by reading the same owner-scoped plan and comparing the exact stable item ID and payload; it never generates a second item or applies again under a different key. Errors and successful saves trigger a fresh plan/history read.
7. Drafts/previews/recovery state clear on account-session replacement or plan switch. Rendering uses text nodes; preview open/cancel transfers focus accessibly. Neither confirmation nor undo mutates browser/device-calendar storage.
8. Backend/API/storage/undo tests and API-client/controller/browser tests cover the full confirmation, cancellation, retry, stale revision, ownership, validation, undo and device-isolation cases. Final implementation receives a distinct agent's review before PR creation.

## Proposed contract and ownership

- Preview route: `POST /v1/plans/{plan_id}/proposals/items` with `{type:"add_item", expected_revision, item:{id,title,kind,start,end,linked_to:null,fixed}}`. It returns the existing proposal envelope, with one change whose `before` is `null` and whose `after` is the new item. The server persists only the inert proposal.
- Apply route: existing `POST /v1/plans/{plan_id}/proposals/{proposal_id}/apply` with `{confirmed:true}` and `Idempotency-Key`. A new immutable history type, `item_add`, identifies the operation.
- Backend specialist owns `apps/api/app.py`, `apps/api/models.py`, `life_planner/planning.py`, `life_planner/storage.py`, one new migration, and directly related backend tests under `tests/`.
- Web specialist owns `apps/web/api-client.js`, `apps/web/owned-plan-browser.js`, `apps/web/owned-plans-ui.js`, `apps/web/index.html`, `apps/web/styles.css`, and directly related web/browser tests.
- Coordinator owns this report, product/backlog/status integration, final cross-surface verification, review coordination, branch/PR/merge checks, and delivery reporting. Independent reviewer owns a separate review report and makes no implementation edits.

## Release and review gate

Review the exact final implementation commit, resolve every actionable finding and have the reviewer recheck fixes. Before opening a PR, verify the diff contains only the assigned slice and the required local acceptance suites pass. Push only the task branch. Merge only after verifying independent review coverage and all required automated checks on the exact current PR head; do not bypass branch protection. Verify merged-main checks afterward. Deployments remain outside scope.
