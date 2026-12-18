#!/usr/bin/env node
"use strict";

/**
 * refresh-static-data.js  (offline maintenance command)
 *
 * Replaces the tables a store generated from the SDE (item types, dogma, ships,
 * skills, stations, solar systems and so on) with ones generated from the SDE
 * of the build this release serves. A store is generated once and kept, so after
 * an update to a release for a newer client build its generated tables are still
 * the old build's, and the new client asks for types the server has never heard of.
 *
 * What it does, in this order:
 *   1. reads <store>/manifest.json and stops when the store already matches the
 *      release's build (--force runs anyway);
 *   2. generates every table into a temporary folder next to the store with the
 *      database creator, never in place;
 *   3. keeps only the tables the engine owns, using the store ownership map.
 *      Runtime tables such as accounts, characters, items and corporations
 *      are preserved;
 *   4. copies the tables it is about to replace, and the manifest, to
 *      <store>/../backups/static-data-<old build>-<time>/;
 *   5. swaps the tables in one at a time and puts every one back if any fails;
 *   6. writes the new manifest last.
 * Player data lives in SQLite. Before replacing a catalogue, referenced legacy
 * SKINR layouts are copied into the save; balances, licences and stock stay put.
 * The tool takes the maintenance lease, so it cannot run beside the server. It
 * takes it after step 3, once generation is done: generation never touches the
 * live store, and it blocks Node for longer than the lease lasts, so a lease
 * taken earlier would expire before the first write.
 *
 *   node tools/Maintenance/refresh-static-data.js [--dry-run] [--force]
 *        [--sde-dir <folder>] [--store-root <folder>]
 *   node tools/Maintenance/refresh-static-data.js --check
 *
 *   --check       change nothing and generate nothing; exit 0 when the store
 *                 matches the release's build (or has no store), 3 when it is stale
 *   --dry-run     generate, compare and report; change nothing
 *   --force       run although the store already matches the release's build
 *   --sde-dir     the SDE jsonl folder (default: _local/sde, then tools/DataSync/source_json)
 *   --store-root  the store (default: the one the server uses, _local/gameStore)
 *
 * It does not download the SDE: CreateDatabase.bat and the setup scripts do
 * that (tools/DatabaseCreator/EnsureSde.ps1).
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.join(__dirname, "..", "..");

function parseArguments(argv) {
  const options = { check: false, dryRun: false, force: false, sdeDir: "", storeRoot: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--force") options.force = true;
    else if (argument === "--sde-dir") options.sdeDir = path.resolve(argv[++index] || "");
    else if (argument === "--store-root") options.storeRoot = path.resolve(argv[++index] || "");
    else if (argument === "--help" || argument === "-h") {
      process.stdout.write(
        "Usage: node tools/Maintenance/refresh-static-data.js [--check] [--dry-run] [--force] " +
        "[--sde-dir <folder>] [--store-root <folder>]\n",
      );
      process.exit(0);
    } else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

/**
 * Which generated tables may be replaced. `isRuntimeTable` is false for a table
 * the ownership map has never heard of, which is a default and not a finding, so
 * an unclassified table is skipped and reported, as syncStaticTables does.
 */
function selectTablesToReplace(generatedTables, { isClassified, isRuntimeTable, preserved = new Set() }) {
  const replace = [];
  const skipped = [];
  for (const table of generatedTables) {
    if (preserved.has(table)) skipped.push({ table, reason: "hand-curated authority table" });
    else if (!isClassified(table)) skipped.push({ table, reason: "not classified in tableOwnership.js" });
    else if (isRuntimeTable(table)) skipped.push({ table, reason: "runtime table (player or world state)" });
    else replace.push(table);
  }
  return { replace, skipped };
}

function hashTable(tableDir) {
  if (!fs.existsSync(tableDir)) return null;
  const hash = crypto.createHash("sha256");
  const names = fs.readdirSync(tableDir).sort();
  for (const name of names) {
    hash.update(name);
    hash.update(fs.readFileSync(path.join(tableDir, name)));
  }
  return hash.digest("hex");
}

