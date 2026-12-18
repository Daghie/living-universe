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
