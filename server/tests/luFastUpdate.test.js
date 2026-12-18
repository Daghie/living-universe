"use strict";

// FW5 piece A (design drive1 lu/internal-docs/DESIGN-update-5min-20261215.md row A): the fast
// update class and its flow. A fast-class update never writes the world or the market: one byte
// snapshot (SQLite mains WITH their -wal), program apply, byte-identity proof, one live
// read-only quick_check per store, pending first-start receipt with the fingerprint lineage.
//
// Rows A1-A10 of the design table; every named mutant is run red first (see the gate log).
// Fixtures and deps: helpers/luUpdateP5Fakes.js (the same seam update.js's own tests use).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, writeFile, readText, snapshot, makeInstall, makePackage, fakeDeps, nextNow, sha } = F;

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const hotBackup = require(path.join(repoRoot, "tools", "lu-update", "hotBackup.js"));
const realBackup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
const { CONTRACT_REL } = require(path.join(repoRoot, "tools", "lu-update", "worldContract.js"));
const PENDING_REL = "_local/lu-update/world-upgrade-pending.json";

const STEP_OK = `module.exports = { level: 1, description: "verify supported world", check() { return true; }, apply() {} };\n`;
const GUARD_FILE = "server/src/_secondary/luWriterStartGuard.js";
const STORE_FILE = "server/src/gameStore/sqliteStore.js";
const STORE_STUB = `"use strict";
const luWriterStartGuard = require("../_secondary/luWriterStartGuard");
function admitOne() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
function admitTwo() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
function admitThree() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
module.exports = { admitOne, admitTwo, admitThree };
`;

async function run(root, pkg, deps, extra = {}) {
  const lines = [];
  const result = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (line) => lines.push(line), ...extra });
  result.lines = result.lines || [];
  return { result, lines };
}

// The class line reaches the operator through the logged plan on a successful run and through the
// refusal's own plan lines when the update is refused (e.g. blocked); either proves the class.
const allLines = ({ result, lines }) => [...lines, ...(result.lines || [])];

