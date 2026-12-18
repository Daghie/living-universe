"use strict";

// #272 b20 (SPEC-b20-272-retirement-fence-20261104): a retirement or stock fence
// must not block the space tick on the persistence worker. A step that needs
// durability before an irreversible action still waits for it -- by returning
// and retrying on a later pass, never by a synchronous reconcile on the tick.
//
// The burst is the live b19 picture (owner log 4 Nov 11:50-11:52 UTC): ~20 wings
// retiring at once while the worker holds an npcRuntimeState batch for seconds.
// See helpers/retirementFenceBurst.js for the worker model.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const { createBurstFixture } = require("./helpers/retirementFenceBurst");

function passLine(pass) {
  return `pass ${pass.index}: sync=${pass.sync.length} [${pass.sync.join(", ")}] ` +
    `stockSync=${pass.stockSync.length} queued=${pass.queued.length} ` +
    `blocked=${pass.blockedMs}ms fullRewrites=${pass.fullRewrites}`;
}

// The step-0 caller list: every main-thread npcRuntimeState flush per pass, by caller.
function report(t, passes) {
  for (const pass of passes) {
    if (pass.sync.length || pass.stockSync.length || pass.queued.length || pass.fullRewrites) {
      t.diagnostic(passLine(pass));
    }
  }
}

function untilDurable(f, maxPasses) {
  const passes = [];
  while (passes.length < maxPasses) {
    passes.push(f.runPass());
    if (f.durableSettledCount() === f.operationIDs.length && !f.busyStore.passes.at(-1).sync.length) break;
  }
  return passes;
}

test("R1 a 20-retirement burst behind a held worker batch does not block the tick", { skip }, t => {
  const f = createBurstFixture({ flights: 20, busy: { holdMs: 2_000 } });
  const passes = untilDurable(f, 25);
  report(t, passes);
  for (const pass of passes) {
    assert.ok(pass.sync.length <= 1, `<= 1 main-thread npcRuntimeState flush per pass\n${passLine(pass)}`);
    assert.ok(pass.blockedMs < 500, `main thread blocked < 500 ms per pass\n${passLine(pass)}`);
  }
  assert.ok(passes.length <= 25, "all 20 retirements finish within 25 passes");
  assert.equal(f.durableSettledCount(), 20, "every settlement is durable");
  const durable = f.busyStore.durable();
  assert.equal(Object.keys(durable.flights).length, 20, "no hull lost or duplicated");
  assert.equal(f.returnsByToken.size, 20, "one ledger return per issued fit");
  for (const id of f.operationIDs) {
    const held = durable.retirements[id].heldEquipment;
    assert.equal(held.length, 1, "one custody row per pilot");
    assert.equal(held[0].status, "returned");
  }
});

test("R2 'database is locked' on the retirement fence is retried without a full population rewrite", { skip }, t => {
  // No journal epoch: every fence takes the synchronous path, as startup and
  // the custody ports do. The lock is the live one: busy timeout, FLUSH_ERROR.
  const f = createBurstFixture({ flights: 20, busy: { holdMs: 2_000, journal: false } });
  f.busyStore.lockSync(true);
  const locked = [];
  for (let index = 0; index < 5; index += 1) locked.push(f.runPass());
  f.busyStore.lockSync(false);
  const after = untilDurable(f, 10);
  report(t, [...locked, ...after]);
  assert.equal(locked.reduce((sum, pass) => sum + pass.fullRewrites, 0), 0,
    "a busy store keeps its dirty rows: no markFullRewrite for SQLITE_BUSY");
  assert.equal(f.settledCount(), 20);
  assert.equal(f.durableSettledCount(), 20, "the dirty rows land on the next successful flush");
  const live = f.runtime.inspect.listRetirements();
  const durable = f.busyStore.durable().retirements;
  for (const row of live) {
    assert.deepEqual(durable[row.operationID].heldEquipment, row.heldEquipment, "durable content equals the live record");
    assert.equal(durable[row.operationID].state, row.state);
  }
  const warns = f.logs.filter(line => line.includes("Retirement durability fence failed"));
  assert.ok(warns.length >= 1, "a real failed fence still says so");
  assert.ok(warns.length <= locked.length, "at most one warn per pass");
});

test("R2b retirement with no journal retries a bounded timeout without repeating the return", { skip }, t => {
  const f = createBurstFixture({ flights: 20, busy: { journal: false, holdMs: 0 } });
  const store = f.busyStore.store, flush = store.flushDurably;
  let busy = true;
  const calls = t.mock.method(store, "flushDurably", options =>
    busy ? { success: false, timedOut: true, pending: true } : flush(options));
  f.runPass();
  assert.equal(f.durableSettledCount(), 0);
  const returned = f.returnCalls();
  assert.equal(returned, 20);
  busy = false;
  untilDurable(f, 5);
  assert.equal(f.returnCalls(), returned);
  assert.equal(f.durableSettledCount(), 20);
  assert.ok(calls.mock.calls.length >= 2);
  for (const { arguments: [options] } of calls.mock.calls) assert.equal(options.syncWaitMs, 250);
});

