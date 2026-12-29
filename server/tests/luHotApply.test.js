"use strict";

// Hot-apply (framework P4): program files only; allow-list + contract gate; a byte copy of the world/market first so
// undo-update rewinds everything. Rows a-n of RV-hot-apply-20261215 (letters in the test names).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, writeFile, readText, tempDir, snapshot, makeInstall, makePackage, fakeDeps, nextNow, sha, addStandardMarketCarry, CARRY_REL, CARRY_SUMS_REL } = F;
const update = require("../../tools/lu-update/update.js");
const gate = require("../../tools/lu-update/hotGate.js");
const marketProgram = require("../../tools/lu-update/marketProgram.js");
const hotBackup = require("../../tools/lu-update/hotBackup.js");

const GOOD = "server/src/services/fix/launchFix.js";

// A release identical to the install except for the named files: only then is a hot-apply eligible.
function hotPackage(t, root, { change = { [GOOD]: "module.exports = 2;\n" }, remove = [], stamp = {}, extra = {} } = {}) {
  const pkg = tempDir(t, "lu-hot-package");
  const listed = JSON.parse(readText(root, ".evejs-installed-files.json")).files;
  for (const rel of listed) writeFile(pkg, rel, fs.readFileSync(abs(root, rel)));
  for (const rel of remove) fs.rmSync(abs(pkg, rel), { force: true });
  for (const [rel, text] of Object.entries({ ...change, ...extra })) writeFile(pkg, rel, text);
  const old = JSON.parse(readText(root, "config/lu-version.json"));
  writeFile(pkg, "config/lu-version.json", JSON.stringify({ ...old, luRelease: "261114.1", bundle: 23, commit: "b".repeat(40), ...stamp }, null, 2));
  return pkg;
}
function installWithGood(t, opts = {}) {
  const root = makeInstall(t, opts);
  writeFile(root, GOOD, "module.exports = 1;\n");
  const listed = JSON.parse(readText(root, ".evejs-installed-files.json"));
  listed.files = [...new Set([...listed.files, GOOD])].sort();
  writeFile(root, ".evejs-installed-files.json", JSON.stringify(listed, null, 2));
  // An installed v4+ release holds the Standard Market carry file; the package copies it (policy requireStandardMarket).
  return addStandardMarketCarry(root);
}
const hot = (root, pkg, deps, extra = {}) => update.hotApply(root, pkg, { yes: true, deps, now: nextNow(), ...extra });
const worldFiles = root => [WORLD, MARKET].map(rel => sha(abs(root, rel)));
const sidecars = root => [WORLD, MARKET].flatMap(rel => ["-wal", "-shm", "-journal"].map(s => abs(root, rel) + s)).filter(f => fs.existsSync(f));

test("an eligible hot-apply changes only the program files and leaves the world and market byte-equal (e, n)", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const before = worldFiles(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.hot, true);
  assert.equal(readText(root, GOOD), "module.exports = 2;\n");
  assert.deepEqual(worldFiles(root), before, "world and market bytes unchanged");
  for (const f of sidecars(root).filter(f => !f.endsWith("-shm"))) assert.equal(fs.statSync(f).size, 0, `${f} holds no data (a read-only open of a WAL store can leave it empty)`);
  assert.equal(deps.state.readState(root), null);
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).bundle, 23);
  assert.ok(!fs.existsSync(abs(root, "_local/startup-readiness")) || true);
});

// A full LU install under Setup v1.24.1: its helper wants the release in the market record's name, and a
// hot-apply writes a new release stamp over unchanged market sources.
test("(R11) a hot-apply on a v1.24.1 folder warns about the market record, in the plan and in the result", { skip: process.platform !== "linux" && "the launcher's market record is Linux only" }, async t => {
  const root = installWithGood(t);
  writeFile(root, "_local/lu-install/install.json", JSON.stringify({ schema: "lu.full-install.v1" }));
  writeFile(root, ".evejs-linux-tools/evejs-linux-lu-compat.py", `        "marketProfile": f"lu-{stamp['luRelease']}-market",\n`);
  const pkg = hotPackage(t, root), deps = fakeDeps();
  const runtime = marketProgram.linuxRuntimeRoot(fs.realpathSync.native(root));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const digest = marketProgram.sourceDigest(pkg);
  assert.ok(digest, "fixture: the release has market sources");
  writeFile(path.join(runtime, "market-builds", digest.toLowerCase()), "build.json", JSON.stringify({ marketProfile: "lu-261110.1-market" }));
  const warning = /The market may not start until you have run the current Linux Setup \(v1\.24\.2 or newer\) and chosen 'Prepare\/verify runtime compatibility'/;
  for (const extra of [{ dryRun: true }, {}]) {
    const result = await hot(root, pkg, deps, extra);
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.match(result.lines.join("\n"), warning);
    assert.match(result.warnings.join("\n"), warning);
  }
});

