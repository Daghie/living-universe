"use strict";

require("./helpers/testEnv")();

// Rally batch 1 follow-up R4 (AUDIT B1 / Opus F1): a flight claim whose op is closed (same nextSerial rule as the op's
// own check) is cleared when the miner / haul readers meet it - the miner flies home at its window end, a haul is
// planned - not only at the member's next rally. A claim of an OPEN op, or one nobody can vouch for, stays held.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");

const T0 = 1_800_000_000_000;
const CORP = 98000001;
const MEMBER = 2_129_000_114;
const HOME_SYSTEM = 30_000_142;
const DUTY_SYSTEM = 30_000_146;
const HOME_STATION = 60_003_760;
const DUTY_STATION = 60_003_761;

function build(state) {
  const calls = { assign: [], returnHome: [], clearOp: [] };
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, corpID: CORP, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false, entityIDs: [],
    currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "", opID: `${CORP}-7` };
  const flights = {
    get: (id) => (Number(id) === MEMBER ? mover : null),
    assign(characterID, spec, at) { calls.assign.push({ characterID, spec, at }); mover.phase = "mission_waiting"; mover.missionJourney = { ownerID: spec.ownerID }; return { success: true }; },
    returnHome(characterID, ownerID, at) { calls.returnHome.push({ characterID, ownerID, at }); return { success: true }; },
    clearOp(characterID) { calls.clearOp.push(characterID); mover.opID = null; return { success: true }; },
    setMember: () => ({ success: true }),
    registerRole: (role, handlers) => handlers,
    timing: () => ({ etaMs: 10 * 60 * 1000, jumps: 2 }),
  };
  const asked = [];
  const composition = createCorpFlightComposition({
    flights,
    routes: createCorpRouteBook({ getShortestPath: (a, b) => [a, b], gateBetween: (a, b) => ({ sourceGateID: 1, destinationGateID: 2 }), now: () => T0 }),
    store: { getMember: (id) => (Number(id) === MEMBER ? { characterID: MEMBER, corporationID: CORP, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, careerRole: "hauler" } : null) },
    ops: () => ({ claimState: (corporationID, opID) => { asked.push([corporationID, opID]); return state; } }),
    now: () => T0, log: null,
  });
  return { composition, mover, calls, asked };
}

const trip = { characterID: MEMBER, kind: "courier", fromSystemID: HOME_SYSTEM, fromStationID: HOME_STATION,
  toSystemID: DUTY_SYSTEM, toStationID: DUTY_STATION, at: T0 };

test("R4 a miner whose op claim is stale flies home at its window end (claim cleared)", () => {
  const { composition, mover, calls, asked } = build("stale");
  mover.phase = "mission_waiting"; mover.missionJourney = { ownerID: "x", status: "outbound" };
  composition.miner().endWindow(MEMBER, T0);
  assert.deepEqual(calls.clearOp, [MEMBER], "the stale claim was cleared");
  assert.equal(calls.returnHome.length, 1, "the miner flew home");
  assert.deepEqual(asked[0], [CORP, `${CORP}-7`], "judged with its own corp and the holder op");
});

test("R4 a miner held by an OPEN op's claim is left on the rally: nothing cleared, nobody sent home", () => {
  const { composition, mover, calls } = build("open");
  mover.phase = "mission_waiting"; mover.missionJourney = { ownerID: "x", status: "outbound" };
  composition.miner().endWindow(MEMBER, T0);
  assert.equal(calls.clearOp.length, 0);
  assert.equal(calls.returnHome.length, 0);
  assert.equal(mover.opID, `${CORP}-7`);
});

test("R4 a claim nobody can vouch for (unknown) stays held too", () => {
  const { composition, mover, calls } = build("unknown");
  mover.phase = "mission_waiting"; mover.missionJourney = { ownerID: "x", status: "outbound" };
  composition.miner().endWindow(MEMBER, T0);
  assert.equal(calls.clearOp.length, 0);
  assert.equal(calls.returnHome.length, 0);
});

test("R4 a hauler with a stale claim is planned a haul; with an OPEN claim it is refused and keeps the claim", () => {
  const stale = build("stale");
  const planned = stale.composition.planTrip(trip);
  assert.equal(planned.errorMsg, undefined, planned.errorMsg);
  assert.equal(stale.calls.assign.length, 1, "the haul flight was ordered");
  assert.deepEqual(stale.calls.clearOp, [MEMBER]);
  const open = build("open");
  const refused = open.composition.planTrip(trip);
  assert.equal(refused.errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(open.calls.assign.length, 0);
  assert.equal(open.calls.clearOp.length, 0);
});
