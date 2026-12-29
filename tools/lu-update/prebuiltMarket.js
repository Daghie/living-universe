"use strict";

// fw5 piece G: the prebuilt market binary (DESIGN-update-5min-20261215.md, sec 2.1 market line,
// sec 2.3 row 14, sec 3 row G). A release may carry a market-server binary built from its own
// market sources at release time; an update then switches it in by copy + hash instead of a
// Cargo rebuild, and the plan says the update class is fast because of it.
//
// Three parts, all file-level (no store is opened, no SQL runs):
//  - matchPrebuiltMarket: is the package's prebuilt entry this install's? Binds by source digest
//    (marketProgram.sourceDigest of the package), platform/arch and the shipped binary's sha256.
//    A wrong digest or a missing platform is "no prebuilt" -> the update runs the full path with
//    today's rebuild advice (rows G1, G6); a manifest that lies about its own files refuses the
//    update before any write (row G2, like a release with a broken release marker).
//  - installPrebuiltMarket: the fast flow's step 4c hook (named in the design's shared interface).
//    Probes the shipped binary's writer-fence capability before any write, saves the old native
//    binary + receipt into the backup's program part (so the existing undo/recover restores them
//    byte for byte), places the new native binary + native receipt, and writes the Linux
//    compatibility cache build the launcher starts the market from - in the helper's own schema,
//    so marketProgramStatus and checkWriterFenceBaseline accept it unchanged. The end state is
//    re-verified through those two real functions before the step reports success (row G4).
//  - buildPrebuiltMarket: the release-side builder step behind tools/lu-update/make-prebuilt.js
//    (cargo build --release --locked of the release's externalservices/market-server, then the
//    manifest 'market' entry; piece F owns the 'nodeModules' entry of the same manifest).
//
// The created cache directory lives OUTSIDE the install (<parent>/.evejs-linux-runtime/<id>/
// market-builds/<digest>), where no undo reaches: the install records it in the backup's
// program.json under "prebuiltMarket" (and hands the same record to the flow's state), and the undo
// side calls undoPrebuiltMarket with that record - it removes the directory only while its
// receipt still matches this install's record, never blind (row G5).
//
// marketProgram.js carries exactly one change from this piece (DESIGNER INTERFACE RULING 1 R4):
// probeWriter is exported, and the install/builder probe call it - no duplicated capability
// contract. verifyCompatibilityBuild stays private, so the cache-receipt validation below
// (compatReceiptProblem) mirrors its exact acceptance contract with the source named; any
// change there must be mirrored (rows G3, G4 bite).

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { renameWithRetry } = require("./atomicFile.js");
const marketProgram = require("./marketProgram.js");
const stamp = require("./stamp.js");
const { toAbs, sha256File, writeTextAtomic } = require("./fullTree.js");

const MANIFEST_REL = "prebuilt/manifest.json";
const MANIFEST_SCHEMA = "lu-prebuilt.v1";
const NATIVE_SCHEMA = "lu.market-build.v1"; // marketProgram.NATIVE_SCHEMA (same value, re-declared for the receipt writer)
const COMPAT_SCHEMA = "evejs-linux-market-runtime/1"; // the Linux compatibility helper's build record
const MARKET_DIR = marketProgram.MARKET_DIR;
const PROGRAM_FILE = "program.json";
const PROGRAM_DIR = "program";

// The helper's classify markers (evejs-linux-lu-compat.py v1.21-lu-dev, classify /
// classify_direct_lu): the direct-LU receipts and the older loader mod name a mode/profile;
// the installer-managed integrated marker and the X-Patch state are REFUSED by classify, so
// no edition names a pair for them (fw5 review G, finding 1).
const DIRECT_LU_INSTALL = "_local/living-universe-direct-deploy/install.json";
const DIRECT_LU_MANAGED = "_local/living-universe-direct-deploy/managed-install.json";
const INTEGRATED_LU_INSTALL = "_local/evejs-linux-integrated-lu/install.json";
const XPATCH_INSTALL = "_local/x-eve-patch/install.json";
const LOADER_LU_REL = "mods/x-eve-living-universe/loader.js";

function exactHash(value) { return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value); }

