/**
 * EVE.js — Main Entry Point
 *
 * Initializes the service manager, registers core game services,
 * and starts the TCP server.
 */

// This process is the durable owner for every runtime table not delegated to
// the wallet or scheduler authority. Set the role before any dependency can
// import gameStore transitively.
process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
process.env.EVEJS_GAMESTORE_OWNER_INSTANCE =
  `world-supervisor:${process.pid}:${require("node:crypto").randomUUID()}`;

const fs = require("fs");
const path = require("path");
const config = require(path.join(__dirname, "./src/config"));
const configInitialization = config.initializeConfigFiles();
const {
  CLIENT_COMPATIBILITY_PROFILE,
} = require(path.join(__dirname, "./src/network/protocolProfile"));
const rotatingLog = require(path.join(__dirname, "./src/utils/rotatingLog"));
const startupLogCleanup = rotatingLog.pruneOversizedLogArchivesSync(
  path.join(__dirname, "logs"),
);
const log = require(path.join(__dirname, "./src/utils/logger"));
const {
  installProcessLifecycleLogging,
} = require(path.join(__dirname, "./src/utils/processLifecycle"));
const {
  installSharedOverviewMotd,
} = require(path.join(__dirname, "./src/services/overview/overviewMotdBootstrap"));
const presenceReconciler = require(path.join(
  __dirname,
  "./src/services/_shared/presenceReconciler",
));

// Service framework
const ServiceManager = require(
  path.join(__dirname, "./src/services/serviceManager"),
);
const {
  createRuntimeContext,
} = require(path.join(__dirname, "./src/runtimeContext"));
const {
  createEvejsWebGatewayRuntime,
} = require(path.join(
  __dirname,
  "./src/_secondary/express/evejsWebGatewayRuntime",
));
const {
  loadSecondaryServices,
} = require(path.join(__dirname, "./src/secondaryServiceLoader"));

// network
const startTCPServer = require(path.join(__dirname, "./src/network/tcp"));

// database
const database = require(path.join(__dirname, "./src/gameStore"));
const {
  createProductionSchedulerRuntime,
} = require(path.join(
  __dirname,
  "./src/services/scheduler/productionSchedulerRuntime",
));
const {
  createProductionWalletAuthorityRuntime,
} = require(path.join(
  __dirname,
  "./src/services/account/productionWalletAuthorityRuntime",
));

// main startup

installProcessLifecycleLogging({ appName: "eve.js server" });

log.logAsciiLogo();
log.spacer();
log.info("starting eve.js...");
if (configInitialization.createdFiles.length > 0) {
  log.info(`[Config] Seeded ${configInitialization.createdFiles.length} missing domain file(s).`);
}
if (configInitialization.hydratedFiles.length > 0) {
  log.info(`[Config] Added missing defaults to ${configInitialization.hydratedFiles.length} domain file(s).`);
}
if (configInitialization.migratedFromLegacy) {
  log.info(
    `[Config] Migrated legacy root configuration to schema ${configInitialization.version.configSchemaVersion}.`,
  );
}
if (startupLogCleanup.deletedFiles > 0) {
  log.info(
    `[RotatingLog] Startup cleanup removed ${startupLogCleanup.deletedFiles} oversized log file(s) ` +
      `(${startupLogCleanup.deletedBytes} bytes; limit=${startupLogCleanup.maxArchiveBytes} bytes).`,
  );
}
if (startupLogCleanup.failedPaths.length > 0) {
  log.warn(
    `[RotatingLog] Startup cleanup could not inspect or remove ` +
      `${startupLogCleanup.failedPaths.length} log path(s).`,
  );
}
if (startupLogCleanup.skippedLockedPaths.length > 0) {
  log.info(
    `[RotatingLog] Startup cleanup left ${startupLogCleanup.skippedLockedPaths.length} ` +
      `oversized archive(s) owned by an active rotation.`,
  );
}
log.spacer();

// Display version info
log.debug(`EveJS Version: ${configInitialization.version.evejsVersion}`);
log.debug(`Project: ${CLIENT_COMPATIBILITY_PROFILE.projectVersion}`);
log.debug(`Client Version: ${CLIENT_COMPATIBILITY_PROFILE.clientVersion}`);
log.debug(`Client Build: ${CLIENT_COMPATIBILITY_PROFILE.clientBuild}`);
log.debug(`MachoNet Version: ${CLIENT_COMPATIBILITY_PROFILE.machoVersion}`);
log.line();

// Preload database into memory before services initialize
database.preloadAll();
log.line();

