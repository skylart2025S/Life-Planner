# LP-107A4 Chrome startup retry — follow-up delivery

## Trigger and diagnosis

PR #36's PR-head checks passed, but merged-main Foundation run [47200284567](https://github.com/skylart2025S/Life-Planner/actions/runs/47200284567) failed in the newly added Chrome browser test. The observed error was `Chrome debugging endpoint timed out` while making the first `/json/list` request. Chrome had already created `DevToolsActivePort`; its target endpoint was not yet responsive. The runner had a single 1.5-second request and treated that transient startup state as a permanent failure.

## Fix and acceptance

`waitForPageTarget` now retries only known transient connection errors (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, and `EPIPE`). Backoff grows from 100ms and is capped at one second, with a 15-second overall startup deadline. Permanent HTTP/protocol/JSON errors fail immediately. The caller stops retrying if Chrome exits normally or by signal.

Deterministic tests cover transient startup, permanent failure, and Chrome exit by signal. The existing real-browser test still covers the full local wardrobe-to-calendar journey.

| Check | Evidence | Result |
| --- | --- | --- |
| Browser runner and tests parse | `node --check scripts/wardrobe-browser-runner.mjs`; `node --check tests/browser/wardrobe-browser-runner.test.mjs`; `node --check tests/browser/wardrobe-flow.test.mjs` | Pass |
| Browser harness regressions plus live browser | `node --test tests/browser/*.test.mjs` under Chrome 157 | Pass, 4/4; the real wardrobe flow remains successful |
| Width behavior | Test diagnostics at 360px and 780px | Wardrobe 345px / 360px; calendar 345px / 360px and 765px / 780px |
| Diff hygiene | `git diff --check` | Pass |
| Independent review | [LP-107A4 review](2026-12-03-LP-107A4-review.md), exact final hashes | Approved; no blocking findings |
| Hosted follow-up CI | PR #37 checks 47202049225 and 47202075771 passed on head `c6758173de12a2c44bc799f80a4ab91c835d1f6c`; merged-main run 47202349588 passed on `0410b2db3916df69223c91a729b635b950f3212a` | Pass; includes the browser test and full Foundation suite |

The original failed run remains recorded as evidence; no existing CI result is overwritten. PR #37 passed on the exact reviewed head, merged normally, and its resulting main run passed. The full verification trail remains available in the run links above.

## Boundaries

No product behavior or AI provider path changed. The wardrobe and calendar remain device-only, the outfit finder remains deterministic/rule-based, and the browser check is not a complete WCAG or screen-reader audit. The system Python installation still lacks required application dependencies; the Python tests are expected to run in CI, which installs pinned requirements.

The follow-up branch started at merged-main commit `8799c961bbe2b9d11a63d111ae8bfe124fb1a073` and committed the fix as `c6758173de12a2c44bc799f80a4ab91c835d1f6c`. Independent review approved the exact source and deterministic test hashes in [review report](2026-12-03-LP-107A4-review.md). PR [#37](https://github.com/skylart2025S/Life-Planner/pull/37) passed both current-head Foundation checks ([47202049225](https://github.com/skylart2025S/Life-Planner/actions/runs/47202049225), [47202075771](https://github.com/skylart2025S/Life-Planner/actions/runs/47202075771)) and merged normally as `0410b2db3916df69223c91a729b635b950f3212a`. Merged-main Foundation run [47202349588](https://github.com/skylart2025S/Life-Planner/actions/runs/47202349588) passed on that exact main commit, including the retry test, real Chrome wardrobe/calendar journey, Python/PostgreSQL suite, and synthetic planning demo. The earlier failed run remains visible as [47200284567](https://github.com/skylart2025S/Life-Planner/actions/runs/47200284567), preserving the failure and verification trail.
