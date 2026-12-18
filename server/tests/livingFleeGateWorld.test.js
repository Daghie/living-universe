"use strict";
// World proof for the 28 Oct 03:05 report (Utopia/Litom gate): a hauler at its gate, shot by a
// T2 cruiser with no scrambler, goes through the real aggression callback, the real hostile
// module runtime and the real travel tick -- and jumps instead of being held by the combat pin
// or the protection hold. The same real callback measures the attacker's class for the help
// call, and the loss path keeps that strength. Fixture copied from
// livingPirateAggressionProtectionWorld.test.js (which stays unchanged).
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npc = require("../src/space/npc/npcService");
  const registry = require("../src/space/npc/npcRegistry");
  const space = require("../src/space/runtime");
  const sessions = require("../src/services/chat/sessionRegistry");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const NOW = 1_800_000_000_000, SYSTEM = 30001269, STATION = 60012568;
  const POLICE = 1000127, PRODUCTION = 1000141, GURISTAS = 500010;
  t.mock.method(Date, "now", () => NOW);
  const productionStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === PRODUCTION);
  assert.ok(productionStation, "the Production pilot has its own corporation's home dock");
  const gate = data.getStargatesForSystem(SYSTEM)[0], nextID = gate.destinationSolarSystemID;
  const returnGate = data.getStargatesForSystem(nextID).find(g => g.destinationSolarSystemID === SYSTEM);
  const route = { routeID: "guristas-ordinary-route", kind: "network", systemIDs: [SYSTEM, nextID],
    endpointStationIDs: [STATION, data.getStationsForSystem(nextID)[0]?.itemID || STATION],
    edges: [{ sourceSystemID: SYSTEM, destinationSystemID: nextID,
      sourceGateID: gate.itemID, destinationGateID: returnGate.itemID }] };
  function actor(id, profileName, corporationID) {
    const profileID = catalog.getLivingProfileID(profileName), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID: id === "hauler" ? "client" : "guard",
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: GURISTAS,
      homeStationID: corporationID === PRODUCTION ? productionStation.stationID || productionStation.itemID : STATION,
      currentSystemID: SYSTEM, skillTier: "specialist" });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", PRODUCTION);
  const guards = ["police-a", "police-b", "police-c"].map(id => actor(id, "jita_police_standard_caracal_v1", POLICE));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: route.routeID,
    homeCorporationID: PRODUCTION, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: productionStation.solarSystemID,
    currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1, phase: "physical_transit", materialized: true, entityIDs: [8101] });
  const guard = world.flight("guard", guards, { family: "police", routeID: route.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: STATION, homeSystemID: SYSTEM,
    currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1, phase: "virtual_transit", entityIDs: [] });
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guards], flights: [client, guard],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, PRODUCTION].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === PRODUCTION ? clientActor.homeStationID : STATION,
          systemID: corporationID === PRODUCTION ? productionStation.solarSystemID : SYSTEM,
          operatingSystemIDs: [SYSTEM, nextID] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([route]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, 4);
  const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: SYSTEM,
    livingUniverseActorID: clientActor.actorID, livingUniverseFlightID: client.flightID,
    warFactionID: GURISTAS, position: { x: 0, y: 0, z: 0 } };
  clientActor.liveEntityID = target.itemID;
  const session = { characterID: 92000101, socket: { destroyed: false } };
  const attacker = { itemID: 99001, kind: "ship", typeID: 587, systemID: SYSTEM,
    ownerID: session.characterID, session, position: { x: 1000, y: 0, z: 0 } };
  const entities = new Map([[target.itemID, target], [attacker.itemID, attacker]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, session]]),
    getEntityByID: id => entities.get(id), getSortedPendingTargetLocks: () => [] };
  const previousScene = space.scenes.get(SYSTEM); space.scenes.set(SYSTEM, scene);
  t.mock.method(space, "ensureScene", () => scene);
  sessions.register(session);
  registry.registerController({ entityID: target.itemID, systemID: SYSTEM,
    runtimeKind: "nativeAmbient", behaviorOverrides: {}, nextThinkAtMs: NOW });
  t.after(() => {
    registry.unregisterController(target.itemID); sessions.unregister(session);
    require("../src/services/character/factionHostilityRuntime")._reset();
    if (previousScene) space.scenes.set(SYSTEM, previousScene); else space.scenes.delete(SYSTEM);
  });
  return { runtime, npc, store, state, client, guard, guards, target, attacker, entities, route, gate, nextID, SYSTEM, NOW };
}


test("03:05 world case: a hauler shot at its gate by a Muninn jumps through; the call is sized for a T2 cruiser", { skip }, t => {
  const { runtime, npc, state, client, target, attacker, entities, route, gate, nextID, SYSTEM, NOW } = setup(t);
  attacker.typeID = 12015; // Muninn, no scrambler fitted
  const scene = require("../src/space/runtime").scenes.get(SYSTEM);
  const removed = [];
  scene.removeDynamicEntity = id => { removed.push(id); entities.delete(id); };
  Object.assign(target, { lockedTargets: new Map([[attacker.itemID, {}]]), activeModuleEffects: new Map(),
    mode: "STOP", npcRole: "hauler", position: { ...gate.position || { x: 0, y: 0, z: 0 } } });
  Object.assign(client, { phase: "gate_dwell", nextTransitionAtMs: NOW + 6000, leadEntityID: target.itemID });
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 1000).success, true);
  const report = client.securityReports.find(r => r.id.startsWith("aggression:"));
  assert.deepEqual(report.attackerClass, { rank: 2, effective: 3 }, "a T2 cruiser counts one class up");
  let jumpedAt = null;
  for (let now = NOW; now <= NOW + 15_000 && jumpedAt === null; now += 1000) {
    runtime.machines.tickPhysical(require("../src/space/runtime"), route, client, now);
    if (Number(client.currentSystemID) === nextID) jumpedAt = now;
  }
  assert.notEqual(jumpedAt, null, `held at the gate: ${client.lastTransitionReason}`);
  assert.equal(state.metrics.shipLosses, 0);
  assert.ok(removed.includes(target.itemID) || !entities.has(target.itemID), "the hull leaves the grid as a gate jump");
  assert.equal(entities.has(attacker.itemID), true);
});
