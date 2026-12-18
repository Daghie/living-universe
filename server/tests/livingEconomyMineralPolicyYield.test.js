"use strict";

// b30 econ pulse slices (internal-docs/reviewers/perf-scale/DESIGN-b30-econ-pulse-slices-20261121.md).
// At 10k the mineralReserves stage held the game thread 105-117 ms in one slice in 19 of 75
// pulses: refreshMineralPolicy ran mineralReservePolicy.buildPolicy, one sync walk over every
// pilot, flight and faction. The build now pauses in those loops and gives the event loop a
// turn when the pulse's 4 ms slice is spent; the result is swapped in whole, only into the
// state it started from. Part B: every pulse adds its stage slices to counters kept since boot.
//
// Rows: the per-slice bound through the pulse's own stage wrapper (RED on the parent), one-shot
// vs sliced end state, the whole swap, a state replaced at a pause (R14 MUST 2), pilots removed,
// replaced and added mid-walk, ore moving from a deposit to a balance mid-walk (R14 MUST 1, row
// 4b), and the Part B counters through the real runPulse.

require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const policy = require("../src/_secondary/mineralReservePolicy");
const { MINERALS } = require("../src/_secondary/mineralReserveConfig");
const resourcePolicy = require("../src/services/mining/lowsecResourcePolicy");
const { createWorkBudget } = require("../src/space/npc/ambientTraffic/livingEconomyWorkBudget");
const mineralStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/09-mineralReserves");

const BUDGET_MS = 4, ACTOR_MS = 0.5;
const PER_FACTION = 222; // 9 x 222 = 1,998 pilots
const NOW = 1_800_000_000_000;

// The pulse's own stage wrapper (livingEconomyRuntime runPulse): time the stage, checkpoint after it.
function pulseHost(budget) {
  return (name, operation) => budget.runStage(name, async () => {
    const result = await operation();
    await budget.checkpoint();
    return result;
  });
}

// mineralReservePolicy.test.js's fixture, with as many pilots per faction as asked. With a
// clock, reading a pilot's corporation costs ACTOR_MS (the walk reads it once per pilot; a
// costed burst fit reads it once per fitted item).
function fixture({ perFaction = 24, clock = null } = {}) {
  const stations = policy.FACTIONS.map((factionID, i) => ({ factionID, corporationID: 1000 + i, stationID: 6000 + i,
    systemID: 3000 + i, name: "Base " + i, factionResourceAccess: true }));
  const actors = {}, flights = {};
  const pilot = (actorID, corporationID, homeStationID, role) => {
    const actor = { actorID, homeStationID, shipTypeID: 200, role };
    Object.defineProperty(actor, "corporationID", { enumerable: true, get() {
      if (clock) clock.ms += ACTOR_MS;
      return corporationID;
    } });
    return actor;
  };
  for (const base of stations) {
    for (let i = 0; i < perFaction; i++) actors[`${base.factionID}:${i}`] = pilot(`${base.factionID}:${i}`,
      base.corporationID, base.stationID, i < 4 ? "miner" : i < 6 ? "escort" : i === 6 ? "manufacturer" : "hauler");
    flights[base.factionID] = { flightID: String(base.factionID), family: "miner", homeCorporationID: base.corporationID,
      homeStationID: base.stationID, actorIDs: Array.from({ length: 4 }, (_, i) => `${base.factionID}:${i}`) };
  }
  const goods = new Map(MINERALS.map(m => [m.typeID, { ...m, category: "mineral", targetQuantity: 0 }]));
  for (const [typeID, name] of [[1230, "Veldspar"], [17470, "Veldspar II"]]) goods.set(typeID, { typeID, name, category: "ore", volume: 1, priceAnchor: 1 });
  const calls = [];
  const deps = { stations, livingState: { actors, flights }, balances: [],
    catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods.get(id) },
    employer: id => stations.find(row => row.corporationID === id),
    usage: { clock: { onlineMs: 86_400_000 }, rows: [], bootstrap: { revision: 1 } },
    family: resourcePolicy.familyForTypeID,
    receipt: plan => { calls.push(["receipt", plan.token]); return null; },
    portion: (id, stationID) => { calls.push(["portion", id, stationID]);
      return { portionSize: 100, efficiency: 0.5, perPortion: new Map([[34, id === 17470 ? 210 : 200], [35, 100]]) }; },
    fit: actor => { calls.push(["fit", actor.actorID]); return { shipTypeID: actor.shipTypeID, items: [{ typeID: 200, quantity: 1 }, { typeID: 201, quantity: 2 }] }; },
    recipe: (typeID, corporationID) => { calls.push(["recipe", typeID, corporationID]);
      return { productQuantityPerRun: 1, materials: [{ typeID: 34, quantityPerRun: typeID === 200 ? 100 : 10 }] }; },
    miningCapacity: flight => { calls.push(["miningCapacity", flight.flightID]); return 1000; },
  };
  return { deps, stations, calls };
}

