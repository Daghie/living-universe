"use strict";

require("./helpers/testEnv")();
const actorNumber = require("./helpers/actorNumber");
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const T1 = 1_700_000_000_000;
// P5-a (06d325305, port W19): the boot mining baselines are flushed once per group of
// `livingUniverseMiningBaselineFlushSystems` systems (default 2). Pinned here so the flush count the
// boundary rows expect is explicit even if the config default moves.
const BASELINE_FLUSH_SYSTEMS = 2;

// Permanent version of Astra's startup-fence.test.cjs, 3 Oct 2026. Exercise
// the actual runtime and returned-error stock adapter, including recursive entry.
test("startup retries a returned stock flush failure without publishing or rebuilding its population", { skip }, () => {
  const rows = new Map();
  let fail = true, initializeCalls = 0, flushCalls = 0, populationReads = 0;
  let seedCalls = 0, presenceCalls = 0, preparedState, preparedActors, preparedIDs;
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger({
    repo: {
      ensureTable() {},
      read(_table, key) {
        const children = [...rows].filter(([id]) => id.startsWith(key + "/"));
        return { success: true, data: rows.has(key) ? rows.get(key) : children.length
          ? Object.fromEntries(children.map(([id, value]) => [id.slice(key.length + 1), value])) : undefined };
      },
      write: (_table, key, value) => (rows.set(key, value), { success: true }),
      remove: (_table, key) => (rows.delete(key), { success: true }),
      flushTableSync() {
        flushCalls++;
        return fail ? { success: false, errorMsg: "TEST_RETURNED_FLUSH_FAILURE" } : { success: true };
      },
    },
    authorizeFactionBase: () => true,
  });
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniverseCorporationStockEnabled: true, livingUniversePopulationSize: 1000,
    xEveEnabled: false, livingConflictEnabled: false };
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  let runtime;
  const supply = {
    initialize(state) {
      initializeCalls++;
      if (!preparedState) {
        preparedState = state; preparedActors = state.actors; preparedIDs = Object.keys(state.actors);
      }
      assert.equal(state, preparedState); assert.equal(state.actors, preparedActors);
      assert.deepEqual(Object.keys(state.actors), preparedIDs);
      assert.equal(state.createdAtMs, T1, "retry retains the original world epoch");
      assert.equal(runtime.inspect.isReady(), false);
      assert.throws(() => runtime.inspect.listFlights(), /LIVING_UNIVERSE_STARTUP_PENDING/);
      assert.throws(() => runtime.pass.open(T1), /LIVING_UNIVERSE_STARTUP_IN_PROGRESS/,
        "recursive callbacks cannot bypass the stock fence or rebuild the population");
      const actor = Object.values(state.actors)[0];
      ledger.deployments.credit({ corporationID: actor.corporationID, stationID: actor.homeStationID,
        token: "startup-fixture-credit", items: [{ typeID: actor.shipTypeID, quantity: 1 }], nowMs: T1 });
      return { granted: 0, issued: 0, deficits: 0, rows: 0 };
    },
    canDepart: () => false, holdRecovery: () => false, resolveFit: () => null,
  };
  const seed = () => { seedCalls++; return { success: true, data: {} }; };
  runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config, log: { info() {}, warn() {}, error() {}, debug() {} }, corporationStockLedger: ledger,
    deploymentSupply: supply,
    livingStateStore: { ...store, readState() { populationReads++; return store.readState(); } },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
    chatRuntime: { syncSyntheticLocalMembers() { presenceCalls++; } },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: seed, ensurePersistedAsteroidBaselines: seed,
      flushPersistedBaselines: () => ({ success: true }) },
  });
  assert.throws(() => runtime.pass.open(T1), /TEST_RETURNED_FLUSH_FAILURE/);
  assert.equal(initializeCalls, 1); assert.equal(flushCalls, 1);
  assert.equal(populationReads, 1); assert.ok(seedCalls > 0);
  const setupSeedCalls = seedCalls;
  assert.equal(presenceCalls, 0, "no pilot directory publication before stock is ready");
  assert.equal(runtime.inspect.isReady(), false);
  assert.equal(runtime._testing.getRuntimeStateForTest(), null, "prepared state stays private between passes");
  assert.throws(() => runtime.inspect.getActorByID(preparedIDs[0]), /LIVING_UNIVERSE_STARTUP_PENDING/);
  assert.throws(() => runtime.getStatus(T1), /LIVING_UNIVERSE_STARTUP_PENDING/,
    "a status poll cannot reload and publish the pre-stock population checkpoint");

  fail = false;
  const recovered = runtime.pass.open(T1 + 1000);
  assert.equal(initializeCalls, 2, "later pass retries the unfinished stock operation");
  assert.equal(flushCalls, 2);
  assert.equal(recovered.livingState, preparedState);
  // 1,000 plan pilots plus the wing logistics pilots (numbered after the plan; one per fighter wing without a repair hull).
  assert.equal(Object.keys(recovered.livingState.actors).filter(id => actorNumber(id) <= 1000).length, 1000);
  assert.equal(populationReads, 1); assert.equal(seedCalls, setupSeedCalls);
  assert.equal(presenceCalls, 1);
  assert.equal(runtime.inspect.isReady(), true);
  assert.equal(runtime.inspect.getActorByID(preparedIDs[0]), preparedActors[preparedIDs[0]]);
  assert.equal(ledger.deployments.getIssue(preparedActors[preparedIDs[0]].corporationID, "startup-fixture-credit").items[0].quantity, 1);
  assert.equal(ledger.factionResources.listReceipts().filter(row => row.token === "startup-fixture-credit").length, 1);
  runtime.pass.open(T1 + 2000);
  assert.equal(initializeCalls, 2, "completed startup does not replay stock initialization");
  assert.equal(populationReads, 1); assert.equal(seedCalls, setupSeedCalls); assert.equal(presenceCalls, 1);
});

