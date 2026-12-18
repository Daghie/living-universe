"use strict";
// /population stage ... celestial: the geometry picker (pure) over REAL-shaped static entities.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const placement = require("../src/_secondary/stageCelestialPlacement");

const AU = 149_597_870_700;
const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
// Shapes copied from a real scene (Tanoo): stargate/station/planet/belt/moon with itemID, kind, position, radius.
const entities = () => [
  { itemID: 50000056, kind: "stargate", position: { x: 3 * AU, y: 0, z: 0 }, radius: 2473 },
  { itemID: 60012526, kind: "station", position: { x: 0.1 * AU, y: 0, z: 0 }, radius: 15733 },
  { itemID: 40000002, kind: "planet", position: { x: 0.1 * AU, y: 0, z: 0 }, radius: 5_060_000 },
  { itemID: 40000003, kind: "asteroidBelt", position: { x: -1 * AU, y: 0, z: 0 }, radius: 27_043 },
  { itemID: 40000004, kind: "moon", position: { x: 2 * AU, y: 0, z: 0 }, radius: 270_000 },
  { itemID: 8420005000005601, kind: "sentryGun", position: { x: 3 * AU, y: 1, z: 0 }, radius: 45 },
];

test("the point is >= 20 km from every gate, >= 15 km from every station, >= 10 km from other NPCs", () => {
  const list = entities();
  const spot = placement.pickCelestialPoint(list, []);
  assert.ok(spot, "a point was found");
  for (const gate of list.filter((e) => e.kind === "stargate")) assert.ok(d(spot.point, gate.position) >= 20_000);
  for (const station of list.filter((e) => e.kind === "station")) assert.ok(d(spot.point, station.position) >= 15_000);
  assert.equal(spot.anchorKind, "planet", "planets first");
  assert.ok(spot.nearestGate.meters >= 20_000 && spot.nearestStation.meters >= 15_000);
});

test("a station sitting beside the planet's first offsets rules those offsets out, not the planet", () => {
  const list = entities();
  const planet = list.find((e) => e.kind === "planet");
  // A station 20 km off the planet's +x offset.
  list.push({ itemID: 60000001, kind: "station", position: { x: planet.position.x + planet.radius + 20_000 + 5_000, y: 0, z: 0 }, radius: 10_000 });
  const spot = placement.pickCelestialPoint(list, []);
  assert.ok(spot);
  for (const station of list.filter((e) => e.kind === "station")) assert.ok(d(spot.point, station.position) >= 15_000);
});

test("another NPC within 10 km rules a point out; the flight is then the only NPC near its point", () => {
  const list = entities();
  const first = placement.pickCelestialPoint(list, []);
  const crowded = placement.pickCelestialPoint(list, [{ position: { ...first.point, x: first.point.x + 5_000 } }]);
  assert.ok(crowded);
  assert.ok(d(crowded.point, first.point) > 1_000, "a different point was chosen");
  assert.ok(d(crowded.point, { ...first.point, x: first.point.x + 5_000 }) >= 10_000);
});

test("no point when every offset of every celestial is beside a station", () => {
  const list = [{ itemID: 1, kind: "planet", position: { x: 0, y: 0, z: 0 }, radius: 0 }];
  [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].forEach(([x, y, z], i) =>
    list.push({ itemID: 10 + i, kind: "station", position: { x: x * 20_000, y: y * 20_000, z: z * 20_000 }, radius: 100 }));
  assert.equal(placement.pickCelestialPoint(list, []), null);
});

test("the pilot is put 15 km from the flight and the wing is spread 300 m apart", () => {
  const spot = { x: 10, y: 20, z: 30 };
  const near = placement.pilotPointNear(spot);
  assert.equal(d(near.point, spot), 15_000);
  const wing = placement.wingPoints(spot, 3);
  assert.equal(wing.length, 3);
  assert.equal(d(wing[0], wing[1]), 300);
});

