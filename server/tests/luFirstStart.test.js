"use strict";

// First-start verification, automatic rollback and automatic confirmation of a fast-class
// update (fw5 piece B, DESIGN-update-5min-20261215.md sec 2.4 + sec 3 row B, incl. the
// 15 Dec auto-confirm AMEND). Rows B1-B8/B6b/B6c of the design table; each row's named
// mutant is run red first (log: test-tmp/fw5/firststart-mutants.log).
// Tiny disposable SQLite worlds; no gameStore/runtime or live install is opened.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const net = require("node:net");
const { spawnSync } = require("node:child_process");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, writeFile, readText, snapshot, makeInstall, makePackage, makeWorld, fakeDeps, nextNow, sha } = F;
const update = require("../../tools/lu-update/update.js");
const firstStart = require("../../tools/lu-update/firstStart.js");
const worldReadiness = require("../../tools/lu-update/worldReadiness.js");
const luUpdateGuard = require("../src/_secondary/luUpdateGuard");

const STORE_ROOT = "_local/gameStore";

// Test hygiene (fw5 piece B r3): every watcher loop here is bounded, so a mutant that stops a
// loop from ending fails the row ("not bounded") instead of hanging the runner.
const MAX_POLLS = 400;
function bounded(sleep = async () => {}, max = MAX_POLLS) {
  let polls = 0;
  return async (...args) => {
    polls += 1;
    if (polls > max) throw new Error(`watcher loop not bounded: more than ${max} polls`);
    return sleep(...args);
  };
}
// A fake server that stays up until the watcher first waits for it, then exits.
function runningUntilWaited(extra) {
  const server = { alive: true };
  server.isAlive = () => server.alive;
  server.sleep = bounded(async (...args) => { server.alive = false; if (extra) await extra(...args); });
  return server;
}
// Every install root of this file: the guard row at the end proves no process of them outlives it.
const installRoots = [];
function processesOf(roots) {
  const found = [];
  let pids = [];
  try { pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch { return found; }
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
      if (roots.some((root) => cmdline.includes(root))) found.push({ pid: Number(pid), cmdline });
    } catch { /* gone */ }
  }
  return found;
}
function killProcessesOf(roots) {
  for (const p of processesOf(roots)) { try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ } }
}

function pendingNonce(root) {
  return JSON.parse(readText(root, worldReadiness.PENDING_REL)).nonce;
}
function pinnedOf(deps, root, name) {
  return deps.backup.listBackups(root).find((b) => b.name === name).pinned;
}
// The world-file lineage a fast update records from its byte snapshot (the shared interface).
function worldLineage(root) {
  const file = abs(root, WORLD);
  const st = fs.statSync(file, { bigint: true });
  return { kind: "fingerprint", world: {
    path: WORLD, ino: String(st.ino), size: Number(st.size),
    mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs), sha256: sha(file),
    walSha256: fs.existsSync(`${file}-wal`) ? sha(`${file}-wal`) : null } };
}
// Marks the just-updated install's pending receipt as a fast-class one, exactly the fields
// piece A's flow adds; the receipt keeps its nonce and backup binding (the backup's program
// receipt already names them).
function markFastPending(root, lineage = worldLineage(root)) {
  worldReadiness.validateLineage(lineage); // setup must not be able to write an invalid lineage
  const file = abs(root, worldReadiness.PENDING_REL);
  const pending = { ...JSON.parse(fs.readFileSync(file, "utf8")), lineage };
  fs.writeFileSync(file, `${JSON.stringify(pending, null, 2)}\n`);
  return pending;
}
// A fake process for the guard: signals and the exit hook go nowhere.
function fakeProcess(pid) {
  return { pid, exitCode: null, on() {} };
}
// The guard's start, with the watcher spawn captured instead of spawning a child.
function guardStart(root, { processRef = fakeProcess(471100 + (guardPid += 1)) } = {}) {
  const spawns = [];
  const exits = [];
  const result = luUpdateGuard.enforceAtStart(abs(root, STORE_ROOT), {
    installRoot: root,
    exit: (code) => exits.push(code), write: () => {},
    spawnWatcher: (...args) => { spawns.push(args); return { ok: true }; },
    processRef,
  });
  return { result, spawns, exits, processRef };
}
let guardPid = 0;
// The boot wrote the world (a save): prove a later rollback really returns it.
function playMarker(root) {
  const db = new DatabaseSync(abs(root, WORLD));
  db.exec("CREATE TABLE IF NOT EXISTS played_marker (x); INSERT INTO played_marker VALUES (1)");
  db.close();
}
function exitRecordFor(root, attempt, fields) {
  firstStart.writeExitRecord(root, { format: 1, ...attempt, at: new Date().toISOString(),
    ready: false, readyAt: null, userStop: false, exitCode: 0, readyRefusedCode: null, ...fields });
}
// snapshot() minus the first-start records a boot/rollback legitimately writes.
function comparableSnapshot(root) {
  const out = {};
  for (const [rel, value] of Object.entries(snapshot(root))) {
    if (/^_local\/lu-update\/(first-start-(attempt|exit)|auto-(rollback|confirm))\.json$/.test(rel)) continue;
    out[rel] = value;
  }
  return out;
}
// A completed boot of the upgraded code: the guard's attempt record plus the real
// prepareReady -> durable witness -> publishReady chain (proves verifyBindings accepts the
// fingerprint lineage in-server), like the P5 fakes' publishFixtureReady.
async function publishFastReady(root) {
  const bootStartedAt = new Date().toISOString();
  const attempt = { nonce: pendingNonce(root), pid: process.pid, bootStartedAt };
  firstStart.writeAttemptRecord(root, attempt);
  const observation = { worldPath: abs(root, WORLD), listenerBound: true,
    bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt };
  const prepared = worldReadiness.prepareReady(root, observation);
  assert.equal(prepared.ok, true, prepared.message);
  const db = new DatabaseSync(abs(root, WORLD));
  try {
    const key = worldReadiness.BOOT_WITNESS_ROOT.slice(1);
    const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
    const witnesses = row ? JSON.parse(row.json) : {};
    witnesses[prepared.witness.nonce] = prepared.witness;
    db.prepare("INSERT INTO npcRuntimeState VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json")
      .run(key, JSON.stringify(witnesses));
  } finally { db.close(); }
  const published = worldReadiness.publishReady(root, { ...observation, witness: prepared.witness });
  assert.equal(published.ok, true, published.message);
  return { attempt, receipt: published.receipt };
}
// A full real update (guard package), then the fast-class lineage: the production shape.
async function fastUpdatedInstall(t, { deps } = {}) {
  const root = makeInstall(t);
  installRoots.push(root);
  const pkg = makePackage(t, { guard: true });
  const before = comparableSnapshot(root);
  const useDeps = deps || fakeDeps();
  const done = await update.updateInstall(root, pkg, { yes: true, deps: useDeps, now: nextNow() });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  markFastPending(root);
  return { root, pkg, done, before, deps: useDeps };
}
// The GREEN gate's two outside seams: the server log of the boot and the market's diagnostics.
const SERVER_LOG_REL = "_local/logs/server.log";
function seams(root, { market = true, marketExit = null } = {}) {
  return { serverLogPath: abs(root, SERVER_LOG_REL),
    marketProbe: { diagnostics: async () => market, exitCode: () => marketExit } };
}
async function watch(root, attempt, { deps, isAlive = () => false, stabilityMs, ...extra } = {}) {
  return firstStart.watchFirstStart({ installRoot: root, pid: attempt.pid, nonce: attempt.nonce,
    deps, isAlive, sleep: bounded(), pollMs: 1, ...seams(root),
    ...(stabilityMs !== undefined ? { stabilityMs } : {}), ...extra });
}
const deadView = (root, deps) => firstStart.firstStartStatus(root, { deps, isAlive: () => false });

