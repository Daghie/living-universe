"use strict";

// WHERE A HULL HOLDS AGAINST THE THING IT IS SHOOTING, READ OFF THE FIT.
//
// Orbit distance used to be authored: a number on the behaviour profile, or a
// spawn-time override beside it. `npc_brawler` orbits 1,750 m, living pirates
// 4,000 m, encounter attackers 7,500 m -- and a hull carrying 90 km rails flew
// the same 4,000 m as the Daredevil next to it, because nothing in the movement
// path had ever asked what the guns reach.
//
// Two places in the tree already derived a range from the fit and neither could
// be reached from here: `capitalNpcDoctrine.resolveWeaponMetrics`, and
// `_secondary/allianceAi/fleetMovementDoctrine`, which only answers for hulls in
// a fleet-formation context. This is the same idea for every other combat NPC.
//
// THE RULE IS A MINIMUM, NOT AN AVERAGE. A hull holds at the shortest reach in
// the arsenal it is actually going to cycle, so that everything it carries is in
// range at once: pick the median and the short half of the fit never fires; pick
// the longest and a scrambler two slots down does nothing all fight. That is
// deliberately opinionated about mixed fits -- a battleship with 90 km guns and
// a 6 km neut comes in to use the neut.
//
// For the EWAR half, falloff is in the figure because that is what the exported
// estimator returns -- and for webs, points and scrams, the modules that decide
// this number in practice, falloff is zero and the figure is the optimal exactly.

const path = require("path");

const equipment = require(path.join(__dirname, "./npcEquipment"));
const pirateHuntEquipment = require(path.join(__dirname, "./pirateHuntEquipment"));

// Inside the band rather than on its edge. An orbit sitting exactly on a
// module's maximum spends half of every lap outside it, because the orbit the
// engine flies is a radius the hull oscillates around rather than a wire.
const ENGAGEMENT_BAND_FRACTION = 0.75;

// A hull cannot usefully hold closer than this, and an orbit radius under it
// reads to the movement code as "already there".
const MIN_ENGAGEMENT_RANGE_METERS = 500;

const toFiniteNumber = (value, fallback = 0) =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

// OPTIMAL PLUS HALF OF FALLOFF, WHICH IS NOT THE SAME AS EITHER.
//
// `estimateNpcWeaponEffectiveRange` answers optimal + full falloff, which is the
// furthest a shot still lands at all -- too far to hold, because at the falloff
// edge a turret hits for about a sixth of its damage. Optimal alone is worse in
// the other direction and it is worse for exactly the hulls that matter: a short
// autocannon is a falloff weapon, `angel_raider` reads 600 m of optimal against
// 5 km of authored orbit, and banding off 600 m parks a frigate inside its own
// hull radius. Half of falloff is the usual "still hitting properly" figure and
// it behaves for both families.
//
// A missile has neither. Its approximate range is a hard flight ceiling.
function weaponEngagementRangeMeters(entity, moduleItem) {
  // #505: the same skills the shots use (a governed LU pilot's own map).
  const skillMap = equipment.resolveNpcWeaponSkillMap(entity);
  const snapshot = equipment.buildNpcWeaponModuleSnapshot(entity, moduleItem, skillMap ? { skillMap } : {});
  if (!snapshot) {
    return 0;
  }
  const optimal = Math.max(0, toFiniteNumber(snapshot.optimalRange, 0));
  const falloff = Math.max(0, toFiniteNumber(snapshot.falloff, 0));
  if (optimal > 0 || falloff > 0) {
    return optimal + (falloff * 0.5);
  }
  return Math.max(0, toFiniteNumber(snapshot.approxRange, 0));
}

// A living pirate does not activate a point it only has as a hull attribute
// (`npcModuleLanes` refuses it), so one must not pull its orbit in either. Every
// other hostile module counts, fitted or synthetic: webs, neuts, tracking
// disruptors, dampeners, painters and jammers are all tools the hull will cycle.
function countsTowardEngagementRange(entity, entry) {
  if (!entity || !entry) {
    return false;
  }
  if (!pirateHuntEquipment.isPoint(entry.definition)) {
    return true;
  }
  return entity.livingUniversePirate !== true || pirateHuntEquipment.fittedPoint(entity, entry);
}

function measureEngagementRange(entity) {
  let weaponOptimalMeters = 0;
  for (const moduleItem of equipment.getNpcWeaponModules(entity)) {
    const range = weaponEngagementRangeMeters(entity, moduleItem);
    if (range > 0 && (weaponOptimalMeters <= 0 || range < weaponOptimalMeters)) {
      weaponOptimalMeters = range;
    }
  }
  let utilityRangeMeters = 0;
  for (const entry of equipment.getNpcHostileModules(entity)) {
    if (!countsTowardEngagementRange(entity, entry)) {
      continue;
    }
    const range = Math.max(
      0,
      toFiniteNumber(equipment.estimateNpcHostileEffectiveRange(entity, entry.moduleItem), 0),
    );
    if (range > 0 && (utilityRangeMeters <= 0 || range < utilityRangeMeters)) {
      utilityRangeMeters = range;
    }
  }
  const candidates = [weaponOptimalMeters, utilityRangeMeters].filter((range) => range > 0);
  if (candidates.length <= 0) {
    // No guns and no tools with a resolvable range. A logistics hull or a rat
    // whose dogma did not answer; the caller keeps whatever it was going to use.
    return {
      rangeMeters: 0,
      weaponOptimalMeters,
      utilityRangeMeters,
      limitedBy: null,
    };
  }
  const limitMeters = Math.min(...candidates);
  const limitedBy = utilityRangeMeters > 0 && utilityRangeMeters === limitMeters
    ? "utility"
    : "weapon";
  return {
    rangeMeters: Math.max(
      MIN_ENGAGEMENT_RANGE_METERS,
      Math.min(limitMeters, Math.round(limitMeters * ENGAGEMENT_BAND_FRACTION)),
    ),
    weaponOptimalMeters,
    utilityRangeMeters,
    limitedBy,
  };
}

