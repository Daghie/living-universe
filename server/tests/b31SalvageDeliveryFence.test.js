"use strict";

// b31 save-fence P2a (R18 P2 ruling, condition P2-A): the salvage delivery checkpoint is bounded
// (shared tick budget, label economy.salvage-delivery) and asks for the whole-economy rewrite ONCE
// per job. While that fence is still pending later passes ask only for the fence, never another
// fullRewrite. deliveryFencedAtMs is set only after the fence returned success.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { pendingError, isPending } = require("../src/_secondary/persistencePending");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/10-salvageRecovery");
const { process: processSalvage } = require("../src/space/npc/ambientTraffic/livingSalvageFleet");

// Run the stage once with a stub port; returns the adapters the stage handed to the module.
function adaptersOf(checkpointOrThrow, persistState) {
  let adapters = null;
  stage.run({
    port: {
      createFactionSupply: () => ({ adjustStock() {} }), reportFailure() {}, runtimeState: {}, persistState,
      worldPort: { salvageRecoveryAdapters: {} }, catalog: {}, adjustStocks() {}, checkpointOrThrow,
      salvageRecovery: { process(_s, _m, a) { adapters = a; return {}; } },
    },
    pass: { get: () => new Map() }, nowMs: 1, workBudget: null,
  });
  return adapters;
}

test("stage requires checkpointOrThrow from the port (registry contract)", () => {
  assert.ok(stage.requires.includes("checkpointOrThrow"));
});

test("pass 1 pending -> pass 2 asks no fullRewrite; success -> deliveryFencedAtMs, later passes skip the fence", async () => {
  const calls = [];
  let mode = "pending";
  const a = adaptersOf((nowMs, options, failedMessage) => {
    calls.push({ nowMs, options: { ...options }, failedMessage });
    if (mode === "pending") throw pendingError({ timedOut: true }, "SALVAGE_CHECKPOINT_PENDING");
  });
  const job = { jobID: "fleet:s" };
  await assert.rejects(async () => a.checkpoint(10, job), error => error.pending === true || /PENDING/.test(error.message));
  assert.equal(job.deliveryFencedAtMs, undefined, "pending is not durable: no deliveryFencedAtMs");
  await assert.rejects(async () => a.checkpoint(20, job));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.fullRewrite, true, "the first write carries the rows");
  assert.equal(calls[0].options.force, true);
  assert.equal(calls[0].options.durable, true);
  assert.equal(calls[0].options.boundedWait, true, "bounded, not the 5 s fence");
  assert.equal(calls[0].options.caller, "economy.salvage-delivery");
  assert.notEqual(calls[1].options.fullRewrite, true, "P2-A: a pending fence is re-asked without another whole-economy rewrite");
  assert.notEqual(calls[1].options.force, true);
  assert.equal(calls[1].options.durable, true);
  assert.equal(calls[1].options.boundedWait, true);
  assert.equal(calls[1].options.caller, "economy.salvage-delivery");
  mode = "ok";
  assert.equal(await a.checkpoint(30, job), true);
  assert.equal(job.deliveryFencedAtMs, 30, "set only after the fence succeeded");
  assert.equal(calls.length, 3);
  assert.equal(await a.checkpoint(40, job), true);
  assert.equal(calls.length, 3, "an already fenced delivery is not fenced again");
});

test("a real failure keeps the first-write shape (fullRewrite again) and sets nothing", async () => {
  const calls = [];
  const a = adaptersOf((_n, options) => { calls.push({ ...options }); throw Error("SALVAGE_CHECKPOINT_FAILED"); });
  const job = { jobID: "j" };
  await assert.rejects(async () => a.checkpoint(10, job), /FAILED/);
  await assert.rejects(async () => a.checkpoint(20, job), /FAILED/);
  assert.equal(calls[0].fullRewrite, true);
  assert.equal(calls[1].fullRewrite, true, "a failure is not a pending write: rows are still owed");
  assert.equal(job.deliveryFencedAtMs, undefined);
});

