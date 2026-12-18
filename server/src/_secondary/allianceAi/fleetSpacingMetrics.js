"use strict";

// The numbers that keep a later change from silently re-balling the fleet.
//
// Pure geometry over a snapshot of positions, shared by the movement-lane
// harness and its tests. Targets are set relative to the first harness run's
// baseline (docs/FLEET-SCALE.md history: every estimated absolute number ran
// wrong), so nothing here embeds a threshold -- these functions only measure.

const path = require("path");

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function distance(a, b) {
  return Math.sqrt(
    ((toNumber(a && a.x) - toNumber(b && b.x)) ** 2) +
    ((toNumber(a && a.y) - toNumber(b && b.y)) ** 2) +
    ((toNumber(a && a.z) - toNumber(b && b.z)) ** 2),
  );
}

function median(sortedValues) {
  if (sortedValues.length <= 0) {
    return 0;
  }
  const middle = Math.floor(sortedValues.length / 2);
  return sortedValues.length % 2 === 1
    ? sortedValues[middle]
    : (sortedValues[middle - 1] + sortedValues[middle]) / 2;
}

// Is the group visibly spaced: every hull's distance to its nearest
// neighbour, summarised.
function nearestNeighbourStats(positions = []) {
  if (positions.length < 2) {
    return { count: positions.length, minMeters: 0, medianMeters: 0, maxMeters: 0 };
  }
  const nearest = positions.map((position, index) => {
    let best = Infinity;
    for (let other = 0; other < positions.length; other += 1) {
      if (other === index) {
        continue;
      }
      const gap = distance(position, positions[other]);
      if (gap < best) {
        best = gap;
      }
    }
    return best;
  }).sort((left, right) => left - right);
  return {
    count: positions.length,
    minMeters: nearest[0],
    medianMeters: median(nearest),
    maxMeters: nearest[nearest.length - 1],
  };
}

// Is the group all on one orbit shell: the share of radii sitting within
// `bandFraction` of the group's median radius. A perfect ball reads 1.0; a
// thick band reads lower.
function radialOccupancy(radii = [], bandFraction = 0.05) {
  if (radii.length <= 0) {
    return 0;
  }
  const medianRadius = median([...radii].sort((left, right) => left - right));
  if (medianRadius <= 0) {
    return 1;
  }
  const within = radii.filter((radius) => (
    radius >= medianRadius * (1 - bandFraction) &&
    radius <= medianRadius * (1 + bandFraction)
  )).length;
  return within / radii.length;
}

function shellOccupancy(positions = [], centerPosition = { x: 0, y: 0, z: 0 }, bandFraction = 0.05) {
  if (positions.length <= 0) {
    return 0;
  }
  return radialOccupancy(
    positions.map((position) => distance(position, centerPosition)),
    bandFraction,
  );
}

// Is each hull inside its own role band while on-station. Entries carry the
// hull's own band, because bands are per-fit, not per-group.
function bandAdherence(entries = []) {
  if (entries.length <= 0) {
    return 0;
  }
  const inside = entries.filter((entry) => {
    const distanceMeters = toNumber(entry && entry.distanceMeters);
    return (
      distanceMeters >= toNumber(entry && entry.bandMinMeters) &&
      distanceMeters <= toNumber(entry && entry.bandMaxMeters)
    );
  }).length;
  return inside / entries.length;
}

// Did the group arrive as a front or a column: each hull's offset from the
// approach axis through the target, summarised. A column reads zero.
function lateralSpreadStats(positions = [], targetPosition = { x: 0, y: 0, z: 0 }, approachAxis = { x: 1, y: 0, z: 0 }) {
  const axisLength = Math.sqrt(
    (toNumber(approachAxis.x) ** 2) +
    (toNumber(approachAxis.y) ** 2) +
    (toNumber(approachAxis.z) ** 2),
  ) || 1;
  const axis = {
    x: toNumber(approachAxis.x) / axisLength,
    y: toNumber(approachAxis.y) / axisLength,
    z: toNumber(approachAxis.z) / axisLength,
  };
  if (positions.length <= 0) {
    return { count: 0, rmsMeters: 0, maxMeters: 0 };
  }
  const laterals = positions.map((position) => {
    const relative = {
      x: toNumber(position && position.x) - toNumber(targetPosition.x),
      y: toNumber(position && position.y) - toNumber(targetPosition.y),
      z: toNumber(position && position.z) - toNumber(targetPosition.z),
    };
    const along = (relative.x * axis.x) + (relative.y * axis.y) + (relative.z * axis.z);
    return Math.sqrt(Math.max(
      0,
      (relative.x ** 2) + (relative.y ** 2) + (relative.z ** 2) - (along ** 2),
    ));
  });
  return {
    count: positions.length,
    rmsMeters: Math.sqrt(
      laterals.reduce((sum, value) => sum + (value ** 2), 0) / laterals.length,
    ),
    maxMeters: Math.max(...laterals),
  };
}

