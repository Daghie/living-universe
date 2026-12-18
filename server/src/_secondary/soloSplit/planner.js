"use strict";

// Solo split for existing worlds (owner Q-SOLO = C, 18 Nov 2026). Pure helpers over plain
// population rows: which wings may split or merge, what the new rows look like, and how they
// are applied. No engine import (a _secondary file may not import the engine); the runtime
// passes its own checks and indexes in through the module in ./index.js.
//
// Design: internal-docs/reviewers/population/DESIGN-solo-split-existing-worlds-20261118.md.

const soloPilots = require("../soloPilots");

const DOCKED = "docked";
const MAX_PERCENT = 50;
// The largest authored pack of each role (ROLE_PACK_SIZES in livingFactionPlacementPolicy.js).
const WING_SIZE = Object.freeze({ hauler: 3, miner: 4 });
// The pack keys genesis gives a pure hauler or miner pack, plus the suffix a split adds.
// Mixed packs (`allocation:F:miner:mixed:N`, the support wings) and travel packs do not match.
const PACK_KEY = /^allocation:(\d+):(hauler|miner):(\d+)(?::split:\d+)?$/;
// A one-pilot hauler on a shuttle key is a planetary operator slot (planetaryOperators/operators.js).
const SHUTTLE_KEY = /^allocation:(\d+):shuttle:(\d+)$/;
const SPLIT_SUFFIX = /:split:\d+$/;
const STAGGER_MS = 60_000;
// Merged-away flight ids are kept only for the id high-water (the next flight number is max(live, retired) + 1; readers:
// soloSplit/index.js rebuild and livingUniverseRuntime's flightCursor). Compaction runs past this many entries, down to
// the newest half plus the highest id, so repeated raise/lower of the percent cannot grow the persisted list.
const MAX_RETIRED_FLIGHT_IDS = 512;

// Split order: wings whose hulls match the genesis solo odds go first (soloPilots.js).
const MINER_TIER_ORDER = Object.freeze(["entry", "competent", "specialist"]);
const HAULER_BAND_ORDER = Object.freeze(["haulerCivilian", "haulerStandard", "haulerBulk", "haulerSecure", "haulerTrunk"]);

