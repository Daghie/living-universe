"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const readiness = require("../../tools/lu-update/worldReadiness");
const population = require("../../tools/lu-update/populationCompatibility");
const codec = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const bridge = require("../src/_secondary/luUpdateGuard");
const bootOutcome = { ran: true, done: true, persistenceSettled: true, slices: 3 };
const backup = { name: "2026-11-24_200000-pre-update", manifestHash: "a".repeat(64) };

function fixture(t, { stamped = true, identity = true, populated = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-readiness-"));
  function write(rel, value) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  }
  write("config/version.json", { evejsVersion: "0.12.3" });
  const stamp = { format: 1, luRelease: "0.8.2", bundle: 2, commit: "b".repeat(40), evejsVersion: "0.12.3", worldDataLevel: 1 };
  if (stamped) write("config/lu-version.json", stamp);
  for (const rel of readiness.PACKAGE_FILES) write(rel, "// immutable fixture code\n");
  write("server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json",
    require("../src/space/npc/ambientTraffic/livingUniverseCompatibility.json"));
  write("tools/lu-update/worldReadiness.js", `module.exports=require(${JSON.stringify(require.resolve("../../tools/lu-update/worldReadiness"))});`);
  const worldPath = path.join(root, "world.sqlite");
  const db = new DatabaseSync(worldPath);
  db.exec("CREATE TABLE npcRuntimeState(key TEXT PRIMARY KEY,json TEXT NOT NULL)");
  if (identity) {
    db.exec("CREATE TABLE _lu_world_identity(id INTEGER PRIMARY KEY CHECK(id=1),world_id TEXT NOT NULL,created_at TEXT NOT NULL)");
    db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(crypto.randomUUID(), "2026-11-24T20:00:00Z");
  }
  if (populated) {
    const state = { ...codec.buildDefaultState(), populationRevision: 21, populationSize: 1, updatedAtMs: 10,
      corporateTerritories: { version: 1, rules: {} },
      actors: { a: { actorID: "a", flightID: "f", currentSystemID: 300, pilotSkills: { 3380: 3 } } },
      flights: { f: { flightID: "f", currentSystemID: 300, actorIDs: ["a"] } } };
    db.prepare("INSERT INTO npcRuntimeState VALUES (?,?)").run("livingUniverse", JSON.stringify(state));
    population.writePopulationSnapshot({ db, state: population.readPopulationSnapshot({ db }).state });
  }
  let closed = false;
  const close = () => { if (!closed) { db.close(); closed = true; } };
  t.after(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, close, worldPath, stamp: stamped ? stamp : null, write,
    pendingFile: path.join(root, readiness.pendingRel), readyFile: path.join(root, readiness.readyRel) };
}
function pending(f) {
  const result = readiness.createPending(f.root, { worldPath: f.worldPath, stamp: f.stamp, backup });
  assert.equal(result.ok, true, result.message);
  // Model the offline coordinator's challenge commit; this fixture does not
  // start the game engine or pretend that migration itself observed a boot.
  f.db.exec("CREATE TABLE IF NOT EXISTS _lu_world_upgrades(nonce TEXT PRIMARY KEY,package_hash TEXT NOT NULL,backup_hash TEXT NOT NULL,created_at TEXT NOT NULL)");
  f.db.prepare("INSERT INTO _lu_world_upgrades VALUES (?,?,?,?)").run(result.pending.nonce,
    result.pending.packageHash, result.pending.backupHash, result.pending.createdAt);
  return result.pending;
}
function persistModeledWitness(f, witness) {
  // Unit model of the value after the runtime owner's journal acknowledged it.
  const key = readiness.BOOT_WITNESS_ROOT.slice(1);
  const old = f.db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
  const records = old ? JSON.parse(old.json) : {};
  records[witness.nonce] = witness;
  f.db.prepare("INSERT INTO npcRuntimeState VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(key, JSON.stringify(records));
}
function modeledBootStartedAt() { return new Date().toISOString(); }
function modeledRepository(f) {
  let staged;
  return {
    write(table, pth, witness) {
      assert.equal(table, readiness.BOOT_WITNESS_TABLE);
      assert.equal(pth, `${readiness.BOOT_WITNESS_ROOT}/${witness.nonce}`);
      staged = witness;
      return { success: true };
    },
    flushTableAsync() { return { success: true }; },
    waitForTableFlush: async () => { persistModeledWitness(f, staged); },
  };
}
function publishModeledReady(f, extra = {}) {
  const observation = { worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt: modeledBootStartedAt(), ...extra };
  const prepared = readiness.prepareReady(f.root, observation);
  if (prepared.ok && !prepared.skipped) persistModeledWitness(f, prepared.witness);
  return readiness.publishReady(f.root, { ...observation, witness: prepared.witness });
}

test("no pending upgrade keeps normal startup unchanged and creates no readiness files", async t => {
  const f = fixture(t, { identity: false, populated: false });
  assert.equal((await bridge.publishAfterBind({ installRoot: f.root })).skipped, true);
  assert.equal(fs.existsSync(path.join(f.root, "_local")), false);
});

test("fresh baseline initialization is synchronous, explicitly authorized and fail closed before the store opens", t => {
  const f = fixture(t, { identity: false, populated: false });
  const guardPath = path.join(f.root, "fresh-guard.js");
  f.write("fresh-guard.js", "exports.checkServerStart=()=>({ok:true,fresh:true});");
  const order = [], exitCodes = [];
  const options = { installRoot: f.root, guardPath, exit: code => exitCodes.push(code), write: () => {},
    initializeFreshWorld: args => {
      order.push(args);
      return { ok: true, worldId: "offline-created-world" };
    } };
  const result = bridge.enforceAtStart(f.root, options);
  assert.equal(result.ok, true);
  assert.deepEqual(order, [{ dbPath: path.join(f.root, "gamestore.sqlite"), codeRoot: f.root }]);
  assert.deepEqual(exitCodes, []);
  const failed = bridge.enforceAtStart(f.root, { ...options, initializeFreshWorld() { throw new Error("existing business data"); } });
  assert.equal(failed.ok, false);
  assert.deepEqual(exitCodes, [1]);
});

test("pending upgrade is confirmed only after the real bind and settled LU startup", async t => {
  const f = fixture(t), p = pending(f);
  assert.equal(readiness.checkReady(f.root).code, "LU_WORLD_AWAITING_READY");
  assert.equal(publishModeledReady(f, { listenerBound: false }).ok, false);
  assert.equal(fs.existsSync(f.readyFile), false);
  for (const outcome of [{ ran: false, reason: "off" }, { ran: true, done: false, error: "startup cap" },
    { ran: true, done: true, persistenceSettled: false }, { ...bootOutcome, error: "fallback" }]) {
    assert.equal(publishModeledReady(f, { bootOutcome: outcome }).ok, false);
    assert.equal(fs.existsSync(f.readyFile), false);
  }
  assert.equal((await bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true,
    bootStartedAt: modeledBootStartedAt(), repository: modeledRepository(f) })).ok, true);
  const expected = { worldPath: f.worldPath, backup, stamp: f.stamp, nonce: p.nonce };
  const first = readiness.checkReady(f.root, expected), second = readiness.checkReady(f.root, expected);
  assert.equal(first.ok, true, first.message);
  assert.deepEqual(second, first, "confirmation is repeatable and never consumes a receipt");
});

