"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { canResumeRetiringIceCargo } = require("../src/space/npc/ambientTraffic/livingMissionJourney");

test("retirement recovery requires the durable pre-existing work plan and unsettled whole flight", () => {
  const operation = { status: "recovery", startedAtMs: 10 };
  const flight = { flightID: "miner", actorIDs: ["a", "b"], retirementOperationID: "retire",
    knownSpaceIceExpedition: operation };
  const record = { operationID: "retire", outgoingFlightID: "miner", outgoingActorIDs: ["a", "b"],
    createdAtMs: 20, state: "retirement_pending_busy" };
  assert.equal(canResumeRetiringIceCargo(flight, operation, record, true), true);
  assert.equal(canResumeRetiringIceCargo(flight, operation, record, false), false);
  for (const patch of [{ createdAtMs: 5 }, { outgoingFlightID: "other" },
    { equipmentSettledAtMs: 30 }, { outgoingReleasedAtMs: 30 },
    { outgoingActorIDs: ["a"] }, { state: "custody_settlement_pending" }]) {
    assert.equal(canResumeRetiringIceCargo(flight, operation, { ...record, ...patch }, true), false);
  }
});

function fixture() {
  let flight = { flightID: "patrol", actorIDs: ["a", "b"], currentSystemID: 1,
    currentNodeIndex: 0, direction: 1, routeID: "ordinary", phase: "docked", entityIDs: [] };
  const actors = [{ actorID: "a", currentSystemID: 1 }, { actorID: "b", currentSystemID: 1 }];
  const calls = { spawn: 0, cleanup: 0, warps: 0, resume: 0, detached: 0, departures: [] };
  let observed = 0, pinned = false, landed = true, budget = true;
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, systemID,
    kind: "station", position: { x: systemID * 1000000, y: 0, z: 0 } });
  const route = { systemIDs: [1, 4], endpointStationIDs: [100, 400] };
  const deps = {
    getFlight: () => flight, getRoute: () => route, getSpaceRuntime: () => ({}),
    getPath(source, target) {
      if (source > 3 || target > 3) return [];
      return Array.from({ length: Math.abs(target - source) + 1 }, (_, i) => source + i * Math.sign(target - source));
    },
    getGate: (source, target) => Math.abs(source - target) === 1 ? anchor(source, source * 10 + target) : null,
    getAnchor: (system, id) => id === system * 100 ? anchor(system) : null,
    getHomeAnchor: () => anchor(1), getOrigin: () => anchor(flight.currentSystemID),
    liveOrigin: () => anchor(flight.currentSystemID),
    sync: f => actors.forEach(a => { a.currentSystemID = f.currentSystemID; }),
    mark: () => {}, schedule: () => {}, detachRoaming: () => { calls.detached++; },
    estimate: () => 10000, transitMs: () => 5000, capture: () => {},
    departure: (_r, f, gate, now) => calls.departures.push({ source: f.currentSystemID, gate: gate.itemID, now }),
    cleanup: f => { if (f.materialized) calls.cleanup++; f.materialized = false; f.entityIDs = []; },
    observed: (_r, system) => observed === system,
    spawn: (_r, f) => { calls.spawn++; if (!budget) return false; f.materialized = true; f.entityIDs = [11, 12]; return true; },
    pinned: () => pinned, landed: () => landed, nearTarget: () => false, approach: () => false,
    warp: () => { calls.warps++; return true; }, tickWarp: () => true,
    recordLosses: () => {}, resume: () => { calls.resume++; },
  };
  let journeys = createMissionJourneys(deps);
  return { calls, actors, deps,
    get flight() { return flight; }, get journeys() { return journeys; },
    assign: () => journeys.assign("patrol", { ownerID: "dispatch", destination: { systemID: 3, anchorID: 300 } }, 0),
    tick: now => journeys.tick({}, flight, now),
    observe: value => { observed = value; }, pin: value => { pinned = value; },
    landed: value => { landed = value; }, budget: value => { budget = value; },
    restart(now) { flight = JSON.parse(JSON.stringify(flight)); flight.materialized = false;
      journeys = createMissionJourneys(deps); journeys.recover(flight, now); },
  };
}

