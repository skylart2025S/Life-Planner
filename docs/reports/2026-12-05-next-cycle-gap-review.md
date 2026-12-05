# Next-cycle coordination review — 2026-12-05

## Current position

The latest integrated feature, LP-107B3E (PR #66), lets a future host-backed session load and explicitly edit account preferences. It does not configure an identity provider, and the UI explicitly says the saved preferences do not power recommendations yet. The available account wardrobe and outfit-selection flow and the offline LP-107C0 candidate boundary provide useful inputs for a recommendation slice, but there is not yet an account-backed recommendation endpoint or a recommendation UI. The product specification and delivery plan still require recommendations grounded in the owner's data, with unknown facts surfaced rather than invented.

The root checkout was clean on `docs/LP-107B3E-evidence` at `87fc3e8`, with its then-current fetched `github/main` at `c2ec9c5`; the last feature and evidence branches were visible in the clone. The first `gh pr list --state open` request failed with an API connection error. Later in the cycle, the coordinator reports that the GitHub query succeeded and returned `[]`; PR #66 and evidence PR #67 are both merged, and main is at the merged evidence commit beginning `0059030`. My local clone was not refreshed after that observation, so its `github/main` ref remains at `c2ec9c5`. No duplicate recommendation task was found in the local backlog or latest reports.

## Recommended next deliverable: LP-107C1 — account-scoped, preference-grounded outfit ranking

Implement a small, deterministic ranking boundary that takes a trusted owner's current `WardrobeSnapshot`, `PreferencesSnapshot`, and occasion, builds candidates through the already-reviewed LP-107C0 boundary, and ranks them only by exact, case-insensitive matches between explicitly preferred colors and the colors of garments in each candidate. Include the preference and wardrobe revisions plus a concise explanation/provenance for every result. Preserve stable source order for ties. When no preferred colors are set, preserve candidate order and say that no color preference was applied. Do not pretend to use `preferred_styles`: garments currently have no style metadata. Return the existing missing-wardrobe clarification when there are no eligible candidates; do not fabricate items or turn preference matches into safety claims.

### Candidate ownership/files

- Implementation owner: `life_planner/outfit_recommendation.py` (extend the deterministic boundary; no provider, storage, or mutation side effects).
- Tests: `tests/test_outfit_recommendation.py` (exact matches, case-insensitivity, multiple matching garment colors counted once per distinct preferred color, stable ties, empty preferences, stale/malformed preference data, ineligible candidates, and explicit non-use of style metadata).
- Coordinator owns `docs/BACKLOG.md`, `docs/STATUS.md`, `docs/reports/`, branch integration and any API/UI wiring. Keep that outside the implementer's assignment.
- Independent reviewer: read-only review of the complete diff and exact final source/test hashes, with findings in a separate report.

### Acceptance criteria

1. Only complete, available, occasion-eligible outfits from the provided owner-scoped wardrobe snapshot can be returned; reuse LP-107C0's strict candidate validation rather than creating a second candidate contract.
2. Ranking uses only exact normalized matches to the owner's saved `preferred_colors`; it does not treat free-form preference strings as model instructions, infer a style, infer weather, or claim an allergy/health property.
3. Candidate snapshots and both source revisions are preserved; selection continues to validate against the exact candidate set/revision. Deterministic ordering and tie behavior are tested.
4. Missing or malformed context fails closed with a typed clarification/error, never an invented recommendation. Empty preferences result in a clearly identified unpersonalized deterministic ordering.
5. The module stays offline/pure and has no provider, database, API, identity, network, or plan-write side effects. Tests and report explicitly distinguish this rules-based slice from live AI and recommendation-product completion.
6. Full relevant Python tests, syntax/diff checks, independent review, current-head PR checks, and merged-main checks are recorded before calling it integrated.

### Overlap/dependency risks

- Existing `life_planner/outfit_recommendation.py` and `tests/test_outfit_recommendation.py` are the LP-107C0 trust boundary. Extend those files only through a single named implementer; do not modify the adjacent `outfit_snapshot.py`, storage, API models/routes, or browser UI in parallel.
- Preference rows are already owner-scoped and exact-key validated in storage/API, but no identity host is configured. A future API caller must obtain both snapshots for the same authenticated owner; this pure helper does not prove ownership. Keep route/UI activation as a separate task.
- Existing garment records expose color but no style tags; applying `preferred_styles` now would be fabricated matching. A future schema/UI change is needed before styles can ground ranking.
- Meal recommendation is not a safer immediate slice: there is no user-owned pantry/ingredient/recipe source and stored allergy strings are explicitly not safety enforcement. Avoid inferring ingredient absence or claiming allergy-safe recommendations. A later meal slice first needs a reviewed source/ingredient contract and a fail-closed safety design.
- Live model ranking/evaluation depends on configured identity, provider credentials and spend governance; none is available here. The user asked to build integration without a provider preference, so this offline deterministic step advances the grounded path without making those unresolved choices a blocker or falsely claiming live AI.

## Why this is next

The direct, newly merged gap is that the Preferences page stores values but does not affect any recommendation; the wardrobe snapshot and outfit candidate contracts are already in place. A bounded color-match ranking creates an observable end-to-end domain behavior with available explicit data and strict provenance while preserving the ability to replace ranking later. In contrast, jumping to meals lacks ingredient facts and creates a material risk of false safety claims; turning on live model calls is blocked by missing identity, credentials, spend approval, and held-out acceptance governance. The larger LP-107C goal remains open after this slice.

## Repository/PR limitation

The first `gh pr list --state open --repo skylart2025S/Life-Planner` call returned `error connecting to api.github.com`. The coordinator subsequently observed a successful query returning no open PRs and confirmed PRs #66 and #67 merged, with main at evidence SHA prefix `0059030`. A repeat query from this review agent still failed to connect; the later successful result is therefore attributed to the coordinator. Refresh local refs and recheck GitHub immediately before implementation/PR creation.
