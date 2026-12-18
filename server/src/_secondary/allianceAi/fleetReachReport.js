"use strict";

// What does this fit actually reach?
//
// `validateDoctrine` proves a fit is legal and never that it is the fit you
// meant, and for a fleet-context hull the number that decides what it *does* is
// written nowhere on the doctrine: fleetMovementDoctrine reads the role off the
// fitted guns, so a charge swap can move a whole fleet from the back line into
// the melee without a single test going red. The Rokh sniper is the standing
// example -- 425mm Railgun II has 51.8 km of base optimal, Antimatter L halves
// it, and the fit clears the 30 km sniper threshold on falloff rather than on
// optimal.
//
// Two sessions in a row lost several turns to "why do these two fleets stage
// 22.8 km apart", each answering it by building a throwaway probe and deleting
// it. This is that probe, kept, with one front end and one guard:
//
//   server/scripts/reportDoctrineReach.js       prints the table
//   server/tests/npcDoctrineFitIntegrity.test.js  fails when a role flips
//
// It needs a *spawned* hull rather than a doctrine, and that is not an
// oversight: reach comes off the dogma of a fitted module with its charge in
// it, applied through the pilot's skills and the hull's own bonuses, none of
// which exists until the ship is on a scene.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const getNpcWeaponModules = (...args) => engine.npcEquipment.getNpcWeaponModules(...args);
const buildNpcWeaponModuleSnapshot = (...args) => engine.npcEquipment.buildNpcWeaponModuleSnapshot(...args);
const estimateNpcWeaponEffectiveRange = (...args) => engine.npcEquipment.estimateNpcWeaponEffectiveRange(...args);
const resolveItemByTypeID = (...args) => engine.itemTypeRegistry.resolveItemByTypeID(...args);
const {
  resolveFleetRole,
  resolveFleetStation,
  resolveFleetSpread,
  medianWeaponRangeMeters,
  SNIPER_RANGE_THRESHOLD_METERS,
} = require(path.join(__dirname, "./fleetMovementDoctrine"));

function toFinite(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function nameOfType(typeID) {
  const record = resolveItemByTypeID(Math.trunc(Number(typeID) || 0));
  return (record && record.name) || null;
}

// One fitted weapon, with the two halves of a turret's reach kept apart. The
// split is the whole point: a fit can clear the sniper threshold on
// optimal + falloff while its optimal sits well inside brawler range, and that
// difference is what the doctrine's classification hides.
function describeWeapon(entity, moduleItem) {
  const snapshot = buildNpcWeaponModuleSnapshot(entity, moduleItem);
  const typeID = Math.trunc(Number(moduleItem && moduleItem.typeID) || 0);
  return {
    typeID,
    name: nameOfType(typeID),
    family: (snapshot && snapshot.family) || null,
    optimalMeters: toFinite(snapshot && snapshot.optimalRange),
    falloffMeters: toFinite(snapshot && snapshot.falloff),
    approxRangeMeters: toFinite(snapshot && snapshot.approxRange),
    // The number fleetMovementDoctrine classifies on: optimal + falloff for a
    // turret, approximate range for a missile.
    reachMeters: toFinite(estimateNpcWeaponEffectiveRange(entity, moduleItem)),
  };
}

/**
 * Everything the fleet movement doctrine will decide about one spawned hull,
 * plus the numbers it decided from.
 *
 * `marginMeters` is signed distance from the sniper threshold: positive means
 * the fit reads as a sniper and by how much, negative means brawler. A margin
 * of a few hundred metres is a fit one ammo change away from re-roling.
 */
function describeEntityReach(entity, behaviorProfile = {}) {
  const weapons = getNpcWeaponModules(entity).map(
    (moduleItem) => describeWeapon(entity, moduleItem),
  );
  const medianReachMeters = medianWeaponRangeMeters(entity);
  const role = resolveFleetRole(entity, behaviorProfile);
  const spread = resolveFleetSpread(entity, behaviorProfile, {});
  const hullTypeID = Math.trunc(Number(entity && entity.typeID) || 0);
  return {
    itemID: Math.trunc(Number(entity && entity.itemID) || 0),
    hullTypeID,
    hullName: nameOfType(hullTypeID),
    weapons,
    weaponCount: weapons.length,
    medianReachMeters,
    maxReachMeters: weapons.length > 0
      ? Math.max(...weapons.map((weapon) => weapon.reachMeters))
      : 0,
    role,
    station: resolveFleetStation(entity, behaviorProfile),
    bandMinMeters: spread.bandMinMeters,
    bandMaxMeters: spread.bandMaxMeters,
    orbitDistanceMeters: spread.orbitDistanceMeters,
    sniperThresholdMeters: SNIPER_RANGE_THRESHOLD_METERS,
    // Logi and tackle are decided by what the hull carries -- remote reps, a
    // point on a light hull -- rather than by range, so a margin would read as
    // a claim about guns the classification never consulted.
    marginMeters: role === "logi" || role === "tackle"
      ? null
      : medianReachMeters - SNIPER_RANGE_THRESHOLD_METERS,
  };
}

function formatKm(meters) {
  return `${(toFinite(meters) / 1000).toFixed(1)} km`;
}

/**
 * One report as a line for a terminal. Kept here rather than in the script so
 * the test can put the same string in an assertion message -- a failure that
 * says which numbers produced it costs one read instead of a re-run.
 */
function formatReachLine(report) {
  const margin = report.marginMeters === null
    ? "n/a"
    : `${report.marginMeters >= 0 ? "+" : ""}${formatKm(report.marginMeters)}`;
  const optimal = report.weapons.length > 0
    ? formatKm(report.weapons[0].optimalMeters)
    : "-";
  return [
    (report.hullName || `type ${report.hullTypeID}`).padEnd(14),
    report.role.padEnd(8),
    `reach ${formatKm(report.medianReachMeters).padStart(9)}`,
    `optimal ${optimal.padStart(9)}`,
    `margin ${margin.padStart(10)}`,
    `band ${formatKm(report.bandMinMeters)}-${formatKm(report.bandMaxMeters)}`,
  ].join("  ");
}

module.exports = {
  describeEntityReach,
  describeWeapon,
  formatReachLine,
  formatKm,
};