function regularFile(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular file: ${file}`);
  return info;
}

/** marketProgram.installedEvejsVersion is not exported; same file, same field. */
function installedEvejsVersion(root) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, "config", "version.json"), "utf8")).evejsVersion;
    return v ? String(v) : null;
  } catch {
    return null;
  }
}

function short(hash) { return String(hash || "").slice(0, 12); }

/** A full LU install, as the helper's classify sees it: the LU installer's record, and neither an
 *  integrated marker nor an X-Patch state (classify refuses both first). */
function isFullInstall(root) {
  return Boolean(fs.statSync(path.join(root, marketProgram.LU_INSTALL_RECORD_REL), { throwIfNoEntry: false })?.isFile()) &&
    !fs.existsSync(path.join(root, INTEGRATED_LU_INSTALL)) && !fs.existsSync(path.join(root, XPATCH_INSTALL));
}

/** The name the folder's own helper wants for a full LU install, read from its text; null when the
 *  text has neither (or cannot be read): a helper this tool does not know. v1.24.2 on: one name.
 *  v1.24 / v1.24.1: a name with the release, compared exactly. No helper file: nothing reads the
 *  name, the current one is written. */
function fullInstallProfile(root, release) {
  const file = marketProgram.COMPAT_HELPERS.map((rel) => path.join(root, ...rel.split("/")))
    .find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!file) return marketProgram.FULL_INSTALL_PROFILE;
  let helper = "";
  try { helper = fs.readFileSync(file, "utf8"); } catch { /* not known */ }
  if (helper.includes(`"${marketProgram.FULL_INSTALL_PROFILE}"`)) return marketProgram.FULL_INSTALL_PROFILE;
  if (release && helper.includes("lu-{stamp['luRelease']}-market")) return `lu-${release}-market`;
  return null;
}

/** luRelease of the PACKAGE stamp: the market step runs before the new stamp is written. */
function packageRelease(pkg) {
  return stamp.readStamp(pkg).stamp.luRelease;
}

// ---------------------------------------------------------------------------------------------
// The mode/profile pair the compatibility helper would write for THIS install. Mirrors its
// classify, in its order: a full install (isFullInstall) whose helper is known
// -> classify_lu_full_install ("integrated-lu", fullInstallProfile above); direct-deploy receipts
// -> classify_direct_lu ("integrated-lu" / direct-lu-dev-v<evejs>-market); loader mod ->
// "stock-loader-lu-disabled", otherwise "stock" / stock-v<evejs>-market. An installer-managed
// integrated marker or an X-Patch state has NO pair - classify refuses both - so this returns an
// error the install refuses on. marketProgram.compatibilityProfileMatches accepts exactly these
// pairs, and the launcher's validate_cached_build compares them against its own classify, so a pair
// it disagrees with would leave the market unable to start. A full install whose helper is NOT known
// gets the pair a folder without the installer's record would get (what this tool always wrote), and
// launcherNameWarning says so. release: the release being installed.
function marketModeProfile(root, evejs, release) {
  const profile = isFullInstall(root) && fullInstallProfile(root, release);
  if (profile) {
    return { mode: "integrated-lu", marketProfile: profile, label: `Living Universe ${release} on EveJS ${evejs}` };
  }
  const hasDirectInstall = fs.existsSync(path.join(root, DIRECT_LU_INSTALL));
  const hasDirectManaged = fs.existsSync(path.join(root, DIRECT_LU_MANAGED));
  if (hasDirectInstall !== hasDirectManaged) {
    return { error: "the direct Living Universe receipts are incomplete, so the compatibility helper cannot classify this install" };
  }
  if (hasDirectInstall) {
    let commit = "";
    try {
      commit = String(JSON.parse(fs.readFileSync(path.join(root, DIRECT_LU_INSTALL), "utf8")).source?.candidateCommit || "");
    } catch { /* the launcher refuses an unreadable receipt too */ }
    return { mode: "integrated-lu", marketProfile: `direct-lu-dev-v${evejs}-market`,
      label: `Living Universe dev ${commit.slice(0, 12)} on EveJS ${evejs} (direct)` };
  }
  // The helper's classify REFUSES the installer-managed integrated marker before it ever names a
  // mode/profile (v1.21-lu-dev, classify: "Installer-managed Integrated Living Universe state is
  // present ... Nothing was changed"); only classify_direct_lu writes the integrated-lu pair, and
  // only for direct-deploy receipts. Inventing the pair here would leave a launcher-unusable
  // cache while this step reports success, so the install refuses like the X-Patch branch
  // (fw5 review G, finding 1).
  if (fs.existsSync(path.join(root, INTEGRATED_LU_INSTALL))) {
    return { error: "the installer-managed Integrated Living Universe state is unsupported by the compatibility helper" };
  }
  if (fs.existsSync(path.join(root, XPATCH_INSTALL))) {
    return { error: "the X-Patch Living Universe state is unsupported by the compatibility helper" };
  }
  if (fs.existsSync(path.join(root, LOADER_LU_REL))) {
    return { mode: "stock-loader-lu-disabled", marketProfile: `stock-v${evejs}-market`,
      label: `Stock EveJS ${evejs} (older loader Living Universe preserved but disabled)` };
  }
  return { mode: "stock", marketProfile: `stock-v${evejs}-market`, label: `Stock EveJS ${evejs}` };
}

// ---------------------------------------------------------------------------------------------
// Match: is the package's prebuilt market entry this install's? Read-only.

function readManifest(packageRoot) {
  const file = path.join(packageRoot, ...MANIFEST_REL.split("/"));
  if (!fs.existsSync(file)) return { absent: true };
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* damaged below */ }
  if (!manifest || typeof manifest !== "object" || manifest.schema !== MANIFEST_SCHEMA) {
    return { damaged: `${MANIFEST_REL} is not a ${MANIFEST_SCHEMA} manifest` };
  }
  if (!Array.isArray(manifest.market)) return { damaged: `${MANIFEST_REL} has no market array` };
  return { manifest };
}

function safeRel(rel) {
  return typeof rel === "string" && rel !== "" && !rel.includes("\\") && !rel.includes("\0") && !rel.startsWith("/") &&
    !/^[A-Za-z]:/.test(rel) && rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * matchPrebuiltMarket({ packageRoot, platform, arch }) -> { ok: true, entry, manifest, binary,
 *   sha256, sourceDigest } | { ok: false, damaged?: true, code, reason | (message, next) }.
 * PREBUILT_MARKET_ABSENT: no usable prebuilt for this machine/sources -> the caller keeps the
 * full class and today's rebuild advice. PREBUILT_MARKET_DAMAGED: the release's manifest and
 * its own files disagree -> the update refuses before any write.
 */
function matchPrebuiltMarket({ packageRoot, installRoot, platform = process.platform, arch = process.arch, deps } = {}) {
  const pkg = path.resolve(packageRoot);
  const absent = (reason) => ({ ok: false, code: "PREBUILT_MARKET_ABSENT", reason });
  const damaged = (message) => ({ ok: false, damaged: true, code: "PREBUILT_MARKET_DAMAGED", message,
    next: "Use an intact LU release; its prebuilt manifest and its files disagree." });
  if (platform !== "linux") {
    return absent(`there is no prebuilt market binary for ${platform}; the prebuilt install is built for Linux`);
  }
  const m = readManifest(pkg);
  if (m.absent) return absent("the release carries no prebuilt/manifest.json");
  if (m.damaged) return damaged(m.damaged);
  const entries = m.manifest.market.filter((e) => e && e.platform === platform && e.arch === arch);
  if (!entries.length) return absent(`there is no prebuilt market binary for ${platform} ${arch}`);
  if (entries.length > 1) return damaged(`more than one market entry for ${platform} ${arch}`);
  const entry = entries[0];
  if (!safeRel(entry.binary)) return damaged("the market entry names no safe binary path");
  const digest = marketProgram.sourceDigest(pkg);
  if (!digest) return damaged("the release has no readable market build inputs");
  if (String(entry.sourceDigest || "").toUpperCase() !== digest) {
    return absent(`the prebuilt market binary was built from other sources (manifest ${short(entry.sourceDigest)}, this release ${short(digest)})`);
  }
  const binary = path.join(pkg, ...entry.binary.split("/"));
  const info = fs.lstatSync(binary, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.isSymbolicLink()) return damaged(`the manifest lists ${entry.binary}, but the release does not carry it as a regular file`);
  if (!exactHash(entry.sha256) || sha256File(binary) !== entry.sha256.toLowerCase()) {
    return damaged(`${entry.binary} does not match the manifest's sha256`);
  }
  // The update's class check passes deps: run the capability probe there too. A binary this system
  // cannot start (older glibc, wrong processor, lost exec bit, noexec disk) must give the full class
  // and the local build, not a fast update that fails at the market step and is put back every time.
  if (deps) {
    try { marketProgram.probeWriter(binary, { runBinary: deps.runBinary }); }
    catch { return absent("the release's prebuilt market program does not start on this system or is not an LU market program"); }
    // What would refuse the install step would refuse it on every try: say so now.
    const conflict = installRoot && cacheConflict(installRoot, pkg, digest, deps);
    if (conflict) return absent(conflict);
  }
  return { ok: true, entry, manifest: m.manifest, binary, sha256: sha256File(binary), sourceDigest: digest };
}

