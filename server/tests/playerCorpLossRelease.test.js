"use strict";

require("./helpers/testEnv")();

// Item 87 fixR13b (owner 10 Dec): ONE shared release-on-loss path. A member that loses its ship releases every task
// the ship was on (op claim / draft / rally, wing, mining/combat/explore/logistics window, mission duty, courier and
// center haul trip, work trip) the same way, books nothing itself, and takes its next task only after a refit.
//
// The rows drive the REAL composition + REAL corp flight engine + REAL wings module + REAL work trips (the objects
// wiring.js builds); only the store rows, the journey engine and the repo are fakes (the A2/wings-wiring harness).
// Each row is shown RED by removing the release step it pins (mutation bites in the handoff).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
const {
  createCorpFlightComposition, createCorpWingsBridge, createCorpWingLossHook,
} = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
const { createLossRelease } = require("../src/_secondary/playerCorporations/playerCorpLossRelease");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");
const { createMemberLedger, PLANNING_TABLE } = require("../src/_secondary/playerCorporations/members/memberLedger");
const fakes = require("./helpers/playerCorp/piFakes");

const T0 = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const WINDOW_MS = 20 * MINUTE;
const HOME_SYSTEM = 30_000_142;
const CENTER_A = 60_003_760;
const CENTER_B = 60_003_761;
const BELT = 40_009_001;
const CORP = 98_000_001;

function broadcast(value) { return value == null ? null : JSON.parse(JSON.stringify(value)); }

// The route book over a one-hop map (home -> duty), like the A2 rows.
function routeBook(now) {
  return createCorpRouteBook({
    getShortestPath: (from, to) => [Number(from), Number(to)],
    gateBetween: (from, to) => ({ sourceGateID: 50_000_000 + Number(from), destinationGateID: 50_000_000 + Number(to) }),
    now,
  });
}

// The production pieces wiring.js assembles, with only the store rows and the
// journey engine replaced: the REAL corp flight foundation + the REAL
// composition (which builds the wings module and drives it at window starts).
function build({ members, rows, travel, isEnabled = () => true, log = null, nowMs = T0, basePlacement = null, ownerPorts = {} }) {
  const membersById = new Map(members.map((member) => [Number(member.characterID), member]));
  // Item 87 fixC2 (RV-87 61): how many rows the composition reads in a wave.
  const reads = { listMembers: 0, getSimulation: 0 };
  const store = {
    getMember: (id) => membersById.get(Number(id)) || null,
    getSimulation: (id) => { reads.getSimulation += 1; return rows.get(Number(id)) || null; },
    saveSimulation: (row) => { rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    listMembers: ({ corporationID } = {}) => {
      reads.listMembers += 1;
      return [...membersById.values()]
        .filter((member) => !corporationID || Number(member.corporationID) === Number(corporationID))
        .map(broadcast);
    },
  };
  let flights = null;
  const journeys = {
    assign(flightID, spec, at) {
      travel.assign.push({ flightID, spec: broadcast(spec), at });
      const mover = flights.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = {
        ownerID: spec.ownerID, kind: spec.kind, destination: broadcast(spec.destination),
        status: "outbound", systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0,
      };
      mover.nextTransitionAtMs = at + 1_000;
      // The real journey's first tick leaves the berth; a window that ends right
      // after its start flies home from space (fixR9w rows read it).
      mover.phase = "mission_transit";
      return { success: true };
    },
    divert(flightID, ownerID, destination, at) {
      travel.divert.push({ flightID, ownerID, destination: broadcast(destination), at });
      return { success: true };
    },
    returnHome(flightID, ownerID, at) {
      travel.returnHome.push({ flightID, ownerID, at });
      const mover = flights.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (mover) { mover.phase = "mission_returning"; mover.nextTransitionAtMs = at + 1_000; }
      return { success: true };
    },
    timing: () => ({ etaMs: 10 * MINUTE, jumps: 1, stepMs: 60_000 }),
    pathTo: (source, target) => [Number(source), Number(target)],
    tick() { return false; },
  };
  flights = createCorpFlights({
    ownerPorts,
    createTravel: () => ({ journeys }),
    getMember: (id) => membersById.get(Number(id)) || null,
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    identity: {
      actorOf: (mover) => corpActorShape(membersById.get(Number(mover && mover.characterID)) || {}),
      fittedShipOf: () => null,
    },
    now: () => nowMs,
    log,
  });
  const composition = createCorpFlightComposition({
    flights, store, routes: routeBook(() => nowMs), now: () => nowMs, log,
    // wiring.js: the switch is playerCorpFlightsEnabled, read at call time.
    wingsEnabled: isEnabled,
    // wiring.js: the corp CENTER of a member (operation centers / basePlacement),
    // not its home station (RV-87 60(b)).
    ...(basePlacement ? { basePlacement } : {}),
  });
  return { store, flights, composition, membersById, reads };
}

function member(characterID, careerRole, centerID) {
  return {
    characterID, corporationID: CORP, allianceID: 0, state: "active", careerRole,
    homeSystemID: HOME_SYSTEM, homeStationID: centerID,
    activeHullID: `h-${characterID}`, hangar: [{ hullID: `h-${characterID}`, typeID: 602 }],
  };
}

// A member row with its window OPEN at `at` (the shape the simulation saves at
// the window start before it calls the flight layer: withIntent -> windowIntent).
function openWindow(rows, characterID, serial, startMs = T0, endMs = T0 + WINDOW_MS, planned = null) {
  const row = {
    characterID, serial, settledThroughMs: startMs,
    flight: {
      windowIntent: {
        serial, key: `pcs:${characterID}:${serial}`, takenAtMs: startMs,
        windowStartMs: startMs, windowEndMs: endMs,
        // The frozen plan the window start saved (the flight reads its
        // belt/anchor from it; a window without a work plan flies nothing).
        planned: planned || { activity: "mining", systemID: HOME_SYSTEM, siteID: BELT, beltID: BELT },
      },
    },
  };
  rows.set(Number(characterID), row);
  return row;
}

// The production role-window call the simulation makes for a combat/explorer/
// logistics member (playerCorpSimulation.js: roles.startForMember(member, ...)).
function startRole(composition, membersById, rows, characterID, systemID, at = T0) {
  const memberRow = rows.get(Number(characterID));
  return composition.roles().startForMember(membersById.get(Number(characterID)), {
    member: membersById.get(Number(characterID)), row: memberRow,
    windowStartMs: T0, windowEndMs: T0 + WINDOW_MS, systemID, activity: "ratting", at,
  });
}

// The one production window-start call the simulation makes for a miner
// (playerCorpSimulation.js: minerFlight.beginWindow({member,row,intent,at})).
function startMiner(composition, membersById, rows, characterID, at = T0) {
  const memberRow = rows.get(Number(characterID));
  return composition.miner().beginWindow({
    member: membersById.get(Number(characterID)),
    row: memberRow,
    intent: memberRow.flight.windowIntent,
    at,
  });
}


const DUTY_SYSTEM = 30_000_144;
const DUTY_STATION = 60_003_770;
const AGENT_STATION = 60_003_771;

function wingOf(composition, characterID) {
  return composition.wings().get(characterID);
}

function releaseOf(h, extra = {}) {
  return createLossRelease({
    flights: () => h.flights,
    wings: () => createCorpWingsBridge(() => h.composition),
    ...extra,
  });
}

function setup(members, { role } = {}) {
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const entry of members) openWindow(rows, entry.characterID, 1);
  return { ...h, rows, travel };
}

