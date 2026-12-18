"use strict";
// World proof for the 28 Oct 14:23 report (Fresh Bundle 11, Utopia): the owner, in a Muninn,
// shot an Archangels Wreathe at the Litom gate and killed it; no Salvation Angels wing came,
// though 45 patrol from Utopia's neighbour. The Wreathe goes through the real aggression
// callback and the real flee code; the patrolling wing is shaped like half the live roster: a
// coverage combat wing (pilot role "combat") on its lowsec patrol route, three jumps out.
// Fixture copied from livingFleeGateWorld.test.js (which stays unchanged).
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
  const NOW = 1_800_000_000_000, UTOPIA = 30001045, LITOM = 30001048, HOME = 30001047;
  const POLICE = 1000133, ARCHANGELS = 1000124, ANGELS = 500011, BERTH = 60012781;
  t.mock.method(Date, "now", () => NOW);
  const gateBetween = (a, b) => data.getStargatesForSystem(a).find(g => g.destinationSolarSystemID === b);
  const edges = systemIDs => systemIDs.slice(1).map((id, i) => ({ sourceSystemID: systemIDs[i], destinationSystemID: id,
    sourceGateID: gateBetween(systemIDs[i], id).itemID, destinationGateID: gateBetween(id, systemIDs[i]).itemID }));
  const gate = gateBetween(UTOPIA, LITOM);
  assert.equal(gate.itemID, 50002840, "the Litom gate in Utopia");
  const archangelsStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
  assert.ok(archangelsStation, "the Archangels pilot has its own corporation's home dock");
  const tradeSystems = [UTOPIA, LITOM];
  const trade = { routeID: "archangels-utopia-litom", kind: "network", systemIDs: tradeSystems,
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0]?.itemID || BERTH, data.getStationsForSystem(LITOM)[0]?.itemID || BERTH],
    edges: edges(tradeSystems) };
  // The first four systems of the live lowsec patrol living_flight_1018 flew, out and back.
  const out = [HOME, UTOPIA, 30001044, 30001028];
  const patrolSystems = [...out, ...out.slice(0, -1).reverse()];
  const patrol = { routeID: "lowsec_patrol_60012781_test", kind: "network", systemIDs: patrolSystems,
    endpointStationIDs: [BERTH, BERTH], territorialPatrol: true, edges: edges(patrolSystems) };
  function actor(id, profileName, corporationID, extra = {}) {
    const profileID = catalog.getLivingProfileID(profileName), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID: id === "hauler" ? "client" : "guard",
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: ANGELS,
      homeStationID: corporationID === ARCHANGELS ? archangelsStation.stationID || archangelsStation.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", ARCHANGELS);
  // A coverage combat wing: same patrol, same faction, pilots carry the role "combat".
  const guards = ["combat-a", "combat-b", "combat-c"].map(id => actor(id, "jita_police_standard_caracal_v1", POLICE,
    { role: "combat", currentSystemID: 30001028 }));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: ARCHANGELS, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: archangelsStation.solarSystemID,
    currentSystemID: UTOPIA, currentNodeIndex: 0, direction: 1, phase: "physical_transit", materialized: true, entityIDs: [8101] });
  const guard = world.flight("guard", guards, { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME,
    currentSystemID: 30001028, currentNodeIndex: 3, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: NOW + 20_000, entityIDs: [] });
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guards], flights: [client, guard],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, ARCHANGELS].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === ARCHANGELS ? clientActor.homeStationID : BERTH,
          systemID: corporationID === ARCHANGELS ? archangelsStation.solarSystemID : HOME,
          // As the planner draws it: the area plus every patrol route's systems.
          operatingSystemIDs: [...new Set([...patrolSystems, ...tradeSystems])] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, 4);
  const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: UTOPIA,
    livingUniverseActorID: clientActor.actorID, livingUniverseFlightID: client.flightID,
    warFactionID: ANGELS, position: { ...gate.position } };
  clientActor.liveEntityID = target.itemID;
  const session = { characterID: 92000101, socket: { destroyed: false } };
  const attacker = { itemID: 99001, kind: "ship", typeID: 12015, systemID: UTOPIA, // Muninn
    ownerID: session.characterID, session, position: { ...gate.position, x: gate.position.x + 3000 } };
  const entities = new Map([[target.itemID, target], [attacker.itemID, attacker]]);
  const scene = { systemID: UTOPIA, sessions: new Map([[1, session]]),
    getEntityByID: id => entities.get(id), getSortedPendingTargetLocks: () => [] };
  const previousScene = space.scenes.get(UTOPIA); space.scenes.set(UTOPIA, scene);
  t.mock.method(space, "ensureScene", () => scene);
  sessions.register(session);
  registry.registerController({ entityID: target.itemID, systemID: UTOPIA,
    runtimeKind: "nativeAmbient", behaviorOverrides: {}, nextThinkAtMs: NOW });
  t.after(() => {
    registry.unregisterController(target.itemID); sessions.unregister(session);
    require("../src/services/character/factionHostilityRuntime")._reset();
    if (previousScene) space.scenes.set(UTOPIA, previousScene); else space.scenes.delete(UTOPIA);
  });
  return { runtime, npc, state, client, guard, target, attacker, entities, trade, gate, LITOM, UTOPIA, NOW };
}

