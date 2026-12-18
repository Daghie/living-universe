"use strict";

function normalizeChanceFraction(value, fallback = 0) {
  const number = Number(value);
  const numeric = Number.isFinite(number) ? number : fallback;
  const fraction = numeric > 1 && numeric <= 100 ? numeric / 100 : numeric;
  return Math.max(0, Math.min(1, fraction));
}

// These are the existing NPC import rules for projecting Dogma into runtime
// distances, velocities and target switching. Server minimums and defaults are
// retained alongside the client-derived values.
function buildNpcDogmaBehavior(attributes) {
  const orbit = Math.max(1000, Math.round(attributes.entityFlyRange || 5000));
  const attackRange = Math.max(
    30000,
    Math.round(attributes.entityAttackRange || attributes.maxRange || orbit),
  );
  const leashRange = Math.max(90000, Math.round(attackRange * 1.5));
  const homeArrival = Math.max(1500, Math.min(8000, Math.round(orbit / 4)));
  const ignoreDronesBelowSignatureRadius = Math.max(
    0,
    Math.round(attributes.AI_IgnoreDronesBelowSignatureRadius || 0),
  );
  const targetSwitchEnabled = Number(attributes.AI_ShouldUseTargetSwitching || 0) > 0;
  const targetSwitchIntervalMs = targetSwitchEnabled
    ? Math.max(0, Math.round(Number(attributes.AI_TargetSwitchTimer || 60_000)))
    : 0;
  const targetSwitchChanceToNotSwitch = targetSwitchEnabled
    ? normalizeChanceFraction(attributes.AI_ChanceToNotTargetSwitch || 0, 0)
    : 0;
  const cruiseSpeedMetersPerSecond = Math.max(
    0,
    Number(attributes.entityCruiseSpeed || 0),
  );
  const chaseMaxVelocityMetersPerSecond = Math.max(
    0,
    Number(attributes.maxVelocity || 0),
  );
  const chaseMaxDistanceMeters = Math.max(
    0,
    Math.round(Number(attributes.entityChaseMaxDistance || 0)),
  );
  const useSdeChaseVelocity =
    cruiseSpeedMetersPerSecond > 0 &&
    chaseMaxVelocityMetersPerSecond > cruiseSpeedMetersPerSecond &&
    chaseMaxDistanceMeters > 0;
  const chaseMaxDelayMs = useSdeChaseVelocity
    ? Math.max(0, Math.round(Number(attributes.entityChaseMaxDelay || 0)))
    : 0;
  const chaseMaxDelayChance = useSdeChaseVelocity
    ? normalizeChanceFraction(attributes.entityChaseMaxDelayChance || 0, 0)
    : 0;
  const chaseMaxDurationMs = useSdeChaseVelocity
    ? Math.max(0, Math.round(Number(attributes.entityChaseMaxDuration || 0)))
    : 0;
  const chaseMaxDurationChance = useSdeChaseVelocity
    ? normalizeChanceFraction(attributes.entityChaseMaxDurationChance ?? 1, 1)
    : 0;
  return {
    orbitDistanceMeters: orbit,
    followRangeMeters: orbit,
    aggressionRangeMeters: attackRange,
    leashRangeMeters: leashRange,
    homeArrivalMeters: homeArrival,
    ignoreDronesBelowSignatureRadius,
    allowTargetSwitching: targetSwitchEnabled,
    targetSwitchIntervalMs,
    targetSwitchChanceToNotSwitch,
    useSdeChaseVelocity,
    cruiseSpeedMetersPerSecond,
    chaseMaxVelocityMetersPerSecond,
    chaseMaxDistanceMeters,
    chaseMaxDelayMs,
    chaseMaxDelayChance,
    chaseMaxDurationMs,
    chaseMaxDurationChance,
  };
}

// Existing full-SDE importer scheduling policy. This is a server CPU cadence,
// not a retail Dogma value. Keep rule order, including cruiser before battlecruiser.
function getNpcThinkIntervalMs(groupName) {
  const normalized = String(groupName || "").toLowerCase();
  if (normalized.includes("frigate")) return 160;
  if (normalized.includes("destroyer")) return 170;
  if (normalized.includes("cruiser")) return 185;
  if (normalized.includes("battle cruiser") || normalized.includes("battlecruiser")) return 200;
  if (normalized.includes("battleship")) return 220;
  return 200;
}

module.exports = { buildNpcDogmaBehavior, getNpcThinkIntervalMs };