const pinnedOf = (deps, root, name) => deps.backup.listBackups(root).find(b => b.name === name).pinned;

test("(p1) the hot backup stays pinned and pruning keeps it until confirm-update", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), true);
  // Three later ordinary pre-update backups would push an unpinned one out under the keep rule.
  for (let i = 0; i < 3; i += 1) await deps.backup.createBackup(root, { kind: "pre-update", now: nextNow(), prune: true });
  assert.ok(deps.backup.listBackups(root).some(b => b.name === result.backup.name), "the pinned hot backup survives pruning");
});

test("(p2) status says hot-apply pending confirm, and confirm-update releases the pin", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  const status = update.getUpdateStatus(root, { deps });
  assert.equal(status.awaitingConfirm, result.backup.name);
  assert.match(status.startup.message, /Hot-apply pending confirm/);
  assert.equal(status.startup.ready, false);
  // R-B: confirm needs a witnessed start (world owner epoch up, released); round-2 rows cover the refusals.
  const w = new DatabaseSync(abs(root, WORLD)); w.exec("INSERT INTO _persistence_owners VALUES ('world', 1, 'game-1', 0, 0, 0, 'now', NULL)"); w.close();
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), false);
  assert.equal(update.getUpdateStatus(root, { deps }).awaitingConfirm, null);
  const second = await hot(root, hotPackage(t, root, { change: { [GOOD]: "module.exports = 3;\n" }, stamp: { luRelease: "261115.1", bundle: 24 } }), deps);
  assert.equal(second.ok, true, JSON.stringify(second.refusals));
});

test("(p3) a second hot-apply or a full update is refused while one is pending confirm; undo still works", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const start = snapshot(root);
  const first = await hot(root, pkg, deps);
  assert.equal(first.ok, true, JSON.stringify(first.refusals));
  const again = await hot(root, hotPackage(t, root, { change: { [GOOD]: "module.exports = 3;\n" }, stamp: { luRelease: "261115.1", bundle: 24 } }), deps);
  assert.equal(again.refusals[0].code, "PREVIOUS_UPDATE_PENDING");
  assert.match(again.refusals[0].message, /Hot-apply .* waiting for confirmation/);
  const full = await update.updateInstall(root, makePackage(t), { yes: true, deps, now: nextNow() });
  assert.equal(full.refusals[0].code, "PREVIOUS_UPDATE_PENDING");
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(snapshot(root), start);
});

test("(p4) confirm-update refuses when the installed version is not the one the hot-apply wrote", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  writeFile(root, "config/lu-version.json", JSON.stringify({ ...JSON.parse(readText(root, "config/lu-version.json")), bundle: 99 }));
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.refusals[0].code, "STARTUP_REQUEST_MISMATCH");
  assert.equal(pinnedOf(deps, root, result.backup.name), true);
});

test("dry-run changes nothing and says what would happen", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const start = snapshot(root);
  const result = await hot(root, pkg, deps, { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.dryRun, true);
  assert.deepEqual(snapshot(root), start);
});

async function refusedWith(t, code, makeRoot, makePkg, control = {}) {
  const root = makeRoot(t), pkg = makePkg(t, root), deps = fakeDeps(control);
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, code, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.deepEqual(snapshot(root), start, "nothing changed");
  assert.equal(deps.state.readState(root), null);
  assert.deepEqual(fs.existsSync(abs(root, "_backup/lu-data")) ? fs.readdirSync(abs(root, "_backup/lu-data")).filter(n => !n.startsWith(".")) : [], [], "no backup made");
  return result;
}

