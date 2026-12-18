"use strict";

// P2 closure crash rows (DESIGN-n1 sec 9 rows 1/4): SIGKILL after EVERY transaction of a closure-chunked npcRuntimeState
// batch - after each closure chunk (1..6) and after the FINAL txn (7). Every flight's closure (flight, flight cold, its two
// actors, their colds) is then ALL old or ALL new: a closure is never split across transactions, so the load checks that tie
// a cold row to its main (equal coldRev) and an actor's mirrored system to its flight's row can never see half a closure.
// The added flight unit lands only with the FINAL txn. R38 06:03 B-1: production packs whole closures together, so this
// fixture's child runs with a 7-row chunk cap (see run()) - one closure per txn here, keeping k = 1..6 = closure k.
// RED on 38b369432 (no closure chunking: one transaction, and the boundary rows never see exactly k closures new).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/npcClosureCrashWorker.js");
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const FLIGHTS = "livingUniverseFlightsV2", FLIGHTS_COLD = "livingUniverseFlightsColdV1";
const ACTORS = "livingUniverseActorsV2", ACTORS_COLD = "livingUniverseActorsColdV1";
const ENCOUNTERS = "livingUniverseEncountersV2";
const NAMING_ENCOUNTER = `${ENCOUNTERS}${SEP}enc-alpha`;

function run(kill, typed = false, mover = false, maxRows = 7) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-p2crash-"));
  const dbPath = path.join(root, "p2.sqlite");
  // R38 06:03 B-1: production packs WHOLE closures together, so the boundary rows force one closure per txn with a 7-row
  // chunk cap (unit 0 has flight + cold + 2 actors + 2 actor colds + the encounter = 7 rows; two units need >= 11). Then
  // k = 1..6 are the six closure boundaries and k = 7 the FINAL txn, exactly as the rows below assert. The packed row
  // passes an explicit maxRows = 32 (93 P2's default is 8): chunk 1 then holds units 0-4 (31 rows) in ONE txn.
  const env = { ...process.env, P2_CRASH_DB: dbPath, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_GAMESTORE_OWNER_ROLE: "world",
    EVEJS_DIRECT_WRITER_GAP_MS: "0", EVEJS_DIRECT_CHUNK_MAX_ROWS: String(maxRows) };
  if (typed) env.P2_CRASH_TYPED = "1"; else delete env.P2_CRASH_TYPED;
  if (mover) env.P2_CRASH_MOVER = "1"; else delete env.P2_CRASH_MOVER;
  if (kill) env.EVEJS_TEST_DIRECT_KILL = kill; else delete env.EVEJS_TEST_DIRECT_KILL;
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", fixture], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  return { result, dbPath, root };
}
function stateOf(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const rows = Object.fromEntries(db.prepare(`SELECT key, json FROM "${NPC}"`).all().map(r => [r.key, r.json]));
    return { integrity, rows };
  } finally { db.close(); }
}
const cleanup = root => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const closureKeys = i => [
  `${FLIGHTS}${SEP}${i}`, `${FLIGHTS_COLD}${SEP}${i}`,
  `${ACTORS}${SEP}${i * 10 + 1}`, `${ACTORS_COLD}${SEP}${i * 10 + 1}`,
  `${ACTORS}${SEP}${i * 10 + 2}`, `${ACTORS_COLD}${SEP}${i * 10 + 2}`,
];

for (const typed of [false, true]) {
  for (let k = 1; k <= 7; k += 1) {
    test(`P2-crash${typed ? "-typed" : ""}: kill after transaction ${k}/7 -> every closure ALL old or ALL new (${Math.min(k, 6)} closures new), the add unit only with FINAL, integrity ok`, () => {
      const { result, dbPath, root } = run(`after-chunk-${k}:${NPC}`, typed);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "closure chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
      const { integrity, rows } = stateOf(dbPath);
      assert.equal(integrity, "ok");
      let freshClosures = 0;
      for (let i = 0; i < 6; i += 1) {
        const pads = closureKeys(i).map(key => {
          const row = rows[key];
          assert.ok(row, `closure ${i}: ${key} is present`);
          return JSON.parse(row).pad;
        });
        assert.equal(new Set(pads).size, 1, `closure ${i} is all old or all new (pads ${pads.join(",")})`);
        assert.ok(pads[0] === "o" || pads[0] === "n");
        if (pads[0] === "n") freshClosures += 1;
      }
      assert.equal(freshClosures, Math.min(k, 6), "exactly the committed closure chunks are new");
      const finalLanded = k === 7;
      assert.equal(Boolean(rows[`${FLIGHTS}${SEP}99`]), finalLanded, "the added flight unit lands with the FINAL txn");
      assert.equal(Boolean(rows[`${ACTORS}${SEP}9901`]), finalLanded, "and its actor too");
      for (let i = 0; i < 6; i += 1) {
        const coldRev = JSON.parse(rows[`${FLIGHTS_COLD}${SEP}${i}`]).coldRev;
        const pad = JSON.parse(rows[`${FLIGHTS}${SEP}${i}`]).pad;
        assert.equal(coldRev, pad === "n" ? 1 : 0, "flight coldRev kept pace with its main (pair never torn)");
      }
      // R38 05:40 (naming wiring): the encounter naming flight 0 is a NAMING class; it must land in flight 0's chunk txn
      // (chunk 1), never in the FINAL txn after it. RED on 20cc73262: the worker routed only isClosureClass rows to the
      // planner, so the encounter sat in FINAL and stayed old until k = 7.
      const encountered = rows[NAMING_ENCOUNTER];
      assert.ok(encountered, "the naming encounter row is present");
      assert.equal(JSON.parse(encountered).pad, "n", "the encounter naming flight 0 landed in flight 0's chunk (txn 1)");
      if (typed) {
        const db = new Database(dbPath, { readonly: true });
        try { assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(NPC).type, "view", "the same kills ran through the typed view"); }
        finally { db.close(); }
      }
    } finally { cleanup(root); }
    });
  }
}

