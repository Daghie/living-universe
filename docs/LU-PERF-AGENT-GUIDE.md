# LU Performance, saves and config - agent guide

Status: written 19 Dec 2026, first checked against LU 261219.1, updated against the shipped LU 1.0.1 code: claims in files
changed since were re-read, unchanged files keep their lines, moved lines were re-mapped from the diff. Audience: coding agents and developers who change how Living
Universe (LU) saves its world, how its per-tick work is budgeted, or how its settings, feature gates and module host work.
Read this before touching any file in section 1.

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Sections changed for 1.0.2 cite a 1.0.2 build. Line numbers drift: search by
function name first. Short names:
`AT/` = `server/src/space/npc/ambientTraffic/`, `GS/` = `server/src/gameStore/`, `SEC/` = `server/src/_secondary/`,
`XV/` = `server/src/services/xEve/`, `R` = `AT/livingUniverseRuntime.js`, `XEVE` = `server/src/config/schema/xeve.js`,
`CFG/` = `server/src/config/`.

Not here (link only): install/update (`LU-UPDATE-AGENT-GUIDE.md`); economy pulse and economy row split
(`LU-MARKET-AGENT-GUIDE.md` sections 1.4 and 2; history in `LIVING-ECONOMY-PERSISTENCE.md`); corp tables/settings (`LU-CORP-AGENT-GUIDE.md` sections 2, 6); Monitor settings screen (`LU-MONITOR-AGENT-GUIDE.md` section 6).

## 0. Rules before you edit

1. A new LU table path that should be stored per entity must be listed in `GS/sqliteStore.js` `ROW_GROUPS` (block :114-313);
   anything not listed is written as one flat row per root (V list; I for the cost: every change rewrites the whole root).
2. The population save is staged into the gameStore cache by `persistState` (R:16180) and reaches disk later through the
   flush scheduler (`GS/index.js` `scheduleFlush` :2968). A function that needs "on disk now" must ask for a durable fence
   (`flushDurably`, `AT/livingUniverseState.js:86-113`) and must treat a `pending` answer as "not yet", never as success (V).
3. A torn save must stay refused. Never add a path that turns a `refused` read into defaults: the next save would overwrite
   the real rows (V comment and throw `AT/livingUniverseState.js:50-55`; `GS/splitStorage.js:1905-1948`).
4. A synchronous wait on the game thread must either use the shared tick budget (`SEC/persistenceSyncBudget.js`, default
   250 ms per rolling second) and be resumable, or keep the 5 s fence on purpose. Resumable means: a `pending` answer keeps the
   intent and replays it with the same token (V `SEC/persistencePending.js:12-14`, `SEC/checkpointBudgetPorts.js:3-13`).
5. A new resumable checkpoint port must be added to `BOUNDED_PORTS` (`SEC/checkpointBudgetPorts.js:14`) by hand; nothing
   checks for a missing one (V; flaw PF11).
6. Check a setting's default in the schema (`XEVE`), not at the call site. A gate default must equal the schema default
   (V test `server/tests/livingSubsystemGates.test.js`). Read gates through `CFG/subsystemGates.js` `isEnabled(id)`, which
   applies the `requires` chain; `isKeyEnabled` and the module host read one key only (V :559-577; host :374-376).
7. Know whether your setting is live or restart before you document it: code that reads `config.<key>` when it decides is
   live; code that copies the value at start or construct is restart (V `CFG/manager.js:1146-1149` re-assigns the one
   config object after each save). All xEve scheduler and governor numbers are restart (section 6).
8. A production-paused error (`error.xEveProductionPaused === true`) must never be caught and isolated; let it stop the pulse
   (V `SEC/economyFailureIsolation.js:63-70`).
9. Never `require()` `R` in a check script: it opens the world store. Use `node --check` (I: the module requires the
   store at load, `R:224` `gameStore/tableRepository`; see the perf skill).
10. A perf result needs the same base run with the change ON and OFF (I).

## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 Population save model
| File | Lines | Job |
|---|---|---|
| `AT/livingUniverseState.js` | 210 | Facade for the population table: `readState` :47-58, `writeState` :60, `flushDurably` :86-113, `flushHandoff` :144-149, `getPendingFlush` (export :182). |
| `AT/livingUniverseStorage.js` | 489 | Row layout: table `npcRuntimeState` :8, root `/livingUniverse` :9, storage schema 6 :23 (legacy 2-5 :24), row split revision 2 :30, flat paths :44-60, cold fields :68-75, collections :77-149. |
| `AT/livingUniverseCompatibility.json` | 12 | `populationRevision` 21, `storageSchemaVersion` 6, legacy 2-5, `rowSplitRevision` 2 (V file). |
| `GS/splitStorage.js` | 2069 | Generic split store: validation `validateComponents` (:850-1011), `inspectSnapshot` :1090, write journal and rollback (:1124-1175), `writeState` (:1487-1850), `readSnapshot` fail-closed (:1878-1970). |
| `GS/sqliteStore.js` | 3144 | SQLite layer: `ROW_GROUPS` :114-313, row key = group + `\u001f` + id; persistence outbox (`enqueuePersistenceOperations` :1951, `applyPersistenceOperation` :2418, `recoverPersistenceOperations` :2737). |
| `GS/index.js` | 4705 | Cache and flush scheduler: `scheduleFlush` :2968, `runFlushTimer` :3023, `flushTableAsync` :3303, `scheduleFlushRetry` :3383, `suspendTableFlush` :3443, `flushTableSync` :3531, `write` :4432. |
| `GS/persistenceWorker.js` / `.worker.js` | 3171 / 1345 | Worker thread that writes batches in order; backlog cap 8 batches / 16 MB (:118-119); a synchronous fence gives up after 5 s (:122). |
| `GS/walCheckpoint.js` / `.worker.js` | 136 / 176 | Background WAL fold; `EVEJS_WAL_FOLD_PACE=0` restores the older poll (:58 / :54). |

### 1.2 Budgets and start-up helpers
| File | Lines | Job |
|---|---|---|
| `SEC/persistencePending.js` | 23 | Pending vs refused vocabulary: `isPending` = `pending || busy || timedOut` (:5-6), `refusedError` code `STOCK_FENCE_OWED_REFUSED` (:15-18). |
| `SEC/persistenceSyncBudget.js` | 79 | Shared token bucket for opted-in synchronous waits; schema entry `persistenceTickSyncWaitMs` (:6-12). |
| `SEC/checkpointBudgetPorts.js` | 18 | `BOUNDED_PORTS` = collections, haulerMoveup, miningRefits (:14). |
| `SEC/slicedRun.js` | 53 | `runSliced(steps, {budgetMs = 8})` runs a generator in slices between event-loop turns (:17-50). |
| `SEC/bootGc.js` | 147 | Forced garbage collection at start-up points, plus the "start-up settled" flag (:119-133); a delayed one waits while a player is in space, 15 min at most (:66-91). |
| `server/src/space/runtime/runtimeClock.js` | | `RUNTIME_TICK_INTERVAL_MS = 100` (:24). |
| `server/src/utils/bootStepTimer.js` (1.0.2) | 35 | Names the steps of a long synchronous start; each step also reaches the stall watchdog. Timing only. |

### 1.3 Config, gates, module host
| File | Lines | Job |
|---|---|---|
| `XEVE` | 4660 | Array of setting entries (key, section, defaultValue, envVar, range, allowedValues, description). Sub-schemas spread in at :19-22. |
| `CFG/manager.js` | 1169 | Load, coerce, validate, save. Layers in `loadState` :891-953; `validateValues` :987; `saveConfig` :1110-1132; `applyState` :1144-1147. |
| `CFG/index.js` | 10 | The config singleton. |
| `CFG/subsystemGates.js` | 642 | `GATES` table (:122-524, 59 gates) and `isEnabled`, `isKeyEnabled`, `keyOf`, `disabledResult` (:540-642). |
| `server/src/coreServiceLoader.js` | 235 | Scans every `*Service.js`; failures are collected, never thrown (V `summary.failures`, :56-72). Since the 261223.2 port stock's own loop loads the services at boot and LU reports the missing ones after it (`server/bootstrap.js:251`). |
| `AT/livingModuleHost.js` | 1238 | Registry and pass runner (admit, phases, stages, slots, slicing, status). Default host :1203-1212. |
| `AT/livingModuleClamps.js` | 583 | Frozen clamp specs `{key, fallback, min, max, integer}` used by host and runtimes. |
| `AT/livingModules/*.js` | 12 modules + index | ambientTraffic, gank, gasHarvesting, livingConflict, livingEconomy, livingProtection, livingRoaming, livingUniverse, pirateHunts, pirateMining, pirateMiningSlices, soloSplit. |

