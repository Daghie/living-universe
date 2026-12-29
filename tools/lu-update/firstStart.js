"use strict";

// First-start verification, automatic rollback and automatic confirmation for a fast-class
// update (fw5 piece B, DESIGN-update-5min-20261215.md sec 2.4). A fast-class update never
// writes the world or the market, so the old "the checkpoint holds the nonce row" proof does
// not exist: the pending receipt instead carries a byte fingerprint of the world file
// (lineage.kind === "fingerprint"), the server-start guard verifies it before the store
// opens, and a detached watcher turns the outcome of that one boot into one of:
//
//   red   -> undo-update --yes --auto-red, an _local/lu-update/auto-rollback.json record and
//            one update.log line, on ANY of (owner Q1, fix round 1): an ERR line of this boot in
//            the server log before GREEN, a non-zero exit that was not a user stop before ready,
//            a refused readiness publish (prepareReady or publishReady), a market exit != 0, or
//            no ready receipt within max(15 min, 3x the last measured ready time);
//   green -> the existing confirm-update with --auto, an _local/lu-update/auto-confirm.json
//            record and one update.log line naming the backup and the rollback window
//            (ready receipt + 10 minutes stable, or a clean stop after ready; both with 0 ERR
//            lines and the market answering GET /v1/diagnostics 200);
//   none  -> nothing (unknown exits and user stops / clean exits before ready are never rolled
//            back automatically; status says what to do next).
//
// A crash (non-zero exit that was not a user stop) after ready but before GREEN is RED too
// (coordinator ruling, fw5 piece B r3): the update was never confirmed, so it is rolled back.
//
// Records (all small JSON under _local/lu-update/, none of them world writes):
//   first-start-attempt.json  written by the guard before the store opens, once per boot
//   first-start-exit.json     written by the guard's process "exit" hook, synchronously
//   auto-rollback.json        written by the watcher after a red start was rolled back
//   auto-confirm.json         written by the watcher after a good first start was confirmed
//
// The watcher is spawned detached by the guard (works with every launcher). If it dies
// (reboot, power cut), the next status/update/start runs the same GREEN check
// (maybeCatchUpConfirm below) so a good first start still confirms.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const worldReadiness = require("./worldReadiness.js");

const ATTEMPT_REL = "_local/lu-update/first-start-attempt.json";
const EXIT_REL = "_local/lu-update/first-start-exit.json";
const AUTO_ROLLBACK_REL = "_local/lu-update/auto-rollback.json";
const AUTO_CONFIRM_REL = "_local/lu-update/auto-confirm.json";
const UPDATE_LOG_REL = "_backup/lu-data/update.log";
// GREEN needs a ready receipt plus either a still-running server 10 minutes after ready or a
// clean stop after ready (owner answer Q3, design REV 2 sec 2.4).
const STABILITY_MS = 10 * 60 * 1000;
const POLL_MS = 5000;
// A killed server leaves a live maintenance lease for up to 10 minutes; the red-start
// rollback waits for the stopped checks inside this bound, then reports and gives up.
const ROLLBACK_WAIT_MS = 15 * 60 * 1000;
const SHUTDOWN_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]);
const RECORDER = Symbol.for("evejs.luFirstStartRecorder");
const ISO = () => new Date().toISOString();

function localPath(root, rel) { return path.join(path.resolve(root), ...rel.split("/")); }

