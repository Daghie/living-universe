# LU Factions - agent guide

Status: written 19 Dec 2026, first checked against LU 261219.1, updated against the shipped LU 1.0.1 code: claims in files changed since were re-read,
unchanged files keep their lines, moved lines were re-mapped from the diff. Sections changed for 1.0.2 say so and cite a 1.0.2 build.
Audience: coding agents and developers who change how the
Living Universe (LU) splits its NPC population over factions and corporations, where faction corporations are based, which
hull and skill tier a pilot gets, what each faction owns at the start, and how faction money and custody rows are kept.
Read this before touching any file listed in section 1.

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`AT/` = `server/src/space/npc/ambientTraffic/`, `GOV/` = `server/src/space/npc/governance/`,
`SEC/` = `server/src/_secondary/`, `FM/` = `server/src/_secondary/factionMarkets/`, `XEVE` = `server/src/config/schema/xeve.js`.

Boundaries: the alliance war demonstration and lore doctrine catalogs belong to the events guide; how a hauler carries faction
freight belongs to the freight guide; player-run corporations are in [the corp guide](LU-CORP-AGENT-GUIDE.md). This guide
only covers the faction side of those seams.

## 0. Rules before you edit

1. The population plan is made once, at genesis (or in a comparison plan at a resize start), never on the space tick. Plan
   fields such as `factionAllocationRevision`, `loreFleetRevision`, `scoutRevision` and `soloPilotPercent` are written at
   genesis only, so a later setting change cannot re-plan a saved world (V `AT/livingTerritorialPopulation.js:88-109`;
   the solo share is then moved gradually by solo split, section 6).
   A new plan rule must be gated by a new saved revision, or it silently changes nothing on played worlds.
2. A saved population whose `populationRevision` or territory `version` differs from the code refuses to start:
   "Saved NPC population requires an operator-authorized migration or rebuild; automatic reset refused"
   (V `AT/livingTerritorialPopulation.js:1453-1458`). Bumping either value strands every played world until a migration exists.
3. `validatePolicy()` runs when `AT/livingFactionPlacementPolicy.js` is first required (V :1228). A placement table that names
   a foreign corporation or leaves a role without a positive same-faction weight throws and LU does not load (V :1091-1128).
   The pirate employer IDs are hard-coded (V :71-77); a reference-data change that moves one of them breaks start-up.
4. Fresh installs are lore-fleet worlds: genesis passes `loreFleetRevision: 1` only when the world guard reason is
   `fresh-install` (V `AT/livingUniverseRuntime.js:15702`). The non-lore hull ladder (`GOV/skillTierHullLadder.js`) only
   serves older saved worlds. Change the lore path (`GOV/loreFleetLadder.js`) for anything a new player sees.
5. A pilot keeps its skill tier for life: already-tiered members are counted first and never re-dealt
   (V `GOV/pilotTierDistribution.js:195-203`). Changing the tier weights affects new pilots only (I: same rule plus rule 1).
6. Faction money lives on the ECONOMY state (`procurement.factions[factionID]`), not in the population state
   (V `AT/livingFactionAccounts.js:19-20, 44`). Every cash change must be noted in the ledger BEFORE the mutation it describes,
   in whole cents, or `balance().balanced` goes false (V `FM/treasury.js:7-18, 73-81`).
7. Every faction stock write (starting grants, custody, usage, rollups) goes through `transaction(run)` in
   `AT/livingFactionResources.js` (V :73, rollback error `FACTION_RESOURCE_ROLLBACK_FAILED` :109). Marker row and credit
   must commit in the same transaction; the deep-core blueprint is the one deliberate exception (section 5).
8. A one-time grant marker is permanent proof. Never delete a `/factionStarting*ByID` row to "re-run" a grant on a played world
   (I: the marker is the only replay guard, `SEC/factionStartingAmmo.js:43`, `SEC/factionStartingSalvage.js` initialize).
