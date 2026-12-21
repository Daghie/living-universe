# LU Mining - agent guide

Status: written 19 Dec 2026, checked against LU 261219.1. Audience: coding agents and developers who change Living Universe
mining: NPC mining wings and managed fleets, ore custody, belts/sites/moon ore/gas/ice, mineral reserves, pirate mining, the
mining-mission layer, jetcans, crew ore compression and mining refits. Read this before touching a file in section 1.
Player-corp mining ops are in `docs/LU-CORP-AGENT-GUIDE.md`; hired-crew contracts and ore handover (hired crews: being removed after 1.0) are in `docs/LU-FREIGHT-AGENT-GUIDE.md` (sections 1.3, 4.8-4.10).

Tags: **V** = read in code at LU 261219.1, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`MS/` = `server/src/services/mining/`, `SEC/` = `server/src/_secondary/`, `AT/` = `server/src/space/npc/ambientTraffic/`,
`LUR` = `AT/livingUniverseRuntime.js`, `LER` = `AT/livingEconomyRuntime.js`, `NPCOPS` = `MS/miningNpcOperations.js`,
`XEVE` = `server/src/config/schema/xeve.js`, `MSCH` = `server/src/config/schema/mining.js`, `GATES` = `server/src/config/subsystemGates.js`.

## 0. Rules before you edit

1. Ore has one ledger. Every unit a managed fleet mines is credited to custody (`creditOre`, `MS/miningOreCustody.js:374`) and must
   leave it as a delivery or a write-off. The identity `mined + external == delivered + writtenOff + outstanding` is the check
   (V comment `MS/miningOreCustody.js:33-34`). Anything that removes a hull, a hold row or a jetcan must write its ore off FIRST,
   like `removeMiningJetcan` does (V `NPCOPS:4488-4505`). Corp op hulls removed by a site despawn are the known case that does not
   (corp guide flaw F1).
2. Rock debit and cargo grant go through the intent journal `MS/miningCargoCommits.js` (V header :3; `commit` :579, `settle` :293):
   intent flushed, rock debited once, cargo granted once, completion flushed. Never debit a rock or add mined cargo beside it.
3. A wing never travels to a new site before its new destination and settled hold are durable: the site fence
   (V `SEC/miningSiteFence.js:9-11`, `SEC/miningSiteContinuation.js:61-62`). Keep the fence when you add a new hop or route.
4. Mining pays from time windows (`op.miningStartedAtMs`, `manifest.virtualCheckpointAtMs`) that only move forward. Skipping mining
   calls does not stop pay; you must shift the window (V `SEC/miningAccrualPause.js:3-8`, `shift` :23-40).
5. A saved refit intent owns the wing until stock and actor rows agree (V `SEC/multiRoleMiningRefits.js:10-12`). Never clear
   `miningRefitIntent` before the projection checkpoint (:132-135). Read flaw MN1 first: a failed replay also blocks start-up.
6. Do not add synchronous saves per mining tick. Rock debits already flush per cycle; belt generations ride one queued handoff per
   tick (V `MS/miningRuntimeState.js:714`, comment :730-732, `scheduleBeltGenerationHandoff` :734); moon rocks use no per-cycle fence on purpose
   (V `SEC/moonBeltDeposits.js:155-166`).
7. Hold arithmetic has two rules on purpose: the site room check matches the native cycle's whole-unit floor and must not round
   up free room ("a tolerance here can restart duty forever", V `SEC/miningSiteRuntime.js:77-79`); the on-grid "hull done" rule allows a
   1e-6 m3 epsilon so a hull is not left idle on a belt (V `SEC/miningHoldFit.js:3-13`). Change one only with the other in view.
8. Pirate and home-deposit custody never grants replacement ore when native rows are missing or corrupt
   (V `SEC/pirateHomeDeposits.js:114-117`, :135-140, :160-162). Keep "missing custody never authorizes replenishment".
9. `NPCOPS` (12,590 lines) and `MS/miningRuntimeState.js` are stock files with large LU changes (section 9). Rebase or edit them
   only with the stock-seams notes open.
10. Before you fix a flaw in section 10, write a test that FAILS on today's code.

## 1. Module map (V file sizes by `wc -l` at LU 261219.1)

