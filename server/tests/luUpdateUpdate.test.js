"use strict";

// b23 O3 package P5: `update` (full-tree adapter), rollback, `undo-update`, `confirm-update` and
// `recover` for update runs. Spec: docs/specs/b23-update-backup-restore-SPEC.md sections
// 4.1, 4.5, 4.6, 5, 6 and 10 (P5 row).
//
// Acceptance rows (P5):
//   - every settings file edited before the update still matches after;
//   - a failure injected at apply, npm ci, migrate, verify and inside the rollback ends equal to
//     the start, or stops with the backup intact;
//   - undo-update restores program + data + modules;
//   - the pinned pre-update backup survives pruning.
// Plus the brief: git checkouts refused, DATA_ROOT_OVERRIDE refused by P5 itself, the market kept,
// the stamp written, new worlds given the code's level, an interrupted run recovered.
//
// Every install and package is a tiny fixture in a temp folder (helpers/luUpdateP5Fakes.js).
// Inventory/backup/process boundaries are modeled; SQLite fences, ordered steps,
// continuity proof and readiness receipt bindings use LU's real components.

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, writeFile, readText, snapshot, dbRows, makeInstall, makePackage, fakeDeps, nextNow } = F;
const { readOldLayout } = require("./helpers/rowImage");

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const fullTree = require(path.join(repoRoot, "tools", "lu-update", "fullTree.js"));
const startupReadiness = require(path.join(repoRoot, "tools", "lu-update", "startupReadiness.js"));
const worldReadiness = require(path.join(repoRoot, "tools", "lu-update", "worldReadiness.js"));
const { CONTRACT_REL } = require(path.join(repoRoot, "tools", "lu-update", "worldContract.js"));

const marketRebuildNotice = process.platform === "win32"
  ? /The next server start rebuilds it by itself \(Rust needed/
  : /cargo build --release --locked --manifest-path/;

// Receipt-only steps exercise ordering and rollback without introducing an
// undeclared business/schema transformation into an orchestration fixture.
const STEP_OK = `module.exports = { level: 1, description: "verify supported world", check() { return true; }, apply() {} };\n`;
const STEP_FAIL = `module.exports = { level: 1, description: "breaks", check() { return true; },
  apply(db) { db.exec("CREATE TABLE half (id INTEGER)"); throw new Error("step exploded"); } };\n`;
const MARKET_STEP = `module.exports = { description: "verify retained market", apply() {} };\n`;

function run(root, pkg, deps, extra = {}) {
  return update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), ...extra });
}

function throwAt(name, when = () => true) {
  return (step, info) => {
    if (step === name && when(info)) throw new Error(`injected failure at ${name}`);
  };
}

function backups(root) {
  const dir = abs(root, "_backup/lu-data");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")) : [];
}

// The updater only consumes readiness. Capture a representative durable Game owner and receipt
// here. The production Game boot and LU module gates have their own runtime acceptance tests.
function markGameBoot(root, epoch, instanceId = `world-supervisor:fixture:${epoch}`) {
  const db = new DatabaseSync(abs(root, WORLD));
  try {
    db.prepare(`INSERT INTO _persistence_owners (owner_role, epoch, instance_id, active, lease_expires_at, acquired_at)
      VALUES ('world', ?, ?, 0, 0, 'fixture') ON CONFLICT(owner_role) DO UPDATE SET epoch=excluded.epoch, instance_id=excluded.instance_id`)
      .run(epoch, instanceId);
  } finally {
    db.close();
  }
  return { epoch, instanceId };
}

function writeStartupReceipt(root, owner = markGameBoot(root, 1), extra = {}) {
  const request = startupReadiness.readStartupRequest(root);
  writeFile(root, startupReadiness.READY_REL, JSON.stringify({
    format: 1, nonce: request.nonce, stamp: request.stamp, worldPath: request.worldPath,
    worldIdentity: startupReadiness.readWorldIdentity(root), owner, readyAt: new Date().toISOString(), ...extra,
  }));
}

function addPlay(root) {
  const db = new DatabaseSync(abs(root, WORLD));
  db.prepare("INSERT INTO characters VALUES (?, ?)").run("140000009", "{\"name\":\"Later\"}");
  db.close();
}

function writePopulationRows(root, rows) {
  const db = new DatabaseSync(abs(root, WORLD));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS npcRuntimeState (key TEXT PRIMARY KEY, json TEXT)");
    db.exec("DELETE FROM npcRuntimeState WHERE key LIKE 'livingUniverse%'");
    const insert = db.prepare("INSERT INTO npcRuntimeState VALUES (?, ?)");
    for (const [key, json] of Object.entries(rows)) insert.run(key, json);
  } finally {
    db.close();
  }
}

function legacyPopulation(revision, territoryVersion = 1) {
  return { livingUniverse: JSON.stringify({ schemaVersion: 1, populationRevision: revision, updatedAtMs: 12_000,
    actors: { alpha: { actorID: "alpha" } }, flights: {}, encounters: {},
    corporateTerritories: territoryVersion === null ? undefined : { version: territoryVersion } }) };
}

function makeTerritorialPackage(t, options) {
  const pkg = makePackage(t, options);
  const rel = "server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js";
  // Ship the production guard. Package code must stay inert during inspection.
  writeFile(pkg, rel, `${readText(repoRoot, rel)}\nthrow new Error("The updater ran the package's territory code");\n`);
  return pkg;
}

// ---------------------------------------------------------------------------------------------
// Success path

test("update replaces program files, keeps operator files and the market, writes stamp and receipts", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  const marketBefore = dbRows(abs(root, MARKET));
  const worldBefore = dbRows(abs(root, WORLD));

  const result = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));

  assert.equal(readText(root, "server/src/a.js"), readText(pkg, "server/src/a.js"));
  assert.equal(readText(root, "server/src/b.js"), "module.exports = 2;\n");
  assert.equal(fs.existsSync(abs(root, "server/src/dropped.js")), false, "a file the release dropped is removed");
  assert.equal(readText(root, "tools/community/killboard.js"), "// operator's own tool\n", "operator file left alone");
  assert.equal(readText(root, "_local/certs/server.pem"), "CERT\n");
  assert.deepEqual(dbRows(abs(root, MARKET)), marketBefore, "the running market is kept");
  assert.deepEqual(dbRows(abs(root, WORLD)), worldBefore);

  const stamp = JSON.parse(readText(root, "config/lu-version.json"));
  assert.equal(stamp.luRelease, "261114.1");
  assert.equal(stamp.bundle, 23);
  assert.equal(stamp.commit, "b".repeat(40));
  const installed = JSON.parse(readText(root, ".evejs-installed-files.json"));
  assert.ok(installed.files.includes("server/src/b.js"), "expected: installed.files.includes(\"server/src/b.js\")");
  assert.ok(!installed.files.map((f) => f.toLowerCase()).includes("config/lu-version.json"), "the stamp is never in the stock list");

  const managed = JSON.parse(readText(root, "_local/living-universe-direct-deploy/managed-install.json"));
  const deployment = JSON.parse(readText(root, "_local/living-universe-direct-deploy/install.json"));
  assert.equal(managed.sourceCommit, "b".repeat(40));
  assert.equal(deployment.source.candidateCommit, "b".repeat(40));
  for (const rec of managed.files.filter((r) => r.kind === "managed")) {
    assert.equal(rec.sha256, F.sha(abs(root, rec.path)).toUpperCase(), `receipt matches ${rec.path}`);
  }
  assert.ok(managed.files.some((r) => r.path === "server/src/b.js"), "expected: managed.files.some((r) => r.path === \"server/src/b.js\")");
  assert.ok(!managed.files.some((r) => r.path === "server/src/dropped.js"), "expected: !managed.files.some((r) => r.path === \"server/src/dropped.js\")");

  const pre = result.backup;
  assert.equal(pre.manifest.kind, "pre-update");
  assert.equal(JSON.parse(fs.readFileSync(path.join(pre.path, "manifest.json"), "utf8")).pinned, true);
  const program = JSON.parse(fs.readFileSync(path.join(pre.path, "program.json"), "utf8"));
  assert.ok(program.files.some((f) => f.path === "server/src/dropped.js"), "expected: program.files.some((f) => f.path === \"server/src/dropped.js\")");
  assert.equal(deps.state.readState(root), null, "no unfinished run");
  assert.equal(deps.runNpmCi.calls.length, 0, "dependencies unchanged: npm ci not run");
});

test("update renews other stores while its real backup has reserved Market", async (t) => {
  const root = makeInstall(t);
  // FW5 piece A: this row tests the FULL path's lease renewal, so the package genuinely changes
  // the market sources (a full-class update); fast-class rows live in luFastUpdate.test.js.
  const pkg = makePackage(t, { marketSource: true });
  const deps = fakeDeps();
  const market = abs(root, MARKET);
  const extra = abs(root, "_local/gameStore/other.sqlite");
  const extraDb = new DatabaseSync(extra);
  extraDb.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('keep')");
  extraDb.close();

  let beat;
  const setInterval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (fn, delay, ...args) => {
    if (delay === 15000) beat = fn;
    return setInterval(fn, delay, ...args);
  });
  const realBackup = require(path.join(repoRoot, "tools/lu-update/backup.js"));
  const during = [];
  const after = [];
  deps.backup = { ...realBackup, async createBackup(root, options) {
    function tick(renewed) {
      assert.equal(typeof beat, "function");
      const restore = options.leases.map(lease => {
        const renew = lease.renew;
        lease.renew = () => { renewed.push(lease.path); return renew(); };
        return () => { lease.renew = renew; };
      });
      try { beat(); } finally { restore.forEach(restoreRenew => restoreRenew()); }
    }
    return realBackup.createBackup(root, {
      ...options, secondFolder: path.join(root, "backup-mirror"),
      onStep(step) {
        if (step === "leased") {
          const other = new DatabaseSync(market);
          try { assert.throws(() => other.exec("BEGIN IMMEDIATE"), { errcode: 5 }); }
          finally { other.close(); }
          tick(during);
        }
        if (step === "second") tick(after);
      },
    });
  } };

  const marketBefore = dbRows(market);
  const result = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(during.sort(), [abs(root, WORLD), extra].sort());
  assert.deepEqual(after.sort(), [abs(root, WORLD), extra, market].sort());
  assert.equal((await realBackup.verifyBackup(result.backup.path)).ok, true);
  assert.deepEqual(dbRows(market), marketBefore);
});

test("update can renew the installed store leases while a rehearsal step is running", async (t) => {
  const root = makeInstall(t);
  const started = abs(root, "rehearsal-started");
  const renewed = abs(root, "rehearsal-renewed");
  const step = `const fs = require("node:fs"), path = require("node:path");
    module.exports = { level: 1, description: "hold the copied rehearsal", check() { return true; }, apply(db) {
      const file = db.prepare("PRAGMA database_list").get().file;
      if (!path.basename(path.dirname(file)).startsWith("continuity-")) return;
      fs.writeFileSync(${JSON.stringify(started)}, "started");
      const until = Date.now() + 3000;
      const signal = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(${JSON.stringify(renewed)})) {
        if (Date.now() >= until) throw new Error("lease heartbeat did not run during rehearsal");
        Atomics.wait(signal, 0, 0, 10);
      }
    } };`;
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-heartbeat.js": step } });
  const setInterval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (fn, delay, ...args) => {
    if (delay !== 15000) return setInterval(fn, delay, ...args);
    return setInterval(() => {
      if (!fs.existsSync(started) || fs.existsSync(renewed)) return;
      fn();
      fs.writeFileSync(renewed, "renewed");
    }, 10);
  });

  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(renewed, "utf8"), "renewed");
});

test("live Game migration renews Market between two long synchronous steps", async (t) => {
  const root = makeInstall(t);
  let time = Date.now();
  t.mock.method(Date, "now", (advance = 0) => { time += advance; return time; });
  const advance = (level) => `const { isMainThread } = require("node:worker_threads");
    module.exports = { level: ${level}, description: "simulate time in the live Game transaction",
      check() { return true; }, apply() { if (isMainThread) Date.now(330000); } };`;
  const pkg = makePackage(t, { worldDataLevel: 2, steps: {
    "0001-first.js": advance(1), "0002-second.js": advance(2),
  } });
  const marketBefore = dbRows(abs(root, MARKET));
  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(dbRows(abs(root, MARKET)), marketBefore);
});

test("every settings file edited before the update still matches after; carry-over keeps player values", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const keep = ["config/server.json", "config/xeve.json", ".env", "evejs.config.local.json"];
  const before = Object.fromEntries(keep.map((rel) => [rel, readText(root, rel)]));
  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  for (const rel of keep) assert.equal(readText(root, rel), before[rel], `${rel} kept`);

  const xeve = JSON.parse(readText(root, "evejs.config.x-eve.json"));
  assert.equal(xeve.livingUniversePopulationSize, 7777, "player value kept");
  assert.equal(xeve.nested.a, 9, "nested player value kept");
  assert.equal(xeve.nested.c, 3, "new nested key from the release");
  assert.equal(xeve.brandNewSetting, true, "new key from the release");
  assert.equal("retiredSetting" in xeve, false, "retired key dropped");
  assert.ok(result.notes.some((n) => n.includes("retiredSetting")), "the dropped key is logged");

  const toml = readText(root, "externalservices/market-server/config/market-server.local.toml");
  assert.match(toml, /\[network\]\r\nport = 41110\r\n/);
  assert.match(toml, /\[rpc\]\r\nenabled = true\r\nport = 41111\r\n/);
  assert.match(toml, /log_level = "info"/, "new key from the release");
});

test("an install without a stamp (bundle 0) is updated and stamped", async (t) => {
  const root = makeInstall(t, { stamp: false });
  const result = await run(root, makePackage(t), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).bundle, 23);
});

test("an older EveJS install takes a full-tree package of a newer EveJS; an older EveJS package is refused", async (t) => {
  const root = makeInstall(t, { evejs: "261018.1" });
  const result = await run(root, makePackage(t, { evejs: "261108.1" }), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(JSON.parse(readText(root, "config/version.json")).evejsVersion, "261108.1");
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).evejsVersion, "261108.1");
  assert.ok(result.notes.some((n) => /EveJS 261018\.1 .*261108\.1/.test(n)), "expected: result.notes.some((n) => /EveJS 261018\\.1 .*261108\\.1/.test(n))");
  assert.ok(result.notices.some((n) => marketRebuildNotice.test(n)), "an EveJS version change gives the market rebuild advice for this platform");

  const root2 = makeInstall(t, { evejs: "261108.1" });
  const start = snapshot(root2);
  const older = await run(root2, makePackage(t, { evejs: "261018.1" }), fakeDeps());
  assert.equal(older.ok, false);
  assert.equal(older.refusals[0].code, "PACKAGE_INCOMPATIBLE");
  assert.deepEqual(snapshot(root2), start);
});

test("#689: blocked dry run is a refusal, preserves its plan and changes nothing", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { marketSource: true, popRev: 22 });
  const start = snapshot(root);
  const result = await run(root, pkg, fakeDeps(), { dryRun: true });
  assert.equal(result.ok, false);
  assert.equal(result.dryRun, true);
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.deepEqual(result.refusals[0].details.blockers, result.blockers);
  assert.deepEqual(result.plan.added.filter((rel) => !rel.startsWith("server/src/config/schema/") && !rel.startsWith("externalservices/market-server/standard-market/")), ["server/src/b.js"]);
  assert.ok(result.plan.removed.includes("server/src/dropped.js"));
  assert.ok(result.plan.leftAlone.includes("tools/community/killboard.js"));
  assert.ok(result.blockers.some((b) => /population/i.test(b)), "population revision raise named up front");
  assert.ok(result.lines.some((line) => /BLOCKER:/.test(line)));
  assert.ok(result.notices.some((n) => marketRebuildNotice.test(n)), "the preview retains its platform-specific advice");
  assert.match(result.refusals[0].next, /supported world-preserving migration/);
  assert.doesNotMatch(result.refusals[0].message + result.refusals[0].next, /until you reset it|docs\/NPC-WORLD-RESET\.md/i);
  assert.deepEqual(snapshot(root), start);
  assert.deepEqual(backups(root), []);
});

for (const yes of [false, true]) {
  test("#689: migration blocker refuses before confirmation or writes; yes=" + yes, async (t) => {
    const root = makeInstall(t);
    const pkg = makePackage(t, { popRev: 22 });
    const deps = fakeDeps();
    const start = snapshot(root);
    const called = [];
    const forbidden = (name) => () => { called.push(name); throw new Error(name + " must not run"); };
    deps.backup.acquireMaintenanceLease = forbidden("maintenance");
    deps.backup.createBackup = forbidden("backup");
    deps.state.writeState = forbidden("state write");
    const steps = [];
    const result = await run(root, pkg, deps, { yes, confirm: forbidden("confirmation"), onStep: (step) => steps.push(step) });
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
    assert.equal(result.refusals[0].nothingChanged, true);
    assert.deepEqual(called, []);
    assert.deepEqual(steps, ["checked"]);
    assert.equal(deps.runNpmCi.calls.length, 0);
    assert.equal(deps.runNode.calls.length, 0);
    assert.equal(deps.state.readState(root), null);
    assert.equal(fs.existsSync(abs(root, "_backup/lu-data/.run.lock")), false, "run lock released");
    assert.deepEqual(snapshot(root), start, "program, settings, stamps, receipts, world and market retained");
    assert.deepEqual(backups(root), []);
  });
}

