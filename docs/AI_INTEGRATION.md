# AI integration: interpretation and candidate ranking — LP-104A1, LP-104B3, LP-107C2, and LP-107C8

The provider-neutral service in `life_planner/intent.py` interprets one request against an immutable, authorized plan snapshot. The OpenAI Responses adapter is wired to the authenticated API behind an explicit server flag and per-request data-sharing consent. The account-plan chat UI is also wired to this endpoint when a trusted host injects a short-lived session-token callback; that host is not included or configured here. Provider flags default off and the request quota defaults to zero, so live requests require explicit runtime configuration. LP-107C2 adds a separate account-wardrobe recommendation UI and Responses adapter behind its own flag and the same default-deny request quota. Controlled providers and browser fakes validate integration contracts; they do not demonstrate live language understanding, prompt-injection resistance, or recommendation quality.

## Caller and provider contract

A trusted caller constructs `IntentContext(owner_id, plan_id, revision, timezone, now, items)` after authenticating and reading the complete authorized plan. Context validates ownership, IDs, revision, timezone, intervals and dependency structure. `interpret(provider, message, context)` calls the asynchronous `IntentProvider.complete(request)` once. No database connection or mutation capability is passed to the provider.

`ProviderRequest` contains the versioned `intent-v1` instructions, user message and serialized calendar context. Context includes event IDs, titles, kinds, intervals, fixed flags and dependencies, plus timezone and current time. Internal owner ID, plan ID and revision are omitted from model context and bound to the returned `IntentResult` by trusted code. Event titles and user messages may themselves contain private information; they are sent only on an authenticated request whose body explicitly includes `share_plan_with_ai: true` while the provider has been enabled by trusted server configuration.

The adapter returns exactly one JSON object:

```json
{"type":"move","item_id":"gym","new_start":"2026-11-28T18:00:00-05:00"}
```

Or `{"type":"clarification","question":"What time should I move it to?"}` or `{"type":"unsupported","reason":"This request is not supported yet."}`. Unknown fields, duplicate JSON keys, unknown IDs, invalid dates and malformed output fail closed. The service uses a disposable deterministic planner to reject conflicting, fixed or dependent-item moves. A valid move is a typed intent, not a persisted proposal or permission to apply it. Questions and reasons remain untrusted text: render as text, never HTML or instructions.

## Bounds and failures

Initial engineering limits: 4,000 message characters, 500 items, 64 KiB serialized request, 16 KiB provider output, 500-character clarification/reason and at most 15 seconds per call. Oversized or invalid caller input fails before the provider runs. Provider errors are sanitized; failure codes distinguish timeout, provider error, invalid output and invalid move. Caller cancellation propagates, and there are no automatic retries or fallback answers disguised as AI.

The async deadline is cooperative. A real adapter must use cancellable I/O, set transport deadlines and cap response bytes while reading. This layer cannot forcibly stop an adapter that blocks the event loop or suppresses cancellation. The API now adds an atomic per-account daily request cap; it is not a token or dollar spending budget, and it does not replace distributed abuse controls or measured cost limits.

## Grounded outfit-candidate boundary (LP-107C0)

`life_planner/outfit_recommendation.py` is offline-only groundwork for a later outfit-ranking provider. It consumes a wardrobe snapshot that a trusted caller has already loaded for the authenticated owner, then constructs at most 100 candidates from complete saved outfits whose referenced garments are present, available, category-correct, and allowed for the selected occasion. The result contains only wardrobe IDs and an immutable copied display snapshot; it cannot read storage or invoke a provider. An empty eligible set returns a clarification instead of inventing clothes. A future rank response can select one to three unique IDs only from the exact candidate set and wardrobe revision. The validator rejects added fields, stale revisions, duplicate or unknown IDs. Any later write must independently reread and validate the current account wardrobe and plan revision before applying a snapshot.

This does not call a model, rank candidates, persist preferences, attach outfits to calendar events, or demonstrate recommendation quality. It is a trust boundary for future provider work, not live AI. As OpenAI's official [Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) explains, schema adherence covers output shape, while application-specific business rules still need validation; this module contains only that offline business-validation groundwork.

