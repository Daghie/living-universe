# Phantom bids: 26 h world batch (P3)

The end-batch world leg for `internal-docs/reviewers/testing/CRITERIA-b21-phantom-bids-20261107.md` and the runbook
`internal-docs/RUNBOOK-phantom-end-batch-20261107.md`. Same harness as the Market Job3 rerun (gridcheck managed tree, warps through the Monitor/agent
bridge, RAM guard, flags read-back), no EVE client, no DB reads (file sizes by `stat` only).

## What it runs
* A fresh isolated world from the **merged final head** (P1 daemon + P2 universe at ceiling 0.8 + P3 service).
* Trading ON (station trading + surplus sales + order expiry, treasury OFF) as in Job3.
* Phantom bids ON (`PHANTOM_ON=1`, default) with `phantomBidsMaxRollsPerTick` 200 / tick 1 s so a clock warp rolls ~1,400 stations in seconds;
  or OFF (`PHANTOM_ON=0`): the same scenario for Performance's tick-cost and DB-size comparison.
* Default row volume (12-20 ranges per station): ~84 rows/station, ~114k live rows. Writes stay paced (250 ms apart), so rolling ~1,400 stations after a
  clock jump takes about 6 minutes of wall time even with 200 rolls per tick allowed.
* >= 26 h of sim (default 27 h = 54 warps of 30 min), crossing a UTC midnight, with a server restart at hour 12 (`RESTART_AT_HOUR`).
* Per checkpoint: Monitor `/market` (the `phantomBids` block), `/industry`, `/universe`, `clock`, the agent `/economy` telemetry, log counts, file sizes.
* **BUG1 probe (log-only, test-only, not in the product):** `/fleets?all=1` each checkpoint; any freight/collection flight in
  `virtual_departure|transit|crossing|station_approach` more than 5 sim minutes past its `arrivesAtMs`/`nextTransitionAtMs` is logged (id, phase,
  arrivesAtMs, overdue ms) in `snap/<tag>-bug1.json` and counted. Not visible through the bridge: the scheduler queue's own due time and the per-pass
  "economy pulsed" flag; the `/economy` telemetry saved beside each probe carries the pulse timing, and any hit is the trigger for a server-side trace.

## Verdict lines (`phantom-summary.json`)
PH1 running at every checkpoint, PH2 stations+rows by hour 2, PH3 every station rolled (`stats.rolls >= stationRecords`), PH4 `stats.failures == 0`,
PH5 daily ledger row < 300 KB (max reported), PH6 >= 26 h, PH7 no `[PhantomBids]` ERR/WARN/FAIL log line, PH8 restart mid-cycle keeps stations/rows and
repairs nothing, BUG1 0 overdue collection flights, STB ERROR 0 / FATAL 0 / locked 0 / flush FAILED 0.

## What this batch does NOT prove (other lanes do)
No player sells in a headless world, so sales, per-player/station/rare caps, the world-ceiling hold/release and decay are proven by
`server/tests/phantomBidsSaleWorld|Budgets|Scheduler.test.js` (real sale through the saga, caps, holds) and by `tools/phantom-bids/real-daemon-smoke.js`
(real Rust daemon: fills, decay, Hold all/release, restart, outage, OFF-with-rows). Here: roll cadence, cohort spread, no stale rows over a day, state
sizes, tick cost ON vs OFF, restart, and no interaction damage with trading and collection.

## Run
```
# 1. test tree under lu-work/test-tree (never an installed or played folder), from the merged head; link _local/sde and _local/gameStore/data as for Job3
# 2. ON leg, then OFF leg (each takes the slot for the whole job; ~1 h wall per 4-5 sim hours as in Job3)
TREE="/srv/lu-work/test-tree/phantom-26h-YYYYMMDD" HEAD=<commit> PHANTOM_ON=1 bash tools/phantom-bids/world-26h/master.sh
TREE=... HEAD=<commit> PHANTOM_ON=0 bash tools/phantom-bids/world-26h/master.sh
```
Evidence: `.internal-tools/scratch/phantom-26h-on|off/` (events.jsonl, snap/, resources.jsonl, phantom-summary.json). Disclose in the hand-in that the
probes are test-only. Do not run on the owner's folder or ports 26000-26002 / 40110-40111 (the driver refuses a tree outside `lu-work/test-tree`).
