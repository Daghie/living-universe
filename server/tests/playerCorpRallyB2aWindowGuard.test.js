"use strict";

// Rally batch 2a, G11 (audit 15 Dec): a flight an op has claimed (mover.opID) refuses a NEW work window - the
// duty start (combat/explorer/salvage) and the miner beginWindow - so a window can never be double booked on an
// op-held pilot. RED on an earlier dev build: neither checks mover.opID (only the sim hold protected).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpMinerFlights } = require("../src/_secondary/playerCorporations/playerCorpFlightMiner");
const { createCorpCombatFlights } = require("../src/_secondary/playerCorporations/playerCorpCombatFlights");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const CHAR = 140000005;
const MEMBER = { characterID: CHAR, corporationID: 98000001, allianceID: 0, homeSystemID: 30000142, homeStationID: 60003760, careerRole: "combat" };
const T0 = 1_765_000_000_000;

test("G11 miner beginWindow refuses an op-claimed flight and assigns nothing", () => {
  const assigned = [];
  const mover = { characterID: CHAR, flightID: `corp:${CHAR}`, opID: "98000001-13", phase: "docked", homeSystemID: 30000142, homeStationID: 60003760 };
  const flights = {
    get: () => mover,
    assign: (...args) => { assigned.push(args); return { success: true }; },
    timing: () => ({ etaMs: 1000 }),
  };
  const miner = createCorpMinerFlights({ flights, routes: null, log: null, now: () => T0 });
  const result = miner.beginWindow({ member: MEMBER, intent: { planned: { activity: "mining", systemID: 30000144, beltID: 40000001 } }, at: T0 });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(assigned.length, 0, "no journey was assigned");
});

test("G11 miner beginWindow still works for an unclaimed flight (guard is not vacuous the other way)", () => {
  const assigned = [];
  const mover = { characterID: CHAR, flightID: `corp:${CHAR}`, opID: null, phase: "docked", homeSystemID: 30000142, homeStationID: 60003760 };
  const flights = { get: () => mover, assign: (...args) => { assigned.push(args); return { success: true }; }, timing: () => ({ etaMs: 1000 }) };
  const miner = createCorpMinerFlights({ flights, routes: null, log: null, now: () => T0 });
  const result = miner.beginWindow({ member: MEMBER, intent: { planned: { activity: "mining", systemID: 30000144, beltID: 40000001 } }, at: T0 });
  assert.equal(result.success, true);
  assert.equal(assigned.length, 1);
});

function realFlights() {
  const byFlightID = new Map();
  const journeys = {
    assigned: [],
    assign(flightID, request, at) { this.assigned.push({ flightID, request, at }); return { success: true }; },
    returnHome() { return { success: true }; },
    divert() { return { success: true }; },
    tick() { return true; },
  };
  const rows = new Map([[CHAR, { characterID: CHAR, serial: 3, flight: null }]]);
  const flights = createCorpFlights({
    createTravel: () => ({ journeys }),
    getMember: () => MEMBER,
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: { actorOf: () => corpActorShape(MEMBER) },
    now: () => T0,
  });
  return { flights, journeys };
}

test("G11 duty start (combat) refuses an op-claimed flight and assigns nothing", () => {
  const { flights, journeys } = realFlights();
  const duty = createCorpCombatFlights({ flights });
  duty.register();
  const mover = flights.ensure(MEMBER, T0);
  assert.ok(mover);
  const claimed = flights.claimOp(CHAR, "98000001-13");
  assert.notEqual(claimed && claimed.success, false);
  const result = duty.start({ member: MEMBER, row: { serial: 3 }, windowStartMs: T0, windowEndMs: T0 + 1_200_000, systemID: 31000001, at: T0 });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(journeys.assigned.length, 0);
});

test("G11 duty start works once the claim is cleared", () => {
  const { flights, journeys } = realFlights();
  const duty = createCorpCombatFlights({ flights });
  duty.register();
  flights.ensure(MEMBER, T0);
  flights.claimOp(CHAR, "98000001-13");
  flights.clearOp(CHAR);
  const result = duty.start({ member: MEMBER, row: { serial: 3 }, windowStartMs: T0, windowEndMs: T0 + 1_200_000, systemID: 31000001, at: T0 });
  assert.equal(result.success, true, result.errorMsg);
  assert.equal(journeys.assigned.length, 1);
});