test("a local reservation can hold the scout's actual position without a staging warp", () => {
  const f = fixture(); f.flight.materialized = true; f.observe(1);
  assert.equal(f.journeys.assign("patrol", { ownerID: "hunt", holdPosition: true,
    destination: { systemID: 1, anchorID: 100 } }, 1).success, true);
  f.tick(2); f.tick(60001);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.equal(f.flight.missionJourney.stage, "holding");
  assert.equal(f.calls.warps, 0);
  assert.equal(f.flight.currentSystemID, 1);
});

test("a remote response spends time in every gate system without ticking physical hulls", () => {
  const f = fixture();
  assert.equal(f.assign().success, true);
  for (const now of [0, 9999]) { f.tick(now); assert.equal(f.flight.currentSystemID, 1); }
  f.tick(10000);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.flight.missionJourney.stage, "transit");
  assert.deepEqual(f.actors.map(a => a.currentSystemID), [2, 2]);
  f.tick(15000); f.tick(24999);
  assert.equal(f.flight.currentSystemID, 2);
  f.tick(25000); f.tick(30000); f.tick(39999);
  assert.equal(f.flight.missionJourney.status, "outbound");
  f.tick(40000);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.equal(f.flight.currentNodeIndex, 0, "ordinary corridor cursor is untouched");
  assert.equal(f.calls.spawn, 0);
  assert.deepEqual(f.calls.departures, [], "virtual hulls cannot generate witnessed exits");
  assert.equal(f.calls.resume, 0, "mission arrival cannot settle an economic job");
});

for (const kind of ["mining_expedition", "ice_mining", "gas_harvesting"]) {
test(`a ${kind} miner docks at its actual station, stays docked through observation/reload, and undocks to return`, () => {
  const f = fixture(); f.flight.family = "miner";
  // Use the same already-owned journey after its native claim; cargo ownership
  // is tested by the expedition fixtures, while this exercises real travel.
  assert.equal(f.assign().success, true);
  f.flight.miningManifest = { cycleID: "same-cargo", ore: [{ typeID: 7, quantity: 123 }] };
  f.flight.missionJourney.kind = kind;
  const cargo = structuredClone(f.flight.miningManifest);
  for (const at of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(at);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.flight.materialized, false);
  assert.equal(f.flight.missionJourney.origin.itemID, 300, "the next leg starts at the delivery dock");
  f.observe(3); f.tick(100000);
  assert.equal(f.calls.spawn, 0, "watching the station cannot rematerialize a docked miner in space");
  f.restart(100001);
  assert.equal(f.flight.phase, "docked");
  assert.deepEqual(f.flight.miningManifest, cargo);
  assert.equal(f.journeys.returnHome("patrol", "dispatch", 100002).success, true);
  f.observe(0); f.tick(100003);
  assert.equal(f.flight.phase, "mission_travel");
  assert.equal(f.flight.missionJourney.origin.itemID, 300);
});
}

test("an observed miner captures its actual cargo and removes its hulls only after the station approach lands", () => {
  const f = fixture(); f.flight.family = "miner";
  assert.equal(f.assign().success, true);
  f.flight.miningManifest = { cycleID: "physical-trip", ore: [{ typeID: 7, quantity: 123 }] };
  for (const at of [0, 10000, 15000, 25000, 30000]) f.tick(at);
  let captured;
  f.deps.capture = (_runtime, flight) => { captured = { materialized: flight.materialized,
    cargo: structuredClone(flight.miningManifest) }; };
  f.deps.nearTarget = () => true;
  f.observe(3); f.tick(30001);
  assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.phase, "mission_travel");
  f.tick(35000);
  assert.equal(f.flight.materialized, true, "finish the approach dwell before docking");
  f.tick(35001);
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.flight.materialized, false);
  assert.equal(captured.materialized, true);
  assert.deepEqual(captured.cargo, f.flight.miningManifest);
  assert.equal(f.calls.cleanup, 1);
  f.tick(95001);
  assert.equal(f.calls.spawn, 1, "docked hulls stay absent from the station grid");
});

