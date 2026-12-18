"use strict";

// Item 87 P1, lane A2: the miner's real flight and the hauler/relocation/pod
// mover. These are the pieces that sit ON the frozen corp flight foundation
// (createCorpFlights, 6b133e1a9) - the foundation's own rows live in
// corpFlightsFoundation.test.js.
//
// Rows (each must bite when the behaviour is reverted):
//  - the corp route book gives a mover the plain gate path and a home anchor
//    on its own route (revert -> no route, assign fails JOURNEY_HOME_NOT_ON_ROUTE);
//  - a hauler's trip arrival is the FLIGHT's estimate, never the old
//    TRIP_BASE_MS/TRIP_PER_JUMP_MS clock, and a courier's travelling record
//    follows it (RED on the old clock: the flight row below shows the clock);
//  - only a docked mover is dispatched (an in-flight mover is refused, so the
//    caller keeps its old clock once, never two flights);
//  - a miner's window intent flies the mover to the intent's belt/anomaly
//    anchor and an invalid/absent intent never orders a flight (the window
//    books virtually under the same key);
//  - C3: a kill booked on the open window survives the earlier window's
//    settle and is cleared only by the window it names;
//  - Q6: a flying member is in space at its flight's system and a docked one
//    at the flight's berth (presence from the flight, not the home station).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
const { createCorpHaulMover } = require("../src/_secondary/playerCorporations/playerCorpFlightHaul");
const { createCorpMinerFlights } = require("../src/_secondary/playerCorporations/playerCorpFlightMiner");
const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
const { createCouriers } = require("../src/_secondary/playerCorporations/jobs/couriers");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const T0 = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const HOME_SYSTEM = 30_000_142;
const VIA_SYSTEM = 30_000_144;
const DUTY_SYSTEM = 30_000_146;
const HOME_STATION = 60_003_760;
const DUTY_STATION = 60_003_761;
const BELT_ID = 40_009_001;
const MEMBER = 2_129_000_114;

// The plain shortest path: home -> via -> duty (and back).
function shortestPath(from, to) {
  const systems = [HOME_SYSTEM, VIA_SYSTEM, DUTY_SYSTEM];
  const a = systems.indexOf(Number(from));
  const b = systems.indexOf(Number(to));
  if (a < 0 || b < 0) return [];
  return a <= b ? systems.slice(a, b + 1) : systems.slice(b, a + 1).reverse();
}

function routeBook() {
  return createCorpRouteBook({
    getShortestPath: shortestPath,
    gateBetween: (from, to) => ({ sourceGateID: 50_000_000 + Number(from), destinationGateID: 50_000_000 + Number(to) }),
  });
}

// The frozen createCorpFlights surface these modules use, with the flight's
// own ETA (livingMissionJourney.timing) faked to ten minutes.
function fakeFlights({ etaMs = 10 * MINUTE, timing = true, v2TimingMs = null } = {}) {
  const movers = new Map();
  const calls = { assign: [], returnHome: [], setMember: [], roles: [], dockAt: [] };
  function mover(characterID = MEMBER, extra = {}) {
    const entry = {
      flightID: `corp:${characterID}`,
      characterID,
      leadCharacterID: characterID,
      members: [{ characterID, tripKey: "", killed: null }],
      phase: "docked",
      materialized: false,
      entityIDs: [],
      currentSystemID: HOME_SYSTEM,
      homeSystemID: HOME_SYSTEM,
      homeStationID: HOME_STATION,
      routeID: "",
      ...extra,
    };
    movers.set(Number(characterID), entry);
    return entry;
  }
  const flights = {
    get: (id) => movers.get(Number(id)) || null,
    assign(characterID, spec, at) {
      calls.assign.push({ characterID: Number(characterID), spec, at });
      const entry = movers.get(Number(characterID));
      if (entry) { entry.phase = "mission_waiting"; entry.missionJourney = { ownerID: spec.ownerID }; }
      return { success: true };
    },
    returnHome(characterID, ownerID, at) {
      calls.returnHome.push({ characterID: Number(characterID), ownerID, at });
      const entry = movers.get(Number(characterID));
      if (entry) entry.phase = "mission_returning";
      return { success: true };
    },
    setMember(characterID, memberID, fields) {
      calls.setMember.push({ characterID: Number(characterID), memberID: Number(memberID), fields });
      const entry = movers.get(Number(characterID));
      const member = entry && entry.members.find((line) => line.characterID === Number(memberID));
      if (member) Object.assign(member, fields);
      return { success: true };
    },
    registerRole(role, handlers) { calls.roles.push({ role, handlers }); return handlers; },
    // Interface v2: public journey clock and berth transitions (opt-in here so
    // the v1 fallbacks stay under test).
    ...(v2TimingMs == null ? {} : { timing: () => ({ etaMs: v2TimingMs, jumps: 2 }) }),
    dockAt(characterID, stationID, at) {
      calls.dockAt.push({ characterID: Number(characterID), stationID, at });
      const entry = movers.get(Number(characterID));
      if (!entry) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
      if (entry.missionJourney && !["arrived", "returned"].includes(String(entry.missionJourney.status || ""))) {
        return { success: false, errorMsg: "CORP_FLIGHT_IN_TRANSIT" };
      }
      entry.lastMissionJourney = entry.missionJourney ? { ...entry.missionJourney, status: "arrived" } : null;
      entry.missionJourney = null;
      entry.phase = "docked";
      entry.stationID = Number(stationID) || entry.stationID;
      entry.nextTransitionAtMs = 0;
      return { success: true };
    },
    _testing: {
      travel: () => ({ journeys: { timing: () => (timing ? { etaMs } : null) } }),
    },
  };
  return { flights, movers, calls, mover };
}

