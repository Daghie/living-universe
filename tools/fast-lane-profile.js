#!/usr/bin/env node
"use strict";

// Where the fast lane's seconds go, file by file.
//
// WHY THIS EXISTS
//
// The fast lane is the edit loop, and it grew from 4 s to 18 s without anyone noticing, because
// nothing reported it. `npm --prefix server test` prints one duration for 110 files, and
// `node --test` merges the files into a flat list of cases with no file attribution at all -- so
// the one question worth asking, "which file costs what", had no answer short of running each
// file by hand.
//
// This runs each test file in its own process, sequentially, and reports the wall clock per file.
// Sequential on purpose: `node --test` runs the files in parallel, so the suite's own duration is
// a critical path plus contention, and neither can be attributed to a file. The sum this prints
// is deliberately larger than the suite's wall clock -- it is the work, not the wait.
//
//   node tools/fast-lane-profile.js                  every file, slowest first
//   node tools/fast-lane-profile.js --top 20         just the worst 20
//   node tools/fast-lane-profile.js --split          also split file-level cost from case time
//   node tools/fast-lane-profile.js --json out.json  machine-readable, for comparing two runs
//
// --split runs each reported file a second time with a `--test-name-pattern` nothing matches.
// The file still executes top to bottom and still registers its cases; it just runs no case
// body. So that second run is the file's floor -- process start, requires, top-level fixtures --
// and the difference is the cases. It doubles the runtime, which is why it is not the default.
//
// Measured 2026-09-02 with it, and both of the standing hypotheses were wrong: per-process cost
// is ~100 ms (100 empty test files run in 0.94 s), and file-level require time is 3-28% of even
// the slowest files. The fast lane is case time, concentrated in about twenty whole-corpus
// validation files. server/tests/world.env carries the summary.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_DIR = path.join(REPO_ROOT, "server");
const TESTS_DIR = path.join(SERVER_DIR, "tests");
// The same env file `npm --prefix server test` uses, so the numbers describe the lane somebody
// actually runs rather than a lane with different gates.
const ENV_FILE = "tests/quiet.env";
// A pattern no case name can match, so every case is filtered out and only the file body runs.
const NO_CASE_PATTERN = "zzzz__fast_lane_profile_matches_no_case__zzzz";

function listTestFiles(dir = TESTS_DIR) {
  return fs.readdirSync(dir).filter((name) => name.endsWith(".test.js")).sort();
}

function runOnce(args) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, args, { cwd: SERVER_DIR, encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { ms, output: `${result.stdout || ""}${result.stderr || ""}`, status: result.status };
}

// The counts come out of the runner's own summary rather than being recounted here, so a file
// that fails or skips everything is visible in the table instead of just looking fast.
function readCounts(output) {
  const read = (key) => {
    const match = output.match(new RegExp(`^\\s*(?:ℹ|#)\\s*${key}\\s+(\\d+)\\s*$`, "m"));
    return match ? Number(match[1]) : null;
  };
  return { pass: read("pass"), fail: read("fail"), skipped: read("skipped") };
}

function measure(file, { split }) {
  const full = runOnce([`--env-file=${ENV_FILE}`, "--test", `tests/${file}`]);
  const row = { file, ms: full.ms, ...readCounts(full.output), status: full.status };
  if (split) {
    const floor = runOnce([
      `--env-file=${ENV_FILE}`,
      "--test",
      `--test-name-pattern=${NO_CASE_PATTERN}`,
      `tests/${file}`,
    ]);
    row.fileLevelMs = Math.min(floor.ms, full.ms);
    row.caseMs = Math.max(0, full.ms - row.fileLevelMs);
  }
  return row;
}

const seconds = (ms) => `${(ms / 1000).toFixed(2)}s`;

