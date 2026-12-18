"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const v8 = require("v8");
const {
  PerformanceObserver,
  constants: performanceConstants,
  performance,
} = require("perf_hooks");

const log = require(path.join(__dirname, "../utils/logger"));
const workerMemoryProbe = require(path.join(
  __dirname,
  "../utils/workerMemoryProbe",
));
const mainThreadBlockLedger = require(path.join(
  __dirname,
  "../utils/mainThreadBlockLedger",
));

const CAPTURE_INTERVAL_MS = 10_000;
const COMMUNITY_BASELINE_MS = 100;
const CAPACITY_WARNING_MS = 120;
const CAPACITY_SOFT_LIMIT_MS = 130;
const CAPACITY_HARD_LIMIT_MS = CAPACITY_SOFT_LIMIT_MS;
const CAPACITY_EMERGENCY_SHED_MS = 500;
const CAPACITY_UNPLAYABLE_MS = 600;
const CAPACITY_MINIMUM_SAMPLES = 20;
const GC_RECENT_SAMPLE_LIMIT = 128;
const CONFIGURED_OUTPUT_DIR = String(
  process.env.EVEJS_RUNTIME_PERFORMANCE_DIR || "",
).trim();
const CONFIGURED_DATA_ROOT = String(process.env.EVEJS_DATA_ROOT || "").trim();
const OUTPUT_DIR = CONFIGURED_OUTPUT_DIR
  ? path.resolve(CONFIGURED_OUTPUT_DIR)
  : CONFIGURED_DATA_ROOT
    ? path.resolve(CONFIGURED_DATA_ROOT, "runtime-performance")
    : path.join(__dirname, "../../../_local/runtime-performance");
// b29 perf L9: latest.json is still rewritten at every 10 s capture, but the dated history line
// (runtime-performance-YYYY-MM-DD.jsonl, ~76 KB a line, ~650 MB a day at 10 s) is appended once per
// HISTORY_INTERVAL_MS (default 60 s), or at once when the capture's window was notable (a tick, gap or blocker of 500 ms or
// more); files older than KEEP_DAYS days are deleted (default 7; 0 keeps all). The history is a sample, not a 60 s summary.
// Gate and test scripts that read the history at 10 s set EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS=10000.
const DEFAULT_HISTORY_INTERVAL_MS = 60_000;
const DEFAULT_KEEP_DAYS = 7;
const HISTORY_FILE_PATTERN = /^runtime-performance-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function resolveHistoryPolicy(env = process.env) {
  const interval = Number(String(env.EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS ?? "").trim());
  const keep = String(env.EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS ?? "").trim();
  const keepDays = Number(keep);
  return {
    // A history line cannot be more often than a capture: 10 s is the floor, an hour the ceiling.
    intervalMs: Number.isFinite(interval) && interval >= CAPTURE_INTERVAL_MS && interval <= 3_600_000
      ? Math.trunc(interval) : DEFAULT_HISTORY_INTERVAL_MS,
    keepDays: keep !== "" && Number.isInteger(keepDays) && keepDays >= 0 && keepDays <= 3650
      ? keepDays : DEFAULT_KEEP_DAYS,
  };
}
const HISTORY_POLICY = resolveHistoryPolicy();
const LATEST_PATH = path.join(OUTPUT_DIR, "latest.json");
const LATEST_TEMP_PATH = path.join(OUTPUT_DIR, `latest.json.${process.pid}.tmp`);

let lastCaptureAtMs = 0;
let writeInFlight = false;
let lastWriteError = "";
let lastResourceSample = null;
let cumulativeWriteSkips = 0;
let lastHistoryAtMs = -Infinity;
let lastPrunedDayKey = "";

