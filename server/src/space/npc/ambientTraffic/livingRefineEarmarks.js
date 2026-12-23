"use strict";

// Minerals refined FOR a factory request.
//
// Demand-driven refining converts ore that sits on an ore dock, but the factory
// that asked for the minerals usually stands somewhere else. The minerals are
// credited at the dock (real stock, credited once by the refining run's own
// idempotent adjustment) and the run records an EARMARK: "this many units of this
// mineral were produced for that station's request". An earmark creates no stock
// and moves none. It does two things and nothing else:
//
//   - faction freight may lend the earmarked units from the dock to that station
//     even though the dock's own reserve would otherwise hold them back (the
//     reserve is the dock's, these units are the request's), and a real hauler
//     carries them;
//   - both input planners count the earmarked units as routable to that station,
//     so the request is "awaiting freight" and is not refined for twice.
//
// An earmark is consumed when the freight job for it is created, and expires if
// nobody ever asks (EARMARK_TTL_MS), so a vanished request cannot hold a dock's
// stock open forever. State is one small record per (dock, factory, mineral),
// persisted with the economy state, so a restart keeps it.

const { isHeld } = require("../../../_secondary/refineryIdentity");

const EARMARK_TTL_MS = 6 * 60 * 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const keyOf = (dockStationID, destStationID, typeID) =>
  `${Number(dockStationID)}:${Number(destStationID)}:${Number(typeID)}`;

function normalize(raw) {
  const result = {};
  if (!raw || typeof raw !== "object") return result;
  for (const entry of Object.values(raw)) {
    const dock = toPositiveInt(entry && entry.dockStationID, 0);
    const dest = toPositiveInt(entry && entry.destStationID, 0);
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (!dock || !dest || !typeID || !quantity || dock === dest) continue;
    result[keyOf(dock, dest, typeID)] = {
      dockStationID: dock, destStationID: dest, typeID, quantity, atMs: toPositiveInt(entry.atMs, 0),
    };
  }
  return result;
}

/** One credited output of a finished refining run becomes usable earmark. */
function activate(economyState, run, typeID, nowMs) {
  const records = economyState.refineEarmarks = economyState.refineEarmarks || {};
  for (const mark of Array.isArray(run && run.earmarks) ? run.earmarks : []) {
    if (Number(mark.typeID) !== Number(typeID)) continue;
    const dest = toPositiveInt(mark.stationID, 0);
    const quantity = toPositiveInt(mark.quantity, 0);
    if (!dest || !quantity || dest === Number(run.stationID)) continue;
    const key = keyOf(run.stationID, dest, typeID);
    const current = records[key] || { dockStationID: Number(run.stationID), destStationID: dest, typeID: Number(typeID), quantity: 0, atMs: nowMs };
    current.quantity += quantity;
    current.atMs = nowMs;
    records[key] = current;
  }
}

/** Active earmarks that aim at one station and mineral, for the planners. */
function forDestination(economyState, destStationID, typeID) {
  const found = [];
  for (const entry of Object.values(economyState && economyState.refineEarmarks || {})) {
    if (entry.destStationID === Number(destStationID) && entry.typeID === Number(typeID)) found.push(entry);
  }
  return found;
}

/** Units a pending (not yet credited) run has earmarked for a station and mineral. */
function pendingFor(economyState, destStationID, typeID) {
  let total = 0;
  for (const run of Object.values(economyState && economyState.reprocessingRuns || {})) {
    if (!run || run.status !== "pending") continue;
    const credited = new Set(Array.isArray(run.creditedTypeIDs) ? run.creditedTypeIDs : []);
    if (credited.has(Number(typeID)) || isHeld(run, typeID)) continue;
    for (const mark of Array.isArray(run.earmarks) ? run.earmarks : []) {
      if (Number(mark.stationID) === Number(destStationID) && Number(mark.typeID) === Number(typeID)) {
        total += toPositiveInt(mark.quantity, 0);
      }
    }
  }
  return total;
}

function list(economyState) {
  return Object.values(economyState && economyState.refineEarmarks || {});
}

/** A freight job took units from a dock for a factory: spend the earmark once. */
function consume(economyState, dockStationID, destStationID, typeID, quantity) {
  const records = economyState && economyState.refineEarmarks;
  const key = keyOf(dockStationID, destStationID, typeID);
  if (!records || !records[key]) return 0;
  const used = Math.min(records[key].quantity, toPositiveInt(quantity, 0));
  records[key].quantity -= used;
  if (records[key].quantity <= 0) delete records[key];
  return used;
}

function prune(economyState, nowMs) {
  const records = economyState && economyState.refineEarmarks;
  if (!records) return;
  for (const [key, entry] of Object.entries(records)) {
    if (nowMs - toPositiveInt(entry.atMs, 0) > EARMARK_TTL_MS) delete records[key];
  }
}

module.exports = { EARMARK_TTL_MS, activate, consume, forDestination, keyOf, list, normalize, pendingFor, prune };