## Authenticated chat-intent endpoint (LP-104A)

The API exposes `POST /v1/plans/{plan_id}/chat-intents`. Authentication derives the owner; the request requires a strict `share_plan_with_ai: true` field in addition to a bounded message and valid IANA timezone. The server reads only that owner's selected plan, builds a bounded context, and sends the context and chat message to the configured provider only when `AI_PROVIDER_ENABLED=true` and server-side OpenAI key/model settings are present. The provider is disabled by default, and missing configuration fails before private plan reads. Trusted startup settings `AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT` (default `0`) and `AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT` (default `0`) must both be positive; `AI_SHORT_WINDOW_SECONDS` defaults to `60`. A single atomic PostgreSQL upsert admits both limits per authenticated account before reading the plan, coordinating concurrent app processes. Attempts remain counted after provider errors because external processing might already have incurred cost. A zero or exhausted limit returns 429 before plan read/provider invocation. These are request-volume controls, not a dollar budget. The browser UI in `apps/web/index.html` and `apps/web/ai-chat.js` conditionally exposes account-plan selection and chat when the host injects `LifePlannerSessionProvider.getAccessToken`. It requires an unchecked-by-default, exact per-message sharing choice, supports one bounded clarification reply with fresh consent, and renders a typed inert proposal. It does not authenticate users by itself. A proposal requires a separate explicit confirmation before apply; the UI never sends an apply request without that confirmation.

A validated move can create only a revision-bound preview proposal. Clarification and unsupported outcomes do not write a proposal. No result applies a change; the existing separate confirmation/apply endpoint remains required. Provider errors and private values are redacted. Tests use a local fake provider; no live model call, credentials, spending, or deployment is authorized or claimed by this implementation.

## Required before enabling paid/live use

1. The account-plan chat and account-wardrobe recommendation journeys have conditional browser UI, per-request consent, and inert preview/suggestion handling. Both require a trusted host-injected short-lived session-token callback; this repository does not include a sign-in provider, so a normal local browser cannot sign in or access real user accounts. Host-driven fake sessions in tests do not establish production identity or a real-account acceptance run. See the [LP-104B3 browser-chat delivery report](reports/2026-12-04-LP-104B3-delivery.md) and [LP-104B6 clarification-continuation report](reports/2026-12-04-LP-104B6-delivery.md).
2. Configure credentials through secure server-side secret storage (never chat, browser storage or source control) and select a model supporting the adapter's structured schema. The user authorized integration development, not paid requests or deployment; secure a spending budget before enabling either provider path. The server key and model alone do not authorize a live call.
3. Deliberately set positive daily and short-window request caps only after a budget is approved. The database-backed per-account caps are shared across app processes, but they are not dollar limits and do not provide provider-side spend enforcement. LP-104B13 supplies a manual bounded cleanup command for old usage rows, but an approved retention period/policy, any scheduled operation, measured cost monitoring, and account lifecycle/deletion controls remain separate gates.
4. Run reviewed, held-out model evaluations for outfit relevance/grounding, ambiguous occasions, malicious wardrobe strings, refusals, malformed outputs, ownership, latency and cost. For calendar intent also evaluate ambiguous dates/times, DST, malicious event titles and unsupported requests. The synthetic offline corpus at `evals/intent_cases.jsonl` and mocked transport tests are development evidence only, not held-out model-quality evidence. These tests do not demonstrate model quality or prompt-injection resistance.
5. Complete identity/session-host integration and the above operational/legal review before allowing authenticated paid traffic. No live provider call, credential, spend approval, or deployment is present in this slice.

## Read-only activation preflight