// ---------------------------------------------------------------------------------------------
// B1/B2: the start-time world fingerprint.

test("B1: a world replaced between the update and the start is refused before it boots, no witness", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const file = abs(root, WORLD);
  // A different valid world at the same path (other inode, other bytes) - it passes every
  // normal start check, so only the fingerprint can refuse it.
  fs.rmSync(file);
  makeWorld(file);
  const { result, spawns, exits } = guardStart(root);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, "WORLD_CHANGED_SINCE_UPDATE");
  assert.match(result.message, /undo-update --backup/);
  assert.deepEqual(exits, [1], "the guard exits 1 on the refusal");
  assert.deepEqual(spawns, [], "no watcher is spawned for a refused start");
  assert.equal(fs.existsSync(abs(root, firstStart.ATTEMPT_REL)), false, "no attempt record: the refusal wrote nothing");
  assert.equal(fs.existsSync(abs(root, firstStart.EXIT_REL)), false);
  assert.equal(fs.existsSync(abs(root, worldReadiness.READY_REL)), false, "no readiness witness");
});

test("B1b: a fast pending receipt whose lineage names another world file is refused", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const lineage = worldLineage(root);
  lineage.world.path = "_local/gameStore/elsewhere.sqlite";
  markFastPending(root, lineage);
  const { result, exits } = guardStart(root);
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORLD_CHANGED_SINCE_UPDATE");
  assert.deepEqual(exits, [1]);
});

test("B2: a world whose stat differs but whose bytes are equal starts (one re-hash)", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const file = abs(root, WORLD);
  // A byte-exact copy with a new inode and timestamps, like a copy tool rewrote it in place.
  const copy = `${file}.copy`;
  fs.copyFileSync(file, copy);
  fs.rmSync(file);
  fs.renameSync(copy, file);
  const { result, spawns } = guardStart(root);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.firstStart.verified, "bytes", "the re-hash path verified the world");
  assert.equal(spawns.length, 1, "the watcher is spawned for a verified start");
  const attempt = firstStart.readAttempt(root);
  assert.equal(attempt.nonce, pendingNonce(root), "the attempt record names this update");
  assert.equal(fs.existsSync(abs(root, firstStart.EXIT_REL)), false, "no exit record until the boot ends");
});

test("an untouched world starts on the stat check alone (no re-hash)", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const { result } = guardStart(root);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.firstStart.verified, "stat");
});

test("a second start of the same nonce skips the byte check (the first boot wrote the world)", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  guardStart(root);
  playMarker(root); // the first boot saved something
  const { result } = guardStart(root);
  assert.equal(result.ok, true, "a restart after a first attempt is not refused for the changed world");
  assert.equal(result.firstStart.verified, null, "no byte re-check after the first attempt");
});

test("a non-fast pending update boots exactly as before (no lineage, no attempt record)", async (t) => {
  const root = makeInstall(t);
  // fw5 join j2: a files-only release is fast now (lineage receipt); this row needs a FULL-class one.
  const pkg = makePackage(t, { guard: true, marketSource: true });
  const done = await update.updateInstall(root, pkg, { yes: true, deps: fakeDeps(), now: nextNow() });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const { result, spawns } = guardStart(root);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.firstStart, undefined, "no first-start machinery without a lineage receipt");
  assert.deepEqual(spawns, []);
  assert.equal(fs.existsSync(abs(root, firstStart.ATTEMPT_REL)), false);
});

// ---------------------------------------------------------------------------------------------
// B3/B4/B5: what the watcher does with one boot's exit.

test("B3: a boot that dies before ready is rolled back automatically, byte-equal, with a safety backup", async (t) => {
  const { root, before, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  playMarker(root); // the failed boot had already saved something
  const attempt = firstStart.readAttempt(root);
  exitRecordFor(root, attempt, { exitCode: 3 });
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.deepEqual(comparableSnapshot(root), before, "data and program files are back to before the update");
  assert.ok(deps.backup.listBackups(root).some((b) => b.kind === "pre-restore"), "a safety backup of the played data was taken first");
  const rollback = JSON.parse(readText(root, firstStart.AUTO_ROLLBACK_REL));
  assert.equal(rollback.nonce, attempt.nonce);
  assert.equal(rollback.reason, "red-start");
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), /rolled back automatically after a failed first start/);
  assert.equal(firstStart.readPendingLineage(root), null, "the pending receipt is gone with the undo");
  const view = deadView(root, deps);
  assert.equal(view.outcome, "rolled-back-red-start");
  assert.equal(view.next, null);
});

