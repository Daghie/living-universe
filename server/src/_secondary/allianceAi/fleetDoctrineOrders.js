"use strict";

// Doctrine-shaped orders for a harness fight.
//
// The movement-lane harness stages its fleet-vs-fleet fight by poking
// controller target fields -- no orders, no doctrine, which is exactly what
// the baseline run should measure. The after-run needs the same fight flown
// the way the alliance FC fleet flies it: snipers holding slots in a battle
// line, every brawler orbiting its wing's target at its own banded radius.
// This plans those orders as pure data -- scene and plan in, orders out -- so
// the shape is testable without a runtime; the harness maps them onto
// npcService.issueManualOrder.
//
// It takes the whole two-sided plan rather than one side at a time, because
// the line's address is a function of *both* fleets' centroids and the
// shorter fleet's range. That symmetry is the doctrine's central idea, and a
// one-side-at-a-time planner cannot express it.

const path = require("path");

const battleLine = require(path.join(__dirname, "./fleetBattleLine"));
const wings = require(path.join(__dirname, "./fleetBrawlerWings"));
const { buildFleetRoster } = require(path.join(__dirname, "./fleetRoster"));
const { resolveFleetMovementPlan } = require(
  path.join(__dirname, "./fleetMovementDoctrine"),
);

// What the harness's hulls are assumed to reach when nothing readable comes
// off their fits. The live supervisor derives this per fleet; the harness's
// scene is a stress rig whose hulls are not always fitted, and a separation of
// zero would stack both lines on the midpoint.
const HARNESS_ENGAGEMENT_RANGE_METERS = 30_000;

function toID(value) {
  return Math.trunc(Number(value) || 0);
}

function getEntity(scene, entityID) {
  return scene && scene.getEntityByID ? scene.getEntityByID(entityID) : null;
}

function centroidOf(scene, entityIDs) {
  let x = 0;
  let y = 0;
  let z = 0;
  let count = 0;
  for (const entityID of entityIDs) {
    const entity = getEntity(scene, entityID);
    if (!entity || !entity.position) continue;
    x += Number(entity.position.x) || 0;
    y += Number(entity.position.y) || 0;
    z += Number(entity.position.z) || 0;
    count += 1;
  }
  return count > 0 ? { x: x / count, y: y / count, z: z / count } : null;
}

// One side's hulls sorted into roles, with each hull's slot fixed by its place
// in the member list. That list is itemID-ordered (planFleetVersusFleet), so
// the slot is stable across runs and the fight compares behaviour, not dice.
//
// The sort is `fleetRoster`'s, which is the same one the live supervisor's
// `ensureRoster` runs. It used to be a second copy here, which is the wrong
// place for one: the harness exists to measure the supervisor, so a role the
// two classified differently would be reported under the wrong heading with
// both suites green. Only the seed is the harness's own -- a per-run batch
// index off the member list, where the supervisor keeps the hull's spawn slot.
function rosterFor(scene, side, resolveBehaviorProfile) {
  return buildFleetRoster(
    side && Array.isArray(side.memberIDs) ? side.memberIDs : [],
    (entityID, index, total) => {
      const entity = getEntity(scene, entityID);
      if (!entity) return null;
      return resolveFleetMovementPlan(
        entity,
        resolveBehaviorProfile(entityID) || {},
        { batchIndex: index + 1, batchTotal: total },
        { fleetFormation: true },
      );
    },
  );
}

/**
 * Plan both sides' orders for one harness fight.
 *
 * `plan` is what `planFleetVersusFleet` returns. `options.allowWeapons`
 * defaults on -- the live shape -- and the harness turns it off: its baseline
 * priming never fires a shot, and a doctrine run that kills its own called
 * target measures deaths, not movement.
 */
