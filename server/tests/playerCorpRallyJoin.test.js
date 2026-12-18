"use strict";

require("./helpers/testEnv")();

// Rally join (15 Dec): batch 1 + 2a + 2b + 3 in ONE rally step. While the career admission still waits for its saves
// (batch 3 / G9) the ready pilots fly through the SAME per-attendee step as the main loop: home leg first (2a), refusal
// reasons and retries (1), planned ETA (2b). One end-to-end row: admission pending -> flight issued -> admission proves ->
// pilot staged on landing, no second assign, no second claim.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, advanceTo, memoryRepo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");

const STATION_HOME = 60003760;
const STATION_RALLY = 60009999;
const WORK_SYSTEM = 30000999;
const WORK_ANCHOR = 700001;
const ETA_MS = 10 * MINUTE;
const HOME_ETA_MS = 4 * MINUTE;
const WORK_OWNER = (characterID) => `corp_work:${characterID}`;

function fakeFlights(roster, options = {}) {
  const movers = new Map();
  const calls = { assign: [], divert: [], returnHome: [], saveFlight: [], claim: [] };
  const etaMs = Number(options.etaMs) || ETA_MS;
  function moverOf(memberRow) {
    const characterID = memberRow.characterID;
    let mover = movers.get(characterID);
    if (!mover) {
      mover = {
        characterID, flightID: `corp:${characterID}`, corpID: CORP_ID,
        currentSystemID: memberRow.homeSystemID, stationID: memberRow.homeStationID,
        phase: "docked", materialized: false, missionJourney: null, intent: null, opID: null,
        nextTransitionAtMs: 0,
      };
      movers.set(characterID, mover);
    }
    return mover;
  }
  return {
    movers, calls,
    get: (characterID) => movers.get(characterID) || null,
    ensure: (memberRow) => moverOf(memberRow),
    claimOp(characterID, opID) { calls.claim.push({ characterID, opID }); return { success: true }; },
    clearOp: () => ({ success: true }),
    assign(characterID, request, at) {
      const mover = movers.get(characterID);
      if (options.refuseAssign) return { success: false, errorMsg: options.refuseAssign };
      calls.assign.push({ characterID, request: JSON.parse(JSON.stringify(request)), at });
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind,
        destination: { ...request.destination }, status: "outbound", at };
      mover.phase = "mission_waiting";
      return { success: true };
    },
    divert(characterID, ownerID, destination, at) {
      const mover = movers.get(characterID);
      calls.divert.push({ characterID, ownerID, destination: { ...destination }, at });
      if (!mover.missionJourney) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      if (mover.missionJourney.ownerID !== ownerID) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      mover.missionJourney.destination = { ...destination };
      mover.missionJourney.status = "outbound";
      mover.phase = "mission_waiting";
      return { success: true };
    },
    returnHome(characterID, ownerID, at) {
      calls.returnHome.push({ characterID, ownerID, at });
      const mover = movers.get(characterID);
      if (mover && mover.missionJourney) {
        mover.missionJourney = { ...mover.missionJourney, status: "returning" };
        mover.phase = "mission_waiting";
      }
      return { success: true };
    },
    dockAt(characterID, stationID) {
      const mover = movers.get(characterID);
      calls.dockAt = calls.dockAt || [];
      calls.dockAt.push({ characterID, stationID });
      mover.missionJourney = null;
      mover.phase = "docked";
      mover.stationID = stationID;
      return { success: true };
    },
    dockHome(characterID) {
      const mover = movers.get(characterID);
      mover.stationID = STATION_HOME;
      mover.phase = "docked";
      mover.missionJourney = { ...(mover.missionJourney || {}), status: "returned" };
      return mover;
    },
    saveFlight(characterID, patch) {
      calls.saveFlight.push({ characterID, patch: JSON.parse(JSON.stringify(patch)) });
      Object.assign(movers.get(characterID), patch);
      return { success: true };
    },
    timing: (characterID) => {
      const mover = movers.get(characterID);
      const homeward = mover && mover.missionJourney && mover.missionJourney.status === "returning";
      return { jumps: 2, etaMs: homeward ? HOME_ETA_MS : etaMs };
    },
    // Test helpers: the flight's own progress.
    arrive(characterID, destination) {
      const mover = movers.get(characterID);
      mover.currentSystemID = destination.systemID;
      mover.missionJourney = { ...(mover.missionJourney || {}), destination: { ...destination }, status: "arrived" };
      mover.phase = "mission_holding";
      return mover;
    },
    dockAtRally(characterID) {
      // The journey stays with its owner (status arrived): lane A's squad hand-off keeps custody, not the op.
      const mover = movers.get(characterID);
      mover.stationID = STATION_RALLY;
      mover.currentSystemID = SYSTEM_ID;
      mover.phase = "docked";
      if (mover.missionJourney) {
        mover.missionJourney = { ...mover.missionJourney, destination: { systemID: SYSTEM_ID, anchorID: STATION_RALLY }, status: "arrived" };
      }
      return mover;
    },
    startTask(characterID, destination) {
      const rosterEntry = roster.find((entry) => entry.characterID === characterID);
      const mover = movers.get(characterID) || moverOf(rosterEntry || { characterID, homeSystemID: SYSTEM_ID, homeStationID: STATION_HOME });
      mover.currentSystemID = destination.systemID;
      mover.stationID = 0;
      mover.phase = "mission_holding";
      mover.missionJourney = { ownerID: WORK_OWNER(characterID), kind: "corp_work", destination: { ...destination }, status: "arrived" };
      return mover;
    },
  };
}

