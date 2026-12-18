"use strict";

// A node:test reporter that writes one JSON summary per run: for each test file, its wall time,
// whether it failed, and how many of its cases passed, failed and skipped.
//
// The lanes run it beside `spec` (tools/test-lanes.js `reporterArgs`). Its output is what keeps
// the lanes' longest-first ordering current without anyone re-running the profiler, and what
// tells the retry which files failed.
//
// Under `--test-isolation=process` node reports each file as a test of its own, named by its path,
// and its `test:complete` carries the file's wall time and whether anything in it failed -- a
// failed case or a file that died outside any case alike. That event is the file's row. Case
// counts are attributed by the file that declared the case, so a case declared in a shared helper
// (helpers/miningSupplyJourney.js, for the nine `miningSupply*World` files) counts under no test
// file; the file's own row still says whether it failed.

// Splits on both separators: path.basename on POSIX leaves a Windows path whole, and the
// reporter's tests feed it Windows paths on every platform.
function baseName(file) {
  return String(file).split(/[\\/]/).pop();
}

function isFileLevel(data) {
  return typeof data.name === "string"
    && data.name.endsWith(".test.js")
    && baseName(data.name) === baseName(data.file || data.name);
}

function caseFile(data) {
  return typeof data.file === "string" && data.file.endsWith(".test.js") ? baseName(data.file) : "";
}

function isSkipped(data) {
  return data.skip !== undefined && data.skip !== false;
}

async function* testLaneReporter(source) {
  const rows = new Map();
  const row = (file) => {
    if (!rows.has(file)) {
      rows.set(file, { file, ms: 0, failed: false, pass: 0, fail: 0, skipped: 0, skipReasons: [], caseMs: 0, timed: false });
    }
    return rows.get(file);
  };
  for await (const event of source) {
    const data = event.data || {};
    if (data.nesting !== 0) continue;
    if (isFileLevel(data)) {
      if (event.type !== "test:complete") continue;
      const entry = row(baseName(data.name));
      entry.ms = Number(data.details && data.details.duration_ms) || 0;
      entry.timed = true;
      entry.failed = Boolean(data.details && data.details.passed === false);
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const file = caseFile(data);
    if (!file) continue;
    const entry = row(file);
    entry.caseMs += Number(data.details && data.details.duration_ms) || 0;
    if (event.type === "test:fail") {
      entry.fail += 1;
      entry.failed = true;
    } else if (isSkipped(data)) {
      entry.skipped += 1;
      if (typeof data.skip === "string" && !entry.skipReasons.includes(data.skip)) entry.skipReasons.push(data.skip);
    } else if (!data.todo) {
      entry.pass += 1;
    }
  }
  const out = [...rows.values()].map(({ caseMs, timed, ...entry }) => ({ ...entry, ms: timed ? entry.ms : caseMs }));
  yield `${JSON.stringify({ rows: out })}\n`;
}

module.exports = testLaneReporter;