### 1.4 xEve and failure isolation
| File | Lines | Job |
|---|---|---|
| `XV/xEveRuntime.js` | 2688 | Scheduler, work queues, inbox, receipts, retention, durable handoff. Options :165-238; `start` :1297; `stop` :1377; timer :1403; `maintainPersistence` :1431; `runDueWork` :2026. |
| `XV/xEveLoadGovernor.js` | 245 | Pure admission policy from recent tick intervals (`evaluate` :73-141, `_buildPolicy` :167-226). |
| `XV/xEveEventBridge.js` | 1142 | Economy -> xEve event bridge and the durability circuit breaker (module-level `circuitState`, :58-60). |
| `XV/xEveLedger.js` | 928 | Double-entry ISK ledger in integer cents (BigInt). |
| `XV/xEveState.js` | 551 | Store over table `xEveRuntime` (:9); auto-flush turned off (:53-57). |
| `XV/xEveObservation.js` | 443 | Counters projected from events and receipts; rebuilt from receipts at start. |
| `SEC/economyFailureIsolation.js` | 153 | Per-stage failure record, `failItem`, `settleBatch`, `isProductionPaused` (:63). |

## 2. Data model and persistence

### 2.1 Population rows (V `AT/livingUniverseStorage.js`, `GS/sqliteStore.js:131-169`)
- Table `npcRuntimeState`, root `/livingUniverse`. One row per actor, flight, encounter, retirement and off-grid kill, plus
  flat rows (meta, roaming, territories, population, losses and others, :44-60). The same table also holds the economy's
  row groups and other NPC groups (`ROW_GROUPS.npcRuntimeState`).
- Cold rows (storage schema 5): rarely changing actor fields (:68-71) and flight fields (:72-75) live in sibling rows; main
  and cold rows carry the same `coldRev`, a mismatch reads as torn (`GS/splitStorage.js:982-992`).
- Schema 6: an actor row leaves out `currentSystemID` while it equals its flight's (mirror, :90-92).
- Each schema step: an older build refuses a newer stamp; a newer build reads the older layout and converts it on its
  first full save (V comments :11-23).
- Population revision 21 (`AT/livingUniverseCompatibility.json`, read at R:322). Another revision refuses to start and
  needs the NPC reset (player text: guide/61).

### 2.2 Manifest and validation (V `GS/splitStorage.js` `validateComponents` :850-1011, `inspectSnapshot` :1090)
Order of checks: newer manifest than this build -> torn + `newerBuild` (:861-865); not ours or `status !== "complete"` ->
"manifest incomplete", **not** torn, but marked `cutOff` when the manifest says `building` and rows exist (:866-878); meta row missing; meta and manifest row-split revision differ -> torn;
flat rows ahead of meta -> torn; missing rows; row hooks; timestamps; counts (authoritative only after a full rewrite);
cold rows; mirror rows.

### 2.3 Write order (V `GS/splitStorage.js:1487-1850`)
1. A torn current save is never written: `{success:false, errorMsg:"...ROW_SPLIT_TORN", torn:true}` (:1499-1502).
2. A **full rewrite** first writes the manifest as `status:"building"`, then all rows, then the manifest as `"complete"`
   with counts (:1559-1590, :1725-1733). A **delta** keeps the old manifest until the end, because each row it writes is
   valid on its own (comment :1554-1558, :1575-1581).
3. After a full write the store re-inspects itself; failure -> `SNAPSHOT_INVALID`. Any throw after the `building` manifest
   (that check, an unserialisable record, a row write error) rolls the rows back from the write journal, the manifest last
   and only if every row landed (V `rollBackJournal` :1148-1170, :1802-1815). Only non-delta writes have a journal (:1572); a
   lapsed lease or a delta write is not rolled back, and the load refusal of 2.4 covers it.
4. On disk, the worker commits row chunks first and the manifest and meta rows LAST in one final transaction, so a crash
   between chunks still reads the previous complete manifest (V `GS/luDirectLane.js:661-663`).

### 2.4 Read and torn handling (V `GS/splitStorage.js:1878-1970`, `AT/livingUniverseState.js:47-58`)
- Valid -> rows assembled (`source: "v2"`).
- Torn or written by a newer build -> **fail closed**: `source: "refused"`, one error line telling the operator to restore
  `gamestore.sqlite` and its `-wal`/`-shm` from the backup; `readState` throws `LIVING_UNIVERSE_ROW_SPLIT_TORN` and the
  population does not start or save.
- Invalid but not torn -> legacy copy if present, else **defaults** (`buildDefaultState()`). A `cutOff` snapshot (a save that died half way, rows on disk) is the exception:
  refused like a torn one, and that process will not write over it (V :1505-1507, :1927-1948). The warning line is printed
  only for reasons matching `/row split|row missing|count mismatch/`; "manifest incomplete" and "meta row missing" fall
  through silently.

### 2.5 When the population saves (V R)
- `persistState(nowMs, force)` R:16180: returns at once when nothing is dirty; else waits for the save interval and the
  retry gap, sweeps actor rows, builds a batch and calls `writeState` (stages into the cache, no disk wait).
- Interval: `min(30 s, max(5 s, ceil(actors / 1000) * 5 s))` (R:1452-1460, constants R:367-368). Above 5,000 actors it is
  30 s (5,000 actors: 25 s), so 10k, 15k and 20k worlds all stage every 30 s of LU time.