// What a flight must look like once its ship is gone: no journey, plan, route, rally point or claim; berthed.
function assertClean(h, rows, id, label) {
  const mover = h.flights.get(id);
  if (!mover) return; // no flight at all is clean too
  assert.equal(mover.missionJourney, null, `${label}: no journey`);
  assert.equal(mover.intent, null, `${label}: no window plan`);
  assert.equal(mover.corpRoute, null, `${label}: no route`);
  assert.equal(mover.capsuleerDestination, null, `${label}: no rally/duty point`);
  assert.equal(mover.opID, null, `${label}: no op claim`);
  assert.equal(mover.phase, "docked", `${label}: berthed`);
  const saved = (rows.get(id) || {}).flight || {};
  assert.equal(saved.missionJourney == null, true, `${label}: the saved row has no journey`);
  assert.equal(saved.intent == null, true, `${label}: the saved row has no plan`);
  assert.equal(saved.opID == null, true, `${label}: the saved row has no op claim`);
}

test("R60 wing: a member that loses its ship leaves the wing; the others keep it; NO loss row is added by the release", () => {
  const members = [member(201, "miner", CENTER_A), member(202, "miner", CENTER_A), member(203, "miner", CENTER_A)];
  const h = setup(members);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, h.rows, id);
  assert.equal(h.flights.get(201).actorIDs.length, 3, "the wing flies");
  const wings = h.composition.wings();
  const lossesBefore = wings.status().losses;
  // the bridge's onMemberLost is the loss BOOKING hook: the release must never call it.
  const bridge = createCorpWingsBridge(() => h.composition);
  const guarded = { breakForOp: (...args) => bridge.breakForOp(...args), onMemberLost: () => { throw new Error("release called onMemberLost"); } };
  const done = createLossRelease({ flights: () => h.flights, wings: () => guarded }).release(h.membersById.get(202), { name: "Venture" }, T0 + MINUTE);
  assert.ok(done.includes("wing"), `released: ${done.join(",")}`);
  assert.deepEqual(wingOf(h.composition, 201).members.map((entry) => entry.characterID), [201, 203], "the wing continues without it");
  assert.notEqual(h.flights.get(202), h.flights.get(201), "no longer on the wing's flight");
  assert.equal(h.rows.get(202).flight.wingLeadID, undefined, "no wing pointer left");
  assert.equal(wings.status().losses, lossesBefore, "no loss tripKey recorded by the release (the existing booking is the only one)");
});

