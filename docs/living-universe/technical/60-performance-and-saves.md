# Performance, scheduling, saves and world reset: technical reference

Plain-words pages: [performance and scheduling](../guide/60-performance-and-scheduling.md), [saves and world reset](../guide/61-saves-and-world-reset.md). Full file list: [file index](90-file-index.md).

- **Baseline:** b4252629, the installed b20.1. Settings defaults on this page were re-checked against the 261123.5 head (`db086ca02`) on 23 Nov 2026 (VERIFIED, config files and constants read). Line numbers drift; newer rows cite symbols instead.
- **Source:** report by LU Performance Docs (99966b93), a read-only copy working from LU Performance's handoff and reviews, 6 Nov 2026. Reviewed by the Documentation Orchestrator, who sampled 14 claims against the code; all values were correct, though a few line numbers drift by one or two.
- **Labels:** **A** means performance and scheduling, **B** means saves and world reset.

## Second-pass test evidence

See test results (kept with the team notes), run on 6 Nov 2026 on a build that contains the installed code. They are docs evidence only. Reset, backup-freshness and wizard tests passed.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at an earlier commit. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| xEve load governor | `minimumSamples` and `sampleCount` both default 20. Modes follow the p95 of the last 20 tick gaps; the latest tick alone triggers emergency (`emergencyShedMs`) and unplayable (`unplayableMs`). The first-pass report said "typical late ticks"; this is the p95. | `server/src/services/xEve/xEveLoadGovernor.js` |
| Materialization count | The 6-per-tick count resets at `openPass`, so "per pass" and "per tick of the population pass" are the same cycle. See the flight page. | `ambientTraffic/livingUniverseRuntime.js` |

## Bundle 22 additions and corrections (installed 9 Nov 2026)

Code `6a309ae6` (bundle 22 stack), installed on a fresh owner world on 9 Nov 2026 with LU Standard Market v1 and NPC restock on. Sources: `reports/second-pass/bundle-22-report-A.md` and `-B.md` (LU Docs bundle 22 Specialists, read from git objects); 14 numbers re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, it wins.

