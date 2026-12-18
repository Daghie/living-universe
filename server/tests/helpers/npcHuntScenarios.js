"use strict";
// Real hunt/camp scenarios. Each yield is an observation point, not an
// assertion. Tests replay setup to the point they own, so a failing check
// neither prevents nor mutates the setup of another check.
const assert = require("node:assert/strict");
let population;
function huntPopulation() {
  return population ||= require("../../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
}
function homeFor(corporationID) {
  const actor = Object.values(huntPopulation().actors).find(a => a.corporationID === corporationID);
  assert.ok(actor, `real home for employer ${corporationID}`);
  return actor.homeStationID;
}

function* stageHunt(t, { dedicatedScout = false } = {}) {
  const runtime = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../../src/space/runtime");
  const worldData = require("../../src/space/worldData");
  const npcData = require("../../src/space/npc/npcData");
  const native = require("../../src/space/npc/nativeNpcService");
  const behavior = require("../../src/space/npc/npcBehaviorLoop");
  const equipment = require("../../src/space/npc/npcEquipment");
  const registry = require("../../src/space/npc/npcRegistry");
  const orders = require("../../src/space/npc/pirateHuntOrders");
  const hunts = require("../../src/space/npc/ambientTraffic/livingPirateHunts");
  const types = require("../../src/services/inventory/itemTypeRegistry");
  const helpers = require("./livingWorld");
  const systemID = 30002813, now = Date.now();
  const scene = space.ensureScene(systemID);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const station = worldData.getStationsForSystem(systemID)[0];
  const anchor = worldData.getStaticSceneForSystem(systemID)
    .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
  assert.ok(station && anchor);
  assert.equal(require("../../src/space/npc/npcEngagementPolicy").isHuntingGround(systemID), true);
  const profileID = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID(dedicatedScout ? "regional_guristas_piratescout_v1" : "jita_pirate_standard_kestrel_v4");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const actors = ["scout", "backup", "home"].map(id => helpers.actor(id, { ...governance,
    profileID, shipTypeID: profile.shipTypeID, corporationID: 1000127,
    homeStationID: homeFor(1000127),
    currentSystemID: id === "home" ? worldData.getStationByID(homeFor(1000127)).solarSystemID : systemID, flightID: id,
  }));
  const flights = actors.map(a => helpers.flight(a.actorID, [a], { family: "pirate",
    homeCorporationID: a.corporationID, homeStationID: a.homeStationID,
    homeFactionID: require("../../src/space/npc/ambientTraffic/livingUniverseAffiliations")
      .getCorporationAffiliation(a.corporationID).factionID,
    pirateRole: dedicatedScout && a.actorID === "scout" ? "scout" : null,
    routeID: "hunt-test", currentSystemID: a.currentSystemID, currentNodeIndex: 0,
    direction: 1, phase: a.actorID === "home" ? "docked" : "gate_dwell", entityIDs: [], materialized: false }));
  const { state } = helpers.installUniverse({ runtime, actors, flights, nowMs: now,
    corporateTerritories: huntPopulation().corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "hunt-test", kind: "network",
    systemIDs: [systemID], endpointStationIDs: [station.itemID, station.itemID] }]);
  const ledger = runtime.machines.getCorporationStockLedger(); ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 3);
  const spawned = [];
  const preyType = types.listShipTypeIDs().map(t => types.resolveItemByTypeID(t.typeID))
    .find(t => t.name === "Badger" && t.published);
  assert.ok(preyType);
  const prey = space._testing.buildShipEntityForTesting({ characterID: 92000991, corporationID: 1000035 }, {
    itemID: 9988400012652, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { ...anchor.position }, mode: "STOP" }, radius: 50,
  }, systemID);
  scene.dynamicEntities.set(prey.itemID, prey);
  scene.sessions.set(999999, {});
  try {
    for (const [index, f] of flights.entries()) {
      if (f.flightID === "home") continue;
      const result = native.spawnNativeNpcEntityInSystem(systemID, { profileQuery: profileID,
        entityType: "npc", transient: true, runtimeKind: "nativeAmbient", anchorEntity: anchor,
        operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
        distanceFromSurfaceMeters: 1000, corporationIDOverride: actors[index].corporationID });
      assert.equal(result.success, true, result.errorMsg);
      const entity = result.data.entity;
      spawned.push(entity);
      entity.livingUniversePirate = true;
      entity.livingUniverseFlightID = f.flightID;
      entity.npcEngagementPosture = "predator";
      actors[index].liveEntityID = entity.itemID;
      f.entityIDs = [entity.itemID]; f.materialized = true;
      assert.ok(equipment.getNpcHostileModules(entity).some(m => ["warpScrambler", "warpDisruptor"].includes(m.definition.family)));
    }
    const scout = spawned[0], controller = registry.getControllerByEntityID(scout.itemID);
    prey.session = { characterID: 92000991 };
    const aggression = require("../../src/space/npc/npcService").noteNpcIncomingAggression(scout, prey, now);

    yield { name: "retaliation", values: {

      native, behavior, orders, now, scene, prey, scout, controller, aggression,

    } };
    controller.lastAggressorID = 0; controller.lastAggressedAtMs = 0;
    controller.lastAggressorOwnerID = 0; controller.preferredTargetID = 0;
    require("../../src/space/npc/npcThreatMemory").clear(controller);
    require("../../src/space/npc/npcThreatMemory").clear(controller);
    behavior.hunterIntel.sight(scene, scout, controller, prey, now);
    const pass = new Map([["livingState", state]]);
    hunts.tick({ runtime: space, nowMs: now, pass });

    yield { name: "staging", values: {

      native, behavior, orders, now, flights, prey, scout, hunts, pass, space, runtime, spawned, scene,

    } };
    // Real journey arrival at the public anchor, with its physical gate dwell.
    for (const t of [now, now + 5000]) runtime.journeys.tick(space, flights[0], t);
    hunts.tick({ runtime: space, nowMs: now + 10000, pass });

    yield { name: "support-dispatch", values: {

      flights,

    } };
    const supportAnchor = worldData.getStaticSceneForSystem(systemID)
      .find(a => Number(a.itemID) === flights[1].missionJourney.destination.anchorID);
    // The response completes its journey at a separate staging landmark.
    spawned[1].position = { ...supportAnchor.position };
    for (const t of [now + 10000, now + 15000]) runtime.journeys.tick(space, flights[1], t);
    hunts.tick({ runtime: space, nowMs: now + 16000, pass });

    yield { name: "support-arrival", values: {

      behavior, flights, prey, scout, scene, space, now, controller, hunts, pass,

    } };
    scout.position = { ...scout.position, x: scout.position.x + 1_000_000 };
    prey.position = { ...scout.position, x: scout.position.x + 1000 };

    controller.nextThinkAtMs = 0;
    simNow = now + 16000;
    behavior.tickControllersByEntityID(scene, [scout.itemID], simNow);
    const tackle = require("../../src/space/npc/pirateHuntEquipment");
    const point = tackle.points(scout)[0];
    const orbit = tackle.movement(scout, { movementMode: "orbit", orbitDistanceMeters: 30000 });
    scout.position = { ...prey.position, x: prey.position.x + 1000 };

    yield { name: "acquisition", values: {

      behavior, equipment, orders, now, prey, scout, controller, point, orbit,

    } };
    simNow = now + 20000;
    scene.validateEntityTargetLocks(scout, simNow);

    yield { name: "lock-completion", values: {

      scene, prey, scout,

    } };
    simNow = now + 20000;
    behavior.tickControllersByEntityID(scene, [scout.itemID], simNow);

    yield { name: "weapon-and-tackle-cycles", values: {

      behavior, equipment, scout, point, hunts, space, pass, now, flights, spawned, prey, scene, registry, orders,

    } };
    const lowGate = worldData.getStargatesForSystem(systemID).find(g =>
      require("../../src/space/npc/npcEngagementPolicy").isHuntingGround(g.destinationSolarSystemID));
    scout.position = { ...lowGate.position };
    prey.position = { ...lowGate.position };
    behavior.hunterIntel.witnessGate(scene, prey, lowGate, now + 26500);
    hunts.tick({ runtime: space, nowMs: now + 26600, pass });

    hunts.tick({ runtime: space, nowMs: now + 26800, pass });

    yield { name: "lowsec-pursuit", values: {

      systemID, flights, lowGate,

    } };
    // Gate witness delivery cancels synchronously, before another population pass.
    const highsecGate = { itemID: 999992, kind: "stargate", position: { ...prey.position },
      destinationSolarSystemID: 30000142 };
    behavior.hunterIntel.witnessGate(scene, prey, highsecGate, now + 27000);

    yield { name: "highsec-cancellation", values: {

      behavior, orders, now, scene, flights, spawned, prey, scout,

    } };
    state.actors.casualty = { ...actors[0], actorID: "casualty", stockDrawn: false, stockReservationID: null };
    flights[0].actorIDs.push("casualty");
    flights[0].missionJourney.casualties.push("casualty");

    yield { name: "funded-survivor", values: {

      runtime, flights,

    } };
    scout.livingUniversePirate = false;
    controller.nextThinkAtMs = 0;
    simNow = now + 28000;
    behavior.tickControllersByEntityID(scene, [scout.itemID], simNow);

    yield { name: "ordinary-spawn-leash", values: {

      behavior, prey, scout, controller,

    } };
  } finally {
    for (const entity of spawned) native.destroyNativeNpcController(entity.itemID);
    scene.dynamicEntities.delete(prey.itemID);
    scene.sessions.delete(999999);
    hunts.disable(now + 30000);
    orders.reset(null, null);
  }
}

