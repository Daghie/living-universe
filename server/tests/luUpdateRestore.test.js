"use strict";

// b23 O3 package P3: `node tools/lu-update.js restore | status | recover` and the server-start
// guard. Spec: docs/specs/b23-update-backup-restore-SPEC.md sections 4.4.6, 4.6, 7 and 10.
//
// Acceptance rows (P3): restore equals start; failure injected at each step leaves start
// untouched; interrupted run detected and finished; guard refuses during an unfinished run.
//
// Every test builds a tiny fake install in a temp folder (helpers/luUpdateFakeInstall.js). P1
// and P4 are injected stubs with their real return shapes. No real world or market is opened,
// and no server is booted.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const fake = require("./helpers/luUpdateFakeInstall");
const { WORLD, MARKET, abs, writeFile, makeInstall, stubDeps, rows, snapshot, nextNow, tempDir } = fake;

const repoRoot = path.join(__dirname, "..", "..");
const backup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
const restore = require(path.join(repoRoot, "tools", "lu-update", "restore.js"));
const guard = require(path.join(repoRoot, "tools", "lu-update", "guard.js"));
const serverHook = require(path.join(repoRoot, "server", "src", "_secondary", "luUpdateGuard.js"));

async function takeBackup(root, options = {}) {
  const result = await backup.createBackup(root, { now: nextNow(), deps: stubDeps(), ...options });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  return result.backup;
}

// Change the install the way play would: world rows, market rows, an edited, a deleted and a
// new file.
function play(root) {
  const world = new DatabaseSync(abs(root, WORLD));
  world.prepare("INSERT INTO characters VALUES (?, ?)").run("140000009", JSON.stringify({ name: "Later" }));
  world.prepare("UPDATE characters SET json = ? WHERE key = '140000001'").run(JSON.stringify({ name: "Renamed" }));
  world.close();
  const market = new DatabaseSync(abs(root, MARKET));
  market.prepare("UPDATE orders SET price = 99").run();
  market.close();
  writeFile(root, "_local/gameStore/manifest.json", "{\"edited\":true}");
  // The first file a restore swaps, so a failure at the first swap has something to undo.
  writeFile(root, "_local/certs/server.pem", "played\n");
  fs.rmSync(abs(root, "config/server.json"));
  writeFile(root, "_local/certs/new.pem", "new\n");
}

function runRestore(root, dir, options = {}) {
  return restore.restoreBackup(root, dir, { now: nextNow(), deps: stubDeps(options.depsOverrides), ...options });
}

function leftovers(root) {
  const lu = path.join(root, "_backup", "lu-data");
  return fs.readdirSync(lu).filter((n) => n.startsWith("."));
}

test("restore equals start: data played after the backup is replaced by the backup's", async (t) => {
  const { root } = makeInstall(t);
  const start = snapshot(root);
  const b = await takeBackup(root);
  play(root);
  const played = snapshot(root);
  assert.notDeepEqual(played, start);

  const result = await runRestore(root, b.path);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), start);
  // The restored world holds no live lease, so the server can start at once.
  const live = rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners WHERE active = 1");
  assert.deepEqual(live, []);
  // No state file, no work folders, no lock left behind.
  assert.deepEqual(leftovers(root), []);
  assert.equal(restore.readState(root), null);

  // The safety backup holds the data as it was just before the restore.
  assert.equal(result.safetyBackup.manifest.kind, "pre-restore");
  const back = await runRestore(root, result.safetyBackup.path, { safetyBackup: false });
  assert.equal(back.ok, true, JSON.stringify(back.refusals));
  assert.deepEqual(snapshot(root), played);
});

test("restore by folder name finds the backup", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  const result = await runRestore(root, b.name);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.restored.path, b.path);
});

test("a read-only file of the player is restored, and is read-only again", async (t) => {
  const { root } = makeInstall(t), rel = "_local/certs/server.pem", start = snapshot(root);
  fs.chmodSync(abs(root, rel), 0o444);
  const b = await takeBackup(root);
  fs.chmodSync(abs(root, rel), 0o644);
  play(root);
  const result = await runRestore(root, b.path);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), start);
  assert.equal(fs.statSync(abs(root, rel)).mode & 0o222, 0);
});

