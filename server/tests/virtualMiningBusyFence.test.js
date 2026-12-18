"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const world = require("./helpers/livingWorld");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const { startBusyFlush } = require("./helpers/busyFlush");
const { waitForSave } = require("./helpers/finishPending");
const clone = value => structuredClone(value);

// #272 / bundle 14: since the 28 Oct boot every off-grid ore settlement in the
// owner's world retried forever ("virtual-mining-transaction-retry", 129 home
// wings). Both fences on that path queue their save and then demanded that the
// handoff happen at that very call. A queued table is held while ANY table's
// batch is in flight, which on a busy world is nearly always, and each retry
// wrote its row again. The rows did reach the journal through the queue; the
// caller never noticed. Now a fence waits for the table's journal epoch to move
// past its first attempt, writing nothing again meanwhile.

function harness(fence) {
  const SYSTEM = 30000001, BELT = 40000001;
  const pilots = ["m1"].map(id => world.actor(id, { shipTypeID: 17478, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", miningManifest: {
    cycleID: "c", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT, resourceFamily: "ore", ore: [] } });
  const state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  const calls = { writeStoredFlight: 0, flush: 0, batches: 0 };
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 50, revision: 0 } } };
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }), write: (_t, _p, v) => { source = clone(v); return { success: true }; },
    flushTableAsync: () => ({ success: true, handedOff: true }), flushTableSync: () => ({ success: true }) } });
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() },
    miningRuntimeState: { applyPersistedMiningBatch: (request, o) => (calls.batches++, sourceOwner.applyPersistedMiningBatch(request, o)) },
    miningOffGridCycleService: {
      listOffGridMineables: () => [{ ...source.entities[91] }],
      buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
      runOffGridMiningCycles: ({ mineables }) => ({ mineables, cyclesRun: 1, allocations: [{ entityID: 91, yieldTypeID: 1230,
        unitVolume: 0.1, requestedQuantity: 5, transferredQuantity: 5, wastedQuantity: 0 }] }) },
    livingStateStore: { writeState() { return { success: true }; },
      writeStoredFlight() { calls.writeStoredFlight++; return { success: true }; },
      flushDurably() { calls.flush++; return fence.flush(); }, journalEpoch: () => fence.epoch },
    npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn() {}, debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore" };
  const runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, 1000);
  return { runtime, options, route, flight: state.flights.miners, calls, source: () => source };
}

test("a mining intent fence on a busy world settles once its save is journaled, without writing again", t => {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
  // Busy world: every queued flush is held behind some other table's batch.
  const fence = { epoch: 7, flush() { return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch: this.epoch }; } };
  const run = harness(fence);
  const settle = at => run.runtime.machines.completeVirtualMiningDuty(run.options.spaceRuntime, run.route, run.flight, at);
  assert.equal(settle(2000), false, "the intent is staged, the source is not debited yet");
  for (let at = 17000; at <= 62000; at += 15000) assert.equal(settle(at), false, "still not journaled");
  assert.equal(run.calls.batches, 0, "no source debit before the intent is durable");
  assert.equal(run.calls.writeStoredFlight, 1, "the retry does not write its own row again");
  // The queued flush lands in the background (another table's ack, then ours).
  fence.epoch = 8;
  assert.equal(settle(77000), true, "settled once the journal has the intent");
  assert.equal(run.calls.batches, 1);
  assert.equal(run.source().entities[91].remainingQuantity, 45, "the belt is debited once");
  assert.equal(run.calls.writeStoredFlight, 1);
});

// The source receipt, on the real store. Another table is in flight at every
// attempt (the busy world), yet the miningRuntimeState batch does journal in
// between; a retry or a restarted service must see that.
const SYSTEM = 30000142;
function seedSystem(systemID) {
  assert.equal(database.write("miningRuntimeState", `/systems/${systemID}`, {
    entities: { 9001: { beltID: 40000001, remainingQuantity: 500, revision: 0 } } }).success, true);
  assert.equal(database.flushTableSync("miningRuntimeState").success, true);
}
function service() {
  return createVirtualMiningTransactionService({ repository: database, tableName: "miningRuntimeState" });
}
function mine(owner, systemID, id) {
  return owner.applyPersistedMiningBatch({ transactionID: id, eventID: id, systemID, beltID: 40000001,
    allocations: [{ entityID: 9001, requestedQuantity: 10 }] }, { isSystemSceneLoaded: () => false, nowMs: 1 });
}
async function busyAgain(round) {
  // Let the in-flight batch acknowledge and the queued tables journal, then
  // start another table's batch and dirty the mining table (other miners).
  await waitForSave("npcRuntimeState");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(database.write("miningRuntimeState", "/busyMiners", { round }).success, true);
  startBusyFlush(database, "npcRuntimeState");
}

