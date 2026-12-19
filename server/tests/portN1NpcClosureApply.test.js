"use strict";

// P2 (D7 mirror closure, DESIGN-n1 sec 9 / DESIGN R2 part (b)): on a real persistence worker, an owner-size flights/actors
// update batch is chunked AS CLOSURES - the FINAL txn keeps only the adds/deletes (and the units carrying them), so the
// 1.6-3.2k-row 5-11 s FINAL txn shrinks; one closure is never split; EVEJS_DIRECT_CHUNK_NPC_CLOSURES='' rolls back to the
// whole-rows-in-FINAL behaviour; an added id named by a closure row moves that unit to FINAL (F-C/T1 numeric tokens).
// RED on 38b369432: there is no closure chunking (flights/actors stay whole in FINAL, npcClosures absent).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const SEP = "\u001f";
const NPC = "npcRuntimeState";
const flight = (i, system, actorIDs, pad = "f") => [`livingUniverseFlightsV2${SEP}${i}`, JSON.stringify({ flightID: i, systemID: system, actorIDs, pad })];
const flightCold = i => [`livingUniverseFlightsColdV1${SEP}${i}`, JSON.stringify({ coldRev: 1, weather: "x" })];
const actor = (id, flightID, pad = "a") => [`livingUniverseActorsV2${SEP}${id}`, JSON.stringify({ actorID: id, flightID, pad })];
const actorCold = id => [`livingUniverseActorsColdV1${SEP}${id}`, JSON.stringify({ coldRev: 1, skills: "y" })];

function scratch(t, env0 = {}, options = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, EVEJS_TEST_STORE_ISOLATED: "1", ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-p2-"));
  const dbPath = path.join(root, "p2.sqlite");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  if (options.typed) {
    // R38 R-P2-3: the plan-phase cost row runs on a TYPED store - the shared schema's npcRuntimeState VIEW, the owner
    // store's read path (same install order as the crash fixture's typed mode).
    const Database = require("better-sqlite3");
    const raw = new Database(dbPath);
    require("../src/gameStore/shared-schema/install").installSharedSchema(raw);
    // R38 06:53 (a)/(b): rows written OUTSIDE the worker (raw INSERTs through the typed VIEW's own triggers) BEFORE the
    // controller exists - the production shape, where a saved store exists before the world starts the worker.
    if (Array.isArray(options.seed) && options.seed.length > 0) {
      const insert = raw.prepare(`INSERT INTO "${NPC}" (key, json) VALUES (?, ?)`);
      for (const [key, json] of options.seed) insert.run(key, json);
    }
    raw.close();
  }
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  let down = false;
  t.after(async () => {
    if (!down) { down = true; try { await controller.shutdown(); } catch (e) { /* closed */ } }
    sqliteStore.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); t.after(() => { try { db.close(); } catch (e) { /* closed */ } }); return db; };
  return { controller, dbPath, open };
}
const stats = f => f.controller.getDirectStats();
async function settle(f, ms = 300) { await delay(ms); return stats(f); }

// 60 flights x (flight + cold + 3 actors + 3 actor colds) = 480 rows, small enough that the closure budget packs several
function era(systemOffset, pad, newFlight) {
  const rows = [];
  for (let i = 0; i < 60; i += 1) {
    const actors = [i * 10 + 1, i * 10 + 2, i * 10 + 3];
    rows.push(flight(i, 7000 + i + systemOffset, actors, pad));
    rows.push(flightCold(i));
    for (const id of actors) { rows.push(actor(id, i, pad)); rows.push(actorCold(id)); }
  }
  if (newFlight) {
    rows.push(flight(999, 1, [9001], pad));
    rows.push(flightCold(999));
    rows.push(actor(9001, 999, pad));
    rows.push(actorCold(9001));
  }
  return rows;
}

