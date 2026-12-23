"use strict";

// C50 F3 crash rows: a real NPC delivery (intent, rock, hold, completed) killed at each point of the small rock save. A new process
// recovers: ore taken from the rocks = ore held, each delivery once.
const test = require("node:test");
const assert = require("node:assert/strict");
const { scratchStore, start, run } = require("./helpers/c50RockRowRun");
const { stoppedByHardKill } = require("./helpers/hardKill");

const MINING = "miningRuntimeState";
async function crash(t, point, extra = {}) {
  const store = scratchStore(t);
  await run(t, store, "seed");
  const p = start(t, store, "crash", { C50_CRASH: point, ...extra });
  const [code, signal] = await p.exit;
  assert.ok(stoppedByHardKill({ status: code, signal, stdout: "ARMED", stderr: "" }, "ARMED") && p.rows.some(row => row.phase === "armed"),
    `the kill must hit: exit ${code} ${signal}\n${p.output().slice(-3000)}`);
  assert.ok(!p.rows.some(row => row.phase === "survived"), "the process never got past the kill point");
  return { rows: p.rows, result: await run(t, store, "recover") };
}
// After recovery: `ore` taken from the rocks and `ore` held, all records completed, and a second recovery changes nothing.
function recovered(r, deliveries) {
  assert.equal(r.first, true, "the recovery succeeds");
  assert.deepEqual([r.after.taken, r.after.held], [deliveries * 10, deliveries * 10], "rock + holds = start, each delivery once");
  assert.deepEqual(r.after.records, Array(deliveries).fill("completed"));
  assert.equal(r.after.same, true, "disk = memory");
  assert.deepEqual(r.again, { taken: deliveries * 10, held: deliveries * 10 }, "no command twice");
}

for (const [name, point, extra, before] of [
  ["K1 in-txn (the rock is not written)", "plain", { EVEJS_TEST_DIRECT_KILL: `in-txn:${MINING}` }, { taken: 0, held: 0 }],
  ["K2 after-commit (the rock is written, not acknowledged)", "plain", { EVEJS_TEST_DIRECT_KILL: `after-commit:${MINING}` }, { taken: 10, held: 0 }],
  ["K3 after-jump (the rock passed an npc batch)", "jump", { EVEJS_TEST_DIRECT_KILL: `after-jump:${MINING}`,
    EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: "0", EVEJS_DIRECT_CHUNK_MAX_BYTES: "350000" }, { taken: 10, held: 0 }],
  ["K5 between rock and cargo", "between-rock-and-cargo", {}, { taken: 10, held: 0 }],
]) {
  test(`${name}: recovery delivers once`, { timeout: 240000 }, async t => {
    const { result } = await crash(t, point, extra);
    assert.deepEqual([result.before.taken, result.before.held, result.before.records], [before.taken, before.held, ["pending"]], "what the crash left");
    recovered(result, 1);
  });
}

test("K4 after-chunk-1: 12 rocks in one batch, killed after the first transaction: recovery delivers each once", { timeout: 240000 }, async t => {
  const { rows, result } = await crash(t, "chunks", { EVEJS_TEST_DIRECT_KILL: `after-chunk-1:${MINING}`, EVEJS_GAMESTORE_OWNER_ROLE: "world",
    EVEJS_DIRECT_WRITER_GAP_MS: "0" });
  assert.ok(rows.some(row => row.phase === "batch"), "the 12 rocks were dirty together");
  assert.ok(result.before.taken > 0 && result.before.taken < 120 && result.before.taken % 10 === 0, `part of the batch landed: ${result.before.taken}`);
  assert.equal(result.before.held, 0);
  assert.deepEqual(result.before.records, Array(12).fill("pending"));
  recovered(result, 12);
});

test("K6: a whole save right after a small one, killed inside its transaction: the small one stays, the whole one is absent", { timeout: 240000 }, async t => {
  const { rows, result } = await crash(t, "whole-after-small", { EVEJS_TEST_DIRECT_HOLD: `in-txn:${MINING}:1500` });
  assert.ok(rows.some(row => row.phase === "small" && row.success === true), "the delivery before it was saved");
  assert.deepEqual([result.before.taken, result.before.held, result.before.records, result.before.belt], [10, 10, ["completed"], null]);
  recovered(result, 1);
});
