"use strict";

// fw5 JOIN rows (combined branch work/fw5-combined): the seven accepted pieces called through
// their REAL modules, with no stand-in for F, G, C or B.
//   J1  one fast update whose release changes server packages AND the market binary swaps both
//       (real F + real G through A's flow); the state file records G's digest dir BEFORE the
//       copy; undo-update puts both back byte-equal (real C undo calling G's undo).
//   J4  piece B reads piece A's real lineage: an inode above 2^53 is compared exactly (a
//       Number() compare would call two different inodes equal).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, writeFile, snapshot, makeInstall, makePackage, fakeDeps, nextNow, sha } = F;

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const marketProgram = require(path.join(repoRoot, "tools", "lu-update", "marketProgram.js"));
const prebuiltModules = require(path.join(repoRoot, "tools", "lu-update", "prebuiltModules.js"));
const worldReadiness = require(path.join(repoRoot, "tools", "lu-update", "worldReadiness.js"));
const firstStart = require(path.join(repoRoot, "tools", "lu-update", "firstStart.js"));
const fastUpdate = require(path.join(repoRoot, "tools", "lu-update", "fastUpdate.js"));

const NATIVE = "externalservices/market-server/target/release/market-server";
const NATIVE_RECEIPT = `${NATIVE}.lu-build.json`;

const TREES = {
  "": { "node-forge/lib/index.js": "module.exports = { forge: 1 };\n", ".package-lock.json": "{\"lockfileVersion\":3}\n" },
  server: { "x/index.js": "module.exports = { x: 2 };\n", "x/deep/nested.js": "module.exports = 42;\n" },
};
const CAPABILITY = JSON.stringify({ protocol: 1, ownerRole: "market", commitFence: "sqlite-commit-hook", replacement: "refuse-existing" });

// A release that changes server packages and market sources, carrying F's and G's prebuilt set
// in the one manifest make-prebuilt.js writes. The "binary" is a real executable that answers
// the writer-fence capability probe, so G's real probe runs unstubbed.
function combinedRelease(t) {
  const pkg = makePackage(t, { deps: { x: "2.0.0" }, marketSource: true });
  const nodeModules = [];
  for (const [dir, files] of Object.entries(TREES)) {
    const list = [];
    for (const [rel, text] of Object.entries(files)) {
      const p = `prebuilt/node_modules/${dir}${dir ? "/" : ""}${rel}`;
      writeFile(pkg, p, text);
      list.push({ path: rel, size: Buffer.byteLength(text), sha256: sha(abs(pkg, p)), mode: 0o644 });
    }
    nodeModules.push({ dir, platform: process.platform, arch: process.arch, nodeAbi: Number(process.versions.modules),
      lockSha256: sha(abs(pkg, dir ? `${dir}/package-lock.json` : "package-lock.json")), files: list });
  }
  const binaryRel = `prebuilt/market/linux-${process.arch}/market-server`;
  writeFile(pkg, binaryRel, `#!/bin/sh\necho '${CAPABILITY}'\n`);
  fs.chmodSync(abs(pkg, binaryRel), 0o755);
  const market = [{ platform: "linux", arch: process.arch, sourceDigest: marketProgram.sourceDigest(pkg), binary: binaryRel, sha256: sha(abs(pkg, binaryRel)) }];
  writeFile(pkg, "prebuilt/manifest.json", `${JSON.stringify({ schema: "lu-prebuilt.v1", release: "261114.1", commit: "c".repeat(40), nodeModules, market }, null, 2)}\n`);
  return { pkg, digest: market[0].sourceDigest };
}

const withoutBackup = (snap) => { const copy = { ...snap }; delete copy._backup; return copy; };

