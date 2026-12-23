"use strict";

// The corp mod's composition root: LU's playerCorporations/server.js, re-pointed
// at raw eve.js modules, the mod's interim adapters, and luFleetCore when it is
// present.
//
// Wired now: members, careers and training, member wallets, HQ home and ships,
// hull supply, recruitment, reputation, treasury, idle work (ratting,
// exploration, mining off grid with luFleetCore's cycle arithmetic, and
// manufacturing from SDE blueprints), corp tax, ore buyback, SRP and
// /corpmember.
// Not wired yet: operations (playerCorpOps, OpSquads, CombatSquads) — they fly
// through luFleetCore's managed fleet engine and stay off until core lands.

const { game } = require("./runtimeAccess");
const { log } = require("./log");
// b3 (14 Dec): corp market sales wait for start-up to settle (bootGc.startupSettled; true when no start-up is running).
const startupSettled = () => require("../bootGc").startupSettled();
const { coreHas, getCore, registerWithCore, resolveIdentity, resolveDoctrineAuthoring } = require("./coreBridge");
const { createStandIn } = require("./standin/standIn");
const { createTableRepo } = require("./adapters/tableRepo");
const { createDoctrineLite } = require("./adapters/doctrineLite");
const engineApi = require("../../modApi");
// Read when the corp starts, not at load (modApi domains load lazily).
const DeadlineQueue = function DeadlineQueue(...args) { return new engineApi.deadlineQueue.DeadlineQueue(...args); };
const headquarters = {
  registerHeadquartersListener: (...args) => engineApi.corporationHeadquartersListeners.registerHeadquartersListener(...args),
  notifyHeadquartersMoved: (...args) => engineApi.corporationHeadquartersListeners.notifyHeadquartersMoved(...args),
  unregisterHeadquartersListener: (...args) => engineApi.corporationHeadquartersListeners.unregisterHeadquartersListener(...args),
};
const { pace } = require("./pace");

const {
  createPlayerCorpMemberStore,
  MEMBER_ACTOR_NUMBER_BASE,
  MEMBER_ACTOR_NUMBER_MAX,
} = require("./playerCorpMemberStore");
const { createPlayerCorpMemberService } = require("./playerCorpMemberService");
const { registerKitWork, registerRelocationWork } = require("./playerCorpMemberShips");
const { createCorpLadders } = require("./careers/corpLadders");
const { createAutoCorpFits } = require("./careers/autoCorpFits");
const { createCorpSkillPlans } = require("./careers/corpSkillPlans");
const { createStarterExamples, seedExamplesFor } = require("./careers/starterExamples");
const { STAMP_PATH, createLegacyLadders } = require("./careers/legacyLadders");
const { createSkillTraining } = require("./playerCorpTraining");
const { createMemberWallets } = require("./playerCorpWallet");
const { createCorpHome } = require("./playerCorpHome");
const { STATION_HANGAR_FLAG, boundID, createKitTaker, quantityOf, returnedItemID } = require("./ships/kitTaker");
const { buildApplicantMail, createRecruitment, createRandom, MEMBER_BONUS_ATTRIBUTE_ID } = require("./playerCorpRecruitment");
const { createReputation } = require("./playerCorpReputation");
const { createTreasury } = require("./playerCorpTreasury");
const { createSimulation } = require("./playerCorpSimulation");
const { createMemberSchedule, canTakeWork: canTakeWorkNow } = require("./members/memberSchedule");
const { createMemberPresence } = require("./members/memberPresence");
const { MEMBER_EFFICIENCY, hullClassForGroup } = require("./playerCorpFieldWork");
const { createIdleMining, rareOreScore } = require("./playerCorpIdleMining");
const { createIdleManufacturing } = require("./playerCorpIdleManufacturing");
const { createPrograms } = require("./playerCorpPrograms");
const { createOps, repairStationFor } = require("./playerCorpOps");
const { createVirtualDungeonCombat } = require("./playerCorpVirtualCombat");
const { createOpSquads } = require("./playerCorpOpSquads");
const { createIdlePresence } = require("./playerCorpIdlePresence");
const { createHaulPresence } = require("./playerCorpHaulPresence");
const { createCombatPresence } = require("./playerCorpCombatPresence");
const { createCorpFlightRuntime } = require("./playerCorpFlightsWiring");
const {
  createCorpFlightComposition, createCorpWingsBridge, createCorpWingLossHook,
} = require("./playerCorpFlightComposition");
const { createLossRelease } = require("./playerCorpLossRelease");
const { createCorpOpCargoWiring } = require("./playerCorpOpCargoWiring");
// 73 (owner 6 Dec): corp pilots outside ops use the faction danger path.
const { createPlayerCorpDanger } = require("./playerCorpDanger");
const dangerMapLib = require("../livingDangerMap");
const { buildCombatHulls } = require("./playerCorpCombatWiring");
const { createHullAffiliationWatch } = require("./memberHullPresentation");
const { buildHaulHulls } = require("./playerCorpHaulWiring");
const { createCorpFlightHullRows } = require("./playerCorpFlightHulls"); // 87 fixR6 (X4)
const commands = require("./playerCorpMemberCommand");
const { createStaticDataAdapter } = require("./planner/staticDataAdapter");
const { createCorpStock } = require("./planner/corpStock");
const { PLANNING_TABLE, createMemberReader, createPlanning, getActivePlanning, setActivePlanning } = require("./planner/planningRuntime");
const { createMemberDetail, setActiveMemberDetail } = require("./members/memberDetail");
const { STATS_TABLE, createMemberStats, setActiveMemberStats } = require("./stats/memberStats");
const statsHooks = require("./stats/statsHooks");
const { createMemberWatch } = require("./stats/memberWatch");
const { CAREER_TITLES: MEMBER_CAREER_TITLES } = require("./careers/occupations");
const { createOrePreference } = require("./jobs/orePreference");
const { createSiteMining, withSiteMining } = require("./mining/siteMining");
const { createOreAnomalySites } = require("./mining/oreAnomalySites");
const { createMiningChoice } = require("./mining/miningChoice");
const { createMiningCapability, eveFamilyOfModule } = require("./careers/miningCapability");
const { createReservations } = require("./jobs/reservations");
const { createMemberLedger } = require("./members/memberLedger");
const { syncTripHolds, tripHoldListener } = require("./members/workHolds");
const { createWorkTrips } = require("./members/workTrips");
const { createWorkRange } = require("./jobs/workRange");
const { createWorkQueue, setActiveWorkQueue } = require("./jobs/workQueue");
const { createDivisions, flagOf, ROLES: DIVISION_ROLES } = require("./jobs/divisions");
const { createIndustryWorker, errorText } = require("./jobs/industryWorker");
const { createRealMarket } = require("./market/realMarket");
const { createPressureBook } = require("./market/pressureBook");
const { createTrader } = require("./market/trader");
const { createMarketSight, createSightWork } = require("./market/marketSight");
const { createPriceBoard } = require("./market/priceBoard");
const { createScoutWork, registerScoutWork } = require("./market/scoutWork");
const { createSaleRoute } = require("./market/saleRoute");
const { createCostLedger } = require("./market/costLedger");
const { createSaleGoals } = require("./market/saleGoals");
const { ambitionOf, runJumpsOf } = require("./market/stance");
const { stationMarkets } = require("./market/saleDemand");
const { bestBidFor, createSaleRuns, registerSaleRuns } = require("./market/saleRuns");
const { createMarketPage, setActiveMarketPage } = require("./market/marketPage");
const { createIdleOreMarket } = require("./market/idleOre");
const { createReprocessForJobs } = require("./jobs/reprocessForJobs");
const { createReprocessYield } = require("./jobs/reprocessYield");
const { createReprocessTax } = require("./jobs/reprocessTax");
const { createProjectProgress } = require("./jobs/projectProgress");
const { createWages } = require("./jobs/wages");
const { createWalletLayout } = require("./jobs/walletLayout");
const { createBlockedNotices } = require("./jobs/blockedNotices");
const { createMemberPurchases, hullLossCost, lossOf, setActivePurchases } = require("./playerCorpPurchases");
const { addActivePayPaths, createWalletCapGate, setActivePayGate } = require("./playerCorpWalletCap");
const { createMemberPrices } = require("./market/memberPrices");
const { createSurplusSales, registerTradeWork } = require("./jobs/surplusSales");
const { createBlueprintFund } = require("./jobs/blueprintFund");
const { createCouriers } = require("./jobs/couriers");
const { createCenterHauls, kindOf } = require("./jobs/centerHauls");
// BC7 (item 87 lane B, coord 87 base v3: "B: register your hauler predicate"):
// Mining/Combat Logistics second ships take haul work too. The hook's default
// (industrialist + Hauler) stays; this only ORs lane B's predicate in.
const { registerLogisticsHauler } = require("./jobs/logisticsHauler");
registerLogisticsHauler();
const { createPlannerDeliveries } = require("./jobs/plannerDeliveries");
const { createResearch } = require("./jobs/research");
const { createAmmoUse } = require("./jobs/ammoUse");
const { createOpMail } = require("./ops/opMail");
const { playerInSpace } = require("./ops/presence");
const { listProjectGoals } = require("./planner/projectGoals");
const { DIVISION_FLAGS } = require("./planner/corpStock");
const { createStockpileRungReader } = require("./planner/stockpile");

const { createCombatSquads } = require("./playerCorpCombatSquads");
const { createFleetTargeting } = require("./ops/fleetTargetChoice");
const { createHullEscape } = require("./ops/hullEscape");
const { hullSizeOfGroupName, siteRatingFromTemplate } = require("./playerCorpCombatOps");
const { createSalvageBookmarks } = require("./salvage/salvageBookmarks");
const { createOffGridSalvage } = require("./salvage/offGridSalvage");
const { createSalvageWork } = require("./salvage/salvageWork");
const { createExploreSites } = require("./explore/exploreSites");
const { createExploreSettings } = require("./explore/exploreSettings");
const { createCombatMissionSettings } = require("./missions/combatMissionSettings");
const { createCombatMissionFlight } = require("./missions/combatMissionFlight"); // 87 lane C
const { buildCombatMissionDeps } = require("./missions/combatMissionWiring");
const { sharedAgentIndex } = require("../luMissions/sharedIndex");
const luMissionsContent = require("../luMissions/content");
const luMissionsCombatCatalog = require("../luMissions/combatCatalog");
const { createOperationCenters } = require("./centers/operationCenters");
const { createBasePlacement } = require("./centers/basePlacement");
const { createPiEveJs } = require("./pi/piEveJs");
const { createPiRates } = require("./pi/piRates");
const { createPiColonies } = require("./pi/colonies");
const { createPiPlanning } = require("./pi/piPlanning");
const { createPiPickups } = require("./pi/piPickups");
const { buildPiFlight } = require("./pi/piFlight");
const PI_FLIGHT_TICK_MS = 5 * 1000;
const { industryHubs } = require("./centers/industryHubs");
const { createPlaces } = require("./places");
const { createStructureFuel } = require("./structures/fuel");
const { createRouting } = require("./centers/routing");
const { createIndustryUse } = require("./jobs/industryUse");
const { createScouting } = require("./centers/scouting");
const { createProposals } = require("./centers/proposals");
const { createHullClasses } = require("./centers/hullClasses");
const { createExploreWork } = require("./explore/exploreWork");
const { createScanTimer } = require("./explore/scanTime");
const { createSiteBookmarks } = require("./explore/siteBookmarks");
const { siteKeyOf, metaOf: metaOfBookmark } = require("./bookmarks/corpFolders");
const { buildOnGridSalvage } = require("./salvage/onGridWiring");
const { buildOnGridExplore, readTemplate } = require("./explore/onGridExploreWiring");
const { createLootReceipts } = require("./explore/lootReceipts");
const { claimMemberWreck, createMemberWrecks } = require("./salvage/memberWrecks");
const { createHullLossBooker } = require("./salvage/hullLoss");
const { bySubFirst } = require("./careers/subFirst");
const { createFitOnline } = require("./careers/fitOnline");
const { CARGO_FLAG, createHoldProfile, holdProfileDeps } = require("./ships/holdProfile");
const { createMemberFlightSkills } = require("./careers/memberFlightSkills");

// The combat squads' dependencies, as LU's playerCorporations/server.js builds
// them. LU-only pieces come from lib/vendor/lu (fleet supervisor, combat
// relations, threat memory) and luFleetCore (npcHostilityClasses, the ship
// cap); the rest is raw eve.js.
function buildCombatDeps({ engine, getScene, getCorporationRecord, systemName, profileFor, core, salvage, memberWrecks, exploreWork = null, hullEscape = null }) {
  const hostility = engineApi.npcHostilityClasses;
  const npcRuntime = engineApi.npcRuntime;
  const siteService = engineApi.dungeonUniverseSiteService;
  return {
    getScene,
    // With LU's setControllerAnchor / clearManualOrder (lib/vendor/lu/modApi).
    npc: require("../../modApi").npcService,
    fc: require("../allianceAi/allianceFcFleet").external,
    // What each hull shoots: the primary by what the fleet can apply, the
    // secondary, free picks and EWAR spread (lib/ops/fleetTargetChoice).
    targeting: createFleetTargeting({ equipment: () => require("../../modApi").npcEquipment }),
    // A hull about to die warps out and comes back (luFleetCore contract 1.2
    // pilot brain escape; lib/ops/hullEscape).
    escape: hullEscape,
    profileFor,
    relations: require("../../modApi").npcCombatRelations,
    threatMemory: engineApi.npcThreatMemory,
    isPirateNpc: (entity, controller) => hostility.isPirateNpc(entity, controller),
    physicalBudget: core && core.budget ? core.budget : null,
    // Rats dead, cans left: the site goes to the explorers' To Hack folder.
    toHack: exploreWork ? {
      bookmarkSite: ({ corporationID, characterID, systemID, position, name, siteKey, siteID, instanceID }) =>
        exploreWork.siteBookmarks.bookmarkSite({
          corporationID,
          characterID,
          folderName: "To Hack",
          site: { siteKey, siteID, instanceID, systemID, position, name },
        }),
      clearScanned: ({ corporationID, siteID }) =>
        exploreWork.siteBookmarks.removeSite({ corporationID, folderName: "Combat Sites", siteKey: String(siteID) }),
    } : null,
    sites: {
      hackLeft: (scene, instanceID) => (exploreWork ? exploreWork.exploreSites.unfinishedCans(scene, instanceID) : 0),
      encountersCleared: (instanceID) => siteService.combatEncountersCleared(instanceID),
      materialize: (scene, instanceID) => {
        const result = siteService.ensureSiteContentsMaterialized(scene, { instanceID }, {
          spawnEncounters: true, broadcast: true, retainCorpCombatRoster: true,
        });
        if (!result || result.success !== true) return null;
        const instance = engine.dungeonRuntime.getInstance(instanceID);
        return instance && instance.position ? { position: instance.position } : null;
      },
      isActive: (instanceID) => {
        const instance = engine.dungeonRuntime.getInstance(instanceID);
        return Boolean(instance && !["completed", "failed", "despawned"].includes(instance.lifecycleState));
      },
    },
    stargates: (systemID) => engine.worldData.getStargatesForSystem(systemID),
    hullSizeOf: (typeID) => {
      const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
      return record ? hullSizeOfGroupName(record.groupName) : null;
    },
    getCorporationRecord,
    systemName,
    salvage,
    memberWrecks,
    // Where held hulls retreat and members sent home warp to.
    celestials: (systemID) => [
      ...engine.worldData.getStationsForSystem(systemID),
      ...engine.worldData.getStargatesForSystem(systemID),
      ...engine.worldData.getCelestialsForSystem(systemID),
    ].filter((entry) => entry && entry.position),
    warp: (entityID, point) => npcRuntime.warpToPoint(entityID, point, {
      forceImmediateStart: false,
      broadcastWarpStartToVisibleSessions: true,
      scheduleWake: false,
    }),
    log,
  };
}

// A combat signature an explorer scans out for the fleet ops: core combat
// family or a booster lab or facility, not an anomaly (those are always
// targets). AEGIS and booster sites only finish through their hackable cans,
// so the fleet clears their rats and then hands the cans to the explorers
// (To Hack). Explorers bookmark exactly these.
const COMBAT_SIGNATURE_FAMILIES = new Set(["combat", "booster_lab", "booster_facility"]);
function isScannableCombatSignature(instance) {
  return Boolean(instance) && COMBAT_SIGNATURE_FAMILIES.has(instance.siteFamily) && instance.siteKind !== "anomaly";
}

// What a fleet op can be sent to in a system: its active combat anomalies.
// LU also offers its own pirate gangs (livingUniverseRuntime flights), which
// raw eve.js does not have.
// scannedSiteKeys(): the site keys on the op corp's Combat Sites bookmarks. A
// combat signature (core combat, booster lab or facility) counts as a
// target only once one of the corp's explorers scanned it out (step 3 phase
// 5/6); anomalies are always targets.
// handedOff(): the instanceIDs on the corp's To Hack bookmarks. A site whose
// rats a fleet already cleared and whose cans wait for the explorers is no
// target: nothing is left to fight, and a fleet on grid would keep the
// explorers out. It is one again if its bookmark expires with cans left.
function combatSitesIn(engine, systemID, scannedSiteKeys = () => new Set(), handedOff = () => new Set()) {
  const out = [];
  let scanned = null; // read once, and only when a signature needs it
  let cleared = null;
  let instances = [];
  try {
    // Summaries, not full instances: every field read below is on the summary
    // (eve.js buildInstanceSummary). Summaries are cloned too, but { full: true }
    // deep-copies each whole instance, room and gate state included.
    instances = engine.dungeonRuntime.listActiveInstancesBySystem(systemID) || [];
  } catch (_) {
    return out;
  }
  for (const instance of instances) {
    if (!instance || !COMBAT_SIGNATURE_FAMILIES.has(instance.siteFamily)) continue;
    if (instance.siteFamily !== "combat" && instance.siteKind === "anomaly") continue;
    const siteID = instance.metadata && instance.metadata.siteID;
    if (!siteID) continue;
    if (!cleared) cleared = handedOff();
    if (cleared.has(String(instance.instanceID))) continue;
    // The family and anomaly checks above are isScannableCombatSignature.
    if (instance.siteKind !== "anomaly") {
      if (!scanned) scanned = scannedSiteKeys();
      if (!scanned.has(String(siteID))) continue;
    }
    // Read only for the sites kept: a signature not scanned yet needs none.
    const template = readTemplate(engine, instance.templateID) || {};
    // The template's waves, where it lists them: the squad is compared with
    // the strongest (issue 516), and kills off grid count its hulls.
    const rating = siteRatingFromTemplate(template);
    out.push({
      siteID: String(siteID),
      kind: "rat_site",
      name: String(template.resolvedName || template.name || `Combat site ${siteID}`),
      difficulty: Number(instance.difficulty) || null,
      ...(rating ? { strength: rating.strength, hulls: rating.hulls } : {}),
      instanceID: instance.instanceID,
    });
  }
  return out;
}

// Idle mining over LU's off-grid cycle (lib/vendor/lu: miningOffGridCycle,
// fittedShipProfile, livingMiningValue) against raw eve.js's persisted roids
// (lib/adapters/miningState), as LU's playerCorporations/server.js builds it.
// The cycle arithmetic is LU's miningCycleArithmetic, which luFleetCore adds
// to server/src; without core, idle mining is unavailable and a miner's
// window says so instead of mining.
const IDLE_MINING_UNAVAILABLE = "idle mining needs luFleetCore";
function createIdleMiningUnavailable(reason = IDLE_MINING_UNAVAILABLE) {
  return Object.freeze({
    plan: () => ({ success: false, errorMsg: reason }),
    commit: () => ({ success: true, data: { ore: [] } }),
  });
}

// Ore anomalies for corp miners (owner 2 Dec): the same rule the NPC ore
// picker and hired crews use (mining/oreAnomalySites), over the saved
// lowsec/ore site list the NPC picker reads. The window share is the NPC
// ore-trip setting (livingUniverseOreAnomalyMiningPercent), so there is no
// second switch; it is read live, as the NPC picker reads it.
function buildOreAnomalies(logger) {
  const resources = () => engineApi.lowsecAnomalyResources;
  return createOreAnomalySites({
    listSites: (systemID) => resources().list(systemID, 0, { includeOre: true }),
    seedSite: (systemID, site) => resources().seed(systemID, site),
    percent: () => require("../../config").livingUniverseOreAnomalyMiningPercent,
    log: logger,
  });
}

// C31/C36: the ores of the owner's rare site and every moon ore (all grades) outrank plain ore.
function buildOreScore(engine, miningValue) {
  return rareOreScore({
    typeIDs: [...require("../beltRemnantSite").MIX.map((row) => row.typeID), ...require("../moonBeltPolicy").TYPE_IDS],
    groupOf: (typeID) => (engine.itemTypeRegistry.resolveItemByTypeID(typeID) || {}).groupID,
    valuePerM3: (typeID) => miningValue.valuePerM3(typeID),
  });
}

function buildIdleMining({ engine, getScene, orderMineables = null }) {
  const fitted = engineApi.fittedShipProfile;
  const miningValue = engineApi.livingMiningValue;
  // LU keeps every system's persisted belt rocks itself.
  const miningState = engineApi.miningRuntimeState;
  const miningDogma = engineApi.miningDogma;
  // A moon rock whose generation is not ready cannot be mined.
  const isResourceAvailable = (systemID, state) => state.resourceSource !== "moon-belt" ||
    miningState.isMoonRockAvailable(systemID, state);
  const offGrid = engineApi.miningOffGridCycle.createMiningOffGridCycleService({
    buildMiningModuleSnapshot: (...args) => miningDogma.buildMiningModuleSnapshot(...args),
    resolveItemByTypeID: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID),
    readPersistedSystemEntities: (systemID) => miningState.readPersistedSystemEntities(systemID),
    isResourceAvailable,
    // MINING-REACH r2 (owner 6 Dec 2026): a corporation miner mines Mercoxit only with a
    // deep-core module, and loads the same-grade crystal the ore needs, as faction pilots do.
    oreGate: (moduleTypeID, oreTypeID) => require("../../_secondary/deepCoreOreGate")
      .getDeepCoreOreGate().mayMine(moduleTypeID, oreTypeID),
    crystalForOre: require("../../_secondary/miningCrystalForOre").getMiningCrystalForOre(),
    ensurePersistedAsteroidBaselines: (systemID, options) => miningState.ensurePersistedAsteroidBaselines(systemID, options),
  });
  return createIdleMining({
    offGrid,
    miningState,
    isResourceAvailable,
    // Ore anomalies beside the belts (owner 2 Dec): a share of the windows
    // works a free anomaly, as the NPC ore trips do.
    oreAnomalies: buildOreAnomalies(log),
    scoreOf: buildOreScore(engine, miningValue),
    // Owner 22 Dec: high-sec takes rare ore first only when it pays at least as much.
    oreValue: (typeID) => miningValue.valuePerM3(typeID),
    isHighSec: (systemID) => engineApi.securityBands.getSecurityBand(systemID) === "highsec",
    belts: (systemID) => engine.worldData.getAsteroidBeltsForSystem(systemID),
    neighbours: (systemID) => engine.worldData.getStargatesForSystem(systemID)
      .map((gate) => gate && gate.destinationSolarSystemID),
    getScene,
    orderMineables: orderMineables
      ? (mineables) => orderMineables(mineables, (list) => miningValue.orderIdleMineables(list))
      : (mineables) => miningValue.orderIdleMineables(mineables),
    skillMap: (pilotSkills) => fitted.buildSkillMap(pilotSkills),
    holdCapacityM3: ({ shipTypeID, modules, pilotSkills }) => {
      const profile = fitted.resolveFittedProfile({ shipTypeID, modules, pilotSkills });
      const oreHold = Number(profile && profile.holdCapacities && profile.holdCapacities.generalMining) || 0;
      return oreHold > 0 ? oreHold : Number(profile && profile.cargoCapacityM3) || 0;
    },
    efficiency: MEMBER_EFFICIENCY,
    log,
  });
}

// The board's shortfall of a corp as typeID -> units: minerals and ice products.
function corpShortfall(corporationID) {
  const planningNow = getActivePlanning();
  const board = planningNow ? planningNow.getBoard(corporationID) : null;
  const toMap = (rows) => Object.fromEntries((rows || []).filter((row) => Number(row.short) > 0).map((row) => [row.typeID, Number(row.short)]));
  return { minerals: toMap(board && board.minerals), iceProducts: toMap(board && board.iceProducts) };
}

// What a fit mines ("ore" | "ice" | "gas"): eve.js's module family check,
// with core's yield snapshots per family when that check reads nothing. Used by
// the miners' chooser and by the ladders (Miner variants, SAME_MINES note).
function buildFitFamilies({ engine }) {
  const resolveItemByTypeID = (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID);
  let familyOfModule;
  try {
    const fitting = game("liveFittingState");
    familyOfModule = eveFamilyOfModule({
      miningDogma: game("miningDogma"),
      getTypeEffectRecords: typeof fitting.getTypeEffectRecords === "function" ? (typeID) => fitting.getTypeEffectRecords(typeID) : null,
      resolveItemByTypeID,
    });
  } catch (error) {
    // Unverified on this eve.js: the snapshots per family stand in.
    log.info(`mining family check: ${error.message}; using mining snapshots`);
    familyOfModule = () => null;
  }
  const capability = createMiningCapability({ familyOfModule, log });
  const fallbackFamilies = ({ shipTypeID, modules }) => {
    const core = getCore();
    const ogm = core && core.offGridMining;
    if (!ogm || typeof ogm.buildYieldSnapshots !== "function") return [];
    return ["ore", "ice", "gas"].filter((resourceFamily) => (ogm.buildYieldSnapshots({ shipTypeID, modules, resourceFamily }) || []).length > 0);
  };
  // { shipTypeID, modules } -> Set of families; never throws.
  const familiesOfFit = ({ shipTypeID, modules }) => {
    try {
      const families = capability.familiesOfFit({ modules: modules || [] });
      if (families.size > 0) return families;
      return new Set(fallbackFamilies({ shipTypeID, modules: modules || [] }) || []);
    } catch (error) {
      log.warn(`mining families of a fit unreadable: ${error.message}`);
      return new Set();
    }
  };
  return { capability, fallbackFamilies, familiesOfFit };
}

// Ice and gas mining (step 3): the site path beside the belts
// (lib/mining/siteMining) and the chooser's view of a miner's ships
// (lib/mining/miningChoice). Gas sites are the corp's Gas Sites bookmarks,
// filed by its explorers (exploreWork, built later, read lazily).
function buildIceGasMining({ engine, idleMining, orePreference, ladders, training, getExploreWork }) {
  if (typeof idleMining.systemsInRange !== "function") return { idleMining, miningChoice: null, note: "OFF (needs idle mining)" };
  const { capability, fallbackFamilies } = buildFitFamilies({ engine });
  // The ice shortfall is worked out once per request (one plan() call asks
  // for it from rankFields and again for every site looked at).
  const iceShortByRequest = new WeakMap();
  const iceShort = (request) => {
    const corporationID = Math.trunc(Number(request && request.corporationID) || 0);
    if (!request || typeof request !== "object") return corpShortfall(corporationID).iceProducts;
    if (!iceShortByRequest.has(request)) iceShortByRequest.set(request, corpShortfall(corporationID).iceProducts);
    return iceShortByRequest.get(request);
  };
  // An ice field's type that best covers the ice product shortfall.
  const bestType = (site, short) => {
    const types = (site && (site.resourceTypeIDs || Object.keys(site.remainingByType || {}))) || [];
    let best = 0;
    let bestScore = -1;
    for (const typeID of types) {
      const score = orePreference.scoreOf(Number(typeID), short);
      if (score > bestScore) {
        best = Number(typeID);
        bestScore = score;
      }
    }
    return best;
  };
  const sites = createSiteMining({
    getCore,
    systemsInRange: (homeSystemID, range) => idleMining.systemsInRange(homeSystemID, range),
    gasSites: (corporationID) => {
      const explore = getExploreWork();
      if (!explore || !explore.siteBookmarks) return [];
      return explore.siteBookmarks.list(corporationID, "Gas Sites").map((bookmark) => ({
        siteID: metaOfBookmark(bookmark).siteID || siteKeyOf(bookmark),
        systemID: Math.trunc(Number(bookmark.locationID) || 0),
        name: bookmark.memo || null,
      }));
    },
    removeGasSite: ({ corporationID, siteID }) => {
      const explore = getExploreWork();
      return explore && explore.siteBookmarks
        ? explore.siteBookmarks.removeSite({ corporationID, folderName: "Gas Sites", siteKey: String(siteID) })
        : null;
    },
    rankFields: (fields, request) => {
      const short = iceShort(request);
      return orePreference.rank(fields, short, (entry) => bestType(entry.site, short));
    },
    rankMineables: (mineables, request) => (request.resourceFamily === "ice" ? orePreference.rank(mineables, iceShort(request)) : mineables),
    efficiency: MEMBER_EFFICIENCY,
    log,
  });
  const miningChoice = createMiningChoice({
    ladders,
    training,
    capability,
    shortfallOf: corpShortfall,
    fallbackFamilies,
    log,
  });
  return { idleMining: withSiteMining(idleMining, sites), miningChoice, note: sites.available() ? "on" : "ore only (ice and gas are not in LU Corp yet)" };
}

// Dogma attribute techLevel.
const TECH_LEVEL_ATTRIBUTE_ID = 422;

// Idle manufacturing from LU's recipes and seed stock, telling the living
// economy about each stock change.
function buildIdleManufacturing({ engine, catalog, getStationByID }) {
  return createIdleManufacturing({
    catalog,
    getRecipe: (good) => engineApi.livingEconomyIndustry.getRecipe(good),
    getStationByID,
    marketDaemon: engine.marketDaemon,
    techLevel: (typeID) => Number((engine.liveFittingState.getTypeDogmaAttributes(typeID) || {})[TECH_LEVEL_ATTRIBUTE_ID]) || 1,
    notifyStockMutation: (response) => engineApi.livingEconomyRuntime.notifyMarketStockMutation(response),
    log,
  });
}

// Corp plans (lib/planner): Corporation Projects planned against HQ stock and
// industrialist members, shown on the LU Corp window's Plans page. Every game
// module is reached lazily, so a missing one shows as the page's notice
// rather than stopping the planner.
// The HQ office row (raw's office shape, as invbroker passes it).
function hqOfficeOf(engine, getCorporationRecord, corporationID) {
  const corporation = getCorporationRecord(corporationID);
  return officeAtStation(engine, corporationID, corporation && corporation.stationID);
}

// Player structures S1: where a corp can be is an NPC station or a player
// structure (lib/places). One lookup per engine.
const PLACES_BY_ENGINE = new WeakMap();
function placesOf(engine) {
  let places = PLACES_BY_ENGINE.get(engine);
  if (!places) {
    places = createPlaces({ worldData: engine.worldData });
    PLACES_BY_ENGINE.set(engine, places);
  }
  return places;
}

// Player structures S3: eve.js's fuel numbers and fuel bay, behind the one dep
// lib/structures/fuel reads. null (fuel logic off) when this eve.js lacks the
// pieces. The structure's fuel bay is flag 172; its online service modules sit
// in flags 164-171 (moduleState.online) and each burns its cycle fuel need per
// hour of fuel blocks (group 1136, any block type fits the bay).
const FUEL_BAY_FLAG = 172;
const SERVICE_SLOT_FLAGS = Object.freeze([164, 165, 166, 167, 168, 169, 170, 171]);
const FUEL_BLOCK_GROUP = 1136;
function buildFuel({ engine, now = () => Date.now() }) {
  const modules = optionalGame("structureServiceModules");
  const store = engine.itemStore;
  const has = (owner, name) => Boolean(owner && typeof owner[name] === "function");
  if (!has(modules, "getEffectiveStructureServiceModuleCycleFuelNeed") || !has(modules, "estimateStructureServiceFuelExpiresAt")
    || !has(store, "listContainerItems") || !has(store, "moveItemToLocation")) return null;
  const quantityOf = (item) => (Number(item.singleton) === 1 ? 0 : Math.max(0, Math.trunc(Number(item.stacksize !== undefined ? item.stacksize : item.quantity) || 0)));
  const groupOf = (typeID, item) => {
    const record = (engine.itemTypeRegistry && engine.itemTypeRegistry.resolveItemByTypeID(typeID)) || {};
    return Number(record.groupID) || Number((item && item.groupID) || 0);
  };
  // The block type a module's fuel use is counted in: the type of that group
  // the bay holds most of, else the lowest type ID of the group.
  const fuelTypeOf = (groupID, bay) => {
    const held = [...bay].filter(([typeID]) => groupOf(typeID, null) === groupID).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    if (held.length) return held[0][0];
    let types = [];
    try {
      types = engine.itemTypeRegistry.listItemTypes() || [];
    } catch (_) {
      types = [];
    }
    const ids = (Array.isArray(types) ? types : []).filter((type) => Number(type && type.groupID) === groupID).map((type) => Number(type.typeID)).filter((id) => id > 0);
    return ids.length ? Math.min(...ids) : 0;
  };
  return {
    status: (structureID) => {
      const id = Number(structureID) || 0;
      if (!id) return null;
      const bay = new Map();
      for (const item of store.listContainerItems(null, id, FUEL_BAY_FLAG) || []) {
        const typeID = Number(item && item.typeID) || 0;
        if (typeID) bay.set(typeID, (bay.get(typeID) || 0) + quantityOf(item));
      }
      const perHour = {};
      for (const flag of SERVICE_SLOT_FLAGS) {
        for (const item of store.listContainerItems(null, id, flag) || []) {
          if (!item || !item.moduleState || item.moduleState.online !== true) continue;
          const need = Number(modules.getEffectiveStructureServiceModuleCycleFuelNeed(id, item)) || 0;
          if (!(need > 0)) continue;
          const groupID = has(modules, "getStructureServiceModuleFuelGroupID") ? Number(modules.getStructureServiceModuleFuelGroupID(item.typeID)) || FUEL_BLOCK_GROUP : FUEL_BLOCK_GROUP;
          const typeID = fuelTypeOf(groupID, bay);
          if (typeID) perHour[typeID] = (perHour[typeID] || 0) + need;
        }
      }
      const expires = Number(modules.estimateStructureServiceFuelExpiresAt(id, now())) || 0;
      return { expiresAtMs: expires > 0 ? expires : null, perHour, bay: Object.fromEntries(bay) };
    },
    // Only from the structure's own office Industry division (the caller's
    // rule); the bay keeps the corp as owner and takes only fuel blocks.
    load: (structureID, itemID, quantity) => {
      const moved = store.moveItemToLocation(Number(itemID) || 0, Number(structureID) || 0, FUEL_BAY_FLAG, Math.trunc(Number(quantity) || 0));
      return moved && moved.success === true ? { success: true } : { success: false, errorMsg: (moved && moved.errorMsg) || "refused" };
    },
  };
}

// Step 11a: the stations of the corp's industry hubs for a role (lib/centers/industryHubs).
function hubStationIDs(centers, corporationID, role) {
  return industryHubs(centers, corporationID, role).map((hub) => hub.stationID);
}

// Step 11b: where goods go (lib/centers/routing), over the corp's hubs.
function routingFor(engine, centers, getCorporationRecord) {
  return createRouting({
    hubsOf: centers ? (corporationID, role) => industryHubs(centers, corporationID, role) : null,
    hqStationOf: (corporationID) => Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
    jumps: jumpCount,
    systemOf: (stationID) => Number((placesOf(engine).placeByID(Number(stationID) || 0) || {}).solarSystemID) || 0,
  });
}

// The corp's active (not impounded) office at one station, or null.
function officeAtStation(engine, corporationID, stationID) {
  const wanted = Number(stationID) || 0;
  if (!wanted) return null;
  return (engine.corporationRuntimeState.getCorporationOffices(corporationID) || [])
    .find((office) => office && Number(office.stationID) === wanted && office.impounded !== true) || null;
}

// Loose items in one hangar division of the HQ office.
// stationID (step 8b): that station's office instead of the HQ's.
function divisionStacks(engine, getCorporationRecord, corporationID, flagID, stationID = 0) {
  const office = Number(stationID) > 0
    ? officeAtStation(engine, corporationID, stationID)
    : hqOfficeOf(engine, getCorporationRecord, corporationID);
  if (!office || !flagID) return [];
  const seen = new Map();
  for (const locationID of [office.officeID, office.officeFolderID, office.itemID].map(Number).filter((id) => id > 0)) {
    for (const item of engine.itemStore.listContainerItems(corporationID, locationID, flagID) || []) seen.set(item.itemID, item);
  }
  return [...seen.values()];
}

// A shutdown hook (gameStore.registerShutdownHook: run before the store's
// shutdown flush) that calls flush; a later start replaces the earlier one.
const shutdownHooks = new Map(); // name -> unregister
function flushOnShutdown(gameStore, name, flush, log = null) {
  if (!gameStore || typeof gameStore.registerShutdownHook !== "function") return false;
  try {
    if (shutdownHooks.has(name)) shutdownHooks.get(name)();
    shutdownHooks.set(name, gameStore.registerShutdownHook(name, () => {
      try {
        flush();
      } catch (error) {
        if (log) log.warn(`[${name}] not flushed at shutdown: ${error.message}`);
      }
    }));
    return true;
  } catch (error) {
    if (log) log.warn(`[${name}] shutdown flush not registered: ${error.message}`);
    return false;
  }
}

// Corp economy step 3c: every 30 minutes, the member-pay collect of the
// members whose supply buys took ISK from their wallet since the last pass
// (purchases.sweepSupplies), never a scan of every member (review, N9).
// Returns the timer (unref'd).
function startSupplySweep(purchases, { log = null, everyMs = 30 * 60 * 1000, setIntervalFn = setInterval } = {}) {
  if (!purchases || typeof purchases.sweepSupplies !== "function") return null;
  const timer = setIntervalFn(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.supplySweep", () => {
    Promise.resolve().then(() => purchases.sweepSupplies())
      .catch((error) => { if (log) log.warn(`member payments not collected: ${error.message}`); });
  }), everyMs);
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

// The PI setup fees and changes a member's colonies still have to pay
// (pi/colonies: setupFee of an unpaid colony, pendingChange.fee), so a kit
// purchase leaves that much in its wallet (corp economy step 3a; LU has no PI
// loans). 0 without PI. One member's colonies only (one row read).
function piOpenFeesOf(pi, corporationID, characterID) {
  if (!pi || !pi.colonies || typeof pi.colonies.list !== "function") return 0;
  let open = 0;
  for (const colony of pi.colonies.list(corporationID, characterID) || []) {
    if (!colony) continue;
    if (!colony.setupPaid && colony.setupFee) open += Number(colony.setupFee.total) || 0;
    if (colony.pendingChange && colony.pendingChange.fee) open += Number(colony.pendingChange.fee.total) || 0;
  }
  return open;
}

// V-9: a member's lost hull, when the corp provided it, at its replacement
// value (the catalog price), once per loss (market/costLedger). A hull the
// member brought or bought is the SRP's cost, not the corp's (corp economy
// step 3a: a hull bought from the corp is the member's; playerCorpPurchases
// lossOf). Never throws: a cost not recorded must not stop the loss's
// treasury record or SRP claim.
function recordHullCost({ costLedger, catalog, member, hull, log = null, now = () => Date.now() }) {
  if (!costLedger || !member || !lossOf(hull).corpCost) return false;
  try {
    const good = catalog ? catalog.getGood(Number(hull.typeID) || 0) : null;
    const cost = hullLossCost(member, hull, good && good.priceAnchor, now());
    return cost ? costLedger.record(member.corporationID, cost) : false;
  } catch (error) {
    if (log) log.warn(`[costs] corp=${member.corporationID} lost hull not recorded: ${error.message}`);
    return false;
  }
}

// V-10: products a sale build found squeezed out, noted for the scouts:
// corpID -> Map<typeID, { units, unitCost, stop, atMs }> (stop: what a unit
// must net to be sold; 0 not known), each kept keepMs (two hours). LU: at
// most max types per corp (the oldest out) and maxCorps corps.
function createSqueezedNotes({ now = () => Date.now(), keepMs = 2 * 60 * 60 * 1000, max = 100, maxCorps = 1000 } = {}) {
  const byCorp = new Map();
  function live(corporationID) {
    const noted = byCorp.get(Number(corporationID) || 0);
    if (!noted) return [];
    for (const [typeID, entry] of noted) if (now() - entry.atMs >= keepMs) noted.delete(typeID);
    if (!noted.size) byCorp.delete(Number(corporationID) || 0);
    return [...noted];
  }
  function note(corporationID, line) {
    const corpID = Number(corporationID) || 0;
    const typeID = Number(line && line.typeID) || 0;
    if (!corpID || !typeID || !(Number(line.units) > 0)) return;
    if (!byCorp.has(corpID)) {
      if (byCorp.size >= maxCorps) byCorp.delete(byCorp.keys().next().value);
      byCorp.set(corpID, new Map());
    }
    const noted = byCorp.get(corpID);
    noted.delete(typeID);
    noted.set(typeID, { units: Number(line.units), unitCost: Math.max(0, Number(line.unitCost) || 0), stop: Math.max(0, Number(line.stop) || 0), atMs: now() });
    while (noted.size > max) noted.delete(noted.keys().next().value);
  }
  function forget(corporationID, typeID) {
    const noted = byCorp.get(Number(corporationID) || 0);
    if (noted) noted.delete(Number(typeID));
  }
  return Object.freeze({ forget, live, note, size: () => [...byCorp.values()].reduce((sum, noted) => sum + noted.size, 0) });
}

// A member's ship order's rung: the order's own rung of its ladder, else any
// rung of the corp's ladders with that hull.
function rungForOrder(ladders, member, order) {
  const corporationID = member.corporationID;
  // A branch's second ship (a salvage ship): only that branch's own rung,
  // since its fit is the branch's, not the career's for the same hull.
  if (order.branchID) {
    const branch = typeof ladders.getBranchLadder === "function" ? ladders.getBranchLadder(order.branchID, corporationID) || [] : [];
    return branch.find((rung) => rung.rungID === order.rungID && rung.hullTypeID === order.hullTypeID) || null;
  }
  const own = ladders.getLadder(member.careerRole, corporationID) || [];
  const exact = own.find((rung) => rung.rungID === order.rungID && rung.hullTypeID === order.hullTypeID);
  if (exact) return exact;
  for (const role of [member.careerRole, ...ladders.listCareers()]) {
    const rung = (ladders.getLadder(role, corporationID) || []).find((entry) => entry.hullTypeID === order.hullTypeID);
    if (rung) return rung;
  }
  return null;
}

// The kit taker as the planner's deliveries see it (work queue phase 2, P2-2b):
// a ready ship order's planner row -> the member and the order it stands for.
// kitTakerOf() is null until the kit taker exists (it is built after planning).
function kitDeliveryView(service, kitTakerOf) {
  // listMembers(corporationID) -> the corp's members; the view for one sync
  // reads them once (it was once per kit row, each a copy of every member).
  const viewOver = (listMembers) => {
    const lookup = (corporationID, row) => {
      const taker = kitTakerOf();
      const member = taker ? listMembers(corporationID).find((entry) => entry.characterID === row.characterID) : null;
      // The order the row was planned for: not a newer one for another hull.
      const order = member && member.shipOrder;
      if (!order || (row.typeID && Number(order.hullTypeID) !== Number(row.typeID))) return null;
      return { taker, member, order };
    };
    return {
      officeOf: (corporationID, row) => {
        const found = lookup(corporationID, row);
        return found ? found.taker.kitDeliveryOffice(found.member, found.order) : null;
      },
      requiredOf: (corporationID, row) => {
        const found = lookup(corporationID, row);
        return found ? found.taker.kitLinesOf(found.member, found.order) : [];
      },
      ownAt: (corporationID, row, officeID) => {
        const found = lookup(corporationID, row);
        return found ? found.taker.kitOwnAt(found.member, found.order, officeID) : [];
      },
    };
  };
  return {
    ...viewOver((corporationID) => service.listMembers(corporationID)),
    // The view for one sync of the deliveries: the members read once.
    forSync: (corporationID) => {
      let members = null;
      return viewOver((id) => {
        if (Number(id) !== Number(corporationID)) return service.listMembers(id);
        if (!members) members = service.listMembers(id);
        return members;
      });
    },
  };
}

// The members' open ship orders, for the planner (planned before projects).
function shipOrderReader(service, ladders) {
  return (corporationID) => service.listMembers(corporationID)
    .filter((member) => member.shipOrder && member.shipOrder.hullTypeID)
    .map((member) => ({
      characterID: member.characterID,
      memberName: String(member.pilot && member.pilot.characterName || member.characterID),
      kind: member.shipOrder.kind,
      // No ship in the hangar it can fly (a replacement for a member that
      // has one is not grounded); left out when the service cannot tell.
      ...(typeof service.hasFlyableHull === "function" ? { grounded: !service.hasFlyableHull(member) } : {}),
      placedAtMs: member.shipOrder.placedAtMs,
      rung: rungForOrder(ladders, member, member.shipOrder),
      // A refit: the step the ship is fitted for now; its modules are on hand.
      ...(member.shipOrder.kind === "refit" ? {
        fromRung: (ladders.getLadder(member.careerRole, member.corporationID) || [])
          .find((rung) => rung.rungID === member.shipOrder.fromRungID) || null,
      } : {}),
    }))
    .filter((order) => order.rung);
}

// raw's live market service ("marketProxy"), found through luFleetCore's
// ServiceManager handle; null until core and the service are up.
function marketProxyService() {
  const core = getCore();
  const services = core && core.services;
  if (!services || typeof services.lookup !== "function") return null;
  try {
    return services.lookup("marketProxy") || null;
  } catch (_) {
    return null;
  }
}

// A station's name, else "station <id>".
function stationNameOf(engine, stationID) {
  const record = placesOf(engine).placeByID(Number(stationID) || 0) || null;
  return String((record && (record.stationName || record.itemName || record.name)) || `station ${stationID}`);
}

// A station's region name, for "No buyer for X in The Forge".
function regionNameOf(engine, stationID) {
  const station = placesOf(engine).placeByID(Number(stationID) || 0);
  const system = station ? engine.worldData.getSolarSystemByID(Number(station.solarSystemID) || 0) : null;
  return (station && station.regionName) || (system && system.regionName) || "the HQ region";
}

// isMember for the sale runs: the member is active in that corp now. A
// departed member, one active in another corp, or one not found is not.
function activeMemberOf(store) {
  return (corporationID, memberID) => {
    const member = store.getMember(Number(memberID) || 0);
    return Boolean(member) && member.state === "active" && Number(member.corporationID) === Number(corporationID);
  };
}

// A region's name by its ID: "Exordium". eve.js's solar system rows carry no
// regionName, its station rows do, so the name is read from a station of the
// region: the one given, else the stations of the solar system given. A name
// found once is kept per engine (region names never change). "region <id>"
// when no station of the region is known (never "the HQ region" for another
// region). where: { stationID, solarSystemID } (a number is a solarSystemID).
const REGION_NAMES_BY_ENGINE = new WeakMap();
function regionNameByIDOf(engine, regionID, where = {}) {
  const region = Number(regionID) || 0;
  const { stationID = 0, solarSystemID = 0 } = typeof where === "object" && where !== null ? where : { solarSystemID: where };
  let names = REGION_NAMES_BY_ENGINE.get(engine);
  if (!names) {
    names = new Map();
    REGION_NAMES_BY_ENGINE.set(engine, names);
  }
  if (names.has(region)) return names.get(region);
  const worldData = (engine && engine.worldData) || {};
  // A row of this region with a name: its regionID matches (or it has none).
  const nameOf = (row) => (row && row.regionName && (!Number(row.regionID) || Number(row.regionID) === region) ? String(row.regionName) : "");
  let name = "";
  try {
    name = nameOf(Number(stationID) > 0 ? placesOf(engine).placeByID(Number(stationID)) : null);
    const systemID = Number(solarSystemID) || 0;
    if (!name && systemID && typeof worldData.getSolarSystemByID === "function") name = nameOf(worldData.getSolarSystemByID(systemID));
    if (!name && systemID && typeof worldData.getStationsForSystem === "function") {
      for (const station of worldData.getStationsForSystem(systemID) || []) {
        name = nameOf(station);
        if (name) break;
      }
    }
  } catch (_) {
    name = "";
  }
  if (!name || !region) return `region ${regionID}`;
  names.set(region, name);
  return name;
}

// Step 11a: raw eve.js's own install quote for a manufacturing job at a
// station, as a cost in ISK, or null when none can be had (the board then
// treats the hubs' costs as equal). Asked of an industrialist's stand-in
// session docked at the station; cached for ten minutes per station,
// blueprint type and runs. The quote's total is read from its `cost`,
// `totalCost` or `jobCost` (the field name is not checked against a live
// server).
const QUOTE_CACHE = new Map();
// A quote that fails says why once per distinct message (a silent null hid a ReferenceError in play); bounded.
const QUOTE_WARNED = new Set();
const QUOTE_WARNED_MAX = 50;
const QUOTE_CACHE_MS = 10 * 60 * 1000;
function quoteJobCost({ standIn, readMembers, industry, divisions, walletLayout, corporationID, stationID, blueprintTypeID, runs, blueprintItemID, warn = (line) => log.warn(line) }) {
  // No blueprint there to quote with: nothing is asked, and nothing cached
  // (a later call with a blueprint must still be quoted).
  if (!(Number(blueprintItemID) > 0)) return null;
  const nowMs = Date.now();
  const cacheKey = `${corporationID}:${stationID}:${blueprintTypeID}:${runs}`;
  const hit = QUOTE_CACHE.get(cacheKey);
  if (hit && nowMs - hit.at < QUOTE_CACHE_MS) return hit.cost;
  // Expired quotes are dropped so the cache stays bounded by ten minutes of asks.
  for (const [key, entry] of QUOTE_CACHE) if (nowMs - entry.at >= QUOTE_CACHE_MS) QUOTE_CACHE.delete(key);
  let cost = null;
  try {
    const member = standIn && standIn.available ? (readMembers(corporationID) || []).find((entry) => entry.career === "industrialist") : null;
    if (member) {
      const flags = DIVISION_ROLES.map((role) => divisions.flagFor(corporationID, role)).filter((flag) => flag > 0);
      const standing = standIn.sessionFor(member.memberID, {
        roles: standIn.rolesFor({ industry: true, hangarFlags: flags, walletKey: walletLayout.keyFor(corporationID, "jobFees") }),
        accountKey: walletLayout.keyFor(corporationID, "jobFees"),
        stationID,
      });
      if (standing.success) {
        const session = standing.data.session;
        const locations = industry().resolveFacilityLocations(stationID, corporationID, null, session) || [];
        const locate = (role) => {
          const flagID = divisions.flagFor(corporationID, role);
          const found = locations.find((entry) => Number(entry.flagID) === flagID && Number(entry.ownerID) === corporationID);
          return found ? { itemID: Number(found.itemID) || 0, flagID, ownerID: corporationID } : null;
        };
        const quoted = industry().quoteIndustryJob(session, {
          blueprintID: Number(blueprintItemID),
          blueprintTypeID: Number(blueprintTypeID),
          activityID: 1,
          facilityID: stationID,
          solarSystemID: Number(session.solarsystemid2 || session.solarSystemID) || 0,
          characterID: member.memberID,
          corporationID,
          account: [corporationID, walletLayout.keyFor(corporationID, "jobFees")],
          runs: Number(runs) || 1,
          licensedRuns: Number(runs) || 1,
          materials: {},
          cost: 0,
          tax: 0,
          time: 0,
          inputLocation: locate("industry"),
          outputLocation: locate("assets"),
          productTypeID: 0,
          optionalTypeID: null,
          optionalTypeID2: null,
        });
        const body = (quoted && quoted.quote) || quoted || {};
        const value = Number(body.totalCost ?? body.cost ?? body.jobCost);
        cost = Number.isFinite(value) ? value : null;
      }
    }
  } catch (error) {
    cost = null;
    const why = String((error && error.message) || error).slice(0, 160);
    if (!QUOTE_WARNED.has(why) && QUOTE_WARNED.size < QUOTE_WARNED_MAX) {
      QUOTE_WARNED.add(why);
      warn(`job quote at station ${stationID} failed: ${why}`);
    }
  }
  QUOTE_CACHE.set(cacheKey, { at: nowMs, cost });
  return cost;
}

// Whether the corp's HQ station runs copying (activity 5) and invention
// (activity 8), both of which invention needs, and if not, the nearest NPC
// station in the HQ region that runs both (raw's own facility list).
const ACTIVITY_COPYING = 5;
const ACTIVITY_INVENTION = 8;
// Step 11a: with research centers the lab may be at any research hub
// (researchStationIDs, the hubs other than the HQ); the nearest-station advice
// is still from the HQ.
function inventionLabOf(engine, getCorporationRecord, corporationID, researchStationIDs = []) {
  const industry = game("industryStaticData");
  const corporation = getCorporationRecord(corporationID);
  const stationID = Number(corporation && corporation.stationID) || 0;
  if (!stationID) return null;
  const runsInvention = (facility) => Boolean(facility && facility.activities &&
    [ACTIVITY_COPYING, ACTIVITY_INVENTION].every((activityID) => facility.activities[activityID] || facility.activities[String(activityID)]));
  if (runsInvention(industry.getFacilityPayloadByID(stationID, null))) return { offers: true, nearest: null };
  if (researchStationIDs.some((hubStationID) => runsInvention(industry.getFacilityPayloadByID(hubStationID, null)))) return { offers: true, nearest: null };
  const station = placesOf(engine).placeByID(stationID) || {};
  const fromSystemID = Number(station.solarSystemID) || 0;
  const jumpsTo = (systemID) => {
    if (Number(systemID) === fromSystemID) return 0;
    const count = Number(game("marketTopology").getJumpCount(fromSystemID, Number(systemID)));
    return Number.isFinite(count) && count >= 0 && count < 32767 ? count : Infinity;
  };
  let nearest = null;
  for (const facility of industry.listFacilitiesForSession({ regionid: Number(station.regionID) || 0 }) || []) {
    const facilityID = Number(facility && facility.facilityID) || 0;
    if (!facilityID || facilityID === stationID || !runsInvention(facility)) continue;
    const record = placesOf(engine).placeByID(facilityID);
    if (!record || record.isStructure) continue; // NPC stations only: the corp can rent an office there
    const jumps = jumpsTo(record.solarSystemID);
    if (!nearest || jumps < nearest.jumps || (jumps === nearest.jumps && facilityID < nearest.stationID)) {
      nearest = { stationID: facilityID, name: String(record.stationName || record.itemName || record.name || `station ${facilityID}`), jumps };
    }
  }
  if (nearest && !Number.isFinite(nearest.jumps)) nearest.jumps = null;
  return { offers: false, nearest };
}

// What the member ledger says of PI trips. onTrip(member): a trip holds the
// member (placement keeps its base; asked of the ledger, which is saved, so
// right after a restart too). busy(corporationID, characterID, planetID): it is
// held for that colony, from before its setup fee is paid until its trip closes.
function piHolds(ledger) {
  const holder = (corporationID, characterID) => (ledger ? ledger.holder(corporationID, characterID) : null);
  return {
    onTrip: (member) => (holder(member.corporationID, member.characterID) || {}).kind === "pi",
    busy: (corporationID, characterID, planetID) => (holder(corporationID, characterID) || {}).ref === `pi:${characterID}:${planetID}`,
  };
}

// PI phase 3: the planner's view of planetary industry (lib/pi/piPlanning),
// over eve.js's planet data. Null (with a warning) when eve.js has no PI
// modules; the planner then blocks short PI goods as having no source.
// -> { planning, eveJs, colonies, rates } or null.
function buildPi({ store, centers, basePlacement, repo, table, home = null, realMarket = null, ledger = null }) {
  try {
    const planetRuntimeStore = game("planetRuntimeStore");
    const planetStaticData = game("planetStaticData");
    const eveJs = createPiEveJs({
      planetRuntimeStore,
      planetStaticData,
      planetOrbitalState: optionalGame("planetOrbitalState"),
      planetCostCalculator: optionalGame("planetCostCalculator"),
      walletState: optionalGame("walletState"),
      corpWalletState: optionalGame("corpWalletState"),
      referenceData: optionalGame("referenceData"),
      home,
      walletsDurable: store && typeof store.flushWallets === "function" ? () => store.flushWallets("corp.pi.charge") : null,
    });
    const rates = createPiRates({ eveJs });
    const worldData = optionalGame("worldData");
    const colonies = createPiColonies({
      repo,
      table,
      eveJs,
      rates,
      // The virtual Command Center costs the region's lowest sell order (PI phase 2), else its base price.
      ccSellPrice: realMarket && typeof realMarket.lowestSell === "function" ? (typeID, regionID) => realMarket.lowestSell(typeID, regionID) : null,
      regionOf: (solarSystemID) => {
        const system = worldData && typeof worldData.getSolarSystemByID === "function" ? worldData.getSolarSystemByID(solarSystemID) : null;
        return Number(system && system.regionID) || 0;
      },
      log,
    });
    const planning = createPiPlanning({
      eveJs,
      rates,
      colonies,
      repo,
      table,
      // The PI ship is an industrial: its work area uses the Industrial hull floor.
      floorOf: (corporationID) => {
        const view = centers ? centers.of(corporationID) : null;
        const floor = view && view.floors && view.floors.mining ? view.floors.mining.industrial_command : null;
        return Number.isFinite(floor) ? floor : null;
      },
      workAreaOf: (memberID) => {
        const member = basePlacement ? store.getMember(memberID) : null;
        return member ? basePlacement.workAreaOf(member) : null;
      },
      areaSystems: (area) => (basePlacement && area ? basePlacement.areaSystems(area) : []),
      securityOf: (systemID) => {
        const system = worldData && typeof worldData.getSolarSystemByID === "function" ? worldData.getSolarSystemByID(systemID) : null;
        return system ? Number(system.security) : NaN;
      },
      jumps: jumpCount,
      // A colony whose fee or trip is under way stays where it is (planetPicker).
      busy: piHolds(ledger).busy,
      log,
    });
    // The pickups (lib/pi/piPickups, built in buildCorpWork) use the same colonies and eve.js calls.
    return { planning, eveJs, colonies, rates };
  } catch (error) {
    log.warn(`planetary industry unavailable (${error.message})`);
    return null;
  }
}

function buildPlanning({ payGate = null, engine, store, service, training, ladders, holdProfile = null, getCorporationRecord, settings, standIn = null, corpWallet = null, wallets = null, realMarket = null, ammoUse = null, exploreSettings = null, walletLayout: walletLayoutArg = null, combatMissionSettings = null, centers = null, basePlacement = null, proposals = null, home = null, piFlight = null, ledger: ledgerArg = null, divisions: sharedDivisions = null, kitTakerOf = null, schedule = null, warmPlans = null, pressure = null, costLedger = null, saleGoals = null }) {
  const industry = game("industryStaticData");
  const staticData = createStaticDataAdapter({
    getBlueprintDefinitionByProductTypeID: (typeID) => industry.getBlueprintDefinitionByProductTypeID(typeID),
    listBlueprintDefinitions: () => industry.listBlueprintDefinitions(),
    resolveItemByTypeID: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID),
    // Invention (step 3): decryptor attributes and the encryption skills' list.
    getTypeDogmaAttributes: (typeID) => engine.liveFittingState.getTypeDogmaAttributes(typeID),
    matchesTypeList: (context, listID) => game("typeListAuthority").matchesTypeList(context, listID),
  });
  const industryRuntime = () => game("industryRuntimeState");
  const corpStock = createCorpStock({
    getCorporationRecord,
    getCorporationOffices: (corporationID) => engine.corporationRuntimeState.getCorporationOffices(corporationID),
    listContainerItems: (ownerID, locationID, flagID) => engine.itemStore.listContainerItems(ownerID, locationID, flagID),
    getBlueprintState: (itemID) => industryRuntime().getBlueprintState(itemID),
    listJobsByOwner: (ownerID, includeCompleted) => industryRuntime().listJobsByOwner(ownerID, includeCompleted),
    manufacturingOutputPerRun: staticData.manufacturingOutputPerRun,
    inventionOutputRuns: staticData.inventionOutputRuns,
    // Step 8a: the haul kind of a stack, and the open deliveries whose lines are claimed stock.
    kindOf: (item) => {
      const record = engine.itemTypeRegistry.resolveItemByTypeID(Number(item.typeID)) || {};
      return kindOf({ groupID: Number(record.groupID) || Number(item.groupID) || 0, categoryID: Number(record.categoryID) || Number(item.categoryID) || 0, singleton: item.singleton });
    },
    openDeliveries: (corporationID) => (corpWork && corpWork.centerHauls ? corpWork.centerHauls.open(corporationID) : []),
    // The divisions ship kits are taken from (ships/kitTaker): a ship order's readiness counts only these.
    kitFlags: (corporationID) => [divisions.flagFor(corporationID, "assets"), divisions.flagFor(corporationID, "consumables")],
    // V-3: the trade division is sale-only, not stock for plans (divisions is set below, before any read).
    tradeFlag: (corporationID) => divisions.flagFor(corporationID, "trade"),
    log,
  });
  // Same table as the planner's own state: claimed batches and the HQ
  // hangar division layout (lib/jobs).
  const planningRepo = createTableRepo(engine.gameStore, { table: PLANNING_TABLE });
  // Who is busy with what: the one place every corp work system claims a
  // member before using it (lib/members/memberLedger).
  // One ledger for the whole runtime (the member service, ops and ship pickups
  // register their sources on it); one of its own when none is passed.
  const ledger = ledgerArg || createMemberLedger({ repo: planningRepo, table: PLANNING_TABLE, log });
  const reservations = createReservations({ repo: planningRepo, table: PLANNING_TABLE, ledger, log });
  // A corp with no saved layout has a trade division only when it was
  // created after the first start with the role (jobs/divisions).
  const divisions = sharedDivisions || createDivisions({ getCorporationRecord, repo: planningRepo, table: PLANNING_TABLE, log });
  // Which corp wallet each function pays from (owner order 57); default: the master wallet for all.
  const walletLayout = walletLayoutArg || createWalletLayout({ getCorporationRecord, repo: planningRepo, table: PLANNING_TABLE, log });
  const hqOffice = (corporationID) => hqOfficeOf(engine, getCorporationRecord, corporationID);
  // stationID (step 11b): that station's office instead of the HQ's.
  const listIndustryStacks = (corporationID, stationID = 0) =>
    divisionStacks(engine, getCorporationRecord, corporationID, divisions.flagFor(corporationID, "industry"), stationID);
  const routing = routingFor(engine, centers, getCorporationRecord);
  // Paid from the corp wallet to the member's when a corp job is delivered.
  // The member wallet cap (playerCorpWalletCap): a member at its cap is paid no wage.
  const wages = createWages({ getCorporationRecord, corpWallet, wallets, repo: planningRepo, table: PLANNING_TABLE, log, walletLayout, payGate,
    // W1 (R34 W-a/W-b): the owed-wage record and the member credit are fenced with the bounded #430 wait before the debit / before the record is dropped.
    syncWaitMs: () => require("../persistenceSyncBudget").getSyncWaitMs(),
    flushTable: (tableName, fence) => engine.gameStore.flushTableSync(tableName, fence) });
  // Kits at cost (corp economy step 3a): market values, blueprints and the wages paid per unit built.
  const memberPrices = createMemberPrices({ realMarket, staticData, repo: planningRepo, table: PLANNING_TABLE, log });
  // A plain array of the corporation's goal records (every state).
  const listGoals = (corporationID) => game("corpGoalsState").getGoalsForCorporation(corporationID);
  // The members as listed, for lookups that need no skills (the trader, the
  // industrialist an install is quoted with): readMembers settles every
  // member's training, which is what made those lookups slow.
  const memberIDs = (corporationID) => (service.listMembers(corporationID) || []).map((member) => ({
    memberID: member.characterID, career: member.careerRole, sub: member.subOccupation || null,
  }));
  const readMembers = createMemberReader({ listMembers: (corporationID) => service.listMembers(corporationID), training, ladders });
  // The corp work queue (lib/jobs/workQueue): one per runtime, shared by every
  // producer and consumer; it hands work to the members the ledger calls free.
  // Head starts and rates from the mod's "workQueue" settings (lib/config).
  const queue = createWorkQueue({
    repo: planningRepo, table: PLANNING_TABLE, ledger, members: readMembers, settings: () => settings.workQueue, schedule, log,
    // The Work Queue page's names, without settling every member's training.
    memberName: (memberID) => {
      const member = store.getMember(memberID);
      return member ? String((member.pilot && member.pilot.characterName) || member.name || memberID) : null;
    },
  });
  const refreshMs = Math.max(1, Number(settings.planningRefreshSeconds) || 60) * 1000;
  const listCorporationIDs = () => [...new Set(store.listMembers({}).map((member) => member.corporationID))];
  let worker = null;
  // #623: tells the CEO when corp jobs are blocked for want of ISK in a wallet or of a material (default ON). Reads the
  // worker's recent failures; mails like the blueprint fund does.
  const blockedNotices = createBlockedNotices({
    getCorporationRecord,
    failuresOf: (corporationID) => (worker ? worker.recentFailures(corporationID) : []),
    typeName: (typeID) => (staticData.getType(typeID) || {}).name || `type ${typeID}`,
    send: ({ corporationID, ceoID, title, body }) => engine.mailState.sendMail({
      senderID: corporationID,
      toCharacterIDs: [ceoID],
      title,
      body,
      saveSenderCopy: false,
      statusMask: Number.isInteger(engine.mailState.MAIL_STATUS_MASK_AUTOMATED) ? engine.mailState.MAIL_STATUS_MASK_AUTOMATED : 32
    }),
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  });
  // Named for claimedItemIDs below (both hold stack itemIDs across passes).
  let reprocessor = null;
  let projectProgress = null;
  // The sale runs (regional sales S-4), for the stacks they name (claimedItemIDs)
  // and the Market page (V-11).
  let saleRuns = null;
  let planning = null;
  // Set when the kit (P2-3) and relocation (P2-4) consumers are registered on the queue.
  let kitsOnQueue = false;
  // The corp's trader sells into the real market's buy orders through raw's
  // sell window ("Corp on the real market", phase A). It needs stand-in
  // sessions, the market daemon and raw's market service.
  // A pilot's sales tax at a station (its Accounting), as eve.js charges it;
  // undefined when it cannot be read.
  const pilotTaxOf = (characterID, stationID) => {
    const context = game("marketRules").getMarketContext({ characterID, stationID, session: null });
    const rate = context && context.limits && context.limits.acc !== undefined && context.limits.acc !== null ? Number(context.limits.acc) : NaN;
    return Number.isFinite(rate) ? rate : undefined;
  };
  const salesTaxOf = (characterID, stationID) => pilotTaxOf(characterID, stationID) || 0;
  const trader = standIn && standIn.available && realMarket ? createTrader({
    realMarket,
    standIn,
    marketProxy: () => marketProxyService(),
    taxRateFor: salesTaxOf,
    // The Trader (sub) with the lowest member ID, else the industrialist with
    // the lowest: the same one every pass (sub first, lib/careers/subFirst).
    pickTrader: (corporationID) => bySubFirst((memberIDs(corporationID) || [])
      .filter((member) => member.career === "industrialist")
      .sort((a, b) => Number(a.memberID) - Number(b.memberID)), "trader")[0] || null,
    getCorporationRecord,
    traderRole: BigInt(game("corporationRuntimeState").CORP_ROLE_TRADER),
    // The divisions a sale draws from: the Trade division when it is on, and the Industry division (surplus sales' default).
    log,
    sellFlagsOf: (corporationID) => [...new Set([divisions.flagFor(corporationID, "trade"), divisions.flagFor(corporationID, "industry")].filter((flag) => flag > 0))],
    errorText,
    // V-6: never more of a type in one pass than the curve takes down to the stop.
    pressure,
    regionOf: (stationID) => regionOfStation(stationID),
  }) : null;
  // Step 11a: what each manufacturing station used, the model of a hub's stock on site.
  const industryUse = createIndustryUse({ repo: planningRepo, table: PLANNING_TABLE, log });
  // Regional sales (S-2): the regions the corp has seen in the last day and the
  // best bids there; only seen regions are ever read.
  const marketSight = realMarket ? createMarketSight({ repo: planningRepo, table: PLANNING_TABLE, log }) : null;
  // V-6: the types the corp deals in (held for sale, or a sale job building
  // them), the most valuable first; their bids are read again hourly. Kept a
  // minute (the board asks once per type and region).
  const dealingCache = new Map(); // corpID -> { atMs, types: [typeID] }
  const dealingTypes = (corporationID) => {
    const corpID = Number(corporationID) || 0;
    const cached = dealingCache.get(corpID);
    if (cached && Date.now() - cached.atMs < 60_000) return cached.types;
    const units = new Map();
    for (const line of surplusSales ? surplusSales.dealingIn(corpID) : []) units.set(line.typeID, (units.get(line.typeID) || 0) + line.quantity);
    for (const claim of reservations.list(corpID)) {
      if (claim.kind === "sale" && Number(claim.typeID) > 0) units.set(Number(claim.typeID), (units.get(Number(claim.typeID)) || 0) + (Number(claim.runs) || 1));
    }
    const types = [...units].map(([typeID, quantity]) => ({ typeID, value: quantity * (Number(realMarket.estimate(typeID)) || 0) }))
      .sort((a, b) => b.value - a.value || a.typeID - b.typeID).map((entry) => entry.typeID);
    if (dealingCache.size > 200) dealingCache.clear();
    dealingCache.set(corpID, { atMs: Date.now(), types });
    return types;
  };
  const priceBoard = marketSight ? createPriceBoard({
    realMarket, sight: marketSight, log, pressure,
    isActive: (corporationID, typeID) => dealingTypes(corporationID).includes(Number(typeID)),
  }) : null;
  const regionOfStation = (stationID) => Number((placesOf(engine).placeByID(Number(stationID) || 0) || {}).regionID) || 0;
  let refineEstimator = null;
  const surplusSales = corpWallet && trader ? createSurplusSales({
    ready: startupSettled,
    marketSight,
    priceBoard,
    regionOf: regionOfStation,
    getCorporationRecord,
    corpWallet,
    trader,
    industryFlag: (corporationID) => divisions.flagFor(corporationID, "industry"),
    regionName: (stationID) => regionNameOf(engine, stationID),
    regionNameByID: (regionID, solarSystemID, stationID) => regionNameByIDOf(engine, regionID, { stationID, solarSystemID }),
    // The trade orders' words on the Work Queue page (P2-5).
    stationName: (stationID) => stationNameOf(engine, stationID),
    characterName: (characterID) => { const member = store.getMember(Number(characterID) || 0); return member && member.pilot ? member.pilot.characterName : ""; },
    itemStore: () => engine.itemStore,
    listIndustryStacks,
    getBoard: (corporationID) => (planning ? planning.getBoard(corporationID) : null),
    // Minerals and ice products are what the board keeps; ice is held back
    // while ice products are short, gas is always surplus.
    isMineral: (typeID) => staticData.isMineral(typeID) || staticData.isIceProduct(typeID),
    isIce: (typeID) => isIceOre(staticData, typeID),
    isGas: (typeID) => staticData.isGas(typeID),
    // Moon ore nobody buys is reprocessed when its minerals sell; moon
    // materials sell like ore, above the kept-back share (corp selling v2 V-5).
    isMoonOre: (typeID) => staticData.isMoonOre(typeID),
    isMoonMaterial: (typeID) => staticData.isMoonMaterial(typeID),
    materialsOf: (typeID) => game("reprocessingStaticData").getTypeMaterials(typeID),
    portionOf: (typeID) => (game("reprocessingStaticData").getReprocessingProfile(typeID) || {}).portionSize,
    isOre: (typeID) => Number((staticData.getType(typeID) || {}).categoryID) === 25,
    // Ore or refined (V-7): the share of an ore's minerals the corp's best
    // refiner gets (skills only, at the default station efficiency; eve.js's
    // own quote decides the real yield at the refining), and the trader's tax.
    refineYield: (corporationID, typeID) => {
      refineEstimator = refineEstimator || buildReprocessYield();
      let best = 0;
      for (const member of readMembers(corporationID) || []) {
        // readMembers already settled the member's skills to levels ({ typeID: level }).
        best = Math.max(best, refineEstimator.estimateYield({ skills: member.skills || {}, typeID }));
      }
      return best;
    },
    salesTax: (corporationID) => {
      const member = trader.traderOf(corporationID);
      return member ? salesTaxOf(Number(member.memberID), Number((getCorporationRecord(corporationID) || {}).stationID) || 0) : 0;
    },
    // PI goods are sold only above the planner's stock target (PI phase 4).
    isPi: (typeID) => typeof staticData.isPiGood === "function" && staticData.isPiGood(typeID),
    piTargets: (corporationID) => (planning && typeof planning.piTargets === "function" ? planning.piTargets(corporationID) : null),
    // The stock kept back: the last 7 days of industry use by type, at one
    // station when given, else at every station.
    useLastWeek: (corporationID, stationID = 0) => {
      const total = {};
      const byStation = industryUse.targetsByStation(corporationID) || {};
      for (const lines of stationID ? [byStation[stationID]] : Object.values(byStation)) {
        for (const line of lines || []) total[line.typeID] = (total[line.typeID] || 0) + (Number(line.quantity) || 0);
      }
      return total;
    },
    // Step 11b: the trade hubs, nearest the HQ first.
    tradeHubs: centers ? (corporationID) => routing.ordered(corporationID, "trade", (getCorporationRecord(corporationID) || {}).stationID) : null,
    // Where a sale job's products land: the trade division (V-4); with it off
    // (LU, until the CEO picks one) Industry, Assets and Consumables as before.
    productStacks: (corporationID, stationID = 0) => {
      const trade = divisions.flagFor(corporationID, "trade");
      const flags = trade ? [trade] : [...new Set(["industry", "assets", "consumables"].map((role) => divisions.flagFor(corporationID, role)))];
      return flags.flatMap((flagID) => divisionStacks(engine, getCorporationRecord, corporationID, flagID, stationID));
    },
    tradeFlag: (corporationID) => divisions.flagFor(corporationID, "trade"),
    // V-6: the trade division is offered every pass; each unit sold is the
    // corp's own pressure (lib/market/pressureBook). Off: nothing.
    tradeStacks: (corporationID, stationID = 0) => {
      const trade = divisions.flagFor(corporationID, "trade");
      return trade ? divisionStacks(engine, getCorporationRecord, corporationID, trade, stationID) : [];
    },
    pressure,
    typeName: (typeID) => {
      const type = staticData.getType(typeID);
      return (type && type.name) || `type ${typeID}`;
    },
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  }) : null;
  // Couriers and R&D agents (step 2 phase 7): industrialists haul courier
  // contracts assigned to the corp and run research agents for datacores.
  // Both need stand-in sessions and member wallets; their passes run at the
  // end of the industry worker's.
  // PI phase 3 and 4: the planner's view and the two-day pickups share colonies and eve.js calls.
  const pi = buildPi({ store, centers, basePlacement, repo: planningRepo, table: PLANNING_TABLE, home, realMarket, ledger });
  const corpWork = standIn && standIn.available && wallets
    ? buildCorpWork({ home, pi, piFlight, ladders, engine, getCorporationRecord, centers, standIn, readMembers, holdProfile, setActiveHull: (memberID, hullID, expected) => service.setActiveHull(memberID, hullID, expected), relocateMember: (memberID, stationID, solarSystemID, options) => service.relocateMember(memberID, stationID, solarSystemID, options), recordLoss: (request) => service.recordLoss(request), lastLossOf: (characterID) => { try { const member = store.getMember(Math.trunc(Number(characterID) || 0)); return (member && member.lastLoss) || null; } catch (_) { return null; } }, ledger, wallets, divisions, surplusSales, listIndustryStacks, planningRepo, queue, schedule, planTrip: dangerTripPlan, flightTrip: (request) => (activeCorpFlightComposition ? activeCorpFlightComposition.planTrip(request) : null), heldByOp: (characterID) => (activeCorpFlightComposition ? activeCorpFlightComposition.heldByOp(characterID) : false), getBoard: (corporationID) => (planning ? planning.getBoard(corporationID) : null), typeName: (typeID) => {
      const type = staticData.getType(typeID);
      return (type && type.name) || `type ${typeID}`;
    } })
    : null;
  const hubsOf = (corporationID, role) => industryHubs(centers, corporationID, role);
  // Player structures S3: fuel for the corp's structure centers.
  const structureFuel = centers ? createStructureFuel({ fuel: buildFuel({ engine }), centers, log }) : null;
  const plannerDeliveries = createPlannerDeliveries({
    fuel: structureFuel,
    corpStock,
    centerHauls: corpWork ? corpWork.centerHauls : null,
    hubsOf: centers ? hubsOf : null,
    industryFlag: (corporationID) => divisions.flagFor(corporationID, "industry"),
    industryByStation: (corporationID) => industryUse.targetsByStation(corporationID),
    // Step 11b: goods go where they belong; what surplusSales would sell goes to a trade hub.
    routing: centers ? routing : null,
    isDatacore: (typeID) => staticData.isDatacore(typeID),
    // Moon ore for sale (S-5) goes to the refining hub, from the HQ too.
    reprocessItems: centers && surplusSales ? (corporationID, stationID) => new Set(surplusSales.reprocessForSale(corporationID, () => listIndustryStacks(corporationID, stationID))) : null,
    saleItems: centers && surplusSales ? (corporationID, stationID, stacks) => {
      const hubs = surplusSales.remoteTradeHubs(corporationID);
      if (!hubs.length) return null;
      // At a trade hub: the lines waiting there for a trader (P2-5) stay, not hauled home.
      if (hubs.some((hub) => hub.stationID === stationID)) {
        const waiting = surplusSales.wantedAt(corporationID, stationID);
        return waiting.size ? waiting : null;
      }
      // The stacks are listed only while the wallet is below the floor.
      const items = new Map(surplusSales.surplusAt(corporationID, () => listIndustryStacks(corporationID, stationID), stationID).map((line) => [line.itemID, line.quantity]));
      // Products of sale jobs built here, held for the trade hub: they sit in
      // the trade division (V-4), so only its stacks are matched.
      // With the trade division off they sit where they did before it (any stack).
      const tradeOn = divisions.flagFor(corporationID, "trade") > 0;
      for (const [itemID, quantity] of surplusSales.heldItems(corporationID, stationID, (stacks || []).filter((stack) => !tradeOn || stack.trade))) items.set(itemID, (items.get(itemID) || 0) + quantity);
      return items;
    } : null,
    // Step 8b: supplies per base, decommissioned offices and the Hauler bottleneck.
    centers,
    ammoByStation: ammoUse ? (corporationID) => ammoUse.targetsByStation(corporationID) : null,
    consumablesFlag: (corporationID) => divisions.flagFor(corporationID, "consumables"),
    // Work queue phase 2 (P2-2b): a ready ship order's kit comes together at its hull's office.
    kits: kitTakerOf ? kitDeliveryView(service, kitTakerOf) : null,
    kitFlags: (corporationID) => [divisions.flagFor(corporationID, "assets"), divisions.flagFor(corporationID, "consumables")],
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  });
  // The blueprint fund: ISK above the floor set aside in its own wallet division.
  const blueprintFund = corpWallet && typeof corpWallet.transfer === "function" ? createBlueprintFund({
    getCorporationRecord,
    corpWallet,
    floorOf: (corporationID) => (surplusSales ? surplusSales.floorOf(corporationID) : 0),
    blueprintsToBuy: (corporationID) => (planning ? planning.blueprintsToBuy(corporationID) : null),
    sendMail: ({ corporationID, ceoID, title, body }) => engine.mailState.sendMail({
      senderID: corporationID,
      toCharacterIDs: [ceoID],
      title,
      body,
      saveSenderCopy: false,
      statusMask: Number.isInteger(engine.mailState.MAIL_STATUS_MASK_AUTOMATED) ? engine.mailState.MAIL_STATUS_MASK_AUTOMATED : 32,
    }),
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  }) : null;
  planning = createPlanning({
    pi: pi ? pi.planning : null,
    blueprintFund,
    // Awaited before the plans are worked out in steps: the PI rates (none are cached after a start), then the ore of the mining bases' areas.
    ...(pi || warmPlans ? { beforeRefresh: async (corporationID) => {
      if (pi) await pi.planning.warm(corporationID, () => readMembers(corporationID), pace);
      if (warmPlans) await warmPlans(corporationID);
    } } : {}),
    // Missing blueprints are priced where the CEO would buy them: the HQ's region.
    blueprintPrice: realMarket ? (typeID, corporationID) => realMarket.buyPrice(typeID, (getCorporationRecord(corporationID) || {}).stationID) : null,
    listGoals,
    corpStock,
    deliveries: plannerDeliveries,
    stationName: (stationID) => stationNameOf(engine, stationID),
    staticData,
    readMembers,
    // Invention at the HQ or a research hub, else the nearest laboratory in the HQ region (D1).
    inventionLab: (corporationID) => inventionLabOf(engine, getCorporationRecord, corporationID,
      centers ? hubStationIDs(centers, corporationID, "research") : []),
    // Step 11a: industry hubs, what a station offers, and the job cost there.
    industryHubs: centers ? hubsOf : null,
    stationOffers: (stationID, activityID) => {
      const facility = industry.getFacilityPayloadByID(stationID, null);
      const activities = facility && facility.activities;
      return Boolean(activities && (activities[activityID] || activities[String(activityID)]));
    },
    // Builds from copies (industry blueprints plan): which blueprints a member can copy.
    blueprintDefinition: (blueprintTypeID) => industry.getBlueprintDefinitionByTypeID(blueprintTypeID),
    // eve.js's job speed setting: no batch longer than its 30-day job limit.
    jobTimeFactor: () => game("industryJobSpeed").resolveIndustryJobTimeFactor(),
    jobCost: (corporationID, stationID, blueprintTypeID, runs, blueprintItemID) => quoteJobCost({ standIn, readMembers: memberIDs, industry: industryRuntime, divisions, walletLayout, corporationID, stationID, blueprintTypeID, runs, blueprintItemID }),
    // The default stockpile: the rungs members fly now or reach next.
    listStockpileRungs: createStockpileRungReader({ listMembers: (corporationID) => service.listMembers(corporationID), training, ladders }),
    // Members' ship orders, planned before projects (lib/lu/playerCorpMemberShips).
    listShipOrders: shipOrderReader(service, ladders),
    // V-9: the sale material goals the industry worker raised, planned last.
    listSaleGoals: saleGoals ? (corporationID) => saleGoals.list(corporationID) : null,
    getCorporationRecord,
    // As recruitment mails the CEO: from the corporation, automated.
    sendMail: ({ corporationID, ceoID, title, body }) => engine.mailState.sendMail({
      senderID: corporationID,
      toCharacterIDs: [ceoID],
      title,
      body,
      saveSenderCopy: false,
      statusMask: Number.isInteger(engine.mailState.MAIL_STATUS_MASK_AUTOMATED) ? engine.mailState.MAIL_STATUS_MASK_AUTOMATED : 32,
    }),
    // Same repo as the member store's playerCorpMembers table. gameStore may
    // refuse it (GAMESTORE_PROCESS_OWNERSHIP_VIOLATION); planning then keeps
    // the announced-blocker set in memory only and logs a warning.
    repo: planningRepo,
    reservations,
    divisions,
    walletLayout,
    blockedNotices,
    wages,
    exploreSettings,
    combatMissionSettings,
    centers,
    // Bases by survival (operation centers, step 4a).
    placements: basePlacement,
    proposals,
    onCentersChanged: basePlacement ? (corporationID) => service.relocateCorp(corporationID) : null,
    surplus: surplusSales,
    // The ammo members burn: the last seven days are kept on hand (lib/jobs/ammoUse).
    ammoTargets: ammoUse ? (corporationID) => ammoUse.targets(corporationID) : null,
    jobFailures: (corporationID) => (worker ? worker.recentFailures(corporationID) : []),
    corpWork: corpWork ? (corporationID) => corpWork.describe(corporationID) : null,
    refreshMs,
    listCorporationIDs,
    log,
  });
  // Industrialists work the board through raw's industry (lib/jobs/industryWorker),
  // only with stand-in sessions; without them nobody claims a batch.
  // Item 87 fixR13b: the work trips (built inside the stand-in block below) for the shared loss release.
  let workTripsOut = null;
  if (standIn && standIn.available) {
    // Remote work by skill range (P2-1) and work trips into range (P2-1b):
    // routes between stations, eve.js's range tables, and the stations near a system.
    const stationPlace = (stationID) => placesOf(engine).placeByID(Number(stationID) || 0) || {};
    const systemOfStation = (stationID) => Number(stationPlace(stationID).solarSystemID) || 0;
    const systemsNear = (systemID, radius) => systemsWithinJumps(engine, systemID, radius);
    const stationsOfSystem = (systemID) => engine.worldData.getStationsForSystem(systemID) || [];
    const workRange = createWorkRange({
      jumps: jumpCount,
      systemOf: systemOfStation,
      regionOf: (stationID) => Number(stationPlace(stationID).regionID) || 0,
      industryConstants: optionalGame("industryConstants"),
      systemsWithin: systemsNear,
      stationsInSystem: stationsOfSystem,
    });
    // A member out of range flies to a station within range, does the work
    // there and flies home (lib/members/workTrips); one producer of the corp
    // pass, before the dispatcher.
    const workTrips = createWorkTrips({
      repo: planningRepo,
      table: PLANNING_TABLE,
      ledger,
      startMove: (characterID, target, options) => service.startMove(characterID, target, options),
      whereIs: (characterID) => {
        const member = store.getMember(Number(characterID) || 0);
        if (!member || member.state !== "active") return null;
        return { docked: !(member.movement && member.movement.kind), stationID: Number(member.homeStationID) || 0 };
      },
      jumpsBetween: (fromStationID, toStationID) => workRange.jumpsBetween(fromStationID, toStationID),
      systemOf: systemOfStation,
      // A member landing at a trip's stop has seen that station's region.
      onArrive: marketSight ? (corporationID, memberID, stationID) => marketSight.see(corporationID, regionOfStation(stationID)) : null,
      log,
    });
    // Ship kits on the work queue (P2-3): each ready order whose kit is whole
    // at one office is a `kit:<characterID>` order for its member; the
    // dispatcher has it take the kit at the hub, or start its pickup trip.
    const kitWork = service && typeof service.kitOrders === "function" ? registerKitWork(queue, service) : null;
    // Relocations on the work queue (P2-4): each docked member whose base
    // moved is a `relocate:<characterID>` order; the dispatcher sets it off
    // and holds it until it lands.
    const relocationWork = service && typeof service.relocationOrders === "function" ? registerRelocationWork(queue, service) : null;
    kitsOnQueue = Boolean(kitWork && relocationWork);
    // Step 11a: a member's base station (the HQ when it has none placed).
    const baseStationOf = centers && basePlacement ? (corporationID, row) => {
      const member = store.getMember(row.memberID);
      const base = member ? basePlacement.baseOf(member) : null;
      return Number(base && base.stationID) || Number((getCorporationRecord(corporationID) || {}).stationID) || 0;
    } : null;
    // The trader on the work queue (P2-5): each hub with a line a bid would
    // buy is a `trade:<hubStationID>` order; a trader or industrialist within
    // Marketing range of it sells from its base, else one flies into range.
    // Every pass, the region of each member's station and of its base is seen
    // (any career); runs before the trader's producer.
    const sightWork = marketSight ? createSightWork({
      sight: marketSight,
      listMembers: (corporationID) => store.listMembers({ corporationID }),
      // The base from the listed row itself: no store lookup per member.
      baseOf: centers && basePlacement ? (corporationID, row) => {
        const base = basePlacement.baseOf(row);
        return Number(base && base.stationID) || Number((getCorporationRecord(corporationID) || {}).stationID) || 0;
      } : null,
      regionOf: regionOfStation,
    }) : null;
    workTripsOut = workTrips;
    const tradeWork = surplusSales ? registerTradeWork(queue, surplusSales, { workRange, workTrips, ledger, baseStationOf }) : null;
    // Scout trips (regional sales S-3): unsold surplus worth a look sends a
    // member, an explorer first, to the closest station of the nearest region
    // the corp does not see; runs after the trader's producer (its blocked lines).
    // The sale runs' route, once built below: scouts judge a region by what a run would net there.
    let saleRouteOf = null;
    // V-10: re-pointed. The goods: the trade division's lines no seen region
    // buys at a profit (surplusSales.unsoldLines, the pressured-out ones
    // included) and the buildable products the sale builds found squeezed out
    // (createSqueezedNotes, kept two hours: the next batch their inputs would make,
    // a bid must reach their stop, the unit cost at the stance's margin, after tax). Worth: the next batch sold
    // into a fresh curve at the type's anchor estimate (the median anchor of
    // the seen markets, else the last 30-day average known, else nothing),
    // less tax, the haul and the unit cost.
    let marketsOf = () => [];
    const squeezedProducts = createSqueezedNotes();
    const scoutTax = (corporationID) => {
      const member = trader ? trader.traderOf(corporationID) : null;
      const memberID = Number(member && (member.memberID || member.characterID)) || 0;
      return memberID ? salesTaxOf(memberID, Number((getCorporationRecord(corporationID) || {}).stationID) || 0) : null;
    };
    const scoutWork = surplusSales && marketSight ? registerScoutWork(queue, createScoutWork({
      sight: marketSight,
      board: priceBoard,
      unsold: (corporationID) => {
        const lines = surplusSales.unsoldLines(corporationID);
        const known = scoutTax(corporationID);
        // Number(null) is 0: an unknown tax takes the default, as scoutWork's does.
        const tax = known === null || known === undefined ? NaN : Number(known);
        const keep = 1 - (Number.isFinite(tax) && tax >= 0 && tax < 1 ? tax : 0.08);
        const have = new Set(lines.map((line) => line.typeID));
        for (const [typeID, entry] of squeezedProducts.live(corporationID)) {
          if (!have.has(typeID)) lines.push({ typeID, quantity: entry.units, minPrice: (entry.stop || entry.unitCost) / keep, unitCost: entry.unitCost });
        }
        return lines;
      },
      anchorOf: (corporationID, typeID) => {
        const anchors = marketsOf(corporationID, typeID).map((market) => Number(market.anchor)).filter((anchor) => anchor > 0).sort((a, b) => a - b);
        if (anchors.length) return anchors[Math.floor((anchors.length - 1) / 2)];
        const average = Number(realMarket.averageSeen(typeID));
        return average > 0 ? average : null;
      },
      taxRate: scoutTax,
      haulFor: (corporationID, typeID, jumps) => (saleRouteOf ? saleRouteOf.haulFor(corporationID, typeID, jumps) : 0),
      // A unit's net on a run to that region: the bid less tax and the haul (null: no route yet).
      unitNet: (corporationID, typeID, price, jumps) => (saleRouteOf ? saleRouteOf.unitNet(corporationID, typeID, price, jumps) : null),
      hqStationOf: (corporationID) => Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
      regionOf: regionOfStation,
      systemOf: systemOfStation,
      systemsWithin: systemsNear,
      stationsInSystem: stationsOfSystem,
      jumpsBetween: (fromStationID, toStationID) => workRange.jumpsBetween(fromStationID, toStationID),
      baseStationOf,
      workTrips,
      regionName: (regionID, stationID) => regionNameByIDOf(engine, regionID, { stationID, solarSystemID: systemOfStation(stationID) }),
      repo: planningRepo,
      table: PLANNING_TABLE,
      log,
    })) : null;
    // Sale runs (regional sales S-4): a line another seen region buys better,
    // after the haul, is carried there by an industrialist (a Trader first)
    // and sold as the pilot; the ISK goes to the corp, the rest comes back.
    // Runs after the trader's producer (its tagged lines), before the scout's.
    // Its route (saleRouteOf, above) also prices the seen regions for sale jobs (V-8).
    const saleRunWork = surplusSales && priceBoard && wallets ? (() => {
      // The member's biggest cargo hold among its ships, at its skills.
      const cargoOf = (corporationID, member) => {
        if (!holdProfile || typeof holdProfile.holdsOf !== "function") return 0;
        const levels = new Map(Object.entries((member && member.skills) || {}).map(([typeID, level]) => [Number(typeID), Number(level) || 0]));
        let best = 0;
        for (const hull of (member && member.hulls) || []) {
          for (const held of holdProfile.holdsOf(Number(hull.typeID), levels) || []) {
            if (Number(held.flagID) === CARGO_FLAG) best = Math.max(best, Number(held.m3) || 0);
          }
        }
        return best;
      };
      const saleRoute = createSaleRoute({
        board: priceBoard,
        regionOf: regionOfStation,
        systemOf: systemOfStation,
        systemsWithin: systemsNear,
        stationsInSystem: stationsOfSystem,
        volumeOf: (typeID) => Number((engine.itemTypeRegistry.resolveItemByTypeID(Number(typeID)) || {}).volume) || 0,
        // The corp's trader's tax (the one the window quotes with).
        taxRate: (corporationID) => {
          const member = trader.traderOf(corporationID);
          return member ? salesTaxOf(Number(member.memberID), Number((getCorporationRecord(corporationID) || {}).stationID) || 0) : undefined;
        },
        // The biggest cargo among the industrialists who could fly a run.
        cargoM3: (corporationID) => Math.max(0, ...(readMembers(corporationID) || [])
          .filter((member) => member.career === "industrialist").map((member) => cargoOf(corporationID, member))),
        // V-6: regions weighed by the curve after the corp's own sales, not the top bid.
        pressure,
        // V-9: how far the corp's sale runs fly, by its market stance.
        runJumps: (corporationID) => runJumpsOf(surplusSales.stanceOf(corporationID)),
        log,
      });
      saleRouteOf = saleRoute;
      const runs = createSaleRuns({
        ready: startupSettled,
        sales: surplusSales,
        goods: buildSaleRunGoods({ engine, standIn, home }),
        // A member kicked or gone mid-run has no session: its goods go back without one.
        isMember: activeMemberOf(store),
        wallets,
        corpWallet,
        workTrips,
        cargoOf,
        // Every member, free or not: a line is tagged only for a run some pilot could fly.
        members: readMembers,
        taxRate: pilotTaxOf,
        jumpsBetween: (fromStationID, toStationID) => workRange.jumpsBetween(fromStationID, toStationID),
        baseStationOf,
        hqStationOf: (corporationID) => Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
        typeName: (typeID) => (staticData.getType(typeID) || {}).name,
        stationName: (stationID) => stationNameOf(engine, stationID),
        regionName: (regionID, stationID) => regionNameByIDOf(engine, regionID, { stationID, solarSystemID: systemOfStation(stationID) }),
        // A run that could not sell all it carried: the board reads that
        // region's bid again instead of trusting its day-old read.
        onBidGone: (regionID, typeID) => priceBoard.forget(regionID, typeID),
        // V-6: what a run sold pushes that region's bid down.
        onSold: pressure ? (sale) => pressure.record(sale) : null,
        // The station's best bid just before a sale that takes the units sold
        // (minimum volume no more than that): what a fill can pay at most (the proceeds' cap).
        topBid: async (typeID, stationID, quantity) => bestBidFor(await realMarket.bidsFor(typeID, stationID), quantity),
        repo: planningRepo,
        table: PLANNING_TABLE,
        log,
      });
      surplusSales.useSaleRuns({
        route: saleRoute,
        holdLine: (typeID) => realMarket.historyLow(typeID),
        pendingValue: (corporationID) => runs.pendingValue(corporationID),
        carried: (corporationID, stationID) => runs.inFlight(corporationID, stationID),
        flyable: (corporationID, lines) => runs.flyable(corporationID, lines),
        carriedUnits: (corporationID, typeID) => runs.carriedUnits(corporationID, typeID),
        taking: (corporationID) => runs.taking(corporationID),
      });
      saleRuns = runs;
      return registerSaleRuns(queue, runs);
    })() : null;
    // Where a corp's sale-job products are sold: its trade hubs when one is
    // away from the HQ, else the HQ.
    const saleStations = (corporationID) => {
      const hubs = surplusSales.remoteTradeHubs(corporationID);
      return hubs.length ? hubs.map((hub) => hub.stationID)
        : [Number((getCorporationRecord(corporationID) || {}).stationID) || 0];
    };
    // V-8: the markets a product meets, on the pressure curve
    // (lib/market/saleDemand stationMarkets): each sale station's bids, a trade
    // hub away from the HQ less the haul there from the HQ, and every other
    // seen region with a bid (lib/market/saleRoute markets, less the haul from
    // the HQ).
    marketsOf = (corporationID, typeID) => {
      const hq = Number((getCorporationRecord(corporationID) || {}).stationID) || 0;
      return stationMarkets({
        typeID,
        hqStationID: hq,
        stations: saleStations(corporationID),
        regionOf: regionOfStation,
        bidsAt: (type, stationID) => realMarket.bidsAt(type, stationID),
        curve: pressure ? (where, bid) => pressure.curve(where, bid) : null,
        jumpsBetween: (fromStationID, toStationID) => workRange.jumpsBetween(fromStationID, toStationID),
        // Without the sale route (no price board or wallets) a hub's haul is not known.
        haulFor: (type, jumps) => (saleRouteOf ? saleRouteOf.haulFor(corporationID, type, jumps) : null),
        regionMarkets: () => (saleRouteOf ? saleRouteOf.markets(corporationID, { typeID, fromStationID: hq }) : []),
      });
    };
    worker = createIndustryWorker({
      walletLayout,
      // A member holding anything in the ledger takes no batch.
      ledger,
      // Offline members, or ones on a break, get no filler and no new work.
      schedule,
      // The runtime's work queue: the worker publishes the plan's work and
      // runs the one dispatcher pass for every type of corp work.
      queue,
      describeOtherWork: (corporationID, memberID) => workTrips.describeMember(corporationID, memberID) || (corpWork ? corpWork.couriers.describeMember(corporationID, memberID) || corpWork.centerHauls.describeMember(corporationID, memberID) || (corpWork.piPickups ? corpWork.piPickups.describeMember(corporationID, memberID) : null) : null),
      // Couriers, center deliveries, PI pickups and work trips advance and publish before the dispatcher's pass.
      producers: [...(sightWork ? [sightWork] : []), ...(corpWork ? corpWork.producers : []), workTrips, ...(tradeWork ? [tradeWork] : []), ...(saleRunWork ? [saleRunWork] : []), ...(scoutWork ? [scoutWork] : []), ...(kitWork ? [kitWork] : []), ...(relocationWork ? [relocationWork] : [])],
      workTrips,
      workRange,
      // The PI colony changes and the research agents run after it.
      afterDispatch: [...(corpWork ? corpWork.afterDispatch : []), { tick: (corporationID) => blockedNotices.refresh(corporationID) }],
      planning,
      reservations,
      divisions,
      standIn,
      readMembers,
      staticData,
      industry: industryRuntime,
      // Step 11a: members claim at their base station; installed jobs record their use.
      baseStationOf,
      // V-9: wages and install fees go into the cost ledger.
      costLedger,
      hqStationOf: (corporationID) => Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
      industryUse,
      // Remote work by skill range (P2-1): the range is workRange above;
      // eve.js's industry skill cache is stale for members.
      clearIndustryRangeCache: () => game("industryRestrictions").clearIndustryRestrictionCaches(),
      // Research and copying: the blueprint's activities and what the HQ offers.
      blueprintDefinition: (blueprintTypeID) => industry.getBlueprintDefinitionByTypeID(blueprintTypeID),
      facility: (facilityID, session) => industry.getFacilityPayloadByID(facilityID, session),
      // Step 11b: ore is reprocessed at the refining hubs (the HQ when none is set).
      refiningHubs: centers ? (corporationID) => industryHubs(centers, corporationID, "refining") : null,
      reprocessor: reprocessor = createReprocessForJobs({
        reprocessing: () => game("reprocessingRuntime"),
        listItems: (ownerID, locationID, flagID) => engine.itemStore.listContainerItems(ownerID, locationID, flagID),
        findItem: (itemID) => engine.itemStore.findItemById(itemID),
        // Ice reprocesses into ice products as ore does into minerals.
        isMineral: (typeID) => staticData.isMineral(typeID) || staticData.isIceProduct(typeID),
        // The corp pays the reprocessing tax eve.js debits from the member.
        tax: corpWallet && wallets ? createReprocessTax({ corpWallet, wallets, costLedger, walletLayout, log }) : null,
        balanceOf: wallets ? (memberID) => wallets.getBalance(memberID) : null,
        // The member wallet cap: a member at its cap pays the tax itself.
        payGate,
        // Reprocessing on the queue (R-2): the member whose quote wastes least
        // does it; waste is priced at eve.js's adjusted average prices.
        adjustedPrice: (typeID) => Number(game("reprocessingStaticData").getAdjustedAveragePrice(typeID)) || 0,
        // Surplus moon ore nobody buys, whose minerals sell (S-5).
        forSale: surplusSales ? (corporationID, stacks) => surplusSales.reprocessForSale(corporationID, stacks) : null,
        saleActive: surplusSales ? (corporationID) => surplusSales.reprocessesForSale(corporationID) : null,
        repo: planningRepo,
        table: PLANNING_TABLE,
        log,
      }),
      // Corporation Projects progress through the server's own project code
      // (corpGoalsState, corpGoalDeliveries, corpGoalNotices, corpGoalFunding).
      projectProgress: projectProgress = createProjectProgress({
        manufacturedEvidence: (jobID) => industryRuntime().getManufacturingDeliveryEvidence(jobID),
        goals: () => game("corpGoalsState"),
        notices: () => game("corpGoalNotices"),
        deliveries: () => game("corpGoalDeliveries"),
        funding: () => game("corpGoalFunding"),
        itemStore: () => engine.itemStore,
        listProjectGoals: (corporationID) => listProjectGoals({ listGoals, corporationID }),
        getOffice: hqOffice,
        // Not the trade division (V-3): sale goods never go to a project.
        divisionFlags: (corporationID) => DIVISION_FLAGS.filter((flagID) => flagID !== divisions.flagFor(corporationID, "trade")),
        repo: planningRepo,
        table: PLANNING_TABLE,
        log,
      }),
      wages,
      // Corp economy step 3a: each manufacturing job's wage per unit, for kit prices.
      buildWages: memberPrices,
      // Below the CEO's wallet floor the corp sells surplus ore and minerals.
      surplus: surplusSales,
      // With no plan job, free industrialists build for sale from what the
      // board does not need; the products are sold on delivery.
      saleJobs: surplusSales ? {
        industryStock: (corporationID) => {
          const stock = {};
          for (const item of listIndustryStacks(corporationID)) {
            if (Number(item.singleton) === 1) continue;
            const typeID = Number(item.typeID) || 0;
            stock[typeID] = (stock[typeID] || 0) + (Number(item.stacksize !== undefined ? item.stacksize : item.quantity) || 0);
          }
          return stock;
        },
        // V-3, V-8: units in the trade division (at the trade hubs and the
        // HQ), on sale lines and runs under way and held for a hub, each
        // counted once (surplusSales.saleUnits), counted as product on hand so
        // saleFor does not overbuild; never as inputs.
        tradeStock: (corporationID) => surplusSales.saleUnits(corporationID),
        // What inputs are worth: the best bid the trader last saw, else the catalog price.
        price: (typeID) => realMarket.estimate(typeID),
        // The bids seen in the last 24 h where this corp sells, best first
        // (realMarket.bidBook): a product is built only as far as these would
        // buy it. Its remembered 30-day hold line counts only for goods of
        // unknown cost.
        bidBook: (corporationID, typeID) => realMarket.bidBook(typeID, saleStations(corporationID)),
        // V-8: where a product sells, on the pressure curve
        // (lib/market/saleDemand stationMarkets): each sale station's bids, a
        // trade hub away from the HQ less the haul there from the HQ, and
        // every other seen region with a bid (lib/market/saleRoute markets,
        // less the haul from the HQ), with the 30-day hold line (null: not
        // known yet).
        markets: (corporationID, typeID) => {
          const markets = marketsOf(corporationID, typeID);
          return markets.length ? { holdBelow: realMarket.holdLine(typeID), markets } : null;
        },
        // The stop the trader would hold the units to, by the corp's stance:
        // nothing is built that would then be held.
        stop: (corporationID, typeID, units) => surplusSales.saleStop(corporationID, typeID, units),
        // V-10: a product no curve seen would pay its inputs and fee back is
        // noted for the scouts (squeezedProducts).
        squeezed: (corporationID, line) => squeezedProducts.note(corporationID, line),
        unsqueezed: (corporationID, typeID) => squeezedProducts.forget(corporationID, typeID),
        // V-8: eve.js's own install fee for one run of the blueprint at the HQ
        // (cached ten minutes); null when it cannot be quoted.
        installFee: (corporationID, blueprint) => quoteJobCost({
          standIn, readMembers, industry: industryRuntime, divisions, walletLayout, corporationID,
          stationID: Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
          blueprintTypeID: blueprint.typeID, runs: 1, blueprintItemID: blueprint.itemID,
        }),
        // The sales tax of the corp's trader at its sale stations (the highest,
        // as the bids are merged across them); null with no trader, so nothing
        // is built for sale that nobody could sell.
        taxRate: (corporationID) => {
          const member = trader ? trader.traderOf(corporationID) : null;
          const memberID = Number(member && (member.memberID || member.characterID)) || 0;
          if (!memberID) return null;
          return Math.max(0, Math.min(1, Math.max(0, ...saleStations(corporationID).map((stationID) => Number(salesTaxOf(memberID, stationID)) || 0))));
        },
        // Reads bids for the candidate products where this corp sells (at most
        // 20 daemon calls a pass; types seen or tried lately there are skipped).
        // V-6: the types the corp deals in go first, the most valuable first,
        // and are read again after an hour.
        // V-8: the candidates' products are put on the price board too (its
        // own budget, a read a day per region), and a product bid for in a
        // seen region learns its hold line even with no bid at home.
        learnBids: (corporationID, productTypeIDs) => {
          if (priceBoard && productTypeIDs.length) {
            Promise.resolve(priceBoard.refresh(corporationID, productTypeIDs)).catch((error) => log.warn(`[jobs] corp=${corporationID} price board: ${error.message}`));
          }
          const holdFor = priceBoard ? productTypeIDs.filter((typeID) => priceBoard.best(corporationID, typeID).length > 0) : [];
          return realMarket.learnBids(productTypeIDs, saleStations(corporationID), 20, { active: dealingTypes(corporationID), holdFor });
        },
        // With a trade center the products are sold from the trade hubs' offices (step 11b).
        stacksFor: (corporationID, role) => {
          const hubs = surplusSales.remoteTradeHubs(corporationID);
          if (!hubs.length) return divisionStacks(engine, getCorporationRecord, corporationID, divisions.flagFor(corporationID, role));
          return hubs.flatMap((hub) => divisionStacks(engine, getCorporationRecord, corporationID, divisions.flagFor(corporationID, role), hub.isHQ ? 0 : hub.stationID)
            .map((item) => ({ ...item, stationID: hub.stationID })));
        },
        sellProducts: (request) => surplusSales.sellProducts(request),
        reserve: (corporationID, stock, board) => surplusSales.reserveByType(corporationID, stock, board),
        // V-9: sale material goals, raised while the sale pipeline's expected
        // profit is under the corp's own 7-day costs (the cost ledger, the
        // sale pipeline's left out) times the stance's ambition; a unit in the
        // trade division is valued at its recorded cost.
        goals: saleGoals,
        goalTarget: (corporationID) => (costLedger ? Math.max(0, costLedger.totals(corporationID).other) * ambitionOf(surplusSales.stanceOf(corporationID)) : 0),
        unitCost: (corporationID, typeID) => surplusSales.costOf(corporationID, typeID),
      } : null,
      intervalMs: refreshMs,
      listCorporationIDs,
      log,
    });
  }
  // The Money > Market page's data (V-11).
  const marketPage = worker && surplusSales ? createMarketPage({
    surplus: surplusSales,
    runs: { listRuns: (corporationID) => (saleRuns ? saleRuns.listRuns(corporationID) : []) },
    costs: costLedger || { totals: () => ({ other: 0, total: 0 }) },
    pressure,
    board: (corporationID) => worker.saleBoard(corporationID),
    stationName: (stationID) => stationNameOf(engine, stationID),
    regionName: (regionID, stationID) => regionNameByIDOf(engine, regionID, { stationID, solarSystemID: Number((placesOf(engine).placeByID(Number(stationID) || 0) || {}).solarSystemID) || 0 }),
    regionOf: (stationID) => Number((placesOf(engine).placeByID(Number(stationID) || 0) || {}).regionID) || 0,
    hqOf: (corporationID) => Number((getCorporationRecord(corporationID) || {}).stationID) || 0,
    typeName: (typeID) => (staticData.getType(typeID) || {}).name || `type ${typeID}`,
  }) : null;
  const claimedItemIDs = claimedItemIDsOf({ corpWork, surplusSales, saleRuns, reprocessor, ammoUse, projectProgress, kitTakerOf });
  // The wallet cap's pay paths for a live check's dev eval (playerCorpWalletCap getActivePayGate).
  addActivePayPaths({ wages, reprocessor });
  return { planning, worker, divisions, corpWork, pi, queue, kitsOnQueue, claimedItemIDs, memberPrices, marketPage, workTrips: workTripsOut };
}

// The corp-office stacks open corp work names by itemID and reads again on
// a later pass, after a restart or across an await: a drop's Stack All
// (playerCorpHome.dropToHangar) never merges them, neither away nor into.
// Throws when a source cannot be read, so the drop does not stack at all.
function claimedItemIDsOf({ corpWork = null, surplusSales = null, saleRuns = null, reprocessor = null, ammoUse = null, projectProgress = null, kitTakerOf = null } = {}) {
  return (corporationID) => {
    const corpID = Number(corporationID) || 0;
    const ids = new Set();
    const add = (itemID) => {
      const id = Math.trunc(Number(itemID) || 0);
      if (id > 0) ids.add(id);
    };
    // Center hauls: a line's stack until it is moved.
    if (corpWork && corpWork.centerHauls) {
      for (const delivery of corpWork.centerHauls.open(corpID)) {
        const moved = delivery.moved || {};
        for (const line of delivery.carried || delivery.lines || []) if (!moved[line.itemID]) add(line.itemID);
      }
    }
    // PI pickups: input stacks planned and not yet consumed.
    if (corpWork && corpWork.piPickups) for (const id of corpWork.piPickups.drawnItemIDs(corpID)) add(id);
    // Sales not done: a sending line reads the stack's drop as what was sold.
    if (surplusSales) for (const id of surplusSales.claimedItemIDs(corpID)) add(id);
    // Sale runs: stacks planned or being taken from the office, and goods
    // being handed back. A "carrying" line is left out: its stack is the
    // member's own, in its hangar, not in an office division. Read strictly
    // (a store that cannot be read throws, so nothing is stacked).
    if (saleRuns) for (const id of saleRuns.claimedItemIDs(corpID)) add(id);
    // Reprocessing: the intent's stacks are matched by their exact quantity.
    if (reprocessor) {
      const intent = reprocessor.pending(corpID);
      for (const id of (intent && intent.itemIDs) || []) add(id);
    }
    // Ammo loads planned and not yet drawn; project deliveries a restart cut off.
    if (ammoUse && typeof ammoUse.claimedItemIDs === "function") for (const id of ammoUse.claimedItemIDs(corpID)) add(id);
    if (projectProgress) for (const id of projectProgress.claimedItemIDs(corpID)) add(id);
    // A kit being taken or a refit under way: the office stacks it read, held across its awaits.
    const taker = typeof kitTakerOf === "function" ? kitTakerOf() : null;
    if (taker && typeof taker.heldItemIDs === "function") for (const id of taker.heldItemIDs(corpID)) add(id);
    return ids;
  };
}

// dropToHangar's records (playerCorpHome): one row per keyed drop, in a table
// of its own so a flush before a merge stays small.
const HANGAR_DROPS_TABLE = "playerCorpHangarDrops";

// eve.js's invBrokerItemCustody.mergeStacks, or null on an eve.js without it
// (the drop then merges through itemStore.mergeItemStacks).
function invBrokerMerge() {
  const custody = optionalGame("invBrokerItemCustody");
  return custody && typeof custody.mergeStacks === "function" ? (command) => custody.mergeStacks(command) : null;
}

// One stack moved into a corp office division as the corp's, keyed
// (playerCorpHome.dropToHangar), for center hauls and research hand-ins: the
// drop key is the work's own key, the eve.js receipt key "playerCorp:<key>"
// as these moves always used, so one saved before the upgrade still replays.
function keyedDropInto(home) {
  return (corporationID, officeID, flagID, key, { itemID, quantity }) => (home && typeof home.dropToHangar === "function"
    ? home.dropToHangar({ corporationID, officeID, flagID, key, items: [{ itemID, quantity, receiptKey: `playerCorp:${key}` }] })
    : { success: false, errorMsg: "PLAYER_CORP_HANGAR_UNAVAILABLE" });
}

// FILETIME (100 ns since 1601, as raw stores contract dates) -> ms since 1970.
function fileTimeToMs(value) {
  try {
    return Number((BigInt(String(value)) - 116444736000000000n) / 10000n);
  } catch (_) {
    return NaN;
  }
}

// Packaged volume (m3) of a ship by group, for a type whose record has none
// (standard EVE repackaged volumes).
const PACKAGED_SHIP_VOLUME = Object.freeze({
  // Frigates: 2,500.
  25: 2500, 237: 2500, 324: 2500, 830: 2500, 831: 2500, 834: 2500, 893: 2500, 1283: 2500, 1527: 2500,
  // Destroyers: 5,000. Strategic cruisers also package to 5,000.
  420: 5000, 541: 5000, 1305: 5000, 1534: 5000, 963: 5000,
  // Cruisers: 10,000.
  26: 10000, 358: 10000, 832: 10000, 833: 10000, 894: 10000, 906: 10000, 1972: 10000,
  // Battlecruisers: 15,000.
  419: 15000, 540: 15000, 1201: 15000,
  // Battleships: 50,000.
  27: 50000, 898: 50000, 900: 50000,
  // Industrials: 20,000. Mining barges and exhumers: 3,750.
  28: 20000, 380: 20000, 1202: 20000, 463: 3750, 543: 3750,
  // Industrial command ship 500,000; freighters 1,000,000. Shuttle and capsule 500.
  941: 500000, 513: 1000000, 902: 1000000, 31: 500, 29: 500,
});

// lib/jobs/couriers and lib/jobs/research wired to raw eve.js: contracts,
// research agents, keyed item moves and the member wallets.
// 73c: the sink both presence polls call for a drawn corp hull destroyed on
// grid (a wreck was seen). It claims the wreck for the member and corp now (the
// scene exists only then) and writes one durable marker through the module that
// owns the trip or window; it never books a loss itself, so the trip's own
// settle is the only booker and its own key the only one.
function buildMemberHullKilled({ claim = null, memberWrecks = null, couriersOf = () => null,
  centerHaulsOf = () => null, simulationOf = () => null, log = null } = {}) {
  return function memberHullKilled(loss = {}) {
    try {
      const characterID = Math.trunc(Number(loss.characterID) || 0);
      const corporationID = Math.trunc(Number(loss.corporationID) || 0);
      const trip = loss.trip || null;
      if (loss.wreck && claim) {
        claim({ memberWrecks, op: { opID: String((trip && trip.key) || "member-hull"), corporationID },
          wreck: loss.wreck, characterID, scene: loss.scene, log });
      }
      const atMs = Date.now();
      let marked = null;
      if (trip) {
        const couriers = couriersOf();
        const centerHauls = centerHaulsOf();
        if (trip.kind === "courier" && couriers) {
          marked = couriers.markLost(trip.corporationID || corporationID, trip.key, { atMs, systemID: loss.systemID });
        } else if (trip.kind === "haul" && centerHauls) {
          marked = centerHauls.markLost(trip.corporationID || corporationID, trip.key, { atMs, systemID: loss.systemID });
        }
      } else {
        const simulation = simulationOf();
        if (simulation) marked = simulation.markHullLost(characterID, { atMs, systemID: loss.systemID, shipTypeID: loss.shipTypeID });
      }
      if (marked && marked.success === false && log) {
        log.warn(`[PlayerCorpPresence] killed hull of ${characterID} not marked lost: ${marked.errorMsg || "unknown"}`);
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpPresence] killed hull not settled: ${error.message}`);
    }
  };
}

// 73c: removes `quantity` of a lost haul's cargo from an office stack (the
// whole stack when the loss takes all of it). Never throws; a gone item is a
// success (nothing left to lose).
function consumeInventoryItem(itemStore, itemID, quantity) {
  try {
    const id = Math.trunc(Number(itemID) || 0);
    const take = Math.max(0, Math.trunc(Number(quantity) || 0));
    const item = id > 0 ? itemStore.findItemById(id) : null;
    if (!item) return { success: true, gone: true };
    const have = Number(item.singleton) === 1 ? 1
      : Math.max(0, Math.trunc(Number(item.stacksize !== undefined ? item.stacksize : item.quantity) || 0));
    if (!take || take >= have) return itemStore.removeInventoryItem(id, { removeContents: true });
    const updated = itemStore.updateInventoryItem(id, (current) => {
      const next = { ...current, quantity: Math.max(0, have - take) };
      if (current.stacksize !== undefined) next.stacksize = next.quantity;
      return next;
    });
    return updated && updated.success === true ? { success: true } : { success: false, errorMsg: (updated && updated.errorMsg) || "ITEM_UPDATE_FAILED" };
  } catch (error) {
    return { success: false, errorMsg: error.message };
  }
}

function buildCorpWork({ home = null, pi = null, piFlight = null, ladders = null, engine, getCorporationRecord, centers = null, standIn, readMembers, holdProfile = null, setActiveHull = null, relocateMember = null, ledger: ledgerArg = null, wallets, divisions, surplusSales, listIndustryStacks, planningRepo, queue = null, schedule = null, getBoard, typeName, planTrip = null, flightTrip = null, heldByOp = null, recordLoss = null, lastLossOf = null }) {
  const dropInto = keyedDropInto(home);
  const contractsRaw = () => game("contractRuntimeState");
  const topology = () => game("marketTopology");
  const station = (stationID) => placesOf(engine).placeByID(Number(stationID) || 0) || null;
  const systemOf = (stationID) => Number((station(stationID) || {}).solarSystemID) || 0;
  const stationName = (stationID) => stationNameOf(engine, stationID);
  const jumps = (fromSystemID, toSystemID) => {
    if (Number(fromSystemID) === Number(toSystemID)) return 0;
    const count = Number(topology().getJumpCount(Number(fromSystemID), Number(toSystemID)));
    return Number.isFinite(count) && count >= 0 && count < 32767 ? count : NaN;
  };
  // raw's contract record in the shape lib/jobs/couriers reads.
  const contractView = (record) => (record ? {
    ...record,
    startSolarSystemID: Number(record.startSolarSystemID) || systemOf(record.startStationID),
    endSolarSystemID: Number(record.endSolarSystemID) || systemOf(record.endStationID),
    dateExpiredMs: fileTimeToMs(record.dateExpired),
  } : null);
  const memberWallet = (memberID) => Number(wallets.getBalance(memberID)) || 0;
  // Couriers, center deliveries and PI pickups claim their pilots here.
  const ledger = ledgerArg || createMemberLedger({ repo: planningRepo, table: PLANNING_TABLE, log });
  // The member's real hulls standing at a station: a ship at the station
  // itself or, a corp-owned hull, in the corp's office there.
  const hullsAt = (member, stationID, corporationID) => {
    const stationNumber = Number(stationID);
    if (!stationNumber) return [];
    // the locations a hull of this member may stand in.
    const places = new Set([stationNumber]);
    try {
      for (const office of engine.corporationRuntimeState.getCorporationOffices(corporationID) || []) {
        if (!office || office.impounded === true || Number(office.stationID) !== stationNumber) continue;
        for (const id of [office.officeID, office.officeFolderID, office.itemID]) if (Number(id) > 0) places.add(Number(id));
      }
    } catch (_) {
      // no office lookup: only the station itself counts
    }
    return (member.hulls || []).filter((hull) => {
      try {
        const item = engine.itemStore.findItemById(hull.itemID);
        return Boolean(item) && places.has(Number(item.locationID));
      } catch (_) {
        return false;
      }
    });
  };
  const couriers = createCouriers({
    contracts: {
      listOpenForCorp: (corporationID) => (contractsRaw().filterContractsForOwner(corporationID, { status: 0, contractType: 3 }) || [])
        .filter((record) => Number(record.assigneeID) === Number(corporationID))
        .map(contractView),
      get: (contractID) => contractView(contractsRaw().getContractRecord(contractID)),
      accept: async (session, contractID) => contractsRaw().acceptContract(contractID, session, false),
      complete: async (session, contractID) => contractsRaw().completeContract(contractID, 4, session),
      // 73c: a killed courier's contract fails as its acceptor would fail it:
      // raw destroys the escrowed contents and settles collateral/reward.
      fail: async (session, contractID) => contractsRaw().completeContract(contractID, 7, session),
    },
    standIn,
    readMembers,
    ledger,
    queue,
    moveItem: ({ itemID, locationID, flagID, key }) => engine.itemStore.moveItemToLocationIdempotent(itemID, locationID, flagID, null, {
      receiptKey: `playerCorp:${key}`,
      fingerprint: { itemID, locationID, flagID },
    }),
    getItem: (itemID) => engine.itemStore.findItemById(itemID),
    jumps,
    // 73: red systems on the contract's way, avoided only inside its own time.
    planTrip,
    // 87 lane A2: the member's mover flies the leg; its ETA is the trip's (the
    // switch is the caller's: the composition is null while flights are off).
    ...(flightTrip ? { flightTrip } : {}),
    ...(heldByOp ? { heldByOp } : {}),
    walletBalance: memberWallet,
    // The member's ship whose cargo holds the whole package, with its skills
    // (the levels readMembers settled, as the member service projects them):
    // lib/ships/holdProfile.shipFor. A ship stands at the member's home
    // station or, a corp-owned hull, in the corp's office there.
    bestCargoOf: (member, volume, corporationID) => {
      if (!holdProfile || typeof holdProfile.shipFor !== "function") return null;
      const hulls = hullsAt(member, member.homeStationID, corporationID);
      if (!hulls.length) return null;
      const load = [{ typeID: 0, quantity: 1, unitVolume: Number(volume) || 0, packageOnly: true }];
      const levels = new Map(Object.entries(member.skills || {}).map(([typeID, level]) => [Number(typeID), Number(level) || 0]));
      const best = holdProfile.shipFor(hulls, load, levels);
      return best && best.left.length === 0 ? { hullID: best.hull.hullID, typeID: best.hull.typeID, name: best.hull.name, m3: best.m3 } : null;
    },
    setActiveHull,
    stationName,
    errorText,
    // 73c: a killed haul ends through its own settle: one loss under the trip
    // key, and the lost package is removed so it can never be delivered.
    ...(recordLoss ? { recordLoss } : {}),
    ...(lastLossOf ? { lastLossOf } : {}),
    destroyItem: (itemID) => engine.itemStore.removeInventoryItem(itemID, { removeContents: true }),
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  });
  // Center hauls (operation centers step 7): the corp's own deliveries between
  // its offices, flown by free Hauler pilots (lib/jobs/centerHauls).
  const typeOf = (typeID) => {
    const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID) || {};
    return {
      volume: Number(record.volume) || 0,
      packagedVolume: Number(record.packagedVolume) || PACKAGED_SHIP_VOLUME[Number(record.groupID)] || 0,
      groupID: Number(record.groupID) || 0,
      categoryID: Number(record.categoryID) || 0,
      name: record.name ? String(record.name) : null,
    };
  };
  const officeByID = (corporationID, officeID) => {
    const wanted = Number(officeID) || 0;
    if (!wanted) return null;
    let found = null;
    try {
      found = (engine.corporationRuntimeState.getCorporationOffices(corporationID) || [])
        .find((office) => office && Number(office.officeID) === wanted && office.impounded !== true) || null;
    } catch (_) {
      found = null;
    }
    const stationID = Number(found && found.stationID) || 0;
    // locationIDs: where the office's items sit (as divisionStacks reads them), so a
    // delivery moves only stacks still there.
    const locationIDs = found ? [found.officeID, found.officeFolderID, found.itemID].map(Number).filter((id) => id > 0) : [];
    return found && stationID ? { officeID: wanted, stationID, solarSystemID: systemOf(stationID), locationIDs } : null;
  };
  const centerHauls = createCenterHauls({
    readMembers,
    ledger,
    queue,
    // 87 lane A2: the free Hauler's mover flies the leg (same dep as couriers).
    ...(flightTrip ? { flightTrip } : {}),
    ...(heldByOp ? { heldByOp } : {}),
    holdProfile: holdProfile || {
      shipFor: () => null,
      accepts: () => false,
    },
    listOfficeItem: (itemID) => engine.itemStore.findItemById(itemID),
    // Into the destination office's division, then that division is stacked
    // (playerCorpHome.dropToHangar). The eve.js receipt key is the one used
    // before, so a delivery unloading over an upgrade still replays its own.
    transferItem: ({ itemID, ownerID, locationID, flagID, quantity, key }) => dropInto(ownerID, locationID, flagID, key, { itemID, quantity }),
    officeByID,
    // Ore, minerals and salvage go to the Industry division, ships and other items to Assets.
    // Supply deliveries (step 8b) name the Consumables division, goods from
    // the trade division (V-3) the trade division.
    // A trade delivery after the CEO turned the division off lands as any goods.
    divisionFlag: (corporationID, kind, division) => (["consumables", "industry", "trade"].includes(division) && divisions.flagFor(corporationID, division) > 0
      ? divisions.flagFor(corporationID, division)
      : divisions.flagFor(corporationID, kind === "ore" || kind === "minerals" || kind === "salvage" ? "industry" : "assets")),
    typeOf,
    jumps,
    // 73: red systems on the delivery's way; a delivery never waits.
    planTrip,
    systemOf,
    hullsAt,
    setActiveHull,
    relocateHauler: (memberID, stationID, hullID) => (relocateMember
      ? relocateMember(memberID, stationID, systemOf(stationID), { hullID })
      : { success: false, errorMsg: "PLAYER_CORP_MEMBER_RELOCATE_OFF" }),
    // 73c: a killed delivery ends through its own settle: one loss under the
    // trip key, and its carried goods are consumed from the source office.
    ...(recordLoss ? { recordLoss } : {}),
    ...(lastLossOf ? { lastLossOf } : {}),
    consumeItem: (itemID, quantity) => consumeInventoryItem(engine.itemStore, itemID, quantity),
    stationName,
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  });
  // PI phase 4: the two-day pickup of the PI pilots' simulated colonies (lib/pi/piPickups).
  const piPickups = pi ? createPiPickups({
    colonies: pi.colonies,
    eveJs: pi.eveJs,
    repo: planningRepo,
    table: PLANNING_TABLE,
    readMembers,
    ledger,
    // A hull of one of the corp's "[Auto Corp] PI N" fits standing at the pilot's base.
    piShipOf: (corporationID, member) => {
      const types = ladders && typeof ladders.piHullTypeIDs === "function" ? ladders.piHullTypeIDs(corporationID) : new Set();
      if (!types.size) return null;
      const hulls = hullsAt(member, member.homeStationID, corporationID).filter((hull) => types.has(Number(hull.typeID)));
      // The ship ordered for the PI track first (PI phase 5), then any other hull of a PI fit.
      return hulls.find((hull) => hull.branchID === "pi") || hulls[0] || null;
    },
    // The PI hold (flag 149), else the cargo hold.
    holdOf: (member, hull) => {
      if (!holdProfile || typeof holdProfile.pickupHoldOf !== "function") return null;
      const levels = new Map(Object.entries(member.skills || {}).map(([typeID, level]) => [Number(typeID), Number(level) || 0]));
      const hold = holdProfile.pickupHoldOf(hull.typeID, levels);
      return hold ? { m3: hold.m3, special: Boolean(hold.special) } : null;
    },
    volumeOf: (typeID) => typeOf(typeID).volume,
    balanceOf: memberWallet,
    jumps,
    systemOf,
    playerPresent: (systemID) => {
      const scene = engine.space.getSceneByDescriptor(systemID);
      return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
    },
    belowFloor: (corporationID, systemID) => pi.planning.belowFloor(corporationID, systemID),
    listStacks: (corporationID, stationID, typeID) => listIndustryStacks(corporationID, stationID)
      .filter((item) => Number(item.typeID) === Number(typeID) && Number(item.singleton) !== 1)
      .map((item) => ({ itemID: item.itemID, typeID: Number(item.typeID), quantity: quantityOf(item) })),
    claimedItemIDs: (corporationID) => new Set(centerHauls.open(corporationID)
      .flatMap((delivery) => (delivery.carried || delivery.lines || []).map((line) => line.itemID))),
    consume: ({ itemID, quantity, key }) => engine.itemStore.consumeInventoryItemQuantityIdempotent(itemID, quantity, {
      receiptKey: `playerCorp:${key}`.replace(/\//g, "_"),
      fingerprint: { operation: "dynamic-corp-pi-inputs", itemID, quantity },
    }),
    industryDivision: (corporationID) => divisions.flagFor(corporationID, "industry") - 114,
    baseOffice: (corporationID, stationID) => Number((officeAtStation(engine, corporationID, stationID) || {}).officeID) || 0,
    setActiveHull,
    stationName,
    typeName,
    // PI phase 6: with a player in the planet's system the pickup is flown on grid (lib/pi/piFlight).
    flight: pi && typeof piFlight === "function" ? piFlight(pi.eveJs) : null,
    queue,
    log,
  }) : null;
  // The ships on grid are looked at every few seconds (the corp pass is a minute apart).
  if (piPickups) {
    const flightTimer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.piFlights", () => {
      piPickups.tickFlights().catch((error) => log.warn(`PI flights pass failed: ${error.message}`));
    }), PI_FLIGHT_TICK_MS);
    if (flightTimer && typeof flightTimer.unref === "function") flightTimer.unref();
  }
  const agentSystem = (agent) => Number(agent.solarSystemID) || systemOf(agent.stationID);
  const research = createResearch({
    schedule,
    research: {
      listProjects: (characterID) => game("researchRuntimeState").listProjects(characterID),
      getAccruedPoints: (project) => game("researchRuntime").getAccruedPoints(project),
      startResearch: (characterID, agent, skillTypeID) => game("researchRuntime").startResearch(characterID, agent, skillTypeID),
      buyDatacores: (characterID, agent, quantity, locationID) => game("researchRuntime").buyDatacores(characterID, agent, quantity, locationID),
      getStartResearchRefusal: (characterID, agent) => game("researchRuntime").getStartResearchRefusal(characterID, agent),
      listQualifyingFields: (characterID, agent) => game("researchRuntime").listQualifyingFields(characterID, agent),
      getDatacoreTypeIDForField: (skillTypeID) => game("researchAuthority").getDatacoreTypeIDForField(skillTypeID),
    },
    agents: {
      // Research agents (agent type 4), with their solar system.
      listResearchAgents: () => (game("agentAuthority").listAgents() || [])
        .filter((agent) => agent && Number(agent.agentTypeID) === 4)
        .map((agent) => ({ ...agent, solarSystemID: agentSystem(agent) })),
      getAgentByID: (agentID) => game("agentAuthority").getAgentByID(agentID) || null,
    },
    jumps,
    readMembers,
    walletBalance: memberWallet,
    hqOf: (corporationID) => {
      const corporation = getCorporationRecord(corporationID);
      let stationID = Number(corporation && corporation.stationID) || 0;
      // Step 11a: with research centers and none at the HQ, the research hub is where the datacores go.
      const hubs = centers ? industryHubs(centers, corporationID, "research") : [];
      if (hubs.length && !hubs.some((hub) => hub.isHQ)) stationID = hubs[0].stationID;
      const office = officeAtStation(engine, corporationID, stationID);
      if (!stationID || !office) return null;
      return { stationID, solarSystemID: systemOf(stationID), officeLocationID: Number(office.officeID) || 0 };
    },
    industryFlag: (corporationID) => divisions.flagFor(corporationID, "industry"),
    memberStacks: (memberID, stationID) => engine.itemStore.listContainerItems(memberID, stationID, 4) || [],
    // The datacores into the Industry division, stacked (playerCorpHome.dropToHangar).
    transferItem: ({ itemID, ownerID, locationID, flagID, quantity, key }) => dropInto(ownerID, locationID, flagID, key, { itemID, quantity }),
    sell: surplusSales ? (request) => surplusSales.sellProducts(request) : null,
    listIndustryStacks,
    inventionKeeps: (corporationID) => {
      const board = getBoard(corporationID);
      return (board && board.inventionInputs) || {};
    },
    typeName,
    agentName: (agent) => `${String(agent.agentName || agent.name || `agent ${agent.agentID}`)} (${stationName(agent.stationID)})`,
    repo: planningRepo,
    table: PLANNING_TABLE,
    log,
  });
  // Developer shortcut (/corpmember haul): one delivery of a type's stacks
  // from one corp office to another, priority normal. A test hook only.
  const devHaul = (corporationID, fromOfficeID, toOfficeID, typeID, quantity) => {
    const source = (engine.corporationRuntimeState.getCorporationOffices(corporationID) || [])
      .find((office) => office && Number(office.officeID) === Number(fromOfficeID) && office.impounded !== true);
    if (!source) return { success: false, errorMsg: "CENTER_HAUL_NO_OFFICE" };
    const stacks = new Map();
    for (const locationID of [source.officeID, source.officeFolderID, source.itemID].map(Number).filter((id) => id > 0)) {
      for (const item of engine.itemStore.listContainerItems(corporationID, locationID, null) || []) {
        if (Number(item.typeID) === Number(typeID)) stacks.set(item.itemID, item);
      }
    }
    let wanted = Math.max(0, Math.trunc(Number(quantity) || 0));
    const lines = [];
    for (const item of [...stacks.values()].sort((a, b) => Number(a.itemID) - Number(b.itemID))) {
      if (wanted <= 0) break;
      const take = Math.min(wanted, quantityOf(item));
      if (take > 0) lines.push({ itemID: item.itemID, typeID: Number(typeID), quantity: take });
      wanted -= take;
    }
    if (!lines.length) return { success: false, errorMsg: "CENTER_HAUL_ITEM_GONE" };
    const first = stacks.get(lines[0].itemID);
    const kind = kindOf({ ...typeOf(typeID), singleton: first.singleton });
    return centerHauls.create(corporationID, { kind, priority: "normal", fromOfficeID, toOfficeID, lines, reason: "developer command" });
  };
  // The corp pass (lib/jobs/industryWorker): these advance their own records
  // and publish on the queue before its one dispatcher pass; the PI colony
  // changes (after the pickups started) and the research agents run after it.
  const producers = Object.freeze([couriers, centerHauls, ...(piPickups ? [piPickups] : [])]);
  const afterDispatch = Object.freeze([...(piPickups ? [{ tick: (corporationID) => piPickups.afterDispatch(corporationID) }] : []), research]);
  return Object.freeze({
    ledger,
    queue,
    producers,
    afterDispatch,
    couriers,
    centerHauls,
    devHaul,
    research,
    piPickups,
    // For the Plans page, kept short.
    describe: (corporationID) => {
      const industrialists = (readMembers(corporationID) || []).filter((member) => member.career === "industrialist").map((member) => member.memberID);
      const nowMs = Date.now();
      const aged = (lines) => (lines || []).map((line) => ({ ...line, secondsAgo: Math.max(0, Math.round((nowMs - Number(line.atMs || nowMs)) / 1000)) }));
      const hauling = couriers.describe(corporationID);
      const researching = research.describe(corporationID, industrialists);
      return {
        couriers: { ...hauling, recent: aged(hauling.recent) },
        research: { ...researching, recent: aged(researching.recent) },
        // Center deliveries (step 7): waiting, flying, recent and why none is taken.
        deliveries: centerHauls.describe(corporationID),
      };
    },
  });
}

// Ore the corp buys back lands in the Industry division of the corp's
// division layout (lib/jobs/divisions), where the job board and the
// industrialists take it from, rather than the buyback policy's own division.
function buybackToIndustry(programs, getDivisions) {
  return Object.freeze({
    ...programs,
    buybackOffer: (request) => {
      const offer = programs.buybackOffer(request);
      const divisions = getDivisions();
      if (!offer || !offer.take || !divisions) return offer;
      try {
        return { ...offer, hangarDivision: divisions.layoutOf(request.corporationID).industry };
      } catch (_) {
        return offer;
      }
    },
  });
}

// Idle manufacturing for the simulation. Industrialists work the corp's job
// board and never build from market seed stock (2026-11-09), and
// with the real market there is no seed stock at all (phase A): a window
// notes that instead. Windows a restart left mid-way still finish.
function corpJobsManufacturing(idle) {
  return Object.freeze({
    ...idle,
    plan: async () => ({ success: false, errorMsg: "works the corp's job board" }),
  });
}

// Ore that reprocesses into ice products (ice, compressed ice): read from
// eve.js's reprocessing table, cached per type. False when it cannot be read
// (and not cached then, so a later read can still succeed).
const ICE_ORE_CACHE = new Map();
function isIceOre(staticData, typeID) {
  const id = Math.trunc(Number(typeID) || 0);
  if (!(id > 0)) return false;
  if (ICE_ORE_CACHE.has(id)) return ICE_ORE_CACHE.get(id);
  let ice = false;
  try {
    const materials = game("reprocessingStaticData").getTypeMaterials(id) || [];
    ice = materials.some((entry) => staticData.isIceProduct(Number(entry && (entry.materialTypeID ?? entry.typeID)) || 0));
  } catch (_) {
    return false;
  }
  ICE_ORE_CACHE.set(id, ice);
  return ice;
}

// Jumps between two systems by the market topology; NaN when unreachable.
function jumpCount(fromSystemID, toSystemID) {
  if (Number(fromSystemID) === Number(toSystemID)) return 0;
  const count = Number(game("marketTopology").getJumpCount(Number(fromSystemID), Number(toSystemID)));
  return Number.isFinite(count) && count >= 0 && count < 32767 ? count : NaN;
}

// The systems within a number of jumps of a system, not counting the system
// itself: [{ systemID, jumps }], nearest first, ties by system ID.
function systemsWithinJumps(engine, systemID, radius) {
  const first = Math.trunc(Number(systemID)) || 0;
  if (!first) return [];
  const seen = new Map([[first, 0]]);
  let ring = [first];
  for (let distance = 1; distance <= radius && ring.length > 0; distance += 1) {
    const next = [];
    for (const id of ring) {
      for (const gate of engine.worldData.getStargatesForSystem(id) || []) {
        const target = gate && gate.destinationSolarSystemID;
        if (target && !seen.has(target)) { seen.set(target, distance); next.push(target); }
      }
    }
    ring = next.sort((left, right) => left - right);
  }
  return [...seen].filter(([id]) => id !== first).map(([id, jumps]) => ({ systemID: id, jumps }));
}

// A game module the mod can run without: null (and a warning) when missing.
function optionalGame(key) {
  try {
    return game(key);
  } catch (error) {
    log.warn(`${key} unavailable (${error.message})`);
    return null;
  }
}

// Reprocessing yield and waste scoring (lib/jobs/reprocessYield). Built on
// demand from eve.js's reprocessing code, with the skill type IDs, the
// per-level percentages and adjusted prices read from eve.js. The reprocessing
// trips (R-2) rank members with its wasteOf, through lib/jobs/reprocessForJobs
// plan() and the same adjusted prices.
function buildReprocessYield() {
  const constants = game("reprocessingConstants");
  return createReprocessYield({
    // Randomized-output types quote no recoverables unless asked, which would
    // leave only the tax (it rises with yield) and rank the better member worse.
    buildQuotes: (session, itemIDs) => game("reprocessingRuntime").buildReprocessingQuotesForItems(
      session, itemIDs, { includeRecoverablesFromRandomizedOutputs: true },
    ),
    adjustedPrice: (typeID) => game("reprocessingStaticData").getAdjustedAveragePrice(typeID),
    constants,
    yieldPercentPerLevel: (skillTypeID) => Number(game("liveFittingState").getTypeAttributeValue(skillTypeID, constants.ATTRIBUTE_REFINING_YIELD_MUTATOR)) || 0,
    oreSkillOf: (typeID) => {
      const profile = game("reprocessingStaticData").getReprocessingProfile(typeID);
      return profile ? Number(profile.reprocessingSkillType) || 0 : 0;
    },
  });
}

// Combat op hulls fly on their member's trained skills (lib/careers/memberFlightSkills):
// the member's skills from the member service, the fit guard from the corp's
// ladders, and a fresh decision for that corp's hulls when its ladders change.

function buildFlightSkills({ service, ladders, log, buildSkillMap = null }) {
  // The vendor module needs the server to load, so it is read on first use and kept.
  let fittedShipProfile = null;
  const defaultBuildSkillMap = (pilotSkills) => {
    if (!fittedShipProfile) fittedShipProfile = engineApi.fittedShipProfile;
    return fittedShipProfile.buildSkillMap(pilotSkills);
  };
  const flightSkills = createMemberFlightSkills({
    getMemberActor: (characterID) => service.getMemberActor(characterID),
    buildSkillMap: buildSkillMap || defaultBuildSkillMap,
    fitsOnGrid: (corporationID, shipTypeID, levels) => ladders.fitsOnGrid(corporationID, shipTypeID, levels),
    log,
  });
  if (typeof ladders.onChange === "function") ladders.onChange((corporationID) => flightSkills.invalidate(corporationID));
  return flightSkills;
}

// Puts a lost op hull's wreck on its member and corp, or null when eve.js
// lacks a piece.
function buildMemberWrecks(getCorporationRecord) {
  const wreckStore = optionalGame("nativeNpcStore");
  const wreckService = optionalGame("nativeNpcWreckService");
  const gameStore = optionalGame("gameStore");
  if (!wreckStore || !wreckService || !gameStore) return null;
  return createMemberWrecks({
    store: {
      getNativeWreck: (wreckID) => wreckStore.getNativeWreck(wreckID),
      upsertNativeWreck: (record, options) => wreckStore.upsertNativeWreck(record, options),
      // As eve.js's setNativeWreckOwner does for a durable wreck.
      flushWrecks: () => gameStore.flushTableSync("npcWrecks"),
    },
    service: {
      transferNativeWreckOwnership: (wreckID, owner, options) => wreckService.transferNativeWreckOwnership(wreckID, owner, options),
      refreshNativeWreckRuntimeEntity: (systemID, wreckID, options) => wreckService.refreshNativeWreckRuntimeEntity(systemID, wreckID, options),
    },
    getCorporationRecord,
    log,
  });
}

// Off-grid explorers (lib/explore): scan sites out in jump range and hack them
// without a ship on grid, or null when eve.js lacks a piece.
// Data Analyzer I and Relic Analyzer I are both group "Data Miners" (538) in
// eve.js (live-checked 2026-11-10); the probe launcher group is 481.
const ANALYZER_GROUPS = new Set(["Data Analyzer", "Relic Analyzer", "Data Miners"]);
const ANALYZER_GROUP_ID = 538;
const LAUNCHER_GROUP_ID = 481;
const LAUNCHER_GROUPS = new Set(["Scan Probe Launcher"]);
const HACKING_FAMILIES = new Set(["data", "relic"]);
// core.sites with the v1.4 gas calls, or null.
function coreSitesV14() {
  const core = getCore();
  const sites = core && core.sites;
  return sites && typeof sites.listGasSites === "function" && typeof sites.getSite === "function" ? sites : null;
}

function buildExploreWork({ engine, home, systemName, getCorporationRecord, notifications, settings, flyingOnGrid, areaSystems = null, scouting = null, oreIn = null, memberActive = null }) {
  const board = optionalGame("hackingBoardEngine");
  const cst = optionalGame("hackingContainerState");
  const hms = optionalGame("hackingMgrService");
  const siteService = optionalGame("dungeonUniverseSiteService");
  const deliveryCustody = optionalGame("deliveryItemCustody");
  const itemCustody = optionalGame("itemCustody");
  const universeRuntime = optionalGame("dungeonUniverseRuntime");
  const bookmarkState = optionalGame("bookmarkRuntimeState");
  if (!board || !cst || !hms || !siteService || !deliveryCustody || !itemCustody || !universeRuntime || !bookmarkState) return null;
  const typeAttributes = (typeID) => engine.liveFittingState.getTypeDogmaAttributes(typeID) || {};
  const groupOf = (typeID) => {
    const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
    return record ? record.groupName : "";
  };
  const groupIDOf = (typeID) => {
    const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
    return record ? Math.trunc(Number(record.groupID)) || 0 : 0;
  };
  // Explorer loot receipts are retired once their site is gone (lib/explore/lootReceipts).
  const lootReceipts = createLootReceipts({
    instanceExists: (instanceID) => {
      const runtime = engine.dungeonRuntime;
      const read = typeof runtime.getInstanceRef === "function" ? runtime.getInstanceRef : runtime.getInstanceSummary;
      return typeof read === "function" ? Boolean(read(instanceID)) : null;
    },
    retireReceipts: (keys) => itemCustody.retireCommittedReceipts(keys),
    pruneReceipts: (predicate) => engine.itemStore.pruneIdempotentGrantReceipts(predicate),
    log,
  });
  const exploreSites = createExploreSites({
    engine: board,
    cst,
    hms,
    siteService,
    itemStore: engine.itemStore,
    ensureScene: (systemID) => engine.space.ensureScene(systemID),
    getScene: (systemID) => engine.space.getSceneByDescriptor(systemID),
    // The can's owner (1) only moves by the broker reason; the corp hangar is
    // owner corp, location the office, flag the division's. The office is the
    // corp's closest to nearSystemID (the HQ office without operation
    // centers). playerCorpHome.dropToHangar moves it (deliveryItemCustody,
    // the same key), announces it to the open hangar views and stacks the division.
    depositLoot: ({ corporationID, division, item, idempotencyKey, nearSystemID }) => {
      const moved = home.dropToHangar({
        corporationID,
        flagID: flagOf(division),
        nearSystemID,
        key: idempotencyKey,
        actorID: corporationID,
        items: [{ item, idempotencyKey }],
      });
      if (moved && moved.success === true) lootReceipts.note(idempotencyKey);
      return moved;
    },
    createSeed: (text) => {
      let hash = 2166136261;
      for (const ch of `${text}:${Date.now()}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
      return hash & 0x7fffffff;
    },
    typeAttributes,
    log,
  });
  const siteBookmarks = createSiteBookmarks({
    bookmarks: bookmarkState,
    access: optionalGame("bookmarkRuntimeAccess"),
    getCorporationRecord,
    notifications,
    log,
  });
  const neighbours = (systemID) => engine.worldData.getStargatesForSystem(systemID).map((gate) => gate && gate.destinationSolarSystemID);
  const systemsInRange = (homeSystemID, jumps) => {
    const first = Math.trunc(Number(homeSystemID)) || 0;
    if (!first) return [];
    const seen = new Map([[first, 0]]);
    let ring = [first];
    for (let distance = 1; distance <= jumps && ring.length > 0; distance += 1) {
      const next = [];
      for (const systemID of ring) {
        for (const id of neighbours(systemID) || []) {
          if (id && !seen.has(id)) { seen.set(id, distance); next.push(id); }
        }
      }
      ring = next.sort((left, right) => left - right);
    }
    return [...seen].map(([systemID, jumps2]) => ({ systemID, jumps: jumps2 }));
  };
  const sitesIn = (systemID) => {
    try {
      universeRuntime.ensureSystemUniversePersistentSites(systemID, { reason: "dynamic-corp-explore", force: false, debounceMs: 0 });
    } catch (error) {
      if (log) log.warn(`[ExploreWork] sites of ${systemID} not seeded: ${error.message}`);
    }
    const out = [];
    for (const instance of engine.dungeonRuntime.listInstancesBySystem(systemID) || []) {
      if (!instance || instance.lifecycleState !== "active") continue;
      const siteID = instance.metadata && instance.metadata.siteID;
      if (!siteID) continue;
      const template = readTemplate(engine, instance.templateID) || {};
      out.push({
        siteKey: `${siteID}`,
        siteID: String(siteID),
        instanceID: instance.instanceID,
        systemID,
        family: instance.siteFamily,
        hackable: HACKING_FAMILIES.has(instance.siteFamily),
        combat: isScannableCombatSignature(instance),
        position: instance.position,
        name: String(template.resolvedName || template.name || `Site ${siteID}`),
      });
    }
    return out;
  };
  const gameStore = optionalGame("gameStore");
  const work = createExploreWork({
    persistenceCounters: gameStore?.getPersistenceCounters ? () => gameStore.getPersistenceCounters() : null,
    kitOf: (typeIDs) => {
      const kit = { analyzerTypeID: 0, launcherTypeID: 0, scanModuleTypeIDs: [] };
      for (const typeID of typeIDs) {
        const group = groupOf(typeID);
        const groupID = groupIDOf(typeID);
        if ((groupID === ANALYZER_GROUP_ID || ANALYZER_GROUPS.has(group)) && !kit.analyzerTypeID) kit.analyzerTypeID = typeID;
        else if (groupID === LAUNCHER_GROUP_ID || LAUNCHER_GROUPS.has(group)) kit.launcherTypeID = typeID;
      }
      return kit.analyzerTypeID || kit.launcherTypeID ? kit : null;
    },
    // The analyzer's real attributes as eve.js's dogma gives them for this
    // pilot (live-checked 2026-11-10, Data Analyzer I: Hacking 0 40/20/3 and
    // bonus 0; III 70/20/3, 15; V 90/20/3, 25): coherence 1909, strength 1910,
    // slots 1911, access bonus 902, from a hull-less ship stub and the pilot's
    // skill map with the member's trained levels laid over it.
    analyzerStats: ({ characterID, analyzerTypeID, skillLevels }) => {
      const live = optionalGame("liveModuleAttributes");
      const skillState = optionalGame("skillState");
      const read = (map, id) => {
        const entry = map && (map[id] !== undefined ? map[id] : map.get && map.get(id));
        return Number(entry && typeof entry === "object" ? entry.value : entry);
      };
      let attrs = typeAttributes(analyzerTypeID);
      if (live && skillState) {
        try {
          const base = skillState.getCachedCharacterSkillMap(characterID);
          const skillMap = base instanceof Map ? new Map(base) : new Map(Object.entries(base || {}).map(([id, entry]) => [Number(id), entry]));
          for (const [typeID, level] of skillLevels instanceof Map ? skillLevels : []) {
            skillMap.set(typeID, { ...(skillMap.get(typeID) || {}), typeID, skillLevel: level, trainedSkillLevel: level, effectiveSkillLevel: level });
          }
          const stub = { itemID: 0, typeID: 0, ownerID: characterID, singleton: 1 };
          const moduleItem = { typeID: analyzerTypeID, locationID: stub.itemID, ownerID: characterID, flagID: 19, moduleState: { online: true } };
          const map = live.buildLiveModuleAttributeMap(stub, moduleItem, null, skillMap, [moduleItem], [], {});
          attrs = { 902: read(map, 902), 1909: read(map, 1909), 1910: read(map, 1910), 1911: read(map, 1911) };
        } catch (error) {
          if (log) log.warn(`[ExploreWork] analyzer ${analyzerTypeID} dogma failed, using base attributes: ${error.message}`);
        }
      }
      const coherence = Number(attrs[1909]);
      const strength = Number(attrs[1910]);
      if (!(coherence > 0) || !(strength > 0)) return null;
      return { coherence, strength, slots: Math.max(1, Math.trunc(Number(attrs[1911]) || 3)), accessBonusPercent: Number(attrs[902]) || 0 };
    },
    typeAttributes,
    systemsInRange,
    sitesIn,
    settings,
    areaSystems,
    // Step 10: what explorers see in their area, for the proposals.
    scouting,
    oreIn,
    exploreSites,
    siteBookmarks,
    systemName,
    flyingOnGrid,
    // A run yields the thread between sites (pace.js): a member removed
    // meanwhile hacks no more.
    ...(memberActive ? { memberActive } : {}),
    // Ice and gas mining (step 3): core's scan timer when it has one, and gas
    // sites through core (v1.4); without them explorers work as before.
    scanTimeMs: createScanTimer({ getCore, log }).scanTimeMs,
    gasSitesIn: (systemID) => {
      const sites = coreSitesV14();
      return sites ? sites.listGasSites(systemID) || [] : [];
    },
    siteActive: (siteID) => {
      const sites = coreSitesV14();
      const site = sites ? sites.getSite(siteID) : null;
      return site ? site.active !== false : null;
    },
    markScanned: (entry) => {
      const core = getCore();
      if (core && core.scan && typeof core.scan.markScanned === "function") core.scan.markScanned(entry);
    },
    log,
  });
  return { ...work, exploreSites, siteBookmarks, systemsInRange, lootReceipts };
}

// Off-grid salvage runs (lib/salvage), or null when eve.js lacks a piece.
function buildSalvageWork({ engine, salvage, home, fits, ladders, skillLevel, systemName, flyingOnGrid, areaSystems = null }) {
  const wreckStore = optionalGame("nativeNpcStore");
  const wreckService = optionalGame("nativeNpcWreckService");
  const salvagerRuntime = optionalGame("salvagerRuntime");
  if (!wreckStore || !wreckService || !salvagerRuntime || !salvagerRuntime._testing) return null;
  const offGrid = createOffGridSalvage({
    bookmarks: salvage,
    wrecks: {
      listNativeWrecks: () => wreckStore.listNativeWrecks(),
      listNativeWreckItemsForWreck: (wreckID) => wreckStore.listNativeWreckItemsForWreck(wreckID),
      removeNativeWreckCascade: (wreckID) => wreckStore.removeNativeWreckCascade(wreckID),
      destroyNativeWreck: (wreckID, options) => wreckService.destroyNativeWreck(wreckID, options),
    },
    // Never creates a scene: null when the system is not loaded.
    getScene: (systemID) => engine.space.getSceneByDescriptor(systemID),
    salvager: {
      buildSalvageChanceSnapshot: (wreck, bonus) => salvagerRuntime.buildSalvageChanceSnapshot(wreck, bonus),
      buildSalvageRewardEntries: (wreck, options) => salvagerRuntime._testing.buildSalvageRewardEntries(wreck, options),
    },
    home,
    createRandom,
    log,
  });
  const work = createSalvageWork({
    fits,
    ladders,
    bookmarks: salvage,
    offGrid,
    flyingOnGrid,
    typeAttributes: (typeID) => engine.liveFittingState.getTypeDogmaAttributes(typeID) || {},
    skillLevel,
    areaSystems,
    // The salvage ship's drone bay (flag 87).
    shipDrones: (shipItemID) => {
      const counts = new Map();
      if (!shipItemID) return counts;
      for (const item of engine.itemStore.listContainerItems(null, shipItemID, 87) || []) {
        const typeID = Math.trunc(Number(item.typeID) || 0);
        const quantity = quantityOf(item);
        if (typeID > 0) counts.set(typeID, (counts.get(typeID) || 0) + quantity);
      }
      return counts;
    },
    systemName,
    log,
  });
  // On-grid salvage reads the same sites (lib/salvage/onGridWiring).
  return { ...work, offGrid };
}

// The corp home of the last start(): a later start (tests, a rebuilt LU Corp)
// stops its deferred Stack All first, so an old instance never merges with
// claim sources nobody updates any more.
let activeCorpHome = null;
// b34 corp hauling in view: the one running presence (a rebuild stops the old one).
let activeHaulPresence = null;
// b34 corp combat in view: the one running presence.
let activeCombatPresence = null;
// 87 lane A: the one running corp flight runtime (movers outside state.flights)
// and lane A2's composition (route book, miner/haul movers) over it.
let activeCorpFlights = null;
let activeCorpFlightComposition = null;
// Item 87 fixC (A3): the wings bridge ops' draft and the hull-loss hook resolve
// at call time (the composition, and with it the wings module, is built later).
const activeCorpWings = createCorpWingsBridge(() => activeCorpFlightComposition);
// Member hulls in space follow their corp's alliance (memberHullPresentation): the one running watch.
let activeHullAffiliationWatch = null;
// 73: the running danger seam (facades, warnings, holds) and the danger-aware
// trip planner the courier/center-haul engines read (set per build).
let activePlayerCorpDanger = null;
let dangerTripPlanner = null;

// A detour route that avoids every red and blocked system of the corp's own
// danger id and of the faction it is aligned to; null when the normal route is
// clear or no clean detour exists (the caller then flies the normal route).
function dangerTripPlan(corporationID, fromSystemID, toSystemID) {
  if (!dangerTripPlanner) return null;
  try {
    return dangerTripPlanner(corporationID, fromSystemID, toSystemID);
  } catch (error) {
    log.warn(`[Wiring] corp danger trip ${fromSystemID}->${toSystemID} failed: ${error.message}`);
    return null;
  }
}

// The hooks that change members from outside (a CEO's kick, an HQ move),
// held while the corp starts. The start gives the thread back (pace.js), so
// the kick hook and the HQ listener are registered before the member boot
// pass, and what they get until the corp is built is kept: a kick in the
// middle (removeMember, which places the corp again and may set other members
// off) would otherwise race the boot pass, which saves each member's row as
// it read it, or reach a simulation, ops or kit taker not built yet. A queued
// kick remains pending until the member owner attempts the removal. live()
// does what was kept and passes everything on from then on.
// fail() takes both hooks away again (unregistered where the projection and
// the listener registry can, else they refuse): a kick then gets the
// projection's answer for a source with no remover, as it did before the corp
// started. What was kept is dropped, with a warning each.
function holdMemberChanges({ service, projection, headquarters, sourceID, log, listenerID = "playerCorporations" }) {
  const kicks = [];
  const moves = [];
  let state = "starting"; // "live" once the start is done, "failed" when it threw
  const registered = projection.registerSyntheticEmployeeRemover(sourceID, (corporationID, characterID) => {
    if (state === "live") return service.removeMember(corporationID, characterID);
    if (state === "failed") return { success: false, errorMsg: "PLAYER_CORP_RUNTIME_NOT_STARTED" };
    kicks.push([corporationID, characterID]);
    return { success: false, pending: true, errorMsg: "PLAYER_CORP_DISMISSAL_PENDING_STARTUP" };
  });
  if (!registered || registered.success !== true) {
    throw new Error(`member kick hook not registered: ${registered && registered.errorMsg}`);
  }
  headquarters.registerHeadquartersListener(listenerID, (event) => {
    if (state === "live") return service.onHeadquartersMoved(event);
    if (state === "starting") moves.push(event);
    return null;
  });
  function fail() {
    if (state !== "starting") return;
    state = "failed";
    try {
      if (typeof projection.unregisterSyntheticEmployeeRemover === "function") projection.unregisterSyntheticEmployeeRemover(sourceID);
    } catch (_) {
      // The hook refuses on its own (state failed).
    }
    try {
      if (typeof headquarters.unregisterHeadquartersListener === "function") headquarters.unregisterHeadquartersListener(listenerID);
    } catch (_) {
      // The listener ignores moves on its own.
    }
    for (const [, characterID] of kicks.splice(0)) {
      if (log) log.warn(`member ${characterID} kicked during start not removed: the corp did not start`);
    }
    for (const event of moves.splice(0)) {
      if (log) log.warn(`HQ move of corp ${event && event.corporationID} during start not followed: the corp did not start`);
    }
  }
  function live() {
    if (state !== "starting") return;
    state = "live";
    for (const event of moves.splice(0)) {
      try {
        service.onHeadquartersMoved(event);
      } catch (error) {
        if (log) log.warn(`HQ move of corp ${event && event.corporationID} not followed: ${error.message}`);
      }
    }
    for (const [corporationID, characterID] of kicks.splice(0)) {
      try {
        const removed = service.removeMember(corporationID, characterID);
        if ((!removed || removed.success !== true) && log) {
          log.warn(`member ${characterID} kicked during start not removed: ${(removed && removed.errorMsg) || "no answer"}`);
        }
      } catch (error) {
        if (log) log.warn(`member ${characterID} kicked during start not removed: ${error.message}`);
      }
    }
  }
  return { live, fail, state: () => state };
}

// The member boot pass with the hooks held around it only (the corp's start
// holds them until the whole corp is built). Resolves service.start()'s answer.
async function startMemberService(options) {
  const held = holdMemberChanges(options);
  let started;
  try {
    started = await options.service.start();
  } catch (error) {
    held.fail();
    throw error;
  }
  held.live();
  return started;
}

// Builds and starts the corp runtime; the kicks and HQ moves that arrive
// while it does are held (holdMemberChanges) and done once it is built, or
// dropped, with the hooks taken away, when it fails. build is buildRuntime
// (a test passes its own).
async function start(options = {}, build = buildRuntime) {
  const hold = { held: null };
  try {
    const runtime = await build(options, hold);
    if (hold.held) hold.held.live();
    return runtime;
  } catch (error) {
    if (hold.held) hold.held.fail();
    throw error;
  }
}

// Builds the corp runtime and runs the member boot pass. Resolves the
// runtime; it yields the thread inside the boot pass (pace.js), the one long
// phase, so a large store does not hold the server for the whole start. It
// sets hold.held (the kick hook and HQ listener, held) before the boot pass;
// start() lets them through once everything here is built.
function confirmIssuedWreckImpact(item, marker, { listWrecks, readWreck }) {
  const { token, opID, characterID } = marker;
  const scope = marker.dispatch?.scope;
  if (typeof token !== "string" || !token || !scope?.nativeBirth || scope.authored ||
      !(scope.kind === "missile" || (scope.kind === "turret" && !scope.retainedActor))) return false;

  // An ordinary NPC can retire after another shot credits the kill. The
  // wreck keeps earlier impacts so each paid hull can acknowledge its hit.
  const matches = wreck => {
    const history = wreck?.issuedImpactHistory;
    const hits = history?.hits;
    const hit = hits && Object.hasOwn(hits, token) ? hits[token] : null;
    return wreck?.sourceEntityID === scope.targetID && wreck.systemID === scope.systemID && wreck.sceneKey === scope.sceneKey &&
      history?.birth === scope.nativeBirth && history.typeID === scope.targetTypeID &&
      hit?.hullItemID === item.itemID && hit.opID === opID && hit.characterID === characterID;
  };
  const wrecks = listWrecks(matches);
  if (wrecks.length !== 1) return false;
  const saved = readWreck(wrecks[0].wreckID);
  return saved.success && matches(saved.data);
}

// A hit counts as received when the live target holds it or, for turret and
// missile hits alike, when the target's wreck proves it (the turret/missile
// decision lives here so a test can bite it).
function confirmIssuedImpactOrWreck(item, marker, applied, source) {
  return applied === true || confirmIssuedWreckImpact(item, marker, source);
}

// Item 23: the engine modules the foreign-can policy and the report's names read. One loader, so the
// runtime and the wiring row (playerCorpOpOwnerJetcansWiring) drive the same code.
function loadForeignCanEngine() {
  return {
    itemStore: game("itemStore"),
    itemTypeRegistry: game("itemTypeRegistry"),
    syntheticPilotStandIn: game("syntheticPilotStandIn"),
    characterState: game("characterState"),
  };
}

// Item 23: op haulers also empty the cans a corp member's own (real) pilot jettisoned on the op's grid.
// The can's owner must be a capsuleer of the op's corp, never a squad member, an NPC or the op's own
// corp-owned can.
function carriesNpcMiningTag(customInfo) {
  if (!customInfo) return false;
  try {
    const info = typeof customInfo === "string" ? JSON.parse(customInfo) : customInfo;
    return Boolean(info && info.evejsNpcMining);
  } catch (_) {
    return true; // unreadable tag on a can: leave it alone
  }
}

function buildForeignCans(engine, store) {
  return {
    ownerOf: (entity, corporationID) => {
      const item = entity && engine.itemStore.findItemById(entity.itemID);
      // A disposable jetcan (type 23, in space, with an expiry: cargoLootAuthority.isDisposableJetcanRecord).
      if (!item || Number(item.typeID) !== 23 || Number(item.flagID) !== 0 || !(Number(item.expiresAtMs) > 0)) return 0;
      // A hired crew's can is owned by the paying player but belongs to that crew's own delivery
      // (customInfo.evejsNpcMining, mining/miningNpcOperations): never the op's to take.
      if (carriesNpcMiningTag(item.customInfo)) return 0;
      const ownerID = Math.trunc(Number(item.ownerID) || 0);
      // Real capsuleers only: LU's NPC pilots and corp members sit above the player ID range.
      if (ownerID <= 0 || ownerID > engine.syntheticPilotStandIn.PLAYER_CHARACTER_ID_MAX || store.getMember(ownerID)) return 0;
      const record = engine.characterState.getCharacterRecord(ownerID);
      return record && Math.trunc(Number(record.corporationID) || 0) === corporationID ? ownerID : 0;
    },
    isOre: (typeID) => Number((engine.itemTypeRegistry.resolveItemByTypeID(typeID) || {}).categoryID) === 25,
    // His ore that reached a closed op goes back to his hangar (custody: returnForeignOre).
    returnOre: (characterID, lines, receiptKey) => engineApi.miningNpcOperations.returnForeignOre(characterID, lines, receiptKey),
    closeReceipt: (receiptKey) => engineApi.miningNpcOperations.closeForeignReceipt(receiptKey),
  };
}

function buildCharacterName(engine) {
  return (characterID) => {
    const record = engine.characterState.getCharacterRecord(characterID);
    return record && record.characterName || null;
  };
}

// The game modules buildRuntime's engine reads (one loader: the wiring rows drive the same object).
function loadEngineModules() {
  return {
    corporationState: game("corporationState"),
    corporationRuntimeState: game("corporationRuntimeState"),
    corpWalletState: game("corpWalletState"),
    corporationNotifications: game("corporationNotifications"),
    officeObservers: game("corporationOfficeInventoryObservers"),
    itemStore: game("itemStore"),
    itemTypeRegistry: game("itemTypeRegistry"),
    liveFittingState: game("liveFittingState"),
    skillState: game("skillState"),
    skillTrainingMath: game("skillTrainingMath"),
    mailState: game("mailState"),
    marketDaemon: game("marketDaemonClient").marketDaemonClient,
    worldData: game("worldData"),
    referenceData: game("referenceData"),
    gameStore: game("gameStore"),
    durableHandoff: game("durableHandoff"),
    space: game("space"),
    dungeonRuntime: game("dungeonRuntime"),
    dungeonAuthority: game("dungeonAuthority"),
    ...loadForeignCanEngine(),
  };
}

async function buildRuntime(options = {}, hold = { held: null }) {
  const settings = options.settings || {};
  // Member schedules (lib/members/memberSchedule): one instance for everything that asks who is online.
  const memberSchedule = createMemberSchedule({ settings });
  const canTakeWork = (characterID) => canTakeWorkNow(memberSchedule, characterID);
  const engine = loadEngineModules();
  const identity = resolveIdentity();
  const doctrineLite = () => createDoctrineLite({
    itemTypeRegistry: engine.itemTypeRegistry,
    liveFittingState: engine.liveFittingState,
  });
  // LU's own economy catalog: prices, goods and seed-stock stations.
  const catalog = engineApi.livingEconomyCatalog;
  const moneyFlowByConfig = () => settings.moneyFlowEnabled !== false;

  const typeName = (typeID) => {
    const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
    return record && record.name ? String(record.name) : null;
  };
  const skillLevel = (characterID, typeID) => {
    const record = engine.skillState.getCachedCharacterSkillMap(characterID).get(typeID);
    if (!record) return 0;
    return Number(record.effectiveSkillLevel ?? record.trainedSkillLevel ?? record.skillLevel) || 0;
  };
  const corpWalletTotal = (corporationID) => engine.corpWalletState.getCorporationWalletDivisionsInfo(corporationID)
    .reduce((sum, division) => sum + (Number(division.balance) || 0), 0);
  const getCorporationRecord = engine.corporationState.getCorporationRecord;
  const getStationByID = (stationID) => placesOf(engine).placeByID(stationID);
  // The corp's own price pressure (corp selling v2, V-6): every unit the
  // corps sell, decayed as the market manager decays it (/marketPressure).
  const pressureBook = createPressureBook({ repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }), table: PLANNING_TABLE, log });
  // Sales of the last FLUSH_MS are written before the store's shutdown flush.
  flushOnShutdown(engine.gameStore, "player-corp:market-pressure", () => pressureBook.flush(), log);
  // The corp's costs where they are paid (corp selling v2, V-9): wages, install
  // fees, reprocessing tax and lost hulls, 7 days (/costLedger).
  const costLedger = createCostLedger({ repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }), table: PLANNING_TABLE, log });
  // The real market, read as a player reads it ("Corp on the real market").
  const realMarket = createRealMarket({
    marketDaemon: engine.marketDaemon,
    topology: game("marketTopology"),
    getStationByID,
    catalogPrice: (typeID) => {
      const good = catalog.getGood(Number(typeID) || 0);
      return Number(good && good.priceAnchor) || 0;
    },
    // V-6: cached bids move with the corp's own sales.
    pressure: pressureBook,
    log,
  });
  const hullClassOf = (typeID) => {
    const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
    return record ? hullClassForGroup(record.groupName) : null;
  };
  const systemName = (systemID) => {
    const system = engine.worldData.getSolarSystemByID(systemID);
    return system && system.solarSystemName ? String(system.solarSystemName) : String(systemID);
  };
  const systemSecurity = (systemID) => {
    const system = engine.worldData.getSolarSystemByID(systemID);
    return system ? Number(system.security) : NaN;
  };

  for (const note of registerWithCore({ start: MEMBER_ACTOR_NUMBER_BASE, end: MEMBER_ACTOR_NUMBER_MAX }, settings)) log.info(note);
  const store = createPlayerCorpMemberStore({ repo: createTableRepo(engine.gameStore) });
  const treasury = createTreasury({ store });
  let simulation = null;
  let idlePresence = null;
  // Set with corp plans below (lib/jobs/industryWorker); read lazily by the simulation.
  let industryWorker = null;
  let jobDivisions = null;
  let programs = null;
  const wallets = createMemberWallets({ store });
  // The member wallet cap's pay gate (playerCorpWalletCap): every corp payment to a member asks it
  // once, before its corp debit (wages, ore buyback, SRP, reprocessing tax, profit-share op shares).
  // It reads the member row and the wallet balance in place: no copies.
  const payGate = createWalletCapGate({
    memberOf: (characterID) => (typeof store.viewMember === "function" ? store.viewMember(characterID) : store.getMember(characterID)),
    balanceOf: (characterID) => wallets.peekBalance(characterID),
    log,
  });
  // The members table's handoff fence: a pay path's saved decision is on disk before its corp debit.
  const payDecisionDurable = typeof store.handoffWallets === "function" ? () => store.handoffWallets() : null;
  setActivePayGate({ gate: payGate, store, wallets });
  // Ship orders (lib/ships/kitTaker): set once planning and the stand-in
  // layer exist; the member service reaches them through these closures.
  let shipPlanning = null;
  // The couriers' hauls: a ship on one is not returned or switched away from.
  let courierWork = null;
  let piView = null; // planetary industry (buildPi), for the member Planets card
  let kitTaker = null;
  // Item 87 fixR13b: the work trips (built with the plans, after the member service) for the loss release.
  let workTripsView = null;
  // Members buy their kits (corp economy step 3a, playerCorpPurchases):
  // built once the corp wallet exists; prices once corp plans run.
  let purchases = null;
  let memberPrices = null;
  // Logged once: supplies are drawn while purchases are unavailable, so they go free.
  let suppliesFreeLogged = false;
  // Ship kits on the work queue (P2-3): the queue once the industry worker
  // dispatches it; until then (and without one) reviews take kits as before.
  let kitQueue = null;
  // Work queue phase 2 (P2-4): the member service starts (its boot pass, the
  // arrivals due, the first reviews) before the corp plans below decide
  // whether there is a queue. While a queue is wanted and not yet decided the
  // service counts as on one, so the boot pass sets nobody off a docked
  // member's base outside it; once decided without a queue, every corp is
  // relocated as the boot pass did before.
  const queueWanted = Number(settings.planningRefreshSeconds) !== 0;
  let queueDecided = false;
  const QUEUE_PENDING = Object.freeze({ pending: true });
  // Career ladders are per corp (lib/careers): step N of an occupation flies
  // the corp's saved fitting "[Auto Corp] <Occupation> N", and members train
  // the corp's "[Auto Corp] All N" and "[Auto Corp] <Occupation> N" plans. Core's doctrine authoring validates a fit
  // strictly and refuses an illegal one, which closes that rung with a
  // warning; without core, doctrineLite builds them without validation.
  const coreDoctrine = resolveDoctrineAuthoring();
  // The doctrine authoring the ladders are built with; op squads re-author
  // hauler fits (tractor beam) with the same one.
  const ladderDoctrine = coreDoctrine || doctrineLite();
  const training = createSkillTraining({
    skillTrainingMath: engine.skillTrainingMath,
    liveFittingState: engine.liveFittingState,
    typeName,
  });
  const holdProfile = buildHoldProfile({ engine });
  const { ladders, fits: autoCorpFits } = buildCareerLadders({ engine, doctrine: ladderDoctrine, training, store, getCorporationRecord, holdProfile });
  // Operation centers (step 1): the stations the corp works from, set by the
  // CEO through corp planning. Built before the corp home, which picks the
  // closest office from them (step 2). A failure here leaves centers off:
  // goods then go to the HQ office as before.
  let centers = null;
  try {
    centers = createOperationCenters({
      getCorporationRecord,
      getCorporationOffices: (corporationID) => engine.corporationRuntimeState.getCorporationOffices(corporationID),
      getStationByID: (stationID) => placesOf(engine).placeByID(stationID),
      getSolarSystem: (systemID) => engine.worldData.getSolarSystemByID(systemID),
      jumps: jumpCount,
      repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
      table: PLANNING_TABLE,
      log,
    });
  } catch (error) {
    log.warn(`[centers] operation centers unavailable: ${error.message}`);
    centers = null;
  }
  // Built after the member service, which reaches them through closures.
  let ops = null;
  // The stacks open corp work names by itemID (buildPlanning's
  // claimedItemIDs), which a drop's Stack All never merges. Null until the
  // plans are built: until then drops do not stack.
  let claimedStacks = null;
  // /corpmember drop's key counter (devDrop below).
  let devDropSeq = 0;
  const home = createCorpHome({
    // X1-d (R34): the budget the home gives ONLY to a drop whose request says boundedFence: true (the ore buyback's GRANT, caller playerCorp.buyback); moves and every other caller keep the full fence.
    syncWaitMs: () => require("../persistenceSyncBudget").getSyncWaitMs(),
    // The closest office to where goods were found (operation centers, step 2).
    centers,
    getCorporationRecord,
    getStationByID,
    getCorporationOffices: engine.corporationRuntimeState.getCorporationOffices,
    itemStore: engine.itemStore,
    fanOfficeChanges: engine.officeObservers.fanCorporationOfficeInventoryChanges,
    // Wreck loot into the corp hangar (step 3 phase 4, lib/salvage).
    itemCustody: optionalGame("itemCustody"),
    // Hacked-can loot moves by the broker's owner transfer (explore).
    deliveryCustody: optionalGame("deliveryItemCustody"),
    // dropToHangar's own record of finished drops, in a table of its own: the
    // record is flushed before a merge, and a small table flushes cheaply.
    repo: createTableRepo(engine.gameStore, { table: HANGAR_DROPS_TABLE }),
    table: HANGAR_DROPS_TABLE,
    // What its Stack All must not merge, and the merge eve.js's StackAll makes.
    claimedItemIDs: (corporationID) => (claimedStacks ? claimedStacks(corporationID) : null),
    mergeStacks: invBrokerMerge(),
    typeName,
    log,
  });
  if (activeCorpHome && typeof activeCorpHome.stop === "function") activeCorpHome.stop();
  activeCorpHome = home;
  // Operation centers (step 4a): where miners and combat pilots live, by the
  // lowest security their hull survives in. Off without centers: everyone
  // then lives at the HQ as before.
  let basePlacement = null;
  const hullClasses = createHullClasses({
    groupNameOf: (typeID) => {
      const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
      return record ? record.groupName : null;
    },
  });
  // Step 5: a member's work area (its base's radius, its hull's floor) and
  // the systems in it. Null without placement: members work around home.
  const workAreaOf = (member) => (basePlacement ? basePlacement.workAreaOf(member) : null);
  const areaSystems = (area) => (basePlacement && area ? basePlacement.areaSystems(area) : []);
  const areaSystemsOf = (member) => {
    const area = workAreaOf(member);
    return area ? areaSystems(area) : null;
  };
  // Pilots are placed only once ops are running (ops.start below): until then
  // nobody is known to be on an op, and a pilot flying one would be moved.
  let opsRunning = false;
  // Step 10: the ore types on a system's belts (idle mining's own reads),
  // cached an hour per system. Empty until idle mining is built.
  const oreCache = new Map();
  const readOre = (id) => {
    let ore = [];
    try {
      ore = idleMining && typeof idleMining.oreTypesIn === "function" ? idleMining.oreTypesIn(id, Date.now()) : [];
    } catch (_) {
      ore = [];
    }
    oreCache.set(id, { at: Date.now(), ore });
    return ore;
  };
  const oreIn = (systemID) => {
    const id = Math.trunc(Number(systemID)) || 0;
    if (!id) return [];
    const hit = oreCache.get(id);
    if (hit && Date.now() - hit.at < 3600_000) return hit.ore;
    return readOre(id);
  };
  // Before the planner works a corp's plans out, the ore of its mining bases'
  // areas is read system by system, the thread given back between them
  // (pace.js): a system read the first time seeds its belts,
  // and an area of them read inside the plans held the server for seconds.
  // Entries read in the last 50 minutes are kept (the cache holds an hour).
  // Only while the plans lack minerals (or are not known yet): that is when
  // the proposals read the ore.
  const warmOre = async (corporationID) => {
    if (!idleMining || !basePlacement || typeof basePlacement.oreSystemsOf !== "function") return;
    const planningNow = getActivePlanning();
    const last = planningNow && typeof planningNow.getBoard === "function" ? planningNow.getBoard(corporationID) : null;
    if (last && !(last.minerals || []).some((row) => Number(row && row.short) > 0)) return;
    for (const systemID of basePlacement.oreSystemsOf(corporationID)) {
      const hit = oreCache.get(systemID);
      if (hit && Date.now() - hit.at < 50 * 60_000) continue;
      await pace();
      readOre(systemID);
    }
  };
  const oreScore = (typeID, short) => {
    try {
      return orePreference.scoreOf(typeID, short);
    } catch (_) {
      return 0;
    }
  };
  const scouting = createScouting({ repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }), table: PLANNING_TABLE, log });
  let proposals = null;
  if (centers) {
    try {
      basePlacement = createBasePlacement({
        centers,
        listMembers: (corporationID) => store.listMembers({ corporationID }),
        getCorporationRecord,
        hullClasses,
        systemsWithin: (systemID, radius) => systemsWithinJumps(engine, systemID, radius),
        securityOf: systemSecurity,
        jumps: jumpCount,
        stationsInSystem: (systemID) => engine.worldData.getStationsForSystem(systemID) || [],
        systemNameOf: systemName,
        // A pilot an op holds keeps its base until the op ends.
        onOp: (member) => Boolean(ops && ops.presenceOf(member.characterID)),
        // So does one on a PI trip (the ledger is built below, before placement first runs).
        onTrip: (member) => piHolds(ledger).onTrip(member),
        ready: () => opsRunning,
        home,
        // Step 11a: industrialists live at the industry hubs, in proportion to the open batches there.
        industryHubs: (corporationID, role) => industryHubs(centers, corporationID, role),
        workByStation: (corporationID) => {
          const planningNow = getActivePlanning();
          const board = planningNow ? planningNow.getBoard(corporationID) : null;
          if (!board) return null;
          const work = {};
          for (const job of [...(board.jobs || []), ...(board.claimed || [])]) {
            if (job.stationID) work[job.stationID] = (work[job.stationID] || 0) + 1;
          }
          return work;
        },
        // Step 10: miners may move to a base whose area holds the ore the plans lack.
        shortfallOf: (corporationID) => {
          const planningNow = getActivePlanning();
          return planningNow && planningNow.getBoard(corporationID) ? corpShortfall(corporationID).minerals : null;
        },
        oreIn,
        oreScore,
        typeName,
        repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
        table: PLANNING_TABLE,
        log,
      });
    } catch (error) {
      log.warn(`[placement] bases by survival unavailable: ${error.message}`);
      basePlacement = null;
    }
    try {
      proposals = createProposals({
        centers,
        placements: basePlacement,
        scouting,
        systemsWithin: (systemID, radius) => systemsWithinJumps(engine, systemID, radius),
        securityOf: systemSecurity,
        jumps: jumpCount,
        stationsInSystem: (systemID) => engine.worldData.getStationsForSystem(systemID) || [],
        systemNameOf: systemName,
        oreScore,
        typeName,
        repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
        table: PLANNING_TABLE,
        log,
      });
    } catch (error) {
      log.warn(`[proposals] proposals unavailable: ${error.message}`);
      proposals = null;
    }
  }
  const sourceID = identity.projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
  // The one member ledger (lib/members/memberLedger): ops, ship pickup trips and
  // every corp work system hold their members in it. A work trip claimed in
  // it cuts the member's idle window until released (lib/members/workHolds).
  // Presence follows online hours (lib/members/memberPresence): a busy member
  // shows online past its session end until it holds nothing, then goes offline.
  let presence = null;
  const tripHolds = tripHoldListener(() => simulation, log);
  const ledger = createMemberLedger({
    repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }), table: PLANNING_TABLE, log,
    onClaim: (event) => {
      try { tripHolds.onClaim(event); } finally { if (presence) presence.release(event.memberID); }
    },
    onRelease: (event) => {
      try { tripHolds.onRelease(event); } finally { if (presence) presence.release(event.memberID); }
    },
  });
  presence = createMemberPresence({
    schedule: memberSchedule,
    DeadlineQueue,
    isBusy: (characterID) => {
      const member = store.getMember(characterID);
      if (member && ledger.holder(member.corporationID, characterID)) return true;
      const hold = simulation ? simulation.holdOf(characterID) : null;
      return Boolean(hold && !hold.endedAtMs);
    },
    publish: (characterIDs) => service.publishPresence(characterIDs),
    log,
  });
  // Item 87 fixR13b: the ONE shared release-on-loss path (playerCorpLossRelease.js). Everything it reaches is
  // resolved at call time (the flights, the wings and the work trips are built after the member service). It is
  // given no money call: the loss booking in onMemberLost below is unchanged and runs once.
  const lossRelease = createLossRelease({
    flights: () => (activeCorpFlightComposition ? activeCorpFlightComposition.flights() : null),
    wings: () => activeCorpWings,
    workTrips: () => workTripsView,
    log,
  });
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: identity.pilotDirectory,
    chatRuntime: identity.chatRuntime,
    // Local and the station guest list: a member shows there as a capsuleer,
    // the same synthetic presence the LU pilots use.
    guests: identity.guests || null,
    getCorporationRecord,
    getStationByID,
    // A Members-list change notice makes clients look the character up. Raw
    // eve.js cannot resolve a synthetic member until core's identity layer
    // serves them, so the interim layer sends none.
    notifyMemberChanged: identity.interim ? null : engine.corporationNotifications.notifyCorporationMemberChanged,
    sourceID,
    presenceVisible: (characterID, atMs) => presence.resolve(characterID, atMs),
    schedule: memberSchedule,
    presenceShown: (characterID, atMs) => presence.peek(characterID, atMs),
    ladders,
    training,
    wallets,
    placement: basePlacement,
    // A relocation sweep reads each office's stock once (kitTaker is built later).
    stockPass: (fn) => (kitTaker ? kitTaker.withOfficeCounts(fn) : fn()),
    onMemberJoined: (member) => {
      if (simulation) simulation.track(member.characterID);
      presence.track(member.characterID);
      statsHooks.recordEvent(member.corporationID, member.characterID, "joined", "Joined the corp");
    },
    onMemberDeparted: (member) => {
      if (simulation) simulation.untrack(member.characterID);
      presence.untrack(member.characterID);
      if (ops) ops.onMemberDeparted(member);
      statsHooks.recordEvent(member.corporationID, member.characterID, "left", "Left the corp");
    },
    onMemberLost: (member, hull) => {
      statsHooks.recordEvent(member.corporationID, member.characterID, "ship_lost", `Lost a ${(hull && hull.name) || "ship"}`);
      // V-9: a lost corp-provided hull is a cost the wallet never sees.
      recordHullCost({ costLedger, catalog, member, hull, log });
      treasury.recordLoss({
        corporationID: member.corporationID,
        characterID: member.characterID,
        typeID: hull && hull.typeID,
        name: hull && hull.name,
      });
      const onOp = Boolean(member.lastLoss && String(member.lastLoss.key || "").startsWith("op:"));
      // A ship the corp provided pays no SRP: its replacement is a ship
      // order (decision D2). SRP stays for hulls the member brought or bought,
      // and covers ships bought from the corp (corp economy step 3a, E10; the
      // payout repays the debt first).
      if (programs && lossOf(hull).srp) {
        const filed = programs.fileClaim({ member, hull, cause: onOp ? "op" : "idle" });
        const claim = filed && filed.success && filed.data && !filed.data.duplicate ? filed.data.claim : null;
        if (claim) {
          statsHooks.recordEvent(member.corporationID, member.characterID, "srp", `SRP claim filed for the ${(hull && hull.name) || "ship"}`, Number(claim.amount) || 0);
        }
      }
      // Item 87 fixR13b: after the booking, whatever the member was doing with the lost ship ends (never throws).
      lossRelease.release(member, hull);
    },
    opPresence: (characterID) => (ops ? ops.presenceOf(characterID) : null),
    // Item 87 fixR6 (FINAL-87 X3; design section 4): Local and the station guest
    // list follow the real flight (op > relocation/pod > flight > home). The
    // composition exists only while flights are on; without it presence is the
    // home/op/relocation one, as before.
    flightOf: (characterID) => (activeCorpFlightComposition ? activeCorpFlightComposition.flightOf(characterID) : null),
    describeIdle: (characterID, nowMs) => (simulation ? simulation.describeMemberWindow(characterID, nowMs) : null),
    moneyFlowEnabled: () => (simulation ? simulation.moneyFlow().enabled : moneyFlowByConfig()),
    home,
    shipOrderStatus: (member) => (shipPlanning ? shipPlanning.shipOrderStatus(member.corporationID, member.characterID) : null),
    // Step 11a: an order is taken (and its pickup trip flies) where its kit is.
    hubOf: (corporationID, member) => {
      const fallback = home.resolve(corporationID);
      const order = member && member.shipOrder;
      const office = order && kitTaker ? kitTaker.kitOfficeOf(member, order) : null;
      const stationID = Number(office && office.stationID) || 0;
      if (!stationID || (fallback && fallback.stationID === stationID)) return fallback;
      const station = placesOf(engine).placeByID(stationID) || {};
      return { stationID, solarSystemID: Number(station.solarSystemID) || 0, stationName: stationNameOf(engine, stationID) };
    },
    // options.pinOwned (corp economy step 3a): pins what the member owned before the take.
    takeKit: (member, order, takeOptions) => (kitTaker
      ? kitTaker.takeKit(member, order, takeOptions)
      : Promise.resolve({ success: false, errorMsg: "PLAYER_CORP_KIT_TAKER_OFF" })),
    rearmStatus: (member, hull, options) => kitTaker ? kitTaker.rearmStatus(member, hull, options) : null,
    rearmIssuedHull: (member, hull) => kitTaker ? kitTaker.rearmIssuedHull(member, hull)
      : { success: false, pending: true, errorMsg: "PLAYER_CORP_KIT_TAKER_OFF" },
    // A pickup trip waiting at the hub gives up at once when the kit cannot be taken;
    // null while there is no kit taker yet (only the wait limit applies then).
    kitAvailable: (member, order) => (kitTaker ? kitTaker.kitAvailable(member, order) : null),
    returnShip: (member, hull) => (kitTaker
      ? kitTaker.returnShip(member, hull)
      : Promise.resolve({ success: false, errorMsg: "PLAYER_CORP_KIT_TAKER_OFF" })),
    prepareDismissalReturns: (member, key) => kitTaker
      ? kitTaker.prepareDismissalReturns(member, key)
      : { success: false, errorMsg: "PLAYER_CORP_KIT_TAKER_OFF" },
    returnDismissalItem: (member, job, entry) => kitTaker
      ? kitTaker.returnDismissalItem(member, job, entry)
      : { success: false, errorMsg: "PLAYER_CORP_KIT_TAKER_OFF" },
    dismissalOffice: member => kitTaker ? kitTaker.dismissalOffice(member) : null,
    // Kits are bought from the corp once purchases and prices exist; free until then.
    purchases: () => purchases,
    // Whether a taken ship still stands, so a take whose hangar row never landed is finished, not taken again.
    shipStands: (member, ship) => (kitTaker ? kitTaker.shipStands(member, ship) : null),
    hullBusy: (characterID, hullID) => {
      const member = store.getMember(characterID);
      return Boolean(courierWork && member && (courierWork.couriers.isFlying(member.corporationID, characterID, hullID) ||
        courierWork.centerHauls.isFlying(member.corporationID, characterID, hullID) ||
        (courierWork.piPickups && courierWork.piPickups.isFlying(member.corporationID, characterID, hullID))));
    },
    // A ship pickup trip holds its member in the ledger (kind "kit"), and a
    // member holding anything (an op, a trip, an install) starts none.
    ledger,
    // Without a kit taker no pickup trip starts (the pilot would wait at the hub for good).
    canTakeKits: () => Boolean(kitTaker),
    // Work queue phase 2 (P2-3, P2-4): with the queue, kits are taken, and pickup trips and relocations start, only through it.
    queue: () => kitQueue || (queueWanted && !queueDecided ? QUEUE_PENDING : null),
    DeadlineQueue,
    typeName,
    log,
  });
  hold.held = holdMemberChanges({
    service, projection: identity.projection, headquarters, sourceID, log,
  });
  const started = await service.start();
  // A yield after the boot pass, and one more below before the work runtimes
  // are built; from the simulation's start (which starts the pass loop) to the
  // end, start runs in one go as before.
  await pace();
  // The directory was just published from the schedule for everyone; arm the logon/logoff deadlines once.
  presence.start(store.listMembers().filter((member) => member.state === "active").map((member) => member.characterID));
  // A live change of the skill training speed re-anchors members' training,
  // as for players, so no time is charged at the new rate retroactively.
  engineApi.skillTrainingControl.registerTrainingSpeedOwner(
    "playerCorporations", (change) => service.prepareTrainingSpeedChange(change),
  );
  commands.setActiveService(service);

  // Members act through raw eve.js's own entry points with a stand-in
  // session (lib/standin). Off without luFleetCore's standIn layer.
  const standIn = buildStandIn({ engine, store, wallets, training, ladders, getCorporationRecord, getStationByID, sourceID });

  const receipts = optionalGame("walletAuthorityReceiptState");
  const corpWallet = {
    getBalance: (corporationID, division) => engine.corpWalletState.getCorporationWalletBalance(corporationID, division),
    // A corp wallet command's receipt, or null; read only (the join bonus).
    ...(receipts && typeof receipts.findOwnerReceipt === "function" ? {
      receiptOf: (corporationID, commandID) => receipts.findOwnerReceipt({ kind: "corporation", ownerID: corporationID }, commandID),
    } : {}),
    adjust: (corporationID, division, delta, walletOptions, metadata) =>
      engine.corpWalletState.adjustCorporationWalletDivisionBalanceAsync(corporationID, division, delta, walletOptions, metadata),
    // Between two divisions of one corp (the blueprint fund): one wallet command, journaled on both.
    // Left out on an eve.js without it, so the fund stays off there.
    ...(typeof engine.corpWalletState.transferCorporationWalletBalanceAsync === "function" ? {
      transfer: (corporationID, fromKey, toKey, amount, description) =>
        engine.corpWalletState.transferCorporationWalletBalanceAsync(corporationID, fromKey, corporationID, toKey, amount, { description }),
    } : {}),
  };
  // Members buy their kits (corp economy step 3a): what their wallets owe the
  // corp is collected into the master wallet.
  try {
    purchases = createMemberPurchases({
      store, wallets, corpWallet, prices: () => memberPrices, ledger, log,
      // A PI pilot keeps its open PI setup fees and changes in its wallet (planetary industry, buildPi).
      piOpenFees: (corporationID, characterID) => piOpenFeesOf(piView, corporationID, characterID),
      // A supply buy is handed to the save journal before ammoUse marks its event
      // charged (another table); never a synchronous flush on the game thread.
      walletsDurable: typeof store.handoffWallets === "function" ? () => store.handoffWallets() : null,
    });
    wallets.setCollector((characterID) => purchases.collect(characterID));
    setActivePurchases(purchases);
    purchases.sweep().catch((error) => log.warn(`member payments not collected at start: ${error.message}`));
    // Supply buys start no collect of their own (corp economy step 3c): this sweep collects them in
    // one batch per member, only for the members whose supplies took ISK since the last pass.
    startSupplySweep(purchases, { log });
  } catch (error) {
    purchases = null;
    log.warn(`member purchases unavailable (kits stay free): ${error.message}`);
  }
  programs = createPrograms({
    store,
    payGate,
    durable: payDecisionDurable,
    corpWallet,
    getCorporationRecord,
    home,
    wallets,
    // A hull's value for SRP: the economy catalog's price. Nothing is bought.
    hullValue: (typeID) => {
      const good = catalog.getGood(typeID);
      return good && good.priceAnchor > 0 ? good.priceAnchor : 0;
    },
    hullClassOf,
    systemName,
    moneyFlowEnabled: () => (simulation ? simulation.moneyFlow().enabled : moneyFlowByConfig()),
    log,
  });
  commands.setActivePrograms(programs, {
    // Dev only (/corpmember fund): creates ISK in a corp division. Refused
    // unless the mod's devCommands setting is on.
    fundCorporation: (corporationID, accountKey, amount, characterID) => {
      if (settings.devCommands !== true) return Promise.resolve({ success: false, errorMsg: "DYNAMIC_CORP_DEV_COMMANDS_OFF" });
      return corpWallet.adjust(corporationID, accountKey, amount, {
        description: "Dev grant",
        entryTypeID: 10,
        ownerID1: characterID || corporationID,
        ownerID2: corporationID,
        referenceID: corporationID,
      }, { commandID: `pcp-dev-fund:${corporationID}:${Date.now()}`, source: "player-corp-dev-fund" });
    },
  });
  const reputation = createReputation({ log });
  for (const input of treasury.reputationInputs({ corpWalletTotal })) reputation.register(input);
  for (const input of programs.reputationInputs()) reputation.register(input);
  const recruitment = createRecruitment({
    store,
    recruitmentRate: () => require("./config").recruitmentRateOf(require("../../config")),
    confirmAcceptance: () => store.flushWallets("corp.recruit.accept"),
    members: service,
    ladders,
    reputation,
    corpWallet,
    getCorporationRecord,
    getSolarSystemByID: engine.worldData.getSolarSystemByID,
    playerMemberCount: (corporationID) => engine.corporationState.getCharacterIDsInCorporation(corporationID).length,
    skillLevel,
    memberBonusPerLevel: (typeID) => (engine.liveFittingState.getTypeDogmaAttributes(typeID) || {})[MEMBER_BONUS_ATTRIBUTE_ID],
    notifyCEO: (notice) => {
      const { title, body } = buildApplicantMail(notice);
      return engine.mailState.sendMail({
        senderID: notice.corporationID,
        toCharacterIDs: [notice.ceoID],
        title,
        body,
        saveSenderCopy: false,
        statusMask: engine.mailState.MAIL_STATUS_MASK_AUTOMATED,
      });
    },
    log,
  });
  commands.setActiveRecruitment(recruitment);
  const recruitmentStarted = recruitment.start().data;
  // A second yield before the work runtimes are built: the presence deadlines
  // armed above are minutes away, and their handler reads the simulation only
  // when it exists. From the simulation's start on, the rest runs in one go.
  await pace();
  const getScene = (systemID) => {
    const scenes = engine.space && engine.space.scenes;
    return scenes && typeof scenes.get === "function" ? scenes.get(systemID) || null : null;
  };
  // Miners take the ore the corp plans lack first (lib/jobs/orePreference):
  // the board's mineral shortfall of every corp headquartered in the
  // miner's home system.
  const orePreference = createOrePreference({
    shortfallForSystem: (systemID) => {
      const planningNow = getActivePlanning();
      if (!planningNow) return {};
      const short = {};
      for (const corporationID of new Set(store.listMembers({}).map((member) => member.corporationID))) {
        const corporation = getCorporationRecord(corporationID);
        const station = corporation && corporation.stationID ? getStationByID(corporation.stationID) : null;
        if (!station || Number(station.solarSystemID) !== Number(systemID)) continue;
        const board = planningNow.getBoard(corporationID);
        for (const row of (board && board.minerals) || []) short[row.typeID] = (short[row.typeID] || 0) + row.short;
      }
      return short;
    },
    materialsOf: (typeID) => game("reprocessingStaticData").getTypeMaterials(typeID),
    portionSize: (typeID) => (engine.itemTypeRegistry.resolveItemByTypeID(typeID) || {}).portionSize,
    volume: (typeID) => (engine.itemTypeRegistry.resolveItemByTypeID(typeID) || {}).volume,
    log,
  });
  let idleMining;
  let idleMiningNote = "on";
  try {
    idleMining = orePreference.wrapIdleMining(buildIdleMining({
      engine,
      getScene,
      orderMineables: (mineables, usual) => orePreference.order(mineables, usual),
    }));
  } catch (error) {
    idleMiningNote = `OFF (${error.message})`;
    log.warn(`idle mining unavailable: ${error.message}`);
    idleMining = createIdleMiningUnavailable();
  }
  // Ice and gas mining (step 3): ice fields and the gas sites the corp's
  // explorers scanned out, through luFleetCore's off-grid mining (v1.4); what
  // each of a miner's ships mines, and the corp's shortfall, decide which.
  // Guarded: without it miners mine ore as before.
  let miningChoice = null;
  let siteMiningNote = "OFF";
  try {
    const built = buildIceGasMining({ engine, idleMining, orePreference, ladders, training, getExploreWork: () => {
      // Built further down (let): null until then.
      try {
        return exploreWork;
      } catch (_) {
        return null;
      }
    } });
    idleMining = built.idleMining;
    miningChoice = built.miningChoice;
    siteMiningNote = built.note;
  } catch (error) {
    siteMiningNote = `OFF (${error.message})`;
    log.warn(`ice and gas mining unavailable: ${error.message}`);
  }
  // Careers and overdue fleet chunks can spend ammo during startup. Share the
  // saved division layout with planning from the first read, before either resumes.
  const ammoRepo = createTableRepo(engine.gameStore, { table: PLANNING_TABLE });
  const corpDivisions = createDivisions({ getCorporationRecord, repo: ammoRepo, table: PLANNING_TABLE, log });
  const ammoUse = createAmmoUse({
    // X1-b: each draw's items fence is the bounded #430 one (pending = the event stays unfinished and is finished by its own replay / the next call).
    syncWaitMs: () => require("../persistenceSyncBudget").getSyncWaitMs(),
    rungOf: (member, typeID) => {
      for (const role of [member.careerRole, ...ladders.listCareers()]) {
        const rung = ladders.getLadder(role, member.corporationID).find((entry) => entry.hullTypeID === typeID);
        if (rung) return rung;
      }
      return null;
    },
    // Step 8b: the office at a base station, the HQ's with no station.
    listConsumableStacks: (corporationID, stationID) =>
      divisionStacks(engine, getCorporationRecord, corporationID, corpDivisions.flagFor(corporationID, "consumables"), stationID),
    baseStationOf: (member) => {
      const base = basePlacement ? basePlacement.baseOf(member) : null;
      return Number(base && base.stationID) || 0;
    },
    hqStationOf: (corporationID) => {
      const corporation = getCorporationRecord(corporationID);
      return Number(corporation && corporation.stationID) || 0;
    },
    itemStore: () => engine.itemStore,
    // Corp economy step 3c: the member buys the reloads taken for it; free without purchases.
    onDrawn: (corporationID, key, characterID, lines, atMs) => {
      if (!purchases) {
        if (!suppliesFreeLogged) log.warn("member purchases unavailable: supplies are handed out free");
        suppliesFreeLogged = true;
        return true;
      }
      const bought = purchases.buySupplies({ characterID, corporationID, key, lines, what: "supplies", sinceMs: atMs });
      return !bought || bought.success === true;
    },
    repo: ammoRepo,
    table: PLANNING_TABLE,
    log,
  });
  const treasuryWithAmmo = Object.freeze({
    ...treasury,
    recordWindow(window) {
      const recorded = treasury.recordWindow(window);
      let ammoPending = false;
      if (recorded && recorded.success) {
        try {
          ammoPending = ammoUse.onWindow(window, store.getMember(window.characterID)) === null;
        } catch (error) {
          log.warn(`ammo use for ${window.key} failed: ${error.message}`);
          ammoPending = true;
        }
        // Member history: the window, with its ore when the simulation's pending window is this one.
        if (!(recorded.data && recorded.data.duplicate)) {
          let ore = null;
          let place = null;
          try {
            const pending = (store.getSimulation(window.characterID) || {}).pending;
            if (pending && pending.key === window.key) ore = pending.ore || null;
            place = window.systemID ? systemName(window.systemID) : null;
          } catch (_) {
            // Recorded without the ore list.
          }
          statsHooks.recordWindow(window, { ore, place });
        }
      }
      return ammoPending ? { success: false, errorMsg: "PLAYER_CORP_AMMO_PENDING" } : recorded;
    },
  });
  // Step 3: the corp's "To Salvage" bookmark folder.
  const salvage = createSalvageBookmarks({
    bookmarks: game("bookmarkRuntimeState"),
    access: optionalGame("bookmarkRuntimeAccess"),
    notifications: game("bookmarkNotifications"),
    getCorporationRecord,
    log,
  });
  // Every corp with members has its folders (made once by its CEO), so the
  // CEO, or a player who added To Salvage, can bookmark wrecks into it before
  // any member kill. ensureFolders is cached per corp after the first success,
  // so later passes only pick up a corp that could not make them yet.
  const ensureSalvageFolders = () => {
    for (const corporationID of new Set(store.listMembers({}).map((member) => member.corporationID))) {
      salvage.ensureFolders(corporationID);
      // The explorers' Combat Sites, To Hack and Gas Sites too (exploreWork
      // is built further down).
      if (exploreWork) exploreWork.siteBookmarks.ensureFolders(corporationID);
    }
  };
  const salvageFolderTimer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.salvageFolders", ensureSalvageFolders), 60 * 1000);
  if (salvageFolderTimer && typeof salvageFolderTimer.unref === "function") salvageFolderTimer.unref();
  // Step 3 phase 4: logistics pilots salvage the To Salvage sites off grid.
  // Step 3 phase 4b: while a player is in a To Salvage system, a logistics
  // member salvages it on grid (lib/salvage/onGridSalvage); built after ops.
  let onGridSalvage = null;
  const flyingOnGrid = (characterID) => {
    const run = onGridSalvage ? onGridSalvage.isFlying(characterID) : null;
    return run ? { where: systemName(run.systemID) } : null;
  };
  const salvageWork = buildSalvageWork({ engine, salvage, home, fits: autoCorpFits, ladders, skillLevel, systemName, flyingOnGrid, areaSystems: areaSystemsOf });
  // Step 3 phase 5: explorers scan and hack sites off grid (lib/explore), as
  // far as the CEO's explorer range reaches (lib/explore/exploreSettings; set
  // through corp planning, read here even when planning is off).
  // One wallet layout for the whole runtime (owner order 57): the simulation, ops, wages and planning read the same one,
  // so a CEO change is seen by all of them at once.
  const walletLayout = createWalletLayout({
    getCorporationRecord,
    repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
    table: PLANNING_TABLE,
    log,
  });
  const exploreSettings = createExploreSettings({
    getCorporationRecord,
    repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
    table: PLANNING_TABLE,
    log,
  });
  // Corp combat missions v1 (b34): the CEO's range and top level (missions/combatMissionSettings), and what the sim reads to
  // run a combat pilot's window as a mission (missions/combatMissionWiring).
  const combatMissionSettings = createCombatMissionSettings({
    getCorporationRecord,
    repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
    table: PLANNING_TABLE,
    log,
  });
  const combatMissions = buildCombatMissionDeps({
    enabled: () => settings.combatMissions !== false,
    settings: combatMissionSettings,
    agentIndex: sharedAgentIndex(engineApi),
    systemsWithin: (systemID, radius) => systemsWithinJumps(engine, systemID, radius),
    getAgentByID: (agentID) => engineApi.agentAuthority.getAgentByID(agentID) || null,
    isOrdinarySecurityAgent: (record) => engineApi.missionAuthority.isOrdinarySecurityAgent(record),
    payTable: () => {
      const catalog = luMissionsContent.catalogFor(luMissionsCombatCatalog.CATALOG_FILE);
      return (catalog && catalog.pay) || {};
    },
    techLevelOf: (typeID) => Number((engine.liveFittingState.getTypeDogmaAttributes(typeID) || {})[TECH_LEVEL_ATTRIBUTE_ID]) || 1,
    // X1-a: the member LP credit takes the bounded #430 fence (pending = retry the same key later, no second credit).
    adjustLp: (characterID, issuerCorpID, delta, options) =>
      engineApi.lpWalletState.adjustCharacterWalletLPBalanceDurable(characterID, issuerCorpID, delta,
        { ...options, syncWaitMs: require("../persistenceSyncBudget").getSyncWaitMs(), caller: "playerCorp.lp" }),
    // The corp's LP tax on mission LP, by the stock rule.
    computeCorporationTax: (profile, currency, gross) => engineApi.corporationTax.computeCorporationTax(profile, currency, gross),
    isNpcCorporationID: (corporationID) => engineApi.corporationState.isNpcCorporationID(corporationID),
    adjustCorpLp: (corporationID, issuerCorpID, delta, options) =>
      engineApi.lpWalletState.adjustCorporationWalletLPBalance(corporationID, issuerCorpID, delta, options),
    // 87 lane C (Q5): the member's Center Radius is the effective agent range.
    centers,
    basePlacement,
    log,
  });
  // Step 3 phase 6: while a player is in a system with a safe data or relic
  // site, an explorer hacks it on grid (lib/explore/onGridExplore); built after ops.
  let onGridExplore = null;
  const exploreFlying = (characterID) => {
    const run = onGridExplore ? onGridExplore.isFlying(characterID) : null;
    return run ? { where: systemName(run.systemID) } : null;
  };
  let exploreWork = null;
  try {
    exploreWork = buildExploreWork({
      engine,
      home,
      systemName,
      memberActive: (characterID, corporationID) => {
        const member = store.getMember(characterID);
        return Boolean(member && member.state === "active" && Number(member.corporationID) === Number(corporationID));
      },
      getCorporationRecord,
      notifications: game("bookmarkNotifications"),
      settings: (corporationID) => exploreSettings.of(corporationID),
      flyingOnGrid: exploreFlying,
      areaSystems: areaSystemsOf,
      scouting,
      oreIn,
    });
  } catch (error) {
    log.warn(`[Wiring] explorer work unavailable: ${error.message}`);
  }
  if (exploreWork && exploreWork.lootReceipts) {
    const lootReceipts = exploreWork.lootReceipts;
    lootReceipts.pruneLeftovers();
    const lootReceiptTimer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.lootReceiptSweep", () => lootReceipts.sweep()), 5 * 60 * 1000);
    if (lootReceiptTimer && typeof lootReceiptTimer.unref === "function") lootReceiptTimer.unref();
  }
  const oreRoutes = centers ? routingFor(engine, centers, getCorporationRecord) : null;
  // 73 (owner rule 6 Dec 02:12; design CORP-DANGER-DESIGN r2): corp pilots
  // outside an op react to danger like faction pilots. Memory only; the hard
  // hull seams are set once the squads and presences exist (below). The module
  // reads livingPilotEvents itself and feeds the shared danger map through
  // calls.emitAttack (never calls.report: no LU force answers a corp).
  if (activePlayerCorpDanger) activePlayerCorpDanger.shutdown();
  activePlayerCorpDanger = createPlayerCorpDanger({
    getScene,
    getCorporationRecord,
    // Highsec only PREPARES a corp hull; low/null leaves at once (as workers).
    isLawful: (systemID) => {
      const security = systemSecurity(systemID);
      return Number.isFinite(security) ? security >= 0.5 : false;
    },
    on: (name, fn) => engineApi.livingPilotEvents.on(name, fn),
    onAttack: (fn) => {
      const calls = (() => { try { return require("../../modApi").livingCombatPilots?.calls; } catch (_) { return null; } })();
      return calls && calls.onAttack ? calls.onAttack.subscribe(fn) : () => {};
    },
    emitAttack: (event) => {
      const calls = (() => { try { return require("../../modApi").livingCombatPilots?.calls; } catch (_) { return null; } })();
      return Boolean(calls && calls.emitAttack && calls.emitAttack(event));
    },
    controllerOf: (entityID) => {
      try { return require("../../modApi").npcService.getControllerByEntityID(Math.trunc(Number(entityID) || 0)); } catch (_) { return null; }
    },
    isFactionHostile: (characterID, factionID, nowMs) => {
      try {
        return engineApi.factionHostilityRuntime.isHostile(characterID, factionID, nowMs) === true;
      } catch (_) { return false; }
    },
    sameGrid: (a, b) => {
      if (!a || !b) return false;
      const half = engineApi.gridBubbles.GRID_BUBBLE_BOX_METERS / 2;
      return Math.abs((Number(a.x) || 0) - (Number(b.x) || 0)) <= half &&
        Math.abs((Number(a.y) || 0) - (Number(b.y) || 0)) <= half &&
        Math.abs((Number(a.z) || 0) - (Number(b.z) || 0)) <= half;
    },
    // The scene clock stamps a shot; the LU runtime clock runs the holds.
    sceneNow: (scene, fallback) => (scene && typeof scene.getCurrentSimTimeMs === "function"
      ? Number(scene.getCurrentSimTimeMs()) : fallback),
    // The faction shelter's own attacker test: a drone counts as its source
    // ship, a capsule is gone (livingFlightEscape.attackersPresent).
    sourceShipID: (entity) => {
      try { return engineApi.npcThreatMemory.sourceShipID(entity); } catch (_) { return 0; }
    },
    isCapsuleTypeID: (typeID) => {
      try { return engineApi.itemStore.isCapsuleTypeID(typeID) === true; } catch (_) { return false; }
    },
    // The same burn-out the faction worker ladder flies (design answer 5:
    // never recoded; the runtime exports it for these hulls).
    burnAway: (scene, entity, point) => {
      const runtime = (() => { try { return engineApi.space; } catch (_) { return null; } })();
      const burn = (() => { try { return engineApi.livingUniverseRuntime?.pilots?.burnAway; } catch (_) { return null; } })();
      if (!runtime || typeof burn !== "function" || !entity) return false;
      const flight = { currentSystemID: Math.trunc(Number(entity.systemID) || Number(scene && scene.systemID) || 0) };
      burn(runtime, flight, scene, entity, point);
      return true;
    },
    log,
    pilot: (fields) => require("../livingPilotLog/livingPilotLog").logPilotState(fields),
    now: () => Date.now(),
    // The faction runtime owns the attacker window (livingHostilityMinutes).
    hostilityMs: engineApi.factionHostilityRuntime.getHostilityWindowMs(),
  });
  activePlayerCorpDanger.attach();
  // The trip planner couriers and center hauls read (never waits; the caller
  // decides whether the detour fits its own time).
  dangerTripPlanner = (corporationID, fromSystemID, toSystemID) => {
    const danger = activePlayerCorpDanger;
    const from = Math.trunc(Number(fromSystemID) || 0), to = Math.trunc(Number(toSystemID) || 0);
    if (!danger || !from || !to || from === to) return null;
    const topology = game("marketTopology");
    const normal = topology && typeof topology.getShortestPath === "function"
      ? topology.getShortestPath(from, to) || [] : [];
    if (!Array.isArray(normal) || normal.length < 3) return null;
    const worldData = engine.worldData;
    const neighbors = (systemID) => {
      try {
        return (worldData.getStargatesForSystem(systemID) || [])
          .map((gate) => Math.trunc(Number(gate && gate.destinationSolarSystemID) || 0)).filter(Boolean);
      } catch (_) { return []; }
    };
    const map = dangerMapLib.shared();
    const factions = danger.dangerFactionIDsOf(corporationID);
    const nowMs = Date.now();
    let best = null;
    for (const factionID of factions) {
      let planned = null;
      try { planned = map.planRoute({ factionID, systemIDs: normal, neighbors, nowMs }); } catch (_) { planned = null; }
      if (!planned || planned.detoured !== true || planned.blocked === true || !Array.isArray(planned.systemIDs)) continue;
      const route = planned.systemIDs;
      // The detour must be clean for the corp's every id (own + aligned).
      const clean = route.slice(1, -1).every((systemID) => factions.every((other) =>
        !map.isRed(other, systemID, nowMs) && !map.isBlocked(systemID)));
      if (!clean) continue;
      if (!best || route.length < best.length) best = route;
    }
    if (!best) return null;
    return { jumps: best.length - 1, detoured: true, systemIDs: best };
  };
  // b33 corp mining in view: the members' everyday mining, flown on grid for an
  // observer (setting playerCorpIdleOnGrid); the squads below read it.
  idlePresence = createIdlePresence({
    store,
    getScene,
    enabled: () => settings.idleOnGrid !== false,
    // 73: sheltering under danger still counts as on-grid time (no ore),
    // in the system the hold belongs to only.
    held: (characterID, systemID) => Boolean(activePlayerCorpDanger &&
      activePlayerCorpDanger.isHeld(characterID, systemID)),
  });
  simulation = createSimulation({
    payGate,
    durable: payDecisionDurable,
    acceptedOpOf: member => ops?.acceptedCareerHold?.(member.characterID) || null,
    acceptedReleaseOf: (member, opID) => ops?.acceptedCareerRelease?.(member, opID),
    walletLayout,
    store,
    onGrid: idlePresence,
    // 73: the off-grid miner pick reads the danger map (skip red, wait, allRedMine).
    danger: activePlayerCorpDanger,
    members: service,
    ladders,
    idleMining,
    // Idle ore always goes to the corp buyback, valued at the real market.
    oreMarket: createIdleOreMarket({ realMarket, catalogPrice: (typeID) => {
      const good = catalog.getGood(Number(typeID) || 0);
      return Number(good && good.priceAnchor) || 0;
    },
    // Step 11b: with a trade center, the trade hub nearest the member's base prices it.
    tradeStationFor: oreRoutes ? (corporationID, homeStationID) => (oreRoutes.hasRemote(corporationID, "trade")
      ? ((oreRoutes.ordered(corporationID, "trade", homeStationID)[0]) || {}).stationID || 0 : 0) : null }),
    wallets,
    corpWallet,
    treasury: treasuryWithAmmo,
    getCorporationRecord,
    DeadlineQueue,
    createRandom,
    moneyFlowByConfig,
    systemName,
    // The window's ore rows carry their type names for the corp window's miner rows.
    typeName,
    hullClassOf,
    systemSecurity,
    manufacturing: corpJobsManufacturing(buildIdleManufacturing({ engine, catalog, getStationByID })),
    programs: buybackToIndustry(programs, () => jobDivisions),
    salvageWork,
    exploreWork,
    miningChoice,
    combatMissions,
    waitingForBase: (member) => Boolean(basePlacement && basePlacement.isWaiting(member)),
    workAreaOf: basePlacement ? workAreaOf : null,
    areaSystems: basePlacement ? areaSystems : null,
    miningHullClassOf: (hull) => {
      const cls = hullClasses.classOf({ careerRole: "miner" }, hull);
      return cls ? cls.hullClass : null;
    },
    setActiveHull: (characterID, hullID) => service.setActiveHull(characterID, hullID),
    // 87 lane A2: the flight side (movers, miner flight) arrives lazily - the
    // runtime is built after this engine.
    flightDeps: () => activeCorpFlightComposition,
    // Member schedules (lib/members/memberSchedule): offline members settle no idle window.
    schedule: memberSchedule,
    log,
  });
  commands.setActiveSimulation(simulation, {
    treasury,
    corpWalletDivisions: (corporationID) => engine.corpWalletState.getCorporationWalletDivisionsInfo(corporationID),
    setCorporationTaxRate: (corporationID, taxRate) =>
      engine.corporationRuntimeState.updateCorporationRecord(corporationID, { taxRate }),
  });
  // ---- operations ----
  // On grid (squads) only with luFleetCore's managed fleet engine; without it
  // ops run virtually, as LU's do with no squads adapter. Fleet ops and roams
  // fly under LU's alliance AI fleet supervisor (buildCombatDeps).
  const core = getCore();
  // A lost hull's wreck belongs to its member and the corp (lib/salvage/memberWrecks).
  const memberWrecks = buildMemberWrecks(getCorporationRecord);
  // Op hulls about to die warp out (luFleetCore contract 1.2): on only when
  // core offers it and the opHullEscape and pilotBrain settings are on.
  const hullEscape = createHullEscape({ getCore, coreHas, settings: () => settings, log });
  function findIssuedHull(op, attendee) {
    const member = store.getMember(attendee.characterID);
    const hull = member?.hangar.find(row => row.hullID === attendee.hullID);
    if (member?.corporationID !== op.corporationID || hull?.itemID !== attendee.issuedHullItemID ||
        hull?.typeID !== attendee.shipTypeID || !["issued", "corp"].includes(hull.source)) return null;
    const ownerID = hull.source === "issued" ? member.characterID : member.corporationID;
    const item = engine.itemStore.findItemById(hull.itemID);
    return item?.ownerID === ownerID && item.typeID === hull.typeID ? item : null;
  }

  function readIssuedFlightFit(item) {
    const items = engine.itemStore;
    const fitting = engine.liveFittingState;
    const quantityOfRow = row => Number(row.stacksize ?? row.quantity);
    const modules = fitting.getFittedModuleItems(item.ownerID, item.itemID).map(row => ({
      sourceItemID: row.itemID, typeID: row.typeID, flagID: row.flagID, moduleState: fitting.getItemModuleState(row),
    }));
    const charges = fitting.getLoadedChargeItems(item.ownerID, item.itemID).map(row => ({
      typeID: row.typeID, moduleFlagID: row.flagID,
      quantityPerModule: quantityOfRow(row), singleton: Number(row.singleton) === 1,
    }));
    const cargo = items.listContainerItems(item.ownerID, item.itemID, items.ITEM_FLAGS.CARGO_HOLD).map(row => ({
      typeID: row.typeID, flagID: row.flagID, quantity: quantityOfRow(row), singleton: Number(row.singleton) === 1,
    }));
    return { itemID: item.itemID, modules, charges, cargo };
  }

  function readIssuedMiningFit(op, attendee) {
    const item = findIssuedHull(op, attendee);
    if (!item || item.locationID !== attendee.homeStationID || item.flagID !== engine.itemStore.ITEM_FLAGS.HANGAR) return null;
    const fit = readIssuedFlightFit(item);
    return { fit, condition: engine.itemStore.getShipConditionState(item), characterID: attendee.characterID, opID: op.opID };
  }

  // A saved receipt or deletion can already be durable while unrelated item
  // writes keep the table busy. Confirm this row and its custody in SQLite.
  const issuedAmmoSession = require("node:crypto").randomUUID();
  const recoveringIssuedAmmo = new Map();
  const detachedIssuedFlightsByScene = new WeakMap();

  function recoverUnfiredIssuedAmmo(op, attendee, root) {
    const marker = root.issuedCombatAmmo;
    const saved = recoveringIssuedAmmo.get(root.itemID);
    if (!marker?.pending && !saved) return true;
    const { isDeepStrictEqual } = require("node:util");
    const items = engine.itemStore;
    function sameOwner(receipt) {
      return receipt?.schema === 1 && receipt.opID === op.opID &&
        receipt.characterID === attendee.characterID && receipt.corporationID === op.corporationID;
    }
    if (saved) {
      if (!isDeepStrictEqual(marker, saved.previous) ||
          !confirmIssuedAmmoReceipt(root, saved.previous, "corp.combat.issuedAmmoRecovery")) return false;
      recoveringIssuedAmmo.delete(root.itemID);
      return false; // caller must reread the restored original item
    }
    const pending = marker.pending;
    const previous = pending.previous || undefined;
    if (!sameOwner(marker) || (previous && (!sameOwner(previous) || previous.pending)) ||
        typeof pending.session !== "string" || pending.session === issuedAmmoSession ||
        pending.ownerID !== root.ownerID || pending.locationID !== root.locationID ||
        pending.flagID !== root.flagID || pending.typeID !== root.typeID ||
        !Array.isArray(pending.after) || !Array.isArray(pending.restore) || pending.restore.length === 0) return false;
    const flags = new Set(pending.after.map(row => row.flagID));
    for (const row of pending.restore) flags.add(row.flagID);
    const physical = [...flags].flatMap(flag => items.listContainerItems(root.ownerID, root.itemID, flag))
      .filter(row => row.categoryID === 8 && Number(row.singleton) === 0);
    const amounts = new Map();
    for (const row of physical) {
      const key = row.typeID + ":" + row.flagID;
      amounts.set(key, (amounts.get(key) || 0) + Number(row.stacksize ?? row.quantity));
    }
    if (amounts.size !== pending.after.length ||
        !pending.after.every(row => amounts.get(row.typeID + ":" + row.flagID) === row.quantity)) return false;
    const resumed = items.consumeInventoryItemStacksAtomic([], {
      producedStacks: pending.restore.map(row => ({ ...row, ownerID: root.ownerID, locationID: root.itemID })),
      associatedUpdates: [{ itemID: root.itemID, expectedItem: root, updater: item => {
        const { issuedCombatAmmo, ...rest } = item;
        return previous ? { ...rest, issuedCombatAmmo: previous } : rest;
      } }],
    });
    if (resumed?.success !== true) return false;
    recoveringIssuedAmmo.set(root.itemID, { previous });
    engine.durableHandoff.handoffFence(engine.gameStore, "items", { caller: "corp.combat.issuedAmmoRecovery" });
    return false;
  }

  function confirmIssuedAmmoReceipt(item, marker, caller) {
    const repo = engine.gameStore;
    const saved = repo.readPersisted("items", "/" + item.itemID);
    const durable = saved.success && saved.data;
    if (durable && durable.itemID === item.itemID && durable.ownerID === item.ownerID &&
      durable.typeID === item.typeID && durable.locationID === item.locationID && durable.flagID === item.flagID &&
      require("node:util").isDeepStrictEqual(durable.issuedCombatAmmo, marker)) return true;
    const fence = engine.durableHandoff.handoffFence(repo, "items", { caller });
    return fence.success && fence.durable;
  }

  function issuedFlightMarkers(item) {
    const marker = item?.issuedCombatAmmo;
    if (!marker) return [];
    const { unresolvedFlights, ...owner } = marker;
    const accepted = Object.entries(unresolvedFlights || {}).map(([token, dispatch]) => ({ ...owner, token, dispatch }));
    return [...accepted, marker];
  }

  function changeFlightDispatch(marker, token, dispatch) {
    return token === marker.token ? { ...marker, dispatch } : {
      ...marker, unresolvedFlights: { ...marker.unresolvedFlights, [token]: dispatch },
    };
  }

  function readRetainedWreck(scope) {
    const matches = wreck => {
      const victory = wreck?.issuedVictory;
      return wreck?.sourceEntityID === scope.targetID && wreck.sourceTypeID === scope.targetTypeID &&
        wreck.systemID === scope.systemID && wreck.sceneKey === scope.sceneKey &&
        victory?.retainedActor === true && victory.birth === scope.nativeBirth && victory.targetID === scope.targetID &&
        victory.contentKey === scope.siteContentKey && victory.kill?.origin?.entityID === scope.targetID &&
        victory.kill.origin.dungeonSiteInstanceID === scope.siteInstanceID;
    };
    const rows = game("nativeNpcStore").listNativeWrecksMatching(matches);
    if (rows.length !== 1) return null;
    const saved = engine.gameStore.readPersisted("npcWrecks", "/wrecks/" + rows[0].wreckID);
    return saved.success && matches(saved.data) ? saved.data : null;
  }

  function issuedVictoryOf(item, marker = item?.issuedCombatAmmo) {
    const scope = marker?.dispatch?.scope;
    if (!scope?.nativeBirth) return null;
    if (scope.authored) {
      if (marker.pending) return null;
      const instance = game("dungeonRuntime").getPersistedInstance(scope.siteInstanceID);
      const victory = game("corpCombatReceipts").readIssuedEncounterDeath(instance, scope);
      return victory?.wreckPublished && victory.token === marker.token && victory.hullItemID === item.itemID && victory.opID === marker.opID &&
        victory.corporationID === marker.corporationID && victory.characterID === marker.characterID ? victory : null;
    }
    if (scope.retainedActor && !marker.pending) {
      const proof = game("corpCombatReceipts").retainedWreckProof(item, marker);
      if (proof?.outcome === "victory" &&
          confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.retainedWreckHandoff")) return proof.victory;
      const instance = game("dungeonRuntime").getPersistedInstance(scope.siteInstanceID);
      if (!instance) {
        // Site teardown releases the wreck from its dungeon scope. Its
        // original death receipt retains the exact instance and target birth.
        const wreck = readRetainedWreck(scope);
        return wreck?.issuedVictory.token === marker.token ? readIssuedVictory(wreck.wreckID) : null;
      }
      const retirement = instance.spawnState?.requiredActorRetirements?.[scope.siteContentKey];
      const victory = retirement?.issuedVictory;
      return instance.solarSystemID === scope.systemID && retirement?.reason === "destroyed" &&
        retirement.entityID === scope.targetID && retirement.typeID === scope.targetTypeID &&
        victory?.token === marker.token && victory.birth === scope.nativeBirth &&
        victory.hullItemID === item.itemID && victory.opID === marker.opID &&
        victory.corporationID === marker.corporationID && victory.characterID === marker.characterID
        ? victory : null;
    }
    const native = game("nativeNpcStore");
    if (native.getNativeEntity(scope.targetID)) return null;
    const rows = native.listNativeWrecksMatching(row => row.sourceEntityID === scope.targetID &&
      row.issuedVictory?.token === marker.token && row.issuedVictory.hullItemID === item.itemID);
    if (rows.length !== 1) return null;
    return readIssuedVictory(rows[0].wreckID);
  }

  function readIssuedVictory(wreckID) {
    const saved = engine.gameStore.readPersisted("npcWrecks", "/wrecks/" + wreckID);
    const wreck = saved.success && saved.data;
    const victory = wreck?.issuedVictory;
    if (!victory) return null;
    const hull = engine.itemStore.findItemById(victory.hullItemID);
    const marker = issuedFlightMarkers(hull).find(entry => entry.token === victory.token);
    const scope = marker?.dispatch?.scope;
    if (!scope || marker.pending || marker.token !== victory.token || marker.opID !== victory.opID ||
        marker.corporationID !== victory.corporationID || marker.characterID !== victory.characterID ||
        scope.nativeBirth !== victory.birth || Number(scope.targetID) !== Number(wreck.sourceEntityID) ||
        scope.systemID !== wreck.systemID || scope.sceneKey !== wreck.sceneKey) return null;
    return { ...victory, wreckID, flightTokens: issuedFlightMarkers(hull).map(entry => entry.token) };
  }

  function readIssuedDungeonVictory(hullItemID, token) {
    const hull = engine.itemStore.findItemById(hullItemID);
    const marker = issuedFlightMarkers(hull).find(entry => entry.token === token);
    if (!marker?.dispatch?.scope?.authored && !marker?.dispatch?.scope?.retainedActor) return null;
    const victory = issuedVictoryOf(hull, marker);
    if (!victory || !confirmIssuedAmmoReceipt(hull, hull.issuedCombatAmmo, "corp.combat.issuedAmmoProof")) return null;
    return { ...victory, flightTokens: issuedFlightMarkers(hull).map(entry => entry.token) };
  }

  function confirmIssuedNativeDelivery(item) {
    return issuedFlightMarkers(item).every(marker => confirmOneIssuedDelivery(item, marker));
  }

  function confirmOneIssuedDelivery(item, marker) {
    const dispatch = marker?.dispatch;
    const scope = dispatch?.scope;
    if (!scope?.nativeBirth || !(scope.kind === "turret" && dispatch.shot?.hit || scope.kind === "missile" && dispatch.flight)) return true;
    const retainedProof = scope.retainedActor && game("corpCombatReceipts").retainedWreckProof(item, marker);
    if (retainedProof?.outcome === "impact" || retainedProof?.outcome === "miss") {
      return confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.retainedWreckHandoff");
    }
    if (retainedProof?.outcome !== "victory" && scope.kind === "missile" && dispatch.flightEnd?.reason === "recipient-replaced") {
      return confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedDeliveryRecovery");
    }
    if (retainedProof?.outcome !== "victory" && scope.kind === "missile" && ["expired", "target-missing"].includes(dispatch.flightEnd?.reason)) {
      return confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedDeliveryRecovery");
    }
    const victory = issuedVictoryOf(item, marker);
    if (victory) {
      if (!victory.kill) return true;
      const savedOp = engine.gameStore.readPersisted("playerCorpMembers", "/ops/" + victory.corporationID);
      const credited = savedOp.success && savedOp.data?.ops?.[victory.opID];
      const matchesSite = credited?.type === "fleet" && credited.target?.instanceID === victory.kill.origin?.dungeonSiteInstanceID;
      if (victory.authored && matchesSite) return Boolean(credited.creditedLiveSiteEntities?.includes(victory.kill.origin.authoredSlot));
      if (victory.retainedActor && matchesSite) return Boolean(credited.creditedLiveSiteEntities?.includes(victory.targetID));
      return savedOp.success && (credited?.creditedIssuedVictories?.[victory.hullItemID] === victory.token ||
        credited?.creditedIssuedVictoryTokens?.[victory.hullItemID]?.includes(victory.token));
    }
    if (scope.authored) {
      const instance = game("dungeonRuntime").getPersistedInstance(scope.siteInstanceID);
      const hit = game("corpCombatReceipts").readIssuedEncounterHit(instance, scope, item.itemID, marker.token);
      return Boolean(hit?.token === marker.token && hit.opID === marker.opID && hit.characterID === marker.characterID);
    }
    const saved = engine.gameStore.readPersisted("npcEntities", "/entities/" + scope.targetID);
    const target = saved.success && saved.data;
    const latest = target?.corpIssuedVolleyByHull?.[item.itemID];
    const received = latest?.token === marker.token ? latest : latest?.priorImpacts?.[marker.token];
    const applied = typeof marker.token === "string" && target?.transient === false && target.createdAtMs === scope.nativeBirth &&
      Number(target.typeID) === Number(scope.targetTypeID) && Number(target.systemID) === Number(scope.systemID) &&
      received?.token === marker.token && received.opID === marker.opID && received.characterID === marker.characterID;
    return confirmIssuedImpactOrWreck(item, marker, applied, {
      listWrecks: game("nativeNpcStore").listNativeWrecksMatching,
      readWreck: wreckID => engine.gameStore.readPersisted("npcWrecks", "/wrecks/" + wreckID),
    });
  }

  function canCarryPaidFlights(item) {
    const root = item?.issuedCombatAmmo;
    return root && !root.pending && issuedFlightMarkers(item)
      .every(marker => marker.dispatch?.flight || confirmOneIssuedDelivery(item, marker));
  }

  function ordinaryRecallFlightEnd(scope, dispatch, stored) {
    const plan = game("corpCombatReceipts").publishedRecallEncounter(scope);
    if (!plan) return null;
    const target = stored.success && stored.data;
    if (game("corpCombatReceipts").matchesRecallRecipient(target, scope) && target.createdAtMs > scope.nativeBirth) {
      return { reason: "recipient-replaced", replacedByBirth: target.createdAtMs };
    }
    // Neither an unloaded grid nor a failed read is evidence of retirement.
    // An ordinary published membership no longer listing the original hull,
    // plus a durable absence and no live owner, is a terminal result.
    if (!stored.success && stored.errorMsg === "ENTRY_NOT_FOUND" &&
        Array.isArray(plan.remainingEntityIDs) && !plan.remainingEntityIDs.includes(scope.targetID) &&
        !game("nativeNpcStore").getNativeEntity(scope.targetID)) {
      return { reason: "target-missing", elapsedTicks: Number(dispatch.flight.elapsedTicks) || 0 };
    }
    return null;
  }

  function settleRetiredIssuedFlights(item) {
    const root = item.issuedCombatAmmo;
    if (!root || root.pending) return item;
    const repo = engine.gameStore;
    let next = root;
    for (const marker of issuedFlightMarkers(item)) {
      const { dispatch } = marker;
      const scope = dispatch?.scope;
      if (scope?.kind !== "missile" || !scope.nativeBirth || !dispatch.flight || dispatch.flightEnd ||
          typeof dispatch.session !== "string" || dispatch.session === issuedAmmoSession) continue;
      if (!scope.retainedActor) {
        const stored = repo.readPersisted("npcEntities", "/entities/" + scope.targetID);
        const end = ordinaryRecallFlightEnd(scope, dispatch, stored);
        if (end && !confirmOneIssuedDelivery(item, marker)) {
          next = changeFlightDispatch(next, marker.token, { ...dispatch, flightEnd: end });
        }
        continue;
      }
      const instance = game("dungeonRuntime").getPersistedInstance(scope.siteInstanceID);
      const retirement = instance?.spawnState?.requiredActorRetirements?.[scope.siteContentKey];
      const winner = instance ? retirement?.issuedVictory : readRetainedWreck(scope)?.issuedVictory;
      if (instance && (instance.solarSystemID !== scope.systemID || retirement?.reason !== "destroyed" ||
          retirement.entityID !== scope.targetID || retirement.typeID !== scope.targetTypeID)) continue;
      if (winner?.retainedActor !== true || winner.birth !== scope.nativeBirth || winner.targetID !== scope.targetID ||
          winner.contentKey !== scope.siteContentKey || !winner.token || winner.token === marker.token ||
          confirmOneIssuedDelivery(item, marker)) continue;
      // The exact recipient was retired by another shot. A missing live body
      // alone could be ordinary cold virtualization, so require the saved death.
      const current = repo.readPersisted("npcEntities", "/entities/" + scope.targetID);
      if (current.success || current.errorMsg !== "ENTRY_NOT_FOUND") continue;
      next = changeFlightDispatch(next, marker.token, { ...dispatch, flightEnd: {
        reason: "target-missing", elapsedTicks: Number(dispatch.flight.elapsedTicks) || 0,
      } });
    }
    if (next === root) return item;
    const written = engine.itemStore.updateInventoryItemsAtomic([item.itemID], current => ({ ...current,
      issuedCombatAmmo: next,
    }));
    if (!written.success) return item;
    const updated = engine.itemStore.findItemById(item.itemID);
    return updated && confirmIssuedAmmoReceipt(updated, next, "corp.combat.issuedDeliveryRecovery") ? updated : item;
  }

  // A cold recall can run before any combat body is on grid. Keep its
  // accepted recall pending while a paid flight still needs that scene owner.
  function* unresolvedNativeRecallFlights(op) {
    for (const attendee of Object.values(op.attendees)) {
      if (!attendee.issuedHullItemID || !["staged", "returning"].includes(attendee.state)) continue;
      const item = findIssuedHull(op, attendee);
      for (const marker of issuedFlightMarkers(item)) {
        const dispatch = marker.dispatch;
        const scope = dispatch?.scope;
        if (marker.pending || marker.corporationID !== op.corporationID || marker.opID !== op.opID ||
            marker.characterID !== attendee.characterID || !dispatch?.flight || dispatch.flightEnd ||
            typeof dispatch.session !== "string" || dispatch.session === issuedAmmoSession ||
            scope?.kind !== "missile" || !scope.nativeBirth || scope.systemID !== op.staging.solarSystemID) continue;
        const saved = engine.gameStore.readPersisted("npcEntities", "/entities/" + scope.targetID);
        const target = saved.success && saved.data;
        const owned = scope.retainedActor
          ? target?.transient === false && target.entityID === scope.targetID && target.typeID === scope.targetTypeID &&
            target.systemID === scope.systemID && target.dungeonSiteInstanceID === scope.siteInstanceID &&
            target.dungeonSiteContentKey === scope.siteContentKey
          : scope.siteInstanceID === op.target?.instanceID && game("corpCombatReceipts").matchesRecallRecipient(target, scope) &&
            game("corpCombatReceipts").publishedRecallEncounter(scope)?.remainingEntityIDs?.includes(scope.targetID);
        if (owned && target.createdAtMs === scope.nativeBirth &&
            target.conditionState?.damage < 1 && !target.nativeDeathWreck && !confirmOneIssuedDelivery(item, marker)) {
          yield { attendee, item, marker };
        }
      }
    }
  }

  function hasUnresolvedNativeRecallFlight(op) {
    return !unresolvedNativeRecallFlights(op).next().done;
  }

  function readIssuedAmmoUse(op, attendee, allowPaidFlights = false) {
    let item = findIssuedHull(op, attendee);
    if (!item || !recoverUnfiredIssuedAmmo(op, attendee, item)) return { success: false };
    const marker = item.issuedCombatAmmo;
    if (!marker) {
      // Missing type metadata can hide a paid receipt in the normalized row.
      // Only a real singleton-ship projection and exact persisted absence can
      // establish that this issued hull has no ammunition outcome to settle.
      if (item.categoryID !== 6 || item.singleton !== 1) return { success: false };
      const saved = engine.gameStore.readPersisted("items", "/" + item.itemID);
      const durable = saved?.success && saved.data;
      if (!durable || typeof durable !== "object" || Array.isArray(durable) ||
          !["itemID", "ownerID", "typeID", "locationID", "flagID", "inventoryCustodyRevision"]
            .every(key => durable[key] === item[key]) ||
          durable.issuedCombatAmmo !== undefined) return { success: false };
      return { success: true, data: null };
    }
    const valid = marker.schema === 1 && marker.opID === op.opID &&
      marker.characterID === attendee.characterID && marker.corporationID === op.corporationID &&
      typeof marker.token === "string" && marker.rounds && !Array.isArray(marker.rounds) &&
      Object.entries(marker.rounds).length > 0 && Object.entries(marker.rounds).every(([id, amount]) =>
        Number.isSafeInteger(Number(id)) && Number(id) > 0 && Number.isSafeInteger(amount) && amount > 0);
    if (!valid) return { success: false };
    if (!confirmIssuedNativeDelivery(item) && !(allowPaidFlights && canCarryPaidFlights(item))) {
      const settled = settleRetiredIssuedFlights(item);
      if (settled === item || !confirmIssuedNativeDelivery(settled)) return { success: false };
      item = settled;
    }
    return confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedAmmoProof")
      ? { success: true, data: { ...item.issuedCombatAmmo, itemID: item.itemID } } : { success: false };
  }

  function readIssuedSiteVictories(op) {
    const credited = new Set(op.creditedLiveSiteEntities || []);
    const kills = [];
    for (const attendee of Object.values(op.attendees)) {
      if (!attendee.issuedHullItemID) continue;
      const item = findIssuedHull(op, attendee);
      for (const marker of issuedFlightMarkers(item)) {
        if (marker.opID !== op.opID || marker.corporationID !== op.corporationID ||
            marker.characterID !== attendee.characterID || marker.pending) continue;
        const victory = issuedVictoryOf(item, marker);
        if (victory?.wreckID && !victory.authored && !victory.retainedActor) {
          if (victory.kill && !confirmOneIssuedDelivery(item, marker) &&
              confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedAmmoProof")) {
            kills.push({ issuedVictoryWreckID: victory.wreckID });
          }
          continue;
        }
        const origin = victory?.kill?.origin;
        if (!(victory?.authored || victory?.retainedActor) || !origin?.dungeonSiteInstanceID) continue;
        const matchesSite = op.type === "fleet" && origin.dungeonSiteInstanceID === op.target?.instanceID;
        if (matchesSite ? credited.has(origin.authoredSlot || origin.entityID) : confirmOneIssuedDelivery(item, marker)) continue;
        if (!confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedAmmoProof")) continue;
        kills.push(matchesSite ? victory.kill : {
          issuedDungeonVictory: { hullItemID: item.itemID, token: marker.token },
        });
      }
    }
    return kills;
  }

  function acknowledgeIssuedAmmoUse(op, attendee, proof) {
    const items = engine.itemStore;
    const item = findIssuedHull(op, attendee);
    if (!item || proof.itemID !== item.itemID || proof.opID !== op.opID ||
        proof.corporationID !== op.corporationID || proof.characterID !== attendee.characterID) return false;
    const { itemID, ...receipt } = proof;
    if (!recoverUnfiredIssuedAmmo(op, attendee, item)) return false;
    const matches = marker => require("node:util").isDeepStrictEqual(marker, receipt);
    if (item.issuedCombatAmmo) {
      if (!matches(item.issuedCombatAmmo)) return false;
      const cleared = items.updateInventoryItem(itemID, current => {
        if (!matches(current.issuedCombatAmmo)) throw Error("Issued ammo proof changed during acknowledgement");
        const { issuedCombatAmmo, ...rest } = current;
        return rest;
      });
      if (!cleared?.success) return false;
    }
    return confirmIssuedAmmoReceipt(item, undefined, "corp.combat.issuedAmmoAck");
  }
  const squads = coreHas("engine") && core && core.engine
    ? createOpSquads({
      ladders,
      doctrineAuthoring: ladderDoctrine,
      registry: core.npcCatalogRegistry || null,
      miningOps: core.engine,
      // Playtest-2 D F2: an op squad at an ore anomaly stands the site's rocks up first, as hired crews do.
      oreSite: {
        materialize: (scene, systemID, siteID) => {
          const entry = (buildOreAnomalies(log).list(systemID) || []).find((row) => row.siteID === siteID);
          if (!entry) return null;
          const service = engineApi.dungeonUniverseSiteService;
          if (service && typeof service.isSceneSiteMaterialized === "function" && service.isSceneSiteMaterialized(scene, siteID)) return true;
          const result = service && typeof service.ensureSiteContentsMaterialized === "function"
            ? service.ensureSiteContentsMaterialized(scene, { instanceID: entry.site.instanceID }, { broadcast: true, spawnEncounters: false })
            : null;
          return Boolean(result && result.success === true);
        },
      },
      readIssuedMiningFit,
      // Item 23: op haulers also empty the cans a corp member's own (real) pilot
      // jettisoned on the op's grid. The can's owner must be a capsuleer of the
      // op's corp, never a squad member, an NPC or the op's own corp-owned can.
      foreignCans: buildForeignCans(engine, store),
      physicalBudget: coreHas("budget") ? core.budget || null : null,
      idle: idlePresence,
      // 73: a danger warning on an idle hull collects its fleet hold and warps
      // it off; the member is not restaged while the hold lasts.
      danger: activePlayerCorpDanger,
      dangerPoll: (systemID) => activePlayerCorpDanger.pollSystem(systemID),
      npc: engineApi.npcService,
      getScene,
      getCorporationRecord,
      recordLoss: (request) => service.recordLoss(request),
      memberWrecks,
      // Fleet ops and roams: hulls on grid flown by LU's alliance AI fleet
      // supervisor (lib/vendor/lu/_secondary/allianceAi).
      createCombat: ({ profileFor, flightSkills, takeFlownHull }) => createCombatSquads({
        ...buildCombatDeps({
          engine, getScene, getCorporationRecord, systemName, profileFor, core, salvage, memberWrecks, exploreWork, hullEscape,
        }),
        ...(() => {
          const items = engine.itemStore;
          function readPhysicalAmmo(root) {
            const fitting = engine.liveFittingState;
            const loaded = fitting.getLoadedChargeItems(root.ownerID, root.itemID);
            const cargo = items.listContainerItems(root.ownerID, root.itemID, items.ITEM_FLAGS.CARGO_HOLD);
            return [...loaded, ...cargo].filter(row => row.categoryID === 8 && Number(row.singleton) === 0)
              .map(row => ({
                itemID: row.itemID, ownerID: row.ownerID, locationID: row.locationID, flagID: row.flagID,
                typeID: row.typeID, quantity: Number(row.stacksize ?? row.quantity),
              })).sort((a,b) => a.itemID - b.itemID);
          }

          function readProjectedAmmo(body) {
            const native = game("nativeNpcStore");
            const modules = new Map(native.buildNativeFittedItems(body.itemID).map(row => [row.itemID, row.flagID]));
            const rows = native.listNativeCargoForEntity(body.itemID).filter(row => row.categoryID === 8 && !row.singleton);
            return rows.map(row => ({
              typeID: row.typeID, quantity: row.quantity,
              flagID: row.moduleID > 0 ? modules.get(row.moduleID) : row.flagID || 5,
            }));
          }

          function ammoBySlot(rows) {
            const amounts = new Map();
            for (const { typeID, quantity, flagID } of rows) {
              if (![typeID, quantity, flagID].every(value => Number.isSafeInteger(value) && value > 0)) return null;
              const key = typeID + ':' + flagID;
              const total = (amounts.get(key) || 0) + quantity;
              if (!Number.isSafeInteger(total)) return null;
              amounts.set(key, total);
            }
            return amounts;
          }

          function planStockHandoff(root, rows, target) {
            const before = ammoBySlot(rows);
            if (!before || !target) return null;
            const consumed = [], produced = [], spent = {};
            for (const key of new Set([...before.keys(), ...target.keys()])) {
              const [typeID, flagID] = key.split(':').map(Number);
              const delta = (before.get(key) || 0) - (target.get(key) || 0);
              spent[typeID] = (spent[typeID] || 0) + delta;
              if (delta < 0) {
                produced.push({ ownerID: root.ownerID, locationID: root.itemID, flagID, typeID, quantity: -delta });
              } else if (delta > 0) {
                let remaining = delta;
                for (const row of rows.filter(row => row.flagID === flagID && row.typeID === typeID)) {
                  if (remaining === 0) break;
                  const quantity = Math.min(remaining, row.quantity);
                  consumed.push({ itemID: row.itemID, quantity, expectedOwnerID: row.ownerID,
                    expectedLocationID: row.locationID, expectedTypeID: typeID, expectedFlagID: flagID,
                    expectedQuantity: row.quantity });
                  remaining -= quantity;
                }
                if (remaining !== 0) return null;
              }
            }
            if (Object.values(spent).some(quantity => !Number.isSafeInteger(quantity) || quantity < 0)) return null;
            return { consumed, produced, spent };
          }

          function acceptIssuedAmmoAction(op, attendee, body, requests, acknowledge, dispatch) {
            const stock = body.issuedCombatStock;
            if (!stock || stock.pending || !Array.isArray(requests) || !requests.length) return false;
            const root = findIssuedHull(op, attendee);
            if (!root || root.itemID !== body.issuedCombatHullItemID ||
                stock.rootRoute.locationID !== root.locationID || stock.rootRoute.flagID !== root.flagID) return false;
            let action = stock.action;
            if (action) {
              if (action.cancelled) {
                drainPendingAction(root, body);
                return false;
              }
              const matches = requests.every(r => {
                const stored = action.changes.get(r.cargoID);
                return action.unmirrored.has(r.cargoID) && stored && stored.moduleID === r.moduleID &&
                  stored.before === r.before && stored.after === r.after;
              });
              if (!matches) {
                // A different activation may follow a failed partial mirror.
                // Finish the paid old state and let the new call reread it.
                if (!acknowledge) drainPendingAction(root, body, Boolean(dispatch));
                return false;
              }
              if (acknowledge) {
                if (!action.durable) return false;
                if (new Set(requests.map(r => r.cargoID)).size === action.unmirrored.size) {
                  const current = items.findItemById(root.itemID);
                  const dispatch = action.dispatch;
                  if (dispatch && !dispatch.durable) return false;
                  const expected = dispatch ? dispatch.receipt : action.marker;
                  if (!require("node:util").isDeepStrictEqual(current?.issuedCombatAmmo, expected)) return false;
                  if (!dispatch) {
                    const settled = items.updateInventoryItemsAtomic([root.itemID],
                      item => ({ ...item, issuedCombatAmmo: action.committed }));
                    if (!settled?.success) return false;
                  }
                  stock.action = null;
                } else {
                  for (const r of requests) action.unmirrored.delete(r.cargoID);
                }
                return true;
              }
              return confirmAmmoAction(root, stock, action) &&
                (dispatch ? admitIssuedDischarge(root, body, action, dispatch) : true);
            }
            if (acknowledge) return false;
            const native = game("nativeNpcStore");
            const modules = new Map(native.buildNativeFittedItems(body.itemID).map(row => [row.itemID, row.flagID]));
            const cargo = native.listNativeCargoForEntity(body.itemID);
            const changes = new Map();
            for (const row of requests) {
              const selected = cargo.find(item => item.cargoID === row.cargoID);
              if (!selected || changes.has(row.cargoID) || selected.moduleID !== row.moduleID ||
                  !modules.has(row.moduleID) || selected.quantity !== row.before || selected.singleton || selected.categoryID !== 8 ||
                  !Number.isSafeInteger(row.after) || row.after < 0 || row.after >= row.before) return false;
              changes.set(row.cargoID, { ...row, selected });
            }
            const target = ammoBySlot(cargo.filter(row => row.categoryID === 8 && !row.singleton).flatMap(row => {
              const qty = changes.get(row.cargoID)?.after ?? row.quantity;
              return qty ? [{ typeID: row.typeID, flagID: row.moduleID > 0 ? modules.get(row.moduleID) : row.flagID || 5, quantity: qty }] : [];
            }));
            if (JSON.stringify(stock.original) !== JSON.stringify(readPhysicalAmmo(root))) return false;
            const plan = planStockHandoff(root, stock.original, target);
            if (!plan?.consumed.length || body.unprojectedIssuedMissiles?.size) return false;
            const unsettled = issuedFlightMarkers(root).filter(mark => !confirmOneIssuedDelivery(root, mark));
            if (unsettled.some(mark => !mark.dispatch?.flight)) return false;
            const unresolvedFlights = Object.fromEntries(unsettled.map(mark => [mark.token, mark.dispatch]));
            const previous = root.issuedCombatAmmo;
            if (previous && (previous.pending || previous.schema !== 1 || previous.opID !== op.opID ||
                previous.characterID !== attendee.characterID || previous.corporationID !== op.corporationID)) return false;
            const rounds = { ...previous?.rounds };
            for (const [typeID, quantity] of Object.entries(plan.spent)) {
              const total = (rounds[typeID] || 0) + quantity;
              if (!Number.isSafeInteger(total) || total < 0) return false;
              if (total > 0) rounds[typeID] = total;
            }
            const marker = { schema: 1, opID: op.opID, corporationID: op.corporationID,
              characterID: attendee.characterID, token: require('node:crypto').randomUUID(), rounds,
              ...(unsettled.length ? { unresolvedFlights } : {}) };
            const pending = {
              session: issuedAmmoSession, ownerID: root.ownerID, locationID: root.locationID, flagID: root.flagID,
              typeID: root.typeID, previous: previous || null,
              after: [...target].map(([slot, quantity]) => {
                const [typeID, flagID] = slot.split(":").map(Number);
                return { typeID, flagID, quantity };
              }),
              restore: plan.consumed.map(row => ({
                typeID: row.expectedTypeID, flagID: row.expectedFlagID, quantity: row.quantity,
              })),
            };
            action = { changes, unmirrored: new Set(changes.keys()), plan, target,
              committed: marker, marker: { ...marker, pending }, previous,
              original: stock.original, durable: false };
            stock.action = action;
            return confirmAmmoAction(root, stock, action) &&
              (dispatch ? admitIssuedDischarge(root, body, action, dispatch) : true);
          }

          function admitIssuedDischarge(root, body, action, request) {
            const { isDeepStrictEqual } = require("node:util");
            const selected = action.dispatch;
            if (selected && !isDeepStrictEqual(selected.scope, request.scope)) {
              drainPendingAction(root, body, true);
              return false;
            }
            if (!selected) {
              const outcome = request.resolve();
              const shot = request.scope.kind === "turret" ? {
                hit: outcome.hit, quality: outcome.quality, wrecking: outcome.wrecking,
                shotDamage: outcome.shotDamage,
              } : null;
              action.dispatch = { scope: request.scope, outcome, durable: false, receipt: {
                ...action.committed,
                dispatch: { version: 1, scope: request.scope, atMs: request.atMs, shot, session: issuedAmmoSession,
                  ...(request.scope.kind === "missile" && outcome ? { flight: outcome } : {}) },
              } };
            }
            const staged = action.dispatch;
            if (staged.durable) return { outcome: staged.outcome, receipt: staged.receipt };
            const itemsNow = items.findItemById(root.itemID);
            if (!isDeepStrictEqual(itemsNow?.issuedCombatAmmo, staged.receipt)) {
              if (!isDeepStrictEqual(itemsNow?.issuedCombatAmmo, action.marker)) return false;
              const saved = items.updateInventoryItemsAtomic([root.itemID],
                item => ({ ...item, issuedCombatAmmo: staged.receipt }));
              if (saved?.success !== true) return false;
            }
            const repo = engine.gameStore;
            if (!(Number.isSafeInteger(staged.mark) && repo.getTableJournalEpoch("items") > staged.mark)) {
              const ack = engine.durableHandoff.handoffFence(repo, "items", { caller: "corp.combat.issuedAmmoDispatch" });
              if (!ack.success) return false;
              if (!ack.durable) {
                if (staged.mark === undefined && Number.isSafeInteger(ack.epoch)) staged.mark = ack.epoch;
                return false;
              }
            }
            staged.durable = true;
            return { outcome: staged.outcome, receipt: staged.receipt };
          }

          function confirmAmmoAction(root, stock, action) {
            if (action.durable) return true;
            const { isDeepStrictEqual } = require("node:util");
            if (!isDeepStrictEqual(root.issuedCombatAmmo, action.marker)) {
              if (!isDeepStrictEqual(root.issuedCombatAmmo, action.previous)) return false;
              const result = items.consumeInventoryItemStacksAtomic(action.plan.consumed, {
                producedStacks: action.plan.produced,
                associatedUpdates: [{
                  itemID: root.itemID, expectedItem: root,
                  updater: item => ({ ...item, issuedCombatAmmo: action.marker }),
                }],
              });
              if (!result?.success) return false;
            }
            if (!isDeepStrictEqual(items.findItemById(root.itemID)?.issuedCombatAmmo, action.marker)) return false;
            // Await the batch taken after this debit, even if newer item writes
            // already keep the table dirty when the worker acknowledges it.
            const repo = engine.gameStore;
            if (!(Number.isSafeInteger(action.journalMark) && repo.getTableJournalEpoch("items") > action.journalMark)) {
              const ack = engine.durableHandoff.handoffFence(repo, "items", { caller: "corp.combat.issuedAmmoAction" });
              if (!ack.success) return false;
              if (!ack.durable) {
                if (action.journalMark === undefined && Number.isSafeInteger(ack.epoch)) action.journalMark = ack.epoch;
                return false;
              }
            }
            const rows = readPhysicalAmmo(root);
            const actual = ammoBySlot(rows);
            if (!actual || actual.size !== action.target.size ||
                [...action.target].some(([slot, quantity]) => actual.get(slot) !== quantity)) return false;
            stock.original = rows;
            action.durable = true;
            return true;
          }

          function matchesUnfiredNativeBank(body, action) {
            const cargo = game("nativeNpcStore").listNativeCargoForEntity(body.itemID);
            return [...action.changes].every(([id, change]) => cargo.some(row =>
              row.cargoID === id && row.moduleID === change.selected.moduleID &&
              row.typeID === change.selected.typeID && row.quantity === change.before));
          }

          function cancelUnfiredBank(root, stock, action) {
            const { isDeepStrictEqual } = require("node:util");
            action.cancelled = true;
            const original = ammoBySlot(action.original);
            const matchesSlots = (rows, expected) => {
              const actual = ammoBySlot(rows);
              return actual && actual.size === expected.size &&
                [...expected].every(([key, quantity]) => actual.get(key) === quantity);
            };
            if (!action.refund) {
              if (isDeepStrictEqual(root.issuedCombatAmmo, action.previous) &&
                  matchesSlots(readPhysicalAmmo(root), original)) {
                stock.action = null;
                return true;
              }
              if ((!isDeepStrictEqual(root.issuedCombatAmmo, action.marker) &&
                   !isDeepStrictEqual(root.issuedCombatAmmo, action.dispatch?.receipt)) ||
                  !matchesSlots(readPhysicalAmmo(root), action.target) ||
                  action.plan.produced.length !== 0) return false;
              const restored = items.consumeInventoryItemStacksAtomic([], {
                producedStacks: action.plan.consumed.map(row => ({
                  ownerID: row.expectedOwnerID, locationID: row.expectedLocationID,
                  flagID: row.expectedFlagID, typeID: row.expectedTypeID, quantity: row.quantity,
                })),
                associatedUpdates: [{
                  itemID: root.itemID, expectedItem: root,
                  updater: item => {
                    const { issuedCombatAmmo, ...rest } = item;
                    return action.previous ? { ...rest, issuedCombatAmmo: action.previous } : rest;
                  },
                }],
              });
              if (restored?.success !== true) return false;
              action.refund = { after: engine.gameStore.getTableJournalMark("items") };
            }
            const repo = engine.gameStore;
            if (repo.getTableJournalEpoch("items") <= action.refund.after) {
              const ack = engine.durableHandoff.handoffFence(repo, "items", { caller: "corp.combat.issuedAmmoAction" });
              if (!ack.success || !ack.durable) return false;
            }
            const rows = readPhysicalAmmo(root);
            if (!isDeepStrictEqual(items.findItemById(root.itemID)?.issuedCombatAmmo, action.previous) ||
                !matchesSlots(rows, original)) return false;
            stock.original = rows;
            stock.action = null;
            return true;
          }

          function drainPendingAction(root, body, retiring = false) {
            const stock = body.issuedCombatStock;
            const action = stock.action;
            if (!action) return true;
            if (action.cancelled || (retiring && action.unmirrored.size === action.changes.size &&
                matchesUnfiredNativeBank(body, action))) return cancelUnfiredBank(root, stock, action);
            if (!confirmAmmoAction(root, stock, action)) return false;
            const native = game("nativeNpcStore");
            const current = native.listNativeCargoForEntity(body.itemID);
            for (const id of action.unmirrored) {
              const { selected, before, after } = action.changes.get(id);
              const row = current.find(item => item.cargoID === id);
              if (after === 0 && !row) continue;
              if (!row || row.moduleID !== selected.moduleID || row.typeID !== selected.typeID) return false;
              if (row.quantity === after) continue;
              if (row.quantity !== before) return false;
              const mirrored = after > 0
                ? native.upsertNativeCargo({ ...row, quantity: after }, { transient: true })
                : native.removeNativeCargo(id);
              if (!mirrored.success) return false;
            }
            body.nativeCargoItems = native.buildNativeCargoItems(body.itemID);
            stock.action = null;
            return true;
          }
          function checkpointPhysicalAmmo(op, attendee, body, allowPaidFlights = false) {
            const stock = body.issuedCombatStock;
            const root = findIssuedHull(op, attendee);
            if (!root || root.itemID !== body.issuedCombatHullItemID ||
                root.locationID !== stock.rootRoute.locationID || root.flagID !== stock.rootRoute.flagID) return false;
            if (!drainPendingAction(root, body, true)) return false;
            const latest = items.findItemById(root.itemID);
            if ((body.unprojectedIssuedMissiles?.size || !confirmIssuedNativeDelivery(latest)) &&
                !(allowPaidFlights && canCarryPaidFlights(latest))) return false;
            let actual;
            // At most one recovered transfer and one newer observed delta.
            for (let pass = 0; pass < 2; pass++) {
              const target = ammoBySlot(readProjectedAmmo(body));
              if (!stock.pending) {
                if (JSON.stringify(stock.original) !== JSON.stringify(readPhysicalAmmo(root))) return false;
                const plan = planStockHandoff(root, stock.original, target);
                if (!plan) return false;
                if (!plan.consumed.length && !plan.produced.length) return true;
                const receiptKey = 'pco-issued-ammo:' + require('node:crypto').randomUUID();
                stock.pending = { plan, target, receiptKey };
              }
              const { plan, target: selected, receiptKey } = stock.pending;
              const recovery = items.getIdempotentGrantReceipt(receiptKey, { reconcileWriteRefusal: true });
              if (!recovery?.success) return false;
              const settled = items.exchangeInventoryItemStacksIdempotent(plan.consumed, plan.produced, {
                receiptKey, fingerprint: { opID: op.opID, characterID: attendee.characterID, hull: root.itemID, ...plan },
              });
              if (!settled?.success || settled.durable !== true) return false;
              actual = readPhysicalAmmo(root);
              const bySlot = ammoBySlot(actual);
              if (!bySlot || bySlot.size !== selected.size || [...selected].some(([key, amount]) => bySlot.get(key) !== amount)) return false;
              for (const [typeID, amount] of Object.entries(plan.spent)) if (amount > 0) {
                stock.spent[typeID] = (stock.spent[typeID] || 0) + amount;
              }
              stock.original = actual;
              stock.pending = null;
            }
            return true;
          }
          return {
            acceptIssuedAmmoAction,
            persistIssuedFlight(op, attendee, body, token, cursor) {
              const hull = findIssuedHull(op, attendee);
              if (body.issuedCombatStock?.action) return false;
              const marker = issuedFlightMarkers(hull).find(entry => entry.token === token);
              const dispatch = marker?.dispatch;
              if (!dispatch?.flight || marker.pending || marker.token !== token ||
                  marker.characterID !== attendee.characterID || marker.opID !== op.opID ||
                  hull.itemID !== body.issuedCombatHullItemID) return false;
              const previous = dispatch.flight;
              if (dispatch.flightEnd) {
                return dispatch.flightEnd.reason === cursor.end?.reason &&
                  confirmIssuedAmmoReceipt(hull, hull.issuedCombatAmmo, "corp.combat.issuedDeliveryRecovery");
              }
              if (cursor.end) {
                const next = changeFlightDispatch(hull.issuedCombatAmmo, token, { ...dispatch, flightEnd: cursor.end });
                const written = items.updateInventoryItemsAtomic([hull.itemID], item => ({ ...item, issuedCombatAmmo: next }));
                return written.success && confirmIssuedAmmoReceipt(hull, next, "corp.combat.issuedDeliveryRecovery");
              }
              const elapsedTicks = previous.elapsedTicks || 0;
              if (cursor.elapsedTicks < elapsedTicks || cursor.elapsedTicks > elapsedTicks + 1) return false;
              if (elapsedTicks === cursor.elapsedTicks) {
                return confirmIssuedAmmoReceipt(hull, hull.issuedCombatAmmo, "corp.combat.issuedDeliveryRecovery");
              }
              const next = changeFlightDispatch(hull.issuedCombatAmmo, token, { ...dispatch, flight: { ...previous, ...cursor } });
              const written = items.updateInventoryItemsAtomic([hull.itemID], item => ({ ...item, issuedCombatAmmo: next }));
              return written.success && confirmIssuedAmmoReceipt(hull, next, "corp.combat.issuedDeliveryRecovery");
            },
            ownsIssuedVictory(opID, wreckID) {
              const report = game("nativeNpcStore").getNativeWreck(wreckID)?.issuedVictory;
              return report?.opID === opID && Boolean(report.kill);
            },
            resumeDetachedIssuedFlight(op, attendee, scene, item, marker, ownsFlight, captureIssuedVictory) {
              const dispatch = marker.dispatch;
              if (!dispatch?.flight || dispatch.session === issuedAmmoSession) return;
              let active = detachedIssuedFlightsByScene.get(scene);
              if (!active) detachedIssuedFlightsByScene.set(scene, active = new Set());
              if (active.has(marker.token)) return;
              const scope = dispatch.scope;
              // The paid missile carries the launch context without restoring an armed hull.
              const body = {
                itemID: scope.shooterID, systemID: scene.systemID,
                ownerID: attendee.characterID, pilotCharacterID: attendee.characterID,
                operatorID: op.opID, corporationID: op.corporationID, issuedCombatHullItemID: item.itemID,
                position: dispatch.flight.position, direction: dispatch.flight.direction,
                dungeonCurrentInstanceID: scope.siteInstanceID,
                captureIssuedVictory,
                onIssuedFlightEnded: () => active.delete(marker.token),
                persistIssuedFlight: (token, cursor) => {
                  const current = ops?.getOp(op.corporationID, op.opID);
                  const pilot = current?.attendees[attendee.characterID];
                  if (!pilot || !ownsFlight(current, pilot)) return false;
                  const confirmed = this.persistIssuedFlight(current, pilot, body, token, cursor);
                  if (confirmed && cursor.end) active.delete(token);
                  return confirmed;
                },
              };
              if (this.deliverOneIssuedDischarge(op, attendee, body, scene, item, marker, true)) active.add(marker.token);
            },
            resumeDetachedIssuedFlights(op, attendee, scene) {
              const loss = attendee.pendingLiveLoss;
              const item = findIssuedHull(op, attendee);
              if (!loss?.waitingIssuedFlights || !item || loss.itemID !== item.itemID || loss.solarSystemID !== scene.systemID) return;
              const saved = engine.gameStore.readPersisted("playerCorpMembers", "/ops/" + op.corporationID);
              if (!saved.success || !saved.data?.ops?.[op.opID]?.attendees?.[attendee.characterID]?.pendingLiveLoss?.waitingIssuedFlights) return;
              for (const marker of issuedFlightMarkers(item)) {
                this.resumeDetachedIssuedFlight(op, attendee, scene, item, marker,
                  (_current, pilot) => pilot.pendingLiveLoss?.waitingIssuedFlights === true);
              }
            },
            resumeColdRecall(op, existingScene, captureVictory) {
              const recall = op.returnAfterCondition;
              if (op.type !== "fleet" || op.status !== "running" || !recall) return;
              const flights = [...unresolvedNativeRecallFlights(op)];
              const active = existingScene && detachedIssuedFlightsByScene.get(existingScene);
              const recoveringOrdinary = flights.some(({ marker }) => !marker.dispatch.scope.retainedActor) ||
                Boolean(active?.size && Object.values(op.attendees).some(attendee =>
                  issuedFlightMarkers(findIssuedHull(op, attendee)).some(marker =>
                    active.has(marker.token) && !marker.dispatch?.scope?.retainedActor)));
              const saved = engine.gameStore.readPersisted("playerCorpMembers", "/ops/" + op.corporationID);
              const ordered = saved.success && saved.data?.ops?.[op.opID];
              if (ordered?.status !== "running" || ordered.returnAfterCondition?.why !== recall.why) return recoveringOrdinary;
              let scene = existingScene;
              // If several banks tracked the same rat, the first projection
              // uses the latest eligible motion sample.
              flights.sort((a, b) => (b.marker.dispatch.flight.targetMotion?.atMs || 0) -
                (a.marker.dispatch.flight.targetMotion?.atMs || 0));
              for (const { attendee, item, marker } of flights) {
                if (attendee.state !== "staged" || attendee.careerHoldPending ||
                    ordered.attendees?.[attendee.characterID]?.issuedHullItemID !== item.itemID) continue;
                const scope = marker.dispatch.scope;
                scene ||= engine.space.ensureScene(scope.systemID);
                if (!scene || scene.sceneKey !== scope.sceneKey || (scope.retainedActor && scene.sessions.size)) continue;
                if (!scene.getEntityByID(scope.targetID)) {
                  const motion = marker.dispatch.flight.targetMotion;
                  const restored = scope.retainedActor
                    ? game("corpCombatReceipts").restoreIssuedRetainedRecipient(scene, scope, motion)
                    : game("corpCombatReceipts").restoreIssuedOrdinaryRecipient(scene, scope, motion);
                  if (!restored) continue;
                }
                if (!scope.retainedActor) {
                  const record = game("nativeNpcStore").getNativeEntity(scope.targetID);
                  const body = scene.getEntityByID(scope.targetID);
                  if (!game("corpCombatReceipts").matchesRecallRecipient(record, scope) || record.createdAtMs !== scope.nativeBirth ||
                      body?.typeID !== scope.targetTypeID || body.dungeonSiteInstanceID !== scope.siteInstanceID ||
                      body.dungeonEncounterKey !== scope.encounterKey || body.dungeonSpawnEntryKey !== scope.spawnEntryKey) continue;
                }
                this.resumeDetachedIssuedFlight(op, attendee, scene, item, marker,
                  (current, pilot) => current.status === "running" && current.returnAfterCondition?.why === recall.why &&
                    pilot.state === "staged" && pilot.issuedHullItemID === item.itemID,
                  captureVictory);
              }
              return recoveringOrdinary;
            },
            deliverRecoveredDischarge(op, attendee, body, scene) {
              const receipts = issuedFlightMarkers(findIssuedHull(op, attendee));
              for (const { token } of receipts) {
                const item = findIssuedHull(op, attendee);
                const marker = issuedFlightMarkers(item).find(entry => entry.token === token);
                if (marker) this.deliverOneIssuedDischarge(op, attendee, body, scene, item, marker);
              }
            },
            deliverOneIssuedDischarge(op, attendee, body, scene, item, marker, detached = false) {
              const dispatch = marker?.dispatch;
              const scope = dispatch?.scope;
              if (!marker || !dispatch || marker.pending ||
                  marker.opID !== op.opID || marker.corporationID !== op.corporationID ||
                  marker.characterID !== attendee.characterID || item.itemID !== body.issuedCombatHullItemID ||
                  !scope?.nativeBirth || !(scope.kind === "turret" && dispatch.shot?.hit ||
                    scope.kind === "missile" && dispatch.flight) ||
                  scope.systemID !== scene.systemID || scope.sceneKey !== scene.sceneKey) return;
              const dungeonVictory = (scope.authored || scope.retainedActor) && issuedVictoryOf(item, marker);
              if (dungeonVictory) {
                if (!dungeonVictory.kill || confirmOneIssuedDelivery(item, marker)) return;
                if (op.type === "fleet" && dungeonVictory.kill.origin?.dungeonSiteInstanceID === op.target?.instanceID) {
                  ops?.creditLiveCombat(op.corporationID, op.opID, { kills: [dungeonVictory.kill] });
                } else {
                  ops?.creditLiveCombat(op.corporationID, op.opID, {
                    issuedDungeonVictory: { hullItemID: item.itemID, token: marker.token },
                  });
                }
                return;
              }
              const target = scope.kind === "missile" && scope.authored && dispatch.session !== issuedAmmoSession
                ? game("corpCombatReceipts").findIssuedEncounterTarget(scene, scope)
                : scene.getEntityByID(scope.targetID);
              if (!target) {
                const victory = issuedVictoryOf(item, marker);
                if (victory?.kill) ops?.creditLiveCombat(op.corporationID, op.opID, { issuedVictoryWreckID: victory.wreckID });
                else if (scope.retainedActor && dispatch.session !== issuedAmmoSession) settleRetiredIssuedFlights(item);
                return;
              }
              if (dispatch.session === issuedAmmoSession || confirmOneIssuedDelivery(item, marker) ||
                  (!detached && detachedIssuedFlightsByScene.get(scene)?.has(marker.token))) return;
              if (!confirmIssuedAmmoReceipt(item, item.issuedCombatAmmo, "corp.combat.issuedDeliveryRecovery")) return;
              if (scope.kind === "missile") {
                if (body.recoveredIssuedFlightTokens?.has(marker.token)) return;
                const record = game("nativeNpcStore").getNativeEntity(target.itemID);
                if (dispatch.flightEnd) return;
                if (!scope.authored && !scope.retainedActor && record?.transient === false &&
                    record.createdAtMs !== scope.nativeBirth) {
                  const replacement = engine.gameStore.readPersisted("npcEntities", "/entities/" + scope.targetID);
                  if (!replacement.success || replacement.data?.transient !== false ||
                      replacement.data.createdAtMs !== record.createdAtMs ||
                      replacement.data.typeID !== target.typeID || replacement.data.systemID !== scope.systemID ||
                      !(record.createdAtMs > scope.nativeBirth)) return;
                  const finished = changeFlightDispatch(item.issuedCombatAmmo, marker.token, { ...dispatch, flightEnd: {
                    reason: "recipient-replaced", replacedByBirth: record.createdAtMs,
                  } });
                  const written = items.updateInventoryItemsAtomic([item.itemID], current => ({ ...current, issuedCombatAmmo: finished }));
                  if (written.success) confirmIssuedAmmoReceipt(item, finished, "corp.combat.issuedDeliveryRecovery");
                  return;
                }
                if (dispatch.flightEnd || record?.transient !== Boolean(scope.authored) ||
                    record.typeID !== scope.targetTypeID) return;
                const encounter = game("corpCombatReceipts");
                if (scope.authored) {
                  const current = encounter.describeIssuedEncounter(scene, target);
                  if (current?.planKey !== scope.authored.planKey || current?.spawnedAtMs !== scope.authored.spawnedAtMs ||
                      target.dungeonSpawnEntryKey !== scope.spawnEntryKey || target.dungeonSiteInstanceID !== scope.siteInstanceID) return;
                  if (target.itemID !== scope.targetID || record.createdAtMs !== scope.nativeBirth) {
                    const rebound = changeFlightDispatch(item.issuedCombatAmmo, marker.token, { ...dispatch,
                      originalNativeBirth: dispatch.originalNativeBirth || scope.nativeBirth,
                      scope: { ...scope, targetID: target.itemID, nativeBirth: record.createdAtMs },
                    });
                    const written = items.updateInventoryItemsAtomic([item.itemID], row => ({ ...row, issuedCombatAmmo: rebound }));
                    if (written.success) confirmIssuedAmmoReceipt(item, rebound, "corp.combat.issuedDeliveryRecovery");
                    return;
                  }
                }
                if (record.createdAtMs !== scope.nativeBirth) return;
                if (scope.retainedActor && !encounter.ownsIssuedRetainedActor(scene, target)) return;
                const flight = dispatch.flight;
                const fitted = detached
                  ? engine.liveFittingState.getFittedModuleItems(item.ownerID, item.itemID)
                  : game("nativeNpcStore").buildNativeFittedItems(body.itemID);
                const moduleItem = fitted
                  .find(module => module.flagID === scope.slot);
                if (!moduleItem || !(flight.remainingMs > 0)) return;
                const resumed = scene.launchMissile(body, target.itemID, flight.snapshot, {
                  launchTimeMs: scene.getCurrentSimTimeMs(), skipRangeCheck: true, issuedDischarge: marker,
                  recoverIssuedFlight: flight, chargeItem: flight.charge, moduleItem,
                });
                if (resumed.success && !detached) (body.recoveredIssuedFlightTokens ||= new Set()).add(marker.token);
                return resumed.success;
              }
              game("targetDamageApplication").applyWeaponDamageToTarget(
                scene, body, target, dispatch.shot.shotDamage, scene.getCurrentSimTimeMs(),
                { issuedDischarge: marker, incursionWeaponKind: "turret" });
            },
            cancelRetargetedDischarge(op, attendee, body, targetID) {
              const stock = body.issuedCombatStock;
              const selected = stock?.action?.dispatch;
              if (!selected || selected.scope.targetID === targetID) return;
              const root = findIssuedHull(op, attendee);
              if (root?.itemID !== body.issuedCombatHullItemID ||
                  root.locationID !== stock.rootRoute.locationID ||
                  root.flagID !== stock.rootRoute.flagID) return;
              drainPendingAction(root, body, true);
            },
            settleIssuedAmmoHandoff: checkpointPhysicalAmmo,
            readIssuedHullFit(op, attendee) {
              const item = findIssuedHull(op, attendee);
              if (!item || !recoverUnfiredIssuedAmmo(op, attendee, item)) return null;
              return { ...readIssuedFlightFit(item), ammoRows: readPhysicalAmmo(item),
                rootRoute: { locationID: item.locationID, flagID: item.flagID } };
            },
            readIssuedHullCondition(op, attendee) {
              const item = findIssuedHull(op, attendee);
              return item ? items.getShipConditionState(item) : null;
            },
            checkpointIssuedHullConditions(op, ships) {
              const updates = new Map();
              for (const { attendee, conditionState, body } of ships) {
                if (body?.issuedCombatStock && !checkpointPhysicalAmmo(op, attendee, body)) return false;
                const item = findIssuedHull(op, attendee);
                if (!item || updates.has(item.itemID)) return false;
                // Native flight uses a transient body. The original item
                // keeps its station custody and any unrelated condition fields.
                const { shieldCharge, armorDamage, damage, charge } = items.normalizeShipConditionState(conditionState);
                const condition = items.getShipConditionState(item);
                updates.set(item.itemID, { ...condition, shieldCharge, armorDamage, damage, charge });
              }
              const saved = items.updateInventoryItemsAtomic([...updates.keys()], item => ({ ...item,
                conditionState: updates.get(item.itemID) }));
              if (!saved.success) return false;
              return engine.gameStore.flushTableSync("items", { caller: "corp.combat.conditionHandoff" })?.success === true;
            },
          };
        })(),
        flightSkills,
        takeFlownHull,
      }),
      // G1 (pt1-rally): one hull per pilot at an op grid. The squad hull takes over from the member's flown corp
      // hull; resolved at call time (the flight runtime is built after the squads).
      flownHull: {
        take: (characterID) => Boolean(activeCorpFlightComposition &&
          activeCorpFlightComposition.flightsView().takeHull(characterID)),
        entityID: (characterID) => (activeCorpFlightComposition
          ? Number(activeCorpFlightComposition.flightsView().hullEntityID(characterID)) || 0 : 0),
        handBack: (characterID, pose) => Boolean(activeCorpFlightComposition &&
          activeCorpFlightComposition.flightsView().handBack(characterID, pose)),
      },
      // Op hulls fly on their member's trained skills (lib/careers/memberFlightSkills).
      flightSkills: buildFlightSkills({ service, ladders, log }),
      log,
    })
    : null;
  // Combat signatures the corp's own explorers bookmarked in its Combat Sites
  // folder: another corp's scans do not open a signature to this corp's ops.
  const scannedSiteKeys = (corporationID) => {
    const keys = new Set();
    if (!exploreWork || !(Math.trunc(Number(corporationID)) > 0)) return keys;
    for (const bookmark of exploreWork.siteBookmarks.list(corporationID, "Combat Sites")) {
      const key = siteKeyOf(bookmark);
      if (key) keys.add(key);
    }
    return keys;
  };
  // Sites a fleet cleared and handed to the explorers (To Hack bookmarks).
  const handedOffSites = (corporationID) => {
    const ids = new Set();
    if (!exploreWork || !(Math.trunc(Number(corporationID)) > 0)) return ids;
    for (const bookmark of exploreWork.siteBookmarks.list(corporationID, "To Hack")) {
      const instanceID = metaOfBookmark(bookmark).instanceID;
      if (instanceID) ids.add(String(instanceID));
    }
    return ids;
  };
  // The CEO is mailed once when an op ends that none of the corp's players
  // watched (lib/ops/opMail); the corp mails, automated, as for applicants.
  const opMail = createOpMail({
    getCorporationRecord,
    sendMail: ({ corporationID, ceoID, title, body }) => engine.mailState.sendMail({
      senderID: corporationID,
      toCharacterIDs: [ceoID],
      title,
      body,
      saveSenderCopy: false,
      statusMask: Number.isInteger(engine.mailState.MAIL_STATUS_MASK_AUTOMATED) ? engine.mailState.MAIL_STATUS_MASK_AUTOMATED : 32,
    }),
    repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
    table: PLANNING_TABLE,
    log,
  });
  // 87 lane A2 [87-d1-wiring]: the A-side move functions lane D1's op cargo
  // custody calls (BC2) and the hauler trip reader it parks.
  const opCargoWiring = createCorpOpCargoWiring({
    engine,
    home,
    table: PLANNING_TABLE,
    repo: () => createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
    readContracts: () => game("contractRuntimeState"),
    log,
  });
  ops = createOps({
    // luCorpOpsEnabled: read at each call, so an edited config applies at once (see playerCorpOps opsEnabled).
    opsEnabled: () => require("../../config").luCorpOpsEnabled !== false,
    payGate,
    walletLayout,
    store,
    ledger,
    schedule: memberSchedule,
    members: service,
    ladders,
    getCorporationRecord,
    DeadlineQueue,
    simulation,
    home,
    // 87 lane C: the normal op draft flies the member's real corp flight (the switch is
    // playerCorpFlightsEnabled); without the runtime or with the switch off the old clock trip runs.
    // The D1 emergency draft reads the same runtime: it needs claimOp, saveFlight and
    // timing, which the A2 composition view does not expose; the dock notice comes
    // from the composition's own onArrived/dockAt hooks.
    corpFlights: () => (activeCorpFlightComposition ? activeCorpFlightComposition.flightsView() : null),
    flightsEnabled: () => settings.flights === true,
    // Item 87 fixC (A3): an op draft breaks the wing it touches before the rally
    // is issued (one journey per member); resolved at call time, no-op off.
    wings: activeCorpWings,
    // G2 (pt1-rally): the rally anchor must be in the staging system; world data tells where a station is.
    stationSystemOf: (stationID) => {
      const station = engine.worldData.getStationByID(stationID);
      return Number(station && station.solarSystemID) || 0;
    },
    stationInSystem: (systemID) => {
      const stations = (engine.worldData.getStationsForSystem(systemID) || [])
        .map((station) => Number(station && (station.stationID || station.itemID)) || 0).filter(Boolean);
      return stations.length ? Math.min(...stations) : 0;
    },
    fallbackAnchorInSystem: (systemID) => {
      const ids = (rows) => (rows || []).map((row) => Number(row && (row.itemID || row.stargateID)) || 0).filter(Boolean);
      const gates = ids(engine.worldData.getStargatesForSystem(systemID));
      if (gates.length) return Math.min(...gates);
      const belts = ids(engine.worldData.getAsteroidBeltsForSystem(systemID));
      return belts.length ? Math.min(...belts) : 0;
    },
    stagingStationOf: (op) => {
      const office = home && typeof home.officeFor === "function"
        ? home.officeFor(op.corporationID, { nearSystemID: op.staging.solarSystemID }) : null;
      return Number(office && office.stationID) || 0;
    },
    // 87 lane A2 [87-d1-wiring]: the member's live haul trip and the cargo drop moves.
    opHaulTripOf: opCargoWiring.opHaulTripOf,
    opCargo: opCargoWiring.opCargo,
    // Virtual mining chunks: a mining op keeps mining off grid while nobody
    // is in its staging system.
    idleMining,
    squads,
    recoverMiningCustody: (corporationID, opID, at, credit) =>
      engineApi.miningNpcOperations.recoverCorpHandoffs(corporationID, opID, at, credit),
    // Ops 15-16 one-time release: closes prior-boot paid slots and credits the retained hull ore (releaseStuckOps only).
    closePaidMining: (corporationID, opID, at, credit, options = {}) =>
      engineApi.miningNpcOperations.closePriorPaidCorpMining(corporationID, opID, at, credit, { reason: options.reason || "release", custodyExcess: options.custodyExcess }),
    // jobDivisions is built with the plans (after the ops start): the release asks once it exists.
    industryDivision: (corporationID) => (jobDivisions ? jobDivisions.flagFor(corporationID, "industry") - 114 : 0),
    // Item 23: ore of a member pilot's own can that a restart caught on its way to the op.
    recoverForeignCans: (corporationID, opID, at, credit) =>
      engineApi.miningNpcOperations.recoverForeignCanReceipts(corporationID, opID, at, credit),
    // R5: his pickup (custody receipt + the can's emptying in items) is durable before the op credits it.
    fenceForeignOre: () => engineApi.miningNpcOperations.fenceForeignCustody() === true &&
      engine.durableHandoff.handoffFence(engine.gameStore, "items", { caller: "corp.foreign-ore" })?.durable === true,
    sweepForeignCans: (isOpOpen) => engineApi.miningNpcOperations.sweepOrphanForeignCanReceipts(isOpOpen),
    neighbours: (systemID) => engine.worldData.getStargatesForSystem(systemID).map((gate) => gate && gate.destinationSolarSystemID),
    belts: (systemID) => engine.worldData.getAsteroidBeltsForSystem(systemID),
    // Ore anomalies the window's "Send the squad" picker offers beside the belts (playtest-2 item 8).
    oreAnomalies: buildOreAnomalies(log),
    systemExists: (systemID) => Boolean(engine.worldData.getSolarSystemByID(systemID)),
    systemName,
    typeName,
    characterName: buildCharacterName(engine),
    typeVolume: (typeID) => {
      const record = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
      return record ? Number(record.volume) || 0 : 0;
    },
    async quoteAcceptedMiningOre(op, lines) {
      const office = home.officeFor(op.corporationID, { nearSystemID: op.staging.solarSystemID });
      const stationID = office?.stationID || getCorporationRecord(op.corporationID)?.stationID || 0;
      const quotes = [];
      for (const line of lines) {
        const value = await realMarket.unitValue(line.typeID, stationID, line.quantity, { showFallback: true });
        if (!value) return null;
        quotes.push({ ...line, unitPrice: value.price, source: value.source, ...(value.fallback ? { fallback: value.fallback } : {}) });
      }
      return quotes;
    },
    async quoteConsumedAmmo(op, roundsByType) {
      const office = home.officeFor(op.corporationID, { nearSystemID: op.staging.solarSystemID });
      const stationID = office?.stationID || getCorporationRecord(op.corporationID)?.stationID || 0;
      const result = await (async function quoteAmmoReplacement({ roundsByType, stationID, realMarket }) {
  const lines = [];
  let totalCents = 0;
  const entries = Object.entries(roundsByType).map(([typeID, quantity]) => [Number(typeID), quantity]);
  for (const [typeID, quantity] of entries.sort(([a], [b]) => a - b)) {
    if (!Number.isSafeInteger(typeID) || typeID <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new RangeError("Invalid confirmed ammunition usage");
    }
    const quote = await realMarket.buyPrice(typeID, stationID);
    const perUnit = quote?.price;
    const amount = Math.round(quantity * perUnit * 100);
    if (!["market", "history", "catalog"].includes(quote?.source) || !Number.isFinite(perUnit) ||
        perUnit <= 0 || !Number.isSafeInteger(amount) || !Number.isSafeInteger(totalCents + amount)) {
      lines.push({ typeID, quantity, source: "unpriced" });
      continue;
    }
    totalCents += amount;
    lines.push({ typeID, quantity, unitPrice: perUnit, amountCents: amount, source: quote.source });
  }
  return { stationID, totalCents, lines };
})({ roundsByType, stationID, realMarket });
      return { ...result, lines: result.lines.map(row => ({ ...row, name: typeName(row.typeID) })) };
    },
    oreValue: (typeID) => {
      const good = catalog.getGood(typeID);
      return good ? Number(good.priceAnchor) || 0 : 0;
    },
    srpAmount: (corporationID, typeID) => {
      const row = store.getPrograms(corporationID);
      if (!(row && row.srp && row.srp.enabled === true)) return 0;
      const quoted = programs.srpAmount(corporationID, typeID);
      return Number(quoted && quoted.amount) || 0;
    },
    createRandom,
    combatSites: (systemID, corporationID) => combatSitesIn(engine, systemID, () => scannedSiteKeys(corporationID), () => handedOffSites(corporationID)),
    virtualDungeonCombat: createVirtualDungeonCombat({ dungeon: engine.dungeonRuntime, site: game("dungeonUniverseSiteService") }),
    issuedHullRoute: home.issuedHullRoute,
    readIssuedAmmoUse,
    hasUnresolvedNativeRecallFlight,
    readIssuedSiteVictories,
    readIssuedDungeonVictory,
    readIssuedVictory,
    acknowledgeIssuedAmmoUse,
    acknowledgeIssuedRepair: receipt => engineApi.stationRepairRuntime.acknowledgeAssignedShipRepair(receipt),
    repairIssuedShip: (op, attendee) => {
      const member = store.getMember(attendee.characterID);
      const hull = member?.hangar.find(entry => entry.hullID === attendee.hullID &&
        entry.itemID === attendee.issuedHullItemID && entry.typeID === attendee.shipTypeID);
      const ownerID = hull?.source === "corp" ? op.corporationID : hull?.source === "issued" ? attendee.characterID : null;
      const route = ownerID && member.corporationID === op.corporationID && home.issuedHullRoute(hull.itemID, ownerID, hull.typeID);
      // Item 26b class: the member's CURRENT base is the source of truth for where its hull is kept, but a busy hull
      // stays at the base the op saved when the member's base moved: either is accepted, and the repair is done where it is.
      const stationID = repairStationFor(route, member?.homeStationID, attendee.homeStationID);
      if (!stationID) {
        return { success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING",
          detail: { hullLocationID: route ? route.locationID : null, homeStationID: Number(member?.homeStationID) || null, opHomeStationID: attendee.homeStationID } };
      }
      return engineApi.stationRepairRuntime.repairAssignedShip({ corporationID: op.corporationID,
        characterID: attendee.characterID, stationID, itemID: hull.itemID, ownerID, opID: op.opID });
    },
    systemSecurity,
    hullClassOf,
    riskMultiplier: () => simulation.riskMultiplier(),
    moneyFlowEnabled: () => simulation.moneyFlow().enabled,
    holdLimitDefaultMinutes: () => settings.holdLimitMinutes,
    corpWallet,
    wallets,
    treasury,
    // A real player of the corp in space where the op stops working.
    watchedBy: (corporationID, systemID) => playerInSpace({
      scene: getScene(systemID),
      playerCharacterIDs: engine.corporationState.getCharacterIDsInCorporation(corporationID),
      isNpcMember: (characterID) => Boolean(store.getMember(characterID)),
    }),
    physicalAmmoAccounting: true,
    // Virtual fleet work draws from the existing stock owner.
    ammo: ({ corporationID, opID, unit, attendees, atMs, replayOnly }) => ammoUse.onFight({
      corporationID,
      opID,
      unit,
      atMs,
      replayOnly,
      attendees: attendees.map((attendee) => ({
        characterID: attendee.characterID,
        shipTypeID: attendee.shipTypeID,
        member: store.getMember(attendee.characterID),
      })),
    }),
    onClosing: (report) => opMail.prepare(report),
    onReport: (report) => opMail.onReport(report),
    // Whether op hulls can warp out on this server (window and commands).
    escapeStatus: () => hullEscape.status(),
    log,
  });
  commands.setActiveOps(ops, { squads });
  // On-grid salvage and explorer hulls killed outside a fleet op book their
  // loss and claim their wreck as an op hull does.
  const hullLost = createHullLossBooker({ recordLoss: (request) => service.recordLoss(request), memberWrecks, log });
  if (salvageWork) {
    try {
      onGridSalvage = buildOnGridSalvage({
        hullLost,
        engine,
        optionalGame,
        core,
        coreHas,
        bookmarks: salvage,
        salvageWork,
        members: service,
        opOf: (characterID) => ops.opOf(characterID),
        canTakeWork,
        home,
        fits: autoCorpFits,
        typeName,
        getScene,
        listCorporationIDs: () => [...new Set(store.listMembers({}).map((member) => member.corporationID))],
        systemName,
        getCorporationRecord,
        repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
        table: PLANNING_TABLE,
        log,
      });
    } catch (error) {
      onGridSalvage = null;
      log.warn(`on-grid salvage unavailable: ${error.message}`);
    }
  }

  if (exploreWork) {
    try {
      onGridExplore = buildOnGridExplore({
        hullLost,
        engine,
        optionalGame,
        core,
        coreHas,
        exploreWork,
        members: service,
        opOf: (characterID) => ops.opOf(characterID),
        canTakeWork,
        home,
        ladders,
        typeName,
        getScene,
        listCorporationIDs: () => [...new Set(store.listMembers({}).map((member) => member.corporationID))],
        systemName,
        getCorporationRecord,
        repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }),
        table: PLANNING_TABLE,
        log,
      });
    } catch (error) {
      onGridExplore = null;
      log.warn(`on-grid explorers unavailable: ${error.message}`);
    }
  }

  const opsStarted = ops.prepare().data;
  const simStarted = simulation.start().data;
  syncTripHolds({ ledger, simulation, members: store.listMembers(), log });
  presence.recheckOffline();
  const programsStarted = programs.start().data;
  ops.resume();
  opsRunning = true;
  // An op that closed just before a restart may not have been mailed: send what is still pending.
  try {
    opMail.sendPending();
  } catch (error) {
    log.warn(`pending op mails not sent: ${error.message}`);
  }
  // After start, so the squads see the ops a restart left called.
  if (squads) {
    squads.attach(ops);
    idlePresence.setWake(() => squads.wake());
    idlePresence.setLive((characterID) => squads.hasIdleHull(characterID));
    idlePresence.setRelease((characterID) => squads.releaseMember(characterID));
    squads.wake();
  }

  // ---- corp plans ----
  // Never stops the corp runtime: without it the Plans page is simply absent.
  let planning = null;
  let planningNote = "on";
  try {
    const built = buildPlanning({
      payGate,
      warmPlans: warmOre,
      engine, store, service, training, ladders, holdProfile, getCorporationRecord, settings, standIn, corpWallet, wallets,
      realMarket,
      pressure: pressureBook,
      costLedger,
      saleGoals: createSaleGoals({ repo: createTableRepo(engine.gameStore, { table: PLANNING_TABLE }), table: PLANNING_TABLE, log }),
      ammoUse,
      divisions: corpDivisions,
      exploreSettings,
      walletLayout,
      combatMissionSettings,
      centers,
      basePlacement,
      proposals,
      home,
      ledger,
      schedule: memberSchedule,
      kitTakerOf: () => kitTaker,
      // PI phase 6: the PI ship in space while a player is in the planet's system.
      piFlight: (eveJs) => {
        try {
          return buildPiFlight({
            engine, core, optionalGame, eveJs, hullLost, getScene, getCorporationRecord, typeName,
            npc: require("../../modApi").npcService,
            npcRuntime: optionalGame("npcRuntime"),
            memberName: (characterID) => {
              const member = store.getMember(characterID);
              return member ? String(member.name || (member.pilot && member.pilot.characterName) || `Member ${characterID}`) : `Member ${characterID}`;
            },
            log,
          });
        } catch (error) {
          log.warn(`PI pickups on grid unavailable: ${error.message}`);
          return null;
        }
      },
    });
    planning = built.planning;
    workTripsView = built.workTrips || null;
    shipPlanning = planning;
    courierWork = built.corpWork;
    claimedStacks = built.claimedItemIDs || null;
    piView = built.pi;
    if (Number(settings.planningRefreshSeconds) !== 0) planning.start();
    industryWorker = built.worker;
    jobDivisions = built.divisions;
    // Ops 15-16 one-time release (request file; the allowlist lives in the ops layer). Runs once the corp division
    // layout is known, so the ore lands in the corp's industry division.
    try {
      require("./playerCorpOpsRelease").runReleaseRequest({ ops, dataRoot: require("../../config/dataRoot").resolveDataRoot(), log });
    } catch (error) {
      log.warn(`[PlayerCorpOps] release request failed: ${error.message}`);
    }
    if (industryWorker && Number(settings.planningRefreshSeconds) !== 0) industryWorker.start();
    // Kits and relocations go through the queue only while its dispatcher runs.
    kitQueue = built.kitsOnQueue && industryWorker && Number(settings.planningRefreshSeconds) !== 0 ? built.queue : null;
    setActivePlanning(planning);
    setActiveWorkQueue(built.queue);
    setActiveMarketPage(built.marketPage);
    memberPrices = built.memberPrices || null;
    // A member moves up only to a hull the corp has or can produce (reads
    // the cached plans; never plans inside the gate).
    ladders.setUpgradeGate(planning.upgradeGate);
    // Members take their ship order's kit from the corp hangar and fit it
    // through raw's invbroker (stand-in sessions and luFleetCore's services).
    if (standIn.available && coreHas("services")) {
      kitTaker = buildKitTaker({ engine, standIn, ladders, getCorporationRecord, divisions: jobDivisions, home });
    }
  } catch (error) {
    planning = null;
    planningNote = `OFF (${error.message})`;
    log.warn(`corp planning unavailable: ${error.message}`);
  }
  // 73c: a drawn corp hull destroyed on grid. The presence polls report it once
  // per hull, only when a wreck of that entity was seen (op-squad rule: no
  // wreck = the engine removed it, not a kill). The wreck is claimed for the
  // member and corp now (the scene exists only then), and the trip or window's
  // own settle is told with one durable marker: its own key books the one loss.
  const memberHullKilled = buildMemberHullKilled({
    claim: claimMemberWreck,
    memberWrecks,
    couriersOf: () => (courierWork && courierWork.couriers) || null,
    centerHaulsOf: () => (courierWork && courierWork.centerHauls) || null,
    simulationOf: () => simulation,
    log,
  });
  // b34 corp hauling in view: couriers and center hauls drawn on their trip while
  // a player is in the system they pass (setting playerCorpHaulOnGrid). The
  // trip's own saved clock stays the only clock; nothing here writes a row.
  if (activeHaulPresence) {
    activeHaulPresence.stop();
    activeHaulPresence = null;
  }
  if (settings.haulOnGrid !== false && courierWork && courierWork.couriers && courierWork.centerHauls) {
    try {
      const haulEngine = buildHaulHulls({
        engine, core, npc: require("../../modApi").npcService, getScene, getCorporationRecord, typeName, log,
      });
      if (haulEngine) {
        const topology = () => game("marketTopology");
        const TRIPS_CACHE_MS = 15 * 1000;
        let tripsAt = 0;
        let tripsCache = [];
        const listTrips = () => {
          const nowMs = Date.now();
          if (nowMs - tripsAt < TRIPS_CACHE_MS) return tripsCache;
          tripsAt = nowMs;
          const found = [];
          for (const corporationID of new Set(store.listMembers({}).filter((member) => member.state === "active").map((member) => member.corporationID))) {
            for (const trip of [...courierWork.couriers.trips(corporationID), ...courierWork.centerHauls.trips(corporationID)]) {
              const member = store.getMember(trip.characterID);
              found.push({ ...trip, name: String((member && member.pilot && member.pilot.characterName) || trip.characterID) });
            }
          }
          tripsCache = found;
          return found;
        };
        activeHaulPresence = createHaulPresence({
          listTrips,
          drawnElsewhere: (characterID) => Boolean((activeCombatPresence && activeCombatPresence.isLive(characterID)) ||
            (squads && squads.hasIdleHull(characterID))),
          routeOf: (fromSystemID, toSystemID) => topology().getShortestPath(Number(fromSystemID), Number(toSystemID)) || [],
          getScene,
          anchorsFor: haulEngine.anchorsFor,
          hulls: haulEngine.hulls,
          // 73: danger holds skip the spawn; a shot/lock is watched in this poll.
          held: (characterID, systemID) => Boolean(activePlayerCorpDanger &&
            activePlayerCorpDanger.isHeld(characterID, systemID)),
          dangerPoll: (systemID) => activePlayerCorpDanger.pollSystem(systemID),
          // 73c: a killed hull ends its trip through the trip's own settle.
          onHullLost: memberHullKilled,
          // 87 lane A2: with the flight runtime on, it draws the haul hulls.
          flightsActive: () => Boolean(activeCorpFlightComposition),
          enabled: () => settings.haulOnGrid !== false,
          physicalBudget: coreHas("budget") ? core.budget || null : null,
          log,
        });
        activeHaulPresence.start();
        log.info("corp hauling in view: on");
      } else {
        log.info("corp hauling in view OFF (no npc catalog registry)");
      }
    } catch (error) {
      log.warn(`corp hauling in view unavailable: ${error.message}`);
    }
  }
  // b34 corp combat in view: members' everyday ratting (and combat mission windows)
  // drawn at a combat site while a player is in the system (setting
  // playerCorpCombatOnGrid). The window stays the virtual result; nothing is saved.
  if (activeCombatPresence) {
    activeCombatPresence.stop();
    activeCombatPresence = null;
  }
  if (settings.combatOnGrid !== false) {
    try {
      const combatEngine = buildCombatHulls({
        engine, core, npc: require("../../modApi").npcService, getScene, getCorporationRecord, typeName, log,
      });
      if (combatEngine) {
        const rowRatting = (characterID) => {
          const row = characterID ? store.getSimulation(characterID) : null;
          if (!row || row.pending || row.killed || row.hold || row.op) return null;
          const last = row.lastWindow;
          return last && last.activity === "ratting" && !last.lost ? { row, last } : null;
        };
        activeCombatPresence = createCombatPresence({
          listRatters: () => {
            const found = [];
            for (const member of store.listMembers({})) {
              if (!member || member.state !== "active") continue;
              const characterID = Math.trunc(Number(member.characterID) || 0);
              const ratting = rowRatting(characterID);
              if (!ratting) continue;
              found.push({
                characterID,
                corporationID: Math.trunc(Number(member.corporationID) || 0),
                name: String((member.pilot && member.pilot.characterName) || characterID),
                shipTypeID: Math.trunc(Number(ratting.last.shipTypeID) || 0),
                systemID: Math.trunc(Number(ratting.last.systemID) || 0),
                serial: Math.trunc(Number(ratting.row.serial) || 0),
                mission: Boolean(ratting.last.mission),
              });
            }
            return found;
          },
          stillRatting: (characterID) => {
            const member = store.getMember(characterID);
            return Boolean(member && member.state === "active" && rowRatting(characterID));
          },
          drawnElsewhere: (characterID) => Boolean((activeHaulPresence && activeHaulPresence.isLive(characterID)) ||
            (squads && squads.hasIdleHull(characterID))),
          getScene,
          siteFor: combatEngine.siteFor,
          hulls: combatEngine.hulls,
          // 73: danger holds skip the spawn; a shot/lock is watched in this poll.
          held: (characterID, systemID) => Boolean(activePlayerCorpDanger &&
            activePlayerCorpDanger.isHeld(characterID, systemID)),
          dangerPoll: (systemID) => activePlayerCorpDanger.pollSystem(systemID),
          // 73c: a killed hull makes the next window lost and books its loss.
          onHullLost: memberHullKilled,
          enabled: () => settings.combatOnGrid !== false,
          physicalBudget: coreHas("budget") ? core.budget || null : null,
          log,
        });
        activeCombatPresence.start();
        log.info("corp combat in view: on");
      } else {
        log.info("corp combat in view OFF (no npc catalog registry)");
      }
    } catch (error) {
      log.warn(`corp combat in view unavailable: ${error.message}`);
    }
  }
  // 73: the danger module's hull seams. A sheltering idle hull is collected and
  // warped off by its squad (the ore is credited before the picture goes); a
  // haul or combat-view hull by its presence. Resume draws it again.
  if (activePlayerCorpDanger) {
    activePlayerCorpDanger.setHullHooks({
      shelterHull: (facade) => {
        const characterID = Math.trunc(Number(facade && facade.characterID) || 0);
        if (!characterID) return false;
        if (facade.operatorKind === "player_corp_haul") {
          return Boolean(activeHaulPresence && activeHaulPresence.shelter(characterID));
        }
        if (facade.operatorKind === "player_corp_combat_view") {
          return Boolean(activeCombatPresence && activeCombatPresence.shelter(characterID));
        }
        return Boolean(squads && typeof squads.shelterIdle === "function" && squads.shelterIdle(characterID).success === true);
      },
      resumeHull: () => {},
      onResume: () => { if (squads && typeof squads.wake === "function") squads.wake(); },
    });
  }
  // 87 lane A: the corp flight runtime (setting playerCorpFlightsEnabled, default
  // OFF). A corp flight is a mover outside state.flights with the CORP port set
  // (corpFlights/corpPorts/corpHulls): no LU dirty set, no LU deadline queue, no
  // LU identity/loss path. 73c books the one loss marker on the member's sim row.
  if (activeCorpFlights) {
    activeCorpFlights.stop();
    activeCorpFlights = null;
    activeCorpFlightComposition = null;
  }
  if (settings.flights === true) {
    try {
      // BC8 driver fix: game() has no livingUniverseRuntime entry (GAME_MODULES), so this
      // threw "unknown engine module" and corp flights never started on a live server.
      const luRuntime = engineApi.livingUniverseRuntime;
      const activeHullOf = (member) => {
        const hullID = member && member.activeHullID;
        return hullID ? (member.hangar || []).find((entry) => entry.hullID === hullID) || null : null;
      };
      // The same runtime npc row registry the on-grid haul hulls publish through.
      const corpHullRows = createCorpFlightHullRows({
        registry: core && core.npcCatalogRegistry && typeof core.npcCatalogRegistry.registerRuntimeNpcRowSource === "function"
          ? core.npcCatalogRegistry : null,
        typeName,
        log,
      });
      if (!corpHullRows.hasRegistry()) {
        log.warn("corp flights: no npc catalog registry, so corp hull profile rows cannot be published and no corp member will be drawn in space");
      }
      activeCorpFlights = createCorpFlightRuntime({
        store,
        // G1: a member an op squad holds on grid is not drawn a second time as a flown hull.
        heldOnGrid: (characterID) => Boolean(squads && typeof squads.holds === "function" && squads.holds(characterID)),
        externalPorts: (owner) => luRuntime.createExternalTravelPorts(owner),
        // v4: the mover's routeID (a string) resolves through A2's route book.
        getRoute: (routeID) => (activeCorpFlightComposition ? activeCorpFlightComposition.routeBook.getRoute(routeID) : null),
        // fixR6 (FINAL-87 X4): the fitted shape names the member's hull-profile
        // row (player_corp_member_<id>) and publishes it when the member's hull
        // changes; without that row the stock spawn fails PROFILE_NOT_FOUND and
        // no corp member is ever drawn.
        fittedShipOf: (member) => (corpHullRows ? corpHullRows.fittedShipOf(member) : null),
        // BC7/73c: a killed corp hull books the one 73c marker; the member's
        // window settles the loss under its own key. Never the LU handleLoss.
        // Item 87 fixC (A3): the same hook takes the lost member out of its wing
        // (the rest keep the wing) through the composition's wings bridge.
        // fixR6 (X3): a flight that moved (arrived, docked, changed system) tells
        // the member service so Local/guests follow it.
        // 87-perf: transitions are queued per tick and published ONCE at the end of the pass
        // (one directory pass and one chat upsert however many members moved).
        onTicked: (mover) => { if (activeCorpFlightComposition) activeCorpFlightComposition.queuePresenceOf(mover); },
        onPassEnd: () => { if (activeCorpFlightComposition) activeCorpFlightComposition.flushPresence(); },
        passBudgetMs: () => settings.flightPassBudgetMs,
        onHullLost: createCorpWingLossHook({
          getComposition: () => activeCorpFlightComposition,
          markHullLost: (characterID, info) => (simulation && typeof simulation.markHullLost === "function"
            ? simulation.markHullLost(characterID, info) : null),
          hullOf: (characterID) => {
            const hull = activeHullOf(store.getMember(characterID));
            return hull ? { typeID: Number(hull.typeID) || 0 } : null;
          },
          log,
        }),
        log,
      });
      activeCorpFlights.start();
      // fixR6 (X4): the hull profile rows of every active member exist before the
      // first window opens (one registry write); a later hull change publishes its
      // own row through fittedShipOf.
      try {
        const published = corpHullRows.publishFor(store.listMembers({}).filter((member) => member.state === "active"));
        log.info(`corp flights: ${published.count} member hull profile row(s) published`);
      } catch (error) {
        log.warn(`corp flights: hull profile rows not published: ${error.message}`);
      }
      // 87 lane A2: the route book + miner/haul movers over the frozen engine;
      // couriers, center hauls, the simulation and the haul presence read it
      // through lazy closures (above), so this is the only place it is built.
      // 87 lane A2 [87-d1-wiring]: the docking hook (BC2 i) lives in the
      // composition (a drafted hauler docking at the rally is reported to
      // ops.emergencyDocked there); the composition reads ops at call time.
      activeCorpFlightComposition = createCorpFlightComposition({
        store, flights: activeCorpFlights.flights, log, ops: () => ops,
        // Item 87 fixC2 (RV-87 60(b)): the wing's center is the corporation's
        // operation CENTER (basePlacement's baseOf), the same source lane C
        // reads, never a member's home station.
        centers, basePlacement,
        // Item 87 fixC (A3): wings form only under the same playerCorpFlightsEnabled
        // switch; read at call time (a flip-off forms nothing but still clears).
        wingsEnabled: () => settings.flights === true,
        // fixR6 (X3): one presence upsert per undock/dock/system change.
        onPresence: (characterIDs) => service.publishPresence(characterIDs),
      });
      // Item 26b (C1): a member's base changed (relocation arrival, centre change, haul delivery, trip leg, pod
      // landing): its flight follows in the same step. A null composition (flights off) is a no-op; load repairs later.
      if (typeof store.observeBase === "function") {
        store.observeBase((characterID) => (activeCorpFlightComposition
          ? activeCorpFlightComposition.flightsView().followBase(characterID, "base-changed") : null));
      }
      // 87 lane C: the mission touchpoint (dock to accept/deliver at the agent's station) on the same flight.
      try {
        const missionFlight = createCombatMissionFlight({
          // 87 integration: the touchpoint drives the ENGINE (get/assign/
          // divert/dockAt/undock/saveFlight), not the runtime wrapper. The
          // engine keeps an ordered handler list per role, so this
          // registration APPENDS to lane B's combat duty handler instead of
          // replacing it (both run on every combat window tick).
          flights: activeCorpFlights.flights,
          dutyAnchorOf: (systemID) => {
            const scene = engine.worldData.getStaticSceneForSystem(systemID) || [];
            const anchor = scene.find((entry) => entry && (entry.kind === "sun" || entry.groupID === 6))
              || scene.find((entry) => entry && entry.kind !== "station" && entry.kind !== "stargate");
            const anchorID = Number(anchor && (anchor.itemID || anchor.stationID)) || 0;
            return anchorID > 0 ? { anchorID } : null;
          },
          log,
        });
        activeCorpFlights.flights.registerRole("combat", { onTick: (mover, at) => missionFlight.onTick(mover, at) });
      } catch (error) {
        log.warn(`corp mission flight touchpoint unavailable: ${error.message}`);
      }
      log.info("corp flights: on");
    } catch (error) {
      log.warn(`corp flights unavailable: ${error.message}`);
    }
  }
  // Member hulls in space follow their corp's alliance. LU has no alliance-change
  // hook for these hulls, so the watch looks once a minute; a scan of space only
  // runs when some member corp's alliance differs from the last look.
  if (activeHullAffiliationWatch) {
    activeHullAffiliationWatch.stop();
    activeHullAffiliationWatch = null;
  }
  try {
    activeHullAffiliationWatch = createHullAffiliationWatch({
      listCorporationIDs: () => [...new Set(store.listMembers({}).filter((member) => member.state === "active").map((member) => member.corporationID))],
      getCorporationRecord,
      listScenes: () => {
        const scenes = engine.space && engine.space.scenes;
        return scenes && typeof scenes.values === "function" ? [...scenes.values()] : [];
      },
      nativeNpcStore: require("../../modApi").nativeNpcStore,
      log,
    });
    activeHullAffiliationWatch.start();
  } catch (error) {
    log.warn(`member hull alliance watch unavailable: ${error.message}`);
  }
  // The queue is decided (P2-4): without one, members whose base moved while
  // the server was down (held back while it was pending) set off now.
  queueDecided = true;
  if (queueWanted && !kitQueue) {
    for (const corporationID of new Set(store.listMembers({}).filter((member) => member.state === "active").map((member) => member.corporationID))) {
      try {
        service.relocateCorp(corporationID, { refresh: false });
      } catch (error) {
        log.warn(`members of corp ${corporationID} not relocated: ${error.message}`);
      }
    }
  }

  const data = started.data;
  log.info(
    `${data.publishedCount} NPC member(s) loaded` +
      (data.skippedCount ? `, ${data.skippedCount} skipped (corporation gone)` : "") +
      (data.laddersAvailable ? "" : "; career ladders unavailable (no item reference data), so nobody trains") +
      `; identity ${identity.interim ? "INTERIM (members not shown in the corp UI)" : "from LU"}` +
      `; ${simStarted.tracked} on the work queue; money flow ${simStarted.moneyFlow.enabled ? "on" : "OFF"}` +
      `; idle mining ${idleMiningNote}` +
      `; ice and gas mining ${siteMiningNote}` +
      (recruitmentStarted.swept ? `; ${recruitmentStarted.swept} corp campaign(s)` : "") +
      (programsStarted.resumedCorporations ? `; SRP resuming for ${programsStarted.resumedCorporations} corp(s)` : "") +
      `; ops ${squads ? "fly on grid" : "virtual only (no managed fleet engine)"}` +
      (opsStarted.open ? `, ${opsStarted.open} open op(s) resumed with ${opsStarted.attending} attending` : "") +
      `; corp plans ${planningNote}` +
      `; corp industry jobs ${industryWorker ? "on" : "OFF (needs corp plans and stand-in sessions)"}` +
      `; members take and fit ordered ships ${kitTaker ? "on" : "OFF (needs corp plans, stand-in sessions and the service manager)"}` +
      `; stand-in sessions ${standIn.available ? "on" : "OFF (no stand-in sessions)"}`,
  );
  // Per-member history for the member tabs (lib/stats/memberStats); lib/stats/statsHooks.js fills it from the places work happens, and the member watch below adds the rest.
  const memberStats = createMemberStats({ repo: createTableRepo(engine.gameStore, { table: STATS_TABLE }), log });
  setActiveMemberStats(memberStats);
  // Changes still waiting for their deferred save are written at a stop.
  flushOnShutdown(engine.gameStore, "player-corp:member-stats", () => memberStats.flushAll(), log);
  // Career, step, new ship and training events, by comparing members once a minute.
  const memberWatch = createMemberWatch({
    listMembers: () => store.listMembers({}),
    describe: (member) => {
      const ladder = ladders.getLadder(member.careerRole, member.corporationID);
      const planFor = (current) => ladders.trainingPlan(member, current);
      const skills = training.settle(member.skills || {}, member.trainedThroughMs, ladder, Date.now(), planFor).skills;
      const described = training.describe(skills, ladder, planFor);
      return { careerTitle: MEMBER_CAREER_TITLES[member.careerRole] || member.careerRole,
        step: described.qualifiedRung, training: described.training,
        levelOf: (typeID) => training.levelOf(skills, typeID) };
    },
    record: statsHooks.recordEvent,
    log,
  });
  const watchTimer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.memberWatchPoll", () => memberWatch.poll()), 60_000);
  if (typeof watchTimer.unref === "function") watchTimer.unref();
  // Its first look (a snapshot of every member) on the next turn, not in the
  // start's own slice.
  setImmediate(() => {
    try {
      memberWatch.poll();
    } catch (error) {
      log.warn(`member watch first look failed: ${error.message}`);
    }
  });
  // The LU Corp window's member Fits & ships tab (GetMemberDetail).
  // PI phase 7: the Planets card reads the colony records and the pickup log.
  const memberPi = piView && courierWork && courierWork.piPickups ? {
    colonies: piView.colonies,
    pickups: courierWork.piPickups,
    planetName: (planetID) => { const meta = piView.eveJs.planetMeta(planetID); return (meta && meta.itemName) || null; },
  } : null;
  setActiveMemberDetail(createMemberDetail({
    getMember: (characterID) => store.getMember(characterID), ladders, training, typeName, log, pi: memberPi,
    schedule: memberSchedule, isShownOnline: (characterID, atMs) => presence.peek(characterID, atMs),
  }));
  // For lib/devCommands.js: an exact published ship name to its type.
  const resolveTypeID = (name) => {
    try {
      return ladderDoctrine.itemTypeIDByName(name, "dev hull") || 0;
    } catch (_) {
      return 0;
    }
  };
  return Object.freeze({
    store, service, recruitment, simulation, programs, treasury, identity, ops, squads, planning, industryWorker, standIn,
    resolveTypeID, typeName,
    // The upgrade gate is set from planning above (planning.upgradeGate).
    ladders,
    // Hull holds, for the hauler phases (lib/ships/holdProfile).
    holdProfile,
    // Center deliveries, for the developer command (lib/devCommands).
    centerHauls: courierWork ? courierWork.centerHauls : null,
    devHaul: courierWork ? courierWork.devHaul : null,
    // A member's drop of created goods into the HQ office, then Stack All
    // (playerCorpHome.dropToHangar), for the developer command.
    // Stops the corp home's deferred Stack All (timer and queue).
    stopHangarStacking: () => home.stop(),
    devDrop: (corporationID, division, typeID, quantity) => home.dropToHangar({
      // The counter keeps two drops in one millisecond apart.
      corporationID, division, key: `dev-drop:${corporationID}:${Date.now()}:${devDropSeq += 1}`, items: [{ typeID, quantity }],
    }),
  });
}

// The eve.js calls of a sale run (lib/market/saleRuns), as the S-0 spike ran
// them on gridcheck: invbroker Add with a stand-in session docked at the
// office's station takes a corp stack into the member's hangar (the
// division's Take and Query roles) and hands it back into the office
// division; itemStore's keyed move carries the member's stack between
// stations (work trips move no items); the pilot sells from the sale
// station's hangar with PlaceMultiSellOrder (useCorp false). No StackAll:
// it renumbers the division's other stacks.
// dropBack: a member that left the corp has no stand-in session, so its
// goods go back keyed into the office division without one
// (playerCorpHome.dropToHangar, an itemStore owner transfer).
function buildSaleRunGoods({ engine, standIn, home = null }) {
  const dropInto = keyedDropInto(home);
  async function call(session, serviceName, method, args, kwargs = {}, boundTo = undefined) {
    const core = getCore();
    const svc = core && core.services ? core.services.lookup(serviceName) : null;
    if (!svc || typeof svc.callMethod !== "function") throw new Error(`eve.js service ${serviceName} unavailable`);
    const previous = session.currentBoundObjectID;
    try {
      if (boundTo !== undefined) session.currentBoundObjectID = boundTo;
      return await svc.callMethod(method, args, session, kwargs);
    } finally {
      session.currentBoundObjectID = previous;
    }
  }
  async function bind(session, locationID) {
    const oid = boundID(await call(session, "invbroker", "GetInventoryFromId", [locationID]));
    if (oid === null) throw new Error(`no bound inventory for ${locationID}`);
    return oid;
  }
  function sessionAt(memberID, stationID, roles) {
    const standing = standIn.sessionFor(Number(memberID) || 0, { roles, stationID: Number(stationID) || 0 });
    if (!standing.success) throw new Error(standing.errorMsg || "STANDIN_UNAVAILABLE");
    return standing.data.session;
  }
  const item = (itemID) => engine.itemStore.findItemById(Number(itemID) || 0) || null;
  return {
    take: async ({ memberID, itemID, quantity, stationID, flagID }) => {
      const stack = item(itemID);
      if (!stack) return { success: false, errorMsg: "STACK_GONE" };
      try {
        const session = sessionAt(memberID, stationID, standIn.rolesFor({ hangarFlags: [Number(flagID) || 0] }));
        const hangar = await bind(session, Number(stationID));
        const moved = returnedItemID(await call(session, "invbroker", "Add",
          [Number(itemID), Number(stack.locationID) || 0], { flag: STATION_HANGAR_FLAG, qty: Number(quantity) || 0 }, hangar));
        return moved ? { success: true, itemID: moved } : { success: false, errorMsg: "TAKE_REFUSED" };
      } catch (error) {
        return { success: false, errorMsg: errorText(error) };
      }
    },
    memberStacks: (memberID, stationID) => (engine.itemStore.listContainerItems(Number(memberID) || 0, Number(stationID) || 0, STATION_HANGAR_FLAG) || [])
      .filter((row) => Number(row.singleton) !== 1)
      .map((row) => ({ itemID: Number(row.itemID), typeID: Number(row.typeID), quantity: quantityOf(row) })),
    quantityOf: (itemID) => {
      const row = item(itemID);
      return row ? quantityOf(row) : 0;
    },
    ownerOf: (itemID) => Number((item(itemID) || {}).ownerID) || 0,
    move: ({ itemID, stationID, key }) => engine.itemStore.moveItemToLocationIdempotent(Number(itemID), Number(stationID), STATION_HANGAR_FLAG, null, {
      receiptKey: String(key),
      fingerprint: { itemID: Number(itemID), locationID: Number(stationID), flagID: STATION_HANGAR_FLAG },
    }),
    sell: async ({ memberID, itemID, typeID, quantity, price, stationID }) => {
      const market = marketProxyService();
      if (!market || typeof market.Handle_PlaceMultiSellOrder !== "function") return { success: false, errorMsg: "MARKET_SERVICE_UNAVAILABLE" };
      try {
        const session = sessionAt(memberID, stationID, 0n);
        const answered = await market.Handle_PlaceMultiSellOrder([[{
          typeID: Number(typeID), itemID: Number(itemID), stationID: Number(stationID), price: Number(price), quantity: Number(quantity),
        }], false, 0], session);
        return { success: true, data: { answered: answered === true } };
      } catch (error) {
        return { success: false, errorMsg: errorText(error) };
      }
    },
    handBack: async ({ corporationID, memberID, itemID, quantity, stationID, flagID }) => {
      const office = officeAtStation(engine, corporationID, stationID);
      if (!office) return { success: false, errorMsg: "NO_OFFICE_AT_STATION" };
      try {
        const session = sessionAt(memberID, stationID, standIn.rolesFor({ hangarFlags: [Number(flagID) || 0] }));
        const officeOid = await bind(session, Number(office.officeID));
        const moved = returnedItemID(await call(session, "invbroker", "Add",
          [Number(itemID), Number(stationID)], { flag: Number(flagID), qty: Number(quantity) || 0 }, officeOid));
        return moved ? { success: true, itemID: moved } : { success: false, errorMsg: "HAND_BACK_REFUSED" };
      } catch (error) {
        return { success: false, errorMsg: errorText(error) };
      }
    },
    dropBack: ({ corporationID, itemID, quantity, stationID, flagID, key }) => {
      const office = officeAtStation(engine, corporationID, stationID);
      if (!office) return { success: false, errorMsg: "NO_OFFICE_AT_STATION" };
      const dropped = dropInto(corporationID, Number(office.officeID), Number(flagID), String(key), { itemID: Number(itemID), quantity: Number(quantity) || 0 });
      if (!dropped || dropped.success !== true) {
        // ambiguous: the outcome is not known (an unreadable drop record,
        // PLAYER_CORP_DROP_RECORD_UNREADABLE), so the run tries again rather
        // than count the goods lost. An eve.js receipt mismatch is marked
        // ambiguous too, but answers the same on every retry (the key was
        // used for another move): a definite refusal here.
        const errorMsg = (dropped && dropped.errorMsg) || "DROP_BACK_REFUSED";
        const ambiguous = Boolean(dropped && dropped.ambiguous) && errorMsg !== "IDEMPOTENCY_RECEIPT_MISMATCH";
        return { success: false, errorMsg, ambiguous };
      }
      const ids = (dropped.data && dropped.data.itemIDs) || [];
      return { success: true, itemID: ids.includes(Number(itemID)) ? Number(itemID) : Number(ids[0]) || Number(itemID) };
    },
  };
}

// Members take and fit their ordered ships through raw (lib/ships/kitTaker).
function buildKitTaker({ engine, standIn, ladders, getCorporationRecord, divisions, home = null }) {
  const fittingStore = game("fittingStore");
  // Resolved once: an eve.js without it leaves the counts on itemStore instead
  // of failing a require on every office listing.
  const projection = optionalGame("simulationInventoryProjection");
  return createKitTaker({
    standIn,
    services: () => getCore().services,
    itemStore: () => engine.itemStore,
    // Office counts read eve.js's own frozen inventory projection (the rows the
    // space runtime reads), not itemStore, which deep-copies every row it lists.
    listItemsReadOnly: projection && typeof projection.listContainerItems === "function"
      ? (ownerID, locationID, flagID) => {
        try {
          return projection.listContainerItems(ownerID, locationID, flagID);
        } catch (error) {
          log.warn(`[ships] inventory projection unreadable, counting from itemStore: ${error.message}`);
          return engine.itemStore.listContainerItems(ownerID, locationID, flagID);
        }
      }
      : null,
    rearmLimits: (member, root) => ({
      cargoCapacity: game("fittingRuntime").getShipFittingSnapshot(member.characterID, root.itemID)?.resourceState?.cargoCapacity,
      chargeCompatibility: (moduleTypeID, chargeTypeID) => engine.liveFittingState.evaluateModuleChargeCompatibility(moduleTypeID, chargeTypeID),
    }),
    flushItems: () => engine.durableHandoff.handoffFence(engine.gameStore, "items", { caller: "corp.ships.rearm" }),
    readRearmPlan: itemID => engine.gameStore.readPersisted("items", "/" + itemID),
    // Takes and refits use the HQ office; returns use the office at the ship's station.
    getHubOffice: (corporationID) => hqOfficeOf(engine, getCorporationRecord, corporationID),
    getOfficeAt: (corporationID, stationID) => officeAtStation(engine, corporationID, stationID),
    // Step 11a: a kit is taken at the office where it is (the HQ's with one office).
    getOffices: (corporationID) => (engine.corporationRuntimeState.getCorporationOffices(corporationID) || []).filter((office) => office && office.impounded !== true),
    getRung: (member, order) => rungForOrder(ladders, member, order),
    getFitting: (corporationID, fittingID) => (fittingStore.getOwnerFittings(corporationID) || {})[fittingID] || null,
    assetsFlag: (corporationID) => divisions.flagFor(corporationID, "assets"),
    consumablesFlag: (corporationID) => divisions.flagFor(corporationID, "consumables"),
    // A departed member's ship goes back as one drop, stacked after.
    dropToHangar: home ? (request) => home.dropToHangar(request) : null,
    log,
  });
}

// The stand-in layer: registers the members' wallet and skills with
// luFleetCore (CONTRACT §12) and builds sessions for member actions. Skills
// are settled to now the way the member service does, without writing them.
function buildStandIn({ engine, store, wallets, training, ladders, getCorporationRecord, getStationByID, sourceID }) {
  let industryConstants = null;
  try {
    industryConstants = game("industryConstants");
  } catch (error) {
    log.warn(`stand-in roles unavailable: ${error.message}`);
  }
  const settledSkills = (member) => {
    try {
      const planFor = typeof ladders.trainingPlan === "function" ? (skills) => ladders.trainingPlan(member, skills) : null;
      return training.settle(member.skills || {}, member.trainedThroughMs,
        ladders.getLadder(member.careerRole, member.corporationID), Date.now(), planFor).skills;
    } catch (_) {
      return member.skills || {};
    }
  };
  return createStandIn({
    core: coreHas("standIn") ? getCore() : null,
    sourceID,
    store,
    wallets,
    settledSkills,
    getCorporationRecord,
    getStationByID,
    industryConstants,
    log,
  });
}

// The per-corp career ladders, with the corp's saved fittings and skill plans
// from raw eve.js; the ladders are read from their names (lib/careers). Either
// store missing leaves that part off with a warning.
function buildCareerLadders({ engine, doctrine, training, store, getCorporationRecord, holdProfile }) {
  let minesOf = null;
  try {
    minesOf = buildFitFamilies({ engine }).familiesOfFit;
  } catch (error) {
    log.warn(`mining families for the ladders unavailable (${error.message}); no SAME_MINES note`);
  }
  let getOwnerFittings = () => ({});
  let saveFitting = null;
  try {
    const fittingStore = game("fittingStore");
    getOwnerFittings = (ownerID) => fittingStore.getOwnerFittings(ownerID);
    saveFitting = (ownerID, fitting) => fittingStore.saveFitting(ownerID, fitting);
  } catch (error) {
    log.warn(`corp saved fittings unavailable (${error.message}); every career rung stays closed`);
  }
  const fits = createAutoCorpFits({
    getOwnerFittings,
    resolveItem: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID),
    typeAttributes: (typeID) => engine.liveFittingState.getTypeDogmaAttributes(typeID) || {},
    log,
  });
  let plans = null;
  let planState = null;
  const repo = createTableRepo(engine.gameStore, { table: "playerCorpCareers" });
  const careersRepo = {
    read: (pathArg) => {
      const result = repo.read("playerCorpCareers", pathArg);
      return result && result.success === true ? result.data : null;
    },
    write: (pathArg, value) => repo.write("playerCorpCareers", pathArg, value),
  };
  try {
    planState = game("corpSkillPlanState");
    const starters = saveFitting ? createStarterExamples({
      doctrine, training, fits, getOwnerFittings, saveFitting,
      listCorpPlans: (corporationID) => planState.listCorpPlans(corporationID),
      createCorpPlan: (corporationID, plan) => planState.createCorpPlan(corporationID, plan),
      slotFlagFor: (shipTypeID, fitted, typeID) => engine.liveFittingState.selectAutoFitFlagForType({ typeID: shipTypeID }, fitted, typeID),
      // Once per player corp, on its first ladder lookup (which may be in a tick):
      // persist the small starter pack before the examples-created marker.
      durable: () => {
        for (const table of ["savedFittings", "corpSkillPlans"]) {
          const flushed = engine.gameStore.flushTableSync(table);
          if (!flushed || flushed.success !== true) return flushed || { success: false, errorMsg: `${table} not flushed` };
        }
        return { success: true };
      },
    }) : null;
    plans = createCorpSkillPlans({
      listCorpPlans: (corporationID) => planState.listCorpPlans(corporationID),
      createCorpPlan: (corporationID, plan) => planState.createCorpPlan(corporationID, plan),
      ...(starters ? { seedExamples: seedExamplesFor(starters) } : {}),
      repo: careersRepo,
      log,
    });
  } catch (error) {
    log.warn(`corp skill plans unavailable (${error.message}); ladders have only fit steps and members train toward their next step's skills`);
  }
  const ladders = createCorpLadders({
    doctrineAuthoring: doctrine,
    fits,
    plans,
    training,
    getCorporationRecord,
    // Members are not capsuleers: a corp whose CEO is a member gets no plans.
    isPlayerCharacter: (characterID) => !store.getMember(characterID),
    // Fit must online (phase 5): eve.js's own CPU/power grid/calibration sums.
    fitOnline: createFitOnline({
      buildShipResourceState: typeof engine.liveFittingState.buildShipResourceState === "function"
        ? (...args) => engine.liveFittingState.buildShipResourceState(...args)
        : null,
      log,
    }),
    holdProfile,
    minesOf,
    log,
  });
  seedLegacyLadders({ engine, doctrine, store, getCorporationRecord, fits, plans, planState, saveFitting, repo: careersRepo });
  return { ladders, fits };
}

// The upgrade (#485 review H2): on the first start of Dynamic Corp, every
// corp that already has members keeps its v0.3.2 ladders as [Auto Corp] fits
// and plans (lib/careers/legacyLadders). Once per world, before any ladder is
// read, so the empty example plans never stand in for them. A corp not
// finished (a refusal, a failure) is tried again on the next start.
function seedLegacyLadders({ engine, doctrine, store, getCorporationRecord, fits, plans, planState, saveFitting, repo }) {
  if (!saveFitting) return;
  try {
    const legacy = createLegacyLadders({
      doctrine,
      saveFitting,
      slotFlagFor: (shipTypeID, fitted, typeID) => engine.liveFittingState.selectAutoFitFlagForType({ typeID: shipTypeID }, fitted, typeID),
      fits,
      plans,
      createCorpPlan: planState ? (corporationID, plan) => planState.createCorpPlan(corporationID, plan) : null,
      repo,
      // Boot only, once per corp seeded: the fits and plans on disk before the corp is stamped done.
      durable: () => {
        for (const table of planState ? ["savedFittings", "corpSkillPlans"] : ["savedFittings"]) {
          const flushed = engine.gameStore.flushTableSync(table);
          if (!flushed || flushed.success !== true) return flushed || { success: false, errorMsg: `${table} not flushed` };
        }
        return { success: true };
      },
      log,
    });
    // Which corps had members is read only on the first start (no stamp yet).
    const corporationIDs = repo.read(STAMP_PATH) ? [] : [...new Set(store.listMembers({}).map((member) => member.corporationID))]
      .filter((corporationID) => {
        const corporation = getCorporationRecord(corporationID);
        return corporation && !corporation.isNPC;
      });
    legacy.seedExisting(corporationIDs);
  } catch (error) {
    log.warn(`[careers] pre-Dynamic Corp ladders not kept this start (${error.message}); trying again next start`);
  }
}

// Which holds a hull has and what goes in them (lib/ships/holdProfile). Each
// eve.js module is optional: one that is missing leaves its part null and
// the profile degrades (cargo only, special holds taking nothing).
function buildHoldProfile({ engine }) {
  const optional = (key) => {
    try {
      return game(key) || {};
    } catch (error) {
      log.warn(`hold profile: ${error.message}; that part of the hold rules is off`);
      return {};
    }
  };
  return createHoldProfile({
    ...holdProfileDeps({
      liveFittingState: engine.liveFittingState,
      itemTypeRegistry: engine.itemTypeRegistry,
      specialShipHoldRegistry: optional("specialShipHoldRegistry"),
      miningInventory: optional("miningInventory"),
      fleetHangarInventory: optional("fleetHangarInventory"),
    }),
    log,
  });
}

module.exports = {
  confirmIssuedWreckImpact,
  confirmIssuedImpactOrWreck,
  loadEngineModules, loadForeignCanEngine, buildForeignCans, buildCharacterName,
  HANGAR_DROPS_TABLE, IDLE_MINING_UNAVAILABLE, activeMemberOf, claimedItemIDsOf, keyedDropInto, buildFuel, kitDeliveryView, holdMemberChanges, startMemberService, buildIdleManufacturing, buildFlightSkills, buildCorpWork, buildIdleMining, buildOreScore, buildMemberHullKilled, buildPi, buildPlanning, piHolds, buildReprocessYield, buildSaleRunGoods, createSqueezedNotes, flushOnShutdown, recordHullCost, buybackToIndustry, combatSitesIn, corpJobsManufacturing, isIceOre, quoteJobCost, regionNameByIDOf, start, piOpenFeesOf, startSupplySweep
};
