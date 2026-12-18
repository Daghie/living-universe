"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const { writeFixturePopulation, withFixtureStore } = require("../../tools/xeve-port/isolated-fixtures");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { assertOwned, removeTree, cleanEnvironment } = require("../../tools/xeve-port/isolated-paths");
const { parseArgs, hashFiles, resolveVerificationInputs, stageSde, stagePortraitIdentityPool,
  prepareRoot, pruneRuns, assessResults, writeReportJUnit } = require("../../tools/xeve-port/verify-isolated");

function makeRun(root, name, mtime, { marked = true } = {}) {
  const run = path.join(root, name);
  fs.mkdirSync(path.join(run, "install/server"), { recursive: true });
  fs.mkdirSync(path.join(run, "tmp"), { recursive: true });
  fs.mkdirSync(path.join(run, "logs"), { recursive: true });
  fs.writeFileSync(path.join(run, "install/server/big.bin"), "x".repeat(1024));
  fs.writeFileSync(path.join(run, "source.tar"), "tar");
  fs.writeFileSync(path.join(run, "logs/verify.log"), "log");
  fs.writeFileSync(path.join(run, "report.json"), JSON.stringify({ exitCode: 2, disposableState: "retained" }));
  if (marked) fs.writeFileSync(path.join(run, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-port-run-v1" }));
  fs.utimesSync(run, mtime, mtime);
  return run;
}

test("retained installs beyond --retain are pruned, keeping reports and logs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-prune-"));
  try {
    const oldest = makeRun(root, "run-aaaaaa", 1000);
    const middle = makeRun(root, "run-bbbbbb", 2000);
    const newest = makeRun(root, "run-cccccc", 3000);

    const pruned = pruneRuns(root, 1, null);

    assert.deepEqual(pruned.sort(), [middle, oldest].sort());
    for (const run of [oldest, middle]) {
      assert.equal(fs.existsSync(path.join(run, "install")), false);
      assert.equal(fs.existsSync(path.join(run, "tmp")), false);
      assert.equal(fs.existsSync(path.join(run, "source.tar")), false);
      assert.equal(fs.readFileSync(path.join(run, "logs/verify.log"), "utf8"), "log");
      assert.equal(JSON.parse(fs.readFileSync(path.join(run, "report.json"), "utf8")).disposableState, "pruned");
    }
    assert.equal(fs.existsSync(path.join(newest, "install/server/big.bin")), true);
    assert.deepEqual(pruneRuns(root, 1, null), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("pruning skips the active run and anything without a run marker", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-prune-skip-"));
  try {
    const active = makeRun(root, "run-aaaaaa", 1000);
    const unmarked = makeRun(root, "run-bbbbbb", 900, { marked: false });

    assert.deepEqual(pruneRuns(root, 0, active), []);

    assert.equal(fs.existsSync(path.join(active, "install/server/big.bin")), true);
    assert.equal(fs.existsSync(path.join(unmarked, "install/server/big.bin")), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("--retain rejects values that would silently disable or corrupt pruning", () => {
  assert.equal(parseArgs([]).retain, 2);
  assert.equal(parseArgs(["--retain", "0"]).retain, 0);
  assert.throws(() => parseArgs(["--retain", "-1"]), /non-negative/);
  assert.throws(() => parseArgs(["--retain", "1.5"]), /non-negative/);
});

test("disposable cleanup unlinks an external junction without touching its target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-safety-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "port-protected-"));
  fs.writeFileSync(path.join(outside, "world.sqlite"), "protected world");
  const child = path.join(root, "run");
  fs.mkdirSync(child);
  fs.symlinkSync(outside, path.join(child, "data"), "junction");
  try {
    assert.throws(() => assertOwned(root, path.join(child, "data", "new", "file")), /outside the owned/);
    assert.throws(() => removeTree(root, root), /cleanup target/);
    assert.throws(() => removeTree(root, path.join(child, "data", "world.sqlite")), /outside the owned/);
    removeTree(root, child);
    assert.equal(fs.readFileSync(path.join(outside, "world.sqlite"), "utf8"), "protected world");
  } finally {
    if (fs.existsSync(child)) removeTree(root, child);
    fs.rmSync(root, { recursive: true }); fs.rmSync(outside, { recursive: true });
  }
});

test("environment strips path injection and played-service overrides, preserving toolchain discovery", () => {
  const env = cleanEnvironment({ PATH: "toolchain", SystemRoot: "windows", EVEJS_GAMESTORE_DATA_DIR: "played", EVEJS_MARKET_DAEMON_PORT: "40111", NODE_OPTIONS: "--require hostile.js", NODE_PATH: "external", GIT_DIR: "played", npm_config_prefix: "outside", CARGO_TARGET_DIR: "played-build", TEMP: "outside" }, "owned-temp");
  assert.deepEqual(env, { PATH: "toolchain", SystemRoot: "windows", TMP: "owned-temp", TEMP: "owned-temp", TMPDIR: "owned-temp", SQLITE_TMPDIR: "owned-temp" });
});

test("CLI makes dirty source selection explicit and rejects malformed controls", () => {
  assert.throws(() => parseArgs(["--revision", "HEAD", "--working-tree"]), /Choose/);
  for (const args of [["--typo"], ["--root"], ["--client-records"], ["--timeout", "NaN"], ["--timeout", "0"]]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(["--working-tree"]).revision, undefined);
  assert.equal(parseArgs(["--client-records", "records"])["client-records"], "records");
});

function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-release-inputs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function releaseFixture(root) {
  const install = path.join(root, "install");
  const tools = path.join(install, "tools/DatabaseCreator");
  const gameStore = path.join(install, "server/src/gameStore");
  fs.mkdirSync(tools, { recursive: true });
  fs.mkdirSync(gameStore, { recursive: true });
  const source = path.resolve(__dirname, "../../tools/DatabaseCreator");
  for (const name of ["validate-sde-directory.js", "sde-files.json", "client-static-resources.js", "client-record-datasets.json"]) {
    fs.copyFileSync(path.join(source, name), path.join(tools, name));
  }
  const build = 3724492, archiveBuild = 3720952, clientBuild = 3724493;
  fs.writeFileSync(path.join(gameStore, "releaseBuilds.js"), "module.exports = " + JSON.stringify({
    RELEASE_SDE_BUILD: build, SDE_ARCHIVE_BUILD: archiveBuild, RELEASE_CLIENT_BUILD: clientBuild,
  }));
  const sde = path.join(root, "sde");
  fs.mkdirSync(sde);
  for (const name of require(path.join(tools, "sde-files.json"))) fs.writeFileSync(path.join(sde, name), "{}\n");
  const metadata = path.join(sde, "_sde.jsonl");
  fs.writeFileSync(metadata, JSON.stringify({ _key: "sde", buildNumber: build, archiveBuildNumber: archiveBuild }));
  const records = path.join(root, "records");
  fs.mkdirSync(records);
  const files = {};
  const datasets = require(path.join(tools, "client-record-datasets.json"));
  for (const name of [...datasets.map((dataset) => dataset + ".jsonl"), "_sde.jsonl", "code.sha256",
    "fighter-bindings.json", "probe-contracts.json", "skinr-contracts.json", "resources.json"]) {
    const contents = name === "_sde.jsonl" ? JSON.stringify({ clientBuild }) : "{}\n";
    fs.writeFileSync(path.join(records, name), contents);
    files[name] = { size: Buffer.byteLength(contents), sha256: createHash("sha256").update(contents).digest("hex") };
  }
  const index = path.join(records, "records.json");
  const manifest = JSON.stringify({ version: 1, build: clientBuild, files });
  fs.writeFileSync(index, manifest);
  return { install, sde, metadata, records, index, manifest, build, archiveBuild, clientBuild };
}

test("the captured release selects and fingerprints the matching SDE archive and client export", (t) => {
  const root = fixtureRoot(t);
  const fixture = releaseFixture(root);
  const supplied = { sde: fixture.sde, "client-records": fixture.records };
  const inputs = resolveVerificationInputs(fixture.install, supplied);
  assert.equal(inputs.sde.build, fixture.build);
  assert.equal(inputs.sde.archiveBuild, fixture.archiveBuild);
  assert.deepEqual(inputs.clientRecords, {
    path: fs.realpathSync(fixture.records), build: fixture.clientBuild,
    sha256: createHash("sha256").update(fixture.manifest).digest("hex"),
  });
  fs.writeFileSync(path.join(fixture.sde, ".evejs-sde-complete"), "ready");
  const staged = stageSde(root, fixture.install, inputs.sde);
  assert.equal(staged.sha256, inputs.sde.sha256);
  assert.equal(fs.readFileSync(path.join(staged.path, ".evejs-sde-complete"), "utf8"), "ready");
  assert.equal(fs.readFileSync(fixture.index, "utf8"), fixture.manifest);
  assert.throws(() => resolveVerificationInputs(fixture.install, { sde: fixture.sde }), /--client-records.*3724493/);
  fs.writeFileSync(fixture.index, JSON.stringify({ ...JSON.parse(fixture.manifest), build: fixture.build }));
  assert.throws(() => resolveVerificationInputs(fixture.install, supplied), /Client records are for a different build/);
  fs.writeFileSync(fixture.metadata, JSON.stringify({ _key: "sde", buildNumber: fixture.build, archiveBuildNumber: 1 }));
  assert.throws(() => resolveVerificationInputs(fixture.install, supplied), /Expected SDE archive build 3720952, found 1/);
});

test("legacy captured revisions still use their SDE without a client record bundle", (t) => {
  const root = fixtureRoot(t);
  const sde = path.join(root, "sde");
  fs.mkdirSync(sde);
  fs.writeFileSync(path.join(sde, "_sde.jsonl"), JSON.stringify({ buildNumber: 3396210 }));
  const inputs = resolveVerificationInputs(path.join(root, "install"), { sde });
  assert.equal(inputs.sde.build, 3396210);
  assert.equal(inputs.clientRecords, null);
  assert.throws(() => resolveVerificationInputs(path.join(root, "install"), { sde, "client-records": sde }),
    /predates exported client records/);
});

test("isolated portraits use deterministic identities from fresh agent authority", (t) => {
  const root = fixtureRoot(t);
  const install = path.join(root, "install");
  const data = path.join(install, "_local/gameStore/data");
  const authority = path.join(data, "agentAuthority");
  fs.mkdirSync(authority, { recursive: true });
  const agentsByID = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [5000 - i, { agentID: 5000 - i }]));
  fs.writeFileSync(path.join(authority, "data.json"), JSON.stringify({ agentsByID }));
  const generated = stagePortraitIdentityPool(root, install, data);
  assert.equal(generated.count, 5000);
  const manifest = path.join(install, "server/src/_secondary/image/generated/agents/manifest.json");
  const identities = JSON.parse(fs.readFileSync(manifest, "utf8"));
  assert.deepEqual(identities[0], { agentID: 1 });
  assert.deepEqual(identities.at(-1), { agentID: 5000 });
  assert.equal(stagePortraitIdentityPool(root, install, data).source, "captured portrait manifest");
});

test("source identity changes when file bytes or names change", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-hash-"));
  try {
    fs.writeFileSync(path.join(root, "a"), "one");
    const first = hashFiles(root, ["a"]);
    fs.writeFileSync(path.join(root, "a"), "two");
    assert.notEqual(hashFiles(root, ["a"]), first);
    fs.renameSync(path.join(root, "a"), path.join(root, "b"));
    assert.notEqual(hashFiles(root, ["b"]), first);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("verifier guard refuses played sockets and native SQLite paths before connecting or opening", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-network-"));
  const preload = path.resolve(__dirname, "../../tools/xeve-port/isolated-network.js");
  try {
    const result = cp.spawnSync(process.execPath, ["--require", preload, "-e", `
      const assert = require('node:assert/strict');
      assert.throws(() => require('node:net').connect(40111, '127.0.0.1'), /ISOLATED_SERVICE_DENIED/);
      assert.throws(() => require('node:net').createServer().listen(0), /ISOLATED_SERVICE_DENIED/);
      const Database = require('better-sqlite3');
      assert.throws(() => new Database(${JSON.stringify(path.join(os.tmpdir(), "protected-world.sqlite"))}), /outside the owned/);
      const db = new Database(${JSON.stringify(path.join(root, "own.sqlite"))});
      db.exec('CREATE TABLE fixture(id INTEGER)'); db.close();
      assert.throws(() => require('node:fs').writeFileSync(${JSON.stringify(path.join(os.tmpdir(), "protected-port-file"))}, 'bad'), /outside the owned/);
      assert.throws(() => require('node:child_process').spawnSync('cmd.exe', ['/c', 'echo unsafe']), /ISOLATED_SERVICE_DENIED/);
      const child = require('node:child_process').spawnSync(process.execPath, ['-e', "require('node:net').connect(40111, '127.0.0.1')"], {env: {}, encoding: 'utf8', timeout: ${CHILD_TIMEOUT_MS}});
      assert.notEqual(child.status, 0);
      assert.match(child.stderr, /ISOLATED_SERVICE_DENIED/);
    `], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, EVEJS_VERIFY_ROOT: root, EVEJS_VERIFY_PORTS: "49151,49152" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("a marked test root cannot overlap a registered world's output", () => {
  const target = path.resolve(__dirname, "../../_local/gameStore/port-test-must-not-create");
  assert.equal(fs.existsSync(target), false);
  assert.throws(() => prepareRoot(target), /overlap a world/);
  assert.equal(fs.existsSync(target), false);
});

test("a concurrent invocation cannot enter the locked install", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-lock-"));
  fs.writeFileSync(path.join(root, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-isolated-port-v1" }));
  fs.writeFileSync(path.join(root, "install.lock"), JSON.stringify({ pid: process.pid }));
  try {
    const result = cp.spawnSync(process.execPath, [path.resolve(__dirname, "../../tools/xeve-port/verify-isolated.js"), "--revision", "HEAD", "--root", root, "--wait-seconds", "0"], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /timed out in queue/);
    assert.deepEqual(fs.readdirSync(root).sort(), [".evejs-port-install.json", "install.lock", "queue"]);
    assert.deepEqual(fs.readdirSync(path.join(root, "queue")), []);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("ENV, teardown, timeout and omitted scripts never become a passing complete run", () => {
  for (const sample of [{ status: "FAIL", classification: "ENV" }, { status: "FAIL", classification: "TEARDOWN" }, { status: "TIMEOUT", classification: "PORT" }]) {
    assert.deepEqual(assessResults(["a"], [{ script: "a", ...sample }]), { unexecuted: [], complete: false, exitCode: 2 });
  }
  assert.equal(assessResults(["a", "b"], [{ script: "a", status: "PASS" }]).exitCode, 2);
  assert.equal(assessResults(["a"], [{ script: "a", status: "FAIL", classification: "PORT" }]).exitCode, 1);
  assert.equal(assessResults(["a"], [{ script: "a", status: "PASS" }]).exitCode, 0);
});

test("a setup failure produces JUnit with every unexecuted script visible", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-junit-"));
  try {
    writeReportJUnit(root, { discovered: ["verifyA.js", "verifyB.js"], scripts: [], error: "missing <SDE>" });
    const xml = fs.readFileSync(path.join(root, "junit.xml"), "utf8");
    assert.equal((xml.match(/<skipped/g) || []).length, 2);
    assert.match(xml, /missing &lt;SDE&gt;/);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("fixture seeding stages once and retries only a busy population write before continuing", async () => {
  const plan = { actors: {} };
  const staged = [];
  const attempts = [];
  const results = [{ success: false, timedOut: true }, { success: false, busy: true }, { success: true }];
  await writeFixturePopulation({
    async flushTableDurable(table) {
      attempts.push(table);
      return results.shift();
    },
  }, { writeState(value) { staged.push(value); return { success: true }; } }, plan);
  assert.deepEqual(staged, [plan]);
  assert.deepEqual(attempts, ["npcRuntimeState", "npcRuntimeState", "npcRuntimeState"]);
});

test("fixture seeding propagates refusals without replaying and bounds an outstanding save", async () => {
  const state = { writeState: () => ({ success: true }) };
  let attempts = 0;
  const held = { async flushTableDurable() { attempts += 1; return { success: false, errorMsg: "TABLE_FLUSH_HELD" }; } };
  await assert.rejects(() => writeFixturePopulation(held, state, {}), /TABLE_FLUSH_HELD/);
  assert.equal(attempts, 1);
  attempts = 0;
  const busy = { async flushTableDurable() { attempts += 1; return { success: false, busy: true }; } };
  await assert.rejects(() => writeFixturePopulation(busy, state, {}), /Could not commit fixture population/);
  assert.equal(attempts, 3);
});

test("fixture setup waits for owner shutdown after a seed error", async () => {
  const events = [];
  const database = {
    async shutdown(reason) {
      assert.equal(reason, "isolated-verification-fixtures");
      await Promise.resolve();
      events.push("closed");
      return { success: true };
    },
  };
  await assert.rejects(() => withFixtureStore(database, () => {
    events.push("seed failed");
    throw new Error("seed failed");
  }), /seed failed/);
  assert.deepEqual(events, ["seed failed", "closed"]);
  await assert.rejects(() => withFixtureStore({
    shutdown: async () => ({ success: false, errorMsg: "lease still held" }),
  }, async () => {}), /lease still held/);
});

test("fixture and low-level entry points refuse an ordinary checkout before opening gameStore", () => {
  for (const file of ["isolated-fixtures.js", "run-verify.js"]) {
    const env = cleanEnvironment(process.env, os.tmpdir());
    env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
    const result = cp.spawnSync(process.execPath, [path.resolve(__dirname, "../../tools/xeve-port", file)], { env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /verify-isolated\.js/);
    assert.doesNotMatch(result.stdout, /opened .*store/);
  }
});
