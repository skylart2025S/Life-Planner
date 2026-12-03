# Device-only undo for the latest calendar change (LP-109A)

**Date:** 2026-12-03

## Acceptance

- After a confirmed create, edit, move, or delete, make undo available for that one most recent operation.
- Show a before/current preview and require an explicit confirmation; canceling performs no write.
- Restore the exact previous event, including its outfit snapshot and original position, without reverting unrelated events.
- Apply undo as a fresh revision and consume the undo record so repeated undo cannot replay it.
- Reject stale-tab changes and malformed or internally inconsistent journals without overwriting newer state.
- Read v1/v2 calendar records and migrate only with a confirmed write; keep calendar and undo journal atomic in device storage.
- Disclose that event data and undo history are stored only in this browser/device.

## Delivery and review

Added a single-operation undo journal to the local calendar record. Confirmed event changes save their previous snapshot atomically with the new calendar revision. Undo derives and validates the reversal from the latest journal entry and current state, rather than accepting client-supplied reversal details. It restores a deleted event in its original array position and restores the recorded outfit snapshot. The UI previews and confirms the reversal, exposes no write on cancellation, and reports when the operation is stale or unavailable. Since the journal is stored in browser local storage, direct edits to local storage are outside the authenticity guarantees; this is not cryptographic tamper evidence.

Independent review accepted the final implementation with no blocking findings after a finding in the deleted-plan preview wording was fixed and covered by a regression assertion. The reviewer checked latest-operation validation, exact outfit and ordering restoration, revision advancement, consumed history, legacy migration, stale-tab behavior, malformed/internally inconsistent journal rejection, quota-failure preservation, and confirmation-only writes. Forged proposal metadata could not change the reversal derived from the latest journal entry. Review was bound to these final source hashes:

| File | SHA-256 |
|---|---|
| `apps/web/calendar-domain.js` | `995bac0547b8e920db335ae43354b6cbd3b946b97327db7b67826f69efc3ecfb` |
| `apps/web/app.js` | `a11a38cf1fd01e868df5b355b248bdf8953173f5bfdb8826e8da3012aa89b8d7` |
| `apps/web/index.html` | `e1f1b7eeebe97ffc1852e7109371e9be898489a8460fbc33a64439c019094453` |
| `apps/web/calendar.css` | `b580e84d5d66e66ac0b3934e92b47e6426e2da7cadf8adbb6e146df1ceb01d8d` |
| `tests/web/calendar.test.js` | `312c964787943610370776ec43407a72c80a5878089d8086fb498d220493f895` |

Local validation: `node --test tests/web/*.test.js` passed **44/44**; `node --check apps/web/app.js` and `node --check apps/web/calendar-domain.js` passed; `git diff --check` passed. No interactive-browser end-to-end test was performed.

## Integration

- PR [#23](https://github.com/skylart2025S/Life-Planner/pull/23) merged normally on 2026-12-03 as `e5f654c9fa288e68453ef2f861201f0d139a0752`; the reviewed implementation head was `5e3972ecf209fd77be7dd6217ab2b81bab28be9a`.
- Both required PR test workflows passed on that head: [47019426782](https://github.com/skylart2025S/Life-Planner/actions/runs/47019426782) and [47019473360](https://github.com/skylart2025S/Life-Planner/actions/runs/47019473360). The merged-main Foundation checks [run 47019652877](https://github.com/skylart2025S/Life-Planner/actions/runs/47019652877) also passed, including PostgreSQL, browser, and demo checks.
- Integration remains limited to device-local one-operation undo. No live AI, paid usage, account-backed persistence, cross-device history, or deployment was added.

## Limits

This is a one-entry, device-local undo capability. It does not add account-backed audit history, cross-device recovery, or authenticated API writes. It makes no AI/provider request, incurs no paid usage, and does not deploy anything. Account-backed undo and history remain in LP-109.