test("a queued mining receipt settles on a store that is never idle at the retry", async () => {
  seedSystem(SYSTEM);
  const owner = service();
  startBusyFlush(database, "npcRuntimeState");
  const first = mine(owner, SYSTEM, "busy-tx");
  assert.equal(first.success, false); assert.equal(first.pending, true);
  let result = first;
  for (let round = 0; round < 4 && result.success !== true; round++) {
    await busyAgain(round);
    result = mine(owner, SYSTEM, "busy-tx");
  }
  assert.equal(result.success, true, `retry still ${result.errorMsg}: a busy world never settles`);
  assert.equal(result.idempotent, true);
  const stored = database.read("miningRuntimeState", `/systems/${SYSTEM}`).data;
  assert.equal(stored.entities[9001].remainingQuantity, 490, "debited exactly once");
  await waitForSave("npcRuntimeState", "miningRuntimeState");
});

test("a receipt read back by a restarted service settles on a busy store", async () => {
  const systemID = SYSTEM + 1;
  seedSystem(systemID);
  startBusyFlush(database, "npcRuntimeState");
  assert.equal(mine(service(), systemID, "restart-tx").pending, true);
  // Restart: a new service has no memory of the pending receipt.
  const restarted = service();
  let result = mine(restarted, systemID, "restart-tx");
  for (let round = 0; round < 4 && result.success !== true; round++) {
    await busyAgain(round);
    result = mine(restarted, systemID, "restart-tx");
  }
  assert.equal(result.success, true, `restarted retry still ${result.errorMsg}`);
  assert.equal(database.read("miningRuntimeState", `/systems/${systemID}`).data.entities[9001].remainingQuantity, 490);
  await waitForSave("npcRuntimeState", "miningRuntimeState");
});

// The moon belt slot fence has the same shape: once a slot's save is pending,
// every later reconcile asked the queued fence again and logged
// MOON_BELT_FENCE_PENDING (629 lines in the bundle 14 log) while another
// table's batch was in flight, which on a busy world is at every attempt.
test("a pending moon belt slot becomes ready on a store that is never idle at the reconcile", async () => {
  const policy = require("../src/_secondary/moonBeltPolicy");
  const { createDeposits } = require("../src/_secondary/moonBeltDeposits");
  const TABLE = "miningRuntimeState", MOON_SYSTEM = 30000003;
  const belt = { itemID: Array.from({ length: 100 }, (_, i) => 40000001 + i).find(id => policy.occupied(id, "highsec")),
    position: { x: 100, y: 200, z: 300 } };
  // The production dependencies (miningRuntimeState's moon belt runtime).
  const d = { read: key => database.read(TABLE, key).data || null,
    write: (key, row) => database.write(TABLE, key, row), remove: key => database.remove(TABLE, key),
    nowMs: () => 1_000, handoff: () => database.flushTableAsync(TABLE),
    fence() {
      const result = database.flushTableAsync(TABLE, { queue: true });
      return result?.success && (result.blocked || result.pendingDirty)
        ? { ...result, success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" } : result;
    },
    journalEpoch: () => database.isDurableFenceQueueEnabled?.() === true ? database.getTableJournalEpoch(TABLE) : null,
    baseline: rock => ({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID,
      originalQuantity: rock.quantity, remainingQuantity: rock.quantity, resourceSource: policy.SOURCE,
      resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION }) };
  const owner = createDeposits(d);
  startBusyFlush(database, "npcRuntimeState");
  assert.throws(() => owner.reconcile(MOON_SYSTEM, belt, "highsec"), /MOON_BELT_FENCE_PENDING/);
  let outcome = null, last = null;
  for (let round = 0; round < 4 && !outcome; round++) {
    await busyAgain(round);
    try { outcome = owner.reconcile(MOON_SYSTEM, belt, "highsec"); } catch (error) { last = error.message; }
  }
  assert.ok(outcome, `reconcile still ${last}: a busy world never readies the slot`);
  const slot = owner.readSlot(MOON_SYSTEM, belt.itemID);
  assert.equal(slot.phase, "ready");
  assert.equal(slot.generation, 1, "one generation, not a second preparation");
  assert.equal(outcome.rocks.length, 2);
  await waitForSave("npcRuntimeState", TABLE);
});