function classifyTables(tables, generatedDataDir, liveDataDir) {
  return tables.map((table) => {
    const live = hashTable(path.join(liveDataDir, table));
    const generated = hashTable(path.join(generatedDataDir, table));
    return {
      table,
      state: live === null ? "new" : live === generated ? "unchanged" : "changed",
    };
  });
}

function copyTableDir(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true });
}

/**
 * Puts the generated tables in place. Each live table is moved to `asideDir`
 * and the generated one renamed into its place; when anything fails, every move
 * made so far is undone, so the store ends up as it started.
 */
function replaceTables({ tables, generatedDataDir, liveDataDir, asideDir, publishManifest }) {
  const moved = [];
  try {
    fs.mkdirSync(asideDir, { recursive: true });
    for (const table of tables) {
      const livePath = path.join(liveDataDir, table);
      const asidePath = path.join(asideDir, table);
      const hadLive = fs.existsSync(livePath);
      if (hadLive) fs.renameSync(livePath, asidePath);
      moved.push({ table, livePath, asidePath, hadLive, placed: false });
      fs.renameSync(path.join(generatedDataDir, table), livePath);
      moved[moved.length - 1].placed = true;
    }
    publishManifest?.();
    return moved.length;
  } catch (error) {
    for (const entry of moved.reverse()) {
      try {
        if (entry.placed) fs.rmSync(entry.livePath, { recursive: true, force: true });
        if (entry.hadLive) fs.renameSync(entry.asidePath, entry.livePath);
      } catch (rollbackError) {
        error.message += ` (rollback of ${entry.table} also failed: ${rollbackError.message})`;
      }
    }
    throw error;
  }
}

function findSdeDirectory(options, storeRoot, build) {
  if (options.sdeDir) return options.sdeDir;
  const name = `eve-online-static-data-${build}-jsonl`;
  const candidates = [
    path.join(storeRoot, "..", "sde", name),
    path.join(REPO_ROOT, "tools", "DataSync", "source_json", name),
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, "_sde.jsonl"))) || null;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

