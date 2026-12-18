"use strict";

// The battle line, as arithmetic.
//
// What is worth pinning is the part the whole doctrine rests on: two fleets
// computing this independently must land the intended distance apart, facing
// each other, on lines that do not drift into one another. Everything here is
// pure, so it is checked without a scene, a runtime or a world.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const line = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetBattleLine"),
);

function distance(a, b) {
  return Math.sqrt(
    ((a.x - b.x) ** 2) + ((a.y - b.y) ** 2) + ((a.z - b.z) ** 2),
  );
}

function length(vector) {
  return Math.sqrt((vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2));
}

function dot(a, b) {
  return (a.x * b.x) + (a.y * b.y) + (a.z * b.z);
}

// The whole point of the separation rule: the longer-ranged fleet gives up its
// advantage so both fleets can shoot. A fleet with nothing readable on the
// other side keeps its own number rather than standing on top of the enemy.

test("the two lines stand at the shorter fleet's own fighting range", () => {
  assert.equal(line.resolveSeparationMeters(60_000, 40_000), 40_000);
  assert.equal(line.resolveSeparationMeters(40_000, 60_000), 40_000);
});

test("an unreadable enemy leaves a fleet holding its own range", () => {
  assert.equal(line.resolveSeparationMeters(35_000, 0), 35_000);
  assert.equal(line.resolveSeparationMeters(0, 35_000), 35_000);
  assert.equal(line.resolveSeparationMeters(0, 0), 0);
});

// Both supervisors compute the midpoint from the same two centroids and each
// stands half the separation back from it on its own side. Nothing here reads
// the other fleet's current position twice, which is what stops the two fleets
// chasing each other.

test("two fleets laying independently land exactly the separation apart", () => {
  const ours = { x: -80_000, y: 0, z: 0 };
  const theirs = { x: 120_000, y: 0, z: 30_000 };
  const separationMeters = 40_000;
  const midpoint = line.resolveMidpoint(ours, theirs);

  const ourCenter = line.resolveLineCenter(midpoint, ours, separationMeters);
  const theirCenter = line.resolveLineCenter(midpoint, theirs, separationMeters);

  assert.ok(
    Math.abs(distance(ourCenter, theirCenter) - separationMeters) < 1,
    "the two line centres are the intended distance apart",
  );
  assert.ok(
    Math.abs(distance(ourCenter, midpoint) - (separationMeters / 2)) < 1,
    "each fleet stands half of it back from the midpoint",
  );
});

test("a fleet standing on the midpoint stays there rather than dividing by zero", () => {
  const point = { x: 10, y: 20, z: 30 };
  assert.deepEqual(line.resolveLineCenter(point, point, 40_000), point);
});

// The axis is the horizontal perpendicular to the bearing, canonicalised
// against world X. Without the canonicalisation each fleet gets the opposite
// world vector -- they sail apart, and "parallel" lasts one leg.

test("both fleets get the same world axis from opposite bearings", () => {
  const toward = { x: 1, y: 0.3, z: -0.4 };
  const away = { x: -1, y: -0.3, z: 0.4 };
  assert.deepEqual(line.resolveLineAxis(toward), line.resolveLineAxis(away));
});

test("the axis is horizontal, unit length, and across the bearing", () => {
  const bearing = { x: 0.6, y: 0.5, z: -0.8 };
  const axis = line.resolveLineAxis(bearing);
  assert.ok(Math.abs(length(axis) - 1) < 1e-9, "unit length");
  assert.equal(axis.y, 0, "a line of battle lies flat");
  assert.ok(
    Math.abs((axis.x * bearing.x) + (axis.z * bearing.z)) < 1e-9,
    "no component along the bearing's own horizontal",
  );
});

test("one fleet directly above another still gets an axis", () => {
  const axis = line.resolveLineAxis({ x: 0, y: 1, z: 0 });
  assert.ok(Math.abs(length(axis) - 1) < 1e-9);
});

// A line widens before it deepens: the back rank of a deep formation shoots
// from further away than the fleet's range was chosen for.

