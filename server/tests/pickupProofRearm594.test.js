"use strict";
// #594 (b29): the TEST ONLY escorted pick-up proof was one-shot - seeded[kind] was never cleared, so run8's one empire
// target that was never bought ended the proof. Now a seeded kind with no pick-up started within REARM_MS world time is
// re-armed (target -> failed, never chosen again; at most MAX_ATTEMPTS), a target an open procurement bid covers is not
// chosen, and a started pick-up stops the re-arm. RED on the code before: never re-seeds, ignores openBid.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const proof = require("../src/_secondary/factionMarkets/pickupProof");

const EMPIRE = 500001, HOME_REGION = 10000002, T0 = 1_800_000_000_000;
const targetA = { factionID: EMPIRE, stationID: 60003760, typeID: 34, corporationID: 1 };
const targetB = { factionID: EMPIRE, stationID: 60003761, typeID: 35, corporationID: 1 };
const homes = { 60003760: { solarSystemID: 30000142, regionID: HOME_REGION }, 60003761: { solarSystemID: 30000142, regionID: HOME_REGION } };

function call(state, nowMs, extra = {}) {
  const seeds = [], logs = [];
  return proof.run({ spec: { auto: true, quantity: 400 }, state, nowMs, hauler: need => (need.kind === "empire" ? {} : null),
    homeOf: id => homes[id] || null, empireReach: () => new Map([[30000142, 0], [30000150, 2]]), claimReach: () => null,
    lowsec: id => id === 30000150, regionOf: () => HOME_REGION, stationsForSystem: id => (id === 30000150 ? [{ stationID: 60000150 }] : []),
    anchorOf: () => 10, seed: async request => { seeds.push(request); }, log: line => logs.push(line), ...extra })
    .then(() => ({ seeds, logs }));
}

test("a seeded target with no pick-up after 30 world min is re-armed: the next target is seeded, the failed one never again", async () => {
  const state = {};
  proof.noteNeed(state, targetA, false);
  proof.noteNeed(state, targetB, false);
  let out = await call(state, T0);
  assert.equal(out.seeds.length, 1);
  const first = state.factionMarkets.pickupProof.seeded.empire;
  assert.equal(first.key, "500001:60003760:34");
  assert.equal(first.seededAtMs, T0);
  out = await call(state, T0 + proof.REARM_MS - 1);
  assert.equal(out.seeds.length, 0, "still inside the window");
  out = await call(state, T0 + proof.REARM_MS);
  assert.match(out.logs[0], /re-arm kind=empire: no pick-up started for 500001:60003760:34 within 30 world min/);
  assert.equal(out.seeds.length, 1, "re-armed and seeded the next target in the same pulse");
  assert.equal(state.factionMarkets.pickupProof.seeded.empire.key, "500001:60003761:35");
  assert.equal(state.factionMarkets.pickupProof.attempts.empire, 2);
  assert.equal(proof.noteNeed(state, targetA, false), false, "the failed target is not noted again");
  assert.ok(state.factionMarkets.pickupProof.failed["500001:60003760:34"]);
});

test("a started pick-up is never re-armed; a target an open bid covers is never chosen", async () => {
  const state = {};
  proof.noteNeed(state, targetA, false);
  proof.noteNeed(state, targetB, false);
  const out = await call(state, T0, { openBid: need => need.stationID === targetA.stationID });
  assert.equal(out.seeds.length, 1);
  assert.equal(state.factionMarkets.pickupProof.seeded.empire.key, "500001:60003761:35", "A skipped: its bid covers the need");
  assert.equal(proof.noteStarted(state, targetB, false, T0 + 5), true);
  const later = await call(state, T0 + 10 * proof.REARM_MS);
  assert.equal(later.seeds.length, 0);
  assert.equal(state.factionMarkets.pickupProof.seeded.empire.startedAtMs, T0 + 5);
});

test("re-arms stop at MAX_ATTEMPTS; a pre-b29 seeded row (no seededAtMs) starts its window at the next pulse", async () => {
  const state = { factionMarkets: { pickupProof: { needs: {}, attempts: { empire: proof.MAX_ATTEMPTS },
    seeded: { empire: { key: "500001:60003760:34", sellerStationID: 60000150 } } } } };
  let out = await call(state, T0);
  assert.equal(state.factionMarkets.pickupProof.seeded.empire.seededAtMs, T0, "window starts now");
  out = await call(state, T0 + 2 * proof.REARM_MS);
  assert.equal(out.logs.length, 0, "attempts used up: the last seeded row stays, no re-arm");
  assert.ok(state.factionMarkets.pickupProof.seeded.empire);
});