9. A throw inside a starting-grant `initialize` rolls back the whole deployment-supply transaction, hull issues included
   (V `AT/livingDeploymentSupply.js:276-288`). New grant code must not throw on data it can skip. Since 1.0.1 the ammo and
   salvage grants skip a pilot, charge type or station they cannot use, with a named warning, and retry at a later start when a
   faction has nothing usable (V `SEC/factionStartingAmmo.js:49-65`, :85-99; `SEC/factionStartingSalvage.js:41-46`, :70-92;
   `canTransportAt` `AT/livingFactionResources.js:910`).
10. Check section 10 before you change an area, and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at an earlier commit)

### 1.1 Allocation, coverage, territories
| File | Lines | Job |
|---|---|---|
| `AT/livingFactionPlacementPolicy.js` | 1281 | Faction-first allocation: 9 active factions, recorded block tables per population size, role -> corporation policy (`rolePolicy` :1037), coverage packs (`COVERAGE_PACKS` :780), `validatePolicy` at require time. |
| `AT/livingUniverseCoverage.js` | 214 | Covered corporations, coverage flights (the floor), `coverageApplies` :185, `auditCoverage` :189. |
| `AT/livingTerritorialPopulation.js` | 1464 | The population planner (generator, `createTerritorialPopulation` :31), coverage audit (`auditTerritorialCoverage` :963), flight-time territory check (`runFlight` :1319), start-up guard `prepareStartupPopulation` :1453. |
| `AT/livingTerritoryPlan.js` | 46 | Composes the two territory planners over disjoint corporation lists (`planTerritories` :30). |
| `AT/livingCorporateTerritories.js` | 263 | Regional planner (all pirates; everyone when no empire revision): base choice, outposts, pirate patrol routes. |
| `AT/livingEmpireOutposts.js` | 310 | Empire specialty-corporation planner: base budget, radius, `MAX_BASES_PER_SYSTEM = 2` (V :23, :58-61). |
| `AT/livingTerritories.js` | 157 | Read-only accessors over the saved territory audit (`forState`, `forAudit`, `forRepository` :133). |
| `AT/livingTerritoryGoHome.js` | 45 | Where a flight goes after repeated territory refusals. |
| `AT/livingTerritoryRefusalLog.js` | 85 | One-minute summary log of refusals and send-homes (log only). |

### 1.2 Doctrines, tiers, ladders
| File | Lines | Job |
|---|---|---|
| `GOV/npcDoctrineGovernance.js` | 1290 | Fit legality (`validateDoctrine` :436), equipment band policy (`resolveBandPolicy` :313), governed-row normalisation (strict by default). LU-modified stock file (section 9). |
| `GOV/doctrineAuthoring.js` | 1304 | Author a doctrine by item NAME (`defineDoctrine` :951), strict options, unknown spec fields are a load error. |
| `GOV/doctrineFallbacks.js` | 345 | Primary -> fallback doctrine links and their rules (`checkFallbackPair` :104, `resolveFallbackDoctrineID` :221). |
| `GOV/pilotTierDistribution.js` | 261 | Deals `skillTier` per role and faction (`assignSkillTiers` :161, `readSkillTierWeights` :72). |
| `GOV/skillTierHullLadder.js` | 236 | Non-lore ladder: tier -> hull for `police` and `highsec_pirate` only (`LADDER_ROLES` :85). |
| `GOV/loreFleetLadder.js` | 126 | Lore ladder: faction x role x subprofile x tier matrix over 5 catalogs. |
| `GOV/packageDoctrineCatalog.js`, `GOV/packageDoctrineOverrides.js` | 843, 593 | Imported doctrine packages (`GOV/authority/current-doctrine-authority-v2.json`) and our checked corrections to them. |
| `AT/livingUniversePopulationPasses.js` | 628 | Where tiers and ladder hulls are applied (`applyPopulationSkillTiers` :91, `applyTierHullLadder` :203). |

