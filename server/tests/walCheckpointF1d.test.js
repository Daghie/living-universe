"use strict";

// F1d (G1-B5 diag): the background checkpointer folds the TAIL of a log that is already past its threshold, so the WAL can restart.
//  r5 a real worker, a log past the threshold, then a small tail (below the threshold) written and left idle for several polls:
//     the tail is folded (checkpointed == log) and the next write restarts the log (RED on the F1c tip: the tail stays unfolded, the log only grows)
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { createWalCheckpointer } = require("../src/gameStore/walCheckpoint");

async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await delay(20); }
  return check();
}

test("r5: the poll's fold decision (pin): W73's tail-paced rule by default, F1d's total-log rule on the EVEJS_WAL_FOLD_PACE=0 rollback", () => {
  // F1d (G1-B5) must survive W73: whenever the log is past the threshold, a small unfolded tail is folded once it has been quiet, so the next
  // write can RESTART the log (r5c below is the behaviour). W73 bounds a fold by the unfolded tail and adds the quiet gate; the rollback flag
  // restores the exact F1d/F-CU decision lines. A real-WAL row cannot pin the gate deterministically (it needs a fold that overlaps the next
  // batch), so the decision lines are pinned like the other poll/wiring pins.
  const src = fs.readFileSync(path.join(__dirname, "../src/gameStore/walCheckpoint.worker.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /if \(tailFrames < TAIL_PAGES && !\(Number\(pending\.log\) >= workerData\.thresholdPages && quiet\) && sinceFold < workerData\.maxIntervalMs\) return;/,
    "W73: fold at the unfolded-tail trigger, at the quiet tail while the log is past the threshold, or after the max interval");
  assert.match(src, /const quiet = now - tailSteadyAt >= FOLD_QUIET_MS;/, "quiet = the unfolded tail changed no frame for FOLD_QUIET_MS");
  assert.match(src, /\} else if \(pending\.log < workerData\.thresholdPages && sinceFold < workerData\.maxIntervalMs\) return;/,
    "EVEJS_WAL_FOLD_PACE=0 keeps the F1d total-log rule exactly");
  assert.doesNotMatch(src, /pending\.log - pending\.checkpointed < workerData\.thresholdPages/, "the old unfolded-tail-only trigger is gone");
});

test("r5b: a real worker folds a burst past the threshold and the next write restarts the log (integration sanity, holds on both rules)", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-f1d-"));
  const file = path.join(root, "w.sqlite");
  const db = new Database(file);
  db.pragma("page_size = 512");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY, v BLOB)");
  const THRESHOLD = 400;
  const checkpointer = createWalCheckpointer(db, file, { enabled: true, intervalMs: 50, thresholdPages: THRESHOLD, maxIntervalMs: 3_600_000, warn: () => {}, info: () => {} });
  t.after(async () => { await checkpointer.close(); try { db.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  assert.ok(await until(() => checkpointer.getStatus().mode === "worker", 20000), "the background worker is adopted");
  const insert = db.prepare("INSERT INTO d(v) VALUES (?)");
  const state = () => db.pragma("wal_checkpoint(NOOP)")[0];
  const blob = Buffer.alloc(40_000, 3);
  for (let i = 0; i < 7; i += 1) insert.run(blob);
  const burstLog = Number(state().log);
  assert.ok(burstLog >= THRESHOLD, `the burst took the log to ${burstLog}`);
  assert.ok(await until(() => Number(state().checkpointed) >= Number(state().log), 10000), "the burst is folded");
  insert.run(blob);
  assert.ok(Number(state().log) < burstLog, `the log did not restart: ${burstLog} -> ${state().log}`);
});

test("r5c: with a reader blocking the restart, a tail below the threshold is still folded once the log is past it (behaviour)", { timeout: 60000 }, async t => {
  // A reader holding a WAL read-mark makes the "next write restarts a fully folded log" shortcut impossible, so the state that G1-B5 produced
  // (log past the threshold, small unfolded tail) is built deterministically: new rule folds the tail, the old unfolded-tail rule never does.
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-f1d-"));
  const file = path.join(root, "w.sqlite");
  const db = new Database(file);
  db.pragma("page_size = 512");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY, v BLOB)");
  const THRESHOLD = 400;
  const checkpointer = createWalCheckpointer(db, file, { enabled: true, intervalMs: 50, thresholdPages: THRESHOLD, maxIntervalMs: 3_600_000, warn: () => {}, info: () => {} });
  let reader = null;
  t.after(async () => { try { reader?.close(); } catch (_) {} await checkpointer.close(); try { db.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  assert.ok(await until(() => checkpointer.getStatus().mode === "worker", 20000), "the background worker is adopted");
  const insert = db.prepare("INSERT INTO d(v) VALUES (?)");
  const state = () => db.pragma("wal_checkpoint(NOOP)")[0];
  for (let i = 0; i < 7; i += 1) insert.run(Buffer.alloc(40_000, 3)); // ~560 frames
  reader = new Database(file);
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM d").get(); // read-mark on the burst's last frame
  assert.ok(await until(() => Number(state().checkpointed) >= Number(state().log), 10000), "the burst is folded (the reader pins only the last frame)");
  const burstLog = Number(state().log);
  assert.ok(burstLog >= THRESHOLD, `the burst took the log to ${burstLog}`);
  insert.run(Buffer.alloc(4_000, 5)); // ~10 frames: cannot restart the log while the reader holds a mark
  const tail = state();
  assert.ok(Number(tail.log) > burstLog && Number(tail.log) - Number(tail.checkpointed) > 0 && Number(tail.log) - Number(tail.checkpointed) < THRESHOLD,
    `a small tail: log ${tail.log}, checkpointed ${tail.checkpointed}, burst ${burstLog}`);
  reader.exec("COMMIT");
  reader.close(); reader = null;
  const folded = await until(() => Number(state().checkpointed) >= Number(state().log), 3000);
  const now = state();
  assert.ok(folded, `the tail below the threshold was not folded while the log is past it: log ${now.log}, checkpointed ${now.checkpointed}`);
});