test("invalid routes and competing owners cannot claim or redirect a flight", () => {
  const f = fixture();
  assert.equal(f.journeys.assign("patrol", { ownerID: "x", destination: { systemID: 9, anchorID: 900 } }, 0).success, false);
  assert.equal(f.flight.missionJourney, undefined);
  assert.equal(f.assign().success, true);
  assert.equal(f.assign().errorMsg, "FLIGHT_RESERVED");
  assert.equal(f.journeys.cancel("patrol", "other", 1).errorMsg, "JOURNEY_NOT_OWNED");
  assert.equal(f.calls.detached, 1);
});

test("production ice adapter claims the miner before its matching expedition starts a real journey", () => {
  const { createKnownSpaceIceExpeditions } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");
  const { createMiningMissionFleetAdapter } = require("../src/_secondary/miningMissions/miningMissionFleetAdapter");
  const f = fixture();
  f.flight.family = "miner";
  f.flight.miningManifest = { depositStatus: "credited", depositID: "previous-trip" };
  const field = { siteID: 300, instanceID: 9, rotationIndex: 0,
    position: { x: 1, y: 0, z: 0 }, remainingUnitsByTypeID: { 16265: 2000 }, members: [] };
  const service = createKnownSpaceIceExpeditions({
    state: () => ({ flights: { patrol: f.flight } }), journeys: f.journeys,
    candidateSystems: () => [3], listFleets: () => [],
    ensureSystem: () => true, rankField: () => ({ success: true }),
    rankSystem: () => ({ success: true }), listFields: () => [field],
    destinationStation: () => ({ stationID: 100, systemID: 1 }), checkpoint: () => true,
  });
  const adapter = createMiningMissionFleetAdapter({ livingUniverse: { missions: {
    claimMinerFlightForMission(flightID, missionID) {
      assert.equal(flightID, "patrol");
      f.flight.missionID = missionID;
      return { success: true };
    },
    claimKnownSpaceIce: service.claim,
    releaseMinerFlightClaim() { delete f.flight.missionID; },
  } } });
  const result = adapter.claimMiner({ missionID: "ice", routeID: "known-space-ice:9",
    typeID: 16265, requestedUnits: 2000, resourceFamily: "ice",
    icePlan: { flightID: "patrol", systemID: 3, instanceID: 9, rotationIndex: 0, field },
  });
  assert.equal(result.success, true, result.errorMsg);
  assert.equal(f.flight.missionID, "ice");
  assert.equal(f.flight.missionJourney.ownerID, "ice");
  f.tick(0);
  assert.equal(f.flight.currentSystemID, 1, "a claim cannot teleport to the field");
});

test("returned ice custody resumes through production gate travel without opening other loaded flights", () => {
  const f = fixture();
  f.flight.miningManifest = { ore: [{ typeID: 16265, quantity: 2000 }] };
  f.flight.missionID = "ice";
  f.flight.knownSpaceIceExpedition = { ownerID: "ice", status: "recovery", minedUnits: 2000,
    destinationSystemID: 3, destinationStationID: 300 };
  f.flight.lastMissionJourney = { ownerID: "ice", status: "returned" };
  const spec = { ownerID: "ice", kind: "known_space_ice", recoveryUnits: 2000,
    destination: { systemID: 3, anchorID: 300 } };
  assert.equal(f.journeys.assign("patrol", spec, 0).errorMsg, "FLIGHT_RESERVED");
  for (const invalid of [
    { ...spec, ownerID: "other" }, { ...spec, recoveryUnits: 1999 },
    { ...spec, destination: { systemID: 2, anchorID: 200 } },
  ]) assert.equal(f.journeys.resumeIceCargo("patrol", invalid, 0).success, false);
  f.flight.freightJobID = "other-custody";
  assert.equal(f.journeys.resumeIceCargo("patrol", spec, 0).success, false);
  delete f.flight.freightJobID;
  f.flight.missionID = "other";
  assert.equal(f.journeys.resumeIceCargo("patrol", spec, 0).success, false);
  f.flight.missionID = "ice";
  assert.equal(f.journeys.resumeIceCargo("patrol", spec, 0).success, true);
  for (const now of [0, 10000, 15000, 25000, 30000, 39999]) f.tick(now);
  assert.equal(f.flight.missionJourney.status, "outbound");
  f.tick(40000);
  assert.equal(f.flight.currentSystemID, 3);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.equal(f.flight.miningManifest.ore[0].quantity, 2000);
});