### 1.3 Faction stock, money, logistics policy
| File | Lines | Job |
|---|---|---|
| `AT/livingFactionAccounts.js` | 64 | One shared account per faction on the economy procurement state. |
| `FM/treasury.js` | 167 | Cent-exact ledger on that account; 5% emergency budget. |
| `SEC/factionStartingAmmo.js`, `SEC/factionStartingDeepCore.js`, `SEC/factionStartingSalvage.js` | 127, 128, 105 | One-time per-faction starting grants. |
| `SEC/factionCustodyRollup.js` | 84 | Rules that fold finished custody rows into per faction/station/type totals. |
| `SEC/factionResourceUsage.js` | 77 | 168-online-hour usage buckets and `rates`. |
| `SEC/factionRequirements.js` | 78 | Which goods a faction's factory shelf requires (from pilot usage). |
| `SEC/loreFleetStockTargets.js` + `.json` | 13, 2228 | Static whole-wing shelf floors (demand only, never a grant). |
| `AT/livingFactionLogistics.js` | 1133 | Faction freight demand and ranking (policy half, :1-548). Dispatch/settle half belongs to the freight guide. |
| `AT/livingFactionResources.js` | 1082 | The faction stock transaction, grant markers, compaction, usage clock. |

## 2. Data model and persistence

### 2.1 Population state (table `npcRuntimeState`, LU row split)
- Territory audit `state.corporateTerritories` = `{ version: 1, rules, rejectedRoutes, corporations }`
  (V `AT/livingCorporateTerritories.js:260`). Since storage layout `ROW_SPLIT_REVISION = 2` it is its own row group
  `territories` at `/livingUniverseTerritoriesV2` (V `AT/livingUniverseStorage.js:30, 54, 436`); read path
  `CORPORATE_TERRITORIES_PATH` with a fallback to the old meta row (V `AT/livingUniverseState.js:158-167`).
- `populationCoverage`, `miningKitMigration`, `familyAllocation`, `populationMigration` form row group `population` at
  `/livingUniversePopulationV2` (V `AT/livingUniverseStorage.js:438-440`). Both groups are `defaultDirty: true`.
- Genesis-only fields on the state: `populationRevision`, `populationSize`, `factionAllocationRevision`
  (3 when the faction planner ran, else 0), `shuttleHaulersVersion`, `loreFleetRevision`,
  `scoutRevision`, `soloPilotPercent` (V `AT/livingTerritorialPopulation.js:88-109`).
- `coveragePolicyApplied` is NOT genesis-only: false at plan start (V :92), set true by the allocation step (V :657) and copied
  from the comparison plan at reconcile (V `AT/livingUniverseRuntime.js:3515`).
- Storage schema `STORAGE_SCHEMA_VERSION = 6`, legacy 2-5 loadable (V `AT/livingUniverseStorage.js:23-24`).

### 2.2 Faction accounts (economy state, table `npcRuntimeState`)
- `procurement.factions[factionID]` holds the account; `procurement.corporations[corporationID]` rows point to it with
  `fundingFactionID` (V `AT/livingFactionAccounts.js:8-11, 50-51`). Fields: `cashISK`, `escrowISK`, `spentISK`, `unitsBought`,
  `startingCapitalISK`, `warSubsidyISK` (V :5). `fundingEvents` keeps the last 100 (V :58).
- `account.ledger` (bookkeeping, never money): baseline, sources, sinks, proceeds, payments, `openingGrant` receipt,
  `treasury` (version 2: `emergencyCents`, `profitMarkCents`, `rebalancedAtMs`) (V `FM/treasury.js:86-96, 133-134`).
  The receipt sits on the same object as the cash it adds, so both persist in one write (V :83-85).

### 2.3 Faction stock ledger (table `livingCorporationStock`)
- Row groups (V `server/src/gameStore/sqliteStore.js:115`): among others `factionCustodyByID` (one row per operation token =
  the replay guard, V `SEC/factionCustodyRollup.js:3-4`), `factionUsageByID`, `factionCustodyRollupByID`.
- Other paths written by the faction code (not in the row-group list, so they ride the flat root row, I from that list):
  `/factionStartingAmmoByID/<faction>`, `/factionStartingSalvageByID/<faction>`, `/factionStartingDeepCoreByID/<faction>`,
  `/factionStartingDeepCoreBpoByID/<faction>`, `/factionCustodyRollupMeta` (V `SEC/factionCustodyRollup.js:17`),
  `/factionUsageClock` (V `SEC/factionResourceUsage.js:55-59`), `/factionUsageBootstrap` (V `AT/livingFactionResources.js:776`).
