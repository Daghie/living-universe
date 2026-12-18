"use strict";

// What a member pays its corp for an item it takes in a ship kit: the item at
// cost (corp economy step 3a, 2026-11-21; docs/plans/corp-economy.md E7).
//
//   v(t)       the market's 30-day average seen (market/realMarket
//              averageSeen), else its estimate (the last bid, else the
//              catalog's priceAnchor), else 0
//   unit cost  with a manufacturing blueprint whose every material has a value:
//              sum(quantity x v(material)) / units per run + the wage paid per
//              unit built; else v(t); else 0, counted as unpriced (the kit is
//              still issued)
//
// The blueprint's base materials ignore its ME, so a built item's price is an
// upper bound by up to about 10% (accepted).
//
// The wage per unit is the corp's own: each manufacturing job's wage (what the
// member was paid) over the units it built, recorded at the job's wage
// (jobs/industryWorker payWage), averaged over the last 7 days, weighted by
// units, at /buildWages/<corpID> { [typeID]: { perUnit, units, atMs, samples:
// [{ atMs, units, isk, key }] } }. None recorded: 0.
//
// Bounded (review, N9): each sample carries its job key, so a job is recorded
// once while its sample is kept, and every write drops the samples older than
// 7 days and the types left with none. The row holds only the types built in
// the last 7 days, at most SAMPLES_KEPT samples each. A type saved before
// with a separate keys list keeps as many of its keys as it has samples
// without one, until they age out.
//
// createMemberPrices({ realMarket?, staticData?, repo?, table?, now?, log? }) -> {
//   valueOf(typeID), unitCost(corpID, typeID) -> { isk, priced },
//   priceLines(corpID, lines: [[typeID, quantity]] | Map) -> { isk, unpriced },
//   linesRead(lines) -> false while the market has not yet answered for a type
//     those lines are priced from (the item or a material of it): priceLines
//     then stands on catalog figures. Asks for the missing ones (the member
//     wallet cap waits for them, playerCorpWalletCap),
//   recordBuildWage(corpID, { key, typeID, units, isk }) -> true when recorded,
//   wagePerUnit(corpID, typeID)
// }

const { recipeOf } = require("../jobs/jobBoard");

const WAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SAMPLES_KEPT = 50;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const roundIsk = (value) => Math.round((Number(value) || 0) * 100) / 100;

