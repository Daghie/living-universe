"use strict";
// b25 draft options B and C: the runtime passes the settings on. B: configure() receives the
// livingConflictEmpireLowsecResponseAnyLowsec reader with every state it adopts. C: each
// response decision passes livingConflictResponseMaxCandidates to protection.response().
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
const protectionRuntime = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("draft-wiring-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

const state = () => ({ createdAtMs: 1_000, flights: {}, actors: {}, encounters: {}, metrics: {} });
// b25 owner ruling 15 Nov: the schema (every server config) ships B on and C at 3 wings.
const shipped = key => require("../src/config/schema").find(entry => entry.key === key).defaultValue;

for (const [label, setting, expected] of [["unset", undefined, false], ["off", false, false], ["on", true, true],
  ["shipped default", shipped("livingConflictEmpireLowsecResponseAnyLowsec"), true]]) {
  test(`B wiring: configure() gets the any-lowsec reader (${label} -> ${expected})`, t => {
    const calls = [];
    t.mock.method(permission, "configure", (...args) => { calls.push(args); });
    const config = { livingConflictEnabled: true,
      ...(setting === undefined ? {} : { livingConflictEmpireLowsecResponseAnyLowsec: setting }) };
    const runtime = createLivingUniverseRuntime({ config });
    const adopted = state();
    runtime._testing.setRuntimeStateForTest(adopted);
    const call = calls.find(args => args[0] === adopted);
    assert.ok(call, "the adopted state is configured");
    assert.equal(typeof call[2], "function");
    assert.equal(call[2](), expected);
  });
}

for (const [label, setting, expected] of [["unset", undefined, 1], ["3", 3, 3], ["1 (way back)", 1, 1],
  ["shipped default", shipped("livingConflictResponseMaxCandidates"), 3]]) {
  test(`C wiring: a response decision passes maxCandidates (${label} -> ${expected})`, t => {
    const seen = [];
    const original = protectionRuntime.createProtectionRuntime;
    t.mock.method(protectionRuntime, "createProtectionRuntime", d => {
      const built = original(d);
      built.response = (encounter, destination, now, options) => { seen.push(options); return null; };
      return built;
    });
    const config = { livingConflictEnabled: true,
      ...(setting === undefined ? {} : { livingConflictResponseMaxCandidates: setting }) };
    const runtime = createLivingUniverseRuntime({ config });
    runtime._testing.setRuntimeStateForTest(state());
    let adapters = null;
    const tick = t.mock.method(conflict, "tick", (s, now, a) => { adapters = a; return { changed: false, active: 0 }; });
    runtime.pass.dispatchConflict({ scenes: new Map() }, 1_000);
    tick.mock.restore();
    assert.ok(adapters?.dispatchResponse, "the conflict engine gets a response adapter");
    const result = adapters.dispatchResponse({ encounterID: "raid", targetSystemID: 30_000_142,
      defenderFlightID: "none", attackerFlightIDs: [], endsAtMs: 61_000 }, 1_000, { virtual: true, latestArrivalAtMs: 400_000 });
    assert.equal(result.success, false);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].maxCandidates, expected);
  });
}

// b25 review (0d2a9dea, optional point taken): the conflict tick gets the runtime's own config, so A reads
// the same object B and C read (a hand-built runtime config is never mixed with the server config).
test("A wiring: the conflict tick reads the runtime's own config object", t => {
  const config = { livingConflictEnabled: true, livingConflictCivilianRaidShare: 0.42, livingConflictPoliceRaidMaxActive: 2 };
  const runtime = createLivingUniverseRuntime({ config });
  runtime._testing.setRuntimeStateForTest(state());
  let adapters = null;
  const tick = t.mock.method(conflict, "tick", (s, now, a) => { adapters = a; return { changed: false, active: 0 }; });
  runtime.pass.dispatchConflict({ scenes: new Map() }, 1_000);
  tick.mock.restore();
  assert.ok(adapters, "the conflict engine ran");
  assert.equal(adapters.config, config);
});
