# LU Industry - agent guide

Status: written 19 Dec 2026, first checked against LU 261219.1, updated against the shipped LU 1.0.1 code: claims in files changed since were re-read,
unchanged files keep their lines, moved lines were re-mapped from the diff. Sections changed for 1.0.2 say so and cite a 1.0.2 build.
Audience: coding agents and developers who change NPC/faction
industry in the Living Universe: manufacturing, ore reprocessing, mining demand, blueprint authority and copies, Manufacturer
workers (skills, idle reasons, research trips), replacement fits for lost ships, deployment fit/drone stock, pirate bills,
datacore sales and industry history. Read this before touching any file listed in section 1.

Not here: pulse scheduling and stage registry ([LU Market agent guide](LU-MARKET-AGENT-GUIDE.md), sections 1.4 and 3), player-corp industry and the corp reprocess tax / wallet cap
(see [LU Corp agent guide](LU-CORP-AGENT-GUIDE.md), sections 1.3 and 5), market book and build-to-order pricing
([market technical reference](living-universe/technical/23-market.md)).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift: search by
function name first, use the number only as a hint. Short names:
`A/` = `server/src/space/npc/ambientTraffic/`, `S/` = `server/src/_secondary/`, `STAGES/` = `A/livingEconomyPulseStages/`,
`XEVE` = `server/src/config/schema/xeve.js`, `GATES` = `server/src/config/subsystemGates.js`. Config defaults are quoted
from `config/xeve.json` (key name, no line number).

## 0. Rules before you edit

1. Every stock move carries a stable adjustment id and is idempotent by that id. Industry output ids come from
   `makeIndustryAdjustmentID` (job id + station + product + phase, namespace v2; V `A/livingEconomyIndustry.js:1549-1577`);
   reprocessing ids are frozen per run, leg and type (V `A/livingEconomyReprocessing.js:28-34`). Never add a stock call without one.
2. Reprocessing order is fixed: ORE DEBIT first, mineral credit after, never in the same batch. A crash then owes minerals, it never
   hands out free ones (V header `A/livingEconomyReprocessing.js:28-34`, `settleRuns` comment :616-624). Never salt a debit.
3. A reprocessing run freezes its yield (`efficiency`) and outputs at planning; nothing may be re-derived at settlement
   (V `A/livingEconomyReprocessing.js:102-105`, run row :552-575).
4. Job completion, its daily total and its receipt are ONE checkpoint (V `A/livingEconomySplitStorage.js:458`). A new field that must
   survive with a completion goes on the job row or the history meta, not in a side table.
5. A new economy collection must be listed in `A/livingEconomySplitStorage.js` (entity specs :81-100 or auto-diff specs :141-149) or
   it rides inside a meta row (I: unnamed state is persisted through meta, see the comment at :134-140).
6. The NPC reprocessing lane has NO ISK and no fund cap. The "reprocess fund cap" is the player-corp lane
   (`S/playerCorporations/jobs/reprocessForJobs.js`, corp guide section 5). Do not add wallet logic to `A/livingEconomyReprocessing.js`
   (V: no wallet read in that file; only `priceAnchor` ranking at :459-480).
7. Idle reasons are display evidence only; no scheduler gate reads them (V `S/manufacturerIdleState.js:3-4`). Never gate work on them.
8. Factory batch protection reserves and saves nothing; it only adds to the open-request numbers of one planning pass
   (V `S/factoryBatchProtection.js:7`). Do not persist its output.
9. Changing tier slots, weights or the skill matrix needs a `POLICY_REVISION` bump, or saved worlds keep the old values
   (V `A/manufacturerResearchSkillPolicy.js:49-58`, receipt check :528-566).
10. Check section 10 for flaws touching your file, and prove any fix with a test that FAILS on the old code.

## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 Manufacturing, reprocessing, mining demand
| File | Lines | Job |
|---|---:|---|
| `A/livingEconomyIndustry.js` | 3150 | NPC jobs: candidates, install, `reserveInputs` :1969, completion queue, invention/copy/research, prune. `process()` :2466. |
| `A/livingEconomyReprocessing.js` | 882 | Ore -> minerals: `planRuns` :303, `settleRuns` :626, `process` :828 (prune earmarks, plan, settle). |
| `A/livingEconomyMiningDemand.js` | 750 | Blocked mineral -> cheapest legal ore -> `miningDemands` row; `raiseDemands` :322. |
| `A/livingEconomyMiningDemandWatch.js`, `A/livingLowsecMiningDemand.js` | 145, 57 | Standing-shortage watch; lowsec rare/moon ore shortages. |
| `STAGES/18-oreReprocessing.js`, `19-miningDemand.js`, `21-factionShipCopies.js`, `21-industry.js` | 54, 34, 25, 31 | Pulse stages, order 180, 190, 205, 210 (V `id`/`order` lines). |
| `A/livingEconomyBlueprintAuthority.js` (+ `.json`) | | Who holds which original; `mayCorporationManufacture` (V call at `A/livingEconomyIndustry.js:315`). |
| `A/factionProductionRecipes.js`, `A/factionProductionGoods.json` | | Faction recipes (`materials` = permanent, `advanced` = finite copies). Generated by `tools/build-faction-production-goods.js`. |
| `S/factoryBatchProtection.js` | 59 | Next-batch input bills for one planning pass (`index`, `pending`). |
| `S/industryHistory.js`, `industryHistoryRows.js`, `industryHistoryCheckpoint.js` | 163, 15, 52 | 30-day totals, completion receipts, checkpoint guard. |