### 1.1 Ore engine, custody, persistence (`MS/`)
| File | Lines | Job |
|---|---|---|
| `NPCOPS` | 12590 | Managed NPC mining fleets in a real scene (hired crews, corp ops, LU wings while materialized): custody wiring :195-286, `creditDeliveryToEconomy` :232-259, `ensureOreCustodyRestored` :267, `appendNpcMiningCargo` :3743, `sealAndDeliverNpcOreHold` :3851, jetcans :3926-5606, compression hook :4295-4352. |
| `miningOreCustody.js` | 1512 | Ore ledger: `creditOre` :374, `sealHold` :542, `recordDelivery` :888, `writeOffManifest` :1003, corp handoff recovery :1138-1266, `restoreFromStore` :1325. Remembers 2,048 deliveries (:46). |
| `miningCustodyStore.js` | 391 | Durable half: table `miningCustodyState` (:30), per-cycle journal ring 20,000 rows (:36). |
| `miningCargoCommits.js` | 633 | Intent journal, table `miningCargoCommits` (:11); `commit` :579, `settle` :293; producer cap 100,000 rows (:621). |
| `miningRuntimeState.js` | 2883 | Rock state, table `miningRuntimeState` (:53): `persistBeltGeneration` :714, `commitCargoDepletion` :1204, marker `/beltGenerationsKept` :2392. |
| `miningSaveGuard.js` | 141 | Coerces typed rock fields so one bad value cannot refuse a whole system row (V header :3). |
| `miningRuntime.js`, `miningOffGridCycle.js`, `miningCycleArithmetic.js` | 1556, 644, 151 | Cycle execution on grid and off grid (I: names; not traced for this guide). |
| `crewOreCompression.js` | 192 | Pure compression rules for hired crews (being removed after 1.0; do not build on it): hold timeout 3 min (:25), hauler delivers after 30 min (:22), verdicts `beforeJettison` :117-169. |
| `miningResourceSiteService.js`, `iceSystemAuthority.js`, `oreAnomalySecurityAuthority.js`, `lowsecResourcePolicy.js`, `miningResourceIntelligence.js` | 1720, 774, 717, 405, 670 | Generated ice/gas sites, ice per system, ore-anomaly tiers, low-sec ore policy, ore location intelligence (I: headers only). The first three are stock files with LU changes (section 9). |

### 1.2 LU wings: sites, journeys, ore presence (`SEC/`)
| File | Lines | Job |
|---|---|---|
| `miningSiteJourney.js` | 103 | Ordinary wing hop owner: `prepare` :35, `travel` :55, `tick` :63 (outbound -> mining -> returning). |
| `miningSiteContinuation.js` | 164 | `continueMining` :73: next rock in the same system, else multi-system search; writes the transition; `resume` waits for the fence. |
| `miningSiteSearch.js` | 107 | Budgeted search: 64 steps per pass, 16 per wing (:5-6). |
| `miningSitePermissions.js`, `miningSiteRuntime.js`, `miningSiteFence.js` | 100, 190, 76 | Where a wing may go per kind; site expiry 3 h lowsec expedition / 6 h other (V `miningSiteRuntime.js:153`); fence 5 s / 1 s / 30 s (V `miningSiteFence.js:22-23`). |
| `miningHopSettlement.js` | 18 | `settleAbandonedHop` :8-16: re-closes a cargo record reopened by a hop when the wing is sent home. |
| `miningAccrualPause.js` | 68 | No ore while a wing hides (memory only). |
| `miningDepositTombstone.js` | 44 | 6 h tombstone for a pruned delivered deposit (:10); `mayCreateDeposit` :38-42. |
| `miningHoldFit.js` | 21 | Hull is done when no unit of any assigned rock fits (:11-19). |
| `moonBeltPolicy.js`, `moonBeltDeposits.js`, `moonBeltRuntime.js` | 72, 170, 63 | Moon ore in ordinary belts: presence 0.3 (:10), caps per band (:13), 24 h wall-clock renewal. |
| `curseMiningSites.js` | 450 | Curse region (no belts): 3-12 ore anomalies per system (:20), one refill per pass (:40). |
| `beltRemnantSite.js` | 83 | Rewrites the Asteroid Belt Remnants template: 36 rare rocks (:30-45), revision 3 (:78). |
| `deepCoreOreGate.js` | 121 | LU faction miners mine deep-core ore only with a deep-core module (gate :14, `mayMine` :80). |
| `ordinaryOrePresence.js`, `miningBeltDispatch.js`, `oreAnomalyMining.js` | 49, 331, 342 | Ore-type presence without an inventory; ore-anomaly sharing; share of trips sent to anomalies (I: headers). |
| `gasSites*.js`, `gasHarvesting*.js`, `iceCheckpointPolicy.js` | | Gas sites and harvest settlement (raw gas to a faction receipt, no ISK); ice fence policy (I: headers; see `docs/GAS-SITES.md`). |

