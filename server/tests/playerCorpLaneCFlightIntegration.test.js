"use strict";

require("./helpers/testEnv")();

// Item 87 lane C on the FROZEN lane A interface (8a3c334ff v2): the lane C code driven through the REAL
// createCorpFlights (not a hand fake), with the journey engine stubbed the way lane A's own
// corpFlightsInterfaceV2.test.js does. Rows:
//   1. mission touchpoint: assign -> dock(accept) -> undock+assign(duty) -> duty -> divert(station) -> dock(deliver),
//      every journey owner "corp_work:<characterID>" (BC3);
//   2. normal op draft: the flying member is diverted to the rally at its task's end with the same owner, the op
//      takes timing() as the ETA and waits for the journey's arrival, and the op end diverts back to the saved task.
//   3. 87 integration: the combat role carries an ORDERED handler list - lane B's duty handler and this lane's
//      mission touchpoint both run once on every due combat-window tick (a second registration appends, never
//      replaces); the old single-slot registerRole makes only the mission handler run.
// RED on c5c8a9344: neither file exists (no corp flights, no touchpoint).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
const { createCombatMissionFlight } = require("../src/_secondary/playerCorporations/missions/combatMissionFlight");
const { buildOps, advanceTo, CORP_ID, CEO_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const MEMBER = {
  characterID: 140000005, corporationID: CORP_ID, allianceID: 0,
  careerRole: "combat", homeSystemID: SYSTEM_ID, homeStationID: 60003760,
  activeHullID: "h-5", hangar: [{ hullID: "h-5", typeID: 602 }],
};
const AGENT_SYSTEM = 30000144;
const AGENT_STATION = 60000002;
const DUTY_ANCHOR = 900777;
const RALLY_STATION = 60009999;
const WORK_SYSTEM = 30000999;
const WORK_ANCHOR = 700001;
const ETA_MS = 60_000;
const T0 = 1_800_000_000_000;

function fixture() {
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const membersById = { [MEMBER.characterID]: MEMBER };
  const moverOf = (flightID) => flights.list().find((mover) => mover.flightID === String(flightID)) || null;
  const journeys = {
    assigned: [], diverted: [], returned: [],
    assign(flightID, spec, at) {
      this.assigned.push({ flightID, spec: JSON.parse(JSON.stringify(spec)), at });
      const mover = moverOf(flightID);
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, destination: { ...spec.destination },
        status: "outbound", systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0 };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    divert(flightID, ownerID, destination, at) {
      this.diverted.push({ flightID, ownerID, destination: { ...destination }, at });
      const mover = moverOf(flightID);
      if (!mover || !mover.missionJourney || mover.missionJourney.ownerID !== ownerID) {
        return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      }
      mover.missionJourney = { ...mover.missionJourney, destination: { ...destination }, status: "outbound", cursor: 0 };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    returnHome(flightID, ownerID, at) { this.returned.push({ flightID, ownerID, at }); return { success: true }; },
    timing: () => ({ etaMs: ETA_MS, jumps: 1, stepMs: 2_000 }),
    pathTo: (source, target) => [source, target],
    // The stub journey engine: one tick later the leg has arrived and the mover is in the target system.
    tick(runtime, mover, at) {
      const j = mover.missionJourney;
      if (!j) { mover.nextTransitionAtMs = 0; return false; }
      j.status = "arrived";
      j.arrivedAtMs = at;
      mover.currentSystemID = Number(j.destination.systemID);
      mover.nextTransitionAtMs = at + 60_000;
      return true;
    },
  };
  let flights = null;
  flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: (id) => membersById[Number(id)] || null,
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: {
      actorOf: (flight) => corpActorShape(membersById[Number(flight.characterID)] || MEMBER),
      fittedShipOf: (member) => ({ shipTypeID: member.hangar[0].typeID, modules: [], skills: null }),
    },
    now: () => T0,
  });
  return { flights, rows, journeys };
}

