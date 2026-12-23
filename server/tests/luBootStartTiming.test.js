"use strict";

// LU 102 boot fix: the X-Eve start and the read-back of economy events each say in one
// INFO line where the time went, so the next normal boot names the slow step.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");

const log = require("../src/utils/logger");
const bridge = require("../src/services/xEve/xEveEventBridge");
const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
const { createMemoryRepository, createStateStore } = require("../src/services/xEve/xEveState");

function infoLines(t, prefix) {
  const lines = [];
  t.mock.method(log, "info", (message) => { if (String(message).startsWith(prefix)) lines.push(String(message)); });
  return lines;
}

const newRuntime = (stateStore) => new XEveRuntime({ stateStore, clock: () => 3_000, options: { enabled: true } });
const START_STEPS = ["state", "audit", "observation", "quarantines", "ledger", "ledgerRecover", "queues", "inbox", "audit2", "flush"];

test("a start names every step, the total and the unnamed rest", (t) => {
  const lines = infoLines(t, "[XEve] start");
  const runtime = newRuntime(createStateStore({ repo: createMemoryRepository() }));
  t.after(() => runtime.stop());
  assert.equal(runtime.start().success, true);
  assert.equal(lines.length, 1);
  const names = lines[0].match(/^\[XEve\] start ready, total \d+ ms: (.*)$/)[1].split(", ").map((part) => part.split(" ")[0]);
  assert.deepEqual(names, [...START_STEPS, "unnamed"]);
  runtime.start();
  assert.equal(lines.length, 1, "an already started runtime does no work and says nothing");
});

test("a start that stops early or throws still says what it did", (t) => {
  const lines = infoLines(t, "[XEve] start");
  const refused = createStateStore({ repo: createMemoryRepository() });
  const failing = { ...refused, ensureInitialized: () => ({ success: false, errorMsg: "STUB_INIT_FAILED" }) };
  assert.equal(newRuntime(failing).start().errorMsg, "STUB_INIT_FAILED");
  assert.match(lines[0], /^\[XEve\] start stopped, total \d+ ms: state \d+, unnamed \d+$/);
  const broken = createStateStore({ repo: createMemoryRepository() });
  const throwing = { ...broken, ensureInitialized: () => { throw new Error("STUB_THROWN"); } };
  assert.throws(() => newRuntime(throwing).start(), /STUB_THROWN/);
  assert.match(lines[1], /^\[XEve\] start stopped, total \d+ ms: state \d+, unnamed \d+$/);
});

test("the read-back of economy events is logged at boot, later only when it took a second or more", (t) => {
  const lines = infoLines(t, "[XEve] economy events");
  const journalProvider = { getEventJournal: () => ({ sourceEpochMs: 1, events: [] }) };
  const run = () => bridge.reconcileRecentLivingEconomyEvents({ force: true, sourceAlreadyDurable: true, journalProvider });
  run();
  assert.equal(lines.length, 1, "the first run of the process is the boot's");
  assert.match(lines[0], /total \d+ ms: journalRead \d+, unnamed \d+$/);
  run();
  assert.equal(lines.length, 1, "a quick run in play says nothing");
  let now = performance.now();
  t.mock.method(performance, "now", () => (now += 600));
  run();
  assert.equal(lines.length, 2, "a slow run in play is named");
});
