#!/usr/bin/env node
"use strict";

// What the mining cycle journal actually costs per write.
//
// `miningCustodyStore.recordCycle` writes one gameStore row per mining cycle per
// module. That number was reasoned about and never measured: the arithmetic said
// ten fleets of five miners with two modules each is well under one write a
// second, gameStore debounces its flush, and the journal is a capped ring -- all
// true, and none of it a measurement.
//
// This measures the write itself, at the ring size the server runs
// (`miningNpcCycleJournalMaxRows`, 20,000 by default), against a real gameStore
// rather than a stub. Three numbers come out:
//
//   - cost of a write while the ring is still filling,
//   - cost of a write at steady state, where every write also evicts the oldest
//     row and is therefore the expensive case the server spends its life in,
//   - cost of the two audit queries, which read the whole table back.
//
// WHAT THIS DOES NOT ANSWER. It does not profile a live 100 ms tick. The
// remaining question -- whether a real fleet's cycles land in bursts that
// coincide with something else expensive -- needs a running server and a client,
// and `docs/FLEET-SCALE.md` is right that a headless harness cannot stand in for
// one. This bounds the per-write cost so that question is about scheduling
// rather than about the write.
//
// Run it through the sanctioned scratch store, never against the played world:
//
//   node tools/with-scratch-store.js tools/mining/measureCycleJournalRate.js
//   node tools/with-scratch-store.js tools/mining/measureCycleJournalRate.js -- --rows 20000

const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createMiningCustodyStore,
} = require(path.join(repoRoot, "server/src/services/mining/miningCustodyStore"));

function readNumberFlag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

const MAX_ROWS = readNumberFlag("rows", 20_000);
const STEADY_WRITES = readNumberFlag("steady", 5_000);

// A row shaped exactly as `applyMiningCycle` writes one, with the assertions
// passing -- a failing assertion adds a log line and would flatter nothing.
function buildRow(entityID, moduleID, sequence) {
  const normalQuantity = 137;
  const wastedQuantity = 4;
  const criticalQuantity = 11;
  const sourceBefore = 1_000_000;
  return {
    key: `${entityID}:${moduleID}:${sequence}`,
    entityID,
    moduleID,
    sequence,
    targetID: 40_000_000 + (sequence % 97),
    typeID: 1230,
    requestedQuantity: normalQuantity,
    transferredQuantity: normalQuantity + criticalQuantity,
    normalQuantity,
    criticalQuantity,
    wastedQuantity,
    sourceBefore,
    sourceAfter: sourceBefore - (normalQuantity + wastedQuantity),
    availableVolumeM3: 27_580.5,
    capacityM3: 32_000,
    cycleAtMs: Date.now() + sequence,
  };
}

function timeWrites(store, count, startSequence) {
  const startedAt = process.hrtime.bigint();
  for (let index = 0; index < count; index += 1) {
    const sequence = startSequence + index;
    const result = store.recordCycle(buildRow(9_000_000 + (sequence % 50), 12 + (sequence % 2), sequence));
    if (!result.success) {
      throw new Error(`recordCycle failed at ${sequence}: ${result.errorMsg}`);
    }
  }
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return { elapsedMs, perWriteMs: elapsedMs / count, writesPerSecond: (count / elapsedMs) * 1000 };
}

function timeOnce(label, run) {
  const startedAt = process.hrtime.bigint();
  const value = run();
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return { label, elapsedMs, value };
}

function main() {
  const store = createMiningCustodyStore({ maxCycleRows: MAX_ROWS });
  store.clear();

  console.log(`ring size ${MAX_ROWS.toLocaleString()} rows`);

  const filling = timeWrites(store, MAX_ROWS, 1);
  console.log(
    `filling the ring: ${MAX_ROWS.toLocaleString()} writes in ${filling.elapsedMs.toFixed(0)} ms ` +
    `= ${filling.perWriteMs.toFixed(4)} ms/write, ${Math.round(filling.writesPerSecond).toLocaleString()} writes/s`,
  );

  // Steady state: the ring is full, so every write also evicts. This is the
  // number the server lives at and the only one worth quoting.
  const steady = timeWrites(store, STEADY_WRITES, MAX_ROWS + 1);
  console.log(
    `steady state (write + evict): ${STEADY_WRITES.toLocaleString()} writes in ${steady.elapsedMs.toFixed(0)} ms ` +
    `= ${steady.perWriteMs.toFixed(4)} ms/write, ${Math.round(steady.writesPerSecond).toLocaleString()} writes/s`,
  );

  const listing = timeOnce("listCycles(100)", () => store.listCycles(100).length);
  const failures = timeOnce("listFailedAssertions(100)", () => store.listFailedAssertions(100).length);
  console.log(
    `audit queries over a full ring: ${listing.label} ${listing.elapsedMs.toFixed(1)} ms, ` +
    `${failures.label} ${failures.elapsedMs.toFixed(1)} ms`,
  );

  // What a fleet costs. A strip miner cycles on the order of three minutes; a
  // Miner II is closer to one. Two modules a hull.
  const scenarios = [
    { label: "10 fleets x 5 miners x 2 modules, 180 s cycle", modules: 10 * 5 * 2, cycleSeconds: 180 },
    { label: "10 fleets x 5 miners x 2 modules, 60 s cycle", modules: 10 * 5 * 2, cycleSeconds: 60 },
    { label: "100 fleets x 5 miners x 2 modules, 60 s cycle", modules: 100 * 5 * 2, cycleSeconds: 60 },
  ];
  for (const scenario of scenarios) {
    const writesPerSecond = scenario.modules / scenario.cycleSeconds;
    const msPerSecond = writesPerSecond * steady.perWriteMs;
    console.log(
      `${scenario.label}: ${writesPerSecond.toFixed(2)} writes/s ` +
      `= ${msPerSecond.toFixed(3)} ms of journal per second of wall clock ` +
      `(${(msPerSecond / 10).toFixed(4)}% of one 100 ms tick's budget)`,
    );
  }

  store.clear();
}

main();