test("the corp route book gives a mover the plain gate path and a home anchor on its own route", () => {
  const book = routeBook();
  const route = book.routeFor({
    characterID: MEMBER, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION,
    dutySystemID: DUTY_SYSTEM, dutyStationID: DUTY_STATION, at: T0,
  });
  assert.ok(route, "a route was made");
  assert.deepEqual(route.systemIDs, [HOME_SYSTEM, VIA_SYSTEM, DUTY_SYSTEM]);
  assert.deepEqual(route.endpointStationIDs, [HOME_STATION, DUTY_STATION]);
  assert.equal(route.kind, "corp");
  assert.equal(route.edges.length, 2, "one gate pair a jump");
  assert.equal(book.getRoute(route.routeID).routeID, route.routeID);
  // The latest route replaces the old one (one per member, bounded memory).
  const next = book.routeFor({ characterID: MEMBER, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, dutySystemID: VIA_SYSTEM });
  assert.equal(book.getRoute(route.routeID), null);
  assert.deepEqual(book.getRoute(next.routeID).systemIDs, [HOME_SYSTEM, VIA_SYSTEM]);
  assert.equal(book.routeFor({ characterID: MEMBER, homeSystemID: HOME_SYSTEM, dutySystemID: 99 }), null, "no path, no route");
  book.forget(MEMBER);
  assert.equal(book.size(), 0);
});

test("a hauler's trip arrival is the flight's own estimate, never the old trip clock (Q6)", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 11 * MINUTE });
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "" };
  movers.set(MEMBER, mover);
  const planned = haul.planTrip({
    characterID: MEMBER, kind: "courier", fromSystemID: HOME_SYSTEM, fromStationID: HOME_STATION,
    toSystemID: DUTY_SYSTEM, toStationID: DUTY_STATION, at: T0,
  });
  assert.equal(planned.success, true, planned.errorMsg);
  // The old clock: 2 min base + 60 s a jump = 4 min over two jumps.
  const oldClockMs = 2 * MINUTE + 2 * MINUTE;
  assert.equal(planned.data.arriveAtMs, T0 + 11 * MINUTE, "the flight's ETA");
  assert.notEqual(planned.data.arriveAtMs, T0 + oldClockMs, "not the old trip clock");
  assert.equal(calls.assign.length, 1);
  assert.deepEqual(calls.assign[0].spec.destination, { systemID: DUTY_SYSTEM, anchorID: DUTY_STATION });
  assert.equal(calls.assign[0].spec.ownerID, `corp_trip:${MEMBER}`);
  assert.deepEqual(planned.data.route, [HOME_SYSTEM, VIA_SYSTEM, DUTY_SYSTEM]);
  assert.equal(mover.routeID, planned.data.routeID, "the mover flies the route the trip recorded");
  assert.ok(mover.corpRoute && mover.corpRoute.routeID === planned.data.routeID,
    "v3: the route rides the mover (persisted on the row before the assign)");
  // The mover is now flying: a second trip is refused (one flight per member).
  const again = haul.planTrip({ characterID: MEMBER, kind: "courier", fromSystemID: HOME_SYSTEM, toSystemID: DUTY_SYSTEM, toStationID: DUTY_STATION });
  assert.equal(again.success, false);
  assert.equal(again.errorMsg, "CORP_FLIGHT_NOT_DOCKED");
  assert.equal(calls.assign.length, 1);
  assert.equal(haul.isFlying(MEMBER), true);
});

test("a mover with no readable ETA is sent home instead of being handed a made-up clock", () => {
  const { flights, movers, calls } = fakeFlights({ timing: false });
  movers.set(MEMBER, { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "" });
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const planned = haul.planTrip({ characterID: MEMBER, kind: "center_haul_out", fromSystemID: HOME_SYSTEM,
    fromStationID: HOME_STATION, toSystemID: DUTY_SYSTEM, toStationID: DUTY_STATION, at: T0 });
  assert.equal(planned.success, false);
  assert.equal(planned.errorMsg, "CORP_FLIGHT_NO_ETA");
  assert.equal(calls.returnHome.length, 1, "the ordered flight is undone");
});

