# LP-107C9 coordination review — 2026-12-10

## Repository and delivery state

- Current `main` and `origin/main`: `00d70a1fad926d8c73be623437555ff9f3e30068`, after LP-107C7 merged as PR #99.
- Current working branch and `origin/agent/LP-107C8-consented-meal-ranking`: `958bff993b5b110b3e4d3e8f40694973e203decc`; working tree was clean at inspection. It includes C8 implementation commit `242299ca7d7d1a63a82d731a2c38ffbc55d7a537` plus the publication-blocker record.
- The C8 delivery/status reports record that PR creation and current-head CI are blocked by invalid GitHub CLI credentials and a signed-out browser. My `gh auth status` confirmed the token is invalid; `gh pr list` could not reach GitHub because DNS/network access is unavailable. I cannot independently verify live PR/open-PR state from this environment.
- Required project instructions and context reviewed: `AGENTS.md`, `README.md`, `docs/TEAM_CHARTER.md`, `docs/PRODUCT_SPEC.md`, `docs/ARCHITECTURE.md`, `docs/DELIVERY_PLAN.md`, `docs/BACKLOG.md`, `docs/STATUS.md`, and the latest LP-107C7/C8 coordination, delivery, and review reports.

## Current user-journey gap

LP-107C8 introduces a disabled-by-default, per-request-consented account meal ranker that reorders deterministic owner-scoped candidates. The adapter receives candidate facts only (`id`, `name`, `ingredients`, `cuisine`, and `unverified_tags`); it receives no saved preferences or user request. Its unit tests already validate the response schema and exact full-permutation contract. The repository has a public offline outfit evaluation scaffold but no recorded-output meal corpus. There is no production identity host, enabled provider, paid request, live quality evidence, or approved food/allergy safety policy; the current product/release docs correctly leave those gates open.

## Recommended next bounded slice: public structural meal-ranker corpus/evaluator

Create `LP-107C9 — public synthetic recorded-output contract scaffold for meal ranking`, modeled on the existing outfit candidate corpus/scorer. The corpus contains only the exact candidate fields C8 sends and synthetic evaluator metadata. The scorer checks recorded-output coverage and full permutations only; it makes **no** semantic, preference-grounding, or rank-quality judgment. This scaffold is narrow and partly overlaps the adapter contract tests, so its value is limited to preparing a reproducible recorded-output and later human-review workflow. It is useful without GitHub sign-in, production identity, model credentials, live provider calls, or spend, but it does not improve recommendations or establish model quality. Do not call it held-out evidence.

### Acceptance criteria

1. A fixed-roster public synthetic corpus has non-empty candidate lists only, bounded to the same candidate count as C8. Each candidate object uses exactly the fields sent by the adapter: `id`, `name`, `ingredients`, `cuisine`, and `unverified_tags`. Corpus metadata may identify stable case IDs/categories/critical status for evaluation, but no preferences, user request, allergy case, or other unsent context appears as model input. Include neutral and instruction-like synthetic strings as data, without claiming this tests model resistance.
2. A validator fails closed on malformed/extra/missing cases, duplicate case/candidate IDs, unsupported fields, candidate counts outside C8's bounds, and missing structural-category coverage. Its output reports only bounded aggregate/category counts and stable case IDs; it must not print candidate names, ingredient strings, cuisine, tags, or user-like content.
3. A scorer accepts only one recorded output per case in the exact shape `{"id":"case_id","candidate_ids":[...]}` and requires exact case coverage plus an exact full permutation of each non-empty candidate list. It reports structural pass/fail and evidence kind only; it makes no expected-top, tie, preference, or semantic ranking-quality judgment. Malformed or incomplete predictions fail nonzero.
4. Allergy/clarification cases are excluded from the corpus because C8 does not call the provider for those cases; keep their no-call behavior covered by C8 route tests. Tests cover corpus validation and scorer acceptance/rejection, include a deterministic inline recorded-output fixture, and assert output redaction. Tooling reads no credentials and makes no network or provider call.
5. Document that this public scaffold is contract-only preparation: it does not evaluate rank quality, held-out performance, nutrition, allergy/food safety, or prompt-injection resistance. A separate future human rubric and governed held-out evaluation are still required. Do not change C8's endpoint, provider prompt, UI, eligibility rules, or feature flags in this slice.