- Rollup row key `<faction>:<station>:<type>` with `credited`, `consumed`, `operations`, `firstAtMs`, `lastAtMs`
  (V `SEC/factionCustodyRollup.js:55-69`). Usage row: hourly `buckets{used,refined}`, `legacyUsed`, `legacyRefined`,
  `measurementRevision 2` (V `SEC/factionResourceUsage.js:29-47`).

## 3. What runs when

| When | What | Where |
|---|---|---|
| Genesis / comparison plan | Plan steps in yield order: policy, routes, territories-plan, coverage-flights, allocation, tiers, ladder, skills-roaming, territories, allocation-check, logistics-scouts, coverage-audit | V `AT/livingTerritorialPopulation.js:61-756` |
| Every start (reconcile) | Coverage audit result feeds the reconcile reasons ("coverage floor not met") | V `AT/livingUniverseRuntime.js:15579` |
| Every start | Employer roster migration may keep the old territory audit until retirements settle (`retainTerritories`) | V `AT/livingUniverseRuntime.js:3525` |
| Every boot, deployment-supply sync | Starting ammo, deep core, salvage `initialize`; each skips a faction whose marker exists | V `AT/livingDeploymentSupply.js:460-492` |
| Economy boot | `grantOpeningToExistingAccounts`, then treasury migration | V `AT/livingEconomyRuntime.js:1235-1236` |
| Every flight step | Territory check `runFlight`; refusal re-checked every 60 s | V `AT/livingTerritorialPopulation.js:1319, 1378-1380` |
| Every pulse | Usage clock advances at most 60 s; nothing on the first call after a restart | V `SEC/factionResourceUsage.js:53-60` |
| Every 5 min | Custody compaction: up to 500 rows older than 24 h | V `AT/livingEconomyRuntime.js:9235-9241` |
| Once a minute | Territory refusal summary line (no-op when nothing happened) | V `AT/livingTerritoryRefusalLog.js:12` |
| Daily (`REBALANCE_INTERVAL_MS`) | Treasury emergency budget rebalance | V `FM/policy.js:21`, `FM/treasury.js:129` |

## 4. Main flows

### 4.1 Allocation and coverage
- Nine active factions in fixed order: Caldari, Minmatar, Amarr, Gallente (empires) then Guristas, Angel, Blood Raiders,
  Sansha, Serpentis (V `AT/livingFactionPlacementPolicy.js:53-66`). Policy revision `ALLOCATION_POLICY_REVISION = 3` (V :14).
- The faction planner runs when the plan is not legacy and the target is at least 1,000 (V `AT/livingTerritorialPopulation.js:72`).
  Smaller synthetic targets keep the old family planner. Minimum policy population is 400 (V placement :93).
- Recorded sizes 1k-5k and 10k/15k/20k have literal block tables (V placement :83-116). Five blocks: travel, hauling_market,
  manufacturer, mining_support_salvage, combat (V :16). Manufacturer is 90 at every size. At 10,000 (the default):
  travel 400, hauling/market 1,578, manufacturer 90, mining/support/salvage 2,484, combat 5,448 (V :111-112).
- Combat formations: escort 3, police 3, highsec_pirate 4, combat 3 (V :20-25). An empire fields no `highsec_pirate`;
  its four-ship formation is a police patrol (V :837-846).
- Corporation choice: empires use their specialty employer; pirates use `PIRATE_EMPLOYERS` (V :1037-1089).
  `chooseCorporation` ignores its seed and the weights and returns the first positive-weight entry (V :1129-1136): the weights
  are a permission list, not a random draw (flaw FA-19).
- Miner share flights go to empire factions only; pirate mining is the coverage-floor wings (V :1138-1149).
- Coverage floor: 8 whole-flight packs per faction x 9 factions = 72 rows (V `listCoverageRows` :1151-1181). Pack sizes
  3+3+4+3+3+3+3+4 = 26 per faction, so `coverageFloorShips()` = 234 (I: arithmetic on the pack sizes, `AT/livingUniverseCoverage.js:180-182`
  sums `flight.size`). Pirate mining rows carry `pirateMiningWings: 4` (V placement :1172-1173), so pirates emit more mining
  ships than that sum counts (I: not traced into the emitter).