// One integer over the map's size, skill ids and levels: a few dozen entries, no allocation,
// cheaper than serialising the map on every think.
function skillMapFingerprint(skillMap) {
  if (!(skillMap instanceof Map)) return 0;
  let hash = skillMap.size | 0;
  for (const [typeID, skill] of skillMap) {
    hash = Math.imul(hash ^ (typeID | 0), 16777619);
    hash = Math.imul(hash ^ ((skill && skill.effectiveSkillLevel) | 0), 16777619);
    hash = Math.imul(hash ^ ((skill && skill.trainedSkillLevel) | 0), 16777619);
    hash = Math.imul(hash ^ ((skill && skill.skillLevel) | 0), 16777619);
  }
  return hash;
}

// CACHED ON THE HULL, KEYED ON THE FIT.
//
// Measuring walks every weapon through the full dogma graph, which is the
// expensive half of a think; this runs once per hull per think and a fit changes
// approximately never. The key is the weapon-bank cache's own signature --
// module IDs, types, slots, online state and loaded charges -- so a reload, a
// module going offline or a swapped gun all invalidate it, and nothing else has
// to remember to. `npcEquipmentRangeCache` sits beside `_npcWeaponBankCache` on
// the entity and dies with it.
function resolveNpcEngagementRange(entity) {
  if (!entity) {
    return null;
  }
  const signature = equipment.buildNpcWeaponBankCacheSignature(entity);
  // #505: the skills are part of the measurement now, so a replaced skill map must miss.
  // PR #739 (V0nCleef): training also changes the same map IN PLACE (skillMap.set), so the
  // reference alone leaves a stale band; the cheap level fingerprint catches that.
  const skillMap = equipment.resolveNpcWeaponSkillMap(entity);
  const skillLevels = skillMapFingerprint(skillMap);
  const cached = entity._npcEngagementRangeCache;
  if (cached && cached.signature === signature && cached.skillMap === skillMap && cached.skillLevels === skillLevels) {
    return cached.measurement;
  }
  const measurement = measureEngagementRange(entity);
  if (typeof entity === "object") {
    entity._npcEngagementRangeCache = { signature, skillMap, skillLevels, measurement };
  }
  return measurement;
}

/**
 * The orbit distance this hull should hold, or 0 when the fit cannot answer.
 */
function resolveNpcEngagementRangeMeters(entity) {
  const measurement = resolveNpcEngagementRange(entity);
  return measurement ? measurement.rangeMeters : 0;
}

/**
 * Rewrite a movement directive to the fit-derived distance.
 *
 * Refused outright when the caller named a distance itself: a player's `orbit
 * 30km` order and the capital doctrine's own weapon-derived range are both
 * decisions that have already been made, and this is the default underneath
 * them, not an override on top.
 */
function applyEngagementRange(entity, directive, options = {}) {
  if (!directive || options.explicitRange === true) {
    return directive;
  }
  // combat-w2 (C4): a living fighter flies the plan its ROLE gives it (fightRoles.rangePlan, off the same fit range): a
  // long-range fit keeps its distance (follow at that range), a short-range one orbits at 0.75 x its range, a heavy
  // holds range and never orbits. Same exclusions as below (named range, fleeing / holding hulls).
  const fightPlan = options.fightPlan;
  if (fightPlan && fightPlan.distanceMeters > 0) {
    const planMode = String(directive.movementMode || "").trim();
    if (!planMode || planMode === "orbit" || planMode === "keepRange") {
      return fightPlan.mode === "follow"
        ? { ...directive, movementMode: "follow", followRangeMeters: fightPlan.distanceMeters,
          orbitDistanceMeters: fightPlan.distanceMeters }
        : { ...directive, movementMode: "orbit", orbitDistanceMeters: fightPlan.distanceMeters };
    }
    return directive;
  }
  const mode = String(directive.movementMode || "").trim();
  // Orbit and keep-at-range are the two modes that hold a distance. A hull
  // fleeing, holding position or flying to a point is not choosing a band.
  if (mode && mode !== "orbit" && mode !== "keepRange") {
    return directive;
  }
  const rangeMeters = resolveNpcEngagementRangeMeters(entity);
  if (rangeMeters <= 0) {
    return directive;
  }
  // `orbitDistanceMeters` only. `followRangeMeters` rides the same directive but
  // `syncNpcMovement` reads it in the `follow` branch alone, which this function
  // has already returned from -- the orbit branch's own keep-at-range close uses
  // the orbit radius. Writing it here would be a number nothing reads.
  return { ...directive, movementMode: mode || "orbit", orbitDistanceMeters: rangeMeters };
}

module.exports = {
  applyEngagementRange,
  resolveNpcEngagementRange,
  resolveNpcEngagementRangeMeters,
  ENGAGEMENT_BAND_FRACTION,
  MIN_ENGAGEMENT_RANGE_METERS,
};
