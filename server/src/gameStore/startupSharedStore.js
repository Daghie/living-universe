// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { APPLICATION_ID, PREVIOUS_SCHEMA_VERSION, SCHEMA_VERSION, TYPED_TABLES } = require("./shared-schema/version");
const { LEGACY_LOCAL_ROOT, LOCAL_DATABASE_ROOT, SOURCE_DATA_DIR, assertOutsideSourceStore, resolveStoreRoot } = require("./storeRoot");
const { acquireNativeLuSaveLock, assertNoInterruptedLuUpdate, nativeLuInstallForGame,
  pendingSaveSwap, refused: refuseSaveSwap } = require("./sharedSaveSwap");

const DATABASE_NAME = "gamestore.sqlite";
const SIDECARS = ["-wal", "-shm", "-journal"];

function startupError(message, code) {
  return Object.assign(new Error(message), { code });
}

function placementInstructions(file, target) {
  if (path.dirname(file) === LEGACY_LOCAL_ROOT && path.dirname(target) === LOCAL_DATABASE_ROOT) {
    return `Move the rest of the game store from "${LEGACY_LOCAL_ROOT}" to "${LOCAL_DATABASE_ROOT}", including its data and any images or content packs.`;
  }
  return "";
}

function assertSharedStore(file, target = file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const application = db.pragma("application_id", { simple: true });
    const version = db.pragma("user_version", { simple: true });
    const objects = new Map(db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view')").all()
      .map(({ name, type }) => [name, type]));
    if (application === 0 && version === 0 && objects.get("_migrations") === "table") {
      const converter = path.join(__dirname, "migrateSharedStore.js");
      const converted = path.join(path.dirname(file), "gamestore.shared.sqlite");
      throw startupError([
        `Legacy Eve.js game database at "${file}". Convert it manually before starting the server.`,
        "With Eve.js stopped, run:",
        `  node "${converter}" "${file}" "${converted}"`,
        "Choose a new output filename if that one already exists.",
        `Back up "${file}" by moving it and any adjacent -wal, -shm or -journal files together to a separate directory.`,
        placementInstructions(file, target),
        `Install the converted file as "${target}", then start the server again.`,
      ].filter(Boolean).join("\n"), "GAMESTORE_LEGACY_SCHEMA");
    }
    // A save in the previous schema is rebuilt in this one by the offline save upgrade (rebuildSharedStore.js).
    if (application === APPLICATION_ID && version === PREVIOUS_SCHEMA_VERSION) {
      const upgrade = path.join(__dirname, "..", "..", "..", "tools", "Maintenance", "upgrade-legacy-save.js");
      throw startupError([
        `The game save at "${file}" is schema ${version} and needs the one-time upgrade to schema ${SCHEMA_VERSION}.`,
        "Setup does this for you (Game save format). By hand, with Eve.js stopped, run:",
        `  node "${upgrade}" --store-root "${path.dirname(target)}"`,
        "The original save is kept unchanged in a backup folder next to it.",
      ].join("\n"), "GAMESTORE_SAVE_UPGRADE_REQUIRED");
    }
    if (application !== APPLICATION_ID || version !== SCHEMA_VERSION) {
      throw startupError(
        `Unsupported game database at "${file}" (application ID ${application}, schema ${version}). ` +
        `Use a compatible Eve.js release or restore a verified schema ${SCHEMA_VERSION} save.`,
        "GAMESTORE_UNSUPPORTED_SCHEMA",
      );
    }
    const missing = [...TYPED_TABLES.keys()].filter(table => objects.get(table) !== "view");
    if (objects.get("_migrations") !== "table") missing.unshift("_migrations");
    if (missing.length > 0) {
      throw startupError(
        `Incomplete shared game database at "${file}". Missing schema objects: ${missing.join(", ")}. ` +
        `Restore a verified schema ${SCHEMA_VERSION} save.`,
        "GAMESTORE_INCOMPLETE_SCHEMA",
      );
    }
    // LU hook. Not for a save found in an old folder (file is not target): it must be moved first, migrate looks at target.
    if (file === target) require("../_secondary/luWorldLevelGate").assertWorldLevelBeforeUpgrade(db);
  } finally {
    db.close();
  }
}