const pinnedOf = (deps, root, name) => deps.backup.listBackups(root).find((b) => b.name === name).pinned;
function statOf(file) {
  const st = fs.statSync(file, { bigint: true });
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}
const dataStats = (root) => [WORLD, MARKET].map((rel) => statOf(abs(root, rel)));
const dataShas = (root) => [WORLD, MARKET].map((rel) => sha(abs(root, rel)));
const manifestOf = (backupPath) => JSON.parse(fs.readFileSync(path.join(backupPath, "manifest.json"), "utf8"));
function ownerRows(worldFile) {
  const db = new DatabaseSync(worldFile, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_persistence_owners'").get()) return [];
    return db.prepare("SELECT * FROM _persistence_owners").all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
function hasTable(file, table) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// The fast flow itself

test("a fast-class update changes only program files; the world and market stay byte- and stat-equal", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  const before = { stats: dataStats(root), shas: dataShas(root), start: snapshot(root) };

  const { result, lines } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.fast, true);

  assert.ok(lines.some((l) => l === "Update class: fast (no world or market change)"), `class line:\n${lines.join("\n")}`);
  assert.equal(readText(root, "server/src/a.js"), readText(pkg, "server/src/a.js"));
  assert.equal(readText(root, "server/src/b.js"), "module.exports = 2;\n");
  assert.equal(fs.existsSync(abs(root, "server/src/dropped.js")), false, "a file the release dropped is removed");
  const xeve = JSON.parse(readText(root, "evejs.config.x-eve.json"));
  assert.equal(xeve.livingUniversePopulationSize, 7777, "the player's value is kept");
  assert.equal(xeve.brandNewSetting, true, "the new key is carried in");

  assert.deepEqual(dataStats(root), before.stats, "world and market stat-equal (never opened for write)");
  assert.deepEqual(dataShas(root), before.shas, "world and market byte-equal");
  assert.deepEqual(ownerRows(abs(root, WORLD)), [], "no lease row was ever written");
  assert.equal(hasTable(abs(root, WORLD), "_lu_world_upgrades"), false, "no challenge row was ever written");

  const manifest = manifestOf(result.backup.path);
  assert.equal(manifest.fast, true);
  assert.equal(manifest.pinned, true);
  assert.ok(manifest.entries.every((e) => e.type !== "file" || e.copyMethod === "byte-copy"));
  const worldEntry = manifest.entries.find((e) => e.path === WORLD);
  assert.ok(worldEntry.sidecars && Array.isArray(worldEntry.sidecars), "the world entry carries its sidecar list");
  assert.equal(worldEntry.sourceStat && typeof worldEntry.sourceStat.ino, "string", "the world entry records its source stat");
  assert.equal(pinnedOf(deps, root, result.backup.name), true, "the snapshot stays pinned until the first start");

  const pending = JSON.parse(readText(root, PENDING_REL));
  assert.equal(pending.lineage.kind, "fingerprint");
  assert.equal(pending.lineage.world.sha256, sha(abs(root, WORLD)));
  // The class-time read-only opens of a WAL-mode world can leave an empty -wal behind before the
  // snapshot; the lineage must name exactly whatever the snapshot recorded.
  const walFile = `${abs(root, WORLD)}-wal`;
  assert.equal(pending.lineage.world.walSha256, fs.existsSync(walFile) ? sha(walFile) : null);
  assert.equal(typeof pending.lineage.world.ino, "string", "the lineage inode is a string (piece B compares strings; an inode can exceed 2^53)");
  assert.equal(pending.lineage.world.ino, String(worldEntry.sourceStat.ino));
  const program = JSON.parse(fs.readFileSync(path.join(result.backup.path, "program.json"), "utf8"));
  assert.equal(program.fast, true);
  assert.equal(program.readinessNonce, pending.nonce);
  assert.equal(deps.state.readState(root), null, "no unfinished run");
  assert.equal(deps.runNpmCi.calls.length, 0, "no npm ci in the fast class");
  assert.ok(lines.some((l) => /Live quick checks passed \(2 stores/.test(l)), "W1/W2 really ran on the live files");
});

test("dry-run shows the class line and changes nothing", async (t) => {
  const root = makeInstall(t);
  const start = snapshot(root);
  const { result } = await run(root, makePackage(t), fakeDeps(), { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.dryRun, true);
  assert.ok(result.lines.some((l) => l === "Update class: fast (no world or market change)"), `class line:\n${result.lines.join("\n")}`);
  assert.deepEqual(snapshot(root), start);
});

test("the fast class has no code allow-list: a release that changes the update tool itself still applies fast", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: { "tools/lu-update/fastUpdate.js": "// fastUpdate v2\n" } });
  const { result } = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.fast, true);
  assert.equal(readText(root, "tools/lu-update/fastUpdate.js"), "// fastUpdate v2\n");
});

// ---------------------------------------------------------------------------------------------
// A2: every full-class condition, one row each, reason printed (A1's step row included)

test("(a1) a pending world step keeps the full path, and the plan names it", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const { result, lines } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /Update class: full, because .*a world step is pending/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
  assert.equal(deps.worldLevel.readWorldLevel(abs(root, WORLD)).level, 1, "the full path ran the step");
  assert.equal(manifestOf(result.backup.path).fast, undefined, "the full path's backup is not a fast snapshot");
});

test("(a2-level) a world data level change keeps the full path, and the plan names it", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const { result, lines } = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /the world data level changes \(0 -> 1\)/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
});

test("(a2-contract) a changed saved-world contract keeps the full path", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: {
    [CONTRACT_REL]: JSON.stringify({ populationRevision: 22, territoryVersion: 1, storageSchemaVersion: 6,
      legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 2 }) } });
  const { result, lines } = await run(root, pkg, fakeDeps());
  assert.notEqual(result.fast, true, "a changed contract never runs the fast class");
  assert.ok(allLines({ result, lines }).some((l) => /the saved-world contract differs/.test(l)),
    `class line:\n${allLines({ result, lines }).join("\n")}`);
});

