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
