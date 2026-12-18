"use strict";
// T2 item C (b29 perf, 20 Nov 2026): the 15 s pirate mining call held the game
// thread 28 ms (p50) / 224 ms (max) at 10k pilots. L14 budgets the launch
// attempts only; the plan of a fresh pass (scan, ice priority, belt index, supply
// targets) came on top of the first attempts in the same call. Now a plan that
// spent the slice ends the slice before its first attempt; the next slice launches.
// The descriptor also runs the deposit update, the Curse-site update and the
// dispatch as three host stages, with the faults of the old nested finally.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createPirateMining } = require("../src/_secondary/pirateMining");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");

// After pirateMiningSlices.test.js: `count` ready ore wings in system 1, `belts` free belts per system 1-3.
function fixture({ count = 8, sliceMs = 0, attemptMs = 4, planMs = 30, belts = 4 } = {}) {
  const flights = {}, calls = { site: 0, plans: 0 };
  let now = 0;
  for (let i = 0; i < count; i++) {
    flights[`w${i}`] = { flightID: `w${i}`, family: "miner", rung: 3, homeFactionID: 500020 + (i % 2),
      homeCorporationID: 1000157, currentSystemID: 1, operationalBaseStationID: 10, phase: "docked",
      actorIDs: [i, i + 100], pirateMining: { resource: "ore" } };
  }
  const state = { flights };
  const beltList = id => Array.from({ length: belts }, (_, b) => ({ itemID: id * 100 + b, position: { x: b, y: 0, z: 0 } }));
  const dispatchBelts = createMiningBeltDispatch({ flights: () => flights, belts: id => [1, 2, 3].includes(Number(id)) ? beltList(id) : [],
    mineables: ({ systemID }) => beltList(systemID).map(b => ({ beltID: b.itemID, remainingQuantity: 5, yieldTypeID: 1230 })),
    snapshots: () => [{ typeID: 1230 }], compatible: (s, r) => s.typeID === r.yieldTypeID });
  const d = { state: () => state, mark() {}, holdUnits: () => 0, supplied: () => true, beltDispatch: dispatchBelts,
    clock: () => now, sliceMs: () => sliceMs, releaseOrdinaryOrder() {}, prioritizeIce: () => null, markMeta() {},
    destinations: () => [1, 2, 3].map(systemID => ({ systemID, systemIDs: [1, systemID] })),
    // The plan: once a minute, and the expensive part of a fresh pass.
    supplyTargets: () => { calls.plans++; now += planMs; return new Map(); },
    site(systemID, _moon, typeID, selection) {
      calls.site++; now += attemptMs;
      const picked = selection.pass.select(selection.miner, { systemID, resourceFamily: "ore", kind: "duty" },
        selection.nowMs, { first: true, pirate: true });
      selection.reason = picked.reason;
      return picked.belt && { systemID, anchorID: picked.belt.itemID, dutyAnchorID: picked.belt.itemID,
        resourceFamily: "ore", kind: "duty", typeID };
    },
    journeys: { assign(id, journey) { flights[id].missionJourney = journey; return { success: true }; } },
  };
  const dispatch = createPirateMining(d);
  return { flights, calls, dispatch, get now() { return now; } };
}
const launched = f => Object.values(f.flights).filter(w => w.lowsecExpedition)
  .map(w => `${w.flightID}@${w.lowsecExpedition.site.systemID}:${w.lowsecExpedition.site.anchorID}`).sort();

test("a plan that spent the slice ends that slice before its first launch attempt", () => {
  const f = fixture({ sliceMs: 10, planMs: 30 });
  f.dispatch(0);
  assert.equal(f.calls.plans, 1);
  assert.equal(f.calls.site, 0, "no attempt stacked on the 30 ms plan");
  assert.equal(f.now, 30);
  assert.equal(f.dispatch.pending(), true);
  let t = 1_000;
  while (f.dispatch.pending() && t < 60_000) {
    const before = f.now;
    f.dispatch.resume(t); t += 1_000;
    assert.ok(f.now - before <= 10 + 4, `slice spent ${f.now - before} ms`);
  }
  assert.equal(f.calls.plans, 1, "the plan is kept, not made again");
  assert.equal(launched(f).length, 8);
});

test("a cheap plan still launches in the same slice; a cut plan launches what one pass launches", () => {
  const cheap = fixture({ sliceMs: 10, planMs: 2 });
  cheap.dispatch(0);
  assert.ok(cheap.calls.site >= 1, "a plan inside the budget does not cost a slice");
  const whole = fixture({ count: 10, sliceMs: 0, belts: 3 });
  whole.dispatch(0);
  const cut = fixture({ count: 10, sliceMs: 10, belts: 3 });
  cut.dispatch(0);
  for (let t = 1_000; cut.dispatch.pending() && t < 60_000; t += 1_000) cut.dispatch.resume(t);
  assert.deepEqual(launched(cut), launched(whole));
  assert.equal(launched(whole).length, 9);
});

// The descriptor's three stages against a stand-in runtime.
function stages(parts) {
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const descriptorPath = require.resolve("../src/space/npc/ambientTraffic/livingModules/pirateMining");
  const saved = require.cache[runtimePath];
  delete require.cache[descriptorPath];
  require.cache[runtimePath] = { id: runtimePath, filename: runtimePath, loaded: true, exports: { expeditions: { pirateParts: parts } } };
  const descriptor = require(descriptorPath);
  return { descriptor, restore() {
    delete require.cache[descriptorPath];
    if (saved) require.cache[runtimePath] = saved; else delete require.cache[runtimePath];
  } };
}
function runStages(descriptor, nowMs) {
  for (const stage of descriptor.stages) assert.notEqual(stage.run({ nowMs }), true);
}

test("the three stages run in the old order with the pass time, and fault like the nested finally", () => {
  const order = [];
  const fail = new Set();
  const parts = Object.fromEntries(["deposits", "curseSites", "dispatch"].map(name => [name, nowMs => {
    order.push(`${name}:${nowMs}`);
    if (fail.has(name)) throw new Error(name);
  }]));
  const { descriptor, restore } = stages(parts);
  try {
    assert.deepEqual(descriptor.stages.map(s => s.id), ["deposits", "curseSites", "dispatch"]);
    runStages(descriptor, 15_000);
    assert.deepEqual(order, ["deposits:15000", "curseSites:15000", "dispatch:15000"]);
    // A deposit fault: the Curse sites and the dispatch still run; the fault is raised at the end.
    order.length = 0; fail.add("deposits");
    assert.throws(() => runStages(descriptor, 30_000), /deposits/);
    assert.deepEqual(order, ["deposits:30000", "curseSites:30000", "dispatch:30000"]);
    // Both updates fault: the later one is raised (finally replaces the earlier).
    order.length = 0; fail.add("curseSites");
    assert.throws(() => runStages(descriptor, 45_000), /curseSites/);
    assert.equal(order.length, 3);
    // The dispatch faults too: its fault is raised.
    fail.add("dispatch");
    assert.throws(() => runStages(descriptor, 60_000), /dispatch/);
    // A clean pass after faults raises nothing.
    fail.clear(); order.length = 0;
    runStages(descriptor, 75_000);
    assert.equal(order.length, 3);
  } finally { restore(); }
});
