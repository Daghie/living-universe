"use strict";

/**
 * GAMESTORE ROOT RESOLUTION:
 *
 * The single answer to "where does this install keep its runtime data?".
 *
 * Deliberately dependency-free (fs + path only) so anything needing a runtime
 * path — the image stores, admin tooling, migration scripts — can ask without
 * requiring server/src/gameStore, which opens SQLite and refuses to load in an
 * unisolated node:test process.
 *
 * The store root is the parent of the data dir. Everything under it is
 * per-install rather than per-checkout:
 *
 *   <storeRoot>/data/              per-table JSON (static and SDE-built tables)
 *   <storeRoot>/gamestore.sqlite   runtime tables
 *   <storeRoot>/images/            runtime-generated images (portraits, logos)
 *   <storeRoot>/content-packs/      immutable optional content and active registry
 *
 * Keeping them together is what makes "copy the store root" a complete backup,
 * and what puts uploaded portraits inside the Docker volume instead of the
 * container's ephemeral /app layer.
 */

const fs = require("fs");
const path = require("path");
const { resolveDataRootPath } = require("../config/dataRoot");

const SOURCE_DATA_DIR = path.join(__dirname, "data");
const LOCAL_DATABASE_ROOT = path.resolve(__dirname, "../../..", "_local", "gameStore");
const LOCAL_DATA_DIR = path.join(LOCAL_DATABASE_ROOT, "data");
const LEGACY_LOCAL_ROOT = path.resolve(LOCAL_DATABASE_ROOT, "..", "newDatabase");
const RUNTIME_IMAGES_DIR_NAME = "images";
const CONTENT_PACKS_DIR_NAME = "content-packs";

// Cache validation for callers on the image-serving path.
let cachedEnvKey = null;
let cachedDataDir = null;

function realPathForDestination(destination) {
  let ancestor = destination;
  while (true) {
    try {
      return path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, destination));
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (error.code !== "ENOENT" || parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

function isInside(directory, destination) {
  const relative = path.relative(directory, destination);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function assertOutsideSourceStore(destination, sourceStore = __dirname) {
  const resolved = path.resolve(destination);
  if (isInside(sourceStore, resolved) ||
      (fs.existsSync(sourceStore) &&
       isInside(fs.realpathSync.native(sourceStore), realPathForDestination(resolved)))) {
    throw new Error(`GameStore data cannot be placed under "${sourceStore}": "${resolved}". Use _local/gameStore or another runtime directory.`);
  }
  return resolved;
}

// EVEJS_GAMESTORE_DATA_DIR NAMES THE DATA DIR, NOT THE STORE ROOT.
//
// Three facts, because getting any of them wrong produces an empty world rather
// than an error:
//
//   1. The variable is the `<root>/data` path, one level *inside* the store
//      root. Pointing it at `<root>` puts the whole store one level too deep.
//   2. The database is not under it. gameStore/index.js resolves
//      `path.resolve(DATA_DIR, "..", "gamestore.sqlite")`, so a snapshot must be
//      restored to `<root>/gamestore.sqlite` — beside the data dir, not in it.
//      `manifest.json` and `images/` sit at `<root>` for the same reason.
//   3. Static reference data is per-table JSON files under the data dir, not
//      rows in the database. Restoring only the .sqlite leaves every static
//      table empty.
//
// Get it wrong and nothing throws: you get `[SpaceWorld] Loaded 0 systems`,
// `[ReferenceData] Static table <name> not available; using empty fallback` for
// every static table, and STRUCTURE_TYPE_NOT_FOUND from anything that resolves a
// type — all of which read as bugs in the caller. The layout that works is a
// copy of an existing store root, with the variable set to its `data` child:
//
//   EVEJS_GAMESTORE_DATA_DIR=<scratch>/data   ->   <scratch>/gamestore.sqlite
//
// tests/helpers/isolatedGameStore.js builds one of these, but deliberately
// *empty*, so it is not a model for "a working world in a scratch directory".
function resolveDataDir() {
  const envKey = process.env.EVEJS_GAMESTORE_DATA_DIR || resolveDataRootPath("gameStore", "data");
  if (cachedDataDir !== null && cachedEnvKey === envKey) {
    return cachedDataDir;
  }

  const dataDir = assertOutsideSourceStore(envKey);
  assertOutsideSourceStore(path.dirname(dataDir));

  cachedEnvKey = envKey;
  cachedDataDir = dataDir;
  return dataDir;
}

function resolveStoreRoot() {
  return path.resolve(resolveDataDir(), "..");
}

function resolveRuntimeImagesDir() {
  return path.join(resolveStoreRoot(), RUNTIME_IMAGES_DIR_NAME);
}

function resolveContentPacksDir() {
  return path.join(resolveStoreRoot(), CONTENT_PACKS_DIR_NAME);
}

module.exports = {
  LEGACY_LOCAL_ROOT,
  LOCAL_DATABASE_ROOT,
  LOCAL_DATA_DIR,
  SOURCE_DATA_DIR,
  assertOutsideSourceStore,
  resolveContentPacksDir,
  resolveDataDir,
  resolveRuntimeImagesDir,
  resolveStoreRoot,
};
