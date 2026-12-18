"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { createMiningSiteRuntime } = require("../src/_secondary/miningSiteRuntime");
const { releaseMiningSiteWork } = require("../src/_secondary/miningSiteContinuation");

function fixture(resourceFamily = "ore", expedition = false) {
  let state = { flights: {}, actors: {} }, durable = true, trips = 0, checkpoints = 0, capacityReads = 0, compatible = true;
  const belts = [11, 12, 13, 14].map((itemID, i) => ({ itemID, position: { x: [0, 2, 3, 20][i], y: 0, z: 0 } }));
  const fields = [21, 22, 23].map((siteID, i) => ({ systemID: 1, siteID, instanceID: siteID * 10,
    rotationIndex: 1, position: { x: i * 2, y: 0, z: 0 },
    members: [{ entityID: siteID * 100, yieldTypeID: 7, unitVolume: 1, remainingQuantity: i ? 20 : 0 }] }));
  const rocks = belts.map((belt, i) => ({ beltID: belt.itemID, entityID: belt.itemID * 100,
    yieldTypeID: 7, yieldKind: "ore", unitVolume: 1, remainingQuantity: i ? 20 : 0 }));
  const familyKey = resourceFamily === "gas" ? "gasExpedition" : resourceFamily === "ice" ? "knownSpaceIceExpedition" : "lowsecExpedition";
  const site = resourceFamily === "ore" ? { systemID: 1, dutyAnchorID: 11, anchorID: 11,
    resourceFamily, kind: "duty", position: belts[0].position } : { ...fields[0], resourceFamily,
    kind: "duty", dutyAnchorID: 21, anchorID: 21, entityIDs: [2100], generatedResourceSite: true };
  const actor = state.actors.pilot = { actorID: "pilot", hold: [{ typeID: 7, quantity: 2, volume: 1 }] };
  const flight = state.flights.wing = { flightID: "wing", actorIDs: ["pilot"], family: "miner", resourceFamily,
    currentSystemID: 1, phase: "duty", miningManifest: { cycleID: "same-trip", systemID: 1,
      beltID: site.dutyAnchorID, resourceFamily, completedAtMs: 10, ore: structuredClone(actor.hold) } };
  if (expedition || resourceFamily !== "ore") {
    flight[familyKey] = { ownerID: "trip", status: "mining", typeID: 7, resourceFamily: resourceFamily === "ore" ? undefined : resourceFamily,
      site, requestedUnits: 1, miningStartedAtMs: 0, systemID: 1, instanceID: site.instanceID,
      rotationIndex: 1, claim: { claimID: "trip-claim", status: "active", siteID: site.siteID } };
    flight.missionJourney = { ownerID: "trip", status: "arrived", destination: { systemID: 1, anchorID: site.anchorID } };
  }
  const route = { ...site, yieldTypeIDs: [7] }, events = [];
  const dispatch = createMiningBeltDispatch({ flights: () => state.flights, route: () => route, belts: () => belts,
    mineables: () => rocks, snapshots: () => [{ actorID: "pilot", typeID: 7 }],
    compatible: (snapshot, rock) => snapshot.typeID === rock.yieldTypeID });
  const dependencies = { dispatch, offGrid: () => ({ listOffGridMineables: query => rocks.filter(rock =>
      rock.beltID === query.beltID && rock.remainingQuantity > 0) }),
    belts: () => belts, iceFields: () => fields, gasFields: () => fields,
    anomalies: { list: () => [], seed() {} }, resources: () => Object.fromEntries(rocks.map(row => [row.entityID, row])),
    miners: wing => wing.actorIDs.map(id => state.actors[id]), hold: pilot => pilot.hold, capacity: () => { capacityReads++; return 10; },
    volume: () => 1, compatible: (snapshot, rock) => compatible && snapshot.typeID === rock.yieldTypeID,
    scene: () => null, entities: () => [], stop: () => events.push("stop-old-work"), rearm() {},
    seed: () => true, mark() {}, flight: id => state.flights[id], workDuration: () => 100,
    checkpoint() { checkpoints++; return durable; },
    journeys: { divert(id, ownerID, destination) { state.flights[id].missionJourney = { ownerID, destination, status: "outbound" };
      trips++; return { success: true }; } },
    prepareOrdinary(wing, next, _previous, _now, moving) { wing.phase = moving ? "virtual_duty_departure" : "duty"; },
    travelOrdinary() { trips++; return true; },
  };
  let runtime = createMiningSiteRuntime(dependencies);
  return { route, belts, fields, rocks, dispatch, events, dependencies,
    get flight() { return state.flights.wing; }, get actor() { return state.actors.pilot; },
    get runtime() { return runtime; }, get trips() { return trips; }, get checkpoints() { return checkpoints; },
    set durable(value) { durable = value; },
    set compatible(value) { compatible = value; }, get capacityReads() { return capacityReads; },
    addOpenTrips(count) { for (let i = 0; i < count; i++) state.flights[`open-${i}`] = {
      flightID: `open-${i}`, family: "miner", lowsecExpedition: { ownerID: `request-${i}`, status: "outbound" } }; },
    openTrips() { return Object.values(state.flights).filter(f => f.lowsecExpedition &&
      !["complete", "cancelled", "lost"].includes(f.lowsecExpedition.status)).length; },
    taken(site) { state.flights.other = { flightID: "other", family: "miner", phase: "duty", currentSystemID: 1,
      resourceFamily: site.resourceFamily || "ore", miningManifest: { beltID: site.dutyAnchorID || site.siteID,
        resourceFamily: site.resourceFamily || "ore", currentSite: site } }; },
    reload() { state = structuredClone(state); runtime = createMiningSiteRuntime(dependencies); },
  };
}