test("freight, mining and replacement ownership cannot be silently stolen", () => {
  for (const hold of [{ freightJobID: "cargo" }, { missionID: "mining" },
    { miningManifest: { ore: [] } }, { replacementDemandIDs: ["replacement"] }, { encounterID: "battle" }]) {
    const f = fixture(); Object.assign(f.flight, hold);
    assert.equal(f.assign().errorMsg, "FLIGHT_RESERVED");
  }
});

test("restart retains the transit deadline and never fast-forwards over intermediate systems", () => {
  const f = fixture(); f.assign(); f.tick(0); f.tick(10000);
  f.restart(12000); f.tick(14999);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.flight.nextTransitionAtMs, 15000);
  f.tick(900000);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.flight.missionJourney.dueAtMs, 910000);
});

test("observing an intermediate system materializes the reserved patrol and tackle holds it indefinitely", () => {
  const f = fixture(); f.assign(); f.tick(0); f.tick(10000); f.observe(2); f.tick(15000);
  assert.equal(f.calls.spawn, 1);
  const hulls = f.flight.entityIDs;
  f.pin(true);
  assert.equal(f.journeys.cancel("patrol", "dispatch", 16000).success, true);
  for (const now of [16000, 700000, 900000]) f.tick(now);
  assert.equal(f.flight.entityIDs, hulls);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.calls.cleanup, 0);
  assert.equal(f.calls.warps, 1);
  f.pin(false); f.tick(901000);
  assert.equal(f.flight.missionJourney.status, "returning");
  assert.equal(f.flight.currentSystemID, 2);
});

test("cancellation during gate transit waits for transit, then flies each return leg exactly once", () => {
  const f = fixture(); f.assign(); f.tick(0); f.tick(10000);
  f.journeys.cancel("patrol", "dispatch", 11000); f.tick(11000);
  assert.equal(f.flight.missionJourney.stage, "transit");
  f.restart(12000); f.tick(15000);
  assert.equal(f.flight.missionJourney.status, "returning");
  assert.deepEqual(f.flight.missionJourney.systemIDs, [2, 1]);
  f.tick(25000); f.tick(30000); f.tick(40000);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
  f.tick(50000);
  assert.equal(f.calls.resume, 1);
  assert.equal(f.flight.routeID, "ordinary");
});

test("a full physical budget delays observed travel instead of jumping past the observer", () => {
  const f = fixture(); f.assign(); f.observe(1); f.budget(false);
  for (const now of [0, 10000, 900000]) f.tick(now);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.missionJourney.status, "outbound");
  assert.equal(f.flight.nextTransitionAtMs, 901000);
});

test("diversion waits for an issued physical warp to land", () => {
  const f = fixture(); f.assign(); f.observe(1); f.tick(0); f.tick(1);
  f.landed(false);
  f.journeys.divert("patrol", "dispatch", { systemID: 2, anchorID: 200 }, 2);
  f.tick(2);
  assert.equal(f.flight.missionJourney.destination.systemID, 3);
  f.landed(true); f.tick(3);
  assert.equal(f.flight.missionJourney.destination.systemID, 2);
  assert.equal(f.calls.cleanup, 0);
});

test("emptying an observed system virtualizes the same journey without a free jump", () => {
  const f = fixture(); f.assign(); f.observe(1); f.tick(0);
  f.observe(0); f.tick(6000);
  assert.equal(f.flight.materialized, false);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.missionJourney.dueAtMs, 16000);
  assert.equal(f.calls.cleanup, 1);
});