test("J1: one fast update with changed server packages AND a changed market binary swaps both through the real F and G; undo puts both back byte-equal", { skip: process.platform !== "linux" && "G's prebuilt install is built for Linux" }, async (t) => {
  const root = makeInstall(t);
  writeFile(root, NATIVE, "OLD-ELF\n");
  writeFile(root, NATIVE_RECEIPT, `${JSON.stringify({ schema: "lu.market-build.v1", repo: root, stale: true }, null, 2)}\n`);
  fs.mkdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds"), { recursive: true });
  const { pkg, digest } = combinedRelease(t);
  const start = withoutBackup(snapshot(root));

  const deps = fakeDeps();
  const seen = { dirAtRecord: null, record: null, steps: [] };
  const realWrite = deps.state.writeState;
  deps.state = { ...deps.state, writeState: (r, patch) => {
    if (patch.prebuiltMarket && !seen.record) { seen.record = patch.prebuiltMarket; seen.dirAtRecord = fs.existsSync(patch.prebuiltMarket.dir); }
    return realWrite(r, patch);
  } };
  const lines = [];
  const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (l) => lines.push(l), onStep: (s) => seen.steps.push(s) });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(done.fast, true, `class lines:\n${lines.join("\n")}`);
  assert.ok(lines.some((l) => l === "Update class: fast (no world or market change; server packages from the release; market program from the release)"), lines.join("\n"));
  assert.equal(deps.runNpmCi.calls.length, 0, "no npm ci");
  assert.ok(![...lines, ...done.notices].some((l) => /market program must be rebuilt/i.test(l)), `no rebuild advice after a prebuilt install:\n${lines.join("\n")}`);
  // both swapped
  assert.equal(fs.readFileSync(abs(root, "node_modules/node-forge/lib/index.js"), "utf8"), TREES[""]["node-forge/lib/index.js"]);
  assert.equal(fs.readFileSync(abs(root, "server/node_modules/x/index.js"), "utf8"), TREES.server["x/index.js"]);
  assert.equal(fs.existsSync(abs(root, "node_modules/marker.txt")), false, "the old root tree is gone from the install");
  assert.notEqual(fs.readFileSync(abs(root, NATIVE), "utf8"), "OLD-ELF\n", "the market binary was swapped");
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "linux" }).state, "current");
  // the state file recorded G's digest dir before the dir existed
  assert.ok(seen.record, "G's prebuiltMarket record reached the run state file");
  assert.equal(seen.record.digest.toLowerCase(), digest.toLowerCase());
  assert.equal(seen.dirAtRecord, false, "the record was written BEFORE the digest dir was created");
  const program = JSON.parse(fs.readFileSync(path.join(done.backup.path, "program.json"), "utf8"));
  assert.ok(program.prebuiltMarket && program.prebuiltMarket.digest.toLowerCase() === digest.toLowerCase(), "the backup's program part carries the record for undo");
  assert.ok(program.modules.length >= 1, "F's aside is in the program part");
  assert.equal(fs.existsSync(seen.record.dir), true, "the created digest build exists after the update");

  // real undo (C) calls G's undo and F's rename-back
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(withoutBackup(snapshot(root)), start, "program, data, node_modules and the market binary equal the start");
  assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), "OLD-ELF\n");
  assert.equal(fs.existsSync(seen.record.dir), false, "undo removed the digest build this update created");
});

test("J1b: a market binary whose bytes differ from the manifest stops the fast update through the real G; everything is put back", { skip: process.platform !== "linux" && "G's prebuilt install is built for Linux" }, async (t) => {
  const root = makeInstall(t);
  writeFile(root, NATIVE, "OLD-ELF\n");
  writeFile(root, NATIVE_RECEIPT, `${JSON.stringify({ schema: "lu.market-build.v1", repo: root, stale: true }, null, 2)}\n`);
  fs.mkdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds"), { recursive: true });
  const { pkg } = combinedRelease(t);
  const binary = abs(pkg, `prebuilt/market/linux-${process.arch}/market-server`);
  const original = fs.readFileSync(binary, "utf8");
  fs.writeFileSync(binary, original.replace("echo", "ecHo")); // same length, other bytes
  const before = snapshot(root);
  const deps = fakeDeps();
  const lines = [];
  const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (l) => lines.push(l) });
  // Either the class check turns the damaged set down (full class, the operator's rebuild path) or
  // the install refuses it and everything is put back; the damaged binary is never installed.
  assert.notEqual(done.fast, true, "a damaged prebuilt binary never gives a fast update");
  if (done.ok) {
    assert.ok(lines.some((l) => /Update class: full, because .*market program must be rebuilt/.test(l)), lines.join("\n"));
  } else {
    assert.deepEqual(snapshot(root), before, "program files, node_modules and the old market binary are back byte-equal");
    assert.equal(deps.state.readState(root), null, "the run's state file is cleared");
  }
  assert.notEqual(fs.readFileSync(abs(root, NATIVE), "utf8"), fs.readFileSync(binary, "utf8"), "the damaged binary is not the installed one");
  assert.equal(fs.readdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds")).length, 0, "no digest build was created");
});