test("#689: no existing world is not blocked by a code population revision increase", async (t) => {
  const root = makeInstall(t, { world: false });
  const pkg = makePackage(t, { popRev: 22 });
  const start = snapshot(root);
  const result = await run(root, pkg, fakeDeps(), { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.blockers, []);
  assert.equal(fs.existsSync(abs(root, WORLD)), false);
  assert.deepEqual(snapshot(root), start);
  assert.deepEqual(backups(root), []);
});

test("#689: equal code revisions still refuse a mismatched saved revision before the migration trial", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-fail.js": STEP_FAIL } });
  assert.equal(fullTree.populationRevision(root), fullTree.populationRevision(pkg));
  writePopulationRows(root, legacyPopulation(17));
  const start = snapshot(root);
  const result = await run(root, pkg, fakeDeps(), { dryRun: true });
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.match(result.refusals[0].message, /preserving migration path reaches population 21/);
  assert.deepEqual(snapshot(root), start);
});

test("matching population and territory in the older packed layout have a named preserving path", async (t) => {
  const root = makeInstall(t);
  const rows = Object.fromEntries(Object.entries(readOldLayout()).filter(([key]) => key.startsWith("livingUniverse")));
  writePopulationRows(root, rows);
  const start = snapshot(root);
  const step = "0001-world-continuity-baseline";
  const modulePath = path.join(repoRoot, "tools", "lu-update", "migrations", `${step}.js`);
  const pkg = makeTerritorialPackage(t, { worldDataLevel: 1,
    steps: { [`${step}.js`]: `module.exports = require(${JSON.stringify(modulePath)});` },
  });
  const result = await run(root, pkg, fakeDeps(), { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.blockers, []);
  assert.match(result.plan.worldSteps.join("\n"), /0001-world-continuity-baseline/);
  assert.deepEqual(snapshot(root), start);
});

test("#689: a matching revision still refuses missing or wrong saved territory before confirmation or writes", async (t) => {
  const pkg = makeTerritorialPackage(t);
  for (const version of [null, 2]) {
    const root = makeInstall(t);
    assert.equal(fullTree.populationRevision(root), fullTree.populationRevision(pkg));
    writePopulationRows(root, legacyPopulation(21, version));
    const start = snapshot(root);
    const deps = fakeDeps();
    const forbidden = () => assert.fail("confirmation or an update write was attempted");
    deps.backup.acquireMaintenanceLease = forbidden;
    deps.backup.createBackup = forbidden;
    deps.state.writeState = forbidden;
    const result = await run(root, pkg, deps, { yes: false, confirm: forbidden });
    assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
    assert.match(result.refusals[0].message, /preserving migration path reaches population 21, territory 1/);
    assert.deepEqual(snapshot(root), start);
    assert.deepEqual(backups(root), []);
  }
});

test("#689: unrecognized target territory policy blocks a populated save", async (t) => {
  const root = makeInstall(t);
  writePopulationRows(root, legacyPopulation(21));
  const pkg = makePackage(t);
  fs.unlinkSync(abs(pkg, CONTRACT_REL));
  const start = snapshot(root);
  const result = await run(root, pkg, fakeDeps(), { dryRun: true });
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.match(result.refusals[0].message, /no readable target corporate territory requirement/);
  assert.deepEqual(snapshot(root), start);
});

test("#689: a saved empty population passes without a territory plan", async (t) => {
  const root = makeInstall(t);
  const state = JSON.parse(legacyPopulation(21, null).livingUniverse);
  state.actors = {};
  writePopulationRows(root, { livingUniverse: JSON.stringify(state) });
  const start = snapshot(root);
  const result = await run(root, makeTerritorialPackage(t), fakeDeps(), { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), start);
});

test("#689: unknown target revision cannot pass preflight with saved NPCs", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: { "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js": "// incomplete release\n" } });
  fs.unlinkSync(abs(pkg, CONTRACT_REL));
  writePopulationRows(root, legacyPopulation(21));
  const start = snapshot(root);
  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.match(result.refusals[0].message, /no readable target NPC population revision/);
  assert.deepEqual(snapshot(root), start);
});

test("#689: incomplete population or unresolved world writes stop the update before backup", async (t) => {
  const pkg = makePackage(t);
  const pending = makeInstall(t);
  const broken = makeInstall(t);
  const db = new DatabaseSync(abs(pending, WORLD));
  db.exec("CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
  db.close();
  writePopulationRows(broken, { livingUniverseActorsV2: '{"alpha":{"actorID":"alpha"}}' });
  for (const [root, code] of [[pending, "LU_CONTINUITY_OUTBOX_NOT_EMPTY"], [broken, "LU_POPULATION_UNREADABLE"]]) {
    const start = snapshot(root);
    const result = await run(root, pkg, fakeDeps());
    assert.equal(result.refusals[0].code, code);
    assert.equal(result.refusals[0].nothingChanged, true);
    assert.deepEqual(snapshot(root), start);
    assert.deepEqual(backups(root), []);
  }
});

test("update refuses a migration step changed during confirmation even with the same package stamp", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const result = await update.updateInstall(root, pkg, { deps: fakeDeps(), confirm() {
    writeFile(pkg, "tools/lu-update/migrations/0001-ok.js", `${STEP_OK}// Changed after planning.\n`);
    return true;
  } });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "PACKAGE_CHANGED", JSON.stringify(result));
  assert.deepEqual(backups(root), []);
});

test("#689: recheck a world changed during confirmation before the backup or update", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  deps.backup.acquireMaintenanceLease = () => assert.fail("an unsupported world reached the maintenance fence");
  const startProgram = F.sha(abs(root, "server/src/a.js"));
  const result = await run(root, pkg, deps, { yes: false, confirm: () => {
    writePopulationRows(root, legacyPopulation(17));
    return true;
  } });
  assert.equal(result.refusals[0].code, "MIGRATION_BLOCKED");
  assert.equal(F.sha(abs(root, "server/src/a.js")), startProgram);
  assert.deepEqual(backups(root), []);
  assert.equal(deps.state.readState(root), null);
});

test("#689: CLI refuses a migration blocker with --yes and --dry-run", async (t) => {
  const cli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));
  const root = makeInstall(t);
  const pkg = makePackage(t, { popRev: 22 });
  const start = snapshot(root);
  for (const flag of ["--yes", "--dry-run"]) {
    const { lines, io } = cliIo();
    assert.equal(await cli.run(["update", pkg, "--install", root, flag], { deps: fakeDeps(), io }), 2, lines.join("\n"));
    assert.ok(lines.some((line) => /preserving migration path reaches population 22/.test(line)));
    assert.ok(lines.includes("Nothing was changed."));
    assert.ok(!lines.includes("Dry run: nothing was changed."), "blocked preview must not print success");
    assert.ok(lines.some((line) => /supported world-preserving migration/.test(line)), "preservation remedy is shown");
    assert.ok(!lines.some((line) => /until you reset it|docs\/NPC-WORLD-RESET\.md/i.test(line)), "no destructive NPC reset advice");
    assert.deepEqual(snapshot(root), start);
    assert.deepEqual(backups(root), []);
  }
});

// ---------------------------------------------------------------------------------------------
// Refusals (nothing changed)

test("refusals: git checkout, servers running, unfinished run, no stamp, older package, data root override", async (t) => {
  const cases = [
    { name: "git", install: { shape: "git" }, code: "GIT_CHECKOUT_NO_UPDATE" },
    { name: "server", control: { serverRunning: true }, code: "SERVER_PORT_OPEN" },
    { name: "no stamp", pkg: { stamp: false }, code: "PACKAGE_INCOMPATIBLE" },
    { name: "older", pkg: { release: "261101.1", bundle: 21 }, code: "PACKAGE_INCOMPATIBLE" },
    // The server check passes here (a caller skipping it, or a check that misses it): P5 itself
    // must still refuse when the inventory says the world lives outside the install.
    { name: "override", control: { dataRootOverride: { EVEJS_DATA_ROOT: "/elsewhere" } }, code: "DATA_ROOT_OVERRIDE" },
    { name: "low disk", control: { lowDisk: true }, code: "LOW_DISK_BACKUP" },
  ];
  for (const c of cases) {
    const root = makeInstall(t, c.install || {});
    const pkg = makePackage(t, c.pkg || {});
    const start = snapshot(root);
    const deps = fakeDeps(c.control || {});
    let backupCalls = 0;
    const create = deps.backup.createBackup;
    deps.backup.createBackup = (...args) => { backupCalls += 1; return create(...args); };
    const result = await run(root, pkg, deps);
    assert.equal(backupCalls, 0, `${c.name}: refused before any backup`);
    assert.equal(result.ok, false, c.name);
    assert.equal(result.refusals[0].code, c.code, c.name);
    assert.equal(result.refusals[0].nothingChanged, true, c.name);
    assert.ok(result.refusals[0].next, `${c.name}: one next step`);
    assert.deepEqual(snapshot(root), start, `${c.name}: nothing changed`);
    assert.deepEqual(backups(root), [], `${c.name}: no backup taken`);
  }

  const root = makeInstall(t);
  const deps = fakeDeps();
  deps.state.writeState(root, { op: "restore", phase: "swapping" });
  const result = await run(root, makePackage(t), deps);
  assert.equal(result.refusals[0].code, "RUN_UNFINISHED");
});

test("a git checkout still gets backup and restore from P2/P3, only update is refused", async (t) => {
  const root = makeInstall(t, { shape: "git" });
  const deps = fakeDeps();
  const b = await deps.backup.createBackup(root, { kind: "manual" });
  assert.equal(b.ok, true);
  const result = await run(root, makePackage(t), deps);
  assert.equal(result.refusals[0].code, "GIT_CHECKOUT_NO_UPDATE");
  assert.match(result.refusals[0].message, /Backup and restore work here/);
});

// ---------------------------------------------------------------------------------------------
// Failure injection: every failure after the backup ends equal to the start.

async function failureEndsAtStart(t, { pkg: pkgOpts = {}, control = {}, onStep, expectedCode = "UPDATE_FAILED" }) {
  const root = makeInstall(t);
  const pkg = makePackage(t, pkgOpts);
  const deps = fakeDeps(control);
  const start = snapshot(root);
  const result = await run(root, pkg, deps, { onStep });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, expectedCode, JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.deepEqual(snapshot(root), start, "ends equal to the start");
  assert.equal(deps.state.readState(root), null);
  return { root, deps, result };
}

test("failure while applying files ends equal to the start", async (t) => {
  await failureEndsAtStart(t, { onStep: throwAt("apply-file", (info) => info.index === 2) });
  await failureEndsAtStart(t, { onStep: throwAt("applied") });
});

test("a failed npm ci ends equal to the start, old node_modules back in place", async (t) => {
  const { root, deps } = await failureEndsAtStart(t, { pkg: { deps: { x: "2.0.0" } }, control: { failNpm: true } });
  assert.equal(readText(root, "node_modules/marker.txt"), "old root modules\n");
  assert.equal(deps.runNpmCi.calls.length, 1);
});

test("a failed world migration ends equal to the start", async (t) => {
  await failureEndsAtStart(t, { pkg: { worldDataLevel: 1, steps: { "0001-breaks.js": STEP_FAIL } }, expectedCode: "LU_MIGRATION_APPLY" });
});

test("a step that silently deletes player rows fails preserving rehearsal without changing the source", async (t) => {
  const step = 'module.exports={level:1,description:"erase player",check(){return true;},apply(db){db.exec("DELETE FROM characters");}};\n';
  const { result } = await failureEndsAtStart(t, { pkg: { worldDataLevel: 1, steps: { "0001-erase.js": step } }, expectedCode: "LU_MIGRATION_APPLY" });
  assert.match(result.refusals[0].message, /protected saved-world data/);
});

test("a market index without an exact authored schema transition is refused", async (t) => {
  const step = 'module.exports={description:"unregistered index",apply(db){db.exec("CREATE INDEX orders_type ON orders(type_id)");}};\n';
  const { result } = await failureEndsAtStart(t, { pkg: { marketSteps: { "0001-index.js": step } } });
  assert.match(result.refusals[0].message, /protected saved-world data/);
});

test("a population policy raise without a named preserving path refuses even in dry run", async (t) => {
  const root = makeInstall(t), before = snapshot(root);
  const result = await run(root, makePackage(t, { popRev: 22 }), fakeDeps(), { dryRun: true });
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].message, /No preserving migration path/);
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(backups(root), []);
});

test("a failure at verify after a migration and a market step ran ends equal to the start", async (t) => {
  await failureEndsAtStart(t, {
    pkg: { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK }, marketSteps: { "0001-index.js": MARKET_STEP }, deps: { x: "2.0.0" } },
    onStep: throwAt("verify"),
  });
});

test("a failure inside the rollback stops with the backup intact; recover then ends equal to the start", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const deps = fakeDeps();
  const start = snapshot(root);
  const result = await run(root, pkg, deps, { onStep: throwAt("verify"), onRollbackStep: throwAt("rollback-data") });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "UPDATE_ROLLBACK_FAILED");
  assert.equal(result.refusals[0].nothingChanged, false);
  assert.match(result.refusals[0].next, /recover/);
  const bk = result.refusals[0].details.backup;
  assert.equal((await deps.backup.verifyBackup(bk)).ok, true, "the pre-update backup is intact");
  assert.equal(deps.state.readState(root).op, "update", "the server-start guard sees an unfinished run");
  assert.equal(update.getUpdateStatus(root, { deps }).unfinished, true);

  const rec = await update.recover(root, { deps });
  assert.equal(rec.ok, true, JSON.stringify(rec.refusals));
  assert.equal(rec.action, "rolled-back");
  assert.deepEqual(snapshot(root), start);
  assert.equal(deps.state.readState(root), null);
});

test("a run cut off (power cut) at each phase is finished by recover", async (t) => {
  for (const step of ["program-saved", "apply-file", "applied", "dependencies", "migrated", "verify", "verified"]) {
    const root = makeInstall(t);
    const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
    const deps = fakeDeps();
    const start = snapshot(root);
    const result = await run(root, pkg, deps, { simulateCrashAt: (s, info) => s === step && (!info || info.index === undefined || info.index === 1) });
    assert.equal(result.crashed, true, step);
    assert.ok(deps.state.readState(root), `${step}: state left for the guard`);
    const again = await run(root, pkg, deps);
    assert.equal(again.refusals[0].code, "RUN_UNFINISHED", `${step}: a new update refuses`);
    const rec = await update.recover(root, { deps });
    assert.equal(rec.ok, true, `${step}: ${JSON.stringify(rec.refusals)}`);
    assert.equal(rec.action, "rolled-back", step);
    assert.deepEqual(snapshot(root), start, `${step}: equal to the start`);
    assert.equal(deps.state.readState(root), null);
  }
});

test("a run cut off after it committed is finished forward by recover", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const deps = fakeDeps();
  const result = await run(root, pkg, deps, { simulateCrashAt: (s) => s === "committed" });
  assert.equal(result.crashed, true);
  const rec = await update.recover(root, { deps });
  assert.equal(rec.ok, true, JSON.stringify(rec.refusals));
  assert.equal(rec.action, "finished");
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).bundle, 23);
  assert.equal(deps.state.readState(root), null);
  assert.ok(fs.existsSync(abs(root, worldReadiness.PENDING_REL)));
  const pending = await update.confirmUpdate(root, { deps });
  assert.equal(pending.refusals[0].code, "STARTUP_NOT_READY");
  assert.ok(listedPinned(deps, root, pending.backup));
});

test("recover hands a cut-off restore to P3", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  deps.state.writeState(root, { op: "restore", phase: "staged" });
  const rec = await update.recover(root, { deps });
  assert.equal(rec.ok, true);
  assert.equal(deps.state.readState(root), null);
});

// ---------------------------------------------------------------------------------------------
// undo-update, confirm-update, pruning

test("undo-update restores program, data and node_modules after play", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK }, marketSteps: { "0001-index.js": MARKET_STEP } });
  const deps = fakeDeps();
  writeFile(root, "_local/lu-update/settings.json", "{\"secondBackupFolder\":null}\n");
  const start = snapshot(root);
  const done = await run(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(readText(root, "node_modules/marker.txt"), "new modules\n");
  addPlay(root);
  writeFile(root, "_local/lu-update/settings.json", "{\"secondBackupFolder\":\"/mnt/b\"}\n");

  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.match(undo.message, /Everything played since the update is lost/);
  const after = snapshot(root);
  assert.equal(readText(root, "_local/lu-update/settings.json"), "{\"secondBackupFolder\":\"/mnt/b\"}\n", "the backup-folder setting is the operator's, kept");
  delete after["_local/lu-update/settings.json"];
  delete start["_local/lu-update/settings.json"];
  assert.deepEqual(after, start, "program, data and modules equal the start");
  assert.equal(deps.state.readState(root), null);
  assert.ok(undo.safetyBackup, "a safety backup of the played data was taken first");
  const again = await update.undoUpdate(root, { yes: true, deps });
  assert.equal(again.refusals[0].code, "NOTHING_TO_UNDO");
});

