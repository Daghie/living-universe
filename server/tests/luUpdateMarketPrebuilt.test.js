"use strict";

// The release's ready-built market program on a folder whose own program is missing or not verified
// for it (1.0 / 1.0.1 -> 1.0.2: the market sources do not change). The writer check is the real one.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, writeFile, snapshot, makeInstall, makePackage, fakeDeps, nextNow, sha } = F;

const repoRoot = path.join(__dirname, "..", "..");
const tool = (name) => require(path.join(repoRoot, "tools", "lu-update", name));
const update = tool("update.js");
const marketProgram = tool("marketProgram.js");
const prebuiltMarket = tool("prebuiltMarket.js");

const skip = process.platform !== "linux" && "the prebuilt market install is built for Linux";
const NATIVE = "externalservices/market-server/target/release/market-server";
const RECEIPT = `${NATIVE}.lu-build.json`;
const MARKET = "externalservices/market-server/";
const CAPABILITY = JSON.stringify({ protocol: 1, ownerRole: "market", commitFence: "sqlite-commit-hook", replacement: "refuse-existing" });
const PROGRAM = `#!/bin/sh\necho '${CAPABILITY}'\n`;
const OLD = "#!/bin/sh\n# the installed program\n" + `echo '${CAPABILITY}'\n`;
const GUARD = "server/src/_secondary/luWriterStartGuard.js";
const WRITER = `"use strict";
const luWriterStartGuard = require("../_secondary/luWriterStartGuard");
${[1, 2, 3].map((n) => `function admit${n}() { luWriterStartGuard.assertLuWriterStartAllowed({}); }`).join("\n")}
`;
const STEP = { "0001-ok.js": `module.exports = { level: 1, description: "verify supported world", check() { return true; }, apply() {} };\n` };

const realCheckDeps = () => ({ ...fakeDeps(), checkWriterBaseline: (r, o) => marketProgram.checkWriterFenceBaseline(r, o) });

function prebuilt(pkg, bytes = PROGRAM) {
  const rel = `prebuilt/market/linux-${process.arch}/market-server`;
  writeFile(pkg, rel, bytes);
  fs.chmodSync(abs(pkg, rel), 0o755);
  const market = [{ platform: "linux", arch: process.arch, sourceDigest: marketProgram.sourceDigest(pkg), binary: rel, sha256: sha(abs(pkg, rel)) }];
  writeFile(pkg, "prebuilt/manifest.json", JSON.stringify({ schema: "lu-prebuilt.v1", release: "261114.1", commit: "c".repeat(40), nodeModules: [], market }));
  return abs(pkg, rel);
}

// An install and a release with equal market sources (unless opts.marketSource).
function setup(t, opts = {}, { ready = true } = {}) {
  const root = makeInstall(t);
  const pkg = makePackage(t, { ...opts, extraFiles: { [GUARD]: fs.readFileSync(path.join(repoRoot, GUARD)), "server/src/gameStore/sqliteStore.js": WRITER } });
  if (!opts.marketSource) {
    for (const input of marketProgram.buildInputs(pkg)) writeFile(root, `${MARKET}${input.path}`, fs.readFileSync(input.abs));
    assert.equal(marketProgram.sourceDigest(root), marketProgram.sourceDigest(pkg), "fixture: equal market sources");
  }
  const binary = ready ? prebuilt(pkg) : null;
  return { root, pkg, binary };
}

function putProgram(root, receipt) {
  writeFile(root, NATIVE, OLD);
  fs.chmodSync(abs(root, NATIVE), 0o755);
  if (receipt) {
    writeFile(root, RECEIPT, JSON.stringify({ schema: "lu.market-build.v1", repo: root, evejsVersion: "261108.1", platform: "linux",
      sourceDigest: marketProgram.sourceDigest(root), binary: abs(root, NATIVE), binarySha256: sha(abs(root, NATIVE)), createdAt: "x", ...receipt }));
  }
}

const KINDS = [
  ["never built", () => {}],
  ["built with plain cargo (no LU record)", (root) => putProgram(root, null)],
  ["folder copied or moved (the record names the old folder)", (root) => putProgram(root, { repo: "/somewhere/else" })],
  ["1.0 record of other market sources", (root) => putProgram(root, { sourceDigest: "A".repeat(64) })],
];

