"use strict";

// C97 (owner 28 Dec 2026): LU Corp haulers fly safer routes. Every flown row here goes through the REAL journey engine
// (helpers/playerCorp/haulRoads): the systems the ship was in are read off the flight, not off a plan.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const roads = require("./helpers/playerCorp/haulRoads");

const { CEO, CORP, HAULER, S, flightMs, haulRoads, haulRoutesModule, memoryRepo, names, road, stationOf } = roads;
const MINUTE = 60_000;
const DIR = path.join(__dirname, "../src/_secondary/playerCorporations");

// One haul, flown to its end: the ship's own road, the book's, the journey's and the clock all say the same.
function flown(world, from, to, expected, label, extra = {}) {
  const startedAtMs = world.clock.t;
  const ordered = world.order(from, to, extra);
  assert.equal(ordered.success, true, `${label}: the trip is never refused (${ordered.errorMsg})`);
  assert.equal(names(world.moverOf().missionJourney.systemIDs), expected, `${label}: the journey's way`);
  assert.equal(names(ordered.data.route), expected, `${label}: the route book's way`);
  assert.equal(world.fly(), expected, `${label}: the systems the ship was in`);
  assert.equal(ordered.data.etaMs, flightMs(expected.length - 1), `${label}: the ETA is the time of the way flown`);
  assert.equal(world.clock.t, startedAtMs + ordered.data.etaMs, `${label}: it arrived when the trip said it would`);
  assert.equal("tripWay" in world.moverOf(), false, `${label}: nothing is left on the flight`);
  return ordered;
}

test("a hauler of a corp that never chose stays in high-sec there and back, though low-sec is shorter", () => {
  const world = haulRoads();
  for (const kind of ["courier", "center_haul_out", "center_haul_in"]) {
    flown(world, "A", "B", "ACDEB", `${kind} there`, { kind });
    flown(world, "B", "A", "BEDCA", `${kind} back`, { kind });
  }
  world.stop();
});

test("Shorter flies the fewest jumps, as before", () => {
  const world = haulRoads();
  assert.equal(world.choose("shorter").success, true);
  flown(world, "A", "B", "ALB", "there");
  flown(world, "B", "A", "BLA", "back");
  world.stop();
});

test("a system the corp was just attacked in is gone around for 30 minutes, by both choices", () => {
  const world = haulRoads();
  world.attack("D");
  flown(world, "A", "B", "ACFGEB", "safer, D red");
  world.clock.t += 31 * MINUTE;
  flown(world, "B", "A", "BEDCA", "safer, the red is over");
  world.choose("shorter");
  world.attack("L");
  flown(world, "A", "B", "ACDEB", "shorter, L red");
  world.clock.t += 31 * MINUTE;
  flown(world, "B", "A", "BLA", "shorter, the red is over");
  world.attack("D", CORP + 1);
  world.choose("safer");
  flown(world, "A", "B", "ACDEB", "another corp's attack changes nothing");
  world.stop();
});

test("an attack never sends a safer hauler into low-sec, and a red end is still visited", () => {
  const world = haulRoads();
  world.attack("C");   // every high-sec way from A starts at C
  flown(world, "A", "B", "ACDEB", "the only high-sec way is red");
  world.attack("A");
  flown(world, "B", "A", "BEDCA", "the destination is red");
  world.stop();
});

test("an end in low-sec: only the low-sec that cannot be left out", () => {
  const world = haulRoads({ home: "Q" });
  flown(world, "Q", "B", "QPACDEB", "from low-sec");
  flown(world, "B", "Q", "BEDCAPQ", "into low-sec");
  world.choose("shorter");
  flown(world, "Q", "B", "QRSB", "shorter from low-sec");
  world.stop();
});