### 1.2 Workers (Manufacturers)
| File | Lines | Job |
|---|---:|---|
| `A/manufacturerIndustryIdentityBridge.js` | 902 | Actor <-> `industryPilots` row link; identity `manufacturer:<actorID>` (V :16-19, :79-85); work availability :246-298. |
| `A/manufacturerResearchSkillPolicy.js` | 749 | Tier matrix and slots (:86-151), copy share (:169-176), policy receipt (:528-566). |
| `S/manufacturerIdleState.js` | 144 | 10 idle reasons (:5-9), display only. |
| `S/manufacturerTransport/*` | 26-230 each | Datacore collection trips (`collection.js`), planner, route, cargo projection, restart recovery, Badger -> cargo frigate exchange. |

### 1.3 Copies, replacement fits, deployment stock, bills, datacores
| File | Lines | Job |
|---|---:|---|
| `S/factionShipBlueprintCopies.js` + `A/livingFactionShipBlueprintCopies.js` | 184 + 50 | Daily 1-run hull copy issuer (dormant, flaw IND-X1). |
| `S/exoticMaterials/copyInstallation.js` | 48 | Faction pays for a T1 copying job before it starts (the only NPC-industry ISK move). |
| `S/replacementHandout.js` | 156 | Queue order and shelf coverage of replacement fits. |
| `S/replacementNeedsProjection.js` | 276 | Read-only "what each waiting pilot still needs" report, pauses every 200 rows (V :21). |
| `A/livingDeploymentSupply.js`, `A/livingDeploymentSettlement.js` | 649, 46 | Deployment fit stock: genesis grant, draw, return, lose, rearm; replacement credit into custody. |
| `S/deploymentDroneShortage.js`, `S/pilotFitRecovery.js` | 50, 211 | Fewer drones than the fit; one-time "our error" fit grant. |
| `S/pirateFactoryMaterials.js`, `S/pirateAdvancedBills.js` (+ `.json`) | 242, 18 | Pirate mineral/ore keep allocator; frozen pirate advanced bills. |
| `S/factionHullBills.json` + `tools/build-faction-hull-bills.js` | | Reviewed hull bills, BUILD-TIME input only (flaw IND-X2). |
| `S/exoticMaterials/datacoreSalePile.js`, `datacoreReferencePrices.js` | 107, 34 | Datacore sale pile; 17 reference prices. |

## 2. Data model and persistence

All industry state lives in the economy state, table `npcRuntimeState` (V `A/livingEconomyState.js:26`), split into rows by
`A/livingEconomySplitStorage.js`.

| State key | Row path | Kind | Id |
|---|---|---|---|
| `industryJobs` | `/livingEconomyIndustryJobsV2` | entity row each (V :92) | `LEI-########` (V `A/livingEconomyIndustry.js:1539`) |
| `industryDailyTotals` | `/livingEconomyIndustryDailyTotalsV1` | entity row each (V :94) | `onlineDay:factionID:typeID:activity` (V `S/industryHistory.js:82`) |
| `industryPilots` | `/livingEconomyIndustryPilotsV2` | entity (V :94) | `pilotID` |
| `industryBlueprints` | `/livingEconomyIndustryBlueprintsV2` | entity (V :95-99) | `LEB-#########` (V `A/livingEconomyIndustry.js:1339`) |
| `industryHistory` | `/livingEconomyIndustryHistoryV1` | meta row (V :73, :198) | - |
| `reprocessingRuns`, `miningDemands`, `refineEarmarks`, `miningDemandWatch`, `industryT1AccessGrants` | `/livingEconomy...V2` | auto-diff keyed rows (V :142-150) | `LER-REPRO-######` (V `A/livingEconomyReprocessing.js:553`); `corporationID:oreTypeID` |
| `productionClocks` | meta "clock" keys (V :177) | | `station:type` |
| `factionShipCopies` | inside economy meta (V: 0 hits in `A/livingEconomySplitStorage.js`; state key `A/livingEconomyState.js:211`, :453) | journal | lane id |
| `manufacturerResearchSkillPolicy`, `manufacturerTransportBuildRights` | economy state (V `A/manufacturerResearchSkillPolicy.js:528`, `S/manufacturerTransport/policy.js:54`) | receipts | - |

