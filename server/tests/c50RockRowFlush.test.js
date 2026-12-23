"use strict";

// C50 F3, game side: when only mined rocks of a system changed, the save packs and hands over those rocks, not the system row.
// Counts and bytes, never a clock. Real gameStore in child processes on a throw-away typed store.
const test = require("node:test");
const assert = require("node:assert/strict");
const { scratchStore, run } = require("./helpers/c50RockRowRun");

test("B1: 126 deliveries in one 7 MB system pack and hand over one rock each; the waits are unchanged", { timeout: 600000 }, async t => {
  const r = await run(t, scratchStore(t), "deliveries");
  t.diagnostic(`row ${r.rowBytes} B; per delivery: longest text ${r.maxText}, packed ${r.maxPacked}, handed over ${r.maxHanded}, rows ${r.maxKeys}; waits ${r.waited}`);
  assert.ok(r.rowBytes >= 7_000_000, `the system row is 7 MB: ${r.rowBytes}`);
  assert.ok(r.maxText < 4096, `nothing near the system row is packed on the game thread: ${r.maxText}`);
  assert.ok(r.maxPacked < 4096, `packed per delivery: ${r.maxPacked}`);
  assert.ok(r.maxHanded < 4096, `handed to the worker per delivery: ${r.maxHanded}`);
  assert.equal(r.maxKeys, 1, "one row, the rock");
  assert.equal(r.waited, 126, "one waiting save per delivery, as before");
  assert.equal(r.mined, 126, "every delivery is on disk");
  assert.equal(r.same, true, "disk = memory");
});

test("B2: the same with an open background diff of this and 3 other systems: the fenced rocks leave it, the others land", { timeout: 300000 }, async t => {
  const r = await run(t, scratchStore(t), "opendiff",
    { EVEJS_BUDGETED_DIFF_SLICE_BYTES: "1", EVEJS_BUDGETED_DIFF_SLICE_MS: "0", EVEJS_BUDGETED_DIFF_MAX_TURNS: "100000" });
  assert.equal(r.open, true, "the diff was open before the first fence");
  assert.equal(r.scoped, 5, "the fences were row-scoped");
  assert.equal(r.stillOpen, true, "and did not finish the diff");
  assert.ok(r.maxText < 4096, `the fences pack rocks only: ${r.maxText}`);
  // Rock 0 was mined before the diff opened, so the first fence carries it with rock 1; after that one rock per fence.
  const rockKey = index => `systems/30000000/rock-row/${3000000000001 + index}`;
  assert.deepEqual(r.fenced, [[rockKey(0), rockKey(1)], [rockKey(2)], [rockKey(3)], [rockKey(4)], [rockKey(5)]], "rocks only, one more per fence");
  assert.equal(r.fencedKeys, 6);
  assert.equal(r.committedA, "none", "the diff's later commit does not write the fenced system again");
  assert.deepEqual(r.others, ["rocks:1", "rocks:1", "whole"], "the other systems' rows still land");
  assert.deepEqual(r.same, [true, true, true, true], "disk = memory");
  assert.deepEqual(r.mined, [4000, 4990, 4990, 4990, 4990, 4990]);
});

test("B3: the drone way (no fence): the background save packs one rock", { timeout: 300000 }, async t => {
  const r = await run(t, scratchStore(t), "drone");
  assert.equal(r.form, "rocks:1");
  assert.ok(r.maxText < 4096, `packed: ${r.maxText}`);
  assert.equal(r.same, true);
  assert.equal(r.remaining, 4000);
});

test("B4: every line of the small-or-whole table", { timeout: 300000 }, async t => {
  const r = await run(t, scratchStore(t), "table");
  const forms = Object.fromEntries(r.rows.map(row => [row.name, row.forms]));
  assert.deepEqual(forms, {
    "one rock": ["rocks:1"],
    "three rocks of one system": ["rocks:3"],
    "two systems in one save: rock + belt": ["rocks:1", "whole"],
    "new rock": ["rocks:1"],
    "nested rock field": ["rocks:1"],
    "used-up rock": ["rocks:1"],
    "removed rock": ["whole"],
    "belt written": ["whole"],
    "moon belt written": ["whole"],
    "off-grid mining writes the system": ["whole"],
    "entities map written": ["whole"],
    "rock after whole": ["rocks:1"],
    "system not on disk": ["whole"],
    "first rock of a system without entities": ["rocks:1"],
    "128 rocks": ["rocks:128"],
    "129 rocks": ["whole"],
    "over 256 KB of rocks": ["whole"],
    "group write: full diff owed": ["whole", "whole"],
    "root write with path hints": ["whole"],
    "rock while a transient path is marked": ["whole"],
  });
  assert.deepEqual(r.rows.filter(row => !row.same).map(row => row.name), [], "disk = memory after every line");
  assert.deepEqual(r.rows.filter(row => row.entries !== 0).map(row => row.name), [], "no rock entry is left after a save");
});

for (const [name, extra, typed] of [["EVEJS_ROCK_ROWS=0", { EVEJS_ROCK_ROWS: "0" }, true],
  ["EVEJS_PERSISTENCE_DIRECT=0", { EVEJS_PERSISTENCE_DIRECT: "0" }, true]]) {
  test(`B4: ${name} writes the whole row`, { timeout: 120000 }, async t => {
    const r = await run(t, scratchStore(t, { typed }), "plain", extra);
    assert.equal(r.typed, typed);
    assert.equal(r.form, "whole");
    assert.equal(r.same, true);
  });
}