const verified = (root) => marketProgram.checkWriterFenceBaseline(root, { platform: "linux" }).ok;
const market = (root) => [NATIVE, RECEIPT].map((rel) => (fs.existsSync(abs(root, rel)) ? fs.readFileSync(abs(root, rel), "utf8") : null));

async function go(root, pkg, deps = realCheckDeps(), extra = {}) {
  const lines = [], steps = [];
  const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (l) => lines.push(l), onStep: (s) => steps.push(s), ...extra });
  return { done, steps, deps, text: [...lines, ...(done.notices || [])].join("\n") };
}

for (const [kind, prepare] of KINDS) {
  test(`${kind}: the ready-built program is installed and verified, confirm works, undo restores`, { skip }, async (t) => {
    const { root, pkg } = setup(t);
    prepare(root);
    assert.equal(verified(root), false, "fixture: the folder has no verified program");
    const before = market(root);
    const { done, deps, text } = await go(root, pkg);
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    assert.equal(verified(root), true, text);
    assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), PROGRAM);
    assert.doesNotMatch(text, /must be rebuilt|build-market|cargo build/);
    assert.match(text, /ready-built market program from the release is installed for this folder/);
    await F.publishFixtureReady(root);
    const confirmed = await update.confirmUpdate(root, { deps });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed.refusals));
    const undone = await update.undoUpdate(root, { yes: true, deps });
    assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
    assert.deepEqual(market(root), before);
  });

  test(`${kind}, damaged release binary: the update stays, with the build path`, { skip }, async (t) => {
    const { root, pkg, binary } = setup(t);
    prepare(root);
    fs.appendFileSync(binary, "x");
    const before = market(root);
    const { done, text } = await go(root, pkg);
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    assert.deepEqual(market(root), before, "nothing was installed");
    assert.match(text, /not built and verified for it, and the release's ready-built one cannot be used \(.*sha256\). Rebuild it before starting the market: /);
    assert.doesNotMatch(text, /ready-built market program from the release is installed/);
  });
}

test("a verified program is left alone", { skip }, async (t) => {
  const { root, pkg } = setup(t);
  putProgram(root, {});
  assert.equal(verified(root), true, "fixture: verified");
  const before = market(root);
  const { done, steps, text } = await go(root, pkg);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.ok(!steps.includes("market-binary"));
  assert.deepEqual(market(root), before);
  assert.doesNotMatch(text, /market program/i);
});

test("full update with changed market sources and a pending world step installs it too", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true, worldDataLevel: 1, steps: STEP });
  const { done, steps, text } = await go(root, pkg);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.notEqual(done.fast, true);
  assert.ok(steps.includes("market-binary"));
  assert.equal(verified(root), true, text);
  assert.doesNotMatch(text, /must be rebuilt/);
});

test("full update that fails after the market step puts the old program back", { skip }, async (t) => {
  const { root, pkg } = setup(t, { worldDataLevel: 1, steps: STEP });
  putProgram(root, null);
  fs.mkdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds"), { recursive: true });
  const before = market(root);
  const { done } = await go(root, pkg, realCheckDeps(), { onStep: (s) => { if (s === "migrated-world") throw new Error("injected"); } });
  assert.equal(done.ok, false);
  assert.equal(done.refusals[0].code, "UPDATE_FAILED", done.refusals[0].message);
  assert.deepEqual(market(root), before);
  assert.deepEqual(fs.readdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds")), []);
});

test("full update with changed market sources and no ready-built program still says to build", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true, worldDataLevel: 1, steps: STEP }, { ready: false });
  const { done, text } = await go(root, pkg, fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.match((done.notices || []).join("\n"), /The market program must be rebuilt after this update/, text);
});

test("a binary whose hash is wrong is never started", { skip }, async (t) => {
  const { root, pkg, binary } = setup(t);
  const mark = path.join(root, "..", `${path.basename(root)}.started`);
  t.after(() => fs.rmSync(mark, { force: true }));
  fs.writeFileSync(binary, `#!/bin/sh\ntouch "${mark}"\n${PROGRAM.slice(10)}`);
  await go(root, pkg);
  assert.equal(fs.existsSync(mark), false);
});