test("an end in low-sec: null-sec only when there is no other way, also not for a red, and then the least low-sec", () => {
  const world = haulRoads({ home: "Q", nullSec: ["P"] });   // Q-P-A is one null-sec system, Q-R-S-B two low-sec ones
  flown(world, "Q", "B", "QRSB", "from low-sec");
  flown(world, "B", "Q", "BSRQ", "into low-sec");
  world.attack("R");
  flown(world, "Q", "B", "QRSB", "a red is no reason for null-sec");
  world.stop();
  const both = haulRoads({ home: "Q", nullSec: ["P", "R"] });   // one null-sec system either way, S is low-sec on top
  flown(both, "Q", "B", "QPACDEB", "null-sec that cannot be left out");
  both.stop();
});

// The limit, as a number of its own: ten extra jumps for each low-sec system left out, not one more.
const spare = (count) => "abcdefghijklmnopqrstuvwxyz".slice(0, count);

test("an end in low-sec: a longer way costs at most ten extra jumps for each low-sec system it leaves out", () => {
  // Q-R-B enters one low-sec system in 2 jumps; the way without any has as many jumps as the row says.
  for (const [jumps, safe] of [[12, true], [13, false]]) {
    const long = `Q${spare(jumps - 1)}B`;
    const world = haulRoads({ home: "Q", edges: road("QRB", long) });
    flown(world, "Q", "B", safe ? long : "QRB", `${jumps} jumps from low-sec`);
    flown(world, "B", "Q", (safe ? long : "QRB").split("").reverse().join(""), `${jumps} jumps into low-sec`);
    world.stop();
  }
  // Two systems left out are worth twenty, and each one is weighed by itself: Q-R-S-B, or one of the two gone around.
  for (const [jumps, safe] of [[23, true], [24, false]]) {
    const long = `Q${spare(jumps - 1)}B`;
    const world = haulRoads({ home: "Q", edges: road("QRSB", long) });
    flown(world, "Q", "B", safe ? long : "QRSB", `two systems, ${jumps} jumps`);
    world.stop();
  }
  const half = haulRoads({ home: "Q", edges: road("QRCSB", "QabC", `C${spare(20).slice(2)}B`) });   // R: 1 jump more; S: 17 jumps more
  flown(half, "Q", "B", "QabCSB", "the cheap one is left out, the dear one is not");
  half.stop();
});

test("the limit is never asked between two high-sec systems, and never lets a hauler into null-sec", () => {
  const long = `A${spare(26)}B`;   // 27 jumps against 2 through one low-sec system
  const world = haulRoads({ edges: road("ALB", long) });
  flown(world, "A", "B", long, "both ends in high-sec: that way, however long");
  world.attack("m");
  flown(world, "B", "A", long.split("").reverse().join(""), "also with a system on it where the corp was just attacked");
  world.stop();
  const nullSec = haulRoads({ home: "Q", nullSec: ["P"], edges: road("QPB", `QRSX${spare(26)}B`) });   // 1 null-sec or 3 low-sec and 28 jumps more
  flown(nullSec, "Q", "B", `QRSX${spare(26)}B`, "no number of jumps or low-sec systems buys a null-sec one");
  nullSec.stop();
});

test("no high-sec way between two high-sec systems: the same rule as from low-sec, null-sec only when there is no other way", () => {
  const world = haulRoads({ nullSec: ["P"], edges: road("APB", "ALXB", "ARabcB") });
  flown(world, "A", "B", "ARabcB", "one low-sec system and two jumps more, not two, and not the null-sec one");
  world.stop();
  const only = haulRoads({ nullSec: ["P"], edges: road("APB") });
  flown(only, "A", "B", "APB", "never a refused trip");
  only.stop();
});

test("an island reached only through low-sec: with as little of it as the limit allows, never a refused trip", () => {
  const world = haulRoads();
  flown(world, "A", "I", "ACDEBXI", "an island");
  flown(world, "I", "A", "IXBEDCA", "and back");
  world.choose("shorter");
  flown(world, "A", "I", "ALBXI", "shorter");
  world.stop();
});

