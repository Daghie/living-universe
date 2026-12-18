"use strict";

/**
 * LU b29 perf M6: one log line per Living Universe start-up (genesis of a new world, or the
 * load/reconcile of a saved one) with the wall time, JS heap and RSS after each phase.
 *
 * The runtime marks phase ends; this records, per phase name, the summed ms and the heap/RSS
 * read right after it. A phase that runs again (start-up resumed on a later tick) adds its
 * time to the same row. Heap and RSS are sampled only at phase ends, so the reported maximum
 * is the largest end-of-phase value, not the true peak inside a phase.
 *
 * Memory: one row per phase name (names come from code), at most PHASE_LIMIT rows.
 * Cost: one process.memoryUsage() per phase end, a few dozen per start-up.
 */

const { performance } = require("perf_hooks");

const PHASE_LIMIT = 48;
const MB = 1024 * 1024;

function defaultMemory() {
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, rss: usage.rss };
}

function createGenesisTimeline(options = {}) {
  const now = options.now || (() => performance.now());
  const memory = options.memory || defaultMemory;
  let active = null;

  function begin(label = "startup") {
    const startedAt = now();
    const sample = memory();
    active = {
      label: String(label),
      startedAt,
      lastAt: startedAt,
      skippedMs: 0,
      start: sample,
      end: sample,
      maximumHeapUsed: sample.heapUsed,
      maximumRss: sample.rss,
      phases: new Map(),
      extras: {},
    };
    return active;
  }

  function isActive() {
    return active !== null;
  }

  // Close the phase that ran since the last mark (or since begin) under `name`.
  function mark(name) {
    if (!active) return;
    const at = now();
    const sample = memory();
    const key = String(name || "unnamed");
    let row = active.phases.get(key);
    if (!row) {
      if (active.phases.size >= PHASE_LIMIT) {
        row = active.phases.get("other");
        if (!row) {
          row = { name: "other", ms: 0, runs: 0, heapUsed: 0, rss: 0 };
          active.phases.set("other", row);
        }
      } else {
        row = { name: key, ms: 0, runs: 0, heapUsed: 0, rss: 0 };
        active.phases.set(key, row);
      }
    }
    row.ms += Math.max(0, at - active.lastAt);
    row.runs += 1;
    row.heapUsed = sample.heapUsed;
    row.rss = sample.rss;
    active.lastAt = at;
    active.end = sample;
    if (sample.heapUsed > active.maximumHeapUsed) active.maximumHeapUsed = sample.heapUsed;
    if (sample.rss > active.maximumRss) active.maximumRss = sample.rss;
  }

  // A time measured elsewhere (e.g. the allocation search inside a phase), shown on its own.
  function note(name, value) {
    if (!active) return;
    active.extras[String(name)] = value;
  }

  // Skip the time since the last mark (work that is not part of start-up).
  function resume() {
    if (!active) return;
    const at = now();
    active.skippedMs += Math.max(0, at - active.lastAt);
    active.lastAt = at;
  }

  function end(details = {}) {
    if (!active) return null;
    const summary = {
      label: active.label,
      totalMs: Math.max(0, active.lastAt - active.startedAt - active.skippedMs),
      start: active.start,
      end: active.end,
      maximumHeapUsed: active.maximumHeapUsed,
      maximumRss: active.maximumRss,
      phases: [...active.phases.values()].map(row => ({ ...row })),
      extras: { ...active.extras },
      ...details,
    };
    active = null;
    return summary;
  }

  return { begin, isActive, mark, note, resume, end };
}

function gb(bytes) {
  return (Math.max(0, Number(bytes) || 0) / (1024 * MB)).toFixed(2);
}

function formatGenesisLine(summary) {
  if (!summary) return "";
  const phases = summary.phases
    .map(row => `${row.name} ${Math.round(row.ms)}ms${row.runs > 1 ? ` x${row.runs}` : ""} ` +
      `(heap ${gb(row.heapUsed)})`)
    .join(", ");
  const extras = Object.entries(summary.extras || {})
    .map(([name, value]) => `${name} ${typeof value === "number" ? Math.round(value) : value}`)
    .join(", ");
  const counts = summary.actors !== undefined
    ? ` ${summary.actors} actors, ${summary.flights} flights;` : "";
  return `[LivingUniverse] Genesis timing (${summary.label}):${counts} total ${Math.round(summary.totalMs)} ms; ` +
    `heap ${gb(summary.start.heapUsed)} -> ${gb(summary.end.heapUsed)} GB (max ${gb(summary.maximumHeapUsed)}), ` +
    `rss ${gb(summary.start.rss)} -> ${gb(summary.end.rss)} GB (max ${gb(summary.maximumRss)}); ` +
    `phases: ${phases}${extras ? `; ${extras}` : ""}`;
}

module.exports = {
  PHASE_LIMIT,
  createGenesisTimeline,
  formatGenesisLine,
};