test("undo-update without confirmation or with servers running changes nothing", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  assert.equal((await run(root, makePackage(t), deps)).ok, true);
  const mid = snapshot(root);
  const no = await update.undoUpdate(root, { deps, confirm: () => false });
  assert.equal(no.refusals[0].code, "CANCELLED");
  const running = await update.undoUpdate(root, { yes: true, deps: { ...deps, inventory: fakeDeps({ serverRunning: true }).inventory } });
  assert.equal(running.refusals[0].code, "SERVER_PORT_OPEN");
  assert.deepEqual(snapshot(root), mid);
});

test("confirm-update says that it is checking before it reads the backup, and not when there is nothing to check", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makePackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  await F.publishFixtureReady(root);
  const { lines, io } = cliIo();
  const backup = deps.backup;
  deps.backup = { ...backup, verifyBackup: (...args) => { lines.push("<the backup is read>"); return backup.verifyBackup(...args); } };
  const said = "Checking the backup before confirming: this can take a few minutes. Please wait.";
  assert.equal(await updateCli.run(["confirm-update", "--install", root], { deps, io }), 0, lines.join("\n"));
  assert.ok(lines.indexOf("<the backup is read>") > 0, lines.join("\n"));
  assert.ok(lines.indexOf(said) >= 0 && lines.indexOf(said) < lines.indexOf("<the backup is read>"), lines.join("\n"));
  lines.length = 0;
  assert.equal(await updateCli.run(["confirm-update", "--install", root], { deps, io }), 2, "nothing left to confirm");
  assert.ok(!lines.includes(said), lines.join("\n"));
});

test("the pinned pre-update backup survives pruning; confirm-update unpins it, drops old modules and names what the 2+2 rule removes", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makePackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const name = done.backup.name;
  for (let i = 0; i < 2; i += 1) assert.equal((await deps.backup.createBackup(root, { kind: "pre-update", now: nextNow() })).ok, true);
  for (let i = 0; i < 5; i += 1) assert.equal((await deps.backup.createBackup(root, { kind: "pre-restore", now: nextNow() })).ok, true);
  assert.ok(backups(root).includes(name), "pinned backup kept by pruning, though 2 newer pre-update backups exist");
  assert.ok(fs.existsSync(path.join(done.backup.path, "modules")), "old node_modules kept for undo");

  const unverified = await update.confirmUpdate(root, { deps });
  assert.equal(unverified.refusals[0].code, "STARTUP_NOT_READY");
  await F.publishFixtureReady(root);
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["confirm-update", "--install", root], { deps, io }), 0, lines.join("\n"));
  // Unpinned, it is now the oldest of 3 pre-update backups, so the prune confirm runs removes it.
  assert.ok(!backups(root).includes(name), "unpinned: pruned like any automatic backup");
  assert.ok(lines.some((l) => new RegExp(`Removed old backup ${name} \\(\\d+\\.\\d MB\\)`).test(l)), lines.join("\n"));
  const log = fs.readFileSync(path.join(root, "_backup", "lu-data", "update.log"), "utf8");
  assert.ok(log.includes(`Removed old backup ${name}`), "expected: log.includes(`Removed old backup ${name}`)");
  assert.equal(fs.existsSync(path.join(done.backup.path, "modules")), false);
  const twice = await update.confirmUpdate(root, { deps });
  assert.equal(twice.refusals[0].code, "NOTHING_TO_CONFIRM");
});

test("undo-update names on screen each backup the keep rule removes", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  assert.equal((await run(root, makePackage(t), deps)).ok, true);
  const old = [];
  for (let i = 0; i < 2; i += 1) old.push((await deps.backup.createBackup(root, { kind: "pre-restore", now: nextNow() })).backup.name);
  const said = [];
  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), log: (l) => said.push(l) });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  // The safety backup is a third pre-restore, so the oldest one goes, named with its size.
  assert.ok(said.some((l) => new RegExp(`Removed old backup ${old[0]} \\(\\d+\\.\\d MB\\)`).test(l)), said.join("\n"));
});

test("an unconfirmed update blocks the next apply before any files or rollback resources change", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  // fw5 join j2: the first update is a FAST-class one again; publishFixtureReady writes the start
  // guard's attempt record when the pending receipt carries a fingerprint lineage (piece B).
  const first = await run(root, makePackage(t), deps);
  assert.equal(first.ok, true, JSON.stringify(first.refusals));
  assert.equal(first.fast, true, "the first update ran the FAST class");
  const pkg2 = makePackage(t, { release: "261121.1" });
  const saved = snapshot(root);
  const programFile = path.join(first.backup.path, "program.json");
  const originalProgram = fs.readFileSync(programFile, "utf8");
  const dry = await update.updateInstall(root, pkg2, { deps, dryRun: true });
  assert.equal(dry.ok, false);
  assert.equal(dry.refusals[0].code, "PREVIOUS_UPDATE_PENDING");
  assert.match(dry.refusals[0].message, new RegExp(first.backup.name));
  const blocked = await run(root, pkg2, deps);
  assert.equal(blocked.refusals[0].code, "PREVIOUS_UPDATE_PENDING");
  assert.deepEqual(snapshot(root), saved);
  assert.equal(fs.readFileSync(programFile, "utf8"), originalProgram);
  assert.ok(listedPinned(deps, root, first.backup.name));

  await F.publishFixtureReady(root);
  const verified = update.getUpdateStatus(root, { deps }).startup;
  assert.equal(verified.ready, true);
  assert.equal(verified.phase, "runtime_ready");
  assert.equal((await run(root, pkg2, deps)).refusals[0].code, "PREVIOUS_UPDATE_PENDING");
  assert.equal((await update.confirmUpdate(root, { deps })).phase, "confirmed");
  assert.equal(listedPinned(deps, root, first.backup.name), false);
  assert.equal(fs.existsSync(path.join(first.backup.path, "modules")), false);

  const second = await run(root, pkg2, deps);
  assert.equal(second.ok, true, JSON.stringify(second.refusals));
  assert.equal(second.phase, "applied_pending_startup");
  const status = update.getUpdateStatus(root, { deps });
  assert.equal(status.awaitingConfirm, second.backup.name, "only the new update waits");
});

test("startup readiness needs the exact update, world lineage and durable boot witness", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const start = snapshot(root);
  const done = await run(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(done.applied, true);
  assert.equal(done.ready, false);

  async function refuses(code) {
    const verdict = await update.confirmUpdate(root, { deps });
    assert.equal(verdict.refusals[0].code, code, JSON.stringify(verdict));
    assert.ok(listedPinned(deps, root, done.backup.name));
    assert.ok(fs.existsSync(path.join(done.backup.path, "modules")));
  }

  await refuses("STARTUP_NOT_READY");
  const { receipt } = await F.publishFixtureReady(root);
  writeFile(root, worldReadiness.READY_REL, "{");
  await refuses("STARTUP_RECEIPT_INVALID");
  for (const change of [
    { nonce: randomUUID() },
    { packageHash: "d".repeat(64) },
    { worldPath: abs(root, "other/gamestore.sqlite") },
    { bootWitnessHash: "d".repeat(64) },
  ]) {
    writeFile(root, worldReadiness.READY_REL, JSON.stringify({ ...receipt, ...change }));
    await refuses("STARTUP_RECEIPT_INVALID");
  }
  writeFile(root, worldReadiness.READY_REL, JSON.stringify(receipt));
  assert.equal(update.getUpdateStatus(root, { deps }).startup.ready, true);

  const db = new DatabaseSync(abs(root, WORLD));
  try {
    const key = worldReadiness.BOOT_WITNESS_ROOT.slice(1);
    const { json } = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
    db.prepare("DELETE FROM npcRuntimeState WHERE key=?").run(key);
    await refuses("STARTUP_RECEIPT_INVALID");
    db.prepare("INSERT INTO npcRuntimeState VALUES (?,?)").run(key, json);
    db.prepare("DELETE FROM _lu_world_upgrades WHERE nonce=?").run(receipt.nonce);
    await refuses("STARTUP_RECEIPT_INVALID");
  } finally {
    db.close();
  }
  const undo = await update.undoUpdate(root, { deps, yes: true });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.deepEqual(snapshot(root), start);
  assert.equal(fs.existsSync(abs(root, worldReadiness.PENDING_REL)), false);
  assert.equal(fs.existsSync(abs(root, worldReadiness.READY_REL)), false);
});

test("a legacy pending update still binds readiness to its Game generation and migrated save", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const start = snapshot(root);
  const done = await run(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(done.applied, true);
  assert.equal(done.ready, false);
  // Model an already-applied backup from dev's earlier startup protocol.
  const request = startupReadiness.validateStartupRequest({
    format: 1, nonce: randomUUID(), stamp: done.stamp, worldPath: WORLD,
    worldIdentity: startupReadiness.readWorldIdentity(root), hadSavedPopulation: true,
    worldLevel: 1, worldSteps: ["0001-ok"],
  });
  const programPath = path.join(done.backup.path, "program.json");
  const program = JSON.parse(fs.readFileSync(programPath, "utf8"));
  delete program.readinessNonce;
  delete program.readinessBackup;
  program.startupRequest = request;
  program.created.push(startupReadiness.REQUEST_REL, startupReadiness.READY_REL);
  fs.writeFileSync(programPath, JSON.stringify(program));
  fs.unlinkSync(abs(root, worldReadiness.PENDING_REL));
  writeFile(root, startupReadiness.REQUEST_REL, JSON.stringify(request));
  async function refuses(code) {
    const verdict = await update.confirmUpdate(root, { deps });
    assert.equal(verdict.refusals[0].code, code, JSON.stringify(verdict));
    assert.ok(listedPinned(deps, root, done.backup.name));
    assert.ok(fs.existsSync(path.join(done.backup.path, "modules")));
  }

  // A world owner by itself is insufficient. Later checks cover replaced saves and stale owner generations.
  const owner = markGameBoot(root, 1);
  await refuses("STARTUP_NOT_READY");
  writeFile(root, startupReadiness.READY_REL, "{");
  await refuses("STARTUP_EVIDENCE_UNREADABLE");
  writeStartupReceipt(root, owner, { nonce: "bd3a34de-6c0c-424b-bcc2-5667df6a2100" });
  await refuses("STARTUP_NOT_READY");
  writeStartupReceipt(root, owner, { stamp: { ...request.stamp, commit: "d".repeat(40) } });
  await refuses("STARTUP_RECEIPT_INVALID");
  writeStartupReceipt(root, owner, { worldPath: "other/gamestore.sqlite" });
  await refuses("STARTUP_RECEIPT_INVALID");
  writeStartupReceipt(root, owner);
  assert.equal(update.getUpdateStatus(root, { deps }).startup.ready, true);

  const nextOwner = markGameBoot(root, 2);
  await refuses("STARTUP_GENERATION_MISMATCH");
  writeStartupReceipt(root, nextOwner);
  const dbPath = abs(root, WORLD);
  const store = new DatabaseSync(dbPath);
  store.exec("DELETE FROM _lu_world_steps");
  store.close();
  await refuses("STARTUP_WORLD_MISMATCH");

  const replacement = dbPath + ".replacement";
  fs.copyFileSync(dbPath, replacement);
  fs.renameSync(replacement, dbPath);
  writeStartupReceipt(root, nextOwner);
  await refuses("STARTUP_WORLD_MISMATCH");
  const undo = await update.undoUpdate(root, { deps, yes: true });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.deepEqual(snapshot(root), start);
  assert.equal(startupReadiness.readStartupRequest(root), null);
});

test("confirmation fences the Game owner until it records rollback approval", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makeTerritorialPackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  markGameBoot(root, 1);
  const { receipt } = await F.publishFixtureReady(root);
  const world = abs(root, WORLD);
  const program = path.join(done.backup.path, "program.json");
  const rename = fs.renameSync;
  const attempts = [];
  fs.renameSync = (from, to) => {
    if (to === program && JSON.parse(fs.readFileSync(from, "utf8")).confirmationCleanupPending === true) {
      const contender = new DatabaseSync(world, { timeout: 0 });
      try {
        contender.exec("BEGIN IMMEDIATE");
        contender.exec("UPDATE _persistence_owners SET epoch = 2, instance_id = 'new-game' WHERE owner_role = 'world'");
        contender.exec("COMMIT");
        attempts.push("advanced");
      } catch (error) {
        attempts.push(error.errcode & 0xff);
      } finally {
        contender.close();
      }
    }
    return rename(from, to);
  };
  let confirmed;
  try {
    confirmed = await update.confirmUpdate(root, { deps });
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(attempts, [5], "the newer Game generation cannot write before confirming the verified owner");
  assert.equal(confirmed.phase, "confirmed");
  assert.equal(listedPinned(deps, root, done.backup.name), false);
  assert.equal(JSON.parse(fs.readFileSync(program, "utf8")).startupReady.bootWitnessHash, receipt.bootWitnessHash);
  assert.equal(markGameBoot(root, 2).epoch, 2, "confirmation released the SQLite write reservation");

  const busyRoot = makeInstall(t);
  const busyDeps = fakeDeps();
  const busyUpdate = await run(busyRoot, makeTerritorialPackage(t, { deps: { x: "2.0.0" } }), busyDeps);
  assert.equal(busyUpdate.ok, true, JSON.stringify(busyUpdate.refusals));
  await F.publishFixtureReady(busyRoot);
  const writer = new DatabaseSync(abs(busyRoot, WORLD), { timeout: 0 });
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.equal(update.getUpdateStatus(busyRoot, { deps: busyDeps }).startup.ready, true);
    const blocked = await update.confirmUpdate(busyRoot, { deps: busyDeps });
    assert.equal(blocked.refusals[0].code, "STARTUP_CONFIRM_BUSY");
    assert.equal(listedPinned(busyDeps, busyRoot, busyUpdate.backup.name), true);
    assert.equal(fs.existsSync(path.join(busyUpdate.backup.path, "modules")), true);
  } finally {
    writer.close();
  }
});

test("#689 a durable confirmation is recorded before cleanup and survives a cleanup retry", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const done = await run(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  await F.publishFixtureReady(root);
  const programFile = path.join(done.backup.path, "program.json");
  const readProgram = () => JSON.parse(fs.readFileSync(programFile, "utf8"));
  const flaky = { ...deps, backup: { ...deps.backup, setPinned(dir, pinned) {
    assert.equal(dir, done.backup.path);
    assert.equal(pinned, false);
    assert.equal(readProgram().confirmed, true);
    assert.equal(readProgram().confirmationCleanupPending, true);
    throw new Error("injected cleanup failure");
  } } };
  const first = await update.confirmUpdate(root, { deps: flaky });
  assert.equal(first.phase, "confirmed");
  assert.match(first.warnings[0], /injected cleanup failure/);
  assert.ok(listedPinned(deps, root, done.backup.name));
  assert.ok(readProgram().startupReady);
  assert.equal((await update.confirmUpdate(root, { deps })).phase, "confirmed");
  assert.equal(listedPinned(deps, root, done.backup.name), false);
  assert.equal(readProgram().confirmationCleanupPending, false);
});

test("the update plan shows the backup folder size and the free disk space before the question", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const dry = await update.updateInstall(root, makePackage(t), { deps, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.ok(dry.lines.some((l) => /^Backup folder: \d+\.\d MB .*free disk space: \d+\.\d MB/.test(l)), dry.lines.join("\n"));
});

// ---------------------------------------------------------------------------------------------
// World-data level for new worlds, market steps

test("a missing world receives a migrated baseline and identity instead of a birth-only assertion", async (t) => {
  const root = makeInstall(t, { world: false });
  const deps = fakeDeps();
  const first = await run(root, makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }), deps);
  assert.equal(first.ok, true, JSON.stringify(first.refusals));
  assert.equal(fs.existsSync(abs(root, "_local/gameStore/lu-world-birth.json")), false);
  assert.equal(deps.worldLevel.readWorldLevel(abs(root, WORLD)).level, 1);
  assert.equal(dbRows(abs(root, WORLD))._lu_world_identity.length, 1);

  F.completeFixtureGenesis(root); // modeled genesis retains the actual baseline and identity
  await F.publishFixtureReady(root);
  assert.equal((await update.confirmUpdate(root, { deps })).ready, true);
  const second = await run(root, makePackage(t, { release: "261115.1", bundle: 24, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }), deps);
  assert.equal(second.ok, true, JSON.stringify(second.refusals));
  assert.equal(deps.worldLevel.readWorldLevel(abs(root, WORLD)).level, 1);
  assert.equal(dbRows(abs(root, WORLD))._lu_world_steps.length, 1, "the same baseline receipt was not replayed");
});

test("a legacy birth-only assertion cannot stand in for a preserving migration", async (t) => {
  const root = makeInstall(t), deps = fakeDeps();
  writeFile(root, "_local/gameStore/lu-world-birth.json", JSON.stringify({ format: 1, level: 1 }));
  const before = snapshot(root);
  const result = await run(root, makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }), deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LEGACY_BIRTH_REQUIRES_REVIEW");
  assert.deepEqual(snapshot(root), before);
});

