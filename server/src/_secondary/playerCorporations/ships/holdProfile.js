"use strict";

// Hold profile of a hull (specialized haulers, phase 1; plan "Specialized
// haulers: several fits per step", Design 2, approved 2026-11-11).
//
// A pure module that says, for a hull type and a pilot's skills, which holds
// the ship has and how many m3 each takes, which holds an item type may go
// in, and how a load fills a ship. Nothing calls it yet but the wiring:
// phase 2 uses it for the Ladders page, phase 4 for couriers.
//
// eve.js does the sums and owns the rules (checked in the LU fork):
//   services/fitting/liveFittingState.buildShipResourceState on a virtual
//     ship, called as lib/careers/fitOnline does: cargoCapacity and the
//     attributes with the pilot's skills applied (Gallente Hauler V gives a
//     Kryos mineral 75,000 and ice 45,000 for 50,000 and 30,000 at level 0);
//   services/inventory/specialShipHoldRegistry: the hold definitions,
//     getSpecialShipHoldCapacity and isSpecialShipHoldItemAllowed;
//   services/mining/miningInventory: getShipHoldCapacityByFlag and
//     isItemTypeAllowedInHoldFlag for the holds managed by mining (134 general
//     mining, 135 gas, 181 ice, 182 asteroid);
//   services/inventory/fleetHangarInventory.getFleetHangarCapacity.
// Every one of them may be missing in the running eve.js, so each is
// injected and checked: a missing capacity function falls back to the
// definition's first attribute, a missing accept check accepts nothing (one
// warning), and nothing here throws.
//
// createHoldProfile({
//   buildShipResourceState,   fn or null
//   holdDefinitions,          SPECIAL_SHIP_HOLD_DEFINITIONS or []
//   specialHoldCapacity,      (resourceState, hullTypeID, flagID) -> m3, or null
//   miningHoldCapacity,       (resourceState, flagID) -> m3, or null
//   fleetHangarCapacity,      (resourceState) -> m3, or null
//   isSpecialHoldItemAllowed, (typeID, flagID) -> true/false/null, or null
//   isMiningHoldItemAllowed,  (typeID, flagID) -> bool, or null
//   requiredSkillsOf,         (hullTypeID) -> [skillTypeID], for the cache key
//   typeOf,                   (typeID) -> { capacity, volume, name } or null
//   log,
// }) -> { holdsOf, accepts, holdsFor, fill, shipFor, available }
//
// holdsOf(hullTypeID, levels) -> frozen [{ key, flagID, m3 }], m3 > 0 only,
//   special holds by flagID, then cargo (5), then fleet hangar (155).
// accepts(typeID, flagID, { packageOnly }) -> boolean. A courier package
//   goes in cargo only.
// holdsFor(typeID, opts) -> [flagID] of the holds that take the type.
// fill(holds, load) -> { carried: [{ typeID, quantity, flagID, key }], m3,
//   left: [{ typeID, quantity }] }. Two passes, so that one line's overflow
//   never takes the cargo a later line can only go in: first every line, in
//   load order, into the special holds (any hold but cargo and the fleet
//   hangar), then what each line has left into cargo and the fleet hangar in
//   hold order: the lines no special hold of the ship takes (a courier
//   package, plain goods) first, then the overflow of the others, each in
//   load order. left is in load order.
// shipFor(hulls, load, levels) -> frozen { hull, carried, m3, left, holdM3 }
//   or null: the hull that carries the most of the load.
//
// holdProfileDeps({ liveFittingState, itemTypeRegistry, specialShipHoldRegistry,
//   miningInventory, fleetHangarInventory }) -> the deps above (all but log)
//   made from the eve.js modules, each of which may be null: lib/wiring and
//   scripts/checkTree build the profile with it.

const { dogmaSkillMapOf } = require("../careers/dogmaSkillMap");