test("R3 a crash while the queued settlement fence is pending replays it once", { skip }, () => {
  const first = createBurstFixture({ flights: 20, busy: { holdMs: 2_000 } });
  const pass = first.runPass();
  assert.equal(first.settledCount(), 20, "the pass settled every flight in memory");
  assert.equal(pass.sync.length, 0, "the settlement fence was queued, not synchronous");
  assert.equal(first.durableSettledCount(), 0, "and is still pending when the process stops");

  // Crash: the queued batch never reaches the journal. Restart from the durable image.
  const restarted = createBurstFixture({ flights: 20, restoreFrom: first });
  first.busyStore.drain();
  for (let index = 0; index < 6; index += 1) restarted.runPass();
  assert.equal(restarted.durableSettledCount(), 20, "the replay settles every retirement");
  assert.equal(restarted.returnsByToken.size, 20, "no duplicate ledger return");
  const durable = restarted.busyStore.durable();
  assert.equal(Object.keys(durable.flights).length, 20, "no duplicate hull");
  assert.equal(Object.keys(durable.retirements).length, 20, "no duplicate retirement row");
  for (const id of restarted.operationIDs) {
    const held = durable.retirements[id].heldEquipment;
    assert.equal(held.length, 1, "no duplicate custody row");
    assert.equal(held[0].returnReceipt.receiptID,
      `burst-return:${id}:${durable.retirements[id].outgoingActorIDs[0]}`, "the original receipt, not a second one");
    assert.equal(durable.retirements[id].replacement.flightIDs.length, 0, "no replacement minted by the replay");
  }
});

test("R4 the retirement return path fences corporation stock off the tick thread", { skip }, t => {
  const f = createBurstFixture({ flights: 20, busy: { holdMs: 2_000 }, stockFence: true });
  const passes = [];
  let recordDurableBeforeStock = false;
  for (let index = 0; index < 25 && f.durableSettledCount() < 20; index += 1) {
    const pass = f.runPass();
    passes.push(pass);
    if (f.durableSettledCount() > 0 && f.busyStore.stockEpoch() === 0) recordDurableBeforeStock = true;
  }
  report(t, passes);
  const stockSync = passes.reduce((sum, pass) => sum + pass.stockSync.length, 0);
  assert.equal(stockSync, 0, "0 main-thread flushTableSync:livingCorporationStock on the return path");
  assert.ok(passes.some(pass => pass.stockQueued > 0), "the stock fence was queued");
  assert.equal(recordDurableBeforeStock, false, "a settlement is never durable before its stock rows");
  assert.equal(f.durableSettledCount(), 20, "stock settles when the epoch passes, then the records");
  assert.equal(f.returnsByToken.size, 20);
});

test("R4b a replayed stock return queues its stock fence (replayed() fences; a cached token never authorizes a settlement before its rows are durable)", { skip }, () => {
  const f = createBurstFixture({ flights: 20, busy: { holdMs: 2_000 }, stockFence: true });
  for (let index = 0; index < 25 && f.returnsByToken.size === 0; index += 1) f.runPass();
  assert.ok(f.returnsByToken.size > 0, "the first returns went through the real ledger");
  let flushes = 0;
  const repo = f.busyStore.stockRepo, original = repo.flushTableAsync;
  repo.flushTableAsync = (...args) => { flushes += 1; return original.apply(repo, args); };
  const result = f.ledger.stageFences(() => f.ledger.deployments.returnFit({ corporationID: 42, token: "burst-fit-1",
    actorID: "burst_actor_1", stationID: 60000361, remainingItems: [{ typeID: 100, quantity: 1 }],
    operationID: "allocation-retirement:2:400:burst-flight-1", flightID: "burst-flight-1", nowMs: Date.now() }));
  assert.equal(result.value.replayed, true, "the second return of the same token is a replay");
  assert.ok(flushes > 0, "the replay queued the stock fence (replayed() -> fence())");
});

test("R5 a pending route fence keeps the flight docked and assigns its route exactly once", { skip }, () => {
  const f = createBurstFixture({ flights: 1, busy: { holdMs: 3_500 }, returnStationID: 60000364 });
  const id = f.operationIDs[0];
  const committedAt = [];
  for (let index = 0; index < 3; index += 1) {
    f.runPass();
    const record = f.runtime.inspect.listRetirements().find(row => row.operationID === id);
    committedAt.push(record.returnRouteCommittedAtMs);
    const flight = f.runtime.inspect.getFlightByID("burst-flight-1");
    assert.equal(flight.phase, f.runtime.PHASE.DOCKED);
    const durableRoute = f.busyStore.durable()?.retirements?.[id]?.returnRouteID;
    if (!durableRoute) {
      assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(flight, Date.now()), true,
        "the flight stays held until its route is durable");
    }
  }
  assert.equal(f.busyStore.passes[0].sync.length, 0, "the route fence was queued");
  assert.ok(committedAt[0] > 0);
  assert.deepEqual(committedAt, [committedAt[0], committedAt[0], committedAt[0]],
    "exactly one assignFreightRoute over three pending passes");
});

test("W 20 retirements: fences <= passes used, no new timers, <= 1 warn line per pass", { skip }, t => {
  const timers = t.mock.method(globalThis, "setTimeout");
  const intervals = t.mock.method(globalThis, "setInterval");
  const f = createBurstFixture({ flights: 20, busy: { holdMs: 2_000 } });
  const passes = untilDurable(f, 25);
  const fences = passes.reduce((sum, pass) => sum + pass.sync.length + pass.queued.length, 0);
  assert.ok(fences <= passes.length, `retirement fences issued (${fences}) <= passes used (${passes.length})`);
  assert.ok(passes.every(pass => pass.sync.length + pass.queued.length <= 1), "at most one retirement fence per pass");
  assert.equal(timers.mock.callCount() + intervals.mock.callCount(), 0, "the pass cadence retries; no new timers");
  assert.ok(f.logs.length <= passes.length, "warn lines <= 1 per pass");
  assert.equal(f.durableSettledCount(), 20);
});
