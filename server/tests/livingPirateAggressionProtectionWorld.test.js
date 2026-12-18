"use strict";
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
    // b20 help-call-near: a call reads the wing's start from its next transition (unreadable = far, IPL E3)
    currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1, phase: "virtual_transit", entityIDs: [], nextTransitionAtMs: NOW + 20_000 });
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

test("real player aggression on a Guristas Production hauler dispatches a supplied patrol before loss", { skip }, t => {
  const { runtime, npc, store, state, client, guard, guards, target, attacker, NOW, SYSTEM } = setup(t);
  assert.equal(client.freightJobID, undefined, "ordinary traffic has no mandatory shipment");
  assert.equal(require("../src/space/npc/ambientTraffic/livingSpecialtyProtection").employer(client), null,
    "Production haulers do not qualify for the old employer witness writer");
  runtime.protection.tick(NOW);
  assert.equal(client.securityAssignment, undefined, "no preventive pirate police call");
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 60_000).success, true);
  assert.equal(state.metrics.shipLosses, 0, "the hauler is still alive");
  assert.equal(client.securityReports.length, 1);
  assert.ok(client.securityReports[0].strength > 0, "real hull data measures the attacker");
  assert.deepEqual(client.securityReports[0].attackerEntityIDs, [attacker.itemID]);
  // combat-w3 (CHANGED, owner 29 Oct: one response per attack; OK LU Fights 31 Oct): the old per-victim assertions were REPLACED by
  // the call. OLD values: client.securityAssignment existed with flightIDs [guard] and preventive false; journey kind
  // "traffic_escort" and ownerID === order.ownerID; the restored row kept securityAssignment ("restart retains guard custody");
  // after the report expired the assignment still === order; the attacker removed from the scene -> securityAssignment null.
  // NEW: the response is the attacker's help call, opened at the first shot by the same hit callback; the victim keeps no
  // per-victim order and the call is memory only. The removed-from-scene end is covered by the new tests at the end of this file.
  const call = runtime.protection.callManager.list()[0];
  assert.ok(call, "the actual player-hit callback, without injected protection.report, opens the attacker's help call");
  runtime.protection.tick(NOW);
  assert.equal(client.securityAssignment, undefined, "the victim keeps no per-victim order: the call is the response");
  assert.deepEqual([...call.wings.keys()], [guard.flightID]);
  assert.equal(guard.missionJourney.kind, "security_response");
  assert.equal(guard.missionJourney.ownerID, call.ownerID);
  assert.equal(guard.missionJourney.destination.systemID, SYSTEM);
  assert.ok(guards.every(a => a.stockReservationID), "the dispatch retains its issued finite ships");
  assert.equal(store.writeState(state).success, true);
  const restored = store.readState();
  assert.deepEqual(restored.flights.client.securityReports, client.securityReports, "restart retains observed evidence");
  assert.equal(restored.flights.client.securityAssignment ?? undefined, undefined, "nothing of the call is saved");
  Date.now.mock.mockImplementation(() => NOW + 15 * 60_000 + 1);
  runtime.protection.tick(NOW + 15 * 60_000 + 1);
  assert.equal(client.securityReports.length, 0, "the witnessed call expires after fifteen minutes");
  // Owner rule 27 Oct 22:45 (#329): no fifteen-minute stop while the attacker is still about; the call ends when he
  // escapes, docks 30 minutes, logs off or dies.
  assert.equal(call.state, "live", "the call outlives the expired report while the attacker is still about");
  runtime.protection.callManager.onDocked(92000101, 60012568, SYSTEM);
  Date.now.mock.mockImplementation(() => NOW + 15 * 60_000 + 30 * 60_000 + 2);
  runtime.protection.tick(NOW + 15 * 60_000 + 30 * 60_000 + 2);
  assert.equal(call.state, "ending");
  assert.equal(call.endReason, "docked-30min", "he stayed docked: the call ends");
  assert.ok(["returning", "returned"].includes(guard.missionJourney?.status) || guard.missionJourney?.pending?.returning === true || !guard.missionJourney,
    "the wing goes home");
});

