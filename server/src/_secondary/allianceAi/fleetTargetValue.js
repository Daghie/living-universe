"use strict";

// What a hull is worth as the object of somebody's attention.
//
// Two roles have to choose between friendlies or enemies every pass and can
// only act on a handful of them: a tackler holds down one hull, a logi holds
// its reps on one hull. Both were choosing by geometry alone -- deal order for
// tackle, raw damage ratio for logi -- and both spent that scarce attention on
// whatever happened to be in front of them. Two tacklers pinning the enemy's
// tacklers is four frigates busy and nothing achieved; a logi wing nursing a
// scratched tackle frigate while a battleship burns is the same mistake with
// the reps.
//
// So the question "which of these hulls matters most" is answered once, here,
// off the fleet role the doctrine already derived. Role is all that is needed
// for it: in every composition on the grid the role *is* the hull weight --
// tackle is a frigate, logi a cruiser, the line battleships and cruisers -- so
// a second per-hull class lookup would buy nothing and cost a dogma read per
// candidate per pass.
//
// Commanders sit above every line role. A fleet that loses its commander loses
// its call, its flagship slot and its anchor for a pass, and the election that
// replaces it takes the toughest hull out of the line. Only the friendly side
// ever asks -- the enemy commander is protected from being called at all until
// it is the last hull standing.
//
// The role AI spec on the roadmap is the design authority.

// Higher is worth more attention. The gaps are even on purpose: this is an
// ordering first, and the weights below are derived from it rather than tuned
// separately, so a role cannot end up ranked one way for tackle and the other
// way for reps.
const ROLE_VALUE = Object.freeze({
  commander: 5,
  logi: 4,
  sniper: 3,
  brawler: 2,
  tackle: 1,
});

// What a hull with no role reads as. The same default fleetRoster uses, so a
// fleet that has not engaged yet and has no roster values its hulls as line
// hulls rather than as nothing.
const DEFAULT_ROLE = "brawler";

const MAX_ROLE_VALUE = Math.max(...Object.values(ROLE_VALUE));

// The roles nobody spends scarce attention on while anything else is on the
// grid. Tackle only: a tackler carries almost no damage and almost no tank, so
// pinning one neither saves a friendly nor kills an enemy any faster. Shooting
// them is one hunter line fleet's job (allianceFcFleet tackleHunted, #9), not everyone's.
const LOW_VALUE_ROLES = Object.freeze(new Set(["tackle"]));

function toEntityID(value) {
  const id = Math.trunc(Number(value) || 0);
  return id > 0 ? id : 0;
}

function roleValueOf(role) {
  const key = String(role || "");
  return Object.hasOwn(ROLE_VALUE, key) ? ROLE_VALUE[key] : ROLE_VALUE[DEFAULT_ROLE];
}

/**
 * Is this a hull to leave alone while there is anything else to work on?
 */
function isLowValueRole(role) {
  return LOW_VALUE_ROLES.has(String(role || ""));
}

/**
 * The same hulls, most valuable first.
 *
 * Ties break on the lower entity ID, and that is load-bearing rather than
 * tidy: every tackler in a fleet computes the whole assignment itself and
 * reads its own claim out of it, so two tacklers handed the same hulls in
 * different sweep orders have to reach the same list.
 */
function orderByValue(entityIDs = [], roleFor = () => DEFAULT_ROLE) {
  return [...new Set(
    (Array.isArray(entityIDs) ? entityIDs : []).map(toEntityID).filter(Boolean),
  )].sort((left, right) => (
    roleValueOf(roleFor(right)) - roleValueOf(roleFor(left)) || left - right
  ));
}

/**
 * The role's value as a 0-to-1 multiplier, for callers that already have a
 * number of their own to scale -- a logi's need ratio, and nothing else so far.
 *
 * A multiplier rather than a tier, because a tier would have logi ignore a
 * frigate three seconds from death while a battleship took its first scratch.
 * At these weights a tackle frigate has to be five times as badly hurt as a
 * commander to out-rank it, which is roughly the trade a player fleet makes.
 */
function valueWeightOf(role) {
  return roleValueOf(role) / MAX_ROLE_VALUE;
}

module.exports = {
  ROLE_VALUE,
  DEFAULT_ROLE,
  LOW_VALUE_ROLES,
  roleValueOf,
  isLowValueRole,
  orderByValue,
  valueWeightOf,
};