// ---------------------------------------------------------------------------------------------
// Install: the fast flow's step 4c. Every fact is re-verified at write time, and the writer-fence
// capability of the shipped binary is probed before the first write (marketProgram.probeWriter,
// exported for this piece by DESIGNER INTERFACE RULING 1 R4; no duplicated contract here).

function placeFile(target, { source, mode }) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.lu-update-new`;
  fs.copyFileSync(source, tmp);
  const m = mode !== undefined ? mode : fs.statSync(source).mode & 0o777;
  try { fs.chmodSync(tmp, m); } catch { /* modes are kept where the file system allows it */ }
  renameWithRetry(tmp, target);
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** No directory in the chain may be redirected (marketProgram.assertNativeTarget's rule). */
function assertNotRedirected(dir, root) {
  let current = path.resolve(dir);
  const top = path.resolve(root);
  while (current !== top && current !== path.dirname(top)) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync.native(current) !== current)) {
      throw new Error(`The directory ${current} is redirected`);
    }
    current = path.dirname(current);
  }
}

/** The acceptance contract of the compatibility cache receipt: marketProgram.verifyCompatibilityBuild
 *  plus the helper's validate_cached_build (repo, digest, profile, binary path, sha), re-implemented
 *  because verifyCompatibilityBuild is not exported. Returns null when the receipt is valid. */
function compatReceiptProblem(dir, { root, digest, evejs, mode }) {
  const receiptPath = path.join(dir, "build.json");
  if (!fs.existsSync(receiptPath)) return "no build.json";
  let receipt = null;
  try { receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")); } catch { return "build.json is unreadable"; }
  const binary = path.join(dir, "market-server");
  const info = fs.lstatSync(binary, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return "no market-server binary";
  if (receipt.schema !== COMPAT_SCHEMA) return `schema is ${receipt.schema}`;
  if (receipt.repo !== root) return "repo differs";
  if (String(receipt.evejsVersion) !== evejs) return "evejsVersion differs";
  const sameName = receipt.marketProfile === mode.marketProfile ||
    (mode.marketProfile === marketProgram.FULL_INSTALL_PROFILE && marketProgram.RELEASE_NAMED_PROFILE.test(receipt.marketProfile));
  if (receipt.mode !== mode.mode || !sameName) return "mode/profile differs";
  if (String(receipt.sourceDigest || "").toUpperCase() !== digest) return "sourceDigest differs";
  if (receipt.binary !== binary) return "binary path differs";
  if (!exactHash(receipt.binarySha256)) return "binarySha256 is not a hash";
  if (sha256File(binary) !== String(receipt.binarySha256).toLowerCase()) return "binarySha256 differs from the binary";
  try { fs.accessSync(binary, fs.constants.X_OK); } catch { return "binary is not executable"; }
  return null;
}

/** Why the install step would refuse, as the plan's reason; null when it would not. */
function cacheConflict(installRoot, pkg, digest, deps) {
  const root = fs.realpathSync.native(path.resolve(installRoot));
  const evejs = installedEvejsVersion(pkg);
  if (!evejs) return null; // the install step names it
  const mode = marketModeProfile(root, evejs, packageRelease(pkg));
  // With or without a cache: said here, before any write, or the update is put back on every try.
  if (mode.error) return `the market build record for this folder cannot be named: ${mode.error}`;
  const dir = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", digest.toLowerCase());
  if (!fs.existsSync(dir)) return null;
  let problem = compatReceiptProblem(dir, { root, digest, evejs, mode });
  if (!problem) {
    try { marketProgram.probeWriter(path.join(dir, "market-server"), deps); return null; }
    catch { problem = "its program fails the writer-fence probe"; }
  }
  return `the launcher's market-builds folder holds a build of these sources that does not fit this install: ${problem}`;
}

