# Saves and world reset

What LU saves, what a restart keeps, why a world can refuse to start, and what the NPC reset does.

For files and code, see the [technical page](../technical/60-performance-and-saves.md).

## What is saved

- **Population:** pilots, flight plans, encounters, retirements, territory.
- **Capsule recovery:** pilots, holds, groups, outcomes and safe returns, in their own table since bundle 22 (copied once from the old place). Since 1.0.2, finished hold and group records older than 7 days are cleared out, a few each hour, so those finished records no longer only pile up.
- **Economy:** freight jobs, mining deposits, industry jobs, blueprints, demands, orders, counters, history.
- **xEve:** accounts, event inbox, work orders, receipts.

Real ships in space and working queues are temporary. They are only how the saved world is shown.

## When it is saved

- Changed population records are staged every 5 seconds per thousand population records (pilots plus other LU actors), up to 30 seconds. With the shipped 10,000 pilots the record count is well above 6,000 (about 5,700 were measured with 5,000 pilots), so it is the **30-second** maximum. Staged records reach the disk within about 2 to 10 seconds after that. Important moments can save earlier.
- Normal data waits for a 2-second quiet period before it is written.
- xEve has its own 2-second schedule.

**How saves are written** (since bundle 22, installed 9 Nov 2026). The game thread only works out what changed and hands it over; a separate worker writes it to disk in order, one batch at a time. If 8 batches or 16 MB are already waiting, ordinary saves are kept and retried rather than queued. On a normal stop the economy is paused and checkpointed first, then everything is flushed.

**Smaller save pauses (LU 261204.1).** The journal behind the save file is now folded into the save file in smaller, more frequent pieces (checked every quarter second instead of every second), so a single fold no longer holds the disk for several seconds after a busy start. The old one-second behaviour comes back with `EVEJS_WAL_FOLD_PACE=0`.

So a change is not always on disk the moment it happens. A normal shutdown tries to finish all pending saves. **A hard crash can lose changes that had not yet reached the journal.** This page does not establish a fixed loss window.

By default, mining missions wait at most a quarter of a second for a busy save, then leave that step open and try again later. A miner's hold or return only counts as done once it is safely saved, and a retry never counts it twice or releases the miner twice.

Economy work also waits for a busy save without doing anything twice: a pending purchase keeps its order, stock and fee, and carries on once the save is done. On a new world, pilots stay docked until their starting ships are safely recorded.
**A save could be counted as done one step too early** (fixed in bundle 24; present since bundle 22). A step that waited behind an older save of the same data took that older save's confirmation as its own. Only a hard crash within about two seconds could show it: for example ore credited to a pilot while the asteroid kept it. A step now waits for its own save.

Some economy steps now wait at most a quarter of a second for a busy save, like mining missions, then carry on at the next pass; nothing is counted as saved early (since bundle 24).

## What a restart does

A compatible saved population is loaded and matched to the current plan. Old ship IDs, undock motion and warp plans are cleared, then journeys are recovered or a suitable travel or duty stage is scheduled. **Ships do not resume at their exact previous frame.** Active encounter beacons are rebuilt.

Some things are held only in memory and are lost on restart, including:
- Help calls and their marks.
- Limits on how often pirates start new hunts. (Since 1.0.2 the waits after a hunt against you are kept.)
- Weapons timers and hostility timers.
- Hiding episodes.

**A stop that could not save says so.** A save blocked by a locked database is retried for up to 8 seconds during the stop. A table still unsaved is named in an ERROR line, the stop ends with an error code, and the next start reports it. A healthy stop is unchanged. Bills, expiry and timed jobs also keep running when the disk is slow: a locked save is retried, and a helper that will not start is restarted every 30 seconds with a log line.

## Why a world can refuse to start

- **Ledger guard:** if no usable population remains but the stock ledger already records granted ships, the server refuses to create a new population. It reports recovery information instead of quietly handing old stock to new pilots.
- **Old population:** a population with an older revision or territory format refuses automatic rebuilding. The current population revision is 21, so older ones need the NPC reset.
- **Damaged layout:** a save torn between two layouts, or written by a newer build, stops loading, so it is not mistaken for an empty world; restore the backup. Since 1.0.1 a full save that was cut off before it finished is refused too.

Supported older save layouts are read and converted automatically. That is different from a reset.

**Going back to older code is not safe by default.** New layouts can be unreadable to it, and an old copy of the data may show earlier progress. Since bundle 22 this is certain for capsule recovery records, which older code does not read: restore the backup made before the install. Since bundle 29 it is also certain for the AI pilots and the faction economy, which bundle 29 saves in a new way. Do not start bundle 28 on a bundle 29 world: use the update tool's undo instead (see [install and updates](71-install-and-updates.md)).

## The NPC reset

This is an owner action done while the game is stopped.

**Removed:**
- The NPC population and its corporation stock.
- Listed NPC ships, fitted modules, cargo, wrecks and wreck loot.
- With the wider economy option, NPC economy state and its event journal too.

**Kept:** your characters, hangar items, wallets, corporations, alliances, market orders, industry jobs, killmails and bookmarks.

**Hired crews:** they return cargo and held ships and settle money owed, and their contracts are archived. You would need to hire them again.

**The steps:**
1. See an inventory of what will go.
2. Settle crews.
3. Make a backup.
4. Check the world again.
5. Type the exact phrase `retire the npc world`.

Unclear ownership or unfinished settling blocks it, and a live server blocks it. Backups must normally be fresh and readable, though you can knowingly waive this. Five backups per kind are kept. The deletion happens in one transaction. Restoring a backup returns to that saved world and replaces anything since.

## Compared with real EVE

Real EVE has no player-run reset or save system, so this has no direct comparison.

## Known gaps

- **Economy history:** a malformed history can be repaired to empty. The history is not recovered, though this does not touch cargo or balances.
- **Reset coverage:** the lists of what is removed and kept were not audited against every newer feature.

## Not confirmed

**Unverified:** crash and power-loss behaviour, what catches up for each job type when the server was stopped, and any real reset or backup run. No database was opened, and no reset was run for this page. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. The reset, backup-age and reset-wizard tests passed, but only on scratch or fake stores, not on an installed world.

## See also

- [Performance and scheduling](60-performance-and-scheduling.md)
- [Hired crews](41-hired-crews.md)
- [LU Monitor](50-lu-monitor.md)
