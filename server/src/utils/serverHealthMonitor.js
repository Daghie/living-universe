"use strict";

// Server health telemetry: a once-a-second sampler that classifies the world process as
// healthy, degraded or stalled, keeps a five-minute rolling history in memory and writes one
// log line when an incident starts and one when it ends.
//
// Inputs, all read-only:
// - Event-loop delay from a perf_hooks histogram, which catches stalls that start and end
//   between two samples (a timer-drift check only sees the stall the sample timer lands in).
// - Every space-runtime tick summary since the previous sample, not just the latest one, so
//   one slow tick inside the second is not lost. Each summary carries the tick profiler's
//   self-time per subsystem (space/tickProfiler.js) and its most expensive scene, so a
//   sample says where the tick time went and an incident names its likely cause.
// - Process CPU and memory.
// - Session jump traces started since the previous sample, so an incident records whether
//   jumps were happening. Jumps are recorded, never hidden: a jump stall is a real stall.
//
// The sampler never walks scene entities; the per-scene breakdown is built only on request.

const {
  monitorEventLoopDelay,
  performance,
} = require("node:perf_hooks");

const SAMPLE_INTERVAL_MS = 1000;
const HISTORY_SAMPLE_LIMIT = 300;
const INCIDENT_HISTORY_LIMIT = 20;
const EVENT_LOOP_HISTOGRAM_RESOLUTION_MS = 10;
const HEALTH_LOG_RELATIVE_PATH = ["logs", "server-health.log"];

const DEFAULT_THRESHOLDS = Object.freeze({
  degradedEventLoopDelayMs: 100,
  stalledEventLoopDelayMs: 2000,
  degradedTickDurationMs: 250,
  stalledTickDurationMs: 2000,
  degradedTickLatenessMs: 100,
  stalledTickLatenessMs: 2000,
});

// Sample rows kept per breakdown, so a sample stays small.
const BREAKDOWN_ROW_LIMIT = 8;
const SLOWEST_TICK_ROW_LIMIT = 5;
const INCIDENT_CAUSE_ROW_LIMIT = 3;

const STATUS_HEALTHY = "healthy";
const STATUS_DEGRADED = "degraded";
const STATUS_STALLED = "stalled";