// An older helper in a full install starts no market under any name, so the words ask for the current Setup.
const LAUNCHER_NAME_WARNING = "The market may not start until you have run the current Linux Setup (v1.24.2 or newer) and chosen " +
  "'Prepare/verify runtime compatibility' for this folder: its launcher helper may not accept the market build record.";

/** The words for the plan and the result when the folder's helper may not accept the market record
 *  this update leaves, else null. Either the helper is not known, or it wants the release's own name
 *  (v1.24 / v1.24.1) and the launcher already holds a build of the release's sources under another:
 *  with unchanged sources that record stays. Read-only; ask before the update writes anything. */
function launcherNameWarning({ installRoot, packageRoot, platform = process.platform }) {
  if (platform !== "linux") return null;
  const root = fs.realpathSync.native(path.resolve(installRoot));
  if (!isFullInstall(root)) return null;
  const pkg = path.resolve(packageRoot);
  const name = fullInstallProfile(root, packageRelease(pkg));
  if (name === marketProgram.FULL_INSTALL_PROFILE) return null;
  if (name) {
    const digest = marketProgram.sourceDigest(pkg);
    const record = digest && path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", digest.toLowerCase(), "build.json");
    if (!record || !fs.existsSync(record)) return null;
    try {
      if (JSON.parse(fs.readFileSync(record, "utf8")).marketProfile === name) return null;
    } catch { /* unreadable: warn */ }
  }
  return LAUNCHER_NAME_WARNING;
}

function nativeLocation(root, platform) {
  const directory = path.join(root, MARKET_DIR, "target", "release");
  return { directory,
    binary: path.join(directory, platform === "win32" ? "market-server.exe" : "market-server"),
    receipt: path.join(directory, marketProgram.NATIVE_RECEIPT) };
}

function appendProgramEntry(backupPath, { files, created, prebuiltMarket }) {
  const file = path.join(backupPath, PROGRAM_FILE);
  let program = null;
  try { program = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* named below */ }
  if (!program || typeof program !== "object" || !Array.isArray(program.files)) {
    throw new Error(`The pre-update backup ${backupPath} has no readable ${PROGRAM_FILE} program part`);
  }
  for (const entry of files || []) {
    if (!program.files.some((f) => f.path === entry.path)) program.files.push(entry);
  }
  if (Array.isArray(created)) {
    for (const rel of created) {
      if (!program.created.includes(rel) && !program.files.some((f) => f.path === rel)) program.created.push(rel);
    }
  }
  if (prebuiltMarket) program.prebuiltMarket = prebuiltMarket;
  writeJsonAtomic(file, program);
  return program;
}