test("a depleted belt transfers to the nearest free compatible belt with the same cargo and trip", () => {
  const f = fixture();
  f.taken({ ...f.route, dutyAnchorID: 12 });
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.flight.miningManifest.beltID, 13);
  assert.equal(f.flight.miningManifest.cycleID, "same-trip");
  assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
  assert.equal(f.trips, 1);
  const pass = f.dispatch.createPass([f.flight]);
  assert.equal(pass.canUse({ ...f.route, dutyAnchorID: 13 }, { flightID: "new" }), false);
  assert.equal(pass.canUse(f.route, { flightID: "new" }), true);
});

test("requested quantity does not end a partial hold; requested ore still at the current site is cleaned first", () => {
  const f = fixture("ore", true);
  f.rocks[0].remainingQuantity = 1;
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.flight.lowsecExpedition.status, "mining");
  assert.equal(f.flight.lowsecExpedition.miningStartedAtMs, 20);
  assert.equal(f.flight.miningManifest.beltID, 11);
  assert.equal(f.flight.miningManifest.completedAtMs, 0);
  assert.equal(f.trips, 0);
  f.actor.hold[0].quantity = 10;
  assert.equal(f.runtime.continueMining(f.flight, f.route, 30), false, "a full hold returns even with ore left");
});

test("nearest is measured from the belt actually being mined, even when the authored route names another belt", () => {
  const f = fixture();
  f.flight.miningManifest.beltID = 14;
  f.rocks[3].remainingQuantity = 0;
  f.rocks[0].remainingQuantity = 20;
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.flight.miningManifest.beltID, 13);
});

test("without permitted geography, a missing requested source retains the current partial-load end", () => {
  const f = fixture();
  f.rocks.slice(1).forEach(rock => { rock.yieldTypeID = 8; });
  f.belts.push({ itemID: 15, systemID: 2, position: { x: 1, y: 0, z: 0 } });
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), false);
  assert.equal(f.flight.miningManifest.beltID, 11);
  assert.equal(f.trips, 0);
  assert.equal(f.actor.hold[0].quantity, 2);
});

