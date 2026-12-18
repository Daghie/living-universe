"use strict";

// T2 (b29 perf, 20 Nov 2026): the lowsec expedition pass is one host stage that
// held the game thread 115 ms (p50) / 212 ms (p95) per call at 10k pilots. It is
// cut by the host's slice budget now: at most the slice left per call, at least one
// flight with an operation, the rest in the next call with the same pass time.
// These rows prove the cut (no call above slice + one flight), that a cut pass
// does exactly what the whole pass did, and that the rest of the server changing
// flights between two calls cannot make it act on a flight that is gone.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createExpeditions } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");

const FLIGHT_MS = 5;

function fixture({ operations = 20, fillers = 200 } = {}) {
  const clock = { now: 0 };
  const calls = [];
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const add = flight => { state.flights[flight.flightID] = flight; };
  // Flights with no operation, between the busy ones, as in a real population.
  for (let i = 0; i < fillers; i++) add({ flightID: `filler_${String(i).padStart(4, "0")}`, family: "trader", phase: "docked" });
  for (let i = 0; i < operations; i++) {
    const flightID = `miner_${String(i).padStart(4, "0")}`;
    // Mixed branches: mining (not done), mining (done -> home), cancelled, idle and closed.
    const kind = i % 4;
    add({
      flightID, family: "miner", rung: 3, phase: "duty", currentSystemID: 3,
      // b30 item 1 gates off-grid work that is not due; on grid, the mine step still runs every pass (the cost cut here).
      materialized: kind === 0 || undefined,
      missionJourney: { ownerID: `op:${i}`, status: "arrived", destination: { systemID: 3, anchorID: 300 } },
      lowsecExpedition: {
        ownerID: `op:${i}`, pirate: true, status: kind === 3 ? "complete" : "mining", idle: kind === 3 || undefined,
        startedAtMs: 0, miningStartedAtMs: 0, workDurationMs: kind === 1 ? 1 : 60_000,
        cancelRequested: kind === 2 || undefined, escortFlightID: null,
        site: { systemID: 3, anchorID: 300, dutyAnchorID: 300 },
      },
    });
  }
  const dependencies = {
    state: () => state, world: {}, sliceClock: () => clock.now,
    plan: () => [1], site: () => null, supplied: () => true, holdUnits: () => 0, clearCargo() {},
    workDurationMs: () => 60_000, beginMining() {},
    mark(flight) { calls.push(`mark:${flight.flightID}`); },
    mine(flight, _site, now, done) {
      clock.now += FLIGHT_MS;
      calls.push(`mine:${flight.flightID}:${now}:${Boolean(done)}`);
      return done === true;
    },
    journeys: {
      returnHome(flightID, ownerID, now) { calls.push(`home:${flightID}:${ownerID}:${now}`); return { success: true }; },
      divert() { return { success: true }; }, assign() { return { success: true }; },
    },
  };
  const expeditions = createExpeditions(dependencies);
  return { clock, calls, state, expeditions };
}

// Drives one pass the way the host does on a sliced pass; returns each call's cost.
function sliced(f, nowMs, budgetMs) {
  const costs = [];
  for (let guard = 0; guard < 10_000; guard++) {
    const startedAt = f.clock.now;
    const more = f.expeditions.tick(nowMs, budgetMs);
    costs.push(f.clock.now - startedAt);
    if (more !== true) return costs;
  }
  throw new Error("the pass never finished");
}

test("a sliced expedition pass never holds one call above the slice plus one flight", () => {
  const f = fixture();
  const costs = sliced(f, 1_000, 10);
  // 20 operations x 5 ms = 100 ms of work in the pass.
  assert.equal(costs.reduce((sum, ms) => sum + ms, 0), 75, "15 open operations reach the miner (5 idle ones are closed)");
  assert.ok(costs.length > 1, `the pass was cut (calls: ${costs.length})`);
  assert.ok(Math.max(...costs) <= 10 + FLIGHT_MS, `largest call ${Math.max(...costs)} ms`);
});

test("without a budget the whole pass is one call, as before", () => {
  const f = fixture();
  assert.equal(f.expeditions.tick(1_000), false);
  assert.equal(f.expeditions.tickPending(), false);
  assert.equal(f.clock.now, 75);
});

test("a pass cut after every flight does exactly what the whole pass does", () => {
  const whole = fixture(), cut = fixture();
  whole.expeditions.tick(1_000);
  const costs = sliced(cut, 1_000, 0);
  assert.equal(costs.length, 20, "budget 0 still visits one flight with an operation per call");
  assert.deepEqual(cut.calls, whole.calls);
  assert.deepEqual(JSON.parse(JSON.stringify(cut.state)), JSON.parse(JSON.stringify(whole.state)));
  // A second pass on the result matches too.
  whole.expeditions.tick(2_000); sliced(cut, 2_000, 0);
  assert.deepEqual(cut.calls, whole.calls);
  assert.deepEqual(JSON.parse(JSON.stringify(cut.state)), JSON.parse(JSON.stringify(whole.state)));
});

test("a flight removed between two calls of a pass is not visited", () => {
  const f = fixture();
  assert.equal(f.expeditions.tick(1_000, 0), true);
  const visited = new Set(f.calls.map(row => row.split(":")[1]));
  const later = Object.keys(f.state.flights).filter(id => id.startsWith("miner_") && !visited.has(id))[0];
  delete f.state.flights[later];
  sliced(f, 1_000, 0);
  assert.equal(f.calls.some(row => row.split(":")[1] === later), false);
});

test("a replaced flight in the gap is left to the next pass, not acted on through the old object", () => {
  const f = fixture();
  assert.equal(f.expeditions.tick(1_000, 0), true);
  const visited = new Set(f.calls.map(row => row.split(":")[1]));
  const later = Object.keys(f.state.flights).filter(id => id.startsWith("miner_") && !visited.has(id))[0];
  const replacement = { ...f.state.flights[later], lowsecExpedition: { ...f.state.flights[later].lowsecExpedition } };
  f.state.flights[later] = replacement;
  sliced(f, 1_000, 0);
  assert.equal(f.calls.some(row => row.split(":")[1] === later), false);
});

test("a replaced population or a new pass time ends the open job and starts the pass whole", () => {
  const f = fixture();
  assert.equal(f.expeditions.tick(1_000, 0), true);
  f.state.flights = { ...f.state.flights };
  f.calls.length = 0;
  f.expeditions.tick(1_000);
  assert.equal(f.calls.filter(row => row.startsWith("mine:")).length, 15, "every open operation visited again");

  const g = fixture();
  assert.equal(g.expeditions.tick(1_000, 0), true);
  g.calls.length = 0;
  g.expeditions.tick(2_000);
  assert.equal(g.calls.filter(row => row.startsWith("mine:")).length, 15);
  assert.ok(g.calls.every(row => !row.startsWith("mine:") || row.split(":")[2] === "2000"));
});