test("B4: SIGTERM before ready is a user stop: no rollback, the update stays pending", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  playMarker(root);
  const attempt = firstStart.readAttempt(root);
  exitRecordFor(root, attempt, { exitCode: 0, userStop: true });
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "stopped-before-ready", JSON.stringify(outcome));
  assert.equal(firstStart.readPendingLineage(root) !== null, true, "still pending");
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false, "no auto-rollback");
  const marker = new DatabaseSync(abs(root, WORLD), { readOnly: true });
  assert.equal(marker.prepare("SELECT 1 FROM played_marker").get() !== undefined, true, "the played data was not restored away");
  marker.close();
  assert.equal(deadView(root, deps).outcome, "stopped-before-ready");
});

test("B5: no exit record (kill -9, power cut) is unknown: no rollback, status says start again or undo", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const attempt = firstStart.readAttempt(root);
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "unknown-exit", JSON.stringify(outcome));
  assert.equal(firstStart.readPendingLineage(root) !== null, true, "still pending");
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false, "an unknown exit never rolls back");
  const view = deadView(root, deps);
  assert.equal(view.outcome, "unknown-exit");
  assert.match(view.lines.join(" "), /Start the game again/);
  assert.match(view.next, /undo-update --backup/);
});

test("B5b: an exit record from an older boot is unknown for the current attempt", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  const { processRef } = guardStart(root);
  const stale = firstStart.readAttempt(root);
  exitRecordFor(root, stale, { exitCode: 3 });
  guardStart(root); // a newer boot overwrote the attempt record
  const attempt = firstStart.readAttempt(root);
  assert.notEqual(attempt.pid, stale.pid);
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "unknown-exit", JSON.stringify(outcome));
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false);
});

// ---------------------------------------------------------------------------------------------
// B6/B6b/B6c: the GREEN cases and their limits.

test("B6: ready plus 10 stable minutes while running confirms automatically", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  assert.equal(firstStart.STABILITY_MS, 10 * 60 * 1000, "the design's stability window");
  const outcome = await watch(root, attempt, { deps, isAlive: () => true, stabilityMs: 0 });
  assert.equal(outcome.done, "confirmed-auto", JSON.stringify(outcome));
  assert.equal(pinnedOf(deps, root, done.backup.name), false, "the pin is released");
  const record = JSON.parse(readText(root, firstStart.AUTO_CONFIRM_REL));
  assert.equal(record.nonce, attempt.nonce);
  assert.equal(record.backup, done.backup.name);
  const log = fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8");
  assert.match(log, new RegExp(`confirmed automatically after a good first start.*undo-update --backup ${done.backup.name}`));
  assert.match(log, /keep rule: 2 newest/);
});

test("B6b: a crash after ready but before GREEN is RED: the update is rolled back (coordinator ruling)", async (t) => {
  const { root, before, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, exitCode: 1, userStop: false }); // crash at ready + 1 min
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.equal(outcome.trigger, "crash-after-ready");
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL)), false, "a crash is not a good first start");
  const rollback = JSON.parse(readText(root, firstStart.AUTO_ROLLBACK_REL));
  assert.equal(rollback.nonce, attempt.nonce);
  assert.equal(rollback.trigger, "crash-after-ready");
  assert.deepEqual(comparableSnapshot(root), before, "data and program files are back to before the update");
  assert.equal(firstStart.readPendingLineage(root), null);
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), /crashed after readiness/);
  assert.equal(deadView(root, deps).outcome, "rolled-back-red-start");
});

test("B6d: an exit 0 before ready (no user stop) is stopped-before-ready: no rollback, no confirm", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const attempt = firstStart.readAttempt(root);
  exitRecordFor(root, attempt, { exitCode: 0, userStop: false });
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "stopped-before-ready", JSON.stringify(outcome));
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false);
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL)), false);
  assert.equal(pinnedOf(deps, root, done.backup.name), true);
  assert.equal(firstStart.readPendingLineage(root) !== null, true);
});

test("B6 stop case: a clean stop after ready confirms automatically", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, userStop: true, exitCode: 0 });
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "confirmed-auto", JSON.stringify(outcome));
  assert.equal(pinnedOf(deps, root, done.backup.name), false);
  assert.equal(firstStart.readPendingLineage(root), null, "the confirm cleared the receipts");
});

test("B6 refused case: a refused readiness publish is red evidence even on a clean exit", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  playMarker(root);
  const attempt = firstStart.readAttempt(root);
  exitRecordFor(root, attempt, { exitCode: 0, readyRefusedCode: "LU_WORLD_WITNESS_REFUSED" });
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
});

test("B6c: a watcher that died is caught up by status (ready + clean stop confirms)", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, userStop: true, exitCode: 0 });
  // No watcher ran at all (a reboot killed it). The status path confirms instead.
  const caught = await firstStart.maybeCatchUpConfirm(root, { deps, isAlive: () => false, ...seams(root) });
  assert.equal(caught.checked, true, JSON.stringify(caught));
  assert.equal(caught.confirmed, true);
  assert.equal(pinnedOf(deps, root, done.backup.name), false);
  const record = JSON.parse(readText(root, firstStart.AUTO_CONFIRM_REL));
  assert.equal(record.nonce, attempt.nonce);
  const again = await firstStart.maybeCatchUpConfirm(root, { deps, isAlive: () => false, ...seams(root) });
  assert.equal(again.checked, false, "an already-confirmed nonce is not confirmed twice");
  assert.equal(deadView(root, deps).outcome, "confirmed-auto");
});

test("B6c negative: a crashed-after-ready boot is NOT caught up as a confirm", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, exitCode: 1, userStop: false });
  const caught = await firstStart.maybeCatchUpConfirm(root, { deps, isAlive: () => false, ...seams(root) });
  assert.equal(caught.checked, false, JSON.stringify(caught));
  assert.equal(pinnedOf(deps, root, done.backup.name), true);
});

