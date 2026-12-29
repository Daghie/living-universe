"use strict";

// One preserving migration backend for LU's CLI and update adapters. No server
// services, ticks, launcher configuration or save reset is imported here.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const audit = require("./continuityAudit");
const contracts = require("./worldContract");
const levels = require("./worldLevel");

const IDENTITY_TABLE = "_lu_world_identity";
const IDENTITY_DDL = "CREATE TABLE _lu_world_identity (id INTEGER PRIMARY KEY CHECK(id=1),world_id TEXT NOT NULL,created_at TEXT NOT NULL)";
const UPGRADE_TABLE = "_lu_world_upgrades";
const UPGRADE_DDL = "CREATE TABLE IF NOT EXISTS _lu_world_upgrades (nonce TEXT PRIMARY KEY,package_hash TEXT NOT NULL,backup_hash TEXT NOT NULL,created_at TEXT NOT NULL)";
const BOOKKEEPING = ["_lu_world_level", "_lu_world_steps", "_lu_market_steps", IDENTITY_TABLE, UPGRADE_TABLE];

function fail(code, message, details) { return Object.assign(new Error(message), { code, details }); }
function exists(db, table) { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)); }

function populationProjection() {
  const population = require("./populationCompatibility");
  const codec = require("../../server/src/space/npc/ambientTraffic/livingUniverseStorage");
  return {
    id: "livingUniverseV6", table: codec.TABLE_NAME,
    ownsRow(row) { return population.MUTABLE_ROW_ROOTS.includes(row.key) || population.MUTABLE_ROW_PREFIXES.some(prefix => row.key.startsWith(prefix)); },
    *records(db) {
      const value = population.readPopulationSnapshot({ db });
      if (!value.ok) throw fail(value.code, value.reason);
      yield { key: "complete-decoded-state-and-opaque-fields", value: value.preservationHash };
    },
  };
}

// keeper (storeFence.keepFences) keeps every lock of the run alive from inside the read, which no timer can do; it
// throws when one was really lost, and that ends the read. teller (progress.createTeller) says how far the read is.
// leaseOf: the owner row was written under this instance (a copy of a leased store carries its source's row).
function capture(fileOrDb, { lease, leaseOf = lease, populationProjection: project = false, exactRows = false, keeper = null, teller = null, like = null } = {}) {
  const owned = typeof fileOrDb === "string";
  const read = () => audit.captureDatabase(fileOrDb, {
    ...(leaseOf ? { maintenanceLease: { ownerRole: "maintenance", instanceId: leaseOf.instanceId } } : {}),
    logicalProjections: project ? [populationProjection()] : [], exactRows,
    onRead(rows) {
      // An open transaction of ours holds the store's write lock: its own lease is renewed there, before COMMIT.
      if (keeper) keeper.tick(owned ? null : lease);
      if (teller) { teller.rows(rows, like?.stats.rows); teller.tick(); }
    },
  });
  return owned && keeper && lease ? keeper.whileReading(lease, fileOrDb, read) : read();
}

// The whole proof in its fast form is right as long as no step may write a protected row in another form.
function exactFor(steps) { return !steps.some(step => (step.preservation || []).length); }

function prove(before, after, { projections = [] } = {}) {
  const result = audit.compareDatabaseSnapshots(before, after, {
    bookkeepingTables: BOOKKEEPING, logicalProjections: projections,
  });
  if (!result.ok) throw fail("LU_WORLD_CONTINUITY_FAILED", "The migration changed protected saved-world data; its transaction was refused.", result.differences);
  return result;
}

function identity(db) {
  if (!exists(db, IDENTITY_TABLE)) return null;
  const rows = db.prepare(`SELECT id,world_id,created_at FROM ${IDENTITY_TABLE}`).all();
  if (rows.length !== 1 || rows[0].id !== 1 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(rows[0].world_id)) {
    throw fail("LU_WORLD_IDENTITY_INVALID", "The saved world's identity is invalid; it cannot be replaced.");
  }
  return rows[0].world_id;
}

function ensureIdentity(dbPath, lease, onProgress = () => {}, { proveLater = false, keeper = null } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA temp_store=FILE; BEGIN IMMEDIATE");
    if (lease) lease.renewInTransaction(db);
    onProgress();
    let value = identity(db);
    // Identity already present (validated above): the only write was the lease renewal, whose fields the audit
    // normalizes away, so the before/after audit pair would compare the transaction with itself. The real
    // continuity proofs (source capture vs. final capture under the same lease) still cover this world.
    if (value) { db.exec("COMMIT"); return value; }
    const before = proveLater ? null : capture(db, { lease, keeper, exactRows: true });
    value = crypto.randomUUID();
    db.exec(IDENTITY_DDL);
    db.prepare(`INSERT INTO ${IDENTITY_TABLE} (id,world_id,created_at) VALUES (1,?,?)`).run(value, new Date().toISOString());
    if (lease) lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
    onProgress();
    if (before) prove(before, capture(db, { lease, keeper, exactRows: true }));
    if (lease) lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* original error wins */ }
    throw error;
  } finally { db.close(); }
}

