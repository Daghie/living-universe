"use strict";
// b22 #356, shared relocation code (TO ruling 1): J3 journey state untouched, J4 pre-existing flight untouched, R5 response wing,
// R7 no defender lead -> nothing moves + one log per encounter. Same function for journey and ordinary hulls (it reads live hulls).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"));

const SYSTEM = 30001446;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function fixture(t) {
  const entities = new Map(), controllers = new Map(), reboxed = [];
  const scene = { systemID: SYSTEM, sessions: new Map(), getEntityByID: id => entities.get(id) || null,
    reboxBall(entity) { reboxed.push(entity.itemID); } };
  const space = { scenes: new Map([[SYSTEM, scene]]) };
  const runtime = createLivingUniverseRuntime({ config: {}, spaceRuntime: space,
    npcService: { getControllerByEntityID: id => controllers.get(id) || null } });
  let nextID = 5000;
  const flightOf = (flightID, position, hulls = 1, extra = {}) => {
    const ids = [];
    for (let i = 0; i < hulls; i += 1) {
      const itemID = nextID += 1;
      entities.set(itemID, { itemID, position: { ...position, x: position.x + i * 10 }, velocity: { x: 9, y: 9, z: 9 },
        direction: { x: 1, y: 0, z: 0 }, targetPoint: { ...position } });
      controllers.set(itemID, { homePosition: { ...position } });
      ids.push(itemID);
    }
    return { flightID, currentSystemID: SYSTEM, entityIDs: ids, ...extra };
  };
  const hulls = flight => flight.entityIDs.map(id => entities.get(id));
  return { runtime, space, scene, controllers, entities, reboxed, flightOf, hulls, place: runtime.machines.placeNewConflictWingBesideDefender };
}
const ANCHOR = { position: { x: 0, y: 0, z: 0 }, radius: 100_000 };
const encounter = id => ({ encounterID: id });

test("J1/J3 a journey attacker lands beside the defender, journey state byte-identical, home = position, boxed, velocity 0", t => {
  const f = fixture(t);
  const defender = f.flightOf("def", { x: 150_000, y: 0, z: 0 });
  const journey = { status: "arrived", cursor: 3, legIndex: 2, destination: { systemID: SYSTEM, anchorID: 77 }, casualties: [], hulls: { a: { cargo: [{ typeID: 34, quantity: 5 }] } } };
  const attacker = f.flightOf("att", { x: -40_000, y: 0, z: 0 }, 4, { missionJourney: journey });
  const before = JSON.stringify(attacker.missionJourney);
  const placed = f.runtime.machines.placeNewConflictWingBesideDefender(f.space, f.scene, ANCHOR, encounter("e1"), attacker, defender, 28_000, [], new Set());
  assert.equal(placed, true);
  assert.equal(JSON.stringify(attacker.missionJourney), before, "J3: journey record byte-identical");
  const lead = f.hulls(defender)[0];
  for (const [i, hull] of f.hulls(attacker).entries()) {
    assert.ok(dist(hull.position, lead.position) <= 28_000 + 1_900 && dist(hull.position, lead.position) >= 28_000 - 1_900, `hull ${i} gap`);
    assert.deepEqual(hull.targetPoint, hull.position);
    assert.deepEqual(hull.velocity, { x: 0, y: 0, z: 0 });
    assert.deepEqual(f.controllers.get(hull.itemID).homePosition, hull.position, "home = the new spawn point");
    assert.ok(f.reboxed.includes(hull.itemID), "re-boxed");
  }
  // hemisphere: away from the anchor centre (defender sits on +x of the anchor)
  for (const hull of f.hulls(attacker)) {
    const p = hull.position, d = lead.position;
    assert.ok(((p.x - d.x) * (d.x - ANCHOR.position.x)) + ((p.y - d.y) * (d.y - ANCHOR.position.y)) + ((p.z - d.z) * (d.z - ANCHOR.position.z)) >= 0);
  }
  const hs = f.hulls(attacker);
  for (let a = 0; a < hs.length; a += 1) for (let b = a + 1; b < hs.length; b += 1) assert.ok(dist(hs[a].position, hs[b].position) >= 800);
});

test("J4 a flight that was already on the grid is never moved (control)", t => {
  const f = fixture(t);
  const defender = f.flightOf("def", { x: 150_000, y: 0, z: 0 });
  const attacker = f.flightOf("att", { x: -40_000, y: 0, z: 0 }, 2);
  const snapshot = JSON.stringify(f.hulls(attacker));
  const placed = f.place(f.space, f.scene, ANCHOR, encounter("e2"), attacker, defender, 28_000, [], new Set(["att"]));
  assert.equal(placed, false);
  assert.equal(JSON.stringify(f.hulls(attacker)), snapshot);
  assert.deepEqual(f.reboxed, []);
});

test("R5 a NEW response wing lands within 34 (+-2) km of defenders[0], 6 km from the attackers", t => {
  const f = fixture(t);
  const defender = f.flightOf("def", { x: 150_000, y: 0, z: 0 });
  const attacker = f.flightOf("att", { x: -40_000, y: 0, z: 0 });
  const response = f.flightOf("resp", { x: 0, y: 500_000, z: 0 }, 2);
  const placedPoints = [];
  for (let trial = 0; trial < 50; trial += 1) {
    placedPoints.length = 0;
    f.place(f.space, f.scene, ANCHOR, encounter("e3"), attacker, defender, 28_000, placedPoints, new Set());
    f.place(f.space, f.scene, ANCHOR, encounter("e3"), response, defender, 34_000, placedPoints, new Set());
    const lead = f.hulls(defender)[0];
    for (const hull of f.hulls(response)) {
      const gap = dist(hull.position, lead.position);
      assert.ok(gap >= 34_000 - 1_900 && gap <= 34_000 + 1_900, `response gap ${gap}`);
    }
    assert.equal(placedPoints.length, 2);
    assert.ok(dist(placedPoints[0], placedPoints[1]) >= 5_000, "response wing >= 5 km from the attacker wing");
  }
});

test("R7 no live defender lead: nothing moves, never throws, one log per encounter", t => {
  const f = fixture(t);
  const logger = require("../src/utils/logger");
  const infos = [];
  t.mock.method(logger, "info", (...args) => { infos.push(String(args[0])); });
  const attacker = f.flightOf("att", { x: -40_000, y: 0, z: 0 }, 2);
  const gone = { flightID: "def", currentSystemID: SYSTEM, entityIDs: [999999] };
  const snapshot = JSON.stringify(f.hulls(attacker));
  for (const defenderFlight of [gone, null, gone]) {
    assert.equal(f.place(f.space, f.scene, ANCHOR, encounter("e4"), attacker, defenderFlight, 28_000, [], new Set()), false);
  }
  assert.equal(JSON.stringify(f.hulls(attacker)), snapshot, "anchor placement kept");
  assert.equal(infos.filter(line => line.includes("e4")).length, 1, "logged once per encounter");
});