- Writes: `rowWriteOptions {force:true}`, `deltaFastPath`, `stageManifestOnEveryWrite` (V `A/livingEconomySplitStorage.js:450-459`).
  When a save fails, it is retried at once as a full rewrite without the history rows (`stripHistory`); the history is logged once
  as deferred and tried again on every later save (`INDUSTRY_HISTORY_WRITE_DEFERRED` / `_RESTORED`). Only a failure that survives
  that retry suspends the whole table flush (`INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE`) until a later success
  (V `S/industryHistoryCheckpoint.js:19-50`, wired `A/livingEconomySplitStorage.js:480-496`).
- Daily totals are "ordinary documents" behind a virtual collection so they share the job transaction (V `S/industryHistoryRows.js:3-9`).
- Manufacturer trip state lives on actors (population state), not in the economy table: `manufacturerTrip`, `manufacturerExchangeIntent`,
  ... (V `S/manufacturerTransport/collection.js:48-62`, `shipExchange.js:73`).
- Deployment fit stock lives in the corporation stock ledger (`deployments`, `factionResources`), not in the economy rows
  (V `A/livingDeploymentSupply.js:260-295`; ledger internals not read - I).
- Clocks: completed/failed job detail expires 24 h + 1 ms after completion on WALL time; totals expire after 30 ONLINE days
  (V `S/industryHistory.js:5-6`, :51-57, :97). Online ms comes from `livingCorporationStock /factionUsageClock` (V `A/livingEconomyIndustry.js:60`).

## 3. What runs when

| What | Trigger | Where |
|---|---|---|
| Ore reprocessing (plan + settle) | economy pulse, stage `oreReprocessing` order 180 | V `STAGES/18-oreReprocessing.js:16-17` |
| Mining demand | pulse, stage `miningDemand` order 190, after reprocessing promises | V `STAGES/19-miningDemand.js:9-10`, :23-27 |
| Faction hull copy issuer | pulse, stage `factionShipCopies` order 205 | V `STAGES/21-factionShipCopies.js:6` |
| Manufacturing / science | pulse, stage `industry` order 210 -> `runProduction` -> `process()` | V `STAGES/21-industry.js:17-30` |
| Job completion | deadline queue `completionDeadlineQueue`, retry 30 s | V `A/livingEconomyIndustry.js:84`, :90, :2369-2465 |
| Completed-job prune | every 10 min, bounded by `limit` | V `A/livingEconomyIndustry.js:85`, `S/industryHistory.js:117-136` |
| Research collection trips | LU runtime tick, plan every 60 s, max 4 trips world-wide, 1 per faction | V `S/manufacturerTransport/collection.js:6-7`, :202-209 |
| Badger -> cargo frigate exchange | every 60 s | V `S/manufacturerTransport/upgradeRuntime.js:28` |

Inside `process()` (V `A/livingEconomyIndustry.js:2466-2645`): seed workforce -> idle recorder -> due completions -> retry
`reserving` jobs -> free slots = max active jobs - active -> candidates (own lines, then customer lines if build to order is on,
then market lines if market production is on) -> three passes: MANUFACTURING, INVENTION, COPYING.

## 4. Main flows

### 4.1 NPC job lifecycle
1. Candidate -> `createManufacturingJob` :1719 / `createBlueprintJob` :1631 / `startInvention` :1828; id from `makeIndustryJobID` :1536.
   The counter never drops below `industryHistory.allocatedThrough + 1`, so pruned numbers are never reused (V :192-212).
2. `reserveInputs` :1969 debits each input with its own adjustment id; the job stays `reserving` until all inputs are in
   (`reservedInputTypeIDs`). Copy jobs first pay the copying fee (4.5).
3. Due -> `prepareManufacturingCompletion` :2271 sets `output_pending`; all due manufacturing outputs settle in ONE `settleBatch`
   (V :2423). Success -> `finishManufacturingCompletion` :2300: release blueprint, `industryHistory.completed`, status `completed`.
   Failure: identity collision on a v1 id -> namespace promoted; on a v2 id -> job quarantined as `adjustment_conflict`
   (V :1612-1629, :1594-1610). Other failures stay `output_pending` and retry in 30 s (V :2451-2457).
   A station or product no longer in the catalog closes the job once as `failed`: slot freed, blueprint released, inputs stay
   written off (V `closeJobWithMissingDefinition` `A/livingEconomyIndustry.js:2257-2269`, :2275-2277).
