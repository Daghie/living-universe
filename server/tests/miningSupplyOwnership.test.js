"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningMissionFleetAdapter } = require("../src/_secondary/miningMissions/miningMissionFleetAdapter");

function adapter(rows, overrides = {}) {
  const claimed = [], released = [];
  const fleet = createMiningMissionFleetAdapter({ livingUniverse: { missions: {
    listMinerFlightSummaries: () => rows,
    claimMinerFlightForMission(id) { claimed.push(id); return { success: true, data: { flightID: id } }; },
    relocateMinerFlightToDutyRoute: () => ({ success: false, errorMsg: "NO_ROUTE_TO_DUTY_SYSTEM" }),
    releaseMinerFlightClaim(id) { released.push(id); return { success: true }; },
    ...overrides,
  } } });
  return { fleet, claimed, released };
}
const request = { missionID: "order", systemID: 2, routeID: "duty:2", corporationID: 10, factionID: 500020 };
const miner = (id, extra = {}) => ({ flightID: id, corporationID: 10, factionID: 500020,
  phase: "docked", holdUnits: 0, systemID: 2, ...extra });

test("ordinary orders never select a dedicated pirate wing", () => {
  const f = adapter([miner("dedicated", { pirateMining: true }), miner("ordinary")]);
  assert.equal(f.fleet.claimMiner(request).success, true);
  assert.deepEqual(f.claimed, ["ordinary"]);
});

test("a wing booked by another order reports that booking rather than a pirate-only restriction", () => {
  const f = adapter([miner("booked", { miningOrderNextStop: { missionID: "other-order" } })]);
  assert.equal(f.fleet.claimMiner(request).errorMsg, "MINER_RESERVED_FOR_NEXT_STOP");
  assert.deepEqual(f.claimed, []);
});

test("an order retains the actual relocation refusal and releases the failed claim", () => {
  const f = adapter([miner("remote", { systemID: 1 })]);
  assert.equal(f.fleet.claimMiner(request).errorMsg, "NO_ROUTE_TO_DUTY_SYSTEM");
  assert.deepEqual(f.released, ["remote"]);
});

test("a refused local claim does not hide another usable local wing", () => {
  const f = adapter([miner("a-refused"), miner("b-ready")], {
    claimMinerFlightForMission: id => id === "a-refused"
      ? { success: false, errorMsg: "MINER_DESTINATION_NOT_AUTHORIZED" }
      : { success: true, data: { flightID: id } },
  });
  const result = f.fleet.claimMiner(request);
  assert.equal(result.success, true);
  assert.equal(result.data.flightID, "b-ready");
});

test("a pirate ice plan takes only its native pirate expedition owner", () => {
  let nativeClaims = 0;
  const f = adapter([], {
    claimMinerFlightForMission: () => assert.fail("pirate ice must not acquire an ordinary mission claim"),
    claimKnownSpaceIce: request => {
      nativeClaims++;
      assert.equal(request.icePlan.pirateTrip, true);
      return { success: true, data: { flightID: "pirate" } };
    },
  });
  assert.equal(f.fleet.claimMiner({ ...request, routeID: "known-space-ice:site",
    resourceFamily: "ice", icePlan: { flightID: "pirate", pirateTrip: true } }).success, true);
  assert.equal(nativeClaims, 1);
});

const { createMiningOrderStops, MAX_CANDIDATES } = require("../src/_secondary/miningMissions/miningOrderStops");
const { releasePirateOrder } = require("../src/_secondary/miningMissions/miningOrderOwnership");
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");

function stopsFixture() {
  const flight = { flightID: "duty", family: "miner", homeCorporationID: 10, homeFactionID: 500001,
    rung: 3, phase: "duty", hold: 123, missionTypeID: 0,
    miningManifest: { cycleID: "home-trip", depositStatus: "mining", ore: [{ typeID: 1230, quantity: 123 }] } };
  const mission = { missionID: "order", phase: "planning", nextStopFlightID: null };
  const rows = [flight], marks = [];
  const deps = { flight: id => rows.find(row => row.flightID === id), route: () => ({ kind: "duty" }),
    holdUnits: f => f.hold || 0, mark: f => marks.push(f.flightID), mission: () => mission };
  const request = { missionID: "order", corporationID: 10, factionID: 500001, typeID: 19,
    resourceFamily: "ore", nowMs: 1000 };
  return { flight, mission, rows, deps, request, stops: createMiningOrderStops(deps) };
}

