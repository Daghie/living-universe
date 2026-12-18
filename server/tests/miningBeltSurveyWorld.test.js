"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// The 5000-pilot plan below expects exactly one wing to wait for ore, but a raw
// SDE changes the corporations the plan sees and with them 107 of the 147 miners'
// home stations, so in a tree with `_local/sde` every wing found a belt (#327).
// Pin it to the plan a tree without the SDE builds.
const pinnedRoot = require("./helpers/noNpcCorporations").pinNoNpcCorporations();
test.after(() => require("node:fs").rmSync(pinnedRoot, { recursive: true, force: true }));

test("prepared selection agrees with the native picker and RNG state for every seeded draw", { skip }, () => {
  const d = require("../src/space/asteroids").getAsteroidYieldSurveyDependencies();
  const { prepareOreTypeSelection } = require("../src/_secondary/asteroidYieldSurvey");
  const subset = [
    { typeID: 1, spawnWeight: 0 }, { typeID: 2, spawnWeight: -1 },
    { typeID: 3, spawnWeight: NaN }, { typeID: 4, spawnWeight: Infinity },
    { typeID: 5, spawnWeight: "1.35" }, { typeID: 6, spawnWeight: 7.777 },
  ];
  for (const seed of [1, 77, 40001, 0xffffffff]) {
    const reference = d.rng(seed), actual = d.rng(seed), select = prepareOreTypeSelection(subset);
    for (let i = 0; i < 1000; i++) assert.equal(select(actual).typeID, d.select(subset, reference).typeID);
    assert.equal(actual(), reference(), "normalization consumes no extra RNG draws");
  }
  const random = () => assert.fail("empty subsets consume no draw");
  assert.equal(prepareOreTypeSelection([])(random), d.select([], random));
  const system = require("../src/space/worldData").getSolarSystems().find(row => d.belts(row.solarSystemID).length);
  const belts = d.belts(system.solarSystemID), belt = belts[0];
  const profile = d.profile({ systemID: system.solarSystemID }, belt, d.style(belt.fieldStyleID), belts);
  const actual = d.rng(777), reference = d.rng(777);
  for (let i = 0; i < 100; i++) {
    d.offset(profile, i, 100, reference);
    d.advanceOffset(profile, i, 100, actual);
    assert.equal(actual(), reference(), "discarding geometry preserves every following native RNG state");
  }
});

test("compact ore identities agree with native rocks in highsec, lowsec and nullsec, including moon rows and saved depletion", { skip }, () => {
  const world = require("../src/space/worldData"), asteroids = require("../src/space/asteroids");
  const mining = require("../src/services/mining/miningRuntimeState"), repo = require("../src/gameStore");
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const { createAsteroidYieldSurvey, createMiningBeltSurvey } = require("../src/_secondary/asteroidYieldSurvey");
  const generate = createAsteroidYieldSurvey(asteroids.getAsteroidYieldSurveyDependencies());
  const survey = createMiningBeltSurvey({
    generate, saved: mining.readPersistedSystemEntities,
    available: (id, rock) => rock.resourceSource !== "moon-belt" || mining.isMoonRockAvailable(id, rock),
  });
  const identities = rows => rows.map(r => [r.entityID, r.beltID, r.yieldTypeID, r.yieldKind])
    .sort((a, b) => a[0] - b[0]);
  for (const band of ["highsec", "lowsec", "nullsec"]) {
    const system = world.getSolarSystems().find(row => policy.resolveSystemResourceBand(row.solarSystemID) === band &&
      world.getAsteroidBeltsForSystem(row.solarSystemID).some(b => policy.moonBelts.occupied(Number(b.itemID), band)));
    assert.ok(system, band);
    const id = system.solarSystemID, compact = generate(id);
    assert.equal(compact.success, true);
    const retained = createAsteroidYieldSurvey(asteroids.getAsteroidYieldSurveyDependencies(), { retained: new Map() });
    assert.deepEqual(retained(id), compact, `${band}: a retained survey builds the same rows`);
    assert.deepEqual(retained(id), compact, `${band}: and answers the same from its memo`);
    const native = asteroids.buildSystemAsteroidEntities(id);
    assert.equal(native.success, true);
    assert.deepEqual(identities(compact.yields), identities(native.data.entities.map(e => ({
      entityID: e.itemID, beltID: Number(e.beltID), yieldTypeID: e.miningYieldTypeID, yieldKind: e.miningYieldKind,
    }))), band);
    assert.ok(compact.yields.some(row => row.resourceSource === "moon-belt"), band);
    const prospective = identities(survey(id));
    const before = mining.readPersistedSystemEntities(id);
    assert.ok(Object.values(before).every(row => row.resourceSource === "moon-belt"),
      "surveying an unused system must not seed its ordinary belts");
    assert.equal(mining.ensurePersistedAsteroidBaselines(id).success, true);
    const cycle = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
      buildMiningModuleSnapshot: () => null, readPersistedSystemEntities: mining.readPersistedSystemEntities,
      isResourceAvailable: (systemID, rock) => rock.resourceSource !== "moon-belt" || mining.isMoonRockAvailable(systemID, rock),
    });
    assert.deepEqual(prospective, identities(cycle.listOffGridMineables({systemID:id,seedBaselines:false})), band);
    const victim = Object.values(mining.readPersistedSystemEntities(id)).find(row => row.resourceSource !== "moon-belt");
    assert.ok(victim);
    assert.equal(repo.write(mining.MINING_RUNTIME_TABLE, `/systems/${id}/entities/${victim.entityID}`,
      { ...victim, remainingQuantity: 0 }).success, true);
    assert.ok(!survey(id).some(row => row.entityID === victim.entityID), "the next survey cannot replenish an exhausted rock");
    assert.deepEqual(identities(survey(id)), identities(cycle.listOffGridMineables({systemID:id,seedBaselines:false})), band);
  }
});

