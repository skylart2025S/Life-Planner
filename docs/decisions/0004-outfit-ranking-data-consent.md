# Decision 0004: consent and data boundary for outfit ranking

**Status:** accepted for integration development; live activation remains disabled
**Date:** 2026-12-06

## Context

LP-107C0/C1 provide a pure, validated candidate set from the authenticated
account's wardrobe. A model ranking can be useful only if it receives enough
grounded facts to compare those eligible outfits. Saved account preferences now
exist separately, and the user authorized development of live AI integration
without selecting a provider. No identity host, provider key, spending budget,
positive request quota, or production deployment is configured or authorized.

## Decision

Add a separate `AI_OUTFIT_RANKING_ENABLED=false` server gate and an authenticated
request requiring `share_wardrobe_with_ai: true`. On an enabled, quota-admitted
request, share only a bounded snapshot of eligible candidate IDs, outfit names,
garment slot/category/name/color, selected occasion, and the user's explicitly
saved preferred colors. Do not send account owner IDs, wardrobe/preference
revision identifiers, plan or calendar data, meal preferences, saved style
strings, inferred facts, or credentials. Candidate and preference strings are
untrusted data, never provider instructions. The provider may return only one to
three unique candidate IDs; trusted code checks every ID against the exact
server-held candidate set and revisions before returning any recommendation.

The response is an inert ranked list with an explicit provenance note. It does
not attach an outfit to a plan or mutate user data. Attachment still requires
the existing separate account-plan preview/confirmation flow. A lack of eligible
outfits returns a clarification without a model call. Invalid/refusal/unknown
IDs fail closed. No live call or paid usage is part of implementation tests.

## Consequences

- `AI_OUTFIT_RANKING_ENABLED` is independent from calendar intent's
  `AI_PROVIDER_ENABLED`; both use the server-side OpenAI key/model and shared
  per-account UTC request-count cap, which defaults to zero.
- The account wardrobe screen now provides per-request disclosure/consent and
  treats accepted results as inert suggestions with revision and exact current-
  wardrobe eligibility checks. The repository still has no trusted
  identity/session host. Before paid traffic, configure the key in server-side
  secret storage, register a supported model, connect that host, approve a spend
  budget, choose an intentional positive request cap, and add distributed abuse
  limits, retention/deletion controls, and held-out evaluation. The request cap
  is not a dollar limit. At the time this decision was written, calendar-chat
  consent UI remained open; LP-104B3/B6 later added a conditional browser flow.
  A production identity/session host and live-provider activation remain open.
