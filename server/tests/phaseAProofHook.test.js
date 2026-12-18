"use strict";

// TEST-ONLY phase A proof hook (EVEJS_TEST_PHASE_A_IMPORT): inert unset and in an install; set, it marks the key
// lasting, seeds one in-reach remote seller once per world, keeps the key lasting until an import starts, and logs
// the import chain. The stage only reads the env (once) when unset.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const proof = require("../src/_secondary/factionMarkets/phaseAProof");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-phaseAProofHook");

const FACTION = 500001, HOME = 60003760, TYPE = 34;
const spec = { factionID: FACTION, stationID: HOME, typeID: TYPE, quantity: 400, price: 0, key: `${FACTION}:${HOME}:${TYPE}` };
const HOUR = 3_600_000;

// Import reach: home region 10000002; two remote regions; systems with jumps.
const entry = { regions: [{ regionID: 10000033, jumps: 3 }, { regionID: 10000016, jumps: 5 }],
  systems: new Map([[30000142, 0], [30002000, 4], [30001999, 3], [30003000, 5]]) };
const regionOf = id => ({ 30000142: 10000002, 30002000: 10000033, 30001999: 10000033, 30003000: 10000016 })[id];
const stationsForSystem = id => ({ 30001999: [], 30002000: [{ stationID: 60009002 }, { stationID: 60009001 }],
  30003000: [{ stationID: 60008000 }] })[id] || [];
const imports = { lastingMs: 24 * HOUR, candidates: () => entry };

function call(state, extra = {}) {
  const seeds = [], logs = [];
  return proof.run({ spec, state, onlineMs: 100 * HOUR, imports, home: { solarSystemID: 30000142, regionID: 10000002 },
    regionOf, stationsForSystem, anchorPrice: 10, seed: async request => { seeds.push(request); return { applied: true }; },
    log: line => logs.push(line), ...extra }).then(result => ({ result, seeds, logs }));
}

test("env: parsed only in a source checkout; a malformed value or an install is refused", () => {
  const warns = [];
  assert.equal(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "500001:60003760:34" }, exists: () => false,
    warn: line => warns.push(line) }), null, "an install refuses it");
  assert.match(warns[0], /test-only/);
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "500001:60003760:34:200:7.5" }, exists: () => true, warn: () => {} }),
    { factionID: 500001, stationID: 60003760, typeID: 34, quantity: 200, price: 7.5, key: "500001:60003760:34" });
  assert.equal(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "500001:60003760:34" }, exists: () => true, warn: () => {} }).quantity,
    proof.DEFAULT_QUANTITY);
  for (const bad of ["500001:60003760", "a:b:c", "1:2:3:0", "1:2:3:4:-1", "1:2:3:4:5:6"]) {
    assert.equal(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: bad }, exists: () => true, warn: () => {} }), null, bad);
  }
});

test("seller: nearest remote region first, nearest system in it with an NPC station, lowest station id", () => {
  assert.deepEqual(proof.pickSeller({ entry, regionOf, stationsForSystem }),
    { stationID: 60009001, systemID: 30002000, regionID: 10000033, jumps: 4 }, "30001999 has no station; 30002000 is next");
  assert.equal(proof.pickSeller({ entry: { regions: [], systems: new Map() }, regionOf, stationsForSystem }), null);
});

test("set: marks the key lasting, seeds ONE remote sell order once per world, logs both", async () => {
  const state = {};
  const first = await call(state);
  assert.deepEqual(state.factionMarkets.importShortages[spec.key], { since: 76 * HOUR, seen: 100 * HOUR }, "past the 24 h clock");
  assert.equal(first.seeds.length, 1);
  assert.deepEqual(first.seeds[0], { station_id: 60009001, type_id: TYPE, delta_quantity: 400, new_quantity: null, new_price: 5,
    reason: "TEST ONLY phase A proof", adjustment_id: `phase-a-proof:${spec.key}`, allow_create: true });
  assert.ok(first.logs.some(line => /marked lasting/.test(line)));
  assert.ok(first.logs.some(line => /seeded sell order .* seller_station=60009001 .* jumps=4 quantity=400 price=5/.test(line)));
  const second = await call(state);
  assert.equal(second.seeds.length, 0, "once per world");
  // A pass that found the key not short deleted the clock: the hook marks it lasting again until an import starts.
  delete state.factionMarkets.importShortages[spec.key];
  await call(state);
  assert.ok(state.factionMarkets.importShortages[spec.key]);
  const trades = [{ tradeID: "t1", kind: "buy", marketImport: { fromRegionID: 10000033, jumps: 4 }, destinationStationID: HOME,
    stationID: 60009001, typeID: TYPE, quantity: 300, price: 5, status: "awaiting_collection" }];
  delete state.factionMarkets.importShortages[spec.key];
  const started = await call(state, { trades });
  assert.equal(state.factionMarkets.importShortages[spec.key], undefined, "an import started: the clock is left alone");
  assert.ok(started.logs.some(line => /import key=.* trade=t1 step=bought/.test(line)));
});

test("chain log: bought -> arrived -> a resale listing at home, each step once", async () => {
  const state = {};
  const buy = { tradeID: "t1", kind: "buy", marketImport: { jumps: 4 }, destinationStationID: HOME, stationID: 60009001,
    typeID: TYPE, quantity: 300, price: 5, status: "awaiting_collection" };
  let out = await call(state, { trades: [buy] });
  assert.equal(out.logs.filter(line => /step=bought/.test(line)).length, 1);
  buy.status = "settled";
  const sell = { tradeID: "s1", kind: "sell", stationID: HOME, typeID: TYPE, quantity: 50, price: 9, status: "open" };
  out = await call(state, { trades: [buy, sell] });
  assert.equal(out.logs.filter(line => /step=arrived-stock-credited/.test(line)).length, 1);
  assert.equal(out.logs.filter(line => /resale listing .* trade=s1/.test(line)).length, 1);
  out = await call(state, { trades: [buy, sell] });
  assert.equal(out.logs.filter(line => /step=|resale/.test(line)).length, 0, "no repeats");
});

