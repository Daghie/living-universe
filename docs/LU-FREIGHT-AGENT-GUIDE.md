# LU Freight and hired crews - agent guide

Status: written 19 Dec 2026, first checked against LU 261219.1, updated against the shipped LU 1.0.1 code: claims in files changed since were re-read,
unchanged files keep their lines, moved lines were re-mapped from the diff. Sections changed for 1.0.2 say so and cite a 1.0.2 build. Audience: coding agents and developers who change Living Universe
freight (faction/pirate hauler jobs, routes, pickup loads, freight custody, carrier recovery, move-up, shuttle haulers, shipment
escort, ship fetch) or industrial hired crews (contracts, crew travel, ore handover). Read this before you touch a file in
section 1. Not here: market escorted routes (market guide), corp op haulers (corp guide), fleet ore custody (mining guide).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift: search by
function name first and use the number as a hint. Short names:
`AT/` = `server/src/space/npc/ambientTraffic/`, `SEC/` = `server/src/_secondary/`, `CR/` = `SEC/capsuleerRecovery/`,
`H/` = `server/src/services/industrialHirelings/` (file names without the `industrialHireling` prefix, e.g. `H/Contracts.js` =
`H/industrialHirelingContracts.js`), `LER` = `AT/livingEconomyRuntime.js`, `LUR` = `AT/livingUniverseRuntime.js`,
`LFL` = `AT/livingFactionLogistics.js`, `PLAN` = `AT/livingEconomyRoutePlanner.js`, `XEVE` = `server/src/config/schema/xeve.js`.

The halves share no code: freight runs in the economy pulse; hired crews have their own table, 5 s timer and chat command.

## 0. Rules before you edit

0. **Hired crews are out of use for good; the code is kept. Do not build on it and do not delete it.** Planned, not in the code at an earlier commit: the switch is retired, the feature is always off and hidden from players, and worlds that had it on get crews, cargo and ore handed back once. That covers everything below marked "hired crews" (contracts, crew travel, ore handover, the `/hireling` command, crew settings). The facts describe the code at an earlier commit. Faction and pirate NPC freight (haulers, custody, routes, escort, fetch, move-up) is not hired crews and stays.
1. A freight job row never authorizes a stock credit; the custody operation in the faction resource pool (token = `job.jobID`)
   does. Carrier recovery refuses to credit when no operation exists and marks the job `unrecoverable` once (V
   `SEC/factionFreightCarrierRecovery.js:3-5`, `:39-47`). Keep this in any new settle or refund path.
2. Save before the side effect: job checkpoint before `reserve`, `settleTransfer` and carrier `cancelTransfer` (V `LFL:718-720`,
   `:748-756`; `SEC/factionFreightCarrierRecovery.js:30-31`); move-up intent before stock moves (V `SEC/haulerMoveup.js:139-143`);
   crew ore `granting` row before the grant (V `H/OreHandover.js:332`, `:343`).
3. Per-hull cargo (`job.carrierCargoByActorID`) is frozen once at job creation and settled portion by portion against the ORIGINAL
   debit. Portions may never exceed it, lost stays lost, and a replay with another fingerprint throws (V `CR/freightCustody.js:7-8`,
   `:42-55`, `:113-135`). Never edit a portion's items after freezing.
4. A pending (timed-out bounded) checkpoint is a wait, retried next pass, never an error (V `LFL:559-562`;
   `SEC/haulerWaitWork.js:36-40`; `SEC/haulerMoveup.js:141-143`).
5. Planning views (`freightPickupLoads`, `freightSourceReach`, `factionFreightTravel`) are per-slice forecasts, never custody
   (V file headers). After any `await` in `plan()`, re-read the flight (V `LFL:994-997`).
6. Only the leading haulers of a roster carry cargo (V `AT/livingFreightCarriers.js:3-13`); crews with no hauler in front are
   skipped and counted in `metrics.freightFlightsWithoutHauler` (V `LFL:1003`, `:1126`).
7. An empty flight table means "not loaded yet", not "no flights" (V `SEC/factionFreightCarrierRecovery.js:12-13`, `:23`).
8. Ship fetch records a hull loss only on native confirmed evidence; absence never authorizes a loss (V `SEC/shipFetchTravel.js:21-27`).
9. Hired crews take NO ISK: prices are quotes copied into the row (V `H/Contracts.js:340-343`); no wallet call in `H/` (V
   `git grep` = 0 hits). Never add a refund or payout path without the matching charge (FR-H1).
10. The hireling scheduler starts only at boot, and only when `industrialHirelingsEnabled` is on at that moment
    (V `H/Scheduler.js:244-247`, started by module load `H/Command.js:39`, which `server/src/_secondary/chat/luChatCommands.js:20` requires). Turning the
    switch on later needs a restart.

## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 Faction freight
| File | Lines | Job |
|---|---:|---|
| `LFL` | 1133 | Targets (`targetsSteps` :86), opportunities (:303), `createFactionLogistics` :549 -> `{ reconcile, reconcileStaged, settleWork, dispatchWork, plan, recoverCarriers }` (:1130). |
| `PLAN` | 1070 | Route specs (cache, danger detours), travel minutes, load choice (`chooseForFlight` :958), empty pickup (`chooseRepositionForFlight` :975). |
| `AT/livingEconomyRouteGeometry.js`, `SEC/routeGeometry/routeGeometry.js` | 39, 138 | Gate-to-gate leg distances (AU) per route; LRU of gate positions. |
| `AT/livingFreightCarriers.js` | 15 | `cargoActorIDs`: leading haulers of a roster. |
| `SEC/freightBayPlan.js`, `SEC/singleTaskFreightLoad.js` | 37, 53 | Physical hold plan per good; one-hull load sizing, `createFactionFreightProfile` (:29). |
| `SEC/freightDispatchOrder.js`, `SEC/factionDeliveryQueue.js` | 37, 78 | Offer index per faction and delivery class. |
| `SEC/freightSourceSelector.js`, `SEC/freightSourceReach.js` | 43, 46 | Up to 4 sources per good (`MAX_SOURCES` :3); can any faction crew haul a route. |
| `SEC/freightPickupLoads.js` | 100 | Pass-local forecast of waiting loads for docked/approaching crews. |
| `SEC/factoryInputFreightShare.js` | 45 | Share of slots for factory-input freight. |
| `SEC/factionFreightTravel.js` | 78 | Route authority: stargate edges, domestic, pirate territory. |
| `AT/livingEconomyPulseStages/*reight*.js` (5 files) | 9-37 | Pulse wiring (section 3). |

### 1.2 Custody, recovery, crews, escort, fetch
| File | Lines | Job |
|---|---:|---|
| `CR/freightCustody.js` | 172 | Portion settlement on the original custody op (`settle` :32, `release` :70, `safeReturn` :84); `freezeCargo` :113; `loseCargo` :140. |
| `CR/freightRecovery.js` | 112 | Job side of capsuleer recovery: `faction` (:27), `cancel` (:46), `returnAtOrigin` (:54), `release` (:78), `returning(64)` (:101). |
| `SEC/factionFreightCarrierRecovery.js` | 65 | Undo legacy faction jobs assigned to a crew with no cargo hull. |
| `SEC/factionCustodyRollup.js` | 84 | Folds old refinery/industry/deposit custody rows; freight tokens match no foldable shape (:31-43, :51-52), rows with portions are retained (:20-21). |
| `SEC/haulerMoveup.js` | 216 | Small starter hauler -> primary hauler exchange (intent on the actor). |
| `SEC/haulerTripPlan.js`, `SEC/haulerWaitWork.js` | 37, 69 | Trip description (escort needed?); release an unstarted home wait when home work exists. |
| `SEC/shuttleHaulerPopulation.js` | 31 | Fresh worlds: shuttle and courier places become hauler packs. |
| `SEC/shipmentEscort.js`, `SEC/shipmentEscortTravel.js` | 91, 23 | Per-flight escort trip record `flight.shipmentEscort`; escort gate-reach permission. |
| `AT/livingShipFetch.js`, `SEC/shipFetchTravel.js`, `SEC/shipFetchFreightLoss.js` | 452, 112, 39 | Grounded pilot fetches a spare fit elsewhere; native capsule trip; freight-loss signal. |

### 1.3 Hired crews (`H/`)
**Hired crews are out of use for good; the code is kept. Do not build on it and do not delete it.**
| File | Lines | Job |
|---|---:|---|
| `H/Contracts.js` | 2462 | `createContractService` :595: hire, orders, pause/resume/dismiss, crew members, runtime binding, expiry, navigation. |
| `H/Runtime.js` | 3304 | Scene side: materialize crews, `standDown` (:1104), `applyOrder`, observed/unobserved scene passes, ore sink (`buildOreDelivered` :169). |
| `H/Command.js` | 673 | `/hireling` chat command (also used by the Command window through `runCommand`). |
| `H/State.js` | 351 | Table repo for `industrialHirelingContracts`. |
| `H/Scheduler.js` | 299 | The 5 s pass (`runPass` :61, `start` :244). |
| `H/OreHandover.js` | 409 | Crew ore -> employer hangar, exactly once per manifest. |
| `H/CargoCustody.js` | 700 | Legacy single-hauler container custody (manifest escrow). |
| `H/Identity.js`, `H/ContactBook.js` | 760, 179 | Synthetic pilot identity and presence (directory, Local, contacts). |
| `H/Navigation.js` | 448 | Pure route plan, command replay, leg advance. |
| `industrialMiningCrewCatalog.js` | 579 | 10 crew packages, rosters, quotes (`upfrontISK` :199). |
| `H/Sites`, `Bookmarks`, `BookmarkLifecycle`, `SceneLifecycle`, `GasSearch`, `GasCustody`, `BoosterPlanner`, `BoosterPositioning` | 141-744 | Sites, bookmarks, scene hooks, gas crews, booster parking (see technical/40). |

