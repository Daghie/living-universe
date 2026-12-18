"use strict";

// Fleet movement doctrine: what job a hull does, read off its fit.
//
// Effort 1 of the fleet-movement roadmap gives every fleet-context NPC one of
// three geometric roles. The role derives from the fitted equipment --
// generalising the capital doctrine's weapon-derived preferred range -- so the
// doctrine author who changes the guns changes the behaviour. An authored
// `fleetRole` on the behavior profile is the escape hatch for intent the fit
// cannot express (bait, ewar standoff), and anything that is not one of the
// three roles is ignored rather than trusted.
//
// Where each role then *flies* is not here. Snipers hold slots in
// fleetBattleLine.js and brawlers fight in fleetBrawlerWings.js; the anchor
// election and the arrival fan that used to live in this file went with the
// first design, which built the fleet's geometry out of one hull's position.
// The band and plane spread below survived it -- it is what keeps the melee a
// melee instead of a shell.
//
// The role answers *what a hull is for*. `station` answers *how it fights*, and
// there are two answers rather than three: a sniper or a logi holds a slot in
// the line, and **every** brawler takes its wing's banded orbit, whatever it
// weighs.
//
// Heavy brawlers briefly flew a "van" instead -- a second, much closer battle
// line -- because eight Abaddons told to orbit one Raven flew down a single
// wire, arrived nose-on and ground there. That was the engine's straight-line
// close arriving still boosted, not the orbit being wrong for the hull, and it
// is fixed where it belongs: the approach is fanned per hull, and
// allianceFcFleet's `repositionPropRanges` now cuts a heavy hull's drive far
// enough out that it coasts into its orbit instead of ploughing through it. So
// the van is gone and a battleship brawls like every other brawler.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const getNpcWeaponModules = (...args) => engine.npcEquipment.getNpcWeaponModules(...args);
const estimateNpcWeaponEffectiveRange = (...args) => engine.npcEquipment.estimateNpcWeaponEffectiveRange(...args);
const getNpcAssistanceModules = (...args) => engine.npcEquipment.getNpcAssistanceModules(...args);
const getNpcHostileModules = (...args) => engine.npcEquipment.getNpcHostileModules(...args);

const FLEET_ROLES = Object.freeze(["brawler", "sniper", "logi", "tackle"]);

// What makes a tackler, and why it is two questions rather than one.
//
// "Carries a point" alone would re-role half the tree: a scram in a spare mid
// is common on hulls that have no business leaving the ball, and tackle is a
// *movement* role -- a tackler abandons the formation to chase one enemy down.
// A battleship cannot do that and should not try. So the hull has to be light
// enough to catch something, and the fit has to carry the thing that holds it.
//
// The modules are the point/scram/web families the hostile lane already names,
// so a fit that gains a web gains the role without anything here being edited.
const TACKLE_HULL_GROUP_IDS = Object.freeze(new Set([
  25,   // Frigate
  324,  // Assault Frigate
  830,  // Covert Ops
  831,  // Interceptor
  893,  // Electronic Attack Ship
  1527, // Logistics Frigate -- reps win first, so this only matters if it has none
]));

const TACKLE_MODULE_FAMILIES = Object.freeze(new Set([
  "warpScrambler",
  "warpDisruptor",
  "stasisWebifier",
]));

// Where a hull fights, which is not the same question as what it is for.
//
//   line    a slot in the fleet's main battle line -- snipers and logi
//   melee   a banded orbit on its wing's own target -- every brawler
//   tackle  a scram-range orbit on the one enemy this hull claimed
const FLEET_STATIONS = Object.freeze(["line", "melee", "tackle"]);

// Which station each role fights from. Tackle is the reason this is a table
// rather than "brawler or not": it is a movement role of its own, and a
// tackler that took the melee would orbit whatever its wing shoots instead of
// the enemy it claimed and is supposed to be holding down.
const STATION_BY_ROLE = Object.freeze({
  brawler: "melee",
  tackle: "tackle",
  sniper: "line",
  logi: "line",
});

// The line between "fights in falloff" and "holds a back line". Large blasters
// reach under twenty kilometres with everything in falloff; large railguns
// hold several times that. Median fitted weapon range against this constant is
// the whole classification.
const SNIPER_RANGE_THRESHOLD_METERS = 30_000;