function fakeSimulation(taskEndsInMs) {
  const begun = [];
  return {
    begun,
    describeMemberWindow: (characterID) => ({
      nextWindowInSeconds: Math.round(taskEndsInMs / 1000),
      inProgress: null,
      onOp: null,
      // The window the op's hold cut: the pilot's pre-op work is over, its old point is no target (G6).
      lastWindow: { activity: "mining", cutByOp: "op" },
    }),
    beginOp(characterID, opID, atMs) {
      const cutAtMs = Number(atMs) + taskEndsInMs;
      begun.push({ characterID, opID, atMs, cutAtMs });
      return { success: true, data: { cutAtMs } };
    },
    endOp: () => ({ success: true, data: { held: false } }),
  };
}


// Strict career admission: simulation.holdOf makes it strict; the career saves become durable only when `gate.durable`.
function build({ roster = [member(90000010, "Pilot Ten")], simulation, flightsOptions = {}, gate = { durable: false } } = {}) {
  const flights = fakeFlights(roster, flightsOptions);
  const lines = [];
  const holders = new Map();
  const ledger = {
    claim: (corp, id, hold) => { holders.set(id, hold); return { success: true }; },
    release: (corp, id) => { holders.delete(id); return { success: true }; },
    holder: (corp, id) => holders.get(id) || null,
    list: () => [],
  };
  const active = roster.map((entry) => ({ ...entry, state: "active" }));
  const repo = memoryRepo();
  for (const entry of active) repo.write("playerCorpMembers", `/members/${entry.characterID}`, entry);
  const store = { ...createPlayerCorpMemberStore({ repo }), captureCareerPersistence: () => ({ success: true, isDurable: () => gate.durable === true }),
    promptCareerPersistence() {},
    // Once the saves are durable the readers answer what the strict admission needs (current == persisted).
    readCareerOpPoint: (corp, opID) => (gate.durable === true && ref.harness
      ? { success: true, found: true, data: ref.harness.ops.getOp(corp, opID), isCurrent: () => true } : { success: false, found: false }),
    readCareerSimulationPoint: (characterID) => {
      if (gate.durable !== true || !ref.harness) return { success: false, found: false };
      const op = ref.harness.ops.getOp(CORP_ID, ref.opID);
      const attendee = op && op.attendees[characterID];
      return { success: true, found: true, isCurrent: () => true, data: { characterID, corporationID: CORP_ID, pending: null,
        settledThroughMs: Number.MAX_SAFE_INTEGER, hold: { ref: "op:" + ref.opID, kind: "op", cutAtMs: attendee && attendee.joinedAtMs } } };
    } };
  const ref = { harness: null, opID: null };
  const sim = simulation || fakeSimulation(0);
  const harness = buildOps({
    roster: active, repo, store, corpFlights: flights, flightsEnabled: () => true, ledger,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error() {} },
    stagingStationOf: () => STATION_RALLY, stationSystemOf: () => SYSTEM_ID,
    simulation: { holdOf() {}, readAdmissionCutAcknowledgement: () => ({ success: true, durable: gate.durable === true }), ...sim },
  });
  ref.harness = harness;
  return { ...harness, flights, lines, gate, ref };
}

function draftAndCall(harness, request = {}) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0, ...request });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  if (harness.ref) harness.ref.opID = opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return { opID, op: called.data.op };
}

function startMiner(harness) {
  const id = harness.roster[0].characterID;
  harness.flights.startTask(id, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  return id;
}

test("J1 admission pending: a pilot cut from its work still flies HOME first (leg 1), then to the rally (leg 2)", () => {
  const h = build();
  const id = startMiner(h);
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  assert.equal(h.flights.calls.returnHome.length, 1, "leg 1 is ordered while the admission waits");
  const straight = [...h.flights.calls.divert, ...h.flights.calls.assign].filter((e) => e.destination.anchorID === STATION_RALLY);
  assert.equal(straight.length, 0, "no straight flight from the belt to the rally while the admission waits");
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].rallyStage, "home");
  h.flights.dockHome(id);
  advanceTo(h, opID, h.clock.nowMs + 6 * MINUTE);
  assert.equal(h.flights.calls.dockAt.length, 1, "the home leg is berthed (offloaded) first");
  assert.equal(h.flights.calls.assign.length, 1, "leg 2: one flight to the rally");
  assert.equal(h.ops.getOp(CORP_ID, opID).status, "rallying", "the op does not start before the admission");
});

