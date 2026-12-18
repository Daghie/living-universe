"use strict";
const isolation = require("./helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const reference = require("./helpers/referenceData").linkWorldData();
const population = require("../../tools/lu-update/populationCompatibility");
const PHASE = process.env.EVEJS_TEST_WORLD_UPGRADE_BOOT_PHASE;
const NOW = 1_800_000_000_000;
const EXPECTED_FILE = "world-upgrade-continuity.json";
const STOCK_WITNESS_KEY = "luUpgradeContinuityWitness";
const STOCK_WITNESS = { corporationID: 1000003, reservedMaterials: [{ typeID: 34, quantity: 37 }], jobProgress: 0.375 };
function pick(record, fields) { return Object.fromEntries(fields.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]])); }
function projection(state) {
  return {
    actors: Object.fromEntries(Object.entries(state.actors).map(([id, actor]) => [id, pick(actor, [
      "actorID", "characterID", "corporationID", "homeCorporationID", "factionID", "pilotSkills", "miningFits", "droneBay",
      "tripsCompleted", "completedTrips", "miningHold", "industryJobID", "researchJobID", "upgradeOpaqueActorProgress",
    ])])),
    flights: Object.fromEntries(Object.entries(state.flights).map(([id, flight]) => [id, pick(flight, [
      "flightID", "actorIDs", "corporationID", "homeCorporationID", "factionID", "routeID", "dynamicRouteSpec",
      "cargoManifest", "industryJobID", "researchJobID", "upgradeOpaqueFlightProgress",
    ])])),
    upgradeOpaqueProgress: state.upgradeOpaqueProgress,
    cumulativeProgress: state.metrics.upgradeContinuityCounter,
  };
}

async function child() {
  assert.equal(reference.available, true, reference.reason);
  const { waitForSave, finishPendingSave } = require("./helpers/finishPending");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const database = require("../src/gameStore");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingBootStart } = require("../src/space/npc/ambientTraffic/livingBootStart");
  const { NOT_READY_CODE } = require("../src/space/npc/ambientTraffic/livingModuleHost");
  const lines = [];
  const success = () => ({ success: true, data: {} });
  const runtime = createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseEnabled: true, livingUniversePopulationSize: 1000,
      livingUniverseGenesisSliceMs: 1, xEveEnabled: false, livingConflictEnabled: false },
    log: { info: line => lines.push(String(line)), warn() {}, error() {}, debug() {} },
    spaceRuntime: { scenes: new Map(), startTicking() { throw new Error("This continuity boot must never tick"); } },
    chatRuntime: { syncSyntheticLocalMembers() {} },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: success,
      ensurePersistedAsteroidBaselines: success, flushPersistedBaselines: success },
  });
  const time = NOW + (PHASE === "first" ? 1000 : PHASE === "second" ? 2000 : 0);
  const outcome = await createLivingBootStart({
    skipReason: () => null, getRuntime: () => ({ startUpSlice: () => runtime.startUpSlice(time) }),
    notReadyCode: NOT_READY_CODE, wait: () => waitForSave("npcRuntimeState", "livingCorporationStock"),
    settleSaves: () => waitForSave("npcRuntimeState", "livingCorporationStock"),
    log: { info() {}, warn: line => lines.push(String(line)) },
  }).beforeListen();
  assert.equal(outcome.done, true, JSON.stringify({ outcome, lines }));
  assert.equal(outcome.persistenceSettled, true);
  let state = store.readState();
  const storeRoot = isolation.storeRoot;
  const expectedPath = path.join(storeRoot, EXPECTED_FILE);
  if (PHASE === "seed") {
    const actor = Object.values(state.actors).find(row => row.role === "miner");
    assert.ok(actor, "real genesis supplies a miner with a persistent identity");
    const flight = state.flights[actor.flightID];
    actor.miningHold = { ore: [{ typeID: 1230, quantity: 17, volume: 0.1, typeName: "Veldspar" }], volumeM3: 1.7 };
    actor.upgradeOpaqueActorProgress = { reservationID: "saved-job-689", completed: 0.625, wallet: 12345 };
    actor.liveEntityID = 900001;
    flight.upgradeOpaqueFlightProgress = { jobID: "freight-689", reservedQuantity: 17 };
    flight.entityIDs = [900001];
    flight.leadEntityID = 900001;
    flight.materialized = true;
    state.upgradeOpaqueProgress = { corporation: { treasury: 54321, production: { job: "corp-689", fraction: 0.375 } }, history: ["before-update"] };
    state.metrics.upgradeContinuityCounter = 89;
    // Exercise the legitimate replan path without changing population policy,
    // size, employers or ships: an unresolved old planning receipt fails the
    // exact-recovery gate and is recomputed from the same saved world.
    state.populationMigration.pendingFlightKeys = [{ key: "continuity-recheck", reason: "saved planning work", size: 1 }];
    assert.equal(store.writeState(state, { fullRewrite: true }).success, true);
    assert.equal(store.flushDurably({ caller: "test.upgrade-seed" }).success, true);
    await waitForSave("npcRuntimeState", "livingCorporationStock");
    state = store.readState();
    fs.writeFileSync(expectedPath, JSON.stringify({ projection: projection(state), actorID: actor.actorID, flightID: flight.flightID }));
  } else {
    const expected = JSON.parse(fs.readFileSync(expectedPath, "utf8"));
    // Runtime handles are deliberately discarded at restart. Persistent
    // identities, skills, individual ore custody and work progress are not.
    assert.equal(state.actors[expected.actorID].liveEntityID, 0);
    assert.deepEqual(state.flights[expected.flightID].entityIDs, []);
    assert.equal(state.flights[expected.flightID].leadEntityID, 0);
    assert.equal(state.flights[expected.flightID].materialized, false);
    assert.deepEqual(projection(state), expected.projection, `${PHASE} startup changed persistent world progress`);
    if (PHASE === "first") assert.ok(lines.some(line => /population reconciled/.test(line)), "the first boot exercised reconciliation");
    assert.equal(lines.some(line => /Created \d+ persistent actors/.test(line)), false, "the saved population was never regenerated");
    runtime._testing.markFullRewriteForTest();
    await finishPendingSave(() => runtime._testing.persistForTest(time + 1));
    await waitForSave("npcRuntimeState", "livingCorporationStock");
    state = store.readState();
    assert.deepEqual(projection(state), expected.projection, `${PHASE} durable save changed persistent world progress`);
    const witness = database.read("livingCorporationStock", "/" + STOCK_WITNESS_KEY);
    assert.equal(witness.success, true);
    assert.deepEqual(witness.data, STOCK_WITNESS);
  }
  console.log(JSON.stringify({ phase: PHASE, storeRoot, dataDir: isolation.dataDir, worldPath: database._sqliteDbPath,
    actors: Object.keys(state.actors).length, flights: Object.keys(state.flights).length,
    reconciled: lines.some(line => /population reconciled/.test(line)), done: outcome.done }));
}

