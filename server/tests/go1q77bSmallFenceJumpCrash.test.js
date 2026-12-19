"use strict";

// F3 R4 (go1q 77b, 7 Dec 2026): SIGKILL around a JUMPED player-mining fence - after the npc chunk before the boundary, and
// right after the jumped fence's own commit, before its ack. Then open what is on disk: the store loads (integrity ok), every
// npc row is WHOLE (old or new), the train's final txn never lands when the fence failed the crash, and the intent row is on
// disk EXACTLY ONCE iff the jump committed (the X2/18.4 crash-prefix class the per-table proof allows; F1's pending-intent
// reconcile is the same input and is proven once by miningCargoCommitTimeout's "SIGKILL after the late commit" row).
// RED on an earlier dev build: no fence jumps, so `after-jump:miningCargoCommits` never fires and the intent is never inside the train.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/smallFenceJumpCrashWorker.js");
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const CARGO = "miningCargoCommits";
const INTENT = "player:9000001:9000002";

function run(kill) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-f3w2crash-"));
  const dbPath = path.join(root, "f3w2.sqlite");
  const env = { ...process.env, F3_CRASH_DB: dbPath, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_GAMESTORE_OWNER_ROLE: "world",
    EVEJS_DIRECT_WRITER_GAP_MS: "0", EVEJS_DIRECT_CHUNK_MAX_BYTES: "350000" };
  if (kill) env.EVEJS_TEST_DIRECT_KILL = kill; else delete env.EVEJS_TEST_DIRECT_KILL;
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", fixture], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  return { result, dbPath, root };
}
function stateOf(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const npc = Object.fromEntries(db.prepare(`SELECT key, json FROM "${NPC}"`).all().map(r => [r.key, r.json]));
    const intents = db.prepare(`SELECT key, json FROM "${CARGO}" WHERE key = ?`).all(INTENT);
    return { integrity, npc, intents };
  } finally { db.close(); }
}
const cleanup = root => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

// kill point -> is the jumped intent on disk? The fence is queued before the first boundary and jumps there, so chunk 1 was the
// last transaction before it and chunk 2 is the first after it.
const KILLS = [
  ["after-chunk-1:npcRuntimeState", false, "chunk 1 committed, the boundary's jump has not run yet"],
  ["after-chunk-2:npcRuntimeState", true, "after the jump and the chunk that followed it"],
  ["after-jump:miningCargoCommits", true, "right after the jumped fence committed, before its ack"],
  ["after-chunk-4:npcRuntimeState", true, "deep into the train after the jumped fence"],
  ["after-chunk-5:npcRuntimeState", true, "the last chunk before the final txn"],
];
for (const [kill, intentExpected, why] of KILLS) {
  test(`R4 crash ${kill}: store loads, npc rows whole, intent ${intentExpected ? "" : "not "}on disk exactly once (${why})`, () => {
    const { result, dbPath, root } = run(kill);
    try {
      assert.equal(result.error, undefined, String(result.error));
      assert.ok(stoppedByHardKill(result, "TRAIN+FENCE-SUBMITTED"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
      assert.ok(!/DONE/.test(result.stdout), "the waiter never saw the fence finish");
      const { integrity, npc, intents } = stateOf(dbPath);
      assert.equal(integrity, "ok", "the store loads after the crash");
      assert.equal(intents.length, intentExpected ? 1 : 0, `the intent row is on disk ${intentExpected ? "exactly once" : "not at all"} (${why})`);
      if (intentExpected) assert.equal(JSON.parse(intents[0].json).status, "pending", "the jumped fence left the intent pending (F1's reconcile input)");
      let fresh = 0;
      for (let i = 0; i < 6; i += 1) {
        const row = JSON.parse(npc[`livingEconomyJobsV2${SEP}j${i}`]);   // parses: whole
        assert.equal(row.jobID, `j${i}`);
        const oldRow = row.indicator === i && row.pad === "o";
        const newRow = row.indicator === i + 100 && row.pad === "x".repeat(300000);
        assert.ok(oldRow || newRow, `job ${i} is whole old or whole new (${row.indicator}, ${row.pad.length})`);
        if (newRow) fresh += 1;
      }
      assert.ok(fresh >= 1 && fresh <= 6, `committed chunks: ${fresh}`);
      assert.equal(JSON.parse(npc.livingEconomyStorageV2).stamp, "old", "the final txn never lands when the process dies mid-train");
    } finally { cleanup(root); }
  });
}

test("R4 crash control: no kill -> the fence jumps, the train finishes, and both are durable", () => {
  const { result, dbPath, root } = run(null);
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /DONE \{"fence":true,"train":true\}/);
    const { integrity, npc, intents } = stateOf(dbPath);
    assert.equal(integrity, "ok");
    assert.equal(intents.length, 1, "the intent landed once");
    for (let i = 0; i < 6; i += 1) assert.equal(JSON.parse(npc[`livingEconomyJobsV2${SEP}j${i}`]).indicator, i + 100, `job ${i} new`);
    assert.equal(JSON.parse(npc.livingEconomyStorageV2).stamp, "final");
  } finally { cleanup(root); }
});