test("a corp-less flight and a corp without a record fly safer and nothing throws", () => {
  for (const corporationID of [0, CORP + 7]) {
    const world = haulRoads({ corporationID });
    flown(world, "A", "B", "ACDEB", `corp ${corporationID}`);
    world.stop();
  }
});

test("a trip under way keeps its way when the setting (or the update) comes, and the next trip takes the new one", () => {
  // The world before C97: no haulRoutes, the shortest way, saved on the member's row in the middle of the trip.
  const before = haulRoads({ haulRoutes: false });
  assert.equal(before.order("A", "B").success, true);
  assert.equal(before.fly({ until: (mover) => mover.currentSystemID === S.L }), "AL");
  before.stop();
  const saved = JSON.parse(JSON.stringify([...before.simulations]));
  assert.equal(names(saved[0][1].flight.missionJourney.systemIDs), "ALB");
  const after = haulRoads({ simulations: new Map(saved), clock: { t: before.clock.t } });
  assert.equal(after.fly(), "LB", "it goes on where it was, on its own way");
  assert.equal(after.clock.t, roads.T0 + flightMs(2), "and arrives when it was going to");
  flown(after, "B", "A", "BEDCA", "the next trip");
  after.stop();
});

test("a trip saved by this version has the fields of the version before", () => {
  const keys = (options) => {
    const world = haulRoads(options);
    world.order("A", "B");
    const { flight } = world.simulations.get(HAULER);
    world.stop();
    return [Object.keys(flight).sort(), Object.keys(flight.missionJourney).sort(), Object.keys(flight.corpRoute).sort()];
  };
  assert.deepEqual(keys({}), keys({ haulRoutes: false }));
});

test("an Incursion ahead still wins: around it in high-sec, waiting when there is no other way, never through", () => {
  const world = haulRoads();
  world.order("A", "B");
  assert.equal(world.fly({ until: (mover) => mover.currentSystemID === S.C }), "AC");
  world.incursion("D");
  assert.equal(world.fly(), "CFGEB", "from where it was, the safe way around");
  // Also before it leaves (the shortest way around would be the low-sec one, B-L-A).
  flown(world, "B", "A", "BEGFCA", "around it from the start");
  // Destination in an Incursion: the journey's own rule (refused at the order; the caller keeps its clock).
  world.incursion("B");
  assert.equal(world.order("A", "B").errorMsg, "JOURNEY_ROUTE_UNAVAILABLE");
  assert.equal("tripWay" in world.moverOf(), false);
  world.incursion();
  // On the road when every way ahead is shut: it waits where it is, then goes on.
  assert.equal(world.order("A", "B").success, true);
  assert.equal(world.fly({ until: (mover) => mover.currentSystemID === S.C }), "AC");
  world.incursion("B");
  assert.equal(world.fly({ limit: 6 }), "C", "it waits");
  world.incursion();
  assert.equal(world.fly(), "CDEB", "and goes on");
  world.stop();
});

test("an Incursion on every high-sec way: only then low-sec, at the start and under way, and Shorter keeps to its own rule", () => {
  const world = haulRoads();
  world.order("A", "B");
  assert.equal(world.fly({ until: (mover) => mover.currentSystemID === S.C }), "AC");
  world.incursion("D", "F");
  assert.equal(world.fly(), "CALB", "under way: back and through low-sec, never through the Incursion");
  flown(world, "B", "A", "BLA", "from the start");
  world.choose("shorter");
  world.incursion();
  flown(world, "A", "B", "ALB", "shorter, no Incursion");
  world.incursion("L");
  flown(world, "B", "A", "BEDCA", "shorter, around the Incursion");
  // Under way: the corp's own choice again, here the short low-sec way that opened meanwhile.
  assert.equal(world.order("A", "B").success, true);
  assert.equal(world.fly({ until: (mover) => mover.currentSystemID === S.C }), "AC");
  world.incursion("D");
  assert.equal(world.fly(), "CALB", "shorter, under way (a safer hauler flies C-F-G-E-B here)");
  world.stop();
});

