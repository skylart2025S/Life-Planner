# LP-104A — authenticated AI chat-intent endpoint

- Date: 2026-11-29
- Branch: `agent/LP-104A-live-ai-endpoint`
- State: integrated in PR #11 after independent review and passing checks.
- Base: `a5ab0635dfac3a4e2adb5f1453202f24a2867a39`
- User direction: build the AI integration first; do not make paid requests or deploy.

## Scope and acceptance

Add a real authenticated API boundary connecting chat text and one owned plan snapshot to the existing OpenAI Responses adapter, with strict per-request data-sharing consent and a trusted server-side enable flag. Acceptance required that the provider stay disabled by default, configuration/secrets never come from the request or appear in repr/errors, authentication and consent precede plan reads, provider input stays bounded and excludes internal owner/plan/revision identifiers, move results use the atomic expected-revision proposal handoff, clarification/unsupported results do not write, and the route never applies a change. All verification uses offline fakes/transports.

## Delivered behavior

- `POST /v1/plans/{plan_id}/chat-intents` authenticates the owner, validates the strict request (including `share_plan_with_ai: true`), fails closed without configured AI before reading private plan data, reads only the selected owner's plan, and passes a bounded immutable context to the provider.
- Server configuration uses `AI_PROVIDER_ENABLED` (default false), `OPENAI_API_KEY`, and `OPENAI_MODEL`; configuration validation requires a key and model only when explicitly enabled. Injected providers cannot override the disabled flag. Secrets are excluded from settings/provider representations.
- Move intents persist only as revision-bound preview proposals; stale plans conflict safely. Clarification and unsupported results are returned as text. The endpoint does not call apply. Provider, parser and storage failures return sanitized errors.
- Documentation records the data fields sent, non-goals, configuration, and remaining activation gates. The `.env.example` keeps AI disabled and contains no placeholder key.

## Verification and independent review

- Local focused offline suite: **65 tests passed** across request/response bounds, endpoint authentication/consent/ownership/preview behavior, provider configuration, intent validation/handoff, and OpenAI adapter transport behavior.
- Python compile checks passed for the changed API/config/model modules and the adapter.
- `git diff --check` passed.
- No live OpenAI request, real API key, paid usage, or deployment was used.
- Independent reviewer `/root/live_ai_review` accepted the exact tracked diff SHA-256 `0ce1fcb78aeeb21fdbfc5f09700079afeb6f2adf9cf7226580ee4343cce6511e` and decision document SHA-256 `588e5b00b43861540ba3570b50cbfa0c9afc6f9c97d1f034aaeab0a9f6b99960`, with no blocking findings. Review confirmed fail-closed configuration, authenticated owner scope, request consent, revision binding, preview-only behavior, sanitized failures, and no external test calls.
- Commit `576dbec0a82548692d8aa70cd70740dffc5c4238` was pushed in [PR #11](https://github.com/skylart2025S/Life-Planner/pull/11). Both Foundation checks passed on that exact PR head. The PR merged as `080b0b5ecdd0a19232071f5ff23f9a3731c5662a`; [merged-main checks](https://github.com/skylart2025S/Life-Planner/actions/runs/46307778505) passed.
- This sandbox's AnyIO worker-thread pool hangs even for a trivial function, and Starlette's TestClient startup also hangs. The new local route tests use HTTPX ASGITransport with a test-only inline `run_sync` shim while retaining the API middleware and route. CI must still exercise the normal thread-pool setup; no CI result is claimed here.

## Not complete / next handoff

This is a server integration path, **not live AI available in the browser**. The browser chat, visible disclosure/consent, loading/error/recovery states, and preview/confirmation flow are not connected. No key or model is configured, no provider call has happened, and the user has not approved paid traffic. Before enabling paid traffic, add secure secret storage, per-account quotas/rate limits, approved spend and retention controls, and reviewed held-out model-quality/cost evaluations. Grounded outfit/meal suggestions, calendar account connection, and production readiness remain separate backlog items.

The endpoint is integrated, but the browser disclosure/chat experience and live activation gates remain open. Do not enable paid provider traffic until the required consent UI, credentials through secure server-side storage, per-account quotas, approved spend budget, retention review, and held-out evaluation are ready.
