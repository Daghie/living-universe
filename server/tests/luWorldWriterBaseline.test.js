"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const market = require("../../tools/lu-update/marketProgram");
const capability = { protocol: 1, ownerRole: "market", commitFence: "sqlite-commit-hook", replacement: "refuse-existing" };

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lu-writer-baseline-"));
  const targetRoot = path.join(base, "install"); fs.mkdirSync(targetRoot);
  const root = fs.realpathSync.native(targetRoot);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const write = (rel, text) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  write("externalservices/market-server/Cargo.toml", "[package]\nname='market-server'\n");
  const source = "externalservices/market-server/crates/market-common/src/store_fence.rs";
  const exe = "externalservices/market-server/target/release/market-server.exe";
  const stamp = "externalservices/market-server/target/release/market-server.sources.sha256";
  let probes = 0;
  return { root, write, source, exe, stamp, probes: () => probes,
    check(value = capability) { return market.checkWriterFenceBaseline(root, { platform: "win32", runBinary(file, args, options) {
      probes += 1;
      assert.equal(file, path.join(root, exe));
      assert.deepEqual(args, ["--writer-fence-capability"]);
      assert.equal(options.windowsHide, true);
      return { status: 0, stdout: JSON.stringify(value) };
    } }); },
  };
}

const NATIVE = "externalservices/market-server/target/release/market-server";
function fenced(f) {
  f.write(f.source, "pub const WRITER_FENCE_PROTOCOL: u32 = 1;\n");
  f.write("config/version.json", '{"evejsVersion":"261115.2"}');
}
function probe(seen, value = capability) {
  return (file, args) => { seen.push(file); assert.deepEqual(args, ["--writer-fence-capability"]); return { status: 0, stdout: JSON.stringify(value) }; };
}
function cached(f, edits = {}) {
  fenced(f);
  const digest = market.sourceDigest(f.root), directory = path.join(market.linuxRuntimeRoot(f.root), "market-builds", digest.toLowerCase());
  const binary = path.join(directory, "market-server"), receiptPath = path.join(directory, "build.json");
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(binary, "cache executable fixture"); fs.chmodSync(binary, 0o755);
  const receipt = { schema: "evejs-linux-market-runtime/1", repo: fs.realpathSync.native(f.root), evejsVersion: "261115.2",
    mode: "stock", marketProfile: "stock-v261115.2-market", sourceDigest: digest, binary,
    binarySha256: crypto.createHash("sha256").update(fs.readFileSync(binary)).digest("hex").toUpperCase(), ...edits };
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  return { binary, receiptPath, receipt };
}
async function nativeBuild(f, changes = {}) {
  fenced(f);
  const seen = [];
  const result = await market.buildNativeMarket(f.root, { platform: "linux", runBinary: probe(seen),
    async runCargo(command, args, options) {
      assert.equal(command, "cargo");
      assert.deepEqual(args, ["build", "--release", "--locked", "--bin", "market-server", "--target-dir", path.join(f.root, "externalservices/market-server/target")]);
      assert.equal(options.env.CARGO_TARGET_DIR, args.at(-1));
      f.write(NATIVE, "native executable fixture");
      return { code: 0 };
    }, ...changes });
  return { result, seen };
}

test("an arbitrary old market executable is never launched to discover a missing writer protocol", t => {
  const f = fixture(t);
  f.write(f.exe, "old executable placeholder");
  assert.equal(f.check().code, "LU_WRITER_BASELINE_UNSUPPORTED");
  assert.equal(f.probes(), 0);
});

test("a stale build stamp refuses before probing even when new fenced sources exist", t => {
  const f = fixture(t);
  f.write(f.source, "pub const WRITER_FENCE_PROTOCOL: u32 = 1;\n");
  f.write(f.exe, "executable placeholder");
  f.write(f.stamp, "0".repeat(64));
  assert.equal(f.check().ok, false);
  assert.equal(f.probes(), 0);
});

