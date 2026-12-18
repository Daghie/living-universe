"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { stageFileAtomicSync } = require("./src/services/_shared/atomicFilePublication");

const INSTALL_ROOT = path.resolve(__dirname, "..");

function start({ database, log, installRoot = INSTALL_ROOT }) {
  const toolDir = path.join(installRoot, "tools", "lu-update");
  const reader = path.join(toolDir, "startupReadiness.js");
  if (!fs.existsSync(reader)) return;

  let request, readiness, stamp, observation;
  try {
    readiness = require(reader);
    request = readiness.readStartupRequest(installRoot);
    if (!request) return;
    stamp = require(path.join(toolDir, "stamp.js"));
    const installed = stamp.readStamp(installRoot);
    const expectedWorld = path.join(installRoot, ...request.worldPath.split("/"));
    if (!readiness.sameStamp(installed.stamp, request.stamp) ||
        installed.liveEvejsVersion !== request.stamp.evejsVersion ||
        fs.realpathSync.native(database._sqliteDbPath) !== fs.realpathSync.native(expectedWorld)) {
      throw new Error("The running Game save or release differs from the pending update.");
    }
    const host = require("./src/space/npc/ambientTraffic/livingModuleHost").getDefaultLivingModuleHost();
    if (!host.listModules().some(module => module.id === "livingUniverse")) {
      throw new Error("The Living Universe population module did not register.");
    }
    observation = host.observeStartupCompletion();
  } catch (error) {
    log.warn(`[LU update] Startup evidence unavailable: ${error.message}`);
    return;
  }

  let checking = false;
  let lastError = null;
  const interval = setInterval(check, 1000);
  interval.unref();
  const unregister = database.registerShutdownHook("lu-update-startup", stop);

  function stop() {
    clearInterval(interval);
    observation.stop();
    unregister();
  }

  async function check() {
    if (checking || database.isShutdownInProgress()) return;
    checking = true;
    try {
      const live = readiness.readStartupRequest(installRoot);
      if (live?.nonce !== request.nonce) return stop();
      const enabled = observation.read();
      if (enabled.some(module => !module.complete)) return;
      if (enabled.some(module => module.id === "livingUniverse")) {
        const population = require("./src/space/npc/ambientTraffic/livingUniverseRuntime").getStartupCompletion();
        if (!population || (request.hadSavedPopulation && !population.recovered)) return;
      }
      const corp = require("./src/_secondary/playerCorporations/server");
      if (corp.enabled && corp.getState() !== "running") return;
      if (enabled.some(module => module.id === "livingEconomy")) {
        const market = require("./src/services/market/marketDaemonClient").marketDaemonClient;
        await market.startupCheck();
        if (!market.getStatus().connected || observation.read().some(module => !module.complete)) return;
        if (!require("./src/space/npc/ambientTraffic/livingEconomyRuntime").confirmStartupPulse()) return;
      }
      if (database.isShutdownInProgress()) return;
      publish(database, readiness, installRoot, request);
      stop();
      log.info("[LU update] Game startup readiness recorded for the pending update.");
    } catch (error) {
      if (error.message !== lastError) {
        lastError = error.message;
        log.warn(`[LU update] Startup evidence pending: ${error.message}`);
      }
    } finally {
      checking = false;
    }
  }
}

function publish(database, readiness, installRoot, request) {
  const worldIdentity = readiness.readWorldIdentity(installRoot);
  if (!worldIdentity || request.worldIdentity && !readiness.sameWorldIdentity(request.worldIdentity, worldIdentity)) {
    throw new Error("The pending update's saved world changed before startup.");
  }
  const fence = database.acquirePersistenceOwnerLease();
  if (fence.ownerRole !== "world") throw new Error("Only the Game world owner can record startup readiness.");
  const receipt = {
    format: 1, nonce: request.nonce, stamp: request.stamp, worldPath: request.worldPath, worldIdentity,
    owner: { epoch: fence.epoch, instanceId: fence.instanceId }, readyAt: new Date().toISOString(),
  };
  // Validate the existing path before staging and the actual owner at rename.
  readiness.localFileStat(installRoot, readiness.READY_REL);
  const staged = stageFileAtomicSync(path.join(installRoot, readiness.READY_REL), JSON.stringify(receipt) + "\n");
  try {
    require("./src/gameStore/sqliteStore").withPersistenceOwnerPublicationSync(fence, () => {
      if (readiness.readStartupRequest(installRoot)?.nonce !== request.nonce ||
          !readiness.sameWorldIdentity(worldIdentity, readiness.readWorldIdentity(installRoot))) {
        throw new Error("The pending update changed before Game could publish startup readiness.");
      }
      staged.publish();
    });
  } finally {
    staged.discard();
  }
}

module.exports = { start };