test("14:23 world case: the first hit files the report, the Wreathe jumps, and a patrolling combat wing is sent to fight", { skip }, t => {
  const { runtime, npc, state, client, guard, target, attacker, entities, trade, gate, LITOM, UTOPIA, NOW } = setup(t);
  const scene = require("../src/space/runtime").scenes.get(UTOPIA);
  scene.removeDynamicEntity = id => { entities.delete(id); };
  Object.assign(target, { lockedTargets: new Map(), activeModuleEffects: new Map(), mode: "STOP", npcRole: "hauler" });
  Object.assign(client, { phase: "gate_dwell", nextTransitionAtMs: NOW + 6000, leadEntityID: target.itemID });
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 1000).success, true);
  // (a) The report is filed on the first hit, before the flee code moves the hauler.
  const report = client.securityReports?.find(r => r.id === `aggression:${client.flightID}:${UTOPIA}`);
  assert.ok(report, "the first hit files an aggression report");
  assert.deepEqual(report.attackerEntityIDs, [attacker.itemID]);
  assert.ok(report.strength > 3, "the Muninn is measured");
  assert.equal(report.anchorID, gate.itemID, "the attack spot is the Litom gate");
  // The flee code still jumps the hauler out within seconds.
  let jumpedAt = null;
  for (let now = NOW; now <= NOW + 15_000 && jumpedAt === null; now += 1000) {
    runtime.machines.tickPhysical(require("../src/space/runtime"), trade, client, now);
    if (Number(client.currentSystemID) === LITOM) jumpedAt = now;
  }
  assert.notEqual(jumpedAt, null, `held at the gate: ${client.lastTransitionReason}`);
  assert.equal(state.metrics.shipLosses, 0);
  // combat-w3 (CHANGED, OK LU Fights 55fe2baa / 860f03ab / bbd45f44): the per-victim response was REPLACED by the attacker's help call.
  // OLD values: "The help call goes out on the next protection tick, after the jump": client.securityAssignment had .engage, its
  // flightIDs were [guard], the journey destination was { UTOPIA, gate.itemID } and engage.attackerEntityIDs were [attacker].
  // NEW: the call opened at the FIRST shot (owner Idea 5: no 10 s batching, no waiting for the hauler to jump); the same wing is sent,
  // to the anchor nearest the attacker (3 km from the gate = the gate), and the call names the attacker's ship.
  runtime.protection.tick(jumpedAt + 1000);
  const call = runtime.protection.callManager.list()[0];
  assert.ok(call, `a wing is sent to fight the attacker (status ${client.securityStatus})`);
  assert.equal(client.securityAssignment, undefined, "the victim keeps no per-victim order");
  assert.deepEqual([...call.wings.keys()], [guard.flightID], "the patrolling combat wing answers");
  assert.deepEqual(guard.missionJourney.destination, { systemID: UTOPIA, anchorID: gate.itemID });
  assert.deepEqual([...call.attackerEntityIDs], [attacker.itemID]);
});
