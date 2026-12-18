"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");
const territory = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

function fixture({ observed = false, ...ports } = {}) {
  const flight = { flightID: "patrol", actorIDs: ["a", "b"], currentSystemID: 1,
    currentNodeIndex: 0, direction: 1, routeID: "ordinary", phase: "docked", entityIDs: [] };
  const actors = flight.actorIDs.map(actorID => ({ actorID, role: "police", profileID: actorID }));
  const state = { flights: { patrol: flight }, actors: Object.fromEntries(actors.map(a => [a.actorID, a])) };
  const anchor = (systemID, itemID, kind = "station") => ({ systemID, itemID, kind, radius: 1,
    position: { x: systemID * 1000000, y: itemID * 1000, z: 0 } });
  const gate = (source, target) => source > 0 && source <= 3 && target > 0 && target <= 3 && Math.abs(source - target) === 1 &&
    anchor(source, source * 10 + target, "stargate");
  const route = { systemIDs: [1, 4], endpointStationIDs: [100, 400] };
  const runtime = { scenes: new Map([1, 2, 3].map(id => [id, { getCurrentSimTimeMs: () => 0 }])) };
  const calls = { paths: [], spawned: [], losses: 0 };
  let live = [], nextID = 10, nextCargoID = 100;
  const cargo = new Map();
  const worldData = {
    getStaticSceneForSystem: id => [anchor(id, id * 100)],
    getStargatesForSystem: id => [id - 1, id + 1].filter(n => n > 0 && n <= 3).map(n => gate(id, n)),
    getStationByID: id => id % 100 === 0 ? { stationID: id, solarSystemID: id / 100 } : null,
  };
  const travel = createMissionTravel({
    getState: () => state, getFlight: id => state.flights[id], getRoute: () => route,
    getSpaceRuntime: () => runtime, worldData, getGate: gate, getSceneAnchor: () => null,
    marketTopology: { getShortestPath(source, target) {
      calls.paths.push([source, target]);
      return Array.from({ length: Math.abs(target - source) + 1 }, (_, i) => source + i * Math.sign(target - source));
    } },
    getFlightActors: () => actors, getLiveEntities: () => live,
    getEconomy: () => ({ actorCarriesFreight: () => false }),
    getMiningCargo: (_flight, actor) => [{ typeID: actor.actorID === "a" ? 34 : 35, quantity: 7 }],
    nativeNpcStore: {
      listNativeCargoForEntity: id => structuredClone(cargo.get(id) || []),
      listNativeModulesForEntity: () => [],
      removeNativeCargo: id => {
        for (const [entityID, rows] of cargo) cargo.set(entityID, rows.filter(row => row.cargoID !== id));
      },
      allocateCargoID: () => ({ success: true, data: nextCargoID++ }),
      upsertNativeCargo: row => {
        cargo.set(row.entityID, [...(cargo.get(row.entityID) || []), row]); return { success: true };
      },
    },
    nativeNpcService: { spawnNativeNpcEntityInSystem(systemID, spec) {
      const entity = { itemID: nextID++, typeID: 1, position: { ...spec.anchorEntity.position }, radius: 1 };
      calls.spawned.push(spec.profileQuery);
      cargo.set(entity.itemID, structuredClone(spec.cargoOverride));
      return { success: true, data: { entity } };
    } },
    canMaterialize: () => true,
    adopt: (_scene, f, result, options) => {
      live = result.data.spawned.map(entry => entry.entity);
      options.actors.forEach((actor, i) => { actor.liveEntityID = live[i].itemID; });
      f.materialized = true; return true;
    },
    cleanupEntity: () => {}, cleanup: f => { f.materialized = false; live = []; },
    handleLoss: () => {
      calls.losses++;
      live = live.filter(entity => !actors.some(actor => actor.lastRecordedLossEntityID === entity.itemID));
    },
    sync: f => actors.forEach(a => { a.currentSystemID = f.currentSystemID; }),
    mark: () => {}, schedule: () => {}, markRoaming: () => {},
    estimate: () => 10000, transitMs: () => 5000, observed: typeof observed === "function" ? observed : () => observed,
    nearTarget: () => true,
    pinned: () => false, landed: () => true,
    ...ports,
  });
  return { ...travel, flight, actors, state, route, runtime, worldData, calls, anchor, cargo,
    tick: now => territory.runFlight(state, flight, route, worldData, now,
      () => travel.journeys.tick(runtime, flight, now), () => assert.fail("ordinary mission was held")) };
}

test("mission path queries without a flight preserve topology and gate validation", () => {
  const f = fixture();
  for (const flight of [undefined, null, {}]) {
    assert.deepEqual(f.journeys.pathTo(1, 3, flight), [1, 2, 3]);
    assert.deepEqual(f.journeys.pathTo(1, 1, flight), [1]);
  }
  assert.deepEqual(f.calls.paths, [[1, 3], [1, 3], [1, 3]]);
  assert.equal(f.journeys.pathTo(1, 4), null, "missing gates still refuse the route");
});

test("local mission path queries validate without a flight", () => {
  const f = fixture();
  for (const flight of [undefined, null, {}]) assert.deepEqual(f.journeys.pathTo(1, 1, flight), [1]);
  assert.deepEqual(f.calls.paths, [], "local routes still bypass topology lookup");
});

