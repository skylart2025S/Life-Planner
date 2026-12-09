# Next-cycle gap review — 2026-12-09

## Current state checked

This read-only review used the clean local `main` checkout at `e1e5a9224d6367f7f8d28d38ed8dda868807fb9e`. The coordinator reports PR #92 merged and no open PRs; I did not independently query GitHub. The latest status records LP-103B5 as merged, adding another owned account-plan create path. It does not provide production sign-in: account plan, wardrobe, and chat journeys still depend on a trusted host-injected session callback. Existing outfit selection and conditional chat clarification are implemented, but live model acceptance is not.

The remaining high-value user-facing gap that can progress without provider credentials or paid traffic is grounded meal planning. `docs/DELIVERY_PLAN.md` says known pantry/ingredient context and a safe allergy contract are absent. The existing account preference model stores user-entered dietary restrictions, allergies, avoided ingredients and cuisines, but there is no pantry inventory or meal recommendation contract. The current outfit slice already has an offline boundary pattern, but its success does not close meal grounding.

## Recommended bounded slice

**LP-107C4: offline meal-grounding contract, with no endpoint/provider/UI.**

Initial file ownership should be non-overlapping:

- Implementer: new `life_planner/meal_recommendation.py`.
- Independent test owner/reviewer: new `tests/test_meal_recommendation.py` and review the final implementation diff.
- Coordinator may separately update the backlog/status/report after acceptance; those files are outside the implementation owner’s scope.

The pure contract should accept a bounded, explicit per-request list of available ingredients and explicitly saved meal preferences. It must not invent pantry contents or interpret free-form allergy strings as a validated allergen ontology. Missing pantry context should produce a typed clarification rather than a meal recommendation. A candidate can reference only ingredients present in the supplied snapshot; unknown ingredient IDs and malformed/extra fields fail closed. Allergy-related output must make no “safe” or “allergy-free” claim. Preferences and ingredient strings are untrusted data, never instructions. No storage, database, API, provider, external recipe source, or plan mutation is in scope.

## Acceptance boundary

- Strict bounded input/output validation; deterministic results from the supplied snapshot only.
- Empty or absent pantry data returns clarification and no candidate.
- Candidate ingredient references are a subset of the exact supplied ingredient IDs; unknown, duplicate, excessive, malformed, or stale identifiers are rejected.
- Explicit dietary restrictions and avoided ingredients are checked with conservative normalized exact matching; ambiguous ingredient aliases do not get silently expanded or treated as equivalent.
- Allergy preferences are retained only as an explicit constraint signal and never support a safety certification. If the contract cannot establish an unambiguous match, it returns clarification/no recommendation.
- Tests cover missing/empty context, grounded IDs, disallowed/ambiguous matches, malicious strings, malformed boundaries, deterministic ordering, and the absence of external calls.
- Focused test suite, syntax/format checks, and `git diff --check` pass. No live provider quality or recommendation-quality claim is made.

This is deliberate offline groundwork, not an attempt to fabricate a recipe catalog. A later user-facing/provider slice requires a reviewed recipe source and a privacy/consent decision for sharing pantry and dietary/allergy details with an external provider.

## Separate blockers

- **Production identity/session host:** still required for actual account saved-plan, wardrobe, and chat use. This is an operational integration dependency; it should not block the offline contract above.
- **Live AI:** credentials in secure server configuration, approved spending limit, deliberate positive request quota, distributed abuse controls, retention/deletion policy, and governed held-out quality, latency, and cost evaluation are still required. No credentials should be pasted into chat, and no paid request or deployment is authorized by this review.
- **Meal recommendations:** recipe source/provenance and a validated allergy-safety contract are absent. The proposed contract explicitly does not resolve either and cannot be represented as complete meal recommendations.
