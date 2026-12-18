"use strict";

// Measures the synchronous saves (flushTableSync, flushTablesSync, flushAllSync) for the
// sync-save migration (doc/SYNC_FLUSH_MIGRATION_PLAN.md, step 0). Each save is counted under the
// line of code outside the store that asked for it: calls, time the game thread was blocked,
// rows written, the tables it saved and the callers that reached it. The Server Health window and
// /health saves show the totals.
//
// Measuring changes nothing about how a save runs. A save started inside another one (flushAllSync
// saving table by table) is counted once, under the outer call.

const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
// Frames inside the store and its repository wrapper are skipped when naming the caller.
const STORE_FILES = new Set([
  path.join(__dirname, "index.js"),
  path.join(__dirname, "tableRepository.js"),
  __filename,
]);
const STACK_FRAMES = 10;
// Callers kept per site and tables kept per site; the rest are summed under "(other)".
const VIA_LIMIT = 8;
const TABLE_LIMIT = 8;
// Distinct sites kept. There are about 400 in the source; the cap only guards against a bug.
const SITE_LIMIT = 2000;
const OTHER = "(other)";
const UNKNOWN_SITE = "(unknown caller)";

// "    at name (C:\path\file.js:12:34)" or "    at C:\path\file.js:12:34".
const FRAME = /^\s*at (?:(.*?) \()?(.+?):(\d+):\d+\)?$/;

function displayPath(filePath) {
  const normalized = String(filePath).replace(/^file:\/\/\/?/, "");
  const relative = path.relative(REPO_ROOT, normalized);
  const shown = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : normalized;
  return shown.replace(/\\/g, "/").replace(/^server\/src\//, "");
}

// The frames above the store, nearest first: [{ file, line, fn }].
function callerFrames(entryFunction) {
  const previousLimit = Error.stackTraceLimit;
  const holder = {};
  try {
    Error.stackTraceLimit = STACK_FRAMES;
    Error.captureStackTrace(holder, entryFunction);
  } finally {
    Error.stackTraceLimit = previousLimit;
  }
  const frames = [];
  for (const line of String(holder.stack || "").split("\n").slice(1)) {
    const match = FRAME.exec(line);
    if (!match) continue;
    const [, fn, file, lineNumber] = match;
    if (STORE_FILES.has(file) || file.startsWith("node:")) continue;
    frames.push({ file: displayPath(file), line: Number(lineNumber), fn: fn || null });
  }
  return frames;
}

function frameText(frame) {
  return frame ? `${frame.file}:${frame.line}` : UNKNOWN_SITE;
}

function bump(map, key, limit) {
  if (map.has(key) || map.size < limit) {
    map.set(key, (map.get(key) || 0) + 1);
  } else {
    map.set(OTHER, (map.get(OTHER) || 0) + 1);
  }
}

function topEntries(map, limit, keyName) {
  return [...map.entries()]
    .sort((left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])))
    .slice(0, limit)
    .map(([key, calls]) => ({ [keyName]: key, calls }));
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function createSyncSaveStats(options = {}) {
  const monotonicMs = options.monotonicMs || (() => performance.now());
  const nowMs = options.nowMs || (() => Date.now());
  let sites = new Map();
  let totals = null;
  let depth = 0;
  let rowsInCall = 0;

  function reset() {
    sites = new Map();
    totals = { calls: 0, blockedMs: 0, maxMs: 0, rows: 0, sinceMs: nowMs() };
  }
  reset();

  function siteEntry(frames, kind) {
    let key = frameText(frames[0]);
    if (!sites.has(key) && sites.size >= SITE_LIMIT) key = OTHER;
    let entry = sites.get(key);
    if (!entry) {
      entry = {
        site: key,
        fn: frames[0] ? frames[0].fn : null,
        kinds: new Map(),
        calls: 0,
        blockedMs: 0,
        maxMs: 0,
        rows: 0,
        lastAtMs: 0,
        tables: new Map(),
        via: new Map(),
      };
      sites.set(key, entry);
    }
    bump(entry.kinds, kind, 3);
    if (frames[1]) bump(entry.via, frameText(frames[1]), VIA_LIMIT);
    return entry;
  }

  // Runs save() and counts it. tables is the table name, a list, or "(all)".
  function measure(kind, tables, entryFunction, save) {
    if (depth > 0) return save();
    const frames = callerFrames(entryFunction);
    depth += 1;
    rowsInCall = 0;
    const startedMs = monotonicMs();
    try {
      return save();
    } finally {
      const elapsedMs = Math.max(0, monotonicMs() - startedMs);
      depth -= 1;
      const entry = siteEntry(frames, kind);
      entry.calls += 1;
      entry.blockedMs += elapsedMs;
      entry.maxMs = Math.max(entry.maxMs, elapsedMs);
      entry.rows += rowsInCall;
      entry.lastAtMs = nowMs();
      for (const table of Array.isArray(tables) ? tables : [tables]) {
        if (table) bump(entry.tables, String(table), TABLE_LIMIT);
      }
      totals.calls += 1;
      totals.blockedMs += elapsedMs;
      totals.maxMs = Math.max(totals.maxMs, elapsedMs);
      totals.rows += rowsInCall;
      rowsInCall = 0;
    }
  }

  // Rows one table save wrote, added to the save being measured.
  function addRows(count) {
    if (depth > 0 && Number.isFinite(count) && count > 0) rowsInCall += count;
  }

  // Sites by blocked time, longest first. limit 0 returns the totals alone.
  function getSnapshot({ limit = 50 } = {}) {
    const rows = [...sites.values()]
      .sort((left, right) => right.blockedMs - left.blockedMs || right.calls - left.calls)
      .slice(0, Math.max(0, limit))
      .map((entry) => ({
        site: entry.site,
        fn: entry.fn,
        kind: topEntries(entry.kinds, 1, "kind")[0]?.kind || null,
        calls: entry.calls,
        blockedMs: round(entry.blockedMs),
        meanMs: round(entry.blockedMs / entry.calls),
        maxMs: round(entry.maxMs),
        rows: entry.rows,
        lastAtMs: entry.lastAtMs,
        tables: topEntries(entry.tables, 3, "table"),
        tableCount: entry.tables.size,
        via: topEntries(entry.via, 3, "site"),
      }));
    return {
      sinceMs: totals.sinceMs,
      nowMs: nowMs(),
      calls: totals.calls,
      blockedMs: round(totals.blockedMs),
      maxMs: round(totals.maxMs),
      rows: totals.rows,
      siteCount: sites.size,
      sites: rows,
    };
  }

  return { addRows, getSnapshot, measure, reset };
}

const shared = createSyncSaveStats();

module.exports = {
  ...shared,
  createSyncSaveStats,
  _testing: { callerFrames, displayPath, FRAME },
};