/**
 * installPrebuiltMarket({ installRoot, packageRoot, entry?, backupPath, platform?, arch?,
 *   onCreated?, onStatePatch?, log?, onStep?, runBinary? }) -> { ok: true, ...record, ms } |
 *   { ok: false, code, message, next }.
 * The fast flow (piece A's fastUpdate.js) calls this after the program files are applied, with
 * the pinned pre-update backup path whose program part saveProgram already wrote. onCreated(rel)
 * feeds the flow's created-file tracker (the state file's created list, so recover cleans a crash);
 * the same entries are appended to the backup's program.json so undo-update removes them. The
 * digest-dir record is handed to onStatePatch (state key "prebuiltMarket") and stored in the
 * program part under "prebuiltMarket" for the undo side (undoPrebuiltMarket).
 */
function installPrebuiltMarket(input = {}) {
  const startedAt = Date.now();
  const refuse = (code, message, next) => ({ ok: false, code, message, next });
  let root = null;
  try {
    root = fs.realpathSync.native(path.resolve(input.installRoot));
    const pkg = path.resolve(input.packageRoot);
    const platform = input.platform || process.platform;
    const arch = input.arch || process.arch;
    const backupPath = path.resolve(input.backupPath);
    const log = typeof input.log === "function" ? input.log : () => {};
    if (platform !== "linux") {
      return refuse("PREBUILT_MARKET_PLATFORM_UNSUPPORTED",
        "The prebuilt market binary installs on Linux only.",
        `${marketProgram.rebuildAdvice(root, platform)} This update runs the full path.`);
    }

    // 1. Re-verify the package at write time: the entry the plan approved is the entry installed.
    const match = matchPrebuiltMarket({ packageRoot: pkg, platform, arch });
    if (!match.ok) {
      if (match.damaged) return refuse(match.code, match.message, match.next);
      return refuse("PREBUILT_MARKET_ABSENT",
        `The release carries no usable prebuilt market binary: ${match.reason}`,
        `${marketProgram.rebuildAdvice(root, platform)} This update runs the full path.`);
    }
    if (input.entry && (String(input.entry.sourceDigest || "") !== match.entry.sourceDigest ||
        String(input.entry.sha256 || "").toLowerCase() !== match.sha256)) {
      return refuse("PREBUILT_PACKAGE_CHANGED",
        "The release's prebuilt market entry changed after the plan was made.",
        "Run the update again.");
    }

    // 2. The installed market sources must already be the release's (the flow applied them
    //    before this step); the receipts bind to them.
    const digest = marketProgram.sourceDigest(root);
    if (!digest || digest !== match.sourceDigest) {
      return refuse("PREBUILT_MARKET_SOURCES_MISMATCH",
        "The installed market sources are not the release's, so the prebuilt binary cannot be switched in here.",
        "The program files must be applied before the market binary is installed.");
    }
    const evejs = installedEvejsVersion(root);
    if (!evejs) return refuse("PREBUILT_MARKET_NO_VERSION", "The installation has no EveJS version identity.",
      "Repair config/version.json, then run the update again.");

    // 3. The mode/profile the compatibility helper would write for THIS install.
    const mode = marketModeProfile(root, evejs, packageRelease(pkg));
    if (mode.error) {
      return refuse("PREBUILT_MARKET_MODE_UNKNOWN",
        `The compatibility cache for this install cannot be named: ${mode.error}.`,
        marketProgram.rebuildAdvice(root, platform));
    }

    // 4. Writer-fence capability of the SHIPPED binary, before any write (row G3).
    let capability = null;
    try { capability = marketProgram.probeWriter(match.binary, input); }
    catch (error) {
      return refuse("PREBUILT_MARKET_NOT_FENCED",
        `The release's prebuilt market binary does not pass the writer-fence capability probe (${error.message}).`,
        "Use an intact LU release; this update runs the full path and rebuilds the market program.");
    }
    if (sha256File(match.binary) !== match.sha256) {
      return refuse("PREBUILT_PACKAGE_CHANGED", "The release's prebuilt market binary changed while it was probed.", "Run the update again.");
    }

    // 5. Old native binary + receipt into the backup's program part: the existing putBack
    //    (undo-update, recover) restores them byte for byte, and the created list makes putBack
    //    delete files this install had to create. No new undo code for these two.
    const location = nativeLocation(root, platform);
    const nativeRel = path.relative(root, location.binary);
    const receiptRel = path.relative(root, location.receipt);
    const saved = [];
    const created = [];
    for (const rel of [nativeRel, receiptRel]) {
      const from = toAbs(root, rel);
      const info = fs.lstatSync(from, { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.isSymbolicLink())) {
        return refuse("PREBUILT_MARKET_REDIRECTED", `${rel} is not a regular file.`, marketProgram.rebuildAdvice(root, platform));
      }
      if (info) {
        const to = toAbs(path.join(backupPath, PROGRAM_DIR), rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        saved.push({ path: rel, size: info.size, mode: info.mode & 0o777, sha256: sha256File(to) });
      } else {
        created.push(rel);
      }
    }

    // 6. Track before write (update.js's own track() rule, update.js:1104): the program-part
    //    record, the created entries and the flow's state patch land BEFORE the native binary
    //    is switched and before the cache directory is created (fw5 review G, finding 2). The
    //    cache-conflict refusal below can then fire after the switch, and a crash anywhere past
    //    this point, with the pre-update binary already saved and listed in the program part,
    //    leaves the existing putBack/recover able to restore it byte for byte; a crash before
    //    the cache exists leaves a record that names a not-yet-existing directory, which undo
    //    treats as already gone. Nothing outside the install is touched before the record exists.
    const digestDir = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", match.sourceDigest.toLowerCase());
    // The record (RULING 1 R3 shape) goes into the backup program part and the flow's state for
    // the undo side (undoPrebuiltMarket).
    // fw5 G r3: the compat cache is written only into a market-builds folder that already exists
    // (the launcher's own); on an install that never had one it is skipped, so the install creates
    // no launcher folders and the status branch (target-release vs linux-launcher) does not flip.
    const buildsDir = path.dirname(digestDir);
    const cacheWanted = fs.existsSync(buildsDir);
    const createCache = cacheWanted && !fs.existsSync(digestDir);
    // The exact stage path is chosen and recorded BEFORE anything is created, so undo removes
    // exactly this path (a crash between staging and rename included) and nothing by prefix.
    const stage = createCache ? `${digestDir}.new-${crypto.randomBytes(4).toString("hex")}` : null;
    const record = { digest: match.sourceDigest, dir: digestDir, created: createCache, stage,
      oldBinary: saved.some((f) => f.path === nativeRel) ? nativeRel : null,
      oldReceipt: saved.some((f) => f.path === receiptRel) ? receiptRel : null };
    appendProgramEntry(backupPath, { files: saved, created, prebuiltMarket: record });
    for (const rel of created) {
      try { input.onCreated?.(rel); } catch { /* the flow's tracker may already know it */ }
    }
    input.onStatePatch?.({ prebuiltMarket: record });

    // 7. New native binary + native receipt, in marketProgram's own schema so
    //    checkWriterFenceBaseline's verifyNativeBuild accepts it unchanged.
    assertNotRedirected(location.directory, root);
    placeFile(location.binary, { source: match.binary, mode: 0o755 });
    const nativeReceipt = {
      schema: NATIVE_SCHEMA, repo: root, evejsVersion: evejs, platform,
      sourceDigest: match.sourceDigest, binary: fs.realpathSync.native(location.binary),
      binarySha256: match.sha256, createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(location.receipt, nativeReceipt);

    // 8. The Linux compatibility cache the launcher starts the market from. An existing valid
    //    build for these sources is kept as it is; an existing broken one is refused, never
    //    replaced: the cache lives outside the install, so no program-part undo reaches it.
    //    The refusal fires after the native switch, but the record above already put the
    //    pre-update binary into the program part, so putBack/recover restore it byte for byte.
    if (!cacheWanted) {
      log("The Linux compatibility cache was skipped: this install has no market-builds folder (the launcher has not prepared one).");
    }
    if (cacheWanted && fs.existsSync(digestDir)) {
      const problem = compatReceiptProblem(digestDir, { root, digest: match.sourceDigest, evejs, mode });
      if (problem) {
        return refuse("PREBUILT_MARKET_CACHE_CONFLICT",
          `The Linux launcher's market-builds cache already holds a build of ${match.sourceDigest.toLowerCase()} whose record does not fit this install (${problem}).`,
          `Run the installer's 'Prepare/Verify Runtime Compatibility' (or LU build-market) to replace it, then update again; this update runs the full path.`);
      }
      // A valid existing cache is kept only when its own binary also passes the writer-fence probe.
      try { marketProgram.probeWriter(path.join(digestDir, "market-server"), input); }
      catch (error) {
        return refuse("PREBUILT_MARKET_CACHE_CONFLICT",
          `The Linux launcher's market-builds cache holds a build of ${match.sourceDigest.toLowerCase()} that does not pass the writer-fence capability probe (${error.message}).`,
          `Run the installer's 'Prepare/Verify Runtime Compatibility' (or LU build-market) to replace it, then update again; this update runs the full path.`);
      }
    }
    let compatCreated = false;
    if (createCache) {
      assertNotRedirected(buildsDir, root);
      fs.mkdirSync(stage, { recursive: false });
      fs.copyFileSync(match.binary, path.join(stage, "market-server"));
      fs.chmodSync(path.join(stage, "market-server"), 0o755);
      writeJsonAtomic(path.join(stage, "build.json"), {
        schema: COMPAT_SCHEMA, createdAtUtc: new Date().toISOString(), repo: root,
        evejsVersion: evejs, mode: mode.mode, marketProfile: mode.marketProfile, label: mode.label,
        sourceDigest: match.sourceDigest, binary: path.join(digestDir, "market-server"),
        binarySha256: match.sha256.toUpperCase(), cargo: "", cargoVersion: "",
        sourcePolicy: "lu-release-prebuilt; installed source files not written",
      });
      renameWithRetry(stage, digestDir);
      compatCreated = true;
    }

    // 9. End state through the real acceptance functions, plus the cache receipt's own contract
    //    (verifyCompatibilityBuild re-validated here because the native receipt satisfies
    //    checkWriterFenceBaseline first; row G4 bites on this check).
    const cacheProblem = cacheWanted
      ? compatReceiptProblem(digestDir, { root, digest: match.sourceDigest, evejs, mode }) : null;
    if (cacheProblem) {
      return refuse("PREBUILT_MARKET_CACHE_INVALID",
        `The compatibility receipt this install wrote does not verify (${cacheProblem}).`,
        "Nothing outside the backup and the market receipts was changed; run the update again.");
    }
    const status = marketProgram.marketProgramStatus(root, { platform });
    if (status.state !== "current") {
      return refuse("PREBUILT_MARKET_NOT_CURRENT",
        `After the prebuilt install the market program is ${status.state}: ${status.lines[0] || ""}`,
        marketProgram.rebuildAdvice(root, platform));
    }
    const baselineOptions = { platform };
    if (input.runBinary) baselineOptions.runBinary = input.runBinary;
    const baseline = marketProgram.checkWriterFenceBaseline(root, baselineOptions);
    if (!baseline.ok) {
      return refuse("PREBUILT_MARKET_BASELINE_REFUSED",
        `The installed market program did not verify after the prebuilt install: ${baseline.detail || baseline.message}`,
        baseline.next);
    }

    const ms = Date.now() - startedAt;
    log(`Market program installed from the release's prebuilt binary (${short(match.sourceDigest)}, ${ms} ms).`);
    input.onStep?.("market-binary", { ms });
    return { ok: true, binarySha256: match.sha256, sourceDigest: match.sourceDigest,
      nativeBinary: nativeRel, nativeReceipt: receiptRel, cacheCreated: compatCreated,
      record, ms, capability };
  } catch (error) {
    return refuse("PREBUILT_MARKET_INSTALL_FAILED", error.message,
      "Run 'node tools/lu-update.js recover' if this happened during an update; it restores the saved program files.");
  }
}

// ---------------------------------------------------------------------------------------------
// Undo side: the created cache directory. Called by the fast undo / recover with the record the
// install wrote into the backup's program part ("prebuiltMarket"). The native binary and receipt need no
// call: putBack restores them from the program part.

/**
 * undoPrebuiltMarket(installRoot, record) -> { ok: true, removed, reason } | { ok: false, code,
 * message }. Idempotent (RULING 1 R3): removes the cache directory this update created, but
 * only the exact linuxRuntimeRoot(root)/market-builds/<digest> join recomputed from the install
 * (the record's dir must equal it), only when record.created === true, and only while the
 * directory's receipt still names this update's digest - never blind, and never a build for
 * other sources the operator's helper put there. Staged leftovers from a crash between staging
 * and rename are removed too. The native binary and receipt need no call: putBack restores them
 * from the program part (record.oldBinary / record.oldReceipt).
 */
function undoPrebuiltMarket(installRoot, record) {
  const root = fs.realpathSync.native(path.resolve(installRoot));
  const done = (removed, reason) => ({ ok: true, removed, reason });
  const invalid = (message) => ({ ok: false, code: "PREBUILT_MARKET_RECORD_INVALID", message });
  if (!record || typeof record !== "object" || record.created !== true && record.created !== false) {
    return invalid("The market prebuilt record is missing or malformed.");
  }
  const digest = String(record.digest || "").toUpperCase();
  if (!/^[a-f0-9]{64}$/i.test(digest)) return invalid("The market prebuilt record has no valid source digest.");
  const builds = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds");
  const digestDir = path.join(builds, digest.toLowerCase());
  if (record.dir !== digestDir) {
    return invalid("The record names a cache directory this install does not own.");
  }
  // The stage is exactly <digest dir>.new-<8 hex> or absent; anything else is refused.
  const stage = record.stage === undefined || record.stage === null ? null : String(record.stage);
  if (stage !== null && !new RegExp(`^${digestDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.new-[0-9a-f]{8}$`).test(stage)) {
    return invalid("The record names a staging folder this install does not own.");
  }
  if (record.created !== true) return done(false, "the cache build predates the update; left in place");
  // Only the recorded stage, never a prefix match: a crash between staging and rename leaves it.
  const stageGone = stage && fs.existsSync(stage);
  if (stageGone) fs.rmSync(stage, { recursive: true, force: true });
  if (!fs.existsSync(digestDir)) return done(Boolean(stageGone), stageGone ? "removed the staging folder a crash left" : "already gone");
  let receipt = null;
  try { receipt = JSON.parse(fs.readFileSync(path.join(digestDir, "build.json"), "utf8")); } catch { /* not ours */ }
  const ours = receipt && String(receipt.sourceDigest || "").toUpperCase() === digest;
  if (!ours) return done(false, "the cache build no longer matches the update's digest; left in place");
  fs.rmSync(digestDir, { recursive: true });
  return done(true, `removed the cache build ${digest.toLowerCase()} this update had created`);
}

// ---------------------------------------------------------------------------------------------
// Release-side builder step (behind tools/lu-update/make-prebuilt.js; piece F owns nodeModules).

/** marketProgram.runCargoChild is not exported; the same async seam shape (buildNativeMarket's). */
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

/**
 * buildPrebuiltMarket({ releaseRoot, outRoot?, platform?, arch?, targetDir?, cargoHome?,
 *   runCargo?, runBinary?, onOutput?, log? }) -> { ok: true, market: [entry], entry, sha256,
 *   sourceDigest, ms } | { ok: false, code, message, output? }.
 * Cargo build --release --locked of the release's own market sources, capability probe
 * (marketProgram.probeWriter), copy into prebuilt/market/<platform>-<arch>/, and the manifest
 * 'market' entry RETURNED for make-prebuilt.js to write (RULING 1 R1: the CLI owns the atomic
 * manifest writer). Release-side only: never part of an update. runCargo/runBinary are the
 * explicit external-process seams.
 */
async function buildPrebuiltMarket(input = {}) {
  const startedAt = Date.now();
  const refuse = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
  try {
    const releaseRoot = fs.realpathSync.native(path.resolve(input.releaseRoot));
    // The out folder may not exist yet (release CI points at a fresh prebuilt dir); it is created,
    // never assumed.
    const outRoot = path.resolve(input.outRoot || input.releaseRoot);
    fs.mkdirSync(outRoot, { recursive: true });
    const platform = input.platform || process.platform;
    const arch = input.arch || process.arch;
    const log = typeof input.log === "function" ? input.log : () => {};
    if (platform !== "linux") {
      return refuse("PREBUILT_MARKET_BUILD_PLATFORM", "Only Linux prebuilt market binaries are planned (fw5 design sec 6).");
    }
    const digest = marketProgram.sourceDigest(releaseRoot);
    if (!digest) return refuse("PREBUILT_MARKET_BUILD_SOURCES", "The release tree has no readable market build inputs.");
    const targetDir = path.resolve(input.targetDir || path.join(releaseRoot, MARKET_DIR, "target"));
    const cargoHome = input.cargoHome ? path.resolve(input.cargoHome) : (process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"));
    const args = ["build", "--release", "--locked", "--manifest-path", path.join(releaseRoot, MARKET_DIR, "Cargo.toml")];
    const built = await (input.runCargo || runCargoChild)("cargo", args, {
      cwd: path.join(releaseRoot, MARKET_DIR),
      env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_HOME: cargoHome },
      onOutput: input.onOutput,
    });
    if (!built || built.code !== 0 || built.signal) {
      return refuse("LU_MARKET_BUILD_FAILED", "Cargo did not complete the release market build.",
        { output: String(built?.output || "").slice(-4096) });
    }
    if (marketProgram.sourceDigest(releaseRoot) !== digest) {
      return refuse("PREBUILT_MARKET_BUILD_SOURCES_CHANGED", "The release's market sources changed while cargo was building; nothing was packaged.");
    }
    const builtBinary = path.join(targetDir, "release", "market-server");
    regularFile(builtBinary);
    const capability = marketProgram.probeWriter(builtBinary, input);
    const sha = sha256File(builtBinary);
    if (sha256File(builtBinary) !== sha) throw new Error("The built market binary changed while it was packaged");

    const binaryRel = `prebuilt/market/${platform}-${arch}/market-server`;
    placeFile(path.join(outRoot, ...binaryRel.split("/")), { source: builtBinary, mode: 0o755 });
    const entry = { platform, arch, sourceDigest: digest, binary: binaryRel, sha256: sha };

    const ms = Date.now() - startedAt;
    log(`Prebuilt market binary built for ${platform} ${arch} (${short(digest)}, ${ms} ms).`);
    // RULING 1 R1: the step returns its manifest array (market: [entry]); make-prebuilt.js is
    // the thin dispatcher that owns the atomic manifest write. Release-side only.
    return { ok: true, market: [entry], entry, sha256: sha, sourceDigest: digest, ms, capability };
  } catch (error) {
    return refuse("PREBUILT_MARKET_BUILD_REFUSED", error.message);
  }
}

module.exports = { matchPrebuiltMarket, installPrebuiltMarket, undoPrebuiltMarket, buildPrebuiltMarket, launcherNameWarning,
  MANIFEST_REL, MANIFEST_SCHEMA, COMPAT_SCHEMA, NATIVE_SCHEMA };
