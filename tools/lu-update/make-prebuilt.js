#!/usr/bin/env node
"use strict";

// fw5 pieces F + G: the release-side prebuilt builder (DESIGNER INTERFACE RULING 1 R1). Builds
// the artifacts an update can install without npm ci or Cargo (DESIGN-update-5min-20261215.md,
// sec 1.3 "Package build time ... is release-side (kit P2 / release CI), not part of the update's
// 5 min", sec 2.3 rows 13-14) and writes prebuilt/manifest.json (schema lu-prebuilt.v1, sec 3's
// shared interface). This CLI is the thin dispatcher that OWNS the atomic manifest write; each
// piece's step module returns its own manifest array and writes nothing else:
//   nodeModules: piece F (tools/lu-update/prebuiltModules.js);
//   market:     piece G (tools/lu-update/prebuiltMarket.js).
//
// Usage: node tools/lu-update/make-prebuilt.js --release <release folder>
//          [--source <clean checkout of the release commit>] (needed for the nodeModules step)
//          [--only market|nodeModules] [--out <folder>] [--platform linux] [--arch x64]
//          [--target-dir <cargo target dir>] [--cargo-home <cargo home>]
// Run it on the release commit, inside the test slice when an agent runs it (CARGO_HOME and the
// cargo target dir on drive1/drive2 per the NVMe rule; the tool itself stays machine-neutral).

const fs = require("node:fs");
const path = require("node:path");
const { renameWithRetry } = require("./atomicFile.js");
const marketStep = require("./prebuiltMarket.js");
const modulesStep = require("./prebuiltModules.js");

const MANIFEST_REL = marketStep.MANIFEST_REL;
const MANIFEST_SCHEMA = marketStep.MANIFEST_SCHEMA;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 2;
}

/** The atomic manifest write (RULING 1 R1: owned by this CLI, not by the step modules).
 *  Merges the step arrays into the release's manifest: an existing manifest must name the same
 *  release; per-platform entries are replaced, others kept. Returns the manifest. */
