"use strict";
// LU port 261108.1, Perf binding: a live scene writes every new belt generation, then hands the mining table
// to the journal ONCE per scene load (queued, no sync fallback) -- never a synchronous flushTableSync per belt
// on the game thread, as stock 261108.1's persistBeltGeneration did. A generation lost to a crash before the
// worker's acknowledgment is rebuilt identically by the same generator; a cargo debit fences the table
// synchronously, so a debited rock never survives without its belt's generation.
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { stoppedByHardKill } = require("./helpers/hardKill");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const database = require("../src/gameStore");
const mining = require("../src/services/mining/miningRuntimeState");
const asteroids = require("../src/space/asteroids/asteroidService");
const asteroidData = require("../src/space/asteroids/asteroidData");

const TABLE = mining.MINING_RUNTIME_TABLE;
test.after(() => database._closeSqliteForTests());

function spyFlushes(t) {
  const calls = { sync: 0, async: 0, asyncOptions: [] };
  const sync = database.flushTableSync, async = database.flushTableAsync;
  t.mock.method(database, "flushTableSync", function (table, ...rest) {
    if (table === TABLE) calls.sync += 1;
    return sync.call(this, table, ...rest);
  });
  t.mock.method(database, "flushTableAsync", function (table, options, ...rest) {
    if (table === TABLE) { calls.async += 1; calls.asyncOptions.push(options); }
    return async.call(this, table, options, ...rest);
  });
  return calls;
}
function scene(systemID) {
  const staticEntities = [];
  return { systemID, staticEntities, addStaticEntity(entity) { staticEntities.push(entity); return true; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("a first scene load with 12 new belts: 0 sync flushes of the mining table, 1 queued handoff, generations durable after it", { skip }, async t => {
  database.ensureTable(TABLE);
  const systemID = 30002187;
  const belts = asteroidData.getBeltsForSystem(systemID).slice(0, 12);
  assert.equal(belts.length, 12);
  for (const belt of belts) assert.equal(mining.readPersistedBeltGeneration(systemID, belt.itemID), null, "new belt");
  const calls = spyFlushes(t);
  const stats0 = mining.getBeltGenerationHandoffStats();
  const live = scene(systemID);
  const started = performance.now();
  for (const belt of belts) asteroids._testing.populateBeltField(live, belt);
  const generationMs = performance.now() - started;
  const loaded = mining.getBeltGenerationHandoffStats();
  assert.equal(calls.sync, 0, "no synchronous flush of miningRuntimeState while the scene loads");
  assert.equal(loaded.written - stats0.written, 12, "12 new generations written");
  assert.equal(loaded.handoffs - stats0.handoffs, 0, "the handoff waits for the scene load to finish");
  // LU moon-belt deposits (moonBeltDeposits) hand off their own queued checkpoints while the belts load
  const moonHandoffs = calls.async;
  await tick();
  const after = mining.getBeltGenerationHandoffStats();
  assert.equal(calls.sync, 0, "no synchronous flush of miningRuntimeState");
  const syncFlushes = calls.sync;
  assert.equal(after.handoffs - stats0.handoffs, 1, "one belt-generation handoff for the whole scene load");
  assert.equal(calls.async - moonHandoffs, 1, "that handoff is one flushTableAsync of the mining table");
  // b25 lag (fb24f807): the belt-generation handoff uses the budgeted mining diff.
  assert.deepEqual(calls.asyncOptions.at(-1), { queue: true, syncFallback: false, budgeted: true });
  assert.equal(after.failures, 0);
  for (const belt of belts) assert.ok(mining.readPersistedBeltGeneration(systemID, belt.itemID), `generation ${belt.itemID}`);
  // a later reload keeps the frozen generation and writes nothing
  const before = mining.getBeltGenerationHandoffStats();
  const again = scene(systemID);
  for (const belt of belts) asteroids._testing.populateBeltField(again, belt);
  await tick();
  assert.equal(mining.getBeltGenerationHandoffStats().handoffs, before.handoffs, "an existing generation needs no handoff");
  assert.deepEqual(again.staticEntities.map(e => e.miningYieldTypeID), live.staticEntities.map(e => e.miningYieldTypeID));
  assert.equal(database.flushTableSync(TABLE).success, true);
  t.diagnostic(`BELTGEN 12 new belts: generationMs=${generationMs.toFixed(1)} rocks=${live.staticEntities.length} ` +
    `syncFlushes=${syncFlushes} beltGenHandoffs=${after.handoffs - stats0.handoffs} moonBeltHandoffs=${moonHandoffs} perBeltMs=${(generationMs / 12).toFixed(2)}`);
});

test("the real scene entry (handleSceneCreated, 16 belts) also hands off once", { skip }, async t => {
  const systemID = 30005196;
  const calls = spyFlushes(t);
  const stats0 = mining.getBeltGenerationHandoffStats();
  const live = scene(systemID);
  const started = performance.now();
  const result = asteroids.handleSceneCreated(live);
  const ms = performance.now() - started;
  assert.equal(result.success, true);
  assert.ok(result.data.spawned.length > 0);
  await tick();
  const after = mining.getBeltGenerationHandoffStats();
  assert.equal(calls.sync, 0);
  assert.equal(after.written - stats0.written, asteroidData.getBeltsForSystem(systemID).length);
  assert.equal(after.handoffs - stats0.handoffs, 1);
  t.diagnostic(`BELTGEN handleSceneCreated ${asteroidData.getBeltsForSystem(systemID).length} belts: ${ms.toFixed(1)} ms, ` +
    `syncFlushes=${calls.sync} beltGenHandoffs=${after.handoffs - stats0.handoffs} allMiningAsyncFlushes=${calls.async}`);
});

function runChild(root, data, env) {
  const out = path.join(root, `out-${env.BELTGEN_RUN}.json`);
  fs.rmSync(out, { force: true });
  const child = spawnSync(process.execPath, ["--max-old-space-size=768", path.join(__dirname, "fixtures/beltGenerationHandoffWorker.cjs")], {
    encoding: "utf8", timeout: 120000,
    env: { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data, BELTGEN_OUT: out, ...env },
  });
  assert.ok(fs.existsSync(out), `child wrote no report: ${child.status} ${child.signal} ${child.stderr}`);
  return { child, row: JSON.parse(fs.readFileSync(out, "utf8")) };
}
function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "beltgen-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  return { root, data };
}

for (const [stopAt, debit] of [["before-handoff", "0"], ["after-handoff", "0"], ["before-handoff", "1"], ["after-handoff", "1"]]) {
  test(`kill -9 ${stopAt}${debit === "1" ? " with a cargo debit" : ""}: each belt keeps or regenerates the same generation, no orphaned debit`, { skip }, t => {
    const { root, data } = store();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const first = runChild(root, data, { BELTGEN_RUN: "first", BELTGEN_STOP_AT: stopAt, BELTGEN_DEBIT: debit });
    assert.equal(first.child.error, undefined);
    assert.ok(stoppedByHardKill(first.child, `INTERRUPT belt-generation ${stopAt}`),
      `child did not hard-stop at ${stopAt} (status=${first.child.status}, signal=${first.child.signal})\n${first.child.stdout}\n${first.child.stderr}`);
    assert.equal(first.row.stats.handoffs, 0, "killed inside the scene-load tick or right after the handoff, before any ack");
    if (debit === "1") assert.equal(first.row.debit.result.success, true, JSON.stringify(first.row.debit));
    const restart = runChild(root, data, { BELTGEN_RUN: "restart" });
    assert.equal(restart.child.status, 0, restart.child.stderr);
    const beltIDs = Object.keys(first.row.types);
    assert.equal(beltIDs.length, 12);
    for (const beltID of beltIDs) {
      assert.ok(first.row.types[beltID].length > 0);
      assert.deepEqual(restart.row.types[beltID], first.row.types[beltID], `belt ${beltID} same rocks after restart`);
    }
    if (stopAt === "before-handoff" && debit === "0") {
      assert.deepEqual(restart.row.survived, [], "nothing reached the journal: every belt regenerates");
    }
    // no orphan: every persisted rock row's belt has a surviving generation
    for (const rock of Object.values(restart.row.rocks)) {
      assert.ok(restart.row.survived.includes(Number(rock.beltID)), `rock ${rock.entityID} debit survived without belt ${rock.beltID} generation`);
    }
    if (debit === "1") {
      const rock = restart.row.rocks[String(first.row.debit.rockID)];
      assert.ok(rock, "the debit is durable");
      assert.equal(rock.lastCargoCommit, "beltgen-debit");
    }
    assert.ok(restart.row.generations.every(Boolean), "after restart every belt has a generation again");
    t.diagnostic(`BELTGEN kill ${stopAt} debit=${debit}: survived=${restart.row.survived.length}/12 rocksPersisted=${Object.keys(restart.row.rocks).length}`);
  });
}

// TO open (B), owner decision A (09 Nov): LU keeps its ore lists; stock 261108.1's native per-belt composition
// (naturalBeltComposition.json, which covers every belt) stays off. Mutant: the flag true -> RED.
test("guard: LU_NATIVE_BELT_COMPOSITION_ENABLED defaults false and a catalogued belt gets LU ore policy rocks", { skip }, async () => {
  assert.equal(asteroids._testing.LU_NATIVE_BELT_COMPOSITION_ENABLED, false, "owner A: native belt composition off");
  const systemID = 30000001;
  const belt = asteroidData.getBeltsForSystem(systemID)[0];
  const native = require("../src/space/asteroids/naturalBeltAuthority").getBeltComposition(belt.itemID);
  assert.ok(native && native.totalCount > 0, "stock catalogues this belt");
  const live = scene(systemID);
  const rocks = asteroids._testing.populateBeltField(live, belt).filter(entity => Number(entity.beltID) === Number(belt.itemID));
  const generation = mining.readPersistedBeltGeneration(systemID, belt.itemID);
  assert.equal(generation.source, "legacy-systemID");
  assert.equal(generation.sourceSha256, null);
  assert.ok(rocks.every(entity => entity.resourceFieldSource !== "native-belt-counts"));
  const luPool = new Set(asteroids.systemOreTypeIDs(systemID));
  assert.ok(generation.typeIDs.every(typeID => luPool.has(typeID)), "every rock type comes from the LU system ore pool");
  await tick();
});
