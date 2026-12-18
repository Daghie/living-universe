"use strict";

// TEST-ONLY pick-up proof hook (EVEJS_TEST_ESCORTED_PICKUP, b28 lane A item 2 option B): inert unset and in an
// install; set, station trading notes the targets it tries to buy for and the hook seeds ONE cheap reachable seller per
// kind (empire: nearest low-sec station in the target's region over own high-sec + low-sec; pirate: nearest station
// of the hauler's home claim), once per world.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const proof = require("../src/_secondary/factionMarkets/pickupProof");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-pickupProofHook");

const EMPIRE = 500001, PIRATE = 500010, HOME_REGION = 10000002;
const EMPIRE_STATION = 60003760, PIRATE_STATION = 60010001;
const empireTarget = { factionID: EMPIRE, stationID: EMPIRE_STATION, typeID: 34, corporationID: 1 };
const pirateTarget = { factionID: PIRATE, stationID: PIRATE_STATION, typeID: 35, corporationID: 2 };
// Systems: 30000142 home (high), 30000150 low-sec 2 jumps, 30000160 low-sec 1 jump but another region,
// 30000170 low-sec 4 jumps; pirate claim 30010000 (target), 30010001 (1 jump).
const region = { 30000142: HOME_REGION, 30000150: HOME_REGION, 30000160: 10000033, 30000170: HOME_REGION,
  30010000: HOME_REGION, 30010001: HOME_REGION };
const low = new Set([30000150, 30000160, 30000170]);
const stations = { 30000150: [{ stationID: 60000150 }], 30000160: [{ stationID: 60000160 }], 30000170: [{ stationID: 60000170 }],
  30010000: [{ stationID: PIRATE_STATION }], 30010001: [{ stationID: 60010002 }] };
const homes = { [EMPIRE_STATION]: { solarSystemID: 30000142, regionID: HOME_REGION },
  [PIRATE_STATION]: { solarSystemID: 30010000, regionID: HOME_REGION } };

function call(state, extra = {}) {
  const seeds = [], logs = [];
  return proof.run({ spec: { auto: true, quantity: 400 }, state, hauler: need => ({ homeCorporationID: need.corporationID }),
    homeOf: id => homes[id] || null,
    empireReach: () => new Map([[30000142, 0], [30000150, 2], [30000160, 1], [30000170, 4]]),
    claimReach: () => new Map([[30010000, 0], [30010001, 1]]),
    lowsec: id => low.has(id), regionOf: id => region[id], stationsForSystem: id => stations[id] || [],
    anchorOf: typeID => (typeID === 34 ? 4.25 : 21), seed: async request => { seeds.push(request); },
    log: line => logs.push(line), ...extra }).then(result => ({ result, seeds, logs }));
}

test("env: auto[:quantity], only in a source checkout", () => {
  const warns = [];
  assert.equal(proof.readSpec({ env: { EVEJS_TEST_ESCORTED_PICKUP: "auto" }, exists: () => false, warn: line => warns.push(line) }), null);
  assert.match(warns[0], /test-only/);
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_ESCORTED_PICKUP: "auto" }, exists: () => true, warn: () => {} }),
    { auto: true, quantity: proof.DEFAULT_QUANTITY });
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_ESCORTED_PICKUP: "auto:120" }, exists: () => true, warn: () => {} }),
    { auto: true, quantity: 120 });
  for (const bad of ["yes", "auto:0", "auto:-3", "auto:1:2"]) {
    assert.equal(proof.readSpec({ env: { EVEJS_TEST_ESCORTED_PICKUP: bad }, exists: () => true, warn: () => {} }), null, bad);
  }
});