test("the real 5000-pilot mining caller honours its budget, preserves distinct belts and builds only selected fields", { skip }, t => {
  const config = require("../src/config"), now = 1800000000000;
  const asteroids = require("../src/space/asteroids"), mining = require("../src/services/mining/miningRuntimeState");
  const nativeBuild = asteroids.buildSystemAsteroidEntities, dependencies = asteroids.getAsteroidYieldSurveyDependencies;
  let clock = 0, surveys = 0;
  const surveyedSystems = new Set();
  t.mock.method(asteroids, "getAsteroidYieldSurveyDependencies", function() {
    const d = dependencies.call(this);
    return { ...d, pool: id => { clock += 4; surveys++; surveyedSystems.add(id); return d.pool(id); } };
  });
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get: () => () => { throw Error("TEST_MARKET_ACCESS"); } }),
  });
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config: { ...config, livingUniverseCorporationStockEnabled:true, livingConflictEnabled:false, miningMissionsEnabled:false },
    livingEconomyRuntime: economy, log: { info(){}, warn(line){t.diagnostic(line);} },
  });
  const state = runtime.plan.buildPopulationPlan(5000, now), rows = Object.values(state.flights);
  const miners = rows.filter(f => f.family === "miner" && [500001,500002,500003,500004].includes(f.homeFactionID));
  assert.equal(miners.length, 147);
  for (const f of rows) f.nextTransitionAtMs = now + 1e9;
  for (const f of miners) f.nextTransitionAtMs = now;
  runtime._testing.setRuntimeStateForTest(state, now);
  runtime.machines.ensureCorporationStockGenesis(state, now);
  const seed = mining.ensurePersistedAsteroidBaselines;
  const fields = [];
  t.mock.method(performance, "now", () => clock);
  t.mock.method(mining, "ensurePersistedAsteroidBaselines", function(...args) {
    clock += 4; return seed.apply(this, args);
  });
  t.mock.method(asteroids, "buildSystemAsteroidEntities", function(id, options) {
    fields.push({id,belts:options?.beltIDs}); return nativeBuild.call(this,id,options);
  });
  assert.equal(runtime.getSchedulerStatus(now).budgetMs, 8);
  assert.equal(runtime.getSchedulerStatus(now).maxDueFlightsPerTick, 64);
  let passes = 0;
  while (miners.some(f => f.phase === "docked" && !f.lastTransitionReason?.startsWith("waiting-for-ore-system")) && passes < 160) {
    const started = clock;
    runtime.machines.runScheduledFlights({scenes:new Map()},now);
    passes++;
    // A wing costs at most one 4 ms survey and one 4 ms seed. A system's belts
    // are surveyed once for the runtime, so a later wing there pays only its seed.
    const elapsed = clock - started;
    const queued = miners.some(f => f.phase === "docked" && !f.lastTransitionReason?.startsWith("waiting-for-ore-system"));
    assert.ok(elapsed >= 8 || !queued, `pass ${passes} stopped at ${elapsed} ms with wings still queued`);
    assert.ok(elapsed <= 16, `pass ${passes} ran ${elapsed} ms, more than one wing past its 8 ms budget`);
    if (passes === 1) assert.equal(miners.filter(f => f.phase !== "docked").length, 1);
    const sent = miners.filter(f => f.phase !== "docked");
    assert.equal(new Set(sent.map(f => `${f.currentSystemID}:${f.miningBeltReservation.beltID}`)).size, sent.length);
  }
  assert.equal(miners.filter(f => f.phase !== "docked").length, 146);
  assert.equal(miners.filter(f => f.phase === "docked")[0].lastTransitionReason, "waiting-for-ore-system");
  t.diagnostic(`${passes} passes, ${surveys} surveys for 146 wings`);
  assert.equal(surveys, surveyedSystems.size, "each system is surveyed once, not once per pass");
  assert.ok(passes < 146, `${passes} passes: cheaper repeat surveys let a pass send more than one wing`);
  assert.equal(fields.length,146);
  assert.ok(fields.every(row => row.belts?.length === 1), "unchosen belts never become native fields");
  assert.equal(new Set(fields.map(row => `${row.id}:${row.belts[0]}`)).size,146);
});
