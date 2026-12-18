"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { finishPendingSave } = require("./helpers/finishPending");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// The ledger outlives the population. A save that fails to load used to read as
// "no world", and a new one was minted beside a ledger that still held the old
// pilots' goods (28 Sep 2026: 1,639 pilots grounded). These cover the two halves
// of the fix: a save that only predates the retirements collection loads whole,
// and a save that is genuinely unusable refuses when the ledger has history.

const guard = require("../src/space/npc/ambientTraffic/livingSavedWorldGuard");

test("guard: a fresh install, an intact world and an operator override all pass", () => {
  let opened = 0;
  const history = () => { opened += 1; return true; };
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: { actors: {}, flights: {} }, ledgerHasHistory: () => false }).reason,
    "fresh-install");
  assert.equal(opened, 0);
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: { actors: { a: {} }, flights: {} }, ledgerHasHistory: history }).refused, false);
  assert.equal(opened, 0, "a world that loaded never opens the ledger");
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: { actors: {}, flights: {} }, ledgerHasHistory: history,
    env: { [guard.REBUILD_ENV]: "1" } }).reason, "operator-authorized-rebuild");
});

test("guard: no usable world with a ledger that has been through genesis refuses, naming the cause and the recovery", () => {
  assert.throws(() => guard.assertWorldMayBeBuilt({
    persisted: { actors: {}, flights: {} },
    status: { lastError: "actors count mismatch" },
    ledgerHasHistory: () => true, env: {},
  }), (error) => {
    assert.equal(error.code, "LIVING_UNIVERSE_SAVED_WORLD_UNUSABLE_WITH_LEDGER");
    assert.match(error.message, /actors count mismatch/);
    assert.match(error.message, /restoring the game store/);
    assert.match(error.message, new RegExp(guard.REBUILD_ENV));
    return true;
  });
});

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
  return { universe, store, database, open };
}

const MANIFEST = "/livingUniverseStorageV2";

test("a fresh install builds and stocks; a restart of the valid save is unchanged; the old-format save loads intact; an unusable save refuses", { skip, timeout: 170000 }, async () => {
  const { store, database, open } = harness();
  const T = 1700000000000;

  // Fresh install: empty store, empty ledger.
  assert.equal(Object.keys(store.readState().actors).length, 0);
  const first = await open(T);
  const built = store.readState();
  const actorIDs = Object.keys(built.actors);
  assert.ok(actorIDs.length >= 1000);
  assert.equal(first.machines.getCorporationStockLedger().isGenesisComplete(), true);

  // Restart of a valid save: same world, nothing rebuilt.
  await open(T + 1000);
  const restarted = store.readState();
  assert.equal(restarted.createdAtMs, built.createdAtMs);
  assert.deepEqual(Object.keys(restarted.actors).sort(), actorIDs.slice().sort());

  // The same save as the build before retirement custody wrote it: no retirement
  // rows and no retirementCount in the manifest.
  const manifest = database.read("npcRuntimeState", MANIFEST).data;
  const old = { ...manifest };
  delete old.retirementCount;
  assert.equal(database.write("npcRuntimeState", MANIFEST, old, { force: true }).success, true);
  database.remove("npcRuntimeState", "/livingUniverseRetirementsV2");
  const loaded = store.readState();
  assert.equal(store.getPersistenceStatus().source, "v2", String(store.getPersistenceStatus().lastError));
  assert.equal(loaded.createdAtMs, built.createdAtMs);
  assert.deepEqual(Object.keys(loaded.actors).sort(), actorIDs.slice().sort());
  assert.deepEqual(loaded.retirements, {});
  const afterOld = await open(T + 2000);
  assert.equal(store.readState().createdAtMs, built.createdAtMs, "an old-format save is adopted, not rebuilt");
  assert.equal(afterOld.machines.getCorporationStockLedger().isGenesisComplete(), true);

  // A genuinely unusable save, with the ledger untouched, refuses and changes nothing.
  const ledgerBefore = JSON.stringify(database.read("livingCorporationStock", "/meta").data);
  const good = database.read("npcRuntimeState", MANIFEST).data;
  assert.equal(database.write("npcRuntimeState", MANIFEST, { ...good, actorCount: 1 }, { force: true }).success, true);
  assert.equal(Object.keys(store.readState().actors).length, 0, "the damaged save reads as empty");
  await assert.rejects(() => open(T + 3000), /Refusing to start[\s\S]*actors count mismatch/);
  assert.equal(JSON.stringify(database.read("livingCorporationStock", "/meta").data), ledgerBefore);
  assert.equal(database.read("npcRuntimeState", MANIFEST).data.actorCount, 1, "nothing was rewritten");
  await assert.rejects(() => open(T + 4000), /Refusing to start/, "it keeps refusing on every start");

  // The operator can still choose a rebuild, once, on purpose.
  process.env[guard.REBUILD_ENV] = "1";
  try {
    await open(T + 5000);
  } finally {
    delete process.env[guard.REBUILD_ENV];
  }
  assert.ok(Object.keys(store.readState().actors).length >= 1000);
});

test("guard: a reset beside a ledger with history refuses in its own words, and honours the same override", () => {
  assert.throws(() => guard.assertWorldMayBeBuilt({
    persisted: {}, action: "reset", ledgerHasHistory: () => true, env: {},
  }), (error) => {
    assert.equal(error.code, "LIVING_UNIVERSE_SAVED_WORLD_UNUSABLE_WITH_LEDGER");
    assert.match(error.message, /Refusing to reset/);
    assert.doesNotMatch(error.message, /Refusing to start/);
    assert.match(error.message, new RegExp(guard.REBUILD_ENV));
    return true;
  });
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: {}, action: "reset", ledgerHasHistory: () => false, env: {} }).reason,
    "fresh-install");
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: {}, action: "reset", ledgerHasHistory: () => true,
    env: { [guard.REBUILD_ENV]: "1" } }).reason, "operator-authorized-rebuild");
});

test("runtime reset() refuses beside a populated ledger and leaves the population and ledger untouched", { skip, timeout: 170000 }, async () => {
  const { store, database, open } = harness();
  const T = 1710000000000;
  const runtime = await open(T);
  const before = store.readState();
  const ledgerBefore = JSON.stringify(database.read("livingCorporationStock", "/meta").data);
  assert.equal(runtime.machines.getCorporationStockLedger().isGenesisComplete(), true);
  assert.throws(() => runtime.reset(T + 1000), /Refusing to reset the population/);
  const after = store.readState();
  assert.equal(after.createdAtMs, before.createdAtMs, "the population was not rebuilt");
  assert.deepEqual(Object.keys(after.actors).sort(), Object.keys(before.actors).sort());
  assert.equal(JSON.stringify(database.read("livingCorporationStock", "/meta").data), ledgerBefore);
});
