"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// Danger map and haulers on the real gate graph (owner Idea 10): a faction freight route is planned
// around its red systems at departure, re-planned at each gate, still ends at its destination, and
// the job keeps the route it is really on.

const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { fixture, travel, NOW } = require("./helpers/haulerRange");
const root = "../src/space/npc/ambientTraffic/";
const { createDangerMap, setSharedForTests, RED_MS } = require("../src/_secondary/livingDangerMap");
const FACTION = 500011;

function installMap(clock) {
  const lines = [];
  const map = createDangerMap({ now: () => clock.t, log: (f) => lines.push(f) });
  setSharedForTests(map);
  return { map, lines };
}

test("buildRouteSpec: detours around a red interior system, destination still visited, expires with the red", { skip }, () => {
  const clock = { t: NOW };
  const { map } = installMap(clock);
  const planner = require(root + "livingEconomyRoutePlanner");
  const catalog = require(root + "livingEconomyCatalog");
  const topology = require("../src/services/market/marketTopology");
  try {
    const source = catalog.getStation(60012745), destination = catalog.getStation(60013069);
    const plain = planner.buildRouteSpec(source, destination, FACTION);
    assert.ok(plain && plain.systemIDs.length > 4);
    const interior = plain.systemIDs.slice(1, -1);
    const redID = interior.find((id) => topology.getShortestPath(source.systemID, destination.systemID, { avoidSystems: [id] }).length > 1);
    assert.ok(redID, "some interior system has another way around");
    map.onAttack({ factionID: FACTION, systemID: redID, atMs: clock.t });
    const detour = planner.buildRouteSpec(source, destination, FACTION);
    assert.ok(!detour.systemIDs.includes(redID), "avoids the red system");
    assert.equal(detour.systemIDs[0], source.systemID);
    assert.equal(detour.systemIDs.at(-1), destination.systemID, "destination still visited");
    assert.notEqual(detour.routeID, plain.routeID, "a distinct route id for the detour");
    // cached while valid
    assert.equal(planner.buildRouteSpec(source, destination, FACTION), detour);
    // another faction (no red) keeps the plain path
    assert.deepEqual(planner.buildRouteSpec(source, destination, FACTION + 1).systemIDs, plain.systemIDs);
    // the destination red: still visited
    map.onAttack({ factionID: FACTION, systemID: destination.systemID, atMs: clock.t });
    assert.equal(planner.buildRouteSpec(source, destination, FACTION).systemIDs.at(-1), destination.systemID);
    // the detour stops when the danger ends
    clock.t += RED_MS + 1000;
    assert.deepEqual(planner.buildRouteSpec(source, destination, FACTION).systemIDs, plain.systemIDs);
  } finally {
    setSharedForTests(null);
  }
});

test("a freight hauler that meets a red system ahead takes another way at the gate and still delivers", { skip }, async () => {
  const clock = { t: NOW };
  const { map, lines } = installMap(clock);
  const topology = require("../src/services/market/marketTopology");
  try {
    const ctx = fixture({ berthStationID: 60012745 });
    const f = ctx.hauler;
    assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
    let now = await travel(ctx, () => Boolean(f.freightJobID), NOW + 16000);
    const job = ctx.eco.jobs[f.freightJobID];
    // let it leave the dock and cross the first gates
    now = await travel(ctx, () => f.currentNodeIndex >= 2, now, { plan: false });
    const route = ctx.universe.plan.getRouteDefinition(f.routeID);
    const ahead = route.systemIDs.slice(f.currentNodeIndex + 1, -1);
    const redID = ahead.find((id) => topology.getShortestPath(f.currentSystemID, route.systemIDs.at(-1), { avoidSystems: [id] }).length > 1);
    assert.ok(redID, "a system ahead that can be avoided");
    clock.t = now;
    map.onAttack({ factionID: FACTION, systemID: redID, atMs: now });
    const visited = new Set();
    const watch = () => { visited.add(f.currentSystemID); return job.status === "delivered"; };
    await travel(ctx, watch, now, { plan: false });
    assert.equal(visited.has(redID), false, "never entered the red system");
    assert.equal(job.status, "delivered");
    assert.equal(job.routeID, f.routeID, "the job's route is the route the flight is on");
    assert.ok(lines.length >= 1);
  } finally {
    setSharedForTests(null);
  }
});
