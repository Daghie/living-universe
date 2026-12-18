"use strict";

const fs = require("node:fs");
const path = require("node:path");

const fullTree = require("./fullTree.js");
const inventory = require("./inventory.js");
const stamp = require("./stamp.js");
const standardMarket = require("./standardMarket.js");
const worldLevel = require("./worldLevel.js");
const { BIRTH_REL } = require("./update.js");
const { INSTALL_STAGE_PREFIX } = require("./state.js");

const REQUIRED_FILES = [
  "package.json", "server/package.json", "server/index.js", "tools/lu-update.js",
  fullTree.VERSION_REL, fullTree.POLICY_REL,
];
const TOOL_ROOT = path.resolve(__dirname, "..", "..");
const PRIVATE_SETTINGS = new Set(["evejs.config.x-eve.local.json", "evejsconfig.bat"]);

function refuse(code, message, next, nothingChanged = true) {
  return { ok: false, refusals: [{ code, message, next, nothingChanged }] };
}

function ordinaryDirectory(dir) {
  const item = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!item || !item.isDirectory() || item.isSymbolicLink()) {
    throw new Error("The release or resolved parent must be an ordinary directory: " + dir);
  }
  return fs.realpathSync.native(dir);
}

function newDestination(target) {
  // A system may redirect a parent directory, for example /home on Fedora Atomic.
  const parent = ordinaryDirectory(fs.realpathSync.native(path.dirname(target)));
  const destination = path.join(parent, path.basename(target));
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error("The destination already exists: " + destination);
  }
  return destination;
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function releasePlan(root, dest) {
  if (inventory.detectInstallShape(root).shape !== "unknown" ||
      fs.lstatSync(fullTree.toAbs(root, fullTree.INSTALLED_FILES_REL), { throwIfNoEntry: false })) {
    throw new Error("The source must be an unpacked release, not a Git checkout or an existing installation.");
  }
  if (isInside(root, dest)) {
    throw new Error("Choose a destination outside the release folder.");
  }

  const policy = fullTree.unionPolicy(fullTree.loadPolicy(TOOL_ROOT), fullTree.loadPolicy(root));
  if (policy.installedFilesManifest !== fullTree.INSTALLED_FILES_REL) {
    throw new Error("The release uses an unsupported installed-files manifest path.");
  }
  const excludes = fullTree.packageExcludes(root, { includeRootManifest: true });
  const tree = fullTree.programFileList(root, policy, { includeShippedCatalog: true });
  const usable = (rel) => !fullTree.isExcluded(excludes, rel) && !PRIVATE_SETTINGS.has(fullTree.key(rel));
  const linked = tree.links.filter((rel) => usable(rel) || fullTree.key(rel) === fullTree.STAMP_REL);
  if (linked.length) throw new Error("The release contains a linked program path: " + linked[0]);
  const files = tree.files.filter((rel) => usable(rel) && fullTree.key(rel) !== fullTree.STAMP_REL);
  const paths = new Set(files.map(fullTree.key));
  if (paths.size !== files.length) throw new Error("The release has file names that clash on Windows.");
  const missing = [...new Set([...REQUIRED_FILES, ...policy.releaseMarkers])].filter((rel) => !paths.has(fullTree.key(rel)));
  if (missing.length) throw new Error("The release is missing required files: " + missing.join(", "));

  if (policy.raw && policy.raw[standardMarket.POLICY_FLAG] === true) {
    const carry = standardMarket.verifyCarry(root);
    if (!carry.ok) throw new Error(`The release is not complete: ${carry.code}: ${carry.message}`);
    if (!paths.has(fullTree.key(standardMarket.STANDARD_MARKET_DIR_REL + "/" + standardMarket.FILE_NAME))) {
      throw new Error("The release's program file list leaves out the LU Standard Market file.");
    }
  }

  const market = inventory.marketSettings(root);
  if (!isInside(fullTree.toAbs(root, "externalservices/market-server"), market.dbAbs)) {
    throw new Error("The market database path in the release points outside its own market folder.");
  }

  const version = stamp.readStamp(root);
  if (!version.present || !Number.isSafeInteger(version.stamp.bundle) || version.stamp.bundle < 1 ||
      !/^[0-9a-f]{40}$/.test(version.stamp.commit || "")) {
    throw new Error("The release needs a version stamp with a positive bundle number and a full commit SHA.");
  }
  if (version.stamp.evejsVersion !== version.liveEvejsVersion) {
    throw new Error("The release stamp and config/version.json have different EveJS versions.");
  }
  const rootPackage = fullTree.runtimePackageJson(path.join(root, "package.json"));
  const bytes = files.reduce((sum, rel) => sum + fs.statSync(fullTree.toAbs(root, rel)).size, 0);
  return { policy, files, rootPackage, stamp: version.stamp, bytes };
}