test("a small fleet forms one rank, not a stubby column", () => {
  assert.deepEqual(
    line.resolveLineLayout(5, 40_000),
    { count: 5, filesPerRank: 5, ranks: 1 },
  );
  assert.equal(line.resolveLineLayout(7, 40_000).ranks, 1);
});

test("a large fleet widens instead of deepening", () => {
  for (const count of [12, 30, 100, 240]) {
    const layout = line.resolveLineLayout(count, 40_000);
    assert.ok(
      layout.ranks <= line.SNIPER_LINE_MAX_RANKS,
      `${count} hulls form at most ${line.SNIPER_LINE_MAX_RANKS} ranks, got ${layout.ranks}`,
    );
    assert.ok(
      layout.filesPerRank * layout.ranks >= count,
      "every hull has a slot",
    );
  }
});

test("a short-range fleet still forms a line rather than a column", () => {
  const layout = line.resolveLineLayout(12, 5_000);
  assert.ok(
    layout.filesPerRank >= line.SNIPER_LINE_MIN_FILES,
    `a 5 km line is still ${layout.filesPerRank} across`,
  );
});

test("an empty line has no ranks to lay", () => {
  assert.deepEqual(
    line.resolveLineLayout(0, 40_000),
    { count: 0, filesPerRank: 0, ranks: 0 },
  );
});

// The width cap is what keeps the flanks in the fight: a hull is
// sqrt(1 + f^2) separations from the enemy's middle, and its own reach is the
// separation over ENGAGEMENT_OPTIMAL_FRACTION.

test("spacing compresses so the flanks can still reach the enemy's middle", () => {
  const separationMeters = 40_000;
  const layout = line.resolveLineLayout(60, separationMeters);
  const spacing = line.resolveFileSpacingMeters(layout.filesPerRank, separationMeters);
  const halfWidth = ((layout.filesPerRank - 1) / 2) * spacing;
  assert.ok(
    halfWidth <= (separationMeters * line.SNIPER_LINE_HALF_WIDTH_FRACTION) + 1,
    `half-width ${Math.round(halfWidth)} m is inside the cap`,
  );
  const flankToEnemyCentre = Math.sqrt((separationMeters ** 2) + (halfWidth ** 2));
  assert.ok(
    flankToEnemyCentre < separationMeters / 0.8,
    "the flank is still inside its own reach",
  );
});

test("a narrow line keeps the nominal spacing", () => {
  assert.equal(
    line.resolveFileSpacingMeters(4, 400_000),
    line.SNIPER_LINE_FILE_SPACING_METERS,
  );
});

// Sailing: a triangle wave off absolute clock time, so two fleets supervised
// independently agree on where in the leg they are without a message.

test("the cruise offset runs out one leg, back through centre, and out the other", () => {
  const speed = 100;
  const leg = 20_000;
  const periodMs = (4 * leg * 1_000) / speed;
  const at = (fraction) => line.resolveCruiseOffsetMeters(fraction * periodMs, speed, leg);
  assert.ok(Math.abs(at(0)) < 1);
  assert.ok(Math.abs(at(0.25) - leg) < 1);
  assert.ok(Math.abs(at(0.5)) < 1);
  assert.ok(Math.abs(at(0.75) + leg) < 1);
  assert.ok(Math.abs(at(1)) < 1, "and repeats");
});

test("the cruise offset never leaves its leg", () => {
  for (let step = 0; step < 200; step += 1) {
    const offset = line.resolveCruiseOffsetMeters(step * 3_137, 90, 20_000);
    assert.ok(Math.abs(offset) <= 20_001, `offset ${offset} stays inside the leg`);
  }
});

test("a line with nothing to sail on does not drift", () => {
  assert.equal(line.resolveCruiseOffsetMeters(123_456, 0, 20_000), 0);
  assert.equal(line.resolveCruiseOffsetMeters(123_456, 100, 0), 0);
});

// Stations. The slot a hull is given is the whole of its movement, so the
// shape of the set of them is the shape of the fleet on grid.

