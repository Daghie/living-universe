"use strict";

// b24 D1.3 site 2: economy.checkpoint-438 (the non-retryable economy fence) held
// the game thread up to 2.9 s in the b23 soak. Callers that check the result and
// resume opt into the shared tick wait budget with `boundedWait`; a wait that runs
// out returns false (pending), exactly what they already get at the 5 s cap, so
// nothing is acknowledged before it is durable. Callers that ignore the result,
// custody, startup and shutdown fences keep the 5 s fence.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");

const RUNTIME = path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js");
const { createLivingEconomyRuntime } = require(RUNTIME);

function heldWorker(t) {
  const waits = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  t.mock.method(worker, "waitDirect", (_seq, ms, caller) => {
    const started = performance.now();
    Atomics.wait(sleeper, 0, 0, Number.isFinite(ms) ? Math.min(ms, 50) : 0);   // never sleep 5 s in a test
    waits.push({ ms, caller, elapsed: performance.now() - started });
    return { durable: false, timedOut: true, error: "held worker" };
  });
  return waits;
}

async function dirtyEconomyTable() {
  await delay(1100);                                    // a clean shared wait budget
  store.ensureTable("npcRuntimeState");
  assert.equal(store.write("npcRuntimeState", "/b24-bounded", { at: Date.now() }).success, true);
}

test("a bounded economy fence waits inside the tick budget and returns pending, never success", async t => {
  await dirtyEconomyTable();
  const waits = heldWorker(t);
  const runtime = createLivingEconomyRuntime({ isShutdownInProgress: () => false });
  const result = runtime._testing.fenceEconomyState({ boundedWait: true, caller: "economy.home-work" });
  assert.equal(result, false, "a held worker is not durable");
  assert.ok(waits.length >= 1, "the fence reached the worker wait");
  assert.ok(waits.every(row => Number.isFinite(row.ms) && row.ms <= 250), JSON.stringify(waits));
  assert.ok(waits.some(row => row.caller === "economy.home-work"), "the caller label reaches the WARN");
  t.after(() => store.waitForTableFlush("npcRuntimeState"));
});

test("without boundedWait, and with the rollback switch, the fence keeps the 5 s default", async t => {
  await dirtyEconomyTable();
  const waits = heldWorker(t);
  const runtime = createLivingEconomyRuntime({ isShutdownInProgress: () => false });
  assert.equal(runtime._testing.fenceEconomyState({ caller: "economy.freight-loss" }), false);
  process.env.EVEJS_ECONOMY_BOUNDED_FENCE = "0";
  t.after(() => { delete process.env.EVEJS_ECONOMY_BOUNDED_FENCE; });
  assert.equal(store.write("npcRuntimeState", "/b24-bounded-off", { at: Date.now() }).success, true);
  assert.equal(runtime._testing.fenceEconomyState({ boundedWait: true, caller: "economy.home-work" }), false);
  assert.ok(waits.length >= 2, JSON.stringify(waits));
  // No syncWaitMs: waitDirect gets its default (the 5 s SYNC_WAIT_DEADLINE_MS) deadline.
  assert.ok(waits.every(row => row.ms === undefined), JSON.stringify(waits));
  t.after(() => store.waitForTableFlush("npcRuntimeState"));
});

