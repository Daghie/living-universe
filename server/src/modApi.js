"use strict";

const path = require("path");

// Compatibility boundary, not a second engine. Domain owners retain their
// validation, gates and persistence. See docs/MOD-API.md before adding a caller.
const domains = {
  "agentMissionRuntime": "services/agent/agentMissionRuntime",
  // LU missions client module (b27, _secondary/luMissionsClient): its RPC service class.
  "baseService": "services/baseService",
  "allianceImageStore": "services/corporation/allianceImageStore",
  "allianceWarDoctrineCatalog": "space/npc/governance/allianceWarDoctrineCatalog",
  "capsuleerFleet": "space/npc/ambientTraffic/capsuleerFleetApi",
  "chatCommands": "services/chat/chatCommands",
  "corporationHeadquartersListeners": "services/corporation/corporationHeadquartersListeners",
  "corporationNotifications": "services/corporation/corporationNotifications",
  "corporationOfficeInventoryObservers": "services/inventory/corporationOfficeInventoryObservers",
  "corporationRuntimeState": "services/corporation/corporationRuntimeState",
  "corporationState": "services/corporation/corporationState",
  "corpReadOnlyEmployeeProjection": "services/corporation/corpReadOnlyEmployeeProjection",
  "corpWalletState": "services/corporation/corpWalletState",
  "damage": "space/combat/damage",
  "deadlineQueue": "space/liveEvents/deadlineQueue",
  "doctrineAuthoring": "space/npc/governance/doctrineAuthoring",
  "durableHandoff": "gameStore/durableHandoff",
  "targetDamageApplication": "space/runtime/targetDamageApplication",
  "dungeonRuntime": "services/dungeon/dungeonRuntime",
  "corpCombatReceipts": "services/dungeon/corpCombatReceipts",
  "dungeonAuthority": "services/dungeon/dungeonAuthority",
  "gasSites": "_secondary/gasSites",
  "dungeonUniverseRuntime": "services/dungeon/dungeonUniverseRuntime",
  "dungeonUniverseSiteService": "services/dungeon/dungeonUniverseSiteService",
  "factionFriendship": "space/npc/governance/factionFriendship",
  "factionProductionGoods": "space/npc/ambientTraffic/factionProductionGoods.json",
  "factionProductionOwners": "space/npc/ambientTraffic/factionProductionOwners",
  // MARKETS LANE D (_secondary/factionMarkets/sellPoints.js): the per-pirate low-sec corridor regions.
  "lowsecCorridorPolicy": "space/npc/ambientTraffic/lowsecCorridorPolicy.json",
  "fittedShipProfile": "space/npc/governance/fittedShipProfile",
  "gameStore": "gameStore",
  "gunHullDroneDoctrineIDs": "space/npc/governance/gunHullDroneDoctrineIDs.json",
  // Hostile-wing player search (_secondary/livingGank/playerSearch.js): the hunter's own scan,
  // shared so a gank searches exactly the way a hunter hunts.
  "hunterIntel": "space/npc/hunterIntel",
  "iceSystemAuthority": "services/mining/iceSystemAuthority",
  "incursionLifecycle": "services/incursion/incursionLifecycle",
  "industrialHirelingCommand": "services/industrialHirelings/industrialHirelingCommand",
  "industrialHirelingContracts": "services/industrialHirelings/industrialHirelingContracts",
  "industrialMiningCrewCatalog": "services/industrialHirelings/industrialMiningCrewCatalog",
  "itemStore": "services/inventory/itemStore",
  "itemTypeRegistry": "services/inventory/itemTypeRegistry",
  "killmailState": "services/killmail/killmailState",
  // LU Monitor killmails (#532): name an offline player (readSharedCharacterRecord, read-only).
  "characterState": "services/character/characterState",
  "liveFittingState": "services/fitting/liveFittingState",
  "livingCombatPilots": "_secondary/livingCombatPilots",
  "livingEconomyCatalog": "space/npc/ambientTraffic/livingEconomyCatalog",
  "livingEconomyIndustry": "space/npc/ambientTraffic/livingEconomyIndustry",
  "livingEconomyInspector": "space/npc/ambientTraffic/livingEconomyInspector",
  "livingEconomyReprocessing": "space/npc/ambientTraffic/livingEconomyReprocessing",
  "livingEconomyRuntime": "space/npc/ambientTraffic/livingEconomyRuntime",
  "livingFactionIndustryRequests": "space/npc/ambientTraffic/livingFactionIndustryRequests",
  "livingLendableStock": "space/npc/ambientTraffic/livingLendableStock",
  "livingLowsecCorridors": "space/npc/ambientTraffic/livingLowsecCorridors",
  "livingMiningValue": "space/npc/ambientTraffic/livingMiningValue",
  "livingModuleHost": "space/npc/ambientTraffic/livingModuleHost",
  "livingCriminalTimer": "space/liveEvents/livingCriminalTimer",
  "livingPilotActivity": "space/npc/ambientTraffic/livingPilotActivity",
  "livingPilotEvents": "space/liveEvents/livingPilotEvents",
  "livingPirateHunts": "space/npc/ambientTraffic/livingPirateHunts",
  "livingSimClock": "space/npc/ambientTraffic/livingSimClock",
  "livingSimWarp": "space/npc/ambientTraffic/livingSimWarp",
  // LU Corp danger path (playerCorpDanger.js, 73): the faction workers' own
  // warning/escape modules and the threshold table, reused unedited; the
  // composition root (playerCorporations/wiring.js) binds the hostility,
  // grid-box and live-event reads.
  "livingFlightEscape": "space/npc/ambientTraffic/livingFlightEscape",
  "livingWorkerEscape": "space/npc/ambientTraffic/livingWorkerEscape",
  "livingWorkerWarnings": "_secondary/livingWorkerWarnings",
  "factionHostilityRuntime": "services/character/factionHostilityRuntime",
  "gridBubbles": "space/destiny/visibility/gridBubbles",
  "livingWeaponsTimer": "space/liveEvents/livingWeaponsTimer",
  "livingTerritories": "space/npc/ambientTraffic/livingTerritories",
  "livingUniverseInspector": "space/npc/ambientTraffic/livingUniverseInspector",
  "livingUniversePilotDirectory": "space/npc/ambientTraffic/livingUniversePilotDirectory",
  "livingUniverseRuntime": "space/npc/ambientTraffic/livingUniverseRuntime",
  "lowsecAnomalyResources": "services/mining/lowsecAnomalyResources",
  "lowsecResourcePolicy": "services/mining/lowsecResourcePolicy",
  "mailState": "services/mail/mailState",
  "marketDaemonClient": "services/market/marketDaemonClient",
  "marketTopology": "services/market/marketTopology",
  "missionAuthority": "services/agent/missionAuthority",
  "missionRuntimeState": "services/agent/missionRuntimeState",
  "miningDogma": "services/mining/miningDogma",
  "miningNpcOperations": "services/mining/miningNpcOperations",
  "miningOffGridCycle": "services/mining/miningOffGridCycle",
  "miningResourceIntelligence": "services/mining/miningResourceIntelligence",
  "miningRuntimeState": "services/mining/miningRuntimeState",
  "npcBehaviorLoop": "space/npc/npcBehaviorLoop",
  "npcCatalogRegistry": "space/npc/governance/npcCatalogRegistry",
  "npcCombatRelations": "space/npc/npcCombatRelations",
  "npcData": "space/npc/npcData",
  "npcEquipment": "space/npc/npcEquipment",
  "npcHostilityClasses": "space/npc/npcHostilityClasses",
  "npcOrderDispatch": "space/npc/npcOrderDispatch",
  "npcPhysicalBudget": "space/npc/npcPhysicalBudget",
  "npcRuntime": "space/npc/npcRuntime",
  "npcService": "space/npc/npcService",
  "npcTackle": "space/npc/npcTackle",
  "npcThreatMemory": "space/npc/npcThreatMemory",
  "performanceTelemetry": "space/runtimePerformanceTelemetry",
  // MINING-REACH r2 (_secondary/factionStartingDeepCore.js): the pirate factions' selected
  // industry stations, so a boot resolves every faction's BPO station without a world read.
  "pirateIndustryStations": "space/npc/ambientTraffic/pirateIndustryStations.json",
  "planetStaticData": "services/planet/planetStaticData",
  "repairLedger": "space/combat/repairLedger",
  "stationRepairRuntime": "services/station/repairRuntime",
  "reprocessingStaticData": "services/reprocessing/reprocessingStaticData",
  "sessionRegistry": "services/chat/sessionRegistry",
  // LU Corp members as station guests (playerCorpMemberService): the shared
  // guest list the LU pilot presence feeds the same way.
  "stationGuestLists": "services/_shared/guestLists",
  "skillState": "services/skills/skillState",
  "skillTrainingMath": "services/skills/training/skillTrainingMath",
  "space": "space/runtime",
  "skillTrainingControl": "services/skills/training/skillQueueRuntime",
  "shipCloak": "space/runtime/shipCloak",
  "spaceTransitions": "space/transitions",
  "specialShipHoldRegistry": "services/inventory/specialShipHoldRegistry",
  "staticSceneEntity": "space/runtime/staticSceneEntity",
  "structureConstants": "services/structure/structureConstants",
  "structureLocation": "services/structure/structureLocation",
  "structureState": "services/structure/structureState",
  "subsystemGates": "config/subsystemGates",
  "tableRepository": "gameStore/tableRepository",
  "typeListAuthority": "services/inventory/typeListAuthority",
  "worldData": "space/worldData",
  // LU Corp: the corp industry, PI, explorers, salvage and member bookmarks
  // (playerCorporations/runtimeAccess.js lists the symbols each one uses).
  "simulationInventoryProjection": "services/inventory/simulationInventoryProjection",
  "miningInventory": "services/mining/miningInventory",
  "fleetHangarInventory": "services/inventory/fleetHangarInventory",
  "marketRules": "services/market/marketRules",
  "structureServiceModules": "services/structure/structureServiceModules",
  "referenceData": "services/_shared/referenceData",
  "reprocessingConstants": "services/reprocessing/reprocessingConstants",
  "reprocessingRuntime": "services/reprocessing/reprocessingRuntime",
  "persistenceRoles": "gameStore/persistenceRoles",
  "chatHub": "services/chat/chatHub",
  "asteroidData": "space/asteroids/asteroidData",
  "asteroidService": "space/asteroids/asteroidService",
  "fittingStore": "_secondary/fitting/fittingStore",
  "corpSkillPlanState": "services/skills/plans/corpSkillPlanState",
  "industryStaticData": "services/industry/industryStaticData",
  "industryRuntimeState": "services/industry/industryRuntimeState",
  "industryConstants": "services/industry/industryConstants",
  "industryRestrictions": "services/industry/industryRestrictions",
  "industryJobSpeed": "services/industry/industryJobSpeed",
  "corpGoalsState": "services/corporation/corpGoalsState",
  "corpGoalDeliveries": "services/corporation/corpGoalDeliveries",
  "corpGoalNotices": "services/corporation/corpGoalNotices",
  "corpGoalFunding": "services/corporation/corpGoalFunding",
  "bookmarkRuntimeState": "services/bookmark/bookmarkRuntimeState",
  "bookmarkRuntimeAccess": "services/bookmark/bookmarkRuntimeAccess",
  "bookmarkNotifications": "services/bookmark/bookmarkNotifications",
  "nativeNpcStore": "space/npc/nativeNpcStore",
  "nativeNpcWreckService": "space/npc/nativeNpcWreckService",
  "salvagerRuntime": "space/modules/salvagerRuntime",
  "itemCustody": "services/inventory/itemCustody",
  "droneRuntime": "services/drone/droneRuntime",
  "entityDogmaView": "space/runtime/entityDogmaView",
  "npcScenePort": "space/npc/npcScenePort",
  "liveModuleAttributes": "space/modules/liveModuleAttributes",
  "hackingBoardEngine": "services/exploration/hackingBoardEngine",
  "hackingContainerState": "services/exploration/hackingContainerState",
  "hackingMgrService": "services/exploration/hackingMgrService",
  // stock 261130.2 moved the incursion win evidence out of the retired career system.
  "careerHackingEvidence": "services/incursion/incursionLogistics",
  "deliveryItemCustody": "services/inventory/deliveryItemCustody",
  // LU Corp: Stack All on an office division after a member drop (playerCorpHome.dropToHangar).
  "invBrokerItemCustody": "services/inventory/invBrokerItemCustody",
  "signatureRuntime": "services/exploration/signatures/signatureRuntime",
  "fittingRuntime": "_secondary/fitting/fittingRuntime",
  "contractRuntimeState": "services/contracts/contractRuntimeState",
  "researchRuntime": "services/agent/researchRuntime",
  "researchRuntimeState": "services/agent/researchRuntimeState",
  "researchAuthority": "services/agent/researchAuthority",
  "agentAuthority": "services/agent/agentAuthority",
  "planetRuntimeStore": "services/planet/planetRuntimeStore",
  "planetOrbitalState": "services/planet/planetOrbitalState",
  "planetCostCalculator": "services/planet/planetCostCalculator",
  "walletState": "services/account/walletState",
  // LU Corp: a corp wallet command's receipt (findOwnerReceipt), read only; the join bonus asks whether the old code refunded one.
  "walletAuthorityReceiptState": "services/account/walletAuthorityReceiptState",
  "syntheticPilotStandIn": "services/_shared/syntheticPilotStandIn",
  // The pilot brain (_secondary/pilotBrain): what it reads of a hull.
  "entityCapacitor": "space/runtime/entityCapacitor",
  "runtimeState": "space/runtime/state",
  // Market phase A imports and b26 escorted pick-ups (_secondary/factionMarkets/imports.js,
  // _secondary/marketEscortedRoutes.js): territory reach, security band and the empire list.
  "livingEmpireTerritory": "space/npc/ambientTraffic/livingEmpireTerritory",
  "territoryReach": "space/npc/ambientTraffic/territoryReach",
  "securityBands": "space/securityBands",
  "empireEmployers": "services/corporation/empireEmployers",
  // b27 pirate haulers (_secondary/marketEscortedRoutes.js census): the shipment escort's own employer predicate.
  "livingSpecialtyProtection": "space/npc/ambientTraffic/livingSpecialtyProtection",
  // Mission builder v1 (_secondary/luMissions/agentIndex.js): the local pirate faction of an agent's system.
  "pirateFactionPolicy": "space/npc/pirateFactionPolicy",
  // Mission builder v1 (_secondary/luMissions/combatMissions.js): the Division Connections LP multiplier, so an
  // LU combat mission pays a skilled pilot the same LP a stock one does (read only).
  "standingRuntime": "services/character/standingRuntime",
  // Corp combat missions v1 (_secondary/playerCorporations/wiring.js): a combat pilot's mission LP goes to the member's own LP
  // wallet, idempotent by key (adjustCharacterWalletLPBalanceDurable).
  "lpWalletState": "services/corporation/lpWalletState",
  // Corp combat missions (same wiring): the stock corporation LP tax on that LP.
  "corporationTax": "services/corporation/corporationTax",
  // Item 87 lane A (playerCorpFlightsWiring/playerCorpFlightComposition): the
  // corp flight engine, its corp hull identity, and the mission journey the
  // flight plans on - the same named boundary as every other LU engine use.
  "corpFlights": "space/npc/ambientTraffic/corp/corpFlights",
  "corpHulls": "space/npc/ambientTraffic/corp/corpHulls",
  "livingMissionTravel": "space/npc/ambientTraffic/livingMissionTravel"
};

const engine = {};
for (const [name, relativePath] of Object.entries(domains)) {
  let loaded;
  Object.defineProperty(engine, name, {
    enumerable: true,
    get() {
      // Resolve only when explicitly used after runtime bootstrap. Failed
      // loads remain retryable; repeated hot-path calls avoid Node's resolver.
      if (loaded === undefined) loaded = require(path.join(__dirname, relativePath));
      return loaded;
    },
  });
}
// The file a domain loads from, for a caller that keeps its own list of the
// domains it uses and requires them itself (playerCorporations/runtimeAccess).
Object.defineProperty(engine, "pathOf", {
  enumerable: false,
  value: (name) => (Object.prototype.hasOwnProperty.call(domains, name) ? path.join(__dirname, domains[name]) : null),
});
module.exports = Object.freeze(engine);
