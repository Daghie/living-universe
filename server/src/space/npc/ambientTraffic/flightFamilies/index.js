"use strict";

// Flight-family registry.
//
// A flight family is one kind of Living Universe traffic: shuttles, haulers,
// convoys, police patrols, mining wings, pirate gangs. Everything that used to
// be an if-chain on the family string in livingUniverseRuntime.js lives here as
// data on a descriptor.
//
// To add a family, drop one file in ./families/. It is discovered the way
// _secondary services are, so no core file needs editing. The runtime asks the
// registry; it never asks "which family is this" itself.
//
// Crew roles are a different axis and live in ./roles.js — a family says what a
// flight is for, a role says what one ship in it does.
//
// Two orderings are load-bearing and therefore explicit rather than implied by
// file order:
//
//   planOrder  - the order shares are computed in. Families that consume what
//                earlier families reserved (freight uses the remaining budget)
//                must come after them.
//   emitOrder  - the order templates are emitted in, which fixes the flight and
//                actor ID sequence. Changing it renumbers the whole population.

const path = require("path");

const {
  DEFAULTS,
  loadDescriptors,
} = require(path.join(__dirname, "./descriptors"));
const {
  LIVING_UNIVERSE_GROUPS,
} = require(path.join(__dirname, "../ambientTrafficNpcCatalog"));
const {
  GROUP_KEYS,
} = require(path.join(__dirname, "../../governance/regionalTrafficDoctrineCatalog"));
const {
  SKILL_TIERS,
} = require(path.join(__dirname, "../../governance/roleTaxonomy"));
const {
  allocateTierTargets,
  readSkillTierWeights,
} = require(path.join(__dirname, "../../governance/pilotTierDistribution"));

const REQUIRED_FIELDS = Object.freeze([
  "key",
  "planOrder",
  "emitOrder",
  "shipsPerFlight",
  "planShips",
  "assignment",
]);

const registry = new Map();

function fail(message) {
  throw new Error(`Flight family registration failed: ${message}`);
}

function validateBands(descriptor, bands, label) {
  for (const band of bands) {
    if (!band || typeof band.group !== "string" || !LIVING_UNIVERSE_GROUPS[band.group]) {
      fail(`"${descriptor.key}" ${label} references unknown spawn group "${band && band.group}"`);
    }
    // Every band says which of the four rungs it is, because a fleet a reader is
    // looking at is either first-rung work or it is not, and a band with no rung
    // would draw on the map as a fleet with no strength at all.
    if (!Number.isInteger(band.rung) || band.rung < 1 || band.rung > SKILL_TIERS.length) {
      fail(`"${descriptor.key}" ${label} "${band.group}" must declare a rung from 1 to ${SKILL_TIERS.length}`);
    }
  }
}

function validate(descriptor) {
  if (!descriptor || typeof descriptor !== "object") fail("descriptor is not an object");
  for (const field of REQUIRED_FIELDS) {
    if (descriptor[field] === undefined || descriptor[field] === null) {
      fail(`"${descriptor.key || "?"}" is missing required field "${field}"`);
    }
  }
  if (typeof descriptor.planShips !== "function") {
    fail(`"${descriptor.key}" planShips must be a function`);
  }
  // A family spreads its flights across spawn groups one of two ways and never
  // both: percentile `bands`, or a four-rung `tiers` ladder dealt on the pilot
  // tier weights. Declaring both would leave two tables claiming the same
  // decision, with no way to read off which one the world actually used.
  if (Boolean(descriptor.bands) === Boolean(descriptor.tiers)) {
    fail(`"${descriptor.key}" must declare exactly one of "bands" or "tiers"`);
  }
  if (descriptor.bands !== undefined) {
    if (!Array.isArray(descriptor.bands) || descriptor.bands.length <= 0) {
      fail(`"${descriptor.key}" needs at least one spawn-group band`);
    }
    validateBands(descriptor, descriptor.bands, "band");
    if (descriptor.bands[descriptor.bands.length - 1].upTo !== undefined) {
      fail(`"${descriptor.key}" last band must be the catch-all (no upTo)`);
    }
  }
  if (descriptor.tiers !== undefined) {
    for (const tier of SKILL_TIERS) {
      const group = descriptor.tiers[tier];
      if (typeof group !== "string" || !LIVING_UNIVERSE_GROUPS[group]) {
        fail(`"${descriptor.key}" tier "${tier}" references unknown spawn group "${group}"`);
      }
    }
    // Reserved bands are lines of work rather than rungs -- ice, low-security
    // ore -- so they come off the top of the family before the ladder is dealt.
    // Every one of them carries an `upTo`; the ladder is the catch-all.
    for (const band of descriptor.reservedBands || []) {
      if (!Number.isFinite(band && band.upTo)) {
        fail(`"${descriptor.key}" reserved band must declare an upTo percentile`);
      }
    }
    validateBands(descriptor, descriptor.reservedBands || [], "reserved band");
  } else if (descriptor.reservedBands !== undefined) {
    fail(`"${descriptor.key}" declares reservedBands without a tier ladder`);
  }
  if (descriptor.routePool !== undefined && typeof descriptor.routePool !== "function") {
    fail(`"${descriptor.key}" routePool must be a function when present`);
  }
  // The roaming contest has exactly two sides, and the pairing algorithm in the runtime is
  // built on that. This used to be checked in getRoamingSides(), which runs inside the tick:
  // a second family claiming a side registered cleanly and then threw every 100 ms, where
  // space/runtime.js catches it and downgrades the dead tick to one log.warn. Reject it here
  // instead, at registration, where the throw reaches whoever wrote the descriptor.
  if (descriptor.roams === true) {
    const side = descriptor.roamingSide;
    if (side !== "aggressor" && side !== "responder") {
      fail(`"${descriptor.key}" roams but declares no valid roamingSide`);
    }
    for (const family of registry.values()) {
      if (family.roams === true && family.roamingSide === side) {
        fail(`"${descriptor.key}" and "${family.key}" both claim the ${side} roaming side`);
      }
    }
  }
  if (registry.has(descriptor.key)) fail(`"${descriptor.key}" is already registered`);
}