function readJson(root, rel) {
  try {
    const file = localPath(root, rel);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function writeJsonSync(root, rel, value) {
  const file = localPath(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The pending world-upgrade receipt, only when it is a fast-class (fingerprint) one. */
function readPendingLineage(root) {
  const pending = readJson(root, worldReadiness.PENDING_REL);
  if (!pending || pending.phase !== "pending" || !pending.lineage || pending.lineage.kind !== "fingerprint") return null;
  return pending;
}

function readAttempt(root) {
  const attempt = readJson(root, ATTEMPT_REL);
  return attempt && attempt.format === 1 && typeof attempt.nonce === "string" && Number.isInteger(attempt.pid) &&
    typeof attempt.bootStartedAt === "string" ? attempt : null;
}

function readExitRecord(root) {
  const record = readJson(root, EXIT_REL);
  return record && record.format === 1 && typeof record.nonce === "string" && Number.isInteger(record.pid) &&
    typeof record.bootStartedAt === "string" && typeof record.ready === "boolean" &&
    typeof record.userStop === "boolean" ? record : null;
}

/** True when the exit record was written by the boot the attempt record names. */
function exitMatchesAttempt(record, attempt) {
  return Boolean(record && attempt && record.nonce === attempt.nonce && record.pid === attempt.pid &&
    record.bootStartedAt === attempt.bootStartedAt);
}

function readyReceipt(root, nonce) {
  const ready = readJson(root, worldReadiness.READY_REL);
  return ready && ready.phase === "ready" && ready.nonce === nonce ? ready : null;
}

function autoRolledBackFor(nonce, root) {
  const record = readJson(root, AUTO_ROLLBACK_REL);
  return record && record.nonce === nonce ? record : null;
}

function autoConfirmedFor(nonce, root) {
  const record = readJson(root, AUTO_CONFIRM_REL);
  return record && record.nonce === nonce ? record : null;
}

function isPidAlive(pid, options = {}) {
  if (typeof options.isAlive === "function") return options.isAlive(pid);
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function appendUpdateLog(root, lines) {
  try {
    const file = localPath(root, UPDATE_LOG_REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, lines.map((line) => `${ISO()} ${line}\n`).join(""));
  } catch { /* the screen lines and the JSON records still name everything */ }
}

function readLuRelease(root) {
  const stamp = readJson(root, "config/lu-version.json");
  return stamp && typeof stamp.luRelease === "string" ? stamp.luRelease : "this update";
}

// The exact line the design pins for an automatic confirmation (sec 2.4, owner Q3).
function autoConfirmLine(root, at, backupName) {
  return `Update ${readLuRelease(root)} confirmed automatically after a good first start at ${at}. ` +
    `Rollback window: 'undo-update --backup ${backupName}' until the next update; the backup stays as the newest pre-update backup (keep rule: 2 newest).`;
}

// ---------------------------------------------------------------------------------------------
// The guard half: fingerprint check, attempt record, watcher spawn, exit recording.

function sha256FileInChunks(file) { return require("./fileHash").sha256FileStream(file); }

// sha256 of 0 bytes: what piece A records for an empty -wal at snapshot time (a real hash).
const EMPTY_SHA256 = crypto.createHash("sha256").digest("hex");

// { kind: "absent" | "empty" | "file", sha } of the world's -wal. An empty -wal is no content but
// it hashes like any file: the lineage may record sha256-of-empty for it.
function walFingerprint(boot) {
  const wal = `${boot}-wal`;
  try {
    const stat = fs.statSync(wal);
    if (!stat.isFile()) return { kind: "file", sha: "not-a-file" };
    return stat.size === 0 ? { kind: "empty", sha: EMPTY_SHA256 } : { kind: "file", sha: sha256FileInChunks(wal) };
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "absent", sha: null };
    throw error;
  }
}

/**
 * The world-file fingerprint of a fast-class update, checked before the store opens.
 * stat equal -> trusted without a re-read (ms); stat differs -> one full re-hash (~10 s on
 * the 3 GB owner world); bytes differ -> WORLD_CHANGED_SINCE_UPDATE. Never writes anything.
 */
function checkWorldLineage(root, { worldPath, lineage }) {
  const refuse = (detail) => ({
    ok: false, code: "WORLD_CHANGED_SINCE_UPDATE",
    message: `The saved world is not the one this update verified (${detail}).`,
  });
  try {
    const boot = path.resolve(worldPath);
    const named = path.isAbsolute(lineage.world.path) ? path.resolve(lineage.world.path)
      : path.resolve(root, lineage.world.path);
    if (named !== boot) return refuse("the update verified a different world file");
    // The -wal is part of the snapshot pair: committed rows can live only there. A -wal that is
    // missing, replaced or changed since the update is refused like a changed main file.
    const wal = walFingerprint(boot);
    const wantWal = lineage.world.walSha256 ?? null;
    // "sha of empty" is a real hash; an absent -wal holds as many rows (none) as an empty one.
    const haveWal = wal.kind === "absent" && wantWal === EMPTY_SHA256 ? EMPTY_SHA256 : wal.sha;
    if (wantWal === null ? wal.kind === "file" : haveWal !== wantWal) {
      return refuse(wantWal === null ? "a -wal appeared next to the world after the update"
        : `the world's -wal ${wal.kind === "absent" ? "was removed" : "changed"} after the update`);
    }
    const stat = fs.statSync(boot, { bigint: true });
    const statEqual = String(stat.ino) === String(lineage.world.ino) && Number(stat.size) === lineage.world.size &&
      String(stat.mtimeNs) === lineage.world.mtimeNs && String(stat.ctimeNs) === lineage.world.ctimeNs;
    if (statEqual) return { ok: true, verified: "stat" };
    if (sha256FileInChunks(boot) === lineage.world.sha256) return { ok: true, verified: "bytes", reHashed: true };
    return refuse("its file identity and bytes changed after the update was applied");
  } catch (error) {
    return refuse(`the world file could not be checked: ${error.message}`);
  }
}

function writeAttemptRecord(root, attempt) {
  writeJsonSync(root, ATTEMPT_REL, { format: 1, writtenAt: ISO(), ...attempt });
}

function writeExitRecord(root, record) {
  const file = localPath(root, EXIT_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Synchronous and plain: this runs inside process "exit". A torn or missing record is read
  // as "unknown" by the watcher, and an unknown start is never rolled back automatically.
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Installs the per-process first-start recorder: user-stop signals and the readiness publish
 * outcome are noted in memory, and one "exit" hook writes them next to the attempt record.
 * Replacing the recorder (a second guard call with its own lineage receipt) is safe: the exit
 * hook always writes whatever the current recorder says.
 */
function installFirstStartRecorder(processRef, { installRoot, attempt }) {
  const state = { userStop: false, ready: false, readyAt: null, readyRefusedCode: null, readyRefused: null };
  if (!processRef[RECORDER]) {
    for (const signal of SHUTDOWN_SIGNALS) {
      try { processRef.on(signal, () => { if (processRef[RECORDER]) processRef[RECORDER].state.userStop = true; }); }
      catch { /* a platform without the signal keeps the exit code as its stop evidence */ }
    }
    processRef.on("exit", (code) => {
      const recorder = processRef[RECORDER];
      if (!recorder) return;
      try {
        writeExitRecord(recorder.installRoot, {
          format: 1, ...recorder.attempt, at: ISO(), ready: recorder.state.ready, readyAt: recorder.state.readyAt,
          userStop: recorder.state.userStop,
          exitCode: typeof processRef.exitCode === "number" ? processRef.exitCode : (code ?? 0),
          readyRefusedCode: recorder.state.readyRefusedCode, readyRefused: recorder.state.readyRefused,
        });
      } catch { /* no record means "unknown", which never rolls back */ }
    });
  }
  const notes = {
    noteReady(readyAt) { state.ready = true; state.readyAt = readyAt || ISO(); },
    // A refused readiness publish is red evidence at once, while the process still runs: a live
    // note (live: true) next to the attempt record, replaced by the final record at exit.
    // detail = the check's own answer: its text and, for a read that kept failing, the SQLite code.
    noteReadyRefused(code, detail) {
      if (state.ready) return;
      state.readyRefusedCode = code || "LU_WORLD_READY_BRIDGE_FAILED";
      state.readyRefused = detail && detail.message ? { code: state.readyRefusedCode, message: detail.message, ...(detail.fault ? { fault: detail.fault } : {}) } : null;
      try {
        writeExitRecord(installRoot, { format: 1, ...attempt, at: ISO(), ready: false, readyAt: null, userStop: false,
          exitCode: null, readyRefusedCode: state.readyRefusedCode, readyRefused: state.readyRefused, live: true });
      } catch { /* the exit hook still records it */ }
    },
  };
  processRef[RECORDER] = { installRoot, attempt, state, notes };
  return notes;
}

/** The recorder of the process's current first-start attempt, when one is active (null else). */
function activeRecorder(processRef = process) {
  const recorder = processRef[RECORDER];
  return recorder ? recorder.notes : null;
}

function defaultSpawnWatcher(installRoot, attempt) {
  const { spawn } = require("node:child_process");
  const cli = path.join(installRoot, "tools", "lu-update.js");
  if (!fs.existsSync(cli)) return { ok: false, reason: "no-tool" };
  const child = spawn(process.execPath, [cli, "first-start-watch", "--install", installRoot,
    "--pid", String(attempt.pid), "--nonce", attempt.nonce], { detached: true, stdio: "ignore" });
  child.unref();
  return { ok: true };
}

/**
 * The server-start half of first-start verification (called by luUpdateGuard after the normal
 * start guard passed, still before the store opens).
 *   first attempt of this nonce -> verify the world fingerprint (refusal writes nothing);
 *   any attempt                 -> write the attempt record, spawn the detached watcher and
 *                                  install the exit recorder.
 * options: { installRoot (required), worldPath, exit, write, spawnWatcher, processRef }
 */
function enforceFirstStartPending(root, options = {}) {
  const installRoot = path.resolve(root);
  const processRef = options.processRef || process;
  const pending = readPendingLineage(installRoot);
  if (!pending) return { ok: true, skipped: true, reason: "no-fast-pending" };
  try { worldReadiness.validateLineage(pending.lineage); } catch (error) {
    // Fail closed: the receipt claims fast-class first-start verification but cannot be read.
    return {
      ok: false, code: "WORLD_CHANGED_SINCE_UPDATE",
      message: `The pending update's first-start lineage is unreadable (${error.message}). This start changed nothing. ` +
        `Run 'node tools/lu-update.js status', or undo the update with 'node tools/lu-update.js undo-update --backup ${pending.backup.name}'.`,
    };
  }
  const worldPath = options.worldPath || path.join(installRoot, "_local", "gameStore", "gamestore.sqlite");
  let verified = null;
  const prior = readAttempt(installRoot);
  if (!prior || prior.nonce !== pending.nonce) {
    // Only the FIRST start of this nonce is byte-bound: after any boot opened the world, its
    // bytes legitimately change, and the ready/confirm path binds the world identity instead.
    const checked = checkWorldLineage(installRoot, { worldPath, lineage: pending.lineage });
    if (!checked.ok) {
      return {
        ok: false, code: "WORLD_CHANGED_SINCE_UPDATE",
        message: `${checked.message} This start changed nothing. Run 'node tools/lu-update.js status', or ` +
          `undo the update with 'node tools/lu-update.js undo-update --backup ${pending.backup.name}' and restore the world you want.`,
      };
    }
    verified = checked.verified;
  }
  const attempt = {
    nonce: pending.nonce, pid: processRef.pid,
    bootStartedAt: new Date(require("node:perf_hooks").performance.timeOrigin).toISOString(),
  };
  writeAttemptRecord(installRoot, attempt);
  const spawnWatcher = options.spawnWatcher || defaultSpawnWatcher;
  let watcher = { ok: false, reason: "not-spawned" };
  try { watcher = spawnWatcher(installRoot, attempt); } catch (error) { watcher = { ok: false, reason: error.message }; }
  installFirstStartRecorder(processRef, { installRoot, attempt });
  return {
    ok: true, firstStart: true, nonce: attempt.nonce,
    verified, watcherSpawned: watcher.ok !== false,
    watcherNote: watcher.ok === false && watcher.reason
      ? `The first-start watcher could not start (${watcher.reason}); 'status' or the next start catches up on it.` : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Classification and the watcher half.

/**
 * Positive evidence only (design sec 2.4):
 *   red                the boot exited before ready with a code != 0 that was not a user stop,
 *                      or the readiness publish was refused - the update is undone;
 *   green-stop         ready was published and the boot then stopped cleanly (exit 0 / user
 *                      stop) - the update confirms;
 *   crash-after-ready   ready was published but the boot then died badly before GREEN - red too;
 *   stopped-before-ready a user stop (or a clean exit) before ready - still pending;
 *   unknown             no readable record (SIGKILL, power cut) - never rolled back.
 */
function classifyExit(record) {
  if (!record) return { kind: "unknown" };
  if (record.ready === true) {
    if (record.userStop || record.exitCode === 0) return { kind: "green-stop" };
    return { kind: "crash-after-ready" };
  }
  if (record.readyRefusedCode || (!record.userStop && record.exitCode !== 0)) return { kind: "red" };
  return { kind: "stopped-before-ready" };
}

// ---------------------------------------------------------------------------------------------
// GREEN evidence beyond the readiness receipt (owner Q1 words + designer ruling 2c): the strict
// "0 ERROR lines" rule of the install boot check, and the market answering its diagnostics.

const SERVER_LOG_ARCHIVE = /^server\.\d{4}-\d{2}-\d{2}_\d{2}(?:\.\d+)?\.log$/;
const SERVER_LOG_LINE = /^\[([^\]]+)\] \[pid (\d+)\] \[ERR\] ?(.*)$/;
const NOT_READY_FLOOR_MS = 15 * 60 * 1000;
const NOT_READY_FACTOR = 3;

function defaultServerLogPath(root, env = process.env) {
  const configured = String((env && env.EVEJS_DATA_ROOT) || "").trim();
  return path.join(configured ? path.resolve(configured) : path.join(path.resolve(root), "_local"), "logs", "server.log");
}

/**
 * New ERR lines (logger level "ERR") of ONE boot (pid + not older than the boot) since the
 * last scan. state.offsets keeps the read position per log file; the live file and the hourly
 * rotated archives modified since the boot are read, each only from where it was read last.
 */
function scanServerErrors(state, { logPath, pid, sinceMs }) {
  const found = [];
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name === base || SERVER_LOG_ARCHIVE.test(name)); } catch { return found; }
  for (const name of names) {
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile() || stat.mtimeMs < sinceMs - 1000) continue;
    let offset = state.offsets.get(name) ?? 0;
    if (stat.size < offset) offset = 0; // the base file was replaced by a rotation
    if (stat.size === offset) continue;
    const fd = fs.openSync(file, "r");
    try {
      let position = offset;
      let carry = "";
      while (position < stat.size) {
        const buffer = Buffer.alloc(Math.min(8 * 1024 * 1024, stat.size - position));
        const read = fs.readSync(fd, buffer, 0, buffer.length, position);
        if (read <= 0) break;
        position += read;
        const text = carry + buffer.subarray(0, read).toString("utf8");
        const lines = text.split("\n");
        carry = lines.pop();
        for (const line of lines) {
          const match = SERVER_LOG_LINE.exec(line);
          if (match && Number(match[2]) === pid && Date.parse(match[1]) >= sinceMs) found.push(line.slice(0, 300));
        }
      }
      state.offsets.set(name, position - Buffer.byteLength(carry, "utf8"));
    } finally { fs.closeSync(fd); }
  }
  return found;
}

/** The market daemon's own answer: GET /v1/diagnostics -> 200. exitCode() has no default source. */
function defaultMarketProbe(root) {
  return {
    async diagnostics() {
      const http = require("node:http");
      let port = 40110;
      try { port = require("./inventory.js").marketSettings(root).httpPort || port; } catch { /* default port */ }
      return new Promise((resolve) => {
        const request = http.get({ host: "127.0.0.1", port, path: "/v1/diagnostics", timeout: 5000 }, (response) => {
          response.resume();
          resolve(response.statusCode === 200);
        });
        request.on("timeout", () => { request.destroy(); resolve(false); });
        request.on("error", () => resolve(false));
      });
    },
    exitCode() { return null; },
  };
}

function lastReadyMs(root) {
  const previous = readJson(root, AUTO_CONFIRM_REL);
  return previous && Number.isFinite(previous.readyMs) && previous.readyMs > 0 ? previous.readyMs : 0;
}

/** Not-ready timeout of a 10k world: max(15 min, 3x the last measured ready time). */
function notReadyTimeoutMs(root, options = {}) {
  if (Number.isFinite(options.notReadyTimeoutMs) && options.notReadyTimeoutMs >= 0) return options.notReadyTimeoutMs;
  return Math.max(NOT_READY_FLOOR_MS, NOT_READY_FACTOR * lastReadyMs(root));
}

/** The GREEN gate shared by the watcher and the catch-up: 0 ERR lines, market answering. */
async function greenGate(root, { attempt, errState, options, probeMarket = true }) {
  const sinceMs = Date.parse(attempt.bootStartedAt);
  const errors = scanServerErrors(errState, {
    logPath: options.serverLogPath || defaultServerLogPath(root, options.env), pid: attempt.pid,
    sinceMs: Number.isFinite(sinceMs) ? sinceMs : 0,
  });
  if (errors.length) return { green: false, red: "error-line", detail: errors[0] };
  const market = options.marketProbe || defaultMarketProbe(root);
  const code = typeof market.exitCode === "function" ? market.exitCode() : null;
  if (Number.isInteger(code) && code !== 0) return { green: false, red: "market-exit", detail: `exit code ${code}` };
  if (!probeMarket) return { green: false, waiting: "not-ready" };
  let answered = false;
  try { answered = (await market.diagnostics()) === true; } catch { answered = false; }
  return answered ? { green: true } : { green: false, waiting: "market-silent" };
}

async function autoConfirmAfterGoodStart(root, { nonce, deps, log, readyMs }) {
  const update = require("./update.js");
  const confirmed = await update.confirmUpdate(root, { deps, auto: true });
  if (!confirmed.ok) return { ok: false, refusals: confirmed.refusals || [] };
  const at = ISO();
  writeJsonSync(root, AUTO_CONFIRM_REL, { format: 1, nonce, backup: confirmed.backup ?? null, confirmedAt: at,
    ...(Number.isFinite(readyMs) && readyMs > 0 ? { readyMs } : {}) });
  const line = autoConfirmLine(root, at, confirmed.backup);
  appendUpdateLog(root, [line]);
  if (log) log(line);
  return { ok: true, backup: confirmed.backup, line };
}

function measuredReadyMs(ready, attempt) {
  const started = Date.parse(attempt && attempt.bootStartedAt), readyAt = Date.parse(ready && ready.readyAt);
  return Number.isFinite(started) && Number.isFinite(readyAt) && readyAt > started ? readyAt - started : 0;
}

/**
 * Re-checked before every undo attempt (the rollback retry can wait many minutes): a newer boot,
 * a confirmation, an earlier rollback or a cleared receipt all end the retry without undoing.
 */
function rollbackStillWanted(root, { nonce, attempt }) {
  const pending = readPendingLineage(root);
  if (!pending || pending.nonce !== nonce) return "no-pending";
  if (autoConfirmedFor(nonce, root)) return "confirmed";
  if (autoRolledBackFor(nonce, root)) return "already-rolled-back";
  const current = readAttempt(root);
  if (attempt && (!current || current.nonce !== attempt.nonce || current.pid !== attempt.pid ||
      current.bootStartedAt !== attempt.bootStartedAt)) return "superseded";
  if (!attempt && current && current.nonce !== nonce) return "superseded";
  return null;
}

// This boot's ready receipt: the check answered after all. It undoes nothing for the watcher's own not-ready clock.
function readyOfThisBoot(root, attempt) {
  const ready = attempt && readyReceipt(root, attempt.nonce);
  return Boolean(ready && Date.parse(ready.readyAt) >= Date.parse(attempt.bootStartedAt));
}

async function autoRollbackAfterRedStart(root, options = {}) {
  const { nonce, backupName } = options;
  const update = require("./update.js");
  const prior = autoRolledBackFor(nonce, root);
  if (prior) return { ok: true, alreadyRolledBack: true, rolledBackAt: prior.rolledBackAt };
  const wasRelease = readLuRelease(root);
  const reasonText = options.reasonText || "the new code did not reach readiness on this world";
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowMs = options.nowMs || (() => Date.now());
  // The bound is for a STOPPED server's lingering lease/ports. A server that keeps running after
  // the RED evidence (an owner playing for an hour) is waited out first, unbounded (only a
  // superseding boot, a confirm or a cleared receipt ends the wait); the bound starts at its exit.
  const bootRunning = () => Boolean(options.attempt) && !finalExitFor(root, options.attempt) &&
    isPidAlive(options.attempt.pid, options);
  let deadline = null;
  for (;;) {
    // Asked again before every try, the wait for the server's exit included.
    const skip = rollbackStillWanted(root, { nonce, attempt: options.attempt }) ||
      (options.trigger === "not-ready" && readyOfThisBoot(root, options.attempt) ? "ready-after-all" : null);
    if (skip) return { ok: false, skipped: skip };
    if (bootRunning()) { await sleep(options.pollMs ?? POLL_MS); continue; }
    if (deadline === null) deadline = nowMs() + (options.rollbackWaitMs ?? ROLLBACK_WAIT_MS);
    const undone = await update.undoUpdate(root, {
      yes: true, autoRed: true, backup: backupName, deps: options.deps,
      log: options.log, now: options.now, env: options.env,
    });
    if (undone.ok) {
      const at = ISO();
      writeJsonSync(root, AUTO_ROLLBACK_REL, {
        format: 1, nonce, backup: backupName,
        safetyBackup: undone.safetyBackup ? undone.safetyBackup.name : null, rolledBackAt: at, reason: "red-start",
        trigger: options.trigger || "exit-before-ready", ...(options.refused ? { refused: options.refused } : {}),
      });
      const line = `Update ${wasRelease} rolled back automatically after a failed first start at ${at}: ` +
        `${reasonText}. Program and data are back to the state of backup ` +
        `${backupName}${undone.safetyBackup ? `; the data played until then is kept in safety backup ${undone.safetyBackup.name}` : ""}.`;
      appendUpdateLog(root, [line]);
      if (options.log) options.log(line);
      return { ok: true, backup: backupName, safetyBackup: undone.safetyBackup || null };
    }
    const refusal = (undone.refusals || [])[0] || {};
    const retryable = ["LEASE_ACTIVE", "SERVER_PORT_OPEN", "MARKET_PORT_OPEN", "RUN_IN_PROGRESS"].includes(refusal.code);
    if (!retryable) return { ok: false, refusals: undone.refusals || [] };
    if (nowMs() >= deadline) {
      const line = `The automatic rollback of update ${wasRelease} is still blocked: ${refusal.message} ` +
        `Run 'node tools/lu-update.js undo-update --backup ${backupName}' once the game is stopped.`;
      appendUpdateLog(root, [line]);
      if (options.log) options.log(line);
      return { ok: false, refusals: undone.refusals || [], gaveUp: true };
    }
    await sleep(options.pollMs ?? POLL_MS);
  }
}

/** True when this process's exit record (not a live refusal note) names the attempt's boot. */
function finalExitFor(root, attempt) {
  const record = readExitRecord(root);
  return exitMatchesAttempt(record, attempt) && record.live !== true ? record : null;
}

/**
 * The catch-up for a watcher that died (reboot, power cut): a ready receipt plus a clean-stop
 * exit record for the same nonce confirms exactly like the watcher would have, under the same
 * GREEN gate (0 ERR lines for the boot, the market answering).
 */
async function maybeCatchUpConfirm(root, options = {}) {
  try {
    const pending = readPendingLineage(root);
    if (!pending || autoConfirmedFor(pending.nonce, root)) return { checked: false };
    const ready = readyReceipt(root, pending.nonce);
    if (!ready) return { checked: false };
    const attempt = readAttempt(root);
    const record = attempt ? finalExitFor(root, attempt) : null;
    if (!record || isPidAlive(attempt.pid, options)) return { checked: false };
    if (classifyExit(record).kind !== "green-stop") return { checked: false };
    const gate = await greenGate(root, { attempt, errState: { offsets: new Map() }, options });
    if (!gate.green) return { checked: false, gate: gate.red || gate.waiting };
    const confirmed = await autoConfirmAfterGoodStart(root, { nonce: pending.nonce, deps: options.deps, log: options.log,
      readyMs: measuredReadyMs(ready, attempt) });
    return { checked: true, confirmed: confirmed.ok, refusals: confirmed.ok ? null : confirmed.refusals };
  } catch (error) {
    return { checked: false, error: error.message };
  }
}

const RED_TEXT = Object.freeze({
  "error-line": "the server logged an ERROR line during the first start",
  "not-ready": "the new code did not reach readiness in time",
  "market-exit": "the market stopped with an error during the first start",
  "exit-before-ready": "the new code did not reach readiness on this world",
  "ready-refused": "the new code's readiness check refused this world",
  "crash-after-ready": "the new code crashed after readiness, before the first start was confirmed",
});

/**
 * The detached watcher (spawned by the guard, also runnable by hand):
 *   node tools/lu-update.js first-start-watch --install <folder> --pid <pid> --nonce <nonce>
 * RED (undo-update --auto-red, once per nonce) on: an ERR line of this boot in the server log
 * before GREEN, an exit before ready that was not a user stop, a refused readiness publish, a
 * market exit != 0, or no ready receipt within the not-ready timeout. GREEN (confirm-update
 * --auto) = ready + 10 stable minutes (or a clean stop) with 0 ERR lines and the market
 * answering GET /v1/diagnostics. Never rolls back after confirm-update, for a newer boot, or
 * twice for one nonce. Seams: sleep, nowMs, isAlive, deps, stabilityMs, pollMs, rollbackWaitMs,
 * notReadyTimeoutMs, serverLogPath, marketProbe, env.
 */
async function watchFirstStart(options = {}) {
  const root = path.resolve(options.installRoot);
  const nonce = options.nonce;
  const pid = Number(options.pid);
  const deps = options.deps;
  const log = options.log || (() => {});
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowMs = options.nowMs || (() => Date.now());
  const pollMs = options.pollMs ?? POLL_MS;
  const stabilityMs = options.stabilityMs ?? STABILITY_MS;
  const done = (result, extra = {}) => ({ done: result, ...extra });
  const errState = { offsets: new Map() };

  // A previous boot's good first start + clean stop confirms here when an earlier watcher died.
  await maybeCatchUpConfirm(root, { deps, log, serverLogPath: options.serverLogPath, marketProbe: options.marketProbe, env: options.env });

  const rollBack = async (pending, attempt, trigger, refused = null) => {
    if (autoRolledBackFor(nonce, root)) return done("already-rolled-back");
    const rolled = await autoRollbackAfterRedStart(root, {
      nonce, backupName: pending.backup.name, deps, log, sleep, attempt, trigger, refused,
      reasonText: refused ? `${RED_TEXT[trigger]} (${refused.message})` : RED_TEXT[trigger],
      now: options.now, env: options.env, pollMs: options.pollMs, rollbackWaitMs: options.rollbackWaitMs,
      isAlive: options.isAlive, nowMs: options.nowMs,
    });
    if (rolled.ok) return done(rolled.alreadyRolledBack ? "already-rolled-back" : "rolled-back-red-start",
      { backup: rolled.backup, safetyBackup: rolled.safetyBackup || null, trigger });
    if (rolled.skipped === "ready-after-all") return null; // back to watching, as if it had come in time
    if (rolled.skipped) return done(rolled.skipped === "superseded" ? "superseded" : "no-pending", { skipped: rolled.skipped });
    return done("rollback-refused", { refusals: rolled.refusals, trigger });
  };
  const confirm = async (ready, attempt) => {
    const confirmed = await autoConfirmAfterGoodStart(root, { nonce, deps, log, readyMs: measuredReadyMs(ready, attempt) });
    return confirmed.ok ? done("confirmed-auto", { backup: confirmed.backup }) : done("confirm-refused", { refusals: confirmed.refusals });
  };

  for (;;) {
    const pending = readPendingLineage(root);
    if (!pending || pending.nonce !== nonce) return done("no-pending");
    const attempt = readAttempt(root);
    if (!attempt || attempt.nonce !== nonce || attempt.pid !== pid) return done("stale");
    const ready = readyReceipt(root, nonce);
    const exitRecord = finalExitFor(root, attempt);
    const alive = !exitRecord && isPidAlive(pid, options); // an exit record of this boot beats a reused pid
    const gate = await greenGate(root, { attempt, errState, options, probeMarket: Boolean(ready) });
    // RED evidence is final until GREEN: an ERR line of this boot, or the market's bad exit.
    if (gate.red) return rollBack(pending, attempt, gate.red);
    const any = readExitRecord(root);
    if (!ready && exitMatchesAttempt(any, attempt) && any.readyRefusedCode) return rollBack(pending, attempt, "ready-refused", any.readyRefused);
    if (ready) {
      if (alive) {
        const readyAt = Date.parse(ready.readyAt);
        if (Number.isFinite(readyAt) && nowMs() >= readyAt + stabilityMs && gate.green) return confirm(ready, attempt);
      } else {
        if (!exitRecord) return done("unknown-exit");
        const kind = classifyExit(exitRecord).kind;
        if (kind === "green-stop") {
          if (gate.green) return confirm(ready, attempt);
          return done("ready-market-silent");
        }
        // Never confirmed + a bad exit after ready = RED (coordinator ruling): rolled back.
        if (kind === "crash-after-ready") return rollBack(pending, attempt, "crash-after-ready");
        return done("stopped-after-ready");
      }
    } else if (!alive) {
      if (!exitRecord) return done("unknown-exit");
      if (classifyExit(exitRecord).kind === "red") return rollBack(pending, attempt, "exit-before-ready");
      // A user stop (or a clean exit) before ready leaves the update pending.
      return done("stopped-before-ready");
    } else {
      // Alive and not ready: a start that hangs or crawls past the timeout is RED too.
      const started = Date.parse(attempt.bootStartedAt);
      if (Number.isFinite(started) && nowMs() - started >= notReadyTimeoutMs(root, options)) {
        const ended = await rollBack(pending, attempt, "not-ready");
        if (ended) return ended;
      }
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------------------------
// The status view (read-only; the CLI prints its lines and adds it to status --json).

function firstStartStatus(root, options = {}) {
  const installRoot = path.resolve(root);
  const pending = readPendingLineage(installRoot);
  if (!pending) {
    const rolled = readJson(installRoot, AUTO_ROLLBACK_REL);
    if (rolled && rolled.reason === "red-start") {
      return {
        nonce: rolled.nonce, outcome: "rolled-back-red-start", next: null, backup: rolled.backup,
        lines: [`The first start of this update failed, so it was rolled back automatically (backup ${rolled.backup}).` +
          (rolled.safetyBackup ? ` The data played until then is in safety backup ${rolled.safetyBackup}.` : "")],
      };
    }
    const confirmed = readJson(installRoot, AUTO_CONFIRM_REL);
    if (confirmed) {
      return {
        nonce: confirmed.nonce, outcome: "confirmed-auto", next: null, backup: confirmed.backup,
        lines: [`Update ${readLuRelease(installRoot)} was confirmed automatically after a good first start. ` +
          `Rollback window: 'undo-update --backup ${confirmed.backup}' until the next update.`],
      };
    }
    return null;
  }
  const nonce = pending.nonce;
  const base = { nonce, backup: pending.backup.name, outcome: null, next: null, lines: [] };
  const attempt = readAttempt(installRoot);
  const record = readExitRecord(installRoot);
  const authoritative = attempt && attempt.nonce === nonce && exitMatchesAttempt(record, attempt) ? record : null;
  const ready = readyReceipt(installRoot, nonce);
  if (autoRolledBackFor(nonce, installRoot)) {
    base.outcome = "rolled-back-red-start";
    base.lines.push("The first start failed and the update was rolled back automatically.");
    return base;
  }
  if (ready) {
    if (attempt && isPidAlive(attempt.pid, options)) {
      base.outcome = "first-start-ready";
      base.lines.push("The first start reached readiness; it confirms automatically after 10 stable minutes or a clean stop.");
      return base;
    }
    if (authoritative && classifyExit(authoritative).kind === "green-stop") {
      if (autoConfirmedFor(nonce, installRoot)) {
        base.outcome = "confirmed-auto";
        base.lines.push(`Update ${readLuRelease(installRoot)} was confirmed automatically after a good first start. ` +
          `Rollback window: 'undo-update --backup ${pending.backup.name}' until the next update.`);
        return base;
      }
      base.outcome = "ready-awaiting-confirm";
      base.next = `node tools/lu-update.js confirm-update`;
      base.lines.push("The first start was good but the automatic confirmation did not run (the watcher died). It confirms on the next status, update or start.");
      return base;
    }
    base.outcome = "crash-after-ready";
    base.next = `node tools/lu-update.js undo-update --backup ${pending.backup.name}`;
    base.lines.push(`The first start reached readiness but then stopped badly; the automatic rollback is pending or was refused. ` +
      `Run 'node tools/lu-update.js recover' if a rollback was cut off, or 'node tools/lu-update.js undo-update --backup ${pending.backup.name}'.`);
    return base;
  }
  if (attempt && isPidAlive(attempt.pid, options)) {
    base.outcome = "first-start-running";
    base.lines.push("The first start of this update is running and being verified; a failed start rolls back automatically.");
    return base;
  }
  if (!authoritative) {
    base.outcome = "unknown-exit";
    base.next = `node tools/lu-update.js undo-update --backup ${pending.backup.name}`;
    base.lines.push("The first start was cut off before it could be judged (no exit record), so nothing was changed. " +
      `Start the game again, or undo the update: 'node tools/lu-update.js undo-update --backup ${pending.backup.name}'.`);
    return base;
  }
  if (classifyExit(authoritative).kind === "red") {
    base.outcome = "red-start";
    base.next = `node tools/lu-update.js undo-update --backup ${pending.backup.name}`;
    base.lines.push("The first start failed; the automatic rollback is pending or was refused. " +
      `Run 'node tools/lu-update.js recover' if a rollback was cut off, or 'node tools/lu-update.js undo-update --backup ${pending.backup.name}'.`);
    return base;
  }
  base.outcome = "stopped-before-ready";
  base.lines.push("The first start was stopped before it proved readiness; nothing was rolled back. Start the game again.");
  return base;
}

module.exports = {
  ATTEMPT_REL, EXIT_REL, AUTO_ROLLBACK_REL, AUTO_CONFIRM_REL,
  STABILITY_MS, POLL_MS, ROLLBACK_WAIT_MS, FIRST_START_RECORDER: RECORDER,
  checkWorldLineage, enforceFirstStartPending, installFirstStartRecorder, activeRecorder,
  classifyExit, watchFirstStart, maybeCatchUpConfirm, scanServerErrors, notReadyTimeoutMs, defaultServerLogPath,
  rollbackStillWanted,
  autoConfirmAfterGoodStart, autoRollbackAfterRedStart, firstStartStatus,
  readPendingLineage, readAttempt, readExitRecord, readyReceipt, appendUpdateLog,
  writeAttemptRecord, writeExitRecord,
};