// ---------------------------------------------------------------------------------------------
// B7/B8: the existing confirm gate and the once-only rollback.

test("B7: confirm-update with no start still refuses STARTUP_NOT_READY on a fast pending update", async (t) => {
  const { root, done, deps } = await fastUpdatedInstall(t);
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.refusals[0].code, "STARTUP_NOT_READY", JSON.stringify(confirmed.refusals));
  assert.equal(pinnedOf(deps, root, done.backup.name), true, "the rollback backup stays pinned");
  assert.equal(firstStart.readPendingLineage(root) !== null, true, "the update is still pending");
});

test("B8: a second red for the same nonce never rolls back twice", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  playMarker(root);
  const attempt = firstStart.readAttempt(root);
  exitRecordFor(root, attempt, { exitCode: 3 });
  const first = await watch(root, attempt, { deps });
  assert.equal(first.done, "rolled-back-red-start", JSON.stringify(first));
  const safetyBackups = () => deps.backup.listBackups(root).filter((b) => b.kind === "pre-restore").length;
  const afterFirst = safetyBackups();
  // A stale red record for the same nonce arrives again (a second watcher, a late record).
  exitRecordFor(root, attempt, { exitCode: 3 });
  const second = await firstStart.autoRollbackAfterRedStart(root, { nonce: attempt.nonce, backupName: first.backup, deps });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyRolledBack, true, "the nonce is known as rolled back");
  assert.equal(safetyBackups(), afterFirst, "no second safety backup");
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "no-pending", "the watcher exits on the cleared receipt");
});

// ---------------------------------------------------------------------------------------------
// The production wiring: the guard spawns the real detached watcher; a red start of a real
// child process rolls back through the real CLI with real deps.

// Five free loopback ports (never the owner's 26000/40110: his server may be up while this runs).
async function freePorts(count) {
  const servers = [];
  const ports = [];
  for (let i = 0; i < count; i += 1) {
    const server = net.createServer();
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    servers.push(server);
    ports.push(server.address().port);
  }
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

test("end to end: the real guard spawns the real watcher CLI and a red first start rolls back", async (t) => {
  const { root, done } = await fastUpdatedInstall(t);
  t.after(() => killProcessesOf([root])); // the detached first-start-watch never outlives this row
  const [game, gateway, images, marketHttp, marketRpc] = await freePorts(5);
  for (const port of [game, gateway, images, marketHttp, marketRpc]) assert.ok(![26000, 26001, 26002, 40110, 40111].includes(port));
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: game }, gateway: { microservicesPort: gateway },
    images: { imageServerUrl: `http://127.0.0.1:${images}/` }, mine: "player" }, null, 2));
  writeFile(root, "externalservices/market-server/config/market-server.local.toml",
    `[network]\r\nport = ${marketHttp}\r\n\r\n[rpc]\r\nenabled = true\r\nport = ${marketRpc}\r\n\r\n[storage]\r\ndatabase_path = "data/generated/market.sqlite"\r\n`);
  writeFile(root, "server/index.js", "\"use strict\";\n" +
    "const path = require(\"path\");\n" +
    "const luUpdateGuard = require(path.join(__dirname, \"./src/_secondary/luUpdateGuard\"));\n" +
    "luUpdateGuard.enforceAtStart(require(path.join(__dirname, \"./src/gameStore/storeRoot\")).resolveStoreRoot(),\n" +
    "  { installRoot: path.join(__dirname, \"..\") });\n" +
    "console.log(\"BOOT RAN\");\n" +
    "process.exit(3);\n");
  const boot = spawnSync(process.execPath, [abs(root, "server/index.js")], { cwd: abs(root, "server"), encoding: "utf8", timeout: 60000 });
  assert.equal(boot.status, 3, boot.stdout + boot.stderr);
  assert.match(boot.stdout, /BOOT RAN/);
  const attempt = firstStart.readAttempt(root);
  assert.equal(attempt.nonce, pendingNonce(root));
  const exitRecord = firstStart.readExitRecord(root);
  assert.equal(exitRecord.exitCode, 3, "the guard's exit hook recorded the red exit");
  assert.equal(exitRecord.ready, false);
  assert.equal(exitRecord.userStop, false);
  // The detached watcher child polls, sees the red exit, and runs the real undo-update.
  const deadline = Date.now() + 90000;
  while (!fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), true, "the real watcher rolled the update back");
  const rollback = JSON.parse(readText(root, firstStart.AUTO_ROLLBACK_REL));
  assert.equal(rollback.nonce, attempt.nonce);
  assert.equal(rollback.backup, done.backup.name);
  assert.equal(firstStart.readPendingLineage(root), null, "the undo cleared the pending receipt");
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), /rolled back automatically after a failed first start/);
});

test("the CLIs expose first-start-watch and the status fields", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const luTool = require("../../tools/lu-update.js");
  const out = [];
  const code = await luTool.main(["status", "--install", root, "--json"], {
    write: (text) => out.push(text), updateDeps: deps, interactive: false,
  });
  assert.equal(code, 0);
  const status = JSON.parse(out.join(""));
  assert.equal(status.firstStart.outcome, "unknown-exit", "the fake boot's pid is dead with no exit record");
  assert.equal(status.firstStart.nonce, pendingNonce(root));
  assert.match(status.firstStart.next, /undo-update --backup/);
  const updateCli = require("../../tools/lu-update/updateCli.js");
  const lines = [];
  const io = { out: (line) => lines.push(line), err: (line) => lines.push(line), stdin: { isTTY: false }, stdout: {} };
  assert.equal(await updateCli.run(["status", "--install", root], { deps, io }), 0);
  assert.match(lines.join("\n"), /first start/i);
  assert.equal(await updateCli.run(["first-start-watch", "--help"], { deps, io }), 0);
  assert.match(lines[lines.length - 1], /first-start-watch --install/);
  assert.equal(await updateCli.run(["first-start-watch", "--install", root], { deps, io }), 2, "a watcher without --pid/--nonce refuses");
});

