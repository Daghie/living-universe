"use strict";

require("./helpers/testEnv")();

// Item 87 lane C, design §3 mission bullet + §11 P2 row: the mission flight touchpoint. The pilot flies the real
// corp flight to the agent's station, docks (accept), undocks, runs at the unreachable point, returns and docks
// (deliver), all on the journey machinery with one corp work owner (BC3). The module books nothing: mission pay and
// LP stay on the simulation's existing window keys (`pcs:<characterID>:<serial>` + `...:lp`; pinned by
// playerCorpCombatMissionSim.test.js).
// RED first: on c5c8a9344 no flight touchpoint exists (no assignments, no dock), so every row fails.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  corpWorkOwner, createCombatMissionFlight, missionDutyDestination, missionIntentOf, missionStationDestination,
} = require("../src/_secondary/playerCorporations/missions/combatMissionFlight");

const CHARACTER_ID = 90000010;
const AGENT_SYSTEM = 30000100;
const AGENT_STATION = 60000100;
const DUTY_ANCHOR = 900001;
const T0 = 1_800_000_000_000;
const ACCEPT_DWELL = 60_000;

function fakeFlights() {
  const calls = { assign: [], divert: [], returnHome: [], dockAt: [], undock: [], saveFlight: [] };
  const movers = new Map();
  function mover() { return movers.get(CHARACTER_ID); }
  return {
    calls, movers,
    get: (characterID) => movers.get(characterID) || null,
    assign(characterID, request, at) {
      calls.assign.push({ characterID, request: { ...request }, at });
      const m = mover();
      m.missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound", at };
      m.phase = "mission_waiting";
      return { success: true };
    },
    divert(characterID, ownerID, destination, at) {
      calls.divert.push({ characterID, ownerID, destination: { ...destination }, at });
      const m = mover();
      if (!m.missionJourney || m.missionJourney.ownerID !== ownerID) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      m.missionJourney.destination = { ...destination };
      m.missionJourney.status = "outbound";
      return { success: true };
    },
    returnHome(characterID, ownerID, at) {
      calls.returnHome.push({ characterID, ownerID, at });
      return { success: true };
    },
    saveFlight(characterID, patch) {
      calls.saveFlight.push({ characterID, patch: JSON.parse(JSON.stringify(patch)) });
      Object.assign(mover(), patch);
      return { success: true };
    },
    dockAt(characterID, stationID, at) {
      // v2: docking retires an arrived journey so the next leg can assign.
      calls.dockAt.push({ characterID, stationID, at });
      const m = mover();
      m.stationID = stationID;
      m.phase = "docked";
      m.missionJourney = null;
      return { success: true };
    },
    undock(characterID, at) {
      calls.undock.push({ characterID, at });
      const m = mover();
      m.stationID = 0;
      m.phase = "undocked";
      return { success: true };
    },
    arrive(destination, at) {
      const m = mover();
      m.currentSystemID = destination.systemID;
      m.missionJourney = { ...(m.missionJourney || {}), destination: { ...destination }, status: "arrived", arrivedAtMs: at };
      m.phase = "mission_holding";
      return m;
    },
  };
}

function buildMission(overrides = {}) {
  const flights = fakeFlights();
  const mission = createCombatMissionFlight({
    flights,
    dutyAnchorOf: (systemID) => (Number(systemID) === AGENT_SYSTEM ? { anchorID: DUTY_ANCHOR } : null),
    acceptDwellMs: ACCEPT_DWELL,
    ...overrides,
  });
  const mover = {
    characterID: CHARACTER_ID,
    flightID: `corp:${CHARACTER_ID}`,
    currentSystemID: 30000001,
    stationID: 60003760,
    phase: "docked",
    materialized: false,
    missionJourney: null,
    intent: {
      activity: "mission", agentID: 991, agentSystemID: AGENT_SYSTEM, agentStationID: AGENT_STATION,
      dutyUntilMs: T0 + 30 * 60 * 1000,
    },
  };
  flights.movers.set(CHARACTER_ID, mover);
  return { flights, mission, mover };
}

test("intent helpers: only a complete mission intent is one; the station/duty destinations are anchors", () => {
  assert.equal(missionIntentOf({ activity: "ratting" }), null);
  assert.equal(missionIntentOf({ activity: "mission", agentSystemID: AGENT_SYSTEM }), null, "no station");
  const intent = { activity: "mission", agentSystemID: AGENT_SYSTEM, agentStationID: AGENT_STATION, dutyAnchorID: 123 };
  assert.deepEqual(missionStationDestination(intent), { systemID: AGENT_SYSTEM, anchorID: AGENT_STATION });
  assert.deepEqual(missionDutyDestination(intent, () => ({ anchorID: DUTY_ANCHOR })), { systemID: AGENT_SYSTEM, anchorID: 123 });
  assert.deepEqual(missionDutyDestination({ ...intent, dutyAnchorID: 0 }, () => ({ anchorID: DUTY_ANCHOR })), { systemID: AGENT_SYSTEM, anchorID: DUTY_ANCHOR });
  assert.equal(corpWorkOwner(CHARACTER_ID), `corp_work:${CHARACTER_ID}`);
});