test("J1 admission pending: a refused rally flight keeps the batch-1 reason and its since-clock, and retries", () => {
  const h = build({ flightsOptions: { refuseAssign: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" } });
  const id = h.roster[0].characterID;
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs + MINUTE);
  const attendee = h.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(attendee.rallyError, "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE");
  assert.ok(attendee.rallyErrorSinceMs > 0, "the refusal clock (batch 1 B2) runs while the admission waits too");
  assert.ok(attendee.rallyRetryAtMs > h.clock.nowMs - 1, "retry is booked");
});

test("J2 end to end: admission pending -> rally issued -> admission proves -> pilot staged on landing, one assign, one claim", () => {
  const h = build();
  const id = h.roster[0].characterID;
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs + MINUTE);
  assert.equal(h.flights.calls.assign.length, 1, "issued while the admission waits");
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling");
  h.gate.durable = true;
  h.flights.dockAtRally(id);
  advanceTo(h, opID, h.clock.nowMs + 10 * MINUTE);
  advanceTo(h, opID, h.clock.nowMs + 10 * MINUTE);
  const op = h.ops.getOp(CORP_ID, opID);
  assert.ok(["staged", "on_op", "docked"].includes(op.attendees[id].state) || op.status === "running", `admitted: pilot staged (state ${op.attendees[id].state}, op ${op.status})`);
  assert.equal(h.flights.calls.assign.length, 1, "no second assign");
  assert.equal(h.flights.calls.claim.length, 1, "no second claim");
});

// ---- J3/J4: the rally ETA view ----

function etaOf(h, opID, id) {
  const described = h.ops.describe({ ...h.base, characterID: h.base.requestedByCharacterID }).data.ops.find((o) => o.opID === opID);
  return described.attendees.find((a) => a.characterID === id).eta;
}

test("J3 pilot on its offload leg: ETA = rest of the home leg + planned home->rally, labelled 'after unloading' (priced from the home berth)", () => {
  const h = build();
  const id = startMiner(h);
  const asked = [];
  h.flights.plannedTiming = (characterID, destination, from) => { asked.push({ destination, from }); return { etaMs: 7 * MINUTE }; };
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].rallyStage, "home");
  const eta = etaOf(h, opID, id);
  assert.equal(eta.seconds, (4 + 7) * 60, "home rest + home->rally, not the single-leg number");
  assert.equal(eta.afterUnloading, true);
  assert.ok(asked.length > 0 && asked.every((a) => a.from && a.from.fromStationID === STATION_HOME), "priced from the home berth");
});

test("J3 no home->rally price: the ETA is unknown, never the understated single-leg number", () => {
  const h = build();
  const id = startMiner(h);
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  const eta = etaOf(h, opID, id);
  assert.equal(eta.seconds, null);
});

