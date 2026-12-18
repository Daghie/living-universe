"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { startBusyFlush, writeBusyFixture } = require("./helpers/busyFlush");
const { setTimeout: delay } = require("node:timers/promises");
const skip = reference.available ? false : reference.reason;

// Owner decision C2, 29 Oct 2026: a moon rock behaves like an ordinary belt rock.
// Its cycle debit is written to the table and saved by the ordinary flush; it
// never waits for a save to be idle, so a busy store cannot pause moon mining.
test("a native moon cycle debits its rock and passes the busy gate while another table saves", { skip }, async () => {
  const mining = require("../src/services/mining/miningRuntimeState");
  const miningRuntime = require("../src/services/mining/miningRuntime");
  const repo = require("../src/gameStore");
  const world = require("../src/space/worldData"), lowsec = require("../src/services/mining/lowsecResourcePolicy");
  let found = null;
  for (const system of world.getSolarSystems()) {
    if (lowsec.resolveSystemResourceBand(system.solarSystemID) !== "highsec") continue;
    const belt = world.getAsteroidBeltsForSystem(system.solarSystemID).find(row => lowsec.moonBelts.occupied(Number(row.itemID), "highsec"));
    if (belt) { found = { systemID: system.solarSystemID, belt }; break; }
  }
  assert.ok(found, "an occupied highsec moon belt exists");
  const { systemID, belt } = found;
  repo.ensureTable(mining.MINING_RUNTIME_TABLE);
  const deadline = Date.now() + 10_000;
  for (;;) {                       // slot setup is the one fence; let it finish on a quiet store
    try { mining.getMoonBeltEntities(systemID, belt); break; }
    catch (error) { if (error.pending !== true || Date.now() > deadline) throw error; await delay(10); }
  }
  const generated = require("../src/space/asteroids/asteroidService").buildSystemAsteroidEntities(systemID, { beltIDs: [belt.itemID] }).data.entities;
  const moon = generated.filter(row => row.resourceSource === "moon-belt");
  const byID = new Map(generated.map(row => [row.itemID, row]));
  const scene = { systemID, staticEntities: generated, getEntityByID: id => byID.get(id),
    broadcastDestinyUpdates() {}, clearAllTargetingForEntity() {} };
  mining.ensureSceneMiningState(scene);
  const target = moon[0], before = mining.getMineableState(scene, target.itemID).remainingQuantity;

  // Another table's batch is in flight and the mining table is queued behind it.
  startBusyFlush(repo, "npcRuntimeState");
  writeBusyFixture(repo, mining.MINING_RUNTIME_TABLE, 1);
  assert.equal(repo.isTableFlushInFlight(), true);

  assert.equal(miningRuntime.isMiningCyclePending, undefined, "the moon busy gate is gone");
  const result = mining.applyMiningDelta(scene, target, 7, 1, { nowMs: 1000 });
  assert.equal(result.success, true, `cycle refused: ${result.errorMsg}`);
  assert.equal(mining.getMineableState(scene, target.itemID).remainingQuantity, before - 8);
  assert.equal(mining.readPersistedSystemEntities(systemID)[target.itemID].remainingQuantity, before - 8);
  const second = mining.applyMiningDelta(scene, target, 7, 1, { nowMs: 2000 });
  assert.equal(second.success, true);
  assert.equal(mining.getMineableState(scene, target.itemID).remainingQuantity, before - 16);
  await repo.waitForTableFlush(mining.MINING_RUNTIME_TABLE);
});