test("(a2-version) an EveJS version change keeps the full path", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  // The real stamp lets EveJS move forward with an LU update; model that allowance here so the
  // class check - not the compatibility gate - is what this row exercises.
  const baseStamp = deps.stamp;
  deps.stamp = { ...baseStamp, checkUpdateCompatibility: ({ installed, pkg }) => {
    const order = baseStamp.compareVersions(installed.stamp.luRelease, pkg.luRelease);
    return { ok: true, action: "update", writesStamp: true, order: { order, by: "luRelease" }, reasons: [], notes: [], stampMismatch: false };
  } };
  const pkg = makePackage(t, { evejs: "261108.2" });
  const { result, lines } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /the EveJS version changes \(261108\.1 -> 261108\.2\)/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
});

test("(a2-baseline) a writer-baseline adoption keeps the full path", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const worldUpgrade = require(path.join(repoRoot, "tools", "lu-update", "worldUpgrade.js"));
  const marketProgram = require(path.join(repoRoot, "tools", "lu-update", "marketProgram.js"));
  deps.checkWorldWriterBaseline = (r) => worldUpgrade.checkWriterBaseline(r);
  deps.checkWriterBaseline = (r, options) => marketProgram.checkWriterFenceBaseline(r, options);
  const pkg = makePackage(t, { extraFiles: {
    [GUARD_FILE]: fs.readFileSync(path.join(repoRoot, GUARD_FILE)),
    [STORE_FILE]: STORE_STUB } });
  const { result, lines } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /the writer baseline must be adopted/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
  assert.ok(result.notices.some((line) => /One-time writer-baseline adoption/.test(line)), "the full path adopted the baseline");
});

test("(a2-deps) changed server packages without a prebuilt set keep the full path (npm ci runs)", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const { result, lines } = await run(root, makePackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /server packages change and the release carries no matching prebuilt set/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
  assert.equal(deps.runNpmCi.calls.length, 2, "npm ci ran in the install and server folders");
});

