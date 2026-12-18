"use strict";

// WHO SHOOTS FIRST, AND WHERE.
//
// Three postures, and every NPC hull in space holds exactly one of them. The
// doctrine they encode is one sentence each:
//
//   predator   attacks a player on sight, but only outside empire law, and
//              hunts one that runs. High security space is the one place it
//              will not open on a player it has no quarrel with.
//   responder  police and escorts. Never opens. Answers a player who shot it
//              or shot something it was protecting, and nothing else -- a bad
//              reputation is not a crime and does not earn a volley.
//   bystander  everything else. Answers whoever is shooting it, while flying
//              away from them as hard as it can.
//
// This file is the whole vocabulary. It holds no scene, no entity graph and no
// runtime state at all -- the security bands moved out to `space/securityBands`,
// a leaf shared with the corridor map, the territory maps and the conflict
// tables -- so it can be read straight in a test. The three places that act on
// it are:
//
//   npcBehaviorLoop.isLivingPlayerTargetWithoutHostility  the admission check
//   livingUniverseRuntime.adoptSpawnedFlight              stamps the posture
//   livingUniverseRuntime.syncHostilityPostures           arms by posture
//
// A hull with no posture stamped and no armed-responder role reads as `null`,
// which every caller treats as "this policy has no opinion" and falls through
// to the legacy behaviour. Belt rats, dungeon rats, drifters, alliance war
// fleets and hired escorts are all in that group deliberately: they are
// spawned into a fight that already has rules, and the rules here are about
// the ambient population a player flies through.

const path = require("path");

const securityBands = require(path.join(__dirname, "../securityBands"));
const roleTaxonomy = require(path.join(__dirname, "./governance/roleTaxonomy"));

const POSTURE = Object.freeze({
  PREDATOR: "predator",
  RESPONDER: "responder",
  BYSTANDER: "bystander",
});

const POSTURE_VALUES = Object.freeze(Object.values(POSTURE));

// The bands, the 0.45 line and the null-is-not-nullsec rule all live in
// `space/securityBands`, a leaf whose only dependency is world data, so this file and the
// twenty other places that used to restate them share one answer. Re-exported here because
// this is the name the engagement callers already reach for.
const {
  SECURITY_BAND, HIGHSEC_MINIMUM_SECURITY, NULLSEC_MAXIMUM_SECURITY,
  classifySecurityStatus, getSecurityBand, isLawfulSpace, isHuntingGround,
} = securityBands;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function normalizePosture(posture) {
  const normalized = String(posture === undefined || posture === null ? "" : posture)
    .trim()
    .toLowerCase();
  return POSTURE_VALUES.includes(normalized) ? normalized : null;
}

/**
 * Which posture a hull holds, or null when this policy has no opinion about it.
 *
 * The stamp on the entity wins outright -- it is written once at spawn from the
 * flight family and the actor's role, and it is the only thing that can tell a
 * pirate gang apart from a freight convoy after the fact. The role fallback
 * below exists for hulls that predate the stamp (a saved runtime state reloaded
 * across a deploy) and for the two roles whose whole definition is the posture.
 */
function resolvePosture(entity) {
  const stamped = normalizePosture(entity && entity.npcEngagementPosture);
  if (stamped) {
    return stamped;
  }
  const role = entity && entity.npcRole;
  if (role && roleTaxonomy.isArmedResponder(role)) {
    return POSTURE.RESPONDER;
  }
  return null;
}

/**
 * Which system a hull is standing in, from whichever of the three records
 * carries it. The controller is the fallback rather than the source because a
 * hull that has jumped has a fresh entity and a controller that may not have
 * been re-registered yet.
 */
function resolveEntitySystemID(entity, controller = null) {
  return toPositiveInt(
    entity && entity.systemID,
    toPositiveInt(
      entity && entity.solarSystemID,
      toPositiveInt(controller && controller.systemID, 0),
    ),
  );
}

/**
 * May a hull holding `posture` open on a player it is not already fighting?
 *
 * `hostility` is the caller's window onto factionHostilityRuntime, passed in
 * rather than imported so this stays a pure function of its arguments:
 *
 *   aggressionHostile  the player's aggression timer against this faction is
 *                      running -- they shot this faction inside the window
 *   standingHostile    the player's standing with this faction is below the
 *                      shoot-on-sight floor
 *
 * Returns true to ADMIT the player as a target.
 */