- Retry gap after failures: the interval, doubled per consecutive failed full rewrite, up to 5 min (R:884-899).
- Called after every LU pass (R:18429) and forced at a few moments (operator battle, depart-now, checkpoints).
- A layout conversion is flushed durably at once (`lu.migration-flush`) unless deferred (R:16196-16211;
  `EVEJS_LU_MIGRATION_FLUSH_DEFER=0` turns the defer off).

### 2.6 gameStore flush scheduler (V `GS/index.js`)
Debounce 2 s after the last write (:212), at most 10 s after the first unsaved write (:222). A failed flush retries after
4 s, doubling to 60 s (:3383-3400, :225). A worker that is busy defers a background flush up to 10 s (:1147). A synchronous
fence waits at most 5 s (:3520) unless a caller passes `syncWaitMs`, which takes from the shared budget (:3531-3566).
Held table -> `TABLE_FLUSH_HELD`; suspended table (domain quarantine) -> `FLUSH_SUSPENDED` unless forced (:3572-3596).
Shutdown hooks get 10 s (:3898). `EVEJS_DURABLE_FENCE_QUEUE=0` turns the queued durable fence off (:1141).

Rock rows (1.0.2, C50; `GS/rockRows.js`, `GS/rockRowKey.js`, `GS/shared-schema/miningRockSql.js`): on a typed store with the
direct lane, a `miningRuntimeState` system whose only unsaved writes are rocks (`/systems/S/entities/R[/...]`) is packed and handed
over as those rocks (key `systems<US>S<US>rock-row<US>R`, in memory only; the disk layout is unchanged). Anything else, a removed
rock, a marked transient path, over 128 rocks or 256 KB, or a failed batch = the whole system row. A change made in place without
`write()` waits for the next whole save. Rollback: `EVEJS_ROCK_ROWS=0`. The fence warning "budgeted diff has been open" is said at
most once per 10 s per table.
Batched AI miners wait for no save (mining guide section 0, rule 2). Limit: exact miners (player corp ops, hired crews) and player
miners still wait; many of them in step in one system can still stall the server.

### 2.7 xEve store (V `XV/xEveState.js`)
Table `xEveRuntime`, collections accounts, transactions, inbox, outbox, work orders, receipts, source events (:282-316),
plus `/meta`. Auto-flush is off, so the only durable path is `flushDurably` / `requestDurableHandoff` (:318-359).

## 3. What runs when

| What | Cadence | Where (V) |
|---|---|---|
| Space tick | every 100 ms | `runtimeClock.js:24` |
| Module host pass | inside the space tick; each module throttled by its `tickIntervalMs` (LU 1000 ms, protection 10 s, solo split 30 s) | `server/src/space/runtime/spaceRuntime/tick.js:60-73`; descriptors in `AT/livingModules/` |
| Host slicing | a pass runs at most `livingUniverseTickSliceMs` (10 ms) per space tick, stretched up to 3x to finish before the next due pass; 0 = one go | `AT/livingModuleHost.js:1203-1211`, :673-683 |
| LU population pass | wakes at most 1 s apart (`TICK_INTERVAL_MS`) | R:366 |
| Population save (staging) | end of each LU pass, effective every 5-30 s | R:18429, R:1452 |
| gameStore flush to disk | 2 s debounce, 10 s max | `GS/index.js:212`, :222 |
| xEve scheduler | own `setTimeout`, default 1000 ms, outside the space tick; single-flight | `XV/xEveRuntime.js:1403-1429` |
| xEve durable handoff | after a scheduler pass, every 2000 ms | `XV/xEveRuntime.js:1431-1477` |
| Boot GC | `preload` (bootstrap.js:335), `living-universe` (R:16110), `boot-complete` 30 s after the listener (bootstrap.js:595) | `SEC/bootGc.js` (the delayed one waits for no player in space, 15 min at most) |
| Start-up settled flag | 30 s after the listener (corp market sales wait for it) | `server/bootstrap.js:593-596`, `SEC/bootGc.js:119-133` |
| Capsuleer recovery pruning (1.0.2) | hourly, at most 64 hold and 64 group rows a pass: completed rows older than 7 days are deleted | `SEC/capsuleerRecovery/index.js:287`, `groups.js:153` (1.0.2) |

The economy pulse runs outside the tick with its own wake gate (economy docs; I: not re-read here).

## 4. Main flows

### 4.1 A save that fails (V R:16295-16328)
1. `writeState` answers `success:false`. If the store rolled back a delta and no heal was tried in this failure streak, the
   next save is one full rewrite ("healing rewrite") and no alarm is raised yet.
