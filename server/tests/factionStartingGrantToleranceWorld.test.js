"use strict";
// 101 FA-1 / FA-2 on a real new world: one pilot with no home station, or one manufacturer station missing from
// world data, never stops the genesis (and so never stops the Living Universe start).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");
const logger = require("../src/utils/logger");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const T1 = 1_700_000_000_000;

function fixtureTest(name, run) {
  return test(name, { skip, timeout: 170000 }, async t => createFixtureSaveRetry(t, {
    resetFixture: () => require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger().clear(),
    resetTables: ["livingCorporationStock"],
  })(() => run(t)));
}
function fresh() {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  runtime.machines.getCorporationStockLedger().clear();
  return { runtime, state };
}

fixtureTest("101-a new world: one pilot without a home station is skipped; genesis finishes and the others are granted", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  const actors = Object.values(state.actors), bad = actors.find(actor => actor.role === "combat");
  bad.homeStationID = 0;
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1);
  assert.ok(result.granted >= actors.length - 1 - 5, "the other pilots are granted");
  assert.ok(result.ammoGranted > 0, "ammo is still granted");
  assert.equal(warns.filter(line => line.includes("Starting ammo") && line.includes(String(bad.actorID))).length, 1);
});

fixtureTest("101-c new world: a manufacturer station removed from world data warns and genesis still finishes", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  const maker = Object.values(state.actors).find(actor => actor.role === "manufacturer");
  const stationID = 987654321; // a workplace a data update dropped; the pilot's home station still exists
  maker.manufacturerWorkplaceStationID = stationID;
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1);
  assert.ok(result.salvageFactions >= 1, "salvage is still granted to factions with a workplace");
  assert.equal(warns.filter(line => line.includes("Starting salvage") && line.includes(String(stationID))).length, 1);
});

// Reviewer finding 1 (REPRODUCED probe P1): a pilot HOME removed from world data must not roll back the genesis.
fixtureTest("101-d new world: one pilot whose home station was removed from world data is skipped; genesis finishes", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  const actors = Object.values(state.actors), bad = actors.find(actor => actor.role === "combat");
  bad.homeStationID = 987654321;
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1);
  assert.ok(result.granted >= actors.length - 1 - 5, "the other pilots are granted");
  assert.ok(result.ammoGranted > 0, "ammo is still granted");
  assert.equal(warns.filter(line => line.includes(String(bad.actorID)) && line.includes("987654321")).length >= 1, true);
  assert.equal(warns.filter(line => line.includes("Starting hull grant") && line.includes(String(bad.actorID))).length, 1);
});