test("current source evidence and exact binary capability are both required", t => {
  const f = fixture(t);
  f.write(f.source, "pub const WRITER_FENCE_PROTOCOL: u32 = 1;\n");
  f.write(f.exe, "executable placeholder");
  f.write(f.stamp, market.sourceDigest(f.root));
  assert.equal(f.check().ok, true);
  for (const value of [{ ...capability, protocol: 0 }, { ...capability, commitFence: "marker-only" },
    { ...capability, replacement: "overwrite" }, { ...capability, ownerRole: "unfenced" }]) assert.equal(f.check(value).ok, false);
  assert.equal(f.probes(), 5);
});

test("an absent binary is admitted only with the native core build-before-serve starter", t => {
  const f = fixture(t);
  f.write(f.source, "pub const WRITER_FENCE_PROTOCOL: u32 = 1;\n");
  assert.equal(f.check().ok, false);
  f.write("tools/ServerStack/EnsureMarketServer.ps1", "# native core starter fixture\n");
  assert.equal(f.check().state, "build-before-serve");
  assert.equal(f.probes(), 0);
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux" }).ok, false);
});

test("Linux cache-only admission verifies the published helper receipt and probes its actual binary", t => {
  const f = fixture(t), cache = cached(f), seen = [];
  assert.equal(fs.existsSync(path.join(f.root, NATIVE)), false);
  const result = market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.how, "linux-compatibility-cache");
  assert.equal(result.binary, cache.binary);
  assert.deepEqual(seen, [cache.binary]);
});

test("outdated or mismatched Linux cache receipts refuse before any process is probed", t => {
  for (const edits of [
    { evejsVersion: "old" }, { sourceDigest: "0".repeat(64) }, { binarySha256: "0".repeat(64) },
    { repo: "/other/install" }, { binary: "/other/market" }, { marketProfile: "wrong-profile" },
    { schema: "evejs-launcher-linux-market/2" },
  ]) {
    const f = fixture(t); cached(f, edits); const seen = [];
    assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false);
    assert.deepEqual(seen, []);
  }
});

// r3 confirm fix: the Linux launcher classifies a direct LU install as mode "integrated-lu" with
// profile direct-lu-dev-v<EveJS>-market (evejs-linux-lu-compat.py classify_direct_lu) and writes
// exactly that into the build.json it makes. confirm-update must accept that receipt, and only
// when root/version/profile/source/binary all match.
const INTEGRATED = { mode: "integrated-lu", marketProfile: "direct-lu-dev-v261115.2-market" };

test("the launcher's integrated-LU receipt is accepted when root, version, profile, source and binary match", t => {
  const f = fixture(t), cache = cached(f, INTEGRATED), seen = [];
  const result = market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.how, "linux-compatibility-cache");
  assert.equal(result.binary, cache.binary);
  assert.deepEqual(seen, [cache.binary]);
});

test("an integrated-LU receipt that differs in any bound field is refused before any process is probed", t => {
  for (const edits of [
    { sourceDigest: "0".repeat(64) }, { binarySha256: "0".repeat(64) }, { repo: "/other/install" },
    { binary: "/other/market" }, { evejsVersion: "261100.1" },
    { marketProfile: "direct-lu-dev-v261100.1-market" },       // profile of another EveJS version
    { marketProfile: "stock-v261115.2-market" },               // stock profile on an integrated receipt
    { marketProfile: "wrong-profile" }, { mode: "other-mode" },
    { schema: "evejs-launcher-linux-market/2" },
  ]) {
    const f = fixture(t); cached(f, { ...INTEGRATED, ...edits }); const seen = [];
    const result = market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) });
    assert.equal(result.ok, false, JSON.stringify(edits));
    assert.deepEqual(seen, [], JSON.stringify(edits));
  }
});

test("the stock and integrated modes cannot borrow each other's profile", t => {
  for (const edits of [{ mode: "stock", marketProfile: INTEGRATED.marketProfile },
    { mode: "stock-loader-lu-disabled", marketProfile: INTEGRATED.marketProfile },
    { mode: "integrated-lu", marketProfile: "stock-v261115.2-market" }]) {
    const f = fixture(t); cached(f, edits); const seen = [];
    assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false, JSON.stringify(edits));
    assert.deepEqual(seen, []);
  }
});