test("a completed warp and an expired gate timer cannot jump ships that moved away during combat", () => {
  const f = fixture(); f.assign(); f.observe(1); f.tick(0); f.tick(1000); f.tick(2000);
  assert.equal(f.flight.currentSystemID, 1);
  f.deps.nearTarget = () => true;
  f.tick(3000);
  assert.equal(f.flight.missionJourney.physicalStage, "dwell");
  f.pin(true); f.tick(20000);
  f.deps.nearTarget = () => false;
  f.pin(false); f.tick(21000);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.calls.cleanup, 0);
  f.deps.nearTarget = () => true;
  f.tick(22000); f.tick(26999);
  assert.equal(f.flight.currentSystemID, 1);
  f.tick(27000);
  assert.equal(f.flight.currentSystemID, 2);
  assert.deepEqual(f.calls.departures, [{ source: 1, gate: 12, now: 27000 }],
    "the actual physical jump publishes its exit before the source hull disappears");
});

test("arrival remains observable, while a completely lost gang releases its reservation without spawning", () => {
  const f = fixture(); f.assign();
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  f.observe(3); f.tick(41000);
  assert.equal(f.calls.spawn, 1);
  f.flight.missionJourney.casualties = ["a", "b"];
  f.flight.materialized = false;
  f.tick(42000);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.lastMissionJourney.status, "lost");
  assert.equal(f.calls.spawn, 1);
  f.tick(43000);
  assert.equal(f.calls.resume, 1);
});

test("repeating a cancellation does not keep restarting the return crossing", () => {
  const f = fixture(); f.assign(); f.tick(0); f.tick(10000);
  f.journeys.cancel("patrol", "dispatch", 11000); f.tick(15000);
  const deadline = f.flight.missionJourney.dueAtMs;
  f.journeys.cancel("patrol", "dispatch", 18000); f.tick(18000);
  assert.equal(f.flight.missionJourney.dueAtMs, deadline);
  assert.equal(f.flight.missionJourney.pending, undefined);
});

test("handoff requires arrival, the current owner and freedom from tackle", () => {
  const f = fixture();
  const spec = { ownerID: "escort", destination: { systemID: 3, anchorID: 300 } };
  assert.equal(f.journeys.assign("patrol", { ownerID: "standby", kind: "security_standby",
    destination: { systemID: 1, anchorID: 100 } }, 0).success, true);
  assert.equal(f.journeys.handoff("patrol", "standby", spec, 1).success, false);
  f.tick(0); f.tick(10000);
  assert.equal(f.flight.missionJourney.status, "arrived");
  f.flight.missionJourney.hulls = { a: { armorDamage: 0.4, charges: 7 } };
  f.flight.missionJourney.casualties = ["b"];
  f.flight.missionJourney.bookedCasualties = ["b"];
  assert.equal(f.journeys.handoff("patrol", "other", spec, 10001).success, false);
  f.pin(true);
  assert.equal(f.journeys.handoff("patrol", "standby", spec, 10001).success, false);
  f.pin(false);
  assert.equal(f.journeys.handoff("patrol", "standby", { ...spec,
    destination: { systemID: 9, anchorID: 900 } }, 10001).success, false);
  assert.equal(f.flight.missionJourney.ownerID, "standby");
  assert.equal(f.journeys.handoff("patrol", "standby", spec, 10002).success, true);
  assert.equal(f.flight.missionJourney.ownerID, "escort");
  assert.deepEqual(f.flight.missionJourney.hulls, { a: { armorDamage: 0.4, charges: 7 } });
  assert.deepEqual(f.flight.missionJourney.casualties, ["b"]);
  assert.deepEqual(f.flight.missionJourney.bookedCasualties, ["b"]);
  assert.equal(f.journeys.assign("patrol", { ...spec, ownerID: "rival" }, 10003).success, false);
});

test("an off-route scout hands its arrived patrol to a hunt while keeping the original return and hulls", () => {
  const f = fixture(); f.assign();
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  const j = f.flight.missionJourney;
  assert.equal(j.status, "arrived");
  assert.equal(f.flight.currentSystemID, 3, "outside ordinary route [1,4]");
  j.kind = "pirate_scout_patrol";
  j.hulls = { a: { armorDamage: 0.4, charges: 7 } };
  j.casualties = ["b"];
  const home = structuredClone(j.home);
  const spec = { ownerID: "hunt", kind: "pirate_hunt", preserveHome: true, holdPosition: true,
    destination: { systemID: 3, anchorID: 300 } };
  f.pin(true);
  assert.equal(f.journeys.handoff("patrol", "dispatch", spec, 40001).success, false);
  f.pin(false);
  assert.equal(f.journeys.handoff("patrol", "dispatch", spec, 40002).success, true);
  assert.equal(j.status, "arrived");
  assert.deepEqual(j.home, home);
  assert.deepEqual(j.hulls, { a: { armorDamage: 0.4, charges: 7 } });
  assert.deepEqual(j.casualties, ["b"]);
  assert.equal(f.journeys.returnHome("patrol", "hunt", 41000).success, true);
  for (const now of [41000, 51000, 56000, 66000, 71000, 81000]) f.tick(now);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.missionJourney, null);
});