// An untyped store keeps its legacy split rows (32 rocks each), whose keys a rock row must never be taken for.
test("B4: an untyped store saves its legacy split rows, never a rock row", { timeout: 120000 }, async t => {
  const r = await run(t, scratchStore(t, { typed: false }), "plain");
  assert.equal(r.typed, false);
  assert.equal(r.form, "chunks");
  assert.equal(r.same, true, "also after a second rock and a removed one");
});

test("B5: a rock write and a belt write before one save = whole row, both on disk", { timeout: 120000 }, async t => {
  const r = await run(t, scratchStore(t), "belt");
  assert.equal(r.form, "whole");
  assert.equal(r.belt, 40000001, "the belt is on disk");
  assert.deepEqual(r.rocks, [4900, 4800]);
  assert.equal(r.same, true);
});

test("B6: small, whole, small: disk = memory after each, also when the whole save equals the last whole one", { timeout: 120000 }, async t => {
  const r = await run(t, scratchStore(t), "sequence");
  assert.deepEqual(r.rows.map(row => row.form), ["rocks:1", "whole", "rocks:1", "whole", "rocks:1"]);
  assert.deepEqual(r.rows.map(row => row.same), [true, true, true, true, true]);
  assert.deepEqual(r.rows.map(row => row.rock0), [4900, 5000, 4800, 4800, 4800]);
  assert.deepEqual(r.rows.map(row => row.entries), [0, 0, 0, 0, 0], "no rock entry is left after a save");
});

for (const [name, extra] of [["cut-up batches (as shipped)", {}], ["whole-transaction batches", { EVEJS_DIRECT_CHUNK_TABLES: "" }]]) {
  test(`B7 (${name}): a refused row fails the batch; the retry is whole, disk = memory`, { timeout: 180000 }, async t => {
    const r = await run(t, scratchStore(t), "failed", extra);
    assert.equal(r.first.refused, true, "the store refused the bad row");
    assert.deepEqual(r.first.forms, ["whole", "whole"], "both systems of the failed batch go again, whole");
    assert.deepEqual(r.first.same, [true, true]);
    assert.ok(r.dirtyAfterFailure >= 3, `the second batch failed with its rows back to dirty: ${r.dirtyAfterFailure}`);
    assert.equal(r.form, "whole", "a rock written while a whole row was in flight does not narrow its retry");
    assert.equal(r.belt, 40000001, "the whole row's change is on disk");
    assert.equal(r.rock1, 4700);
    assert.deepEqual(r.same, [true, true]);
  });
}

test("B8: the rock's fence gives up, the mining code rolls back, the batch lands late: disk = memory, no ore lost or doubled", { timeout: 300000 }, async t => {
  const store = scratchStore(t);
  await run(t, store, "gaveup", { C50_STEP: "seed" });
  const r = await run(t, store, "gaveup", { EVEJS_TEST_DIRECT_HOLD: "in-txn:miningRuntimeState:6000" });
  assert.equal(r.success, false, `the fence gave up: ${r.result}`);
  assert.equal(r.afterTimeout, 5000, "the mining code rolled the rock back in memory");
  assert.equal(r.same, true, "disk = memory after the late landing and the next save");
  assert.deepEqual([r.taken, r.held, r.records], [0, 0, ["pending"]], "nothing taken, nothing held, the delivery still owed");
  const after = await run(t, store, "recover");
  assert.equal(after.first, true);
  assert.deepEqual([after.after.taken, after.after.held, after.after.records], [10, 10, ["completed"]], "delivered exactly once");
  assert.deepEqual(after.again, { taken: 10, held: 10 });
});

test("B10: a rock of a 7 MB system passes a cut-up npc batch, and does not while an npcCargo batch is queued", { timeout: 600000 }, async t => {
  const r = await run(t, scratchStore(t), "jump", { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: "0",
    EVEJS_DIRECT_CHUNK_MAX_BYTES: "350000" });
  assert.deepEqual(r.out[0], { jumpable: true, keys: 1, jumped: 1 }, "the rock's small batch jumps");
  assert.equal(r.out[1].jumped, 0, "not past a queued npcCargo batch");
  assert.equal(r.same, true);
});

test("B11: as shipped (mining batches cut up), 126 real deliveries one after the other all send their rock alone", { timeout: 600000 }, async t => {
  const store = scratchStore(t);
  const shipped = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_GAMESTORE_MUTATION_DETECTOR: "0" };
  await run(t, store, "daily", { C50_STEP: "seed", EVEJS_GAMESTORE_MUTATION_DETECTOR: "0" });
  const r = await run(t, store, "daily", shipped);
  t.diagnostic(`126 deliveries: ${r.small} rock writes, ${r.whole} whole-system writes; by delivery ${JSON.stringify(r.forms)}; cut-up batches ${r.cutUp}`);
  assert.equal(r.delivered, 126, "every delivery succeeded");
  assert.ok(r.cutUp >= 1, "this process cuts mining batches up, as shipped");
  assert.deepEqual(r.forms, { "rocks:1": 126 }, "each delivery sent one rock and never the system");
  assert.deepEqual([r.small, r.whole], [126, 0], "nothing else wrote the system either");
  assert.equal(r.baseline, "rock-rows-newer", "no may-be-partial sentinel on the system");
  assert.equal(r.same, true, "disk = memory");
  assert.deepEqual([r.taken, r.held], [1260, 1260], "rock + hold = start amount");
});