test("wrong expected nonce, package, backup or actual world path cannot confirm a ready server", t => {
  const f = fixture(t), p = pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  for (const option of [{ nonce: "different-nonce-123456" }, { stamp: { ...f.stamp, bundle: 3 } },
    { backup: { ...backup, manifestHash: "f".repeat(64) } }]) assert.equal(readiness.checkReady(f.root, option).ok, false);
  const other = path.join(f.root, "other-world.sqlite");
  fs.copyFileSync(f.worldPath, other);
  assert.equal(readiness.checkReady(f.root, { worldPath: other }).ok, false);
  const ready = JSON.parse(fs.readFileSync(f.readyFile, "utf8"));
  f.write(readiness.readyRel, { ...ready, nonce: "stale-nonce-123456789" });
  assert.equal(readiness.checkReady(f.root, { nonce: p.nonce }).ok, false);
});

test("confirmation keeps its pending receipt when the population proof code changes", t => {
  const f = fixture(t);
  const p = pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  const adapter = "tools/lu-update/populationCompatibility.js";
  f.write(adapter, "// different proof code\n");
  assert.equal(readiness.checkReady(f.root, { nonce: p.nonce }).ok, false);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pendingFile, "utf8")), p);

  f.write(adapter, "// immutable fixture code\n");
  assert.equal(readiness.checkReady(f.root, { nonce: p.nonce }).ok, true);
});

test("world identity and durable population contracts are independently rechecked", t => {
  const f = fixture(t);
  pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  f.db.prepare("UPDATE _lu_world_identity SET world_id=? WHERE id=1").run(crypto.randomUUID());
  assert.equal(readiness.checkReady(f.root).ok, false);
  assert.equal(publishModeledReady(f).ok, false);
});

test("a fresh pending world cannot publish while its NPC population is still absent", t => {
  const f = fixture(t, { populated: false });
  pending(f);
  assert.equal(publishModeledReady(f).ok, false);
  assert.equal(fs.existsSync(f.readyFile), false);
});

test("identity is required and readiness never manufactures it", t => {
  const f = fixture(t, { identity: false });
  assert.equal(readiness.createPending(f.root, { worldPath: f.worldPath, backup }).ok, false);
  assert.equal(fs.existsSync(f.pendingFile), false);
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_master WHERE name='_lu_world_identity'").get(), undefined);
});

test("malformed disk receipts and unresolved pending upgrades fail closed", t => {
  const f = fixture(t);
  const p = pending(f);
  const original = fs.readFileSync(f.pendingFile, "utf8");
  assert.equal(readiness.createPending(f.root, { worldPath: f.worldPath, backup }).ok, false);
  assert.equal(fs.readFileSync(f.pendingFile, "utf8"), original);
  f.write(readiness.pendingRel, "{bad json");
  assert.equal(publishModeledReady(f).ok, false);
  assert.equal(readiness.checkReady(f.root).ok, false);
  assert.equal(fs.existsSync(f.readyFile), false);
  f.write(readiness.pendingRel, p);
  assert.equal(publishModeledReady(f).ok, true);
  f.write(readiness.readyRel, "{bad json");
  assert.equal(readiness.checkReady(f.root).ok, false);
});

test("source installs without a release stamp have a concrete code and version binding", t => {
  const f = fixture(t, { stamped: false });
  pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  assert.equal(readiness.checkReady(f.root, { stamp: null }).ok, true);
  f.write("server/src/space/npc/ambientTraffic/livingBootStart.js", "// changed source build\n");
  assert.equal(readiness.checkReady(f.root).ok, false);
  assert.equal(publishModeledReady(f).ok, false);
});

test("a changed release or authoritative contract invalidates a prior ready receipt", t => {
  const f = fixture(t);
  pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  f.write("config/lu-version.json", { ...f.stamp, commit: "c".repeat(40) });
  assert.equal(readiness.checkReady(f.root).ok, false);
  f.write("config/lu-version.json", f.stamp);
  f.write("server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json", {
    ...require("../src/space/npc/ambientTraffic/livingUniverseCompatibility.json"), populationRevision: 22 });
  assert.equal(readiness.checkReady(f.root).ok, false);
});

test("confirmed cleanup requires the exact nonce and removes only the two receipts", t => {
  const f = fixture(t), p = pending(f);
  f.write("_local/lu-update/operator-notes.json", { keep: true });
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, false, "not ready yet");
  assert.equal(publishModeledReady(f).ok, true);
  assert.equal(readiness.clearConfirmed(f.root).ok, false);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: "wrong-nonce-1234567890" }).ok, false);
  assert.equal(fs.existsSync(f.pendingFile), true);
  assert.equal(fs.existsSync(f.readyFile), true);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, true);
  assert.equal(fs.existsSync(f.pendingFile), false);
  assert.equal(fs.existsSync(f.readyFile), false);
  assert.equal(fs.existsSync(path.join(f.root, "_local/lu-update/operator-notes.json")), true);
  assert.equal(readiness.createPending(f.root, { worldPath: f.worldPath, backup }).ok, true, "next update can start");
});