// Issue #358: a journey flight skips the ordinary tickPhysical, so its own 'warping' stage needs its own bound.
test("a journey warp that never lands falls back to a fresh leg instead of waiting forever (#358)", () => {
  const f = fixture(); f.assign(); f.observe(1); f.tick(0); f.tick(1000);
  assert.equal(f.flight.missionJourney.physicalStage, "warping");
  const revision = f.flight.missionJourney.revision;
  f.landed(false);
  for (let now = 2000; now < 121000; now += 1000) f.tick(now);
  assert.equal(f.flight.missionJourney.physicalStage, "warping", "inside the ordinary 120 s warp bound it keeps waiting");
  assert.equal(f.calls.cleanup, 0);
  f.tick(121000);
  const j = f.flight.missionJourney;
  assert.notEqual(j.physicalStage, "warping", "past the bound the stage is left");
  assert.equal(j.stage, "travel");
  assert.equal(j.cursor, 0, "no free jump past the observer");
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.materialized, false);
  assert.equal(f.calls.cleanup, 1);
  assert.equal(j.legStartedAtMs, 121000, "the leg is recomputed from the actual position");
  assert.equal(f.flight.nextTransitionAtMs, 122000, "not left overdue: the one-second cadence is kept");
  assert.equal(j.status, "outbound");
  assert.equal(j.ownerID, "dispatch");
  assert.equal(j.revision, revision, "the journey record itself is not renewed");
  assert.deepEqual(j.casualties, []);
  f.tick(122000);
  assert.equal(f.calls.spawn, 2, "an observed system gets the hulls back on the leg's own clock");
});

test("a journey warp that lands inside the bound is untouched by the timeout (#358)", () => {
  const f = fixture(); f.assign(); f.observe(1); f.tick(0); f.tick(1000);
  f.landed(false);
  for (let now = 2000; now < 100000; now += 1000) f.tick(now);
  f.landed(true); f.tick(100000);
  assert.equal(f.flight.missionJourney.physicalStage, null);
  assert.equal(f.calls.cleanup, 0);
  assert.equal(f.flight.missionJourney.legStartedAtMs, 0);
  for (let now = 101000; now < 300000; now += 1000) f.tick(now);
  assert.equal(f.calls.cleanup, 0, "a later stage never inherits an old warp clock");
});

// Issue #358, second hang: the production tickWarp stays false while the warp order is refused (phase stays ALIGNING).
test("a journey warp that is refused forever leaves 'aligning' after the same bound (#358)", () => {
  const f = fixture(); f.assign(); f.observe(1);
  f.deps.tickWarp = () => false;
  f.tick(0);
  assert.equal(f.flight.missionJourney.physicalStage, "aligning");
  const revision = f.flight.missionJourney.revision;
  for (let now = 1000; now < 120000; now += 1000) f.tick(now);
  assert.equal(f.flight.missionJourney.physicalStage, "aligning", "inside the 120 s bound it keeps trying");
  assert.equal(f.calls.cleanup, 0);
  f.tick(120000);
  const j = f.flight.missionJourney;
  assert.notEqual(j.physicalStage, "aligning", "past the bound the stage is left");
  assert.equal(j.stage, "travel");
  assert.equal(j.cursor, 0, "no free jump past the observer");
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.materialized, false);
  assert.equal(f.calls.cleanup, 1);
  assert.equal(j.legStartedAtMs, 120000);
  assert.equal(f.flight.nextTransitionAtMs, 121000, "not left overdue");
  assert.equal(j.status, "outbound");
  assert.equal(j.ownerID, "dispatch");
  assert.equal(j.revision, revision);
  f.tick(121000);
  assert.equal(f.calls.spawn, 2, "an observed system gets the hulls back on the leg's own clock");
});