4. Blueprint jobs complete in `completeBlueprintJob` :2153 (missing original -> `failed`, `blueprint-original-missing`); invention in
   `completeInventionJob` :1879.
- Statuses: `reserving`, `running`, `output_pending` (active set, V `S/manufacturerIdleState.js:11`), `completed`, `failed`,
  `adjustment_conflict` (V `S/industryHistory.js:13`, `A/livingEconomyIndustry.js:1594-1610`, :2304).
- Slot rules: copy jobs of a faction <= 1/4 of its build slots, min 1 (V `A/manufacturerResearchSkillPolicy.js:169-176`, check
  `A/livingEconomyIndustry.js:2586-2600`); market lines <= 1/4 of build slots (:1192, :2613-2622); while a customer line waits, the
  last free job slot is kept for it (:2540). Within science, each item gets its first ready copy before seconds and thirds (:2636-2644).
- Blueprint authority: `corporationMayManufacture` refuses only when the type can never come from a blueprint, or the station's
  corporation is covered by the authority and does not hold the original. Faction recipes (`good.factionRecipe`) always pass; gate
  `livingEconomy.blueprintOwnership` (V `A/livingEconomyIndustry.js:309-326`). Refusals are counted, not logged (:295-301).
- Recipe kinds: pirate, Navy and pirate-faction hulls are `materials` recipes with `permanentAccess: true` (V
  `A/factionProductionRecipes.js:64`; all 21 copy-issuer hulls checked in `A/factionProductionGoods.json`); `advanced` (T2) goods
  become finite-copy recipes (`permanentAccess:false, finiteRuns:true`, V `S/exoticMaterials/exoticIndustry.js:65-71`). This includes
  pirate `advanced` goods: they use the funded pirate bill (4.7) but still build only from finite copies (V `A/factionProductionRecipes.js:58-65`).
  Copies are found by `findUsableCopy`: same station, same blueprint type, station corporation, not in use, enough runs (V
  `A/livingEconomyIndustry.js:1469-1482`).

### 4.2 Ore reprocessing (NPC)
- Plan (V `A/livingEconomyReprocessing.js:303-597`): factions in a rotating order (`reprocessingFactionCursor`, :308-311); two passes,
  actual needs first, then reserve top-up (:314); ranks: replacement shortfalls, stock, working, reserve, then "all ore" (:365-366).
- The stage always passes `refineAll: true` (V `STAGES/18-oreReprocessing.js:36`), so after real shortfalls every delivered ore is
  refined (run `reason "refine-all-delivered-ore"`, :567). `isFactoryRefinableOre()` returns true for everything (design decision of
  3 Oct 2026: refine all ore incl. advanced and moon ore; V :174-176). The file header still says "demand-driven ... ore nobody needs
  stays ore" (:14-19) - stale (flaw IND-W1).
- Set-aside runs (fixed in 1.0.2): `releaseOwedRuns` looks once per server start at each `adjustment_conflict` run and, when
  custody proves the ore was taken and a mineral was never credited, puts it back to `pending` so settlement pays it
  (V `A/livingEconomyReprocessing.js:877-926` at an earlier commit; verdicts in `S/refineryIdentity.js:84`). At most 20 looked at and 5
  released per pulse, 20 release log lines per start (V :71-76). Before each credit, settlement reads the run's custody rows: a
  credited mineral is not paid again and an unprovable one is not submitted. `/economy status` (`Held work`) and LU Monitor count
  set-aside runs, runs whose ore was taken over 1 h ago with minerals outstanding, and set-aside factory jobs; factory jobs are
  only shown (V `A/livingEconomyRuntime.js:10087-10109`). Details: [LIVING-ECONOMY-PERSISTENCE.md](LIVING-ECONOMY-PERSISTENCE.md).
- Ore already reserved by pending runs or by `reserving` jobs is protected (V `listProtectedOre` :283-294).
- Sort: ore on the asking factory's own dock first, then cheapest ISK of ore per unit of the short mineral (V :471-480).
- Yield: station base (default 0.5) x (1 + 0.03 x Reprocessing) x (1 + 0.02 x Reprocessing Efficiency) x global multiplier
  (`livingEconomyNpcRefineryEfficiencyPercent`/100), capped at 0.9, then pulled toward 0.9 by the mobilization ramp (V :51-64, :105-124).
  Ore-specific skills are not modelled (V :54-57).