test("a broken launcher cache gives the full class and a kept update, not a roll back on every try", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true });
  const builds = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds");
  fs.mkdirSync(path.join(builds, marketProgram.sourceDigest(pkg).toLowerCase()), { recursive: true });
  t.after(() => fs.rmSync(marketProgram.linuxRuntimeRoot(root), { recursive: true, force: true }));
  const { done, text } = await go(root, pkg, fakeDeps());
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.notEqual(done.fast, true);
  assert.match(text, /market program must be rebuilt \(the launcher's market-builds folder holds a build .*no build\.json/);
});

// A folder the Linux Setup made: the LU installer's record and the helper, no direct-deploy receipts.
// The fake shape check knows only those receipts, so these rows use the real one.
function setupMade(t, root, helperText) {
  fs.rmSync(abs(root, "_local/living-universe-direct-deploy"), { recursive: true });
  writeFile(root, "_local/lu-install/install.json", JSON.stringify({ schema: "lu.full-install.v1",
    createdAt: "2026-12-01T00:00:00.000Z", sourceCommit: "a".repeat(40), luRelease: "261110.1", bundle: 22,
    evejsVersion: "261108.1" }));
  writeFile(root, ".evejs-linux-tools/evejs-linux-lu-compat.py", helperText);
  t.after(() => fs.rmSync(marketProgram.linuxRuntimeRoot(root), { recursive: true, force: true }));
  const deps = realCheckDeps();
  deps.inventory.detectInstallShape = tool("inventory.js").detectInstallShape;
  return deps;
}

const UNKNOWN_HELPER = "# a helper with neither LU name\n";
const WARNING = /The market may not start until you have run the current Linux Setup \(v1\.24\.2 or newer\) and chosen 'Prepare\/verify runtime compatibility'/;
const builds = (root) => path.join(marketProgram.linuxRuntimeRoot(root), "market-builds");

// The full class reads the folder again after the confirmation, so both classes have a row.
for (const [cls, opts] of [["fast", { marketSource: true }], ["full", { marketSource: true, worldDataLevel: 1, steps: STEP }]]) {
  test(`R2 unknown launcher helper, warning is printed (${cls} update): program installed, record named as before`, { skip }, async (t) => {
    const { root, pkg } = setup(t, opts);
    const deps = setupMade(t, root, UNKNOWN_HELPER);
    // Without a verified program the folder's writer baseline must be adopted, and that is always a full update.
    if (cls === "fast") putProgram(root, {});
    assert.equal(verified(root), cls === "fast", "fixture: the installed program");
    fs.mkdirSync(builds(root), { recursive: true });
    const dry = await go(root, pkg, deps, { dryRun: true });
    const why = dry.done.lines.find((line) => line.startsWith("Update class: "));
    assert.equal(dry.done.ok, true, JSON.stringify(dry.done.refusals));
    assert.match(dry.done.lines.join("\n"), WARNING);
    assert.match(dry.done.warnings.join("\n"), WARNING);
    const { done, steps, text } = await go(root, pkg, deps);
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    assert.equal(done.fast === true, cls === "fast", `fixture: the update class. ${why}`);
    assert.ok(steps.includes("market-binary"), text);
    assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), PROGRAM);
    const record = JSON.parse(fs.readFileSync(path.join(builds(root), marketProgram.sourceDigest(pkg).toLowerCase(), "build.json"), "utf8"));
    assert.deepEqual([record.mode, record.marketProfile], ["stock", "stock-v261108.1-market"]);
    assert.match(done.warnings.join("\n"), WARNING);
    assert.match(done.lines.join("\n"), WARNING);
    assert.match(done.notices.join("\n"), WARNING);
    assert.doesNotMatch(text, /must be rebuilt|cannot be named|you do not need to build it/);
    await F.publishFixtureReady(root);
    const confirmed = await update.confirmUpdate(root, { deps });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed.refusals));
  });
}

