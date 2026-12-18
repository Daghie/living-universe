"use strict";

// Ore compression for hired mining crews, at their Orca or Rorqual.
//
// A crew spawned with oreCompression compresses a miner's ore in its hold when
// the hold is operationally full and a fleet hull with a compressor module is
// in range, then jettisons (or keeps mining, by option). The compressor is any
// fleet hull with an online module carrying the industrialItemCompression
// effect; its compressibleItemsTypeList decides which ore it takes (an Asteroid
// compressor takes asteroid ore, an Ice one ice), as for a player. NPC hulls
// run no industrial core: the player path is session-bound and a core would
// pin the booster in place. Range is the caller's rangeMeters, else the
// module's static maxRange.
//
// Ore stays in custody: one stack of N units becomes N units of its compressed
// type (getCompressedTypeID), and the ledger's outstanding ore moves with it.
// Every dependency is injected, so this file carries no import of the space
// runtime and is unit-testable from literals.

const OUT_OF_RANGE = Object.freeze(["jettison", "hold"]);
const JETTISON = Object.freeze(["afterCompress", "whenFull"]);
const DEFAULT_HAULER_DELIVER_AFTER_MS = 30 * 60_000;
// A miner held this long without reaching its compressor (the booster moved off,
// a follow that never closes) gives up: it jettisons raw ore and mines on.
const HOLD_TIMEOUT_MS = 3 * 60_000;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

// The spawn option, normalised; null when compression is off.
function normalizeOreCompressionOptions(raw) {
  if (!raw || typeof raw !== "object" || raw.enabled !== true) return null;
  const rangeMeters = Number(raw.rangeMeters);
  return Object.freeze({
    enabled: true,
    rangeMeters: Number.isFinite(rangeMeters) && rangeMeters > 0 ? rangeMeters : null,
    outOfRange: OUT_OF_RANGE.includes(raw.outOfRange) ? raw.outOfRange : "jettison",
    jettison: JETTISON.includes(raw.jettison) ? raw.jettison : "afterCompress",
    // A hauler of compressed cans delivers after carrying ore this long.
    haulerDeliverAfterMs: Number(raw.haulerDeliverAfterMs) > 0
      ? Math.trunc(Number(raw.haulerDeliverAfterMs)) : DEFAULT_HAULER_DELIVER_AFTER_MS,
  });
}