test("R4 the helper's full-install receipt is accepted only where the LU install record is", t => {
  for (const marketProfile of ["lu-full-install-market", "lu-261218.2-market"]) {
    const f = fixture(t), cache = cached(f, { mode: "integrated-lu", marketProfile }), seen = [];
    f.write("_local/lu-install/install.json", '{"schema":"lu.full-install.v1"}');
    const result = market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) });
    assert.equal(result.ok, true, `${marketProfile}: ${result.detail}`);
    assert.deepEqual(seen, [cache.binary]);
    fs.rmSync(path.join(f.root, "_local/lu-install/install.json"));
    assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false, marketProfile);
    assert.deepEqual(seen, [cache.binary], "refused before any process is probed");
  }
});

test("a stale digest directory cannot supply a current cache build", t => {
  const f = fixture(t), cache = cached(f);
  fs.renameSync(path.dirname(cache.receiptPath), path.join(path.dirname(path.dirname(cache.receiptPath)), "0".repeat(64)));
  const seen = [];
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false);
  assert.deepEqual(seen, []);
});

test("a native Linux binary with new file times has no verified source proof", t => {
  const f = fixture(t); fenced(f); const file = f.write(NATIVE, "unverified ELF fixture");
  fs.utimesSync(file, Date.now() / 1000 + 600, Date.now() / 1000 + 600);
  assert.equal(market.marketProgramStatus(f.root, { platform: "linux" }).state, "current");
  const seen = [];
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false);
  assert.deepEqual(seen, []);
});

test("a cache proof covers an identical native candidate but refuses a different unverified executable", t => {
  const f = fixture(t), cache = cached(f), seen = [];
  f.write(NATIVE, fs.readFileSync(cache.binary));
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, true);
  f.write(NATIVE, "different old native writer");
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false);
  assert.equal(seen.length, 1);
});

test("the explicit async LU build writes source/binary proof accepted without launcher files", async t => {
  const f = fixture(t), built = await nativeBuild(f);
  assert.equal(built.result.ok, true, built.result.message);
  const receipt = JSON.parse(fs.readFileSync(built.result.receiptPath, "utf8"));
  assert.equal(receipt.schema, "lu.market-build.v1");
  assert.equal(receipt.sourceDigest, market.sourceDigest(f.root));
  const seen = [];
  assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, true);
  assert.deepEqual(seen, [path.join(f.root, NATIVE)]);
  assert.equal(fs.existsSync(path.join(f.root, ".evejs-linux-tools")), false);
});

test("a pending Cargo process is awaited and cannot leave a premature successful receipt", async t => {
  const f = fixture(t); fenced(f);
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const built = market.buildNativeMarket(f.root, { platform: "linux", runCargo: () => waiting, runBinary: probe([]) });
  assert.equal(fs.existsSync(path.join(f.root, "externalservices/market-server/target/release", market.NATIVE_RECEIPT)), false);
  f.write(NATIVE, "async Cargo fixture"); finish({ code: 0 });
  assert.equal((await built).ok, true);
});

test("the native LU receipt is accepted on Windows without an old source-only stamp", async t => {
  const f = fixture(t);
  const { result } = await nativeBuild(f, { platform: "win32", async runCargo() { f.write(f.exe, "native Windows fixture"); return { code: 0 }; } });
  assert.equal(result.ok, true, result.message);
  assert.equal(f.check().how, "lu-native-receipt");
});

test("standalone Linux advice names the explicit LU build command when the core tool exists", t => {
  const f = fixture(t); fenced(f);
  f.write("tools/lu-update.js", "// LU core CLI fixture\n");
  f.write(".evejs-linux-tools/evejs-linux-lu-compat.py", "# older stock-only helper\n");
  const command = market.rebuildCommand(f.root, "linux");
  assert.match(command, /^node /);
  assert.match(command, /build-market --install/);
  assert.doesNotMatch(command, /python3/);
});