test("a miner's window intent flies to the intent's belt; a window with no work orders no flight (Q8)", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 6 * MINUTE });
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "" };
  movers.set(MEMBER, mover);
  const miner = createCorpMinerFlights({ flights, routes: routeBook(), now: () => T0 });
  const begun = miner.beginWindow({
    member: { characterID: MEMBER, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION },
    row: { characterID: MEMBER, serial: 3 },
    intent: { serial: 3, key: `pcs:${MEMBER}:3`, planned: { activity: "mining", systemID: DUTY_SYSTEM, beltID: BELT_ID, allocations: [] } },
    at: T0,
  });
  assert.equal(begun.success, true, begun.errorMsg);
  assert.deepEqual(calls.assign[0].spec.destination, { systemID: DUTY_SYSTEM, anchorID: BELT_ID });
  assert.equal(calls.assign[0].spec.kind, "corp_work");
  assert.equal(calls.assign[0].spec.ownerID, `corp_work:${MEMBER}`);
  assert.ok(mover.corpRoute && mover.corpRoute.routeID === begun.data.routeID,
    "v3: the miner's route rides the mover (persisted on the row before the assign)");
  assert.equal(begun.data.etaMs, 6 * MINUTE);
  // No work (an idle window) never orders a flight: the window settles virtually.
  const idle = createCorpMinerFlights({ flights, routes: routeBook(), now: () => T0 });
  assert.equal(idle.beginWindow({ member: { characterID: MEMBER }, row: { serial: 4 }, intent: { serial: 4, planned: { activity: "none" } } }).errorMsg, "NO_MINING_INTENT");
  assert.equal(calls.assign.length, 1);
});

test("C3: a kill on the open window survives the earlier settle and is cleared only by the window it names", () => {
  const { flights, movers, calls } = fakeFlights();
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "" };
  movers.set(MEMBER, mover);
  const miner = createCorpMinerFlights({ flights, routes: routeBook(), now: () => T0 });
  // The kill names window 2; window 1 is settling (or already done).
  mover.members[0].killed = { serial: 2, tripKey: `pcs:${MEMBER}:2`, at: T0 };
  assert.equal(miner.killedFor(MEMBER, 1), null, "a later window's kill never makes window 1 lost");
  assert.deepEqual(miner.killedFor(MEMBER, 2), mover.members[0].killed);
  // Window 1's finish must not clear it.
  assert.equal(miner.clearKill(MEMBER, 1).success, false);
  assert.equal(miner.killedFor(MEMBER, 2).tripKey, `pcs:${MEMBER}:2`);
  assert.equal(calls.setMember.length, 0);
  // Window 2's finish clears exactly it, through the re-reading writer.
  assert.equal(miner.clearKill(MEMBER, 2).success, true);
  assert.equal(mover.members[0].killed, null);
  assert.equal(calls.setMember.length, 1);
  assert.deepEqual(calls.setMember[0].fields, { killed: null });
});

test("a closed window's flight flies home; a docked one is left alone", () => {
  const { flights, movers, calls } = fakeFlights();
  movers.set(MEMBER, { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "docked", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "" });
  const miner = createCorpMinerFlights({ flights, routes: routeBook(), now: () => T0 });
  assert.equal(miner.endWindow(MEMBER, T0).docked, true);
  assert.equal(calls.returnHome.length, 0);
  movers.get(MEMBER).phase = "mission_waiting";
  miner.endWindow(MEMBER, T0);
  assert.equal(calls.returnHome.length, 1);
  assert.equal(calls.returnHome[0].ownerID, `corp_work:${MEMBER}`);
});

// Interface v2: the return from the previous window ARRIVED and left the mover
// holding at its berth. beginWindow must berth it (dockAt) before assigning the
// next window, or a miner could fly exactly one window per process lifetime.
test("a miner whose last window's return arrived is berthed home and flies the next window", () => {
  const { flights, movers, calls } = fakeFlights();
  movers.set(MEMBER, { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "mission_holding", materialized: false,
    entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION,
    stationID: HOME_STATION, routeID: "",
    missionJourney: { ownerID: `corp_work:${MEMBER}`, kind: "corp_work", status: "arrived", cursor: 2,
      systemIDs: [DUTY_SYSTEM, VIA_SYSTEM, HOME_SYSTEM], destination: { systemID: HOME_SYSTEM, anchorID: HOME_STATION } } });
  const miner = createCorpMinerFlights({ flights, routes: routeBook(), now: () => T0 });
  const begun = miner.beginWindow({
    member: { characterID: MEMBER, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION },
    intent: { planned: { activity: "mining", systemID: DUTY_SYSTEM, beltID: BELT_ID } },
    at: T0,
  });
  assert.equal(begun.success, true, begun.errorMsg);
  assert.deepEqual(calls.dockAt.map((call) => [call.stationID, call.at]), [[HOME_STATION, T0]], "the arrived return was berthed first");
  assert.equal(calls.assign.length, 1, "the next window's leg was ordered");
});

test("the miner role registers on the frozen interface and hands the arrived hull to the b33 crew", () => {
  const { flights, calls } = fakeFlights();
  const handed = [];
  const miner = createCorpMinerFlights({
    flights,
    routes: routeBook(),
    crew: {
      handoff: (mover) => { handed.push(["handoff", mover.flightID]); return { success: true }; },
      release: (mover) => handed.push(["release", mover.flightID]),
    },
    now: () => T0,
  });
  miner.registerRole();
  assert.equal(calls.roles.length, 1);
  assert.equal(calls.roles[0].role, "miner");
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, members: [{ characterID: MEMBER }], phase: "mission_holding" };
  calls.roles[0].handlers.onArrived(mover, T0);
  calls.roles[0].handlers.onDepart(mover);
  assert.deepEqual(handed, [["handoff", `corp:${MEMBER}`], ["release", `corp:${MEMBER}`]]);
});