function formatTable(rows, { split }) {
  const lines = [];
  const header = split
    ? "  total   file-level        cases  pass fail skip  file"
    : "  total  pass fail skip  file";
  lines.push(header);
  for (const row of rows) {
    const counts =
      `${String(row.pass ?? "?").padStart(4)} ${String(row.fail ?? "?").padStart(4)} ` +
      `${String(row.skipped ?? "?").padStart(4)}`;
    if (split) {
      const share = row.ms > 0 ? Math.round((row.fileLevelMs / row.ms) * 100) : 0;
      lines.push(
        `${seconds(row.ms).padStart(7)} ${seconds(row.fileLevelMs).padStart(9)} ` +
        `(${String(share).padStart(2)}%) ${seconds(row.caseMs).padStart(9)}  ${counts}  ${row.file}`,
      );
    } else {
      lines.push(`${seconds(row.ms).padStart(7)}  ${counts}  ${row.file}`);
    }
  }
  return lines.join("\n");
}

// The shape of the lane in four numbers. The concentration line is the one that matters: when a
// handful of files hold most of the time, the suite's wall clock is set by the slowest single
// file and shaving anything else buys nothing.
function summarize(rows) {
  const sorted = [...rows].sort((a, b) => b.ms - a.ms);
  const total = sorted.reduce((sum, row) => sum + row.ms, 0);
  const top = (n) => sorted.slice(0, n).reduce((sum, row) => sum + row.ms, 0);
  const failing = sorted.filter((row) => row.status !== 0).map((row) => row.file);
  return {
    files: sorted.length,
    totalMs: total,
    slowest: sorted[0] || null,
    top10Ms: top(10),
    top20Ms: top(20),
    medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)].ms : 0,
    failing,
  };
}

function formatSummary(s) {
  const share = (ms) => (s.totalMs > 0 ? `${Math.round((ms / s.totalMs) * 100)}%` : "0%");
  const lines = [
    `files            ${s.files}`,
    `sequential total ${seconds(s.totalMs)}  (the work; the suite's own wall clock is lower, it runs files in parallel)`,
    `slowest file     ${s.slowest ? `${seconds(s.slowest.ms)}  ${s.slowest.file}` : "none"}`,
    `top 10 files     ${seconds(s.top10Ms)}  (${share(s.top10Ms)})`,
    `top 20 files     ${seconds(s.top20Ms)}  (${share(s.top20Ms)})`,
    `median file      ${seconds(s.medianMs)}`,
  ];
  if (s.slowest) {
    lines.push(
      "",
      `The suite cannot finish faster than its slowest file, so ${seconds(s.slowest.ms)} is the floor`,
      "until that one is cheaper. Everything under the median is process start and nothing else.",
    );
  }
  if (s.failing.length) {
    lines.push("", `NOT GREEN: ${s.failing.length} file(s) exited non-zero: ${s.failing.join(", ")}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const options = { top: 0, split: false, json: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--split") options.split = true;
    else if (arg === "--top") options.top = Number(argv[++i]);
    else if (arg === "--json") options.json = argv[++i];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else return { error: `unknown option ${arg}` };
  }
  if (options.top && !Number.isFinite(options.top)) return { error: "--top wants a number" };
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`fast-lane-profile: ${options.error}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(
      "usage: node tools/fast-lane-profile.js [--top N] [--split] [--json <path>]\n",
    );
    return 0;
  }

  const files = listTestFiles();
  process.stderr.write(
    `profiling ${files.length} test files one process at a time` +
    `${options.split ? ", twice each for the split" : ""} -- this is slower than the suite\n`,
  );

  const rows = [];
  for (const file of files) {
    // Progress on stderr so `> out.txt` still gives a clean report, and so a run that takes a
    // couple of minutes does not look hung.
    process.stderr.write(`  ${file}\n`);
    rows.push(measure(file, { split: options.split }));
  }

  rows.sort((a, b) => b.ms - a.ms);
  const shown = options.top > 0 ? rows.slice(0, options.top) : rows;

  process.stdout.write(`${formatSummary(summarize(rows))}\n\n`);
  process.stdout.write(`${formatTable(shown, { split: options.split })}\n`);

  if (options.json) {
    fs.writeFileSync(options.json, `${JSON.stringify({ rows, summary: summarize(rows) }, null, 2)}\n`);
    process.stderr.write(`wrote ${options.json}\n`);
  }
  return rows.some((row) => row.status !== 0) ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { parseArgs, readCounts, summarize, formatSummary, formatTable, listTestFiles };