// A budget that pauses at every row: due() always, and each checkpoint is a real event-loop turn.
function everyRowBudget(onPause = () => {}) {
  let pauses = 0;
  return {
    due: () => true,
    async checkpoint() { pauses += 1; onPause(pauses); await new Promise(resolve => setImmediate(resolve)); return true; },
    get pauses() { return pauses; },
  };
}

test("RED: mineralReserves' longest unbroken slice is one budget plus one pilot, through the pulse host", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const { deps } = fixture({ perFaction: PER_FACTION, clock });
  // Stands in for refreshMineralPolicy (livingEconomyRuntime.js), whose build is
  // buildPolicyAsync(state, deps, nowMs, workBudget); a tree without it builds in one call.
  const build = policy.buildPolicyAsync || (async (state, d, nowMs) => policy.buildPolicy(state, d, nowMs));
  const budget = createWorkBudget({ budgetMs: BUDGET_MS });
  await pulseHost(budget)("mineralReserves", () => mineralStage.run({
    port: { refreshMineralPolicy: (livingState, nowMs, workBudget) => build({}, { ...deps, livingState }, nowMs, workBudget) },
    livingState: deps.livingState, nowMs: NOW, workBudget: budget }));
  const { stages, yields, checkpoints } = budget.finish();
  assert.ok(clock.ms >= 9 * PER_FACTION * ACTOR_MS, `every pilot was walked (${clock.ms} ms of reads)`);
  // One pilot = one walk read, or one costed burst fit of two items (two reads).
  assert.ok(stages.mineralReserves.maximumSliceMs <= BUDGET_MS + 2 * ACTOR_MS,
    `mineralReserves held the thread ${stages.mineralReserves.maximumSliceMs} ms in one slice (parent: ~1,200 ms)`);
  assert.ok(yields >= clock.ms / (BUDGET_MS + 2 * ACTOR_MS) - 1, `yields ${yields}`);
  assert.ok(checkpoints <= yields + 2, `checkpoints ${checkpoints} vs yields ${yields}: due() gates them`);
});