function registerFlightFamily(descriptor) {
  // Discovery first, so "already registered" and the roaming-side claim are checked against
  // the whole registry however early the caller arrives. Re-entrant: ensureDiscovered() sets
  // its flag before it registers anything.
  ensureDiscovered();
  validate(descriptor);
  registry.set(descriptor.key, Object.freeze({ ...DEFAULTS, ...descriptor }));
  return registry.get(descriptor.key);
}

let discovered = false;

function ensureDiscovered() {
  if (discovered) return;
  discovered = true;
  // Discovery and the defaults live in ./descriptors.js, which requires nothing
  // but fs and path -- see the header there. This file adds the validation and
  // the two orderings. Sorted so a broken descriptor always fails in the same
  // place; the orderings that matter are declared on the descriptors.
  for (const descriptor of loadDescriptors()) {
    registerFlightFamily(descriptor);
  }
}

function getFamily(key) {
  ensureDiscovered();
  return registry.get(String(key || "")) || null;
}

function hasFamily(key) {
  return getFamily(key) !== null;
}

// Emission order. This fixes living_flight_NNNN / living_actor_NNNN numbering.
function listFamilies() {
  ensureDiscovered();
  return [...registry.values()].sort((left, right) => left.emitOrder - right.emitOrder);
}

// Computation order, for the share interlock.
function listFamiliesForPlanning() {
  ensureDiscovered();
  return [...registry.values()].sort((left, right) => left.planOrder - right.planOrder);
}

// Quantise a share to a whole number of ships, the way the hand-tuned
// population arithmetic always has: floor to a multiple of `quantum`.
function quantiseShips(target, fraction, quantum) {
  return Math.floor((target * fraction) / quantum) * quantum;
}

// Build the population templates for a target ship count.
//
// Each family reports how many ships it wants; the context carries what earlier
// families already reserved. Ordinary freight uses what is left, rounded down
// to whole fleets. The result is emitted in emitOrder.
function buildPopulationTemplates(target) {
  const planned = new Map();
  let reservedShips = 0;
  for (const family of listFamiliesForPlanning()) {
    const ships = Math.max(0, Math.trunc(family.planShips(target, {
      reservedShips,
      flightsOf: (key) => {
        const row = planned.get(key);
        return row ? row.count : 0;
      },
      shipsOf: (key) => {
        const row = planned.get(key);
        return row ? row.ships : 0;
      },
      quantiseShips,
    })));
    const count = Math.floor(ships / family.shipsPerFlight);
    planned.set(family.key, { count, ships: count * family.shipsPerFlight });
    reservedShips += count * family.shipsPerFlight;
  }
  return listFamilies().map((family) => ({
    family: family.key,
    count: planned.get(family.key).count,
    size: family.shipsPerFlight,
  }));
}

function percentileOf(index, total) {
  return total > 0 ? ((index + 0.5) / total) * 100 : 0;
}

// How many of a family's flights the reserved bands take off the top. Those
// bands are a percentile prefix, so this is the first index whose percentile
// clears the last of them: ((i + 0.5) / total) * 100 > upTo.
function reservedPrefix(family, total) {
  const bands = family.reservedBands || [];
  if (bands.length <= 0 || total <= 0) return 0;
  const upTo = bands[bands.length - 1].upTo;
  return Math.min(total, Math.max(0, Math.floor((total * upTo) / 100 + 0.5)));
}

