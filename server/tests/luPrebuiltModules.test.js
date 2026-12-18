"use strict";

// Piece F of the <= 5 min update framework (DESIGN-update-5min-20261215.md sec 3 row F, sec 2.1,
// sec 2.3 row 13): prebuilt server packages. A release package carries ready-made node_modules
// trees bound to its lockfiles by prebuilt/manifest.json (schema lu-prebuilt.v1, nodeModules
// owned here, market owned by piece G).
//
// Acceptance rows (each red with its named mutant before green):
//   F1 a lockfile sha that differs from the manifest -> refused, the flow falls back to npm ci
//      (mutant: the match skips the lockfile check);
//   F2 a prebuilt set built for another platform/arch/Node ABI -> refused (mutant: the match
//      skips the ABI check; the row runs with a forged ABI);
//   F3 a file whose bytes differ from the manifest after the copy -> refused, the old tree is
//      back by rename (mutant: the verify compares sizes only);
//   F4 an extra or a missing file in the installed tree -> refused (mutant: only the listed
//      files are checked, so the stray extra passes);
//   F5 a crash between the aside and the copy -> the existing recover puts the old tree back
//      byte-equal (mutant: the aside is not journaled, so recover has nothing to move back);
//   F6 undo-update restores the old tree by rename (mutant: the commit receipt carries no
//      modules entries);
//   F7 a manifest that disagrees with the package's prebuilt folder (a listed file missing, an
//      unlisted file present, wrong bytes) -> refused before any write (mutant: the manifest
//      list is trusted and the folder is not walked).
//
// fastUpdate.js (piece A) is not on this branch yet, so every install row runs through the stub
// flow below, which is the piece-A contract the design fixes: match decides, install does the
// aside + copy + verify, the journal is the real state file and the receipt the real program.json,
// so the existing recover and undo-update finish what a crash cuts off.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, abs, writeFile, readText, snapshot, makeInstall, makePackage, fakeDeps, nextNow, sha } = F;

const repoRoot = path.join(__dirname, "..", "..");
const prebuilt = require(path.join(repoRoot, "tools", "lu-update", "prebuiltModules.js"));
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const stateLib = require(path.join(repoRoot, "tools", "lu-update", "state.js"));
const fullTree = require(path.join(repoRoot, "tools", "lu-update", "fullTree.js"));

// The package's prebuilt trees: tiny, but with everything real node_modules has that the
// manifest must describe: nested paths, a dot-file, a binary and an executable mode.
const PREBUILT_TREES = Object.freeze({
  "": {
    "node-forge/lib/index.js": { text: "module.exports = { forge: 1 };\n", mode: 0o644 },
    ".package-lock.json": { text: "{\"lockfileVersion\":3}\n", mode: 0o644 },
    "bin/tool.js": { text: "#!/usr/bin/env node\nconsole.log(\"tool\");\n", mode: 0o755 },
  },
  server: {
    "x/index.js": { text: "module.exports = { x: 2 };\n", mode: 0o644 },
    "x/deep/nested.js": { text: "module.exports = 42;\n", mode: 0o644 },
    "better-sqlite3/build/Release/native.node": { text: "\u0000\u0001native-bytes\u0000\u0002", mode: 0o755 },
  },
});

function prebuiltRel(dir, rel) {
  return `prebuilt/node_modules/${dir}${dir ? "/" : ""}${rel}`;
}

/**
 * Write the package's prebuilt trees + manifest. opts:
 *   platform/arch/nodeAbi  forged values per entry (F2)
 *   lockSha256: { "<dir>": forgedSha }  (F1)
 *   missingListed: { dir, rel }   removes a listed file from the folder (F7)
 *   unlisted: { dir, rel }        adds a folder file the manifest does not list (F7)
 *   tamper: { dir, rel, text }    same length, different bytes than the manifest recorded (F3/F7)
 *   noManifest: true             writes the trees but no manifest
 *   market                       a market entry piece G would have written
 */
function writePrebuilt(t, pkg, opts = {}) {
  const nodeModules = [];
  for (const [dir, files] of Object.entries(PREBUILT_TREES)) {
    const list = [];
    for (const [rel, spec] of Object.entries(files)) {
      writeFile(pkg, prebuiltRel(dir, rel), spec.text);
      fs.chmodSync(abs(pkg, prebuiltRel(dir, rel)), spec.mode);
      list.push({ path: rel, size: Buffer.byteLength(spec.text), sha256: sha(abs(pkg, prebuiltRel(dir, rel))), mode: spec.mode });
    }
    if (opts.tamper && opts.tamper.dir === dir) {
      const target = abs(pkg, prebuiltRel(dir, opts.tamper.rel));
      const original = fs.readFileSync(target, "utf8");
      const flipped = opts.tamper.text !== undefined ? opts.tamper.text : original.replace(/./g, (c) => (c === "a" ? "b" : "a"));
      assert.equal(Buffer.byteLength(flipped), Buffer.byteLength(original), "the tamper must keep the size: only the sha check can catch it");
      fs.writeFileSync(target, flipped);
    }
    if (opts.missingListed && opts.missingListed.dir === dir) fs.rmSync(abs(pkg, prebuiltRel(dir, opts.missingListed.rel)));
    if (opts.unlisted && opts.unlisted.dir === dir) writeFile(pkg, prebuiltRel(dir, opts.unlisted.rel), "never listed\n");
    nodeModules.push({
      dir,
      platform: opts.platform !== undefined && (dir === (opts.platformDir || "server")) ? opts.platform : process.platform,
      arch: opts.arch !== undefined && (dir === (opts.platformDir || "server")) ? opts.arch : process.arch,
      nodeAbi: opts.nodeAbi !== undefined && (dir === (opts.abiDir || "server")) ? opts.nodeAbi : Number(process.versions.modules),
      lockSha256: (opts.lockSha256 && opts.lockSha256[dir]) || sha(abs(pkg, dir ? `${dir}/package-lock.json` : "package-lock.json")),
      files: list,
    });
  }
  if (opts.noManifest) return null;
  const manifest = {
    schema: "lu-prebuilt.v1",
    release: opts.release || "261114.1",
    commit: opts.commit || "c".repeat(40),
    nodeModules,
    market: opts.market || [],
  };
  writeFile(pkg, prebuilt.MANIFEST_REL, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** A package whose server packages changed (dependencyChanged), with its prebuilt set. */
function makePrebuiltPackage(t, opts = {}, prebuiltOpts = {}) {
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, ...(opts.package || {}) });
  writePrebuilt(t, pkg, prebuiltOpts);
  return pkg;
}