test("restore and interrupted rollback keep renames within each mounted store", async (t) => {
  const { root } = makeInstall(t);
  const start = snapshot(root);
  const saved = await takeBackup(root);
  play(root);
  const played = snapshot(root);
  const mount = file => {
    const rel = path.relative(root, file).split(path.sep).join("/");
    return ["_backup", "config", "_local/certs", "_local", "externalservices"]
      .find(prefix => rel === prefix || rel.startsWith(prefix + "/")) || ".";
  };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (mount(from) !== mount(to)) throw Object.assign(new Error("cross-mount rename"), { code: "EXDEV" });
    return rename(from, to);
  });
  const crash = await runRestore(root, saved.path, {
    simulateCrashAt: (step, info) => step === "swap" && info.path === WORLD,
  });
  assert.equal(crash.crashed, true, JSON.stringify(crash.refusals));
  assert.equal((await restore.recoverInterruptedRun(root, { deps: stubDeps() })).action, "rolled-back");
  assert.deepEqual(snapshot(root), played);
  assert.equal((await runRestore(root, saved.path)).ok, true);
  assert.deepEqual(snapshot(root), start);
  assert.equal(fs.readdirSync(root, { recursive: true }).some(file => path.basename(file).startsWith(".lu-restore-")), false);
});

const FAIL_STEPS = ["verified", "checked", "leased", "safety-backup", "staged", "level-checked", "swap-first", "swap-middle", "swapped"];