test("a deadline too short for any way, and an Incursion on the shortest one: the book still says what is flown", () => {
  const world = haulRoads();
  world.incursion("L");
  flown(world, "A", "B", "ACDEB", "late, around the Incursion", { deadlineMs: world.clock.t + 1000 });
  world.stop();
});

test("the way back of a haul that is called off is the corp's way too", () => {
  const world = haulRoads();
  world.order("A", "B");
  world.fly({ until: (mover) => mover.currentSystemID === S.E });
  world.attack("D");   // the plain shortest way home is E-D-C-A or E-B-L-A
  assert.equal(world.flights.returnHome(HAULER, "x", world.clock.t).success, true);
  assert.equal(world.fly(), "EGFCA");
  world.stop();
});

test("every haul kind that is called off goes home the corp's way", () => {
  for (const kind of ["courier", "center_haul_out", "center_haul_in", "corp_haul"]) {
    const world = haulRoads();
    world.order("A", "B", { kind });
    world.fly({ until: (mover) => mover.currentSystemID === S.E });
    world.attack("D");
    assert.equal(world.flights.returnHome(HAULER, "x", world.clock.t).success, true, kind);
    assert.equal(world.fly(), "EGFCA", kind);
    world.stop();
  }
});

test("a member on any other work is not steered: operations, mining and missions fly the fewest jumps as before", () => {
  const world = haulRoads();
  world.order("A", "B"); world.fly(); world.order("B", "A"); world.fly();   // a ship has a route once it has flown
  world.flights.dockAt(HAULER, stationOf(S.A), world.clock.t);
  for (const kind of ["corp_work", "corp_op", "corp_mission", "relocate", ""]) {
    assert.equal(world.haulRoutes.journeyWay(S.A, S.B, { corpID: CORP }, kind), null, kind);
    const sent = world.flights.assign(HAULER, { ownerID: "x", kind: kind || "x", destination: { systemID: S.B, anchorID: stationOf(S.B) } }, world.clock.t);
    assert.equal(sent.success, true, sent.errorMsg);
    assert.equal(world.fly(), "ALB", kind);
    world.flights.dockAt(HAULER, stationOf(S.B), world.clock.t);
    world.order("B", "A"); world.fly();
    world.flights.dockAt(HAULER, stationOf(S.A), world.clock.t);
  }
  world.stop();
});

// ---- the courier contract and its deadline (the real courier job over the real flight) ----

function courierWorld(contractFields = {}, options = {}) {
  const world = haulRoads(options);
  const contract = { contractID: 980000777, type: 3, status: 0, issuerID: 140000005, assigneeID: CORP, startStationID: stationOf(S.A), startSolarSystemID: S.A,
    endStationID: stationOf(S.B), endSolarSystemID: S.B, volume: 10, reward: 1000, collateral: 2000, dateExpiredMs: roads.T0 + 14 * 24 * 60 * MINUTE,
    plasticWrapItemID: 4242, ...contractFields };
  const warnings = [];
  const wrap = { itemID: 4242, ownerID: HAULER, locationID: stationOf(S.A), flagID: 4 };
  const { createCouriers } = require("../src/_secondary/playerCorporations/jobs/couriers");
  const couriers = createCouriers({
    contracts: {
      listOpenForCorp: () => (contract.status === 0 ? [contract] : []), get: () => ({ ...contract }),
      accept: async (session) => { Object.assign(contract, { status: 1, acceptorID: session.characterID }); },
      complete: async () => { contract.status = 4; contract.completedAtMs = world.clock.t; }, fail: async () => { contract.status = 7; },
    },
    standIn: { available: true, sessionFor: (characterID, { stationID }) => ({ success: true, data: { session: { characterID, stationID } } }) },
    readMembers: () => [...world.members.values()], getItem: () => wrap, moveItem: ({ locationID }) => { wrap.locationID = locationID; return { success: true }; },
    jumps: world.topology.getJumpCount, walletBalance: () => 1e6, bestCargoOf: () => ({ hullID: "h", typeID: 648, name: "Badger", m3: 100 }),
    setActiveHull: () => ({ success: true }), repo: world.repo, table: "t", now: () => world.clock.t, log: { warn: (line) => warnings.push(line) },
    planTrip: world.haulRoutes ? world.haulRoutes.tripPlan : null,
    flightTrip: options.clockOnly ? null : (request) => world.composition.planTrip(request),
  });
  return { ...world, contract, couriers, warnings, row: () => world.repo.rows[`/couriers/${CORP}/980000777`] };
}