test("a next-stop booking preserves the home trip and holds only its docked departure", () => {
  const f = stopsFixture(), before = structuredClone(f.flight.miningManifest);
  const queued = f.stops.prepare(f.request, f.rows);
  assert.equal(queued.errorMsg, "MINER_FINISHING_HOME_TRIP");
  assert.equal(queued.data.nextStopFlightID, "duty");
  f.mission.nextStopFlightID = f.request.nextStopFlightID = "duty";
  assert.equal(f.stops.hold(f.flight, 2000), false);
  assert.deepEqual(f.flight.miningManifest, before);
  assert.equal(f.flight.hold, 123);
  assert.equal(f.flight.missionID, undefined);
  assert.equal(f.flight.missionTypeID, 0);
  f.flight.phase = "docked";
  assert.equal(f.stops.prepare(f.request, f.rows).success, false, "unload and credit precede assignment");
  f.flight.hold = 0;
  f.flight.miningManifest.depositStatus = "delivered";
  const resumed = createMiningOrderStops(f.deps);
  assert.equal(resumed.hold(f.flight, 3000), true);
  assert.equal(resumed.prepare(f.request, f.rows).success, true);
  assert.equal(f.flight.lastTransitionReason, "waiting-for-mining-order-at-next-stop");
  resumed.release("duty", "other");
  assert.ok(f.flight.miningOrderNextStop);
  resumed.release("duty", "order");
  assert.equal(f.flight.miningOrderNextStop, undefined);
  assert.deepEqual(f.flight.miningManifest.ore, before.ore);
});

test("cancellation frees a saved next-stop booking without changing cargo or receipts", () => {
  const f = stopsFixture();
  f.stops.prepare(f.request, f.rows);
  f.mission.nextStopFlightID = "duty";
  f.mission.phase = "failed";
  f.flight.phase = "docked";
  assert.equal(createMiningOrderStops(f.deps).hold(f.flight, 4000), false);
  assert.equal(f.flight.miningOrderNextStop, undefined);
  assert.equal(f.flight.hold, 123);
  assert.equal(f.flight.miningManifest.cycleID, "home-trip");
});

test("a saved booking with no cargo or journey progress is rebooked after its expected stop, despite moving wake times", () => {
  const f = stopsFixture();
  f.flight.nextTransitionAtMs = 10000;
  f.stops.prepare(f.request, f.rows);
  f.mission.nextStopFlightID = f.request.nextStopFlightID = "duty";
  const original = structuredClone(f.flight.miningManifest);
  f.rows.push({ ...structuredClone(f.flight), flightID: "available", phase: "docked", hold: 0,
    miningOrderNextStop: undefined, miningManifest: { cycleID: "other-trip", depositStatus: "delivered" } });
  const resumed = createMiningOrderStops(f.deps);
  f.flight.nextTransitionAtMs = 1000000;
  assert.equal(resumed.prepare({ ...f.request, nowMs: 609999 }, f.rows).success, false);
  const result = resumed.prepare({ ...f.request, nowMs: 610000 }, f.rows);
  assert.equal(result.success, true);
  assert.equal(result.data.nextStopFlightID, "available");
  assert.equal(f.flight.miningOrderNextStop, undefined);
  assert.equal(f.flight.phase, "duty", "rebooking does not interrupt the former wing's trip");
  assert.equal(f.flight.hold, 123);
  assert.deepEqual(f.flight.miningManifest, original);
});

test("a long healthy duty keeps its booking through the expected cycle and actual cargo progress", () => {
  const f = stopsFixture();
  f.flight.nextTransitionAtMs = 3600000;
  f.stops.prepare(f.request, f.rows);
  f.mission.nextStopFlightID = f.request.nextStopFlightID = "duty";
  const resumed = createMiningOrderStops(f.deps);
  assert.equal(resumed.prepare({ ...f.request, nowMs: 3500000 }, f.rows).data.nextStopFlightID, "duty");
  f.flight.hold++;
  f.flight.nextTransitionAtMs = 4500000;
  assert.equal(resumed.prepare({ ...f.request, nowMs: 4000000 }, f.rows).data.nextStopFlightID, "duty");
  assert.equal(resumed.prepare({ ...f.request, nowMs: 5000000 }, f.rows).data.nextStopFlightID, "duty");
  f.flight.phase = "docked"; f.flight.hold = 0; f.flight.miningManifest.depositStatus = "delivered";
  assert.equal(resumed.prepare({ ...f.request, nowMs: 5100000 }, f.rows).success, true);
});

