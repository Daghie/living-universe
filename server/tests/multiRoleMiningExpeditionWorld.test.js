"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("alternate-fit wings pass ore expedition admission and refit at home", { skip }, t => {
  const adapter = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  const original = adapter.createExpeditionRuntime;
  let ports;
  t.mock.method(adapter, "createExpeditionRuntime", dependencies => {
    ports = dependencies;
    return original(dependencies);
  });
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const now = Date.now();
  const state = runtime.plan.buildPopulationPlan(1000, now);
  runtime._testing.setRuntimeStateForTest(state, now);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const wing = Object.values(state.flights).find(flight => flight.family === "miner" &&
    flight.actorIDs.every(id => state.actors[id].miningFits?.ice) &&
    runtime.machines.miningRefits.check(flight.actorIDs.map(id => state.actors[id]), flight.homeStationID, "ice").success);
  assert.ok(wing, "the real population supplies an alternate-fit wing");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const targets = ["Veldspar", "Bitumens"].map(itemTypeIDByName);
  assert.ok(targets.every(id => id > 0));
  for (const family of ["ice", "gas"]) {
    assert.equal(runtime.machines.miningRefits.refitWing(wing, family, now + 10).success, true);
    const before = JSON.stringify(wing.actorIDs.map(id => state.actors[id]));
    const stock = ledger.factionResources.listBalances();
    for (const typeID of targets) assert.equal(ports.compatible(wing, typeID), true, `${family}:${typeID}`);
    assert.equal(JSON.stringify(wing.actorIDs.map(id => state.actors[id])), before,
      "admission reads do not refit or rewrite the crew");
    assert.deepEqual(ledger.factionResources.listBalances(), stock, "admission draws no equipment");
    assert.equal(ports.prepareMiner(wing, now + 11).success, true);
    assert.ok(wing.actorIDs.every(id => state.actors[id].miningFitRole === "ore"));
  }
  require("../src/gameStore").shutdown("multi-role-expedition-test");
});