// Interface v2 (8a3c334ff): a leg that ARRIVED is berthed (dockAt) before the
// next one assigns, and the public flights.timing(characterID) is the ETA the
// trip record takes. An in-transit journey is never dropped for a new trip.
test("v2: an arrived leg is berthed before the next trip assigns, and flights.timing is the ETA", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 3 * MINUTE, v2TimingMs: 9 * MINUTE });
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER,
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], phase: "mission_holding", materialized: false,
    entityIDs: [], currentSystemID: DUTY_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION,
    routeID: "", stationID: DUTY_STATION,
    missionJourney: { ownerID: `corp_work:${MEMBER}`, kind: "center_haul_out", status: "arrived", cursor: 2,
      systemIDs: [HOME_SYSTEM, VIA_SYSTEM, DUTY_SYSTEM], destination: { systemID: DUTY_SYSTEM, anchorID: DUTY_STATION } } };
  movers.set(MEMBER, mover);
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const planned = haul.planTrip({ characterID: MEMBER, kind: "center_haul_in", fromSystemID: DUTY_SYSTEM,
    fromStationID: DUTY_STATION, toSystemID: HOME_SYSTEM, toStationID: HOME_STATION, at: T0 });
  assert.equal(planned.success, true, planned.errorMsg);
  assert.deepEqual(calls.dockAt.map((call) => [call.stationID, call.at]), [[DUTY_STATION, T0]], "the arrived leg was berthed first");
  assert.equal(planned.data.arriveAtMs, T0 + 9 * MINUTE, "the v2 public timing is the ETA");
  assert.equal(calls.assign.length, 1);
  // In transit: a new trip never drops the journey; the caller keeps its clock.
  const busy = { ...mover, phase: "mission_waiting", missionJourney: { ...mover.missionJourney, status: "outbound" } };
  movers.set(MEMBER, busy);
  const refused = haul.planTrip({ characterID: MEMBER, kind: "center_haul_in", fromSystemID: DUTY_SYSTEM,
    fromStationID: DUTY_STATION, toSystemID: HOME_SYSTEM, toStationID: HOME_STATION, at: T0 });
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "CORP_FLIGHT_IN_TRANSIT");
  assert.equal(calls.assign.length, 1, "no second flight");
});

// Wiring bite (coord decision [87-a2-wiring]): the composition root that
// wiring.js hands to the couriers. Flights on -> a courier's travelling record
// takes the composition's flight ETA. If the composition (or its planTrip) is
// missing, the trip falls back to the old TRIP_BASE_MS clock and this row fails.
test("wiring: flights on -> the composition's flight ETA reaches a courier trip", async () => {
  const flightEtaMs = 7 * MINUTE;
  const nowMs = 1000;
  const contract = {
    contractID: 980000777, type: 3, status: 0, issuerID: 140000005, assigneeID: 98000001,
    startStationID: HOME_STATION, startSolarSystemID: HOME_SYSTEM,
    endStationID: DUTY_STATION, endSolarSystemID: VIA_SYSTEM,
    volume: 10, reward: 1000, collateral: 2000, dateExpiredMs: 10_000_000, plasticWrapItemID: 4242,
  };
  const member = { memberID: MEMBER, career: "industrialist", sub: "hauler", shipTypeID: 648, docked: true,
    hulls: [{ hullID: "b-1", typeID: 648, itemID: 5001, name: "Badger" }], activeHullID: "b-1" };
  const rows = {};
  const repo = {
    // A record path answers its row; a collection path aggregates its children
    // (the jobs list their records that way).
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) {
        if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      }
      return { success: true, data };
    },
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
  const services = {
    listOpenForCorp: () => [contract],
    get: () => ({ ...contract }),
    accept: async (session) => { contract.status = 1; contract.acceptorID = session.characterID; },
    complete: async () => { contract.status = 4; },
    fail: async () => { contract.status = 7; },
  };
  const movers = new Map([[MEMBER, {
    flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER, phase: "docked",
    members: [{ characterID: MEMBER, tripKey: "", killed: null }],
    currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, stationID: HOME_STATION, routeID: "",
  }]]);
  const assigned = [];
  const flights = {
    get: (id) => movers.get(Number(id)) || null,
    ensure: (entry) => movers.get(Number(entry && entry.memberID)) || null,
    assign(characterID, spec, at) { assigned.push({ characterID, spec, at }); return { success: true }; },
    timing: () => ({ etaMs: flightEtaMs }),
    dockAt: () => ({ success: true }),
    registerRole: () => ({}),
  };
  const routes = createCorpRouteBook({
    getShortestPath: (from, to) => (Number(from) === HOME_SYSTEM && Number(to) === VIA_SYSTEM ? [HOME_SYSTEM, VIA_SYSTEM] : []),
    gateBetween: () => ({ sourceGateID: 1, destinationGateID: 2 }),
    now: () => nowMs,
  });
  const composition = createCorpFlightComposition({
    flights, routes, now: () => nowMs, log: null,
    store: { getMember: (id) => (Number(id) === MEMBER ? member : null) },
  });
  const warnings = [];
  const couriers = createCouriers({
    contracts: services,
    standIn: { available: true, sessionFor: (memberID, { stationID }) => ({ success: true, data: { session: { characterID: memberID, stationID } } }) },
    readMembers: () => [member],
    moveItem: () => ({ success: true }),
    getItem: (itemID) => ({ itemID, ownerID: MEMBER, locationID: HOME_STATION, flagID: 0 }),
    jumps: (from, to) => (Number(from) === Number(to) ? 0 : 1),
    walletBalance: () => 1e6,
    bestCargoOf: () => ({ hullID: "b-1", typeID: 648, name: "Badger", m3: 100 }),
    setActiveHull: () => ({ success: true }),
    repo, table: "t", now: () => nowMs, log: { warn: (message) => warnings.push(message) },
    flightTrip: (request) => composition.planTrip(request),
  });
  await couriers.tick(98000001);
  await couriers.tick(98000001); // the job's own cadence: take, then advance
  assert.deepEqual(warnings, [], "no job warning");
  assert.equal(contract.status, 1, "the contract was accepted");
  assert.equal(contract.acceptorID, MEMBER, "the member is the acceptor");
  const haul = rows["/couriers/98000001/980000777"];
  assert.ok(haul, "the courier took the contract");
  assert.equal(haul.stage, "travelling");
  assert.equal(haul.flightID, `corp:${MEMBER}`, "the composition's leg was the trip");
  assert.equal(haul.arriveAtMs, nowMs + flightEtaMs, "the flight's ETA, not the old trip clock");
  assert.equal(assigned.length, 1);
});

