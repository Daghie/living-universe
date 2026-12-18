"use strict";

const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");
const { getNpcCombatPort: getCombatPort } = require(path.join(__dirname, "../../space/npc/npcScenePort"));
const getNpcCombatPort = (scene, hooks) => getCombatPort(scene,
  hooks && typeof hooks.buildNpcPseudoSession === "function" ? hooks : "miningOperations");

const config = require(path.join(__dirname, "../../config"));
const gates = require(path.join(__dirname, "../../config/subsystemGates"));
const log = require(path.join(__dirname, "../../utils/logger"));
const npcService = require(path.join(__dirname, "../../space/npc"));
const npcHostilityClasses = require(path.join(__dirname, "../../space/npc/npcHostilityClasses"));
const { createFactionReader } = require(path.join(__dirname, "../../space/npc/ambientTraffic/livingConflictFactions"));
const worldData = require(path.join(__dirname, "../../space/worldData"));
const securityBands = require(path.join(__dirname, "../../space/securityBands"));
const {
  findSafeWarpOriginAnchor,
} = require(path.join(__dirname, "../../space/npc/npcWarpOrigins"));
// The crew-defense decision itself, with no dependencies of its own so it can be executed
// without a database. This file gathers; that module decides. See its header.
const managedCrewDefensePolicy = require(path.join(
  __dirname,
  "./managedCrewDefensePolicy",
));
// LU: per-hull orders for hired crews (LU Command's grid view). See its header.
const crewShipOrders = require(path.join(__dirname, "./crewShipOrders"));
const {
  getNpcProfile,
  resolveNpcSpawnGroup,
  resolveNpcProfile,
} = require(path.join(__dirname, "../../space/npc/npcData"));
const {
  buildDefinitionsForSpawnGroup,
} = require(path.join(__dirname, "../../space/npc/npcSelection"));
const {
  ICE_MINING_POOL_ID,
} = require(path.join(__dirname, "../../space/npc/miningNpcCatalog"));
const {
  buildShipResourceState,
  getAttributeIDByNames,
  getEffectTypeRecord,
  getTypeAttributeValue,
  getTypeEffectRecords,
  isModuleOnline,
} = require(path.join(__dirname, "../fitting/liveFittingState"));
const {
  resolveItemByName,
  resolveItemByTypeID,
} = require(path.join(__dirname, "../inventory/itemTypeRegistry"));
const {
  createSpaceItemForOwner,
  consumeInventoryItemQuantity,
  grantItemToOwnerLocation,
  listContainerItems,
  removeInventoryItem,
} = require(path.join(__dirname, "../inventory/itemStore"));
const {
  getNpcFittedModuleItems,
  getNpcLoadedChargeForModule,
} = require(path.join(__dirname, "../../space/npc/npcEquipment"));
const {
  isMissileWeaponFamily,
  isTurretCycleWeaponFamily,
} = require(path.join(__dirname, "../../space/combat/weaponDogma"));
const {
  ensureSceneMiningState,
  getMineableState,
  isMineableStaticEntity,
} = require("./miningRuntimeState");
const {
  buildMiningModuleSnapshot,
  isMiningEffectRecord,
  resolveMiningFamily,
} = require("./miningDogma");
// What is in whose hold, and what moved. This file decides which ship flies where
// and when a can is spawned; that one owns the arithmetic and the ledger, so the
// unload accounting has a boundary a foreign implementation could land behind.
// See its header.
const {
  ORE_ORIGIN,
  MINING_CARGO_FULL_EPSILON_M3,
  getDefaultOreCustodyService,
} = require("./miningOreCustody");
const {
  resolveAggressorStandingProfile,
} = require("./miningNpcStandings");
const {
  ENTITY_TYPE,
} = require(path.join(__dirname, "../../space/entityConstants"));
const {
  buildChildEntityScopeMetadata,
  canEntitiesInteractLocally,
  resolveEntityInteractionScope,
} = require(path.join(
  __dirname,
  "../../space/destiny/identity/interactionScope",
));

const MAX_MINING_NPC_COMMAND_SPAWN_COUNT = 25;
const DEFAULT_MINING_FLEET_QUERY = "npc_mining_ops_highsec";
const DEFAULT_MINING_FLEET_QUERY_BY_BAND = Object.freeze({
  highsec: "npc_mining_ops_highsec",
  lowsec: "npc_mining_ops_lowsec",
  nullsec: "npc_mining_ops_nullsec",
});
const DEFAULT_ICE_MINING_FLEET_QUERY = ICE_MINING_POOL_ID;
const DEFAULT_MINING_RESPONSE_QUERY = "npc_laser_hostiles";
const DEFAULT_MINING_HAULER_QUERY = "npc_mining_hauler_highsec";
const DEFAULT_MINING_HAULER_QUERY_BY_BAND = Object.freeze({
  highsec: "npc_mining_hauler_highsec",
  lowsec: "npc_mining_hauler_lowsec",
  nullsec: "npc_mining_hauler_nullsec",
});
const DEFAULT_MINING_FLEET_COUNT = 1;
const DEFAULT_MINING_RESPONSE_COUNT = 8;
const DEFAULT_MINING_HAULER_COUNT = 1;
const DEFAULT_MINING_WARP_INGRESS_DURATION_MS = 2_500;
const DEFAULT_MINING_WARP_LANDING_RADIUS_METERS = 2_500;
const DEFAULT_MINING_FLEET_SPREAD_METERS = 1_500;
const DEFAULT_MINING_HAUL_THRESHOLD_RATIO = 0.85;
const DEFAULT_MINING_HAULER_UNLOAD_DURATION_MS = 8_000;
const DEFAULT_MINING_HAULER_INITIAL_DELAY_MS = 5_400_000;
const DEFAULT_MINING_HAULER_REPEAT_DELAY_MS = 1_800_000;
const DEFAULT_MINING_MINER_CARGO_CAPACITY_M3 = 35_000;
const DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3 = 65_000;
const DEFAULT_MINING_JETCAN_CAPACITY_M3 = 27_500;
const DEFAULT_MINING_JETCAN_LIFETIME_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MINING_SUPPORT_PICKUP_RANGE_METERS = 2_500;
const DEFAULT_MINING_SUPPORT_PICKUP_SETTLE_MS = 8_000;
const MINING_JETTISON_EFFECT_GUID = "effects.Jettison";
const MINING_TRACTOR_EFFECT_NAME = "tractorBeamCan";
const MINING_JETCAN_DESTRUCTION_EFFECT_ID = 3;
const DEFAULT_MINING_AGGRESSION_MEMORY_MS = 180_000;
const DEFAULT_MINING_RESPONSE_COOLDOWN_MS = 60_000;
const DEFAULT_MINING_RESPONSE_RETREAT_DELAY_MS = 120_000;
const MINING_FLEET_THINK_INTERVAL_MS = 1_000;
const MINING_FLEET_LIFETIME_MS = 7_200_000; // 2 hours, then the fleet warps off grid and despawns
const MINING_RANGE_BUFFER_METERS = 500;
const MINING_ORBIT_DISTANCE_METERS = 5_000;
const MINING_TARGET_CLAIM_PENALTY_METERS = 7_500;
const MINING_HAULER_LANDING_RADIUS_METERS = 750;
// A delivery used to fire off its own completion timer, so a hauler killed in
// warp still emptied every miner's hold into the station. Both delivery paths
// now wait for a ship that is actually there, and these two bound that wait:
// how long a cycle holds out for an arrival before the miners keep their ore,
// and how close to the drop-off a support hauler has to be to count as landed.
const MINING_HAUL_ARRIVAL_GRACE_MS = 30_000;
const MINING_HAULER_DELIVERY_ARRIVAL_RADIUS_METERS = 5_000;
const FLEET_HANGAR_CAPACITY_ATTRIBUTE_ID =
  getAttributeIDByNames("fleetHangarCapacity") || 912;
const DEFAULT_MANAGED_MINING_DEFENSE_REQUIRED_OVERMATCH = 3;
const DEFAULT_MANAGED_MINING_DEFENSE_MAX_BOUNTY_ISK = 30_000;
const DEFAULT_MANAGED_MINING_DEFENSE_RETREAT_SHIELD_RATIO = 0.65;
const DEFAULT_MANAGED_MINING_DEFENSE_MAX_ACTIVE_DRONES = 20;
const DEFAULT_MANAGED_MINING_DEFENSE_SCAN_RANGE_METERS = 100_000;
const DEFAULT_MANAGED_MINING_DEFENSE_SCAN_INTERVAL_MS = 5_000;
const DEFAULT_MANAGED_MINING_DEFENSE_RETREAT_COOLDOWN_MS = 30_000;
const MINING_FLEET_COMMAND_BURST_AFFINITY_BASE = 1_500_000_000;
// Both live in managedCrewDefensePolicy.js, which is where they are tested. Aliased here
// because the escort engagement path below reads the same two rules.
const MANAGED_MINING_DEFENSE_REJECTED_NAME_PATTERN =
  managedCrewDefensePolicy.REJECTED_NAME_PATTERN;
const MANAGED_MINING_DEFENSE_HOSTILE_UTILITY_GROUP_IDS =
  managedCrewDefensePolicy.HOSTILE_UTILITY_GROUP_IDS;
const MANAGED_INDUSTRIAL_CREW_ROLES = new Set([
  "miner",
  "mining_support",
  "hauler",
  "combat",
]);

// How closely an escort wing sits on its owner's ship. Follow orders carry
// allowWeapons: false on purpose -- a manual follow order makes the followed
// ship the controller's target, and the one ship an escort must never shoot
// is the owner it follows.
const ESCORT_FOLLOW_RANGE_METERS = 2_500;
// Engagement orbit around whatever the wing is shooting: inside every escort
// doctrine's weapon envelope (125mm rails, heavy missiles, 150mm rails).
const ESCORT_ENGAGE_ORBIT_METERS = 6_500;
// How far from its employer a wing will go to pick a fight. An engaged hull
// holds a 6.5 km orbit on its target, so this is also how far the wing can end
// up from the ship it is paid to guard: wide enough for a belt or a mission
// pocket, tight enough that a sniper across the grid cannot pull it off.
const ESCORT_ENGAGEMENT_RANGE_METERS = 100_000;
// Past this gap the wing warps to its employer instead of burning after them.
// It sits above every sensible on-grid spread and below the shortest warp, so
// a wing that merely got strung out chasing an orbit does not warp, and a wing
// whose employer just crossed the system does.
const ESCORT_WARP_FOLLOW_RANGE_METERS = 150_000;

const miningFleetStateByID = new Map();
const startupSceneSeedSet = new Set();
const miningCargoCapacitySnapshotByEntity = new WeakMap();
// The process-wide ore ledger. Constructing it resolves nothing, so this costs
// no import work; its own dependencies are required on first use.
const oreCustody = getDefaultOreCustodyService();

// The two seams that turn custody from a process-memory counter into something
// durable and spendable. Both are wired HERE rather than defaulted inside
// miningOreCustody, so that module keeps no import of the gameStore or the
// living economy and goes on running in the fast lane.
//
// The store is lazy: constructing the repository opens the database, and this
// file is required by tests that never touch one.
let miningCustodyStore = null;
function getMiningCustodyStore() {
  if (!miningCustodyStore) {
    miningCustodyStore = require("./miningCustodyStore").getDefaultMiningCustodyStore();
  }
  return miningCustodyStore;
}
const lazyCustodyStore = [
  "clear", "load", "removeDelivery", "removeHolding",
  "saveDelivery", "saveExternalReceipt", "removeExternalReceipt", "saveHolding", "saveLedger", "returnHolding", "fenceCorpDelivery", "saveRecoveredCorpExtraction",
].reduce((surface, method) => {
  surface[method] = (...args) => getMiningCustodyStore()[method](...args);
  return surface;
}, {});
if (config.miningNpcCustodyPersistenceEnabled !== false) {
  oreCustody.setStore(lazyCustodyStore);
}

// Ore an NPC crew brings home becomes stock at a station a corporation owns.
// The delivery record used to carry a destinationID nothing read while
// livingEconomyProcurement bought the same ore off the market; this hands the
// manifest to the living economy inside the custody settlement, and the
// economy's own pulse does the market write, idempotently.
function creditDeliveryToEconomy(delivery) {
  // LU: a managed fleet with its own ore sink (a player corp op) keeps its ore.
  const sinkFleet = miningFleetStateByID.get(toInt(delivery && delivery.fleetID, 0)) || null;
  if (delivery?.corpOp && (sinkFleet?.operatorKind !== "player_corp_op" ||
      sinkFleet.operatorID !== delivery.corpOp.opID || typeof sinkFleet.onOreDelivered !== "function")) {
    return { success: false, errorMsg: "PLAYER_CORP_ORE_SINK_PENDING" };
  }
  if (sinkFleet && typeof sinkFleet.onOreDelivered === "function") {
    return sinkFleet.onOreDelivered(delivery);
  }
  if (config.miningNpcEconomyDeliveryEnabled === false) {
    return { success: false, errorMsg: "MINING_ECONOMY_DELIVERY_DISABLED" };
  }
  // Checked before the require, not inside it: pulling the living economy in
  // costs the whole space runtime, and a server with the economy switched off
  // should not pay that on every delivery.
  if (!gates.isEnabled("livingEconomy", config)) {
    return gates.disabledResult("livingEconomy", config);
  }
  const fleetRecord = miningFleetStateByID.get(toInt(delivery && delivery.fleetID, 0)) || null;
  return require(path.join(
    __dirname,
    "../../space/npc/ambientTraffic/livingEconomyRuntime",
  )).notifyCustodyDelivery(delivery, {
    nowMs: toInt(delivery && delivery.deliveredAtMs, Date.now()),
    systemID: toInt(fleetRecord && fleetRecord.systemID, 0),
  });
}
oreCustody.setStockCredit(creditDeliveryToEconomy);

// Custody had a careful write-off path for a lost SHIP and none for a lost
// PROCESS. Read the ledger back once per process, before the first cycle, and
// write off every hold that did not survive the restart.
let oreCustodyRestored = false;
let oreCustodyRetryAtMs = 0;
function ensureOreCustodyRestored(nowMs = Date.now()) {
  if (oreCustodyRestored || config.miningNpcCustodyPersistenceEnabled === false) return null;
  const wallNow = Date.now();
  if (wallNow < oreCustodyRetryAtMs) return null;
  oreCustodyRetryAtMs = wallNow + 1000;
  try {
    const retained = require("./miningCargoCommits").readRetainedPaidMiningHolds();
    if (!retained.success) return null;
    const retainedHoldIDs = [...retained.data.values()].map(hold => hold.itemID);
    const result = oreCustody.restoreFromStore({ nowMs, reason: "process_restart", retainedHoldIDs });
    oreCustodyRestored = result.restored || result.reason === "EMPTY";
    return result;
  } catch (error) {
    log.warn(
      `[MiningFleet] ore custody restore failed: ${String(error && error.message || error)}`,
    );
    return null;
  }
}
let nextMiningFleetID = 1;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function normalizeMiningResourceKind(value, fallback = null) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "ore" || normalized === "ice" || normalized === "gas"
    ? normalized
    : fallback;
}

function getSceneClockMs(scene) {
  return scene && typeof scene.getCurrentSimTimeMs === "function"
    ? toFiniteNumber(scene.getCurrentSimTimeMs(), Date.now())
    : Date.now();
}

function distance(left, right) {
  const dx = toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0);
  const dy = toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0);
  const dz = toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0);
  return Math.sqrt((dx ** 2) + (dy ** 2) + (dz ** 2));
}

function getSurfaceDistance(left, right) {
  return Math.max(
    0,
    distance(left && left.position, right && right.position) -
      toFiniteNumber(left && left.radius, 0) -
      toFiniteNumber(right && right.radius, 0),
  );
}

function cloneVector(source = null, fallback = { x: 0, y: 0, z: 0 }) {
  return {
    x: toFiniteNumber(source && source.x, fallback.x),
    y: toFiniteNumber(source && source.y, fallback.y),
    z: toFiniteNumber(source && source.z, fallback.z),
  };
}

function normalizeVector(source = null, fallback = { x: 1, y: 0, z: 0 }) {
  const vector = cloneVector(source, fallback);
  const length = Math.sqrt(
    (vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2),
  );
  if (!Number.isFinite(length) || length <= 0) {
    return cloneVector(fallback);
  }
  return {
    x: vector.x / length,
    y: vector.y / length,
    z: vector.z / length,
  };
}

function getManagedDroneRuntime() {
  return require(path.join(__dirname, "../drone/droneRuntime"));
}

// F2 (bundle 18): why a materialized LU miner sits at its belt with no laser, one line per
// miner (_secondary/miningLaserWatch.js). Each LU fleet think notes its reasons.
let miningLaserWatch = null;
function getMiningLaserWatch() {
  return miningLaserWatch ||= require("../../_secondary/miningLaserWatch")
    .createMiningLaserWatch({ log });
}

// LU F2b (bundle 19): an LU miner's crystal matches the ore it mines.
function getMiningCrystalForOre() {
  return require("../../_secondary/miningCrystalForOre").getMiningCrystalForOre();
}

// LU order 23 / item 34 (b30.4): LU faction miners mine Mercoxit only with a deep-core module.
// Living fleets only; players and other fleets keep the stock rule (_secondary/deepCoreOreGate).
function getDeepCoreOreGate() {
  return require("../../_secondary/deepCoreOreGate").getDeepCoreOreGate();
}

function getEntityDroneBayTypeIDs(entity) {
  const bay = resolveManagedEntityDroneDoctrine(entity)?.bayEntries;
  return (Array.isArray(bay) ? bay : []).map((entry) => toInt(entry && entry.typeID, 0)).filter((id) => id > 0);
}

// Lazy for the same reason as the drone runtime: it reaches the space runtime, and this module
// is required by things that only want to plan a mining fleet.
function getHostileModuleRuntime() {
  return require(path.join(__dirname, "../../space/modules/hostileModuleRuntime"));
}

// Tests for operator fields only, so it is true of *every* externally managed
// fleet, not just player-hired industrial crews. spawnManagedMiningFleet
// requires operatorKind and operatorID, so anything spawned through it matches —
// including fleets a mod or secondary service spawns for its own reasons. Was
// named isManagedIndustrialMiningFleet, which read as "industrial hirelings
// only" and made the managed threat/retreat paths below look narrower than they
// are.
function hasManagedOperator(fleetRecord) {
  return Boolean(
    fleetRecord &&
    String(fleetRecord.operatorKind || "").trim() &&
    String(fleetRecord.operatorID || "").trim(),
  );
}

function normalizeManagedThreatDoctrine(source = {}) {
  const doctrine =
    source && typeof source === "object"
      ? source
      : {};
  return {
    requiredCrewOvermatch: Math.max(
      1,
      toFiniteNumber(
        doctrine.requiredCrewOvermatch,
        toFiniteNumber(
          config.miningNpcManagedDefenseRequiredOvermatch,
          DEFAULT_MANAGED_MINING_DEFENSE_REQUIRED_OVERMATCH,
        ),
      ),
    ),
    maximumThreatBountyISK: Math.max(
      0,
      toFiniteNumber(
        doctrine.maximumThreatBountyISK,
        toFiniteNumber(
          config.miningNpcManagedDefenseMaxBountyISK,
          DEFAULT_MANAGED_MINING_DEFENSE_MAX_BOUNTY_ISK,
        ),
      ),
    ),
    projectedCasualtyProbabilityCeiling: Math.max(
      0,
      toFiniteNumber(
        doctrine.projectedCasualtyProbabilityCeiling,
        0.01,
      ),
    ),
  };
}

function getManagedFleetOwnerCharacterID(fleetRecord) {
  return normalizePositiveInteger(
    fleetRecord &&
      (
        fleetRecord.createdByCharacterID ||
        fleetRecord.cargoOwnerID
      ),
    0,
  );
}

function listCoLocatedManagedIndustrialFleets(
  scene,
  fleetRecord,
) {
  if (
    !scene ||
    !hasManagedOperator(fleetRecord)
  ) {
    return [fleetRecord].filter(Boolean);
  }
  const ownerCharacterID =
    getManagedFleetOwnerCharacterID(fleetRecord);
  const systemID = normalizePositiveInteger(
    fleetRecord.systemID || scene.systemID,
    0,
  );
  const siteID = normalizePositiveInteger(
    fleetRecord.targetShipID,
    0,
  );
  if (!(ownerCharacterID > 0) || !(siteID > 0)) {
    return [fleetRecord];
  }
  return [...miningFleetStateByID.values()]
    .filter((candidate) => (
      hasManagedOperator(candidate) &&
      getManagedFleetOwnerCharacterID(candidate) ===
        ownerCharacterID &&
      normalizePositiveInteger(candidate.systemID, 0) ===
        systemID &&
      normalizePositiveInteger(candidate.targetShipID, 0) ===
        siteID &&
      ["mining", "defending"].includes(
        String(candidate.state || ""),
      ) &&
      getFleetEntities(scene, candidate).length > 0
    ))
    .sort(
      (left, right) =>
        toInt(left.fleetID, 0) -
        toInt(right.fleetID, 0),
    );
}

function getManagedFleetDefensiveDroneState(fleetRecord) {
  if (
    !fleetRecord.defensiveDroneFlightIDsByControllerID ||
    typeof fleetRecord.defensiveDroneFlightIDsByControllerID !== "object"
  ) {
    fleetRecord.defensiveDroneFlightIDsByControllerID = {};
  }
  return fleetRecord.defensiveDroneFlightIDsByControllerID;
}

function notifyManagedDroneStockChanged(
  fleetRecord,
  controllerEntity,
  stock,
  event = {},
) {
  if (
    !fleetRecord ||
    typeof fleetRecord.onManagedDroneStockChanged !== "function" ||
    !stock
  ) {
    return null;
  }
  const payload = {
    ...event,
    stock,
    atMs: Math.max(
      0,
      toInt(event.atMs, Date.now()),
    ),
    fleetID: toInt(fleetRecord.fleetID, 0),
    operatorKind: fleetRecord.operatorKind,
    operatorID: fleetRecord.operatorID,
    controllerEntityID: toInt(
      controllerEntity && controllerEntity.itemID,
      0,
    ),
    controllerTypeID: toInt(
      controllerEntity && controllerEntity.typeID,
      0,
    ),
  };
  try {
    return fleetRecord.onManagedDroneStockChanged(payload);
  } catch (error) {
    log.error(
      `[MiningFleet] managed drone stock callback failed ` +
      `fleet=${fleetRecord.fleetID} ` +
      `controller=${payload.controllerEntityID}: ` +
      String(error && error.message || error),
    );
    return {
      success: false,
      errorMsg: "MANAGED_DRONE_STOCK_CALLBACK_FAILED",
    };
  }
}

function resolveManagedEntityDroneDoctrine(entity) {
  const controller = entity
    ? npcService.getControllerByEntityID(
        toInt(entity.itemID, 0),
      )
    : null;
  const definition =
    controller &&
    controller.definitionSnapshot &&
    typeof controller.definitionSnapshot === "object"
      ? controller.definitionSnapshot
      : null;
  const loadout =
    definition &&
    definition.loadout &&
    typeof definition.loadout === "object"
      ? definition.loadout
      : {};
  const governance =
    entity &&
    entity.doctrineGovernance &&
    typeof entity.doctrineGovernance === "object"
      ? entity.doctrineGovernance
      : {};
  const bayEntries = [
    entity && entity.governedDroneBay,
    entity && entity.droneBay,
    entity && entity.npcDroneBay,
    governance.droneBay,
    loadout.droneBay,
  ].find(
    (entries) =>
      Array.isArray(entries) && entries.length > 0,
  ) || [];
  const defenseFlights = [
    entity && entity.defensiveDroneFlights,
    entity && entity.defenseFlights,
    governance.defenseFlights,
    loadout.defenseFlights,
  ].find(
    (entries) =>
      Array.isArray(entries) && entries.length > 0,
  ) || [];
  return {
    bayEntries,
    defenseFlights,
  };
}

// Resolve the item type here, where the registry is; the rule that turns a group name and a
// radius into a hull class lives in the policy module.
function resolveManagedThreatSizeClass(entity) {
  const itemType =
    resolveItemByTypeID(
      toInt(entity && entity.typeID, 0),
    ) || {};
  return managedCrewDefensePolicy.classifyHullSize({
    groupName:
      itemType.groupName ||
      itemType.group ||
      (entity && entity.groupName) ||
      "",
    radius: toFiniteNumber(
      entity && entity.radius,
      toFiniteNumber(itemType.radius, 0),
    ),
  });
}

function selectManagedDefenseFlight(
  defenseFlights,
  targetSizeClass,
) {
  return managedCrewDefensePolicy.selectManagedDefenseFlight(
    defenseFlights,
    targetSizeClass,
  );
}

function getManagedDefenseFlightPower(flight) {
  if (!flight) {
    return 0;
  }
  const droneTypeID = toInt(
    flight.droneTypeID ?? flight.typeID,
    0,
  );
  const launchCount = Math.max(
    0,
    toInt(
      flight.launchCount ?? flight.quantity,
      0,
    ),
  );
  const bandwidthPerDrone = Math.max(
    0,
    toFiniteNumber(
      getTypeAttributeValue(
        droneTypeID,
        "droneBandwidthUsed",
        "droneBandwidthLoad",
      ),
      0,
    ),
  );
  return (
    launchCount *
    Math.max(1, bandwidthPerDrone / 5)
  );
}

function getEntityCombatHealthSnapshot(entity) {
  return managedCrewDefensePolicy.getEntityCombatHealthSnapshot(entity);
}

// Gather what the decision needs, then let managedCrewDefensePolicy make it. Every adapter
// below is lazy because this runs in the tick for every threat in scan range, and most calls
// are refused before they cost a module sweep or a hull-attribute lookup.
function assessManagedIndustrialThreat(
  scene,
  fleetRecord,
  aggressorEntity,
) {
  const known = Boolean(
    scene &&
    fleetRecord &&
    aggressorEntity &&
    aggressorEntity.nativeNpc === true,
  );
  const aggressorController = known
    ? npcService.getControllerByEntityID(
        toInt(aggressorEntity.itemID, 0),
      )
    : null;
  const definition =
    aggressorController &&
    aggressorController.definitionSnapshot &&
    typeof aggressorController.definitionSnapshot === "object"
      ? aggressorController.definitionSnapshot
      : null;
  const trustedDefinition = Boolean(
    known &&
    aggressorController &&
    definition &&
    aggressorEntity.capitalNpc !== true,
  );
  return managedCrewDefensePolicy.assessManagedCrewDefense(
    {
      enabled: config.miningNpcManagedDefenseEnabled === true,
      maximumActiveDronesPerFleet: Math.max(
        0,
        toInt(
          config.miningNpcManagedDefenseMaxActiveDrones,
          DEFAULT_MANAGED_MINING_DEFENSE_MAX_ACTIVE_DRONES,
        ),
      ),
      threat: {
        known,
        trustedDefinition,
        sizeClass: trustedDefinition
          ? resolveManagedThreatSizeClass(aggressorEntity)
          : "unknown",
        name: trustedDefinition
          ? [
              aggressorEntity.itemName,
              aggressorEntity.slimName,
              definition.profile && definition.profile.name,
              definition.profile && definition.profile.profileID,
            ].filter(Boolean).join(" ")
          : "",
        bounty: known
          ? Math.max(0, toFiniteNumber(aggressorEntity.bounty, 0))
          : 0,
      },
    },
    {
      listParticipatingFleets: () =>
        listCoLocatedManagedIndustrialFleets(
          scene,
          fleetRecord,
        ).map((candidate) => ({
          record: candidate,
          doctrine: normalizeManagedThreatDoctrine(
            candidate && candidate.threatDoctrine,
          ),
        })),
      listFleetMembers: (record) =>
        getFleetEntities(scene, record).map((entity) => ({
          entity,
          droneDoctrine: resolveManagedEntityDroneDoctrine(entity),
        })),
      flightPower: getManagedDefenseFlightPower,
      hasHostileUtility: () =>
        getNpcFittedModuleItems(aggressorEntity)
          .some((moduleItem) => {
            const typeRecord =
              resolveItemByTypeID(
                toInt(moduleItem && moduleItem.typeID, 0),
              ) || {};
            return (
              MANAGED_MINING_DEFENSE_HOSTILE_UTILITY_GROUP_IDS
                .has(
                  toInt(
                    moduleItem && moduleItem.groupID,
                    toInt(typeRecord.groupID, 0),
                  ),
                )
            );
          }),
      threatHitPoints: () => ({
        shieldCapacity: Math.max(
          0,
          toFiniteNumber(
            aggressorEntity.shieldCapacity,
            getTypeAttributeValue(
              aggressorEntity.typeID,
              "shieldCapacity",
            ),
          ),
        ),
        armorHP: Math.max(
          0,
          toFiniteNumber(
            aggressorEntity.armorHP,
            getTypeAttributeValue(
              aggressorEntity.typeID,
              "armorHP",
            ),
          ),
        ),
        structureHP: Math.max(
          0,
          toFiniteNumber(
            aggressorEntity.structureHP,
            getTypeAttributeValue(
              aggressorEntity.typeID,
              "hp",
              "structureHP",
            ),
          ),
        ),
      }),
    },
  );
}

// Every dynamic entity sharing a bubble with the crew, or with the thing the
// crew was sent to work on. The threat scan and the guard check read the same
// neighborhood, so they cannot disagree about what "here" means.
function collectManagedFleetLocalEntities(
  scene,
  fleetRecord,
  assignedTarget = null,
) {
  const bubbleIDs = new Set();
  if (assignedTarget) {
    const targetBubbleID = toInt(
      assignedTarget.bubbleID,
      0,
    );
    if (targetBubbleID > 0) {
      bubbleIDs.add(targetBubbleID);
    }
  }
  for (
    const entityID of getFleetEntityIDs(fleetRecord)
  ) {
    const crewEntity =
      scene.getEntityByID(entityID);
    const bubbleID = toInt(
      crewEntity && crewEntity.bubbleID,
      0,
    );
    if (bubbleID > 0) {
      bubbleIDs.add(bubbleID);
    }
  }
  const dynamicEntities = [];
  const seenEntityIDs = new Set();
  const appendEntities = (entities) => {
    for (const entity of entities || []) {
      const entityID = toInt(
        entity && entity.itemID,
        0,
      );
      if (
        entityID <= 0 ||
        seenEntityIDs.has(entityID)
      ) {
        continue;
      }
      seenEntityIDs.add(entityID);
      dynamicEntities.push(entity);
    }
  };
  if (
    bubbleIDs.size > 0 &&
    typeof scene.getDynamicEntitiesInBubble ===
      "function"
  ) {
    for (const bubbleID of bubbleIDs) {
      appendEntities(
        scene.getDynamicEntitiesInBubble(bubbleID),
      );
    }
  } else if (
    typeof scene.getDynamicEntities === "function"
  ) {
    appendEntities(scene.getDynamicEntities());
  } else if (scene.dynamicEntities instanceof Map) {
    appendEntities(scene.dynamicEntities.values());
  }
  return dynamicEntities;
}

function resolveManagedFleetSiteAnchor(scene, fleetRecord) {
  return (
    scene.getEntityByID(
      toInt(fleetRecord.activeAsteroidID, 0),
    ) ||
    scene.getEntityByID(
      toInt(fleetRecord.targetShipID, 0),
    ) ||
    null
  );
}

// Whether the employer is standing over this crew: their own hull on the
// crew's grid, or an escort wing they hired sitting with it. A guarded crew
// holds the site instead of bolting the moment a bounty appears in scan
// range -- the player came out here to cover them, and a crew that leaves
// on sight makes the mine order useless in any belt that has rats in it.
// Being shot is still a retreat; being looked at is not.
function resolveManagedCrewGuardian(scene, fleetRecord) {
  if (
    config.miningNpcManagedDefenseOwnerGuardEnabled !==
      true ||
    !scene ||
    !hasManagedOperator(fleetRecord)
  ) {
    return null;
  }
  const ownerCharacterID =
    getManagedFleetOwnerCharacterID(fleetRecord);
  if (ownerCharacterID <= 0) {
    return null;
  }
  const guardRangeMeters = Math.max(
    0,
    toFiniteNumber(
      config.miningNpcManagedDefenseScanRangeMeters,
      DEFAULT_MANAGED_MINING_DEFENSE_SCAN_RANGE_METERS,
    ),
  );
  const isAwayFromSite = [
    "aggressed",
    "panic",
    "returning_to_site",
  ].includes(String(fleetRecord.state || ""));
  const siteAnchor =
    resolveManagedFleetSiteAnchor(scene, fleetRecord);
  const referencePosition =
    (
      isAwayFromSite &&
      (
        (siteAnchor && siteAnchor.position) ||
        fleetRecord.retreatSitePosition
      )
    ) ||
    buildFleetReferencePosition(scene, fleetRecord);
  const isWithinGuardRange = (entity) => (
    !referencePosition ||
    !entity ||
    !entity.position ||
    distance(
      referencePosition,
      entity.position,
    ) <= guardRangeMeters
  );

  const fleetEntityIDSet =
    new Set(getFleetEntityIDs(fleetRecord));
  for (
    const entity of collectManagedFleetLocalEntities(
      scene,
      fleetRecord,
      siteAnchor,
    )
  ) {
    if (
      !entity ||
      entity.kind !== "ship" ||
      entity.nativeNpc === true ||
      fleetEntityIDSet.has(toInt(entity.itemID, 0)) ||
      !isWithinGuardRange(entity)
    ) {
      continue;
    }
    const flownByOwner = [
      entity.ownerID,
      entity.pilotCharacterID,
      entity.characterID,
    ].some(
      (value) =>
        normalizePositiveInteger(value, 0) ===
        ownerCharacterID,
    );
    if (flownByOwner) {
      return { entity, kind: "owner" };
    }
  }

  // An escort wing's hulls are NPCs flown by their own pilot characters, so
  // they carry the pilot's ownerID and not the employer's. Find them by
  // fleet instead.
  const systemID = normalizePositiveInteger(
    fleetRecord.systemID || scene.systemID,
    0,
  );
  for (
    const candidate of miningFleetStateByID.values()
  ) {
    if (
      candidate === fleetRecord ||
      String(candidate.fleetKind || "") !== "escort" ||
      getManagedFleetOwnerCharacterID(candidate) !==
        ownerCharacterID ||
      normalizePositiveInteger(candidate.systemID, 0) !==
        systemID
    ) {
      continue;
    }
    for (
      const entity of getFleetEntities(scene, candidate)
    ) {
      if (isWithinGuardRange(entity)) {
        return { entity, kind: "escort" };
      }
    }
  }
  return null;
}

function scanManagedIndustrialFleetThreat(
  scene,
  fleetRecord,
  now = Date.now(),
) {
  const scanAtMs = Math.max(0, toInt(now, 0));
  const fleetEntityIDSet =
    new Set(getFleetEntityIDs(fleetRecord));
  const assignedTarget =
    scene.getEntityByID(
      toInt(fleetRecord.activeAsteroidID, 0),
    ) ||
    scene.getEntityByID(
      toInt(fleetRecord.targetShipID, 0),
    ) ||
    null;
  const interactionSource =
    getFleetEntities(scene, fleetRecord)[0] ||
    assignedTarget ||
    null;
  const isAwayFromSite = [
    "aggressed",
    "panic",
    "returning_to_site",
  ].includes(String(fleetRecord.state || ""));
  const assignedSitePosition =
    assignedTarget && assignedTarget.position ||
    fleetRecord.retreatSitePosition ||
    null;
  const referencePosition =
    isAwayFromSite && assignedSitePosition
      ? assignedSitePosition
      : buildFleetReferencePosition(
          scene,
          fleetRecord,
        );
  const scanRangeMeters = Math.max(
    0,
    toFiniteNumber(
      config.miningNpcManagedDefenseScanRangeMeters,
      DEFAULT_MANAGED_MINING_DEFENSE_SCAN_RANGE_METERS,
    ),
  );
  const isCandidate = (entity) => {
    if (
      !entity ||
      entity.kind !== "ship" ||
      entity.nativeNpc !== true ||
      fleetEntityIDSet.has(toInt(entity.itemID, 0)) ||
      (
        interactionSource &&
        !canEntitiesInteractLocally(
          interactionSource,
          entity,
        )
      )
    ) {
      return false;
    }
    if (toFiniteNumber(entity.bounty, 0) <= 0) {
      return false;
    }
    return (
      !referencePosition ||
      !entity.position ||
      distance(
        referencePosition,
        entity.position,
      ) <= scanRangeMeters
    );
  };

  const scanIntervalMs = Math.max(
    250,
    toInt(
      config.miningNpcManagedDefenseScanIntervalMs,
      DEFAULT_MANAGED_MINING_DEFENSE_SCAN_INTERVAL_MS,
    ),
  );
  const lastScanAtMs = toInt(
    fleetRecord.lastManagedThreatScanAtMs,
    -1,
  );
  if (
    lastScanAtMs >= 0 &&
    scanAtMs >= lastScanAtMs &&
    scanAtMs - lastScanAtMs < scanIntervalMs
  ) {
    const cached =
      fleetRecord.lastManagedThreatScanResult || null;
    if (!cached) {
      return null;
    }
    const cachedEntity = scene.getEntityByID(
      toInt(cached.entityID, 0),
    );
    return isCandidate(cachedEntity)
      ? {
          ...cached,
          entity: cachedEntity,
          cached: true,
        }
      : null;
  }

  fleetRecord.lastManagedThreatScanAtMs =
    scanAtMs;
  fleetRecord.managedThreatScanCount =
    Math.max(
      0,
      toInt(fleetRecord.managedThreatScanCount, 0),
    ) + 1;

  const dynamicEntities =
    collectManagedFleetLocalEntities(
      scene,
      fleetRecord,
      assignedTarget,
    );

  let selected = null;
  let candidateCount = 0;
  for (const entity of dynamicEntities) {
    if (!isCandidate(entity)) {
      continue;
    }
    candidateCount += 1;
    const itemType =
      resolveItemByTypeID(
        toInt(entity.typeID, 0),
      ) || {};
    const threatName = String(
      entity.itemName ||
      entity.slimName ||
      itemType.name ||
      "",
    );
    const sizeClass =
      resolveManagedThreatSizeClass(entity);
    const sizeRank = {
      unknown: 7,
      capital: 6,
      battleship: 5,
      battlecruiser: 4,
      cruiser: 3,
      destroyer: 2,
      frigate: 1,
    }[sizeClass] || 7;
    const candidate = {
      entity,
      distanceMeters:
        referencePosition && entity.position
          ? distance(
              referencePosition,
              entity.position,
            )
          : 0,
      riskRank:
        (entity.capitalNpc === true ? 100 : 0) +
        (
          MANAGED_MINING_DEFENSE_REJECTED_NAME_PATTERN
            .test(threatName)
            ? 50
            : 0
        ) +
        sizeRank,
      bounty: Math.max(
        0,
        toFiniteNumber(entity.bounty, 0),
      ),
    };
    if (
      !selected ||
      candidate.riskRank > selected.riskRank ||
      (
        candidate.riskRank === selected.riskRank &&
        (
          candidate.bounty > selected.bounty ||
          (
            candidate.bounty === selected.bounty &&
            (
              candidate.distanceMeters <
                selected.distanceMeters ||
              (
                candidate.distanceMeters ===
                  selected.distanceMeters &&
                toInt(candidate.entity.itemID, 0) <
                  toInt(selected.entity.itemID, 0)
              )
            )
          )
        )
      )
    ) {
      selected = candidate;
    }
  }

  fleetRecord.lastManagedThreatScanCandidateCount =
    candidateCount;
  fleetRecord.lastManagedThreatScanEvaluatedEntityCount =
    dynamicEntities.length;
  fleetRecord.lastManagedThreatScanResult = selected
    ? {
        entityID: toInt(selected.entity.itemID, 0),
        distanceMeters: selected.distanceMeters,
        riskRank: selected.riskRank,
        bounty: selected.bounty,
      }
    : null;
  return selected
    ? {
        ...fleetRecord.lastManagedThreatScanResult,
        entity: selected.entity,
        cached: false,
      }
    : null;
}

function getMiningCommandBurstModules(entity) {
  return getNpcFittedModuleItems(entity)
    .filter((moduleItem) => isModuleOnline(moduleItem))
    .map((moduleItem) => ({
      moduleItem,
      effectRecord: getTypeEffectRecords(toInt(moduleItem && moduleItem.typeID, 0))
        .find((effectRecord) => (
          String(effectRecord && effectRecord.name || "") ===
          "moduleBonusWarfareLinkMining"
        )) || null,
      chargeItem: getNpcLoadedChargeForModule(
        entity,
        moduleItem,
      ),
    }))
    .filter((entry) => entry.effectRecord);
}

function maintainMiningSupportBursts(
  scene,
  fleetRecord,
  hooks = null,
) {
  if (
    !scene ||
    !fleetRecord ||
    fleetRecord.state !== "mining"
  ) {
    return {
      configuredCount: 0,
      activeCount: 0,
      activatedCount: 0,
    };
  }
  const commandBurstEntries =
    getFleetEntities(scene, fleetRecord)
      .flatMap((entity) =>
        getMiningCommandBurstModules(entity)
          .map((entry) => ({
            ...entry,
            entity,
          })));
  if (commandBurstEntries.length <= 0) {
    return {
      configuredCount: 0,
      activeCount: 0,
      activatedCount: 0,
    };
  }

  for (
    const minerEntityID of
    fleetRecord.minerEntityIDs || []
  ) {
    const minerEntity =
      scene.getEntityByID(minerEntityID);
    if (
      minerEntity &&
      minerEntity.npcMiningSupportBonus
    ) {
      delete minerEntity.npcMiningSupportBonus;
    }
  }

  let activeCount = 0;
  let activatedCount = 0;
  const errors = [];
  for (const entry of commandBurstEntries) {
    const moduleItemID = toInt(
      entry.moduleItem && entry.moduleItem.itemID,
      0,
    );
    const activeEffect =
      entry.entity.activeModuleEffects instanceof Map
        ? entry.entity.activeModuleEffects.get(
            moduleItemID,
          )
        : null;
    if (activeEffect) {
      activeCount += 1;
      continue;
    }
    if (
      !entry.chargeItem ||
      toInt(entry.chargeItem.typeID, 0) <= 0
    ) {
      errors.push({
        entityID: toInt(entry.entity.itemID, 0),
        moduleItemID,
        errorMsg:
          "MINING_COMMAND_BURST_CHARGE_REQUIRED",
      });
      continue;
    }
    const activationResult =
      getNpcCombatPort(scene, hooks).activateGenericModule(entry.entity,
        entry.moduleItem,
        entry.effectRecord.name,
        {},
      );
    if (
      activationResult &&
      activationResult.success === true
    ) {
      activeCount += 1;
      activatedCount += 1;
    } else {
      errors.push({
        entityID: toInt(entry.entity.itemID, 0),
        moduleItemID,
        errorMsg:
          activationResult &&
            activationResult.errorMsg ||
          "MINING_COMMAND_BURST_ACTIVATION_FAILED",
      });
    }
  }
  fleetRecord.commandBurstConfiguredCount =
    commandBurstEntries.length;
  fleetRecord.commandBurstActiveCount =
    activeCount;
  fleetRecord.commandBurstLastErrors = errors;
  // This pass runs on the mining tick, so a burst that cannot start fails again
  // every tick. Log the reason once per distinct failure and stay quiet while
  // it persists, otherwise a stuck boost buries the log. The counters above
  // used to be the only record, and nothing read them: a Porpoise whose burst
  // was refused at activation looked exactly like one that was boosting.
  const errorSignature = errors
    .map((entry) => `${entry.entityID}:${entry.moduleItemID}:${entry.errorMsg}`)
    .sort()
    .join("|");
  if (errorSignature !== String(fleetRecord.commandBurstLastErrorSignature || "")) {
    fleetRecord.commandBurstLastErrorSignature = errorSignature;
    if (errorSignature) {
      log.warn(
        `[MiningFleet] Command burst inactive for fleet=${fleetRecord.fleetID}: ` +
        errors
          .map((entry) => `entity=${entry.entityID} module=${entry.moduleItemID} ${entry.errorMsg}`)
          .join("; "),
      );
    }
  }
  return {
    configuredCount: commandBurstEntries.length,
    activeCount,
    activatedCount,
    errors,
  };
}

function deactivateMiningSupportBursts(
  scene,
  fleetRecord,
  hooks = null,
  reason = "state",
) {
  if (!scene || !fleetRecord) {
    return 0;
  }
  let deactivatedCount = 0;
  for (const entity of getFleetEntities(scene, fleetRecord)) {
    for (const entry of getMiningCommandBurstModules(entity)) {
      const moduleItemID = toInt(entry.moduleItem && entry.moduleItem.itemID, 0);
      const activeEffect = entity.activeModuleEffects instanceof Map
        ? entity.activeModuleEffects.get(moduleItemID)
        : null;
      if (!activeEffect) {
        continue;
      }
      const result = getNpcCombatPort(scene, hooks).deactivateGenericModule(entity, moduleItemID, {
        reason,
        deferUntilCycle: false,
      });
      if (!result || result.success !== false) {
        deactivatedCount += 1;
      }
    }
  }
  return deactivatedCount;
}

function recallManagedFleetDefensiveDrones(
  scene,
  fleetRecord,
  reason = "recall",
) {
  if (!fleetRecord || !hasManagedOperator(fleetRecord)) {
    return 0;
  }
  let droneRuntime;
  try {
    droneRuntime = getManagedDroneRuntime();
  } catch (_error) {
    return 0;
  }
  const activeScene = resolveFleetScene(scene, fleetRecord);
  const flightIDsByControllerID =
    getManagedFleetDefensiveDroneState(fleetRecord);
  let recalledCount = 0;
  for (const entityID of getFleetEntityIDs(fleetRecord)) {
    const controllerEntity =
      activeScene && activeScene.getEntityByID(entityID);
    const flightID = String(
      flightIDsByControllerID[String(entityID)] || "",
    ).trim();
    if (flightID && controllerEntity) {
      const result = droneRuntime.recallManagedTransientNpcDroneFlight(
        activeScene,
        controllerEntity,
        { flightID, reason },
      );
      if (result && result.success === true) {
        recalledCount += 1;
      }
    }
    if (activeScene) {
      droneRuntime.cleanupManagedTransientNpcDroneFlightsForController(
        activeScene,
        controllerEntity || entityID,
        { reason },
      );
    }
  }
  fleetRecord.defensiveDroneFlightIDsByControllerID = {};
  fleetRecord.defenseDroneLossDetected = false;
  fleetRecord.defenseDecision = null;
  return recalledCount;
}

function beginManagedFleetDroneDefense(
  scene,
  fleetRecord,
  aggressorEntity,
  assessment,
  options = {},
) {
  let droneRuntime;
  try {
    droneRuntime = getManagedDroneRuntime();
  } catch (_error) {
    return {
      success: false,
      errorMsg: "MANAGED_DRONE_RUNTIME_UNAVAILABLE",
    };
  }
  const participatingFleets = (
    Array.isArray(
      assessment && assessment.participatingFleets,
    ) &&
    assessment.participatingFleets.length > 0
      ? assessment.participatingFleets
      : [fleetRecord]
  );
  const recallParticipatingFleets = (reason) => {
    for (const participatingFleet of participatingFleets) {
      recallManagedFleetDefensiveDrones(
        scene,
        participatingFleet,
        reason,
      );
    }
  };
  const touchedEntityIDs = [];
  for (const plan of assessment.defensePlans || []) {
    const defensiveFleet =
      plan && plan.fleetRecord || fleetRecord;
    const activeFlights =
      getManagedFleetDefensiveDroneState(
        defensiveFleet,
      );
    const controllerEntity = plan.controllerEntity;
    if (isLivingMiningFleet(defensiveFleet)) syncMiningTargetLock(scene, controllerEntity, aggressorEntity, options.nowMs);
    const entityID = toInt(
      controllerEntity && controllerEntity.itemID,
      0,
    );
    let flightID = String(
      activeFlights[String(entityID)] || "",
    ).trim();
    if (!flightID) {
      const launchResult =
        droneRuntime
          .launchManagedTransientNpcDroneFlight(
            scene,
            controllerEntity,
            plan.selectedFlight,
            {
              targetEntity: aggressorEntity,
              bayEntries: plan.bayEntries,
              ownerKind:
                "managed_industrial_mining_fleet",
              ownerID: defensiveFleet.fleetID,
              provenance: {
                source:
                  "managed_industrial_defense",
                fleetID: defensiveFleet.fleetID,
                operatorKind:
                  defensiveFleet.operatorKind,
                operatorID:
                  defensiveFleet.operatorID,
              },
              nowMs: options.nowMs,
              onStockChanged(event = {}) {
                notifyManagedDroneStockChanged(
                  defensiveFleet,
                  controllerEntity,
                  event.stock,
                  {
                    ...event,
                    eventKind: "stock_transition",
                  },
                );
              },
              onDroneLost() {
                defensiveFleet.defenseDroneLossDetected =
                  true;
              },
              onFlightClosed() {
                if (
                  activeFlights[String(entityID)] ===
                  flightID
                ) {
                  delete activeFlights[
                    String(entityID)
                  ];
                }
              },
            },
          );
      if (
        !launchResult ||
        launchResult.success !== true ||
        !launchResult.flightID
      ) {
        recallParticipatingFleets("launch_failure");
        return {
          success: false,
          errorMsg:
            launchResult &&
              launchResult.errorMsg ||
            "MANAGED_DRONE_LAUNCH_FAILED",
        };
      }
      flightID = String(launchResult.flightID);
      activeFlights[String(entityID)] = flightID;
      touchedEntityIDs.push(entityID);
      const launchStockPersisted =
        notifyManagedDroneStockChanged(
          defensiveFleet,
          controllerEntity,
          launchResult.stock,
          {
            eventKind: "flight_launched",
            flightID,
            atMs: options.nowMs,
            launchedCount: toInt(
              launchResult.launchedCount,
              0,
            ),
          },
        );
      if (
        launchStockPersisted &&
        launchStockPersisted.success === false
      ) {
        recallParticipatingFleets(
          "stock_persistence_failure",
        );
        return {
          success: false,
          errorMsg:
            launchStockPersisted.errorMsg ||
            "MANAGED_DRONE_STOCK_PERSISTENCE_FAILED",
        };
      }
    }
    const engageResult =
      droneRuntime
        .engageManagedTransientNpcDroneFlight(
          scene,
          controllerEntity,
          aggressorEntity,
          { flightID },
        );
    if (
      !engageResult ||
      engageResult.success !== true
    ) {
      recallParticipatingFleets("engage_failure");
      return {
        success: false,
        errorMsg:
          engageResult && engageResult.errorMsg ||
          "MANAGED_DRONE_ENGAGE_FAILED",
      };
    }
  }
  const flightCount = participatingFleets.reduce(
    (total, participatingFleet) =>
      total +
      Object.keys(
        getManagedFleetDefensiveDroneState(
          participatingFleet,
        ),
      ).length,
    0,
  );
  if (flightCount <= 0) {
    return {
      success: false,
      errorMsg: "NO_MANAGED_DRONES_LAUNCHED",
    };
  }
  return {
    success: true,
    data: {
      flightCount,
      touchedEntityIDs,
      participatingFleetIDs:
        participatingFleets.map(
          (participatingFleet) =>
            toInt(participatingFleet.fleetID, 0),
        ),
    },
  };
}

function isManagedDefenseTargetGone(targetEntity) {
  if (
    !targetEntity ||
    targetEntity.mode === "WARP"
  ) {
    return true;
  }
  const health =
    getEntityCombatHealthSnapshot(targetEntity);
  return (
    health.structureDamageRatio >= 1 ||
    Boolean(
      targetEntity.conditionState &&
      targetEntity.conditionState.incapacitated,
    )
  );
}

function shouldManagedDefenseRetreat(
  scene,
  fleetRecord,
) {
  if (fleetRecord.defenseDroneLossDetected === true) {
    return "DEFENSIVE_DRONE_LOST";
  }
  const minimumShieldRatio = Math.max(
    0,
    Math.min(
      1,
      toFiniteNumber(
        config
          .miningNpcManagedDefenseRetreatShieldRatio,
        DEFAULT_MANAGED_MINING_DEFENSE_RETREAT_SHIELD_RATIO,
      ),
    ),
  );
  for (
    const entityID of getFleetEntityIDs(fleetRecord)
  ) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) {
      return "CREW_SHIP_MISSING";
    }
    const health =
      getEntityCombatHealthSnapshot(entity);
    if (
      health.structureDamageRatio > 0 ||
      health.armorDamageRatio > 0 ||
      health.shieldRatio < minimumShieldRatio
    ) {
      return "ZERO_LOSS_MARGIN_BROKEN";
    }
  }
  return null;
}

function maintainManagedFleetDroneDefense(
  scene,
  fleetRecord,
  now,
) {
  const targetEntity = scene.getEntityByID(
    toInt(fleetRecord.responseTargetID, 0),
  );
  if (isManagedDefenseTargetGone(targetEntity)) {
    recallManagedFleetDefensiveDrones(
      scene,
      fleetRecord,
      "threat_clear",
    );
    fleetRecord.responseTargetID = 0;
    fleetRecord.state = "mining";
    fleetRecord.resumeAtMs = 0;
    return {
      active: false,
      cleared: true,
    };
  }
  const retreatReason =
    shouldManagedDefenseRetreat(scene, fleetRecord);
  if (retreatReason) {
    retreatFleetToOrigin(fleetRecord, {
      state: "panic",
      scene,
      reason: retreatReason,
    });
    return {
      active: false,
      retreated: true,
      reason: retreatReason,
    };
  }
  let droneRuntime;
  try {
    droneRuntime = getManagedDroneRuntime();
  } catch (_error) {
    droneRuntime = null;
  }
  if (!droneRuntime) {
    retreatFleetToOrigin(fleetRecord, {
      state: "panic",
      scene,
      reason: "managed_drone_api_lost",
    });
    return {
      active: false,
      retreated: true,
      reason: "MANAGED_DRONE_API_LOST",
    };
  }
  const activeFlights =
    getManagedFleetDefensiveDroneState(fleetRecord);
  let engagedFlightCount = 0;
  for (
    const [entityID, flightID] of
    Object.entries(activeFlights)
  ) {
    const controllerEntity = scene.getEntityByID(
      toInt(entityID, 0),
    );
    if (!controllerEntity) {
      continue;
    }
    const result =
      droneRuntime
        .engageManagedTransientNpcDroneFlight(
          scene,
          controllerEntity,
          targetEntity,
          { flightID },
        );
    if (result && result.success === true) {
      engagedFlightCount += 1;
    }
  }
  if (engagedFlightCount <= 0) {
    retreatFleetToOrigin(fleetRecord, {
      state: "panic",
      scene,
      reason: "defense_flight_missing",
    });
    return {
      active: false,
      retreated: true,
      reason: "DEFENSE_FLIGHT_MISSING",
    };
  }
  fleetRecord.nextThinkAtMs = Math.max(
    toInt(fleetRecord.nextThinkAtMs, 0),
    toInt(now, 0),
  );
  return {
    active: true,
    engagedFlightCount,
  };
}

function buildFleetReferencePosition(scene, fleetRecord) {
  const sampledPositions = [];
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.minerEntityIDs)
    ? fleetRecord.minerEntityIDs
    : []) {
    const entity = scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(entityID)
      : null;
    if (
      !entity ||
      !entity.position ||
      entity.mode === "WARP"
    ) {
      continue;
    }
    sampledPositions.push(entity.position);
  }

  if (sampledPositions.length > 0) {
    const totals = sampledPositions.reduce((sum, position) => ({
      x: sum.x + toFiniteNumber(position && position.x, 0),
      y: sum.y + toFiniteNumber(position && position.y, 0),
      z: sum.z + toFiniteNumber(position && position.z, 0),
    }), { x: 0, y: 0, z: 0 });
    return {
      x: totals.x / sampledPositions.length,
      y: totals.y / sampledPositions.length,
      z: totals.z / sampledPositions.length,
    };
  }

  const preferredTarget =
    scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(normalizePositiveInteger(fleetRecord && fleetRecord.targetShipID, 0))
      : null;
  return (
    (preferredTarget && preferredTarget.position) ||
    (
      fleetRecord &&
      fleetRecord.originAnchor &&
      fleetRecord.originAnchor.position
    ) ||
    { x: 0, y: 0, z: 0 }
  );
}

function resolveActiveMineableTarget(scene, entityID, interactionSource = null) {
  const normalizedEntityID = normalizePositiveInteger(entityID, 0);
  if (!scene || normalizedEntityID <= 0) {
    return null;
  }
  const entity = typeof scene.getEntityByID === "function"
    ? scene.getEntityByID(normalizedEntityID)
    : null;
  const mineableState = getMineableState(scene, normalizedEntityID);
  if (
    !entity ||
    !mineableState ||
    toInt(mineableState.remainingQuantity, 0) <= 0 ||
    (interactionSource && !canEntitiesInteractLocally(interactionSource, entity))
  ) {
    return null;
  }
  return entity;
}

function resolveFleetInteractionSource(scene, fleetRecord, referenceEntity = null) {
  if (!scene) {
    return null;
  }
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.minerEntityIDs)
    ? fleetRecord.minerEntityIDs
    : []) {
    const minerEntity = scene.getEntityByID(toInt(entityID, 0));
    if (minerEntity) {
      return minerEntity;
    }
  }
  if (referenceEntity) {
    return referenceEntity;
  }
  return scene.getEntityByID(toInt(fleetRecord && fleetRecord.targetShipID, 0));
}

function buildFleetMineableClaimCounts(scene, currentFleetRecord) {
  const claimCounts = new Map();
  const fleets = getMiningFleetsForScene(scene);
  for (const fleetRecord of fleets) {
    if (
      !fleetRecord ||
      (currentFleetRecord && toInt(fleetRecord.fleetID, 0) === toInt(currentFleetRecord.fleetID, 0))
    ) {
      continue;
    }
    const claimedTarget = resolveActiveMineableTarget(
      scene,
      fleetRecord.activeAsteroidID,
      resolveFleetInteractionSource(scene, fleetRecord),
    );
    if (!claimedTarget) {
      continue;
    }
    const claimedTargetID = toInt(claimedTarget.itemID, 0);
    claimCounts.set(
      claimedTargetID,
      toInt(claimCounts.get(claimedTargetID), 0) + 1,
    );
  }
  return claimCounts;
}

function resolveFleetMineableStaticEntities(scene, fleetRecord = null, referenceEntity = null, options = {}) {
  if (!scene) {
    return [];
  }

  // The bubble-scoped static Balls (asteroids, site rocks) of a Grid bubble:
  // the candidate set is the whole bubble, bounded later by the
  // range checks.
  const getByBubbleID =
    typeof scene.getStaticEntitiesInBubble === "function"
      ? (bubbleID) => scene.getStaticEntitiesInBubble(bubbleID).filter(
        (entity) => entity && entity.staticVisibilityScope === "bubble",
      )
      : null;
  const getByPosition =
    getByBubbleID && typeof scene.getGridBubbleIDForPosition === "function"
      ? (position) => {
        const bubbleID = scene.getGridBubbleIDForPosition(position);
        return bubbleID === null ? [] : getByBubbleID(bubbleID);
      }
      : null;
  const bubbleCandidateIDs = [];
  const pushBubbleID = (bubbleID) => {
    const normalizedBubbleID = toInt(bubbleID, 0);
    if (normalizedBubbleID > 0 && !bubbleCandidateIDs.includes(normalizedBubbleID)) {
      bubbleCandidateIDs.push(normalizedBubbleID);
    }
  };

  const interactionSource = resolveFleetInteractionSource(
    scene,
    fleetRecord,
    referenceEntity,
  );
  const activeTarget = resolveActiveMineableTarget(
    scene,
    fleetRecord && fleetRecord.activeAsteroidID,
    interactionSource,
  );
  pushBubbleID(activeTarget && activeTarget.bubbleID);
  const targetShipEntity =
    scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(toInt(fleetRecord && fleetRecord.targetShipID, 0))
      : null;
  pushBubbleID(targetShipEntity && targetShipEntity.bubbleID);
  pushBubbleID(referenceEntity && referenceEntity.bubbleID);
  for (const minerEntityID of Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []) {
    const minerEntity =
      scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(minerEntityID)
        : null;
    pushBubbleID(minerEntity && minerEntity.bubbleID);
  }

  if (getByPosition) {
    const positionCandidates = [
      activeTarget && activeTarget.position,
      interactionSource && interactionSource.position,
      referenceEntity && referenceEntity.position,
      targetShipEntity && targetShipEntity.position,
      fleetRecord && fleetRecord.originAnchor && fleetRecord.originAnchor.position,
    ];
    for (const position of positionCandidates) {
      if (!position) {
        continue;
      }
      const entities = getByPosition(position);
      if (Array.isArray(entities) && entities.length > 0) {
        return entities;
      }
    }
  }

  // A ship that has just warped can briefly retain its previous bubbleID even
  // though its position and visible static entities already reflect the new
  // grid. Position-based lookup is therefore authoritative; cached bubble IDs
  // remain a fallback for lightweight scenes that cannot resolve by position.
  if (getByBubbleID) {
    for (const bubbleID of bubbleCandidateIDs) {
      const entities = getByBubbleID(bubbleID);
      if (Array.isArray(entities) && entities.length > 0) {
        return entities;
      }
    }
  }

  // Discovery for a new fleet stays on the invoker's grid. Running fleets may
  // still fall back to the whole system.
  if (options.localGridOnly === true) {
    return [];
  }
  return [...(scene.staticEntities || [])];
}

function resolveAvailableMineableTargetEntries(scene, fleetRecord = null, referenceEntity = null, options = {}) {
  ensureSceneMiningState(scene);
  const resourceKind = normalizeMiningResourceKind(
    fleetRecord && fleetRecord.resourceKind,
    null,
  );
  const interactionSource = resolveFleetInteractionSource(
    scene,
    fleetRecord,
    referenceEntity,
  );
  return resolveFleetMineableStaticEntities(scene, fleetRecord, referenceEntity, options)
    .filter((entity) => (
      isMineableStaticEntity(entity) &&
      (!interactionSource || canEntitiesInteractLocally(interactionSource, entity))
    ))
    .map((entity) => ({
      entity,
      state: getMineableState(scene, entity.itemID),
    }))
    .filter((entry) => (
      entry.state &&
      toInt(entry.state.remainingQuantity, 0) > 0 &&
      (!resourceKind || entry.state.yieldKind === resourceKind)
    ));
}

function resolveNearestMineableTargetForKind(scene, referenceEntity, resourceKind) {
  const normalizedResourceKind = normalizeMiningResourceKind(resourceKind, null);
  if (!scene || !referenceEntity || !normalizedResourceKind) {
    return null;
  }
  const probeFleetRecord = {
    targetShipID: normalizePositiveInteger(referenceEntity.itemID, 0),
    minerEntityIDs: [],
    originAnchor: referenceEntity.position
      ? { position: referenceEntity.position }
      : null,
    resourceKind: normalizedResourceKind,
  };
  return resolveAvailableMineableTargetEntries(
    scene,
    probeFleetRecord,
    referenceEntity,
    { localGridOnly: true },
  )
    .sort(
      (left, right) =>
        distance(left && left.entity && left.entity.position, referenceEntity.position) -
          distance(right && right.entity && right.entity.position, referenceEntity.position) ||
        toInt(left && left.entity && left.entity.itemID, 0) -
          toInt(right && right.entity && right.entity.itemID, 0),
    )[0] || null;
}

// A fleet mines what its hulls can mine, whatever query spawned them: an ore
// command that names the ice pool still gets an ice fleet. Hulls with mixed
// mining modules leave the kind unset, so each miner picks targets it can mine.
function resolveSpawnedMiningResourceKind(scene, minerEntityIDs = [], fallbackKind = null) {
  const kinds = new Set();
  for (const entityID of Array.isArray(minerEntityIDs) ? minerEntityIDs : []) {
    const minerEntity = scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(toInt(entityID, 0))
      : null;
    if (!minerEntity) {
      continue;
    }
    for (const moduleItem of getNpcFittedModuleItems(minerEntity)) {
      const effectRecord = getTypeEffectRecords(toInt(moduleItem && moduleItem.typeID, 0))
        .find((record) => isMiningEffectRecord(record, moduleItem));
      if (effectRecord) {
        kinds.add(resolveMiningFamily(moduleItem, effectRecord));
      }
    }
  }
  if (kinds.size === 1) {
    return [...kinds][0];
  }
  return kinds.size > 1 ? null : normalizeMiningResourceKind(fallbackKind, null);
}

function getFleetMinerAssignmentMap(fleetRecord) {
  if (!fleetRecord || typeof fleetRecord !== "object") {
    return {};
  }
  if (
    !fleetRecord.assignedAsteroidIDsByMinerID ||
    typeof fleetRecord.assignedAsteroidIDsByMinerID !== "object"
  ) {
    fleetRecord.assignedAsteroidIDsByMinerID = {};
  }
  return fleetRecord.assignedAsteroidIDsByMinerID;
}

function pruneFleetMinerAssignments(scene, fleetRecord) {
  const assignmentMap = getFleetMinerAssignmentMap(fleetRecord);
  const validMinerIDs = new Set(
    (Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : [])
      .map((entityID) => toInt(entityID, 0))
      .filter((entityID) => entityID > 0),
  );
  for (const [minerEntityID, assignedAsteroidID] of Object.entries(assignmentMap)) {
    const normalizedMinerEntityID = toInt(minerEntityID, 0);
    if (!validMinerIDs.has(normalizedMinerEntityID)) {
      delete assignmentMap[minerEntityID];
      continue;
    }
    const minerEntity = scene.getEntityByID(normalizedMinerEntityID);
    if (!resolveActiveMineableTarget(scene, assignedAsteroidID, minerEntity)) {
      delete assignmentMap[minerEntityID];
    }
  }
  return assignmentMap;
}

function buildAssignedMineableClaimCounts(scene, currentFleetRecord, excludedMinerEntityID = 0) {
  const claimCounts = new Map();
  const normalizedExcludedMinerEntityID = normalizePositiveInteger(excludedMinerEntityID, 0);
  for (const fleetRecord of getMiningFleetsForScene(scene)) {
    if (
      !fleetRecord ||
      toInt(fleetRecord.fleetID, 0) === toInt(currentFleetRecord && currentFleetRecord.fleetID, 0)
    ) {
      continue;
    }
    const assignmentMap = pruneFleetMinerAssignments(scene, fleetRecord);
    for (const [minerEntityID, assignedAsteroidID] of Object.entries(assignmentMap)) {
      if (toInt(minerEntityID, 0) === normalizedExcludedMinerEntityID) {
        continue;
      }
      const minerEntity = scene.getEntityByID(toInt(minerEntityID, 0));
      const targetEntity = resolveActiveMineableTarget(
        scene,
        assignedAsteroidID,
        minerEntity,
      );
      if (!targetEntity) {
        continue;
      }
      const targetID = toInt(targetEntity.itemID, 0);
      claimCounts.set(targetID, toInt(claimCounts.get(targetID), 0) + 1);
    }
  }
  return claimCounts;
}

function getMineableClaimPenaltyMeters() {
  return Math.max(
    0,
    toFiniteNumber(
      MINING_TARGET_CLAIM_PENALTY_METERS,
      MINING_TARGET_CLAIM_PENALTY_METERS,
    ),
  );
}

function scoreMineableTargetEntry(entry, referencePosition, claimCounts) {
  const targetID = toInt(entry && entry.entity && entry.entity.itemID, 0);
  const claimCount = claimCounts instanceof Map ? toInt(claimCounts.get(targetID), 0) : 0;
  const distanceMeters = distance(entry && entry.entity && entry.entity.position, referencePosition);
  return (
    distanceMeters +
    (claimCount * getMineableClaimPenaltyMeters())
  );
}

function buildMineableTargetSelectionSnapshots(
  scene,
  minerEntity,
  candidates,
  referencePosition,
  claimCounts,
) {
  const preferredDistanceMeters = Math.max(
    0,
    getEntityTargetLockRangeMeters(scene, minerEntity),
  );
  return candidates.map((entry) => {
    const targetID = toInt(entry && entry.entity && entry.entity.itemID, 0);
    const claimCount = claimCounts instanceof Map ? toInt(claimCounts.get(targetID), 0) : 0;
    const distanceMeters = distance(entry && entry.entity && entry.entity.position, referencePosition);
    return {
      entry,
      targetID,
      claimCount,
      distanceMeters,
      localPreferred:
        preferredDistanceMeters <= 0 ||
        distanceMeters <= preferredDistanceMeters,
      score: scoreMineableTargetEntry(entry, referencePosition, claimCounts),
    };
  });
}

function compareMineableTargetSelectionSnapshots(left, right) {
  const scoreDelta = toFiniteNumber(left && left.score, 0) - toFiniteNumber(right && right.score, 0);
  if (Math.abs(scoreDelta) > 0.000001) {
    return scoreDelta;
  }

  const quantityDelta =
    toInt(right && right.entry && right.entry.state && right.entry.state.remainingQuantity, 0) -
    toInt(left && left.entry && left.entry.state && left.entry.state.remainingQuantity, 0);
  if (quantityDelta !== 0) {
    return quantityDelta;
  }

  return toInt(left && left.targetID, 0) - toInt(right && right.targetID, 0);
}

function isMiningSnapshotCompatibleWithEntry(snapshot, entry, hooks = {}) {
  if (!snapshot || !entry || !entry.state) {
    return false;
  }
  if (typeof hooks.isMiningSnapshotCompatibleWithState === "function") {
    return hooks.isMiningSnapshotCompatibleWithState(snapshot, entry.state) === true;
  }
  if (snapshot.family === "gas") {
    return entry.state.yieldKind === "gas";
  }
  if (snapshot.family === "ice") {
    return entry.state.yieldKind === "ice";
  }
  return entry.state.yieldKind === "ore";
}

function chooseMineableTargetForMiner(
  scene,
  fleetRecord,
  minerEntity,
  availableTargetEntries,
  claimCounts,
  miningSnapshot = null,
  hooks = {},
) {
  if (!scene || !fleetRecord || !minerEntity) {
    return null;
  }

  const assignmentMap = getFleetMinerAssignmentMap(fleetRecord);
  const candidates = Array.isArray(availableTargetEntries)
    ? (
      miningSnapshot
        ? availableTargetEntries.filter((entry) => isMiningSnapshotCompatibleWithEntry(miningSnapshot, entry, hooks))
        : availableTargetEntries
    ).filter((entry) => (
      entry &&
      entry.entity &&
      (!fleetRecord.yieldTypeIDs?.length || fleetRecord.yieldTypeIDs.includes(Number(entry.state?.yieldTypeID))) &&
      (!fleetRecord.resourceEntityIDs?.length || fleetRecord.resourceEntityIDs.includes(Number(entry.entity.itemID))) &&
      canEntitiesInteractLocally(minerEntity, entry.entity)
    ))
    : [];
  if (candidates.length <= 0) {
    delete assignmentMap[toInt(minerEntity.itemID, 0)];
    return null;
  }
  // #334: a wing's hull only works rocks one more unit of which fits its hold. One that fits
  // none is done mining -- the fleet tick sends the wing home once every hull is full or done.
  let workable = candidates;
  if (isLivingMiningFleet(fleetRecord)) {
    const holdBlocked = fleetRecord.holdBlockedMinerIDs ||= {};
    const hold = getNpcMiningCargoFullState(minerEntity, 0);
    if (hold.capacityM3 > 0) {
      workable = require("../../_secondary/miningHoldFit").fittingEntries(hold.freeVolumeM3, candidates);
    }
    if (workable.length <= 0) {
      holdBlocked[toInt(minerEntity.itemID, 0)] = true;
      delete assignmentMap[toInt(minerEntity.itemID, 0)];
      return null;
    }
    delete holdBlocked[toInt(minerEntity.itemID, 0)];
  }

  const referencePosition = minerEntity.position || buildFleetReferencePosition(scene, fleetRecord);
  const selectionSnapshots = buildMineableTargetSelectionSnapshots(
    scene,
    minerEntity,
    workable,
    referencePosition,
    claimCounts,
  );
  const currentAssignedTarget = resolveActiveMineableTarget(
    scene,
    assignmentMap[toInt(minerEntity.itemID, 0)],
    minerEntity,
  );
  const currentSelection = currentAssignedTarget
    ? selectionSnapshots.find((snapshot) => snapshot.targetID === toInt(currentAssignedTarget.itemID, 0)) || null
    : null;

  const preferredLocalUnclaimed = selectionSnapshots
    .filter((snapshot) => snapshot.localPreferred === true && snapshot.claimCount <= 0)
    .sort(compareMineableTargetSelectionSnapshots)[0] || null;
  const preferredLocalClaimed = selectionSnapshots
    .filter((snapshot) => snapshot.localPreferred === true && snapshot.claimCount > 0)
    .sort(compareMineableTargetSelectionSnapshots)[0] || null;
  const fallbackGlobalUnclaimed = selectionSnapshots
    .filter((snapshot) => snapshot.claimCount <= 0)
    .sort(compareMineableTargetSelectionSnapshots)[0] || null;
  const fallbackGlobalClaimed = selectionSnapshots
    .filter((snapshot) => snapshot.claimCount > 0)
    .sort(compareMineableTargetSelectionSnapshots)[0] || null;
  // An ore anomaly's rocks are tens of km apart, so a rock a crewmate already works is no
  // closer to "local" than a free one further out: take a free rock before sharing one.
  const bestSelection = fleetRecord && fleetRecord.spreadOut === true
    ? (preferredLocalUnclaimed || fallbackGlobalUnclaimed || preferredLocalClaimed || fallbackGlobalClaimed || null)
    : (
      preferredLocalUnclaimed ||
      preferredLocalClaimed ||
      fallbackGlobalUnclaimed ||
      fallbackGlobalClaimed ||
      null
    );

  if (currentSelection && bestSelection) {
    const keepCurrentAssignment =
      currentSelection.localPreferred === true ||
      compareMineableTargetSelectionSnapshots(currentSelection, bestSelection) <= 0;
    if (keepCurrentAssignment) {
      if (claimCounts instanceof Map) {
        claimCounts.set(
          currentSelection.targetID,
          toInt(claimCounts.get(currentSelection.targetID), 0) + 1,
        );
      }
      return currentAssignedTarget;
    }
  }

  const chosenEntry = bestSelection && bestSelection.entry ? bestSelection.entry : null;
  if (!chosenEntry || !chosenEntry.entity) {
    return null;
  }

  const chosenTargetID = toInt(chosenEntry.entity.itemID, 0);
  assignmentMap[toInt(minerEntity.itemID, 0)] = chosenTargetID;
  if (claimCounts instanceof Map) {
    claimCounts.set(chosenTargetID, toInt(claimCounts.get(chosenTargetID), 0) + 1);
  }
  return chosenEntry.entity;
}

function getEntityTargetLockRangeMeters(scene, entity) {
  if (!scene || !entity || typeof scene.getEntityTargetingStats !== "function") {
    return 0;
  }
  const targetingStats = scene.getEntityTargetingStats(entity);
  return Math.max(0, toFiniteNumber(targetingStats && targetingStats.maxTargetRange, 0));
}

function getMiningEngagementRangeMeters(scene, entity, primarySnapshot, rangeBufferMeters) {
  const miningRangeMeters = Math.max(
    0,
    toFiniteNumber(primarySnapshot && primarySnapshot.maxRangeMeters, 0) - Math.max(0, toFiniteNumber(rangeBufferMeters, 0)),
  );
  const lockRangeMeters = Math.max(
    0,
    getEntityTargetLockRangeMeters(scene, entity) - Math.max(0, toFiniteNumber(rangeBufferMeters, 0)),
  );
  if (lockRangeMeters <= 0) {
    return miningRangeMeters;
  }
  if (miningRangeMeters <= 0) {
    return lockRangeMeters;
  }
  return Math.min(miningRangeMeters, lockRangeMeters);
}

function chooseFleetMineableTarget(scene, fleetRecord, hooks = {}) {
  ensureSceneMiningState(scene);
  const interactionSource = resolveFleetInteractionSource(scene, fleetRecord);

  const currentTarget = resolveActiveMineableTarget(
    scene,
    fleetRecord && fleetRecord.activeAsteroidID,
    interactionSource,
  );
  if (currentTarget) {
    return currentTarget;
  }

  const assignmentMap = pruneFleetMinerAssignments(scene, fleetRecord);
  const assignmentCounts = new Map();
  for (const assignedAsteroidID of Object.values(assignmentMap)) {
    const assignedTarget = resolveActiveMineableTarget(
      scene,
      assignedAsteroidID,
      interactionSource,
    );
    if (!assignedTarget) {
      continue;
    }
    const assignedTargetID = toInt(assignedTarget.itemID, 0);
    assignmentCounts.set(
      assignedTargetID,
      toInt(assignmentCounts.get(assignedTargetID), 0) + 1,
    );
  }
  const assignedPrimaryTargetID = [...assignmentCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0] - right[0])[0];
  if (assignedPrimaryTargetID && assignedPrimaryTargetID[0] > 0) {
    const assignedPrimaryTarget = resolveActiveMineableTarget(
      scene,
      assignedPrimaryTargetID[0],
      interactionSource,
    );
    if (assignedPrimaryTarget) {
      return assignedPrimaryTarget;
    }
  }

  const candidates = resolveAvailableMineableTargetEntries(scene, fleetRecord);
  if (candidates.length <= 0) {
    return typeof hooks.chooseMineableTargetForFleet === "function"
      ? hooks.chooseMineableTargetForFleet(scene, fleetRecord)
      : null;
  }

  const claimCounts = buildFleetMineableClaimCounts(scene, fleetRecord);
  const referencePosition = buildFleetReferencePosition(scene, fleetRecord);
  candidates.sort((left, right) => {
    const leftClaims = toInt(claimCounts.get(toInt(left && left.entity && left.entity.itemID, 0)), 0);
    const rightClaims = toInt(claimCounts.get(toInt(right && right.entity && right.entity.itemID, 0)), 0);
    if (leftClaims !== rightClaims) {
      return leftClaims - rightClaims;
    }

    const distanceDelta =
      distance(left && left.entity && left.entity.position, referencePosition) -
      distance(right && right.entity && right.entity.position, referencePosition);
    if (Math.abs(distanceDelta) > 0.000001) {
      return distanceDelta;
    }

    const quantityDelta =
      toInt(right && right.state && right.state.remainingQuantity, 0) -
      toInt(left && left.state && left.state.remainingQuantity, 0);
    if (quantityDelta !== 0) {
      return quantityDelta;
    }

    return toInt(left && left.entity && left.entity.itemID, 0) -
      toInt(right && right.entity && right.entity.itemID, 0);
  });

  return candidates[0] ? candidates[0].entity : null;
}

function clearStaleMineableTargetLocks(scene, entity, targetEntityID, hooks = {}) {
  if (!scene || !entity) {
    return 0;
  }

  const normalizedTargetID = normalizePositiveInteger(targetEntityID, 0);
  const getTargets =
    typeof hooks.getTargetsForEntity === "function"
      ? hooks.getTargetsForEntity
      : (runtimeScene, runtimeEntity) => (
        runtimeScene && typeof runtimeScene.getTargetsForEntity === "function"
          ? runtimeScene.getTargetsForEntity(runtimeEntity)
          : []
      );
  const lockedTargetIDs = Array.isArray(getTargets(scene, entity))
    ? getTargets(scene, entity)
    : [];

  let clearedCount = 0;
  for (const lockedTargetID of lockedTargetIDs) {
    const normalizedLockedTargetID = normalizePositiveInteger(lockedTargetID, 0);
    if (
      normalizedLockedTargetID <= 0 ||
      normalizedLockedTargetID === normalizedTargetID
    ) {
      continue;
    }
    const lockedTargetEntity =
      typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(normalizedLockedTargetID)
        : null;
    if (
      !isMineableStaticEntity(lockedTargetEntity) &&
      !getMineableState(scene, normalizedLockedTargetID)
    ) {
      continue;
    }
    if (
      typeof scene.removeLockedTarget === "function" &&
      scene.removeLockedTarget(entity, normalizedLockedTargetID, {
        notifySelf: false,
        notifyTarget: false,
        reason: null,
      })
    ) {
      clearedCount += 1;
    }
  }

  if (
    typeof scene.getSortedPendingTargetLocks === "function" &&
    typeof scene.cancelPendingTargetLock === "function"
  ) {
    for (const pendingLock of scene.getSortedPendingTargetLocks(entity) || []) {
      const pendingTargetID = normalizePositiveInteger(pendingLock && pendingLock.targetID, 0);
      if (
        pendingTargetID <= 0 ||
        pendingTargetID === normalizedTargetID
      ) {
        continue;
      }
      const pendingTargetEntity =
        typeof scene.getEntityByID === "function"
          ? scene.getEntityByID(pendingTargetID)
          : null;
      if (
        !isMineableStaticEntity(pendingTargetEntity) &&
        !getMineableState(scene, pendingTargetID)
      ) {
        continue;
      }
      if (scene.cancelPendingTargetLock(entity, pendingTargetID, {
        notifySelf: false,
      })) {
        clearedCount += 1;
      }
    }
  }

  return clearedCount;
}

function syncMiningTargetLock(scene, entity, targetEntity, now, hooks = {}) {
  if (!scene || !entity || !targetEntity) {
    return {
      success: false,
      errorMsg: "TARGET_NOT_FOUND",
    };
  }

  clearStaleMineableTargetLocks(scene, entity, targetEntity.itemID, hooks);

  const getTargets =
    typeof hooks.getTargetsForEntity === "function"
      ? hooks.getTargetsForEntity
      : (runtimeScene, runtimeEntity) => (
        runtimeScene && typeof runtimeScene.getTargetsForEntity === "function"
          ? runtimeScene.getTargetsForEntity(runtimeEntity)
          : []
      );
  const normalizedTargetID = toInt(targetEntity.itemID, 0);
  const lockedTargets = Array.isArray(getTargets(scene, entity)) ? getTargets(scene, entity) : [];
  if (lockedTargets.includes(normalizedTargetID)) {
    return {
      success: true,
      data: {
        pending: false,
        targets: lockedTargets,
      },
    };
  }

  if (typeof scene.finalizeTargetLock !== "function") {
    return {
      success: false,
      errorMsg: "TARGET_LOCK_UNSUPPORTED",
    };
  }

  let lockResult = scene.finalizeTargetLock(entity, targetEntity, {
    nowMs: now,
  });
  if (
    (!lockResult || lockResult.success !== true) &&
    lockResult &&
    lockResult.errorMsg === "TARGET_LOCK_LIMIT_REACHED"
  ) {
    clearStaleMineableTargetLocks(scene, entity, 0, hooks);
    lockResult = scene.finalizeTargetLock(entity, targetEntity, {
      nowMs: now,
    });
  }

  return lockResult || {
    success: false,
    errorMsg: "TARGET_LOCK_FAILED",
  };
}

function normalizePositiveInteger(value, fallback = null) {
  const numeric = toInt(value, 0);
  return numeric > 0 ? numeric : fallback;
}

function parseAmount(value) {
  const text = String(value || "")
    .trim()
    .replace(/,/g, "")
    .replace(/_/g, "");
  if (!text) {
    return null;
  }

  const match = /^(-?\d+(?:\.\d+)?)([kmbt])?$/i.exec(text);
  if (!match) {
    return null;
  }

  const baseValue = Number(match[1]);
  if (!Number.isFinite(baseValue)) {
    return null;
  }

  const multiplier = {
    k: 1_000,
    m: 1_000_000,
    b: 1_000_000_000,
    t: 1_000_000_000_000,
  };
  const suffix = String(match[2] || "").toLowerCase();
  return baseValue * (multiplier[suffix] || 1);
}

function parseNpcSpawnArguments(argumentText, defaultAmount = 1) {
  const trimmed = String(argumentText || "").trim();
  if (!trimmed) {
    return {
      success: true,
      amount: defaultAmount,
      query: "",
    };
  }

  const parts = trimmed.split(/\s+/);
  let amount = defaultAmount;
  let amountIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const parsed = parseAmount(parts[index]);
    if (parsed === null) {
      continue;
    }
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return {
        success: false,
        errorMsg: "INVALID_AMOUNT",
      };
    }
    amount = parsed;
    amountIndex = index;
    break;
  }

  return {
    success: true,
    amount,
    query: amountIndex >= 0
      ? parts.filter((_, index) => index !== amountIndex).join(" ").trim()
      : trimmed,
  };
}

function parseMiningFleetCommandArguments(argumentText, defaultAmount = 1) {
  const trimmed = String(argumentText || "").trim();
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  const iceMode = String(parts[0] || "").toLowerCase() === "ice";
  const parsedArguments = parseNpcSpawnArguments(
    iceMode ? parts.slice(1).join(" ") : trimmed,
    defaultAmount,
  );
  if (!parsedArguments.success || (iceMode && parsedArguments.query)) {
    return {
      success: false,
      errorMsg: parsedArguments.errorMsg || "INVALID_ICE_ARGUMENTS",
    };
  }
  return {
    ...parsedArguments,
    resourceKind: iceMode ? "ice" : "ore",
    query: iceMode ? DEFAULT_ICE_MINING_FLEET_QUERY : parsedArguments.query,
  };
}

function buildMiningWarpLandingPoint(center, index = 0, total = 1, radiusMeters = DEFAULT_MINING_FLEET_SPREAD_METERS) {
  const divisor = Math.max(1, toInt(total, 1));
  const angle = ((Math.PI * 2) / divisor) * Math.max(0, index);
  const resolvedRadius = Math.max(0, toFiniteNumber(radiusMeters, DEFAULT_MINING_FLEET_SPREAD_METERS));
  return {
    x: toFiniteNumber(center && center.x, 0) + (Math.cos(angle) * resolvedRadius),
    y: toFiniteNumber(center && center.y, 0),
    z: toFiniteNumber(center && center.z, 0) + (Math.sin(angle) * resolvedRadius),
  };
}

function buildOffgridOriginAnchor(scene, target) {
  return findSafeWarpOriginAnchor(scene, target);
}

// How far along its nose a departing crew is told to fly. It only has to be
// further than the crew can cover in the clearance window, because the warp
// interrupts the move; the point is that the hulls are visibly leaving the
// station rather than sitting on the undock waiting to blink out.
const DEFAULT_CREW_DEPARTURE_CLEARANCE_METERS = 6_000;
const CREW_DEPARTURE_FORMATION_RADIUS_METERS = 1_200;

// Undock geometry and powered movement live on the space runtime, not the NPC
// runtime that owns warping. Required lazily, the way the drone runtime is,
// because the space runtime constructs the world at import time.
function getSpaceRuntime() {
  return require(path.join(__dirname, "../../space/runtime"));
}

/**
 * The station a crew undocks from, resolved against this scene. Callers hand
 * over the stations the contract knows about, in preference order -- home
 * first, then wherever it was told to deliver -- because a crew is docked at
 * the station its paperwork names, and only a station in *this* system is
 * something it can undock from here.
 *
 * Returns null when none of them is in this system, which is the ordinary case
 * for a crew that just crossed the cluster. Its caller then falls back to the
 * off-grid warp origin, which is where every crew used to come from.
 */
function resolveCrewDepartureStation(scene, stationIDs = []) {
  const systemID = normalizePositiveInteger(scene && scene.systemID, 0);
  if (!systemID) {
    return null;
  }
  for (const candidate of Array.isArray(stationIDs) ? stationIDs : []) {
    const stationID = normalizePositiveInteger(candidate, 0);
    if (!stationID) continue;
    const record = worldData.getStationByID(stationID);
    if (
      !record ||
      normalizePositiveInteger(record.solarSystemID, 0) !== systemID
    ) {
      continue;
    }
    const anchor = typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(stationID)
      : null;
    // The scene entity is what the client sees and what the hulls spawn
    // beside; without it there is nothing on grid to undock from.
    if (!anchor || !anchor.position) continue;
    return { stationID, record, anchor };
  }
  return null;
}

/**
 * Spawn states for a crew leaving a station: every hull sitting still at the
 * undock point, nose out, spread into a loose formation so a six-hull crew
 * does not stack inside one coordinate.
 */
function buildCrewDepartureSpawnStates(station, memberCount) {
  const count = Math.max(0, toInt(memberCount, 0));
  if (!station || !station.record || count <= 0) {
    return [];
  }
  const spaceRuntime = getSpaceRuntime();
  const undock = typeof spaceRuntime.getStationUndockSpawnState === "function"
    ? spaceRuntime.getStationUndockSpawnState(station.record, {
        selectionStrategy: "first",
        selectionKey: `industrial-crew:${station.stationID}`,
      })
    : null;
  if (!undock || !undock.position || !undock.direction) {
    return [];
  }
  const direction = normalizeMiningVector(undock.direction);
  // A station whose record carries no authored undock locator answers with the
  // station's own position, which would put six industrials inside the model.
  // Hold every departure at least clear of the anchor's own radius.
  const anchorPosition = station.anchor && station.anchor.position
    ? station.anchor.position
    : undock.position;
  const minimumClearanceMeters =
    Math.max(3_000, toFiniteNumber(station.anchor && station.anchor.radius, 0)) + 2_500;
  const offsetFromAnchor = {
    x: toFiniteNumber(undock.position.x, 0) - toFiniteNumber(anchorPosition.x, 0),
    y: toFiniteNumber(undock.position.y, 0) - toFiniteNumber(anchorPosition.y, 0),
    z: toFiniteNumber(undock.position.z, 0) - toFiniteNumber(anchorPosition.z, 0),
  };
  const undockDistance = Math.sqrt(
    (offsetFromAnchor.x * offsetFromAnchor.x) +
    (offsetFromAnchor.y * offsetFromAnchor.y) +
    (offsetFromAnchor.z * offsetFromAnchor.z),
  );
  const undockPosition = undockDistance >= minimumClearanceMeters
    ? undock.position
    : {
        x: toFiniteNumber(anchorPosition.x, 0) + (direction.x * minimumClearanceMeters),
        y: toFiniteNumber(anchorPosition.y, 0) + (direction.y * minimumClearanceMeters),
        z: toFiniteNumber(anchorPosition.z, 0) + (direction.z * minimumClearanceMeters),
      };
  return Array.from({ length: count }, (_unused, index) => {
    const position = buildMiningWarpLandingPoint(
      undockPosition,
      index,
      count,
      index === 0 ? 0 : CREW_DEPARTURE_FORMATION_RADIUS_METERS,
    );
    return {
      position,
      velocity: { x: 0, y: 0, z: 0 },
      direction,
      targetPoint: position,
      mode: "STOP",
      speedFraction: 0,
    };
  });
}

function getCrewDepartureClearanceMs() {
  return Math.max(
    1_000,
    toInt(config.industrialHirelingsDepartureClearanceSeconds, 8) * 1_000,
  );
}

/**
 * Fly a just-undocked crew clear of the station under its own power. Failure
 * is not fatal: a hull that will not take the order is left where it is and
 * warps from the undock point when the departure comes due, which looks
 * clumsy but strands nobody.
 */
function beginCrewDepartureClearance(scene, entityIDs, direction) {
  const spaceRuntime = getSpaceRuntime();
  if (typeof spaceRuntime.gotoDynamicEntityPoint !== "function") {
    return 0;
  }
  let commandedCount = 0;
  for (const entityID of Array.isArray(entityIDs) ? entityIDs : []) {
    const entity = typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(normalizePositiveInteger(entityID, 0))
      : null;
    if (!entity || !entity.position) continue;
    const heading = normalizeMiningVector(entity.direction || direction);
    const targetPoint = {
      x: toFiniteNumber(entity.position.x, 0) +
        (heading.x * DEFAULT_CREW_DEPARTURE_CLEARANCE_METERS),
      y: toFiniteNumber(entity.position.y, 0) +
        (heading.y * DEFAULT_CREW_DEPARTURE_CLEARANCE_METERS),
      z: toFiniteNumber(entity.position.z, 0) +
        (heading.z * DEFAULT_CREW_DEPARTURE_CLEARANCE_METERS),
    };
    if (spaceRuntime.gotoDynamicEntityPoint(
      normalizePositiveInteger(scene.systemID, 0),
      entity.itemID,
      targetPoint,
      { commandSource: "industrialCrewStationDeparture" },
    )) {
      commandedCount += 1;
    }
  }
  return commandedCount;
}

function normalizeMiningVector(vector) {
  const x = toFiniteNumber(vector && vector.x, 0);
  const y = toFiniteNumber(vector && vector.y, 0);
  const z = toFiniteNumber(vector && vector.z, 0);
  const length = Math.sqrt((x * x) + (y * y) + (z * z));
  return length > 0
    ? { x: x / length, y: y / length, z: z / length }
    : { x: 1, y: 0, z: 0 };
}

/**
 * Warp a crew that has finished clearing its station to the job. The landing
 * center is re-resolved from the target entity rather than the position it
 * held at undock, so a crew arrives on the employer who has drifted or moved
 * on grid in the meantime, not on the spot they were standing.
 */
function completeCrewDeparture(scene, fleetRecord, now) {
  const departure = fleetRecord && fleetRecord.pendingDeparture;
  if (!departure) {
    return false;
  }
  if (toFiniteNumber(departure.warpAtMs, 0) > now) {
    return false;
  }
  fleetRecord.pendingDeparture = null;
  const entityIDs = (Array.isArray(departure.entityIDs) ? departure.entityIDs : [])
    .map((entityID) => normalizePositiveInteger(entityID, 0))
    .filter((entityID) => (
      entityID > 0 &&
      typeof scene.getEntityByID === "function" &&
      scene.getEntityByID(entityID)
    ));
  const centerTarget = typeof scene.getEntityByID === "function"
    ? scene.getEntityByID(normalizePositiveInteger(departure.centerTargetID, 0))
    : null;
  const center = centerTarget && centerTarget.position
    ? centerTarget.position
    : departure.centerPosition;
  if (entityIDs.length <= 0 || !center) {
    // Nothing to warp, or nowhere to warp to. The crew is on grid at its
    // station and its ordinary behavior takes over from here.
    return false;
  }
  const warpResult = npcService.runtime.warpBatchToPoints(
    entityIDs.map((entityID, index) => ({
      entityID,
      point: buildMiningWarpLandingPoint(
        center,
        index,
        entityIDs.length,
        toFiniteNumber(departure.landingRadiusMeters, DEFAULT_MINING_FLEET_SPREAD_METERS),
      ),
      options: {
        forceImmediateStart: true,
        broadcastWarpStartToVisibleSessions: true,
        visibilitySuppressMs: 250,
        ingressDurationMs: toInt(departure.ingressDurationMs, 3_000),
      },
    })),
    { groupWake: true },
  );
  if (!warpResult || warpResult.success !== true) {
    log.warn(
      `[MiningFleet] Station departure warp failed for fleet=${fleetRecord.fleetID}: ` +
      `${warpResult && warpResult.errorMsg || "UNKNOWN"}`,
    );
    return false;
  }
  return true;
}

function parseSystemIdList(value) {
  return [...new Set(
    String(value || "")
      .split(/[,\s]+/u)
      .map((entry) => toInt(entry, 0))
      .filter((entry) => entry > 0),
  )];
}

// The 0.45 line and the three bands come from space/securityBands. Classified from the raw
// security rather than by system ID, because this caller has never treated wormhole space as
// a band of its own and reads J-space off its security like anywhere else.
function getSecurityBandForSystemID(systemID) {
  const systemRecord = worldData.getSolarSystemByID(
    normalizePositiveInteger(systemID, 0),
  );
  return securityBands.classifySecurityStatus(toFiniteNumber(
    systemRecord && (systemRecord.securityStatus ?? systemRecord.security),
    0,
  )) || "lowsec";
}

function getSecurityBandForScene(scene, fallbackSystemID = 0) {
  const systemID = normalizePositiveInteger(
    scene && scene.systemID,
    normalizePositiveInteger(fallbackSystemID, 0),
  );
  return getSecurityBandForSystemID(systemID);
}

function resolveConfiguredBandQuery(scene, explicitQuery, options = {}) {
  const trimmedExplicitQuery = String(explicitQuery || "").trim();
  if (trimmedExplicitQuery) {
    return trimmedExplicitQuery;
  }

  const configValue = String(
    options.configValue ||
    "",
  ).trim();
  if (configValue) {
    return configValue;
  }

  const securityBand = getSecurityBandForScene(scene, options.systemID);
  const bandConfigValues = options.bandConfigValues && typeof options.bandConfigValues === "object"
    ? options.bandConfigValues
    : {};
  const bandDefaultValues = options.bandDefaultValues && typeof options.bandDefaultValues === "object"
    ? options.bandDefaultValues
    : {};
  const configuredBandValue = String(bandConfigValues[securityBand] || "").trim();
  if (configuredBandValue) {
    return configuredBandValue;
  }

  return String(
    bandDefaultValues[securityBand] ||
    options.fallbackQuery ||
    "",
  ).trim();
}

function buildSpawnTarget(scene, session = null) {
  const shipID = normalizePositiveInteger(session && session._space && session._space.shipID, 0);
  if (shipID) {
    const shipEntity = scene.getEntityByID(shipID);
    if (shipEntity && shipEntity.position) {
      return shipEntity;
    }
  }

  const asteroidEntity = (Array.isArray(scene && scene.staticEntities) ? scene.staticEntities : [])
    .find((entity) => {
      if (!entity || entity.kind !== "asteroid" || !entity.position) {
        return false;
      }
      const scope = resolveEntityInteractionScope(entity);
      return scope.valid && !scope.scoped;
    });
  if (asteroidEntity) {
    return asteroidEntity;
  }

  return {
    position: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    radius: 0,
  };
}

function applyPassiveMiningFleetOverrides(entityID, options = {}) {
  npcService.setBehaviorOverrides(entityID, {
    autoAggro: false,
    autoActivateWeapons: false,
    autoAggroTargetClasses: [],
    targetPreference: "none",
    movementMode: String(options.movementMode || "orbit"),
    orbitDistanceMeters: Math.max(
      100,
      toFiniteNumber(options.orbitDistanceMeters, 1_200),
    ),
    followRangeMeters: Math.max(
      100,
      toFiniteNumber(options.followRangeMeters, 800),
    ),
    idleAnchorOrbit: options.idleAnchorOrbit === true,
    idleAnchorOrbitDistanceMeters: Math.max(
      100,
      toFiniteNumber(options.idleAnchorOrbitDistanceMeters, 1_200),
    ),
    returnToHomeWhenIdle: options.returnToHomeWhenIdle === true,
    leashRangeMeters: Math.max(0, toFiniteNumber(options.leashRangeMeters, 0)),
  });
  const controller = npcService.getControllerByEntityID(entityID);
  if (options.clearCombatPreference !== false) {
    if (controller) {
      controller.preferredTargetID = 0;
      controller.currentTargetID = 0;
      controller.lastAggressorID = 0;
    }
  }
  if (options.issueStopOrder !== false) {
    npcService.issueManualOrder(entityID, {
      type: "stop",
    });
  } else {
    if (controller) {
      controller.manualOrder = null;
      controller.nextThinkAtMs = Number.MAX_SAFE_INTEGER;
    }
  }
}

function getNormalizedManualOrderSignature(order) {
  if (!order || typeof order !== "object") {
    return null;
  }
  return {
    type: String(order.type || "").trim().toLowerCase() || null,
    targetID: normalizePositiveInteger(order.targetID, 0),
    movementMode: String(order.movementMode || "").trim().toLowerCase() || null,
    orbitDistanceMeters: Math.max(0, toFiniteNumber(order.orbitDistanceMeters, 0)),
    followRangeMeters: Math.max(0, toFiniteNumber(order.followRangeMeters, 0)),
    warpFollowRangeMeters: Math.max(
      0,
      toFiniteNumber(order.warpFollowRangeMeters, 0),
    ),
    allowWeapons:
      order.allowWeapons === undefined || order.allowWeapons === null
        ? null
        : order.allowWeapons === true,
    keepLock:
      order.keepLock === undefined || order.keepLock === null
        ? null
        : order.keepLock === true,
  };
}

function areManualOrdersEquivalent(leftOrder, rightOrder) {
  const leftSignature = getNormalizedManualOrderSignature(leftOrder);
  const rightSignature = getNormalizedManualOrderSignature(rightOrder);
  if (!leftSignature && !rightSignature) {
    return true;
  }
  if (!leftSignature || !rightSignature) {
    return false;
  }
  return (
    leftSignature.type === rightSignature.type &&
    leftSignature.targetID === rightSignature.targetID &&
    leftSignature.movementMode === rightSignature.movementMode &&
    Math.abs(leftSignature.orbitDistanceMeters - rightSignature.orbitDistanceMeters) < 1 &&
    Math.abs(leftSignature.followRangeMeters - rightSignature.followRangeMeters) < 1 &&
    Math.abs(
      leftSignature.warpFollowRangeMeters - rightSignature.warpFollowRangeMeters,
    ) < 1 &&
    leftSignature.allowWeapons === rightSignature.allowWeapons &&
    leftSignature.keepLock === rightSignature.keepLock
  );
}

function syncFleetManualOrder(entityID, desiredOrder) {
  const controller = npcService.getControllerByEntityID(entityID);
  if (!controller) {
    return false;
  }
  if (areManualOrdersEquivalent(controller.manualOrder, desiredOrder)) {
    return false;
  }
  npcService.issueManualOrder(entityID, desiredOrder || null);
  npcService.wakeNpcController(entityID, 0);
  return true;
}

function clearFleetManualOrders(entityIDs = []) {
  let changedCount = 0;
  for (const entityID of Array.isArray(entityIDs) ? entityIDs : []) {
    if (syncFleetManualOrder(entityID, null)) {
      changedCount += 1;
    }
  }
  return changedCount;
}

function buildMiningMovementOrder(targetEntityID, movementMode, distanceMeters) {
  const normalizedTargetID = normalizePositiveInteger(targetEntityID, 0);
  if (!normalizedTargetID) {
    return null;
  }
  const normalizedMovementMode = String(movementMode || "orbit").trim().toLowerCase();
  return {
    type: normalizedMovementMode === "follow" ? "follow" : "orbit",
    targetID: normalizedTargetID,
    movementMode: normalizedMovementMode === "follow" ? "follow" : "orbit",
    orbitDistanceMeters:
      normalizedMovementMode === "follow"
        ? 0
        : Math.max(0, toFiniteNumber(distanceMeters, 0)),
    followRangeMeters:
      normalizedMovementMode === "follow"
        ? Math.max(0, toFiniteNumber(distanceMeters, 0))
        : 0,
    allowWeapons: false,
    keepLock: true,
  };
}

function syncMiningApproachOrder(scene, entity, targetEntity, distanceMeters, escapeAnchor = null,
  engagementRangeMeters = Infinity) {
  if (!scene || !entity || !targetEntity || entity.mode === "WARP") return false;
  const range = Math.max(0, toFiniteNumber(distanceMeters, 5_000));
  const following = entity.mode === "FOLLOW" && entity.targetEntityID === targetEntity.itemID &&
    Math.abs(toFiniteNumber(entity.followRange, 0) - range) <= 1;
  // LU port 261108.1 (CPL gas ruling): never stop a hull outside the module's engagement range.
  const slack = Math.min(following ? 250 : 1_000, Math.max(0, toFiniteNumber(engagementRangeMeters, Infinity) - range));
  if (getSurfaceDistance(entity, targetEntity) > range + slack) {
    return following || scene.followShipEntity(entity, targetEntity.itemID, range, {
      commandSource: "mining-approach", // LU #364: diagnostic sender, retained by movement queue.
      queueHistorySafeContract: true, suppressFreshAcquireReplay: true,
    });
  }
  // Stopping preserves the facing used by the warp destination. Do this once
  // per target/arrival; a repeated stop command restarts the movement history.
  if (entity.mode === "STOP" && entity.miningStationTargetID === targetEntity.itemID) return true;
  if (escapeAnchor?.position) {
    entity.direction = normalizeVector({ x: escapeAnchor.position.x - entity.position.x, y: escapeAnchor.position.y - entity.position.y, z: escapeAnchor.position.z - entity.position.z }, entity.direction);
  }
  const stopped = scene.stopShipEntity(entity, { commandSource: "mining-arrived" });
  if (stopped) entity.miningStationTargetID = targetEntity.itemID;
  return stopped;
}

function getNpcOreCargoItems(entity) {
  return oreCustody.listOreCargo(entity);
}

function getNpcOreCargoVolume(entity) {
  return oreCustody.getOreVolumeM3(entity);
}

function getNpcOreCargoSummary(entity) {
  return oreCustody.getOreSummary(entity);
}

function getNpcSmallestOreUnitVolumeM3(entity) {
  return oreCustody.getSmallestUnitVolumeM3(entity);
}

// Capacity is dogma and is resolved here, where the fitting state lives; whether
// the hold that capacity describes is full is custody's arithmetic.
function getNpcMiningCargoFullState(entity, fallbackCapacityM3 = 0) {
  return oreCustody.getFullState(
    entity,
    getNpcCargoCapacityM3(entity, fallbackCapacityM3),
  );
}

function resolveNpcCargoCapacityFromResourceState(
  resourceState,
  fallbackCapacityM3 = 0,
) {
  const miningHoldCapacityM3 = Math.max(
    0,
    toFiniteNumber(resourceState && resourceState.generalMiningHoldCapacity, 0),
  );
  if (miningHoldCapacityM3 > 0) {
    return miningHoldCapacityM3;
  }

  const cargoCapacityM3 = Math.max(
    0,
    toFiniteNumber(resourceState && resourceState.cargoCapacity, 0),
  );
  const fleetHangarCapacityM3 = Math.max(
    0,
    toFiniteNumber(
      resourceState &&
        resourceState.attributes &&
        resourceState.attributes[FLEET_HANGAR_CAPACITY_ATTRIBUTE_ID],
      0,
    ),
  );
  if (fleetHangarCapacityM3 > 0) {
    return fleetHangarCapacityM3 + cargoCapacityM3;
  }
  if (cargoCapacityM3 > 0) {
    return cargoCapacityM3;
  }
  return Math.max(0, toFiniteNumber(fallbackCapacityM3, 0));
}

function buildNpcCargoResourceState(typeID, options = {}) {
  const numericTypeID = toInt(typeID, 0);
  if (numericTypeID <= 0) {
    return null;
  }
  const shipItem =
    options.shipItem && typeof options.shipItem === "object"
      ? options.shipItem
      : {
          itemID: -numericTypeID,
          typeID: numericTypeID,
          quantity: 1,
          stacksize: 1,
          singleton: 1,
        };
  try {
    return buildShipResourceState(0, shipItem, {
      fittedItems: Array.isArray(options.fittedItems)
        ? options.fittedItems
        : [],
      skillMap: options.skillMap instanceof Map
        ? options.skillMap
        : new Map(),
      includeActiveImplantModifiers: false,
    });
  } catch (error) {
    log.warn(
      `[MiningFleet] dogma cargo capacity resolution failed type=${numericTypeID}: ` +
      String(error && error.message || error),
    );
    return null;
  }
}

function getNpcCargoCapacityM3ForTypeID(
  typeID,
  fallbackCapacityM3,
  options = {},
) {
  const numericTypeID = toInt(typeID, 0);
  const rawMiningHoldCapacityM3 = Math.max(
    0,
    toFiniteNumber(
      getTypeAttributeValue(numericTypeID, "generalMiningHoldCapacity"),
      0,
    ),
  );
  const skillMap =
    options.skillMap instanceof Map ? options.skillMap : new Map();
  const resourceState = buildNpcCargoResourceState(numericTypeID, options);
  if (rawMiningHoldCapacityM3 > 0) {
    // A type-only query must return the literal SDE base. Governed NPCs with
    // authored skills receive the dogma-adjusted mining hold instead.
    if (skillMap.size <= 0) {
      return rawMiningHoldCapacityM3;
    }
    const adjustedMiningHoldCapacityM3 = Math.max(
      0,
      toFiniteNumber(
        resourceState && resourceState.generalMiningHoldCapacity,
        0,
      ),
    );
    return adjustedMiningHoldCapacityM3 > 0
      ? adjustedMiningHoldCapacityM3
      : rawMiningHoldCapacityM3;
  }

  const dogmaCapacityM3 = resolveNpcCargoCapacityFromResourceState(
    resourceState,
    0,
  );
  if (dogmaCapacityM3 > 0) {
    return dogmaCapacityM3;
  }

  const itemType = resolveItemByTypeID(numericTypeID) || null;
  const registryCapacityM3 = Math.max(
    0,
    toFiniteNumber(
      getTypeAttributeValue(numericTypeID, "capacity"),
      toFiniteNumber(itemType && itemType.capacity, 0),
    ),
  );
  return registryCapacityM3 > 0
    ? registryCapacityM3
    : Math.max(0, toFiniteNumber(fallbackCapacityM3, 0));
}

function getNpcCargoCapacityM3(entity, fallbackCapacityM3) {
  if (!entity || typeof entity !== "object") {
    return Math.max(0, toFiniteNumber(fallbackCapacityM3, 0));
  }
  const fittedItems = getNpcFittedModuleItems(entity);
  const skillMap =
    entity.skillMap instanceof Map ? entity.skillMap : new Map();
  const fittedSignature = fittedItems
    .map((item) => [
      toInt(item && item.typeID, 0),
      toInt(item && item.flagID, 0),
      isModuleOnline(item) ? 1 : 0,
    ].join(":"))
    .sort()
    .join("|");
  const cached = miningCargoCapacitySnapshotByEntity.get(entity);
  if (
    cached &&
    cached.typeID === toInt(entity.typeID, 0) &&
    cached.fittedSignature === fittedSignature &&
    cached.skillMap === skillMap
  ) {
    return cached.capacityM3;
  }

  const capacityM3 = getNpcCargoCapacityM3ForTypeID(
    toInt(entity.typeID, 0),
    fallbackCapacityM3,
    {
      shipItem: entity,
      fittedItems,
      skillMap,
    },
  );
  miningCargoCapacitySnapshotByEntity.set(entity, {
    typeID: toInt(entity.typeID, 0),
    fittedSignature,
    skillMap,
    capacityM3,
  });
  return capacityM3;
}

function estimateNpcMiningVolume(options = {}) {
  const shipTypeID = toInt(options.shipTypeID, 0);
  const durationMs = Math.max(0, toInt(options.durationMs, 0));
  const resourceFamily =
    String(options.resourceFamily || "ore").trim().toLowerCase() || "ore";
  const supportBonus =
    options.supportBonus && typeof options.supportBonus === "object"
      ? options.supportBonus
      : {};
  const cycleTimeMultiplier = Math.max(
    0.5,
    Math.min(1, toFiniteNumber(supportBonus.cycleTimeMultiplier, 1)),
  );
  if (shipTypeID <= 0 || durationMs <= 0) {
    return {
      shipTypeID,
      durationMs,
      capacityM3: 0,
      estimatedVolumeM3: 0,
      moduleCycles: [],
    };
  }

  const fittedItems = [];
  const skillMap = options.skillMap instanceof Map ? options.skillMap : new Map();
  let itemNumber = 2;
  for (const entry of Array.isArray(options.modules) ? options.modules : []) {
    const typeID = toInt(entry && entry.typeID, 0);
    const quantity = Math.max(0, toInt(entry && entry.quantity, 0));
    const moduleType = resolveItemByTypeID(typeID) || {};
    for (let index = 0; typeID > 0 && index < quantity; index += 1) {
      fittedItems.push({
        itemID: -itemNumber,
        typeID,
        itemName: String(moduleType.name || moduleType.typeName || ""),
        quantity: 1,
        stacksize: 1,
        singleton: 1,
        flagID: 26 + itemNumber,
        online: true,
      });
      itemNumber += 1;
    }
  }

  const shipItem = {
    itemID: -1,
    typeID: shipTypeID,
    quantity: 1,
    stacksize: 1,
    singleton: 1,
  };
  const moduleCycles = fittedItems
    .map((moduleItem) => {
      const snapshot = buildMiningModuleSnapshot({
        shipItem,
        moduleItem,
        effectRecord: null,
        fittedItems,
        skillMap,
      });
      if (!snapshot || snapshot.family !== resourceFamily) {
        return null;
      }
      const cycleDurationMs = Math.max(
        1,
        snapshot.durationMs * cycleTimeMultiplier,
      );
      const cycles = Math.max(0, Math.floor(durationMs / cycleDurationMs));
      return {
        moduleTypeID: snapshot.moduleTypeID,
        resourceFamily,
        cycleDurationMs,
        yieldPerCycleM3: snapshot.miningAmountM3,
        cycles,
        volumeM3: cycles * snapshot.miningAmountM3,
      };
    })
    .filter(Boolean);
  const capacityM3 = Math.max(
    0,
    toFiniteNumber(
      options.capacityM3,
      getNpcCargoCapacityM3ForTypeID(
        shipTypeID,
        toFiniteNumber(
          config.miningNpcMinerCargoCapacityM3,
          DEFAULT_MINING_MINER_CARGO_CAPACITY_M3,
        ),
        { shipItem, fittedItems, skillMap },
      ),
    ),
  );
  const rawVolumeM3 = moduleCycles.reduce(
    (sum, entry) => sum + toFiniteNumber(entry.volumeM3, 0),
    0,
  );
  return {
    shipTypeID,
    durationMs,
    resourceFamily,
    capacityM3,
    estimatedVolumeM3: Math.min(capacityM3, rawVolumeM3),
    supportBonus:
      Object.keys(supportBonus).length > 0
        ? {
            supportClass: String(
              supportBonus.supportClass || "industrial_command",
            ),
            cycleTimeMultiplier,
            rangeMultiplier: Math.max(
              1,
              toFiniteNumber(supportBonus.rangeMultiplier, 1),
            ),
          }
        : null,
    moduleCycles,
  };
}

function getFleetCargoState(scene, fleetRecord) {
  const minerEntities = (Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : [])
    .map((entityID) => scene.getEntityByID(entityID))
    .filter(Boolean);
  const haulerEntities = (Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : [])
    .map((entityID) => scene.getEntityByID(entityID))
    .filter(Boolean);
  const minerCapacityPerHull = DEFAULT_MINING_MINER_CARGO_CAPACITY_M3;
  const haulerCapacityPerHull = DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3;

  const minerUsedVolumeM3 = minerEntities.reduce(
    (sum, entity) => sum + getNpcOreCargoVolume(entity),
    0,
  );
  const minerCapacityM3 = minerEntities.reduce(
    (sum, entity) => sum + getNpcCargoCapacityM3(entity, minerCapacityPerHull),
    0,
  );
  const haulerCapacityM3 = haulerEntities.reduce(
    (sum, entity) => sum + getNpcCargoCapacityM3(entity, haulerCapacityPerHull),
    0,
  );

  return {
    minerUsedVolumeM3,
    minerCapacityM3,
    haulerCapacityM3,
    minerFillRatio:
      minerCapacityM3 > 0
        ? minerUsedVolumeM3 / minerCapacityM3
        : 0,
  };
}

function getFleetEntityIDs(fleetRecord, options = {}) {
  const includeResponse = options.includeResponse === true;
  return [
    ...(Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
    ...(includeResponse && Array.isArray(fleetRecord && fleetRecord.responseEntityIDs)
      ? fleetRecord.responseEntityIDs
      : []),
  ]
    .map((entityID) => normalizePositiveInteger(entityID, null))
    .filter(Boolean);
}

function getFleetEntities(scene, fleetRecord, options = {}) {
  if (!scene) {
    return [];
  }
  return getFleetEntityIDs(fleetRecord, options)
    .map((entityID) => scene.getEntityByID(entityID))
    .filter(Boolean);
}

function isFleetWarpInProgress(scene, fleetRecord) {
  return getFleetEntities(scene, fleetRecord).some((entity) => (
    // mode WARP is the whole of it since EveJS 261028 (warpState is never set).
    entity.mode === "WARP" ||
    Boolean(entity.sessionlessWarpIngress)
  ));
}

function resolveFleetRepresentativeNpcEntity(scene, fleetRecord) {
  return getFleetEntities(scene, fleetRecord)
    .find((entity) => entity && entity.kind === "ship") || null;
}

function getAggressionMemoryMs() {
  return Math.max(
    0,
    toInt(
      config.miningNpcAggressionMemoryMs,
      DEFAULT_MINING_AGGRESSION_MEMORY_MS,
    ),
  );
}

function getResponseCooldownMs() {
  return Math.max(
    0,
    toInt(
      config.miningNpcResponseCooldownMs,
      DEFAULT_MINING_RESPONSE_COOLDOWN_MS,
    ),
  );
}

function getResponseRetreatDelayMs() {
  return Math.max(
    0,
    toInt(
      config.miningNpcResponseRetreatDelayMs,
      DEFAULT_MINING_RESPONSE_RETREAT_DELAY_MS,
    ),
  );
}

function getHaulerInitialDelayMs() {
  return Math.max(
    0,
    toInt(
      config.miningNpcHaulerInitialDelayMs,
      DEFAULT_MINING_HAULER_INITIAL_DELAY_MS,
    ),
  );
}

function getHaulerRepeatDelayMs() {
  return Math.max(
    0,
    toInt(
      config.miningNpcHaulerRepeatDelayMs,
      DEFAULT_MINING_HAULER_REPEAT_DELAY_MS,
    ),
  );
}

function resolveMiningFleetQuery(scene, explicitQuery = "", systemID = 0) {
  return resolveConfiguredBandQuery(scene, explicitQuery, {
    systemID,
    configValue: config.miningNpcFleetProfileOrPool,
    bandConfigValues: {
      highsec: config.miningNpcFleetHighSecProfileOrPool,
      lowsec: config.miningNpcFleetLowSecProfileOrPool,
      nullsec: config.miningNpcFleetNullSecProfileOrPool,
    },
    bandDefaultValues: DEFAULT_MINING_FLEET_QUERY_BY_BAND,
    fallbackQuery: DEFAULT_MINING_FLEET_QUERY,
  });
}

function resolveMiningHaulerQuery(scene, explicitQuery = "", systemID = 0) {
  return resolveConfiguredBandQuery(scene, explicitQuery, {
    systemID,
    configValue: config.miningNpcHaulerProfileOrPool,
    bandConfigValues: {
      highsec: config.miningNpcHaulerHighSecProfileOrPool,
      lowsec: config.miningNpcHaulerLowSecProfileOrPool,
      nullsec: config.miningNpcHaulerNullSecProfileOrPool,
    },
    bandDefaultValues: DEFAULT_MINING_HAULER_QUERY_BY_BAND,
    fallbackQuery: DEFAULT_MINING_HAULER_QUERY,
  });
}

function getStandingResponseConfig(standingClass) {
  switch (String(standingClass || "neutral").trim().toLowerCase()) {
    case "friendly":
      return {
        profileQuery: String(config.miningNpcFriendlyResponseProfileOrPool || "").trim(),
        amount: Math.max(0, toInt(config.miningNpcFriendlyResponseCount, 0)),
      };
    case "hostile":
      return {
        profileQuery: String(
          config.miningNpcHostileResponseProfileOrPool ||
          config.miningNpcResponseProfileOrPool ||
          DEFAULT_MINING_RESPONSE_QUERY,
        ).trim(),
        amount: Math.max(
          0,
          toInt(
            config.miningNpcHostileResponseCount,
            config.miningNpcResponseDefaultCount || DEFAULT_MINING_RESPONSE_COUNT,
          ),
        ),
      };
    default:
      return {
        profileQuery: String(
          config.miningNpcNeutralResponseProfileOrPool ||
          config.miningNpcResponseProfileOrPool ||
          DEFAULT_MINING_RESPONSE_QUERY,
        ).trim(),
        amount: Math.max(
          0,
          toInt(
            config.miningNpcNeutralResponseCount,
            config.miningNpcResponseDefaultCount || DEFAULT_MINING_RESPONSE_COUNT,
          ),
        ),
      };
  }
}

function resolveResponsePlan(scene, fleetRecord, aggressorEntity, options = {}) {
  const amountOverride = normalizePositiveInteger(options.amount, null);
  const queryOverride = String(options.profileQuery || "").trim();
  const representativeNpcEntity = resolveFleetRepresentativeNpcEntity(scene, fleetRecord);
  const standingProfile =
    config.miningNpcStandingsEnabled === true && representativeNpcEntity && aggressorEntity
      ? resolveAggressorStandingProfile(aggressorEntity, representativeNpcEntity)
      : {
        characterID: 0,
        standing: 0,
        matchedOwnerID: 0,
        matchedSourceID: 0,
        ownerIDs: [],
        thresholds: null,
        standingClass: "neutral",
      };
  const configuredResponse = getStandingResponseConfig(standingProfile.standingClass);
  const resolvedAmount = Math.max(
    0,
    amountOverride !== null ? amountOverride : configuredResponse.amount,
  );
  const resolvedQuery = queryOverride || configuredResponse.profileQuery;
  return {
    amount: resolvedAmount,
    profileQuery: resolvedQuery,
    standingProfile,
  };
}

function getLatestFleetAggression(scene, fleetRecord, now = Date.now()) {
  const aggressionMemoryMs = getAggressionMemoryMs();
  let latestAggression = null;
  for (const entityID of getFleetEntityIDs(fleetRecord)) {
    const controller = npcService.getControllerByEntityID(entityID);
    if (!controller) {
      continue;
    }
    const lastAggressedAtMs = Math.max(
      0,
      toInt(controller.lastAggressedAtMs, 0),
    );
    const lastAggressorID = normalizePositiveInteger(controller.lastAggressorID, 0);
    if (
      lastAggressedAtMs <= 0 ||
      lastAggressorID <= 0 ||
      (
        aggressionMemoryMs > 0 &&
        now - lastAggressedAtMs > aggressionMemoryMs
      )
    ) {
      continue;
    }
    const aggressorEntity = scene && scene.getEntityByID(lastAggressorID);
    if (!aggressorEntity) {
      continue;
    }
    if (!latestAggression || lastAggressedAtMs > latestAggression.lastAggressedAtMs) {
      latestAggression = {
        aggressorEntity,
        aggressorEntityID: lastAggressorID,
        lastAggressedAtMs,
        controllerEntityID: entityID,
      };
    }
  }
  return latestAggression;
}

// Ore out of an asteroid. The belt is credited here and nowhere else, which is
// what stops a hauler emptying a jetcan from being counted as a second mining
// cycle -- see the ORE_ORIGIN.TRANSFER credit in collectMiningJetcan.
function appendNpcMiningCargo(entity, typeID, quantity) {
  const credited = oreCustody.creditOre(entity, typeID, quantity, {
    origin: ORE_ORIGIN.MINED,
  });
  notifyFleetOreMined(entity, typeID, credited);
}

// LU: fleets that asked to hear about ore their miners take out of a rock
// (a hired crew counting "Ore mined"). Kept apart from miningFleetStateByID
// so a world with no such fleet pays one size check per mining cycle.
// Entries are pruned lazily once their fleet leaves miningFleetStateByID.
const oreMinedSinkFleetsByID = new Map();

function notifyFleetOreMined(entity, typeID, quantity) {
  if (oreMinedSinkFleetsByID.size === 0) return;
  const entityID = toInt(entity && entity.itemID, 0);
  const minedQuantity = Math.max(0, toInt(quantity, 0));
  if (entityID <= 0 || minedQuantity <= 0) return;
  for (const [fleetID, fleetRecord] of oreMinedSinkFleetsByID) {
    if (miningFleetStateByID.get(fleetID) !== fleetRecord) {
      oreMinedSinkFleetsByID.delete(fleetID);
      continue;
    }
    if (!getFleetEntityIDs(fleetRecord).includes(entityID)) continue;
    const typeRecord = resolveItemByTypeID(toInt(typeID, 0)) || null;
    const event = {
      fleetID,
      entityID,
      typeID: toInt(typeID, 0),
      quantity: minedQuantity,
      volumeM3: minedQuantity * Math.max(0, toFiniteNumber(typeRecord && typeRecord.volume, 0)),
    };
    try {
      fleetRecord.onOreMined(event);
    } catch (error) {
      log.error(
        `[MiningFleet] ore mined callback failed fleet=${fleetID} ` +
        `entity=${entityID}: ${String(error && error.message || error)}`,
      );
    }
    return;
  }
}

/**
 * Empty a hold with no destination to settle it against. Kept because it is an
 * exported name, and written off rather than delivered: ore that leaves a ship
 * without arriving anywhere is a loss, and the ledger says so instead of quietly
 * balancing. Delivery goes through sealAndDeliverNpcOreHold.
 */
function clearNpcMiningCargo(entity, reason = "cleared") {
  const manifest = oreCustody.sealHold(entity);
  if (manifest.totalUnits > 0) {
    oreCustody.writeOffManifest(manifest, reason);
  }
  return manifest.totalVolumeM3;
}

/**
 * The delivery path. Seals what the ship is carrying into a manifest, settles it
 * against the ledger, and hands back the record. Replaying the same delivery is
 * recognised rather than counted twice, which is the property the ledger has that
 * a bare volume number never could.
 */
// Upstream 261028 journals an NPC extraction (rock depletion plus native cargo
// receipt) before it reaches the hold, so a hold can have a pending obligation.
// Settle it and re-read the hold from the native store before it is sealed.
// A hold with no stored rows (a transient or test hull) keeps its own array.
function settleNpcMiningCommitsForHold(entity) {
  if (!entity) return true;
  const settled = require("./miningCargoCommits").reconcileActor(entity.itemID);
  if (!settled || settled.success !== true) return false;
  if (require("../../space/npc/nativeNpcStore").listNativeCargoForEntity(entity.itemID).length > 0) {
    require("./npcMiningCargo").refresh(entity);
  }
  return true;
}

// The cargo itself was written by upstream's receipt-checked path (see
// miningRuntime.executeMiningCycle), which does not pass through creditOre.
// This only brings LU's ore ledger and per-ship holdings up to date with it.
function stageLiveCorpExtraction(entity, slot, proof) {
  // Keep exactly one completed grant per live hull until its ledger owns it.
  // Every later paid expiry and new admission consults this same proof.
  if (!entity.corpPendingExtraction) entity.corpPendingExtraction = { slot, proof };
  return acknowledgeLiveCorpExtraction(entity);
}

function acknowledgeLiveCorpExtraction(entity) {
  const pending = entity.corpPendingExtraction;
  if (!pending) return { success: true };
  ensureOreCustodyRestored();
  if (!oreCustodyRestored) return { success: false, pending: true, errorMsg: "CORP_MINING_CUSTODY_RESTORE_PENDING" };
  const verified = require("./miningCargoCommits").readLiveCorpExtractionHold(entity, pending);
  if (!verified.success) return { ...verified, pending: true };
  const accepted = oreCustody.acknowledgeRetainedCorpHold(entity.corpIssuedMiningHull.itemID, verified.rows, verified.provenByCargoID);
  if (!accepted.success) return accepted;
  delete entity.corpPendingExtraction;
  notifyFleetOreMined(entity, pending.proof.cargo.next.typeID, pending.proof.transferred);
  return accepted;
}

function recordCommittedNpcMiningCargo(entity, typeID, quantity) {
  const recorded = oreCustody.recordMinedOre(entity, typeID, quantity);
  notifyFleetOreMined(entity, typeID, recorded);
  return recorded;
}

function sealAndDeliverNpcOreHold(fleetRecord, entity, options = {}) {
  const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
  const manifest = oreCustody.sealHold(entity, {
    nowMs,
    fleetID: toInt(fleetRecord && fleetRecord.fleetID, 0),
    sourceKind: String(options.sourceKind || "npc_hold"),
  });
  if (manifest.totalUnits <= 0) {
    return { manifest, delivery: null, volumeM3: 0 };
  }
  const result = oreCustody.recordDelivery(manifest, {
    nowMs,
    fleetID: toInt(fleetRecord && fleetRecord.fleetID, 0),
    destinationID: toInt(options.destinationID, 0),
    trigger: String(options.trigger || "unspecified"),
  });
  if (!result || result.success !== true) {
    log.warn(
      `[MiningFleet] ore delivery not recorded fleet=${toInt(fleetRecord && fleetRecord.fleetID, 0)} ` +
      `manifest=${manifest.manifestID} error=${String(result && result.errorMsg || "UNKNOWN")}`,
    );
    return { manifest, delivery: null, volumeM3: manifest.totalVolumeM3 };
  }
  recordFleetDelivery(fleetRecord, result.data, nowMs);
  return { manifest, delivery: result.data, volumeM3: manifest.totalVolumeM3 };
}

// Per-fleet totals beside the process-wide ledger, so a fleet summary can answer
// "what has this crew actually brought back" without a scan of every delivery.
function recordFleetDelivery(fleetRecord, delivery, nowMs) {
  if (!fleetRecord || !delivery) {
    return;
  }
  if (!fleetRecord.deliveredUnitsByTypeID ||
    typeof fleetRecord.deliveredUnitsByTypeID !== "object") {
    fleetRecord.deliveredUnitsByTypeID = {};
  }
  for (const line of Array.isArray(delivery.lines) ? delivery.lines : []) {
    const key = String(toInt(line.typeID, 0));
    fleetRecord.deliveredUnitsByTypeID[key] =
      toInt(fleetRecord.deliveredUnitsByTypeID[key], 0) + toInt(line.units, 0);
  }
  fleetRecord.deliveredUnitsTotal =
    Math.max(0, toInt(fleetRecord.deliveredUnitsTotal, 0)) +
    toInt(delivery.totalUnits, 0);
  // lastHauledVolumeM3 is an assignment and always has been: two deliveries in a
  // window and the first is gone. It stays for whatever reads it, with the
  // accumulating total beside it.
  fleetRecord.lastHauledVolumeM3 = toFiniteNumber(delivery.totalVolumeM3, 0);
  fleetRecord.deliveredVolumeM3Total =
    Math.max(0, toFiniteNumber(fleetRecord.deliveredVolumeM3Total, 0)) +
    toFiniteNumber(delivery.totalVolumeM3, 0);
  fleetRecord.lastHauledAtMs = nowMs;
  fleetRecord.lastDeliveryManifestID = String(delivery.manifestID || "");
}

function getInventoryStackQuantity(item) {
  return Math.max(
    0,
    toInt(item && (item.quantity ?? item.stacksize), 0),
  );
}

function getInventoryStackVolumeM3(item) {
  const typeRecord =
    resolveItemByTypeID(toInt(item && item.typeID, 0)) || {};
  return getInventoryStackQuantity(item) * Math.max(
    0,
    toFiniteNumber(
      item && item.volume,
      toFiniteNumber(typeRecord.volume, 0),
    ),
  );
}

function getMiningJetcanCapacityM3() {
  return Math.max(
    1_000,
    toFiniteNumber(
      config.miningNpcJetcanCapacityM3,
      DEFAULT_MINING_JETCAN_CAPACITY_M3,
    ),
  );
}

function getMiningJetcanContents(containerID) {
  return listContainerItems(null, toInt(containerID, 0), null)
    .filter((item) => getInventoryStackQuantity(item) > 0);
}

function getMiningJetcanUsedVolumeM3(containerID) {
  return getMiningJetcanContents(containerID).reduce(
    (sum, item) => sum + getInventoryStackVolumeM3(item),
    0,
  );
}

// Ore in a can that is about to stop existing. By the time the container is gone
// its ore is gone with it, so the manifest is built from the item-store rows while
// they are still there and settled as a loss rather than left outstanding.
function writeOffMiningJetcanContents(fleetRecord, containerID, reason) {
  const normalizedContainerID = toInt(containerID, 0);
  if (normalizedContainerID <= 0) {
    return null;
  }
  const lines = getMiningJetcanContents(normalizedContainerID).map((item) => {
    const typeRecord = resolveItemByTypeID(toInt(item && item.typeID, 0)) || {};
    return {
      typeID: toInt(item && item.typeID, 0),
      units: getInventoryStackQuantity(item),
      unitVolumeM3: Math.max(
        0,
        toFiniteNumber(
          item && item.volume,
          toFiniteNumber(typeRecord.volume, 0),
        ),
      ),
    };
  });
  const manifest = oreCustody.buildManifest({
    sourceEntityID: normalizedContainerID,
    sourceKind: "npc_jetcan",
    fleetID: toInt(fleetRecord && fleetRecord.fleetID, 0),
    lines,
  });
  if (manifest.totalUnits <= 0) {
    return null;
  }
  oreCustody.writeOffManifest(manifest, reason);
  return manifest;
}

// Ore leaving a hold for a jetcan. Still in custody, so the ledger does not move.
function removeNpcMiningCargoQuantity(entity, cargoItem, quantity) {
  return oreCustody.debitOre(entity, cargoItem, quantity);
}

function getMiningJetcanRecord(fleetRecord, containerID) {
  if (!fleetRecord || !fleetRecord.jetcanRecordsByID) {
    return null;
  }
  return (
    fleetRecord.jetcanRecordsByID[String(toInt(containerID, 0))] ||
    null
  );
}

function detachMiningJetcanRecord(fleetRecord, containerID) {
  const normalizedContainerID = toInt(containerID, 0);
  const record = getMiningJetcanRecord(
    fleetRecord,
    normalizedContainerID,
  );
  if (!record) {
    return null;
  }
  const minerKey = String(toInt(record.minerEntityID, 0));
  if (
    toInt(
      fleetRecord.activeJetcanIDByMinerID &&
        fleetRecord.activeJetcanIDByMinerID[minerKey],
      0,
    ) === normalizedContainerID
  ) {
    delete fleetRecord.activeJetcanIDByMinerID[minerKey];
  }
  delete fleetRecord.jetcanRecordsByID[
    String(normalizedContainerID)
  ];
  return record;
}

function createMiningJetcan(scene, fleetRecord, minerEntity, now) {
  if (
    !scene ||
    !fleetRecord ||
    !minerEntity ||
    !npcService.getControllerByEntityID(toInt(minerEntity.itemID, 0))
  ) {
    return null;
  }
  const minerScope = resolveEntityInteractionScope(minerEntity);
  if (!minerScope.valid) {
    return null;
  }
  const containerLookup = resolveItemByName("Cargo Container");
  if (
    !containerLookup ||
    !containerLookup.success ||
    !containerLookup.match
  ) {
    return null;
  }
  const ownerID = normalizePositiveInteger(
    fleetRecord.cargoOwnerID,
    normalizePositiveInteger(
      minerEntity.ownerID ??
        minerEntity.corporationID ??
        minerEntity.pilotCharacterID,
      0,
    ),
  );
  if (ownerID <= 0) {
    return null;
  }
  const direction = normalizeVector(
    minerEntity.direction,
    { x: 1, y: 0, z: 0 },
  );
  const jettisonDistanceMeters = Math.max(
    275,
    toFiniteNumber(config.miningNpcJetcanJettisonDistanceMeters, 750),
  );
  const position = {
    x: toFiniteNumber(minerEntity.position && minerEntity.position.x, 0) +
      (direction.x * jettisonDistanceMeters),
    y: toFiniteNumber(minerEntity.position && minerEntity.position.y, 0) +
      (direction.y * jettisonDistanceMeters),
    z: toFiniteNumber(minerEntity.position && minerEntity.position.z, 0) +
      (direction.z * jettisonDistanceMeters),
  };
  const corporationID = normalizePositiveInteger(
    fleetRecord.cargoCorporationID,
    normalizePositiveInteger(minerEntity.corporationID, 0),
  );
  const itemName = `${String(
    fleetRecord.jetcanNamePrefix ||
      minerEntity.itemName ||
      "Mining Fleet",
  )} Jetcan`;
  const entityScopeMetadata = buildChildEntityScopeMetadata(minerEntity);
  const createResult = createSpaceItemForOwner(
    ownerID,
    scene.systemID,
    containerLookup.match,
    {
      ...entityScopeMetadata,
      itemName,
      position,
      velocity: { x: 0, y: 0, z: 0 },
      direction,
      targetPoint: position,
      mode: "STOP",
      speedFraction: 0,
      transient: fleetRecord.cargoTransient !== false,
      createdAtMs: now,
      expiresAtMs: now + DEFAULT_MINING_JETCAN_LIFETIME_MS,
      launcherID: toInt(minerEntity.itemID, 0),
      customInfo: JSON.stringify({
        evejsLoot: {
          corporationID,
          lootRightCorpID: corporationID,
        },
        evejsNpcMining: {
          fleetID: fleetRecord.fleetID,
          minerEntityID: toInt(minerEntity.itemID, 0),
        },
      }),
    },
  );
  const containerID = toInt(
    createResult && createResult.data && createResult.data.itemID,
    0,
  );
  if (!createResult || !createResult.success || containerID <= 0) {
    return null;
  }

  const spawnResult = getSpaceRuntime().spawnDynamicInventoryEntity(
    scene.systemID,
    containerID,
    {
      broadcast: false,
      entityScopeMetadata,
    },
  );
  const containerEntity =
    spawnResult &&
    spawnResult.success &&
    spawnResult.data &&
    spawnResult.data.entity
      ? spawnResult.data.entity
      : scene.getEntityByID(containerID);
  if (
    !containerEntity ||
    !canEntitiesInteractLocally(minerEntity, containerEntity)
  ) {
    if (containerEntity) {
      getSpaceRuntime().removeDynamicEntity(scene.systemID, containerID, {
        persistSpaceState: false,
      });
    }
    removeInventoryItem(containerID, { removeContents: true });
    return null;
  }
  containerEntity.itemName = itemName;
  containerEntity.slimName = itemName;
  containerEntity.corporationID = corporationID;
  containerEntity.lootRightCorpID = corporationID;
  scene.broadcastAddBalls(
    [containerEntity],
    null,
    { freshAcquire: true },
  );
  scene.broadcastSpecialFx(
    containerEntity.itemID,
    MINING_JETTISON_EFFECT_GUID,
    {
      targetID: null,
      isOffensive: false,
      start: true,
      active: false,
      duration: -1,
      useCurrentVisibleStamp: true,
    },
    containerEntity,
  );

  const record = {
    containerID,
    minerEntityID: toInt(minerEntity.itemID, 0),
    createdAtMs: now,
    sealedAtMs: 0,
    tractorStartedAtMs: 0,
    pickupRangeReachedAtMs: 0,
    collectedAtMs: 0,
  };
  fleetRecord.jetcanRecordsByID[String(containerID)] = record;
  fleetRecord.activeJetcanIDByMinerID[
    String(record.minerEntityID)
  ] = containerID;
  fleetRecord.jetcansCreated += 1;
  log.info(
    `[MiningSupport] fleet=${fleetRecord.fleetID} ` +
    `miner=${record.minerEntityID} jettisoned can=${containerID}`,
  );
  return record;
}

function resolveActiveMiningJetcan(
  scene,
  fleetRecord,
  minerEntity,
  now,
) {
  const minerEntityID = toInt(minerEntity && minerEntity.itemID, 0);
  const activeContainerID = toInt(
    fleetRecord &&
      fleetRecord.activeJetcanIDByMinerID &&
      fleetRecord.activeJetcanIDByMinerID[String(minerEntityID)],
    0,
  );
  if (activeContainerID > 0) {
    const record = getMiningJetcanRecord(
      fleetRecord,
      activeContainerID,
    );
    const entity = scene.getEntityByID(activeContainerID);
    if (
      record &&
      entity &&
      canEntitiesInteractLocally(minerEntity, entity) &&
      record.sealedAtMs <= 0 &&
      record.tractorStartedAtMs <= 0 &&
      record.collectedAtMs <= 0
    ) {
      return record;
    }
    delete fleetRecord.activeJetcanIDByMinerID[
      String(minerEntityID)
    ];
  }
  return createMiningJetcan(scene, fleetRecord, minerEntity, now);
}

// LU: ore compression (services/mining/crewOreCompression).
function getCrewOreCompressionModule() {
  return require(path.join(__dirname, "./crewOreCompression"));
}

let crewOreCompressionService = null;
function getCrewOreCompression() {
  if (crewOreCompressionService) return crewOreCompressionService;
  const industrialCore = require(path.join(__dirname, "../../space/runtime/industrialCore"));
  const { getCompressedTypeID } = require(path.join(__dirname, "../reprocessing/reprocessingStaticData"));
  const { matchesTypeList } = require(path.join(__dirname, "../inventory/typeListAuthority"));
  // Static per module type: which types compress, and the ore list each takes.
  const compressionModuleByTypeID = new Map();
  const isCompressionModuleType = (typeID) => {
    const numericTypeID = toInt(typeID, 0);
    if (!compressionModuleByTypeID.has(numericTypeID)) {
      compressionModuleByTypeID.set(numericTypeID, getTypeEffectRecords(numericTypeID).some(
        (effectRecord) => industrialCore.isIndustrialCompressionEffectName(effectRecord && effectRecord.name),
      ));
    }
    return compressionModuleByTypeID.get(numericTypeID);
  };
  crewOreCompressionService = getCrewOreCompressionModule().createCrewOreCompression({
    getEntityByID: (scene, entityID) => (scene && scene.getEntityByID(toInt(entityID, 0))) || null,
    fleetHullIDs: (fleetRecord) => [...new Set([
      ...(fleetRecord.miningSupportEntityIDs || []),
      ...(fleetRecord.minerEntityIDs || []),
      ...(fleetRecord.haulerEntityIDs || []),
    ].map((entityID) => toInt(entityID, 0)).filter((entityID) => entityID > 0))],
    listFittedModules: (entity) => getNpcFittedModuleItems(entity),
    isModuleOnline: (moduleItem) => isModuleOnline(moduleItem),
    isCompressionModuleType,
    getTypeListID: (moduleTypeID) => industrialCore.resolveCompressionFacilityTypeListID(moduleTypeID),
    // The fitted module's live range (skills such as Fleet Compression Logistics
    // apply); industrialCore falls back to the type's own maxRange itself.
    getRangeMeters: (entity, moduleItem) => toFiniteNumber(
      industrialCore.resolveCompressionFacilityRangeMeters(entity, moduleItem, toInt(moduleItem && moduleItem.typeID, 0)), 0,
    ),
    getCompressedTypeID: (typeID) => getCompressedTypeID(typeID),
    matchesTypeList: (item, typeListID) => matchesTypeList(item, typeListID),
    getDistance: (left, right) => getSurfaceDistance(left, right),
    listOre: (entity) => [...getNpcOreCargoItems(entity)],
    convertOre: (entity, cargoItem, toTypeID, quantity) => oreCustody.convertOre(entity, cargoItem, toTypeID, quantity),
    isHoldFull: (entity, scene, fleetRecord) => isMinerHoldFullForItsRock(scene, fleetRecord, entity),
    log,
  });
  return crewOreCompressionService;
}

// LU: full when no further unit fits -- of what is in the hold, or of
// the ore the miner is mining now (its assigned rock).
function isMinerHoldFullForItsRock(scene, fleetRecord, minerEntity) {
  const fullState = getNpcMiningCargoFullState(
    minerEntity,
    toFiniteNumber(config.miningNpcMinerCargoCapacityM3, DEFAULT_MINING_MINER_CARGO_CAPACITY_M3),
  );
  if (fullState.operationallyFull) return true;
  // Only a compressing crew uses the rock rule; every other NPC mining fleet
  // keeps the hold-only check it had before compression.
  if (!fleetRecord || !fleetRecord.oreCompression) return false;
  if (!(fullState.capacityM3 > 0) || !(fullState.usedVolumeM3 > 0)) return false;
  const rockID = toInt(getFleetMinerAssignmentMap(fleetRecord)[toInt(minerEntity && minerEntity.itemID, 0)], 0);
  const rockState = rockID > 0 ? getMineableState(scene, rockID) : null;
  const rockType = rockState ? resolveItemByTypeID(toInt(rockState.yieldTypeID, 0)) : null;
  const unitVolumeM3 = toFiniteNumber(rockType && rockType.volume, 0);
  return unitVolumeM3 > 0 && fullState.freeVolumeM3 + MINING_CARGO_FULL_EPSILON_M3 < unitVolumeM3;
}

// LU: after a timed-out compression hold whose raw dump failed (crewOreCompression).
const COMPRESSION_BACKOFF_MS = 10 * 60_000;
const COMPRESSION_BACKOFF_RETRY_MS = 30_000;

function routeMinerCargoToJetcans(
  scene,
  fleetRecord,
  minerEntity,
  now,
  options = {},
) {
  if (
    !scene ||
    !fleetRecord ||
    !minerEntity ||
    !npcService.getControllerByEntityID(toInt(minerEntity.itemID, 0))
  ) {
    return 0;
  }
  // LU: a miner held for a compressor is checked every tick, so the hold ends when
  // it reaches the compressor (or times out) even if its hold no longer reads full
  // for its rock (the rock mined out on the way).
  const heldForCompressor = Boolean(
    fleetRecord.oreCompression &&
    fleetRecord.compressionHoldByMinerID &&
    fleetRecord.compressionHoldByMinerID[String(toInt(minerEntity.itemID, 0))],
  );
  const holdFull = isMinerHoldFullForItsRock(scene, fleetRecord, minerEntity);
  if (
    options.force !== true &&
    !heldForCompressor &&
    config.miningNpcJetcansRequireFullHold !== false &&
    !holdFull
  ) {
    return 0;
  }
  // LU: a miner whose raw dump failed after a compression hold timed out leaves
  // compression alone for COMPRESSION_BACKOFF_MS and retries the plain dump every
  // COMPRESSION_BACKOFF_RETRY_MS, so a failing jettison cannot loop it through
  // fresh three-minute holds and never mine again.
  const backoffKey = String(toInt(minerEntity.itemID, 0));
  const backoffs = fleetRecord.compressionBackoffByMinerID || null;
  let backoff = backoffs ? backoffs[backoffKey] || null : null;
  if (backoff && now >= backoff.untilMs) {
    delete backoffs[backoffKey];
    backoff = null;
  }
  if (backoff && options.force !== true && now < backoff.nextTryMs) {
    return 0;
  }
  let rawDumpAfterTimeout = Boolean(backoff);
  // LU: a crew with oreCompression compresses the hold first.
  if (fleetRecord.oreCompression && !backoff) {
    const verdict = getCrewOreCompression().beforeJettison(scene, fleetRecord, minerEntity, now, {
      force: options.force === true,
      // Only a full hold is worth flying to the compressor.
      mayHold: holdFull || heldForCompressor,
    });
    if (verdict.jettison !== true) {
      return 0;
    }
    rawDumpAfterTimeout = verdict.reason === "hold_timeout";
  }

  let transferredVolumeM3 = 0;
  const touchedJetcanRecords = new Set();
  const finishJettison = () => {
    for (const jetcanRecord of touchedJetcanRecords) {
      jetcanRecord.sealedAtMs = Math.max(1, toInt(now, Date.now()));
      const minerKey = String(
        toInt(jetcanRecord.minerEntityID, 0),
      );
      if (
        toInt(
          fleetRecord.activeJetcanIDByMinerID &&
            fleetRecord.activeJetcanIDByMinerID[minerKey],
          0,
        ) === toInt(jetcanRecord.containerID, 0)
      ) {
        delete fleetRecord.activeJetcanIDByMinerID[minerKey];
      }
    }
    if (rawDumpAfterTimeout) {
      if (transferredVolumeM3 > 0) {
        if (fleetRecord.compressionBackoffByMinerID) delete fleetRecord.compressionBackoffByMinerID[backoffKey];
      } else {
        const backoffEntries = fleetRecord.compressionBackoffByMinerID ||= {};
        const untilMs = backoffEntries[backoffKey] ? backoffEntries[backoffKey].untilMs : now + COMPRESSION_BACKOFF_MS;
        backoffEntries[backoffKey] = { untilMs, nextTryMs: now + COMPRESSION_BACKOFF_RETRY_MS };
      }
    }
    return transferredVolumeM3;
  };

  for (const cargoItem of [...getNpcOreCargoItems(minerEntity)]) {
    const typeID = toInt(cargoItem && cargoItem.typeID, 0);
    const typeRecord = resolveItemByTypeID(typeID) || null;
    const unitVolumeM3 = Math.max(
      MINING_CARGO_FULL_EPSILON_M3,
      toFiniteNumber(
        cargoItem && cargoItem.volume,
        toFiniteNumber(typeRecord && typeRecord.volume, 0),
      ),
    );
    let remainingQuantity = Math.max(
      0,
      toInt(cargoItem && cargoItem.quantity, 0),
    );
    while (typeRecord && remainingQuantity > 0) {
      const jetcanRecord = resolveActiveMiningJetcan(
        scene,
        fleetRecord,
        minerEntity,
        now,
      );
      if (!jetcanRecord) {
        return finishJettison();
      }
      touchedJetcanRecords.add(jetcanRecord);
      const usedVolumeM3 = getMiningJetcanUsedVolumeM3(
        jetcanRecord.containerID,
      );
      const availableVolumeM3 = Math.max(
        0,
        getMiningJetcanCapacityM3() - usedVolumeM3,
      );
      const quantityThatFits = Math.min(
        remainingQuantity,
        Math.max(0, Math.floor(availableVolumeM3 / unitVolumeM3)),
      );
      if (quantityThatFits <= 0) {
        delete fleetRecord.activeJetcanIDByMinerID[
          String(minerEntity.itemID)
        ];
        continue;
      }
      const grantResult = grantItemToOwnerLocation(
        normalizePositiveInteger(
          fleetRecord.cargoOwnerID,
          normalizePositiveInteger(minerEntity.ownerID, 0),
        ),
        jetcanRecord.containerID,
        0,
        typeRecord,
        quantityThatFits,
        { transient: fleetRecord.cargoTransient !== false },
      );
      if (!grantResult || !grantResult.success) {
        return finishJettison();
      }
      const removedQuantity = removeNpcMiningCargoQuantity(
        minerEntity,
        cargoItem,
        quantityThatFits,
      );
      if (removedQuantity <= 0) {
        return finishJettison();
      }
      remainingQuantity -= removedQuantity;
      transferredVolumeM3 += removedQuantity * unitVolumeM3;
      if (
        getMiningJetcanUsedVolumeM3(jetcanRecord.containerID) >=
        getMiningJetcanCapacityM3() - 1
      ) {
        delete fleetRecord.activeJetcanIDByMinerID[
          String(minerEntity.itemID)
        ];
      }
    }
  }
  return finishJettison();
}

function resolveTractorModule(entity, hooks = null) {
  // LU: a grid with no type dogma behind it (a unit test) names the beam
  // itself, the same way it supplies its own pseudo-sessions.
  if (hooks && typeof hooks.resolveTractorModule === "function") {
    return hooks.resolveTractorModule(entity);
  }
  return getNpcFittedModuleItems(entity)
    .filter((moduleItem) => isModuleOnline(moduleItem))
    .map((moduleItem) => ({
      moduleItem,
      effectRecord: getTypeEffectRecords(
        toInt(moduleItem && moduleItem.typeID, 0),
      ).find(
        (effectRecord) =>
          String(effectRecord && effectRecord.name || "") ===
          MINING_TRACTOR_EFFECT_NAME,
      ) || null,
    }))
    .find((entry) => entry.effectRecord) || null;
}

function removeMiningJetcan(
  scene,
  fleetRecord,
  containerID,
  options = {},
) {
  const normalizedContainerID = toInt(containerID, 0);
  detachMiningJetcanRecord(
    fleetRecord,
    normalizedContainerID,
  );
  const destroyingContents = options.removeContents !== false;
  if (destroyingContents) {
    // The ore left its miner's hold when the can was jettisoned, so it is
    // outstanding rather than delivered. Destroying the can here without saying
    // so is what left outstanding drifting upward forever. Read the rows first --
    // after removeInventoryItem there is nothing left to read.
    writeOffMiningJetcanContents(
      fleetRecord,
      normalizedContainerID,
      String(options.reason || "jetcan_destroyed"),
    );
  }
  removeInventoryItem(normalizedContainerID, {
    removeContents: destroyingContents,
  });
  const systemID = toInt(
    scene && scene.systemID,
    toInt(fleetRecord && fleetRecord.systemID, 0),
  );
  if (systemID > 0) {
    getSpaceRuntime().removeDynamicEntity(
      systemID,
      normalizedContainerID,
      {
        terminalDestructionEffectID:
          MINING_JETCAN_DESTRUCTION_EFFECT_ID,
        persistSpaceState: false,
      },
    );
  }
}

// LU: every hauler of an on-grid crew runs its own collect/deliver cycle, so
// tractor and delivery state live per hauler in `supportHaulersByID`. The old
// fleet-level fields (supportHauler*, activeTractor*, haulerOperationallyFull)
// held one hauler's state; a record that still carries only those is migrated
// here, and syncLegacySupportHaulerFields keeps them as a summary for readers
// such as LU Command's grid view.
function createSupportHaulerEntry() {
  return {
    state: "idle",
    deliveryCompleteAtMs: 0,
    arrivalDeadlineAtMs: 0,
    returnAtMs: 0,
    returnPosition: null,
    tractorCanID: 0,
    tractorModuleID: 0,
    operationallyFull: false,
    lastOversizeContainerID: 0,
    lastTractorRefusal: null,
  };
}

function ensureSupportHaulerStates(fleetRecord) {
  if (!fleetRecord) {
    return {};
  }
  if (
    fleetRecord.supportHaulersByID &&
    typeof fleetRecord.supportHaulersByID === "object"
  ) {
    return fleetRecord.supportHaulersByID;
  }
  const states = {};
  fleetRecord.supportHaulersByID = states;
  const legacyHaulerID = toInt(fleetRecord.supportHaulerEntityID, 0);
  const legacyState = String(fleetRecord.supportHaulerState || "idle");
  if (legacyHaulerID > 0 && legacyState !== "idle") {
    states[String(legacyHaulerID)] = {
      ...createSupportHaulerEntry(),
      state: legacyState,
      deliveryCompleteAtMs: toFiniteNumber(
        fleetRecord.supportHaulerDeliveryCompleteAtMs,
        0,
      ),
      arrivalDeadlineAtMs: toFiniteNumber(
        fleetRecord.supportHaulerArrivalDeadlineAtMs,
        0,
      ),
      returnAtMs: toFiniteNumber(fleetRecord.supportHaulerReturnAtMs, 0),
      returnPosition: fleetRecord.supportHaulerReturnPosition || null,
    };
  }
  const legacyTractorHaulerID = toInt(fleetRecord.activeTractorHaulerID, 0);
  const legacyTractorCanID = toInt(fleetRecord.activeTractorCanID, 0);
  if (legacyTractorHaulerID > 0 && legacyTractorCanID > 0) {
    const entry =
      states[String(legacyTractorHaulerID)] ||
      (states[String(legacyTractorHaulerID)] = createSupportHaulerEntry());
    entry.tractorCanID = legacyTractorCanID;
    entry.tractorModuleID = toInt(fleetRecord.activeTractorModuleID, 0);
    const record = getMiningJetcanRecord(fleetRecord, legacyTractorCanID);
    if (record && toInt(record.claimedByHaulerID, 0) <= 0) {
      record.claimedByHaulerID = legacyTractorHaulerID;
    }
  }
  return states;
}

function getSupportHaulerEntry(fleetRecord, haulerID) {
  const states = ensureSupportHaulerStates(fleetRecord);
  const key = String(toInt(haulerID, 0));
  if (!states[key]) {
    states[key] = createSupportHaulerEntry();
  }
  return states[key];
}

function isAnySupportHaulerBusy(fleetRecord) {
  return Object.values(ensureSupportHaulerStates(fleetRecord)).some(
    (entry) => entry && String(entry.state || "idle") !== "idle",
  );
}

// The fleet-level fields as a summary: a crew is "delivering" while any of
// its haulers is, which is what a single-hauler crew always reported.
function syncLegacySupportHaulerFields(fleetRecord) {
  if (!fleetRecord) {
    return;
  }
  const entries = Object.entries(ensureSupportHaulerStates(fleetRecord));
  const busy =
    entries.find(([, entry]) => entry && entry.state === "delivering") ||
    entries.find(([, entry]) => entry && entry.state === "returning") ||
    null;
  if (busy) {
    const [haulerKey, entry] = busy;
    fleetRecord.supportHaulerState = entry.state;
    fleetRecord.supportHaulerEntityID = toInt(haulerKey, 0);
    fleetRecord.supportHaulerDeliveryCompleteAtMs = entry.deliveryCompleteAtMs;
    fleetRecord.supportHaulerArrivalDeadlineAtMs = entry.arrivalDeadlineAtMs;
    fleetRecord.supportHaulerReturnAtMs = entry.returnAtMs;
    fleetRecord.supportHaulerReturnPosition = entry.returnPosition;
  } else {
    fleetRecord.supportHaulerState = "idle";
    fleetRecord.supportHaulerEntityID = 0;
    fleetRecord.supportHaulerDeliveryCompleteAtMs = 0;
    fleetRecord.supportHaulerArrivalDeadlineAtMs = 0;
    fleetRecord.supportHaulerReturnAtMs = 0;
    fleetRecord.supportHaulerReturnPosition = null;
  }
  const tractoring =
    entries.find(([, entry]) => entry && toInt(entry.tractorCanID, 0) > 0) ||
    null;
  fleetRecord.activeTractorCanID = tractoring
    ? toInt(tractoring[1].tractorCanID, 0)
    : 0;
  fleetRecord.activeTractorHaulerID = tractoring
    ? toInt(tractoring[0], 0)
    : 0;
  fleetRecord.activeTractorModuleID = tractoring
    ? toInt(tractoring[1].tractorModuleID, 0)
    : 0;
}

// LU item 23: the op's own cans (jetcanRecordsByID) plus the cans of members'
// own pilots it adopted (foreignCansByID). Both are claimed and tractored the
// same way; only the pickup differs (collectForeignJetcan). Kept apart so every
// op-can sweep (recall, teardown, write-off) never touches a player's can.
function listClaimableJetcanRecords(fleetRecord) {
  return [
    ...Object.values(fleetRecord && fleetRecord.jetcanRecordsByID || {}),
    ...Object.values(fleetRecord && fleetRecord.foreignCansByID || {}),
  ];
}

const FOREIGN_CAN_SCAN_MS = 5_000;
const FOREIGN_CAN_MAX_TRACKED = 25;
// A scene with no bubbles falls back to every dynamic entity; keep to this
// fleet's own grid.
const FOREIGN_CAN_MAX_RANGE_METERS = 250_000;

function discoverForeignJetcans(scene, fleetRecord, now) {
  if (
    !scene ||
    !fleetRecord ||
    typeof fleetRecord.foreignCanOwner !== "function"
  ) {
    return;
  }
  if (toFiniteNumber(fleetRecord.nextForeignCanScanAtMs, 0) > now) {
    return;
  }
  fleetRecord.nextForeignCanScanAtMs = now + FOREIGN_CAN_SCAN_MS;
  const tracked = fleetRecord.foreignCansByID || (fleetRecord.foreignCansByID = {});
  const ignored = fleetRecord.foreignCansIgnoredIDs || (fleetRecord.foreignCansIgnoredIDs = {});
  for (const [key, record] of Object.entries(tracked)) {
    if (!scene.getEntityByID(toInt(record && record.containerID, 0))) {
      releaseJetcanClaim(record);
      delete tracked[key];
    }
  }
  const crew = getFleetEntityIDs(fleetRecord)
    .map((entityID) => scene.getEntityByID(entityID))
    .filter((entity) => entity && entity.position);
  if (crew.length <= 0 || Object.keys(tracked).length >= FOREIGN_CAN_MAX_TRACKED) {
    return;
  }
  for (const entity of collectManagedFleetLocalEntities(scene, fleetRecord)) {
    const containerID = toInt(entity && entity.itemID, 0);
    const key = String(containerID);
    if (
      containerID <= 0 ||
      tracked[key] ||
      ignored[key] ||
      (fleetRecord.jetcanRecordsByID && fleetRecord.jetcanRecordsByID[key]) ||
      !entity.position
    ) {
      continue;
    }
    if (
      !crew.some(
        (member) => getSurfaceDistance(member, entity) <= FOREIGN_CAN_MAX_RANGE_METERS,
      )
    ) {
      continue;
    }
    let ownerCharacterID = 0;
    try {
      ownerCharacterID = toInt(fleetRecord.foreignCanOwner(entity), 0);
    } catch (error) {
      ownerCharacterID = 0;
    }
    if (ownerCharacterID <= 0) {
      continue;
    }
    tracked[key] = {
      containerID,
      minerEntityID: 0,
      createdAtMs: now,
      sealedAtMs: Math.max(1, toInt(now, 1)),
      tractorStartedAtMs: 0,
      pickupRangeReachedAtMs: 0,
      collectedAtMs: 0,
      foreign: true,
      ownerCharacterID,
    };
    log.info(
      `[MiningSupport] fleet=${fleetRecord.fleetID} adopted can=${containerID} ` +
      `of character=${ownerCharacterID}`,
    );
    if (Object.keys(tracked).length >= FOREIGN_CAN_MAX_TRACKED) {
      break;
    }
  }
}

// Item 23: a member pilot's own can is emptied into the collecting hauler's HOLD, the same
// can -> hold -> station path as the op's own cans. Only ore moves (the rest stays his), only what
// fits the hold, and only into a hauler that is not an issued (paid-mining) hull, whose hold has
// its own settlement. Custody makes the three steps crash-safe (miningOreCustody, item 23): a
// durable receipt before the can is touched, the hold credited as EXTERNAL ore after, and the
// receipt closed with the delivery that carries the ore (the op credits it to the pilot).
function collectForeignJetcan(scene, fleetRecord, haulerEntity, record, hooks, options = {}) {
  const containerID = toInt(record.containerID, 0);
  const key = String(containerID);
  const isOre = fleetRecord.foreignCanIsOre;
  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const release = () => {
    releaseJetcanClaim(record);
    deactivateFleetTractor(scene, fleetRecord, haulerEntity, hooks, "target");
    return false;
  };
  if (typeof isOre !== "function" || haulerEntity.corpIssuedMiningHull) {
    return release();
  }
  let availableVolumeM3 = Math.max(
    0,
    getNpcCargoCapacityM3(haulerEntity, DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3) -
      getNpcOreCargoVolume(haulerEntity),
  );
  const plan = [];
  let leftForRoom = false;
  for (const item of getMiningJetcanContents(containerID)) {
    const quantity = getInventoryStackQuantity(item);
    const typeID = toInt(item.typeID, 0);
    if (quantity <= 0 || !isOre(typeID)) {
      continue;
    }
    const typeRecord = resolveItemByTypeID(typeID) || null;
    if (!typeRecord) {
      continue;
    }
    const unitVolumeM3 = Math.max(
      MINING_CARGO_FULL_EPSILON_M3,
      toFiniteNumber(item.volume, toFiniteNumber(typeRecord.volume, 0)),
    );
    const fits = Math.min(quantity, Math.max(0, Math.floor((availableVolumeM3 + 0.001) / unitVolumeM3)));
    if (fits < quantity) {
      leftForRoom = true;
    }
    if (fits <= 0) {
      continue;
    }
    plan.push({ item, typeID, units: fits, unitVolumeM3 });
    availableVolumeM3 = Math.max(0, availableVolumeM3 - fits * unitVolumeM3);
  }
  if (plan.length <= 0) {
    const collectingEntry = getSupportHaulerEntry(fleetRecord, haulerEntity.itemID);
    if (leftForRoom) {
      collectingEntry.operationallyFull = true;
      fleetRecord.haulerOperationallyFull = true;
    } else {
      // Nothing of his that is ore: never claimed again.
      delete fleetRecord.foreignCansByID[key];
      fleetRecord.foreignCansIgnoredIDs[key] = nowMs;
    }
    return release();
  }
  fleetRecord.foreignPickupSerial = toInt(fleetRecord.foreignPickupSerial, 0) + 1;
  const receiptKey =
    `foreign-can:${toInt(fleetRecord.fleetID, 0)}:${containerID}:${nowMs}:${fleetRecord.foreignPickupSerial}`;
  const begun = oreCustody.beginExternalPickup({
    key: receiptKey,
    holdingID: toInt(haulerEntity.itemID, 0),
    characterID: toInt(record.ownerCharacterID, 0),
    corporationID: toInt(fleetRecord.cargoCorporationID, 0),
    opID: String(fleetRecord.operatorID || ""),
    canID: containerID,
    atMs: nowMs,
    lines: plan.map((entry) => ({ typeID: entry.typeID, units: entry.units })),
  });
  if (!begun || begun.success !== true) {
    log.warn(
      `[MiningSupport] fleet=${fleetRecord.fleetID} can=${containerID} not taken: ` +
      `${String(begun && begun.errorMsg || "EXTERNAL_PICKUP_REFUSED")}`,
    );
    return release();
  }
  const taken = [];
  for (const entry of plan) {
    const consumed = consumeInventoryItemQuantity(entry.item.itemID, entry.units, { removeContents: true });
    if (consumed && consumed.success === true) {
      taken.push({ typeID: entry.typeID, units: entry.units });
    }
  }
  const committed = oreCustody.commitExternalPickup(haulerEntity, receiptKey, taken);
  if (!committed || committed.success !== true) {
    // The ore left the can but the hold did not take it: the durable "pickup" receipt is the
    // record, resolved by recoverForeignCanReceipts. Never retried from the can.
    log.warn(`[MiningSupport] fleet=${fleetRecord.fleetID} can=${containerID} pickup not committed: ${receiptKey}`);
    return release();
  }
  const transferredVolumeM3 = taken.reduce((sum, line) => {
    const entry = plan.find((candidate) => candidate.typeID === line.typeID);
    return sum + line.units * (entry ? entry.unitVolumeM3 : 0);
  }, 0);
  fleetRecord.foreignCansCollected += taken.length > 0 ? 1 : 0;
  fleetRecord.jetcanVolumeTransferredM3 += transferredVolumeM3;
  deactivateFleetTractor(scene, fleetRecord, haulerEntity, hooks, "cargo");
  const collectingEntry = getSupportHaulerEntry(fleetRecord, haulerEntity.itemID);
  collectingEntry.operationallyFull =
    getNpcMiningCargoFullState(haulerEntity, DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3).operationallyFull ||
    leftForRoom;
  fleetRecord.haulerOperationallyFull = collectingEntry.operationallyFull;
  const stillOre = getMiningJetcanContents(containerID).some(
    (item) => getInventoryStackQuantity(item) > 0 && isOre(toInt(item.typeID, 0)),
  );
  if (stillOre) {
    // The rest waits for a hauler with room.
    releaseJetcanClaim(record);
    record.tractorStartedAtMs = 0;
    record.pickupRangeReachedAtMs = 0;
  } else {
    record.collectedAtMs = nowMs;
    delete fleetRecord.foreignCansByID[key];
    // Whatever is not ore stays his; this can is never taken again.
    fleetRecord.foreignCansIgnoredIDs[key] = nowMs;
    if (getMiningJetcanContents(containerID).length <= 0) {
      removeMiningJetcan(scene, fleetRecord, containerID, { removeContents: false });
    }
  }
  log.info(
    `[MiningSupport] fleet=${fleetRecord.fleetID} hauler=${toInt(haulerEntity.itemID, 0)} loaded can=${containerID} ` +
    `of character=${toInt(record.ownerCharacterID, 0)} units=${taken.reduce((sum, line) => sum + line.units, 0)} receipt=${receiptKey}`,
  );
  return true;
}

// Boot recovery (item 23): ore a restart caught between the can and the op. Called by the op that
// owns the receipts (credit is idempotent by receipt key in the op row); an op that is gone writes
// the ore off, logged with the pilot.
function foreignCanOreRemaining(canID) {
  const left = {};
  for (const item of getMiningJetcanContents(canID)) {
    const key = String(toInt(item.typeID, 0));
    left[key] = (left[key] || 0) + getInventoryStackQuantity(item);
  }
  return left;
}

function recoverForeignCanReceiptsImpl(corporationID, opID, nowMs, credit) {
  return oreCustody.recoverExternalReceipts({
    isOurs: (record) => toInt(record.corporationID, 0) === toInt(corporationID, 0) && String(record.opID) === String(opID),
    canRemaining: foreignCanOreRemaining,
    credit,
    returnToOwner: returnForeignCanOre,
    nowMs,
  });
}

// Item 23: ore a member's can gave up that the op can no longer take goes back to his hangar
// (his station, else his home station), never written off. { pending } while he has no station yet.
function returnForeignCanOre(record, lines) {
  const characterID = toInt(record && record.characterID, 0);
  let character = null;
  try {
    character = require("../character/characterState").getCharacterRecord(characterID);
  } catch (error) {
    character = null;
  }
  const stationID = toInt(character && (character.stationID || character.homeStationID), 0);
  if (characterID <= 0 || stationID <= 0) {
    return { success: false, errorMsg: "OWNER_HANGAR_UNKNOWN" };
  }
  const entries = [];
  for (const line of lines || []) {
    const itemType = resolveItemByTypeID(toInt(line.typeID, 0));
    if (!itemType) return { success: false, errorMsg: "ORE_TYPE_UNKNOWN" };
    entries.push({ itemType, quantity: toInt(line.units, 0) });
  }
  const itemStore = require(path.join(__dirname, "../inventory/itemStore"));
  // R3: keyed by the receipt, so a crash between the grant and the receipt's removal grants once.
  const receiptKey = record && record.key ? `item23-return:${record.key}` : "";
  // Item 23 follow-up (b): the receipt is durably "returned" BEFORE the grant, so a crash between
  // the durable grant and the receipt's removal can never leave a receipt that a later credit
  // would also count into the op's gross: the ore is in his hangar exactly once, never also in
  // the gross. A mark that cannot be made durable is retried (pending), never granted past.
  if (record && record.key && typeof oreCustody.markExternalReceiptReturned === "function") {
    let marked = null;
    // FU-b fix: freeze the lines being granted with the mark, so a retry (this pass or a later
    // boot) re-grants exactly them, never the receipt's full lines.
    try { marked = oreCustody.markExternalReceiptReturned(record, lines); } catch (error) { marked = null; }
    if (marked && marked.marked === false) {
      return { success: false, pending: true, errorMsg: "PLAYER_CORP_RETURN_MARK_PENDING" };
    }
  }
  const granted = receiptKey
    ? itemStore.grantItemsToOwnerLocationIdempotent(characterID, stationID, itemStore.ITEM_FLAGS.HANGAR, entries, { receiptKey })
    : itemStore.grantItemsToOwnerLocation(characterID, stationID, itemStore.ITEM_FLAGS.HANGAR, entries);
  if (granted && granted.success === true) {
    foreignReturnFailures.delete(receiptKey || `char:${characterID}`);
    return { success: true };
  }
  // R5: a grant that keeps failing is not retried forever: bounded, then logged as an alert and written off.
  const failKey = receiptKey || `char:${characterID}`;
  const failed = (foreignReturnFailures.get(failKey) || 0) + 1;
  if (failed >= FOREIGN_RETURN_MAX_ATTEMPTS) {
    foreignReturnFailures.delete(failKey);
    log.error(`[MiningNpcOperations] ALERT item23 return of his ore failed ${failed} times (${failKey}, character=${characterID}); giving up`);
    return { success: false, errorMsg: "OWNER_HANGAR_GRANT_FAILED" };
  }
  foreignReturnFailures.set(failKey, failed);
  return { success: false, pending: true };
}
const FOREIGN_RETURN_MAX_ATTEMPTS = 20;
const foreignReturnFailures = new Map();

// Receipts of ops that no longer exist can never be credited: the pilot gets the ore back.
function sweepOrphanForeignCanReceiptsImpl(isOpOpen) {
  return oreCustody.recoverExternalReceipts({
    isOurs: (record) => !isOpOpen(toInt(record.corporationID, 0), String(record.opID)),
    canRemaining: foreignCanOreRemaining,
    credit: () => ({ success: false, terminal: true, errorMsg: "OP_GONE" }),
    returnToOwner: returnForeignCanOre,
  });
}

// LU: a can is claimed by the one hauler working it, so two haulers never
// tractor the same can. The claim lives on the can's record and goes with it
// when the can is collected or detached.
function findClaimedJetcanRecord(fleetRecord, haulerID) {
  const normalizedHaulerID = toInt(haulerID, 0);
  if (normalizedHaulerID <= 0) {
    return null;
  }
  return listClaimableJetcanRecords(fleetRecord)
    .find(
      (record) =>
        record &&
        toInt(record.claimedByHaulerID, 0) === normalizedHaulerID,
    ) || null;
}

function releaseJetcanClaim(record) {
  if (!record || toInt(record.claimedByHaulerID, 0) <= 0) {
    return;
  }
  record.claimedByHaulerID = 0;
  record.pickupRangeReachedAtMs = 0;
}

function releaseHaulerJetcanClaims(fleetRecord, haulerID) {
  const normalizedHaulerID = toInt(haulerID, 0);
  for (const record of listClaimableJetcanRecords(fleetRecord)) {
    if (record && toInt(record.claimedByHaulerID, 0) === normalizedHaulerID) {
      releaseJetcanClaim(record);
    }
  }
}

function deactivateFleetTractor(
  scene,
  fleetRecord,
  haulerEntity,
  hooks,
  reason = "cargo",
) {
  // LU: each hauler holds its own tractor, so this stops the beam of the
  // hauler named, not whichever ship the fleet last recorded.
  const haulerID = toInt(haulerEntity && haulerEntity.itemID, 0);
  const entry = haulerID > 0
    ? getSupportHaulerEntry(fleetRecord, haulerID)
    : null;
  const moduleID = toInt(
    entry && entry.tractorModuleID,
    0,
  );
  if (
    scene &&
    haulerEntity &&
    moduleID > 0 &&
    npcService.getControllerByEntityID(toInt(haulerEntity.itemID, 0))
  ) {
    getNpcCombatPort(scene, hooks).deactivateGenericModule(haulerEntity,
      moduleID,
      {
        reason,
        deferUntilCycle: false,
      },
    );
  }
  if (entry) {
    entry.tractorCanID = 0;
    entry.tractorModuleID = 0;
  }
  syncLegacySupportHaulerFields(fleetRecord);
}

function collectMiningJetcan(
  scene,
  fleetRecord,
  haulerEntity,
  containerID,
  hooks,
  options = {},
) {
  const containerEntity =
    scene && scene.getEntityByID(toInt(containerID, 0));
  if (
    !scene ||
    !fleetRecord ||
    !haulerEntity ||
    !containerEntity ||
    !npcService.getControllerByEntityID(toInt(haulerEntity.itemID, 0)) ||
    !canEntitiesInteractLocally(haulerEntity, containerEntity)
  ) {
    return false;
  }
  const foreignRecord =
    fleetRecord.foreignCansByID &&
    fleetRecord.foreignCansByID[String(toInt(containerID, 0))];
  if (foreignRecord) {
    return collectForeignJetcan(
      scene,
      fleetRecord,
      haulerEntity,
      foreignRecord,
      hooks,
      options,
    );
  }
  const contents = getMiningJetcanContents(containerID);
  const cargoVolumeM3 = contents.reduce(
    (sum, item) =>
      sum + getInventoryStackVolumeM3(item),
    0,
  );
  const supportCapacityM3 = getNpcCargoCapacityM3(
    haulerEntity,
    DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3,
  );
  const supportUsedVolumeM3 = getNpcOreCargoVolume(haulerEntity);
  let availableVolumeM3 = Math.max(
    0,
    supportCapacityM3 - supportUsedVolumeM3,
  );
  const externalCollector =
    typeof fleetRecord.externalContainerCollector === "function"
      ? fleetRecord.externalContainerCollector
      : null;
  if (
    externalCollector &&
    options.force !== true &&
    cargoVolumeM3 > availableVolumeM3 + 0.001
  ) {
    // LU: a hired hauler takes a can whole or not at all; say so once
    // instead of waiting beside it in silence.
    const haulerEntry = getSupportHaulerEntry(fleetRecord, haulerEntity.itemID);
    if (haulerEntry.lastOversizeContainerID !== toInt(containerID, 0)) {
      haulerEntry.lastOversizeContainerID = toInt(containerID, 0);
      log.warn(
        `[MiningSupport] fleet=${fleetRecord.fleetID} ` +
        `hauler=${haulerEntity.itemID} cannot take can=${containerID}: ` +
        `${cargoVolumeM3.toFixed(0)} m3 > ${availableVolumeM3.toFixed(0)} m3 free`,
      );
    }
    return false;
  }
  let transferredVolumeM3 = 0;
  // LU: some of the can stayed behind for want of room in the hold (not for an
  // unknown type or a failed move), which is what makes a compression crew's
  // hauler full for its can.
  let leftForRoom = false;
  if (externalCollector) {
    const collectionNowMs = toFiniteNumber(
      options.nowMs,
      Date.now(),
    );
    if (
      toFiniteNumber(
        fleetRecord.nextExternalCollectionAttemptAtMs,
        0,
      ) > collectionNowMs
    ) {
      return false;
    }
    let collectionResult;
    try {
      collectionResult = externalCollector({
        scene,
        fleetRecord,
        haulerEntity,
        containerID: toInt(containerID, 0),
        manifestID:
          String(fleetRecord.externalManifestID || "").trim() ||
          null,
        contents,
        cargoVolumeM3,
        nowMs: collectionNowMs,
      });
    } catch (error) {
      collectionResult = {
        success: false,
        errorMsg:
          error && error.message ||
          "EXTERNAL_COLLECTION_FAILED",
      };
    }
    if (!collectionResult || collectionResult.success !== true) {
      fleetRecord.externalCollectionError = String(
        collectionResult &&
          collectionResult.errorMsg ||
          "EXTERNAL_COLLECTION_FAILED",
      );
      fleetRecord.nextExternalCollectionAttemptAtMs =
        collectionNowMs + 60_000;
      return false;
    }
    fleetRecord.externalCollectionError = null;
    fleetRecord.nextExternalCollectionAttemptAtMs = 0;
    transferredVolumeM3 = cargoVolumeM3;
  } else {
    for (const item of contents) {
      const quantity = getInventoryStackQuantity(item);
      if (quantity <= 0) {
        continue;
      }
      const typeID = toInt(item.typeID, 0);
      const typeRecord = resolveItemByTypeID(typeID) || null;
      const unitVolumeM3 = Math.max(
        MINING_CARGO_FULL_EPSILON_M3,
        toFiniteNumber(
          item.volume,
          toFiniteNumber(typeRecord && typeRecord.volume, 0),
        ),
      );
      if (!typeRecord) {
        continue;
      }
      if (availableVolumeM3 + 0.001 < unitVolumeM3) {
        leftForRoom = true;
        continue;
      }
      const quantityThatFits = Math.min(
        quantity,
        Math.max(
          0,
          Math.floor(
            (availableVolumeM3 + 0.001) /
            unitVolumeM3,
          ),
        ),
      );
      if (quantityThatFits <= 0) {
        leftForRoom = true;
        continue;
      }
      if (quantityThatFits < quantity) leftForRoom = true;
      const consumeResult = consumeInventoryItemQuantity(
        item.itemID,
        quantityThatFits,
        { removeContents: true },
      );
      if (!consumeResult || consumeResult.success !== true) {
        continue;
      }
      // The same ore changing ships. Crediting the belt again here is how a
      // fleet would appear to have mined every unit twice.
      oreCustody.creditOre(
        haulerEntity,
        typeID,
        quantityThatFits,
        { origin: ORE_ORIGIN.TRANSFER },
      );
      const stackVolumeM3 =
        quantityThatFits * unitVolumeM3;
      transferredVolumeM3 += stackVolumeM3;
      availableVolumeM3 = Math.max(
        0,
        availableVolumeM3 - stackVolumeM3,
      );
    }
  }
  // LU: fullness is the collecting hauler's own; the fleet field mirrors the
  // last hauler that tried, for older readers.
  const collectingEntry = getSupportHaulerEntry(fleetRecord, haulerEntity.itemID);
  if (transferredVolumeM3 <= 0) {
    collectingEntry.operationallyFull =
      getNpcMiningCargoFullState(
        haulerEntity,
        DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3,
      ).operationallyFull ||
      // LU: nothing of this can fits, and the hold has ore to deliver.
      Boolean(fleetRecord.oreCompression && leftForRoom && getNpcOreCargoVolume(haulerEntity) > 0);
    fleetRecord.haulerOperationallyFull = collectingEntry.operationallyFull;
    // Whatever stopped this pickup, the can is free for another hauler.
    releaseJetcanClaim(getMiningJetcanRecord(fleetRecord, containerID));
    deactivateFleetTractor(
      scene,
      fleetRecord,
      haulerEntity,
      hooks,
      "cargo_full",
    );
    return false;
  }

  deactivateFleetTractor(
    scene,
    fleetRecord,
    haulerEntity,
    hooks,
    "cargo",
  );
  const record = getMiningJetcanRecord(fleetRecord, containerID);
  const remainingContents = externalCollector
    ? []
    : getMiningJetcanContents(containerID);
  const fullyCollected = remainingContents.length <= 0;
  if (record && fullyCollected) {
    record.collectedAtMs = toFiniteNumber(
      options.nowMs,
      Date.now(),
    );
  } else if (record) {
    // LU: a partial pickup leaves the rest for whichever hauler has room.
    releaseJetcanClaim(record);
    record.tractorStartedAtMs = 0;
    record.pickupRangeReachedAtMs = 0;
    record.sealedAtMs = Math.max(
      1,
      toInt(
        record.sealedAtMs,
        toInt(options.nowMs, Date.now()),
      ),
    );
  }
  if (fullyCollected) {
    fleetRecord.jetcansCollected += 1;
  }
  fleetRecord.jetcanVolumeTransferredM3 += transferredVolumeM3;
  collectingEntry.operationallyFull =
    getNpcMiningCargoFullState(
      haulerEntity,
      DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3,
    ).operationallyFull ||
    // LU: the rest of the can did not fit, so the hold is full for it.
    Boolean(fleetRecord.oreCompression && !fullyCollected && leftForRoom);
  fleetRecord.haulerOperationallyFull = collectingEntry.operationallyFull;
  log.info(
    `[MiningSupport] fleet=${fleetRecord.fleetID} ` +
    `hauler=${toInt(haulerEntity.itemID, 0)} ` +
    `${fullyCollected ? "collected" : "partially collected"} ` +
    `can=${containerID} volumeM3=${transferredVolumeM3.toFixed(3)}`,
  );
  if (fullyCollected) {
    removeMiningJetcan(
      scene,
      fleetRecord,
      containerID,
      { removeContents: false },
    );
  }
  if (externalCollector) {
    const nowMs = toFiniteNumber(
      options.nowMs,
      Date.now(),
    );
    const ingressDurationMs = Math.max(
      250,
      toFiniteNumber(
        config.miningNpcWarpIngressDurationMs,
        DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
      ),
    );
    if (
      fleetRecord.originAnchor &&
      fleetRecord.originAnchor.position
    ) {
      npcService.runtime.warpToPoint(
        haulerEntity.itemID,
        fleetRecord.originAnchor.position,
        {
          forceImmediateStart: true,
          broadcastWarpStartToVisibleSessions: true,
          warpSender: "mining:jetcan-collect",
          visibilitySuppressMs: 250,
          ingressDurationMs,
        },
      );
    }
    fleetRecord.state = "external_hauling";
    fleetRecord.haulCompleteAtMs =
      nowMs + ingressDurationMs;
    fleetRecord.nextThinkAtMs =
      fleetRecord.haulCompleteAtMs;
  }
  return true;
}

function startOnGridHaulerDelivery(
  scene,
  fleetRecord,
  haulerEntity,
  now,
  options = {},
) {
  if (
    !scene ||
    !fleetRecord ||
    fleetRecord.onGridSupport !== true ||
    !haulerEntity ||
    !npcService.getControllerByEntityID(toInt(haulerEntity.itemID, 0)) ||
    fleetRecord.externalContainerCollector ||
    // LU: only this hauler need be idle; its crewmates keep collecting.
    String(
      getSupportHaulerEntry(fleetRecord, haulerEntity.itemID).state || "idle",
    ) !== "idle"
  ) {
    return false;
  }
  const cargoState = getNpcMiningCargoFullState(
    haulerEntity,
    DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3,
  );
  if (
    cargoState.usedVolumeM3 <= 0 ||
    (options.force !== true && !cargoState.operationallyFull)
  ) {
    return false;
  }
  if (!fleetRecord.originAnchor || !fleetRecord.originAnchor.position) {
    return false;
  }
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  const returnPosition =
    buildFleetReferencePosition(scene, fleetRecord) ||
    cloneVector(haulerEntity.position);
  // LU: a hauler leaving the grid lets go of its can and its beam, so a
  // crewmate can take the can while it is away.
  releaseHaulerJetcanClaims(fleetRecord, haulerEntity.itemID);
  deactivateFleetTractor(
    scene,
    fleetRecord,
    haulerEntity,
    options.hooks || null,
    "deliver",
  );
  npcService.runtime.warpToPoint(
    haulerEntity.itemID,
    fleetRecord.originAnchor.position,
    {
      forceImmediateStart: true,
      broadcastWarpStartToVisibleSessions: true,
      warpSender: "mining:hauler-deliver",
      visibilitySuppressMs: 250,
      ingressDurationMs,
    },
  );
  const entry = getSupportHaulerEntry(fleetRecord, haulerEntity.itemID);
  entry.state = "delivering";
  entry.returnPosition =
    cloneVector(returnPosition);
  entry.deliveryCompleteAtMs =
    toInt(now, Date.now()) +
    ingressDurationMs +
    Math.max(
      500,
      toFiniteNumber(
        config.miningNpcHaulerUnloadDurationMs,
        DEFAULT_MINING_HAULER_UNLOAD_DURATION_MS,
      ),
    );
  entry.arrivalDeadlineAtMs =
    entry.deliveryCompleteAtMs + MINING_HAUL_ARRIVAL_GRACE_MS;
  entry.returnAtMs = 0;
  entry.operationallyFull = false;
  // LU: a compression crew's timed delivery counts from this trip on, so ore a
  // delivery left aboard does not send the hauler straight back out.
  delete entry.cargoSinceMs;
  fleetRecord.haulerOperationallyFull = false;
  syncLegacySupportHaulerFields(fleetRecord);
  return true;
}

// LU: each hauler on a delivery run advances on its own. Returns the IDs of the
// haulers still away (delivering or returning), which skip collection this tick;
// the rest of the crew keeps working the cans.
function tickOnGridHaulerDeliveries(scene, fleetRecord, now) {
  const busyHaulerIDs = new Set();
  const states = ensureSupportHaulerStates(fleetRecord);
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  for (const [haulerKey, entry] of Object.entries(states)) {
    const supportHaulerState = String(
      entry && entry.state || "idle",
    );
    if (supportHaulerState === "idle") {
      continue;
    }
    const haulerID = toInt(haulerKey, 0);
    const haulerEntity = scene.getEntityByID(haulerID);
    if (!haulerEntity) {
      delete states[haulerKey];
      continue;
    }
    if (
      supportHaulerState === "delivering" &&
      now >= toFiniteNumber(
        entry.deliveryCompleteAtMs,
        0,
      )
    ) {
      if (!hasSupportHaulerReachedDropOff(fleetRecord, haulerEntity)) {
        if (
          now < toFiniteNumber(entry.arrivalDeadlineAtMs, 0)
        ) {
          busyHaulerIDs.add(haulerID);
          continue;
        }
        // Alive, but it never reached the drop-off. It goes back to the fleet
        // with its hold intact rather than being credited with a delivery it did
        // not make.
        log.warn(
          `[MiningFleet] support hauler never reached the drop-off ` +
          `fleet=${toInt(fleetRecord.fleetID, 0)} hauler=${haulerID}`,
        );
        npcService.runtime.warpToPoint(
          haulerEntity.itemID,
          entry.returnPosition ||
            buildFleetReferencePosition(scene, fleetRecord),
          {
            forceImmediateStart: true,
            broadcastWarpStartToVisibleSessions: true,
            warpSender: "mining:hauler-return",
            visibilitySuppressMs: 250,
            ingressDurationMs,
          },
        );
        entry.state = "returning";
        entry.returnAtMs = now + ingressDurationMs;
        busyHaulerIDs.add(haulerID);
        continue;
      }
      sealAndDeliverNpcOreHold(fleetRecord, haulerEntity, {
        nowMs: now,
        sourceKind: "support_hauler",
        destinationID: toInt(
          fleetRecord.originAnchor && fleetRecord.originAnchor.stationID,
          0,
        ),
        trigger: "support_unload_arrival",
      });
      fleetRecord.supportDeliveryCount =
        Math.max(0, toInt(fleetRecord.supportDeliveryCount, 0)) + 1;
      npcService.runtime.warpToPoint(
        haulerEntity.itemID,
        entry.returnPosition ||
          buildFleetReferencePosition(scene, fleetRecord),
        {
          forceImmediateStart: true,
          broadcastWarpStartToVisibleSessions: true,
          warpSender: "mining:hauler-return",
          visibilitySuppressMs: 250,
          ingressDurationMs,
        },
      );
      entry.state = "returning";
      entry.returnAtMs =
        now + ingressDurationMs;
      busyHaulerIDs.add(haulerID);
      continue;
    }
    if (
      supportHaulerState === "returning" &&
      now >= toFiniteNumber(entry.returnAtMs, 0)
    ) {
      entry.state = "idle";
      entry.deliveryCompleteAtMs = 0;
      entry.arrivalDeadlineAtMs = 0;
      entry.returnAtMs = 0;
      entry.returnPosition = null;
      continue;
    }
    busyHaulerIDs.add(haulerID);
  }
  syncLegacySupportHaulerFields(fleetRecord);
  return busyHaulerIDs;
}

/// LU: haulers the employer flies from LU Command (crewShipOrders). Each one
// with an order flies it and leaves the cans to the others until told to
// resume. Returns the IDs of those haulers.
function runHaulerShipOrders(scene, fleetRecord, hooks) {
  const flown = new Set();
  if (!crewShipOrders.hasShipOrders(fleetRecord)) {
    return flown;
  }
  const ops = {
    stopLasers: (entity) => {
      if (
        toInt(
          getSupportHaulerEntry(fleetRecord, entity.itemID).tractorCanID,
          0,
        ) > 0
      ) {
        deactivateFleetTractor(scene, fleetRecord, entity, hooks, "ship_order");
      }
    },
    holdController: (entity) => {
      const controller = npcService.getControllerByEntityID(entity.itemID);
      if (controller && (controller.manualOrder || controller.nextThinkAtMs !== Number.MAX_SAFE_INTEGER)) {
        controller.manualOrder = null;
        controller.nextThinkAtMs = Number.MAX_SAFE_INTEGER;
      }
    },
  };
  for (const haulerID of fleetRecord.haulerEntityIDs || []) {
    const order = crewShipOrders.getShipOrder(fleetRecord, haulerID);
    if (!order) continue;
    const entity = scene.getEntityByID(haulerID);
    if (!entity) continue;
    if (
      entity.mode === "WARP" ||
      crewShipOrders.runShipOrder(scene, fleetRecord, entity, order, ops)
    ) {
      flown.add(toInt(haulerID, 0));
    }
  }
  return flown;
}

// The haulers that may work cans this tick: on grid, out of warp, under
// control, not away on a delivery and not flying an LU Command order.
function resolveCollectingHaulerEntities(
  scene,
  fleetRecord,
  unavailableHaulerIDs,
) {
  return (fleetRecord.haulerEntityIDs || [])
    .map((entityID) => scene.getEntityByID(entityID))
    .filter(
      (entity) =>
        entity &&
        !unavailableHaulerIDs.has(toInt(entity.itemID, 0)) &&
        entity.mode !== "WARP" &&
        npcService.getControllerByEntityID(
          toInt(entity.itemID, 0),
        ),
    );
}

// LU: a claim lasts only while its hauler is free to work it. A claimant that
// died, warped, left on a delivery or took a ship order frees its can for the
// rest of the crew, and its beam is stopped.
function sweepStaleJetcanClaims(scene, fleetRecord, collectingHaulerIDs, hooks) {
  for (const record of listClaimableJetcanRecords(fleetRecord)) {
    const claimantID = toInt(record && record.claimedByHaulerID, 0);
    if (claimantID <= 0 || collectingHaulerIDs.has(claimantID)) {
      continue;
    }
    releaseJetcanClaim(record);
  }
  for (const [haulerKey, entry] of Object.entries(ensureSupportHaulerStates(fleetRecord))) {
    const haulerID = toInt(haulerKey, 0);
    if (
      !entry ||
      toInt(entry.tractorCanID, 0) <= 0 ||
      collectingHaulerIDs.has(haulerID)
    ) {
      continue;
    }
    const haulerEntity = scene.getEntityByID(haulerID);
    if (haulerEntity) {
      deactivateFleetTractor(scene, fleetRecord, haulerEntity, hooks, "target");
    } else {
      entry.tractorCanID = 0;
      entry.tractorModuleID = 0;
    }
  }
}

function processOnGridMiningSupport(
  scene,
  fleetRecord,
  now,
  hooks,
) {
  if (
    !scene ||
    !fleetRecord ||
    fleetRecord.onGridSupport !== true
  ) {
    return;
  }
  for (const minerEntityID of fleetRecord.minerEntityIDs) {
    const minerEntity = scene.getEntityByID(minerEntityID);
    if (minerEntity) {
      routeMinerCargoToJetcans(
        scene,
        fleetRecord,
        minerEntity,
        now,
      );
    }
  }
  // LU: one hauler away on a delivery used to stop the whole crew collecting,
  // and cans piled up behind it. Only the haulers away sit this tick out.
  const awayHaulerIDs = tickOnGridHaulerDeliveries(scene, fleetRecord, now);

  const flownHaulerIDs = runHaulerShipOrders(scene, fleetRecord, hooks);
  let haulerEntities = resolveCollectingHaulerEntities(
    scene,
    fleetRecord,
    new Set([...awayHaulerIDs, ...flownHaulerIDs]),
  );
  // The legacy external collector (a hired hauler fetching a player's can)
  // stays a one-hauler job.
  if (fleetRecord.externalContainerCollector) {
    haulerEntities = haulerEntities.slice(0, 1);
  }
  discoverForeignJetcans(scene, fleetRecord, now);
  sweepStaleJetcanClaims(
    scene,
    fleetRecord,
    new Set(haulerEntities.map((entity) => toInt(entity.itemID, 0))),
    hooks,
  );
  for (const haulerEntity of haulerEntities) {
    processOnGridSupportHauler(
      scene,
      fleetRecord,
      haulerEntity,
      now,
      hooks,
    );
  }
  syncLegacySupportHaulerFields(fleetRecord);
}

// LU: a hauler that has carried ore for haulerDeliverAfterMs and is
// not pulling a can takes it home.
function isCompressedHaulDue(fleetRecord, haulerEntity, haulerEntry, now) {
  if (getNpcOreCargoVolume(haulerEntity) <= 0) {
    delete haulerEntry.cargoSinceMs;
    return false;
  }
  if (!(toFiniteNumber(haulerEntry.cargoSinceMs, 0) > 0)) {
    haulerEntry.cargoSinceMs = now;
    return false;
  }
  if (toInt(haulerEntry.tractorCanID, 0) > 0) return false;
  return now - haulerEntry.cargoSinceMs >= fleetRecord.oreCompression.haulerDeliverAfterMs;
}

function processOnGridSupportHauler(
  scene,
  fleetRecord,
  haulerEntity,
  now,
  hooks,
) {
  const haulerID = toInt(haulerEntity.itemID, 0);
  const haulerEntry = getSupportHaulerEntry(fleetRecord, haulerID);
  // LU: compressed cans fill a hauler's hold very slowly; deliver on time too.
  if (
    fleetRecord.oreCompression &&
    isCompressedHaulDue(fleetRecord, haulerEntity, haulerEntry, now) &&
    startOnGridHaulerDelivery(scene, fleetRecord, haulerEntity, now, { force: true, hooks })
  ) {
    return;
  }
  if (
    (
      getNpcMiningCargoFullState(
        haulerEntity,
        DEFAULT_MINING_HAULER_CARGO_CAPACITY_M3,
      ).operationallyFull ||
      // LU: the last pickup could not fit any more of its can.
      haulerEntry.operationallyFull === true
    ) &&
    startOnGridHaulerDelivery(
      scene,
      fleetRecord,
      haulerEntity,
      now,
      { hooks, force: haulerEntry.operationallyFull === true },
    )
  ) {
    return;
  }

  const tractorModule = resolveTractorModule(haulerEntity, hooks);
  if (!tractorModule) {
    // A hauler with no beam would only hold a can the others could take.
    releaseHaulerJetcanClaims(fleetRecord, haulerID);
    return;
  }

  // LU: keep the can this hauler already claimed; otherwise claim the nearest
  // sealed can nobody else is working.
  let activeRecord = findClaimedJetcanRecord(fleetRecord, haulerID);
  let activeContainerID = toInt(
    activeRecord && activeRecord.containerID,
    0,
  );
  let activeContainer =
    activeContainerID > 0
      ? scene.getEntityByID(activeContainerID)
      : null;
  if (
    !activeRecord ||
    activeRecord.sealedAtMs <= 0 ||
    activeRecord.collectedAtMs > 0 ||
    !activeContainer ||
    !canEntitiesInteractLocally(haulerEntity, activeContainer)
  ) {
    releaseJetcanClaim(activeRecord);
    deactivateFleetTractor(
      scene,
      fleetRecord,
      haulerEntity,
      hooks,
      "target",
    );
    activeRecord = listClaimableJetcanRecords(fleetRecord)
      .filter((record) => {
        if (
          !record ||
          record.sealedAtMs <= 0 ||
          record.collectedAtMs > 0 ||
          toInt(record.claimedByHaulerID, 0) > 0 ||
          // LU item 23: a member's own can goes into a hold with no paid-mining settlement.
          (record.foreign === true && haulerEntity.corpIssuedMiningHull)
        ) {
          return false;
        }
        const container = scene.getEntityByID(record.containerID);
        return Boolean(
          container &&
          canEntitiesInteractLocally(haulerEntity, container),
        );
      })
      .map((record) => ({
        record,
        distanceMeters: getSurfaceDistance(
          haulerEntity,
          scene.getEntityByID(record.containerID),
        ),
      }))
      .sort(
        (left, right) =>
          left.distanceMeters - right.distanceMeters ||
          left.record.containerID - right.record.containerID,
      )
      .map((candidate) => candidate.record)[0] || null;
    activeContainerID = toInt(
      activeRecord && activeRecord.containerID,
      0,
    );
    activeContainer =
      activeContainerID > 0
        ? scene.getEntityByID(activeContainerID)
        : null;
    if (activeRecord && activeContainer) {
      activeRecord.claimedByHaulerID = haulerID;
      activeRecord.pickupRangeReachedAtMs = 0;
    }
  }
  if (!activeRecord || !activeContainer) {
    return;
  }

  const activationRangeMeters = Math.max(
    1_000,
    toFiniteNumber(
      config.miningNpcSupportTractorActivationRangeMeters,
      19_000,
    ),
  );
  if (
    getSurfaceDistance(haulerEntity, activeContainer) >
    activationRangeMeters
  ) {
    syncMiningApproachOrder(
      scene,
      haulerEntity,
      activeContainer,
      2_000,
    );
    return;
  }
  if (
    toInt(haulerEntry.tractorCanID, 0) !==
    activeContainerID
  ) {
    // LU: the cans of a crew hauling for a player belong to that player, and a
    // tractor beam refuses a can its pilot has no loot right to. The hauler
    // takes them on its employer's rights (moduleRuntimeCallbacks.js).
    // LU item 23: a member's own can is pulled on that member's rights.
    const actingForCharacterID = activeRecord.foreign === true
      ? normalizePositiveInteger(activeRecord.ownerCharacterID, 0)
      : normalizePositiveInteger(fleetRecord.cargoOwnerID, 0);
    if (actingForCharacterID > 0) {
      haulerEntity.lootRightsActingFor = {
        characterID: actingForCharacterID,
        corporationID: normalizePositiveInteger(fleetRecord.cargoCorporationID, 0),
      };
    }
    const activationResult = getNpcCombatPort(scene, hooks).activateGenericModule(haulerEntity,
      tractorModule.moduleItem,
      tractorModule.effectRecord.name,
      { targetID: activeContainerID },
    );
    if (!activationResult || activationResult.success !== true) {
      // LU: a refused tractor left the hauler parked by the can with no trace.
      const refusal = String(activationResult && activationResult.errorMsg || "NO_RESULT");
      if (haulerEntry.lastTractorRefusal !== refusal) {
        haulerEntry.lastTractorRefusal = refusal;
        log.warn(
          `[MiningSupport] fleet=${fleetRecord.fleetID} ` +
          `hauler=${haulerEntity.itemID} tractor refused ` +
          `target=${activeContainerID}: ${refusal}`,
        );
      }
      // Do not hold a can this hauler cannot pull; a crewmate may.
      releaseJetcanClaim(activeRecord);
      return;
    }
    haulerEntry.lastTractorRefusal = null;
    haulerEntry.tractorCanID = activeContainerID;
    haulerEntry.tractorModuleID = toInt(
      tractorModule.moduleItem.itemID,
      0,
    );
    activeRecord.tractorStartedAtMs = now;
    delete fleetRecord.activeJetcanIDByMinerID[
      String(activeRecord.minerEntityID)
    ];
    log.info(
      `[MiningSupport] fleet=${fleetRecord.fleetID} ` +
      `hauler=${haulerEntity.itemID} ` +
      `tractor module=${tractorModule.moduleItem.itemID} ` +
      `target=${activeContainerID}`,
    );
  }

  const pickupRangeMeters = Math.max(
    500,
    toFiniteNumber(
      config.miningNpcSupportPickupRangeMeters,
      DEFAULT_MINING_SUPPORT_PICKUP_RANGE_METERS,
    ),
  );
  if (
    getSurfaceDistance(haulerEntity, activeContainer) >
    pickupRangeMeters
  ) {
    activeRecord.pickupRangeReachedAtMs = 0;
    return;
  }
  if (activeRecord.pickupRangeReachedAtMs <= 0) {
    activeRecord.pickupRangeReachedAtMs = now;
    return;
  }
  const settleMs = Math.max(
    1_000,
    toFiniteNumber(
      config.miningNpcSupportPickupSettleMs,
      DEFAULT_MINING_SUPPORT_PICKUP_SETTLE_MS,
    ),
  );
  if (now - activeRecord.pickupRangeReachedAtMs < settleMs) {
    return;
  }
  collectMiningJetcan(
    scene,
    fleetRecord,
    haulerEntity,
    activeContainerID,
    hooks,
    { nowMs: now },
  );
  if (haulerEntry.operationallyFull === true) {
    startOnGridHaulerDelivery(
      scene,
      fleetRecord,
      haulerEntity,
      now,
      // LU: full for its can even with a sliver of room left.
      { hooks, force: true },
    );
  }
}

function applyMiningFleetCommandBurstAffinity(
  fleetRecord,
  scene = null,
) {
  if (!fleetRecord) {
    return 0;
  }
  let activeScene = scene;
  if (!activeScene) {
    const runtime = getSpaceRuntime();
    activeScene =
      runtime.scenes instanceof Map
        ? runtime.scenes.get(
            toInt(fleetRecord.systemID, 0),
          ) || null
        : null;
  }
  const affinityGroupID =
    MINING_FLEET_COMMAND_BURST_AFFINITY_BASE +
    Math.max(1, toInt(fleetRecord.fleetID, 1));
  fleetRecord.commandBurstAffinityGroupID =
    affinityGroupID;
  let assignedCount = 0;
  for (const entityID of [
    ...(Array.isArray(fleetRecord.minerEntityIDs)
      ? fleetRecord.minerEntityIDs
      : []),
    ...(Array.isArray(fleetRecord.haulerEntityIDs)
      ? fleetRecord.haulerEntityIDs
      : []),
  ]) {
    const entity =
      activeScene &&
      typeof activeScene.getEntityByID === "function"
        ? activeScene.getEntityByID(entityID)
        : null;
    if (!entity) {
      continue;
    }
    entity.commandBurstAffinityGroupID =
      affinityGroupID;
    entity.remoteRepairBurstAffinityGroupID =
      affinityGroupID;
    assignedCount += 1;
  }
  return assignedCount;
}

function createMiningFleetRecord(options = {}) {
  const minerEntityIDs = (Array.isArray(options.minerEntityIDs) ? options.minerEntityIDs : [])
    .map((value) => normalizePositiveInteger(value, null))
    .filter(Boolean);
  const miningWorkerEntityIDs = (
    Array.isArray(options.miningWorkerEntityIDs)
      ? options.miningWorkerEntityIDs
      : minerEntityIDs
  )
    .map((value) => normalizePositiveInteger(value, null))
    .filter(
      (entityID) =>
        entityID && minerEntityIDs.includes(entityID),
    );
  const miningSupportEntityIDs = (
    Array.isArray(options.miningSupportEntityIDs)
      ? options.miningSupportEntityIDs
      : []
  )
    .map((value) => normalizePositiveInteger(value, null))
    .filter(
      (entityID) =>
        entityID && minerEntityIDs.includes(entityID),
    );
  const haulerEntityIDs = (Array.isArray(options.haulerEntityIDs) ? options.haulerEntityIDs : [])
    .map((value) => normalizePositiveInteger(value, null))
    .filter(Boolean);
  const combatEntityIDs = (
    Array.isArray(options.combatEntityIDs)
      ? options.combatEntityIDs
      : []
  )
    .map((value) => normalizePositiveInteger(value, null))
    .filter(
      (entityID) =>
        entityID && minerEntityIDs.includes(entityID),
    );
  const responseEntityIDs = (Array.isArray(options.responseEntityIDs) ? options.responseEntityIDs : [])
    .map((value) => normalizePositiveInteger(value, null))
    .filter(Boolean);
  const createdAtMs = Math.max(0, toInt(options.createdAtMs, Date.now()));
  const fleetRecord = {
    fleetID: nextMiningFleetID++,
    yieldTypeIDs: (options.yieldTypeIDs || []).map(Number),
    resourceEntityIDs: (options.resourceEntityIDs || []).map(Number),
    spreadOut: options.spreadOut === true,
    source: String(options.source || "gm"),
    operatorKind:
      String(options.operatorKind || "").trim() || null,
    operatorID:
      String(options.operatorID || "").trim() || null,
    threatDoctrine: normalizeManagedThreatDoctrine(
      options.threatDoctrine,
    ),
    physicalShipLimit: Math.max(
      0,
      toInt(options.physicalShipLimit, 0),
    ),
    cargoOwnerID: normalizePositiveInteger(options.cargoOwnerID, 0),
    cargoCorporationID: normalizePositiveInteger(
      options.cargoCorporationID,
      0,
    ),
    cargoTransient: options.cargoTransient !== false,
    // LU: compress ore before jettison; null when off.
    oreCompression: getCrewOreCompressionModule().normalizeOreCompressionOptions(options.oreCompression),
    jetcanNamePrefix: String(options.jetcanNamePrefix || "").trim() || null,
    externalContainerCollector:
      typeof options.externalContainerCollector === "function"
        ? options.externalContainerCollector
        : null,
    externalManifestID:
      String(options.externalManifestID || "").trim() || null,
    externalCollectionError: null,
    nextExternalCollectionAttemptAtMs: 0,
    onManagedFleetDestroyed:
      typeof options.onManagedFleetDestroyed === "function"
        ? options.onManagedFleetDestroyed
        : null,
    onManagedDroneStockChanged:
      typeof options.onManagedDroneStockChanged === "function"
        ? options.onManagedDroneStockChanged
        : null,
    // LU: where this fleet's delivered ore goes instead of economy stock.
    onOreDelivered:
      typeof options.onOreDelivered === "function"
        ? options.onOreDelivered
        : null,
    // LU: told about each batch of ore this fleet's miners take from a rock.
    onOreMined:
      typeof options.onOreMined === "function"
        ? options.onOreMined
        : null,
    // LU item 23: a corp op's haulers also collect the cans its members' own
    // pilots jettisoned. foreignCanOwner(entity) names the character whose can
    // it is (0 = not ours to take); foreignCanIsOre(typeID) says which of it is ore.
    foreignCanOwner:
      typeof options.foreignCanOwner === "function"
        ? options.foreignCanOwner
        : null,
    foreignCanIsOre:
      typeof options.foreignCanIsOre === "function"
        ? options.foreignCanIsOre
        : null,
    foreignCansByID: {},
    foreignCansIgnoredIDs: {},
    foreignCansCollected: 0,
    nextForeignCanScanAtMs: 0,
    managedResourcesReleased: false,
    startupKey: String(options.startupKey || "").trim() || null,
    createdByCharacterID: normalizePositiveInteger(options.createdByCharacterID, 0),
    systemID: normalizePositiveInteger(options.systemID, 0),
    sceneKey: String(options.sceneKey || "").trim() || null,
    sceneKind: String(options.sceneKind || "").trim() || null,
    instanceID: normalizePositiveInteger(options.instanceID, 0),
    targetShipID: normalizePositiveInteger(options.targetShipID, 0),
    minerEntityIDs,
    // Support hulls remain in minerEntityIDs so all legacy fleet lifecycle
    // code still sees them. These subsets preserve each managed crew role.
    miningWorkerEntityIDs,
    miningSupportEntityIDs,
    supportEntityIDs: miningSupportEntityIDs,
    haulerEntityIDs,
    // Escort wings. Combat hulls also appear in minerEntityIDs so legacy
    // lifecycle enumeration sees them; this subset is what escort behavior
    // drives.
    combatEntityIDs,
    fleetKind: String(options.fleetKind || "mining"),
    responseEntityIDs,
    managedRoster: (
      Array.isArray(options.managedRoster)
        ? options.managedRoster
        : []
    )
      .map((entry) => ({
        memberID:
          String(entry && entry.memberID || "").trim() ||
          null,
        index: Math.max(
          0,
          toInt(entry && entry.index, 0),
        ),
        entityID: normalizePositiveInteger(
          entry && entry.entityID,
          0,
        ),
        role:
          String(entry && entry.role || "").trim() ||
          null,
        profileID:
          String(entry && entry.profileID || "").trim() ||
          null,
        pilotIdentity:
          entry &&
          entry.pilotIdentity &&
          typeof entry.pilotIdentity === "object"
            ? { ...entry.pilotIdentity }
            : null,
        livingUniverseActorID:
          String(
            entry && entry.livingUniverseActorID || "",
          ).trim() || null,
      }))
      .filter((entry) => entry.entityID > 0),
    resourceKind: normalizeMiningResourceKind(options.resourceKind, null),
    spawnSelectionName: options.spawnSelectionName ? String(options.spawnSelectionName) : null,
    haulerSelectionName: options.haulerSelectionName ? String(options.haulerSelectionName) : null,
    responseSelectionName: options.responseSelectionName ? String(options.responseSelectionName) : null,
    originAnchor: options.originAnchor || null,
    activeAsteroidID: normalizePositiveInteger(options.activeAsteroidID, 0),
    assignedAsteroidIDsByMinerID:
      options.assignedAsteroidIDsByMinerID &&
      typeof options.assignedAsteroidIDsByMinerID === "object"
        ? { ...options.assignedAsteroidIDsByMinerID }
        : {},
    state: String(options.state || "mining"),
    createdAtMs,
    expiresAtMs: Math.max(
      0,
      toInt(options.expiresAtMs, createdAtMs + MINING_FLEET_LIFETIME_MS),
    ),
    departDespawnAtMs: 0,
    nextThinkAtMs: 0,
    haulCompleteAtMs: 0,
    haulArrivalDeadlineAtMs: 0,
    haulerReturnAtMs: 0,
    haulerNextArrivalAtMs: Math.max(
      0,
      toInt(
        options.haulerNextArrivalAtMs,
        haulerEntityIDs.length > 0
          ? createdAtMs + getHaulerInitialDelayMs()
          : 0,
      ),
    ),
    resumeAtMs: 0,
    // Set only while a crew is flying clear of the station it undocked from,
    // and consumed by the fleet tick that warps it to the job.
    pendingDeparture: null,
    retreatSitePosition: null,
    retreatWarpPendingEntityIDs: [],
    nextRetreatWarpRetryAtMs: 0,
    lastRetreatWarpErrors: [],
    managedSiteReturnAtMs: 0,
    responseDespawnAtMs: 0,
    responseRetreating: options.responseRetreating === true,
    lastHauledVolumeM3: 0,
    lastHauledAtMs: 0,
    // What this crew has actually brought back, by ore type and in total. The
    // volume figures beside them are m3; these are units, which is what an
    // asteroid is depleted in and therefore the only side of the arithmetic that
    // can be checked against the belt.
    deliveredUnitsByTypeID: {},
    deliveredUnitsTotal: 0,
    deliveredVolumeM3Total: 0,
    lastDeliveryManifestID: "",
    lastAggressorID: normalizePositiveInteger(options.lastAggressorID, 0),
    lastAggressionProactive: options.lastAggressionProactive === true,
    lastAggressedAtMs: Math.max(0, toInt(options.lastAggressedAtMs, 0)),
    lastProcessedAggressionAtMs: Math.max(0, toInt(options.lastProcessedAggressionAtMs, 0)),
    lastResponseAtMs: Math.max(0, toInt(options.lastResponseAtMs, 0)),
    responseTargetID: normalizePositiveInteger(options.responseTargetID, 0),
    responseStandingClass: String(options.responseStandingClass || "").trim() || null,
    responseStandingValue: toFiniteNumber(options.responseStandingValue, 0),
    onGridSupport: options.onGridSupport === true,
    jetcanRecordsByID: {},
    activeJetcanIDByMinerID: {},
    activeTractorCanID: 0,
    activeTractorHaulerID: 0,
    activeTractorModuleID: 0,
    supportHaulerState: "idle",
    supportHaulerEntityID: 0,
    supportHaulerDeliveryCompleteAtMs: 0,
    supportHaulerArrivalDeadlineAtMs: 0,
    supportHaulerReturnAtMs: 0,
    supportHaulerReturnPosition: null,
    supportDeliveryCount: 0,
    haulerOperationallyFull: false,
    defensiveDroneFlightIDsByControllerID: {},
    defenseDroneLossDetected: false,
    defenseDecision: null,
    managedThreatScanCount: 0,
    lastManagedThreatScanAtMs: -1,
    lastManagedThreatScanCandidateCount: 0,
    lastManagedThreatScanResult: null,
    jetcansCreated: 0,
    jetcansCollected: 0,
    jetcanVolumeTransferredM3: 0,
  };
  fleetRecord.memberBindings = fleetRecord.managedRoster;
  applyMiningFleetCommandBurstAffinity(
    fleetRecord,
    options.scene || null,
  );
  miningFleetStateByID.set(fleetRecord.fleetID, fleetRecord);
  if (fleetRecord.onOreMined) {
    oreMinedSinkFleetsByID.set(fleetRecord.fleetID, fleetRecord);
  }
  return fleetRecord;
}

function registerAmbientMiningFleet(options = {}) {
  const systemID = normalizePositiveInteger(options.systemID, 0);
  const minerEntityIDs = (Array.isArray(options.minerEntityIDs)
    ? options.minerEntityIDs
    : [])
    .map((value) => normalizePositiveInteger(value, 0))
    .filter(
      (entityID) =>
        entityID > 0 && npcService.getControllerByEntityID(entityID),
    );
  const haulerEntityIDs = (Array.isArray(options.haulerEntityIDs)
    ? options.haulerEntityIDs
    : [])
    .map((value) => normalizePositiveInteger(value, 0))
    .filter(
      (entityID) =>
        entityID > 0 && npcService.getControllerByEntityID(entityID),
    );
  if (!systemID || minerEntityIDs.length <= 0) {
    return {
      success: false,
      errorMsg: "MINING_FLEET_ENTITIES_REQUIRED",
    };
  }
  for (const entityID of minerEntityIDs) {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "orbit",
      orbitDistanceMeters: 1_200,
      followRangeMeters: 800,
      idleAnchorOrbit: false,
      issueStopOrder: false,
      clearCombatPreference: true,
    });
  }
  for (const entityID of haulerEntityIDs) {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "orbit",
      orbitDistanceMeters: 3_500,
      followRangeMeters: 1_500,
      idleAnchorOrbit: false,
      issueStopOrder: false,
      clearCombatPreference: true,
    });
  }
  const fleetRecord = createMiningFleetRecord({
    ...options,
    source: String(options.source || "ambient"),
    systemID,
    minerEntityIDs,
    haulerEntityIDs,
    responseEntityIDs: [],
    state: "mining",
  });
  return {
    success: true,
    data: fleetRecord,
  };
}

function getMiningFleetsForSystem(systemID) {
  const normalizedSystemID = normalizePositiveInteger(systemID, 0);
  const fleets = [];
  for (const fleetRecord of miningFleetStateByID.values()) {
    if (normalizePositiveInteger(fleetRecord && fleetRecord.systemID, 0) === normalizedSystemID) {
      fleets.push(fleetRecord);
    }
  }
  return fleets;
}

function getMiningFleetsForScene(scene) {
  const systemID = normalizePositiveInteger(scene && scene.systemID, 0);
  const sceneDescriptor = scene && scene.sceneDescriptor || {};
  const sceneKey = String(
    scene && scene.sceneKey || sceneDescriptor.sceneKey || "",
  ).trim();
  const sceneKind = String(
    scene && scene.sceneKind || sceneDescriptor.sceneKind || "solarSystem",
  ).trim();
  return getMiningFleetsForSystem(systemID).filter((fleetRecord) => {
    const fleetSceneKey = String(fleetRecord && fleetRecord.sceneKey || "").trim();
    if (fleetSceneKey) {
      return Boolean(sceneKey && fleetSceneKey === sceneKey);
    }
    // Pre-scene-key records are ordinary-space compatibility state only. They
    // must never be adopted by an isolated scene that shares the numeric host.
    return sceneKind !== "abyssal";
  });
}

function releaseManagedFleetResources(fleetRecord, reason) {
  if (
    !fleetRecord ||
    fleetRecord.managedResourcesReleased === true
  ) {
    return false;
  }
  fleetRecord.managedResourcesReleased = true;
  if (
    typeof fleetRecord.onManagedFleetDestroyed !== "function"
  ) {
    return false;
  }
  try {
    fleetRecord.onManagedFleetDestroyed({
      fleetID: fleetRecord.fleetID,
      operatorKind: fleetRecord.operatorKind,
      operatorID: fleetRecord.operatorID,
      reason: String(reason || "removed"),
    });
  } catch (error) {
    log.error(
      `[MiningFleet] managed cleanup callback failed fleet=${fleetRecord.fleetID}: ` +
      String(error && error.message || error),
    );
  }
  return true;
}

function cleanupMiningFleetRuntimeResources(
  scene,
  fleetRecord,
  options = {},
) {
  if (!fleetRecord) {
    return {
      burstCount: 0,
      droneFlightCount: 0,
      supportRemovedCount: 0,
    };
  }
  const reason = String(options.reason || "fleet_cleanup");
  const activeScene = resolveFleetScene(scene, fleetRecord);
  const burstCount = deactivateMiningSupportBursts(
    activeScene,
    fleetRecord,
    options.hooks || null,
    reason,
  );
  recallFleetMiningDrones(activeScene, fleetRecord, options.reason || "cleanup");
  const droneFlightCount = recallManagedFleetDefensiveDrones(
    activeScene,
    fleetRecord,
    reason,
  );
  // An escort wing's drones are entities, not a recallable flight. A wing torn
  // down with drones out would leave them on the grid with nothing flying them.
  const escortDroneCount = despawnEscortDrones(activeScene, fleetRecord);
  const supportResult = cleanupMiningFleetSupport(
    activeScene,
    fleetRecord.fleetID,
    {
      hooks: options.hooks || null,
      unregister: false,
      reason,
    },
  );
  return {
    burstCount,
    droneFlightCount,
    escortDroneCount,
    supportRemovedCount: Math.max(
      0,
      toInt(
        supportResult &&
          supportResult.data &&
          supportResult.data.removedCount,
        0,
      ),
    ),
  };
}

// Every ship the fleet believes it still has. Captured before the prune so the
// ones that did not survive it can be written off.
function collectFleetRosterEntityIDs(fleetRecord) {
  return new Set([
    ...(Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
    ...(Array.isArray(fleetRecord && fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : []),
  ].map((entityID) => toInt(entityID, 0)).filter((entityID) => entityID > 0));
}

// A miner or hauler that is no longer in the roster took its hold with it. The
// entity and its nativeCargoItems are already gone by the time this runs, which is
// why custody remembers what went into the hold rather than reading it back.
function miningFleetHoldingID(fleetRecord, entityID) {
  return fleetRecord.memberBindings?.find(member => member.entityID === entityID)?.issuedHoldID || entityID;
}

function writeOffLostFleetHolds(fleetRecord, previousEntityIDs, reason) {
  const survivors = collectFleetRosterEntityIDs(fleetRecord);
  for (const entityID of previousEntityIDs) {
    if (survivors.has(entityID)) {
      continue;
    }
    const manifest = oreCustody.writeOffEntityHold(miningFleetHoldingID(fleetRecord, entityID), reason, {
      fleetID: toInt(fleetRecord && fleetRecord.fleetID, 0),
    });
    if (manifest) {
      log.info(
        `[MiningSupport] fleet=${toInt(fleetRecord && fleetRecord.fleetID, 0)} ` +
        `lost ship=${entityID} with units=${manifest.totalUnits} ` +
        `volumeM3=${manifest.totalVolumeM3.toFixed(3)} reason=${reason}`,
      );
    }
  }
}

function pruneMiningFleet(fleetRecord) {
  if (!fleetRecord) {
    return null;
  }
  const rosterBeforePrune = collectFleetRosterEntityIDs(fleetRecord);
  fleetRecord.minerEntityIDs = (Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : [])
    .filter((entityID) => npcService.getControllerByEntityID(entityID));
  fleetRecord.miningWorkerEntityIDs = (
    Array.isArray(fleetRecord.miningWorkerEntityIDs)
      ? fleetRecord.miningWorkerEntityIDs
      : fleetRecord.minerEntityIDs
  ).filter(
    (entityID) =>
      fleetRecord.minerEntityIDs.includes(entityID),
  );
  fleetRecord.miningSupportEntityIDs = (
    Array.isArray(fleetRecord.miningSupportEntityIDs)
      ? fleetRecord.miningSupportEntityIDs
      : []
  ).filter(
    (entityID) =>
      fleetRecord.minerEntityIDs.includes(entityID),
  );
  fleetRecord.supportEntityIDs =
    fleetRecord.miningSupportEntityIDs;
  fleetRecord.haulerEntityIDs = (Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : [])
    .filter((entityID) => npcService.getControllerByEntityID(entityID));
  fleetRecord.responseEntityIDs = (Array.isArray(fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : [])
    .filter((entityID) => npcService.getControllerByEntityID(entityID));
  writeOffLostFleetHolds(fleetRecord, rosterBeforePrune, "ship_lost");
  if (fleetRecord.haulerEntityIDs.length <= 0) {
    fleetRecord.haulerNextArrivalAtMs = 0;
  }
  // Response-wing bookkeeping only. A managed crew never spawns a wing, but it does reuse
  // `responseTargetID` as its drone-defence target, and this prune runs before every fleet
  // think: clearing it told the defence its threat had vanished, so the crew recalled its
  // combat drones and dropped back to mining every tick without ever finishing a cycle.
  if (
    fleetRecord.responseEntityIDs.length <= 0 &&
    !hasManagedOperator(fleetRecord)
  ) {
    fleetRecord.responseTargetID = 0;
    fleetRecord.responseDespawnAtMs = 0;
    fleetRecord.responseRetreating = false;
  }
  const assignmentMap = getFleetMinerAssignmentMap(fleetRecord);
  for (const minerEntityID of Object.keys(assignmentMap)) {
    if (!fleetRecord.minerEntityIDs.includes(toInt(minerEntityID, 0))) {
      delete assignmentMap[minerEntityID];
    }
  }
  if (Array.isArray(fleetRecord.managedRoster)) {
    const activeEntityIDs = new Set([
      ...fleetRecord.minerEntityIDs,
      ...fleetRecord.haulerEntityIDs,
      ...fleetRecord.responseEntityIDs,
    ]);
    fleetRecord.managedRoster = fleetRecord.managedRoster
      .filter(
        (entry) =>
          activeEntityIDs.has(
            toInt(entry && entry.entityID, 0),
          ),
      );
    fleetRecord.memberBindings = fleetRecord.managedRoster;
  }
  if (
    fleetRecord.minerEntityIDs.length === 0 &&
    fleetRecord.haulerEntityIDs.length === 0 &&
    fleetRecord.responseEntityIDs.length === 0
  ) {
    cleanupMiningFleetRuntimeResources(null, fleetRecord, {
      reason: "entities_missing",
    });
    releaseManagedFleetResources(
      fleetRecord,
      "entities_missing",
    );
    miningFleetStateByID.delete(fleetRecord.fleetID);
    return null;
  }
  return fleetRecord;
}

function isLivingUniverseFleet(fleetRecord) {
  return fleetRecord?.operatorKind === "livingUniverse" ||
    [...(fleetRecord?.minerEntityIDs || []), ...(fleetRecord?.haulerEntityIDs || []), ...(fleetRecord?.responseEntityIDs || [])]
      .some(id => require("../../_secondary/capsuleerRecovery/nativeOwners").has(id));
}

// LU: the operatorKind industrialHirelingRuntime.js (OPERATOR_KIND) gives every
// crew a player hires, miners, haulers and escorts alike. Kept as a literal here
// because that runtime requires this module, not the other way round.
const INDUSTRIAL_HIRELING_OPERATOR_KIND = "industrial_hireling";

// LU: a crew a player hired. How long it stays in space is the hire contract's
// business (stand-down, contract end, the employer's orders), so the stock
// fleet lifetime in advanceMiningFleetDeparture must never send it home.
// Decided by operatorKind alone: a crew saved before this rule may still carry
// an expiresAtMs, and that field must not bring the old expiry back.
function isHiredCrewFleet(fleetRecord) {
  return String(fleetRecord && fleetRecord.operatorKind || "") ===
    INDUSTRIAL_HIRELING_OPERATOR_KIND;
}

// LU: a fleet whose cargo is not transient (a hired crew, a player corp op)
// mines ore that belongs to its employer. destroyFleetEntities removes each
// hull with removeContents and books whatever is left in its hold as written
// off, which lost a crew's ore every time it was torn down with ore aboard. So
// before that, every hull still sitting on a grid -- miners, support hulls and
// haulers alike -- empties its hold into employer-owned jetcans the way
// settleManagedMiningFleetCargo does for miners. routeMinerCargoToJetcans moves
// the ore with oreCustody.debitOre, so the write-off afterwards finds nothing
// and the ledger still counts the ore as outstanding, in the can. A hold that is
// already empty (stand-down settles its miners first) drops no can. A hull in
// warp or missing from the scene has no grid to drop a can on and keeps the
// write-off. Stock fleets keep transient cargo and are left as they were.
function jettisonPersistentFleetCargo(scene, fleetRecord) {
  if (
    !fleetRecord ||
    fleetRecord.cargoTransient !== false ||
    fleetRecord.onGridSupport !== true
  ) {
    return 0;
  }
  const activeScene = resolveFleetScene(scene, fleetRecord);
  if (!activeScene || typeof activeScene.getEntityByID !== "function") {
    return 0;
  }
  const nowMs = getSceneClockMs(activeScene);
  let transferredVolumeM3 = 0;
  for (const entityID of new Set([
    ...(Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
    ...(Array.isArray(fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : []),
  ])) {
    const entity = activeScene.getEntityByID(entityID);
    if (
      !entity ||
      entity.mode === "WARP" ||
      entity.sessionlessWarpIngress ||
      getNpcOreCargoItems(entity).length <= 0
    ) {
      continue;
    }
    transferredVolumeM3 += routeMinerCargoToJetcans(
      activeScene,
      fleetRecord,
      entity,
      nowMs,
      { force: true },
    );
  }
  if (transferredVolumeM3 > 0) {
    log.info(
      `[MiningSupport] fleet=${toInt(fleetRecord.fleetID, 0)} ` +
      `jettisoned volumeM3=${transferredVolumeM3.toFixed(3)} before teardown`,
    );
  }
  return transferredVolumeM3;
}

function destroyFleetEntities(fleetRecord, options = {}) {
  if (isLivingUniverseFleet(fleetRecord)) return 0;
  // LU: before the runtime cleanup below, which detaches (and so keeps) the
  // non-transient cans this drops.
  jettisonPersistentFleetCargo(options.scene || null, fleetRecord);
  cleanupMiningFleetRuntimeResources(
    options.scene || null,
    fleetRecord,
    {
      hooks: options.hooks || null,
      reason: options.reason || "fleet_destroy",
    },
  );
  const entityIDs = [...new Set([
    ...(Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
    ...(Array.isArray(fleetRecord && fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : []),
  ])];
  let destroyedCount = 0;
  for (const entityID of entityIDs) {
    // removeContents takes the hold with the ship, so the ore has to be settled
    // before the call rather than after it.
    oreCustody.writeOffEntityHold(
      miningFleetHoldingID(fleetRecord, entityID),
      String(options.reason || "fleet_destroy"),
      { fleetID: toInt(fleetRecord && fleetRecord.fleetID, 0) },
    );
    const destroyResult = npcService.destroyNpcControllerByEntityID(entityID, {
      removeContents: true,
    });
    if (destroyResult && destroyResult.success) {
      destroyedCount += 1;
    } else if (destroyResult && destroyResult.errorMsg !== "NPC_NOT_FOUND") {
      // LU: the fleet record is dropped after this, so a hull whose removal was
      // refused is left in space with nothing tracking it. Say so.
      log.warn(
        `[MiningFleet] fleet=${toInt(fleetRecord && fleetRecord.fleetID, 0)} ` +
        `could not remove ship=${entityID}: ${destroyResult.errorMsg || "unknown"}`,
      );
    }
  }
  return destroyedCount;
}

function normalizeManagedMiningOwner(options = {}) {
  return {
    operatorKind:
      String(options.operatorKind || "").trim(),
    operatorID:
      String(options.operatorID || "").trim(),
  };
}

function managedMiningOwnerMatches(fleetRecord, options = {}) {
  const owner = normalizeManagedMiningOwner(options);
  return Boolean(
    fleetRecord &&
    owner.operatorKind &&
    owner.operatorID &&
    String(fleetRecord.operatorKind || "") ===
      owner.operatorKind &&
    String(fleetRecord.operatorID || "") === owner.operatorID,
  );
}

function getManagedMiningFleet(fleetID, options = {}) {
  const fleetRecord =
    miningFleetStateByID.get(toInt(fleetID, 0)) || null;
  if (
    !fleetRecord ||
    !managedMiningOwnerMatches(fleetRecord, options)
  ) {
    return null;
  }
  return pruneMiningFleet(fleetRecord);
}

// LU: the employer's order for some hulls of their crew; options name the owner as
// for getManagedMiningFleet. The fleet thinks at once so the order shows in a tick.
function setManagedCrewShipOrders(fleetID, entityIDs, order, options = {}) {
  const fleetRecord = getManagedMiningFleet(fleetID, options);
  if (!fleetRecord) {
    return { success: false, errorMsg: "FLEET_NOT_FOUND" };
  }
  const result = crewShipOrders.setShipOrders(fleetRecord, entityIDs, order, toFiniteNumber(options.nowMs, Date.now()));
  if (result.success) {
    fleetRecord.nextThinkAtMs = 0;
  }
  return result;
}

function plainPoint(position) {
  if (!position) return null;
  const x = Number(position.x);
  const y = Number(position.y);
  const z = Number(position.z);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

// LU: what a hired crew's booster positioning reads
// (industrialHirelings/industrialHirelingBoosterPositioning): the crew's own field
// with the ore left in each rock in m3, its support hulls with their hull name, its
// miners with the rock each targets, and the hulls' current orders. Only while the
// crew is on grid in a loaded scene; null otherwise. options name the owner as for
// getManagedMiningFleet (and options.scene, a test's scene). It gives no order and
// moves nothing; like getManagedMiningFleet, it prunes hulls gone from the fleet.
function describeManagedCrewField(fleetID, options = {}) {
  const fleetRecord = getManagedMiningFleet(fleetID, options);
  if (!fleetRecord) return null;
  const scene = resolveFleetScene(options.scene || null, fleetRecord);
  if (!scene || typeof scene.getEntityByID !== "function") return null;
  const rocks = [];
  for (const entry of resolveAvailableMineableTargetEntries(scene, fleetRecord)) {
    const position = plainPoint(entry.entity && entry.entity.position);
    const id = toInt(entry.entity && entry.entity.itemID, 0);
    if (!position || id <= 0) continue;
    const oreM3 = Math.max(0, toInt(entry.state.remainingQuantity, 0)) *
      Math.max(0, toFiniteNumber(entry.state.unitVolume, 0));
    if (oreM3 > 0) rocks.push({ id, position, oreM3 });
  }
  const hulls = (ids) => (Array.isArray(ids) ? ids : [])
    .map((id) => scene.getEntityByID(id))
    .filter((entity) => entity && plainPoint(entity.position));
  const boosters = hulls(fleetRecord.miningSupportEntityIDs).map((entity) => {
    const type = resolveItemByTypeID(toInt(entity.typeID, 0));
    return {
      id: toInt(entity.itemID, 0),
      typeName: String(type && type.name || ""),
      position: plainPoint(entity.position),
      warping: entity.mode === "WARP",
    };
  });
  // The rock the tick assigned the miner, else the one it flies to: its movement
  // target alone can be a can or a rock it has left.
  const assigned = fleetRecord.assignedAsteroidIDsByMinerID || {};
  const miners = hulls(fleetRecord.miningWorkerEntityIDs).map((entity) => ({
    id: toInt(entity.itemID, 0),
    position: plainPoint(entity.position),
    targetID: toInt(assigned[toInt(entity.itemID, 0)], 0) || toInt(entity.targetEntityID, 0),
  }));
  const orders = {};
  for (const hull of [...boosters, ...miners]) {
    const order = crewShipOrders.getShipOrder(fleetRecord, hull.id);
    if (order) {
      orders[hull.id] = {
        kind: order.kind,
        ...(order.point ? { point: { ...order.point } } : {}),
        ...(order.targetID ? { targetID: order.targetID } : {}),
      };
    }
  }
  return {
    fleetID: toInt(fleetRecord.fleetID, 0),
    systemID: toInt(fleetRecord.systemID, 0),
    state: String(fleetRecord.state || ""),
    rocks,
    boosters,
    miners,
    orders,
  };
}

function destroyManagedMiningFleet(fleetID, options = {}) {
  const normalizedFleetID = toInt(fleetID, 0);
  const fleetRecord =
    miningFleetStateByID.get(normalizedFleetID) || null;
  if (!fleetRecord) {
    return {
      success: true,
      data: {
        fleetID: normalizedFleetID,
        destroyedCount: 0,
      },
    };
  }
  if (!managedMiningOwnerMatches(fleetRecord, options)) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_MISMATCH",
    };
  }
  if (isLivingUniverseFleet(fleetRecord)) return { success: true,
    data: { fleetID: normalizedFleetID, destroyedCount: 0, skippedLivingUniverse: true } };
  const reason = String(
    options.reason || "managed_destroy",
  );
  const destroyedCount = destroyFleetEntities(fleetRecord, {
    scene: options.scene || null,
    hooks: options.hooks || null,
    reason,
  });
  releaseManagedFleetResources(fleetRecord, reason);
  miningFleetStateByID.delete(normalizedFleetID);
  return {
    success: true,
    data: {
      fleetID: normalizedFleetID,
      destroyedCount,
    },
  };
}

function destroyManagedMiningFleetsByOwner(options = {}) {
  const owner = normalizeManagedMiningOwner(options);
  if (!owner.operatorKind || !owner.operatorID) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_REQUIRED",
    };
  }
  const fleetIDs = [...miningFleetStateByID.values()]
    .filter(
      (fleetRecord) =>
        managedMiningOwnerMatches(fleetRecord, owner),
    )
    .map((fleetRecord) => fleetRecord.fleetID);
  let destroyedCount = 0;
  for (const fleetID of fleetIDs) {
    const result = destroyManagedMiningFleet(fleetID, {
      ...owner,
      scene: options.scene || null,
      hooks: options.hooks || null,
      reason: options.reason,
    });
    if (result && result.success === true) {
      destroyedCount += Math.max(
        0,
        toInt(
          result.data && result.data.destroyedCount,
          0,
        ),
      );
    }
  }
  return {
    success: true,
    data: {
      fleetIDs,
      fleetCount: fleetIDs.length,
      destroyedCount,
    },
  };
}

function settleManagedMiningFleetCargo(
  scene,
  fleetID,
  options = {},
) {
  const normalizedFleetID = toInt(fleetID, 0);
  const rawFleetRecord =
    miningFleetStateByID.get(normalizedFleetID) || null;
  if (!rawFleetRecord) {
    return {
      success: true,
      data: {
        fleetID: normalizedFleetID,
        transferredVolumeM3: 0,
        jetcanCount: 0,
        containerIDs: [],
      },
    };
  }
  const owner = normalizeManagedMiningOwner(options);
  if (!owner.operatorKind || !owner.operatorID) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_REQUIRED",
    };
  }
  if (!managedMiningOwnerMatches(rawFleetRecord, owner)) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_MISMATCH",
    };
  }
  const fleetRecord = pruneMiningFleet(rawFleetRecord);
  if (!fleetRecord) {
    return {
      success: true,
      data: {
        fleetID: normalizedFleetID,
        transferredVolumeM3: 0,
        jetcanCount: 0,
        containerIDs: [],
      },
    };
  }

  const activeScene = resolveFleetScene(scene, fleetRecord);
  if (!activeScene || fleetRecord.onGridSupport !== true) {
    const containerIDs = Object.values(
      fleetRecord.jetcanRecordsByID || {},
    )
      .map((record) =>
        toInt(record && record.containerID, 0))
      .filter((containerID) => containerID > 0);
    return {
      success: true,
      data: {
        fleetID: fleetRecord.fleetID,
        transferredVolumeM3: 0,
        jetcanCount: containerIDs.length,
        containerIDs,
      },
    };
  }

  const nowMs = Math.max(
    0,
    toInt(options.nowMs, Date.now()),
  );
  let transferredVolumeM3 = 0;
  for (
    const minerEntityID of
      Array.isArray(fleetRecord.minerEntityIDs)
        ? fleetRecord.minerEntityIDs
        : []
  ) {
    const minerEntity =
      activeScene.getEntityByID(minerEntityID);
    if (!minerEntity) {
      continue;
    }
    transferredVolumeM3 += routeMinerCargoToJetcans(
      activeScene,
      fleetRecord,
      minerEntity,
      nowMs,
      {
        force: options.force !== false,
      },
    );
  }

  const containerIDs = [];
  for (
    const record of Object.values(
      fleetRecord.jetcanRecordsByID || {},
    )
  ) {
    const containerID = toInt(
      record && record.containerID,
      0,
    );
    if (containerID <= 0) {
      continue;
    }
    record.sealedAtMs = Math.max(
      1,
      toInt(record.sealedAtMs, nowMs),
    );
    record.settledAtMs = nowMs;
    containerIDs.push(containerID);
  }
  return {
    success: true,
    data: {
      fleetID: fleetRecord.fleetID,
      transferredVolumeM3,
      jetcanCount: containerIDs.length,
      containerIDs,
    },
  };
}

// LU: a managed fleet standing down keeps its ore. Every hull's hold is
// delivered through the custody ledger (to the fleet's onOreDelivered sink when
// it has one), and every jetcan it left is emptied into the result, keyed by
// the miner that filled it. Call before destroying the fleet.
function requestManagedMiningFleetHandoff(scene, fleetID, options = {}) {
  const fleet = getManagedMiningFleet(fleetID, options);
  if (!fleet) return { success: true, data: { pending: false } };
  if (!scene) return { success: false, errorMsg: "MINING_HANDOFF_SCENE_MISSING" };
  fleet.handoffDraining = true;
  let pending = false;
  const port = getNpcCombatPort(scene);
  for (const entityID of fleet.minerEntityIDs || []) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) continue;
    // Keep the eligible empty-scene collector away until Corp takes the
    // completed cargo. The existing fleet teardown removes the marker with
    // the runtime projection.
    entity.corpMiningHandoffPending = true;
    for (const effect of entity.activeModuleEffects?.values() || []) {
      if (effect.miningEffect !== true) continue;
      pending = true;
      const result = port.deactivateGenericModule(entity, effect.moduleID, {
        reason: "player_corp_paid_mining_handoff",
        deferUntilCycle: true,
      });
      if (!result?.success) return result;
    }
  }
  return { success: true, data: { pending } };
}

function collectManagedFleetOre(scene, fleetID, options = {}) {
  const fleetRecord = getManagedMiningFleet(fleetID, options);
  if (!fleetRecord) {
    return { success: false, errorMsg: "FLEET_NOT_FOUND" };
  }
  const activeScene = resolveFleetScene(scene, fleetRecord);
  const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
  const holds = [];
  const hullIDs = [
    ...(Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
  ];
  for (const entityID of [...new Set(hullIDs)]) {
    const entity = activeScene && activeScene.getEntityByID(entityID);
    if (!entity) continue;
    const original = entity.corpIssuedMiningHull;
    if (original && fleetRecord.operatorKind === "player_corp_op") {
      if (original.opID !== fleetRecord.operatorID || !settleNpcMiningCommitsForHold(entity)) return { success: false, pending: true };
      const acknowledged = acknowledgeLiveCorpExtraction(entity);
      if (!acknowledged.success) return acknowledged;
      const corpOp = { corporationID: toInt(fleetRecord.cargoCorporationID, 0), opID: original.opID,
        characterID: original.characterID, issuedHullItemID: original.itemID };
      const result = oreCustody.settleCorpHandoff(entity, fleetRecord, corpOp, nowMs, options.trigger,
        () => require("./npcMiningCargo").refresh(entity));
      if (!result.success) return result;
      if (result.delivery) {
        holds.push(result.delivery);
        recordFleetDelivery(fleetRecord, result.delivery, nowMs);
      }
      continue;
    }
    const delivered = sealAndDeliverNpcOreHold(fleetRecord, entity, {
      nowMs,
      sourceKind: "managed_recall",
      trigger: String(options.trigger || "managed_recall"),
    });
    if (delivered && delivered.delivery) holds.push(delivered.delivery);
  }
  const jetcans = [];
  for (const record of Object.values(fleetRecord.jetcanRecordsByID || {})) {
    const containerID = toInt(record && record.containerID, 0);
    if (containerID <= 0) continue;
    const lines = [];
    for (const item of getMiningJetcanContents(containerID)) {
      const quantity = getInventoryStackQuantity(item);
      if (quantity <= 0) continue;
      const consumed = consumeInventoryItemQuantity(item.itemID, quantity, { removeContents: true });
      if (consumed && consumed.success === true) {
        lines.push({ typeID: toInt(item.typeID, 0), units: quantity });
      }
    }
    if (lines.length > 0) {
      jetcans.push({ containerID, minerEntityID: toInt(record.minerEntityID, 0), lines });
    }
  }
  return { success: true, data: { fleetID: fleetRecord.fleetID, holds, jetcans } };
}

function buildSpawnResultEntityIDs(spawnResult) {
  return (
    spawnResult &&
    spawnResult.data &&
    Array.isArray(spawnResult.data.spawned)
      ? spawnResult.data.spawned
        .map((entry) => normalizePositiveInteger(entry && entry.entity && entry.entity.itemID, null))
        .filter(Boolean)
      : []
  );
}

function buildCappedGroupProfilePlan(
  groupResolution,
  amount,
  physicalShipLimit,
) {
  const limit = Math.max(
    0,
    toInt(physicalShipLimit, 0),
  );
  if (limit <= 0) {
    return null;
  }
  const profileIDs = [];
  for (
    let iteration = 0;
    iteration < Math.max(1, toInt(amount, 1));
    iteration += 1
  ) {
    const definitionPlan = buildDefinitionsForSpawnGroup(
      groupResolution && groupResolution.data,
      { entityType: "npc" },
    );
    if (
      !definitionPlan ||
      definitionPlan.success !== true ||
      !definitionPlan.data
    ) {
      return definitionPlan || {
        success: false,
        errorMsg: "NPC_GROUP_SPAWN_PLAN_FAILED",
      };
    }
    for (const definition of definitionPlan.data.definitions || []) {
      const profileID = String(
        definition &&
          definition.profile &&
          definition.profile.profileID ||
          "",
      ).trim();
      if (!profileID) {
        return {
          success: false,
          errorMsg: "NPC_DEFINITION_INCOMPLETE",
        };
      }
      profileIDs.push(profileID);
      if (profileIDs.length >= limit) {
        return {
          success: true,
          data: { profileIDs },
        };
      }
    }
  }
  return profileIDs.length > 0
    ? { success: true, data: { profileIDs } }
    : {
        success: false,
        errorMsg: "NPC_GROUP_SPAWN_PLAN_EMPTY",
      };
}

function spawnFleetWing(systemID, centerTarget, options = {}) {
  const amount = Math.max(1, toInt(options.amount, 1));
  const physicalShipLimit = Math.max(
    0,
    toInt(options.physicalShipLimit, 0),
  );
  const profileQuery = String(options.profileQuery || "").trim();
  const originAnchor = options.originAnchor || null;
  const sharedSpawnOptions = {
    ...(options.sceneDescriptor
      ? { sceneDescriptor: options.sceneDescriptor }
      : {}),
    ...(options.entityScopeMetadata && typeof options.entityScopeMetadata === "object"
      ? { entityScopeMetadata: options.entityScopeMetadata }
      : {}),
    transient: true,
    broadcast: false,
    skipInitialBehaviorTick: true,
    operatorKind:
      String(options.operatorKind || "").trim() ||
      undefined,
    preferredTargetID: normalizePositiveInteger(options.preferredTargetID, 0),
    anchorDescriptor: originAnchor
      ? {
          kind: "coordinates",
          position: originAnchor.position,
          direction: originAnchor.direction,
          name: String(options.anchorName || "Mining Fleet Warp Origin"),
        }
      : null,
  };
  const groupResolution = profileQuery
    ? resolveNpcSpawnGroup(profileQuery, "")
    : {
      success: false,
    };
  let spawnResult = null;
  if (groupResolution.success && groupResolution.data) {
    const spawned = [];
    let partialFailure = null;
    const cappedProfilePlan = buildCappedGroupProfilePlan(
      groupResolution,
      amount,
      physicalShipLimit,
    );
    if (cappedProfilePlan) {
      // Native group calls materialize every configured entry at once.
      // Spawn an already-capped exact-profile plan so managed fleets never
      // temporarily exceed their reserved physical budget.
      if (
        cappedProfilePlan.success !== true ||
        !cappedProfilePlan.data
      ) {
        return cappedProfilePlan;
      }
      const cappedProfileIDs =
        cappedProfilePlan.data.profileIDs || [];
      for (
        let index = 0;
        index < cappedProfileIDs.length;
        index += 1
      ) {
        const profileSpawnResult =
          npcService.spawnNpcBatchInSystem(systemID, {
            ...sharedSpawnOptions,
            profileQuery: cappedProfileIDs[index],
            amount: 1,
            // The capped plan already selected one exact profile. Do not
            // reinterpret it as a broader pool when aliases overlap.
            preferPools: false,
          });
        if (
          !profileSpawnResult.success ||
          !profileSpawnResult.data ||
          !Array.isArray(profileSpawnResult.data.spawned) ||
          profileSpawnResult.data.spawned.length <= 0
        ) {
          if (spawned.length <= 0) {
            return profileSpawnResult;
          }
          partialFailure = {
            failedAt: index + 1,
            errorMsg:
              profileSpawnResult.errorMsg ||
              "NPC_PROFILE_SPAWN_FAILED",
          };
          break;
        }
        const profileSpawned =
          profileSpawnResult.data.spawned;
        spawned.push(profileSpawned[0]);
        // Guard against a future exact-profile resolver regression.
        for (const unexpectedEntry of profileSpawned.slice(1)) {
          const unexpectedEntityID =
            normalizePositiveInteger(
              unexpectedEntry &&
                unexpectedEntry.entity &&
                unexpectedEntry.entity.itemID,
              0,
            );
          if (unexpectedEntityID > 0) {
            npcService.destroyNpcControllerByEntityID(
              unexpectedEntityID,
              { removeContents: true },
            );
          }
        }
        if (profileSpawned.length > 1) {
          partialFailure = {
            failedAt: index + 1,
            errorMsg:
              "NPC_PROFILE_SPAWN_EXCEEDED_PHYSICAL_LIMIT",
            removedUnexpectedCount:
              profileSpawned.length - 1,
          };
        }
        if (profileSpawnResult.data.partialFailure) {
          partialFailure =
            profileSpawnResult.data.partialFailure;
          break;
        }
      }
    } else {
      // Ambient fleets retain native group semantics: amount one means one
      // complete configured spawn group.
      for (
        let iteration = 0;
        iteration < amount;
        iteration += 1
      ) {
        const groupSpawnResult =
          npcService.spawnNpcGroupInSystem(systemID, {
            ...sharedSpawnOptions,
            spawnGroupQuery: profileQuery,
            entityType: ENTITY_TYPE.NPC,
          });
        if (
          !groupSpawnResult.success ||
          !groupSpawnResult.data ||
          !Array.isArray(groupSpawnResult.data.spawned) ||
          groupSpawnResult.data.spawned.length <= 0
        ) {
          if (spawned.length <= 0) {
            return groupSpawnResult;
          }
          partialFailure = {
            failedAt: iteration + 1,
            errorMsg:
              groupSpawnResult.errorMsg ||
              "NPC_GROUP_SPAWN_FAILED",
          };
          break;
        }
        spawned.push(...groupSpawnResult.data.spawned);
        if (groupSpawnResult.data.partialFailure) {
          partialFailure =
            groupSpawnResult.data.partialFailure;
          break;
        }
      }
    }
    spawnResult = {
      success: true,
      data: {
        selectionKind: "group",
        selectionID: groupResolution.data.spawnGroupID,
        selectionName: groupResolution.data.name || groupResolution.data.spawnGroupID,
        requestedAmount: amount,
        physicalShipLimit,
        spawned,
        partialFailure,
      },
      suggestions: [],
    };
  } else {
    spawnResult = npcService.spawnNpcBatchInSystem(systemID, {
      ...sharedSpawnOptions,
      profileQuery,
      amount:
        physicalShipLimit > 0
          ? Math.min(amount, physicalShipLimit)
          : amount,
    });
  }
  if (!spawnResult.success || !spawnResult.data || !Array.isArray(spawnResult.data.spawned) || spawnResult.data.spawned.length <= 0) {
    return spawnResult;
  }

  if (options.warpIn !== false && centerTarget && centerTarget.position) {
    const landingRadiusMeters = Math.max(
      500,
      toFiniteNumber(
        options.landingRadiusMeters,
        DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
      ),
    );
    const warpRequests = spawnResult.data.spawned.map((entry, index, list) => ({
      entityID: normalizePositiveInteger(entry && entry.entity && entry.entity.itemID, 0),
      point: buildMiningWarpLandingPoint(
        centerTarget.position,
        index,
        list.length,
        landingRadiusMeters,
      ),
      options: {
        forceImmediateStart: true,
        broadcastWarpStartToVisibleSessions: true,
        visibilitySuppressMs: 250,
      },
    }));
    const warpResult = npcService.runtime.warpBatchToPoints(warpRequests, {
      groupWake: true,
    });
    if (!warpResult.success) {
      // Callers only receive the failed warp result, so clean up the already
      // spawned entities here rather than leaking an untracked partial wing.
      for (const entityID of buildSpawnResultEntityIDs(spawnResult)) {
        npcService.destroyNpcControllerByEntityID(entityID, {
          removeContents: true,
        });
      }
      return warpResult;
    }
  }

  return spawnResult;
}

function resolveSessionScene(session) {
  if (!session || !session._space) {
    return null;
  }
  const spaceRuntime = require(path.join(__dirname, "../../space/runtime"));
  return spaceRuntime.getSceneForSession(session);
}

function spawnMiningFleetInternal(scene, options = {}) {
  const systemID = normalizePositiveInteger(options.systemID || (scene && scene.systemID), 0);
  const centerTarget = options.centerTarget || buildSpawnTarget(scene);
  if (!systemID || !centerTarget || !centerTarget.position) {
    return {
      success: false,
      errorMsg: "SPAWN_TARGET_NOT_FOUND",
    };
  }

  const originAnchor = options.originAnchor || buildOffgridOriginAnchor(scene, centerTarget);
  const entityScopeMetadata = buildChildEntityScopeMetadata(centerTarget);
  const physicalShipLimit = Math.max(
    0,
    toInt(options.physicalShipLimit, 0),
  );
  const haulerAmount = Math.max(
    0,
    toInt(
      options.haulerAmount,
      toInt(
        config.miningNpcHaulerDefaultCount,
        DEFAULT_MINING_HAULER_COUNT,
      ),
    ),
  );
  const reservedHaulerSlots =
    physicalShipLimit > 0
      ? Math.min(
          haulerAmount,
          Math.max(0, physicalShipLimit - 1),
        )
      : 0;
  const minerPhysicalShipLimit =
    physicalShipLimit > 0
      ? Math.max(1, physicalShipLimit - reservedHaulerSlots)
      : 0;
  const resolvedMinerQuery = resolveMiningFleetQuery(
    scene,
    options.minerQuery,
    systemID,
  );
  const minerSpawnResult = spawnFleetWing(systemID, centerTarget, {
    sceneDescriptor: scene.sceneDescriptor,
    amount: Math.max(
      1,
      toInt(
        options.minerAmount,
        toInt(config.miningNpcFleetDefaultCount, DEFAULT_MINING_FLEET_COUNT),
      ),
    ),
    profileQuery: resolvedMinerQuery,
    entityScopeMetadata,
    operatorKind: options.operatorKind,
    physicalShipLimit: minerPhysicalShipLimit,
    preferredTargetID: 0,
    originAnchor,
    warpIn: true,
    landingRadiusMeters: toFiniteNumber(
      config.miningNpcFleetLandingRadiusMeters,
      DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
    ),
  });
  if (!minerSpawnResult.success || !minerSpawnResult.data) {
    return minerSpawnResult;
  }

  const minerEntityCount =
    buildSpawnResultEntityIDs(minerSpawnResult).length;
  const remainingPhysicalShipLimit =
    physicalShipLimit > 0
      ? Math.max(0, physicalShipLimit - minerEntityCount)
      : 0;
  let haulerSpawnResult = null;
  if (
    haulerAmount > 0 &&
    (
      physicalShipLimit <= 0 ||
      remainingPhysicalShipLimit > 0
    )
  ) {
    const resolvedHaulerQuery = resolveMiningHaulerQuery(
      scene,
      options.haulerQuery,
      systemID,
    );
    haulerSpawnResult = spawnFleetWing(systemID, originAnchor, {
      sceneDescriptor: scene.sceneDescriptor,
      amount:
        physicalShipLimit > 0
          ? Math.min(
              haulerAmount,
              remainingPhysicalShipLimit,
            )
          : haulerAmount,
      profileQuery: resolvedHaulerQuery,
      entityScopeMetadata,
      operatorKind: options.operatorKind,
      physicalShipLimit: remainingPhysicalShipLimit,
      preferredTargetID: 0,
      originAnchor,
      warpIn: false,
    });
    if (!haulerSpawnResult.success || !haulerSpawnResult.data) {
      const minerEntityIDs = buildSpawnResultEntityIDs(minerSpawnResult);
      for (const entityID of minerEntityIDs) {
        npcService.destroyNpcControllerByEntityID(entityID, {
          removeContents: true,
        });
      }
      return haulerSpawnResult;
    }
  }

  for (const entityID of buildSpawnResultEntityIDs(minerSpawnResult)) {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "orbit",
      orbitDistanceMeters: 1_200,
      followRangeMeters: 800,
      idleAnchorOrbit: false,
      issueStopOrder: false,
      clearCombatPreference: true,
    });
  }
  for (const entityID of buildSpawnResultEntityIDs(haulerSpawnResult)) {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "stop",
      orbitDistanceMeters: 500,
      followRangeMeters: 500,
      idleAnchorOrbit: false,
      idleAnchorOrbitDistanceMeters: 500,
      clearCombatPreference: true,
    });
  }

  return {
    success: true,
    data: {
      originAnchor,
      minerSpawnResult,
      haulerSpawnResult,
      centerTarget,
      minerEntityIDs: buildSpawnResultEntityIDs(minerSpawnResult),
      haulerEntityIDs: buildSpawnResultEntityIDs(haulerSpawnResult),
    },
  };
}

function adoptManagedPilotIdentity(
  scene,
  entityIDs,
  options = {},
) {
  const identity =
    options.pilotIdentity &&
    typeof options.pilotIdentity === "object"
      ? options.pilotIdentity
      : null;
  const pilotCharacterID = normalizePositiveInteger(
    identity && identity.characterID,
    0,
  );
  if (!scene || pilotCharacterID <= 0) {
    return;
  }
  const pilotName = String(
    identity.characterName || "Industrial Hireling",
  ).trim();
  const actorID = String(
    options.livingUniverseActorID || "",
  ).trim();
  for (const entityID of Array.isArray(entityIDs) ? entityIDs : []) {
    const entity =
      typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(entityID)
        : null;
    if (!entity) {
      continue;
    }
    entity.npcPilotCharacterID = pilotCharacterID;
    entity.livingUniverseActorID = actorID || null;
    // LU: a hired crew pilot carries an actor ID for its name but is not an LU
    // capsuleer. Its owner kind keeps capsuleer recovery from refusing its
    // removal, which orphaned stood-down crews and let them spawn twice. Only
    // hired crews: LU's own mining flights ("living_universe") are capsuleers.
    if (actorID && String(options.operatorKind || "").trim() === "industrial_hireling") {
      entity.capsuleerOwnerKind = "industrialHirelings";
    }
    entity.npcRole = String(
      options.managedRole ||
        entity.npcRole ||
        "industrial",
    );
    entity.itemName = pilotName;
    entity.slimName = pilotName;
  }
}

function rollbackManagedMiningSpawn(entityIDs, paidHolds = null) {
  let destroyedCount = 0;
  const normalizedEntityIDs = [...new Set(
    (Array.isArray(entityIDs) ? entityIDs : [])
      .map(
        (entityID) =>
          normalizePositiveInteger(entityID, 0),
      )
      .filter((entityID) => entityID > 0),
  )];
  for (const entityID of normalizedEntityIDs.reverse()) {
    try {
      const result =
        npcService.destroyNpcControllerByEntityID(entityID, {
          removeContents: true,
          paidMiningHoldToKeep: paidHolds?.get(entityID),
        });
      if (result && result.success === true) {
        destroyedCount += 1;
      }
    } catch (_error) {
      // Continue rolling back the remaining hulls.
    }
  }
  return destroyedCount;
}

function rearmCorpMiningAtPose(scene, entity, paid) {
  const { setEntityCapacitorRatio } = require("../../space/runtime/entityCapacitor");
  const capacity = Number(entity.capacitorCapacity);
  const capacitor = paid[0].capacitorGJ;
  const fail = errorMsg => ({ success: false, errorMsg });
  const fit = getNpcFittedModuleItems(entity);
  if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(capacitor) || capacitor < 0 || capacitor > capacity) {
    return fail("PAID_MINING_CAPACITOR_CHANGED");
  }
  const targets = [];
  for (const row of paid) {
    const map = entity.corpIssuedMiningHull.moduleBindings.find(binding => binding.itemID === row.issuedModuleID);
    const module = fit.find(entry => entry.itemID === map?.projectionID);
    const effect = module && getTypeEffectRecords(module.typeID).find(entry => isMiningEffectRecord(entry, module));
    const rock = scene.getEntityByID(row.targetID);
    if (!module || !effect || !rock || !getMineableState(scene, row.targetID)?.remainingQuantity) {
      return fail("PAID_MINING_TARGET_OR_MODULE_CHANGED");
    }
    const lock = scene.finalizeTargetLock(entity, rock, { nowMs: scene.getCurrentSimTimeMs() });
    if (!lock?.success) return lock || fail("PAID_MINING_LOCK_REFUSED");
    targets.push({ row, module, effect });
  }
  ensureOreCustodyRestored();
  if (!oreCustodyRestored) return fail("CORP_MINING_CUSTODY_RESTORE_PENDING");
  const cargo = require("./miningCargoCommits").rebindPaidMiningHold(entity, oreCustody.acknowledgeRetainedCorpHold);
  if (!cargo.success) return cargo;
  setEntityCapacitorRatio(entity, capacitor / capacity);
  entity.corpMiningHandoffPending = true;
  entity.corpPaidMiningReplay = new Map(targets.map(({ row, module }) => [module.itemID, row]));
  try {
    const prepared = [];
    for (const { row, module, effect } of targets) {
      const activated = getNpcCombatPort(scene).activateGenericModule(entity, module, effect.name, { targetID: row.targetID });
      if (!activated?.success) return activated || fail("PAID_MINING_REARM_PENDING");
      const effectState = entity.activeModuleEffects.get(module.itemID)?.corpPaidMining;
      if (!effectState?.prior) return fail("PAID_MINING_REARM_PROOF_GONE");
      prepared.push(effectState);
    }
    return { success: true, data: prepared };
  } finally {
    delete entity.corpPaidMiningReplay;
  }
}

function normalizeManagedIndustrialCrewRoster(
  roster,
  options = {},
) {
  if (!Array.isArray(roster) || roster.length <= 0) {
    return {
      success: false,
      errorMsg: "MANAGED_INDUSTRIAL_CREW_ROSTER_REQUIRED",
    };
  }
  if (roster.length > MAX_MINING_NPC_COMMAND_SPAWN_COUNT) {
    return {
      success: false,
      errorMsg: "MANAGED_INDUSTRIAL_CREW_ROSTER_TOO_LARGE",
      data: {
        requestedCount: roster.length,
        maximumCount: MAX_MINING_NPC_COMMAND_SPAWN_COUNT,
      },
    };
  }

  const normalizedRoster = [];
  const memberIDs = new Set();
  for (let index = 0; index < roster.length; index += 1) {
    const source =
      roster[index] && typeof roster[index] === "object"
        ? roster[index]
        : {};
    const role = String(
      source.role || "",
    ).trim().toLowerCase();
    if (!MANAGED_INDUSTRIAL_CREW_ROLES.has(role)) {
      return {
        success: false,
        errorMsg: "MANAGED_INDUSTRIAL_CREW_ROLE_INVALID",
        data: {
          index,
          role: role || null,
        },
      };
    }

    const explicitProfileID = String(
      source.profileID || "",
    ).trim();
    const profileQuery = String(
      source.profileQuery || "",
    ).trim();
    let profile = explicitProfileID
      ? getNpcProfile(explicitProfileID)
      : null;
    if (!profile && !explicitProfileID && profileQuery) {
      const profileResolution =
        resolveNpcProfile(profileQuery, "");
      profile =
        profileResolution &&
        profileResolution.success === true &&
        profileResolution.data
          ? profileResolution.data
          : null;
    }
    if (!profile || !String(profile.profileID || "").trim()) {
      return {
        success: false,
        errorMsg:
          explicitProfileID || profileQuery
            ? "MANAGED_INDUSTRIAL_CREW_PROFILE_NOT_FOUND"
            : "MANAGED_INDUSTRIAL_CREW_PROFILE_REQUIRED",
        data: {
          index,
          requestedProfile:
            explicitProfileID || profileQuery || null,
        },
      };
    }

    const profileID = String(profile.profileID).trim();
    const shipTypeID = normalizePositiveInteger(
      profile.shipTypeID,
      0,
    );
    if (shipTypeID <= 0) {
      return {
        success: false,
        errorMsg:
          "MANAGED_INDUSTRIAL_CREW_PROFILE_INCOMPLETE",
        data: {
          index,
          profileID,
        },
      };
    }
    const declaredRole = String(
      profile.miningRole || "",
    ).trim().toLowerCase();
    if (declaredRole && declaredRole !== role) {
      return {
        success: false,
        errorMsg:
          "MANAGED_INDUSTRIAL_CREW_PROFILE_ROLE_MISMATCH",
        data: {
          index,
          profileID,
          requestedRole: role,
          profileRole: declaredRole,
        },
      };
    }

    const memberID =
      String(source.memberID || "").trim() ||
      `${role}:${index + 1}`;
    if (memberIDs.has(memberID)) {
      return {
        success: false,
        errorMsg:
          "MANAGED_INDUSTRIAL_CREW_MEMBER_DUPLICATE",
        data: {
          index,
          memberID,
        },
      };
    }
    memberIDs.add(memberID);
    normalizedRoster.push({
      ...source,
      index,
      memberID,
      role,
      profileID,
      shipTypeID,
      profile,
      pilotIdentity:
        source.pilotIdentity &&
        typeof source.pilotIdentity === "object"
          ? { ...source.pilotIdentity }
          : null,
      livingUniverseActorID:
        String(
          source.livingUniverseActorID || "",
        ).trim() || null,
    });
  }

  // An escort wing is all combat hulls and has no miner to require. Every
  // other managed crew is a mining operation, so it still must carry one.
  const isEscortRoster =
    String(options.fleetKind || "mining") === "escort";
  if (
    !normalizedRoster.some(
      (member) =>
        member.role === (isEscortRoster ? "combat" : "miner"),
    )
  ) {
    return {
      success: false,
      errorMsg: isEscortRoster
        ? "MANAGED_INDUSTRIAL_CREW_COMBAT_REQUIRED"
        : "MANAGED_INDUSTRIAL_CREW_MINER_REQUIRED",
    };
  }
  return {
    success: true,
    data: {
      roster: normalizedRoster,
    },
  };
}

function rollbackManagedIndustrialCrewSpawn(
  entityIDs,
  fleetRecord = null,
  paidHolds = null,
) {
  if (fleetRecord && toInt(fleetRecord.fleetID, 0) > 0) {
    miningFleetStateByID.delete(
      toInt(fleetRecord.fleetID, 0),
    );
  }
  return rollbackManagedMiningSpawn(entityIDs, paidHolds);
}

function resolveManagedIndustrialCrewMemberAffiliation(member) {
  const identity =
    member &&
    member.pilotIdentity &&
    typeof member.pilotIdentity === "object"
      ? member.pilotIdentity
      : null;
  const pilotCharacterID = normalizePositiveInteger(
    identity && identity.characterID,
    0,
  );
  const corporationID = normalizePositiveInteger(
    identity && identity.corporationID,
    0,
  );
  if (pilotCharacterID <= 0 || corporationID <= 0) {
    return {
      success: false,
      errorMsg:
        pilotCharacterID <= 0
          ? "MANAGED_INDUSTRIAL_CREW_PILOT_IDENTITY_REQUIRED"
          : "MANAGED_INDUSTRIAL_CREW_CORPORATION_IDENTITY_REQUIRED",
    };
  }
  return {
    success: true,
    data: {
      pilotCharacterID,
      corporationID,
      allianceID: Math.max(
        0,
        toInt(identity.allianceID, 0),
      ),
      warFactionID: Math.max(
        0,
        toInt(
          identity.warFactionID ??
            identity.militiaFactionID,
          0,
        ),
      ),
    },
  };
}

function validateManagedIndustrialCrewMemberPresentation(
  entity,
  entityRecord,
  affiliation,
) {
  if (
    !entity ||
    !entityRecord ||
    !affiliation
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_PRESENTATION_REQUIRED",
    };
  }
  const expected = {
    ownerID: affiliation.pilotCharacterID,
    corporationID: affiliation.corporationID,
    allianceID: affiliation.allianceID,
    warFactionID: affiliation.warFactionID,
  };
  const actualEntity = {
    ownerID: normalizePositiveInteger(entity.ownerID, 0),
    corporationID: normalizePositiveInteger(
      entity.corporationID,
      0,
    ),
    allianceID: Math.max(0, toInt(entity.allianceID, 0)),
    warFactionID: Math.max(
      0,
      toInt(entity.warFactionID, 0),
    ),
  };
  const actualRecord = {
    ownerID: normalizePositiveInteger(
      entityRecord.ownerID,
      0,
    ),
    corporationID: normalizePositiveInteger(
      entityRecord.corporationID,
      0,
    ),
    allianceID: Math.max(
      0,
      toInt(entityRecord.allianceID, 0),
    ),
    warFactionID: Math.max(
      0,
      toInt(entityRecord.warFactionID, 0),
    ),
  };
  if (
    Object.keys(expected).some(
      (key) =>
        actualEntity[key] !== expected[key] ||
        actualRecord[key] !== expected[key],
    )
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_AFFILIATION_MISMATCH",
      data: {
        expected,
        actualEntity,
        actualRecord,
      },
    };
  }
  if (
    entity.nativeNpc !== true ||
    entity.nativeNpcOccupied !== true ||
    entityRecord.nativeNpc !== true ||
    entityRecord.nativeNpcOccupied !== true ||
    entityRecord.loadoutGoverned !== true
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_NATIVE_GOVERNANCE_REQUIRED",
    };
  }
  const entityBounty = Number(entity.bounty);
  const recordBounty = Number(entityRecord.bounty);
  if (
    !Number.isFinite(entityBounty) ||
    entityBounty !== 0 ||
    !Number.isFinite(recordBounty) ||
    recordBounty !== 0
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_ZERO_BOUNTY_REQUIRED",
    };
  }
  if (
    normalizePositiveInteger(entity.characterID, 0) > 0 ||
    normalizePositiveInteger(
      entity.pilotCharacterID,
      0,
    ) > 0 ||
    normalizePositiveInteger(
      entity.npcPilotCharacterID,
      0,
    ) !== affiliation.pilotCharacterID
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_PILOT_PRESENTATION_MISMATCH",
    };
  }
  return {
    success: true,
  };
}

function applyManagedIndustrialCrewMemberState(
  scene,
  member,
  entityID,
  options = {},
) {
  if (member.role === "hauler") {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "stop",
      orbitDistanceMeters: 500,
      followRangeMeters: 500,
      idleAnchorOrbit: false,
      idleAnchorOrbitDistanceMeters: 500,
      clearCombatPreference: true,
    });
  } else if (member.role === "mining_support") {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "orbit",
      orbitDistanceMeters: 3_500,
      followRangeMeters: 1_500,
      idleAnchorOrbit: false,
      issueStopOrder: false,
      clearCombatPreference: true,
    });
  } else {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "orbit",
      orbitDistanceMeters: 1_200,
      followRangeMeters: 800,
      idleAnchorOrbit: false,
      issueStopOrder: false,
      clearCombatPreference: true,
    });
  }

  adoptManagedPilotIdentity(scene, [entityID], {
    ...options,
    ...member,
    pilotIdentity:
      member.pilotIdentity || options.pilotIdentity,
    livingUniverseActorID:
      String(
        member.livingUniverseActorID || "",
      ).trim() ||
      String(
        options.livingUniverseActorID || "",
      ).trim() ||
      null,
    managedRole: member.role,
  });
  const entity =
    scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(entityID)
      : null;
  if (!entity) {
    return false;
  }
  entity.npcRole = member.role;
  entity.managedIndustrialCrewMemberID = member.memberID;
  entity.managedIndustrialCrewProfileID =
    member.profileID;
  entity.managedIndustrialCrewRole = member.role;
  return true;
}

/**
 * Materialize one exact mixed industrial crew. The caller owns any physical
 * budget reservation and must reserve the complete roster before invoking
 * this operation.
 *
 * The roster is fully resolved before the first spawn. Each member then gets
 * exactly one requested profile, the entire crew warps in as one batch, and
 * the managed fleet is registered only after every hull and member identity
 * has been validated. Any failure destroys every hull created by this call.
 */
function spawnManagedIndustrialMiningCrew(
  scene,
  options = {},
) {
  const owner = normalizeManagedMiningOwner(options);
  if (!scene || !owner.operatorKind || !owner.operatorID) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_REQUIRED",
    };
  }
  const rosterResult =
    normalizeManagedIndustrialCrewRoster(options.roster, {
      fleetKind: options.fleetKind,
    });
  if (!rosterResult.success || !rosterResult.data) {
    return rosterResult;
  }

  const centerTarget =
    options.centerTarget || buildSpawnTarget(scene);
  const systemID = normalizePositiveInteger(
    scene.systemID,
    0,
  );
  if (
    !systemID ||
    !centerTarget ||
    !centerTarget.position
  ) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_SPAWN_TARGET_REQUIRED",
    };
  }
  const centerScope =
    resolveEntityInteractionScope(centerTarget);
  if (!centerScope.valid) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_SCOPE_INVALID",
    };
  }
  // The destination target is authoritative for interaction visibility.
  // Always forward an explicit child-scope object, including {} for normal
  // unscoped space, rather than allowing the spawn resolver to infer it.
  const entityScopeMetadata =
    buildChildEntityScopeMetadata(centerTarget);

  ensureSceneMiningState(scene);
  const originAnchor =
    options.originAnchor ||
    buildOffgridOriginAnchor(scene, centerTarget);
  if (!originAnchor || !originAnchor.position) {
    return {
      success: false,
      errorMsg:
        "MANAGED_INDUSTRIAL_CREW_ORIGIN_REQUIRED",
    };
  }

  const roster = rosterResult.data.roster;
  // A crew docked in this system leaves from its station: hulls appear at the
  // undock point, fly clear under power, and warp to the job a few seconds
  // later. Everything else -- no station here, the feature switched off, no
  // undock geometry -- keeps the off-grid warp origin above, which is where
  // every crew came from before.
  const departureStation =
    gates.isEnabled("industrialHirelings.stationDeparture", config)
      ? resolveCrewDepartureStation(scene, options.departureStationIDs)
      : null;
  const departureSpawnStates = buildCrewDepartureSpawnStates(
    departureStation,
    roster.length,
  );
  const departsFromStation = departureSpawnStates.length === roster.length;
  const spawnedEntityIDs = [];
  const memberBindings = [];
  const plannedRearms = [];
  const retainedHolds = new Map();
  let fleetRecord = null;
  const fail = (errorMsg, data = {}) => {
    const rolledBackEntityCount =
      rollbackManagedIndustrialCrewSpawn(
        spawnedEntityIDs,
        fleetRecord,
        retainedHolds,
      );
    return {
      success: false,
      errorMsg: String(
        errorMsg ||
          "MANAGED_INDUSTRIAL_CREW_SPAWN_FAILED",
      ),
      data: {
        ...data,
        requestedCount: roster.length,
        rolledBackEntityCount,
      },
    };
  };

  try {
    for (const member of roster) {
      const affiliationResult =
        resolveManagedIndustrialCrewMemberAffiliation(
          member,
        );
      if (
        !affiliationResult.success ||
        !affiliationResult.data
      ) {
        return fail(
          affiliationResult.errorMsg,
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            profileID: member.profileID,
          },
        );
      }
      const affiliation = affiliationResult.data;
      const issued = member.issuedMiner;
      const paid = options.paidRecovery?.get(Number(member.memberID)) || [];
      const retained = paid[0];
      // pt1-rally F2: a member taking over a flown hull is placed exactly at its pose (no warp-in).
      const takeover = !retained && options.takeoverPoses ? options.takeoverPoses.get(Number(member.memberID)) : null;
      if (retained && (!issued || !paid.every(row => row.issuedHullID === issued.fit.itemID &&
          row.characterID === issued.characterID && row.opID === owner.operatorID && row.systemID === systemID &&
          row.capacitorGJ === retained.capacitorGJ && JSON.stringify(row.pose) === JSON.stringify(retained.pose) &&
          issued.fit.modules.some(mod => mod.sourceItemID === row.issuedModuleID && mod.typeID === row.moduleTypeID &&
            mod.flagID === row.moduleFlagID)))) return fail("PAID_MINING_ISSUED_FIT_CHANGED");
      if (issued && (owner.operatorKind !== "player_corp_op" || owner.operatorID !== issued.opID ||
          member.role !== "miner" || affiliation.pilotCharacterID !== issued.characterID)) {
        return fail("MANAGED_INDUSTRIAL_CREW_ISSUED_OWNER_MISMATCH", { failedMemberID: member.memberID });
      }
      const spawnResult =
        npcService.spawnNpcBatchInSystem(systemID, {
          // The existing Native Corp fit projection verifies the slots and loads the exact seed condition.
          ...(issued ? { issuedCombatFit: issued.fit, initialCondition: issued.condition } : {}),
          transient: true,
          broadcast: false,
          skipInitialBehaviorTick: true,
          entityScopeMetadata: {
            ...entityScopeMetadata,
          },
          operatorKind: owner.operatorKind,
          preferredTargetID: 0,
          anchorDescriptor: retained ? { kind: "coordinates", ...retained.pose, name: "Paid mining position" } : takeover
            ? { kind: "coordinates", ...takeover, name: "Taken-over hull position" } : departsFromStation
            ? {
                kind: "coordinates",
                position:
                  departureSpawnStates[member.index].position,
                direction:
                  departureSpawnStates[member.index].direction,
                name: `${
                  departureStation.anchor.itemName || "Station"
                } undock`,
              }
            : {
                kind: "coordinates",
                position: originAnchor.position,
                direction: originAnchor.direction,
                name:
                  "Managed Industrial Crew Warp Origin",
              },
          ...(retained ? { spawnStateOverrides: [{ ...retained.pose, mode: "STOP" }] } : takeover
            ? { spawnStateOverrides: [{ ...takeover, mode: "STOP" }] } : departsFromStation
            ? {
                spawnStateOverrides: [
                  departureSpawnStates[member.index],
                ],
              }
            : {}),
          profileQuery: member.profileID,
          amount: 1,
          preferPools: false,
          ownerIDOverride:
            affiliation.pilotCharacterID,
          corporationIDOverride:
            affiliation.corporationID,
          allianceIDOverride:
            affiliation.allianceID,
          warFactionIDOverride:
            affiliation.warFactionID,
        });
      const spawned =
        spawnResult &&
        spawnResult.data &&
        Array.isArray(spawnResult.data.spawned)
          ? spawnResult.data.spawned
          : [];
      const resultEntityIDs = spawned
        .map((entry) =>
          normalizePositiveInteger(
            entry &&
              entry.entity &&
              entry.entity.itemID,
            0,
          ))
        .filter((entityID) => entityID > 0);
      // Record every returned hull before validating cardinality so an
      // accidental exact-profile over-expansion is also rolled back.
      spawnedEntityIDs.push(...resultEntityIDs);
      if (
        !spawnResult ||
        spawnResult.success !== true ||
        !spawnResult.data ||
        spawned.length !== 1 ||
        resultEntityIDs.length !== 1 ||
        spawnResult.data.partialFailure
      ) {
        return fail(
          spawnResult && spawnResult.errorMsg ||
            "MANAGED_INDUSTRIAL_CREW_MEMBER_SPAWN_FAILED",
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            profileID: member.profileID,
            spawnedCardinality: spawned.length,
          },
        );
      }

      const selectionID = String(
        spawnResult.data.selectionID || "",
      ).trim();
      const spawnedProfileID = String(
        spawned[0] &&
          spawned[0].profile &&
          spawned[0].profile.profileID ||
          "",
      ).trim();
      if (
        selectionID !== member.profileID ||
        (
          spawnedProfileID &&
          spawnedProfileID !== member.profileID
        )
      ) {
        return fail(
          "MANAGED_INDUSTRIAL_CREW_PROFILE_SELECTION_MISMATCH",
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            profileID: member.profileID,
            selectionID: selectionID || null,
            spawnedProfileID:
              spawnedProfileID || null,
          },
        );
      }
      const entity = spawned[0] && spawned[0].entity;
      if (
        !entity ||
        toInt(entity.typeID, 0) !== member.shipTypeID
      ) {
        return fail(
          "MANAGED_INDUSTRIAL_CREW_HULL_SELECTION_MISMATCH",
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            profileID: member.profileID,
            expectedTypeID: member.shipTypeID,
            actualTypeID: toInt(
              entity && entity.typeID,
              0,
            ),
          },
        );
      }
      if (
        !applyManagedIndustrialCrewMemberState(
          scene,
          member,
          resultEntityIDs[0],
          options,
        )
      ) {
        return fail(
          "MANAGED_INDUSTRIAL_CREW_ENTITY_NOT_FOUND",
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            entityID: resultEntityIDs[0],
          },
        );
      }
      const presentationValidation =
        validateManagedIndustrialCrewMemberPresentation(
          entity,
          spawned[0] && spawned[0].entityRecord,
          affiliation,
        );
      if (!presentationValidation.success) {
        return fail(
          presentationValidation.errorMsg,
          {
            failedMemberID: member.memberID,
            failedIndex: member.index,
            entityID: resultEntityIDs[0],
            ...(
              presentationValidation.data || {}
            ),
          },
        );
      }
      if (issued) {
        const fitted = new Map(getNpcFittedModuleItems(entity).map(row => [row.flagID, row]));
        const moduleBindings = issued.fit.modules.map(original => ({
          itemID: original.sourceItemID, projectionID: fitted.get(original.flagID)?.itemID,
          typeID: original.typeID, flagID: original.flagID,
        }));
        if (moduleBindings.length !== fitted.size || moduleBindings.some(binding => !binding.projectionID ||
            fitted.get(binding.flagID)?.typeID !== binding.typeID)) {
          return fail("MANAGED_INDUSTRIAL_CREW_ISSUED_MODULE_MISMATCH", { failedMemberID: member.memberID });
        }
        Object.defineProperty(entity, "corpIssuedMiningHull", { value: {
          opID: owner.operatorID, characterID: affiliation.pilotCharacterID, itemID: issued.fit.itemID, moduleBindings,
        } });
      }
      if (retained) {
        const key = require("./npcMiningCargo").corpMiningHoldKey(retained.opID, retained.characterID, retained.issuedHullID);
        if (!key) return fail("PAID_MINING_INVALID_HOLD");
        retainedHolds.set(entity.itemID, key);
        const armed = rearmCorpMiningAtPose(scene, entity, paid);
        if (!armed.success) return fail(armed.errorMsg || "PAID_MINING_REARM_PENDING");
        plannedRearms.push(...armed.data);
      }
      memberBindings.push({
        memberID: member.memberID,
        index: member.index,
        entityID: resultEntityIDs[0],
        issuedHoldID: issued?.fit?.itemID || null,
        role: member.role,
        profileID: member.profileID,
        pilotIdentity:
          member.pilotIdentity
            ? { ...member.pilotIdentity }
            : null,
        livingUniverseActorID:
          member.livingUniverseActorID || null,
      });
    }

    const landingRadiusMeters = Math.max(
      500,
      toFiniteNumber(
        options.landingRadiusMeters,
        toFiniteNumber(
          config.miningNpcFleetLandingRadiusMeters,
          DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
        ),
      ),
    );
    const ingressDurationMs = Math.max(
      250,
      toFiniteNumber(
        config.miningNpcWarpIngressDurationMs,
        DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
      ),
    );
    // A crew leaving a station is already on grid and must not warp yet: it
    // flies clear first, and the fleet tick warps it when the clearance is
    // spent. A crew arriving from off-grid warps here, as it always has.
    if (options.paidRecovery?.size) {
      // Every recovering member was placed at its validated original pose.
    } else if (departsFromStation) {
      beginCrewDepartureClearance(
        scene,
        memberBindings.map((binding) => binding.entityID),
        departureSpawnStates[0].direction,
      );
    } else if (memberBindings.every((binding) => options.takeoverPoses?.has(Number(binding.memberID)))) {
      // pt1-rally F2: every member took over a flown hull and stands where it was: no warp-in.
    } else {
      const warpResult =
        npcService.runtime.warpBatchToPoints(
          memberBindings.map((binding, index) => ({
            entityID: binding.entityID,
            point: buildMiningWarpLandingPoint(
              centerTarget.position,
              index,
              memberBindings.length,
              landingRadiusMeters,
            ),
            options: {
              forceImmediateStart: true,
              broadcastWarpStartToVisibleSessions: true,
              visibilitySuppressMs: 250,
              ingressDurationMs,
            },
          })),
          {
            groupWake: true,
          },
        );
      if (!warpResult || warpResult.success !== true) {
        return fail(
          warpResult && warpResult.errorMsg ||
            "MANAGED_INDUSTRIAL_CREW_WARP_FAILED",
        );
      }
    }

    const minerEntityIDs = memberBindings
      .filter((binding) => binding.role === "miner")
      .map((binding) => binding.entityID);
    const supportEntityIDs = memberBindings
      .filter(
        (binding) =>
          binding.role === "mining_support",
      )
      .map((binding) => binding.entityID);
    const haulerEntityIDs = memberBindings
      .filter((binding) => binding.role === "hauler")
      .map((binding) => binding.entityID);
    const combatEntityIDs = memberBindings
      .filter((binding) => binding.role === "combat")
      .map((binding) => binding.entityID);
    // Combat hulls ride in the lifecycle miner list for the same reason
    // support hulls do: every legacy fleet-lifecycle path enumerates
    // minerEntityIDs + haulerEntityIDs, and an escort that those paths cannot
    // see would never be despawned or counted.
    const lifecycleMinerEntityIDs = [
      ...minerEntityIDs,
      ...supportEntityIDs,
      ...combatEntityIDs,
    ];
    const fleetKind = String(options.fleetKind || "mining");

    fleetRecord = createMiningFleetRecord({
      ...options,
      ...owner,
      scene,
      source: String(
        options.source ||
          "managed_industrial_crew",
      ),
      physicalShipLimit: roster.length,
      systemID,
      targetShipID: normalizePositiveInteger(
        options.targetShipID || centerTarget.itemID,
        0,
      ),
      minerEntityIDs: lifecycleMinerEntityIDs,
      miningWorkerEntityIDs: minerEntityIDs,
      miningSupportEntityIDs: supportEntityIDs,
      haulerEntityIDs,
      combatEntityIDs,
      fleetKind,
      responseEntityIDs: [],
      managedRoster: memberBindings,
      originAnchor,
      spawnSelectionName:
        String(
          options.spawnSelectionName || "",
        ).trim() ||
        roster
          .filter(
            (member) => member.role !== "hauler",
          )
          .map((member) => member.profileID)
          .join(", "),
      haulerSelectionName:
        String(
          options.haulerSelectionName || "",
        ).trim() ||
        roster
          .filter(
            (member) => member.role === "hauler",
          )
          .map((member) => member.profileID)
          .join(", ") ||
        null,
      onGridSupport: true,
      state: fleetKind === "escort" ? "escorting" : "mining",
      haulerNextArrivalAtMs: 0,
    });
    fleetRecord.memberBindings =
      fleetRecord.managedRoster;
    if (options.paidRecovery?.size) {
      // All temporary ships are ready. Reassign every paid timer together
      // before the operation can see a successful materialization.
      const committed = require("./miningCargoCommits").commitPaidCorpRearm(owner.operatorID, plannedRearms);
      if (!committed.success) return fail(committed.errorMsg || "PAID_MINING_REARM_PENDING");
      fleetRecord.handoffDraining = true;
    }
    if (departsFromStation) {
      fleetRecord.pendingDeparture = {
        stationID: departureStation.stationID,
        startedAtMs: Date.now(),
        warpAtMs: Date.now() + getCrewDepartureClearanceMs(),
        entityIDs: memberBindings.map(
          (binding) => binding.entityID,
        ),
        centerTargetID: normalizePositiveInteger(
          centerTarget.itemID,
          0,
        ),
        centerPosition: {
          x: toFiniteNumber(centerTarget.position.x, 0),
          y: toFiniteNumber(centerTarget.position.y, 0),
          z: toFiniteNumber(centerTarget.position.z, 0),
        },
        landingRadiusMeters,
        ingressDurationMs,
      };
    }
    return {
      success: true,
      data: {
        fleetRecord,
        entityIDs: memberBindings.map(
          (binding) => binding.entityID,
        ),
        minerEntityIDs,
        supportEntityIDs,
        haulerEntityIDs,
        combatEntityIDs,
        memberBindings: memberBindings.map(
          (binding) => ({ ...binding }),
        ),
        roster: memberBindings.map(
          (binding) => ({ ...binding }),
        ),
      },
    };
  } catch (error) {
    return fail(
      "MANAGED_INDUSTRIAL_CREW_SPAWN_EXCEPTION",
      {
        message: String(
          error && error.message || error,
        ),
      },
    );
  }
}

/**
 * Spawn an externally operated mining fleet — miners plus optional haulers —
 * and register it as one fleet record.
 *
 * `options.operatorKind` and `options.operatorID` are required; without both
 * this refuses with MANAGED_MINING_OWNER_REQUIRED. Supplying them is also what
 * makes the fleet match hasManagedOperator above, so the managed threat scan and
 * retreat apply to it.
 *
 * @returns {{success: boolean, errorMsg?: string, data?: {
 *   fleetRecord: {
 *     fleetID: number,
 *     minerEntityIDs: number[],
 *     haulerEntityIDs: number[],
 *     operatorKind: string, operatorID: string,
 *     systemID: number,
 *     ...
 *   },
 *   entityIDs: number[],   every hull in the fleet, miners and haulers together
 * }}}
 *
 * The two keys are `fleetRecord` and `entityIDs`, nothing else. `fleetID`,
 * `minerEntityIDs` and `haulerEntityIDs` live one level down on `fleetRecord`,
 * not at the top. Reading them from the top yields undefined rather than an
 * error, and a caller that treats the resulting empty array as "spawn refused"
 * will keep respawning a fleet that already exists.
 */
function spawnManagedMiningFleet(scene, options = {}) {
  const owner = normalizeManagedMiningOwner(options);
  if (!scene || !owner.operatorKind || !owner.operatorID) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_OWNER_REQUIRED",
    };
  }
  const minerAmount = Math.max(
    1,
    toInt(
      options.minerAmount,
      toInt(
        config.miningNpcFleetDefaultCount,
        DEFAULT_MINING_FLEET_COUNT,
      ),
    ),
  );
  const haulerAmount = Math.max(
    0,
    toInt(
      options.haulerAmount,
      toInt(
        config.miningNpcHaulerDefaultCount,
        DEFAULT_MINING_HAULER_COUNT,
      ),
    ),
  );
  const physicalShipLimit = Math.max(
    1,
    toInt(
      options.physicalShipLimit,
      minerAmount + haulerAmount,
    ),
  );
  ensureSceneMiningState(scene);
  const spawnResult = spawnMiningFleetInternal(scene, {
    ...options,
    ...owner,
    systemID: scene.systemID,
    minerAmount,
    haulerAmount,
    physicalShipLimit,
  });
  if (!spawnResult.success || !spawnResult.data) {
    return spawnResult;
  }

  const entityIDs = [...new Set([
    ...(spawnResult.data.minerEntityIDs || []),
    ...(spawnResult.data.haulerEntityIDs || []),
  ])];
  if (
    entityIDs.length <= 0 ||
    entityIDs.length > physicalShipLimit
  ) {
    const rolledBackEntityCount =
      rollbackManagedMiningSpawn(entityIDs);
    return {
      success: false,
      errorMsg:
        entityIDs.length <= 0
          ? "MANAGED_MINING_SPAWN_EMPTY"
          : "MANAGED_MINING_PHYSICAL_LIMIT_EXCEEDED",
      data: {
        physicalShipLimit,
        actualShipCount: entityIDs.length,
        rolledBackEntityCount,
      },
    };
  }

  adoptManagedPilotIdentity(scene, entityIDs, options);
  let fleetRecord;
  try {
    fleetRecord = createMiningFleetRecord({
      ...options,
      ...owner,
      scene,
      source: String(options.source || "managed"),
      physicalShipLimit,
      systemID: scene.systemID,
      minerEntityIDs: spawnResult.data.minerEntityIDs,
      haulerEntityIDs: spawnResult.data.haulerEntityIDs,
      originAnchor: spawnResult.data.originAnchor,
      spawnSelectionName:
        spawnResult.data.minerSpawnResult &&
        spawnResult.data.minerSpawnResult.data &&
        spawnResult.data.minerSpawnResult.data.selectionName,
      haulerSelectionName:
        spawnResult.data.haulerSpawnResult &&
        spawnResult.data.haulerSpawnResult.data &&
        spawnResult.data.haulerSpawnResult.data.selectionName,
    });
  } catch (error) {
    const rolledBackEntityCount =
      rollbackManagedMiningSpawn(entityIDs);
    return {
      success: false,
      errorMsg: "MANAGED_MINING_FLEET_REGISTER_FAILED",
      data: {
        message: String(error && error.message || error),
        rolledBackEntityCount,
      },
    };
  }
  return {
    success: true,
    data: {
      fleetRecord,
      entityIDs,
    },
  };
}

function spawnManagedMiningHauler(scene, options = {}) {
  const owner = normalizeManagedMiningOwner(options);
  const containerID = normalizePositiveInteger(
    options.externalContainerID,
    0,
  );
  const containerEntity =
    scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(containerID)
      : null;
  if (
    !scene ||
    !owner.operatorKind ||
    !owner.operatorID ||
    !containerEntity ||
    !containerEntity.position
  ) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_HAULER_TARGET_REQUIRED",
    };
  }
  const centerTarget = options.centerTarget || containerEntity;
  const containerScope =
    resolveEntityInteractionScope(containerEntity);
  const centerScope =
    resolveEntityInteractionScope(centerTarget);
  if (
    !containerScope.valid ||
    !centerScope.valid ||
    !canEntitiesInteractLocally(
      centerTarget,
      containerEntity,
    )
  ) {
    return {
      success: false,
      errorMsg: "MANAGED_MINING_HAULER_SCOPE_MISMATCH",
    };
  }

  ensureSceneMiningState(scene);
  const originAnchor =
    options.originAnchor ||
    buildOffgridOriginAnchor(scene, containerEntity);
  const resolvedHaulerQuery = resolveMiningHaulerQuery(
    scene,
    options.haulerQuery,
    scene.systemID,
  );
  const physicalShipLimit = Math.max(
    1,
    toInt(options.physicalShipLimit, 1),
  );
  const spawnResult = spawnFleetWing(
    scene.systemID,
    containerEntity,
    {
      amount: 1,
      profileQuery: resolvedHaulerQuery,
      entityScopeMetadata:
        buildChildEntityScopeMetadata(containerEntity),
      preferredTargetID: 0,
      originAnchor,
      warpIn: true,
      landingRadiusMeters: toFiniteNumber(
        config.miningNpcFleetLandingRadiusMeters,
        DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
      ),
      operatorKind: owner.operatorKind,
      physicalShipLimit,
    },
  );
  if (!spawnResult.success || !spawnResult.data) {
    return spawnResult;
  }
  const haulerEntityIDs =
    buildSpawnResultEntityIDs(spawnResult);
  if (
    haulerEntityIDs.length <= 0 ||
    haulerEntityIDs.length > physicalShipLimit
  ) {
    const rolledBackEntityCount =
      rollbackManagedMiningSpawn(haulerEntityIDs);
    return {
      success: false,
      errorMsg:
        haulerEntityIDs.length <= 0
          ? "MANAGED_MINING_HAULER_SPAWN_EMPTY"
          : "MANAGED_MINING_PHYSICAL_LIMIT_EXCEEDED",
      data: {
        physicalShipLimit,
        actualShipCount: haulerEntityIDs.length,
        rolledBackEntityCount,
      },
    };
  }

  adoptManagedPilotIdentity(
    scene,
    haulerEntityIDs,
    options,
  );
  for (const entityID of haulerEntityIDs) {
    applyPassiveMiningFleetOverrides(entityID, {
      movementMode: "approach",
      orbitDistanceMeters: 500,
      followRangeMeters: 500,
      idleAnchorOrbit: false,
      clearCombatPreference: true,
    });
  }

  let fleetRecord;
  try {
    fleetRecord = createMiningFleetRecord({
      ...options,
      ...owner,
      scene,
      source: String(
        options.source || "managed_hauler",
      ),
      physicalShipLimit,
      systemID: scene.systemID,
      minerEntityIDs: [],
      haulerEntityIDs,
      originAnchor,
      haulerSelectionName:
        spawnResult.data.selectionName ||
        resolvedHaulerQuery,
      onGridSupport: true,
      state: "mining",
      haulerNextArrivalAtMs: 0,
    });
    fleetRecord.jetcanRecordsByID[String(containerID)] = {
      containerID,
      minerEntityID: 0,
      createdAtMs: Math.max(
        0,
        toInt(options.createdAtMs, Date.now()),
      ),
      sealedAtMs: Math.max(
        1,
        toInt(options.createdAtMs, Date.now()),
      ),
      tractorStartedAtMs: 0,
      pickupRangeReachedAtMs: 0,
      collectedAtMs: 0,
      external: true,
    };
  } catch (error) {
    if (fleetRecord) {
      miningFleetStateByID.delete(fleetRecord.fleetID);
    }
    const rolledBackEntityCount =
      rollbackManagedMiningSpawn(haulerEntityIDs);
    return {
      success: false,
      errorMsg: "MANAGED_MINING_HAULER_REGISTER_FAILED",
      data: {
        message: String(error && error.message || error),
        rolledBackEntityCount,
      },
    };
  }
  return {
    success: true,
    data: {
      fleetRecord,
      entityIDs: [...haulerEntityIDs],
    },
  };
}

function issueResponseOrders(responseEntityIDs = [], aggressorEntityID = 0) {
  const normalizedAggressorEntityID = normalizePositiveInteger(aggressorEntityID, 0);
  for (const entityID of Array.isArray(responseEntityIDs) ? responseEntityIDs : []) {
    npcService.setBehaviorOverrides(entityID, {
      autoAggro: true,
      autoActivateWeapons: true,
      autoAggroTargetClasses: [ENTITY_TYPE.PLAYER],
      targetPreference: "preferredTargetThenNearestPlayer",
      movementMode: "orbit",
      orbitDistanceMeters: 1_800,
      followRangeMeters: 1_500,
      aggressionRangeMeters: 250_000,
      idleAnchorOrbit: false,
      returnToHomeWhenIdle: true,
      leashRangeMeters: 250_000,
    });
    if (normalizedAggressorEntityID > 0) {
      npcService.issueManualOrder(entityID, {
        type: "attack",
        targetID: normalizedAggressorEntityID,
        allowWeapons: true,
        keepLock: true,
        movementMode: "orbit",
        orbitDistanceMeters: 1_800,
      });
    }
    npcService.wakeNpcController(entityID, 0);
  }
}

function retreatResponseWingToOrigin(fleetRecord, options = {}) {
  if (!fleetRecord || !fleetRecord.originAnchor || !fleetRecord.originAnchor.position) {
    return 0;
  }
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  let retreatedCount = 0;
  for (const entityID of Array.isArray(fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : []) {
    if (!npcService.getControllerByEntityID(entityID)) {
      continue;
    }
    npcService.issueManualOrder(entityID, {
      type: "returnHome",
      allowWeapons: false,
    });
    npcService.runtime.warpToPoint(entityID, fleetRecord.originAnchor.position, {
      forceImmediateStart: true,
      broadcastWarpStartToVisibleSessions: true,
      warpSender: "mining:response-retreat",
      visibilitySuppressMs: 250,
    });
    retreatedCount += 1;
  }
  if (retreatedCount > 0) {
    fleetRecord.responseRetreating = true;
    fleetRecord.responseTargetID = 0;
    fleetRecord.responseDespawnAtMs = Math.max(
      0,
      toInt(options.nowMs, 0) + ingressDurationMs,
    );
  }
  return retreatedCount;
}

function destroyResponseWing(fleetRecord) {
  if (isLivingUniverseFleet(fleetRecord)) return 0;
  let destroyedCount = 0;
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.responseEntityIDs) ? fleetRecord.responseEntityIDs : []) {
    const destroyResult = npcService.destroyNpcControllerByEntityID(entityID, {
      removeContents: true,
    });
    if (destroyResult && destroyResult.success) {
      destroyedCount += 1;
    }
  }
  fleetRecord.responseEntityIDs = [];
  fleetRecord.responseTargetID = 0;
  fleetRecord.responseDespawnAtMs = 0;
  fleetRecord.responseRetreating = false;
  return destroyedCount;
}

function spawnResponseWingForFleet(scene, fleetRecord, aggressorEntity, responsePlan, options = {}) {
  if (
    !scene ||
    !fleetRecord ||
    !aggressorEntity ||
    !responsePlan ||
    responsePlan.amount <= 0 ||
    !String(responsePlan.profileQuery || "").trim()
  ) {
    return {
      success: true,
      data: {
        spawnedEntityIDs: [],
        standingProfile: responsePlan ? responsePlan.standingProfile : null,
        selectionName: null,
      },
    };
  }

  const spawnResult = spawnFleetWing(scene.systemID, aggressorEntity, {
    sceneDescriptor: scene.sceneDescriptor,
    amount: responsePlan.amount,
    profileQuery: responsePlan.profileQuery,
    entityScopeMetadata: buildChildEntityScopeMetadata(aggressorEntity),
    preferredTargetID: normalizePositiveInteger(aggressorEntity.itemID, 0),
    originAnchor: fleetRecord.originAnchor,
    warpIn: true,
    landingRadiusMeters: toFiniteNumber(
      config.miningNpcFleetLandingRadiusMeters,
      DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
    ),
  });
  if (!spawnResult.success || !spawnResult.data) {
    return spawnResult;
  }

  const spawnedEntityIDs = buildSpawnResultEntityIDs(spawnResult);
  issueResponseOrders(
    spawnedEntityIDs,
    normalizePositiveInteger(aggressorEntity.itemID, 0),
  );
  fleetRecord.responseEntityIDs.push(...spawnedEntityIDs);
  fleetRecord.responseSelectionName =
    spawnResult.data.selectionName ||
    String(responsePlan.profileQuery || "").trim() ||
    null;
  fleetRecord.responseTargetID = normalizePositiveInteger(aggressorEntity.itemID, 0);
  fleetRecord.responseRetreating = false;
  fleetRecord.responseStandingClass =
    responsePlan.standingProfile && responsePlan.standingProfile.standingClass
      ? responsePlan.standingProfile.standingClass
      : null;
  fleetRecord.responseStandingValue =
    responsePlan.standingProfile && Number.isFinite(responsePlan.standingProfile.standing)
      ? responsePlan.standingProfile.standing
      : 0;
  fleetRecord.lastResponseAtMs = Math.max(0, toInt(options.nowMs, Date.now()));
  fleetRecord.responseDespawnAtMs =
    fleetRecord.lastResponseAtMs + getResponseRetreatDelayMs();
  return {
    success: true,
    data: {
      spawnedEntityIDs,
      standingProfile: responsePlan.standingProfile || null,
      selectionName: fleetRecord.responseSelectionName,
    },
  };
}

function triggerFleetAggression(scene, fleetRecord, options = {}) {
  if (!scene || !fleetRecord) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }

  const now = Math.max(0, toInt(options.nowMs, Date.now()));
  const aggressorEntity =
    options.aggressorEntity ||
    scene.getEntityByID(normalizePositiveInteger(options.aggressorEntityID, 0)) ||
    null;
  if (!aggressorEntity) {
    return {
      success: false,
      errorMsg: "AGGRESSOR_NOT_FOUND",
    };
  }

  const aggressionEventAtMs = Math.max(
    0,
    toInt(options.aggressionEventAtMs, now),
  );
  if (
    options.force !== true &&
    aggressionEventAtMs > 0 &&
    aggressionEventAtMs <= Math.max(0, toInt(fleetRecord.lastProcessedAggressionAtMs, 0))
  ) {
    return {
      success: true,
      data: {
        noChange: true,
        standingClass: fleetRecord.responseStandingClass || null,
        retreatedCount: 0,
        responseSpawnedCount: 0,
      },
    };
  }

  if (hasManagedOperator(fleetRecord)) {
    const aggressorEntityID =
      normalizePositiveInteger(
        aggressorEntity.itemID,
        0,
      );
    fleetRecord.lastAggressorID = aggressorEntityID;
    fleetRecord.lastAggressionProactive =
      options.proactive === true;
    fleetRecord.lastAggressedAtMs =
      aggressionEventAtMs || now;
    fleetRecord.lastProcessedAggressionAtMs =
      aggressionEventAtMs || now;
    fleetRecord.responseTargetID = aggressorEntityID;
    fleetRecord.responseStandingClass = null;
    fleetRecord.responseStandingValue = 0;
    if (fleetRecord.responseEntityIDs.length > 0) {
      destroyResponseWing(fleetRecord);
    }

    const assessment = options.panic === true
      ? {
          engage: false,
          reason: "PANIC_ORDER",
        }
      : livingBeltDefense(scene, fleetRecord, aggressorEntity) || assessManagedIndustrialThreat(
          scene,
          fleetRecord,
          aggressorEntity,
        );
    if (assessment.engage === true) {
      const participatingFleets = (
        Array.isArray(assessment.participatingFleets) &&
        assessment.participatingFleets.length > 0
          ? assessment.participatingFleets
          : [fleetRecord]
      );
      for (const participatingFleet of participatingFleets) {
        clearFleetManualOrders([
          ...participatingFleet.minerEntityIDs,
          ...participatingFleet.haulerEntityIDs,
        ]);
        recallFleetMiningDrones(scene, participatingFleet, "defense");
        deactivateMiningModulesForFleet(
          scene,
          participatingFleet,
          options.hooks,
          "defense",
        );
      }
      const defenseResult =
        beginManagedFleetDroneDefense(
          scene,
          fleetRecord,
          aggressorEntity,
          assessment,
          { nowMs: now },
        );
      if (defenseResult.success === true) {
        const defenseDecision = {
          reason: assessment.reason,
          targetSizeClass:
            assessment.targetSizeClass,
          defensePower: assessment.defensePower,
          threatPower: assessment.threatPower,
          requiredOvermatch:
            assessment.requiredOvermatch,
          participatingFleetCount:
            participatingFleets.length,
          participatingFleetIDs:
            participatingFleets.map(
              (participatingFleet) =>
                toInt(
                  participatingFleet.fleetID,
                  0,
                ),
            ),
          decidedAtMs: now,
        };
        for (const participatingFleet of participatingFleets) {
          participatingFleet.state = "defending";
          participatingFleet.resumeAtMs = 0;
          participatingFleet.lastAggressorID =
            aggressorEntityID;
          participatingFleet.lastAggressedAtMs =
            aggressionEventAtMs || now;
          participatingFleet.lastProcessedAggressionAtMs =
            aggressionEventAtMs || now;
          participatingFleet.responseTargetID =
            aggressorEntityID;
          participatingFleet.defenseDecision = {
            ...defenseDecision,
          };
        }
        return {
          success: true,
          data: {
            standingClass: null,
            standingValue: 0,
            defended: true,
            defenseDecision:
              defenseDecision,
            defensiveFlightCount: toInt(
              defenseResult.data &&
                defenseResult.data.flightCount,
              0,
            ),
            retreatedCount: 0,
            responseSpawnedCount: 0,
            responseSelectionName: null,
          },
        };
      }
      assessment.reason =
        defenseResult.errorMsg ||
        "DEFENSE_LAUNCH_FAILED";
    }

    const retreatedCount = retreatFleetToOrigin(
      fleetRecord,
      {
        state:
          options.panic === true
            ? "panic"
            : "aggressed",
        resumeAtMs:
          now +
          Math.max(
            1_000,
            toInt(
              config
                .miningNpcManagedDefenseRetreatCooldownMs,
              DEFAULT_MANAGED_MINING_DEFENSE_RETREAT_COOLDOWN_MS,
            ),
          ),
        scene,
        hooks: options.hooks,
        nowMs: now,
        holdEscortDuty: options.panic !== true,
        reason: String(
          assessment.reason || "unsafe_threat",
        ).toLowerCase(),
        // Who to leave the hulls that cannot run fighting. A panic order deliberately does not
        // name one -- see engageTackledFleetHulls.
        aggressorEntityID:
          options.panic === true ? 0 : aggressorEntityID,
      },
    );
    fleetRecord.defenseDecision = {
      reason:
        assessment.reason || "UNSAFE_THREAT",
      targetSizeClass:
        assessment.targetSizeClass || null,
      decidedAtMs: now,
    };
    return {
      success: true,
      data: {
        standingClass: null,
        standingValue: 0,
        defended: false,
        defenseDecision:
          fleetRecord.defenseDecision,
        retreatedCount,
        responseSpawnedCount: 0,
        responseSelectionName: null,
      },
    };
  }

  const autoResumeDelayMs = Math.max(
    0,
    toInt(
      config.miningNpcFleetAutoResumeDelayMs,
      0,
    ),
  );
  const responsePlan = resolveResponsePlan(scene, fleetRecord, aggressorEntity, {
    amount: options.responseAmount,
    profileQuery: options.responseQuery,
  });
  const retreatedCount = retreatFleetToOrigin(fleetRecord, {
    state: options.panic === true ? "panic" : "aggressed",
    resumeAtMs: autoResumeDelayMs > 0 ? (now + autoResumeDelayMs) : 0,
    scene,
    hooks: options.hooks,
    nowMs: now,
    holdEscortDuty: options.panic !== true,
    reason: "aggression",
    // Ambient living-universe miners take this branch. They get no threat assessment at all, so
    // this is the only place the hull that cannot leave is told who is holding it.
    aggressorEntityID:
      options.panic === true
        ? 0
        : normalizePositiveInteger(aggressorEntity.itemID, 0),
  });
  fleetRecord.lastAggressorID = normalizePositiveInteger(aggressorEntity.itemID, 0);
  fleetRecord.lastAggressedAtMs = aggressionEventAtMs || now;
  fleetRecord.lastProcessedAggressionAtMs = aggressionEventAtMs || now;
  fleetRecord.responseTargetID = normalizePositiveInteger(aggressorEntity.itemID, 0);

  let responseSpawnedCount = 0;
  let responseSelectionName = fleetRecord.responseSelectionName || null;
  const cooldownMs = getResponseCooldownMs();
  const hasDeployableResponse =
    responsePlan.amount > 0 &&
    String(responsePlan.profileQuery || "").trim().length > 0;
  const canSpawnResponse =
    hasDeployableResponse &&
    (
      fleetRecord.lastResponseAtMs <= 0 ||
      cooldownMs <= 0 ||
      now - fleetRecord.lastResponseAtMs >= cooldownMs ||
      fleetRecord.responseEntityIDs.length <= 0
    );

  if (canSpawnResponse) {
    const spawnResult = spawnResponseWingForFleet(
      scene,
      fleetRecord,
      aggressorEntity,
      responsePlan,
      { nowMs: now },
    );
    if (!spawnResult.success) {
      return spawnResult;
    }
    responseSpawnedCount = Array.isArray(spawnResult.data && spawnResult.data.spawnedEntityIDs)
      ? spawnResult.data.spawnedEntityIDs.length
      : 0;
    responseSelectionName = spawnResult.data && spawnResult.data.selectionName
      ? spawnResult.data.selectionName
      : responseSelectionName;
  } else if (fleetRecord.responseEntityIDs.length > 0) {
    issueResponseOrders(
      fleetRecord.responseEntityIDs,
      normalizePositiveInteger(aggressorEntity.itemID, 0),
    );
    fleetRecord.responseDespawnAtMs = now + getResponseRetreatDelayMs();
  }

  return {
    success: true,
    data: {
      standingClass:
        responsePlan.standingProfile && responsePlan.standingProfile.standingClass
          ? responsePlan.standingProfile.standingClass
          : null,
      standingValue:
        responsePlan.standingProfile && Number.isFinite(responsePlan.standingProfile.standing)
          ? responsePlan.standingProfile.standing
          : 0,
      retreatedCount,
      responseSpawnedCount,
      responseSelectionName,
    },
  };
}

function handleMiningFleetCommand(session, argumentText) {
  if (!session || !session.characterID || !session._space) {
    return {
      success: false,
      message: "You must be in space before using /npcminer.",
    };
  }

  const parsedArguments = parseMiningFleetCommandArguments(
    argumentText,
    Math.max(1, toInt(config.miningNpcFleetDefaultCount, DEFAULT_MINING_FLEET_COUNT)),
  );
  if (!parsedArguments.success) {
    return {
      success: false,
      message: "Usage: /npcminer [amount] [profile|pool|group] or /npcminer ice [amount]",
    };
  }
  if (parsedArguments.amount > MAX_MINING_NPC_COMMAND_SPAWN_COUNT) {
    return {
      success: false,
      message: `Mining fleet spawn count must be between 1 and ${MAX_MINING_NPC_COMMAND_SPAWN_COUNT}.`,
    };
  }

  const scene = resolveSessionScene(session);
  let centerTarget = buildSpawnTarget(scene, session);
  if (parsedArguments.resourceKind === "ice") {
    const iceTargetEntry = resolveNearestMineableTargetForKind(
      scene,
      centerTarget,
      "ice",
    );
    if (!iceTargetEntry || !iceTargetEntry.entity) {
      return {
        success: false,
        message: "No active ice asteroid is available in your current grid.",
      };
    }
    centerTarget = iceTargetEntry.entity;
  }
  const spawnResult = spawnMiningFleetInternal(scene, {
    systemID: session._space.systemID,
    centerTarget,
    preferredTargetID: normalizePositiveInteger(session._space.shipID, 0),
    minerAmount: parsedArguments.amount,
    minerQuery: parsedArguments.query || String(config.miningNpcFleetProfileOrPool || ""),
    haulerAmount: Math.max(0, toInt(config.miningNpcHaulerDefaultCount, DEFAULT_MINING_HAULER_COUNT)),
    haulerQuery: String(config.miningNpcHaulerProfileOrPool || ""),
  });
  if (!spawnResult.success || !spawnResult.data) {
    const suggestions = Array.isArray(spawnResult && spawnResult.suggestions)
      ? ` Suggestions: ${spawnResult.suggestions.join(", ")}`
      : "";
    return {
      success: false,
      message: `Mining fleet spawn failed: ${spawnResult.errorMsg || "UNKNOWN_ERROR"}.${suggestions}`.trim(),
    };
  }

  const fleetRecord = createMiningFleetRecord({
    source: "gm",
    createdByCharacterID: session.characterID,
    systemID: session._space.systemID,
    sceneKey: scene.sceneKey || scene.sceneDescriptor && scene.sceneDescriptor.sceneKey,
    sceneKind: scene.sceneKind || scene.sceneDescriptor && scene.sceneDescriptor.sceneKind,
    instanceID: scene.sceneDescriptor && scene.sceneDescriptor.instanceID,
    targetShipID: session._space.shipID,
    minerEntityIDs: spawnResult.data.minerEntityIDs,
    haulerEntityIDs: spawnResult.data.haulerEntityIDs,
    resourceKind: resolveSpawnedMiningResourceKind(
      scene,
      spawnResult.data.minerEntityIDs,
      parsedArguments.resourceKind,
    ),
    expiresAtMs: getSceneClockMs(scene) + MINING_FLEET_LIFETIME_MS,
    originAnchor: spawnResult.data.originAnchor,
    spawnSelectionName:
      spawnResult.data.minerSpawnResult &&
      spawnResult.data.minerSpawnResult.data &&
      spawnResult.data.minerSpawnResult.data.selectionName,
    haulerSelectionName:
      spawnResult.data.haulerSpawnResult &&
      spawnResult.data.haulerSpawnResult.data &&
      spawnResult.data.haulerSpawnResult.data.selectionName,
  });
  return {
    success: true,
    message: [
      `Spawned mining fleet ${fleetRecord.fleetID} with ${fleetRecord.minerEntityIDs.length} miner hull${fleetRecord.minerEntityIDs.length === 1 ? "" : "s"}.`,
      fleetRecord.haulerEntityIDs.length > 0
        ? `Attached ${fleetRecord.haulerEntityIDs.length} hauler hull${fleetRecord.haulerEntityIDs.length === 1 ? "" : "s"}.`
        : "No hauler wing was attached.",
      `Resource: ${fleetRecord.resourceKind || "mixed"}.`,
      `Selection: ${fleetRecord.spawnSelectionName || parsedArguments.query || resolveMiningFleetQuery(scene, "", session._space.systemID)}.`,
      "The fleet is transient only, will not persist across restart, and departs after 2 hours.",
    ].join(" "),
  };
}

// Is this hull held on the grid by a scrambler?
//
// The mining layer had no tackle awareness at all -- the one place it looked at hostile modules
// was a static list of group IDs used to *refuse* a fight. This is the same
// `hostileModuleRuntime.isEntityWarpScrambled` the living-universe combat pin reads, deliberately
// rather than a second implementation: a hull that cannot leave is one fact, and two subsystems
// disagreeing about it is two different ships on one grid.
function isFleetHullTackled(scene, entityID) {
  const entity = scene && typeof scene.getEntityByID === "function"
    ? scene.getEntityByID(normalizePositiveInteger(entityID, 0))
    : null;
  if (!entity) {
    return false;
  }
  try {
    return getHostileModuleRuntime().isEntityWarpScrambled(entity) === true;
  } catch (_error) {
    // No scramble runtime is a world with no tackle in it, which is the old behaviour.
    return false;
  }
}

function retreatFleetToOrigin(fleetRecord, options = {}) {
  if (!fleetRecord) {
    return 0;
  }
  // LU: a crew that leaves its site drops the employer's orders for single hulls.
  crewShipOrders.clearShipOrders(fleetRecord);
  if (options.scene) {
    const returnTarget =
      options.scene.getEntityByID(
        toInt(fleetRecord.activeAsteroidID, 0),
      ) ||
      options.scene.getEntityByID(
        toInt(fleetRecord.targetShipID, 0),
      ) ||
      null;
    const returnPosition =
      returnTarget && returnTarget.position ||
      buildFleetReferencePosition(
        options.scene,
        fleetRecord,
      );
    if (returnPosition) {
      fleetRecord.retreatSitePosition =
        cloneVector(returnPosition);
    }
  }
  recallFleetMiningDrones(options.scene || null, fleetRecord, options.reason || "retreat");
  recallManagedFleetDefensiveDrones(
    options.scene || null,
    fleetRecord,
    options.reason || "retreat",
  );
  if (
    !fleetRecord.originAnchor ||
    !fleetRecord.originAnchor.position
  ) {
    return 0;
  }
  // Item 24: combat hulls with the owner or an op hull still shot on grid stay and fight.
  const dutyHullIDs = options.holdEscortDuty !== true ? [] : holdOpEscortDutyThroughRetreat(
    options.scene || null,
    fleetRecord,
    toInt(options.nowMs, 0),
  );
  clearFleetManualOrders([
    ...(Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
  ].filter((entityID) => !dutyHullIDs.includes(entityID)));
  if (options.scene && options.hooks) {
    deactivateMiningModulesForFleet(
      options.scene,
      fleetRecord,
      options.hooks,
      options.reason || "state",
    );
  }
  if (options.scene) {
    deactivateMiningSupportBursts(
      options.scene,
      fleetRecord,
      options.hooks || null,
      options.reason || "state",
    );
  }
  const entityIDs = [
    ...(Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
    ...(Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
  ].filter((entityID) => !dutyHullIDs.includes(entityID));
  let retreatedCount = 0;
  const failedEntityIDs = [];
  const errors = [];
  const pinnedEntityIDs = [];
  for (const entityID of entityIDs) {
    if (!npcService.getControllerByEntityID(entityID)) {
      continue;
    }
    // A tackled hull cannot leave, so it stops trying to and starts shooting.
    //
    // This is the same question the living-traffic combat pin asks from the other side --
    // `isEntityWarpScrambled` is the shared predicate, and the pin reads it to mean "stop
    // moving this flight along" where the miner reads it to mean "stop trying to run". Before
    // this the scrambled hull was handed the same warp as everyone else, failed it, and then
    // sat on the belt doing nothing, which is why catching one miner used to be free.
    if (isFleetHullTackled(options.scene, entityID)) {
      pinnedEntityIDs.push(entityID);
      continue;
    }
    const warpResult = npcService.runtime.warpToPoint(entityID, fleetRecord.originAnchor.position, {
      forceImmediateStart: true,
      broadcastWarpStartToVisibleSessions: true,
      warpSender: "mining:origin-retreat",
      visibilitySuppressMs: 250,
    });
    if (warpResult && warpResult.success === true) {
      retreatedCount += 1;
    } else {
      failedEntityIDs.push(entityID);
      errors.push({
        entityID,
        errorMsg:
          warpResult &&
            warpResult.errorMsg ||
          "NPC_WARP_FAILED",
      });
    }
  }
  fleetRecord.state = String(options.state || "retreating");
  fleetRecord.resumeAtMs = Math.max(0, toInt(options.resumeAtMs, 0));
  fleetRecord.retreatWarpPendingEntityIDs =
    failedEntityIDs;
  fleetRecord.nextRetreatWarpRetryAtMs =
    failedEntityIDs.length > 0
      ? Math.max(
          0,
          toInt(
            options.nowMs,
            options.scene &&
              typeof options.scene.getCurrentSimTimeMs ===
                "function"
              ? options.scene.getCurrentSimTimeMs()
              : Date.now(),
          ),
        ) + 1_000
      : 0;
  fleetRecord.lastRetreatWarpErrors = errors;
  fleetRecord.nextThinkAtMs = 0;
  // Everyone who could leave has left. Whoever is still here is here because a player is holding
  // them, so they fight -- but only when the retreat names an aggressor. A panic order or a
  // proactive threat scan runs this path with nobody to shoot at, and arming a hull then would
  // turn a spooked mining wing into an aggressor over a scanner contact.
  fleetRecord.tackledEntityIDs = pinnedEntityIDs;
  const aggressorEntityID = normalizePositiveInteger(
    options.aggressorEntityID,
    normalizePositiveInteger(fleetRecord.responseTargetID, 0),
  );
  if (pinnedEntityIDs.length > 0 && aggressorEntityID > 0) {
    // #85: the held hulls fight while pointed at the exit their wing warped to (the origin anchor).
    engageTackledFleetHulls(
      pinnedEntityIDs,
      aggressorEntityID,
      fleetRecord.originAnchor && fleetRecord.originAnchor.position,
    );
  }
  return retreatedCount;
}

// Arm a hull that has been left behind and point it at whoever is holding it.
//
// The same shape as `issueResponseOrders`, which is how a spawned response wing is armed, with
// two deliberate differences: the orbit is tight because a mining hull has no business closing,
// and the leash is short because a miner that chases is a miner that dies somewhere its fleet
// cannot come back for it. `autoActivateWeapons` is the gate on the weapon lane *and* on
// `syncNpcHostileModules`, so this is also what makes its mid and low slots cycle.
//
// #85: `exitPoint` is where the fleet's other hulls warped to. A held hull takes its attack order
// with movementMode "alignout" and that point, so it fights while flying at its exit instead of
// orbiting the player that holds it, and warps there once the tackle breaks. No usable point
// (no origin anchor) keeps the old tight orbit.
function engageTackledFleetHulls(entityIDs, aggressorEntityID, exitPoint = null) {
  const exit =
    exitPoint &&
    Number.isFinite(Number(exitPoint.x)) &&
    Number.isFinite(Number(exitPoint.y)) &&
    Number.isFinite(Number(exitPoint.z))
      ? { x: Number(exitPoint.x), y: Number(exitPoint.y), z: Number(exitPoint.z) }
      : null;
  for (const entityID of Array.isArray(entityIDs) ? entityIDs : []) {
    npcService.setBehaviorOverrides(entityID, {
      autoAggro: true,
      autoActivateWeapons: true,
      autoAggroTargetClasses: [ENTITY_TYPE.PLAYER],
      targetPreference: "preferredTargetThenNearestPlayer",
      movementMode: "orbit",
      orbitDistanceMeters: 2_500,
      followRangeMeters: 2_000,
      aggressionRangeMeters: 100_000,
      idleAnchorOrbit: false,
      returnToHomeWhenIdle: false,
      leashRangeMeters: 30_000,
    });
    npcService.issueManualOrder(entityID, {
      type: "attack",
      targetID: aggressorEntityID,
      allowWeapons: true,
      keepLock: true,
      movementMode: exit ? "alignout" : "orbit",
      ...(exit ? { gotoPoint: exit } : {}),
      orbitDistanceMeters: 2_500,
    });
    const controller = npcService.getControllerByEntityID(entityID);
    if (controller) {
      controller.preferredTargetID = aggressorEntityID;
      controller.lastAggressorID = aggressorEntityID;
    }
    npcService.wakeNpcController(entityID, 0);
  }
}

function retryPendingFleetRetreat(
  scene,
  fleetRecord,
  now = Date.now(),
) {
  const pendingEntityIDs = [
    ...new Set(
      (
        Array.isArray(
          fleetRecord &&
            fleetRecord.retreatWarpPendingEntityIDs,
        )
          ? fleetRecord.retreatWarpPendingEntityIDs
          : []
      )
        .map((entityID) =>
          normalizePositiveInteger(entityID, 0))
        .filter((entityID) => entityID > 0),
    ),
  ];
  if (
    !fleetRecord ||
    pendingEntityIDs.length <= 0 ||
    !fleetRecord.originAnchor ||
    !fleetRecord.originAnchor.position
  ) {
    return {
      attemptedCount: 0,
      startedCount: 0,
      pendingCount: pendingEntityIDs.length,
    };
  }
  const retryAtMs = Math.max(
    0,
    toInt(fleetRecord.nextRetreatWarpRetryAtMs, 0),
  );
  if (retryAtMs > now) {
    return {
      attemptedCount: 0,
      startedCount: 0,
      pendingCount: pendingEntityIDs.length,
    };
  }

  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  const remainingEntityIDs = [];
  const errors = [];
  let attemptedCount = 0;
  let startedCount = 0;
  for (const entityID of pendingEntityIDs) {
    if (!npcService.getControllerByEntityID(entityID)) {
      continue;
    }
    const entity =
      scene &&
      typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(entityID)
        : null;
    if (
      entity &&
      (
        entity.mode === "WARP" ||
        entity.sessionlessWarpIngress
      )
    ) {
      remainingEntityIDs.push(entityID);
      continue;
    }
    attemptedCount += 1;
    const warpResult = npcService.runtime.warpToPoint(
      entityID,
      fleetRecord.originAnchor.position,
      {
        forceImmediateStart: true,
        broadcastWarpStartToVisibleSessions: true,
        warpSender: "mining:retreat-retry",
        visibilitySuppressMs: 250,
        ingressDurationMs,
      },
    );
    if (warpResult && warpResult.success === true) {
      startedCount += 1;
    } else {
      remainingEntityIDs.push(entityID);
      errors.push({
        entityID,
        errorMsg:
          warpResult &&
            warpResult.errorMsg ||
          "NPC_WARP_FAILED",
      });
    }
  }
  fleetRecord.retreatWarpPendingEntityIDs =
    remainingEntityIDs;
  fleetRecord.nextRetreatWarpRetryAtMs =
    remainingEntityIDs.length > 0
      ? Math.max(0, toInt(now, Date.now())) + 1_000
      : 0;
  fleetRecord.lastRetreatWarpErrors = errors;
  return {
    attemptedCount,
    startedCount,
    pendingCount: remainingEntityIDs.length,
  };
}

function handleMiningFleetAggroCommand(session, argumentText, options = {}) {
  if (!session || !session.characterID || !session._space) {
    return {
      success: false,
      message: "You must be in space before using /npcmineraggro.",
    };
  }

  const scene = resolveSessionScene(session);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return {
      success: false,
      message: "No tracked mining fleets are active in your current system.",
    };
  }

  const parsedArguments = parseNpcSpawnArguments(
    argumentText,
    Math.max(1, toInt(config.miningNpcResponseDefaultCount, DEFAULT_MINING_RESPONSE_COUNT)),
  );
  if (!parsedArguments.success) {
    return {
      success: false,
      message: "Usage: /npcmineraggro [amount] [profile|pool|group]",
    };
  }
  if (parsedArguments.amount > MAX_MINING_NPC_COMMAND_SPAWN_COUNT) {
    return {
      success: false,
      message: `Mining response spawn count must be between 1 and ${MAX_MINING_NPC_COMMAND_SPAWN_COUNT}.`,
    };
  }

  const aggressorEntity = scene && scene.getEntityByID(
    normalizePositiveInteger(session._space.shipID, 0),
  );
  if (!scene || !aggressorEntity) {
    return {
      success: false,
      message: "Unable to resolve your active ship for /npcmineraggro.",
    };
  }

  let retreatedCount = 0;
  let responseSpawnedCount = 0;
  let lastSelectionName = null;
  let lastStandingClass = null;
  for (const fleetRecord of fleets) {
    const aggressionResult = triggerFleetAggression(scene, fleetRecord, {
      aggressorEntity,
      responseAmount: parsedArguments.amount,
      responseQuery:
        parsedArguments.query ||
        String(config.miningNpcResponseProfileOrPool || DEFAULT_MINING_RESPONSE_QUERY),
      panic: options.panic === true,
      force: true,
      nowMs: Date.now(),
      aggressionEventAtMs: Date.now(),
    });
    if (!aggressionResult.success) {
      return {
        success: false,
        message: `Mining response spawn failed: ${aggressionResult.errorMsg || "UNKNOWN_ERROR"}.`,
      };
    }
    retreatedCount += Math.max(0, toInt(aggressionResult.data && aggressionResult.data.retreatedCount, 0));
    responseSpawnedCount += Math.max(
      0,
      toInt(aggressionResult.data && aggressionResult.data.responseSpawnedCount, 0),
    );
    if (aggressionResult.data && aggressionResult.data.responseSelectionName) {
      lastSelectionName = aggressionResult.data.responseSelectionName;
    }
    if (aggressionResult.data && aggressionResult.data.standingClass) {
      lastStandingClass = aggressionResult.data.standingClass;
    }
  }

  return {
    success: true,
    message: [
      `Simulated aggression against ${fleets.length} tracked mining fleet${fleets.length === 1 ? "" : "s"}.`,
      retreatedCount > 0
        ? `${retreatedCount} miner/hauler hull${retreatedCount === 1 ? "" : "s"} initiated retreat warp.`
        : "No miner retreat warp was needed.",
      responseSpawnedCount > 0
        ? `Spawned ${responseSpawnedCount} response hull${responseSpawnedCount === 1 ? "" : "s"} from ${lastSelectionName || parsedArguments.query || String(config.miningNpcResponseProfileOrPool || DEFAULT_MINING_RESPONSE_QUERY)}.`
        : "No additional response hulls were required.",
      lastStandingClass
        ? `Standing class resolved as ${lastStandingClass}.`
        : "Standing class resolution was unavailable.",
    ].join(" "),
  };
}

function handleMiningFleetClearCommand(session) {
  const systemID = normalizePositiveInteger(
    session &&
      session._space &&
      session._space.systemID,
    0,
  );
  if (!systemID) {
    return {
      success: false,
      message: "You must be in space before using /npcminerclear.",
    };
  }

  const scene = resolveSessionScene(session);
  if (!scene) {
    return {
      success: false,
      message: "Unable to resolve your current scene for /npcminerclear.",
    };
  }
  const fleets = getMiningFleetsForScene(scene).filter(fleet => !isLivingUniverseFleet(fleet));
  let destroyedCount = 0;
  for (const fleetRecord of fleets) {
    destroyedCount += destroyFleetEntities(fleetRecord, {
      reason: "gm_clear",
    });
    releaseManagedFleetResources(fleetRecord, "gm_clear");
    miningFleetStateByID.delete(fleetRecord.fleetID);
  }

  return {
    success: true,
    message: `Cleared ${fleets.length} tracked mining fleet${fleets.length === 1 ? "" : "s"} and destroyed ${destroyedCount} associated NPC hull${destroyedCount === 1 ? "" : "s"}.`,
  };
}

function formatFleetSummary(scene, fleetRecord) {
  const cargoState = scene ? getFleetCargoState(scene, fleetRecord) : {
    minerUsedVolumeM3: 0,
    minerCapacityM3: 0,
    haulerCapacityM3: 0,
    minerFillRatio: 0,
  };
  const nextHaulerMs = Math.max(
    0,
    toInt(fleetRecord.haulerNextArrivalAtMs, 0) - Date.now(),
  );
  const departsInMs = Math.max(
    0,
    toInt(fleetRecord.expiresAtMs, 0) - getSceneClockMs(scene),
  );
  return [
    `fleet ${fleetRecord.fleetID}`,
    `state=${fleetRecord.state}`,
    `resource=${fleetRecord.resourceKind || "any"}`,
    `departsIn=${Math.ceil(departsInMs / 60_000)}m`,
    `miners=${fleetRecord.minerEntityIDs.length}`,
    `haulers=${fleetRecord.haulerEntityIDs.length}`,
    `response=${fleetRecord.responseEntityIDs.length}`,
    fleetRecord.lastAggressorID > 0
      ? `aggressor=${fleetRecord.lastAggressorID}`
      : "aggressor=none",
    fleetRecord.responseStandingClass
      ? `standing=${fleetRecord.responseStandingClass}`
      : "standing=unknown",
    fleetRecord.haulerEntityIDs.length > 0
      ? `haulerEta=${Math.ceil(nextHaulerMs / 1000)}s`
      : "haulerEta=off",
    `cargo=${cargoState.minerUsedVolumeM3.toFixed(1)}/${cargoState.minerCapacityM3.toFixed(1)}m3`,
  ].join(", ");
}

function handleMiningFleetStatusCommand(session) {
  const systemID = normalizePositiveInteger(
    session &&
      session._space &&
      session._space.systemID,
    0,
  );
  if (!systemID) {
    return {
      success: false,
      message: "You must be in space before using /npcminerstatus.",
    };
  }

  const scene = resolveSessionScene(session);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return {
      success: true,
      message: "No tracked mining fleets are active in your current system.",
    };
  }

  return {
    success: true,
    message: `Tracked mining fleets in system ${systemID}: ${fleets.map((fleetRecord) => formatFleetSummary(scene, fleetRecord)).join("; ")}.`,
  };
}

function handleMiningFleetRetreatCommand(session) {
  const systemID = normalizePositiveInteger(session && session._space && session._space.systemID, 0);
  if (!systemID) {
    return {
      success: false,
      message: "You must be in space before using /npcminerretreat.",
    };
  }
  const scene = resolveSessionScene(session);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return {
      success: false,
      message: "No tracked mining fleets are active in your current system.",
    };
  }
  let retreatedCount = 0;
  for (const fleetRecord of fleets) {
    retreatedCount += retreatFleetToOrigin(fleetRecord, {
      state: "retreating",
    });
  }
  return {
    success: true,
    message: `Retreated ${retreatedCount} miner/hauler hull${retreatedCount === 1 ? "" : "s"} across ${fleets.length} fleet${fleets.length === 1 ? "" : "s"}.`,
  };
}

function handleMiningFleetResumeCommand(session) {
  const systemID = normalizePositiveInteger(session && session._space && session._space.systemID, 0);
  if (!systemID) {
    return {
      success: false,
      message: "You must be in space before using /npcminerresume.",
    };
  }
  const scene = resolveSessionScene(session);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return {
      success: false,
      message: "No tracked mining fleets are active in your current system.",
    };
  }
  for (const fleetRecord of fleets) {
    fleetRecord.state = "mining";
    fleetRecord.resumeAtMs = 0;
    fleetRecord.nextThinkAtMs = 0;
  }
  return {
    success: true,
    message: `Resumed ${fleets.length} tracked mining fleet${fleets.length === 1 ? "" : "s"}.`,
  };
}

function handleMiningFleetHaulCommand(session) {
  const systemID = normalizePositiveInteger(session && session._space && session._space.systemID, 0);
  if (!systemID) {
    return {
      success: false,
      message: "You must be in space before using /npcminerhaul.",
    };
  }
  const scene = resolveSessionScene(session);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return {
      success: false,
      message: "No tracked mining fleets are active in your current system.",
    };
  }
  for (const fleetRecord of fleets) {
    fleetRecord.state = "hauling";
    fleetRecord.nextThinkAtMs = 0;
    fleetRecord.haulCompleteAtMs = 0;
  }
  return {
    success: true,
    message: `Forced hauling behavior on ${fleets.length} tracked mining fleet${fleets.length === 1 ? "" : "s"}.`,
  };
}

function resolveStartupFleetCount() {
  return Math.max(0, toInt(config.miningNpcStartupFleetCount, 0));
}

function handleSceneDisposed(scene) {
  if (!scene) {
    return {
      clearedStartupSeedCount: 0,
      removedFleetCount: 0,
    };
  }

  const sceneDescriptor = scene.sceneDescriptor || {};
  const sceneKey = String(
    scene.sceneKey || sceneDescriptor.sceneKey || scene.systemID || "",
  ).trim();
  let clearedStartupSeedCount = 0;
  if (sceneKey) {
    const startupKeyPrefix = `${sceneKey}:`;
    for (const startupKey of startupSceneSeedSet) {
      if (!String(startupKey).startsWith(startupKeyPrefix)) {
        continue;
      }
      startupSceneSeedSet.delete(startupKey);
      clearedStartupSeedCount += 1;
    }
  }

  let removedFleetCount = 0;
  for (const fleetRecord of getMiningFleetsForScene(scene)) {
    if (!fleetRecord || !miningFleetStateByID.delete(fleetRecord.fleetID)) {
      continue;
    }
    removedFleetCount += 1;
  }

  return {
    clearedStartupSeedCount,
    removedFleetCount,
  };
}

function handleSceneCreated(scene) {
  ensureOreCustodyRestored();
  if (!scene) {
    return;
  }
  const allowedSystemIDs = parseSystemIdList(config.miningNpcStartupSystemIDs);
  if (allowedSystemIDs.length > 0 && !allowedSystemIDs.includes(toInt(scene.systemID, 0))) {
    return;
  }

  const sceneKey = String(
    scene.sceneKey || scene.sceneDescriptor && scene.sceneDescriptor.sceneKey || scene.systemID,
  );
  const startupKey = `${sceneKey}:${resolveStartupFleetCount()}`;
  if (startupSceneSeedSet.has(startupKey)) {
    return;
  }
  startupSceneSeedSet.add(startupKey);

  const fleetCount = resolveStartupFleetCount();
  if (fleetCount <= 0) {
    return;
  }

  ensureSceneMiningState(scene);
  const centerTarget = buildSpawnTarget(scene);
  for (let index = 0; index < fleetCount; index += 1) {
    const operatorKind = "startup_industrial_crew";
    // The mod keyed the operator by numeric systemID. 0.12.6 introduced scene keys precisely
    // because a numeric system can host several instanced scenes, and it re-keyed startupKey
    // on that basis; the operator identity has to follow or two scenes sharing a host system
    // would collide and release each other's managed resources.
    const operatorID = `${sceneKey}:${index + 1}`;
    const minerAmount = Math.max(
      1,
      toInt(
        config.miningNpcStartupFleetMinerCount,
        config.miningNpcFleetDefaultCount ||
          DEFAULT_MINING_FLEET_COUNT,
      ),
    );
    const haulerAmount = Math.max(
      0,
      toInt(
        config.miningNpcStartupFleetHaulerCount,
        config.miningNpcHaulerDefaultCount ||
          DEFAULT_MINING_HAULER_COUNT,
      ),
    );
    const spawnResult = spawnMiningFleetInternal(scene, {
      systemID: scene.systemID,
      centerTarget,
      preferredTargetID: 0,
      minerAmount,
      minerQuery: String(config.miningNpcStartupFleetProfileOrPool || config.miningNpcFleetProfileOrPool || ""),
      haulerAmount,
      haulerQuery: String(config.miningNpcStartupHaulerProfileOrPool || config.miningNpcHaulerProfileOrPool || ""),
      physicalShipLimit: minerAmount + haulerAmount,
      operatorKind,
      operatorID,
    });
    if (!spawnResult.success || !spawnResult.data) {
      continue;
    }
    createMiningFleetRecord({
      scene,
      source: "startup",
      startupKey: `${sceneKey}:${index + 1}`,
      operatorKind,
      operatorID,
      physicalShipLimit: minerAmount + haulerAmount,
      systemID: scene.systemID,
      sceneKey: scene.sceneKey || scene.sceneDescriptor && scene.sceneDescriptor.sceneKey,
      sceneKind: scene.sceneKind || scene.sceneDescriptor && scene.sceneDescriptor.sceneKind,
      instanceID: scene.sceneDescriptor && scene.sceneDescriptor.instanceID,
      targetShipID: 0,
      minerEntityIDs: spawnResult.data.minerEntityIDs,
      haulerEntityIDs: spawnResult.data.haulerEntityIDs,
      resourceKind: resolveSpawnedMiningResourceKind(
        scene,
        spawnResult.data.minerEntityIDs,
        "ore",
      ),
      expiresAtMs: getSceneClockMs(scene) + MINING_FLEET_LIFETIME_MS,
      originAnchor: spawnResult.data.originAnchor,
      onGridSupport: true,
      spawnSelectionName:
        spawnResult.data.minerSpawnResult &&
        spawnResult.data.minerSpawnResult.data &&
        spawnResult.data.minerSpawnResult.data.selectionName,
      haulerSelectionName:
        spawnResult.data.haulerSpawnResult &&
        spawnResult.data.haulerSpawnResult.data &&
        spawnResult.data.haulerSpawnResult.data.selectionName,
    });
  }
}

function deactivateMiningModulesForEntity(scene, entity, hooks, reason = "state") {
  if (!scene || !entity || !hooks || typeof hooks.buildNpcPseudoSession !== "function") {
    return;
  }
  for (const moduleItem of getNpcFittedModuleItems(entity)) {
    const effectRecord =
      typeof hooks.findMiningEffectRecordForModule === "function"
        ? hooks.findMiningEffectRecordForModule(moduleItem)
        : getEffectTypeRecord(toInt(moduleItem && moduleItem.effectID, 0));
    if (!effectRecord) {
      continue;
    }
    const activeEffect = entity.activeModuleEffects instanceof Map
      ? entity.activeModuleEffects.get(toInt(moduleItem.itemID, 0))
      : null;
    if (!activeEffect) {
      continue;
    }
    getNpcCombatPort(scene, hooks).deactivateGenericModule(entity, moduleItem.itemID, {
      reason,
    });
  }
}

function deactivateMiningModulesForFleet(scene, fleetRecord, hooks, reason = "state") {
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) {
      continue;
    }
    deactivateMiningModulesForEntity(scene, entity, hooks, reason);
  }
}

// The haulers that could take ore aboard right now: still in the scene, and out
// of warp. A ship that died on the way, or that is still in the tunnel, is not
// one of them however far past the completion timer the fleet is.
function resolveArrivedHaulerEntities(scene, fleetRecord) {
  const arrived = [];
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs)
    ? fleetRecord.haulerEntityIDs
    : []) {
    const entity = scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(entityID)
      : null;
    if (!entity || entity.mode === "WARP") {
      continue;
    }
    arrived.push(entity);
  }
  return arrived;
}

function fleetHasLivingHauler(scene, fleetRecord) {
  return (Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs)
    ? fleetRecord.haulerEntityIDs
    : []
  ).some((entityID) => Boolean(
    scene && typeof scene.getEntityByID === "function" &&
    scene.getEntityByID(entityID),
  ));
}

// Nobody came for the ore. The miners keep what they have -- so there is nothing
// to write off -- the fleet goes back to work, and the haul is asked for again
// after the ordinary repeat delay.
function abandonHaulCycle(scene, fleetRecord, now, reason) {
  log.warn(
    `[MiningFleet] haul cycle abandoned fleet=${toInt(fleetRecord && fleetRecord.fleetID, 0)} reason=${String(reason)}`,
  );
  fleetRecord.haulCompleteAtMs = 0;
  fleetRecord.haulArrivalDeadlineAtMs = 0;
  fleetRecord.pendingHauledVolumeM3 = 0;
  fleetRecord.haulerNextArrivalAtMs = now + getHaulerRepeatDelayMs();
  fleetRecord.state = "mining";
  fleetRecord.nextThinkAtMs = 0;
  return false;
}

// The support hauler unloads at the origin anchor, which is a point in space
// rather than an entity, so arrival there is a distance and not an interaction
// scope. With no anchor position there is nothing to be near, and being out of
// warp is the whole test.
function hasSupportHaulerReachedDropOff(fleetRecord, haulerEntity) {
  if (
    !haulerEntity ||
    haulerEntity.mode === "WARP"
  ) {
    return false;
  }
  const dropOffPosition =
    fleetRecord && fleetRecord.originAnchor && fleetRecord.originAnchor.position;
  if (!dropOffPosition || !haulerEntity.position) {
    return true;
  }
  return (
    distance(haulerEntity.position, dropOffPosition) <=
    MINING_HAULER_DELIVERY_ARRIVAL_RADIUS_METERS
  );
}

function startHaulCycle(scene, fleetRecord, now, hooks) {
  if (!scene || !fleetRecord || fleetRecord.haulerEntityIDs.length <= 0) {
    return false;
  }
  clearFleetManualOrders(fleetRecord.minerEntityIDs);
  deactivateMiningModulesForFleet(scene, fleetRecord, hooks, "cargo");
  const gatherTarget =
    scene.getEntityByID(toInt(fleetRecord.activeAsteroidID, 0)) ||
    scene.getEntityByID(toInt(fleetRecord.targetShipID, 0)) ||
    null;
  const gatherPoint =
    (gatherTarget && gatherTarget.position) ||
    (fleetRecord.originAnchor && fleetRecord.originAnchor.position) ||
    { x: 0, y: 0, z: 0 };
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  for (const [index, entityID] of fleetRecord.haulerEntityIDs.entries()) {
    npcService.runtime.warpToPoint(entityID, buildMiningWarpLandingPoint(
      gatherPoint,
      index,
      fleetRecord.haulerEntityIDs.length,
      Math.max(
        250,
        MINING_HAULER_LANDING_RADIUS_METERS,
      ),
    ), {
      forceImmediateStart: true,
      broadcastWarpStartToVisibleSessions: true,
      warpSender: "mining:haul-gather",
      visibilitySuppressMs: 250,
    });
  }
  fleetRecord.state = "hauling";
  fleetRecord.haulerNextArrivalAtMs = 0;
  fleetRecord.haulCompleteAtMs =
    now +
    ingressDurationMs +
    Math.max(
      500,
      DEFAULT_MINING_HAULER_UNLOAD_DURATION_MS,
    );
  fleetRecord.haulArrivalDeadlineAtMs =
    fleetRecord.haulCompleteAtMs + MINING_HAUL_ARRIVAL_GRACE_MS;
  fleetRecord.nextThinkAtMs = fleetRecord.haulCompleteAtMs;
  return true;
}

function completeHaulCycle(scene, fleetRecord, now) {
  // The completion timer says the haul *should* be over; a hauler in reach of
  // the miner says it happened. Only the second one empties a hold.
  if (toFiniteNumber(fleetRecord.haulArrivalDeadlineAtMs, 0) <= 0) {
    fleetRecord.haulArrivalDeadlineAtMs = now + MINING_HAUL_ARRIVAL_GRACE_MS;
  }
  const arrivedHaulers = resolveArrivedHaulerEntities(scene, fleetRecord);
  if (arrivedHaulers.length <= 0) {
    const haulerStillFlying = fleetHasLivingHauler(scene, fleetRecord);
    if (
      haulerStillFlying &&
      now < toFiniteNumber(fleetRecord.haulArrivalDeadlineAtMs, 0)
    ) {
      // Late out of warp rather than lost. The fleet thinks again on its
      // ordinary interval, so this is a wait and not a reschedule.
      return false;
    }
    return abandonHaulCycle(
      scene,
      fleetRecord,
      now,
      haulerStillFlying ? "hauler_never_arrived" : "hauler_lost",
    );
  }
  // Upstream 261028: a retry carries what an earlier pass already unloaded.
  let hauledVolumeM3 = Number(fleetRecord.pendingHauledVolumeM3 || 0);
  let strandedMinerCount = 0;
  let remaining = false;
  for (const entityID of Array.isArray(fleetRecord && fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) {
      continue;
    }
    const collectingHauler = arrivedHaulers.find(
      (candidate) => canEntitiesInteractLocally(candidate, entity),
    ) || null;
    if (!collectingHauler) {
      strandedMinerCount += 1;
      continue;
    }
    // Upstream 261028: an interrupted extraction or wreck handoff settles before
    // the hold is sealed, and one that will not settle is retried, not skipped.
    if (!settleNpcMiningCommitsForHold(entity)) {
      remaining = true;
      continue;
    }
    hauledVolumeM3 += sealAndDeliverNpcOreHold(fleetRecord, entity, {
      nowMs: now,
      sourceKind: "miner_hold",
      destinationID: toInt(
        fleetRecord.originAnchor && fleetRecord.originAnchor.stationID,
        0,
      ),
      trigger: "haul_cycle_pickup",
    }).volumeM3;
  }
  if (strandedMinerCount > 0) {
    log.warn(
      `[MiningFleet] haul cycle left ${strandedMinerCount} miner(s) unserviced ` +
      `fleet=${toInt(fleetRecord.fleetID, 0)}`,
    );
  }
  if (remaining) {
    fleetRecord.pendingHauledVolumeM3 = hauledVolumeM3;
    fleetRecord.nextThinkAtMs = now + 1000;
    return false;
  }
  fleetRecord.pendingHauledVolumeM3 = 0;
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  if (fleetRecord.originAnchor && fleetRecord.originAnchor.position) {
    for (const haulerEntity of arrivedHaulers) {
      npcService.runtime.warpToPoint(haulerEntity.itemID, fleetRecord.originAnchor.position, {
        forceImmediateStart: true,
        broadcastWarpStartToVisibleSessions: true,
        warpSender: "mining:haul-complete",
        visibilitySuppressMs: 250,
      });
    }
  }
  fleetRecord.lastHauledVolumeM3 = hauledVolumeM3;
  fleetRecord.lastHauledAtMs = now;
  fleetRecord.haulerNextArrivalAtMs = now + getHaulerRepeatDelayMs();
  fleetRecord.haulCompleteAtMs = 0;
  fleetRecord.haulArrivalDeadlineAtMs = 0;
  fleetRecord.state = "haulereturn";
  fleetRecord.haulerReturnAtMs = now + ingressDurationMs;
  fleetRecord.nextThinkAtMs = fleetRecord.haulerReturnAtMs;
  return true;
}

function shouldTriggerHauling(scene, fleetRecord, noAsteroidsRemain = false, now = Date.now()) {
  if (!scene || !fleetRecord || fleetRecord.haulerEntityIDs.length <= 0) {
    return false;
  }
  if (
    toFiniteNumber(fleetRecord.haulerNextArrivalAtMs, 0) > 0 &&
    now < toFiniteNumber(fleetRecord.haulerNextArrivalAtMs, 0)
  ) {
    return false;
  }
  const cargoState = getFleetCargoState(scene, fleetRecord);
  const thresholdRatio = Math.max(
    0.01,
    Math.min(
      1,
      toFiniteNumber(
        config.miningNpcHaulThresholdRatio,
        DEFAULT_MINING_HAUL_THRESHOLD_RATIO,
      ),
    ),
  );
  if (noAsteroidsRemain && cargoState.minerUsedVolumeM3 > 0) {
    return true;
  }
  return cargoState.minerFillRatio >= thresholdRatio;
}

function getManagedRetreatCooldownMs() {
  return Math.max(
    1_000,
    toInt(
      config
        .miningNpcManagedDefenseRetreatCooldownMs,
      DEFAULT_MANAGED_MINING_DEFENSE_RETREAT_COOLDOWN_MS,
    ),
  );
}

function isManagedRetreatThreatStillPresent(
  scene,
  fleetRecord,
  now,
) {
  const guardian =
    resolveManagedCrewGuardian(scene, fleetRecord);
  const scanRangeMeters = Math.max(
    0,
    toFiniteNumber(
      config.miningNpcManagedDefenseScanRangeMeters,
      DEFAULT_MANAGED_MINING_DEFENSE_SCAN_RANGE_METERS,
    ),
  );
  const sitePosition =
    fleetRecord.retreatSitePosition ||
    (
      scene.getEntityByID(
        toInt(fleetRecord.activeAsteroidID, 0),
      ) ||
      scene.getEntityByID(
        toInt(fleetRecord.targetShipID, 0),
      ) ||
      {}
    ).position ||
    null;
  const interactionSource =
    getFleetEntities(scene, fleetRecord)[0] ||
    null;
  const lastAggressor = scene.getEntityByID(
    toInt(fleetRecord.lastAggressorID, 0),
  );
  if (
    lastAggressor &&
    // A crew that only ever *saw* this hostile has no reason to keep hiding
    // once its employer is back on the site.
    !(
      guardian &&
      fleetRecord.lastAggressionProactive === true
    ) &&
    (
      !interactionSource ||
      canEntitiesInteractLocally(
        interactionSource,
        lastAggressor,
      )
    ) &&
    (
      !sitePosition ||
      !lastAggressor.position ||
      distance(
        sitePosition,
        lastAggressor.position,
      ) <= scanRangeMeters
    )
  ) {
    return {
      entity: lastAggressor,
      reason: "LAST_AGGRESSOR_PRESENT",
    };
  }
  if (guardian) {
    return null;
  }
  const proactiveThreat =
    scanManagedIndustrialFleetThreat(
      scene,
      fleetRecord,
      now,
    );
  return proactiveThreat && proactiveThreat.entity
    ? {
        entity: proactiveThreat.entity,
        reason: "HOSTILE_NPC_PRESENT",
      }
    : null;
}

function warpManagedFleetBackToAssignedSite(
  scene,
  fleetRecord,
  now,
) {
  const targetEntity =
    scene.getEntityByID(
      toInt(fleetRecord.activeAsteroidID, 0),
    ) ||
    scene.getEntityByID(
      toInt(fleetRecord.targetShipID, 0),
    ) ||
    null;
  const targetPosition =
    targetEntity && targetEntity.position ||
    fleetRecord.retreatSitePosition ||
    null;
  if (!targetPosition) {
    return false;
  }
  const entityIDs = getFleetEntityIDs(fleetRecord);
  const ingressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  for (
    const [index, entityID] of entityIDs.entries()
  ) {
    if (
      !npcService.getControllerByEntityID(entityID)
    ) {
      continue;
    }
    npcService.runtime.warpToPoint(
      entityID,
      buildMiningWarpLandingPoint(
        targetPosition,
        index,
        entityIDs.length,
        Math.max(
          500,
          toFiniteNumber(
            config.miningNpcFleetLandingRadiusMeters,
            DEFAULT_MINING_WARP_LANDING_RADIUS_METERS,
          ),
        ),
      ),
      {
        forceImmediateStart: true,
        broadcastWarpStartToVisibleSessions: true,
        warpSender: "mining:site-return",
        visibilitySuppressMs: 250,
        ingressDurationMs,
      },
    );
  }
  fleetRecord.state = "returning_to_site";
  fleetRecord.managedSiteReturnAtMs =
    now + ingressDurationMs;
  fleetRecord.resumeAtMs = 0;
  fleetRecord.lastAggressorID = 0;
  fleetRecord.nextThinkAtMs = 0;
  return true;
}

// Whether `entityID` is something a hired escort may shoot on the owner's
// behalf: present in the scene, not the owner's ship, not the owner's own
// drones or other possessions, and not a member of the wing itself.
function resolveEscortEngagementCandidate(scene, fleetRecord, entityID) {
  const candidateID = toInt(entityID, 0);
  if (!candidateID || candidateID === toInt(fleetRecord.targetShipID, 0)) {
    return null;
  }
  const fleetEntityIDSet = new Set(getFleetEntityIDs(fleetRecord));
  if (fleetEntityIDSet.has(candidateID)) {
    return null;
  }
  const candidate = scene.getEntityByID(candidateID);
  if (!candidate) {
    return null;
  }
  const ownerCharacterID = normalizePositiveInteger(
    fleetRecord.createdByCharacterID,
    0,
  );
  if (
    ownerCharacterID &&
    normalizePositiveInteger(candidate.ownerID, 0) === ownerCharacterID
  ) {
    return null;
  }
  return candidate;
}

// A module cycling on something, as opposed to a lock resting on it. Same
// effect-state signal the auto-targeting missile aggression check reads: a
// weapon family, or a hostile/jammer/superweapon module. Mining and salvaging
// are aimed at things too and are not attacks.
function isOffensiveModuleEffectState(effectState) {
  if (
    !effectState ||
    toInt(effectState.targetID, 0) <= 0 ||
    effectState.miningEffect === true ||
    effectState.salvagerEffect === true
  ) {
    return false;
  }
  return Boolean(
    isTurretCycleWeaponFamily(effectState.weaponFamily) ||
    isMissileWeaponFamily(effectState.weaponFamily) ||
    effectState.hostileModuleEffect === true ||
    effectState.jammerModuleEffect === true ||
    effectState.jammerBurstEffect === true ||
    effectState.superweaponEffect === true,
  );
}

// Whether this hull is shooting `targetID` right now. The whole-grid rule
// reads this one rather than the set below, because it asks about one target
// and runs once per entity on the grid.
function isEntityAttacking(entity, targetID) {
  const attackedID = toInt(targetID, 0);
  if (!entity || attackedID <= 0) {
    return false;
  }
  if (entity.activeModuleEffects instanceof Map) {
    for (const effectState of entity.activeModuleEffects.values()) {
      if (
        toInt(effectState && effectState.targetID, 0) === attackedID &&
        isOffensiveModuleEffectState(effectState)
      ) {
        return true;
      }
    }
  }
  return Boolean(
    entity.kind === "drone" &&
    toInt(entity.droneCombat && entity.droneCombat.targetID, 0) === attackedID,
  );
}

// What this hull is shooting at right now, by entity ID. Guns and launchers
// read as active module effects; a drone carries its own combat task, which is
// where a drone boat's damage lives. Locks are deliberately not consulted: a
// lock is an intention, and a wing that answers intentions opens fire on
// everything its employer looks at.
function collectAttackedEntityIDs(entity) {
  const attackedIDs = new Set();
  if (!entity) {
    return attackedIDs;
  }
  if (entity.activeModuleEffects instanceof Map) {
    for (const effectState of entity.activeModuleEffects.values()) {
      if (isOffensiveModuleEffectState(effectState)) {
        attackedIDs.add(toInt(effectState.targetID, 0));
      }
    }
  }
  const droneTargetID = toInt(
    entity.droneCombat && entity.droneCombat.targetID,
    0,
  );
  if (entity.kind === "drone" && droneTargetID > 0) {
    attackedIDs.add(droneTargetID);
  }
  return attackedIDs;
}

// Every hull flying for a hired crew, in any system. A hireling carries a
// bounty of its own, so bounty alone cannot tell a rat from the mining crew an
// employer is paying to sit on the same belt. Response wings are left out:
// those are hostiles, and shooting them is the point.
function collectHiredCrewEntityIDs() {
  const crewEntityIDs = new Set();
  for (const fleetRecord of miningFleetStateByID.values()) {
    for (const entityID of getFleetEntityIDs(fleetRecord)) {
      crewEntityIDs.add(entityID);
    }
  }
  return crewEntityIDs;
}

// What the wing should be shooting right now, if anything, in the order an
// employer would call it:
//
//   1. Whoever is attacking them.
//   2. Whoever they are attacking.
//   3. Whoever has shot a wing member recently.
//   4. Any rat on the grid.
//
// The first two read guns, not locks. Reading locks is what made the wing open
// fire on everything its employer targeted, including ships they had every
// intention of leaving alone.
//
// Nothing further than ESCORT_ENGAGEMENT_RANGE_METERS from the employer is a
// candidate at all: an engaged hull holds an orbit on its target, so a fight
// picked across the grid is a wing that has left the ship it is paid to guard.
function selectEscortEngagementTarget(scene, fleetRecord, escortTarget, now, options = {}) {
  // Op escort duty (item 24) narrows the same rules: extra hulls count as the employer for
  // rule 1, `accept` filters candidates, `skipAnyRat` drops rule 4. Absent = hired-wing rules.
  const extraProtectedIDs = Array.isArray(options.extraProtectedIDs) ? options.extraProtectedIDs : [];
  const acceptCandidate = typeof options.accept === "function" ? options.accept : null;
  const ownerShipID = toInt(escortTarget && escortTarget.itemID, 0);
  if (ownerShipID <= 0) {
    return null;
  }

  const rangeFromEmployer = (entity) => (
    escortTarget.position && entity && entity.position
      ? distance(escortTarget.position, entity.position)
      : 0
  );
  const asCandidate = (entityID) => {
    const candidate = resolveEscortEngagementCandidate(
      scene,
      fleetRecord,
      entityID,
    );
    return (
      candidate &&
      (!acceptCandidate || acceptCandidate(candidate)) &&
      canEntitiesInteractLocally(escortTarget, candidate) &&
      rangeFromEmployer(candidate) <= ESCORT_ENGAGEMENT_RANGE_METERS
    )
      ? candidate
      : null;
  };
  const nearestToEmployer = (candidates) => candidates
    .filter(Boolean)
    .sort(
      (left, right) => rangeFromEmployer(left) - rangeFromEmployer(right),
    )[0] || null;

  // One read of the grid covers rules 1 and 4. Rules 2 and 3 name their own
  // targets and need no sweep.
  const localEntities = collectManagedFleetLocalEntities(
    scene,
    fleetRecord,
    escortTarget,
  );

  // 1. Anything attacking the employer.
  const employerAttackers = localEntities
    .filter((entity) => isEntityAttacking(entity, ownerShipID) ||
      extraProtectedIDs.some((protectedID) => isEntityAttacking(entity, protectedID)))
    .map((entity) => asCandidate(entity && entity.itemID));
  const defenseTarget = nearestToEmployer(employerAttackers);
  if (defenseTarget) {
    return defenseTarget;
  }

  // 2. Anything the employer is attacking -- with their guns, or with the
  // drones flying for their ship.
  const employerTargetIDs = collectAttackedEntityIDs(escortTarget);
  for (const entity of localEntities) {
    if (
      entity &&
      entity.kind === "drone" &&
      toInt(entity.controllerID, 0) === ownerShipID
    ) {
      for (const attackedID of collectAttackedEntityIDs(entity)) {
        employerTargetIDs.add(attackedID);
      }
    }
  }
  for (const attackedID of employerTargetIDs) {
    const candidate = asCandidate(attackedID);
    if (candidate) {
      return candidate;
    }
  }

  // 3. Whoever shot a wing member recently -- the same controller signal the
  // mining drone defense reads.
  const latestAggression = getLatestFleetAggression(scene, fleetRecord, now);
  if (latestAggression && latestAggression.aggressorEntity) {
    const candidate = asCandidate(latestAggression.aggressorEntity.itemID);
    if (candidate) {
      return candidate;
    }
  }

  if (options.skipAnyRat === true) {
    return null;
  }

  // 4. Any rat. A wing sitting idle beside a belt full of bounties is a wing
  // its employer paid for and is not using.
  const hiredCrewEntityIDs = collectHiredCrewEntityIDs();
  const rats = localEntities
    .filter((entity) => (
      entity &&
      entity.kind === "ship" &&
      entity.nativeNpc === true &&
      toFiniteNumber(entity.bounty, 0) > 0 &&
      !hiredCrewEntityIDs.has(toInt(entity.itemID, 0))
    ))
    .map((entity) => asCandidate(entity && entity.itemID));
  return nearestToEmployer(rats);
}

// Transient drones a wing has in space, by the hull that launched them. They
// are authored from the doctrine bay and cost nothing to replace, so this is
// live-entity bookkeeping rather than a stock ledger.
function getEscortDroneState(fleetRecord) {
  if (
    !fleetRecord.escortDroneEntityIDsByControllerID ||
    typeof fleetRecord.escortDroneEntityIDsByControllerID !== "object"
  ) {
    fleetRecord.escortDroneEntityIDsByControllerID = {};
  }
  return fleetRecord.escortDroneEntityIDsByControllerID;
}

function despawnEscortDrones(scene, fleetRecord) {
  const droneState = getEscortDroneState(fleetRecord);
  let despawnedCount = 0;
  for (const entityIDs of Object.values(droneState)) {
    for (const droneEntityID of Array.isArray(entityIDs) ? entityIDs : []) {
      const droneID = toInt(droneEntityID, 0);
      if (
        droneID > 0 &&
        scene &&
        typeof scene.removeDynamicEntity === "function" &&
        scene.getEntityByID(droneID)
      ) {
        scene.removeDynamicEntity(droneID, {
          broadcast: true,
          persistSpaceState: false,
        });
        despawnedCount += 1;
      }
    }
  }
  fleetRecord.escortDroneEntityIDsByControllerID = {};
  fleetRecord.escortDroneEngagementTargetID = 0;
  return despawnedCount;
}

// The wing's drones. Its guns are the behavior loop's business, but nothing
// launches a drone bay for an escort: the mining defense state machine that
// does it for a crew is bypassed here, and it would refuse anyway -- a crew
// asks whether a fight is survivable and cheap, while an escort has already
// been told to have it.
//
// Drones exist on these hulls for one reason. Medium railguns cannot hit a
// frigate at an orbit, so a Moa with nothing but guns watches the small fast
// half of a belt spawn and does nothing about it. Whichever flight the hull's
// doctrine authored for the target's size class goes out; hulls with no bay,
// or no flight for this size, just shoot.
function syncEscortDroneEngagement(scene, fleetRecord, engagement, now) {
  const engagementTargetID = toInt(engagement && engagement.itemID, 0);
  if (engagementTargetID <= 0) {
    despawnEscortDrones(scene, fleetRecord);
    return { launched: 0 };
  }
  // Retargeting a flight in place is not something the drone runtime exposes
  // for transient NPC drones, and a re-launch is free: the bay is authored.
  if (
    toInt(fleetRecord.escortDroneEngagementTargetID, 0) !== engagementTargetID
  ) {
    despawnEscortDrones(scene, fleetRecord);
  }
  fleetRecord.escortDroneEngagementTargetID = engagementTargetID;

  let droneRuntime;
  try {
    droneRuntime = getManagedDroneRuntime();
  } catch (_error) {
    return { launched: 0 };
  }
  if (typeof droneRuntime.spawnTransientNpcDroneWing !== "function") {
    return { launched: 0 };
  }

  const targetSizeClass = resolveManagedThreatSizeClass(engagement);
  const droneState = getEscortDroneState(fleetRecord);
  const combatEntityIDs = Array.isArray(fleetRecord.combatEntityIDs)
    ? fleetRecord.combatEntityIDs
    : [];
  let launched = 0;
  for (const entityID of combatEntityIDs) {
    const controllerEntity = scene.getEntityByID(toInt(entityID, 0));
    if (!controllerEntity) {
      continue;
    }
    const stateKey = String(toInt(entityID, 0));
    // Drones already out stay out. A dead drone is not replaced mid-fight;
    // the flight goes back up on the next engagement.
    const liveDroneIDs = (
      Array.isArray(droneState[stateKey]) ? droneState[stateKey] : []
    ).filter((droneEntityID) => Boolean(
      scene.getEntityByID(toInt(droneEntityID, 0)),
    ));
    if (liveDroneIDs.length > 0) {
      droneState[stateKey] = liveDroneIDs;
      continue;
    }
    const doctrine = resolveManagedEntityDroneDoctrine(controllerEntity);
    const selectedFlight = selectManagedDefenseFlight(
      doctrine.defenseFlights,
      targetSizeClass,
    );
    const launchCount = Math.max(
      0,
      toInt(
        selectedFlight && (selectedFlight.launchCount ?? selectedFlight.quantity),
        0,
      ),
    );
    const droneTypeID = toInt(
      selectedFlight && (selectedFlight.droneTypeID ?? selectedFlight.typeID),
      0,
    );
    if (launchCount <= 0 || droneTypeID <= 0) {
      delete droneState[stateKey];
      continue;
    }
    const launchResult = droneRuntime.spawnTransientNpcDroneWing(
      scene,
      controllerEntity,
      engagement,
      [{ typeID: droneTypeID, quantity: launchCount }],
      { nowMs: now },
    );
    const droneEntityIDs = Array.isArray(
      launchResult && launchResult.droneEntityIDs,
    )
      ? launchResult.droneEntityIDs.map((droneEntityID) => toInt(droneEntityID, 0))
        .filter((droneEntityID) => droneEntityID > 0)
      : [];
    if (droneEntityIDs.length <= 0) {
      // A wing that cannot get drones out still has its guns.
      delete droneState[stateKey];
      continue;
    }
    droneState[stateKey] = droneEntityIDs;
    launched += droneEntityIDs.length;
  }
  return { launched };
}

// Item 24: an op's escort is a role "combat" hull inside the ONE mining fleet, not a hired
// wing, so tickEscortFleet never ran for it. With the CEO's own ship on grid the combat hulls
// answer pirate NPCs that shoot the CEO, any op hull, or the CEO's targets, with the hired
// wing's rules 1-3 (no any-rat rule). Never police/CONCORD, players or non-pirates.
// Returns true while it holds an order on the combat hulls.
function isOpEscortDutyFleet(fleetRecord) {
  return Boolean(
    fleetRecord &&
    String(fleetRecord.fleetKind || "") !== "escort" &&
    (fleetRecord.operatorKind === "player_corp_op" || fleetRecord.operatorKind === "player_corp_idle") &&
    Array.isArray(fleetRecord.combatEntityIDs) &&
    fleetRecord.combatEntityIDs.length > 0
  );
}

function buildEscortAttackOrder(engagement) {
  return {
    type: "attack",
    targetID: toInt(engagement.itemID, 0),
    movementMode: "orbit",
    orbitDistanceMeters: ESCORT_ENGAGE_ORBIT_METERS,
    followRangeMeters: 0,
    warpFollowRangeMeters: 0,
    allowWeapons: true,
    keepLock: true,
  };
}

const OP_ESCORT_DUTY_STATES = ["mining", "defending", "aggressed", "panic"];
const OP_ESCORT_AWAY_STATES = ["aggressed", "panic"];

function parkOpEscortHull(entityID) {
  const controller = npcService.getControllerByEntityID(entityID);
  if (controller && (controller.manualOrder || controller.nextThinkAtMs !== Number.MAX_SAFE_INTEGER)) {
    controller.manualOrder = null;
    controller.nextThinkAtMs = Number.MAX_SAFE_INTEGER;
  }
}

function resolveOpEscortOwnerShip(scene, fleetRecord) {
  const guardian = resolveManagedCrewGuardian(scene, fleetRecord);
  return guardian && guardian.kind === "owner" ? guardian.entity : null;
}

// Everything the escort defends: every op hull (combat hulls included) and the owner's drones. A
// rat shooting the owner's drone is shooting the owner.
function collectOpEscortProtectedIDs(scene, fleetRecord, ownerShip) {
  const ids = [...getFleetEntityIDs(fleetRecord)];
  const ownerCharacterID = normalizePositiveInteger(fleetRecord.createdByCharacterID, 0);
  const entities = scene && typeof scene.getDynamicEntities === "function" ? scene.getDynamicEntities() : [];
  for (const entity of entities || []) {
    if (!entity || entity.kind !== "drone") {
      continue;
    }
    const ownedByOwner = toInt(entity.controllerID, 0) === toInt(ownerShip && ownerShip.itemID, -1) ||
      (ownerCharacterID > 0 && normalizePositiveInteger(entity.ownerID, 0) === ownerCharacterID);
    if (ownedByOwner) {
      ids.push(toInt(entity.itemID, 0));
    }
  }
  return ids;
}

// The pirate NPC (if any) shooting a protected party right now. Hired-wing rules 1-3, no any-rat.
function selectOpEscortEngagement(scene, fleetRecord, now) {
  const state = String(fleetRecord.state || "");
  const ownerShip = OP_ESCORT_DUTY_STATES.includes(state)
    ? resolveOpEscortOwnerShip(scene, fleetRecord)
    : null;
  if (!ownerShip || ownerShip.mode === "WARP") {
    return null;
  }
  const away = OP_ESCORT_AWAY_STATES.includes(state);
  if (away ? fleetRecord.opEscortHeld !== true : isFleetWarpInProgress(scene, fleetRecord)) {
    return null;
  }
  return selectEscortEngagementTarget(scene, fleetRecord, ownerShip, now, {
    extraProtectedIDs: collectOpEscortProtectedIDs(scene, fleetRecord, ownerShip),
    skipAnyRat: true,
    accept: (candidate) => Boolean(
      candidate.kind === "ship" &&
      candidate.nativeNpc === true &&
      npcHostilityClasses.isPirateNpc(
        candidate,
        npcService.getControllerByEntityID(toInt(candidate.itemID, 0)),
      ),
    ),
  });
}

function syncOpEscortAttackOrders(scene, fleetRecord, engagement, hullIDs) {
  fleetRecord.opEscortDutyTargetID = toInt(engagement.itemID, 0);
  fleetRecord.opEscortReturning = false;
  const desiredOrder = buildEscortAttackOrder(engagement);
  for (const entityID of hullIDs) {
    const hull = scene.getEntityByID(toInt(entityID, 0));
    if (hull && hull.mode !== "WARP") {
      syncFleetManualOrder(entityID, desiredOrder);
    }
  }
}

// A crew retreat (aggression on the crew) must not pull the combat hulls off a fight while the
// owner or an op hull is still shot on grid. Returns the combat hull ids that stay.
function holdOpEscortDutyThroughRetreat(scene, fleetRecord, now) {
  if (!isOpEscortDutyFleet(fleetRecord) || !scene) {
    return [];
  }
  const state = String(fleetRecord.state || "");
  if (!OP_ESCORT_DUTY_STATES.includes(state) || OP_ESCORT_AWAY_STATES.includes(state)) {
    return [];
  }
  const engagement = selectOpEscortEngagement(scene, fleetRecord, now);
  if (!engagement) {
    return [];
  }
  fleetRecord.opEscortHeld = true;
  syncOpEscortAttackOrders(scene, fleetRecord, engagement, fleetRecord.combatEntityIDs);
  return [...fleetRecord.combatEntityIDs];
}

// Only the orders the duty itself issued (an attack on the finished duty target) are cleared; a
// hull's own fight-back at whoever tackles it is none of the duty's business.
function clearOpEscortDutyOrders(hullIDs, dutyTargetID) {
  for (const entityID of hullIDs) {
    const controller = npcService.getControllerByEntityID(entityID);
    const order = controller && controller.manualOrder;
    if (order && order.type === "attack" && toInt(order.targetID, 0) === dutyTargetID) {
      syncFleetManualOrder(entityID, null);
      parkOpEscortHull(entityID);
    }
  }
}

function warpOpEscortHullsToOrigin(fleetRecord, scene) {
  const origin = fleetRecord.originAnchor && fleetRecord.originAnchor.position;
  for (const entityID of fleetRecord.combatEntityIDs) {
    const hull = scene.getEntityByID(toInt(entityID, 0));
    const controller = npcService.getControllerByEntityID(entityID);
    // A hull still holding an order is fighting its tackler: it stays and shoots.
    if (!origin || !hull || !controller || hull.mode === "WARP" || controller.manualOrder) {
      continue;
    }
    npcService.runtime.warpToPoint(entityID, origin, {
      forceImmediateStart: true,
      broadcastWarpStartToVisibleSessions: true,
      warpSender: "mining:origin-retreat",
      visibilitySuppressMs: 250,
    });
  }
}

// After a fight the escort flies back beside the owner (its post) and then stands down.
function tickOpEscortReturnToPost(scene, fleetRecord, ownerShip) {
  const hullIDs = fleetRecord.combatEntityIDs;
  let stillReturning = false;
  for (const entityID of hullIDs) {
    const hull = scene.getEntityByID(toInt(entityID, 0));
    if (!hull || hull.mode === "WARP") {
      continue;
    }
    const controller = npcService.getControllerByEntityID(entityID);
    const order = controller && controller.manualOrder;
    const ownFollow = Boolean(order && order.type === "follow");
    const near = ownerShip && ownerShip.position && hull.position &&
      distance(hull.position, ownerShip.position) <= ESCORT_FOLLOW_RANGE_METERS * 2;
    if (!ownerShip || near) {
      if (ownFollow) {
        syncFleetManualOrder(entityID, null);
        parkOpEscortHull(entityID);
      }
      continue;
    }
    if (!order || ownFollow) {
      syncFleetManualOrder(entityID, {
        type: "follow",
        targetID: toInt(ownerShip.itemID, 0),
        movementMode: "follow",
        orbitDistanceMeters: 0,
        followRangeMeters: ESCORT_FOLLOW_RANGE_METERS,
        warpFollowRangeMeters: 0,
        allowWeapons: false,
        keepLock: false,
      });
      stillReturning = true;
    }
  }
  fleetRecord.opEscortReturning = stillReturning;
}

function tickManagedCrewEscortDuty(scene, fleetRecord, now) {
  if (!isOpEscortDutyFleet(fleetRecord)) {
    return false;
  }
  const hullIDs = fleetRecord.combatEntityIDs;
  const engagement = selectOpEscortEngagement(scene, fleetRecord, now);
  if (engagement) {
    syncOpEscortAttackOrders(scene, fleetRecord, engagement, hullIDs);
    return true;
  }
  const state = String(fleetRecord.state || "");
  const oldTargetID = toInt(fleetRecord.opEscortDutyTargetID, 0);
  if (oldTargetID) {
    fleetRecord.opEscortDutyTargetID = 0;
    clearOpEscortDutyOrders(hullIDs, oldTargetID);
    fleetRecord.opEscortReturning = true;
  }
  if (OP_ESCORT_AWAY_STATES.includes(state)) {
    // The crew is out: the combat hulls follow it once no protected party is shot any more.
    if (fleetRecord.opEscortHeld === true || oldTargetID) {
      fleetRecord.opEscortHeld = false;
      fleetRecord.opEscortReturning = false;
      warpOpEscortHullsToOrigin(fleetRecord, scene);
    }
    return false;
  }
  fleetRecord.opEscortHeld = false;
  if (fleetRecord.opEscortReturning === true) {
    tickOpEscortReturnToPost(scene, fleetRecord, resolveOpEscortOwnerShip(scene, fleetRecord));
  } else {
    // Idle: park an unordered hull like the crew hold always did (an ordered one is left alone).
    for (const entityID of hullIDs) {
      const controller = npcService.getControllerByEntityID(entityID);
      if (controller && !controller.manualOrder) {
        parkOpEscortHull(entityID);
      }
    }
  }
  return false;
}

// One think for an escort wing: keep every combat hull glued to the ship it
// escorts, attack what the owner attacks, and defend the owner when someone
// comes for them. The whole mining state machine -- belts, cargo, drone
// defense, retreat -- is deliberately bypassed; an escort's behavior is owned
// here and the owner's orders are not bounty-capped.
function tickEscortFleet(scene, fleetRecord, now) {
  const escortTarget = scene.getEntityByID(
    toInt(fleetRecord.targetShipID, 0),
  );
  const combatEntityIDs = Array.isArray(fleetRecord.combatEntityIDs)
    ? fleetRecord.combatEntityIDs
    : [];
  if (!escortTarget) {
    // The owner's ship left this grid (warped off, docked, jumped). Hold
    // station; the hireling scene lifecycle stands the wing down when the
    // scene loses its observer, and the follow reconciler re-aims it. Drones
    // come in first -- a wing that goes virtual with drones in space leaves
    // them on the grid with nothing flying them.
    despawnEscortDrones(scene, fleetRecord);
    clearFleetManualOrders(combatEntityIDs);
    return;
  }
  // An employer entering warp ends the engagement. Staying to finish a fight
  // the ship they are paid to guard has already left is how a wing gets
  // stranded a system behind its contract.
  const employerWarping = escortTarget.mode === "WARP";
  const engagement = employerWarping
    ? null
    : selectEscortEngagementTarget(
        scene,
        fleetRecord,
        escortTarget,
        now,
      );
  const desiredOrder = engagement
    ? {
        type: "attack",
        targetID: toInt(engagement.itemID, 0),
        movementMode: "orbit",
        orbitDistanceMeters: ESCORT_ENGAGE_ORBIT_METERS,
        followRangeMeters: 0,
        warpFollowRangeMeters: 0,
        allowWeapons: true,
        keepLock: true,
      }
    : {
        type: "follow",
        targetID: toInt(escortTarget.itemID, 0),
        movementMode: "follow",
        orbitDistanceMeters: 0,
        followRangeMeters: ESCORT_FOLLOW_RANGE_METERS,
        // The one order in the game that lets an NPC warp after a player.
        warpFollowRangeMeters: ESCORT_WARP_FOLLOW_RANGE_METERS,
        allowWeapons: false,
        keepLock: false,
      };
  for (const entityID of combatEntityIDs) {
    syncFleetManualOrder(entityID, desiredOrder);
  }
  syncEscortDroneEngagement(scene, fleetRecord, engagement, now);
}

// Only physical Living Universe fleets use these scans and drone commands.
function isLivingMiningFleet(fleet) { return fleet?.source === "livingUniverse"; }

function recallFleetMiningDrones(scene, fleet, reason = "recall") {
  const flights = fleet.miningDroneFlights || {};
  for (const [id, record] of Object.entries(flights)) {
    const entity = scene?.getEntityByID(Number(id));
    if (entity) getManagedDroneRuntime().recallManagedTransientNpcDroneFlight(scene, entity,
      { flightID: record.flightID, reason });
  }
  fleet.miningDroneFlights = {};
}

function syncFleetMiningDrones(scene, fleet, entity, target, nowMs) {
  if (!isLivingMiningFleet(fleet)) return;
  const runtime = getManagedDroneRuntime();
  const flights = fleet.miningDroneFlights ||= {};
  const current = flights[entity.itemID];
  if (current) {
    for (const id of current.droneEntityIDs) {
      const drone = scene.getEntityByID(id);
      if (drone) runtime.assignNpcDroneMiningTask(scene, drone, entity, target, { nowMs });
    }
    return;
  }
  const doctrine = resolveManagedEntityDroneDoctrine(entity);
  const snapshots = require("../drone/droneDogma").buildOffGridDroneMiningSnapshots({
    shipItem: entity, skillMap: entity.skillMap, fittedItems: getNpcFittedModuleItems(entity),
    droneBay: doctrine.bayEntries, resourceFamily: getMineableState(scene, target.itemID)?.yieldKind || "ore",
  });
  if (!snapshots.length) { flights[entity.itemID] = { droneEntityIDs: [] }; return; }
  const typeID = snapshots[0].moduleTypeID;
  const result = runtime.launchManagedTransientNpcDroneFlight(scene, entity,
    { typeID, launchCount: snapshots.filter(row => row.moduleTypeID === typeID).length },
    { targetEntity: target, bayEntries: doctrine.bayEntries, task: "mining", nowMs,
      ownerKind: "living_universe", ownerID: fleet.operatorID });
  // Keep an empty result too: lost drones are not replaced every think.
  flights[entity.itemID] = result.success ? result : { droneEntityIDs: [] };
}

// Employment owns allegiance: a pirate crew's own side reads as a rat through isPirateNpc alone.
// An equal or friendly employer faction (owner rule of 02 Nov 2026, factionFriendship) is skipped.
// A real belt rat always counts. No known employer faction: never skip. Answers the skip reason or false.
function isFriendlyFactionNonRat(source, entity, controller) {
  const factions = createFactionReader(null);
  if (!factions.friendly(source, entity) ||
    String(controller && controller.operatorKind || "").trim() === npcHostilityClasses.BELT_RAT_OPERATOR_KIND) return false;
  return factions.faction(source) === factions.faction(entity) ? "same_faction" : "friendly_faction";
}

function livingBeltDefense(scene, fleet, target) {
  if (!isLivingMiningFleet(fleet)) return null;
  const controller = npcService.getControllerByEntityID(target.itemID);
  if (!npcHostilityClasses.isPirateNpc(target, controller)) return { engage: false, reason: "pirate_arrival" };
  const friendlyReason = isFriendlyFactionNonRat(getFleetEntities(scene, fleet)[0], target, controller);
  if (friendlyReason) return { engage: false, reason: friendlyReason };
  const defensePlans = getFleetEntities(scene, fleet).flatMap(entity => {
    const doctrine = resolveManagedEntityDroneDoctrine(entity);
    const selectedFlight = doctrine.defenseFlights[0];
    return selectedFlight ? [{ controllerEntity: entity, selectedFlight, bayEntries: doctrine.bayEntries, fleetRecord: fleet }] : [];
  });
  return { engage: defensePlans.length > 0, reason: "belt_rat", defensePlans, participatingFleets: [fleet] };
}

function scanLivingMiningThreat(scene, fleet, nowMs) {
  if (!isLivingMiningFleet(fleet) || !["mining", "defending"].includes(fleet.state) || isFleetWarpInProgress(scene, fleet)) return null;
  const members = getFleetEntities(scene, fleet);
  const source = members[0];
  if (!source) return null;
  const local = collectManagedFleetLocalEntities(scene, fleet);
  let rat = null;
  for (const entity of local) {
    if (entity.kind !== "ship" || entity.mode === "WARP" ||
        !canEntitiesInteractLocally(source, entity) || members.includes(entity)) continue;
    if (source.bubbleID && entity.bubbleID && source.bubbleID !== entity.bubbleID) continue;
    if (!source.bubbleID && distance(source.position, entity.position) > 100_000) continue;
    if (isFriendlyFactionNonRat(source, entity, npcService.getControllerByEntityID(entity.itemID))) continue;
    if (entity.livingUniversePirate === true) return entity;
    if (!rat && npcHostilityClasses.isPirateNpc(entity, npcService.getControllerByEntityID(entity.itemID))) rat = entity;
  }
  return fleet.state === "mining" ? rat : null;
}

// Fleets are temporary. When their lifetime runs out, the miners, haulers and
// any response wing warp to the fleet's origin, and the hulls are removed once
// that warp has had time to finish. A fleet with nothing left to warp is
// removed at once.
//
// Added by EveJS 0.12.9. The merge aligned its ingressDurationMs block with the
// identical one in the mod's own retreat path above and split this function in
// half around 650 lines of mod code, so it is re-placed here whole.
function advanceMiningFleetDeparture(scene, fleetRecord, now, hooks) {
  if (isLivingUniverseFleet(fleetRecord)) return false;
  // LU: a hired crew's time in space follows its hire contract, not this
  // lifetime; see isHiredCrewFleet. Only the expiry is skipped: a crew already
  // departing (sent off by this rule before it existed) still finishes.
  if (isHiredCrewFleet(fleetRecord) && fleetRecord.state !== "departing") {
    return false;
  }
  if (fleetRecord.state === "departing") {
    if (now >= toFiniteNumber(fleetRecord.departDespawnAtMs, 0)) {
      destroyFleetEntities(fleetRecord);
      miningFleetStateByID.delete(fleetRecord.fleetID);
    }
    return true;
  }

  if (!(toFiniteNumber(fleetRecord.expiresAtMs, 0) > 0)) {
    fleetRecord.expiresAtMs = now + MINING_FLEET_LIFETIME_MS;
  }
  if (now < fleetRecord.expiresAtMs) {
    return false;
  }

  const retreatedCount =
    retreatFleetToOrigin(fleetRecord, {
      state: "departing",
      scene,
      hooks,
      reason: "expired",
    }) +
    retreatResponseWingToOrigin(fleetRecord, { nowMs: now });
  if (retreatedCount <= 0) {
    destroyFleetEntities(fleetRecord);
    miningFleetStateByID.delete(fleetRecord.fleetID);
    return true;
  }

  const departIngressDurationMs = Math.max(
    250,
    toFiniteNumber(
      config.miningNpcWarpIngressDurationMs,
      DEFAULT_MINING_WARP_INGRESS_DURATION_MS,
    ),
  );
  fleetRecord.state = "departing";
  fleetRecord.departDespawnAtMs = now + departIngressDurationMs;
  fleetRecord.nextThinkAtMs = fleetRecord.departDespawnAtMs;
  return true;
}

function tickMiningFleet(scene, fleetRecord, now, hooks) {
  if (fleetRecord?.handoffDraining) return;
  if (!scene || !fleetRecord || !hooks) {
    return;
  }
  if (getFleetEntityIDs(fleetRecord, { includeResponse: true }).some(id =>
      scene.getEntityByID(id)?.capsuleerSafeReturnID)) return;

  const thinkIntervalMs = Math.max(
    250,
    MINING_FLEET_THINK_INTERVAL_MS,
  );
  if (toFiniteNumber(fleetRecord.nextThinkAtMs, 0) > now) {
    return;
  }
  fleetRecord.nextThinkAtMs = now + thinkIntervalMs;
  // F2: an early return below leaves no note, and the line then names the fleet state.
  const laserNotes = isLivingMiningFleet(fleetRecord) && String(fleetRecord.fleetKind || "") !== "escort"
    ? getMiningLaserWatch().beginThink(fleetRecord, now) : null;

  // A crew still clearing its station has one job. Mining orders, escort
  // orders and the threat scan all assume the crew is where its work is, and
  // every one of them would fight the departure for control of the hulls.
  if (fleetRecord.pendingDeparture) {
    if (toFiniteNumber(fleetRecord.pendingDeparture.warpAtMs, 0) > now) {
      return;
    }
    completeCrewDeparture(scene, fleetRecord, now);
    return;
  }

  if (String(fleetRecord.fleetKind || "") === "escort") {
    tickEscortFleet(scene, fleetRecord, now);
    return;
  }

  tickManagedCrewEscortDuty(scene, fleetRecord, now);

  const retreatRetry = retryPendingFleetRetreat(
    scene,
    fleetRecord,
    now,
  );
  if (
    retreatRetry.pendingCount > 0 ||
    retreatRetry.startedCount > 0
  ) {
    return;
  }

  const beltThreat = scanLivingMiningThreat(scene, fleetRecord, now);
  if (beltThreat) triggerFleetAggression(scene, fleetRecord, {
    aggressorEntity: beltThreat, nowMs: now, force: true, proactive: true, hooks,
  });

  // 0.12.9's fleet-lifetime departure, after the mod's crew departure above: a crew
  // already clearing its station has returned by now, so this only sees fleets that
  // are still working when their lifetime runs out.
  if (advanceMiningFleetDeparture(scene, fleetRecord, now, hooks)) {
    return;
  }

  const latestAggression = getLatestFleetAggression(scene, fleetRecord, now);
  if (
    latestAggression &&
    latestAggression.lastAggressedAtMs >
      Math.max(0, toInt(fleetRecord.lastProcessedAggressionAtMs, 0))
  ) {
    triggerFleetAggression(scene, fleetRecord, {
      aggressorEntity: latestAggression.aggressorEntity,
      aggressionEventAtMs: latestAggression.lastAggressedAtMs,
      nowMs: now,
      hooks,
    });
  }

  if (
    hasManagedOperator(fleetRecord) &&
    fleetRecord.state === "defending"
  ) {
    const defenseState =
      maintainManagedFleetDroneDefense(
        scene,
        fleetRecord,
        now,
      );
    if (
      defenseState.active === true ||
      defenseState.retreated === true
    ) {
      return;
    }
  }

  if (
    hasManagedOperator(fleetRecord) &&
    (
      fleetRecord.state === "aggressed" ||
      fleetRecord.state === "panic"
    )
  ) {
    if (
      now <
      toFiniteNumber(fleetRecord.resumeAtMs, 0)
    ) {
      return;
    }
    const remainingThreat =
      isManagedRetreatThreatStillPresent(
        scene,
        fleetRecord,
        now,
      );
    if (remainingThreat) {
      fleetRecord.resumeAtMs =
        now + getManagedRetreatCooldownMs();
      fleetRecord.lastAggressorID = toInt(
        remainingThreat.entity.itemID,
        0,
      );
      return;
    }
    if (
      !warpManagedFleetBackToAssignedSite(
        scene,
        fleetRecord,
        now,
      )
    ) {
      fleetRecord.resumeAtMs =
        now + getManagedRetreatCooldownMs();
    }
    return;
  }

  if (
    hasManagedOperator(fleetRecord) &&
    fleetRecord.state === "returning_to_site"
  ) {
    if (
      now >=
      toFiniteNumber(
        fleetRecord.managedSiteReturnAtMs,
        0,
      )
    ) {
      fleetRecord.state = "mining";
      fleetRecord.managedSiteReturnAtMs = 0;
      fleetRecord.retreatSitePosition = null;
      fleetRecord.lastManagedThreatScanAtMs = -1;
    } else {
      return;
    }
  }

  if (
    hasManagedOperator(fleetRecord) &&
    !isLivingMiningFleet(fleetRecord) &&
    fleetRecord.state === "mining"
  ) {
    // A newly materialized crew starts at its safe origin and warps onto the
    // assigned site. Scanning that destination while every hull is still in
    // ingress can detect a belt rat, attempt to retreat to the current origin,
    // and put the fleet into a cooldown even though no retreat warp started.
    // Wait for the complete crew to land before making the first threat
    // decision.
    if (isFleetWarpInProgress(scene, fleetRecord)) {
      return;
    }
    // With the employer or their escort wing on this grid, a hostile in scan
    // range is their problem to solve, not a reason to abandon the site.
    // Actually being shot still routes through the reactive path above.
    const proactiveThreat =
      resolveManagedCrewGuardian(scene, fleetRecord)
        ? null
        : scanManagedIndustrialFleetThreat(
            scene,
            fleetRecord,
            now,
          );
    if (
      proactiveThreat &&
      proactiveThreat.entity
    ) {
      triggerFleetAggression(scene, fleetRecord, {
        aggressorEntity: proactiveThreat.entity,
        aggressionEventAtMs: now,
        nowMs: now,
        hooks,
        force: true,
        proactive: true,
      });
      if (fleetRecord.state !== "mining") {
        return;
      }
    }
  }

  if (fleetRecord.responseEntityIDs.length > 0) {
    const activeResponseTarget = scene.getEntityByID(toInt(fleetRecord.responseTargetID, 0));
    if (activeResponseTarget && fleetRecord.responseRetreating !== true) {
      issueResponseOrders(fleetRecord.responseEntityIDs, activeResponseTarget.itemID);
    }
    if (
      fleetRecord.responseDespawnAtMs > 0 &&
      now >= fleetRecord.responseDespawnAtMs
    ) {
      if (fleetRecord.responseRetreating === true) {
        destroyResponseWing(fleetRecord);
      } else {
        retreatResponseWingToOrigin(fleetRecord, { nowMs: now });
      }
    }
  }

  if (
    (fleetRecord.state === "aggressed" || fleetRecord.state === "panic") &&
    fleetRecord.resumeAtMs > 0 &&
    now >= fleetRecord.resumeAtMs &&
    fleetRecord.responseEntityIDs.length <= 0
  ) {
    fleetRecord.state = "mining";
    fleetRecord.resumeAtMs = 0;
  }

  if (fleetRecord.state === "external_hauling") {
    if (isLivingUniverseFleet(fleetRecord)) return;
    if (
      now >=
      toFiniteNumber(fleetRecord.haulCompleteAtMs, 0)
    ) {
      destroyFleetEntities(fleetRecord, {
        scene,
        reason: "external_departure",
      });
      releaseManagedFleetResources(
        fleetRecord,
        "external_departure",
      );
      miningFleetStateByID.delete(fleetRecord.fleetID);
    }
    return;
  }
  if (fleetRecord.state === "hauling") {
    if (now >= toFiniteNumber(fleetRecord.haulCompleteAtMs, 0)) {
      completeHaulCycle(scene, fleetRecord, now);
    }
    return;
  }
  if (fleetRecord.state === "haulereturn") {
    if (now >= toFiniteNumber(fleetRecord.haulerReturnAtMs, 0)) {
      fleetRecord.state = "mining";
      fleetRecord.haulerReturnAtMs = 0;
    }
    return;
  }
  if (fleetRecord.state !== "mining") {
    return;
  }

  // This switch controls autonomous target selection/module activation only.
  // Fleet lifecycle work above (response-wing cleanup, aggression recovery,
  // and in-flight hauling) must continue even while automatic mining is off.
  if (hooks.autoMineEnabled === false) {
    if (laserNotes) laserNotes.fleet = "state:automine_off";
    return;
  }

  if (isLivingMiningFleet(fleetRecord)) {
    const miners = fleetRecord.minerEntityIDs.map(id => scene.getEntityByID(id)).filter(Boolean);
    fleetRecord.readyToReturn = miners.length > 0 && miners.every(entity =>
      getNpcMiningCargoFullState(entity).operationallyFull || fleetRecord.holdBlockedMinerIDs?.[toInt(entity.itemID, 0)] === true);
    if (fleetRecord.readyToReturn) {
      if (laserNotes) laserNotes.fleet = "hold_full";
      recallFleetMiningDrones(scene, fleetRecord, "hold_full");
      deactivateMiningModulesForFleet(scene, fleetRecord, hooks, "hold_full");
      // A full hull of an ore-anomaly wing holds still facing home (the warp-off point), even
      // mid-approach to a far rock. Belt wings (not spread out) keep their old full-hold behaviour.
      for (const entity of fleetRecord.spreadOut === true ? miners : []) {
        if (entity.mode === "WARP" || entity.miningHoldStopped === true) continue;
        if (fleetRecord.originAnchor?.position && entity.position) {
          entity.direction = normalizeVector({
            x: fleetRecord.originAnchor.position.x - entity.position.x,
            y: fleetRecord.originAnchor.position.y - entity.position.y,
            z: fleetRecord.originAnchor.position.z - entity.position.z,
          }, entity.direction);
        }
        if (scene.stopShipEntity(entity)) entity.miningHoldStopped = true;
      }
      return;
    }
  }
  maintainMiningSupportBursts(
    scene,
    fleetRecord,
    hooks,
  );
  if (!isLivingMiningFleet(fleetRecord)) processOnGridMiningSupport(scene, fleetRecord, now, hooks);

  const availableTargetEntries = resolveAvailableMineableTargetEntries(scene, fleetRecord);
  if (availableTargetEntries.length <= 0) {
    if (isLivingMiningFleet(fleetRecord)) {
      if (laserNotes) laserNotes.fleet = "no_rock";
      fleetRecord.readyToReturn = true;
      recallFleetMiningDrones(scene, fleetRecord, "depleted");
      return;
    }
    if (fleetRecord.onGridSupport === true) {
      for (const minerEntityID of fleetRecord.minerEntityIDs || []) {
        const minerEntity = scene.getEntityByID(minerEntityID);
        if (minerEntity) {
          routeMinerCargoToJetcans(
            scene,
            fleetRecord,
            minerEntity,
            now,
            { force: true },
          );
        }
      }
      if (!isLivingMiningFleet(fleetRecord)) processOnGridMiningSupport(scene, fleetRecord, now, hooks);
      const remainingMinerCargoM3 = (
        fleetRecord.minerEntityIDs || []
      )
        .map((entityID) => scene.getEntityByID(entityID))
        .filter(Boolean)
        .reduce(
          (sum, entity) => sum + getNpcOreCargoVolume(entity),
          0,
        );
      const outstandingJetcanCount = Object.keys(
        fleetRecord.jetcanRecordsByID || {},
      ).length;
      // LU: the belt is done, so every hauler still holding ore takes it home,
      // not only the first of the crew.
      const haulerEntities = (fleetRecord.haulerEntityIDs || [])
        .map((entityID) => scene.getEntityByID(entityID))
        .filter(Boolean);
      let haulerCargoM3 = 0;
      for (const haulerEntity of haulerEntities) {
        const cargoM3 = getNpcOreCargoVolume(haulerEntity);
        haulerCargoM3 += cargoM3;
        if (
          remainingMinerCargoM3 <= 0 &&
          outstandingJetcanCount <= 0 &&
          cargoM3 > 0
        ) {
          startOnGridHaulerDelivery(
            scene,
            fleetRecord,
            haulerEntity,
            now,
            { force: true, hooks },
          );
        }
      }
      if (
        remainingMinerCargoM3 > 0 ||
        outstandingJetcanCount > 0 ||
        haulerCargoM3 > 0 ||
        isAnySupportHaulerBusy(fleetRecord)
      ) {
        return;
      }
    }
    fleetRecord.activeAsteroidID = 0;
    if (shouldTriggerHauling(scene, fleetRecord, true, now) && startHaulCycle(scene, fleetRecord, now, hooks)) {
      return;
    }
    fleetRecord.state = "depleted";
    retreatFleetToOrigin(fleetRecord, {
      state: "depleted",
      scene,
      hooks,
      reason: "depleted",
    });
    return;
  }

  if (!isLivingMiningFleet(fleetRecord) && shouldTriggerHauling(scene, fleetRecord, false, now) && startHaulCycle(scene, fleetRecord, now, hooks)) {
    return;
  }

  const assignmentMap = pruneFleetMinerAssignments(scene, fleetRecord);
  const claimCounts = buildAssignedMineableClaimCounts(scene, fleetRecord);
  const targetAssignmentCounts = new Map();
  const rangeBufferMeters = Math.max(
    0,
    MINING_RANGE_BUFFER_METERS,
  );
  const orbitDistanceMeters = Math.max(
    500,
    MINING_ORBIT_DISTANCE_METERS,
  );
  // LU: the dormant state applyPassiveMiningFleetOverrides leaves a crew hull in.
  // The scene wakes a sessionless NPC's controller after every warp, and its idle
  // think clears the hull's locks, which stops a laser before its cycle ends.
  const holdController = (entity) => {
    const controller = npcService.getControllerByEntityID(entity.itemID);
    if (controller && (controller.manualOrder || controller.nextThinkAtMs !== Number.MAX_SAFE_INTEGER)) {
      controller.manualOrder = null;
      controller.nextThinkAtMs = Number.MAX_SAFE_INTEGER;
    }
  };
  const holdMinerControllers = hasManagedOperator(fleetRecord) && !isLivingUniverseFleet(fleetRecord);
  // LU: the employer's orders for single hulls (crewShipOrders). Null when none.
  const shipOrderOps = crewShipOrders.hasShipOrders(fleetRecord)
    ? {
      stopLasers: (entity) => deactivateMiningModulesForEntity(scene, entity, hooks, "ship_order"),
      unload: (entity) => routeMinerCargoToJetcans(scene, fleetRecord, entity, now, { force: true }),
      holdController,
    }
    : null;

  for (const minerEntityID of Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []) {
    const minerEntity = scene.getEntityByID(minerEntityID);
    if (!minerEntity || minerEntity.mode === "WARP") {
      continue;
    }
    if (minerEntity.miningHoldStopped === true) minerEntity.miningHoldStopped = false;
    // An op combat hull is parked and ordered by the escort duty tick, never by the crew hold.
    const onEscortDuty = isOpEscortDutyFleet(fleetRecord) &&
      fleetRecord.combatEntityIDs.includes(minerEntityID);
    if (holdMinerControllers && !onEscortDuty) holdController(minerEntity);
    const shipOrder = shipOrderOps ? crewShipOrders.getShipOrder(fleetRecord, minerEntityID) : null;
    if (
      shipOrder &&
      shipOrder.kind !== "mine" &&
      crewShipOrders.runShipOrder(scene, fleetRecord, minerEntity, shipOrder, shipOrderOps)
    ) {
      continue;
    }
    // LU: holding a full hold for a compressor out of range.
    if (fleetRecord.oreCompression && fleetRecord.compressionHoldByMinerID) {
      const held = getCrewOreCompression().heldCompressor(scene, fleetRecord, minerEntity);
      if (held) {
        laserNotes?.notes.set(toInt(minerEntity.itemID, 0), "compression_hold");
        deactivateMiningModulesForEntity(scene, minerEntity, hooks, "compression_hold");
        syncMiningApproachOrder(scene, minerEntity, held.entity, Math.max(1_000, held.rangeMeters * 0.8));
        continue;
      }
    }

    const miningModules = getNpcFittedModuleItems(minerEntity)
      .filter((moduleItem) => isModuleOnline(moduleItem))
      .map((moduleItem) => ({
        moduleItem,
        effectRecord:
          typeof hooks.findMiningEffectRecordForModule === "function"
            ? hooks.findMiningEffectRecordForModule(moduleItem)
            : getEffectTypeRecord(toInt(moduleItem && moduleItem.effectID, 0)),
      }))
      .filter((entry) => entry.effectRecord);
    const laserNoteID = toInt(minerEntity.itemID, 0);
    if (miningModules.length <= 0) {
      laserNotes?.notes.set(laserNoteID, "state:no_online_mining_module");
      continue;
    }

    let primarySnapshot = hooks.buildEntityMiningSnapshot(
      minerEntity,
      miningModules[0].moduleItem,
      miningModules[0].effectRecord,
    );
    if (!primarySnapshot) {
      laserNotes?.notes.set(laserNoteID, "state:no_mining_snapshot");
      continue;
    }

    // LU F2b: an LU hull's crystal follows the ore of the rock it mines. With
    // no rock its loaded crystal can mine, it takes the rock it would mine with
    // none and loads that ore's crystal of its fit's grade, or none, as a
    // player would (_secondary/miningCrystalForOre).
    const crystals = isLivingMiningFleet(fleetRecord)
      ? getMiningCrystalForOre().crystalModules(minerEntity, miningModules.map((entry) => entry.moduleItem),
        (moduleItem) => getNpcLoadedChargeForModule(minerEntity, moduleItem, { fitted: true }))
      : [];
    // LU: a hull told to mine one rock keeps it while the rock lasts and suits its
    // lasers; then the order lapses and the crew chooses again. A hull that swaps
    // crystals is judged without one, so the swap below can follow the pinned ore.
    let targetEntity = null;
    let targetState = null;
    // LU b30.4: a living hull only considers ore rocks one of its mining modules may mine.
    const deepCoreGate = isLivingMiningFleet(fleetRecord) ? getDeepCoreOreGate() : null;
    const moduleTypeIDs = miningModules.map((entry) => toInt(entry.moduleItem && entry.moduleItem.typeID, 0));
    const hullMayMineEntry = (entry) => !deepCoreGate || entry?.state?.yieldKind !== "ore" ||
      deepCoreGate.hullMayMine(moduleTypeIDs, toInt(entry.state.yieldTypeID, 0));
    const minerTargetEntries = deepCoreGate && Array.isArray(availableTargetEntries)
      ? availableTargetEntries.filter(hullMayMineEntry)
      : availableTargetEntries;
    if (shipOrder && shipOrder.kind === "mine") {
      shipOrderOps.holdController(minerEntity);
      const pinned = resolveActiveMineableTarget(scene, shipOrder.targetID, minerEntity);
      const pinnedID = pinned ? toInt(pinned.itemID, 0) : 0;
      const pinnedState = pinned ? getMineableState(scene, pinnedID) : null;
      const pinSnapshot = crystals.length > 0 ? { ...primarySnapshot, chargeTypeID: 0 } : primarySnapshot;
      if (pinned && hullMayMineEntry({ state: pinnedState }) && isMiningSnapshotCompatibleWithEntry(pinSnapshot, {
        entity: pinned,
        state: pinnedState,
      }, hooks)) {
        targetEntity = pinned;
        targetState = pinnedState;
        assignmentMap[toInt(minerEntity.itemID, 0)] = pinnedID;
        claimCounts.set(pinnedID, toInt(claimCounts.get(pinnedID), 0) + 1);
      } else {
        crewShipOrders.dropShipOrder(fleetRecord, minerEntityID);
      }
    }
    if (!targetEntity) {
      targetEntity = chooseMineableTargetForMiner(
        scene,
        fleetRecord,
        minerEntity,
        minerTargetEntries,
        claimCounts,
        primarySnapshot,
        hooks,
      );
    }
    if (!targetEntity && crystals.length > 0) {
      targetEntity = chooseMineableTargetForMiner(scene, fleetRecord, minerEntity, minerTargetEntries,
        claimCounts, { ...primarySnapshot, chargeTypeID: 0 }, hooks);
    }
    if (targetEntity && crystals.length > 0) {
      const ore = (targetState ||
        (availableTargetEntries || []).find((entry) => entry && entry.entity === targetEntity)?.state)?.yieldTypeID;
      if (getMiningCrystalForOre().loadForOre(minerEntity, crystals, ore)) {
        primarySnapshot = hooks.buildEntityMiningSnapshot(
          minerEntity,
          miningModules[0].moduleItem,
          miningModules[0].effectRecord,
        ) || primarySnapshot;
      }
    }
    if (!targetEntity) {
      delete assignmentMap[toInt(minerEntity.itemID, 0)];
      // #334: a hull with no room for any rock stops cycling lasers on one it cannot load.
      if (fleetRecord.holdBlockedMinerIDs?.[toInt(minerEntity.itemID, 0)] === true) {
        laserNotes?.notes.set(laserNoteID, "hold_full");
        deactivateMiningModulesForEntity(scene, minerEntity, hooks, "hold_full");
      } else {
        // LU F2b R5: rocks the fleet may mine are there, but the loaded crystal mines none.
        const crystalTypeID = toInt(primarySnapshot.chargeTypeID, 0);
        laserNotes?.notes.set(laserNoteID, crystalTypeID > 0 && (availableTargetEntries || []).some((entry) => (
          entry?.state?.yieldKind === "ore" && entry.state.remainingQuantity > 0 &&
          (!fleetRecord.yieldTypeIDs?.length || fleetRecord.yieldTypeIDs.includes(Number(entry.state.yieldTypeID)))
        )) ? `crystal:${crystalTypeID}` : "no_rock");
      }
      continue;
    }
    const targetEntityID = toInt(targetEntity.itemID, 0);
    targetAssignmentCounts.set(
      targetEntityID,
      toInt(targetAssignmentCounts.get(targetEntityID), 0) + 1,
    );

    const distanceToTarget = hooks.getSurfaceDistance(minerEntity, targetEntity);
    const engagementRangeMeters = getMiningEngagementRangeMeters(
      scene,
      minerEntity,
      primarySnapshot,
      rangeBufferMeters,
    );
    // LU port 261108.1 (CPL gas ruling, 10 Nov): stock 261108.1 shrinks a gas cloud with its
    // remaining gas. Approach inside the module's reach: a 1,500 m gas harvester stalled at the
    // 5 km mining distance. Ore lasers (10-15 km) keep 5 km.
    const approachMeters = Math.min(orbitDistanceMeters, Math.max(250, engagementRangeMeters - 250));
    if (distanceToTarget > engagementRangeMeters) {
      laserNotes?.notes.set(laserNoteID, "approaching");
      syncMiningApproachOrder(
        scene,
        minerEntity,
        targetEntity,
        approachMeters,
        fleetRecord.originAnchor,
        engagementRangeMeters,
      );
      continue;
    }

    const targetLockResult = syncMiningTargetLock(
      scene,
      minerEntity,
      targetEntity,
      now,
      hooks,
    );
    if (!targetLockResult || targetLockResult.success !== true) {
      laserNotes?.notes.set(laserNoteID, "lock_pending");
      syncMiningApproachOrder(
        scene,
        minerEntity,
        targetEntity,
        approachMeters,
        fleetRecord.originAnchor,
        engagementRangeMeters,
      );
      continue;
    }

    syncMiningApproachOrder(
      scene,
      minerEntity,
      targetEntity,
      approachMeters,
      fleetRecord.originAnchor,
      engagementRangeMeters,
    );

    // LU b30.4: a module that may not mine this rock stays off, and the mining drones are not
    // sent to it (a competent hull on Mercoxit cycles only its deep-core strip miner).
    const targetYield = deepCoreGate ? (targetState || getMineableState(scene, targetEntityID)) : null;
    const gatedOre = targetYield?.yieldKind === "ore" ? toInt(targetYield.yieldTypeID, 0) : 0;
    if (!gatedOre || deepCoreGate.hullMayMine(getEntityDroneBayTypeIDs(minerEntity), gatedOre)) {
      syncFleetMiningDrones(scene, fleetRecord, minerEntity, targetEntity, now);
    }
    for (const entry of miningModules) {
      const activeEffect = minerEntity.activeModuleEffects instanceof Map
        ? minerEntity.activeModuleEffects.get(toInt(entry.moduleItem.itemID, 0))
        : null;
      if (gatedOre && !deepCoreGate.mayMine(toInt(entry.moduleItem.typeID, 0), gatedOre)) {
        if (activeEffect) {
          getNpcCombatPort(scene, hooks).deactivateGenericModule(minerEntity, entry.moduleItem.itemID, {
            reason: "deep_core",
          });
        }
        continue;
      }
      if (activeEffect && toInt(activeEffect.targetID, 0) !== toInt(targetEntity.itemID, 0)) {
        getNpcCombatPort(scene, hooks).deactivateGenericModule(minerEntity, entry.moduleItem.itemID, {
          reason: "target",
        });
        laserNotes?.notes.set(laserNoteID, "state:retarget");
        continue;
      }
      if (!activeEffect) {
      const activation = getNpcCombatPort(scene, hooks).activateGenericModule(minerEntity, entry.moduleItem, entry.effectRecord.name, {
        targetID: targetEntity.itemID,
      });
      // F2: a refused activation was silent and retried every think.
      if (laserNotes && (!activation || activation.success !== true)) {
        laserNotes.notes.set(laserNoteID, `refused:${activation?.errorMsg || "NO_RESULT"}`);
      }
      }
    }
  }

  const primaryTargetEntry = [...targetAssignmentCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0] - right[0])[0];
  fleetRecord.activeAsteroidID = primaryTargetEntry ? toInt(primaryTargetEntry[0], 0) : 0;
}

function tickScene(scene, now, hooks = {}) {
  ensureOreCustodyRestored(now);
  const fleets = getMiningFleetsForScene(scene)
    .map((fleetRecord) => pruneMiningFleet(fleetRecord))
    .filter(Boolean);
  if (fleets.length <= 0) {
    return;
  }
  for (const fleetRecord of fleets) {
    tickMiningFleet(scene, fleetRecord, now, hooks);
    if (isLivingMiningFleet(fleetRecord)) getMiningLaserWatch().observe(scene, fleetRecord, now);
  }
}

function resolveFleetScene(scene, fleetRecord) {
  if (scene) {
    return scene;
  }
  const runtime = getSpaceRuntime();
  return runtime && runtime.scenes instanceof Map
    ? runtime.scenes.get(
        toInt(fleetRecord && fleetRecord.systemID, 0),
      ) || null
    : null;
}

function finalizeOnGridMiningSupport(
  scene,
  fleetID,
  options = {},
) {
  const fleetRecord =
    miningFleetStateByID.get(toInt(fleetID, 0)) || null;
  if (!fleetRecord || fleetRecord.onGridSupport !== true) {
    return {
      success: true,
      data: {
        fleetID: toInt(fleetID, 0),
        collectedCount: 0,
      },
    };
  }
  const activeScene = resolveFleetScene(scene, fleetRecord);
  // LU: every hauler of the crew loads what is left, each up to its own hold;
  // the external collector stays a one-hauler job.
  let haulerEntities = activeScene
    ? fleetRecord.haulerEntityIDs
      .map((entityID) => activeScene.getEntityByID(entityID))
      .filter(
        (entity) =>
          entity &&
          npcService.getControllerByEntityID(
            toInt(entity.itemID, 0),
          ),
      )
    : [];
  if (fleetRecord.externalContainerCollector) {
    haulerEntities = haulerEntities.slice(0, 1);
  }
  let collectedCount = 0;
  if (activeScene && haulerEntities.length > 0) {
    for (
      const record of Object.values({
        ...(fleetRecord.jetcanRecordsByID || {}),
      })
    ) {
      if (!record || toInt(record.containerID, 0) <= 0) {
        continue;
      }
      let collected = false;
      for (const haulerEntity of haulerEntities) {
        if (
          collectMiningJetcan(
            activeScene,
            fleetRecord,
            haulerEntity,
            record.containerID,
            options.hooks || null,
            { force: true, nowMs: options.nowMs },
          )
        ) {
          collected = true;
        }
        if (!getMiningJetcanRecord(fleetRecord, record.containerID)) {
          break;
        }
      }
      if (collected) {
        collectedCount += 1;
      }
    }
  }
  return {
    success: true,
    data: {
      fleetID: fleetRecord.fleetID,
      collectedCount,
      remainingCount: Object.keys(
        fleetRecord.jetcanRecordsByID || {},
      ).length,
    },
  };
}

function cleanupMiningFleetSupport(
  scene,
  fleetID,
  options = {},
) {
  const normalizedFleetID = toInt(fleetID, 0);
  const fleetRecord =
    miningFleetStateByID.get(normalizedFleetID) || null;
  if (!fleetRecord) {
    return {
      success: true,
      data: {
        fleetID: normalizedFleetID,
        removedCount: 0,
      },
    };
  }
  const activeScene = resolveFleetScene(scene, fleetRecord);
  // LU: every hauler holding a beam stops it, not only the one the fleet last
  // recorded.
  for (const [haulerKey, entry] of Object.entries(ensureSupportHaulerStates(fleetRecord))) {
    if (!entry || toInt(entry.tractorCanID, 0) <= 0) {
      continue;
    }
    const haulerEntity = activeScene
      ? activeScene.getEntityByID(toInt(haulerKey, 0))
      : null;
    if (haulerEntity) {
      deactivateFleetTractor(
        activeScene,
        fleetRecord,
        haulerEntity,
        options.hooks || null,
        "cleanup",
      );
    } else {
      entry.tractorCanID = 0;
      entry.tractorModuleID = 0;
    }
  }
  syncLegacySupportHaulerFields(fleetRecord);
  let removedCount = 0;
  let preservedCount = 0;
  for (
    const record of Object.values({
      ...(fleetRecord.jetcanRecordsByID || {}),
    })
  ) {
    if (!record || toInt(record.containerID, 0) <= 0) {
      continue;
    }
    if (
      options.removePersistentCargo !== true &&
      (
        record.external === true ||
        fleetRecord.cargoTransient === false
      )
    ) {
      // External cans belong to another actor, while non-transient mining
      // cans are the employer's settled cargo. Drop only fleet bookkeeping;
      // destroying either container here would erase cargo during stand-down.
      detachMiningJetcanRecord(
        fleetRecord,
        record.containerID,
      );
      preservedCount += 1;
      continue;
    }
    removeMiningJetcan(
      activeScene,
      fleetRecord,
      record.containerID,
      { removeContents: true },
    );
    removedCount += 1;
  }
  if (options.unregister === true) {
    releaseManagedFleetResources(
      fleetRecord,
      options.reason || "support_cleanup",
    );
    miningFleetStateByID.delete(normalizedFleetID);
  }
  return {
    success: true,
    data: {
      fleetID: normalizedFleetID,
      removedCount,
      preservedCount,
    },
  };
}
module.exports = {
  appendNpcMiningCargo,
  recordCommittedNpcMiningCargo,
  stageLiveCorpExtraction,
  acknowledgeLiveCorpExtraction,
  clearNpcMiningCargo,
  estimateNpcMiningVolume,
  getNpcCargoCapacityM3,
  getNpcCargoCapacityM3ForTypeID,
  getNpcOreCargoItems,
  getNpcOreCargoSummary,
  // Whether an NPC hold is full. Exported because miningRuntime resolves an
  // NPC cycle's available volume from it -- reaching into _testing for that was
  // how the plain ambient loop came to skip the hold ceiling entirely.
  getNpcMiningCargoFullState,
  // What the belt gave up, what reached a destination, and what is unaccounted
  // for right now. The §6 comparison against a foreign custody implementation is
  // read off this.
  getOreCustodyLedger: () => oreCustody.getLedgerSnapshot(),
  // Boot recovery. Idempotent: the first caller settles what the last process
  // was carrying, and every later one is a no-op.
  ensureOreCustodyRestored,
  settleSafeReturnCargo: row => oreCustody.recordSafeReturn(row),
  getMiningFleetsForSystem,
  getMiningFleetsForScene,
  getManagedMiningFleet,
  setManagedCrewShipOrders,
  describeManagedCrewField,
  // Exported so a caller can ask whether the wing it just spawned is inside the
  // managed threat scan and retreat, which is what carrying operator fields
  // decides.
  hasManagedOperator,
  settleManagedMiningFleetCargo,
  requestManagedMiningFleetHandoff,
  // Item 23: ore a restart caught between a member's own can and the op.
  recoverForeignCanReceipts(corporationID, opID, nowMs, credit) {
    ensureOreCustodyRestored(nowMs);
    if (!oreCustodyRestored && config.miningNpcCustodyPersistenceEnabled !== false) return { success: false };
    return { success: true, ...recoverForeignCanReceiptsImpl(corporationID, opID, nowMs, credit) };
  },
  // Item 23: his ore that reached a closed op, back to his hangar.
  returnForeignOre(characterID, lines, receiptKey) {
    return returnForeignCanOre({ characterID, key: receiptKey || "" }, lines);
  },
  // R5: the custody rows of a pickup are on disk (true when custody persistence is off: nothing to fence).
  fenceForeignCustody() {
    if (config.miningNpcCustodyPersistenceEnabled === false) return true;
    try {
      return getMiningCustodyStore().fenceCorpDelivery() === true;
    } catch (error) {
      return false;
    }
  },
  // R4: the op's credit of a delivered receipt is durable: close it.
  closeForeignReceipt(receiptKey) {
    return oreCustody.closeExternalReceipt(receiptKey);
  },
  sweepOrphanForeignCanReceipts(isOpOpen) {
    ensureOreCustodyRestored(Date.now());
    if (!oreCustodyRestored && config.miningNpcCustodyPersistenceEnabled !== false) return { success: false };
    return { success: true, ...sweepOrphanForeignCanReceiptsImpl(isOpOpen) };
  },
  recoverCorpHandoffs(corporationID, opID, nowMs, credit) {
    ensureOreCustodyRestored(nowMs);
    if (!oreCustodyRestored && config.miningNpcCustodyPersistenceEnabled !== false) return { success: false };
    // A sealed delivery may belong to a different member from the paid
    // lasers that still need a runtime ship. Settle it before the rearm gate.
    const sealed = oreCustody.recoverCorpHandoffs(corporationID, opID, nowMs, credit);
    if (!sealed.success) return sealed;
    if (require("./miningCargoCommits").hasUnfinishedPriorCorpMining(opID)) {
      return { success: false, pending: true, errorMsg: "PLAYER_CORP_PAID_MINING_RECOVERY_PENDING" };
    }

    const terminal = require("./miningCargoCommits").completedMiningHolds(corporationID, opID);
    if (!terminal.success) return terminal;
    let completed = sealed.completed;
    for (const hold of terminal.data) {
      const result = oreCustody.recoverCompletedCorpHold(hold, nowMs, credit);
      if (!result.success) return result;
      completed += result.completed;
    }
    return { success: true, completed };
  },
  // The ops15-16 release (and the general fix for a returning op that holds a prior-boot paid slot): close the
  // slots with the journal's own tombstone, then deliver the retained hull ore of every hold through the existing
  // cold handoff (recoverCompletedCorpHold -> the op's credit). Returns what it closed and the ore it credited.
  closePriorPaidCorpMining(corporationID, opID, nowMs, credit, options = {}) {
    ensureOreCustodyRestored(nowMs);
    if (!oreCustodyRestored && config.miningNpcCustodyPersistenceEnabled !== false) {
      return { success: false, pending: true, errorMsg: "CORP_MINING_CUSTODY_UNAVAILABLE" };
    }
    const journal = require("./miningCargoCommits");
    const closed = journal.closePriorPaidCorpMining(opID, options);
    if (!closed.success) return closed;
    const sealed = oreCustody.recoverCorpHandoffs(corporationID, opID, nowMs, credit);
    if (!sealed.success) return { ...sealed, closed: closed.data };
    const terminal = journal.completedMiningHolds(corporationID, opID, { includeDropped: true });
    if (!terminal.success) return { ...terminal, closed: closed.data };
    const holds = [];
    let completed = sealed.completed;
    for (const hold of terminal.data) {
      const rows = hold.rows.map(row => ({ typeID: row.typeID, quantity: row.quantity }));
      const result = oreCustody.recoverCompletedCorpHold(hold, nowMs, credit, { custodyExcess: options.custodyExcess });
      if (!result.success) return { ...result, closed: closed.data, holds };
      completed += result.completed;
      // A custody credit reports the credited custody figure (rows + excess), so the release logs the real amount.
      holds.push({ characterID: hold.corpOp.characterID, issuedHullItemID: hold.holdingID, rows: result.credited || rows });
    }
    return { success: true, closed: closed.data, holds, completed };
  },
  readPriorCorpMining(opID, systemID) {
    const found = require("./miningCargoCommits").readPriorCorpMining(opID);
    if (!found.success || !found.data.length) return found;
    if (!found.data.every(row => row.systemID === systemID)) return { success: false, errorMsg: "PAID_MINING_SYSTEM_CHANGED" };
    const scene = getSpaceRuntime().ensureScene(systemID);
    return { success: true, data: found.data, scene };
  },
  hasPendingMiningRecovery(opID, nowMs) {
    return require("./miningCargoCommits").hasUnfinishedPriorCorpMining(opID) ||
      module.exports.hasPendingCorpHandoff(opID, nowMs);
  },
  hasPendingCorpHandoff(opID, nowMs) {
    if (config.miningNpcCustodyPersistenceEnabled === false) return false;
    ensureOreCustodyRestored(nowMs);
    if (!oreCustodyRestored || oreCustody.hasRestoredCorpHandoff(opID)) return true;
    const journal = require("./miningCargoCommits");
    // Allow the squad poll to rearm a different pilot's paid lasers first.
    if (journal.hasUnfinishedPriorCorpMining(opID)) return false;
    const terminal = journal.completedMiningHolds(Number(String(opID).split("-")[0]), opID);
    return !terminal.success || terminal.data.some(hold => hold.rows.length > 0 ||
      Object.keys(oreCustody.getEntityHoldings(hold.holdingID)).length > 0);
  },
  collectManagedFleetOre,
  destroyManagedMiningFleet,
  destroyManagedMiningFleetsByOwner,
  spawnManagedIndustrialMiningCrew,
  spawnManagedMiningFleet,
  spawnManagedMiningHauler,
  finalizeOnGridMiningSupport,
  cleanupMiningFleetSupport,
  // LU trip departure recalls the same managed mining drones as hold-full/defense.
  recallFleetMiningDrones,
  pruneMiningFleet,
  registerAmbientMiningFleet,
  handleSceneCreated,
  handleSceneDisposed,
  handleMiningFleetCommand,
  handleMiningFleetAggroCommand,
  handleMiningFleetClearCommand,
  handleMiningFleetStatusCommand,
  handleMiningFleetRetreatCommand,
  handleMiningFleetResumeCommand,
  handleMiningFleetHaulCommand,
  tickScene,
  _testing: {
    adoptManagedPilotIdentity,
    buildCappedGroupProfilePlan,
    normalizeManagedIndustrialCrewRoster,
    rollbackManagedIndustrialCrewSpawn,
    applyManagedIndustrialCrewMemberState,
    tickEscortFleet,
    tickManagedCrewEscortDuty,
    selectEscortEngagementTarget,
    syncEscortDroneEngagement,
    despawnEscortDrones,
    spawnFleetWing,
    spawnMiningFleetInternal,
    MINING_FLEET_LIFETIME_MS,
    createMiningFleetRecord,
    parseMiningFleetCommandArguments,
    resolveNearestMineableTargetForKind,
    getMiningFleetsForScene,
    getSecurityBandForSystemID,
    resolveMiningFleetQuery,
    resolveMiningHaulerQuery,
    resolveResponsePlan,
    shouldTriggerHauling,
    retreatFleetToOrigin,
    retryPendingFleetRetreat,
    isFleetWarpInProgress,
    triggerFleetAggression,
    assessManagedIndustrialThreat,
    normalizeManagedThreatDoctrine,
    listCoLocatedManagedIndustrialFleets,
    resolveManagedCrewGuardian,
    isManagedRetreatThreatStillPresent,
    scanManagedIndustrialFleetThreat,
    beginManagedFleetDroneDefense,
    maintainManagedFleetDroneDefense,
    recallManagedFleetDefensiveDrones,
    resolveCrewDepartureStation,
    buildCrewDepartureSpawnStates,
    completeCrewDeparture,
    getNpcMiningCargoFullState,
    getNpcCargoCapacityM3,
    oreCustody,
    sealAndDeliverNpcOreHold,
    completeHaulCycle,
    resolveArrivedHaulerEntities,
    hasSupportHaulerReachedDropOff,
    buildMiningMovementOrder,
    areManualOrdersEquivalent,
    applyPassiveMiningFleetOverrides,
    scanLivingMiningThreat,
    livingBeltDefense,
    syncFleetMiningDrones,
    recallFleetMiningDrones,
    syncMiningApproachOrder,
    chooseFleetMineableTarget,
    chooseMineableTargetForMiner,
    syncMiningTargetLock,
    tickMiningFleet,
    advanceMiningFleetDeparture,
    destroyResponseWing,
    processOnGridMiningSupport,
    routeMinerCargoToJetcans,
    isMinerHoldFullForItsRock,
    isCompressedHaulDue,
    collectMiningJetcan,
    startOnGridHaulerDelivery,
    tickOnGridHaulerDeliveries,
    ensureSupportHaulerStates,
    syncLegacySupportHaulerFields,
    maintainMiningSupportBursts,
    deactivateMiningSupportBursts,
    applyMiningFleetCommandBurstAffinity,
    miningFleetStateByID,
    clearState() {
      for (const fleetRecord of [...miningFleetStateByID.values()]) {
        cleanupMiningFleetRuntimeResources(null, fleetRecord, {
          reason: "test_clear",
        });
        releaseManagedFleetResources(fleetRecord, "test_clear");
      }
      miningFleetStateByID.clear();
      startupSceneSeedSet.clear();
      oreCustody.resetLedger();
      nextMiningFleetID = 1;
    },
  },
};