function boundaryFixture(mode) {
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  directory.clear();
  let fail = true, reads = 0, seeds = 0, writes = 0, flushes = 0, baselineFlushes = 0, baselineFlushOk = 0, presences = 0, accessGrants = 0;
  let prepared, saved;
  const seedVisits = new Map();
  // Every seed call in call order (one entry per route; repeats are kept): the P5-a group flush count is
  // derived from this order below.
  const seedOrder = [];
  let runtime;
  const seed = (systemID, details) => {
    prepared ||= runtime._testing.getRuntimeStateForTest();
    assert.equal(runtime._testing.getRuntimeStateForTest(), prepared);
    const key = `${systemID}:${JSON.stringify(details)}`;
    seedVisits.set(key, (seedVisits.get(key) || 0) + 1);
    seeds++;
    if (fail && seeds === 4 && mode === "seed-throw") throw new Error("TEST_PREPARATION_FAILURE");
    if (fail && seeds === 4 && mode === "seed-refusal") return { success: false };
    seedOrder.push(String(systemID));
    return { success: true, data: { seededCount: 1 } };
  };
  runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseEnabled: true,
      livingUniverseCorporationStockEnabled: false, livingUniversePopulationSize: 1000,
      livingUniverseMiningBaselineFlushSystems: BASELINE_FLUSH_SYSTEMS,
      xEveEnabled: false, livingConflictEnabled: false },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    livingStateStore: { ...store,
      readState() { reads++; return store.buildDefaultState(); },
      writeState(state) {
        writes++;
        if (fail && mode === "save" && writes === 2) return { success: false };
        saved = structuredClone(state); return { success: true };
      },
      flushDurably() {
        flushes++;
        return fail && mode === "save-flush" && writes === 2 ? { success: false } : { success: true };
      },
    },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
      prepareIndustryT1Access(usage, nowMs) {
        accessGrants++;
        assert.equal(usage.state, "available");
        assert.equal(usage.contributors, 1000 + 94 + 6); // 1,000 plan pilots + 94 wing logistics pilots + 6 placed pirate scouts (scout gap 1 Nov 2026: 1094 -> 1100) of the 1,000-pilot lore plan
        assert.ok(nowMs >= T1);
        assert.equal(presences, 0, "design rights are durable before pilot publication");
        assert.equal(runtime.inspect.isReady(), false);
        if (fail && mode === "industry-access") throw Error("TEST_INDUSTRY_ACCESS_FENCE_FAILURE");
      } },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: seed, ensurePersistedAsteroidBaselines: seed,
      flushPersistedBaselines() {
        baselineFlushes++;
        if (fail && mode === "baseline-flush") return { success: false };
        baselineFlushOk++;
        return { success: true };
      } },
    chatRuntime: { syncSyntheticLocalMembers(pilots) {
      presences++;
      assert.ok(saved, "population and identities were checkpointed before publication");
      for (const pilot of pilots) assert.ok(Object.values(saved.actors).some(actor =>
        actor.pilot?.characterID === pilot.characterID));
      if (fail && mode === "presence") throw new Error("TEST_PRESENCE_FAILURE");
    } },
  });
  return { runtime, directory, repair: () => { fail = false; }, prepared: () => prepared,
    counts: () => ({ reads, seeds, writes, flushes, baselineFlushes, baselineFlushOk, presences, accessGrants }),
    seedVisits, seedOrder };
}