// base-fix5: where the pilot is put beside the parked hulls of a gate staging.
const hullAt = (gate, direction, surface) => {
  const n = Math.hypot(direction.x, direction.y, direction.z);
  const reach = (gate.radius || 1500) + surface;
  return { x: gate.position.x + direction.x / n * reach, y: gate.position.y + direction.y / n * reach, z: gate.position.z + direction.z / n * reach };
};

test("pilotPointBesideHull: 3-5 km from the first hull, 1.5 km off the gate surface, on a small and a big gate", () => {
  for (const radius of [2473, 12_500]) {
    const gate = { position: { x: 3 * AU, y: 1_000, z: -2_000 }, radius };
    // The hull on the side opposite the old fixed +x pilot point: the old distance is a gate diameter.
    const hull = hullAt(gate, { x: -1, y: 0.2, z: 0.1 }, 1_300);
    assert.ok(d(hull, placement.pilotPointAtGate(gate)) > radius, "the old +x point is far from this hull");
    const pilot = placement.pilotPointBesideHull(gate, [hull]);
    const toHull = d(pilot, hull);
    assert.ok(toHull >= 3_000 && toHull <= 5_000, `radius ${radius}: ${Math.round(toHull)} m from the first hull`);
    assert.ok(Math.abs(d(pilot, gate.position) - radius - 1_500) < 5, "1.5 km off the gate surface (inside the 2.5 km jump reach)");
  }
});

test("pilotPointBesideHull: stays >= 1.5 km from the other hulls; no hull, or a hull on the +x axis, still gives a valid point", () => {
  const gate = { position: { x: 0, y: 0, z: 0 }, radius: 5_000 };
  const hulls = [hullAt(gate, { x: 1, y: 0, z: 0 }, 1_300), hullAt(gate, { x: 1, y: 0.3, z: 0 }, 1_300), hullAt(gate, { x: 1, y: -0.3, z: 0.1 }, 1_300)];
  const pilot = placement.pilotPointBesideHull(gate, hulls);
  assert.ok(d(pilot, hulls[0]) >= 3_000 && d(pilot, hulls[0]) <= 5_000);
  for (const other of hulls.slice(1)) assert.ok(d(pilot, other) >= 1_500, `${Math.round(d(pilot, other))} m from another hull`);
  assert.deepEqual(placement.pilotPointBesideHull(gate, []), placement.pilotPointAtGate(gate), "no hull: the old point");
  assert.deepEqual(placement.pilotPointAtGate({ position: { x: 0, y: 0, z: 0 } }), { x: 3000, y: 0, z: 0 }, "unknown radius: 3 km from the centre");
});

test("gateHoldPoints: 24 distinct points, each 1.5-2.4 km off the gate surface, nearest `near` first, clear of `avoid`", () => {
  const gate = { position: { x: 3 * AU, y: 1_000, z: -2_000 }, radius: 2473 };
  const near = { x: gate.position.x - 4_000, y: gate.position.y, z: gate.position.z };
  const avoid = { x: gate.position.x + 4_000, y: gate.position.y, z: gate.position.z };
  const points = placement.gateHoldPoints(gate, 24, { spacing: 1500, near, avoid: [avoid] });
  assert.equal(points.length, 24);
  for (const point of points) {
    const surface = d(point, gate.position) - gate.radius;
    assert.ok(surface >= 1499 && surface <= 2401, `surface ${Math.round(surface)} m`);
    assert.ok(d(point, avoid) >= 1500);
  }
  for (let i = 0; i < points.length; i += 1) for (let j = 0; j < i; j += 1) assert.ok(d(points[i], points[j]) >= 1500, `${i}/${j} apart`);
  assert.ok(d(points[0], near) < 1_500, "the first point is the one nearest `near`");
  const more = placement.gateHoldPoints(gate, 4, { spacing: 1500, near, avoid: [avoid, ...points] });
  assert.equal(more.length, 4);
  for (const point of more) for (const other of [avoid, ...points]) assert.ok(d(point, other) >= 1500);
  assert.deepEqual(placement.gateHoldPoints(gate, 0), []);
});
