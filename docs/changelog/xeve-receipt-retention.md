# X-Eve receipt retention

Why the world took fifteen seconds to load one table, and what bounds it now.

## What was wrong

X-Eve writes one receipt per economy event it observes. The receipt carries a full copy of the
event and is the only durable trace of it, because the inbox message is deleted once the receipt
exists. Nothing ever deleted a receipt. The only `removeReceipt` call in the tree fired for handler
quarantines, of which a healthy world has none.

Measured on the played world on 2026-09-04:

| | |
| --- | ---: |
| `xEveRuntime` table | 518 MB in 239,794 SQLite rows |
| `receiptsByOperationID` row group | 516.7 MB, 240,164 receipts |
| Receipts of type `inbox_event` | 240,164 — all of them |
| Average receipt | 2,279 characters |
| Growth | ~17,400 per day, 55,000 on a busy day |
| Database file | 1.1 GB |

What that cost, in the world process's own log:

- `[GameStore] role=world ... xEveRuntime 15468ms (513.8 MB)` at boot. The next largest table
  loaded in 392 ms.
- The store hands out live objects, so all 514 MB lived in the world heap as JS objects — several
  gigabytes once expanded. Space-tick stalls of one to seven seconds with "0 scenes ticked" appear
  across 2026-09-03 and 2026-09-04, and client requests queued behind them: `GetFittings` took
  8,566 ms live against 2 ms offline.
- `[X-Eve] Durable state handoff failed: X_EVE_DURABLE_HANDOFF_STALLED` recurred.

Retention was not simply missing. Four things read receipts, and each is a reason deleting one was
not safe:

1. **The economy totals.** `start()` folded every receipt into the counters the Industry tab
   reports. Deleting a receipt subtracted from a number nobody was going to reconcile.
2. **Event identity.** `auditRuntimeState` rebuilds `eventIdentityMessageIDs` from every inbox row,
   work order and receipt. Forgetting an identity lets the source redeliver that event as a new one.
3. **Idempotent work replay.** `scheduleWork` looks up `work:<workOrderID>` receipts. A different
   receipt type, but in the same collection.
4. **A boot invariant.** `auditRuntimeState` asserts an `observe_event` work order has either its
   inbox message or its receipt, and refuses to boot otherwise (`X_EVE_ORPHAN_INBOX_WORK`).

## What the change does

**The economy totals are persisted as an aggregate, and pruning folds into it.** A new `/observation`
row in `xEveRuntime` holds the sum of every receipt retention has deleted. Boot totals are that
aggregate plus a fold of the rows still present, so they equal what a full fold would have produced
from rows that no longer exist.

The alternative considered was a watermark — persist the aggregate and the timestamp of the last
folded receipt, then fold only what is newer. Fold-on-prune was chosen instead because it does not
depend on `recordedAtMs` being unique or monotone, and because it is exact in both directions: a
watermark that lands before the receipt it describes undercounts, and one that lands after
double-counts. A table flush journals the whole dirty batch as one insert, so the aggregate update
and the row deletes are durable together or not at all.

**Two limits, whichever is stricter.** `xEveReceiptMaxRows` (20,000) and `xEveReceiptMaxAgeHours`
(72). The row cap matches `livingUniverseCorporationStockReceiptMaxRows`, the hull-movement ring
that had the same problem first. The age limit exists because the row cap alone leaves the retained
window as long as the world is quiet and as short as one busy afternoon.

**A floor neither limit can cross.** `RECEIPT_IDENTITY_FLOOR_ROWS` is imported from
`xEveEventBridge.js`'s own `EVENT_JOURNAL_MAX_ROWS`, 4,096. That is the source journal's replay
window: nothing older than the last 4,096 events can be redelivered, which is the entire reason
forgetting an older event identity is safe. Importing it rather than restating it means a change to
the journal moves the floor with it. `normalizeRuntimeOptions` clamps a configured cap up to the
floor, so a configuration asking for 100 rows gets 4,096.

**A receipt whose work order still exists is retained, and the pass stops there.** Stopping rather
than skipping is deliberate: the ring is in age order, and a hole would let the cap be measured
against rows retention has already refused.

**Pruning is bounded and rides the scheduler.** It runs at the end of a scheduler pass on whatever
is left of `xEveSchedulerBudgetMs`, only while the load governor is admitting maintenance work at
all, and at most 64 receipts per pass. A world already stalling on its tick spends no time deleting
rows.

**The ring is consumed through a head index, not `shift()`.** Shifting a 240,000-element array once
per pruned receipt is quadratic over a drain, and a ring that size is the state this feature exists
to leave. The dead prefix is compacted away once it is half the array.

**Each receipt is a third smaller.** `observationProjection` — about 1.5 KB of mostly-zero counters
on a 2.3 KB row — is no longer stored. It was a cache of a pure function of the event request the
receipt already carries, and `projectReceipt` re-derives it. Rows written before this still carry
theirs and are read either way.

### A latent bug this uncovered

`addCounter` in `xEveObservation.js` had `value = 1` as a default parameter, and every caller passes
a value read out of a delta — so a delta missing that key passed `undefined`, triggered the default,
and added one to a counter the delta never mentioned. Folding a partial projection silently inflated
the industry counters by one per absent field, and `applyObservationProjection(observation, {})` was
not the no-op its contract implies. The default is gone. Nothing in the tree relied on it.

## Where it lives