test("an old world without a level runs the package's steps once; a market step runs after the backup", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK }, marketSteps: { "0001-index.js": MARKET_STEP } });
  const result = await run(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const receipt = dbRows(abs(root, WORLD))._lu_world_steps;
  assert.deepEqual(receipt.map((row) => row.id), ["0001-ok"]);
  assert.match(receipt[0].content_hash, /^[0-9a-f]{64}$/);
  const db = new DatabaseSync(abs(root, MARKET), { readOnly: true });
  const marketReceipt = db.prepare("SELECT id,content_hash FROM _lu_market_steps").get();
  assert.equal(marketReceipt.id, "0001-index");
  assert.match(marketReceipt.content_hash, /^[0-9a-f]{64}$/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 2, "orders kept");
  db.close();
  assert.ok(fs.existsSync(path.join(result.backup.path, "data", ...MARKET.split("/"))), "the market was backed up first");
});

// ---------------------------------------------------------------------------------------------
// Pieces

test("policy port: kept trees, globs and keepMine match the stock updater", () => {
  const policy = fullTree.loadPolicy(repoRoot);
  assert.equal(fullTree.isKeptFile(policy, "_local/gameStore/gamestore.sqlite"), true);
  assert.equal(fullTree.isKeptFile(policy, "server/node_modules/x/index.js"), true);
  assert.equal(fullTree.isKeptFile(policy, "deep/x/node_modules/y.js"), true);
  assert.equal(fullTree.isKeptFile(policy, "any/where/file.sqlite-wal"), true);
  assert.equal(fullTree.isKeptFile(policy, "server/certs/a.pem"), true);
  assert.equal(fullTree.isKeptFile(policy, "server/certs/sub/a.pem"), false);
  assert.equal(fullTree.isKeptFile(policy, "server/src/a.js"), false);
  assert.equal(fullTree.settingsRule(policy, "config/server.json"), "keep");
  assert.equal(fullTree.settingsRule(policy, "config/xeve.json"), "keep");
  assert.equal(fullTree.settingsRule(policy, "evejs.config.x-eve.json"), "json");
  assert.equal(fullTree.settingsRule(policy, "config/version.json"), null);
});

test("a package built from the repository leaves out the installer's excludes and the root package.json", (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: { "docs/guide.md": "x\n", "tools/overlay/overlay.config.json": JSON.stringify({ exclude: ["docs/", "tools/overlay/", "package.json"] }) } });
  writeFile(pkg, "package.json", "{\"name\":\"repo\",\"devDependencies\":{\"y\":\"1\"}}");
  const plan = fullTree.planUpdate({ installRoot: root, packageRoot: pkg });
  assert.ok(!plan.added.some((p) => p.startsWith("docs/") || p.startsWith("tools/overlay/")), "expected: !plan.added.some((p) => p.startsWith(\"docs/\") || p.startsWith(\"tools/overlay/\"))");
  assert.ok(!plan.changed.includes("package.json"), "expected: !plan.changed.includes(\"package.json\")");
  assert.equal(plan.dependencyFiles.includes("package.json"), false);
});

test("CLI: dry run, refusal text, no terminal without --yes, then update and status", async (t) => {
  const cli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  const lines = [];
  const io = { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), stdin: { isTTY: false } };
  const start = snapshot(root);

  assert.equal(await cli.run(["update", pkg, "--install", root, "--dry-run"], { deps, io }), 0);
  assert.ok(lines.some((l) => l.includes("Dry run: nothing was changed.")), "expected: lines.some((l) => l.includes(\"Dry run: nothing was changed.\"))");
  assert.equal(await cli.run(["update", pkg, "--install", root], { deps, io }), 2, "no terminal, no --yes: cancelled (refused)");
  assert.ok(lines.some((l) => l === "ERR Nothing was changed."), "expected: lines.some((l) => l === \"ERR Nothing was changed.\")");
  assert.deepEqual(snapshot(root), start);

  assert.equal(await cli.run(["update", pkg, "--install", root, "--yes"], { deps, io }), 0);
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).bundle, 23);
  lines.length = 0;
  assert.equal(await cli.run(["status", "--install", root], { deps, io }), 0);
  assert.ok(lines.some((l) => l.startsWith("Update waiting for confirm-update")), "expected: lines.some((l) => l.startsWith(\"Update waiting for confirm-update\"))");
  assert.equal(await cli.run(["update", root, "--install", root], { deps, io }), 2, "install and package the same folder");
});

