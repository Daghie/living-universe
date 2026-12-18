"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("strategic defence persists real corporation ships, observes intermediate gates, and orders only surviving hulls", { skip }, async (t) => {
  const world = require("./helpers/livingWorld");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createDefenceRuntime } = require("../src/_secondary/allianceAi/allianceDefenceRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npc = require("../src/space/npc/npcService");
  const npcData = require("../src/space/npc/npcData");
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_standard_caracal_v1");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const systems = [30000140, 30000142, 30001363];
  const home = worldData.getStationsForSystem(systems[0])[0];
  const destination = worldData.getStationsForSystem(systems[2])[0];
  const scenes = systems.map(id => space.ensureScene(id));
  for (const scene of scenes) scene.broadcastAddBalls = () => {};
  const corporationID = 1000035;
  const alliance = { key: "test-defence", allianceID: 99005000,
    homeSystemID: systems[2], fortizarStructureID: destination.itemID };
  const losses = [];
  let held = false;
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseMaterializationsPerTick: 10 },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [],
      shouldHoldReplacementFlight: () => held,
      registerReplacementLoss: loss => { losses.push(loss); return ["replacement"]; } },
  });
  let actors = ["strategy-a", "strategy-b"].map((actorID, index) => world.actor(actorID, {
    ...governance, role: "police", skillTier: "specialist", corporationID, factionID: 500001,
    homeStationID: home.itemID, homeSystemID: systems[0], flightID: "strategy-flight",
    currentSystemID: systems[0], shipTypeID: profile.shipTypeID, profileID,
    pilot: { characterID: 990001 + index },
  }));
  let flight = world.flight("strategy-flight", actors, { family: "police", routeID: "strategy-route",
    currentSystemID: systems[0], currentNodeIndex: 0, direction: 1, phase: "docked",
    homeCorporationID: corporationID, homeStationID: home.itemID, homeSystemID: systems[0],
    operationalBaseStationID: home.itemID, entityIDs: [], materialized: false, nextTransitionAtMs: 1 });
  const now = 1800000000000;
  let { state } = world.installUniverse({ runtime, actors, flights: [flight],
    corporateTerritories: { version: 1, corporations: [{ corporationID,
      bases: [{ stationID: home.itemID, systemID: systems[0], operatingSystemIDs: systems, routeIDs: [] }] }] } });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "strategy-route", kind: "network",
    systemIDs: systems.slice(0, 2), endpointStationIDs: [home.itemID, worldData.getStationsForSystem(systems[1])[0].itemID] }]);
  runtime.machines.getCorporationStockLedger().clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2);
  let defence = createDefenceRuntime(null, { lu: runtime, space, npc });
  assert.equal(defence.setMembership(alliance, [corporationID], now).success, true);
  held = true;
  assert.equal(defence.request(alliance, { aggressorEntityID: 999 }, now), null);
  held = false;
  const operation = defence.request(alliance, { aggressorEntityID: 999 }, now);
  assert.ok(operation);
  assert.deepEqual(flight.missionJourney.systemIDs, systems);
  runtime.journeys.tick(space, flight, now);
  runtime.journeys.tick(space, flight, flight.nextTransitionAtMs);
  assert.equal(flight.currentSystemID, systems[1]);
  const due = flight.nextTransitionAtMs;
  assert.equal(runtime.persistence.checkpoint(now + 1), true);
  state = stateStore.readState();
  runtime._testing.setRuntimeStateForTest(state, due - 1);
  runtime._testing.recoverLoadedState(state, due - 1);
  flight = state.flights[flight.flightID];
  actors = flight.actorIDs.map(id => state.actors[id]);
  defence = createDefenceRuntime(null, { lu: runtime, space, npc });
  assert.equal(defence.request(alliance, { aggressorEntityID: 999 }, due - 1), null);
  assert.equal(flight.missionJourney.ownerID, operation.fleetID);
  assert.equal(flight.nextTransitionAtMs, due);
  scenes[1].sessions.set(999999, {});
  runtime.journeys.tick(space, flight, due);
  assert.equal(flight.entityIDs.length, 2, flight.lastError);
  const survivor = scenes[1].getEntityByID(actors[0].liveEntityID);
  assert.equal(survivor.npcPilotCharacterID, 990001);
  assert.equal(survivor.corporationID, corporationID);
  survivor.conditionState.armorDamage = 0.51;
  // LU pilots retain #257's committed destruction fence even while Alliance AI
  // uses its pre-capsuleer implementation. Cleanup alone cannot prove a death.
  const casualty = scenes[1].getEntityByID(actors[1].liveEntityID);
  const destroyed = require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(
    scenes[1], null, casualty,
    { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 }, due);
  assert.equal(destroyed.destroyResult.success, true);
  survivor.lockedTargets = new Map([[123456, {}]]);
  runtime.journeys.tick(space, flight, due + 1);
  assert.equal(losses.length, 1);
  assert.deepEqual(flight.missionJourney.casualties, [actors[1].actorID]);
  survivor.lockedTargets.clear(); scenes[1].sessions.clear();
  runtime.journeys.tick(space, flight, due + 2);
  runtime.journeys.tick(space, flight, flight.nextTransitionAtMs);
  assert.equal(flight.currentSystemID, systems[2]);
  // Arrive using the same persisted, unobserved clock, then observe the holding
  // position. This does not let a planner skip an observed warp or gate.
  runtime.journeys.tick(space, flight, flight.nextTransitionAtMs);
  runtime.journeys.tick(space, flight, flight.nextTransitionAtMs);
  assert.equal(flight.missionJourney.status, "arrived");
  scenes[2].sessions.set(999999, {});
  runtime.journeys.tick(space, flight, flight.nextTransitionAtMs);
  const hull = scenes[2].getEntityByID(actors[0].liveEntityID);
  assert.equal(flight.entityIDs.length, 1);
  assert.equal(hull.conditionState.armorDamage, 0.51);
  // real SDE: 1000010 is Caldari = friend
  const enemy = require("../src/space/npc/nativeNpcService").spawnNativeNpcEntityInSystem(systems[2], { profileQuery: profileID,
    anchorEntity: destination, transient: true, operatorKind: "allianceAi",
    skipInitialBehaviorTick: true, corporationIDOverride: 1000120 });
  assert.equal(enemy.success, true, enemy.errorMsg);
  const targetID = enemy.data.entity.itemID;
  const engagementAt = flight.nextTransitionAtMs;
  defence.request(alliance, { aggressorEntityID: targetID }, engagementAt);
  defence.tick(alliance, engagementAt);
  const controller = npc.getControllerByEntityID(hull.itemID);
  npc.noteNpcIncomingAggression(hull, enemy.data.entity, engagementAt);
  assert.equal(defence.detectAggression(alliance, engagementAt)?.aggressorEntityID, targetID);
  const pocFleets = require("../src/_secondary/allianceAi/allianceFleets");
  const homeWing = { materialized: true, systemID: systems[2], entityIDs: [hull.itemID] };
  assert.equal(pocFleets.detectAggression(alliance, homeWing, engagementAt)?.aggressorEntityID, targetID);
  assert.equal(pocFleets.detectAggression(alliance, homeWing, engagementAt + 3600000), null);
  assert.equal(controller.manualOrder.targetID, targetID);
  const orderID = controller.manualOrder.orderID;
  defence.tick(alliance, engagementAt + 1);
  assert.equal(controller.manualOrder.orderID, orderID, "recovery does not repeat a live order");
  assert.equal(require("../src/space/npc/npcBehaviorLoop").__testing.isValidCombatTarget(hull, enemy.data.entity), true);
  await t.test("a same-faction Caldari NPC aggressor is not a valid non-war target", {
    skip: require("../src/utils/sdeDirectory").resolveSdeDirectory({ requiredFiles: ["npcCorporations.jsonl"] })
      ? false : "SDE unavailable: corp factions unknown",
  }, () => {
    // LU faction-friend rule for a non-war aggressor; the LATER explicit war-relation item does not change this
    const friend = require("../src/space/npc/nativeNpcService").spawnNativeNpcEntityInSystem(systems[2], { profileQuery: profileID,
      anchorEntity: destination, transient: true, operatorKind: "allianceAi",
      skipInitialBehaviorTick: true, corporationIDOverride: 1000010 });
    assert.equal(friend.success, true, friend.errorMsg);
    try {
      npc.noteNpcIncomingAggression(hull, friend.data.entity, engagementAt);
      assert.equal(require("../src/space/npc/npcBehaviorLoop").__testing.isValidCombatTarget(hull, friend.data.entity), false);
    } finally {
      npc.destroyNpcControllerByEntityID(friend.data.entity.itemID);
    }
  });
  assert.equal(losses.length, 1);
  defence.setMembership(alliance, [], engagementAt + 2);
  defence.tick(alliance, engagementAt + 2);
  assert.equal(controller.manualOrder, null);
  assert.equal(flight.missionJourney.pending.returning, true);
  npc.destroyNpcControllerByEntityID(targetID);
  assert.equal(defence.detectAggression(alliance, engagementAt + 3), null);
  runtime.machines.cleanupPhysicalFlight(flight);
  scenes[2].sessions.clear();
});