for (const at of FAIL_STEPS) {
  test(`a failure at step '${at}' leaves the install as it was`, async (t) => {
    const { root } = makeInstall(t);
    const b = await takeBackup(root);
    play(root);
    const before = snapshot(root);
    let swaps = 0;
    const result = await runRestore(root, b.path, {
      onStep: (step, info) => {
        if (step === "swap") {
          swaps += 1;
          if (at === "swap-first" && swaps === 1) throw new Error("injected");
          if (at === "swap-middle" && swaps === Math.ceil(info.total / 2)) throw new Error("injected");
        } else if (step === at) {
          throw new Error("injected");
        }
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "RESTORE_FAILED");
    assert.equal(result.refusals[0].nothingChanged, true);
    assert.deepEqual(snapshot(root), before);
    assert.equal(restore.readState(root), null);
    assert.deepEqual(leftovers(root), []);
    const live = rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners WHERE active = 1");
    assert.deepEqual(live, []);
  });
}

test("a failure while putting files back after a failed swap stops and names the backup", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  play(root);
  const result = await runRestore(root, b.path, {
    onStep: (step) => {
      if (step === "swapped") throw new Error("injected");
      if (step === "rollback") throw new Error("injected rollback failure");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "RESTORE_ROLLBACK_FAILED");
  assert.equal(result.refusals[0].nothingChanged, false);
  assert.match(result.refusals[0].next, /recover/);
  // The state stays so the guard keeps the server from starting on half-swapped data.
  assert.ok(restore.readState(root), "expected: restore.readState(root)");
  assert.equal(guard.checkServerStart({ installRoot: root, deps: { checkWorldLevel: null } }).ok, false);
  // `recover` finishes the rollback.
  const recovered = await restore.recoverInterruptedRun(root, { deps: stubDeps() });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.equal(recovered.action, "rolled-back");
  assert.equal(restore.readState(root), null);
});

for (const [at, action, expect] of [
  ["staged", "cleaned-up", "played"],
  ["swap-middle", "rolled-back", "played"],
  ["committed", "finished", "start"],
]) {
  test(`a run cut off at '${at}' is detected and finished (${action})`, async (t) => {
    const { root } = makeInstall(t);
    const start = snapshot(root);
    const b = await takeBackup(root);
    play(root);
    const played = snapshot(root);
    let swaps = 0;
    const crash = await runRestore(root, b.path, {
      simulateCrashAt: (step, info) => {
        if (step === "swap") {
          swaps += 1;
          return at === "swap-middle" && swaps === Math.ceil(info.total / 2);
        }
        return step === at;
      },
    });
    assert.equal(crash.ok, false);
    assert.equal(crash.crashed, true);

    const status = restore.getStatus(root);
    assert.equal(status.unfinished, true);
    assert.equal(status.op, "restore");
    const guarded = guard.checkServerStart({ installRoot: root, deps: { checkWorldLevel: null } });
    assert.equal(guarded.ok, false);
    assert.equal(guarded.reason, "run-unfinished");

    // A new restore or backup refuses until the old run is finished.
    const blocked = await backup.createBackup(root, { now: nextNow(), deps: stubDeps() });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.refusals[0].code, "RUN_UNFINISHED");

    const recovered = await restore.recoverInterruptedRun(root, { deps: stubDeps() });
    assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
    assert.equal(recovered.action, action);
    assert.deepEqual(snapshot(root), expect === "start" ? start : played);
    assert.equal(restore.readState(root), null);
    assert.deepEqual(leftovers(root), []);
    assert.equal(guard.checkServerStart({ installRoot: root, deps: { checkWorldLevel: null } }).ok, true);
    const live = rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners WHERE active = 1");
    assert.deepEqual(live, []);
  });
}

test("recover refuses while servers run and changes nothing", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  await runRestore(root, b.path, { simulateCrashAt: (step) => step === "staged" });
  const refusal = { code: "SERVER_PORT_OPEN", message: "The game server is still running.", nothingChanged: true, next: "Stop it." };
  const result = await restore.recoverInterruptedRun(root, {
    deps: stubDeps({ checkServersStopped: async () => ({ ok: false, refusals: [refusal] }) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "SERVER_PORT_OPEN");
  assert.ok(restore.readState(root), "expected: restore.readState(root)");
});

test("a damaged or unfinished backup is refused before anything changes", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  play(root);
  const before = snapshot(root);
  fs.writeFileSync(path.join(b.path, "data", "_local", "certs", "server.pem"), "tampered");
  const damaged = await runRestore(root, b.path);
  assert.equal(damaged.ok, false);
  assert.equal(damaged.refusals[0].code, "BACKUP_DAMAGED");
  assert.equal(damaged.refusals[0].details.problems[0].path, "_local/certs/server.pem");

  const b2 = await takeBackup(root);
  fs.rmSync(path.join(b2.path, "manifest.json"));
  const unfinished = await runRestore(root, b2.path);
  assert.equal(unfinished.refusals[0].code, "NO_MANIFEST");

  const missing = await runRestore(root, "1999-01-01_000000-manual");
  assert.equal(missing.refusals[0].code, "BACKUP_NOT_FOUND");
  // Only the second backup (taken above) was added; the data is untouched.
  const now = snapshot(root);
  assert.deepEqual(now, before);
});

test("a backup made under other program versions is refused unless the caller restores program files too", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  writeFile(root, "config/version.json", JSON.stringify({ evejsVersion: "261201.1", configSchemaVersion: 1 }));
  const refused = await runRestore(root, b.path);
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals[0].code, "PROGRAM_VERSION_DIFFERS");
  assert.match(refused.refusals[0].next, /undo-update|pre-update/);

  writeFile(root, "config/version.json", JSON.stringify({ evejsVersion: "261108.1", configSchemaVersion: 1 }));
  writeFile(root, "config/lu-version.json", JSON.stringify({ format: 1, bundle: 24, worldDataLevel: 0 }));
  assert.equal((await runRestore(root, b.path)).refusals[0].code, "PROGRAM_VERSION_DIFFERS");

  const allowed = await runRestore(root, b.path, { allowProgramMismatch: true });
  assert.equal(allowed.ok, true, JSON.stringify(allowed.refusals));
});

test("a backup whose world is newer than this code is refused (P4 checkWorldLevel)", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  play(root);
  const before = snapshot(root);
  const seen = [];
  const result = await runRestore(root, b.path, {
    depsOverrides: {
      checkWorldLevel: ({ dbPath }) => {
        seen.push(dbPath);
        return { ok: false, exists: true, worldLevel: 3, codeLevel: 1, reason: "world-newer", message: "The world is at world-data level 3." };
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "WORLD_NEWER");
  assert.deepEqual(snapshot(root), before);
  // It checked the staged copy, never the live world.
  assert.notEqual(path.resolve(seen[0]), path.resolve(abs(root, WORLD)));
});

test("restore never writes through a link that appeared in a data path", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  const outside = tempDir(t, "lu-p3-outside-");
  writeFile(outside, "server.pem", "outside\n");
  fs.rmSync(abs(root, "_local/certs"), { recursive: true });
  fake.linkDir(outside, abs(root, "_local/certs")); // a junction on Windows (#487)
  const result = await runRestore(root, b.path);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LINK_IN_PATH");
  assert.equal(fs.readFileSync(path.join(outside, "server.pem"), "utf8"), "outside\n");
  assert.deepEqual(fs.readdirSync(outside), ["server.pem"]);
});

test("refusals from the safety checks stop the restore before anything changes", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  play(root);
  const before = snapshot(root);
  const r = (code) => ({ code, message: code, nothingChanged: true, next: "x" });
  const result = await runRestore(root, b.path, {
    depsOverrides: { checkServersStopped: async () => ({ ok: false, refusals: [r("MARKET_PORT_OPEN")] }) },
  });
  assert.equal(result.refusals[0].code, "MARKET_PORT_OPEN");
  const disk = await runRestore(root, b.path, {
    depsOverrides: { checkDiskSpace: () => ({ ok: false, refusals: [r("LOW_DISK_INSTALL")] }) },
  });
  assert.equal(disk.refusals[0].code, "LOW_DISK_INSTALL");
  assert.deepEqual(snapshot(root), before);
  assert.equal(backup.listBackups(root).length, 1);
});

// ---------------------------------------------------------------------------------------------
// The server-start guard

test("guard: an install with no unfinished run and a world at the code's level starts", (t) => {
  const { root } = makeInstall(t);
  const calls = [];
  const result = guard.checkServerStart({
    installRoot: root,
    worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: (args) => { calls.push(args); return { ok: true, reason: null, message: "ok" }; } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ dbPath: abs(root, WORLD) }]);
});

