"use strict";
// LU Combat Pilot Logic C2 (combat-w3): the help call end to end on a real scene with a real materialised wing. Setup is the
// one of livingGuardArrivalEngageWorld (Utopia/Litom gate, an Angel Cartel hauler, Salvation Angels police wings, the owner
// as the attacker in a real player ship), but the hit goes through the engine's own hit hook and the response is the CALL.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, { role = "police", profileName = "jita_police_standard_caracal_v1", preyName = "Confessor", wingSize = 2,
  wings = 1, preyOffset = 9000, clientCorporationID = 1000124, clientFactionID = 500011 } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const space = require("../src/space/runtime");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const hostility = require("../src/services/character/factionHostilityRuntime");
  const sessions = require("../src/services/chat/sessionRegistry");
  const logger = require("../src/utils/logger");
  const NOW = 1_800_000_000_000, UTOPIA = 30001045, LITOM = 30001048, HOME = 30001047;
  const POLICE = 1000133, ARCHANGELS = 1000124, ANGELS = 500011, BERTH = 60012781, OWNER = 92000992;
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const lines = [];
  const realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  const gateBetween = (a, b) => data.getStargatesForSystem(a).find(g => g.destinationSolarSystemID === b);
  const edges = ids => ids.slice(1).map((id, i) => ({ sourceSystemID: ids[i], destinationSystemID: id,
    sourceGateID: gateBetween(ids[i], id).itemID, destinationGateID: gateBetween(id, ids[i]).itemID }));
  const gate = gateBetween(UTOPIA, LITOM);
  const clientStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === clientCorporationID);
  const trade = { routeID: "archangels-utopia-litom", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0]?.itemID || BERTH, data.getStationsForSystem(LITOM)[0]?.itemID || BERTH],
    edges: edges([UTOPIA, LITOM]) };
  const patrolSystems = [HOME, UTOPIA, HOME];
  const patrol = { routeID: "lowsec_patrol_60012781_test", kind: "network", systemIDs: patrolSystems,
    endpointStationIDs: [BERTH, BERTH], territorialPatrol: true, edges: edges(patrolSystems) };
  function actor(id, name, corporationID, flightID, extra = {}) {
    const profileID = catalog.getLivingProfileID(name), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID,
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: ANGELS,
      homeStationID: corporationID === clientCorporationID ? clientStation.stationID || clientStation.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", clientCorporationID, "client", { factionID: clientFactionID });
  const guardNames = Array.from({ length: wings }, (_, w) => w ? `guard${w + 1}` : "guard");
  const guardActors = guardNames.map((name, w) => Array.from({ length: wingSize }, (_, i) =>
    actor(`${name}-${i}`, profileName, POLICE, name, { role, currentSystemID: HOME })));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: clientCorporationID, homeFactionID: clientFactionID, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: clientStation.solarSystemID, currentSystemID: LITOM, currentNodeIndex: 1, direction: 1,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 600_000 });
  const guardFlights = guardNames.map((name, w) => world.flight(name, guardActors[w], { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME, homeFactionID: ANGELS,
    currentSystemID: HOME, currentNodeIndex: 0, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: NOW + 20_000, entityIDs: [] }));
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guardActors.flat()], flights: [client, ...guardFlights],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, clientCorporationID].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === clientCorporationID ? clientActor.homeStationID : BERTH,
          systemID: corporationID === clientCorporationID ? clientStation.solarSystemID : HOME,
          operatingSystemIDs: [...new Set([...patrolSystems, UTOPIA, LITOM])] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, wings * wingSize + 1);
  const scene = space.ensureScene(UTOPIA);
  scene.broadcastAddBalls = () => {};
  const shipType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: OWNER, corporationID: 1000035 }, {
    itemID: 9988400012653, typeID: shipType.typeID, groupID: shipType.groupID, categoryID: 6,
    spaceState: { position: { ...gate.position, x: gate.position.x + preyOffset }, mode: "STOP" }, radius: 50 }, UTOPIA);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: OWNER };
  scene.sessions.set(999998, { characterID: OWNER });
  const session = { characterID: OWNER, socket: { destroyed: false }, _space: { shipID: prey.itemID, systemID: UTOPIA } };
  sessions.register(session);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  t.after(() => {
    for (const g of guardFlights) runtime.machines.cleanupPhysicalFlight(g);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.clear(); hostility._reset(); sessions.unregister(session);
    runtime.protection.callManager.reset();
  });
  const f = { runtime, space, scene, state, client, guard: guardFlights[0], guards: guardFlights, guardActors, prey, gate, hostility,
    UTOPIA, LITOM, HOME, ANGELS, OWNER, NOW, lines, session,
    clock: { get now() { return simNow; }, set now(v) { simNow = v; } },
    manager: runtime.protection.callManager };
  // The engine's own hit hook for the hauler (a virtual flight has no hull; the hook only needs the target's identity).
  f.hit = (at = simNow) => {
    clientActor.liveEntityID = 8101;
    const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: UTOPIA, livingUniverseFlightID: "client",
      livingUniverseActorID: "hauler", warFactionID: clientFactionID, position: { ...gate.position } };
    return runtime.protection.reportHit(target, prey, at, { playerCharacterID: OWNER });
  };
  return f;
}

