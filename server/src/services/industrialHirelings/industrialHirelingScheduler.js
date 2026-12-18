"use strict";

const path = require("path");

const gates = require(path.join(__dirname, "../../config/subsystemGates"));

function reportSchedulerError(error) {
  const message = `[IndustrialHirelings] scheduler pass failed: ${String(
    error && error.message || error,
  )}`;
  try {
    require(path.join(__dirname, "../../utils/logger")).error(message);
  } catch (_loggingError) {
    try {
      process.stderr.write(`${message}\n`);
    } catch (_writeError) {
      // A closed stderr is not worth a crash; the pass failure is already lost.
    }
  }
}

function getDefaultConfig() {
  return require(path.join(__dirname, "../../config"));
}

function getDefaultCargoCustodyService() {
  return require("./industrialHirelingCargoCustody").getDefaultCargoCustodyService();
}

function getDefaultContractService() {
  return require("./industrialHirelingContracts").getDefaultContractService();
}

function getDefaultHirelingRuntime() {
  return require("./industrialHirelingRuntime").getDefaultIndustrialHirelingRuntime();
}

function getDefaultBookmarkLifecycle() {
  return require("./industrialHirelingBookmarkLifecycle");
}

function createIndustrialHirelingScheduler(options = {}) {
  const config = options.config || getDefaultConfig();
  const now = typeof options.now === "function" ? options.now : Date.now;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const reportError = typeof options.reportError === "function"
    ? options.reportError
    : reportSchedulerError;
  let cargoCustody = options.cargoCustody || null;
  let contractService = options.contractService || null;
  let hirelingRuntime = options.hirelingRuntime || null;
  let bookmarkLifecycle = options.bookmarkLifecycle || null;
  let timer = null;
  let passRunning = false;

  function isEnabled() {
    return gates.isEnabled("industrialHirelings", config);
  }

  function runPass() {
    // Two reasons to do nothing, and they are not the same reason: switched off
    // gets the one "off" shape, while a pass already in flight is a genuine skip
    // that succeeded. They used to share `{ success: true, data: { skipped: true } }`.
    if (!isEnabled()) return gates.disabledResult("industrialHirelings", config);
    if (passRunning) {
      return { success: true, data: { skipped: true, reason: "pass_in_flight" } };
    }
    passRunning = true;
    try {
      const nowMs = now();
      const maxJobs = Math.max(
        1,
        Math.trunc(Number(config.industrialHirelingsMaxJobsPerPass) || 4),
      );
      if (!cargoCustody) cargoCustody = getDefaultCargoCustodyService();
      if (!contractService) contractService = getDefaultContractService();
      if (!hirelingRuntime) hirelingRuntime = getDefaultHirelingRuntime();
      const cargoResult = cargoCustody.reconcileDueManifests(nowMs, { maxJobs });
      const expiryResult = contractService.reconcileExpired(nowMs, {
        maxJobs,
        beforeArchive(contract, atMs) {
          const stoodDown = hirelingRuntime.standDown(null, contract, { nowMs: atMs });
          if (stoodDown && stoodDown.success === true) {
            if (!bookmarkLifecycle) bookmarkLifecycle = getDefaultBookmarkLifecycle();
            const bookmarkResult = bookmarkLifecycle.removeContractBookmark(
              contract,
              { config },
            );
            // A disabled bookmark subsystem is not a failed archive. It reports
            // `success: false` now, the way every switched-off subsystem does, so
            // the check that used to read `success !== true` alone would have
            // failed every contract expiry on a server with bookmarks off.
            if (bookmarkResult && bookmarkResult.disabled === true) return stoodDown;
            if (!bookmarkResult || bookmarkResult.success !== true) {
              return bookmarkResult || {
                success: false,
                errorMsg: "INDUSTRIAL_HIRELING_BOOKMARK_REMOVE_FAILED",
              };
            }
          }
          return stoodDown;
        },
        afterArchive(contract) {
          if (typeof hirelingRuntime.releaseContractPresence === "function") {
            hirelingRuntime.releaseContractPresence(contract);
          }
        },
      });
      // A combat wing on follow_owner tracks its employer between systems:
      // when the owner's session reads a different system than the wing's
      // assignment, re-aim the assignment and plan a stargate route. Runs
      // before identity presence so the re-planned route is what Local sees.
      const followResult =
        typeof hirelingRuntime.reconcileFollowAssignments === "function"
          ? hirelingRuntime.reconcileFollowAssignments({ nowMs })
          : { success: true, data: { skipped: true } };
      // Arrival is not an event: a crew whose route completed above is still
      // virtual, and the scene-observed hook cannot fire for a system its
      // employer never left. Stand the arrivals up in the same pass. Mining
      // crews travel to their orders too, so this covers both kinds.
      // A crew whose ore anomaly ended moves on without waiting for a player
      // to enter its system (throttled and bounded inside the runtime).
      const oreAnomalyResult =
        typeof hirelingRuntime.reconcileFinishedOreAnomalies === "function"
          ? hirelingRuntime.reconcileFinishedOreAnomalies({ nowMs })
          : { success: true, data: { skipped: true } };
      // Gas crews searching for a gas site survey, take one or fly on; one
      // whose site ran out moves on (throttled and bounded inside the runtime).
      const gasSearchResult =
        typeof hirelingRuntime.reconcileGasSearches === "function"
          ? hirelingRuntime.reconcileGasSearches({ nowMs })
          : { success: true, data: { skipped: true } };
      const arrivalPresenceResult =
        typeof hirelingRuntime.reconcileArrivedCrewPresence === "function"
          ? hirelingRuntime.reconcileArrivedCrewPresence({ nowMs })
          : { success: true, data: { skipped: true } };
      // Navigation advances inside reconcileExpired's shared lifecycle pass.
      // Rebuild pilot presence afterward so Local and the command map observe
      // the crew's newly persisted system in this same scheduler tick.
      const identityResult =
        typeof hirelingRuntime.reconcileIdentityPresence === "function"
          ? hirelingRuntime.reconcileIdentityPresence({ nowMs })
          : { success: true, data: { skipped: true } };
      // Copy each crew's live command-burst counters onto its contract so the
      // LU-Monitor, which only ever reads the game store, can show whether the
      // support hull is boosting.
      const miningSupportResult =
        typeof hirelingRuntime.reconcileMiningSupportState === "function"
          ? hirelingRuntime.reconcileMiningSupportState({ nowMs })
          : { success: true, data: { skipped: true } };
      // Crew ore whose grant a failed write or a restart left uncommitted.
      const oreHandoverResult =
        typeof hirelingRuntime.reconcileOreHandovers === "function"
          ? hirelingRuntime.reconcileOreHandovers({ nowMs })
          : { success: true, data: { skipped: true } };
      const failures = [];
      if (!oreHandoverResult || oreHandoverResult.success !== true) {
        failures.push(
          oreHandoverResult && oreHandoverResult.errorMsg ||
          "INDUSTRIAL_HIRELING_ORE_HANDOVER_RECONCILE_FAILED",
        );
      }
      if (!miningSupportResult || miningSupportResult.success !== true) {
        failures.push(
          miningSupportResult && miningSupportResult.errorMsg ||
          "INDUSTRIAL_HIRELING_MINING_SUPPORT_RECONCILE_FAILED",
        );
      }
      if (!followResult || followResult.success !== true) {
        failures.push(
          followResult && followResult.errorMsg ||
          "INDUSTRIAL_HIRELING_FOLLOW_RECONCILE_FAILED",
        );
      }
      if (!oreAnomalyResult || oreAnomalyResult.success !== true) {
        failures.push(
          oreAnomalyResult && oreAnomalyResult.errorMsg ||
          "INDUSTRIAL_HIRELING_ORE_ANOMALY_MOVE_ON_FAILED",
        );
      }
      if (!gasSearchResult || gasSearchResult.success !== true) {
        failures.push(
          gasSearchResult && gasSearchResult.errorMsg ||
          "INDUSTRIAL_HIRELING_GAS_SEARCH_FAILED",
        );
      }
      if (!arrivalPresenceResult || arrivalPresenceResult.success !== true) {
        failures.push(
          arrivalPresenceResult && arrivalPresenceResult.errorMsg ||
          "INDUSTRIAL_HIRELING_ARRIVAL_PRESENCE_FAILED",
        );
      }
      if (!identityResult || identityResult.success !== true) {
        failures.push(
          identityResult && identityResult.errorMsg ||
          "INDUSTRIAL_HIRELING_IDENTITY_RECONCILE_FAILED",
        );
      }
      if (!cargoResult || cargoResult.success !== true) {
        failures.push(
          cargoResult && cargoResult.errorMsg ||
          "INDUSTRIAL_HIRELING_CARGO_RECONCILE_FAILED",
        );
      }
      if (!expiryResult || expiryResult.success !== true) {
        failures.push(
          expiryResult && expiryResult.errorMsg ||
          "INDUSTRIAL_HIRELING_EXPIRY_RECONCILE_FAILED",
        );
      }
      const success = failures.length === 0;
      if (!success) {
        reportError(new Error(failures.join(", ")));
      }
      return {
        success,
        errorMsg: success
          ? null
          : "INDUSTRIAL_HIRELING_SCHEDULER_RECONCILE_FAILED",
        data: {
          identity: identityResult && identityResult.data || null,
          cargo: cargoResult && cargoResult.data || null,
          expiry: expiryResult && expiryResult.data || null,
          follow: followResult && followResult.data || null,
          oreAnomalyMoveOn: oreAnomalyResult && oreAnomalyResult.data || null,
          gasSearch: gasSearchResult && gasSearchResult.data || null,
          arrivalPresence: arrivalPresenceResult && arrivalPresenceResult.data || null,
          miningSupport: miningSupportResult && miningSupportResult.data || null,
          failures,
        },
      };
    } catch (error) {
      reportError(error);
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_SCHEDULER_FAILED",
      };
    } finally {
      passRunning = false;
    }
  }

  function start() {
    if (!isEnabled()) {
      return gates.disabledResult("industrialHirelings", config);
    }
    if (timer) {
      return { success: true, data: { enabled: true, started: false, reused: true } };
    }
    const intervalMs = Math.max(
      1_000,
      Math.trunc(Number(config.industrialHirelingsSchedulerIntervalMs) || 5_000),
    );
    // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
    timer = setIntervalFn(require("../../utils/mainThreadBlockLedger").wrapTimer("industrialHirelings.pass", runPass), intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    runPass();
    return { success: true, data: { enabled: true, started: true, intervalMs } };
  }

  function stop() {
    if (timer) clearIntervalFn(timer);
    timer = null;
    return { success: true };
  }

  return Object.freeze({
    isEnabled,
    isRunning: () => Boolean(timer),
    runPass,
    start,
    stop,
  });
}

let defaultScheduler = null;
function getDefaultIndustrialHirelingScheduler() {
  if (!defaultScheduler) defaultScheduler = createIndustrialHirelingScheduler();
  return defaultScheduler;
}

function startDefaultIndustrialHirelingScheduler() {
  // Hired gas crews' custody of the gas they harvest, bound at boot whatever
  // the switches say: a crew transfer a restart left pending on a gas site is
  // settled (or cancelled) by it, and must never hold that site up for anyone.
  try {
    require("./industrialHirelingGasCustody").bindDefaultGasCrewCustody();
  } catch (error) {
    reportSchedulerError(error);
  }
  return getDefaultIndustrialHirelingScheduler().start();
}

module.exports = {
  createIndustrialHirelingScheduler,
  getDefaultIndustrialHirelingScheduler,
  startDefaultIndustrialHirelingScheduler,
};
