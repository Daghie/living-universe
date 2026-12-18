"use strict";

// Alliance and fleet bookkeeping. Deliberately free of every server import:
// no space runtime, no game store, no config. Everything it needs arrives as
// an argument, which is what lets the brain's decisions be unit tested without
// booting a world.
//
// Nothing here is persisted. A restart rebuilds the alliances from the
// catalog and rediscovers their fortizars, which is the right trade for a POC
// -- the only thing worth keeping across a restart is the structure, and the
// game store already keeps that.

const path = require("path");

const catalog = require(path.join(__dirname, "allianceCatalog"));

const FLEET_STATE = Object.freeze({
  // Spawned and doing its job at home.
  ACTIVE: "active",
  // Crossing between systems. Carries no hulls while it does.
  TRANSITING: "transiting",
  // On the enemy's grid, or fighting on its own.
  ENGAGING: "engaging",
  // Heading back to the home fortizar.
  RETURNING: "returning",
  // Wiped. Holds a slot open until the replacement cooldown expires.
  LOST: "lost",
});

function createFleetRecord(options = {}) {
  const nowMs = Number(options.nowMs) || 0;
  return {
    fleetID: String(options.fleetID || ""),
    allianceKey: String(options.allianceKey || ""),
    role: String(options.role || ""),
    state: String(options.state || FLEET_STATE.ACTIVE),
    // Where the fleet is right now. For a transiting fleet this is where it
    // will arrive, not where it left.
    systemID: Number(options.systemID) || 0,
    // Live hull entity IDs. Empty whenever the fleet is not materialized,
    // which is most of the time -- see allianceFleets.js.
    entityIDs: [],
    materialized: false,
    lastMaterializedAtMs: 0,
    // Set when a spawn is refused or comes back untrackable. Holds the next
    // attempt off so a fleet that cannot materialize costs one spawn a minute
    // rather than one every tick -- see allianceFleets.failMaterialization.
    materializeFailures: 0,
    materializeRetryAtMs: 0,
    // The mining wing miningNpcOperations owns on our behalf, when this is a
    // mining fleet standing on a belt.
    miningFleetID: 0,
    // Set when the fleet is standing on something: a belt for a miner, the
    // enemy fortizar for a raid.
    targetBeltID: 0,
    targetStructureID: 0,
    targetFleetID: null,
    // Which alliance `targetFleetID` belongs to. A fleet ID is only unique
    // within its own alliance, so a defence wing answering a raid needs both
    // halves to find the wing it is fighting.
    targetAllianceKey: "",
    // A single hull rather than a fleet: the aggressor a defence wing was
    // raised to answer, when the thing that shot at home was a player or a rat
    // rather than an enemy raid.
    targetEntityID: 0,
    // Ore held but not yet delivered, keyed by typeID.
    cargo: {},
    cargoVolumeM3: 0,
    createdAtMs: nowMs,
    stateChangedAtMs: nowMs,
    // Deadline for whatever the fleet is currently doing.
    nextDecisionAtMs: nowMs,
    lastAttackedAtMs: 0,
    lastAggressorEntityID: 0,
    lostAtMs: 0,
  };
}

function createAllianceRecord(definition, options = {}) {
  const nowMs = Number(options.nowMs) || 0;
  return {
    key: definition.key,
    definition,
    // Filled in by the bootstrap once the registry records exist.
    allianceID: 0,
    corporationID: 0,
    fortizarStructureID: 0,
    homeSystemID: definition.homeSystemID,
    fleets: new Map(),
    nextFleetNumber: 1,
    // Ore delivered to the fortizar, keyed by typeID. This is the thing the
    // POC is testing when it says "alliance tracking resources".
    resources: {},
    totalOreUnits: 0,
    totalOreVolumeM3: 0,
    deliveryCount: 0,
    // When each role may next be replenished after a loss.
    replenishAtMs: {},
    lastDefenceTriggerMs: 0,
    lastRaidDispatchMs: 0,
    // Counters worth reading back out of /alliance status.
    stats: {
      fleetsSpawned: 0,
      fleetsLost: 0,
      raidsDispatched: 0,
      defencesDispatched: 0,
      hullsLost: 0,
    },
    createdAtMs: nowMs,
  };
}

function createState(options = {}) {
  const nowMs = Number(options.nowMs) || 0;
  const alliances = new Map();
  for (const definition of catalog.ALLIANCES) {
    alliances.set(definition.key, createAllianceRecord(definition, { nowMs }));
  }
  return {
    alliances,
    startedAtMs: nowMs,
    bootstrapped: false,
    lastTickAtMs: 0,
  };
}

