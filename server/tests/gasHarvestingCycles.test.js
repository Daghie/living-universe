"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createGasHarvestingCycles } = require("../src/_secondary/gasHarvestingCycles");
const { createGasHarvestingCargo } = require("../src/_secondary/gasHarvestingCargo");
const { createExtraction } = require("../src/_secondary/gasSiteExtraction");
const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");

// Real cycle arithmetic and the real source/cargo journals; only fit numbers
// and persistence are injected. This keeps limit/waste tests independent of SDE.
function fixture({ quantity = 10000, wanted = 10000, capacity = 10000, waste = 0, miners = 1 } = {}) {
  const actors = Array.from({ length: miners }, (_, i) => ({ actorID: `a${i}`, flightID: "f", role: "miner",
    stockReservationID: `fit${i}`, stockGeneration: 1, hold: [] }));
  actors.push({ actorID: "support", role: "mining_support", hold: [] });
  const flight = { flightID: "f", gasExpedition: { ownerID: "task", instanceID: 10, typeID: 20,
    systemID: 30, requestedUnits: wanted, status: "mining", miningStartedAtMs: 1000 } };
  const state = { createdAtMs: 1, actors: Object.fromEntries(actors.map(a => [a.actorID, a])), flights: { f: flight } };
  let site = { instanceID: 10, spawnState: { miningRockRemainingByID: { 40: quantity } } };
  let durable = structuredClone(state), fail = false, cyclesRun = 0, transfers = 0;
  const holdUnits = () => actors.flatMap(a => a.hold).reduce((sum, row) => sum + row.quantity, 0);
  const cargo = createGasHarvestingCargo({ state: () => state, hold: a => a.hold,
    setHold: (a, rows) => { a.hold = structuredClone(rows); }, gas: () => ({ name: "Gas", volume: 1 }), mark() {}, markFlight() {},
    checkpoint() { if (fail) return false; durable = structuredClone(state); return true; } });
  const source = createExtraction({ read: () => structuredClone(site),
    source: () => ({ typeID: 20, remainingQuantity: site.spawnState.miningRockRemainingByID[40] }),
    save(_id, patch) { Object.assign(site.spawnState, structuredClone(patch)); }, grant: cargo.grant, retire: cargo.retire });
  const offGrid = createMiningOffGridCycleService({ buildMiningModuleSnapshot: ({ moduleItem }) => ({
    moduleID: moduleItem.itemID, family: "gas", durationMs: 30000, miningAmountM3: 10,
    wasteVolumeMultiplier: waste, wasteProbability: 100, critChance: 0, critQuantityMultiplier: 0 }) });
  const service = createGasHarvestingCycles({ state: () => state, actors: () => actors, hold: a => a.hold,
    holdUnits, capacity: () => capacity, fit: () => ({ shipTypeID: 1, modules: [{ typeID: 2, quantity: 1 }] }),
    sites: { recover: source.recover, transfer(input) { transfers++; return source.transfer(input); },
      findGasSites: () => [{ instanceID: 10, clouds: [{ cloudID: 40, typeID: 20, unitVolumeM3: 1,
        remainingQuantity: site.spawnState.miningRockRemainingByID[40] }] }] },
    offGrid: { mineOffGrid(input) { const result = offGrid.mineOffGrid({ ...input, random: () => 0, randomInt: () => 0 });
      cyclesRun += result.cyclesRun; return result; } } });
  return { service, state, flight, actors, holdUnits, get remaining() { return site.spawnState.miningRockRemainingByID[40]; },
    get cyclesRun() { return cyclesRun; }, get transfers() { return transfers; }, fail: value => { fail = value; },
    restore() { for (const a of actors) {
      const saved = structuredClone(durable.actors[a.actorID]);
      for (const key of Object.keys(a)) delete a[key];
      Object.assign(a, saved);
    }
      flight.gasExpedition = structuredClone(durable.flights.f.gasExpedition); } };
}

test("gas cycles keep fractional elapsed time and never credit an already checkpointed interval", () => {
  const f = fixture();
  f.service.mine(f.flight, 30000, 120000); assert.equal(f.cyclesRun, 0);
  f.service.mine(f.flight, 31000, 120000); assert.equal(f.holdUnits(), 10);
  f.service.mine(f.flight, 60000, 120000); assert.equal(f.holdUnits(), 10);
  f.service.mine(f.flight, 61000, 120000); assert.equal(f.holdUnits(), 20);
  f.restore(); f.service.mine(f.flight, 61000, 120000);
  assert.equal(f.holdUnits(), 20); assert.equal(f.transfers, 2); assert.equal(f.remaining, 9980);
});
test("gas waste leaves the finite source without entering cargo or station demand", () => {
  const f = fixture({ waste: 0.5 }); f.service.mine(f.flight, 31000, 120000);
  assert.equal(f.holdUnits(), 10); assert.equal(f.remaining, 9985);
  assert.equal(10000 - f.remaining, f.holdUnits() + 5);
});
test("a replacement starts a full new cycle after rejoining, without crediting its absent interval", () => {
  const f = fixture();
  f.flight.gasExpedition.gasMiningCursor = { a0: 45000 };
  f.flight.gasExpedition.gasMiningCycleOrigin = { a0: 45000 };
  f.service.mine(f.flight, 75000, 120000);
  assert.equal(f.holdUnits(), 0); assert.equal(f.remaining, 10000);
  f.service.mine(f.flight, 76000, 120000);
  assert.equal(f.holdUnits(), 10); assert.equal(f.remaining, 9990);
  assert.equal(f.flight.gasExpedition.gasMiningCursor.a0, 75000);
});
test("finite clouds, actual holds and the whole-wing requested quantity independently clamp yield", () => {
  for (const [options, expected] of [[{ quantity: 3 }, 3], [{ capacity: 4 }, 4], [{ wanted: 7, miners: 2 }, 7]]) {
    const f = fixture(options); f.service.mine(f.flight, 61000, 120000);
    assert.equal(f.holdUnits(), expected); assert.ok(f.remaining >= 0);
    assert.equal(f.actors.at(-1).hold.length, 0, "support ships do not fabricate gas yield");
  }
  const unknown = fixture({ capacity: 0 });
  assert.equal(unknown.service.mine(unknown.flight, 31000, 120000), false);
  assert.equal(unknown.flight.gasExpedition.lastError, "GAS_HOLD_CAPACITY_UNKNOWN");
  assert.equal(unknown.holdUnits(), 0); assert.equal(unknown.remaining, 10000);
});
test("a long saved interval runs at most 64 fitted cycles per pilot and replay adds none", () => {
  const f = fixture(); f.service.mine(f.flight, 3601000, 3600000);
  assert.equal(f.cyclesRun, 64); assert.equal(f.holdUnits(), 640);
  f.restore(); f.service.mine(f.flight, 3601000, 3600000);
  assert.equal(f.cyclesRun, 64); assert.equal(f.remaining, 9360);
});
test("an interrupted cargo checkpoint replays the frozen cursor and source once", () => {
  const f = fixture(); f.fail(true);
  assert.equal(f.service.mine(f.flight, 31000, 120000), false);
  f.restore(); f.fail(false);
  f.service.mine(f.flight, 31000, 120000);
  assert.equal(f.holdUnits(), 10); assert.equal(f.remaining, 9990);
  assert.equal(f.transfers, 1);
  assert.equal(f.flight.gasExpedition.gasMiningCursor.a0, 30000);
});