// Is the line a line: every hull's perpendicular distance from the axis
// through its own line centre. A formed line reads near zero; a line that has
// collapsed toward the enemy, or never formed, reads in the kilometres. Same
// arithmetic as the lateral spread above, asking the opposite question --
// there, distance off the axis was the good number.
function lineStraightnessStats(positions = [], lineCenter = { x: 0, y: 0, z: 0 }, axis = { x: 1, y: 0, z: 0 }) {
  return lateralSpreadStats(positions, lineCenter, axis);
}

// Did the two lines end up the distance apart the doctrine intended. The
// measurement is centroid to centroid, because that is what the separation
// was computed between.
function lineSeparationStats(ourPositions = [], theirPositions = [], intendedMeters = 0) {
  if (ourPositions.length <= 0 || theirPositions.length <= 0) {
    return null;
  }
  const centroid = (positions) => positions.reduce((sum, position) => ({
    x: sum.x + (toNumber(position && position.x) / positions.length),
    y: sum.y + (toNumber(position && position.y) / positions.length),
    z: sum.z + (toNumber(position && position.z) / positions.length),
  }), { x: 0, y: 0, z: 0 });
  const measuredMeters = distance(centroid(ourPositions), centroid(theirPositions));
  const intended = Math.max(0, toNumber(intendedMeters));
  return {
    measuredMeters,
    intendedMeters: intended,
    errorMeters: measuredMeters - intended,
    errorFraction: intended > 0 ? (measuredMeters - intended) / intended : null,
  };
}

// Is a wing shooting one ship. Per wing, the share of its live hulls locked on
// whichever target the most of them are locked on; averaged over the wings. A
// wing of five all on one target reads 1.0, five hulls on five targets 0.2.
function wingFocusShare(entries = []) {
  const byWing = new Map();
  for (const entry of entries) {
    const wingIndex = Math.trunc(toNumber(entry && entry.wingIndex));
    const targetID = Math.trunc(toNumber(entry && entry.targetID));
    if (targetID <= 0) {
      continue;
    }
    if (!byWing.has(wingIndex)) {
      byWing.set(wingIndex, new Map());
    }
    const counts = byWing.get(wingIndex);
    counts.set(targetID, (counts.get(targetID) || 0) + 1);
  }
  if (byWing.size <= 0) {
    return null;
  }
  let total = 0;
  for (const counts of byWing.values()) {
    let locked = 0;
    let best = 0;
    for (const count of counts.values()) {
      locked += count;
      if (count > best) {
        best = count;
      }
    }
    total += locked > 0 ? best / locked : 0;
  }
  return total / byWing.size;
}

// Is the melee one melee: the share of brawlers within `radiusMeters` of the
// brawler centroid. Two balls that never met, or a pack strung out chasing
// kiters, read low.
function meleeContainment(positions = [], radiusMeters = 30_000) {
  if (positions.length <= 0) {
    return null;
  }
  const center = positions.reduce((sum, position) => ({
    x: sum.x + (toNumber(position && position.x) / positions.length),
    y: sum.y + (toNumber(position && position.y) / positions.length),
    z: sum.z + (toNumber(position && position.z) / positions.length),
  }), { x: 0, y: 0, z: 0 });
  const radius = Math.max(0, toNumber(radiusMeters));
  const inside = positions.filter((position) => distance(position, center) <= radius).length;
  return inside / positions.length;
}

