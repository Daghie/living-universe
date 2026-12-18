"use strict";

// The mining mission layer, on the secondary-service seam.
//
// Nothing decided which ore got mined, by whom, or where: a fleet was spawned
// into a scene and mined whatever was in front of it. This service is the layer
// above that. A demand names an ore and a reason; the layer picks a miner,
// picks a system that carries the ore and actually has a roid of it, watches
// the trip, and replans onto the next candidate system when a belt turns out
// empty. Missions run many at a time and survive a restart.
//
// It lives here rather than inside the living universe because this seam needs
// no core file edits and its parts are factories taking explicit dependencies,
// so all of it runs in the fast lane.
//
// **Off by default.** `xeve.miningMissions.miningMissionsEnabled`, or
// EVEJS_MINING_MISSIONS=1 for one run. It commands real miners, so an operator
// who has not asked for it should not get it.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const config = require(path.join(__dirname, "../../config"));

const log = require(path.join(__dirname, "../../utils/logger"));
const { createMiningMissionStore } = require(path.join(__dirname, "./miningMissionStore"));
// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../../modApi").livingSimClock.simNow();
const {
  createMiningMissionAuthority,
} = require(path.join(__dirname, "./miningMissionAuthority"));
const {
  createMiningMissionFleetAdapter,
} = require(path.join(__dirname, "./miningMissionFleetAdapter"));

const DEFAULT_TICK_INTERVAL_MS = 5_000;

let authority = null;
let tickHandle = null;
let ticking = false;

// Read at each call rather than captured: `enabled` is evaluated when the
// loader requires this file, and a test may flip the setting after that.
function isEnabled() {
  return config.miningMissionsEnabled === true &&
    engine.gameStore.mayMutateTable("miningMissionState");
}

function getTickIntervalMs() {
  const configured = Math.trunc(Number(config.miningMissionsTickIntervalMs));
  return Number.isFinite(configured) && configured >= 1_000
    ? configured
    : DEFAULT_TICK_INTERVAL_MS;
}

function build() {

  const createMiningOffGridCycleService = (...args) => engine.miningOffGridCycle.createMiningOffGridCycleService(...args);
  const buildMiningModuleSnapshot = (...args) => engine.miningDogma.buildMiningModuleSnapshot(...args);

  const offGrid = createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    readPersistedSystemEntities: (systemID) => (
      engine.miningRuntimeState.readPersistedSystemEntities(systemID)
    ),
  });
  const minerFleet = createMiningMissionFleetAdapter({
    livingUniverse: engine.livingUniverseRuntime,
    // Seeding a baseline for every candidate system would generate belts across
    // the map to answer one question, so this reads what is already persisted.
    listOffGridMineables: (options) => offGrid.listOffGridMineables({
      ...options,
      seedBaselines: false,
    }),
  });
  // Missions plan against the effective view: what a system offers under the lowsec
  // resource policy, not the static table alone. The module export carries no lookup
  // methods itself, so the default service is resolved here.
  const intelligence = engine.miningResourceIntelligence.getDefaultResourceIntelligenceService();
  const nearestHome = require("../livingDangerMap").createDistanceIndex({
    neighbors: (systemID) => engine.marketTopology.getNeighborSystemIDs(systemID),
  });
  return createMiningMissionAuthority({
    store: createMiningMissionStore(),
    resourceIntelligence: {
      systemsForAsteroidType: (typeID) => intelligence.effectiveSystemsForAsteroidType(typeID),
      candidateLocations: (typeID) => intelligence.candidateLocations(typeID),
      systemsForResourceType: (typeID, resourceFamily) => (
        intelligence.systemsForResourceType(typeID, resourceFamily)
      ),
      candidateResourceLocations: (typeID, resourceFamily) => (
        intelligence.candidateResourceLocations(typeID, resourceFamily)
      ),
    },
    minerFleet,
    danger: require("../livingDangerMap").shared(),
    // One breadth-first pass per home system, cached per home (livingDangerMap); no pair entries in
    // marketTopology's cache, no search per candidate.
    jumpCount: nearestHome.jumpCount,
    stationSystemID: (stationID) => {
      const station = engine.worldData.getStationByID(stationID);
      return station && (station.solarSystemID || station.systemID) || 0;
    },
    typeName: typeID => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.name,
    refiningProfile: typeID => engine.reprocessingStaticData.getReprocessingProfile(typeID),
    mineralForDemand: demandID => engine.livingEconomyRuntime.listOpenMiningDemands()
      .find(demand => String(demand.demandID) === String(demandID))?.mineralTypeID,
    logger: log,
  });
}

function getAuthority() {
  if (!authority) {
    authority = build();
  }
  return authority;
}