test("startup retries the T1 access fence before publication without replaying stock preparation", { skip }, () => {
  const f = boundaryFixture("industry-access");
  assert.throws(() => f.runtime.pass.open(T1), /TEST_INDUSTRY_ACCESS_FENCE_FAILURE/);
  assert.equal(f.counts().presences, 0);
  assert.equal(f.directory.listPilots().length, 0);
  assert.equal(f.runtime.inspect.isReady(), false);
  const before = f.counts();
  f.repair(); f.runtime.pass.open(T1 + 1000);
  assert.equal(f.runtime.inspect.isReady(), true);
  assert.equal(f.counts().accessGrants, 2);
  assert.equal(f.counts().reads, before.reads);
  assert.equal(f.counts().seeds, before.seeds);
  assert.equal(f.counts().baselineFlushes, before.baselineFlushes);
  assert.equal(f.counts().presences, 1);
  const completed = f.counts(); f.runtime.pass.open(T1 + 2000);
  assert.deepEqual(f.counts(), completed);
});

for (const mode of ["seed-throw", "seed-refusal", "baseline-flush"]) test(`preparation ${mode} retains its population and completed mining substeps`, { skip }, () => {
  const f = boundaryFixture(mode);
  assert.throws(() => f.runtime.pass.open(T1), /TEST_PREPARATION_FAILURE|LIVING_UNIVERSE_STARTUP_MINING_PENDING/);
  const original = f.prepared();
  assert.ok(original); assert.equal(original.createdAtMs, T1);
  assert.equal(f.runtime._testing.getRuntimeStateForTest(), null);
  assert.throws(() => f.runtime.inspect.getPirateMiningSupplyStatus(), /LIVING_UNIVERSE_STARTUP_PENDING/);
  assert.throws(() => f.runtime.getStatus(T1), /LIVING_UNIVERSE_STARTUP_PENDING/);
  assert.equal(f.counts().reads, 1); assert.equal(f.counts().presences, 0);
  assert.equal(f.directory.listPilots().length, 0);
  const firstSeeds = f.counts().seeds;
  const completed = [...f.seedVisits.keys()].slice(0, mode === "baseline-flush" ? firstSeeds : 3);
  f.repair();
  const recovered = f.runtime.pass.open(T1 + 1000).livingState;
  assert.equal(recovered, original); assert.equal(recovered.createdAtMs, T1);
  assert.equal(f.counts().reads, 1); assert.equal(f.counts().presences, 1);
  for (const key of completed) assert.equal(f.seedVisits.get(key), 1, "completed sites are never reseeded");
  if (mode === "baseline-flush") {
    // P5-a (06d325305, port W19): the start-up now flushes the seeded mining baselines once per group of
    // `livingUniverseMiningBaselineFlushSystems` systems (pinned to BASELINE_FLUSH_SYSTEMS above), not once at
    // the end. This row's first group flush fails in the MIDDLE of the preparation, so the retry resumes it:
    // the routes the failed pass seeded are kept in `startup.seededRouteIDs` and skipped on re-entry
    // (livingUniverseRuntime.js:15647), and every route the failed pass had not reached is seeded once. The
    // old `seeds === firstSeeds` and `baselineFlushes === 2` pinned the one-batch contract, where the single
    // end-of-stage flush failed only after EVERY route had already seeded, so the retry had nothing left to
    // seed and ran exactly one flush. Under per-group flushes the failure lands after the first group, so the
    // retry legitimately seeds the remaining routes and flushes every group; both old pins are stale. The
    // retention this row protects is unchanged: the completed sites above never reseed and the population is
    // not rebuilt (reads stays 1).
    assert.ok(f.seedOrder.length > firstSeeds,
      "the failed group flush interrupted the seeding, so the retry must seed the routes the first pass had not reached");
    // A group holds up to BASELINE_FLUSH_SYSTEMS distinct systems (the stub seeds one system per route,
    // seededCount 1); it is flushed when the next route brings a system outside the full group, and the final
    // partial group is flushed at the end of the stage.
    const groupSystems = new Set();
    let expectedGroupFlushes = 0;
    for (const systemID of f.seedOrder) {
      if (groupSystems.size >= BASELINE_FLUSH_SYSTEMS && !groupSystems.has(systemID)) {
        expectedGroupFlushes += 1;
        groupSystems.clear();
      }
      groupSystems.add(systemID);
    }
    if (groupSystems.size > 0) expectedGroupFlushes += 1;
    assert.equal(f.counts().baselineFlushOk, expectedGroupFlushes,
      `${f.seedOrder.length} seeded route(s) in groups of ${BASELINE_FLUSH_SYSTEMS} system(s) must be ${expectedGroupFlushes} successful flush(es)`);
    assert.equal(f.counts().baselineFlushes, expectedGroupFlushes + 1,
      "the first group's failed flush is counted too");
    const settled = f.counts(); f.runtime.pass.open(T1 + 2000);
    assert.deepEqual(f.counts(), settled, "a completed startup does not replay seeding or flushing");
    // The loop above checks only the first-pass sites; the retry seeds the routes the failed group had
    // not reached, and none of those may be visited twice either. The key is one system+details pair per
    // route (the stub seeds one system per route), so a count of 1 per key is a count of 1 per route.
    assert.equal(f.seedVisits.size, f.seedOrder.length,
      "every seeded route carries its own system:details key, so the per-key counts below are per-route counts");
    for (const [key, count] of f.seedVisits) assert.equal(count, 1, `route ${key} was seeded ${count} times`);
  } else assert.equal([...f.seedVisits.values()].filter(count => count === 2).length, 1, "only the failed site retries");
  assert.equal(f.runtime.inspect.isReady(), true);
});

