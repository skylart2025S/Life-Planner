# AI interpretation integration — LP-104A1

The provider-neutral service in `life_planner/intent.py` interprets one request against an immutable, authorized plan snapshot. The OpenAI Responses adapter is wired to the authenticated API behind an explicit server flag and per-request data-sharing consent. It remains disabled by default; the browser chat is not connected. Controlled providers in tests validate the integration contract; they do not demonstrate language understanding, prompt-injection resistance of a model, or recommendation quality.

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

The API exposes `POST /v1/plans/{plan_id}/chat-intents`. Authentication derives the owner; the request requires a strict `share_plan_with_ai: true` field in addition to a bounded message and valid IANA timezone. The server reads only that owner's selected plan, builds a bounded context, and sends the context and chat message to the configured provider only when `AI_PROVIDER_ENABLED=true` and server-side OpenAI key/model settings are present. The provider is disabled by default, and missing configuration fails before private plan reads. A trusted startup setting `AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT` (default `0`) must also be positive. The API atomically admits at most that many attempts per authenticated account per UTC date before reading the plan; attempts remain counted after provider errors because external processing might already have incurred cost. A zero or exhausted limit returns 429 before plan read/provider invocation. This is request-volume protection, not a dollar budget. The consent field is an explicit API boundary. The browser now shows an unavailable state and explains future data sharing, but has no chat input, consent checkbox or send action. It does not call the API or send data to the provider.

A validated move can create only a revision-bound preview proposal. Clarification and unsupported outcomes do not write a proposal. No result applies a change; the existing separate confirmation/apply endpoint remains required. Provider errors and private values are redacted. Tests use a local fake provider; no live model call, credentials, spending, or deployment is authorized or claimed by this implementation.

## Required before enabling paid/live use

1. The unavailable-state/data-sharing disclosure is implemented in the browser. Still add a per-request consent action and connect the authenticated calendar/chat UI with refresh, loading, cancellation and stale-session recovery.
2. Configure credentials through secure server-side secret storage (never chat, browser storage or source control) and select a model supporting the adapter's structured schema. The user has authorized building the integration, not paid requests or deployment; secure a spending budget, deliberately configure the positive per-account daily request cap, and add distributed abuse/rate protection before enabling provider traffic.
3. Approve a spend budget and monitor measured provider costs; the request cap alone cannot bound dollars. Set a retention/deletion policy for daily usage rows and account lifecycle controls.
4. Run reviewed, held-out model evaluations for ambiguous events/dates, missing times, DST, malicious event titles, malformed outputs, unsupported requests, ownership, latency and cost. The synthetic offline corpus at `evals/intent_cases.jsonl` and scorer are development scaffolding only, not held-out model-quality evidence. Contract tests do not demonstrate model quality or prompt-injection resistance.
5. Add grounded outfit/meal context and recommendation validation in their own slices; this endpoint supports calendar moves only.

## Optional OpenAI adapter

`life_planner/openai_intent.py` supplies `OpenAIIntentProvider(api_key, model, max_output_tokens=512)`. Both the server-side key and model are explicit configuration; there is no default model, automatic activation or credential discovery. The provider protocol remains replaceable. The adapter uses the [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) with a strict [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) schema. The nested `intent` object is unwrapped before the provider-neutral validation runs.

It targets only the official HTTPS endpoint, requests `store: false`, enables no tools and follows no redirects. It makes one request with a 15-second cooperative/transport deadline; no retry. A fresh async client closes on success, failure or cancellation. The streamed response envelope is limited to 128 KiB and text to 16 KiB. Identity encoding is requested and compressed responses are rejected before decoding. Output tokens are bounded to an explicitly configured value between 64 and 2,048. These limits do not substitute for a per-account spending budget or verified provider retention policy.

Refusals, incomplete responses, unexpected tool output, malformed JSON, duplicate keys and multiple text results fail closed. Errors never return raw provider bodies or credentials. Offline transport tests verify these behaviors; no request has been sent to a live model. Model availability, schema acceptance for the selected model, quality, latency and cost require live evaluation.

A trusted server integration can construct the adapter from secure server environment values. The API factory uses these variable names:

```text
AI_PROVIDER_ENABLED=false  # default; set true only after activation gates
AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT=0  # zero denies every request; request count, not dollars
OPENAI_API_KEY=<server-side secret>
OPENAI_MODEL=<supported model ID>
```

Keep keys server-side. Do not paste them into chat, browser forms or repository files. A configured provider may incur usage charges; this user authorized integration development but has not approved paid traffic. Keep the flag false until per-request consent and authenticated UI connection, approved budget, and an intentionally configured positive request limit are ready. The endpoint still does not connect to the browser.
