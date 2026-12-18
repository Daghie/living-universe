"use strict";
// World fixture for the C1 / fighter-escape cases (combat-w1): the Utopia / Litom gate scene of
// livingGuardArrivalEngageWorld.test.js (which stays as it is), generalised to several guard wings and prey ships.
// Real scene, real materialised wings, real NPC controllers. Require AFTER helpers/testEnv({ livingUniverse: true }).
const assert = require("node:assert/strict");

const NOW = 1_800_000_000_000, UTOPIA = 30001045, LITOM = 30001048, HOME = 30001047;
const POLICE = 1000133, ARCHANGELS = 1000124, ANGELS = 500011, BERTH = 60012781, OWNER = 92000992;

// An existing spawn group with exactly `size` members (the spawn call checks the profile overrides against it).
function groupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

// wings: [{ flightID, size, logi? }]; profileName/role are shared by every wing.
function setup(t, { role = "combat", profileName = "jita_combat_standard_merlin_v1", preyName = "Muninn",
  wings = [{ flightID: "guard", size: 2 }], opponents = [], nowMs = NOW } = {}) {
  // nowMs (c8, default NOW keeps every other caller byte-identical): a caller that stages many rows in one process can
  // start each row on a later clock, so the process-wide UTOPIA scene never holds times from a row's future.
  const runtime = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./livingWorld");
  const data = require("../../src/space/worldData");
  const npcData = require("../../src/space/npc/npcData");
  const catalog = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const space = require("../../src/space/runtime");
  const types = require("../../src/services/inventory/itemTypeRegistry");
  const hostility = require("../../src/services/character/factionHostilityRuntime");
  let simNow = nowMs;
  t.mock.method(Date, "now", () => simNow);
  // The pilot log keeps a per-flight line budget per minute; every case here runs at the same mocked minute.
  require("../../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  const gateBetween = (a, b) => data.getStargatesForSystem(a).find(g => g.destinationSolarSystemID === b);
  const edges = ids => ids.slice(1).map((id, i) => ({ sourceSystemID: ids[i], destinationSystemID: id,
    sourceGateID: gateBetween(ids[i], id).itemID, destinationGateID: gateBetween(id, ids[i]).itemID }));
  const gate = gateBetween(UTOPIA, LITOM);
  const archangelsStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
  const trade = { routeID: "archangels-utopia-litom", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0]?.itemID || BERTH, data.getStationsForSystem(LITOM)[0]?.itemID || BERTH],
    edges: edges([UTOPIA, LITOM]) };
  const patrolSystems = [HOME, UTOPIA, HOME];
  const patrol = { routeID: "lowsec_patrol_60012781_test", kind: "network", systemIDs: patrolSystems,
    endpointStationIDs: [BERTH, BERTH], territorialPatrol: true, edges: edges(patrolSystems) };
  function actor(id, flightID, name, corporationID, extra = {}) {
    const profileID = String(name).startsWith("lore_") ? catalog.getLoreProfileID(name) : catalog.getLivingProfileID(name), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID, profileID, shipTypeID: profile.shipTypeID,
      corporationID, factionID: ANGELS,
      homeStationID: corporationID === ARCHANGELS ? archangelsStation.stationID || archangelsStation.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "client", "jita_hauler_standard_tayra_v1", ARCHANGELS);
  const guardActors = wings.map(w => [...Array.from({ length: w.size }, (_, i) =>
    actor(`${w.flightID}-${i}`, w.flightID, profileName, POLICE, { role, currentSystemID: HOME })),
    // `logi`: a lore logistics pilot flies with the wing as its extra (last) hull, beyond the group size (wing logistics).
    ...(w.logi ? [actor(`${w.flightID}-logi`, w.flightID, w.logi, POLICE, { role: "police", currentSystemID: HOME })] : [])]);
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: ARCHANGELS, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: archangelsStation.solarSystemID, currentSystemID: LITOM, currentNodeIndex: 1, direction: 1,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: nowMs + 600_000 });
  const guards = wings.map((w, i) => world.flight(w.flightID, guardActors[i], { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME, homeFactionID: ANGELS,
    currentSystemID: HOME, currentNodeIndex: 0, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: nowMs + 20_000, entityIDs: [],
    // Real wings carry their spawn group; without one only the first wing to land can be placed.
    spawnGroupID: groupOfSize(npcData, w.size) }));
  // opponents: [{ flightID, size, corporationID, factionID, stationID, homeSystemID }]: real LU flights of another
  // employer waiting at UTOPIA (not materialized). They pass the same stock genesis as every other actor, so a
  // real conflict encounter can materialize them through its own producer. Default none.
  const opponentActors = opponents.map(o => Array.from({ length: o.size }, (_, i) =>
    actor(`${o.flightID}-${i}`, o.flightID, profileName, o.corporationID,
      { role, factionID: o.factionID, homeStationID: o.stationID, currentSystemID: UTOPIA })));
  const opponentFlights = opponents.map((o, i) => world.flight(o.flightID, opponentActors[i], { family: "police",
    homeCorporationID: o.corporationID, homeFactionID: o.factionID, operationalBaseStationID: o.stationID,
    homeStationID: o.stationID, homeSystemID: o.homeSystemID, currentSystemID: UTOPIA, phase: "gate_dwell",
    materialized: false, entityIDs: [], spawnGroupID: groupOfSize(npcData, o.size) }));
  const allActors = [clientActor, ...guardActors.flat(), ...opponentActors.flat()];
  const { state } = world.installUniverse({ nowMs, actors: allActors, flights: [client, ...guards, ...opponentFlights],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, ARCHANGELS].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === ARCHANGELS ? clientActor.homeStationID : BERTH,
          systemID: corporationID === ARCHANGELS ? archangelsStation.solarSystemID : HOME,
          operatingSystemIDs: [...new Set([...patrolSystems, UTOPIA, LITOM])] }] })).concat(opponents.map(o => ({
        corporationID: o.corporationID, bases: [{ stationID: o.stationID, systemID: o.homeSystemID,
          operatingSystemIDs: [UTOPIA] }] }))) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, nowMs).issued, allActors.length);
  const scene = space.ensureScene(UTOPIA);
  scene.broadcastAddBalls = () => {};
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const shipType = name => types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === name && x.published);
  let preySeq = 0;
  // A player ship on the grid; `sessioned` ships also sit in the scene's session list (so they count as 'on the grid').
  function addPlayer(name, characterID = OWNER + preySeq, { offset = 9000 } = {}) {
    const type = shipType(name);
    const ship = space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
      itemID: 9988400012653 + preySeq, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
      spaceState: { position: { ...gate.position, x: gate.position.x + offset }, mode: "STOP" }, radius: 50 }, UTOPIA);
    preySeq += 1;
    scene.dynamicEntities.set(ship.itemID, ship);
    ship.session = { characterID };
    scene.sessions.set(999990 + preySeq, { characterID, _space: { shipID: ship.itemID } });
    return ship;
  }
  const prey = addPlayer(preyName, OWNER);
  t.after(() => {
    for (const g of [...guards, ...opponentFlights]) runtime.machines.cleanupPhysicalFlight(g);
    // #365 (D4): no flight stays materialised across rows. A row that stages the same flightID again (client, guard, opponent) would
    // otherwise find the previous row's hulls under its own object and the cleanup guard refuses the old one.
    for (const g of Object.values(state.flights || {})) if (g && g.entityIDs && g.entityIDs.length) runtime.machines.cleanupPhysicalFlight(g);
    for (const e of [...scene.dynamicEntities.values()]) if (e.session) scene.dynamicEntities.delete(e.itemID);
    scene.sessions.clear(); hostility._reset();
    runtime.combatPilots?.shutdown();
    runtime.fighterEscape?.reset();
  });
  return { runtime, space, scene, state, client, guards, guard: guards[0], opponents: opponentFlights, prey, addPlayer, gate, hostility, trade, patrol,
    UTOPIA, LITOM, ANGELS, OWNER, NOW: nowMs,
    clock: { get now() { return simNow; }, set now(v) { simNow = v; } } };
}