const CARGO_FLAG = 5;
const PI_HOLD_FLAG = 149;
const FLEET_HANGAR_FLAG = 155;
const MAX_CACHE = 2000;
const EPSILON = 1e-9;

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// The deps createHoldProfile takes, from the eve.js modules. A module that is
// missing (null) leaves its part null and the profile degrades.
function holdProfileDeps({
  liveFittingState, itemTypeRegistry, specialShipHoldRegistry, miningInventory, fleetHangarInventory,
} = {}) {
  const call = (module, name) => (module && typeof module[name] === "function" ? (...args) => module[name](...args) : null);
  const registry = specialShipHoldRegistry || {};
  const requiredSkills = call(liveFittingState, "getRequiredSkillRequirements");
  return {
    buildShipResourceState: call(liveFittingState, "buildShipResourceState"),
    holdDefinitions: Array.isArray(registry.SPECIAL_SHIP_HOLD_DEFINITIONS) ? registry.SPECIAL_SHIP_HOLD_DEFINITIONS : [],
    specialHoldCapacity: call(registry, "getSpecialShipHoldCapacity"),
    miningHoldCapacity: call(miningInventory, "getShipHoldCapacityByFlag"),
    fleetHangarCapacity: call(fleetHangarInventory, "getFleetHangarCapacity"),
    isSpecialHoldItemAllowed: call(registry, "isSpecialShipHoldItemAllowed"),
    isMiningHoldItemAllowed: call(miningInventory, "isItemTypeAllowedInHoldFlag"),
    requiredSkillsOf: requiredSkills
      ? (typeID) => (requiredSkills(typeID) || []).map((entry) => Number(entry && entry.skillTypeID)).filter((id) => id > 0)
      : null,
    typeOf: call(itemTypeRegistry, "resolveItemByTypeID"),
  };
}

