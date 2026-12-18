"use strict";

// b23 #478 round 2, job C: after an update that changes the market server's Rust sources, the
// installed market program no longer fits. The plan and the end-of-update text say it must be
// rebuilt and name the exact command; `status` says "Market program out of date". Fixture
// installs in temp folders only; nothing is built.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const marketProgram = require(path.join(repoRoot, "tools", "lu-update", "marketProgram.js"));
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const F = require("./helpers/luUpdateP5Fakes");

const MS = "externalservices/market-server";

// The install sits one level down, so the Linux runtime folder (its parent) is inside the temp dir.
function install(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lu-market-prog-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "EveJS LU");
  const put = (rel, text) => {
    const file = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  put(`${MS}/Cargo.toml`, "[package]\nname = \"market-server\"\n");
  put(`${MS}/Cargo.lock`, "# lock\n");
  put(`${MS}/src/main.rs`, "fn main() {}\n");
  put(`${MS}/src/README.md`, "not a build input\n");
  put(`${MS}/crates/market-common/Cargo.toml`, "[package]\nname = \"market-common\"\n");
  put(`${MS}/crates/market-common/src/lib.rs`, "pub fn x() {}\n");
  return { root, base, put };
}

function setTime(file, ms) {
  fs.utimesSync(file, ms / 1000, ms / 1000);
}

test("the source digest is the Linux helper's: 'path sha256' lines of the build inputs, sorted, upper case", (t) => {
  const { root } = install(t);
  const rels = ["Cargo.lock", "Cargo.toml", "crates/market-common/Cargo.toml", "crates/market-common/src/lib.rs", "src/main.rs"];
  assert.deepEqual(marketProgram.buildInputs(root).map((r) => r.path), rels);
  // Golden value made by the real Linux helper (launcher-lu-dev-v1.17 new-compat.py
  // build_input_records + build_source_digest) on exactly this fixture tree, 14 Nov 2026.
  assert.equal(marketProgram.sourceDigest(root), "2644CB7ADDB4DE68DAC6DCB59609F07287FC13A3F254E962DB269970D2EC1BE0");
});

test("status: a target/release program older than its sources is 'Market program out of date' with the command", (t) => {
  const { root, put } = install(t);
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "linux" }).state, "not-built");
  const exe = put(`${MS}/target/release/market-server`, "ELF");
  const now = Date.now();
  setTime(exe, now - 60000);
  for (const r of marketProgram.buildInputs(root)) setTime(r.abs, now - 120000);
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "darwin" }).state, "current");
  setTime(path.join(root, ...MS.split("/"), "crates", "market-common", "src", "lib.rs"), now);
  const s = marketProgram.marketProgramStatus(root, { platform: "darwin" });
  assert.equal(s.state, "out-of-date");
  assert.match(s.lines[0], /^Market program out of date/);
  assert.match(s.lines[0], /cargo build --release --locked/);
});

test("status on Linux: the launcher's build for the current digest is current; any other digest is out of date", (t) => {
  const { root, put } = install(t);
  const runtime = marketProgram.linuxRuntimeRoot(root);
  assert.equal(path.dirname(path.dirname(runtime)), path.dirname(root), "beside the install, as the helper names it");
  const id = crypto.createHash("sha256").update(root).digest("hex").slice(0, 16);
  assert.equal(path.basename(runtime), id);
  fs.mkdirSync(path.join(runtime, "market-builds", "0".repeat(64)), { recursive: true });
  fs.writeFileSync(path.join(runtime, "market-builds", "0".repeat(64), "build.json"), "{}");
  put(".evejs-linux-tools/evejs-linux-lu-compat.py", "# helper\n");
  const stale = marketProgram.marketProgramStatus(root, { platform: "linux" });
  assert.equal(stale.state, "out-of-date");
  assert.match(stale.lines[0], /Market program out of date: the Linux launcher has no build/);
  assert.ok(stale.command.startsWith(`python3 ${JSON.stringify(path.join(root, ".evejs-linux-tools", "evejs-linux-lu-compat.py"))} prepare --repo ${JSON.stringify(root)} --cargo`), stale.command);
  assert.match(stale.command, /Prepare\/Verify Runtime Compatibility/);
  const digest = marketProgram.sourceDigest(root).toLowerCase();
  fs.mkdirSync(path.join(runtime, "market-builds", digest), { recursive: true });
  fs.writeFileSync(path.join(runtime, "market-builds", digest, "build.json"), "{}");
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "linux" }).state, "current");
});

test("fresh Linux status gives a Cargo command when the optional setup helper is absent", (t) => {
  const root = F.tempDir(t, "lu-fresh-linux-market");
  const manifest = "externalservices/market-server/Cargo.toml";
  F.writeFile(root, manifest, "[package]\n");
  F.writeFile(root, "externalservices/market-server/src/main.rs", "fn main() {}\n");
  const status = marketProgram.marketProgramStatus(root, { platform: "linux" });
  assert.equal(status.state, "not-built");
  assert.equal(status.command, "cargo build --release --locked --manifest-path " + JSON.stringify(F.abs(root, manifest)));
  assert.doesNotMatch(status.lines.join("\n"), /evejs-linux-lu-compat/);
});

test("Windows: the LU start's build stamp decides, and the next start rebuilds by itself", (t) => {
  const { root, put } = install(t);
  assert.match(marketProgram.rebuildAdvice(root, "win32"), /next server start rebuilds it by itself/);
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "win32" }).state, "out-of-date", "not built yet");
  put(`${MS}/target/release/market-server.exe`, "MZ");
  put(`${MS}/target/release/market-server.sources.sha256`, "0".repeat(64) + "\r\n");
  const stale = marketProgram.marketProgramStatus(root, { platform: "win32" });
  assert.equal(stale.state, "out-of-date");
  assert.match(stale.lines[0], /^Market program out of date: it was built from other market sources\. The next server start rebuilds it by itself/);
  put(`${MS}/target/release/market-server.sources.sha256`, marketProgram.sourceDigest(root) + "\r\n");
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "win32" }).state, "current");
});