test("preparing a boot witness is read-only and publication requires its independent durable read", t => {
  const f = fixture(t);
  pending(f);
  const before = f.db.prepare("SELECT key,json FROM npcRuntimeState ORDER BY key").all();
  const observation = { worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt: modeledBootStartedAt() };
  const prepared = readiness.prepareReady(f.root, observation);
  assert.equal(prepared.ok, true, prepared.message);
  assert.deepEqual(f.db.prepare("SELECT key,json FROM npcRuntimeState ORDER BY key").all(), before);
  const unpublished = readiness.publishReady(f.root, { ...observation, witness: prepared.witness });
  assert.equal(unpublished.ok, false);
  assert.match(unpublished.message, /post-boot/);
  assert.equal(fs.existsSync(f.readyFile), false);
});

test("the listener bridge writes via its owner repository and waits for its actual witness acknowledgment", async t => {
  const f = fixture(t);
  pending(f);
  const order = [];
  let staged, acknowledge;
  const repository = {
    write(table, pth, witness) {
      order.push("write");
      assert.equal(table, readiness.BOOT_WITNESS_TABLE);
      assert.equal(pth, `${readiness.BOOT_WITNESS_ROOT}/${witness.nonce}`);
      staged = witness;
      return { success: true };
    },
    flushTableAsync(table, options) {
      order.push("flush");
      assert.equal(table, readiness.BOOT_WITNESS_TABLE);
      assert.deepEqual(options, { queue: true, syncFallback: false });
      return { success: true, pendingDirty: true };
    },
    waitForTableFlush() { order.push("wait"); return new Promise(resolve => { acknowledge = resolve; }); },
  };
  const result = bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true,
    bootStartedAt: modeledBootStartedAt(), repository });
  assert.deepEqual(order, ["write", "flush", "wait"]);
  assert.equal(fs.existsSync(f.readyFile), false);
  persistModeledWitness(f, staged);
  assert.equal(fs.existsSync(f.readyFile), false, "a durable value alone is not an acknowledgment");
  acknowledge();
  const published = await result;
  assert.equal(published.ok, true, published.message);
  assert.equal(readiness.checkReady(f.root).ok, true);
});

test("failed writes, failed flushes and false acknowledgments never publish a ready receipt", async t => {
  const f = fixture(t);
  pending(f);
  const observation = { installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt: modeledBootStartedAt() };
  for (const repository of [
    { write: () => ({ success: false, errorMsg: "injected write refusal" }) },
    { write: () => ({ success: true }), flushTableAsync: () => ({ success: false, errorMsg: "injected flush refusal" }) },
    { write: () => ({ success: true }), flushTableAsync: () => ({ success: true }), waitForTableFlush: async () => ({ success: false }) },
    // A misleading completion still cannot bypass the independent disk read.
    { write: () => ({ success: true }), flushTableAsync: () => ({ success: true }), waitForTableFlush: async () => {} },
  ]) {
    assert.equal((await bridge.publishAfterBind({ ...observation, repository })).ok, false);
    assert.equal(fs.existsSync(f.readyFile), false);
  }
  const timedOut = await bridge.publishAfterBind({ ...observation, witnessTimeoutMs: 5, repository: {
    write: () => ({ success: true }), flushTableAsync: () => ({ success: true }), waitForTableFlush: () => new Promise(() => {}),
  } });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.message, /timed out/);
  assert.equal(fs.existsSync(f.readyFile), false);
});

test("a listener which closes while its witness flush is pending never publishes ready JSON", async t => {
  const f = fixture(t);
  pending(f);
  let bound = true, staged, acknowledge;
  const result = bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true,
    bootStartedAt: modeledBootStartedAt(), isListenerBound: () => bound, repository: {
      write(_table, _pth, witness) { staged = witness; return { success: true }; },
      flushTableAsync: () => ({ success: true }),
      waitForTableFlush: () => new Promise(resolve => { acknowledge = resolve; }),
    } });
  bound = false;
  persistModeledWitness(f, staged);
  acknowledge();
  assert.equal((await result).ok, false);
  assert.equal(fs.existsSync(f.readyFile), false);
});

test("restoring the actual pre-boot checkpoint rejects newer JSON despite matching identity and offline nonce", t => {
  const f = fixture(t), p = pending(f);
  const checkpoint = path.join(f.root, "after-migration-before-boot.sqlite");
  f.db.prepare("VACUUM INTO ?").run(checkpoint);
  assert.equal(publishModeledReady(f).ok, true);
  assert.equal(readiness.checkReady(f.root, { nonce: p.nonce }).ok, true);
  const readyJson = fs.readFileSync(f.readyFile, "utf8");
  f.close();
  fs.copyFileSync(checkpoint, f.worldPath);
  const checked = readiness.checkReady(f.root, { nonce: p.nonce });
  assert.equal(checked.ok, false);
  assert.match(checked.message, /post-boot/);
  assert.equal(fs.readFileSync(f.readyFile, "utf8"), readyJson);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, false, "a restored pre-boot world cannot authorize cleanup either");
  assert.equal(fs.existsSync(f.pendingFile), true);
});

test("partial confirmed cleanup retries using durable world proof after ready JSON was removed", t => {
  const f = fixture(t), p = pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  const unlink = fs.unlinkSync;
  let first;
  try {
    fs.unlinkSync = function (file, ...rest) {
      if (path.resolve(file) === path.resolve(f.pendingFile)) throw Object.assign(new Error("injected pending unlink refusal"), { code: "EACCES" });
      return unlink.call(this, file, ...rest);
    };
    first = readiness.clearConfirmed(f.root, { nonce: p.nonce });
  } finally { fs.unlinkSync = unlink; }
  assert.equal(first.ok, false);
  assert.equal(fs.existsSync(f.readyFile), false);
  assert.equal(fs.existsSync(f.pendingFile), true);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: "another-upgrade-nonce" }).ok, false);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, true);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, true, "cleanup is idempotent after both files are gone");
});

test("source package fingerprints include bootstrap and mining preservation code", t => {
  const f = fixture(t, { stamped: false });
  pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  for (const rel of ["server/bootstrap.js", "server/src/services/mining/miningRuntimeState.js", "server/src/space/asteroids/asteroidService.js"]) {
    const original = fs.readFileSync(path.join(f.root, rel), "utf8");
    f.write(rel, original + "// changed preservation code\n");
    assert.equal(readiness.checkReady(f.root).ok, false, rel);
    f.write(rel, original);
    assert.equal(readiness.checkReady(f.root).ok, true, rel);
  }
});

