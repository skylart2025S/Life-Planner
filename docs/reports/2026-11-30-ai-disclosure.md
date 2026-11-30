# AI availability disclosure — LP-104B2

Date: 2026-11-30

## Acceptance

- Clearly show that live AI is unavailable in the device-only calendar.
- State that no plans or messages from this screen are sent to an AI provider.
- Explain the future information-sharing boundary and preview-before-confirmation behavior.
- Do not present a fake chat input, consent control, provider response, or send action.

## Delivered

The planning assistant panel now has a concise “Not connected” state and expandable plain-language disclosure. The calendar remains device-only. Future AI use is described as requiring account sign-in, a selected account-backed plan, a clear send choice, and a preview that does not apply until confirmation.

## Validation and limits

The existing web-domain suite passed (24 tests), `git diff --check` passed, and the local browser accessibility tree confirmed the visible unavailable state with no chat input or send action. Browser inspection verified that the expanded disclosure lists the shared event fields and time context, and the summary control measures 44px high. Independent review findings were resolved, including final wording for related-event links and the full current timestamp. The repository Python suite was attempted (97 tests discovered, 29 skipped) but 41 tests errored because this environment lacks API dependencies such as `psycopg` and `httpx`; this UI change does not touch Python code. Both PR checks passed on implementation commit `5c207fcf00cd456f31061dc284d2d425120cdb6b`: [run 46448101166](https://github.com/skylart2025S/Life-Planner/actions/runs/46448101166) and [run 46448164702](https://github.com/skylart2025S/Life-Planner/actions/runs/46448164702). After the evidence-only update was added, both PR checks passed again on current head `bed2e27cfdbc45412188f7ff0e10e0e64a0e177f`: [run 46448568034](https://github.com/skylart2025S/Life-Planner/actions/runs/46448568034) and [run 46448582937](https://github.com/skylart2025S/Life-Planner/actions/runs/46448582937). PR #15 merged as `5081cafbd5e381abb0b5e74134ce65ad73690b8a`; merged-main integration [run 46448821321](https://github.com/skylart2025S/Life-Planner/actions/runs/46448821321) passed. No API call, provider credential, live AI request, paid usage, or deployment is involved. The actual authenticated saved-plan and chat journey remains blocked on sign-in/session configuration and API-backed browser connection. See [PR #15](https://github.com/skylart2025S/Life-Planner/pull/15).