## 2. Data model and persistence

Freight (V unless noted):
- Jobs live in the living-economy state `state.jobs[jobID]`, saved as row group `/livingEconomyJobsV2` in the NPC runtime state
  (`AT/livingEconomySplitStorage.js:88`; `server/src/gameStore/sqliteStore.js:143`). A faction job is
  `kind: "outpost_freight", factionLogistics: true, carrierRuleVersion: 1, status: "reserving"` at creation, with route spec,
  cargo bays and priority class (`LFL:1063-1082`). `checkpoint` = `markJob` + durable bounded-wait fence, error
  `FACTION_FREIGHT_CHECKPOINT_FAILED` (`LFL:557-571`).
- Inactive jobs are pruned 7 days after `completedAtMs` (`LER:9118-9121`).
- Stock and custody are in the corporation stock store (`factionBalancesByID`, `factionCustodyByID`, receipts, planetary lanes:
  `AT/livingCorporationStock.js:1059`). The reservation is a pool operation with `token = job.jobID`, authority
  `"outpost-logistics"`; planet pickups use `pool.haulPlanetary`, mining drop-offs `pool.haulMiningOre`, else `pool.transfer`
  (`LFL:572-584`).
- Per-hull cargo: `job.carrierCargoByActorID[actorID] = { actorID, issueToken, generation, status: carrying|lost|returned, items,
  settlement }`, `job.cargoCustodyVersion = 1` (`CR/freightCustody.js:126-133`). Portions live on the custody op as
  `op.transferPortions[sha256(portionID)]`, portion id `<jobID>:<actorID>:<issueToken|generation>` (`CR/freightRecovery.js:20`,
  `CR/freightCustody.js:5`, `:65`).
- Flights carry `freightJobID`, `freightReposition`, `shipmentEscort`; actors carry `haulerMoveupIntent`, `fetch`, `fetchedShip`.

Hired crews (V unless noted). (hired crews: out of use, code kept)
- One table `industrialHirelingContracts`, repo `service:industrialHirelings`, strict, schema version 2 (`H/State.js:6-9`, :34).
  Row groups `contracts` and `archive` (`server/src/gameStore/sqliteStore.js:168`); manifests and ore handovers are paths in the
  same table, not row groups (V `H/State.js:162-243`).
- Paths: `/meta`, `/contracts/<id>`, `/archive/<id>`, `/manifests/<id>`, `/manifestArchive/<id>`, `/oreHandovers/<manifestID>` (`H/State.js`).
- Ids: `industrial-hireling-%08d`; every id allocation writes `/meta` before the contract exists (a failed later save burns the
  serial; V `H/State.js:89`, `:121`; `H/Contracts.js:912`, `:943`/`:1003`).
- Archive is two repo calls: write `/archive/<id>`, then remove `/contracts/<id>` (`H/State.js:284-296`). See flaw FR-H5.
- Synthetic pilots: legacy hireling actor number `5,000,000 + serial`, crew member `7,000,000 + (serial-1)*32 + slot`, max
  `8,999,999` (9,000,000 and up belongs to player-corp members); a persisted actor number in range wins
  (`H/Identity.js:6-11`, :141-173). Crew ship identity base `8_800_000_000_000_000` (:11).
- Since 1.0.1 a crew pilot's one portrait is saved on the contract or member row (`portraitSourceCharacterID`,
  `portraitLocked`) so a rebuilt actor gets the same face (V `H/Contracts.js:110-115`, `H/Identity.js:206-211`).

## 3. What runs when

