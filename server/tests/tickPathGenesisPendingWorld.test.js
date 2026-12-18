"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const A = "../src/space/npc/ambientTraffic/", NOW = 1700000000000;

test("M5: interrupted genesis adopts original counts and issue tokens through the full orphan-sweep path", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, async t => {
  const store = require("../src/gameStore");
  const create = () => {
    const runtime = require(A + "livingUniverseRuntime").createLivingUniverseRuntime({
      livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
    const state = runtime.plan.buildPopulationPlan(1000, NOW);
    runtime._testing.setRuntimeStateForTest(state, NOW);
    const ledger = runtime.machines.getCorporationStockLedger(); ledger.clear();
    return { runtime, state, ledger };
  };
  const control = create();
  const normal = control.runtime.machines.ensureCorporationStockGenesis(control.state, NOW);
  const available = structuredClone(control.ledger.factionResources.listBalances());
  const f = create(), actors = Object.values(f.state.actors);
  let calls = 0, blocked = true, markers = 0;
  const original = store.flushTableSync;
  const flush = t.mock.method(store, "flushTableSync", (table, options) => {
    if (table === "livingCorporationStock" && (++calls >= 2) && blocked) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      return { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };
    }
    return original(table, options);
  });
  const mark = f.ledger.markGenesisComplete;
  t.mock.method(f.ledger, "markGenesisComplete", (...args) => { markers++; return mark(...args); });
  assert.throws(() => f.runtime.machines.ensureCorporationStockGenesis(f.state, NOW), /FLUSH_PENDING/);
  assert.ok(actors.every(a => !a.stockDrawn && !a.stockReservationID), "option A holds before-projection flags");
  const queued = f.ledger.factionResources.listCustody().filter(op => op.status === "issued");
  assert.equal(queued.length, 1000, "the pending batch contains the issued after-state");
  const originalTokens = new Map(queued.map(op => [op.actorID, op.token]));
  const generations = actors.map(a => [a.actorID, a.stockGeneration || 0]);
  const supply = require(A + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => f.ledger,
    resolveFit: () => ({ items: [] }), getReserveDepth: () => 2, getSkillTier: () => "", markActorDirty() {} });
  assert.equal(supply.canDepart(actors), false, "no pending-window departure");
  blocked = false; flush.mock.restore();
  await store.waitForTableFlush("livingCorporationStock");
  const replay = f.runtime.machines.ensureCorporationStockGenesis(f.state, NOW + 1);
  const generationByID = new Map(generations);
  t.diagnostic(JSON.stringify({ row: "M5", granted: replay.granted, issued: replay.issued,
    orphanIssuesReturned: f.state.metrics?.orphanIssuesReturned || 0, markers,
    generationBumps: actors.filter(a => (a.stockGeneration || 0) !== generationByID.get(a.actorID)).length }));
  assert.equal(replay.granted, normal.granted);
  assert.equal(replay.issued, normal.issued);
  assert.equal(replay.granted, 1000);
  assert.equal(replay.issued, 1000);
  assert.equal(f.state.metrics?.orphanIssuesReturned || 0, 0);
  assert.equal(markers, 1);
  assert.deepEqual(actors.map(a => [a.actorID, a.stockGeneration || 0]), generations);
  assert.ok(actors.every(a => a.stockDrawn && a.stockReservationID === originalTokens.get(a.actorID)));
  assert.deepEqual(f.ledger.factionResources.listBalances(), available);
  assert.equal(f.ledger.factionResources.listCustody().filter(op => op.token.startsWith("pilot-genesis:")).length, 1000);
});