test("P2-a (owner size): a 480-row flights/actors update batch -> many closure chunks, FINAL keeps only the add unit + deletes", async t => {
  const f = scratch(t, {});
  // actor 7777 names a flight outside the update batch: its own unit, and the batch deletes its two keys
  f.controller.submitDirect(f.dbPath, NPC, era(0, "o", false).concat([actor(7777, 8888, "o"), actorCold(7777)]));
  assert.equal(f.controller.drain(20000).timedOut, false);
  const rows = era(1, "n", true);                       // every closure updated + one added flight unit (4 rows)
  const deletes = [`livingUniverseActorsV2${SEP}7777`, `livingUniverseActorsColdV1${SEP}7777`];
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, deletes);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcBatches, 1);
  // R38 06:03 B-1: whole closures PACK to the chunk caps; 93 P2 lowered those to 8 rows, so a closure of 8 rows
  // (flight + cold + 3 actors + 3 colds) fills one chunk txn: 60 update closures = 60 txns, the added unit in FINAL.
  assert.equal(s.npcChunkTxns, 60, `whole closures pack to the 8-row cap (B-1 + 93 P2): ${JSON.stringify(s)}`);
  assert.ok(s.npcChunkTxns < s.npcClosures, "not one chunk txn per closure");
  assert.equal(s.npcClosures, 61, "60 flights + the added flight's unit");
  assert.equal(s.npcBigClosures, 0, "no closure exceeded the budget");
  // FINAL holds only the unit that carries the adds (4 rows) + the 2 deletes (the deleted actor has no row in the batch)
  assert.ok(s.npcFinalRows <= 4 + 2, `FINAL shrunk to the add unit + deletes: ${s.npcFinalRows} rows`);
  assert.ok(s.npcFinalBytes < 2000, `FINAL bytes small: ${s.npcFinalBytes}`);
  // and the rows are all new in the table
  const db = f.open();
  const read = key => JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(key).json);
  assert.equal(read(`livingUniverseFlightsV2${SEP}0`).systemID, 7001);   // era(1): the update shifted every system by 1
  assert.equal(read(`livingUniverseActorsV2${SEP}1`).pad, "n");
  assert.equal(read(`livingUniverseFlightsV2${SEP}999`).systemID, 1);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key = ?`).get(`livingUniverseActorsV2${SEP}7777`).n, 0, "the deleted actor is gone");
});

test("P2-b (rollback): EVEJS_DIRECT_CHUNK_NPC_CLOSURES='' keeps flights/actors whole in the FINAL txn (one transaction)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_NPC_CLOSURES: "" });
  f.controller.submitDirect(f.dbPath, NPC, era(0, "o", false));
  assert.equal(f.controller.drain(20000).timedOut, false);
  const op = f.controller.submitDirect(f.dbPath, NPC, era(1, "n", false));
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.deepEqual([s.npcBatches, s.npcChunkTxns, s.npcClosures], [0, 0, 0], "closures off = today's one transaction");
  const db = f.open();
  const read = key => JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(key).json);
  assert.equal(read(`livingUniverseFlightsV2${SEP}5`).systemID, 7006);   // era(1)
});

test("P2-c (F-C/T1): a closure row naming an ADDED numeric id moves its unit to FINAL", async t => {
  const f = scratch(t, {});
  f.controller.submitDirect(f.dbPath, NPC, era(0, "o", false));
  assert.equal(f.controller.drain(20000).timedOut, false);
  const rows = era(1, "n", false);
  // actor 5555 is NEW (not stored) and names a flight outside the batch (9999): its own unit is FINAL. Flight 2's payload
  // now lists actorID 5555 - a number token added in this batch - so flight 2's closure is a referrer and goes to FINAL too.
  const at = rows.findIndex(row => row[0] === `livingUniverseFlightsV2${SEP}2`);
  rows[at] = flight(2, 7002, [21, 22, 23, 5555], "n");
  rows.push(actor(5555, 9999, "n"));
  const op = f.controller.submitDirect(f.dbPath, NPC, rows);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcFCmoved >= 1, `a closure row naming an added id moved to FINAL: ${JSON.stringify(s)}`);
  // flight 2's closure (flight + cold + 3 actors + 3 colds) is in FINAL: its final rows are reported
  assert.ok(s.npcFinalRows >= 8 + 1, `FINAL holds flight 2's unit + actor 5555: ${s.npcFinalRows}`);
});

