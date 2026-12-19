# LU Monitor killmails: values per unit, real-time off-grid battles, slot placement

## What was wrong

- **Batch items were valued 100 times too high.** A type's `basePrice` is for one portion
  (`portionSize`: 100 for ore, 100 to 5,000 for ammunition). Killmail values multiplied it by the unit
  count, so 825 Mercoxit III-Grade in a hold read 15.79 billion ISK (the hull and fit were 28.9M) and 120
  Void ammunition added 120M to a Vindicator. The stored `iskLost` carried the same figure, and the
  player-bounty payout is capped at a share of it.
- **Off-grid battles read a month old.** The off-grid kill recorder stamps `atMs` on the Living Universe
  world clock; grid killmails use real time. When the world clock lags real time (a save resumed late)
  every off-grid row sorted under the grid kills, and none counted in the 7-day Most Valuable Kills panel.
- **Virtual killmails listed every module under "Other".** A fit rebuilt from a hull's loadout names a
  module with a quantity and no slot flag; the killmail page only places items that carry one.
- **Losses from before the recorder existed had no row.** They are in the loss log, with their
  encounters and pilots still stored.
- **System loads logged bursts of `reason=combat` destroys.** `cleanupStaleNativeStartupControllers`
  removes a system's stale startup controllers when its scene is created (then respawns them) and passed
  no destruction reason, so the default `combat` was logged for each. Nothing died; there is no wreck,
  killmail or loss row.

## What it does now

- Values are per unit, `basePrice / portionSize`, in `killmailState.getTypeBasePrice` (prepared killmail
  prices), `killmailTracker.sumItemLossValue` (stored `iskLost`), and in the Monitor's killmail page,
  off-grid values and battle drops. Killmails already stored keep the value they were saved with.
- The Monitor reads off-grid rows shifted by `Date.now() - simNow()` (`worldClockLagMs`), a shallow copy per
  row; stored rows are unchanged and the shift is read on every scan, so it falls to zero as the world
  clock catches up.
- `withSlotFlags` gives each unflagged module one item per copy and the next free flag of the slot family
  the game assigns that type (`getRequiredSlotFamily`, `SLOT_FAMILY_FLAGS`), at read time. Anything with no
  family, or past the family's last slot, stays under "Other".
- `backfillOffgridKills` (boot, after the rows load) rebuilds a row for each loss-log entry older than the
  oldest existing row, from the loss row and the encounter's two sides, marked `backfilled: true`. It is
  idempotent on `killRef` and only touches losses older than the recorder's first row, so it cannot double
  a real killmail. The fit comes from the hull's profile loadout only while the actor still flies that
  hull, otherwise it is empty.
- The startup cleanup passes `destructionReason: "startup-cleanup"`. Any other NPC destroy with no reason
  logs one `[NpcDestruction] unlabeled ... callers:` line per burst (at most one every 5 s) with its call
  chain.

## Files

`server/src/_secondary/luMonitor/killmailViewRoutes.js` (`worldClockLagMs`, `withSlotFlags`,
`offgridFor`), `killmailView.js`, `offgridKillView.js`, `battleReports.js`, `server.js`
(`describeTypeValue`); `server/src/services/killmail/killmailState.js`;
`server/src/space/combat/killmailTracker.js`;
`server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` (`backfillOffgridKills`);
`server/src/space/npc/nativeNpcService.js`. Checked by hand against the stored data (the dry run rebuilt
all 33 rows, and every one passes the tab's pilot-row filter); no test lane was run for this change.

## Still open

- Item values elsewhere still multiply `basePrice` by the unit count: the character asset worth
  (`charMgrGlobalAssets.js`), raffle seed values (`raffleSeed.js`) and contraband fines
  (`contrabandInspectionRuntime.js`).
- Off-grid rows older than the backfill window carry no fit when the pilot's hull has changed since.
