# LP-107C10 coordination review — 2026-12-12

## Cycle review

- Starting point: clean task checkout branched from the freshly fetched `origin/main` (`db55eb1`). The preceding verified delivery added account-plan undo. Current GitHub open-PR query returned no entries.
- User-journey gap: owner-entered recipes and owner-scoped pantry/preferences can produce deterministic meal candidates, but a selected candidate cannot yet be attached to a saved account plan. The UI has no meal-to-plan preview/confirmation path.
- Ready slice: add explicit, revision-bound attachment of one exact eligible meal candidate to an owner-scoped `kind=meal` plan item. This is a local/offline implementation task and does not depend on provider credentials, identity-host selection, paid usage, or deployment.
- Separate unresolved release gaps: there is still no production identity/session host, and live-provider activation requires secure server configuration, explicit spend limits and abuse controls, retention/deletion policy, and governed live quality/cost/latency evaluation. This slice does not address or imply those gates are satisfied.

## Acceptance

1. A selected meal plan item can show a read-only preview containing the exact eligible owner-entered recipe facts and the plan, pantry, preferences, and recipe-catalog revisions used.
2. Canceling a preview changes no account data. Saving requires a separate explicit confirmation and an idempotency key.
3. The API derives the owner only from authentication and atomically revalidates plan ownership, `kind=meal`, recipe eligibility, and all expected revisions before storing a snapshot.
4. Stale, foreign, invalid, allergy-uncertain, or no-longer-eligible selections fail closed without partial writes. Recipe facts are not presented as verified or allergy-safe.
5. The immutable snapshot appears on the saved item, survives moves, and can be restored through the existing history/undo flow.
6. Preview data clears on plan/session changes; device storage and calendar data remain untouched.
7. Offline unit/API/browser tests exercise confirmation, cancellation, retry/idempotency, stale revisions, ownership and snapshot/history behavior. No live model request or provider key is used.

## Contract and owners

- Proposed route: `PUT /v1/plans/{plan_id}/items/{item_id}/meal`, with `recipe_id`, `expected_plan_revision`, `pantry_revision`, `preferences_revision`, `recipe_revision` (current recipe-catalog revision), and literal `confirmed: true`; header `Idempotency-Key` is required.
- Response returns `plan_id`, `item_id`, `applied_revision`, and a server-built immutable snapshot with `recipe_id`, `recipe_revision`, `recipe_source_revision`, `name`, exact `ingredients`, `cuisine`, and `dietary_tags`. Plan reads expose it as `meal_snapshot`.
- Backend specialist owns `life_planner/planning.py`, `life_planner/storage.py`, `apps/api/models.py`, `apps/api/app.py`, a new migration `migrations/011_account_plan_meal_snapshots.sql`, and new focused backend test files only.
- Browser specialist owns `apps/web/api-client.js`, `apps/web/owned-plan-browser.js`, `apps/web/owned-plans-ui.js`, `apps/web/owned-plans.css`, `apps/web/index.html`, and the directly related web/browser tests only.
- Coordinator owns this report, status/backlog integration, final integration checks, review coordination and delivery reporting. Independent reviewer owns a separate report and reads implementation without editing it.

## Review and integration gate

The implementation must receive a final source review from an agent other than its author. Findings are resolved and reviewed again before a PR. Commit/push and PR creation follow acceptance; merge only after the final PR head has independent review coverage and all required checks pass on that exact head, without bypassing protection. Deployment is outside scope.