- The audit: a row in `missing` for each flight without legal base, route or actor custody, and (when `coveragePolicyApplied`)
  each faction/role cell below target (V `AT/livingTerritorialPopulation.js:963-1105`). Every cell reports `operational: false`,
  status "pending", reason `ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244` (V :1068-1073) by design: placement is not proof of work.

### 4.2 Territories
- New populations get `empireTerritoryRevision` and `lowsecDeploymentRevision: 1` in their policy (V `AT/livingEmpirePopulation.js:16`).
  With that revision, specialty (empire) corporations go to `livingEmpireOutposts`; everything else, including every pirate,
  goes to the regional planner (V `AT/livingTerritoryPlan.js:30-44`).
- Empire planner: base budget `livingUniverseEmpireBaseBudget` (default 12, 1-64) set only on a new plan
  (V `AT/livingTerritorialPopulation.js:63`), radius default 4 (1-8), at most 2 bases per system (V `AT/livingEmpireOutposts.js:23, 58-61`).
- Regional planner: `DEFAULT_POLICY = { radius: 4, outpostDistance: 6, maxOutposts: 2 }` (V `AT/livingCorporateTerritories.js:9-10`),
  validated radius 1-8, outpostDistance 1-12, maxOutposts 0-2 (V :45-49). Pirate reach stops at the first high-sec gate (V :68-76).
  Candidate score = 40 with a mining route + 10 x min(hauling routes, 4) + 5 when owned (V :145); sort :158-160.
- Pirate home regions come from `AT/lowsecCorridorPolicy.json` `corridors[].homeRegionIDs` (V).
- Flight-time check (`runFlight`): special permission paths first (security response, required ice, manufacturer trip,
  shipment escort, low-sec expedition, escorted pick-up); the empire test applies only when the home corporation is an empire
  specialty corporation (V :1319-1398). A refusal sets `EMPIRE_TERRITORY_ROUTE_REFUSED` and waits 60 s (V :1378-1380).
  After `TERRITORY_REFUSAL_LIMIT = 3` refusals the flight is sent home (V :1295-1297): a journey is only ordered home (it
  does not move, FA-8 in section 10), a virtual ordinary flight docks at its base. Since 1.0.2 a materialized ordinary flight warps to its base station (or the best station in its
  system) and docks, and holds only when that cannot start (V `AT/livingTerritoryGoHome.js:25-31`,
  `AT/livingFlightEscape.js:163-197` at an earlier commit).

### 4.3 Skill tiers and hulls
- `assignSkillTiers` groups members by `role/factionID`, computes largest-remainder targets from the four weights, keeps
  existing tiers and gives the deficit to untiered members in a seeded stable order (V `GOV/pilotTierDistribution.js:161-239`).
  Flight families deal fleets off the same weights (V `AT/flightFamilies/index.js:259`).
- Lore world (`loreFleetRevision === 1`): `applyTierHullLadder` hands the whole state to the lore ladder
  (V `AT/livingUniversePopulationPasses.js:204`).
- Non-lore world: only `police` (heritage from race) and `highsec_pirate` (heritage from pirate faction) climb
  (V `GOV/skillTierHullLadder.js:85-96`); `Pirate Fallback` packages are never a first hull (V :100). The ladder skips a pilot
  flying a fallback (`primaryDoctrineID`), a pilot whose hull is issued (`stockDrawn === true`) and pirate scouts
  (V `AT/livingUniversePopulationPasses.js:208-211`).
- Fallback rules: not itself, no fallback of its own, same role and subprofile, band and hull meta not richer
  (V `GOV/doctrineFallbacks.js:104-175`).
- Equipment band (civilian, standard, veteran, elite, named) is a fit-legality ceiling; the tier picks the hull
  (V `GOV/npcDoctrineGovernance.js:313-343`). Strict fit validation is the default (V :1070-1081). Authoring detail:
  [SHIP-DOCTRINES.md](SHIP-DOCTRINES.md).

### 4.4 Faction demand (policy half)
- Per pilot: full fit x reserve depth (default 2) as replacement demand, plus one more fit when the pilot has no issued hull
  ("grounded"); miners' reserve and short drones follow the same depth (fixed in 1.0.2; V `AT/livingFactionLogistics.js:73-75`,
  :199-228 at an earlier commit). A faction factory subtracts these resident spares from its own shelf count (see the industry guide).