test("a failed checkpoint persists the chosen claim and cargo but permits no travel, including after reload", () => {
  const f = fixture(); f.durable = false;
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.trips, 0);
  assert.equal(f.flight.miningManifest.beltID, 12);
  f.reload();
  assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
  assert.equal(f.runtime.resume(f.flight, 21), true);
  assert.equal(f.checkpoints, 1, "retry backoff does not write every tick");
  f.durable = true;
  assert.equal(f.runtime.resume(f.flight, 15020), true);
  assert.equal(f.trips, 1);
  assert.equal(f.flight.miningSiteTransition, undefined);
});

test("a deferred fence holds travel until its named slot, then retries there rather than after the failure backoff", () => {
  const f = fixture(); f.durable = { deferred: true, retryAtMs: 2_000 };
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.trips, 0, "no travel before the destination is durable");
  assert.equal(f.flight.miningSiteTransition.retryAtMs, 2_000);
  assert.equal(f.runtime.resume(f.flight, 1_999), true);
  assert.equal(f.checkpoints, 1, "nobody asks again before the slot");
  f.durable = true;
  assert.equal(f.runtime.resume(f.flight, 2_000), true);
  assert.equal(f.checkpoints, 2);
  assert.equal(f.trips, 1);
  assert.equal(f.flight.miningSiteTransition, undefined);
});

test("ice and gas move between separate fields while preserving their owner, destination and claim identity", () => {
  for (const family of ["ice", "gas"]) {
    const f = fixture(family), key = family === "ice" ? "knownSpaceIceExpedition" : "gasExpedition";
    const op = f.flight[key]; op.destinationStationID = 99;
    f.taken({ ...f.fields[1], dutyAnchorID: 22, resourceFamily: family, generatedResourceSite: true });
    assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
    assert.equal(op.site.siteID, 23);
    assert.equal(op.instanceID, 230);
    assert.equal(op.claim.claimID, "trip-claim");
    assert.equal(op.claim.siteID, 23);
    assert.equal(op.ownerID, "trip");
    assert.equal(op.destinationStationID, 99);
    assert.equal(op.status, "outbound");
    assert.equal(f.flight.missionJourney.destination.anchorID, 23);
  }
});

test("native ice definitions identify their system by solarSystemID when moving to another field", () => {
  const f = fixture("ice");
  for (const field of f.fields) { field.solarSystemID = field.systemID; delete field.systemID; }
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
  assert.equal(f.flight.knownSpaceIceExpedition.site.siteID, 22);
  assert.equal(f.flight.miningManifest.currentSite.systemID, 1);
  assert.equal(f.flight.missionJourney.destination.systemID, 1);
});

test("a defended gas site is never a continuation candidate", () => {
  const f = fixture("gas");
  f.fields.slice(1).forEach(field => { field.defendersPresent = true; });
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), false);
  assert.equal(f.trips, 0);
});

test("one wing decision resolves remaining fitted room once rather than once for each incompatible rock", () => {
  const f = fixture(); f.compatible = false;
  for (let i = 0; i < 400; i++) f.rocks.push({ ...f.rocks[1], entityID: 5000 + i });
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), false);
  assert.equal(f.capacityReads, 1, "fullness and source checks share one current room snapshot, independent of the 400 rocks");
  f.compatible = true;
  assert.equal(f.runtime.continueMining(f.flight, f.route, 30), true);
  assert.equal(f.capacityReads, 2, "a later decision reads current holds and fits again");
});

test("a nearly full mixed duty hold returns when native arithmetic cannot fit one more unit", () => {
  const f = fixture();
  // Use integer cargo quantities and fractional native ore volumes. The last
  // binary fraction is below a whole unit even though adding 1e-9 admits it.
  f.actor.hold = [{ typeID: 7, quantity: 99, volume: 0.1 }];
  f.route.yieldTypeIDs = [7];
  f.rocks.forEach(rock => { rock.unitVolume = 0.1; });
  f.dependencies.volume = () => 0.1;
  const before = structuredClone(f.actor.hold);
  assert.equal(Math.floor((10 - 99 * 0.1) / 0.1), 0);
  assert.equal(f.runtime.continueMining(f.flight, f.route, 20), false,
    "duty must take its existing home return, not reset the clock on an impossible cycle");
  assert.deepEqual(f.actor.hold, before);
  assert.equal(f.trips, 0);
});