test("mission touchpoint through the real corpFlights: dock accept, undock, duty, dock deliver (BC3 owner)", () => {
  const { flights, journeys } = fixture();
  const mission = createCombatMissionFlight({
    flights,
    dutyAnchorOf: (systemID) => (Number(systemID) === AGENT_SYSTEM ? { anchorID: DUTY_ANCHOR } : null),
    acceptDwellMs: 60_000,
  });
  flights.registerRole("combat", { onTick: (mover, at) => mission.onTick(mover, at) });
  const mover = flights.ensure(MEMBER);
  mover.intent = { activity: "mission", agentSystemID: AGENT_SYSTEM, agentStationID: AGENT_STATION,
    dutyUntilMs: T0 + 30 * MINUTE };
  mover.nextTransitionAtMs = T0;

  flights.tickOnce(T0);                       // leg 1 assigned (home -> agent station)
  assert.equal(journeys.assigned.length, 1);
  assert.equal(journeys.assigned[0].spec.ownerID, `corp_work:${MEMBER.characterID}`);
  assert.deepEqual(journeys.assigned[0].spec.destination, { systemID: AGENT_SYSTEM, anchorID: AGENT_STATION });

  flights.tickOnce(T0 + 1_000);               // arrived -> dock (accept)
  assert.equal(mover.phase, "docked");
  assert.equal(mover.stationID, AGENT_STATION, "docked at the agent station to accept");
  assert.equal(mover.intent.missionFlight.stage, "accepted");

  const acceptDue = T0 + 1_000 + 60_000;
  flights.tickOnce(acceptDue);                // undock + assign the unreachable-point leg
  assert.equal(journeys.assigned.length, 2, "the dock retired the journey: a fresh assign for the run");
  assert.deepEqual(journeys.assigned[1].spec.destination, { systemID: AGENT_SYSTEM, anchorID: DUTY_ANCHOR });

  flights.tickOnce(acceptDue + 1_000);        // arrived at the unreachable point
  assert.equal(mover.intent.missionFlight.stage, "duty");

  const dutyEnd = T0 + 30 * MINUTE;
  flights.tickOnce(dutyEnd);                  // duty end -> divert back to the agent station
  assert.equal(journeys.diverted.length, 1);
  assert.equal(journeys.diverted[0].ownerID, `corp_work:${MEMBER.characterID}`);
  assert.deepEqual(journeys.diverted[0].destination, { systemID: AGENT_SYSTEM, anchorID: AGENT_STATION });

  flights.tickOnce(dutyEnd + 1_000);          // arrived -> dock (deliver)
  assert.equal(mover.phase, "docked");
  assert.equal(mover.stationID, AGENT_STATION, "docked at the agent station to deliver");
  assert.equal(mover.intent.missionFlight.stage, "delivered");
  assert.equal(journeys.returned.length, 0);
  flights.stop();
});

