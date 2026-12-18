"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { createMiningSiteRuntime } = require("../src/_secondary/miningSiteRuntime");

function fixture(family = "ore", escorted = true) {
  const graph = new Map([[1, [2]], [2, [1, 3]], [3, [2]]]), events = [];
  const belts = id => [0, 1].map(i => ({ itemID: id * 10 + i, position: { x: i, y: 0, z: 0 } }));
  const fields = id => [0, 1].map(i => ({ systemID: id, siteID: id * 10 + i, instanceID: id * 100 + i,
    rotationIndex: 1, position: { x: i, y: 0, z: 0 },
    members: [{ entityID: id * 1000 + i, yieldTypeID: 7, unitVolume: 1, remainingQuantity: id === 1 ? 0 : 20 }] }));
  const rocks = [1, 2, 3].flatMap(id => belts(id).map(belt => ({ beltID: belt.itemID, entityID: belt.itemID * 10,
    systemID: id, yieldTypeID: 7, yieldKind: "ore", unitVolume: 1, remainingQuantity: id === 1 ? 0 : 20 })));
  const key = family === "gas" ? "gasExpedition" : family === "ice" ? "knownSpaceIceExpedition" : "lowsecExpedition";
  const site = family === "ore" ? { systemID: 1, anchorID: 10, dutyAnchorID: 10, position: { x: 0, y: 0, z: 0 } }
    : { ...fields(1)[0], anchorID: 10, dutyAnchorID: 10, generatedResourceSite: true, entityIDs: [1000] };
  Object.assign(site, { resourceFamily: family, kind: "duty" });
  let state = { actors: { pilot: { actorID: "pilot", hold: [{ typeID: 7, quantity: 2, volume: 1 }] } }, flights: {} };
  state.flights.wing = { flightID: "wing", family: "miner", actorIDs: ["pilot"], currentSystemID: 1, phase: "mission_holding",
    resourceFamily: family, miningManifest: { cycleID: "same-cargo", completedAtMs: 1, resourceFamily: family,
      beltID: 10, systemID: 1, ore: structuredClone(state.actors.pilot.hold), virtualAccountedMs: 100 },
    missionJourney: { ownerID: "trip", status: "arrived", destination: { systemID: 1, anchorID: 10 } },
    [key]: { ownerID: "trip", status: "mining", startedAtMs: 1, site, typeID: 7, homeStationID: 99,
      destinationStationID: 99, systemIDs: [1], systemID: 1, instanceID: site.instanceID, rotationIndex: 1,
      resourceFamily: family === "ore" ? undefined : family, escortFlightID: escorted && family === "ore" ? "escort" : undefined,
      claim: { claimID: "same-claim", status: "active", systemID: 1, siteID: 10 } } };
  if (escorted && family === "ore") state.flights.escort = { flightID: "escort", family: "escort", currentSystemID: 1,
    lowsecExpedition: { ...structuredClone(state.flights.wing.lowsecExpedition), role: "escort" },
    missionJourney: structuredClone(state.flights.wing.missionJourney) };
  const route = { ...site }, deliveries = [], orders = [];
  let durable = true, maximum = 2, now = 20, runtime;
  const dispatch = createMiningBeltDispatch({ flights: () => state.flights, route: () => route, belts,
    mineables: query => rocks.filter(rock => rock.systemID === query.systemID),
    snapshots: () => [{ actorID: "pilot", typeID: 7 }] });
  const dependencies = { dispatch, offGrid: () => ({ listOffGridMineables: query => rocks.filter(rock =>
      rock.systemID === query.systemID && rock.beltID === query.beltID && rock.remainingQuantity > 0) }),
    belts, gasFields: fields, iceFields: fields, anomalies: { list: () => [], seed() {} }, resources: () => ({}),
    miners: flight => flight.actorIDs.map(id => state.actors[id]), hold: actor => actor.hold, capacity: () => 10,
    volume: () => 1, compatible: (snapshot, rock) => snapshot.typeID === rock.yieldTypeID,
    scene: () => null, entities: () => [], stop() {}, rearm() {}, seed: () => true, mark() {},
    flight: id => state.flights[id], workDuration: () => 100,
    permissions: (_flight, _route, _pass) => ({ key: `radius:${maximum}`, graph, home: 1, maximum,
      homeSystemIDs: [1], passable: id => graph.has(id), target: id => graph.has(id),
      valid: ids => ids.every((id, i) => graph.has(id) && (!i || graph.get(ids[i - 1]).includes(id))) }),
    checkpoint() { events.push("checkpoint"); return durable; },
    journeys: { divert(id, ownerID, destination) {
      assert.equal(events.at(-1), "checkpoint", "chosen claims and holds must be durable before either ship moves");
      const saved = dispatch.createPass(Object.values(state.flights));
      assert.equal(saved.canUse({ ...state.flights.wing.miningManifest.currentSite }, { flightID: "late-wing" }), false);
      assert.equal(ownerID, "trip");
      orders.push({ id, destination: structuredClone(destination) });
      state.flights[id].missionJourney = { ownerID, status: "outbound", destination };
      return { success: true };
    } }, prepareOrdinary() { assert.fail("expeditions keep their existing journey owner"); },
    travelOrdinary() { assert.fail("expeditions keep their existing journey owner"); } };
  const rebuild = () => { runtime = createMiningSiteRuntime(dependencies); };
  rebuild();
  return { route, graph, rocks, orders, deliveries,
    get flight() { return state.flights.wing; }, get escort() { return state.flights.escort; }, get runtime() { return runtime; },
    set durable(value) { durable = value; }, set maximum(value) { maximum = value; },
    dependencies, rebuild, reload() { state = structuredClone(state); rebuild(); },
    continue(at = now) { now = at; return runtime.continueMining(state.flights.wing, route, at); },
    select() {
      for (let i = 0; !orders.length && i < 100; i++) {
        assert.equal(this.continue(now), true); now += 1000;
      }
      assert.ok(orders.length); return state.flights.wing[key];
    } };
}