// The real shape check stops an X-Patch folder as such; the row passes it on, to reach the market's own answer.
test("R12 X-Patch mark, no cache: said in the plan, update kept", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true });
  fs.rmSync(abs(root, "_local/living-universe-direct-deploy"), { recursive: true });
  writeFile(root, "_local/x-eve-patch/install.json", "{}");
  const deps = realCheckDeps();
  deps.inventory.detectInstallShape = (r) => ({ ...tool("inventory.js").detectInstallShape(r),
    shape: "full-install", adapter: "full-tree", updateAllowed: true, refusal: null });
  const before = market(root);
  const why = /the market program must be rebuilt \(the market build record for this folder cannot be named: the X-Patch/;
  const dry = await go(root, pkg, deps, { dryRun: true });
  assert.equal(dry.done.ok, true, JSON.stringify(dry.done.refusals));
  assert.match(dry.done.lines.join("\n"), why);
  const { done, steps, text } = await go(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.match(text, why);
  assert.ok(!steps.includes("market-binary"));
  assert.deepEqual(market(root), before);
  assert.equal(fs.existsSync(builds(root)), false);
});

test("R13 direct-deploy receipts beside an unknown helper: the direct name, and the warning", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true });
  writeFile(root, "_local/lu-install/install.json", JSON.stringify({ schema: "lu.full-install.v1" }));
  writeFile(root, ".evejs-linux-tools/evejs-linux-lu-compat.py", UNKNOWN_HELPER);
  t.after(() => fs.rmSync(marketProgram.linuxRuntimeRoot(root), { recursive: true, force: true }));
  fs.mkdirSync(builds(root), { recursive: true });
  const { done, text } = await go(root, pkg);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const record = JSON.parse(fs.readFileSync(path.join(builds(root), marketProgram.sourceDigest(pkg).toLowerCase(), "build.json"), "utf8"));
  assert.equal(record.marketProfile, "direct-lu-dev-v261108.1-market");
  assert.match(done.warnings.join("\n"), WARNING);
  assert.match(text, WARNING);
});

const NAME_1_24_1 = `        "marketProfile": f"lu-{stamp['luRelease']}-market",\n`; // v1.24.1, classify_lu_full_install

/** The record the Setup's helper wrote for the installed market sources, under `name`. */
function setupsRecord(root, name) {
  const digest = marketProgram.sourceDigest(root);
  const dir = path.join(builds(root), digest.toLowerCase());
  writeFile(dir, "market-server", PROGRAM);
  fs.chmodSync(path.join(dir, "market-server"), 0o755);
  writeFile(dir, "build.json", JSON.stringify({ schema: "evejs-linux-market-runtime/1", repo: root,
    evejsVersion: "261108.1", mode: "integrated-lu", marketProfile: name, sourceDigest: digest,
    binary: path.join(dir, "market-server"), binarySha256: sha(path.join(dir, "market-server")).toUpperCase() }));
  return path.join(dir, "build.json");
}

test("R9 unchanged market sources on a v1.24.1 folder: the old release's record stays, the plan and the result warn", { skip }, async (t) => {
  const { root, pkg } = setup(t);
  const deps = setupMade(t, root, NAME_1_24_1);
  const file = setupsRecord(root, "lu-261110.1-market");
  const record = fs.readFileSync(file);
  const dry = await go(root, pkg, deps, { dryRun: true });
  assert.equal(dry.done.ok, true, JSON.stringify(dry.done.refusals));
  assert.match(dry.done.lines.join("\n"), WARNING);
  assert.match(dry.done.warnings.join("\n"), WARNING);
  const { done, steps } = await go(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.ok(!steps.includes("market-binary"), "fixture: no market step runs");
  assert.match(done.warnings.join("\n"), WARNING);
  assert.match(done.lines.join("\n"), WARNING);
  assert.deepEqual(fs.readFileSync(file), record);
});

test("R10 new market sources on a v1.24.1 folder: the record gets the new release's name, no warning", { skip }, async (t) => {
  const { root, pkg } = setup(t, { marketSource: true });
  const deps = setupMade(t, root, NAME_1_24_1);
  fs.mkdirSync(builds(root), { recursive: true });
  const { done, text } = await go(root, pkg, deps);
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const record = JSON.parse(fs.readFileSync(path.join(builds(root), marketProgram.sourceDigest(pkg).toLowerCase(), "build.json"), "utf8"));
  assert.equal(record.marketProfile, "lu-261114.1-market");
  assert.doesNotMatch([text, ...done.warnings].join("\n"), WARNING);
});

// The helper's own record, sources unchanged, no LU record beside the program: under the current
// name (v1.24.2 on) and under the release name of a v1.24 / v1.24.1 build.
for (const name of ["lu-full-install-market", "lu-261110.1-market"]) {
  test(`R3 the Setup's own market record (${name}) is left as it is, and confirm works`, { skip }, async (t) => {
    const { root, pkg } = setup(t);
    const deps = setupMade(t, root, `        "marketProfile": "lu-full-install-market",\n`);
    const file = setupsRecord(root, name);
    const record = fs.readFileSync(file);
    const { done, text } = await go(root, pkg, deps);
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    assert.doesNotMatch(text, /mode\/profile differs|must be rebuilt|build-market/);
    assert.doesNotMatch([text, ...done.warnings].join("\n"), WARNING);
    assert.deepEqual(fs.readFileSync(file), record);
    await F.publishFixtureReady(root);
    const confirmed = await update.confirmUpdate(root, { deps });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed.refusals));
  });
}

