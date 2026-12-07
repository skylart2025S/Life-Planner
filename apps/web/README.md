# Life Planner browser prototype

A zero-build personal calendar and manual wardrobe. Serve the repository's apps/web directory on localhost using the command in the main README. No package installation or API key is needed.

## Calendar

Starts empty on the current month. Select a day, choose Add event, enter a title/category/start/end and review the proposed event. Confirm saves on this browser/device. The agenda supports edits and removal; all changes require preview and explicit confirmation. Cancel never writes. Month navigation, Today and keyboard date selection use real dates.

Times use the browser's displayed timezone and are stored as UTC instants. Invalid local times and ambiguous daylight-saving times are rejected rather than silently shifted. Events cannot overlap; adjacent times are allowed. A fixed event must first be explicitly unlocked at its existing time before moving or removing it. There is no recurrence or automatic movement of linked meal/outfit preparation in this local slice.

Saved device-calendar records survive refresh. Writes use Web Locks and optimistic revision/token checks; another tab changing the calendar disables stale changes until explicit reload. Corrupt/unavailable storage is surfaced and never silently replaced. Device storage is not an authenticated account, cloud sync or backup. The device calendar itself does not call the API or send calendar data to a provider. Account-plan chat is a separate path: it appears only when a trusted host injects `LifePlannerSessionProvider.getAccessToken`; each message requires fresh explicit sharing consent, and the authenticated API can return clarification or an inert revision-bound proposal that still requires separate confirmation to apply. This repository provides no production sign-in host. Provider flags default off and the shared request quota defaults to zero, so the checked-in local prototype makes no live model calls with the repository defaults. An operator could enable server requests only through explicit runtime configuration. See [AI integration](../../docs/AI_INTEGRATION.md).

## Design

The user's requested Acloset-inspired direction is interpreted as a sparse, practical calendar: compact toolbar, simple sans serif typography, selected-day circle, small category tiles and a readable agenda. The reference was the calendar screen shown on [Acloset's official website](https://www.acloset.app/). This is an original Life Planner interface; it uses no Acloset branding, imagery or code. The former marketing hero, decorative motifs, summary cards and large assistant panel are removed.

The exact Warm Neutral Tones remain: Azure Mist `#ecf8f8`, Alabaster Grey `#eee4e1`, Almond Cream `#e7d8c9`, Almond Silk `#e6beae`, and Camel `#b2967d`. Dark brown supports readable text; category names and accessible date labels supplement color and icons. Calendar text uses at least 14px; the wardrobe has smaller secondary labels. The month fits narrow screens without a horizontally scrolling timeline; the agenda and change controls stack below it on phones.

Keyboard-operable dates and actions, explicit labels, visible focus states, a skip link, live status announcements and confirmation focus are included. Formal accessibility certification and connected product behavior remain future work.

## Manual wardrobe and outfits

Open Wardrobe from the header. Add clothes and availability, then preview and save a named outfit from available items. Device wardrobe and calendar use separate storage keys. Device-only suggestions are rule-based and stay in this browser. A separate, signed-in account-wardrobe flow can request model-ranked suggestions after a one-request disclosure and consent; it sends only the eligible account outfit details, selected occasion, and saved preferred colors to OpenAI. It never sends device wardrobe or plan/calendar data, and recommendations are review-only. That path remains unavailable unless the server is explicitly configured, and live use still requires approved spending and safety controls. Weather, photos and event outfit assignments are not provided. Future account migration requires explicit destination-account confirmation.

## Account preferences

Open Preferences from the Calendar or Wardrobe header. When a host provides a signed-in session, the page loads owner-scoped meal and wardrobe preferences only after an explicit request. Replacing them is revision-checked and requires a separate review and confirmation. A conflict disables editing until the account data is reloaded. Session loss clears the rendered values. Preferences are account data, separate from device calendar and wardrobe records; this page does not store them in local storage or send them to an AI/provider. Saved preferred wardrobe colors may be shared only through the separately disclosed, per-request account-wardrobe recommendation flow. Meal preferences are not sent in that flow. The repository does not configure an identity provider, so an unconfigured host makes no account request.

## Validation

Run `node --test tests/web/*.test.js`. These behavior tests run in CI alongside the full Python/PostgreSQL suite. Browser accessibility and responsive checks are documented in dated reports; automated domain tests are not a full browser audit. See docs/DELIVERY_PLAN.md for unclosed account, AI and release gates.