test("a courier contract is flown the safe way, delivered once and paid by the trip it flew", async () => {
  const world = courierWorld();
  await world.couriers.tick(CORP);
  await world.couriers.tick(CORP);
  assert.deepEqual(world.warnings, []);
  assert.equal(world.row().stage, "travelling");
  assert.equal(world.row().arriveAtMs, roads.T0 + flightMs(4), "the trip's clock is the flight's");
  assert.equal(world.fly(), "ACDEB");
  await world.couriers.tick(CORP);
  await world.couriers.tick(CORP);
  assert.equal(world.contract.status, 4, "delivered");
  assert.equal(world.contract.completedAtMs, roads.T0 + flightMs(4));
  world.stop();
});

test("a courier contract keeps its deadline: the first way that arrives in time, else the shortest", async () => {
  const cases = [
    ["just enough for the safe way", flightMs(4), "ACDEB"],
    ["one second short of the safe way", flightMs(4) - 1000, "ALB"],
    ["too short for any way", 1000, "ALB"],
  ];
  for (const [label, deadline, expected] of cases) {
    const world = courierWorld({ deadlineMs: roads.T0 + deadline });
    await world.couriers.tick(CORP);
    await world.couriers.tick(CORP);
    assert.deepEqual(world.warnings, [], label);
    assert.equal(world.row().arriveAtMs, roads.T0 + flightMs(expected.length - 1), `${label}: the clock`);
    assert.equal(names(world.moverOf().corpRoute.systemIDs), expected, `${label}: the book`);
    assert.equal(world.fly(), expected, label);
    world.stop();
  }
});

test("a courier with no ship in the air: its clock counts the safe way, and the deadline holds there too", async () => {
  const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
  for (const [deadlineMs, jumps, drawn] of [[0, 4, "ACDEB"], [roads.T0 + TRIP_BASE_MS + 3 * TRIP_PER_JUMP_MS, 2, "ALB"]]) {
    const world = courierWorld({ deadlineMs }, { clockOnly: true });
    await world.couriers.tick(CORP);
    await world.couriers.tick(CORP);
    assert.equal(world.row().tripJumps, jumps);
    assert.equal(world.row().arriveAtMs, roads.T0 + TRIP_BASE_MS + jumps * TRIP_PER_JUMP_MS);
    const [trip] = world.couriers.trips(CORP);
    assert.equal(names(world.haulRoutes.drawnWay(trip)), drawn, "the hauler in view is drawn on that way");
    world.choose("shorter");
    world.attack("D");
    assert.equal(names(world.haulRoutes.drawnWay(trip)), drawn, "and stays on it whatever is chosen or attacked meanwhile");
    world.stop();
  }
});

test("a clock-only trip from before keeps its drawn way when an Incursion lands on it", () => {
  const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
  const world = haulRoads();
  world.incursion("L");
  const trip = { key: "old", corporationID: CORP, fromSystemID: S.A, toSystemID: S.B, startedAtMs: roads.T0, arriveAtMs: roads.T0 + TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS };
  assert.equal(names(world.haulRoutes.drawnWay(trip)), "ALB");
  world.stop();
});