// The owner hit an Archangels hauler: the report and the faction timer are what that hit leaves behind.
function ownerHitsHauler(f) {
  f.hostility.markHostile(f.OWNER, f.ANGELS);
  f.runtime.protection.report(f.client, { id: `aggression:${f.client.flightID}:${f.UTOPIA}`, source: "witness",
    systemID: f.UTOPIA, anchorID: f.gate.itemID, strength: 3, attackerEntityIDs: [f.prey.itemID], replace: true,
    lifetimeMs: 15 * 60_000 }, f.NOW);
}

// Drive the called wings to the gate; no warp physics in a test, so the landing at the gate is the materialisation.
function flyToGate(f, steps = 3000) {
  let now = f.NOW;
  for (let i = 0; i < steps; i++) {
    now += 1000; f.clock.now = now;
    f.scene.tick(now);
    f.runtime.protection.tick(now);
    f.runtime._testing.resetMaterializationBudget();   // what the start of a scheduler pass does
    for (const g of f.guards) {
      if (g.missionJourney) f.runtime.journeys.tick(f.space, g, Math.max(now, g.nextTransitionAtMs));
    }
    if (f.guards.every(g => g.missionJourney?.status === "arrived" || !g.missionJourney && g.materialized)) break;
  }
  return now;
}

// Wings called to the gate, arrived, then released from the call: ordinary patrol hulls on a grid with a player.
// `patrol: true` (default): the wings are ordinary patrol flights - the journey that brought them is closed, as for a patrol
// that walks its own route - so the flight-level escape (tickNativePhysical) applies to them.
function arrivedWithoutCall(f, { patrol = true } = {}) {
  const npc = require("../../src/space/npc/npcService");
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  for (const g of f.guards) assert.equal(g.materialized, true, `${g.flightID} materialised`);
  f.hostility._reset();
  f.client.securityAssignment = null;
  for (const g of f.guards) for (const id of g.entityIDs) npc.getControllerByEntityID(id).manualOrder = null;
  if (patrol) for (const g of f.guards) { g.missionJourney = null; g.phase = "gate_dwell"; g.currentNodeIndex = 1; }
  return npc;
}

// The same, but the call's orders stay on the hulls (a help-call wing).
function arrivedWithCall(f) {
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  for (const g of f.guards) assert.equal(g.materialized, true, `${g.flightID} materialised`);
  // The protection tick after arrival hands every hull its engage order.
  let now = f.clock.now;
  for (let i = 0; i < 10; i++) { now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now); }
  return require("../../src/space/npc/npcService");
}

function tickHulls(f, ids, seconds = 40, { each = null } = {}) {
  const npc = require("../../src/space/npc/npcService");
  const behavior = require("../../src/space/npc/npcBehaviorLoop");
  let now = f.clock.now;
  for (let i = 0; i < seconds; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
    if (each) each(now);
  }
  return now;
}

const locks = (f, ids) => ids.map(id => [...(f.scene.getEntityByID(id)?.lockedTargets?.keys() || [])].length);

module.exports = { setup, ownerHitsHauler, flyToGate, arrivedWithoutCall, arrivedWithCall, tickHulls, locks,
  NOW, UTOPIA, LITOM, HOME, ANGELS, OWNER };