test("a replacement field generation cannot prolong the old gas or ice trip at its depleted anchor", () => {
  for (const family of ["gas", "ice"]) {
    const f = fixture(family);
    f.fields[0].rotationIndex = 2;
    f.fields[0].members[0].remainingQuantity = 100;
    assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
    assert.equal(f.flight.miningManifest.beltID, 22);
    assert.equal(f.actor.hold[0].quantity, 2);
  }
});

test("any remaining requested unit merits continuing, while incompatible or unrequested rocks do not", () => {
  for (const family of ["ore", "ice", "gas"]) {
    const f = fixture(family);
    if (family === "ore") f.rocks[1].remainingQuantity = 1;
    else f.fields[1].members[0].remainingQuantity = 1;
    assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true);
    assert.equal(f.flight.miningManifest.beltID, family === "ore" ? 12 : 22);
    const other = fixture(family);
    if (family === "ore") other.rocks.slice(1).forEach(rock => { rock.yieldTypeID = 8; });
    else other.fields.slice(1).forEach(field => { field.members[0].yieldTypeID = 8; });
    assert.equal(other.runtime.continueMining(other.flight, other.route, 20), false);
    assert.equal(other.trips, 0);
  }
});

test("site travel clears old mining effects, bursts and locks while preserving other rocks and combat", () => {
  const events = [], entity = { activeModuleEffects: new Map([
    [1, { moduleID: 1, targetID: 10, mining: true }], [2, { moduleID: 2, targetID: 20, mining: true }],
    [3, { moduleID: 3, commandBurstEffect: true }], [4, { moduleID: 4, targetID: 99 }],
  ]) };
  releaseMiningSiteWork({ entities: [entity], scene: {
    getTargetsForEntity: () => [10, 20, 99], getSortedPendingTargetLocks: () => [{ targetID: 10 }, { targetID: 99 }],
    removeLockedTarget: (_entity, id) => events.push(["unlock", id]),
    cancelPendingTargetLock: (_entity, id) => events.push(["cancel", id]),
  }, port: { deactivateGenericModule: (_entity, id, options) => { assert.equal(options.deferUntilCycle, false); events.push(["stop", id]); } },
    isOldRock: id => id === 10, isMiningEffect: effect => effect.mining });
  assert.deepEqual(events, [["stop", 1], ["stop", 3], ["unlock", 10], ["cancel", 10]]);
});


for (const status of ["complete", "cancelled", "lost"]) {
  test(`ordinary belt continuation cannot reopen a ${status} request or its old escort`, () => {
    const f = fixture();
    f.flight.lowsecExpedition = { ownerID: "finished-order", empireRequest: true, status,
      typeID: 7, startedAtMs: 1, deliveredUnits: 0, site: { systemID: 2, anchorID: 99 } };
    const before = structuredClone(f.flight.lowsecExpedition);
    f.addOpenTrips(6);
    assert.equal(f.openTrips(), 6);
    assert.equal(f.runtime.continueMining(f.flight, f.route, 20), true,
      "ordinary duty still moves from its depleted belt to real ordinary ore");
    assert.equal(f.flight.phase, "virtual_duty_departure");
    assert.deepEqual(f.flight.lowsecExpedition, before, "the finished trip remains historical evidence");
    assert.equal(f.openTrips(), 6, "an ordinary belt hop cannot become a seventh request trip");
    assert.equal(f.flight.missionJourney, undefined);
    assert.equal(f.trips, 1);
  });
}