test("P2-crash control: no kill -> every closure new, the add unit landed, integrity ok (plain and typed)", () => {
  for (const typed of [false, true]) {
  const { result, dbPath, root } = run(null, typed);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /DONE \{"durable":true\}/);
    const { integrity, rows } = stateOf(dbPath);
    assert.equal(integrity, "ok");
    for (let i = 0; i < 6; i += 1) for (const key of closureKeys(i)) assert.equal(JSON.parse(rows[key]).pad, "n");
    assert.ok(rows[`${FLIGHTS}${SEP}99`]);
  } finally { cleanup(root); }
  }
});

// R38 05:40 WORKER-level row (the wiring bug 766073d02 shipped): the worker must route closure OR naming classes into the
// planner. 766073d02 moved encounters/retirements/roamingGroups to NAMING classes but the worker still asked only
// isClosureClass, so in production a naming row went non-allowlisted -> FINAL, AFTER its flight's chunk (sec 9 / 18.11
// (iv)). This row kills the worker right after transaction 1 (flight 0's closure chunk, the fixture's first unit) and
// requires the encounter naming flight 0 to be durable with it. RED on 20cc73262 (the encounter is in FINAL: still pad
// "o" at k = 1..6) and on 38b369432 (no chunking: the kill never fires).
for (const typed of [false, true]) {
  test(`P2-naming-crash${typed ? "-typed" : ""} (R38 05:40): kill after transaction 1/7 -> the encounter naming flight 0 is durable WITH flight 0`, () => {
    const { result, dbPath, root } = run(`after-chunk-1:${NPC}`, typed);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "closure chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
      const { integrity, rows } = stateOf(dbPath);
      assert.equal(integrity, "ok");
      assert.equal(JSON.parse(rows[`${FLIGHTS}${SEP}0`]).pad, "n", "flight 0's chunk committed before the kill");
      assert.equal(JSON.parse(rows[NAMING_ENCOUNTER]).pad, "n", "the encounter landed in flight 0's chunk txn, not FINAL");
      assert.equal(Boolean(rows[`${FLIGHTS}${SEP}99`]), false, "the FINAL txn (the added flight unit) has not committed");
      if (typed) {
        const db = new Database(dbPath, { readonly: true });
        try { assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(NPC).type, "view", "the same kill ran through the typed view"); }
        finally { db.close(); }
      }
    } finally { cleanup(root); }
  });
}

// R38 06:03 B-1 (packed txn): with an explicit 32-row cap, chunk 1 holds closures 0-4 (7 + 6 + 6 + 6 + 6 = 31 rows) in ONE
// transaction - the case R38 names: 'each closure all-old/all-new holds when several whole closures share a txn'. Kill
// after txn 1: closures 0-4 all new, closure 5 and the FINAL add unit not started. RED on a packing that splits a closure
// (a torn closure would show mixed pads). RED on 38b369432: no chunking, the kill never fires.
for (const typed of [false, true]) {
  test(`P2-crash-packed${typed ? "-typed" : ""} (R38 06:03 B-1): kill after transaction 1/3 -> five WHOLE closures landed in one txn, closure 5 untouched`, () => {
    const { result, dbPath, root } = run(`after-chunk-1:${NPC}`, typed, false, 32);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "closure chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
      const { integrity, rows } = stateOf(dbPath);
      assert.equal(integrity, "ok");
      for (let i = 0; i < 6; i += 1) {
        const pads = closureKeys(i).map(key => {
          const row = rows[key];
          assert.ok(row, `closure ${i}: ${key} is present`);
          return JSON.parse(row).pad;
        });
        assert.equal(new Set(pads).size, 1, `closure ${i} is all old or all new (pads ${pads.join(",")})`);
        assert.equal(pads[0], i < 5 ? "n" : "o", `closure ${i} is ${i < 5 ? "in the committed packed txn" : "not yet started"}`);
      }
      assert.equal(JSON.parse(rows[NAMING_ENCOUNTER]).pad, "n", "the encounter naming flight 0 rode in the packed txn");
      assert.equal(Boolean(rows[`${FLIGHTS}${SEP}99`]), false, "the FINAL txn (the added flight unit) has not committed");
      if (typed) {
        const db = new Database(dbPath, { readonly: true });
        try { assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(NPC).type, "view", "the same kill ran through the typed view"); }
        finally { db.close(); }
      }
    } finally { cleanup(root); }
  });
}