function normalizeRole(value) {
  const role = String(value || "").trim().toLowerCase();
  return FLEET_ROLES.includes(role) ? role : null;
}

function isTackleHull(entity) {
  return TACKLE_HULL_GROUP_IDS.has(Math.trunc(Number(entity && entity.groupID) || 0));
}

function hasTackleModule(entity) {
  return getNpcHostileModules(entity).some(({ definition }) => (
    TACKLE_MODULE_FAMILIES.has(String(definition && definition.family || ""))
  ));
}

function medianWeaponRangeMeters(entity) {
  const ranges = getNpcWeaponModules(entity)
    .map((moduleItem) => Math.max(
      0,
      Number(estimateNpcWeaponEffectiveRange(entity, moduleItem)) || 0,
    ))
    .filter((range) => range > 0)
    .sort((left, right) => left - right);
  if (ranges.length <= 0) {
    return 0;
  }
  return ranges[Math.floor(ranges.length / 2)];
}

// Role bands as fractions of the hull's own weapon (or rep) envelope. One
// shared shell becomes a thick band: each hull draws its radius inside the
// band from a per-hull seed, so the spread is deterministic per hull and
// distinct across a batch without any pairwise force.
// A tackler's band is tight and low on purpose. The whole job is being inside
// point range when the claim tries to leave, and there is no reason to spread
// a tackler out toward the edge of it: the spread only has to stop two
// tacklers on neighbouring claims flying the same shell.
const ROLE_BAND_FRACTIONS = Object.freeze({
  brawler: Object.freeze({ min: 0.45, max: 0.95 }),
  sniper: Object.freeze({ min: 0.85, max: 1.0 }),
  logi: Object.freeze({ min: 0.6, max: 0.85 }),
  tackle: Object.freeze({ min: 0.5, max: 0.8 }),
});
const DEFAULT_ENVELOPE_METERS = 10_000;
const GOLDEN_ANGLE_RADIANS = Math.PI * (3 - Math.sqrt(5));

// splitmix32: a stable integer hash to [0, 1). The seed is spawn batchIndex
// when the hull came from a batch, else its itemID -- either way the same hull
// asks the same question and gets the same answer every think.
function hashToUnit(seed, streamSalt) {
  let h = (Math.trunc(seed) ^ Math.imul(streamSalt, 0x9E3779B9)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x21F0AAAD) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x735A2D97) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  return h / 4_294_967_296;
}

function weaponEnvelopeMeters(entity) {
  const ranges = getNpcWeaponModules(entity)
    .map((moduleItem) => Math.max(
      0,
      Number(estimateNpcWeaponEffectiveRange(entity, moduleItem)) || 0,
    ))
    .filter((range) => range > 0);
  return ranges.length > 0 ? Math.max(...ranges) : DEFAULT_ENVELOPE_METERS;
}

// A tackler bands off its point, not its guns, and off the *shortest* reach it
// carries rather than the longest: a hull with a scram and a web wants to be
// inside both, and an orbit chosen for a 24 km disruptor holds nothing down
// with a 9 km scram.
//
// The reach itself is engine.npcTackle's, the one copy the ambient wings'
// tacklers orbit by too (owner, 28 Oct 2026).
function tackleEnvelopeMeters(entity) {
  return engine.npcTackle.tackleEnvelopeMeters(entity) || DEFAULT_ENVELOPE_METERS;
}

function resolveSpreadSeed(entity, seedInfo) {
  const batchIndex = Math.trunc(Number(seedInfo && seedInfo.batchIndex) || 0);
  const batchTotal = Math.trunc(Number(seedInfo && seedInfo.batchTotal) || 0);
  if (batchIndex > 0) {
    return { seed: batchIndex, batchIndex, batchTotal: Math.max(batchTotal, batchIndex) };
  }
  return { seed: Math.trunc(Number(entity && entity.itemID) || 0), batchIndex: 0, batchTotal: 0 };
}