test("first update of an installer-made install: an LU file only the LU receipt names is removed when the release drops it", async (t) => {
  const root = makeInstall(t);
  // Like the owner's install: the stock list names only stock files, the LU receipt names the LU ones.
  const rel = "server/src/_secondary/oldLuService/server.js";
  writeFile(root, rel, "module.exports = 'dropped LU service';\n");
  const stockList = JSON.parse(readText(root, ".evejs-installed-files.json"));
  stockList.files = stockList.files.filter((f) => !f.startsWith("server/src/"));
  writeFile(root, ".evejs-installed-files.json", JSON.stringify(stockList, null, 2));
  const managedRel = "_local/living-universe-direct-deploy/managed-install.json";
  const managed = JSON.parse(readText(root, managedRel));
  managed.files.push({ path: rel, kind: "managed", size: 1, sha256: "X" });
  writeFile(root, managedRel, JSON.stringify(managed, null, 2));

  const result = await run(root, makePackage(t), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(result.plan.removed.includes(rel), "planned as removed");
  assert.equal(fs.existsSync(abs(root, rel)), false, "no longer loaded by the service loader");
  assert.equal(readText(root, "tools/community/killboard.js"), "// operator's own tool\n", "operator file still left alone");
  const program = JSON.parse(fs.readFileSync(path.join(result.backup.path, "program.json"), "utf8"));
  assert.ok(program.files.some((f) => f.path === rel), "saved in program/ for undo");
});

// ---------------------------------------------------------------------------------------------
// Real-machine test FAILs (14 Nov, b22 -> b23 on a copy of the owner's install): the player's
// settings are the player's. FAIL-1: profile keys the release's file does not list were dropped.
// FAIL-2: the rewritten launcher receipt hashed the profile, so the launcher refused after an edit.

const OWNER_KEYS = ["phantomBidsEnabled", "livingEconomyStationTradingEnabled", "livingEconomyNpcRestockEnabled"];
const XEVE_REL = "evejs.config.x-eve.json";
const TOML_REL = "externalservices/market-server/config/market-server.local.toml";
const MANAGED_REL = "_local/living-universe-direct-deploy/managed-install.json";

function updateLog(result) {
  return fs.readFileSync(path.join(result.backup.path, "update.log"), "utf8");
}

function ownerProfile(root) {
  const profile = { ...JSON.parse(readText(root, XEVE_REL)) };
  for (const k of OWNER_KEYS) profile[k] = true;
  writeFile(root, XEVE_REL, JSON.stringify(profile, null, 2));
  return readText(root, XEVE_REL);
}

test("FAIL-1: owner-set profile keys the new code still knows are carried, named before y/n and in update.log; undo restores the file exactly", async (t) => {
  const root = makeInstall(t);
  const original = ownerProfile(root);
  const pkg = makePackage(t);
  const deps = fakeDeps();

  const dry = await update.updateInstall(root, pkg, { dryRun: true, deps });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const dryText = dry.lines.join("\n");
  for (const k of OWNER_KEYS) assert.ok(dryText.includes(k), `the plan names carried key ${k}`);
  assert.match(dryText, /retiredSetting/, "the plan names the dropped key");
  assert.match(dryText, /brandNewSetting/, "the plan names the added key");
  assert.match(dryText, /livingUniversePopulationSize/, "the plan names a kept value that differs from the release");

  let asked = null;
  const done = await update.updateInstall(root, pkg, { deps, now: nextNow(), confirm: (lines) => { asked = lines; return true; } });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  for (const k of OWNER_KEYS) assert.ok(asked.join("\n").includes(k), `named before y/n: ${k}`);

  const after = JSON.parse(readText(root, XEVE_REL));
  for (const k of OWNER_KEYS) assert.equal(after[k], true, `${k} stays on`);
  assert.equal(after.livingUniversePopulationSize, 7777);
  assert.equal(after.brandNewSetting, true);
  assert.equal("retiredSetting" in after, false, "a key the new code does not know is dropped");

  const log = fs.readFileSync(path.join(done.backup.path, "update.log"), "utf8");
  for (const k of [...OWNER_KEYS, "retiredSetting", "brandNewSetting"]) assert.ok(log.includes(k), `update.log names ${k}`);

  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.equal(readText(root, XEVE_REL), original, "undo puts the old profile back byte for byte");
});

test("FAIL-1: when the release's settings list cannot be read, no player key is dropped, and the plan says so", async (t) => {
  const root = makeInstall(t);
  ownerProfile(root);
  const pkg = makePackage(t, { schema: false });
  const done = await run(root, pkg, fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const after = JSON.parse(readText(root, XEVE_REL));
  for (const k of [...OWNER_KEYS, "retiredSetting"]) assert.ok(k in after, `${k} kept`);
  assert.match(updateLog(done), /kept every one of your settings/i);
});

test("FAIL-2: receipt kinds survive the update; the launcher check passes, also after the owner edits settings", async (t) => {
  const root = makeInstall(t);
  // An installer receipt that never listed config/version.json (the owner's b22 receipt).
  const old = JSON.parse(readText(root, MANAGED_REL));
  old.files = old.files.filter((r) => r.path !== "config/version.json");
  old.fileCount = old.files.length;
  writeFile(root, MANAGED_REL, JSON.stringify(old, null, 2));
  assert.equal(F.launcherCheck(root), null, "the launcher accepts the install before the update");
  const before = new Map(old.files.map((r) => [r.path, r.kind]));
  assert.equal(before.get(XEVE_REL), "seeded-operator-config");

  const done = await run(root, makePackage(t), fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const now = JSON.parse(readText(root, MANAGED_REL));
  const after = new Map(now.files.map((r) => [r.path, r.kind]));
  for (const [rel, kind] of before) if (after.has(rel)) assert.equal(after.get(rel), kind, `kind of ${rel} kept`);
  assert.equal(after.get(XEVE_REL), "seeded-operator-config");
  assert.equal(after.has("config/version.json"), false, "config/version.json stays out of the receipt, as before");
  for (const rec of now.files) {
    if (fullTree.settingsRule(fullTree.loadPolicy(root), rec.path)) assert.equal(rec.kind, "seeded-operator-config", `${rec.path} is never hashed`);
  }
  assert.equal(now.fileCount, now.files.length);

  assert.equal(F.launcherCheck(root), null, "the launcher accepts the updated install");
  fs.appendFileSync(abs(root, XEVE_REL), "\n");
  writeFile(root, "config/xeve.json", "{\"ownerEdit\":1}\n");
  assert.equal(F.launcherCheck(root), null, "an owner edit of the profile or config/*.json still passes");
  fs.appendFileSync(abs(root, "server/src/b.js"), "// tampered\n");
  assert.match(F.launcherCheck(root), /managed file changed: server\/src\/b\.js/, "a changed program file is still caught");
});

test("settings files are never in the installed-files list, and a release that stops shipping one leaves the player's copy", async (t) => {
  const root = makeInstall(t);
  const profile = ownerProfile(root);
  const toml = readText(root, TOML_REL);
  const pkg = makePackage(t);
  fs.rmSync(abs(pkg, XEVE_REL));
  fs.rmSync(abs(pkg, TOML_REL));
  const done = await run(root, pkg, fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(readText(root, XEVE_REL), profile, "the profile stays");
  assert.equal(readText(root, TOML_REL), toml, "the market settings stay");
  assert.equal(done.plan.removed.includes(XEVE_REL), false);

  const listed = JSON.parse(readText(root, ".evejs-installed-files.json")).files.map((f) => f.toLowerCase());
  const policy = fullTree.loadPolicy(root);
  for (const rel of listed) assert.equal(fullTree.settingsRule(policy, rel), null, `${rel} is a settings file; a stock update would move it out`);
});

test("market settings: keys only the player has stay in their section; a value over several lines keeps the player's file whole", async (t) => {
  const root = makeInstall(t);
  writeFile(root, TOML_REL, "# market config\r\n[network]\r\nport = 41110\r\nbind = \"127.0.0.1\"\r\n\r\n[rpc]\r\nenabled = true\r\nport = 41111\r\n\r\n" +
    "[storage]\r\ndatabase_path = \"data/generated/market.sqlite\"\r\n[mine]\r\nnote = \"player\"\r\n");
  const done = await run(root, makePackage(t), fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const toml = readText(root, TOML_REL);
  assert.match(toml, /\[network\]\r\nport = 41110\r\nbind = "127\.0\.0\.1"\r\n/, "player-only key kept in its section");
  assert.match(toml, /\[mine\]\r\nnote = "player"/, "player-only section kept");
  assert.match(toml, /log_level = "info"/, "new key from the release");
  assert.match(updateLog(done), /bind/, "the plan names the kept key");

  const root2 = makeInstall(t);
  const multi = "# market config\r\n[network]\r\nport = 41110\r\nallowed = [\r\n  \"a\",\r\n  \"b\",\r\n]\r\n\r\n[rpc]\r\nenabled = true\r\nport = 41111\r\n";
  writeFile(root2, TOML_REL, multi);
  const done2 = await run(root2, makePackage(t), fakeDeps());
  assert.equal(done2.ok, true, JSON.stringify(done2.refusals));
  assert.equal(readText(root2, TOML_REL), multi, "the player's file is kept whole");
  assert.match(updateLog(done2), /market-server\.local\.toml.*kept as it is/);
});

// ---------------------------------------------------------------------------------------------
// Windows-specific parts, checked automatically on Linux (owner, 14 Nov: one short real Windows
// try comes later): path separators and case, deep paths, locked files, .bat files, npm.cmd.

test("Windows paths: backslashes and case match the policy and the install lists as on Windows", (t) => {
  const policy = fullTree.loadPolicy(repoRoot);
  assert.equal(fullTree.isKeepMine(policy, "Config\\Server.json"), true);
  assert.equal(fullTree.isKeptFile(policy, "_LOCAL\\gameStore\\gamestore.sqlite"), true);
  assert.equal(fullTree.isKeptFile(policy, "Server\\Node_Modules\\x.js"), true);
  assert.equal(fullTree.settingsRule(policy, "EVEJS.CONFIG.X-EVE.JSON"), "json");
  assert.equal(fullTree.key("server\\src\\A.js"), "server/src/a.js");
  const root = makeInstall(t);
  const pkg = makePackage(t);
  // The stock list written on Windows uses backslashes and other case; it must still match.
  const list = JSON.parse(readText(root, ".evejs-installed-files.json"));
  list.files = list.files.map((f) => f.replace(/\//g, "\\").toUpperCase());
  writeFile(root, ".evejs-installed-files.json", JSON.stringify(list, null, 2));
  const plan = fullTree.planUpdate({ installRoot: root, packageRoot: pkg });
  assert.ok(plan.removed.includes("server/src/dropped.js"), "expected: plan.removed.includes(\"server/src/dropped.js\")");
  assert.ok(!plan.removed.includes("tools/community/killboard.js"), "expected: !plan.removed.includes(\"tools/community/killboard.js\")");
});

test("Windows deep paths: a release file nested past 260 characters is installed and rolled back", async (t) => {
  const deep = `server/src/${Array.from({ length: 12 }, (_, i) => `deep-folder-name-${i}-xxxxxxxx`).join("/")}/file.js`;
  assert.ok(deep.length > 260, "expected: deep.length > 260");
  const root = makeInstall(t);
  const start = snapshot(root);
  const pkg = makePackage(t, { extraFiles: { [deep]: "deep\n" } });
  const failed = await run(root, pkg, fakeDeps(), { onStep: throwAt("verify") });
  assert.equal(failed.refusals[0].code, "UPDATE_FAILED");
  assert.deepEqual(snapshot(root), start, "deep file removed again by the rollback");
  const done = await run(root, pkg, fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(readText(root, deep), "deep\n");
});

test("Windows locked files: a brief lock is retried; a file that stays locked fails the update and everything is put back", async (t) => {
  // Brief lock (antivirus, indexer): two EBUSY, then the rename works.
  const dir = F.tempDir(t);
  writeFile(dir, "a.tmp", "x");
  const real = fs.renameSync;
  let calls = 0;
  fs.renameSync = (from, to) => {
    calls += 1;
    if (calls <= 2) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    return real(from, to);
  };
  try {
    update.renameRetry(abs(dir, "a.tmp"), abs(dir, "a.txt"));
  } finally {
    fs.renameSync = real;
  }
  assert.equal(readText(dir, "a.txt"), "x");
  assert.equal(calls, 3);

  // A file the running server keeps open: every rename onto it fails with EPERM.
  const root = makeInstall(t);
  const start = snapshot(root);
  const locked = abs(root, "server/src/a.js");
  fs.renameSync = (from, to) => {
    if (path.resolve(to) === locked) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    return real(from, to);
  };
  let result;
  try {
    result = await run(root, makePackage(t), fakeDeps());
  } finally {
    fs.renameSync = real;
  }
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "UPDATE_FAILED");
  assert.match(result.refusals[0].message, /EPERM/);
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.deepEqual(snapshot(root), start);
  assert.ok(!fs.existsSync(`${locked}.lu-update-new`), "no half-copied temp file left beside the locked file");
});

test("Windows .bat files: StartServer.bat and other launchers are replaced byte for byte (CRLF kept), the player's EvEJSConfig.bat is kept", async (t) => {
  const root = makeInstall(t);
  writeFile(root, "EvEJSConfig.bat", "@echo off\r\nset PLAYER=1\r\n");
  const bat = "@echo off\r\nrem new launcher\r\nnode tools\\dev-terminal.js %*\r\n";
  const pkg = makePackage(t, { extraFiles: { "StartServer.bat": bat, "EvEJSConfig.bat": "@echo off\r\nset PLAYER=0\r\n", "UpdateLU.bat": "@echo off\r\nnode tools\\lu-update\\updateCli.js %*\r\n" } });
  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(fs.readFileSync(abs(root, "StartServer.bat")).equals(Buffer.from(bat)), "StartServer.bat bytes equal the release");
  assert.equal(readText(root, "UpdateLU.bat"), "@echo off\r\nnode tools\\lu-update\\updateCli.js %*\r\n");
  assert.equal(readText(root, "EvEJSConfig.bat"), "@echo off\r\nset PLAYER=1\r\n", "the player's batch settings are kept");
});

test("Windows npm: npm ci runs through npm.cmd with the shell", () => {
  assert.deepEqual(update.npmInvocation("win32"), { command: "npm.cmd", args: ["ci"], shell: true });
  assert.deepEqual(update.npmInvocation("linux"), { command: "npm", args: ["ci"], shell: false });
});

// ---------------------------------------------------------------------------------------------
// EveJS 261126.2 removed the one-time sovereignty reset. A stale copy of the
// helper in an update package cannot become a preserving migration.
const SOV_TOOL = { "tools/Maintenance/reset-sovereignty.js": "// a stale tool left in a package\n" };

test("EveJS moving forward neither names nor runs a sovereignty reset", async (t) => {
  for (const extraFiles of [{}, SOV_TOOL]) {
    const root = makeInstall(t, { evejs: "261018.1" });
    const deps = fakeDeps();
    const worldBefore = dbRows(abs(root, WORLD));
    const result = await run(root, makePackage(t, { evejs: "261126.2", extraFiles }), deps);
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(deps.runNode.calls.length, 0);
    assert.deepEqual(dbRows(abs(root, WORLD)), worldBefore);
    assert.doesNotMatch(result.notices.join("\n"), /sovereignty/i);
  }
});

test("an explicit sovereignty reset request refuses before any writes", async (t) => {
  for (const evejs of ["261018.1", "261126.2"]) {
    const root = makeInstall(t, { evejs });
    const deps = fakeDeps();
    const before = snapshot(root);
    const result = await run(root, makePackage(t, { evejs: "261126.2", extraFiles: SOV_TOOL }), deps, { runSovereigntyReset: true });
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "DESTRUCTIVE_RESET_NOT_MIGRATION");
    assert.match(result.refusals[0].message, /sovereignty reset/);
    assert.equal(deps.runNode.calls.length, 0);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(backups(root), []);
  }
});

// ---------------------------------------------------------------------------------------------
// Save format (EveJS 261126.2 shared schema): a package that does not know the world's schema
// version is a downgrade, and older builds would reset such a save quietly, so it is refused.

const SHARED_VERSION_JS = (version) => `"use strict";
const APPLICATION_ID = 0x45564744;
const SCHEMA_VERSION = ${version};
module.exports = { APPLICATION_ID, SCHEMA_VERSION };
`;
const SHARED_VERSION_REL = "server/src/gameStore/shared-schema/version.js";
const SHARED_CONVERTER_REL = "server/src/gameStore/migrateSharedStore.js";
// The schema the destination package's converter writes: the release's own shared-schema version
// (a literal here would pin the fixture to whichever stock tree the PR was first written on).
const SHARED_SCHEMA_VERSION = require(path.join(repoRoot, "server/src/gameStore/shared-schema/version.js")).SCHEMA_VERSION;

function markShared(file, version = 35) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA application_id = ${0x45564744}; PRAGMA user_version = ${version};`);
  } finally {
    db.close();
  }
}

function copyWithTypedNpcState(source, output) {
  const { copySqlite } = require("../../tools/lu-update/backup");
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  const rows = dbRows(source).npcRuntimeState;
  copySqlite(source, output);
  const db = new DatabaseSync(output);
  try {
    db.exec("DROP TABLE npcRuntimeState");
    installRuntimeTable(db, "npcEntities"); // Also installs the shared typed NPC document store.
    installRuntimeTable(db, "npcRuntimeState");
    const insert = db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES (?, ?)");
    for (const { key, json } of rows) insert.run(key, json);
  } finally { db.close(); }
  markShared(output, SHARED_SCHEMA_VERSION);
}

test("a package without the shared schema is refused on a shared-schema world, and nothing changes", async (t) => {
  const root = makeInstall(t);
  markShared(abs(root, WORLD));
  const start = snapshot(root);
  const result = await run(root, makePackage(t), fakeDeps());
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "WORLD_FORMAT_NEWER");
  assert.match(result.refusals[0].message, /shared-schema save \(schema 35/);
  assert.deepEqual(snapshot(root), start);
});

test("a package that knows an older shared schema than the world is refused as well", async (t) => {
  const root = makeInstall(t);
  markShared(abs(root, WORLD), 36);
  const result = await run(root, makePackage(t, { extraFiles: { [SHARED_VERSION_REL]: SHARED_VERSION_JS(35) } }), fakeDeps());
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "WORLD_FORMAT_NEWER");
  assert.match(result.refusals[0].message, /only up to schema 35/);
});

test("a legacy world rehearses shared-schema conversion against paired saves and recovers after publication", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const pkg = makePackage(t, { extraFiles: {
    [SHARED_VERSION_REL]: SHARED_VERSION_JS(SHARED_SCHEMA_VERSION),
    [SHARED_CONVERTER_REL]: "throw new Error('test converter must run through the child-process seam');\n",
  } });
  const before = snapshot(root);
  const gameBefore = dbRows(abs(root, WORLD));
  const marketBefore = dbRows(abs(root, MARKET));
  const { readWorldFormat } = deps.worldLevel;
  const { copySqlite } = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
  deps.backup.copySqlite = copySqlite;
  const calls = [];
  deps.runNode = ({ cwd, script, args: [game, output, market] }) => {
    assert.equal(script, abs(pkg, SHARED_CONVERTER_REL));
    assert.notEqual(game, abs(root, WORLD));
    assert.notEqual(market, abs(root, MARKET));
    assert.equal(path.dirname(output), cwd);
    assert.deepEqual(dbRows(game), gameBefore);
    assert.deepEqual(dbRows(market), marketBefore);
    calls.push({ game, market });
    copyWithTypedNpcState(game, output);
    return { ok: true, stdout: JSON.stringify({ schemaVersion: SHARED_SCHEMA_VERSION, output,
      droppedWalletHistory: [], removedAbandonedInSpace: [], marketVerification: { terminalEvents: "preserved" },
    }) };
  };

  const preview = await run(root, pkg, deps, { dryRun: true });
  assert.equal(preview.ok, true, JSON.stringify(preview.refusals));
  assert.equal(preview.plan.sharedSchemaConversion, SHARED_SCHEMA_VERSION);
  assert.match(preview.notices.join("\n"),
    new RegExp(`shared schema ${SHARED_SCHEMA_VERSION} using the destination converter.*paired backup`));
  assert.equal(calls.length, 1);
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(backups(root), []);

  const interrupted = await run(root, pkg, deps, { simulateCrashAt: (step) => step === "published-converted-world" });
  assert.equal(interrupted.crashed, true, JSON.stringify(interrupted.refusals));
  assert.equal(readWorldFormat(abs(root, WORLD)).userVersion, SHARED_SCHEMA_VERSION);
  const { backupPath } = deps.state.readState(root);
  assert.deepEqual(calls.at(-1), { game: abs(path.join(backupPath, "data"), WORLD), market: abs(path.join(backupPath, "data"), MARKET) });
  const recovered = await update.recover(root, { deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.equal(recovered.action, "rolled-back");
  assert.equal(readWorldFormat(abs(root, WORLD)).shared, false);
  assert.deepEqual(snapshot(root), before);

  const applied = await run(root, pkg, deps);
  assert.equal(applied.ok, true, JSON.stringify(applied.refusals));
  assert.equal(readWorldFormat(abs(root, WORLD)).userVersion, SHARED_SCHEMA_VERSION);
  assert.deepEqual(dbRows(abs(root, MARKET)), marketBefore);
  assert.equal(listedPinned(deps, root, applied.backup.name), true);
  const listener = require("node:net").createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  try {
    const observation = { worldPath: abs(root, WORLD), listenerBound: listener.listening,
      bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt: new Date().toISOString() };
    const prepared = worldReadiness.prepareReady(root, observation);
    assert.equal(prepared.ok, true, prepared.message);
    const db = new DatabaseSync(observation.worldPath);
    try {
      assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='npcRuntimeState'").get().type, "view");
      const rows = db.prepare("SELECT key,json FROM npcRuntimeState ORDER BY key").all();
      const decode = (entries) => entries.map(({ key, json }) => ({ key, data: JSON.parse(json) }));
      assert.deepEqual(decode(rows), decode(gameBefore.npcRuntimeState));
      assert.deepEqual(dbRows(observation.worldPath).characters, gameBefore.characters);
      const key = worldReadiness.BOOT_WITNESS_ROOT.slice(1);
      db.prepare("INSERT INTO npcRuntimeState (key,json) VALUES (?,?)")
        .run(key, JSON.stringify({ [prepared.witness.nonce]: prepared.witness }));
    } finally { db.close(); }
    const published = worldReadiness.publishReady(root, { ...observation, witness: prepared.witness });
    assert.equal(published.ready, true, published.message);
  } finally { await new Promise(resolve => listener.close(resolve)); }
  assert.equal(update.getUpdateStatus(root, { deps }).startup.phase, "runtime_ready");
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.phase, "confirmed", JSON.stringify(confirmed.refusals));
  assert.equal(listedPinned(deps, root, applied.backup.name), false);
});

test("shared-schema update normalizes an old packed population before typing without changing the paired backup", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const world = abs(root, WORLD);
  const liveMarket = abs(root, MARKET);
  const { copySqlite } = require("../../tools/lu-update/backup");
  const { migrate } = require("../../tools/lu-update/worldUpgrade");
  const { readPopulationSnapshot } = require("../../tools/lu-update/populationCompatibility");
  const step = "0001-world-continuity-baseline";
  const stepFile = step + ".js";
  const pkg = makePackage(t, { worldDataLevel: 1, steps: {
    [stepFile]: readText(repoRoot, "tools/lu-update/migrations/" + stepFile),
  }, extraFiles: {
    [SHARED_VERSION_REL]: SHARED_VERSION_JS(SHARED_SCHEMA_VERSION),
    [SHARED_CONVERTER_REL]: "throw new Error('test converter must run through the child-process seam');\n",
    "tools/lu-update/populationCompatibility.js": `module.exports = require(${JSON.stringify(abs(repoRoot, "tools/lu-update/populationCompatibility.js"))});\n`,
  } });
  const unrelated = "livingEconomyJobsV2\u001fjob-99";
  const packed = {
    livingUniverseStorageV2: { storageSchemaVersion: 2, stateSchemaVersion: 1, status: "complete",
      countsAuthoritative: true, generation: 1, snapshotUpdatedAtMs: 10, actorCount: 2, flightCount: 1, encounterCount: 0 },
    livingUniverseMetaV2: { schemaVersion: 1, populationRevision: 21, populationSize: 2, createdAtMs: 5, updatedAtMs: 10,
      corporateTerritories: { version: 1, rules: {}, corporations: [] } },
    livingUniverseActorsV2: {
      alpha: { actorID: "alpha", characterID: 2120000001, flightID: "trip", currentSystemID: 300, pilotSkills: { 3380: 3 } },
      bravo: { actorID: "bravo", characterID: 2120000002, currentSystemID: 301, unknownProgress: { completed: 17 } },
    },
    livingUniverseFlightsV2: { trip: { flightID: "trip", actorIDs: ["alpha"], currentSystemID: 300,
      phase: "virtual_transit", dynamicRouteSpec: { routeID: "freight", systemIDs: [300, 301] } } },
    livingUniverseRoamingV2: { storageSchemaVersion: 2, roamingConflict: null, pendingRoamingContacts: [] },
    [unrelated]: { workID: "job-99", progress: 0.4 },
  };
  const packedRows = Object.fromEntries(Object.entries(packed).map(([key, row]) => [key, JSON.stringify(row)]));
  writePopulationRows(root, packedRows);

  const raw = readPopulationSnapshot({ dbPath: world });
  assert.equal(raw.ok, true, raw.reason);
  assert.equal(raw.contract.storageSchemaVersion, 2);
  assert.equal(Object.keys(raw.state.actors).length, 2);
  assert.deepEqual(raw.state.flights.trip.dynamicRouteSpec.systemIDs, [300, 301]);
  const targetContract = { ...raw.contract, storageSchemaVersion: 6, rowSplitRevision: 2 };
  const original = snapshot(root);
  const marketBefore = dbRows(liveMarket);
  const originalGame = F.sha(world);
  const originalMarket = F.sha(liveMarket);

  const wrongOrder = path.join(F.tempDir(t, "lu-packed-typed-control"), "game.sqlite");
  copyWithTypedNpcState(world, wrongOrder);
  const wrongOrderHash = F.sha(wrongOrder);
  assert.throws(() => migrate({ dbPath: wrongOrder, codeRoot: pkg }), (error) =>
    error.cause?.code === "LU_WORLD_CONTINUITY_FAILED" &&
    error.cause.details.some(({ table }) => table === "npc_state_values"));
  assert.equal(F.sha(wrongOrder), wrongOrderHash);
  assert.deepEqual(readPopulationSnapshot({ dbPath: wrongOrder }).contract, raw.contract);

  const seenBackups = [];
  deps.backup.copySqlite = copySqlite;
  deps.runNode = ({ cwd, script, args: [game, output, market] }) => {
    assert.equal(script, abs(pkg, SHARED_CONVERTER_REL));
    assert.equal(path.dirname(game), cwd);
    assert.notEqual(game, world);
    assert.notEqual(market, liveMarket);
    const prepared = readPopulationSnapshot({ dbPath: game });
    assert.equal(prepared.ok, true, prepared.reason);
    assert.deepEqual(prepared.contract, targetContract);
    assert.equal(prepared.preservationHash, raw.preservationHash);
    assert.equal(dbRows(game).npcRuntimeState.find(({ key }) => key === unrelated).json, packedRows[unrelated]);
    assert.deepEqual(dbRows(market), marketBefore);

    const backupPath = deps.state.readState(root)?.backupPath;
    if (backupPath) {
      const backupGame = abs(path.join(backupPath, "data"), WORLD);
      const backupMarket = abs(path.join(backupPath, "data"), MARKET);
      assert.notEqual(game, backupGame);
      assert.equal(market, backupMarket);
      const originalArchive = readPopulationSnapshot({ dbPath: backupGame });
      assert.equal(originalArchive.preservationHash, raw.preservationHash);
      assert.deepEqual(originalArchive.contract, raw.contract);
      const { entries } = JSON.parse(readText(backupPath, "manifest.json"));
      seenBackups.push([WORLD, MARKET].map(rel => {
        const file = abs(path.join(backupPath, "data"), rel);
        const { sha256 } = entries.find(({ path }) => path === rel);
        assert.equal(F.sha(file), sha256);
        return { file, hash: sha256 };
      }));
    }

    copyWithTypedNpcState(game, output);
    return { ok: true, stdout: JSON.stringify({ schemaVersion: SHARED_SCHEMA_VERSION, output,
      droppedWalletHistory: [], removedAbandonedInSpace: [], marketVerification: { terminalEvents: "preserved" },
    }) };
  };
  const proof = { from: raw.contract, to: targetContract, preservationHash: raw.preservationHash };
  const preview = await run(root, pkg, deps, { dryRun: true });
  assert.equal(preview.ok, true, JSON.stringify(preview.refusals));
  assert.deepEqual(preview.sharedSchemaConversion.normalizedLegacyPopulation, proof);
  assert.deepEqual(snapshot(root), original);
  assert.equal(F.sha(world), originalGame);
  assert.equal(F.sha(liveMarket), originalMarket);
  assert.deepEqual(backups(root), []);

  const interrupted = await run(root, pkg, deps, { simulateCrashAt: (step) => step === "published-converted-world" });
  assert.equal(interrupted.crashed, true, JSON.stringify(interrupted.refusals));
  assert.equal(deps.worldLevel.readWorldFormat(world).userVersion, SHARED_SCHEMA_VERSION);
  const recovered = await update.recover(root, { deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.equal(recovered.action, "rolled-back");
  assert.equal(deps.worldLevel.readWorldFormat(world).shared, false);
  assert.deepEqual(snapshot(root), original);

  const applied = await run(root, pkg, deps);
  assert.equal(applied.ok, true, JSON.stringify(applied.refusals));
  assert.equal(deps.worldLevel.readWorldFormat(world).userVersion, SHARED_SCHEMA_VERSION);
  assert.deepEqual(deps.worldLevel.readWorldLevel(world).appliedSteps, [step]);
  assert.deepEqual(migrate({ dbPath: world, codeRoot: pkg }).ran, []);
  assert.equal(readPopulationSnapshot({ dbPath: world }).preservationHash, raw.preservationHash);
  assert.deepEqual(dbRows(liveMarket), marketBefore);
  assert.deepEqual(JSON.parse(readText(applied.backup.path, "program.json")).sharedSchemaConversion.normalizedLegacyPopulation, proof);
  assert.equal(seenBackups.length, 2);
  for (const pair of seenBackups) {
    for (const { file, hash } of pair) assert.equal(F.sha(file), hash);
  }
});

// ---------------------------------------------------------------------------------------------
// #514: the moon composition pack. Stock Setup makes a missing one with its own generator; an
// update made with this tool makes it the same way, after the commit, without touching the world,
// the market or the settings. A failure is a warning, never a rollback: nothing else depends on it.

const moonPack = require(path.join(repoRoot, "tools", "lu-update", "moonPack.js"));
const MOON_PACK = "_local/gameStore/moon-compositions.json";
const MOON_GENERATOR = { "tools/moon-data/generate-moon-composition-pack.js": "// stand-in, run through deps.runMoonGenerator\n" };

// The install's static data, which the generator reads (a real install has the whole tree).
function withStaticData(root) {
  writeFile(root, "_local/gameStore/data/invTypes/data.json", "{}\n");
  return root;
}

// A stand-in generator: records the call, checks it runs on the new release after the commit,
// and writes the pack the way the real one does (unless told to fail).
function fakeMoonGenerator({ fail = false, writeNothing = false } = {}) {
  const calls = [];
  const run = (call) => {
    const stamp = JSON.parse(readText(call.cwd, "config/lu-version.json"));
    calls.push({ ...call, luReleaseAtRun: stamp.luRelease });
    if (fail) return { ok: false, code: 1, output: "Error: static table invTypes missing" };
    if (!writeNothing) writeFile(call.cwd, MOON_PACK, "{\"moons\":{}}\n");
    return { ok: true, code: 0, output: "{}" };
  };
  run.calls = calls;
  return run;
}

test("#514: an install with no moon pack: the update makes it with EveJS's generator, after the commit", async (t) => {
  const root = withStaticData(makeInstall(t));
  const twin = withStaticData(makeInstall(t));
  writeFile(twin, MOON_PACK, "{\"moons\":{\"kept\":1}}\n");
  const worldBefore = dbRows(abs(root, WORLD));
  const marketBefore = dbRows(abs(root, MARKET));
  const deps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator() };
  // FW5 piece A: the moon pack is made by the FULL path after its commit; the fast class names
  // the command instead (its 5-minute budget has no generator run).
  const result = await run(root, makePackage(t, { marketSource: true, extraFiles: MOON_GENERATOR }), deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(deps.runMoonGenerator.calls.length, 1, "the generator ran once");
  const call = deps.runMoonGenerator.calls[0];
  assert.equal(call.script, abs(root, "tools/moon-data/generate-moon-composition-pack.js"), "the install's own copy of the release's generator");
  assert.deepEqual(call.args, ["--if-missing", "--out", abs(root, MOON_PACK)], "Setup's flags: never replaces a pack");
  assert.equal(call.env.EVEJS_GAMESTORE_DATA_DIR, abs(root, "_local/gameStore/data"), "the install's static data");
  assert.equal(call.luReleaseAtRun, "261114.1", "run on the new release, after the commit");
  assert.ok(fs.existsSync(abs(root, MOON_PACK)), "the pack is there after the update");
  assert.ok(result.lines.some((l) => /moon composition pack/i.test(l) && /made|generated/i.test(l)), result.lines.join("\n"));
  assert.deepEqual(result.warnings, [], "no warning");
  // World and market as they were; the settings exactly as an update without the moon step leaves them.
  assert.deepEqual(dbRows(abs(root, WORLD)), worldBefore);
  assert.deepEqual(dbRows(abs(root, MARKET)), marketBefore);
  const twinDeps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator() };
  assert.equal((await run(twin, makePackage(t, { extraFiles: MOON_GENERATOR }), twinDeps)).ok, true);
  for (const rel of ["config/xeve.json", "config/server.json", "evejs.config.x-eve.json"]) {
    assert.equal(readText(root, rel), readText(twin, rel), `${rel} as an update without the moon step leaves it`);
  }
});

test("#514: an install that has a moon pack keeps it: the generator never runs", async (t) => {
  const root = withStaticData(makeInstall(t));
  writeFile(root, MOON_PACK, "{\"moons\":{\"kept\":1}}\n");
  const deps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator() };
  const result = await run(root, makePackage(t, { extraFiles: MOON_GENERATOR }), deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(deps.runMoonGenerator.calls.length, 0);
  assert.equal(readText(root, MOON_PACK), "{\"moons\":{\"kept\":1}}\n", "the pack is the world's for good");
});

test("#514: a failed moon pack is a warning: the update stays installed and the warning names the command", async (t) => {
  const root = withStaticData(makeInstall(t));
  const deps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator({ fail: true }) };
  // FW5 piece A: as above, the moon-generator warning row runs on the FULL path.
  const result = await run(root, makePackage(t, { marketSource: true, extraFiles: MOON_GENERATOR }), deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).luRelease, "261114.1", "the update is installed");
  assert.equal(fs.existsSync(abs(root, MOON_PACK)), false);
  assert.ok(result.warnings.some((w) => /moon composition pack/i.test(w) && /node tools\/lu-update\.js moon-pack/.test(w) && /invTypes/.test(w)),
    result.warnings.join("\n"));
  // A generator that exits 0 but writes nothing is the same warning.
  const quiet = withStaticData(makeInstall(t));
  const quietDeps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator({ writeNothing: true }) };
  // FW5 piece A: as above, on the FULL path.
  const second = await run(quiet, makePackage(t, { marketSource: true, extraFiles: MOON_GENERATOR }), quietDeps);
  assert.equal(second.ok, true);
  assert.ok(second.warnings.some((w) => /moon composition pack/i.test(w) && /wrote no pack/.test(w)), second.warnings.join("\n"));
});

test("#514: the plan names the moon pack; a dry run makes nothing", async (t) => {
  const root = withStaticData(makeInstall(t));
  const deps = { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator() };
  const result = await run(root, makePackage(t, { extraFiles: MOON_GENERATOR }), deps, { dryRun: true });
  assert.equal(result.ok, true);
  assert.ok(result.lines.some((l) => /moon composition pack/i.test(l) && /moon-compositions\.json/.test(l)), result.lines.join("\n"));
  assert.equal(deps.runMoonGenerator.calls.length, 0);
  assert.equal(fs.existsSync(abs(root, MOON_PACK)), false);
  // No static data: the plan says why it cannot be made instead.
  const bare = makeInstall(t);
  const bareResult = await run(bare, makePackage(t, { extraFiles: MOON_GENERATOR }), { ...fakeDeps(), runMoonGenerator: fakeMoonGenerator() }, { dryRun: true });
  assert.ok(bareResult.notices.some((n) => /moon composition pack/i.test(n) && /static game data/.test(n)), bareResult.notices.join("\n"));
});

test("#514: the call is stock Setup's (Setup-EvEJS.ps1 and docker/entrypoint.sh)", () => {
  const setup = fs.readFileSync(path.join(repoRoot, "tools", "Setup", "Setup-EvEJS.ps1"), "utf8");
  assert.match(setup, /\$generator, "--if-missing", "--out", \$MoonCompositionPack/);
  assert.match(setup, /EVEJS_GAMESTORE_DATA_DIR = Join-Path \$GameStoreRoot "data"/);
  const call = moonPack.invocation("/srv/lu");
  assert.equal(call.script, path.join("/srv/lu", "tools", "moon-data", "generate-moon-composition-pack.js"));
  assert.ok(fs.existsSync(path.join(repoRoot, moonPack.GENERATOR_REL)), "the generator ships in this tree");
  assert.deepEqual(call.args, ["--if-missing", "--out", path.join("/srv/lu", "_local", "gameStore", "moon-compositions.json")]);
  assert.deepEqual(call.env, { EVEJS_GAMESTORE_DATA_DIR: path.join("/srv/lu", "_local", "gameStore", "data") });
});

test("#514: the default runner starts the install's generator with Setup's flags and data folder (real child process)", (t) => {
  const root = withStaticData(makeInstall(t));
  // A stand-in generator that writes what it was given, so the real spawn path is checked without
  // the 100 MB generation.
  writeFile(root, moonPack.GENERATOR_REL, [
    "\"use strict\";",
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    "const out = args[args.indexOf(\"--out\") + 1];",
    "fs.writeFileSync(out, JSON.stringify({ args, dataDir: process.env.EVEJS_GAMESTORE_DATA_DIR }));",
    "",
  ].join("\n"));
  const made = moonPack.generatePack(root);
  assert.equal(made.generated, true, JSON.stringify(made));
  const seen = JSON.parse(readText(root, MOON_PACK));
  assert.deepEqual(seen.args, ["--if-missing", "--out", abs(root, MOON_PACK)]);
  assert.equal(seen.dataDir, abs(root, "_local/gameStore/data"));
  assert.equal(moonPack.generatePack(root).kept, true, "a second call keeps it");
});

test("#514: 'moon-pack' makes a missing pack on an install, keeps an existing one, refuses without static data", async (t) => {
  const root = withStaticData(makeInstall(t, { release: { extraFiles: { ...MOON_GENERATOR, "server/src/unchanged.js": "same\n" } } }));
  const runMoonGenerator = fakeMoonGenerator();
  const out = [];
  const io = { write: (s) => out.push(s), moonDeps: { run: runMoonGenerator } };
  assert.equal(await luTool.main(["moon-pack", "--install", root], io), 0, out.join(""));
  assert.equal(runMoonGenerator.calls.length, 1);
  assert.ok(fs.existsSync(abs(root, MOON_PACK)));
  assert.match(out.join(""), /made/i);
  out.length = 0;
  assert.equal(await luTool.main(["moon-pack", "--install", root], io), 0, out.join(""));
  assert.equal(runMoonGenerator.calls.length, 1, "kept: not run again");
  assert.match(out.join(""), /kept/i);
  const bare = makeInstall(t, { release: { extraFiles: { ...MOON_GENERATOR, "server/src/unchanged.js": "same\n" } } });
  out.length = 0;
  assert.equal(await luTool.main(["moon-pack", "--install", bare], io), 2);
  assert.match(out.join(""), /static game data/);
});

// ---------------------------------------------------------------------------------------------
// One command line (review fix 2): the player's path after a cut-off update.

const luTool = require(path.join(repoRoot, "tools", "lu-update.js"));
const guard = require(path.join(repoRoot, "tools", "lu-update", "guard.js"));

async function runNamedCommand(message, root, extra) {
  // Any form the message names: in the install, or from the release folder with --install.
  const named = /'node (?:tools\/lu-update\.js|"[^"]+[\\/]tools[\\/]lu-update\.js") (recover)(?: --install "([^"]+)")?'/.exec(message);
  assert.ok(named, `the message names a command: ${message}`);
  assert.equal(named[1], "recover");
  if (named[2]) assert.equal(named[2], root, "the --install it names is this install");
  const out = [];
  const code = await luTool.main(["recover", "--install", root], { write: (s) => out.push(s), ...extra });
  return { code, text: out.join("") };
}

test("player's path: update cut off -> the start guard names a command -> exactly that command finishes it", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const deps = fakeDeps();
  const start = snapshot(root);
  const cut = await run(root, pkg, deps, { simulateCrashAt: (s) => s === "migrated" });
  assert.equal(cut.crashed, true);

  const atStart = guard.checkServerStart({ installRoot: root, worldPath: abs(root, WORLD), deps: { checkWorldLevel: null } });
  assert.equal(atStart.ok, false);
  assert.equal(atStart.reason, "run-unfinished");
  const status = [];
  assert.equal(await luTool.main(["status", "--install", root], { write: (s) => status.push(s), updateDeps: deps }), 1);
  assert.match(status.join(""), /update did not finish/);

  const done = await runNamedCommand(atStart.message, root, { updateDeps: deps });
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /cut-off update was undone/);
  assert.deepEqual(snapshot(root), start);
  assert.equal(guard.checkServerStart({ installRoot: root, worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: (args) => deps.worldLevel.checkWorldLevel({ ...args, codeLevel: 0 }) } }).ok, true);
});

test("one command line: update, status, undo-update and confirm-update through node tools/lu-update.js", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  const start = snapshot(root);
  const out = [];
  const io = { write: (s) => out.push(s), updateDeps: deps, interactive: false };
  assert.equal(await luTool.main(["update", pkg, "--install", root, "--yes"], io), 0, out.join(""));
  assert.equal(JSON.parse(readText(root, "config/lu-version.json")).bundle, 23);
  out.length = 0;
  assert.equal(await luTool.main(["status", "--install", root], io), 0);
  assert.match(out.join(""), /waiting for 'confirm-update'/);
  out.length = 0;
  assert.equal(await luTool.main(["status", "--json", "--install", root], io), 0);
  assert.equal(JSON.parse(out.join("")).startup.ready, false);
  assert.equal(JSON.parse(out.join("")).startup.phase, "applied_pending_startup");
  out.length = 0;
  assert.equal(await luTool.main(["undo-update", "--install", root, "--yes"], io), 0, out.join(""));
  assert.deepEqual(snapshot(root), start);
  assert.equal(await luTool.main(["confirm-update", "--install", root], io), 2, "nothing left to confirm after undo (refused)");
  out.length = 0;
  await luTool.main(["--help"], io);
  assert.match(out.join(""), /undo-update/);
});

// ---------------------------------------------------------------------------------------------
// The real P1-P4 modules (merged into this branch): only npm ci and the sovereignty reset are
// stand-ins. Ports are free loopback ports, so a running server elsewhere does not matter.

async function freePort() {
  const net = require("node:net");
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function usePorts(root) {
  const [game, gateway, images, http, rpc] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: game }, gateway: { microservicesPort: gateway },
    images: { imageServerUrl: `http://127.0.0.1:${images}/` }, mine: "player" }, null, 2));
  const toml = "externalservices/market-server/config/market-server.local.toml";
  writeFile(root, toml, readText(root, toml).replace("port = 41110", `port = ${http}`).replace("port = 41111", `port = ${rpc}`));
}

test("real P1-P4: cut-off update -> guard -> recover; update -> play -> undo-update ends equal to the start", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const stand = fakeDeps();
  const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
  const start = snapshot(root);

  const dry = await update.updateInstall(root, pkg, { yes: true, deps, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const cut = await update.updateInstall(root, pkg, { yes: true, deps, simulateCrashAt: (s) => s === "migrated" });
  assert.equal(cut.crashed, true);
  const atStart = guard.checkServerStart({ installRoot: root, worldPath: abs(root, WORLD) });
  assert.equal(atStart.reason, "run-unfinished");
  const done = await runNamedCommand(atStart.message, root, { updateDeps: deps });
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(snapshot(root), start, "equal to the start after recover");

  const up = await update.updateInstall(root, pkg, { yes: true, deps });
  assert.equal(up.ok, true, JSON.stringify(up.refusals));
  assert.equal(require(path.join(repoRoot, "tools", "lu-update", "worldLevel.js")).readWorldLevel(abs(root, WORLD)).level, 1);
  const db = new DatabaseSync(abs(root, WORLD));
  db.prepare("INSERT INTO characters VALUES ('140000009', '{}')").run();
  db.close();
  const undo = await update.undoUpdate(root, { yes: true, deps });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.deepEqual(snapshot(root), start, "equal to the start after undo-update");
  assert.equal(guard.checkServerStart({ installRoot: root, worldPath: abs(root, WORLD),
    deps: { checkWorldLevel: (args) => require("../../tools/lu-update/worldLevel").checkWorldLevel({ ...args, codeLevel: 0 }) } }).ok, true);
});

// ---------------------------------------------------------------------------------------------
// FAIL-3 (real-machine test 14 Nov): an update cut off early in a b22 install left half-swapped
// code with no start guard. The guard group now goes in first and comes out last.

const { spawnSync } = require("node:child_process");

function startServer(root) {
  const r = spawnSync(process.execPath, [abs(root, "server/index.js")], { cwd: abs(root, "server"), encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// Runs the command a message names, as the player would type it, in a child process.
function typeNamedCommand(message, root) {
  const inInstall = /'node tools\/lu-update\.js recover' in /.exec(message);
  const fromRelease = /'node "([^"]+)" recover --install "([^"]+)"'/.exec(message);
  assert.ok(inInstall || fromRelease, `the message names a command that exists: ${message}`);
  const useInstall = inInstall && (!fromRelease || inInstall.index < fromRelease.index);
  const args = useInstall ? [abs(root, "tools/lu-update.js"), "recover"] : [fromRelease[1], "recover", "--install", fromRelease[2]];
  assert.ok(fs.existsSync(args[0]), `${args[0]} exists`);
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 120000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("GUARD_FIRST alone lets the real startup name a working install recovery command", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  const pkg = makePackage(t, { guard: true });
  for (const rel of update.GUARD_FIRST) {
    const files = rel.endsWith("/") ? fs.readdirSync(abs(pkg, rel)).map(name => rel + name) : [rel];
    for (const file of files) writeFile(root, file, fs.readFileSync(abs(pkg, file)));
  }
  // The actual server index must refuse before loading unavailable v35 runtime files.
  writeFile(root, "server/index.js", readText(repoRoot, "server/index.js"));
  for (const unavailable of ["server/src/gameStore/startupSharedStore.js", SHARED_VERSION_REL,
    "server/src/space/npc/ambientTraffic/livingUniverseStorage.js", "server/src/modApi.js"]) {
    assert.equal(fs.existsSync(abs(root, unavailable)), false, unavailable);
  }
  const state = require("../../tools/lu-update/state");
  state.writeState(root, { op: "update", phase: "preparing", installRoot: root, packageRoot: pkg });
  const started = startServer(root);
  assert.equal(started.code, 1, started.out);
  assert.match(started.out, /Refusing to start.*An LU update did not finish/);
  assert.match(started.out, /Run 'node tools\/lu-update\.js recover' in /);
  assert.doesNotMatch(started.out, /Cannot find module/);
  const fixed = typeNamedCommand(started.out, root);
  assert.equal(fixed.code, 0, fixed.out);
  assert.equal(state.readState(root), null);
});

test("the guard group is written first, verified, and every other file follows", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { guard: true });
  const order = [];
  const done = await run(root, pkg, fakeDeps(), { onStep: (step, info) => order.push(step === "apply-file" ? info.path : step) });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const files = order.filter((s) => !["checked", "backed-up", "program-saved", "applied", "migrated", "verify", "guard-in", "guard-verified"].includes(s) && s.includes("/"));
  const guardIn = order.indexOf("guard-in");
  assert.ok(guardIn > 0 && order[guardIn + 1] === "guard-verified", "the guard is checked before the rest");
  const before = order.slice(0, guardIn).filter((s) => s.includes("/"));
  assert.deepEqual(before.slice(-1), ["server/index.js"], "server/index.js switches the hook on, last of the group");
  for (const rel of before) assert.match(rel, /^(tools\/lu-update|server\/src\/_secondary\/luUpdateGuard\.js|server\/src\/config\/dataRoot\.js|server\/src\/gameStore\/(?:sharedSaveSwap|storeRoot)\.js|server\/index\.js)/);
  assert.ok(files.length > before.length, "the other files come after");
  assert.match(fs.readFileSync(path.join(done.backup.path, "update.log"), "utf8"), /server-start guard is in place/);
  const started = startServer(root);
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /SERVER STARTED/);
});

test("a guard that does not take hold fails the update before any other file is swapped", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { guard: true });
  writeFile(pkg, "server/src/_secondary/luUpdateGuard.js", "module.exports = { enforceAtStart() { return { ok: true }; } };\n");
  const start = snapshot(root);
  const done = await run(root, pkg, fakeDeps());
  assert.equal(done.ok, false);
  assert.equal(done.refusals[0].code, "UPDATE_FAILED");
  assert.match(done.refusals[0].message, /guard did not take hold/);
  assert.deepEqual(snapshot(root), start, "everything put back");
});

for (const [label, when] of [
  ["at file 1", (step, info) => step === "apply-file" && info.index === 1],
  ["at the guard boundary, before the check", (step) => step === "guard-in"],
  ["right after the guard check", (step) => step === "guard-verified"],
  ["in the middle", (step, info) => step === "apply-file" && info.index === Math.floor(info.total / 2)],
  ["at the last file", (step, info) => step === "apply-file" && info.index === info.total - 1],
]) {
  test(`killed ${label}: the old server starts on untouched files or the guard refuses; the named command puts everything back`, async (t) => {
    const root = makeInstall(t);
    await usePorts(root);
    const pkg = makePackage(t, { guard: true });
    const stand = fakeDeps();
    const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
    const start = snapshot(root);
    const cut = await update.updateInstall(root, pkg, { yes: true, deps, simulateCrashAt: when });
    assert.equal(cut.crashed, true, JSON.stringify(cut));

    const started = startServer(root);
    if (started.code === 0) {
      // Before server/index.js is swapped the old server starts, so nothing else may have changed.
      const now = snapshot(root);
      for (const rel of Object.keys(start)) {
        if (update.guardRank(rel) >= update.GUARD_FIRST.length) {
          assert.equal(now[rel], start[rel], `${rel} is untouched while no guard is in`);
        }
      }
      assert.ok(!/SERVER STARTED/.test(started.out), "the old server/index.js ran, not the new one");
    } else {
      assert.equal(started.code, 1, started.out);
      assert.match(started.out, /Refusing to start/);
    }
    const message = started.code === 0 ? cut.refusals[0].next : started.out;
    const fixed = typeNamedCommand(message, root);
    assert.equal(fixed.code, 0, fixed.out);
    assert.deepEqual(snapshot(root), start, "hash-equal to the start after recover");
    assert.equal(startServer(root).code, 0, "the old server starts again");
  });
}

test("undo-update takes the guard out last: cut off just before it comes out, the guard still refuses", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  // fw5 join j2: back on the FAST class: piece C's restore cleans the staged copy's sidecars
  // (the -wal/-shm the read-only level check leaves), so the byte backup of a fast update restores.
  const pkg = makePackage(t, { guard: true });
  const stand = fakeDeps();
  const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
  const start = snapshot(root);
  const done = await update.updateInstall(root, pkg, { yes: true, deps });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(done.fast, true, "the update ran the FAST class");
  const cut = await update.undoUpdate(root, { yes: true, deps, simulateCrashAt: (step) => step === "rollback-guard" });
  assert.equal(cut.crashed, true, JSON.stringify(cut));
  const started = startServer(root);
  assert.equal(started.code, 1, started.out);
  assert.match(started.out, /Refusing to start/);
  const fixed = typeNamedCommand(started.out, root);
  assert.equal(fixed.code, 0, fixed.out);
  assert.deepEqual(snapshot(root), start, "equal to the start after the finished undo");
});

test("the player's local profile is kept untouched; keys in it the new version does not know are named before y/n", async (t) => {
  const root = makeInstall(t);
  const local = JSON.stringify({ phantomBidsEnabled: true, oldLocalKey: 1 }, null, 2);
  writeFile(root, "evejs.config.x-eve.local.json", local);
  const dry = await update.updateInstall(root, makePackage(t), { dryRun: true, deps: fakeDeps() });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const text = dry.lines.join("\n");
  assert.match(text, /x-eve\.local\.json.*oldLocalKey/);
  assert.doesNotMatch(text, /does not know these settings in it:[^.]*phantomBidsEnabled/);
  const done = await run(root, makePackage(t), fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(readText(root, "evejs.config.x-eve.local.json"), local, "kept byte for byte");
});

test("while an update is still writing files, the release folder's recover command is named first", (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { guard: true });
  for (const name of fs.readdirSync(abs(pkg, "tools/lu-update"))) writeFile(root, `tools/lu-update/${name}`, readText(pkg, `tools/lu-update/${name}`));
  writeFile(root, "tools/lu-update.js", readText(pkg, "tools/lu-update.js"));
  const sharedSaveSwap = "server/src/gameStore/sharedSaveSwap.js";
  writeFile(root, sharedSaveSwap, readText(pkg, sharedSaveSwap));
  const { recoverHint } = require(path.join(repoRoot, "tools", "lu-update", "state.js"));
  const applying = recoverHint(root, { op: "update", phase: "applying", packageRoot: pkg });
  assert.ok(applying.indexOf("--install") < applying.indexOf("' in "), applying);
  const later = recoverHint(root, { op: "update", phase: "verifying", packageRoot: pkg });
  assert.ok(later.indexOf("' in ") < later.indexOf("--install"), later);
});

// ---------------------------------------------------------------------------------------------
// Smaller findings of the real-machine test (14 Nov).

const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));

function cliIo() {
  const lines = [];
  return { lines, io: { out: (l) => lines.push(l), err: (l) => lines.push(l), stdin: { isTTY: false }, stdout: null } };
}

test("exit codes: 2 when refused before any change, 1 when the run failed or stopped", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const { io } = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root], { deps: fakeDeps(), io }), 2, "no terminal, no --yes: refused");
  assert.equal(await updateCli.run(["confirm-update", "--install", root], { deps: fakeDeps(), io }), 2, "nothing to confirm: refused");
  assert.equal(updateCli.exitCodeOf({ ok: false, refusals: [{ code: "UPDATE_FAILED", nothingChanged: true }] }), 1);
  assert.equal(updateCli.exitCodeOf({ ok: false, refusals: [{ code: "UPDATE_ROLLBACK_FAILED", nothingChanged: false }] }), 1);
  assert.equal(updateCli.exitCodeOf({ ok: false, crashed: true, refusals: [{ code: "CRASHED", nothingChanged: true }] }), 1);
});

