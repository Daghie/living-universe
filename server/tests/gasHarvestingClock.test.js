"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createGasHarvestingRuntime } = require("../src/_secondary/gasHarvestingRuntime");

function fixture() {
  const flight = { flightID: "f", materialized: false,
    gasExpedition: { ownerID: "task", status: "mining", miningStartedAtMs: 1000,
      requestedUnits: 10, gasMiningCursor: { miner: 2000 }, gasMiningCycleOrigin: { miner: 1500 } },
    missionJourney: { status: "arrived", revision: 1 } };
  const state = { createdAtMs: 1, actors: {}, flights: { f: flight } };
  let ports, durable = true, writes = 0, held = false;
  createGasHarvestingRuntime({ state: () => state, sites: { bindNpcCustody() {} },
    createEligibility: () => ({}), createExpeditions: input => (ports = input, {}),
    holds: () => [], held: () => held, mark() {}, beginMining() {}, workDurationMs: () => 30000,
    checkpoint() { writes++; return durable; } });
  ports.beginMining(flight, {}, 1000);
  return { flight, ports, get writes() { return writes; }, durable: value => { durable = value; },
    held: value => { held = value; } };
}

test("crew fallback travel yields nothing and starts fresh work only at the source arrival", () => {
  const f = fixture(), op = f.flight.gasExpedition;
  f.flight.missionJourney = { status: "outbound", revision: 3 };
  assert.equal(f.ports.mine(f.flight, {}, 3601000, true), false);
  assert.equal(op.miningStartedAtMs, 1000); assert.equal(f.writes, 0);
  f.flight.missionJourney.status = "arrived";
  assert.equal(f.ports.mine(f.flight, {}, 3602000, true), false);
  assert.equal(op.miningStartedAtMs, 3602000); assert.deepEqual(op.gasMiningCursor, {});
  assert.deepEqual(op.gasMiningCycleOrigin, {}); assert.equal(f.writes, 1);
  assert.equal(op.pendingMiningClockReset, undefined);
});

test("a stopped work-clock checkpoint retries its frozen arrival without harvesting or moving the origin", () => {
  const f = fixture(), op = f.flight.gasExpedition;
  f.flight.missionJourney.revision = 3; f.durable(false);
  assert.equal(f.ports.mine(f.flight, {}, 3601000, true), false);
  assert.equal(op.pendingMiningClockReset, true); assert.equal(op.miningStartedAtMs, 3601000);
  f.durable(true);
  assert.equal(f.ports.mine(f.flight, {}, 3602000, true), false);
  assert.equal(op.pendingMiningClockReset, undefined); assert.equal(op.miningStartedAtMs, 3601000);
  assert.equal(f.writes, 2);
});

test("a saved task hold cannot bank off-grid cycles for immediate harvest when its hour ends", () => {
  const f = fixture(), op = f.flight.gasExpedition;
  assert.equal(f.ports.isTaskHeld("gas:task"), false, "admission has no existing flight yet");
  f.held(true); assert.equal(f.ports.isTaskHeld("gas:task"), true);
  assert.equal(f.ports.isTaskHeld("gas:task", f.flight, 2000), true);
  const saved = JSON.parse(JSON.stringify(op));
  assert.equal(saved.miningTaskPausedAtMs, 2000);
  f.held(false); f.flight.gasExpedition = saved;
  assert.equal(f.ports.isTaskHeld("gas:task", f.flight, 3602000), false);
  assert.equal(f.ports.mine(f.flight, {}, 3602000, true), false);
  assert.equal(saved.miningStartedAtMs, 3602000); assert.deepEqual(saved.gasMiningCursor, {});
  assert.equal(saved.miningTaskPausedAtMs, undefined); assert.equal(f.writes, 1);
});

test("#371 the gas runtime hands its logger to the trip owner (trip outcome lines)", () => {
  const log = { info() {}, warn() {} };
  let ports;
  createGasHarvestingRuntime({ state: () => ({ flights: {} }), sites: { bindNpcCustody() {} },
    createEligibility: () => ({}), createExpeditions: input => (ports = input, {}),
    holds: () => [], held: () => false, mark() {}, beginMining() {}, workDurationMs: () => 30000,
    checkpoint: () => true, log });
  assert.equal(ports.log, log);
});
