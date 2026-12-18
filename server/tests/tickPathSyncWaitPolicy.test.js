"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), acorn = require("acorn");
const { createSyncWaitBudget } = require("../src/_secondary/persistenceSyncBudget");

test("R1a: mixed callers cannot spend more than the configured budget in one wall second", () => {
  let now = 0;
  const waits = [], budget = createSyncWaitBudget({ clock: () => now, getCapacity: () => 250 });
  const held = (_seq, ms) => { waits.push({ at: now, ms }); now += ms; return { durable: false, timedOut: true }; };
  budget.startWait(1000).wait("timer", 1, held);
  budget.startWait(1000).wait("tick", 2, held);
  now += 100;
  budget.startWait(1000).wait("continuation", 3, held);
  assert.deepEqual(waits, [{ at: 0, ms: 250 }], "refill cannot defeat the one-second ceiling");
  now = 1000;
  budget.startWait(1000).wait("next-second", 4, held);
  assert.deepEqual(waits, [{ at: 0, ms: 250 }, { at: 1000, ms: 250 }]);
});

test("R1a: quick acknowledgments spend their actual wait, with capacity clamped 50-1000 ms", () => {
  let now = 0, calls = 0;
  const offered = [], budget = createSyncWaitBudget({ clock: () => now, getCapacity: () => 250 });
  const wait = (_seq, ms) => { offered.push(ms); now += calls++ === 0 ? 10 : ms; return { durable: true }; };
  budget.startWait(1000).wait("fast", 1, wait);
  budget.startWait(1000).wait("slow", 2, wait);
  assert.deepEqual(offered, [250, 240]);
  for (const [configured, expected] of [[10, 50], [10_000, 1000]]) {
    const single = createSyncWaitBudget({ clock: () => 0, getCapacity: () => configured });
    let actual;
    single.startWait(5000).wait("clamped", 1, (_seq, ms) => { actual = ms; return { durable: true }; });
    assert.equal(actual, expected);
  }
});

test("R6: refilled credit cannot re-wait an unacked batch; its ack clears only that batch", () => {
  let now = 0, calls = 0;
  const budget = createSyncWaitBudget({ clock: () => now });
  const wait = (_seq, ms) => { calls++; now += ms; return { durable: false, timedOut: true }; };
  assert.equal(budget.startWait(250).wait("T", 7, wait).timedOut, true);
  now += 2000;
  budget.acknowledge("T", 6); // An older ack is not the timed-out operation.
  assert.equal(budget.startWait(250).wait("T", 7, wait).timedOut, true);
  assert.equal(calls, 1);
  budget.acknowledge("T", 7);
  budget.startWait(250).wait("T", 8, wait);
  assert.equal(calls, 2, "a new batch is fenced after the prior ack");
});

test("R4: slow-fence WARN is counted and throttled independently for each table", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/gameStore/persistenceWorker.js"), "utf8");
  const tree = acorn.parse(source, { ecmaVersion: "latest" });
  let functionSource;
  function find(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration" && node.id.name === "warnSlowWait") functionSource = source.slice(node.start, node.end);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(find);
      else if (value && typeof value === "object" && value.type) find(value);
    }
  }
  find(tree); assert.ok(functionSource);
  let now = 1_000_000;
  const lines = [], warn = vm.runInNewContext(functionSource + ";warnSlowWait", {
    SLOW_WAIT_WARN_MS: 500, SLOW_WAIT_WARN_EVERY_MS: 60_000,
    slowWaitWarnedAt: new Map(), slowWaitCounts: new Map(),
    Date: { now: () => now }, Math, require: () => ({ warn: line => lines.push(line) }),
    // b24: warnSlowWait's helpers for the process name and queue readout (sandbox deps only).
    blockedThreadName: () => "the game thread", describeSaveQueue: () => "queue 0 batches", saveQueueNow: () => ({}),
  });
  warn("T", 600, { timedOut: true });
  warn("T", 700, {}); warn("T", 800, {});
  assert.equal(lines.length, 1);
  assert.match(lines[0], /count=1/);
  warn("other", 600, {}); assert.equal(lines.length, 2);
  now += 60_000; warn("T", 600, {});
  assert.equal(lines.length, 3);
  assert.match(lines[2], /count=3/);
});