2. Otherwise `status.persistence.notSaving = {sinceMs (wall clock), failedSaves, lastError}` and the log gets
   `HEALTH: LU is NOT SAVING since ...` at most every 5 min, plus `State persistence failed: ...` once per reason.
3. The first save that lands logs `Saving again after N failed saves in a row.` and clears `notSaving` (R:16220-16230).
4. `notSaving` has one source, `currentNotSaving`: it also carries `failedSaves: 0` and `DIRECT_WRITE_REFUSED...` while
   another LU table is held, even when the population itself saves (V R:1431-1450; also `persistence.getNotSaving` for modules).
   The Monitor mirrors it and names the part (`SEC/luMonitor/server.js`).

### 4.2 A resumable checkpoint (V R:4441-4447, `SEC/checkpointBudgetPorts.js`)
`createCheckpointBudget({persist})`: a port in `BOUNDED_PORTS` gets `checkpointBounded` (waits from the shared tick budget,
label `budget.<port>`); a `pending` answer is recorded and the module replays next tick. Every other port gets
`persistStateDurably` with the full 5 s fence.

### 4.3 The shared sync-wait budget (V `SEC/persistenceSyncBudget.js`)
Capacity = `persistenceTickSyncWaitMs` (50-1000, default 250), read per call. A token bucket refills capacity per second,
and a ring of at most 1001 charge slots keeps the total within capacity per rolling second (:21-48). If an earlier wait on
the same table operation already timed out, the next caller gets `timedOut` at once with no wait (:60-67). Unused time is
returned (:49-53). Users: capsuleer recovery, mining missions, corp runtime (V `git grep`).

### 4.4 xEve load governor (V `XV/xEveLoadGovernor.js:73-226`)
Input: the last `xEveTickSampleCount` (20) space-tick intervals. Mode, first match wins: UNPLAYABLE (latest or p95 >= 600
ms) -> SHED (latest >= 500) -> WARMING (fewer samples than `minimumSamples`, which the runtime sets to the sample count: :92, `XV/xEveRuntime.js:256`; skipped when there is no tick source at all, :2058-2067) -> OVERLOADED (p95 >= 130) -> CONSTRAINED (p95 >= 120)
-> HEALTHY. Policy: HEALTHY = scheduler budget (2 ms) and up to 32 jobs, all four work classes; WARMING / RECOVERING = 0.5
ms, 1 job, settlement and deadline only; CONSTRAINED = 0.5 ms, OVERLOADED = 0.25 ms, 1 job, settlement, deadline and maintenance (planning deferred; maintenance
was starved before, :198-215); SHED and
UNPLAYABLE = no xEve work. Leaving pressure: held while p95 stays at or above the recovery threshold, then RECOVERING for 5
s (`xEveRecoverySeconds`); one isolated spike skips the recovery timer (:100-141). Player text with the same table:
guide/60.

### 4.5 xEve durability breaker (V `XV/xEveEventBridge.js`)
The breaker lives in the bridge, in memory (`circuitState`, :58-60), and starts closed on every boot. It opens on source
checkpoint failure, runtime not ready, handoff failure, or journal back-pressure (3072 unconfirmed events while the
handoff is blocked: `MAX_UNCONFIRMED_EVENTS` = 4096 - 1024, :11-13). While open, the economy's `addEvent` throws an error
marked `xEveProductionPaused`; the isolation helpers rethrow it, the pulse stops, and the economy module publishes the
`eventProductionPaused` slot that the conflict and population modules consume (V `SEC/economyFailureIsolation.js:63-70`;
`AT/livingModules/livingEconomy.js:49-57`). Boot reconciles the source journal after xEve starts (`server/src/_secondary/luBoot.js:71-80`).

### 4.6 xEve durable handoff (V `XV/xEveRuntime.js:1431-1507`, :2026-2057)
Every 2 s the runtime asks the store for a durable handoff with `syncWaitMs` from the shared budget. `pending` -> retry soon;
blocked for 2x the interval -> `X_EVE_DURABLE_HANDOFF_STALLED`; a hard failure marks persistence unhealthy, and the next
scheduler passes do only `recoverPersistence` (backoff 5 s doubling to 60 s) until it succeeds.

### 4.7 Boot and xEve (V `server/src/_secondary/luBoot.js:63-90`)
`xEveRuntime.start` is always called and always gets the space runtime (:491-494), and
a failed start or a failed journal reconcile abort boot (:495-523, :529-534).
(The xEve kernel is always on since 1.0.2; there is no xEve-off branch.)
Since 1.0.2 the log says where the start spends its time: `[XEve] start ready, total ...` (V `XV/xEveRuntime.js:1388` at an earlier commit) and
`[XEve] economy events read back, ...` at boot, or later when it takes a second or more (V `XV/xEveEventBridge.js:980`).