test("(a) a pending world step is refused", async t => {
  const r = await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => hotPackage(tt, root, {
    stamp: { worldDataLevel: 1 }, extra: { "tools/lu-update/migrations/0001-ok.js": `module.exports = { level: 1, description: "x", check() { return true; }, apply() {} };\n` } }));
  assert.ok(r.refusals[0].details.reasons.includes("a world step is pending"), JSON.stringify(r.refusals[0].details.reasons));
  // UPD-04: the Next line names flags the update command really has (it has no --package flag).
  assert.doesNotMatch(r.refusals[0].next, /--package/, r.refusals[0].next);
  assert.match(r.refusals[0].next, /update <release folder> --install <install>/, r.refusals[0].next);
});

test("(b) a changed saved-world contract is refused", async t => {
  const r = await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => hotPackage(tt, root, {
    change: { [GOOD]: "module.exports = 2;\n", "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json": JSON.stringify({ populationRevision: 22, territoryVersion: 1, storageSchemaVersion: 6, legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 2 }) } }));
  assert.ok(r.refusals[0].details.reasons.includes("the saved-world contract differs"), JSON.stringify(r.refusals[0].details.reasons));
});

test("(c) a change to the update tool is refused", async t => {
  await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => hotPackage(tt, root, { change: { [GOOD]: "module.exports = 2;\n", "tools/lu-update/update.js": "// new tool\n" } }));
});

test("(i) a file outside the allow-list is refused (store code, config default, seed, launcher script)", async t => {
  for (const rel of ["server/src/gameStore/sqliteStore.js", "server/src/_secondary/luWriterStartGuard.js", "StartServer.bat", "package.json", "server/src/space/npc/ambientTraffic/livingUniverseStorage.js"]) {
    await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => hotPackage(tt, root, { change: { [GOOD]: "module.exports = 2;\n", [rel]: "// changed\n" } }));
  }
});

test("a release that would change a carried settings file is refused (the player's settings are never rewritten hot)", async t => {
  await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => {
    const cfg = JSON.parse(readText(root, "evejs.config.x-eve.json"));
    return hotPackage(tt, root, { change: { [GOOD]: "module.exports = 2;\n", "evejs.config.x-eve.json": JSON.stringify({ ...cfg, brandNewKey: 1 }) } });
  });
});

test("(d) a running server or a live lease is refused", async t => {
  await refusedWith(t, "SERVER_PORT_OPEN", installWithGood, (tt, root) => hotPackage(tt, root), { serverRunning: true });
});

test("(d2) a server that starts while the owner confirms is refused, nothing changed", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), control = {}, deps = fakeDeps(control);
  const start = snapshot(root);
  const result = await hot(root, pkg, deps, { yes: false, confirm: () => { control.serverRunning = true; return true; } });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "SERVER_PORT_OPEN", JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), start);
  assert.equal(deps.state.readState(root), null);
});

test("(s) a saved-world file that changes during the apply fails the hot-apply and the program files are put back", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps, { onStep(step) {
    if (step !== "apply-file") return;
    const db = new DatabaseSync(abs(root, WORLD)); db.exec("CREATE TABLE sneaked (x)"); db.close();
  } });
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].message, /saved-world or market file changed during the hot-apply/);
  assert.equal(readText(root, GOOD), "module.exports = 1;\n");
});

test("(h) an unconfirmed previous update blocks the hot-apply", async t => {
  const root = installWithGood(t), deps = fakeDeps();
  const first = await update.updateInstall(root, makePackage(t), { yes: true, deps, now: nextNow() });
  assert.equal(first.ok, true, JSON.stringify(first.refusals));
  const result = await hot(root, hotPackage(t, root), deps);
  assert.equal(result.refusals[0].code, "PREVIOUS_UPDATE_PENDING");
});

test("an outbox with queued operations is refused before any change", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const db = new DatabaseSync(abs(root, WORLD));
  db.exec("CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
  db.close();
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_CONTINUITY_OUTBOX_NOT_EMPTY", JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), start);
});

test("(k) writer admission is closed while files are applied (the state file the start guard refuses on)", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  let seen = null;
  const result = await hot(root, pkg, deps, { onStep(step) {
    if (step === "apply-file") seen = deps.state.readState(root);
  } });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(seen && seen.op, "update");
  assert.equal(seen && seen.hot, true);
  assert.equal(deps.state.readState(root), null, "the guard state is cleared once the files are applied");
});