// Fields that must be empty on every flight we touch: work, custody, reservations, duty, combat.
const BUSY_FIELDS = Object.freeze([
  "freightJobID", "encounterID", "missionJourney", "missionID", "replacementDemandIDs",
  "miningFleetID", "miningManifest", "miningRefitBlocker", "miningRefitIntent", "miningBeltReservation",
  "miningSiteJourney", "miningSiteTransition", "miningOrderNextStop", "miningReturnWorkStopped",
  "manufacturerTrip", "dutyRelocation", "virtualTravel", "freightReposition", "freightRepositionID",
  "stationCollectionJobID", "physicalReservationID", "materialReservationID", "reservationID",
  "cargo", "cargoManifest", "cargoReservationID", "industryJobID", "researchJobID", "researchReservationID",
  "lowsecExpedition", "knownSpaceIceExpedition", "gasExpedition", "shipmentEscort", "securityAssignment",
  "roamingGroupID", "roamingPhase", "combatPinnedSinceMs", "defenseOwnerID", "defenseClientFlightID",
  "defenseMembers", "huntTravel", "huntReport", "huntCharacterID", "huntLeaderID", "pirateHunt", "flee", "fleeShelter", "fleeCelestials", "protectionSupplyHold",
  "estateReturnPending", "shipFetchCapsule", "targetEntityID", "droneEntityIDs", "warpPlan", "poweredUndock",
  "leadEntityID", "capsuleerTaskHold", "capsuleerRouteTransfer", "capsuleerRouteTask", "capsuleerGroupRecovery",
  "capsuleerRecoveryID", "retirementOperationID", "retirementReplacementOperationID",
  "missionTypeID", "missionSupplierCorporationID", "missionStartCycle", "missionResourceFamily",
  "missionRequestedUnits", "missionFactionID", "missionDestinationSystemID", "missionDestinationStationID",
  "missionCorporationID", "pseudoParentID",
  // Our own: a row a split or merge made, until the save that holds it is durable (review M1).
  "soloSplitHeld",
]);
// Timestamps that are duty only while they lie in the future.
const TIMED_FIELDS = Object.freeze(["defenseUntilMs", "huntUntilMs"]);
// Lists of { expiresAtMs } that are duty only while an entry is live (livingProtection prunes on write).
const EXPIRING_FIELDS = Object.freeze(["securityMarks", "securityReports"]);
// Keyed by actorID; each entry follows its pilot. An entry carrying cargo is custody.
const ACTOR_KEYED_FIELDS = Object.freeze(["journeyHullState"]);
// Pilot-level work, custody and holds (the retirement list misses several; review S1).
const ACTOR_BUSY_FIELDS = Object.freeze([
  "cargo", "cargoHold", "cargoItems", "freight", "oreHold", "miningCargo", "gasCargoReceipt",
  "industryCargo", "researchCargo", "researchReservation", "researchPresence", "industryJobID", "researchJobID",
  "activeJourney", "manufacturingJourney", "researchJourney", "projectReservation", "freightReposition",
  "replacementDemandIDs", "supplyDemandIDs", "fetch", "capsuleerRecovery", "capsuleerDetached",
  "manufacturerExchangeIntent", "haulerMoveupIntent", "tacklerRefitIntent", "miningRefitIntent", "miningRefitNeed",
  "pendingIceDestruction", "awaitingStockShipTypeID", "stockFitRecovery", "retirementOperationID",
  "retirementReplacementOperationID", "liveDroneEntityIDs",
]);
// History a quiet flight may carry; a split row starts without it.
const HISTORY_FIELDS = Object.freeze([
  "lastTransitionReason", "lastError", "lastMissionJourney", "lastManufacturerTrip", "lastFreightReposition",
  "lastReleasedMiningOrder", "territoryRefusals", "territoryRefusedLogged", "territoryRefusedSinceMs",
  "receivedHuntReport", "huntCancelledAtMs", "hostileAtMs", "_homePoliceHotUntilMs", "_hostilityArmLogged",
  "weaponAtMs", "hullID", "hullAtMs", "droneAtMs", "clockAtMs", "securityStatus", "defenseStage", "defenseStartAtMs",
  "huntCooldownUntilMs", "lastPirateHunt", "scoutVisits", "scoutPatrolAtMs",
  "capsuleerGroupResumedID", "capsuleerGroupFinishedID", "materializationID", "materializationNonce",
]);
// #591: throttles a quiet flight carries. Not work, never a blocker: a split row keeps the parent's (structuredClone),
// a merged wing keeps the latest of its members', so no pilot's throttle gets shorter. freightRepositionCooldownUntilMs is
// set when a freight reposition closes and never cleared (livingEconomyRuntime closeFreightReposition); unknown to this list
// it refused every hauler/miner that ever repositioned, for good (373 refusals in b28 run8, SS-9 merges 0 -> 1).
const CARRIED_TIMESTAMP_FIELDS = Object.freeze(["freightRepositionCooldownUntilMs"]);
// What a flight is: everything mintPlannedFlight writes, the genesis extras, and our own record.
const IDENTITY_FIELDS = Object.freeze([
  "flightID", "family", "pirateRole", "coverageKey", "coverageRole", "coverageRoles", "roleSequence",
  "allocationPolicyRevision", "tier", "rung", "haulerMixVersion", "haulerGroupKey", "spawnGroupID", "routeID",
  "dynamicRouteSpec", "routeClass", "riskBand", "minimumSecurity", "doctrineFactionKey", "campaignID",
  "campaignName", "campaignIntensity", "logisticsProfile", "miningSupportProfile", "resourceFamily", "actorIDs",
  "operationalBaseStationID", "homeNodeIndex", "homeStationID", "homeStationName", "homeSystemID",
  "homeSystemName", "homeCorporationID", "homeCorporationName", "homeFactionID", "homeFactionName",
  "coverageCorporationID", "currentNodeIndex", "currentSystemID", "direction", "phase", "nextTransitionAtMs",
  "materialized", "entityIDs", "miningCycleNumber", "roleWorkContracts", "pirateMining", "pirateMiningEscort",
  "pirateMiningWing", "empireTerritoryRevision", "plannedSystemIDs", "employerSpecialty", "miningFitRole",
  "soloSplitFrom",
]);
const KNOWN_FIELDS = new Set([...BUSY_FIELDS, ...TIMED_FIELDS, ...EXPIRING_FIELDS, ...ACTOR_KEYED_FIELDS,
  ...HISTORY_FIELDS, ...IDENTITY_FIELDS, ...CARRIED_TIMESTAMP_FIELDS]);
