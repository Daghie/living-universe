"use strict";

const path = require("path");

const config = require(path.join(__dirname, "../../config"));

const MIN_MULTIPLIER = 0.5;
const MAX_MULTIPLIER = 5;
const BELT_RAT_OPERATOR_KIND = "asteroidBeltRat";

// Clamped read of the owner's rat loot chance setting (gameplay.json
// sandbox.sandboxRatLootChanceMultiplier). 1 means no change.
function getRatLootChanceMultiplier(value = config.sandboxRatLootChanceMultiplier) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 1;
  return Math.min(MAX_MULTIPLIER, Math.max(MIN_MULTIPLIER, numeric));
}

// Rats are belt rats and the pirates placed in a site, dungeon or mission.
// Living Universe AI pilots (actor or pirate flights) and every other NPC role
// keep their stock chances.
function isRatWreckSource(nativeEntityRecord, shipEntity) {
  const record = nativeEntityRecord || {};
  const ship = shipEntity || {};
  if (ship.livingUniverseActorID || ship.livingUniversePirate === true ||
      record.livingUniverseActorID || record.livingUniversePirate === true) {
    return false;
  }
  return record.operatorKind === BELT_RAT_OPERATOR_KIND ||
    Boolean(record.dungeonSiteID || ship.dungeonSiteID);
}

// Multiplier to apply to this wreck's loot chances; 1 for anything that is not a rat.
function resolveRatLootChanceMultiplier(nativeEntityRecord, shipEntity) {
  return isRatWreckSource(nativeEntityRecord, shipEntity) ? getRatLootChanceMultiplier() : 1;
}

// A chance scaled by the multiplier, capped at 100%.
function scaleChance(chance, multiplier = 1) {
  const base = Number(chance);
  if (!Number.isFinite(base) || multiplier === 1) return chance;
  return Math.min(1, Math.max(0, base * multiplier));
}

module.exports = {
  MIN_MULTIPLIER,
  MAX_MULTIPLIER,
  getRatLootChanceMultiplier,
  isRatWreckSource,
  resolveRatLootChanceMultiplier,
  scaleChance,
};
