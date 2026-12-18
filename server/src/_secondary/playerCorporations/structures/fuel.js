"use strict";

// Player structures S3: fuel. A structure burns fuel blocks from its fuel bay
// (flag 172) for every online service module; out of fuel its modules go
// offline and it is abandoned a week later. The mod never deploys or
// unanchors a structure, but it keeps the corp's structure centers stocked
// the way it keeps ammo at a base: the planner builds the blocks, a Hauler
// brings them, and the planner loads the bay from the office's Industry
// division. eve.js is reached through one wiring dep `fuel` (lib/wiring.js
// buildFuel; absent in an older eve.js, then all of this stays off):
//   fuel.status(structureID) -> { expiresAtMs, perHour: { [fuelTypeID]: qty },
//                                 bay: { [typeID]: qty } } | null
//   fuel.load(structureID, itemID, quantity) -> { success }
//
// Targets (per structure center with an office): seven days of use in the
// office's Industry division as the buffer, plus what the bay lacks of
// thirty days of use. daysLeft = bay blocks / use per hour / 24, or from
// eve.js's own expiry time when no use is known.

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BAY_DAYS = 30;
const BUFFER_DAYS = 7;
const WARN_DAYS = 7;
// An open fuel delivery older than this has stalled.
const STALE_MS = 48 * HOUR_MS;
const CACHE_MS = 5000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function quantityMap(source) {
  const out = new Map();
  for (const [typeID, quantity] of Object.entries(source && typeof source === "object" ? source : {})) {
    const type = toPositiveInt(typeID, 0);
    const qty = Number(quantity);
    if (type && Number.isFinite(qty) && qty > 0) out.set(type, qty);
  }
  return out;
}

// One structure's fuel numbers from eve.js's status: { perHour: Map, bay: Map,
// perHourTotal, bayBlocks, daysLeft (null when unknown), bayShort, targets:
// [{ typeID, quantity }], fuelTypes: Set }.
function summarize(status, nowMs) {
  const perHour = quantityMap(status && status.perHour);
  const bay = quantityMap(status && status.bay);
  const perHourTotal = [...perHour.values()].reduce((sum, value) => sum + value, 0);
  const bayBlocks = [...bay.values()].reduce((sum, value) => sum + value, 0);
  const expiresAtMs = Number(status && status.expiresAtMs) || 0;
  let daysLeft = null;
  if (perHourTotal > 0) daysLeft = bayBlocks / perHourTotal / 24;
  else if (expiresAtMs > 0) daysLeft = Math.max(0, (expiresAtMs - nowMs) / DAY_MS);
  const bayShort = perHourTotal > 0 ? Math.max(0, Math.ceil(BAY_DAYS * 24 * perHourTotal) - Math.floor(bayBlocks)) : 0;
  const targets = [];
  for (const [typeID, rate] of [...perHour].sort((a, b) => a[0] - b[0])) {
    const quantity = Math.ceil(BUFFER_DAYS * 24 * rate + bayShort * (rate / perHourTotal));
    if (quantity > 0) targets.push({ typeID, quantity });
  }
  return {
    perHour, bay, perHourTotal, bayBlocks, expiresAtMs, daysLeft, bayShort, targets,
    fuelTypes: new Set([...perHour.keys(), ...bay.keys()]),
  };
}

function createStructureFuel(deps = {}) {
  const fuel = deps.fuel && typeof deps.fuel.status === "function" ? deps.fuel : null;
  const { centers } = deps;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map(); // corpID -> { atMs, list }

  function warn(message) {
    if (log) log.warn(`[structureFuel] ${message}`);
  }

  function available() {
    return Boolean(fuel && centers && typeof centers.of === "function");
  }

  // The corp's structure centers that have an office and are standing, each
  // with its fuel numbers; one that eve.js gives no status for is left out.
  // Kept for a few seconds so one refresh reads each structure once.
  function structures(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!available() || !corpID) return [];
    const nowMs = now();
    const cached = cache.get(corpID);
    if (cached && nowMs - cached.atMs < CACHE_MS) return cached.list;
    const list = [];
    let view = [];
    try {
      view = centers.of(corpID).centers;
    } catch (error) {
      warn(`centers unreadable corp=${corpID}: ${error.message}`);
    }
    for (const center of view) {
      if (!center.isStructure || center.lost || center.decommissioned) continue;
      let status = null;
      try {
        status = fuel.status(center.stationID);
      } catch (error) {
        warn(`fuel unreadable structure=${center.stationID}: ${error.message}`);
      }
      if (!status) continue;
      list.push({
        stationID: center.stationID,
        key: center.key,
        name: center.stationName,
        isHQ: Boolean(center.isHQ),
        reinforced: Boolean(center.reinforced),
        ...summarize(status, nowMs),
      });
    }
    cache.set(corpID, { atMs: nowMs, list });
    return list;
  }

  function invalidate(corporationID) {
    cache.delete(toPositiveInt(corporationID, 0));
  }

  // { [stationID]: [{ typeID, quantity }] }, the Industry division's fuel target.
  function targetsByStation(corporationID) {
    const out = {};
    for (const entry of structures(corporationID)) if (entry.targets.length) out[entry.stationID] = entry.targets;
    return out;
  }

  // { [stationID]: daysLeft } for the Centers page; structures with no known use are left out.
  function daysByStation(corporationID) {
    const out = {};
    for (const entry of structures(corporationID)) if (entry.daysLeft !== null) out[entry.stationID] = entry.daysLeft;
    return out;
  }

  // Moves quantity of a stack from the office's Industry division into the
  // structure's fuel bay. true when eve.js moved it.
  function load(structureID, itemID, quantity) {
    if (!fuel || typeof fuel.load !== "function") return false;
    let result = null;
    try {
      result = fuel.load(structureID, itemID, quantity);
    } catch (error) {
      warn(`bay not loaded structure=${structureID}: ${error.message}`);
      return false;
    }
    if (result && result.success === true) return true;
    warn(`bay not loaded structure=${structureID} item=${itemID}: ${(result && result.errorMsg) || "refused"}`);
    return false;
  }

  return Object.freeze({ available, structures, targetsByStation, daysByStation, load, invalidate });
}

module.exports = { BAY_DAYS, BUFFER_DAYS, WARN_DAYS, STALE_MS, createStructureFuel, summarize };
