"use strict";

// Item 87 lane B, phase P2 (owner Q4/Q7, design §3/§11): combat, explorer and
// salvage pilots fly a real window: to an empty deep-space point in their
// work system, hold for the window, fly home. No fight, no site entity.
//
// Runs against lane A's FROZEN createCorpFlights(deps) (corp:<id>, family
// corp_work, the corp port set and the one saveFlight writer). Only the
// journey engine behind createTravel is a stand-in: it records assign /
// returnHome and arrives a leg after its clock, as the real engine does
// (status "arrived", stage "holding").
//
// RED on an earlier dev build: playerCorpDutyFlights.js does not exist (and the
// lane A foundation does not exist there either).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
const { createCorpCombatFlights } = require("../src/_secondary/playerCorporations/playerCorpCombatFlights");
const { createCorpExploreFlights } = require("../src/_secondary/playerCorporations/playerCorpExploreFlights");
const { createCorpSalvageFlights } = require("../src/_secondary/playerCorporations/playerCorpSalvageFlights");
const { deepSpaceDestination } = require("../src/_secondary/playerCorporations/playerCorpDutyFlights");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "combat" };
const WINDOW_START = 1_765_000_000_000;
const WINDOW_END = WINDOW_START + 20 * 60 * 1000;

// The real createCorpFlights over a stand-in journey engine and an in-memory
// sim-row store (the row exists for every active member, as on a real server).
function realFlights(members = [MEMBER], rows = new Map()) {
  const byFlightID = new Map();
  const journeys = {
    assigned: [], returned: [],
    assign(flightID, request, at) {
      this.assigned.push({ flightID, request, at });
      const mover = byFlightID.get(String(flightID));
      if (!mover) return { success: false, errorMsg: "JOURNEY_NO_FLIGHT" };
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind, status: "outbound",
        stage: "waiting", destination: request.destination, pending: null };
      mover.phase = "mission_waiting";
      mover.nextTransitionAtMs = Number(at) + 5000;
      return { success: true };
    },
    returnHome(flightID, ownerID, at) {
      this.returned.push({ flightID, ownerID, at });
      const mover = byFlightID.get(String(flightID));
      if (mover && mover.missionJourney) {
        mover.missionJourney.status = "returning";
        mover.missionJourney.pending = { returning: true };
        mover.nextTransitionAtMs = Number(at) + 5000;
      }
      return { success: true };
    },
    divert() { return { success: true }; },
    // One due outbound leg arrives (the real engine holds an arrived journey
    // and re-arms every 60 s); stayOutbound keeps it flying for the test.
    tick(runtime, mover, at) {
      if (mover.stayOutbound) { mover.nextTransitionAtMs = Number(at) + 60000; return true; }
      if (mover.missionJourney && mover.missionJourney.status === "outbound") {
        mover.missionJourney.status = "arrived";
        mover.missionJourney.stage = "holding";
        mover.phase = "mission_holding";
        mover.nextTransitionAtMs = Number(at) + 60000;
      }
      return true;
    },
  };
  const flights = createCorpFlights({
    createTravel: () => ({ journeys }),
    getMember: (id) => {
      const found = members.find((entry) => Number(entry.characterID) === Number(id));
      return found || null;
    },
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: { actorOf: (flight) => corpActorShape(
      members.find((entry) => Number(entry.characterID) === Number(flight && flight.characterID)) || MEMBER) },
    now: () => WINDOW_START,
  });
  for (const member of members) {
    if (!rows.has(Number(member.characterID))) rows.set(Number(member.characterID), { characterID: member.characterID, serial: 3, flight: null });
  }
  const ensure = flights.ensure;
  flights.ensure = (member, at) => {
    const mover = ensure(member, at);
    if (mover) byFlightID.set(String(mover.flightID), mover);
    return mover;
  };
  return { flights, journeys, rows, byFlightID };
}

function startRole(factory, member, systemID) {
  const world = realFlights([member]);
  const module = factory({ flights: world.flights });
  module.register();
  const result = module.start({ member, row: { serial: 3 }, windowStartMs: WINDOW_START,
    windowEndMs: WINDOW_END, systemID, activity: undefined, at: WINDOW_START });
  return { ...world, module, result };
}

test("P2 combat: the flight goes to the work system's deep-space point, not a site", () => {
  const { result, journeys, rows } = startRole(createCorpCombatFlights, MEMBER, 31000001);
  assert.equal(result.success, true, result.errorMsg);
  assert.equal(result.intent.activity, "ratting");
  assert.equal(result.intent.systemID, 31000001, "the intent books the work system");
  assert.equal(journeys.assigned.length, 1);
  const request = journeys.assigned[0].request;
  assert.equal(request.ownerID, "corp_work:140000005");
  assert.equal(request.kind, "corp_work");
  assert.equal(request.destination.systemID, 31000001);
  assert.ok(request.destination.anchorID < 0, "a synthetic coordinates anchor no scene item can carry");
  assert.deepEqual(Object.keys(request).sort(), ["destination", "kind", "ownerID"], "no site, no encounter, no target");
  assert.deepEqual(Object.keys(request.destination).sort(), ["anchorID", "systemID"]);
  // The one writer saved the intent the settle reads.
  const saved = rows.get(MEMBER.characterID);
  assert.equal(saved.flight.intent.systemID, 31000001);
  assert.equal(saved.flight.intent.activity, "ratting");
  assert.equal(saved.flight.role, "combat");
  assert.equal(saved.flight.flightID, "corp:140000005");
});

