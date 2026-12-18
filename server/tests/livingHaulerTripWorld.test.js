"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { fixture, travel, restore, NOW } = require("./helpers/haulerRange");
const root = "../src/space/npc/ambientTraffic/";

for (const [name, berthStationID, jumps] of [["G-G78S", 60012745, 13], ["H-ADOC", 60012187, 12]]) {
  test(`fresh Angel ${name} planet goods travel from pickup to the factory with an escort out and home`, { skip }, async t => {
    let ctx = fixture({ berthStationID }), f = ctx.hauler;
    const before = ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).available;
    assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
    assert.ok(f.freightReposition); assert.equal(f.freightReposition.jumps, jumps);
    for (const g of ctx.guards) g.missionID = "unavailable-fixture-operation";
    ctx.universe.protection.tick(NOW);
    assert.ok(f.shipmentEscort, "the empty outbound journey already owns its mandatory escort");
    const source = f.shipmentEscort.sourceStationID;
    ctx.universe.protection.tick(NOW + 1000);
    ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(f.routeID), f, NOW + 2000);
    assert.equal(f.phase, "docked"); assert.equal(f.lastTransitionReason, "waiting-for-escort");
    assert.equal(Object.keys(ctx.eco.jobs).length, 0, "an empty wait owns no cargo");
    assert.equal(ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).available, before);
    delete ctx.guards[0].missionID;
    ctx.universe.protection.tick(NOW + 15000);
    const wingID = f.securityAssignment.flightIDs[0];
    assert.equal(f.securityAssignment.flightIDs.length, 1);
    let now = await travel(ctx, () => Boolean(f.freightJobID), NOW + 16000);
    let job = ctx.eco.jobs[f.freightJobID];
    assert.equal(job.sourceStationID, berthStationID); assert.equal(job.destinationStationID, ctx.destination.stationID);
    assert.equal(job.planetaryPickup, true); assert.equal(job.quantity, ctx.quantity);
    assert.deepEqual(f.securityAssignment.flightIDs, [wingID], "loading keeps the outbound wing");
    // The actual save writers retain the whole-trip owner and finite cargo.
    assert.equal(require(root + "livingUniverseState").writeState(ctx.state).success, true);
    assert.equal(require(root + "livingEconomyState").writeState(ctx.eco).success, true);
    const saved = require(root + "livingUniverseState").readState();
    assert.deepEqual(saved.flights[f.flightID].shipmentEscort, f.shipmentEscort);
    const trip = structuredClone(f.shipmentEscort), manifest = structuredClone(job.carrierCargoByActorID);
    ctx = restore(ctx, now); f = ctx.hauler; job = ctx.eco.jobs[job.jobID];
    assert.deepEqual(f.shipmentEscort, trip); assert.deepEqual(job.carrierCargoByActorID, manifest);
    now = await travel(ctx, () => job.status === "delivered", now + 1000);
    assert.equal(ctx.ledger.factionResources.available(500011, job.typeID, ctx.destination.stationID), ctx.quantity);
    assert.deepEqual(f.securityAssignment.flightIDs, [wingID]);
    assert.ok(f.shipmentEscort);
    ctx.logistics.reconcile(ctx.state, now + 1);
    assert.equal(ctx.ledger.factionResources.available(500011, job.typeID, ctx.destination.stationID), ctx.quantity);
    now = await travel(ctx, () => !f.shipmentEscort, now + 1000, { plan: false });
    assert.equal(ctx.native.getDockedStationID(f), source);
    assert.equal(f.securityAssignment, null);
    assert.equal(ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).available, before - ctx.quantity);
    assert.equal(ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).inTransit, 0);
    t.diagnostic(JSON.stringify({ factionID: 500011, source: ctx.source.name, sourceStationID: berthStationID,
      planetID: ctx.lane.planetID, typeID: job.typeID, quantity: job.quantity, destination: ctx.destination.name,
      destinationStationID: ctx.destination.stationID, emptyJumps: jumps, escort: wingID, returnedTo: source, simulatedMs: now - NOW }));
  });
}