function admitsUnprovokedPlayerTarget(posture, systemID, hostility = {}) {
  const aggressionHostile = hostility.aggressionHostile === true;
  const standingHostile = hostility.standingHostile === true;

  switch (normalizePosture(posture)) {
    case POSTURE.PREDATOR:
      // Outside empire law a pirate needs no reason. Inside it, it is held to
      // the same bar as everyone else -- which is what keeps a Guristas gang
      // parked on a highsec gate from opening on the first hauler pilot to
      // undock past it.
      return isHuntingGround(systemID) || aggressionHostile || standingHostile;
    case POSTURE.RESPONDER:
    case POSTURE.BYSTANDER:
      // Deliberately not standingHostile. A police wing that opens on a player
      // for their reputation is a police wing that opens on a player who has
      // done nothing in front of it, and neither a patrol nor a freighter gets
      // to start a fight in this doctrine. The aggression timer is set by
      // npcService.noteNpcIncomingAggression, so it covers both halves of the
      // rule: the player shot ME, or the player shot one of MINE.
      return aggressionHostile;
    default:
      // No posture: legacy behaviour, which is the union of both sources.
      return aggressionHostile || standingHostile;
  }
}

// THE POSTURE, AS BEHAVIOUR OVERRIDES.
//
// A living flight spawns fully passive: `autoActivateWeapons: false`, no aggro,
// no target preference. Promotion by the hostility machinery only makes the
// controller THINK — these are what make it act. They lived in two files as
// declared mirrors of each other (livingUniverseRuntime.syncHostilityPostures
// and npcService.promoteLivingFlightRetaliation), each with a comment naming the
// other, which is exactly the arrangement that goes quietly out of step.
//
// Pirates are not in this table. They are armed at adoption with their own wide
// hunting posture, and handing them a 50 km self-defence one on promotion would
// be a downgrade dressed as a fix.
const RESPONDER_PROMOTION_OVERRIDES = Object.freeze({
  autoAggro: true,
  autoActivateWeapons: true,
  autoAggroTargetClasses: ["player"],
  targetPreference: "nearestPlayer",
  movementMode: "orbit",
  orbitDistanceMeters: 9_000,
  followRangeMeters: 6_000,
  aggressionRangeMeters: 150_000,
  returnToHomeWhenIdle: false,
});

// Narrower than the responder posture on purpose, and it runs.
//
// `movementMode: "flee"` is the whole of the third doctrine: the guns and the
// EWAR are live exactly as they are for a responder — being unable to shoot back
// was the most visible defect in the 2026-09-03 play-test and is not being
// reintroduced — but the hull flies away from whatever it is shooting at and
// warps off once it has held that line long enough to align. See the flee block
// in npcBehaviorLoop for the two halves.
//
// The aggression range stays short. A freighter that notices a frigate 150 km
// off and starts running from it is a freighter that never completes a delivery.
const BYSTANDER_PROMOTION_OVERRIDES = Object.freeze({
  autoAggro: true,
  autoActivateWeapons: true,
  autoAggroTargetClasses: ["player"],
  targetPreference: "nearestPlayer",
  movementMode: "flee",
  orbitDistanceMeters: 7_000,
  followRangeMeters: 5_000,
  aggressionRangeMeters: 50_000,
  returnToHomeWhenIdle: false,
});

// Matches the passive non-pirate spawn posture, restored on demotion. The disarm
// has to cover exactly what the arm covered, or one gate camp leaves a
// permanently armed population behind it.
const PASSIVE_OVERRIDES = Object.freeze({
  autoAggro: false,
  autoActivateWeapons: false,
  targetPreference: "none",
  returnToHomeWhenIdle: false,
  idleAnchorOrbit: false,
  movementMode: "orbit",
});

/**
 * The overrides a hull takes when the hostility machinery promotes it. A fresh
 * object every call: setBehaviorOverrides stores what it is given.
 */
function getPromotionOverrides(entity) {
  if (resolvePosture(entity) === POSTURE.RESPONDER) return { ...RESPONDER_PROMOTION_OVERRIDES };
  // A hauler or miner under fire runs and does not shoot back (owner rule, 28 Oct 2026):
  // a hull that fires earns a weapons timer, and that timer would forbid the gate jump or
  // the dock that is its whole escape. Other bystanders keep the guns-on posture above.
  return RUN_WITHOUT_RETURNING_FIRE.has(String(entity && entity.npcRole || ""))
    ? { ...BYSTANDER_PROMOTION_OVERRIDES, autoActivateWeapons: false }
    : { ...BYSTANDER_PROMOTION_OVERRIDES };
}

/**
 * combat-w1 (C1 'leave'): a fighter that decided to leave runs without returning fire - a hull that fires earns a
 * weapons timer, and that timer would forbid the dock that is its way out. Same run as a promoted hauler.
 */
function getLeaveOverrides() {
  return { ...BYSTANDER_PROMOTION_OVERRIDES, autoActivateWeapons: false };
}

