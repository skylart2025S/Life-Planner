# LP-107C6 coordination review — account pantry editor

Date: 2026-12-09

## State and gaps

- Main is at `c50497b19bd74949448cffc6736d46260c4beb2b`, including PR #93's offline meal-grounding contract. Its merged-main Foundation workflow passed (run `48384821023`).
- The GitHub open-PR list was empty at selection time. Local branches were clean before this task; no overlapping pantry UI work was found.
- The owner-scoped pantry API and deterministic meal boundary now exist, but no browser editor or production trusted recipe source exists. Users cannot maintain account pantry data through the UI, so the grounded meal boundary has no product call site.
- Live AI remains disabled and unverified. This slice does not send pantry or allergy details to a model and does not claim meal recommendations or allergy safety.

## Selected deliverable and acceptance

LP-107C6 adds an authenticated account pantry editor over the existing `/v1/pantry` GET/PUT contract. It supports up to 50 explicit `{id,name}` entries, explicit load, add/edit/remove drafts, preview, separate revision-checked confirmation, cancel without a write, and reload after a stale-write conflict. Account values and drafts clear on sign-out/account switch/auth failure. The page does not access device `localStorage`, the device calendar, or an AI/provider. Its copy identifies inventory as user-entered, possibly incomplete, unverified, and not allergy-safety evidence.

Acceptance requires API-client/controller tests plus a real-Chrome browser journey for explicit load, cancel, confirmation, conflict/reload, disconnect cleanup, and unchanged device storage; project Foundation CI; independent review of the final code; and dated status/backlog/delivery evidence. The feature adds account inventory only; a trusted recipe catalog, governed dietary metadata, user-facing recipe recommendations, live AI, production identity, spending approval, deployment, and allergy certification remain outside scope.

## File ownership

| Owner | Files |
| --- | --- |
| API-client specialist | `apps/web/api-client.js`, `tests/web/api-client.test.js` |
| Pantry UI specialist | `apps/web/pantry.html`, `apps/web/pantry.css`, `apps/web/pantry-account.js`, `tests/web/pantry-account.test.js` |
| Coordinator | `apps/web/index.html`, `tests/browser/pantry-account-flow.test.mjs`, `docs/BACKLOG.md`, `docs/STATUS.md`, dated delivery/coordination reports, integration and GitHub workflow |
| Independent reviewer | Read-only implementation review and their own dated review report |

## Implementation and review follow-up

The first independent review of implementation `812c8c8d73f1a23e3232e751b00624b5aece82ec` found two P2 items: browser-side pantry name-equivalence used different Unicode normalization than the Python API, and generic save errors were rendered outside the still-open confirmation modal. The coordinator removed local name-equivalence checks while retaining strict IDs and field validation; the server remains the uniqueness authority. The controller now renders sanitized save feedback as an alert inside the modal and hides the page-level alert while the preview is open. Added regression coverage for `Straße`/`STRASSE` delegation and distinct full-width/ASCII names, plus retryable network failure feedback in controller and Chrome tests. These fixes are committed in `72ccf209400e5564f4ad2c0894dcdd4f7e64472a`; the reviewer has been asked to re-review this exact head read-only.

After those changes, focused API tests passed 22/22, controller/UI tests 11/11, the full web suite 177/177, and the complete serialized Chrome suite 12/12. `node --check` passed for the changed JavaScript files and `git diff --check` passed. Default-sandbox full web discovery failed only because the existing timezone test launches a subprocess and received `EPERM`; the same full suite passed when rerun with permission for its test subprocess.

The implementation was independently approved at `72ccf209400e5564f4ad2c0894dcdd4f7e64472a`. PR [#96](https://github.com/skylart2025S/Life-Planner/pull/96) passed both current-head Foundation checks on `a9be9a74724f4a35aa6fdc04a0488ba3e19a90ed` (runs [48396714517](https://github.com/skylart2025S/Life-Planner/actions/runs/48396714517) and [48396811705](https://github.com/skylart2025S/Life-Planner/actions/runs/48396811705)), then merged normally as `6e1c93d38e7202e90341b941fadc16a469ab9ddf`. Merged-main Foundation run [48397309268](https://github.com/skylart2025S/Life-Planner/actions/runs/48397309268) passed all steps. No review or protection bypass was used. See [delivery report](2026-12-09-LP-107C6-delivery.md) and [independent review](2026-12-09-LP-107C6-review.md).
