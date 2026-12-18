"use strict";

// The engine modules LU Corp's corp industry, PI, explorers and salvage use,
// each by a key with the symbols it calls, so `probe()` can name a module
// that went MISSING or a symbol that DRIFTed when the engine changes, instead
// of failing somewhere deep. Every key is a domain of ../../modApi.js (see
// docs/MOD-API.md); a key with no domain (an engine feature this tree's EveJS
// release does not have yet) answers as missing.

const path = require("node:path");
const engine = require(path.join(__dirname, "..", "..", "modApi"));

const GAME_MODULES = Object.freeze({
  corpCombatReceipts: { path: "services/dungeon/corpCombatReceipts", symbols: ["readIssuedEncounterDeath", "readIssuedEncounterHit", "describeIssuedEncounter", "findIssuedEncounterTarget", "ownsIssuedRetainedActor", "restoreIssuedOrdinaryRecipient", "publishedRecallEncounter", "matchesRecallRecipient"] },
  targetDamageApplication: { path: "space/runtime/targetDamageApplication", symbols: ["applyWeaponDamageToTarget"] },
  corporationState: { path: "services/corporation/corporationState", symbols: ["getCorporationRecord", "getCharacterIDsInCorporation"] },
  corporationRuntimeState: { path: "services/corporation/corporationRuntimeState", symbols: ["getCorporationOffices", "updateCorporationRecord", "CORP_ROLE_TRADER"] },
  corpWalletState: {
    path: "services/corporation/corpWalletState",
    symbols: ["getCorporationWalletBalance", "getCorporationWalletDivisionsInfo", "adjustCorporationWalletDivisionBalanceAsync", "transferCorporationWalletBalanceAsync"],
  },
  corporationNotifications: { path: "services/corporation/corporationNotifications", symbols: ["notifyCorporationMemberChanged"] },
  // A corp wallet command's receipt, read only (corpWallet.receiptOf: the join
  // bonus finds a refund the code before bonus attempts made).
  walletAuthorityReceiptState: { path: "services/account/walletAuthorityReceiptState", symbols: ["findOwnerReceipt"] },
  corporationOfficeInventoryObservers: { path: "services/inventory/corporationOfficeInventoryObservers", symbols: ["fanCorporationOfficeInventoryChanges"] },
  itemStore: { path: "services/inventory/itemStore", symbols: ["listContainerItems"] },
  // Frozen, copy-free item rows for read-only walks (kit office counts).
  simulationInventoryProjection: { path: "services/inventory/simulationInventoryProjection", symbols: ["listContainerItems"] },
  itemTypeRegistry: { path: "services/inventory/itemTypeRegistry", symbols: ["resolveItemByTypeID", "listItemTypes"] },
  liveFittingState: { path: "services/fitting/liveFittingState", symbols: ["getTypeAttributeValue", "getTypeDogmaAttributes", "getRequiredSkillRequirements", "buildShipResourceState", "selectAutoFitFlagForType"] },
  // Hold profile of a hull (lib/ships/holdProfile). Each symbol is
  // feature-detected there, so a DRIFT here only warns.
  specialShipHoldRegistry: {
    path: "services/inventory/specialShipHoldRegistry",
    symbols: ["SPECIAL_SHIP_HOLD_DEFINITIONS", "getSpecialShipHoldCapacity", "isSpecialShipHoldItemAllowed"],
  },
  miningInventory: { path: "services/mining/miningInventory", symbols: ["getShipHoldCapacityByFlag", "isItemTypeAllowedInHoldFlag"] },
  fleetHangarInventory: { path: "services/inventory/fleetHangarInventory", symbols: ["getFleetHangarCapacity"] },
  characterState: { path: "services/character/characterState", symbols: ["getCharacterRecord"] },
  syntheticPilotStandIn: { path: "services/_shared/syntheticPilotStandIn", symbols: ["PLAYER_CHARACTER_ID_MAX"] },
  skillState: { path: "services/skills/skillState", symbols: ["getCachedCharacterSkillMap"] },
  skillTrainingMath: { path: "services/skills/training/skillTrainingMath", symbols: [] },
  mailState: { path: "services/mail/mailState", symbols: ["sendMail"] },
  marketDaemonClient: { path: "services/market/marketDaemonClient", symbols: ["marketDaemonClient"] },
  // The real market (lib/market): which bids a seller reaches, and the
  // seller's sales tax (Accounting).
  marketTopology: { path: "services/market/marketTopology", symbols: ["isBidOrderInRange", "getJumpCount"] },
  marketRules: { path: "services/market/marketRules", symbols: ["getMarketContext"] },
  // Player structures S3 (lib/wiring buildFuel): a structure's fuel use and
  // expiry. The path and the symbols are from the PC research of 2026-11-12
  // and not yet confirmed live; an older eve.js without them leaves fuel off.
  structureServiceModules: {
    path: "services/structure/structureServiceModules",
    symbols: ["getEffectiveStructureServiceModuleCycleFuelNeed", "getStructureServiceModuleFuelGroupID", "estimateStructureServiceFuelExpiresAt"],
  },
  worldData: { path: "space/worldData", symbols: ["getSolarSystemByID", "getStationByID", "getStargatesForSystem", "getAsteroidBeltsForSystem"] },
  referenceData: { path: "services/_shared/referenceData", symbols: ["readStaticRows", "TABLE"] },
  gameStore: { path: "gameStore", symbols: ["read", "write", "remove", "ensureTable", "flushTableSync", "registerShutdownHook"] },
  durableHandoff: { path: "gameStore/durableHandoff", symbols: ["handoffFence"] },
  space: { path: "space/runtime", symbols: ["scenes", "getSceneByDescriptor"] },
  dungeonRuntime: { path: "services/dungeon/dungeonRuntime", symbols: ["listActiveInstancesBySystem", "getInstance"] },
  dungeonAuthority: { path: "services/dungeon/dungeonAuthority", symbols: ["getTemplateByID"] },
  reprocessingStaticData: { path: "services/reprocessing/reprocessingStaticData", symbols: ["getTypeMaterials", "getAdjustedAveragePrice", "getReprocessingProfile"] },
  // Skill type IDs and the default station efficiency (lib/jobs/reprocessYield).
  reprocessingConstants: {
    path: "services/reprocessing/reprocessingConstants",
    symbols: ["TYPE_REPROCESSING", "TYPE_REPROCESSING_EFFICIENCY", "TYPE_SCRAPMETAL_PROCESSING", "DEFAULT_STATION_REPROCESSING_EFFICIENCY", "ATTRIBUTE_REFINING_YIELD_MUTATOR"],
  },
  reprocessingRuntime: { path: "services/reprocessing/reprocessingRuntime", symbols: ["buildReprocessingQuotesForItems", "reprocessItems"] },
  persistenceRoles: { path: "gameStore/persistenceRoles", symbols: ["configuredRole", "roleMayDriveWorldState"] },
  chatHub: { path: "services/chat/chatHub", symbols: ["sendSystemMessage"] },
  miningRuntimeState: {
    path: "services/mining/miningRuntimeState",
    symbols: ["readPersistedSystemEntities", "writePersistedSystemEntity", "ensureSceneMiningState", "updateMineableState"],
  },
  miningDogma: { path: "services/mining/miningDogma", symbols: ["buildMiningModuleSnapshot"] },
  asteroidData: { path: "space/asteroids/asteroidData", symbols: ["getBeltsForSystem"] },
  // populateBeltField is under _testing; lib/adapters/miningState uses it.
  asteroidService: { path: "space/asteroids/asteroidService", symbols: ["_testing"] },
  tableRepository: { path: "gameStore/tableRepository", symbols: ["createTableRepository"] },
  // Career ladders: the corp's "[Auto Corp]" saved fittings and its skill
  // plans (lib/careers).
  fittingStore: { path: "_secondary/fitting/fittingStore", symbols: ["getOwnerFittings", "saveFitting"] },
  corpSkillPlanState: { path: "services/skills/plans/corpSkillPlanState", symbols: ["listCorpPlans", "createCorpPlan"] },
  industryStaticData: {
    path: "services/industry/industryStaticData",
    symbols: ["getBlueprintDefinitionByProductTypeID", "listBlueprintDefinitions", "getBlueprintDefinitionByTypeID", "getFacilityPayloadByID", "listFacilitiesForSession"],
  },
  // Invention (step 3): the encryption skills' type list (799) raw reads for
  // the lower per-level chance.
  typeListAuthority: { path: "services/inventory/typeListAuthority", symbols: ["matchesTypeList"] },
  // Blueprint ME/TE/runs and corp jobs (lib/planner/corpStock). getBlueprintState
  // writes a default record for a singleton-1 item without one: call it for
  // blueprint items only.
  industryRuntimeState: {
    path: "services/industry/industryRuntimeState",
    symbols: ["getBlueprintState", "listJobsByOwner", "getJobByID", "getManufacturingDeliveryEvidence", "resolveFacilityLocations", "installIndustryJob", "deliverIndustryJob", "quoteIndustryJob"],
  },
  // Corporation Projects (table corporationGoals), read by lib/planner/projectGoals.
  // Step 2: members act through stand-in sessions (lib/standin).
  industryConstants: { path: "services/industry/industryConstants", symbols: ["ROLE_FACTORY_MANAGER", "CORP_HANGAR_TAKE_ROLE_BY_FLAG"] },
  // Remote work by skill range (P2-1): eve.js caches members' industry skill
  // levels and does not see them change; the worker clears it before an install.
  industryRestrictions: { path: "services/industry/industryRestrictions", symbols: ["clearIndustryRestrictionCaches"] },
  // The server's job speed setting (industryJobSpeedMultiplier): the board's 30-day job cap.
  industryJobSpeed: { path: "services/industry/industryJobSpeed", symbols: ["resolveIndustryJobTimeFactor"] },
  corpGoalsState: { path: "services/corporation/corpGoalsState", symbols: ["GOAL_STATE", "getGoalsForCorporation", "getGoal", "recordGoalContribution"] },
  // Corporation Projects progress from members' work (lib/jobs/projectProgress).
  corpGoalDeliveries: {
    path: "services/corporation/corpGoalDeliveries",
    symbols: ["assertGoalDelivery", "creditGoalDelivery", "getAcceptableQuantity"],
  },
  // Salvage bookmarks (step 3, lib/salvage): the corp's shared folders.
  bookmarkRuntimeState: {
    path: "services/bookmark/bookmarkRuntimeState",
    symbols: ["ensureDefaultGroupForCorporation", "createAccessGroup", "listGroupsForCharacter", "addFolder", "listFolderViews", "createBookmark", "moveBookmarks", "getMyActiveBookmarks", "cleanupExpiredBookmarks", "deleteBookmarks", "deleteFolder"],
  },
  // Reads one folder's bookmarks whatever any character has active.
  bookmarkRuntimeAccess: { path: "services/bookmark/bookmarkRuntimeAccess", symbols: ["listBookmarksForFolder"] },
  bookmarkNotifications: {
    path: "services/bookmark/bookmarkNotifications",
    symbols: ["notifyBookmarksAdded", "notifyBookmarksMoved", "notifyBookmarksRemoved", "notifyFolderDeleted", "captureFolderRecipients"],
  },
  // Salvage runs (step 3 phase 4, lib/salvage): native NPC wrecks, eve.js's
  // salvage chance and reward pools, and wreck loot into the corp hangar.
  // PI phase 6 (lib/pi/piFlight): native cargo rows on the PI ship, which its wreck takes.
  nativeNpcStore: { path: "space/npc/nativeNpcStore", symbols: ["listNativeWrecks", "listNativeWreckItemsForWreck", "removeNativeWreckCascade", "getNativeWreck", "upsertNativeWreck", "getNativeEntity", "allocateCargoID", "upsertNativeCargo"] },
  // PI phase 6: the PI ship's warp out (op hulls require it directly in wiring's buildCombatDeps).
  npcRuntime: { path: "space/npc/npcRuntime", symbols: ["warpToPoint"] },
  nativeNpcWreckService: { path: "space/npc/nativeNpcWreckService", symbols: ["destroyNativeWreck", "transferNativeWreckOwnership", "refreshNativeWreckRuntimeEntity"] },
  // buildSalvageRewardEntries is under _testing.
  salvagerRuntime: { path: "space/modules/salvagerRuntime", symbols: ["buildSalvageChanceSnapshot", "_testing"] },
  itemCustody: { path: "services/inventory/itemCustody", symbols: ["transfer", "custodyRef", "CUSTODY_REASON"] },
  // The merge eve.js's invbroker StackAll makes (playerCorpHome.dropToHangar's Stack All).
  invBrokerItemCustody: { path: "services/inventory/invBrokerItemCustody", symbols: ["mergeStacks"] },
  // On-grid salvage (step 3 phase 4b, lib/salvage/onGridSalvage): a member's
  // hull flies its modules and salvage drones (luFleetCore memberSalvage).
  droneRuntime: {
    path: "services/drone/droneRuntime",
    symbols: ["launchManagedTransientNpcDroneFlight", "cleanupManagedTransientNpcDroneFlightsForController"],
  },
  entityDogmaView: { path: "space/runtime/entityDogmaView", symbols: ["getEntityRuntimeFittedItems"] },
  // luFleetCore's file (overlay; its resolve fallback serves it under
  // server/src). eve.js's npcBehaviorLoop keeps its own copy under __testing
  // only, so on-grid salvage activates modules with this one, as luFleetCore's
  // own NPC module users do.
  npcScenePort: { path: "space/npc/npcScenePort", symbols: ["buildNpcPseudoSession"] },
  // Explorers (step 3 phase 5, lib/explore): eve.js's hacking board, a
  // hacked can's state, and the site service that materializes the cans.
  // Starting an attempt needs a session; settling its result does not, so an
  // explorer plays the board with the engine and settles it here.
  liveModuleAttributes: { path: "space/modules/liveModuleAttributes", symbols: ["buildLiveModuleAttributeMap"] },
  hackingBoardEngine: { path: "services/exploration/hackingBoardEngine", symbols: ["create", "step", "publicTile", "neighbours", "canReveal", "constants"] },
  dungeonUniverseSiteService: {
    path: "services/dungeon/dungeonUniverseSiteService",
    symbols: ["ensureSiteContentsMaterialized", "destroyMaterializedContentEntity", "maybeCompleteMaterializedDataRelicSite", "maybeCompleteMaterializedDataRelicSiteForContainerID"],
  },
  hackingContainerState: {
    path: "services/exploration/hackingContainerState",
    symbols: ["commitOutcome", "setTransientState", "getState", "isHackable", "canAttempt", "isDestroyed", "HACKED", "SECURE"],
  },
  hackingMgrService: { path: "services/exploration/hackingMgrService", symbols: ["retryPendingSuccessEffects", "retryPendingFailureEffects"] },
  careerHackingEvidence: { path: "services/incursion/incursionLogistics", symbols: ["prepareWin", "isPreparedWin"] },
  deliveryItemCustody: { path: "services/inventory/deliveryItemCustody", symbols: ["transferItem"] },
  dungeonUniverseRuntime: { path: "services/dungeon/dungeonUniverseRuntime", symbols: ["ensureSystemUniversePersistentSites"] },
  signatureRuntime: { path: "services/exploration/signatures/signatureRuntime", symbols: ["listSystemSignatureSites"] },
  fittingRuntime: { path: "_secondary/fitting/fittingRuntime", symbols: ["getShipFittingSnapshot"] },
  corpGoalNotices: { path: "services/corporation/corpGoalNotices", symbols: ["publishContributed", "publishProgressed", "publishCompleted"] },
  // A funded Manufacture project that completes returns its unearned reward
  // ISK, as creditGoalDelivery does for Deliver item projects.
  corpGoalFunding: { path: "services/corporation/corpGoalFunding", symbols: ["settleAsync"] },
  // Step 2 phase 7: members haul courier contracts assigned to the corp
  // (lib/jobs/couriers) and run R&D agents (lib/jobs/research).
  contractRuntimeState: {
    path: "services/contracts/contractRuntimeState",
    symbols: ["filterContractsForOwner", "getContractRecord", "acceptContract", "completeContract"],
  },
  researchRuntime: {
    path: "services/agent/researchRuntime",
    symbols: ["startResearch", "getStartResearchRefusal", "listQualifyingFields", "getAccruedPoints", "buyDatacores"],
  },
  researchRuntimeState: { path: "services/agent/researchRuntimeState", symbols: ["listProjects"] },
  researchAuthority: { path: "services/agent/researchAuthority", symbols: ["getDatacoreTypeIDForField"] },
  agentAuthority: { path: "services/agent/agentAuthority", symbols: ["listAgents", "getAgentByID"] },
  // Planetary industry (PI phase 2, lib/pi/piEveJs, the only user): simulated
  // colonies sample eve.js's resource layers, extractor quote and schematics;
  // fees and taxes go through eve.js's wallets. getEcuProgramOutput is under
  // _testing (piEveJs has a copy of the formula when it is missing).
  planetRuntimeStore: {
    path: "services/planet/planetRuntimeStore",
    symbols: ["getOrCreatePlanetResources", "getResourceLayer", "estimateProgramResult", "evaluateResourceValueAt", "_testing"],
  },
  planetStaticData: {
    path: "services/planet/planetStaticData",
    symbols: ["getPlanetResourceTypeIDs", "getAllSchematics", "getSchematicsByOutputTypeID", "getCPUAndPowerForPinType", "getTypeBasePrice", "getCommandCenterUpgradeCost", "COMMAND_CENTER_INFO_BY_LEVEL", "getCommodityTier", "getTypeAttribute", "ATTRIBUTE", "listPITypeInfos"],
  },
  planetOrbitalState: {
    path: "services/planet/planetOrbitalState",
    symbols: ["buildDefaultCustomsOfficeItemID", "resolveOrbitalOrDefaultByID", "listOrbitalsForPlanet", "peekOrbitalOwnerID", "getTaxRate"],
  },
  planetCostCalculator: { path: "services/planet/planetCostCalculator", symbols: ["calculateExportTax", "calculateImportTax", "PI_JOURNAL_ENTRY_TYPE"] },
  walletState: { path: "services/account/walletState", symbols: ["adjustCharacterBalanceAsync", "getCharacterWallet"] },
  // The client's protobuf schema for a goal's contributionConfig. Side-effect
  // free and already loaded by the server; the root is built once.
});

function game(key) {
  const entry = GAME_MODULES[key];
  if (!entry) throw new Error(`playerCorporations: unknown engine module "${key}"`);
  if (!engine.pathOf(key)) throw new Error(`playerCorporations: engine module "${key}" (${entry.path}) is not a modApi domain`);
  try {
    // Required each time (Node keeps the module), so a load hook sees every
    // call, as it would for a plain require.
    return require(engine.pathOf(key));
  } catch (error) {
    const wrapped = new Error(`playerCorporations: engine module "${key}" (${entry.path}) failed to load: ${error.message}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

// [{ key, status: "ok"|"MISSING"|"DRIFT", missing: [symbol] }]
function probe() {
  return Object.entries(GAME_MODULES).map(([key, entry]) => {
    let loaded;
    try {
      loaded = game(key);
    } catch (_) {
      return { key, status: "MISSING", missing: [] };
    }
    const missing = entry.symbols.filter((symbol) => !(loaded && symbol in loaded));
    return { key, status: missing.length ? "DRIFT" : "ok", missing };
  });
}

module.exports = { GAME_MODULES, game, probe };
