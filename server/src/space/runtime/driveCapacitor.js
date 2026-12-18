"use strict";

// The capacitor a ship's drives use: its warp drive, when a warp order is
// given, and its jump drive, when it jumps to a cynosural field.
//
// Warp (retail golden logs, exact to six figures: "Autopilot thru a few
// systems" Reaper 0.800000 at Warp Drive Operation II, "The Seven's Brothel"
// Caracal 0.7000000 at III):
//   capacitor (GJ) = warpCapacitorNeed (attr 153, after skills, rigs,
//                    implants and hull bonuses) * mass (kg) * distance (AU)
// measured from the ship to the point its WarpTo names. Charged once, when
// the order is applied, as an attribute 18 change. A ship short on capacitor
// warps as far as its charge carries it along the same line, keeps the warp's
// stop distance, ends with exactly 0 charge, and is told
// OnEffectMessage('WarpingWithAvailablePower', {}) ("There is insufficient
// power to warp all the way to the target, proceeding to warp as far as power
// permits.").
//
// Jump drive (static data and the client's own texts; no retail capture):
//   need (GJ) = jumpDriveCapacitorNeed (attr 898, 0.95 on every jump hull,
//               -5% per Jump Drive Operation level) * capacitor capacity
// A ship with less charge is refused with UserError JumpNotEnoughCap
// {need, got}; otherwise the need is spent when the ship leaves the system.
// The client checks neither cost, so the server owns both.

const path = require("path");

const { queueDogmaEvent } = require("./dogmaEvents");
const {
  getEntityCapacitorAmount,
  persistEntityCapacitorRatio,
  setEntityCapacitorRatio,
} = require("./entityCapacitor");
const { notifyCapacitorChangeToSession } = require("./attributeChangeNotification");

const AU_METERS = 149_597_870_700;
const ATTRIBUTE_MASS = 4;
const ATTRIBUTE_WARP_CAPACITOR_NEED = 153;
const ATTRIBUTE_CAPACITOR_CAPACITY = 482;
const ATTRIBUTE_JUMP_DRIVE_CAPACITOR_NEED = 898;
const WARPING_WITH_AVAILABLE_POWER = "WarpingWithAvailablePower";
const CHARGE_EPSILON = 1e-6;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function getTypeAttributeValue(typeID, name) {
  try {
    return toFiniteNumber(
      require(path.join(__dirname, "../../services/fitting/liveFittingState"))
        .getTypeAttributeValue(typeID, name),
      0,
    );
  } catch (_error) {
    return 0;
  }
}

function readAttribute(attributes, attributeID) {
  if (!attributes || typeof attributes !== "object") {
    return null;
  }
  const value = attributes[String(attributeID)] ?? attributes[attributeID];
  const numeric = Number(value);
  return value === undefined || value === null || !Number.isFinite(numeric) ? null : numeric;
}

function getDerivedAttribute(entity, attributeID) {
  return readAttribute(
    entity && entity.passiveDerivedState && entity.passiveDerivedState.attributes,
    attributeID,
  );
}

function distanceBetween(left, right) {
  const dx = toFiniteNumber(right && right.x, 0) - toFiniteNumber(left && left.x, 0);
  const dy = toFiniteNumber(right && right.y, 0) - toFiniteNumber(left && left.y, 0);
  const dz = toFiniteNumber(right && right.z, 0) - toFiniteNumber(left && left.z, 0);
  return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
}

// GJ per AU for this ship as it is now: its modified warpCapacitorNeed times
// its current mass. 0 when the ship has no warp capacitor need at all.
function getWarpCapacitorNeedPerAU(entity) {
  if (!entity) {
    return 0;
  }
  const derivedNeed = getDerivedAttribute(entity, ATTRIBUTE_WARP_CAPACITOR_NEED);
  const needPerKgAU = derivedNeed !== null
    ? derivedNeed
    : getTypeAttributeValue(entity.typeID, "warpCapacitorNeed");
  const mass = toFiniteNumber(entity.mass, 0) > 0
    ? toFiniteNumber(entity.mass, 0)
    : toFiniteNumber(getDerivedAttribute(entity, ATTRIBUTE_MASS), 0);
  const perAU = needPerKgAU * mass;
  return Number.isFinite(perAU) && perAU > 0 ? perAU : 0;
}

