"use strict";

// Starts the server health sampler at boot so /health has history from the first minute.
// The sampler only reads process and runtime telemetry; see utils/serverHealthMonitor.js.

const path = require("path");

const database = require(path.join(__dirname, "../../gameStore"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { getServerHealthMonitor } = require(path.join(
  __dirname,
  "../../utils/serverHealthMonitor",
));

const mainThreadWatchdog = require(path.join(__dirname, "../../utils/mainThreadWatchdog"));

let unregisterShutdownHook = null;
let stallWatchdog = null;

module.exports = {
  enabled: true,
  serviceName: "serverHealthMonitor",
  exec() {
    const monitor = getServerHealthMonitor();
    if (monitor.start()) {
      log.debug("[ServerHealth] sampler started");
    }
    if (!unregisterShutdownHook) {
      unregisterShutdownHook = database.registerShutdownHook(
        "server-health-monitor",
        () => { monitor.stop(); if (stallWatchdog) { stallWatchdog.stop(); stallWatchdog = null; } },
      );
    }
    // N1: names the wrapped function that holds the game thread for 5 s or more (a freeze the log could
    // not name). LU_STALL_WATCHDOG_MS overrides the threshold; 0 turns it off.
    if (!stallWatchdog) {
      const thresholdMs = process.env.LU_STALL_WATCHDOG_MS === undefined
        ? mainThreadWatchdog.DEFAULT_THRESHOLD_MS : Number(process.env.LU_STALL_WATCHDOG_MS);
      if (thresholdMs > 0) {
        stallWatchdog = mainThreadWatchdog.start({
          thresholdMs,
          onReport: (report) => log.warn(
            `[MainThreadWatchdog] game thread was blocked ${report.blockedMs} ms; first named ${report.firstLabel} at ${report.firstBlockedMs} ms; ` +
            `samples: ${report.top.map((row) => `${row.label} x${row.samples}`).join(", ")}`),
        });
      }
    }
    return monitor;
  },
};