if (PHASE) {
  child().then(() => process.exit(0), error => { console.error(error.stack || error); process.exit(1); });
} else {
  const test = require("node:test");
  test("a migrated population21 world preserves identities, custody and opaque progress through two real no-tick startup saves",
    { skip: reference.available ? false : reference.reason, timeout: 360_000 }, t => {
      let root;
      t.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });
      function run(phase, source) {
        const env = { ...process.env, EVEJS_TEST_WORLD_UPGRADE_BOOT_PHASE: phase, EVEJS_TEST_STORE_KEEP: "1",
          EVEJS_TEST_STORE_ISOLATED: source ? "1" : "0" };
        delete env.EVEJS_TEST_STORE_ROOT;
        delete env.EVEJS_GAMESTORE_DATA_DIR;
        if (source) Object.assign(env, { EVEJS_TEST_STORE_ROOT: source.storeRoot, EVEJS_GAMESTORE_DATA_DIR: source.dataDir });
        const result = spawnSync(process.execPath, ["--max-old-space-size=1536", __filename],
          { env, encoding: "utf8", timeout: 120_000 });
        // Keep cleanup ownership even if a child fails before its final receipt.
        const opened = /opened attested throwaway store: (.+)[\\/]data \(/.exec(result.stdout || "");
        if (!root && opened) root = opened[1];
        assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        const receipt = JSON.parse(result.stdout.trim().split("\n").findLast(line => line.startsWith("{")));
        root ||= receipt.storeRoot;
        return receipt;
      }
      const seed = run("seed");
      const db = new DatabaseSync(seed.worldPath);
      try {
        const saved = population.readPopulationSnapshot({ db });
        assert.equal(saved.ok, true, saved.reason);
        const put = db.prepare("INSERT INTO npcRuntimeState(key,json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json");
        put.run("livingUniverse", JSON.stringify(saved.state));
        for (const key of population.MUTABLE_ROW_ROOTS) db.prepare("DELETE FROM npcRuntimeState WHERE key=? OR (key>=? AND key<?)").run(key, key + "\x1f", key + " ");
        db.prepare("INSERT INTO livingCorporationStock(key,json) VALUES (?,?)").run(STOCK_WITNESS_KEY, JSON.stringify(STOCK_WITNESS));
        const legacy = population.readPopulationSnapshot({ db });
        assert.equal(legacy.contract.storageSchemaVersion, 1);
        const migration = require("../../tools/lu-update/migrations/0001-world-continuity-baseline");
        assert.equal(migration.check(db).ok, true);
        db.exec("BEGIN IMMEDIATE");
        migration.apply(db);
        db.exec("COMMIT");
        const migrated = population.readPopulationSnapshot({ db });
        assert.equal(migrated.contract.storageSchemaVersion, 6);
        assert.equal(migrated.preservationHash, legacy.preservationHash);
      } finally { db.close(); }
      const first = run("first", seed), second = run("second", seed);
      assert.equal(first.actors, seed.actors);
      assert.equal(second.actors, seed.actors);
      assert.equal(first.flights, seed.flights);
      assert.equal(second.flights, seed.flights);
    });
}
