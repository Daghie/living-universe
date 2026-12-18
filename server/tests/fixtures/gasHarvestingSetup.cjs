"use strict";
if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") throw Error("SCRATCH_STORE_REQUIRED");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const isolation = { storeRoot: path.dirname(process.argv[2]) };
(async () => {
  const { universeStore, economyStore, economy, runtime, space, state, economyState,
    miner, support, flight, site, cloud, route, req, now, systemID, destination } =
    require("./gasHarvestingFixture.cjs").buildGasFixture(isolation.storeRoot);
  const dungeon = require("../../src/services/dungeon/dungeonRuntime");
  const gasSites = require("../../src/_secondary/gasSites");
  const scene = space.ensureScene(systemID), broadcast = scene.broadcastAddBalls;
  scene.broadcastAddBalls = () => {}; scene.sessions.set(999999, {});
  let tick = now;
  try {
    for (let i = 0; i < 8 && !flight.materialized; i++) {
      runtime.journeys.tick(space, flight, tick); tick = Math.max(tick + 1000, flight.nextTransitionAtMs || tick);
    }
    assert.equal(flight.materialized, true); assert.ok(scene.getEntityByID(miner.liveEntityID));
    assert.equal(Object.keys(economyState.miningDeposits).length, 0);
    scene.sessions.delete(999999);
    for (let i = 0; i < 60 && flight.gasExpedition.status !== "mining"; i++) {
      runtime.journeys.tick(space, flight, tick); runtime.gasHarvesting.tick(tick);
      tick = Math.max(tick + 1000, flight.nextTransitionAtMs || tick);
    }
    assert.equal(flight.gasExpedition.status, "mining", JSON.stringify(flight.gasExpedition));
    assert.equal(flight.materialized, false, "production journey hands the observed hull over before virtual extraction");
    const custody = { worldCreatedAtMs: state.createdAtMs, actorID: miner.actorID, flightID: flight.flightID,
      issueToken: miner.stockReservationID, generation: miner.stockGeneration, ownerID: req.missionID };
    const merge = dungeon.mergeSpawnState;
    dungeon.mergeSpawnState = (...args) => { const result = merge(...args);
      if (args[1].gasExtraction === null) throw Error("fixture lost source commit reply"); return result; };
    try { assert.throws(() => gasSites.transfer({ instanceID: site.instanceID, cloudID: cloud.cloudID,
      before: 2, debit: 1, quantity: 1, typeID: cloud.typeID, custody, nowMs: tick }), /lost source commit reply/); }
    finally { dungeon.mergeSpawnState = merge; }
    assert.equal(miner.miningHold.ore[0].quantity, 1); assert.ok(miner.gasCargoReceipt);
    assert.equal(dungeon.getPersistedInstance(site.instanceID).spawnState.miningRockRemainingByID[cloud.cloudID], 1);
    assert.equal(universeStore.writeState(state, { force: true, fullRewrite: true }).success, true);
    assert.equal(universeStore.flushDurably().success, true);
    assert.equal(economyStore.writeState(economyState, { force: true, fullRewrite: true }).success, true);
    assert.equal(economyStore.flushDurably().success, true);
    const fixture = process.argv[2];
    fs.writeFileSync(fixture, JSON.stringify({ route, siteID: site.instanceID, cloudID: cloud.cloudID,
      typeID: cloud.typeID, flightID: flight.flightID, minerID: miner.actorID, factionID: 500001,
      stationID: destination.stationID, tick }));
    await new Promise(resolve => setImmediate(resolve));
    await require("../../src/services/killmail/killmailPostCommitPipeline").shutdown();
    const store = require("../../src/gameStore"); assert.equal(store.flushAllSync().success, true);
    await store._shutdownPersistenceWorkerForTests(); store._closeSqliteForTests();

    process.stdout.write("GAS_HARVEST_SETUP=" + fs.readFileSync(fixture, "utf8") + "\n");
  } finally { scene.sessions.delete(999999); scene.broadcastAddBalls = broadcast; }
})().catch(error => { console.error(error); process.exitCode = 1; });
