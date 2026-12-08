# Next-cycle coordination review — 2026-12-08

## Current position

The latest integrated repository commit is `d4d0da5` (PR #88), with no open pull requests observed at cycle start. LP-106A through LP-106D provide device-only weekly routine expansion, editing, skipped-date exceptions, and saved-outfit snapshots. The routines UI coverage was primarily source/domain-level; there was no browser journey that exercised its visible preview, cancel, confirm, skip, and restore controls. Account-backed recurrence/history remains open. Live AI activation and production identity remain separately gated in LP-104B; this cycle does not enable a provider or change credentials/spending configuration.

The independent gap scan confirmed LP-106A–D were already integrated and recommended a browser-level routine acceptance test. The implementation owner reproduced a concrete defect during that journey: the calendar called `RU.validateSkippedDates`, but `recurrence-ui.js` did not export the domain validator. The minimal export fix is in the same task branch and is covered by the new real-browser flow.

## Selected deliverable: LP-106E — real-browser routine journey

Add an automatically discovered Chrome browser test for the existing device-only routine flow. Exercise device-only disclosure, preview/cancel without persistence, explicit confirmation, stable occurrence IDs after reload, skip/restore previews and confirmation, unchanged weekly rule, and unchanged one-off calendar data. Fix the observed public API wiring gap by exposing the existing recurrence-domain skipped-date validator through the recurrence UI API. Do not expand recurrence semantics or add account sync/live AI in this slice.

### File ownership and acceptance

- Browser implementation owner: `tests/browser/routines-flow.test.mjs` only.
- Production fix owner: `apps/web/recurrence-ui.js` only.
- Coordinator: this report, `docs/STATUS.md`, `docs/BACKLOG.md`, delivery/handoff reports, branch/PR integration.
- Independent reviewer: read-only implementation review and its own review report.

Acceptance requires the new browser test to run under the existing CI discovery command, verify all behaviors above using real browser UI actions, and confirm routine data and one-off event storage are isolated. The validator export must match the existing app caller and domain contract. Relevant JS tests, browser tests, syntax/whitespace checks, an independent final-head review, current-head PR CI, and merged-main CI must be recorded before calling the work integrated.

## Risks and limits

This is a device-only browser journey, not authenticated persistence, complete recurrence semantics, an accessibility certification, or evidence of live AI. The full Python suite may not be runnable in the local environment because its pinned service dependencies and PostgreSQL are not configured; remote required CI remains the integration gate. Production identity, model credentials, spend approval, and live-AI evaluation are outside this test slice.