test("a stalled booking with no alternative is released without immediately booking that wing again", () => {
  const f = stopsFixture();
  f.stops.prepare(f.request, f.rows);
  f.mission.nextStopFlightID = f.request.nextStopFlightID = "duty";
  const result = createMiningOrderStops(f.deps).prepare({ ...f.request, nowMs: 601000 }, f.rows);
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "NO_UNCLAIMED_HOME_DUTY_MINER");
  assert.equal(result.data.nextStopFlightID, null, "authority must clear the old saved pairing");
  assert.equal(f.flight.miningOrderNextStop, undefined);
  assert.equal(f.flight.hold, 123);
});

test("the authority persists removal of an exhausted next-stop booking across reload", () => {
  const rows = new Map();
  const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    saveMission: row => { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    pruneClosedMissions: () => 0 };
  let booked = true;
  const deps = { store, clock: () => 0, minerFleet: {
    prepareMiner: () => ({ success: false, errorMsg: booked ? "MINER_FINISHING_HOME_TRIP" : "NO_UNCLAIMED_HOME_DUTY_MINER",
      data: { nextStopFlightID: booked ? "stalled" : null } }),
    claimMiner: () => assert.fail("neither booking state permits a claim"),
  } };
  const authority = createMiningMissionAuthority(deps);
  const id = authority.requestMission({ typeID: 1230, corporationID: 10, factionID: 500001,
    requestedUnits: 60000, reason: "manufacturing-material-requirement", nowMs: 1000 }).data.missionID;
  authority.tick({ nowMs: 1001 });
  assert.equal(rows.get(id).nextStopFlightID, "stalled");
  booked = false;
  authority.tick({ nowMs: 40000 });
  const resumed = createMiningMissionAuthority(deps); resumed.resume();
  assert.equal(rows.get(id).nextStopFlightID, undefined);
  assert.equal(rows.get(id).phase, "planning");
  assert.equal(rows.get(id).lastError, "NO_UNCLAIMED_HOME_DUTY_MINER");
});

test("ordinary empire wings qualify by their named tier when no pirate rung is saved", () => {
  const f = stopsFixture();
  delete f.flight.rung;
  f.flight.tier = "experienced";
  assert.equal(f.stops.prepare(f.request, f.rows).data.nextStopFlightID, "duty");
});

test("next-stop search is bounded and progresses past unrelated flights", () => {
  const f = stopsFixture();
  f.rows.unshift(...Array.from({ length: MAX_CANDIDATES * 2 }, (_, i) => ({ flightID: `other-${i}` })));
  let reads = 0;
  f.deps.flight = id => { reads++; return f.rows.find(row => row.flightID === id); };
  const stops = createMiningOrderStops(f.deps);
  assert.equal(stops.prepare(f.request, f.rows).errorMsg, "MINER_NEXT_STOP_SEARCH_PENDING");
  assert.equal(reads, MAX_CANDIDATES);
  stops.prepare(f.request, f.rows);
  const result = stops.prepare(f.request, f.rows);
  assert.equal(result.data.nextStopFlightID, "duty");
  assert.ok(reads <= MAX_CANDIDATES * 3);
});

test("releasing a legacy pirate claim preserves exact cargo and completed receipt identities", () => {
  const flight = { flightID: "Serpentis", pirateMining: { resource: "ore" }, phase: "docked",
    missionID: "legacy-order", dutyRelocation: { missionID: "legacy-order", dutyRouteID: "ordinary" },
    miningManifest: { cycleID: "old-receipt", depositStatus: "delivered", ore: [{ typeID: 1230, quantity: 300 }] },
    hold: 7, stockReservationID: "issued-ship" };
  const before = structuredClone(flight);
  assert.equal(releasePirateOrder(flight, { release(id, owner) {
    assert.equal(id, "Serpentis"); assert.equal(owner, "legacy-order");
    flight.missionID = null; return { success: true };
  }, mark() {} }, 10), true);
  assert.equal(flight.dutyRelocation, undefined);
  assert.equal(flight.hold, before.hold);
  assert.deepEqual(flight.miningManifest, before.miningManifest);
  assert.equal(flight.stockReservationID, before.stockReservationID);
  assert.equal(releasePirateOrder(flight, { release: () => assert.fail("released twice"), mark() {} }, 20), false);
});

