"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const clone = value => structuredClone(value);

// #571 (b28 dry run: mining hand-over p95 31-35 s). A duty whose intent save was queued behind a
// persistence batch re-looked every 15 s, so a save acknowledged one second later still cost up
// to 15 s. It now looks again each tick, for this one wait only, and the look is one epoch
// compare. The save safety is unchanged: no source debit before the intent is in the journal.

function harness(fence) {
  const SYSTEM = 30000001, BELT = 40000001;
  const pilots = ["m1"].map(id => world.actor(id, { shipTypeID: 17478, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", phase: "duty", nextTransitionAtMs: 1500,
    miningManifest: { cycleID: "c", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT,
      resourceFamily: "ore", ore: [] } });
  const state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  const calls = { writeStoredFlight: 0, flush: 0, batches: 0, mineableReads: 0, epochReads: 0 };
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 50, revision: 0 } } };
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }), write: (_t, _p, v) => { source = clone(v); return { success: true }; },
    flushTableAsync: () => ({ success: true, handedOff: true }), flushTableSync: () => ({ success: true }) } });
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() },
    miningRuntimeState: { applyPersistedMiningBatch: (request, o) => (calls.batches++, sourceOwner.applyPersistedMiningBatch(request, o)) },
    miningOffGridCycleService: {
      listOffGridMineables: () => (calls.mineableReads++, [{ ...source.entities[91] }]),
      buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
      runOffGridMiningCycles: ({ mineables }) => ({ mineables, cyclesRun: 1, allocations: [{ entityID: 91, yieldTypeID: 1230,
        unitVolume: 0.1, requestedQuantity: 5, transferredQuantity: 5, wastedQuantity: 0 }] }) },
    livingStateStore: { writeState() { return { success: true }; },
      writeStoredFlight() { calls.writeStoredFlight++; return { success: true }; },
      flushDurably() { calls.flush++; return fence.flush(); },
      journalEpoch: () => (calls.epochReads++, fence.epoch) },
    npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn() {}, debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore", endpointStationIDs: [60003760, 60003760] };
  const runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, 1000);
  return { runtime, options, route, flight: state.flights.miners, calls, source: () => source };
}

function mock(t) {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
}

// Tick the duty once a second (the scheduler's cadence) whenever it is due; the fake fence's epoch
// moves at `epochMovesAtMs`. Returns when the hand-over completed (the source debit happened).
function drive(run, fence, epochMovesAtMs, endMs) {
  let settledAtMs = null;
  for (let now = 2000; now <= endMs && settledAtMs === null; now += 1000) {
    if (now >= epochMovesAtMs) fence.epoch = 8;
    if (!(run.flight.nextTransitionAtMs <= now)) continue;
    run.runtime.machines.tickVirtual(run.options.spaceRuntime, run.route, run.flight, now);
    if (run.calls.batches > 0) settledAtMs = now;
  }
  return settledAtMs;
}

test("#571 a hand-over waiting for its journal epoch settles within one tick of the epoch moving", t => {
  mock(t);
  const delays = [];
  for (let moveAt = 3000; moveAt < 3000 + 40000; moveAt += 1700) {
    const fence = { epoch: 7, flush() { return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch: this.epoch }; } };
    const run = harness(fence);
    const settledAt = drive(run, fence, moveAt, moveAt + 60000);
    assert.notEqual(settledAt, null, `epoch moved at ${moveAt}: never settled`);
    assert.equal(run.calls.batches, 1, "debited once");
    assert.equal(run.source().entities[91].remainingQuantity, 45);
    delays.push(settledAt - moveAt);
  }
  delays.sort((a, b) => a - b);
  const p95 = delays[Math.ceil(0.95 * delays.length) - 1];
  assert.ok(p95 <= 1000, `p95 ${p95} ms after the epoch moved (old behaviour: up to 15 s)`);
  assert.ok(delays[delays.length - 1] <= 1000, `max ${delays[delays.length - 1]} ms`);
});

test("#571 the wait writes nothing, recomputes nothing and debits nothing before the epoch moves", t => {
  mock(t);
  const fence = { epoch: 7, flush() { return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch: this.epoch }; } };
  const run = harness(fence);
  assert.equal(drive(run, fence, Infinity, 62000), null, "epoch never moved: not settled");
  assert.equal(run.calls.batches, 0, "no source debit before the intent is durable");
  assert.equal(run.calls.writeStoredFlight, 1, "the intent row is written once");
  assert.equal(run.calls.flush, 1, "one queued fence, not one per tick");
  assert.equal(run.calls.mineableReads, 1, "the belt is read for the first attempt only");
  assert.equal(run.flight.lastTransitionReason, "virtual-mining-transaction-retry");
  assert.ok(run.flight.nextTransitionAtMs <= 63000, "still looking every tick");
});

test("#571 a failure that is not a wait on the epoch keeps the 15 s retry", t => {
  mock(t);
  const fence = { epoch: 7, flush() { return { success: false, errorMsg: "FLUSH_FAILED" }; } };
  const run = harness(fence);
  run.runtime.machines.tickVirtual(run.options.spaceRuntime, run.route, run.flight, 2000);
  assert.equal(run.calls.batches, 0);
  assert.equal(run.flight.nextTransitionAtMs, 2000 + 15000);
});