- Settle (V :626-826): debit ore; debit collision -> quarantine run (:722-731); credit each output not yet in `creditedTypeIDs`;
  faction credit collision -> correction id bound to the proven debit, else quarantine (:764-777); market collision -> up to 3 salted
  retries (`COLLISION_SALT_LIMIT`, :67, :811-822). Settled runs are pruned after 1 h (:69, `isPrunable` :838).

### 4.3 Mining demand
- `raiseDemands` (V `A/livingEconomyMiningDemand.js:322`): close stale rows (TTL 2 h, :60), list blocked shortfalls older than
  `blockedForMs`, subtract minerals promised by pending reprocessing runs, pick the cheapest legal ore at the station's yield, write
  `corporationID:oreTypeID`. Max 4 demands per pulse (:64); failed missions back off 15 min doubling to 90 min (:73-75).
- A miner is resolved only when a `mineralReservePolicy` exists (V `STAGES/19-miningDemand.js:21`); missions themselves are the
  mining area ([LU Mining agent guide](LU-MINING-AGENT-GUIDE.md), section 4.4).

### 4.4 Manufacturer workers
- The ambient actor is the person; the `industryPilots` row is an extension (V `A/manufacturerIndustryIdentityBridge.js:3-11`).
- Tiers (V `A/manufacturerResearchSkillPolicy.js:86-151`): build/science slots entry 2/2, competent 7/7, experienced 9/9,
  specialist 10/10; tier weights from `livingUniverseSkillTierWeight*` 0.2/0.4/0.3/0.1 (XEVE :1155-1194). Policy receipt must match
  id, revision, pilot count and next pilot number, else the whole workforce is re-applied (V :528-566).
- Research collection: workers of factions without researchers at the datacore source fly a cargo frigate to fetch datacores
  (V `S/manufacturerTransport/researchPlanner.js:19-40`). Trip states `planned -> outbound -> loading -> returning -> delivering ->
  delivered` (+ `empty_return`, `lost`, `unavailable`) (V `collection.js:115-191`); a research trip has no timeout. An empty
  return is fenced and ordered once, and the flight keeps its visit queued (fixed in 1.0.2; V `collection.js:137`, :173-174 and
  `AT/livingMissionJourney.js:534-535` at an earlier commit). Loss records all cargo lost, no refund (V :101-109).

### 4.5 Replacement fits and deployment stock
- A lost ship raises a replacement demand; `processReplacementDemands` stages the fit from shelf stock oldest-first with deterministic
  adjustment ids, then `creditDemand` moves the finished package into deployment custody with token
  `replacement:<demandID>:<createdAtMs>[:restock:<n>]` and latches `stockCreditedAtMs` only when the ledger owes no fence
  (V `A/livingDeploymentSettlement.js:8-33`).
- Queue fairness: an older waiting pilot at the same station whose fit the shelf fully covers goes first (V `S/replacementHandout.js:71-88`).
  A fulfilled demand whose fit is no longer on the shelf is reopened, and the reopen is saved durably BEFORE new debits
  (V `A/livingEconomyRuntime.js:2785-2803`).
- Genesis grant per pilot: fit x (1 + `livingUniverseCorporationStockReserveDepth`, default 2) (V `A/livingDeploymentSupply.js:385-393` at an earlier commit,
  XEVE :1241); at depth 0 a pilot who already holds its ship is skipped, not refused (1.0.2). A pilot whose home station is no longer an authorized base of the faction is skipped with a warning; the
  others are still granted (V `A/livingDeploymentSupply.js:375-383`). Fit recovery (our rebuild/displacement/missed-genesis error) grants 1 + reserve depth copies, the same as genesis, once per
  actor slot (fixed in 1.0.2; V `S/pilotFitRecovery.js:14`, :192-199 at an earlier commit).