// deps: {
//   getEntityByID(scene, entityID), fleetHullIDs(fleetRecord),
//   listFittedModules(entity), isModuleOnline(moduleItem),
//   isCompressionModuleType(typeID), getTypeListID(moduleTypeID),
//   getRangeMeters(entity, moduleItem), getCompressedTypeID(typeID),
//   matchesTypeList(item, typeListID), getDistance(a, b),
//   listOre(entity), convertOre(entity, cargoItem, toTypeID, quantity),
//   isHoldFull(entity, scene, fleetRecord), log }
function createCrewOreCompression(deps) {
  const log = deps.log || null;

  // The fleet's compressors: [{ entity, moduleTypeID, typeListID, rangeMeters }].
  function findCompressors(scene, fleetRecord, settings) {
    const compressors = [];
    for (const entityID of deps.fleetHullIDs(fleetRecord)) {
      const entity = deps.getEntityByID(scene, entityID);
      if (!entity) continue;
      for (const moduleItem of deps.listFittedModules(entity)) {
        const moduleTypeID = toInt(moduleItem && moduleItem.typeID, 0);
        if (!moduleTypeID || !deps.isModuleOnline(moduleItem) || !deps.isCompressionModuleType(moduleTypeID)) continue;
        const typeListID = toInt(deps.getTypeListID(moduleTypeID), 0);
        const rangeMeters = settings.rangeMeters || Number(deps.getRangeMeters(entity, moduleItem)) || 0;
        if (typeListID > 0 && rangeMeters > 0) compressors.push({ entity, moduleTypeID, typeListID, rangeMeters });
      }
    }
    return compressors;
  }

  // The miner's ore stacks some compressor of the fleet could take.
  function compressibleStacks(miner, compressors) {
    return deps.listOre(miner).filter((item) => (
      toInt(deps.getCompressedTypeID(toInt(item && item.typeID, 0)), 0) > 0 &&
      compressors.some((compressor) => deps.matchesTypeList(item, compressor.typeListID))
    ));
  }

  function setHold(fleetRecord, miner, compressorID, nowMs, rangeMeters) {
    const holds = fleetRecord.compressionHoldByMinerID ||= {};
    const key = String(toInt(miner.itemID, 0));
    if (!holds[key]) {
      holds[key] = { compressorID, sinceMs: nowMs, rangeMeters };
      if (log) log.info(`[MiningSupport] fleet=${fleetRecord.fleetID} miner=${miner.itemID} holding ore for compressor=${compressorID}`);
    } else if (holds[key].compressorID !== compressorID) {
      // Another compressor became the nearest: fly to it, but the hold keeps its
      // start, so the timeout still ends it.
      holds[key].compressorID = compressorID;
      holds[key].rangeMeters = rangeMeters;
    }
    return holds[key];
  }

  function clearHold(fleetRecord, miner) {
    const holds = fleetRecord.compressionHoldByMinerID;
    if (holds) delete holds[String(toInt(miner.itemID, 0))];
  }

  // Called with a full hold, before the jettison. Compresses what a compressor
  // in range takes and says whether to jettison now:
  // { jettison: bool, compressed: { stacks, units, compressorID } | null, reason }.
  // force (a ship order unloading, the belt done) always jettisons.
  // The fleet's compressors, found once per tick however many miners ask.
  const compressorsByFleet = new WeakMap();
  function fleetCompressors(scene, fleetRecord, settings, nowMs) {
    const cached = compressorsByFleet.get(fleetRecord);
    if (cached && cached.scene === scene && cached.nowMs === nowMs) return cached.compressors;
    const compressors = findCompressors(scene, fleetRecord, settings);
    compressorsByFleet.set(fleetRecord, { scene, nowMs, compressors });
    return compressors;
  }

  function beforeJettison(scene, fleetRecord, miner, nowMs, options = {}) {
    const settings = fleetRecord && fleetRecord.oreCompression;
    if (!settings || !miner) return { jettison: true, compressed: null, reason: "off" };
    const compressors = fleetCompressors(scene, fleetRecord, settings, nowMs);
    const stacks = compressibleStacks(miner, compressors);
    if (stacks.length === 0) {
      clearHold(fleetRecord, miner);
      return { jettison: true, compressed: null, reason: compressors.length ? "nothing_to_compress" : "no_compressor" };
    }
    // Only a compressor that takes some of this hold is worth reaching.
    const inRange = compressors
      .filter((compressor) => stacks.some((item) => deps.matchesTypeList(item, compressor.typeListID)))
      .map((compressor) => ({ compressor, distance: Number(deps.getDistance(miner, compressor.entity)) }))
      .filter((entry) => Number.isFinite(entry.distance))
      .sort((left, right) => left.distance - right.distance);
    const usable = inRange.find((entry) => entry.distance <= entry.compressor.rangeMeters) || null;
    if (!usable) {
      const nearest = inRange[0] || null;
      if (options.force !== true && options.mayHold !== false && settings.outOfRange === "hold" && nearest) {
        const hold = setHold(fleetRecord, miner, toInt(nearest.compressor.entity.itemID, 0), nowMs, nearest.compressor.rangeMeters);
        if (nowMs - toInt(hold.sinceMs, nowMs) < HOLD_TIMEOUT_MS) {
          return { jettison: false, compressed: null, reason: "holding" };
        }
        clearHold(fleetRecord, miner);
        if (log) log.info(`[MiningSupport] fleet=${fleetRecord.fleetID} miner=${miner.itemID} gave up on compressor=${hold.compressorID}; jettisoning raw ore`);
        return { jettison: true, compressed: null, reason: "hold_timeout" };
      }
      clearHold(fleetRecord, miner);
      return { jettison: true, compressed: null, reason: "out_of_range" };
    }
    clearHold(fleetRecord, miner);
    let compressedStacks = 0;
    let compressedUnits = 0;
    for (const item of stacks) {
      if (!deps.matchesTypeList(item, usable.compressor.typeListID)) continue;
      const toTypeID = toInt(deps.getCompressedTypeID(toInt(item.typeID, 0)), 0);
      const quantity = toInt(item.quantity ?? item.stacksize, 0);
      const moved = toInt(deps.convertOre(miner, item, toTypeID, quantity), 0);
      if (moved > 0) {
        compressedStacks += 1;
        compressedUnits += moved;
      }
    }
    const compressorID = toInt(usable.compressor.entity.itemID, 0);
    if (compressedStacks > 0 && log) {
      log.info(`[MiningSupport] fleet=${fleetRecord.fleetID} miner=${miner.itemID} compressed ${compressedStacks} stacks (${compressedUnits} units) at compressor=${compressorID}`);
    }
    const compressed = { stacks: compressedStacks, units: compressedUnits, compressorID };
    if (options.force === true || settings.jettison === "afterCompress") {
      return { jettison: true, compressed, reason: "compressed" };
    }
    // whenFull: keep mining until the hold is full of compressed ore.
    return { jettison: deps.isHoldFull(miner, scene, fleetRecord), compressed, reason: "compressed" };
  }

  // The compressor a held miner should fly to: { entity, rangeMeters } or null.
  function heldCompressor(scene, fleetRecord, miner) {
    const hold = fleetRecord && fleetRecord.compressionHoldByMinerID &&
      fleetRecord.compressionHoldByMinerID[String(toInt(miner && miner.itemID, 0))];
    if (!hold) return null;
    const entity = deps.getEntityByID(scene, hold.compressorID);
    if (!entity) {
      clearHold(fleetRecord, miner);
      return null;
    }
    return { entity, rangeMeters: Number(hold.rangeMeters) || 0 };
  }

  return Object.freeze({ beforeJettison, heldCompressor, findCompressors });
}

module.exports = {
  HOLD_TIMEOUT_MS,
  createCrewOreCompression,
  normalizeOreCompressionOptions,
};
