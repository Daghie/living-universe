"use strict";

// #588 cost measure (not a lane test): what a hangar drop's record costs the game
// thread on the real gameStore, before and after the fix.
//   old: write the drop record, then flushTableSync (a synchronous fence per drop)
//   new: write the drop record, then handoffFence (hand off, never wait; pending
//        while the save worker holds an earlier batch, and the stacking waits)
// and what the hourly sweep of old records costs with 14 days of records kept.
//
// Run: node --test server/tests/perf/corpHangarDropFenceCost.js
//      DROPS=2000 RECORDS=50000 node --test server/tests/perf/corpHangarDropFenceCost.js

require("../helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const DROPS = Number(process.env.DROPS) || 500;
const RECORDS = Number(process.env.RECORDS) || 20000;
const TABLE = "playerCorpHangarDrops";

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const total = sorted.reduce((a, b) => a + b, 0);
  return { n: sorted.length, totalMs: +total.toFixed(1), p50: +at(0.5).toFixed(3), p95: +at(0.95).toFixed(3),
    p99: +at(0.99).toFixed(3), max: +sorted[sorted.length - 1].toFixed(3) };
}

const ms = (start) => Number(process.hrtime.bigint() - start) / 1e6;

test("hangar drop record: sync flush per drop vs handoff, and the bounded sweep", async (t) => {
  const engine = require("../../src/modApi");
  const { createTableRepo } = require("../../src/_secondary/playerCorporations/adapters/tableRepo");
  const repo = createTableRepo(engine.gameStore, { table: TABLE });
  const record = (i) => ({ officeID: 60000001 + (i % 50), stationID: 60003760, stationName: "Jita IV - Moon 4",
    flagID: 116, duplicate: false, itemIDs: [990000000 + i, 990100000 + i], atMs: Date.now() });

  t.diagnostic(JSON.stringify({ lane: {
    persistenceDirect: process.env.EVEJS_PERSISTENCE_DIRECT !== "0",
    durableFenceQueue: engine.gameStore.isDurableFenceQueueEnabled?.() === true } }));

  const syncSamples = [];
  for (let i = 0; i < DROPS; i += 1) {
    const start = process.hrtime.bigint();
    repo.write(TABLE, `/hangarDrops/98000001:sync${i}`, record(i));
    repo.flushTableSync(TABLE);
    syncSamples.push(ms(start));
  }
  t.diagnostic(JSON.stringify({ old: "write + flushTableSync", ...stats(syncSamples) }));

  const handoffSamples = [];
  let durable = 0;
  let pending = 0;
  for (let i = 0; i < DROPS; i += 1) {
    const start = process.hrtime.bigint();
    repo.write(TABLE, `/hangarDrops/98000001:handoff${i}`, record(i));
    const fenced = repo.handoffFence(TABLE);
    handoffSamples.push(ms(start));
    if (fenced.durable === true) durable += 1;
    else if (fenced.pending === true) pending += 1;
    // A pass yields between drops now and then: let the worker's acks in.
    if (i % 20 === 19) await new Promise((resolve) => setImmediate(resolve));
  }
  t.diagnostic(JSON.stringify({ new: "write + handoffFence", durable, pending, ...stats(handoffSamples) }));

  // The hourly sweep: one read of every record, then at most 2,000 removals.
  for (let i = 0; i < RECORDS; i += 1) repo.write(TABLE, `/hangarDrops/98000002:old${i}`, { ...record(i), atMs: 1 });
  engine.gameStore.flushAllSync();
  let start = process.hrtime.bigint();
  const all = repo.read(TABLE, "/hangarDrops");
  const readMs = ms(start);
  const keys = Object.keys((all && all.data) || {});
  start = process.hrtime.bigint();
  let removed = 0;
  for (const key of keys) {
    if (removed >= 2000) break;
    if (key.startsWith("98000002:")) {
      repo.remove(TABLE, `/hangarDrops/${key}`);
      removed += 1;
    }
  }
  const removeMs = ms(start);
  t.diagnostic(JSON.stringify({ sweep: { records: keys.length, readMs: +readMs.toFixed(1), removed,
    removeMs: +removeMs.toFixed(1) } }));
  assert.equal(removed, Math.min(2000, RECORDS));
});