// Recreate any canonical fixtures (bootstrap characters, the player
// corporation 98000000 and its alliance 99000000) that a pruned or
// regenerated local database may be missing. Idempotent.
try {
  const {
    ensureCoreFixtures,
  } = require(path.join(__dirname, "./src/services/corporation/coreFixtureSeeder"));
  const fixtureSummary = ensureCoreFixtures();
  const seededCount =
    fixtureSummary.charactersCreated.length +
    (fixtureSummary.corporationCreated ? 1 : 0) +
    (fixtureSummary.allianceCreated ? 1 : 0);
  if (seededCount > 0) {
    log.info(
      `[CoreFixtures] Seeded missing fixtures: ${fixtureSummary.charactersCreated.length} character(s)` +
        `${fixtureSummary.corporationCreated ? ", player corporation" : ""}` +
        `${fixtureSummary.allianceCreated ? ", player alliance" : ""}.`,
    );
  }
  log.line();
} catch (err) {
  log.err(`[CoreFixtures] Failed startup fixture seeding: ${err.message}`);
  log.line();
}

// Repopulate mined-out asteroid belts. Belt fields regenerate deterministically
// whenever a scene is built, so this only has to drop the persisted depletion
// state that would otherwise delete each rock again on spawn. Must run before
// any scene exists. Ice sites respawn on their own lifecycle and are left alone.
if (config.asteroidBeltStartupReset === true) {
  try {
    const miningRuntimeState = require(path.join(
      __dirname,
      "./src/services/mining/miningRuntimeState",
    ));
    const beltResetStartedAtMs = Date.now();
    const beltReset = miningRuntimeState.resetPersistedBeltAsteroidState();
    const beltResetTookMs = Date.now() - beltResetStartedAtMs;
    if (beltReset.entitiesCleared > 0) {
      log.info(
        `[BeltReset] Repopulated ${beltReset.entitiesCleared} mined belt asteroid(s) across ` +
          `${beltReset.systemsTouched} system(s) in ${beltResetTookMs}ms.`,
      );
    }
    log.line();
  } catch (err) {
    log.err(`[BeltReset] Failed startup belt asteroid reset: ${err.message}`);
    log.line();
  }
}

// create and populate service manager
const serviceManager = new ServiceManager();
const gatewayRuntime = createEvejsWebGatewayRuntime({ serviceManager });
const runtimeContext = createRuntimeContext({
  serviceManager,
  gatewayRuntime,
  extensions: require(path.join(__dirname, "./src/extensions")).host,
});

// register services
const servicesDir = path.join(__dirname, "./src/services");

function loadServices(dir) {
  const files = fs.readdirSync(dir, { withFileTypes: true });
  for (const file of files) {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) {
      loadServices(fullPath);
    } else if (
      file.isFile() &&
      file.name.endsWith("Service.js") &&
      file.name !== "baseService.js" &&
      file.name !== "serviceManager.js"
    ) {
      try {
        const exported = require(fullPath);
        if (typeof exported === "function") {
          serviceManager.register(new exported());
        } else if (typeof exported === "object" && exported !== null) {
          for (const key in exported) {
            if (typeof exported[key] === "function") {
              serviceManager.register(new exported[key]());
            }
          }
        }
      } catch (err) {
        log.err(`failed to load service from ${fullPath}: ${err.message}`);
      }
    }
  }
}

loadServices(servicesDir);

if (serviceManager.lookup("trademgr") && !serviceManager.lookup("tradeMgr")) {
  serviceManager.registerAlias("tradeMgr", "trademgr");
}

log.success(`registered ${serviceManager.count} services`);
log.line();

// Fork listener-owning secondary services after service registration. Wormhole
// lifecycle work starts later, after the TCP startup path warms its runtime
// state, so its first budgeted slice never inherits cold-cache construction.
const secondaryServicesDir = path.join(__dirname, "./src/_secondary");
loadSecondaryServices(secondaryServicesDir, runtimeContext);

try {
  installSharedOverviewMotd(serviceManager);
  log.spacer();
} catch (err) {
  log.err(`[OverviewPresetMgr] Failed startup MOTD bootstrap: ${err.message}`);
  log.spacer();
}

// Start the presence reconciler (safety net that re-converges local-chat and
// station/structure guest visibility for missed fire-and-forget deltas).
try {
  presenceReconciler.start();
  log.spacer();
} catch (err) {
  log.err(`[PresenceReconcile] Failed to start: ${err.message}`);
  log.spacer();
}

