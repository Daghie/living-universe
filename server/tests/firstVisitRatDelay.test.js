"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test"), assert = require("node:assert/strict");
const beltRats = require("../src/space/npc/beltRatRuntime");
const beltQuietWindow = require("../src/_secondary/beltQuietWindow");

// Public belts stay quiet for 15-20 minutes after their first visitor (player or Living Universe
// pilot) arrives. The same quiet time at ore and gas sites is _secondary/siteQuietWindow.js, not tested here.
const MIN = 60_000;
const config = {
  asteroidBeltNpcRatsEnabled: true,
  asteroidBeltNpcRatHighSecChance: 1, asteroidBeltNpcRatLowSecChance: 1, asteroidBeltNpcRatNullSecChance: 1,
  asteroidBeltNpcRatRollCooldownMs: 0, asteroidBeltNpcRatRespawnCooldownMs: 20 * MIN,
  asteroidBeltNpcRatFirstVisitDelayMinMs: 15 * MIN, asteroidBeltNpcRatFirstVisitDelayMaxMs: 20 * MIN,
  asteroidBeltNpcRatSpecialsEnabled: false,
};
const belt = { itemID: 40_000_001, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 }, radius: 10_000 };
// A wormhole system is not an eligible belt-rat band: a roll that passes the delay gates stops at
// SECURITY_BAND_NOT_ELIGIBLE, before any NPC reference data is needed.
const scene = { systemID: 31_000_005, getEntityByID: () => null, dynamicEntities: new Map(), staticEntities: [belt] };
const arrive = (nowMs, extra = {}) => beltRats.maybeSpawnForBeltArrival(scene, {}, belt, {
  config: { ...config, ...(extra.config || {}) }, nowMs, random: () => 0.5, ...extra, config: { ...config, ...(extra.config || {}) },
});
const state = () => beltRats._testing.getOrCreateBeltState(scene.systemID, belt.itemID);
const quiet = () => beltQuietWindow.windowOf(state());

test.beforeEach(() => beltRats._testing.resetForTests());

test("the first arrival at a belt does not roll for rats and starts a 15-20 minute window", () => {
  const t0 = 1_000_000_000_000;
  const result = arrive(t0);
  assert.equal(result.reason, "FIRST_VISIT_DELAY");
  assert.equal(result.spawned, false);
  const wait = quiet().eligibleAtMs - t0;
  assert.ok(wait >= 15 * MIN && wait <= 20 * MIN, `window ${wait}`);
});

test("rats stay out for the whole window and a later visit never restarts it", () => {
  const t0 = 1_000_000_000_000;
  arrive(t0);
  const eligibleAt = quiet().eligibleAtMs;
  assert.equal(arrive(t0 + 14 * MIN).reason, "FIRST_VISIT_DELAY");
  assert.equal(arrive(eligibleAt - 1).reason, "FIRST_VISIT_DELAY");
  assert.equal(quiet().eligibleAtMs, eligibleAt);
  assert.notEqual(arrive(eligibleAt).reason, "FIRST_VISIT_DELAY");
});

test("a belt visited long ago has no window left for the next arrival", () => {
  const t0 = 1_000_000_000_000;
  arrive(t0);
  assert.notEqual(arrive(t0 + 3 * 60 * MIN).reason, "FIRST_VISIT_DELAY");
});

test("forced spawns (GM and monitor tools) skip the window", () => {
  const stub = () => ({ success: true, data: { spawned: [], requestedAmount: 1 } });
  const result = arrive(1_000_000_000_000, { forceSpawn: true, spawnNativeDefinitionsInContext: stub });
  assert.notEqual(result.reason, "FIRST_VISIT_DELAY");
  assert.equal(quiet().firstVisitedAtMs, null, "a forced spawn is not a visit");
});

test("the window is never shorter than 15 minutes, whatever the settings say", () => {
  for (const [lo, hi] of [[0, 0], [5 * MIN, 5 * MIN], [0, 20 * MIN]]) {
    beltRats._testing.resetForTests();
    const t0 = 1_000_000_000_000;
    const cfg = { config: { asteroidBeltNpcRatFirstVisitDelayMinMs: lo, asteroidBeltNpcRatFirstVisitDelayMaxMs: hi } };
    assert.equal(arrive(t0, cfg).reason, "FIRST_VISIT_DELAY");
    assert.ok(quiet().eligibleAtMs - t0 >= 15 * MIN, `${lo}/${hi}`);
    assert.equal(arrive(t0 + 5 * MIN, cfg).reason, "FIRST_VISIT_DELAY");
  }
});

test("the respawn cooldown counts from the clear, not from the spawn", () => {
  const t0 = 1_000_000_000_000;
  arrive(t0);
  const seen = quiet();
  const open = seen.eligibleAtMs + MIN;
  state().lastSpawnAtMs = open - 40 * MIN;          // spawned long ago ...
  seen.lastSeenActiveAtMs = open - 2 * MIN;       // ... and its group was still alive two minutes ago
  assert.equal(arrive(open).reason, "RESPAWN_COOLDOWN");
  assert.equal(seen.lastClearedAtMs, open - 2 * MIN);
  assert.notEqual(arrive(open - 2 * MIN + 20 * MIN).reason, "RESPAWN_COOLDOWN");
});

test("a Living Universe pilot starts a belt's window but triggers no spawn", () => {
  const t0 = 1_000_000_000_000;
  const lu = { itemID: 91, kind: "ship", nativeNpc: true, livingUniverseFlightID: 7, position: { x: 1000, y: 0, z: 0 } };
  const pirate = { ...lu, itemID: 92, livingUniverseFlightID: 8, livingUniversePirate: true, position: { x: 2000, y: 0, z: 0 } };
  // A player elsewhere in the system (far from the belt) makes the Living Universe ship count.
  const player = { itemID: 93, kind: "ship", session: { _space: { shipID: 93 } }, position: { x: 1e12, y: 0, z: 0 } };
  const alone = beltRats.tickScene({ ...scene, dynamicEntities: new Map([[91, lu]]) }, t0, { config });
  assert.equal(alone.checked, 0);
  assert.equal(quiet().firstVisitedAtMs, null, "no player in the system, so a Living Universe ship starts no window");
  const tickScene = { ...scene, dynamicEntities: new Map([[91, lu], [92, pirate], [93, player]]) };
  const result = beltRats.tickScene(tickScene, t0 + 60_000, { config });
  assert.equal(result.spawned, 0);
  assert.equal(result.checked, 0, "the player is far from the belt, so no spawn roll");
  assert.equal(quiet().firstVisitedAtMs, t0 + 60_000);
  assert.equal(beltQuietWindow.isLivingPilotVisitor(pirate), false, "living pirates are not visitors");
});
