"use strict";

// LANE A interface v2 rows (item 87, 7 Dec): the additive interface lane C waits on,
// on top of the frozen foundation (6b133e1a9). RED on 6b133e1a9: dockAt/undock/timing/
// pathTo/ownerOf do not exist, clearOp does not persist, assign/divert keep the
// caller's journey owner, onArrived never fires, and a docked flight (0) is "due"
// so the scheduler spins.
//
// Rows:
//  - v2 keys exist; family corp_work is required for berth transitions;
//  - dockAt: an ARRIVED journey retires into lastMissionJourney and the mover docks;
//    an in-transit journey is never dropped;
//  - undock: docked -> in space; not docked refused;
//  - flight.opID and the journey are saved (survive a reload); clearOp clears both;
//  - onArrived fires once from tickOnce on waiting -> arrived, not on a reloaded holding journey;
//  - assign/divert/returnHome force the work owner "corp_work:<characterID>";
//  - timing/pathTo are public accessors; _testing.travel stays;
//  - a docked idle flight (nextTransitionAtMs 0) is never due and never ticks.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "hauler", hullTypeID: 648 };
const OTHER = { ...MEMBER, characterID: 140000006 };

function fixture({ tick = null } = {}) {
  const rows = new Map();
  const membersById = { [MEMBER.characterID]: MEMBER, [OTHER.characterID]: OTHER };
  for (const id of Object.keys(membersById)) rows.set(Number(id), { characterID: Number(id), flight: null });
  const journeys = {
    assigned: [], diverted: [], returned: [], pathCalls: [],
    assign(flightID, spec, at) { this.assigned.push({ flightID, spec, at }); return { success: true }; },
    divert(flightID, ownerID, destination, at) {
      this.diverted.push({ flightID, ownerID, destination, at }); return { success: true };
    },
    returnHome(flightID, ownerID, at) { this.returned.push({ flightID, ownerID, at }); return { success: true }; },
    timing(mover) { return { etaMs: 5000, jumps: 2, stepMs: 2500, flightID: mover.flightID }; },
    pathTo(source, target, mover, kind) {
      this.pathCalls.push({ source, target, kind, flightID: mover.flightID });
      return [source, target];
    },
    tick(runtime, mover, at) {
      if (tick) return tick(mover, at);
      mover.nextTransitionAtMs = 0;
      return false;
    },
  };
  const flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: id => membersById[Number(id)] || null,
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: {
      actorOf: flight => corpActorShape(membersById[flight.characterID] || MEMBER),
      fittedShipOf: member => ({ shipTypeID: member.hullTypeID, modules: [], skills: null }),
    },
    now: () => 1765000000000,
  });
  return { flights, rows, journeys };
}

function savedRow(rows, characterID) { return rows.get(characterID).flight; }

test("v2 interface: berth, travel and wing ops exist", () => {
  const { flights } = fixture();
  for (const key of ["dockAt", "undock", "timing", "pathTo", "ownerOf", "leaveWing", "absorb", "forget"]) {
    assert.equal(typeof flights[key], "function", `v2 key ${key}`);
  }
  assert.equal(typeof flights._testing.travel, "function", "v1 _testing.travel kept");
});

test("v2 dockAt: an arrived journey retires and the mover docks; an in-transit journey is never dropped", () => {
  const { flights, rows } = fixture();
  flights.ensure(MEMBER);
  const mover = flights.get(MEMBER.characterID);
  mover.nextTransitionAtMs = 2000;
  mover.missionJourney = { ownerID: "corp_work:140000005", kind: "corp_work", status: "arrived",
    arrivedAtMs: 2000, cursor: 0, systemIDs: [30000142, 30000144] };
  mover.materialized = true;
  mover.entityIDs = [91];
  assert.equal(flights.dockAt(MEMBER.characterID, 60003760, 3000).success, true);
  const row = savedRow(rows, MEMBER.characterID);
  assert.equal(row.phase, "docked");
  assert.equal(row.stationID, 60003760);
  assert.equal(row.materialized, false);
  assert.deepEqual(row.entityIDs, []);
  assert.equal(row.nextTransitionAtMs, 0);
  assert.equal(row.missionJourney, null, "the arrived journey is retired");
  assert.deepEqual(row.lastMissionJourney, { ownerID: "corp_work:140000005", kind: "corp_work",
    status: "arrived", arrivedAtMs: 2000 });
  assert.equal(flights.status().docked, 1);
  // In transit: refused, the journey is untouched.
  mover.nextTransitionAtMs = 4000;
  mover.missionJourney = { ownerID: "corp_work:140000005", kind: "corp_work", status: "outbound", cursor: 0 };
  const refused = flights.dockAt(MEMBER.characterID, 60003760, 4000);
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "CORP_FLIGHT_IN_TRANSIT");
  assert.equal(mover.missionJourney.status, "outbound");
  flights.stop();
});