test("census: only result-checking resumable callers are bounded", () => {
  const source = fs.readFileSync(RUNTIME, "utf8");
  const lines = source.split(/\r?\n/);
  const bounded = lines.map((line, index) => ({ line, index })).filter(row => row.line.includes("boundedWait: true"));
  assert.deepEqual(bounded.map(row => /caller: "([^"]+)"/.exec(row.line)?.[1]).sort(),
    ["economy.estate-reservation", "economy.home-work", "economy.industry-grant", "economy.update-startup"],
    "a new bounded caller needs a resumability review (b24 D1.3) and a row here");
  // b31 P2a (R18 M2.3, reviewed 23 Nov): economy.estate-reservation ignores the result ON PURPOSE - the job is marked dirty
  // and the next pass retries the SAME reservationID (lookup by id), so a pending fence is routine and a failure is reported
  // inside persistState. It is the one reviewed exception to 'checks its own result'.
  const REVIEWED_RESULT_IGNORED = new Set(["economy.estate-reservation"]);
  for (const row of bounded.filter(entry => !REVIEWED_RESULT_IGNORED.has(/caller: "([^"]+)"/.exec(entry.line)?.[1]))) {
    // checkpointOrThrow (b24 review) checks the result itself: false throws, pending throws pending.
    // Upgrade startup returns the fence result. The boot observer waits and retries
    // on false, leaving the rollback pinned without publishing a readiness receipt.
    const statement = `${lines[row.index - 1]} ${row.line}`;
    assert.match(statement, /if \(!persistState\(|checkpointOrThrow\(|return.*&& fenceEconomyState\(/,
      `bounded caller checks its result: ${row.line.trim()}`);
  }
  // The callers that ignore the result stay on the 5 s fence (next candidates: make them resumable first).
  assert.match(source, /persistState\(nowMs, \{ durable: true, caller: "economy\.freight-loss" \}\);/);
  // b31 P2a (R18 M2.3): the two estate checkpoints carry a label now. The uncertain-reservation one is bounded (above); the
  // failed-reservation cancel keeps the 5 s fence (closeEstateDeliveryForJob wrote the estate table before this row is
  // durable, and a replay of a pending close is not proven idempotent).
  assert.equal((source.match(/persistState\(nowMs, \{ durable: true, caller: "economy\.estate-cancel" \}\);/g) || []).length, 1);
  assert.equal((source.match(/persistState\(nowMs, \{ durable: true, boundedWait: true, caller: "economy\.estate-reservation" \}\);/g) || []).length, 1);
});

test("site 3: the stock custody fence keeps the 5 s wait and names itself stock.custody", async t => {
  await delay(1100);
  const waits = heldWorker(t);
  const { createTableRepository } = require("../src/gameStore/tableRepository");
  const stock = require("../src/space/npc/ambientTraffic/livingCorporationStock")
    .createCorporationStockLedger({ repo: createTableRepository("in-space", { store }) });
  store.ensureTable("livingCorporationStock");
  // A held batch in flight: the next fence's handoff is blocked and falls back to the sync fence.
  assert.equal(store.write("livingCorporationStock", "/b24-held", { n: 1 }).success, true);
  store.flushTableAsync("livingCorporationStock");
  assert.equal(store.write("livingCorporationStock", "/b24-custody", { n: 2 }).success, true);
  assert.throws(() => stock.fenceStock(), "a held worker fails the custody fence (its transaction rolls back)");
  const custody = waits.filter(row => row.caller === "stock.custody");
  assert.ok(custody.length >= 1, JSON.stringify(waits));
  assert.ok(custody.every(row => row.ms === undefined), "no short wait: the 5 s default deadline stays");
  waits.length = 0;
  assert.throws(() => stock.fenceStock({ syncWaitMs: 250, caller: "stock.economy" }));
  assert.ok(waits.some(row => row.caller === "stock.economy"), "a caller's own label is kept");
  t.after(() => store.waitForTableFlush("livingCorporationStock"));
});

// b24 review notes (VERDICT-b24-lag-followups): a pending bounded checkpoint throws a
// pending-typed error (resumed, not STALLED); a real failure still throws the plain error;
// a pending grant fence no longer skips the usage-change invalidation.
function fakeEconomyStore(flushResult) {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  return { ...stateStore, writeState: () => ({ success: true }), flushDurably: () => flushResult };
}
function economyWith(flushResult) {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const runtime = createLivingEconomyRuntime({ stateStore: fakeEconomyStore(flushResult), isShutdownInProgress: () => false });
  const state = stateStore.buildDefaultState();
  state.createdAtMs = 1;
  runtime._testing.setRuntimeStateForTest(state, 1000);
  return { runtime, state };
}

test("review 2: a pending bounded checkpoint throws pending (own text, logged once a minute), a failure stays a failure", t => {
  const logger = require("../src/utils/logger");
  const { isPending } = require("../src/_secondary/persistencePending");
  const info = t.mock.method(logger, "info");
  const pending = economyWith({ success: false, pending: true, busy: true, timedOut: true, errorMsg: "held" });
  const options = { durable: true, force: true, boundedWait: true, caller: "economy.home-work" };
  for (let i = 0; i < 3; i += 1) {
    assert.throws(() => pending.runtime._testing.checkpointOrThrow(1000, options, "HOME_WORK_CHECKPOINT_FAILED"),
      error => isPending(error) && error.message === "HOME_WORK_CHECKPOINT_PENDING");
  }
  const lines = info.mock.calls.map(c => String(c.arguments[0])).filter(l => l.includes("checkpoint economy.home-work"));
  assert.deepEqual(lines, ["[LivingEconomy] checkpoint economy.home-work is waiting for the save queue (pending, resumes on the next pass)"]);
  const failed = economyWith({ success: false, errorMsg: "disk full" });
  assert.throws(() => failed.runtime._testing.checkpointOrThrow(1000, options, "HOME_WORK_CHECKPOINT_FAILED"),
    error => !isPending(error) && error.message === "HOME_WORK_CHECKPOINT_FAILED", "a real failure is not hidden as pending");
});

test("review 1: a pending grant fence still runs the usage-change invalidation", () => {
  const { REVISION } = require("../src/_secondary/exoticMaterials/t1AccessGrant");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const { runtime, state } = economyWith({ success: false, pending: true, busy: true, timedOut: true, errorMsg: "held" });
  // Access already receipted, but its fence still owed: the next sync goes straight to the fence.
  state.industryT1AccessGrants = Object.fromEntries([...new Set(owners.EMPLOYERS.map(o => o.factionID))]
    .map(factionID => [factionID, { revision: REVISION, factionID }]));
  runtime._testing.setIndustryAccessGrantFencePending(true);
  state.lastPulseAtMs = 12345;
  assert.throws(() => runtime.syncPilotProductionUsage({ state: "available", revision: 7 }, 1000),
    error => error.pending === true, "the grant fence is pending");
  assert.equal(state.lastPulseAtMs, 0, "notifyExternalFreightDemandMutation ran despite the throw (invalidation done)");
});