test("P2 combat: holds through the window, then flies home once", () => {
  const { flights, journeys, byFlightID } = startRole(createCorpCombatFlights, MEMBER, 31000001);
  flights.tickOnce(WINDOW_START + 5000);
  assert.equal(byFlightID.get("corp:140000005").missionJourney.status, "arrived");
  flights.tickOnce(WINDOW_START + 10 * 60 * 1000);
  assert.equal(journeys.returned.length, 0, "mid-window: still on duty");
  flights.tickOnce(WINDOW_END + 1);
  assert.equal(journeys.returned.length, 1, "window over: one return home");
  assert.equal(journeys.returned[0].ownerID, "corp_work:140000005");
  flights.tickOnce(WINDOW_END + 61_000);
  assert.equal(journeys.returned.length, 1, "the return is issued once, not every tick");
});

test("P2 combat: a flight still outbound at window end returns when it arrives", () => {
  const { flights, journeys, byFlightID } = startRole(createCorpCombatFlights, MEMBER, 31000001);
  byFlightID.get("corp:140000005").stayOutbound = true;
  flights.tickOnce(WINDOW_END + 1);
  assert.equal(byFlightID.get("corp:140000005").missionJourney.status, "outbound");
  assert.equal(journeys.returned.length, 0, "still flying out: no return yet");
  byFlightID.get("corp:140000005").stayOutbound = false;
  flights.tickOnce(WINDOW_END + 61_000);
  assert.equal(journeys.returned.length, 1, "arrived after the window: returns at once");
});

test("P2 explorer and salvage fly the same way under their own role keys", () => {
  const explorerMember = { ...MEMBER, characterID: 140000006, careerRole: "explorer" };
  const explorer = startRole(createCorpExploreFlights, explorerMember, 30000142);
  assert.equal(explorer.result.success, true, explorer.result.errorMsg);
  assert.equal(explorer.result.intent.activity, "exploration");
  assert.equal(explorer.journeys.assigned[0].request.destination.systemID, 30000142);
  assert.equal(explorer.result.mover.role, "explorer");

  const salvageMember = { ...MEMBER, characterID: 140000007, careerRole: "logistics" };
  const salvage = startRole(createCorpSalvageFlights, salvageMember, 30000200);
  assert.equal(salvage.result.success, true, salvage.result.errorMsg);
  assert.equal(salvage.result.intent.activity, "salvage");
  assert.equal(salvage.result.mover.role, "logistics", "a Fleet Logistics pilot's flight role");
  assert.equal(salvage.journeys.assigned[0].request.destination.systemID, 30000200);
});

test("P2 the deep-space point is deterministic per character, serial and system", () => {
  const a = deepSpaceDestination({ characterID: 7, serial: 3, systemID: 31000001 });
  const b = deepSpaceDestination({ characterID: 7, serial: 3, systemID: 31000001 });
  const c = deepSpaceDestination({ characterID: 7, serial: 4, systemID: 31000001 });
  assert.deepEqual(a, b, "a restart recomputes the same point");
  assert.notEqual(a.anchorID, c.anchorID, "a new window flies a new point");
  assert.ok(a.anchorID < 0);
  assert.ok(Math.hypot(a.position.x, a.position.y) > 0, "a position off the sun");
});

test("P2 lane A's one entry point: registerAll + startForMember pick the career's role", () => {
  const { createCorpRoleFlights, roleOf } = require("../src/_secondary/playerCorporations/playerCorpRoleFlights");
  const world = realFlights([MEMBER]);
  const roles = createCorpRoleFlights({ flights: world.flights });
  assert.equal(world.flights.roles().length, 0, "nothing registered yet");
  roles.registerAll();
  assert.deepEqual(world.flights.roles().sort(), ["combat", "explorer", "logistics"]);
  assert.equal(roleOf(MEMBER), "combat");
  assert.equal(roleOf({ ...MEMBER, careerRole: "miner" }), null, "a miner's logistics duty is haul work, not this flight");
  const result = roles.startForMember(MEMBER, { row: { serial: 3 }, windowStartMs: WINDOW_START,
    windowEndMs: WINDOW_END, systemID: 31000001, at: WINDOW_START });
  assert.equal(result.success, true, result.errorMsg);
  assert.equal(world.journeys.assigned.length, 1);
  assert.equal(roles.startFor("bogus", {}).errorMsg, "CORP_ROLE_UNKNOWN");
});

test("P2 restart: restore() rebuilds the role destination and home route from the saved intent", () => {
  const first = startRole(createCorpCombatFlights, MEMBER, 31000001);
  const intent = first.rows.get(MEMBER.characterID).flight.intent;
  // A restart: the same saved row, a fresh flight map; ensure() copies the intent.
  const rows = new Map([[MEMBER.characterID, first.rows.get(MEMBER.characterID)]]);
  const second = realFlights([MEMBER], rows);
  const module = createCorpCombatFlights({ flights: second.flights });
  const mover = second.flights.ensure(MEMBER);
  assert.deepEqual(mover.intent, intent, "the mover is rebuilt with the saved intent");
  assert.equal(module.restore(mover), true);
  assert.equal(mover.capsuleerDestination.anchorID, intent.anchorID);
  assert.equal(mover.capsuleerDestination.systemID, intent.systemID);
  assert.deepEqual(mover.capsuleerDestination.position, intent.position);
  assert.equal(mover.corpRoute.kind, "duty");
  assert.equal(mover.corpRoute.stationID, MEMBER.homeStationID);
});