test("a failed seed is retried at most 5 times; no reach -> logged, no seed", async () => {
  const state = {};
  let calls = 0;
  for (let i = 0; i < 7; i++) await call(state, { seed: async () => { calls++; throw Error("daemon down"); } });
  assert.equal(calls, proof.MAX_SEED_ATTEMPTS);
  const none = {};
  const out = await call(none, { imports: { lastingMs: 24 * HOUR, candidates: () => ({ regions: [], systems: new Map() }) } });
  assert.equal(out.seeds.length, 0);
  assert.ok(out.logs.some(line => /no NPC station in the faction's import reach/.test(line)));
});

test("stage: unset env (every install) or imports OFF does nothing; order 212 runs before station trading", async () => {
  proof._resetForTest();
  const touched = [];
  const port = new Proxy({}, { get: (_target, name) => { touched.push(name); return () => true; } });
  await stage.run({ port, workBudget: null });
  assert.deepEqual(touched, [], "unset: no port member is read");
  assert.equal(stage.order, 212);
  assert.ok(stage.order > 210 && stage.order < 215, "after industry, before station trading");
});

test("auto: picks the first noted shortage key with a docked hauler and an in-reach seller; logs candidates; sticks", async () => {
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "auto" }, exists: () => true, warn: () => {} }),
    { auto: true, factionID: 0, quantity: proof.DEFAULT_QUANTITY, price: 0 });
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "auto:500001:200:9" }, exists: () => true, warn: () => {} }),
    { auto: true, factionID: 500001, quantity: 200, price: 9 });
  assert.equal(proof.readSpec({ env: { EVEJS_TEST_PHASE_A_IMPORT: "auto:x" }, exists: () => true, warn: () => {} }), null);
  const state = { factionMarkets: { importShortages: {
    "500001:60000001:35": { since: 1, seen: 1 },      // no hauler docked there
    [`500001:${HOME}:36`]: { since: 1, seen: 1 },     // chosen
    [`500001:${HOME}:37`]: { since: 1, seen: 1 } } } };
  const auto = { auto: true, factionID: 0, quantity: 400, price: 0 };
  const seeds = [], logs = [];
  const args = { spec: auto, state, onlineMs: 100 * HOUR, imports, regionOf, stationsForSystem,
    seed: async request => { seeds.push(request); }, log: line => logs.push(line),
    hasHauler: (_faction, stationID) => stationID === HOME,
    homeOf: stationID => (stationID === HOME ? { solarSystemID: 30000142, regionID: 10000002 } : { solarSystemID: 1, regionID: 1 }),
    anchorOf: typeID => (typeID === 36 ? 20 : 0) };
  await proof.run(args);
  assert.equal(state.factionMarkets.phaseAProof.key, `500001:${HOME}:36`);
  assert.ok(logs.some(line => /candidate key=500001:60003760:36 seller_jumps=4/.test(line)));
  assert.ok(logs.some(line => /auto-picked key=500001:60003760:36/.test(line)));
  assert.equal(seeds[0].type_id, 36);
  assert.equal(seeds[0].new_price, 10, "half of that type's anchor");
  // Later pulses keep the same key even when the clocks change.
  state.factionMarkets.importShortages = { [`500001:${HOME}:37`]: { since: 1, seen: 1 } };
  await proof.run(args);
  assert.equal(state.factionMarkets.phaseAProof.key, `500001:${HOME}:36`);
  // Nothing noted yet: waits, seeds nothing.
  const empty = { factionMarkets: {} };
  assert.deepEqual(await proof.run({ ...args, state: empty }), { waiting: true });
  // auto:<factionID>: only that faction's keys.
  const other = { factionMarkets: { importShortages: { [`500002:${HOME}:38`]: { since: 1, seen: 1 }, [`500001:${HOME}:39`]: { since: 1, seen: 1 } } } };
  await proof.run({ ...args, spec: { ...auto, factionID: 500002 }, state: other });
  assert.equal(other.factionMarkets.phaseAProof.key, `500002:${HOME}:38`);
});

test("4 h run fix: on a fresh world (online clock < 24 h, key noted at 0) the key still becomes lasting", async () => {
  const state = { factionMarkets: { importShortages: { [spec.key]: { since: 0, seen: HOUR } } } };
  const logs = [];
  await proof.run({ spec, state, onlineMs: HOUR, imports, home: { solarSystemID: 30000142, regionID: 10000002 },
    regionOf, stationsForSystem, anchorPrice: 10, seed: async () => {}, log: line => logs.push(line) });
  const row = state.factionMarkets.importShortages[spec.key];
  assert.equal(row.since, HOUR - 24 * HOUR, "a clock before 0");
  assert.ok(logs.some(line => /marked lasting/.test(line)));
  // The real import clock agrees: lasting now.
  const real = require("../src/_secondary/factionMarkets/imports").createMarketImports({ state, onlineMs: HOUR,
    getFactionID: () => FACTION, lastingMs: 24 * HOUR, reach: () => new Map() });
  assert.equal(real.noteTarget(spec.key, true).lasting, true);
});