// The living economy's half of the trigger.
//
// A manufacturing line blocked for want of a mineral files a mining demand: an
// ore, a corporation, the units that would cover the shortfall at that
// corporation's own refining yield, and the reason the authority already
// accepts. The economy never calls this service — it cannot, the layering runs
// the other way and this is off by default — so the demands are polled here and
// answered by writing a mission ID back onto them.
//
// A demand carrying an open mission is renewed rather than re-read, because a
// mining trip can outlast the demand's own window and a demand that expired
// under a miner still flying it would file a second mission for the same ore.
function pumpEconomyDemands(nowMs) {
  if (!engine.subsystemGates.isEnabled("livingEconomy", config)) {
    return { claimed: 0, closed: 0 };
  }
  const authority = getAuthority();
  const openDemands = engine.livingEconomyRuntime.listOpenMiningDemands();
  const missionsByID = new Map(
    (authority.getStatus({
      nowMs,
      missionIDs: openDemands.map((demand) => String(demand.missionID || "")).filter(Boolean),
    }).missions || [])
      .map((mission) => [String(mission.missionID || ""), mission]),
  );
  let claimed = 0;
  let closed = 0;
  const updates = [];
  const resolve = (demandID, patch) => updates.push({ demandID, patch });
  try {
    for (const demand of openDemands) {
      const missionID = String(demand.missionID || "");
      if (missionID) {
        const mission = missionsByID.get(missionID);
        const phase = String(mission && mission.phase || "");
        if (!mission || phase === "complete" || phase === "failed") {
          resolve(demand.demandID, {
            status: "closed",
            closeReason: phase || "mission-lost",
            // #330: the finished order's credit, kept on the demand for the Monitor.
            ...(mission ? { deliveredUnits: Number(mission.deliveredUnits) || 0 } : {}),
          });
          closed += 1;
          continue;
        }
        resolve(demand.demandID, {});
        continue;
      }
      const result = authority.requestMission({
        demandID: demand.demandID,
        typeID: demand.oreTypeID,
        typeName: demand.oreTypeName,
        reason: demand.reason,
        requestedUnits: demand.requestedUnits,
        mineralTypeID: demand.mineralTypeID,
        corporationID: demand.corporationID,
        stationID: demand.stationID,
        destinationSystemID: demand.systemID,
        factionID: demand.factionID,
        resourceFamily: demand.resourceFamily,
        requiredIceSupply: demand.requiredIceSupply === true,
        nowMs,
      });
      if (result && result.success === true) {
        resolve(demand.demandID, { missionID: result.data.missionID });
        claimed += 1;
        continue;
      }
      resolve(demand.demandID, {
        missionError: String(result && result.errorMsg || "MISSION_NOT_RAISED"),
      });
    }
  } finally {
    // Keep earlier claims and renewals even if a later mission request throws.
    engine.livingEconomyRuntime.resolveMiningDemands(updates, nowMs);
  }
  return { claimed, closed };
}

// b27: true once the store's shutdown has begun (it refuses every write from then on), as phantomBids does. A
// clean stop logged '[MiningMissions] tick failed: gameStore shutdown is in progress' once (b26 rehearsal).
function storeClosing() {
  try {
    return engine.gameStore.isShutdownInProgress() === true;
  } catch (error) {
    return false;
  }
}

function runTick() {
  if (ticking || !isEnabled() || storeClosing()) {
    return;
  }
  ticking = true;
  try {
    getAuthority().tick();
    try {
      pumpEconomyDemands(simNow());
    } catch (error) {
      // A living economy that is not up, or a demand row this build does not
      // understand, must not stop missions already in flight from advancing.
      log.warn(
        `[MiningMissions] economy demand pump failed: ` +
        `${String(error && error.message || error)}`,
      );
    }
  } catch (error) {
    // One bad pass must not stop the timer; a mission that keeps throwing is
    // failed by the authority's own per-mission guard.
    log.err(`[MiningMissions] tick failed: ${String(error && error.message || error)}`);
  } finally {
    ticking = false;
  }
}

function exec() {
  if (!isEnabled()) {
    return;
  }
  const resumed = getAuthority().resume();
  log.info(
    `[MiningMissions] resumed ${resumed.openCount} open mission(s) ` +
    `of ${resumed.missionCount} on record`,
  );
  // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
  tickHandle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("miningMissions.tick", runTick), getTickIntervalMs());
  if (typeof tickHandle.unref === "function") {
    tickHandle.unref();
  }
}

function stop() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
  authority = null;
}

module.exports = {
  get enabled() {
    return isEnabled();
  },
  serviceName: "miningMissions",
  exec,
  stop,
  getAuthority,
  _testing: {
    build,
    pumpEconomyDemands,
    runTick,
    isEnabled,
    getTickIntervalMs,
  },
};