test("ready JSON must name the exact post-boot witness currently stored in the world", t => {
  const f = fixture(t);
  pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  const observation = { worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt: modeledBootStartedAt() };
  const next = readiness.prepareReady(f.root, observation);
  persistModeledWitness(f, next.witness);
  const stale = readiness.checkReady(f.root);
  assert.equal(stale.ok, false);
  assert.match(stale.message, /post-boot world witness/);
  assert.equal(readiness.publishReady(f.root, { ...observation, witness: next.witness }).ok, true);
  assert.equal(readiness.checkReady(f.root).ok, true);
});

test("a transient Windows receipt replacement lock is retried without losing the durable proof", t => {
  const f = fixture(t);
  pending(f);
  const rename = fs.renameSync;
  let attempts = 0, published;
  try {
    fs.renameSync = function (from, to) {
      if (path.resolve(to) === path.resolve(f.readyFile) && attempts++ === 0) {
        throw Object.assign(new Error("injected transient scanner lock"), { code: "EPERM" });
      }
      return rename.call(this, from, to);
    };
    published = publishModeledReady(f);
  } finally { fs.renameSync = rename; }
  assert.equal(attempts, 2);
  assert.equal(published.ok, true, published.message);
  assert.equal(readiness.checkReady(f.root).ok, true);
});

test("a process started before pending cannot publish against matching new files, world and nonce", async t => {
  const f = fixture(t), p = pending(f);
  assert.equal(readiness.packageBinding(f.root).packageHash, p.packageHash);
  assert.equal(readiness.worldIdentity(f.worldPath).worldId, p.worldId);
  const stale = new Date(Date.parse(p.createdAt) - 1).toISOString();
  const observation = { worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt: stale };
  const prepared = readiness.prepareReady(f.root, observation);
  assert.equal(prepared.ok, false);
  assert.match(prepared.message, /process started before/);
  let writes = 0;
  const repository = { write() { writes++; return { success: true }; } };
  const delayed = await bridge.publishAfterBind({ installRoot: f.root, ...observation, repository });
  assert.equal(delayed.ok, false);
  assert.match(delayed.message, /process started before/);
  // Production has no timestamp override: the test process itself really
  // started before this newly created challenge. Date.now() here would be wrong.
  const actualOrigin = new Date(require("node:perf_hooks").performance.timeOrigin).toISOString();
  assert.ok(Date.parse(actualOrigin) < Date.parse(p.createdAt));
  const productionDefault = await bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath,
    bootOutcome, listenerBound: true, repository });
  assert.equal(productionDefault.ok, false);
  assert.match(productionDefault.message, /process started before/);
  assert.equal(writes, 0);
  assert.equal(fs.existsSync(f.readyFile), false);
});

test("process timestamps must be explicit, finite and canonical", t => {
  const f = fixture(t);
  pending(f);
  for (const bootStartedAt of [undefined, null, NaN, Date.now(), "not-a-timestamp", "2026-11-24T20:00:00Z"]) {
    const result = readiness.prepareReady(f.root, { worldPath: f.worldPath, bootOutcome, listenerBound: true, bootStartedAt });
    assert.equal(result.ok, false);
    assert.match(result.message, /canonical process bootStartedAt/);
  }
});

test("a stale process origin in durable proof is rejected even when newer JSON hashes are made to match", t => {
  const f = fixture(t), p = pending(f);
  assert.equal(publishModeledReady(f).ok, true);
  const key = readiness.BOOT_WITNESS_ROOT.slice(1);
  const records = JSON.parse(f.db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key).json);
  const witness = records[p.nonce];
  witness.bootStartedAt = new Date(Date.parse(p.createdAt) - 1).toISOString();
  f.db.prepare("UPDATE npcRuntimeState SET json=? WHERE key=?").run(JSON.stringify(records), key);
  const ready = JSON.parse(fs.readFileSync(f.readyFile, "utf8"));
  ready.bootWitnessHash = crypto.createHash("sha256").update(population.canonicalPopulationState(witness)).digest("hex");
  f.write(readiness.readyRel, ready);
  const checked = readiness.checkReady(f.root, { nonce: p.nonce });
  assert.equal(checked.ok, false);
  assert.match(checked.message, /process started before/);
  assert.equal(readiness.clearConfirmed(f.root, { nonce: p.nonce }).ok, false);
  assert.equal(fs.existsSync(f.pendingFile), true);
});

// ---------------------------------------------------------------------------------------------
// A read that fails is not a refusal (27 Dec 2026: one 'disk I/O error' in this check undid a good update).
const Better = require("better-sqlite3");
const own = file => new Better(file, { readonly: true, fileMustExist: true });
const sqliteError = (code, extra = {}) => Object.assign(new Error("disk I/O error"), { code, ...extra });
// The clock of the reading again, without waiting: what was slept, and what was said.
function fakeClock() {
  const clock = { slept: [], said: [], at: 0 };
  clock.readAgain = { nowMs: () => clock.at, sleep: async ms => { clock.slept.push(ms); clock.at += ms; if (clock.slept.length > 50) throw new Error("read again without end"); }, write: text => clock.said.push(text) };
  return clock;
}
function bootCheck(f, clock, extra = {}) {
  return bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true,
    bootStartedAt: modeledBootStartedAt(), repository: modeledRepository(f), readAgain: clock.readAgain, ...extra });
}
// Fails the opens whose number (from 1) is named, and opens the world for all others.
function failingOpens(numbers, error) {
  let opened = 0;
  const open = file => { opened += 1; if (numbers(opened)) throw error; return own(file); };
  open.count = () => opened;
  return open;
}

test("RA1 one read fault in the readiness check is read again and the world is confirmed, before and after the witness", async t => {
  const plain = fixture(t); pending(plain);
  const counting = failingOpens(() => false);
  assert.equal((await bootCheck(plain, fakeClock(), { openWorld: counting })).ready, true);
  const opens = counting.count();
  assert.ok(opens >= 7, `the check opens the world ${opens} times: prepare and publish both read it`);
  for (let n = 1; n <= opens; n += 1) { // every single open of the check, one after the other
    const f = fixture(t), clock = fakeClock(); pending(f);
    const result = await bootCheck(f, clock, { openWorld: failingOpens(i => i === n, sqliteError("SQLITE_IOERR_SHORT_READ")) });
    assert.equal(result.ready, true, `open ${n}: ${result.message}`);
    assert.deepEqual(clock.slept, [1000], `open ${n}`);
    assert.match(clock.said.join(""), /^\[LU update\] The world could not be read for the readiness check: disk I\/O error \[SQLITE_IOERR_SHORT_READ\]\. Reading it again\.\n$/);
    assert.equal(readiness.checkReady(f.root).ok, true);
  }
});

