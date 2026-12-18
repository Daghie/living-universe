"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const DATASETS = require("./client-record-datasets.json");

const REQUIRED_FILES = [...DATASETS.map((name) => name + ".jsonl"), "_sde.jsonl",
  "code.sha256", "fighter-bindings.json", "probe-contracts.json", "skinr-contracts.json", "resources.json"].sort();

function cacheRoot(clientPath) {
  const selected = fs.realpathSync(clientPath);
  return path.basename(selected).toLowerCase() === "tq" ? path.dirname(selected) : selected;
}

// Client records must not be written into the EVE client's own folder. This most
// often fires when EvEJS itself was unpacked inside the client folder, so say that.
function assertOutsideClientFolder(destination, clientPath) {
  const { assertOutsideSourceStore } = require("../../server/src/gameStore/storeRoot");
  const client = cacheRoot(clientPath);
  try {
    return assertOutsideSourceStore(destination, client);
  } catch (error) {
    throw new Error(`Client records cannot be written inside the EVE client folder "${client}": "${path.resolve(destination)}". ` +
      "If EvEJS is installed inside the EVE client folder, move the EvEJS files to their own folder outside it and run setup again.");
  }
}

function runPython(script, args) {
  const command = [path.join(__dirname, script), ...args];
  const options = { encoding: "utf8", windowsHide: true };
  let result = process.platform === "win32"
    ? spawnSync("py.exe", ["-3", "-B", ...command], options)
    : spawnSync("python3", ["-B", ...command], options);
  if (process.platform === "win32" && result.error?.code === "ENOENT") {
    result = spawnSync("python.exe", ["-B", ...command], options);
  }
  if (result.error?.code === "ENOENT") throw new Error("Install 64-bit Python 3.10+ for database setup");
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${script} failed (exit ${result.status ?? result.signal}): ${result.stderr.trim()}`);
  }
}

function validateClientRecords(folder, build) {
  const index = fs.readFileSync(path.join(folder, "records.json"), "utf8");
  const manifest = JSON.parse(index);
  assert.equal(manifest.version, 1, "Unsupported client record bundle version");
  assert.equal(manifest.build, build, "Client records are for a different build");
  const files = manifest.files || {};
  assert.ok(Object.keys(files).length === REQUIRED_FILES.length && REQUIRED_FILES.every((name) => Object.hasOwn(files, name)),
    "Client records use a different dataset list. Run CreateDatabase.bat --export-client-records with this release.");
  for (const name of REQUIRED_FILES) {
    const file = path.join(folder, name);
    const expected = manifest.files[name];
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile() && stat.size > 0, `Missing or empty client record file ${name}`);
    assert.equal(stat.size, expected.size, `Incomplete client record file ${name}`);
    assert.equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
      expected.sha256, `Checksum mismatch in client record file ${name}`);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(folder, "_sde.jsonl"), "utf8"));
  assert.equal(meta.clientBuild, build, "Client record metadata is for a different build");
  return createHash("sha256").update(index).digest("hex");
}

function replaceClientRecords(folder, destination, previous) {
  fs.renameSync(destination, previous);
  try {
    fs.renameSync(folder, destination);
  } catch (error) {
    try {
      fs.renameSync(previous, destination);
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], `Could not restore the prior client records. They are at ${previous}.`);
    }
    throw error;
  }
  fs.rmSync(previous, { recursive: true, force: true });
}

function extractClientRecords(clientPath, build, destination, { reexport = false } = {}) {
  if (process.platform !== "win32") throw new Error("Client static extraction requires Windows");
  const client = cacheRoot(clientPath);
  const parent = path.dirname(destination);
  if (reexport && fs.existsSync(destination)) {
    const index = path.join(destination, "records.json");
    if (!fs.lstatSync(destination).isDirectory() || !fs.existsSync(index) || !fs.lstatSync(index).isFile()) {
      throw new Error(`Cannot replace ${destination}. Export into an empty destination or a prior client record folder.`);
    }
    try {
      return validateClientRecords(destination, build);
    } catch (error) {
      console.warn(`Re-exporting client records for build ${build}: ${error.message}`);
    }
  }
  fs.mkdirSync(parent, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(parent, ".client-records-"));
  const previous = path.join(scratch, "previous");
  try {
    const folder = path.join(scratch, "records");
    runPython("extract-setup-datasets.py", ["--client-root", client, "--build", String(build), "--output", folder]);
    const fingerprint = validateClientRecords(folder, build);
    assert.equal(path.dirname(fs.realpathSync(scratch)), fs.realpathSync(parent));
    if (reexport && fs.existsSync(destination)) {
      try {
        return validateClientRecords(destination, build);
      } catch {
        replaceClientRecords(folder, destination, previous);
      }
    } else {
      fs.renameSync(folder, destination);
    }
    return fingerprint;
  } finally {
    assert.equal(path.dirname(fs.realpathSync(scratch)), fs.realpathSync(parent));
    if (!fs.existsSync(previous)) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function findClientRecords(build, explicitFolder) {
  const root = process.env.EVEJS_CLIENT_RECORDS_ROOT;
  return explicitFolder || (root && path.join(root, String(build)));
}

module.exports = { assertOutsideClientFolder, cacheRoot, runPython, extractClientRecords, validateClientRecords, findClientRecords };