// R38 R-P2-2 crash row: an actor that MOVED between flights (10 -> 20) in one batch, killed at every transaction of the
// train (k = 1: the plain unit 15 chunk, k = 2: the merged mover unit, k = 3: the FINAL txn carrying the added flight unit).
// Membership lives on BOTH sides (actor.flightID and flight.actorIDs), so the mover's old and new flight closures must land
// in ONE transaction: after every kill the actor is in exactly ONE flight (its own row, the old flight's actorIDs and the
// new flight's actorIDs agree), and every cold pair keeps pace with its main.
// RED on 38b369432 (no closure chunking: the batch is one transaction, the kill never fires) and on 4a1261f2e (the mover
// was grouped with its NEW flight only, so a boundary existed where the old flight had dropped the actor while the actor
// still named it: padsMerged is torn - with the 7-row cap the old-flight unit packs with unit 15, so this row fails at k = 1).
const F = i => `${FLIGHTS}${SEP}${i}`, FC = i => `${FLIGHTS_COLD}${SEP}${i}`, A = id => `${ACTORS}${SEP}${id}`, AC = id => `${ACTORS_COLD}${SEP}${id}`;
const MOVER_UNIT_15 = [F(15), FC(15), A(151), AC(151)];
const MOVER_MERGED = [F(10), FC(10), F(20), FC(20), A(101), AC(101), A(201), AC(201)];
const moverPads = (rows, keys) => keys.map(key => {
  assert.ok(rows[key], `mover row ${key} is present`);
  return JSON.parse(rows[key]).pad;
});
for (const typed of [false, true]) {
  for (let k = 1; k <= 3; k += 1) {
    test(`P2-crash-mover${typed ? "-typed" : ""}: kill after transaction ${k}/3 -> the mover landed whole, the actor is in ONE flight only, integrity ok`, () => {
      const { result, dbPath, root } = run(`after-chunk-${k}:${NPC}`, typed, true);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "closure chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
      const { integrity, rows } = stateOf(dbPath);
      assert.equal(integrity, "ok");
      const read = key => JSON.parse(rows[key]);
      const pads15 = moverPads(rows, MOVER_UNIT_15);
      assert.equal(new Set(pads15).size, 1, "unit 15 is all old or all new");
      assert.equal(pads15[0], "n", "chunk 1 (unit 15) committed before the kill");
      const padsMerged = moverPads(rows, MOVER_MERGED);
      assert.equal(new Set(padsMerged).size, 1, "the mover's old and new flight closures landed in ONE transaction");
      assert.equal(padsMerged[0], k >= 2 ? "n" : "o", "the merged mover unit is exactly chunk 2");
      if (padsMerged[0] === "n") {
        assert.equal(read(A(101)).flightID, 20, "the actor names its new flight");
        assert.deepEqual(read(F(10)).actorIDs, [], "and the old flight no longer lists it");
        assert.deepEqual(read(F(20)).actorIDs, [201, 101], "the new flight lists it");
      } else {
        assert.equal(read(A(101)).flightID, 10, "the actor still names its old flight");
        assert.deepEqual(read(F(10)).actorIDs, [101], "which still lists it");
        assert.deepEqual(read(F(20)).actorIDs, [201], "the new flight does not list it yet");
      }
      const finalLanded = k === 3;
      assert.equal(Boolean(rows[F(30)]), finalLanded, "the added flight unit lands with the FINAL txn");
      assert.equal(Boolean(rows[A(301)]), finalLanded, "and its actor too");
      for (const i of [15, 10, 20]) {
        assert.equal(read(FC(i)).coldRev, read(F(i)).pad === "n" ? 1 : 0, `flight ${i} coldRev kept pace with its main`);
      }
      if (finalLanded) assert.equal(read(FC(30)).coldRev, 1, "the added flight's cold landed with it");
      if (typed) {
        const db = new Database(dbPath, { readonly: true });
        try { assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(NPC).type, "view", "the same kills ran through the typed view"); }
        finally { db.close(); }
      }
    } finally { cleanup(root); }
    });
  }
}

test("P2-crash-mover control: no kill -> the mover landed, the actor is in its NEW flight only (plain and typed)", () => {
  for (const typed of [false, true]) {
  const { result, dbPath, root } = run(null, typed, true);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /DONE \{"durable":true\}/);
    const { integrity, rows } = stateOf(dbPath);
    assert.equal(integrity, "ok");
    const read = key => JSON.parse(rows[key]);
    assert.equal(read(A(101)).flightID, 20, "the actor names its new flight");
    assert.deepEqual(read(F(10)).actorIDs, [], "the old flight no longer lists it");
    assert.deepEqual(read(F(20)).actorIDs, [201, 101], "the new flight lists it");
    for (const key of [...MOVER_UNIT_15, ...MOVER_MERGED]) assert.equal(read(key).pad, "n");
    assert.ok(rows[F(30)], "the added flight unit landed");
  } finally { cleanup(root); }
  }
});