// What a warp order to `rawDestination` costs this ship, and where it lands
// when the charge falls short:
//   { cost, charge, needPerAU, partial: false }
//   { cost: charge, charge, needPerAU, partial: true, rawDestination, reachMeters }
function planWarpCapacitorCost(entity, rawDestination) {
  const needPerAU = getWarpCapacitorNeedPerAU(entity);
  const charge = getEntityCapacitorAmount(entity);
  if (!entity || !entity.position || !rawDestination || needPerAU <= 0) {
    return { cost: 0, charge, needPerAU, partial: false };
  }
  const distanceMeters = distanceBetween(entity.position, rawDestination);
  const cost = needPerAU * (distanceMeters / AU_METERS);
  if (charge + CHARGE_EPSILON >= cost || distanceMeters <= 0) {
    return { cost, charge, needPerAU, partial: false };
  }
  const reachMeters = Math.max(0, (charge / needPerAU) * AU_METERS);
  const scale = reachMeters / distanceMeters;
  return {
    cost: charge,
    charge,
    needPerAU,
    partial: true,
    reachMeters,
    rawDestination: {
      x: entity.position.x + ((rawDestination.x - entity.position.x) * scale),
      y: entity.position.y + ((rawDestination.y - entity.position.y) * scale),
      z: entity.position.z + ((rawDestination.z - entity.position.z) * scale),
    },
  };
}

function setChargeAndNotify(session, entity, nextAmount, previousAmount, nowMs) {
  const capacity = Math.max(0, toFiniteNumber(entity && entity.capacitorCapacity, 0));
  if (!entity || capacity <= 0) {
    return false;
  }
  setEntityCapacitorRatio(entity, Math.max(0, nextAmount) / capacity);
  persistEntityCapacitorRatio(entity);
  if (session) {
    notifyCapacitorChangeToSession(session, entity, nowMs, previousAmount);
  }
  return true;
}

// Spends a planned warp's capacitor and tells the pilot: the charge change,
// and on a partial warp the WarpingWithAvailablePower message after it (the
// order retail's OnMultiEvent has them in).
function spendWarpCapacitor(session, entity, plan, nowMs = null) {
  if (!entity || !plan || !(plan.cost > 0 || plan.partial)) {
    return false;
  }
  const previousAmount = getEntityCapacitorAmount(entity);
  const nextAmount = plan.partial ? 0 : previousAmount - plan.cost;
  const changed = setChargeAndNotify(session, entity, nextAmount, previousAmount, nowMs);
  if (changed && plan.partial && session) {
    queueDogmaEvent(session, "OnEffectMessage", [
      WARPING_WITH_AVAILABLE_POWER,
      { type: "dict", entries: [] },
    ]);
  }
  return changed;
}

// The jump drive's capacitor need for this ship: attr 898 (as dogma modified
// it) times its capacitor capacity. `attributes` is the ship's resource state
// attributes, which carry the Jump Drive Operation bonus.
function getJumpDriveCapacitorNeed(entity, attributes = null) {
  const fraction = readAttribute(attributes, ATTRIBUTE_JUMP_DRIVE_CAPACITOR_NEED) ??
    getDerivedAttribute(entity, ATTRIBUTE_JUMP_DRIVE_CAPACITOR_NEED) ??
    getTypeAttributeValue(entity && entity.typeID, "jumpDriveCapacitorNeed");
  const capacity = toFiniteNumber(entity && entity.capacitorCapacity, 0) > 0
    ? toFiniteNumber(entity.capacitorCapacity, 0)
    : toFiniteNumber(readAttribute(attributes, ATTRIBUTE_CAPACITOR_CAPACITY), 0);
  const need = toFiniteNumber(fraction, 0) * capacity;
  return Number.isFinite(need) && need > 0 ? need : 0;
}

// { success, need, got }: whether the ship holds the charge a jump needs.
function checkJumpDriveCapacitor(entity, attributes = null) {
  const need = getJumpDriveCapacitorNeed(entity, attributes);
  const got = getEntityCapacitorAmount(entity);
  return { success: got + CHARGE_EPSILON >= need, need, got };
}

// Spends the jump's capacitor as the ship leaves the system.
function spendJumpDriveCapacitor(session, entity, need, nowMs = null) {
  const amount = Math.max(0, toFiniteNumber(need, 0));
  if (!entity || amount <= 0) {
    return false;
  }
  const previousAmount = getEntityCapacitorAmount(entity);
  return setChargeAndNotify(session, entity, previousAmount - amount, previousAmount, nowMs);
}

module.exports = {
  AU_METERS,
  WARPING_WITH_AVAILABLE_POWER,
  checkJumpDriveCapacitor,
  getJumpDriveCapacitorNeed,
  getWarpCapacitorNeedPerAU,
  planWarpCapacitorCost,
  spendJumpDriveCapacitor,
  spendWarpCapacitor,
};
