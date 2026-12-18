"use strict";

// One side's hulls sorted into their fleet roles -- the single derivation the
// live supervisor and the harness both read.
//
// The split used to exist twice: `allianceFcFleet.ensureRoster` for the fleet
// on the grid, `fleetDoctrineOrders.rosterFor` for the same fight staged in the
// profiler. Two copies is the wrong number when the second one exists to
// *measure* the first -- they agreed by inspection only, and the harness's copy
// is what the spacing report reads, so a role the two disagreed about would be
// measured under the wrong heading with every test in both suites green.
//
// It takes entity IDs and a callback rather than a scene, so it holds no
// opinion about where a hull's movement plan comes from. The supervisor's is
// cached on the fleet and seeded off the spawn slot, because re-deriving a
// role every 1.5 s pass spends tick budget on a question whose answer cannot
// change; the harness's is derived per run from the hull's place in an
// itemID-ordered list, so a staged fight compares behaviour and not dice.
// Both ask the same `resolveFleetMovementPlan`; only the seed differs.

const path = require("path");

const wings = require(path.join(__dirname, "fleetBrawlerWings"));
const { FLEET_ROLES } = require(path.join(__dirname, "fleetMovementDoctrine"));

// What a hull is when the roster cannot say. It is also what `rosterRole`
// answers before a fleet has engaged and has no roster yet, so the two agree
// without either of them restating it.
const DEFAULT_ROLE = "brawler";

function toID(value) {
  return Math.trunc(Number(value) || 0);
}

// A hull's place within its own role's set, fixed here and never re-dealt. A
// death leaves a gap rather than re-numbering the survivors, which would send
// every one of them to a new address at once.
function slotIndex(entityIDs) {
  return Object.fromEntries(entityIDs.map((entityID, index) => [entityID, index]));
}

/**
 * Sort one side's hulls into their roles, with each hull's slot and wing fixed.
 *
 * `planFor(entityID, index, total)` answers the hull's fleet movement plan, or
 * null for a hull that has none -- one that died between the caller's live
 * sweep and this call, or one the doctrine declined. Those are left out of the
 * roster entirely rather than defaulted into the melee: a hull with no plan has
 * no band to fly and no slot to hold, and a line slot handed to a wreck is a
 * gap the survivors cannot close.
 *
 * `index` and `total` are the hull's place in the caller's list and the length
 * of it, which is what a per-run seed is built from. A caller whose plans are
 * seeded some other way ignores both.
 *
 * Buckets are keyed off the doctrine's own `FLEET_ROLES`, so a role added there
 * gets a bucket here with no edit. The three named arrays are aliases onto
 * those same arrays and stay because they are what both callers read.
 */
function buildFleetRoster(entityIDs = [], planFor = () => null) {
  const candidates = (Array.isArray(entityIDs) ? entityIDs : [])
    .map(toID)
    .filter((entityID) => entityID > 0);

  const idsByRole = Object.fromEntries(FLEET_ROLES.map((role) => [role, []]));
  const roleByEntityID = {};
  const plans = new Map();
  const memberIDs = [];

  candidates.forEach((entityID, index) => {
    const plan = planFor(entityID, index, candidates.length);
    if (!plan) return;
    const role = Object.hasOwn(idsByRole, plan.role) ? plan.role : DEFAULT_ROLE;
    memberIDs.push(entityID);
    plans.set(entityID, plan);
    roleByEntityID[entityID] = role;
    idsByRole[role].push(entityID);
  });

  const wingPlan = wings.assignWings(idsByRole.brawler);
  return {
    // The hulls that got a role, in the caller's own order. Not the same list
    // the caller passed in when something in it had no plan.
    memberIDs,
    plans,
    // The role held once. Nothing downstream re-derives it from slot-map
    // membership, which is how "which hull is a sniper" came to have two
    // answers that were only ever equal by construction.
    roleByEntityID,
    idsByRole,
    sniperIDs: idsByRole.sniper,
    brawlerIDs: idsByRole.brawler,
    logiIDs: idsByRole.logi,
    tackleIDs: idsByRole.tackle,
    lineSlots: slotIndex(idsByRole.sniper),
    logiSlots: slotIndex(idsByRole.logi),
    wings: wingPlan.wings,
    wingIndexByEntityID: wingPlan.wingIndexByEntityID,
  };
}

/**
 * What a hull is for, from a roster that may not exist yet. A fleet that has
 * not engaged has no roster, and every hull in it reads as the default.
 */
function rosterRoleOf(roster, entityID) {
  if (!roster || !roster.roleByEntityID) return DEFAULT_ROLE;
  return roster.roleByEntityID[toID(entityID)] || DEFAULT_ROLE;
}

module.exports = {
  buildFleetRoster,
  rosterRoleOf,
  DEFAULT_ROLE,
};