test("an alignment that is accepted restarts the clock for the warp itself (#358)", () => {
  const f = fixture(); f.assign(); f.observe(1);
  let ticks = 0;
  f.deps.tickWarp = () => ++ticks > 99;       // refused for 99 s, accepted on the 100th try (t = 100 s)
  f.landed(false);
  for (let now = 0; now <= 100000; now += 1000) f.tick(now);
  assert.equal(f.flight.missionJourney.physicalStage, "warping");
  for (let now = 101000; now < 220000; now += 1000) f.tick(now);   // 119 s of warp, 219 s after the first align
  assert.equal(f.flight.missionJourney.physicalStage, "warping", "the warp bound counts from the warp, not the align");
  assert.equal(f.calls.cleanup, 0);
  f.tick(220000);
  assert.notEqual(f.flight.missionJourney.physicalStage, "warping");
  assert.equal(f.calls.cleanup, 1);
});

// Issue #358 review (8): a tackled or scrambled ship is held by the pin; that time must not count toward the bound.
for (const stage of ["aligning", "warping"]) {
test(`time held by the combat pin does not count toward the ${stage} bound (#358)`, () => {
  const f = fixture(); f.assign(); f.observe(1); f.landed(false);
  if (stage === "aligning") { f.deps.tickWarp = () => false; f.tick(0); } else { f.tick(0); f.tick(1000); }
  assert.equal(f.flight.missionJourney.physicalStage, stage);
  for (let now = 2000; now < 30000; now += 1000) f.tick(now);   // 28-29 s free
  f.pin(true);
  for (let now = 30000; now < 200000; now += 10000) f.tick(now);   // held 170 s
  assert.equal(f.calls.cleanup, 0);
  f.pin(false);
  f.tick(200000);
  assert.equal(f.calls.cleanup, 0, "no clean-up on the first free tick after a long hold");
  assert.equal(f.flight.missionJourney.physicalStage, stage);
  for (let now = 201000; now < 320000; now += 1000) f.tick(now);
  assert.equal(f.calls.cleanup, 0, "a normal 119 s of free time is still inside the bound");
  f.tick(320000);
  assert.equal(f.calls.cleanup, 1, "and 120 s of free time after the hold trips it");
});
}

// #507 (port 261115.2): NPC thinks are event driven and a settled fight re-checks only every 3-4.25 s, so a hull given
// a journey (assign) or told to go home (returnHome) kept shooting until its next think. Both wake the flight's hulls
// at once (npcThinkWake); a parked hull (mining crew, MAX_SAFE_INTEGER) stays parked.
function withLiveHulls(f, run) {
  const registry = require("../src/space/npc/npcRegistry");
  const ids = [9_630_001, 9_630_002];
  f.flight.materialized = true; f.flight.entityIDs = ids.slice();
  registry.registerController({ entityID: ids[0], systemID: 1, nextThinkAtMs: 60_000 });
  registry.registerController({ entityID: ids[1], systemID: 1, nextThinkAtMs: Number.MAX_SAFE_INTEGER });
  try { run(id => registry.getControllerByEntityID(id).nextThinkAtMs, ids); } finally { ids.forEach(id => registry.unregisterController(id)); }
}

test("#507 assigning a journey to a materialized flight wakes its hulls once; a parked hull stays parked", () => {
  const f = fixture();
  withLiveHulls(f, (thinkAt, [shooter, parked]) => {
    assert.equal(f.assign().success, true);
    assert.equal(thinkAt(shooter), 0, "the hull thinks on the next tick instead of shooting for up to 4 s");
    assert.equal(thinkAt(parked), Number.MAX_SAFE_INTEGER);
  });
});

test("#507 a refused assign does not wake anything", () => {
  const f = fixture();
  withLiveHulls(f, (thinkAt, [shooter]) => {
    f.pin(true);
    assert.equal(f.assign().success, false);
    assert.equal(thinkAt(shooter), 60_000);
  });
});

