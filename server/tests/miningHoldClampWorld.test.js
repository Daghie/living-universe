"use strict";
// b35 world lane: REAL hulls through the REAL resolveActorFittedProfile (needs the static universe:
// `npm --prefix server run test:world`). The fast rows with stubbed profiles are in miningHoldClamp.test.js.
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const worldData = require("./helpers/referenceData").linkWorldData();
const skip = worldData.available ? false : worldData.reason;
const { build, volumeOf, SYSTEM, world, fitted } = require("./helpers/miningHoldHarness");

// A real big hull through the REAL resolveActorFittedProfile (reference data, no profile mock).
const ORCA = 28606;
test("a real Orca: capacity is its own ore hold; a full hold is untouched, a hold above it is clamped to it", { skip }, t => {
  const probe = world.actor("probe", { shipTypeID: ORCA, profileID: null, currentSystemID: SYSTEM });
  const real = fitted.resolveActorFittedProfile(probe);
  const oreHold = Number(real && real.holdCapacities && real.holdCapacities.generalMining) || 0;
  assert.equal(real.source, "fitted", `the Orca resolved as ${real.source}: ${real.fallbackReason}`);
  assert.ok(oreHold >= 100_000, `the Orca's resolved ore hold is ${oreHold} m3`);
  const fit = build(t, { quantity: Math.floor(oreHold * 0.9 / 0.1), shipTypeID: ORCA, realProfile: true }); // 90% of the hold
  fit.runtime.machines.completeVirtualMiningDuty(fit.options.spaceRuntime, fit.route, fit.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) assert.equal(fit.state.actors[id].miningHold.ore[0].quantity, Math.floor(oreHold * 0.9 / 0.1), `${id} full-ish hold untouched`);
  assert.deepEqual(fit.warns.filter(line => line.startsWith("[MiningHold]")), []);
  const over = build(t, { quantity: Math.floor(oreHold * 3 / 0.1), shipTypeID: ORCA, realProfile: true });
  over.runtime.machines.completeVirtualMiningDuty(over.options.spaceRuntime, over.route, over.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) {
    const volume = volumeOf(over.state.actors[id]);
    assert.ok(volume > oreHold * 0.95 && volume <= oreHold, `${id} holds ${volume} m3 against an ore hold of ${oreHold}`);
  }
});

// A real hull with NO ore hold (an Iteron Mark V hauler): its cargo (+ fleet hangar) is the hold for ore.
// The cycle and the clamp must use the same number for the same actor.
const ITERON_V = 657;
test("a real no-ore-hold hull: the cycle's capacity equals the clamp's, and a hold over it is clamped to it", { skip }, t => {
  const probe = world.actor("probe", { shipTypeID: ITERON_V, profileID: null, currentSystemID: SYSTEM });
  const real = fitted.resolveActorFittedProfile(probe);
  const general = (Number(real.cargoCapacityM3) || 0) + (Number(real.fleetHangarM3) || 0);
  assert.equal(real.source, "fitted", `the hull resolved as ${real.source}: ${real.fallbackReason}`);
  assert.ok(general > 0, `the hull's general holds resolve (${general} m3)`);
  assert.ok(!(Number(real.holdCapacities && real.holdCapacities.generalMining) > 0), "this hull has no ore hold");
  const f = build(t, { quantity: Math.floor(general * 3 / 0.1), shipTypeID: ITERON_V, realProfile: true });
  f.runtime.machines.completeVirtualMiningDuty(f.options.spaceRuntime, f.route, f.state.flights.miners, 2000);
  assert.ok(f.seen.capacities.length >= 1 && f.seen.capacities.every(c => c === general), `the cycle was given ${f.seen.capacities} against ${general}`);
  for (const id of ["m1", "m2"]) {
    const volume = volumeOf(f.state.actors[id]);
    assert.ok(volume > general * 0.95 && volume <= general, `${id} holds ${volume} m3 against ${general}`);
  }
  const fits = build(t, { quantity: Math.floor(general * 0.8 / 0.1), shipTypeID: ITERON_V, realProfile: true });
  fits.runtime.machines.completeVirtualMiningDuty(fits.options.spaceRuntime, fits.route, fits.state.flights.miners, 2000);
  for (const id of ["m1", "m2"]) assert.equal(fits.state.actors[id].miningHold.ore[0].quantity, Math.floor(general * 0.8 / 0.1), `${id} legal hold untouched`);
});