for (const mode of ["save", "save-flush"]) test(`final ${mode} failure keeps identities private until the final durable checkpoint`, { skip }, () => {
  const f = boundaryFixture(mode);
  assert.throws(() => f.runtime.pass.open(T1), /LIVING_UNIVERSE_STARTUP_SAVE_PENDING/);
  const before = f.counts();
  assert.equal(before.presences, 0); assert.equal(f.directory.listPilots().length, 0);
  assert.equal(f.runtime.inspect.isReady(), false);
  assert.throws(() => f.runtime.inspect.getPirateMiningSupplyRevision(), /LIVING_UNIVERSE_STARTUP_PENDING/);
  f.repair();
  const state = f.runtime.pass.open(T1 + 1000).livingState;
  assert.equal(state, f.prepared()); assert.equal(state.createdAtMs, T1);
  assert.equal(f.counts().reads, 1); assert.equal(f.counts().seeds, before.seeds);
  assert.equal(f.counts().presences, 1); assert.equal(f.directory.listPilots().length, 1000 + 94 + 6); // scout gap: 1094 -> 1100
  const counts = f.counts(); f.runtime.pass.open(T1 + 2000);
  assert.deepEqual(f.counts(), counts);
});

test("partial presence publication retries the saved population without repeating its preparation or final save", { skip }, () => {
  const f = boundaryFixture("presence");
  assert.throws(() => f.runtime.pass.open(T1), /TEST_PRESENCE_FAILURE/);
  assert.equal(f.runtime.inspect.isReady(), false);
  assert.throws(() => f.runtime.inspect.listFlights(), /LIVING_UNIVERSE_STARTUP_PENDING/);
  const before = f.counts();
  const identities = f.directory.listPilots().map(pilot => pilot.characterID);
  f.repair(); f.runtime.pass.open(T1 + 1000);
  assert.equal(f.counts().presences, 2);
  assert.equal(f.counts().writes, before.writes); assert.equal(f.counts().flushes, before.flushes);
  assert.equal(f.counts().reads, before.reads); assert.equal(f.counts().seeds, before.seeds);
  assert.deepEqual(f.directory.listPilots().map(pilot => pilot.characterID), identities);
});

