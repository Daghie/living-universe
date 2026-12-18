"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createOrdinaryOrePresence } = require("../src/_secondary/ordinaryOrePresence");
const { createAsteroidYieldSurvey, createMiningBeltSurvey, prepareOreTypeSelection, advanceCurvedOffset } =
  require("../src/_secondary/asteroidYieldSurvey");

function fixture(seed = 1) {
  let selected = 0;
  const d = {
    belts: () => [100, 101].map(itemID => ({ itemID, fieldSeed: seed + itemID, position: { x: itemID } })),
    style: () => ({}), profile: () => ({ count: 100 }),
    pool: () => ({ orePool: [19, 1230, 1227].map(typeID => ({ typeID, spawnWeight: 1 })), securityClass: "lowsec" }),
    rng(value) { let n = value; return () => ((n = (Math.imul(n, 1664525) + 1013904223) >>> 0) / 4294967296); },
    subset(pool, _security, rng) { rng(); return pool; },
    prepareSelect(pool) { const pick = prepareOreTypeSelection(pool); return rng => { selected++; return pick(rng); }; },
    advanceOffset: advanceCurvedOffset, itemID: (belt, index) => belt * 1000 + index,
    moons: () => [], available: (_id, row) => row.resourceSource !== "moon-belt", report() {},
  };
  return { d, get selected() { return selected; }, reset() { selected = 0; } };
}

test("native existence stops at the first exact rock and creates no full inventory", () => {
  const f = fixture(), rows = createAsteroidYieldSurvey(f.d)(1).yields;
  f.reset();
  const typeID = rows[4].yieldTypeID, first = rows.findIndex(row => row.yieldTypeID === typeID);
  assert.equal(createOrdinaryOrePresence(f.d)(1, typeID, new Map()), true);
  assert.equal(f.selected, first + 1, "all and only the native draws up to the first live matching identity are visited");
  f.reset();
  assert.equal(createOrdinaryOrePresence(f.d)(1, 999, new Map()), false);
  assert.equal(f.selected, 200, "an absent type is proved against the complete native sequence");
});

test("saved depletion, replacement and saved ore outside the pool match the full authoritative survey", () => {
  const f = fixture(), generated = createAsteroidYieldSurvey(f.d)(1).yields;
  let saved = new Map(generated.map(row => [row.entityID, { ...row, remainingQuantity: 0 }]));
  const full = createMiningBeltSurvey({ generate: createAsteroidYieldSurvey(f.d),
    saved: () => Object.fromEntries(saved), available: f.d.available });
  const has = createOrdinaryOrePresence(f.d);
  for (const typeID of [19, 1230, 1227, 17426]) assert.equal(has(1, typeID, saved), full(1).some(r => r.yieldTypeID === typeID));
  const row = generated[0]; saved.set(row.entityID, { ...row, yieldTypeID: 17426, remainingQuantity: 10 });
  assert.equal(has(1, 17426, saved), true);
  assert.equal(has(1, row.yieldTypeID, saved), false, "the replaced identity cannot advertise its old prospective type");
  saved = new Map();
  assert.equal(has(1, row.yieldTypeID, saved), true, "a new dispatch sees deletion of the saved mask");
});

test("invalid rows and resources refused by their native owner cannot prove existence", () => {
  const f = fixture();
  const rows = [
    { entityID: 9, beltID: 999, yieldTypeID: 17426, remainingQuantity: 10 },
    { entityID: 0, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10 },
    { entityID: 10, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10, yieldKind: "gas" },
    { entityID: 11, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10, resourceSource: "moon-belt" },
  ];
  assert.equal(createOrdinaryOrePresence(f.d)(1, 17426, new Map(rows.map(r => [r.entityID, r]))), false);
});