// #329 owner rule (27 Oct 2026): the patrol fights the attacker where the hauler
// was shot. The hauler jumping out does not take the patrol with it; the
// attacker leaving the system ends the call and the wing returns to patrol.
test("the patrol holds the attack spot after the hauler escapes, and stands down when the attacker leaves", { skip }, t => {
  const { runtime, npc, client, guard, target, attacker, gate, nextID, SYSTEM, NOW } = setup(t);
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 60_000).success, true);
  assert.equal(client.securityReports[0].anchorID, gate.itemID, "the attack spot is the gate the hauler flew to");
  // combat-w3 (CHANGED, OK LU Fights 31 Oct): the old per-victim assertions were REPLACED by the call. OLD values: order.engage
  // existed with attackerEntityIDs [attacker]; journey destination === { SYSTEM, gate.itemID } (the victim's gate); the call stayed
  // as client.securityAssignment === order; the attacker removed from the scene -> securityAssignment null and securityStatus
  // "protection-attacker-gone". NEW: the call (not a per-victim order) is the fight; it goes to the anchor nearest the attacker.
  const call = runtime.protection.callManager.list()[0];
  assert.ok(call, "a call to fight the observed attacker");
  runtime.protection.tick(NOW);
  assert.deepEqual([...call.attackerEntityIDs], [attacker.itemID]);
  const spot = guard.missionJourney.destination;
  assert.equal(spot.systemID, SYSTEM, "to the attacker's system");
  assert.ok(spot.anchorID > 0, "at the anchor nearest the attack");
  // The hauler escapes through the gate.
  Object.assign(client, { currentSystemID: nextID, currentNodeIndex: 1, phase: "gate_dwell", materialized: false });
  runtime.protection.tick(NOW + 15_000);
  assert.equal(runtime.protection.hold(client, NOW + 15_000), false, "the hauler never waits for these guards");
  assert.equal(call.state, "live", "the call continues while the attacker is about");
  assert.equal(guard.missionJourney.ownerID, call.ownerID);
  assert.deepEqual(guard.missionJourney.destination, spot, "no divert after the hauler");
  // The hauler docks at its destination: still no end to the fight.
  runtime.protection.release(client, NOW + 20_000, "operation-docked");
  assert.equal(call.state, "live");
  // The attacker goes beyond the hunt (5+ jumps, unseen): the call ends and the wing is released back to its patrol.
  Date.now.mock.mockImplementation(() => NOW + 30_000);
  runtime.protection.callManager.onEntered(92000101, attacker.itemID, 30000142, 0);
  assert.equal(call.state, "ending");
  assert.equal(call.endReason, "escaped");
  assert.ok(!guard.missionJourney || guard.missionJourney.pending?.returning === true ||
    ["returning", "returned"].includes(guard.missionJourney.status),
    "the wing has been released back to its patrol");
});

// combat-w3 (NEW, LU Fights condition 31 Oct): the ends that replace "the attacker is no longer in the scene" for a player attacker.
function sessionInSpace(f, setSession) {
  const { attacker, SYSTEM } = f;
  const session = attacker.session;
  session._space = { shipID: attacker.itemID, systemID: SYSTEM };
  setSession && setSession(session);
  return session;
}

test("the attacker's ship destroyed ends the call (reason=destroyed), without a mark", { skip }, t => {
  const f = setup(t);
  const { runtime, npc, target, attacker, guard, NOW } = f;
  const session = sessionInSpace(f);
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 60_000).success, true);
  const call = runtime.protection.callManager.list()[0];
  assert.equal(call.state, "live");
  assert.equal(call.attacker.shipID, attacker.itemID, "the call knows his ship");
  session._space = { shipID: 99777, systemID: f.SYSTEM };      // his ship is gone: he sits in a pod
  runtime.protection.tick(NOW + 10_000);
  assert.equal(call.state, "ending");
  assert.equal(call.endReason, "destroyed");
  assert.equal(runtime.protection.callManager.markedShips(NOW + 10_000).size, 0, "a dead pilot is not marked");
  assert.ok(!guard.missionJourney || ["returning", "returned"].includes(guard.missionJourney.status) || guard.missionJourney.pending?.returning === true,
    "the wing goes home");
});

test("the attacker logged off is treated as docked: the call stays, ends after 30 min as logged-off, and he is marked", { skip }, t => {
  const f = setup(t);
  const { runtime, npc, target, attacker, guard, NOW } = f;
  const sessions = require("../src/services/chat/sessionRegistry");
  sessionInSpace(f);
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW - 60_000).success, true);
  const call = runtime.protection.callManager.list()[0];
  Date.now.mock.mockImplementation(() => NOW + 5_000);
  runtime.protection.callManager.onLeft(92000101);
  sessions.unregister(attacker.session);
  runtime.protection.tick(NOW + 5_000);
  assert.equal(call.state, "live", "logged off = docked: the call does not end at once");
  assert.equal(call.attacker.docked?.loggedOff, true);
  Date.now.mock.mockImplementation(() => NOW + 5_000 + 30 * 60_000 + 1);
  runtime.protection.tick(NOW + 5_000 + 30 * 60_000 + 1);
  assert.equal(call.state, "ending");
  assert.equal(call.endReason, "logged-off");
  assert.ok(guard.missionJourney === undefined || guard.missionJourney === null || ["returning", "returned"].includes(guard.missionJourney.status) ||
    guard.missionJourney.pending?.returning === true, "the wing goes home");
  // he logs back in within the 15 minutes: the mark finds his ship
  sessions.register(attacker.session);       // (the fixture's own cleanup unregisters it)
  assert.deepEqual([...runtime.protection.callManager.markedShips(NOW + 5_000 + 30 * 60_000 + 2).get(500010).keys()], [attacker.itemID],
    "he is marked for the faction for 15 minutes");
});
