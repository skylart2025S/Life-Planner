# Architecture — provisional

Start as a modular application with one planning service. Keep language-model reasoning outside the deterministic rules that commit schedule changes. Scale based on measurements rather than splitting every module into a service.

```mermaid
flowchart LR
  UI[Calendar and chat UI] --> API[Authenticated API]
  API --> Intent[AI intent adapter]
  Intent --> Rules[Planning and validation core]
  API --> Rules
  Rules --> Proposal[Proposal preview]
  API --> DB[(PostgreSQL: users, plans, proposals)]
  DB --> Outbox[Transactional outbox]
  Outbox --> Worker[Calendar sync worker]
  Worker --> Providers[Calendar providers]
```

The planning core, adapter interfaces, and PostgreSQL storage for plans/proposals/history/outbox records exist today. The authenticated FastAPI service is implemented in `apps/api/`. `apps/web/` contains separate device-only calendar/wardrobe journeys and conditional account-plan/account-wardrobe/account-pantry journeys. A trusted host must inject the short-lived session callback before those account pages can make authenticated requests; this repository does not include a production identity host. Account chat, model-ranked outfit suggestions, and model-ranked meal candidates are wired to optional OpenAI Responses routes, but their server flags default off and the shared per-account request quota defaults to zero. Meal ranking only reorders deterministic, owner-scoped pantry-matched candidates and returns no candidate when allergy notes or another clarification applies. No live model call or quality evidence has been observed. The outbox delivery worker remains planned. See [persistence details](PERSISTENCE.md) and [AI integration gates](AI_INTEGRATION.md).

## Modules and ownership boundaries

| Module | Responsibility | Must not do |
| --- | --- | --- |
| Web | Render week, chat, proposal diff, confirmations | Hold provider secrets or silently commit plans |
| API | Authenticate, authorize, validate commands, rate limit | Trust user IDs supplied in request bodies |
| Intent adapter | Convert text into a typed intent or clarification | Write the database or call mutating calendar tools |
| Planning core | Constraints, affected items, conflicts, proposal revisions | Depend on a model for correctness |
| Recommendation modules | Suggest meals/clothes from explicit preferences and context | Invent available food, wardrobe, or allergy facts |
| Persistence | Atomic plan revision, proposal, audit entry, outbox record | Apply partial updates |
| Worker | Retry idempotent external synchronization | Treat provider success as a database transaction |

## Data model to implement

- User: ID, IANA timezone, preferences, consent/settings.
- Plan: ID, user ID, monotonically increasing revision.
- PlanItem: ID, plan ID, owner, kind, title, UTC interval, fixed flag, optional dependency.
- Routine: local wall-clock recurrence rule, IANA timezone, exceptions; separate from individual occurrences.
- Proposal: owner, plan ID, base revision, before/after changes, reason, status, expiry.
- ChangeSet: immutable audit record, actor, applied revision, request ID; drives undo proposals.
- ProviderConnection: owner, provider, encrypted tokens, sync cursor.
- OutboxEvent: owner, change set, operation ID, delivery status and retry metadata.

PostgreSQL storage indexes items by owner/plan/start and enforces composite relationship keys. Each service operation locks the plan row before taking a snapshot; apply commits items, revision, audit history, a scoped retry receipt, and an outbox event atomically. Storage accepts a trusted owner parameter. The API derives it from a verified issuer/subject pair; there is no database row-level security. The original in-memory Planner remains available and is deliberately single-process, nonpersistent, and not thread-safe. The API configures connection/lock/statement timeouts and a per-process concurrency cap. Production pooling, capacity measurements, account lifecycle and backup/restore remain required.

## Time and scheduling semantics

The prototype accepts aware datetimes, rejects nonexistent local times where timezone data identifies them, compares UTC instants, and shifts direct dependencies by equal elapsed duration. Explicit DST folds identify resolved instants. All items are exclusive time blocks; adjacent blocks are allowed. It does not choose another time when a conflict occurs. One-level dependencies only are allowed. It preserves meal/clothing content while moving preparation times; it does not generate new recommendations. Applying requires the literal boolean `True`, not another truthy value.

Production stores an IANA timezone alongside UTC instants and resolves local times before calling the core. Reject ambiguous/nonexistent local times until clarified. Recurrence must preserve intended local wall-clock time across daylight saving transitions; elapsed-time shifting is not a recurrence engine.

## Scaling path

1. One deployable API, PostgreSQL, and one worker. Use bounded AI calls with timeouts, schema validation, cancellation, and user quotas.
2. Add stateless API replicas and workers when latency/queue metrics justify them. Serialize commits per plan through database revision checks.
3. Use an outbox for calendar synchronization; exponential backoff, retry limits, dead-letter handling, and visible sync status. Never claim database/provider atomicity.
4. Cache suitable weather/reference context; key any private cache by owner. Batch calendar reads and honor provider rate limits.
5. Measure proposal latency, conflict rate, model token cost, correction rate, and sync lag. Establish numeric budgets before release.
6. Partition high-volume tables or extract services only after measured bottlenecks. Test backup restoration and data deletion before public launch.

## AI evaluation and privacy

Maintain synthetic fixtures covering ambiguous dates, multiple matching events, unavailable times, DST transitions, invalid tool output, prompt injection in event titles, and preference constraints. LP-104A3 adds an offline synthetic development corpus and recorded-output scorer under `evals/`; it is not a held-out set or model-quality evidence. Version prompts alongside code. A new model/prompt must pass reviewed held-out command-extraction and clarification evaluations before rollout. Log request IDs and aggregate metrics rather than raw calendar/chat contents. Define retention/deletion and token encryption before enabling external accounts.

## Interim browser calendar boundary

LP-103A uses a separate versioned localStorage calendar key, bounded to 500 events and 500000 serialized characters. Immutable proposals carry the base snapshot and revision; apply recomputes validation. Web Locks serialize cooperating tabs, while raw storage tokens detect stale writes. Invalid or oversized saved data is preserved and surfaced as an error. UTC instants are displayed in the browser timezone; ambiguous/nonexistent local input is rejected. This is device persistence, not authenticated isolation or a substitute for the API. Any future migration from the device-only calendar into an account plan must be explicit and owner-scoped; existing wardrobe import already uses a separate preview-and-confirm flow.

## Provider-neutral interpretation boundary

LP-104A1's bounded asynchronous interpreter in `life_planner/intent.py` remains a pure boundary: the caller supplies authorized immutable context, and provider output can yield a validated move, clarification, unsupported result or sanitized failure. The interpreter does not persist proposals or mutate plans. The API handoff in `life_planner/intent_handoff.py` now creates a move preview only through the revision-checked storage operation, binding it to the exact authenticated owner and plan revision; stale snapshots fail without a write. Applying remains a separate, explicit confirmation step. The account chat UI is conditional on the trusted host-session callback, fresh per-message consent, and server configuration. See [AI integration](AI_INTEGRATION.md) for limits and the live-provider gates.