### 1.3 Pirate mining, missions, refits (`SEC/`, `AT/`)
| File | Lines | Job |
|---|---|---|
| `pirateMining.js` | 311 | Dispatch pass `createPirateMining` :29: ready test :114-120, supply plan every 60 s :126-131, launches :147-288. |
| `pirateMiningSupply.js`, `pirateMiningSources.js`, `pirateMiningSourceOrder.js`, `pirateMiningRendezvous.js`, `pirateMiningDiagnostics.js`, `pirateMiningShortfalls.js`, `pirateMiningLanding.js` | 230, 132, 58, 99, 110, 15, 23 | Shortfall -> ore offers, sources per system, ranking, escorts and rendezvous, trip report and blockers. |
| `pirateHomeDeposits.js`, `pirateHomeDepositRuntime.js` | 184, 57 | 22 finite home deposits per world and their native adapter. |
| `AT/livingModules/pirateMining.js`, `pirateMiningSlices.js` | 33, 20 | Module host descriptors (section 3). |
| `miningMissions/server.js`, `miningMissionAuthority.js`, `miningMissionStore.js` (+ fleet adapter, ice discovery/destruction, order ownership) | 273, 1444, 197 | Economy mining demand -> missions that borrow LU miners. |
| `luMissions/miningMissions.js` | 114 | Agent-mission content for Mining agents L1-4 in high/low-sec (V :31-37). Mission design: lu-missions area. |
| `multiRoleMiningRefits.js`, `multiRoleMiningFits.js`, `multiRoleMiningKits.js`, `miningRefitRequests.js` | 185, 99, 42, 259 | Ore/ice/gas refit at the home berth with a saved intent; fit pointers; one-time ice/gas kits; 60 s missing-module review (:9). |
| `mineralReserveConfig.js`, `mineralReservePolicy.js`, `mineralReserveMining.js` | 36, 395, 66 | Faction mineral SELL floors and the shortage -> ore order plan. |
| `AT/livingEconomyMiningDemand.js` | 750 | Blocked minerals -> mining demand rows (TTL 2 h :60, max 4 per pulse :64). |
| `miningDropoffFreight.js` | 69 | Freight opportunities from mining drop-off holdings to pirate factories. |

## 2. Data model and persistence

| Store | Writer | Content |
|---|---|---|
| table `miningRuntimeState` | `MS/miningRuntimeState.js` | `/systems/<s>/entities/<id>` rock remainders, `/systems/<s>/belts/<b>` belt generation, `/systems/<s>/moonBelts/<b>`, `/beltGenerationsKept` marker (V :53, :714, :2392; I paths from reader trace). |
| table `miningCargoCommits` | `MS/miningCargoCommits.js` | One row per producer (actor + module); flushed per intent and per completion (V :11, :579-623). No pruner found (flaw MN9). |
| table `miningCustodyState` | `MS/miningCustodyStore.js` | Ledger, deliveries, holdings, external receipts, cycle journal (V :30, :36). |
| table `miningMissionState` | `SEC/miningMissions/miningMissionStore.js` | Missions + demands; closed missions capped at 2,000 (V :19, :23). |
| living state, flight row | LUR | `miningManifest`, `miningSiteJourney`, `miningSiteTransition`, `lowsecExpedition` (pirate ops carry `pirate: true`, V `SEC/pirateMining.js:228`), `miningRefitIntent`. |
| living state root | `SEC/pirateHomeDeposits.js` | `pirateHomeDeposits { revision, onlineMs, deposits, lastError, slotErrors, recordedAtMs }` (V :48, :62-64). Ore quantities stay in the mining/dungeon stores (V :38-39). |
| economy rows | LER | `miningDeposits` (`LEM-<cycleID>`, `LEM-CUSTODY-<manifestID>`), `miningDemands`, mineral reserve policy (V `LER:4414`, :6459). |
| memory only | | Accrual pause episodes (V `SEC/miningAccrualPause.js:10`), compression holds/backoffs on the fleet record (V `NPCOPS:4316-4340`; I that fleet records are not saved), agent-mission held set (V `SEC/luMissions/miningMissions.js:29`). Lost on restart. |