// 1.0.2: the release ships a prebuilt binary to players whose system may not be able to start it.
for (const [id, what, bytes] of [
  ["J1d", "needs a newer C library", "#!/bin/sh\necho 'version GLIBC_2.99 not found' >&2\nexit 1\n"],
  ["J1e", "is built for another processor", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0xb7, 0])],
]) {
  test(`${id}: an intact prebuilt market binary that ${what} gives the full class with a clear text, not a failed update`, { skip: process.platform !== "linux" && "G's prebuilt install is built for Linux" }, async (t) => {
    const root = makeInstall(t);
    writeFile(root, NATIVE, "OLD-ELF\n");
    fs.mkdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds"), { recursive: true });
    const { pkg } = combinedRelease(t);
    const rel = `prebuilt/market/linux-${process.arch}/market-server`;
    fs.writeFileSync(abs(pkg, rel), bytes);
    const manifestFile = abs(pkg, "prebuilt/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    manifest.market[0].sha256 = sha(abs(pkg, rel)); // the release is intact; only this system cannot run it
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const deps = fakeDeps();
    const lines = [];
    const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (l) => lines.push(l) });
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    assert.notEqual(done.fast, true);
    assert.ok(lines.some((l) => /^Update class: full, because .*market program must be rebuilt \(the release's prebuilt market program does not start on this system/.test(l)), lines.join("\n"));
    assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), "OLD-ELF\n", "the installed program is left for the local build");
    assert.equal(fs.readdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds")).length, 0, "no digest build was created");
  });
}

// The 1.0 / 1.0.1 -> 1.0.2 shape: the market sources do not change, so no market program is built or swapped.
test("J1f: an update whose market sources equal the installed ones builds nothing and leaves the installed program alone", { skip: process.platform !== "linux" && "G's prebuilt install is built for Linux" }, async (t) => {
  const root = makeInstall(t);
  writeFile(root, "config/lu-version.json", JSON.stringify({ format: 1, luRelease: "261110.1", bundle: 31, commit: "a".repeat(40), evejsVersion: "261108.1", worldDataLevel: 0 }));
  const { pkg } = combinedRelease(t);
  for (const input of marketProgram.buildInputs(pkg)) writeFile(root, `externalservices/market-server/${input.path}`, fs.readFileSync(input.abs));
  // A program built in this folder, with its record: the real writer check accepts it.
  const program = `#!/bin/sh\n# installed\necho '${CAPABILITY}'\n`;
  writeFile(root, NATIVE, program);
  fs.chmodSync(abs(root, NATIVE), 0o755);
  writeFile(root, NATIVE_RECEIPT, JSON.stringify({ schema: "lu.market-build.v1", repo: root, evejsVersion: "261108.1", platform: "linux",
    sourceDigest: marketProgram.sourceDigest(root), binary: abs(root, NATIVE), binarySha256: sha(abs(root, NATIVE)), createdAt: "x" }));
  const deps = { ...fakeDeps(), checkWriterBaseline: (r, o) => marketProgram.checkWriterFenceBaseline(r, o) };
  assert.equal(marketProgram.checkWriterFenceBaseline(root, { platform: "linux" }).ok, true, "fixture: verified");
  let builds = 0;
  deps.buildNativeMarket = () => { builds += 1; return { ok: false }; };
  const lines = [];
  const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), log: (l) => lines.push(l) });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.equal(done.fast, true, lines.join("\n"));
  assert.equal(builds, 0, "no market build");
  assert.ok(!lines.some((l) => /must be rebuilt/.test(l)), lines.join("\n"));
  assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), program);
});

test("J1c (fw5 r2): a red after the market swap puts the program back AND removes the digest build this run created", { skip: process.platform !== "linux" && "G's prebuilt install is built for Linux" }, async (t) => {
  const root = makeInstall(t);
  writeFile(root, NATIVE, "OLD-ELF\n");
  writeFile(root, NATIVE_RECEIPT, `${JSON.stringify({ schema: "lu.market-build.v1", repo: root, stale: true }, null, 2)}\n`);
  const builds = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds");
  fs.mkdirSync(builds, { recursive: true });
  const { pkg } = combinedRelease(t);
  const before = snapshot(root);
  const deps = fakeDeps();
  const seen = { dir: null, swapped: false };
  const realWrite = deps.state.writeState;
  deps.state = { ...deps.state, writeState: (r, patch) => {
    if (patch.prebuiltMarket && !seen.dir) seen.dir = patch.prebuiltMarket.dir;
    return realWrite(r, patch);
  } };
  const done = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(),
    onStep: (step) => {
      if (step === "verify") {
        seen.swapped = fs.existsSync(seen.dir || "") && fs.readFileSync(abs(root, NATIVE), "utf8") !== "OLD-ELF\n";
        throw new Error("late red after the market swap");
      }
    } });
  assert.equal(seen.swapped, true, "precondition: the market swap and its digest build existed when the red hit");
  assert.equal(done.ok, false, "the update failed");
  assert.equal(done.refusals[0].code, "UPDATE_FAILED", JSON.stringify(done.refusals));
  assert.equal(fs.readFileSync(abs(root, NATIVE), "utf8"), "OLD-ELF\n", "the old market binary is back");
  assert.equal(fs.existsSync(seen.dir), false, "the digest build of the failed run is gone");
  assert.deepEqual(fs.readdirSync(builds), [], "no market-builds/<digest> orphan");
  assert.equal(deps.state.readState(root), null, "the run's state file is cleared");
  assert.deepEqual(withoutBackup(snapshot(root)), withoutBackup(before), "program files, node_modules and the market binary equal the start");
});

