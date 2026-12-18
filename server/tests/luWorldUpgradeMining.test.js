"use strict";
const isolation = require("./helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData").linkWorldData();
const PHASE = process.env.EVEJS_TEST_UPGRADE_BELT_PHASE;
const MARKER = "/beltGenerationsKept";
const SYSTEM = 30001721; // Corridor: the deep-ore switch changes its catalog.

async function child() {
  assert.equal(reference.available, true, reference.reason);
  const database = require("../src/gameStore");
  const mining = require("../src/services/mining/miningRuntimeState");
  const asteroids = require("../src/space/asteroids/asteroidService");
  const belts = require("../src/space/asteroids/asteroidData").getBeltsForSystem(SYSTEM);
  const config = require("../src/config");
  config.livingEconomyEmpireDeepOresEnabled = PHASE !== "seed";
  database.ensureTable(mining.MINING_RUNTIME_TABLE);
  const pool = asteroids._testing.buildEnrichedSystemOrePool(SYSTEM).orePool.map(row => row.typeID);
  const loaded = { systemID: SYSTEM, staticEntities: [],
    addStaticEntity(entity) { this.staticEntities.push(entity); return true; },
    removeStaticEntity(id) { this.staticEntities = this.staticEntities.filter(row => row.itemID !== id); return true; } };
  let reset;
  if (PHASE === "seed" && process.env.EVEJS_TEST_UPGRADE_BELT_MARKED === "1") mining.resetPersistedBeltAsteroidState();
  if (PHASE === "reload") reset = mining.resetPersistedBeltAsteroidState();
  const types = {};
  for (const belt of belts) {
    asteroids._testing.populateBeltField(loaded, belt);
    types[belt.itemID] = mining.readPersistedBeltGeneration(SYSTEM, belt.itemID).typeIDs;
  }
  let partial;
  const file = path.join(isolation.storeRoot, "upgrade-belt-partial.json");
  if (PHASE === "seed") {
    const rock = loaded.staticEntities.find(row => row.beltID === belts[0].itemID && row.resourceSource !== "moon-belt");
    const before = mining.getMineableState(loaded, rock.itemID);
    assert.ok(before.remainingQuantity > 10);
    partial = { ...before, remainingQuantity: before.remainingQuantity - 7, lastCargoCommit: "upgrade-partial-689" };
    assert.equal(mining.writePersistedSystemEntity(SYSTEM, rock.itemID, partial), true);
    fs.writeFileSync(file, JSON.stringify(partial));
  } else {
    const original = JSON.parse(fs.readFileSync(file, "utf8"));
    partial = mining.readPersistedSystemEntities(SYSTEM)[String(original.entityID)] || null;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(database.flushTableSync(mining.MINING_RUNTIME_TABLE).success, true);
  console.log(JSON.stringify({ storeRoot: isolation.storeRoot, dataDir: isolation.dataDir, types, pool, partial, reset,
    marker: database.read(mining.MINING_RUNTIME_TABLE, MARKER).data || null }));
}

if (PHASE) {
  child().then(() => process.exit(0), error => { console.error(error.stack || error); process.exit(1); });
} else {
  const test = require("node:test");
  for (const marked of [false, true]) {
    test(`${marked ? "normal downtime" : "first boot with the owner ore redraw"}: belt generations follow the marker across flush/reload and a changed catalog`,
      { skip: reference.available ? false : reference.reason, timeout: 180_000 }, t => {
        let root;
        t.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });
        function run(phase, source) {
          const env = { ...process.env, EVEJS_TEST_UPGRADE_BELT_PHASE: phase, EVEJS_TEST_UPGRADE_BELT_MARKED: marked ? "1" : "0",
            EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: source ? "1" : "0" };
          delete env.EVEJS_TEST_STORE_ROOT;
          delete env.EVEJS_GAMESTORE_DATA_DIR;
          if (source) Object.assign(env, { EVEJS_TEST_STORE_ROOT: source.storeRoot, EVEJS_GAMESTORE_DATA_DIR: source.dataDir });
          const result = spawnSync(process.execPath, ["--max-old-space-size=1024", __filename], { env, encoding: "utf8", timeout: 120_000 });
          const opened = /opened attested throwaway store: (.+)[\\/]data \(/.exec(result.stdout || "");
          if (!root && opened) root = opened[1];
          assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
          assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
          const receipt = JSON.parse(result.stdout.trim().split("\n").findLast(line => line.startsWith("{")));
          root ||= receipt.storeRoot;
          return receipt;
        }
        const seed = run("seed"), reloaded = run("reload", seed);
        assert.equal(seed.marker !== null, marked);
        const DEEP = new Set([22, 17425, 17426, 1223, 17428, 17429]);
        assert.equal(seed.pool.some(id => DEEP.has(id)), false);
        assert.equal(reloaded.pool.some(id => DEEP.has(id)), true, "the catalog actually changed between processes");
        if (marked) {
          // A world already at marker version 2 keeps every saved ore type and rock slot; ordinary
          // downtime refills the mined rocks.
          assert.deepEqual(reloaded.types, seed.types, "saved belt generations retain every ore type and rock slot");
          assert.equal(reloaded.reset.generationsDropped, 0);
          assert.ok(reloaded.reset.generationsKept > 0);
          assert.equal(reloaded.partial, null, "documented normal downtime still refills ordinary belts");
          assert.ok(reloaded.reset.entitiesCleared > 0);
        } else {
          // Owner ore numbers (28 Nov 2026; decision 4 Dec 2026): the first boot on a world without
          // the marker draws every belt ONCE MORE under the new ore distribution and writes version 2.
          // The older generation and its partially mined rock are dropped with it, exactly once.
          assert.equal(reloaded.marker && reloaded.marker.version, 2, "the redraw marker is version 2");
          assert.ok(reloaded.reset.generationsDropped > 0, "the older generations are drawn again once");
          assert.equal(reloaded.reset.markerWritten, true);
          assert.ok(reloaded.reset.entitiesCleared > 0, "the older ordinary rocks are dropped with them");
          assert.equal(reloaded.partial, null, "the old half-mined row does not survive the redraw");
          const next = run("reload", reloaded);
          assert.equal(next.reset.generationsDropped, 0, "the redrawn world keeps its generations on the next boot");
          assert.ok(next.reset.generationsKept > 0);
        }
      });
  }
  test("a genuinely blank world only receives the adoption marker", () => {
    const database = require("../src/gameStore");
    const mining = require("../src/services/mining/miningRuntimeState");
    database.ensureTable(mining.MINING_RUNTIME_TABLE);
    const result = mining.resetPersistedBeltAsteroidState();
    assert.equal(result.entitiesCleared, 0);
    assert.equal(result.generationsDropped, 0);
    assert.equal(result.generationsKept, 0);
    assert.equal(result.markerWritten, true);
    assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).data.version, 2);
    assert.equal(mining.resetPersistedBeltAsteroidState().markerWritten, false);
  });
}