// ---- one search for many ----

test("200 haulers on two roads search a handful of times, and again only when the danger changes", () => {
  const haulers = Array.from({ length: 200 }, (_, index) => 2_130_000_000 + index);
  const world = haulRoads({ haulers });
  const send = (from, to) => haulers.forEach((characterID) => {
    const sent = world.order(from, to, { characterID });
    assert.equal(sent.success, true, sent.errorMsg);
  });
  send("A", "B");
  const first = world.haulRoutes.stats();
  assert.ok(first.searches <= 2, `one safe search and none for the shorter ones (${first.searches})`);
  assert.ok(first.asked >= 200, "each hauler asked");
  for (const characterID of haulers) assert.equal(names(world.moverOf(characterID).missionJourney.systemIDs), "ACDEB");
  world.attack("D");
  for (let i = 0; i < 200; i += 1) assert.equal(names(world.haulRoutes.way(CORP, S.A, S.B)), "ACFGEB");
  const second = world.haulRoutes.stats();
  assert.ok(second.searches - first.searches <= 2, `the red costs one new answer (${second.searches - first.searches})`);
  assert.ok(second.kept <= haulRoutesModule.WAY_CACHE_MAX);
  world.stop();
});

test("the answers kept are bounded", () => {
  const { createHaulRoutes, WAY_CACHE_MAX } = haulRoutesModule;
  // A straight road of 3000 systems, all high-sec.
  const line = { getNeighborSystemIDs: (id) => [id - 1, id + 1].filter((next) => next >= 1 && next <= 3000), getShortestPath: (from, to) => [from, to] };
  const routes = createHaulRoutes({ getCorporationRecord: () => null, topology: () => line, isHighSec: () => true, isNullSec: () => false,
    dangerMap: () => ({ redSystemIDs: () => [], isBlocked: () => false, dependencyFor: () => ({ blockedVersion: 0 }) }) });
  for (let id = 1; id < 3000; id += 1) routes.way(CORP, id, id + 1);
  assert.equal(routes.stats().kept, WAY_CACHE_MAX);
});

// ---- the setting ----