function assertNoDisplacedSave(file) {
  const root = path.dirname(file);
  const candidates = [path.join(root, "newdatabase.sqlite")];
  const sourceStore = path.dirname(SOURCE_DATA_DIR);
  if (root === LOCAL_DATABASE_ROOT) {
    candidates.push(path.join(LEGACY_LOCAL_ROOT, DATABASE_NAME), path.join(LEGACY_LOCAL_ROOT, "newdatabase.sqlite"));
    candidates.push(path.join(sourceStore, DATABASE_NAME), path.join(sourceStore, "newdatabase.sqlite"));
  }
  const orphanedTarget = SIDECARS.some(suffix => fs.existsSync(file + suffix));
  const legacy = !orphanedTarget && candidates.find(candidate => fs.existsSync(candidate));
  if (legacy) {
    if (path.dirname(legacy) === sourceStore) {
      throw startupError(
        `Found a game save at "${legacy}". With Eve.js stopped, move it and its sidecars into "${root}" and retry startup.`,
        "GAMESTORE_LEGACY_PATH",
      );
    }
    assertSharedStore(legacy, file);
    throw startupError(
      [
        `Found a shared game save at "${legacy}". With the server stopped, install it and its sidecars at "${file}".`,
        placementInstructions(legacy, file),
      ].filter(Boolean).join("\n"),
      "GAMESTORE_LEGACY_PATH",
    );
  }
  const orphan = [file, ...candidates].flatMap(base => SIDECARS.map(suffix => base + suffix))
    .find(candidate => fs.existsSync(candidate));
  if (orphan) {
    throw startupError(
      `Found "${orphan}" without its game database. Restore the database and its sidecars together before starting Eve.js.`,
      "GAMESTORE_MISSING_DATABASE",
    );
  }
}

function createSharedStore(file, beforePublish) {
  const parent = path.dirname(file);
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, ".new-game-store-"));
  const staged = path.join(directory, DATABASE_NAME);
  try {
    const db = new Database(staged);
    try {
      db.pragma("foreign_keys = ON");
      require("./shared-schema/install").installSharedSchema(db);
    } finally {
      db.close();
    }
    beforePublish?.();
    try {
      fs.linkSync(staged, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Another launcher won publication. Apply the same checks to its file.
      assertSharedStore(file);
    }
  } finally {
    for (const suffix of ["", ...SIDECARS]) fs.rmSync(staged + suffix, { force: true });
    fs.rmdirSync(directory);
  }
}

function prepareSharedStore(file = path.join(resolveStoreRoot(), DATABASE_NAME), { checkOnly = false } = {}) {
  file = assertOutsideSourceStore(file);
  const install = nativeLuInstallForGame(file);
  const configured = !install && !path.relative(path.join(resolveStoreRoot(), DATABASE_NAME), file);
  const assertConfiguredWriter = configured && (() => {
    require("../_secondary/luWriterStartGuard").assertLuWriterStartAllowed({ dbPath: file });
  });
  if (checkOnly || fs.existsSync(file) || !install) {
    assertNoInterruptedLuUpdate(install);
    if (assertConfiguredWriter) assertConfiguredWriter();
    return prepareStoreFile(file, checkOnly, assertConfiguredWriter || undefined);
  }
  const lock = acquireNativeLuSaveLock(install, "initialize-game-save");
  try {
    assertNoInterruptedLuUpdate(install);
    return prepareStoreFile(file, false);
  } finally { lock.release(); }
}

function prepareStoreFile(file, checkOnly, beforePublish) {
  const pending = pendingSaveSwap(file);
  if (pending) throw refuseSaveSwap(pending === "marked"
    ? "rerun Setup or upgrade-legacy-save.js to finish the marked swap"
    : "found a converted staging file and backup without a recovery marker");
  if (fs.existsSync(file)) {
    assertSharedStore(file);
    return;
  }
  assertNoDisplacedSave(file);
  if (!checkOnly) createSharedStore(file, beforePublish);
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args[0] === "--check";
  if (checkOnly) args.shift();
  if (args.length > 1 || args[0]?.startsWith("--")) {
    throw new Error("Usage: node startupSharedStore.js [--check] [gamestore.sqlite]");
  }
  prepareSharedStore(args[0], { checkOnly });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[GameStore] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { assertSharedStore, prepareSharedStore };
