# LP-106F coordination review — 2026-12-13

## Starting state and user-journey gaps

- Inspected the repository instructions, team charter, product specification, architecture, delivery plan, backlog, current status, and recent delivery/review reports. The worktree was clean before this cycle. There were no open GitHub PRs.
- Refreshed `origin/main` to `0eb9ed93e421249e7df1e5f36d35a104cb060cb6`, which includes the independently reviewed and CI-verified LP-107C11 style-tag delivery and its documentation follow-up.
- The device calendar already supports bounded weekly routines, DST clarification choices, skipped dates, pause/delete, conflict detection, and saved outfit snapshots. These routines are still device-only; account plans do not expose an owner-scoped routine collection API. The production identity host is also absent, so authenticated account pages remain host-injected integration paths.
- Live AI activation remains externally gated by the absent production identity/session host, secure server-side provider configuration, explicit spend allowance, enabled bounded quotas and abuse controls, retention/deletion policy, and held-out live quality/cost evaluation. This cycle will not access secrets or send provider requests.

## Selected bounded delivery

**LP-106F: owner-scoped account weekly-routine persistence API.** Add a strict versioned weekly-routine snapshot to the existing authenticated API, with a PostgreSQL migration and atomic expected-revision replacement. The routine schema follows the current device domain exactly: weekly rule fields, pause state, skipped dates, and explicit DST choices. Generated occurrence instances, outfit snapshots, user interface, plan-item writes, external-calendar sync, and provider/AI behavior are excluded.

The backend owner first compared the server contract with the existing `RecurrenceDomain`/`RecurrenceUI` fields; the coordinator accepted the proposal before implementation. DST resolution choices must be validated against the exact valid options for the submitted rule/date/time zone, not trusted from client assertions.

## Acceptance criteria

1. Authenticated `GET /v1/routines` derives the owner only from verified identity and returns `{version: 1, revision: 0, routines: []}` when no snapshot exists.
2. `PUT /v1/routines` replaces the entire routine collection only when `expected_revision` matches; a successful write increments once atomically. Concurrent or stale writes fail without modifying the previously saved collection. Request bodies cannot choose or override an owner.
3. Validation matches the existing device routine rule contract: exact keys, bounded IDs/titles/kinds, real dates within years 2000–2100, supported IANA time zone, a maximum 366-day rule span, valid local time/duration/weekdays, unique routine IDs, at most 100 routines, at most 366 valid skipped dates/choices per routine, and exact DST-choice instants generated for that date/rule/time zone. Each active rule also stays within the browser domain's 256 generated-occurrence limit so the API's snapshots can round-trip through the current v1 domain. The collection remains within the documented bounded serialized-size limit and no more than 500 active resolved occurrences.
4. PostgreSQL persistence is durable, owner-scoped, and concurrency-safe. An absent account reads as empty revision zero; failed validation, stale revision, or transaction failure leaves the prior snapshot intact.
5. Focused tests cover valid create/read/replace, empty state, authentication/owner isolation, malformed/extra fields, invalid dates/time zones/weekdays, duplicate IDs, skipped-date bounds, forged/unrelated DST choices, collection/occurrence/size bounds, stale writes, and concurrent writers.
6. Implementation and final focused tests receive a distinct read-only independent review. Local validation and remote required checks are reported separately; merge only after exact-head review and checks pass, then observe merged-main checks.

## Non-overlapping ownership

- Backend implementation owner `/root/style_backend`: `apps/api/models.py`, `apps/api/app.py`, `life_planner/storage.py`, a new migration after 013, and one focused backend routine API/storage test file. No branch switching, commit, push, or edits outside this list.
- Coordinator `/root`: task branch, this coordination report, `docs/BACKLOG.md`, `docs/STATUS.md`, delivery report, integration and GitHub checks.
- Independent reviewer `/root/ai_gap_scan`: read-only review of the exact final backend/migration/test hashes and a separate review report after implementation handoff; no source edits.

## Release boundary

This slice establishes account persistence only. It does not add a browser route, routine UI, recurring event materialization, conflict checks against account plan items, production sign-in, external provider sync, live AI, spending, or deployment. A future UI/integration slice must preserve explicit preview/confirmation and device/account separation and must revalidate conflicts against the current saved plan.
