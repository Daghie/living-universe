"use strict";

// LU: writes go through the strict repository for the table's declared owner,
// so LU's raw-store mutation guard admits them (as homefrontStore does).
const database = require("../../gameStore/tableRepository").createTableRepository("service:faction", { strict: true });
const catalog = require("./fwTerritoryCatalog");
const hubPolicy = require("./fwHubPolicy");
const TABLE = "fwOpenReplay";
const MAX_EMPIRE_VP_BUFFER = 500;
const TERRAIN_POINTS_PER_NEIGHBOR = 10_000;
const MAX_ADVANTAGE_POINTS = 100_000;
const WARZONES = Object.freeze({
  1: Object.freeze([500003, 500002]),
  2: Object.freeze([500001, 500004]),
});
const MILITIAS = Object.freeze({ 500001: 1000180, 500002: 1000182, 500003: 1000179, 500004: 1000181 });
// 3698585 factions.militiaCorporationID also names the two pirate militias.
const ENLISTMENT_MILITIAS = Object.freeze({ ...MILITIAS, 500010: 1000437, 500011: 1000436 });
const COMBAT_ENEMIES = Object.freeze({
  500001: Object.freeze([500004, 500010]), 500004: Object.freeze([500001, 500010]),
  500003: Object.freeze([500002, 500011]), 500002: Object.freeze([500003, 500011]),
  500010: Object.freeze([500001, 500004]), 500011: Object.freeze([500003, 500002]),
});
const EMPIRE_COMBAT_SIDES = Object.freeze({
  500001: 500001, 500003: 500001,
  500002: 500002, 500004: 500002,
});
const HEADQUARTERS = Object.freeze({ 500001: 30045324, 500002: 30002055, 500003: 30002974, 500004: 30003788 });
const FILETIME_TICKS_PER_DAY = 864000000000n;