function finiteOrNull(value) {
  // Number(null) is 0, and a missing reading must stay missing rather than read as 0 ms.
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundTenth(value) {
  const number = finiteOrNull(value);
  return number === null ? null : Math.round(Math.max(0, number) * 10) / 10;
}

function maxOrNull(values) {
  let best = null;
  for (const value of values) {
    const number = finiteOrNull(value);
    if (number !== null && (best === null || number > best)) best = number;
  }
  return best;
}

// { label: ms } -> rounded, largest first, at most `limit` rows; the rest are summed into one
// "(rest)" row so the rows still add up.
function topBreakdownRows(subsystemMs, limit = BREAKDOWN_ROW_LIMIT) {
  const rows = Object.entries(subsystemMs || {})
    .map(([label, ms]) => ({ label, ms: finiteOrNull(ms) }))
    .filter((row) => row.ms !== null && row.ms > 0)
    .sort((left, right) => right.ms - left.ms || (left.label < right.label ? -1 : 1));
  const totalMs = rows.reduce((sum, row) => sum + row.ms, 0);
  const kept = rows.slice(0, limit);
  const restMs = rows.slice(limit).reduce((sum, row) => sum + row.ms, 0);
  if (restMs > 0) kept.push({ label: "(rest)", ms: restMs });
  return kept.map((row) => ({
    label: row.label,
    ms: roundTenth(row.ms),
    pct: totalMs > 0 ? Math.round((row.ms / totalMs) * 1000) / 10 : 0,
  }));
}

function addInto(target, subsystemMs) {
  for (const [label, ms] of Object.entries(subsystemMs || {})) {
    const number = finiteOrNull(ms);
    if (number !== null && number > 0) target[label] = (target[label] || 0) + number;
  }
  return target;
}

// Sums sample breakdowns (each a row list) into one row list.
function sumSampleBreakdowns(samples, limit = BREAKDOWN_ROW_LIMIT) {
  const totals = {};
  let tickCount = 0;
  for (const sample of samples) {
    if (!sample || !Array.isArray(sample.breakdown)) continue;
    tickCount += Number(sample.tickCount) || 0;
    for (const row of sample.breakdown) addInto(totals, { [row.label]: row.ms });
  }
  return { tickCount, rows: topBreakdownRows(totals, limit) };
}

function slowerTick(left, right) {
  if (!left) return right || null;
  if (!right) return left;
  return (right.durationMs || 0) > (left.durationMs || 0) ? right : left;
}

// A tick summary for display: its parts and its most expensive scene. Only public solar
// systems are named, as in getSceneBreakdown.
function describeTickSummary(runtime, summary) {
  const worst = summary.worstScene || null;
  let scene = null;
  if (worst) {
    const systemID = Number(worst.systemID) || 0;
    let isPublic = false;
    try {
      isPublic = systemID > 0 && typeof runtime.listLoadedSolarSystemIDs === "function" &&
        runtime.listLoadedSolarSystemIDs().includes(systemID);
    } catch (_error) {
      isPublic = false;
    }
    const loaded = isPublic && runtime.scenes instanceof Map ? runtime.scenes.get(systemID) : null;
    scene = {
      systemID: isPublic ? systemID : null,
      systemName: loaded && loaded.system && loaded.system.solarSystemName
        ? String(loaded.system.solarSystemName)
        : null,
      private: !isPublic,
      workMs: roundTenth(worst.workMs),
      topLabel: worst.topLabel || null,
      topMs: roundTenth(worst.topMs),
    };
  }
  return {
    durationMs: roundTenth(summary.tickDurationMs),
    latenessMs: roundTenth(summary.latenessMs),
    breakdown: topBreakdownRows(summary.subsystemMs, SLOWEST_TICK_ROW_LIMIT),
    scene,
  };
}


function statusRank(status) {
  if (status === STATUS_STALLED) return 2;
  if (status === STATUS_DEGRADED) return 1;
  return 0;
}

function classifyStatus(metrics, thresholds = DEFAULT_THRESHOLDS) {
  const loop = finiteOrNull(metrics && metrics.eventLoopDelayMaxMs);
  const tick = finiteOrNull(metrics && metrics.tickDurationMaxMs);
  const late = finiteOrNull(metrics && metrics.tickLatenessMaxMs);
  if (
    (loop !== null && loop >= thresholds.stalledEventLoopDelayMs) ||
    (tick !== null && tick >= thresholds.stalledTickDurationMs) ||
    (late !== null && late >= thresholds.stalledTickLatenessMs)
  ) {
    return STATUS_STALLED;
  }
  if (
    (loop !== null && loop >= thresholds.degradedEventLoopDelayMs) ||
    (tick !== null && tick >= thresholds.degradedTickDurationMs) ||
    (late !== null && late >= thresholds.degradedTickLatenessMs)
  ) {
    return STATUS_DEGRADED;
  }
  return STATUS_HEALTHY;
}

function createEventLoopProbe() {
  const histogram = monitorEventLoopDelay({
    resolution: EVENT_LOOP_HISTOGRAM_RESOLUTION_MS,
  });
  histogram.enable();
  return {
    // Reads and clears the delay recorded since the previous read, in milliseconds.
    read() {
      const nsToMs = (value) => (Number.isFinite(value) ? value / 1e6 : null);
      const hasData = histogram.count > 0;
      const result = {
        maxMs: hasData ? nsToMs(histogram.max) : 0,
        meanMs: hasData ? nsToMs(histogram.mean) : 0,
        p99Ms: hasData ? nsToMs(histogram.percentile(99)) : 0,
      };
      histogram.reset();
      return result;
    },
    stop() {
      histogram.disable();
    },
  };
}

function defaultLoadSpaceRuntime() {
  return require("../space/runtime");
}

function defaultListSessions() {
  return require("../services/chat/sessionRegistry").getSessions();
}

function defaultAppendLog(line) {
  const { resolveDataRootPath } = require("../config/dataRoot");
  const rotatingLog = require("./rotatingLog");
  rotatingLog.append(resolveDataRootPath(...HEALTH_LOG_RELATIVE_PATH), line);
}

class ServerHealthMonitor {
  constructor(options = {}) {
    this._thresholds = Object.freeze({
      ...DEFAULT_THRESHOLDS,
      ...(options.thresholds || {}),
    });
    this._sampleIntervalMs = options.sampleIntervalMs || SAMPLE_INTERVAL_MS;
    this._nowMs = options.nowMs || (() => Date.now());
    this._monotonicMs = options.monotonicMs || (() => performance.now());
    this._cpuUsage = options.cpuUsage || ((previous) => process.cpuUsage(previous));
    this._memoryUsage = options.memoryUsage || (() => process.memoryUsage());
    this._createEventLoopProbe = options.createEventLoopProbe || createEventLoopProbe;
    this._loadSpaceRuntime = options.loadSpaceRuntime || defaultLoadSpaceRuntime;
    this._listSessions = options.listSessions || defaultListSessions;
    this._appendLog = options.appendLog || defaultAppendLog;
    this._setInterval = options.setInterval || setInterval;
    this._clearInterval = options.clearInterval || clearInterval;

    this._timer = null;
    this._eventLoopProbe = null;
    this._history = [];
    this._incidents = [];
    this._openIncident = null;
    this._startedAtMs = 0;
    this._status = STATUS_HEALTHY;
    this._statusSinceMs = 0;
    this._lastHealthyAtMs = 0;
    this._lastSampleMonotonicMs = 0;
    this._lastCpuUsage = null;
    this._lastTickStartedAtMonotonicMs = -Infinity;
    this._lastJumpTraceID = 0;
  }

  get thresholds() {
    return this._thresholds;
  }

  get sampleIntervalMs() {
    return this._sampleIntervalMs;
  }

  isRunning() {
    return this._timer !== null;
  }

  start() {
    if (this._timer) return false;
    const nowMs = this._nowMs();
    this._startedAtMs = nowMs;
    this._statusSinceMs = nowMs;
    this._lastHealthyAtMs = nowMs;
    this._lastSampleMonotonicMs = this._monotonicMs();
    this._lastCpuUsage = this._cpuUsage();
    this._eventLoopProbe = this._createEventLoopProbe();
    // Skip whatever ticks and jumps happened before the monitor started.
    this._consumeTickSummaries();
    this._consumeJumpTraces();
    this._timer = this._setInterval(() => {
      try {
        this.sample();
      } catch (_error) {
        // ignored: telemetry must never disturb the world.
      }
    }, this._sampleIntervalMs);
    if (this._timer && typeof this._timer.unref === "function") this._timer.unref();
    return true;
  }

  stop() {
    if (this._timer) {
      this._clearInterval(this._timer);
      this._timer = null;
    }
    if (this._eventLoopProbe) {
      this._eventLoopProbe.stop();
      this._eventLoopProbe = null;
    }
    return true;
  }

  _spaceRuntime() {
    try {
      return this._loadSpaceRuntime() || null;
    } catch (_error) {
      return null;
    }
  }

  _consumeTickSummaries() {
    const runtime = this._spaceRuntime();
    const recent = runtime && Array.isArray(runtime._recentTickSummaries)
      ? runtime._recentTickSummaries
      : [];
    const fresh = recent.filter(
      (summary) => summary &&
        Number(summary.startedAtMonotonicMs) > this._lastTickStartedAtMonotonicMs,
    );
    if (fresh.length > 0) {
      this._lastTickStartedAtMonotonicMs = Math.max(
        ...fresh.map((summary) => Number(summary.startedAtMonotonicMs)),
      );
    }
    const latest = runtime && runtime._lastTickSummary ? runtime._lastTickSummary : null;
    const subsystemTotals = {};
    let slowest = null;
    for (const summary of fresh) {
      addInto(subsystemTotals, summary.subsystemMs);
      if (!slowest || Number(summary.tickDurationMs) > Number(slowest.tickDurationMs)) {
        slowest = summary;
      }
    }
    return {
      breakdown: topBreakdownRows(subsystemTotals),
      slowestTick: slowest ? this._describeSlowestTick(runtime, slowest) : null,
      available: Boolean(latest),
      tickCount: fresh.length,
      tickDurationMaxMs: maxOrNull(fresh.map((summary) => summary.tickDurationMs)),
      tickLatenessMaxMs: maxOrNull(fresh.map((summary) => summary.latenessMs)),
      targetTickIntervalMs: latest ? finiteOrNull(latest.targetTickIntervalMs) : null,
      sceneCount: runtime && runtime.scenes instanceof Map ? runtime.scenes.size : null,
      tickedSceneCount: latest ? finiteOrNull(latest.tickedSceneCount) : null,
    };
  }

  _describeSlowestTick(runtime, summary) {
    return describeTickSummary(runtime, summary);
  }

  _consumeJumpTraces() {
    let sessions = [];
    try {
      sessions = this._listSessions() || [];
    } catch (_error) {
      sessions = [];
    }
    let sessionCount = 0;
    let inSpaceCount = 0;
    const jumps = [];
    let highestTraceID = this._lastJumpTraceID;
    for (const session of sessions) {
      if (!session) continue;
      sessionCount += 1;
      if (session._space) inSpaceCount += 1;
      const trace = session._jumpTimingTrace;
      const traceID = trace ? Number(trace.id) : 0;
      if (traceID > this._lastJumpTraceID) {
        jumps.push(String(trace.kind || "jump"));
        if (traceID > highestTraceID) highestTraceID = traceID;
      }
    }
    this._lastJumpTraceID = highestTraceID;
    return { sessionCount, inSpaceCount, jumps };
  }

  sample() {
    const nowMs = this._nowMs();
    const monotonicNowMs = this._monotonicMs();
    const elapsedMs = Math.max(1, monotonicNowMs - this._lastSampleMonotonicMs);
    this._lastSampleMonotonicMs = monotonicNowMs;

    const loop = this._eventLoopProbe
      ? this._eventLoopProbe.read()
      : { maxMs: 0, meanMs: 0, p99Ms: 0 };
    // A sample that fires far later than scheduled is itself a stall the histogram
    // may report only partially, so count the overshoot too.
    const sampleOvershootMs = Math.max(0, elapsedMs - this._sampleIntervalMs);
    const ticks = this._consumeTickSummaries();
    const people = this._consumeJumpTraces();

    let cpuPercent = null;
    if (this._lastCpuUsage) {
      const delta = this._cpuUsage(this._lastCpuUsage);
      cpuPercent = ((delta.user + delta.system) / (elapsedMs * 1000)) * 100;
    }
    this._lastCpuUsage = this._cpuUsage();
    const memory = this._memoryUsage() || {};

    const sample = {
      atMs: nowMs,
      eventLoopDelayMaxMs: roundTenth(Math.max(loop.maxMs || 0, sampleOvershootMs)),
      eventLoopDelayP99Ms: roundTenth(loop.p99Ms),
      eventLoopDelayMeanMs: roundTenth(loop.meanMs),
      tickCount: ticks.tickCount,
      tickDurationMaxMs: roundTenth(ticks.tickDurationMaxMs),
      tickLatenessMaxMs: roundTenth(ticks.tickLatenessMaxMs),
      targetTickIntervalMs: ticks.targetTickIntervalMs,
      sceneCount: ticks.sceneCount,
      tickedSceneCount: ticks.tickedSceneCount,
      breakdown: ticks.breakdown,
      slowestTick: ticks.slowestTick,
      sessionCount: people.sessionCount,
      inSpaceCount: people.inSpaceCount,
      jumps: people.jumps,
      cpuPercent: roundTenth(cpuPercent),
      rssMb: roundTenth((memory.rss || 0) / (1024 * 1024)),
      heapUsedMb: roundTenth((memory.heapUsed || 0) / (1024 * 1024)),
    };
    sample.status = classifyStatus(sample, this._thresholds);

    this._history.push(sample);
    while (this._history.length > HISTORY_SAMPLE_LIMIT) this._history.shift();
    this._trackIncident(sample);
    if (sample.status !== this._status) {
      this._status = sample.status;
      this._statusSinceMs = nowMs;
    }
    if (sample.status === STATUS_HEALTHY) this._lastHealthyAtMs = nowMs;
    return sample;
  }

  _trackIncident(sample) {
    const incident = this._openIncident;
    if (sample.status === STATUS_HEALTHY) {
      if (incident) {
        incident.endedAtMs = sample.atMs;
        incident.durationMs = Math.max(0, sample.atMs - incident.startedAtMs);
        this._openIncident = null;
        this._incidents.push(incident);
        while (this._incidents.length > INCIDENT_HISTORY_LIMIT) this._incidents.shift();
        this._writeLog({ event: "recovered", ...incident });
      }
      return;
    }
    if (!incident) {
      this._openIncident = {
        startedAtMs: sample.atMs,
        endedAtMs: null,
        durationMs: null,
        worstStatus: sample.status,
        samples: 0,
        peakEventLoopDelayMs: null,
        peakTickDurationMs: null,
        peakTickLatenessMs: null,
        peakCpuPercent: null,
        peakRssMb: null,
        jumps: {},
        subsystemMs: {},
        causes: [],
        slowestTick: null,
        sceneCount: sample.sceneCount,
        sessionCount: sample.sessionCount,
      };
      this._foldIntoIncident(this._openIncident, sample);
      this._writeLog({ event: "started", ...this._openIncident });
      return;
    }
    const previousWorst = incident.worstStatus;
    this._foldIntoIncident(incident, sample);
    if (statusRank(incident.worstStatus) > statusRank(previousWorst)) {
      this._writeLog({ event: "escalated", ...incident });
    }
  }

  _foldIntoIncident(incident, sample) {
    incident.samples += 1;
    if (statusRank(sample.status) > statusRank(incident.worstStatus)) {
      incident.worstStatus = sample.status;
    }
    incident.peakEventLoopDelayMs = maxOrNull([incident.peakEventLoopDelayMs, sample.eventLoopDelayMaxMs]);
    incident.peakTickDurationMs = maxOrNull([incident.peakTickDurationMs, sample.tickDurationMaxMs]);
    incident.peakTickLatenessMs = maxOrNull([incident.peakTickLatenessMs, sample.tickLatenessMaxMs]);
    incident.peakCpuPercent = maxOrNull([incident.peakCpuPercent, sample.cpuPercent]);
    incident.peakRssMb = maxOrNull([incident.peakRssMb, sample.rssMb]);
    incident.sceneCount = maxOrNull([incident.sceneCount, sample.sceneCount]);
    incident.sessionCount = maxOrNull([incident.sessionCount, sample.sessionCount]);
    for (const kind of sample.jumps) {
      incident.jumps[kind] = (incident.jumps[kind] || 0) + 1;
    }
    // Tick time by part over the unhealthy seconds; the top rows are the likely cause.
    for (const row of sample.breakdown || []) {
      if (row.label !== "(rest)") addInto(incident.subsystemMs, { [row.label]: row.ms });
    }
    incident.causes = topBreakdownRows(incident.subsystemMs, INCIDENT_CAUSE_ROW_LIMIT)
      .filter((row) => row.label !== "(rest)");
    incident.slowestTick = slowerTick(incident.slowestTick, sample.slowestTick);
  }

  _writeLog(record) {
    try {
      const line = JSON.stringify({
        time: new Date(this._nowMs()).toISOString(),
        ...record,
        startedAt: new Date(record.startedAtMs).toISOString(),
      });
      this._appendLog(`${line}\n`);
    } catch (_error) {
      // ignored: a failed log write must not stop sampling.
    }
  }

  getSnapshot() {
    const nowMs = this._nowMs();
    const history = this._history.slice();
    const latest = history[history.length - 1] || null;
    const window = (field) => maxOrNull(history.map((sample) => sample[field]));
    const unhealthySamples = history.filter((sample) => sample.status !== STATUS_HEALTHY).length;
    return {
      running: this.isRunning(),
      startedAtMs: this._startedAtMs || null,
      status: this._status,
      statusSinceMs: this._statusSinceMs || null,
      lastHealthyAtMs: this._lastHealthyAtMs || null,
      nowMs,
      sampleIntervalMs: this._sampleIntervalMs,
      thresholds: this._thresholds,
      latest,
      window: {
        sampleCount: history.length,
        unhealthySamples,
        worstEventLoopDelayMs: window("eventLoopDelayMaxMs"),
        worstTickDurationMs: window("tickDurationMaxMs"),
        worstTickLatenessMs: window("tickLatenessMaxMs"),
        peakCpuPercent: window("cpuPercent"),
        peakRssMb: window("rssMb"),
      },
      // Where tick time went: the last ten seconds, and the whole history.
      breakdown: {
        recent: sumSampleBreakdowns(history.slice(-10)),
        window: sumSampleBreakdowns(history),
        slowestTick: history.reduce((worst, sample) => slowerTick(worst, sample.slowestTick), null),
      },
      openIncident: this._openIncident ? { ...this._openIncident } : null,
      incidents: this._incidents.slice(),
      history,
    };
  }

  // Built on request only: walks every loaded scene once.
  getSceneBreakdown() {
    const runtime = this._spaceRuntime();
    if (!runtime || !(runtime.scenes instanceof Map)) {
      return { available: false, scenes: [], otherSceneCount: 0 };
    }
    const publicSystemIDs = new Set(
      typeof runtime.listLoadedSolarSystemIDs === "function"
        ? runtime.listLoadedSolarSystemIDs()
        : [],
    );
    const scenes = [];
    let otherSceneCount = 0;
    for (const scene of runtime.scenes.values()) {
      const systemID = Number(scene && scene.systemID) || 0;
      // Abyssal and other private host scenes are counted, never named.
      if (!scene || scene.sceneKind !== "solarSystem" || !publicSystemIDs.has(systemID)) {
        otherSceneCount += 1;
        continue;
      }
      const byKind = {};
      let dynamicCount = 0;
      let npcCount = 0;
      const dynamicEntities = scene.dynamicEntities instanceof Map
        ? scene.dynamicEntities.values()
        : [];
      for (const entity of dynamicEntities) {
        if (!entity) continue;
        dynamicCount += 1;
        const kind = String(entity.kind || "other");
        byKind[kind] = (byKind[kind] || 0) + 1;
        if (entity.kind === "ship" && entity.nativeNpc === true) npcCount += 1;
      }
      scenes.push({
        systemID,
        systemName: scene.system && scene.system.solarSystemName
          ? String(scene.system.solarSystemName)
          : null,
        sessionCount: scene.sessions instanceof Map ? scene.sessions.size : 0,
        staticCount: Array.isArray(scene.staticEntities) ? scene.staticEntities.length : 0,
        dynamicCount,
        npcCount,
        byKind,
        lastTickWorkMs: roundTenth(scene._lastTickWorkMs),
      });
    }
    scenes.sort((left, right) =>
      (right.lastTickWorkMs || 0) - (left.lastTickWorkMs || 0) ||
      right.dynamicCount - left.dynamicCount ||
      left.systemID - right.systemID);
    return { available: true, scenes, otherSceneCount };
  }
}

let sharedMonitor = null;

function getServerHealthMonitor() {
  if (!sharedMonitor) sharedMonitor = new ServerHealthMonitor();
  return sharedMonitor;
}

module.exports = {
  BREAKDOWN_ROW_LIMIT,
  DEFAULT_THRESHOLDS,
  HEALTH_LOG_RELATIVE_PATH,
  HISTORY_SAMPLE_LIMIT,
  SAMPLE_INTERVAL_MS,
  STATUS_DEGRADED,
  STATUS_HEALTHY,
  STATUS_STALLED,
  ServerHealthMonitor,
  classifyStatus,
  describeTickSummary,
  getServerHealthMonitor,
  sumSampleBreakdowns,
  topBreakdownRows,
};