// Drive the called wing(s): protection tick (the calls' clock), journey ticks, scene tick, until `until()` or the steps run out.
function fly(f, until, steps = 900) {
  let now = f.clock.now;
  for (let i = 0; i < steps; i++) {
    now += 1000; f.clock.now = now;
    f.scene.tick(now);
    f.runtime.protection.tick(now);
    for (const g of f.guards) if (g.missionJourney) f.runtime.journeys.tick(f.space, g, Math.max(now, g.nextTransitionAtMs));
    if (until()) break;
  }
  return now;
}

const arrived = g => g.missionJourney?.status === "arrived" && g.materialized === true;

test("the first shot opens ONE call and sends a wing to the attacker; the victim keeps no per-victim assignment", { skip }, t => {
  const f = setup(t);
  f.hit();
  const list = f.manager.list();
  assert.equal(list.length, 1);
  assert.equal(f.lines.filter(l => /\[LivingCall\].* event=open/.test(l)).length, 1);
  assert.equal(f.client.securityAssignment, undefined, "no tickAndPark demand for the victim");
  const call = list[0];
  assert.deepEqual([...call.wings.keys()], ["guard"]);
  assert.equal(f.guard.missionJourney.ownerID, call.ownerID);
  assert.equal(f.guard.missionJourney.kind, "security_response");
  assert.equal(f.guard.missionJourney.destination.systemID, f.UTOPIA, "to the attacker's system");
  // a second hit, and the same attacker shooting another Angel victim: still one call
  f.hit(); f.hit(f.clock.now + 5000);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.lines.filter(l => /\[LivingCall\].* event=open/.test(l)).length, 1, "exactly one open for a minute of fire");
  assert.ok(f.lines.some(l => /\[LivingCall\] flight=guard id=call-\d+ faction=500011 attacker=c92000992 event=wave wave=0/.test(l)),
    "one wave line per wing, flight= on it");
});

test("the called wing lands on the attacker's grid and locks him on its own arrival", { skip }, t => {
  const f = setup(t);
  f.hit();
  fly(f, () => arrived(f.guard));
  assert.equal(f.guard.missionJourney?.status, "arrived", `arrived (${f.guard.lastError} ${f.guard.phase})`);
  assert.equal(f.guard.materialized, true);
  assert.ok(f.lines.some(l => /flight=guard .*event=arrive/.test(l)), "arrive line");
  assert.ok(f.lines.some(l => /flight=guard .*event=engage/.test(l)), "engage line: no waiting for anyone");
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  let now = f.clock.now;
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  assert.ok(ids.every(id => npc.getControllerByEntityID(id)?.manualOrder?.type === "attack"), "every hull has the attack order");
  assert.ok(ids.some(id => f.scene.getEntityByID(id)?.lockedTargets?.size > 0), "and locks the attacker");
});