test("#507 returnHome wakes the hulls, and repeating the same order does not wake them again", () => {
  const f = fixture();
  withLiveHulls(f, (thinkAt, ids) => {
    const [shooter] = ids;
    assert.equal(f.assign().success, true);
    f.tick(0);
    f.flight.materialized = true; f.flight.entityIDs = ids.slice(); // the fixture's tick despawned the unobserved hulls
    require("../src/space/npc/npcRegistry").getControllerByEntityID(shooter).nextThinkAtMs = 60_000;
    assert.equal(f.journeys.returnHome("patrol", "dispatch", 1000).success, true);
    assert.equal(thinkAt(shooter), 0, "returnHome wakes the hull");
    require("../src/space/npc/npcRegistry").getControllerByEntityID(shooter).nextThinkAtMs = 60_000;
    assert.equal(f.journeys.returnHome("patrol", "dispatch", 1001).success, true);
    assert.equal(thinkAt(shooter), 60_000, "the same order again is not a change");
  });
});

// T3d v3 (perf): the end-of-tick save of a journey changes flight fields only on a quiet pass (virtual before and after,
// same leg and stage: the holding re-arm, a leg still flying); d.sync marks a pilot whose system changed. Such a pass
// passes { actors: false } so the checkpoint does not compare the whole crew; every other pass names the crew.
function markLog(f) {
  const marks = [];
  f.deps.mark = (flight, options) => marks.push(options && options.actors === false ? "flight" : "crew");
  return marks;
}
test("T3d v3: a virtual holding journey's re-arm saves the flight row only; a new order still names the crew", () => {
  const f = fixture(); const marks = markLog(f);
  assert.equal(f.journeys.assign("patrol", { ownerID: "hunt", holdPosition: true,
    destination: { systemID: 1, anchorID: 100 } }, 1).success, true);
  f.tick(2); f.tick(60001);
  assert.equal(f.flight.missionJourney.stage, "holding");
  assert.ok(!f.flight.materialized);
  marks.length = 0;
  for (let now = 120001; now <= 420001; now += 60000) f.tick(now);
  assert.ok(marks.length >= 5, `the holding re-arm still saves the flight (${marks.length})`);
  assert.deepEqual([...new Set(marks)], ["flight"], "no quiet holding pass names the crew");
  marks.length = 0;
  assert.equal(f.journeys.returnHome("patrol", "hunt", 420002).success, true);
  assert.ok(marks.includes("crew"), "positive control: a new order (redirect) still names the crew");
});
test("T3d v3 positive controls: a leg begun or completed, and a wing on a grid, still name the crew", () => {
  const f = fixture(); const marks = markLog(f);
  assert.equal(f.assign().success, true);
  marks.length = 0;
  f.tick(0);
  assert.equal(f.flight.missionJourney.stage, "travel");
  assert.deepEqual(marks, ["crew"], "the pass that begins a leg names the crew");
  marks.length = 0;
  f.tick(5000);
  assert.deepEqual(marks, ["flight"], "a leg still flying (virtual) saves the flight row only");
  marks.length = 0;
  f.tick(10001);
  assert.equal(f.flight.missionJourney.cursor, 1);
  assert.deepEqual(marks, ["crew"], "the pass that completes a leg (pilots change system) names the crew");
  assert.deepEqual(f.actors.map(a => a.currentSystemID), [2, 2], "d.sync moved the pilots with the flight");
  // A materialised holding wing: captures, losses and spawns touch pilots, so its passes keep the whole-crew mark.
  const g = fixture(); g.flight.materialized = true; g.observe(1); const gm = markLog(g);
  assert.equal(g.journeys.assign("patrol", { ownerID: "hunt", holdPosition: true,
    destination: { systemID: 1, anchorID: 100 } }, 1).success, true);
  g.tick(2); g.tick(60001);
  assert.equal(g.flight.missionJourney.stage, "holding");
  gm.length = 0;
  for (let now = 120001; now <= 240001; now += 60000) g.tick(now);
  assert.ok(gm.length >= 2 && gm.every(mark => mark === "crew"), `a wing on a grid names the crew (${gm.join(",")})`);
});