// Item 87 P1 (lane A2, A1 request 20:5x): the hull rows a corp flight spawns
// from. livingMissionHullState.spawn asks the npc service for
// actor.profileID, and the corp actor shape names
// "player_corp_member_<characterID>". Without the row the spawn fails and no
// member is ever seen in space (owner Q3/Q9); without fittedShipOf.profileID
// the runtime cannot know which row the actor names.
test("hull rows: a member's profile/loadout row is published for its hull, and fittedShipOf names it", () => {
  const { createCorpFlightHullRows } = require("../src/_secondary/playerCorporations/playerCorpFlightHulls");
  const byTable = { npcProfiles: [], npcLoadouts: [] };
  const registry = {
    registerRuntimeNpcRowSource({ key, getRows }) {
      assert.equal(key, "playerCorpFlightHulls");
      for (const table of Object.keys(byTable)) byTable[table] = getRows(table);
      return { success: true };
    },
  };
  const hulls = createCorpFlightHullRows({
    registry,
    typeName: () => "Miasmos",
    now: () => T0,
  });
  const member = { characterID: MEMBER, corporationID: 98_000_001, activeHullID: "h-1",
    hangar: [{ hullID: "h-1", typeID: 648, name: "Badger" }], pilot: { characterName: "Hauler One" } };
  const fitted = hulls.fittedShipOf(member);
  assert.deepEqual([fitted.shipTypeID, fitted.profileID], [648, `player_corp_member_${MEMBER}`]);
  assert.equal(fitted.modules.length, 0, "unarmed (the fitting is not read yet)");
  // The registry now answers the actor's own profileID with a real hull row.
  const profile = byTable.npcProfiles.find((row) => row.profileID === `player_corp_member_${MEMBER}`);
  assert.ok(profile, "the npcProfiles row the spawn resolves exists");
  assert.equal(profile.shipTypeID, 648);
  assert.equal(profile.factionID, 0, "C2: no LU faction on the row");
  assert.equal(profile.bounty, 0);
  const loadout = byTable.npcLoadouts.find((row) => row.loadoutID === profile.loadoutID);
  assert.ok(loadout, "and its loadout row");
  assert.deepEqual(loadout.modules, []);
  // A hull change updates the SAME profile row (the actor's profileID is fixed).
  member.activeHullID = "h-2";
  member.hangar.push({ hullID: "h-2", typeID: 654, name: "Tayra" });
  const changed = hulls.fittedShipOf(member);
  assert.equal(changed.profileID, fitted.profileID);
  const updated = byTable.npcProfiles.find((row) => row.profileID === fitted.profileID);
  assert.equal(updated.shipTypeID, 654, "the row follows the active hull");
  // A member with no hull has nothing to fly: no row, no fitted shape.
  assert.equal(hulls.fittedShipOf({ characterID: 2_129_000_999 }), null);
  assert.equal(hulls.rows().length, 1);
});