test("saved missing and repaired legacy IDs are fenced before adoption, including a cold startup interruption", { skip }, () => {
  const factory = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime;
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  const base = factory().plan.buildPopulationPlan(1000, T1);
  directory.prepareActorIdentities(base.actors);
  const selected = Object.values(base.actors).filter(a => ["hauler", "shuttle", "courier"].includes(a.role)).slice(0, 3);
  assert.equal(selected.length, 3);
  const ids = selected.map(a => a.actorID);
  const validID = selected[2].pilot.characterID;
  delete selected[0].pilot;
  selected[1].pilot.characterID = 2_140_000_001;
  for (const a of selected) { a.stockDrawn = false; a.stockReservationID = null;
    a.awaitingStockShipTypeID = a.shipTypeID; a.state = "grounded"; }
  for (const boundary of ["population-write", "population-flush", "adoption"]) {
    directory.clear();
    let disk = structuredClone(base), cache, broken = true, writes = 0, presences = 0;
    const rows = {}, durableRows = {};
    const storage = {
      list: c => structuredClone(rows[c] || {}),
      get: (c, id) => structuredClone(rows[c]?.[id] || null),
      put(c, id, row) {
        if (c === "pilots") {
          assert.ok(disk.actors[row.ownerPilotID].pilot.characterID >= directory.PILOT_CHARACTER_ID_BASE,
            "the identity must be durable before the recovery row is written");
          assert.equal(row.id, encodeURIComponent(`LU:${disk.createdAtMs}:${row.ownerPilotID}`));
          if (broken && boundary === "adoption") { broken = false; throw Error("TEST_ADOPTION_FENCE_FAILURE"); }
        }
        (rows[c] ||= {})[id] = structuredClone(row);
        (durableRows[c] ||= {})[id] = structuredClone(row);
        return structuredClone(row);
      },
    };
    const make = () => factory({
      config: { ...require("../src/config"), livingUniverseEnabled: true, livingUniversePopulationSize: 1000,
        livingUniverseCorporationStockEnabled: true, livingConflictEnabled: false, xEveEnabled: false },
      capsuleerStorage: storage,
      livingStateStore: { ...stateStore,
        readState: () => structuredClone(disk),
        writeState(state) { writes++; cache = structuredClone(state);
          return broken && boundary === "population-write" && writes === 1 ? { success: false } : { success: true }; },
        flushDurably() {
          if (broken && boundary === "population-flush" && writes === 1) return { success: false };
          disk = structuredClone(cache); return { success: true };
        },
      },
      deploymentSupply: { initialize(state) {
        for (const id of ids) assert.equal(state.actors[id].pilot.characterID, disk.actors[id].pilot.characterID);
        return { granted: 0, issued: 0, deficits: 0, rows: 0 };
      }, canDepart: () => false, holdRecovery: () => false, resolveFit: () => null },
      livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
      miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
      miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
        ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }), flushPersistedBaselines: () => ({ success: true }) },
      chatRuntime: { syncSyntheticLocalMembers() { presences++; } },
      log: { info() {}, warn() {}, error() {}, debug() {} },
    });
    let api = make();
    assert.throws(() => api.pass.open(T1 + 1), /LIVING_UNIVERSE_STARTUP_POPULATION_PENDING|TEST_ADOPTION_FENCE_FAILURE/);
    assert.equal(presences, 0); assert.equal(api.inspect.isReady(), false);
    broken = false;
    for (const c of Object.keys(rows)) delete rows[c]; Object.assign(rows, structuredClone(durableRows));
    api = make();
    const state = api.pass.open(T1 + 2).livingState;
    assert.equal(api.inspect.isReady(), true); assert.equal(presences, 1);
    assert.equal(state.actors[ids[2]].pilot.characterID, validID);
    assert.notEqual(state.actors[ids[1]].pilot.characterID, 2_140_000_001,
      "current revision metadata cannot retain the invalid legacy ID");
    for (const id of ids) {
      assert.ok(state.actors[id].pilot.characterID >= directory.PILOT_CHARACTER_ID_BASE);
      assert.equal(api.capsuleers.get(state.actors[id]).id, encodeURIComponent(`LU:${T1}:${id}`));
      assert.equal(Object.values(rows.pilots).filter(row => row.ownerPilotID === id).length, 1);
      assert.equal(state.actors[id].role, base.actors[id].role);
      assert.equal(state.actors[id].corporationID, base.actors[id].corporationID);
    }
  }
});
