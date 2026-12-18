"use strict";

// Can this hull hit that target? A coarse, cheap and deterministic answer in
// [0, 1], for the op fleet's target choice (lib/ops/fleetTargetChoice).
//
// A hull's weapons are read once from the EveJS server's own weapon snapshot
// (npcEquipment.buildNpcWeaponModuleSnapshot: the fitted module, its loaded
// charge and the member's skills) and kept as a small profile: per weapon its
// kind, range numbers, tracking or explosion numbers and a damage weight. The
// estimate then needs only the distance and the target's signature radius and
// speed.
//
// Simplifications (on purpose; this ranks targets, it does not predict damage):
// - Turrets: the server's chance-to-hit formula, 0.5^(tracking^2 + range^2),
//   with the angular velocity guessed as TRANSVERSAL_FRACTION of the target's
//   own speed over the distance. The shooter's own motion and the real
//   direction of flight are ignored.
// - Missiles: in range (flight range) or not, times the usual application
//   factor min(1, S/E, (S/E * Ve/Vt)^drf) on the target's full speed.
//   A turret with no tracking speed applies nothing, as on the server.
// - Other weapon kinds with a range (vorton projectors, and anything else the
//   snapshot gives an optimal for): the turret range term only.
// - A hull that closes on its target (a brawler or tackler: its order flies it
//   there) is scored at the range it will fight at, min(distance, its reach),
//   not where it is now. A hull holding a station is scored where it stands.
// - Several weapons: a mean weighted by each weapon's raw damage per second.
// - No weapon the snapshot can read (drones only, nothing loaded): no profile,
//   and the estimate is null ("unknown"): the caller keeps today's behaviour.

const TRANSVERSAL_FRACTION = 0.7;
// Below this the angular velocity guess is not trusted (a target on top of
// the shooter): the distance is floored here.
const MIN_TRACKING_DISTANCE_METERS = 500;

const MISSILE_FAMILIES = /missile|rocket|torpedo|launcher|bomb/i;
// The server's turret families (weaponDogma isTurretWeaponFamily): their shot
// needs tracking, and one with none never hits (laserTurrets resolveTurretShot).
const TURRET_FAMILIES = new Set(["laserTurret", "hybridTurret", "projectileTurret", "precursorTurret"]);

function finite(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function sumDamage(vector) {
  if (!vector || typeof vector !== "object") return 0;
  return Math.max(0, finite(vector.em) + finite(vector.thermal) + finite(vector.kinetic) + finite(vector.explosive));
}

// One weapon snapshot to the few numbers the estimate reads, or null.
function weaponFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const family = String(snapshot.family || "");
  const durationMs = Math.max(1, finite(snapshot.durationMs, 1000));
  const weight = sumDamage(snapshot.rawShotDamage) / (durationMs / 1000);
  const approxRange = finite(snapshot.approxRange);
  const explosionRadius = finite(snapshot.explosionRadius);
  if (approxRange > 0 && explosionRadius > 0 && (MISSILE_FAMILIES.test(family) || !(finite(snapshot.optimalRange) > 0))) {
    return {
      kind: "missile",
      rangeMeters: approxRange,
      explosionRadius,
      explosionVelocity: Math.max(0.001, finite(snapshot.explosionVelocity, 0.001)),
      drf: Math.min(1, Math.max(0.000001, finite(snapshot.damageReductionFactor, 1))),
      weight,
    };
  }
  const optimal = Math.max(0, finite(snapshot.optimalRange));
  const falloff = Math.max(0, finite(snapshot.falloff));
  if (optimal <= 0 && falloff <= 0) return null;
  const tracking = Math.max(0, finite(snapshot.trackingSpeed));
  return {
    kind: TURRET_FAMILIES.has(family) || tracking > 0 ? "turret" : "ranged",
    optimal,
    falloff,
    tracking,
    optimalSig: Math.max(1, finite(snapshot.optimalSigRadius, 40000)),
    weight,
  };
}

// The weapons of a hull, from its snapshots. Empty when nothing is readable.
function profileFromSnapshots(snapshots = []) {
  return (Array.isArray(snapshots) ? snapshots : []).map(weaponFromSnapshot).filter(Boolean);
}

