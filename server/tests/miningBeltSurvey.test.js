"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createAsteroidYieldSurvey, createMiningBeltSurvey, prepareOreTypeSelection,
  advanceCurvedOffset } = require("../src/_secondary/asteroidYieldSurvey");
const { createMiningBeltDispatch, snapshotsForFit } = require("../src/_secondary/miningBeltDispatch");

test("identical fitted channels share one build per pass, with live refit/skill/drone changes and empty results", () => {
  const fit = { shipTypeID: 1, modules: [{typeID:2,quantity:2}], charges: [{typeID:3,quantityPerModule:1}],
    droneBay: [{typeID:4,quantity:1}], resourceFamily:"ore", skillMap:new Map([[10,2],[11,3]]) };
  let builds = 0;
  const build = () => { builds++; return []; }, cache = new Map();
  assert.deepEqual(snapshotsForFit(fit,cache,build), []);
  assert.deepEqual(snapshotsForFit({...fit,skillMap:new Map([[11,3],[10,2]])},cache,build), []);
  assert.equal(builds,1, "identical skills in another insertion order are the same fit, even with no channels");
  fit.charges[0].typeID++;
  snapshotsForFit(fit,cache,build); assert.equal(builds,2);
  fit.modules[0].quantity++;
  snapshotsForFit(fit,cache,build); assert.equal(builds,3);
  fit.droneBay[0].quantity++;
  snapshotsForFit(fit,cache,build); assert.equal(builds,4);
  fit.skillMap.set(10,4);
  snapshotsForFit(fit,cache,build); assert.equal(builds,5);
  snapshotsForFit(fit,new Map(),build); assert.equal(builds,6, "a new pass owns a new cache");
});

test("the compact survey keeps the native RNG draws and reads the system pool once", () => {
  let pools = 0, offsets = 0, moons = 0;
  const survey = createAsteroidYieldSurvey({
    belts: () => [{ itemID: 10 }, { itemID: 20 }], style: () => ({}), profile: () => ({ count: 3 }),
    pool: () => { pools++; return { orePool: [1], securityClass: "highsec" }; },
    rng: () => { let draw = 0; return () => ++draw; },
    subset: (_pool, _security, rng) => [rng()], select: (_subset, rng) => ({ typeID: rng() }),
    offset: (_profile, _index, _count, rng) => { offsets++; rng(); rng(); },
    itemID: (beltID, index) => beltID * 100 + index,
    moons: () => { moons++; return []; }, report: () => assert.fail("unexpected moon error"),
  });
  const result = survey(1);
  assert.equal(result.success, true);
  assert.deepEqual(result.yields.map(r => r.yieldTypeID), [2, 5, 8, 2, 5, 8]);
  assert.equal(pools, 1); assert.equal(offsets, 6); assert.equal(moons, 2);
  assert.deepEqual(survey(0), { success: false, errorMsg: "SOLAR_SYSTEM_NOT_FOUND" });
});

test("a synchronous belt survey reads each ore weight once, with no retained answer on the next call", () => {
  let weightReads = 0, selections = 0, weight = 1, draws = 0;
  const pool = Array.from({ length: 8 }, (_, i) => ({ typeID: i + 1,
    get spawnWeight() { weightReads++; return i === 0 ? weight : 1; } }));
  const survey = createAsteroidYieldSurvey({
    belts: () => [{ itemID: 10 }, { itemID: 20 }], style: () => ({}), profile: () => ({ count: 400 }),
    pool: () => ({ orePool: pool }), rng: () => () => { draws++; return 0.5; },
    subset: rows => rows, select: () => { selections++; assert.fail("per-rock normalization"); },
    prepareSelect: prepareOreTypeSelection, advanceOffset: advanceCurvedOffset,
    offset: () => assert.fail("survey must not allocate physical offsets"), itemID: (id, i) => id * 1000 + i,
    moons: () => [], report: () => assert.fail("unexpected moon error"),
  });
  assert.ok(survey(1).yields.every(row => row.yieldTypeID === 4));
  assert.equal(weightReads, 16, "800 rocks share two prepared eight-entry subsets");
  assert.equal(selections, 0);
  assert.equal(draws, 800 * 12, "one weighted selection and all eleven native offset draws per rock");
  weight = 100;
  assert.ok(survey(1).yields.every(row => row.yieldTypeID === 1));
  assert.equal(weightReads, 32, "an in-place edit is visible on the next synchronous call");
});