### Exact proposed file ownership

- Evaluation implementation owner: `evals/meal_candidate_cases.jsonl`, `evals/validate_meal_candidate_cases.py`, `evals/score_meal_ranker.py`.
- Evaluation tests owner: `tests/test_meal_ranker_eval.py` only.
- Coordinator/documentation owner: `evals/README.md`, a new `docs/reports/2026-12-10-LP-107C9-delivery.md`, and the LP-107C9 row/current-cycle link in `docs/BACKLOG.md` and `docs/STATUS.md`. Keep implementation and reviewer report files disjoint.
- Independent reviewer: read-only; owns only `docs/reports/2026-12-10-LP-107C9-review.md`.

These exact corpus, validator, scorer, and test paths match the worker's assignment. A negative validator test may construct a temporary empty-candidate record to confirm rejection; the checked-in provider corpus itself must contain no empty-candidate case, and no empty case is sent to a provider.

Do not modify C8 implementation or tests while doing this C9 scaffold. Coordinate with the owner of the pending C8 branch before choosing the branch base; if developed on that branch, keep C9 in a separate commit and retain the C8 auth/CI blocker in all status text. Do not imply main has C8 or that its PR checks have run.

### Dependencies and blockers

- Functional dependency: C8's `MealRankingResult` contract and candidate-ID permutation validator, currently available on the pushed-but-unpublished C8 task branch, plus the already merged C7 candidate journey and existing public outfit-ranker scaffold.
- Local implementation has no external dependency: synthetic fixtures, Python stdlib JSONL tooling, and unit tests can run offline. No key, identity host, provider call, spending approval, database, or deployment is required.
- Publication blocker: GitHub auth/network prevents C8 PR creation and required current-head CI. This does not block a local C9 evaluator, but it prevents claiming an integrated or merge-ready C9 slice until the base/head is published and checks/review coverage are verified.
- Safety/quality limit: structural pass rates only show that recorded IDs cover the public corpus and preserve the exact candidate sets. They cannot judge whether any order is useful, personalized, grounded, safe, or robust to adversarial strings. The C8 adapter tests already cover much of this structure, so avoid duplicating detailed transport/schema tests. A future human rubric can assess rank usefulness only after the product supplies a meaningful ranking goal to reviewers; a separately governed held-out set, predeclared thresholds, appropriate expert review, and measured live quality/cost/latency remain release gates.

### Meaningful offline checks

- `python evals/validate_meal_candidate_cases.py` — fixed corpus roster, schema, field allowlist, and structural-category validation succeeds and emits only bounded aggregate metadata.
- `python -m unittest tests.test_meal_ranker_eval -v` — inline synthetic recorded output scores deterministically; tests assert exact case coverage/full-permutation enforcement, missing/duplicate/unknown cases and IDs, malformed records, rejection of an invalid empty-candidate corpus record, and output redaction. No preference/top-choice expectation is scored.
- `python -m py_compile evals/validate_meal_candidate_cases.py evals/score_meal_ranker.py tests/test_meal_ranker_eval.py` and `git diff --check`.
- Confirm through test fakes/static inspection that evaluation imports no HTTP/OpenAI adapter, reads no secret, and performs no network or database access. Do not count these checks as live AI evaluation or remote CI.

## Selection decision

Recommended only as a small contract-preparation slice after LP-107C8, not as a quality milestone. It is ready to develop offline on the C8 branch if the coordinator accepts the limited value and keeps the PR/CI blocker visible. It does not advance or close the measured M4 quality-evaluation gate. The C8 PR/auth blocker remains separately actionable and neither task can be described as integrated until required current-head checks are observed.