test("ore, ice and gas retain cargo, trip, destination and their own site kind across a neighbouring-system claim", () => {
  for (const family of ["ore", "ice", "gas"]) {
    const f = fixture(family), op = f.select();
    assert.equal(op.site.systemID, 2);
    assert.deepEqual(op.miningSiteRoutes.systemIDs, [1, 2]);
    assert.deepEqual(op.miningSiteRoutes.homeSystemIDs, [1, 2]);
    assert.equal(op.ownerID, "trip"); assert.equal(op.destinationStationID, 99);
    assert.equal(f.flight.miningManifest.cycleID, "same-cargo");
    assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
    assert.equal(f.flight.miningManifest.virtualAccountedMs, 100);
    assert.equal(op.site.resourceFamily, family);
    assert.equal(op.site.generatedResourceSite === true, family !== "ore");
    if (family !== "ore") {
      assert.equal(op.claim.claimID, "same-claim"); assert.equal(op.claim.systemID, 2);
      assert.equal(op.claim.siteID, op.site.siteID); assert.equal(op.claim.generationKey, op.generationKey);
    }
    f.reload();
    const key = family === "ore" ? "lowsecExpedition" : family === "ice" ? "knownSpaceIceExpedition" : "gasExpedition";
    assert.equal(f.flight[key].site.systemID, 2); assert.equal(f.flight[key].ownerID, "trip");
    assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
    assert.equal(f.flight.missionJourney.destination.systemID, 2);
    if (family === "ore") {
      assert.deepEqual(f.orders.map(order => order.id), ["wing", "escort"]);
      assert.deepEqual(f.escort.lowsecExpedition.miningSiteRoutes, f.flight.lowsecExpedition.miningSiteRoutes);
      assert.equal(f.escort.missionJourney.destination.systemID, 2);
    }
  }
});

