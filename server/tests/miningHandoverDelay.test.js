"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });

// b28: how long a virtual (off-grid) mining duty waits for its hand-over save. The b26 budgeted diff
// trades a long save turn for a few pending answers, so a duty completion can wait; this counter says
// how long, as the player feels it (real time), so a world run can read p95 from the log.

const test = require("node:test");
const assert = require("node:assert/strict");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const world = require("./helpers/livingWorld");
const { createHandoverDelay } = require("../src/space/npc/ambientTraffic/livingMiningHandoverDelay");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const clone = value => structuredClone(value);

function clock(start = 1_000_000) {
  const c = { at: start, now: () => c.at };
  return c;
}

test("delays are counted per completed duty, p95 and max come from the window, one line per window", () => {
  const c = clock(), lines = [];
  const d = createHandoverDelay({ now: c.now, windowMs: 300_000, log: { info: l => lines.push(l) } });
  for (let i = 1; i <= 20; i += 1) {
    d.begin(`f${i}`);
    c.at += i * 1000; // duty i waited i seconds (the clock moves while earlier ones finish)
    d.end(`f${i}`, "ok");
  }
  assert.equal(d.snapshot().completed, 20);
  assert.equal(d.snapshot().waiting, 0);
  c.at += 300_001;
  d.begin("late"); // the window is over: this call lets one summary line through
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[MiningHandover\] 20 duty completion\(s\)/);
  assert.match(lines[0], /p95=\d+ ms/);
  assert.match(lines[0], /max=20000 ms/);
  assert.match(lines[0], /waiting=0/, "the summary is written before the new duty is counted");
  d.begin("again"); d.end("again", "ok");
  assert.equal(lines.length, 1, "rate-capped: nothing more inside the window");
});

test("an unknown end is ignored; a failed duty is counted apart from the delays; tracking is bounded", () => {
  const c = clock(), d = createHandoverDelay({ now: c.now, maxTracked: 3, log: { info() {} } });
  d.end("never-begun", "ok");
  assert.equal(d.snapshot().completed, 0);
  d.begin("a"); c.at += 500; d.end("a", "failed");
  assert.deepEqual([d.snapshot().completed, d.snapshot().failed], [0, 1]);
  for (const id of ["b", "c", "d", "e"]) d.begin(id);
  assert.ok(d.snapshot().waiting <= 3, "never more than maxTracked entries");
  assert.ok(d.snapshot().untracked >= 1);
});

// b28 tidy: a duty that never reaches end() (flight lost, intent dropped) must not sit in `waiting` for the life of
// the process: the next window summary forgets it after expireMs and counts it as expired.
test("a duty that never ends is expired at the next window summary, so the table and oldest= do not grow for ever", () => {
  const c = clock(), lines = [];
  const d = createHandoverDelay({ now: c.now, windowMs: 300_000, expireMs: 3_600_000, maxTracked: 2, log: { info: l => lines.push(l) } });
  d.begin("lost-1"); d.begin("lost-2");
  d.begin("third");
  assert.equal(d.snapshot().untracked, 1, "the table is full of duties that will never end");
  c.at += 3_600_001;
  d.begin("fresh"); // window over: summary first, expiry first, then the new duty is counted
  assert.equal(d.snapshot().expired, 2);
  assert.equal(d.snapshot().waiting, 1, "only the fresh duty is waiting now");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /waiting=0 oldest=0 s expired=2 /);
  c.at += 300_001; d.begin("later");
  assert.doesNotMatch(lines[lines.length - 1], /expired=/, "nothing expired in this window");
  assert.equal(d.snapshot().untracked, 1, "no new untracked: the table has room again");
});

// The hook: the real duty path (busy-fence harness, as virtualMiningBusyFence.test.js) begins at the staged
// intent and ends when the source is debited.
test("completeVirtualMiningDuty reports its wait: begun when staged, ended when settled", t => {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
  const SYSTEM = 30000001, BELT = 40000001;
  const pilots = ["m1"].map(id => world.actor(id, { shipTypeID: 17478, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", miningManifest: {
    cycleID: "c", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT, resourceFamily: "ore", ore: [] } });
  const state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 50, revision: 0 } } };
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }), write: (_t, _p, v) => { source = clone(v); return { success: true }; },
    flushTableAsync: () => ({ success: true, handedOff: true }), flushTableSync: () => ({ success: true }) } });
  const fence = { epoch: 7 };
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() },
    miningRuntimeState: { applyPersistedMiningBatch: (request, o) => sourceOwner.applyPersistedMiningBatch(request, o) },
    miningOffGridCycleService: {
      listOffGridMineables: () => [{ ...source.entities[91] }],
      buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
      runOffGridMiningCycles: ({ mineables }) => ({ mineables, cyclesRun: 1, allocations: [{ entityID: 91, yieldTypeID: 1230,
        unitVolume: 0.1, requestedQuantity: 5, transferredQuantity: 5, wastedQuantity: 0 }] }) },
    livingStateStore: { writeState() { return { success: true }; }, writeStoredFlight() { return { success: true }; },
      flushDurably() { return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch: fence.epoch }; },
      journalEpoch: () => fence.epoch },
    npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn() {}, debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore" };
  const runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const delay = runtime._testing.miningHandoverDelay;
  assert.ok(delay, "the runtime exposes its hand-over delay counter");
  const wall = clock(5_000_000);
  t.mock.method(Date, "now", wall.now);
  const settle = at => runtime.machines.completeVirtualMiningDuty(options.spaceRuntime, route, state.flights.miners, at);
  assert.equal(settle(2000), false);
  assert.equal(delay.snapshot().waiting, 1, "staged and waiting");
  wall.at += 42_000; fence.epoch = 8;
  assert.equal(settle(77000), true);
  const snap = delay.snapshot();
  assert.deepEqual([snap.waiting, snap.completed, snap.maxMs], [0, 1, 42_000]);
});