test("v2 undock: docked -> in space; not docked is refused", () => {
  const { flights, rows } = fixture();
  flights.ensure(MEMBER);
  assert.equal(flights.get(MEMBER.characterID).phase, "docked");
  assert.equal(flights.undock(MEMBER.characterID, 3000).success, true);
  assert.equal(flights.get(MEMBER.characterID).phase, "undocked");
  assert.equal(savedRow(rows, MEMBER.characterID).phase, "undocked");
  const again = flights.undock(MEMBER.characterID, 4000);
  assert.equal(again.success, false);
  assert.equal(again.errorMsg, "CORP_FLIGHT_NOT_DOCKED");
  flights.get(MEMBER.characterID).missionJourney = { status: "arrived", ownerID: "corp_work:140000005" };
  flights.get(MEMBER.characterID).phase = "docked";
  assert.equal(flights.undock(MEMBER.characterID, 5000).errorMsg, "CORP_FLIGHT_IN_TRANSIT");
  flights.stop();
});

test("v2 persistence: opID and the journey survive a reload; clearOp clears the saved claim", () => {
  const { flights, rows } = fixture();
  flights.ensure(MEMBER);
  assert.equal(flights.claimOp(MEMBER.characterID, 77).success, true);
  assert.equal(savedRow(rows, MEMBER.characterID).opID, 77);
  flights.get(MEMBER.characterID).missionJourney = { ownerID: "corp_work:140000005", kind: "corp_work",
    status: "outbound", cursor: 0, systemIDs: [30000142, 30000144] };
  flights.get(MEMBER.characterID).nextTransitionAtMs = 2000;
  assert.equal(flights.saveFlight(MEMBER.characterID).success, true);
  assert.equal(savedRow(rows, MEMBER.characterID).missionJourney.status, "outbound");
  // Restart: a fresh map rebuilt from the saved rows.
  flights._testing.flights.clear();
  flights._testing.byMember.clear();
  const reloaded = flights.ensure(MEMBER);
  assert.equal(reloaded.opID, 77, "the op claim survives a restart");
  assert.equal(reloaded.missionJourney.status, "outbound", "the journey survives a restart");
  assert.equal(flights.clearOp(MEMBER.characterID).success, true);
  assert.equal(savedRow(rows, MEMBER.characterID).opID, null, "clearOp clears the saved claim");
  flights._testing.flights.clear();
  flights._testing.byMember.clear();
  assert.equal(flights.ensure(MEMBER).opID, null, "and it stays cleared after a restart");
  flights.stop();
});

test("v2 onArrived: fires once from tickOnce on waiting -> arrived, not on a reloaded holding journey", () => {
  const arrived = [];
  const { flights, rows } = fixture({
    tick: (mover, at) => {
      if (!mover.missionJourney) {
        mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, kind: "corp_work",
          status: "waiting", cursor: 0, systemIDs: [30000142, 30000144] };
        mover.nextTransitionAtMs = at + 1000;
      } else if (mover.missionJourney.status === "waiting") {
        mover.missionJourney.status = "arrived";
        mover.missionJourney.arrivedAtMs = at;
        mover.nextTransitionAtMs = at + 60000;
      } else {
        mover.nextTransitionAtMs = at + 60000;
      }
      return true;
    },
  });
  flights.registerRole("hauler", { onArrived: (mover, at) => arrived.push({ characterID: mover.characterID, at }) });
  flights.ensure(MEMBER);
  flights.get(MEMBER.characterID).nextTransitionAtMs = 2000;
  flights.tickOnce(2000);
  assert.deepEqual(arrived, [], "waiting is not an arrival");
  flights.tickOnce(3000);
  assert.deepEqual(arrived, [{ characterID: MEMBER.characterID, at: 3000 }], "one arrival event");
  assert.equal(savedRow(rows, MEMBER.characterID).missionJourney.status, "arrived");
  flights.tickOnce(61000);
  assert.equal(arrived.length, 1, "a holding journey does not fire again");
  // Restart while holding: the saved journey is already arrived, so no second event.
  flights._testing.flights.clear();
  flights._testing.byMember.clear();
  flights.ensure(MEMBER);
  flights.tickOnce(121000);
  assert.equal(arrived.length, 1, "a reloaded holding journey does not fire");
  flights.stop();
});