test("a retained survey builds each system's ordinary rows once, reads moons live and hands out copies", () => {
  const work = { pools: 0, profiles: 0, moons: 0 };
  let beltRows = [{ itemID: 10 }, { itemID: 20 }], moonQuantity = 7;
  const deps = {
    belts: () => [...beltRows], style: () => ({}), profile: () => (work.profiles++, { count: 3 }),
    pool: () => (work.pools++, { orePool: [1], securityClass: "lowsec" }),
    rng: seed => { let draw = seed; return () => ++draw; },
    subset: (_pool, _security, rng) => [rng()], select: (_subset, rng) => ({ typeID: rng() }),
    offset: (_profile, _index, _count, rng) => { rng(); rng(); },
    itemID: (beltID, index) => beltID * 100 + index,
    moons: (_id, belt) => (work.moons++, belt.itemID === 20 ? [{ itemID: 9001, beltID: 20, miningYieldTypeID: 45490,
      resourceQuantity: moonQuantity, resourceSource: "moon-belt", resourceGeneration: 1 }] : []),
    report: () => assert.fail("unexpected moon error"),
  };
  const retained = new Map();
  const live = createAsteroidYieldSurvey(deps), kept = createAsteroidYieldSurvey(deps, { retained, retainedLimit: 2 });
  const expected = live(1);
  Object.assign(work, { pools: 0, profiles: 0, moons: 0 });
  for (let call = 0; call < 50; call++) assert.deepEqual(kept(1), expected);
  assert.equal(work.pools, 1, "the ore pool is read once for the system");
  assert.equal(work.profiles, 2, "each belt's field is built once");
  assert.equal(work.moons, 100, "moon rows are read on every call");

  kept(1).yields[0].remainingQuantity = 0;
  assert.equal(kept(1).yields[0].remainingQuantity, 1, "a caller's edit never reaches the next answer");
  moonQuantity = 3;
  assert.equal(kept(1).yields.find(row => row.entityID === 9001).remainingQuantity, 3);

  beltRows = [{ itemID: 10 }];
  assert.deepEqual(kept(1).yields.map(row => row.entityID), [1001, 1002, 1003], "new belt rows rebuild the system");
  assert.equal(work.profiles, 3);
  kept(2); kept(3);
  assert.equal(retained.size, 2);
  assert.equal(retained.has(1), false, "the oldest system is dropped at the limit");
});

test("saved depletion and moon readiness win, and edits/replacement/deletion are visible on the next survey", () => {
  const row = (id, quantity, extra = {}) => ({ entityID: id, beltID: id, yieldTypeID: 1230,
    yieldKind: "ore", remainingQuantity: quantity, ...extra });
  let saved = { 1: row(1, 0), 2: row(2, 5), 4: row(4, 5, { resourceSource: "moon-belt" }) };
  let ready = false, reads = 0;
  const survey = createMiningBeltSurvey({ generate: () => ({ success: true, yields: [row(1, 1), row(2, 1), row(3, 1)] }),
    saved: () => { reads++; return saved; }, available: (_id, rock) => rock.resourceSource !== "moon-belt" || ready });
  const before = structuredClone(saved);
  assert.deepEqual(survey(1).map(r => r.entityID), [2, 3]);
  assert.deepEqual(saved, before, "a prospective row is never persisted or credited");
  saved[2].remainingQuantity = 0; ready = true;
  assert.deepEqual(survey(1).map(r => r.entityID), [4, 3]);
  saved = { 1: row(1, 9) };
  assert.deepEqual(survey(1).map(r => r.entityID), [1, 2, 3]);
  delete saved[1];
  assert.deepEqual(survey(1).map(r => r.entityID), [1, 2, 3]);
  assert.equal(reads, 4, "the adapter retains no quantities or coverage across calls");
});

test("one dispatch groups a system once and seeds only each chosen belt, never every surveyed belt", () => {
  const route = { systemID: 1, resourceFamily: "ore", kind: "duty" };
  const belts = Array.from({ length: 64 }, (_, i) => ({ itemID: i + 1 })), seeds = [];
  let surveys = 0;
  const pass = createMiningBeltDispatch({ belts: () => belts, mineables: () => {
    surveys++; return belts.map(b => ({ beltID: b.itemID, yieldTypeID: 1230, remainingQuantity: 1 }));
  }, snapshots: () => [{}], compatible: () => true,
    seed: (systemID, beltID) => { seeds.push([systemID, beltID]); return { success: true }; },
  }).createPass(Array.from({ length: 5000 }, () => ({ family: "hauler" })));
  for (let i = 0; i < 32; i++) {
    const flight = { flightID: `wing-${i}`, family: "miner", phase: "docked", currentSystemID: 1 };
    const selected = pass.select(flight, route, 1000);
    assert.ok(selected.belt);
    pass.claim(flight, { ...route, dutyAnchorID: selected.belt.itemID }, true);
  }
  assert.equal(surveys, 1); assert.equal(seeds.length, 32);
  assert.equal(new Set(seeds.map(([, id]) => id)).size, 32);
  assert.ok(seeds.every(([id]) => id === 1));
});

test("a failed selected-belt seed cannot reserve or launch a wing", () => {
  let reserved = 0;
  const route = { systemID: 1, dutyAnchorID: 1, resourceFamily: "ore", kind: "duty" };
  const flight = { family: "miner", flightID: "wing", phase: "docked", currentSystemID: 1 };
  const dispatch = createMiningBeltDispatch({ flights: () => ({ wing: flight }), belts: () => [{ itemID: 1 }],
    mineables: () => [{ beltID: 1, yieldTypeID: 1230, remainingQuantity: 1 }], snapshots: () => [{}],
    compatible: () => true, seed: () => ({ success: false }), reserve: () => reserved++ });
  assert.equal(dispatch.prepareDeparture(flight, route, 1000), true);
  assert.equal(reserved, 0); assert.equal(flight.phase, "docked");
  assert.equal(flight.lastTransitionReason, "waiting-for-ore-system");
});