// Live events use their own bounded, deadline-driven scheduler. They are not
// registered in the 100 ms space tick; observed content receives the shared
// space-runtime reference only when the feature is enabled.
try {
  const liveEventRuntime = require(path.join(
    __dirname,
    "./src/space/liveEvents/liveEventRuntime",
  ));
  const liveEventStartOptions = config.liveEventsEnabled === true
    ? { spaceRuntime: require(path.join(__dirname, "./src/space/runtime")) }
    : {};
  const startResult = liveEventRuntime.start(liveEventStartOptions);
  if (
    startResult &&
    startResult.success === true &&
    startResult.data &&
    startResult.data.enabled === true
  ) {
    log.info(
      `[LiveEvents] Scheduler ready: queued=${Number(startResult.data.queueSize) || 0}.`,
    );
    log.spacer();
  }
} catch (err) {
  log.err(`[LiveEvents] Failed startup: ${err.message}`);
  log.spacer();
}

// X-Eve runs outside the 100 ms space tick. Its admission governor reads
// recent tick summaries and preserves queued economic work whenever gameplay
// latency is under pressure.
try {
  const xEveRuntime = require(path.join(
    __dirname,
    "./src/services/xEve/xEveRuntime",
  ));
  const xEveStartOptions = config.xEveEnabled === true
    ? { spaceRuntime: require(path.join(__dirname, "./src/space/runtime")) }
    : {};
  const startResult = xEveRuntime.start(xEveStartOptions);
  if (
    config.xEveEnabled === true &&
    (
      !startResult ||
      startResult.success !== true ||
      !startResult.data ||
      startResult.data.started !== true
    )
  ) {
    throw new Error(startResult && startResult.errorMsg || "X_EVE_RUNTIME_NOT_READY");
  }
  if (
    startResult &&
    startResult.success === true &&
    startResult.data &&
    startResult.data.enabled === true
  ) {
    const reconcileResult = require(path.join(
      __dirname,
      "./src/services/xEve/xEveEventBridge",
    )).reconcileRecentLivingEconomyEvents();
    if (!reconcileResult || reconcileResult.success !== true) {
      xEveRuntime.stop();
      throw new Error(
        `Living Economy journal reconciliation failed: ` +
        `${reconcileResult && reconcileResult.errorMsg || "UNKNOWN"}`,
      );
    }
    log.info(
      `[X-Eve] Economic kernel ready: queued=${Number(startResult.data.scheduler.backlogTotal) || 0}.`,
    );
    log.spacer();
  }
} catch (err) {
  log.err(`[X-Eve] Failed startup: ${err.message}`);
  log.spacer();
  if (config.xEveEnabled === true) {
    throw err;
  }
}

// Start the TCP server with the service manager
const productionSchedulerRuntime = createProductionSchedulerRuntime();
const unregisterProductionSchedulerShutdown = database.registerShutdownHook(
  "production-scheduler",
  () => productionSchedulerRuntime.shutdown(),
);
const productionWalletAuthorityRuntime = createProductionWalletAuthorityRuntime();
const unregisterProductionWalletAuthorityShutdown = database.registerShutdownHook(
  "wallet-authority",
  () => productionWalletAuthorityRuntime.shutdown(),
);

void productionWalletAuthorityRuntime.start().then((walletResult) => {
  log.info(
    `[WalletAuthority] Process owner ready after flushing ${walletResult.preflightTables} parent table(s).`,
  );
  return productionSchedulerRuntime.start();
}).then((result) => {
  log.info(
    `[DurableScheduler] Owners ready; reconciled bills=${result.billJobs} bounty=${result.bountyJobs} industry=${result.industryJobs} marketExpiry=${result.marketExpiryJobs} skillQueue=${result.skillQueueJobs} expertSystems=${result.expertSystemJobs} raffles=${result.raffleJobs} calendar=${result.calendarJobs} globalSites=${result.globalSiteJobs}.`,
  );
  return startTCPServer(serviceManager);
}).catch(async (error) => {
  log.err(`[Startup] Failed while starting production owners: ${error.message}`);
  unregisterProductionSchedulerShutdown();
  unregisterProductionWalletAuthorityShutdown();
  await productionSchedulerRuntime.shutdown().catch(() => null);
  await productionWalletAuthorityRuntime.shutdown().catch(() => null);
  try {
    const storeShutdown = await database.shutdown("startup-owner-failure");
    if (!storeShutdown || storeShutdown.success !== true) {
      log.err(
        `[Startup] GameStore shutdown failed: ` +
          `${storeShutdown && storeShutdown.errorMsg || "UNKNOWN"}`,
      );
    }
  } catch (shutdownError) {
    log.err(`[Startup] GameStore shutdown failed: ${shutdownError.message}`);
  }
  process.exit(1);
});