test("undo-update prints its last line once", async (t) => {
  const root = makeInstall(t, { stamp: false });
  const deps = fakeDeps();
  const done = await run(root, makePackage(t), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["undo-update", "--install", root, "--yes"], { deps, io }), 0, lines.join("\n"));
  assert.equal(lines.filter((l) => /^Back to LU/.test(l)).length, 1, lines.join("\n"));
  assert.match(lines.join("\n"), /Back to LU bundle 0 \(no LU stamp\)/);
});

test("a failure shows a plain message on screen; the stack goes to update.log only", async (t) => {
  const root = makeInstall(t);
  const screen = [];
  const result = await run(root, makePackage(t), fakeDeps(), { log: (l) => screen.push(l), onStep: throwAt("apply-file", (info) => info.index === 2) });
  assert.equal(result.ok, false);
  assert.ok(!screen.some((l) => /\n\s+at /.test(l)), screen.join("\n"));
  assert.ok(screen.some((l) => /^FAILED at apply-file: injected failure/.test(l)), "expected: screen.some((l) => /^FAILED at apply-file: injected failure/.test(l))");
  assert.match(fs.readFileSync(path.join(result.refusals[0].details.backup, "update.log"), "utf8"), /Details: Error: injected failure at apply-file\n\s+at /);
});