test("(a2-market) changed market sources without a prebuilt binary keep the full path", async (t) => {
  const root = makeInstall(t);
  const { result, lines } = await run(root, makePackage(t, { marketSource: true }), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /the market program must be rebuilt/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
});

// fw5 join j1: A's temporary stand-ins for F and G (realShapedF/realShapedG and the two a2-stub
// rows) are gone; the same contracts (journal before rename, created tracking, digest-dir record
// in the state file, refusal text reported, everything put back) are exercised through the REAL
// modules in luFastUpdateJoin.test.js (J1, J1b).

// ---------------------------------------------------------------------------------------------
// A3-A10: the flow's own protections

test("(a3) every store open is read-only: no lease row, no challenge table, world and market untouched", async (t) => {
  const root = makeInstall(t);
  const before = { shas: dataShas(root), owners: ownerRows(abs(root, WORLD)) };
  const { result } = await run(root, makePackage(t), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(dataShas(root), before.shas);
  assert.deepEqual(ownerRows(abs(root, WORLD)), before.owners, "the maintenance lease was never taken");
  assert.equal(hasTable(abs(root, WORLD), "_lu_world_upgrades"), false);
});

test("(a4) a write to the world between the snapshot and the verify aborts; program files byte-equal, data restored", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const before = { shas: dataShas(root), start: snapshot(root) };
  const { result } = await run(root, makePackage(t), deps, { onStep(step) {
    if (step === "applied") {
      const db = new DatabaseSync(abs(root, WORLD));
      db.exec("CREATE TABLE sneaked (x)");
      db.close();
    }
  } });
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  // Flaky in the combined run (1 of 3, A's own tree 0 of 3): whether the sneaked write ends in the main file
  // (stat check: "(a writer slipped in)") or only in the -wal (sidecar check) depends on the checkpoint
  // timing at close. Both are the same detection; the row still pins abort + restore below.
  assert.match(result.refusals[0].message, /(gamestore\.sqlite|gamestore\.sqlite-wal) changed during the update/);
  assert.equal(readText(root, "server/src/a.js"), 'module.exports = "a1";\n', "program files put back byte-equal");
  assert.equal(fs.existsSync(abs(root, "server/src/b.js")), false, "a file the failed update created is gone");
  assert.deepEqual(dataShas(root), before.shas, "the writer's changes were restored from the snapshot");
  assert.equal(fs.existsSync(abs(root, PENDING_REL)), false, "nothing was certified");
  assert.equal(pinnedOf(deps, root, result.refusals[0].details.backup.split("/").pop()), false, "the failed snapshot is not pinned");
  assert.equal(deps.state.readState(root), null);
  void before.start;
});

test("(a5) a row committed only to the -wal survives in the snapshot pair", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  // Hold a read snapshot open so the writer's close cannot checkpoint the -wal away.
  const reader = new DatabaseSync(abs(root, WORLD));
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM characters").get();
  const writer = new DatabaseSync(abs(root, WORLD));
  writer.prepare("INSERT INTO characters VALUES ('140000009', '{\"name\":\"WalOnly\"}')").run();
  writer.close();
  const walFile = `${abs(root, WORLD)}-wal`;
  assert.equal(fs.existsSync(walFile) && fs.statSync(walFile).size > 0, true, "the fixture leaves a non-empty -wal");
  try {
    const { result } = await run(root, makePackage(t), deps);
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    const live = new DatabaseSync(abs(root, WORLD), { readOnly: true });
    try {
      assert.equal(live.prepare("SELECT json FROM characters WHERE key='140000009'").get().json, '{"name":"WalOnly"}', "the live world still has the row");
    } finally {
      live.close();
    }
    const manifest = manifestOf(result.backup.path);
    const entry = manifest.entries.find((e) => e.path === WORLD);
    assert.deepEqual(entry.sidecars.map((s) => s.suffix), ["-wal"], "the snapshot copied the -wal with the main");
    assert.equal(entry.sidecars[0].sha256, sha(walFile), "the -wal copy is byte-equal");
    const copiedPair = abs(path.join(result.backup.path, "data"), WORLD);
    assert.equal(fs.existsSync(`${copiedPair}-wal`), true);
    const pair = new DatabaseSync(copiedPair, { readOnly: true });
    try {
      assert.equal(pair.prepare("SELECT json FROM characters WHERE key='140000009'").get().json, '{"name":"WalOnly"}',
        "the copied pair alone holds the row");
    } finally {
      pair.close();
    }
    const pending = JSON.parse(readText(root, PENDING_REL));
    assert.equal(pending.lineage.world.walSha256, sha(walFile), "the lineage names the -wal hash (design sec 2.4)");
  } finally {
    reader.close();
  }
});

test("(a5b) verifyBackup re-hashes a fast snapshot's -wal copies (the real backup module)", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const reader = new DatabaseSync(abs(root, WORLD));
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM characters").get();
  const writer = new DatabaseSync(abs(root, WORLD));
  writer.prepare("INSERT INTO characters VALUES ('140000009', '{\"name\":\"WalOnly\"}')").run();
  writer.close();
  try {
    const made = await hotBackup.createFastSnapshot(root, { now: nextNow(),
      deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace, readWorldLevel: deps.worldLevel.readWorldLevel } });
    assert.equal(made.ok, true, JSON.stringify(made.refusals));
    assert.equal((await realBackup.verifyBackup(made.backup.path)).ok, true, "the intact pair verifies");
    const walCopy = `${abs(path.join(made.backup.path, "data"), WORLD)}-wal`;
    fs.writeFileSync(walCopy, Buffer.concat([fs.readFileSync(walCopy), Buffer.from("rot")]));
    const bad = await realBackup.verifyBackup(made.backup.path);
    assert.equal(bad.ok, false, "bit-rot in the -wal copy is caught");
    assert.ok(bad.problems.some((p) => p.path === `${WORLD}-wal`), JSON.stringify(bad.problems));
  } finally {
    reader.close();
  }
});