test("guard: a world newer than the code and an unreadable level both refuse", (t) => {
  const { root } = makeInstall(t);
  const newer = guard.checkServerStart({
    installRoot: root, worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: () => ({ ok: false, reason: "world-newer", worldLevel: 2, codeLevel: 1, message: "The world is at world-data level 2." }) },
  });
  assert.equal(newer.ok, false);
  assert.equal(newer.reason, "world-newer");
  assert.match(newer.message, /level 2/);

  const unreadable = guard.checkServerStart({
    installRoot: root, worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: () => ({ ok: false, reason: "unreadable", message: "cannot read" }) },
  });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.reason, "world-unreadable");
  assert.match(unreadable.message, /cannot read/);

  const throwing = guard.checkServerStart({
    installRoot: root, worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: () => { throw new Error("boom"); } },
  });
  assert.equal(throwing.ok, false);
  assert.match(throwing.message, /boom/);
});

test("guard: no world file and no P4 module both start normally", (t) => {
  const { root } = makeInstall(t);
  const noWorld = guard.checkServerStart({ installRoot: root, worldPath: path.join(root, "nope.sqlite"),
    deps: { checkWorldLevel: () => { throw new Error("must not be called"); } } });
  assert.equal(noWorld.ok, true);
  const noP4 = guard.checkServerStart({ installRoot: root, worldPath: abs(root, WORLD), deps: { checkWorldLevel: null } });
  assert.equal(noP4.ok, true);
});