test("one-shot and sliced builds end the same: policy, work counters and dependency calls in order", async () => {
  const one = fixture({ perFaction: 30 }), sliced = fixture({ perFaction: 30 });
  for (const f of [one, sliced]) {
    f.deps.balances.push({ factionID: 500001, stationID: 6000, typeID: 1230, available: 250 });
    f.deps.usage.rows.push({ factionID: 500001, stationID: 6000, typeID: 34, buckets: { 0: { used: 100, refined: 200 } } });
  }
  const state = () => ({
    reprocessingRuns: { r: { status: "pending", corporationID: 1000, stationID: 6000, oreTypeID: 1230, oreUnits: 100, outputs: [{ typeID: 34, quantity: 200 }] } },
    jobs: { j: { factionLogistics: true, status: "in_transit", factionID: 500002, destinationStationID: 6001, typeID: 35, quantity: 40 } },
    miningDeposits: { d: { status: "pending", corporationID: 1002, destinationStationID: 6002, ore: [{ typeID: 1230, quantity: 300 }] } },
  });
  const expected = policy.buildPolicy(state(), one.deps, NOW);
  const budget = everyRowBudget();
  const actual = await policy.buildPolicyAsync(state(), sliced.deps, NOW, budget);
  assert.ok(budget.pauses > 9 * 30, `the build paused at every row (${budget.pauses})`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  assert.deepEqual(sliced.calls, one.calls, "same dependency calls in the same order");
  assert.equal(actual.factions[2].minerals.find(m => m.typeID === 34).promised, 600, "the deposit is counted");
  assert.equal(actual.factions[1].minerals.find(m => m.typeID === 35).inbound, 40, "the freight job is counted");
});

test("the sync form never gives the event loop a turn; a budget without due() runs straight through", async () => {
  const { deps } = fixture();
  let turned = false;
  setImmediate(() => { turned = true; });
  const result = policy.buildPolicy({}, deps, NOW);
  assert.equal(turned, false);
  assert.equal(result.factions.length, 9);
  let checkpoints = 0;
  await policy.buildPolicyAsync({}, deps, NOW, { checkpoint: async () => { checkpoints++; } });
  assert.equal(checkpoints, 0);
});

test("whole swap: readers during the build see the previous policy with its mining plan", async () => {
  const { deps } = fixture();
  const previousMining = { shortages: [{ factionID: 500001 }] };
  const previous = { revision: policy.REVISION, capturedAtMs: 1, mining: previousMining };
  const state = { mineralReservePolicy: previous };
  let reads = 0;
  const check = () => {
    reads++;
    assert.equal(state.mineralReservePolicy, previous, "no half-built policy is visible");
    assert.equal(state.mineralReservePolicy.mining, previousMining, "never a policy without its mining plan");
  };
  const result = await policy.captureInto({
    getState: () => state, startState: state,
    build: s => policy.buildPolicyAsync(s, deps, NOW, everyRowBudget(check)),
    plan: async built => { check(); await new Promise(resolve => setImmediate(resolve)); check(); return { shortages: [], built: built.capturedAtMs }; },
  });
  assert.ok(reads > 100, `checked at every pause (${reads})`);
  assert.equal(result.swapped, true);
  assert.equal(state.mineralReservePolicy, result.policy);
  assert.equal(state.mineralReservePolicy.capturedAtMs, NOW);
  assert.deepEqual(state.mineralReservePolicy.mining, { shortages: [], built: NOW });
});

test("R14 MUST 2: a state replaced at a pause gets nothing from the old build; nor does a stale universe", async () => {
  const { deps } = fixture();
  const oldState = { mineralReservePolicy: null };
  const newPolicy = { revision: policy.REVISION, capturedAtMs: 5, mining: { shortages: [] } };
  const newState = { mineralReservePolicy: newPolicy };
  let current = oldState;
  const replaced = await policy.captureInto({
    getState: () => current, startState: oldState,
    build: s => policy.buildPolicyAsync(s, deps, NOW, everyRowBudget(n => { if (n === 3) current = newState; })),
    plan: () => ({ shortages: [] }),
  });
  assert.equal(replaced.swapped, false);
  assert.equal(replaced.policy, newPolicy, "the caller is told the live state's own policy");
  assert.equal(newState.mineralReservePolicy, newPolicy, "the new state keeps its own policy");
  assert.equal(oldState.mineralReservePolicy, null, "and the old one gets nothing either");

  const state = { mineralReservePolicy: null };
  const stale = await policy.captureInto({
    getState: () => state, startState: state, livingStateIsCurrent: () => false,
    build: s => policy.buildPolicyAsync(s, deps, NOW, everyRowBudget()),
    plan: () => ({ shortages: [] }),
  });
  assert.equal(stale.swapped, false);
  assert.equal(state.mineralReservePolicy, null, "a build from a universe the tick no longer hands in is dropped");
});

test("pilots removed, replaced and added mid-walk: no throw; the snapshot minus those, then exact next time", async () => {
  const { deps } = fixture({ perFaction: 30 });
  const actors = deps.livingState.actors;
  const removedKey = "500004:20", replacedKey = "500010:21";
  const snapshot = { ...actors };
  const result = await policy.buildPolicyAsync({}, deps, NOW, everyRowBudget(n => {
    if (n !== 1) return; // the first pause, before the first pilot
    delete actors[removedKey];
    actors[replacedKey] = { ...snapshot[replacedKey], corporationID: snapshot[replacedKey].corporationID, role: "escort" };
    actors["500001:new"] = { actorID: "500001:new", corporationID: 1000, homeStationID: 6000, shipTypeID: 200, role: "manufacturer" };
  }));
  const expectedActors = Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== removedKey && key !== replacedKey));
  const expected = policy.buildPolicy({}, { ...deps, livingState: { ...deps.livingState, actors: expectedActors } }, NOW);
  assert.equal(JSON.stringify(result), JSON.stringify(expected));
  assert.equal(result.work.actorRows, 9 * 30 - 2);
  const next = await policy.buildPolicyAsync({}, deps, NOW, everyRowBudget());
  assert.equal(JSON.stringify(next), JSON.stringify(policy.buildPolicy({}, deps, NOW)), "the next build reads the live pilots");
  assert.equal(next.work.actorRows, 9 * 30);
});