test("(a6) bit-rot in the snapshot stops the update before any program file changes (the REAL verifyBackup re-hash)", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  deps.backup = { ...deps.backup, verifyBackup: realBackup.verifyBackup }; // the sidecar-aware re-hash, not the fake's
  const start = snapshot(root);
  const { result } = await run(root, makePackage(t), deps, { onStep(step, info) {
    if (step !== "snapshot" || !info || !info.backup) return;
    const file = abs(path.join(info.backup, "data"), WORLD);
    const buf = fs.readFileSync(file);
    buf[0] ^= 0xff;
    fs.writeFileSync(file, buf);
  } });
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "BACKUP_UNVERIFIED");
  assert.deepEqual(snapshot(root), start, "no program file was touched");
  assert.equal(deps.state.readState(root), null);
});

test("(a7) a red live quick_check puts the program files back and changes nothing", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  deps.fastQuickCheck = () => false;
  const before = { shas: dataShas(root), start: snapshot(root) };
  const { result } = await run(root, makePackage(t), deps);
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  assert.match(result.refusals[0].message, /fails its integrity check.*the world fails its check; nothing was changed/);
  assert.deepEqual(dataShas(root), before.shas);
  assert.deepEqual(snapshot(root), before.start);
  assert.equal(deps.state.readState(root), null);
});

test("(a8) a cut-off at each step is finished by recover: byte-equal program files, stat-equal data", async (t) => {
  const steps = ["preparing", "snapshot", "backed-up", "program-saved", "apply-file", "applied", "verify", "verified", "committed"];
  for (const step of steps) {
    const root = makeInstall(t);
    const deps = fakeDeps();
    const before = { start: snapshot(root), stats: dataStats(root) };
    const { result } = await run(root, makePackage(t), deps, { simulateCrashAt: (s) => s === step });
    assert.equal(result.crashed, true, `${step}: ${JSON.stringify(result.refusals)}`);
    assert.ok(deps.state.readState(root), `${step}: the state file is there for the guard`);
    const rec = await update.recover(root, { deps });
    assert.equal(rec.ok, true, `${step}: ${JSON.stringify(rec.refusals)}`);
    assert.equal(deps.state.readState(root), null, `${step}: the run is finished`);
    if (step === "committed") {
      assert.equal(readText(root, "server/src/a.js"), 'module.exports = "a2";\n', "committed: the update stands");
    } else {
      assert.deepEqual(snapshot(root), before.start, `${step}: byte-equal to the start`);
      assert.deepEqual(dataStats(root), before.stats, `${step}: stat-equal data`);
    }
  }
});

test("(a9) a syntax error in a changed .js puts everything back", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const start = snapshot(root);
  const pkg = makePackage(t, { extraFiles: { "server/src/a.js": "module.exports = \"a2\";\nthrow" } });
  const { result } = await run(root, pkg, deps);
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  assert.match(result.refusals[0].message, /server\/src\/a\.js does not compile/);
  assert.deepEqual(snapshot(root), start, "everything was put back");
  assert.equal(deps.state.readState(root), null);
});

test("(a10) a non-empty -journal refuses the fast update before anything changes", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const start = snapshot(root);
  fs.writeFileSync(`${abs(root, WORLD)}-journal`, "an unresolved rollback");
  const { result } = await run(root, makePackage(t), deps);
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "STORE_NOT_CLEAN");
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.match(result.refusals[0].message, /gamestore\.sqlite-journal/);
  fs.rmSync(`${abs(root, WORLD)}-journal`, { force: true }); // the row's own artifact; a read of the world is impossible while it exists
  assert.deepEqual(snapshot(root), start);
  assert.equal(deps.state.readState(root), null);
  assert.deepEqual(fs.existsSync(abs(root, "_backup/lu-data")) ? fs.readdirSync(abs(root, "_backup/lu-data")).filter((n) => !n.startsWith(".")) : [],
    [], "no backup was made");
});

// ---------------------------------------------------------------------------------------------
// Fix round 1 (Opus FINAL f0f5b8ef): rows 1, 3, 4, 5, 6, 7 of the brief, each RED on r1 code first.