function createMemberPrices(deps = {}) {
  const realMarket = deps.realMarket || null;
  const staticData = deps.staticData || null;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const memory = new Map();

  function warn(message) {
    if (log) log.warn(`[prices] ${message}`);
  }

  const path = (corpID) => `/buildWages/${corpID}`;

  function readRow(corpID) {
    if (!repo) return memory.get(path(corpID)) || {};
    try {
      const result = repo.read(table, path(corpID));
      return result && result.success && result.data && typeof result.data === "object" ? result.data : {};
    } catch (error) {
      warn(`${path(corpID)} unreadable: ${error.message}`);
      return {};
    }
  }

  function writeRow(corpID, row) {
    if (!repo) {
      memory.set(path(corpID), row);
      return true;
    }
    try {
      const result = repo.write(table, path(corpID), row);
      return !(result && result.success === false);
    } catch (error) {
      warn(`${path(corpID)} not saved: ${error.message}`);
      return false;
    }
  }

  function safe(fn, fallback) {
    try {
      return fn();
    } catch (_) {
      return fallback;
    }
  }

  function valueOf(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id || !realMarket) return 0;
    const average = Number(safe(() => (typeof realMarket.averageSeen === "function" ? realMarket.averageSeen(id) : null), null));
    if (average > 0) return average;
    const estimate = Number(safe(() => (typeof realMarket.estimate === "function" ? realMarket.estimate(id) : 0), 0));
    return estimate > 0 ? estimate : 0;
  }

  // The samples of the last 7 days, and their weighted per-unit wage.
  function averageOf(entry, nowMs) {
    const samples = (Array.isArray(entry && entry.samples) ? entry.samples : [])
      .filter((sample) => sample && nowMs - Number(sample.atMs) < WAGE_WINDOW_MS);
    const units = samples.reduce((sum, sample) => sum + (Number(sample.units) || 0), 0);
    const isk = samples.reduce((sum, sample) => sum + (Number(sample.isk) || 0), 0);
    return { samples, units, perUnit: units > 0 ? roundIsk(isk / units) : 0 };
  }

  function wagePerUnit(corporationID, typeID) {
    const corpID = toPositiveInt(corporationID, 0);
    const id = toPositiveInt(typeID, 0);
    if (!corpID || !id) return 0;
    return averageOf(readRow(corpID)[id], now()).perUnit;
  }

  // An entry as kept at nowMs: its samples of the last 7 days, and the keys
  // of an entry saved before samples carried them (as many as its keyless
  // samples). null when no sample is left.
  function liveEntry(entry, nowMs) {
    const kept = averageOf(entry, nowMs);
    if (kept.samples.length === 0) return null;
    const keyless = kept.samples.filter((sample) => !sample.key).length;
    const legacy = keyless > 0 && Array.isArray(entry.keys) ? entry.keys.slice(-keyless) : [];
    return {
      perUnit: kept.perUnit, units: kept.units, atMs: Number(entry.atMs) || 0, samples: kept.samples,
      ...(legacy.length ? { keys: legacy } : {}),
    };
  }

  function recordBuildWage(corporationID, { key, typeID, units, isk } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const id = toPositiveInt(typeID, 0);
    const count = toPositiveInt(units, 0);
    const paid = Number(isk);
    if (!corpID || !id || !count || !(paid >= 0) || !key) return false;
    const row = readRow(corpID);
    const nowMs = now();
    const entry = liveEntry(row[id] || {}, nowMs) || { samples: [] };
    const seen = [...entry.samples.map((sample) => sample.key), ...(entry.keys || [])];
    if (seen.includes(String(key))) return false;
    const samples = [...entry.samples, { atMs: nowMs, units: count, isk: roundIsk(paid), key: String(key) }].slice(-SAMPLES_KEPT);
    const next = { ...(liveEntry({ ...entry, samples }, nowMs) || {}), atMs: nowMs };
    // Every other type is pruned on the same write: a type with no sample left leaves the row.
    const pruned = {};
    for (const [typeKey, other] of Object.entries(row)) {
      if (typeKey === String(id)) continue;
      const live = liveEntry(other || {}, nowMs);
      if (live) pruned[typeKey] = live;
    }
    return writeRow(corpID, { ...pruned, [id]: next });
  }

  // Whether the market has answered for a type (a type with no history has been
  // answered). averageSeen first: it starts the read of one that has not.
  function typeRead(typeID) {
    if (!realMarket || typeof realMarket.averageRead !== "function") return true;
    safe(() => realMarket.averageSeen(typeID), null);
    return safe(() => realMarket.averageRead(typeID), true) !== false;
  }

  function linesRead(lines) {
    let read = true;
    for (const [typeID, quantity] of lines || []) {
      const id = toPositiveInt(typeID, 0);
      if (!id || !(Number(quantity) > 0)) continue;
      const recipe = staticData ? safe(() => recipeOf(staticData, id), null) : null;
      // Every one is looked at, so that all the missing reads start now.
      for (const type of [id, ...(recipe ? recipe.materials.map((line) => line.typeID) : [])]) {
        if (!typeRead(type)) read = false;
      }
    }
    return read;
  }

  // One unit at cost: { isk, priced }.
  function unitCost(corporationID, typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id) return { isk: 0, priced: false };
    const recipe = staticData ? safe(() => recipeOf(staticData, id), null) : null;
    if (recipe && recipe.materials.length > 0) {
      const values = recipe.materials.map((line) => line.quantity * valueOf(line.typeID));
      if (values.every((value) => value > 0)) {
        const perRun = Math.max(1, toPositiveInt(safe(() => staticData.manufacturingOutputPerRun(0, id), 1), 1));
        return { isk: roundIsk(values.reduce((sum, value) => sum + value, 0) / perRun + wagePerUnit(corporationID, id)), priced: true };
      }
    }
    const own = valueOf(id);
    return own > 0 ? { isk: roundIsk(own), priced: true } : { isk: 0, priced: false };
  }

  // Lines [[typeID, quantity]] (or a Map) at cost: { isk, unpriced: types with no price }.
  function priceLines(corporationID, lines) {
    let isk = 0;
    let unpriced = 0;
    for (const [typeID, quantity] of lines || []) {
      const count = Math.max(0, Number(quantity) || 0);
      if (!count || !toPositiveInt(typeID, 0)) continue;
      const cost = unitCost(corporationID, typeID);
      if (!cost.priced) unpriced += 1;
      isk += cost.isk * count;
    }
    return { isk: roundIsk(isk), unpriced };
  }

  return Object.freeze({ linesRead, priceLines, recordBuildWage, unitCost, valueOf, wagePerUnit });
}

module.exports = { WAGE_WINDOW_MS, createMemberPrices };