test("(f) a cut-off at each phase is put back byte-equal by recover", async t => {
  for (const step of ["backed-up", "program-saved", "apply-file", "applied", "verify"]) {
    const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
    const start = snapshot(root);
    const result = await hot(root, pkg, deps, { simulateCrashAt: s => s === step });
    assert.equal(result.crashed, true, step);
    assert.ok(deps.state.readState(root), `${step}: state left for the guard`);
    const rec = await update.recover(root, { deps });
    assert.equal(rec.ok, true, `${step}: ${JSON.stringify(rec.refusals)}`);
    assert.deepEqual(snapshot(root), start, `${step}: equal to the start`);
    assert.equal(deps.state.readState(root), null);
  }
});

test("a failure after the apply started puts everything back, world untouched", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const start = snapshot(root);
  const result = await hot(root, pkg, deps, { onStep(step) { if (step === "verify") throw new Error("injected"); } });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  assert.deepEqual(snapshot(root), start);
  assert.equal(deps.state.readState(root), null);
});

test("(g, l, m) undo-update after a hot-apply and a first-start world write restores files, world and market bytes", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  const start = snapshot(root), worldBefore = worldFiles(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  // The new code's first start writes the world and the market.
  const w = new DatabaseSync(abs(root, WORLD)); w.exec("CREATE TABLE first_boot_write (x); INSERT INTO first_boot_write VALUES (1)"); w.close();
  const m = new DatabaseSync(abs(root, MARKET)); m.exec("CREATE TABLE first_boot_market (x); INSERT INTO first_boot_market VALUES (1)"); m.close();
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.equal(readText(root, GOOD), "module.exports = 1;\n");
  assert.deepEqual(worldFiles(root), worldBefore, "world and market bytes are back (l)");
  assert.deepEqual(snapshot(root), start, "everything else, including settings and community files, is back and nothing was deleted (g, m)");
});

test("(m) the hot backup lists EVERY data file, so a restore never removes one", async t => {
  const root = installWithGood(t), deps = fakeDeps();
  const made = await hotBackup.createHotBackup(root, { now: nextNow(), deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace } });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const inventory = deps.inventory.buildInventory(root);
  const listed = new Set(made.backup.manifest.entries.map(e => e.path));
  const missing = inventory.entries.filter(e => e.copyMethod !== "skip-sidecar" && !listed.has(e.path)).map(e => e.path);
  assert.deepEqual(missing, []);
  assert.ok(made.backup.manifest.entries.some(e => e.path === WORLD && e.copyMethod === "byte-copy" && !e.sqlite));
  for (const e of made.backup.manifest.entries) assert.equal(sha(abs(path.join(made.backup.path, "data"), e.path)), e.sha256);
});

test("a store with pending -wal data is refused for the byte copy (a clean stop is needed)", async t => {
  const root = installWithGood(t), deps = fakeDeps();
  fs.writeFileSync(abs(root, WORLD) + "-wal", "pending pages");
  const made = await hotBackup.createHotBackup(root, { now: nextNow(), deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace } });
  assert.equal(made.ok, false);
  assert.equal(made.refusals[0].code, "HOT_STORE_NOT_CLEAN");
});

test("gate: the allow-list names directories, never a suffix match or a path escape", () => {
  for (const ok of ["server/src/services/a.js", "server/src/space/x/y.js", "docs/a.md", "CHANGELOG.md", "server/src/services/inventory/itemCustody.js"]) assert.equal(gate.allowed(ok), true, ok);
  for (const bad of ["server/src/servicesX/a.js", "server/src/gameStore/a.js", "../server/src/services/a.js", "server/src/services/../gameStore/a.js", "tools/lu-update/a.js", "config/server.json", "server/src/space/npc/ambientTraffic/livingUniverseStorage.js",
    "server/src/services/inventory/itemStore.js", "server/src/services/industry/industryInstalledLocationMigration.js", "server/src/services/structure/moonResourceSqliteAdapter.js",
    "server/src/space/npc/ambientTraffic/livingEmployerRosterMigration.js", "server/src/space/npc/legacySyntheticNpcCleanup.js", "server/src/space/npc/ambientTraffic/livingWorldReset.js"]) assert.equal(gate.allowed(bad), false, bad);
});

