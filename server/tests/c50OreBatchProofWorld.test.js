"use strict";

// C50b world rows: the C50 REPRO fleet (126 NPC lasers in one loaded system, typed store, large ore
// row) flown as AI miners. Counts and ore, never a clock. Needs helpers/miningDeliveryFleet.js and
// helpers/miningSaveMeter.js (C50 REPRO) in the same tree; without them these rows FAIL.
//
//   node --env-file=tests/world.env --test --test-concurrency=1 tests/c50OreBatchProofWorld.test.js
//   C50_WORLD_PROOF=1 <the same>      adds the ten-minute row (quiet machine; heavy, about 4 GB)
//
// C50_KIND (livingUniverse; player_corp_idle), C50_PROOF_SECONDS (600), C50_ROW_BYTES, C50_LASERS.
// Run with EVEJS_NPC_ORE_BATCH=0 both rows are red: the waits are back.

require("./helpers/testEnv")({ durableFenceQueue: true, mutationDetector: false, testStoreV35: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;
const proofSkip = process.env.C50_WORLD_PROOF !== "1" ? "ten-minute proof: set C50_WORLD_PROOF=1" : skip;

const KIND = process.env.C50_KIND || "livingUniverse";
const SECONDS = Number(process.env.C50_PROOF_SECONDS || 600);
const ROW_BYTES = Number(process.env.C50_ROW_BYTES || 7_000_000);
const TICK_MS = 100;
const OBSERVER = 99_090_909;

test.after(async () => {
  if (skip) return;
  const result = await require("../src/gameStore").shutdown("c50b-proof-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

let built = null;
function batchedFleet() {
  if (built) return built;
  const fleetKit = require("./helpers/miningDeliveryFleet");
  const fleet = fleetKit.buildFleet({ lasers: Number(process.env.C50_LASERS || fleetKit.LASERS) });
  for (const miner of fleet.miners) {
    assert.equal(miner.entity.transient, true, "a flight hull has no saved ship row");
    miner.entity.operatorKind = KIND;
  }
  fleet.rowBytes = fleetKit.padSystemRow(fleet.systemID, ROW_BYTES);
  const rockIDs = [...new Set(fleet.miners.map(m => m.rockID))];
  fleet.ore = () => rockIDs.reduce((sum, id) => sum + fleet.rockLeft(id), 0) +
    fleet.miners.reduce((sum, m) => sum + fleet.held(m), 0);
  built = fleet;
  return fleet;
}

test(`every laser of the fleet delivers in one tick and nothing waits (${KIND})`, { skip, timeout: 600000 }, t => {
  const meter = require("./helpers/miningSaveMeter");
  const fleet = batchedFleet();
  const before = fleet.ore();
  // The first delivery makes each hold row; the second adds to it.
  for (const [number, at] of [[1, fleet.durationMs + 100], [2, 2 * fleet.durationMs + 200]]) {
    const counts = meter.measure(() => fleet.tickAt(at));
    const done = fleet.deliveries.filter(d => d.success && d.transferred > 0).length;
    t.diagnostic(`tick ${number}: deliveries ${done}, waits ${counts.waits}, sync calls ${JSON.stringify(counts.syncCalls)}`);
    assert.equal(done, number * fleet.miners.length, "every laser delivered in that tick");
    assert.equal(counts.waits, 0, JSON.stringify(counts.waitsByLabel));
    assert.deepEqual(counts.syncCalls, {});
  }
  assert.equal(fleet.ore(), before, "ore in rocks + holds before = after");
});

test(`world proof: ten minutes of AI mining in a watched system without one waiting save (${KIND})`,
  { skip: proofSkip, timeout: (SECONDS + 1500) * 1000 }, async t => {
    const meter = require("./helpers/miningSaveMeter");
    const fleet = batchedFleet();
    fleet.scene.sessions.set(OBSERVER, { characterID: OBSERVER });
    const before = fleet.ore();
    const delivered = fleet.deliveries.length;
    let waits = 0, ticks = 0;
    const syncCalls = {};
    const startedAt = performance.now();
    const offset = 3 * fleet.durationMs;
    while (performance.now() - startedAt < SECONDS * 1000) {
      const tickStart = performance.now();
      const counts = meter.measure(() => fleet.tickAt(offset + Math.floor(tickStart - startedAt)));
      waits += counts.waits;
      for (const [caller, n] of Object.entries(counts.syncCalls)) syncCalls[caller] = (syncCalls[caller] || 0) + n;
      ticks += 1;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, TICK_MS - (performance.now() - tickStart))));
    }
    const count = fleet.deliveries.length - delivered;
    t.diagnostic(`row ${(fleet.rowBytes / 1048576).toFixed(2)} MB, ${fleet.miners.length} lasers, ${SECONDS} s, ` +
      `${ticks} ticks, ${count} deliveries, waits ${waits}, sync calls ${JSON.stringify(syncCalls)}`);
    assert.ok(count >= fleet.miners.length, `every laser delivered again, ${count}`);
    assert.equal(waits, 0);
    assert.equal(fleet.ore(), before, "ore in rocks + holds before = after");
  });
