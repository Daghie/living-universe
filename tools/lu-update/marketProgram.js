"use strict";

// Is the installed market program (the Rust market server) built from the market sources this
// install has now? An update that changes those sources leaves the old program behind, and it
// must be rebuilt before the market starts. Checks only read. The explicit
// buildNativeMarket API builds/stamps native target/ output; it never writes
// into `.evejs-linux-runtime/` (the compatibility helper's build cache).
//
// Where the program comes from:
// - Linux launcher: a build per source digest in
//   `<parent of install>/.evejs-linux-runtime/<id>/market-builds/<digest>/`, made by the LU
//   compatibility helper (`evejs-linux-lu-compat.py prepare`, the installer's
//   'Prepare/Verify Runtime Compatibility'). The launcher refuses to start the market when no
//   build matches, so an old program never starts silently there. Its build.json also names the
//   EveJS version (in the market profile), so an EveJS move needs a new build even when the
//   market sources are the same.
// - Windows: the LU start (tools/ServerStack/EnsureMarketServer.ps1) compares
//   target/release/market-server.sources.sha256 with the same source digest and rebuilds by
//   itself when they differ (Rust needed, takes minutes), then writes that stamp.
// - Otherwise: native target/release. Status compares times for information;
//   preserving-update admission requires a source AND binary hash receipt from
//   LU's explicit build path. File times alone never prove a writer baseline.
//
// Updating never builds implicitly: Cargo runs only through explicit buildNativeMarket.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { renameWithRetry } = require("./atomicFile");

const MARKET_DIR = "externalservices/market-server";
const COMPAT_HELPERS = [".evejs-linux-tools/evejs-linux-lu-compat.py", "evejs-linux-lu-compat.py"];
// The LU installer's record (inventory.LU_INSTALL_RECORD_REL; not required from there: the Docker
// build stage copies only this file and the two it loads, atomicFile.js and fileHash.js).
const LU_INSTALL_RECORD_REL = "_local/lu-install/install.json";
// The Linux helper's one name for a full LU install (from v1.24.2).
const FULL_INSTALL_PROFILE = "lu-full-install-market";
// v1.24 / v1.24.1 named such a build after the release; the newer helper still accepts it.
const RELEASE_NAMED_PROFILE = /^lu-\d{6}\.\d+-market$/;
const NATIVE_RECEIPT = "market-server.lu-build.json";
const NATIVE_SCHEMA = "lu.market-build.v1";

function sha256File(file) {
  return require("./fileHash").sha256FileStream(file);
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
}

/**
 * The market build inputs, the same set the Linux compatibility helper hashes
 * (build_input_records): Cargo.toml, Cargo.lock, build.rs at the top, and every .rs,
 * Cargo.toml and build.rs under src/ and crates/. Sorted by path.
 */
function buildInputs(installRoot) {
  const root = path.join(path.resolve(installRoot), ...MARKET_DIR.split("/"));
  const files = new Set();
  for (const rel of ["Cargo.toml", "Cargo.lock", "build.rs"]) {
    const p = path.join(root, rel);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) files.add(p);
  }
  for (const sub of ["src", "crates"]) {
    const found = [];
    walk(path.join(root, sub), found);
    for (const p of found) {
      const name = path.basename(p);
      if (name.endsWith(".rs") || name === "Cargo.toml" || name === "build.rs") files.add(p);
    }
  }
  return [...files].map((p) => ({ abs: p, path: path.relative(root, p).split(path.sep).join("/") }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The helper's source digest: sha256 of "path SHA256" lines joined by \n, upper case. The per-file
 * hashes are upper case too (helper sha256_file().upper(), PowerShell Get-FileHash).
 */
function sourceDigest(installRoot) {
  return digestOf(buildInputs(installRoot));
}

function digestOf(inputs) {
  if (!inputs.length) return null;
  const payload = inputs.map((r) => `${r.path} ${sha256File(r.abs).toUpperCase()}`).join("\n");
  return crypto.createHash("sha256").update(payload).digest("hex").toUpperCase();
}

// Review note C2 (b23 #478): EnsureMarketServer.ps1 sorts with `Sort-Object FullName`, which
// compares by culture and ignores case, on `\` paths; the helper and sourceDigest sort by code
// unit on `/` paths. For names such as phantom_buy.rs / phantom_buy_tests.rs the two orders differ,
// and so would the digests, which made Windows `status` say "built from other market sources"
// after every build. The Windows check also accepts the digest in culture order. Not yet compared
// with a real Windows stamp (needs a Windows run).
const CULTURE_ORDER = new Intl.Collator("en-US", { sensitivity: "accent" });

function windowsOrderDigest(inputs) {
  const win = (r) => r.path.split("/").join("\\");
  return digestOf([...inputs].sort((a, b) => CULTURE_ORDER.compare(win(a), win(b))));
}

/** `<parent>/.evejs-linux-runtime/<sha256(absolute install path)[:16]>`, as the helper names it. */
function linuxRuntimeRoot(installRoot) {
  const abs = path.resolve(installRoot);
  const id = crypto.createHash("sha256").update(abs).digest("hex").slice(0, 16);
  return path.join(path.dirname(abs), ".evejs-linux-runtime", id);
}

function installedEvejsVersion(root) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, "config", "version.json"), "utf8")).evejsVersion;
    return v ? String(v) : null;
  } catch {
    return null;
  }
}