// Item 87 fixR8 (X5): the native spawn runs the PRODUCTION validators on the
// published row (nativeNpcService: validateNpcHardwareDefinition, then
// validateGovernedNpcDefinition). The R6 rows had no hardware family, so the
// first refused every corp hull (NPC_NATIVE_HARDWARE_FAMILY_UNSUPPORTED, proof50
// server log). Every row the builder publishes - for every career role - passes
// both validators, with no fake validator.
test("hull rows (X5): the production hardware + governance validators accept the row published for every career role", () => {
  const referenceX5 = require("./helpers/referenceData").linkReferenceData();
  assert.equal(referenceX5.available, true, referenceX5.reason);
  const { createCorpFlightHullRows } = require("../src/_secondary/playerCorporations/playerCorpFlightHulls");
  const { validateNpcHardwareDefinition } = require("../src/space/npc/npcHardwareCatalog");
  const { validateGovernedNpcDefinition } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const expectFamily = { miner: "miningops", industrialist: "miningops", hauler: "miningops", logistics: "miningops",
    combat: "governeddoctrine", explorer: "governeddoctrine" };
  const roles = ["miner", "industrialist", "hauler", "logistics", "combat", "explorer", "mission"];
  const hulls = createCorpFlightHullRows({ typeName: () => "Venture", now: () => T0 });
  const failures = [];
  roles.forEach((careerRole, index) => {
    const characterID = 2_129_100_000 + index;
    const member = { characterID, corporationID: 98_000_001, careerRole, activeHullID: "h", hangar: [{ hullID: "h", typeID: 32_880 }] };
    hulls.fittedShipOf(member);
    const row = hulls.rows().find((entry) => entry.profileID === `player_corp_member_${characterID}`);
    const definition = { profile: row.profile, loadout: row.loadout, behaviorProfile: {} };
    const hardware = validateNpcHardwareDefinition(definition);
    const governed = validateGovernedNpcDefinition(definition);
    failures.push(...[
      hardware.success !== true && `${careerRole}: hardware validator ${JSON.stringify(hardware)}`,
      expectFamily[careerRole] && hardware.data && hardware.data.family !== expectFamily[careerRole] && `${careerRole}: family ${hardware.data.family}`,
      governed.success !== true && `${careerRole}: governance validator ${JSON.stringify(governed)}`,
    ].filter(Boolean));
  });
  assert.deepEqual(failures, []);
  // A role change on the same hull updates the family (the cached row is not kept).
  const changing = { characterID: 2_129_100_900, corporationID: 98_000_001, careerRole: "miner", activeHullID: "h", hangar: [{ hullID: "h", typeID: 32_880 }] };
  hulls.fittedShipOf(changing);
  changing.careerRole = "combat";
  hulls.fittedShipOf(changing);
  const row = hulls.rows().find((entry) => entry.profileID === "player_corp_member_2129100900");
  assert.equal(row.profile.hardwareFamily, "governedDoctrine");
});

// 87 integration, A2b's NOT VERIFIED item: the composition's lazy roles()
// with lane B's REAL module now in the tree. The row boots the composition
// over the REAL createCorpFlights engine (the same stub journey engine lane C's
// integration rows use) and starts ONE combat and ONE explorer window. With
// lane B's module absent, roles() returns null and neither role key/handler
// exists; with registerAll not called, the engine has no combat/explorer role.
test("composition roles(): the real lane B module registers and starts one combat and one explorer window", () => {
  const COMBAT_MEMBER = { characterID: 2_129_000_201, corporationID: 98_000_001, allianceID: 0,
    careerRole: "combat", homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION,
    activeHullID: "h-c", hangar: [{ hullID: "h-c", typeID: 602 }] };
  const EXPLORER_MEMBER = { characterID: 2_129_000_202, corporationID: 98_000_001, allianceID: 0,
    careerRole: "explorer", homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION,
    activeHullID: "h-e", hangar: [{ hullID: "h-e", typeID: 607 }] };
  const membersById = { [COMBAT_MEMBER.characterID]: COMBAT_MEMBER, [EXPLORER_MEMBER.characterID]: EXPLORER_MEMBER };
  const rows = new Map(Object.keys(membersById).map((id) => [Number(id), { characterID: Number(id), flight: null }]));
  let flights = null;
  const assigned = [];
  const journeys = {
    assign(flightID, spec, at) {
      assigned.push({ flightID, spec: JSON.parse(JSON.stringify(spec)), at });
      const mover = flights.list().find((entry) => entry.flightID === String(flightID));
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, destination: { ...spec.destination },
        status: "outbound", systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0 };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    divert: () => ({ success: true }),
    returnHome: () => ({ success: true }),
    timing: () => ({ etaMs: 60_000, jumps: 1, stepMs: 2_000 }),
    pathTo: (source, target) => [source, target],
    tick(runtime, mover, at) {
      const j = mover.missionJourney;
      if (!j) { mover.nextTransitionAtMs = 0; return false; }
      j.status = "arrived";
      mover.currentSystemID = Number(j.destination.systemID);
      mover.nextTransitionAtMs = at + 60_000;
      return true;
    },
  };
  flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: (id) => membersById[Number(id)] || null,
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    identity: {
      actorOf: (mover) => corpActorShape(membersById[Number(mover && mover.characterID)] || COMBAT_MEMBER),
      fittedShipOf: () => ({ shipTypeID: 602, modules: [], skills: null }),
    },
    now: () => T0,
  });
  const composition = createCorpFlightComposition({
    flights,
    routes: createCorpRouteBook({
      getShortestPath: (from, to) => [from, to],
      gateBetween: (from, to) => ({ sourceGateID: 1, destinationGateID: 2 }),
      now: () => T0,
    }),
    store: { getMember: (id) => membersById[Number(id)] || null },
    now: () => T0,
    log: null,
  });

  const roles = composition.roles();
  assert.ok(roles, "lane B's module is present: roles() is not null");
  for (const role of ["combat", "explorer", "logistics"]) {
    assert.ok(flights.roles().includes(role), `the ${role} handler is registered on the engine`);
  }

  const combat = roles.startForMember(COMBAT_MEMBER, { member: COMBAT_MEMBER, row: { serial: 7 },
    windowStartMs: T0, windowEndMs: T0 + 4 * 60 * MINUTE, systemID: DUTY_SYSTEM,
    activity: "ratting", hullTypeID: 602, at: T0 });
  assert.equal(combat.success, true, combat.errorMsg);
  assert.equal(combat.intent.activity, "ratting");
  assert.equal(combat.intent.systemID, DUTY_SYSTEM);
  assert.deepEqual(assigned[0].spec.destination, { systemID: DUTY_SYSTEM, anchorID: combat.intent.anchorID });

  const explorer = roles.startForMember(EXPLORER_MEMBER, { member: EXPLORER_MEMBER, row: { serial: 8 },
    windowStartMs: T0, windowEndMs: T0 + 4 * 60 * MINUTE, systemID: VIA_SYSTEM,
    activity: "exploration", hullTypeID: 607, at: T0 });
  assert.equal(explorer.success, true, explorer.errorMsg);
  assert.equal(explorer.intent.activity, "exploration");
  assert.equal(explorer.intent.systemID, VIA_SYSTEM);
  assert.deepEqual(assigned[1].spec.destination, { systemID: VIA_SYSTEM, anchorID: explorer.intent.anchorID });

  // The engine's role keys: the composition's own hauler/industrialist/miner
  // plus lane B's three; a missing module would leave the last three out.
  assert.deepEqual([...flights.roles()].sort(),
    ["combat", "explorer", "hauler", "industrialist", "logistics", "miner"]);
  flights.stop();
});