### 4.8 Heavy work after a start (1.0.2)
- Corp plan: the first pass after a start works out PI rates in slices before planning starts, and reads each planet once per rate
  (`SEC/playerCorporations/pi/piPlanning.js:110`). Stall reports name the parts (`step:stock`, `step:members`, `step:pi`, ...).
  A new corp or a free slot can still cost one step of 0.3-3 s, once.
- Corp explorers start no new site while saves are behind (more than 8 MB queued or a batch older than 1.5 s); bookmarks are still
  made (`SEC/playerCorporations/explore/exploreWork.js:32-33`, :312).
- Pirate home ore sites: no save per created site; the rows ride the ordinary save (`SEC/pirateHomeDeposits.js`). Renewals after a
  long stop can still save once per ore slot.
- A pilot's gate to avoid is a new saved flight field (`fleeAvoid`, `AT/livingWorkerEscape.js:66`).
- A new world's opening stock waits longer for a locked market (8 tries instead of 4).

## 5. Money and item moves

None are made by this area's own code. Two contracts protect money paths elsewhere:
- An operation that gets `pending` from a fence keeps its intent and replays with the same token; only a refused fence
  (`STOCK_FENCE_OWED_REFUSED`) guarantees nothing was done (V `SEC/persistencePending.js:12-18`).
- The xEve ledger keeps balances in integer cents; the money supply changes only through opening_balance, issuance and
  retirement transactions, which use the three system accounts; any other kind with a supply change throws
  `X_EVE_UNNAMED_MONEY_SUPPLY_CHANGE` (V `XV/xEveLedger.js:9-43`, :117-168).
Corp wallets: see the corp guide section 5.

## 6. Switches (default at an earlier commit)

Config layers, low to high (V `CFG/manager.js:893-955`): schema default -> `config/<domain>.json` -> profile
`evejs.config.x-eve.json`, then `evejs.config.x-eve.local.json` -> `EVEJS_*` environment. Any invalid value or unknown key
throws at the first `require` and the server does not boot (:942, :1148). Cross-key checks are only three mining and fleet
rules (`validateRelations` :779-791); xEve threshold order is not checked there (flaw PF5). The only runtime writer is the
Monitor (`SEC/luMonitor/featureSettings.js:322-323`), which also tags each key live / restart / newWorld / newCrews /
nextLogin (:12-22).

| Key | Default | Range | Live or restart (V) |
|---|---|---|---|
| `livingUniversePopulationSize` | 10000 | 1000-5000 step 1000, 10000, 15000, 20000 (`XEVE:1126-1139`) | restart (Monitor tag `applies: "restart"`, `SEC/luMonitor/featureSettings.js:46`) |
| `persistenceTickSyncWaitMs` | 250 | 50-1000 (`SEC/persistenceSyncBudget.js:6-12`) | live (read per call :14) |
| `livingUniverseTickSliceMs` | 10 | 0-50 (`XEVE:1356`) | live (read per pass, host :1147-1153) |
| `livingUniverseGenesisSliceMs` | 250 | 0-1000 (`XEVE:1369`) | start-up only |
| `livingUniverseObservedFlightBudgetMs` | 10 | 0-50 (`XEVE:1343`) | live (V `applyClamp` is pure on the config it is handed, `AT/livingModuleHost.js:115-124`; host passes the live config) |
| `livingUniverseFlightBudgetPerThousandMs` | 15 | 0-200 (`XEVE:1382`) | live (same) |
| `livingUniverseSchedulerBudgetMs` | 8 | 1-50 (`XEVE:1330`) | live (same) |
| `livingEconomyWorkBudgetMs` | 4 | 0.5-25 (`XEVE:1987`) | live (same) |
| `livingUniverseMaxMaterializedPerSystem` | 128 | 1-500 (`XEVE:1291`) | live (read per call, V `server/src/space/npc/npcPhysicalBudget.js:61`; global :67) |
| `livingUniverseStockCustodyBounded` | true | bool (`XEVE:1267`) | not traced |
| `livingUniverseStockOwedMaxMs` | 15000 | 1000-600000 (`XEVE:1278`) | not traced |
| (no on/off setting) | the xEve kernel and its load watchdog are always on since 1.0.2 (no switch; an old key is ignored) | | |
| `xEveSchedulerIntervalMs` / `xEveSchedulerBudgetMs` | 1000 / 2 | 250-60000 / 0.1-10 | restart (`XV/xEveRuntime.js:220-238`) |
| `xEveDurabilityIntervalMs` / `xEveMaxJobsPerPass` | 2000 / 32 | 500-60000 / 1-100 | restart |
| `xEveTickSampleCount` | 20 | 10-120 | restart |
| `xEveTickWarningMs` / `OverloadMs` / `EmergencyShedMs` / `UnplayableMs` | 120 / 130 / 500 / 600 | see `XEVE:1048-1087` | restart |
| `xEveRecoveryThresholdMs` | 115 (shipped profile sets 119) | 100-119 | restart |
| `xEveReceiptMaxRows` / `xEveReceiptMaxAgeHours` | 20000 / 72 | 4096-200000 / 1-8760 | restart |

