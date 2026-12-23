"use strict";

// Mining saves (C50), world proof: one loaded system with an observer and 126 NPC mining lasers for
// ten minutes of REAL time on an aged-size ore row, in a throw-away store. Server ticks run every
// 100 ms; scene time follows the wall clock, so after a long tick the lasers are due again, as in play.
//
// Red before the fix: ticks over 1 s with a rock save in them. It runs ONLY when asked (ten minutes,
// and it needs a quiet machine):
//
//   C50_WORLD_PROOF=1 node --env-file=tests/world.env --test tests/miningSaveFreezeProofWorld.test.js
//
// C50_PROOF_SECONDS (600), C50_ROW_BYTES (7000000), C50_LASERS (126),
// C50_KIND (none = exact miners; e.g. livingUniverse = AI miners, which must also never wait for a save).

require("./helpers/testEnv")({ durableFenceQueue: true, mutationDetector: false, testStoreV35: true }); // test-only whole-table compare: it would be timed as saving

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = process.env.C50_WORLD_PROOF !== "1" ? "ten-minute proof: set C50_WORLD_PROOF=1"
  : linked.available ? false : linked.reason;
const fleetKit = require("./helpers/miningDeliveryFleet");

const SECONDS = Number(process.env.C50_PROOF_SECONDS || 600);
const ROW_BYTES = Number(process.env.C50_ROW_BYTES || 7_000_000);
const LASERS = Number(process.env.C50_LASERS || fleetKit.LASERS);
const KIND = process.env.C50_KIND || null;
const TICK_MS = 100;
const OBSERVER = 99_090_909;

test.after(async () => {
  if (skip) return;
  const result = await require("../src/gameStore").shutdown("mining-proof-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

test(`world proof: ${LASERS} NPC lasers in one loaded system for ${SECONDS} s, no tick over 1 s with a rock save`,
  { skip, timeout: (SECONDS + 1500) * 1000 }, async t => {
    const fleet = fleetKit.buildFleet({ lasers: LASERS, operatorKind: KIND });
    fleet.scene.sessions.set(OBSERVER, { characterID: OBSERVER }); // somebody is looking: the system stays loaded
    const rowBytes = fleetKit.padSystemRow(fleet.systemID, ROW_BYTES);
    const ledger = require("../src/utils/mainThreadBlockLedger");
    const store = require("../src/gameStore");
    let waits = 0, rockSaves = 0;
    const originalPhase = ledger.recordPhase, originalSync = store.flushTableSync;
    ledger.recordPhase = function recordPhase(phase, ...rest) {
      if (phase === "waitDirect") waits += 1;
      return originalPhase.call(this, phase, ...rest);
    };
    store.flushTableSync = function flushTableSync(table, options) {
      if (options?.caller === "mining.cargoDepletion") rockSaves += 1;
      return originalSync.call(this, table, options);
    };
    t.after(() => { ledger.recordPhase = originalPhase; store.flushTableSync = originalSync; });

    const rockIDs = [...new Set(fleet.miners.map(m => m.rockID))];
    const rocksTotal = () => rockIDs.reduce((sum, id) => sum + fleet.rockLeft(id), 0);
    const holdsTotal = () => fleet.miners.reduce((sum, m) => sum + fleet.held(m), 0);
    const oreBefore = rocksTotal() + holdsTotal();

    const ticks = [];
    const startedAt = performance.now();
    while (performance.now() - startedAt < SECONDS * 1000) {
      const delivered = fleet.deliveries.length, waited = waits, saved = rockSaves;
      const tickStart = performance.now();
      fleet.tickAt(Math.floor(tickStart - startedAt));
      const ms = performance.now() - tickStart;
      ticks.push({ ms, deliveries: fleet.deliveries.length - delivered, waits: waits - waited, rockSaves: rockSaves - saved });
      await new Promise(resolve => setTimeout(resolve, Math.max(0, TICK_MS - ms)));
    }

    const busy = ticks.filter(tick => tick.deliveries > 0);
    const long = ticks.filter(tick => tick.ms > 1000 && tick.rockSaves > 0);
    const longest = ticks.reduce((max, tick) => Math.max(max, tick.ms), 0);
    const oreAfter = rocksTotal() + holdsTotal();
    const delivered = fleet.deliveries.filter(d => d.success && d.transferred > 0).length;
    t.diagnostic(`kind ${KIND || "none (exact)"}, row ${(rowBytes / 1024 / 1024).toFixed(2)} MB, ${LASERS} lasers, cycle ${fleet.durationMs} ms, ` +
      `${SECONDS} s, ${ticks.length} ticks, ${delivered} deliveries`);
    t.diagnostic(`longest tick ${longest.toFixed(0)} ms; ticks over 1 s with a rock save: ${long.length}`);
    t.diagnostic(`deliveries per tick: max ${Math.max(0, ...busy.map(x => x.deliveries))}, mean ${(delivered / Math.max(1, busy.length)).toFixed(1)}; ` +
      `waits per tick: max ${Math.max(0, ...ticks.map(x => x.waits))}; waits in all ${waits}`);
    t.diagnostic(`ore rocks + holds: before ${oreBefore}, after ${oreAfter}`);
    assert.ok(LASERS >= 100, "the proof needs at least 100 lasers");
    assert.ok(delivered >= LASERS, `every laser delivered at least once, ${delivered} deliveries`);
    assert.equal(oreAfter, oreBefore, "ore in rocks + holds before = after");
    assert.equal(long.length, 0, `${long.length} ticks over 1 s with a rock save in them, longest ${longest.toFixed(0)} ms`);
    if (KIND) assert.equal(waits, 0, `${KIND} miners waited for ${waits} saves`);
  });
