"use strict";

// Every subsystem gate in the mod, in one file, with one answer to "is this on"
// and one shape for "off".
//
// WHAT THIS REPLACED, because the numbers are the argument. 107 inline reads of
// `config.<something>Enabled` across 20 files, 13 local `isEnabled()` bodies,
// and five different values for "off":
//
//   return null                                     livingConflictRuntime.js
//   return { changed: false }                       livingConflictRuntime.js
//   return { success: true, skipped: true }         livingEconomyRuntime.js
//   return { success: true, data: { enabled: false } }
//                                                   industrialHirelingRuntime.js
//   bare `return;`                                  familyEstateProjectsRuntime.js
//
// The last two are the ones that hurt. Both report `success: true`, so a caller
// that checks `success` cannot tell "it worked" from "it was switched off" -- and
// in the hireling reconciles `enabled` appears ONLY on the off path, so the
// success path has no field to compare against either. That is not duplication,
// it is a wrong answer with a confident shape.
//
// THREE RULES. All three are checkable, and server/tests/livingSubsystemGates.test.js
// checks them:
//
//   1. ONE READER. `isEnabled(id, config)`. Nothing outside this file reads a
//      declared key off `config` directly; the guard test scans server/src for
//      `config.<declaredKey>` and fails on a new one. The allow-list in that test
//      is four files and each entry says why.
//
//   2. ONE "OFF" SHAPE, AND IT IS NOT SUCCESS. Any function returning a
//      `{ success, errorMsg, data }` envelope returns `disabledResult(id, config)`
//      when its subsystem is off:
//
//        { success: false, disabled: true, errorMsg: "<CODE>_DISABLED",
//          data: { enabled: false, subsystem, gates } }
//
//      `disabled: true` is the field callers branch on, so distinguishing "off"
//      from a real failure costs no string comparison against errorMsg. This
//      applies to the state queries too -- `listForCharacter` and `getStatus`
//      included -- because a boundary between "reports work" and "reports state"
//      is one more thing for the next author to get wrong, and the whole point of
//      this file is to leave them nothing to choose.
//
//      A function whose contract is NOT an envelope keeps its return. A boolean
//      predicate's `false`, a tick's `{ changed: false }` and an accessor's `[]`
//      are not claims of success and were never part of the defect; only the gate
//      READ moves. livingConflictRuntime.tick's `{ changed: false }` in particular
//      is a declared pass-slot contract that livingModules/livingConflict.js
//      documents and depends on -- see its comment on the default argument.
//
//   3. THE DEFAULT IS THE SCHEMA'S. `defaultValue` below is the one in
//      server/src/config/schema/xeve.js, which is the authority, and the guard
//      test asserts that key by key. An absent or non-boolean value resolves to
//      it rather than to whichever of `=== true` / `!== false` the author reached
//      for. That mattered: four keys the schema defaults to `true` were read as
//      `!== true`, so an absent key resolved to OFF against a schema saying ON --
//      livingConflictEnabled, livingEconomyProcurementEnabled,
//      industrialHirelingsMiningEnabled and industrialHirelingsRemoteSitesEnabled.
//      Same class as the clamp defaults in ./../space/npc/ambientTraffic/livingModuleClamps.js,
//      one type up.
//
// `requires` NAMES A GATE THE CODE ALREADY CHECKED ALONGSIDE THIS ONE. It is not
// an ontology of which feature belongs to which subsystem, and the difference is
// not academic -- it cost a lane.
//
// The first draft of this file declared the obvious parents: procurement under
// the economy, corporation stock under the universe, bookmarks under the
// hirelings. Every one of those is true as a statement about the game, and every
// one was unobservable in production, because a procurement review only ever runs
// inside the economy pulse. The argument for declaring them was that it therefore
// changed nothing.
//
// It changed 33 tests. `server/tests/helpers/testEnv.js` turns every gate OFF by
// default -- "a test that wants one on says so" -- so the tree is full of files
// that enable one sub-feature and nothing else, which is the right way to test a
// sub-feature and is exactly the state a declared parent forbids. Those files were
// not wrong; the extra conjunct was. A gate read by a DIRECT caller -- the fast
// lane, a verify script, the panel -- is observable, and the chain must answer
// what the line it replaced answered.
//
// So `requires` appears below only where the inline read had the parent in the
// same condition: the hireling chain spelled out `livingUniverseEnabled &&
// industrialHirelingsEnabled` at all sixteen of its sites, and
// isRoamingConflictEnabled() spelled out both conflict keys. Everything else is
// declared flat, and the relationship lives in the comment beside it instead.
// Read a chain with `gatesOf(id)`.
//
// It ships as core, like livingModuleClamps.js and for the same reason: the
// consumers span separately installable modules -- livingEconomyRuntime.js is
// livingEconomy, industrialHirelingContracts.js is industrialHirelings, and
// familyEstateProjectsRuntime.js is neither -- so classifying it into any one of
// them is a MODULE_NOT_FOUND on an install that has only another.
// server/src/config/ is already a core prefix in
// packaging/internal/modules/classify.go, so it needed no rule of its own.

