# LP-107C8 coordination review — 2026-12-10

## Current journey gap

LP-107C7 adds account-owned, user-entered recipe notes and deterministic
pantry/preference candidate matching. That journey is useful groundwork but
does not provide model-backed meal recommendations. The notes are unverified
and are not a trustworthy recipe source or allergy-safety evidence.

## Selected slice and acceptance

Implement a separately gated, consented AI route that can only reorder the
exact deterministic candidates rebuilt from one authenticated owner's current
pantry, meal preferences, and saved recipe snapshot. Allergy notes and all
other deterministic clarification must return zero candidates without calling
the provider. Model output must be a complete permutation of exact candidate
IDs; the API returns original candidate facts only, rereads revisions after
the call, and does not write to a plan. The browser requires unchecked
per-request consent, clearly discloses the only fields sent, and clears stale
results. Provider calls remain disabled by default; tests use fakes only.

## Assignments and boundaries

- Backend worker: `apps/api/app.py`, `apps/api/config.py`, `apps/api/models.py`,
  `life_planner/meal_recommendation.py`, `tests/test_meal_ranking_api.py`.
- Adapter worker: `life_planner/openai_meal_ranker.py`,
  `tests/test_openai_meal_ranker.py`.
- Browser worker: `apps/web/api-client.js`, `apps/web/pantry-account.js`,
  `apps/web/pantry.html`, `apps/web/pantry.css`, `tests/web/meal-ranking.test.js`,
  `tests/browser/meal-ranking-flow.test.mjs`.
- Coordinator: activation preflight, product/architecture/AI integration
  documentation, decision record, status/backlog, review coordination, and
  integration checks.

No production identity host, provider key, approved spending budget, positive
quota, provider-side dollar limit, or deployment is included. The request
quota counts requests and is not a spend cap. Live quality remains unevaluated.
