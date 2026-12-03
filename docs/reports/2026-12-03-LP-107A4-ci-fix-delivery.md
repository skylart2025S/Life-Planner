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
| Hosted follow-up CI | Pull request and merged-main runs | Pending; do not infer success from local tests |

The original failed run remains recorded as evidence; no existing CI result is overwritten. The follow-up must pass on the exact PR head before merge, and the resulting main run must be observed afterward.

## Boundaries

No product behavior or AI provider path changed. The wardrobe and calendar remain device-only, the outfit finder remains deterministic/rule-based, and the browser check is not a complete WCAG or screen-reader audit. The system Python installation still lacks required application dependencies; the Python tests are expected to run in CI, which installs pinned requirements.

The follow-up branch starts at merged-main commit `8799c961bbe2b9d11a63d111ae8bfe124fb1a073`; commit/PR/check/merge evidence will be appended after observation.