test("the module hands the job to the checkpoint and skips the wait once fenced; a restart between credits credits each type once", async () => {
  const state = { createdAtMs: 100, salvageSites: { s: { siteID: "s", status: "recovering", recoveryMs: 1, createdAtMs: 1 } },
    salvageJobs: { j: { jobID: "j", siteID: "s", flightID: "f", status: "delivery_pending", destinationStationID: 3, corporationID: 2,
      createdAtMs: 1, outputs: [{ typeID: 1, quantity: 3 }, { typeID: 2, quantity: 4 }], creditedTypeIDs: [] } }, metrics: {} };
  const receipts = new Set(); let credits = 0; let failSecond = true; const seen = [];
  const d = { fleets: { status: () => "returned", release() {}, returnHome() {} }, getStation: () => ({ stationID: 3 }),
    getGood: typeID => ({ typeID }),
    checkpoint: async (_at, job) => { seen.push(job); return true; },
    adjustStock: async details => {
      if (details.good.typeID === 2 && failSecond) return { success: false, error: Error("RESTART") };
      if (!receipts.has(details.adjustmentID)) { receipts.add(details.adjustmentID); credits += 1; }
      return { success: true };
    } };
  await processSalvage(state, new Map(), d, 1000);
  assert.equal(seen[0], state.salvageJobs.j, "checkpoint(at, job) gets the job");
  failSecond = false;
  await processSalvage(state, new Map(), d, 2000);
  assert.equal(credits, 2, "each type credited once across the retry");
  assert.deepEqual(state.salvageJobs.j.creditedTypeIDs, [1, 2]);
  assert.equal(state.salvageJobs.j.status, "completed");
});

// R18 P2-A on the REAL economy runtime (fake store, spy on writeState): while the delivery fence is pending and the
// economy is dirty every pass, later passes must not stage another whole-economy rewrite; success sets
// deliveryFencedAtMs and nothing is fenced again.
test("real runtime: pass 1 pending -> pass 2 stages no fullRewrite while the economy is dirty; success fences once", () => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const writes = [];
  let flushResult = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "held" };
  const store = { ...stateStore, writeState: (_state, options) => { writes.push({ ...options }); return { success: true }; },
    flushDurably: () => flushResult };
  const runtime = createLivingEconomyRuntime({ stateStore: store, isShutdownInProgress: () => false });
  const state = stateStore.buildDefaultState();
  state.createdAtMs = 1;
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const checkpointOrThrow = runtime._testing.checkpointOrThrow;
  const a = adaptersOf(checkpointOrThrow, (nowMs, options) => {
    try { checkpointOrThrow(nowMs, options, "SALVAGE_CHECKPOINT_FAILED"); return true; } catch (_e) { return false; }
  });
  const job = { jobID: "fleet:real" };
  const dirty = () => runtime._testing.markEconomyDirtyForTest("jobs", job);
  dirty();
  assert.throws(() => a.checkpoint(1000, job), error => isPending(error));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].fullRewrite, true, "the first write carries the rows");
  dirty();
  assert.throws(() => a.checkpoint(2000, job), error => isPending(error));
  assert.ok(writes.length >= 2, "the dirty rows are still written");
  assert.ok(writes.slice(1).every(write => write.fullRewrite !== true), `P2-A: no repeated whole-economy rewrite: ${JSON.stringify(writes)}`);
  assert.equal(job.deliveryFencedAtMs, undefined, "pending is not durable");
  flushResult = { success: true };
  dirty();
  assert.equal(a.checkpoint(3000, job), true);
  assert.equal(job.deliveryFencedAtMs, 3000, "set on fence success");
  const count = writes.length;
  assert.equal(a.checkpoint(4000, job), true);
  assert.equal(writes.length, count, "an already fenced delivery writes and fences nothing");
});
