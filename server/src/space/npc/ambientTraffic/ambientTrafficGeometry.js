"use strict";

// Where a convoy's ships sit in space, and how long a powered undock is allowed to take.
//
// This used to live inside ambientTrafficRuntime's `_testing` bag, and livingUniverseRuntime
// imported four of these builders through it — production code reaching through a sibling's
// test hatch. Nothing here touches the world, the runtime state or the NPC store: it is
// vectors, config-driven durations, and the formation shape both runtimes lay their ships out
// in. Both callers now require it by name.

const path = require("path");

const config = require(path.join(__dirname, "../../../config"));
const { reserveArrivalPoints } = require(path.join(__dirname, "../npcArrivalSpacing"));

const CONVOY_FORMATION_SPACING_METERS = 1_200;
const CONVOY_FORMATION_TRAIL_METERS = 700;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneVector(vector, fallback = { x: 0, y: 0, z: 0 }) {
  return {
    x: toFiniteNumber(vector && vector.x, fallback.x),
    y: toFiniteNumber(vector && vector.y, fallback.y),
    z: toFiniteNumber(vector && vector.z, fallback.z),
  };
}

function addVectors(left, right) {
  return {
    x: toFiniteNumber(left && left.x, 0) + toFiniteNumber(right && right.x, 0),
    y: toFiniteNumber(left && left.y, 0) + toFiniteNumber(right && right.y, 0),
    z: toFiniteNumber(left && left.z, 0) + toFiniteNumber(right && right.z, 0),
  };
}

function subtractVectors(left, right) {
  return {
    x: toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0),
    y: toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0),
    z: toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0),
  };
}

function distanceBetween(left, right) {
  const delta = subtractVectors(left, right);
  return Math.sqrt((delta.x ** 2) + (delta.y ** 2) + (delta.z ** 2));
}

function scaleVector(vector, scalar) {
  return {
    x: toFiniteNumber(vector && vector.x, 0) * scalar,
    y: toFiniteNumber(vector && vector.y, 0) * scalar,
    z: toFiniteNumber(vector && vector.z, 0) * scalar,
  };
}

function normalizeVector(vector, fallback = { x: 1, y: 0, z: 0 }) {
  const resolved = cloneVector(vector, fallback);
  const length = Math.sqrt((resolved.x ** 2) + (resolved.y ** 2) + (resolved.z ** 2));
  if (!Number.isFinite(length) || length <= 0.000001) {
    return cloneVector(fallback);
  }
  return scaleVector(resolved, 1 / length);
}

function crossVectors(left, right) {
  return {
    x: (toFiniteNumber(left && left.y, 0) * toFiniteNumber(right && right.z, 0)) -
      (toFiniteNumber(left && left.z, 0) * toFiniteNumber(right && right.y, 0)),
    y: (toFiniteNumber(left && left.z, 0) * toFiniteNumber(right && right.x, 0)) -
      (toFiniteNumber(left && left.x, 0) * toFiniteNumber(right && right.z, 0)),
    z: (toFiniteNumber(left && left.x, 0) * toFiniteNumber(right && right.y, 0)) -
      (toFiniteNumber(left && left.y, 0) * toFiniteNumber(right && right.x, 0)),
  };
}

function buildFormationSlotPoint(origin, forward, index, options = {}) {
  const slotIndex = Math.max(0, Math.trunc(toFiniteNumber(index, 0)));
  if (slotIndex <= 0) {
    return cloneVector(origin);
  }
  const normalizedForward = normalizeVector(forward);
  const referenceUp = Math.abs(normalizedForward.y) < 0.9
    ? { x: 0, y: 1, z: 0 }
    : { x: 0, y: 0, z: 1 };
  const right = normalizeVector(
    crossVectors(normalizedForward, referenceUp),
    { x: 0, y: 0, z: 1 },
  );
  const pairIndex = Math.ceil(slotIndex / 2);
  const side = slotIndex % 2 === 1 ? 1 : -1;
  const spacingMeters = Math.max(
    100,
    toFiniteNumber(options.spacingMeters, CONVOY_FORMATION_SPACING_METERS),
  );
  const trailMeters = Math.max(
    0,
    toFiniteNumber(options.trailMeters, CONVOY_FORMATION_TRAIL_METERS),
  );
  return addVectors(
    addVectors(
      cloneVector(origin),
      scaleVector(right, side * pairIndex * spacingMeters),
    ),
    scaleVector(normalizedForward, -pairIndex * trailMeters),
  );
}