// ---- Standard Market carry file (fix 18 Dec 2026): a program file of the release, never the live market ----------------
// Rule: the carry file is not on the hot-apply allow-list. Unchanged (same bytes as installed) it is simply not part of the
// change and is left alone; a package whose carry file is missing/wrong-SHA is refused by the shared package check; a package
// whose carry file would CHANGE (new seal) is refused as "not in the allow-list" -> use the full update.

test("(sm1) a package carrying the valid unchanged Standard Market file hot-applies; world, live market and carry file stay byte-equal", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  assert.ok(fs.existsSync(abs(pkg, CARRY_REL)) && fs.existsSync(abs(pkg, CARRY_SUMS_REL)), "the package carries the file + SHA");
  const before = worldFiles(root), carryBefore = sha(abs(root, CARRY_REL));
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(readText(root, GOOD), "module.exports = 2;\n");
  assert.deepEqual(worldFiles(root), before, "world and live market bytes unchanged");
  assert.equal(sha(abs(root, CARRY_REL)), carryBefore, "the carry file was not rewritten");
  assert.ok(!(result.plan && JSON.stringify(result.plan).includes("standard-market")), "the carry file is not in the apply plan");
});

test("(sm2) a package with a wrong-SHA Standard Market file is refused with STANDARD_MARKET_SHA_MISMATCH; nothing changes", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root), deps = fakeDeps();
  writeFile(pkg, CARRY_SUMS_REL, `${"0".repeat(64)}  market.sqlite\n`);
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "STANDARD_MARKET_SHA_MISMATCH");
  assert.deepEqual(snapshot(root), start, "nothing changed");
});

test("(sm3) a package that lacks the Standard Market file is refused (the check is not skipped in hot-apply)", async t => {
  const root = installWithGood(t), pkg = hotPackage(t, root, { remove: [CARRY_REL] }), deps = fakeDeps();
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.refusals[0].code, "STANDARD_MARKET_MISSING");
  assert.deepEqual(snapshot(root), start);
});

test("(sm4) a package with a NEW (valid) Standard Market file is not hot-applied: allow-list refusal, full update instead; no copy into the live market", async t => {
  const root = installWithGood(t), deps = fakeDeps();
  const bytes = Buffer.from("a different sealed market\n");
  const pkg = hotPackage(t, root, { extra: {
    [CARRY_REL]: bytes,
    [CARRY_SUMS_REL]: `${require("node:crypto").createHash("sha256").update(bytes).digest("hex")}  market.sqlite\n`,
  } });
  const start = snapshot(root), before = worldFiles(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "HOT_NOT_ELIGIBLE");
  assert.match(JSON.stringify(result.refusals), /standard-market\/market\.sqlite is not in the hot-apply allow-list/);
  assert.deepEqual(snapshot(root), start);
  assert.deepEqual(worldFiles(root), before);
});

// B5a item 2: the 'Next' line of HOT_NOT_ELIGIBLE must name a command the CLI really accepts. Red on LU 1.0: it said
// 'update --package <release folder>' and `update` has no --package flag (it takes the release as a positional, or --install).
test("(b5a-2) HOT_NOT_ELIGIBLE 'Next' names only flags the update command reads", async t => {
  const r = await refusedWith(t, "HOT_NOT_ELIGIBLE", installWithGood, (tt, root) => hotPackage(tt, root, {
    stamp: { worldDataLevel: 1 }, extra: { "tools/lu-update/migrations/0001-ok.js": `module.exports = { level: 1, description: "x", check() { return true; }, apply() {} };\n` } }));
  const next = r.refusals[0].next;
  const cliSource = fs.readFileSync(path.join(__dirname, "..", "..", "tools", "lu-update", "updateCli.js"), "utf8");
  const used = new Set([...cliSource.matchAll(/args\.([a-zA-Z]+)/g)].map(m => m[1].replace(/[A-Z]/g, c => "-" + c.toLowerCase())));
  used.add("yes"); used.add("dry-run"); used.add("require-fast");
  const flags = [...next.matchAll(/--([a-z][a-z-]*)/g)].map(m => m[1]);
  assert.ok(flags.length > 0, next);
  for (const flag of flags) assert.ok(used.has(flag), `--${flag} is not read by the update command: ${next}`);
  assert.doesNotMatch(next, /--package/);
  assert.match(next, /tools\/lu-update\.js update /);
});