/**
 * What fastUpdate.js (piece A) will have at its step 4b, built with the real components: a
 * pinned pre-update backup folder, the program receipt saveProgram writes, and the real
 * applying-phase state file. appendModulesAside journals through the real state.js, so the
 * existing recover/undo read exactly what the real flow leaves behind.
 */
async function beginFastModulesPhase(t, root, deps) {
  const made = await deps.backup.createBackup(root, { kind: "pre-update", pinned: true, prune: false, now: nextNow() });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const backupPath = made.backup.path;
  fs.writeFileSync(path.join(backupPath, "program.json"),
    `${JSON.stringify({ format: 1, createdAt: new Date().toISOString(), files: [], created: [], modules: [], committed: false }, null, 2)}\n`);
  stateLib.writeState(root, {
    op: "update", phase: "applying", startedAt: new Date().toISOString(), installRoot: root,
    backup: made.backup.name, backupPath, created: [], modulesAside: [], dataTouched: [],
  });
  // Exactly piece A's helpers (fastUpdate.js:334-340): writeState merges a patch into the run's
  // state through state.js; updateProgram is update.js's own; track records created files.
  let st = stateLib.readState(root);
  const writeState = (patch) => {
    st = stateLib.writeState(root, { ...(st || {}), ...patch });
  };
  const track = (rel) => {
    if (fs.existsSync(abs(root, rel)) || (st.created || []).includes(rel)) return;
    writeState({ created: [...(st.created || []), rel] });
  };
  // update.js's updateProgram (exported by piece A's branch): merge a patch into program.json.
  const updateProgram = (dir, patch) => {
    const file = path.join(dir, "program.json");
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }, null, 2)}\n`);
    return true;
  };
  return { backupPath, backupName: made.backup.name, writeState, updateProgram, track };
}

/** The commit step of the stub flow: the receipt takes the journal, as update.js's commit does. */
function commitFastModules(root, backupPath, journalOverride) {
  const state = stateLib.readState(root);
  const file = path.join(backupPath, "program.json");
  const program = JSON.parse(fs.readFileSync(file, "utf8"));
  const modules = journalOverride !== undefined ? journalOverride : (state && state.modulesAside) || [];
  fs.writeFileSync(file, `${JSON.stringify({ ...program, modules, committed: true, to: { luRelease: "261114.1" } }, null, 2)}\n`);
  stateLib.clearState(root);
  return modules;
}

/** Piece A's decision + step 4b, call for call as fastUpdate.js makes them (RULING 3; A's
 *  interface header is canonical): fastClass:173-176 matches with { installRoot, packageRoot,
 *  plan, deps }, keeps `match.entry || {}`, reads `match.reason`; step 4b:454 installs with
 *  { installRoot, packageRoot, entry, backupPath, deps, log, writeState, updateProgram, track,
 *  plan } and reads `hook.ok` / `hook.message`. onStep/onFile/simulateCrashAt are F's own test
 *  seams on top of that ctx. */
function stubFastFlow({ root, pkg, deps, phase, onStep, onFile, crashAt, log }) {
  const plan = { dependencyChanged: true, packageRoot: pkg };
  const matched = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: pkg, plan, deps });
  if (!matched || !matched.ok) {
    const npmRoot = deps.runNpmCi({ cwd: root });
    const npmServer = deps.runNpmCi({ cwd: abs(root, "server") });
    return { class: "full", reason: matched.reason, message: matched.message, npm: [npmRoot, npmServer] };
  }
  const classified = { prebuilt: { nodeModules: matched.entry || {} } };
  const installed = prebuilt.installPrebuiltModules({
    installRoot: root, packageRoot: pkg, entry: classified.prebuilt.nodeModules, backupPath: phase.backupPath, deps,
    log: log || (() => {}), writeState: phase.writeState, updateProgram: phase.updateProgram, track: phase.track, plan,
    onStep, onFile, simulateCrashAt: crashAt,
  });
  return { class: "fast", matched, installed };
}

function treeSnapshot(root, rel) {
  const base = abs(root, rel);
  const out = {};
  for (const file of prebuilt.walkFiles(base).files) out[file] = sha(path.join(base, file));
  return out;
}

function runRow(t, prebuiltOpts = {}, flowOpts = {}) {
  return (async () => {
    const root = makeInstall(t);
    const pkg = makePrebuiltPackage(t, {}, prebuiltOpts);
    const deps = fakeDeps();
    const phase = await beginFastModulesPhase(t, root, deps);
    const result = stubFastFlow({ root, pkg, deps, phase, ...flowOpts });
    return { root, pkg, deps, phase, result };
  })();
}

// ---------------------------------------------------------------------------------------------
// The match: everything is refused before any write.

test("a package without a prebuilt manifest, or with a foreign schema, is not prebuilt", (t) => {
  const root = makeInstall(t);
  const noManifest = makePrebuiltPackage(t, {}, { noManifest: true });
  const missed = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: noManifest });
  assert.equal(missed.ok, false);
  assert.equal(missed.code, "PREBUILT_MANIFEST_MISSING");

  const badSchema = makePrebuiltPackage(t, {}, { noManifest: true });
  writeFile(badSchema, prebuilt.MANIFEST_REL, `${JSON.stringify({ schema: "something.else.v9", nodeModules: [] }, null, 2)}\n`);
  const refusedSet = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: badSchema });
  assert.equal(refusedSet.ok, false);
  assert.equal(refusedSet.code, "PREBUILT_MANIFEST_BAD");

  const unknownDir = makePrebuiltPackage(t, {}, { noManifest: true });
  writeFile(unknownDir, prebuilt.MANIFEST_REL,
    `${JSON.stringify({ schema: prebuilt.SCHEMA, nodeModules: [{ dir: "elsewhere", files: [] }] }, null, 2)}\n`);
  const unknown = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: unknownDir });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /unknown node_modules directory/);
});

test("F1: a lockfile the manifest does not name sends the update to the full path with npm ci", async (t) => {
  const forged = "f".repeat(64);
  const { root, deps, phase, result } = await runRow(t, { lockSha256: { "": forged } });
  assert.equal(result.class, "full", "a forged root lock sha must not install a prebuilt tree");
  assert.match(result.reason, /built from a different package-lock\.json/);
  assert.equal(deps.runNpmCi.calls.length, 2, "the full path reinstalls with npm ci in both locations");
  assert.equal(readText(root, "node_modules/marker.txt"), "new modules\n", "npm ci ran, not a prebuilt copy");
  assert.equal(fs.existsSync(abs(root, "server/node_modules/marker.txt")), true, "npm ci ran in server too");
  assert.equal(fs.existsSync(path.join(phase.backupPath, "modules")), false, "nothing was moved aside");
  const state = stateLib.readState(root);
  assert.deepEqual(state.modulesAside, [], "no aside entries were journaled");
});

test("F2: a prebuilt set built for another platform, arch or Node ABI is refused", async (t) => {
  const { root, deps, result } = await runRow(t, { nodeAbi: 999999, platform: "sunos", arch: "riscv64", platformDir: "server", abiDir: "server" });
  assert.equal(result.class, "full");
  assert.match(result.reason, new RegExp(`built for sunos/riscv64 Node ABI 999999, this install is ${process.platform}/${process.arch} Node ABI ${process.versions.modules}`));
  assert.equal(deps.runNpmCi.calls.length, 2);
  assert.equal(readText(root, "node_modules/marker.txt"), "new modules\n", "the full path's npm ci ran instead");
  assert.equal(fs.existsSync(abs(root, "node_modules/node-forge/lib/index.js")), false, "no prebuilt file was copied");
});

// r3: each forged field alone, so each of the three comparisons has its own bite (dropping any one
// clause from the match lets exactly its row install a tree built for another target).
for (const [field, forged, opts] of [
  ["Node ABI", `Node ABI 999999`, { nodeAbi: 999999 }],
  ["platform", `built for sunos/${process.arch}`, { platform: "sunos" }],
  ["arch", `built for ${process.platform}/riscv64`, { arch: "riscv64" }],
]) {
  test(`F2 (r3): a set that differs only in its ${field} is refused and npm ci runs`, async (t) => {
    const { root, deps, phase, result } = await runRow(t, opts);
    assert.equal(result.class, "full", `a forged ${field} alone must not install a prebuilt tree`);
    assert.ok(result.reason.includes(forged), `the reason names the forged ${field}: ${result.reason}`);
    assert.equal(deps.runNpmCi.calls.length, 2);
    assert.equal(fs.existsSync(abs(root, "server/node_modules/x/index.js")), false, "no prebuilt file was copied");
    assert.equal(fs.existsSync(path.join(phase.backupPath, "modules")), false, "nothing was moved aside");
  });
}

test("F7: a manifest that disagrees with the package's prebuilt folder is refused before any write", async (t) => {
  for (const [name, opts, pattern] of [
    ["a listed file is missing", { missingListed: { dir: "server", rel: "x/index.js" } }, /missing the listed file: x\/index\.js/],
    ["an unlisted file is present", { unlisted: { dir: "server", rel: "smuggled.js" } }, /a file the manifest does not list: smuggled\.js/],
    ["a listed file's bytes differ", { tamper: { dir: "server", rel: "x/index.js", text: "module.exports = { x: 9 };\n" } }, /x\/index\.js does not match the manifest/],
  ]) {
    const { root, deps, phase, result } = await runRow(t, opts);
    assert.equal(result.class, "full", name);
    assert.match(result.reason, pattern);
    assert.equal(deps.runNpmCi.calls.length, 2, `${name}: the flow falls back to npm ci`);
    assert.equal(readText(root, "node_modules/marker.txt"), "new modules\n", `${name}: the full path's npm ci ran`);
    assert.equal(fs.existsSync(abs(root, "node_modules/node-forge/lib/index.js")), false, `${name}: no prebuilt file was copied`);
    assert.equal(fs.existsSync(abs(root, "server/node_modules/x/index.js")), false, `${name}: no prebuilt server file was copied`);
    assert.equal(fs.existsSync(path.join(phase.backupPath, "modules")), false, `${name}: nothing was moved aside`);
  }
});