function* stageCamp({ pirateCorporationID = 1000127, preyCorporationID = 98190101 } = {}) {
  const runtime = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../../src/space/runtime");
  const data = require("../../src/space/npc/npcData");
  const world = require("../../src/space/worldData");
  const catalog = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const hunts = require("../../src/space/npc/ambientTraffic/livingPirateHunts");
  const helper = require("./livingWorld");
  try {
    const systemID = 30002813, now = Date.now();
    const station = world.getStationsForSystem(systemID)[0];
    const gate = world.getStargatesForSystem(systemID)[0];
    assert.ok(station && gate);
    const actors = ["scout", "backup", "home", "prey"].map((id, index) => {
      const profileID = catalog.getLivingProfileID(index === 3 ? "jita_hauler_civilian_badger_v1" : "jita_pirate_standard_kestrel_v4");
      const profile = data.getNpcProfile(profileID);
      const governance = data.getNpcLoadout(profile.loadoutID).governance;
      return helper.actor(id, { ...governance, profileID, shipTypeID: profile.shipTypeID,
        corporationID: index === 3 ? preyCorporationID : pirateCorporationID,
        homeStationID: homeFor(index === 3 ? preyCorporationID : pirateCorporationID),
        currentSystemID: id === "home" ? world.getStationByID(homeFor(pirateCorporationID)).solarSystemID : systemID, flightID: id });
    });
    const flights = actors.map((actor, index) => helper.flight(actor.actorID, [actor], {
      homeCorporationID: actor.corporationID, homeStationID: actor.homeStationID,
      homeFactionID: require("../../src/space/npc/ambientTraffic/livingUniverseAffiliations")
        .getCorporationAffiliation(actor.corporationID).factionID,
      family: index === 3 ? "hauler" : "pirate", routeID: "virtual-hunt", currentSystemID: actor.currentSystemID,
      currentNodeIndex: 0, direction: 1, entityIDs: [], materialized: false,
      phase: index === 2 ? "docked" : index === 3 ? "duty" : "roaming_camping", roamingPhase: index === 3 || index === 2 ? null : "camping",
      roamingGateID: gate.itemID,
    }));
    const { state } = helper.installUniverse({ actors, flights, nowMs: now,
      corporateTerritories: huntPopulation().corporateTerritories });
    runtime._testing.setRouteDefinitionsForTest([{ routeID: "virtual-hunt", systemIDs: [systemID],
      dutyAnchorID: gate.itemID, endpointStationIDs: [station.itemID, station.itemID], edges: [] }]);
    const ledger = runtime.machines.getCorporationStockLedger();
    ledger.clear();
    assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 4);
    const pass = new Map([["livingState", state]]);
    const step = time => hunts.tick({ runtime: space, nowMs: time, pass });
    step(now);
    const leader = flights.find(f => f.pirateHunt);

      yield { name: "virtual-discovery", values: {

        now, flights, leader,

      } };
    for (const time of [now, now + 120000]) runtime.journeys.tick(space, leader, time);
    // Refresh the contact after the journey, without moving or creating the prey.
    step(now + 120000);
    const support = state.flights[leader.pirateHunt.supportIDs[0]];

      yield { name: "support-travel", values: {

        leader, support,

      } };
    for (const time of [now + 120000, now + 240000]) runtime.journeys.tick(space, support, time);
    step(now + 240000);

      yield { name: "virtual-commitment", values: {

        flights, leader,

      } };
    const huntID = leader.pirateHunt.id;
    const scene = space.ensureScene(systemID);
    scene.sessions.set(999999, {});
    const native = require("../../src/space/npc/nativeNpcService");
    const preyActor = actors[3];
    const preyResult = native.spawnNativeNpcEntityInSystem(systemID, { profileQuery: preyActor.profileID,
      anchorEntity: gate, runtimeKind: "nativeAmbient", broadcast: false, skipInitialBehaviorTick: true,
      corporationIDOverride: preyActor.corporationID, distanceFromSurfaceMeters: 1000 });
    const prey = preyResult.data.entity;
    preyActor.liveEntityID = prey.itemID;
    flights[3].materialized = true; flights[3].entityIDs = [prey.itemID];
    try {
      runtime.journeys.tick(space, leader, now + 241000);
      runtime.pass.open(now + 241001);
      runtime.journeys.tick(space, support, now + 241000);

      step(now + 241000);

      const first = scene.getEntityByID(leader.entityIDs[0]);
      const second = scene.getEntityByID(support.entityIDs[0]);

      yield { name: "materialized-continuity", values: {

        leader, support, huntID, prey, preyResult, state, first, second,

      } };
    } finally {
      scene.sessions.delete(999999);
      runtime.machines.cleanupPhysicalFlight(leader);
      runtime.machines.cleanupPhysicalFlight(support);
      native.destroyNativeNpcController(prey.itemID);
      flights[3].materialized = false; flights[3].entityIDs = []; preyActor.liveEntityID = 0;
    }
    flights[3].phase = "docked";
    step(now + 301000);

      yield { name: "stale-contact", values: {

        leader,

      } };
    hunts.disable(now + 301000);
  } finally { hunts.disable(Date.now() + 301000); }

}

function atStage(t, create, name) {
  const scenario = create(t);
  t.after(() => scenario.return());
  for (let next = scenario.next(); !next.done; next = scenario.next()) {
    const checkpoint = next.value;
    if (checkpoint.name === name) {
      // Keep the live scenario open until the test cleanup runs.
      return checkpoint.values;
    }
  }
  throw new Error("Unknown scenario checkpoint: " + name);
}
module.exports = { stageHunt, stageCamp, atStage };
