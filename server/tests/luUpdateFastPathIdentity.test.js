"use strict";

// F4 (update fast path): ensureIdentity skips its before/after world audit pair when the identity already exists.
// Red rows (e) missing identity -> written + audited; (i) present identity -> zero audits, invalid identity still refused.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const audit = require("../../tools/lu-update/continuityAudit");
const upgrade = require("../../tools/lu-update/worldUpgrade");
const { acquireStoreFence } = require("../../tools/lu-update/storeFence");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fastid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "world.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE player (id PRIMARY KEY,balance); INSERT INTO player VALUES ('player',42)");
  db.close();
  const sql = (text, readOnly = false) => { const c = new DatabaseSync(file, { readOnly }); try { return c.prepare(text).all(); } finally { c.close(); } };
  const exec = text => { const c = new DatabaseSync(file); try { c.exec(text); } finally { c.close(); } };
  return { file, sql, exec };
}
function countCaptures(run) {
  const real = audit.captureDatabase;
  let calls = 0;
  audit.captureDatabase = (...args) => { calls += 1; return real(...args); };
  try { const value = run(); return { calls, value }; } finally { audit.captureDatabase = real; }
}

test("(e) missing identity is written and still audited before and after", t => {
  const f = fixture(t);
  const lease = acquireStoreFence(f.file);
  assert.equal(lease.ok, true);
  try {
    const { calls, value } = countCaptures(() => upgrade.ensureIdentity(f.file, lease));
    assert.equal(calls, 2);
    assert.match(value, /^[0-9a-f]{8}-/);
    assert.deepEqual(f.sql("SELECT world_id FROM _lu_world_identity", true).map(r => r.world_id), [value]);
  } finally { lease.release(); }
});

test("(i) present identity returns it with zero world audits and unchanged protected rows", t => {
  const f = fixture(t);
  const lease = acquireStoreFence(f.file);
  assert.equal(lease.ok, true);
  try {
    const id = upgrade.ensureIdentity(f.file, lease);
    const before = f.sql("SELECT * FROM player", true), identityBefore = f.sql("SELECT * FROM _lu_world_identity", true);
    const { calls, value } = countCaptures(() => upgrade.ensureIdentity(f.file, lease));
    assert.equal(calls, 0);
    assert.equal(value, id);
    assert.deepEqual(f.sql("SELECT * FROM player", true), before);
    assert.deepEqual(f.sql("SELECT * FROM _lu_world_identity", true), identityBefore);
    // The transaction is closed: another connection can write at once.
    f.exec("INSERT INTO player VALUES ('other',1)");
  } finally { lease.release(); }
});

for (const [label, mutate] of [
  ["bad world id", "UPDATE _lu_world_identity SET world_id='not-a-uuid'"],
  ["second row", "INSERT INTO _lu_world_identity VALUES (2,'11111111-1111-1111-1111-111111111111','x')"],
]) test(`(i) invalid identity (${label}) is still refused with no change`, t => {
  const f = fixture(t);
  const lease = acquireStoreFence(f.file);
  try {
    upgrade.ensureIdentity(f.file, lease);
    f.exec("DROP TABLE _lu_world_identity; CREATE TABLE _lu_world_identity (id INTEGER PRIMARY KEY,world_id TEXT NOT NULL,created_at TEXT NOT NULL); INSERT INTO _lu_world_identity VALUES (1,'22222222-2222-2222-2222-222222222222','x')");
    f.exec(mutate);
    const raw = f.sql("SELECT * FROM _lu_world_identity", true);
    assert.throws(() => upgrade.ensureIdentity(f.file, lease), { code: "LU_WORLD_IDENTITY_INVALID" });
    assert.deepEqual(f.sql("SELECT * FROM _lu_world_identity", true), raw);
  } finally { lease.release(); }
});