const GC_KIND_NAMES = Object.freeze({
  [performanceConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",
  [performanceConstants.NODE_PERFORMANCE_GC_MAJOR]: "major",
  [performanceConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
  [performanceConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakCallback",
});

function createEmptyGcKindSummary() {
  return {
    minor: { count: 0, totalDurationMs: 0, maximumDurationMs: 0 },
    major: { count: 0, totalDurationMs: 0, maximumDurationMs: 0 },
    incremental: { count: 0, totalDurationMs: 0, maximumDurationMs: 0 },
    weakCallback: { count: 0, totalDurationMs: 0, maximumDurationMs: 0 },
    unknown: { count: 0, totalDurationMs: 0, maximumDurationMs: 0 },
  };
}

function getGcKindName(kind) {
  return GC_KIND_NAMES[Math.trunc(toFiniteNumber(kind, -1))] || "unknown";
}

function addGcKindSample(summary, kind, durationMs) {
  const target = summary[getGcKindName(kind)] || summary.unknown;
  target.count += 1;
  target.totalDurationMs += durationMs;
  target.maximumDurationMs = Math.max(target.maximumDurationMs, durationMs);
}

function roundGcKindSummary(summary) {
  return Object.fromEntries(
    Object.entries(summary).map(([kind, values]) => [
      kind,
      {
        count: values.count,
        totalDurationMs: round(values.totalDurationMs),
        maximumDurationMs: round(values.maximumDurationMs),
      },
    ]),
  );
}

function createGcAccumulator(sampleLimit = GC_RECENT_SAMPLE_LIMIT) {
  const limit = Math.max(1, Math.trunc(toFiniteNumber(sampleLimit, GC_RECENT_SAMPLE_LIMIT)));
  const recentDurationsMs = new Float64Array(limit);
  const recentKinds = new Uint8Array(limit);
  const cumulativeKinds = createEmptyGcKindSummary();
  let cumulativeCount = 0;
  let cumulativeDurationMs = 0;
  let cumulativeMaximumDurationMs = 0;
  let recentCount = 0;
  let recentWriteIndex = 0;
  let lastObservedAtMs = 0;

  return {
    record(durationValue, kindValue, observedAtMs = Date.now()) {
      const durationMs = Math.max(0, toFiniteNumber(durationValue, 0));
      const kind = Math.max(0, Math.trunc(toFiniteNumber(kindValue, 0)));
      cumulativeCount += 1;
      cumulativeDurationMs += durationMs;
      cumulativeMaximumDurationMs = Math.max(cumulativeMaximumDurationMs, durationMs);
      addGcKindSample(cumulativeKinds, kind, durationMs);
      recentDurationsMs[recentWriteIndex] = durationMs;
      recentKinds[recentWriteIndex] = kind;
      recentWriteIndex = (recentWriteIndex + 1) % limit;
      recentCount = Math.min(limit, recentCount + 1);
      lastObservedAtMs = Math.max(lastObservedAtMs, Math.trunc(toFiniteNumber(observedAtMs, 0)));
    },
    summarize() {
      const durations = [];
      const recentKindSummary = createEmptyGcKindSummary();
      const oldestIndex = recentCount < limit ? 0 : recentWriteIndex;
      for (let offset = 0; offset < recentCount; offset += 1) {
        const index = (oldestIndex + offset) % limit;
        const durationMs = recentDurationsMs[index];
        durations.push(durationMs);
        addGcKindSample(recentKindSummary, recentKinds[index], durationMs);
      }
      const recent = summarizeValues(durations);
      return {
        retainedSampleLimit: limit,
        lastObservedAtMs,
        cumulative: {
          count: cumulativeCount,
          totalDurationMs: round(cumulativeDurationMs),
          maximumDurationMs: round(cumulativeMaximumDurationMs),
          kinds: roundGcKindSummary(cumulativeKinds),
        },
        recent: {
          count: recent.samples,
          totalDurationMs: round(durations.reduce((sum, value) => sum + value, 0)),
          averageDurationMs: recent.average,
          p95DurationMs: recent.p95,
          maximumDurationMs: recent.maximum,
          kinds: roundGcKindSummary(recentKindSummary),
        },
      };
    },
  };
}

// A short ring of individual pauses, kept alongside the accumulator's counters
// because they answer a different question: not "how much GC is this process
// doing" but "was THIS tick a garbage collection". Entry startTime is on the
// same performance.now() clock the space tick measures itself with, so the two
// can be intersected exactly -- which is how the four-second tick was cleared
// of being GC rather than assumed innocent.
const GC_PAUSE_WINDOW_LIMIT = 256;
const recentGcPauses = [];
let gcPausesDiscardedThroughMs = 0;

function recordGcPause(startPerfMs, durationMs, kind) {
  recentGcPauses.push({
    startPerfMs: toFiniteNumber(startPerfMs, 0),
    durationMs: Math.max(0, toFiniteNumber(durationMs, 0)),
    kind: getGcKindName(kind),
  });
  if (recentGcPauses.length > GC_PAUSE_WINDOW_LIMIT) {
    const removed = recentGcPauses.shift();
    gcPausesDiscardedThroughMs = removed.startPerfMs + removed.durationMs;
  }
}

/**
 * How much of [startPerfMs, endPerfMs) the process spent collecting garbage.
 * A pause straddling the boundary contributes only its overlap.
 */
function getGcPausesBetween(startPerfMs, endPerfMs) {
  const windowStart = Number(startPerfMs);
  const windowEnd = Number(endPerfMs);
  const kinds = {};
  let totalMs = 0;
  let maximumMs = 0;
  let count = 0;
  if (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd)) {
    return { available: gcObserverActive, count: 0, totalMs: 0, maximumMs: 0, kinds };
  }
  for (const pause of recentGcPauses) {
    const pauseEnd = pause.startPerfMs + pause.durationMs;
    const overlapMs = Math.min(pauseEnd, windowEnd) - Math.max(pause.startPerfMs, windowStart);
    if (overlapMs <= 0) {
      continue;
    }
    count += 1;
    totalMs += overlapMs;
    maximumMs = Math.max(maximumMs, overlapMs);
    kinds[pause.kind] = (kinds[pause.kind] || 0) + 1;
  }
  return {
    available: gcObserverActive,
    count,
    totalMs: round(totalMs),
    maximumMs: round(maximumMs),
    kinds,
  };
}

const gcAccumulator = createGcAccumulator();
let gcObserverActive = false;
let gcObserverError = "";
let gcObserver = null;

function consumeGcEntries(entries) {
  const observedAtMs = Date.now();
  for (const entry of entries) {
    const detailKind = entry && entry.detail && entry.detail.kind;
    const kind = Number.isFinite(detailKind) ? detailKind : entry && entry.kind;
    gcAccumulator.record(entry && entry.duration, kind, observedAtMs);
    recordGcPause(entry && entry.startTime, entry && entry.duration, kind);
  }
}

// The kill recorder intersects these with its measured synchronous segments.
// Drain this SAME observer before reading, including entries not yet delivered
// to its callback; creating another observer would duplicate the GC owner.
function getGcPauseIntervalsBetween(start, end) {
  if (gcObserver) consumeGcEntries(gcObserver.takeRecords());
  return { available: gcObserverActive, truncated: start < gcPausesDiscardedThroughMs,
    intervals: recentGcPauses.filter(pause => pause.startPerfMs < end &&
      pause.startPerfMs + pause.durationMs > start).map(pause => ({
      start: pause.startPerfMs, end: pause.startPerfMs + pause.durationMs,
    })) };
}

function initializeGcObserver() {
  try {
    const supportedEntryTypes = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
    if (!supportedEntryTypes.includes("gc")) {
      gcObserverError = "gc performance entries are not supported by this Node.js runtime";
      return;
    }
    gcObserver = new PerformanceObserver((list) => {
      consumeGcEntries(list.getEntries());
    });
    gcObserver.observe({ entryTypes: ["gc"] });
    gcObserverActive = true;
  } catch (error) {
    gcObserverError = error.message;
    gcObserver = null;
  }
}

initializeGcObserver();

function buildGcSummary() {
  return {
    available: gcObserverActive,
    observerActive: gcObserverActive,
    observerError: gcObserverError,
    ...gcAccumulator.summarize(),
  };
}

function buildCaptureSummary(
  buildDurationMs,
  writeInFlightAtCapture = false,
  writeSkipCount = 0,
) {
  const writeSkipped = writeInFlightAtCapture === true;
  return {
    configuredIntervalMs: CAPTURE_INTERVAL_MS,
    buildDurationMs: round(Math.max(0, toFiniteNumber(buildDurationMs, 0))),
    writeInFlightAtCapture: writeSkipped,
    writeSkipped,
    cumulativeWriteSkips: Math.max(0, Math.trunc(toFiniteNumber(writeSkipCount, 0))),
  };
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function round(value, digits = 3) {
  const scale = 10 ** digits;
  return Math.round(toFiniteNumber(value, 0) * scale) / scale;
}

function percentile(values, fraction) {
  const sorted = (Array.isArray(values) ? values : [])
    .map((value) => toFiniteNumber(value, 0))
    .sort((left, right) => left - right);
  if (sorted.length <= 0) return 0;
  const index = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1),
  );
  return sorted[index];
}

function summarizeValues(values) {
  const samples = (Array.isArray(values) ? values : [])
    .map((value) => Math.max(0, toFiniteNumber(value, 0)));
  if (samples.length <= 0) {
    return { samples: 0, average: 0, p95: 0, maximum: 0 };
  }
  return {
    samples: samples.length,
    average: round(samples.reduce((sum, value) => sum + value, 0) / samples.length),
    p95: round(percentile(samples, 0.95)),
    maximum: round(Math.max(...samples)),
  };
}

function summarizeRuntimeTicks(runtime) {
  const records = Array.isArray(runtime && runtime._recentTickSummaries)
    ? runtime._recentTickSummaries.slice(-120)
    : [];
  const targetMs = records.length > 0
    ? Math.max(1, toFiniteNumber(records[records.length - 1].targetTickIntervalMs, 100))
    : 100;
  const interval = summarizeValues(records.map((record) => record.actualIntervalMs));
  const work = summarizeValues(records.map((record) => record.tickDurationMs));
  // Event-loop time between ticks. workMs says what ticking costs; this says what
  // everything else in the process costs, and when the two disagree the tick is
  // not the thing to optimise.
  const outsideTick = summarizeValues(records.map((record) => record.outsideTickMs));
  // The individual multi-second ticks, each with what was inside it. A maximum
  // in the table above says a freeze happened; these say what froze.
  const stalls = Array.isArray(runtime && runtime._recentTickStalls)
    ? runtime._recentTickStalls.slice(-10)
    : [];
  return {
    targetMs,
    intervalMs: {
      ...interval,
      averageFromBaseline: round(interval.average - targetMs),
      p95FromBaseline: round(interval.p95 - targetMs),
      maximumFromBaseline: round(interval.maximum - targetMs),
    },
    workMs: work,
    outsideTickMs: outsideTick,
    stalls,
    latest: records.length > 0 ? { ...records[records.length - 1] } : null,
  };
}

function summarizeScenes(runtime) {
  return [...(runtime && runtime.scenes instanceof Map ? runtime.scenes.values() : [])]
    .map((scene) => {
      const recentWork = summarizeValues(
        Array.isArray(scene && scene._recentTickWorkMs)
          ? scene._recentTickWorkMs.slice(-120)
          : [],
      );
      return {
        systemID: Math.trunc(toFiniteNumber(scene && scene.systemID, 0)),
        playerSessions: scene && scene.sessions instanceof Map ? scene.sessions.size : 0,
        dynamicEntities: scene && scene.dynamicEntities instanceof Map
          ? scene.dynamicEntities.size
          : 0,
        tickWorkMs: recentWork,
      };
    })
    .sort((left, right) => left.systemID - right.systemID);
}

function aggregateHostCpuTimes(cpus = os.cpus()) {
  return (Array.isArray(cpus) ? cpus : []).reduce((summary, cpu) => {
    const times = cpu && cpu.times || {};
    const idle = Math.max(0, toFiniteNumber(times.idle, 0));
    const total = Object.values(times).reduce(
      (sum, value) => sum + Math.max(0, toFiniteNumber(value, 0)),
      0,
    );
    summary.idleMs += idle;
    summary.totalMs += total;
    return summary;
  }, { idleMs: 0, totalMs: 0 });
}

function sampleResources(nowMs = Date.now()) {
  const logicalProcessors = Math.max(1, (os.cpus() || []).length);
  const processUsage = process.cpuUsage();
  const hostTimes = aggregateHostCpuTimes();
  const eventLoop = typeof performance.eventLoopUtilization === "function"
    ? performance.eventLoopUtilization()
    : null;
  const current = {
    capturedAtMs: nowMs,
    processUsage,
    hostTimes,
    eventLoop,
  };
  const previous = lastResourceSample;
  lastResourceSample = current;

  const cumulativeUserSeconds = round(processUsage.user / 1_000_000, 6);
  const cumulativeSystemSeconds = round(processUsage.system / 1_000_000, 6);
  const base = {
    available: false,
    logicalProcessors,
    sampleWindowMs: 0,
    oneCorePercent: 0,
    machinePercent: 0,
    userPercentOfOneCore: 0,
    systemPercentOfOneCore: 0,
    eventLoopUtilizationPercent: 0,
    cumulativeUserSeconds,
    cumulativeSystemSeconds,
    cumulativeTotalSeconds: round(cumulativeUserSeconds + cumulativeSystemSeconds, 6),
  };
  if (!previous) {
    return {
      processCpu: base,
      hostCpu: {
        available: false,
        logicalProcessors,
        sampleWindowMs: 0,
        utilizationPercent: 0,
      },
    };
  }

  const elapsedMs = Math.max(1, nowMs - previous.capturedAtMs);
  const deltaUserUs = Math.max(0, processUsage.user - previous.processUsage.user);
  const deltaSystemUs = Math.max(0, processUsage.system - previous.processUsage.system);
  const elapsedUs = elapsedMs * 1_000;
  const userPercentOfOneCore = (deltaUserUs / elapsedUs) * 100;
  const systemPercentOfOneCore = (deltaSystemUs / elapsedUs) * 100;
  const oneCorePercent = userPercentOfOneCore + systemPercentOfOneCore;
  const hostTotalDeltaMs = Math.max(0, hostTimes.totalMs - previous.hostTimes.totalMs);
  const hostIdleDeltaMs = Math.max(0, hostTimes.idleMs - previous.hostTimes.idleMs);
  const hostBusyDeltaMs = Math.max(0, hostTotalDeltaMs - hostIdleDeltaMs);
  const eventLoopActiveDelta = eventLoop && previous.eventLoop
    ? Math.max(0, eventLoop.active - previous.eventLoop.active)
    : 0;
  const eventLoopIdleDelta = eventLoop && previous.eventLoop
    ? Math.max(0, eventLoop.idle - previous.eventLoop.idle)
    : 0;
  const eventLoopTotalDelta = eventLoopActiveDelta + eventLoopIdleDelta;

  return {
    processCpu: {
      ...base,
      available: true,
      sampleWindowMs: elapsedMs,
      oneCorePercent: round(oneCorePercent),
      machinePercent: round(oneCorePercent / logicalProcessors),
      userPercentOfOneCore: round(userPercentOfOneCore),
      systemPercentOfOneCore: round(systemPercentOfOneCore),
      eventLoopUtilizationPercent: round(
        eventLoopTotalDelta > 0 ? (eventLoopActiveDelta / eventLoopTotalDelta) * 100 : 0,
      ),
    },
    hostCpu: {
      available: hostTotalDeltaMs > 0,
      logicalProcessors,
      sampleWindowMs: elapsedMs,
      utilizationPercent: round(
        hostTotalDeltaMs > 0 ? (hostBusyDeltaMs / hostTotalDeltaMs) * 100 : 0,
      ),
    },
  };
}

const LIVING_UNIVERSE_STATUS_MAX_AGE_MS = 60_000;
function buildLivingUniverseSummary(nowMs) {
  try {
    const livingUniverseRuntime = require(path.join(
      __dirname,
      "./npc/ambientTraffic/livingUniverseRuntime",
    ));
    // No pilot work status is sampled, and its evidence is most of a walk.
    // LU T3b (20 Nov 2026): a census walk every 10 s capture was ~55 ms at 10k between ticks. Take
    // any status built in the last minute (the Monitor's, or an earlier capture's); statusAgeMs
    // says how old the census figures are. The scheduler block is always fresh.
    const status = livingUniverseRuntime.getStatus(nowMs, { roleWork: false, maxAgeMs: LIVING_UNIVERSE_STATUS_MAX_AGE_MS });
    return {
      statusAgeMs: Number(status.statusAgeMs) || 0,
      enabled: status.enabled,
      actorCount: status.actorCount,
      flightCount: status.flightCount,
      materializedShips: status.materializedShips,
      materializedSystems: status.materializedSystems,
      physicalBudget: status.physicalBudget,
      offGridAcceleration: status.offGridAcceleration,
      replacementHolds: status.replacementHolds,
      replacementCoverage: status.replacementCoverage,
      campaigns: status.campaigns,
      phases: status.phases,
      metrics: status.metrics,
      // Resident track R1: per-player hostility and kill-credit observability for stress
      // sampling and dashboards.
      hostility: status.hostility,
      killCredit: status.killCredit,
      scheduler: status.scheduler,
      persistenceIntervalMs: status.persistenceIntervalMs,
      persistence: status.persistence,
      // #511 diagnostics: hits, misses, clears, estimated bytes and size of the
      // off-grid fit snapshot cache, read when this row is built.
      miningFitSnapshotCache: typeof livingUniverseRuntime.getMiningFitSnapshotCacheStats === "function"
        ? livingUniverseRuntime.getMiningFitSnapshotCacheStats() : null,
      conflict: status.conflict,
      economy: {
        enabled: status.economy && status.economy.enabled,
        activeJobs: status.economy && status.economy.activeJobs,
        metrics: status.economy && status.economy.metrics,
        mobilization: status.economy && status.economy.mobilization,
        lastPulseError: status.economy && status.economy.lastPulseError,
        pulseTiming: status.economy && status.economy.pulseTiming,
        stockRows: status.economy && status.economy.stockRows,
        stockCache: status.economy && status.economy.stockCache,
        routePlanning: status.economy && status.economy.routePlanning,
        marketBatches: status.economy && status.economy.marketBatches,
        eventBridge: status.economy && status.economy.eventBridge,
        procurement: status.economy && status.economy.procurement,
        industry: status.economy && status.economy.industry,
        replacements: status.economy && status.economy.replacements,
        freight: status.economy && status.economy.freight,
        campaignSupply: status.economy && status.economy.campaignSupply,
        salvage: status.economy && status.economy.salvage,
        demandCoverage: status.economy && status.economy.demandCoverage,
      },
    };
  } catch (error) {
    return { error: error.message };
  }
}

// #511 diagnostics: the dungeon populationHints intern (common/frozenIntern.js).
// Read only when dungeonRuntimeState is already loaded; this never loads it.
function buildDungeonInternSummary() {
  try {
    const loaded = require.cache[require.resolve("../services/dungeon/dungeonRuntimeState")];
    if (!loaded || typeof loaded.exports.getPopulationHintsInternStats !== "function") return null;
    return loaded.exports.getPopulationHintsInternStats();
  } catch (error) {
    return { error: error.message };
  }
}

function buildXEveSummary() {
  try {
    return require(path.join(__dirname, "../services/xEve/xEveRuntime")).getSnapshot();
  } catch (error) {
    return { error: error.message };
  }
}

function buildCapacitySummary(runtimeTick) {
  const p95IntervalMs = toFiniteNumber(runtimeTick && runtimeTick.intervalMs && runtimeTick.intervalMs.p95, 0);
  const maximumIntervalMs = toFiniteNumber(
    runtimeTick && runtimeTick.intervalMs && runtimeTick.intervalMs.maximum,
    0,
  );
  const sampleCount = Math.max(
    0,
    Math.trunc(toFiniteNumber(runtimeTick && runtimeTick.intervalMs && runtimeTick.intervalMs.samples, 0)),
  );
  return {
    baselineMs: COMMUNITY_BASELINE_MS,
    warningMs: CAPACITY_WARNING_MS,
    softLimitMs: CAPACITY_SOFT_LIMIT_MS,
    hardLimitMs: CAPACITY_HARD_LIMIT_MS,
    emergencyShedMs: CAPACITY_EMERGENCY_SHED_MS,
    unplayableMs: CAPACITY_UNPLAYABLE_MS,
    minimumSamples: CAPACITY_MINIMUM_SAMPLES,
    sampleCount,
    status: maximumIntervalMs >= CAPACITY_UNPLAYABLE_MS
      ? "unplayable"
      : maximumIntervalMs >= CAPACITY_EMERGENCY_SHED_MS
        ? "emergency_shed"
        : sampleCount < CAPACITY_MINIMUM_SAMPLES
          ? "warming"
          : p95IntervalMs >= CAPACITY_SOFT_LIMIT_MS
            ? "soft_limit"
            : p95IntervalMs >= CAPACITY_WARNING_MS
              ? "warning"
              : "healthy",
    p95IntervalMs,
    maximumIntervalMs,
    p95FromBaselineMs: round(p95IntervalMs - COMMUNITY_BASELINE_MS),
    p95HeadroomToWarningMs: round(CAPACITY_WARNING_MS - p95IntervalMs),
    p95HeadroomToHardLimitMs: round(CAPACITY_HARD_LIMIT_MS - p95IntervalMs),
    p95HeadroomToEmergencyShedMs: round(CAPACITY_EMERGENCY_SHED_MS - p95IntervalMs),
    p95HeadroomToUnplayableMs: round(CAPACITY_UNPLAYABLE_MS - p95IntervalMs),
    maximumHeadroomToEmergencyShedMs: round(
      CAPACITY_EMERGENCY_SHED_MS - maximumIntervalMs,
    ),
    maximumHeadroomToUnplayableMs: round(CAPACITY_UNPLAYABLE_MS - maximumIntervalMs),
  };
}

/**
 * Attribution for the part of RSS that main-thread memoryUsage() cannot see.
 *
 * rss minus heapTotal has been growing ~500 MB/hour across long runs while
 * heapUsed and external stay flat, which rules out a main-thread JS leak. The
 * remaining candidates are worker-thread isolates, SQLite's page cache and
 * mmap window, libuv handles, and V8's non-heap spaces — so record all four
 * and let the next long run say which one it is.
 */
function buildNativeAttribution(memory, nowMs) {
  const attribution = {
    // Everything resident that the main isolate's heapTotal does not cover.
    unaccountedBytes: Math.max(0, memory.rss - memory.heapTotal),
    arrayBufferBytes: memory.arrayBuffers || 0,
    workers: workerMemoryProbe.collect(nowMs),
  };

  try {
    const spaces = v8.getHeapSpaceStatistics();
    attribution.heapSpaces = spaces.map((space) => ({
      name: space.space_name,
      sizeBytes: space.space_size,
      usedBytes: space.space_used_size,
      availableBytes: space.space_available_size,
      physicalBytes: space.physical_space_size,
    }));
  } catch (error) {
    attribution.heapSpacesError = error.message;
  }

  try {
    // A libuv handle leak (sockets, timers) is native growth with a flat heap,
    // which is exactly the shape being chased.
    const counts = {};
    for (const kind of process.getActiveResourcesInfo()) {
      counts[kind] = (counts[kind] || 0) + 1;
    }
    attribution.activeResources = counts;
  } catch (error) {
    attribution.activeResourcesError = error.message;
  }

  try {
    const sqliteStore = require(path.join(__dirname, "../gameStore/sqliteStore"));
    attribution.sqlite = sqliteStore.getStorageFootprint();
  } catch (error) {
    attribution.sqliteError = error.message;
  }

  return attribution;
}

function buildSnapshot(runtime, nowMs = Date.now()) {
  const memory = process.memoryUsage();
  const resources = sampleResources(nowMs);
  const runtimeTick = summarizeRuntimeTicks(runtime);
  return {
    schemaVersion: 4,
    capturedAtMs: nowMs,
    capturedAt: new Date(nowMs).toISOString(),
    timezoneOffsetMinutes: new Date(nowMs).getTimezoneOffset(),
    process: {
      pid: process.pid,
      uptimeSeconds: round(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      cpu: resources.processCpu,
      gc: buildGcSummary(),
      // Time the one thread that runs game logic spent deliberately stopped, by
      // primitive. Nothing else in this snapshot can see it: it is neither CPU
      // nor GC, and it does not show up as lateness on the tick that caused it.
      mainThreadBlocking: mainThreadBlockLedger.summarize(),
      nativeAttribution: buildNativeAttribution(memory, nowMs),
    },
    host: {
      cpu: resources.hostCpu,
      loadAverage: os.loadavg().map((value) => round(value)),
    },
    runtimeTick,
    capacity: buildCapacitySummary(runtimeTick),
    scenes: summarizeScenes(runtime),
    livingUniverse: buildLivingUniverseSummary(nowMs),
    xEve: buildXEveSummary(),
    dungeonIntern: buildDungeonInternSummary(),
  };
}

function getLocalDayKey(nowMs) {
  const date = new Date(nowMs);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

// A capture whose own 10 s window held a slow tick, a long gap between ticks or a long blocker is written to the history
// whatever the interval: the windowed blocker / save / tick fields of a capture cover only its own 10 s, so the sampled
// history would otherwise lose exactly the windows freeze triage needs (review b29 N3).
const NOTABLE_WINDOW_MS = CAPACITY_EMERGENCY_SHED_MS;
function isNotableWindow(snapshot) {
  const tick = (snapshot && snapshot.runtimeTick) || {};
  const top = tick.outsideTick && Array.isArray(tick.outsideTick.top3) ? tick.outsideTick.top3[0] : null;
  return [
    tick.workMs && tick.workMs.maximum,
    tick.intervalMs && tick.intervalMs.maximum,
    tick.outsideTickMs && tick.outsideTickMs.maximum,
    top && top.maximumMs,
  ].some((value) => toFiniteNumber(value, 0) >= NOTABLE_WINDOW_MS);
}

// True when a dated history line is due at nowMs (the first capture always is); then it counts as written.
// A clock that moved back (nowMs before the last line) writes at once rather than waiting for the old time.
// `force` (a notable window) writes now and restarts the interval from this capture.
function takeHistoryTurn(nowMs, intervalMs = HISTORY_POLICY.intervalMs, force = false) {
  const at = Number(nowMs);
  if (!force && Number.isFinite(at) && at >= lastHistoryAtMs && at - lastHistoryAtMs < intervalMs) return false;
  lastHistoryAtMs = Number.isFinite(at) ? at : Date.now();
  return true;
}

// Deletes runtime-performance-YYYY-MM-DD.jsonl files dated before (today - keepDays). Only files that match the
// name pattern, only in `dir`; keepDays 0 deletes nothing. One readdir + at most a few unlinks a day.
async function pruneHistory(dir, keepDays, nowMs) {
  if (!(keepDays > 0)) return [];
  const cutoff = getLocalDayKey(nowMs - keepDays * 86_400_000);
  const removed = [];
  for (const name of await fs.promises.readdir(dir)) {
    const match = HISTORY_FILE_PATTERN.exec(name);
    if (!match || match[1] >= cutoff) continue;
    try {
      await fs.promises.unlink(path.join(dir, name));
      removed.push(name);
    } catch (_error) { /* gone or busy: the next day's pass tries again */ }
  }
  return removed;
}

function queueWrite(snapshot) {
  if (writeInFlight) return;
  writeInFlight = true;
  const dayKey = getLocalDayKey(snapshot.capturedAtMs);
  const historyPath = path.join(OUTPUT_DIR, `runtime-performance-${dayKey}.jsonl`);
  const pretty = `${JSON.stringify(snapshot, null, 2)}\n`;
  const writeHistory = takeHistoryTurn(snapshot.capturedAtMs, HISTORY_POLICY.intervalMs, isNotableWindow(snapshot));
  const compact = writeHistory ? `${JSON.stringify(snapshot)}\n` : "";
  const prune = dayKey !== lastPrunedDayKey && HISTORY_POLICY.keepDays > 0;
  if (prune) lastPrunedDayKey = dayKey;
  fs.promises.mkdir(OUTPUT_DIR, { recursive: true })
    .then(() => Promise.all([
      // Written through a temp file and renamed into place. A plain writeFile
      // truncates first, and readers polling this file for readiness caught it
      // at zero bytes and concluded the server was not up.
      fs.promises.writeFile(LATEST_TEMP_PATH, pretty, "utf8")
        .then(() => fs.promises.rename(LATEST_TEMP_PATH, LATEST_PATH)),
      writeHistory ? fs.promises.appendFile(historyPath, compact, "utf8") : null,
      prune ? pruneHistory(OUTPUT_DIR, HISTORY_POLICY.keepDays, snapshot.capturedAtMs).catch(() => []) : null,
    ]))
    .then(() => {
      lastWriteError = "";
    })
    .catch((error) => {
      if (lastWriteError !== error.message) {
        log.warn(`[RuntimePerformance] Snapshot write failed: ${error.message}`);
      }
      lastWriteError = error.message;
    })
    .finally(() => {
      writeInFlight = false;
    });
}

function maybeCapture(runtime, nowMs = Date.now()) {
  const now = Math.max(0, toFiniteNumber(nowMs, Date.now()));
  if (now - lastCaptureAtMs < CAPTURE_INTERVAL_MS) return null;
  lastCaptureAtMs = now;
  const writeInFlightAtCapture = writeInFlight;
  const buildStartedAtMs = performance.now();
  // b23 D1.0: what held the game thread since the last capture: top3 blockers,
  // save phases per table, rows re-serialised per flush, sync flush call sites.
  // Taken here, not in buildSnapshot, so only the real capture clears it, and
  // before the build, so the capture's own reads count in the next window.
  const outsideTick = mainThreadBlockLedger.takeTelemetryWindow(now);
  const snapshot = buildSnapshot(runtime, now);
  snapshot.runtimeTick.outsideTick = outsideTick;
  // b24: what waited for the persistence worker in this window (batches, not rows).
  try {
    const saveQueue = require("../gameStore/persistenceWorker").takeSaveQueueWindow?.();
    if (saveQueue) outsideTick.saveQueue = saveQueue;
  } catch (_) { /* diagnostics only */ }
  // LU b29 perf M4/M5: market calls per method in this window, holder sizes.
  try {
    snapshot.perfCounters = require("./perfCountersTelemetry").capture(now);
  } catch (_) { /* diagnostics only */ }
  const buildDurationMs = performance.now() - buildStartedAtMs;
  if (writeInFlightAtCapture) cumulativeWriteSkips += 1;
  snapshot.capture = buildCaptureSummary(
    buildDurationMs,
    writeInFlightAtCapture,
    cumulativeWriteSkips,
  );
  queueWrite(snapshot);
  // b23 L3: this runs after the tick has been measured, so its time lands in
  // the gap before the next tick. Name it there when it is slow.
  mainThreadBlockLedger.noteTimerRun(
    "runtimePerformance.capture", buildStartedAtMs, performance.now() - buildStartedAtMs);
  return snapshot;
}

module.exports = {
  CAPTURE_INTERVAL_MS,
  COMMUNITY_BASELINE_MS,
  CAPACITY_WARNING_MS,
  CAPACITY_SOFT_LIMIT_MS,
  CAPACITY_HARD_LIMIT_MS,
  CAPACITY_EMERGENCY_SHED_MS,
  CAPACITY_UNPLAYABLE_MS,
  CAPACITY_MINIMUM_SAMPLES,
  LATEST_PATH,
  buildSnapshot,
  maybeCapture,
  getGcPausesBetween,
  getGcPauseIntervalsBetween,
  _testing: {
    HISTORY_POLICY,
    resolveHistoryPolicy,
    takeHistoryTurn,
    isNotableWindow,
    NOTABLE_WINDOW_MS,
    pruneHistory,
    getLocalDayKey,
    resetHistory() {
      lastHistoryAtMs = -Infinity;
      lastPrunedDayKey = "";
    },
    recordGcPause,
    aggregateHostCpuTimes,
    buildCapacitySummary,
    buildCaptureSummary,
    buildLivingUniverseSummary,
    buildGcSummary,
    createGcAccumulator,
    getGcKindName,
    percentile,
    sampleResources,
    summarizeValues,
    summarizeRuntimeTicks,
    resetResourceSample() {
      lastResourceSample = null;
    },
    resetGcPauses() {
      recentGcPauses.length = 0;
      gcPausesDiscardedThroughMs = 0;
    },
  },
};