test("a Serpentis-shaped legacy claim is released by dispatch and resumes a pirate trip", () => {
  const { createPirateMining } = require("../src/_secondary/pirateMining");
  const flight = { flightID: "Serpentis", family: "miner", rung: 3, homeFactionID: 500020,
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100, phase: "docked",
    pirateMining: { resource: "ore" }, missionID: "ordinary", dutyRelocation: { missionID: "ordinary" },
    miningManifest: { cycleID: "settled", depositStatus: "delivered" } };
  const state = { flights: { Serpentis: flight } }, launches = [];
  const deps = { state: () => state, mark() {}, holdUnits: () => 0, supplied: () => true,
    releaseOrdinaryOrder: (f, now) => releasePirateOrder(f, { mark() {}, release() {
      flight.missionID = null; return { success: true };
    } }, now),
    destinations: () => [{ systemID: 2, systemIDs: [1, 2] }],
    site: () => ({ systemID: 2, anchorID: 200, typeID: 1230 }),
    journeys: { assign(id, spec) { launches.push([id, spec]); return { success: true }; } },
  };
  createPirateMining(deps)(1000);
  assert.equal(launches.length, 1);
  assert.equal(launches[0][1].kind, "mining_expedition");
  assert.equal(flight.lowsecExpedition.pirate, true);
  assert.equal(flight.dutyRelocation, undefined);
  assert.equal(flight.missionID, null);
});

test("an old unassigned ore mission expires, survives reload closed, and permits a fresh request", () => {
  const rows = new Map();
  const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    getMission: id => rows.has(id) ? structuredClone(rows.get(id)) : null,
    saveMission: m => { rows.set(m.missionID, structuredClone(m)); return { success: true }; },
    pruneClosedMissions: () => 0 };
  const deps = { store, clock: () => 0, orePlanningLifetimeMs: 1000,
    resourceIntelligence: { systemsForAsteroidType: () => [2] },
    minerFleet: { listMinableSystems: () => [{ systemID: 2, routeID: "duty:2" }],
      claimMiner: () => ({ success: false, errorMsg: "NO_DOCKED_MINER" }) } };
  const authority = createMiningMissionAuthority(deps);
  const request = { typeID: 1230, corporationID: 10, requestedUnits: 60000,
    reason: "manufacturing-material-requirement", nowMs: 1000 };
  const id = authority.requestMission(request).data.missionID;
  authority.tick({ nowMs: 1100 });
  assert.equal(store.getMission(id).phase, "planning");
  authority.tick({ nowMs: 2000 });
  assert.equal(store.getMission(id).phase, "failed");
  assert.match(store.getMission(id).lastError, /^ORE_PLANNING_TIMED_OUT:NO_DOCKED_MINER$/);
  const resumed = createMiningMissionAuthority(deps); resumed.resume();
  assert.equal(store.getMission(id).phase, "failed");
  const fresh = resumed.requestMission({ ...request, nowMs: 3000 });
  assert.equal(fresh.success, true);
  assert.notEqual(fresh.data.missionID, id);
});

for (const [reason, releases] of [["NO_REACHABLE_PERMITTED_ICE_FIELD", true], ["ICE_DISCOVERY_BACKLOG", false]]) {
test(`ice planning ${reason} ${releases ? "releases" : "retains"} its next-stop wing`, () => {
  const rows = new Map(), released = [];
  let docked = false;
  const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    saveMission: row => { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    pruneClosedMissions: () => 0, flush: () => ({ success: true }) };
  const authority = createMiningMissionAuthority({ store, clock: () => 0,
    resourceIntelligence: { systemsForResourceType: () => assert.fail("native ice discovery owns the source lookup") },
    minerFleet: {
    prepareMiner: () => ({ success: docked, errorMsg: "MINER_FINISHING_HOME_TRIP", data: { nextStopFlightID: "duty" } }),
    planKnownSpaceIce: () => ({ success: false, errorMsg: reason }),
    releaseWaitingMiner: (flightID, missionID) => released.push([flightID, missionID]),
    claimMiner: () => assert.fail("an unreachable order cannot claim a wing"),
  } });
  const requested = authority.requestMission({ typeID: 16265, corporationID: 10, factionID: 500001,
    stationID: 1, destinationSystemID: 2, requestedUnits: 202, resourceFamily: "ice",
    reason: "manufacturing-material-requirement", nowMs: 1000 });
  assert.equal(requested.success, true, requested.errorMsg);
  const id = requested.data.missionID;
  authority.tick({ nowMs: 1001 });
  assert.equal(rows.get(id).nextStopFlightID, "duty");
  docked = true;
  authority.tick({ nowMs: 40000 });
  assert.equal(rows.get(id).phase, "planning");
  assert.equal(rows.get(id).lastError, reason);
  assert.deepEqual(released, releases ? [["duty", id]] : []);
  assert.equal(rows.get(id).nextStopFlightID, releases ? undefined : "duty");
});
}