test("guard: an unreadable state file still counts as an unfinished run", (t) => {
  const { root } = makeInstall(t);
  fs.mkdirSync(path.dirname(restore.statePath(root)), { recursive: true });
  fs.writeFileSync(restore.statePath(root), "{ half");
  const result = guard.checkServerStart({ installRoot: root, deps: { checkWorldLevel: null } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "run-unfinished");
  assert.match(result.message, /recover/);
});

test("server hook: does nothing on an install without the framework files", (t) => {
  const root = tempDir(t, "lu-p3-bare-");
  let exited = null;
  const result = serverHook.enforceAtStart(path.join(root, "_local", "gameStore"), {
    installRoot: root, exit: (code) => { exited = code; }, write: () => {},
  });
  assert.equal(result.skipped, true);
  assert.equal(exited, null);
});

test("server hook: a guard that throws refuses start and exits 1 (fail closed)", (t) => {
  const root = tempDir(t, "lu-p3-throw-");
  const guardPath = path.join(root, "guard.js");
  fs.writeFileSync(guardPath, "module.exports = { checkServerStart() { throw new Error('boom-guard'); } };\n");
  let exited = null;
  const out = [];
  serverHook.enforceAtStart(path.join(root, "_local", "gameStore"), {
    installRoot: root, guardPath, exit: (code) => { exited = code; }, write: (s) => out.push(s),
  });
  assert.equal(exited, 1);
  assert.match(out.join(""), /boom-guard/);
  assert.match(out.join(""), /Refusing to start/);
});

test("server hook: a guard that fails to load (syntax error) also refuses start", (t) => {
  const root = tempDir(t, "lu-p3-badload-");
  const guardPath = path.join(root, "guard.js");
  fs.writeFileSync(guardPath, "module.exports = {{{ not js\n");
  let exited = null;
  serverHook.enforceAtStart(path.join(root, "_local", "gameStore"), {
    installRoot: root, guardPath, exit: (code) => { exited = code; }, write: () => {},
  });
  assert.equal(exited, 1);
});

test("server hook: refuses start and exits 1 during an unfinished run", (t) => {
  const { root } = makeInstall(t);
  fs.mkdirSync(path.dirname(restore.statePath(root)), { recursive: true });
  fs.writeFileSync(restore.statePath(root), JSON.stringify({ format: 1, op: "restore", phase: "swapping" }));
  let exited = null;
  const out = [];
  serverHook.enforceAtStart(path.join(root, "_local", "gameStore"), {
    installRoot: root,
    guardPath: path.join(repoRoot, "tools", "lu-update", "guard.js"),
    exit: (code) => { exited = code; },
    write: (s) => out.push(s),
  });
  assert.equal(exited, 1);
  assert.match(out.join(""), /did not finish/);
});

test("server hook: runs in server/index.js before the store or the world boot is loaded", () => {
  const source = fs.readFileSync(path.join(repoRoot, "server", "index.js"), "utf8");
  const hook = source.indexOf("_secondary/luUpdateGuard");
  assert.ok(hook > 0, "the hook is in server/index.js");
  for (const later of ["./bootstrap", "./src/gameStore\"", "dataRootMigration"]) {
    const at = source.indexOf(later);
    assert.ok(at > hook, `${later} is loaded after the guard`);
  }
});

// ---------------------------------------------------------------------------------------------
// CLI

test("CLI: restore needs --yes when not interactive, status reports, recover finishes", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  const cli = require(path.join(repoRoot, "tools", "lu-update.js"));
  const out = [];
  const io = { write: (s) => out.push(s), interactive: false };
  assert.equal(await cli.main(["restore", b.name, "--install", root], io), 2);
  assert.match(out.join(""), /--yes/);
  assert.match(out.join(""), /Nothing was changed\./);

  await runRestore(root, b.path, { simulateCrashAt: (step) => step === "staged" });
  out.length = 0;
  assert.equal(await cli.main(["status", "--install", root], io), 1);
  assert.match(out.join(""), /did not finish/);
  out.length = 0;
  assert.equal(await cli.main(["status", "--install", root, "--json"], io), 1);
  assert.equal(JSON.parse(out.join("")).unfinished, true);
  out.length = 0;
  assert.equal(await cli.main(["recover", "--install", root, "--json"], { ...io, deps: stubDeps() }), 0);
  const recovered = JSON.parse(out.join(""));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.action, "cleaned-up");
  assert.equal(restore.readState(root), null);
});