// Item 87 fixR6 (FINAL-87 X4): corp hulls could NEVER be drawn on a real world.
// The stock spawn asks the npc service for profileQuery = actor.profileID
// ("player_corp_member_<id>"); no stock row has that id, the spawn failed
// NPC_PROFILE_NOT_FOUND and the hull state returned false SILENTLY, every leg,
// with no log. Production wiring never built the rows (createCorpFlightHullRows
// had no caller). These rows use the PRODUCTION catalog (npcData over the real
// npcCatalogRegistry): nothing here accepts "any profile".
const referenceR6 = require("./helpers/referenceData").linkReferenceData();
test("fixR6 X4: with the hull rows published through the production registry the corp actor's profile resolves and builds a definition; without them it does not", { skip: referenceR6.available ? false : referenceR6.reason }, () => {
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const npcData = require("../src/space/npc/npcData");
  const { createCorpFlightHullRows } = require("../src/_secondary/playerCorporations/playerCorpFlightHulls");
  const member = { characterID: 2_129_000_777, corporationID: 98_000_001, activeHullID: "h-1",
    hangar: [{ hullID: "h-1", typeID: 602, name: "Kestrel" }], pilot: { characterName: "Row Pilot" } };
  const actor = corpActorShape(member, null);
  assert.equal(actor.profileID, `player_corp_member_${member.characterID}`, "precondition: the actor names this row");
  try {
    const before = npcData.resolveNpcProfile(actor.profileID);
    assert.equal(before.success, false, "no row: the stock spawn's profile lookup fails");
    assert.match(String(before.errorMsg), /PROFILE_NOT_FOUND/);
    const rows = createCorpFlightHullRows({ registry, typeName: () => "Kestrel", now: () => T0 });
    const fitted = rows.fittedShipOf(member);
    assert.equal(fitted.profileID, actor.profileID, "fittedShipOf names the row the actor will ask for");
    const after = npcData.resolveNpcProfile(actor.profileID);
    assert.equal(after.success, true, `the production catalog now resolves it: ${after.errorMsg || ""}`);
    assert.equal(after.data.shipTypeID, 602);
    assert.ok(npcData.buildNpcDefinition(actor.profileID), "and the definition (profile + loadout) the spawn builds is complete");
    // A hull change republishes the member's row (one registry write per change).
    const changed = { ...member, activeHullID: "h-2", hangar: [{ hullID: "h-2", typeID: 587, name: "Rifter" }] };
    rows.fittedShipOf(changed);
    assert.equal(npcData.resolveNpcProfile(actor.profileID).data.shipTypeID, 587, "the row follows the member's active hull");
  } finally {
    registry.unregisterRuntimeNpcRowSource("playerCorpFlightHulls");
  }
});