Restart: `restoreFromStore` reloads ledger and deliveries and writes off every holding whose hull did not survive, except LU actors
and retained paid-mining holds (V `MS/miningOreCustody.js:1414-1424`, reason `npc_hold_lost_restart`; retained holds passed from
`NPCOPS:273-276`). It runs once before the first cycle, retried at most every 1 s (V `NPCOPS:267-271`).

## 3. What runs when

| What | Cadence | Where |
|---|---|---|
| Rock cycles, on-grid fleets | scene tick | `MS/miningRuntime.js`, `NPCOPS` (I: not traced) |
| Pirate mining pass | every 15 s, module `pirateMining`, order 44; stages deposits -> curseSites -> dispatch | V `AT/livingModules/pirateMining.js:4`, :14-18 |
| Pirate pass slices | every 1 s, order 43, same switch (`gateOf`) | V `AT/livingModules/pirateMiningSlices.js` (descriptor `id: "pirateMiningSlices"`) |
| Pirate pass age limit | 60 s .. 10 min, then the pass rolls over and writes its report | V `SEC/pirateMining.js:19-26`, :56-67 |
| Pirate supply plan | once per 60 s inside the pass | V `SEC/pirateMining.js:126-131` |
| Home deposits update | at most once per 60 s | V `SEC/pirateHomeDeposits.js:43-45` |
| Mining missions | `setInterval` 5 s (min 1 s), only if enabled at start | V `SEC/miningMissions/server.js:36`, :234-247 |
| Refit missing-module review | 60 s | V `SEC/miningRefitRequests.js:9` |
| Moon belts | per scene every 60 s | V `SEC/moonBeltRuntime.js:41-42` |
| Economy pulse stages | `mineralReserves` order 85, `miningSettlement` 90, `miningDemand` 190, `miningStockDemand` 230 | V `AT/livingEconomyPulseStages/09-mineralReserves.js:3`, `09-miningSettlement.js:7`, `19-miningDemand.js:9`, `23-miningStockDemand.js:15` |
| Delivered deposit prune | delivered rows kept 2 h with xEve on, else 24 h; then tombstone 6 h | V `LER:9101-9105`, `SEC/miningDepositTombstone.js:10` |

## 4. Main flows

### 4.1 Ordinary LU wing (flight, mostly off grid)
1. Duty gives the wing a belt and a manifest (`cycleID`, `currentSite`) (I: not traced).
2. `prepare` creates `flight.miningSiteJourney` when the site is in another system (V `SEC/miningSiteJourney.js:35`).
3. `tick`: a returned journey settles home, a lost one calls `lost`, then the journey row is deleted (V :63-75). While hiding the
   accrual gate skips mining (V :78). On arrival the wing mines until its work time or native readiness, then `continueMining` or
   home (I from reader trace :81-96).
4. `continueMining`: no hold room -> stop; nearest same-system rock; else search (V `SEC/miningSiteContinuation.js:73`). A hop
   reopens the manifest (`siteSequence + 1`, `completedAtMs = 0`) (I from reader trace :122-133).
5. Dock -> `notifyMiningArrival` creates deposit `LEM-<cycleID>` if `mayCreateDeposit` allows (V `LER:4414`, `SEC/miningDepositTombstone.js:38-42`).
6. Pulse `processPendingMiningDeposits` refines at the station's refinery efficiency (`getNpcRefineryEfficiency`: station base
   yield, best refining pilot, global multiplier, war ramp; V `LER:6222-6232`), frozen into the deposit when it settles (V comment
   :6217-6221; only a legacy deposit with no field replays at 0.5), or credits raw ore, into station stock through keyed `adjustStocks`
   (V `LER:6547`; I for the key name `makeMiningRefineAdjustmentID` from reader trace :6670-6700).

### 4.2 Managed fleet (on grid) -> custody -> stock
1. Mined: `appendNpcMiningCargo` -> `creditOre` (origin MINED) (V `NPCOPS:3743`).
2. Full hold -> jetcan (only when full, unless forced or held for a compressor) (V `NPCOPS:4316-4329`). Jettison keeps ore in
   custody (V `NPCOPS:3983-3986`); a destroyed can is written off first (V :4488-4505).
3. Deliver: `sealAndDeliverNpcOreHold` seals (empties) the hold, then `recordDelivery` (V `NPCOPS:3851-3866`).
4. `recordDelivery` is idempotent by manifest ID + fingerprint, calls the stock credit, then settles the ledger even if the credit
   refused or threw (V `MS/miningOreCustody.js:941-976`; flaw MN2).
