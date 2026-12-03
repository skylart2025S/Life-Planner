# Calendar-to-wardrobe outfit links (LP-107A2)

## Acceptance

- A calendar plan can be linked to an outfit already saved in the local wardrobe.
- The preview displays the outfit and its selected garment names, and explicit confirmation is required; cancel makes no write.
- Editing or moving a linked plan retains its recorded outfit snapshot. The user can explicitly replace or remove the link.
- Renamed or composition-changed outfits that still exist are distinguished from deleted outfits or unavailable garments.
- Previously stored v1 calendar data remains readable and only upgrades on a confirmed write.
- Local tests cover v1 compatibility, no-write-before-apply, stale data and object-mutation boundaries; an independent source review also checked the cancel handler and confirmation flow.

## Delivery

The calendar domain now validates and deep-copies optional outfit snapshots in v2 records while retaining v1 read compatibility. The calendar editor only offers saved wardrobe outfits and shows the selected outfit and garment names in its confirmation preview. On confirmation it revalidates a new or changed reference under the documented wardrobe-then-calendar lock order. Event moves preserve the snapshot; changed wardrobe details are reported as `changed`, while missing outfits or unavailable referenced garments are reported as `unavailable`. The saved snapshot is preserved unless the user selects a current outfit or removes the association.

The local JavaScript suite under `tests/web` passed **39/39** after the final fix; no browser end-to-end run was performed. `node --check` passed for `apps/web/app.js` and `apps/web/calendar-domain.js`; `git diff --check` passed. The independent reviewer approved the final diff, including the distinction between changed and unavailable records and the deep-copy protection against freezing caller-owned objects. Review was bound to SHA-256 hashes:

| File | SHA-256 |
|---|---|
| `apps/web/calendar-domain.js` | `c461b1ea88031811cc2256896652da35c18c22b8cc035b8ee3a7a119c859e306` |
| `apps/web/app.js` | `ea1dfc8035e1e26c384d08d10f6959b508e9791688f2066b0445a46d018e7dab` |
| `apps/web/index.html` | `560d18d318bbeb5e81c8631fd6d41b0d76d4c6bca5a14e4bdab320c40527959c` |
| `apps/web/calendar.css` | `438233e9fb2f3c7c7ab57657871304961dcd308f7f9c739a2ab3cdda68762dc9` |
| `tests/web/calendar.test.js` | `a612019bf27370e9999a47df70bf5f07358d55d839a3d85565ec5b011e92e190` |

The implementation is device-local only. It makes no live AI/provider or authenticated API calls and does not establish account-backed persistence, cross-device sync, or release readiness. PR [#21](https://github.com/skylart2025S/Life-Planner/pull/21) passed both required checks on implementation head `075391b31fe28c52995c675da8605937a2f44d28` and merged as `c5dc35add2c638894ee3d6d949c733afb08d09b5`. The merged-main workflow [47013052809](https://github.com/skylart2025S/Life-Planner/actions/runs/47013052809) passed. No browser end-to-end test was run.
