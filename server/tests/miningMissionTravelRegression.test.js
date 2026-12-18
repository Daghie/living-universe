"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");
const territory = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

function fixture() {
  const flight = { flightID: "patrol", actorIDs: ["a", "b"], currentSystemID: 1,
    family: "police", homeCorporationID: 7, operationalBaseStationID: 100,
    currentNodeIndex: 0, direction: 1, routeID: "ordinary", phase: "docked", entityIDs: [] };
  const actors = flight.actorIDs.map(actorID => ({ actorID, role: "police", corporationID: 7, profileID: actorID }));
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
    getStaticSceneForSystem: id => [anchor(id, id * 100), ...[id - 1, id + 1]
      .filter(n => n > 0 && n <= 3).map(n => gate(id, n))],
    getStargatesForSystem: id => [id - 1, id + 1].filter(n => n > 0 && n <= 3).map(n => gate(id, n)),
    getStationByID: id => id % 100 === 0 ? { stationID: id, solarSystemID: id / 100 } : null,
  };
  const travel = createMissionTravel({
    canContinueMining: require("../src/_secondary/miningSiteJourney").canContinueMiningJourney,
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
    estimate: () => 10000, transitMs: () => 5000, observed: () => false,
    pinned: () => false, landed: () => true,
  });
  return { ...travel, flight, actors, state, route, runtime, worldData, calls, anchor, cargo,
    tick: now => territory.runFlight(state, flight, route, worldData, now,
      () => travel.journeys.tick(runtime, flight, now), () => assert.fail("ordinary mission was held")) };
}

test("mining route hooks preserve absent and partial flight path queries", () => {
  const f = fixture();
  for (const flight of [undefined, null, {}, { miningSiteJourney: null },
    { gasExpedition: {} }, { knownSpaceIceExpedition: {} }, { miningSiteJourney: {} }]) {
    assert.deepEqual(f.journeys.pathTo(1, 3, flight), [1, 2, 3]);
    assert.deepEqual(f.journeys.pathTo(1, 1, flight), [1]);
  }
  assert.deepEqual(f.calls.paths, Array.from({ length: 7 }, () => [1, 3]));
  assert.equal(f.journeys.pathTo(1, 4), null, "both directions of each gate still must exist");
  assert.equal(f.flight.miningSiteJourney, undefined);
});

test("ordinary police and miner journeys ignore partial or unrelated mining records", () => {
  const mining = require("../src/_secondary/miningSiteJourney").createMiningSiteJourney({});
  for (const family of ["police", "miner"]) for (const op of [{}, { origin: {} },
    { ownerID: "stale", status: "mining", homeSystemID: 2, homeStationID: 200,
      origin: { anchorID: 999, position: { x: 9, y: 9, z: 9 } } }]) {
    const ordinary = fixture(), partial = fixture();
    ordinary.flight.family = partial.flight.family = family;
    partial.flight.miningSiteJourney = structuredClone(op);
    const spec = { ownerID: "ordinary", kind: "reinforcement",
      destination: { systemID: 3, anchorID: 300 } };
    assert.deepEqual(partial.journeys.assign("patrol", spec, 0),
      ordinary.journeys.assign("patrol", spec, 0), `${family}: ${JSON.stringify(op)}`);
    for (const now of [0, 10000, 15000, 25000, 30000, 40000]) {
      assert.equal(mining.tick(partial.runtime, partial.flight, now), false);
      partial.tick(now); ordinary.tick(now);
      assert.deepEqual(partial.flight.missionJourney, ordinary.flight.missionJourney);
    }
    assert.deepEqual(partial.journeys.returnHome("patrol", "ordinary", 41000),
      ordinary.journeys.returnHome("patrol", "ordinary", 41000));
    for (const now of [41000, 51000, 56000, 66000, 71000, 81000]) {
      assert.equal(mining.tick(partial.runtime, partial.flight, now), false);
      partial.tick(now); ordinary.tick(now);
      assert.deepEqual(partial.flight.missionJourney, ordinary.flight.missionJourney);
    }
    assert.deepEqual(partial.flight.lastMissionJourney, ordinary.flight.lastMissionJourney);
    assert.deepEqual(partial.flight.journeyHullState, ordinary.flight.journeyHullState);
    assert.deepEqual(partial.calls, ordinary.calls);
  }
});

test("only the saved mining cargo owner supplies mining journey anchors and ticks", () => {
  const { getMiningSiteJourney, createMiningSiteJourney, canContinueMiningJourney } =
    require("../src/_secondary/miningSiteJourney");
  const op = { ownerID: "cargo-trip", status: "outbound" };
  const flight = { family: "miner", miningManifest: { cycleID: "cargo-trip" }, miningSiteJourney: op };
  for (const status of ["outbound", "mining", "returning"]) {
    op.status = status;
    assert.equal(getMiningSiteJourney(flight), op);
    flight.missionJourney = { kind: "mining_continuation", ownerID: "cargo-trip" };
    assert.equal(getMiningSiteJourney(flight), op);
    delete flight.missionJourney;
  }
  flight.missionJourney = { kind: "pirate_pursuit", ownerID: "other" };
  assert.equal(getMiningSiteJourney(flight), null);
  assert.equal(createMiningSiteJourney({}).tick({}, flight, 0), false);
  delete flight.missionJourney;
  flight.miningManifest.cycleID = "other";
  assert.equal(getMiningSiteJourney(flight), null);
  assert.equal(getMiningSiteJourney(), null);
  Object.assign(flight, { miningManifest: { cycleID: "cargo-trip", siteTravelPending: true },
    miningSiteTransition: { moving: true } });
  op.missionID = "";
  assert.equal(canContinueMiningJourney(flight, { ownerID: "cargo-trip", kind: "mining_continuation",
    destination: { systemID: 2, anchorID: 200 } }), false, "an incomplete site never throws or claims the trip");
});

