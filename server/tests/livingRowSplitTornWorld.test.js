"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { finishPendingSave } = require("./helpers/finishPending");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// The played world must never be started from defaults, or saved over, because its rows are torn
// between two layouts. A save torn the other way round (a new meta row beside an old manifest: the
// older rows it replaced are gone) is refused: the population does not start, one ERROR names the
// backup restore, and not one row is written, on this start or any later one.

const MANIFEST = "/livingUniverseStorageV2";

function harness() {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const database = require("../src/gameStore");
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const dependencies = { config,
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
      flushPersistedBaselines: () => ({ success: true }),
    } };
  const open = async (now) => {
    const runtime = universe.createLivingUniverseRuntime(dependencies);
    await finishPendingSave(() => runtime.pass.open({ scenes: new Map() }, now), {
      pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
    });
    return runtime;
  };
  return { store, database, open };
}

function universeRows(database) {
  const table = database.read("npcRuntimeState", "/").data;
  return JSON.stringify(Object.keys(table).filter(key => key.startsWith("livingUniverse")).sort()
    .map(key => [key, table[key]]));
}

test("a save torn between row layouts does not start the population and is never written over", { skip, timeout: 170000 }, async t => {
  const { store, database, open } = harness();
  const T = 1720000000000;
  await open(T);
  const built = store.readState();
  assert.ok(Object.keys(built.actors).length >= 1000);
  assert.equal(database.read("npcRuntimeState", MANIFEST).data.storageSchemaVersion, 6);   // 6 since L11 lever A (e29e6509b)

  // The new meta row is there; the manifest is the older layout's.
  const manifest = { ...database.read("npcRuntimeState", MANIFEST).data, storageSchemaVersion: 2 };
  delete manifest.rowSplitRevision;
  assert.equal(database.write("npcRuntimeState", MANIFEST, manifest, { force: true }).success, true);
  const before = universeRows(database);
  const writes = t.mock.method(store, "writeState");

  await assert.rejects(() => open(T + 1000), /LIVING_UNIVERSE_ROW_SPLIT_TORN/);
  await assert.rejects(() => open(T + 2000), /LIVING_UNIVERSE_ROW_SPLIT_TORN/, "it keeps refusing on every start");
  assert.equal(writes.mock.callCount(), 0, "the population attempted no save");
  assert.equal(universeRows(database), before, "not one Living Universe row changed");
  assert.equal(store.getPersistenceStatus().source, "refused");
  assert.throws(() => store.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
});