// Reset on a new split row: the values mintPlannedFlight starts a flight with.
const FRESH_VALUES = Object.freeze({
  materialized: false, physicalReservationID: null, entityIDs: [], leadEntityID: 0, poweredUndock: null,
  warpPlan: null, miningFleetID: 0, miningCycleNumber: 0, miningManifest: null, freightJobID: null,
  virtualTravel: null, lastError: null,
});

function isEmpty(value) {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function trailingNumber(id) {
  return Number(/(\d+)$/.exec(String(id || ""))?.[1]) || 0;
}

// A list over MAX_RETIRED_FLIGHT_IDS becomes the highest-numbered id plus the newest half; the high-water never drops.
// Cost: O(list) once per MAX/2 merges. A list within the bound is returned as it is.
function boundRetiredFlightIDs(list) {
  if (!Array.isArray(list) || list.length <= MAX_RETIRED_FLIGHT_IDS) return list;
  const keep = MAX_RETIRED_FLIGHT_IDS / 2;
  let top = list[0];
  for (const id of list) if (trailingNumber(id) > trailingNumber(top)) top = id;
  const tail = list.slice(list.length - keep);
  return tail.includes(top) ? tail : [top, ...tail.slice(1)];
}

function byActorNumber(left, right) {
  return trailingNumber(left) - trailingNumber(right);
}

function flightIDFor(number) {
  return `living_flight_${String(number).padStart(4, "0")}`;
}

function clampPercent(value) {
  return Math.min(MAX_PERCENT, Math.max(0, Math.trunc(Number(value) || 0)));
}

// ---- targets ----

function targetSolos(eligiblePilots, wingSize, percent) {
  return soloPilots.splitPacks(eligiblePilots, wingSize, percent).solos;
}

function direction({ solos, target, wingSize }) {
  if (solos + wingSize <= target) return "split";
  if (solos - wingSize >= target) return "merge";
  return "hold";
}

// Coordinator ruling 18 Nov (Q1, may change with the owner's answer): the config wins, but a
// share below the world's genesis share needs the percent to be written in the config, not a
// missing or default key.
function mergeFloorPercent({ configPercent, explicit, genesisPercent }) {
  const config = clampPercent(configPercent);
  const genesis = clampPercent(genesisPercent);
  if (config < genesis && explicit !== true) return { percent: genesis, belowGenesis: false };
  return { percent: config, belowGenesis: config < genesis };
}

// ---- eligibility ----

function wingShape(flight, actors, options = {}) {
  if (!flight || !Array.isArray(flight.actorIDs) || flight.actorIDs.length < 1) return null;
  const role = String(flight.family || "");
  if (!WING_SIZE[role] || flight.coverageRole !== role) return null;
  const key = String(flight.coverageKey || "");
  if (SHUTTLE_KEY.test(key) || !PACK_KEY.test(key) || PACK_KEY.exec(key)[2] !== role) return null;
  if (Number(PACK_KEY.exec(key)[1]) !== Number(flight.homeFactionID)) return null;
  if ((options.pirateFactionIDs || []).map(Number).includes(Number(flight.homeFactionID))) return null;
  if (flight.pirateMining || flight.pirateMiningWing || flight.pirateMiningEscort || flight.pirateRole) return null;
  if (flight.capsuleerGroupRecovery || flight.capsuleerRecoveryID) return null;
  if (role === "hauler" && !flight.haulerGroupKey) return null;
  if (!Array.isArray(flight.roleSequence) || flight.roleSequence.length !== flight.actorIDs.length ||
      flight.roleSequence.some(entry => entry !== role)) return null;
  if (!Array.isArray(actors) || actors.length !== flight.actorIDs.length ||
      actors.some(actor => !actor || actor.role !== role)) return null;
  return { role, wingSize: WING_SIZE[role], solo: flight.actorIDs.length === 1 };
}

// Lower ranks split first; null = never split.
function splitRank(flight, actors, options = {}) {
  const shape = wingShape(flight, actors, options);
  if (!shape || shape.solo) return null;
  const order = shape.role === "miner"
    ? MINER_TIER_ORDER.indexOf(String(flight.tier || ""))
    : HAULER_BAND_ORDER.indexOf(String(flight.haulerGroupKey || ""));
  if (order < 0) return null;
  return order * 10_000_000 + Math.min(...flight.actorIDs.map(trailingNumber));
}

// ---- the quiet gate: the row half ----

function rowBlockers(flight, actors, options = {}) {
  const blockers = [];
  if (!flight) return ["flight-missing"];
  if (flight.phase !== DOCKED) blockers.push("not-docked");
  const base = Number(flight.operationalBaseStationID || flight.homeStationID) || 0;
  if (options.berthStationID !== undefined
    ? Number(options.berthStationID) !== base
    : Number(flight.currentSystemID) !== Number(flight.homeSystemID)) blockers.push("not-at-base");
  if (flight.materialized === true || !isEmpty(flight.entityIDs) ||
      (actors || []).some(actor => actor && Number(actor.liveEntityID) > 0)) blockers.push("in-space");
  for (const field of BUSY_FIELDS) {
    if (!isEmpty(flight[field])) blockers.push(`busy:${field}`);
  }
  const nowMs = Number(options.nowMs) || 0;
  for (const field of TIMED_FIELDS) {
    if (Number(flight[field]) > nowMs) blockers.push(`busy:${field}`);
  }
  for (const field of EXPIRING_FIELDS) {
    if (Array.isArray(flight[field]) && flight[field].some(entry => !(Number(entry?.expiresAtMs) <= nowMs))) {
      blockers.push(`busy:${field}`);
    }
  }
  for (const field of ACTOR_KEYED_FIELDS) {
    const entries = flight[field];
    if (isEmpty(entries)) continue;
    if (typeof entries !== "object" || Array.isArray(entries) ||
        Object.keys(entries).some(actorID => !(flight.actorIDs || []).includes(actorID)) ||
        Object.values(entries).some(entry => !isEmpty(entry?.cargo))) blockers.push(`busy:${field}`);
  }
  for (const actor of actors || []) {
    if (!actor) continue;
    for (const field of ACTOR_BUSY_FIELDS) {
      if (!isEmpty(actor[field])) blockers.push(`actor-busy:${field}`);
    }
    if (actor.stockReservationID && actor.stockDrawn !== true) blockers.push("actor-busy:stock-issue-pending");
  }
  if (Number(options.nowMs) > 0 && !(Number(flight.nextTransitionAtMs) > Number(options.nowMs))) blockers.push("wake-due");
  for (const field of Object.keys(flight)) {
    if (!KNOWN_FIELDS.has(field) && !isEmpty(flight[field])) blockers.push(`unknown-field:${field}`);
  }
  if (!Array.isArray(actors) || actors.length !== (flight.actorIDs || []).length ||
      actors.some(actor => !actor || actor.flightID !== flight.flightID)) blockers.push("actor-custody");
  for (const record of Object.values(options.retirements || {})) {
    const named = [record?.outgoingFlightID, ...(record?.replacement?.flightIDs || [])].map(String);
    if (named.includes(String(flight.flightID))) {
      blockers.push("retirement-record");
      break;
    }
  }
  return blockers;
}

// Review fix 1: a mark read from disk belongs to a save that is durable (it was read back), so it is cleared
// when the population loads, whatever the switch says. Returns the cleared flight ids. One pass at load.
function clearHolds(state) {
  const cleared = [];
  for (const flight of Object.values(state && state.flights || {})) {
    if (!flight || flight.soloSplitHeld === undefined) continue;
    delete flight.soloSplitHeld;
    cleared.push(flight.flightID);
  }
  return cleared;
}

// ---- split ----

function buildSplit(parent, actors, { nextFlightNumber, nowMs }) {
  const ordered = [...actors].sort((a, b) => byActorNumber(a.actorID, b.actorID));
  const role = String(parent.family);
  const soloSplitFrom = { parentFlightID: parent.flightID, spawnGroupID: parent.spawnGroupID,
    coverageKey: parent.coverageKey, atMs: nowMs };
  const newFlights = [];
  const actorMoves = [];
  ordered.slice(1).forEach((actor, index) => {
    const row = clone(parent);
    for (const field of HISTORY_FIELDS) delete row[field];
    for (const field of ACTOR_KEYED_FIELDS) {
      delete row[field];
      if (parent[field]?.[actor.actorID]) row[field] = { [actor.actorID]: clone(parent[field][actor.actorID]) };
    }
    Object.assign(row, clone(FRESH_VALUES));
    const flightID = flightIDFor(nextFlightNumber + index);
    const number = trailingNumber(actor.actorID);
    Object.assign(row, {
      flightID,
      actorIDs: [actor.actorID],
      roleSequence: [role],
      coverageKey: `${parent.coverageKey}:split:${number}`,
      nextTransitionAtMs: Number(parent.nextTransitionAtMs) + ((number * 7919) % 61) * 1_000,
      lastTransitionReason: "solo-split",
      soloSplitFrom: { ...soloSplitFrom },
    });
    newFlights.push(row);
    actorMoves.push({ actorID: actor.actorID, flightID });
  });
  const parentPatch = { actorIDs: [ordered[0].actorID], roleSequence: [role], soloSplitFrom: { ...soloSplitFrom } };
  const removeFromParent = [];
  for (const field of ACTOR_KEYED_FIELDS) {
    if (isEmpty(parent[field])) continue;
    const kept = parent[field][ordered[0].actorID];
    if (kept) parentPatch[field] = { [ordered[0].actorID]: clone(kept) };
    else removeFromParent.push(field);
  }
  return {
    kind: "split",
    parentFlightID: parent.flightID,
    parentPatch,
    removeFromParent,
    newFlights,
    actorMoves,
  };
}

// ---- merge ----

function mergeGroupKey(flight) {
  // The kept row's route is the only one that survives, so the route's class and risk must agree (review N2).
  const common = [flight.family, flight.homeFactionID, flight.homeCorporationID, flight.homeStationID,
    flight.operationalBaseStationID, flight.routeClass, flight.riskBand, flight.minimumSecurity,
    flight.resourceFamily || ""].join("|");
  return flight.family === "hauler"
    ? `${common}|${flight.haulerGroupKey}|${flight.spawnGroupID}`
    : `${common}|${flight.tier}`;
}

// Sets of `wingSize` one-pilot flights that may become one wing: siblings of one split first,
// then the rest by pilot age. The caller passes flights that already passed the gate.
function mergeSets(flights, { wingSize }) {
  const groups = new Map();
  for (const flight of flights) {
    if (!Array.isArray(flight.actorIDs) || flight.actorIDs.length !== 1) continue;
    if (SHUTTLE_KEY.test(String(flight.coverageKey || ""))) continue;
    const key = mergeGroupKey(flight);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(flight);
  }
  const sets = [];
  for (const members of groups.values()) {
    members.sort((a, b) => byActorNumber(a.actorIDs[0], b.actorIDs[0]));
    const used = new Set();
    const byParent = new Map();
    for (const flight of members) {
      const parent = flight.soloSplitFrom?.parentFlightID;
      if (!parent) continue;
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(flight);
    }
    for (const siblings of byParent.values()) {
      while (siblings.filter(f => !used.has(f)).length >= wingSize) {
        const set = siblings.filter(f => !used.has(f)).slice(0, wingSize);
        set.forEach(f => used.add(f));
        sets.push(set);
      }
    }
    const rest = members.filter(f => !used.has(f));
    for (let index = 0; index + wingSize <= rest.length; index += wingSize) sets.push(rest.slice(index, index + wingSize));
  }
  return sets;
}

function buildMerge(set, getActor, { groupEntries, wingGroupFor } = {}) {
  const ordered = [...set].sort((a, b) => byActorNumber(a.actorIDs[0], b.actorIDs[0]));
  const parentID = ordered[0].soloSplitFrom?.parentFlightID;
  const siblings = Boolean(parentID) && ordered.every(f => f.soloSplitFrom?.parentFlightID === parentID);
  const lead = (siblings && ordered.find(f => f.flightID === parentID)) || ordered[0];
  const role = String(lead.family);
  const actorIDs = ordered.flatMap(f => f.actorIDs).sort(byActorNumber);
  const kept = clone(lead);
  let spawnGroupID = siblings ? lead.soloSplitFrom.spawnGroupID : lead.spawnGroupID;
  const entries = typeof groupEntries === "function" ? Number(groupEntries(spawnGroupID)) || 0 : actorIDs.length;
  if (entries < actorIDs.length) {
    const fallback = typeof wingGroupFor === "function" ? wingGroupFor(role, actorIDs.length) : null;
    const fallbackEntries = fallback && typeof groupEntries === "function" ? Number(groupEntries(fallback)) || 0 : 0;
    if (!fallback || fallbackEntries < actorIDs.length) {
      throw new Error(`SOLO_MERGE_GROUP_TOO_SMALL: ${spawnGroupID} holds ${entries} for ${actorIDs.length} pilots`);
    }
    spawnGroupID = fallback;
  }
  Object.assign(kept, {
    actorIDs,
    roleSequence: Array(actorIDs.length).fill(role),
    coverageKey: siblings ? lead.soloSplitFrom.coverageKey : String(lead.coverageKey).replace(SPLIT_SUFFIX, ""),
    spawnGroupID,
    nextTransitionAtMs: Math.max(...ordered.map(f => Number(f.nextTransitionAtMs) || 0)),
    lastTransitionReason: "solo-merge",
  });
  delete kept.soloSplitFrom;
  for (const field of CARRIED_TIMESTAMP_FIELDS) {
    const latest = Math.max(0, ...ordered.map(f => Number(f[field]) || 0));
    if (latest > 0) kept[field] = latest;
    else delete kept[field];
  }
  for (const field of ACTOR_KEYED_FIELDS) {
    const merged = Object.assign({}, ...ordered.map(f => clone(f[field]) || {}));
    if (isEmpty(merged)) delete kept[field];
    else kept[field] = merged;
  }
  const actorMoves = actorIDs
    .filter(actorID => getActor(actorID)?.flightID !== kept.flightID)
    .map(actorID => ({ actorID, flightID: kept.flightID }));
  return {
    kind: "merge",
    kept,
    deletedFlightIDs: ordered.filter(f => f.flightID !== kept.flightID).map(f => f.flightID),
    actorMoves,
  };
}

// ---- apply (synchronous, in place) ----

// Rows are edited in place, never replaced, so anything holding a flight object keeps a live one.
function applyPlan(state, plan) {
  const flightIDs = [];
  const deletedFlights = [];
  if (plan.kind === "split") {
    const parent = state.flights[plan.parentFlightID];
    if (!parent) throw new Error(`SOLO_SPLIT_PARENT_MISSING: ${plan.parentFlightID}`);
    for (const row of plan.newFlights) {
      if (state.flights[row.flightID]) throw new Error(`SOLO_SPLIT_FLIGHT_EXISTS: ${row.flightID}`);
    }
    Object.assign(parent, clone(plan.parentPatch));
    for (const field of plan.removeFromParent || []) delete parent[field];
    flightIDs.push(parent.flightID);
    for (const row of plan.newFlights) {
      state.flights[row.flightID] = row;
      flightIDs.push(row.flightID);
    }
  } else if (plan.kind === "merge") {
    const target = state.flights[plan.kept.flightID];
    if (!target) throw new Error(`SOLO_MERGE_TARGET_MISSING: ${plan.kept.flightID}`);
    for (const field of Object.keys(target)) if (!(field in plan.kept)) delete target[field];
    Object.assign(target, clone(plan.kept));
    flightIDs.push(target.flightID);
    state.retiredFlightIDs = Array.isArray(state.retiredFlightIDs) ? state.retiredFlightIDs : [];
    for (const flightID of plan.deletedFlightIDs) {
      const row = state.flights[flightID];
      if (!row) continue;
      deletedFlights.push(row);
      delete state.flights[flightID];
      // Review fix 2: a loop that collected this row object before an await (the economy freight pass, the
      // faction logistics assign loop) may still hold it. No pilots and held: every job writer refuses it.
      row.actorIDs = [];
      row.soloSplitHeld = true;
      flightIDs.push(flightID);
      if (!state.retiredFlightIDs.includes(flightID)) state.retiredFlightIDs.push(flightID);
    }
    state.retiredFlightIDs = boundRetiredFlightIDs(state.retiredFlightIDs);
  } else {
    throw new Error(`SOLO_SPLIT_PLAN_UNKNOWN: ${plan && plan.kind}`);
  }
  updateDeploymentLists(state, plan);
  const actorIDs = [];
  for (const move of plan.actorMoves) {
    const actor = state.actors[move.actorID];
    if (!actor) throw new Error(`SOLO_SPLIT_ACTOR_MISSING: ${move.actorID}`);
    actor.flightID = move.flightID;
    actorIDs.push(move.actorID);
  }
  return { flightIDs, actorIDs, deletedFlights };
}

// The corporate territory audit lists each base's flights (livingTerritorialPopulation.js:384, 1356;
// read by the Monitor inspector and unstaffedBaseStationIDs). Kept in step, same save (review S2).
function updateDeploymentLists(state, plan) {
  const row = plan.kind === "split" ? plan.newFlights[0] : plan.kept;
  if (!row) return false;
  const corporation = (state.corporateTerritories?.corporations || [])
    .find(entry => Number(entry?.corporationID) === Number(row.homeCorporationID));
  const base = (corporation?.bases || []).find(entry => Number(entry?.stationID) === Number(row.operationalBaseStationID));
  if (!base) return false;
  const list = Array.isArray(base.deploymentFlightIDs) ? base.deploymentFlightIDs : [];
  const next = plan.kind === "split"
    ? [...list, ...plan.newFlights.map(f => f.flightID).filter(id => !list.includes(id))]
    : list.filter(id => !plan.deletedFlightIDs.includes(id));
  if (plan.kind === "merge" && !next.includes(plan.kept.flightID)) next.push(plan.kept.flightID);
  base.deploymentFlightIDs = next;
  return true;
}

// ---- audit: every actor and flight agree ----

function audit(state) {
  const problems = [];
  const claimed = new Map();
  for (const flight of Object.values(state.flights || {})) {
    for (const actorID of flight.actorIDs || []) {
      if (claimed.has(actorID)) problems.push(`actor-claimed-twice:${actorID}`);
      claimed.set(actorID, flight.flightID);
      const actor = state.actors?.[actorID];
      if (!actor) problems.push(`actor-missing:${actorID}`);
      else if (actor.flightID !== flight.flightID) problems.push(`actor-names-other-flight:${actorID}`);
    }
  }
  for (const [actorID, actor] of Object.entries(state.actors || {})) {
    if (actor && actor.flightID && !state.flights?.[actor.flightID]) problems.push(`flight-missing:${actorID}`);
    else if (actor && actor.flightID && claimed.get(actorID) !== actor.flightID) problems.push(`flight-omits-actor:${actorID}`);
  }
  return problems;
}

module.exports = {
  ACTOR_BUSY_FIELDS,
  ACTOR_KEYED_FIELDS,
  EXPIRING_FIELDS,
  TIMED_FIELDS,
  BUSY_FIELDS,
  HISTORY_FIELDS,
  IDENTITY_FIELDS,
  MAX_PERCENT,
  MAX_RETIRED_FLIGHT_IDS,
  WING_SIZE,
  applyPlan,
  audit,
  boundRetiredFlightIDs,
  clearHolds,
  buildMerge,
  buildSplit,
  direction,
  flightIDFor,
  isEmpty,
  mergeFloorPercent,
  mergeGroupKey,
  mergeSets,
  rowBlockers,
  splitRank,
  targetSolos,
  trailingNumber,
  wingShape,
};
