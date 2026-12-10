# Decision 0005: consent and candidate boundary for meal ranking

## Context

The account pantry can produce deterministic, owner-scoped candidates from
explicitly entered, unverified recipe notes. That makes a narrowly bounded
model-ranking slice possible without asking a model to invent recipes,
ingredients, pantry facts, or allergy judgments. The existing candidate route
is deterministic and remains available independently of AI configuration.

## Decision

Add a separate, disabled-by-default account meal-ranking route. It rebuilds
the deterministic eligible candidate set from one authenticated owner's
current pantry, meal preferences, and saved recipe snapshot. The request
contains only the three expected revisions and an explicit
`share_meal_context_with_ai: true` consent flag. The provider receives only
bounded candidate IDs, names, ingredient names, cuisine, and unverified
dietary tags. These user-entered strings are untrusted data, never
instructions. No plan, pantry, owner, preference text, or arbitrary request
message is sent.

Before ranking, the same deterministic meal validation applies. Any allergy
note, missing/ambiguous context, or empty candidate set returns a
clarification with no candidates and no provider call. The provider can return
only a full permutation of the exact eligible candidate IDs. The API validates
set equality and reorders the original trusted candidates; it cannot create,
remove, or modify a candidate or its facts. The result is read-only and is not
written to a plan.

The route requires `AI_MEAL_RANKING_ENABLED=true`, which defaults to false,
the existing server-side OpenAI configuration, and the existing shared
per-account atomic request quota. The request quota is not a dollar budget.
Tests use controlled offline providers/transports only; no key, paid request,
provider activation, or deployment is part of this implementation.

## Consequences and limits

Per-request consent is unchecked by default in the account UI and explains
exactly which fields are shared. Saved recipe notes and tags are user-entered
and unverified. Candidate matching and allergy clarification are deterministic
but do not certify health, ingredient completeness, cross-contamination
status, or medical safety. The model only reorders currently eligible
candidates; it does not provide nutrition, dietary, allergy, or safety claims.
Real-account activation still depends on a trusted identity/session host,
secure server credentials, an approved spending budget, deliberate positive
request caps, abuse and retention/deletion controls, and evaluated live
quality, latency, and cost.
