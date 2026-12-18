"use strict";

// F5' (update fast path): the final world continuity proof runs INSIDE the upgrade-challenge transaction.
// Red rows (k) one audit, challenge committed; (b) stray protected write before the challenge -> refused, nothing committed;
// (g) protected write inside the challenge transaction -> refused, rolled back.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const audit = require("../../tools/lu-update/continuityAudit");
const upgrade = require("../../tools/lu-update/worldUpgrade");
const { acquireStoreFence } = require("../../tools/lu-update/storeFence");

const PENDING = { nonce: "11111111-2222-4333-8444-555555555555", packageHash: "a".repeat(64), backupHash: "b".repeat(64), createdAt: "2026-12-15T00:00:00.000Z" };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fastch-"));
  const file = path.join(root, "world.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE player (id PRIMARY KEY,balance); INSERT INTO player VALUES ('player',42)");
  db.close();
  const sql = text => { const c = new DatabaseSync(file, { readOnly: true }); try { return c.prepare(text).all().map(r => ({ ...r })); } finally { c.close(); } };
  const exec = text => { const c = new DatabaseSync(file); try { c.exec(text); } finally { c.close(); } };
  const lease = acquireStoreFence(file);
  assert.equal(lease.ok, true);
  t.after(() => { try { lease.release(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const source = upgrade.capture(file, { lease });
  const hasChallenge = () => sql("SELECT name FROM sqlite_master WHERE name='_lu_world_upgrades'").length > 0 &&
    sql("SELECT nonce FROM _lu_world_upgrades").length > 0;
  return { file, lease, source, sql, exec, hasChallenge };
}
function countCaptures(run) {
  const real = audit.captureDatabase;
  let calls = 0;
  audit.captureDatabase = (...args) => { calls += 1; return real(...args); };
  try { run(); return calls; } finally { audit.captureDatabase = real; }
}
const prove = f => ({ source: f.source, populationProjection: false });

test("(k) challenge and final proof share one transaction with ONE world audit", t => {
  const f = fixture(t);
  const calls = countCaptures(() => upgrade.recordUpgradeChallenge({ dbPath: f.file, lease: f.lease, pending: PENDING, proveFrom: prove(f) }));
  assert.equal(calls, 1);
  assert.equal(f.hasChallenge(), true);
  assert.deepEqual(f.sql("SELECT * FROM player"), [{ id: "player", balance: 42 }]);
});

test("(b) a protected write between the source capture and the challenge is refused and nothing is committed", t => {
  const f = fixture(t);
  f.exec("UPDATE player SET balance=43");
  assert.throws(() => upgrade.recordUpgradeChallenge({ dbPath: f.file, lease: f.lease, pending: PENDING, proveFrom: prove(f) }),
    { code: "LU_WORLD_CONTINUITY_FAILED" });
  assert.equal(f.hasChallenge(), false);
  f.exec("INSERT INTO player VALUES ('free',1)"); // the transaction was rolled back and released
});

test("(g) a protected write made inside the challenge transaction is refused and rolled back", t => {
  const f = fixture(t);
  const lease = Object.create(f.lease);
  let calls = 0;
  lease.renewInTransaction = (db, options) => {
    f.lease.renewInTransaction(db, options);
    if (++calls === 2) db.exec("UPDATE player SET balance=999");
  };
  assert.throws(() => upgrade.recordUpgradeChallenge({ dbPath: f.file, lease, pending: PENDING, proveFrom: prove(f) }),
    { code: "LU_WORLD_CONTINUITY_FAILED" });
  assert.equal(f.hasChallenge(), false);
  assert.deepEqual(f.sql("SELECT balance FROM player"), [{ balance: 42 }]);
});

test("without proveFrom the old before/after pair still runs (fresh-world path)", t => {
  const f = fixture(t);
  const calls = countCaptures(() => upgrade.recordUpgradeChallenge({ dbPath: f.file, lease: f.lease, pending: PENDING }));
  assert.equal(calls, 2);
  assert.equal(f.hasChallenge(), true);
});
