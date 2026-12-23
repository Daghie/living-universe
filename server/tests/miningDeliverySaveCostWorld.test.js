"use strict";

// Mining saves (C50): what one tick of NPC ore deliveries costs in a loaded system with a large ore row.
// Today every delivery makes 4 waiting saves and the rock save writes the whole system again, so
// 126 lasers that are due together stop the game for the sum of 126 whole-row saves.
//
//   test 1  one delivery packs and writes less than 64 KB          (red before the fix: the whole row)
//   test 5a 126 AI deliveries of one tick wait for no save          (red before the fix: 4 per delivery)
//   test 5b 126 exact deliveries of one tick wait for at most 4 saves each, never more than before
//
// Test 5 once asked at most 4 waits in all for exact miners: that plan was dropped, the batch form (AI miners) replaced it.
//   test 7  one mined rock in a 7 MB system writes less than 64 KB (red), and reads back exactly (green)
//
// Counts and bytes, never a clock. C50_ROW_BYTES and C50_LASERS are for the green controls only: with a
// small row tests 1 and 7 pass, so no row is red by construction.

// The lost-write detector stringifies whole tables on every flush; it is test-only and would be counted
// as packing, so it is off for this file.
require("./helpers/testEnv")({ durableFenceQueue: true, mutationDetector: false, testStoreV35: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;
const meter = require("./helpers/miningSaveMeter");
const fleetKit = require("./helpers/miningDeliveryFleet");

const ROW_BYTES = Number(process.env.C50_ROW_BYTES || 7_000_000);
const LASERS = Number(process.env.C50_LASERS || fleetKit.LASERS);
const AI_SYSTEM = 30002530; // the AI fleet's own loaded system (38 belts, high-sec ore as fleetKit's, which the exact fleet keeps)
const LIMIT = 64 * 1024;
const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;

let closedForReadBack = false;
test.after(async () => {
  if (closedForReadBack) return;
  const result = await require("../src/gameStore").shutdown("mining-save-cost-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

const measured = new Map();
function fleetTick(operatorKind = null) {
  if (measured.has(operatorKind)) return measured.get(operatorKind);
  const fleet = fleetKit.buildFleet({ lasers: LASERS, operatorKind, ...(operatorKind ? { system: AI_SYSTEM } : {}) });
  // First cycle: every ship gets its cargo row (one extra save each, once). Then age the ore row.
  fleet.tickAt(fleet.durationMs + 100);
  const holding = fleet.miners.filter(m => fleet.held(m) > 0).length;
  assert.equal(holding, LASERS, `every laser delivered its first cycle: ${holding} hold ore, ${fleet.deliveries.length} cycles ran, ` +
    `stops ${[...new Set(fleet.deliveries.map(d => d.stopReason))].join(",")}`);
  const rowBytes = fleetKit.padSystemRow(fleet.systemID, ROW_BYTES);
  const before = fleet.miners.map(m => ({ held: fleet.held(m), rock: fleet.rockLeft(m.rockID),
    revision: fleet.cargoRows(m)[0].miningRevision }));
  const counts = meter.measure(() => fleet.tickAt(2 * fleet.durationMs + 200));
  // The measurement means nothing unless all deliveries really happened in that one tick and are saved.
  // A fix may hand them to the save one tick later (never ore less), so give it two more frames.
  const later = meter.measure(() => {
    for (let i = 1; i <= 10; i += 1) fleet.tickAt(2 * fleet.durationMs + 200 + i * 100);
  });
  const after = fleet.miners.map(m => ({ held: fleet.held(m), rock: fleet.rockLeft(m.rockID),
    saved: fleet.savedRockLeft(m.rockID), revision: fleet.cargoRows(m)[0].miningRevision }));
  // AI miners' hold rows need not carry the exact miners' revision stamp: their ore is told by hold and rock.
  const delivered = after.filter((a, i) => (operatorKind || a.revision === before[i].revision + 1) && a.held > before[i].held &&
    a.rock === before[i].rock - (a.held - before[i].held) && a.saved === a.rock).length;
  measured.set(operatorKind, { rowBytes, delivered, counts, laterWaits: later.waits });
  return measured.get(operatorKind);
}

function report(t, m) {
  t.diagnostic(`system row ${kb(m.rowBytes)}, lasers ${LASERS}, delivered ${m.delivered}`);
  t.diagnostic(`waiting saves ${m.counts.waits} ${JSON.stringify(m.counts.waitsByLabel)}`);
  t.diagnostic(`sync calls ${JSON.stringify(m.counts.syncCalls)}`);
  t.diagnostic(`per delivery: packed ${kb(m.counts.packedBytes / LASERS)}, handed to the save worker ${kb(m.counts.handedBytes / LASERS)}`);
  for (const [table, bytes] of Object.entries(m.counts.tableBytes)) {
    t.diagnostic(`store diff ${table}: per delivery packed ${kb(bytes.packed / LASERS)}, written ${kb(bytes.written / LASERS)}`);
  }
}

test(`test 1: ${LASERS} deliveries in one tick, large system row: under 64 KB packed and written per delivery`,
  { skip, timeout: 600000 }, t => {
    const m = fleetTick();
    report(t, m);
    assert.equal(m.delivered, LASERS, "every delivery of the tick happened and is saved");
    assert.ok(m.counts.handedBytes > 0 && m.counts.packedBytes > 0, "not measured: nothing was counted");
    assert.ok(m.counts.packedBytes / LASERS < LIMIT,
      `packed on the game thread per delivery ${kb(m.counts.packedBytes / LASERS)} (row ${kb(m.rowBytes)}), limit 64 KB`);
    assert.ok(m.counts.handedBytes / LASERS < LIMIT,
      `written per delivery ${kb(m.counts.handedBytes / LASERS)} (row ${kb(m.rowBytes)}), limit 64 KB`);
  });

test(`test 5a: ${LASERS} AI deliveries in one tick wait for no save`, { skip, timeout: 600000 }, t => {
  const m = fleetTick("livingUniverse");
  report(t, m);
  assert.equal(m.delivered, LASERS, "every delivery of the tick happened, is in the hold and is saved");
  assert.ok(m.counts.handedBytes + m.counts.packedBytes > 0, "not measured: nothing was counted");
  assert.equal(m.counts.waits + m.laterWaits, 0,
    `waiting saves for ${LASERS} AI deliveries: ${m.counts.waits} in the tick, ${m.laterWaits} in the 10 frames after`);
});

test(`test 5b: ${LASERS} exact deliveries in one tick wait for at most 4 saves each`, { skip, timeout: 600000 }, t => {
  const m = fleetTick();
  report(t, m);
  assert.equal(m.delivered, LASERS, "every delivery of the tick happened and is saved");
  assert.ok(m.counts.waits > 0, "not measured: nothing waited");
  // +1 per new hold would be allowed; there is none, every ship got its cargo row in the first cycle.
  assert.ok(m.counts.waits <= 4 * LASERS,
    `waiting saves in one tick: ${m.counts.waits} for ${LASERS} deliveries, limit ${4 * LASERS}`);
});

test("test 7: one mined rock in a 7 MB system writes under 64 KB and reads back exactly", { skip, timeout: 300000 }, t => {
  const store = require("../src/gameStore");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const system = 30000001, rockID = 6_800_000_000_001;
  store.ensureTable("miningRuntimeState");
  const rock = fleetKit.padRock(rockID);
  assert.equal(store.write("miningRuntimeState", `/systems/${system}/entities/${rockID}`, rock).success, true);
  const rowBytes = fleetKit.padSystemRow(system, ROW_BYTES);
  const expected = JSON.parse(JSON.stringify(store.read("miningRuntimeState", `/systems/${system}`).data));
  const mined = { ...rock, remainingQuantity: rock.remainingQuantity - 40, lastCargoCommit: "c50:test7" };
  expected.entities[String(rockID)] = mined;
  let result;
  const counts = meter.measure(() => {
    result = miningState.commitCargoDepletion({ systemID: system, resourceID: rockID, commandID: "c50:test7",
      previousState: rock, state: mined });
  });
  assert.equal(result.success, true, JSON.stringify(result));
  t.diagnostic(`system row ${kb(rowBytes)}: one rock packed ${kb(counts.packedBytes)}, handed to the save worker ${kb(counts.handedBytes)}, ` +
    `store diff ${JSON.stringify(counts.tableBytes)}`);

  // Read back in a new process from disk (the same throw-away store): the typed rows rebuild the system exactly.
  closedForReadBack = true;
  return store.shutdown("mining-save-cost-readback").then(closed => {
    assert.equal(closed.success, true, JSON.stringify(closed));
    const script = `require(${JSON.stringify(path.join(__dirname, "helpers/testEnv"))})({ durableFenceQueue: true });
      const store = require(${JSON.stringify(path.join(__dirname, "../src/gameStore"))});
      store.ensureTable("miningRuntimeState");
      const read = store.read("miningRuntimeState", "/systems/${system}");
      const sorted = JSON.stringify(read.data, (k, v) => v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
      process.stdout.write("\\nHASH " + require("node:crypto").createHash("sha256").update(sorted).digest("hex") + "\\n");
      store.shutdown("readback").then(() => process.exit(0));`;
    const child = spawnSync(process.execPath, ["--max-old-space-size=1024", "-e", script],
      { env: process.env, encoding: "utf8", timeout: 200000, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    const sorted = JSON.stringify(expected, (k, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
    const hash = require("node:crypto").createHash("sha256").update(sorted).digest("hex");
    assert.match(child.stdout, new RegExp(`HASH ${hash}`), "the system read back from disk equals a full write of it");
    assert.ok(counts.handedBytes > 0, "not measured: nothing was counted");
    assert.ok(counts.packedBytes < LIMIT, `packed for one rock ${kb(counts.packedBytes)} (row ${kb(rowBytes)}), limit 64 KB`);
    assert.ok(counts.handedBytes < LIMIT, `written for one rock ${kb(counts.handedBytes)} (row ${kb(rowBytes)}), limit 64 KB`);
  });
});