test("a change under crates/ counts as a market source change", (t) => {
  const root = F.makeInstall(t);
  const pkg = F.makePackage(t, { extraFiles: { [`${MS}/crates/market-common/src/lib.rs`]: "pub fn y() {}\n" } });
  return update.updateInstall(root, pkg, { deps: F.fakeDeps(), dryRun: true }).then((dry) => {
    assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
    assert.equal(dry.plan.marketSourcesChanged, true);
    assert.ok(dry.lines.some((l) => /market program must be rebuilt after this update: the market server's sources change/.test(l)), dry.lines.join("\n"));
  });
});

test("the plan and the end-of-update text say the market program must be rebuilt and name the command", async (t) => {
  const root = F.makeInstall(t);
  const pkg = F.makePackage(t, { marketSource: true });
  const rebuildAdvice = process.platform === "win32"
    ? "The next server start rebuilds it by itself (Rust needed, it takes minutes)."
    : marketProgram.rebuildCommand(root);
  const dry = await update.updateInstall(root, pkg, { deps: F.fakeDeps(), dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const planLine = dry.lines.find((l) => /market program must be rebuilt/.test(l));
  assert.ok(planLine, dry.lines.join("\n"));
  assert.ok(planLine.includes(rebuildAdvice), planLine);

  const done = await update.updateInstall(root, pkg, { deps: F.fakeDeps(), yes: true, now: F.nextNow() });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  assert.ok(done.lines.some((l) => /market program must be rebuilt/.test(l) && l.includes(rebuildAdvice)), done.lines.join("\n"));
});

test("an update without market source changes says nothing about the market program", async (t) => {
  const root = F.makeInstall(t);
  const dry = await update.updateInstall(root, F.makePackage(t), { deps: F.fakeDeps(), dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.ok(!dry.lines.some((l) => /market program/i.test(l)), "expected: !dry.lines.some((l) => /market program/i.test(l))");
});

test("status (both command forms) prints 'Market program out of date'", async (t) => {
  const { root, put } = install(t);
  const exe = put(`${MS}/target/release/market-server`, "ELF");
  setTime(exe, Date.now() - 3600000);
  const tool = require(path.join(repoRoot, "tools", "lu-update.js"));
  const out = [];
  await tool.main(["status", "--install", root], { write: (s) => out.push(s) });
  assert.match(out.join(""), /Market program out of date/);
  const status = update.getUpdateStatus(root, {});
  assert.equal(status.market.state, "out-of-date");
});

test("Linux: the launcher's build for the same sources but an older EveJS is out of date", (t) => {
  const { root, put } = install(t);
  put("config/version.json", JSON.stringify({ evejsVersion: "261108.1" }));
  const dir = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", marketProgram.sourceDigest(root).toLowerCase());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "build.json"), JSON.stringify({ evejsVersion: "261028.1" }));
  const s = marketProgram.marketProgramStatus(root, { platform: "linux" });
  assert.equal(s.state, "out-of-date");
  assert.match(s.lines[0], /EveJS 261028\.1, this install is EveJS 261108\.1/);
  fs.writeFileSync(path.join(dir, "build.json"), JSON.stringify({ evejsVersion: "261108.1" }));
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "linux" }).state, "current");
});

test("an EveJS move without market source changes also says the market program must be rebuilt", async (t) => {
  const root = F.makeInstall(t, { evejs: "261018.1" });
  const dry = await update.updateInstall(root, F.makePackage(t, { evejs: "261108.1" }), { deps: F.fakeDeps(), dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.ok(dry.lines.some((l) => /market program must be rebuilt.*EveJS version changes/.test(l)), dry.lines.join("\n"));
});

test("Windows: a stamp written in PowerShell's culture order (Sort-Object FullName) also counts as current (review note C2)", (t) => {
  const { root, put } = install(t);
  put(`${MS}/src/phantom_buy.rs`, "pub fn buy() {}\n");
  put(`${MS}/src/phantom_buy_tests.rs`, "#[test] fn t() {}\n");
  put(`${MS}/target/release/market-server.exe`, "MZ");
  // Code-unit order puts phantom_buy.rs first ('.' < '_'); culture order puts '_' first. Written
  // out here by hand, so the test does not check the code against itself.
  const cultureOrder = ["Cargo.lock", "Cargo.toml", "crates/market-common/Cargo.toml", "crates/market-common/src/lib.rs",
    "src/main.rs", "src/phantom_buy_tests.rs", "src/phantom_buy.rs"];
  const hash = (rel) => crypto.createHash("sha256").update(fs.readFileSync(path.join(root, ...MS.split("/"), ...rel.split("/")))).digest("hex").toUpperCase();
  const psDigest = crypto.createHash("sha256").update(cultureOrder.map((rel) => `${rel} ${hash(rel)}`).join("\n")).digest("hex").toUpperCase();
  assert.notEqual(psDigest, marketProgram.sourceDigest(root), "the two orders really give different digests here");
  put(`${MS}/target/release/market-server.sources.sha256`, `${psDigest}\r\n`);
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "win32" }).state, "current", "no false 'built from other market sources'");
  put(`${MS}/src/phantom_buy.rs`, "pub fn buy() { changed() }\n");
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "win32" }).state, "out-of-date", "a real source change is still caught");
});