Freight runs in the living-economy pulse (V each stage file's `order`):

| Order | Stage | Calls |
|---:|---|---|
| 10 | `assignmentReconcile` | `reconcileAssignments` -> `recoverCarriers` once per loaded runtime state (`LER:4745-4751`) |
| 15 | `factionFreightRecovery` | `factionLogistics.reconcileStaged` |
| 30 | `freightRouteRecovery` | `recoverStaleFreightJobs`: `in_transit` jobs, oldest progress first, max 32 per pulse (`LER:122`, `:5027-5060`) |
| 110 | `freightSettlement` | `reconcileStaged` again, then `processPendingDeliveries` (returns at origin first, up to 64, `LER:7026-7043`) |
| 235 | `factionFreightPlanning` | `factionLogistics.plan` |
| 240 | `freightPlanning` | legacy public `createJobs`, skipped while station trading is on (records `estateDispatchBlocker`) |

- `reconcileSteps` walks ALL `state.jobs` and skips non-faction and settled jobs (`LFL:695-701`); it runs twice per pulse (15, 110).
- Staged mode (persistence worker queue on): saves are queued; a job whose save is not journaled parks (`PARKED` :547) and the
  pass waits up to 30,000 ms, then the next pulse resumes it (`LFL:824-854`). Without the queue the synchronous path runs.
- `plan()` returns 0 when faction access is inactive or there is no capacity and no waiting escort (`LFL:858`, `:865-866`).
  Capacity = `getMaxActiveJobs()` minus jobs in `ACTIVE` (`LFL:20`, :865); per pulse `min(capacity, getMaxJobsPerPulse())` (:961).
  Both caps scale with mobilization (`LER:950-958`: active up to x2, hard 1,000; per pulse up to x64/24, hard 100).
- Ship fetch `wave()`: native travel tick, then per `waveMs` one actor scan and one ledger transaction (`AT/livingShipFetch.js:248-292`).
- Move-up: `apply` `LUR:7160`; `recover` on arrival if corporation stock is on (`LUR:7599`) and docked (`LUR:7843`).

Hired crews. (hired crews: out of use, code kept)
- 5 s timer (`industrialHirelingsSchedulerIntervalMs`, floor 1,000 ms), `.unref()`, wrapped by `mainThreadBlockLedger.wrapTimer`
  (`H/Scheduler.js:244-256`). Gate off -> each pass returns the disabled shape and writes nothing (`H/Scheduler.js:61-65`).
- Pass order (V `H/Scheduler.js:79-152`): cargo manifests -> expiry (legs advance first) -> follow -> finished ore anomalies ->
  gas searches -> arrived presence -> identity presence -> mining support -> ore handover retries; max 4 jobs per kind.
- Scene driven, not timer: while `industrialHirelings.remoteSites` is on, scene observed/unobserved hooks in stock `sessions.js`
  (:35-68) batch to `reconcileForObservedScene` / `virtualizeForUnobservedScene`; an employer session detaching calls the runtime
  without that gate (V `server/src/services/industrialHirelings/industrialHirelingSessionHooks.js:68`).

## 4. Main flows

### 4.1 Faction job: reserve and depart (V `LFL:992-1110`)
1. Per crew skip: not hauler/convoy, retiring, not docked, has a job, `soloSplitHeld`, escort not awaiting pickup, repositioning,
   already used (:1000-1002); no cargo hauler at the front (:1003).
2. Dispatch classes in order `grounded, factory, resupply, working, reserve, moveup`; importance is global across factions (:978-981).
3. Load first (`chooseForFlight`), else an empty pickup (`chooseRepositionForFlight`, only without an escort, :1025), else a normal
   load (:1043). Empty pickups compare only alternative sources of the first usable need, to keep dispatch urgency (`PLAN:1004-1007`).
4. `assignRoute` (:1057); job row into `state.jobs` (:1083); `freezeCargo` over the leading haulers (:1085-1087);
   `flight.freightJobID` (:1088).
5. Staged: job receipt journaled -> stock reservation journaled (`ledger.stageFences`) -> `recordReservation` last; a wait over
   30 s leaves the job `reserving` and reconcile resumes it by token (:605-642). Sync: `checkpoint` then `reserve` (:1092-1093).
6. Offer numbers are decremented so the pass cannot reuse the same stock (:1098-1105).

Since 1.0.2 each planning walk also records what the pilots living at a station keep there (spare fits plus miners' reserve), for
the factory to leave off its shelf count; replacement and spare demand follow `livingUniverseCorporationStockReserveDepth`
(V `LFL:73-75`, :199-228, :283-290, :902 at an earlier commit). With all `livingEconomyMaxActiveJobs` jobs taken, `plan()` returns
before the walk and nothing is recorded that pulse.

### 4.2 Settle, lose, return
- `reconcileSteps` (`LFL:695-763`): home-work release first (:704); planet-trip rules (:708-717); a `reserving` job re-reserves,
  and only `FACTION_STOCK_UNAVAILABLE`/`FACTION_BASE_UNAUTHORIZED` cancel it, never when an operation already exists (:718-729).
- Jobs with per-hull cargo settle per portion (`freightRecovery.faction`, :730-744): `lost` job marks carrying portions lost;
  `delivery_pending` credits portions at the destination after `authorizeDestination` (`CR/freightCustody.js:56-58`) and completes
  the job with the surviving quantity; `return_pending` -> `returned_held`.
- Jobs without per-hull cargo use the whole-job `settleTransfer` (`LFL:745-756`).
- Return at origin (capsuleer recovery owns the trip): `cancel` -> `returnAtOrigin` requires the physical origin station and
  system, sets `holdUntilMs = now + 1 h` (`CR/freightRecovery.js:46-71`); `release` returns survivors after the hold (:78-93).
  Non-faction returns are credited by `processPendingDeliveries` with `adjustStock` id `capsuleer-return-origin` (`LER:7029-7043`).
- Home-work release: checkpoint -> cancel custody -> job `cancelled` -> free the flight (`home-work-available`); a pending checkpoint
  is rethrown after the flight is freed (`LFL:667-677`, `SEC/haulerWaitWork.js:23-50`).

### 4.3 Carrier recovery (legacy saves; V `SEC/factionFreightCarrierRecovery.js`)
Selects faction jobs with no `carrierRuleVersion`, no `cargoActorIDs`, not settled, status reserving/in_transit/delivery_pending,
whose flight exists, has no cargo hauler and has a fully known roster (:15-27). Checkpoint `return_pending` -> `cancelTransfer`
if custody exists -> job cancelled, state `returned_to_source` (or `unreserved_cancelled` for a never-reserved job); no custody although the
job is past `reserving` or its reservation is applied -> `unrecoverable`, reported once (:28-55).

### 4.4 Route specs and pricing (V `PLAN`)
- `buildRouteSpec` (:225): cache key `source:destination:factionID`, 50,000 rows, cleared whole (:21, :302-305); a detour around a
  danger system stays cached until that danger ends (:228-232). Faction routes allow every hauler class; `routeSupportsProfile`
  only checks the class name (owner decision 21 Oct 2026, :840-846). Class and minute rules: technical/22.
- Since 1.0.2 a route over the search cap that passes a blocked system is answered as blocked, so no trip is accepted through an
  active Incursion; cargo custody is untouched (V `SEC/livingDangerMap/index.js:286-315` at an earlier commit).
- `warpLegsAU` is fixed when the spec is built, only if the gate-geometry gate is on (:284-286); pricing `:141-175`.

### 4.5 Escort and trip plan
`haulerTripPlan.describe`: escort required when the outbound, delivery or return route leaves the crew's domestic space
(`SEC/haulerTripPlan.js:26-27`). `shipmentEscort.sync` creates `flight.shipmentEscort` for a hauler with cargo/pickup that needs
one, keeps one escort across pickup and loaded leg, marks `returning` when the job closes and assigns the empty return route
(`SEC/shipmentEscort.js:15-75`). A crew that reached its pickup with no matching load gets `pickupFinished` and goes home
(`LFL:1116-1124`). The protection side (wing reservation, retries) is in combat code; see technical/22.

### 4.6 Hauler move-up (V `SEC/haulerMoveup.js`)
For mix haulers (`haulerMixVersion === 1`) still flying the small starter doctrine with stock drawn (:9-22), not claimed by
retirement, fetch, capsuleer recovery or ice loss (:13-14). `recover` (docked or arriving, no cargo, not damaged, bigger fit
available) writes `actor.haulerMoveupIntent` with a fresh token (:181-211). `apply`: intent save fence -> one deployments batch:
reserve the whole bigger fit, return the small fit, issue the bigger one (:139-165). On error the receipts are re-read: nothing
committed -> abandon, else pending (:166-171).

### 4.7 Ship fetch (V `AT/livingShipFetch.js`)
Blocks `NO_COMPLETE_FIT_IN_FACTION`, `NO_LEGAL_ROUTE_TO_STOCK`, `NO_SURPLUS_FIT_IN_FACTION`; freight wait late after 45 min
(:39-42). A pirate-faction pilot's stock run only looks in low and null (1.0.2; V :236-239 at an earlier commit).
A fetch leg whose saved road from before 1.0.2 crosses high-sec is completed by data, never while watched (V
`SEC/shipFetchTravel.js:70-83` at an earlier commit). A pirate hauler off its faction's own roads takes the shortest road that
stays out of high-sec (V `AT/livingTerritorialPopulation.js:1257-1261` at an earlier commit); saved patrol routes can still cross it.
Order: oldest demand, nearest, actor id (:383-384). Trips are checkpointed after the wave transaction (:286); a failure
before commit withdraws started trips (:289-291).

### 4.8 Hire a crew (V `H/Contracts.js`, `H/Command.js`)
(hired crews: out of use, code kept) (Sections 4.8 to 4.10.)
Command requires a docked character. `hire()`: package -> gates (crew mode, gas, legacy) -> optional `commandID` replay
(fingerprint conflict = `HIRE_COMMAND_CONFLICT`) -> cap: active + paused contracts < `industrialHirelingsMaxActivePerCharacter`
(`H/Contracts.js:896-909`) -> allocate id (:912) -> build row (pricing copied, `contractBalanceISK: 0`) -> save (:943 / :1003).
The Command then publishes pilots. The employer corp is taken from the session at hire (`H/Command.js:426`) and used for presence
(`H/Identity.js:394`).

### 4.9 Orders, pause, dismiss, expiry (V)
- `issueOrder` validates role/order, remote-site rules and plans a stargate route; if the runtime then fails, the Command re-issues
  STANDBY and reports the error (`H/Command.js:526-535`).
- Pause and dismiss: the Command stands the crew down FIRST (`H/Command.js:609-618`), then calls `pause`/`dismiss`.
  `pause`/`resume` set the state, order STANDBY and clear runtime fields; navigation is kept (`H/Contracts.js:1573-1596`).
  `dismiss` refuses while hauler cargo is reserved/collecting/in transit/recovery (:1609-1615), else archives.
- Expiry covers active AND paused contracts (`ACTIVE_STATES` :56-59); it is deferred while navigation is in transit or cargo is
  open (:2352-2363); stand-down must succeed before archive (:2364-2369). Navigation legs advance only for ACTIVE contracts (:2229).
- Stand down (`H/Runtime.js:1104-1191`): save drone stock -> cancel a `reserved` manifest -> settle fleet ore via custody -> destroy
  the fleet -> release ship budget and binding -> mark docked.

### 4.10 Ore handover (V `H/OreHandover.js`)
The mining fleet's `onOreDelivered` sink (`H/Runtime.js:1747`) is called from the ore custody settlement
(`server/src/services/mining/miningNpcOperations.js:239-240`). `handleDelivery`: station = home else destination, must exist
(:305-312) -> destination fixed now: player corp -> corp Deliveries (flag 62), NPC corp -> personal hangar (flag 4), corp read
from the character record at delivery time (:113-122, :168-185) -> save row `granting` (:332) -> idempotent grant with receipt key
`industrial-hireling-ore:<manifestID>` (:232-246) -> row `delivered`. A failed grant keeps the row for retry by the pass. The
custody settles the delivery whatever the sink returns (`server/src/services/mining/miningOreCustody.js:946-951`); see FR-H2.

## 5. Money and item moves

| Move | Where | Order | Exactly-once guard |
|---|---|---|---|
| Faction stock reserve | `LFL:580-604` | job saved (receipt) -> stock reserved -> job `in_transit` saved | custody token `jobID`; replay by token |
| Faction delivery / loss / return | `LFL:730-756`; `CR/freightCustody.js:32-108` | job saved -> settle (portion or whole) -> completion + `factionSettledAtMs` saved | portion id + fingerprint; `op.status` must be `in-transit` |
| Origin return credit (non-faction) | `LER:7029-7043` | after 1 h hold, `adjustStock` | adjustment id `<jobID>:capsuleer-return-origin` (I: `makeAdjustmentID` format not read) |
| Carrier recovery refund | `SEC/factionFreightCarrierRecovery.js:28-55` | `return_pending` saved -> `cancelTransfer` -> job closed + saved | custody receipt |
| Move-up | `SEC/haulerMoveup.js:139-175` | intent saved -> reserve big, return small, issue big (one batch) | intent id `hauler-moveup:<newToken>` |
| Hired crew price / escrow / payroll (hired crews: out of use, code kept) | nowhere | - | none: quoted only (FR-H1) |
| Crew ore -> employer hangar | `H/OreHandover.js:313-347` | row `granting` -> grant -> row `delivered` | receipt key `industrial-hireling-ore:<manifestID>` |
| Legacy crew cargo (hired crews: out of use, code kept) | `H/CargoCustody.js:405-466`, :517-544 | manifest + contract flag saved -> items to escrow one by one -> manifest saved | manifest status + item location re-read |

## 6. Switches (defaults at an earlier commit; `XEVE` line = key line)

Freight (no restart flag in the schema; "live" not verified per key - I):
| Key | Default | Notes |
|---|---|---|
| `livingUniverseRouteGateGeometryEnabled` | true (`XEVE:1583`) | gate `livingUniverse.routeGateGeometry`; read per call, but specs keep the legs they were built with (FR-F4) |
| `livingUniverseDockedDwellSeconds` / `VirtualTransitSeconds` / `VirtualSystemDwellSeconds` / `TypicalInSystemWarpAU` | 180 / 18 / 25 / 20 (`XEVE:1471`, `:1556`, `:1661`, `:1568`) | pricing inputs |
| `livingEconomyMaxActiveJobs` | 320, 1-1000 (`XEVE:2142`) | scaled by mobilization (`LER:950-953`) |
| `livingEconomyMaxJobsPerPulse` | 24, 1-100 (`XEVE:2194`) | scaled by mobilization (`LER:955-958`) |
| `livingEconomyReplacementFreightSharePercent` | 75 (`XEVE:2207`) | public replacement share |
| `livingEconomyMarketSideSurplusHaulEnabled` | true (`XEVE:2597`) | needs station trading |
| station trading gate | (market guide) | while on, legacy public freight is off: `publicFreightEnabled = !livingEconomy.stationTrading` (`LER:9343`); stage 240 returns 0 |
| staging | persistence | `stateStore.isStagingEnabled()` (`LER:9338`); rollback env `EVEJS_ECONOMY_BOUNDED_FENCE=0` (read at `LER:1656`) |

Hired crews (out of use, code kept; `config/xeve.json` and `evejs.config.x-eve.json` override these; a new schema default does not reach a key that
already exists in `config/xeve.json` - I: the schema text of the belt-keep key says so, `XEVE:486`):
| Key | Default | Notes |
|---|---|---|
| `industrialHirelingsEnabled` | false (`XEVE:502`; also false in both config files) | master gate; scheduler starts only if on at boot (RESTART) |
| `industrialMiningCrewsEnabled` / `LegacyHiringEnabled` | true / true (`XEVE:515`, `:528`) | crew mode / single hires |
| `industrialHirelingsRemoteSitesEnabled` | true (`XEVE:587`) | off = no scene hooks (`industrialHirelingSessionHooks.js:14`, `:42`), no gas crews |
| `industrialHirelingsMaxActivePerCharacter` | 2 (`XEVE:655`); 10 in `evejs.config.x-eve.json` | active + paused count |
| `industrialHirelingsDefaultContractHours` | 24 (`XEVE:668`) | wall clock |
| `industrialHirelingsSchedulerIntervalMs` | 5000, min 1000 (`XEVE:681`) | read in `start()` only: RESTART |
| `...NavigationLegSeconds` / `Follow...` / `MaxJobsPerPass` / `HaulerTransitSeconds` / `industrialHirelingGasSitesEnabled` | 30 / 5 / 4 / 30 / false (`XEVE:694`, `:707`, `:795`, `:808`, `:644`) | leg times read per use (`H/Contracts.js:632-647`) |
| `industrialMiningCrewsMaxPhysicalShipsPerSystem`, `MaxDefensiveDrones` | 40, 20 | no code reader: only the schema and `config/xeve.json` (V `git grep`); they do nothing (FR-H6). The four dead crew switches (cargo cycle, threat defense, virtual production, economy) were removed (C16-D, 20 Dec 2026) |

Full value tables: technical/22 and technical/40, section 3.

## 7. Invariants (break one = bug)

1. A credit needs a custody receipt; a job row alone never authorizes one (rule 1).
2. Sum of a job's portions <= the original debit; hull bays sum exactly to the job quantity (`CR/freightCustody.js:53-55`, `:118-124`).
3. A portion credited `delivered` only at the op's destination; `returned` only at the op's source, held 1 h (`:39-41`, :61-63, :76).
4. A settled faction job (`factionSettledAtMs`) is never reconciled again (`LFL:701`).
5. Move-up never returns the small fit before the whole bigger fit is reserved (`SEC/haulerMoveup.js:150-153`).
6. One manifest id -> at most one crew ore grant (hired crews: out of use, code kept) (row + receipt key; `H/OreHandover.js:238`).
7. A hired-crew contract is in `/contracts` or `/archive`, never both, except after a failed remove (`H/State.js:284-296`).
8. Crew actor numbers stay below 9,000,000 (`H/Identity.js:7-8`, :173).
9. Gate off = no writes by the hireling pass (hired crews: out of use, code kept) and `hire` refuses before reading state (`H/Scheduler.js:65`; gate check at the top of each service call, e.g. `H/Contracts.js:1574`).

## 8. How to test

- `server/tests/`: 97 files match `-iE 'freight|hauler|fetch|escort|custody'` (some are generic custody files), 34 match `-iE 'hireling|crew'` (hired crews: out of use, code kept) (V `git ls-files`). Start with
  `livingFactionLogistics`, `freightSettlementStaged(Crash)`, `capsuleerFreightCustody`, `haulerMoveupStock`, `livingShipFetch`,
  `industrialHirelingOreHandover`, `industrialHirelingCargoCustody`, `industrialHirelingFeatureSwitches` (`.test.js`).
- Scripts: `server/scripts/verifyLivingEconomyStaleFreightRecovery.js`, `verifyLivingEconomyStaleFreightInvalidation.js`,
  `verifyIndustrialHirelingContracts.js`, `verifyIndustrialMiningCrewPartialRepair.js`, `verifyIndustrialCrewPresenceLifecycle.js`.
- Gridcheck scenario: `tools/gridcheck-scenarios/hireling-ore-anomaly-crew.json` (hired crews: out of use, code kept).
- Freight `*RestartWorld.test.js` abort before the cold phase on small heaps (technical/22 section 5).
- A new row must FAIL on the old code. None of these were run for this guide; bite not checked (I).

## 9. Seams (stock files touched; V `git cat-file` / `git ls-tree` against `stock-261130.2` = `f3db40bf9`, the newest stock merged when this list was checked)

Since the port this tree is on `stock-261223.2`; the list below was last checked against 261130.2.

No freight or hireling file exists in stock (hired crews: out of use, code kept). Stock files that call or mention hireling code (paths from `server/src/`): `_secondary/chat/luChatCommands.js:20`
(requires `H/Command.js`, which starts the scheduler); `services/industrialHirelings/industrialHirelingSessionHooks.js:12-68` (scene hooks, only with the remoteSites gate), `:605-613`
(employer detach); `gameStore/index.js:231`, `:417`, `gameStore/sqliteStore.js:168`, `gameStore/tableOwnership.js:188-190`
(table, row groups, owner); `services/character/charMgrService.js:233` (require); `services/mining/miningNpcOperations.js:232-241` (ore sink hook), `:2808`
(departure clearance key). Comment-only mentions: `luNpcDroneFlights.js:249`, `nativeNpcService.js:1474`, `miningNpcOperations.js:6554`.

## 10. Known flaws (short)

Freight:
- PL-07 (fixed in 1.0.2): a capped route through an Incursion is refused (4.4).
- A visible hauler on an ordinary freight run whose route is refused now docks and goes home (pilots guide 4.4, 1.0.2); one on a
  journey (for example a required-ice trip) still stands still.
- FR-F3 (W, known): inbound demand counts the full job quantity after a partial loss (technical/22 section 5).
- FR-F4 (W): route-spec cache key ignores the gate-geometry switch (`PLAN:227`, :284-286).
- FR-F5 (X): stale schema comment "Default off" above `livingEconomyMarketFreightFeesEnabled`, default is true (`XEVE:2702` vs :2706).

Hired crews (out of use, code kept; these flaws stay in the kept code):
- FR-H1 (M/W, known): no ISK is charged; the world-reset tool still reports escrow + balance as "owed back"
  (`tools/living-universe/reset-npc-world.js:586-588`; `AT/livingWorldReset.js:357-364`).
- FR-H2 (M): crew ore with no valid hire/destination station is refused by the sink, and custody settles it anyway: the ore is gone
  (`H/OreHandover.js:305-312`; `miningOreCustody.js:946-951`).
- FR-H3 (S): `/hireling dismiss` stands the crew down before the cargo check refuses (`H/Command.js:609-618`; `H/Contracts.js:1609-1615`).
- FR-H4 (S): a contract paused mid-route never advances or expires until resumed, and still counts toward the cap
  (`H/Contracts.js:56-59`, :2229, :2352).
- FR-H5 (S): archive is write-then-remove, not one transaction (`H/State.js:284-296`).
- FR-H6 (X/W, known): two crew settings have no code reader (section 6).
- FR-H7 (W): turning `industrialHirelingsEnabled` on needs a restart (rule 10); the docs do not say so.

## 11. Other docs for this area (link, do not repeat)

- Player text: `docs/living-universe/guide/22-hauling-and-logistics.md` (freight; current) and
  `docs/living-universe/guide/41-hired-crews.md` (crews; current, but it does not say that switching crews on needs a restart) (hired crews: out of use, code kept).
- Technical reference: `docs/living-universe/technical/22-hauling-and-logistics.md` (settings table, file groups, saved tables;
  values current, many code line numbers have drifted) and `docs/living-universe/technical/40-flight-and-hired-crews.md`
  (hired crews part: settings, packages, files; current except the restart note).
- History: `docs/LU-MONITOR.md` (crew sections; stale where it says the hirelings gate is on: it is off) (hired crews: out of use, code kept), `docs/changelog/hired-crews.md`.
- Corp haulers/members: `docs/LU-CORP-AGENT-GUIDE.md`; fleet ore custody: `docs/LU-MINING-AGENT-GUIDE.md`; market pick-ups,
  escorted market routes, freight fees: `docs/LU-MARKET-AGENT-GUIDE.md`; capsuleer recovery: `docs/LU-COMBAT-AGENT-GUIDE.md` section 4.6 (flight loss accounting: `docs/LU-PILOTS-AGENT-GUIDE.md` section 4.7).