5. Stock credit `creditDeliveryToEconomy`: a corp-op fleet hands ore to its own sink; else `miningNpcEconomyDeliveryEnabled` and
   the living economy must be on; then `notifyCustodyDelivery` writes pending deposit `LEM-CUSTODY-<manifestID>` (V `NPCOPS:232-259`,
   `LER:6430-6460`). Unmodelled station -> refused `CUSTODY_DESTINATION_NOT_MODELLED` (V `LER:6455-6456`).

### 4.3 Pirate mining dispatch
- Ready miner: docked, not materialized, no mission/encounter/freight/duty move/retirement/known-space ice, no replacement demand,
  closed expedition, empty hold (V `SEC/pirateMining.js:114-120`). Only rung 3 or 4 and a settled manifest launch (V :151-152).
- Unsupplied crew -> blocker CREW (V :153-157). A wing that docked after the last plan waits for the next plan (V :163).
- Moon trips need a ready supplied escort in the same system (V :164-166); corridor supply trips need an escort unless the
  candidate says otherwise (V :197-199). Routes through a live Incursion are skipped (V :169-170).
- Refit before launch (`prepareMiner`); a failed refit records `lastError` and tries the next candidate (V :224-227).
- Supply trips work at most 30 min (V :236-237). Escort in another system -> status `rendezvous` (V :238-242).
- The settled manifest is cleared before the journey claim and restored if the claim fails (V :254-262).
- Home deposits: 5 pirate factions, 4 slots each, 5 for factions 500011 and 500020 (index 4 = Omber) = 22; Veldspar 20,000 m3,
  Omber 6,000 m3; renewal 24 h wall clock after depletion; deadline is checkpointed before the site is closed
  (V `SEC/pirateHomeDeposits.js:2-3`, :6, :18, :68-90, :105-112, :123-132). Used only as backup sources (V `systems()` :174-180).

### 4.4 Mining missions (economy layer)
Economy mining demand -> `requestMission` -> mission ID written back on the demand; a complete/failed/missing mission closes the
demand (I from reader trace `SEC/miningMissions/server.js:131-185`). Tick errors are logged and the timer keeps running
(V :208-232). Enabled = `miningMissionsEnabled === true` AND the store allows mutation of `miningMissionState` (V :44-47).

### 4.5 Refit (ore/ice/gas) at the home berth
`refit` saves `miningRefitIntent`, checkpoints, then `applyIntent`: checkpoint, identity check, one ledger batch (return old fit,
reserve + issue new), update actors and flight, checkpoint, clear intent, checkpoint (V `SEC/multiRoleMiningRefits.js:74-164`).
Wing refit only when docked, no mission/journey/open expedition, empty hold (V :166-178). Kits: one-time ice/gas grants with a
permanent token (I from reader trace `multiRoleMiningKits.js:31-57`).

### 4.6 Crew ore compression (hired crews)
**Hired crews are an early concept being removed after 1.0; do not build on it.** The managed-fleet engine (`NPCOPS`) stays; it also serves corp ops and LU wings.
Set at crew spawn when `industrialHirelingOreCompressionEnabled !== false`, mode `outOfRange: "hold"`, `jettison: "afterCompress"`
(V `server/src/services/industrialHirelings/industrialHirelingRuntime.js:1748-1752`). Verdicts: off / no compressor / nothing to
compress -> raw jettison; out of range -> hold up to 3 min, then raw jettison; compressed -> same units as compressed type
(V `MS/crewOreCompression.js:117-169`). A failed raw dump backs off compression 10 min, retrying the dump every 30 s
(V `NPCOPS:4295-4296`, :4330-4343).

## 5. Money and item moves

No ISK moves in the mining core; ore becomes money only through economy stock and market sales, and gas settlement is raw gas to a
faction receipt (I from header `SEC/gasHarvestingSettlement.js:1-2`). Item moves and their keys:

