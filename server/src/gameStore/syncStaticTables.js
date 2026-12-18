"use strict";

/**
 * Legacy explicit snapshot copy helper. Normal setup regenerates static tables
 * from matching client/SDE inputs; startup and test-store copies never select a
 * repository snapshot implicitly. Callers supplying staticTableRoot explicitly
 * retain the ownership checks below.
 */

const fs = require("node:fs");
const path = require("node:path");

const { readStoreManifest } = require("./staticDataBuild");
const { assertOutsideSourceStore, resolveDataDir } = require("./storeRoot");
const { isClassified, isRuntimeTable } = require("./tableOwnership");
const { EXTRACTION_PROFILE, GENERATED } = require("../../../tools/DatabaseCreator/setup-inputs");

const SAFE_TABLE_NAME = /^[A-Za-z0-9_]+$/;

const OWNERSHIP = Object.freeze({
  ENGINE: "engine",
  OPERATOR: "operator",
  UNKNOWN: "unknown",
});

function classifyTableOwnership(tableName) {
  if (!isClassified(tableName)) return OWNERSHIP.UNKNOWN;
  return isRuntimeTable(tableName) ? OWNERSHIP.OPERATOR : OWNERSHIP.ENGINE;
}

function listShippedStaticTables(staticTableRoot) {
  if (!fs.existsSync(staticTableRoot)) {
    return [];
  }
  return fs.readdirSync(staticTableRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SAFE_TABLE_NAME.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(staticTableRoot, name, "data.json")))
    .sort();
}

const COMPARE_CHUNK_BYTES = 1024 * 1024;

// Size first, because it settles most comparisons without reading 67 MB twice.
// Same-size files are compared byte for byte, a chunk at a time, stopping at
// the first difference. That is the same answer a hash comparison gives, at a
// fraction of the cost (hashing both copies of the tables took about 0.7 s of
// every boot).
function filesDiffer(left, right) {
  const size = fs.statSync(left).size;
  if (size !== fs.statSync(right).size) {
    return true;
  }
  const leftFd = fs.openSync(left, "r");
  try {
    const rightFd = fs.openSync(right, "r");
    try {
      const leftChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
      const rightChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
      for (let offset = 0; offset < size; offset += COMPARE_CHUNK_BYTES) {
        const length = Math.min(COMPARE_CHUNK_BYTES, size - offset);
        if (
          !readExactly(leftFd, leftChunk, length, offset) ||
          !readExactly(rightFd, rightChunk, length, offset) ||
          leftChunk.compare(rightChunk, 0, length, 0, length) !== 0
        ) {
          return true;
        }
      }
      return false;
    } finally {
      fs.closeSync(rightFd);
    }
  } finally {
    fs.closeSync(leftFd);
  }
}

// False when the file ends early: it shrank after the size check, so the two
// files differ.
function readExactly(fd, buffer, length, position) {
  let read = 0;
  while (read < length) {
    const bytes = fs.readSync(fd, buffer, read, length - read, position + read);
    if (bytes === 0) {
      return false;
    }
    read += bytes;
  }
  return true;
}

function writeTableAtomically(source, destination) {
  // Temporary name then rename, so a reader can never see a half-written table
  // if the process dies mid-copy.
  const temporary = `${destination}.syncing`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, temporary);
  fs.renameSync(temporary, destination);
}

/**
 * Copies explicitly supplied legacy snapshots into an existing store.
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] store data directory; defaults to the resolved store
 * @param {string} [options.staticTableRoot] explicit source of legacy snapshots; omitted means no copy
 */
function syncStaticTables(options = {}) {
  const dataDir = options.dataDir ? assertOutsideSourceStore(options.dataDir) : resolveDataDir();
  const staticTableRoot = options.staticTableRoot
    ? path.resolve(options.staticTableRoot)
    : null;

  const result = {
    dataDir,
    staticTableRoot,
    seeded: [],
    refreshed: [],
    keptOperatorOwned: [],
    unclassifiedDrift: [],
    unchanged: 0,
    ran: false,
  };

  // No store yet: this is a fresh install and the creator is about to build one
  // properly. Writing here would leave a half-built data directory behind.
  if (!staticTableRoot || !fs.existsSync(dataDir)) {
    return result;
  }
  result.ran = true;

  // Source checkouts ship reference copies of tables that setup can regenerate.
  // Keep the installed projection when the store records that setup produced it.
  const { manifest } = readStoreManifest(path.dirname(dataDir));
  const extraction = manifest?.clientStaticExtraction;
  const clientGenerated = extraction?.profile === EXTRACTION_PROFILE && extraction.build === manifest.build &&
    Array.isArray(extraction.tables) ? new Set(extraction.tables.filter((name) => GENERATED.has(name))) : new Set();
  const inputs = new Map();
  for (const root of [staticTableRoot]) {
    for (const name of listShippedStaticTables(root)) inputs.set(name, path.join(root, name, "data.json"));
  }
  for (const [tableName, source] of inputs) {
    const destination = path.join(dataDir, tableName, "data.json");

    if (!fs.existsSync(destination)) {
      writeTableAtomically(source, destination);
      result.seeded.push(tableName);
      continue;
    }
    if (clientGenerated.has(tableName) || !filesDiffer(source, destination)) {
      result.unchanged += 1;
      continue;
    }

    switch (classifyTableOwnership(tableName)) {
      case OWNERSHIP.ENGINE:
        writeTableAtomically(source, destination);
        result.refreshed.push(tableName);
        break;
      case OWNERSHIP.OPERATOR:
        result.keptOperatorOwned.push(tableName);
        break;
      default:
        result.unclassifiedDrift.push(tableName);
        break;
    }
  }

  return result;
}

function describeSyncResult(result) {
  if (!result.ran) return "";
  const parts = [];
  if (result.seeded.length > 0) {
    parts.push(`added ${result.seeded.length} table(s) this release introduced: ${result.seeded.join(", ")}`);
  }
  if (result.refreshed.length > 0) {
    parts.push(`refreshed ${result.refreshed.length} table(s) this release changed: ${result.refreshed.join(", ")}`);
  }
  if (result.unclassifiedDrift.length > 0) {
    parts.push(
      `${result.unclassifiedDrift.join(", ")} differ(s) from the shipped copy but ` +
      "is not classified in tableOwnership.js, so it was left alone",
    );
  }
  return parts.join("; ");
}

module.exports = {
  OWNERSHIP,
  classifyTableOwnership,
  describeSyncResult,
  filesDiffer,
  listShippedStaticTables,
  syncStaticTables,
};
