"use strict";

require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const database = require("../src/gameStore");
const corporations = require("../src/services/corporation/corporationState");
const economyState = require("../src/space/npc/ambientTraffic/livingEconomyState");
const economyModule = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");

test("warm corporation lookups do not enumerate unrelated corporations", (t) => {
  corporations.getCorporationRecord(1000001);
  const table = structuredClone(database.read("corporations", "/").data);
  const records = table.records;
  for (let i = 0; i < 1000; i += 1) {
    records[98000000 + i] = { corporationID: 98000000 + i, corporationName: `Fixture ${i}` };
  }
  let enumerations = 0;
  table.records = new Proxy(records, {
    ownKeys(target) { enumerations += 1; return Reflect.ownKeys(target); },
  });
  const read = database.read;
  t.mock.method(database, "read", (name, query) => {
    if (name !== "corporations") return read(name, query);
    const data = query === "/" ? table : table.records[query.split("/")[2]];
    return { success: Boolean(data), data };
  });
  const start = performance.now();
  for (let i = 0; i < 200; i += 1) {
    assert.equal(corporations.getCorporationRecord(98000000).corporationName, "Fixture 0");
  }
  t.diagnostic(`200 corporation reads, 1000 added rows: ${(performance.now() - start).toFixed(2)} ms; ${enumerations} table enumerations`);
  assert.equal(enumerations, 0);
  records[98000000].corporationName = "Changed in place";
  records[98000000].allianceID = 99000001;
  const current = corporations.getCorporationRecord(98000000);
  assert.equal(current.corporationName, "Changed in place");
  assert.equal(current.allianceID, 99000001);
  current.corporationName = "Caller mutation";
  assert.equal(corporations.getCorporationRecord(98000000).corporationName, "Changed in place");
});

test("the mission demand pump persists one batch for active missions", (t) => {
  const state = economyState.buildDefaultState();
  const missions = [];
  for (let i = 0; i < 100; i += 1) {
    const demandID = `demand-${i}`;
    const missionID = `mission-${i}`;
    state.miningDemands[demandID] = { demandID, missionID, status: "open", expiresAtMs: 1 };
    missions.push({ missionID, phase: "mining" });
  }
  let writes = 0;
  const runtime = economyModule.createLivingEconomyRuntime({
    stateStore: { ...economyState, writeState(value, options) {
      writes += 1;
      return economyState.writeState(value, options);
    } },
  });
  runtime._testing.setRuntimeStateForTest(state, 1000);
  t.mock.method(economyModule.getDefaultLivingEconomyRuntime(), "listOpenMiningDemands", runtime.listOpenMiningDemands);
  t.mock.method(economyModule.getDefaultLivingEconomyRuntime(), "resolveMiningDemand", runtime.resolveMiningDemand);
  if (runtime.resolveMiningDemands) {
    t.mock.method(economyModule.getDefaultLivingEconomyRuntime(), "resolveMiningDemands", runtime.resolveMiningDemands);
  }
  const config = require("../src/config");
  const previous = config.livingEconomyEnabled;
  config.livingEconomyEnabled = true;
  t.after(() => { config.livingEconomyEnabled = previous; });
  const service = require("../src/_secondary/miningMissions/server");
  t.after(() => service.stop());
  t.mock.method(service.getAuthority(), "getStatus", () => ({ missions }));
  runtime.resolveMiningDemand("demand-0", {}, 1000);
  writes = 0;
  const singleStart = performance.now();
  for (const demand of Object.values(state.miningDemands)) {
    runtime.resolveMiningDemand(demand.demandID, {}, 2000);
  }
  t.diagnostic(`100 individual renewals: ${(performance.now() - singleStart).toFixed(2)} ms; ${writes} persistence calls`);
  const individuallyRenewed = structuredClone(state.miningDemands);
  writes = 0;
  const start = performance.now();
  assert.deepEqual(service._testing.pumpEconomyDemands(2000), { claimed: 0, closed: 0 });
  t.diagnostic(`100 active mining demands: ${(performance.now() - start).toFixed(2)} ms; ${writes} persistence calls`);
  assert.equal(writes, 1);
  assert.deepEqual(state.miningDemands, individuallyRenewed);
  for (const demand of Object.values(state.miningDemands)) {
    assert.equal(demand.lastSeenAtMs, 2000);
    assert.ok(demand.expiresAtMs > 2000);
  }
});