// ---------------------------------------------------------------------------------------------
// Fix round 1 (fw5 piece B r2): lineage ino, -wal, retry re-check, refusal evidence, ERR lines,
// not-ready timeout, stability and attempt-record bites, market doctor (design rulings 2/2c).

// An ERR line exactly as the server logger writes it ("[iso] [pid N] [ERR] message").
function serverErrLine(pid, at, message = "boom") {
  return `[${new Date(at).toISOString()}] [pid ${pid}] [ERR] ${message}\n`;
}
function appendServerLog(root, text) {
  const file = abs(root, SERVER_LOG_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
}
const attemptMs = (attempt) => Date.parse(attempt.bootStartedAt);

test("F1 ino: piece A's string form (even beyond 2^53) and the number form are read; a mismatch still refuses", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const base = worldLineage(root);
  const huge = { ...base, world: { ...base.world, ino: "18446744073709551000" } };
  worldReadiness.validateLineage(huge); // an inode beyond 2^53 only fits as a string
  const asNumber = { ...base, world: { ...base.world, ino: Number(base.world.ino) } };
  worldReadiness.validateLineage(asNumber);
  assert.throws(() => worldReadiness.validateLineage({ ...base, world: { ...base.world, ino: 1.5 } }), /Invalid lineage world ino/);
  assert.throws(() => worldReadiness.validateLineage({ ...base, world: { ...base.world, ino: "x1" } }), /Invalid lineage world ino/);
  markFastPending(root, asNumber);
  const { result } = guardStart(root);
  assert.equal(result.ok, true, `a number-form ino of a real stat equals its string form: ${JSON.stringify(result)}`);
  assert.equal(result.firstStart.verified, "stat", "equal stat identity, no re-hash");
});

test("F4 -wal: a -wal removed or changed after the update refuses the first start", async (t) => {
  for (const mutate of [(wal) => fs.unlinkSync(wal), (wal) => fs.writeFileSync(wal, Buffer.alloc(4096, 9))]) {
    const { root } = await fastUpdatedInstall(t);
    const wal = `${abs(root, WORLD)}-wal`;
    fs.writeFileSync(wal, Buffer.alloc(4096, 7)); // rows that live only in the -wal at snapshot time
    markFastPending(root);
    assert.equal(typeof JSON.parse(readText(root, worldReadiness.PENDING_REL)).lineage.world.walSha256, "string");
    mutate(wal);
    const refused = guardStart(root);
    assert.equal(refused.result.ok, false, "the -wal differs from the lineage: refused");
    assert.equal(refused.result.code, "WORLD_CHANGED_SINCE_UPDATE");
    assert.match(refused.result.message, /-wal/);
    assert.deepEqual(refused.spawns, []);
  }
  const { root } = await fastUpdatedInstall(t);
  const wal = `${abs(root, WORLD)}-wal`;
  fs.writeFileSync(wal, Buffer.alloc(4096, 7));
  markFastPending(root);
  assert.equal(guardStart(root).result.ok, true, "the same -wal bytes start");
});

test("F4b -wal: a snapshot without a -wal refuses a -wal that appeared; an empty one is fine", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const wal = `${abs(root, WORLD)}-wal`;
  fs.rmSync(wal, { force: true });
  markFastPending(root);
  assert.equal(JSON.parse(readText(root, worldReadiness.PENDING_REL)).lineage.world.walSha256, null);
  fs.writeFileSync(wal, "");
  assert.equal(guardStart(root).result.ok, true, "an empty -wal holds no rows");
  fs.rmSync(abs(root, firstStart.ATTEMPT_REL));
  fs.writeFileSync(wal, Buffer.alloc(64, 1));
  const refused = guardStart(root);
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.message, /-wal appeared/);
});

test("F2 an old watcher's rollback retry never undoes an update whose later start was good and confirmed", async (t) => {
  const control = { serverRunning: false };
  const { root, deps } = await fastUpdatedInstall(t, { deps: fakeDeps(control) });
  guardStart(root);
  const attempt1 = firstStart.readAttempt(root);
  const backupName = JSON.parse(readText(root, worldReadiness.PENDING_REL)).backup.name;
  exitRecordFor(root, attempt1, { exitCode: 3 });
  control.serverRunning = true; // the user restarted at once: boot 2 is up (port open)
  let simulated = false;
  const rolled = await firstStart.autoRollbackAfterRedStart(root, { nonce: attempt1.nonce, backupName, deps, attempt: attempt1,
    pollMs: 1, rollbackWaitMs: 60000,
    sleep: bounded(async () => {
      if (simulated) return;
      simulated = true;
      guardStart(root); // boot 2: guard
      const { attempt: attempt2 } = await publishFastReady(root);
      exitRecordFor(root, attempt2, { ready: true, userStop: true, exitCode: 0 });
      control.serverRunning = false;
      const w2 = await watch(root, attempt2, { deps });
      assert.equal(w2.done, "confirmed-auto", JSON.stringify(w2));
    }) });
  assert.equal(simulated, true);
  assert.equal(rolled.ok, false, `the old watcher must not report a rollback: ${JSON.stringify(rolled)}`);
  assert.ok(["no-pending", "confirmed", "superseded"].includes(rolled.skipped), JSON.stringify(rolled));
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false, "no rollback record");
  assert.equal(deps.backup.listBackups(root).filter((b) => b.kind === "pre-restore").length, 0, "no safety backup: nothing was undone");
});

test("F2b a retry whose boot was superseded by a newer start (not yet confirmed) stops too", async (t) => {
  const control = { serverRunning: false };
  const { root, deps } = await fastUpdatedInstall(t, { deps: fakeDeps(control) });
  control.serverRunning = true;
  guardStart(root);
  const attempt1 = firstStart.readAttempt(root);
  const backupName = JSON.parse(readText(root, worldReadiness.PENDING_REL)).backup.name;
  exitRecordFor(root, attempt1, { exitCode: 3 });
  const rolled = await firstStart.autoRollbackAfterRedStart(root, { nonce: attempt1.nonce, backupName, deps, attempt: attempt1,
    pollMs: 1, rollbackWaitMs: 60000, sleep: bounded(async () => { guardStart(root); }) });
  assert.equal(rolled.skipped, "superseded", JSON.stringify(rolled));
  assert.equal(firstStart.readPendingLineage(root) !== null, true, "the update is still pending for the newer boot");
});