/** One sentence for the plan, the end-of-update text and status. */
function rebuildAdvice(installRoot, platform = process.platform) {
  if (platform === "win32") return "The next server start rebuilds it by itself (Rust needed, it takes minutes).";
  return `Rebuild it before starting the market: ${rebuildCommand(installRoot, platform)}`;
}

function quote(p) {
  return '"' + p.replace(/["$`\\]/g, "\\$&") + '"';
}

/** The exact rebuild command for this install and system. */
function rebuildCommand(installRoot, platform = process.platform) {
  const root = path.resolve(installRoot);
  if (platform === "win32") return "nothing to run: the next server start rebuilds it by itself (Rust needed, it takes minutes)";
  if (platform === "linux") {
    const coreTool = path.join(root, "tools/lu-update.js");
    if (fs.statSync(coreTool, { throwIfNoEntry: false })?.isFile()) return `node ${quote(coreTool)} build-market --install ${quote(root)}`;
    const helper = COMPAT_HELPERS.map((rel) => path.join(root, ...rel.split("/")))
      .find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
    if (helper) {
      return `python3 ${quote(helper)} prepare --repo ${quote(root)} --cargo "$HOME/.cargo/bin/cargo"` +
        "   (the same as the Linux installer's 'Prepare/Verify Runtime Compatibility')";
    }
    return `cargo build --release --locked --manifest-path ${quote(path.join(root, ...MARKET_DIR.split("/"), "Cargo.toml"))}`;
  }
  return `cd ${quote(path.join(root, ...MARKET_DIR.split("/")))} && cargo build --release --locked`;
}

/**
 * state: "current" | "out-of-date" | "not-built" | "no-sources".
 * options: { platform (default process.platform) }.
 * Returns { state, how, digest, command, lines }.
 */
function marketProgramStatus(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const platform = options.platform || process.platform;
  const inputs = buildInputs(root);
  if (!inputs.length) return { state: "no-sources", how: null, digest: null, command: null, lines: [] };
  const command = rebuildCommand(root, platform);
  const digest = sourceDigest(root);
  const outOfDate = (why) => ({ state: "out-of-date", how: why.how, digest, command, lines: [
    `Market program out of date: ${why.text}. ${rebuildAdvice(root, platform)}`,
  ] });

  const runtime = linuxRuntimeRoot(root);
  if (platform === "linux" && fs.existsSync(path.join(runtime, "market-builds"))) {
    const buildJson = path.join(runtime, "market-builds", digest.toLowerCase(), "build.json");
    if (fs.existsSync(buildJson)) {
      let build = null;
      try {
        build = JSON.parse(fs.readFileSync(buildJson, "utf8"));
      } catch { /* unreadable: the launcher refuses it too */ }
      const evejs = installedEvejsVersion(root);
      if (!build) return outOfDate({ how: "linux-launcher", text: "the Linux launcher's build record for these sources is unreadable" });
      if (evejs && build.evejsVersion && String(build.evejsVersion) !== evejs) {
        return outOfDate({ how: "linux-launcher", text: `the Linux launcher's build is for EveJS ${build.evejsVersion}, this install is EveJS ${evejs}` });
      }
      return { state: "current", how: "linux-launcher", digest, command, lines: ["Market program: built for these market sources."] };
    }
    return outOfDate({ how: "linux-launcher", text: "the Linux launcher has no build of these market sources and will refuse to start the market" });
  }

  const exe = path.join(root, ...MARKET_DIR.split("/"), "target", "release", platform === "win32" ? "market-server.exe" : "market-server");
  if (platform === "win32") {
    const stamp = path.join(root, ...MARKET_DIR.split("/"), "target", "release", "market-server.sources.sha256");
    let built = null;
    try {
      built = fs.readFileSync(stamp, "utf8").trim().toUpperCase();
    } catch { /* no stamp */ }
    if (fs.existsSync(exe) && (built === digest || built === windowsOrderDigest(inputs))) {
      return { state: "current", how: "windows-stamp", digest, command, lines: ["Market program: built for these market sources."] };
    }
    return outOfDate({ how: "windows-stamp", text: fs.existsSync(exe) ? "it was built from other market sources" : "it is not built yet" });
  }
  if (fs.existsSync(exe)) {
    const built = fs.statSync(exe).mtimeMs;
    const newest = inputs.reduce((m, r) => Math.max(m, fs.statSync(r.abs).mtimeMs), 0);
    if (newest > built) {
      const text = platform === "win32"
        ? "its sources are newer than the program (StartMarketServer.bat rebuilds it at the next start when Rust is installed)"
        : "its sources are newer than the program";
      return outOfDate({ how: "target-release", text });
    }
    return { state: "current", how: "target-release", digest, command, lines: ["Market program: newer than its sources."] };
  }
  return { state: "not-built", how: null, digest, command, lines: [`Market program: not built in this install yet. Build it with: ${command}`] };
}

function regularFile(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular build artifact: ${file}`);
  return info;
}

function buildReceipt(file) {
  if (regularFile(file).size > 1024 * 1024) throw new Error("Market build receipt is too large");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function exactHash(value) { return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value); }

function nativeLocation(root, platform) {
  const directory = path.join(root, MARKET_DIR, "target/release");
  return { directory, binary: path.join(directory, platform === "win32" ? "market-server.exe" : "market-server"),
    receiptPath: path.join(directory, NATIVE_RECEIPT) };
}

function verifyNativeBuild(root, platform, digest) {
  const location = nativeLocation(root, platform);
  if (!fs.existsSync(location.receiptPath)) return null;
  const receipt = buildReceipt(location.receiptPath);
  regularFile(location.binary);
  if (receipt.schema !== NATIVE_SCHEMA || receipt.repo !== root || receipt.platform !== platform ||
      !installedEvejsVersion(root) || receipt.evejsVersion !== installedEvejsVersion(root) ||
      receipt.binary !== fs.realpathSync.native(location.binary) || receipt.sourceDigest !== digest ||
      !exactHash(receipt.binarySha256) || sha256File(location.binary) !== receipt.binarySha256.toLowerCase()) {
    throw new Error("The native Market build receipt differs from this root/version/source/binary");
  }
  return { ...location, binarySha256: receipt.binarySha256.toLowerCase(), how: "lu-native-receipt" };
}

// The helper's own mode/profile pairs (classify): a stock install, the direct LU install
// the Linux launcher makes (classify_direct_lu: "integrated-lu", direct-lu-dev-v<EveJS>-market),
// or a full LU install (classify_lu_full_install: "integrated-lu", one name or a release name),
// only where that install's record is. Each mode accepts only its own profiles.
function compatibilityProfileMatches(receipt, evejs, root) {
  if (receipt.mode === "integrated-lu") {
    if (receipt.marketProfile === FULL_INSTALL_PROFILE || RELEASE_NAMED_PROFILE.test(receipt.marketProfile)) {
      return Boolean(fs.statSync(path.join(root, LU_INSTALL_RECORD_REL), { throwIfNoEntry: false })?.isFile());
    }
    return receipt.marketProfile === `direct-lu-dev-v${evejs}-market`;
  }
  return ["stock", "stock-loader-lu-disabled"].includes(receipt.mode) && receipt.marketProfile === `stock-v${evejs}-market`;
}

function verifyCompatibilityBuild(root, digest) {
  // Published evejs-linux-setup v1.20 helper: validate_cached_build (277–301)
  // and prepare's record (414–432). This is NOT launcher-market-builds schema2.
  // https://github.com/Daghie/evejs-linux-setup/blob/v1.20/evejs-linux-lu-compat.py
  const directory = path.join(linuxRuntimeRoot(root), "market-builds", digest.toLowerCase());
  const receiptPath = path.join(directory, "build.json");
  if (!fs.existsSync(receiptPath)) return null;
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("The Market cache directory is redirected");
  const receipt = buildReceipt(receiptPath), binary = path.join(directory, "market-server");
  regularFile(binary);
  const evejs = installedEvejsVersion(root);
  if (receipt.schema !== "evejs-linux-market-runtime/1" || receipt.repo !== root || !evejs || receipt.evejsVersion !== evejs ||
      !compatibilityProfileMatches(receipt, evejs, root) ||
      typeof receipt.sourceDigest !== "string" || receipt.sourceDigest.toUpperCase() !== digest || receipt.binary !== binary ||
      !exactHash(receipt.binarySha256) || sha256File(binary) !== receipt.binarySha256.toLowerCase()) {
    throw new Error("The compatibility Market build receipt differs from this root/version/profile/source/binary");
  }
  fs.accessSync(binary, fs.constants.X_OK);
  return { binary, receiptPath, binarySha256: receipt.binarySha256.toLowerCase(), how: "linux-compatibility-cache" };
}

function probeWriter(binary, options) {
  const result = (options.runBinary || spawnSync)(binary, ["--writer-fence-capability"], { cwd: path.dirname(binary), encoding: "utf8", timeout: 10000, windowsHide: true });
  const capability = JSON.parse(result.stdout);
  if (result.status !== 0 || capability.protocol !== 1 || capability.ownerRole !== "market" ||
      capability.commitFence !== "sqlite-commit-hook" || capability.replacement !== "refuse-existing") throw new Error("The Market binary does not implement LU writer fencing");
  return capability;
}

function checkWriterFenceBaseline(installRoot, options = {}) {
  const platform = options.platform || process.platform;
  const refusal = { ok: false, code: "LU_WRITER_BASELINE_UNSUPPORTED",
    message: "This installed market program has no verified LU writer-fencing capability. A preserving upgrade cannot exclude writes from an older binary.",
    next: "Stop every LU/market process and run 'node tools/lu-update.js build-market --install <your install>', then retry. Keep the saved world; no reset is required." };
  try {
    const root = fs.realpathSync.native(path.resolve(installRoot));
    const source = path.join(root, MARKET_DIR, "crates/market-common/src/store_fence.rs");
    if (!fs.existsSync(source) || !/WRITER_FENCE_PROTOCOL\s*:\s*u32\s*=\s*1/.test(fs.readFileSync(source, "utf8"))) return refusal;
    const { binary } = nativeLocation(root, platform), digest = sourceDigest(root);
    let proof = verifyNativeBuild(root, platform, digest);
    if (!proof && platform === "linux") {
      proof = verifyCompatibilityBuild(root, digest);
      if (proof && fs.existsSync(binary) && sha256File(binary) !== proof.binarySha256) throw new Error("An additional native Market binary is not covered by the verified cache receipt");
    }
    if (!proof && platform === "win32") {
      if (!fs.existsSync(binary) && fs.existsSync(path.join(root, "tools/ServerStack/EnsureMarketServer.ps1"))) return { ok: true, protocol: 1, state: "build-before-serve" };
      if (fs.existsSync(binary) && marketProgramStatus(root, { platform }).state === "current") proof = { binary, binarySha256: sha256File(binary), how: "windows-source-stamp" };
    }
    if (!proof) return refusal;
    const capability = probeWriter(proof.binary, options);
    if (sha256File(proof.binary) !== proof.binarySha256 || sourceDigest(root) !== digest) throw new Error("Market build evidence changed during the capability check");
    return { ok: true, ...capability, ...proof, state: "verified" };
  } catch (error) {
    return { ...refusal, detail: error.message };
  }
}

function buildSourceSnapshot(root) {
  const marketRoot = path.join(root, MARKET_DIR), prefix = marketRoot + path.sep;
  if (fs.realpathSync.native(marketRoot) !== marketRoot) throw new Error("The native Market source directory is redirected");
  const records = buildInputs(root).map(input => {
    regularFile(input.abs);
    if (!fs.realpathSync.native(input.abs).startsWith(prefix)) throw new Error("A Market build input escapes its source tree");
    const stamp = () => {
      const st = fs.statSync(input.abs, { bigint: true });
      return [st.size, st.mtimeNs, st.ctimeNs, st.ino, st.dev].map(String);
    };
    const before = stamp(), hash = sha256File(input.abs).toUpperCase();
    if (JSON.stringify(stamp()) !== JSON.stringify(before)) throw new Error("A Market build input changed while inspected");
    return { path: input.path, hash, stamp: before };
  });
  if (!records.length) throw new Error("No native Market source inputs were found");
  const payload = records.map(record => `${record.path} ${record.hash}`).join("\n");
  return { digest: crypto.createHash("sha256").update(payload).digest("hex").toUpperCase(),
    frozen: JSON.stringify(records) };
}

function assertNativeTarget(root, platform) {
  const location = nativeLocation(root, platform);
  for (const directory of [path.dirname(location.directory), location.directory]) {
    try {
      const st = fs.lstatSync(directory);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync.native(directory) !== directory) throw new Error("The native Market target directory is redirected");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return location;
}

function runCargoChild(command, args, options) {
  return new Promise((resolve) => {
    let output = "", timedOut = false;
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const collect = (chunk) => {
      const text = String(chunk);
      output = (output + text).slice(-65536);
      try { options.onOutput?.(text); } catch { /* diagnostics do not change build results */ }
    };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 60 * 60 * 1000);
    timer.unref();
    child.once("error", (error) => { clearTimeout(timer); resolve({ code: null, output: output + error.message }); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, output: timedOut ? output + "\nCargo timed out" : output }); });
  });
}

function writeNativeReceipt(file, receipt) {
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let fd, created = false;
  try {
    fd = fs.openSync(temporary, "wx", 0o600); created = true;
    fs.writeFileSync(fd, JSON.stringify(receipt, null, 2) + "\n"); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    renameWithRetry(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created && fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

/** Explicit operator build, never implicit during update. The CLI owns stopped-
 * process checks/locking. Async Cargo writes ONLY the fixed native target tree.
 * options: { platform?, onOutput?(chunk), runCargo?(command,args,options), runBinary? }.
 * runCargo is an async external-process seam returning {code,signal?,output?}.
 */
async function buildNativeMarket(installRoot, options = {}) {
  let output = "";
  try {
    const root = fs.realpathSync.native(path.resolve(installRoot)), platform = options.platform || process.platform;
    const version = installedEvejsVersion(root);
    if (!version) throw new Error("The installation has no EveJS version identity");
    const before = buildSourceSnapshot(root), location = assertNativeTarget(root, platform);
    const source = path.join(root, MARKET_DIR, "crates/market-common/src/store_fence.rs");
    if (!/WRITER_FENCE_PROTOCOL\s*:\s*u32\s*=\s*1/.test(fs.readFileSync(source, "utf8"))) throw new Error("The Market source does not declare LU writer fencing");
    const target = path.dirname(location.directory);
    const args = ["build", "--release", "--locked", "--bin", "market-server", "--target-dir", target];
    const built = await (options.runCargo || runCargoChild)("cargo", args,
      { cwd: path.join(root, MARKET_DIR), env: { ...process.env, CARGO_TARGET_DIR: target }, onOutput: options.onOutput });
    output = String(built?.output || "").slice(-65536);
    if (!built || built.code !== 0 || built.signal) return { ok: false, code: "LU_MARKET_BUILD_FAILED", message: "Cargo did not complete the native Market build.", output };
    if (buildSourceSnapshot(root).frozen !== before.frozen) return { ok: false, code: "LU_MARKET_BUILD_INPUTS_CHANGED", message: "Market inputs changed while Cargo ran; no build receipt was adopted.", output };
    assertNativeTarget(root, platform); regularFile(location.binary);
    const binarySha256 = sha256File(location.binary), capability = probeWriter(location.binary, options);
    if (sha256File(location.binary) !== binarySha256 || buildSourceSnapshot(root).frozen !== before.frozen || installedEvejsVersion(root) !== version) {
      return { ok: false, code: "LU_MARKET_BUILD_INPUTS_CHANGED", message: "Market evidence changed while the binary capability was checked; no receipt was adopted.", output };
    }
    const receipt = { schema: NATIVE_SCHEMA, repo: root, evejsVersion: version, platform,
      sourceDigest: before.digest, binary: fs.realpathSync.native(location.binary), binarySha256, createdAt: new Date().toISOString() };
    writeNativeReceipt(location.receiptPath, receipt);
    return { ok: true, ...location, sourceDigest: before.digest, binarySha256, capability, receipt, output };
  } catch (error) {
    return { ok: false, code: "LU_MARKET_BUILD_REFUSED", message: error.message, output };
  }
}

module.exports = { buildInputs, sourceDigest, windowsOrderDigest, linuxRuntimeRoot, rebuildCommand, rebuildAdvice,
  marketProgramStatus, checkWriterFenceBaseline, buildNativeMarket, probeWriter, NATIVE_RECEIPT, MARKET_DIR,
  COMPAT_HELPERS, LU_INSTALL_RECORD_REL, FULL_INSTALL_PROFILE, RELEASE_NAMED_PROFILE };
