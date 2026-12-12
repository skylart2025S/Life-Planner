# LP-109A2 coordination review — account-plan history and undo UI

- Date: 2026-12-12 (UTC)
- Repository: `skylart2025S/Life-Planner`
- Starting main: `1bfcd38` (PR #103 merged; includes LP-109A1 backend)
- Working branch: `agent/LP-109A2-account-undo-ui`
- Open pull requests: the initial default-network query could not reach GitHub; a later approved read-only query succeeded and returned no open PRs. `origin/main` was verified at `1bfcd388b274c292027a11d1f6abb2115fa79059` before implementation publication.

## Gap and selected slice

The account API now exposes bounded owner-scoped history metadata and an inert server-derived undo preview, but the account-plan browser and API client still have no history or undo UI. The existing undo button in the calendar is explicitly device-local and must remain distinct. LP-109A2 closes the next account-owned user-journey gap without requiring a production identity host, provider credentials, spend, or deployment; the journey can be tested with injected fake API/session callbacks.

The account browser depends on a future host-provided session token callback. This slice must not imply that a real signed-in account experience is available in the current application.

## Acceptance

1. Add a strict history client for `GET /v1/plans/{plan_id}/history` with a client limit bounded to 1–20 and an optional positive revision cursor. Validate the actual response contract (`plan_id`, current `revision`, compact entries, nullable `next_before`).
2. Add undo-preview client support for `POST /v1/plans/{plan_id}/undo`, exact empty JSON object body, no query, and validate it as the existing proposal schema. Never accept a client-provided inverse.
3. For the selected account plan, render only validated history metadata as accessible text; show an undo-preview action only for the current eligible entry. Escape/untrusted strings are rendered with `textContent`.
4. Preview and cancel never apply a write. Confirmation is separate and uses the existing confirmed apply operation with an idempotency key. An uncertain result can only retry the identical proposal/key; block a second undo until resolved.
5. On stale 409, discard preview/key and reload current account plan/history for a fresh user decision. On success, consume the key and reload; if reloading fails, clearly say to reopen/verify and never repeat the mutation automatically.
6. Plan change, sign-out/session expiry, account replacement, or controller destruction clears account history, preview, and idempotency state. No device calendar or localStorage write occurs.
7. Add meaningful controller/API/browser-flow tests for history bounds, no-write preview/cancel, explicit apply, uncertain retry, stale conflict, private-state clearing, safe rendering, and no device-storage side effects.

## Ownership and review plan

- Implementation owner: `apps/web/api-client.js`, `apps/web/owned-plan-browser.js`, `apps/web/owned-plans-ui.js`, `apps/web/index.html`, `apps/web/owned-plans.css`, `tests/web/api-client.test.js`, `tests/web/owned-plan-browser.test.js`, and the new `tests/browser/owned-plan-undo-flow.test.mjs`; CI workflow only if required for the focused browser journey.
- Coordinator: delivery/status/backlog documentation, test integration, and GitHub/CI evidence; implementation files remain exclusively owned by the worker.
- Independent reviewer: read-only review of the exact final implementation/test hashes, with ownership of `docs/reports/2026-12-12-LP-109A2-review.md` only after implementation is ready.

## Constraints

LP-109A1 is merged and supplies the server endpoints. No production identity host is configured. No provider call, key use, spend, purchase, or deployment is in scope. GitHub was reachable for the read-only open-PR/main-head check after network escalation. Source commit `f143ba7` was pushed and PR [#104](https://github.com/skylart2025S/Life-Planner/pull/104) was open at the time of this initial review.

## Final integration follow-up

Updated 2026-12-12 after observing the final PR head and merged-main workflow. PR #104's final head was `decf58beaa02a786860f225f9e3fcf164a4a20a1`; both required Foundation checks passed (runs [48923907507](https://github.com/skylart2025S/Life-Planner/actions/runs/48923907507) and [48923911927](https://github.com/skylart2025S/Life-Planner/actions/runs/48923911927)). PR #104 merged normally as `8f929cc0536055c1986fbbf3bed331f0e116a21d`. The merged-main Foundation workflow initially failed because Chrome did not expose its debugging endpoint on the first browser test; inspection found no failing app assertion, and attempt 2 passed the entire job, including all 15 serialized browser journeys: [run 48924166867](https://github.com/skylart2025S/Life-Planner/actions/runs/48924166867). The exact evidence is in the [post-merge verification report](2026-12-12-LP-109A2-merge-verification.md). This closes LP-109A2; identity hosting, live AI, and launch readiness remain separate gaps.