function positiveID(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function getWarzoneID(factionID) {
  return Number(Object.keys(WARZONES).find(id => WARZONES[id].includes(factionID))) || null;
}

function dateTaken(value) {
  const text = typeof value === "string" ? value : Number.isSafeInteger(value) ? String(value) : "";
  return /^\d{1,19}$/.test(text) && BigInt(text) > 0n && BigInt(text) <= 9223372036854775807n ? text : null;
}

function readState() {
  const state = structuredClone(database.read(TABLE, "/state").data) || {};
  state.systems ??= {};
  state.receipts ??= {};
  state.pending ??= {};
  return state;
}

function readOccupation() {
  return { systems: database.read(TABLE, "/state/systems").data || {} };
}

function writeState(value) {
  const previous = database.read(TABLE, "/state").data;
  const before = previous ? structuredClone(previous) : null;
  const result = database.write(TABLE, "/state", structuredClone(value));
  if (!result.success) throw new Error(`FW state write failed: ${result.errorMsg}`);
  try {
    const flushed = database.flushTableSync(TABLE);
    if (!flushed?.success) throw new Error(flushed?.errorMsg || "WRITE_ERROR");
  } catch (error) {
    if (before) database.write(TABLE, "/state", before);
    else database.remove(TABLE, "/state");
    throw new Error(`FW state flush failed: ${error.message}`);
  }
}

function baseSystem(solarSystemID, state) {
  const nativeFactionID = catalog.getNativeFactionID(solarSystemID);
  if (!nativeFactionID) return null;
  const warzoneID = getWarzoneID(nativeFactionID);
  const stored = state.systems?.[solarSystemID];
  const local = stored || { occupier: nativeFactionID, score: 0, threshold: catalog.VICTORY_POINT_THRESHOLD };
  if (!WARZONES[warzoneID]?.includes(local.occupier) ||
      !Number.isFinite(local.score) || local.score < 0 ||
      !Number.isFinite(local.threshold) || local.threshold <= 0 || local.score > local.threshold + MAX_EMPIRE_VP_BUFFER) return null;
  // There is no installed system-LP donation/upgrade owner. Personal militia
  // LP is never a system pool and must not be exposed as one.
  const transferAtMs = positiveID(local.transferAtMs);
  const status = transferAtMs ? "lost" : local.score >= local.threshold ? "vulnerable" : local.score > 0 ? "contested" : "stable";
  return { solarSystemID, warzoneID, nativeFactionID, occupierID: local.occupier,
    attackerID: WARZONES[warzoneID].find(id => id !== local.occupier),
    potentialOccupierIDs: [...WARZONES[warzoneID]], pirateFactionID: warzoneID === 1 ? 500011 : 500010,
    dateTaken: dateTaken(local.dateTaken),
    score: local.score, threshold: local.threshold,
    status, isVulnerable: status === "vulnerable", isContested: local.score > 0,
    transferAtMs,
    systemLP: 0, upgradeLevel: 0,
    source: "fw-territory-catalog" };
}

function getAdjacentSystemIDs(systemID) {
  return require("../../space/worldData").getStargatesForSystem(systemID)
    .map(gate => gate.destinationSolarSystemID);
}

function getSystem(solarSystemID, state = readOccupation()) {
  const system = baseSystem(solarSystemID, state);
  if (!system) return null;
  return createTerritoryProjection(id => baseSystem(id, state), getAdjacentSystemIDs).project(system);
}

function listSystems(state = readOccupation()) {
  const systems = catalog.SYSTEM_IDS.map(id => baseSystem(id, state)).filter(Boolean);
  const rows = new Map(systems.map(system => [system.solarSystemID, system]));
  const { project } = createTerritoryProjection(id => rows.get(id), getAdjacentSystemIDs);
  return systems.map(project);
}

function systemState(solarSystemID, state = readOccupation()) {
  const system = baseSystem(solarSystemID, state);
  return system ? { ...(state.systems[solarSystemID] || {}),
    occupier: system.occupierID, score: system.score, threshold: system.threshold } : null;
}

function captureVictoryPoints(system, factionID, basePoints) {
  const terrain = system.terrainFloorByFaction || {};
  const opponentID = system.potentialOccupierIDs.find(id => id !== factionID);
  const net = (terrain[factionID] || 0) - (terrain[opponentID] || 0);
  return net > 0 ? basePoints + Math.max(1, Math.floor(basePoints * net / MAX_ADVANTAGE_POINTS)) : basePoints;
}

function applyEmpireVictoryPoints(state, solarSystemID, factionID, points) {
  const system = systemState(solarSystemID, state);
  if (!system || getWarzoneID(factionID) !== getWarzoneID(system.occupier) ||
      !Number.isSafeInteger(points) || points <= 0) throw new Error("Invalid FW victory point change");
  if (positiveID(system.transferAtMs)) return;
  const delta = factionID === system.occupier ? -points : points;
  setEmpireScore(state, solarSystemID, system, Math.max(0, Math.min(system.threshold + MAX_EMPIRE_VP_BUFFER, system.score + delta)));
}

function setEmpireScore(state, solarSystemID, system, score) {
  const next = { ...system, score };
  if (next.score < next.threshold) {
    delete next.hubShield;
    delete next.hubArmorDamage;
    delete next.hubHullDamage;
    delete next.hubDamagedAtMs;
  }
  state.systems[solarSystemID] = next;
}

function checkpointHubDamage(state, solarSystemID, factionID, condition, nowMs) {
  const system = baseSystem(solarSystemID, state);
  if (!hubPolicy.canDamageHub(system, factionID) || !positiveID(nowMs)) return null;
  const { shieldCharge, armorDamage, damage } = condition;
  if (![shieldCharge, armorDamage, damage].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return null;
  const transferAtMs = hubPolicy.captureDeadline(system, factionID, 1 - damage, nowMs);
  const next = { ...systemState(solarSystemID, state), hubShield: shieldCharge,
    hubArmorDamage: armorDamage, hubHullDamage: Math.min(damage, 1 - hubPolicy.TAKEN_HULL_FRACTION),
    hubDamagedAtMs: nowMs, ...(transferAtMs ? { transferAtMs } : {}) };
  state.systems[solarSystemID] = next;
  writeState(state);
  return next;
}

function setTestVictoryPoints(systemID, score) {
  const state = readState();
  const before = getSystem(systemID, state);
  if (!before) throw new Error("You must be in a faction warfare system.");
  if (before.transferAtMs) throw new Error("A hub takeover is already pending.");
  if (!Number.isSafeInteger(score) || score < 0 || score > before.threshold + MAX_EMPIRE_VP_BUFFER) {
    throw new Error(`Victory points must be an integer from 0 to ${before.threshold + MAX_EMPIRE_VP_BUFFER}.`);
  }
  if (score !== before.score) {
    setEmpireScore(state, systemID, systemState(systemID, state), score);
    writeState(state);
  }
  return { before, after: getSystem(systemID, state) };
}

function settleHubTransfers(nowMs) {
  const occupation = readOccupation();
  const due = Object.entries(occupation.systems)
    .filter(([, system]) => positiveID(system?.transferAtMs) && system.transferAtMs <= nowMs)
    .map(([id]) => baseSystem(Number(id), occupation))
    .filter(system => system?.transferAtMs && system.transferAtMs <= nowMs && system.score >= system.threshold);
  if (!due.length) return [];
  const state = readState();
  const before = listSystems(state);
  for (const system of due) {
    state.systems[system.solarSystemID] = { occupier: system.attackerID, score: 0, threshold: system.threshold,
      dateTaken: (BigInt(system.transferAtMs) * 10000n + 116444736000000000n).toString() };
  }
  writeState(state);
  return { before, after: listSystems(state), systemIDs: due.map(system => system.solarSystemID) };
}

function createTerritoryProjection(getRow, getNeighbors) {
  const neighborCache = new Map();
  const frontlineCache = new Map();
  function neighbors(system) {
    if (!neighborCache.has(system.solarSystemID)) {
      neighborCache.set(system.solarSystemID, [...new Set(getNeighbors(system.solarSystemID))].map(getRow)
        .filter(neighbor => neighbor?.warzoneID === system.warzoneID));
    }
    return neighborCache.get(system.solarSystemID);
  }
  function isFrontline(system) {
    if (!frontlineCache.has(system.solarSystemID)) {
      frontlineCache.set(system.solarSystemID,
        neighbors(system).some(neighbor => neighbor.occupierID !== system.occupierID));
    }
    return frontlineCache.get(system.solarSystemID);
  }
  function classify(system) {
    return isFrontline(system) ? "FL" : neighbors(system).some(isFrontline) ? "SL" : "BL";
  }
  function project(system) {
    const terrainFloorByFaction = Object.fromEntries(system.potentialOccupierIDs.map(id => [id, 0]));
    for (const neighbor of neighbors(system)) {
      const requiredState = neighbor.occupierID === system.occupierID ? "SL" : "FL";
      if (classify(neighbor) !== requiredState) continue;
      terrainFloorByFaction[neighbor.occupierID] = Math.min(MAX_ADVANTAGE_POINTS,
        terrainFloorByFaction[neighbor.occupierID] + TERRAIN_POINTS_PER_NEIGHBOR);
    }
    return { ...system, adjacencyState: classify(system), terrainFloorByFaction };
  }
  return { classify, project };
}

function deriveOperationalStates(systems, getAdjacentSystemIDs) {
  const rows = new Map(systems.map(system => [system.solarSystemID, system]));
  const { classify } = createTerritoryProjection(id => rows.get(id), getAdjacentSystemIDs);
  return new Map(systems.map(system => [system.solarSystemID, classify(system)]));
}

function getMilitiaCorporationID(factionID) { return positiveID(factionID) ? ENLISTMENT_MILITIAS[factionID] || null : null; }
function getFactionIDForMilitiaCorporationID(corporationID) {
  return Number(Object.keys(ENLISTMENT_MILITIAS).find(id => ENLISTMENT_MILITIAS[id] === corporationID)) || null;
}

function isCombatEnemyFaction(factionID, otherFactionID) {
  return Boolean(positiveID(factionID) && positiveID(otherFactionID) && COMBAT_ENEMIES[factionID]?.includes(otherFactionID));
}

function getCombatSide(factionID) {
  return EMPIRE_COMBAT_SIDES[factionID] || positiveID(factionID);
}

function isOccupationAccessRestricted(system, factionID, shipGroupID) {
  if (!system || system.adjacencyState === "FL" || shipGroupID === 29) return false;
  const warzoneID = getWarzoneID(factionID);
  return Boolean(warzoneID && WARZONES[warzoneID].includes(system.occupierID) && system.occupierID !== factionID);
}

function isDockableAccessRestricted(characterID, ship, solarSystemID) {
  const factionID = require("../corporation/fwCharacterEnlistmentMgrService").getPersistedEnlistmentFactionID(characterID);
  if (!factionID) return false;
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(ship?.typeID);
  return isOccupationAccessRestricted(getSystem(Number(solarSystemID)), factionID, Number(type?.groupID || ship?.groupID));
}

function canEnlistAtStation(session, factionID) {
  const stationID = require("../structure/structureLocation").getSessionStationID(session);
  const station = require("../../space/worldData").getStationByID(stationID);
  if (!station) return false;
  if (station.solarSystemID === 30100000 && station.stationID === 60015187 &&
      [500010, 500011].includes(factionID)) return true;
  return Number(require("../corporation/corporationState").getCorporationRecord(station.corporationID)?.factionID) === factionID;
}

// facWarSvc.IsCharacterInFwCooldown checks the direct retirement timer first,
// then the start of any NPC militia employment within the past day.
function isEnlistmentOnCooldown(character, now) {
  const directCooldown = dateTaken(character.directEnlistmentCooldownTimestamp);
  if (directCooldown && BigInt(directCooldown) > now) return true;
  const history = Array.isArray(character.employmentHistory) ? character.employmentHistory : [];
  return history.some((employment) => {
    if (!getFactionIDForMilitiaCorporationID(Number(employment?.corporationID))) return false;
    const startDate = dateTaken(employment.startDate || character.startDateTime || character.createDateTime);
    return startDate !== null && BigInt(startDate) > now - FILETIME_TICKS_PER_DAY;
  });
}

module.exports = { TABLE, WARZONES, MILITIAS, HEADQUARTERS, positiveID, getWarzoneID, applyEmpireVictoryPoints, captureVictoryPoints,
  checkpointHubDamage, settleHubTransfers, setTestVictoryPoints,
  readState, writeState, getSystem, listSystems, systemState, deriveOperationalStates,
  getMilitiaCorporationID, getFactionIDForMilitiaCorporationID, normalizeDateTaken: dateTaken,
  FILETIME_TICKS_PER_DAY, isEnlistmentOnCooldown, isCombatEnemyFaction, getCombatSide,
  isOccupationAccessRestricted, isDockableAccessRestricted, canEnlistAtStation };