test("F3 a prepareReady refusal in the REAL publishAfterBind is recorded red, then rolled back through the exit hook", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  const handlers = {};
  const processRef = { pid: 481301, exitCode: null, on(event, fn) { handlers[event] = fn; } };
  guardStart(root, { processRef });
  const attempt = firstStart.readAttempt(root);
  const published = await luUpdateGuard.publishAfterBind({ installRoot: root, processRef, worldPath: abs(root, WORLD),
    listenerBound: true, bootOutcome: { ran: true, done: true, persistenceSettled: true, error: "boot step threw" } });
  assert.equal(published.ok, false);
  assert.equal(published.code, "LU_WORLD_WITNESS_REFUSED");
  const live = firstStart.readExitRecord(root);
  assert.equal(live.readyRefusedCode, "LU_WORLD_WITNESS_REFUSED", "recorded the moment it was refused (recorder first)");
  assert.equal(live.live, true);
  // The refusal alone (the process still runs) is red evidence for a watcher that sees it.
  const server = runningUntilWaited();
  const alive = await watch(root, attempt, { deps, isAlive: server.isAlive, sleep: server.sleep });
  assert.equal(alive.done, "rolled-back-red-start", JSON.stringify(alive));
  assert.equal(alive.trigger, "ready-refused");
});

test("F3b the refusal also survives a clean stop through the real exit hook", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  const handlers = {};
  const processRef = { pid: 481302, exitCode: null, on(event, fn) { handlers[event] = fn; } };
  guardStart(root, { processRef });
  const attempt = firstStart.readAttempt(root);
  await luUpdateGuard.publishAfterBind({ installRoot: root, processRef, worldPath: abs(root, WORLD),
    listenerBound: true, bootOutcome: { ran: true, done: true, persistenceSettled: true, error: "boot step threw" } });
  handlers.SIGTERM && handlers.SIGTERM(); // a user stop after the refusal
  processRef.exitCode = 0;
  handlers.exit(0);
  const record = firstStart.readExitRecord(root);
  assert.equal(record.live, undefined, "the exit hook wrote the final record");
  assert.equal(record.readyRefusedCode, "LU_WORLD_WITNESS_REFUSED");
  const outcome = await watch(root, attempt, { deps });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
});

test("F6 ERR: an ERROR line of this boot before GREEN rolls the update back, whatever else looks good", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  const start = attemptMs(attempt);
  appendServerLog(root, serverErrLine(attempt.pid, start + 1000, "[Market] settlement exploded"));
  const server = runningUntilWaited();
  const outcome = await watch(root, attempt, { deps, isAlive: server.isAlive, sleep: server.sleep, stabilityMs: 0 });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.equal(outcome.trigger, "error-line");
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), /ERROR line during the first start/);
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL)), false, "an ERR line is never confirmed");
});

test("F6b ERR: lines of another pid, from before the boot, or non-ERR lines do not count; a clean log confirms", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  const start = attemptMs(attempt);
  appendServerLog(root, serverErrLine(attempt.pid + 1, start + 1000) + serverErrLine(attempt.pid, start - 60000) +
    `[${new Date(start + 2000).toISOString()}] [pid ${attempt.pid}] [WRN] warning only\n` +
    `[${new Date(start + 2500).toISOString()}] [pid ${attempt.pid}] [LOG] mentions [ERR] inside text\n`);
  const outcome = await watch(root, attempt, { deps, isAlive: () => true, stabilityMs: 0 });
  assert.equal(outcome.done, "confirmed-auto", JSON.stringify(outcome));
});

test("F6c ERR: a line appended later (while the server runs) and one in a rotated archive both count", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  const start = attemptMs(attempt);
  const archive = abs(root, "_local/logs/server.2026-12-15_10.log");
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, serverErrLine(attempt.pid, start + 500, "before the rotation"));
  const server = runningUntilWaited();
  const outcome = await watch(root, attempt, { deps, isAlive: server.isAlive, sleep: server.sleep, stabilityMs: 0 });
  assert.equal(outcome.done, "rolled-back-red-start", `an archive ERR line counts: ${JSON.stringify(outcome)}`);
});

test("F6d ERR: a line written between two polls is seen by the next poll (incremental read)", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt, receipt } = await publishFastReady(root);
  const start = attemptMs(attempt);
  appendServerLog(root, `[${new Date(start + 10).toISOString()}] [pid ${attempt.pid}] [LOG] fine\n`);
  let polls = 0;
  const outcome = await firstStart.watchFirstStart({ installRoot: root, pid: attempt.pid, nonce: attempt.nonce, deps,
    isAlive: () => polls < 3, pollMs: 1, ...seams(root), nowMs: () => Date.parse(receipt.readyAt) + 60000,
    sleep: bounded(async () => { polls += 1; if (polls === 2) appendServerLog(root, serverErrLine(attempt.pid, start + 20000)); }) });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.equal(outcome.trigger, "error-line");
  assert.ok(polls >= 2);
});

test("F6e not-ready: a start still not ready after max(15 min, 3x the last ready time) is red; before it, not", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const attempt = firstStart.readAttempt(root);
  assert.equal(firstStart.notReadyTimeoutMs(root), 15 * 60 * 1000, "the 15 minute floor (never 30 s)");
  const run = async (minutes, server = { isAlive: () => true, sleep: async () => { throw new Error("stop polling"); } }) =>
    firstStart.watchFirstStart({ installRoot: root, pid: attempt.pid, nonce: attempt.nonce, deps,
      isAlive: server.isAlive, pollMs: 1, ...seams(root), nowMs: () => attemptMs(attempt) + minutes * 60000, sleep: server.sleep });
  await assert.rejects(run(14), /stop polling/, "14 minutes in: still waiting (the owner world needs 339 s)");
  const outcome = await run(16, runningUntilWaited());
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.equal(outcome.trigger, "not-ready");
});

