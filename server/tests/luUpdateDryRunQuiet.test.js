"use strict";

// UPD-DRYRUN-QUIET: 'update --dry-run' leaves the target folder name- and byte-identical (file and
// folder list, size, mtime, hash), also with a store whose newest saves sit only in its -wal, and
// its plan is the plan the real run executes. Fixture installs only.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, usePorts, makeInstall, makePackage, fakeDeps, nextNow } = F;
const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));

const STEP_OK = `module.exports = { level: 1, description: "verify supported world", check() { return true; }, apply() {} };\n`;
const MARKET_STEP = `module.exports = { description: "verify retained market", apply() {} };\n`;

// Every entry under root, root itself included: type, size, mtime and content hash.
function tree(root) {
  const out = {};
  const walk = (rel) => {
    const file = path.join(root, rel);
    const st = fs.lstatSync(file, { bigint: true });
    const key = rel || ".";
    if (st.isDirectory()) {
      out[key] = `dir ${st.mtimeNs}`;
      for (const name of fs.readdirSync(file).sort()) walk(path.join(rel, name));
    } else {
      out[key] = `file ${st.size} ${st.mtimeNs} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
    }
  };
  walk("");
  return out;
}

// Leave `sql` only in the store's -wal, with no -shm: what an unclean stop leaves behind.
function walOnly(file, sql) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  db.exec(sql);
  fs.copyFileSync(file, `${file}.keep`);
  fs.copyFileSync(`${file}-wal`, `${file}-wal.keep`);
  db.close();
  fs.rmSync(`${file}-shm`, { force: true });
  fs.renameSync(`${file}.keep`, file);
  fs.renameSync(`${file}-wal.keep`, `${file}-wal`);
  assert.ok(fs.statSync(`${file}-wal`).size > 0, "fixture: the WAL holds the write");
}

const leftovers = (root) => fs.readdirSync(path.dirname(root)).filter((n) => n.startsWith(`.lu-dry-run-${path.basename(root)}-`));

// The real inventory, backup lock, state and world readers; only the Rust market and npm are modelled.
function realDeps() {
  const fake = fakeDeps();
  return { runNpmCi: fake.runNpmCi, runNode: fake.runNode, checkWriterBaseline: fake.checkWriterBaseline,
    checkWorldWriterBaseline: fake.checkWorldWriterBaseline };
}

const dry = (root, pkg, deps) => update.updateInstall(root, pkg, { yes: true, dryRun: true, deps, now: nextNow() });

async function fixture(t, pkgOpts = {}, { wal = true } = {}) {
  const root = makeInstall(t), pkg = makePackage(t, pkgOpts);
  await usePorts(root);
  if (wal) {
    walOnly(abs(root, WORLD), "INSERT INTO characters VALUES ('140000002', '{\"name\":\"WalOnly\"}')");
    walOnly(abs(root, MARKET), "INSERT INTO orders VALUES (3, 36, 1.0, 5)");
  }
  return { root, pkg };
}

for (const [name, pkgOpts] of [
  ["files only", {}],
  ["pending world step (rehearsed)", { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }],
  ["pending market step (rehearsed)", { marketSteps: { "0001-index.js": MARKET_STEP } }],
]) {
  for (const [depsName, makeDeps] of [["fake modules", fakeDeps], ["real modules", realDeps]]) {
    test(`dry run leaves the install identical: ${name}, ${depsName}, stores with an unchecked WAL`, async (t) => {
      const { root, pkg } = await fixture(t, pkgOpts);
      const before = tree(root);
      const result = await dry(root, pkg, makeDeps());
      assert.equal(result.ok, true, JSON.stringify(result.refusals));
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(tree(root), before);
      assert.deepEqual(leftovers(root), [], "the private copies are removed");
      assert.ok(result.lines.some((line) => /Not checked in a dry run: /.test(line)));
    });
  }
}

test("dry run through the command line leaves the install identical and says nothing was changed", async (t) => {
  const { root, pkg } = await fixture(t);
  const before = tree(root);
  const out = [];
  const code = await updateCli.run(["update", pkg, "--install", root, "--dry-run"],
    { deps: realDeps(), io: { out: (l) => out.push(l), err: (l) => out.push(l), stdin: { isTTY: false }, stdout: null } });
  assert.equal(code, 0, out.join("\n"));
  assert.ok(out.includes("Dry run: nothing was changed."));
  assert.deepEqual(tree(root), before);
});

test("dry run reads the saves that are only in the WAL: a queued outbox row is refused, nothing changed", async (t) => {
  const { root, pkg } = await fixture(t, {}, { wal: false });
  walOnly(abs(root, WORLD), "CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
  const before = tree(root);
  const result = await dry(root, pkg, realDeps());
  assert.equal(result.ok, false, "the queued row lives only in the WAL");
  assert.equal(result.refusals[0].code, "LU_CONTINUITY_OUTBOX_NOT_EMPTY");
  assert.deepEqual(tree(root), before);
  assert.deepEqual(leftovers(root), []);
});

test("dry run is refused while another run holds the lock, and leaves the lock alone", async (t) => {
  const { root, pkg } = await fixture(t, {}, { wal: false });
  fs.mkdirSync(abs(root, "_backup/lu-data"), { recursive: true });
  fs.writeFileSync(abs(root, "_backup/lu-data/.run.lock"), JSON.stringify({ pid: process.ppid, host: os.hostname(), command: "update" }));
  const before = tree(root);
  for (const deps of [fakeDeps(), realDeps()]) {
    const result = await dry(root, pkg, deps);
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "RUN_IN_PROGRESS");
  }
  assert.deepEqual(tree(root), before);
});

test("dry run keeps a progress file a cut-off run left behind", async (t) => {
  const { root, pkg } = await fixture(t, {}, { wal: false });
  fs.mkdirSync(abs(root, "_backup/lu-data"), { recursive: true });
  fs.writeFileSync(abs(root, "_backup/lu-data/.lu-update-progress.json"), "{\"step\":\"apply-file\"}\n");
  const before = tree(root);
  assert.equal((await dry(root, pkg, fakeDeps())).ok, true);
  assert.deepEqual(tree(root), before);
});

test("the dry-run plan is what the real run does: same plan and hash, same files changed", async (t) => {
  const { root, pkg } = await fixture(t);
  const preview = await dry(root, pkg, realDeps());
  assert.equal(preview.ok, true, JSON.stringify(preview.refusals));
  const files = (snapshot) => Object.fromEntries(Object.entries(snapshot)
    .filter(([rel, v]) => v.startsWith("file ") && !/^(_backup|_local)\/|-(wal|shm)$|gamestore\.sqlite$|generated\/market\.sqlite$/.test(rel))
    .map(([rel, v]) => [rel, v.split(" ")[3]]));
  const before = files(tree(root));
  const real = await update.updateInstall(root, pkg, { yes: true, deps: realDeps(), now: nextNow(), expectPlan: preview.planSha256 });
  assert.equal(real.ok, true, JSON.stringify(real.refusals));
  assert.equal(real.planSha256, preview.planSha256);
  assert.deepEqual(real.plan, preview.plan);
  const after = files(tree(root));
  for (const rel of preview.plan.added) assert.ok(!before[rel] && after[rel], `added ${rel}`);
  for (const rel of preview.plan.changed) assert.ok(after[rel] && after[rel] !== before[rel], `changed ${rel}`);
  for (const rel of preview.plan.removed) assert.ok(before[rel] && !after[rel], `removed ${rel}`);
});

// ---------------------------------------------------------------------------------------------
// Free space, interrupted runs, failed copies.

const net = require("node:net");
const { spawnSync } = require("node:child_process");

const MB = 1024 * 1024;
const PREFIX = (root) => `.lu-dry-run-${path.basename(root)}-`;

function grow(file, mb) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE pad (b BLOB)");
  const add = db.prepare("INSERT INTO pad VALUES (zeroblob(1048576))");
  for (let i = 0; i < mb; i += 1) add.run();
  db.close();
}

function bytesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => sum + (e.isDirectory()
    ? bytesUnder(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0);
}

// A drive with `freeBytes` free, less what the dry run's private copies beside `root` take.
function smallDrive(t, root, freeBytes) {
  const real = fs.statfsSync;
  t.mock.method(fs, "statfsSync", (at, ...rest) => {
    const used = leftovers(root).reduce((sum, n) => sum + bytesUnder(path.join(path.dirname(root), n)), 0);
    return { ...real(at, ...rest), bsize: 4096, bavail: Math.floor(Math.max(0, freeBytes - used) / 4096) };
  });
}

// Every copy INTO a dry run folder goes through `fail(source, target)` first.
function onPrivateCopy(t, fail) {
  const sync = fs.copyFileSync, async = fs.promises.copyFile;
  const ours = (target) => String(target).includes(".lu-dry-run-") || String(target).includes("lu-dry-run-");
  const seen = [];
  t.mock.method(fs, "copyFileSync", (source, target, mode) => {
    if (ours(target)) { seen.push(String(source)); fail(String(source), String(target)); }
    return sync(source, target, mode);
  });
  t.mock.method(fs.promises, "copyFile", async (source, target, mode) => {
    if (ours(target)) { seen.push(String(source)); fail(String(source), String(target)); }
    return async(source, target, mode);
  });
  return seen;
}

const failWith = (code) => () => { throw Object.assign(new Error(`${code}: injected`), { code }); };
const codes = (result) => result.refusals.map((r) => r.code);
const UNCHECKED_STEPS = "  World steps: not checked in a dry run. Market steps: not checked in a dry run.";

test("room for the real run but not for it plus the copies: no refusal, and free space is the real figure", async (t) => {
  const { root, pkg } = await fixture(t, {}, { wal: false });
  grow(abs(root, WORLD), 20);
  const inventory = require(path.join(repoRoot, "tools", "lu-update", "inventory.js"));
  const need = inventory.buildInventory(root, {}).totals.neededBytes;
  const free = need + 4 * MB;
  smallDrive(t, root, free);
  const deps = { ...realDeps(), inventory, backup: require(path.join(repoRoot, "tools", "lu-update", "backup.js")) };
  const preview = await dry(root, pkg, deps);
  assert.equal(preview.ok, true, JSON.stringify(preview.refusals));
  assert.match(preview.planSha256, /^[0-9a-f]{64}$/, "everything was checked");
  const shown = preview.lines.find((line) => /free disk space: /.test(line));
  assert.ok(shown.includes(`free disk space: ${(Math.floor(free / 4096) * 4096 / MB).toFixed(1)} MB`), shown);
  assert.deepEqual(leftovers(root), []);
});

test("too little room for the private copies: the plan still comes, the database facts say 'not checked', exit 0", async (t) => {
  const { root, pkg } = await fixture(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  smallDrive(t, root, 2 * MB);
  const seen = onPrivateCopy(t, () => {});
  const before = tree(root);
  const out = [];
  const code = await updateCli.run(["update", pkg, "--install", root, "--dry-run", "--require-fast"],
    { deps: realDeps(), io: { out: (l) => out.push(l), err: (l) => out.push(l), stdin: { isTTY: false }, stdout: null } });
  assert.equal(code, 0, out.join("\n"));
  assert.ok(out.includes(UNCHECKED_STEPS), out.join("\n"));
  assert.ok(out.includes("Update class: not checked in a dry run"));
  assert.ok(out.includes("  Plan hash: not checked in a dry run."));
  assert.ok(out.some((l) => /not enough free space for a private copy of the databases \(needs about .+ has .+ free\)/.test(l)));
  assert.doesNotMatch(out.join("\n"), /Start and stop the server/);
  assert.deepEqual(seen, [], "nothing is copied when it cannot fit");
  assert.deepEqual(tree(root), before);
  assert.deepEqual(leftovers(root), []);
});

test("the drive fills up during the copy: not checked, nothing left behind", async (t) => {
  const { root, pkg } = await fixture(t);
  onPrivateCopy(t, failWith("ENOSPC"));
  const before = tree(root);
  const result = await dry(root, pkg, realDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.planSha256, null);
  assert.ok(result.lines.includes(UNCHECKED_STEPS));
  assert.deepEqual(tree(root), before);
  assert.deepEqual(leftovers(root), []);
});

test("room for the copies but not for the trial of the data steps: the trial says 'not checked'", async (t) => {
  const { root, pkg } = await fixture(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }, { wal: false });
  grow(abs(root, WORLD), 8);
  smallDrive(t, root, 15 * MB);
  const result = await dry(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.match(result.lines.join("\n"), /trial run of the data steps: not checked in a dry run \(not enough free space/);
  assert.match(result.planSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(leftovers(root), []);
});

test("the drive fills up during the trial: not checked, not a failed migration", async (t) => {
  const { root, pkg } = await fixture(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  const deps = fakeDeps();
  deps.backup.copySqlite = failWith("ENOSPC");
  const result = await dry(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.match(result.lines.join("\n"), /trial run of the data steps: not checked in a dry run \(the disk filled up/);
  assert.deepEqual(leftovers(root), []);
});

test("a copy that fails is reported as a failed copy and leaves nothing behind", async (t) => {
  const { root, pkg } = await fixture(t);
  onPrivateCopy(t, failWith("EIO"));
  const before = tree(root);
  const result = await dry(root, pkg, realDeps());
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ["DRY_RUN_COPY_FAILED"]);
  assert.match(result.refusals[0].message, /private copy of .*gamestore\.sqlite \(EIO: injected\)/);
  assert.deepEqual(tree(root), before);
  assert.deepEqual(leftovers(root), []);
});

test("a store that changes while it is copied is refused", async (t) => {
  const { root, pkg } = await fixture(t);
  let written = false;
  onPrivateCopy(t, (source) => {
    if (written || !source.endsWith("-wal")) return;
    written = true;
    fs.appendFileSync(source, Buffer.alloc(32));
  });
  const result = await dry(root, pkg, realDeps());
  assert.equal(written, true);
  assert.deepEqual(codes(result), ["DRY_RUN_STORE_CHANGED"]);
  assert.deepEqual(leftovers(root), []);
});

test("a running server refuses before anything is copied, and says so", async (t) => {
  const { root, pkg } = await fixture(t);
  const port = JSON.parse(fs.readFileSync(abs(root, "config/server.json"), "utf8")).network.serverPort;
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(() => server.close());
  const seen = onPrivateCopy(t, () => {});
  const before = tree(root);
  const result = await dry(root, pkg, realDeps());
  assert.deepEqual(codes(result), ["SERVER_PORT_OPEN"]);
  assert.match(result.refusals[0].next, /The dry run copied nothing\./);
  assert.deepEqual(seen, []);
  assert.deepEqual(tree(root), before);
});

test("save conversion: the dry run converts private copies only, the install stays identical", async (t) => {
  const versionJs = "const APPLICATION_ID = 0x45564744;\nconst SCHEMA_VERSION = 35;\n";
  const { root, pkg } = await fixture(t, { extraFiles: {
    "server/src/gameStore/shared-schema/version.js": versionJs,
    "server/src/gameStore/migrateSharedStore.js": "// runs through the runNode seam\n",
  } });
  const deps = fakeDeps();
  deps.backup.copySqlite = require(path.join(repoRoot, "tools", "lu-update", "backup.js")).copySqlite;
  const inputs = [];
  deps.runNode = ({ args: [game, , market] }) => { inputs.push(game, market); return { ok: false, output: "stop here" }; };
  const before = tree(root);
  const result = await dry(root, pkg, deps);
  assert.deepEqual(codes(result), ["SHARED_SCHEMA_CONVERSION_FAILED"]);
  assert.equal(inputs.length, 2);
  for (const input of inputs) assert.ok(path.relative(root, input).startsWith(".."), input);
  assert.deepEqual(tree(root), before);
  assert.deepEqual(leftovers(root), []);
});

test("the dry run names the damage check of its own update class", async (t) => {
  const fast = await fixture(t, {}, { wal: false });
  const full = await fixture(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } }, { wal: false });
  const note = async ({ root, pkg }) => {
    const result = await dry(root, pkg, fakeDeps());
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    return result.lines.join("\n");
  };
  const fastText = await note(fast);
  assert.match(fastText, /Update class: fast/);
  assert.match(fastText, /a fast update runs no full damage audit/);
  const fullText = await note(full);
  assert.match(fullText, /Update class: full/);
  assert.match(fullText, /Not checked in a dry run: the full damage audit of every store/);
});

// A dry run in its own process that gets `signal` in the middle of its first private copy.
function interrupted(root, pkg, signal) {
  const script = `
    const fs = require("node:fs");
    const F = require(${JSON.stringify(path.join(__dirname, "helpers", "luUpdateP5Fakes"))});
    const cli = require(${JSON.stringify(path.join(repoRoot, "tools", "lu-update", "updateCli.js"))});
    const fake = F.fakeDeps();
    const ours = (to) => String(to).includes("lu-dry-run-");
    const sync = fs.copyFileSync, async = fs.promises.copyFile;
    const hit = () => process.kill(process.pid, ${JSON.stringify(signal)});
    fs.copyFileSync = (a, b, m) => { sync(a, b, m); if (ours(b)) { hit(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000); } };
    fs.promises.copyFile = async (a, b, m) => { await async(a, b, m); if (ours(b)) { hit(); await new Promise((r) => setTimeout(r, 5000)); } };
    cli.run(["update", ${JSON.stringify(pkg)}, "--install", ${JSON.stringify(root)}, "--dry-run"], {
      deps: { runNpmCi: fake.runNpmCi, runNode: fake.runNode, checkWriterBaseline: fake.checkWriterBaseline, checkWorldWriterBaseline: fake.checkWorldWriterBaseline },
      io: { out() {}, err() {}, stdin: { isTTY: false }, stdout: null },
    }).then((code) => { process.exitCode = code; });
  `;
  return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 60000 });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal} during the copy leaves no private copy behind`, { skip: process.platform === "win32" }, async (t) => {
    const { root, pkg } = await fixture(t);
    const before = tree(root);
    const child = interrupted(root, pkg, signal);
    assert.notEqual(child.status, 0, child.stderr);
    assert.deepEqual(leftovers(root), []);
    assert.deepEqual(tree(root), before);
  });
}

test("a killed dry run's copy is removed by the next one", { skip: process.platform === "win32" }, async (t) => {
  const { root, pkg } = await fixture(t);
  const child = interrupted(root, pkg, "SIGKILL");
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(leftovers(root).length, 1, "fixture: the kill left a copy");
  const result = await dry(root, pkg, realDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.match(result.lines.join("\n"), /removed the private copies an earlier, interrupted dry run left in /);
  assert.deepEqual(leftovers(root), []);
});

test("only a marked leftover of this install with a dead owner is removed; other folders stay", async (t) => {
  const { root, pkg } = await fixture(t, {}, { wal: false });
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const mark = (over) => ({ tool: "lu-update dry run", install: root, pid: gone, host: os.hostname(), ...over });
  const made = [];
  const folder = (suffix, marker) => {
    const dir = path.join(path.dirname(root), `${PREFIX(root)}${suffix}`);
    fs.mkdirSync(dir);
    made.push(dir);
    fs.writeFileSync(path.join(dir, "mine.txt"), "keep\n");
    if (marker) fs.writeFileSync(path.join(dir, ".lu-dry-run-owner.json"), JSON.stringify(marker));
    return dir;
  };
  t.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
  const stale = folder("AAAAAA", mark());
  const running = folder("BBBBBB", mark({ pid: process.ppid }));
  const unmarked = folder("CCCCCC", null);
  const otherInstall = folder("DDDDDD", mark({ install: `${root}-other` }));
  const otherHost = folder("EEEEEE", mark({ host: `${os.hostname()}-x` }));
  const otherName = folder("mine-notes", mark());
  const result = await dry(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.existsSync(stale), false);
  for (const dir of [running, unmarked, otherInstall, otherHost, otherName]) assert.equal(fs.existsSync(path.join(dir, "mine.txt")), true, dir);
  const text = result.lines.join("\n");
  for (const dir of [running, unmarked, otherHost]) assert.ok(text.includes(`${dir} looks like a dry run's private copy and was left in place`), dir);
});