Since 1.0.2 a delta-pulse or full-restate setting with two env names takes the schema name (for example
`EVEJS_LIVING_ECONOMY_DELTA_PULSE_ENABLED`) over the short one and warns once when they differ (V `AT/livingEconomyRuntime.js`).

Environment-only switches (V): `EVEJS_BOOT_GC` (on; `0` off; under `node --test` off unless `1`, `SEC/bootGc.js:41`),
`EVEJS_DURABLE_FENCE_QUEUE` (on, `GS/index.js:1141`), `EVEJS_LU_MIGRATION_FLUSH_DEFER` (on, R:16198),
`EVEJS_WAL_FOLD_PACE` (on, `GS/walCheckpoint.js:58`), `EVEJS_SQLITE_WORKER_CACHE_SIZE` (`GS/sqliteStore.js:91`).

Gates: 59 entries `{key, defaultValue, disabledCode, requires?}`. Twelve default OFF at this commit (V
`CFG/subsystemGates.js`): `ambientTrafficEnabled`, `industrialHirelingsEnabled` (hired crews: out of use, code kept), `industrialHirelingGasSitesEnabled`,
and the economy keys
`livingEconomy{MarketSellPoints,FactionTreasury,FactionLegacySurplusSales,TradeWarCombatSample,CrossFactionTrade,DeadStockMarkdown,MarketPirateHaulers,BuildToOrder,MarketProduction}Enabled`.
The shipped profile can set others (it pins `industrialHirelingsEnabled: false` (hired crews: out of use, code kept) and the population to 10000).

Population size labels: 15,000 is not marked experimental; 20,000 is (V `SEC/luMonitor/pilotCountChoices.js:14-15`). 5,000 is the only
measured size (`:12`).

## 7. Invariants (break one = bug)

1. A torn or newer-build save is never loaded as defaults and never written over (V `GS/splitStorage.js:1499-1502`, :1905-1948).
2. A full rewrite is readable only after its last row lands; on disk the manifest commits last (V :1559-1590; worker :865-870).
3. Counts are authoritative only after a full rewrite; a delta never restates them (V :1725-1733, :939-943).
4. A save that throws after the `building` manifest restores the previous rows (V :1802-1815).
5. Synchronous waits from the shared budget never exceed capacity (at most 1000 ms) per rolling second (V `SEC/persistenceSyncBudget.js:21-48`).
6. A bounded port's false checkpoint leaves its intent in place, so a retry never loses or doubles a move (V `SEC/checkpointBudgetPorts.js:3-13`).
7. Every gate default equals the schema default (V test `livingSubsystemGates.test.js`); every clamp's fallback/min/max equals the schema range, and each clamp key is declared once (V test `livingClampDeclarations`).
8. Two modules never share a gate key (unless declared with `gateOf`) or produce the same slot; a consumer runs after its producer (V `AT/livingModuleHost.js:303-325`, :430-461).
9. Production-paused errors are never isolated (V `SEC/economyFailureIsolation.js:63-70`).
10. xEve durable writes happen only through an explicit flush (V `XV/xEveState.js:53-57`).
11. A delayed boot GC waits while a player is in space (retry every 60 s) and runs anyway after 15 minutes
    (V `SEC/bootGc.js:66-91`).

## 8. How to test

Run tests only through the project's test lane (fast lane during work, one world run at the end). Rows that cover this
area (V files exist under `server/tests/`):
- Saves: `livingRowSplitUniverse`, `livingRowSplitUniverseRoundTrip`, `livingRowSplitTornWorld`, `livingUniversePersistFailure`,
  `livingUniverseSaveRollback`, `luMonitorNotSavingRuntime`, `portP2aSaveLayer`, `gamestoreRowsMirror`.
- Fences and budgets: `livingCheckpointBudget`, `livingCheckpointBudgetPorts`, `f2bBoundedPorts`, `b35BudgetPortsBounded` (pins the list; does not find a missing port), `tickPathSyncWaitPolicy`, `tickPathSyncFences`.
- Start-up: `bootGc` (also pins the order of the boot lines in `server/bootstrap.js`).
- Config and host: `configManagerInternals`, `livingSubsystemGates`, `coreServiceLoader`, `livingModuleHost`, `livingModuleHostSlicedPass`,
  `livingClampDeclarations`, `livingClampReaders`.
