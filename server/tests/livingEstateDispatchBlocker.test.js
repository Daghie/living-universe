"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/24-freightPlanning");
const estate = require("../src/services/estate/familyEstateProjectsRuntime");

// #255 Phase 0, defect 7: with station trading on, legacy freight (the only
// dispatcher of new family-estate deliveries) is suspended. That must show as
// a named blocker, never vanish silently, and must not start legacy jobs.
test("station trading shows suspended estate dispatch as a blocker and creates no legacy jobs", async () => {
  const original = estate.getCommissionedMaterialRequirements;
  let reads = 0, created = 0;
  estate.getCommissionedMaterialRequirements = () => { reads++; return [{ typeID: 34 }, { typeID: 35 }]; };
  const port = { stationTradingEnabled: () => true, runtimeState: {}, reportFailure: error => { throw error; },
    createJobs: () => { created++; return 1; } };
  try {
    assert.equal(await stage.run({ port, pass: new Map(), nowMs: 1_000, livingState: {} }), 0);
    assert.deepEqual(port.runtimeState.estateDispatchBlocker,
      { reason: "ESTATE_DISPATCH_SUSPENDED_BY_STATION_TRADING", requirements: 2, observedAtMs: 1_000 });
    await stage.run({ port, pass: new Map(), nowMs: 2_000, livingState: {} });
    assert.equal(reads, 1, "the check is rate-limited, not a per-pulse estate scan");
    estate.getCommissionedMaterialRequirements = () => [];
    await stage.run({ port, pass: new Map(), nowMs: 1_000 + 10 * 60_000, livingState: {} });
    assert.equal(port.runtimeState.estateDispatchBlocker.reason, null);
    assert.equal(created, 0);
    port.stationTradingEnabled = () => false;
    await stage.run({ port, pass: new Map([["stockMap", {}], ["factionFreightAssignments", 0]]), nowMs: 3_000, livingState: {} });
    assert.equal(created, 1, "trading off keeps the legacy dispatcher");
  } finally { estate.getCommissionedMaterialRequirements = original; }
});