// hooks.beforeWrite runs after the tables are generated and compared, before the
// first change to the live store. The command takes the maintenance lease there.
async function refresh(options, io = { out: (line) => process.stdout.write(`${line}\n`) }, hooks = {}) {
  const { assertOutsideSourceStore, resolveStoreRoot } = require("../../server/src/gameStore/storeRoot");
  const { inspectInstalledStaticData, readStoreManifest, rebuildInstructions } = require("../../server/src/gameStore/staticDataBuild");
  const { CLIENT_COMPATIBILITY_PROFILE } = require("../../server/src/network/protocolProfile");
  const ownership = require("../../server/src/gameStore/tableOwnership");
  const creator = require("../DatabaseCreator/database-creator");
  const { EXTRACTION_PROFILE } = require("../DatabaseCreator/setup-inputs");

  // build is the client build the handshake advertises (the store's client records must match it);
  // sdeBuild is the public SDE the generated tables come from. CCP does not publish an SDE for every
  // client build, so they can differ (server/src/gameStore/releaseBuilds.js).
  const build = CLIENT_COMPATIBILITY_PROFILE.clientBuild;
  const { RELEASE_SDE_BUILD: sdeBuild } = require("../../server/src/gameStore/releaseBuilds");
  if (creator.DEFAULT_CLIENT_BUILD !== build || creator.DEFAULT_BUILD !== sdeBuild) {
    throw new Error(`The database creator builds SDE ${creator.DEFAULT_BUILD} for client ${creator.DEFAULT_CLIENT_BUILD} ` +
      `but the release serves SDE ${sdeBuild} for client ${build}; they must agree.`);
  }
  const storeRoot = options.storeRoot || resolveStoreRoot();
  const liveDataDir = assertOutsideSourceStore(path.join(storeRoot, "data"));
  const oldManifest = readStoreManifest(storeRoot);
  if (!fs.existsSync(liveDataDir) && oldManifest.status === "missing" &&
      !fs.existsSync(path.join(storeRoot, "gamestore.sqlite"))) {
    io.out(`No game store at ${storeRoot}; run CreateDatabase to build it.`);
    return { status: "no-store" };
  }

  const status = inspectInstalledStaticData({ storeRoot, dataDir: liveDataDir, expectedBuild: build, expectedSdeBuild: sdeBuild });
  const extraction = oldManifest.manifest?.clientStaticExtraction;
  if (status.status === "current" && !options.force) {
    io.out(`${status.message} Nothing to do (--force replaces the tables anyway).`);
    return { status: "current" };
  }
  io.out(status.message);
  if (options.check) {
    if (status.status !== "current") io.out(rebuildInstructions);
    return { status: status.status === "current" ? "current" : "stale" };
  }

  const { findClientRecords } = require("../DatabaseCreator/client-static-resources");
  if (extraction?.profile === EXTRACTION_PROFILE && !process.env.EVEJS_DATABASE_CLIENT_ROOT &&
      !fs.existsSync(findClientRecords(build) || "")) {
    throw new Error("This store has client-generated tables. Supply the matching EVE cache with " +
      "CreateDatabase.bat /force --client-root, or provide the extracted records through EVEJS_CLIENT_RECORDS_ROOT.");
  }

  const sdeDir = findSdeDirectory(options, storeRoot, sdeBuild);
  if (!sdeDir) {
    throw new Error(
      `The ${sdeBuild} SDE was not found in ${path.join(storeRoot, "..", "sde")} or tools/DataSync/source_json. ` +
      "Download it first: tools\\DatabaseCreator\\CreateDatabase.bat does, or " +
      `node scripts/DataSync/download-sde-jsonl-archive.js --build ${sdeBuild} --download --extract in a source checkout.`,
    );
  }

  const stamp = timestamp();
  const workDir = fs.mkdtempSync(path.join(storeRoot, ".refresh-"));
  try {
    const generatedDataDir = path.join(workDir, "data");
    io.out(`Generating tables from ${sdeDir} ...`);
    const manifest = await creator.createDatabase({
      sdeDir,
      outDir: generatedDataDir,
      build: sdeBuild,
      clientBuild: build,
      sdeUrl: creator.DEFAULT_SDE_URL,
      force: true,
    });

    const { replace, skipped } = selectTablesToReplace([...manifest.generatedTables, ...manifest.staticTables], {
      isClassified: ownership.isClassified,
      isRuntimeTable: ownership.isRuntimeTable,
    });
    const plan = classifyTables(replace, generatedDataDir, liveDataDir);
    const changed = plan.filter((entry) => entry.state !== "unchanged");
    io.out(`${replace.length} tables are replaceable: ${plan.filter((e) => e.state === "changed").length} changed, ` +
      `${plan.filter((e) => e.state === "new").length} new, ${plan.filter((e) => e.state === "unchanged").length} unchanged.`);
    for (const entry of changed) io.out(`  ${entry.state.padEnd(9)} ${entry.table}`);
    for (const entry of skipped) io.out(`  kept      ${entry.table} (${entry.reason})`);

    if (options.dryRun) {
      io.out("Dry run: nothing was changed.");
      return { status: "dry-run", plan, skipped };
    }
    if (typeof hooks.beforeWrite === "function") hooks.beforeWrite();

    const backupDir = path.join(storeRoot, "..", "backups",
      `static-data-${status.storeBuild || "unknown"}-${stamp}`);
    for (const entry of changed.filter((e) => e.state === "changed")) {
      copyTableDir(path.join(liveDataDir, entry.table), path.join(backupDir, "data", entry.table));
    }
    if (oldManifest.status === "read") {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(oldManifest.manifestPath, path.join(backupDir, "manifest.json"));
    }
    io.out(`Backed up the tables being replaced to ${backupDir}`);

    const retained = require("./preserve-skinr-catalogue").preserveCatalogueDesigns(storeRoot);
    if (retained) io.out(`Preserved ${retained} referenced SKINR catalogue layouts in the save.`);

    const nextManifest = {
      ...(oldManifest.manifest || {}),
      version: manifest.version,
      build: manifest.build,
      clientBuild: manifest.clientBuild,
      sdeUrl: manifest.sdeUrl,
      sdeMeta: manifest.sdeMeta,
      sdeSha256: manifest.sdeSha256,
      generatedTables: manifest.generatedTables,
      staticTables: manifest.staticTables,
      clientStaticExtraction: manifest.clientStaticExtraction,
      refreshedAt: new Date().toISOString(),
      refreshedFromBuild: status.storeBuild || null,
    };
    const stagedManifest = path.join(workDir, "manifest.json");
    fs.writeFileSync(stagedManifest, JSON.stringify(nextManifest, null, 2), "utf8");
    fs.mkdirSync(liveDataDir, { recursive: true });
    replaceTables({
      tables: changed.map((entry) => entry.table),
      generatedDataDir,
      liveDataDir,
      asideDir: path.join(workDir, "replaced"),
      publishManifest: () => fs.renameSync(stagedManifest, path.join(storeRoot, "manifest.json")),
    });
    io.out(`Static data refreshed to SDE build ${sdeBuild} for client build ${build}: ${changed.length} tables replaced. ` +
      "Player balances, licences and stock were preserved. Start the server and check the [GameStore] lines in the log.");
    return { status: "refreshed", replaced: changed.map((entry) => entry.table), backupDir };
  } finally {
    if (path.dirname(fs.realpathSync(workDir)) === fs.realpathSync(storeRoot)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const { resolveStoreRoot } = require("../../server/src/gameStore/storeRoot");
  const storeRoot = options.storeRoot || resolveStoreRoot();
  process.env.EVEJS_GAMESTORE_DATA_DIR = path.join(storeRoot, "data");
  // An explicit offline writer: the maintenance role takes an exclusive lease,
  // so this cannot run beside the server.
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "maintenance";

  let database = null;
  let failure = null;
  let staleExitCode = 0;
  try {
    const databasePath = path.join(storeRoot, "gamestore.sqlite");
    // Acquire maintenance ownership only for an existing database, and only
    // once the new tables exist (see the note at the top of this file).
    const takeOwnership = () => {
      if (options.dryRun || options.check || !fs.existsSync(databasePath)) return;
      database = require(path.join(REPO_ROOT, "server", "src", "gameStore"));
      try {
        database.acquirePersistenceOwnerLease({ recover: true });
      } catch (error) {
        if (String(error && error.code || "").startsWith("PERSISTENCE_OWNER")) {
          const refusal = new Error(
            "The game store is held by another process, probably the server. Stop the server and try again.",
          );
          refusal.exitCode = 2;
          throw refusal;
        }
        throw error;
      }
    };
    const result = await refresh(options, undefined, { beforeWrite: takeOwnership });
    // --check reports through the exit code so setup scripts can branch on it.
    if (options.check && result && result.status === "stale") staleExitCode = 3;
  } catch (error) {
    failure = error;
  }

  let exitCode = failure ? (Number(failure.exitCode) || 1) : staleExitCode;
  if (failure) {
    await new Promise((resolve) => process.stderr.write(`${failure.message}\n`, () => resolve()));
  }
  if (database) {
    try {
      const result = await database.shutdown("refresh-static-data");
      if (!result || result.success !== true) throw new Error(result && (result.errorMsg || result.code) || "unknown error");
    } catch (shutdownError) {
      exitCode = exitCode || 1;
      await new Promise((resolve) => process.stderr.write(
        `GameStore shutdown failed: ${shutdownError.message}\n`, () => resolve()));
    }
  }
  // Exit at once: modules the store loaded keep timers that read it, and a read
  // after shutdown would take the maintenance lease again and never release it.
  process.exit(exitCode);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`, () => process.exit(1));
  });
}

module.exports = { classifyTables, findSdeDirectory, hashTable, parseArguments, refresh, replaceTables, selectTablesToReplace };