test("native receipt root, version, platform, source and binary hashes are all authoritative", async t => {
  const f = fixture(t), { result } = await nativeBuild(f);
  assert.equal(result.ok, true);
  for (const edits of [{ repo: "/other" }, { evejsVersion: "old" }, { platform: "win32" },
    { sourceDigest: "0".repeat(64) }, { binarySha256: "0".repeat(64) }]) {
    fs.writeFileSync(result.receiptPath, JSON.stringify({ ...result.receipt, ...edits }));
    const seen = [];
    assert.equal(market.checkWriterFenceBaseline(f.root, { platform: "linux", runBinary: probe(seen) }).ok, false);
    assert.deepEqual(seen, []);
  }
});

test("LU's public build-market command locks the install and returns one structured result", async t => {
  const f = fixture(t), output = [];
  let builds = 0;
  const deps = { inventory: { checkServersStopped: async () => ({ ok: true, refusals: [] }) },
    async buildNativeMarket(root, options) {
      builds++;
      assert.equal(root, f.root);
      assert.equal(fs.existsSync(path.join(root, "_backup/lu-data/.run.lock")), true);
      options.onOutput("modeled Cargo output");
      return { ok: true, binary: path.join(root, NATIVE), sourceDigest: "a".repeat(64), binarySha256: "b".repeat(64) };
    } };
  const code = await require("../../tools/lu-update.js").main(["build-market", "--install", f.root, "--json"],
    { updateDeps: deps, write: text => output.push(text) });
  assert.equal(code, 0);
  assert.equal(builds, 1);
  assert.equal(JSON.parse(output.join("")).ok, true);
  assert.equal(fs.existsSync(path.join(f.root, "_backup/lu-data/.run.lock")), false);
});

test("build-market refuses an active writer or unfinished journal before invoking Cargo", async t => {
  const f = fixture(t);
  let builds = 0;
  const deps = { inventory: { checkServersStopped: async () => ({ ok: false,
    refusals: [{ code: "LEASE_ACTIVE", message: "writer active", nothingChanged: true }] }) },
    buildNativeMarket: async () => { builds++; return { ok: true }; } };
  const updater = require("../../tools/lu-update/update");
  assert.equal((await updater.buildMarket(f.root, { deps })).refusals[0].code, "LEASE_ACTIVE");
  require("../../tools/lu-update/state").writeState(f.root, { op: "update", phase: "preparing" });
  assert.equal((await updater.buildMarket(f.root, { deps })).refusals[0].code, "RUN_UNFINISHED");
  assert.equal(builds, 0);
});

test("Cargo failure and source changes during compilation never adopt a new receipt", async t => {
  for (const outcome of ["failed", "changed"]) {
    const f = fixture(t);
    const { result, seen } = await nativeBuild(f, { async runCargo() {
      f.write(NATIVE, "candidate");
      if (outcome === "changed") f.write(f.source, "pub const WRITER_FENCE_PROTOCOL: u32 = 1; // changed\n");
      return { code: outcome === "failed" ? 1 : 0, output: "modeled Cargo output" };
    } });
    assert.equal(result.ok, false);
    assert.equal(result.code, outcome === "failed" ? "LU_MARKET_BUILD_FAILED" : "LU_MARKET_BUILD_INPUTS_CHANGED");
    assert.equal(fs.existsSync(path.join(f.root, "externalservices/market-server/target/release", market.NATIVE_RECEIPT)), false);
    assert.deepEqual(seen, []);
  }
});

test("a wrong binary capability or an artifact changed during probing cannot receive native proof", async t => {
  for (const outcome of ["wrong-capability", "changed-binary"]) {
    const f = fixture(t);
    const { result } = await nativeBuild(f, { runBinary() {
      if (outcome === "changed-binary") f.write(NATIVE, "replaced while probing");
      return { status: 0, stdout: JSON.stringify(outcome === "wrong-capability" ? { ...capability, protocol: 0 } : capability) };
    } });
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(f.root, "externalservices/market-server/target/release", market.NATIVE_RECEIPT)), false);
  }
});
