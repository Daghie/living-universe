# Fleet scale and concurrency

This page records performance measurements and profiling context.
[LU-DEVELOPMENT.md](LU-DEVELOPMENT.md) owns the rules for changing lookups, caches and diagnostics.

**State: measured five times now, and every round overturned the one before it.** The caps, TiDi
scope, process architecture and sharding findings below still stand. Every place this document
named a bottleneck from code reading, it was wrong — six times running, and each real cause was a
defect rather than a capacity wall.

**Read [the current state](#what-the-fight-profile-said-afterwards-the-tick-is-half-what-it-was) first.** Everything dated
2026-08-24 is kept for the method, not the numbers, and the 07:20 leaderboard below is superseded by
the 09:15 capture.

The question that started this: is the "~200 ships on grid" limit an EveJS limit or a Living
Universe one, and what would 200 vs 200 fleet battles take?

## Reading the entity loop on the 261130.2 runtime

For #24, use a disposable generated
world and run this headless mixed duel from the repo root.

```sh
node server/scripts/profileFleetTick.js --scenario fcDuel --line-hulls 15 --sim-step 100 --ticks 900
```

Check the scene tick count first. The harness counts actual scene completions and reports
each timing row as a percentage of runtime wall time. The server's `[TickProfile]` windows use
the runtime's measured tick time. An arrow marks a row already included in its parent.
The server health breakdown uses self time, so each millisecond counts once.

With `EVEJS_TICK_PROFILE=1` (set by the command), `mv.entityLoop` shows its sub-rows
(`prune`, `hosts`, `effects`, `burstHistory`, `heat`, `capacitor`, `corpMining`, `shield`,
`dock`). Under `effects`, one row per weapon family (`turret`, `missile`, `propulsion`,
`assistance`, `local`, `other`) times each due cycle; a call counts a cycle that reached its time boundary, including failed or stopped
cycles. It does not imply a shot landed. Check `mv.prologue.destinyTick` separately for the
movement integration that has since moved out of this loop. With profiling off, the loop
keeps its aggregate timing without per-host clock reads.

A Windows headless run (taken on the PR #768 author's tree, where the `effects` rows were labelled `modules`; not re-measured here) with 128 starting hulls and all 900 scene ticks counted showed
the following adjacent 100-tick windows. Each row is an inclusive time in ms per tick
except the last two.

| Measurement | Window 7 | Window 8 |
| --- | ---: | ---: |
| `mv.entityLoop` | 18.583 | 45.190 |
| `mv.entityLoop.effects` | 17.529 | 44.067 |
| `mv.entityLoop.effects.turret` | 16.659 | 42.004 |
| `mv.prologue.destinyTick` | 0.303 | 0.276 |
| Due turret cycles | 50 | 127 |
| Milliseconds per due turret cycle | 33.318 | 33.074 |

The extra turret cycles accounted for 25.345 ms of the 26.607 ms increase. Check both
call count and cost per call before attributing a spike to slower individual cycles.
This measures one headless duel. It cannot establish the cause of the August live fight
or measure client broadcast cost. Profiling itself adds work, especially in quiet scenes.

## The pattern, stated once

Every large per-unit cost measured so far has been a defect: a repeated caller doing whole-world
work for one answer. The review checklist and its regression-test standard are
[LU-DEVELOPMENT.md § Repeated lookups](LU-DEVELOPMENT.md#repeated-lookups); the measurements
below are its worked cases.

### Status walks and ore surveys, measured 2026-10-20

The dev world (5,000 pilots, 1,559 flights) was copied and run with no player
for four 360-second CPU profiles, each from the same copy after a two-minute
warm-up, with the tick profiler on. Busy main-thread time per 360 s was 155 s
at the base commit, 121 s after the status fix and 91 s after the survey fix.
The fence-change run was 116 s because its economy did different work: the
manufacturer sync and logistics planning doubled while the pulse barely ran.
Compare components across runs, not totals.

- **Status walks.** Each pilot's census row asked whether its flight could
  depart, and each answer resolved every pilot's fit in the flight by
  deep-cloning its NPC profile and loadout: 16,546 cloned reads and about
  1 s per `getStatus`. The 10-second telemetry sample alone cost 35 s per
  360 s. The fit resolver now remembers fits until the `npcProfiles` or
  `npcLoadouts` revision moves. The census asks once per flight. Telemetry,
  the Monitor's feeds and module status skip role-work evidence. Telemetry
  fell from 35.1 s to 3.2 s per 360 s.
- **Ore surveys.** A dispatch pass lives one tick, so each expedition still
  searching for a site re-surveyed its whole system every pass, 2,969 surveys
  in 68 passes. The runtime now keeps each system's ordinary belt rows. Moon
  rows and saved quantities are still read live. Surveys fell to 185 per 600
  ticks, and the expedition pass from 140 ms to 23 ms.
- **Mining-site fences.** Each site change fenced the whole LU state before
  the wing travelled, so the state persisted about once a second against a
  25-second interval, at 46 ms a fence. Fences are now shared: a fence covers
  every change asked about before it, and unobserved wings wait for the next
  slot, at most one every 5 s. Persists fell from 0.57 to 0.14 a second and
  fence time per run from 14.6 s to 7.3 s.
- **Writes.** With no player, the WAL grew 2.8 to 3.4 MB/s across 500 to 670
  commits a minute. More than half was pages created and freed within the
  minute, most likely persistence-outbox payloads. Each async flush journals
  its whole batch before the worker writes the table. npcRuntimeState was about
  0.75 MB/s and miningRuntimeState 0.2 to 0.5 MB/s. Process writes fell from
  4.2 to 3.3 MB/s.

Still open: `syncManufacturerActors` deep-walks every economy collection to
link pilot references on each economy wake (68 to 158 ms a call, 12 to 18
calls per 600 ticks).

### Off-grid lowsec mining wings, b30

At 10,000 pilots every working off-grid lowsec wing was handed to the mine step on every pass
(about 13,500 calls a minute), although the step returns unchanged until the work is due. The
expedition pass now skips that call while the work is not due, the order is not filled and the
wing's instanced site is still live. Wings at one system and ore share one site list per pass;
a real mine call drops the list, so an emptied or expired site is still seen on the same pass.
The tick-profile sections `livingUniverse.expeditions.mine.duration` and `.siteLook` time the
remaining per-pass checks. `EVEJS_LU_LOWSEC_MINE_GATE=0` (test and rollback only) hands every
working wing to the mine step each pass, as before.

### Planning slices and checkpoint pauses, measured 2026-09-17

A live 22.6-second CPU profile put 26.45% of self time in rebuilding territory
indexes, 10.31% in hosting scans, and 13.55% in Windows path joins. Lazy indexes
still did whole-world work when each stock question created a fresh accessor.

Ordinary corporation/base queries now inspect only the relevant rows. Industry
uses a read-only authorization snapshot between cooperative yields; freight
candidate filtering shares one per flight after its yield. Those snapshots
memoize requested hosting triples and station authorizations, not stock
quantities. They must never authorize writes or survive an await. Ordinary
accessors continue to observe in-place revocations immediately.

Industry refreshes the snapshot at each checkpoint and checks its budget every
16 candidate or priority-stock rows. Regional freight planning treats a valid
empty result as cached until expiry or explicit invalidation. Station-policy
dependencies load lazily once instead of resolving paths for every route.

Using a captured audit with 61 industrial stations and 10,970 permissions,
16,000 stock queries in 100 synchronous batches fell from a median 1,150.68 ms
to 12.72 ms across five replay rounds. This measures the repeated lookup path,
not an equivalent improvement in total tick latency. The deterministic tests
count visited bases and permissions and exercise snapshot refresh at the real
industry/freight callers:

```bash
node --test server/tests/planningLookupWork.test.js server/tests/livingFactionLogistics.test.js
```

SQLite checkpoint pauses are separate from planning CPU. The
[background checkpoint policy](SQLITE-WRITE-DIAGNOSTICS.md#background-wal-checkpoints)
keeps checkpoint I/O off the gameplay thread and records its duration. The live
server still needs validation after installing both changes and restarting.

### Escort upkeep and the due queue, measured 2026-09-15

One territory lookup rebuilt the station-hosting permission set even when the
caller only asked for a corporation or base. The captured plan held 25
corporations, 245 bases and 10,970 hosting permissions. Repeating that allocation
per flight consumed the due-flight budget and slowed escort upkeep.

Corporation and base lookups now leave hosting permissions alone. A hosting
check scans for its exact corporation, station and station-owner triple without
building every other permission's key. It still requires a nonblank authorization
reason and observes a revoked permission on the next call.

A disposable replay used 1,458 saved flights, initially carrying 36 escort
assignments and 67 mission journeys. After one warmup escort sweep, it advanced
180 one-second scheduler passes with an escort sweep every ten seconds. The
scheduler kept its 8 ms budget and 64-flight limit throughout:

- Original lookup: 846 due-flight visits, 180 deferred passes, oldest overdue
  flight 1,149 seconds behind; 18 escort sweeps took 1,753 ms total.
- Corrected lookup: 2,875 due-flight visits, 37 deferred passes, nothing overdue
  at the end; the same 18 escort sweeps took 120 ms total.

CPU sampling before the change put the territory index builder at the top of
the warm replay. The fast regression checks also fail deterministically on the
original implementation: escort upkeep reads 11,000 irrelevant authorization
reasons, and those reads exhaust a controlled scheduler clock after one of 40
due flights. Both pass after the change. Hosting tests separately check exact
identity, numeric string IDs, missing reasons, duplicates and revocation.

These are fixture measurements against `67ba6bd`, not a live-server capacity
claim. The replay used a read-only extraction into memory, an isolated writable
test store, static reference data, no player scenes, and simulated economy
responses. It did not copy deployment stock, so it exercises escort withdrawal
and return as well as scheduled travel; the active-escort unit fixture covers
continued protection. Existing territory-refused routes remain refused. The
first cold sweep still pays reference-data and fitting setup costs and is excluded
from the warm comparison. No population or physical-ship limit was raised.

The earlier overnight recording is not a healthy economy baseline: its market
connection was refused and it ended with 1,371 consecutive failed pulses. Also,
economy stage wall timers include time yielded to unrelated callbacks. Use CPU
sampling and synchronous stall spans to attribute work; a long awaited stage is
not proof that its own code occupied the main thread for that duration.

The repeatable regression command is:

```text
node --test server/tests/livingTerritoryHosting.test.js server/tests/livingProtection.test.js server/tests/livingUniverseFlightScheduler.test.js
```

### Earlier measured costs

Eight costs have been chased through this tick. **Not one was the simulation being asked to do too
much.** Every one was a general-purpose routine called from a hot path that needed a fraction of
what it computed — or, in the newest three, work whose entire output nothing read:

| What it looked like | What it was | Cost |
| --- | --- | --- |
| Movement could not scale past 200 hulls | Plan currency re-scanned every entity, per entity | 353 ms → 74 ms at 400 hulls |
| Holding a target lock was expensive | Range re-check ran the full lag-compensation projection of the whole grid | 40 ms → 4.5 ms |
| Firing a gun was expensive | Finding one charge deep-cloned the entire `npcCargo` table | 1.88 ms → 0.20 ms per shot |
| Dying was expensive | Naming a wreck ran the **chat** fuzzy resolver, Levenshtein over the whole registry | to 0.0002 ms |
| NPC hulls cost 101 ms of AI | Each think switched the tank on and twelve lines later switched it off | −69% of think time |
| Moving a fleet could not be made cheaper | Every hull was integrated **twice**, the second time to fill a log that is off | 45.3 s → 1.16 s of the fight profile |
| Firing a gun was still expensive | Finding which ammo a launcher takes built the module's entire attribute map | 7.8 s → 0.20 s |
| Deciding what a pilot can see cost 10% of the server | One entity asked fifteen times, rebuilding the same list each time | 40.9 s → 7.3 s |

The last three are the 2026-08-25 afternoon round, and together they took the average scene tick
from **112 ms to 51 ms** on the same grid. All three are confirmed against a live fight, and one of
them — the fitting work — **fixed its leaves without moving its caller**, which is recorded in full
at [What the fight profile said afterwards](#what-the-fight-profile-said-afterwards-the-tick-is-half-what-it-was).
Read that before quoting any number here.

The lesson has now cost six wrong guesses: **profile before believing a story about the tick, and
when a per-unit cost looks one to two orders of magnitude too large for the work it describes, it
is a defect and not a budget.** A plausible mechanism is not evidence.

This also settles a question that keeps coming back — whether NPCs should stop running real
modules, ammo and target locks and play by cheaper rules. Three of those were measured, and all
three were defects in shared code that **player ships were paying too**. Abstracting the NPCs would
have hidden all three and fixed none.

## Measured 2026-08-25, morning: the same fight costs 112 ms, and one function owns what is left

> **Superseded by [the afternoon round](#what-the-fight-profile-said-afterwards-the-tick-is-half-what-it-was),
> which took the same fight to 51 ms.** Kept because the split it takes below is still the right
> method, and because its per-call weapon numbers are the baseline the afternoon round is measured
> against.

Same grid as every live number below — system 30000197, 165 entities, one player session — so this
is like-for-like:

| | Average scene tick | p95 |
| --- | ---: | ---: |
| 06:10 | 184.2 ms | 312.1 ms |
| 07:20 | **111.8 ms** | **173.2 ms** |

`mv.targetLocks` went **40 ms → 4.5 ms** and dropped from first place to sixth. The tick is still
over its 100 ms budget, and the leaderboard has changed shape completely:

| Section | ms/tick |
| --- | ---: |
| `mv.bubbles` | 24.3 |
| **uninstrumented inline work** | **~32** |
| `mv.entityLoop` | 21.0 |
| `npc` (all AI) | 20.5 |
| ↳ `npc.think.combat.modules.weapons` | 9.4 |
| `mv.targetLocks` | 4.5 |

### `syncNpcWeapons` is the last named cost, and it is not the enumeration

It lives in `space/npc/npcModuleLanes.js`, reached as `lanes.weapons` from `npcCombatExecution.js`.

Splitting `npc.think.combat.modules` six ways answered it in one fight, with a 20:1 margin:

| Pass | ms per sync performed |
| --- | ---: |
| `weapons` | **25.2** |
| ↳ `weapons.enumerate` | 0.38 |
| `deactivate` | 0.63 |
| `hostile` | 0.34 |
| `assistance` | 0.12 |
| `self` | 0.06 |
| `capital` | 0.006 |

Weapon maintenance runs on only ~45% of thinks (37–53 calls per 100 ticks against 108–123 thinks)
and still dominates, so **this is the sync body, not the cadence** — raising
`NPC_WEAPON_MAINTENANCE_MS` would treat the symptom. `getNpcWeaponModules` is exonerated at 1.5% of
its parent.

#### One call to `activateGenericModule` costs 13–49 ms

Split one level further and measured over ten blocks, the answer is **not** the range estimate that
looked so much like the wreck resolver and the lock projection:

| Row | ms per call |
| --- | ---: |
| `weapons.activate` | **28.2** (13–49 across blocks) |
| `weapons.range` | 1.09 |
| `weapons.enumerate` | 0.35 |

`weapons.activate` is 88–97% of the sync in every block, and its call count equals the sync count in
9 of 10 — weapon banks collapse a hull's turrets to one master module, so this is **one
`scene.activateGenericModule` invocation costing 13–49 ms**, the single most expensive operation
found anywhere in this tick.

`estimateNpcWeaponEffectiveRange` really does build a full dogma weapon snapshot to read two numbers
off it, exactly as suspected, and it really is uncached — and it costs 1 ms. The pattern held four
times and did not hold the fifth. Measure.

**`activateGenericModule` is the path a player clicking a gun takes too**, so this one is not an NPC
problem at all.

One row still unexplained: `modules.self` runs 0.06 ms/call in some blocks and 1.5–7.2 ms/call in
others, on a near-constant call count. Something makes it intermittently expensive.

### Reading the profile

`EVEJS_TICK_PROFILE=1` (cadence `EVEJS_TICK_PROFILE_EVERY`, default 100 ticks) writes
`[TickProfile]` blocks to `server/logs/server.log`. It has a known memory leak: leave it off for
long runs and memory measurements.

- **Nested rows print with `↳` and are already counted inside their parent.** Only unnested rows
  sum to the tick. `mv.*` rows are top-level despite the dot, because no bare `mv` section exists.
- **`ms/call` is printed** — no more dividing by the call count by hand.
- **`other(uninstrumented)` is honest now** and may go negative; it used to floor at `0.000` and
  hide ~32 ms. `mv.prologue`, `mv.prologue.subwarpPlan` and `mv.planRefresh` name the largest span
  it used to swallow.
- **Compare windows at matched entity counts only**, from
  `_local/runtime-performance/runtime-performance-<date>.jsonl` (`scenes[].dynamicEntities`). A
  fight's own ramp will otherwise read as a regression.
- **Verbose debug off, and it is worth more than it sounds.** `logLevel: 2` cost about **40% of the
  tick** in a measured fight — 88.7 ms against 51.3 ms on the same grid. Almost none of that is
  writing logs: `logNpcCombatDebug` and `logMovementDebug` together were 0.8% of that capture. The
  cost is diagnostics being *built* for a channel that then discards them, which is why
  `applyCarbonAcceleration` now checks the channel before doing any of it.

### When the tick stalls for seconds

For opt-in timing of every destroyed ship, plus short CPU captures after combat
stalls, see [kill diagnostics](KILL-DIAGNOSTICS.md). Both switches default off;
the ordinary stall watch below remains enabled by default.

`TickProfile` labels telemetry capture and TiDi autoscaling as **after tick** work. Their
milliseconds remain visible, but they have no percentage of the simulation tick and do not
reduce its uninstrumented remainder: the runtime measures the end of that tick before running
them. The `livingUniverse:prepare`, `livingUniverse` and `livingUniverse:finalize` rows are
separate phases and all count toward the simulation total.

Protection's ten-second sweep now exposes dispatch, candidate selection, availability, power
and parking spans under `livingProtection`. Availability and power are checked once per flight
within that synchronous sweep; journey reservations still take effect immediately, and the
next sweep reads fresh stock and health. A 512-guard, 64-miner regression fixture reduced
availability checks from 8,072 to 512 and power estimates from 8,648 to 512 without double
booking an escort.

A disposable replay using 512 stock-backed Caracal guards and 16 Tayra haulers with distress
reports measured the first sweep at about **309 ms before, 59 ms after** (2026-09-08, baseline
`b2c0861`). Subsequent sweeps with arrived escorts fell from about 16 ms to 0.7–1.5 ms by skipping
parking checks for guards already held by a journey. These
are fixture measurements, not a claim about the running player's world. Chat also coalesces
outbound bytes and waits for each socket's outstanding write acknowledgement before submitting
more: a burst of 300 writes no longer consumes 300 authority queue slots. Pending bytes precede
stream end and are discarded when the connection's generation closes.

The profile above averages a 100-tick window, which is the wrong instrument for a freeze: one
four-second tick among a hundred normal ones is a number in a mean, not an event with a cause. The
**stall watch** (`server/src/space/tickStallWatch.js`) is the right one. It is **on by default** —
a stall that needs a flag turned on to be seen is a stall nobody catches, because they arrive
minutes apart on a normally loaded server and there is no repro to run under a profiler.

Any tick over `EVEJS_TICK_STALL_MS` (default 1000) writes one `[TickStall]` block to
`server/logs/server.log` naming, largest first:

- **the top-level sections inside it**, with `scene:<systemID>` as one frame so the per-NPC lanes
  underneath are not counted a second time beside it;
- **`unattributed to any section`** — tick time no section wraps. A large figure here *is* the
  finding: the cost is in `tick()` code nothing measures, and the next move is to wrap it;
- **synchronous main-thread blocking**, by primitive, from `utils/mainThreadBlockLedger.js`. This
  is the one cost no other instrument in the tree can see: a `flushTableSync` waits on the
  persistence worker with `Atomics.wait`, or runs sqlite on the main connection, and the tick it
  interrupts simply loses that time. A drain nested inside a flush counts once;
- **garbage collection inside the tick**, intersected exactly against the tick window — the GC
  observer's `startTime` is on the same `performance.now()` clock the tick measures itself with.

The last ten stall reports also ride in `_local/runtime-performance/latest.json` under
`runtimeTick.stalls`, with cumulative blocking under `process.mainThreadBlocking`, so a freeze can
be read after the fact without having kept the log.

Each 10 s snapshot also carries `runtimeTick.outsideTick`, the blocking since the previous
snapshot (it is taken before the snapshot is built, so the snapshot's own reads count in the next
one):

- `top3` and `blockers`: the biggest outer blocking labels (`gameStore.flushTimer:<table>`,
  `gameStore.flushTableSync:<table>`, `persistence.*`), each with `calls`, `totalMs` and
  `maximumMs`;
- `phases`: save phases per table (`diff:<table>`, `journal INSERT:<table>`, `COMMIT:<table>`,
  `wait-for-worker:<table>`, `waitDirect:<table>`);
  `top3Phases` is the biggest three of them (they sit inside the blockers, so never add the two);
- `rows`: per table, how many rows the flush diffs re-serialised on the game thread
  (`serializedRows`, `serializedBytes`, their per-flush maximum, and `fullFlushes`, the whole-table
  diffs);
- `syncCallers`: for every `flushTableSync`, the first code site outside `gameStore/` that asked
  for it (`table`, `site` as `file.js:line`, `calls`, `totalMs`, `maximumMs`). A call under 1 ms
  reads no stack and is counted under site `fast`.

Each list holds at most 12 entries, largest first.

#### Synchronous save fences

A synchronous `npcRuntimeState` save fence can stop the game thread for seconds when the disk is
locked. Such a fence is a `flushDurably(...)` call without a literal `{ queue: true }` (no options,
or options such as a bounded `syncWaitMs`), a `persistStateDurably(...)` checkpoint, or an economy
`persistState(..., { durable: true })`.
[npcRuntimeSyncFenceCensus.test.js](../server/tests/npcRuntimeSyncFenceCensus.test.js) lists
them per file with the reason each stays synchronous (b23 D1.3), so a new one fails the fast lane.

In-play sites:

- known-space ice checkpoints
- alliance-defence strategy save
- mining-mission ice release
- retirement custody ports
- economy pulse checkpoints

The rest run only at boot, shutdown, migration, reset or from an admin command.

A site can move off the game thread only if its caller resumes from a pending result. It keeps the
pending flush and its journal epoch, and on retry waits for the epoch rather than staging the rows
again. `miningSiteFence` is the model. Re-staging on every retry keeps a busy table dirty forever,
so the save never completes. That is why the custody ports stay synchronous.
The value kept is `getTableJournalMark(table)` (batches taken, the one still in flight included),
read before the handoff; the retry waits until `getTableJournalEpoch(table)` passes it. Keeping the
epoch itself let the ack of an older in-flight batch of the same table, taken before the caller's
writes, pass it (direct lane, b22 A2 to b24; fixed in b24).
`runtimeTick.outsideTick.syncCallers` shows which sites fire in a live run. A row for a slow call
(1 ms or more) also has `via`: up to six frames above the site, nearest first, and each path is its
own row. A shared wrapper such as `livingUniverseState.js` (`flushDurably`'s synchronous fallback,
reached from about forty checkpoints) therefore splits into the checkpoints that reached it. The
retirement checkpoint's fence also carries `caller=lu.checkpoint` in the slow-wait warning.

Economy checkpoints (b24) each carry their own caller label (`economy.home-work`,
`economy.industry-grant`, `economy.replacement-restock`, ...) instead of the shared
`economy.checkpoint-438`. Two of them, both resumable, opt into the shared tick wait budget with
`boundedWait` (`persistenceTickSyncWaitMs`, default 250 ms): a wait that runs out returns pending,
which they already handled at the 5 s cap, so nothing is reported durable early. Callers that
ignore the result, custody, startup and shutdown fences keep the 5 s fence.
`EVEJS_ECONOMY_BOUNDED_FENCE=0` puts the two back on it.
A bounded checkpoint whose save is still queued throws a pending error: the stage resumes on the next
pass and does not count as STALLED or a failed pulse. Once a minute per caller it logs `[LivingEconomy]
checkpoint <caller> is waiting for the save queue (pending, resumes on the next pass)`.
The corporation stock custody fence (resource and deployment transactions) is labelled
`stock.custody` and keeps the 5 s fence: those transactions roll back on a throw, so a shorter wait
would roll back batches that still commit later.

One deadline per sync fence (b25). On the direct lane a default sync fence (no `syncWaitMs`) waits
twice: first for the table's batch already in flight, then for its own. Each wait gets its own 5 s,
so one fence can hold the game thread about 10 s. A disk stall in the b24 R3 run did this:
1.4 s + 5 s = 6.4 s. For the allow-listed LU tick-path callers both waits now share one 5 s
deadline. A wait that runs out is still timed out and busy: the batch stays queued, its rows land
with the next save, and nothing is reported durable early. The allow-list
(`SYNC_FENCE_ONE_DEADLINE_CALLERS` in `server/src/gameStore/index.js`) holds only
`economy.checkpoint-438`: the faction freight checkpoint (`livingFactionLogistics.js` `checkpoint`)
and the unlabelled economy checkpoints that share that label (`livingEconomyRuntime.js`
`fenceEconomyState`) plus the salvage checkpoint (`livingSalvageFleet.js`), which treat a timed-out
fence as pending, only report it, or retry the item with token-keyed credits. Every other fence
keeps 5 s per wait: all stock EveJS callers (for example the wreck abandon, move and owner fences in
`nativeNpcStore.js`, which roll back on a failed fence), `stock.custody`, `lu.checkpoint` and the
source-journal fences. For them a slow success must not become a timeout that rolls back a batch
which then still commits. Opted-in fences keep their `syncWaitMs` budget and the shutdown flush keeps
5 s per wait. The limit is per table: `flushTablesSync` fences each table on its own. This is a lag
fix like the b24 ones, not new gameplay, so it is on by default. Rollback: `EVEJS_SYNC_FENCE_ONE_DEADLINE=0`.
A faction freight checkpoint whose fence only timed out is now pending, not STALLED. It goes through
the economy's `checkpointOrThrow`, and the job runs that step again on the next pass.

#### Budgeted mining diff (b24)

A debounce save of `miningRuntimeState` re-serialises every rock row a write touched. In the b23
soak that was about 290 rows (2.9 MB) per save, 245 ms routinely and 676 ms at worst, all on the
game thread. The diff now runs as a cursor:

- Each debounce turn serialises at most `EVEJS_BUDGETED_DIFF_SLICE_BYTES` of rows (default 128 KB
  since b25; 256 KB measured 30-35 ms per slice on the b24 test host), then yields; the next slice runs on the next event-loop turn.
- b29 T3a: a slice also stops at a time budget, `EVEJS_BUDGETED_DIFF_SLICE_MS` (default 8 ms, at least one row per
  slice; 0 turns the time cap off). Bytes did not bound time: at 10k (S10k S0, 6 h) 78 ten-second windows had a diff
  over 250 ms, worst 1,083 ms, because an emptied 32-rock row counted 64 bytes yet scanned its whole system. A cursor
  that has had `EVEJS_BUDGETED_DIFF_MAX_TURNS` slices (default 400; writes keep re-queuing rows) finishes in that turn
  (`flushStats.budgetedTurnBound`), so a capped slice delays a save but never stops it. Forced flushes (sync, durable
  handoff, shutdown) ignore both budgets, as before. Both knobs are for tests and rollback only.
- The rows are committed as **one batch** when the cursor ends. A crash between slices leaves the
  last durable state; nothing is ever committed in parts.
- A row written or removed while the cursor is open is diffed again before the commit, so the batch
  carries its latest value. A root write (whole-table replace) drops the cursor and the next save
  is the whole-table diff, as before.
- `flushTableSync`, a durable handoff (`flushTableAsync`), `flushDurably` and the shutdown flush
  finish an open cursor in their own turn: one batch, never two cursors.
- b25: a `flushTableAsync(table, { budgeted: true })` caller spends one slice and gets
  `pendingDirty: true`. The mining baseline handoff and the moon-belt fence pass it: both already
  treat a pending answer as "retry later". In the b24 R1 hour these handoffs, not the debounce,
  were 66 of the 70 mining diff windows over 30 ms (about 240 ms for 2.8 MB each).
  With `EVEJS_DURABLE_FENCE_QUEUE=0` a baseline handoff larger than one slice is no longer journaled
  at once either: it answers pending and the debounce slices commit it.
- b26: the b25 RUN 2 hour still showed `gameStore.flushTable:miningRuntimeState` at p95 268 ms. The
  last unbudgeted handoff was the off-grid mining cargo-debit fence (`virtualMiningTransactions`
  `flushDurably`), which finished the cursor the other two left open. It passes `budgeted` now and
  already retried `DURABLE_FLUSH_PENDING`, so a duty completion can wait for the cursor's slices.
  `fullDiffs.miningRuntimeState` in the `[PersistenceSummary]` stop line was 0 in that run, so no
  root write bypassed the cursor. A handoff of 1 ms or more now names its caller in the telemetry
  `syncCallers` list, with the site marked `async`.
- Moon belts: a pending fence is logged as one summary line a minute, "moon belts waiting for a
  mining save: N belt(s), M wait(s)". Other moon belt reasons keep one line per belt per 5 minutes.
- Known gap: a cache object changed in place, without `write()`, after its slice is not re-diffed.
  A partial diff never saw such changes either; the test lanes' lost-write detector checks every
  slice.
- Cost when idle: one integer check per write and per debounce timer.

`EVEJS_BUDGETED_DIFF=0` restores the one-shot diff. Rock-row cutting (`rowSubsplit.chunkOf`) scanned
the whole system per rock row; since b29 (T3a) a diff pass buckets a system's rocks once
(`rowSubsplit.withChunkMemo`; the cursor keeps the buckets across slices until the next `write()` or `remove()` on
the table), and a whole-system or whole-field write resolves its rows from a saved-chunk index kept with the flush
baseline instead of scanning every saved row once per system (`EVEJS_ROWSPLIT_CHUNK_INDEX=0` goes back to the scan).
The index size is the M5 holder `gameStore.savedChunkIndex` (`prefixes`, `keys`) in the runtime-performance rows.
[t3BudgetedDiffTimeCap.test.js](../server/tests/t3BudgetedDiffTimeCap.test.js) proves byte-identical rows against the
one-shot diff for a whole-system rewrite, a belt re-key and a clear.
[b24BudgetedMiningDiff.test.js](../server/tests/b24BudgetedMiningDiff.test.js).
[b24SyncFenceSites.test.js](../server/tests/b24EconomyBoundedFence.test.js) lists the bounded callers.

`runtimeTick.outsideTick.saveQueue` (b24) says why a fence waited. It is read once per 10 s
window and costs a few counters per batch, nothing per row:

- `depth`, `bytes`, `oldestAgeMs`: what waits for the persistence worker at capture time.
- `peakDepth`, `peakBytes`: the most it held during the window.
- `acks`, `ackMsAvg`, `ackMsMax`: submit to acknowledgement per batch (queue wait plus commit).
- `commits`, `commitMsAvg`, `commitMsMax`: the worker's own transaction time per batch.

A long wait with a short `commitMsMax` means a deep queue or a locked disk, not a slow save. Every
`[DATABASE] sync fence on ...` warning ends with the same queue (`queue N batches/M MB, oldest X
ms`). Since #430 (b31) it first names what the fence waited behind, read when the wait started
(`waited for <table> N rows/M MB, K batch(es) ahead (M MB, oldest X ms)`): the end-of-wait queue is often
empty by then. The resumable tick checkpoints (faction freight `economy.faction-freight`, the Curse and pirate
home deposit ledgers `lu.checkpoint-bounded`) wait from the shared 250 ms budget; one that runs out is a wait,
retried next pass, never a rollback (`EVEJS_LU_BOUNDED_CHECKPOINT=0`, `EVEJS_ECONOMY_BOUNDED_FENCE=0` go back). A fence in the scheduler or wallet helper process says so ("blocked the scheduler helper
process (not the game thread)"): those processes have their own store, so their fences never stop
the tick. The scheduler's own fences carry `caller=scheduler.commit` or `caller=scheduler.remove`.

Set `EVEJS_TICK_STALL_WATCH=0` to switch it off. It costs one `performance.now()` pair per
top-level section per tick — roughly thirty — and nothing inside them on an ordinary tick.

**A stall arms deep timing.** For `EVEJS_TICK_STALL_DEEP_TICKS` ticks afterwards (default 900,
about 90 s) nested frames are timed too, and the next stall inside that span prints them as `↳`
rows under its worst section. These stalls recur about once a minute, so in practice the *second*
report is the one that answers "which part of it". The cost is paid only after a stall has already
happened; `EVEJS_TICK_STALL_DEEP_TICKS=0` disables it and `-1` keeps deep timing on all the time.
Measured cost of continuous deep timing: about 300 µs/tick with 5,000 nested calls and about
1,200 µs/tick with 20,000, so it is not on by default. A gap of a second or more between ticks
is reported as `[TickGap]`, naming the save phase (diff, journal INSERT, COMMIT, worker wait) or
timer that held the thread when known.

### Naming the timer behind a gap

A four-day run wrote about 11,500 `[TickGap]` lines that ended `no recorded save or timer; cause
unknown`: one gap of 2.0 to 2.2 s in every minute, and for hours a gap of 1 to 2.5 s every five
seconds. The ledger could not name them because it only heard from saves. A repeating job that
computes for two seconds blocks the game just as a save does, and reported nothing.

A repeating timer can now report itself:

```js
setInterval(mainThreadBlockLedger.wrapTimer("estate.projectScheduler", callback), intervalMs);
```

A wrapped run costs two clock reads. It is recorded only when it held the thread for 250 ms or
longer (`SLOW_TIMER_MS`), and it never writes a log line of its own. Code that already times its
own run calls `noteTimerRun(label, startedAtPerfMs, durationMs)` instead. When a gap is reported,
the line names what was slow inside it:

```
[TickGap] event loop between space ticks took 2100.0 ms (interval overrun 2000.0 ms); slow timers: estate.projectScheduler 2041.3 ms × 1
[TickGap] event loop between space ticks took 2100.0 ms (interval overrun 2000.0 ms); garbage collection 1900.0 ms across 1 pause (largest 1900.0 ms)
```

Read it like this:

- **`slow timers:` with a name.** That job held the game for that long. Look there.
- **A save label first, then `slow timers:`.** The save ran inside the job. The save's time is
  part of the job's time, not extra.
- **`garbage collection`.** Node stopped the game to free memory between two ticks. The cause is
  whatever allocates in bursts, not the code that happened to be running.
- **Still `cause unknown`.** No save, no wrapped job and no collection was slow. The cause is
  something not wrapped yet, or the machine itself.

Slow runs are also totalled since startup in `_local/runtime-performance/latest.json` under
`process.mainThreadBlocking.slowTimers` (calls, total and longest run per label). A run between
250 ms and the gap threshold shows there even though it writes no gap line.

Only the part of an `async` callback before its first `await` is measured. That is the part
that blocks in one piece; work after an `await` runs in a later turn and is not attributed.

Labels in use:

| Label | Period | What it is |
| --- | --- | --- |
| `estate.projectScheduler` | 60 s | Family estate project reconcile |
| `mining.moonBeltClock` | 60 s | Moon belt clock checkpoint |
| `webGateway.sessionSweep` | 60 s | Idle browser session sweep |
| `killProfile.summary` | 60 s | Kill diagnostics summary (only when switched on) |
| `miningMissions.tick` | 5 s | Mining mission tick and demand pump |
| `phantomBids.tick` | 5 s | Phantom buy order tick |
| `allianceAi.pulse`, `allianceAi.recall` | 5 s | Alliance war brain, or its stand-down |
| `fightLoss.sweep` | 5 s | Off-grid fight loss sweep |
| `playerCorpOps.squadPoll` | 5 s | Player corporation squad poll |
| `liveEvents.scheduler` | 5 s | Live event scheduler |
| `industrialHirelings.pass` | 5 s | Hired crew scheduler pass |
| `luMonitor.request` | panel polls every 5 s | One LU Monitor read on the game thread |
| `runtimePerformance.capture` | 10 s | Building and writing the performance snapshot |
| `scheduler.job:<type>` | when due | A durable scheduler job handler |

When you add a repeating job on the game thread with a period of a minute or less, wrap it and
label it `<feature>.<job>`.

### What the first live run said (2026-09-03, 25 minutes, one player at Jita)

Fifteen `[TickStall]` blocks. **Garbage collection was 0.0 ms in all fifteen** — the archaeology
below was right. Two distinct faults, and neither was any of the four hypotheses on the ticket:

1. **The recurring stall is `livingUniverse`'s own pass**, 1.0–4.1 s in a *single* call, once a
   minute or so, with no blocking, no GC, and a scene doing 18–28 ms beside it. Pure synchronous
   CPU inside one module. Which part of it is what the deep window now answers.
2. **Startup spends 1.8 s in 256 synchronous flushes of one table.** The tick at 08:10:33 (interval
   45 s, 0 scenes — the boot tick) blocked in `gameStore.flushTableSync:miningRuntimeState` 256
   times. `livingUniverseRuntime.js:initialize` loops every active mining route and each
   `ensurePersisted*Baselines` flushes the whole table synchronously. Startup-only, but 256 is also
   exactly the size of the ledger's old ring, so the true count was higher — which is how the
   instrument found a bug in itself.

That second finding is why the ledger has **no minimum duration**. Its first version skipped calls
under a millisecond as noise; death by a thousand cuts is precisely the shape it exists to catch.
On the next run the same boot tick reported the true figure: **912.8 ms across 281 calls**.

### The second run: `livingUniverse` had nothing inside it to time

The deep window fired and printed nested rows — and every one of them belonged to `scene:30000142`
(`npc` 5.4 ms, `crimewatch`, `mining`, all near zero). **`livingUniverse` wrapped none of its own
phases**, so a 2,043.9 ms row had nothing underneath it. Deep timing cannot invent instrumentation
that was never written.

`runPopulation` now sections its three phases and the flight pass its two lanes:

| Section | What it is |
| --- | --- |
| `livingUniverse.flights.observed` | The player-observed lane. Unbudgeted when this was written; since #18 (7 Dec 2026) it is held to `livingUniverseObservedFlightBudgetMs` (10 ms per pass), nearest a player first, the rest carried to the next pass. |
| `livingUniverse.flights.due` | The deadline queue, under `livingUniverseSchedulerBudgetMs`. |
| `livingUniverse.hostility` | `syncHostilityPostures` — **had no clock at all**, sitting in the gap between the flight clock and the pilot clock. A pass could spend seconds here with every recorded metric looking normal. |
| `livingUniverse.pilotPresence` | `syncPilotPresence`. |

`schedulerMetrics.lastHostilitySyncMs` is new for the same reason, and
`server/tests/livingUniverseFlightScheduler.test.js` pins all five names — a section deleted in a
later refactor takes the next freeze's explanation with it.

**The scale of the pass is worth stating plainly.** `[TickProfile]` on the same run:
`livingUniverse` is **11 calls per 100 ticks** — throttled to about 1 Hz — costing **194–266 ms per
call**, which is 72–78% of all tick work, with the whole scene simulation at 6 ms/tick beside it.
The multi-second freezes are the tail of that distribution, not a separate fault.

### The third run: it is the player-observed flight lane

With the phases named, the answer arrived on the next restart and is unambiguous:

| Tick | `livingUniverse.flights.observed` | `livingUniverse.flights.due` |
| --- | --- | --- |
| 3632.1 ms | **3588.2 ms** | 17.9 ms |
| 1482.7 ms | **1435.7 ms** | 15.0 ms |
| 1469.4 ms | **1265.6 ms** | 16.2 ms |

And in steady state, from `[TickProfile]`: `livingUniverse.flights.observed` is **55–81% of all
tick work**, at 104–125 ms per call against the budgeted due lane's 4–18 ms. The unbudgeted lane is
twenty to eighty times the budgeted one.

**This is the lane that was dead until 2026-09-03.** `listObservedFlightIDs` matched nothing at all
because it read the scene registry's key as a system ID; fixing that turned the lane on for the
first time since it was ported in on 2026-08-21. It went from costing nothing to costing more than
everything else combined, and the freeze is that lane's tail.

**But the median pass is 9 ms.** 1,263 passes, `lastFlightWorkMs` 9.2 ms, ~8 flights processed and
~87 skipped per pass, against a `maxPassDurationMs` of 3,616.8 ms. A 400× spread across passes that
look alike is one *flight* doing something the others are not, not a loop that is merely too long.
So the lane now times each flight individually and keeps the worst one whole —
`schedulerMetrics.slowestObservedFlight` carries the flight id, family, both ends of the phase
transition, route, system and duration, and anything over 250 ms logs a
`[LivingUniverse] observed flight ...` line as it happens.

### The fourth run: one flight, and it is materialisation

```
[LivingUniverse] observed flight living_flight_2175 took 2598.1 ms
  (family=police phase=gate_arrival route=jita_niyabainen materialized=true system=30000142)
```

`livingUniverse.flights.observed` held 2598.7 ms of that 2615.3 ms tick. **One flight was the whole
freeze.** `gate_arrival` is set by `spawnGateArrival`, so the flight materialised on that tick —
the one thing an observed-lane tick does that is not arithmetic. Its three steps are now sectioned
(`livingUniverse.materialize.origin` / `.spawn` / `.ingress`) so the next stall says which.

**`findSafeWarpOriginAnchor` looks guilty and is not.** It reads as a brute-force 3D grid search,
but `DEFAULT_STEP_METERS` is half an AU across a one-AU range: roughly three distances by twenty
directions by anchor count. Bounded and small. Do not re-chase it.

### The fifth run: it is `spawnAtAnchor`, and it scales with hulls

| Section | Worst single call | In a 100-tick window |
| --- | --- | --- |
| `livingUniverse.materialize.spawn` | **3722.8 ms** | 3 calls at **1947.3 ms/call**, 78.8% of tick work |
| `livingUniverse.materialize.origin` | 8.4 ms | 0.2–8.4 ms/call |
| `livingUniverse.materialize.ingress` | — | never appeared |

The slow spawns **scale with hull count**: the police family is a three-ship wing and cost
3725.4 ms; a single-hull hauler cost 1284.3 ms. About 1.2 s per hull, on two different families.

**But the same function is 2–60 ms in ordinary windows** — ten windows ran 2.2 to 64 ms/call. One
hull costs ~10 ms most of the time and ~1,200 ms sometimes, and the same flight hit the slow path
twice, so it is not a one-off cold cache. The path is
`spawnAtAnchor` → `npcService.spawnNpcGroupInSystem` → `nativeNpcService.spawnNativeNpcGroupInSystem`.

That hundredfold spread inside one function is the open question, and the tracker carries it:
`2026-09-03-the-observed-flight-lane-is-most-of-the-server`. The 3 September reading was that the
observed lane needed no budget — materialisation owns the spikes, so the responsiveness trade-off
did not arise. On 7 December 2026 the owner still ordered the lane time-budgeted (#18): a
pathological spawn is a separate item (#16), but the lane's steady-state cost (55–81% of tick work
at 104–125 ms per call) is not a spike and nothing bounded it. `livingUniverseObservedFlightBudgetMs`
(10 ms per pass) now holds it; the flights nearest a player tick first and the rest are carried to
the next pass, oldest first, so the lane loses no work and hides no pilot. Budget 0 restores the
uncapped lane.

**`runtimeTick.outsideTickMs` reads against the target, not against zero.** On a 100 ms timer with
an 18 ms tick it sits near 82 ms on a completely idle process, because most of the gap is the timer
waiting. The figure that means something is `intervalMs.average` minus `targetMs`; `outsideTickMs`
then apportions that overrun between tick and not-tick. Measured 2026-09-03, 51 steady-state
snapshots after the flight-scheduler and observed-lane fixes: interval 111.7 ms, tick work 18.2 ms,
outside 94.1 ms, event-loop utilisation 21%, 22% of one core. The half-rate simulation clock
recorded earlier that day — interval 196.9 ms — is gone; it was measured before those fixes landed.

**GC is not the answer, and this was checked rather than assumed.** Across 373 telemetry snapshots
on 2026-09-03, the largest GC pause of the day was 473 ms, and the ten-second windows containing
the four-second ticks held only 200–280 ms of GC between them. In the same day's data 43 windows
carried a tick of a second or more, arriving 20 s to 7 min apart, at 0.8–8.8 s — and the big ones
had a scene maximum of only 34–113 ms, so they are not scene work either. Two obvious answers, both
already dead before the watch runs.

## Measured 2026-08-24: the ceiling was a movement-plan quadratic, and it is fixed

The afternoon of measurement this document asked for happened. NPC thinking is nowhere near the
bottleneck: with 400 hulls in mutual combat in one system, the entire `npc` section costs
**1.6 ms per tick** — under 1% of scene work, with the stock 3-controllers-per-tick budget still
in place. What blew the 100 ms budget was the movement entity loop, at 278 ms per tick with no
players connected.

The cause was an algorithmic defect in stock movement code, not a capacity wall: the per-entity
native-subwarp plan-currency check re-scanned every entity on grid once per entity, every tick —
N² seed comparisons. Only the raw-movement lane (missiles, warping hulls) ever reads the state
that check protects, so it now runs immediately before a raw consumer instead of before every
ship (`server/src/space/runtime.js`, `advanceEntityForActiveSceneTick`;
`server/src/space/destiny/simulation/nativeSubwarp.js`).
(History: the native subwarp module and its test were removed later; the paths in this paragraph no longer exist.)
`server/tests/nativeSubwarpPlanCurrency.test.js` pins movement endpoints bit-exact across the
rework, and `server/scripts/profileFleetTick.js` reproduces every number here headless — no
client, no sessions, game server stopped. The flying half of that profiler is
`server/scripts/flightHarness.js`, which `server/tests/fleetTrajectory.test.js` also drives: the
same fight, printed for a human in one and asserted in the other.

Scene tick work, Jita clone, all hulls in mutual combat, 100 ticks per stage, 20-core Windows 11
host:

| Entities on grid | Before | After |
| ---: | ---: | ---: |
| 50 | 3.5 ms | 1.8 ms |
| 100 | 19 ms | 3.6 ms |
| 200 | 81 ms | 24 ms |
| 400 | 353 ms | 74 ms |

400 hulls in combat now fit the 100 ms tick with a quarter of it to spare. Caveats: NPC-vs-NPC
load shape, and zero broadcast/marshal cost by construction since no sessions are connected —
zero means "not exercised", not "free".

The next ceiling is **visibility, not AI**: at 400 hulls `mv.visibility` is 32.5 ms per tick
(81% of scene work after the fix) and roughly quadruples per doubling — a pairwise scan of its
own. The NPC behaviour budget could be raised substantially before the `npc` section shows up in
a profile at all.

That last sentence is wrong in a live fight. See below.

## Measured 2026-08-24, live: one think costs 38 ms, and the combat phase is all of it

> **Superseded.** Every number here is pre-fix. The 38 ms think, the 25 ms `mv.targetLocks` and the
> "lock validation is 40% of the tick" conclusion were all measured before the lock-sweep, cargo,
> wreck and hardener fixes landed. The section is kept because its *method* was right — it named
> the combat phase and it named the shared body of code — and because the conclusion it reached
> about locks turned out to be a defect rather than a budget. Current numbers are
> [above](#measured-2026-08-25-morning-the-same-fight-costs-112-ms-and-one-function-owns-what-is-left).

A live 65v65 (system 30000197, 165 entities, one player session, Living Universe on) puts NPC cost
thirty times higher than the harness does. The live shape is the one a real fight has.

Steady state is **150–185 ms per tick** against the 100 ms budget. It is stable: cost tracks entity
count and does not degrade over a fight's duration — an apparent drift early on is the engagement
ramp, and it plateaus. Per-entity cost is flat with fleet size, so `a6fd300` did what it set out to
do. The curve is linear; the constant is too big.

| Section | ms/tick | Per call |
| --- | ---: | ---: |
| `npc.behavior` | ~48 | — |
| ↳ `npc.think.combat` | ~46 | **37.2 ms** |
| ↳ `npc.think.movement` | ~1.4 | 1.15 ms |
| ↳ `npc.think.target` | ~0.08 | **0.06 ms** |
| `mv.targetLocks` | ~25 | — |
| `mv.entityLoop` | ~16 | — |
| `mv.bubbles` | ~11 | — |
| `mv.upkeep` | ~0.7 | — |
| `npc.startupRules` | ~0.6 | — |

Three findings:

- **Target selection is not the bottleneck.** At 61 µs it lands on this document's own 50 µs
  estimate. `findNearestCombatTarget` scans every entity on grid and is genuinely cheap. Tested and
  disproved as a suspect; spend your suspicion elsewhere.
- **`npc.think.combat` is ~97% of a think** (`npcBehaviorLoop.js:4549`–`4597`): lock maintenance,
  weapons sync, hostile-module sync. It has not been split further — that is the next measurement.
  The block is a dispatch now: the work itself is in `npcCombatExecution.js` and `npcModuleLanes.js`.
- **The budget cannot contain a think.** It is checked *before* each one and cannot interrupt one in
  progress, so a 38 ms think overshoots the 2 ms wall 19×. Measured rate is **1.23 thinks per tick**,
  which at ~130 controllers is one decision per ship every 13 seconds.

`npc.think.combat` validates target locks through the scene port (`npcCombatExecution.js`, the
`port.validateLocks` call in `execute`) — the same machinery `mv.targetLocks` runs across the whole
grid. **The two largest costs share one body of code**, so one piece of work moves both.

### The headless harness under-measures NPC cost

`profileFleetTick.js` reports `npc` at 1.6 ms for 400 hulls; live it is 48 ms for 165 entities. The
harness runs with no sessions, `EVEJS_SKIP_NPC_STARTUP=1` and Living Universe off, and its NPCs do
not exercise the combat phase the way a real fight does. The cause is not established. Until it is,
**read harness NPC numbers as a floor and take tick-cost decisions from a live fight.** The harness
remains sound for the movement lane, which is what it was built to measure.

**The headless profiler had stopped measuring anything at all, and said so in zeros.** A scene with
no sessions in it sleeps between deadlines (stock `npcSceneActivity.js`, shipped in 0.12.6), and a
headless scene never has a session. Measured 2026-08-27: a 20-hull duel asked for 200 ticks and
**0 of them reached the scene**. Not "some were skipped" — none. Every per-tick cost printed as
`0.000`, and the only non-zero line was the 0.08 ms the runtime spends in its own prologue before
deciding not to tick the scene. Anyone reading that as "20 hulls are nearly free" was reading an
empty measurement.

Two things changed, and they are different fixes:

- **The harness keeps the scene awake.** `flightHarness.js` sets
  `EVEJS_DISABLE_NPC_COLD_SCENE_SLEEP=1`. This is the right default rather than a cheat: a live
  fight always has a session on grid, so a live scene always ticks, and a harness that sleeps is
  the one behaving unlike production. The same 20-hull duel now takes 200 of 200 ticks and reports
  0.78 ms of scene work per tick.
- **The profiler reports the two counts separately, so it cannot lie quietly again.** Every run now
  prints `scene ticks taken N of M requested`, and every per-tick cost below that line is divided
  by N, not M. If something puts the scene back to sleep, the report says so on its own.

Whether the 2026-08-24 numbers above were taken on a fully awake scene is not established — the
sleep existed then and those numbers are non-zero, so it was ticking, but by how much is not
recoverable without rebuilding that tree. Treat them as a record of that day, not as a baseline to
diff against.

### Re-taken 2026-08-27, scene awake, every tick counted

Same harness, same shape as the 2026-08-24 table — Jita clone, all hulls in mutual combat, 100
ticks per stage, `--sweep 50,100,200,400`, same host. Every stage took 100 of 100 scene ticks.

| Entities on grid | 2026-08-24 "after" | 2026-08-27 |
| ---: | ---: | ---: |
| 50 | 1.8 ms | 1.7 ms |
| 100 | 3.6 ms | 3.2 ms |
| 200 | 24 ms | 6.5 ms |
| 400 | 74 ms | 14.9 ms |

**400 hulls now cost 15 ms of the 100 ms budget.** The gain over August 24 is the lock-sweep,
weapon and hardener work that landed since, not this fix — this fix is why the number can be
trusted at all.

The shape has moved with it. `mv.visibility` was the named ceiling at 32.5 ms per tick; it was later
split into `mv.targetLocks` + `mv.upkeep` + `mv.bubbles`, which partition the same span, and those
three now sum to **1.1 ms** at the same 400 hulls. The leaderboard at 400 hulls:

| Section | ms/tick | Share |
| --- | ---: | ---: |
| `mv.prologue.subwarpPlan` | 7.8 | 32% |
| `mv.planRefresh` | 4.4 | 18% |
| `mv.entityLoop` | 1.4 | 6% |
| `mv.targetLocks` | 0.8 | 3% |
| `npc` (all AI) | 0.6 | 3% |
| `mv.bubbles` | 0.3 | 1% |

The subwarp plan is back on top: one detached snapshot of the whole scene per tick, plus the
currency re-check in `mv.planRefresh`, is **half of everything** at 400 hulls and grows faster than
linearly (0.98 → 1.90 → 3.74 → 7.77 ms across the sweep). It is the same function the 2026-08-24
round fixed a quadratic inside; the remaining cost is the snapshot itself. **The harness still
under-measures `npc`** — 0.6 ms here against 20 ms in a live fight — so the caveat above stands
unchanged.

### Profiling a live fight

Moved to [Reading the profile](#reading-the-profile) above. The advice here was written against a
profiler that reported neither per-call cost nor an honest remainder; both are printed now. One
rule survives unchanged and is still the easiest run to waste: **print every row.** The interesting
sections sort to the bottom — `npc.think.target` hid there behind a truncated read.

## There is no on-grid entity cap in stock EveJS

Searched pristine `the stock-0.12.6 tag` for ballpark, bubble, slim-item and NPC-count limits.
None exist. Bubbles are 250 km and the public grid box is 7,864,320 m
(`space/destiny/visibility/constants.js`), and nothing counts ships against either.

The remembered "200" is Living Universe's materialization budget, which is config, not a limit.

| Setting | Play tree | `config/xeve.json` and schema default | Schema max |
| --- | ---: | ---: | ---: |
| `livingUniverseMaxMaterializedPerSystem` | 64 | 128 | 500 |
| `livingUniverseMaxMaterializedGlobal` | 180 | 360 | 2000 |
| `livingUniverseMaterializationsPerTick` | 2 | 6 | 20 |

Play-tree values are in `main/evejs.config.x-eve.json`. Schema and env-var names
are in `server/src/config/schema/xeve.js:964`. LU's shipped play profile documents 180 global and
64 per system, which is the 200 you half-remember.

Two behaviours worth knowing before you tune these:

- `npcPhysicalBudget.js:51` clamps global to `Math.max(perSystem, configuredGlobal)`. Setting
  global below per-system silently raises it instead of erroring.
- The budget is a **reservation ledger**, not a census. It counts what asked permission.

### What the budget actually governs

Only four callers reserve against it:

- `space/npc/ambientTraffic/livingUniverseRuntime.js`
- `space/liveEvents/liveEventOperator.js`
- `space/liveEvents/industrialMiningEventHandler.js`
- `services/industrialHirelings/industrialHirelingRuntime.js`

Player ships, belt rats and dungeon spawns do not reserve. So a 200-player fleet fight was never
capped, and hired crews count against the same 180 as ambient traffic.

## The AI budget is not the ceiling, but it is still a ceiling

`space/npc/npcBehaviorLoop.js:173`:

```js
const NPC_BEHAVIOR_MAX_CONTROLLERS_PER_TICK = 3;
const NPC_BEHAVIOR_TICK_BUDGET_MS = 2;
```

Three NPC decisions per 100 ms tick, per scene, inside a 2 ms wall. The tick budget is 100 ms, so
NPC AI is allotted 2% of it. **This is policy, not a CPU wall.**

Measured, the policy does not hold. The 2 ms wall is checked before each think and cannot interrupt
one in progress, so one long think spends its whole allowance many times over — the starvation below
is real, but the 2% ceiling is fiction. A think is down from 38 ms to roughly 12 ms as of
2026-08-25 and `npc` is no longer the largest row in the tick, but the rule has not changed:
**make a think cheap before letting more of them run.** The remaining cost is one function
([`syncNpcWeapons`](#syncnpcweapons-is-the-last-named-cost-and-it-is-not-the-enumeration)), so fix
that before touching this constant.

`NPC_STABLE_COMBAT_RESYNC_MS` is 1250, so an NPC holding a lock wants to re-think roughly once a
second. 400 hulls in combat therefore demand about 320 decisions per second against a supply of 30.
Ten times oversubscribed.

How it degrades matters. Guns keep cycling in module code without a think, so damage still lands.
What starves is retargeting, reacting to a new arrival, and repositioning. Expect bots that take
10 to 15 seconds to notice anything. A 200-a-side fight would resolve, badly.

Reading `tickScene` at `npcBehaviorLoop.js:4600` before changing the constant is worth the five
minutes. Three details are load-bearing:

- The budget counts only controllers actually ticked. Controllers whose `nextThinkAtMs` is in the
  future are skipped for free, so 3-per-tick is throughput of *due* thinks, not a scan limit.
- The cursor resumes **at** the unticked controller rather than past it. The comment explains that
  advancing past it starves one controller in every (budget + 1). Preserve that if you rewrite the
  loop.
- `runtimeKind === "nativeAmbient"` controllers are skipped entirely.

The constant is flat, but the cost is not: 100 active scenes at 20 ms each blows the tick even
though one scene at 20 ms is fine. A budget that scales with whether a scene holds players is
probably the right change, not a bigger constant.

## Time dilation is measured globally and applied per system

`space/runtime.js:1335` bounds the factor to 0.1 through 1.0.
`utils/tidiAutoscaler.js` drives it: a 1000 ms control window, engaging once tick lateness passes
20 ms, a 5000 ms hold after each transition, and two confirming windows before it relaxes.

The problem is scope. `observeRuntimeTickSample` reads **whole-runtime** tick lateness, then
`scheduleAutoscaledFactorChange` applies the result to every system from
`listLoadedSolarSystemIDs()`. One large fight dilates the entire universe. Real EVE dilates the
fight node.

Fixing this is cheaper than it sounds, because both halves already exist:

- Per-system **application** works today. `scheduleAdvanceNoticeTimeDilationForSystems` takes a
  system list, and `manualOverridesBySystem` plus the `/tidi` command already dilate one system by
  hand.
- Per-scene **measurement** already exists too. `runtime.js:54541` stores `scene._lastTickWorkMs`
  and keeps a 120-sample `scene._recentTickWorkMs` ring.

What is missing is only the wiring: the autoscaler consumes one global sample instead of per-scene
work. Contained change, worth doing on its own merits regardless of fleet scale.

## EveJS is already multi-process

This is the part that surprised me, and it changes what "make it multi-threaded" means.

Already out of the simulation process:

| Concern | Where |
| --- | --- |
| Game TCP sockets and packet framing | `edge/game/` child process |
| Chat and XMPP | `edge/chat/` |
| Web gateway | `edge/gateway/` |
| Image server | `edge/image/` |
| TiDi monitor HTTP API | `edge/redshift/` |
| SQLite flush writes | `gameStore/persistenceWorker.worker.js`, a `worker_threads` worker |
| Market | separate Rust daemon |

`edge/edgeProcessHost.js` is a general host: request/response over an ordered protocol, restart
supervision, queue caps, and admission control that sheds when the owner stops draining. Read the
`ADMISSION_CUTOFF_FRACTION` comment; it explains the design better than I can paraphrase.

The persistence worker is the template for anything thread-shaped. It opens its **own**
`better-sqlite3` connection to the same WAL database, coordinates through `SharedArrayBuffer`
counters, and keeps writes recoverable until acknowledged. Its header states the motive plainly:
keep the synchronous transaction off the 10 Hz simulation loop.

The game edge is a socket relay only. It accepts TCP, frames packets, and round-trips every one to
the owner for all logic. It buys you I/O and TLS off the tick, not simulation.

## The simulation is single-authority on purpose

Every edge worker opens with `process.env.EVEJS_GAMESTORE_OWNER_ROLE = "reader"` as its first
statement. `gameStore/persistenceRoles.js` then makes `assertRoleMayMutateTable` throw
`GAMESTORE_PROCESS_OWNERSHIP_VIOLATION` when a non-owner writes. Roles are `world`, `wallet`,
`scheduler`, `maintenance`, `reader` and `standalone`; only `walletAuthorityState` and
`scheduledJobs` have their own owner, and **everything else belongs to `world`**.

One process may mutate the world, and it is the one running the tick. That is enforced
structurally, so treat it as a decision to argue with explicitly rather than an oversight to route
around.

## Scenes are already the shard unit

The favourable finding. `runtime.js:54510`:

- `tick()` walks `this.scenes.values()` and calls `scene.tick(now)` with no cross-scene work in the
  loop, and `sceneActivity.shouldTick` skips idle scenes.
- Every subsystem exposes the same `tickScene(scene, now)` signature: crimewatch, sovereignty
  capture, npc, bounty, mining, drone, fighter, wormhole, survey probe, superweapon, remote repair,
  tractor beam, mobile tractor unit. Uniform interface, roughly thirteen of them.
- In 56,000 lines there are 16 cross-scene lookups, all by key, none mutating another scene
  mid-tick.

### The blocker is singleton ownership, not the tick loop

Worker threads share no JS objects. The scene tick reaches module-level singletons that are
global-scoped rather than scene-scoped, and each worker would silently get its own private copy:

- `services/chat/sessionRegistry.js` holds three module-level collections, and sessions must stay
  reachable from wherever the socket bridge runs
- `space/structureState.js`, `space/npc/nativeNpcStore.js`, `space/worldData.js`
- roughly thirty `services/ship/*Runtime` modules required at the top of `runtime.js`

Sovereignty, crimewatch, bounty and wallet are cross-system by nature and cannot be scene-local.

So sharding scenes across threads is not a port. It is an ownership redesign across several dozen
singletons plus a message protocol for jumps, sov, wallet, fleet and chat. Months, and the failure
mode is desync found three weeks later in a fight.

## The measurement that decides everything

**Retired as a section.** It has been rewritten three times to predict which single number would
settle the design, and it was wrong every time — 50 µs vs 500 µs per think, then the movement
quadratic, then the combat phase. There is no one measurement. There is a tick with a profiler in
it, and [the pattern](#the-pattern-stated-once) that every large per-unit cost so far has been a
defect. Take the next number from a live fight and expect it to overturn something.

## The three costs the CPU profile named, and what they were

A sampling profile of the 2026-08-25 fight (`--cpu-prof`, 551 s, 11.4 MB) named three functions that
between them were ~37% of everything the server did, and that no round of investigation had ever
looked at. All three were fixed the same day. **None was the simulation doing too much**, and the
pattern held for a sixth, seventh and eighth time:

| Named cost | Share | What it actually was |
| --- | ---: | --- |
| `planSceneInterval` | 14.6% | Every hull integrated **twice** per tick, the second time onto a throwaway object, to fill a debug log that is off |
| `activateGenericModule` | 12.3% | Numeric-keyed attribute maps are dictionary-mode in V8, so every copy is 15 µs — and one caller built a whole map to read five numbers |
| `canSessionSeeDungeonScopedEntity` | 10% | Fifteen separate passes over one entity, each rebuilding the same container list |

### What the fight profile said afterwards: the tick is half what it was

Same grid throughout — system 30000197, 165 entities, one player session. Two captures were taken
after the fixes landed, and the second one is the answer, because the first was run with
`logLevel: 2` and the movement fix is gated on exactly that.

| | 07:20 before | 09:00 `logLevel: 2` | 09:15 `logLevel: 1` |
| --- | ---: | ---: | ---: |
| **Average scene tick** | 112.1 ms | 88.7 ms | **51.3 ms** |
| **p95** | 195.8 ms | 134.7 ms | **86.1 ms** |
| **Worst tick** | 504.9 ms | 410.8 ms | **198.9 ms** |
| `mv.prologue.subwarpPlan` | ~20 ms/tick | 22.7 ms/tick | **7.7 ms/tick** |
| `mv.entityLoop` | 21.0 | 20.7 | **10.0** |
| `mv.bubbles` | 24.3 | 19.2 | **14.0** |
| `mv.targetLocks` | 4.5 | 4.6 | **1.4** |
| `weapons.activate` per call | 28.2 ms | 28.6 ms | 24.9 ms |
| `applyCarbonAcceleration` (CPU profile) | 45.3 s | 39.9 s | **1.16 s** |
| `applyDesiredVelocity` | 6.3 s | 10.2 s | **0.0 s** |

**The tick is inside its 100 ms budget at p95 for the first time**, and total scene work settles at
55–64 ms/tick once the fight is fully engaged.

Three things this settles:

- **The movement diagnostics were the largest single cost in the server, and they were free to
  remove.** `applyCarbonAcceleration` went from 39.9 s to 1.16 s. For scale, the real physics inside
  it — `integrateCarbonMotion` — was 0.58 s in the same capture. The rest was a second integration
  and two debug objects. The saving is broad rather than local because that function is reached from
  the movement prologue, the entity loop and the lock sweep alike, which is why three unrelated rows
  all roughly halved.
- **The visibility fix worked and moved the bottleneck one level down.** The fifteen-pass structure
  is gone from the profile entirely; `resolveEntityInteractionScope` is 40.9 s → 7.3 s. The
  single-pass guard that replaced it is now the largest leaf under visibility, which is the next
  thing to make cheap.
- **`activateGenericModule` barely moved: 28.2 → 24.9 ms per call, against a 19–30 ms
  block-to-block spread.** The dogma leaves under it are demonstrably gone —
  `getModuleChargeGroupIDs` 7.8 s → 0.20 s, the ship-location memo copy 6.0 s → 0.20 s,
  `cloneAttributeMap` 16.5 s → 7.2 s — and the call is still ~25 ms, because dogma was 39% of it and
  the other 61% has never been split. **It is now the largest named cost in the tick at 13% of
  non-idle time.** That split is the next measurement.

One caveat that still governs the tick-level figures, though it no longer changes the conclusion. A
07:45 run on a tree that was *behaviourally identical* to the 07:20 one measured 91.4 ms against its
112.1 ms, so run-to-run variance at this grid is around 20%. The 88.7 → 51.3 step is more than twice
that, and it is corroborated at function level by a 34× drop in the exact function the fix targets,
so it is real — but a single pair of runs is never the way to settle a 10% question here.

Also worth knowing: `logLevel: 2` costs about 40% of your tick, and almost none of that is writing
logs. `logNpcCombatDebug` and `logMovementDebug` together were 0.8% of the 09:00 capture. The cost
was building diagnostics nothing went on to read.

Details, numbers and the tests that pin them are in
[changelog/fleet-tick-profile.md](changelog/fleet-tick-profile.md). Three things are worth
carrying forward:

- **The profiler settled all three and code reading got two of them wrong.** The handoff's stated
  hypothesis for the visibility cost was identity containers being rebuilt per call — right in
  shape, wrong in mechanism. Its hypothesis for the fitting cost was a cache key rebuilt per call;
  the cache was working perfectly and the cost was the copy on the way out.
- **One fix measured worse and was reverted.** Memoizing `getAttributeIDByNames` on its argument
  list took it from 0.045 to 0.079 µs. Measure the fix too, not only the defect.
- **These numbers are from probes, not from a fight.** No live profile has been taken since. See the
  Open section of the changelog.

### Read 2026-08-27 off a live 130-hull duel, not a probe

The biggest fight this server has run: system 30000197 again, but 130 NPC hulls staged as ten fleets
with all four roles in them, `shipLike=` peaking at 172. Read off `server/logs/server.log` pid 36252
rather than the harness, so it carries the caveats in [Profiling a live
fight](#profiling-a-live-fight) — `[TickProfile]` blocks every ten seconds, no CPU profile.

| | Peak, 2 min in | Settled, end of fight |
| --- | ---: | ---: |
| **Total scene work** | 176.1 ms/tick | ~30 ms/tick |
| `mv.entityLoop` | 129.8 (73.7%) | 9.8 (32.7%) |
| `mv.prologue.subwarpPlan` | 11.9 | 4.9 |
| `npc` | 7.4 (4.2%) | 8.3 (27.5%) |
| `npc.think.combat.modules` | 5.0 | 6.9 |
| `mv.bubbles` | 9.8 | 1.7 |

Two things it says that the probes could not:

- **`mv.entityLoop` is the whole peak, and it is a hull-count curve, not a combat curve.** At 130
  hulls it is 129.8 ms on its own — thirteen times the 10.0 ms the 165-entity fight settled at above
  — while `npc` barely moves off 7.4 ms. The NPC engine is not the ceiling at this size; movement is.
  Tracked as `2026-08-27-entityloop-owns-the-tick`.
- **The peak is transient and the fight ends cheap.** By the time the field had thinned to ~70 hulls
  the tick was inside a third of its budget and `npc` had become the largest section. So the number
  that matters for a fight this size is the first two minutes, not the average.

**`remoteRepair` in these blocks is not the logi.** It is `RemoteRepShow/remoteRepairShowRuntime.js`
(`runtime.js:48484`) and reads 0.002 ms/tick whatever the logi are doing. NPC remote reps are
`npc.think.combat.modules.assistance`, 0.9–3.3 ms/tick in this run. Reading the wrong one cost a
session's conclusion once.

## Order of work, cheapest first

Rewritten against the 2026-08-25 measurement. **Steps 1 and 2 are done** — see the table above —
along with the combat split and lock validation from the round before.

1. ~~**Fix `scene.activateGenericModule`.**~~ Done. The avoidable attribute-map copies are gone; what
   remains is structural, and would need the dogma layer moved off numeric-keyed plain objects.
2. ~~**Fix `prepareActiveNativeSubwarpPlan`.**~~ Done. The second integration is gated and native
   balls no longer get a projection seed the only consumer discards. The snapshot itself still runs
   unconditionally at the top of the tick, and what is left of its cost is the cloning.
3. **Split `activateGenericModule`'s other 61%.** The dogma work under it is fixed and the per-call
   cost did not move, so the cost is somewhere in the ~2,380 lines nobody has instrumented. Do this
   before any further fitting-layer work — the same mistake is otherwise available twice.
4. **Re-profile with `logLevel: 1`.** Two of the largest costs in the 09:00 capture are debug work
   that a played server does not need: the movement diagnostics, and `logNpcCombatDebug` doubling
   NPC combat. Neither is measured with the channel open.
5. **Make the interaction-scope guard cheaper**, now that it is the largest leaf under visibility at
   11.4 s, and take `cloneValue` in `dungeonRuntimeState.js` (4.6 s) on the same pass.
6. **`mv.bubbles`, at ~19 ms, is untouched by everything above.** Measured earlier as scaling worse
   than linearly. Still the structural fleet-scale ceiling.
7. **Scope TiDi per system.** Both halves exist; wire per-scene work into the autoscaler. Does not
   make a fight faster — stops one fight dilating the whole universe. Independently worthwhile.
8. **Raise the materialization caps and watch telemetry.** A config edit. Tells you where the wall
   sits on real hardware. `_local/runtime-performance` collects the output.
9. **Scale the NPC behaviour budget by whether a scene holds players.** Contained edit to
   `npcBehaviorLoop.js`. **After** step 3, never before.
10. **More edge processes**, following `edgeProcessHost.js`. Infrastructure exists; nothing to
   invent. Worth it for anything I/O-shaped, not for the tick.
11. **Shard scenes across threads.** The months-long option. Read the singleton list above first.

Two things stay off the list. **Squad-level AI** cuts how many thinks run, and the problem has never
been how many. **Abstracting NPCs away from real modules, ammo and locks** would have hidden four
defects and fixed none — see [the pattern](#the-pattern-stated-once).

## The honest end state

Real 200 vs 200 is not threads inside one process. It is **multiple server processes, one per
region**, the way EVE runs sol nodes. The role machinery half-supports it already.

What stops it is one SQLite file with one `world` writer. That path forks on splitting the database
or moving to a server database, and that is the actual architectural decision. It is much larger
than threading, and it is the one worth arguing about.

## Related reading

- Capacity-test sequence, tick thresholds, and what telemetry to record:
  `packaging/docs/PERFORMANCE.md`. Authoritative for LU's own tuning order.
- Roaming-conflict admission limits, which are decision-work budgets and not materialization
  promises: same file, "Roaming-conflict capacity".
- Editing stock EveJS cheaply, since `npcBehaviorLoop.js` and `tidiAutoscaler.js` are both stock
  files and every edit is a port cost: [PORTING.md](PORTING.md).