function writeManifest({ outRoot, release, commit, nodeModules, market }) {
  const file = path.join(path.resolve(outRoot), ...MANIFEST_REL.split("/"));
  let manifest = null;
  if (fs.existsSync(file)) {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!manifest || typeof manifest !== "object" || manifest.schema !== MANIFEST_SCHEMA) {
      throw new Error(`${MANIFEST_REL} in ${outRoot} is not a ${MANIFEST_SCHEMA} manifest`);
    }
    if (release !== undefined && manifest.release !== release) {
      throw new Error(`${MANIFEST_REL} already names release ${manifest.release}; refusing to mix releases.`);
    }
  } else {
    if (!release || !commit) throw new Error(`Writing a new ${MANIFEST_REL} needs the release's name and commit.`);
    manifest = { schema: MANIFEST_SCHEMA, release, commit, nodeModules: [], market: [] };
  }
  // Per-target merge key: nodeModules entries carry a dir ("" | "server") on top of platform/arch;
  // market entries have platform/arch only.
  const targetKey = (e) => `${e.dir || ""}|${e.platform}|${e.arch}`;
  for (const [key, entries] of [["nodeModules", nodeModules], ["market", market]]) {
    if (!Array.isArray(entries)) continue;
    const replacing = new Set(entries.filter(Boolean).map(targetKey));
    manifest[key] = (manifest[key] || []).filter((e) => e && !replacing.has(targetKey(e)));
    manifest[key].push(...entries);
  }
  const tmp = `${file}.new-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  renameWithRetry(tmp, file);
  return manifest;
}

function parseArgs(argv) {
  const out = { only: "all" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[(i += 1)] : undefined);
    if (arg === "--release") out.release = next();
    else if (arg === "--out") out.out = next();
    else if (arg === "--source") out.source = next();
    else if (arg === "--only") out.only = next();
    else if (arg === "--platform") out.platform = next();
    else if (arg === "--arch") out.arch = next();
    else if (arg === "--target-dir") out.targetDir = next();
    else if (arg === "--cargo-home") out.cargoHome = next();
    else if (arg === "--help" || arg === "-h") out.help = true;
    else return { error: `unknown option ${arg}` };
  }
  if (!out.help && !out.release) return { error: "name the release folder with --release" };
  if (!["all", "market", "nodeModules"].includes(out.only)) return { error: "--only must be market, nodeModules or all" };
  return out;
}

async function main(argv, seams = {}) {
  const args = parseArgs(argv);
  if (args.error || args.help) {
    if (args.error) process.stdout.write(`${args.error}\n`);
    process.stdout.write("usage: node tools/lu-update/make-prebuilt.js --release <folder> [--source <clean checkout>] [--only market|nodeModules] [--out <folder>] [--platform <p>] [--arch <a>] [--target-dir <dir>] [--cargo-home <dir>]\n");
    return args.error ? 2 : 0;
  }
  const releaseRoot = path.resolve(args.release);
  if (!fs.existsSync(releaseRoot) || !fs.statSync(releaseRoot).isDirectory()) {
    fail(`There is no release folder at ${releaseRoot}.`);
    return 2;
  }
  const outRoot = path.resolve(args.out || releaseRoot);
  const steps = args.only === "all" ? ["nodeModules", "market"] : [args.only];
  // fw5 join j5: npm ci runs in a CLEAN checkout of the release commit, never inside the release
  // folder (that would leave a node_modules in the package; the prebuilt set is the only copy it
  // may carry).
  if (steps.includes("nodeModules")) {
    if (!args.source) {
      fail("The nodeModules step needs a clean checkout of the release commit: pass --source <folder> (npm ci runs there, not in the release folder), or --only market.");
      return 2;
    }
    if (!fs.existsSync(args.source) || !fs.statSync(args.source).isDirectory()) {
      fail(`There is no source checkout at ${path.resolve(args.source)}.`);
      return 2;
    }
  }
  const io = { log: (line) => process.stderr.write(`${line}\n`), onOutput: (chunk) => process.stderr.write(chunk) };

  // The release identity the manifest names comes from the release's own stamp.
  const stamp = require("./stamp.js").readStamp(releaseRoot);
  if (!stamp.present || !stamp.stamp || !stamp.stamp.luRelease || !stamp.stamp.commit) {
    fail("The release folder has no LU stamp (config/lu-version.json), so the prebuilt manifest cannot name it.");
    return 2;
  }
  const release = stamp.stamp.luRelease, commit = stamp.stamp.commit;

  let nodeModules = null;
  if (steps.includes("nodeModules")) {
    const result = await modulesStep.buildPrebuiltModules({ sourceTree: path.resolve(args.source), releaseRoot, outRoot, platform: args.platform, arch: args.arch,
      ...(seams.runNpmCi ? { runNpmCi: seams.runNpmCi } : {}), ...io });
    if (!result.ok) { fail(`The nodeModules step failed: ${result.message}`); return 1; }
    if (!Array.isArray(result.nodeModules)) { fail("The nodeModules step returned no nodeModules manifest array."); return 1; }
    nodeModules = result.nodeModules;
    process.stdout.write(`nodeModules: ${nodeModules.length} entr${nodeModules.length === 1 ? "y" : "ies"} recorded\n`);
  }

  let market = null;
  if (steps.includes("market")) {
    const result = await marketStep.buildPrebuiltMarket({
      releaseRoot, outRoot, platform: args.platform, arch: args.arch,
      targetDir: args.targetDir, cargoHome: args.cargoHome, ...io,
    });
    if (!result.ok) {
      fail(`The market step failed: ${result.message}${result.output ? `\n${result.output}` : ""}`);
      return 1;
    }
    market = result.market;
    process.stdout.write(`market: ${result.entry.platform} ${result.entry.arch} ${result.entry.binary} (${result.entry.sha256.slice(0, 12)}, sources ${result.sourceDigest.slice(0, 12)}) in ${result.ms} ms\n`);
  }

  const manifest = writeManifest({ outRoot, release, commit, nodeModules, market });
  process.stdout.write(`prebuilt manifest: ${path.join(outRoot, ...MANIFEST_REL.split("/"))} (release ${manifest.release}, market ${manifest.market.length}, nodeModules ${manifest.nodeModules.length})\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { main, writeManifest };
