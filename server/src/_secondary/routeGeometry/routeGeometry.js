// @ts-check
"use strict";

const { LRUCache } = require("lru-cache");

/** @typedef {{ x?: unknown, y?: unknown, z?: unknown }} Position */
/** @typedef {{ destinationSolarSystemID?: unknown, position?: Position | null }} Gate */
/**
 * @typedef {object} WorldData
 * @property {(systemID: number) => Iterable<Gate | null>} getStargatesForSystem
 * @property {(stationID: number) => { position?: Position | null } | null} getStationByID
 */
/**
 * @typedef {object} Dependencies
 * @property {WorldData} worldData
 * @property {number} oneAUInMeters
 * @property {number} [maxSystems]
 * @property {number} [maxGatePositions]
 */

const MINIMUM_LEG_AU = 0.05;
const DEFAULT_MAX_SYSTEMS = 1024;
const DEFAULT_MAX_GATE_POSITIONS = 8192;

/** @param {unknown} value */
function finiteNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

/** @param {unknown} value */
function positiveInt(value) {
  return Math.max(0, Math.trunc(finiteNumber(value)));
}

/**
 * Owns only copied, disposable gate positions. The production source is static
 * for a process lifetime. A mutable source must invalidate the changed system
 * after any insert, edit, replacement or deletion, before its next query.
 * Clear on source reset/teardown. There are no expiry timers or world listeners.
 * Limits count systems and positions, not V8 bytes; an empty system costs one.
 * @param {Dependencies} dependencies
 */
function createRouteGeometry({ worldData, oneAUInMeters,
  maxSystems = DEFAULT_MAX_SYSTEMS, maxGatePositions = DEFAULT_MAX_GATE_POSITIONS }) {
  if (!Number.isFinite(oneAUInMeters) || oneAUInMeters <= 0) {
    throw new RangeError("oneAUInMeters must be finite and positive");
  }
  for (const limit of [maxSystems, maxGatePositions]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("Route geometry cache limits must be positive safe integers");
    }
  }
  /** @type {LRUCache<number, ReadonlyMap<number, Readonly<Position>>>} */
  const gatePositions = new LRUCache({
    max: maxSystems,
    maxSize: maxGatePositions,
    sizeCalculation: (index) => Math.max(1, index.size),
  });

  /** @param {unknown} systemID */
  function getGateIndexForSystem(systemID) {
    const id = positiveInt(systemID);
    if (!id) return null;
    const cached = gatePositions.get(id);
    if (cached !== undefined) return cached;
    /** @type {Map<number, Readonly<Position>>} */
    const index = new Map();
    for (const gate of worldData.getStargatesForSystem(id)) {
      const destination = positiveInt(gate?.destinationSolarSystemID);
      const position = gate?.position;
      if (!destination || !position || index.has(destination)) continue;
      index.set(destination, Object.freeze({
        x: finiteNumber(position.x), y: finiteNumber(position.y), z: finiteNumber(position.z),
      }));
    }
    // Oversized indexes are still usable for this query, but are not retained.
    gatePositions.set(id, index);
    return index;
  }

  /** @param {Position | null | undefined} left @param {Position | null | undefined} right */
  function distanceAU(left, right) {
    if (!left || !right) return 0;
    const dx = finiteNumber(left.x) - finiteNumber(right.x);
    const dy = finiteNumber(left.y) - finiteNumber(right.y);
    const dz = finiteNumber(left.z) - finiteNumber(right.z);
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / oneAUInMeters;
  }

  /**
   * One warp per jump, excluding the final station approach as before.
   * Null means incomplete geometry; the caller retains its average estimate.
   * @param {readonly unknown[]} systemIDs
   * @param {unknown} sourceStationID
   * @returns {number[] | null}
   */
  function resolveRouteLegDistancesAU(systemIDs, sourceStationID) {
    const route = (Array.isArray(systemIDs) ? systemIDs : []).map(positiveInt);
    if (route.length < 2 || route.some((id) => id <= 0)) return null;
    const station = worldData.getStationByID(positiveInt(sourceStationID));
    let entry = station?.position;
    if (!entry) return null;
    const legs = [];
    for (let i = 0; i < route.length - 1; i++) {
      const exit = getGateIndexForSystem(route[i])?.get(route[i + 1]);
      if (!exit) return null;
      legs.push(Math.max(MINIMUM_LEG_AU, distanceAU(entry, exit)));
      const arrival = getGateIndexForSystem(route[i + 1])?.get(route[i]);
      if (!arrival && i + 1 < route.length - 1) return null;
      entry = arrival || entry;
    }
    return legs;
  }

  return {
    resolveRouteLegDistancesAU,
    /** @param {unknown} systemID */
    invalidateSystem(systemID) { gatePositions.delete(positiveInt(systemID)); },
    clearCache() { gatePositions.clear(); },
    getCacheStats() {
      return { systems: gatePositions.size, positionUnits: gatePositions.calculatedSize,
        maxSystems, maxGatePositions };
    },
    _testing: {
      distanceAU,
      // Never expose the retained Map to a caller that could mutate it.
      /** @param {unknown} systemID */
      getGateIndexForSystem(systemID) {
        const index = getGateIndexForSystem(systemID);
        return index ? new Map(index) : null;
      },
    },
  };
}

module.exports = { createRouteGeometry, MINIMUM_LEG_AU,
  DEFAULT_MAX_SYSTEMS, DEFAULT_MAX_GATE_POSITIONS };