test("R14 MUST 1 (row 4b): ore moving from a deposit to a balance mid-walk is counted once, at one instant", async () => {
  const { deps } = fixture();
  const state = { miningDeposits: { d: { status: "pending", corporationID: 1000, destinationStationID: 6000,
    ore: [{ typeID: 1230, quantity: 300 }] } } };
  const before = policy.buildPolicy(structuredClone(state), { ...deps, balances: [] }, NOW);
  // The move happens at a pause inside the pilot walk: the deposit settles and the ore
  // lands in the dock's balance. The caller's balance snapshot was taken before the build.
  const balances = [];
  const during = await policy.buildPolicyAsync(state, { ...deps, balances }, NOW, everyRowBudget(n => {
    if (n !== 5) return;
    state.miningDeposits.d.status = "settled";
    balances.push({ factionID: 500001, stationID: 6000, typeID: 1230, available: 300 });
  }));
  const mineral = row => row.factions[0].minerals.find(m => m.typeID === 34);
  assert.equal(JSON.stringify(during), JSON.stringify(before), "the build sees the instant before the move");
  assert.equal(mineral(during).promised + mineral(during).orePotential, 600, "never in both, never in neither");
  const next = policy.buildPolicy(state, { ...deps, balances }, NOW);
  assert.equal(mineral(next).promised, 0, "next build: the deposit is settled");
  assert.equal(mineral(next).orePotential, 600, "next build: the ore is on the dock");
});

test("Part B: every pulse's stage slices are counted, and the slowest statePersist keeps its write's shape", async (t) => {
  const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
  const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
  const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));
  const quiet = { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} };
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false, livingEconomyDeltaPulseEnabled: false },
    log: quiet, marketDaemonClient: { call: async () => [] },
  });
  runtime._testing.setRuntimeStateForTest(stateStore.buildDefaultState(), NOW);
  assert.match(JSON.stringify(runtime.getStatus().pulseTiming), /"stageSlices":\{\}/, "telemetry carries the counters before the first pulse");
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const persistMs = [120, 60, 300];
  let pulseIndex = 0;
  // The stage bodies are not under test: known slices, and the real statePersist port calls.
  runtime._testing.getPulseRegistry().run = async ({ port, nowMs, runStage }) => {
    const ms = persistMs[pulseIndex++];
    await runStage("mineralReserves", async () => { clock.ms += 30; });
    await runStage("statePersist", async () => {
      clock.ms += ms;
      port.recordPulseSuccess(null, nowMs);
      port.persistState(nowMs);
    });
    return [];
  };
  let now = NOW;
  for (let i = 0; i < persistMs.length; i++) {
    const before = runtime.getStatus().pulseTiming.completedPulses;
    now += 3_600_000;
    runtime.tick({ flights: {}, actors: {} }, now);
    for (let wait = 0; wait < 2000 && runtime.getStatus().pulseTiming.completedPulses === before; wait++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(runtime.getStatus().pulseTiming.completedPulses, before + 1, `pulse ${i + 1} ran`);
  }
  const timing = runtime.getStatus().pulseTiming;
  assert.deepEqual(timing.stageSlices.statePersist, { pulses: 3, over100: 2, over250: 1, maxSliceMs: 300 });
  assert.deepEqual(timing.stageSlices.mineralReserves, { pulses: 3, over100: 0, over250: 0, maxSliceMs: 30 });
  assert.equal(timing.statePersistFullRewrites, 3, "every pulse's statePersist restates every row (recordPulseSuccess)");
  assert.equal(timing.statePersistWorst.sliceMs, 300);
  assert.equal(timing.statePersistWorst.wrote, true);
  assert.equal(timing.statePersistWorst.fullRewrite, true);
  assert.equal(typeof timing.statePersistWorst.totalWrites, "number");
  assert.equal(typeof timing.statePersistWorst.unchangedRows, "number");
  assert.equal(timing.statePersistWorst.atMs, now, "the pulse's own time");
  assert.match(JSON.stringify(timing), /"stageSlices":\{"mineralReserves"/);
});
