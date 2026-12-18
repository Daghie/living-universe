"use strict";

// serverHealthMonitor remote service: what the in-game Server Health window polls.
// GM-only. Returns one JSON string built from the shared monitor snapshot, so the window,
// /health and the incident log all read the same numbers.

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const { throwWrappedUserError } = require(path.join(__dirname, "../../common/machoErrors"));
const { hasStaffDebugRole } = require(path.join(__dirname, "../chat/commands/commandAccess"));
const { getServerHealthMonitor } = require(path.join(__dirname, "../../utils/serverHealthMonitor"));
const { getServerCpuWatch } = require(path.join(__dirname, "../../utils/serverCpuWatch"));
const syncSaveStats = require(path.join(__dirname, "../../gameStore/syncSaveStats"));

// The window draws one bar per sample for the last two minutes.
const WINDOW_HISTORY_SAMPLES = 120;
// Close-watch captures sent to the window, newest first.
const WINDOW_CAPTURES = 10;
// Synchronous save sites sent to the Saves tab, most blocked time first.
const WINDOW_SYNC_SAVE_SITES = 40;

function isTruthyArgument(value) {
  if (value && typeof value === "object" && "value" in value) return isTruthyArgument(value.value);
  return value === true || value === 1 || value === "1" || value === "true";
}

function unwrapArgument(value) {
  if (value && typeof value === "object" && "value" in value) return unwrapArgument(value.value);
  return value;
}

function buildCloseWatchPayload(cpuWatch) {
  if (!cpuWatch) return null;
  const status = cpuWatch.getStatus();
  return { ...status, captures: status.captures.slice(0, WINDOW_CAPTURES) };
}

function buildWindowPayload(monitor, options = {}) {
  const snapshot = monitor.getSnapshot();
  const incidents = snapshot.incidents.slice();
  if (snapshot.openIncident) incidents.push(snapshot.openIncident);
  const payload = {
    schemaVersion: 4,
    running: snapshot.running,
    status: snapshot.status,
    statusSinceMs: snapshot.statusSinceMs,
    lastHealthyAtMs: snapshot.lastHealthyAtMs,
    nowMs: snapshot.nowMs,
    sampleIntervalMs: snapshot.sampleIntervalMs,
    thresholds: snapshot.thresholds,
    latest: snapshot.latest,
    window: snapshot.window,
    breakdown: snapshot.breakdown,
    history: snapshot.history.slice(-WINDOW_HISTORY_SAMPLES).map((sample) => ({
      atMs: sample.atMs,
      status: sample.status,
      eventLoopDelayMaxMs: sample.eventLoopDelayMaxMs,
      tickDurationMaxMs: sample.tickDurationMaxMs,
      tickLatenessMaxMs: sample.tickLatenessMaxMs,
      jumpCount: Array.isArray(sample.jumps) ? sample.jumps.length : 0,
    })),
    incidents: incidents.reverse(),
    scenes: null,
    closeWatch: buildCloseWatchPayload(options.cpuWatch),
    // Totals always; the per-site rows only while the Saves tab is showing.
    syncSaves: (options.syncSaveStats || syncSaveStats).getSnapshot({
      limit: options.includeSyncSaveSites ? WINDOW_SYNC_SAVE_SITES : 0,
    }),
  };
  if (options.includeScenes) payload.scenes = monitor.getSceneBreakdown();
  return payload;
}

class ServerHealthMonitorService extends BaseService {
  constructor(options = {}) {
    super("serverHealthMonitor");
    this._monitor = options.monitor || null;
    this._cpuWatch = options.cpuWatch || null;
    this._syncSaveStats = options.syncSaveStats || syncSaveStats;
  }

  _getCpuWatch() {
    return this._cpuWatch || getServerCpuWatch();
  }

  _requireStaff(session) {
    if (!hasStaffDebugRole(session)) {
      throwWrappedUserError("CustomNotify", {
        notify: "Server health is available to staff accounts only.",
      });
    }
  }

  _getMonitor() {
    return this._monitor || getServerHealthMonitor();
  }

  // args[0]: true to include the per-scene breakdown (the Scenes tab is showing).
  // args[1]: true to include the per-site synchronous save rows (the Saves tab is showing).
  Handle_GetHealthStatus(args, session) {
    this._requireStaff(session);
    const monitor = this._getMonitor();
    if (!monitor.isRunning()) monitor.start();
    return JSON.stringify(buildWindowPayload(monitor, {
      includeScenes: isTruthyArgument(Array.isArray(args) ? args[0] : args),
      includeSyncSaveSites: Array.isArray(args) && isTruthyArgument(args[1]),
      cpuWatch: this._getCpuWatch(),
      syncSaveStats: this._syncSaveStats,
    }));
  }

  // Starts the synchronous save counts again from zero, for example between measured runs.
  Handle_ResetSyncSaveStats(args, session) {
    this._requireStaff(session);
    this._syncSaveStats.reset();
    return JSON.stringify(this._syncSaveStats.getSnapshot({ limit: 0 }));
  }

  // args[0]: minutes to watch (1 to 60), or 0 to stop. Returns the close-watch status.
  Handle_SetCloseWatch(args, session) {
    this._requireStaff(session);
    const minutes = Number(unwrapArgument(Array.isArray(args) ? args[0] : args)) || 0;
    const cpuWatch = this._getCpuWatch();
    if (minutes > 0) {
      cpuWatch.start({ minutes, startedBy: Number(session && (session.characterID || session.charid)) || null });
    } else {
      cpuWatch.stop("stopped by staff");
    }
    return JSON.stringify(buildCloseWatchPayload(cpuWatch));
  }
}

module.exports = ServerHealthMonitorService;
module.exports._testing = {
  WINDOW_CAPTURES,
  WINDOW_HISTORY_SAMPLES,
  WINDOW_SYNC_SAVE_SITES,
  buildCloseWatchPayload,
  buildWindowPayload,
  isTruthyArgument,
};