function planFor(count, overrides = {}) {
  return line.planBattleLine({
    lineCenter: { x: 0, y: 0, z: -20_000 },
    enemyCenter: { x: 0, y: 0, z: 20_000 },
    separationMeters: 40_000,
    count,
    nowMs: 0,
    cruiseSpeedMetersPerSecond: 0,
    ...overrides,
  });
}

test("a rank of hulls is strung out across the bearing, evenly and centred", () => {
  const plan = planFor(7);
  const stations = Array.from({ length: 7 }, (_, index) => line.resolveLineStation(plan, index));
  assert.equal(plan.ranks, 1, "seven hulls make one rank");

  const alongAxis = stations.map((station) => dot(
    { x: station.x - plan.lineCenter.x, y: station.y - plan.lineCenter.y, z: station.z - plan.lineCenter.z },
    plan.axis,
  ));
  const sorted = [...alongAxis].sort((a, b) => a - b);
  for (let index = 1; index < sorted.length; index += 1) {
    assert.ok(
      Math.abs((sorted[index] - sorted[index - 1]) - plan.fileSpacingMeters) < 1,
      "neighbours are one spacing apart",
    );
  }
  assert.ok(
    Math.abs(alongAxis.reduce((sum, value) => sum + value, 0)) < 1,
    "the line is centred on its own centre",
  );
});

test("the second rank sits behind the first, away from the enemy", () => {
  const plan = planFor(30);
  assert.ok(plan.ranks > 1, "thirty hulls need a second rank");
  const front = line.resolveLineStation(plan, 0);
  const behind = line.resolveLineStation(plan, plan.filesPerRank);
  const depth = dot(
    { x: front.x - behind.x, y: front.y - behind.y, z: front.z - behind.z },
    plan.bearingUnit,
  );
  assert.ok(
    Math.abs(depth - line.SNIPER_LINE_RANK_DEPTH_METERS) < 1,
    "one rank depth further from the enemy",
  );
});

test("every station is roughly the separation from the enemy line", () => {
  const plan = planFor(30);
  const enemyCenter = { x: 0, y: 0, z: 20_000 };
  for (let index = 0; index < 30; index += 1) {
    const station = line.resolveLineStation(plan, index);
    const gap = distance(station, enemyCenter);
    assert.ok(
      gap >= 40_000 - 1 && gap <= 40_000 / 0.8,
      `slot ${index} sits at ${Math.round(gap)} m, inside its own reach`,
    );
  }
});

test("a sailing line translates without changing shape", () => {
  const still = planFor(12);
  const sailing = planFor(12, { nowMs: 30_000, cruiseSpeedMetersPerSecond: 80 });
  assert.ok(Math.abs(sailing.cruiseOffsetMeters) > 1, "the line has moved");
  const shift = {
    x: line.resolveLineStation(sailing, 0).x - line.resolveLineStation(still, 0).x,
    y: line.resolveLineStation(sailing, 0).y - line.resolveLineStation(still, 0).y,
    z: line.resolveLineStation(sailing, 0).z - line.resolveLineStation(still, 0).z,
  };
  for (let index = 1; index < 12; index += 1) {
    const moved = line.resolveLineStation(sailing, index);
    const parked = line.resolveLineStation(still, index);
    assert.ok(Math.abs((moved.x - parked.x) - shift.x) < 1e-6);
    assert.ok(Math.abs((moved.y - parked.y) - shift.y) < 1e-6);
    assert.ok(Math.abs((moved.z - parked.z) - shift.z) < 1e-6);
  }
});

test("two lines sailing on the shared axis hold their separation", () => {
  const separationMeters = 40_000;
  const ours = { x: -60_000, y: 0, z: 0 };
  const theirs = { x: 60_000, y: 0, z: 0 };
  const midpoint = line.resolveMidpoint(ours, theirs);
  const ourCenter = line.resolveLineCenter(midpoint, ours, separationMeters);
  const theirCenter = line.resolveLineCenter(midpoint, theirs, separationMeters);

  for (const nowMs of [0, 40_000, 130_000, 275_000]) {
    const shared = { separationMeters, count: 9, nowMs, cruiseSpeedMetersPerSecond: 80 };
    const us = line.planBattleLine({ ...shared, lineCenter: ourCenter, enemyCenter: theirCenter });
    const them = line.planBattleLine({ ...shared, lineCenter: theirCenter, enemyCenter: ourCenter });
    const gap = distance(line.resolveLineStation(us, 4), line.resolveLineStation(them, 4));
    assert.ok(
      Math.abs(gap - separationMeters) < 1,
      `at ${nowMs} ms the opposite numbers are still ${Math.round(gap)} m apart`,
    );
  }
});