// The harness's seam: a live scene plus its NPC controllers, out come the
// four numbers. Combat radii are each hull's distance to its own current
// target -- the harness's fights are mutual duels, so there is no single
// centre to measure shells around. Bands come off the doctrine plan, which is
// what makes the metric meaningful before the doctrine is wired: the
// baseline records how badly today's behaviour fits the bands it will get.
// Lateral spread needs an arrival axis only the caller can know, so it is
// null unless one is passed.
function captureFleetSpacingReport(scene, npcService, options = {}) {
  // Required lazily: this module's own unit surface stays pure geometry.
  const { resolveFleetSpread } = require(path.join(__dirname, "./fleetMovementDoctrine"));

  // A member filter scopes the report to one side of a fight; without one the
  // whole scene's ships are the group.
  const memberIDs = Array.isArray(options && options.memberIDs)
    ? new Set(options.memberIDs.map((id) => Math.trunc(Number(id) || 0)))
    : null;
  const entities = scene && scene.dynamicEntities instanceof Map
    ? [...scene.dynamicEntities.values()].filter((entity) => (
      entity &&
      entity.kind === "ship" &&
      entity.position &&
      Number(entity.itemID) > 0 &&
      (!memberIDs || memberIDs.has(Math.trunc(Number(entity.itemID))))
    ))
    : [];
  const positions = entities.map((entity) => entity.position);

  const line = (options && options.line) || null;
  const wingIndexByEntityID = (options && options.wingIndexByEntityID) || null;

  // Straightness is measured over the line's own hulls, not the fleet's.
  // Measuring a mixed fleet's line across everything it brought reads its
  // brawlers -- off orbiting something 20 km away -- as the line having bent,
  // which is the opposite of the truth.
  const positionsOf = (ids) => {
    if (!Array.isArray(ids) || ids.length <= 0) {
      return null;
    }
    const wanted = new Set(ids.map((id) => Math.trunc(Number(id) || 0)));
    const found = entities
      .filter((entity) => wanted.has(Math.trunc(Number(entity.itemID))))
      .map((entity) => entity.position);
    return found.length > 0 ? found : null;
  };
  const linePositions = (line && positionsOf(line.sniperIDs)) || positions;

  const combatRadii = [];
  const bandEntries = [];
  const wingEntries = [];
  for (const entity of entities) {
    const controller = npcService && npcService.getControllerByEntityID
      ? npcService.getControllerByEntityID(Number(entity.itemID))
      : null;
    const targetID = Math.trunc(Number(
      (controller && (controller.currentTargetID || controller.preferredTargetID)) || 0,
    ));
    if (wingIndexByEntityID) {
      const wingIndex = wingIndexByEntityID[Math.trunc(Number(entity.itemID))];
      if (wingIndex !== undefined) {
        wingEntries.push({ wingIndex, targetID });
      }
    }
    const target = targetID > 0 ? scene.dynamicEntities.get(targetID) : null;
    if (!target || !target.position) {
      continue;
    }
    const radiusMeters = distance(entity.position, target.position);
    combatRadii.push(radiusMeters);
    const plan = resolveFleetSpread(
      entity,
      (controller && controller.behaviorProfile) || {},
      {},
    );
    bandEntries.push({
      distanceMeters: radiusMeters,
      bandMinMeters: plan.bandMinMeters,
      bandMaxMeters: plan.bandMaxMeters,
    });
  }

  const arrival = options && options.arrival;
  return {
    count: entities.length,
    nearestNeighbour: nearestNeighbourStats(positions),
    shellOccupancy: combatRadii.length > 0 ? radialOccupancy(combatRadii) : null,
    bandAdherence: bandEntries.length > 0 ? bandAdherence(bandEntries) : null,
    lateralSpread: arrival && arrival.targetPosition && arrival.axis
      ? lateralSpreadStats(positions, arrival.targetPosition, arrival.axis)
      : null,
    lineStraightness: line && line.lineCenter && line.axis
      ? lineStraightnessStats(linePositions, line.lineCenter, line.axis)
      : null,
    wingFocus: wingEntries.length > 0 ? wingFocusShare(wingEntries) : null,
    meleeContainment: meleeContainment(positions),
  };
}

module.exports = {
  nearestNeighbourStats,
  radialOccupancy,
  shellOccupancy,
  bandAdherence,
  lateralSpreadStats,
  lineStraightnessStats,
  lineSeparationStats,
  wingFocusShare,
  meleeContainment,
  captureFleetSpacingReport,
};
