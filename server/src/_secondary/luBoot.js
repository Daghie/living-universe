"use strict";

// Living Universe's own steps of the server start, called from single lines in the stock
// server/bootstrap.js. `load(p)` is bootstrap's own require (paths relative to server/), so a test
// that stubs bootstrap's modules stubs these too.

const gates = require("../config/subsystemGates");

// asteroidBeltBootKeep: which saved belt rocks stock's start-up belt reset keeps instead of
// drop-and-reseed. off = stock drop, duty = only the LU start-up duty belts, all = every saved rock
// equal to what the generator would write again (miningRuntimeState.resetPersistedBeltAsteroidState).
function beltKeepOptions({ config, log, load, miningRuntimeState }) {
  const beltKeepMode = miningRuntimeState.normalizeBeltBootKeepMode(config.asteroidBeltBootKeep);
  if (!miningRuntimeState.BELT_BOOT_KEEP_MODES.includes(String(config.asteroidBeltBootKeep).trim().toLowerCase())) {
    log.warn(`[BeltKeep] unknown asteroidBeltBootKeep ${JSON.stringify(config.asteroidBeltBootKeep)}; using off (stock drop).`);
  }
  return {
    keepMode: beltKeepMode,
    dutyBeltIDs: () => {
      if (!gates.isEnabled("livingUniverse", config)) return [];
      return load("./src/space/npc/ambientTraffic/livingUniverseRuntime")
        .plan.ALL_DUTY_ROUTE_SPECS
        .filter((route) => route && !route.generatedResourceSite)
        .map((route) => route.dutyAnchorID);
    },
  };
}

// What the reset kept; the drop itself is stock's [BeltReset] line. #608: the reset keeps saved belt
// generations (ore types); say how many, so their growth can be read from the server log.
function reportBeltKeep({ log, beltReset, tookMs }) {
  if (beltReset.rerollDeferred) {
    log.info("[BeltKeep] Saved mining work is still pending. The one-time belt redraw will retry on a later startup.");
  }
  log.info(
    `[BeltKeep] mode=${beltReset.keepMode}: kept ${beltReset.rocksKept || 0} saved belt rock(s), ` +
      `dropped ${beltReset.entitiesCleared} in ${tookMs}ms; kept ` +
      `${beltReset.generationsKept || 0} saved belt generation(s)` +
      (beltReset.generationsDropped > 0 ? `, dropped ${beltReset.generationsDropped} once (#608).` : "."),
  );
}

// Live events use their own bounded, deadline-driven scheduler. They are not registered in the
// 100 ms space tick; observed content receives the shared space-runtime reference only when the
// feature is enabled.
function startLiveEvents({ config, log, load }) {
  try {
    const liveEventRuntime = load("./src/space/liveEvents/liveEventRuntime");
    const startResult = liveEventRuntime.start(
      config.liveEventsEnabled === true ? { spaceRuntime: load("./src/space/runtime") } : {},
    );
    if (startResult?.success === true && startResult.data?.enabled === true) {
      log.info(`[LiveEvents] Scheduler ready: queued=${Number(startResult.data.queueSize) || 0}.`);
      log.spacer();
    }
  } catch (err) {
    log.err(`[LiveEvents] Failed startup: ${err.message}`);
    log.spacer();
  }
}

// X-Eve runs outside the 100 ms space tick. Its admission governor reads recent tick summaries and
// preserves queued economic work whenever gameplay latency is under pressure. A failure here ends
// the start.
function startXEve({ log, load }) {
  try {
    const xEveRuntime = load("./src/services/xEve/xEveRuntime");
    const startResult = xEveRuntime.start({ spaceRuntime: load("./src/space/runtime") });
    if (startResult?.success !== true || startResult.data?.started !== true) {
      throw new Error(startResult && startResult.errorMsg || "X_EVE_RUNTIME_NOT_READY");
    }
    if (startResult.data.enabled === true) {
      const reconcileResult = load("./src/services/xEve/xEveEventBridge").reconcileRecentLivingEconomyEvents();
      if (!reconcileResult || reconcileResult.success !== true) {
        xEveRuntime.stop();
        throw new Error(
          `Living Economy journal reconciliation failed: ` +
          `${reconcileResult && reconcileResult.errorMsg || "UNKNOWN"}` +
          `${reconcileResult && reconcileResult.cause ? ` (${reconcileResult.cause})` : ""}`,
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
    throw err;
  }
}

// The gas sites of a world saved by LU 1.0.2, counted before stock's site scheduler starts and clears the ended ones.
function keepOldGasSites({ load }) {
  load("./src/_secondary/knownSpaceGasSites").firstLook();
}

module.exports = { beltKeepOptions, keepOldGasSites, reportBeltKeep, startLiveEvents, startXEve };