test("F6f not-ready: the timeout is 3x the last measured ready time when that is longer than 15 minutes", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  assert.equal(firstStart.notReadyTimeoutMs(root), 900000);
  writeFile(root, firstStart.AUTO_CONFIRM_REL, `${JSON.stringify({ format: 1, nonce: "old", backup: "b", confirmedAt: "x", readyMs: 339000 * 2 })}\n`);
  assert.equal(firstStart.notReadyTimeoutMs(root), 3 * 678000, "3 x 678 s = 33.9 min beats the floor");
  writeFile(root, firstStart.AUTO_CONFIRM_REL, `${JSON.stringify({ format: 1, nonce: "old", backup: "b", confirmedAt: "x", readyMs: 339000 })}\n`);
  assert.equal(firstStart.notReadyTimeoutMs(root), 1017000, "today's owner world: 3 x 339 s = 17 min");
  assert.equal(firstStart.notReadyTimeoutMs(root, { notReadyTimeoutMs: 1234 }), 1234, "the seam");
});

test("M6s the 10 minute stability window: no auto-confirm one minute before it, confirm at it", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt, receipt } = await publishFastReady(root);
  const readyAt = Date.parse(receipt.readyAt);
  let clock = readyAt;
  const confirmedAt = [];
  const outcome = await firstStart.watchFirstStart({ installRoot: root, pid: attempt.pid, nonce: attempt.nonce, deps,
    isAlive: () => true, pollMs: 1, ...seams(root), nowMs: () => clock,
    sleep: bounded(async () => { clock += 60000; confirmedAt.push(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL))); }) });
  assert.equal(outcome.done, "confirmed-auto", JSON.stringify(outcome));
  assert.equal(clock - readyAt, 10 * 60000, "confirmed exactly when 10 minutes had passed (default window)");
  assert.equal(confirmedAt.some(Boolean), false, "nothing was confirmed earlier");
  assert.equal(confirmedAt.length, 10);
});

test("M10 the in-server attempt-record check: a boot without its own attempt record cannot publish readiness", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const bootStartedAt = new Date().toISOString();
  const observation = { worldPath: abs(root, WORLD), listenerBound: true,
    bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt };
  const none = worldReadiness.prepareReady(root, observation);
  assert.equal(none.ok, false, "no attempt record at all");
  assert.match(none.message, /no first-start attempt record/);
  firstStart.writeAttemptRecord(root, { nonce: pendingNonce(root), pid: process.pid + 1, bootStartedAt });
  assert.equal(worldReadiness.prepareReady(root, observation).ok, false, "another pid's record");
  firstStart.writeAttemptRecord(root, { nonce: pendingNonce(root), pid: process.pid, bootStartedAt: new Date(Date.now() - 5000).toISOString() });
  assert.equal(worldReadiness.prepareReady(root, observation).ok, false, "another boot's record");
  firstStart.writeAttemptRecord(root, { nonce: "other-nonce-0000000000", pid: process.pid, bootStartedAt });
  assert.equal(worldReadiness.prepareReady(root, observation).ok, false, "another update's record");
  firstStart.writeAttemptRecord(root, { nonce: pendingNonce(root), pid: process.pid, bootStartedAt });
  assert.equal(worldReadiness.prepareReady(root, observation).ok, true, "this boot's record");
});

test("B9 the fingerprint branch keeps the population check: a world without its population gets no ready", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const bootStartedAt = new Date().toISOString();
  firstStart.writeAttemptRecord(root, { nonce: pendingNonce(root), pid: process.pid, bootStartedAt });
  const db = new DatabaseSync(abs(root, WORLD));
  try { db.exec("DELETE FROM npcRuntimeState"); } finally { db.close(); }
  const refused = worldReadiness.prepareReady(root, { worldPath: abs(root, WORLD), listenerBound: true,
    bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt });
  assert.equal(refused.ok, false, "no completed NPC population = no readiness witness");
  assert.match(refused.message, /population/i);
});

test("B10 market doctor: ready + 10 minutes is not GREEN while the market does not answer; it is when it does", async (t) => {
  const { root, deps, done: upd } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  let answers = false;
  let polls = 0;
  const outcome = await firstStart.watchFirstStart({ installRoot: root, pid: attempt.pid, nonce: attempt.nonce, deps,
    isAlive: () => true, pollMs: 1, stabilityMs: 0, serverLogPath: abs(root, SERVER_LOG_REL),
    marketProbe: { diagnostics: async () => answers, exitCode: () => null },
    sleep: bounded(async () => { polls += 1; assert.equal(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL)), false); if (polls === 3) answers = true; }) });
  assert.equal(outcome.done, "confirmed-auto", JSON.stringify(outcome));
  assert.equal(polls, 3, "three polls with a silent market, then GREEN");
  assert.equal(pinnedOf(deps, root, upd.backup.name), false);
});

test("B10b market doctor: a clean stop with a silent market is not confirmed (stays pending, never rolled back)", async (t) => {
  const { root, deps, done: upd } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, userStop: true, exitCode: 0 });
  const outcome = await watch(root, attempt, { deps, ...seams(root, { market: false }) });
  assert.equal(outcome.done, "ready-market-silent", JSON.stringify(outcome));
  assert.equal(pinnedOf(deps, root, upd.backup.name), true);
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_ROLLBACK_REL)), false);
  const caught = await firstStart.maybeCatchUpConfirm(root, { deps, isAlive: () => false, ...seams(root, { market: false }) });
  assert.equal(caught.checked, false, "the catch-up uses the same gate");
});

test("B10c market doctor: a market exit code != 0 before GREEN is red and rolls back", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  const server = runningUntilWaited();
  const outcome = await watch(root, attempt, { deps, isAlive: server.isAlive, sleep: server.sleep, stabilityMs: 0, ...seams(root, { marketExit: 101 }) });
  assert.equal(outcome.done, "rolled-back-red-start", JSON.stringify(outcome));
  assert.equal(outcome.trigger, "market-exit");
});