test("normal op draft through the real corpFlights: same-owner divert at the task end, timing ETA, op end back to the task", () => {
  const { flights, journeys } = fixture();
  const mover = flights.ensure(MEMBER);
  // The member is flying its window task when the op is called.
  mover.currentSystemID = WORK_SYSTEM;
  mover.stationID = 0;
  mover.phase = "mission_holding";
  mover.missionJourney = { ownerID: `corp_work:${MEMBER.characterID}`, kind: "corp_work",
    destination: { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR }, status: "arrived", systemIDs: [WORK_SYSTEM], cursor: 0 };
  mover.intent = { activity: "ratting", destination: { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR } };

  const taskMs = 10 * MINUTE;
  let nowMs = T0;
  const simulation = {
    describeMemberWindow: () => ({ inProgress: { stage: "working", activity: "ratting" }, nextWindowInSeconds: taskMs / 1000 }),
    beginOp: (characterID, opID, atMs) => ({ success: true, data: { cutAtMs: atMs + taskMs } }),
    endOp: () => ({ success: true }),
  };
  const harness = buildOps({
    roster: [MEMBER],
    corpFlights: flights,
    flightsEnabled: () => true,
    stagingStationOf: () => RALLY_STATION,
    simulation,
    startMs: nowMs,
  });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID,
    target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  assert.equal(harness.ops.callOp({ ...harness.base, opID }).success, true);
  assert.equal(journeys.diverted.length, 0, "no mid-task divert at call time");

  // Before the task ends: nothing.
  advanceTo(harness, opID, T0 + taskMs / 2);
  assert.equal(journeys.diverted.length, 0);

  // Task end: the same-owner divert to the rally; the op ETA is timing()'s.
  const issued = advanceTo(harness, opID, T0 + taskMs);
  assert.equal(journeys.diverted.length, 1);
  assert.equal(journeys.diverted[0].ownerID, `corp_work:${MEMBER.characterID}`);
  assert.deepEqual(journeys.diverted[0].destination, { systemID: SYSTEM_ID, anchorID: RALLY_STATION });
  const attendee = issued.data.op.attendees[MEMBER.characterID];
  assert.equal(attendee.etaAtMs, T0 + taskMs + ETA_MS, "etaAtMs = corpJourneys.timing(flight).etaMs (BC3b)");
  assert.equal(issued.data.op.status, "rallying");

  // The op believes the flight: it waits past the ETA the journey no longer matches, then stages on arrival.
  const waited = advanceTo(harness, opID, T0 + taskMs + ETA_MS);
  assert.equal(waited.data.op.status, "rallying", "the flight has not arrived (the stub ticks only on its own calls)");
  flights.tickOnce(T0 + taskMs + ETA_MS + 1_000);
  const staged = advanceTo(harness, opID, T0 + taskMs + ETA_MS + 60_000);
  assert.equal(staged.data.op.attendees[MEMBER.characterID].state, "staged");
  assert.equal(staged.data.op.status, "running");

  // Op end: divert back to the saved pre-op task with the same owner; never returnHome.
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(journeys.diverted.length, 2);
  assert.deepEqual(journeys.diverted[1].destination, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  assert.equal(journeys.returned.length, 0, "returnHome would fly to j.home, not the saved task");
  flights.stop();
});

test("87 integration: both combat handlers run once per window tick (lane B duty + lane C mission touchpoint)", () => {
  const { flights } = fixture();
  const calls = [];
  // Lane B's combat duty handler is registered first by the composition's
  // roles() (the sim picks the role at the window start). A counting stand-in
  // keeps this row about the dispatcher, not the duty flight's own decisions.
  flights.registerRole("combat", { onTick: () => calls.push("duty") });
  // Lane C's touchpoint registers SECOND, on the same engine handle the
  // integration wiring passes now. It must append to the combat list.
  const mission = createCombatMissionFlight({
    flights,
    dutyAnchorOf: (systemID) => (Number(systemID) === AGENT_SYSTEM ? { anchorID: DUTY_ANCHOR } : null),
    acceptDwellMs: 60_000,
  });
  flights.registerRole("combat", { onTick: (mover, at) => { calls.push("mission"); return mission.onTick(mover, at); } });
  const mover = flights.ensure(MEMBER);
  mover.intent = { activity: "mission", agentSystemID: AGENT_SYSTEM, agentStationID: AGENT_STATION,
    dutyUntilMs: T0 + 30 * MINUTE };
  mover.nextTransitionAtMs = T0;

  flights.tickOnce(T0);                        // one due combat-window tick
  assert.deepEqual(calls, ["duty", "mission"], "both handlers ran once, in registration order");
  assert.equal(mover.intent.missionFlight.stage, "to_agent", "the mission touchpoint still drove its leg");

  flights.tickOnce(T0 + 1_000);                // the next due tick: still both, still once each
  assert.deepEqual(calls, ["duty", "mission", "duty", "mission"]);
  flights.stop();
});
