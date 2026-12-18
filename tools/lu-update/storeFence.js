"use strict";

// The same owner rows fence the world and market. Only metadata is written here;
// a migration still needs its own transaction, validation and rollback backup.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PROTOCOL = 1;
const DEFAULT_LEASE_MS = 10 * 60 * 1000;
const OWNERS_DDL = `CREATE TABLE IF NOT EXISTS _persistence_owners (
  owner_role TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  instance_id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1)),
  lease_expires_at INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  released_at TEXT
)`;

function lost(message) {
  const error = new Error(`Store maintenance fence lost: ${message}`);
  error.code = "LEASE_LOST";
  return error;
}

function writable(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function transaction(db, run) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function acquireStoreFence(file, options = {}) {
  const ownerRole = options.ownerRole || "maintenance";
  const exclusive = options.exclusive !== false;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be a positive safe integer");
  if (typeof ownerRole !== "string" || !ownerRole) throw new TypeError("ownerRole must be nonempty");
  const now = options.now || Date.now;
  const label = options.label || "store";
  const instanceId = `lu-update:${process.pid}:${crypto.randomUUID()}`;
  let epoch;
  let identity;
  const db = writable(file);
  try {
    identity = fs.statSync(file, { bigint: true });
    const refusal = transaction(db, () => {
      db.exec(OWNERS_DDL);
      const at = now();
      const live = db.prepare("SELECT owner_role, instance_id, lease_expires_at, exclusive FROM _persistence_owners WHERE active = 1 AND lease_expires_at > ? ORDER BY owner_role").all(at);
      const blocking = live.filter(row => exclusive || row.exclusive === 1 || row.owner_role === ownerRole);
      if (blocking.length) {
        const waitMs = Math.max(...blocking.map(row => row.lease_expires_at - at));
        return { ok: false, refusals: [{ code: "LEASE_ACTIVE", nothingChanged: true,
          message: `The ${label} is in use (${blocking.map(row => row.owner_role).join(", ")} lease).`,
          next: `Stop every writer. If it already stopped, wait ${Math.ceil(waitMs / 1000)} seconds and try again.`,
          details: { leases: blocking, waitMs } }] };
      }
      const previous = db.prepare("SELECT epoch FROM _persistence_owners WHERE owner_role=?").get(ownerRole);
      epoch = previous ? previous.epoch + 1 : 1;
      db.prepare(`INSERT INTO _persistence_owners(owner_role,epoch,instance_id,active,exclusive,lease_expires_at,acquired_at,released_at)
        VALUES (?,?,?,1,?,?,?,NULL) ON CONFLICT(owner_role) DO UPDATE SET epoch=excluded.epoch,
        instance_id=excluded.instance_id,active=1,exclusive=excluded.exclusive,
        lease_expires_at=excluded.lease_expires_at,acquired_at=excluded.acquired_at,released_at=NULL`)
        .run(ownerRole, epoch, instanceId, exclusive ? 1 : 0, at + leaseMs, new Date(at).toISOString());
      return null;
    });
    if (refusal) return refusal;
  } finally { db.close(); }

  let released = false;
  const lockedProofs = new WeakMap();
  function verify(connection, at, allowExpired) {
    if (released) throw lost("already released");
    const row = connection.prepare("SELECT * FROM _persistence_owners WHERE owner_role=?").get(ownerRole);
    if (!row || row.instance_id !== instanceId || row.epoch !== epoch || row.active !== 1 || row.exclusive !== (exclusive ? 1 : 0)) {
      throw lost("owner token, epoch or active/exclusive state changed");
    }
    if (!allowExpired && row.lease_expires_at <= at) throw lost("lease expired");
    const other = connection.prepare("SELECT owner_role,exclusive FROM _persistence_owners WHERE owner_role<>? AND active=1 AND lease_expires_at>?").all(ownerRole, at);
    if (other.some(value => exclusive || value.exclusive === 1)) throw lost("a competing owner is active");
    return row;
  }
  function withConnection(run) {
    const connection = writable(file);
    try { return transaction(connection, () => run(connection)); } finally { connection.close(); }
  }
  function renewInTransaction(connection, { allowExpiredWhileLocked = false } = {}) {
    if (!connection.isTransaction) throw lost("renewInTransaction requires the caller's write transaction");
    // A savepoint disappears at COMMIT/ROLLBACK. Unlike a JS flag on a reused
    // connection, it proves the earlier renewal belongs to this transaction.
    const preceding = lockedProofs.get(connection);
    let uninterrupted = false;
    if (preceding) {
      try {
        connection.exec(`RELEASE SAVEPOINT ${preceding}`);
        connection.exec(`SAVEPOINT ${preceding}`);
        uninterrupted = true;
      }
      catch { lockedProofs.delete(connection); }
    }
    // Take/retain SQLite's writer lock before reading the clock and owner row.
    // A caller's deferred transaction therefore cannot renew using a stale
    // timestamp captured before it waited for a different writer.
    connection.prepare("UPDATE _persistence_owners SET epoch=epoch WHERE owner_role=? AND instance_id=? AND epoch=?")
      .run(ownerRole, instanceId, epoch);
    const at = now();
    // The caller must own BEGIN IMMEDIATE. An expired lease may be refreshed only
    // while that existing write lock kept every possible new owner out. Token,
    // epoch and competing-owner checks are never waived.
    const row = verify(connection, at, allowExpiredWhileLocked);
    if (allowExpiredWhileLocked && row.lease_expires_at <= at && !uninterrupted) {
      throw lost("no preceding unexpired renewal on this write transaction");
    }
    const result = connection.prepare("UPDATE _persistence_owners SET lease_expires_at=? WHERE owner_role=? AND instance_id=? AND epoch=? AND active=1 AND exclusive=?")
      .run(at + leaseMs, ownerRole, instanceId, epoch, exclusive ? 1 : 0);
    if (Number(result.changes) !== 1) throw lost("renewal updated no owner row");
    if (uninterrupted) connection.exec(`RELEASE SAVEPOINT ${preceding}`);
    const savepoint = `lu_fence_${crypto.randomBytes(12).toString("hex")}`;
    connection.exec(`SAVEPOINT ${savepoint}`);
    lockedProofs.set(connection, savepoint);
    return { instanceId, epoch, leaseExpiresAt: at + leaseMs };
  }
  return {
    ok: true, protocol: PROTOCOL, path: file, worldFile: file, instanceId, epoch, ownerRole, exclusive,
    assertHeld() { return withConnection(connection => { verify(connection, now(), false); return true; }); },
    assertHeldInTransaction(connection) {
      if (!connection.isTransaction) throw lost("an active transaction is required");
      const location = connection.location("main");
      if (!location || path.relative(fs.realpathSync.native(file), fs.realpathSync.native(location))) {
        throw lost("the transaction belongs to another database");
      }
      const current = fs.statSync(file, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw lost("the database file was replaced");
      verify(connection, now(), false);
      return true;
    },
    renew() { return withConnection(connection => renewInTransaction(connection)); },
    renewInTransaction,
    release() {
      if (released) return 0;
      const changes = withConnection(connection => Number(connection.prepare("UPDATE _persistence_owners SET active=0,lease_expires_at=0,released_at=? WHERE owner_role=? AND instance_id=? AND epoch=?")
        .run(new Date(now()).toISOString(), ownerRole, instanceId, epoch).changes));
      released = true;
      return changes;
    },
  };
}

module.exports = { PROTOCOL, OWNERS_DDL, DEFAULT_LEASE_MS, acquireStoreFence };
