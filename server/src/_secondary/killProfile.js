"use strict";

// No runtime hooks, clocks, observers, timers or files when both switches are
// off. Wrapping at module initialization returns the ORIGINAL functions then,
// so the disabled destruction/phase paths allocate nothing and add no calls.
const PHASES = Object.freeze(["destruction", "wreck", "loot", "killmail",
  "bountySecurity", "dungeon", "luLossRecovery", "syncFlush", "gc", "other"]);
const engine = require("../modApi");

function createKillProfiler(options = {}) {
  const env = options.env || process.env;
  const recording = env.EVEJS_KILL_PROFILE === "1";
  const cpuEnabled = env.EVEJS_STALL_CPU_PROFILE === "1";
  const enabled = recording || cpuEnabled;
  const unchanged = fn => fn;
  if (!enabled) return { enabled: false, recording: false, wrapPhase: (_phase, fn) => fn,
    wrapDestruction: unchanged, wrapSessionDestruction: unchanged,
    wrapKillmail: unchanged, wrapLoss: unchanged, wrapOutcomeConsume: unchanged,
    beginTick() {}, finishTick() {}, shutdown: async () => {},
    status: () => ({ enabled: false }) };

  const { performance } = require("node:perf_hooks");
  const clock = options.clock || (() => performance.now());
  const log = options.log || require("../utils/logger");
  const directory = options.directory || require("../config/dataRoot").resolveDataRootPath("logs");
  const announce = (level, message) => { try { log[level](message); } catch (_) { /* diagnostic only */ } };
  const output = recording ? options.output || require("./killProfileOutput").createKillProfileOutput({
    directory, onError: error => announce("warn", `[KillProfile] output failed: ${error.message}`),
  }) : null;
  const { bounded, createStallCpuProfile } = require("./stallCpuProfile");
  const cpu = cpuEnabled ? options.cpu || createStallCpuProfile({ directory,
    durationMs: bounded(env.EVEJS_STALL_CPU_PROFILE_SECONDS, 10, 1, 30) * 1000,
    limit: Math.trunc(bounded(env.EVEJS_STALL_CPU_PROFILE_LIMIT, 3, 1, 3)),
    info: message => announce("info", message), warn: message => announce("warn", message),
  }) : null;
  // Start the existing observer before the first kill, including a first-tick
  // death before ordinary telemetry's first capture. No second GC observer.
  const gcIntervals = recording ? options.gcIntervals ||
    engine.performanceTelemetry.getGcPauseIntervalsBetween : null;
  const pending = new Map(), byEntity = new WeakMap();
  const pendingLimit = 2048, segmentLimit = 2048, summaryLimit = 4096;
  let tick = null, tickSequence = 0, sequence = 0, active = null, phase = "other", boundary = 0;
  let cpuEntity = null, closing = false, shutdownPromise, scheduled = false;
  let summaryCount = 0, summarySamples = [], summaryMax = Object.fromEntries(PHASES.map(key => [key, 0]));
  let records = 0, incomplete = 0;
  const boot = `${Date.now()}-${process.pid}`;

  function settle(at) {
    if (!active) return;
    const duration = Math.max(0, at - boundary);
    active.totals[phase] += duration;
    if (duration > 0) {
      const last = active.segments.at(-1);
      if (last && last.phase === phase && last.end === boundary) last.end = at;
      else if (active.segments.length < segmentLimit) active.segments.push({ start: boundary, end: at, phase });
      else active.detailTruncated = true;
    }
    active.lastEnd = at;
    boundary = at;
  }

  function run(row, label, fn, receiver, args) {
    const previous = active, previousPhase = phase;
    const start = clock();
    settle(start);
    active = row; phase = label; boundary = start;
    try { return Reflect.apply(fn, receiver, args); }
    finally {
      const end = clock(); settle(end);
      active = previous; phase = previousPhase; boundary = end;
    }
  }

  function schedule() {
    if (scheduled || closing) return;
    scheduled = true;
    // GC performance entries are delivered after the synchronous kill stack.
    // The second turn also lets same-turn killmail/loss work join its row.
    setImmediate(() => setImmediate(() => {
      scheduled = false;
      flushReady();
    }));
  }

  function find(entityID) { return pending.get(String(entityID)); }
  function related(fn, resolve, label, observesLoss = false) {
    if (!recording) return fn;
    return function (...args) {
      const row = resolve(args) || active;
      if (!row || row.emitted || closing) return Reflect.apply(fn, this, args);
      const result = run(row, label, fn, this, args);
      if (observesLoss && (result === true || result?.success === true)) row.lossObserved = true;
      schedule();
      return result;
    };
  }

  function begin(scene, entity) {
    const prior = byEntity.get(entity) || find(entity.itemID);
    if (prior && !prior.emitted) { byEntity.set(entity, prior); return prior; }
    if (pending.size >= pendingLimit) emit(pending.values().next().value, "pending-capacity");
    const start = clock();
    const row = { id: ++sequence, entityID: String(entity.itemID), systemID: Number(entity.systemID || scene?.systemID) || 0,
      victimKind: entity.livingUniverseActorID ? "LU pilot" : entity.nativeNpc === true || entity.npc === true
        ? "ambient NPC" : "player", typeID: Number(entity.typeID) || 0,
      entityCount: (scene?.dynamicEntities?.size || 0) + (scene?.staticEntitiesByID?.size || 0),
      tick, startedAtMs: Date.now(), firstStart: start, lastEnd: start, destroyed: false, emitted: false,
      lossExpected: Boolean(entity.livingUniverseActorID), lossObserved: false,
      totals: Object.fromEntries(PHASES.map(key => [key, 0])), segments: [], blocks: [], detailTruncated: false };
    pending.set(row.entityID, row); byEntity.set(entity, row);
    return row;
  }

  function destruction(fn, label = "other", resolveSession) {
    return function (...args) {
      const context = resolveSession ? resolveSession(args[0]) : null;
      const entity = resolveSession ? context?.entity : args[1];
      if (closing || !entity || entity.kind !== "ship") return Reflect.apply(fn, this, args);
      const scene = resolveSession ? context.scene : typeof args[0] === "object" ? args[0]
        : args[2]?.scene || engine.space.scenes.get(Number(args[0]));
      const wasPresent = scene?.dynamicEntities?.has(entity.itemID) === true;
      const entityCount = recording ? (scene?.dynamicEntities?.size || 0) + (scene?.staticEntitiesByID?.size || 0) : 0;
      if (!recording) {
        const previous = cpuEntity;
        cpuEntity = entity.itemID;
        let result;
        try {
          result = Reflect.apply(fn, this, args);
          return result;
        } finally {
          const removed = wasPresent && scene?.dynamicEntities?.has(entity.itemID) !== true;
          if (previous !== entity.itemID && tick && (removed || result?.success === true && result.replayed !== true)) tick.kills++;
          cpuEntity = previous;
        }
      }
      const row = begin(scene, entity), nested = active === row;
      let result;
      try {
        result = run(row, label, fn, this, args);
        return result;
      } finally {
        const removed = wasPresent && scene?.dynamicEntities?.has(entity.itemID) !== true;
        if (!nested && !row.destroyed && (removed || result?.success === true && result.replayed !== true)) {
          row.destroyed = true;
          row.tick = tick;
          row.entityCount = entityCount;
          row.destructionResult = result?.success === true ? "completed" : "removal-pending";
          if (row.tick) row.tick.kills++;
        } else if (!nested && !row.destroyed && result?.replayed === true) {
          // A durable native receipt can acknowledge a death long after the
          // original row was written. That acknowledgment is not another kill.
          row.emitted = true;
          if (pending.get(row.entityID) === row) pending.delete(row.entityID);
        }
        if (!nested) schedule();
      }
    };
  }

  // GC and blocking are exclusive addends. Remove each overlap from the phase
  // that contained it; ledger entries are already outermost-only. GC wins if
  // an entry intersects a synchronous primitive, so it cannot count twice.
  function subtractInterval(row, start, end, target) {
    for (const segment of row.segments) {
      const overlap = Math.max(0, Math.min(end, segment.end) - Math.max(start, segment.start));
      if (overlap <= 0) continue;
      const amount = Math.min(overlap, row.totals[segment.phase]);
      row.totals[segment.phase] -= amount;
      row.totals[target] += amount;
    }
  }

  function emit(row, reason) {
    if (!row || row.emitted || active === row) return;
    row.emitted = true;
    if (pending.get(row.entityID) === row) pending.delete(row.entityID);
    if (!row.destroyed) return;
    const measuredMs = Object.values(row.totals).reduce((sum, value) => sum + value, 0);
    let pauses = { available: false, intervals: [] };
    try { pauses = gcIntervals(row.firstStart, row.lastEnd); } catch (_) { /* mark unavailable */ }
    for (const block of row.blocks) subtractInterval(row, block.start, block.end, "syncFlush");
    let gcMs = 0;
    for (const pause of pauses.intervals || []) {
      for (const segment of row.segments) {
        const start = Math.max(pause.start, segment.start), end = Math.min(pause.end, segment.end);
        if (end <= start) continue;
        let blocked = 0;
        for (const block of row.blocks) blocked += Math.max(0, Math.min(end, block.end) - Math.max(start, block.start));
        const syncPart = Math.min(end - start, blocked, row.totals.syncFlush);
        const phasePart = Math.min(end - start - syncPart, row.totals[segment.phase]);
        row.totals.syncFlush -= syncPart;
        row.totals[segment.phase] -= phasePart;
        gcMs += syncPart + phasePart;
      }
    }
    row.totals.gc = gcMs;
    const phasesMs = Object.fromEntries(PHASES.map(key => [key, Math.round(row.totals[key] * 1e6) / 1e6]));
    const lossStatus = !row.lossExpected ? "not-applicable" : row.lossObserved ? "observed" : reason;
    if (row.lossExpected && !row.lossObserved) incomplete++;
    const record = { v: 1, boot, id: row.id, at: row.startedAtMs,
      tick: row.tick?.id ?? null, tickKills: row.tick?.kills ?? null,
      systemID: row.systemID, victimKind: row.victimKind, entityID: row.entityID, typeID: row.typeID,
      entityCount: row.entityCount, totalMs: measuredMs, elapsedMs: row.lastEnd - row.firstStart,
      destructionResult: row.destructionResult,
      phasesMs, lossStatus, gcAvailable: pauses.available === true,
      detailTruncated: row.detailTruncated || pauses.truncated === true,
      syncCalls: row.blocks.length,
      syncByLabel: Object.fromEntries([...new Set(row.blocks.map(block => block.label))].map(label => [label,
        row.blocks.filter(block => block.label === label).reduce((sum, block) => sum + block.end - block.start, 0)])) };
    output.append(JSON.stringify(record) + "\n"); records++;
    summaryCount++;
    if (summarySamples.length >= summaryLimit) summarySamples.shift();
    summarySamples.push(phasesMs);
    for (const key of PHASES) summaryMax[key] = Math.max(summaryMax[key], phasesMs[key]);
  }

  function flushReady(forceReason) {
    const at = Date.now();
    for (const row of pending.values()) {
      if (forceReason || !row.lossExpected || row.lossObserved || at - row.startedAtMs >= 60_000) {
        emit(row, forceReason || "not-observed-within-60s");
      }
    }
  }

  function summary() {
    if (!summaryCount) return;
    const phasesMs = {};
    for (const key of PHASES) {
      const values = summarySamples.map(sample => sample[key]).sort((a, b) => a - b);
      const percentile = q => values[Math.max(0, Math.ceil(values.length * q) - 1)] || 0;
      const middle = Math.floor(values.length / 2);
      const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
      phasesMs[key] = { median, p95: percentile(0.95), max: summaryMax[key] };
    }
    announce("info", `[KillProfile] minute ${JSON.stringify({ count: summaryCount,
      samples: summarySamples.length, phasesMs, incomplete, output: output.status() })}`);
    summaryCount = 0; summarySamples = [];
    summaryMax = Object.fromEntries(PHASES.map(key => [key, 0]));
  }

  const ledger = recording ? options.ledger || require("../utils/mainThreadBlockLedger") : null;
  const unsubscribe = ledger?.observe((kind, detail, start, duration) => {
    if (!active) return;
    if (active.blocks.length < segmentLimit) active.blocks.push({ start, end: start + duration,
      label: `${kind}${detail ? `:${detail}` : ""}` });
    else active.detailTruncated = true;
  });
  const interval = recording ? setInterval(require("../utils/mainThreadBlockLedger").wrapTimer("killProfile.summary", () => { flushReady(); summary(); }), 60_000) : null;
  interval?.unref();
  announce("info", `[KillProfile] enabled recorder=${recording} stallCpu=${cpuEnabled} directory=${directory}`);

  const api = {
    enabled, recording,
    wrapPhase: (label, fn) => recording ? related(fn, () => active, label) : fn,
    wrapDestruction: destruction,
    wrapSessionDestruction: (fn, resolve) => destruction(fn, "other", resolve),
    wrapKillmail: fn => related(fn, args => byEntity.get(args[0]) || find(args[0]?.itemID), "killmail"),
    wrapLoss: fn => related(fn, args => find(args[2]?.entityID || args[0]?.liveEntityID), "luLossRecovery", true),
    wrapOutcomeConsume: fn => related(fn, args => find(args[0]?.sourceEntityID), "luLossRecovery", true),
    beginTick(start) { if (!closing) tick = { id: ++tickSequence, start, kills: 0 }; },
    finishTick(summary, thresholdMs) {
      if (!tick) return;
      if (cpu && summary && summary.tickDurationMs >= thresholdMs && tick.kills > 0) cpu.trigger(tick.id, tick.kills);
      tick = null;
      if (recording) schedule();
    },
    shutdown() {
      if (!shutdownPromise) {
        closing = true; clearInterval(interval); unsubscribe?.();
        shutdownPromise = (async () => {
          const cpuStopped = cpu?.shutdown();
          // Observer delivery follows the kill's synchronous stack. A clean
          // shutdown requested in the same turn must not stamp those rows as
          // GC-free before the existing observer can receive its entries.
          await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
          flushReady("shutdown"); summary();
          await cpuStopped; await output?.close();
        })();
      }
      return shutdownPromise;
    },
    status: () => ({ enabled, recording, records, pending: pending.size, incomplete,
      output: output?.status(), cpu: cpu?.status() }),
    _testing: { flushReady, summary, pending },
  };
  return api;
}

module.exports = { ...createKillProfiler(), createKillProfiler, PHASES };