// ---------------------------------------------------------------------------------------------
// J4: piece B reads piece A's real lineage.
const BIG = "9007199254740993"; // 2^53 + 1: not representable as a Number
const NEIGHBOUR = "9007199254740992"; // 2^53: Number(BIG) === Number(NEIGHBOUR)

function worldLineageFromA(world, stat) {
  // A's own lineageOf over a snapshot manifest entry built with A's own hotBackup.sourceStat shape.
  const entry = { type: "file", path: "_local/gameStore/gamestore.sqlite", sha256: sha(world), sidecars: [], sourceStat: stat };
  return fastUpdate.lineageOf({ entries: [entry] }, "_local/gameStore/gamestore.sqlite");
}

function withBigStat(file, ino, fn) {
  const real = fs.statSync;
  fs.statSync = function patched(p, opts) {
    const st = real.call(this, p, opts);
    if (path.resolve(String(p)) === path.resolve(file) && opts && opts.bigint) {
      return new Proxy(st, { get: (target, key) => (key === "ino" ? BigInt(ino) : target[key]) });
    }
    return st;
  };
  try { return fn(); } finally { fs.statSync = real; }
}

test("J4: B accepts A's lineage for an inode above 2^53 on stat, and refuses a neighbouring inode (no Number compare)", (t) => {
  const root = makeInstall(t);
  const world = abs(root, "_local/gameStore/gamestore.sqlite");
  const hotBackup = require(path.join(repoRoot, "tools", "lu-update", "hotBackup.js"));
  const real = hotBackup.sourceStat(world);
  const stat = { ...real, ino: BIG };
  const lineage = worldLineageFromA(world, stat);
  assert.equal(typeof lineage.world.ino, "string");
  worldReadiness.validateLineage(lineage); // B's validator takes A's shape unchanged
  // The same mtime/ctime/size as the file really has; only the inode is the big one.
  const ok = withBigStat(world, BIG, () => firstStart.checkWorldLineage(root, { worldPath: world, lineage }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.verified, "stat", "equal stat is trusted without a re-hash");
  // A different file whose inode is 2^53 (same Number) and whose bytes differ from the lineage.
  const wrong = { ...lineage, world: { ...lineage.world, sha256: "0".repeat(64) } };
  const refused = withBigStat(world, NEIGHBOUR, () => firstStart.checkWorldLineage(root, { worldPath: world, lineage: wrong }));
  assert.equal(refused.ok, false, "a different inode with other bytes is refused, not taken for equal");
  assert.equal(refused.code, "WORLD_CHANGED_SINCE_UPDATE");
});

// ---------------------------------------------------------------------------------------------
// J5: F's release packaging. npm ci runs in a CLEAN checkout, never inside the release folder, so
// the package carries prebuilt/node_modules and no node_modules of its own.
const makePrebuilt = require(path.join(repoRoot, "tools", "lu-update", "make-prebuilt.js"));

function sourceCheckout(t, pkg) {
  const tree = F.tempDir(t, "lu-j5-source");
  for (const rel of ["package.json", "package-lock.json", "server/package.json", "server/package-lock.json"]) {
    fs.mkdirSync(path.dirname(abs(tree, rel)), { recursive: true });
    fs.copyFileSync(abs(pkg, rel), abs(tree, rel));
  }
  return tree;
}

function standInNpm(calls) {
  return ({ cwd, production }) => {
    calls.push(cwd);
    assert.equal(production, true);
    const dir = path.basename(cwd) === "server" ? "server" : "";
    for (const [rel, text] of Object.entries(TREES[dir])) {
      const file = path.join(cwd, "node_modules", rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return { ok: true, code: 0, output: "" };
  };
}

const quiet = async (fn) => {
  const out = process.stdout.write, err = process.stderr.write, exitCode = process.exitCode;
  process.stdout.write = () => true; process.stderr.write = () => true;
  try { return await fn(); } finally { process.stdout.write = out; process.stderr.write = err; process.exitCode = exitCode; } // make-prebuilt's fail() sets exitCode
};

test("J5: make-prebuilt builds node_modules in a clean source checkout; the package folder carries only prebuilt/", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const source = sourceCheckout(t, pkg);
  const calls = [];
  const code = await quiet(() => makePrebuilt.main(["--release", pkg, "--source", source, "--only", "nodeModules"], { runNpmCi: standInNpm(calls) }));
  assert.equal(code, 0);
  assert.deepEqual(calls.map((c) => path.resolve(c)).sort(), [path.resolve(source), path.join(path.resolve(source), "server")].sort(), "npm ci ran in the source checkout");
  assert.equal(fs.existsSync(abs(pkg, "node_modules")), false, "the package has no root node_modules");
  assert.equal(fs.existsSync(abs(pkg, "server/node_modules")), false, "the package has no server/node_modules");
  assert.equal(fs.existsSync(abs(source, "node_modules/node-forge/lib/index.js")), true, "the checkout holds the installed tree");
  const manifest = JSON.parse(fs.readFileSync(abs(pkg, "prebuilt/manifest.json"), "utf8"));
  assert.deepEqual(manifest.nodeModules.map((e) => e.dir).sort(), ["", "server"]);
  assert.equal(fs.readFileSync(abs(pkg, "prebuilt/node_modules/server/x/index.js"), "utf8"), TREES.server["x/index.js"]);
});

test("J5b: the nodeModules step without --source is refused before anything is written, and npm never runs in the release folder", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const calls = [];
  const code = await quiet(() => makePrebuilt.main(["--release", pkg, "--only", "nodeModules"], { runNpmCi: standInNpm(calls) }));
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(abs(pkg, "prebuilt")), false);
  assert.equal(fs.existsSync(abs(pkg, "node_modules")), false);
});

