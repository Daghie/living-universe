"use strict";

// The corp's own "[Auto Corp]" saved fittings, read from raw eve.js's saved
// fitting store (_secondary/fitting/fittingStore.js getOwnerFittings, which
// needs no session). The CEO saves them in the normal Fitting window; the mod
// never writes one.
//
// A ladder step's fit is the fitting named "[Auto Corp] <Occupation> <N>"
// (lib/careers/occupations); the ladder builder picks among them.

const { AUTO_CORP_PREFIX, isAutoCorpName, parseStepName } = require("./occupations");

// Inventory flags (raw ITEM_FLAGS): slots, cargo, drone bay.
const FLAG_CARGO = 5;
const FLAG_DRONE_BAY = 87;
const FLAG_FIGHTER_BAY = 158;
const SLOT_FLAG_RANGES = Object.freeze([
  [11, 18], // low
  [19, 26], // medium
  [27, 34], // high
  [92, 99], // rigs
  [125, 132], // subsystems
]);
const CATEGORY_CHARGE = 8;
const CATEGORY_DRONE = 18;
const CATEGORY_FIGHTER = 87;
// Dogma chargeGroup1..5: the charge groups a module loads.
const CHARGE_GROUP_ATTRIBUTE_IDS = Object.freeze([604, 605, 606, 609, 610]);
// How long a corp's fittings are reused before they are read again.
const DEFAULT_REFRESH_MS = 5_000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isSlotFlag(flagID) {
  return SLOT_FLAG_RANGES.some(([low, high]) => flagID >= low && flagID <= high);
}