test("an ordinary journey uses its original home and gate origins and returns the whole crew", () => {
  const f = fixture();
  assert.equal(f.journeys.assign("patrol", { ownerID: "ordinary", kind: "reinforcement",
    destination: { systemID: 3, anchorID: 300 } }, 0).success, true);
  assert.deepEqual(f.flight.missionJourney.home,
    { systemID: 1, anchorID: 100, nodeIndex: 0, direction: 1, phase: "docked" });
  assert.deepEqual(f.flight.missionJourney.origin, f.anchor(1, 100));
  assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(1, 100)), true);
  f.hulls.capture(f.runtime, f.flight);
  assert.deepEqual(f.calls.spawned, ["a", "b"]);
  assert.deepEqual(Object.keys(f.flight.missionJourney.hulls), ["a", "b"]);
  assert.deepEqual(Object.values(f.flight.missionJourney.hulls).map(h => h.cargo), [
    [{ typeID: 34, quantity: 7 }], [{ typeID: 35, quantity: 7 }],
  ]);
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.deepEqual(f.flight.missionJourney.origin, f.anchor(3, 32, "stargate"));
  assert.equal(f.flight.currentNodeIndex, 0);
  assert.equal(f.flight.miningSiteJourney, undefined);
  assert.equal(f.journeys.returnHome("patrol", "ordinary", 41000).success, true);
  for (const now of [41000, 51000, 56000, 66000, 71000, 81000]) f.tick(now);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.phase, "docked");
  assert.deepEqual(f.flight.lastMissionJourney, { ownerID: "ordinary", status: "returned",
    arrivedAtMs: 81000, casualties: [], bookedCasualties: [] });
  assert.deepEqual(Object.keys(f.flight.journeyHullState), ["a", "b"]);
});

test("missing actor records keep ordinary path and virtual journey handling", () => {
  const f = fixture();
  f.actors.splice(0); f.state.actors = {};
  assert.deepEqual(f.journeys.pathTo(1, 3), [1, 2, 3]);
  assert.equal(f.journeys.assign("patrol", { ownerID: "ordinary", kind: "reinforcement",
    destination: { systemID: 3, anchorID: 300 } }, 0).success, true);
  assert.equal(f.hulls.spawn(f.runtime, f.flight, f.anchor(1, 100)), false);
  assert.deepEqual(f.calls.spawned, []);
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.missionJourney.status, "arrived");
  assert.equal(f.flight.lastError, undefined);
  assert.equal(f.flight.miningSiteJourney, undefined);
});

test("alliance defence adapter queries the shared path without passing a flight", () => {
  const f = fixture();
  const assignments = require("../src/space/npc/ambientTraffic/livingFlightAssignments")
    .createFlightAssignments({ journeys: f.journeys, available: () => true, pinned: () => false });
  const lu = { journeys: f.journeys, assignments,
    inspect: { isReady: () => true, getActorByID: id => f.state.actors[id],
      listFlights: () => [f.flight], getFlightByID: id => f.state.flights[id],
      getCorporateTerritories: () => ({ corporations: [{ corporationID: 7,
        bases: [{ stationID: 100, operatingSystemIDs: [1, 2, 3] }] }] }) },
    persistence: { checkpoint: () => true } };
  const defence = require("../src/_secondary/allianceAi/allianceDefenceRuntime")
    .createDefenceRuntime(null, { lu, space: f.runtime, npc: {},
      repository: { read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" }),
        write: () => ({ success: true }) } });
  const alliance = { key: "home", allianceID: 50, homeSystemID: 3, fortizarStructureID: 300 };
  assert.equal(defence.setMembership(alliance, [7], 0).success, true);
  const operation = defence.request(alliance, { aggressorEntityID: 99 }, 0);
  assert.ok(operation);
  assert.deepEqual(f.flight.missionJourney.systemIDs, [1, 2, 3]);
  assert.deepEqual(f.calls.paths, [[1, 3], [1, 3]]);
  assert.equal(f.flight.missionJourney.kind, "alliance_defence");
  assert.equal(f.flight.miningSiteJourney, undefined);
});

test("pirate hunt pursuit queries outward and home paths through mission travel", () => {
  const f = fixture();
  const travel = require("../src/space/npc/ambientTraffic/livingHuntTravel")
    .createHuntTravel({ journeys: f.journeys, safe: id => id >= 1 && id <= 3,
      gate: (source, target) => f.worldData.getStargatesForSystem(source)
        .find(gate => gate.itemID === source * 10 + target),
      clear: () => {}, mark: () => {} });
  const report = { source: "gate", systemID: 1, observedAtMs: 1, expiresAtMs: 100000,
    location: { exitSystemID: 2, gateID: 12 } };
  assert.equal(travel.follow(f.flight, report, 1), true);
  assert.deepEqual(f.calls.paths, [[1, 2], [2, 1], [1, 2]]);
  assert.deepEqual(f.flight.missionJourney.systemIDs, [1, 2]);
  assert.equal(f.flight.missionJourney.kind, "pirate_pursuit");
  assert.equal(f.flight.miningSiteJourney, undefined);
  f.flight.huntReport = report;
  travel.stop(f.flight, 2, "expired");
  assert.equal(f.flight.missionJourney.pending.returning, true);
});