test("an ordinary order claims its booked next-stop wing instead of an unrelated local miner", () => {
  const f = adapter([miner("a-local"), miner("booked", { systemID: 1 })], {
    relocateMinerFlightToDutyRoute: () => ({ success: true, data: { relocating: true } }),
  });
  const result = f.fleet.claimMiner({ ...request, nextStopFlightID: "booked" });
  assert.equal(result.success, true);
  assert.equal(result.data.flightID, "booked");
  assert.deepEqual(f.claimed, ["booked"]);
});

test("a same-system order changes to the surveyed belt before reporting assignment", () => {
  const moved = [];
  const f = adapter([miner("local", { routeID: "duty:wrong-belt" })], {
    relocateMinerFlightToDutyRoute(id, routeID) {
      moved.push([id, routeID]); return { success: true, data: { relocating: false } };
    },
  });
  assert.equal(f.fleet.claimMiner(request).success, true);
  assert.deepEqual(moved, [["local", "duty:2"]]);
});


test("a basic ore order books a wing returning to the actual requested dock", () => {
  const f = stopsFixture();
  f.flight.operationalBaseStationID = 200;
  Object.assign(f.request, { typeID: 1230, stationID: 100 });
  f.rows.push({ ...f.flight, flightID: "delivery-base", operationalBaseStationID: 100 });
  const result = f.stops.prepare(f.request, f.rows);
  assert.equal(result.data.nextStopFlightID, "delivery-base");
  assert.equal(f.flight.miningOrderNextStop, undefined);
});


test("basic home orders retain the ordinary claim path's entry-tier eligibility", () => {
  const f = stopsFixture();
  Object.assign(f.flight, { rung: 0, tier: "entry", operationalBaseStationID: 100 });
  Object.assign(f.request, { typeID: 1230, stationID: 100 });
  assert.equal(f.stops.prepare(f.request, f.rows).data.nextStopFlightID, f.flight.flightID);
});


test("a native home ore trip retains its order beyond the short phase clock and through reload", () => {
  const rows = new Map();
  const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    saveMission: row => { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    pruneClosedMissions: () => 0 };
  let data = { mining: true, oreTripActive: true };
  let releases = 0;
  const deps = { store, clock: () => 0, resourceIntelligence: { systemsForAsteroidType: () => [2] },
    minerFleet: { listMinableSystems: () => [{ systemID: 2, routeID: "duty:2" }],
      claimMiner: () => ({ success: true, data: { flightID: "home" } }),
      reportMiner: () => ({ success: true, data }),
      releaseMiner: () => { releases++; return { success: true }; } } };
  let authority = createMiningMissionAuthority(deps);
  const id = authority.requestMission({ typeID: 1230, corporationID: 10, requestedUnits: 60000,
    reason: "manufacturing-material-requirement", nowMs: 1000 }).data.missionID;
  authority.tick({ nowMs: 2000 }); authority.tick({ nowMs: 3000 });
  authority = createMiningMissionAuthority(deps); authority.resume();
  authority.tick({ nowMs: 2400000 });
  assert.equal(rows.get(id).phase, "mining");
  assert.equal(releases, 0);
  data = { returning: true, oreTripActive: true }; authority.tick({ nowMs: 2500000 });
  authority.tick({ nowMs: 5000000 });
  assert.equal(rows.get(id).phase, "returning");
  assert.equal(releases, 0);
  data = { delivered: true, deliveredUnits: 60000, deliveryID: "one-trip" };
  authority.tick({ nowMs: 5001000 }); authority.tick({ nowMs: 5002000 });
  assert.equal(rows.get(id).phase, "complete");
  assert.equal(rows.get(id).deliveredUnits, 60000);
  assert.equal(releases, 1);
});