test("batch demand updates preserve claims, errors, closure and retry failed persistence", () => {
  const state = economyState.buildDefaultState();
  for (const demandID of ["claim", "close", "error"]) {
    state.miningDemands[demandID] = { demandID, status: "open" };
  }
  let writes = 0;
  let fail = true;
  let saved;
  const runtime = economyModule.createLivingEconomyRuntime({
    stateStore: { ...economyState, writeState(value) {
      writes += 1;
      if (fail) return { success: false, errorMsg: "TEST_WRITE_FAILURE" };
      saved = structuredClone(value);
      return { success: true };
    } },
  });
  runtime._testing.setRuntimeStateForTest(state, 1000);
  assert.deepEqual(runtime.resolveMiningDemands([], 2000), []);
  assert.equal(writes, 0);
  const results = runtime.resolveMiningDemands([
    { demandID: "claim", patch: { missionID: "mission-1" } },
    { demandID: "missing" },
    { demandID: "close", patch: { status: "closed", closeReason: "complete" } },
    { demandID: "error", patch: { missionError: "NO_MINER" } },
  ], 2000);
  assert.deepEqual(results.map(result => result.success), [true, false, true, true]);
  assert.equal(writes, 1);
  assert.equal(state.metrics.miningDemandMissionsAccepted, 1);
  fail = false;
  runtime.resolveMiningDemands([{ demandID: "claim" }], 3000);
  assert.equal(writes, 2);
  assert.equal(saved.miningDemands.claim.missionID, "mission-1");
  assert.equal(saved.miningDemands.claim.lastSeenAtMs, 3000);
  assert.equal(saved.miningDemands.close.closedAtMs, 2000);
  assert.equal(saved.miningDemands.close.closeReason, "complete");
  assert.equal(saved.miningDemands.error.missionError, "NO_MINER");
  assert.equal(saved.metrics.miningDemandMissionsAccepted, 1);
});

test("the pump saves earlier claims when a later mission request throws", (t) => {
  const state = economyState.buildDefaultState();
  state.miningDemands.first = { demandID: "first", status: "open" };
  state.miningDemands.second = { demandID: "second", status: "open" };
  let writes = 0;
  const runtime = economyModule.createLivingEconomyRuntime({
    stateStore: { ...economyState, writeState() { writes += 1; return { success: true }; } },
  });
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const singleton = economyModule.getDefaultLivingEconomyRuntime();
  t.mock.method(singleton, "listOpenMiningDemands", runtime.listOpenMiningDemands);
  t.mock.method(singleton, "resolveMiningDemands", runtime.resolveMiningDemands);
  const config = require("../src/config");
  const previous = config.livingEconomyEnabled;
  config.livingEconomyEnabled = true;
  t.after(() => { config.livingEconomyEnabled = previous; });
  const service = require("../src/_secondary/miningMissions/server");
  t.after(() => service.stop());
  t.mock.method(service.getAuthority(), "getStatus", () => ({ missions: [] }));
  let requests = 0;
  t.mock.method(service.getAuthority(), "requestMission", () => {
    if (++requests === 2) throw new Error("MISSION_TEST_FAILURE");
    return { success: true, data: { missionID: "accepted" } };
  });
  assert.throws(() => service._testing.pumpEconomyDemands(2000), /MISSION_TEST_FAILURE/);
  assert.equal(writes, 1);
  assert.equal(state.miningDemands.first.missionID, "accepted");
  assert.equal(state.miningDemands.second.missionID, undefined);
});

test("#330: the pump closes a demand whose mission completed with that mission's delivered units", (t) => {
  const state = economyState.buildDefaultState();
  state.miningDemands.done = { demandID: "done", status: "open", missionID: "MM-9", requestedUnits: 100 };
  const runtime = economyModule.createLivingEconomyRuntime({
    stateStore: { ...economyState, writeState() { return { success: true }; } },
  });
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const singleton = economyModule.getDefaultLivingEconomyRuntime();
  t.mock.method(singleton, "listOpenMiningDemands", runtime.listOpenMiningDemands);
  t.mock.method(singleton, "resolveMiningDemands", runtime.resolveMiningDemands);
  const config = require("../src/config");
  const previous = config.livingEconomyEnabled;
  config.livingEconomyEnabled = true;
  t.after(() => { config.livingEconomyEnabled = previous; });
  const service = require("../src/_secondary/miningMissions/server");
  t.after(() => service.stop());
  t.mock.method(service.getAuthority(), "getStatus", () => ({
    missions: [{ missionID: "MM-9", phase: "complete", deliveredUnits: 884 }],
  }));
  assert.deepEqual(service._testing.pumpEconomyDemands(2000), { claimed: 0, closed: 1 });
  assert.equal(state.miningDemands.done.status, "closed");
  assert.equal(state.miningDemands.done.closeReason, "complete");
  assert.equal(state.miningDemands.done.deliveredUnits, 884);
});