// The tier a whole flight is dealt, on the same four weights its pilots are.
//
// Empty for a family with no ladder, and for a flight the reserved bands
// claimed -- an ice wing or a low-security ore wing is a different line of work
// rather than a rung, and neither has four hulls to climb.
//
// The deal is `allocateTierTargets` over the ladder's flights, greenest first,
// which is the same largest-remainder rounding the pilots get. A family of three
// flights therefore gets one of each of the three greenest tiers rather than
// three specialists, for the reason `pilotTierDistribution` gives: a population
// too small to fill every tier should come out green, not elite.
function chooseFlightTier(familyKey, index, total) {
  const family = getFamily(familyKey);
  if (!family) fail(`"${familyKey}" is not registered`);
  if (!family.tiers) return "";
  const count = Math.max(0, Math.trunc(total) || 0);
  const reserved = reservedPrefix(family, count);
  const position = Math.trunc(index) - reserved;
  const ladderTotal = count - reserved;
  if (position < 0 || ladderTotal <= 0) return "";
  const targets = allocateTierTargets(ladderTotal, readSkillTierWeights());
  let ceiling = 0;
  for (const tier of SKILL_TIERS) {
    ceiling += targets[tier];
    if (position < ceiling) return tier;
  }
  return SKILL_TIERS[SKILL_TIERS.length - 1];
}

// Percentile band -> spawn group. The percentile is the flight's position
// within its own family, which is what spreads a family across equipment tiers.
// A family with a tier ladder answers off the ladder instead, after its reserved
// bands have taken their share.
function chooseBandGroup(familyKey, index, total) {
  const family = getFamily(familyKey);
  if (!family) fail(`"${familyKey}" is not registered`);
  const percentile = percentileOf(index, total);
  if (family.tiers) {
    for (const band of family.reservedBands || []) {
      if (percentile <= band.upTo) return LIVING_UNIVERSE_GROUPS[band.group];
    }
    const tier = chooseFlightTier(familyKey, index, total);
    return LIVING_UNIVERSE_GROUPS[family.tiers[tier] || family.tiers[SKILL_TIERS[0]]];
  }
  for (const band of family.bands) {
    if (band.upTo === undefined || percentile <= band.upTo) {
      return LIVING_UNIVERSE_GROUPS[band.group];
    }
  }
  return LIVING_UNIVERSE_GROUPS[family.bands[family.bands.length - 1].group];
}

// How strong a fleet is, as one of four rungs, given the spawn group it was
// dealt. 0 for a group the family does not own.
//
// This is a fact about the *fleet* and not about its pilots. The two are the
// same thing on a laddered family -- a Venture wing is crewed by rookies -- but
// nowhere else: a Charon trunk wing has no ladder and is still obviously not
// first-rung work, and reading a rung off the best pilot in it, which is what
// the monitor used to draw, called a rookie hauler wing elite the moment one
// specialist was posted to it.
//
// Read off the group rather than off `chooseFlightTier`'s index arithmetic, so
// a flight already minted can be asked what it is without replaying the deal
// that produced it.
function flightRung(familyKey, groupID) {
  const family = getFamily(familyKey);
  if (!family || !groupID) return 0;
  for (const band of [...(family.bands || []), ...(family.reservedBands || [])]) {
    if (LIVING_UNIVERSE_GROUPS[band.group] === groupID) return band.rung;
  }
  if (family.tiers) {
    const rung = SKILL_TIERS.findIndex((tier) => LIVING_UNIVERSE_GROUPS[family.tiers[tier]] === groupID);
    if (rung >= 0) return rung + 1;
  }
  return 0;
}

function getRegionalGroupKey(familyKey, legacyGroupID, route, adapters = {}) {
  const family = getFamily(familyKey);
  if (!family) return null;
  return family.regionalGroupKey({
    legacyGroupID,
    route,
    groups: LIVING_UNIVERSE_GROUPS,
    keys: GROUP_KEYS,
    ...adapters,
  });
}

function chooseRoutePool(familyKey, context) {
  const family = getFamily(familyKey);
  if (!family || typeof family.routePool !== "function") return null;
  return family.routePool(context);
}

// Roaming hostility is symmetric: two families fight if either names the other.
function areFamiliesHostile(leftKey, rightKey) {
  const left = getFamily(leftKey);
  const right = getFamily(rightKey);
  if (!left || !right) return false;
  return left.hostileTo.includes(right.key) || right.hostileTo.includes(left.key);
}

function listRoamingFamilies() {
  return listFamilies().filter((family) => family.roams === true);
}

// The roaming conflict is a two-sided contest: one family goes looking for
// trouble, one goes looking for them. This runs inside the tick, so it only
// reads the registry — a third roaming family, or a second claim on one side,
// was refused at registration by validate().
function getRoamingSides() {
  const bySide = { aggressor: null, responder: null };
  for (const family of listRoamingFamilies()) {
    bySide[family.roamingSide] = family;
  }
  return bySide;
}

module.exports = {
  registerFlightFamily,
  getFamily,
  hasFamily,
  listFamilies,
  listFamiliesForPlanning,
  listRoamingFamilies,
  getRoamingSides,
  buildPopulationTemplates,
  chooseBandGroup,
  chooseFlightTier,
  flightRung,
  getRegionalGroupKey,
  chooseRoutePool,
  areFamiliesHostile,
  quantiseShips,
  LIVING_UNIVERSE_GROUPS,
  GROUP_KEYS,
};