test("P2-d (R38 Q5): a closure row naming a DELETED id moves its unit to FINAL (tokens = added AND deleted ids)", async t => {
  const f = scratch(t, {});
  f.controller.submitDirect(f.dbPath, NPC, era(0, "o", false));
  assert.equal(f.controller.drain(20000).timedOut, false);
  const rows = era(1, "n", false);
  const at = rows.findIndex(row => row[0] === `livingUniverseFlightsV2${SEP}1`);
  rows[at] = flight(1, 7001, [11, 12, 13], "n");       // names actor 12, whose keys this batch deletes
  const deletes = [`livingUniverseActorsV2${SEP}12`, `livingUniverseActorsColdV1${SEP}12`];
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, deletes);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcFCmoved >= 1, `flight 1's unit names a deleted id -> FINAL: ${JSON.stringify(s)}`);
  // flight 1's unit = flight + cold + actors 11/13 + their colds = 6 rows, plus the 2 deletes
  assert.ok(s.npcFinalRows >= 6, `FINAL holds flight 1's unit + deletes: ${s.npcFinalRows}`);
  assert.ok(s.npcScanIds >= 2, "the scanned id set counts the deleted ids");
});

test("P2-e (W5 movers): an actor that moved between flights makes one unit of both flights (stored flight actorIDs read)", async t => {
  // R38 06:03 B-1 + 06:53: the two units are 5 + 2 rows; a 4-row chunk cap keeps them in two chunk txns (the merged unit
  // alone, then the solo unit), so this row observes the plan-phase counters (member reads, closures, map misses) instead
  // of the one-chunk plain path, which reports no npc counters. A 10-row cap packs 5+2 into ONE chunk (7 <= 10).
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_ROWS: "4" });
  const seed = [
    [`livingUniverseFlightsV2${SEP}1`, JSON.stringify({ flightID: 1, systemID: 7001, actorIDs: [10, 11], pad: "o" })],
    [`livingUniverseFlightsV2${SEP}2`, JSON.stringify({ flightID: 2, systemID: 7002, actorIDs: [12], pad: "o" })],
    [`livingUniverseFlightsV2${SEP}3`, JSON.stringify({ flightID: 3, systemID: 7003, actorIDs: [13], pad: "o" })],
    [`livingUniverseActorsV2${SEP}10`, JSON.stringify({ actorID: 10, flightID: 1, pad: "o" })],
    [`livingUniverseActorsV2${SEP}11`, JSON.stringify({ actorID: 11, flightID: 1, pad: "o" })],
    [`livingUniverseActorsV2${SEP}12`, JSON.stringify({ actorID: 12, flightID: 2, pad: "o" })],
    [`livingUniverseActorsV2${SEP}13`, JSON.stringify({ actorID: 13, flightID: 3, pad: "o" })],
  ];
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(20000).timedOut, false);
  const rows = [
    [`livingUniverseFlightsV2${SEP}1`, JSON.stringify({ flightID: 1, systemID: 7001, actorIDs: [10], pad: "n" })],
    [`livingUniverseFlightsV2${SEP}2`, JSON.stringify({ flightID: 2, systemID: 7002, actorIDs: [12, 11], pad: "n" })],
    [`livingUniverseFlightsV2${SEP}3`, JSON.stringify({ flightID: 3, systemID: 7003, actorIDs: [13], pad: "n" })],
    [`livingUniverseActorsV2${SEP}10`, JSON.stringify({ actorID: 10, flightID: 1, pad: "n" })],
    [`livingUniverseActorsV2${SEP}11`, JSON.stringify({ actorID: 11, flightID: 2, pad: "n" })],
    [`livingUniverseActorsV2${SEP}12`, JSON.stringify({ actorID: 12, flightID: 2, pad: "n" })],
    [`livingUniverseActorsV2${SEP}13`, JSON.stringify({ actorID: 13, flightID: 3, pad: "n" })],
  ];
  const op = f.controller.submitDirect(f.dbPath, NPC, rows);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcMemberReads, 3, `the planner consulted every updated flight's stored membership (map hits, no stored read): ${JSON.stringify(s)}`);
  assert.equal(s.npcClosures, 2, "the mover merged flights 1+2 into ONE unit; flight 3 is the second");
  assert.equal(s.npcChunkTxns, 2, "the 4-row cap keeps the merged unit (5 rows) and the solo unit (2) in their own chunk txns");
  assert.equal(s.npcFlightMapMisses, 0, "R38 06:07 C-1: the warm map answered every stored flight (no typed-view read)");
});