test("fixR6 X4: publishFor writes ONE registry source for every member, and wiring.js builds the rows with the production registry", () => {
  const { createCorpFlightHullRows } = require("../src/_secondary/playerCorporations/playerCorpFlightHulls");
  const writes = [];
  const registry = { registerRuntimeNpcRowSource: ({ getRows }) => { writes.push(getRows("npcProfiles").length); return { success: true }; } };
  const rows = createCorpFlightHullRows({ registry, typeName: () => "Hull", now: () => T0 });
  const members = [1, 2, 3, 4].map((id) => ({ characterID: 2_129_100_000 + id, corporationID: 98_000_001, activeHullID: "h",
    hangar: [{ hullID: "h", typeID: 602 }] }));
  const published = rows.publishFor(members);
  assert.equal(published.count, 4);
  assert.deepEqual(writes, [4], "one registry write carrying all four rows");
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /createCorpFlightHullRows\(\{\s*registry: core && core\.npcCatalogRegistry/, "wiring builds the rows over the same npc catalog registry the haul hulls use");
  assert.match(source, /fittedShipOf: \(member\) => \(corpHullRows \? corpHullRows\.fittedShipOf\(member\) : null\)/, "the flight runtime's fittedShipOf is the rows' (profileID included)");
  assert.match(source, /corpHullRows\.publishFor\(/, "the rows are published at flights start");
});

test("fixR6 X4: a refused native spawn is logged ONCE per reason and counted (it used to fail silently every leg)", () => {
  const warned = [];
  const refusals = [];
  let created = null;
  const flights = createCorpFlights({
    ownerPorts: { nativeNpcService: { spawnNativeNpcEntityInSystem: (systemID, options) => { refusals.push(options.profileQuery); return { success: false, errorMsg: "NPC_PROFILE_NOT_FOUND" }; } } },
    createTravel: (ports) => { created = ports; return { journeys: { assign: () => ({ success: true }), tick() { return false; }, timing: () => ({ etaMs: 1, jumps: 0, stepMs: 1 }) } }; },
    getMember: () => ({ characterID: 1, corporationID: 98_000_001, homeSystemID: 30_000_142, homeStationID: 60_003_760 }),
    readRow: () => ({ characterID: 1, serial: 1 }), saveRow: () => ({ success: true }),
    identity: { actorOf: () => corpActorShape({ characterID: 1 }), fittedShipOf: () => null },
    now: () => T0, log: { warn: (line) => warned.push(line), info() {} },
  });
  flights.ensure({ characterID: 1, corporationID: 98_000_001, homeSystemID: 30_000_142, homeStationID: 60_003_760 }, T0);
  flights.assign(1, { ownerID: "corp_work:1", kind: "corp_work", destination: { systemID: 30_000_142, anchorID: 1 } }, T0); // builds the travel (and its port set)
  assert.ok(created && created.nativeNpcService, "the hull state's native service is the watched one");
  for (const profile of ["player_corp_member_1", "player_corp_member_2", "player_corp_member_3"]) {
    const result = created.nativeNpcService.spawnNativeNpcEntityInSystem(30_000_142, { profileQuery: profile });
    assert.equal(result.success, false, "the answer itself is unchanged");
  }
  assert.deepEqual(refusals, ["player_corp_member_1", "player_corp_member_2", "player_corp_member_3"], "every attempt reached the real service");
  assert.equal(warned.filter((line) => /spawn refused: NPC_PROFILE_NOT_FOUND/.test(line)).length, 1, "ONE warning for the reason");
  assert.match(warned.find((line) => /spawn refused/.test(line)), /profile player_corp_member_1, system 30000142/);
  flights.stop();
});

// ---- Item 87 fixR12: a member held by a corp operation (mover.opID) is never given a haul ----------------------
const dockedMover = (characterID, extra = {}) => ({ flightID: `corp:${characterID}`, characterID, leadCharacterID: characterID,
  members: [{ characterID, tripKey: "", killed: null }], phase: "docked", materialized: false,
  entityIDs: [], currentSystemID: HOME_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, routeID: "", ...extra });
const tripRequest = (characterID) => ({ characterID, kind: "courier", fromSystemID: HOME_SYSTEM, fromStationID: HOME_STATION,
  toSystemID: DUTY_SYSTEM, toStationID: DUTY_STATION, at: T0 });

test("R50 (fixR12 S1) an op-held docked hauler is refused a haul trip: no assign, no berth, the op claim stays", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 11 * MINUTE });
  movers.set(MEMBER, dockedMover(MEMBER, { opID: 55 }));
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const planned = haul.planTrip(tripRequest(MEMBER));
  assert.equal(planned.success, false);
  assert.equal(planned.errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(calls.assign.length, 0, "no haul flight was ordered");
  assert.equal(calls.dockAt.length, 0);
  assert.equal(movers.get(MEMBER).opID, 55);
});

test("R51 (fixR12 S1) an op-held hauler whose rally journey ARRIVED is not berthed and sent on a haul", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 11 * MINUTE });
  movers.set(MEMBER, dockedMover(MEMBER, { opID: 55, phase: "holding", missionJourney: { ownerID: "op:55", status: "arrived" } }));
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  assert.equal(haul.planTrip(tripRequest(MEMBER)).errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(calls.dockAt.length, 0, "the rally journey is not retired by a haul");
  assert.equal(calls.assign.length, 0);
  assert.ok(movers.get(MEMBER).missionJourney, "the rally journey stays");
});

test("R52 (fixR12 S1) a haul cancel never flies an op-held member home", () => {
  const { flights, movers, calls } = fakeFlights();
  movers.set(MEMBER, dockedMover(MEMBER, { opID: 55 }));
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const cancelled = haul.cancelTrip(MEMBER, `corp_trip:${MEMBER}`, T0);
  assert.equal(cancelled.success, false);
  assert.equal(cancelled.errorMsg, "CORP_FLIGHT_HELD_BY_OP");
  assert.equal(calls.returnHome.length, 0);
});

test("R53 (fixR12 mirror) a free hauler (no op claim) still hauls and its trip can be cancelled", () => {
  const { flights, movers, calls } = fakeFlights({ etaMs: 11 * MINUTE });
  movers.set(MEMBER, dockedMover(MEMBER, { opID: null }));
  const haul = createCorpHaulMover({ flights, routes: routeBook(), now: () => T0 });
  const planned = haul.planTrip(tripRequest(MEMBER));
  assert.equal(planned.success, true, planned.errorMsg);
  assert.equal(calls.assign.length, 1);
  assert.equal(haul.cancelTrip(MEMBER, `corp_trip:${MEMBER}`, T0).success, true);
  assert.equal(calls.returnHome.length, 1);
});