test("(a9-esm) changed .js files that are ES modules or CommonJS with a top-level return compile; no false red", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { extraFiles: {
    "tools/lu-monitor/app/core.js": "import { x } from \"./other.js\";\nexport const y = x + 1;\nexport default function f() { return import.meta.url; }\n",
    "tools/ConfigEditor/app/ui/js/api.js": "export const api = async () => await Promise.resolve(1);\n",
    "server/src/ret.js": "#!/usr/bin/env node\nif (process.env.NOPE) return;\nmodule.exports = 1;\n",
  } });
  const { result } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.fast, true);
  assert.equal(readText(root, "server/src/ret.js"), readText(pkg, "server/src/ret.js"));
});

test("(a9-esm-bad) a real syntax error in an ES module file still puts everything back", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const start = snapshot(root);
  const pkg = makePackage(t, { extraFiles: { "tools/lu-monitor/app/core.js": "export const y = ;\n" } });
  const { result } = await run(root, pkg, deps);
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.match(result.refusals[0].message, /tools\/lu-monitor\/app\/core\.js does not compile/);
  assert.deepEqual(snapshot(root), start);
});

test("(a4b) a write that only reaches the -wal after the snapshot aborts, and the rollback restores the -wal too", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const before = { shas: dataShas(root), start: snapshot(root) };
  let reader = null;
  let walBefore = null;
  const { result } = await run(root, makePackage(t), deps, { onStep(step) {
    if (step !== "applied") return;
    const walFile = `${abs(root, WORLD)}-wal`;
    walBefore = fs.existsSync(walFile) ? sha(walFile) : null;
    // A held read snapshot keeps the writer's close from checkpointing: the row lands in the -wal only.
    reader = new DatabaseSync(abs(root, WORLD));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM characters").get();
    const writer = new DatabaseSync(abs(root, WORLD));
    writer.prepare("INSERT INTO characters VALUES ('140000777', '{\"name\":\"Sneaked\"}')").run();
    writer.close();
  } });
  try {
    assert.equal(fs.existsSync(`${abs(root, WORLD)}-wal`) || walBefore !== null, true, "fixture: the row went through a -wal");
    assert.equal(result.ok, false, JSON.stringify(result.refusals));
    assert.equal(result.refusals[0].code, "UPDATE_FAILED");
    assert.match(result.refusals[0].message, /gamestore\.sqlite-wal (changed|appeared) during the update/);
    assert.deepEqual(dataShas(root), before.shas, "the main file is unchanged and the world still hashes as at the start");
    const manifest = manifestOf(result.refusals[0].details.backup);
    const entry = manifest.entries.find((e) => e.path === WORLD);
    const recorded = entry.sidecars.find((s) => s.suffix === "-wal");
    const walFile = `${abs(root, WORLD)}-wal`;
    if (recorded) {
      assert.equal(fs.existsSync(walFile), true, "the snapshot's -wal is back");
      assert.equal(sha(walFile), recorded.sha256, "the -wal is byte-equal to the snapshot's (the sneaked row is gone)");
    } else {
      assert.equal(fs.existsSync(walFile) && fs.statSync(walFile).size > 0, false, "no -wal rows survive (the snapshot had none)");
    }
    assert.equal(fs.existsSync(abs(root, PENDING_REL)), false, "nothing was certified");
  } finally {
    if (reader) { try { reader.close(); } catch { /* the rolled-back -wal is gone under it */ } }
  }
});

test("(a1c) a pending market step keeps the full path, and the plan names it (direct row)", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const step = `module.exports = { description: "verify retained market", apply() {} };\n`;
  const { result, lines } = await run(root, makePackage(t, { marketSteps: { "0001-index.js": step } }), deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /Update class: full, because .*a market step is pending/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
  assert.equal(manifestOf(result.backup.path).fast, undefined, "the full path's backup is not a fast snapshot");
});