test("RA2 a read fault that stays is refused after 60 s, with SQLite's text and code", async t => {
  const f = fixture(t), clock = fakeClock(); pending(f);
  const open = failingOpens(() => true, sqliteError("SQLITE_IOERR_READ"));
  const result = await bootCheck(f, clock, { openWorld: open });
  assert.equal(result.ok, false);
  assert.equal(result.code, "LU_WORLD_WITNESS_REFUSED");
  assert.equal(result.message, "disk I/O error [SQLITE_IOERR_READ]; read 8 times in 60 s");
  assert.deepEqual(result.fault, { code: "SQLITE_IOERR_READ", asked: 8, seconds: 60 });
  assert.deepEqual(clock.slept, [1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  assert.equal(open.count(), 8);
  assert.equal(fs.existsSync(f.readyFile), false);
  // A full-class update stops the server here, and says why.
  let told = ""; const codes = [];
  assert.equal(bridge.stopOnRefusedReadiness(result, { installRoot: f.root, processRef: {}, bootOutcome, write: text => { told += text; }, exit: code => codes.push(code) }).stopped, true);
  assert.deepEqual(codes, [1]);
  assert.match(told, /LU_WORLD_WITNESS_REFUSED: disk I\/O error \[SQLITE_IOERR_READ\]; read 8 times in 60 s/);
  // Slow reads use up the same 60 s: the time counts, not the number.
  const slow = fakeClock(), g = fixture(t); pending(g);
  const slowOpen = () => { slow.at += 31_000; throw sqliteError("SQLITE_BUSY"); };
  const late = await bootCheck(g, slow, { openWorld: slowOpen });
  assert.equal(late.ok, false);
  assert.ok(late.fault.asked <= 4, `${late.fault.asked} slow reads`);
});

test("RA3 a real refusal counts at once: start-up error, listener, another package, wrong level, damaged file", async t => {
  const refusals = {
    "start-up error": async f => ({ bootOutcome: { ...bootOutcome, error: "boot step threw" } }),
    "no listener": async f => ({ listenerBound: false }),
    "another package": async f => { f.write("server/index.js", "// changed after the update\n"); return {}; },
    "wrong level": async f => {
      const row = JSON.parse(f.db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(codec.V2_PATHS.meta.slice(1)).json);
      f.db.prepare("UPDATE npcRuntimeState SET json=? WHERE key=?").run(JSON.stringify({ ...row, populationRevision: row.populationRevision - 1 }), codec.V2_PATHS.meta.slice(1));
      return {};
    },
    "damaged file": async f => ({ openWorld: () => { throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" }); } }),
  };
  for (const [name, change] of Object.entries(refusals)) {
    const f = fixture(t), clock = fakeClock(); pending(f);
    const result = await bootCheck(f, clock, await change(f));
    assert.equal(result.ok, false, name);
    assert.equal(result.fault, undefined, name);
    assert.deepEqual(clock.slept, [], `${name}: nothing is read again`);
    assert.equal(fs.existsSync(f.readyFile), false, name);
  }
});

test("RA4 which faults pass: busy, locked, I/O, cannot open, in the words of both SQLite libraries and of the system; nothing else", () => {
  const passing = [{ code: "SQLITE_BUSY" }, { code: "SQLITE_BUSY_SNAPSHOT" }, { code: "SQLITE_LOCKED" }, { code: "SQLITE_IOERR" }, { code: "SQLITE_IOERR_SHORT_READ" },
    { code: "SQLITE_CANTOPEN" }, { code: "SQLITE_PROTOCOL" }, { code: "EIO" }, { code: "EBUSY" }, { code: "EACCES" }, { code: "EPERM" }, { code: "EMFILE" },
    ...[5, 6, 10, 14, 15, 261, 522].map(errcode => ({ code: "ERR_SQLITE_ERROR", errcode }))];
  for (const error of passing) assert.ok(readiness.readFault(error), JSON.stringify(error));
  assert.equal(readiness.readFault({ code: "ERR_SQLITE_ERROR", errcode: 522 }).code, "SQLITE_IOERR (522)");
  const answers = [{ code: "SQLITE_CORRUPT" }, { code: "SQLITE_NOTADB" }, { code: "SQLITE_ERROR" }, { code: "SQLITE_FULL" }, { code: "SQLITE_READONLY" }, { code: "SQLITE_BUSYBODY" },
    { code: "ENOENT" }, { code: "ENOSPC" }, { code: "LU_POPULATION_STORAGE_REFUSED" }, {}, null, undefined, new Error("disk I/O error"),
    ...[1, 8, 11, 13, 26].map(errcode => ({ code: "ERR_SQLITE_ERROR", errcode }))];
  for (const error of answers) assert.equal(readiness.readFault(error), null, JSON.stringify(error));
});

test("RA5 a fault while the pilots are read is told as a fault, not taken for a missing row", async t => {
  const names = ["get", "all"]; let statements = 0;
  // Every statement of the check may fail, one after the other.
  const failing = n => file => { const db = own(file), prepare = db.prepare.bind(db);
    db.prepare = sql => { const s = prepare(sql); return Object.fromEntries(names.map(name => [name, (...args) => { statements += 1; if (statements === n) throw sqliteError("SQLITE_IOERR_SHORT_READ"); return s[name](...args); }])); };
    return db; };
  const counted = fixture(t); pending(counted);
  assert.equal((await bootCheck(counted, fakeClock(), { openWorld: failing(-1) })).ready, true);
  const total = statements; assert.ok(total > 20, `${total} statements`);
  for (let n = 1; n <= total; n += 1) {
    const f = fixture(t), clock = fakeClock(); pending(f); statements = 0;
    const result = await bootCheck(f, clock, { openWorld: failing(n) });
    assert.equal(result.ready, true, `statement ${n} of ${total}: ${result.message}`);
    assert.deepEqual(clock.slept, [1000], `statement ${n} of ${total}`);
  }
});

test("RA6 a listener that closes while the world is read again is never confirmed", async t => {
  const f = fixture(t), clock = fakeClock(); pending(f);
  let bound = true;
  const sleep = clock.readAgain.sleep;
  clock.readAgain.sleep = async ms => { bound = false; await sleep(ms); };
  const result = await bootCheck(f, clock, { isListenerBound: () => bound, openWorld: failingOpens(i => i === 1, sqliteError("SQLITE_BUSY")) });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(clock.slept.length, 1);
  assert.equal(fs.existsSync(f.readyFile), false);
  assert.equal(fs.existsSync(f.pendingFile), true, "still waiting for its check");
  // A full-class update: the server is saving and closing by itself, no exit over that and no advice to undo.
  let told = ""; const codes = [];
  const stop = bridge.stopOnRefusedReadiness(result, { installRoot: f.root, processRef: {}, bootOutcome, write: text => { told += text; }, exit: code => codes.push(code) });
  assert.deepEqual([stop.stopped, codes, told], [false, [], ""]);
  // Stopped while the witness is saved, and the save still lands: not confirmed, not refused.
  const g = fixture(t); pending(g);
  let open = true;
  const modeled = modeledRepository(g), repository = { ...modeled, waitForTableFlush: async () => { await modeled.waitForTableFlush(); open = false; } };
  const saved = await bootCheck(g, fakeClock(), { isListenerBound: () => open, repository });
  assert.deepEqual([saved.ok, saved.stopped], [false, true]);
  assert.equal(fs.existsSync(g.readyFile), false);
});

test("RA9 a good answer starts the 60 s anew: faults before it do not count against the next read", async t => {
  const f = fixture(t), clock = fakeClock(); pending(f);
  // Five faults (30 s) before the good first answer, five more (30 s) after the witness save.
  let faults = 5;
  const modeled = modeledRepository(f), repository = { ...modeled, write(...args) { faults = 5; return modeled.write(...args); } };
  const openWorld = file => { if (faults > 0) { faults -= 1; throw sqliteError("SQLITE_BUSY"); } return own(file); };
  const result = await bootCheck(f, clock, { repository, openWorld });
  assert.equal(result.ready, true, result.message);
  assert.deepEqual(clock.slept, [1000, 2000, 4000, 8000, 15000, 1000, 2000, 4000, 8000, 15000]);
});

// A second SQLite library in the server process drops the locks on the open save: another program can then write into a running save, and the file can break.
test("RA8 no server code brings a second SQLite library near the save", () => {
  const src = path.join(__dirname, "../src"), found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "tests") walk(file); }
      else if (/\.(c|m)?js$/.test(entry.name) && /node:sqlite|DatabaseSync/.test(fs.readFileSync(file, "utf8"))) found.push(path.relative(src, file).split(path.sep).join("/"));
    }
  })(src);
  // The first opens the moon list, a file of its own; the second only asks for the version, in memory. A new name here must never open the saved world.
  assert.deepEqual(found.sort(), ["services/structure/moonResourceSqliteAdapter.js", "utils/checkSqliteVersions.js"]);
});