// ---------------------------------------------------------------------------------------------
// The install: aside, copy, verify - and the old tree back on any failure.

test("a matching package installs byte-identical trees, journals the aside and names the backup", async (t) => {
  const lines = [];
  const { root, deps, phase, result } = await runRow(t, {}, { log: (l) => lines.push(l) });
  assert.equal(result.class, "fast");
  assert.equal(result.installed.ok, true, JSON.stringify(result.installed.refusals));
  assert.equal(result.installed.filesTotal, 6, "both fixture trees, every file");
  // What landed is exactly what the manifest describes, byte for byte, mode included.
  for (const [dir, files] of Object.entries(PREBUILT_TREES)) {
    const base = dir ? abs(root, `${dir}/node_modules`) : abs(root, "node_modules");
    const landed = prebuilt.walkFiles(base).files;
    assert.deepEqual(landed, Object.keys(files).sort(), `the ${dir || "root"} tree is exactly the manifest's set`);
    for (const rel of landed) {
      assert.equal(fs.readFileSync(path.join(base, rel), "utf8"), files[rel].text, `${rel} byte-identical`);
      assert.equal(fs.statSync(path.join(base, rel)).mode & 0o777, files[rel].mode, `${rel} keeps its mode`);
    }
  }
  // The old trees wait in the backup, journaled exactly as the full path journals them.
  assert.equal(fs.readFileSync(path.join(phase.backupPath, "modules/root/marker.txt"), "utf8"), "old root modules\n");
  assert.equal(fs.readFileSync(path.join(phase.backupPath, "modules/server/marker.txt"), "utf8"), "old server modules\n");
  const state = stateLib.readState(root);
  assert.deepEqual(state.modulesAside.map((m) => ({ dir: m.dir, created: !!m.created })),
    [{ dir: "", created: false }, { dir: "server", created: false }]);
  assert.equal(deps.runNpmCi.calls.length, 0, "no npm ci on the fast path");
  assert.match(lines.join("\n"), /Server packages from the release: 6 files/);
});