test("an ordinary mission keeps its whole crew, hull cargo and return journey", () => {
  const f = fixture();
  assert.equal(f.journeys.assign("patrol", { ownerID: "hunt", kind: "pirate_hunt",
    destination: { systemID: 3, anchorID: 300 } }, 0).success, true);
  // A saved/test-double field must not opt an ordinary flight into #275's
  // single-Manufacturer crew or casualty rules.
  f.flight.missionJourney.actorIDs = ["a"];
  assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(1, 100)), true);
  assert.deepEqual(f.calls.spawned, ["a", "b"]);
  f.hulls.capture(f.runtime, f.flight);
  assert.deepEqual(Object.keys(f.flight.missionJourney.hulls), ["a", "b"]);
  assert.deepEqual(Object.values(f.flight.missionJourney.hulls).map(h => h.cargo), [
    [{ typeID: 34, quantity: 7 }], [{ typeID: 35, quantity: 7 }],
  ]);
  f.actors[0].lastRecordedLossEntityID = f.actors[0].liveEntityID;
  f.tick(0);
  assert.equal(f.calls.losses, 1);
  assert.deepEqual(f.flight.missionJourney.casualties, ["a"]);
  assert.deepEqual(Object.keys(f.flight.missionJourney.hulls), ["b"]);
  for (const now of [10000, 15000, 25000, 30000, 40000]) f.tick(now);
  const journey = f.flight.missionJourney;
  assert.equal(journey.status, "arrived");
  assert.equal(f.flight.currentSystemID, 3);
  assert.equal(f.flight.currentNodeIndex, 0);
  assert.deepEqual(journey.origin, f.anchor(3, 32, "stargate"));
  assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(3, 300)), true);
  assert.deepEqual(f.calls.spawned, ["a", "b", "b"]);
  assert.deepEqual([...f.cargo.values()].at(-1).map(row => ({ typeID: row.typeID, quantity: row.quantity })),
    [{ typeID: 35, quantity: 7 }]);
  f.flight.materialized = false;
  assert.equal(f.journeys.returnHome("patrol", "hunt", 41000).success, true);
  for (const now of [41000, 51000, 56000, 66000, 71000, 81000]) f.tick(now);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.phase, "docked");
  assert.deepEqual(f.flight.lastMissionJourney, { ownerID: "hunt", status: "returned", arrivedAtMs: 81000,
    casualties: ["a"], bookedCasualties: ["a"] });
  assert.deepEqual(Object.keys(f.flight.journeyHullState), ["b"]);
});

test("a materialized mission leg hands its gate jump to the caller's departure port", () => {
  const departures = [];
  const f = fixture({ observed: () => true, nearTarget: () => true,
    departure: (_runtime, flight, gate) => departures.push([flight.currentSystemID, gate && gate.itemID]) });
  assert.equal(f.journeys.assign("patrol", { ownerID: "hunt", kind: "pirate_hunt",
    destination: { systemID: 3, anchorID: 300 } }, 0).success, true);
  assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(1, 100)), true);
  for (const now of [0, 1000, 6000]) f.tick(now);
  assert.deepEqual(departures, [[1, 12]]);
});

test("a research-named mission without Manufacturer custody keeps its ordinary arrival origin", () => {
  const f = fixture();
  assert.equal(f.journeys.assign("patrol", { ownerID: "ordinary", kind: "manufacturer_research",
    destination: { systemID: 3, anchorID: 300 } }, 0).success, true);
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.deepEqual(f.flight.missionJourney.origin, f.anchor(3, 32, "stargate"));
});

test("runtime stock holds and shared return checks accept absent or partial flights", () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const ports = runtime.createExternalTravelPorts({});
  for (const flight of [undefined, null, {}, { missionJourney: {} }]) {
    assert.equal(ports.returnPending(flight), false);
    assert.equal(runtime.machines.shouldHoldFlightAwaitingStock(flight, 0), true);
  }
});

test("physical mission gate witnesses use each departure scene's clock", t => {
  const intel = require("../src/space/npc/npcBehaviorLoop").hunterIntel;
  const witnesses = [];
  t.mock.method(intel, "witnessGate", (scene, ship, gate, now) => {
    witnesses.push({ scene, ship, gate, now, sceneNow: scene.getCurrentSimTimeMs() });
  });
  for (const offsetMs of [7_200_000, -7_200_000, 0]) {
    const f = fixture({ observed: true });
    const startedAt = 1_800_000_000_000;
    let luNow = startedAt;
    for (const scene of f.runtime.scenes.values()) scene.getCurrentSimTimeMs = () => luNow - offsetMs;
    assert.equal(f.journeys.assign("patrol", { ownerID: "clock-test", kind: "pirate_hunt",
      destination: { systemID: 3, anchorID: 300 } }, luNow).success, true);
    assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(1, 100)), true);
    const before = witnesses.length;
    for (const elapsed of [0, 5000]) { luNow = startedAt + elapsed; f.tick(luNow); }
    const departures = witnesses.slice(before);
    assert.ok(departures.length > 0, "the physical mission really departed through its gate");
    assert.equal(f.flight.currentSystemID, 2);
    assert.ok(departures.every(w => w.now === w.sceneNow));
  }
});
