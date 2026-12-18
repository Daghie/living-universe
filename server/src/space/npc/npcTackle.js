"use strict";

// What a tackler is, how close it sits, and in what order it holds a hull down.
//
// One copy of the numbers the alliance fleet doctrine already used
// (fleetMovementDoctrine's tackle band), so an ambient guard, escort or raider
// wing's tackler and an alliance fleet's tackler orbit by the same rule: inside
// the *shortest* tackle module it carries, because a hull with a scram and a web
// wants to be inside both, and an orbit chosen for a 20 km disruptor holds
// nothing down with a 7.5 km scram.
//
// The tackle rules themselves (EVE University, internal-docs STUDY-tackling, owner
// decision 28 Oct 2026): burn in with the prop mod, orbit -- never follow at
// zero -- at about 0.7 of that reach, point first, then web, then guns. An MWD
// is cut once inside the orbit band (it is dead under a scram anyway); an
// afterburner stays lit for transversal.

const path = require("path");

// Lazy: the order and claim rules below are pure, and the protection combat
// that reads them is tested without the dogma layer (or a game store) loaded.
let equipmentModule = null;
let fittingStateModule = null;
const equipmentLib = () => equipmentModule ||= require(path.join(__dirname, "./npcEquipment"));
const isModuleOnline = (item) => (fittingStateModule ||=
  require(path.join(__dirname, "../../services/fitting/liveFittingState"))).isModuleOnline(item);

const POINT_FAMILIES = Object.freeze(new Set(["warpScrambler", "warpDisruptor"]));
const TACKLE_MODULE_FAMILIES = Object.freeze(new Set([
  "warpScrambler",
  "warpDisruptor",
  "stasisWebifier",
]));
const TACKLER_ORBIT_FRACTION = 0.7;
const MIN_TACKLER_ORBIT_METERS = 500;

const familyOf = (definition) => String(definition && definition.family || "");
const isPointDefinition = (definition) => POINT_FAMILIES.has(familyOf(definition));
const isWebDefinition = (definition) => familyOf(definition) === "stasisWebifier";
const isTackleDefinition = (definition) => TACKLE_MODULE_FAMILIES.has(familyOf(definition));

// An LU pirate's point counts only when it is really fitted and online: actors
// fly the stock their corporation issued, and a stripped or offline point is no
// point (same rule as the engagement range and the hostile lane).
function fittedAndOnline(entity, moduleItem) {
  const itemID = Number(moduleItem && moduleItem.itemID) || 0;
  return itemID > 0 && Array.isArray(entity && entity.fittedItems) &&
    entity.fittedItems.some((item) => Number(item.itemID) === itemID && isModuleOnline(item));
}

function countsAsTackle(entity, entry) {
  if (!entry || !isTackleDefinition(entry.definition)) return false;
  if (entity && entity.livingUniversePirate === true && isPointDefinition(entry.definition)) {
    return fittedAndOnline(entity, entry.moduleItem);
  }
  return true;
}

function tackleModules(entity) {
  if (!entity) return [];
  return equipmentLib().getNpcHostileModules(entity).filter((entry) => countsAsTackle(entity, entry));
}

function pointModules(entity) {
  return tackleModules(entity).filter((entry) => isPointDefinition(entry.definition));
}

function hasPoint(entity) {
  return pointModules(entity).length > 0;
}

/** The shortest reach among the hull's tackle modules, or 0 when it carries none. */
function tackleEnvelopeMeters(entity) {
  const ranges = tackleModules(entity)
    .map(({ moduleItem }) => Math.max(
      0,
      Number(equipmentLib().estimateNpcHostileEffectiveRange(entity, moduleItem)) || 0,
    ))
    .filter((range) => range > 0);
  return ranges.length > 0 ? Math.min(...ranges) : 0;
}

/** Where a tackler orbits its target, or 0 when the fit cannot tackle. */
function tacklerOrbitMeters(entity) {
  const envelope = tackleEnvelopeMeters(entity);
  return envelope > 0
    ? Math.max(MIN_TACKLER_ORBIT_METERS, Math.round(envelope * TACKLER_ORBIT_FRACTION))
    : 0;
}

// Point first, web second, everything else after: the order a tackler lands
// its modules in. Stable inside a rank, so fit order still breaks ties.
function hostileModuleRank(definition) {
  if (isPointDefinition(definition)) return 0;
  if (isWebDefinition(definition)) return 1;
  return 2;
}

function orderHostileModules(modules) {
  return (Array.isArray(modules) ? modules : [])
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => (
      hostileModuleRank(left.entry && left.entry.definition) -
        hostileModuleRank(right.entry && right.entry.definition) ||
      left.index - right.index
    ))
    .map(({ entry }) => entry);
}

// Is one of this hull's points cycling on that target right now?
function isPointHeld(entity, targetID, effectOf) {
  const id = Number(targetID) || 0;
  if (!entity || id <= 0) return false;
  return pointModules(entity).some(({ moduleItem }) => {
    const effect = effectOf(entity, moduleItem && moduleItem.itemID);
    return Boolean(effect) && Number(effect.targetID) === id;
  });
}

// The hulls flying as tacklers this think. Set by the behaviour loop, read by
// the module lanes, so "hold the web and the guns until the point is on" needs
// no extra argument through the lane table. A WeakSet: a despawned hull's entry
// goes with it.
const activeTacklers = new WeakSet();
function setActiveTackler(entity, active) {
  if (!entity || typeof entity !== "object") return;
  if (active) activeTacklers.add(entity);
  else activeTacklers.delete(entity);
}
function isActiveTackler(entity) {
  return Boolean(entity && typeof entity === "object" && activeTacklers.has(entity));
}

// The hull its wing named as its tackler (livingWingTackler stamps it at spawn).
function isWingTackler(entity) {
  return Boolean(entity && entity.npcWingTackler === true);
}

module.exports = {
  POINT_FAMILIES,
  TACKLE_MODULE_FAMILIES,
  TACKLER_ORBIT_FRACTION,
  MIN_TACKLER_ORBIT_METERS,
  isPointDefinition,
  isWebDefinition,
  isTackleDefinition,
  tackleModules,
  pointModules,
  hasPoint,
  tackleEnvelopeMeters,
  tacklerOrbitMeters,
  hostileModuleRank,
  orderHostileModules,
  isPointHeld,
  setActiveTackler,
  isActiveTackler,
  isWingTackler,
};
