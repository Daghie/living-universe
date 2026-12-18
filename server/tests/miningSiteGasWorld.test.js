"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true, durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { waitForSave } = require("./helpers/finishPending");
const reference = require("./helpers/referenceData").linkWorldData();
const { buildGasFixture, closeFixture } = require("./fixtures/gasHarvestingFixture.cjs");

test("a real gas wing drains all requested gas rather than stopping at the requested quantity and unloads it once", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = await buildGasFixture(isolation.storeRoot, { units: 7, wanted: 1, waitForRefit: true });
  t.after(closeFixture);
  let at = f.now;
  for (let i = 0; i < 120 && f.flight.gasExpedition; i++) {
    f.runtime.journeys.tick(f.space, f.flight, at);
    f.runtime.gasHarvesting.tick(at);
    await waitForSave("npcRuntimeState", "miningRuntimeState");
    await f.economy._testing.processPendingMiningDeposits(f.state, new Map(), at);
    at = Math.max(at + 60_000, Number(f.flight.nextTransitionAtMs) || at);
  }
  assert.equal(f.flight.gasExpedition, undefined, JSON.stringify(f.flight));
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  assert.equal(dungeon.getInstance(f.site.instanceID).spawnState.miningRockRemainingByID[f.cloud.cloudID], 0);
  assert.equal(f.ledger.factionResources.available(f.req.factionID, f.req.typeID, f.destination.stationID), 7);
  const deposits = Object.values(f.economyState.miningDeposits);
  assert.equal(deposits.length, 1);
  assert.equal(deposits[0].oreUnits, 7);
  assert.equal((f.miner.miningHold?.ore || []).length, 0);
  await f.economy._testing.processPendingMiningDeposits(f.state, new Map(), at);
  assert.equal(f.ledger.factionResources.available(f.req.factionID, f.req.typeID, f.destination.stationID), 7);
});