test("a vanished planet load releases the escorted pickup into its physical home return", { skip }, async () => {
  const ctx = fixture(), f = ctx.hauler;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  ctx.universe.protection.tick(NOW);
  const now = await travel(ctx, () => !f.freightReposition, NOW + 1000, { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), ctx.source.stationID);
  assert.ok(f.shipmentEscort);
  ctx.requests[0].remainingQuantity = 0;
  // Revalidation sees no eligible stock or destination, without touching real
  // planet custody. The flight and its escort still owe the original return.
  const original = ctx.ledger.factionResources.listPlanetaryHoldings;
  ctx.ledger.factionResources.listPlanetaryHoldings = () => [];
  try { await ctx.logistics.plan(ctx.state, now); } finally { ctx.ledger.factionResources.listPlanetaryHoldings = original; }
  assert.equal(f.shipmentEscort.pickupFinished, true);
  await travel(ctx, () => !f.shipmentEscort, now + 1000, { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), f.operationalBaseStationID);
  assert.equal(Object.keys(ctx.eco.jobs).length, 0);
});

test("an unstarted empty escort wait yields to available home work without touching planet stock", { skip }, async () => {
  const ctx = fixture(), f = ctx.hauler;
  for (const guard of ctx.guards) guard.missionID = "busy-fixture-operation";
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  ctx.universe.protection.tick(NOW);
  assert.equal(ctx.universe.protection.hold(f, NOW + 1000), true);
  const before = ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).available;
  assert.equal(ctx.ledger.factionResources.credit({ corporationID: f.homeCorporationID, stationID: f.operationalBaseStationID,
    token: "finite-home-work", items: [{ typeID: 34, quantity: 200017 }] }).success, true);
  ctx.requests.push({ ...ctx.requests[0], typeID: 34, remainingQuantity: 17 });
  assert.equal(await ctx.logistics.plan(ctx.state, NOW + 2000), 1);
  const job = ctx.eco.jobs[f.freightJobID];
  assert.ok(job); assert.equal(job.typeID, 34); assert.equal(job.quantity, 17);
  assert.equal(job.sourceStationID, f.operationalBaseStationID);
  assert.equal(ctx.territory.freightScope(ctx.state, ctx.world).domestic(f, job.routeSpec), true);
  assert.equal(f.shipmentEscort, undefined); assert.equal(f.freightReposition, undefined);
  assert.equal(f.lastFreightReposition.reason, "home-work-available");
  assert.equal(ctx.ledger.factionResources.planetary.getLane(ctx.lane.laneID).available, before);
  assert.equal(ctx.universe.protection.hold(f, NOW + 3000), false);
});

test("a loaded home wait refunds custody once after a lost reply, then takes home work", { skip }, async () => {
  const ctx = fixture(), f = ctx.hauler, pool = ctx.ledger.factionResources;
  for (const guard of ctx.guards) guard.missionID = "busy-fixture-operation";
  const originalHoldings = pool.listPlanetaryHoldings;
  pool.listPlanetaryHoldings = () => [];
  const request = { ...ctx.requests[0], typeID: 34, remainingQuantity: 17 };
  ctx.requests.splice(0, ctx.requests.length, request);
  assert.equal(pool.credit({ corporationID: f.homeCorporationID, stationID: f.operationalBaseStationID,
    token: "finite-wait-refund", items: [{ typeID: 34, quantity: 200017 }, { typeID: 35, quantity: 200011 }] }).success, true);
  const before = pool.available(500011, 34, f.operationalBaseStationID);
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  const old = ctx.eco.jobs[f.freightJobID];
  assert.equal(old.typeID, 34); assert.equal(old.quantity, 17);
  const outward = ctx.planner.buildRouteSpec(ctx.catalog.getStation(f.operationalBaseStationID), ctx.source, 500011);
  const route = { ...old.routeSpec, routeID: "loaded-wait-detour", warpLegsAU: null,
    systemIDs: [...outward.systemIDs, ...outward.systemIDs.slice(0, -1).reverse(), ...old.routeSpec.systemIDs.slice(1)] };
  assert.equal(ctx.universe.plan.assignFreightRoute(f, route, NOW), true);
  old.routeSpec = route; old.routeID = route.routeID; old.jumps = route.systemIDs.length - 1;
  ctx.universe.protection.tick(NOW);
  assert.equal(ctx.universe.protection.hold(f, NOW + 1000), true);
  ctx.requests.push({ ...request, typeID: 35, remainingQuantity: 11 });
  const cancel = pool.cancelTransfer;
  pool.cancelTransfer = details => { cancel(details); throw Error("LOST_HOME_REFUND_REPLY"); };
  assert.equal(await ctx.logistics.plan(ctx.state, NOW + 2000), 0);
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  assert.ok(old.homeWorkReleaseAtMs); assert.equal(old.status, "in_transit");
  pool.cancelTransfer = cancel;
  ctx.logistics.reconcile(ctx.state, NOW + 3000);
  assert.equal(old.status, "cancelled"); assert.equal(old.sourceReservationStatus, "refunded");
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  ctx.logistics.reconcile(ctx.state, NOW + 4000);
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  request.remainingQuantity = 0;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW + 5000), 1);
  const next = ctx.eco.jobs[f.freightJobID];
  assert.equal(next.typeID, 35); assert.equal(next.quantity, 11);
  assert.equal(f.shipmentEscort, undefined);
  pool.listPlanetaryHoldings = originalHoldings;
});

