"use strict";

// A successful migration is provisional until the real server binds its game
// listener after LU startup and its durable saves finish. Receipts bind that
// observation to one update, one package, one backup and one persistent world.
// No world identity or game data is created by this module.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { validateStamp } = require("./stamp");
const { renameWithRetry } = require("./atomicFile");

const pendingRel = "_local/lu-update/world-upgrade-pending.json";
const readyRel = "_local/lu-update/world-upgrade-ready.json";
const BOOT_WITNESS_TABLE = "npcRuntimeState";
const BOOT_WITNESS_ROOT = "/luWorldUpgradeReady";
const CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";
const PACKAGE_FILES = Object.freeze([
  "server/index.js", "server/bootstrap.js", "server/src/_secondary/luUpdateGuard.js", "server/src/network/tcp/index.js",
  "server/src/_secondary/luWriterStartGuard.js", "server/src/gameStore/sqliteStore.js",
  "server/src/space/npc/ambientTraffic/livingBootStart.js",
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js",
  "server/src/space/npc/ambientTraffic/livingUniverseState.js",
  "server/src/space/npc/ambientTraffic/livingUniverseStorage.js",
  "server/src/space/npc/ambientTraffic/livingCorporationStock.js",
  "server/src/gameStore/splitStorage.js", "tools/lu-update/populationCompatibility.js", "tools/lu-update/savedPopulation.js",
  "tools/lu-update/worldReadiness.js", "tools/lu-update/firstStart.js",
  "server/src/services/mining/miningRuntimeState.js", "server/src/space/asteroids/asteroidService.js",
  "tools/lu-update/marketProgram.js", "tools/lu-update/storeFence.js",
  "tools/lu-update/worldContract.js", "tools/lu-update/worldLevel.js", "tools/lu-update/worldUpgrade.js", CONTRACT_REL,
  "tools/lu-update/atomicFile.js", "tools/lu-update/migrationTransaction.js",
]);
function hash(value) {
  const { canonicalPopulationState } = require("./populationCompatibility");
  return crypto.createHash("sha256").update(canonicalPopulationState(value)).digest("hex");
}
function fail(code, message) { return { ok: false, code, message }; }
// A read that could not be done says nothing about the world: disk I/O error, busy, locked, cannot open, or the operating
// system's word for the same. -> { code } or null. Everything else (a wrong level, another package, a damaged file) is an answer.
const PASSING_SQLITE = Object.freeze({ 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED", 10: "SQLITE_IOERR", 14: "SQLITE_CANTOPEN", 15: "SQLITE_PROTOCOL" });
const PASSING_SYSTEM = new Set(["EIO", "EBUSY", "EAGAIN", "EMFILE", "ENFILE", "EACCES", "EPERM"]);
function readFault(error) {
  const name = Number.isInteger(error?.errcode) ? PASSING_SQLITE[error.errcode & 0xff] : null; // node:sqlite
  if (name) return { code: `${name} (${error.errcode})` };
  const code = typeof error?.code === "string" ? error.code : ""; // better-sqlite3 and the file system
  return PASSING_SYSTEM.has(code) || Object.values(PASSING_SQLITE).some(known => code === known || code.startsWith(`${known}_`)) ? { code } : null;
}
function refused(code, error) {
  const fault = readFault(error);
  return fault ? { ok: false, code, message: `${error.message} [${fault.code}]`, fault } : fail(code, error.message);
}
// The running server hands in options.openWorld, its OWN SQLite library: a second library in the process that writes the save
// lets go of that process's file locks (sqlite.org/howtocorrupt.html, 2.2.1), so a read can end in "disk I/O error" and the
// server itself can crash. The update tool is a process of its own and reads with node:sqlite.
const openWithNode = file => new DatabaseSync(file, { readOnly: true });
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
function optionalJson(file) { return fs.existsSync(file) ? readJson(file) : null; }
function assert(value, message) { if (!value) throw new Error(message); }
function jsonEqual(a, b) {
  const { canonicalPopulationState } = require("./populationCompatibility");
  return canonicalPopulationState(a) === canonicalPopulationState(b);
}
function paths(root) { return { pending: path.join(root, pendingRel), ready: path.join(root, readyRel) }; }

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function codeContract(root) {
  const raw = readJson(path.join(root, CONTRACT_REL));
  for (const key of ["populationRevision", "territoryVersion", "storageSchemaVersion"]) {
    assert(Number.isSafeInteger(raw[key]) && raw[key] > 0, `Invalid authoritative contract ${key}`);
  }
  assert(Number.isSafeInteger(raw.rowSplitRevision) && raw.rowSplitRevision >= 0, "Invalid authoritative row layout");
  const legacy = raw.legacyStorageSchemaVersions || [];
  assert(Array.isArray(legacy) && legacy.every(n => Number.isSafeInteger(n) && n > 0 && n < raw.storageSchemaVersion),
    "Invalid authoritative legacy storage versions");
  return { populationRevision: raw.populationRevision, territoryVersion: raw.territoryVersion,
    storageSchemaVersion: raw.storageSchemaVersion, legacyStorageSchemaVersions: [...legacy], rowSplitRevision: raw.rowSplitRevision };
}

function packageBinding(root) {
  const stampFile = path.join(root, "config/lu-version.json");
  const stampPresent = fs.existsSync(stampFile);
  const stamp = optionalJson(stampFile);
  if (stampPresent) assert(validateStamp(stamp).length === 0, "Invalid installed LU package stamp");
  const evejsVersion = readJson(path.join(root, "config/version.json")).evejsVersion;
  assert(typeof evejsVersion === "string" && evejsVersion.length > 0, "Missing EveJS version");
  const contract = codeContract(root);
  const contractHash = hash(contract);
  // A source install intentionally has no release stamp. Its explicit absence
  // and bounded code fingerprint still distinguish it from a different build.
  const stampHash = hash({ present: stamp !== null, stamp, evejsVersion });
  const files = Object.fromEntries(PACKAGE_FILES.map(rel => {
    const file = path.join(root, rel);
    return [rel, fs.existsSync(file) ? require("./fileHash").sha256FileStream(file) : null];
  }));
  const marketSourceDigest = require("./marketProgram").sourceDigest(root);
  return { stamp, stampHash, contract, contractHash, marketSourceDigest, packageHash: hash({ stampHash, contractHash, files, marketSourceDigest }) };
}

function worldIdentity(worldPath, openWorld = openWithNode) {
  assert(typeof worldPath === "string" && worldPath.length > 0, "The actual opened world path is required");
  const canonicalPath = fs.realpathSync(path.resolve(worldPath));
  const db = openWorld(canonicalPath);
  try {
    assert(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_lu_world_identity'").get(),
      "The world has no offline-created persistent identity");
    const rows = db.prepare("SELECT id,world_id,created_at FROM _lu_world_identity").all();
    assert(rows.length === 1 && rows[0].id === 1 && typeof rows[0].world_id === "string" && rows[0].world_id.length > 0 &&
      typeof rows[0].created_at === "string" && rows[0].created_at.length > 0, "Invalid persistent world identity");
    return { worldPath: canonicalPath, worldId: rows[0].world_id, worldCreatedAt: rows[0].created_at };
  } finally { db.close(); }
}

function backupBinding(backup) {
  assert(backup && typeof backup.name === "string" && backup.name.length > 0 &&
    typeof backup.manifestHash === "string" && /^[a-f0-9]{64}$/i.test(backup.manifestHash), "A verified backup name and manifest hash are required");
  return { name: backup.name, manifestHash: backup.manifestHash.toLowerCase() };
}

// The first-start attempt record the server-start guard writes before the store opens
// (tools/lu-update/firstStart.js owns it; read here so verifyBindings can require it).
const FIRST_START_ATTEMPT_REL = "_local/lu-update/first-start-attempt.json";
function firstStartAttempt(root) {
  try {
    const file = path.join(path.resolve(root), ...FIRST_START_ATTEMPT_REL.split("/"));
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (error) {
    if (readFault(error)) throw error; // not read is not "not there"
    return null;
  }
}
// A fast-class update writes no world row, so its pending receipt instead carries a byte
// fingerprint of the world file (DESIGN-update-5min-20261215.md sec 2.4 and the shared
// interface in its sec 3). This is the pinned shape both sides build against:
//   lineage = { kind: "fingerprint", world: { path, ino, size, mtimeNs, ctimeNs, sha256,
//                                               walSha256: <64-hex or null> } }
// path may be install-relative or absolute; ino/mtimeNs/ctimeNs are the bigint stat values as
// decimal strings (JSON cannot hold BigInt, and an inode can exceed 2^53 - piece A writes ino as
// a STRING; a safe-integer number is still read, as its decimal string); size is a safe integer;
// the values come from the fast update's byte-snapshot manifest.
const HEX64 = /^[a-f0-9]{64}$/;
const DIGITS = /^-?\d+$/;
function validateLineage(lineage) {
  assert(lineage && lineage.kind === "fingerprint", "Invalid first-start lineage kind");
  const world = lineage.world;
  assert(world && typeof world.path === "string" && world.path.length > 0, "The lineage world path is required");
  for (const field of ["ino", "mtimeNs", "ctimeNs"]) {
    const value = world[field];
    const okNumber = field === "ino" && Number.isSafeInteger(value) && value >= 0;
    assert(okNumber || typeof value === "string" && DIGITS.test(value), `Invalid lineage world ${field}`);
  }
  assert(Number.isSafeInteger(world.size) && world.size >= 0, "Invalid lineage world size");
  assert(typeof world.sha256 === "string" && HEX64.test(world.sha256), "Invalid lineage world sha256");
  assert(world.walSha256 === null || typeof world.walSha256 === "string" && HEX64.test(world.walSha256),
    "Invalid lineage world walSha256");
}

function validatePending(pending) {
  assert(pending && pending.format === 1 && pending.phase === "pending" && typeof pending.nonce === "string" &&
    /^[a-zA-Z0-9_-]{16,200}$/.test(pending.nonce), "Invalid pending world-upgrade receipt");
  for (const field of ["stampHash", "contractHash", "packageHash", "backupHash"]) {
    assert(typeof pending[field] === "string" && /^[a-f0-9]{64}$/.test(pending[field]), `Invalid pending ${field}`);
  }
  assert(hash(backupBinding(pending.backup)) === pending.backupHash, "Pending backup binding does not match");
  if (pending.lineage !== undefined) validateLineage(pending.lineage);
}
function verifyBindings(root, pending, options = {}) {
  validatePending(pending);
  const current = packageBinding(root);
  assert(current.stampHash === pending.stampHash && current.packageHash === pending.packageHash,
    "The installed package differs from the pending upgrade");
  assert(current.contractHash === pending.contractHash, "The authoritative world contract differs from the pending upgrade");
  if (options.stamp !== undefined) assert(jsonEqual(options.stamp, current.stamp), "The expected package stamp differs");
  if (options.nonce !== undefined) assert(options.nonce === pending.nonce, "The expected upgrade nonce differs");
  if (options.backup !== undefined) assert(hash(backupBinding(options.backup)) === pending.backupHash, "The expected backup differs");
  const identity = worldIdentity(options.worldPath || pending.worldPath, options.openWorld);
  for (const field of ["worldPath", "worldId", "worldCreatedAt"]) assert(identity[field] === pending[field], `The actual ${field} differs from the pending upgrade`);
  if (pending.lineage && pending.lineage.kind === "fingerprint") {
    // A fast-class update writes no world row, so there is no _lu_world_upgrades checkpoint to
    // require. Inside the booted server (options.bootStartedAt given) the first-start attempt
    // record of THIS boot replaces it: the start guard verified the world fingerprint before
    // the store opened and wrote { nonce, bootStartedAt, pid } next to this receipt. Offline
    // (confirm/status, no bootStartedAt) the durable post-boot witness that the caller checks
    // is the proof; the world is byte-bound by the guard at start time instead of here.
    validateLineage(pending.lineage);
    if (options.bootStartedAt !== undefined) {
      const attempt = firstStartAttempt(root);
      assert(attempt && attempt.nonce === pending.nonce && attempt.bootStartedAt === options.bootStartedAt &&
        attempt.pid === process.pid, "This boot has no first-start attempt record for the pending update; " +
        "the start guard did not verify this world, so readiness cannot be published");
    }
  } else {
    const db = (options.openWorld || openWithNode)(identity.worldPath);
    try {
      assert(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_lu_world_upgrades'").get(),
        "This saved checkpoint has no durable upgrade lineage record");
      const recorded = db.prepare("SELECT package_hash,backup_hash,created_at FROM _lu_world_upgrades WHERE nonce=?").get(pending.nonce);
      assert(recorded && recorded.package_hash === pending.packageHash && recorded.backup_hash === pending.backupHash && recorded.created_at === pending.createdAt,
        "This saved checkpoint does not contain the pending upgrade; an older checkpoint or receipt cannot confirm it");
    } finally { db.close(); }
  }
  return { current, identity };
}
function verifyPopulation(worldPath, target, db) {
  const { readPopulationSnapshot } = require("./populationCompatibility");
  const saved = readPopulationSnapshot(db ? { db } : { dbPath: worldPath });
  if (!saved.ok) throw Object.assign(new Error(saved.reason || "The saved NPC population could not be inspected"), { code: saved.code, errcode: saved.errcode });
  assert(!saved.empty && saved.contract, "No completed NPC population is available for readiness");
  for (const field of ["populationRevision", "territoryVersion", "storageSchemaVersion", "rowSplitRevision"]) {
    assert(saved.contract[field] === target[field], `The durable NPC ${field} does not satisfy this package`);
  }
  return saved.contract;
}

function validateBootStartedAt(value, pending) {
  const started = typeof value === "string" ? Date.parse(value) : NaN;
  const challenge = typeof pending.createdAt === "string" ? Date.parse(pending.createdAt) : NaN;
  assert(Number.isFinite(started) && new Date(started).toISOString() === value, "A canonical process bootStartedAt timestamp is required");
  assert(Number.isFinite(challenge) && new Date(challenge).toISOString() === pending.createdAt, "Invalid pending upgrade creation timestamp");
  assert(started >= challenge, "The Node process started before this pending upgrade; restart the upgraded server before confirming readiness");
}

function readyContext(root, options) {
  assert(options.listenerBound === true, "The game listener has not bound");
  const outcome = options.bootOutcome;
  assert(outcome && outcome.ran === true && outcome.done === true && outcome.persistenceSettled === true && !outcome.error,
    "LU startup and its durable boot saves did not complete; NPC readiness is unconfirmed" +
    (outcome && (outcome.reason || outcome.error) ? ` (${outcome.reason || outcome.error})` : ""));
  const pending = readJson(paths(root).pending);
  const { current, identity } = verifyBindings(root, pending, options);
  validateBootStartedAt(options.bootStartedAt, pending);
  const db = (options.openWorld || openWithNode)(identity.worldPath);
  try {
    db.exec("BEGIN"); // one moment of the save: the server goes on writing it from its other thread
    return { pending, current, identity, actualContract: verifyPopulation(identity.worldPath, current.contract, db) };
  }
  finally { db.close(); }
}

// Prepare only. The real server persists this value through its normal owned
// gameStore repository after bind, then awaits the durable flush. Offline update
// code must not manufacture this post-boot observation in its migration commit.
function prepareReady(root, options = {}) {
  try {
    if (!fs.existsSync(paths(root).pending)) return { ok: true, skipped: true, reason: "no-pending-upgrade" };
    const { pending } = readyContext(root, options);
    const witness = { format: 1, nonce: pending.nonce, packageHash: pending.packageHash, backupHash: pending.backupHash,
      contractHash: pending.contractHash, worldPath: pending.worldPath, worldId: pending.worldId,
      worldCreatedAt: pending.worldCreatedAt, challengeCreatedAt: pending.createdAt,
      bootId: crypto.randomUUID(), bootStartedAt: options.bootStartedAt, bootReadyAt: new Date().toISOString() };
    return { ok: true, table: BOOT_WITNESS_TABLE, witnessPath: `${BOOT_WITNESS_ROOT}/${pending.nonce}`, witness };
  } catch (error) { return refused("LU_WORLD_WITNESS_REFUSED", error); }
}

function durableBootWitness(worldPath, pending, suppliedDb, openWorld = openWithNode) {
  const db = suppliedDb || openWorld(worldPath);
  let witness;
  try {
    const row = db.prepare('SELECT json FROM "npcRuntimeState" WHERE key=?').get(BOOT_WITNESS_ROOT.slice(1));
    const records = row ? JSON.parse(row.json) : null;
    assert(records && typeof records === "object" && !Array.isArray(records) && Object.hasOwn(records, pending.nonce),
      "This saved checkpoint has no durable post-boot readiness witness");
    witness = records[pending.nonce];
  } finally { if (!suppliedDb) db.close(); }
  assert(witness && witness.format === 1, "Invalid post-boot witness");
  for (const key of ["nonce", "packageHash", "backupHash", "contractHash", "worldPath", "worldId", "worldCreatedAt"]) {
    assert(witness[key] === pending[key], `The durable post-boot witness ${key} differs from the pending upgrade`);
  }
  assert(witness.challengeCreatedAt === pending.createdAt, "The post-boot witness belongs to another upgrade challenge");
  validateBootStartedAt(witness.bootStartedAt, pending);
  assert(typeof witness.bootId === "string" && /^[a-zA-Z0-9_-]{16,200}$/.test(witness.bootId), "Invalid post-boot witness identity");
  assert(typeof witness.bootReadyAt === "string" && new Date(witness.bootReadyAt).toISOString() === witness.bootReadyAt,
    "Invalid post-boot witness timestamp");
  return witness;
}

// Cheap proof (a few small rows, no population scan) that what checkReady judged is still what is stored. confirm-update
// runs checkReady OUTSIDE the world write lock, then re-takes this fingerprint under the lock and compares: the heavy
// read never blocks the Game's writers, and the lock is held for milliseconds. `fields` are the four contract fields
// verifyPopulation compares; the caller refuses to trust the fingerprint unless they equal the full read's contract.
function confirmFingerprint(root, db) {
  const codec = require("../../server/src/space/npc/ambientTraffic/livingUniverseStorage");
  const files = paths(root);
  const bytes = (file) => (fs.existsSync(file) ? hash(fs.readFileSync(file, "utf8")) : null);
  const rowOf = (key) => { const row = db.prepare('SELECT json FROM "npcRuntimeState" WHERE key=?').get(key); return row ? row.json : null; };
  const parse = (json) => { if (json === null) return null; try { return JSON.parse(json); } catch { return undefined; } };
  const manifest = parse(rowOf(codec.V2_PATHS.manifest.slice(1)));
  const meta = parse(rowOf(codec.V2_PATHS.meta.slice(1)));
  const territories = parse(rowOf(codec.V2_PATHS.territories.slice(1)));
  return {
    fields: {
      populationRevision: meta?.populationRevision ?? null, territoryVersion: territories?.corporateTerritories?.version ?? null,
      storageSchemaVersion: manifest?.storageSchemaVersion ?? null, rowSplitRevision: manifest?.rowSplitRevision ?? 0,
    },
    witness: rowOf(BOOT_WITNESS_ROOT.slice(1)), pending: bytes(files.pending), ready: bytes(files.ready),
  };
}

function validateReadyReceipt(ready, pending, witness, actualContract) {
  assert(ready && ready.format === 1 && ready.phase === "ready" && ready.listenerBound === true &&
    ready.startupDone === true && ready.persistenceSettled === true, "Invalid world-ready receipt");
  for (const field of ["nonce", "createdAt", "worldPath", "worldId", "worldCreatedAt", "stampHash", "packageHash", "contractHash", "backupHash"]) {
    assert(ready[field] === pending[field], `The ready receipt ${field} differs from the pending upgrade`);
  }
  assert(jsonEqual(ready.backup, pending.backup), "The ready receipt backup differs");
  assert(ready.readyAt === witness.bootReadyAt && ready.bootWitnessHash === hash(witness),
    "The JSON readiness receipt does not match the durable post-boot world witness");
  assert(jsonEqual(actualContract, ready.actualContract), "The durable world contract differs from the ready receipt");
}

function createPending(root, options = {}) {
  try {
    const files = paths(root);
    if (fs.existsSync(files.pending)) {
      const previous = checkReady(root, { worldPath: options.worldPath });
      assert(previous.ok && previous.ready === true, "An unresolved world-upgrade receipt already exists");
    }
    const current = packageBinding(root);
    if (options.stamp !== undefined) assert(jsonEqual(options.stamp, current.stamp), "The expected package stamp differs");
    const identity = worldIdentity(options.worldPath);
    const backup = backupBinding(options.backup);
    const pending = { format: 1, phase: "pending", nonce: options.nonce || crypto.randomUUID(), createdAt: new Date().toISOString(),
      ...identity, stampHash: current.stampHash, packageHash: current.packageHash, contractHash: current.contractHash,
      backup, backupHash: hash(backup),
      ...(options.lineage !== undefined ? { lineage: options.lineage } : {}) };
    validatePending(pending);
    atomicJson(files.pending, pending);
    if (fs.existsSync(files.ready)) fs.unlinkSync(files.ready);
    return { ok: true, pending };
  } catch (error) { return fail("LU_WORLD_PENDING_REFUSED", error.message); }
}

function publishReady(root, options = {}) {
  try {
    const files = paths(root);
    if (!fs.existsSync(files.pending)) return { ok: true, skipped: true, reason: "no-pending-upgrade" };
    const { pending, identity, actualContract } = readyContext(root, options);
    const witness = durableBootWitness(identity.worldPath, pending, null, options.openWorld);
    assert(witness.bootStartedAt === options.bootStartedAt, "The durable witness belongs to a different process boot origin");
    if (options.witness !== undefined) assert(jsonEqual(options.witness, witness), "The observed boot witness is not durable in the actual world");
    const ready = { ...pending, phase: "ready", readyAt: witness.bootReadyAt, listenerBound: true,
      startupDone: true, persistenceSettled: true, actualContract, bootWitnessHash: hash(witness) };
    atomicJson(files.ready, ready);
    return { ok: true, ready: true, receipt: ready };
  } catch (error) { return refused("LU_WORLD_READY_REFUSED", error); }
}

// options.snapshot: read the fingerprint, the population and the witness inside ONE deferred read transaction (a single
// WAL snapshot), so a Game save landing mid-read cannot tear the read. The fingerprint comes from that same snapshot.
function checkReady(root, options = {}) {
  let snap = null;
  try {
    const files = paths(root);
    assert(fs.existsSync(files.pending), "No pending world-upgrade receipt exists");
    const pending = readJson(files.pending);
    const { current, identity } = verifyBindings(root, pending, options);
    if (!fs.existsSync(files.ready)) return fail("LU_WORLD_AWAITING_READY", "The upgraded server has not published verified NPC readiness");
    const ready = readJson(files.ready);
    let fingerprint = null;
    if (options.snapshot) {
      snap = new DatabaseSync(identity.worldPath, { readOnly: true });
      snap.exec("BEGIN");
      try { fingerprint = module.exports.confirmFingerprint(root, snap); } catch { fingerprint = null; }
    }
    const actualContract = verifyPopulation(identity.worldPath, current.contract, snap);
    const witness = durableBootWitness(identity.worldPath, pending, snap);
    validateReadyReceipt(ready, pending, witness, actualContract);
    return { ok: true, ready: true, pending, receipt: ready, ...(options.snapshot ? { fingerprint } : {}) };
  } catch (error) { return fail("LU_WORLD_READY_INVALID", error.message); }
  finally { if (snap) { try { snap.close(); } catch { /* read-only snapshot */ } } }
}

function clearConfirmed(root, { nonce } = {}) {
  if (typeof nonce !== "string") return fail("LU_WORLD_CLEAR_REFUSED", "An exact confirmed upgrade nonce is required");
  try {
    const files = paths(root);
    const pendingExists = fs.existsSync(files.pending), readyExists = fs.existsSync(files.ready);
    if (!pendingExists && !readyExists) return { ok: true, cleared: true, nonce };
    const ready = readyExists ? readJson(files.ready) : null;
    const pending = pendingExists ? readJson(files.pending) : { ...ready, phase: "pending" };
    assert(pending.nonce === nonce && (!ready || ready.nonce === nonce), "The existing receipt belongs to a different upgrade nonce");
    const { current, identity } = verifyBindings(root, pending, { nonce });
    const actualContract = verifyPopulation(identity.worldPath, current.contract);
    const witness = durableBootWitness(identity.worldPath, pending);
    if (ready) validateReadyReceipt(ready, pending, witness, actualContract);
    // Keep proof in the world. If one unlink fails, a retry validates that
    // durable proof even when the ready JSON has already been removed.
    if (readyExists) fs.unlinkSync(files.ready);
    if (pendingExists) fs.unlinkSync(files.pending);
    return { ok: true, cleared: true, nonce };
  } catch (error) { return fail("LU_WORLD_CLEAR_REFUSED", error.message); }
}

module.exports = { pendingRel, readyRel, PENDING_REL: pendingRel, READY_REL: readyRel, PACKAGE_FILES,
  BOOT_WITNESS_TABLE, BOOT_WITNESS_ROOT, createPending, prepareReady, checkReady, confirmFingerprint, publishReady, clearConfirmed, packageBinding, worldIdentity,
  validateLineage, readFault, FIRST_START_ATTEMPT_REL };