// The cause. SQLite's file locks belong to the process, not to the library: when a second SQLite library in it closes the save,
// the locks of the first are gone (sqlite.org/howtocorrupt.html 2.2.1). The server then holds a save anyone may take over.
test("RA7 the readiness check leaves the server's hold on its open save as it was", { timeout: 180_000 }, async t => {
  const f = fixture(t); pending(f);
  f.close();
  const script = `
    const Better = require(${JSON.stringify(require.resolve("better-sqlite3"))}), bridge = require(${JSON.stringify(require.resolve("../src/_secondary/luUpdateGuard"))});
    const server = new Better(${JSON.stringify(f.worldPath)}); server.pragma("journal_mode = WAL"); server.exec("CREATE TABLE IF NOT EXISTS played(x); INSERT INTO played VALUES (1)");
    let staged; const key = "luWorldUpgradeReady";
    const repository = { write(_t, _p, witness) { staged = witness; return { success: true }; }, flushTableAsync: () => ({ success: true }),
      waitForTableFlush: async () => { server.prepare("INSERT INTO npcRuntimeState VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(key, JSON.stringify({ [staged.nonce]: staged })); } };
    (async () => {
      const checked = process.argv[1] === "check" ? await bridge.publishAfterBind({ installRoot: ${JSON.stringify(f.root)}, worldPath: ${JSON.stringify(f.worldPath)}, repository,
        bootOutcome: { ran: true, done: true, persistenceSettled: true }, listenerBound: true, bootStartedAt: new Date().toISOString() }) : { ready: false };
      process.stdout.write(JSON.stringify(checked) + "\\n"); process.stdin.once("data", () => { server.close(); process.exit(0); }).once("end", () => process.exit(0));
    })();`;
  const takeOver = () => { const other = new Better(f.worldPath, { timeout: 0 }); try { return other.pragma("journal_mode = DELETE", { simple: true }); } catch (error) { return error.code; } finally { other.close(); } };
  for (const mode of ["hold", "check"]) {
    const child = require("node:child_process").spawn(process.execPath, ["-e", script, mode], { stdio: ["pipe", "pipe", "inherit"] });
    const ended = new Promise(resolve => child.once("exit", resolve));
    t.after(() => child.kill("SIGKILL"));
    const line = await Promise.race([new Promise(resolve => child.stdout.once("data", data => resolve(String(data)))), ended.then(code => `ended ${code}`)]);
    if (mode === "check") assert.equal(JSON.parse(line).ready, true, line);
    assert.equal(takeOver(), "SQLITE_BUSY", `${mode}: another program must not be able to take the save over while the server has it open`);
    child.stdin.write("end\n"); await ended;
  }
});

