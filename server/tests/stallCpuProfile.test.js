"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createStallCpuProfile } = require("../src/_secondary/stallCpuProfile");
const { startCpuProfileSession } = require("../src/utils/cpuProfileSession");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test("stall capture never overlaps, counts a per-boot limit and stops an in-flight startup on shutdown", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-cpu-cap-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let starts = 0, stops = 0, concurrent = 0, maximum = 0;
  const messages = [];
  const profile = { nodes: [], startTime: 1, endTime: 2, samples: [], timeDeltas: [] };
  const capture = createStallCpuProfile({ directory, durationMs: 15, limit: 3,
    info: line => messages.push(line),
    async startSession() {
      starts++; concurrent++; maximum = Math.max(maximum, concurrent);
      await delay(5);
      return { async stop() { stops++; concurrent--; return profile; } };
    } });
  for (let i = 0; i < 2; i++) {
    assert.equal(capture.trigger(i + 1, 15), true);
    assert.equal(capture.trigger(i + 1, 15), false);
    for (let n = 0; capture.status().active && n < 100; n++) await delay(5);
    assert.equal(capture.status().active, false);
  }
  assert.equal(capture.trigger(3, 15), true);
  await capture.shutdown(); // startup is still pending
  assert.equal(starts, 3); assert.equal(stops, 3); assert.equal(maximum, 1);
  assert.equal(capture.trigger(4, 15), false);
  assert.equal(fs.readdirSync(directory).filter(file => file.endsWith(".cpuprofile")).length, 3);
  assert.equal(messages.filter(line => line.includes("CPU profile:")).length, 3);
  await capture.shutdown(); assert.equal(stops, 3);
});

test("actual V8 profile is valid and the shared session refuses a concurrent diagnostic", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-cpu-real-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const errors = [], messages = [];
  const session = await startCpuProfileSession();
  assert.ok(session); assert.equal(await startCpuProfileSession(), null);
  const first = await session.stop(); assert.ok(Array.isArray(first.nodes));
  assert.equal(await session.stop(), first, "stop is idempotent");
  const capture = createStallCpuProfile({ directory, durationMs: 30, limit: 1,
    info: line => messages.push(line), warn: line => errors.push(line) });
  assert.equal(capture.trigger(9, 0), false, "no kill, no capture");
  assert.equal(capture.trigger(9, 15), true);
  for (let n = 0; capture.status().active && n < 200; n++) await delay(5);
  assert.equal(capture.status().active, false);
  assert.equal(capture.trigger(10, 15), false, "per-boot cap survives completion");
  await capture.shutdown();
  assert.deepEqual(errors, []);
  const files = fs.readdirSync(directory); assert.equal(files.length, 1);
  const profile = JSON.parse(fs.readFileSync(path.join(directory, files[0]), "utf8"));
  assert.ok(profile.nodes.length > 0); assert.ok(profile.endTime > profile.startTime);
  assert.ok(Array.isArray(profile.samples)); assert.equal(profile.samples.length, profile.timeDeltas.length);
  const ids = new Set(profile.nodes.map(node => node.id));
  assert.ok(profile.samples.every(id => ids.has(id)));
  assert.ok(messages.some(line => line.includes(path.join(directory, files[0]))));
});

test("an unavailable or failed inspector is bounded and shutdown still completes", async () => {
  const messages = [];
  const capture = createStallCpuProfile({ directory: os.tmpdir(), limit: 1,
    startSession: async () => { throw Error("test inspector refused"); }, warn: line => messages.push(line) });
  capture.trigger(1, 1); await capture.shutdown();
  assert.equal(capture.status().active, false); assert.equal(capture.status().captures, 1);
  assert.equal(capture.trigger(2, 1), false);
  assert.ok(messages.some(line => line.includes("inspector refused")));
});

test("existing pause profiler keeps its event/profile output and releases the shared CPU owner", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-pause-shared-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { startPauseProfiler } = require("../src/utils/pauseProfiler");
  const pause = startPauseProfiler({ outputRoot: directory, durationMs: 1000,
    segmentMs: 100, sampleMs: 20, onStatus() {} });
  assert.equal(await pause.ready, true);
  assert.equal(await startCpuProfileSession(), null);
  await pause.stop("test-shutdown");
  const files = fs.readdirSync(pause.directory);
  const cpuFile = files.find(file => file.endsWith(".cpuprofile"));
  assert.ok(cpuFile);
  assert.ok(JSON.parse(fs.readFileSync(path.join(pause.directory, cpuFile), "utf8")).nodes.length > 0);
  const events = fs.readFileSync(path.join(pause.directory, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some(event => event.type === "stop" && event.reason === "test-shutdown"));
  const next = await startCpuProfileSession(); assert.ok(next); await next.stop();
});

test("a refused profile file reports the failure and releases capture/shutdown", async () => {
  const messages = [];
  const capture = createStallCpuProfile({ directory: os.tmpdir(), limit: 1,
    startSession: async () => ({ stop: async () => ({ nodes: [] }) }),
    writeProfile: async () => { throw Error("test disk refused"); }, warn: line => messages.push(line) });
  capture.trigger(1, 1); await capture.shutdown();
  assert.equal(capture.status().active, false);
  assert.ok(messages.some(line => line.includes("disk refused")));
});

test("environment switches reach the real stall hook and shutdown; default creates no diagnostic files", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-switch-env-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const worker = path.join(__dirname, "fixtures/killProfileSwitchWorker.js");
  for (const enabled of [false, true]) {
    const root = path.join(directory, enabled ? "on" : "off");
    const output = require("node:child_process").execFileSync(process.execPath, ["--expose-gc", worker], {
      encoding: "utf8", env: { ...process.env, EVEJS_DATA_ROOT: root,
        EVEJS_KILL_PROFILE: enabled ? "1" : "0", EVEJS_STALL_CPU_PROFILE: enabled ? "1" : "0",
        EVEJS_STALL_CPU_PROFILE_SECONDS: "1", EVEJS_STALL_CPU_PROFILE_LIMIT: "1",
        EVEJS_TICK_STALL_WATCH: "0", EVEJS_TICK_STALL_MS: "1" },
    });
    const status = JSON.parse(output.split("\n").find(line => line.startsWith("KILL_SWITCH_STATUS=")).split("=")[1]);
    if (!enabled) {
      assert.deepEqual(status, { enabled: false });
      assert.equal(fs.existsSync(path.join(root, "logs")), false);
      continue;
    }
    assert.equal(status.records, 2); assert.equal(status.output.written, 2);
    assert.equal(status.cpu.captures, 1); assert.equal(status.cpu.active, false);
    const files = fs.readdirSync(path.join(root, "logs"));
    const profiles = files.filter(file => file.endsWith(".cpuprofile"));
    assert.equal(profiles.length, 1);
    const cpu = JSON.parse(fs.readFileSync(path.join(root, "logs", profiles[0]), "utf8"));
    assert.ok(cpu.endTime > cpu.startTime); assert.ok(cpu.nodes.length > 0);
    const kills = fs.readFileSync(path.join(root, "logs/kill-profile.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(kills.length, 2); assert.deepEqual(kills.map(row => row.tickKills), [1, 1]);
    assert.ok(kills.every(row => row.gcAvailable && row.phasesMs.gc > 0), "forced GC is attributed inside each kill");
    for (const row of kills) assert.ok(Math.abs(Object.values(row.phasesMs).reduce((a, b) => a + b, 0) - row.totalMs) < 0.00001);
  }
});