| File | What it carries |
| --- | --- |
| `server/src/services/xEve/xEveRuntime.js` | `pruneReceipts`, the ring, the floor, `_rebuildObservation`, the scheduler hook |
| `server/src/services/xEve/xEveObservation.js` | `projectReceipt`, `normalizeObservation`, the aggregate-aware fold |
| `server/src/services/xEve/xEveState.js` | The `/observation` row accessors, and `countReceipts` |
| `server/src/config/schema/xeve.js` | `xEveReceiptMaxRows`, `xEveReceiptMaxAgeHours` |
| `tools/Maintenance/prune-xeve-receipts.js` | The offline one-off pass for a world that predates the policy |
| `server/tests/xEveReceiptRetention.test.js` | 17 cases in the fast lane |

The `/observation` row is deliberately not a field of `/meta`. The ledger rolls a failed commit back
by writing the whole meta row it read before it started, so a field of meta written by anything else
is a field that rollback can revert while the rows it accounts for stay deleted.

## The one-off pass for an existing world

`tools/Maintenance/prune-xeve-receipts.js` brings a world that predates the policy down to it in one
pass, rather than waiting for the live scheduler to drain 220,000 receipts 64 at a time. It drives
the runtime's own `pruneReceipts` — there is one policy, not two — and proves the totals by
rebuilding them from the durable image before reporting success.

`--dry-run` claims the passive `reader` role, which opens SQLite read-only, takes no journal lease
and recovers nobody's outbox, so it is safe against a world being played. It runs the real policy
against a store that reads the live one and swallows writes. Measured against the 2026-09-04 world:

```
Policy: 20000 rows / 72 hours, identity floor 4096 rows.
Would prune 220164 of 240164 X-Eve receipts; 20000 retained.
Receipt JSON: 521.9 MB -> 42.9 MB.
Economy totals unchanged at 240164 observed events.
```

Twelve seconds, and the 240,164 observed events were reconstructed from 20,000 surviving rows plus
the aggregate.

### The pass that was actually run — 2026-09-05

With the server stopped and a `VACUUM INTO` backup of both databases taken first (plus `config/` and
`server/certs/` and a `RESTORE.md`, per [§ Backups](../RUNNING.md#backups)), the real pass ran in 26
seconds and matched its dry run exactly:

```
Pruned 220164 of 240164 X-Eve receipts; 20000 retained.
Receipt JSON: 521.9 MB -> 42.9 MB.
Economy totals unchanged at 240164 observed events.
```

Then `--vacuum`, and the file went **1.08 GB → 188.4 MB**. `integrity_check` is `ok` and the journal
mode is back to `wal`.

What that bought, timed on the same machine — read and parse every `xEveRuntime` row, which is the
work the world process does at boot before it builds an object out of any of it:

| | Rows | Text | Read + parse |
| --- | ---: | ---: | ---: |
| The pre-prune backup | 240,172 | 565.3 MB | 2,335 ms |
| The world now | 20,009 | 46.5 MB | 193 ms |

### Two defects in `--vacuum`, found by using it

Neither could be caught by the fast lane — the flag only does anything against a real SQLite file on
disk, and both went unnoticed because the flag had never been run.

1. **It was gated on the same run having pruned something** (`report.pruned > 0`), while both the
   docblock and the hint the tool prints call it the separate step to re-run afterwards. So the
   documented sequence — prune, then `--vacuum` — silently did nothing on the second command.
2. **`VACUUM` in WAL mode does not shrink the file.** It rebuilt the page image correctly (48,231
   live pages, empty freelist, 188 MB of them) and the file stayed 1.1 GB, because checkpointing a
   WAL never truncates the main database below its high-water mark. Releasing the tail means
   dropping to the rollback journal for the rewrite and going back to WAL after.

Fixing (2) exposed why (1) could not simply be un-gated: a journal-mode change needs the database to
itself, and a GameStore `shutdown()` does not close the underlying handle, so the pass that had just
pruned was itself the connection holding the lock. `--vacuum` is now a mode of its own that opens no
GameStore at all, refuses a policy override as meaningless, and reports
`XEVE_RECEIPT_VACUUM_DATABASE_BUSY` rather than a raw `SqliteError` when something else has the file.

Any other mode needs the game server stopped and a fresh backup —
[docs/RUNNING.md § Backups](../RUNNING.md#backups). Deleting rows does not shrink the file, because
SQLite keeps the freed pages for reuse; `--vacuum` is the separate step that returns them, and it
rewrites the whole database.

## What is still open

- The live world was pruned and vacuumed on 2026-09-05; nothing is outstanding there. What has not
  been done is watching a real `role=world` boot afterwards — the 15,468 ms table load was a world
  process's own log line, and the numbers above are a like-for-like read-and-parse of the same table,
  not that line measured again.
- `--vacuum` has no test of its own. It needs a real file on disk, which is why both its defects
  survived to be found by hand — tracker item
  `2026-09-05-the-maintenance-vacuum-flag-has-no-test`.
- `xEveRuntime.js` still has no unit test of its own beyond the retention cases added here —
  tracker items `2026-09-01-three-gated-modules-have-no-unit-test-at-all` and
  `2026-09-02-seven-more-modules-still-have-no-unit-test`.
- `auditRuntimeState` still lists every receipt three times during `start()`, and each `listReceipts`
  deep-clones every row. Bounded to 20,000 rows that is milliseconds rather than seconds, so it is
  no longer the boot cost — but it is still three scans where one would do.