// ---------------------------------------------------------------------------------------------
// A start that is only slow is not a refusal (27 Dec 2026 22:06: AI pilots up 6 s after the check had already said no).
// The boot start says `slow` and hands a `whenUp` wait; the guard says "waiting" and checks, as strictly, when that ends.
const RECORDER = Symbol.for("evejs.luFirstStartRecorder");
function slowStart(f, extra = {}, outcome = {}) {
  const seen = { noted: [], exits: [], said: [], sleeps: 0, asked: 0 };
  let release, fail;
  const up = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  up.catch(() => {}); // a row may fail it before the check asks
  const bootOutcome = { ran: true, done: false, slow: true, error: "not up after 120000 ms", slices: 900,
    whenUp: () => { seen.asked += 1; return up; }, ...outcome };
  const fast = { installRoot: f.root, notes: { noteReady: () => seen.noted.push("ready"), noteReadyRefused: (code) => seen.noted.push(code) } };
  let staged, bound = true;
  // As under a ticking game: the table is written all the time, so it is never "clean"; only "my writes are on disk" answers.
  const repository = {
    write(_table, _path, witness) { staged = witness; return { success: true }; },
    flushTableAsync: () => ({ success: true }),
    waitForTableFlush: () => new Promise(() => {}),
    flushTableDurable: async (table) => { assert.equal(table, readiness.BOOT_WITNESS_TABLE); persistModeledWitness(f, staged); return { success: true }; },
  };
  const options = { installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true, isListenerBound: () => bound,
    bootStartedAt: modeledBootStartedAt(), repository, processRef: { [RECORDER]: fast }, blockedTables: () => [],
    exit: (code) => seen.exits.push(code), write: (text) => seen.said.push(text), witnessTimeoutMs: 20,
    sleep: async () => { seen.sleeps += 1; if (seen.sleeps > 200) throw new Error("waits without end"); await new Promise(setImmediate); }, ...extra };
  return { seen, release, fail, options, repository, bootOutcome, stop: () => { bound = false; }, check: () => bridge.publishAfterBind(options) };
}
const UP = { ran: true, done: true, persistenceSettled: true };

test("SL1 a start over the time cap is not yet known: nothing noted, nothing stopped; when it is up and saved the same check publishes ready", async t => {
  for (const recorded of [true, false]) { // fast class (a recorder) and full class (none)
    const f = fixture(t); pending(f);
    const start = slowStart(f, recorded ? {} : { processRef: {} });
    const result = await start.check();
    assert.deepEqual([result.ok, result.waiting], [false, true], result.message);
    assert.match(result.message, /not up after 120000 ms/);
    assert.match(result.message, /stays pending and the next start checks it again/);
    assert.equal(/the update is undone/.test(result.message), recorded, "only a quick update has a watcher that can undo it");
    assert.equal(fs.existsSync(f.readyFile), false);
    assert.deepEqual(bridge.stopOnRefusedReadiness(result, { installRoot: f.root, processRef: start.options.processRef,
      bootOutcome: start.bootOutcome, exit: code => start.seen.exits.push(code), write: () => {} }), { stopped: false, waiting: true });
    start.release(UP);
    const later = await result.later;
    assert.equal(later.ready, true, later.message);
    assert.equal(readiness.checkReady(f.root).ok, true);
    assert.deepEqual(start.seen.noted, recorded ? ["ready"] : []);
    assert.deepEqual(start.seen.exits, []);
    assert.match(start.seen.said.join("\n"), /the updated world is checked and ready/);
  }
});

test("SL2 a player who stops before the pilots are up refused nothing: the update stays pending and the next start checks it", async t => {
  const f = fixture(t); pending(f);
  const before = fs.readFileSync(f.pendingFile, "utf8");
  const start = slowStart(f, { processRef: {} });
  const result = await start.check();
  start.stop();
  start.release(null);
  const later = await result.later;
  assert.deepEqual([later.ok, later.stopped], [false, true], later.message);
  assert.deepEqual([start.seen.noted, start.seen.exits], [[], []]);
  assert.equal(fs.existsSync(f.readyFile), false);
  assert.equal(fs.readFileSync(f.pendingFile, "utf8"), before);
  assert.match(start.seen.said.join("\n"), /The next start checks it again/);
  assert.equal((await bridge.publishAfterBind({ installRoot: f.root, worldPath: f.worldPath, bootOutcome, listenerBound: true,
    bootStartedAt: modeledBootStartedAt(), repository: modeledRepository(f) })).ready, true);
});

test("SL2b a stop that comes after the pilots are up, or during the later save, refused nothing either", async t => {
  for (const [name, arrange] of [
    ["before the check starts", start => { start.stop(); start.release(UP); }],
    ["during the save, which succeeds", start => { const save = start.repository.flushTableDurable;
      start.repository.flushTableDurable = async (table) => { start.stop(); return save(table); }; start.release(UP); }],
    ["during the save, which then fails", start => { start.repository.flushTableDurable = async () => { start.stop(); throw new Error("the save is closed"); }; start.release(UP); }],
    ["during the save, which is refused", start => { start.repository.flushTableDurable = async () => { start.stop(); return { success: false, errorMsg: "FLUSH_ERROR" }; }; start.release(UP); }],
    ["while a slow save is waited for", start => { start.repository.flushTableDurable = async () => { start.stop(); return { success: false, errorMsg: "FLUSH_ERROR", busy: true }; }; start.release(UP); }],
  ]) {
    const f = fixture(t); pending(f);
    const start = slowStart(f, { processRef: {} });
    const result = await start.check();
    arrange(start);
    const later = await result.later;
    assert.deepEqual([later.ok, later.stopped], [false, true], `${name}: ${later.message}`);
    assert.deepEqual([start.seen.noted, start.seen.exits], [[], []], name);
    assert.equal(fs.existsSync(f.readyFile), false, name);
  }
});