test("one hundred native sequences with saved masks preserve every type answer", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const f = fixture(seed), generate = createAsteroidYieldSurvey(f.d), initial = generate(1).yields;
    const saved = new Map(initial.filter((_, i) => i % 3 === 0).map((row, i) => [row.entityID,
      { ...row, remainingQuantity: i % 2 ? 10 : 0, yieldTypeID: i % 5 ? row.yieldTypeID : 17426 }]));
    const full = createMiningBeltSurvey({ generate, saved: () => Object.fromEntries(saved), available: f.d.available })(1);
    const has = createOrdinaryOrePresence(f.d);
    for (const typeID of [19, 1230, 1227, 17426, 999])
      assert.equal(has(1, typeID, saved), full.some(row => row.yieldTypeID === typeID), `seed ${seed}, type ${typeID}`);
  }
});

// Draft option 1 (owner decides): a belt that already saved its generation (its rocks' types)
// answers from those saved types, not from a replay of today's pool, so a later policy change
// (the empire deep-ore switch adding Arkonor to corridor belts) cannot advertise ore its rocks
// never had. A belt with no saved generation still replays the pool.
test("a belt's saved generation, not the current pool, decides its prospective ore", () => {
  const f = fixture();
  const replay = createAsteroidYieldSurvey(f.d)(1).yields;
  const savedTypes = replay.filter(row => row.beltID === 100).map(row => row.yieldTypeID);
  // The pool later gains Arkonor (22); belt 100 was generated before that, belt 101 was not.
  const pool = f.d.pool;
  f.d.pool = () => ({ ...pool(), orePool: [...pool().orePool, { typeID: 22, spawnWeight: 50 }] });
  f.d.generation = (_systemID, beltID) => (beltID === 100 ? { typeIDs: savedTypes } : null);
  const rows = createAsteroidYieldSurvey(f.d)(1).yields;
  assert.deepEqual(rows.filter(row => row.beltID === 100).map(row => row.yieldTypeID), savedTypes, "saved belt keeps its own rocks");
  assert.deepEqual(rows.filter(row => row.beltID === 100).map(row => row.entityID), replay.filter(row => row.beltID === 100).map(row => row.entityID));
  assert.ok(!rows.some(row => row.beltID === 100 && row.yieldTypeID === 22), "no Arkonor at the saved belt");
  assert.ok(rows.some(row => row.beltID === 101 && row.yieldTypeID === 22), "the unsaved belt draws from the new pool");
  const has = createOrdinaryOrePresence(f.d);
  f.d.belts = () => [{ itemID: 100, fieldSeed: 101, position: { x: 100 } }];
  assert.equal(has(1, 22, new Map()), false, "presence: only a saved belt, and it never had Arkonor");
  assert.equal(has(1, savedTypes[0], new Map()), true);
  f.d.generation = () => null;
  assert.equal(createOrdinaryOrePresence(f.d)(1, 22, new Map()), true, "without a saved generation the replay is the answer, as before");
});

test("a system's ore types: saved belts give their saved rock types; the pool speaks only for unsaved belts", () => {
  const { systemOreTypeIDs } = require("../src/_secondary/asteroidYieldSurvey");
  const pool = () => ({ orePool: [{ typeID: 19 }, { typeID: 22 }] });
  const belts = () => [{ itemID: 100 }, { itemID: 101 }];
  assert.deepEqual(systemOreTypeIDs({ belts, pool, generation: () => null }, 1), [19, 22], "nothing saved: the pool, in its order");
  assert.deepEqual(systemOreTypeIDs({ belts, pool }, 1), [19, 22], "no generation reader: as before");
  assert.deepEqual(systemOreTypeIDs({ belts, pool, generation: () => ({ typeIDs: [1230, 19] }) }, 1), [1230, 19],
    "every belt saved: only their rocks, no Arkonor the pool gained later");
  assert.deepEqual(systemOreTypeIDs({ belts, pool, generation: (_s, beltID) => (beltID === 100 ? { typeIDs: [1230] } : null) }, 1),
    [19, 22, 1230], "one belt unsaved: the pool for it, plus the saved belt's rocks");
});