test("v2 owner: assign/divert/returnHome carry corp_work:<characterID>, not the caller's id", () => {
  const { flights, journeys } = fixture();
  flights.ensure(MEMBER);
  assert.equal(flights.assign(MEMBER.characterID, { ownerID: "corp_op:9", kind: "corp_work",
    destination: { systemID: 30000144, anchorID: 60003760 } }, 2000).success, true);
  assert.equal(journeys.assigned[0].spec.ownerID, "corp_work:140000005");
  assert.equal(journeys.assigned[0].flightID, "corp:140000005");
  assert.equal(flights.divert(MEMBER.characterID, "corp_op:9",
    { systemID: 30000144, anchorID: 60003760 }, 3000).success, true);
  assert.equal(journeys.diverted[0].ownerID, "corp_work:140000005");
  assert.equal(flights.returnHome(MEMBER.characterID, "corp_op:9", 4000).success, true);
  assert.equal(journeys.returned[0].ownerID, "corp_work:140000005");
  assert.equal(flights.ownerOf(MEMBER.characterID), "corp_work:140000005");
  flights.stop();
});

test("v2 travel accessors: timing/pathTo read the journey engine for this mover", () => {
  const { flights, journeys } = fixture();
  flights.ensure(MEMBER);
  assert.deepEqual(flights.timing(MEMBER.characterID),
    { etaMs: 5000, jumps: 2, stepMs: 2500, flightID: "corp:140000005" });
  assert.equal(flights.timing(999), null);
  assert.deepEqual(flights.pathTo(MEMBER.characterID, 30000144, "corp_work"), [30000142, 30000144]);
  assert.deepEqual(journeys.pathCalls[0], { source: 30000142, target: 30000144, kind: "corp_work",
    flightID: "corp:140000005" });
  assert.equal(flights.pathTo(999, 30000144), null);
  assert.equal(flights._testing.travel().journeys, journeys, "the v1 test accessor still returns the travel");
  flights.stop();
});

test("v2 scheduler: a docked idle flight (0) is never due and never ticks", () => {
  const { flights, journeys } = fixture();
  flights.ensure(MEMBER);
  flights.ensure(OTHER);
  flights.get(OTHER.characterID).nextTransitionAtMs = 2000;
  assert.equal(flights._testing.scheduler._testing.nextDueMs(), 2000);
  const fired = flights.tickOnce(2000);
  assert.equal(fired.due, 1, "only the due flight is due");
  assert.equal(fired.ticked, 1);
  assert.equal(journeys.assigned.length, 0);
  assert.equal(flights._testing.scheduler._testing.nextDueMs(), Infinity,
    "nothing is due while every flight is docked/idle");
  flights.stop();
});