function copyRelease(root, stage, plan) {
  for (const rel of plan.files) {
    const input = fullTree.toAbs(root, rel);
    const output = fullTree.toAbs(stage, rel);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (fullTree.key(rel) === "package.json") {
      fs.writeFileSync(output, plan.rootPackage, { flag: "wx" });
      if (fs.readFileSync(output, "utf8") !== plan.rootPackage) {
        throw new Error("The copied file differs from the release: " + rel);
      }
    } else {
      fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
      if (fullTree.sha256File(output) !== fullTree.sha256File(input)) {
        throw new Error("The copied file differs from the release: " + rel);
      }
    }
  }

  const version = plan.stamp;
  const now = new Date().toISOString();
  const write = (rel, value) => fullTree.writeTextAtomic(fullTree.toAbs(stage, rel), JSON.stringify(value, null, 2) + "\n");
  stamp.writeStamp(stage, version);
  write(fullTree.INSTALLED_FILES_REL, {
    schema: "evejs.installed-files.v1", version: version.evejsVersion, installedAt: now,
    files: plan.files.filter((rel) => !fullTree.settingsRule(plan.policy, rel)),
  });
  write(BIRTH_REL, {
    format: 1, level: version.worldDataLevel, luRelease: version.luRelease, writtenAt: now,
    note: "A world created here starts at this LU world-data level.",
  });
  write(inventory.LU_INSTALL_RECORD_REL, {
    schema: inventory.LU_INSTALL_RECORD_SCHEMA, createdAt: now, sourceCommit: version.commit,
    luRelease: version.luRelease, bundle: version.bundle, evejsVersion: version.evejsVersion,
  });
  if (inventory.detectInstallShape(stage).shape !== "full-install") {
    throw new Error("The new installation's receipt did not verify.");
  }
}

async function installRelease(installRoot, packageRoot, options = {}) {
  let dest;
  let root;
  let plan;
  try {
    dest = newDestination(path.resolve(installRoot));
  } catch (error) {
    return refuse("INSTALL_DESTINATION", error.message, "Choose a new folder inside an existing directory.");
  }
  try {
    root = ordinaryDirectory(path.resolve(packageRoot));
    plan = releasePlan(root, dest);
  } catch (error) {
    return refuse("INSTALL_PACKAGE", error.message, "Choose an intact, unpacked numbered LU release.");
  }
  try {
    const space = fs.statfsSync(path.dirname(dest));
    if (space.bavail * space.bsize < Math.ceil(plan.bytes * 1.1)) {
      return refuse("INSTALL_SPACE", "There is not enough space for the release at " + dest + ".",
        "Free space for the release files and for runtime setup, or choose a different drive.");
    }
  } catch (error) {
    return refuse("INSTALL_DESTINATION", "Free space could not be checked: " + error.message,
      "Check that the destination drive is available.");
  }

  const lines = [
    "Install LU " + plan.stamp.luRelease + " (bundle " + plan.stamp.bundle + ") with EveJS " + plan.stamp.evejsVersion + ".",
    "Destination: " + dest,
    "Copy " + plan.files.length + " release files. Runtime dependencies and reference data need additional disk space.",
  ];
  if (options.dryRun) return { ok: true, dryRun: true, lines };
  if (options.yes) {
    for (const line of lines) options.log?.(line);
  } else if (!(await options.confirm?.(lines))) {
    return refuse("INSTALL_CANCELLED", "Installation cancelled.");
  }

  // Migration modules are trusted release code. Previewing the plan never loads them.
  try {
    const steps = worldLevel.loadSteps(fullTree.toAbs(root, fullTree.MIGRATIONS_REL));
    if (worldLevel.codeWorldDataLevel(steps) !== plan.stamp.worldDataLevel) {
      throw new Error("The release stamp's world-data level does not match the migrations it ships.");
    }
  } catch (error) {
    return refuse("INSTALL_PACKAGE", error.message, "Choose an intact, unpacked numbered LU release.");
  }

  const parent = path.dirname(dest);
  let stage;
  try {
    if (newDestination(dest) !== dest) throw new Error("The destination directory changed.");
    stage = fs.mkdtempSync(path.join(parent, INSTALL_STAGE_PREFIX));
    copyRelease(root, stage, plan);
    if (newDestination(dest) !== dest) throw new Error("The destination directory changed.");
    fs.renameSync(stage, dest);
  } catch (error) {
    if (stage) {
      try {
        if (ordinaryDirectory(parent) !== parent) throw new Error("The destination directory changed.");
        fs.rmSync(stage, { recursive: true, force: true });
      } catch (cleanup) {
        return refuse("INSTALL_ROLLBACK_FAILED", "Install stopped: " + error.message +
          ". Temporary files remain at " + stage + ": " + cleanup.message, undefined, false);
      }
    }
    return refuse("INSTALL_FAILED", "Install stopped: " + error.message, "Check the release and destination before retrying.");
  }

  const next = process.platform === "win32" ? "From that folder, run SetupEveJS.bat for server, market and client setup."
    : "For Linux, follow 'Linux runtime setup' in docs/LU-UPDATE-TOOL.md from the unpacked release. It gives the Docker Compose server and market setup commands.";
  return { ok: true, message: "LU " + plan.stamp.luRelease + " installed in " + dest + ".\n" + next };
}

module.exports = { installRelease };