Run `python3 scripts/ai_activation_preflight.py` from the repository root to see
which startup or route-configuration gate would reject the account-chat,
account-outfit, and account-meal-ranking routes first (route checks are reported after startup and
authentication). It prints only booleans, enabled/disabled/invalid states, and
blocker codes; it never prints values, validates the database or
JWKS contents, changes configuration, starts the API, or contacts OpenAI. A
positive per-account request count is shown as `positive`, not as a dollar
budget. Even if runtime gates appear configured, the tool deliberately reports
`activation_ready: false`: a real identity/session host, trusted secret
delivery, approved spend and usage limits, abuse/retention controls, and
held-out live evaluation require separate operator evidence. This preflight is
diagnostic only and does not authorize or enable live traffic.

## Operator-controlled request-usage cleanup (LP-104B13)

`python3 scripts/ai_usage_retention.py --before YYYY-MM-DD --max-rows N` previews one bounded batch by default. `--before` is required and means usage dates strictly older than that UTC calendar date; the database rejects a cutoff newer than UTC yesterday. `--max-rows` is required and limited to 1–1,000. The output contains only the requested cutoff, bound, aggregate count and mode. Add the separate `--execute` flag only after reviewing a dry run; it deletes at most one ordered batch in one transaction, skips rows locked by other operations, and never loops or schedules itself.

Cleanup also preserves any row whose short-window start is within the prior 24 hours or in the future, regardless of its usage date. This is an operator capability, not a selected retention period or policy. No automatic cleanup is configured, and the command does not delete account data or immutable plan history. It makes no provider call, changes no feature flag or quota, and does not enable live AI. PostgreSQL-backed boundary, lock-skip, rollback and current-quota tests run in CI; they were skipped locally when `PLAN_TEST_DATABASE_URL` was unset.

## Optional OpenAI adapter

`life_planner/openai_intent.py` supplies `OpenAIIntentProvider(api_key, model, max_output_tokens=512)`. Both the server-side key and model are explicit configuration; there is no default model, automatic activation or credential discovery. The provider protocol remains replaceable. The adapter uses the [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) with a strict [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) schema. The nested `intent` object is unwrapped before the provider-neutral validation runs.

It targets only the official HTTPS endpoint, requests `store: false`, enables no tools and follows no redirects. It makes one request with a 15-second cooperative/transport deadline; no retry. A fresh async client closes on success, failure or cancellation. The streamed response envelope is limited to 128 KiB and text to 16 KiB. Identity encoding is requested and compressed responses are rejected before decoding. Output tokens are bounded to an explicitly configured value between 64 and 2,048. These limits do not substitute for a per-account spending budget or verified provider retention policy.

Refusals, incomplete responses, unexpected tool output, malformed JSON, duplicate keys and multiple text results fail closed. Errors never return raw provider bodies or credentials. Offline transport tests verify these behaviors; no request has been sent to a live model. Model availability, schema acceptance for the selected model, quality, latency and cost require live evaluation.

A trusted server integration can construct the adapter from secure server environment values. The API factory uses these variable names:

```text
AI_PROVIDER_ENABLED=false  # default; set true only after activation gates
AI_OUTFIT_RANKING_ENABLED=false  # separate outfit-ranker gate; default off
AI_MEAL_RANKING_ENABLED=false  # separate meal-ranker gate; default off
AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT=0  # zero denies every request; request count, not dollars
AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT=0  # zero denies every request; per-account burst count
AI_SHORT_WINDOW_SECONDS=60  # duration bounded to 1..3600 seconds in API configuration
OPENAI_API_KEY=<server-side secret>
OPENAI_MODEL=<supported model ID>
```

Keep keys server-side. Do not paste them into chat, browser forms or repository files. A configured provider may incur usage charges; integration development does not authorize paid traffic or deployment. Keep the flags false until a trusted identity/session host, approved budget, deliberate positive request limit and operational safeguards are ready. The account-plan chat, LP-107C2 wardrobe recommendation, and LP-107C8 meal-ranking UIs use a host-injected session callback when available; none includes its own sign-in implementation.

## Model-backed account-wardrobe outfit ranking (LP-107C2)

