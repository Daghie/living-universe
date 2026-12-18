"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOccupancy, boundaryCamps } = require("../src/_secondary/pirateRoaming");
const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");

function spec(id, extra = {}) {
  return { groupID: id, systemIDs: [1, 2, 3], metadata: { family: "pirate" },
    directionPolicy: "forward", timing: { initialDelay: 1, dwell: 10, transit: 10, camp: 100, cooldown: 100 },
    ...extra };
}

test("boundary camps use the lowsec side of highsec gates, including gates outside the patrol route", () => {
  const bands = { 1: "nullsec", 2: "lowsec", 3: "lowsec", 4: "highsec", 5: "highsec" };
  const world = { getSolarSystemByID: id => bands[id], getStargatesForSystem: id =>
    [1, 2, 3, 4, 5].filter(to => to !== id).map(to => ({ itemID: id * 100 + to, destinationSolarSystemID: to })) };
  assert.deepEqual(boundaryCamps({ systemIDs: [1, 2, 3, 2, 1], offensiveSystemIDs: [2] }, world, x => x), [
    { systemID: 2, gateToSystemID: 4, gateID: 204 }, { systemID: 2, gateToSystemID: 5, gateID: 205 },
  ]);
});

test("pirates never fall back to camping an ordinary route gate", () => {
  const state = kernel.createState();
  const group = kernel.upsertTaskGroup(state, spec("p", {
    campPolicy: { enabled: true, probability: 1, requireLocations: true, locations: [] },
  }), 0).group;
  kernel.tick(state, 11);
  assert.equal(group.phase, "transit");
  assert.equal(state.metrics.campsStarted, 0);
});

test("two camps in one system occupy distinct highsec-facing gates", () => {
  const state = kernel.createState();
  for (const id of ["a", "b"]) kernel.upsertTaskGroup(state, spec(id, {
    campPolicy: { enabled: true, probability: 1, requireLocations: true, locations: [
      { systemID: 1, gateToSystemID: 4, gateID: 104 }, { systemID: 1, gateToSystemID: 5, gateID: 105 },
    ] },
  }), 0);
  kernel.tick(state, 11);
  assert.equal(state.groups.a.phase, "camping");
  assert.equal(state.groups.b.phase, "camping");
  assert.notEqual(state.groups.a.currentGateID, state.groups.b.currentGateID);
});

test("an occupied camp gate sends the next fleet onward", () => {
  const state = kernel.createState();
  for (const id of ["a", "b"]) kernel.upsertTaskGroup(state, spec(id, {
    campPolicy: { enabled: true, probability: 1, requireLocations: true,
      locations: [{ systemID: 1, gateToSystemID: 4, gateID: 104 }] },
  }), 0);
  kernel.tick(state, 11);
  assert.equal(state.groups.a.phase, "camping");
  assert.equal(state.groups.b.phase, "transit");
});

test("departures spread between route ends and wait when both ends have two fleets", () => {
  const state = kernel.createState();
  for (let i = 0; i < 6; i++) kernel.upsertTaskGroup(state, spec(`p${i}`), 0);
  kernel.tick(state, 1);
  assert.equal(Object.values(state.groups).filter(g => g.currentSystemID === 1).length, 2);
  assert.equal(Object.values(state.groups).filter(g => g.currentSystemID === 3).length, 2);
  assert.equal(Object.values(state.groups).filter(g => g.phase === "staging").length, 2);
});

test("incoming reservations send a roaming fleet toward the quieter route leg", () => {
  const state = kernel.createState();
  const moving = kernel.upsertTaskGroup(state, spec("moving"), 0).group;
  Object.assign(moving, { phase: "dwelling", routeCursor: 1, currentSystemID: 2 });
  for (const id of ["a", "b"]) {
    const group = kernel.upsertTaskGroup(state, spec(id), 0).group;
    Object.assign(group, { phase: "transit", routeCursor: 1, direction: 1, currentSystemID: 2,
      nextActionAtMs: 1000, presence: { keys: ["pirate-system:2", "pirate-arrival:3"] } });
  }
  kernel.rebuildIndexes(state);
  kernel.rebuildDeadlineHeap(state);
  kernel.tick(state, 1);
  assert.equal(moving.direction, -1);
  assert.equal(moving.presence.toSystemID, 1);
  assert.equal(moving.phase, "transit");
});

test("occupancy uses incoming reservations and observes their removal immediately", () => {
  const state = { presenceIndex: { "pirate-arrival:3": ["a", "b"] } };
  const occupancy = createOccupancy(state);
  const mover = { groupID: "mover", metadata: { family: "pirate" },
    route: { systemIDs: [1, 2, 3] }, routeCursor: 1, direction: 1 };
  for (let i = 0; i < 500; i++) assert.equal(occupancy.direction(mover, 1), -1);
  state.presenceIndex["pirate-arrival:3"].pop();
  assert.equal(occupancy.direction(mover, 1), 1, "released arrival slots are visible immediately");
});

test("kernel deadline processing never enumerates unrelated task groups", () => {
  const state = kernel.createState();
  for (let i = 0; i < 10000; i++) kernel.upsertTaskGroup(state, spec(`unrelated${i}`, {
    metadata: { family: "escort" }, timing: { initialDelay: 1000000 },
  }), 0);
  kernel.upsertTaskGroup(state, spec("pirate"), 0);
  let enumerations = 0;
  state.groups = new Proxy(state.groups, { ownKeys(target) { enumerations++; return Reflect.ownKeys(target); } });
  kernel.tick(state, 0);
  kernel.tick(state, 1);
  kernel.tick(state, 11);
  assert.equal(enumerations, 0);
});