test("F3: a file whose bytes differ after the copy stops the run and the old tree is back", async (t) => {
  const root = makeInstall(t);
  fs.rmSync(abs(root, "server/node_modules"), { recursive: true, force: true }); // covers the created: true journal branch
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const beforeRoot = treeSnapshot(root, "node_modules");
  // Simulate a bad write: the file lands with its size intact but different bytes.
  const onFile = (info) => {
    if (info.dir === "server" && info.path === "x/index.js") {
      const file = abs(root, "server/node_modules/x/index.js");
      const original = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, original.replace("2", "9"));
    }
  };
  const result = stubFastFlow({ root, pkg, deps, phase, onFile });
  assert.equal(result.class, "fast");
  assert.equal(result.installed.ok, false);
  assert.equal(result.installed.refusals[0].code, "PREBUILT_MODULES_VERIFY");
  assert.match(result.installed.refusals[0].message, /x\/index\.js differs from the manifest/);
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot, "the old root tree is back, byte for byte");
  assert.equal(fs.existsSync(abs(root, "server/node_modules")), false, "the created server tree is removed again");
  assert.equal(fs.existsSync(path.join(phase.backupPath, "modules/root")), false, "the aside is gone: it was renamed back");
  // The existing recover finishes this state idempotently.
  const recovered = await update.recover(root, { deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot);
  assert.equal(stateLib.readState(root), null, "recover cleared the run");
});

test("F4: an extra installed file stops the run; so does a missing one", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const beforeRoot = treeSnapshot(root, "node_modules");
  const beforeServer = treeSnapshot(root, "server/node_modules");
  // A stray file lands beside the copied tree, and one copied file disappears: the verify must
  // catch both from the installed disk, not from what it believes it wrote.
  const onFile = (info) => {
    if (info.dir === "server") {
      if (info.path === "x/index.js") fs.writeFileSync(abs(root, "server/node_modules/stray.js"), "not in the manifest\n");
      if (info.path === "x/deep/nested.js") fs.rmSync(abs(root, "server/node_modules/x/deep/nested.js"));
    }
  };
  const result = stubFastFlow({ root, pkg, deps, phase, onFile });
  assert.equal(result.installed.ok, false);
  assert.equal(result.installed.refusals[0].code, "PREBUILT_MODULES_VERIFY");
  const problems = result.installed.refusals[0].details.problems.join("; ");
  assert.match(problems, /an installed file is not in the manifest: stray\.js/, "the extra file is named");
  assert.match(problems, /an installed file is missing: x\/deep\/nested\.js/, "the missing file is named");
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot, "the old root tree is back");
  assert.deepEqual(treeSnapshot(root, "server/node_modules"), beforeServer, "the old server tree is back");
});

// ---------------------------------------------------------------------------------------------
// Crash, recover and undo: the journal is the existing one, so the existing machinery finishes.

test("F5: a crash between the aside and the copy is finished by recover, old trees byte-equal", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const beforeRoot = treeSnapshot(root, "node_modules");
  const beforeServer = treeSnapshot(root, "server/node_modules");
  assert.throws(() => stubFastFlow({
    root, pkg, deps, phase,
    crashAt: (step, info) => step === "node-modules" && info.phase === "aside" && info.dir === "server",
  }), /node-modules/, "the injected crash cuts the run between the aside and the copy");
  const state = stateLib.readState(root);
  assert.deepEqual(state.modulesAside.map((m) => m.dir), ["", "server"], "both asides are journaled");
  assert.equal(fs.existsSync(abs(root, "node_modules")), false, "the old tree is in the aside, not in place");

  const recovered = await update.recover(root, { deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.match(String(recovered.action), /rolled-back/);
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot, "recover put the old root tree back byte-equal");
  assert.deepEqual(treeSnapshot(root, "server/node_modules"), beforeServer, "recover put the old server tree back byte-equal");
  assert.equal(fs.existsSync(path.join(phase.backupPath, "modules/root")), false, "the aside was renamed back, not copied");
  assert.equal(stateLib.readState(root), null, "recover cleared the run");
});

