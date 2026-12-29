"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { sharedSchemaOf, readWorldFormat } = require("./worldLevel.js");
const worldUpgrade = require("./worldUpgrade");

const SERVER = "server";
const CONVERTER = path.join(SERVER, "src", "gameStore", "migrateSharedStore.js");
const INITIALIZER = path.join(SERVER, "src", "gameStore", "startupSharedStore.js");

// A whole store takes longer to copy than a lock lasts: in a thread of its own, so that the locks stay alive.
function copyStore(deps, from, to, keeper) {
  const { copySqlite } = require("./backup.js");
  const given = deps.backup.copySqlite;
  return given && given !== copySqlite ? given(from, to) : require("./storeJob.js").runStoreJob("copySqlite", [from, to], { keeper });
}

function neededConversion(packageRoot, worldFile) {
  if (!worldFile || !fs.existsSync(worldFile)) return null;
  const target = sharedSchemaOf(packageRoot);
  if (!target.schemaVersion || readWorldFormat(worldFile, target.applicationId).shared) return null;
  return target;
}

function checkConvertedWorld(file, target, paired) {
  if (!fs.lstatSync(file).isFile()) throw new Error("The shared-schema converter did not publish a regular database.");
  const format = readWorldFormat(file, target.applicationId);
  if (!format.shared || format.userVersion !== target.schemaVersion) {
    throw new Error(`The converted world did not record save schema ${target.schemaVersion}.`);
  }
  if (paired) return;
  // An installation without Market can be converted only if Game has no
  // Rust-Market cursor, terminal events or linked escrow to preserve.
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const pending = db.prepare(`SELECT
      COALESCE((SELECT max(last_processed_event_id) FROM market_event_progress), 0) > 0 AS processed,
      EXISTS (SELECT 1 FROM market_terminal_holds) AS held,
      EXISTS (SELECT 1 FROM market_escrows WHERE rust_order_id IS NOT NULL) AS escrow`).get();
    if (pending.processed || pending.held || pending.escrow) {
      throw new Error("The Game save references Market state, but its paired Market database is missing.");
    }
  } finally { db.close(); }
}

async function conversionEnv(packageRoot, scratch, runNpmCi) {
  if (fs.existsSync(path.join(packageRoot, SERVER, "node_modules", "better-sqlite3", "package.json"))) return undefined;
  const dependencyRoot = path.join(scratch, "dependencies");
  fs.mkdirSync(dependencyRoot);
  for (const name of ["package.json", "package-lock.json"]) {
    fs.copyFileSync(path.join(packageRoot, SERVER, name), path.join(dependencyRoot, name));
  }
  // npm reads .npmrc only beside the package.json it installs: without it npm starts the C++ build tool here.
  const npmrc = path.join(packageRoot, SERVER, ".npmrc");
  if (fs.existsSync(npmrc)) fs.copyFileSync(npmrc, path.join(dependencyRoot, ".npmrc"));
  const result = await runNpmCi({ cwd: dependencyRoot, production: true });
  if (!result?.ok) throw new Error(`Could not install the package's converter dependencies: ${result?.output || "npm ci failed"}`);
  return { NODE_PATH: path.join(dependencyRoot, "node_modules") };
}

function conversionReceipt(stdout, file, target, paired) {
  let receipt;
  try { receipt = JSON.parse(stdout); }
  catch { throw new Error("The shared-schema converter returned no valid migration receipt."); }
  if (receipt?.schemaVersion !== target.schemaVersion || typeof receipt.output !== "string" ||
      path.resolve(receipt.output) !== file || !Array.isArray(receipt.droppedWalletHistory) ||
      !Array.isArray(receipt.removedAbandonedInSpace) || (paired && !receipt.marketVerification)) {
    throw new Error("The shared-schema migration receipt does not match the prepared Game and Market.");
  }
  if (receipt.droppedWalletHistory.length || receipt.removedAbandonedInSpace.length) {
    throw new Error("This conversion would discard wallet history, an out-of-range balance or saved hull assets. LU needs a preserving migration for this save.");
  }
  return {
    schemaVersion: receipt.schemaVersion, marketVerification: receipt.marketVerification ?? null,
    normalizedLegacyLayout: receipt.normalizedLegacyLayout ?? null,
    retiredEmptyGroups: receipt.retiredEmptyGroups ?? [],
  };
}

