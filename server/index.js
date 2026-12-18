"use strict";

/**
 * EVE.js — Main Entry Point
 *
 * Boots the world with every stage enabled and starts the TCP server.
 * The startup sequence itself lives in bootstrap.js so other callers — the
 * gameplay test harness in particular — can boot the same world with the
 * listeners and durable owners switched off.
 */

const path = require("path");
const luUpdateGuard = require(path.join(__dirname, "./src/_secondary/luUpdateGuard"));
// Report an interrupted update before requiring program files that it may
// not yet have published, or inspecting the old Game database.
luUpdateGuard.enforceAtStart(null, { journalOnly: true });

// Check save compatibility and generated data before bootstrap imports can
// acquire persistence ownership, create a store or mutate world state.
try {
  const { prepareSharedStore } = require("./src/gameStore/startupSharedStore");
  prepareSharedStore(undefined, { checkOnly: true });
  const { resolveDataDir, resolveStoreRoot } = require("./src/gameStore/storeRoot");
  require("./src/gameStore/staticDataBuild").validateInstalledStaticData({
    storeRoot: resolveStoreRoot(), dataDir: resolveDataDir(),
    expectedBuild: require("./src/network/protocolProfile").CLIENT_COMPATIBILITY_PROFILE.clientBuild,
    expectedSdeBuild: require("./src/gameStore/releaseBuilds").RELEASE_SDE_BUILD,
  });
  prepareSharedStore();
} catch (error) {
  process.stderr.write(`[Startup] ${error.message}\n`);
  process.exit(1);
}

// This process is the durable owner for every runtime table not delegated to
// the wallet or scheduler authority. Set the role before any dependency can
// import gameStore transitively.
process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
// This process is the world, so opening the real store is the intent rather
// than an accident. gameStore warns at open without this; see its
// announceStoreAtOpen, and tools/with-scratch-store.js for the other side.
process.env.EVEJS_GAMESTORE_REAL_WORLD_ACK = "1";
process.env.EVEJS_GAMESTORE_OWNER_INSTANCE =
  `world-supervisor:${process.pid}:${require("node:crypto").randomUUID()}`;

// LU update framework (b23): refuse to start while a restore or update is unfinished, or on a
// world newer than this code. An install without tools/lu-update/ starts as before.
luUpdateGuard.enforceAtStart(
  require(path.join(__dirname, "./src/gameStore/storeRoot")).resolveStoreRoot());

// Logs used to be written to server/logs. Move them to the data root's logs folder before
// anything below writes a log. After the first start there is nothing left to move, and an
// EVEJS_DATA_ROOT set on purpose is never filled from the checkout.
const {
  adoptLegacyDataDir,
  describeAdoption,
} = require(path.join(__dirname, "./src/config/dataRootMigration"));
const legacyLogsAdoption = adoptLegacyDataDir("logs", path.join(__dirname, "logs"));

const pauseProfile = require("./src/utils/pauseProfiler").startPauseProfilerFromEnvironment();

const { bootWorld } = require(path.join(__dirname, "./bootstrap"));
const database = require(path.join(__dirname, "./src/gameStore"));
const {
  installOwnerProcessShutdown,
} = require(path.join(__dirname, "./src/gameStore/ownerProcessShutdown"));
const rotatingLog = require(path.join(__dirname, "./src/utils/rotatingLog"));
const log = require(path.join(__dirname, "./src/utils/logger"));
const killProfile = require("./src/_secondary/killProfile");

const legacyLogsMessage = describeAdoption("server/logs", legacyLogsAdoption);
if (legacyLogsMessage) {
  if (legacyLogsAdoption.status === "moved") {
    log.info(legacyLogsMessage);
  } else {
    log.warn(legacyLogsMessage);
  }
}

// This process owns its signals and exit codes. The store only shuts down when
// asked; Ctrl+C, a lost owner lease and process exit all come through here.
const { shutdownAndExit } = installOwnerProcessShutdown(database);
if (process.platform === "win32" && process.env.EVEJS_CONSOLE_CTRL_C_SHUTDOWN === "1") {
  const input = process.stdin;
  if (input.isTTY) {
    // Read Ctrl+C as input so Windows doesn't interrupt the calling batch shell.
    // Keep this mode through shutdown so another Ctrl+C can't abort the batch.
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    process.once("exit", () => input.setRawMode(wasRaw));
    input.on("data", (chunk) => {
      if (chunk.includes(0x03)) void shutdownAndExit("SIGINT");
    });
    input.unref();
  }
}
if (pauseProfile.enabled) {
  database.registerShutdownHook("pause-profile", () => pauseProfile.stop("shutdown"));
}
if (killProfile.enabled) {
  database.registerShutdownHook("kill-profile", () => killProfile.shutdown());
}

// Longest wait for the log files before a failed start exits anyway.
const FAILED_START_LOG_FLUSH_MS = 2000;

// main startup

void bootWorld({ appName: "eve.js server" }).catch(async (error) => {
  // Early boot stages can reject before the production-owner error handler.
  // Always preserve the cause, including when smoke tests disable info logs.
  log.err(`[Startup] ${error && error.stack || error}`);
  await pauseProfile.stop("boot-failed");
  await killProfile.shutdown();
  // bootWorld has already logged the failure and unwound the durable owners
  // and the store. The log files are written asynchronously and startup is
  // mostly synchronous work, so none of the failed start may be on disk yet:
  // write it out before exiting, or server.log shows no trace of it.
  await Promise.race([
    rotatingLog.flushAll(),
    new Promise((resolve) => setTimeout(resolve, FAILED_START_LOG_FLUSH_MS)),
  ]).catch(() => null);
  process.exit(1);
});