| Move | Key | Order |
|---|---|---|
| Rock -> hold | `commandID npc-mining:<key>:<cycleMs>` (I from reader trace) | intent flush -> rock debit flush -> cargo grant -> completed (V `MS/miningCargoCommits.js:293`, :579-623) |
| Hold -> jetcan | custody unchanged | debit hold only (V `NPCOPS:3983-3986`) |
| Jetcan destroyed | manifest `npc_jetcan` | write-off BEFORE item removal (V `NPCOPS:3951-3981`, :4488-4505) |
| Hold -> delivery | manifest ID + fingerprint | seal hold -> stock credit -> ledger -> `saveDelivery` -> `persistLedger` (V `MS/miningOreCustody.js:952-987`) |
| Delivery -> stock | deposit `LEM-CUSTODY-<manifestID>` | pending deposit, pulse `adjustStocks` (V `LER:6459`) |
| Flight ore -> stock | deposit `LEM-<cycleID>` | pending -> keyed stock adjustment -> delivered (I from reader trace `LER:6670-6700`) |
| Refit | intent ID `mining-refit:<tokens>` | intent checkpoint -> one ledger batch -> projections checkpoint -> clear (V `SEC/multiRoleMiningRefits.js:132-162`) |
| Home deposit renewal | slot `generation` | deadline checkpoint before close; renewal checkpoint before new site (V `SEC/pirateHomeDeposits.js:105-112`, :129-131) |
| Agent mining missions | stock reward pipeline | LU only authors the amount when the percent is not 100 (V `SEC/luMissions/miningMissions.js:44-60`) |

## 6. Switches (key, default at LU 261219.1, live/restart)

| Key | Default | Live/restart |
|---|---|---|
| `livingUniversePirateMiningEnabled` | true (V `XEVE:1678`) | module-host gate (V `GATES:139-143`); I: live via the host |
| `livingUniversePirateMiningSliceMs` | 10, 0..1000; 0 = one unbounded pass (V `XEVE:1688`, `SEC/pirateMining.js:69`) | read per pass (I) |
| `miningMissionsEnabled` | true (V `XEVE:3474`; after 1.0 always on; the switch will be removed) | today: disable = live (checked per tick); enable after start = RESTART (V `SEC/miningMissions/server.js:209`, :234-237). Do not tell anyone to switch it off. |
| `miningMissionsTickIntervalMs` | 5000 (V `XEVE:3493`) | restart (read at `exec`, V server.js:244) |
| `miningMissionsStopAtOrderedAmount` | false (V `XEVE:3507`) | I: live |
| `luMissionsMiningEnabled` / `...SharePercent` / `...RewardPercent` | true / 100 / 100 (V `XEVE:4584`, :4599, :4615) | ON needs a restart (generator built only if on at start, V `SEC/luMissions/generatorsB.js:50`); OFF, share and reward are live (re-read per offer, V `SEC/luMissions/miningMissions.js:40`, :68) |
| `livingUniverseOreAnomalyMiningPercent` | 50 (V `XEVE:4002`) | I: restart (picker built at start) |
| `livingEconomyDeepCoreMercoxitEnabled` | true (V `XEVE:2644`) | gate `livingEconomy.deepCoreMercoxit` (V `SEC/deepCoreOreGate.js:14`); I: live |
| `livingEconomyEmpireDeepOresEnabled` | true (V `XEVE:2622`) | "Fully applied at the next server start"; existing belts keep their ore (V description :2627) |
| `industrialHirelingOreCompressionEnabled` (hired crews, being removed after 1.0) | true (V `XEVE:691`) | new crews only (read at spawn, V `industrialHirelingRuntime.js:1748-1752`) |
| `industrialMiningCrewsCargoCycleEnabled` (hired crews: being removed after 1.0) | removed (C16-D, 20 Dec 2026) | was DEAD: nothing read it; now a retired key in `manager.js` LEGACY_TOMBSTONES |
| `miningNpcJetcansRequireFullHold` | true (V `XEVE:198`) | only `false` turns it off (V `NPCOPS:4325`); I: live |
| `miningNpcJetcanCapacityM3` | no schema entry; code default 27,500, min 1,000 (V `NPCOPS:130`, :3926-3934) | read per call |
| `miningNpcCustodyPersistenceEnabled` | true (V `MSCH:662`; `config/mining.json` key `miningNpcCustodyPersistenceEnabled`) | restart (read at module load, V `NPCOPS:223`) |
| `miningNpcEconomyDeliveryEnabled` | true (V `MSCH:705-706`) | per delivery (V `NPCOPS:242`) |
| `miningNpcCycleJournalMaxRows` | 20000 (V `MSCH:690`) | I: restart |
| `asteroidBeltStartupReset` | true (V `MSCH:821`) | boot only; saved generations are kept after the one-time marker (V marker `MS/miningRuntimeState.js:2392`) |
| Mineral reserve floors + `livingEconomyWorkingSupplyDays` 3, `livingEconomyReserveBurstShips` 24, `livingEconomyReservePolicySeconds` 60, `livingEconomyIceProductMinimum` 100 | V `SEC/mineralReserveConfig.js:6-23` (Tritanium/Pyerite 500 M ... Morphite 500 k) | policy recaptured when the config changes (I from reader trace `LER:8250-8255`) |