`POST /v1/wardrobe/outfit-recommendations` is a distinct authenticated endpoint
for account-owned wardrobe data. It requires `share_wardrobe_with_ai: true` on
each request and a trusted server setting `AI_OUTFIT_RANKING_ENABLED=true`.
That setting defaults to false and is independent from calendar intent's
`AI_PROVIDER_ENABLED`. Either enabled provider path requires the same
server-side `OPENAI_API_KEY` and explicit `OPENAI_MODEL`; both share daily and
short-window request caps (both default zero), not a dollar cap. PostgreSQL
enforces the two caps atomically so concurrent app workers do not each receive
an independent allowance.

After authentication, explicit consent, feature-gate validation and atomic
quota admission, the server reads only that owner's wardrobe and preferences.
The pre-provider candidate builder admits at most 100 complete saved outfits
with available, category-correct garments eligible for the selected occasion.
Only the occasion, candidate IDs/names/garment slots/categories/names/colors,
and explicitly saved preferred colors are sent to the provider. It receives no
owner, plan, calendar, revision, meal-preference, free-form style-preference, or
secret values. Those strings remain untrusted data, not instructions. A missing
eligible outfit returns a typed clarification without a provider call.

The model can return one to three candidate IDs only. The server checks strict
shape, uniqueness and membership in the exact in-memory candidate set and wraps
the validated result with trusted wardrobe and preference revisions. Unknown,
duplicate, malformed, refused or failed output returns a sanitized error. The
route has no plan-write path: returned recommendations are inert, and adding
one to a calendar event still requires the separate existing preview and
confirmation flow. The result explicitly says what data grounded it and that
nothing was added to a plan.

This implementation is separate from the device-only rule-based wardrobe
suggestion panel. The account section of `apps/web/wardrobe.html` has a clear
per-request consent action and treats results as inert suggestions; it verifies
snapshot revisions and checks that each result still matches an available,
occasion-eligible, category-correct saved outfit. Clarifications carry the same
revision checks. The integration does not prove model quality or prompt-injection
resistance, and tests make no live provider request. Before paid use, the trusted
identity/session host, server secret, approved spend budget, positive request
limit, distributed abuse controls, retention/deletion policy, and held-out
quality/cost/latency/adversarial evaluations are still required. See
[`decision 0004`](decisions/0004-outfit-ranking-data-consent.md).

## Model-backed account meal-candidate ranking (LP-107C8)

`POST /v1/recipes/meal-recommendations` is distinct from the deterministic
`POST /v1/recipes/meal-candidates` route. It requires
`share_meal_context_with_ai: true` for that request and trusted server setting
`AI_MEAL_RANKING_ENABLED=true`, which defaults to false. It shares the existing
server-side OpenAI configuration and atomic per-account request-count quotas;
those counts are not a dollar limit. Before reading account context, the route
checks authentication, explicit consent, its independent feature flag, and
quota admission.

The API rebuilds candidates through the deterministic owner-scoped pantry,
preference, and saved-recipe snapshot contract. Allergy notes or any
deterministic clarification return an empty candidate list without a provider
call. Only the exact candidate IDs, names, ingredient names, cuisine, and
unverified user-entered tags are sent to OpenAI. The model can return only a
complete permutation of the exact eligible IDs; the server validates the set
and reorders the original validated candidate objects. Missing, duplicate, or
unknown IDs, refusals, malformed output, provider errors, and stale snapshots
fail closed. No plan mutation or persistence occurs.

The account pantry UI requires an unchecked per-request sharing control. It
discloses those exact candidate fields and states that pantry contents, saved
preferences, plans, and a free-form request are not sent. The output is an
inert ranking with no model-authored explanation. User-entered recipe notes
and tags are unverified; deterministic filtering and allergy clarification do
not certify ingredient completeness, cross-contamination status, or medical
safety. Tests use fakes only. No live request or paid use is evidenced, and
production sign-in, approved spend, deliberate request caps, abuse and
retention/deletion safeguards, and held-out quality/latency/cost evaluation
remain required. See [decision 0005](decisions/0005-meal-ranking-data-consent.md).
