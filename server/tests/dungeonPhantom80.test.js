"use strict";

// go1q 80: the dungeon phantom-success window (Opus F3 design review, 6 Dec, item
// "Dungeon :900-909"). A durable dungeon save whose sync fence times out is a
// PENDING write, not a failed one: the batch stays queued in the persistence worker
// and commits later (gameStore/index.js:3606-3618). The old service replied by
// writing the previous rows back in a second batch and fencing it again, so
//   - the caller waited one more full fence (up to 10 s freeze), and
//   - a crash between the forward batch and the rollback batch left the value the
//     caller was told was rolled back on disk (phantom success).
// The fix skips the disk rollback on a timed-out fence: the attempted value stays
// (the store's copy already holds it; the service cache is dropped and rebuilt from
// that copy by the next write), and there is no second fence. These rows drive a
// real persistence worker on a scratch store:
//   R1        timeout under a real held train, then a second durable write that
//             touches only B; a restart must read A = the attempted rev. RED on base
//             (A reads rev 0: the rollback landed), GREEN on head.
//   R2        J1's FIRST duration: one fence deadline (< 7 s) on head; base spends
//             the second fence (~10 s). RED on base.
//   R1-crash  SIGKILL right after the timed-out batch commits: exactly one consistent
//             instance state on disk (the queued batch's value), never a mix.
//   mutant    "drop in-flight batch on timeout": the same R1 assertion must go red
//             (A reads rev 0) - the green row is not vacuous.
//   R3        a NON-timeout fence failure (the table flush held) is unchanged: the
//             previous rows are still written back and fenced, and land.
//
// The held train is real: EVEJS_TEST_DIRECT_HOLD blocks the worker inside the
// items batch's transaction for longer than the fence deadline, so the dungeon
// fence genuinely times out. Kill points are the store's attested test hooks.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

const fixture = path.join(__dirname, "fixtures/go1q80DungeonPhantomChild.js");
const DB = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const TABLE = "dungeonRuntimeState";
const SEP = "\u001f";
const A = 900001;
const B = 900002;
const HOLD_MS = 11_000; // > the 5 s fence deadline, so the first fence times out

function resetStore() {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${DB}${suffix}`, { force: true });
}

function child(phase, extraEnv = {}) {
  return spawnSync(process.execPath, ["--max-old-space-size=512", fixture, phase], {
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
}

function lineOf(result, tag) {
  const match = String(result.stdout || "").split(/\r?\n/).filter(line => line.startsWith(`${tag} `));
  assert.equal(match.length, 1, `${tag} line: ${match.length}\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(match[0].slice(tag.length + 1));
}

function revOf(instance) {
  const marker = instance && instance.spawnState && instance.spawnState.go1q80;
  return marker && Number.isFinite(Number(marker.rev)) ? Number(marker.rev) : null;
}

// What a restarted process sees on disk: the store file read fresh.
function persisted() {
  const db = new Database(DB, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const rows = Object.fromEntries(db.prepare(`SELECT key, json FROM "${TABLE}"`).all().map(row => [row.key, row.json]));
    const instanceRow = id => {
      const row = rows[`instancesByID${SEP}${id}`];
      return row === undefined ? null : JSON.parse(row);
    };
    return {
      integrity,
      a: instanceRow(A),
      b: instanceRow(B),
      instances: Object.keys(rows).filter(key => key.startsWith(`instancesByID${SEP}`)).length,
    };
  } finally {
    db.close();
  }
}

function seed() {
  const result = child("seed");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const seeded = lineOf(result, "SEED");
  assert.equal(seeded.success, true, JSON.stringify(seeded));
}