test("SL3 a real fault after the wait is refused as before: start error, wrong level, refused save, held save; a full update stops", async t => {
  for (const [name, arrange, reason] of [
    ["start error", start => start.release({ ran: true, done: false, error: "PILOT_GENESIS_GRANT_COLLISION" }), /PILOT_GENESIS_GRANT_COLLISION/],
    ["the wait itself fails", start => start.fail(new Error("runtime gone")), /runtime gone/],
    ["wrong contract", (start, f) => { const raw = require("../src/space/npc/ambientTraffic/livingUniverseCompatibility.json");
      f.write("server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json", { ...raw, populationRevision: raw.populationRevision + 1 }); start.release(UP); }, /package differs|contract/],
    ["refused save", start => { start.repository.flushTableDurable = async () => ({ success: false, errorMsg: "FLUSH_ERROR" }); start.release(UP); }, /FLUSH_ERROR/],
    ["held table", start => { start.repository.flushTableDurable = async () => ({ success: false, errorMsg: "FLUSH_ERROR", busy: true });
      start.options.blockedTables = () => ["npcRuntimeState"]; start.release(UP); }, /the save of npcRuntimeState was refused/],
    ["held table, the list of the game store itself", start => { start.repository.flushTableDurable = async () => ({ success: false, errorMsg: "FLUSH_ERROR", busy: true });
      delete start.options.blockedTables; t.mock.method(require("../src/gameStore"), "getBlockedTables", () => ["npcRuntimeState"]); start.release(UP); },
      /the save of npcRuntimeState was refused/],
    ["a witness that never reaches the disk", start => { start.repository.flushTableDurable = async () => ({ success: true }); start.release(UP); }, /post-boot readiness witness/],
  ]) {
    for (const recorded of [true, false]) {
      const f = fixture(t); pending(f);
      const start = slowStart(f, recorded ? {} : { processRef: {} });
      const result = await start.check();
      assert.equal(result.waiting, true, `${name}: ${result.message}`);
      arrange(start, f);
      const later = await result.later;
      assert.equal(later.ok, false, name);
      assert.equal(later.waiting, undefined, name);
      assert.match(later.message, reason, name);
      assert.equal(fs.existsSync(f.readyFile), false, name);
      assert.equal(start.seen.noted.length, recorded ? 1 : 0, name);
      assert.deepEqual(start.seen.exits, recorded ? [] : [1], name);
    }
  }
});

test("SL4 a witness save that is only slow is waited for, not refused: after a normal start and after a slow one", async t => {
  for (const slow of [false, true]) {
    const f = fixture(t); pending(f);
    let asked = 0, staged;
    const start = slowStart(f, {}, slow ? {} : { done: true, slow: undefined, whenUp: undefined, error: undefined, persistenceSettled: true });
    start.repository.write = (_table, _path, witness) => { staged = witness; return { success: true }; };
    start.repository.flushTableDurable = async () => {
      asked += 1;
      if (asked < 3) return { success: false, errorMsg: "FLUSH_ERROR", busy: true, timedOut: true };
      persistModeledWitness(f, staged);
      return { success: true };
    };
    const result = await start.check();
    assert.equal(result.waiting, true, result.message);
    start.release(UP);
    const later = await result.later;
    assert.equal(later.ready, true, later.message);
    assert.equal(asked, 3);
    assert.deepEqual(start.seen.noted, ["ready"]);
  }
});

test("SL5 while it waits the line is said again every 5 minutes with the reason, and each whole read of the later check is timed", async t => {
  const f = fixture(t); pending(f);
  let at = 0, tell, release;
  const said = [];
  const start = slowStart(f, { nowMs: () => at, say: (text) => said.push(text) },
    { whenUp: (_stopped, say) => { tell = say; return new Promise((resolve) => { release = resolve; }); } });
  const result = await start.check();
  // A step count, not a bare loop: a loop that never ends outlives the test's time limit.
  for (let step = 0; !tell && step < 100; step += 1) await new Promise(setImmediate);
  assert.equal(typeof tell, "function", "the wait gives the start-up a way to say what it waits for");
  for (const [when, reason] of [[299_000, "start"], [300_000, "start"], [400_000, "writing"], [600_000, "writing"],
    [900_000, "refused"], [901_000, "refused"]]) { at = when; tell(reason); }
  assert.deepEqual(said, [
    "[LU update] Still waiting to check the updated world: the AI pilots are still starting.",
    "[LU update] Still waiting to check the updated world: a save is still being written.",
    "[LU update] Still waiting to check the updated world: a save was refused and is being tried again.",
  ]);
  said.length = 0;
  release(UP);
  assert.equal((await result.later).ready, true);
  assert.equal(said.filter((line) => /^\[LU update\] checked the saved world in \d+ ms$/.test(line)).length, 2, said.join("\n"));
});

test("SL6 a slow witness save is waited for without a whole read each time, unless the wait is over a minute; the reason is said", async t => {
  const real = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, "now", () => real() + skew);
  for (const [name, waited, reads, writes, busy, reason] of [
    ["short wait", 0, 2, 1, { timedOut: true }, "a save is still being written"],
    ["long wait", 61_000, 4, 3, {}, "a save was refused and is being tried again"],
  ]) {
    const f = fixture(t); pending(f);
    skew = 0;
    let at = 0, asked = 0, written = 0, staged;
    const said = [];
    const start = slowStart(f, { nowMs: () => at, say: (text) => said.push(text) });
    start.repository.write = (_table, _path, witness) => { written += 1; staged = witness; return { success: true }; };
    start.repository.flushTableDurable = async () => {
      asked += 1;
      if (asked < 3) { at += 300_000; skew += waited; return { success: false, errorMsg: "FLUSH_ERROR", busy: true, ...busy }; }
      persistModeledWitness(f, staged);
      return { success: true };
    };
    const result = await start.check();
    start.release(UP);
    const later = await result.later;
    assert.equal(later.ready, true, `${name}: ${later.message}`);
    assert.equal(said.filter((line) => line.includes("checked the saved world in")).length, reads, `${name}: ${said.join(" | ")}`);
    assert.equal(written, writes, name);
    assert.equal(said.filter((line) => line.endsWith(`: ${reason}.`)).length, 2, `${name}: ${said.join(" | ")}`);
  }
});

test("SL7 a full update refused after the wait ends the server by its own stop, with exit code 1", async t => {
  const f = fixture(t); pending(f);
  const calls = [];
  t.mock.method(process, "exit", (code) => calls.push(["cut off", code]));
  const processRef = { on() {}, exit: (code) => calls.push(["exit", code]) };
  require("../src/gameStore/ownerProcessShutdown").installOwnerProcessShutdown({
    shutdownForSignal: async (signal) => { calls.push(["stop", signal]); return { success: true }; },
    onPersistenceOwnerLost: () => () => {},
  }, { processRef, signals: [] });
  const start = slowStart(f, { processRef, exit: undefined });
  const result = await start.check();
  start.release({ ran: true, done: false, error: "PILOT_GENESIS_GRANT_COLLISION" });
  assert.equal((await result.later).ok, false);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["stop", "LU_UPDATE_NOT_READY"], ["exit", 1]]);
});