test("CLI: recover of a restore cut off after the swap runs the keep rule and names each removal", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  const old = [];
  for (let i = 0; i < 3; i += 1) old.push((await takeBackup(root, { kind: "pre-restore", prune: false })).name);
  const crash = await runRestore(root, b.path, { simulateCrashAt: (step) => step === "committed" });
  assert.equal(crash.crashed, true);
  const cli = require(path.join(repoRoot, "tools", "lu-update.js"));
  const out = [];
  assert.equal(await cli.main(["recover", "--install", root], { write: (s) => out.push(s), interactive: false, deps: stubDeps() }), 0, out.join(""));
  const text = out.join("");
  assert.match(text, /already put every file in place/);
  const names = backup.listBackups(root).map((x) => x.name);
  assert.ok(names.includes(b.name), "the backup restored from is kept");
  for (const name of old) {
    if (names.includes(name)) continue;
    assert.match(text, new RegExp(`Removed old backup ${name} \\(\\d+\\.\\d MB\\)`), text);
  }
  assert.ok(old.some((n) => !names.includes(n)), "the keep rule removed at least one old pre-restore backup");
  const log = fs.readFileSync(path.join(root, "_backup", "lu-data", "update.log"), "utf8");
  assert.match(log, /Removed old backup/);
});

// Review note (ea807ef5, PR #468 recheck): P1's inventory reports `dataRootOverride` when
// EVEJS_DATA_ROOT or EVEJS_GAMESTORE_DATA_DIR is set, i.e. the server's world is not this
// install's. P1's server check refuses on it, but a caller using skipChecks never runs that check.

function overrideDeps(extra = {}) {
  return stubDeps({
    buildInventory: (r) => ({ ...fake.stubInventory(r), dataRootOverride: { EVEJS_DATA_ROOT: "/elsewhere" } }),
    ...extra,
  });
}

test("a backup refuses when the world lives outside the install, even with skipChecks", async (t) => {
  const { root } = makeInstall(t);
  for (const skipChecks of [false, true]) {
    const result = await backup.createBackup(root, { now: nextNow(), deps: overrideDeps(), skipChecks });
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "DATA_ROOT_OVERRIDE");
    assert.equal(result.refusals[0].nothingChanged, true);
  }
  assert.equal(backup.listBackups(root).length, 0);
  assert.deepEqual(rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners"), []);
});

test("a restore refuses when the world lives outside the install", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root);
  play(root);
  const before = snapshot(root);
  const result = await restore.restoreBackup(root, b.path, { now: nextNow(), deps: overrideDeps() });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "DATA_ROOT_OVERRIDE");
  assert.deepEqual(snapshot(root), before);
  assert.equal(backup.listBackups(root).length, 1);
});

// Red when restoreBackup verifies the backup first: that writes verify.json with a new time.
test("a restore refused for the data variables writes nothing into the backup either", async (t) => {
  const { root } = makeInstall(t);
  const b = await takeBackup(root), file = path.join(b.path, "verify.json");
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const before = read(), old = process.env.EVEJS_DATA_ROOT, away = tempDir(t, "lu-a3-away-");
  process.env.EVEJS_DATA_ROOT = away;
  let result;
  try { result = await restore.restoreBackup(root, b.path, { now: nextNow() }); } finally {
    if (old === undefined) delete process.env.EVEJS_DATA_ROOT; else process.env.EVEJS_DATA_ROOT = old;
  }
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "DATA_ROOT_OVERRIDE", JSON.stringify(result.refusals));
  assert.equal(read(), before);
});

// Red when restoreBackup asks for the world's place before it looks for the backup: the refusal then
// gives the move steps, naming a mistyped folder as the new home of the played world.
test("a mistyped backup or folder is named before a world kept elsewhere", async (t) => {
  const { root } = makeInstall(t), noInstall = tempDir(t, "lu-a3-noinstall-");
  const state = (dir) => [snapshot(dir), fs.readdirSync(dir, { recursive: true }).sort()];
  const before = [state(root), state(noInstall)];
  const old = process.env.EVEJS_DATA_ROOT, away = tempDir(t, "lu-a3-away-");
  process.env.EVEJS_DATA_ROOT = away;
  const results = [];
  try {
    for (const dir of [root, noInstall]) results.push(await restore.restoreBackup(dir, "no-such-backup", { now: nextNow() }));
  } finally {
    if (old === undefined) delete process.env.EVEJS_DATA_ROOT; else process.env.EVEJS_DATA_ROOT = old;
  }
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "BACKUP_NOT_FOUND", JSON.stringify(result.refusals));
  }
  assert.deepEqual([state(root), state(noInstall)], before);
  assert.deepEqual(fs.readdirSync(away), []);
});
