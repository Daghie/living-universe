"use strict";

// One mining cycle, as arithmetic.
//
// There are two callers and there must never be a third answer. The observed
// path (`miningRuntime.executeMiningCycle`) has a real fitted entity in a live
// scene; the off-grid path (`miningOffGridCycle`) has a stored fit and a
// persisted roid and no scene at all. Both arrive here with the same three
// things -- a mining module snapshot, a mineable state, and how much room the
// hold has left -- and both leave with the same numbers.
//
// The clamps below are not decoration. `clampFactor` is what stops a cycle
// mining more than the roid has or more than the hold can take;
// `maximumTransferredQuantity` re-clamps `normalQuantity` and caps the critical
// bonus against whatever room is left after it. Skipping them is how an NPC
// miner came to mine past its own cargo capacity.

const path = require("path");

const {
  computeMiningResult,
} = require(path.join(__dirname, "./miningMath"));

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

// The cycle a module produces against one mineable, given the room it has.
//
// `availableVolume` may be Number.POSITIVE_INFINITY, which means "unknown"
// rather than "unlimited" -- a hull whose capacity resolves to nothing at all
// is left uncapped rather than clamped to zero, because stopping the miner dead
// is worse than the behaviour every NPC had before the ceiling existed.
//
// `random` and `randomInt` are injectable so an agreement test can seed both
// paths identically. computeMiningResult already takes them.
function computeMiningCycleOutcome(options = {}) {
  const snapshot = options.snapshot;
  const mineableState = options.mineableState;
  if (!snapshot || !mineableState) {
    return { success: false, stopReason: "module" };
  }

  const efficiency = Math.min(
    1,
    Math.max(0, toFiniteNumber(options.efficiency, 1)),
  );
  if (efficiency <= 0) {
    return { success: false, stopReason: "cycle" };
  }

  const remainingQuantity = Math.max(0, toInt(mineableState.remainingQuantity, 0));
  const unitVolume = Math.max(0.000001, toFiniteNumber(mineableState.unitVolume, 1));
  const availableVolume = options.availableVolume === undefined
    ? Number.POSITIVE_INFINITY
    : toFiniteNumber(options.availableVolume, Number.POSITIVE_INFINITY);
  if (availableVolume <= 0) {
    return { success: false, stopReason: "cargo" };
  }
  if (remainingQuantity <= 0) {
    return { success: false, stopReason: "target" };
  }

  const miningVolume = Math.max(0, toFiniteNumber(snapshot.miningAmountM3, 0));
  const effectiveMiningVolume = miningVolume * efficiency;
  if (effectiveMiningVolume <= 0) {
    return { success: false, stopReason: "module" };
  }

  const quantityVolumeAvailable = remainingQuantity * unitVolume;
  const maximumTransferredQuantity = Number.isFinite(availableVolume)
    ? Math.max(0, Math.floor(availableVolume / unitVolume))
    : Number.POSITIVE_INFINITY;
  if (maximumTransferredQuantity <= 0) {
    return { success: false, stopReason: "cargo" };
  }
  const availableTransferVolume = Number.isFinite(maximumTransferredQuantity)
    ? maximumTransferredQuantity * unitVolume
    : availableVolume;
  const clampFactor = Math.min(
    1,
    quantityVolumeAvailable / effectiveMiningVolume,
    availableTransferVolume / effectiveMiningVolume,
  );
  if (clampFactor <= 0) {
    return {
      success: false,
      stopReason: quantityVolumeAvailable <= 0 ? "target" : "cargo",
    };
  }

  const miningResult = computeMiningResult({
    clampFactor,
    volume: miningVolume,
    unitVolume,
    asteroidQuantity: remainingQuantity,
    wasteVolumeMultiplier: snapshot.wasteVolumeMultiplier,
    wasteProbability: snapshot.wasteProbability,
    critQuantityMultiplier: snapshot.critQuantityMultiplier,
    critProbability: snapshot.critChance,
    efficiency,
    random: options.random,
    randomInt: options.randomInt,
  });
  if (Number.isFinite(maximumTransferredQuantity)) {
    miningResult.normalQuantity = Math.min(
      miningResult.normalQuantity,
      maximumTransferredQuantity,
    );
  }
  const maximumBonusQuantity = Number.isFinite(maximumTransferredQuantity)
    ? Math.max(0, maximumTransferredQuantity - miningResult.normalQuantity)
    : miningResult.criticalHitQuantity;
  miningResult.criticalHitQuantity = Math.max(
    0,
    Math.min(miningResult.criticalHitQuantity, maximumBonusQuantity),
  );
  miningResult.criticalHitVolume = miningResult.criticalHitQuantity * unitVolume;

  const transferredQuantity = miningResult.getTotalTransferredQuantity();
  if (transferredQuantity <= 0 && miningResult.wastedQuantity <= 0) {
    return { success: false, stopReason: "cargo" };
  }

  return {
    success: true,
    miningResult,
    clampFactor,
    maximumTransferredQuantity,
    transferredQuantity,
    // What leaves the roid. The observed path applies this as the delta and the
    // off-grid path requests it as an allocation; they must be the same number.
    depletedQuantity: miningResult.getTotalDepletedQuantity(),
    normalQuantity: miningResult.normalQuantity,
    wastedQuantity: miningResult.wastedQuantity,
    criticalHitQuantity: miningResult.criticalHitQuantity,
    unitVolume,
    yieldTypeID: toInt(mineableState.yieldTypeID, 0),
    yieldKind: String(mineableState.yieldKind || "ore"),
  };
}

module.exports = {
  computeMiningCycleOutcome,
};