function plan({ dbPath, codeRoot, target, steps = levels.loadSteps(path.join(codeRoot, "tools/lu-update/migrations")), targetLevel = levels.codeWorldDataLevel(steps) }) {
  const actual = levels.readWorldLevel(dbPath);
  const result = contracts.planWorldMigration({ dbPath, target: target || contracts.readCodeContract(codeRoot),
    sourceLevel: actual.level, targetLevel, steps, appliedSteps: actual.appliedSteps });
  if (!result.ok) throw fail(result.code, result.message, result.details);
  if (actual.exists) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { levels.verifyAppliedSteps(db, steps); } finally { db.close(); }
  }
  return result;
}

function checkWriterBaseline(root) {
  const helper = path.join(root, "server/src/_secondary/luWriterStartGuard.js");
  const store = path.join(root, "server/src/gameStore/sqliteStore.js");
  if (!fs.existsSync(helper) || !fs.existsSync(store) ||
      (fs.readFileSync(store, "utf8").match(/luWriterStartGuard\.assertLuWriterStartAllowed/g) || []).length < 3) {
    return { ok: false, code: "LU_WORLD_WRITER_BASELINE_UNSUPPORTED", message: "This installed world writer predates LU's journal-aware migration baseline.",
      next: "Keep this code/save pair and start the unchanged install from its usual launcher (StartServer.bat on Windows). To upgrade an older writer, follow the offline adoption requirements in docs/LU-WORLD-MIGRATIONS.md." };
  }
  return { ok: true, protocol: 1 };
}

// proveLater: true when the caller itself proves the world of before the first step against the world after the last
// write, with this same strictness (update.js: finalProof), and can put the whole file back. A step's own two reads and the
// identity's two would then only prove the same rows again.
function migrate({ dbPath, codeRoot, target, steps, targetLevel, lease, log = () => {}, createIdentity = true, onProgress = () => {}, proveLater = false, keeper = null }) {
  onProgress();
  const required = target || contracts.readCodeContract(codeRoot);
  const named = steps || levels.loadSteps(path.join(codeRoot, "tools/lu-update/migrations"));
  const wanted = targetLevel ?? levels.codeWorldDataLevel(named);
  const planned = plan({ dbPath, codeRoot, target: required, steps: named, targetLevel: wanted });
  if (!fs.existsSync(dbPath)) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    new DatabaseSync(dbPath).close();
  }
  const evidence = [];
  const result = levels.runMigrations({ dbPath, steps: named, targetLevel: wanted, lease, log,
    beforeStep({ db, step }) {
      onProgress();
      const approved = step.preservation || [];
      if (approved.some(id => id !== "livingUniverseV6")) throw fail("LU_PRESERVATION_ADAPTER_UNKNOWN", `Unknown preservation adapter in ${step.id}`);
      if (proveLater) return null;
      return capture(db, { lease, keeper, exactRows: !approved.length, populationProjection: approved.includes("livingUniverseV6") });
    },
    afterStep({ db, step, before }) {
      onProgress();
      const projections = step.preservation || [];
      if (proveLater) return;
      evidence.push({ id: step.id, contentHash: step.contentHash,
        proof: prove(before, capture(db, { lease, keeper, exactRows: !projections.length, populationProjection: projections.includes("livingUniverseV6") }),
          { projections }) });
    },
  });
  onProgress();
  const validated = contracts.validateTarget({ dbPath, target: required });
  if (!validated.ok) throw fail(validated.code, validated.message, validated.details);
  const worldId = createIdentity ? ensureIdentity(dbPath, lease, onProgress, { proveLater, keeper }) : null;
  onProgress();
  return { ...result, planned, validated, worldId, evidence };
}

// F1: a dry-run of a files-only update (no pending world/market step, no save conversion, an identity already
// stored) has nothing to rehearse on a data copy. Read-only trial instead: the identity row must be valid and the
// live world must already satisfy the release's contract. Returns false when a data rehearsal is still needed.
function filesOnlyTrial({ dbPath, target }) {
  if (!dbPath || !fs.existsSync(dbPath)) return false;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { if (!identity(db)) return false; } finally { db.close(); }
  const validated = contracts.validateTarget({ dbPath, target });
  if (!validated.ok) throw fail(validated.code, validated.message, validated.details);
  return true;
}