test("the start guard does not say 'Nothing was changed' about a half-done update", async (t) => {
  const root = makeInstall(t);
  const cut = await run(root, makePackage(t), fakeDeps(), { simulateCrashAt: (s) => s === "applied" });
  assert.equal(cut.crashed, true);
  const atStart = guard.checkServerStart({ installRoot: root, deps: { checkWorldLevel: null } });
  assert.equal(atStart.ok, false);
  assert.doesNotMatch(atStart.message, /Nothing was changed/);
  assert.match(atStart.message, /half-swapped/);
});

test("install.json names the new stock baseline when EveJS moves forward with the update", async (t) => {
  const root = makeInstall(t);
  const done = await run(root, makePackage(t, { evejs: "261109.1" }), fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const deployment = JSON.parse(readText(root, "_local/living-universe-direct-deploy/install.json"));
  assert.equal(deployment.evejsVersion, "261109.1");
  assert.equal(deployment.source.baselineTag, "stock-261109.1");

  const same = makeInstall(t);
  assert.equal((await run(same, makePackage(t), fakeDeps())).ok, true);
  assert.equal(JSON.parse(readText(same, "_local/living-universe-direct-deploy/install.json")).source.baselineTag, "stock-261018.1", "unchanged when EveJS stays");
});

test("list names a backup of an install without a stamp as bundle 0, not '?'", async (t) => {
  const root = makeInstall(t, { stamp: false });
  await usePorts(root);
  const out = [];
  assert.equal(await luTool.main(["backup", "--install", root], { write: (s) => out.push(s) }), 0, out.join(""));
  const listed = [];
  assert.equal(await luTool.main(["list", "--install", root], { write: (s) => listed.push(s) }), 0);
  assert.doesNotMatch(listed.join(""), /LU bundle \?/);
  assert.match(listed.join(""), /LU bundle 0 \(no LU stamp\)/);
});

// ---------------------------------------------------------------------------------------------
// Real-machine test 14 Nov, finding F1: an update killed after its backup was pinned but before it
// recorded itself left that backup pinned for good (~750 MB the keep rule never counts).

function expireLeases(root) {
  // A killed run leaves independent world AND market tokens. Model both
  // reaching expiry; expiring just one must not authorize another update.
  for (const rel of [WORLD, MARKET]) {
    const db = new DatabaseSync(abs(root, rel));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_persistence_owners'").get()) {
        db.exec("UPDATE _persistence_owners SET active = 0, lease_expires_at = 0");
      }
    } finally { db.close(); }
  }
}

async function killedAfterBackup(t) {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  const cut = await run(root, pkg, deps, { simulateCrashAt: (s) => s === "backed-up" });
  assert.equal(cut.crashed, true, "killed between 'backup finished' and 'update recorded'");
  assert.equal(deps.state.readState(root).phase, "preparing", "current LU journals backup preparation");
  // Model a historical pre-journal F1 orphan; current producers keep a barrier.
  deps.state.clearState(root);
  assert.equal(deps.state.readState(root), null, "no state file: nothing for recover to finish");
  const left = deps.backup.listBackups(root).find((b) => b.kind === "pre-update");
  assert.ok(left && left.pinned, "the killed update's backup is pinned");
  expireLeases(root);
  return { root, pkg, deps, name: left.name, path: left.path };
}

test("F1: status names a backup a killed update left pinned; recover unpins it, names it on screen and in update.log, deletes nothing", async (t) => {
  const { root, deps, name, path: dir } = await killedAfterBackup(t);
  const status = update.getUpdateStatus(root, { deps });
  assert.deepEqual(status.leftoverPinned.map((b) => b.name), [name], "status finds the leftover pin");
  assert.equal(listedPinned(deps, root, name), true, "status only reads: still pinned");
  const out = [];
  const io = { write: (s) => out.push(s), updateDeps: deps, interactive: false };
  assert.equal(await luTool.main(["status", "--install", root], io), 0);
  assert.match(out.join(""), new RegExp(`Pinned with no update waiting: ${name} \\(\\d+\\.\\d MB\\), left by an update or undo that did not finish\\. 'node tools/lu-update\\.js recover' unpins it`));

  out.length = 0;
  assert.equal(await luTool.main(["recover", "--install", root], io), 0, out.join(""));
  assert.match(out.join(""), new RegExp(`Unpinned ${name} \\(\\d+\\.\\d MB\\): an update or undo that did not finish had left it pinned`));
  assert.equal(listedPinned(deps, root, name), false, "unpinned");
  assert.ok(fs.existsSync(path.join(dir, "manifest.json")), "the backup itself is kept: unpinning deletes nothing");
  const log = fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8");
  assert.match(log, new RegExp(`Unpinned ${name} `), "named in update.log");
  assert.deepEqual(update.getUpdateStatus(root, { deps }).leftoverPinned, [], "nothing left pinned");
  const again = await update.recover(root, { deps });
  assert.deepEqual(again.released, [], "a second recover finds nothing");
});

test("F1: the next update names the leftover pin in its plan, unpins it when it finishes and leaves its own backup waiting", async (t) => {
  const { root, deps, name } = await killedAfterBackup(t);
  const pkg2 = makePackage(t, { release: "261121.1" });
  const dry = await update.updateInstall(root, pkg2, { deps, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.ok(dry.lines.some((l) => l.includes(name) && /still pinned by an update or undo that did not finish/.test(l)), dry.lines.join("\n"));
  assert.equal(listedPinned(deps, root, name), true, "a dry run changes nothing");
  const said = [];
  const done = await run(root, pkg2, deps, { log: (l) => said.push(l) });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.ok(said.some((l) => l.startsWith(`Unpinned ${name} `)), said.join("\n"));
  assert.equal(listedPinned(deps, root, name), false);
  assert.equal(listedPinned(deps, root, done.backup.name), true, "the new update's own backup stays pinned");
  assert.equal(update.getUpdateStatus(root, { deps }).awaitingConfirm, done.backup.name);
  const rec = await update.recover(root, { deps });
  assert.deepEqual(rec.released, [], "a backup waiting for confirm-update is never taken for a leftover");
  assert.equal(listedPinned(deps, root, done.backup.name), true);
});

test("F1: confirm-update with no update waiting still unpins a leftover pin and names it", async (t) => {
  const { root, deps, name } = await killedAfterBackup(t);
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["confirm-update", "--install", root], { deps, io }), 0, lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith(`Unpinned ${name} `)), lines.join("\n"));
  assert.ok(lines.includes("There is no update waiting for confirmation; only the backups named above were unpinned."), lines.join("\n"));
  assert.equal(listedPinned(deps, root, name), false);
  const twice = await update.confirmUpdate(root, { deps });
  assert.equal(twice.refusals[0].code, "NOTHING_TO_CONFIRM");
});

