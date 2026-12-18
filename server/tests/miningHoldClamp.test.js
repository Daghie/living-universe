"use strict";
// b35: a wing's hold can never exceed what its hulls carry. A virtual duty whose frozen allocations are
// far above the hull (the 799,998-unit deposit SFB4 saw) is clamped to the hull's capacity - here the
// 5,000 m3 fallback, since the stubbed profile has no hold - and logged once per flight.
// The two real-hull rows (static universe) are in miningHoldClampWorld.test.js.
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { build, volumeOf, SYSTEM, world, fitted } = require("./helpers/miningHoldHarness");


test("a virtual duty far above the hull is clamped to the hull's capacity and logged once", t => {
  const f = build(t, { quantity: 400_000 }); // 40,000 m3 each without a clamp
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) {
    const volume = volumeOf(f.state.actors[id]);
    assert.ok(volume > 0, `${id} keeps what fits`);
    assert.ok(volume <= 5_000, `${id} holds ${volume} m3, over the 5,000 m3 fallback`);
  }
  assert.equal(f.warns.filter(line => line.startsWith("[MiningHold] flight miners")).length, 1, "one line per flight");
});

test("a hold that fits the hull is left exactly as mined", t => {
  const f = build(t, { quantity: 20_000 }); // 2,000 m3 each, under the fallback
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) assert.equal(f.state.actors[id].miningHold.ore[0].quantity, 20_000, id);
  assert.deepEqual(f.warns.filter(line => line.startsWith("[MiningHold]")), []);
});

test("a full legal ore hold (35,000 m3) is untouched", t => {
  const f = build(t, { quantity: 300_000, profile: { holdCapacities: { generalMining: 35_000 }, cargoCapacityM3: 400 } }); // 30,000 m3 each
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) assert.equal(f.state.actors[id].miningHold.ore[0].quantity, 300_000, id);
  assert.deepEqual(f.warns.filter(line => line.startsWith("[MiningHold]")), []);
});

test("no ore hold, cargo 3,000 + fleet hangar 40,000: 30,000 m3 of ore is legal and untouched", t => {
  const f = build(t, { quantity: 300_000, profile: { source: "fitted", cargoCapacityM3: 3_000, fleetHangarM3: 40_000 } });
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) assert.equal(f.state.actors[id].miningHold.ore[0].quantity, 300_000, id);
  assert.deepEqual(f.warns.filter(line => line.startsWith("[MiningHold]")), []);
});

test("a hull with an ore hold is clamped to that hold, not to the 5,000 fallback", t => {
  const f = build(t, { quantity: 800_000, profile: { holdCapacities: { generalMining: 35_000 } } }); // 80,000 m3 each
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) {
    const volume = volumeOf(f.state.actors[id]);
    assert.ok(volume > 30_000 && volume <= 35_000, `${id} holds ${volume} m3`);
  }
});

test("a profile resolver that throws never reaches mining: 5,000 m3 fallback, one warn per ship type, deposit still created", t => {
  const f = build(t, { quantity: 400_000, resolverThrows: true });
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) {
    const volume = volumeOf(f.state.actors[id]);
    assert.ok(volume > 0 && volume <= 5_000, `${id} holds ${volume} m3 (fallback 5,000)`);
  }
  assert.equal(f.warns.filter(line => line.includes("did not resolve")).length, 1, "one line per ship type");
});