test("(a5c) a source file that changes while it is being copied aborts the snapshot (copy-time stat)", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const start = snapshot(root);
  const worldFile = abs(root, WORLD);
  const original = realBackup.copyFileHashed;
  realBackup.copyFileHashed = async (source, target, ...rest) => {
    const copied = await original(source, target, ...rest);
    if (source === worldFile) fs.utimesSync(source, new Date(), new Date(Date.now() + 5000)); // a writer touched it mid-copy
    return copied;
  };
  let result;
  try {
    ({ result } = await run(root, makePackage(t), deps));
  } finally {
    realBackup.copyFileHashed = original;
  }
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "BACKUP_FAILED");
  assert.match(result.refusals[0].message, /gamestore\.sqlite changed while it was copied/);
  assert.equal(fs.existsSync(abs(root, PENDING_REL)), false, "nothing was certified");
  assert.equal(readText(root, "server/src/a.js"), 'module.exports = "a1";\n', "no program file was touched");
  void start;
  assert.equal(deps.state.readState(root), null);
});

test("(a13) a world without its identity row keeps the full path (class reason, not fast-then-rollback)", async (t) => {
  const root = makeInstall(t);
  const db = new DatabaseSync(abs(root, WORLD));
  db.exec("DROP TABLE _lu_world_identity");
  db.close();
  const deps = fakeDeps();
  const { result, lines } = await run(root, makePackage(t), deps);
  assert.notEqual(result.fast, true, "a world with no identity is never fast");
  assert.ok(allLines({ result, lines }).some((l) => /Update class: full, because .*the saved world has no identity/.test(l)),
    `class line:\n${allLines({ result, lines }).join("\n")}`);
});

test("(a11) W4: a red validateTarget worker refuses at step 8 with the program files byte-equal", async (t) => {
  // validateTarget on the live world uses the same targetMatches the class precheck uses, so a real
  // saved population that fails it is already a blocker (a11b). The W4 wait is exercised through
  // the deps.fastValidateTarget seam (like deps.fastQuickCheck for W1): the class is fast, W4 says no.
  const root = makeInstall(t);
  const deps = fakeDeps();
  const asked = [];
  deps.fastValidateTarget = (dbPath, target) => { asked.push([dbPath, target]); return { ok: false, code: "LU_MIGRATION_TARGET_MISMATCH", message: "rowSplitRevision differs" }; };
  const start = snapshot(root);
  const before = dataShas(root);
  const { result, lines } = await run(root, makePackage(t), deps);
  assert.ok(allLines({ result, lines }).some((l) => l === "Update class: fast (no world or market change)"));
  assert.equal(asked.length, 1);
  assert.equal(asked[0][0], abs(root, WORLD), "W4 reads the live world");
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  assert.match(result.refusals[0].message, /does not satisfy this release's saved-world contract.*rowSplitRevision differs.*nothing was changed/);
  assert.deepEqual(snapshot(root), start, "program files byte-equal");
  assert.deepEqual(dataShas(root), before);
  assert.equal(deps.state.readState(root), null);
});

test("(a11b) a saved population with another rowSplitRevision than the (equal) contracts is refused before any write", async (t) => {
  const bumped = JSON.stringify({ populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6,
    legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 3 });
  const root = makeInstall(t, { release: { extraFiles: { "server/src/dropped.js": "old\n", "server/src/unchanged.js": "same\n", [CONTRACT_REL]: bumped } } });
  const deps = fakeDeps();
  const start = snapshot(root);
  const { result, lines } = await run(root, makePackage(t, { extraFiles: { [CONTRACT_REL]: bumped } }), deps);
  assert.notEqual(result.fast, true);
  assert.equal(result.ok, false, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.ok(allLines({ result, lines }).some((l) => /Update class: full, because the update has blockers/.test(l)));
  assert.deepEqual(snapshot(root), start, "nothing changed");
});

test("(a12) an install without the moon composition pack, a release with the generator, static data present -> full path", async (t) => {
  const root = makeInstall(t);
  writeFile(root, "_local/gameStore/data/invTypes/data.json", "{}\n");
  const calls = [];
  const deps = { ...fakeDeps(), runMoonGenerator: (call) => {
    calls.push(call);
    writeFile(call.cwd, "_local/gameStore/moon-compositions.json", "{\"moons\":{}}\n");
    return { ok: true, code: 0, output: "{}" };
  } };
  const pkg = makePackage(t, { extraFiles: { "tools/moon-data/generate-moon-composition-pack.js": "// stand-in\n" } });
  const { result, lines } = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true, "the fast class never runs the generator");
  assert.ok(allLines({ result, lines }).some((l) => /Update class: full, because .*moon-pack-missing/.test(l)), `class line:\n${allLines({ result, lines }).join("\n")}`);
  assert.equal(calls.length, 1, "the full path made the pack");
});

test("(a12b) no static data: the fast class proceeds and prints the same notice as the plan", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: { "tools/moon-data/generate-moon-composition-pack.js": "// stand-in\n" } });
  const { result, lines } = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.fast, true);
  assert.ok(allLines({ result, lines }).some((l) => /has no moon composition pack .*cannot be made here/.test(l)), allLines({ result, lines }).join("\n"));
});