test("a saved legacy pickup with no owner flag collects its planned Angel load outside the rotating new-offer window", { skip }, async () => {
  let ctx = fixture(), f = ctx.hauler;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  delete f.freightReposition.factionLogistics;
  delete f.freightReposition.deliveryRouteSpec;
  ctx = restore(ctx, NOW); f = ctx.hauler;
  ctx.allHoldings = true;
  assert.ok(ctx.ledger.factionResources.listPlanetaryHoldings().length > 2);
  ctx.universe.protection.tick(NOW);
  assert.ok(f.shipmentEscort);
  assert.equal(Object.hasOwn(f.shipmentEscort, "factionLogistics"), false,
    "legacy ownership is decided by actual pickup work, without migration or a guessed owner");
  const at = await travel(ctx, () => Boolean(f.freightJobID), NOW + 1000);
  const job = ctx.eco.jobs[f.freightJobID];
  assert.equal(job.planetaryPickup, true); assert.equal(job.sourceStationID, ctx.source.stationID);
  assert.equal(job.typeID, ctx.lane.typeID); assert.equal(job.destinationStationID, ctx.destination.stationID);
  const delivered = await travel(ctx, () => job.status === "delivered", at + 1000);
  await travel(ctx, () => !f.shipmentEscort, delivered + 1000, { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), f.operationalBaseStationID);
  assert.equal(ctx.ledger.factionResources.available(500011, job.typeID, ctx.destination.stationID), job.quantity);
});

test("a real thirteen-jump loaded Angel planet shipment reaches its home hub with the same escort", { skip }, async () => {
  const ctx = fixture({ destinationStationID: 60012238 }), f = ctx.hauler;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  ctx.universe.protection.tick(NOW);
  const wing = f.securityAssignment.flightIDs[0];
  let at = await travel(ctx, () => Boolean(f.freightJobID), NOW + 1000);
  const job = ctx.eco.jobs[f.freightJobID];
  assert.equal(job.jumps, 13); assert.equal(job.quantity, ctx.quantity);
  assert.deepEqual(f.securityAssignment.flightIDs, [wing]);
  at = await travel(ctx, () => job.status === "delivered", at + 1000);
  await travel(ctx, () => !f.shipmentEscort, at + 1000, { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), 60012238);
  assert.equal(ctx.ledger.factionResources.available(500011, job.typeID, 60012238), ctx.quantity);
});

test("a more urgent pickup delivery can replace the original home delivery and still returns with its wing", { skip }, async () => {
  let ctx = fixture({ destinationStationID: 60012238 }), f = ctx.hauler;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  ctx.universe.protection.tick(NOW);
  assert.equal(f.shipmentEscort.returnRouteSpec, null, "the original delivery ended at home");
  const wing = f.securityAssignment.flightIDs[0];
  ctx.requests.unshift({ ...ctx.requests[0], stationID: 60013069,
    corporationID: ctx.world.getStationByID(60013069).corporationID });
  let at = await travel(ctx, () => Boolean(f.freightJobID), NOW + 1000);
  let job = ctx.eco.jobs[f.freightJobID];
  assert.equal(job.destinationStationID, 60013069, "pickup keeps current request priority");
  assert.deepEqual(f.securityAssignment.flightIDs, [wing]);
  ctx = restore(ctx, at); f = ctx.hauler; job = ctx.eco.jobs[job.jobID];
  assert.equal(f.shipmentEscort.returnRouteSpec, null);
  at = await travel(ctx, () => job.status === "delivered", at + 1000);
  await travel(ctx, () => !f.shipmentEscort, at + 1000, { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), 60012238);
  assert.equal(ctx.ledger.factionResources.available(500011, job.typeID, 60013069), job.quantity);
});


