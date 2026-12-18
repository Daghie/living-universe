"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { acquireStoreFence } = require("../../tools/lu-update/storeFence");
const backup = require("../../tools/lu-update/backup");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fence-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "world.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE player (id PRIMARY KEY,balance); INSERT INTO player VALUES ('player',42); CREATE TABLE corp (id PRIMARY KEY,progress); INSERT INTO corp VALUES ('npc-corp','busy');");
  db.close();
  let clock = 1000;
  const now = () => clock;
  const lease = (options = {}) => acquireStoreFence(file, { now, leaseMs: 100, ...options });
  const change = (sql) => { const c = new DatabaseSync(file); try { c.exec(sql); } finally { c.close(); } };
  const read = () => { const c = new DatabaseSync(file, { readOnly: true }); try { return c.prepare("SELECT * FROM _persistence_owners ORDER BY owner_role").all(); } finally { c.close(); } };
  return { file, lease, change, read, now, at: value => { clock = value; } };
}

test("world and market share an exclusive maintenance contract without changing business rows", t => {
  const f = fixture(t);
  const owner = f.lease();
  assert.equal(owner.ok, true);
  assert.equal(owner.protocol, 1);
  assert.equal(owner.epoch, 1);
  assert.equal(owner.assertHeld(), true);
  assert.equal(f.lease({ ownerRole: "market", exclusive: false }).refusals[0].code, "LEASE_ACTIVE");
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT balance FROM player").get().balance, 42);
    assert.equal(db.prepare("SELECT progress FROM corp").get().progress, "busy");
  } finally { db.close(); }
  assert.equal(owner.release(), 1);
  assert.equal(owner.release(), 0);
  assert.throws(() => owner.renew(), { code: "LEASE_LOST" });
});

test("a writer that has acquired its lease but not opened a port blocks maintenance", t => {
  const f = fixture(t);
  const writer = f.lease({ ownerRole: "market", exclusive: false });
  assert.equal(writer.ok, true);
  const refused = f.lease();
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals[0].details.leases[0].owner_role, "market");
  writer.release();
  const maintenance = f.lease();
  assert.equal(maintenance.ok, true);
  maintenance.release();
});

for (const mutation of [
  "UPDATE _persistence_owners SET epoch=epoch+1",
  "UPDATE _persistence_owners SET instance_id='different'",
  "UPDATE _persistence_owners SET active=0",
  "UPDATE _persistence_owners SET exclusive=0",
  "DELETE FROM _persistence_owners",
]) {
  test(`a changed owner cannot be renewed: ${mutation}`, t => {
    const f = fixture(t);
    const owner = f.lease();
    f.change(mutation);
    assert.throws(() => owner.renew(), { code: "LEASE_LOST" });
    assert.throws(() => owner.assertHeld(), { code: "LEASE_LOST" });
    owner.release();
  });
}

test("an expired lease is not resurrected; a new epoch fences the old process token", t => {
  const f = fixture(t);
  const old = f.lease();
  f.at(1101);
  assert.throws(() => old.renew(), { code: "LEASE_LOST" });
  const next = f.lease();
  assert.equal(next.epoch, old.epoch + 1);
  assert.notEqual(next.instanceId, old.instanceId);
  assert.equal(old.release(), 0, "old release cannot clear the replacement");
  assert.equal(next.assertHeld(), true);
  next.release();
});

test("renewal refuses another live owner even if its own token still exists", t => {
  const f = fixture(t);
  const owner = f.lease();
  f.change("INSERT INTO _persistence_owners VALUES ('scheduler',1,'other',1,0,2000,'before',NULL)");
  assert.throws(() => owner.renew(), { code: "LEASE_LOST" });
  assert.equal(f.read().find(row => row.owner_role === "maintenance").lease_expires_at, 1100);
  owner.release();
});

test("a synchronous migration can refresh after expiry only inside its established write transaction", t => {
  const f = fixture(t);
  const owner = f.lease();
  const db = new DatabaseSync(f.file);
  try {
    assert.throws(() => owner.renewInTransaction(db), { code: "LEASE_LOST" });
    db.exec("BEGIN IMMEDIATE");
    owner.renewInTransaction(db);
    db.exec("UPDATE corp SET progress='migrated'");
    f.at(1200);
    assert.throws(() => owner.renewInTransaction(db), { code: "LEASE_LOST" });
    owner.renewInTransaction(db, { allowExpiredWhileLocked: true });
    db.exec("COMMIT");
  } finally { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
  assert.equal(owner.assertHeld(), true);
  owner.release();
});

test("expiry before acquiring the write transaction never supplies a renewal proof", t => {
  const f = fixture(t);
  const owner = f.lease();
  f.at(1200);
  const db = new DatabaseSync(f.file);
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => owner.renewInTransaction(db, { allowExpiredWhileLocked: true }), { code: "LEASE_LOST" });
    db.exec("ROLLBACK");
  } finally { db.close(); }
  owner.release();
});

test("a committed transaction cannot leave a renewal proof on a reused connection", t => {
  const f = fixture(t);
  const owner = f.lease();
  const db = new DatabaseSync(f.file);
  try {
    db.exec("BEGIN IMMEDIATE");
    owner.renewInTransaction(db);
    db.exec("COMMIT");
    f.at(1200);
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => owner.renewInTransaction(db, { allowExpiredWhileLocked: true }), { code: "LEASE_LOST" });
    db.exec("ROLLBACK");
  } finally { db.close(); }
  owner.release();
});

test("the existing backup lease API exposes ownership assertions and transactional renewal", t => {
  const f = fixture(t);
  const lease = backup.acquireMaintenanceLease(f.file, { now: f.now, leaseMs: 100 });
  assert.equal(lease.ok, true);
  assert.equal(lease.ownerRole, "maintenance");
  assert.equal(lease.worldFile, f.file);
  assert.equal(typeof lease.renewInTransaction, "function");
  assert.equal(lease.assertHeld(), true);
  lease.release();
});

test("the held Market transaction checks the original file and live owner without writing a journal", t => {
  const f = fixture(t);
  const owner = f.lease();
  const duplicate = path.join(path.dirname(f.file), "duplicate.sqlite");
  fs.copyFileSync(f.file, duplicate);
  const wrong = new DatabaseSync(duplicate);
  const right = new DatabaseSync(f.file);
  try {
    wrong.exec("BEGIN IMMEDIATE");
    assert.throws(() => owner.assertHeldInTransaction(wrong), /another database/);
    assert.throws(() => owner.assertHeldInTransaction(right), /active transaction/);
    right.exec("BEGIN IMMEDIATE");
    assert.equal(owner.assertHeldInTransaction(right), true);
    assert.equal(fs.existsSync(f.file + "-journal"), false);
    f.at(1100);
    assert.throws(() => owner.assertHeldInTransaction(right), /lease expired/);
    assert.equal(right.isTransaction, true);
  } finally {
    wrong.close();
    right.close();
    owner.release();
  }
});