const path = require("path");

// Deferred, and it has to be: this file sits inside server/src/config/, so a
// top-level require of ./index would be a cycle through the schema this file's
// defaults are checked against. Every caller on the tick path passes its own
// config anyway -- livingConflictRuntime resolves one from its adapters -- and
// the ones that do not are running long after boot.
let defaultConfig = null;
function getDefaultConfig() {
  if (defaultConfig === null) {
    defaultConfig = require(path.join(__dirname, "./index"));
  }
  return defaultConfig;
}

// One entry per gate. `key` is the config key, `defaultValue` is the schema's,
// `requires` is the parent gate id, `disabledCode` is the errorMsg an envelope
// carries when this gate is the one that is off.
//
// The disabledCode strings are the ones already in the tree, not new ones:
// INDUSTRIAL_HIRELINGS_DISABLED, INDUSTRIAL_MINING_CREWS_DISABLED,
// LIVING_ECONOMY_DISABLED, FAMILY_ESTATE_LOGISTICS_DISABLED and
// INDUSTRIAL_HIRELING_REMOTE_SITES_DISABLED all predate this file and are
// asserted by verify scripts and read by the panel, so renaming them would be a
// client-visible change for no gain.
const GATES = Object.freeze({
  ambientTraffic: Object.freeze({
    key: "ambientTrafficEnabled",
    defaultValue: false,
    disabledCode: "AMBIENT_TRAFFIC_DISABLED",
  }),

  livingUniverse: Object.freeze({
    key: "livingUniverseEnabled",
    defaultValue: true,
    disabledCode: "LIVING_UNIVERSE_DISABLED",
  }),
  "livingUniverse.pirateHunts": Object.freeze({
    key: "livingUniversePirateHuntsEnabled",
    defaultValue: true,
    disabledCode: "PIRATE_HUNTS_DISABLED",
  }),
  "livingUniverse.pirateMining": Object.freeze({
    key: "livingUniversePirateMiningEnabled",
    defaultValue: true,
    disabledCode: "PIRATE_MINING_DISABLED",
  }),
  "livingUniverse.gasHarvesting": Object.freeze({
    key: "livingUniverseGasHarvestingEnabled",
    defaultValue: true,
    disabledCode: "GAS_HARVESTING_DISABLED",
  }),
  "livingUniverse.gank": Object.freeze({
    key: "livingUniverseGankEnabled",
    defaultValue: true,                       // owner 2 Dec 2026: hostile wings hunting players are ALWAYS ON
    disabledCode: "GANK_DISABLED",
  }),
  "livingUniverse.corporationStock": Object.freeze({
    key: "livingUniverseCorporationStockEnabled",
    defaultValue: true,
    disabledCode: "LIVING_UNIVERSE_CORPORATION_STOCK_DISABLED",
  }),
  // b26: LU traffic avoids live Incursion systems (_secondary/livingIncursionAvoid). On by default
  // (owner rule 16 Nov: everybody avoids).
  "livingUniverse.incursionAvoid": Object.freeze({
    key: "livingUniverseIncursionAvoidEnabled",
    defaultValue: true,
    disabledCode: "LIVING_UNIVERSE_INCURSION_AVOID_DISABLED",
  }),
  "livingUniverse.routeGateGeometry": Object.freeze({
    key: "livingUniverseRouteGateGeometryEnabled",
    defaultValue: true,
    disabledCode: "LIVING_UNIVERSE_ROUTE_GATE_GEOMETRY_DISABLED",
  }),

  livingEconomy: Object.freeze({
    key: "livingEconomyEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_DISABLED",
  }),
  // b26: on by default (seen working in the bundle 26 world run; owner policy 17 Nov).
  "livingEconomy.stationTrading": Object.freeze({
    key: "livingEconomyStationTradingEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_STATION_TRADING_DISABLED",
  }),
  // Faction bid expiry also runs while station trading is off (owner Q21). Default ON since go1q 74
  // (owner 6 Dec 2026): no more 3,650-day leftover bids.
  "livingEconomy.factionOrderExpiry": Object.freeze({
    key: "livingEconomyFactionOrderExpiryEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_FACTION_ORDER_EXPIRY_DISABLED",
  }),
  // B2 (29 Nov 2026): sale-eligible faction stock at a non-main station is hauled to the system's main station by real haulers.
  "livingEconomy.marketSideSurplusHaul": Object.freeze({
    key: "livingEconomyMarketSideSurplusHaulEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_MARKET_SIDE_SURPLUS_HAUL_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // MARKETS LANE D (owner 7 Dec 2026 18:03): pirate factions sell from low-sec sell points players can reach,
  // instead of only from their null-sec home stations. Seller-side only; buys and custody are unchanged.
  "livingEconomy.marketSellPoints": Object.freeze({
    key: "livingEconomyMarketSellPointsEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_MARKET_SELL_POINTS_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // Market Phase 2 A1: pirate factions post funded bids at their own stations. Beneath station
  // trading, so pirate wallets are the same ledgered faction accounts empires use. Ships ON from b30.
  "livingEconomy.pirateProcurement": Object.freeze({
    key: "livingEconomyPirateProcurementEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_PIRATE_PROCUREMENT_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // #255 Phase 1 treasury and sales remain beneath station trading.
  "livingEconomy.factionTreasury": Object.freeze({
    key: "livingEconomyFactionTreasuryEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_FACTION_TREASURY_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  "livingEconomy.factionSurplusSales": Object.freeze({
    key: "livingEconomyFactionSurplusSalesEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_FACTION_SURPLUS_SALES_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // b21.x: the old #254/#264 sell branch (surplus sales OFF) lists new faction sells only while this is on.
  // Default off: buying works, no new listing pays a broker fee from that branch.
  "livingEconomy.factionLegacySurplusSales": Object.freeze({
    key: "livingEconomyFactionLegacySurplusSalesEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_FACTION_LEGACY_SURPLUS_SALES_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // b27 L7: trade wars (market campaigns during a war). Default ON since b33 (owner order 50); needs surplus sales (and so station trading).
  "livingEconomy.tradeWars": Object.freeze({
    key: "livingEconomyTradeWarsEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_TRADE_WARS_DISABLED",
    requires: "livingEconomy.factionSurplusSales",
  }),
  // Market lane C (owner 7 Dec 2026): the war's visible half. Notices ship ON (owner 9 Dec, rule 50);
  // the combat sample stays OFF (diagnostic, ON only in a measurement run).
  "livingEconomy.tradeWarNotices": Object.freeze({
    key: "livingEconomyTradeWarNoticesEnabled",
    defaultValue: true, // owner 9 Dec 12:09-12:11 (rule 50): ships ON, proven
    disabledCode: "LIVING_ECONOMY_TRADE_WAR_NOTICES_DISABLED",
    requires: "livingEconomy.tradeWars",
  }),
  "livingEconomy.tradeWarCombatSample": Object.freeze({
    key: "livingEconomyTradeWarCombatSampleEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_TRADE_WAR_COMBAT_SAMPLE_DISABLED",
    requires: "livingEconomy.tradeWars",
  }),
  // b25 L1 (market later phase A): imports by real haulers after a lasting shortage, and dead-stock markdown of
  // idle faction surplus asks. Each its own switch; imports ship ON from b27 (seen working in run4), markdown off.
  "livingEconomy.marketImports": Object.freeze({
    key: "livingEconomyMarketImportsEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_MARKET_IMPORTS_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // b29 #593-B: cross-faction surplus trade, on the imports' shortage clock and slots. Default off until a proof night.
  "livingEconomy.crossFactionTrade": Object.freeze({
    key: "livingEconomyCrossFactionTradeEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_CROSS_FACTION_TRADE_DISABLED",
    requires: "livingEconomy.marketImports",
  }),
  "livingEconomy.deadStockMarkdown": Object.freeze({
    key: "livingEconomyDeadStockMarkdownEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_DEAD_STOCK_MARKDOWN_DISABLED",
    requires: "livingEconomy.factionSurplusSales",
  }),
  // b26 Card 1: escorted LOW-SEC market pick-ups with the mandatory freight escort. Ships ON from b30.
  "livingEconomy.marketEscortedRoutes": Object.freeze({
    key: "livingEconomyMarketEscortedRoutesEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_MARKET_ESCORTED_ROUTES_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // b27 Card 2: pirates buy from sell orders with their own haulers (home claim / escorted low-sec). Default off.
  "livingEconomy.marketPirateHaulers": Object.freeze({
    key: "livingEconomyMarketPirateHaulersEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_MARKET_PIRATE_HAULERS_DISABLED",
    requires: "livingEconomy.marketEscortedRoutes",
  }),
  // b26 L6a: factions build to order for player buy orders at their factory stations. Default off.
  "livingEconomy.buildToOrder": Object.freeze({
    key: "livingEconomyBuildToOrderEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_BUILD_TO_ORDER_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  // Lane A (markets, owner order 7 Dec 2026): gas, salvage and planetary (PI) surplus kinds, and the industry market
  // line that builds T1 ammo/modules/drones for markets on leftover factory slots. Each behind its own switch, all
  // OFF while the lane is built; the coordinator flips a default ON once the owner's proof run is green (order 50).
  "livingEconomy.marketGasSurplus": Object.freeze({
    key: "livingEconomyMarketGasSurplusEnabled",
    defaultValue: true, // owner order 50: lane A kind ships ON (owner OK 9 Dec 16:42)
    disabledCode: "LIVING_ECONOMY_MARKET_GAS_SURPLUS_DISABLED",
    requires: "livingEconomy.factionSurplusSales",
  }),
  "livingEconomy.marketPiSalvageSurplus": Object.freeze({
    key: "livingEconomyMarketPiSalvageSurplusEnabled",
    defaultValue: true, // owner order 50: lane A kind ships ON (owner OK 9 Dec 16:42)
    disabledCode: "LIVING_ECONOMY_MARKET_PI_SALVAGE_SURPLUS_DISABLED",
    requires: "livingEconomy.factionSurplusSales",
  }),
  "livingEconomy.marketProduction": Object.freeze({
    key: "livingEconomyMarketProductionEnabled",
    defaultValue: false,
    disabledCode: "LIVING_ECONOMY_MARKET_PRODUCTION_DISABLED",
    // FINAL review C3 (9 Dec): the line's output sells through the finished-surplus rule, which only runs under
    // faction surplus sales. ON with that off spent real materials and factory slots on goods nothing could sell.
    requires: "livingEconomy.factionSurplusSales",
  }),
  // b22 R2: NPC seed-stock restock every 48 h, priced above player/faction orders. Necessity fallback: off by default.
  "livingEconomy.npcRestock": Object.freeze({
    key: "livingEconomyNpcRestockEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_NPC_RESTOCK_DISABLED",
    requires: "livingEconomy",
  }),
  // b27 L6b: paid haulers (a freight fee on delivered pick-up/import trips, an ISK sink). Ships ON (b27 run4).
  "livingEconomy.marketFreightFees": Object.freeze({
    key: "livingEconomyMarketFreightFeesEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_MARKET_FREIGHT_FEES_DISABLED",
    requires: "livingEconomy.stationTrading",
  }),
  "livingEconomy.procurement": Object.freeze({
    key: "livingEconomyProcurementEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_PROCUREMENT_DISABLED",
  }),
  "livingEconomy.factionShipyard": Object.freeze({
    key: "livingEconomyFactionShipyardEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_FACTION_SHIPYARD_DISABLED",
  }),
  "livingEconomy.mobilization": Object.freeze({
    key: "livingEconomyMobilizationEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_MOBILIZATION_DISABLED",
  }),
  "livingEconomy.regionalRouting": Object.freeze({
    key: "livingEconomyRegionalRoutingEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_REGIONAL_ROUTING_DISABLED",
  }),
  // Off by default: empire miners may also take Arkonor and Bistot (Crokite stays barred).
  "livingEconomy.empireDeepOres": Object.freeze({
    key: "livingEconomyEmpireDeepOresEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_EMPIRE_DEEP_ORES_DISABLED",
  }),
  // b33 (owner request 24 Nov, order 50: ships ON): with empireDeepOres ON, empire idle expeditions look
  // for Arkonor/Bistot/Mercoxit first and may travel the corridor reach (8 jumps) for them.
  "livingEconomy.empireDeepOreTrips": Object.freeze({
    key: "livingEconomyEmpireDeepOreTripsEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_EMPIRE_DEEP_ORE_TRIPS_DISABLED",
  }),
  // Order 23 / item 34 (b30.4): LU faction AI miners need a deep-core module for Mercoxit.
  // Players, hired crews and player-corp pilots are never gated (_secondary/deepCoreOreGate.js).
  "livingEconomy.deepCoreMercoxit": Object.freeze({
    key: "livingEconomyDeepCoreMercoxitEnabled",
    defaultValue: true, // b30.4 default (R15 ruling): flip here and in config/schema/xeve.js
    disabledCode: "LIVING_ECONOMY_DEEP_CORE_MERCOXIT_DISABLED",
  }),
  "livingEconomy.blueprintGenesis": Object.freeze({
    key: "livingEconomyBlueprintGenesisEnabled",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_BLUEPRINT_GENESIS_DISABLED",
  }),
  // Not spelled *Enabled, and it is a gate all the same: livingEconomyBlueprintHoldings.js
  // read it through an isEnabled() of its own. Named here so the guard test covers
  // it; a gate the scan cannot see is a gate that grows copies again.
  "livingEconomy.blueprintOriginals": Object.freeze({
    key: "livingEconomyBlueprintOriginalsInUse",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_BLUEPRINT_ORIGINALS_DISABLED",
  }),
  "livingEconomy.blueprintOwnership": Object.freeze({
    key: "livingEconomyBlueprintOwnershipEnforced",
    defaultValue: true,
    disabledCode: "LIVING_ECONOMY_BLUEPRINT_OWNERSHIP_DISABLED",
  }),

  livingConflict: Object.freeze({
    key: "livingConflictEnabled",
    defaultValue: true,
    disabledCode: "LIVING_CONFLICT_DISABLED",
  }),
  // THE TWO-KEY GATE THE ITEM WARNED ABOUT. The host reads one gateKey per
  // descriptor, so livingModules/livingRoaming.js declares the roaming half and
  // this chain carries the other -- roaming is a mode of the conflict engine, not
  // an independent subsystem, and a single-key helper would let it run on a server
  // with conflict switched off. livingUniverseRuntime.isRoamingConflictEnabled()
  // now asks for this id and gets both keys.
  "livingConflict.roaming": Object.freeze({
    key: "livingConflictRoamingEnabled",
    defaultValue: true,
    requires: "livingConflict",
    disabledCode: "LIVING_CONFLICT_ROAMING_DISABLED",
  }),
  // Traffic protection is a mode of the conflict engine, like roaming: escorts,
  // reroutes and delays only exist because conflict produced the losses that
  // justify them. It carried livingConflictEnabled as its own gateKey until the
  // host's one-key-one-module rule caught it, and a shared key meant switching
  // protection off was impossible without switching conflict off with it.
  "livingConflict.protection": Object.freeze({
    key: "livingConflictProtectionEnabled",
    defaultValue: true,
    requires: "livingConflict",
    disabledCode: "LIVING_CONFLICT_PROTECTION_DISABLED",
  }),
  "livingConflict.campaigns": Object.freeze({
    key: "livingConflictCampaignsEnabled",
    defaultValue: true,
    disabledCode: "LIVING_CONFLICT_CAMPAIGNS_DISABLED",
  }),

  livingHostility: Object.freeze({
    key: "livingHostilityEnabled",
    defaultValue: true,
    disabledCode: "LIVING_HOSTILITY_DISABLED",
  }),

  // The hireling chain is the one that held nine copies of its own gate block in
  // industrialHirelingRuntime.js and seven more in industrialHirelingContracts.js.
  // Every one of them was `livingUniverseEnabled && industrialHirelingsEnabled`,
  // sometimes with a role key on the end.
  industrialHirelings: Object.freeze({
    key: "industrialHirelingsEnabled",
    defaultValue: false,
    requires: "livingUniverse",
    disabledCode: "INDUSTRIAL_HIRELINGS_DISABLED",
  }),
  "industrialHirelings.mining": Object.freeze({
    key: "industrialHirelingsMiningEnabled",
    defaultValue: true,
    requires: "industrialHirelings",
    disabledCode: "INDUSTRIAL_HIRELINGS_DISABLED",
  }),
  "industrialHirelings.hauling": Object.freeze({
    key: "industrialHirelingsHaulingEnabled",
    defaultValue: true,
    requires: "industrialHirelings",
    disabledCode: "INDUSTRIAL_HIRELINGS_DISABLED",
  }),
  "industrialHirelings.remoteSites": Object.freeze({
    key: "industrialHirelingsRemoteSitesEnabled",
    defaultValue: true,
    requires: "industrialHirelings",
    disabledCode: "INDUSTRIAL_HIRELING_REMOTE_SITES_DISABLED",
  }),
  // Gas crews (#577): hiring a Gas Venture or Gas Barge Crew, its mine orders and
  // its gas search. Gas sites are remote sites, so it sits under them. Ships off.
  "industrialHirelings.gasSites": Object.freeze({
    key: "industrialHirelingGasSitesEnabled",
    defaultValue: false,
    requires: "industrialHirelings.remoteSites",
    disabledCode: "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED",
  }),
  "industrialHirelings.bookmarks": Object.freeze({
    key: "industrialHirelingsOperationBookmarksEnabled",
    defaultValue: true,
    disabledCode: "INDUSTRIAL_HIRELING_BOOKMARKS_DISABLED",
  }),
  "industrialHirelings.travelToOrder": Object.freeze({
    key: "industrialHirelingsTravelToOrderEnabled",
    defaultValue: true,
    disabledCode: "INDUSTRIAL_HIRELING_TRAVEL_TO_ORDER_DISABLED",
  }),
  "industrialHirelings.stationDeparture": Object.freeze({
    key: "industrialHirelingsStationDepartureEnabled",
    defaultValue: true,
    disabledCode: "INDUSTRIAL_HIRELING_STATION_DEPARTURE_DISABLED",
  }),

  // Crew mode sits on the mining role, not beside it: getMiningCrewFeatureState()
  // built it as getFeatureState(MINER) plus industrialMiningCrewsEnabled, and the
  // chain says the same thing in one place.
  industrialMiningCrews: Object.freeze({
    key: "industrialMiningCrewsEnabled",
    defaultValue: true,
    requires: "industrialHirelings.mining",
    disabledCode: "INDUSTRIAL_MINING_CREWS_DISABLED",
  }),
  // Named for the crews because that is the config key's prefix, but it hangs off
  // the MASTER switch rather than the mining role: legacy hiring is what a player
  // does instead of hiring a crew, and it covers haulers as much as miners. Under
  // industrialHirelings.mining a hauler hire on a server with the mining role off
  // would have been refused as INDUSTRIAL_HIRELING_LEGACY_HIRING_DISABLED, which
  // is the wrong reason for the right answer.
  "industrialMiningCrews.legacyHiring": Object.freeze({
    key: "industrialMiningCrewsLegacyHiringEnabled",
    defaultValue: true,
    requires: "industrialHirelings",
    disabledCode: "INDUSTRIAL_HIRELING_LEGACY_HIRING_DISABLED",
  }),
  "industrialMiningCrews.cargoCycle": Object.freeze({
    key: "industrialMiningCrewsCargoCycleEnabled",
    defaultValue: true,
    disabledCode: "INDUSTRIAL_MINING_CREWS_CARGO_CYCLE_DISABLED",
  }),
  "industrialMiningCrews.threatDefense": Object.freeze({
    key: "industrialMiningCrewsThreatDefenseEnabled",
    defaultValue: true,
    disabledCode: "INDUSTRIAL_MINING_CREWS_THREAT_DEFENSE_DISABLED",
  }),
  "industrialMiningCrews.virtualProduction": Object.freeze({
    key: "industrialMiningCrewsVirtualProductionEnabled",
    defaultValue: false,
    disabledCode: "INDUSTRIAL_MINING_CREWS_VIRTUAL_PRODUCTION_DISABLED",
  }),
  "industrialMiningCrews.economy": Object.freeze({
    key: "industrialMiningCrewsEconomyEnabled",
    defaultValue: false,
    disabledCode: "INDUSTRIAL_MINING_CREWS_ECONOMY_DISABLED",
  }),

  familyEstate: Object.freeze({
    key: "familyEstateEnabled",
    defaultValue: true,
    disabledCode: "FAMILY_ESTATE_DISABLED",
  }),
  // Two estate gates in a file otherwise about the Living Universe, because
  // familyEstateProjectsRuntime.js reads them in the same condition as
  // livingUniverseEnabled and livingEconomyEnabled -- the estate's hauling runs
  // on the economy's freight. Those two stay separate `isEnabled` calls at the
  // site rather than becoming links here: the estate is not a sub-feature of the
  // economy, it is a consumer of it, and a chain would say the wrong thing.
  "familyEstate.logistics": Object.freeze({
    key: "familyEstateLogisticsEnabled",
    defaultValue: true,
    requires: "familyEstate",
    disabledCode: "FAMILY_ESTATE_LOGISTICS_DISABLED",
  }),
});

function requireGate(id) {
  const gate = GATES[id];
  if (!gate) {
    throw new Error(
      `Unknown subsystem gate "${id}" -- declare it in server/src/config/subsystemGates.js. ` +
      `Known ids: ${Object.keys(GATES).join(", ")}`,
    );
  }
  return gate;
}

// The gate and every gate above it, subsystem first. One walk, so a caller
// reporting which key was off and a caller deciding whether to run cannot
// disagree about what the chain is.
function gatesOf(id) {
  const chain = [];
  let cursor = id;
  while (cursor) {
    const gate = requireGate(cursor);
    chain.unshift({ id: cursor, ...gate });
    cursor = gate.requires || null;
  }
  return chain;
}

// An absent or non-boolean value resolves to the schema default. See rule 3 in
// the header: this is the whole reason `=== true` and `!== false` stopped being
// a choice an author makes per site.
function readKey(gate, config) {
  const value = config ? config[gate.key] : undefined;
  return typeof value === "boolean" ? value : gate.defaultValue;
}

function isEnabled(id, config = null) {
  const resolved = config || getDefaultConfig();
  return gatesOf(id).every((gate) => readKey(gate, resolved));
}

// This gate's OWN key, without its chain. The escape hatch, and it exists for one
// real case rather than as a convenience: a combat wing in
// industrialHirelingRuntime.deployCrew needs industrialMiningCrewsEnabled but NOT
// industrialHirelingsMiningEnabled, because it escorts rather than mines. So the
// crews key has two parents depending on the contract kind, which a single
// `requires` cannot say and a second declaration of the key would be exactly the
// two-readers-one-key defect this file exists to prevent.
//
// Only correct when the caller establishes the chain itself, in the same
// condition, and says which chain. Anywhere else this is `isEnabled` with the
// safety off.
function isKeyEnabled(id, config = null) {
  return readKey(requireGate(id), config || getDefaultConfig());
}

// The gate state, on every path -- on and off. Status blocks and list queries put
// this in `data` so "off" is never something a caller has to infer from a field
// that is only there when the answer is bad.
function describe(id, config = null) {
  const resolved = config || getDefaultConfig();
  const chain = gatesOf(id);
  const gates = {};
  let firstOff = null;
  for (const gate of chain) {
    const value = readKey(gate, resolved);
    gates[gate.key] = value;
    if (!value && firstOff === null) firstOff = gate;
  }
  return {
    enabled: firstOff === null,
    subsystem: id,
    // Which key actually decided it. The nine hireling copies all reported
    // `enabled: false` and none of them said whether the universe or the
    // hirelings switch was the one turned off, which is the first thing anyone
    // asks when a crew will not hire.
    disabledBy: firstOff ? firstOff.key : null,
    // The code the envelope will carry, resolved here rather than in
    // disabledResult so a status block can report the same string a failed call
    // would have returned.
    disabledCode: firstOff ? firstOff.disabledCode : null,
    gates,
  };
}

// THE one "off" shape. Rule 2 in the header.
//
// The errorMsg is the code of the FIRST gate in the chain that is off, not of the
// id asked about, and that is deliberate: it is what the tree already did.
// industrialHirelingContracts.assignSite reported INDUSTRIAL_HIRELINGS_DISABLED
// when the master switch was off and INDUSTRIAL_HIRELING_REMOTE_SITES_DISABLED
// when only the sub-feature was, in two hand-written branches. One walk of the
// chain says the same thing, so no verify script or panel string changes.
function disabledResult(id, config = null) {
  const state = describe(id, config);
  return {
    success: false,
    disabled: true,
    errorMsg: state.disabledCode || requireGate(id).disabledCode,
    data: state,
  };
}

// The declared key for a descriptor's `gateKey`. livingModules/*.js read this
// rather than spelling the key again, so the host and every non-tick caller are
// reading one declaration by construction -- which was the item's first "done"
// bullet.
function keyOf(id) {
  return requireGate(id).key;
}

module.exports = Object.freeze({
  GATES,
  gatesOf,
  isEnabled,
  isKeyEnabled,
  describe,
  disabledResult,
  keyOf,
});
