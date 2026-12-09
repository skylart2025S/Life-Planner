# LP-107C7 coordination review — 2026-12-09

## Current gap and selected slice

LP-107C4 provides a deterministic, fail-closed meal-candidate contract, LP-107C5 stores each account's explicitly entered pantry, and LP-107C6 adds a revision-checked account pantry editor. Users still cannot maintain recipe facts or request a meal candidate from that owned context. The selected bounded deliverable is LP-107C7: an account-owned, revision-guarded recipe library plus deterministic candidate requests grounded only in the account's saved pantry, saved preferences, and saved recipe entries. These are user-entered and unverified recipe notes, not a trusted public catalog, medical advice, or allergy-safety guarantee. Allergy notes must result in clarification and no meal candidates. No live model/provider call is part of this slice.

## Acceptance

- Owner identity comes only from the verified bearer session. Recipe reads and atomic expected-revision replacements are owner-isolated, bounded, strictly validated, and safe on stale writes.
- Meal-candidate requests submit only revisions; the API reads pantry, preferences, and recipe facts from one owner-scoped consistent snapshot, then applies the existing deterministic grounding contract without mutation.
- Candidate facts are copied from saved owner recipes; missing pantry or recipe context, unmatched restrictions, and any allergy note fail closed with clarification and zero candidates. Responses expose revisions/provenance and do not imply verified source or safety.
- The account UI explicitly loads, edits, previews, and separately confirms recipes; drafts/candidates clear on account teardown and stale context. Suggestions are read-only. If pantry or recipe drafts differ from saved state, the user must save/cancel first; no recommendation is computed from a hidden stale snapshot.
- Focused UI/API/domain checks, complete local browser-unit suite, the Chrome meal journey where available, syntax/compile and diff checks, independent review of final hashes, and both required current-head Foundation CI checks precede merge. Merge only after exact-head CI and review coverage; never bypass branch protection.

## Ownership

| Owner | Files |
| --- | --- |
| API client | `apps/web/api-client.js`, `tests/web/api-client.test.js` |
| API/storage | `migrations/009_account_recipes.sql`, `life_planner/storage.py`, `apps/api/models.py`, `apps/api/app.py`, `apps/api/errors.py`, `tests/test_recipes_api.py` |
| Account pantry UI | `apps/web/pantry.html`, `apps/web/pantry.css`, `apps/web/pantry-account.js`, `tests/web/meal-candidates.test.js`, `tests/browser/meal-candidates-flow.test.mjs` |
| Coordinator | task coordination, final delivery and coordination reports, `docs/BACKLOG.md`, `docs/STATUS.md`, `docs/DELIVERY_PLAN.md`, Git/PR integration |
| Independent reviewer | Read-only exact-head review; own `docs/reports/2026-12-09-LP-107C7-review.md` only |

## Repository, risks, and decision boundary

This cycle uses the shared writable checkout `/tmp/Life-Planner-LP107C4` on branch `agent/LP-107C7-grounded-meal-candidates`, based on the then-current `origin/main` commit `696aa8a263cce477027823f9c796cce52a8fa906`. The branch was clean at start. The last successful remote open-PR query returned none; a later refresh failed to connect to GitHub, so no fresher remote state is claimed. Existing account UI depends on a trusted host-injected session callback; no production sign-in host is configured. Backend/PostgreSQL tests may be unavailable locally because the workspace lacks `psycopg` and a configured database; Foundation CI must validate the migration, API, and database paths.

The user authorized merging independently reviewed PRs only when required checks pass on the current head. Provider activation, additional usage/spend, and deployment are not authorized by this slice. It makes no provider request, changes no AI flags/quota, and does not claim live AI or allergy-safe meal advice.
