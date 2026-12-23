# Hauling and logistics: technical reference

Plain-words page: [hauling and logistics](../guide/22-hauling-and-logistics.md). Full file list: [file index](90-file-index.md).

- **Baseline:** first written at b20.1; settings defaults re-checked at LU 261219.1 on 19 Dec 2026. Code line numbers below are hints; search by name. Agent guide: `docs/LU-FREIGHT-AGENT-GUIDE.md`.
- **Source:** code reading, 6 Nov 2026; 12 claims sampled against the code, all correct.

## Note on the grounding setting

The old setting `livingUniverseCorporationStockGroundUnsuppliedPilots` is retired (C16-D) and no longer exists in `config/xeve.json`: `shouldGroundUnsuppliedPilots` follows `livingUniverseCorporationStockEnabled` (`livingUniverseRuntime.js:7105`). See the [fitting and skills reference](24-fitting-and-skills.md).

## Changes in 1.0.2

- Freight spare and replacement demand follows `livingUniverseCorporationStockReserveDepth` (was fixed at 2); each planning walk also records residents' spares for the factory.
- A route over the search cap through an Incursion is refused; pirate-faction stock runs stay in low and null; a visible hauler on an ordinary run with a refused route docks and goes home (a journey flight still stands still).
- A research pickup trip that came back empty is no longer lost or ordered again every pass (`manufacturerTransport/collection.js`, `livingMissionJourney.js`).

## Second-pass test evidence

See test results (kept with the team notes), run on 6 Nov 2026 on a build that contains the installed code. They are docs evidence only. A probe confirmed inbound counts ignore a partial loss.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at an earlier commit. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| Grounded fetch | `boardingMs` 60 s; wave 24 pilots per 30 s. | `ambientTraffic/livingShipFetch.js:54` |
| Virtual time | `livingUniverseVirtualTransitSeconds` 18 and `livingUniverseVirtualSystemDwellSeconds` 25, both in `config/xeve.json` (not set in the play profile). The planner uses 18 s per gate when a ship profile is known (plus align and warp time), and the flat 18 + 25 s per jump only as a fallback. | `ambientTraffic/livingEconomyRoutePlanner.js:143-173`; `config/xeve.json` |
| Manufacturer research trips | Heron (500001, 500010), Probe (500002, 500011), Imicus (500004, 500020), Magnate (500003, 500012, 500019); Expanded Cargohold I count 2/3/3/4 (`lows`), plus 3 cargo rigs; max active trips 4, plan interval 60 s. | `server/src/_secondary/manufacturerTransport/policy.js:6-12`; `collection.js:5-7` |
| Station collection | 8 active collection jobs worldwide. | `ambientTraffic/livingStationCollection.js:56` |
| Escort radius | `ESCORT_RESPONSE_RADIUS_METERS` 250,000; intercept radius 100,000. | `ambientTraffic/livingProtectionCombat.js:11-12` |
| Worker escape ladder | Back through the arrival gate, jump on, dock within 10 km (`DOCK_RANGE_METERS`), warp to refuge; avoided system held 10 min; hold recheck 5 s (`HIDE_RECHECK_MS`); jump-back reach 15 km. | `ambientTraffic/livingMissionEscape.js:15-33`; `livingFlightEscape.js:35` |

## Bundle 21 additions and corrections (installed 7 Nov 2026)

Code `e28b3cb4` (bundle 21 stack), installed by the LU Installer on 7 Nov 2026. Source: `reports/second-pass/bundle-21-report.md` (LU Docs bundle 21 Specialist, read from git objects), 12 claims re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, this section wins. Repo defaults at bundle 21: `livingEconomyStationTradingEnabled` false, `livingEconomyFactionSurplusSalesEnabled` false, `phantomBidsEnabled` false; the play profile set none of them. Since bundle 26 station trading and phantom buy orders ship `true` (`config/xeve.json`, `server/src/config/schema/xeve.js`); surplus sales still ship `false`.