test("departure discovering a settled delivery defers movement until its new home route is loaded", { skip }, async () => {
  const ctx = fixture(), f = ctx.hauler;
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  ctx.universe.protection.tick(NOW);
  let at = await travel(ctx, () => Boolean(f.freightJobID), NOW + 1000);
  const job = ctx.eco.jobs[f.freightJobID];
  at = await travel(ctx, () => job.status === "delivered", at + 1000);
  assert.equal(f.shipmentEscort.returning, false);
  const oldRoute = ctx.universe.plan.getRouteDefinition(f.routeID);
  ctx.universe.machines.tickVirtual(ctx.space, oldRoute, f, Math.max(at + 1000, f.nextTransitionAtMs));
  assert.notEqual(f.routeID, oldRoute.routeID);
  assert.equal(f.phase, "docked", "the caller cannot depart using the old delivery route");
  assert.equal(f.currentSystemID, ctx.destination.systemID);
  assert.equal(f.currentNodeIndex, 0);
  await travel(ctx, () => !f.shipmentEscort, Math.max(at + 1000, f.nextTransitionAtMs), { plan: false });
  assert.equal(ctx.native.getDockedStationID(f), 60012238);
});


test("a saved refund intent holds the dock when cover arrives before cancellation completes", { skip }, async () => {
  const ctx = fixture(), f = ctx.hauler, pool = ctx.ledger.factionResources;
  for (const guard of ctx.guards) guard.missionID = "busy-fixture-operation";
  const originalHoldings = pool.listPlanetaryHoldings;
  pool.listPlanetaryHoldings = () => [];
  const request = { ...ctx.requests[0], typeID: 34, remainingQuantity: 17 };
  ctx.requests.splice(0, ctx.requests.length, request);
  assert.equal(pool.credit({ corporationID: f.homeCorporationID, stationID: f.operationalBaseStationID,
    token: "finite-wait-refund", items: [{ typeID: 34, quantity: 200017 }, { typeID: 35, quantity: 200011 }] }).success, true);
  const before = pool.available(500011, 34, f.operationalBaseStationID);
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  const old = ctx.eco.jobs[f.freightJobID];
  assert.equal(old.typeID, 34); assert.equal(old.quantity, 17);
  const outward = ctx.planner.buildRouteSpec(ctx.catalog.getStation(f.operationalBaseStationID), ctx.source, 500011);
  const route = { ...old.routeSpec, routeID: "loaded-wait-detour", warpLegsAU: null,
    systemIDs: [...outward.systemIDs, ...outward.systemIDs.slice(0, -1).reverse(), ...old.routeSpec.systemIDs.slice(1)] };
  assert.equal(ctx.universe.plan.assignFreightRoute(f, route, NOW), true);
  old.routeSpec = route; old.routeID = route.routeID; old.jumps = route.systemIDs.length - 1;
  ctx.universe.protection.tick(NOW);
  assert.equal(ctx.universe.protection.hold(f, NOW + 1000), true);
  ctx.requests.push({ ...request, typeID: 35, remainingQuantity: 11 });
  const cancel = pool.cancelTransfer;
  pool.cancelTransfer = details => { cancel(details); throw Error("LOST_HOME_REFUND_REPLY"); };
  assert.equal(await ctx.logistics.plan(ctx.state, NOW + 2000), 0);
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  assert.ok(old.homeWorkReleaseAtMs); assert.equal(old.status, "in_transit");

  for (const guard of ctx.guards) delete guard.missionID;
  let at = NOW + 3000;
  for (let step=0;step<300;step++) {
    ctx.universe.protection.tick(at);
    for (const guard of ctx.guards) if (guard.missionJourney) ctx.universe.journeys.tick(ctx.space, guard, at);
    if (f.securityAssignment?.flightIDs.some(id => ctx.state.flights[id].currentSystemID === f.currentSystemID)) break;
    at += 60000;
  }
  assert.ok(f.securityAssignment?.flightIDs.length);
  assert.equal(ctx.universe.protection.hold(f, at + 1), true);
  assert.equal(f.lastTransitionReason, "waiting-for-home-work-release");
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  assert.equal(f.phase, "docked");
  pool.cancelTransfer = cancel;
  ctx.logistics.reconcile(ctx.state, at + 2);
  assert.equal(old.status, "cancelled"); assert.ok(old.homeWorkReleasedAtMs);
  assert.equal(f.freightJobID, null);
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
  ctx.logistics.reconcile(ctx.state, at + 3);
  assert.equal(pool.available(500011, 34, f.operationalBaseStationID), before);
});
