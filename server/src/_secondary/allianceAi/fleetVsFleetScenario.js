"use strict";

// The fight shape the spacing baseline has to measure.
//
// Mutual-duel priming gives every hull its own target, so the one-shell clump
// the fleet-movement effort exists to fix never appears in the harness. This
// plans the real disease instead: the hulls split into two sides, every hull
// on a side shoots the same called target on the other, and each side carries
// the arrival geometry (called target position, engagement axis) the lateral
// spread metric needs. Pure and deterministic -- same entities in, same sides
// out -- so before/after runs compare behaviour, not dice.

function toID(value) {
  return Math.trunc(Number(value) || 0);
}

function centroid(entities) {
  const sum = { x: 0, y: 0, z: 0 };
  for (const entity of entities) {
    sum.x += Number(entity.position.x) || 0;
    sum.y += Number(entity.position.y) || 0;
    sum.z += Number(entity.position.z) || 0;
  }
  const count = Math.max(1, entities.length);
  return { x: sum.x / count, y: sum.y / count, z: sum.z / count };
}

function buildSide(members, enemies) {
  // The called target is the enemy line's lowest itemID: arbitrary, but the
  // same hull every run.
  const called = enemies[0];
  const from = centroid(members);
  const axis = {
    x: (Number(called.position.x) || 0) - from.x,
    y: (Number(called.position.y) || 0) - from.y,
    z: (Number(called.position.z) || 0) - from.z,
  };
  const length = Math.sqrt((axis.x ** 2) + (axis.y ** 2) + (axis.z ** 2)) || 1;
  return {
    memberIDs: members.map((entity) => toID(entity.itemID)),
    calledTargetID: toID(called.itemID),
    arrival: {
      targetPosition: {
        x: Number(called.position.x) || 0,
        y: Number(called.position.y) || 0,
        z: Number(called.position.z) || 0,
      },
      axis: { x: axis.x / length, y: axis.y / length, z: axis.z / length },
    },
  };
}

function planFleetVersusFleet(entities = []) {
  const hulls = entities
    .filter((entity) => (
      entity &&
      entity.kind === "ship" &&
      entity.position &&
      toID(entity.itemID) > 0
    ))
    .sort((left, right) => toID(left.itemID) - toID(right.itemID));
  // Two hulls a side is the floor for "a side", not a doctrine statement.
  if (hulls.length < 4) {
    return null;
  }
  const half = Math.floor(hulls.length / 2);
  const sideA = hulls.slice(0, half);
  const sideB = hulls.slice(half);
  return {
    sides: [
      buildSide(sideA, sideB),
      buildSide(sideB, sideA),
    ],
  };
}

module.exports = {
  planFleetVersusFleet,
};