- Priority = shortfall/quantity x (1 + lossRate) x (1e-6 when stock-only) x class weight: grounded-with-capacity 1e6,
  grounded 1e3, factory need 100, HQ shelf 50, else 1 (V :22-33, :390-396).
- Shelf requirements: a faction factory requires nothing until its usage is `available`; then every manufactured good its
  pilots use and their inputs (V `SEC/factionRequirements.js:60-73`).
- Whole-wing floors (`SEC/loreFleetStockTargets.json`, built for population 5,000, 4,746 pilots, 1,244 wings, 2 spare fits,
  2 reloads, V json header) raise a station's target to `max(base, floor)` only where the station has faction resource
  access and the faction uses the type (V `SEC/loreFleetStockTargets.js:7-12`, `AT/livingEconomyCatalog.js:959`). Demand only.

## 5. Money and item moves

| Move | Amount / rule | Key or marker | Order |
|---|---|---|---|
| Faction opening grant | `livingEconomyFactionOpeningGrantISK` (default 10,000,000,000) once per account | receipt `faction-opening:<factionID>`, guard `ledger.openingGrant` | ledger note, then cash, same object (V `FM/treasury.js:86-96`) |
| Legacy starting capital | only when no corporations existed and the grant is 0; tops a smaller merged balance up to it, a larger one is kept (fixed in 1.0.2) | none | V `AT/livingFactionAccounts.js:31-38` at an earlier commit |
| Treasury spend | check only: `spendable = cash - emergencyCents` else `FACTION_CASH_UNAVAILABLE`; the caller debits | receipt `{version: 2, amountCents}` | V `FM/treasury.js:140-154` |
| Emergency budget | 5% of cash once, then only realised profit refills it | `ledger.treasury` | V `FM/treasury.js:121-137`, `FM/policy.js:25` |
| Starting ammo | per used charge type: max(1,000,000, weight x reserve depth) minus stock already there | token `faction-starting-ammo:v1:...`; marker | marker + credit in one transaction (V `SEC/factionStartingAmmo.js:4, 101-107, 115-120`; token and credit in `AT/livingFactionResources.js:593`) |
| Starting salvage | 5,000 of each of 60 salvage types (41 + 19) per faction, split over its manufacturer workplaces | marker | V `SEC/factionStartingSalvage.js:8, 11-21` |
| Starting deep core | 5 Modulated Deep Core Strip Miner II per faction (contract /2; old /1 worlds topped up) | marker | fresh world: marker only, genesis stock is exact (V `SEC/factionStartingDeepCore.js:9-13, 16-17`) |
| Deep-core blueprint | one Deep Core Mining Laser I original (12109) per faction | receipt then marker (two steps) | crash between steps replays without minting (V `SEC/factionStartingDeepCore.js:83-85`) |
| Custody rollup | folds credited/consumed rows older than 24 h whose source record is gone; deletes them | rollup row | totals and delete commit together (V `SEC/factionCustodyRollup.js:45-71`) |

Ledger identity: `cash + escrow = baseline + sources - sinks + proceeds - payments` (V `FM/treasury.js:10, 73-81`).
Sources: opening, allowance, startingGrant, warSubsidy, pirateOreSale, transfer; sinks: broker, tax, loss, freight (V :25-27).
Unknown kinds throw. Who spends faction cash (market, missions, industry, station trading) is in the market guide.

## 6. Switches (default at an earlier commit)