| Topic | Fact | file:line |
| --- | --- | --- |
| Saves off the game thread (#272, #361) | Direct lane (`EVEJS_PERSISTENCE_DIRECT`, default on) + fence queue (`EVEJS_DURABLE_FENCE_QUEUE`, default on): journal + apply in one worker transaction, one FIFO; backlog 8 ops / 16 MB (a stale comment near the backpressure check in `gameStore/index.js` says 16 ops or 64 MB); sync wait 5 s, drain 20 s; a fence answers durable only after the worker acknowledged the batch, also when it is asked again with nothing new written (#410: that re-fence used to answer durable early); capsuleer records in `capsuleerRecoveryState` (one-time copy, legacy read fallback). | `server/src/gameStore/persistenceWorker.js`; `gameStore/index.js` (`DURABLE_FENCE_QUEUE`, direct-lane switch, backpressure check); `capsuleerRecovery/state.js` |
| Clean economy stop (#388) | Economy pulse stopped, awaited ≤ 5,000 ms, forced checkpoint, then store flush; writes refused after store shutdown. | `livingEconomyRuntime.js`; `server/src/network/tcp/gameRuntimeLifecycle.js` |

## Review budgets (10 Nov 2026)

Performance review limits used to accept or reopen changes. They are review rules, not settings; the game does not enforce them.

| Topic | Fact | file:line |
| --- | --- | --- |
| NPC think budget per hull (#360) | Review limit: p95 ≤ 2 ms per NPC think for every hull except logistics hulls, which may use p95 ≤ 3.5 ms (their extra cost is the repair-follow movement plan and the assistance lane, measured 2.3-3.3 ms). Guard: in the logistics fight harness (4 wings × 8 hulls, 300 s) the whole-tick p95 must stay ≤ 15 ms of the 100 ms tick. Breaking either limit reopens #360. The engine limits are unchanged: 2 ms NPC think slice and at most 3 controllers per scene per tick (`tickBudgetMs` is the scheduler tick budget for a scene, not a per-NPC figure; INFERRED from the name and use). Exception: a scene in combat uses the fixed combat limits instead (`combatTickBudgetMs` 8 ms by default, `EVEJS_NPC_COMBAT_TICK_BUDGET_MS` 1-20; `combatMaxControllersPerTick` 512, `combatMinControllers` 8, `combatBacklogControllers` 64). | `server/src/space/npc/npcBehaviorScheduler.js` (`resolveNpcBehaviorSchedulerLimits`: `tickBudgetMs` 2, `maxControllersPerTick` 3) |

## Tick timer

Space ticks use a plain repeating 100 ms timer (`startTicking()` in `server/src/space/runtime.js`, `setInterval`). The tick deadline scheduler and regional freight worker of PR #424 are not part of LU: that PR was merged on 10 Nov 2026 into a separate stress-test branch, not into LU's code line.

## Bounded mining mission fences

Mining mission saves explicitly request `flushTableSync(table, { syncWaitMs })`.
`persistenceTickSyncWaitMs` (X-Eve setting, env
`EVEJS_PERSISTENCE_TICK_SYNC_WAIT_MS`; not set in `config/xeve.json`) defaults to 250 ms, clamped to
50–1,000 ms. One call deadline covers both waiting for an older batch and
submitting its newer dirty rows. A timed-out opted-in batch remains queued and
returns `success:false, pending:true, busy:true, timedOut:true`; the mission store
reports `MISSION_FLUSH_PENDING`. That retryable wait produces no sync-flush ERR.

Opted-in waits share one process-wide token bucket with that capacity and the
same number of milliseconds refilled per wall second. A rolling one-second
ceiling also prevents the initial burst plus refill from exceeding the configured
spend. Empty credit returns pending without waiting. The ceiling coalesces
charges per wall millisecond in a fixed 1,001-slot ring; it can conservatively
delay a retry beyond the point when a plain token bucket has refilled. It follows
monotonic wall time, including mission timer and pulse continuations, with no
space-tick entry/exit hook.

Pending hold and return receipts remain unsettled. Repeated visits re-fence the
same unchanged row, and assignment, miner release and successful replies wait for
durability. Pending ice assignments retain their queued after-image. Closed
receipts awaiting their fence stay in the work list and are excluded from pruning.
No successful fence answer is cached; newer writes require a new acknowledgement.
Repeated pending fences on the same unacknowledged batch short-circuit until its
worker acknowledgement or failure clears that batch's pending marker.
Slow-fence warnings retain their per-table minute throttle and report a count.

## Population saves during play

Retirement keeps its queued journal handoff. Its synchronous fallback, the
replacement identity and activation saves, gas extraction and cargo saves, and
the capsuleer loss and recovery fallback share the same wait budget. A timeout
leaves the step pending. A pilot cannot draw a fit before the replacement
identity is durable. A retry of the cargo transfer adds only the missing gas.
Recovery retries the staged arrival or loss record before publishing its new
phase. The one-time capsuleer copy keeps reading legacy rows until its marker
is durable.

`EVEJS_LU_BOUNDED_CHECKPOINT=0` restores the previous wait limits. Other
population custody, economy, stock and X-Eve fences retain their existing
5 s wait, as do ordinary startup, shutdown and administrative saves.
The worker-off main SQLite connection retains its existing 5 s busy timeout.

## Resumable economy checkpoints

Economy state checkpoints and eligible same-token stock transactions use the
same process-wide budget as mining missions. A pending checkpoint owns its
unchanged receipt until a later fence succeeds. A clean economy cache, or an
intervening non-durable pulse save, cannot acknowledge an owed durable fence.
Pulse continuations retain completed stage outputs while the current stage is
WAITING. Real write and I/O failures retain their diagnostics.

A waiting source checkpoint compares only its named records before adoption.
An unchanged record needs another fence; a changed or missing record is saved
before acknowledgement. Checkpoint owners are limited to 4,096, with completed,
failed or abandoned owners released. Overflow keeps the 5 s fence and reports a
count in a minute-throttled warning.

Background source-journal checkpoints queue without a synchronous fallback. The
X-Eve source prerequisite keeps its target generation and defers the sink without
opening its failure circuit. Job-linked events carry a durable retry
identity (the producer intent key below) and queue on the shared bucket. Since b26 (#438 option B) jobless
events queue too: held under `jobless:<eventID>` and published by the sweep below. Only events past the
4,096-entry cap keep the 5 s fence, labelled `economy.source-addEvent-438`.
Within a running process, pending job-linked events retain their ID and source
epoch. Their waiting-owner map holds at most 4,096 entries, releases entries on
success or a real failure, and never evicts a pending identity. At capacity, new
events use the original 5 s path without another entry; an overflow count and a
once-per-minute warning report this. Jobless events stay distinct.
Producer identity is not restart-safe: a resend after a pending save and a
crash can allocate a new event ID.
Periodic X-Eve handoffs keep retrying busy/timed-out work without a false durable
timestamp or HANDOFF_STALLED. Durable replies still wait for acknowledgement.

Stock fences throw tagged pending errors while retaining their queued
after-state. Same-token adoption returns the committed items, status and receipt
identity. The short wait belongs to the explicit transaction/batch caller:
another caller's pre-fence defaults to 5 s. A pending market intent keeps its
trade ID, escrow and already-debited broker fee; daily fee-budget spending is
counted once. Quote freshness and terminal refusal checks still apply on resume.

Genesis remains a 5 s boot/reconciliation operation. Its actor fields stay at
the before-projection until original grant/issue tokens can be adopted, with the
original granted/issued counts. The orphan-issue sweep waits for the genesis
marker so it cannot return issues awaiting that adoption. Other freight, custody and refit owners,
X-Eve durable scheduling/ingestion/quarantine, ledger rollback and automatic
recovery keep their 5 s fences.

**Producer intent key (#452, refs #438).** `addEvent` for a job event stores a `producerKey` (sha1 of source epoch,
kind, job and details, plus an occurrence token for `freight_route_recovered`) on the source-journal row in the same
batch. After a restart `reconcileSourceJournal` rebuilds the pending map from the rows that still carry a key, so a
re-offer reuses the same event ID. The key is cleared on ack and on hard failure and is stripped from the X-Eve payload.
Owned identities queue (`background: true`, caller `economy.source-addEvent`) and go pending on the shared 250 ms
bucket. b26 #438 option B: a jobless event (no job, so no producer ever re-offers it) takes the key
`jobless:<eventID>`, saved as `producerKey` on its row in the same append. With the worker busy it is held and
`addEvent` RETURNS it, so the caller's later writes still run. The sweep below publishes it to X-Eve and
releases it (at the first completed pulse with a durable journal, oldest first, at most 64 per sweep, no receipt lookup; at most 2,048 jobless holds, beyond that today's 5 s path), and a restart rebuilds it
from the key. The only consumer, X-Eve `observe_event`, folds commutative counters, so a late publish changes no
total; the Monitor's X-Eve counters lag by about a pulse. Crash window: the caller's state save can land before the
journal save, so a crash in between loses that event for good (one X-Eve observation count, no money or stock); the
next boot counts such gaps (economy-state next event number minus the journal's) and logs one WARN. Before b26 such an event waited up to 5 s, then threw
pending anyway, which skipped the caller's later writes and left X-Eve without it until a boot reconcile. Only
events past the 4,096 cap keep the 5 s foreground fence (caller `economy.source-addEvent-438`). Still 5 s, by design: ledger commit/createAccount/recover, rekey, bridge
drain/reconcile, `recoverPersistence`, `replaceSourceJournal`, genesis, `xEveState`, `runDueWork` quarantine saves
(timer-driven, failure path) and X-Eve `scheduleWork`/`ingestEvent` `durable: true` saves (no live caller). The key covers job events only; the
about 34 jobless call sites are not covered and can still duplicate after a restart (pre-existing). Two
identical-looking events collide only while the first is still pending. An offer the producer never repeats (it mutates the job first and swallows the pending) is released once it has gone 4 completed economy pulses without a re-offer (a pulse counts only when it finishes with no failed stage while X-Eve production is running, so a long pulse interval, a late first pulse after boot or an X-Eve pause does not age it), the source journal is durable and X-Eve holds the event (live ingest or the bridge reconcile replay). The sweep runs once per completed pulse, outside `addEvent`, with at most 128 receipt lookups and at most 8 catch-up replays of rows X-Eve never took, so a busy worker cannot fill the 4,096 slots; a leftover key after a failed clear survives
until the next restart, where `rebuildPendingSourceIntents` reads it back as a pending entry aged from the boot (not from the row's time), and the same sweep releases it under the same conditions.

Fence options carry a constant caller tag independently of opting into the
budget. Tagged save phases identify `waitDirect:<table>:<caller>` and the per-table
minute-throttled WARN includes that caller and its count. Untagged calls retain
the existing `waitDirect:<table>` label and WARN format. Nearby deferred economy
sites have `-438` tags with no short-wait option; population sites default to
untagged. Economy and population share `npcRuntimeState`, so table name alone
cannot attribute a long wait. The census classifies deferred sites as
`tick-sync-5s-430d`; genesis is `boot-reconcile`, reset rollback is `admin`.

Sources: `server/src/_secondary/persistenceSyncBudget.js`,
`server/src/_secondary/miningMissions/miningMissionStore.js` and
`miningMissionAuthority.js`; the small `gameStore/index.js`, `tableRepository.js`
and `durableHandoff.js` option/deadline forwarding seams. Economy ownership is in
`livingEconomyRuntime.js`, `livingFactionCheckpoint.js`, `livingFactionEconomy.js`
and `livingEconomyPulseRegistry.js`; stock adoption is in
`livingCorporationStock.js`, `livingFactionResources.js`, `livingDeploymentStock.js`
and `livingDeploymentSupply.js`. `xEveState.js`, `xEveRuntime.js` and
`xEveEventBridge.js` preserve the source-before-sink pending boundary.

## Bounded stock custody (b31)

Tags: **V** = read in code on branch `work/b31-sf-int2` (23 Nov 2026), **I** = inferred. Nothing here was measured on a 10k world yet (the OFF/ON pair is booked with the Test Orchestrator).

| Topic | Fact | File |
| --- | --- | --- |
| What it is (V) | A custody operation that opts in (`ledger.boundedStage(callerType, run)`) stages its stock fence as a queued journal handoff and leaves ONE owed mark per table instead of waiting for the save. `stageFences`/`isStockStagedDurable` already existed for freight; this generalises them. | `livingCorporationStock.js`, `_secondary/stockOwedMark.js` |
| Who opts in today (V) | Salvage fleet cargo credit (`livingSalvageFleet.js` via `livingFactionEconomy.adjust` with `boundedStock: true`) and planetary lane accrual (`planetaryOperators/runtime.js`, caller type `stock.planetary`). Everything else keeps its own synchronous fence. | files above |
| Owed mark (V) | `{ epoch, sinceMs }`. Later staged ops raise the epoch to the newest mark; `sinceMs` stays the oldest op's. Durable when the table's journal epoch passes it. A failed batch never reads durable (the store re-dirties its rows, `gameStore/index.js` `handleDirectLaneFailure`). | `stockOwedMark.js` |
| While owed (V) | One caller type per pass takes the checkpoint-budget token (ticket fairness, so a caller always last in tick order is not starved); everyone else gets the retryable `STOCK_FENCE_OWED_REFUSED` error before anything is staged (callers keep their intent and replay the same token). Readers that feed other tables are refused the same way and never take the token. | `stockOwedMark.js`, `persistencePending.js` |
| Deciding readers (V) | `deploymentSupply.canDepart` pays one synchronous fence while a mark is owed, then reads as before (a still-pending fence falls back to the cache read, never to "no hull"); the spawn gate uses `departureState` and refuses the spawn for one pass on "wait" (transient supply refusal); the replacement-demand latch `stockCreditedAtMs` is set only when no fence is owed; a salvage job records `creditedTypeIDs` only when no fence is owed. | `livingDeploymentSupply.js`, `livingDeploymentSettlement.js`, `livingSalvageFleet.js` |
| Age cap (V) | A mark older than `livingUniverseStockOwedMaxMs` (default 15000 ms) is dropped; the caller pays one synchronous fence and the log gets one `owed fence stuck` warning per episode. | `stockOwedMark.js` |
| Shutdown (V) | After the in-flight economy pulse is awaited and before the final economy checkpoint, `dropOwedMark` pays an owed fence synchronously. | `livingEconomyRuntime.js` (shutdown) |
| Row-scoped custody fence (go1q 76) | A custody transaction opened by `livingFactionResources.transaction` used to fence the whole dirty set of `livingCorporationStock`, so rows another writer had left dirty rode along and the game thread waited for them (the 5 s sync-fence deadline, `FLUSH_ERROR` on a disk stall). It now opens a gameStore write scope around its write-apply loop (`beginWriteScope`, opened after `run()`; store TTL 10 s) and fences with `onlyKeys` = the row keys its own writes marked, taking the synchronous row-scoped `flushStock` path (the queued handoff cannot scope, so unscoped fences keep handoff-first). It falls back to the whole-dirty-set fence when the scope expired (over 8 s) or a caller already supplied `onlyKeys`. The scoped fence expands sibling chunk rows of a subsplit table in one pass over the dirty set, not per key (a 4,000-key bulk fence: about 1.5 s of game-thread CPU before, about 30 ms after), and a held table answers `busy` so `flushStock` retries instead of failing. Same saved data; rows outside the scope stay dirty for the table debounce. | `livingFactionResources.js`, `livingCorporationStock.js`, `gameStore/index.js` |
| Settings (V) | `livingUniverseStockCustodyBounded` (boolean, default `true` on the 261126.2 port (owner order 29 Nov; it was `false` from b35 to the port), env `EVEJS_STOCK_CUSTODY_BOUNDED`; `false` = no staging at all, every op fences itself as before). `livingUniverseStockOwedMaxMs` (number, default 15000, 1000-600000, env `EVEJS_LIVING_UNIVERSE_STOCK_OWED_MAX_MS`). Both resolved in `resolveDefaultLedgerOptions`; an unset config adds no keys. | `config/schema/xeve.js`, `config/xeve.json` |
| Admission budget (V) | The owed mark uses its OWN checkpoint budget (no-op persist, driven by the same pass as the LU runtime's), never the LU runtime's budget. | `livingUniverseRuntime.js` |
| Counters (V) | `ledger.custodyCounters()`: `staged`, `refused`, `readerRefused`, `ageSync`, `settleFences`, `departureWaits` (`staged` also counts already-durable stagings; a departure wait counts in `readerRefused` and `departureWaits`). One `[StockCustody] ...` line per 60 s of simulated time, written by the next event, so a quiet world prints nothing. | `livingCorporationStock.js` |
| Pending is not failure (V) | Catches that used to count a pending fence as a failure now skip it: deposit settlement counter, market intake 60 s backoff, planetary lane failure (retry in 1 s), exotic accrual report, LU mission stock credit (kept on the account as `luMissionStockOwed` and replayed), tackler refit intent, held-fit returns. Two more ride as SEPARATE commits, not in the first install set: the safe-return tick retrying a pending fence at 5 s instead of 1 s (F14) and the manufacturer trip `lastError` (F11). | see `CHANGELOG.md` and `docs/changelog/` |
| Token collision log (V) | `settlementFailed` writes one `[LivingEconomy] token collision deposit=...` line per deposit per start for `FACTION_TOKEN_COLLISION` (deposit fields, trimmed plan, first four stack frames). Log only. | `_secondary/collisionSite.js` |
| Not done (I) | Deployment issue/credit (which feed ship spawning) stay on the synchronous fence until the 10k OFF/ON pair is green; ship-exchange `upgradeRuntime` still reports pending as a warning. | |

Port 261126.2 opt-ins: `faction.advanceUsageClock` (`stock.faction`), `planetary.upsertLane` and lane accrual (`stock.planetary`; the planner treats a pending/refused lane fence as "retry next pass", no failure count). The installer sets the key to `true` explicitly in existing worlds (`tools/lu-update/set-custody-bounded-on.py`).

Rollback: `livingUniverseStockCustodyBounded: false` (or `EVEJS_STOCK_CUSTODY_BOUNDED=0`), restart. New keys in `config/xeve.json` are merged by the updater; check the post-update value before relying on the default.

## Bundle 23 additions

| Topic | Fact | file:line |
| --- | --- | --- |
| Timer named in lag lines | A wrapped timer that holds the main thread for `SLOW_TIMER_MS` 250 ms or more is recorded and named in the `[TickGap]` line that used to end "cause unknown". | `server/src/utils/mainThreadBlockLedger.js`; `server/src/space/tickStallWatch.js`; `docs/FLEET-SCALE.md` |
| Stop that could not save | A shutdown save blocked by a locked database is retried within `DEFAULT_RETRY_BUDGET_MS` 8,000 ms (env `EVEJS_SHUTDOWN_FLUSH_RETRY_MS`), backoff 250, 500, 1,000, 2,000, 4,000, 5,000 ms. A table still unsaved is named in an ERROR, the stop exits non-zero and the next start reports it. | `server/src/gameStore/shutdownCommit.js`; `server/src/gameStore/index.js`; `docs/SQLITE-WRITE-DIAGNOSTICS.md` |
| Scheduler helper keeps going | A scheduler save that fails with "database is locked" is retried instead of ending the helper (WARN from attempt `RETRY_WARN_ATTEMPT` 5); a helper that will not start is restarted every `DEFAULT_SLOW_RESTART_DELAY_MS` 30,000 ms with a log line. | `server/src/services/scheduler/durableScheduler.js`; `durableSchedulerProcess.worker.js`; `docs/changelog/durable-scheduler-retry.md` |
| Belt seeding save | Seeding a belt writes one row per new rock, not the whole system's mining state (about 2 MB and 250 ms at 5,700 rocks before). | `server/src/services/mining/miningRuntimeState.js`; `docs/MINERAL-RESERVES.md` |

## Bundle 24 additions

| Topic | Fact | file |
| --- | --- | --- |
| Epoch-ack window (fixed) | Resumable fences keep `getTableJournalMark(table)` (batches taken, the one in flight included), read before the handoff; the retry waits until `getTableJournalEpoch(table)` passes it. Keeping the epoch let the ack of an older in-flight batch of the same table pass it (direct lane, bundle 22 A2 to b24). An unusable mark falls back to the epoch. | `server/src/gameStore/index.js`; `server/src/gameStore/durableHandoff.js`; `server/tests/b24EpochAckWindow.test.js`; `docs/FLEET-SCALE.md` |
| Direct-lane reset race (fixed) | After a failed direct batch, a fence that submitted the next batch before the worker handled `direct-reset` read the stale failed slot and failed that batch on the main thread while the worker committed it (read as "table not committed" at shutdown). The reset slot no longer fails the next batch. | `server/src/gameStore/persistenceWorker.js`, `persistenceWorker.worker.js`; `server/tests/b24DirectResetRace.test.js` |
| Budgeted mining diff | A debounce save of `miningRuntimeState` runs as a cursor: at most `EVEJS_BUDGETED_DIFF_SLICE_BYTES` (default 256 KB in b24, 128 KB since b25) serialised per event-loop turn, committed as ONE batch at the end; rows written while the cursor is open are diffed again; a root write drops the cursor; `flushTableSync`, durable handoffs, `flushDurably` and shutdown finish an open cursor in their own turn. `EVEJS_BUDGETED_DIFF=0` restores the one-shot diff (b23 soak: about 290 rows, 2.9 MB, 245 ms typical, 676 ms worst). Known gap: a cache object changed in place without `write()` after its slice is not re-diffed. | `server/src/gameStore/index.js`; `server/src/services/mining/miningRuntimeState.js`; `server/tests/b24BudgetedMiningDiff.test.js`; `docs/FLEET-SCALE.md` (Budgeted mining diff) |
| Save-queue telemetry | `runtimeTick.outsideTick.saveQueue` per 10 s window: `depth`, `bytes`, `oldestAgeMs`, `peakDepth`, `peakBytes`, `acks`, `ackMsAvg`, `ackMsMax`, `commits`, `commitMsAvg`, `commitMsMax`. Every `[DATABASE] sync fence on ...` warning ends with `queue N batches/M MB, oldest X ms`. Fences in the scheduler or wallet helper process say "blocked the scheduler helper process (not the game thread)"; scheduler fences carry `caller=scheduler.commit` or `caller=scheduler.remove`. | `server/src/gameStore/persistenceWorker.js`; `server/src/space/runtimePerformanceTelemetry.js`; `server/src/services/scheduler/durableScheduler.js`; `server/tests/b24SaveQueueTelemetry.test.js` |
| Save-queue window per table (b31) | The same 10 s window also has `byTable`, one entry for each table that committed in it: `batches`, `mb` acknowledged, and the worker's `commitMsAvg` / `commitMsMax` per batch. It is measurement only and resets when read; the runtime-performance readout uses it to say whose batches are big and slow. | `server/src/gameStore/persistenceWorker.js` |
| Scheduler owner reclaim back-off (b31, #628) | In the scheduler helper process only, a write that finds the store owner unreachable tries the reclaim at most once per window (1 s, doubling to 8 s while unreachable, cleared by a recovery), waits 250 ms on the lock, and refuses with the typed, retryable `PERSISTENCE_OWNER_UNREACHABLE`; the dispatch pass keeps the jobs queued and retries. Wallet and world processes keep the 5 s reclaim and the raw busy error (a refused wallet write is a money path), and so do the lease keeper and the shutdown flush. `EVEJS_OWNER_RECLAIM_RATE_LIMIT=0` restores the old per-write reclaim everywhere; `=1` forces the back-off on for every role (tests). `EVEJS_OWNER_RECLAIM_RETRY_MS` sets the first window (default 1000). | `server/src/gameStore/index.js` |
| Sync-fence sites named | A `syncCallers` row for a slow call (1 ms or more) has `via`: up to six frames above the site, each path its own row, so the shared `livingUniverseState.js` fallback splits into its checkpoints; the retirement checkpoint carries `caller=lu.checkpoint`. Economy checkpoints each carry their own label (`economy.home-work`, `economy.industry-grant`, `economy.replacement-restock`, ...) instead of `economy.checkpoint-438`; the corporation stock custody fence is `stock.custody` and keeps the 5 s fence. | `server/src/utils/mainThreadBlockLedger.js`; `server/src/space/npc/ambientTraffic/livingUniverseState.js`, `livingCorporationStock.js`, `livingEconomyRuntime.js`; `server/tests/b24SyncFenceSites.test.js` |
| Bounded economy checkpoints | Two resumable economy checkpoints opt into the shared tick wait budget with `boundedWait` (`persistenceTickSyncWaitMs`, default 250 ms): a wait that runs out returns pending, the stage resumes on the next pass and is not counted STALLED or a failed pulse; once a minute per caller `[LivingEconomy] checkpoint <caller> is waiting for the save queue (pending, resumes on the next pass)`. `EVEJS_ECONOMY_BOUNDED_FENCE=0` puts them back on the 5 s fence. Callers that ignore the result, custody, startup and shutdown fences keep 5 s. | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`, `livingEconomyState.js`; `docs/FLEET-SCALE.md` |
| Scheduler job recovery line | The scheduler logs once when a job settles after logged failures. | `server/src/services/scheduler/durableScheduler.js` |

## Bundle 25 additions

| Topic | Fact | file |
| --- | --- | --- |
| One deadline per sync fence | A default direct-lane sync fence waits for the table's in-flight batch, then its own; for allow-listed LU tick-path callers both waits share one 5 s deadline (was 5 s each, up to about 10 s). Allow-list `SYNC_FENCE_ONE_DEADLINE_CALLERS` = `economy.checkpoint-438` (unlabelled `fenceEconomyState` checkpoints, salvage checkpoint) and `economy.faction-freight` (faction freight checkpoint, bounded wait). A timed-out fence stays pending; nothing is acknowledged early. All other fences keep 5 s per wait. A freight checkpoint that only timed out is pending, not STALLED. Rollback `EVEJS_SYNC_FENCE_ONE_DEADLINE=0`. | `server/src/gameStore/index.js`; `docs/FLEET-SCALE.md` |
| Mining diff slices and budgeted handoffs | `EVEJS_BUDGETED_DIFF_SLICE_BYTES` default 128 KB (256 KB measured 30-35 ms per slice on the b24 test host). `flushTableAsync(table, { budgeted: true })` spends one slice and returns `pendingDirty: true`; the mining baseline handoff (belt loads) and the moon-belt fence pass it. | `server/src/gameStore/index.js`; `server/src/services/mining/miningRuntimeState.js` |
| Off-grid fit snapshot cache (#511) | Stock 261115.2 builds mining module and drone attributes from a full Dogma fit graph (about 1 ms per module); LU services built with `cacheFitSnapshots` keep the snapshots per key (fit, crystal or drone, skill levels the fit graph applies, resource family). Cleared at `FIT_SNAPSHOT_CACHE_LIMIT` 512 fits or `FIT_SNAPSHOT_CACHE_BYTES` 20 MB (estimated). Counters in runtime-performance rows, null when off. Fresh-world test legs: 41.9% to 17.7% of one core. | `server/src/services/mining/miningOffGridCycle.js` |
| Off-grid cargo-debit fence budgeted (b26) | The off-grid mining cargo-debit fence (`virtualMiningTransactions` `flushDurably`) was the last unbudgeted `miningRuntimeState` handoff (b25 RUN 2 hour: `flushTable:miningRuntimeState` p95 268 ms); it passes `budgeted` and already retried `DURABLE_FLUSH_PENDING`, so a duty completion can wait for the cursor's slices. A handoff of 1 ms or more names its caller in `syncCallers`, marked `async`. | `server/src/services/mining/virtualMiningTransactions.js`, `server/src/gameStore/index.js`, `server/src/utils/mainThreadBlockLedger.js`; `docs/FLEET-SCALE.md` |
| Moon belt pending summary (b26) | A moon belt whose fence is pending logs one summary line a minute, `moon belts waiting for a mining save: N belt(s), M wait(s)`; other moon belt reasons keep one line per belt per 5 minutes. | `server/src/_secondary/moonBeltWarn.js`; `docs/FLEET-SCALE.md` |

## Bundle 29 additions

| Topic | Fact | file |
| --- | --- | --- |
| Runtime-performance history (b29 perf L9) | `latest.json` is still rewritten at every 10 s capture; the dated `runtime-performance-YYYY-MM-DD.jsonl` line (about 76 KB) is appended once per `EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS` (default 60,000 ms; accepted 10,000-3,600,000, anything else is the default; was every capture, about 650 MB a day). The history is a sample, not a summary: a capture whose own 10 s window held a tick, a gap between ticks or an outside-tick blocker of 500 ms or more (`NOTABLE_WINDOW_MS` = `CAPACITY_EMERGENCY_SHED_MS`) is written at once and restarts the interval (`isNotableWindow`). Files dated more than `EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS` days back (default 7, whole days 0-3,650, 0 keeps all) are deleted at the first write of each local day; only files matching that name are touched. Environment variables only, not config keys. Gate and test scripts that read the history at 10 s set `EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS=10000`. | `server/src/space/runtimePerformanceTelemetry.js` (`resolveHistoryPolicy`, `isNotableWindow`, `takeHistoryTurn`, `pruneHistory`) |
| Market route caches bounded (b29 perf L8) | The jump-count and shortest-path caches were plain maps that grew with every distinct system pair asked; they are now least-recently-used maps of at most 100,000 and 20,000 entries. A miss costs one more breadth-first search. No setting; `getRouteCacheStats()` reports the sizes. | `server/src/services/market/marketTopology.js`, `server/src/_secondary/boundedLruMap.js` |
| Mining diff time cap (T3a) | A budgeted `miningRuntimeState` slice also stops at `EVEJS_BUDGETED_DIFF_SLICE_MS` (default 8 ms; at least one row). A cursor finishes in one turn after `EVEJS_BUDGETED_DIFF_MAX_TURNS` slices (default 400; `flushStats.budgetedTurnBound`). Rock rows are cut from one bucketing per system per pass (kept on the cursor until the table is written); wildcard writes read a saved-chunk index (`EVEJS_ROWSPLIT_CHUNK_INDEX=0` = old scan; M5 holder `gameStore.savedChunkIndex`). Saved rows are byte-identical to the one-shot diff. | `server/src/gameStore/index.js`, `rowSubsplit.js`; `server/tests/t3BudgetedDiffTimeCap.test.js`; `docs/FLEET-SCALE.md` |
| Shared status copy (T3b) | `getStatus(now, { maxAgeMs })` serves the last status any read built in that window (wall clock) instead of a new census walk; opt-in only (the 10 s performance capture asks 60 s and writes `livingUniverse.statusAgeMs`; the Monitor's light read asks its own window). A light request may take a full copy, never the reverse; verify and drain reads are never served or stored; a replaced population state, or the living universe or hostility switched off or on, drops the copy. The copy's `scheduler` block is always fresh. Before: one walk per capture, ~55 ms at 10k. | `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/space/runtimePerformanceTelemetry.js`; `server/src/_secondary/luMonitor/server.js`; `server/tests/t3SharedStatusCache.test.js` |
| Evidence index steps (T3c) | The Monitor's role-work evidence build yields between its set-up pieces (`setup:access`, `setup:territory`, `setup:stations`) and after every resource flight, so its 5 ms slice can stop inside them (S10k: 628 ms slices). Status memo stats carry `evidenceMaxStepMs`, `evidenceMaxStepPart`, `evidenceOverBudgetSteps`. | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`, `livingRoleWorkContracts.js`, `livingStatusMemo.js`; `server/tests/t3EvidenceStepBudget.test.js` |

## EveJS 261115.2 base (port, 16 Nov 2026)

Stock behaviour LU takes with the port, and how LU adapts it. The port record is `docs/changelog/evejs-261115.2.md`.

| Topic | Fact | file |
| --- | --- | --- |
| Event-driven NPC thinks | Stock's `npcBehaviorScheduler`: an NPC is due on a hit (conditional hit wake), a lost lock or a due timer, or an LU order that wakes it through `npcThinkWake` (for example a mission-journey assign, redirect or return home, #507), not every tick; due controllers run most overdue first. A scene with 8 or more controllers aggressed within the retaliation memory, or 64 or more due at once, is a combat scene and uses the combat limits: at most 512 controllers per tick and a think budget per scene per tick of `LU_DEFAULT_COMBAT_TICK_BUDGET_MS` 8 ms (port decision D1; stock `DEFAULT_COMBAT_TICK_BUDGET_MS` 20 ms). Env `EVEJS_NPC_COMBAT_TICK_BUDGET_MS` overrides it: read once at load, clamped to 1..20; a value that is not a number gives 8 ms with one warning. LU keeps its module split of `npcBehaviorLoop`. | `server/src/space/npc/npcBehaviorScheduler.js`; `server/src/space/npc/npcBehaviorLoop.js` |
| Failed save retry | A failed table flush retries by itself after 4 s, then twice the previous wait, up to `FLUSH_RETRY_MAX_DELAY_MS` 60,000 ms, until a flush of that table succeeds. The retry runs through LU's flush gate: a suspended or manual-flush table is never retried, and a successful save drops a pending retry. | `server/src/gameStore/index.js` |
| Save tracking kept | LU's SHA-1 fingerprint baseline, mutation revision and `transientRows` stay; stock's `getTableWriteGeneration` and `getTotalWriteGeneration` are aliases of the mutation revision. Tables loaded early are reused at preload in the owner process only; the boot baseline fingerprints the raw SQLite text. | `server/src/gameStore/index.js` |
| Scheduler entry budget | `HANDLER_ENTRY_BUDGET_MS` 25: due durable-scheduler jobs start their handlers at once only while the current event-loop turn has spent less than 25 ms on them; later ones wait in due order for the following turns, at least one per turn; a lone job is never delayed. LU's TickGap timing runs inside it. | `server/src/services/scheduler/durableScheduler.js` |
| Upstream content saves off the tick | The Blood Stained Stars delivery check reads custody as saved and asks for a non-blocking save (stock flushed the whole `items` table); a sealed Observatory Flashpoint reward with nothing pending runs no delivery pass, and a failed pass retries at most every 30 s. | `docs/changelog/evejs-261115.2.md` (Breaks the merge did not mark) |

## Bundle 29 measurement counters

Measurement only: no setting, no player-visible change.

| Topic | Fact | file |
| --- | --- | --- |
| Written rows next to re-packed rows (M1) | Each `runtimeTick.outsideTick.rows[]` table row in `runtime-performance` gains `writtenRows`, `writtenBytes`, `deletedRows` and `maximumWrittenBytes`: the part of the re-serialised rows whose fingerprint changed and so went to the save worker, next to the existing serialised counts. | `server/src/gameStore/index.js`, `server/src/utils/mainThreadBlockLedger.js` (`recordFlushRows`) |
| Checkpoint counters (M3) | The WAL checkpointer (since b29 only the world process runs one, unless `EVEJS_SQLITE_BACKGROUND_CHECKPOINT=1`) keeps cumulative `counters` (`role`, `pid`, `checkpoints`, `framesCopied`, `busyCheckpoints`, `lockBusy`, `elapsedMs`, `maximumElapsedMs`); the storage-footprint telemetry carries the owner's copy as `checkpoint.counters`, and it appends an `"event": "counters"` record to `checkpoints.jsonl` once a minute and at a clean close (`EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS`, `0` off). See [SQLite write diagnostics](../../SQLITE-WRITE-DIAGNOSTICS.md#background-wal-checkpoints). | `server/src/gameStore/walCheckpoint.worker.js` |
| Market calls and holder sizes (M4/M5) | Each 10 s capture gains `perfCounters.market` (market daemon calls per method in that window) and `perfCounters.holders` (entry counts of long-lived holders registered with `holderSizes.register`: `gameStore.persistedRows` (total and the 16 largest tables), `luMonitor`, `mining.npcCycleSequenceByModule`, `market.refusedFactionBidLoggedAtMs` and `dogma.characterBrainVersions`; the Living Universe runtime's own indexes under `livingUniverse`; and `marketTopology`, not a registered holder but the route caches' `getRouteCacheStats()` numbers as `jump.size`, `jump.max`, `jump.evictions`, `jump.hits` and the same `path.*`, read only when that module is already loaded and `null` when it is not or the bounded caches (b29 perf L8) are not in the build). Size reads only, no walks; a failing reader reports `error` and leaves the rest. | `server/src/space/perfCountersTelemetry.js` (`readRouteCacheStats`), `server/src/services/market/marketCallCounters.js`, `server/src/utils/holderSizes.js` |
| Genesis timing line (M6) | One `[LivingUniverse] Genesis timing (created\|reconciled\|recovered): ...` server log line per start-up: wall time, JS heap and RSS after each start-up phase (at most 48 phases; heap and RSS are read at phase ends, so the maximum is the largest end-of-phase value, not the true peak). | `server/src/space/npc/ambientTraffic/livingGenesisTimeline.js`, `livingUniverseRuntime.js` |

## Bundle 29 outside PRs (#575)

| Topic | Fact | file |
| --- | --- | --- |
| Boot industry pass skips idle rows (#575) | `reconcileDurableIndustryJobs` skips a job row neither stock call can act on (`reconcileCannotActOnJob`: no durable readiness job recorded for it, and the row is missing, `installationPending`, or not INSTALLED; finished jobs, mostly), and yields to the event loop (`setImmediate`) between rows once it has held the thread `RECONCILE_YIELD_MS` 25 ms, never between the skip check and the calls. POS facility jobs are still handled per facility first. One line at the end: `[IndustryRuntime] boot reconcile: N of M job(s) skipped (nothing to reconcile), scheduled=S paused=P`. | `server/src/services/industry/industryRuntimeState.js` |

## Followup3 additions (LU 261204.1)

| Topic | Fact | file |
| --- | --- | --- |
| WAL fold pacing (W73, option A) | A fold costs about 0.44 s fixed + 0.055 ms per frame, so it is sized by the unfolded TAIL. The worker polls every `FOLD_PACE_INTERVAL_MS` 250 ms (was 1,000) and folds when the tail reaches `TAIL_PAGES` 1,500 frames (`EVEJS_WAL_TAIL_PAGES`), or, while the whole log is past the threshold, once a smaller tail has not changed for `FOLD_QUIET_MS` 200 ms (so the last tail is still folded to zero and the log can restart), or after the 90 s maximum interval. A fold that leaves a tail re-polls after 25 ms (bounded by the catch-up round cap). `EVEJS_WAL_FOLD_PACE=0` restores the old 1 s poll exactly. New diagnostics: `framesDelta` and `tailBefore` per fold, `maximumFramesPerFold` counter. | `server/src/gameStore/walCheckpoint.js`; `walCheckpoint.worker.js` |

## 1.0.2 additions and corrections

Facts below cite a 1.0.2 build; the rest of the page keeps the versions it names.

| Topic | Fact | file |
| --- | --- | --- |
| Recovery row pruning | Completed capsuleer hold and group rows older than 7 days are deleted, at most 64 per table per hourly pass; bounds memory and the boot walk. | `capsuleerRecovery/retention.js:8` |
| Stage failures past the cap | Logged once per stage name (bounded), then a throttled summary; no detail row. | `economyFailureIsolation.js` |
| Corp plan after a start | PI rates warmed in slices before planning, planet read once per rate, stall report names the parts. | `pi/piPlanning.js:110`, `planner/planningRuntime.js` |
| Start timing | `[XEve] start ready, total ...`; `[XEve] economy events read back, ...`. | `xEveRuntime.js:1388`, `xEveEventBridge.js:980` |
| Explorers and saves | No new site while more than 8 MB is queued or a batch is older than 1.5 s. | `explore/exploreWork.js:32-33` |
| Pirate home sites | No save per created site. | `pirateHomeDeposits.js` |
| Delta-save env names | The schema name wins over the short name, with one warning when they differ. | `livingEconomyRuntime.js` |
| Removed switches | xEve has no off switch, and no traffic-protection or mining-missions switch exists; old keys are ignored. | `config/manager.js` |

## Evidence for the guide page

**Evidence for section 1** — all repo locations below refer to b4252629:

- A1: `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/space/npc/npcPhysicalBudget.js`, `server/src/space/npc/npcPhysicalBudget.js`, `server/src/space/npc/npcPhysicalBudget.js`, `server/src/space/npc/npcPhysicalBudget.js`.
- A2: `server/src/space/runtime/runtimeClock.js`; `server/src/space/runtime.js`; `server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `evejs.config.x-eve.json`.
- A3: `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingPresence.js`, `server/src/space/npc/ambientTraffic/livingPresence.js`, `server/src/space/npc/ambientTraffic/livingPresence.js`, `server/src/space/npc/ambientTraffic/livingPresence.js`, `server/src/space/npc/ambientTraffic/livingPresence.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`.
- A4: `server/src/space/npc/ambientTraffic/livingModuleHost.js`, `server/src/space/npc/ambientTraffic/livingModuleHost.js`, `server/src/space/npc/ambientTraffic/livingModuleHost.js` (per-pass admission cap), `server/src/space/npc/ambientTraffic/livingModuleHost.js`, `server/src/space/npc/ambientTraffic/livingModuleHost.js`; `server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js`, `server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js`.
- A5: `config/xeve.json`; `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingEconomyWorkBudget.js`, `server/src/space/npc/ambientTraffic/livingEconomyWorkBudget.js`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`; `server/src/space/npc/ambientTraffic/livingEconomyPulseStages/26-statePersist.js`.
- A6: `evejs.config.x-eve.json`; `config/xeve.json`; `server/src/services/xEve/xEveRuntime.js`, `server/src/services/xEve/xEveRuntime.js`, `server/src/services/xEve/xEveRuntime.js`; `server/src/services/xEve/xEveLoadGovernor.js`, `server/src/services/xEve/xEveLoadGovernor.js`; `server/src/services/xEve/xEveEventBridge.js`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`; `server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`.
- A7: `config/world.json` (`tidiAutoscaler`); `evejs.config.x-eve.json`; `server/src/utils/tidiAutoscaler.js`, `server/src/utils/tidiAutoscaler.js`, `server/src/utils/tidiAutoscaler.js`; `server/src/space/runtime/scene/clock.js`, `server/src/space/runtime/scene/clock.js`.
- A8: `server/src/space/npc/npcSceneActivity.js`, `server/src/space/npc/npcSceneActivity.js`; `server/src/space/runtime/spaceRuntime/tick.js`; `server/src/services/_shared/staticTableShare.js`, `server/src/services/_shared/staticTableShare.js`; `server/src/gameStore/index.js`, `server/src/gameStore/index.js`.
- B1: `server/src/space/npc/ambientTraffic/livingUniverseState.js`, `server/src/space/npc/ambientTraffic/livingUniverseState.js`, `server/src/space/npc/ambientTraffic/livingUniverseState.js`, `server/src/space/npc/ambientTraffic/livingUniverseState.js`; `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`, `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`, `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`, `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`; `server/src/services/xEve/xEveState.js`, `server/src/services/xEve/xEveState.js`; `server/src/space/liveEvents/liveEventState.js`.
- B2: `livingUniverseRuntime.js` (`PERSIST_INTERVAL_MS`, `MAX_PERSIST_INTERVAL_MS`), `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/gameStore/index.js` (`FLUSH_DELAY_MS`, its flush timer); `config/xeve.json`; `server/src/services/xEve/xEveRuntime.js`. The 25-second example is arithmetic from the cited population formula.
- B3: `server/src/gameStore/index.js`, `server/src/gameStore/index.js`, `server/src/gameStore/index.js`, `server/src/gameStore/index.js`, `server/src/gameStore/index.js`; `server/src/space/npc/ambientTraffic/livingUniverseState.js`. Loss of never-journaled changes is a source-level inference, not a crash experiment.
- B4: `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`.
- B5: `server/src/space/npc/ambientTraffic/livingSavedWorldGuard.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js`.
- B6: `server/src/space/npc/ambientTraffic/livingUniverseState.js`, `server/src/space/npc/ambientTraffic/livingUniverseState.js`; `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`; `server/src/gameStore/rowSubsplit.js`, `server/src/gameStore/rowSubsplit.js`; `server/src/gameStore/splitStorage.js`, `server/src/gameStore/splitStorage.js`; `server/src/gameStore/index.js`.
- B7: `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`. Preservation describes the curated reset policy, not a runtime audit of every feature added since it.
- B8: `tools/living-universe/resetWizard.js`, `tools/living-universe/resetWizard.js`; `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`, `server/src/space/npc/ambientTraffic/livingWorldReset.js`; `tools/living-universe/backupStore.js`, `tools/living-universe/backupStore.js`, `tools/living-universe/backupStore.js`; `tools/living-universe/reset-npc-world.js`, `tools/living-universe/reset-npc-world.js`, `tools/living-universe/reset-npc-world.js`.

## 3. Settings and limits.

Values below are the **effective shipped play-profile values at the baseline**, after layering, not schema defaults. A deployed server's private overrides are unverified. No local profile exists in the verified source worktree. No installed world or running server was inspected.

Priority: `EVEJS_*` environment → `evejs.config.x-eve.local.json` → `evejs.config.x-eve.json` → `config/*.json` → schema. Evidence: `server/src/config/manager.js`, `server/src/config/manager.js`. Environment-only switches below have no play-profile JSON key; their values state the no-override production policy.

| Plain meaning | Setting key or constant | Effective baseline value and unit | Evidence |
| --- | --- | --- | --- |
| Population activity enabled | `livingUniverseEnabled` | true | `evejs.config.x-eve.json` |
| Economy enabled | `livingEconomyEnabled` | true | `evejs.config.x-eve.json` |
| Conflict, campaigns, protection and roaming enabled | `livingConflictEnabled`, `livingConflictCampaignsEnabled`, `livingConflictRoamingEnabled` | all true | `evejs.config.x-eve.json` |
| Hired-crew master switch | `industrialHirelingsEnabled` | false; child crew switch alone does not establish availability | `evejs.config.x-eve.json` |
| Mining-crew child switch | `industrialMiningCrewsEnabled` | true (the former virtual-production switch did nothing and was removed) | `evejs.config.x-eve.json` |
| Live-event framework enabled | `liveEventsEnabled` | true | `evejs.config.x-eve.json` |
| Requested population | `livingUniversePopulationSize` | 10,000 pilots since b35 (was 5,000); target ceiling, not a counted live population. The LU Monitor pilot count card can set it in `evejs.config.x-eve.local.json` for the next start | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` (`getPopulationTarget`) |
| Allowed population sizes | `POPULATION_SIZES`, `clampPopulationTarget` | 1,000–5,000 pilots in 1,000-pilot steps, then 10,000, 15,000 or 20,000. Between sizes: nearest 1,000 up to 5,000; above 5,000 the size below (12,000 -> 10,000) | `livingUniverseRuntime.js` (`POPULATION_SIZES`, `clampPopulationTarget`); `server/src/config/schema/xeve.js` (`livingUniversePopulationSize`, `allowedValues`) |
| Memory by pilot count | `MODEL` (pilot count card) | 5,000 measured: 3.5-4 GB running, 5.5-6 GB at start-up, about 4 GB written per hour. Each extra 1,000 pilots: about +0.15 GB running, +0.25 GB at start-up, +0.75 GB/h written (estimates, not measured) | `server/src/_secondary/luMonitor/pilotCountChoices.js` |
| Ordinary physical reservations per system / shared global | `livingUniverseMaxMaterializedPerSystem` / `livingUniverseMaxMaterializedGlobal` | 128 / 360 ships | `evejs.config.x-eve.json`; `server/src/space/npc/npcPhysicalBudget.js` |
| Extra capacity for involved reservations | `OVERFLOW_FRACTION`, `OVERFLOW_MINIMUM`, `limitFor` | add max(12, ceil(limit × 0.5)) ships: 192/system, 540/global at shipped limits | `server/src/space/npc/npcPhysicalBudget.js` |
| Normal creation batch | `livingUniverseMaterializationsPerTick` | 6 flights/pass; exemptions exist | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |
| Physical creation time guard | `SPAWN_BUDGET_MS` | 8 ms/pass; check between creations, first creation can proceed | `server/src/space/npc/ambientTraffic/livingPresence.js` (`SPAWN_BUDGET_MS`); `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |
| Creation retry / maximum placement hold | `RETRY_MS` / `HOLD_MAX_MS` | 3,000 / 90,000 ms; actual hold policy also depends on observation | `server/src/space/npc/ambientTraffic/livingPresence.js`, `server/src/space/npc/ambientTraffic/livingPresence.js` |
| Spread start-up (b29, L15) | `livingUniverseGenesisSliceMs` (env `EVEJS_LIVING_UNIVERSE_GENESIS_SLICE_MS`) | 250 ms per 1 s pass (0-1000; 0 = one-go start-up as before). Population build or load runs in slices; pilots appear when done; `formatStatus` answers "Living universe is starting up: pass k of about N, next ...". A slice that ends unfinished runs one full GC once the heap has grown 512 MB since the start-up began or its last GC (`[BootGc] genesis-slice-N ...`), never while a player is in space (logged once, retried next slice); `EVEJS_BOOT_GC=0` turns it off. A new world's first ship-stock step stays one piece, once (2.47-2.85 s measured at 5k; ~10 s at 20k is a straight-line estimate). Measured at 5k (19-20 Nov): peak memory (VmHWM) 3,384 MiB sliced vs 3,699 MiB one-go; the slice GC did not fire at 5k (it is a safety net for bigger worlds), the 5k saving comes from the boot GCs. | `server/src/config/schema/xeve.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` (`genesisGarbageCheck`, `formatStatus`) |
| Start before logins (b29 gate A) | env `EVEJS_LIVING_UNIVERSE_BOOT_START` (not a setting; `0` = old order) | The Living Universe start-up (the sliced build or load above) runs before the server accepts logins, so "EveJS Elysian is running!" follows the LU start-up lines; logins open about 10-15 s later at 5k-10k (more on a new 15k/20k world) and AI pilots are there from the first login. Log `[LivingUniverse] AI pilots started before logins opened: N ms in K slice(s), largest M ms; boot saves settled in N ms.`; a restart that re-plans logs `[LivingUniverse] Saved world re-planned, not recovered as is: <reasons>.` If it keeps failing or passes 120 s: WARN `[LivingUniverse] Start-up before logins stopped (...) ... logins open now and the first passes finish it.` `livingUniverseGenesisSliceMs` still sizes the slices. | `server/src/space/npc/ambientTraffic/livingBootStart.js`; `livingUniverseRuntime.js` |
| Due-flight time allowance | `livingUniverseSchedulerBudgetMs` | 8 ms: since b29 the smallest budget a pass gets and the most one call of the flight step may use in one tick (was 8 ms/pass); before recovery deductions; the player-observed lane is not charged to it (it has the budget below, #18) | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |
| Player-observed lane budget (#18) | `livingUniverseObservedFlightBudgetMs` / `EVEJS_LIVING_UNIVERSE_OBSERVED_FLIGHT_BUDGET_MS` | 10 ms per pass (0-50; 0 = uncapped, same order, nothing carried). The lane ticks the flights nearest a player first (involved, just jumped in, nearest) and carries the rest to the next pass, where they lead their class oldest-first; a flight is served within one pass per flight the lane can tick (a sustained involved/jump-in backlog can delay ordinary ones further), so nothing is hidden; a single flight already under way (a materialisation) can overrun it. Status: `scheduler.observedFlightBudgetMs`, `scheduler.observedCarryOver`, `metrics.observedFlightsDeferred` / `lastObservedFlightsDeferred` | `server/src/config/schema/xeve.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` (`getObservedFlightBudgetMs`, `orderObservedFlights`) |
| Due-flight count allowance | `livingUniverseMaxDueFlightsPerTick` | 64 flights per call of the flight step since b29 (was per pass; a pass calls again while flights are due and its budget lasts); up to 256 queue pops | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |
| LU pass slicing (b29 L5) | `livingUniverseTickSliceMs` / `EVEJS_LIVING_UNIVERSE_TICK_SLICE_MS` | 10 ms per 100 ms tick (0-50; 0 = the whole pass in one tick). The once-a-second pass runs its stages in their usual order across the ticks of its second; a pass that would not finish inside its second gets up to 3x the budget per tick (`SLICE_STRETCH`); a server stop finishes the pass in flight, then the economy drains | `server/src/space/npc/ambientTraffic/livingModuleHost.js` (`resolveSliceBudgetMs`, `SLICE_STRETCH`, `finishPassInFlight`) |
| Due-flight budget per 1,000 flights (b29 L5) | `livingUniverseFlightBudgetPerThousandMs` / `EVEJS_LIVING_UNIVERSE_FLIGHT_BUDGET_PER_THOUSAND_MS` | 15 ms per second per 1,000 flights (0-200; 0 = the old fixed `livingUniverseSchedulerBudgetMs` per pass); `livingUniverseSchedulerBudgetMs` stays the floor and the per-tick most. Both new keys at 0 = the pre-b29 pass exactly | `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `livingModules/livingUniverse.js` |
| Pass telemetry (b29 L5) | status | Module host `slicing`: `budgetMs`, `passInFlight`, `slices`, `passes`, `slicedPasses`, `maxSliceMs`, `lastPassSpanMs`, `maxPassSpanMs`, `stretchedSlices`, `recentPassSpanP50Ms`, `recentPassSpanP95Ms`, `passesLastMinute`; LU `scheduler.metrics`: `stageMs`, `lastPassSpanMs`, `lastPassFlightBudgetMs`, `lastFlightCalls` | `livingModuleHost.js`, `livingUniverseRuntime.js` |
| Replacement share of due scheduling | `livingUniverseReplacementSchedulerSharePercent` | 75 percent | `config/xeve.json` |
| Pilot presence synchronization batch | `livingUniversePilotSyncBatchSize` | 128 records/pass in incremental mode | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |
| Off-grid travel / activity speed | `livingUniverseOffGridTravelTimeMultiplier` / `livingUniverseOffGridActivityTimeMultiplier` | 1 / 1, dimensionless | `evejs.config.x-eve.json` |
| Main space timer / population pass | `RUNTIME_TICK_INTERVAL_MS` / descriptor `tickIntervalMs` | 100 / 1,000 ms | `server/src/space/runtime/runtimeClock.js`; `server/src/space/npc/ambientTraffic/livingModules/livingUniverse.js` |
| Slower dependent modules per pass | host admission cap | 1; equally fast consumers exempt | `server/src/space/npc/ambientTraffic/livingModuleHost.js` (per-pass admission cap) |
| Economy pulse | `livingEconomyPulseSeconds` | 15 s; no overlapping pulse | `config/xeve.json`; `livingEconomyRuntime.js` (`livingEconomyClamps.pulseSeconds` read) |
| Economy cooperative slice | `livingEconomyWorkBudgetMs` | 4 ms between checkpoints, not a whole-pulse ceiling | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingEconomyWorkBudget.js` |
| Bootstrap / regular stock reconciliation batches | `livingEconomyStockBootstrapBatchSize` / `livingEconomyStockReconcileBatchSize` | 1,000 / 320 rows | `config/xeve.json` |
| Full stock reconciliation / route planning | `livingEconomyFullStockReconcileSeconds` / `livingEconomyRoutePlanningSeconds` | 14,400 / 300 s | `config/xeve.json` |
| Economy telemetry cadence / retained snapshots | `livingEconomyTelemetryIntervalSeconds` / `livingEconomyTelemetryRetentionSnapshots` | 600 s / 24 snapshots (4 h; was 1,008 = 7 days, a ~33 MB row rewritten whole every interval) | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyTelemetry.js` |
| Economy freight limits | `livingEconomyMaxActiveJobs` / `livingEconomyMaxJobsPerPulse` | 320 active jobs / 24 jobs per pulse | `config/xeve.json` |
| Roaming work budget / transitions / presence checks | `livingConflictRoamingWorkBudgetMs` / `livingConflictRoamingMaxTransitionsPerTick` / `livingConflictRoamingMaxPresenceChecksPerTick` | 1.5 ms / 16 transitions / 192 checks per pass | `config/xeve.json` |
| Live-event pass interval / budget / jobs | `liveEventsSchedulerIntervalMs` / `liveEventsSchedulerBudgetMs` / `liveEventsMaxJobsPerPass` | 5,000 ms / 2 ms / 8 jobs | `config/xeve.json`; `server/src/space/liveEvents/liveEventRuntime.js` |
| Active live-event caps | `liveEventsMaxActiveGlobal` / `liveEventsMaxActivePerSystem` | 2 global / 1 per system | `config/xeve.json` |
| xEve pass interval / budget / jobs | `xEveSchedulerIntervalMs` / `xEveSchedulerBudgetMs` / `xEveMaxJobsPerPass` | 1,000 ms / 2 ms / 32 jobs | `config/xeve.json`; `evejs.config.x-eve.json` |
| xEve durability schedule | `xEveDurabilityIntervalMs` | 2,000 ms; stalled handoff classified after twice this interval | `config/xeve.json`; `server/src/services/xEve/xEveRuntime.js`, `server/src/services/xEve/xEveRuntime.js` |
| xEve pressure window | `xEveTickSampleCount` | 20 recent tick intervals | `config/xeve.json`; `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve warning / overload | `xEveTickWarningMs` / `xEveTickOverloadMs` | p95 at least 120 / 130 ms after warm-up | `evejs.config.x-eve.json`; `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve immediate shedding / unplayable | `xEveEmergencyShedMs` / `xEveUnplayableMs` | latest tick at least 500 ms / latest or p95 at least 600 ms | `evejs.config.x-eve.json`; `config/xeve.json`; `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve recovery | `xEveRecoveryThresholdMs` / `xEveRecoverySeconds` | p95 below 119 ms (schema default 115) / 5 s; isolated-emergency exception | `evejs.config.x-eve.json` (key `xEveRecoveryThresholdMs`); `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve warming, warning or recovering policy | governor policy | at most 1 settlement/deadline job, 0.5 ms budget | `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve sustained overload policy | governor policy | at most 1 settlement/deadline job, 0.25 ms budget | `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve shed/unplayable policy | governor policy | 0 jobs / 0 ms budget | `server/src/services/xEve/xEveLoadGovernor.js` |
| xEve retry limit / initial retry delay | `xEveMaxRetryAttempts` / `retryBaseDelayMs` | 8 attempts / 5,000 ms; explicit retry-forever classes exist | `config/xeve.json`; `server/src/services/xEve/xEveRuntime.js`, `server/src/services/xEve/xEveRuntime.js` |
| xEve receipt target / maximum age | `xEveReceiptMaxRows` / `xEveReceiptMaxAgeHours` | 20,000 receipts / 72 h; replay floor and pending work can retain more | `config/xeve.json`; `server/src/services/xEve/xEveRuntime.js`, `server/src/services/xEve/xEveRuntime.js` |
| Event journal / unconfirmed-event ceiling | `EVENT_JOURNAL_MAX_ROWS` / `MAX_UNCONFIRMED_EVENTS` | 4,096 / 3,072 events | `server/src/services/xEve/xEveEventBridge.js` |
| Event batch / blocked-handoff retry | `EVENT_HANDOFF_BATCH_SIZE` / `EVENT_HANDOFF_RETRY_MS` | 64 events / 250 ms | `server/src/services/xEve/xEveEventBridge.js` |
| Automatic TiDi | `tidiAutoscaler` | false | `config/world.json` (`tidiAutoscaler`); `server/src/utils/tidiAutoscaler.js` |
| Supported scene TiDi factor | `MIN_TIME_DILATION` / `MAX_TIME_DILATION` | 0.1–1.0, dimensionless | `server/src/space/runtime/runtimeClock.js` |
| Optional autoscaler control / relaxation / transition hold | `CONTROL_WINDOW_MS` / `RELAX_CONFIRM_WINDOWS` / `TRANSITION_HOLD_MS` | 1,000 ms / 2 windows / 5,000 ms; inactive by shipped setting | `server/src/utils/tidiAutoscaler.js` |
| Empty scenes may sleep | `EVEJS_DISABLE_NPC_COLD_SCENE_SLEEP` | unset policy: sleep allowed; `1` disables it | `server/src/space/npc/npcSceneActivity.js` |
| Ordinary store debounce | `FLUSH_DELAY_MS` | 2,000 ms after last write; manual tables differ | `server/src/gameStore/index.js` (`FLUSH_DELAY_MS`, its flush timer) |
| Busy-worker background-flush deferral | `BACKGROUND_FLUSH_MAX_DEFER_MS` | 10,000 ms before forcing an attempt | `server/src/gameStore/index.js` (`BACKGROUND_FLUSH_MAX_DEFER_MS`, its flush use) |
| Population staging cadence | `PERSIST_INTERVAL_MS` / `MAX_PERSIST_INTERVAL_MS` | 5,000 ms × ceil(actor count / 1,000), clamped to 5,000–30,000 ms | `livingUniverseRuntime.js` (`PERSIST_INTERVAL_MS`, `MAX_PERSIST_INTERVAL_MS`) |
| Population compatibility stamp | `POPULATION_REVISION` | 21; territory version must be 1 | `livingUniverseRuntime.js` (`POPULATION_REVISION`); `server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js` |
| Population/economy storage layouts | `STORAGE_SCHEMA_VERSION` / `ROW_SPLIT_REVISION` | Population store 6 (b29 L11 lever A; loads 2, 3, 4 and 5), economy store 5 (loads 2, 3 and 4); row split revision 2 in both. A bundle 29 test build from before lever A (with the newer-build guard, 2e82e71e2) refuses a 6; bundle 28 has no guard and resets it quietly (legacy copy or defaults, then its next save writes over the rows) | `server/src/space/npc/ambientTraffic/livingUniverseState.js`; `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js` |
| Actor and flight cold rows (b29 L11) | `coldFields` / `coldPath` / `coldRev` | Cold sibling rows `livingUniverseActorsColdV1` and `livingUniverseFlightsColdV1`, one per actor or flight. Actor cold fields: `pilotSkills`, `miningFits`, `droneBay`, `survivabilityProfile`, `miningProfile`, `miningSupportProfile`, `coverageRoles`, `loreFleetSubprofile`, `loreFleetRole`, `loreFleetPrimaryMiningFamily`. Flight cold fields: `dynamicRouteSpec`, `roleWorkContracts`, `roleSequence`, `coverageRoles`, `coverageKey`, `logisticsProfile`, `plannedSystemIDs`. The main row and the cold row are each written only when changed, in the same flush transaction. A cold change bumps `coldRev`, which both rows carry. A main row whose cold row is missing or has another `coldRev` is a torn save and is refused (`LIVING_UNIVERSE_ROW_SPLIT_TORN`). Removing an actor or flight removes both rows. A schema-4 world loads its whole rows and its first save splits them. Why (measured at 5,000 pilots): actor rows wrote about 350 MB/h and flight rows about 285 MB/h, because every jump, phase or timer change rewrote the whole record (about 3.8 / 3.7 KB), though about 1.9 KB of an actor and 1.5 KB of a flight changed on 0-0.2 % of updates. | `server/src/space/npc/ambientTraffic/livingUniverseState.js`; `server/src/gameStore/splitStorage.js`; `server/src/gameStore/sqliteStore.js` |
| Actor system mirror (b29 L11 lever A) | `mirrorFields` (`currentSystemID` from `flights` via `flightID`, marker `currentSystemFromFlight`) | While an actor's `currentSystemID` equals its flight's, the actor row stores the marker instead and the load takes the flight's value, so a jump no longer rewrites every pilot of the flight. Population storage schema 5 -> 6: a schema-5 world loads as it is and its first save (a full rewrite, one time) converts it. Measured on an aged 5,000-pilot world (20 Nov): NPC save writes (`npcRuntimeState`) 1,416 MB/h before L11 -> 445 MB/h steady with 2c + lever A (-69 %); actor rows written on the second boot -92 % vs 2c alone; the one-off converting saves are ~130 ms slower, steady saves are not. Boot memory peak 5.3 -> 3.7 GB together with the L1 boot GC. | `server/src/space/npc/ambientTraffic/livingUniverseState.js` (`STORAGE_SCHEMA_VERSION`, `mirrorFields`); `server/tests/livingUniverseActorSystemMirror.test.js` |
| Mining resource row bucket | `SPLITS.miningRuntimeState.systems.fields` | 32 rocks per bucket; each virtual-mining receipt has its own row | `server/src/gameStore/rowSubsplit.js` |
| Persistence worker | `EVEJS_PERSISTENCE_WORKER` | default on; `0` selects inline path | `server/src/gameStore/persistenceWorker.js` |
| Queued durability fences | `EVEJS_DURABLE_FENCE_QUEUE` | default on; `0` disables | `server/src/gameStore/index.js` (`DURABLE_FENCE_QUEUE`, direct-lane switch) |
| Incremental dirty-row tracking | `EVEJS_GAMESTORE_DIRTY_ROWS` | default on; `0` disables | `server/src/gameStore/index.js` (`DIRTY_ROWS_TRACKING`) |
| Production owner lease / renewal | `EVEJS_PERSISTENCE_OWNER_LEASE_MS` / derived renewal | default 120,000 / 40,000 ms; standalone uses a separate 600,000 ms default. After a hard kill the next start waits out the old lease (80-120 s; 81 s measured, #503) and logs `waiting up to N s for the previous persistence lease (role, pid X)` every 10 s while it does | `server/src/gameStore/persistenceLeasePolicy.js`; `server/src/gameStore/index.js` (`PERSISTENCE_OWNER_RENEW_MS`, lease constants) |
| SQLite write policy / busy wait | pragmas | WAL / NORMAL / 5,000 ms busy timeout | `server/src/gameStore/sqliteStore.js`, `server/src/gameStore/sqliteStore.js` |
| Background WAL maintenance | `EVEJS_SQLITE_BACKGROUND_CHECKPOINT` | default on for the world role only since b29 (one checkpointer per file; wallet/scheduler connections keep SQLite's automatic checkpoint at 30,000 pages as a safety net); poll 1,000 ms, threshold 25,000 pages, max interval 90,000 ms (was 10,000 pages / 30,000 ms). A power loss or OS crash can lose up to about 90 s of the newest saves; never corruption; a killed process loses nothing | `server/src/gameStore/walCheckpoint.js` (`WINDOW_MS`, `THRESHOLD_PAGES`, `SAFETY_PAGES`, `CHECKPOINT_ROLES`) |
| SQLite page cache | `EVEJS_SQLITE_CACHE_SIZE`, `EVEJS_SQLITE_WORKER_CACHE_SIZE` (raw `cache_size`; negative = KiB) | 64 MB main connection, 32 MB persistence worker since b29 (was 200 MB each); `-200000` restores the old size | `server/src/gameStore/sqliteStore.js` (`CACHE_SIZE_PRAGMA`, `WORKER_CACHE_SIZE_PRAGMA`) |
| Blocking checkpoint admission | retirement checkpoint budget | at most 2 nonexempt chains/pass; repeat checkpoints in admitted chain allowed; exempt callers exist | `server/src/space/npc/ambientTraffic/livingRetirementRuntime.js` |
| Saved-world rebuild override | `EVEJS_LIVING_UNIVERSE_ALLOW_REBUILD_WITH_LEDGER` | only exact `1` bypasses ledger rebuild refusal; no shipped opt-in | `server/src/space/npc/ambientTraffic/livingSavedWorldGuard.js`, `server/src/space/npc/ambientTraffic/livingSavedWorldGuard.js` |
| Reset scope / backup retention | CLI `scope` / `BACKUPS_KEPT` | population / 5 files per kind | `tools/living-universe/reset-npc-world.js`; `tools/living-universe/backupStore.js`, `tools/living-universe/backupStore.js` |
| Required reset activation | `ACTIVATION_PHRASE` | exact text: `retire the npc world` | `server/src/space/npc/ambientTraffic/livingWorldReset.js` |
| Tick-stall diagnostics | `EVEJS_TICK_STALL_WATCH` / `EVEJS_TICK_STALL_MS` | on / 1,000 ms threshold without overrides | `server/src/space/tickStallWatch.js` |
| Optional tick profiler | `EVEJS_TICK_PROFILE` / `EVEJS_TICK_PROFILE_EVERY` | off unless `1` / 100 ticks between reports | `server/src/space/tickProfiler.js` |
| Off-grid low-sec mining gate (b30) | `EVEJS_LU_LOWSEC_MINE_GATE` | on; `0` (test and rollback only) hands every working off-grid low-sec wing to the mine step each pass, as before. Gate on: a wing whose work is not due, whose order is not filled and whose instanced site is still live is skipped (ore and return times unchanged). Logs: WARN `[LowsecMine] slow mine call N ms: {...}` for a call of 100 ms or more (at most one per 10 s); once a minute `[LowsecMine] last minute: calls= totalMs= slowest=` when the slowest call was 50 ms or more or the tick profiler is on. Tick-profile sections `livingUniverse.expeditions.mine.*` | `server/src/space/npc/ambientTraffic/livingLowsecExpeditions.js`; `livingLowsecExpeditionRuntime.js`; `docs/FLEET-SCALE.md` |
| Start-up garbage collection (b29 perf L1) | `EVEJS_BOOT_GC` | on; `0` turns it off (off under `node --test` unless `1`). One full collection, once per process, at `preload` (static tables loaded), `living-universe` (population recovered or created and saved) and `boot-complete` (30 s after the listener is up; deferred and logged once while a player is in space: retried every 60 s, run anyway after 15 min). Each pause (about 1-3 s with nobody playing) logs `[BootGc] <point> pauseMs= heapMB a->b rssMB a->b`. Needs no node flag | `server/src/_secondary/bootGc.js`, `server/bootstrap.js`, `livingUniverseRuntime.js` |

## 4. Files.

The purposes JSON covers every non-test path in both routing lists: **131 files**. No test-purpose corrections are supplied; test results are not claimed.

| Job | Main files or group | Data read or written |
| --- | --- | --- |
| Resolve settings and gates | `config/server.json`, `config/xeve.json`, play profile, config manager/schema/subsystem gates | Domain JSON, optional local profile and declared environment variables. Profiles are resolved in memory, not copied back into domain files. |
| Schedule LU and economic work | `livingModuleHost`, module registry/clamps, pulse registry, retention/capture/persist stages, work budget | Shared per-pass slots, module metrics, dirty state, economy telemetry and archive requests. The separate population/economy runtimes consume these seams. |
| Create and retire runtime scenes | space runtime tick and scene disposal | Active scenes, session presence, deadlines, native NPC projections and durable dynamic-entity state. Refuses disposal while active LU pilots remain. |
| Persist and own tables | gameStore index, SQLite backend, persistence workers, roles/leases/ownership/repository | Runtime SQLite tables; `_migrations`, `_persistence_owners`, `_persistence_outbox`; dirty-row baselines, pending exact batches and owner epochs. |
| Keep writes small | split/root-split/durable-root stores, runtime declarations, row subsplits, fingerprints, transient-row index | Per-entity JSON rows and manifests. Declarations cover industry, structures, planetary and sovereignty roots. Transient exclusions omit temporary projections. |
| Save LU population | `livingUniverseState.js` | `npcRuntimeState`: `livingUniverseStorageV2`, `MetaV2`, actors, flights, encounters, retirements, roaming, territories, population, loss and mining-related collections. |
| Save LU economy | economy state/split storage and faction checkpoint | `npcRuntimeState` `livingEconomy*V2` collections, industry daily totals, clocks and telemetry; separate `livingEconomyEventJournal` metadata/events. The legacy blob is retained, not kept current. |
| Record and schedule xEve | event bridge, state, ledger, observation, runtime, governor | `xEveRuntime`: accounts, transactions, inbox, outbox, work orders, operation receipts and retained observation aggregate. Reads economic source events before confirming sink progress. |
| Run live events | deadline queue, event catalog/operator/runtime/state, definitions JSON | Authored `liveEventDefinitions/data.json`; `liveEventRuntime` event/history/meta records. Shipped definitions include an enabled industrial mining event and disabled verification/aftermath definitions. |
| Avoid repeated reference loads | reference data, static JSON reader/share | Selected generated reference JSON, a per-process shared parsed-object map and lazy dogma normalization. These are not world-save tables. |
| Present pilot identity | synthetic authority/name/guest indexes, identity allocator, guest lists, config service | `identityState` counters; synthetic directory/index projections, station guest tuples and client owner/location lookups. Derived indexes are rebuilt in memory. |
| Transport persistent-owner work | ordered process client and owner supervisor | Bounded IPC requests, stable command identities, child generation and restart/health state. The supervisor does not invent a second settlement ledger. |
| Observe stalls and saving | profiler, stall watch, runtime observation/telemetry, write-diagnostic workers, WAL workers | Tick and GC samples, copied observations, bounded diagnostic JSONL files and checkpoint status. Diagnostics exclude stored row bodies and bound SQL values. |
| Reset and back up NPC state | reset policy, CLI, wizard, backup store/file policy, Windows launcher | Curated table/prefix deletion plan; preserved player tables; hired contracts/custody/wallet settlement; SQLite snapshots and backup sidecars. |
| Inspect or qualify offline | all listed scripts | Transit and economy summaries; fleet/stress telemetry; scratch snapshots; feature acceptance fixtures. “Verifier” or “inspect” in a name is not permission to execute it on a played world. |
| Explain operating constraints | listed `docs/` files and pulse-stage README | Performance methodology, cache lifetime, source/storage contracts, startup boundaries, backup/reset policy and historical measurements. |

Important source locations: `server/src/gameStore/runtimeStoreDeclarations.js`; `server/src/gameStore/rowSubsplit.js`; `server/src/space/runtime/spaceRuntime/sceneDisposal.js`; `server/src/services/xEve/xEveState.js`; `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/services/_shared/staticTableShare.js`.

### Helper files for performance and saves (added by the 23 Nov 2026 docs audit)

| File | What it does (from its header; VERIFIED 23 Nov 2026) |
| --- | --- |
| `server/src/_secondary/slicedRun.js` | `runSliced(steps, { budgetMs = 8, ... })`: runs a generator in time slices, pausing at each `yield` so the 100 ms tick and sockets can run; a sync caller just drains it. The shared slice driver for the sliced L5 jobs. Reports turns, slowest turn and its CPU time. |
| `server/src/services/_shared/persistenceOwnerSupervisor.js` | Brings an idle persistence owner back after its process exits (restart delay 250 ms, 3 start-up restart attempts). Keeps the stock command IDs and committed-receipt retry contract. |
| `server/src/gameStore/persistenceOwnerRenewal.js` | Two flag bits (`OWNER_RENEWAL_ACTIVE`, `OWNER_RENEWAL_STOP`) shared by `persistenceWorker.js` and its worker thread so the lease-renewal protocol cannot drift apart. |
| `server/src/_secondary/persistencePending.js` | `isPending` / `pendingError`: a timed-out or busy fence is "pending", not failed; the pending error keeps the distinction up to the operation that owns the retry. |
| `server/src/_secondary/economyFailureIsolation.js` | One fixed-size diagnostic per economy stage (no item history, timer or retry loop); a caught error never rolls back a committed custody receipt. |
| `server/src/gameStore/mutationDetector.js`, `server/src/_secondary/testOnlyEnv.js` | Test only. The detector finds in-place edits of cached tables that were never written back. `readTestOnlyEnv` honours test-only environment variables only in a source checkout (a real `.git`), never in a player install. |
| `server/src/_secondary/stallCpuProfile.js` | Optional CPU profile captured during a tick stall (default 10 s per capture, at most 3). Part of the tick-stall diagnostics. |
| `server/src/_secondary/prefixedDocumentRows.js` | Keeps a split-writer collection as ordinary top-level documents `<prefix><id>` of a table, in the table's own transaction, so the stock `ROW_GROUPS` list does not change. |
| `server/src/_secondary/luUpdateGuard.js` | Server-start hook: refuses to start while a restore or update is unfinished, or when the world is newer than the code (rules in `tools/lu-update/guard.js`; no update framework means a normal start). |
| `server/src/gameStore/writeDiagnostics.js` | SQLite write diagnostics: slow writes (250 ms and over) written to a rotating log (1 MB per file); never row contents or bound SQL values. |

## 5. Known gaps and bugs.

| Finding | Evidence | Can a player notice? |
| --- | --- | --- |
| Budgets are cooperative limits, not a guaranteed maximum stall. Watched flight work is exempt from the due-flight time budget, individual operations can overrun between checks, and exact batch journaling still runs synchronously. | `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/space/npc/ambientTraffic/livingEconomyWorkBudget.js`; `server/src/gameStore/index.js` | Yes, delays or pauses are possible. No current magnitude measured here. |
| Economy failure/backpressure can halt supply activity while other counters still change. The pulse reports repeated failures rather than making the whole world appear stopped. | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`; `server/src/services/xEve/xEveEventBridge.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` | Potentially: departures or replenishment can wait. No new failure reproduced. |
| The telemetry-report script reads only the old `livingEconomy` blob. Split storage leaves that blob at its migration-time contents, so this report can be stale or absent even when current split telemetry exists. | `server/scripts/reportLivingEconomyTelemetry.js`; `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js` | Primarily operator-visible. Static finding; no script or database opened. |
| Freight restart proof is **NO SAMPLE**. Both published restart fixtures exhausted their fixed warm-child heap before a cold restart. This is not evidence that freight survives or fails a completed restart. | GitHub #352; `server/tests/livingDomesticFreightRestartWorld.test.js`, `server/tests/livingFreightSourcesRestartWorld.test.js` | Product impact unclassified; do not infer lost cargo from a fixture OOM. |
| Recall/cancel/regroup and player-warp drone checks have published baseline failures. Their root causes and actual gameplay impact are not established. | GitHub #349, #350 | Potentially visible; test-seam failures must be separated from proven game defects. |
| Additional WORLD failures match the pinned underlying LU dev baseline. The release disposition did not make those checks pass. | GitHub #351 | Impact varies and remains unclassified per case. |
| A malformed flat economy-history container can be repaired to an empty history ring. The storage records the coercion, but that history is not recovered by calling the read “successful.” | `server/src/gameStore/splitStorage.js`; `docs/LIVING-ECONOMY-PERSISTENCE.md` | Usually visible to operators/history consumers; not proof of lost cargo or balances. |
| Going back to older code is not an automatic safe save migration. New row layouts can be unreadable, and a retained legacy blob can represent older progress. | `server/src/gameStore/splitStorage.js`; `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`; `server/src/space/npc/ambientTraffic/livingUniverseState.js` | Yes, startup can refuse or an old reader can see outdated state. |

Published issue evidence is attributed to those issues. Their runs were not repeated or independently replayed for this documentation task.

## 6. For agents.

**Entry points and connections**

- `server/src/space/runtime/spaceRuntime/tick.js:tick` calls the module host before active scenes and records whole-runtime tick summaries.
- `livingModuleHost.js:createLivingModuleHost/tickAll` performs admission and runs prepare → tick → finalize. Default host adds the LU simulation-clock offset; it is not the per-scene TiDi clock.
- `livingModules/livingUniverse.js:prepare/tick/finalize` → `livingUniverseRuntime.js:openPass/dispatchEconomy/runPopulation/closePass`. Read the actual descriptors for current gates and intervals.
- `livingEconomyRuntime.js:tick/runPulse` → pulse registry → stage ports and cooperative checkpoints. Persistence is the final stage; production's xEve durability gate precedes the pulse.
- `xEveRuntime.js:start/runDueWork/maintainPersistence` → governor, keyed queues, handlers and state store. The default observation handler records receipts and aggregates; the existence of a ledger API does not mean every LU economic actor is migrated into a new wallet authority.
- `xEveEventBridge.js:checkLivingEconomyProduction/publishLivingUniverseEvent/reconcileRecentLivingEconomyEvents` ties economic source durability to xEve receipts and backpressure.
- `gameStore/index.js:write/flushTableAsync/flushTableSync` → row diff → synchronous exact journal enqueue → worker application → acknowledged baseline. Preserve owner fences, dirty state and single-flight behavior.
- `livingUniverseState.js:readState/writeState/flushDurably` and `livingEconomyState.js:readState/writeState/stageDurably` declare domain state and its save fences.
- `livingWorldReset.js:createWorldReset` owns classification, settlement and deletion policy. `reset-npc-world.js` owns real file handles and the deletion transaction; `resetWizard.js` owns prompts/order. Read, do not import, these files during documentation work.
- `runtimeObservation.js` is the side-effect-free observation seam. Requiring a runtime, store or “inspector” can initialize much more than a plain read.

**Existing guards, not run here**

- Scheduling and module lifecycle: `livingModuleHost*.test.js`, `livingModuleRegistryDiagnostics.test.js`, `livingEconomyPulseStages.test.js`, `livingEconomyPulseFailure.test.js`, `xEveLoadGovernor.test.js`, `xEveRuntime.test.js`.
- Save boundaries: `gameStoreFlushBusyRetry.test.js`, `gameStoreFlushBlockLedger.test.js`, `gameStoreFlushFingerprint.test.js`, `gameStoreSameReferenceWrite.test.js`, `gameStoreMutationDetector.test.js`, `gameStoreTransientRows.test.js`, `sqliteCheckpoint.test.js`.
- Checkpoint fairness and real ports: `livingCheckpointBudget.test.js`, `livingCheckpointBudgetPorts.test.js`, `queuedCustodyCheckpoints.test.js`.
- xEve source ordering and retention: `xEveEventBridge.test.js`, `xEveEventReconciliation.test.js`, `xEveFlushPath.test.js`, `xEveQueuedHandoff.test.js`, `xEveHandoffJournalEpoch.test.js`, `xEveReceiptRetention.test.js`.
- Guard/reset/backups: `livingSavedWorldGuard.test.js`, `livingWorldReset.test.js`, `worldResetBackupFreshness.test.js`, `worldResetBackupStore.test.js`, `worldResetWizard.test.js`.
- Observation: `tickProfilerAccounting.test.js`, `tickProfilerNesting.test.js`, `tickStallWatch.test.js`, `livingEconomyTelemetry.test.js`.
- The listed `verify*.js` scripts also exercise scratch worlds, subprocess restarts, market custody, identity lookup and catalog contracts. A script's existence is not a passing result.

**Binding background**

- `docs/LU-DEVELOPMENT.md`: choose work by defect; cost lookups and cache lifetime across the world; include memory evidence.
- `docs/LU-CACHE-PILOT.md`, `docs/FLEET-SCALE.md`: bounded cached geometry and historical cost methodology. Do not reuse old measurements as current capacity proof.
- `docs/SPACE-RUNTIME-STARTUP.md`: explicit initialization and observation boundaries.
- `docs/LIVING-ECONOMY-PERSISTENCE.md`, `docs/SQLITE-WRITE-DIAGNOSTICS.md`, `docs/NPC-WORLD-RESET.md`: save and operator contracts, with disagreements below.

## 8. Docs that disagree with code.

| Document and claim | What the baseline does | Code evidence |
| --- | --- | --- |
| `docs/LIVING-UNIVERSE.md`: all listed modules are on in the shipped profile | The hired-crew master is false, even though its mining-crew child is true. | `evejs.config.x-eve.json` |
| `docs/LIVING-UNIVERSE.md`: its module-tick table reads as the complete list | It omits protection, pirate mining, pirate hunts and gas harvesting descriptors. | `server/src/space/npc/ambientTraffic/livingModules/livingProtection.js`, `server/src/space/npc/ambientTraffic/livingModules/pirateMining.js`, `server/src/space/npc/ambientTraffic/livingModules/pirateHunts.js`, `server/src/space/npc/ambientTraffic/livingModules/gasHarvesting.js` |
| `docs/LIVING-ECONOMY-PERSISTENCE.md`: immediate writes remove the whole per-event durability window | Cache staging, journal handoff and worker application are different. Ordinary economy saves only call `flushDurably` with the explicit option; xEve disables unordered debounce and maintains a scheduled handoff. A universal zero-window claim is unsupported. | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`; `server/src/services/xEve/xEveState.js`; `server/src/services/xEve/xEveRuntime.js`; `server/src/gameStore/index.js` |
| `docs/LIVING-ECONOMY-PERSISTENCE.md`: daily totals live at `livingEconomyIndustryDailyV1:<id>` | The declared group is `/livingEconomyIndustryDailyTotalsV1`, stored with the normal row-group separator. | `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js`; `server/src/gameStore/sqliteStore.js` |
| `docs/NPC-WORLD-RESET.md`: revision 19 is the current reset reason | The runtime population revision is 21. The startup refusal remains real. | `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`; `server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js` |
| `docs/NPC-WORLD-RESET.md`: SHM helps determine backup freshness | Only the database and WAL timestamps count. SHM is deliberately excluded because opening a handle can touch it without new committed world data. | `tools/living-universe/backupStore.js`; `server/tests/worldResetBackupFreshness.test.js` |
| `docs/NPC-WORLD-RESET.md`: maintenance alone does not block as a running server | Any live lease blocks. Maintenance-only changes the explanatory message, not the refusal. | `server/src/space/npc/ambientTraffic/livingWorldReset.js` |
| `server/scripts/snapshotGameStore.js`: static reference data is not in separate files | The same script later correctly describes JSON reference data and links/copies it. The database snapshot alone is insufficient. | `server/scripts/snapshotGameStore.js`; `server/src/gameStore/storeRoot.js` |
| `server/src/gameStore/index.js`: all tables load at startup | Selected large static tables are lazy, and owners preload only the runtime tables they may mutate. | `server/src/gameStore/index.js`, `server/src/gameStore/index.js` |
| `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`: materialization is rationed to two a tick | This is a stale comment. The shipped count is six, with explicit priority/count exemptions and a time guard. | `evejs.config.x-eve.json`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` |

Historical performance reports describe their dated builds. Their measured pauses were not relabelled as b4252629 performance.