test("Windows: no ready-built program; the text says what happens", async (t) => {
  const { root, pkg } = setup(t);
  putProgram(root, null);
  const deps = { ...realCheckDeps(), prebuiltMarket: { ...prebuiltMarket,
    matchPrebuiltMarket: (input) => prebuiltMarket.matchPrebuiltMarket({ ...input, platform: "win32" }) },
    checkWriterBaseline: () => ({ ok: true, state: "build-before-serve" }) };
  const { done, text } = await go(root, pkg, deps, { platform: "win32" });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.match(text, /cannot be used \(there is no prebuilt market binary for win32[^)]*\)\. The next server start rebuilds it by itself \(Rust needed, it takes minutes\)\./);
});

// 1.0.2 last row d: the dry run over a folder without a verified market program writes nothing, in the folder or in the
// launcher's build folder beside it, and says what the update will do about the market program.
function everyEntry(root) {
  const out = {};
  const walk = (rel) => {
    const file = path.join(root, rel), st = fs.lstatSync(file, { bigint: true });
    if (st.isDirectory()) {
      out[rel || "."] = `dir ${st.mtimeNs}`;
      for (const name of fs.readdirSync(file).sort()) walk(path.join(rel, name));
    } else out[rel] = `file ${st.size} ${st.mtimeNs} ${sha(file)}`;
  };
  walk("");
  return out;
}

for (const [kind, prepare] of KINDS) {
  test(`${kind}: the dry run leaves the folder byte-identical and shows the market notice`, { skip }, async (t) => {
    for (const damaged of [false, true]) {
      const { root, pkg, binary } = setup(t);
      prepare(root);
      if (damaged) fs.appendFileSync(binary, "x");
      assert.equal(verified(root), false, "fixture: the folder has no verified program");
      const runtime = marketProgram.linuxRuntimeRoot(root);
      const before = everyEntry(root), runtimeBefore = fs.existsSync(runtime);
      const { done, text } = await go(root, pkg, realCheckDeps(), { dryRun: true });
      assert.equal(done.ok, true, JSON.stringify(done.refusals));
      assert.equal(done.dryRun, true);
      assert.deepEqual(everyEntry(root), before, "the folder is byte-identical");
      assert.equal(fs.existsSync(runtime), runtimeBefore, "nothing made in the launcher's folder");
      assert.match((done.notices || []).join("\n"), damaged
        ? /not built and verified for it, and the release's ready-built one cannot be used \(.*sha256\)\. Rebuild it before starting the market: /
        : /The update will install the ready-built market program from the release for this folder; you do not need to build it\./, text);
      assert.doesNotMatch((done.notices || []).join("\n"), /is installed for this folder/, "a dry run installed nothing and must not say it did");
      if (damaged) continue;
      const real = await go(root, pkg);
      assert.equal(real.done.ok, true, JSON.stringify(real.done.refusals));
      assert.match((real.done.notices || []).join("\n"), /The ready-built market program from the release is installed for this folder; you do not need to build it\./, real.text);
      assert.doesNotMatch(real.text, /will install the ready-built/);
    }
  });
}