// The farthest any weapon of the profile reaches (missile flight range, else
// optimal plus falloff). 0 for an empty profile.
function reachOf(profile = []) {
  let reach = 0;
  for (const weapon of profile) {
    const meters = weapon.kind === "missile" ? weapon.rangeMeters : weapon.optimal + weapon.falloff;
    if (meters > reach) reach = meters;
  }
  return reach;
}

function turretRangeTerm(weapon, distance) {
  if (distance <= weapon.optimal) return 0;
  if (weapon.falloff <= 0) return Infinity;
  return (distance - weapon.optimal) / weapon.falloff;
}

function weaponApplication(weapon, { distance, signature, speed, closes }) {
  if (weapon.kind === "missile") {
    const fightAt = closes ? Math.min(distance, weapon.rangeMeters) : distance;
    if (fightAt > weapon.rangeMeters) return 0;
    const sigRatio = signature / weapon.explosionRadius;
    const speedRatio = speed > 0 ? weapon.explosionVelocity / speed : Infinity;
    const speedTerm = Number.isFinite(speedRatio) ? (sigRatio * speedRatio) ** weapon.drf : Infinity;
    return Math.max(0, Math.min(1, sigRatio, speedTerm));
  }
  const fightAt = closes ? Math.min(distance, weapon.optimal || weapon.falloff) : distance;
  const rangeTerm = turretRangeTerm(weapon, fightAt);
  // As the server: a turret with no tracking speed has no chance to hit.
  if (weapon.kind === "turret" && !(weapon.tracking > 0)) return 0;
  let trackingTerm = 0;
  if (weapon.kind === "turret" && speed > 0) {
    const angular = (TRANSVERSAL_FRACTION * speed) / Math.max(MIN_TRACKING_DISTANCE_METERS, fightAt);
    trackingTerm = (angular * weapon.optimalSig) / (weapon.tracking * Math.max(1, signature));
  }
  if (!Number.isFinite(rangeTerm) || !Number.isFinite(trackingTerm)) return 0;
  return Math.max(0, Math.min(1, 0.5 ** ((trackingTerm ** 2) + (rangeTerm ** 2))));
}

/**
 * How well a hull's weapons apply to a target, in [0, 1], or null when the
 * profile is empty (unknown).
 *
 * target: { distance (surface, m), signature (m), speed (m/s) }
 * options.closes: the hull flies to its target (brawler, tackler).
 */
function estimateApplication(profile, target = {}, options = {}) {
  if (!Array.isArray(profile) || profile.length === 0) return null;
  const input = {
    distance: Math.max(0, finite(target.distance, Infinity)),
    signature: Math.max(1, finite(target.signature, 1)),
    speed: Math.max(0, finite(target.speed)),
    closes: options.closes === true,
  };
  const totalWeight = profile.reduce((sum, weapon) => sum + weapon.weight, 0);
  let total = 0;
  for (const weapon of profile) {
    const share = totalWeight > 0 ? weapon.weight / totalWeight : 1 / profile.length;
    total += share * weaponApplication(weapon, input);
  }
  return Math.max(0, Math.min(1, total));
}

// What the estimate reads off a scene entity: signature (else radius, as the
// server's turret code falls back), speed (its velocity vector).
function targetFacts(shooter, target) {
  const dx = finite(target && target.position && target.position.x) - finite(shooter && shooter.position && shooter.position.x);
  const dy = finite(target && target.position && target.position.y) - finite(shooter && shooter.position && shooter.position.y);
  const dz = finite(target && target.position && target.position.z) - finite(shooter && shooter.position && shooter.position.z);
  const center = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const velocity = (target && target.velocity) || {};
  return {
    distance: Math.max(0, center - finite(shooter && shooter.radius) - finite(target && target.radius)),
    signature: finite(target && target.signatureRadius) > 0 ? finite(target.signatureRadius) : Math.max(1, finite(target && target.radius, 1)),
    speed: Math.sqrt(finite(velocity.x) ** 2 + finite(velocity.y) ** 2 + finite(velocity.z) ** 2),
  };
}

module.exports = {
  MIN_TRACKING_DISTANCE_METERS,
  TRANSVERSAL_FRACTION,
  estimateApplication,
  profileFromSnapshots,
  reachOf,
  targetFacts,
  weaponFromSnapshot,
};