// v2 add (coord C1c, lane B): the route and the capsuleer destination are the
// anchors the FIRST tick after a restart resolves; the snapshot must carry both.
// RED on 6b133e1a9: neither is saved or restored, so the first tick raises
// JOURNEY_ANCHOR_MISSING before any role handler can re-plan.
test("v2 add: corpRoute and capsuleerDestination survive a restart; the first tick has an anchor", () => {
  const seen = [];
  const { flights, rows } = fixture({
    tick: (mover, at) => {
      if (!mover.corpRoute && !mover.capsuleerDestination) throw new Error("JOURNEY_ANCHOR_MISSING");
      seen.push({ corpRoute: mover.corpRoute, capsuleerDestination: mover.capsuleerDestination });
      mover.nextTransitionAtMs = 0;
      return true;
    },
  });
  flights.ensure(MEMBER);
  const mover = flights.get(MEMBER.characterID);
  mover.corpRoute = { kind: "duty", stationID: MEMBER.homeStationID, systemID: MEMBER.homeSystemID,
    systemIDs: [MEMBER.homeSystemID], dutyAnchorID: MEMBER.homeStationID };
  mover.capsuleerDestination = { systemID: 30000144, anchorID: 60000002 };
  mover.missionJourney = { ownerID: "corp_work:140000005", kind: "corp_work", status: "outbound", cursor: 0,
    systemIDs: [MEMBER.homeSystemID, 30000144] };
  mover.nextTransitionAtMs = 2000;
  assert.equal(flights.saveFlight(MEMBER.characterID).success, true);
  assert.deepEqual(savedRow(rows, MEMBER.characterID).corpRoute, mover.corpRoute, "the route is saved");
  assert.deepEqual(savedRow(rows, MEMBER.characterID).capsuleerDestination, mover.capsuleerDestination,
    "the capsuleer destination is saved");
  // Restart from the saved row, then the first tick.
  flights._testing.flights.clear();
  flights._testing.byMember.clear();
  flights.ensure(MEMBER);
  const stats = flights.tickOnce(2000);
  assert.equal(stats.errors, 0, "no JOURNEY_ANCHOR_MISSING on the first tick after a restart");
  assert.equal(stats.ticked, 1);
  assert.deepEqual(seen[0].corpRoute, mover.corpRoute);
  assert.deepEqual(seen[0].capsuleerDestination, mover.capsuleerDestination);
  flights.stop();
});

// v2 add (coord C1c, lane D2): public wing membership ops. leaveWing unmaps the
// member and clears its row's wing pointers (re-read + merge); formWing absorbs
// each member's solo mover so it is never ticked twice. RED on 6b133e1a9: those
// ops do not exist and formWing leaves the solo movers in the maps.
test("v2 add: leaveWing unmaps the member and clears its row's wing pointers", () => {
  const { flights, rows } = fixture();
  flights.ensure(MEMBER);
  flights.ensure(OTHER);
  assert.equal(flights.formWing(MEMBER.characterID, [OTHER.characterID]).success, true);
  assert.equal(flights.get(OTHER.characterID), flights.get(MEMBER.characterID), "the wing is one mover");
  assert.equal(rows.get(OTHER.characterID).flight.wingLeadID, MEMBER.characterID, "the pointer was written");
  assert.equal(flights.leaveWing(OTHER.characterID).success, true);
  assert.equal(flights.get(OTHER.characterID), null, "the member is unmapped");
  assert.deepEqual(flights.get(MEMBER.characterID).actorIDs, [MEMBER.characterID]);
  const row = rows.get(OTHER.characterID).flight;
  assert.equal("flightID" in row, false, "flightID pointer cleared");
  assert.equal("wingLeadID" in row, false, "wingLeadID pointer cleared");
  assert.equal(flights.leaveWing(MEMBER.characterID).success, true, "the solo lead leaves cleanly");
  assert.equal(flights.get(MEMBER.characterID), null);
  flights.stop();
});

test("v2 add: formWing absorbs each solo mover, so an absorbed member ticks once", () => {
  const ticks = [];
  const { flights, rows } = fixture({
    tick: (mover, at) => { ticks.push(mover.flightID); mover.nextTransitionAtMs = 0; return true; },
  });
  rows.get(MEMBER.characterID).flight = { nextTransitionAtMs: 2000 };
  rows.get(OTHER.characterID).flight = { nextTransitionAtMs: 2000 };
  flights.ensure(MEMBER);
  flights.ensure(OTHER);
  assert.equal(flights.list().length, 2, "two solo movers before the wing");
  assert.equal(flights.formWing(MEMBER.characterID, [OTHER.characterID]).success, true);
  assert.equal(flights.list().length, 1, "the absorbed solo mover is dropped from the maps");
  assert.equal(flights.get(OTHER.characterID), flights.get(MEMBER.characterID));
  flights.get(MEMBER.characterID).nextTransitionAtMs = 2000;
  const stats = flights.tickOnce(2000);
  assert.equal(stats.due, 1, "one due flight");
  assert.equal(stats.ticked, 1, "the wing is ticked once, never the absorbed solo mover");
  assert.deepEqual(ticks, [`corp_wing:${MEMBER.characterID}`]);
  // absorb is public too: a solo mover of a third member is dropped the same way.
  flights.stop();
});