// F2-safe: the cheap read-only part of the pre-write audit (queued persistence operations), same refusal as the audit.
// A damaged store is still caught by the full audit run after confirmation and before any write.
function probeOutbox(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (exists(db, "_persistence_outbox") && db.prepare('SELECT 1 FROM "_persistence_outbox" LIMIT 1').get()) {
      throw fail("LU_CONTINUITY_OUTBOX_NOT_EMPTY", "Queued persistence operations must be drained before migration; the outbox is not empty.");
    }
  } finally { db.close(); }
}

function initializeFreshWorld({ dbPath, codeRoot }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  // Creation must not replace a racing server's file.
  if (!fs.existsSync(dbPath)) fs.closeSync(fs.openSync(dbPath, "wx"));
  const fence = require("./storeFence").acquireStoreFence(dbPath, { ownerRole: "maintenance", exclusive: true });
  if (!fence.ok) throw fail("LU_WORLD_BUSY", fence.refusals[0].message);
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const controls = new Set([...BOOKKEEPING, "_persistence_owners", "_persistence_outbox"]);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      // Stock startup creates the empty typed store before this runs; only that untouched file is a new world.
      if (tables.some(row => !controls.has(row.name)) && !levels.isPristineSharedStore(db, codeRoot)) {
        throw fail("LU_WORLD_NOT_FRESH", "An existing played world requires LU's backed-up migrate command.");
      }
      capture(db, { lease: fence, exactRows: true }); // Includes queued-outbox refusal.
    } finally { db.close(); }
    return { ok: true, ...migrate({ dbPath, codeRoot, lease: fence }) };
  } finally { fence.release(); }
}

// proveFrom = { source, projections }: the caller's earlier capture of this world. The challenge write and the final
// continuity proof then share ONE transaction (the proof is atomic with the COMMIT and a failed proof rolls back),
// replacing the separate before/after pair here plus the caller's own final capture.
function recordUpgradeChallenge({ dbPath, lease, pending, onProgress = () => {}, proveFrom = null, keeper = null, teller = null }) {
  if (!lease) throw fail("LU_WORLD_FENCE_REQUIRED", "Recording an upgrade lineage requires the held maintenance fence.");
  if (!pending || !/^[a-f0-9-]{36}$/i.test(pending.nonce) || !/^[a-f0-9]{64}$/i.test(pending.packageHash) ||
      !/^[a-f0-9]{64}$/i.test(pending.backupHash)) throw fail("LU_WORLD_CHALLENGE_INVALID", "The offline upgrade challenge is invalid.");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout=5000;${proveFrom ? " PRAGMA temp_store=FILE;" : ""} BEGIN IMMEDIATE`);
    lease.renewInTransaction(db);
    onProgress();
    const before = proveFrom ? null : capture(db, { lease, keeper, exactRows: true });
    db.exec(UPGRADE_DDL);
    const old = db.prepare(`SELECT * FROM ${UPGRADE_TABLE} WHERE nonce=?`).get(pending.nonce);
    if (old) {
      if (old.package_hash !== pending.packageHash || old.backup_hash !== pending.backupHash || old.created_at !== pending.createdAt) {
        throw fail("LU_WORLD_CHALLENGE_CHANGED", "An existing upgrade lineage record cannot be changed.");
      }
    } else db.prepare(`INSERT INTO ${UPGRADE_TABLE}(nonce,package_hash,backup_hash,created_at) VALUES(?,?,?,?)`)
      .run(pending.nonce, pending.packageHash, pending.backupHash, pending.createdAt);
    lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
    onProgress();
    // The read below may last longer than the lease; the renewal after it is stored with this same COMMIT.
    let proof = null;
    if (proveFrom) {
      const after = capture(db, { lease, keeper, teller, like: proveFrom.source, exactRows: proveFrom.exactRows === true,
        populationProjection: proveFrom.exactRows !== true && proveFrom.populationProjection !== false });
      proof = prove(proveFrom.source, after, { projections: proveFrom.projections || [] });
    } else proof = prove(before, capture(db, { lease, keeper, exactRows: true }));
    lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
    db.exec("COMMIT");
    return { ok: true, nonce: pending.nonce, proof };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* original error wins */ }
    throw error;
  } finally { db.close(); }
}

module.exports = { IDENTITY_TABLE, IDENTITY_DDL, BOOKKEEPING, populationProjection, capture, prove, exactFor,
  identity, ensureIdentity, filesOnlyTrial, probeOutbox, plan, migrate, initializeFreshWorld, recordUpgradeChallenge, checkWriterBaseline };
