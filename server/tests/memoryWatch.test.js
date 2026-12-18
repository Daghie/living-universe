"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const watch = require(path.join(__dirname, "../../tools/memory-watch"));
const MIB = 1024 ** 2;

function snapshot(at = 1000000) {
  return { capturedAtMs: at, process: { pid: process.pid, uptimeSeconds: 1000,
    rssBytes: 1000 * MIB, heapTotalBytes: 300 * MIB, heapUsedBytes: 200 * MIB, externalBytes: 20 * MIB,
    nativeAttribution: { arrayBufferBytes: 10 * MIB, workers: { available: true, workerCount: 2, reportingCount: 2,
      totals: { heapTotalBytes: 100 * MIB, heapUsedBytes: 60 * MIB, externalBytes: 10 * MIB, arrayBufferBytes: 5 * MIB } } } },
    runtimeTick: { intervalMs: { average: 200, p95: 500 }, workMs: { average: 10 } } };
}

test("uses nested worker totals and does not double-subtract array buffers", () => {
  const row = watch.normalize(snapshot(), { privateBytes: 1200 * MIB }, "map-closed", 1, 1000001);
  assert.equal(row.workerHeapUsedBytes, 60 * MIB);
  assert.equal(row.approximateResidualBytes, 570 * MIB);
  assert.equal(row.rssMinusMainHeapBytes, 700 * MIB);
});

test("missing and stale worker probes stay unknown, not zero", () => {
  const s = snapshot();
  s.process.nativeAttribution.workers.reportingCount = 1;
  assert.equal(watch.normalize(s, {}, "test", 1).approximateResidualBytes, null);
  s.process.nativeAttribution.workers.reportingCount = 2;
  s.process.nativeAttribution.workers.pools = [{ workers: [{ ageMs: 60000 }] }];
  assert.equal(watch.normalize(s, {}, "test", 1).workerHeapUsedBytes, null);
});

test("rejects old, future, and malformed snapshots", () => {
  assert.match(watch.validateSnapshot(snapshot(), 1060001), /stale/);
  assert.match(watch.validateSnapshot(snapshot(), 900000), /future/);
  assert.match(watch.validateSnapshot({}), /invalid/);
  assert.equal(watch.validateSnapshot(snapshot(), 1000010), null);
});

test("regression uses elapsed time and separates phases, restarts and warmup", () => {
  const rows = [];
  for (const segment of [1, 2]) for (const phaseStart of [1, 2]) {
    for (let i = 0; i < 4; i++) {
      const row = watch.normalize(snapshot(1000000 + i * 1200000), {}, "map-open", segment);
      row.phaseStartedAtMs = phaseStart;
      row.rssBytes = (1000 + i * 100) * MIB;
      row.uptimeSeconds = 1000 + i * 1200;
      rows.push(row);
    }
  }
  rows.push({ ...rows[0], uptimeSeconds: 20 });
  const report = watch.summarize(rows);
  assert.equal(report.excludedWarmup, 1);
  assert.equal(report.phases.length, 4);
  for (const phase of report.phases) {
    assert.ok(Math.abs(phase.slopesMiBPerHour.rss - 300) < 1e-8);
    assert.equal(phase.slopesMiBPerHour.privateCommit, null);
    assert.equal(phase.averageTickIntervalMs, 200);
  }
});

test("insufficient samples do not imply zero growth", () => {
  assert.equal(watch.slope([], (r) => r.rssBytes), null);
  const report = watch.summarize([watch.normalize(snapshot(), {}, "test", 1)]);
  assert.equal(report.phases[0].slopesMiBPerHour.rss, null);
  assert.match(report.phases[0].confidence, /too short/);
  assert.match(watch.renderReport(report), /unavailable/);
});

test("invalid options and missing phase labels fail before recording", () => {
  assert.throws(() => watch.parseArgs(["watch", "--interval-seconds", "0"]));
  assert.throws(() => watch.parseArgs(["mark"]));
  assert.throws(() => watch.parseArgs(["watch", "--unknown", "x"]));
  assert.throws(() => watch.parseArgs(["watch", "--duration-minutes", "NaN"]));
  assert.equal(watch.parseArgs(["--help"]).help, true);
});

test("recording captures a process, marks phases and writes a report without controlling the server", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eve-memory-watch-"));
  const telemetry = path.join(root, "_local/runtime-performance/latest.json");
  fs.mkdirSync(path.dirname(telemetry), { recursive: true });
  fs.writeFileSync(path.join(root, "StartServer.bat"), "fixture only");
  const s = snapshot(Date.now());
  s.process.uptimeSeconds = process.uptime();
  fs.writeFileSync(telemetry, JSON.stringify(s));
  const tool = path.join(__dirname, "../../tools/memory-watch.js");
  try {
    const child = spawn(process.execPath, [tool, "watch", "--root", root, "--duration-minutes", "0.025",
      "--warmup-minutes", "0"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
    assert.equal(code, 0, output);
    const { run } = JSON.parse(fs.readFileSync(path.join(root, "_local/memory-runs/latest-run.json")));
    const data = await watch.readRecords(path.join(run, "samples.jsonl"));
    const samples = data.records.filter((row) => row.type === "sample");
    assert.equal(samples.length, 1, output);
    assert.equal(samples[0].pid, process.pid);
    assert.equal(samples[0].os.alive, true);
    assert.ok(fs.existsSync(path.join(run, "report.md")));
    await watch.main(["mark", "--run", run, "--label", "map-open"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(run, "phase.json"))).label, "map-open");
    fs.appendFileSync(path.join(run, "samples.jsonl"), "{partial");
    const report = await watch.report(run, 0);
    assert.equal(report.invalidLines, 1);
    assert.equal(report.recordedSamples, 1);
    await watch.main(["stop", "--run", run]);
    assert.ok(fs.existsSync(path.join(run, "stop.json")));
  } finally {
    // Fixture owns this uniquely created directory; no junctions or game data.
    fs.rmSync(root, { recursive: true, force: true });
  }
});
