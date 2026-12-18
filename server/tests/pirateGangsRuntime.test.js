"use strict";
// C3 engine glue on fakes (combat-w4): a player landing names the camp's roles; only the landing grid's camps are visited.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateGangsRuntime } = require("../src/space/npc/ambientTraffic/livingPirateGangsRuntime");

function world({ allow = true } = {}) {
  const w = { flights: new Map(), entities: new Map(), roles: new Map(), logs: [], joined: [], listCalls: [], handlers: {}, allow, next: 1000 };
  const scene = { getEntityByID: id => w.entities.get(id) || null };
  w.addCamp = (systemID, hulls, extra = {}) => {
    const flightID = `camp${w.next}`;
    const flight = { flightID, roamingGroupID: `g_${flightID}`, roamingPhase: "camping", materialized: true, currentSystemID: systemID, entityIDs: [], ...extra };
    for (const h of hulls) {
      const e = { itemID: w.next++, scanResolution: 300, maxVelocity: 300, mass: 1_200_000, tackleFit: false, ...h };
      w.entities.set(e.itemID, e); flight.entityIDs.push(e.itemID);
    }
    if (!w.flights.has(systemID)) w.flights.set(systemID, []);
    w.flights.get(systemID).push(flight);
    return flight;
  };
  w.engine = createPirateGangsRuntime({
    listFlights: id => { w.listCalls.push(id); return w.flights.get(id) || []; },
    scene: () => scene, startAllowed: () => w.allow, tackleFit: e => e.tackleFit,
    setRole: (e, r) => { if (r) w.roles.set(e.itemID, r); else w.roles.delete(e.itemID); },
    join: (_s, e) => w.joined.push(e.itemID), log: f => w.logs.push(f),
    onPlayerLanded: fn => { w.handlers.landed = fn; return () => {}; }, onPlayerLeft: fn => { w.handlers.left = fn; return () => {}; },
  });
  w.player = { itemID: 777, signatureRadius: 35 };
  w.entities.set(777, w.player);
  return w;
}

test("a landing names the fastest locker as tackler and a second tackle-fit hull as reserve; the rest shoot", () => {
  const w = world();
  const camp = w.addCamp(5, [{ tackleFit: true, scanResolution: 250 }, { tackleFit: true, scanResolution: 450, maxVelocity: 200 }, { tackleFit: true, scanResolution: 300, maxVelocity: 500 }, {}]);
  w.engine.engage(w.player, 5);
  const [a, b, c, d] = camp.entityIDs;
  assert.deepEqual([a, b, c, d].map(id => w.roles.get(id)), ["shooter", "tackler", "reserve", "shooter"]);
  assert.ok(w.logs.some(l => l.entityID === b && l.to === "tackle" && l.reason === "fastest-locker" && l.from === "camp"), "camp->tackle logged");
  assert.ok(w.logs.some(l => l.entityID === c && l.to === "reserve" && l.reason === "hold-back"), "camp->reserve logged");
  assert.equal(w.logs.length, 2, "two lines, no more");
  assert.deepEqual(w.joined.sort(), camp.entityIDs.slice().sort(), "every hull joined the group so the roles apply");
});

test("a second landing while the fight is on keeps the roles; the target leaving releases them", () => {
  const w = world();
  const camp = w.addCamp(5, [{ tackleFit: true, scanResolution: 450 }, { tackleFit: true }]);
  w.engine.engage(w.player, 5);
  const roles = [...w.roles.entries()].join();
  const other = { itemID: 778, signatureRadius: 400 }; w.entities.set(778, other);
  w.engine.engage(other, 5);
  assert.equal([...w.roles.entries()].join(), roles, "the engaged camp is not re-picked for a late arrival");
  w.engine.targetGone(w.player, 5);
  assert.equal(w.roles.size, 0, "roles released");
  assert.equal(w.engine.gangs.size(), 0);
  assert.ok(camp);
});

test("C1: a camp that would lose the fight names nothing (start check)", () => {
  const w = world({ allow: false });
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }]);
  w.engine.engage(w.player, 5);
  assert.equal(w.roles.size, 0);
  assert.equal(w.logs.length, 0);
});

test("work count: 1,500 unrelated flights elsewhere cost nothing; a landing visits only its own system", () => {
  const w = world();
  for (let i = 0; i < 1500; i += 1) w.addCamp(2000 + (i % 300), [{ tackleFit: true }, { tackleFit: true }]);
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }]);
  w.engine.engage(w.player, 5);
  assert.deepEqual(w.listCalls, [5], "one system asked");
  assert.equal(w.engine.counters.engage, 1);
});

test("a flight that is not camping or not on the grid is left alone", () => {
  const w = world();
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }], { roamingPhase: "transit" });
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }], { materialized: false });
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }], { roamingGroupID: "" });
  assert.equal(w.engine.engage(w.player, 5), 0);
  assert.equal(w.roles.size, 0);
});

test("100 engage/leave cycles leave nothing behind", () => {
  const w = world();
  w.addCamp(5, [{ tackleFit: true }, { tackleFit: true, maxVelocity: 900 }]);
  for (let i = 0; i < 100; i += 1) { w.engine.engage(w.player, 5); w.engine.targetGone(w.player, 5); }
  assert.equal(w.roles.size, 0); assert.equal(w.engine.gangs.size(), 0); assert.equal(w.engine.gangs.entityCount(), 0);
});

test("the camp roles write nothing onto the flight", () => {
  const w = world();
  const camp = w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }]);
  const before = JSON.stringify(camp);
  w.engine.engage(w.player, 5); w.engine.targetGone(w.player, 5);
  assert.equal(JSON.stringify(camp), before);
});

test("layout: tackle-fit hulls sit within 2 km of the gate centre, shooters stay where the wing spawned (8 km)", () => {
  const w = world();
  const gate = { position: { x: 0, y: 0, z: 0 }, radius: 15_000 };
  const camp = w.addCamp(5, [{ tackleFit: true }, { tackleFit: true }, { tackleFit: true }, {}, {}]);
  camp.entityIDs.forEach(id => { w.entities.get(id).position = { x: 8_000, y: 0, z: 0 }; });
  const moved = [];
  const scene = { getEntityByID: id => w.entities.get(id), teleportDynamicEntityToPoint: (e, p) => { e.position = p; moved.push(e.itemID); return { success: true }; } };
  const engine = createPirateGangsRuntime({ listFlights: () => [], scene: () => scene, startAllowed: () => true, tackleFit: e => e.tackleFit,
    setRole() {}, join() {}, log() {}, onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {} });
  assert.equal(engine.layoutCamp(scene, camp, gate), 3);
  const dist = id => Math.hypot(w.entities.get(id).position.x, w.entities.get(id).position.y, w.entities.get(id).position.z);
  assert.ok(camp.entityIDs.slice(0, 3).every(id => dist(id) > 0 && dist(id) <= 2_000), "tackle-fit hulls within 2 km");
  assert.ok(camp.entityIDs.slice(3).every(id => dist(id) === 8_000), "shooters 8 km");
  assert.equal(new Set(camp.entityIDs.slice(0, 3).map(dist)).size, 3, "spread, not stacked");
});