test("J5c: the builder refuses a source tree that is the package folder itself", async (t) => {
  const pkg = makePackage(t, { deps: { x: "2.0.0" } });
  const calls = [];
  const built = await prebuiltModules.buildPrebuiltModules({ sourceTree: pkg, outRoot: pkg, runNpmCi: standInNpm(calls) });
  assert.equal(built.ok, false);
  assert.match(built.message, /package folder itself/);
  assert.equal(calls.length, 0, "npm ci never ran");
  assert.equal(fs.existsSync(abs(pkg, "node_modules")), false);
  assert.equal(fs.existsSync(abs(pkg, "prebuilt")), false);
});

// ---------------------------------------------------------------------------------------------
// J6: hot-apply folded into `update --require-fast` (design sec 2.5).
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));

function cliIo() {
  const lines = [], errs = [];
  return { lines, errs, io: { out: (l) => lines.push(l), err: (l) => errs.push(l), stdin: process.stdin, stdout: process.stdout } };
}

test("J6: update --require-fast refuses a full-class update with nothing changed, and runs a fast one", async (t) => {
  const root = makeInstall(t);
  const before = snapshot(root);
  const refused = cliIo();
  const full = makePackage(t, { marketSource: true }); // market sources change, no prebuilt binary -> full class
  assert.equal(await updateCli.run(["update", full, "--install", root, "--require-fast", "--yes"], { deps: fakeDeps(), io: refused.io }), 2, refused.errs.join("\n"));
  assert.match(refused.errs.join("\n"), /--require-fast: this update is not a fast-class update/);
  assert.deepEqual(snapshot(root), before, "nothing was changed");
  assert.equal(fs.existsSync(abs(root, "_backup")) && fs.readdirSync(abs(root, "_backup")).length > 0 && fs.existsSync(abs(root, "_backup/lu-data")) && fs.readdirSync(abs(root, "_backup/lu-data")).some((n) => /pre-update/.test(n)), false, "no backup was started");

  const ok = cliIo();
  assert.equal(await updateCli.run(["update", makePackage(t), "--install", root, "--require-fast", "--yes"], { deps: fakeDeps(), io: ok.io }), 0, ok.errs.join("\n") + ok.lines.join("\n"));
  assert.ok(ok.lines.some((l) => /^Update class: fast/.test(l)), ok.lines.join("\n"));

  const noValue = cliIo();
  assert.equal(await updateCli.run(["update", makePackage(t), "--install", root, "--require-fast=no"], { deps: fakeDeps(), io: noValue.io }), 2);
});