// ---- r3 rows ---------------------------------------------------------------------------------
const fastUpdateMod = require(path.join(repoRoot, "tools", "lu-update", "fastUpdate.js"));
const os = require("node:os");

function tmpDb(t) {
  const dir = fs.mkdtempSync(path.join(process.env.LU_TEST_TMP || os.tmpdir(), "fw5-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "gamestore.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t(a); INSERT INTO t VALUES (1);");
  return { file, db };
}

test("(r3-1) a held lock is waited out: the quick check passes once it is released", async (t) => {
  const { file, db } = tmpDb(t);
  db.exec("BEGIN EXCLUSIVE");
  setTimeout(() => { db.exec("COMMIT"); db.close(); }, 800);
  const r = await fastUpdateMod.startQuickCheck(file, []);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("(r3-2) a lock that never clears is reported LOCKED, never as a failed integrity check", async (t) => {
  const { file, db } = tmpDb(t);
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => { try { db.exec("ROLLBACK"); db.close(); } catch { /* closed */ } });
  const prev = process.env.LU_FAST_LOCK_WAIT_MS;
  process.env.LU_FAST_LOCK_WAIT_MS = "600";
  t.after(() => { if (prev === undefined) delete process.env.LU_FAST_LOCK_WAIT_MS; else process.env.LU_FAST_LOCK_WAIT_MS = prev; });
  const r = await fastUpdateMod.startQuickCheck(file, []);
  assert.equal(r.ok, false);
  assert.equal(r.locked, true, JSON.stringify(r));
});

test("(r3-3) the flow turns a locked live check into a LOCKED refusal, not 'fails its integrity check'", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  deps.fastQuickCheck = () => ({ ok: false, locked: true, error: "database is locked" });
  const before = snapshot(root);
  const { result } = await run(root, makePackage(t), deps);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.refusals[0].message, /fails its integrity check/);
  assert.match(result.refusals[0].message, /locked by another process/);
  assert.deepEqual(snapshot(root), before);
});

test("(r3-4) 20 repeats with a competing opener holding the world briefly: 0 false reds", async (t) => {
  const { file, db } = tmpDb(t);
  db.close();
  for (let i = 0; i < 20; i += 1) {
    const other = new DatabaseSync(file);
    other.exec("BEGIN EXCLUSIVE");
    setTimeout(() => { other.exec("COMMIT"); other.close(); }, 120);
    const q = await fastUpdateMod.startQuickCheck(file, []);
    assert.equal(q.ok, true, `run ${i}: ${JSON.stringify(q)}`);
  }
});

test("(r3-5) the recorded source inode is the exact decimal string of the BIGINT (2^53+1 survives)", (t) => {
  const big = 9007199254740993n;
  const real = fs.statSync;
  const file = path.join(os.tmpdir(), "fw5-ino-probe");
  fs.statSync = (f, o) => {
    if (String(f) === file && o && o.bigint) return { ino: big, size: 5n, mtimeNs: 1n, ctimeNs: 2n };
    return real(f, o);
  };
  t.after(() => { fs.statSync = real; });
  const rec = hotBackup.sourceStat(file);
  assert.equal(typeof rec.ino, "string");
  assert.equal(rec.ino, String(big));
  assert.equal(rec.ino, "9007199254740993");
});