test("F5b: a crash mid-copy is finished by recover the same way", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const beforeRoot = treeSnapshot(root, "node_modules");
  const beforeServer = treeSnapshot(root, "server/node_modules");
  assert.throws(() => stubFastFlow({
    root, pkg, deps, phase,
    crashAt: (step, info) => step === "node-modules" && info.phase === "file" && info.dir === "server" && info.index === 2,
  }), /node-modules/);
  const recovered = await update.recover(root, { deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot);
  assert.deepEqual(treeSnapshot(root, "server/node_modules"), beforeServer);
  assert.equal(fs.readdirSync(abs(root, "node_modules")).includes("x"), false, "the half-installed new tree is gone");
});

test("F6: undo-update restores the old trees by rename after a fast install", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const start = snapshot(root);
  const result = stubFastFlow({ root, pkg, deps, phase });
  assert.equal(result.installed.ok, true, JSON.stringify(result.installed.refusals));
  const journaled = commitFastModules(root, phase.backupPath);
  assert.equal(journaled.length, 2, "the commit receipt carries the aside journal");

  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.equal(readText(root, "node_modules/marker.txt"), "old root modules\n", "the old root tree is back");
  assert.equal(readText(root, "server/node_modules/marker.txt"), "old server modules\n", "the old server tree is back");
  assert.equal(fs.existsSync(path.join(phase.backupPath, "modules/root")), false, "restored by rename: the aside is gone");
  assert.equal(fs.existsSync(path.join(phase.backupPath, "modules/server")), false);
  const after = snapshot(root);
  for (const [k, v] of Object.entries(start)) {
    if (k.startsWith("_backup/")) continue;
    assert.deepEqual(after[k], v, `undo restored ${k}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The plan never installs the package's prebuilt folder (update-policy keepTrees).

test("the plan of a package that carries prebuilt/ installs none of it", (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const plan = fullTree.planUpdate({ installRoot: root, packageRoot: pkg });
  const listed = [...plan.files.map((f) => f.path), ...plan.removed].filter((p) => p.toLowerCase().startsWith("prebuilt/"));
  assert.deepEqual(listed, [], "no prebuilt/ path is applied or removed");
  assert.equal(plan.dependencyChanged, true, "the row's package does change the server packages");
});

// ---------------------------------------------------------------------------------------------
// The release-side builder (RULING R1: the make-prebuilt.js dispatcher, piece G's file, calls
// prebuilt.buildPrebuiltModules and writes the shared manifest; these rows call the builder and
// write the manifest the way the dispatcher is specified to). npm is a stand-in.

function makeSourceRelease(t, pkg) {
  const tree = F.tempDir(t, "lu-prebuilt-source");
  for (const rel of ["package.json", "package-lock.json", "server/package.json", "server/package-lock.json"]) {
    fs.mkdirSync(path.dirname(abs(tree, rel)), { recursive: true });
    fs.copyFileSync(abs(pkg, rel), abs(tree, rel));
  }
  return tree;
}

function standInNpm(t, fail, extras) {
  const calls = [];
  const run = ({ cwd, production }) => {
    calls.push({ cwd, production });
    if (fail) return { ok: false, code: 1, output: "npm ERR! simulated" };
    assert.equal(production, true, "the release build installs production packages only");
    const dir = path.basename(cwd) === "server" ? "server" : "";
    for (const [rel, spec] of Object.entries(PREBUILT_TREES[dir])) {
      const file = path.join(cwd, "node_modules", rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, spec.text);
      fs.chmodSync(file, spec.mode);
    }
    if (extras) extras(cwd, dir);
    return { ok: true, code: 0, output: "" };
  };
  run.calls = calls;
  return run;
}

test("buildPrebuiltModules returns a set the matcher accepts and the installer installs byte-identical", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const source = makeSourceRelease(t, pkg);
  const lines = [];
  const built = await prebuilt.buildPrebuiltModules({ sourceTree: source, outRoot: pkg, runNpmCi: standInNpm(t), log: (l) => lines.push(l) });
  assert.equal(built.ok, true, JSON.stringify(built.refusals));
  assert.equal(built.filesTotal, 6);
  assert.deepEqual(built.nodeModules.map((e) => e.dir).sort(), ["", "server"]);
  for (const entry of built.nodeModules) {
    assert.equal(entry.platform, process.platform);
    assert.equal(entry.nodeAbi, Number(process.versions.modules));
    assert.equal(entry.lockSha256, sha(abs(pkg, entry.dir ? `${entry.dir}/package-lock.json` : "package-lock.json")));
    for (const f of entry.files) assert.match(f.sha256, /^[0-9a-f]{64}$/, "every file is hashed");
  }
  // The dispatcher's manifest write (piece G's file): the documented shape, verbatim.
  writeFile(pkg, prebuilt.MANIFEST_REL, `${JSON.stringify({ schema: prebuilt.SCHEMA, release: "261114.1", commit: "d".repeat(40), nodeModules: built.nodeModules, market: [] }, null, 2)}\n`);
  const matched = prebuilt.matchPrebuiltModules({ installRoot: pkg, packageRoot: pkg });
  assert.equal(matched.ok, true, JSON.stringify(matched));

  // And it installs: the fast flow on a real install fixture.
  const root = makeInstall(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const result = stubFastFlow({ root, pkg, deps, phase });
  assert.equal(result.installed.ok, true, JSON.stringify(result.installed.refusals));
  for (const [dir, files] of Object.entries(PREBUILT_TREES)) {
    const base = dir ? abs(root, `${dir}/node_modules`) : abs(root, "node_modules");
    for (const [rel, spec] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(base, rel), "utf8"), spec.text, `${dir || "root"}/${rel} byte-identical from the built set`);
    }
  }
});

test("buildPrebuiltModules materializes npm's .bin symlinks and refuses a target outside the tree", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const source = makeSourceRelease(t, pkg);
  // Like real npm output: node_modules/.bin/<shim> is a relative symlink to the bin script.
  const withShim = (cwd, dir) => {
    if (dir) return;
    fs.mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
    fs.symlinkSync("../node-forge/lib/index.js", path.join(cwd, "node_modules/.bin/forge-shim"));
  };
  const built = await prebuilt.buildPrebuiltModules({ sourceTree: source, outRoot: pkg, runNpmCi: standInNpm(t, false, withShim) });
  assert.equal(built.ok, true, JSON.stringify(built.refusals));
  const rootEntry = built.nodeModules.find((e) => e.dir === "");
  const shim = rootEntry.files.find((f) => f.path === ".bin/forge-shim");
  assert.ok(shim, "the shim is a listed manifest file");
  const target = PREBUILT_TREES[""]["node-forge/lib/index.js"];
  assert.equal(shim.size, Buffer.byteLength(target.text), "the shim carries its target's size");
  assert.equal(shim.mode, target.mode, "and its target's mode");
  const onDisk = abs(pkg, "prebuilt/node_modules/.bin/forge-shim");
  assert.equal(fs.lstatSync(onDisk).isSymbolicLink(), false, "materialized as a regular file");
  assert.equal(fs.readFileSync(onDisk, "utf8"), target.text, "with the target's bytes");
  assert.equal(shim.sha256, sha(onDisk), "the manifest's sha covers the bytes on disk");
  // The materialized set is exactly what match accepts.
  writeFile(pkg, prebuilt.MANIFEST_REL, `${JSON.stringify({ schema: prebuilt.SCHEMA, release: "261114.1", commit: "d".repeat(40), nodeModules: built.nodeModules, market: [] }, null, 2)}\n`);
  assert.equal(prebuilt.matchPrebuiltModules({ installRoot: pkg, packageRoot: pkg }).ok, true, "the dispatcher's manifest of it verifies");

  // A symlink whose target leaves the tree is refused, nothing shipped.
  const pkg2 = makePackage(t, { deps: { x: "2.0.0" } });
  const source2 = makeSourceRelease(t, pkg2);
  const escaping = (cwd, dir) => {
    if (dir) return;
    fs.mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
    fs.symlinkSync("../../outside.js", path.join(cwd, "node_modules/.bin/runaway"));
  };
  const refusedBuild = await prebuilt.buildPrebuiltModules({ sourceTree: source2, outRoot: pkg2, runNpmCi: standInNpm(t, false, escaping) });
  assert.equal(refusedBuild.ok, false);
  assert.equal(refusedBuild.refusals[0].code, "PREBUILT_SYMLINK_ESCAPE");
  assert.equal(fs.existsSync(abs(pkg2, "prebuilt")), false, "nothing was written into the package");
});

test("buildPrebuiltModules refuses a dirty source tree, an npm failure and a foreign package root", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const source = makeSourceRelease(t, pkg);
  // A dirty git checkout must not become a release's packages.
  const { spawnSync } = require("node:child_process");
  fs.rmSync(path.join(source, ".git"), { recursive: true, force: true });
  const git = (args) => spawnSync("git", ["-c", "user.email=t@example", "-c", "user.name=t", ...args], { cwd: source, encoding: "utf8" });
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["add", "-A"]).status, 0);
  assert.equal(git(["commit", "-q", "-m", "release"]).status, 0);
  writeFile(source, "server/package.json", readText(pkg, "server/package.json").replace("2.0.0", "9.9.9"));
  const dirty = await prebuilt.buildPrebuiltModules({ sourceTree: source, outRoot: pkg, runNpmCi: standInNpm(t) });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.refusals[0].code, "PREBUILT_SOURCE_DIRTY");

  // A failed npm ci writes nothing.
  const clean = makeSourceRelease(t, pkg);
  const failed = await prebuilt.buildPrebuiltModules({ sourceTree: clean, outRoot: pkg, runNpmCi: standInNpm(t, true) });
  assert.equal(failed.ok, false);
  assert.equal(failed.refusals[0].code, "PREBUILT_NPM_FAILED");
  assert.equal(fs.existsSync(abs(pkg, "prebuilt")), false, "nothing was written into the package");

  // A package root whose lockfile is not the release's is refused.
  const foreign = makeSourceRelease(t, pkg);
  writeFile(pkg, "server/package-lock.json", readText(pkg, "server/package-lock.json").replace("2.0.0", "1.0.0"));
  const mismatch = await prebuilt.buildPrebuiltModules({ sourceTree: foreign, outRoot: pkg, runNpmCi: standInNpm(t) });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.refusals[0].code, "PREBUILT_PACKAGE_LOCK_MISMATCH");
  assert.equal(fs.existsSync(abs(pkg, "prebuilt")), false);
});

test("F8 (r2): an aside that cannot be renamed back is reported as not restored and the old tree is never lost", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const asideRoot = path.join(phase.backupPath, "modules/root");
  const onFile = (info) => { // a verify failure sends the run into putBackAside
    if (info.dir === "server" && info.path === "x/index.js") {
      const file = abs(root, "server/node_modules/x/index.js");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("2", "9"));
    }
  };
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(from).startsWith(path.resolve(phase.backupPath, "modules"))) {
      throw Object.assign(new Error("EPERM: operation not permitted (injected)"), { code: "EPERM" });
    }
    return realRename(from, to);
  };
  let result;
  try {
    result = stubFastFlow({ root, pkg, deps, phase, onFile });
  } finally { fs.renameSync = realRename; }
  assert.equal(result.installed.ok, false);
  assert.equal(fs.readFileSync(path.join(asideRoot, "marker.txt"), "utf8"), "old root modules\n", "the old tree is still in the backup, untouched");
  const message = result.installed.refusals[0].message;
  assert.doesNotMatch(message, /were put back/, `the message must not claim a restore that did not happen: ${message}`);
  assert.match(message, /could not be put back|not put back/);
  assert.match(result.installed.refusals[0].next, /recover/i, "the next step names the way back");
});

test("F9 (r2): a journal entry whose aside is already gone leaves the installed tree alone", (t) => {
  const root = makeInstall(t);
  const dest = abs(root, "node_modules");
  const marker = path.join(dest, "marker.txt");
  assert.equal(fs.existsSync(marker), true, "precondition: an installed tree");
  prebuilt.putBackAside([{ dir: "", aside: path.join(root, "no-such-aside"), dest }], root);
  assert.equal(fs.existsSync(marker), true, "no aside, nothing to restore: the tree stays");
});

// ---------------------------------------------------------------------------------------------
// r3 (COORD RULING 3): one interface shape. A's fastUpdate.js (work/fw5-fastclass) is canonical;
// G's make-prebuilt.js (work/fw5-prebuilt-market) calls the builder with releaseRoot.

test("r3 ruling 3: match and install answer in the shape fastUpdate.js reads, and journal through ctx.writeState", async (t) => {
  // A, fastClass: `if (match && match.ok) prebuilt.nodeModules = match.entry || {}`, else reasons
  // use `match.reason`; step 4b: `hook.ok !== true` -> throws `hook.message`.
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const match = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: pkg, plan: { dependencyChanged: true }, deps });
  assert.equal(match.ok, true);
  assert.equal(typeof match.entry, "object");
  assert.ok(match.entry && Object.keys(match.entry).length > 0, "entry carries the matched set so step 4b installs what was matched");
  assert.equal(typeof match.message, "string");
  const lines = [];
  const hook = prebuilt.installPrebuiltModules({
    installRoot: root, packageRoot: pkg, entry: match.entry || {}, backupPath: phase.backupPath, deps,
    log: (l) => lines.push(l), writeState: phase.writeState, updateProgram: phase.updateProgram, track: phase.track, plan: {},
  });
  assert.equal(hook.ok, true, `${hook.message} ${JSON.stringify(hook.refusals)}`);
  assert.equal(typeof hook.message, "string", "a top-level message on success");
  assert.equal(Array.isArray(hook.lines || []), true);
  assert.deepEqual(stateLib.readState(root).modulesAside.map((m) => m.dir), ["", "server"], "the aside journal went through ctx.writeState");
  assert.match(lines.join("\n"), /Server packages from the release/);

  // A refused install still answers with a top-level message (A throws `...failed: ${hook.message}`).
  const root2 = makeInstall(t);
  const phase2 = await beginFastModulesPhase(t, root2, deps);
  const noEntry = prebuilt.installPrebuiltModules({ installRoot: root2, packageRoot: pkg, entry: {}, backupPath: phase2.backupPath, deps,
    log: () => {}, writeState: phase2.writeState, updateProgram: phase2.updateProgram, track: phase2.track, plan: {},
    simulateCrashAt: null, onFile: (info) => {
      if (info.dir === "server" && info.path === "x/index.js") {
        const file = abs(root2, "server/node_modules/x/index.js");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("2", "9"));
      }
    } });
  assert.equal(noEntry.ok, false);
  assert.equal(typeof noEntry.message, "string");
  assert.match(noEntry.message, /differs from the manifest/);

  // A failed match: ok false with `reason` (A) and `message` (the ruling's field), both text.
  const bad = makePrebuiltPackage(t, {}, { noManifest: true });
  const miss = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: bad, plan: {}, deps });
  assert.equal(miss.ok, false);
  assert.equal(typeof miss.reason, "string");
  assert.equal(miss.message, miss.reason);
});

test("r3 ruling 3: the builder takes G's make-prebuilt.js call (releaseRoot, platform, arch, onOutput) and answers with a message", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const release = pkg;
  const source = makeSourceRelease(t, pkg);
  const lines = [];
  // make-prebuilt.js -> buildPrebuiltModules({ sourceTree, releaseRoot, outRoot, platform, arch, ...io });
  // (fw5 join j5: npm ci runs in the clean source checkout, the package folder only receives the
  // prebuilt tree); runNpmCi is F's seam (the dispatcher leaves it to the real npm).
  const built = await prebuilt.buildPrebuiltModules({ sourceTree: source, releaseRoot: release, outRoot: release, platform: process.platform, arch: process.arch,
    log: (l) => lines.push(l), onOutput: () => {}, runNpmCi: standInNpm(t) });
  assert.equal(built.ok, true, JSON.stringify(built.refusals));
  assert.equal(typeof built.message, "string");
  assert.equal(Array.isArray(built.nodeModules), true);
  assert.deepEqual(built.nodeModules.map((e) => e.dir).sort(), ["", "server"]);
  assert.equal(fs.existsSync(abs(release, "prebuilt/node_modules/server/x/index.js")), true, "the tree went into the release folder");

  // The dispatcher's failure branch prints `result.message`: every refusal carries one.
  const release2 = makePackage(t, { deps: { x: "2.0.0" } });
  const source2 = makeSourceRelease(t, release2);
  const wrongTarget = await prebuilt.buildPrebuiltModules({ sourceTree: source2, releaseRoot: release2, outRoot: release2, platform: "sunos", arch: process.arch,
    log: () => {}, onOutput: () => {}, runNpmCi: standInNpm(t) });
  assert.equal(wrongTarget.ok, false);
  assert.equal(typeof wrongTarget.message, "string");
  assert.match(wrongTarget.message, /sunos/);
  assert.equal(fs.existsSync(abs(release2, "prebuilt")), false, "nothing written for a target this machine cannot build");
  const failed = await prebuilt.buildPrebuiltModules({ sourceTree: source2, releaseRoot: release2, outRoot: release2, platform: process.platform, arch: process.arch,
    log: () => {}, onOutput: () => {}, runNpmCi: standInNpm(t, true) });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /npm ci failed/);
});

// ---------------------------------------------------------------------------------------------
// r3: the other guards, each with a fixture that makes its own check the only thing in the way.

test("r3: the .bin symlink guard refuses a REAL file outside the node_modules tree (relative and absolute)", async (t) => {
  for (const [name, makeTarget] of [
    ["relative", (cwd) => "../../outside.js"],
    ["absolute", (cwd) => path.join(cwd, "outside.js")],
  ]) {
    const pkg = makePackage(t, { deps: { x: "2.0.0" } });
    const source = makeSourceRelease(t, pkg);
    // The outside target is a real, readable file next to node_modules: only the inside-tree
    // check can refuse it (a missing target is refused by a different check).
    fs.writeFileSync(abs(source, "outside.js"), "SECRET outside the tree\n");
    const escaping = (cwd, dir) => {
      if (dir) return;
      fs.mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
      fs.symlinkSync(makeTarget(cwd), path.join(cwd, "node_modules/.bin/runaway"));
    };
    assert.equal(fs.existsSync(abs(source, "outside.js")), true, "the fixture's outside file exists");
    const refusedBuild = await prebuilt.buildPrebuiltModules({ sourceTree: source, outRoot: pkg, runNpmCi: standInNpm(t, false, escaping) });
    assert.equal(refusedBuild.ok, false, `${name}: a symlink to an existing outside file is refused`);
    assert.equal(refusedBuild.refusals[0].code, "PREBUILT_SYMLINK_ESCAPE");
    assert.equal(fs.existsSync(abs(pkg, "prebuilt")), false, `${name}: nothing was written into the package`);
  }
});

test("r3: a manifest path with '..' or an absolute path is refused before any write, and nothing lands outside", async (t) => {
  for (const [name, relFor] of [
    ["dot-dot", () => "../../../outside.js"],
    ["absolute", (pkg) => path.join(pkg, "outside.js")],
  ]) {
    const root = makeInstall(t);
    const pkg = makePrebuiltPackage(t);
    // A real file the forged path points at, with the right bytes/sha/mode: without the path guard
    // every other check (exists, size, sha, mode, no unlisted file in the folder) would pass.
    fs.writeFileSync(abs(pkg, "outside.js"), "outside the prebuilt folder\n");
    fs.chmodSync(abs(pkg, "outside.js"), 0o644);
    const manifest = JSON.parse(readText(pkg, prebuilt.MANIFEST_REL));
    const server = manifest.nodeModules.find((e) => e.dir === "server");
    server.files.push({ path: relFor(pkg), size: Buffer.byteLength("outside the prebuilt folder\n"), sha256: sha(abs(pkg, "outside.js")), mode: 0o644 });
    writeFile(pkg, prebuilt.MANIFEST_REL, `${JSON.stringify(manifest, null, 2)}\n`);
    const deps = fakeDeps();
    const phase = await beginFastModulesPhase(t, root, deps);
    const before = snapshot(root);
    const match = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: pkg });
    assert.equal(match.ok, false, `${name}: the manifest is refused`);
    assert.match(match.reason, /unsafe path/);
    const hook = prebuilt.installPrebuiltModules({ installRoot: root, packageRoot: pkg, entry: {}, backupPath: phase.backupPath, deps,
      log: () => {}, writeState: phase.writeState, updateProgram: phase.updateProgram, track: phase.track, plan: {} });
    assert.equal(hook.ok, false);
    assert.deepEqual(snapshot(root), before, `${name}: the install was not touched`);
    assert.equal(fs.existsSync(path.join(root, "..", "outside.js")), false, `${name}: nothing was written beside the install`);
  }
});

test("r3: a symlink inside the package's prebuilt folder is refused before any write", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  fs.symlinkSync(abs(pkg, prebuiltRel("server", "x/index.js")), abs(pkg, prebuiltRel("server", "link.js")));
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const before = snapshot(root);
  const match = prebuilt.matchPrebuiltModules({ installRoot: root, packageRoot: pkg });
  assert.equal(match.ok, false);
  assert.match(match.reason, /contains a symlink: link\.js/);
  const hook = prebuilt.installPrebuiltModules({ installRoot: root, packageRoot: pkg, entry: {}, backupPath: phase.backupPath, deps,
    log: () => {}, writeState: phase.writeState, updateProgram: phase.updateProgram, track: phase.track, plan: {} });
  assert.equal(hook.ok, false);
  assert.deepEqual(snapshot(root), before, "the old trees stay in place; nothing moved aside");
  assert.equal(stateLib.readState(root).modulesAside.length, 0, "no aside was journaled");
});

test("r3: a file that lands with a different mode than the manifest lists stops the run and the old tree is back", async (t) => {
  const root = makeInstall(t);
  const pkg = makePrebuiltPackage(t);
  const deps = fakeDeps();
  const phase = await beginFastModulesPhase(t, root, deps);
  const beforeRoot = treeSnapshot(root, "node_modules");
  const onFile = (info) => { // bytes and size are right; only the mode is wrong
    if (info.dir === "server" && info.path === "x/index.js") fs.chmodSync(abs(root, "server/node_modules/x/index.js"), 0o600);
  };
  const result = stubFastFlow({ root, pkg, deps, phase, onFile });
  assert.equal(result.installed.ok, false);
  assert.equal(result.installed.refusals[0].code, "PREBUILT_MODULES_VERIFY");
  assert.match(result.installed.refusals[0].message, /the installed x\/index\.js has a different mode than the manifest/);
  assert.deepEqual(treeSnapshot(root, "node_modules"), beforeRoot, "the old root tree is back");
});