| Key | Default | Applies | Source |
|---|---|---|---|
| `livingUniversePopulationSize` | 10000; allowed 1000-5000 step 1000, 10000, 15000, 20000 | restart (Monitor marks it restart); resize at start | V `XEVE:1126-1139`, `server/src/_secondary/luMonitor/featureSettings.js:44-48` |
| `livingUniverseEmpireBaseBudget` | 12 (1-64), env `EVEJS_LIVING_UNIVERSE_EMPIRE_BASE_BUDGET` | new population only | V `XEVE:1141-1150` |
| `livingUniverseSkillTierWeightEntry` / `Competent` / `Experienced` / `Specialist` | 0.2 / 0.4 / 0.3 / 0.1 | read at each plan build; new pilots only | V `XEVE:1155-1194`, `GOV/pilotTierDistribution.js:72-79` |
| `livingUniverseSoloPilotPercent` | 50 (0-50) | a new world is cut to it and saves it in `state.soloPilotPercent`; a saved world moves toward the live value a few idle wings at a time while solo split (`livingUniverseSoloSplitEnabled`, default true) is on, which is why the Monitor marks it live | V `XEVE:3946-3971`, `AT/livingTerritorialPopulation.js:105-107`, `AT/livingModules/soloSplit.js:3`, `server/src/_secondary/luMonitor/featureSettings.js:49-51` |
| `livingUniverseCorporationStockReserveDepth` | 2 (0-50) | reserve depth: first issue, fit recovery, freight spare demand (so what a faction keeps back from sale), mining refit review, starting ammo grant | V `XEVE:1241-1242`, `AT/livingFactionLogistics.js:73-75` at an earlier commit |
| `livingEconomyFactionTreasuryEnabled` (gate `livingEconomy.factionTreasury`, requires `livingEconomy.stationTrading`) | false (also false in `config/xeve.json`) | live, gate read per call | V `server/src/config/subsystemGates.js:213-219`, `AT/livingEconomyRuntime.js:9398` |
| `livingEconomyFactionOpeningGrantISK` | 10,000,000,000 (0-100e9) | once per account; later changes grant nothing | V `XEVE:3246-3256`, `FM/treasury.js:85` |
| `livingEconomyDeepCoreMercoxitEnabled` (gate `livingEconomy.deepCoreMercoxit`) | true | gate read at each grant call; no deep-core grant when off | V `XEVE:2575-2576`, `server/src/config/subsystemGates.js:369-373`, `AT/livingUniverseRuntime.js:6879-6881` |

Not settings (code constants): allocation tables, coverage packs, territory `DEFAULT_POLICY`, `TERRITORY_REFUSAL_LIMIT`,
ladder roles, band policy, starting-grant quantities, compaction interval/age/size, wing floors (V files above).

## 7. Invariants

1. A tiered pilot is never re-tiered (V `GOV/pilotTierDistribution.js:195-203`).
2. A fallback doctrine is never issued as a primary and never has its own fallback (V `GOV/skillTierHullLadder.js:96-100`, `GOV/doctrineFallbacks.js:104-175`).
3. The ladder never moves a pilot with an issued hull or flying a fallback (V `AT/livingUniversePopulationPasses.js:208-211`).
4. Starting grants happen once per faction; marker and credit commit together, except the blueprint (section 5).
5. The custody rollup never folds a row that carries proof beyond its token (`RETAINED_FIELDS`, V `SEC/factionCustodyRollup.js:20-21`)
   or whose source record still exists; unknown token shapes are never folded (V :29-53).
6. The usage clock never adds more than 60 s per call and never adds a restart gap (V `SEC/factionResourceUsage.js:50-60`).
7. The opening grant is paid at most once per treasury (V `FM/treasury.js:88`).
8. The territory audit is read-only through `AT/livingTerritories.js` (V :22-25).
9. A saved population with a different population or territory revision is never auto-reset (V `AT/livingTerritorialPopulation.js:1453-1458`).

## 8. How to test

Use the fast lane with targeted files (see the test-infra rules of this repo); no world DB reads. Files that cover this area
(V exist under `server/tests/`): `livingUniverseCoverage`, `livingCorporateTerritories`, `livingCorporateTerritoriesWorld`,
`livingTerritoryGoHomeWiring`, `empireTerritory`, `livingEmployerRosterMigration`, `populationSizeLadder` (holds the large
tables to the formulas), `livingFactionAccounts`, `factionTreasury`, `pilotTierDistribution`, `skillTierHullLadder`,
`loreFleetLadder`, `doctrineFallbacks`, `npcDoctrineFitIntegrity`, `packageDoctrineOverrides`, `factionStartingAmmo`,
`factionStartingDeepCore`, `factionStartingSalvage`, `factionCustodyRollup`, `factionResourceUsage`,
`factionShelfRequirements`, `loreFleetStockTargets`, `livingFactionLogistics` (all `.test.js`).
No test is named for `livingTerritoryPlan.js` or `livingTerritoryRefusalLog.js` (V file list; I: covered only indirectly by the world tests).
`skillTierHullLadder.test.js` skips cases when reference data is not linked (V `server/tests/skillTierHullLadder.test.js:17, 29`); a skipped run is not a pass.

