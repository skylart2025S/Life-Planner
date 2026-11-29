# Decision 0003 — opt-in live AI planning boundary

- Date: 2026-11-29
- Status: implementation authorized; live paid use remains disabled pending secure configuration and spending controls.
- Context: the user directed the team to “start building the live ai” after being told that intent interpretation sends the selected plan's event context and chat message to an external provider.

## Decision

Build the OpenAI Responses integration path using the existing provider-neutral intent service and adapter. Do not make live requests during implementation or tests. The provider must be disabled by default, constructed only from server-side secrets and an explicitly configured model, and called only after the authenticated request includes explicit per-request consent to send its plan context and chat text externally. The browser must present a clear disclosure before it sends that consent flag.

The provider context is limited to the selected plan and includes event IDs, titles, kinds, start/end times, dependency links, fixed flags, timezone, current server time, and the user's chat message. The adapter does not send internal owner ID, plan ID, credentials, or revision. Provider output remains untrusted and can only produce a clarification, unsupported response, or revision-bound preview; it cannot apply a plan.

## Limits

This authorizes development and per-request consent wiring, not a paid call, model spend, deployment, or a claim of live quality. No key has been supplied. Before enabling paid traffic, add and review per-account quotas/cost controls, secure secret deployment, retention policy, a visible consent UI, live evaluation fixtures, and a held-out quality/cost run. Keep the provider disabled until those controls and an approved budget exist.

## Consequences

The current slice may add a dormant server integration and deterministic offline tests. It must not invoke OpenAI in CI or local tests. Calendar content and AI output are untrusted data. Any future change to transmitted fields requires renewed privacy review and an updated disclosure.
