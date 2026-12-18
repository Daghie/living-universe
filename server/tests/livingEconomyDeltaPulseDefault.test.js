"use strict";

// #617 A default ON (owner, 24 Nov, .11): the delta pulse is the default; the owner's switch is the xeve key
// livingEconomyDeltaPulseEnabled (absent = on); EVEJS_ECONOMY_DELTA_PULSE (1/0) and the deltaPulse option override.
require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));
const schema = require("../src/config/schema/xeve.js");

const NOW = 1_800_000_000_000;
const KEY = "livingEconomyDeltaPulseEnabled";

function withEnv(value, run) {
  const before = process.env.EVEJS_ECONOMY_DELTA_PULSE;
  if (value === undefined) delete process.env.EVEJS_ECONOMY_DELTA_PULSE; else process.env.EVEJS_ECONOMY_DELTA_PULSE = value;
  try { return run(); } finally {
    if (before === undefined) delete process.env.EVEJS_ECONOMY_DELTA_PULSE; else process.env.EVEJS_ECONOMY_DELTA_PULSE = before;
  }
}

// What one pulse end marks: true = the blanket restate (old behaviour), false = delta (default).
function pulseEndRestates(configPatch, extraOptions = {}) {
  const config = { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false, ...configPatch };
  if (configPatch === "absent") delete config[KEY];
  const runtime = createLivingEconomyRuntime({
    config,
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    fullRestateEveryPulses: 1000,
    ...extraOptions,
  });
  runtime._testing.setRuntimeStateForTest(stateStore.buildDefaultState(), NOW);
  runtime._testing.clearDirtyForTest();
  runtime._testing.buildPulsePort().recordPulseSuccess(null, NOW + 1);
  return runtime._testing.getDirtyShape().fullRewrite;
}

test("the schema declares the switch, default true", () => {
  const entry = schema.find(row => row.key === KEY);
  assert.ok(entry, "xeve schema has the key");
  assert.equal(entry.defaultValue, true);
  assert.equal(entry.envType, "boolean");
  assert.equal(entry.section, "livingEconomy");
});

test("default config: the delta pulse is active (no blanket restate at pulse end)", () => {
  withEnv(undefined, () => assert.equal(pulseEndRestates({}), false));
});

test("key absent from the config object (an old owner world): still ON", () => {
  const config = { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false };
  delete config[KEY];
  const runtime = createLivingEconomyRuntime({
    config, log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] }, fullRestateEveryPulses: 1000,
  });
  runtime._testing.setRuntimeStateForTest(stateStore.buildDefaultState(), NOW);
  runtime._testing.clearDirtyForTest();
  withEnv(undefined, () => runtime._testing.buildPulsePort().recordPulseSuccess(null, NOW + 1));
  assert.equal(runtime._testing.getDirtyShape().fullRewrite, false);
});

test("key false: the old blanket path (every pulse restates every row)", () => {
  withEnv(undefined, () => assert.equal(pulseEndRestates({ [KEY]: false }), true));
});

test("env override beats the key in both directions; the deltaPulse option beats the env", () => {
  withEnv("1", () => assert.equal(pulseEndRestates({ [KEY]: false }), false));
  withEnv("0", () => assert.equal(pulseEndRestates({}), true));
  withEnv("0", () => assert.equal(pulseEndRestates({}, { deltaPulse: true }), false));
  withEnv("1", () => assert.equal(pulseEndRestates({}, { deltaPulse: false }), true));
});

// Restate cadence (owner 24 Nov: N = 10, key livingEconomyFullRestateEveryPulses).
function periodicRestatesOver(pulses, configPatch, extraOptions = {}) {
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false, ...configPatch },
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    ...extraOptions,
  });
  runtime._testing.setRuntimeStateForTest(stateStore.buildDefaultState(), NOW);
  for (let i = 1; i <= pulses; i++) {
    runtime._testing.clearDirtyForTest();
    runtime._testing.buildPulsePort().recordPulseSuccess(null, NOW + i);
  }
  return runtime._testing.getPulseTimingForTest().statePersistFullRewriteReasons["pulse-periodic"];
}

test("default cadence: a full restate every 10 pulses (3 over 30), declared by the schema", () => {
  const entry = schema.find(row => row.key === "livingEconomyFullRestateEveryPulses");
  assert.ok(entry);
  assert.equal(entry.defaultValue, 10);
  withEnv(undefined, () => assert.equal(periodicRestatesOver(30, {}), 3));
});

test("the key sets the cadence; the option beats the key", () => {
  withEnv(undefined, () => {
    assert.equal(periodicRestatesOver(30, { livingEconomyFullRestateEveryPulses: 5 }), 6);
    assert.equal(periodicRestatesOver(30, { livingEconomyFullRestateEveryPulses: 5 }, { fullRestateEveryPulses: 15 }), 2);
  });
});