test("R61 wing LEAD lost: the others re-form under a new lead and the lost lead's own flight is clean", () => {
  const members = [member(201, "miner", CENTER_A), member(202, "miner", CENTER_A), member(203, "miner", CENTER_A)];
  const h = setup(members);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, h.rows, id);
  const done = releaseOf(h).release(h.membersById.get(201), null, T0 + MINUTE);
  assert.ok(done.includes("wing"), `released: ${done.join(",")}`);
  assert.deepEqual(wingOf(h.composition, 202).members.map((entry) => entry.characterID), [202, 203]);
  assertClean(h, h.rows, 201, "lost lead");
  assert.equal(h.flights.get(202).actorIDs.includes(201), false);
});

for (const [name, role, activity, mission] of [
  ["R62 mining window", "miner", null, null],
  ["R63 combat window", "combat", "ratting", null],
  ["R64 explorer window", "explorer", "exploration", null],
  ["R65 logistics (salvage) window", "logistics", "salvage", null],
  ["R66 mission duty", "combat", "ratting", { agentID: 11, agentSystemID: DUTY_SYSTEM, agentStationID: AGENT_STATION }],
]) {
  test(`${name}: a lost ship ends the window's journey, plan and route; nothing of the old window is left to resume`, () => {
    const members = [member(210, role, CENTER_A)];
    const h = setup(members);
    const started = role === "miner"
      ? startMiner(h.composition, h.membersById, h.rows, 210)
      : h.composition.roles().startForMember(members[0], {
        member: members[0], row: h.rows.get(210), windowStartMs: T0, windowEndMs: T0 + WINDOW_MS,
        systemID: HOME_SYSTEM, activity, at: T0, ...(mission ? { mission } : {}),
      });
    assert.equal(started.success, true, started.errorMsg);
    const flying = h.flights.get(210);
    assert.ok(flying && flying.missionJourney && (role === "miner" || flying.intent), "the window flies (journey, and a plan for the role windows)");
    const done = releaseOf(h).release(members[0], { name: "Venture" }, T0 + MINUTE);
    assert.ok(done.includes("flight"), `released: ${done.join(",")}`);
    assertClean(h, h.rows, 210, name);
  });
}

test("R67 op rally + draft: a member claimed by an op and sent to its rally is free of the claim, the rally and the draft when its ship is lost", () => {
  const members = [member(220, "miner", CENTER_A)];
  const h = setup(members);
  startMiner(h.composition, h.membersById, h.rows, 220);
  assert.equal(h.flights.claimOp(220, 77).success, true);
  assert.equal(h.flights.divert(220, "x", { systemID: DUTY_SYSTEM, anchorID: DUTY_STATION }, T0).success, true);
  assert.equal(h.composition.heldByOp(220), true, "held by the op before the loss");
  const done = releaseOf(h).release(members[0], null, T0 + MINUTE);
  assert.ok(done.includes("op-claim"), `released: ${done.join(",")}`);
  assert.equal(h.composition.heldByOp(220), false, "not held by the op after it");
  assertClean(h, h.rows, 220, "op rally");
});

for (const [name, kind, fromSystemID, toSystemID, toStationID] of [
  ["R68 courier trip", "courier", HOME_SYSTEM, DUTY_SYSTEM, DUTY_STATION],
  ["R69 center haul trip", "center_haul_out", HOME_SYSTEM, DUTY_SYSTEM, DUTY_STATION],
]) {
  test(`${name}: the trip's flight ends with the lost ship (the trip's own settle books and releases its hold)`, () => {
    const members = [member(230, "industrialist", CENTER_A)];
    const h = setup(members);
    const planned = h.composition.planTrip({ characterID: 230, kind, fromSystemID, toSystemID, toStationID, at: T0 });
    assert.ok(planned && planned.success !== false, `trip planned: ${JSON.stringify(planned)}`);
    assert.ok(h.flights.get(230).missionJourney, "the trip flies");
    const done = releaseOf(h).release(members[0], { name: "Hauler" }, T0 + MINUTE);
    assert.ok(done.includes("flight"), `released: ${done.join(",")}`);
    assertClean(h, h.rows, 230, name);
  });
}

