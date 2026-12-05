# LP-107C0 delivery: grounded outfit candidate boundary

## Scope and acceptance

This slice adds a pure, offline trust boundary for future ranking of account-owned outfit candidates. It must build a bounded deterministic candidate set from an already owner-scoped wardrobe snapshot; reject malformed or incomplete saved outfits; filter by selected occasion and current garment availability; preserve wardrobe revision and exact display snapshots; accept only unique candidate IDs from that exact snapshot; and return a clarification if none qualify. It must not read/write storage, call a provider, or claim live AI.

## Implementation

Added `life_planner/outfit_recommendation.py` with immutable piece/candidate/result types, candidate construction and strict selection validation. Candidate creation validates the wardrobe record contract and all outfit references before emitting anything. A selection is restricted to three or fewer unique IDs from the candidate set's exact revision. No request text, arbitrary model prose, garment generation, or mutation path is accepted.

This is not live AI. It does not rank options, use account preferences, attach snapshots to plan items, provide a browser flow, or cover meal recommendations. The output must be revalidated against current account wardrobe and plan state before any later persistence.

## Verification and independent review

- `/home/skylart/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3 -m unittest tests.test_outfit_recommendation -v` — 9 tests passed.
- `git diff --check` — passed.
- Independent read-only reviewer `/root/next_slice_review` approved the two implementation files with no actionable findings; see [review](2026-12-05-LP-107C0-review.md).
- API/database suites were not run locally because this temporary runtime is missing `psycopg` and other pinned project dependencies.
- The initial GitHub API lookup failed with a DNS/network error. Access recovered; `gh pr list --state open` returned no open PRs immediately before creation. Task branch `agent/LP-107C0-grounded-outfit-candidates` was pushed at implementation commit `8d330d8`; [PR #55](https://github.com/skylart2025S/Life-Planner/pull/55) was created and attached to this task. Both Foundation checks passed on current PR head `730edee4ce253528ba63f7ecdbaa2498293b2418` (runs [47472315436](https://github.com/skylart2025S/Life-Planner/actions/runs/47472315436), [47472309759](https://github.com/skylart2025S/Life-Planner/actions/runs/47472309759)). It merged normally as `cdbaf93d4599da68a454c9c34e37ec380c4486f4`. Merged-main Foundation run [47472491831](https://github.com/skylart2025S/Life-Planner/actions/runs/47472491831) passed, including PostgreSQL/API and Chrome browser journeys.

No provider credentials, identity configuration, live requests, paid calls, spend budget or deployment were used.