async function prepareLegacyPopulation(game, scratch, source, copySqlite, keeper) {
  const { STORAGE_SCHEMA_VERSION, ROW_SPLIT_REVISION } = require("../../server/src/space/npc/ambientTraffic/livingUniverseStorage");
  const { readPopulationSnapshot, writePopulationSnapshot } = require("./populationCompatibility");
  const saved = readPopulationSnapshot({ dbPath: game });
  if (!saved.ok) throw new Error(saved.reason);
  if (saved.empty || (saved.contract.storageSchemaVersion === STORAGE_SCHEMA_VERSION &&
      saved.contract.rowSplitRevision === ROW_SPLIT_REVISION)) return { file: game, proof: null };

  // The format migration owns rows of the legacy table. Normalize before
  // translating those rows into typed backing tables, on an unpublished copy.
  const file = game === source ? path.join(scratch, "legacy-population.sqlite") : game;
  if (file !== game) await copySqlite(game, file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA temp_store=FILE; BEGIN IMMEDIATE");
    const snapshot = () => worldUpgrade.capture(db, { populationProjection: true, keeper });
    const before = snapshot();
    const written = writePopulationSnapshot({ db, state: saved.state });
    if (written.preservationHash !== saved.preservationHash || written.contract.storageSchemaVersion !== STORAGE_SCHEMA_VERSION ||
        written.contract.rowSplitRevision !== ROW_SPLIT_REVISION) throw new Error("The legacy population did not reach the supported layout.");
    worldUpgrade.prove(before, snapshot(), { projections: ["livingUniverseV6"] });
    db.exec("COMMIT");
    return { file, proof: { from: saved.contract, to: written.contract, preservationHash: written.preservationHash } };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally { db.close(); }
}

// Keep the converter away from the live Game file. In apply mode the verified
// pre-update backup supplies both inputs, with the maintenance lease already
// released in the Game copy. Dry-run makes its own SQLite snapshots.
async function prepareSharedWorld({ packageRoot, scratchDir, worldFile, marketFile, target, deps, backupReady, keeper = null }) {
  const script = path.join(packageRoot, worldFile ? CONVERTER : INITIALIZER);
  if (!fs.existsSync(script) || !fs.lstatSync(script).isFile()) {
    throw new Error(`The destination package has no shared-schema ${worldFile ? "save converter" : "initializer"}.`);
  }
  const createdRoot = !fs.existsSync(scratchDir);
  fs.mkdirSync(scratchDir, { recursive: true });
  if (!fs.lstatSync(scratchDir).isDirectory()) throw new Error("The conversion scratch area is redirected.");
  const scratch = fs.mkdtempSync(path.join(scratchDir, "shared-world-"));
  const cleanup = () => {
    fs.rmSync(scratch, { recursive: true, force: true });
    if (createdRoot) {
      try { fs.rmdirSync(scratchDir); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
    }
  };
  try {
    const copySqlite = (from, to) => copyStore(deps, from, to, keeper);
    const snapshot = async (file, name) => {
      if (!file) return null;
      if (backupReady) return file;
      const copy = path.join(scratch, name);
      await copySqlite(file, copy);
      return copy;
    };
    const game = await snapshot(worldFile, "legacy.sqlite");
    const legacy = game ? await prepareLegacyPopulation(game, scratch, worldFile, copySqlite, keeper) : null;
    const market = game ? await snapshot(marketFile, "market.sqlite") : null;
    const converted = path.join(scratch, "gamestore.sqlite");
    const env = await conversionEnv(packageRoot, scratch, deps.runNpmCi);
    const args = legacy ? [legacy.file, converted, ...(market ? [market] : [])] : [converted];
    const result = await deps.runNode({ cwd: scratch, script, args, env });
    if (!result?.ok) throw new Error(result?.output?.trim() || "The destination package could not convert this save.");
    checkConvertedWorld(converted, target, !game || Boolean(market));
    const receipt = game ? conversionReceipt(result.stdout, converted, target, Boolean(market)) : null;
    if (legacy?.proof) {
      const { readPopulationSnapshot } = require("./populationCompatibility");
      const saved = readPopulationSnapshot({ dbPath: converted });
      if (!saved.ok || saved.preservationHash !== legacy.proof.preservationHash ||
          saved.contract.storageSchemaVersion !== legacy.proof.to.storageSchemaVersion ||
          saved.contract.rowSplitRevision !== legacy.proof.to.rowSplitRevision) {
        throw new Error(`The shared-schema conversion did not preserve the normalized population${saved.reason ? `: ${saved.reason}` : "."}`);
      }
      receipt.normalizedLegacyPopulation = legacy.proof;
    }
    return { file: converted, receipt, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

module.exports = { neededConversion, prepareSharedWorld, copyStore };