// R38 06:53 (a): the warm map on a TYPED store whose flights were written OUTSIDE the worker - raw INSERTs through the
// typed VIEW's triggers before the controller/worker exists. Production shape: a saved store is on disk when the worker
// starts, and the EAGER warm at worker start (:1151 at an earlier commit, :1180 here) must read it, not return 0.
test("P2-j (R38 06:53 a): the warm map reads flights seeded outside the worker through the typed VIEW", async t => {
  const SEEDED = 6;
  const seed = [];
  for (let i = 0; i < SEEDED; i += 1) seed.push(flight(i, 7000 + i, [100 + i], "o"));
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_ROWS: "4" }, { typed: true, seed });
  const rows = [];
  for (let i = 0; i < SEEDED; i += 1) rows.push(flight(i, 7000 + i, [100 + i], "n"));
  const op = f.controller.submitDirect(f.dbPath, NPC, rows);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcFlightMapFlights, SEEDED, `the warm map holds every flight seeded before the worker started: ${JSON.stringify(s)}`);
  assert.equal(s.npcFlightMapMisses, 0, "no plan-phase stored read: the warm map answered every flight");
  assert.equal(s.npcMemberReads, SEEDED, "every updated flight's stored membership was consulted");
  assert.equal(s.npcClosures, SEEDED, "no movers in this shape: one solo closure per flight");
});

// R38 06:53 (b): a flight ABSENT from the warm map (stored after the map warmed, as if by another writer) must be read
// through the typed VIEW: directRowJson returns its actorIDs (mapMisses 1, memberReads 1) and the mover merge uses them.
// The shape keeps the counters reported at all: one plain update first (the warm trigger), then a batch whose plan is one
// chunk + a FINAL unit - a miss-only batch (one chunk, empty FINAL) would collapse to the plain path and report nothing.
test("P2-k (R38 06:53 b): a map miss reads the flight's stored membership through the typed VIEW", async t => {
  // warm first: flight 0 and actor 12 pre-exist, so the worker's eager warm holds a real flight when it starts
  const seed = [flight(0, 7000, [100], "o"), actor(12, 3, "o")];
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_ROWS: "4" }, { typed: true, seed });
  // the worker exists (and its warm ran) before the write below - a plain update, no npc counters of its own
  const warm = f.controller.submitDirect(f.dbPath, NPC, [flight(0, 7000, [100], "m")]);
  assert.equal(f.controller.waitDirect(warm.seq, 30000).durable, true);
  // 'another writer' stores flight 9 with actorIDs [10, 11] after the worker started - the map cannot know it
  const db = f.open();
  db.prepare(`INSERT INTO "${NPC}" (key, json) VALUES (?, ?)`).run(`livingUniverseFlightsV2${SEP}9`,
    JSON.stringify({ flightID: 9, systemID: 7009, actorIDs: [10, 11], pad: "o" }));
  // actor 11 moves to flight 2 (an ADD, so its unit is FINAL) while actor 12 still names flight 3 (a plain chunk unit);
  // only flight 9's STORED actorIDs prove the move, so a working miss read merges flight 9 with flight 2 (2 units, not 3)
  const op = f.controller.submitDirect(f.dbPath, NPC, [
    flight(9, 7009, [10], "n"),
    actor(11, 2, "n"),
    actor(12, 3, "n"),
  ]);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcFlightMapFlights, 1, `the eager warm at worker start held the pre-existing flight: ${JSON.stringify(s)}`);
  assert.equal(s.npcFlightMapMisses, 1, "the flight stored after warm paid exactly one stored read");
  assert.equal(s.npcMemberReads, 1, "one flight's stored membership consulted: the typed-view read");
  assert.equal(s.npcClosures, 2, "the stored read PROVED the move: flight 9 merged into flight 2's unit (3 units without it)");
});