// Report #4 (29 Oct): the police idled "out_of_aggro_range" and the Merlins only locked. A call target is never out of range on grid:
// the wings close on him from beyond the 150 km aggression radius.
test("a call wing goes at an attacker 180 km off its landing: no out_of_aggro_range idle, it closes and locks", { skip }, t => {
  const f = setup(t, { preyOffset: 180_000 });
  f.hit();
  fly(f, () => arrived(f.guard));
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  const dist = () => Math.min(...ids.map(id => { const e = f.scene.getEntityByID(id), p = f.prey.position;
    return Math.hypot(e.position.x - p.x, e.position.y - p.y, e.position.z - p.z); }));
  const start = dist();
  let now = f.clock.now;
  for (let i = 0; i < 120; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  assert.ok(ids.every(id => npc.getControllerByEntityID(id)?.manualOrder?.type === "attack"), "keeps the call's attack order");
  assert.ok(dist() < start - 20_000 || ids.some(id => f.scene.getEntityByID(id)?.lockedTargets?.size > 0),
    `closes on him (from ${Math.round(start / 1000)} km to ${Math.round(dist() / 1000)} km) or locks`);
});

// H-admit: his faction timer is gone and the guard's own war faction is 0, yet it may shoot him for as long as the call lives.
test("a call wing with warFactionID 0 and no faction timer still locks the attacker (licence)", { skip }, t => {
  const f = setup(t);
  f.hit();
  f.hostility._reset();
  fly(f, () => arrived(f.guard));
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  for (const id of ids) f.scene.getEntityByID(id).warFactionID = 0;
  let now = f.clock.now;
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  assert.ok(ids.some(id => f.scene.getEntityByID(id)?.lockedTargets?.size > 0), "locks him under the licence");
});

test("the first wing engages before the second wing has landed", { skip }, t => {
  const f = setup(t, { wings: 2, wingSize: 1, preyName: "Abaddon" });
  f.hit();
  assert.equal(f.manager.list()[0].wings.size, 2, "both wings are called at the first shot");
  // wing 2 is held back: it is the slower one
  f.guards[1].nextTransitionAtMs = f.clock.now + 600_000;
  fly(f, () => arrived(f.guard), 900);
  assert.ok(arrived(f.guard));
  assert.notEqual(f.guards[1].missionJourney?.status, "arrived", "the second wing is still on its way");
  assert.ok(f.lines.some(l => /flight=guard .*event=engage/.test(l)), "the first wing is engaged already");
  assert.ok(!f.lines.some(l => /flight=guard2 .*event=engage/.test(l)));
});

// b26 help-call true speed (on by default): the old 3x in a system with no player is gone, a call leg takes as long as the same
// leg of an ordinary journey. The switch-OFF 3x rows live in livingHelpCallTrueSpeedWorld.
test("guard speed: a leg through a system with NO player takes its real time, the same as an ordinary leg (true speed)", { skip }, t => {
  const f = setup(t, { wings: 2, wingSize: 1 });
  // guard2 is sent by an ordinary (non-call) owner over the same leg for comparison
  f.hit();
  const callLeg = f.guard.missionJourney;
  f.runtime.journeys.returnHome("guard2", f.manager.list()[0].ownerID, f.clock.now);
  const peer = f.guards[1];
  peer.missionJourney = null; peer.phase = "virtual_transit";
  assert.equal(f.runtime.journeys.assign("guard2", { ownerID: "protection:ordinary", kind: "security_response",
    destination: { systemID: f.UTOPIA, anchorID: callLeg.destination.anchorID } }, f.clock.now).success, true);
  for (const g of [f.guard, peer]) f.runtime.journeys.tick(f.space, g, Math.max(f.clock.now + 1000, g.nextTransitionAtMs));
  assert.ok(callLeg.legDurationMs > 0 && peer.missionJourney.legDurationMs > 0, "both legs started");
  const ratio = peer.missionJourney.legDurationMs / callLeg.legDurationMs;
  assert.ok(Math.abs(ratio - 1) < 0.05, `the call leg takes as long as the ordinary one (ratio ${ratio.toFixed(2)})`);
});

// BASE's events reach the call only while one is live; a sighting steers the wing; docked 30 min ends the call.
test("player events: attached with the first call, a sighting redirects the wing, docked 30 min ends it and detaches", { skip }, t => {
  const events = require("../src/space/liveEvents/livingPilotEvents");
  events.resetForTests();
  const f = setup(t);
  assert.equal(events.hasListeners("playerEnteredSystem"), false, "nothing listens before a call");
  f.hit();
  assert.equal(events.hasListeners("playerEnteredSystem"), true, "the first call attaches the listeners");
  const ship = { itemID: f.prey.itemID, session: { characterID: f.OWNER } };
  // he jumps to Litom, where the Angel hauler (an F pilot) is: a sighting, the wing is sent after him
  const litomGate = require("../src/space/worldData").getStargatesForSystem(f.LITOM).find(g => g.destinationSolarSystemID === f.UTOPIA).itemID;
  events.emit("playerEnteredSystem", ship, f.LITOM, litomGate, f.clock.now);
  assert.ok(f.lines.some(l => new RegExp(`flight=client .*event=sighting system=30001048 via=${litomGate}`).test(l)), "sighting line");
  assert.ok(f.lines.some(l => new RegExp(`flight=guard .*event=hunt to=30001048/${litomGate} reason=sighting`).test(l)), "hunt line for the wing");
  assert.equal(f.guard.missionJourney.pending?.destination.systemID ?? f.guard.missionJourney.destination.systemID, f.LITOM);
  // he docks and stays docked
  events.emit("playerDocked", ship, 60000001, f.LITOM, f.clock.now);
  assert.ok(f.lines.some(l => /event=camp reason=docked/.test(l)));
  f.clock.now += 30 * 60_000 + 1000;
  f.runtime.protection.tick(f.clock.now);
  assert.ok(f.lines.some(l => /flight=client .*event=end reason=docked-30min/.test(l)), "the call ends after 30 min docked");
  assert.equal(events.hasListeners("playerEnteredSystem"), false, "the last call ended: the listeners come down");
});

test("no saved state: a call cycle writes the guard's own journey and nothing on the victim or any other flight", { skip }, t => {
  const f = setup(t, { wings: 2, wingSize: 1, preyName: "Abaddon" });
  const before = JSON.stringify(f.client);
  f.hit(); f.hit(f.clock.now + 5000);
  fly(f, () => arrived(f.guard), 600);
  const saved = JSON.stringify(f.state);
  assert.equal(JSON.stringify(f.client), before, "the victim row is untouched");
  assert.equal((saved.match(/protection:call:/g) || []).length > 0, true, "the wings carry the journey owner id (their own saved custody)");
  for (const id of Object.keys(f.state.flights)) {
    if (id === "guard" || id === "guard2") continue;
    assert.equal(JSON.stringify(f.state.flights[id]).includes("call-"), false, `${id} carries no call state`);
  }
  assert.equal(JSON.stringify(f.state.actors).includes("call-"), false, "no actor carries call state");
  assert.equal(/"(callID|calls|licence|sightings|wings)"/.test(saved), false, "no call field anywhere in saved state");
});

test("a Genolution capsule entry after ship loss ends the call before a sighting or hunt", { skip }, t => {
  const f = setup(t);
  const events = require("../src/space/liveEvents/livingPilotEvents");
  const types = require("../src/services/inventory/itemTypeRegistry");
  events.resetForTests();
  f.hit();
  const call = f.manager.list()[0];
  const wingIDs = [...call.wings.keys()];
  const capsuleType = types.resolveItemByTypeID(33328);
  assert.equal(capsuleType.groupID, 29, "Genolution is in the Capsule group");
  const capsule = f.space._testing.buildShipEntityForTesting({ characterID: f.OWNER }, {
    itemID: f.prey.itemID + 1, typeID: capsuleType.typeID, groupID: capsuleType.groupID, categoryID: 6,
    spaceState: { position: { ...f.prey.position }, mode: "STOP" }, radius: 2 }, f.UTOPIA);
  capsule.session = f.session;
  f.scene.dynamicEntities.delete(f.prey.itemID);
  f.scene.dynamicEntities.set(capsule.itemID, capsule);
  f.session._space.shipID = capsule.itemID;
  t.after(() => f.scene.dynamicEntities.delete(capsule.itemID));
  const before = f.lines.length;
  events.emit("playerEnteredSystem", capsule, f.UTOPIA, 0, f.clock.now);
  assert.equal(f.manager.inspect().live, 0);
  assert.equal(call.endReason, "destroyed");
  assert.ok(f.lines.slice(before).some(l => /event=end reason=destroyed/.test(l)));
  assert.ok([...call.wings.values()].every(w => w.role === "returning"));
  assert.ok(wingIDs.every(id => !f.manager.licence(id, f.OWNER)));
  events.emit("playerLandedOnGrid", capsule, f.UTOPIA, f.clock.now);
  f.runtime.protection.tick(f.clock.now + 1000);
  assert.equal(f.lines.slice(before).some(l => /event=(sighting|hunt|engage)/.test(l)), false);
  assert.equal(f.manager.markedShips(f.clock.now).size, 0);
});

test("friendly Angel police answer a Guristas call and fight the attacker on arrival", { skip }, t => {
  const f = setup(t, { clientCorporationID: 1000141, clientFactionID: 500010 });
  f.hit();
  const call = f.manager.list()[0];
  assert.equal(call.factionID, 500010, "the Guristas victim owns the call");
  assert.deepEqual([...call.wings.keys()], ["guard"], "Angel police are called from the friendly roster");
  fly(f, () => arrived(f.guard));
  assert.equal(f.guard.materialized, true);
  assert.ok(f.lines.some(l => /flight=guard .*faction=500010 .*event=engage/.test(l)));
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  let now = f.clock.now;
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  assert.ok(ids.every(id => npc.getControllerByEntityID(id)?.manualOrder?.type === "attack"));
  assert.ok(ids.some(id => f.scene.getEntityByID(id)?.lockedTargets?.has(f.prey.itemID)), "friendly police lock the actual attacker");
});