function getAlliance(state, key) {
  return (state && state.alliances.get(String(key || ""))) || null;
}

function listAlliances(state) {
  return state ? [...state.alliances.values()] : [];
}

// The two sides a staged fight is built from, whether or not the war is running.
//
// A duel needs four things off an alliance -- its key, its definition, and the
// two registry IDs the hulls are owned by -- and only the registry IDs come
// from the war. So a running war hands over its live records, the hulls carry
// its corporations and read as the alliances on the overview, and the fight is
// what it always was. With the war stopped the definitions are still in the
// catalog and the IDs are simply zero, which is exactly what the mixed duel's
// two unowned sides already do.
//
// This is what makes LU-Monitor's fleet buttons independent of the proof of
// concept: they demonstrate the fleet doctrine, and the doctrine is authored,
// not something the war produces.
function listStagingSides(state) {
  const live = listAlliances(state);
  if (live.length >= 2) return live;
  return catalog.ALLIANCES.map((definition) => ({
    key: definition.key,
    definition,
    allianceID: 0,
    corporationID: 0,
  }));
}

function nextFleetID(alliance) {
  const number = alliance.nextFleetNumber;
  alliance.nextFleetNumber += 1;
  return `${alliance.key}-${String(number).padStart(4, "0")}`;
}

function addFleet(alliance, fleet) {
  alliance.fleets.set(fleet.fleetID, fleet);
  alliance.stats.fleetsSpawned += 1;
  return fleet;
}

function getFleet(alliance, fleetID) {
  return (alliance && alliance.fleets.get(String(fleetID || ""))) || null;
}

function listFleets(alliance, role = null) {
  const all = alliance ? [...alliance.fleets.values()] : [];
  return role === null ? all : all.filter((fleet) => fleet.role === role);
}

// Fleets that count against the role cap. A lost fleet still holds its slot
// until the cooldown clears it, which is what stops an alliance re-spawning a
// wiped mining wing on the next tick.
function countLiveFleets(alliance, role) {
  return listFleets(alliance, role).filter(
    (fleet) => fleet.state !== FLEET_STATE.LOST,
  ).length;
}

function setFleetState(fleet, state, nowMs) {
  if (!fleet || fleet.state === state) return fleet;
  fleet.state = state;
  fleet.stateChangedAtMs = Number(nowMs) || 0;
  return fleet;
}

function markFleetLost(alliance, fleet, nowMs) {
  if (!fleet || fleet.state === FLEET_STATE.LOST) return fleet;
  setFleetState(fleet, FLEET_STATE.LOST, nowMs);
  fleet.lostAtMs = Number(nowMs) || 0;
  fleet.entityIDs = [];
  fleet.materialized = false;
  // Ore in the hold when the fleet died is ore the alliance never receives.
  fleet.cargo = {};
  fleet.cargoVolumeM3 = 0;
  alliance.stats.fleetsLost += 1;
  const cooldown = catalog.REPLACEMENT_COOLDOWN_MS[fleet.role] || 60_000;
  alliance.replenishAtMs[fleet.role] = (Number(nowMs) || 0) + cooldown;
  return fleet;
}

function removeFleet(alliance, fleetID) {
  return alliance ? alliance.fleets.delete(String(fleetID || "")) : false;
}

// Whether a role may be replenished. A role is blocked only while its
// cooldown is running; the cap itself is checked separately.
function canReplenish(alliance, role, nowMs) {
  const readyAtMs = Number(alliance.replenishAtMs[role]) || 0;
  return (Number(nowMs) || 0) >= readyAtMs;
}

function creditResources(alliance, cargo, options = {}) {
  const volumeM3 = Number(options.volumeM3) || 0;
  let units = 0;
  for (const [typeID, quantity] of Object.entries(cargo || {})) {
    const amount = Number(quantity) || 0;
    if (amount <= 0) continue;
    const key = String(typeID);
    alliance.resources[key] = (Number(alliance.resources[key]) || 0) + amount;
    units += amount;
  }
  if (units <= 0) return null;
  alliance.totalOreUnits += units;
  alliance.totalOreVolumeM3 += volumeM3;
  alliance.deliveryCount += 1;
  return { units, volumeM3 };
}

