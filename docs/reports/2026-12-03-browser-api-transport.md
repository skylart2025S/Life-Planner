# LP-103B0 — browser API transport foundation

**Date:** 2026-12-03

**Status:** Merged after independent review; implementation and merged-main CI passed.

## Acceptance

- Provide a reusable browser client for the existing authenticated plan, proposal, apply, and chat-intent routes.
- Invoke a caller-owned callback on each request to obtain the current bearer token; do not persist or log credentials.
- Restrict request destinations to same-origin paths, omit cookies, reject redirects, and bypass caches.
- Require literal per-request AI sharing consent before obtaining a token or sending the chat request; require literal confirmation before apply.
- Bound request and streamed response bodies, validate successful response shapes, and map API errors to fixed safe messages.
- Exercise the transport with offline tests only. Do not introduce an identity provider, CORS configuration, UI wiring, or live provider call.

## Delivered

- `apps/web/api-client.js` implements the token-injected transport for owned plan pagination/read/create, deterministic move preview, confirmed apply with idempotency key, and AI chat-intent calls.
- `tests/web/api-client.test.js` covers route/field contracts, ephemeral per-request tokens, consent/confirmation, same-origin enforcement, request/response bounds, schemas, safe error mapping, cancellation and malformed responses.
- `docs/BACKLOG.md` records LP-103B0 as a technical prerequisite distinct from the connected plan UI and live AI acceptance gate.

## Review and verification

- Independent read-only review accepted the final implementation after identifying a URL-normalization bypass: WHATWG URL handling can treat a backslash path as an external host. The coordinator fixed it by rejecting backslashes/control characters and comparing the parsed origin; regression cases cover single/double backslashes, tabs and newlines.
- The same review identified an unbounded request-body path and a non-stream response fallback that buffered text before checking size. Both were changed to fail before fetch or fail closed, with regression tests.
- Final reviewed source SHA-256: `apps/web/api-client.js` `a44a9399389bd630755cf62c090c8653b4457fcde332b1175dc82ce005fdf250`; `tests/web/api-client.test.js` `cb10f902480a4821aabf5d96e4ce010f6c649a70e96b370c327c7a4ca06f3a4b`.
- `node --check apps/web/api-client.js` passed; the focused API-client tests passed 8/8; complete browser-domain suite passed 32/32; `git diff --check` passed.
- The complete browser suite needed subprocess permission for two existing timezone/DST tests. With that permission it passed; the initial sandboxed run failed those two tests with `EPERM` while spawning Node. This was an environment restriction, not a test assertion failure.
- No live API, identity provider, OpenAI call, credentials, paid usage, or deployment was used.

## Limits and next dependency

This is an unused transport module: the visible calendar and wardrobe remain device-only. No authentication provider issues tokens yet, no browser session supplies the callback, and no same-origin reverse proxy is configured in development. The next connected journey still needs an identity/session decision, API-backed plan-selection and calendar UI, refresh/error recovery, and visible consent/preview/confirmation. A local fake fetch verifies the client contract only; it does not prove account connectivity, model behavior, quality, cost, or scalability.

## Integration

- PR [#19](https://github.com/skylart2025S/Life-Planner/pull/19) merged normally on 2026-12-03. Reviewed implementation head: `b15c4720960912369562540942a8c35c120d6f7f`; merge commit: `19d494d54a76b509b7cd1f4a4366f6ad6bec2cab`.
- Both required PR checks passed before merge (runs `47002422979` and `47002380775`). Merged-main run [`47002575629`](https://github.com/skylart2025S/Life-Planner/actions/runs/47002575629) completed successfully with all jobs green.
- Integration is limited to the reusable transport module and offline tests. The product UI remains device-only; no session issuer, browser wiring, live provider call, paid usage, or deployment was added.
