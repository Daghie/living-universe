"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const economyState = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const { createFactionLogistics } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const settlementStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/11-freightSettlement");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { startBusyFlush } = require("./helpers/busyFlush");
const { waitForSave } = require("./helpers/finishPending");

// #272: the freight settlement stage settled every arrived faction freight job
// in one synchronous loop: receipt checkpoint, stock settlement fence, completion
// checkpoint, per job. With the persistence worker busy each checkpoint
// reconciled its batch on the game thread (bundle 14, 28 Oct 15:44-15:47 UTC:
// 5-10 npcRuntimeState sync saves = 8-10 s in one event-loop turn, and
// livingCorporationStock fences up to 1.2 s). The staged pass queues each save
// and resumes a job once its own rows are journaled.

const [mining] = EMPLOYERS;
const NPC = "npcRuntimeState", STOCK = "livingCorporationStock";
const JOBS = 6, QUANTITY = 5;
let fixtures = 0;

function fixture(tag) {
  // Own stations per case: the stock table is shared by the whole file.
  const SOURCE = 1000 + 2 * fixtures, DESTINATION = SOURCE + 1;
  fixtures++;
  const ledger = createCorporationStockLedger({ authorizeFactionBase: () => true });
  const pool = ledger.factionResources;
  const state = { jobs: {}, metrics: {} };
  // The economy's own durable checkpoint shape: rows written, then the real
  // livingEconomyState fence (synchronous) or stage (queued).
  const write = () => {
    for (const job of Object.values(state.jobs)) {
      assert.equal(database.write(NPC, `/freightSettlementStaged/${tag}/${job.jobID}`, structuredClone(job)).success, true);
    }
  };
  const counts = { persist: 0, stage: 0 };
  const services = {
    catalog: {}, routePlanner: {}, getLedger: () => ledger, getState: () => state,
    persist: () => { counts.persist++; write(); return economyState.flushDurably().success === true; },
    stagePersist: () => { counts.stage++; write(); return economyState.stageDurably(); },
    isStaged: economyState.isStagedDurable, stagingEnabled: economyState.isStagingEnabled,
    markJob() {}, markFlight() {},
    completeJob: (job, _flight, status) => { job.status = status; },
    reportFailure: (stage, item, error) => assert.fail(`${stage} ${item?.jobID || item}: ${error.message}`),
  };
  pool.credit({ corporationID: mining.corporationID, stationID: SOURCE, token: `${tag}-deposit`,
    items: [{ typeID: 1, quantity: JOBS * QUANTITY }], nowMs: 1 });
  for (let i = 0; i < JOBS; i++) {
    const job = { jobID: `${tag}-job-${i}`, kind: "outpost_freight", factionLogistics: true,
      corporationID: mining.corporationID, factionID: mining.factionID,
      sourceStationID: SOURCE, destinationStationID: DESTINATION, typeID: 1, quantity: QUANTITY,
      status: "in_transit", sourceReservationStatus: "applied" };
    const moved = pool.transfer({ corporationID: job.corporationID, stationID: SOURCE, destinationStationID: DESTINATION,
      token: job.jobID, items: [{ typeID: 1, quantity: QUANTITY }], authority: "outpost-logistics", nowMs: 2 });
    assert.equal(moved.status, "in-transit");
    job.status = "delivery_pending";
    state.jobs[job.jobID] = job;
  }
  write();
  assert.equal(database.flushTableSync(NPC).success, true);
  assert.equal(database.flushTableSync(STOCK).success, true);
  const logistics = createFactionLogistics(services);
  const stock = () => ({ source: pool.available(mining.factionID, 1, SOURCE),
    destination: pool.available(mining.factionID, 1, DESTINATION) });
  return { ledger, pool, state, logistics, services, stock, counts };
}

function countSyncFlushes(t) {
  const calls = { [NPC]: 0, [STOCK]: 0 };
  const original = database.flushTableSync;
  t.mock.method(database, "flushTableSync", function (table, ...rest) {
    if (table in calls) calls[table]++;
    return original.call(this, table, ...rest);
  });
  return calls;
}

test("freight settlement never reconciles a busy persistence worker on the game thread", async t => {
  const f = fixture("busy");
  assert.equal(f.stock().destination, 0);
  startBusyFlush(database, NPC);
  const calls = countSyncFlushes(t);
  await settlementStage.run({ port: { factionLogistics: f.logistics, processPendingDeliveries: () => 0 },
    pass: new Map([["stockMap", null]]), nowMs: 10, livingState: { flights: {} }, workBudget: null });
  t.mock.restoreAll();
  // Base: 2 npcRuntimeState checkpoints + 1 stock fence per job, each a
  // synchronous reconcile once the first batch is in flight.
  assert.deepEqual(calls, { [NPC]: 0, [STOCK]: 0 }, "no synchronous save during the stage");
  for (const job of Object.values(f.state.jobs)) {
    assert.equal(job.status, "delivered", job.jobID);
    assert.equal(job.factionSettledAtMs, 10);
  }
  assert.deepEqual(f.stock(), { source: 0, destination: JOBS * QUANTITY }, "every job settled exactly once");
  // Batched per round, not per job: rounds stay constant as the job count grows.
  assert.ok(f.logistics.settleWork.rounds <= 4, JSON.stringify(f.logistics.settleWork));
  assert.equal(f.logistics.settleWork.timedOut, 0);
  await waitForSave(NPC, STOCK);
});

test("a settlement parked on a queued save writes nothing again while it waits", async t => {
  const f = fixture("livelock");
  startBusyFlush(database, NPC);
  const pending = f.logistics.reconcileStaged({ flights: {} }, 20, { pollMs: 5 });
  // Synchronous part of the first round: every receipt staged once, all parked.
  assert.equal(f.counts.stage, JOBS, "one staged receipt per job");
  assert.equal(f.counts.persist, 0, "no synchronous checkpoint");
  assert.equal(Object.values(f.state.jobs).filter(job => job.status === "delivered").length, 0,
    "no stock settles before its receipt is journaled");
  assert.equal(f.stock().destination, 0);
  await pending;
  // One receipt and one completion per job; waiting rounds never re-stage.
  assert.equal(f.counts.stage, 2 * JOBS);
  assert.equal(f.counts.persist, 0);
  assert.deepEqual(f.stock(), { source: 0, destination: JOBS * QUANTITY });
  await waitForSave(NPC, STOCK);
});

test("with the durable fence queue switched off settlement keeps the synchronous checkpoints", async t => {
  const f = fixture("rollback");
  t.mock.method(database, "isDurableFenceQueueEnabled", () => false);
  await f.logistics.reconcileStaged({ flights: {} }, 30);
  assert.equal(f.counts.stage, 0);
  assert.equal(f.counts.persist, 2 * JOBS, "receipt and completion checkpoint per job, as before");
  assert.equal(f.logistics.settleWork.rounds, 0, "the staged pass did not run");
  assert.deepEqual(f.stock(), { source: 0, destination: JOBS * QUANTITY });
});