- A factory does not count the spares of the pilots who live at its station as shelf stock (1.0.2). Each freight planning walk
  totals what those pilots keep there (complete spare fits at the reserve depth, plus the miners' reserve) and the factory
  subtracts it before the usual shelf test: build below 70% of the shelf, up to the full shelf. So it completes the residents'
  spares first, then applies the usual shelf rule to what is left (V `A/livingFactionLogistics.js:283-290`, :902,
  `A/livingEconomyIndustry.js:752-756`, `A/livingEconomyRuntime.js:354-355`, :9335 at an earlier commit). The totals are memory only and
  come from the last walk that ran. While all 320 freight jobs are taken no walk runs and the previous totals stay. Only after a
  start or a state swap, until a walk runs, are there none and the factory counts all stock as shelf. Replacement orders do not use this rule.
- Drones may be fewer than the fit: only on `BASE_FIT_UNAVAILABLE`/`FACTION_STOCK_UNAVAILABLE` the drone lines are clamped to what is
  available; any non-drone shortage keeps the original failure (V `S/deploymentDroneShortage.js:31-48`).
- Player-facing text: [industry guide](living-universe/guide/20-industry.md); capsuleer hull-loss recovery is its own area.

### 4.6 Copies and copying fees
- Copy issuer policy (code constant, no setting): every 24 online hours, 2 one-run copies per hull lane, at most 2 unused, ME/TE 0
  (V `S/factionShipBlueprintCopies.js:5-13`). It skips any recipe with `permanentAccess` (V :114), and all 21 listed hulls are
  permanent `materials` recipes, so it issues nothing today (flaw IND-X1). A refused checkpoint restores the pending lock and
  is retried first (V :43-60).
- Copying fee: before a T1 copying job starts, `copyInstallation.reserve` quotes the native copy cost, debits the faction treasury
  account in memory, writes receipt `faction-copy-installation:<jobID>` and checkpoints; a refused checkpoint holds the job
  (V `S/exoticMaterials/copyInstallation.js:7-43`).

### 4.7 Pirate bills and datacores
- Pirate `advanced` goods use the frozen JSON bill only if it is `ready`, `recipe-value` and the output per run matches; else the saved
  `fundedMaterials` (V `S/pirateAdvancedBills.js:7-14`; wired `A/factionProductionRecipes.js:36`, :65).
- `S/factionHullBills.json` has no runtime reader in `server/src`: it is read by `tools/build-faction-production-goods.js:33` and three tests
  (`factionLoreHullProduction`, `pirateAdvancedBills`, `pirateHullBills`), written by `tools/build-faction-hull-bills.js:66`; runtime reads the
  generated goods JSON (V git grep).
- Datacores: accrual rate x `livingEconomyDatacoreSupplyMultiplier` (default 10); units first fill a sale pile up to
  `livingEconomyDatacoreSalePileDays` (default 7) of the lane rate; a datacore lists only its sale pile
  (V `STAGES/21-stationTrading.js:392-394`). Bills count stock minus the unlisted pile, except grounded/replacement bills
  (V `S/exoticMaterials/datacoreSalePile.js:70-79`). A fill lowers the pile once per fill key (V :82-105). Details: technical page.

## 5. Money and item moves

| Move | Key / token | Order |
|---|---|---|
| Industry input debit | `makeIndustryAdjustmentID(..., "input", typeID)` | debit, then `reservedInputTypeIDs` (V `A/livingEconomyIndustry.js:1969+`) |
| Industry output credit | `...("output", productTypeID)` | credit batch first, then history + status `completed` (V :2423-2432) |
| Reprocessing | frozen per run/leg/type | ore debit -> later mineral credits; never one batch (V `A/livingEconomyReprocessing.js:616-624`) |
| Copying fee (ISK) | receipt `faction-copy-installation:<jobID>` | treasury debit in memory + receipt -> checkpoint; job waits until it holds (V `S/exoticMaterials/copyInstallation.js:27-42`) |
| Research cargo | `pool().transfer` authority `manufacturer-research-collection` | fence checkpoint -> transfer -> deliver/lose settles the receipt (V `S/manufacturerTransport/collection.js:159-185`) |
| Copy issue | `faction-ship-copy:<lane>:<serial>` | assets in memory -> `commitFactionSource` fence (V `S/factionShipBlueprintCopies.js:141-166`) |
| Replacement credit | `replacement:<demandID>:<createdAtMs>[:restock:<n>]` | fulfilled -> `deployments.credit` -> latch (V `A/livingDeploymentSettlement.js:14-31`) |
| Genesis / fit recovery | `pilot-genesis:<actorID>` / `fit-recovery:1:<actorID>` | ledger credit, then actor flags (V `A/livingDeploymentSupply.js:358-389`, `S/pilotFitRecovery.js:192-203`) |
| Datacore accrual | `exotic:<factionID>:datacore:<serial>` (V `S/exoticMaterials/exoticAccrual.js:223`, lane = datacore) | credit + source row in one pool transaction (I: reader trace) |

Only the copying fee moves ISK in NPC industry; sales of faction goods are the market area. The corp lane (reprocess tax, blueprint
fund) is in the corp guide section 5.

## 6. Switches (default at an earlier commit)

Read = how the code reads the key. Industry keys are read from the shared config object on every call (V getters
`A/livingEconomyIndustry.js:238-286`); whether a Monitor edit reaches that object without a restart is outside this area (not checked, I).
Mobilization rescales three of them: runs per pulse up to x2.5 (cap 100), install interval down to 30 s, hull lines up to 8 (V :244-277).

| Key | Default | XEVE | Read | Notes |
|---|---|---:|---|---|
| `livingEconomyProductionIntervalSeconds` | 120 (min 30) | 2161 | per call (getter) | mobilization shortens toward 30 |
| `livingEconomyMaxActiveIndustryJobs` | 320 (1-1000) | 2173 | per call (getter) | global, science included |
| `livingEconomyMaxProductionRunsPerPulse` | 24 (1-100) | 2520 | per call (getter) | code fallback 4 if the key is absent (V :248) |
| `livingEconomyMaxParallelHullLines` | 3 (1-8) | 2289 | per call (getter) | code fallback 1 (V :268-279) |
| `livingEconomyIndustryMaximumJobSeconds` / `IndustryTimeScale` | 7200 / 1 | 2186 / 2198 | per call (getter) | |
| `livingEconomyNpcRefineryEfficiencyPercent` | 100 (30-200) | 2429 | per pulse (port getter, I) | multiplier, not 100 % yield |
| `livingEconomyOreReprocessingMaxRunsPerPulse` | 8 (1-64) | 2442 | per pulse (V `STAGES/18-oreReprocessing.js:43`) | |
| `livingEconomyMiningDemandBlockedMinutes` | 10 (0-1440) | 2455 | per pulse (V `STAGES/19-miningDemand.js:28`) | |
| `livingEconomyBlueprintGenesisEnabled` / `OriginalsInUse` / `OwnershipEnforced` | true / true / true | 2224 / 2250 / 2237 | per call (gate, V `A/livingEconomyIndustry.js:311`) | GATES :374-391, gate default also true |
| `livingEconomyBuildToOrderEnabled` | false | 3164 | per pulse (V `STAGES/21-industry.js:22`) | GATES :291-296; see market docs |
| `livingEconomyMarketProductionEnabled` | false | 3212 | per production run (V `A/livingEconomyRuntime.js:8587`) | market lines on spare slots; GATES :313 |
| `livingEconomyDatacoreSupplyMultiplier` / `DatacoreSalePileDays` | 10 / 7 | 3249 / 3262 | per accrual review (getter, I) | |
| `livingUniverseCorporationStockReserveDepth` | 2 (0-50) | 1299 | per grant (V `A/livingDeploymentSupply.js:387`) | spares in the genesis grant, fit recovery, freight and refit checks |
| `livingUniverseSkillTierWeight{Entry,Competent,Experienced,Specialist}` | 0.2/0.4/0.3/0.1 | 1213-1252 | only when the policy re-applies (V `A/manufacturerResearchSkillPolicy.js:201-208`) | |

Hard-coded (no setting): copy issuer policy, 4 trips / 60 s plan, copy and market share 0.25, 30 days / 24 h
history, demand TTL 2 h, back-off 15-90 min, yield cap 0.9, station yield 0.5, blueprint target ME 8 / TE 16 (V sources above).

## 7. Invariants (break one = bug)

- Job numbers are never reused (V `A/livingEconomyIndustry.js:192-212`).
- A completion is counted once per job (`industryHistoryRecorded` / `awaiting`, V `S/industryHistory.js:76-77`, :103).
- Ore is debited before minerals are credited; a run's yield and outputs never change after planning.
- Research cargo exists once: the transfer receipt owns it; native cargo rows are projections (V `S/manufacturerTransport/nativeCargo.js:7-8`).
- At most one research trip per faction, four world-wide.
- A complete replacement fit is counted for one waiting pilot per pulse (V `S/replacementHandout.js:94-115`).
- Datacore sale-pile units never count as bill stock for ordinary bills.

## 8. How to test

- From `server/`: `npm test` runs the fast lane (`node ../tools/fast-lane.js`, V `server/package.json`). Single file: same pattern as
  the corp guide section 8.
- Area tests (all exist at LU 261219.1, V `git ls-files`): `industryHistory`, `industryHistoryRows`, `livingIndustryHistoryPersistence`,
  `livingEconomyIndustryStarts`, `livingFactoryBatchPlan`, `livingFactoryBatchRestartWorld`, `livingEconomyOreReprocessing`,
  `livingRefineForFactory`, `livingEconomyRefineryRecovery`, `livingEconomyRefineryPersistence`, `livingEconomyMiningDemand(Backoff)`,
  `manufacturerIdleState`, `manufacturerIndustryIdentityBridge`, `manufacturerResearchSkillPolicy`, `manufacturerResearchCollection`,
  `manufacturerTransportExchange`, `factionShipBlueprintCopies`, `livingReplacementHandout`, `replacementNeedsProjection`,
  `pilotFitRecovery`, `pirateAdvancedBills`, `pirateHullBills`, `factionDatacoreSales`, `exoticDatacoreSalePile`,
  `livingEconomyBlueprintOwnershipGate` (all `server/tests/<name>.test.js`). More lists: technical page section 6.
- No test file named for `S/deploymentDroneShortage.js`; `server/tests/livingRetirementPersistence.test.js:665` loads it (coverage depth not checked).
- Prove persistence with a test on the real split storage (`*Persistence*`, `*RestartWorld*`), not an injected fake.

## 9. Seams

Since the port this tree is on `stock-261223.2`; the list below was last checked against 261130.2.

With stock EveJS (files that exist in `stock-261130.2` = `f3db40bf9`, the newest stock merged when this list was checked, V `git cat-file`):
- `server/src/services/reprocessing/` - profiles and type materials, read by the advanced bill refiner (V `A/factionProductionRecipes.js:43-48`).
- `server/src/services/industry/industryRuntimeState.js` - native player jobs; `quoteCopyInstallationCost` also prices the faction copying fee
  (I: per technical page section 6).
- `server/src/services/agent/researchRuntime.js` + `services/inventory/researchDatacoreItemCustody.js` - player R&D-agent datacore buy
  (ISK debit, then item grant, each with its own key; a failed grant is not refunded - reader trace, I).
With the rest of LU: economy pulse, freight (inputs, earmarked minerals), mining (demand rows), market (build to order, datacore asks),
corp (player industry, reprocess tax), Monitor (industry projection, history).

## 10. Known flaws (details and failure scenarios in the flaw list; none reproduced by a test yet)

- IND-M1 (fixed in 1.0.2) set-aside refinery runs are shown, and owed minerals are paid at the next start (4.2). Left: a run is
  looked at once per start, so a dock unusable at that moment waits for the next one; a run with BOTH a changed amount and a lost
  correction ID can be paid twice (two damages at once).
- IND-S1 `adjustment_conflict` jobs are never pruned (stay saved for ever) (CONFIRMED in code). Since 1.0.1 a faction token
  clash reaches this state too and frees the slot; the clash itself is not removed.
- IND-M3 (fixed in 1.0.2) fit recovery now follows the reserve-depth setting.
- IND-W1 Reprocessing header says demand-only; code refines all ore (CONFIRMED).
- IND-W2 (fixed in 1.0.2) a returned hull shows as a first issue, not as destroyed
  (V `S/replacementNeedsProjection.js:144-147` at an earlier commit).
- Factory and market (1.0.2 limit): the market review keeps only twice the spares and does not know the factory shelf, so part of
  the spare wing can be listed for sale; a player may see some such modules on the market instead of at another faction base.
- IND-X1 Copy issuer is dormant: every listed hull is a permanent recipe (CONFIRMED).
- IND-X2 Editing `factionHullBills.json` alone changes nothing at runtime (CONFIRMED).
- IND-X3 Code fallbacks differ from defaults (runs per pulse 4 vs 24, parallel hull lines 1 vs 3) (CONFIRMED, by design).
- IND-X4 Ledger reason text in the ship exchange carries an issue number (`S/manufacturerTransport/shipExchange.js:27`).
- IND-X5 `isFactoryRefinableOre()` ignores its arguments (dead branch).

## 11. Other docs for this area (link, do not repeat)

- Player text: [guide/20-industry.md](living-universe/guide/20-industry.md) (current; matches refine-all and slot numbers).
- Technical reference: [technical/20-industry.md](living-universe/technical/20-industry.md) - settings table, exotic/planetary/salvage
  detail, test lists, docs-vs-code table. Its "schema default false" lines for the three blueprint switches are stale (gate default now true).
- [FACTION-ADVANCED-PRODUCTION.md](FACTION-ADVANCED-PRODUCTION.md) - what factions build and why (design, current for pirate hulls = permanent).
- [EXOTIC-MATERIALS.md](EXOTIC-MATERIALS.md) - accrual, invention, finite copies. Read "pirate products" there as pirate `advanced` goods only: those still need finite copies; pirate HULLS are permanent `materials` recipes and need none.
- [T2-INVENTION-AUTONOMY.md](T2-INVENTION-AUTONOMY.md) - historical (shelved Sep 2026); invention and datacore trips exist again in code.
- [MINERAL-RESERVES.md](MINERAL-RESERVES.md), [LIVING-ECONOMY-PERSISTENCE.md](LIVING-ECONOMY-PERSISTENCE.md) - reserves and row layout background.
- [LU Corp agent guide](LU-CORP-AGENT-GUIDE.md) - player-corp industry, reprocess tax and fund cap, blueprint fund.
- Neighbours: [LU Market](LU-MARKET-AGENT-GUIDE.md) (pulse, build to order), [LU Mining](LU-MINING-AGENT-GUIDE.md) (missions that answer mining demand), [LU Freight](LU-FREIGHT-AGENT-GUIDE.md) (input hauling).