test("needs: noted per kind, bounded at 32, never twice, and no longer once that kind is seeded", () => {
  const state = {};
  assert.equal(proof.noteNeed(state, empireTarget, false), true);
  assert.equal(proof.noteNeed(state, empireTarget, false), false, "once per key");
  assert.equal(proof.noteNeed(state, pirateTarget, true), true);
  assert.equal(state.factionMarkets.pickupProof.needs[`${PIRATE}:${PIRATE_STATION}:35`].kind, "pirate");
  for (let i = 0; i < 40; i++) proof.noteNeed(state, { ...empireTarget, typeID: 1000 + i }, false);
  const ofKind = kind => Object.values(state.factionMarkets.pickupProof.needs).filter(need => need.kind === kind).length;
  assert.equal(ofKind("empire"), proof.MAX_NEEDS, "the cap is per kind");
  // b29 first pass: a full empire table must not starve the pirate kind (the proof run would show 0 pirate pick-ups).
  for (let i = 0; i < 40; i++) assert.equal(proof.noteNeed(state, { ...pirateTarget, typeID: 2000 + i }, true), i < proof.MAX_NEEDS - 1);
  assert.equal(ofKind("pirate"), proof.MAX_NEEDS);
  state.factionMarkets.pickupProof.seeded.empire = { key: "x" };
  state.factionMarkets.pickupProof.needs = {};
  assert.equal(proof.noteNeed(state, empireTarget, false), false, "empire seeded: no more empire needs");
  assert.equal(proof.noteNeed(state, pirateTarget, true), true);
});

test("run: empire -> nearest LOW-SEC station in the target's region; pirate -> nearest claim station, not its own", async () => {
  const state = {};
  proof.noteNeed(state, empireTarget, false);
  proof.noteNeed(state, pirateTarget, true);
  const { seeds, logs } = await call(state);
  assert.deepEqual(seeds, [
    { station_id: 60000150, type_id: 34, delta_quantity: 400, new_quantity: null, new_price: 2.13,
      reason: "TEST ONLY empire pick-up proof", adjustment_id: `pickup-proof:empire:${EMPIRE}:${EMPIRE_STATION}:34`, allow_create: true },
    { station_id: 60010002, type_id: 35, delta_quantity: 400, new_quantity: null, new_price: 10.5,
      reason: "TEST ONLY pirate pick-up proof", adjustment_id: `pickup-proof:pirate:${PIRATE}:${PIRATE_STATION}:35`, allow_create: true },
  ], "the 1-jump low-sec system is in another region; the pirate's own station is skipped");
  assert.match(logs[0], /seeded kind=empire .* seller_station=60000150 system=30000150 jumps=2 quantity=400 price=2.13$/);
  const again = await call(state);
  assert.equal(again.seeds.length, 0, "once per kind per world");
});

test("run: no docked hauler, no reachable seller or no claim -> nothing seeded, no attempt spent", async () => {
  const state = {};
  proof.noteNeed(state, empireTarget, false);
  proof.noteNeed(state, pirateTarget, true);
  let out = await call(state, { hauler: () => null });
  assert.equal(out.seeds.length, 0);
  out = await call(state, { empireReach: () => new Map([[30000142, 0]]), claimReach: () => null });
  assert.equal(out.seeds.length, 0);
  assert.deepEqual(state.factionMarkets.pickupProof.attempts, {});
  out = await call(state, { seed: async () => { throw new Error("daemon down"); } });
  assert.equal(state.factionMarkets.pickupProof.attempts.empire, 1, "a failed seed spends one of 5 attempts");
  assert.match(out.logs[0], /seed failed kind=empire/);
});

test("stage: unset or escorted routes OFF -> nothing (one cached env read)", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_ESCORTED_PICKUP;
  delete process.env.EVEJS_TEST_ESCORTED_PICKUP;
  try {
    const state = {};
    await stage.run({ port: { runtimeState: state, marketEscortedRoutesEnabled: () => true }, livingState: {} });
    assert.equal(state.factionMarkets, undefined);
    assert.equal(stage.order, 213);
  } finally {
    if (saved !== undefined) process.env.EVEJS_TEST_ESCORTED_PICKUP = saved;
    proof._resetForTest();
  }
});
