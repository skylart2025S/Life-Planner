# Implementation backlog

Order reflects dependencies; estimates and provider choices remain open.

| ID | Task | Acceptance criteria | Depends on |
| --- | --- | --- | --- |
| LP-100 | Foundation — integrated | Specs, agent briefs, local demo/tests, CI scaffold; published main with passing checks | Complete |
| LP-101 | Persistent plans — integrated in PR #1 | PostgreSQL migrations; atomic revision check, durable proposal/apply retry, audit/outbox transaction; 46 local tests passed with real PostgreSQL; independent review accepted and remote CI passed | Complete; main `46d840d` |
| LP-102 | Authenticated API — integrated in PR #2 | Authentication-derived owner; typed endpoints; cross-user access and conflict tests; bounded requests | LP-101 |
| LP-103 | Calendar web UI — month/day sample integrated in PR #3 | Week view, chat panel, before/after preview, explicit confirmation, loading/error states; accessibility checks | Sample prototype now; authenticated connection depends on LP-102 and sign-in |
| LP-103A | Personal calendar on this device — integrated in PR #5 | Empty initial calendar, real dates/month navigation, user event create/edit/remove, preview/confirm, conflicts/fixed-event safeguards, refresh saving and visible storage errors; device-only gate | Independent of identity configuration; does not close LP-103B |
| LP-103B1 | Owned plan discovery — integrated in PR #6 | Authenticated bounded metadata listing, owner isolation, cursor traversal and reopened-session discovery tests; no live login/UI claim | LP-102 |
| LP-103B | Connected calendar journey | API-backed creation/read/preview/confirmation, loading/errors, refresh-safe state and session recovery | LP-102 for implementation; identity configuration for live acceptance |
| LP-104A1 | Provider-neutral AI intent boundary and optional OpenAI adapter — integrated in PR #6 | Scoped immutable context, strict move/clarification/unsupported results, deadlines/cancellation and invalid-output tests; no live inference claim | LP-102; provider configuration not needed for contract tests |
| LP-104A2 | Atomic intent-to-proposal revision binding — integrated in PR #7 | A validated AI result creates a proposal only against its exact owned plan revision; stale/concurrent results fail without writes; provider calls outside locks | LP-104A1, LP-101 |
| LP-104A | Authenticated chat-intent endpoint — integrated in PR #11 | Authenticated owner-scoped plan context; request-level data-sharing consent; disabled-by-default OpenAI config; typed move preview or clarification/unsupported/error result; revision-safe and never applies a proposal; offline fake-provider tests. No live calls. | LP-102, LP-104A1, LP-104A2 |
| LP-104B1 | Server-side AI request cap — integrated in PR #13 | Atomic owner-scoped daily UTC request quota, default deny, enforced before plan reads/provider calls, tested configuration and migration; does not claim a dollar budget | LP-104A |
| LP-104B2 | AI availability disclosure — integrated in PR #15 | Browser clearly says AI is unavailable, no data is sent, and describes future plan/message sharing and preview-confirmation boundary; no fake send or consent control | LP-104A |
| LP-104A3 | Offline intent evaluation scaffold — integrated in PR #17 | Synthetic provider-neutral corpus covers ambiguity, DST, fixed/dependent/conflicting moves, unknown events, injection titles, and unsupported outfit/meal requests; strict offline scorer validates full coverage, per-outcome counts, exact move targets, and zero critical failures. No model calls and no live quality claim. PR #17 checks passed on `0bc1b78`; merged as `ac3af5c`; merged-main checks passed in run [46976915378](https://github.com/skylart2025S/Life-Planner/actions/runs/46976915378). | LP-104A1 |
| LP-104B | Live AI activation and product connection | Account sign-in and API-backed plan selection; visible request consent; server-side secret configuration; positive per-account request quota, distributed abuse controls and approved spend budget; real provider acceptance run, held-out quality/cost evaluation, connected clarification/preview UI | LP-104A; LP-104B1; identity setup, credentials and spending approval |
| LP-105 | Calendar integration | Start with read-only import; owner-scoped OAuth; encrypted credentials; reconciliation and revoked-token tests | LP-102; provider decision |
| LP-106 | Recurring routines | Local-time recurrence and exceptions; DST and skipped-occurrence tests | LP-101 |
| LP-107A | Manual wardrobe and outfit builder — integrated in PR #4 | User-owned garment entry/edit/removal, availability, valid explicit outfit selection, bounded device saving with visible errors and refresh; no AI/cloud claims | Independent of live sign-in/model; first slice only |
| LP-107B | Account-backed wardrobe, preferences and event outfits | Owner-scoped durable records, isolation/revision tests, explicit migration from device data, outfit stays linked when event moves | LP-102 for implementation; live account activation only for end-to-end acceptance |
| LP-107C | Grounded meal/outfit recommendations | Known wardrobe/food context, preference enforcement, missing-context questions, provenance and live provider evaluation | LP-104B, LP-107B |
| LP-108 | Confirmed external sync | Outbox worker, idempotent writes, retry limits, user-visible failure, duplicate/out-of-order event tests | LP-105 |
| LP-109 | Undo and history | Undo as fresh validated proposal; audit UI; conflicts with later edits handled | LP-101, LP-103 |
| LP-110 | Launch readiness | Load/cost budgets measured; backup restore, deletion, observability, privacy review, accessibility, deployment runbook | Prior release requirements |

User feedback on 2026-11-19 prioritizes a visible, usable calendar alongside API work. LP-103 begins with a clearly labeled sample-only browser prototype; it does not claim live AI, durable saving, or authenticated integration. The connected product and LP-104 must use the same API and deterministic planning contracts.

See [delivery plan](DELIVERY_PLAN.md) for full user-journey completion gates and proposed load/AI/recovery benchmarks. Local storage, test adapters and fixtures never close live account/AI/release gates.