test("J4 a refusal reason wins over the planned price", () => {
  const h = build({ flightsOptions: { refuseAssign: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" } });
  const id = h.roster[0].characterID;
  h.flights.plannedTiming = () => ({ etaMs: 7 * MINUTE });
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs + MINUTE);
  const eta = etaOf(h, opID, id);
  assert.equal(eta.reason, "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE");
  assert.equal(eta.seconds, null);
});

// ---- Opus join review round 2 ----

test("C1 a refused HOME leg shows its reason on the card, never the old belt journey as 'arrived'", () => {
  const h = build();
  const id = startMiner(h);
  h.flights.returnHome = () => ({ success: false, errorMsg: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" });
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].rallyError, "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE");
  const eta = etaOf(h, opID, id);
  assert.notEqual(eta.kind, "arrived", JSON.stringify(eta));
  assert.equal(eta.reason, "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE");
});

test("C2 a home leg that never ends does not hold the op in rallying for ever: the pilot leaves after 2x planned (min 10 min)", () => {
  const h = build({ gate: { durable: true } });
  const id = startMiner(h);
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  for (let i = 0; i < 8; i += 1) advanceTo(h, opID, h.clock.nowMs + MINUTE);
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "inside the bound (planned 4 min -> 10 min floor): still on its home leg");
  for (let i = 0; i < 6; i += 1) advanceTo(h, opID, h.clock.nowMs + MINUTE);
  const op = h.ops.getOp(CORP_ID, opID);
  assert.notEqual(op.attendees[id].state, "travelling", "left the op after the bound");
  assert.notEqual(op.status, "rallying", `op ${op.status}`);
  assert.ok(op.events.some((e) => e.text.includes("did not get home") && e.text.includes("goes on without")), JSON.stringify(op.events));
  assert.equal(op.attendees[id].flightReleasePending === true || op.attendees[id].returnFlightReleased === true, true);
  for (let i = 0; i < 4; i += 1) advanceTo(h, opID, h.clock.nowMs + MINUTE);
  assert.equal(h.flights.get(id).opID, null, "T2: the pilot's own claim is released when it leaves (B2 / leg-1 exit), not kept until the op closes");
});

test("R1 issueOnly: while the admission waits a refused pilot is not ejected and a pilot already at the rally is not staged", () => {
  const h = build({ flightsOptions: { refuseAssign: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" } });
  const id = h.roster[0].characterID;
  const { opID } = draftAndCall(h);
  for (let i = 0; i < 15; i += 1) advanceTo(h, opID, h.clock.nowMs + MINUTE);
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "never ejected (B2) while the admission waits");
  h.gate.durable = true;
  advanceTo(h, opID, h.clock.nowMs + MINUTE);
  assert.notEqual(h.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "the stale B2 clock ejects it once admitted");
});

test("R1b issueOnly: a pilot that is already at the rally (eta 0) is issued, not staged, while the admission waits", () => {
  const h = build();
  const id = h.roster[0].characterID;
  h.flights.timing = () => ({ jumps: 0, etaMs: 0 });
  const mover = h.flights.ensure(h.roster[0]);
  mover.stationID = STATION_RALLY; mover.currentSystemID = SYSTEM_ID; mover.phase = "docked";
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs + MINUTE);
  const a = h.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(a.state, "travelling", "staging stays behind the admission");
  assert.ok(!a.stagedAtMs, "no staged stamp: the op view projects a staged pilot as travelling, so the stamp is the proof");
  assert.notEqual(a.projectedFromState, "staged", "not staged underneath");
  assert.ok(a.rallyIssuedAtMs > 0, "but the flight is issued");
  assert.equal(a.etaAtMs, a.rallyIssuedAtMs, "the eta-0 (already at the rally) path was the one taken");
  assert.equal(h.flights.calls.assign.length, 0, "nothing to fly");
});

test("R4 the ops module exposes claimState (the flight composition reads it to clear stale claims)", () => {
  const h = build();
  const { opID } = draftAndCall(h);
  assert.equal(typeof h.ops.claimState, "function");
  assert.equal(h.ops.claimState(CORP_ID, opID), "open");
  assert.equal(h.ops.claimState(CORP_ID, "no-such-op"), "unknown");
});

test("T3 a pilot given up on for a late home leg: the card says the trip home took too long, not 'order was refused'", () => {
  const h = build({ gate: { durable: true } });
  const id = startMiner(h);
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  for (let i = 0; i < 14; i += 1) advanceTo(h, opID, h.clock.nowMs + MINUTE);
  const described = h.ops.describe({ ...h.base, characterID: h.base.requestedByCharacterID }).data.ops.find((o) => o.opID === opID);
  const shown = described.attendees.find((a) => a.characterID === id);
  assert.match(shown.presence.text, /^Left op: its trip home took too long$/, shown.presence.text);
  assert.ok(!/refused/.test(shown.presence.text));
});

// P5 A1 (17 Dec): a member NOT at home whose work window was not cut (an industry delivery left it elsewhere) was sent
// straight to the rally from where it sat and refused for good (JOURNEY_HOME_NOT_ON_ROUTE x13, op 16). RED on dfdac5fbc.
test("P5 A1: a member away from home with no cut work window gets the HOME leg first, then the rally", () => {
  const h = build({ simulation: { ...fakeSimulation(0), describeMemberWindow: () => ({ nextWindowInSeconds: 0, inProgress: null, onOp: null, lastWindow: null }) } });
  const id = h.roster[0].characterID;
  const mover = h.flights.ensure(h.roster[0]);
  mover.currentSystemID = WORK_SYSTEM;   // away from its home system
  mover.stationID = 60001234;
  mover.phase = "docked";
  const { opID } = draftAndCall(h);
  advanceTo(h, opID, h.clock.nowMs);
  const toRally = [...h.flights.calls.divert, ...h.flights.calls.assign].filter((e) => (e.destination || e.request.destination).anchorID === STATION_RALLY);
  assert.equal(toRally.length, 0, "no direct flight to the rally from the other system");
  assert.equal(h.flights.calls.assign.length, 1, "one flight was ordered");
  assert.equal(h.flights.calls.assign[0].request.destination.anchorID, STATION_HOME, "the home leg");
  assert.equal(h.ops.getOp(CORP_ID, opID).attendees[id].rallyStage, "home");
});
