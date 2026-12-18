"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const gas = require("../src/_secondary/gasHarvestingRuntime");
const recovery = require("../src/space/npc/ambientTraffic/livingCapsuleerRecovery");
const repository = require("../src/gameStore/tableRepository");

// Exercise the actual runtime's ports. The only substituted answer is a busy store.
function capture(t) {
  const calls = [];
  let ready = false;
  function flush(table, options) {
    calls.push({ table, ...options });
    return ready ? { success: true } : { success: false, pending: true };
  }
  const gasOwner = t.mock.method(gas, "createGasHarvestingRuntime");
  const pilotOwner = t.mock.method(recovery, "createLivingCapsuleerRecovery");
  const api = createLivingUniverseRuntime({
    config: require("../src/config"),
    log: { info() {}, warn() {}, debug() {}, error() {} },
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => null, getNpcLoadout: () => null },
    livingStateStore: {
      buildDefaultState: () => world.buildUniverseState({ actors: [] }),
      journalEpoch: () => 0, journalMark: () => 1,
      writeState: () => ({ success: true }),
      flushDurably: options => flush("npcRuntimeState", options),
    },
  });
  world.installUniverse({ runtime: api, actors: [world.actor("a-1")] });
  t.mock.method(repository, "createTableRepository", () => ({ flushTableSync: flush }));
  return {
    calls, release() { ready = true; },
    gas: gasOwner.mock.calls.at(-1).arguments[0],
    pilot: pilotOwner.mock.calls.at(-1).arguments[0],
  };
}

test("gas custody and the capsuleer fallback defer under the shared tick budget, then accept the retry", t => {
  const f = capture(t);
  const check = answer => {
    assert.equal(f.gas.checkpoint(100), answer);
    assert.equal(f.gas.flushNative(), answer);
    assert.equal(f.pilot.checkpoint(100), answer);
    assert.equal(f.pilot.checkpoint(100, { queue: true }), answer);
    assert.equal(f.pilot.fence.flush(100), answer);
  };
  check(false);
  t.diagnostic(JSON.stringify(f.calls));
  assert.deepEqual(f.calls.map(row => row.table), ["npcRuntimeState", "npcCargo", "npcRuntimeState", "npcRuntimeState", "npcRuntimeState"]);
  assert.equal(f.calls[3].queue, true);
  for (const call of f.calls) assert.equal(call.syncWaitMs, 250, JSON.stringify(call));
  f.release();
  check(true);
});

test("the rollback switch keeps the previous waits and never grants on refusal", t => {
  const prior = process.env.EVEJS_LU_BOUNDED_CHECKPOINT;
  t.after(() => {
    if (prior === undefined) delete process.env.EVEJS_LU_BOUNDED_CHECKPOINT;
    else process.env.EVEJS_LU_BOUNDED_CHECKPOINT = prior;
  });
  process.env.EVEJS_LU_BOUNDED_CHECKPOINT = "0";
  const f = capture(t);
  assert.equal(f.gas.checkpoint(100), false);
  assert.equal(f.gas.flushNative(), false);
  assert.equal(f.pilot.checkpoint(100), false);
  assert.equal(f.pilot.fence.flush(100), false);
  assert.deepEqual(f.calls.map(call => call.syncWaitMs), [undefined, undefined, undefined, undefined]);
});

test("a busy capsuleer fallback cannot acknowledge a timed-out return or re-stage it on retry", t => {
  const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
  const handoff = require("../src/gameStore/durableHandoff");
  const calls = [], rows = new Map([["/migrationV1", { copied: 0 }]]);
  let holds = true, writes = 0;
  const repo = {
    ensureTable: () => ({ success: true }),
    read: (_, key) => ({ success: rows.has(key), data: rows.get(key) }),
    write(_, key, value) { writes++; rows.set(key, value); return { success: true }; },
    isDurableFenceQueueEnabled: () => true, getTableJournalEpoch: () => 0,
    flushTableAsync: () => ({ success: true, blocked: holds }),
    flushTableSync(table, options) {
      calls.push({ table, ...options });
      return { success: false, timedOut: true, pending: true };
    },
  };
  const storage = createRecoveryStorage(repo, handoff);
  const row = { id: "return-1", phase: "prepared", quantity: 53 };
  const put = () => storage.put("returns", row.id, row, { bounded: true });
  assert.throws(put, error => error.pending === true);
  holds = false;
  assert.deepEqual(put(), row);
  t.diagnostic(JSON.stringify({ calls, writes }));
  assert.equal(calls[0].syncWaitMs, 250);
  assert.equal(writes, 1);
  assert.equal(storage.put("returns", row.id, { ...row, phase: "complete" }).phase, "complete");
  assert.equal(writes, 2, "a different phase needs its own write");
  holds = true;
  assert.throws(() => storage.put("pilots", "direct", { id: "direct" }), /FLUSH_FAILED/);
  assert.equal(calls.at(-1).syncWaitMs, undefined, "plain callers keep their original wait");
});

test("a deferred retirement release never issues a fit before identity or activates twice", t => {
  const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
  const calls = [];
  let reconciles = 0, draws = 0;
  let state = { actors: {}, flights: { old: {} }, retirements: {
    op: { operationID: "op", state: "settled", outgoingFlightID: "old", replacement: {} },
  } };
  const runtime = createRetirementRuntime({
    getState: () => state, setState: next => { state = next; },
    persistState: () => true,
    livingStateStore: { flushDurably(options) {
      calls.push(options);
      return calls.length % 2 ? { success: false, pending: true } : { success: true };
    } },
    retirementSettlementComplete: () => true,
    getPopulationTarget: () => 1,
    reconcilePopulationPlan(current) {
      reconciles++;
      const next = structuredClone(current);
      next.flights = { next: {} };
      next.actors = { pilot: {} };
      const row = next.retirements.op;
      row.state = "replacement_demand_pending";
      row.replacement = { actorIDs: ["pilot"], flightIDs: ["next"] };
      return { state: next, retiredFlights: 1 };
    },
    ensureCorporationStockGenesis(current) {
      assert(runtime.durableReplacementIdentityIDs.has("op"));
      draws++;
      Object.assign(current.actors.pilot, { stockDrawn: true, stockReservationID: "one" });
      return { issued: 1 };
    },
    logLadderOutcome() {}, ensureManufacturerActorIdentities() {}, markFullRewrite() {},
    markMetaDirty() {}, markRetirementDirty() {}, rebuildFlightSchedule() {}, syncPilotPresence() {},
    isCorporationStockEnabled: () => true, toPositiveInt: value => Number(value) || 0,
    collectEncounterFlightIDs: () => new Set(),
  });
  runtime.rebuildActiveRetirementIndex();
  runtime.rememberDurableRetirementPlans();
  runtime.durableRetirementSettlementIDs.add("op");
  runtime.progressRetirements(100);
  assert.equal(draws, 0);
  assert(!runtime.durableReplacementIdentityIDs.has("op"));
  runtime.progressRetirements(200);
  assert(runtime.durableReplacementIdentityIDs.has("op"));
  assert.equal(draws, 0);
  runtime.progressRetirements(300);
  assert.equal(draws, 1);
  assert(!runtime.durableReplacementActivationIDs.has("op"));
  runtime.progressRetirements(400);
  assert(runtime.durableReplacementActivationIDs.has("op"));
  assert.equal(reconciles, 1);
  assert.equal(draws, 1);
  t.diagnostic(JSON.stringify(calls));
  assert.equal(calls.length, 4);
  for (const call of calls) assert.equal(call.syncWaitMs, 250);
});