test("a checkpoint failure holds both miners and escort at the old site, reserving the new source through reload", () => {
  const f = fixture(); f.durable = false;
  for (let i = 0; !f.flight.miningSiteTransition && i < 100; i++) assert.equal(f.continue(i * 1000 + 20), true);
  assert.ok(f.flight.miningSiteTransition); assert.equal(f.orders.length, 0);
  const retry = f.flight.miningSiteTransition.retryAtMs;
  f.reload(); f.durable = true;
  assert.equal(f.runtime.resume(f.flight, retry - 1), true); assert.equal(f.orders.length, 0);
  assert.equal(f.runtime.resume(f.flight, retry), true);
  assert.deepEqual(f.orders.map(order => order.id), ["wing", "escort"]);
  assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
});

test("pending searches and failed travel intents cannot bypass the existing three/six-hour deadlines", () => {
  for (const family of ["ore", "ice", "gas"]) {
    const f = fixture(family), limit = (family === "ore" ? 3 : 6) * 3600000;
    f.graph.set(1, Array.from({ length: 5000 }, (_, i) => i + 2));
    for (let i = 2; i <= 5001; i++) f.graph.set(i, [1]);
    assert.equal(f.continue(20), true); assert.equal(f.orders.length, 0);
    assert.equal(f.flight.nextTransitionAtMs, 1020, "a depleted anchor waits only for the next bounded pass");
    assert.equal(f.continue(limit + 2), false); assert.equal(f.orders.length, 0);
    assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
    const held = fixture(family); held.durable = false;
    for (let i = 0; !held.flight.miningSiteTransition && i < 100; i++) assert.equal(held.continue(i * 1000 + 20), true);
    assert.ok(held.flight.miningSiteTransition);
    assert.equal(held.runtime.resume(held.flight, limit + 2), false);
    assert.equal(held.flight.miningSiteTransition, undefined); assert.equal(held.orders.length, 0);
    assert.equal(held.flight.miningManifest.ore[0].quantity, 2);
  }
});

test("an ordinary ore wing cannot gain expedition anomalies while looking outside its current system", () => {
  const f = fixture("ore", false);
  delete f.flight.lowsecExpedition; delete f.flight.missionJourney;
  for (const rock of f.rocks) rock.yieldTypeID = 8;
  let anomalyReads = 0;
  f.dependencies.anomalies.list = () => { anomalyReads++; return [{ systemID: 2, instanceID: 9,
    anchor: { itemID: 29, position: {} }, rocks: [{ itemID: 290, miningYieldTypeID: 7, miningRemainingQuantity: 20 }] }]; };
  f.rebuild();
  let continuing = true;
  for (let i = 0; continuing && i < 100; i++) continuing = f.continue(i * 1000 + 20);
  assert.equal(continuing, false); assert.equal(anomalyReads, 0); assert.equal(f.orders.length, 0);
  assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
});

test("less than one requested unit of room returns immediately without searching or waiting for the deadline", () => {
  for (const family of ["ore", "ice", "gas"]) {
    const f = fixture(family);
    f.dependencies.capacity = () => 2.5;
    let permissionReads = 0;
    f.dependencies.permissions = () => { permissionReads++; assert.fail("a full hold needs no route search"); };
    f.rebuild();
    assert.equal(f.continue(), false);
    assert.equal(permissionReads, 0); assert.equal(f.orders.length, 0);
    assert.equal(f.flight.miningManifest.ore[0].quantity, 2);
    assert.equal(f.flight.miningSiteTransition, undefined);
  }
});

test("an untyped wing's crystal determines which unit can fit, without gaining a smaller incompatible ore", () => {
  const f = fixture();
  f.flight.lowsecExpedition.typeID = 0;
  f.dependencies.capacity = () => 2.5;
  f.dependencies.resourceTypes = () => [7, 8];
  f.dependencies.volume = typeID => typeID === 7 ? 1 : 0.1;
  let permissionReads = 0;
  f.dependencies.permissions = () => { permissionReads++; assert.fail("no compatible unit fits"); };
  f.rebuild();
  assert.equal(f.continue(), false);
  assert.equal(permissionReads, 0); assert.equal(f.orders.length, 0);
});
