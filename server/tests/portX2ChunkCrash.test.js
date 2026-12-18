"use strict";

// X2 crash rows (R33 21:19 condition D / E): kill the process right after chunk k of a chunked direct batch committed, for EVERY k, then
// open what is on disk: every row whole (old or new), mining systems new == k (one ~600 KB row per chunk), dungeon counter >= every
// committed instance ID and the reconcile meta only after every instance, integrity_check ok, ore never counted twice.
// A jumped livingCorporationStock waiter (jump mode) + the same kills: same invariants, stock row whole.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/x2ChunkCrashWorker.js");
const SEP = "\u001f";

function run(mode, kill, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-x2crash-"));
  const dbPath = path.join(root, "x2.sqlite");
  const env = { ...process.env, X2_DB: dbPath, X2_MODE: mode, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_GAMESTORE_OWNER_ROLE: "world",
    EVEJS_DIRECT_WRITER_GAP_MS: "0", ...extraEnv };
  if (kill) env.EVEJS_TEST_DIRECT_KILL = kill; else delete env.EVEJS_TEST_DIRECT_KILL;
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", fixture], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  return { result, dbPath, root };
}
function rowsOf(dbPath, table) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const rows = Object.fromEntries(db.prepare(`SELECT key, json FROM "${table}"`).all().map(r => [r.key, r.json]));
    return { integrity, rows, db: null };
  } finally { db.close(); }
}
const one = (dbPath, table) => rowsOf(dbPath, table).rows;
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }

for (const mode of ["mining", "jump"]) {
  for (let k = 1; k <= 8; k += 1) {
    test(`X2-e ${mode}: crash right after chunk ${k}/8 -> rows whole, ${k} systems new, integrity ok, ore never above the start`, () => {
      const { result, dbPath, root } = run(mode, `after-chunk-${k}:miningRuntimeState`);
      try {
        assert.equal(result.error, undefined);
        assert.ok(stoppedByHardKill(result, "INTERRUPT chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
        assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
        const { integrity, rows } = rowsOf(dbPath, "miningRuntimeState");
        assert.equal(integrity, "ok");
        let fresh = 0, ore = 0;
        for (let i = 0; i < 8; i += 1) {
          const row = JSON.parse(rows[`systems${SEP}${i}`]);          // parses: whole
          assert.equal(row.i, i);
          assert.ok((row.ore === 0 && row.pad.length === 600000) || (row.ore === 100 && row.pad.length === 10), `row ${i} is whole old or whole new (${row.ore}, ${row.pad.length})`);
          if (row.ore === 0) fresh += 1;
          ore += row.ore;
        }
        assert.equal(fresh, k, "exactly the committed chunks are new");
        const held = JSON.parse(one(dbPath, "items")[`held${SEP}1`]).ore;
        assert.equal(held, 0, "the grant is fenced after the debit's ack: never made");
        assert.ok(ore + held <= 800, `ore ${ore} + items ${held} never above the 800 it started with: no unit twice`);
        const stock = JSON.parse(one(dbPath, "livingCorporationStock")[`factionBalancesByID${SEP}1`]).stock;
        assert.ok(stock === 0 || (mode === "jump" && stock === 5), `the stock row is whole (${stock})`);
      } finally { cleanup(root); }
    });
  }
}

test("X2-e control: no kill -> every system new, the stock credit landed (jump mode), integrity ok", () => {
  const { result, dbPath, root } = run("jump", null);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /DONE \{"durable":true\}/);
    const rows = one(dbPath, "miningRuntimeState");
    for (let i = 0; i < 8; i += 1) assert.equal(JSON.parse(rows[`systems${SEP}${i}`]).ore, 0);
    assert.equal(JSON.parse(one(dbPath, "livingCorporationStock")[`factionBalancesByID${SEP}1`]).stock, 5);
    assert.equal(rowsOf(dbPath, "miningRuntimeState").integrity, "ok");
  } finally { cleanup(root); }
});

// dungeon: counter + 12 new instances + the delete of instance 100 + the meta in 4 chunks of <= 4 rows (meta in the last)
const DUNGEON_ENV = { EVEJS_DIRECT_CHUNK_MAX_ROWS: "4" };
for (let k = 1; k <= 4; k += 1) {
  test(`X2-e dungeon: crash right after chunk ${k}/4 -> counter >= every committed instance ID, meta only after all instances, integrity ok`, () => {
    const { result, dbPath, root } = run("dungeon", `after-chunk-${k}:dungeonRuntimeState`, DUNGEON_ENV);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "INTERRUPT chunked batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      const { integrity, rows } = rowsOf(dbPath, "dungeonRuntimeState");
      assert.equal(integrity, "ok");
      const counter = Number(rows.nextInstanceSequence);
      const ids = Object.keys(rows).filter(key => key.startsWith(`instancesByID${SEP}`)).map(key => {
        const row = JSON.parse(rows[key]); assert.equal(`instancesByID${SEP}${row.instanceID}`, key, "row whole"); return row.instanceID;
      });
      assert.ok(counter >= Math.max(...ids) + 1, `counter ${counter} covers every committed instance (${Math.max(...ids)})`);
      assert.equal(counter, 114, "the counter rode chunk 0: a crash never re-issues a used ID");
      const meta = JSON.parse(rows.universeReconcileMeta);
      if (meta.at === 2) for (let id = 102; id < 114; id += 1) assert.ok(ids.includes(id), `meta says reconciled but instance ${id} is missing`);
      assert.ok(k < 4 ? meta.at === 1 : meta.at === 2, `the new meta waits for the last chunk (k=${k}, at=${meta.at})`);
    } finally { cleanup(root); }
  });
}
test("X2-e dungeon control: no kill -> the full new state", () => {
  const { result, dbPath, root } = run("dungeon", null, DUNGEON_ENV);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const rows = one(dbPath, "dungeonRuntimeState");
    assert.equal(JSON.parse(rows.universeReconcileMeta).at, 2);
    assert.equal(rows[`instancesByID${SEP}100`], undefined, "the delete landed");
    assert.equal(Object.keys(rows).filter(key => key.startsWith(`instancesByID${SEP}`)).length, 13);
  } finally { cleanup(root); }
});

test("startup redraw cannot publish its marker before the belt deletes survive the worker", () => {
  const env = { EVEJS_DIRECT_CHUNK_MAX_ROWS: "1" };
  const interrupted = run("redraw", "after-chunk-1:miningRuntimeState", env);
  try {
    assert.equal(interrupted.result.error, undefined);
    assert.ok(stoppedByHardKill(interrupted.result, "INTERRUPT chunked batch"), interrupted.result.stderr);
    const { integrity, rows } = rowsOf(interrupted.dbPath, "miningRuntimeState");
    assert.equal(integrity, "ok");
    assert.equal(Object.keys(rows).filter(key => key.startsWith(`systems${SEP}`)).length, 3);
    assert.equal(JSON.parse(rows.beltGenerationsKept).version, 1);
  } finally { cleanup(interrupted.root); }

  const complete = run("redraw", null, env);
  try {
    assert.equal(complete.result.status, 0, `${complete.result.stdout}\n${complete.result.stderr}`);
    const rows = one(complete.dbPath, "miningRuntimeState");
    assert.deepEqual(Object.keys(rows), ["beltGenerationsKept"]);
    assert.equal(JSON.parse(rows.beltGenerationsKept).version, 2);
  } finally { cleanup(complete.root); }
});