function buildLandingPoint(anchor, index, total, distanceFromSurfaceMeters = 28_000) {
  const radialDistance = Math.max(
    2_000,
    toFiniteNumber(anchor && anchor.radius, 0) + distanceFromSurfaceMeters,
  );
  const forward = normalizeVector(anchor && anchor.direction);
  const leadPoint = addVectors(
    anchor && anchor.position,
    scaleVector(forward, radialDistance),
  );
  return buildFormationSlotPoint(leadPoint, forward, index);
}

// `landingDistanceMeters` is how far off the destination's surface the flight
// drops out of warp. The default is the old fixed 26 km, which is right for a
// station (landing on the model is landing inside it) and wrong for a gate: a
// player warps to a gate at zero and jumps, so traffic that lands 26 km short
// and sits there reads as scripted from the overview alone. Callers with a gate
// destination pass 0 and let buildLandingPoint's radius and 2 km floor place it.
function buildNaturalWarpOrders(entities, anchor, nowMs, options = {}) {
  const landingDistanceMeters = Math.max(
    0,
    toFiniteNumber(options.landingDistanceMeters, 26_000),
  );
  const alignDurationsMs = entities.map((entity) => Math.max(
    500,
    toFiniteNumber(entity && entity.alignTime, 1) * 1_000,
  ));
  const longestAlignMs = Math.max(...alignDurationsMs);
  const plannedWarpStartAtMs = nowMs + longestAlignMs + 500;
  const destinations = reserveArrivalPoints(options.scene || anchor, entities,
    entities.map((_entity, index) => buildLandingPoint(anchor, index, entities.length, landingDistanceMeters)),
    options.scene?.getCurrentSimTimeMs ? options.scene.getCurrentSimTimeMs() : nowMs);
  return {
    plannedWarpStartAtMs,
    orders: entities.map((entity, index) => ({
      entityID: entity.itemID,
      destinationPoint: destinations[index],
      issueAtMs: plannedWarpStartAtMs - alignDurationsMs[index],
      issuedAtMs: 0,
      alignDurationMs: alignDurationsMs[index],
    })),
  };
}

function getDurationMs(configKey, fallbackSeconds) {
  return Math.max(
    1_000,
    toFiniteNumber(config[configKey], fallbackSeconds) * 1_000,
  );
}

function getPoweredUndockMinimumMs() {
  return getDurationMs("ambientTrafficPoweredUndockMinimumSeconds", 15);
}

function getPoweredUndockMaximumMs() {
  return Math.max(
    getPoweredUndockMinimumMs(),
    getDurationMs("ambientTrafficPoweredUndockMaximumSeconds", 45),
  );
}

function getPoweredUndockClearanceMeters() {
  return Math.max(
    1_000,
    toFiniteNumber(config.ambientTrafficPoweredUndockClearanceMeters, 5_000),
  );
}

function buildPoweredUndockEnvelope(leadEntity) {
  const minimumDurationMs = getPoweredUndockMinimumMs();
  const maxVelocity = Math.max(0, toFiniteNumber(leadEntity && leadEntity.maxVelocity, 0));
  const alignTimeSeconds = Math.max(0, toFiniteNumber(leadEntity && leadEntity.alignTime, 0));
  // A ship already at speed can keep travelling roughly maxVelocity * alignTime
  // while its velocity vector turns. Add that worst-case arc to the ordinary
  // undock clearance so a slow-turning industrial cannot curve back through
  // the station model on a gate that lies behind the undock vector.
  const turnArcAllowanceMeters = maxVelocity * alignTimeSeconds * 1.25;
  const clearanceMeters = getPoweredUndockClearanceMeters() + turnArcAllowanceMeters;
  const nominalTravelMs = maxVelocity > 0
    ? (clearanceMeters / maxVelocity) * 1_000
    : getPoweredUndockMaximumMs();
  const maximumDurationMs = Math.max(
    getPoweredUndockMaximumMs(),
    minimumDurationMs,
    nominalTravelMs * 1.75,
  );
  return {
    minimumDurationMs,
    maximumDurationMs,
    clearanceMeters,
    baseClearanceMeters: getPoweredUndockClearanceMeters(),
    turnArcAllowanceMeters,
    maxVelocity,
    alignTimeSeconds,
  };
}

module.exports = {
  CONVOY_FORMATION_SPACING_METERS,
  CONVOY_FORMATION_TRAIL_METERS,
  cloneVector,
  addVectors,
  subtractVectors,
  distanceBetween,
  scaleVector,
  normalizeVector,
  crossVectors,
  buildFormationSlotPoint,
  buildLandingPoint,
  buildNaturalWarpOrders,
  getPoweredUndockMinimumMs,
  getPoweredUndockMaximumMs,
  getPoweredUndockClearanceMeters,
  buildPoweredUndockEnvelope,
};
