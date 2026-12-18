"use strict";
// F4 review row (Opus): the identity early-out sits AFTER the lease renewal, so a stale, released or stolen lease is still refused.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const upgrade = require("../../tools/lu-update/worldUpgrade");
const { acquireStoreFence } = require("../../tools/lu-update/storeFence");
function world(t) {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "rvf4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "w.sqlite");
  const db = new DatabaseSync(file); db.exec("CREATE TABLE player (id PRIMARY KEY,b); INSERT INTO player VALUES ('p',1)"); db.close();
  return file;
}
const rows = (file, q) => { const c = new DatabaseSync(file, { readOnly: true }); try { return c.prepare(q).all(); } finally { c.close(); } };
for (const kind of ["expired", "released", "stolen"]) test(`fast path refuses a ${kind} lease`, t => {
  const file = world(t);
  let clock = Date.now();
  const lease = acquireStoreFence(file, { now: () => clock, leaseMs: 60000 });
  assert.equal(lease.ok, true);
  const id = upgrade.ensureIdentity(file, lease);
  assert.match(id, /^[0-9a-f-]{36}$/);
  const owners = rows(file, "SELECT * FROM _persistence_owners");
  if (kind === "expired") clock += 120000;
  if (kind === "released") lease.release();
  if (kind === "stolen") { const c = new DatabaseSync(file); c.exec("UPDATE _persistence_owners SET instance_id='other'"); c.close(); }
  const ownersMid = rows(file, "SELECT * FROM _persistence_owners");
  assert.throws(() => upgrade.ensureIdentity(file, lease));
  assert.deepEqual(rows(file, "SELECT * FROM _persistence_owners"), ownersMid);
  assert.ok(owners.length === 1);
  if (kind !== "released") try { lease.release(); } catch {}
});