test("P2-f (R38 R-P2-1): an actor naming a flight DELETED in the batch moves its unit to FINAL (the deleted id is scanned)", async t => {
  const f = scratch(t, {});
  const FLIGHT77 = `livingUniverseFlightsV2${SEP}77`, FLIGHT77C = `livingUniverseFlightsColdV1${SEP}77`;
  // the old state carries flight 77 (main + cold) and actor 70, which names it
  f.controller.submitDirect(f.dbPath, NPC, era(0, "o", false).concat([
    [FLIGHT77, JSON.stringify({ flightID: 77, systemID: 7777, actorIDs: [70] })],
    [FLIGHT77C, JSON.stringify({ coldRev: 1 })],
    actor(70, 77, "o"), actorCold(70),
  ]));
  assert.equal(f.controller.drain(20000).timedOut, false);
  // the batch updates the 60 era closures and actor 70 (still naming flight 77) and DELETES flight 77; no adds anywhere
  const rows = era(1, "n", false).concat([actor(70, 77, "n"), actorCold(70)]);
  const deletes = [FLIGHT77, FLIGHT77C];
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, deletes);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcFCmoved, 2, `actor 70 names the deleted flight -> its unit (2 rows) is FINAL: ${JSON.stringify(s)}`);
  assert.equal(s.npcFinalRows, 4, "FINAL = the actor unit + the 2 flight deletes");
  assert.ok(s.npcScanIds >= 2, "the scanned id set counts the deleted flight ids");
  const db = f.open();
  const read = key => JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(key).json);
  assert.equal(read(`livingUniverseActorsV2${SEP}70`).pad, "n", "the referrer landed with the delete, in FINAL");
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key = ?`).get(FLIGHT77).n, 0, "the flight is gone");
});

// R38 R-P2-3 + 06:07 C-1/C-2/C-3 (30 Nov): the plan phase runs at the lane head BEFORE the first chunk txn, and every
// queued game-thread fence waits it out. At OWNER SIZE on the TYPED view (the owner store's read path): 2,800 flight
// upserts ~6.9 KB, 550 actors ~4.1 KB, 100 roaming rows naming three flights each (their closures merge - the NAMING join
// on the worker's routed naming rows), 75 flights deleted (150 keys), 30 added flight units (120 rows).
// C-1: the stored-flight member reads come from the worker's warm flight -> actorIDs map (0 typed-view misses in the plan);
// C-2: one span pass per payload against the id Set, no per-payload Set build; C-3/B-1: whole closures PACK to the caps.
// Numbers print on every run (the gate's deciding lines); the hard line is R38's: > 1 s not accepted, target <= 250 ms.
// RED on 38b369432 (no closure machinery: npcMemberReads undefined) and on the pre-R-P2-3 head (the per-id substring
// scan of ~22 MB x 270 ids sits in the plan phase).
const ownerFlight = (i, pad, actorIDs) => {
  const waypoints = [];
  for (let w = 0; w < 90; w += 1) {
    waypoints.push({ systemID: 7000 + ((i + w) % 90), x: 1.5 + w, y: 2.5 + w, z: 3.5 + w, arriveAtMs: 100000 + w * 17, dock: w % 2 === 0 });
  }
  return [`livingUniverseFlightsV2${SEP}${i}`, JSON.stringify({ flightID: i, systemID: 7000 + (i % 90), actorIDs, waypoints, pad })];
};
const ownerFlightCold = (i, rev) => [`livingUniverseFlightsColdV1${SEP}${i}`, JSON.stringify({ coldRev: rev, weather: "x" })];
const ownerActor = (id, flightID, pad) => {
  const skills = [];
  for (let s = 0; s < 130; s += 1) skills.push({ skillID: 30000 + s, level: (s % 5) + 1 });
  return [`livingUniverseActorsV2${SEP}${id}`, JSON.stringify({ actorID: id, flightID, skills, pad })];
};
const ownerActorCold = (id, rev) => [`livingUniverseActorsColdV1${SEP}${id}`, JSON.stringify({ coldRev: rev, skills: "y" })];
// R38 06:0x gate: the roaming payload must carry NO digit besides the flightIDs it names. A stray `r${r}` token names
// flight r (T1 token scan) and merges units the fixture did not intend - the gate read 2531 closures instead of 2630.
const ownerRoaming = (r, flightIDs, pad) => [`livingUniverseRoamingGroupsV2${SEP}r${r}`,
  JSON.stringify({ groupID: "roamgroup", flightIDs, note: "roam-".padEnd(1900, "x"), pad })];

test("P2-g (R38 R-P2-3, owner size, typed view): the plan phase stays under the 1 s line and FINAL keeps only adds/deletes", async t => {
  const f = scratch(t, {}, { typed: true });
  const UPDATES = 2800, DELETED = 75, ADDED = 30, ACTORS = 550, ROAMING = 100;
  const seed = [];
  for (let i = 0; i < UPDATES + DELETED; i += 1) {
    seed.push(ownerFlight(i, "o", i < ACTORS ? [10000 + i] : []), ownerFlightCold(i, 1));
  }
  for (let i = 0; i < ACTORS; i += 1) seed.push(ownerActor(10000 + i, i, "o"), ownerActorCold(10000 + i, 1));
  for (let r = 0; r < ROAMING; r += 1) seed.push(ownerRoaming(r, [3 * r, 3 * r + 1, 3 * r + 2], "o"));
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(240000).timedOut, false, "the owner-size seed landed");
  const rows = [];
  for (let i = 0; i < UPDATES; i += 1) rows.push(ownerFlight(i, "n", i < ACTORS ? [10000 + i] : []), ownerFlightCold(i, 2));
  for (let i = 0; i < ACTORS; i += 1) rows.push(ownerActor(10000 + i, i, "n"), ownerActorCold(10000 + i, 2));
  for (let r = 0; r < ROAMING; r += 1) rows.push(ownerRoaming(r, [3 * r, 3 * r + 1, 3 * r + 2], "n"));
  for (let a = 0; a < ADDED; a += 1) {
    rows.push(ownerFlight(2900 + a, "n", [20000 + a]), ownerFlightCold(2900 + a, 1),
      ownerActor(20000 + a, 2900 + a, "n"), ownerActorCold(20000 + a, 1));
  }
  const deletes = [];
  for (let i = UPDATES; i < UPDATES + DELETED; i += 1) deletes.push(`livingUniverseFlightsV2${SEP}${i}`, `livingUniverseFlightsColdV1${SEP}${i}`);
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, deletes);
  assert.equal(f.controller.waitDirect(op.seq, 240000).durable, true, "the owner-size closure train committed");
  const s = await settle(f, 500);
  console.log(`P2-g plan phase (owner size, typed view): scanMs=${s.npcScanMsMax} lookupMs=${s.npcLookupMsMax} ` +
    `memberReadMs=${s.npcMemberReadMsMax} memberReads=${s.npcMemberReads} mapWarmMs=${s.npcFlightMapWarmMs} ` +
    `mapFlights=${s.npcFlightMapFlights} mapMisses=${s.npcFlightMapMisses} scanIds=${s.npcScanIds} closures=${s.npcClosures} ` +
    `chunks=${s.npcChunkTxns} trainMs=${s.npcTrainMsMax} finalRows=${s.npcFinalRows} fcMoved=${s.npcFCmoved}`);
  assert.ok(s.npcScanMsMax < 1000, `the plan phase is ${s.npcScanMsMax} ms - over R38 R-P2-3's 1 s line (target <= 250); ` +
    `components: lookupMs=${s.npcLookupMsMax} memberReadMs=${s.npcMemberReadMsMax} mapMisses=${s.npcFlightMapMisses}`);
  assert.equal(s.npcMemberReads, UPDATES, "the planner read every updated flight's stored membership from the warm map");
  assert.equal(s.npcFlightMapMisses, 0, "R38 06:07 C-1: no typed-view member read in the plan (map warm from the worker's own seed)");
  assert.equal(s.npcScanIds, 120 + 2 * DELETED, "the scanned ids = the 120 added rows' ids + the 150 deleted keys' ids");
  assert.equal(s.npcClosures, 2630, "100 merged roaming closures + 2500 solo flight closures + 30 added units");
  // R38 06:03 B-1 + 93 P2: whole closures pack to the 8-row cap (~6,800 upsert rows / 8 per txn), never one txn per
  // closure. RED on the old 32-row cap (150-300) and on a closure-splitting plan (~2,630).
  assert.ok(s.npcChunkTxns >= 700 && s.npcChunkTxns <= 1100, `chunk txns ~ rows/8, not ~closures: ${s.npcChunkTxns}`);
  assert.ok(s.npcChunkTxns < s.npcClosures / 2, "packing: at least two closures per txn on average");
  assert.ok(s.npcTrainMsMax > 0, "B-1/C-3: the train is measured (target <= ~1 s)");
  assert.equal(s.npcFinalRows, 120 + 2 * DELETED, "FINAL keeps only the added unit rows + the deletes");
  assert.equal(s.npcFCmoved, 0, "no closure row names an added or deleted id in this shape");
  const db = f.open();
  const read = key => JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(key).json);
  assert.equal(read(`livingUniverseFlightsV2${SEP}0`).pad, "n", "the first closure landed");
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key = ?`).get(`livingUniverseFlightsV2${SEP}${UPDATES}`).n, 0, "the deleted flight is gone");
  assert.equal(read(`livingUniverseActorsV2${SEP}${10000 + 7}`).flightID, 7, "the actor row landed with its flight's closure");
});
