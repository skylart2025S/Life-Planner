# Product specification — draft 0.1

## Evidence and assumptions

Confirmed from the user's earlier messages in “AI Life Planner Concept”: a calendar controlled through chat; routine planning such as gym Monday/Wednesday/Friday and studying on other days; schedule changes should affect related meals, clothing, and plans; eventual publication and growth; development with agents, frequent commits, and documentation.

The detailed earlier assistant design was not readable. The supplied repository, https://github.com/skylart2025S/Life-Planner, was cloned on 2026-11-19 and contained no commits or files. The architecture below is a new proposal, not a recovered or approved historical design.

Historical provisional choices recorded at the 2026-11-19 baseline: web-first product, Python planning core, PostgreSQL storage, a web UI, preview before confirmation, and Google Calendar as a possible first provider. Since then, an optional OpenAI Responses adapter has been wired for account-plan chat and account-wardrobe ranking, but this repository includes no production identity host and no live-provider configuration has been enabled or evidenced. The browser remains dependency-free JavaScript; hosting and calendar-provider choices remain open.

## First user journey

1. User sees their week, including routines and related preparations.
2. User says, “I can't go to the gym on Wednesday.”
3. If no replacement time is given, the assistant asks a targeted question or proposes available alternatives. It does not invent a commitment.
4. Once the destination is resolved, the planner checks conflicts and creates one proposal containing all affected items.
5. The UI immediately previews the calendar, meal, and clothing changes together.
6. Confirmation applies the proposal once; an outdated proposal must be regenerated.

## Requirements and acceptance criteria

| ID | Requirement | Acceptance |
| --- | --- | --- |
| LP-01 | Calendar and routines | Week view supports timezone-aware one-off events; recurring rules and exceptions follow in a later slice. |
| LP-02 | Chat intent | Supported requests produce validated commands; unclear event, date, or time yields clarification. |
| LP-03 | Coordinated updates | Moving a root event also moves directly linked meal/clothing preparations; unrelated events remain unchanged. |
| LP-04 | Constraints | No new overlapping scheduled items; fixed commitments cannot be moved. |
| LP-05 | Preview and apply | Preview has no mutation; apply requires explicit confirmation and matching plan revision. |
| LP-06 | Retry safety | Reapplying the same confirmed proposal does not duplicate changes or advance revision again. |
| LP-07 | Account isolation | Every read/write is scoped to the authenticated owner; a different user cannot access a plan. |
| LP-08 | Explainability | Each proposal states affected items and the reason; recommendations distinguish provided facts from missing context. |
| LP-09 | Preferences | Meal/clothing recommendations respect explicitly provided preferences; missing allergy, weather, or wardrobe context is not fabricated. |
| LP-10 | Recovery | Production includes persisted change history, undo proposals, and visible external synchronization failures. |

Implemented slices now include deterministic planning and revision-bound proposals, owner-scoped PostgreSQL plan/wardrobe/preference operations, signed-token API authentication, and a device-only calendar and wardrobe. Separate account-plan pages can discover/read plans, preview and confirm supported moves, and conditionally use chat with per-message sharing consent, bounded clarification, and separate proposal confirmation. A separate account-wardrobe flow can load saved outfits/preferences and request consent-gated model ranking. Ranking does not alter plans; account-plan outfit attachment is a separate revision-checked flow with explicit confirmation. Both account flows require a trusted host-injected session callback. This repository has no production identity host; AI feature flags default off and the shared request quota defaults to zero, so the checked-in local prototype makes no live model calls. Device calendar/wardrobe storage is not cloud persistence. Meal recommendations, production sign-in, account-backed routines/undo, external calendar sync, and release gates remain open; see the [backlog](BACKLOG.md) and [delivery plan](DELIVERY_PLAN.md). Internal snapshots and direct-library owner parameters remain trusted access, not authentication or database row-level security.

## Scope boundaries

The first release should plan a week, interpret a narrow set of calendar commands, preview downstream effects, and confirm changes. It will not book travel, buy meals/clothing, send messages, or provide medical treatment advice. Domain “agents” should be simple modules until independent reasoning or tool access is demonstrably necessary.

## Open decisions

- Frontend framework, mobile needs, sign-in provider, and initial calendar integration.
- Whether users can opt into automatic application after trust is established.
- Meal/wardrobe data sources and what users want to enter manually.
- Product targets for latency, per-user AI cost, retention, and expected active users.
- Semantics for recurrence, daylight saving changes, meal windows, and unschedulable requests.

## Confirmed visual direction

The user requested the warm neutral palette above, then a simpler interface inspired by Acloset because the initial dashboard looked too much like an AI-generated template. Use a practical calendar, selected-day content, restrained sans-serif type and functional controls. Avoid decorative hero slogans, sparkle imagery and summary cards without useful actions. Use [Acloset’s official calendar example](https://media.acloset.app/homepage/app/main/app_style_calendar_en_540x1119.webp) as a layout reference, while keeping original Life Planner branding and sample content. Do not import third-party photos or claim a connection to Acloset.

## Professional product completion

The user reaffirmed on 2026-11-20 that the full goal includes real AI, outfits and scalability. The [delivery plan](DELIVERY_PLAN.md) defines the completion gates: owned saved data, live evaluated AI, grounded outfit/meal recommendations, routine/recovery/integration, and measured release readiness. Account-plan chat, model-ranked outfit slices, and the bounded LP-107C8 meal-candidate ranking slice are wired behind host/session and default-deny provider gates; these do not provide a production sign-in host or evidence of live model quality. The meal ranker can only reorder deterministic candidates, refuses all candidates when allergies or other clarifications apply, and does not provide allergy safety. The product is not release-ready. Manual garment capture and device-only persistence are interim modes, never substitutes for authenticated, account-backed saving.

## Personal calendar interim delivery (LP-103A)

The LP-103A device-only calendar is an empty calendar with actual dates, user-entered one-off plans, before/after preview, explicit create/edit/move/delete confirmation, overlap prevention and fixed-time safeguards. Data persists only in this browser profile; this device-calendar path has no cloud backup, authenticated calendar connection or live AI interpretation. Account-plan chat is a separate, conditional flow described above and does not change device-calendar data. The device wardrobe uses separate storage, while users may explicitly attach an outfit snapshot to a device event or routine; those records remain device-only. Production identity and the professional release gates remain open.

## AI priority — November 27

Historical priority adjustment (2026-11-27): the user asked to begin AI development and chose “No preference—build the integration first.” LP-104A1 began the provider-neutral intent boundary and optional adapter. Later slices added conditional account chat, bounded clarification, atomic revision-bound preview proposals, separate confirmation, and consent-gated account-wardrobe ranking. Test fakes and the public synthetic corpora validate contracts only; they do not establish live understanding or recommendation quality. Live identity/provider activation, governed held-out evaluation, meal grounding, spending/abuse/retention controls, and release readiness remain acceptance requirements.