test("F7 a reused pid after the server exited does not keep a dead boot 'alive' into an auto-confirm", async (t) => {
  const { root, deps } = await fastUpdatedInstall(t);
  guardStart(root);
  const { attempt } = await publishFastReady(root);
  exitRecordFor(root, attempt, { ready: true, exitCode: 1, userStop: false }); // crashed; the OS handed the pid to another process
  const outcome = await watch(root, attempt, { deps, isAlive: () => true, stabilityMs: 0 });
  assert.equal(outcome.done, "rolled-back-red-start", `the exit record beats the reused pid: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.trigger, "crash-after-ready");
  assert.equal(fs.existsSync(abs(root, firstStart.AUTO_CONFIRM_REL)), false);
});

// ---------------------------------------------------------------------------------------------
// Fix round 2 (fw5 piece B r3): RED while the server keeps running, an empty -wal, test hygiene.

test("F8 RED while the server keeps running: the 15 minute undo bound starts when the server has stopped", async (t) => {
  const control = { serverRunning: false };
  const { root, before, deps } = await fastUpdatedInstall(t, { deps: fakeDeps(control) });
  control.serverRunning = true; // the owner's server keeps running after the update
  guardStart(root);
  const { attempt, receipt } = await publishFastReady(root);
  appendServerLog(root, serverErrLine(attempt.pid, attemptMs(attempt) + 1000, "[Market] settlement exploded"));
  playMarker(root);
  let clock = Date.parse(receipt.readyAt);
  const server = { alive: true };
  const stoppedAt = clock + 40 * 60000; // the owner plays 40 minutes after the RED, far past 15
  let waited = 0;
  const outcome = await watch(root, attempt, { deps, isAlive: () => server.alive, stabilityMs: 0, nowMs: () => clock,
    rollbackWaitMs: 100, pollMs: 60000, // the bound is 100 ms here; every poll costs 5 ms of real time
    sleep: bounded(async () => {
      waited += 1;
      clock += 60000;
      await new Promise((resolve) => setTimeout(resolve, 5)); // a pre-fix watcher counts real time against its bound
      if (clock >= stoppedAt) { server.alive = false; control.serverRunning = false; }
    }) });
  assert.equal(outcome.done, "rolled-back-red-start", `a player past the bound still gets the rollback when he stops: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.trigger, "error-line");
  assert.ok(waited >= 39, `it waited for the server to exit (${waited} polls)`);
  assert.deepEqual(comparableSnapshot(root), before);
});

test("F8b after the server has stopped, a lease that never clears still ends at the 15 minute bound (reported, not hung)", async (t) => {
  const control = { serverRunning: false };
  const { root, deps } = await fastUpdatedInstall(t, { deps: fakeDeps(control) });
  control.serverRunning = true; // stays blocked even after the server process exits
  guardStart(root);
  const { attempt, receipt } = await publishFastReady(root);
  appendServerLog(root, serverErrLine(attempt.pid, attemptMs(attempt) + 1000));
  let clock = Date.parse(receipt.readyAt);
  const server = { alive: true };
  const outcome = await watch(root, attempt, { deps, isAlive: () => server.alive, stabilityMs: 0, nowMs: () => clock,
    rollbackWaitMs: 15 * 60000, pollMs: 60000,
    sleep: bounded(async () => { clock += 60000; if (clock >= Date.parse(receipt.readyAt) + 5 * 60000) server.alive = false; }) });
  assert.equal(outcome.done, "rollback-refused", JSON.stringify(outcome));
  assert.equal(firstStart.readPendingLineage(root) !== null, true, "still pending, nothing changed");
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), /still blocked/);
});

test("F4c empty -wal: piece A records sha256 of 0 bytes; an untouched world with an empty -wal starts", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const wal = `${abs(root, WORLD)}-wal`;
  fs.writeFileSync(wal, "");
  markFastPending(root);
  const recorded = JSON.parse(readText(root, worldReadiness.PENDING_REL)).lineage.world.walSha256;
  assert.equal(recorded, require("node:crypto").createHash("sha256").digest("hex"), "sha of empty is a real hash");
  const started = guardStart(root);
  assert.equal(started.result.ok, true, JSON.stringify(started.result));
  assert.equal(started.result.firstStart.verified, "stat");
  // the same snapshot, the -wal since checkpointed away: still no rows either way
  fs.rmSync(abs(root, firstStart.ATTEMPT_REL));
  fs.rmSync(wal);
  assert.equal(guardStart(root).result.ok, true, "absent is as empty as empty");
  // rows that appeared in it are still refused
  fs.rmSync(abs(root, firstStart.ATTEMPT_REL));
  fs.writeFileSync(wal, Buffer.alloc(32, 5));
  const refused = guardStart(root);
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.code, "WORLD_CHANGED_SINCE_UPDATE");
});

// ---------------------------------------------------------------------------------------------
// Hygiene guards: bounded loops bite, and nothing of this file outlives it.

test("H1 the loop bound bites: a watcher that never ends fails the row instead of hanging", async () => {
  const sleep = bounded(async () => {}, 5);
  await assert.rejects(async () => { for (;;) await sleep(1); }, /not bounded/);
});

test("H2 the process guard sees a leftover first-start-watch of an install of this file", async (t) => {
  const { root } = await fastUpdatedInstall(t);
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "first-start-watch", "--install", root], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(processesOf([root]).some((p) => p.pid === child.pid), true, "the scan finds the leftover");
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(processesOf([root]).length, 0, "and finds nothing once it is gone");
});

test("H3 guard (last row): no child or detached process of this file's installs remains", async () => {
  const deadline = Date.now() + 15000;
  let left = processesOf(installRoots);
  while (left.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    left = processesOf(installRoots);
  }
  killProcessesOf(installRoots);
  assert.deepEqual(left, [], "a leftover watcher or child of this test file is still running");
});