/**
 * Roles whose flight layer owns the escape: gate, station, celestial (livingFlightEscape). Every
 * worker role (owner Idea 3, 29 Oct 2026): the shuttle, courier, mining support and salvager hulls
 * stop taking the 10,000,000 km bystander warp too. The fighter roles (police, escort, combat,
 * pirate) stay out: they fight. A hauler-family flight also carries market_operator and manufacturer hulls
 * (ROLE_OPERATING_FAMILY), and a miner flight ice miners: all worker hulls of an escaping flight (live E5 x3 on ddc60ea6, 1 Nov 2026).
 */
const RUN_WITHOUT_RETURNING_FIRE = new Set(["hauler", "market_operator", "manufacturer", "miner", "ice_miner", "shuttle",
  "courier", "mining_support", "salvager"]);

/** Does the flight layer, not the ship, decide where this hull flees to? */
function fleesByFlight(entity) {
  // combatEscape: a fighter whose flight is running a fighterEscape plan (combat-w1); runtime flag, never saved.
  return Boolean(entity && entity.livingUniverseFlightID) &&
    (RUN_WITHOUT_RETURNING_FIRE.has(String(entity.npcRole || "")) || entity.combatEscape === true);
}

/**
 * IPL + CPL + LU Logic (1 Nov 2026, live E4/E5): while the flight's escape flies this hull (livingFlightEscape for workers,
 * fighterEscape for a leaving fighter, each renewing a short scene-time lease, flightEscapeUntilMs), the behaviour loop
 * gives it no movement at all; with no lease (mining, a normal trip, a fight) the loop moves it as before. A shot wakes the hull
 * (nativeCombat), and its think used to stop it / run it away every tick, cancelling the flight's align, warp and burn.
 */
function flightOwnsMovement(entity, nowMs, scene = null) {
  return luHullInWarp(entity, scene) || flightIsFlyingHull(entity, nowMs) ||
    (fleesByFlight(entity) && Number(entity.flightEscapeUntilMs) > Number(nowMs));
}

/**
 * h3 (live 233906, 2 Nov 2026): an armed LU hull (nativeCombat) with no target stopped itself on every think, which cancelled the warp
 * its flight had just ordered: a help wave stayed at the entry gate for ever, with no log line. A warp order waits in the scene's
 * movement queue until the next Destiny tick (EveJS 261028.1; it set WARP + pendingWarp at the request before), and a Stop queued
 * after it would cancel it, so the queued order counts, as does the align in mode WARP. A scrambled hull still does not warp: the scene tick refuses the start. Other NPCs
 * are unchanged; they fly their own warps. Between the warp plan and its orders, and on a short leg, the flight flies the hull
 * without any warp flag: flightTravelUntilMs, a short scene-time lease the flight renews only when the combat pin is not holding it,
 * so a pinned hull goes back to the loop. Locks and modules stay with the loop either way.
 */
function flightIsFlyingHull(entity, nowMs) {
  return Boolean(entity && entity.livingUniverseFlightID) && Number(entity.flightTravelUntilMs) > Number(nowMs);
}

function luHullInWarp(entity, scene = null) {
  return Boolean(entity && entity.livingUniverseFlightID) && (String(entity.mode || "").toUpperCase() === "WARP" ||
    Boolean(entity.sessionlessWarpIngress) ||
    (Boolean(scene) && typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity)));
}

/** The dormant posture, restored on demotion. */
function getPassiveOverrides() {
  return { ...PASSIVE_OVERRIDES };
}

/** Does this posture run rather than trade? */
function fleesWhenThreatened(posture) {
  return normalizePosture(posture) === POSTURE.BYSTANDER;
}

/** Does this posture chase a target that warps off, or jump a gate after one? */
function huntsFleeingTargets(posture) {
  return normalizePosture(posture) === POSTURE.PREDATOR;
}

module.exports = {
  POSTURE,
  POSTURE_VALUES,
  SECURITY_BAND,
  getSecurityBand,
  isLawfulSpace,
  isHuntingGround,
  normalizePosture,
  resolvePosture,
  resolveEntitySystemID,
  admitsUnprovokedPlayerTarget,
  getPromotionOverrides,
  getPassiveOverrides,
  getLeaveOverrides,
  fleesWhenThreatened,
  fleesByFlight,
  flightOwnsMovement,
  // b20-flee-drones: the traffic drone launcher reads the same worker set (LUR syncFlightDroneEngagement).
  RUN_WITHOUT_RETURNING_FIRE,
  huntsFleeingTargets,
  __testing: {
    classifySecurityStatus,
    HIGHSEC_MINIMUM_SECURITY,
    NULLSEC_MAXIMUM_SECURITY,
  },
};