test("fly -> dock (accept) -> undock -> run at the unreachable point -> return -> dock (deliver), once per leg", () => {
  const { flights, mission, mover } = buildMission();

  // Leg 1: the flight is assigned to the agent's station with the member's corp work owner.
  assert.equal(mission.onTick(mover, T0), "to_agent");
  assert.equal(flights.calls.assign.length, 1);
  assert.equal(flights.calls.assign[0].request.ownerID, corpWorkOwner(CHARACTER_ID), "one owner per member (BC3)");
  assert.equal(flights.calls.assign[0].request.kind, "corp_mission");
  assert.deepEqual(flights.calls.assign[0].request.destination, { systemID: AGENT_SYSTEM, anchorID: AGENT_STATION });

  // Arrival at the agent's station: DOCK (accept).
  flights.arrive({ systemID: AGENT_SYSTEM, anchorID: AGENT_STATION }, T0 + 5_000);
  assert.equal(mission.onTick(mover, T0 + 5_000), "accepted");
  assert.equal(flights.calls.dockAt.length, 1);
  assert.equal(flights.calls.dockAt[0].stationID, AGENT_STATION);

  // Docked for the accept dwell: nothing moves, calling again books nothing.
  assert.equal(mission.onTick(mover, T0 + 5_000 + ACCEPT_DWELL - 1), "accepted");
  assert.equal(flights.calls.undock.length, 0);

  // Undock and fly to the unreachable point in the agent's system (no site, no fight).
  const undockAt = T0 + 5_000 + ACCEPT_DWELL;
  assert.equal(mission.onTick(mover, undockAt), "to_duty");
  assert.equal(flights.calls.undock.length, 1);
  assert.equal(flights.calls.assign.length, 2, "the dock retired the journey: the duty leg is a fresh assign");
  assert.equal(flights.calls.assign[1].request.ownerID, corpWorkOwner(CHARACTER_ID));
  assert.deepEqual(flights.calls.assign[1].request.destination, { systemID: AGENT_SYSTEM, anchorID: DUTY_ANCHOR });

  flights.arrive({ systemID: AGENT_SYSTEM, anchorID: DUTY_ANCHOR }, undockAt + 60_000);
  assert.equal(mission.onTick(mover, undockAt + 60_000), "duty");

  // The run holds until the duty end, then the pilot flies back to the agent's station.
  assert.equal(mission.onTick(mover, T0 + 29 * 60 * 1000), "duty");
  assert.equal(flights.calls.divert.length, 0, "no early return");
  const returnAt = T0 + 30 * 60 * 1000;
  assert.equal(mission.onTick(mover, returnAt), "return");
  assert.equal(flights.calls.divert.length, 1, "the return is a divert of the holding duty journey");
  assert.equal(flights.calls.divert[0].ownerID, corpWorkOwner(CHARACTER_ID));
  assert.deepEqual(flights.calls.divert[0].destination, { systemID: AGENT_SYSTEM, anchorID: AGENT_STATION });

  // Arrival: DOCK (deliver).
  flights.arrive({ systemID: AGENT_SYSTEM, anchorID: AGENT_STATION }, returnAt + 60_000);
  assert.equal(mission.onTick(mover, returnAt + 60_000), "delivered");
  assert.equal(flights.calls.dockAt.length, 2, "docked at the agent station before AND after the run");
  assert.equal(flights.calls.dockAt[1].stationID, AGENT_STATION);

  // Replays book nothing and no wallet/LP call is in the module's vocabulary.
  assert.equal(mission.onTick(mover, returnAt + 120_000), "delivered");
  assert.equal(flights.calls.dockAt.length, 2);
  assert.equal(flights.calls.divert.length, 1);
  assert.equal(flights.calls.assign.length, 2);
  assert.deepEqual(flights.calls.returnHome, []);
});

test("a missing unreachable point is stated and held at the station, never a silent finish", () => {
  const { flights, mission, mover } = buildMission({ dutyAnchorOf: () => null });
  mission.onTick(mover, T0);
  flights.arrive({ systemID: AGENT_SYSTEM, anchorID: AGENT_STATION }, T0 + 1_000);
  assert.equal(mission.onTick(mover, T0 + 1_000), "accepted");
  assert.equal(mission.onTick(mover, T0 + 1_000 + ACCEPT_DWELL), "accepted");
  assert.equal(flights.calls.divert.length, 0);
  assert.equal(flights.calls.undock.length, 0, "it stays docked rather than flying nowhere");
  assert.equal(mover.intent.missionFlight.dutyMissing, true);
});