test("the setting: Safer by default, only the CEO, only the two values, kept over a restart", () => {
  const world = haulRoads();
  const { haulRoutes } = world;
  const set = (fields) => haulRoutes.set({ corporationID: CORP, characterID: CEO, style: "shorter", ...fields });
  assert.deepEqual(haulRoutes.of(CORP), { style: "safer" });
  assert.equal(set({ characterID: HAULER }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(set({ corporationID: CORP + 1 }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  assert.equal(set({ corporationID: 0 }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  for (const style of ["", "fast", null, undefined, 1]) assert.equal(set({ style }).errorMsg, "PLAYER_CORP_HAUL_ROUTES_INVALID");
  assert.deepEqual(world.repo.rows, {}, "a refused choice saves nothing");
  assert.deepEqual(set({}), { success: true, data: { style: "shorter" } });
  assert.deepEqual(world.repo.rows, { [`/haulRoutes/${CORP}`]: { style: "shorter", updatedAtMs: roads.T0 } });
  assert.deepEqual(haulRoads({ repo: world.repo }).haulRoutes.of(CORP), { style: "shorter" }, "read again after a restart");
  assert.deepEqual(haulRoutes.of(CORP + 1), { style: "safer" }, "another corp is untouched");
  assert.deepEqual(haulRoads({ repo: memoryRepo({ [`/haulRoutes/${CORP}`]: { style: "sideways" } }) }).haulRoutes.of(CORP), { style: "safer" },
    "a value this version does not know reads as the default");
});

test("the setting: an unreadable or refusing save", () => {
  const broken = { read() { throw new Error("busy"); }, write: () => ({ success: false }) };
  const { haulRoutes } = haulRoads({ repo: broken });
  assert.deepEqual(haulRoutes.of(CORP), { style: "safer" }, "unreadable = the default");
  assert.equal(haulRoutes.set({ corporationID: CORP, characterID: CEO, style: "shorter" }).errorMsg, "PLAYER_CORP_HAUL_ROUTES_NOT_SAVED");
  assert.deepEqual(haulRoutes.of(CORP), { style: "safer" }, "a choice that was not saved is not used");
  broken.read = () => ({ success: true, data: { style: "shorter" } });
  assert.deepEqual(haulRoutes.of(CORP), { style: "shorter" }, "a failed read is asked again, never kept");
});

test("the save: the setting is one plain row the version before reads and keeps", () => {
  const { assembleFromRows, explodeToRows, rowGroupsFor } = require("../src/gameStore/sqliteStore");
  const { PLANNING_TABLE } = require("../src/_secondary/playerCorporations/members/memberLedger");
  // sqliteStore is not changed by C97: rowGroupsFor is the version before's own list.
  assert.equal(rowGroupsFor(PLANNING_TABLE).includes("haulRoutes"), false, "no new row group, so no new save layout");
  const tree = { workQueue: { [CORP]: { "o-1": { orderID: "o-1" } } }, combatMissions: { [CORP]: { rangeJumps: 5 } }, haulRoutes: { [CORP]: { style: "shorter", updatedAtMs: 1 } } };
  const rows = explodeToRows(PLANNING_TABLE, tree);
  assert.deepEqual(rows.haulRoutes, tree.haulRoutes, "one row under its own name, like combatMissions");
  assert.deepEqual(assembleFromRows(PLANNING_TABLE, rows), tree, "loaded whole; what a version does not read it keeps");
});

test("the client's call sets it through the planner and answers in plain words", () => {
  const world = haulRoads();
  const { SetHaulRoutes } = require("../src/_secondary/playerCorporations/luCommandBridge").buildCorpDependencies().calls;
  const { setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
  const input = { characterID: CEO, corporationID: CORP, payload: { style: "shorter" } };
  assert.equal(SetHaulRoutes(input).ok, false, "no planning runs");
  setActivePlanning({ setHaulRoutes: (request) => world.haulRoutes.set(request) });
  try {
    const shorter = SetHaulRoutes(input);
    assert.equal(shorter.ok, true);
    assert.match(shorter.message, /fewest jumps/i);
    assert.deepEqual(world.haulRoutes.of(CORP), { style: "shorter" });
    assert.match(SetHaulRoutes({ ...input, payload: { style: "safer" } }).message, /high-sec/i);
    assert.match(SetHaulRoutes({ ...input, characterID: HAULER }).message, /CEO/);
    assert.equal(SetHaulRoutes({ ...input, payload: null }).ok, false);
    assert.deepEqual(world.haulRoutes.of(CORP), { style: "safer" }, "a refused call changes nothing");
  } finally {
    setActivePlanning(null);
  }
  assert.match(fs.readFileSync(path.join(DIR, "../luCommand/client/lu_ui_pages.py"), "utf8"), /call\('SetHaulRoutes', \{'style': /, "the Settings page sends it");
});

test("wiring: a courier's flight is given the accepted contract's own deadline (accepted + its days), not the offer's expiry", async () => {
  const Module = require("node:module");
  const fakes = require("./helpers/playerCorp/piFakes");
  const { buildCorpWork } = require("../src/_secondary/playerCorporations/wiring");
  const { PLANNING_TABLE } = require("../src/_secondary/playerCorporations/members/memberLedger");
  const fileTime = (ms) => String(BigInt(ms) * 10000n + 116444736000000000n);
  const acceptedAtMs = roads.T0 - MINUTE;
  const record = { contractID: 980000777, status: 1, acceptorID: HAULER, assigneeID: CORP, startStationID: stationOf(S.A), endStationID: stationOf(S.B),
    dateExpired: fileTime(roads.T0 + 14 * 24 * 60 * MINUTE), dateAccepted: fileTime(acceptedAtMs), numDays: 3, volume: 10, plasticWrapItemID: 4242 };
  const modules = {
    "services/market/marketTopology": roads.gateMap(), "services/_shared/referenceData": fakes.fakeReferenceData(),
    "services/contracts/contractRuntimeState": { filterContractsForOwner: () => [], getContractRecord: () => record },
  };
  const realLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    const normal = String(request).replace(/\\/g, "/");
    for (const [suffix, loaded] of Object.entries(modules)) if (normal.endsWith(suffix)) return loaded;
    return realLoad.call(this, request, ...rest);
  };
  try {
    const repo = fakes.memoryRepo();
    repo.write(PLANNING_TABLE, `/couriers/${CORP}/980000777`, { contractID: 980000777, memberID: HAULER, stage: "accepting", hullID: "h", endStationID: stationOf(S.B) });
    const asked = [];
    const places = new Map([S.A, S.B].map((id) => [stationOf(id), { stationID: stationOf(id), solarSystemID: id }]));
    const work = buildCorpWork({
      engine: { worldData: { getStationByID: (id) => places.get(Number(id)) || null }, itemStore: { findItemById: () => null },
        itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 1 }) }, corporationRuntimeState: { getCorporationOffices: () => [] } },
      getCorporationRecord: () => ({ stationID: stationOf(S.A) }), standIn: { available: true },
      readMembers: () => [{ memberID: HAULER, career: "industrialist", sub: "hauler", docked: true, hulls: [], skills: {} }],
      setActiveHull: () => ({ success: true }), wallets: { getBalance: () => 1e9 }, divisions: { flagFor: () => 115 }, surplusSales: null,
      listIndustryStacks: () => [], planningRepo: repo, getBoard: () => null, typeName: String,
      flightTrip: (request) => { asked.push(request); return { success: true, data: { startedAtMs: roads.T0, arriveAtMs: roads.T0 + 1000 } }; },
    });
    await work.couriers.tick(CORP);
    assert.equal(asked.length, 1, "the trip was ordered");
    assert.equal(asked[0].deadlineMs, acceptedAtMs + 3 * 24 * 60 * MINUTE);
    assert.deepEqual([asked[0].fromSystemID, asked[0].toSystemID], [S.A, S.B]);
  } finally {
    Module._load = realLoad;
  }
});

// ---- the running server hands the one answer to every reader ----

test("wiring: the route book, the journey, the trip clock, the hauls in view, the plans and the pickups all ask haulRoutes", () => {
  const source = fs.readFileSync(path.join(DIR, "wiring.js"), "utf8");
  for (const [what, pattern] of Object.entries({
    "the journey": /createCorpFlightRuntime\(\{[^]*?haulWay: haulRoutes\.journeyWay,/,
    "the route book": /createCorpFlightComposition\(\{[^]*?waysOf: haulRoutes\.ways,/,
    "the trip clock": /dangerTripPlanner = \([^)]*\) => haulRoutes\.tripPlan\(corporationID, fromSystemID, toSystemID\)/,
    "the hauls in view": /routeOf: \(_fromSystemID, _toSystemID, trip\) => haulRoutes\.drawnWay\(trip\)/,
    "the plans": /combatMissionSettings,\n\s+haulRoutes,/,
    "the game's rounded high-sec rule": /isHighSec: \(systemID\) => engineApi\.securityBands\.getSecurityBand\(systemID\) === "highsec"/,
    "the game's null-sec": /isNullSec: \(systemID\) => engineApi\.securityBands\.getSecurityBand\(systemID\) === "nullsec"/,
    "the corp's danger ids": /dangerIDsOf: \(corporationID\) => \(activePlayerCorpDanger \? activePlayerCorpDanger\.dangerFactionIDsOf\(corporationID\) : \[\]\)/,
  })) assert.match(source, pattern, what);
});
