# AI request quota — LP-104B1

Date: 2026-11-30

## Goal and acceptance

Add a default-deny, per-account request-count guard to the dormant live-AI endpoint, without requiring provider credentials or sending a live request. Zero must deny before plan access; positive daily quotas must be atomic across concurrent requests and isolated by authenticated owner. Request quota must be clearly distinguished from dollar spending limits.

## Delivered

- Added `AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT`, default `0`, strict decimal parsing, and a bounded maximum of 10,000.
- Added migration `002_ai_daily_usage.sql` and an atomic owner/UTC-date upsert admission operation.
- The authenticated chat-intent route now requires both the existing provider opt-in and an admitted request before reading the plan. Zero and exhausted quotas return a sanitized 429 response.
- Attempts are counted before plan reads/provider I/O and remain counted after failures, since a failed provider attempt could still incur a charge.
- Documented environment setup, behavior, and limits.

## Validation

Local full validation: `git diff --check` passed; Python discovery found 162 tests, with 113 passing and 49 PostgreSQL integration tests skipped because `PLAN_TEST_DATABASE_URL` is unset. The focused offline endpoint/configuration suite passed 12/12, and all 24 JavaScript tests passed. The PostgreSQL migration and owner/concurrency tests were not exercised locally; merged-main CI supplies that database-backed evidence. No OpenAI credential or live provider request was used.

## Limits and remaining gates

This is not a dollar-spend cap, retention policy, approved budget, distributed abuse control, live AI activation, or browser consent/preview journey. Before enabling paid use, configure a positive limit intentionally, approve and monitor a spend budget, decide quota-row retention/account deletion behavior, complete visible user consent, and run held-out quality/cost evaluations.

Independent review found no actionable defects in the quota implementation. Reviewer could not rerun Python unit tests or PostgreSQL integration tests in its isolated environment. Review coverage includes route ordering, default-deny behavior, atomic UTC-date upsert, ownership isolation, strict config bounds, migration constraints, and tests. The reviewer confirmed the implementation review against prepared patch SHA-256 `dcff28600678e1a9cf530e22f0d1bcc922543516e66579ad1e8b1eb41fd742b8`; the one documentation consistency note was corrected before submission. PR #13 passed both required checks on implementation commit `620205a90d154b1cd9edad876fdff337be3cc361`. It merged as `294165635326296e8b74b0232b6791b27b4384dc`. Merged-main CI run [46347120796](https://github.com/skylart2025S/Life-Planner/actions/runs/46347120796) passed, including its PostgreSQL-backed test job. The delivery is integrated in [PR #13](https://github.com/skylart2025S/Life-Planner/pull/13).