test("F1: status does not call a running update's fresh backup a leftover", async (t) => {
  const { root, deps } = await killedAfterBackup(t);
  const lock = path.join(root, "_backup", "lu-data", ".run.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, host: require("node:os").hostname(), command: "update" }));
  assert.deepEqual(update.getUpdateStatus(root, { deps }).leftoverPinned, [], "a live run holds the lock");
  fs.rmSync(lock);
  assert.equal(update.getUpdateStatus(root, { deps }).leftoverPinned.length, 1);
});

function listedPinned(deps, root, name) {
  const b = deps.backup.listBackups(root).find((x) => x.name === name);
  return b ? b.pinned : null;
}

test("F1 with the real P1-P4: a kill after the backup was pinned; the next update unpins it once the lease ran out", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  const pkg = makePackage(t);
  const stand = fakeDeps();
  const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
  const backupApi = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
  const cut = await update.updateInstall(root, pkg, { yes: true, deps, simulateCrashAt: (s) => s === "backed-up" });
  assert.equal(cut.crashed, true);
  assert.equal(require("../../tools/lu-update/state").readState(root).phase, "preparing");
  require("../../tools/lu-update/state").clearState(root); // Historical pre-journal F1 orphan fixture.
  const left = backupApi.listBackups(root).find((b) => b.kind === "pre-update");
  assert.ok(left && left.pinned, "pinned leftover");
  assert.deepEqual(update.getUpdateStatus(root, { deps }).leftoverPinned.map((b) => b.name), [left.name]);
  expireLeases(root);
  const said = [];
  const up = await update.updateInstall(root, pkg, { yes: true, deps, log: (l) => said.push(l) });
  assert.equal(up.ok, true, JSON.stringify(up.refusals));
  assert.ok(said.some((l) => l.startsWith(`Unpinned ${left.name} (`)), said.join("\n"));
  const after = backupApi.listBackups(root);
  assert.equal(after.find((b) => b.name === left.name).pinned, false, "unpinned, and kept: it is one of the 2 newest unpinned");
  assert.equal(after.find((b) => b.name === up.backup.name).pinned, true);
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), new RegExp(`Unpinned ${left.name} `));
});

// ---------------------------------------------------------------------------------------------
// Real-machine test 14 Nov, note N1: right after an undo there were 3 unpinned pre-update backups,
// not 2. The backup an undo goes back to is protected during that undo only.

function unpinnedPreUpdate(deps, root) {
  return deps.backup.listBackups(root).filter((b) => b.complete && b.kind === "pre-update" && !b.pinned).map((b) => b.name);
}

async function twoOldThenUpdate(t) {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const old = [];
  for (let i = 0; i < 2; i += 1) old.push((await deps.backup.createBackup(root, { kind: "pre-update", now: nextNow() })).backup.name);
  const done = await run(root, makePackage(t), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.deepEqual(unpinnedPreUpdate(deps, root).sort(), [...old].sort(), "2 unpinned + the pinned one of the update");
  return { root, deps, old, name: done.backup.name };
}

test("N1: after undo-update the keep rule holds at once: 2 unpinned pre-update backups, the oldest removed and named", async (t) => {
  const { root, deps, old, name } = await twoOldThenUpdate(t);
  const said = [];
  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), log: (l) => said.push(l) });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.deepEqual(unpinnedPreUpdate(deps, root).sort(), [name, old[1]].sort(),
    "the backup the undo went back to (newest) and the next newest stay; 2, not 3");
  assert.ok(said.some((l) => new RegExp(`Removed old backup ${old[0]} \\(\\d+\\.\\d MB\\)`).test(l)), said.join("\n"));
  assert.match(fs.readFileSync(abs(root, "_backup/lu-data/update.log"), "utf8"), new RegExp(`Removed old backup ${old[0]} `));
});

test("N1: an undo cut off and finished by recover ends the same way: unpinned, 2 kept, the removal named", async (t) => {
  const { root, deps, old, name } = await twoOldThenUpdate(t);
  const cut = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), simulateCrashAt: (step) => step === "rollback-guard" });
  assert.equal(cut.crashed, true, JSON.stringify(cut));
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["recover", "--install", root], { deps, io }), 0, lines.join("\n"));
  assert.equal(listedPinned(deps, root, name), false, "the undo's backup is unpinned by the finished undo itself");
  assert.ok(!lines.some((l) => l.startsWith("Unpinned ")), "not reported as a leftover pin");
  assert.deepEqual(unpinnedPreUpdate(deps, root).sort(), [name, old[1]].sort());
  assert.ok(lines.some((l) => l.startsWith(`Removed old backup ${old[0]} (`)), lines.join("\n"));
});

// ---------------------------------------------------------------------------------------------
// Smaller real-machine test items (14 Nov): #2, #6, N4.

test("#2: a run that changed nothing leaves no empty _backup folder behind; a folder in use is kept", async (t) => {
  const root = makeInstall(t);
  // b28 #534: free loopback ports, as the other update tests use, so a real server on 26000 does not matter.
  await usePorts(root);
  fs.rmSync(abs(root, "_backup"), { recursive: true, force: true });
  const realBackup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
  // ...and the running-server check still sees a server on the port it checks.
  const net = require("node:net");
  const deps = { checkWriterBaseline: () => ({ ok: true, protocol: 1 }), checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }) };
  const gamePort = JSON.parse(readText(root, "config/server.json")).network.serverPort;
  const busy = net.createServer();
  await new Promise((resolve) => busy.listen(gamePort, "127.0.0.1", resolve));
  try {
    const refused = await update.updateInstall(root, makePackage(t), { confirm: () => false, deps });
    assert.equal(refused.refusals[0].code, "SERVER_PORT_OPEN");
  } finally {
    await new Promise((resolve) => busy.close(resolve));
  }
  fs.rmSync(abs(root, "_backup"), { recursive: true, force: true });
  const no = await update.updateInstall(root, makePackage(t), { confirm: () => false, deps });
  assert.equal(no.refusals[0].code, "CANCELLED");
  assert.equal(fs.existsSync(abs(root, "_backup")), false, "the run lock's folders are gone again");
  writeFile(root, "_backup/lu-data/2026-01-01_000000-manual/keep.txt", "x\n");
  const lock = realBackup.acquireRunLock(root);
  assert.equal(lock.ok, true);
  lock.release();
  assert.ok(fs.existsSync(abs(root, "_backup/lu-data/2026-01-01_000000-manual/keep.txt")), "a folder the lock did not make is never removed");
});

test("#6: undo-update to a version without the tool names the command that still lists and restores its backups", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { guard: true }); // a release that ships the whole tool
  const deps = fakeDeps();
  assert.equal(fs.existsSync(abs(root, "tools/lu-update.js")), false, "the fixture install is from before the tool");
  const installed = await run(root, pkg, deps);
  assert.equal(installed.ok, true, JSON.stringify(installed.refusals));
  const said = [];
  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), log: (l) => said.push(l) });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  const line = said.find((l) => l.startsWith("This version has no LU update tool"));
  assert.ok(line, said.join("\n"));
  assert.ok(line.includes(`'node "${path.join(pkg, "tools", "lu-update.js")}" list --install "${root}"'`), line);
  assert.ok(fs.existsSync(path.join(pkg, "tools", "lu-update.js")), "the named tool exists");
});

test("N4: list shows the same size for a pre-update backup as its removal line (the whole folder)", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  const stand = fakeDeps();
  const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
  const up = await update.updateInstall(root, makePackage(t, { deps: { x: "2.0.0" } }), { yes: true, deps });
  assert.equal(up.ok, true, JSON.stringify(up.refusals));
  const realBackup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
  const whole = realBackup.removalLines({ removedItems: [{ name: up.backup.name, sizeBytes: realBackup.folderBytes(up.backup.path) }] })[0]
    .match(/\((\d+\.\d MB)\)/)[1];
  const out = [];
  assert.equal(await luTool.main(["list", "--install", root], { write: (s) => out.push(s) }), 0);
  const row = out.join("").split("\n").find((l) => l.startsWith(up.backup.name));
  assert.ok(row && row.includes(`  ${whole}  `), `${row} should show ${whole}`);
});

// confirm-lock fix (16 Dec): confirm-update must not hold the world write lock across the full population read.
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

async function confirmWithProbe(t, { probe, delayMs = 0, auto = false }) {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makeTerritorialPackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  markGameBoot(root, 1);
  await F.publishFixtureReady(root);
  const world = abs(root, WORLD);
  const program = path.join(done.backup.path, "program.json");
  const log = { writer: [], recordAt: null, fingerprintAt: [] };
  const realCheck = worldReadiness.checkReady, realFp = worldReadiness.confirmFingerprint, rename = fs.renameSync;
  worldReadiness.checkReady = (...args) => {
    const out = realCheck(...args);
    if (delayMs) sleepSync(delayMs);       // the heavy population read, modelled as slow
    log.writer.push(probe(world));         // a Game writer acts while the heavy read runs
    return out;
  };
  if (realFp) worldReadiness.confirmFingerprint = (...args) => { log.fingerprintAt.push(Date.now()); return realFp(...args); };
  fs.renameSync = (from, to) => {
    if (to === program && JSON.parse(fs.readFileSync(from, "utf8")).confirmationCleanupPending === true) log.recordAt = Date.now();
    return rename(from, to);
  };
  let result;
  try { result = await update.confirmUpdate(root, { deps, auto }); } finally {
    worldReadiness.checkReady = realCheck; if (realFp) worldReadiness.confirmFingerprint = realFp; fs.renameSync = rename;
  }
  return { root, deps, done, result, log, world };
}

const writeProbe = (world) => {
  const writer = new DatabaseSync(world, { timeout: 0 });
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("UPDATE _persistence_owners SET instance_id = instance_id WHERE owner_role = 'world'");
    writer.exec("COMMIT");
    return "written";
  } catch (error) { return `busy:${error.errcode & 0xff}`; } finally { writer.close(); }
};

test("confirm-lock row 1: a Game writer is never blocked while the heavy readiness read runs, and the lock hold is short", async (t) => {
  const { result, log } = await confirmWithProbe(t, { probe: writeProbe, delayMs: 1500 });
  assert.equal(result.phase, "confirmed", JSON.stringify(result.refusals));
  assert.deepEqual(log.writer, ["written"], "the world write lock must be free during the heavy read");
  assert.equal(log.fingerprintAt.length, 2, "one fingerprint before the read, one re-check under the lock");
  const hold = log.recordAt - log.fingerprintAt[1];
  assert.ok(hold >= 0 && hold < 1000, `lock hold ${hold} ms must stay far below the 1500 ms read`);
});

test("confirm-lock row 2: a world or receipt change during the heavy read is refused, not confirmed", async (t) => {
  const touchWitness = (world) => {
    const writer = new DatabaseSync(world, { timeout: 0 });
    try {
      const { BOOT_WITNESS_ROOT } = worldReadiness;
      writer.exec("BEGIN IMMEDIATE");
      const key = BOOT_WITNESS_ROOT.slice(1), row = writer.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
      const records = JSON.parse(row.json);
      for (const value of Object.values(records)) value.bootId = `${value.bootId}x`;
      writer.prepare("UPDATE npcRuntimeState SET json=? WHERE key=?").run(JSON.stringify(records), key);
      writer.exec("COMMIT");
      return "changed";
    } catch (error) { return `busy:${error.errcode & 0xff}`; } finally { writer.close(); }
  };
  const { result, log, deps, done, root } = await confirmWithProbe(t, { probe: touchWitness });
  assert.deepEqual(log.writer, ["changed"]);
  assert.equal(result.ok === false || result.ready === false, true, "a changed witness must not confirm");
  assert.equal(result.refusals[0].code, "STARTUP_RECEIPT_INVALID");
  assert.equal(listedPinned(deps, root, done.backup.name), true);
});

test("confirm-lock row 2b: a population contract that no longer matches is still refused", async (t) => {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makeTerritorialPackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  markGameBoot(root, 1);
  await F.publishFixtureReady(root);
  const db = new DatabaseSync(abs(root, WORLD));
  try {
    const metaKey = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseStorage")).V2_PATHS.meta.slice(1);
    const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(metaKey);
    assert.ok(row, "fixture has a population meta row");
    const meta = JSON.parse(row.json);
    meta.populationRevision = (meta.populationRevision || 1) + 7;
    db.prepare("UPDATE npcRuntimeState SET json=? WHERE key=?").run(JSON.stringify(meta), metaKey);
  } finally { db.close(); }
  const refused = await update.confirmUpdate(root, { deps });
  assert.equal(refused.phase === "confirmed", false);
  assert.equal(listedPinned(deps, root, done.backup.name), true);
});

test("confirm-lock row 3: the watcher auto-confirm and the manual command share the fingerprint path", async (t) => {
  const auto = await confirmWithProbe(t, { probe: writeProbe, auto: true });
  assert.equal(auto.result.phase, "confirmed", JSON.stringify(auto.result.refusals));
  assert.equal(auto.log.fingerprintAt.length, 2, "auto confirm runs the pre-lock fingerprint and the locked re-check");
  assert.deepEqual(auto.log.writer, ["written"]);
  const source = fs.readFileSync(path.join(repoRoot, "tools", "lu-update", "firstStart.js"), "utf8");
  assert.match(source, /update\.confirmUpdate\(root, \{ deps, auto: true \}\)/, "the watcher calls confirmUpdate");
  const cli = fs.readFileSync(path.join(repoRoot, "tools", "lu-update", "updateCli.js"), "utf8");
  assert.match(cli, /update\.confirmUpdate\(/, "the manual command calls confirmUpdate");
});

// confirm-lock round 2 (Opus FINAL probe): a Game population save during the readiness read must not tear it.
function fpServerSave(world) {
  const codec = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseStorage"));
  const pop = require(path.join(repoRoot, "tools/lu-update/populationCompatibility"));
  const db = new DatabaseSync(world, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const snap = pop.readPopulationSnapshot({ db });
    if (!snap.ok) throw new Error("pre-read " + snap.reason);
    const s = snap.state;
    s.actors.b = { actorID: "b", characterID: 2120000002, flightID: "g", currentSystemID: 301, trainedSkills: { 3380: 3 } };
    s.flights.g = { flightID: "g", actorIDs: ["b"], currentSystemID: 301, phase: "virtual_transit" };
    s.populationSize = 2; s.updatedAtMs = (s.updatedAtMs || 10) + 1000;
    const storage = pop.createPopulationSqliteAdapter ? codec.createStorage(pop.createPopulationSqliteAdapter(db, { writable: true }), null, codec.normalizeState) : null;
    const w = storage.writeState(codec.normalizeState(s), { fullRewrite: true }, codec.ROOT_PATH);
    if (!w.success) throw w.error || new Error(w.errorMsg);
    db.exec("COMMIT");
    const after = pop.readPopulationSnapshot({ db });
    return after.ok ? `saved(flights=${Object.keys(after.state.flights).length})` : "saved-but-invalid:" + after.reason;
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} return `fail:${e.errcode & 0xff}:${e.message}`; } finally { db.close(); }
}

async function fpSetup(t) {
  const root = makeInstall(t);
  const deps = fakeDeps();
  const done = await run(root, makeTerritorialPackage(t, { deps: { x: "2.0.0" } }), deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  markGameBoot(root, 1);
  await F.publishFixtureReady(root);
  return { root, deps, done, world: abs(root, WORLD) };
}

test("confirm-lock row 5 control: a population save BEFORE confirm does not stop the confirm", async (t) => {
  const { root, deps, world } = await fpSetup(t);
  const saved = fpServerSave(world);
  console.log("confirm-lock control save:", saved);
  const result = await update.confirmUpdate(root, { deps });
  console.log("confirm-lock control result:", result.phase, JSON.stringify(result.refusals));
  assert.equal(result.phase, "confirmed");
});

test("confirm-lock row 5: a normal Game population save landing DURING the readiness read does not refuse the confirm", async (t) => {
  const { root, deps, world } = await fpSetup(t);
  const { StatementSync } = require("node:sqlite");
  const realAll = StatementSync.prototype.all;
  let armed = true, injected = null, where = null;
  StatementSync.prototype.all = function (...args) {
    const sql = this.sourceSQL || "";
    if (armed && !injected && /key>=\? AND key<\? ORDER BY key/.test(sql) && String(args[0]).startsWith("livingUniverseFlightsV2")) {
      injected = "pending";
      where = new Error().stack.split("\n").slice(2, 9).map(s => s.trim().replace(/\(.*\//, "(")).join(" | ");
      injected = fpServerSave(world);
    }
    return realAll.apply(this, args);
  };
  let result;
  try { result = await update.confirmUpdate(root, { deps }); } finally { StatementSync.prototype.all = realAll; armed = false; }
  console.log("confirm-lock torn injected:", injected);
  console.log("confirm-lock torn where:", where);
  console.log("confirm-lock torn result:", result.phase, JSON.stringify(result.refusals));
  assert.ok(injected && injected !== "pending", "the probe must have fired");
  assert.equal(result.phase, "confirmed", `confirm refused: ${JSON.stringify(result.refusals)}`);
});

test("confirm-lock row 6: a failing fingerprint refuses with STARTUP_CONFIRM_BUSY and never runs the full read under the lock", async (t) => {
  const { root, deps, done } = await fpSetup(t);
  const realFp = worldReadiness.confirmFingerprint, realCheck = worldReadiness.checkReady;
  let checks = 0;
  worldReadiness.confirmFingerprint = () => { throw new Error("injected fingerprint failure"); };
  worldReadiness.checkReady = (...args) => { checks += 1; return realCheck(...args); };
  let result;
  try { result = await update.confirmUpdate(root, { deps }); } finally {
    worldReadiness.confirmFingerprint = realFp; worldReadiness.checkReady = realCheck;
  }
  assert.equal(result.refusals[0].code, "STARTUP_CONFIRM_BUSY");
  assert.equal(checks, 1, "no second (locked) full read");
  assert.equal(listedPinned(deps, root, done.backup.name), true);
});