test("R1+R2: timeout under a real held train is not rolled back; the next flush touches only B; restart reads A", () => {
  resetStore();
  seed();

  const result = child("save", {
    EVEJS_TEST_DIRECT_HOLD: `in-txn:items:${HOLD_MS}`,
    GO1Q80_TRAIN: "1",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const first = lineOf(result, "FIRST");
  const second = lineOf(result, "SECOND");
  assert.equal(first.success, false, JSON.stringify(first));
  assert.equal(first.durable, false);
  assert.match(String(first.errorMsg), /^FLUSH_(ERROR|PENDING)$/);
  assert.deepEqual(first.rollback, { success: true, durable: false, skipped: true, reason: "timedOut" },
    `the timeout branch skips the disk rollback and says so: ${JSON.stringify(first)}`);
  // R2: one fence deadline, not two (base spends the rollback's second fence).
  assert.ok(first.ms >= 4_000 && first.ms < 7_000, `R2: one fence deadline, got ${first.ms} ms`);

  assert.equal(second.success, true, JSON.stringify(second));
  assert.equal(second.durable, true);
  assert.equal(lineOf(result, "MEMORY").a, 1, "the service state re-read the store, not the old rows");

  const disk = persisted();
  assert.equal(disk.integrity, "ok");
  assert.equal(disk.instances, 2, "exactly one row per instance");
  assert.equal(revOf(disk.a), 1, "A keeps the attempted value: no rollback batch lands");
  assert.equal(revOf(disk.b), 1, "the second flush wrote B");

  // A fresh process over the same store reads the same single state.
  const restart = child("read");
  assert.equal(restart.status, 0, `${restart.stdout}\n${restart.stderr}`);
  const read = lineOf(restart, "READ");
  assert.equal(read.a, 1, "restart reads A correctly");
  assert.equal(read.b, 1);
  console.log(`EVID R1 ${JSON.stringify({
    first: { success: first.success, errorMsg: first.errorMsg, rollback: first.rollback, ms: first.ms },
    second: { success: second.success, durable: second.durable },
    memoryA: lineOf(result, "MEMORY").a,
    disk: { integrity: disk.integrity, instances: disk.instances, a: revOf(disk.a), b: revOf(disk.b) },
    restart: { a: read.a, b: read.b },
  })}`);
});

test("R1-crash: SIGKILL right after the timed-out batch commits leaves one consistent state", () => {
  resetStore();
  seed();

  const result = child("save", {
    EVEJS_TEST_DIRECT_HOLD: `in-txn:items:${HOLD_MS}`,
    GO1Q80_TRAIN: "1",
    EVEJS_TEST_DIRECT_KILL: `after-commit:${TABLE}`,
  });
  assert.equal(result.signal, "SIGKILL", `the crash must hit the worker\n${result.stdout}\n${result.stderr}`);
  assert.equal(lineOf(result, "FIRST").success, false, "the fence timed out before the crash");

  const disk = persisted();
  assert.equal(disk.integrity, "ok");
  assert.equal(disk.instances, 2);
  assert.equal(revOf(disk.a), 1, "the committed batch is the whole A state (old base also reads 1 here: this crash is the phantom window, the row above is the bite)");
  assert.equal(revOf(disk.b), 0, "the later B flush never ran");

  const restart = child("read");
  assert.equal(restart.status, 0, `${restart.stdout}\n${restart.stderr}`);
  assert.equal(lineOf(restart, "READ").a, 1);
  console.log(`EVID R1-crash ${JSON.stringify({
    signal: result.signal,
    firstMs: lineOf(result, "FIRST").ms,
    disk: { integrity: disk.integrity, instances: disk.instances, a: revOf(disk.a), b: revOf(disk.b) },
    restartA: lineOf(restart, "READ").a,
  })}`);
});

test("mutant 'drop in-flight batch on timeout': the R1 rev-1 assertion goes red", () => {
  resetStore();
  seed();

  const result = child("save", { EVEJS_TEST_DIRECT_KILL: `in-txn:${TABLE}` });
  assert.equal(result.signal, "SIGKILL", `the drop must hit the worker txn\n${result.stdout}\n${result.stderr}`);
  const disk = persisted();
  assert.equal(revOf(disk.a), 0, "a dropped in-flight batch leaves the old rev: the R1 A=1 assertion would fail");
  assert.throws(() => assert.equal(revOf(disk.a), 1), "the row is not vacuous: dropping the batch turns it red");
  console.log(`EVID mutant ${JSON.stringify({ signal: result.signal, diskA: revOf(disk.a), wouldFail: "A=1" })}`);
});

test("R3: a non-timeout fence failure still writes the previous rows back and fences them", () => {
  resetStore();
  seed();

  const result = child("save", { GO1Q80_HOLD_FLUSH: "1" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const first = lineOf(result, "FIRST");
  assert.equal(first.success, false);
  assert.equal(first.errorMsg, "TABLE_FLUSH_HELD", "a non-timeout failure, not the timeout branch");
  assert.notEqual(first.rollback && first.rollback.skipped, true, "the rollback ran (no skipped marker)");
  assert.ok(first.rollback && Array.isArray(first.rollback.errors) && first.rollback.errors.includes("flush:TABLE_FLUSH_HELD"),
    `the rollback flush was attempted and answered held: ${JSON.stringify(first.rollback)}`);

  const second = lineOf(result, "SECOND");
  assert.equal(second.success, true, JSON.stringify(second));
  const disk = persisted();
  assert.equal(disk.integrity, "ok");
  assert.equal(revOf(disk.a), 0, "the failed write does not land: the rollback rows were staged and committed");
  assert.equal(revOf(disk.b), 1);
  console.log(`EVID R3 ${JSON.stringify({
    errorMsg: first.errorMsg, rollback: first.rollback, diskA: revOf(disk.a), diskB: revOf(disk.b),
  })}`);
});