function createHoldProfile(deps = {}) {
  const fn = (value) => (typeof value === "function" ? value : null);
  const buildShipResourceState = fn(deps.buildShipResourceState);
  const specialHoldCapacity = fn(deps.specialHoldCapacity);
  const miningHoldCapacity = fn(deps.miningHoldCapacity);
  const fleetHangarCapacity = fn(deps.fleetHangarCapacity);
  const isSpecialHoldItemAllowed = fn(deps.isSpecialHoldItemAllowed);
  const isMiningHoldItemAllowed = fn(deps.isMiningHoldItemAllowed);
  const requiredSkillsOf = fn(deps.requiredSkillsOf);
  const typeOf = fn(deps.typeOf);
  const log = deps.log || null;
  const definitions = (Array.isArray(deps.holdDefinitions) ? deps.holdDefinitions : [])
    .filter((definition) => definition && Number(definition.flagID) > 0)
    .sort((a, b) => a.flagID - b.flagID);
  const definitionOf = new Map(definitions.map((definition) => [definition.flagID, definition]));
  const holdsCache = new Map();
  const acceptsCache = new Map();
  const warned = new Set();

  function warnOnce(key, message) {
    if (warned.has(key)) return;
    warned.add(key);
    if (log) log.warn(`[ships] ${message}`);
  }

  function hullCargo(hullTypeID) {
    let record = null;
    try {
      record = typeOf ? typeOf(hullTypeID) : null;
    } catch (_) {
      record = null;
    }
    return round(record && record.capacity);
  }

  function specialCapacity(definition, state, hullTypeID) {
    const attributeFallback = () => Number(state.attributes && state.attributes[definition.attributeIDs && definition.attributeIDs[0]]) || 0;
    if (definition.managedBy === "mining") {
      if (miningHoldCapacity) return Number(miningHoldCapacity(state, definition.flagID)) || 0;
      warnOnce("miningCapacity", "mining hold capacity missing in eve.js; reading the hold attribute instead");
      return attributeFallback();
    }
    if (specialHoldCapacity) return Number(specialHoldCapacity(state, hullTypeID, definition.flagID)) || 0;
    warnOnce("specialCapacity", "special hold capacity missing in eve.js; reading the hold attribute instead");
    return attributeFallback();
  }

  function holdsOf(hullTypeID, levels) {
    const hull = Number(hullTypeID);
    if (!(hull > 0)) return Object.freeze([]);
    const skillMap = dogmaSkillMapOf(levels);
    // The key is the levels of the hull's own required skills. When eve.js
    // cannot list them, every skill the pilot has goes in the key instead, so
    // one pilot's bonus is never served to another.
    let required = null;
    try {
      const listed = requiredSkillsOf ? requiredSkillsOf(hull) : null;
      if (Array.isArray(listed)) required = listed;
    } catch (_) {
      required = null;
    }
    const levelOf = (typeID) => (skillMap.has(typeID) ? skillMap.get(typeID).skillLevel : 0);
    const key = required
      ? `${hull}|` + [...new Set(required.map(Number))]
        .filter((typeID) => typeID > 0)
        .map((typeID) => `${typeID}=${levelOf(typeID)}`).sort().join(",")
      : `${hull}|*|` + [...skillMap.values()].map((entry) => `${entry.typeID}=${entry.skillLevel}`).sort().join(",");
    if (holdsCache.has(key)) return holdsCache.get(key);
    const holds = [];
    let state = null;
    let failed = false;
    if (buildShipResourceState) {
      try {
        const ship = { itemID: 0, typeID: hull, ownerID: 0, flagID: 4, locationID: 0 };
        state = buildShipResourceState(0, ship, {
          fittedItems: [], skillMap, hiddenModifierItems: [], includeActiveImplantModifiers: false,
        });
      } catch (error) {
        if (log) log.warn(`[ships] hold profile for hull ${hull} failed: ${error.message}`);
        state = null;
        failed = true;
      }
    }
    if (state) {
      for (const definition of definitions) {
        // Fuel bay, mobile depot and the like are never used for hauling.
        if (definition.managedBy && definition.managedBy !== "mining") continue;
        let m3 = 0;
        try {
          m3 = round(specialCapacity(definition, state, hull));
        } catch (error) {
          if (log) log.warn(`[ships] hold ${definition.key} of hull ${hull} unreadable: ${error.message}`);
        }
        if (m3 > 0) holds.push({ key: definition.key, flagID: definition.flagID, m3 });
      }
      const cargo = state.cargoCapacity != null && Number.isFinite(Number(state.cargoCapacity)) ? round(state.cargoCapacity) : hullCargo(hull);
      if (cargo > 0) holds.push({ key: "cargo", flagID: CARGO_FLAG, m3: cargo });
      let fleet = 0;
      try {
        fleet = round(fleetHangarCapacity ? fleetHangarCapacity(state) : state.fleetHangarCapacity);
      } catch (_) {
        fleet = 0;
      }
      if (fleet > 0) holds.push({ key: "fleetHangar", flagID: FLEET_HANGAR_FLAG, m3: fleet });
    } else {
      const cargo = hullCargo(hull);
      if (cargo > 0) holds.push({ key: "cargo", flagID: CARGO_FLAG, m3: cargo });
    }
    const result = Object.freeze(holds.map((hold) => Object.freeze(hold)));
    // A failed state build gives the cargo-only fallback, which is not kept:
    // the next call asks eve.js again.
    if (failed) return result;
    if (holdsCache.size >= MAX_CACHE) holdsCache.clear();
    holdsCache.set(key, result);
    return result;
  }

  function accepts(typeID, flagID, { packageOnly = false } = {}) {
    const type = Number(typeID);
    const flag = Number(flagID);
    if (flag === CARGO_FLAG) return true;
    if (flag === FLEET_HANGAR_FLAG) return !packageOnly;
    if (packageOnly) return false;
    const key = `${type}|${flag}`;
    if (acceptsCache.has(key)) return acceptsCache.get(key);
    const definition = definitionOf.get(flag);
    let allowed = false;
    let failed = false;
    if (definition) {
      try {
        if (definition.managedBy === "mining") {
          if (isMiningHoldItemAllowed) allowed = isMiningHoldItemAllowed(type, flag) === true;
          else warnOnce("miningAccepts", "mining hold item check missing in eve.js; mining holds take nothing");
        } else if (!definition.managedBy) {
          if (isSpecialHoldItemAllowed) allowed = isSpecialHoldItemAllowed(type, flag) === true;
          else warnOnce("specialAccepts", "special hold item check missing in eve.js; special holds take nothing");
        }
      } catch (error) {
        if (log) log.warn(`[ships] hold ${flag} item check for type ${type} failed: ${error.message}`);
        allowed = false;
        failed = true;
      }
    }
    if (failed) return allowed;
    if (acceptsCache.size >= MAX_CACHE * 10) acceptsCache.clear();
    acceptsCache.set(key, allowed);
    return allowed;
  }

  function holdsFor(typeID, opts = {}) {
    const flags = [...definitions.map((definition) => definition.flagID), CARGO_FLAG, FLEET_HANGAR_FLAG];
    return flags.filter((flagID) => accepts(typeID, flagID, opts));
  }

  function fill(holds, load) {
    const list = Array.isArray(holds) ? holds : [];
    const free = list.map((hold) => Number(hold.m3) || 0);
    const special = list.map((hold) => hold.flagID !== CARGO_FLAG && hold.flagID !== FLEET_HANGAR_FLAG);
    const lines = [];
    for (const line of Array.isArray(load) ? load : []) {
      const quantity = Math.max(0, Math.trunc(Number(line && line.quantity) || 0));
      if (!(quantity > 0)) continue;
      const typeID = Number(line.typeID);
      const packageOnly = Boolean(line.packageOnly);
      lines.push({
        typeID,
        remaining: quantity,
        unitVolume: Math.max(0, Number(line.unitVolume) || 0),
        packageOnly,
        usesSpecial: list.some((hold, index) => special[index] && accepts(typeID, hold.flagID, { packageOnly })),
      });
    }
    const carried = [];
    let m3 = 0;
    const cargoOrder = [...lines.filter((line) => !line.usesSpecial), ...lines.filter((line) => line.usesSpecial)];
    for (const specialPass of [true, false]) {
      for (const line of specialPass ? lines : cargoOrder) {
        for (let index = 0; index < list.length && line.remaining > 0; index += 1) {
          if (special[index] !== specialPass) continue;
          const hold = list[index];
          if (!accepts(line.typeID, hold.flagID, { packageOnly: line.packageOnly })) continue;
          const units = line.unitVolume > 0
            ? Math.min(line.remaining, Math.floor(free[index] / line.unitVolume + EPSILON))
            : line.remaining;
          if (!(units > 0)) continue;
          free[index] -= units * line.unitVolume;
          m3 += units * line.unitVolume;
          line.remaining -= units;
          carried.push(Object.freeze({ typeID: line.typeID, quantity: units, flagID: hold.flagID, key: hold.key }));
        }
      }
    }
    const left = lines.filter((line) => line.remaining > 0)
      .map((line) => Object.freeze({ typeID: line.typeID, quantity: line.remaining }));
    return Object.freeze({ carried: Object.freeze(carried), m3: round(m3), left: Object.freeze(left) });
  }

  // The hull of `hulls` that carries the most of `load` (specialized haulers,
  // phase 4): fill() per hull at the pilot's levels; ties go to the smaller
  // total hold (a big cargo hull stays free for mixed loads), then the lower
  // hullID. Null when none carries any of it (a load of no volume goes in any
  // hull with a hold that takes it).
  // hulls: [{ hullID, typeID, ... }] -> frozen { hull, carried, m3, left, holdM3 }.
  function shipFor(hulls, load, levels) {
    let best = null;
    for (const hull of Array.isArray(hulls) ? hulls : []) {
      if (!hull) continue;
      const holds = holdsOf(hull.typeID, levels);
      if (!holds.length) continue;
      const result = fill(holds, load);
      const holdM3 = round(holds.reduce((sum, hold) => sum + hold.m3, 0));
      const entry = { hull, carried: result.carried, m3: result.m3, left: result.left, holdM3 };
      if (!best || entry.m3 > best.m3 ||
        (entry.m3 === best.m3 && (entry.holdM3 < best.holdM3 ||
          (entry.holdM3 === best.holdM3 && String(hull.hullID) < String(best.hull.hullID))))) best = entry;
    }
    return best && best.carried.length > 0 ? Object.freeze(best) : null;
  }

  // PI phase 5: a PI ship's pickup capacity: its PI hold (flag 149), else its
  // cargo hold (special false, the Work block says so). Null when the hull
  // has neither.
  function pickupHoldOf(hullTypeID, levels) {
    const holds = holdsOf(hullTypeID, levels);
    const pi = holds.find((hold) => hold.flagID === PI_HOLD_FLAG);
    const hold = pi || holds.find((hold) => hold.flagID === CARGO_FLAG);
    return hold ? Object.freeze({ flagID: hold.flagID, m3: hold.m3, special: Boolean(pi) }) : null;
  }

  return Object.freeze({ holdsOf, pickupHoldOf, accepts, holdsFor, fill, shipFor, available: Boolean(buildShipResourceState) });
}

module.exports = { createHoldProfile, holdProfileDeps, CARGO_FLAG, FLEET_HANGAR_FLAG, PI_HOLD_FLAG };