| Topic | Fact | file:line |
| --- | --- | --- |
| Collection stall (bundle 21 report #12) | See technical/23 bundle 21 section: route check before escrow, 30 min stall, 2 h unstarted refund, downtime excluded. | `server/src/space/npc/ambientTraffic/livingStationCollection.js:29,33,37` |

## Evidence for the guide page

Evidence for the gameplay statements:

- P1: `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:74`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:189`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:225`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:3368`.
- P2: `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:328`, `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:357`, `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:382`, `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:411`, `server/src/_secondary/factionHaulerMix.js:21`, `server/src/space/npc/ambientTraffic/flightFamilies/families/hauler.js:20`.
- P3: `server/src/_secondary/factionDeliveryQueue.js:3`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:129`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:280`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:339`.
- P4: `config/xeve.json`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:945` (`getRoutePlanningIntervalMs`), `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:8272`, `server/src/space/npc/ambientTraffic/livingEconomyPulseStages/24-factionFreightPlanning.js:4`.
- P5: `server/src/_secondary/singleTaskFreightLoad.js:3`, `server/src/_secondary/singleTaskFreightLoad.js:8`, `server/src/_secondary/freightBayPlan.js:13`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:33`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:921`.
- P6: `server/src/_secondary/freightSourceSelector.js:3`, `server/src/_secondary/freightPickupLoads.js:42`, `server/src/_secondary/freightPickupLoads.js:65`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:3890`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:883`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:972`.
- P7: `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:225`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:305`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:840` (`routeSupportsProfile`), `server/src/_secondary/factionFreightTravel.js:24`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:86`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:899`.
- P8: `server/src/_secondary/haulerTripPlan.js:11`, `server/src/_secondary/shipmentEscort.js:15`, `server/src/space/npc/ambientTraffic/livingProtection.js:194`, `server/src/space/npc/ambientTraffic/livingProtection.js:383`, `server/src/space/npc/ambientTraffic/livingProtection.js:572`, `server/src/space/npc/ambientTraffic/livingProtection.js:586`, `server/src/space/npc/ambientTraffic/livingProtection.js:680`, `server/src/_secondary/haulerWaitWork.js:5`.
- P9: `server/src/space/npc/ambientTraffic/livingFlightEscape.js:317`, `server/src/space/npc/ambientTraffic/livingFlightEscape.js:357`, `server/src/space/npc/ambientTraffic/livingFlightEscape.js:409`, `server/src/space/npc/ambientTraffic/livingFlightEscape.js:447`, `server/src/space/npc/ambientTraffic/livingFlightEscape.js:467`, `server/src/space/npc/ambientTraffic/livingProtectionRuntime.js:140`.
- P10: `server/src/_secondary/capsuleerRecovery/index.js:7`, `server/src/_secondary/capsuleerRecovery/freightCustody.js:32`, `server/src/_secondary/capsuleerRecovery/freightCustody.js:70`, `server/src/_secondary/capsuleerRecovery/freightCustody.js:84`, `server/src/_secondary/capsuleerRecovery/freightCustody.js:113`, `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:4474`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:637`.
- P11: `server/src/space/npc/ambientTraffic/livingShipFetch.js:42`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:49`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:179`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:229`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:307`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:350`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:379`, `server/src/_secondary/shipFetchFreightLoss.js:25`, `server/src/_secondary/shipFetchTravel.js:29`, `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:5961`.
- P12: `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:163`, `server/src/_secondary/haulerMoveup.js:18`, `server/src/_secondary/haulerMoveup.js:140`, `server/src/_secondary/haulerMoveup.js:171`.
- P13: `server/src/space/npc/ambientTraffic/livingStationTransfer.js:63`, `server/src/space/npc/ambientTraffic/livingStationTransfer.js:88`, `server/src/_secondary/planetaryOperators/freight.js:81`, `server/src/_secondary/planetaryOperators/config.js:45`, `server/src/_secondary/planetaryOperators/planetTrip.js:65`, `server/src/_secondary/planetaryOperators/planetTrip.js:120`.
- P14: `server/src/_secondary/manufacturerTransport/researchPlanner.js:18`, `server/src/_secondary/manufacturerTransport/policy.js:6`, `server/src/_secondary/manufacturerTransport/collection.js:4`, `server/src/_secondary/manufacturerTransport/collection.js:10`, `server/src/_secondary/manufacturerTransport/collection.js:133`, `server/src/_secondary/manufacturerTransport/collection.js:179`, `server/src/_secondary/manufacturerTransport/collection.js:200`, `server/src/_secondary/manufacturerTransport/shipExchange.js:19`, `server/src/_secondary/manufacturerTransport/shipExchange.js:60`.
- P15: `config/xeve.json`, `server/src/space/npc/ambientTraffic/livingStationCollection.js:7`, `server/src/space/npc/ambientTraffic/livingStationCollection.js:51`, `server/src/space/npc/ambientTraffic/livingStationCollection.js:136`, `server/src/space/npc/ambientTraffic/livingStationExchange.js:205`, `server/src/space/npc/ambientTraffic/livingStationExchange.js:278`.

## 3. Settings and limits.

Values below are the **effective shipped play configuration**, before operator overrides, plus code constants. The play profile enables LU and the economy above the disabled domain-file values. Precedence is environment, local profile, play profile, domain JSON, then schema defaults (`server/src/config/manager.js:831`). No local profile existed in the checked bulk worktree. Relevant environment variables checked in this documentation process were unset. The installed game's overrides and current mobilization level are unverified (U1); its folders were not read.

| Plain meaning | Setting key or constant | Baseline value and unit | Evidence |
| --- | --- | --- | --- |
| Enable persistent pilots and economy | `livingUniverseEnabled`, `livingEconomyEnabled` | `true`, `true` in play profile | `evejs.config.x-eve.json` |
| Require finite corporation stock | `livingUniverseCorporationStockEnabled` | `true` | `config/xeve.json` |
| Ground unsupplied pilots | (retired, no setting; follows `livingUniverseCorporationStockEnabled`) | n/a | `livingUniverseRuntime.js:7105` |
| Economy planning cadence | `livingEconomyPulseSeconds` | 15 seconds; no overlapping pulse | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:8282` |
| Public opportunity rebuild interval | `livingEconomyRoutePlanningSeconds` | 300 seconds at zero freight ramp; 90 seconds at full ramp | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:945` (`getRoutePlanningIntervalMs`) |
| Global freight jobs | `livingEconomyMaxActiveJobs` | 320 at zero ramp; 640 at full ramp; hard runtime ceiling 1,000 | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:950` (`getMaxActiveJobs`) |
| New freight assignments per pulse | `livingEconomyMaxJobsPerPulse` | 24 at zero ramp; 64 at full ramp; hard runtime ceiling 100 | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:955` (`getMaxJobsPerPulse`) |
| Permit automatic cap increases | `livingEconomyMobilizationEnabled`, `livingEconomyMobilizationMaxLevel` | `true`; maximum level 1 | `config/xeve.json` |
| Freight responds early to pressure | `getFreightRamp`, `scaleUp`, `scaleDown` | Ramp is twice mobilization level, capped by operator maximum and 1; caps interpolate with rounding | `server/src/space/npc/ambientTraffic/livingEconomyMobilization.js:247` |
| Public replacement capacity share | `livingEconomyReplacementFreightSharePercent` | 75%; separate from faction delivery classes | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:964` (`getReplacementFreightShare`) |
| Public empty pickup ceilings | `livingEconomyMaxActiveRepositions`, `livingEconomyMaxRepositionsPerPulse` | 16 active / 2 new at zero ramp; 96 / 12 at full ramp | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:968` (`getMaxActiveRepositions`) |
| Public pickup cooldown | `FREIGHT_REPOSITION_COOLDOWN_MS` | 5 minutes | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:117` |
| Public pickup offer search | `FREIGHT_REPOSITION_MAX_OPPORTUNITIES`, replacement variant | 64 ordinary / 256 replacement opportunities | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:118` |
| Faction offer lanes | `buildOpportunities` defaults | 256 ordinary offers, then 32 stock-production offers; each shares slots between factions with legal offers | `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:258`; `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:348`; `server/src/_secondary/factionDeliveryQueue.js:26` |
| Factory-input crew share | `FACTORY_INPUT_CREW_SHARE` | 50% of eligible free crews within remaining assignment slots, rounded up; urgent higher classes retain precedence | `server/src/_secondary/factoryInputFreightShare.js:4`; `server/src/_secondary/factoryInputFreightShare.js:24` |
| Source alternatives per destination item | `MAX_SOURCES` | 4 sources; domestic, jumps, quantity, station ID order | `server/src/_secondary/freightSourceSelector.js:3` |
| Hold fill | `HAUL_FILL_FRACTION`, bay-plan default | 0.9 of each eligible hold; whole units | `server/src/_secondary/singleTaskFreightLoad.js:3`; `server/src/_secondary/freightBayPlan.js:5` |
| Faction shipment scope | `wingHulls`, `items` | 1 hauling hull and 1 item type per new faction job | `server/src/_secondary/singleTaskFreightLoad.js:45`; `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:485`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:3526` |
| Cargo value ceilings by authored band | `LOGISTICS_PROFILES.*.maximumCargoValueISK` | Small 25M; standard 100M; bulk 250M; secure 500M; trunk 2.5B ISK per hull. Convoy variant: 1B ISK | `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:766` |
| Over-cap priority exception | `isPriorityHull`, `byValue` | 1 unit, still limited by physical volume, stock and need | `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:36`; `server/src/_secondary/singleTaskFreightLoad.js:14` |
| Actual cargo capacity | `createFactionFreightProfile`, fitted hold service | Derived m³ from current lead hull, fit, skills and eligible bays. Nominal profile capacities are not effective fitted capacities | `server/src/_secondary/singleTaskFreightLoad.js:29`; `server/src/_secondary/freightBayPlan.js:8` |
| Hauling pack and new-crew mix | `shipsPerFlight`, `bands` | Standard pack 3 pilots; approximate faction-local proportions 55/27/12/5/1%; integer cohort sizes affect rounding | `server/src/space/npc/ambientTraffic/flightFamilies/families/hauler.js:14`; `server/src/_secondary/factionHaulerMix.js:5` |
| Spare supply targets | `item.quantity * reserveDepth` (1.0.2); move-up target | reserve-depth setting (default 2) complete spare fits per ordinary assigned pilot; 1 selected larger package per waiting move-up pilot | `livingFactionLogistics.js:192`, :214 (at an earlier commit) |
| Route distance/security access | `routeSupportsProfile` | No jump-count or security-band limit for the five real hauling classes; physical/base/escort checks still apply | `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:840` (`routeSupportsProfile`); `server/src/_secondary/factionFreightTravel.js:24` |
| Ranking geometry | `livingUniverseRouteGateGeometryEnabled`, `livingUniverseTypicalInSystemWarpAU` | `true`; fallback 20 AU per jump | `config/xeve.json`; `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:61` (`isGateGeometryEnabled`; a run-time flip affects new route specs only, cache at `:284`) |
| Minimum priced warp leg | `MINIMUM_LEG_AU` | 0.05 AU; final gate-to-destination station approach excluded | `server/src/_secondary/routeGeometry/routeGeometry.js:21`; `server/src/_secondary/routeGeometry/routeGeometry.js:91` |
| Turnaround and fallback travel | `livingUniverseDockedDwellSeconds`, `livingUniverseVirtualTransitSeconds`, `livingUniverseVirtualSystemDwellSeconds` | 180 seconds docked; 18 seconds gate session; 25 seconds fallback system crossing | `config/xeve.json` |
| Empty-system accelerators | `livingUniverseOffGridTravelTimeMultiplier`, `livingUniverseOffGridActivityTimeMultiplier` | Both 1× in play profile | `evejs.config.x-eve.json` |
| Mandatory shipment cover | Shipment `limit`, `requiredPower`; `POLICY.retryMs` | 1 same-faction eligible wing; no wait expiry; retry 15 seconds | `server/src/space/npc/ambientTraffic/livingProtection.js:18`; `server/src/space/npc/ambientTraffic/livingProtection.js:383`; `server/src/space/npc/ambientTraffic/livingProtection.js:586`; `server/src/space/npc/ambientTraffic/livingProtection.js:680` |
| Optional valuable high-sec cargo cover | `POLICY.escortValueFloorISK` | 1B ISK floor, subject to home-trip and existing assignment checks; not the mandatory outside-home rule | `server/src/space/npc/ambientTraffic/livingProtection.js:25`; `server/src/space/npc/ambientTraffic/livingProtection.js:194` |
| Recent fire and own weapons timer | `SHOT_GRACE_MS`, `WEAPONS_TIMER_MS` | 60 seconds each | `server/src/space/npc/ambientTraffic/livingFlightEscape.js:33` |
| Escape proximity | `DOCK_RANGE_METERS`, `GATE_REACH_METERS`, `JUMP_BACK_REACH_METERS` | 10,000 m docking check; 2,500 m outgoing gate; 15,000 m arrival-gate jump-back reach | `server/src/space/npc/ambientTraffic/livingFlightEscape.js:37`; `server/src/space/npc/ambientTraffic/livingFlightEscape.js:47` |
| High-sec lock preparation | `PREPARE_RADIUS_METERS` | 30,000 m pressure threshold; point or shot can also force escape | `server/src/space/npc/ambientTraffic/livingFlightEscape.js:48`; `server/src/space/npc/ambientTraffic/livingFlightEscape.js:527` |
| Gate avoidance after escape | `AVOID_GATE_MS` | 10 minutes, memory-only | `server/src/space/npc/ambientTraffic/livingWorkerEscape.js:14`; `server/src/space/npc/ambientTraffic/livingWorkerEscape.js:59` |
| Refuge checks | `HIDE_RECHECK_MS`, `SHELTER_FALLBACK_MS`, `WARNING_HOLD_MS` | 5 seconds hiding; 60 seconds sheltered fallback wake; 60 seconds warning-only hold | `server/src/space/npc/ambientTraffic/livingFlightEscape.js:41`; `server/src/space/npc/ambientTraffic/livingFlightEscape.js:467` |
| Returned-origin custody hold | `HOUR_MS` | 1 hour after physical origin arrival; separate from safe-return settlement | `server/src/_secondary/capsuleerRecovery/index.js:7`; `server/src/_secondary/capsuleerRecovery/freightCustody.js:63`; `server/src/_secondary/capsuleerRecovery/freightRecovery.js:65` |
| Grounded-pilot freight wait | `HAULER_WAIT_MS` | 45 minutes; matching confirmed cargo loss can bypass it | `server/src/space/npc/ambientTraffic/livingShipFetch.js:42`; `server/src/space/npc/ambientTraffic/livingShipFetch.js:355` |
| Fetch planning | `perWave`, `waveMs` | 24 new pilots per 30-second wave | `server/src/space/npc/ambientTraffic/livingShipFetch.js:54`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:5975` |
| Active native fetch advancement | Travel deadline queue | At most 64 due movers or 8 ms per pass; remaining fetch rescheduled after 1,000 ms | `server/src/_secondary/shipFetchTravel.js:91` |
| Research collection | `MAX_ACTIVE_TRIPS`, `PLAN_INTERVAL_MS`, `busyFactions` | 4 world trips; 1 per faction; plan interval 60 seconds | `server/src/_secondary/manufacturerTransport/collection.js:6`; `server/src/_secondary/manufacturerTransport/collection.js:200` |
| Manufacturer transport fit | `HULLS`, `MODULE`, `RIG` | Heron 2, Probe 3, Imicus 3, Magnate 4 cargo-expander lows; 3 cargo rigs each | `server/src/_secondary/manufacturerTransport/policy.js:6` |
| Manufacturer upgrade retries | `nextAtMs` | 60 seconds between cohort passes | `server/src/_secondary/manufacturerTransport/upgradeRuntime.js:25` |
| Planet pickup work | PI `maxActivePickups`, `maxPickupOffersPerPass`, scan bound | 24 active; 2 new offers per pass; at most 64 new holdings visited, plus bounded existing-pickup continuations | `server/src/_secondary/planetaryOperators/config.js:35`; `server/src/_secondary/planetaryOperators/freight.js:140` |
| Local planet trip | PI `hubPlanetTripMs` | 360,000 ms / 6 minutes; time waits for required escort readiness | `server/src/_secondary/planetaryOperators/config.js:45`; `server/src/_secondary/planetaryOperators/planetTrip.js:120` |
| Station trading | `livingEconomyStationTradingEnabled` | `true` since bundle 26 (needs `livingEconomyEnabled`: `false` in `config/xeve.json`, `true` in the shipped play profile `evejs.config.x-eve.json`); optional remote-purchase collectors do not imply it is enabled | `config/xeve.json` |
| Remote purchase collectors | Collection cap; route system count | 8 concurrent collection jobs; at most 13 systems / 12 gate jumps; high-sec NPC stations; war restrictions | `server/src/space/npc/ambientTraffic/livingStationCollection.js:7`; `server/src/space/npc/ambientTraffic/livingStationCollection.js:56` |
| Stalled-route recovery | `FREIGHT_RECOVERY_MAX_JOBS_PER_PULSE`, `staleThresholdMs` | 32 jobs per pulse; no-progress threshold max(30 minutes, 2× estimated trip + 10 minutes), with transition at least 60 seconds overdue; route mismatch can trigger earlier | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:122`; `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:4958` |
| Ordinary returned-cargo settlement work | `returning(limit)` | At most 64 indexed jobs per pass; rotating cursor | `server/src/_secondary/capsuleerRecovery/freightRecovery.js:101` |
| Freight diagnostics | `EVEJS_LOGISTICS_TRACE`, `EVEJS_LOGISTICS_TRACE_INTERVAL_MS` | Enabled unless `0`, `false` or `off`; default 600,000 ms between faction online-time summaries | `server/src/_secondary/logisticsTrace.js:3`; `server/src/_secondary/logisticsTrace.js:75` |
| Bounded route data | Route-cache and geometry constants | 50,000 route rows; geometry LRU 1,024 systems / 8,192 position units | `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:21`; `server/src/_secondary/routeGeometry/routeGeometry.js:21` |

## 4. Files.

The companion JSON supplies an individual purpose for every assigned non-test file. These are the working groups:

| Job | Assigned files | Data and ownership |
| --- | --- | --- |
| Faction demand and dispatch | `livingFactionLogistics.js`; `_secondary/factionDeliveryQueue.js`, `freightDispatchOrder.js`, `factoryInputFreightShare.js` | Derive station/item targets, protected source quantities and priority classes. Create economy job rows. Stock remains owned by the faction-resource ledger. |
| Source choice and empty collection | `_secondary/freightSourceSelector.js`, `freightSourceReach.js`, `freightPickupLoads.js`, `factionFreightTravel.js`, `haulerWaitWork.js` | Pass-local source reach, home status and forecast claims. Saved pickup/trip fields belong to flights; forecasts are not stock reservations. |
| Route cost | `livingEconomyRoutePlanner.js`, `livingEconomyRouteGeometry.js`, `_secondary/routeGeometry/routeGeometry.js` | Read station/gate geography, catalog goods, configured timing, fitted movement and danger reports. Keep disposable route and geometry caches. |
| Hull selection and bay placement | `flightFamilies/families/hauler.js`, `_secondary/factionHaulerMix.js`, `shuttleHaulerPopulation.js`, `singleTaskFreightLoad.js`, `freightBayPlan.js`, `livingFreightCarriers.js` | Faction crew bands, preserved population slots, current lead-hull profile, frozen native bay flags and cargo ownership. A “carrier” here is a cargo-carrying hauling pilot. |
| Larger-hauler exchange | `_secondary/haulerMoveup.js` | Saves `actor.haulerMoveupIntent`; consumes deployment reservation/issue and return receipts. Does not grant a larger package. |
| Shipment escorting | `_secondary/haulerTripPlan.js`, `shipmentEscort.js`, `shipmentEscortTravel.js`; `flightFamilies/families/escort.js` | Save the full trip on `flight.shipmentEscort`, including source, pickup hint and empty return. Escort journey reservation and `securityAssignment` are separate from freight settlement. |
| Cargo loss and return | `_secondary/capsuleerRecovery/freightCustody.js`, `freightRecovery.js`, `factionFreightCarrierRecovery.js` | Freeze `carrierCargoByActorID`; settle `transferPortions` against original custody. Hold origin returns. Recover only legacy non-hauler assignments with appropriate custody evidence. |
| Pilot fetch | `livingShipFetch.js`, `_secondary/shipFetchTravel.js`, `shipFetchFreightLoss.js` | Save `fetch`, `fetchedShip`, missing-fit clock and matching loss signal on actors. A job freezes waiting-pilot identities. Actual travel uses saved mission journeys and native hull snapshots. |
| Planet pickups | `_secondary/planetaryOperators/freight.js` | Read planet holdings, factory requests and hub needs. Write pickup cursor/metrics and produce ordinary offers or timed-trip requests. The planet ledger owns source debit. |
| Station movement and bought goods | `livingStationTransfer.js`, `livingStationCollection.js` | Saved route/phase state, collection jobs, linked `stationTrades`, outbound/return specifications and arrival receipts. Remote market calls belong to the exchange collaborator. |
| Manufacturer transport | All nine assigned `_secondary/manufacturerTransport/` files | Define cargo-frigate fits and build-right receipts; plan invention-material collection; save exchange intents and `manufacturerTrip`. Native research cargo is a projection of transfer custody, not another stock balance. |
| Economy integration | The six assigned `livingEconomyPulseStages/` files | Recovery, collection, stale routes and settlement run before new faction/public freight planning. Pass data includes `stockMap` and `factionFreightAssignments`. |
| Diagnostics | `_secondary/logisticsTrace.js` | Memory-only faction windows, pickup samples and jump histograms. Logs choices, stock protection, issued larger hulls and capsule-fetch outcomes. No stock changes or persisted trace history. |
| Verification tools | The four assigned `server/scripts/verifyLivingEconomy*.js` scripts | Check mocked repositioning, replacement sharing, stale offers and route recovery. They import runtime/configuration and are executable checks, not documentation generators. Not run. |

Saved tables and JSON dependencies, checked in source rather than a world:

- **`npcRuntimeState`**: actor and flight collections at `/livingUniverseActorsV2` and `/livingUniverseFlightsV2`, with their big, stable fields (such as routes) in the cold rows `/livingUniverseActorsColdV1` and `/livingUniverseFlightsColdV1` since b29; economy jobs at `/livingEconomyJobsV2`, station trades at `/livingEconomyStationTradesV2`, and replacement demands at `/livingEconomyReplacementDemandsV2`. Manifests, metrics and clocks occupy the existing split rows. Evidence: `server/src/space/npc/ambientTraffic/livingUniverseState.js:30`, `server/src/space/npc/ambientTraffic/livingUniverseState.js:60`, `server/src/space/npc/ambientTraffic/livingEconomyState.js:24`, `server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js:54`.
- **`livingCorporationStock`**: deployments, `factionBalancesByID`, `factionCustodyByID`, faction receipts, base losses, mining drop-offs and planetary lanes. Transfer tokens own source debits and settlement; actors, jobs and native holds reference them. Evidence: `server/src/space/npc/ambientTraffic/livingCorporationStock.js:39`, `server/src/space/npc/ambientTraffic/livingCorporationStock.js:198`, `server/src/space/npc/ambientTraffic/livingFactionResources.js:122`, `server/src/gameStore/sqliteStore.js:105`.
- **`livingEconomyEventJournal`**: durable economic source-event history. Evidence: `server/src/space/npc/ambientTraffic/livingEconomyState.js:25`.
- **Native cargo**: `_secondary/manufacturerTransport/nativeCargo.js:5` writes tagged transient native cargo through the injected store. Journey snapshots retain its projection. This is not an additional delivery credit.
- **Configuration JSON**: `config/xeve.json`, `evejs.config.x-eve.json` and optional `evejs.config.x-eve.local.json`. Assigned runtime files do not introduce a separate authoritative hauling JSON file. Catalog goods, doctrines, fitted capacities and station/gate data come from their owning services.
- **Return distinction**: `freightCustody.js:70` releases the original-origin hold; `freightCustody.js:84` settles an independently authorized safe return. Do not combine their timing rules.

## 5. Known gaps and bugs.

| Finding | Player impact and confidence | Evidence |
| --- | --- | --- |
| Freight cold-restart proof is **NO SAMPLE** | Restart correctness is not qualified by the affected new-base tests. This is a test-resource failure, not proof that gameplay loses or duplicates freight. No tests rerun here. | #352: fixed 1,024 MiB warm children abort before cold phase in `livingDomesticFreightRestartWorld.test.js` and `livingFreightSourcesRestartWorld.test.js`. |
| Escort/drone native behavior has known baseline reds | Could be visible during fights or warp; actual player impact remains unclassified. Do not advertise the static escort design as fresh gameplay acceptance. | #351 includes `livingEscortDronesOwnClientWorld.test.js`; #349 and #350 cover related native recall/player-warp failures. |
| **Source-inferred:** inbound demand uses the original full job quantity after a partial loss or during origin return | Affected destination supply could wait until the job closes even though some cargo will not arrive. Not reproduced; retained as U8 rather than a confirmed bug. | `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:20`, `server/src/space/npc/ambientTraffic/livingFactionLogistics.js:225`; surviving cargo can leave the job active at `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:4506`; returned jobs become held at `server/src/_secondary/capsuleerRecovery/freightRecovery.js:72`. |
| A mandatory escort wait can last indefinitely | Visible as a docked or held hauler. Intentional limit: no eligible free same-faction wing means no departure. Only the narrow unstarted home-work release applies. | `server/src/space/npc/ambientTraffic/livingProtection.js:586`, `server/src/space/npc/ambientTraffic/livingProtection.js:680`, `server/src/_secondary/haulerWaitWork.js:5`. |
| A fetch needs a complete fit at one legal station | Visible grounded pilot even if hulls and modules exist at separate stations. Freight must consolidate the fit, or production must fill the gap. Wider hauler route permission does not widen fetch travel. | `server/src/space/npc/ambientTraffic/livingShipFetch.js:229`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:307`, `server/src/space/npc/ambientTraffic/livingShipFetch.js:350`. |
| The local planet round trip is not visible flight | Goods can arrive after the timer while the assigned hauler remains docked. This is an explicit modeling choice, not evidence of a drawn planet approach. | `server/src/_secondary/planetaryOperators/planetTrip.js:17`, `server/src/_secondary/planetaryOperators/planetTrip.js:104`, `server/src/_secondary/planetaryOperators/planetTrip.js:120`. |
| Route prices remain estimates | The priced geometry excludes the final destination-station approach. Missing geometry uses the configured average. Ranking can differ from complete door-to-door time; physical travel still has its own movement owner. | `server/src/_secondary/routeGeometry/routeGeometry.js:91`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:65`, `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:141`. |
| Some legacy non-hauler assignments cannot be repaired automatically | Old jobs with missing original custody can remain marked unrecoverable. The recovery avoids inventing a source refund. This concerns qualifying old saves, not a promised fresh-world failure. | `server/src/_secondary/factionFreightCarrierRecovery.js:14`, `server/src/_secondary/factionFreightCarrierRecovery.js:29`, `server/src/_secondary/factionFreightCarrierRecovery.js:39`. |

## 6. For agents.

Main entry points and connections:

| Entry point | Connection |
| --- | --- |
| `livingEconomyRuntime.js:tick` → pulse registry | Owns economic cadence and injects stock, route, population and persistence services. Actual wiring: `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:8076`. |
| `livingFactionLogistics.js:buildTargets`, `buildOpportunities`, `createFactionLogistics().plan` | Fits/industry/mining produce needs and holdings. Access authorizes endpoints. Source selection and urgency dispatch choose work. The faction-resource ledger reserves stock. |
| `livingEconomyRoutePlanner.js:buildRouteSpec`, `chooseForFlight`, `chooseRepositionForFlight` | Territory and gates establish travel; danger maps propose detours; fitted profiles price and size candidates. Empty-pickup forecasts grant no custody. |
| `livingFreightCarriers.js:cargoActorIDs`; `freightCustody.js:freezeCargo` | Bind loaded units, native bay placement, original issue token and generation to a real carrier before subsequent loss/settlement. |
| `livingProtectionRuntime.js:createProtectionRuntime`; `livingProtection.js:hold`, `reserve`, `cover` | Security reserves own escort travel/engagement. `haulerTripPlan.js:describe` owns the home-boundary test; `shipmentEscort.js:sync` retains the empty return. |
| `livingFlightEscape.js:createFlightEscape().physical` | Worker movement under attack. Calls the combat/help system and uses real warp, gate and docking adapters. Native combat/tackle still controls whether a move succeeds. |
| `livingEconomyRuntime.js:notifyFlightLoss`, `processPendingDeliveries` | Native loss owner supplies confirmed casualties. Per-carrier manifests decide lost versus deliverable quantities. Faction settlement runs through `livingFactionLogistics.js:reconcile`. |
| `freightRecovery.js:createFreightRecovery`; `freightCustody.js:createFreightCustody` | Crew recovery can cancel, return, hold and release surviving cargo. Source operation and portion identity control replay. |
| `livingShipFetch.js:createShipFetch().wave`; `shipFetchTravel.js:createShipFetchTravel` | Deployment supply reserves/issues the complete fit. Population actors save the trip. Mission travel owns capsules, gates, tackle, boarding and hull state. Replacement demand closes separately. |
| `haulerMoveup.js:createHaulerMoveup().recover` | Runtime dock/arrival recovery checks the selected larger package and transacts old return/new issue. |
| `manufacturerTransport/collection.js:createResearchCollection`; `researchPlanner.js:createResearchPlanner` | Industry research bills request a source-complete attempt. Manufacturer journeys move it. Native cargo projection and journey recovery preserve the original transfer receipt. |
| `livingStationTransfer.js:createStationTransfer`; `livingStationCollection.js:createStationCollection` | Same-system flight is a route kind. Collection is a separate purchase-linked job and return, admitted by high-sec/war rules. |

All unqualified names above are under `server/src/space/npc/ambientTraffic/` or the assigned `server/src/_secondary/` paths in the purposes JSON.

Tests present to guard this area; **existence and intent only, not a claim of passing this review**:

| Guard | Assigned tests |
| --- | --- |
| Finite custody and replay | `capsuleerFreightCustody`, `freightDispatchStaged`, `freightSettlementStaged`, `freightSettlementStagedCrash`, `livingEconomyCustodyDelivery`, `shipFetchFreightLoss` |
| Source reach, full loads and bays | `factionFreightTravel`, `freightBayPlacement*`, `livingFreightSources*`, `livingFreightPickupLoads*`, `livingFullFreight*`, `livingRealHaulersOnly` |
| Faction urgency and source protection | `livingFactionDeliveryQueue`, `livingFreightDispatch`, `livingFactionLogistics*`, `livingFactoryFreight`, `livingFactoryReserveFreight`, `salvageFreightOnDemand` |
| Population and larger ships | `factionHaulerMix*`, `shuttleHaulerPopulation`, `livingShuttleHaulersWorld`, `haulerBlueprintRestartWorld`, `haulerMoveup*` |
| Escorted full trips | `haulerTripPlan`, `livingShipmentProtection*`, `livingShipmentEscortTravel`, `livingHaulerRangeWorld`, `livingHaulerTripWorld`; drone/friendly-fire checks include `livingEscortDronesOwnClientWorld`, `livingMinerOwnEscortWorld`, `wingLogisticsPlan` |
| Fetch, local transfer and purchases | `livingGroundedPilotFreight*`, `livingShipFetch*`, `livingStationTransfer`, `livingStationCollection` |
| Research collection and geometry | `manufacturerTransportExchange`, `manufacturerTransportFits`, `manufacturerTransportPersistence`, `livingEconomyRouteGeometry`, `routeGeometryCache`, compile-only `types/routeGeometry.js` |
| Restart qualification limit | `livingDomesticFreightRestartWorld` and `livingFreightSourcesRestartWorld` remain NO SAMPLE under #352 despite their test names. Other reconstruction tests do not replace that missing proof. |

Names abbreviate `server/tests/<name>.test.js`; `*` means the assigned unit/world/restart variants, not additional executions.

Binding/background documents:

- `docs/LIVING-UNIVERSE.md`, `docs/LIVING-ECONOMY-PERSISTENCE.md`, and `packaging/docs/{ARCHITECTURE,CONFIGURATION,MODULES,PIRATE-MINING}.md` explain the surrounding system. The outdated escort claims are listed below.
- Salvage is hauled only for factory requests (owner spec, 3 Nov 2026); present at the baseline.
- The small-hauler value cap stays, with the one-item priority exception (owner ruling, 3 Nov 2026); present at the baseline.

## 8. Docs that disagree with code.

| Document | Claim | What the baseline does | Code evidence |
| --- | --- | --- | --- |
| `docs/LIVING-UNIVERSE.md:316`; `packaging/docs/CONFIGURATION.md:121`; `packaging/docs/MODULES.md:55` | Ordinary freight has two permanent escorts per hauling ship | Hauling packs contain hauling pilots. Shipment guards are reserved separately. New faction work sizes one carrying hull, with escort requirements determined over the complete trip. | `server/src/space/npc/ambientTraffic/flightFamilies/families/hauler.js:14`; `server/src/space/npc/governance/regionalTrafficDoctrineCatalog.js:1004`; `server/src/_secondary/singleTaskFreightLoad.js:45`; `server/src/_secondary/haulerTripPlan.js:26` |
| `packaging/docs/CONFIGURATION.md:193` and `:194` | Fixed 320 active jobs and 24 starts per pulse | These are configured base values. Mobilization can increase the active ceiling and per-pulse allowance. | `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js:950` (`getMaxActiveJobs`); `server/src/space/npc/ambientTraffic/livingEconomyMobilization.js:257` |
| `livingShipFetch.js:31` source overview | Fetch departures are nearest first | Actual ordering is replacement-demand creation age, then nearest jumps, then actor ID. | `server/src/space/npc/ambientTraffic/livingShipFetch.js:382` |
| `livingEconomyRoutePlanner.js:278` and `:296` comments | Pirate distance exception; ordinary public freight retains hull-class distance restrictions | Current `routeSupportsProfile` accepts every real hauling class without inspecting route distance or security. Endpoint/base/physical route and escort checks still apply. | `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:840` (`routeSupportsProfile`) |
| Predecessor `LU Logistics.md`, Task 2 and old queue sections | #338 and older hauling changes still await a future install/bundle | The baseline already contains the expanded priority-item exception and move-up/full-trip mechanisms. Historical acceptance notes do not date this baseline. | `server/src/space/npc/ambientTraffic/livingEconomyRoutePlanner.js:36`; `server/src/_secondary/haulerMoveup.js:171`; `server/src/_secondary/haulerTripPlan.js:26` |