## 9. Seams

- `GOV/npcDoctrineGovernance.js`, `trafficDoctrineCatalog.js`, `regionalTrafficDoctrineCatalog.js`, `industrialCrewDoctrineCatalog.js`
  have stock copies under `packaging/patches/files/server/src/space/npc/governance/` (V `git ls-files`); treat them as
  stock-lineage files and use the stock-seam rules when editing (I: not diffed against the stock tree).
- `AT/livingFactionPlacementPolicy.js` and `AT/livingUniverseCoverage.js` import `server/src/services/corporation/empireEmployers.js`
  (V placement :12, coverage :14).
- Everything else in section 1 is LU-only (I: names, no stock copy listed).

## 10. Known flaws (ids from the internal flaw list; short)

- **FA-3 (fixed in 1.0.2):** freight and refit review follow `livingUniverseCorporationStockReserveDepth`.
- **FA-5 (fixed in 1.0.2):** legacy starting capital no longer overwrites a larger merged balance.
- **FA-7 (stuck, unsure):** hard-coded pirate employer IDs make LU fail to load if reference data moves one.
- **FA-8 (fixed in 1.0.2 for ordinary flights):** such a visible ship with a refused route now warps to a station, docks and goes
  home (pilots guide, section 4.4). Open: a ship on a journey with a refused route still stands still.
  **FA-9 (stuck, by design):** a revision bump refuses start-up.
- **FA-10 (data drift, confirmed):** wing stock floors are a static file built for 5,000 pilots; the default world is 10,000.
  Since 1.0.2 factories also build the spares of their resident pilots (industry guide 4.5), so supply follows the real pilot
  count; the file itself is unchanged.
- **FA-11, FA-12, FA-15 (display):** coverage cells always "pending"; short-window usage rates extrapolated (FA-14, a blueprint
  WARN after a landed grant, was re-checked for 1.0.2 and is not a flaw); stale comments (storage row, coverage header, population minimum, ladder counts).
- **FA-16 .. FA-18 (perf):** compaction rescans the unfoldable prefix; audit deep clones; plan-time route lookups.
- **FA-19 .. FA-24 (maintainability):** seed-free `chooseCorporation`, duplicate tier-weight reader, two ladder implementations,
  static caches, treasury reads that mutate, ladder tests that skip without reference data.

## 11. Other docs for this area (link, do not repeat)

| Doc | Use | State |
|---|---|---|
| [guide/10-factions-and-territory.md](living-universe/guide/10-factions-and-territory.md) | Player text (factions, bases, standings) | current; reach/outpost numbers describe the regional planner only |
| [technical/10-factions-and-pilots.md](living-universe/technical/10-factions-and-pilots.md) | Tech reference, settings table, starting grants | mostly current; some stale rows (default target) |
| [SHIP-DOCTRINES.md](SHIP-DOCTRINES.md) | How to author NPC doctrines (bands, tiers, strict validation) | current for authoring |
| [ISSUE-188-189-FACTION-POPULATION.md](ISSUE-188-189-FACTION-POPULATION.md) | Block and role tables 1k-5k, allocation migration | tables current; revision number stale |
| [EMPIRE-EMPLOYERS.md](EMPIRE-EMPLOYERS.md), [EMPIRE-TERRITORY.md](EMPIRE-TERRITORY.md), [EMPIRE-COOPERATION.md](EMPIRE-COOPERATION.md) | Phase design records: employers, empire bases, defence/escort dispatch | history; population section describes the legacy planner |
| [EMPIRE-ECONOMY.md](EMPIRE-ECONOMY.md) | Shared empire supplies, outposts, deliveries | not re-checked here |
| [LU-CORP-AGENT-GUIDE.md](LU-CORP-AGENT-GUIDE.md) | Player-run corporations | separate system |