// Orbit planes must be *well* separated, not merely different: the Carbon
// path's itemID-low-bits decorrelation still leaves most of a batch orbiting
// in near-shared planes. A batch gets spherical-Fibonacci axes over the upper
// hemisphere -- guaranteed spacing for the batch size -- and a hull with no
// batch gets a hashed axis, which is separation by statistics only.
function resolveOrbitPlaneNormal(seedState) {
  let z;
  let azimuth;
  if (seedState.batchIndex > 0) {
    z = (seedState.batchIndex - 0.5) / seedState.batchTotal;
    azimuth = seedState.batchIndex * GOLDEN_ANGLE_RADIANS;
  } else {
    z = 0.1 + (0.8 * hashToUnit(seedState.seed, 3));
    azimuth = 2 * Math.PI * hashToUnit(seedState.seed, 4);
  }
  const ring = Math.sqrt(Math.max(0, 1 - (z ** 2)));
  return {
    x: ring * Math.cos(azimuth),
    y: ring * Math.sin(azimuth),
    z,
  };
}

/**
 * Where this hull fights, which follows from the role alone: a brawler takes
 * the melee and everything else holds a slot in the line. The hull does not get
 * a vote -- it used to, and the answer it gave (heavy hulls fly a line instead)
 * was solving an approach problem in the wrong place.
 */
function resolveFleetStation(entity, behaviorProfile = {}) {
  return stationForRole(resolveFleetRole(entity, behaviorProfile));
}

/**
 * The station a role fights from, for callers that already hold the role and
 * have no entity to re-derive it from -- the supervisor reads it off its
 * cached roster every pass.
 */
function stationForRole(role) {
  return STATION_BY_ROLE[String(role || "")] || "line";
}

function resolveFleetSpread(entity, behaviorProfile = {}, seedInfo = {}) {
  const role = resolveFleetRole(entity, behaviorProfile);
  const band = ROLE_BAND_FRACTIONS[role];
  const envelope = role === "tackle"
    ? tackleEnvelopeMeters(entity)
    : weaponEnvelopeMeters(entity);
  const seedState = resolveSpreadSeed(entity, seedInfo);
  const bandFraction = band.min +
    ((band.max - band.min) * hashToUnit(seedState.seed, 1));
  const orbitDirection = seedState.batchIndex > 0
    ? (seedState.batchIndex % 2 === 0 ? 1 : -1)
    : (hashToUnit(seedState.seed, 2) < 0.5 ? -1 : 1);
  return {
    role,
    station: resolveFleetStation(entity, behaviorProfile),
    orbitDistanceMeters: Math.round(envelope * bandFraction),
    // The assigned band rides the plan so the harness can measure adherence
    // against it instead of re-deriving it.
    bandMinMeters: Math.floor(envelope * band.min),
    bandMaxMeters: Math.ceil(envelope * band.max),
    orbitPlaneNormal: resolveOrbitPlaneNormal(seedState),
    orbitDirection,
  };
}

function resolveFleetRole(entity, behaviorProfile = {}) {
  const overrideRole = normalizeRole(behaviorProfile && behaviorProfile.fleetRole);
  if (overrideRole) {
    return overrideRole;
  }
  // Remote reps are the job, whatever else the hull carries.
  if (getNpcAssistanceModules(entity).length > 0) {
    return "logi";
  }
  if (isTackleHull(entity) && hasTackleModule(entity)) {
    return "tackle";
  }
  return medianWeaponRangeMeters(entity) >= SNIPER_RANGE_THRESHOLD_METERS
    ? "sniper"
    : "brawler";
}

// The one entry point a movement caller wires in. The doctrine activates only
// for ships in a fleet-formation context: belt rats, ambient traffic and
// dungeon spawns never set the flag, so their behaviour cannot change by
// accident -- an absent, empty or merely truthy context answers null.
function resolveFleetMovementPlan(entity, behaviorProfile = {}, seedInfo = {}, context = null) {
  if (!context || context.fleetFormation !== true) {
    return null;
  }
  return resolveFleetSpread(entity, behaviorProfile, seedInfo);
}

module.exports = {
  resolveFleetRole,
  resolveFleetStation,
  stationForRole,
  resolveFleetSpread,
  resolveFleetMovementPlan,
  // The classification's two halves, exported so nothing has to restate them.
  // fleetReachReport reports the median against the threshold, and the doctrine
  // sweep asserts the margin -- both were hand-rolled in throwaway probes
  // before this, which is how a re-charged fit could re-role a whole fleet
  // with every test still green.
  medianWeaponRangeMeters,
  SNIPER_RANGE_THRESHOLD_METERS,
  FLEET_ROLES,
  FLEET_STATIONS,
};
