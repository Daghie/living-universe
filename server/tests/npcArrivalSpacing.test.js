"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const geometry = require("../src/space/npc/ambientTraffic/ambientTrafficGeometry");
const { reserveArrivalPoints } = require("../src/space/npc/npcArrivalSpacing");

for (const landingDistanceMeters of [0, 8000, 26000]) {
  test(`independent gangs keep hull clearance at ${landingDistanceMeters} metre arrivals`, () => {
    const anchor = { itemID: 42, position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, radius: 3000 };
    const arrivals = [];
    for (let gang = 0; gang < 12; gang++) {
      const ships = Array.from({ length: 4 }, (_, i) => ({ itemID: 100 + gang * 4 + i, radius: 800, alignTime: 2 }));
      const plan = geometry.buildNaturalWarpOrders(ships, anchor, 1000, { landingDistanceMeters });
      for (const order of plan.orders) {
        for (const prior of arrivals) assert.ok(geometry.distanceBetween(prior, order.destinationPoint) >= 1800,
          "different hulls need their combined radii plus 200 metres clearance");
        arrivals.push(order.destinationPoint);
      }
    }
  });
}

test("direct spawns and pursuit respect both physical hulls and pending arrivals", () => {
  const origin = { x: 1000000000000, y: 0, z: 0 };
  const resident = { itemID: 1, kind: "ship", radius: 500, position: origin };
  const scene = { dynamicEntities: new Map([[1, resident]]) };
  const scout = { itemID: 2, radius: 500 }, support = { itemID: 3, radius: 900 };
  const a = reserveArrivalPoints(scene, [scout], [origin], 100)[0];
  const b = reserveArrivalPoints(scene, [support], [origin], 100)[0];
  assert.ok(geometry.distanceBetween(a, origin) >= 1200);
  assert.ok(geometry.distanceBetween(b, origin) >= 1600);
  assert.ok(geometry.distanceBetween(a, b) >= 1600);
  scene.dynamicEntities.clear();
  assert.deepEqual(reserveArrivalPoints(scene, [scout], [origin], 120100)[0], origin,
    "expired reservations do not permanently move arrivals away");
});

test("all arrivals in a dilated scene reserve against the same simulation clock", () => {
  const scene = { dynamicEntities: new Map(), getCurrentSimTimeMs: () => 100 };
  const anchor = { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
  const first = geometry.buildNaturalWarpOrders([{ itemID: 1, radius: 100 }], anchor, 1000000, { scene }).orders[0].destinationPoint;
  const second = reserveArrivalPoints(scene, [{ itemID: 2, radius: 100 }], [first], 100)[0];
  assert.ok(geometry.distanceBetween(first, second) >= 400);
});

test("authored undock ports inside a station's bounding sphere keep their valid clearance", () => {
  const scene = { staticEntities: [{ itemID: 42, kind: "station", radius: 100000, position: { x: 0, y: 0, z: 0 } }] };
  const origin = { x: 10000, y: 0, z: 0 };
  assert.deepEqual(reserveArrivalPoints(scene, [{ itemID: 1, radius: 100 }], [origin], 100,
    { preserveAnchorClearance: true })[0], origin);
});
