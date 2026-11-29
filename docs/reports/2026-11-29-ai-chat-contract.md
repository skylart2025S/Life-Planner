# LP-104A prerequisite — AI chat contract scaffold

- Updated: 2026-11-29 UTC. State: schema-only scaffold integrated in PR #9; authenticated endpoint remains blocked.
- Branch: `agent/LP-104A-authenticated-chat-intent`.
- Authority: commits and reviewed passing merges authorized. No external AI data transfer, purchases, or deployments authorized by this slice.

## Coordination and acceptance

The next planned AI task was an authenticated chat-intent endpoint. Automatic review rejected passing a user's full plan and message to an injected external provider without explicit authorization. No endpoint/provider handoff was added and no data left the process. The safe portion completed here is a strict request/response contract to support future work.

Acceptance for this bounded scaffold: messages are strict, nonblank, NUL-free UTF-8 text capped at 4,000 characters; timezone must resolve as an IANA zone; unknown request fields fail. Response variants use a strict discriminator, clarification/reason text is capped at 500 characters, and proposal revision, changes (up to 500) and explanation (up to 1,000 characters) are bounded. Tests cover valid variants and rejection cases. Documentation must clearly state there is no route and no provider call.

## Evidence and review

The implementation agent added the models and initial request test; coordinator added response-shape tests and updated API, AI integration, backlog and status documentation. Independent review found no blocking concerns in the final schema and test diff. The reviewer independently ran the focused suite; it passed 2/2. The coordinator also ran `PYTHONPATH=tests .venv/bin/python -m unittest test_api_bounds.ChatIntentRequestBoundsTests -v` (2 passed) and `git diff --check` (passed). An attempt to run the entire preexisting `test_api_bounds` module stalled in its existing authentication/discovery test and was stopped; no broad-suite result is claimed.

Commit `801f603d839ea454c5f415155da5a10ccf24ece1` was independently reviewed and merged through [PR #9](https://github.com/skylart2025S/Life-Planner/pull/9) as `9a969e73c160ff9365f702295f3dd9da0f56d0ca`. Both required PR checks passed on the exact head. The merged-main [foundation workflow](https://github.com/skylart2025S/Life-Planner/actions/runs/46301420310) passed on the merge commit, including the PostgreSQL-backed API tests and browser JavaScript checks.

Files in scope: `apps/api/models.py`, `tests/test_api_bounds.py`, `apps/api/README.md`, `docs/AI_INTEGRATION.md`, `docs/BACKLOG.md`, and `docs/STATUS.md`.

## Handoff and gate

LP-104A remains blocked pending the user's explicit choice about sending private plan context and chat text to an external AI provider. A future endpoint must remain owner-scoped, bounded, revision-safe and preview-only. No credentials or live model calls were used. The browser still has no live AI chat. This scaffold is not an AI feature or production-readiness evidence.