Code constants (no setting): accrual pause, compression hold 3 min, refit review 60 s, tombstone 6 h, home-deposit renewal 24 h,
moon presence 0.3, Curse 3-12 sites, remembered deliveries 2,048, cargo-commit cap 100,000, site fence 5 s / 1 s / 30 s.

## 7. Invariants the code relies on

1. One delivery per manifest; replay by manifest ID + fingerprint, mismatch = `DELIVERY_CONFLICT` (V `MS/miningOreCustody.js:893-899`).
2. A producer's unfinished cargo intent settles before a new one (V `MS/miningCargoCommits.js:600-604`).
3. A re-delivery of the same cycle cannot re-create its deposit for 6 h (tombstone, V `SEC/miningDepositTombstone.js:10`, :36-42); after
   that, a late re-delivery relies on the cycle-time guard (stored credit >= cycle completion, V comment :8-9).
4. Moon rock IDs are never reused or wrapped: out-of-range IDs throw `MOON_BELT_ID_OUT_OF_RANGE` (V `SEC/moonBeltPolicy.js:45-51`). Renewal
   clocks are wall clock: moon belts (V `SEC/moonBeltDeposits.js:56-60`, the name `onlineMs` is kept but the value is real time) and home
   deposits (V `SEC/pirateHomeDeposits.js:4-6`).
5. A hull is done mining only when no unit of any assigned rock fits (V `SEC/miningHoldFit.js:3-19`).
6. Refit intent: intent durable before stock moves, projections durable before the intent clears (V `SEC/multiRoleMiningRefits.js:77-79`, :132-135).
7. Corp idle mining skips a busy site (`BELTS_OCCUPIED`, V `server/src/_secondary/playerCorporations/playerCorpIdleMining.js:526`); whether LU wings skip a
   system with player sessions off grid is not traced.

## 8. How to test

- Fast lane from `server/`: `npm test` (`tools/fast-lane.js`); world lane `npm run test:world` (V `server/package.json:17-18`).
  Single file: `node --env-file=tests/quiet.env --test tests/<file>.test.js` (I: same pattern as the corp guide).
- 206 test files in `server/tests` match `mining|pirateMining|moonBelt|gasSite|crewOre|jetcan|mineralReserve|curse|deepCore|oreAnomaly|beltRemnant` (V `ls | grep -ciE`).
- Key rows: custody `miningOreCustody*.test.js`; tombstone `b31MiningDepositTombstone*.test.js`; fence `miningSiteFence*.test.js`;
  hops `miningHopSecondBeltWorld.test.js`; pause `miningAccrualPause.test.js`; refits `multiRoleMiningRefits.test.js`;
  pirates `pirateMiningEconomy.test.js`, `pirateHomeDeposits.test.js`; missions `miningMissionStartup*.test.js`;
  compression `crewOreCompression.test.js`; moon `moonBeltDeposits.test.js` (V file names).
- No test file is named for `miningHopSettlement`, `miningDropoffFreight` or `miningSitePermissions` (I from file names; indirect cover possible).
- A row that stubs the store or the stock credit does not prove custody; drive the real custody store.

## 9. Seams

With stock EveJS (files that exist in `stock-261130.2` = `f3db40bf9`, the newest stock merged, V `git ls-tree`; size of LU change by `git diff --stat`):
- Partial list, largest LU changes first: `NPCOPS` (about 14k changed lines), `miningLedgerState.js`, `oreAnomalySecurityAuthority.js`,
  `miningRuntimeState.js`, `miningCargoCommits.js`, `miningResourceSiteService.js`, `miningRuntime.js`, `miningInventory.js`,
  `miningStartupSummary.js`. Also stock: `iceSystemAuthority.js`, `npcMiningCargo.js`, `miningConstants.js`, `miningDogma.js`, `miningMath.js`
  and others (`git ls-tree stock-261130.2`).
- LU-only in `MS/`: `miningOreCustody.js`, `miningCustodyStore.js`, `miningOffGridCycle.js`, `miningResourceIntelligence.js`,
  `virtualMiningTransactions.js`, `lowsecResourcePolicy.js`, `crewOreCompression.js`, `miningSaveGuard.js` and smaller files.
