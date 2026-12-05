# LP-107B3A delivery: revision-bound outfit snapshot contract

## Scope and acceptance

Provide a small, pure boundary for turning a user-selected outfit from an already owner-scoped account wardrobe snapshot into immutable scalar data suitable for a future plan-item write. It must reject stale revisions and invalid outfit selections using the existing recommendation validators, preserve only facts in the supplied wardrobe, avoid mutation and external side effects, and include focused tests. This is a contract foundation only; persistence, identity resolution, event attachment, browser controls and provider use remain outside this slice.

## Implementation

Added `life_planner/outfit_snapshot.py` with frozen snapshot value types and `build_outfit_snapshot`. The function requires an expected wardrobe revision, validates revision bounds/equality, reuses `build_outfit_candidates` and `validate_outfit_selection`, then copies the selected saved outfit and its garment IDs/names/categories/colors into immutable structures. It does not make authorization decisions: callers must pass a wardrobe snapshot obtained through the authenticated owner-scoped boundary and must revalidate against current storage before a later write.

Added `tests/test_outfit_snapshot.py` with eight cases for copied immutable content, one-piece outfit support, stale/invalid revision handling, unknown and unavailable selections, wrong occasion, and malformed wardrobe data.

## Verification and review

- `python3 -m unittest tests.test_outfit_recommendation tests.test_outfit_snapshot -v` — **17 tests passed**.
- `python3 -m py_compile life_planner/outfit_snapshot.py tests/test_outfit_snapshot.py` — passed.
- Independent read-only review by `/root/snapshot_reviewer` approved commit `7728d3f974925fe11f2a1aedba264d893dea7006`, with no actionable findings; the reviewer independently reran the eight snapshot tests. See [review report](2026-12-05-LP-107B3A-review.md).

## Delivery state and limitations

Implementation is on branch `agent/LP-107B3A-outfit-snapshot` at `7728d3f974925fe11f2a1aedba264d893dea7006`. The delivery record was committed on the branch as `3e938bf568d2d1d448c284c25ab2c3166362692e`. PR [#57](https://github.com/skylart2025S/Life-Planner/pull/57) passed both required Foundation checks on exact head `3e938bf568d2d1d448c284c25ab2c3166362692e` (runs [47534041717](https://github.com/skylart2025S/Life-Planner/actions/runs/47534041717), [47534080954](https://github.com/skylart2025S/Life-Planner/actions/runs/47534080954)) and merged normally as `723451dcf2f81b89ef162c8d2475d3c8258722ba`. Merged-main Foundation run [47534250514](https://github.com/skylart2025S/Life-Planner/actions/runs/47534250514) passed, including the PostgreSQL-backed suite, Chrome wardrobe/calendar journey, and synthetic planning demo. The report's final integration evidence is recorded in a documentation-only follow-up PR.

No database, API route, account-plan-item schema, preference persistence, identity provider, browser UI, live AI/provider call, secret, paid request, spending approval, or deployment was used. This does not complete LP-107B3 or LP-107C.