function planDoctrineFightOrders(scene, plan, resolveBehaviorProfile = () => ({}), options = {}) {
  const allowWeapons = options.allowWeapons !== false;
  const nowMs = Number(options.nowMs) || 0;
  const sides = (plan && Array.isArray(plan.sides) ? plan.sides : []).slice(0, 2);
  if (sides.length < 2) {
    return { sides: [], orders: [] };
  }

  const rosters = sides.map((side) => rosterFor(scene, side, resolveBehaviorProfile));
  const fallbackCentroid = (index) => (
    (sides[index].arrival && sides[index].arrival.targetPosition) || { x: 0, y: 0, z: 0 }
  );
  const centroids = rosters.map((roster, index) => (
    centroidOf(scene, roster.sniperIDs.length > 0 ? roster.sniperIDs : roster.memberIDs) ||
    fallbackCentroid(index)
  ));
  const separationMeters = battleLine.resolveSeparationMeters(
    HARNESS_ENGAGEMENT_RANGE_METERS,
    HARNESS_ENGAGEMENT_RANGE_METERS,
  );
  const midpoint = battleLine.resolveMidpoint(centroids[0], centroids[1]);

  const orders = [];
  const described = sides.map((side, index) => {
    const roster = rosters[index];
    const lineCenter = battleLine.resolveLineCenter(midpoint, centroids[index], separationMeters);
    const enemyCenter = battleLine.resolveLineCenter(
      midpoint,
      centroids[1 - index],
      separationMeters,
    );
    const shared = { lineCenter, enemyCenter, separationMeters, nowMs };
    const linePlan = battleLine.planBattleLine({
      ...shared,
      count: Math.max(1, roster.sniperIDs.length),
    });
    const logiPlan = roster.logiIDs.length > 0
      ? battleLine.planBattleLine({ ...shared, count: roster.logiIDs.length })
      : null;
    const trailingDepthMeters = battleLine.resolveTrailingDepthMeters(
      linePlan,
      battleLine.LOGI_RANK_DEPTH_METERS,
    );

    const enemyRoster = rosters[1 - index];
    const wingTargets = wings.resolveWingTargets(scene, roster.wings, {
      brawlerIDs: enemyRoster.brawlerIDs,
      lineIDs: [...enemyRoster.sniperIDs, ...enemyRoster.logiIDs],
      commanderID: toID(side.calledTargetID),
    });

    roster.sniperIDs.forEach((entityID, slot) => {
      orders.push({
        entityID,
        role: "sniper",
        order: stationOrder(
          toID(side.calledTargetID),
          battleLine.resolveLineStation(linePlan, slot),
          separationMeters,
          allowWeapons,
        ),
      });
    });
    roster.logiIDs.forEach((entityID, slot) => {
      orders.push({
        entityID,
        role: "logi",
        order: stationOrder(
          toID(side.calledTargetID),
          battleLine.resolveLineStation(logiPlan, slot, trailingDepthMeters),
          separationMeters,
          allowWeapons,
        ),
      });
    });
    for (const entityID of roster.brawlerIDs) {
      const hullPlan = roster.plans.get(entityID);
      const wingTargetID = toID(wingTargets[roster.wingIndexByEntityID[entityID]]) ||
        toID(side.calledTargetID);
      orders.push({
        entityID,
        role: "brawler",
        station: "melee",
        order: {
          type: "attack",
          targetID: wingTargetID,
          movementMode: "orbit",
          orbitDistanceMeters: hullPlan.orbitDistanceMeters,
          orbitPlaneNormal: hullPlan.orbitPlaneNormal,
          orbitDirection: hullPlan.orbitDirection,
          allowWeapons,
          keepLock: true,
        },
      });
    }

    // The per-side report, and a contract rather than a convenience. Three of
    // these fields are read by name in fleetSpacingMetrics
    // (`lineCenter`, `axis`, `sniperIDs`) and one by the profiler, none of them
    // through anything that would notice a rename -- which is how a whole
    // formation's eight fields and a profiler line were deleted with all 29
    // tests across both suites green before, during and after. The shape is
    // pinned in fleetDoctrineOrders.test.js; add a field there when you add one
    // here.
    return {
      // Null when the side brought no snipers: there is no line to measure
      // straightness against, and reporting one invites reading a melee's
      // scatter as a collapsed formation.
      lineCenter: roster.sniperIDs.length > 0 ? lineCenter : null,
      separationMeters,
      axis: linePlan.axis,
      sniperIDs: roster.sniperIDs,
      sniperCount: roster.sniperIDs.length,
      brawlerCount: roster.brawlerIDs.length,
      logiCount: roster.logiIDs.length,
      wingCount: roster.wings.length,
      wingIndexByEntityID: roster.wingIndexByEntityID,
    };
  });

  return { sides: described, orders };
}

function stationOrder(targetID, gotoPoint, rangeMeters, allowWeapons) {
  return {
    type: "attack",
    targetID,
    movementMode: "goto",
    gotoPoint,
    orbitDistanceMeters: rangeMeters,
    allowWeapons,
    keepLock: true,
  };
}

module.exports = {
  planDoctrineFightOrders,
  // Exported so the split is assertable on its own, and so nothing downstream
  // has to re-derive "which of these hulls is a sniper" from the doctrine by
  // hand. It is the same `resolveFleetMovementPlan` the live supervisor asks.
  rosterFor,
  HARNESS_ENGAGEMENT_RANGE_METERS,
};