- Agent missions plug into the stock mission offer path (V `SEC/luMissions/miningMissions.js:62-66`: no LU mission = stock pick).
- Pirate home deposit templates enter through the dungeon authority (I from reader trace `server/src/services/dungeon/dungeonAuthority.js:535`).
With the rest of LU: corp ops (custody handoff, corp guide), hired crews (spawn options, deliveries) (hired crews: being removed after 1.0), living economy (deposits,
demands, reserves), pilots (flights, refits, escape episodes), capsuleer recovery (safe returns of mining holds).

## 10. Known flaws (code reading at LU 261219.1; none reproduced by a test; short list)

| Id | Class | Flaw | Workaround |
|---|---|---|---|
| MN1 | S | A refit intent that cannot replay (pilot identity changed, stock refused) stays forever; every later refit of that wing fails, and start-up stock genesis throws `LIVING_UNIVERSE_MINING_REFIT_RECOVERY_PENDING` (V `SEC/multiRoleMiningRefits.js:80-84`, :108-113; `LUR:7121-7124`). | None in code. |
| MN2 | M | A managed-fleet delivery whose stock credit is refused or throws is still settled as delivered: the hold was emptied, the ore never reaches stock, nothing reads `stockCredit` again (V `MS/miningOreCustody.js:946-976`). | Keep the living economy on and deliver to modelled stations. |
| MN3 | M | A failed `recordDelivery` after `sealHold` only logs; the ore is neither delivered nor written off (V `NPCOPS:3858-3873`). | None. |
| MN4 | M | The pause episode is memory only and "a restart forgets the episode" (V `SEC/miningAccrualPause.js:6-10`); so a restart while a wing hides pays the hidden time (I: nothing shifts the window after a restart). | None. |
| MN7 | S | A pirate home deposit whose native site vanished before its rocks reached 0 is marked `NATIVE_SITE_UNAVAILABLE` every minute and never renews (V `SEC/pirateHomeDeposits.js:134-140`, :160-162, :178). | Operator repair. |
| MN9, MN15 | S/P | `miningCargoCommits` rows are never pruned; at 100,000 producer rows new producers are refused; each commit counts all rows (V `MS/miningCargoCommits.js:621`). | None. |
| MN8 | S | While the switch exists (it will be removed after 1.0, always on): a server that booted with `miningMissionsEnabled` off starts nothing when it is turned on later (V `SEC/miningMissions/server.js:234-237`). | Restart. |
| MN13, MN16 | W/X | Stale code text: "Off by default" (`SEC/miningMissions/server.js:16`, default true) and "Only this online clock" (`SEC/pirateHomeDeposits.js:38-39`, clock is wall time :6); dead switch `industrialMiningCrewsCargoCycleEnabled` (removed C16-D). | Read code, not comments. |

Corp-shared: ore-site despawn removes corp op hulls without a custody write-off -> `CORP_MINING_HOLD_MISMATCH` (corp guide, flaw F1).

## 11. Other docs for this area (link, do not repeat)

- Player text: `docs/living-universe/guide/21-mining.md` (current except the moon-presence, empire deep-ores and Belt Remnants lines),
  `docs/living-universe/guide/41-hired-crews.md` (crews) (hired crews: being removed after 1.0), `packaging/docs/PIRATE-MINING.md` (pirate mining, mod text),
  `packaging/docs/GAS-SITES.md` (gas, player text; older than the dev copy).
- Technical reference: `docs/living-universe/technical/21-mining.md` (long table reference; stale on moon presence and the empire
  deep-ores default).
- Design pages: `docs/GAS-SITES.md` (gas catalog/persistence), `docs/MOON-ORE-BELTS.md` (stale on presence: says one belt in ten,
  code 0.3), `docs/MINERAL-RESERVES.md` (floors match code), `docs/LOWSEC-RESOURCE-POLICY.md` (historical design of corridors and
  moon expeditions).
- History: `docs/changelog/mining.md` (engineering write-ups per change).
- Corp mining ops, paid lasers, corp custody handoff: `docs/LU-CORP-AGENT-GUIDE.md` sections 4, 5 and 10.
- Neighbours: `docs/LU-FREIGHT-AGENT-GUIDE.md` (hired crews, ore handover) (hired crews: being removed after 1.0), `docs/LU-INDUSTRY-AGENT-GUIDE.md` section 4.3 (how mining demand is raised), `docs/LU-EVENTS-AGENT-GUIDE.md` (industrial mining event, alliance mining wings).