test("logi and the flagship trail the line rather than standing in it", () => {
  const plan = planFor(20);
  const trailing = line.resolveTrailingDepthMeters(plan, line.LOGI_RANK_DEPTH_METERS);
  const backRank = line.resolveLineStation(plan, plan.filesPerRank * (plan.ranks - 1));
  const logi = line.resolveLineStation(plan, 0, trailing);
  const enemyCenter = { x: 0, y: 0, z: 20_000 };
  assert.ok(
    distance(logi, enemyCenter) > distance(backRank, enemyCenter),
    "logi sit behind the last sniper rank",
  );
});

// A formation standing behind somebody else's line. Effort 1 splits a side into
// one fleet per class and role, so the logi arrive as a fleet with no line of
// their own -- and left to lay one they took a midpoint against the enemy's logi
// and sailed out to meet them in front of both battle lines.

test("a trailing formation stands behind the line it follows, centred on it", () => {
  const anchor = planFor(20);
  const rank = line.planTrailingFormation(anchor, 2);
  const trailing = line.resolveTrailingDepthMeters(anchor, line.LOGI_RANK_DEPTH_METERS);
  const enemyCenter = { x: 0, y: 0, z: 20_000 };

  const backRank = line.resolveLineStation(anchor, anchor.filesPerRank * (anchor.ranks - 1));
  const stations = [0, 1].map((slot) => line.resolveLineStation(rank, slot, trailing));
  // Measured along the bearing rather than as a straight distance: the anchor's
  // own flanks are tens of kilometres out along the axis, so a flank hull is
  // further from the enemy's centre than a hull standing behind the middle of
  // the line without being behind the line at all.
  const towardEnemy = (point) => dot(
    { x: point.x - anchor.lineCenter.x, y: point.y - anchor.lineCenter.y, z: point.z - anchor.lineCenter.z },
    anchor.bearingUnit,
  );
  assert.ok(distance(stations[0], enemyCenter) > 0, "a station in the world");
  for (const station of stations) {
    assert.ok(
      towardEnemy(station) < towardEnemy(backRank) - 3_999,
      "a rep rank behind the anchor's own last rank",
    );
  }

  // Its own layout, not the anchor's: two hulls form a pair centred on the
  // line's centre rather than sitting in the anchor's leftmost two files.
  const alongAxis = stations.map((station) => dot(
    {
      x: station.x - anchor.lineCenter.x,
      y: station.y - anchor.lineCenter.y,
      z: station.z - anchor.lineCenter.z,
    },
    anchor.axis,
  ));
  assert.ok(
    Math.abs(alongAxis[0] + alongAxis[1]) < 1,
    `the rank is centred, not offset: ${alongAxis.map(Math.round).join(", ")}`,
  );
});

test("a trailing formation sails with its anchor rather than on its own phase", () => {
  // The one number a second formation cannot recompute: the cruise offset comes
  // off a speed derived from a fleet's own opposite number, and a rep wing whose
  // opposite number is not its anchor's would slide out of phase within a leg.
  const anchor = planFor(20, { nowMs: 90_000, cruiseSpeedMetersPerSecond: 80 });
  const rank = line.planTrailingFormation(anchor, 3);
  assert.ok(Math.abs(anchor.cruiseOffsetMeters) > 1, "the anchor has sailed");
  assert.equal(rank.cruiseOffsetMeters, anchor.cruiseOffsetMeters);
  assert.deepEqual(rank.axis, anchor.axis);
  assert.deepEqual(rank.bearingUnit, anchor.bearingUnit);
  assert.deepEqual(rank.lineCenter, anchor.lineCenter);
  assert.equal(rank.separationMeters, anchor.separationMeters);
});
