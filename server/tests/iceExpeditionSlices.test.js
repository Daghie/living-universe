"use strict";

// T2 item A2 (b29 perf, 20 Nov 2026): the known-space ice expedition pass is one
// host stage that held the game thread 129 ms (p95) / 628 ms (max) per call at
// 15k pilots (S15k S0, 7e8d88ede). It is cut by the host's slice budget now, like
// the lowsec pass (lowsecExpeditionSlices.test.js): at most the slice left per
// call, at least one flight with an operation, the rest in the next call with the
// same pass time. The pass body is unchanged; these rows drive it through its
// first dependency (resumeMining), which every flight with an operation reaches.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createKnownSpaceIceExpeditions } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");

const FLIGHT_MS = 5;

function fixture({ operations = 20, fillers = 200 } = {}) {
  const clock = { now: 0 };
  const calls = [];
  const state = { flights: {} };
  for (let i = 0; i < fillers; i++) {
    const flightID = `filler_${String(i).padStart(4, "0")}`;
    state.flights[flightID] = { flightID, family: "trader", phase: "docked" };
  }
  for (let i = 0; i < operations; i++) {
    const flightID = `ice_${String(i).padStart(4, "0")}`;
    state.flights[flightID] = { flightID, family: "miner", phase: "duty", visits: 0,
      knownSpaceIceExpedition: { ownerID: `ice:${i}`, status: "mining" } };
  }
  const service = createKnownSpaceIceExpeditions({
    state: () => state, enabled: () => true, sliceClock: () => clock.now,
    beltDispatch: { withPass: run => run() },
    // Discovery is built with the service; this pass never plans, so empty answers do.
    candidateSystems: () => [], listFleets: () => [], rankSystem: () => ({ success: false }),
    ensureSystem: () => ({ success: true }), listFields: () => [], rankField: () => ({ success: false }),
    // The first call of the pass body for a flight with an operation; true = done with it.
    resumeMining(flight, now) {
      clock.now += FLIGHT_MS;
      flight.visits += 1;
      calls.push(`${flight.flightID}:${now}`);
      return true;
    },
  });
  return { clock, calls, state, service };
}

function sliced(f, nowMs, budgetMs) {
  const costs = [];
  for (let guard = 0; guard < 10_000; guard++) {
    const at = f.clock.now;
    const more = f.service.tick(nowMs, budgetMs);
    costs.push(f.clock.now - at);
    if (more !== true) return costs;
  }
  throw new Error("the pass never finished");
}

test("a sliced ice pass never holds one call above the slice plus one flight", () => {
  const f = fixture();
  const costs = sliced(f, 1_000, 10);
  assert.equal(costs.reduce((sum, ms) => sum + ms, 0), 100);
  assert.ok(costs.length > 1, `the pass was cut (calls: ${costs.length})`);
  assert.ok(Math.max(...costs) <= 10 + FLIGHT_MS, `largest call ${Math.max(...costs)} ms`);
});

test("without a budget the whole ice pass is one call, as before", () => {
  const f = fixture();
  assert.equal(f.service.tick(1_000), false);
  assert.equal(f.service.tickPending(), false);
  assert.equal(f.clock.now, 100);
});

test("an ice pass cut after every flight does exactly what the whole pass does", () => {
  const whole = fixture(), cut = fixture();
  whole.service.tick(1_000);
  assert.equal(sliced(cut, 1_000, 0).length, 20);
  assert.deepEqual(cut.calls, whole.calls);
  assert.deepEqual(JSON.parse(JSON.stringify(cut.state)), JSON.parse(JSON.stringify(whole.state)));
});

test("a removed or replaced ice flight in the gap is not visited by the open pass", () => {
  const f = fixture();
  assert.equal(f.service.tick(1_000, 0), true);
  delete f.state.flights.ice_0005;
  f.state.flights.ice_0006 = { ...f.state.flights.ice_0006 };
  sliced(f, 1_000, 0);
  assert.equal(f.calls.some(row => row.startsWith("ice_0005:")), false);
  assert.equal(f.calls.some(row => row.startsWith("ice_0006:")), false);
  assert.equal(f.calls.length, 18);
});

test("a replaced population or a new pass time starts the ice pass whole", () => {
  const f = fixture();
  assert.equal(f.service.tick(1_000, 0), true);
  f.state.flights = { ...f.state.flights };
  f.calls.length = 0;
  f.service.tick(1_000);
  assert.equal(f.calls.length, 20);
  const g = fixture();
  assert.equal(g.service.tick(1_000, 0), true);
  g.calls.length = 0;
  g.service.tick(2_000);
  assert.equal(g.calls.length, 20);
  assert.ok(g.calls.every(row => row.endsWith(":2000")));
});