// deps: { getOwnerFittings(ownerID) -> { [fittingID]: { fittingID, name,
//         shipTypeID, fitData: [[typeID, flagID, quantity]] } },
//         resolveItem(typeID) -> { name, categoryID, groupID } | null,
//         typeAttributes(typeID) -> { [attributeID]: value },
//         now?, refreshMs?, log? }
function createAutoCorpFits(deps = {}) {
  const { getOwnerFittings, resolveItem } = deps;
  if (typeof getOwnerFittings !== "function") throw new TypeError("createAutoCorpFits requires getOwnerFittings");
  if (typeof resolveItem !== "function") throw new TypeError("createAutoCorpFits requires resolveItem");
  const typeAttributes = typeof deps.typeAttributes === "function" ? deps.typeAttributes : () => ({});
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const refreshMs = Math.max(0, Number(deps.refreshMs ?? DEFAULT_REFRESH_MS));
  const log = deps.log || null;
  // corporationID -> { readAtMs, fingerprint, byHull: Map<shipTypeID, fit> }
  const cache = new Map();

  function readFittings(corporationID) {
    try {
      const fittings = getOwnerFittings(corporationID) || {};
      return Object.values(fittings).filter((entry) => entry && isAutoCorpName(entry.name));
    } catch (error) {
      if (log) log.warn(`[careers] corp ${corporationID} saved fittings unreadable: ${error.message}`);
      return [];
    }
  }

  function chargeGroupsOf(moduleTypeID) {
    const attributes = typeAttributes(moduleTypeID) || {};
    return CHARGE_GROUP_ATTRIBUTE_IDS
      .map((attributeID) => toPositiveInt(attributes[attributeID], 0))
      .filter(Boolean);
  }

  // A saved fitting as names and counts, the shape doctrine authoring reads.
  function describeFit(fitting) {
    const moduleCounts = new Map();
    const cargo = new Map();
    const drones = new Map();
    const fighters = new Map();
    // [[typeID, flagID]] per fitted module, for the CPU/power grid check
    // (lib/careers/fitOnline).
    const slots = [];
    for (const tuple of Array.isArray(fitting.fitData) ? fitting.fitData : []) {
      const [typeID, flagID, quantity] = (Array.isArray(tuple) ? tuple : []).map((value) => Math.trunc(Number(value) || 0));
      if (!(typeID > 0) || !(quantity > 0)) continue;
      if (isSlotFlag(flagID)) {
        moduleCounts.set(typeID, (moduleCounts.get(typeID) || 0) + quantity);
        for (let index = 0; index < quantity; index += 1) slots.push([typeID, flagID]);
      }
      else if (flagID === FLAG_DRONE_BAY) drones.set(typeID, (drones.get(typeID) || 0) + quantity);
      else if (flagID === FLAG_FIGHTER_BAY) fighters.set(typeID, (fighters.get(typeID) || 0) + quantity);
      else if (flagID === FLAG_CARGO) cargo.set(typeID, (cargo.get(typeID) || 0) + quantity);
    }
    const problems = [];
    const nameOf = (typeID) => {
      const record = resolveItem(typeID);
      if (!record || !record.name) problems.push(`unknown item ${typeID}`);
      return record && record.name ? String(record.name) : null;
    };
    const modules = [];
    const moduleTypeIDs = [];
    for (const [typeID, count] of moduleCounts) {
      const name = nameOf(typeID);
      if (!name) continue;
      modules.push(`${name} x${count}`);
      moduleTypeIDs.push({ typeID, name, count });
    }
    // A charge in cargo goes to every fitted module type that loads its group
    // and has no charge yet (two gun types firing one ammo both get it); the
    // doctrine keeps one charge per module type, split evenly over them.
    const charges = {};
    const chargeTypeIDs = [];
    for (const [typeID, quantity] of cargo) {
      const record = resolveItem(typeID);
      if (!record || toPositiveInt(record.categoryID, 0) !== CATEGORY_CHARGE) continue;
      const groupID = toPositiveInt(record.groupID, 0);
      const loaders = moduleTypeIDs.filter((entry) => !charges[entry.name] && chargeGroupsOf(entry.typeID).includes(groupID));
      chargeTypeIDs.push(typeID);
      if (!loaders.length) continue;
      const perModule = Math.max(1, Math.floor(quantity / loaders.reduce((sum, entry) => sum + entry.count, 0)));
      for (const loader of loaders) charges[loader.name] = `${record.name} x${perModule}`;
    }
    const droneNames = [];
    const droneTypeIDs = [];
    const droneLines = [];
    for (const [typeID, count] of drones) {
      const record = resolveItem(typeID);
      if (!record || toPositiveInt(record.categoryID, 0) !== CATEGORY_DRONE) continue;
      droneNames.push(`${record.name} x${count}`);
      droneTypeIDs.push(typeID);
      droneLines.push({ typeID, name: record.name, count });
    }
    const fighterTypeIDs = [];
    const fighterLines = [];
    for (const [typeID, count] of fighters) {
      const record = resolveItem(typeID);
      if (!record || toPositiveInt(record.categoryID, 0) !== CATEGORY_FIGHTER) continue;
      fighterTypeIDs.push(typeID);
      fighterLines.push({ typeID, name: record.name, count });
    }
    // Everything the fit carries in cargo, whatever it is (decided
    // 2026-11-09: the corp supplies all of it). The client saves a loaded
    // charge into this count too (fittingSvc.CreateFittingData), so a charge
    // line is the module loads and the reloads together.
    const cargoLines = [];
    for (const [typeID, count] of cargo) {
      const record = resolveItem(typeID);
      // eve.js refuses an unknown type when the fit is saved.
      if (!record || !record.name) continue;
      cargoLines.push({ typeID, name: String(record.name), count });
    }
    return {
      fittingID: toPositiveInt(fitting.fittingID, 0),
      name: String(fitting.name || ""),
      shipTypeID: toPositiveInt(fitting.shipTypeID, 0),
      modules,
      // The fitted modules (rigs too) by type: [{ typeID, name, count }].
      moduleLines: moduleTypeIDs.map((entry) => ({ ...entry })),
      charges,
      drones: droneNames,
      // The drone bay by type: [{ typeID, name, count }].
      droneLines,
      // The fighter bay and the cargo by type: [{ typeID, name, count }].
      fighterLines,
      cargoLines,
      // What the fit uses, for the skills it needs (cargo that only rides
      // along, such as a spare module, needs none).
      itemTypeIDs: [...moduleCounts.keys(), ...chargeTypeIDs, ...droneTypeIDs, ...fighterTypeIDs],
      slots,
      problems,
    };
  }

  function load(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return { fingerprint: "", fittings: [], described: new Map() };
    const cached = cache.get(corpID);
    const nowMs = now();
    if (cached && nowMs - cached.readAtMs < refreshMs) return cached;
    const fittings = readFittings(corpID).sort((left, right) => toPositiveInt(left.fittingID, 0) - toPositiveInt(right.fittingID, 0));
    const fingerprint = JSON.stringify(fittings.map((entry) => [entry.fittingID, entry.name, entry.shipTypeID, entry.fitData]));
    if (cached && cached.fingerprint === fingerprint) {
      cached.readAtMs = nowMs;
      return cached;
    }
    const next = { readAtMs: nowMs, fingerprint, fittings, described: new Map() };
    cache.set(corpID, next);
    return next;
  }

  // The corp's fits named as ladder steps ("[Auto Corp] Miner 2"), oldest
  // first: [{ fittingID, name, shipTypeID, parsed }] where parsed is
  // parseStepName's reading (an unknown occupation word included, so the CEO
  // can be warned about it).
  function stepFits(corporationID) {
    const state = load(corporationID);
    if (!state.steps) {
      state.steps = Object.freeze((state.fittings || [])
        .map((fitting) => ({
          fittingID: toPositiveInt(fitting.fittingID, 0),
          name: String(fitting.name || ""),
          shipTypeID: toPositiveInt(fitting.shipTypeID, 0),
          parsed: parseStepName(fitting.name),
        }))
        .filter((entry) => entry.parsed && entry.fittingID > 0)
        .map((entry) => Object.freeze(entry)));
    }
    return state.steps;
  }

  // One of the corp's [Auto Corp] fittings as names and counts, or null:
  // { fittingID, name, shipTypeID, modules, moduleLines, charges, drones,
  //   droneLines, fighterLines, cargoLines, itemTypeIDs, problems }.
  function describe(corporationID, fittingID) {
    const state = load(corporationID);
    const key = toPositiveInt(fittingID, 0);
    const found = (state.fittings || []).find((fitting) => toPositiveInt(fitting.fittingID, 0) === key);
    if (!found) return null;
    if (!state.described.has(key)) state.described.set(key, Object.freeze(describeFit(found)));
    return state.described.get(key);
  }

  // Changes whenever the corp's [Auto Corp] fittings change.
  function fingerprint(corporationID) {
    return load(corporationID).fingerprint;
  }

  function forget(corporationID) {
    cache.delete(toPositiveInt(corporationID, 0));
  }

  return Object.freeze({ describe, fingerprint, forget, stepFits });
}

module.exports = { AUTO_CORP_PREFIX, createAutoCorpFits, isAutoCorpName };
