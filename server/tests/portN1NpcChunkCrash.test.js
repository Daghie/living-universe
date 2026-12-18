"use strict";

// R1 n1 crash rows (D1): SIGKILL after EVERY transaction of a chunked npcRuntimeState batch - after chunk k (1..4), between the
// last chunk and the final txn (4), and after the final txn but before its ack (5). Then open what is on disk: integrity ok,
// every job row WHOLE (old or new), the add/delete/manifest/flight (all in the FINAL txn) applied together or not at all, the
// F-C referrer jobs (j4 names an added NUMBER id, j5 an added STRING id) still OLD before the final txn - proof they were moved
// out of their chunks - and the update-only chunk rows never change the manifest's counts.
// RED on r94 4503bab00: no npc chunking (one transaction: the worker is killed inside it, so nothing of the batch lands).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/npcChunkCrashWorker.js");
const SEP = "\u001f";
const NPC = "npcRuntimeState";

function run(kill) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-n1crash-"));
  const dbPath = path.join(root, "n1.sqlite");
  const env = { ...process.env, NPC_CRASH_DB: dbPath, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_GAMESTORE_OWNER_ROLE: "world",
    EVEJS_DIRECT_WRITER_GAP_MS: "0", EVEJS_DIRECT_CHUNK_MAX_BYTES: "350000" };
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

for (let k = 1; k <= 5; k += 1) {
  test(`R1-crash: kill after transaction ${k}/5 -> every row whole, ${Math.min(k, 4)} chunk jobs new, the final txn all-or-nothing, integrity ok`, () => {
    const { result, dbPath, root } = run(`after-chunk-${k}:${NPC}`);
    try {
      assert.equal(result.error, undefined);
      assert.ok(stoppedByHardKill(result, "chunked npc batch"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the sync caller never saw the batch finish");
      const { integrity, rows } = stateOf(dbPath);
      assert.equal(integrity, "ok");
      let fresh = 0;
      for (let i = 0; i < 6; i += 1) {
        const row = JSON.parse(rows[`livingEconomyJobsV2${SEP}j${i}`]);       // parses: whole
        assert.equal(row.jobID, `j${i}`);
        const oldRow = row.indicator === i && row.pad === "o";
        const newRow = row.indicator === i + 100 && row.pad === "x".repeat(300000);
        assert.ok(oldRow || newRow, `job ${i} is whole old or whole new (${row.indicator}, ${row.pad.length})`);
        if (newRow) fresh += 1;
        // F-C: j4 (numeric referrer) and j5 (string referrer) are in the FINAL txn, so they are OLD until the final commits
        if (i >= 4) assert.equal(newRow, k === 5, `job j${i} is a FINAL-txn referrer: new only after the final txn (mutant: scan removed -> new at k=4)`);
      }
      assert.equal(fresh, k === 5 ? 6 : Math.min(k, 4), "exactly the committed chunk jobs are new");
      const finalLanded = k === 5;
      assert.equal(Boolean(rows[`livingEconomyDepositsV2${SEP}dSecretFc`]), finalLanded, "the add is in the FINAL txn");
      assert.equal(rows[`livingEconomyDepositsV2${SEP}d0`] === undefined, finalLanded, "the delete is in the FINAL txn");
      assert.equal(JSON.parse(rows.livingEconomyStorageV2).stamp, finalLanded ? "final" : "old", "the manifest (LAST) is in the FINAL txn");
      assert.equal(JSON.parse(rows.livingEconomyStorageV2).jobsCount, 6, "update-only chunks never change a count");
      assert.equal(Boolean(rows[`livingUniverseActorsV2${SEP}424242`]), finalLanded, "the added numeric actor id is in the FINAL txn");
    } finally { cleanup(root); }
  });
}

test("R1-crash control: no kill -> every job new, the add/delete/manifest/flight landed, integrity ok", () => {
  const { result, dbPath, root } = run(null);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /DONE \{"durable":true\}/);
    const { integrity, rows } = stateOf(dbPath);
    assert.equal(integrity, "ok");
    for (let i = 0; i < 6; i += 1) assert.equal(JSON.parse(rows[`livingEconomyJobsV2${SEP}j${i}`]).indicator, i + 100);
    assert.ok(rows[`livingEconomyDepositsV2${SEP}dSecretFc`]);
    assert.ok(rows[`livingUniverseActorsV2${SEP}424242`]);
    assert.equal(rows[`livingEconomyDepositsV2${SEP}d0`], undefined);
    assert.equal(JSON.parse(rows.livingEconomyStorageV2).stamp, "final");
  } finally { cleanup(root); }
});