- xEve: `xEveRuntime`, `xEveLoadGovernor`, `xEveLedger`, `xEveEventBridge`, `xEveReceiptRetention`, `xEveQueuedHandoff`, `economyFailureIsolation`.
- Scripts: `server/scripts/verifyLivingUniverseIncrementalPersistence.js`, `server/scripts/verifyXEveCore.js`,
  `server/scripts/verifyXEveEventCircuit.js`; receipt prune tool `tools/Maintenance/prune-xeve-receipts.js`.
No test is named for `slicedRun` or `persistencePending` (V `git ls-files`). Every new test must be shown to FAIL on the old code.
Memory runs: same boot GC setting on both sides (I); see `MEMORY-RUN.md`.

## 9. Seams

Patch-listed stock files with LU changes (V `git ls-files packaging/patches/files`): `GS/index.js`, `GS/sqliteStore.js` (LU
row groups), `CFG/manager.js` (profile layers :851-889). LU-edited by inference only (I: not in the patch list, not diffed
against the stock tag): `server/bootstrap.js` (boot GC lines, xEve stage :482-536),
`server/src/space/runtime/spaceRuntime/tick.js` (module host call :60-73), `server/src/coreServiceLoader.js`. The module host itself is LU wiring, not a stock extension
point, and every module ticks inside its own try/catch so one bad module cannot stop the others (V header `AT/livingModuleHost.js:16-27`; reverted experiment in `SEAM-PILOT.md`). Merge rules: the stock-seams skill.

## 10. Known flaws (short; full list in the internal flaw file)

- **PF2 (display)** A Monitor save writes every profile value into `config/xeve.json` (V `CFG/manager.js:938`, `validateValues`,
  :1110-1127), against the comment "never written back" (:855). Removing a profile line later no longer reverts the key.
- **PF4 (display)** fixed in 1.0.2: the switch and its "disabled by default" description are removed.
- **PF5 (display)** Out-of-order xEve thresholds pass validation; the runtime silently lifts them (V `XV/xEveRuntime.js:166-184`).
- **PF6** fixed in 1.0.2: a failing economy stage past the 64-stage cap is logged once (names bounded at 256, then a summary line;
  no detail row is kept) (V `SEC/economyFailureIsolation.js` at an earlier commit).
- **PF8, PF9, PF11, PF14** (minor): unsliced pass finish at shutdown, the save interval counts the
  actor keys on each call, hand-kept port list, a duplicate core service name is only warned about.

## 11. Other docs for this area (link, do not repeat)

- Player text: [guide/60 Performance and scheduling](living-universe/guide/60-performance-and-scheduling.md) (budgets,
  xEve table, numbers) and [guide/61 Saves and world reset](living-universe/guide/61-saves-and-world-reset.md) (what is
  saved, when, NPC reset). Current except the lines in the docs-fix list (guide/61 "damaged layout"; guide/50 vs
  guide/60 on the 15,000 label).
- Technical reference: [technical/60](living-universe/technical/60-performance-and-saves.md) (about 90 KB; settings tables,
  per-bundle history, files). Use it for history; this guide is the shorter code map.
- [LIVING-ECONOMY-PERSISTENCE.md](LIVING-ECONOMY-PERSISTENCE.md): the economy's own row split, migration, compaction.
- [SQLITE-WRITE-DIAGNOSTICS.md](SQLITE-WRITE-DIAGNOSTICS.md): slow-write recorder, stop that could not save, background WAL
  checkpoints (its `tools/ClientSETUP/scripts/EvEJSConfig.bat` no longer exists).
- [MEMORY-RUN.md](MEMORY-RUN.md): recording a memory-growth run.
- [FLEET-SCALE.md](FLEET-SCALE.md): measured tick costs, time dilation, caps (history; its `nativeSubwarp.js` and `nativeSubwarpPlanCurrency.test.js` no longer exist).
- [SANDBOX-SETTINGS.md](SANDBOX-SETTINGS.md): server multipliers (start ISK, rat loot, job speed).
- `packaging/docs/X_EVE.md`: xEve design text (ledger, inbox, scheduler); its "defaults to `false`" line is stale, the
  default is true (docs-fix list).
- `packaging/docs/CONFIGURATION.md` (mod-era configuration text) and `packaging/docs/PERFORMANCE.md` (older perf text):
  not checked line by line against the schema; prefer `XEVE` and this guide.
- [LU Corp agent guide](LU-CORP-AGENT-GUIDE.md): corp row groups and corp settings (sections 2 and 6).
