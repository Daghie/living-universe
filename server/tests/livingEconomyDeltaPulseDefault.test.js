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

// MK-9: two env names per delta-save setting; the schema name (already in the config) wins and a difference warns once.
function withBothNames(env, run) {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  try { return run(); } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
const warningLog = (warnings) => ({ warn: (line) => warnings.push(line), error() {}, info() {}, debug() {}, log() {}, success() {} });

test("MK-9: the schema env name wins over the short one and a difference is warned", () => {
  const names = { EVEJS_LIVING_ECONOMY_DELTA_PULSE_ENABLED: "false", EVEJS_ECONOMY_DELTA_PULSE: "1" };
  const warnings = [];
  withBothNames(names, () => assert.equal(pulseEndRestates({ [KEY]: false }, { log: warningLog(warnings) }), true));
  assert.equal(warnings.filter((line) => /EVEJS_ECONOMY_DELTA_PULSE and EVEJS_LIVING_ECONOMY_DELTA_PULSE_ENABLED/.test(line)).length, 1);
  warnings.length = 0;
  withBothNames({ ...names, EVEJS_ECONOMY_DELTA_PULSE: "0" }, () => assert.equal(pulseEndRestates({ [KEY]: false }, { log: warningLog(warnings) }), true));
  assert.deepEqual(warnings.filter((line) => /both set/.test(line)), [], "same answer twice: no warning");
});

test("MK-9: the restate cadence follows the schema env name over the short one and warns", () => {
  const warnings = [];
  withBothNames({ EVEJS_LIVING_ECONOMY_FULL_RESTATE_EVERY_PULSES: "5", EVEJS_ECONOMY_FULL_RESTATE_EVERY: "15" }, () =>
    assert.equal(periodicRestatesOver(30, { livingEconomyFullRestateEveryPulses: 5 }, { log: warningLog(warnings) }), 6));
  assert.equal(warnings.filter((line) => /EVEJS_ECONOMY_FULL_RESTATE_EVERY and/.test(line)).length, 1);
  withBothNames({ EVEJS_ECONOMY_FULL_RESTATE_EVERY: "15" }, () =>
    assert.equal(periodicRestatesOver(30, { livingEconomyFullRestateEveryPulses: 5 }), 2, "the short name alone still works"));
});