// What a fleet is doing, in the words a person watching would use. The panel
// shows this verbatim, so it says the thing worth knowing rather than naming
// the state constant -- "raiding uemon_directorate-0002" beats "engaging".
function describeFleetActivity(fleet, nowMs = Date.now()) {
  switch (fleet.state) {
    case FLEET_STATE.LOST:
      return "destroyed";
    case FLEET_STATE.TRANSITING: {
      const remainingMs = Math.max(0, (Number(fleet.arrivesAtMs) || 0) - nowMs);
      return `in transit, ${Math.ceil(remainingMs / 1000)}s out`;
    }
    case FLEET_STATE.ENGAGING:
      if (fleet.role === catalog.ROLE.DEFENCE) {
        return fleet.targetFleetID
          ? `holding the fortizar against ${fleet.targetFleetID}`
          : "defending home";
      }
      return fleet.targetFleetID
        ? `fighting ${fleet.targetFleetID} at the enemy fortizar`
        : "on the enemy fortizar, unopposed";
    case FLEET_STATE.RETURNING:
      return fleet.role === catalog.ROLE.MINING
        ? "hauling ore home"
        : "returning home";
    default:
      break;
  }
  if (fleet.role === catalog.ROLE.MINING) {
    return fleet.targetBeltID ? "mining a belt" : "waiting for a belt";
  }
  if (fleet.role === catalog.ROLE.RAID) return "staging at home";
  return "standing by";
}

function summarizeFleet(fleet, nowMs = Date.now()) {
  return {
    fleetID: fleet.fleetID,
    role: fleet.role,
    state: fleet.state,
    activity: describeFleetActivity(fleet, nowMs),
    systemID: fleet.systemID,
    beltID: fleet.targetBeltID || 0,
    structureID: fleet.targetStructureID || 0,
    targetFleetID: fleet.targetFleetID || null,
    targetAllianceKey: fleet.targetAllianceKey || "",
    hulls: fleet.entityIDs.length,
    expectedHulls: catalog.getFleetSize(fleet.role),
    materialized: fleet.materialized,
    // "No hulls because nobody is watching" and "no hulls because the spawn
    // failed" look identical from outside, and telling a person a wing is on
    // a belt that is empty when they fly to it is the panel lying to them.
    spawnFailed: (Number(fleet.materializeFailures) || 0) > 0 && !fleet.materialized,
    materializeFailures: Number(fleet.materializeFailures) || 0,
    retryInMs: Math.max(0, (Number(fleet.materializeRetryAtMs) || 0) - nowMs),
    cargoVolumeM3: Math.round(fleet.cargoVolumeM3),
    cargoFillPercent: Math.min(
      100,
      Math.round((fleet.cargoVolumeM3 / catalog.MINING_HAUL_THRESHOLD_M3) * 100),
    ),
    // Whether a fleet has been alive long enough to be interesting, and how
    // close it is to whatever it is waiting on.
    ageMs: Math.max(0, nowMs - fleet.createdAtMs),
    nextDecisionInMs: Math.max(0, (Number(fleet.nextDecisionAtMs) || 0) - nowMs),
  };
}

function summarizeAlliance(alliance, nowMs = Date.now()) {
  const byRole = {};
  for (const role of catalog.ROLES) {
    byRole[role] = listFleets(alliance, role).map((fleet) => summarizeFleet(fleet, nowMs));
  }
  return {
    key: alliance.key,
    allianceName: alliance.definition.allianceName,
    allianceTicker: alliance.definition.allianceTicker,
    allianceID: alliance.allianceID,
    corporationID: alliance.corporationID,
    homeSystemID: alliance.homeSystemID,
    homeSystemName: alliance.definition.homeSystemName,
    fortizarStructureID: alliance.fortizarStructureID,
    fleets: byRole,
    fleetCounts: Object.fromEntries(
      catalog.ROLES.map((role) => [
        role,
        { live: countLiveFleets(alliance, role), cap: catalog.FLEET_CAPS[role] || 0 },
      ]),
    ),
    // Ore still in holds, which is at risk until it is delivered. Worth
    // showing beside the ledger: the gap between them is what a raid is
    // trying to destroy.
    inTransitOreVolumeM3: Math.round(
      listFleets(alliance).reduce((sum, fleet) => sum + fleet.cargoVolumeM3, 0),
    ),
    resources: { ...alliance.resources },
    totalOreUnits: alliance.totalOreUnits,
    totalOreVolumeM3: Math.round(alliance.totalOreVolumeM3),
    deliveryCount: alliance.deliveryCount,
    stats: { ...alliance.stats },
  };
}

module.exports = {
  FLEET_STATE,
  createState,
  createFleetRecord,
  createAllianceRecord,
  getAlliance,
  listAlliances,
  listStagingSides,
  nextFleetID,
  addFleet,
  getFleet,
  listFleets,
  countLiveFleets,
  setFleetState,
  markFleetLost,
  removeFleet,
  canReplenish,
  creditResources,
  describeFleetActivity,
  summarizeFleet,
  summarizeAlliance,
};