test("R70 work trip: a member that loses its ship on a work trip ends the trip, its hold goes, and it is not sent out again", () => {
  const repo = fakes.memoryRepo();
  const ledger = createMemberLedger({ repo, table: PLANNING_TABLE });
  const moves = [];
  let docked = true;
  const trips = createWorkTrips({
    repo, table: PLANNING_TABLE, ledger,
    startMove: (characterID, target, options) => { moves.push({ characterID, target, options }); return { success: true }; },
    whereIs: () => (docked ? { docked: true, stationID: 60_000_001 } : { docked: false }),
    jumpsBetween: () => 2, systemOf: () => 30_000_002, now: () => T0,
  });
  trips.handle("work", async () => ({ success: true }));
  const started = trips.start(CORP, { memberID: 240 }, { toStationID: 60_000_002, ref: "trip:a", label: "Work trip", then: { action: "work", payload: null } });
  assert.equal(started.success, true, started.errorMsg);
  assert.equal(ledger.holder(CORP, 240).kind, "travel", "the trip holds the member");
  docked = false; // flying out; then the ship is lost
  const done = createLossRelease({ workTrips: () => trips }).release({ characterID: 240, corporationID: CORP }, null, T0);
  assert.ok(done.includes("work-trip"), `released: ${done.join(",")}`);
  assert.equal(trips.tripOf(CORP, 240), null, "no trip record");
  assert.equal(ledger.holder(CORP, 240), null, "no travel hold");
  // the pod lands at the member's base: a stale "out" trip would send the ship-less member out again.
  docked = true;
  const before = moves.length;
  return trips.tick(CORP).then(() => assert.equal(moves.length, before, "no new move for the ship-less member"));
});

test("R71 booked once: the release books nothing; the loss tripKey of a killed-in-flight member stays ONE; release twice is a no-op", () => {
  const members = [member(201, "miner", CENTER_A), member(202, "miner", CENTER_A), member(203, "miner", CENTER_A)];
  const h = setup(members);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, h.rows, id);
  const marked = [];
  const hook = createCorpWingLossHook({
    getComposition: () => h.composition,
    markHullLost: (characterID, info) => { marked.push(characterID); return { success: true }; },
    hullOf: () => ({ typeID: 602 }),
  });
  hook(h.flights.get(201), 203, T0 + 5 * MINUTE); // the existing booking path: marker + wing loss row
  const wings = h.composition.wings();
  assert.equal(wings.status().losses, 1, "one loss row from the existing booking");
  const release = releaseOf(h);
  const first = release.release(h.membersById.get(203), null, T0 + 6 * MINUTE);
  const second = release.release(h.membersById.get(203), null, T0 + 7 * MINUTE);
  assert.equal(wings.status().losses, 1, "still ONE loss row after the release");
  assert.deepEqual(marked, [203], "the 73c marker was booked once (by the existing hook, not by the release)");
  assert.equal(first.includes("wing"), false, "the killed member was already out of the wing (nothing to release twice)");
  assert.deepEqual(second, [], "the second release finds nothing");
  // structural: the module is built with no money dep and calls none.
  const text = fs.readFileSync(path.join(__dirname, "../src/_secondary/playerCorporations/playerCorpLossRelease.js"), "utf8")
    .split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.ok(text.includes("breakForOp"), "the scan sees the module's real code");
  for (const banned of ["onMemberLost", "treasury", "wallet", "recordLoss", "payout", "ledger.claim", "fileClaim", "settle"]) {
    assert.equal(text.includes(banned), false, `the release code never touches ${banned}`);
  }
});

test("R72 wiring: the member service's onMemberLost runs the shared release AFTER the booking, built from the live flights, wings and work trips", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  const start = source.indexOf("onMemberLost: (member, hull) => {");
  assert.ok(start > 0, "the scan finds the listener (not vacuous)");
  const body = source.slice(start, source.indexOf("opPresence:", start));
  const booked = body.indexOf("treasury.recordLoss(");
  const released = body.indexOf("lossRelease.release(member, hull)");
  assert.ok(booked > 0 && released > booked, "release is called after the existing booking");
  const build = source.slice(source.indexOf("const lossRelease = createLossRelease({"), source.indexOf("const service = createPlayerCorpMemberService({"));
  assert.ok(build.includes("flights: () => (activeCorpFlightComposition"), "built from the live flights");
  assert.ok(build.includes("wings: () => activeCorpWings"), "built from the wings bridge");
  assert.ok(build.includes("workTrips: () => workTripsView"), "built from the work trips");
  assert.ok(/workTripsView = built\.workTrips/.test(source), "the work trips are handed over after the plans are built");
  assert.ok(/marketPage, workTrips: workTripsOut \};/.test(source) && /workTripsOut = workTrips;/.test(source), "buildPlanning returns the work trips it built");
  for (const banned of ["treasury", "wallet", "recordLoss", "programs"]) {
    assert.equal(build.includes(banned), false, `the release is built with no ${banned} dep`);
  }
});
