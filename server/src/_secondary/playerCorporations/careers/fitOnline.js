"use strict";

// Fit must online (ladders from names, phase 5; 2026-11-09): a
// pilot only moves up to a step when, with its own skills, the step's whole
// fit onlines: CPU, power grid and calibration within what the hull gives.
//
// eve.js does the sums: services/fitting/liveFittingState.js
// buildShipResourceState(charID, shipItem, { fittedItems, skillMap, ... })
// returns cpuLoad/cpuOutput, powerLoad/powerOutput and upgradeLoad/
// upgradeCapacity with every skill, hull bonus and module modifier applied.
// It reads no database when given the fitted items, the skill map and no
// hidden modifier items, so a saved fit that is on no ship can be checked
// (spike 2026-11-09 against D:\evet: a Venture's CPU 240 -> 300 at CPU
// Management V, power grid 45 -> 56.25 at Power Grid Management V).
//
// check({ hullTypeID, slots: [[typeID, flagID]], levels: Map<typeID, level> })
//   -> { ok, reason: null | "NOT_ENOUGH_CPU" | "NOT_ENOUGH_POWER" |
//        "NOT_ENOUGH_CALIBRATION", cpu: [load, output], power: [...],
//        calibration: [...], detail }
// or null when eve.js could not say (the caller then does not block).

const { dogmaSkillMapOf } = require("./dogmaSkillMap");

const EPSILON = 1e-6;

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function createFitOnline(deps = {}) {
  const buildShipResourceState = typeof deps.buildShipResourceState === "function" ? deps.buildShipResourceState : null;
  const log = deps.log || null;
  // key -> result; fits and skill levels repeat a lot (every member's review).
  const cache = new Map();
  const MAX_CACHE = 2000;

  function check({ hullTypeID, slots, levels } = {}) {
    if (!buildShipResourceState || !(Number(hullTypeID) > 0)) return null;
    const fitted = (Array.isArray(slots) ? slots : []).filter((entry) => Array.isArray(entry) && entry[0] > 0);
    const skillMap = dogmaSkillMapOf(levels);
    const key = `${hullTypeID}|${fitted.map((entry) => entry.join(":")).join(",")}|` +
      [...skillMap.values()].map((entry) => `${entry.typeID}=${entry.skillLevel}`).sort().join(",");
    if (cache.has(key)) return cache.get(key);
    let result = null;
    try {
      const ship = { itemID: 0, typeID: Number(hullTypeID), ownerID: 0, flagID: 4, locationID: 0 };
      const fittedItems = fitted.map(([typeID, flagID], index) => ({
        itemID: -(index + 1), typeID, flagID, ownerID: 0, locationID: 0, quantity: -1, singleton: 1,
        moduleState: { online: true },
      }));
      const state = buildShipResourceState(0, ship, {
        fittedItems, skillMap, hiddenModifierItems: [], includeActiveImplantModifiers: false,
      });
      const cpu = [round(state.cpuLoad), round(state.cpuOutput)];
      const power = [round(state.powerLoad), round(state.powerOutput)];
      const calibration = [round(state.upgradeLoad), round(state.upgradeCapacity)];
      let reason = null;
      if (Number(state.cpuLoad) > Number(state.cpuOutput) + EPSILON) reason = "NOT_ENOUGH_CPU";
      else if (Number(state.powerLoad) > Number(state.powerOutput) + EPSILON) reason = "NOT_ENOUGH_POWER";
      else if (Number(state.upgradeLoad) > Number(state.upgradeCapacity) + EPSILON) reason = "NOT_ENOUGH_CALIBRATION";
      const detail = reason === "NOT_ENOUGH_CPU" ? `CPU ${cpu[0]}/${cpu[1]} tf`
        : reason === "NOT_ENOUGH_POWER" ? `power grid ${power[0]}/${power[1]} MW`
          : reason === "NOT_ENOUGH_CALIBRATION" ? `calibration ${calibration[0]}/${calibration[1]}` : null;
      result = Object.freeze({ ok: !reason, reason, cpu, power, calibration, detail });
    } catch (error) {
      if (log) log.warn(`[careers] fit online check for hull ${hullTypeID} failed: ${error.message}`);
      result = null;
    }
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, result);
    return result;
  }

  return Object.freeze({ check, available: Boolean(buildShipResourceState) });
}

module.exports = { createFitOnline };
