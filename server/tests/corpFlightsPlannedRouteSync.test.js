"use strict";

// Rally batch 2b r3 (Opus C2b): corpFlights.plannedTiming mirrors assign's routeID sync. A mover that only carries
// mover.corpRoute (routeID empty) is priced from that route; the journey engine reads mover.routeID.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "hauler", hullTypeID: 648 };

function fixture() {
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const seen = [];
  const froms = [];
  const journeys = {
    // priced only when the mover names its route (what the real journey needs to read d.getRoute(mover.routeID))
    plannedTiming(mover, _destination, from) { seen.push(mover.routeID); froms.push(from); return mover.routeID ? { jumps: 1, etaMs: 60000 } : null; },
    tick(runtime, mover) { mover.nextTransitionAtMs = 0; return false; },
  };
  const flights = createCorpFlights({
    ownerPorts: {}, createTravel: () => ({ journeys }),
    getMember: (id) => (Number(id) === MEMBER.characterID ? MEMBER : null),
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: { actorOf: () => corpActorShape(MEMBER), fittedShipOf: (member) => ({ shipTypeID: member.hullTypeID, modules: [], skills: null }) },
    now: () => 1765000000000,
  });
  return { flights, seen, froms };
}

test("C2b: a mover with only corpRoute is priced from that route (routeID synced before the journey reads it)", () => {
  const { flights, seen } = fixture();
  flights.ensure(MEMBER);
  const mover = flights.get(MEMBER.characterID);
  mover.routeID = "";
  mover.corpRoute = { routeID: "corp-route-1" };
  const timing = flights.plannedTiming(MEMBER.characterID, { systemID: 30000144, anchorID: 1 });
  assert.deepEqual(timing, { jumps: 1, etaMs: 60000 });
  assert.deepEqual(seen, ["corp-route-1"]);
  assert.equal(mover.routeID, "corp-route-1");
});

test("C2b: a mover with neither route nor corpRoute is left alone (the journey answers null, nothing invented)", () => {
  const { flights } = fixture();
  flights.ensure(MEMBER);
  const mover = flights.get(MEMBER.characterID);
  mover.routeID = "";
  assert.equal(flights.plannedTiming(MEMBER.characterID, { systemID: 30000144, anchorID: 1 }), null);
  assert.equal(mover.routeID, "");
});

test("Join R2: corpFlights.plannedTiming hands the from-berth to the journey engine (the rally ETA while on the home leg)", () => {
  const { flights, froms } = fixture();
  flights.ensure(MEMBER);
  const mover = flights.get(MEMBER.characterID);
  mover.routeID = "r1";
  const from = { fromSystemID: 30000142, fromStationID: 60003760 };
  flights.plannedTiming(MEMBER.characterID, { systemID: 30000144, anchorID: 1 }, from);
  assert.deepEqual(froms, [from]);
});
