"use strict";
// Final b20 scope: raiders in corridor + own null home; police retain their responder posture.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, "factions"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "factions"), { recursive: true });
}
const CORP = 1000127, FACTION = 500010, CORRIDOR = 30002813, HIGHSEC = 30000142;
let sequence = 0, population = null;
function stage(t, { systemID = CORRIDOR, role = "highsec_pirate", hulls = 4, preyName = "Kestrel", scout = false, profileKey = "jita_pirate_standard_kestrel_v4", preyDistanceMeters = null, runtime: supplied } = {}) {
  const exported = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const runtime = supplied || exported;
  const space = require("../src/space/runtime"), world = require("../src/space/worldData");
  const native = require("../src/space/npc/nativeNpcService"), npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop"), npcData = require("../src/space/npc/npcData");
  const helpers = require("./helpers/livingWorld"), types = require("../src/services/inventory/itemTypeRegistry");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world);
  const authority = corridors.corridors.find(c => c.pirateFactionKey === "guristas");
  const plan = population ||= exported.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homePilot = Object.values(plan.actors).find(a => a.corporationID === CORP);
  const homeStation = world.getStationByID(homePilot.homeStationID);
  assert.ok(homeStation);
  if (systemID === "home") systemID = Number(homeStation.solarSystemID);
  if (systemID === "other-null") systemID = corridors.corridors.find(c => c.pirateFactionKey === "sanshas").homeSystemIDs[0];
  sequence++;
  const start = Date.now() + sequence * 2 * 3_600_000;
  let now = start;
  const scene = space.ensureScene(systemID);
  t.mock.method(scene, "getCurrentSimTimeMs", () => now);
  t.mock.method(Date, "now", () => now);
  const gate = world.getStargatesForSystem(systemID)[0];
  assert.ok(gate);
  const anchor = world.getStaticSceneForSystem(systemID).find(a => Number(a.itemID) === Number(gate.itemID)) || gate;
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID(profileKey);
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const actors = Array.from({ length: hulls }, (_, i) => helpers.actor("home-pilot-" + sequence + "-" + i, {
    ...governance, profileID, shipTypeID: profile.shipTypeID, role, corporationID: CORP,
    homeStationID: Number(homeStation.stationID || homeStation.itemID), currentSystemID: systemID, flightID: "home-flight-" + sequence,
  }));
  const flight = helpers.flight("home-flight-" + sequence, actors, { family: role === "highsec_pirate" ? "pirate" : "police",
    homeCorporationID: CORP, homeFactionID: FACTION, homeStationID: actors[0].homeStationID,
    operationalBaseStationID: actors[0].homeStationID, currentSystemID: systemID, routeID: "home-test",
    phase: "gate_dwell", entityIDs: [], materialized: false, currentNodeIndex: 0, direction: 1,
    pirateRole: scout ? "scout" : null, doctrineFactionKey: "guristas", dynamicRouteSpec: { lowsecPolicyRevision: 1 },
    nextTransitionAtMs: now + 600_000 });
  const { state } = helpers.installUniverse({ runtime, actors, flights: [flight], nowMs: now, createdAtMs: now, corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "home-test", kind: "network", systemIDs: [systemID],
    endpointStationIDs: [flight.homeStationID, flight.homeStationID] }]);
  runtime.combatPilots.dropGrid(systemID); runtime.fighterEscape.reset();
  const orders = require("../src/space/npc/pirateHuntOrders");
  orders.reset(state, null); orders.enable(true);
  runtime.machines.getCorporationStockLedger().clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, hulls, "the fixture issues real hulls and fits");
  const preyType = types.listShipTypeIDs().map(r => types.resolveItemByTypeID(r.typeID)).find(r => r.name === preyName && r.published);
  assert.ok(preyType, preyName);
  const characterID = 92900000 + sequence, itemID = 9988500000000 + sequence;
  const prey = space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
    itemID, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { ...anchor.position, x: anchor.position.x + 8000 }, mode: "STOP" }, radius: 30,
  }, systemID);
  prey.session = { characterID, _space: { shipID: itemID } };
  scene.dynamicEntities.set(itemID, prey); scene.sessions.set(characterID, prey.session);
  const entities = [];
  for (const actor of actors) {
    const spawned = native.spawnNativeNpcEntityInSystem(systemID, { profileQuery: profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", operatorKind: "livingUniverse", anchorEntity: anchor, broadcast: false,
      skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 8000, corporationIDOverride: CORP });
    assert.equal(spawned.success, true, spawned.errorMsg); entities.push(spawned.data.entity);
  }
  assert.equal(runtime.machines.adoptSpawnedFlight(scene, flight, { data: { spawned: entities.map(entity => ({ entity })) } },
    { broadcast: false }), true, "the real adoption path stamps posture and arms the raider");
  if (preyDistanceMeters !== null) prey.position = { ...entities[0].position, x: entities[0].position.x + preyDistanceMeters };
  const lines = [], logger = require("../src/utils/logger"), info = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return info.call(logger, line, ...rest); });
  t.after(() => {
    for (const entity of entities) {
      const controller = npc.getControllerByEntityID(entity.itemID);
      if (controller) behavior.hunterIntel.clear(controller, now);
      require("../src/services/drone/droneRuntime").cleanupManagedTransientNpcDroneFlightsForController(scene, entity.itemID,
        { nowMs: now, reason: "home-report-test-cleanup", forgetStock: true });
      npc.destroyNpcControllerByEntityID(entity.itemID); scene.dynamicEntities.delete(entity.itemID);
    }
    orders.reset(null, null); orders.enable(true);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(characterID);
    runtime.combatPilots.dropGrid(systemID); runtime.fighterEscape.reset();
  });
  return { runtime, space, world, state, scene, flight, actors, entities, prey, behavior, npc, lines, systemID, start,
    get now() { return now; },
    step(elapsed, selected = entities) {
      now = start + elapsed;
      for (const entity of selected) {
        const controller = npc.getControllerByEntityID(entity.itemID); if (controller) controller.nextThinkAtMs = 0;
      }
      behavior.tickControllersByEntityID(scene, selected.map(e => e.itemID), now);
      runtime.machines.refreshFlightHunt(space, flight, now);
      require("../src/space/npc/ambientTraffic/livingHunterIntel").tick({ runtime: space, nowMs: now, pass: new Map([["livingState", state]]) });
    },
    lockCount: () => entities.reduce((n, e) => n + e.lockedTargets.size + e.pendingTargetLocks.size, 0),
  };
}
function sightings(f) {
  const radio = require("../src/space/npc/ambientTraffic/hunterReportRelay");
  assert.equal(typeof radio.readFactionSightings, "function");
  return radio.readFactionSightings(f.now);
}

test("HT1/HT3: real corridor raider sensing reaches the faction index and creates no help call", { skip }, t => {
  const f = stage(t); f.step(0); f.step(10_000); f.step(12_000);
  assert.ok(f.flight.huntReport, "a real sensor report reaches flight memory");
  assert.equal(sightings(f).some(r => r.characterID === f.prey.session.characterID && r.factionID === FACTION), true);
  assert.equal(f.runtime.protection.callManager.inspect().calls, 0);
});

test("HT4: weak corridor camp holds fire against a battleship while still reporting the player", { skip }, t => {
  const f = stage(t, { hulls: 1, preyName: "Apocalypse" });
  f.flight.roamingGroupID = "weak-camp";
  f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.lockCount(), 0);
  assert.ok(f.lines.some(l => l.includes("[CombatPilots] start hold")), "the real brain was asked");
  assert.ok(f.flight.huntReport, "HOLD must not hide the player from faction intel");
  assert.ok(sightings(f).some(r => r.characterID === f.prey.session.characterID));
});

test("HN2: own-null-home raider holds an outmatched start but still reports", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, preyName: "Apocalypse" });
  assert.equal(f.entities[0].npcEngagementPosture, "predator", "own null home admits the raider at adoption");
  f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.lockCount(), 0); assert.ok(f.lines.some(l => l.includes("[CombatPilots] start hold")));
  assert.ok(f.flight.huntReport); assert.equal(sightings(f).length, 1);
});

test("C2b: own-null-home raider asks the real start check and can engage a weaker player", { skip }, t => {
  const f = stage(t, { systemID: "home" }); f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.entities[0].npcEngagementPosture, "predator");
  assert.ok(f.lines.some(l => l.includes("[CombatPilots] start allow")));
  assert.ok(f.lockCount() > 0, "allow reaches ordinary locks");
});

for (const systemID of ["other-null", HIGHSEC]) test("HT9/C2b: foreign null or highsec grants no unprovoked raider start (" + systemID + ")", { skip }, t => {
  const f = stage(t, { systemID }); f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.entities[0].npcEngagementPosture, "bystander"); assert.equal(f.lockCount(), 0);
  assert.equal(f.flight.huntReport || null, null);
});

test("CONTROL police: null-home pirate police remains RESPONDER, aggression-timer only, no report", { skip }, t => {
  const f = stage(t, { systemID: "home", role: "police" }); f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.entities[0].npcEngagementPosture, "responder"); assert.equal(f.lockCount(), 0);
  assert.equal(f.flight.huntReport || null, null);
  const policy = require("../src/space/npc/npcEngagementPolicy");
  assert.equal(policy.admitsUnprovokedPlayerTarget("responder", f.systemID, { standingHostile: true }), false);
  assert.equal(policy.admitsUnprovokedPlayerTarget("responder", f.systemID, { aggressionHostile: true }), true);
});

test("HT7: own-null-home scout reports but never locks or activates weapons", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, scout: true });
  f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.lockCount(), 0); assert.ok(f.flight.huntReport);
  assert.ok(sightings(f).some(r => r.characterID === f.prey.session.characterID));
  for (const e of f.entities) assert.equal(e.activeModuleEffects.size, 0);
});

test("P4: refreshFlightHunt renews memory immediately but marks one flight dirty <=6 times in 60 s", { skip }, t => {
  const index = require("../src/_secondary/livingCombatPilots/guardIndex"), create = index.createGuardIndex;
  let visits = 0;
  t.mock.method(index, "createGuardIndex", (...args) => {
    const own = create(...args), update = own.update;
    own.update = (...values) => { visits++; return update(...values); }; return own;
  });
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const f = stage(t, { runtime, systemID: "home" });
  const controller = f.npc.getControllerByEntityID(f.entities[0].itemID);
  const latest = f.behavior.hunterIntel.latest;
  t.mock.method(f.behavior.hunterIntel, "latest", (c, at) => c === controller ? {
    source: "sighting", observerFlightID: f.flight.flightID, targetID: f.prey.itemID, targetCharacterID: f.prey.session.characterID,
    systemID: f.systemID, observedAtMs: at, expiresAtMs: at + 60_000,
  } : latest(c, at));
  visits = 0;
  for (let elapsed = 0; elapsed < 60_000; elapsed += 2000) {
    runtime.machines.refreshFlightHunt(f.space, f.flight, f.start + elapsed);
    assert.equal(f.flight.huntReport?.observedAtMs, f.start + elapsed, "each new sighting renews memory between dirty marks");
    assert.equal(f.flight.huntReport.expiresAtMs, f.start + elapsed + 60_000);
  }
  assert.ok(visits > 0 && visits <= 6, "dirty calls = " + visits);
});


test("P2: an eligible think does not grant sensing to its queued escaping observer", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 2, preyName: "Apocalypse" });
  const [eligible, escaping] = f.entities;
  const intel = f.behavior.hunterIntel;
  const first = f.npc.getControllerByEntityID(eligible.itemID), second = f.npc.getControllerByEntityID(escaping.itemID);
  intel.register(f.scene, eligible, first, f.start); intel.register(f.scene, escaping, second, f.start);
  // Consume this scene's scan slot, then queue the other owner without inventing an intel report.
  intel.update(f.scene, eligible, first, f.start + 10_000);
  intel.update(f.scene, escaping, second, f.start + 10_000);
  escaping.combatEscape = true;
  f.step(20_000, [eligible]);
  assert.ok(second.hunterReports.some(r => r.observerID === escaping.itemID && r.targetID === f.prey.itemID &&
    r.source === "local" && r.observedAtMs === f.now), "the eligible think really serviced the queued escaping owner");
  assert.equal(intel.latest(second, f.now), null, "that owner gains no confirmed report");
  assert.equal(f.flight.huntReport || null, null);
  assert.deepEqual(sightings(f), []);
  f.step(22_000, [eligible]);
  assert.equal(f.flight.huntReport?.observerID, eligible.itemID, "the eligible owner still reports on its own scan turn");
});

test("P2: nested sensing restores the prior phase and exceptions restore ordinary admission", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, preyName: "Apocalypse" });
  const hull = f.entities[0], controller = f.npc.getControllerByEntityID(hull.itemID), intel = f.behavior.hunterIntel;
  const inner = new Error("nested sensor failure"), outer = new Error("outer sensor failure");
  let nested = false, entered = 0;
  t.mock.method(intel, "update", (scene, observer, own, at) => {
    entered++;
    if (nested) {
      assert.equal(intel.sight(scene, observer, own, f.prey, at), null, "a nested pass with no player sessions has ordinary admission");
      throw inner;
    }
    assert.ok(intel.sight(scene, observer, own, f.prey, at), "the outer player-scene phase permits the real HOLD sighting");
    const sessions = scene.sessions;
    scene.sessions = new Map(); nested = true; controller.nextThinkAtMs = 0;
    try { assert.throws(() => f.behavior.tickControllersByEntityID(scene, [hull.itemID], at + 2000), error => error === inner); }
    finally { scene.sessions = sessions; nested = false; }
    assert.ok(intel.sight(scene, observer, own, f.prey, at + 4000), "nested finally restores the prior enabled phase");
    throw outer;
  });
  assert.throws(() => f.step(10_000), error => error === outer);
  assert.equal(entered, 2, "both real behavior entries reached the sensor boundary");
  assert.equal(intel.sight(f.scene, hull, controller, f.prey, f.now + 6000), null,
    "outer finally restores ordinary HOLD admission after the exception");
});


test("HT4 CONTROL: a cloaked player never becomes a sighting", { skip }, t => {
  const f = stage(t); f.prey.isCloaked = true; f.prey.cloaked = true;
  f.step(0); f.step(10_000); f.step(12_000);
  assert.equal(f.lockCount(), 0); assert.equal(f.flight.huntReport || null, null);
  assert.equal(sightings(f).some(row => row.characterID === f.prey.session.characterID), false);
});


test("HT4/HN2: a HOLD sighting that also produces a public scan grants no autonomous pursuit", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, preyName: "Apocalypse" });
  const hull = f.entities[0];
  // The supported hunts-disabled mode has no default staging order to suppress ordinary pursuit.
  require("../src/space/npc/pirateHuntOrders").enable(false);
  f.prey.position = { ...hull.position, x: hull.position.x + 200_000 };
  const original = f.scene.staticEntities;
  const gate = original.filter(e => e.kind === "stargate").sort((a, b) => a.radius - b.radius)[0];
  assert.ok(gate, "a real public gate is available as a scan destination");
  // Keep all real geometry; make this known gate the first public search candidate.
  f.scene.staticEntities = [gate, ...original.filter(e => e !== gate)];
  t.after(() => { f.scene.staticEntities = original; });
  hull.position = { ...gate.position, x: gate.position.x + 1_000_000 };
  f.prey.position = { ...hull.position, x: hull.position.x + 200_000 };
  const npcRuntime = require("../src/space/npc/npcRuntime"), warp = npcRuntime.warpToPoint;
  let pursuitRequests = 0;
  t.mock.method(npcRuntime, "warpToPoint", (...args) => {
    if (args[0] === hull.itemID && args[2]?.warpSender === "nbl-pursuit") pursuitRequests++;
    return warp(...args);
  });
  f.step(0); f.step(10_000); f.step(12_000);
  assert.ok(f.flight.huntReport, "real sensors retain the visible held player");
  const controller = f.npc.getControllerByEntityID(hull.itemID);
  assert.ok(controller.hunterReports.some(r => r.targetID === f.prey.itemID && r.source === "scan"), "the public-scan branch is actually covered");
  assert.equal(pursuitRequests, 0, "a HOLD public scan must never request a pursuit warp");
  assert.equal(f.lockCount(), 0);
  const fix = f.behavior.hunterIntel.destination(f.scene, hull, controller, f.now);
  assert.ok(fix && Math.hypot(fix.position.x - hull.position.x, fix.position.y - hull.position.y,
    fix.position.z - hull.position.z) > 250_000, "a real public/cached fix could cause pursuit");
  assert.equal(f.behavior.__testing.tryNpcPredatorPursuit(f.scene, hull, controller, f.now).handled, false);
  assert.equal(pursuitRequests, 0);
  f.runtime.combatPilots.dropGrid(f.systemID);
  const counts = f.runtime.combatPilots.brain.counters;
  const before = counts.assess;
  const standing = require("../src/services/character/standingRuntime"), raw = standing.getCharacterRawStanding;
  let providerReads = 0;
  t.mock.method(standing, "getCharacterRawStanding", (...args) => {
    if (args[0] === f.prey.session.characterID && args[1] === FACTION) providerReads++;
    return raw(...args);
  });
  for (let offset = 0; offset < 1000; offset += 25)
    assert.equal(f.behavior.__testing.tryNpcPredatorPursuit(f.scene, hull, controller, f.now + offset).handled, false);
  assert.equal(counts.assess - before, 1, "forty repeated cached-fix HOLD attempts share one existing start assessment");
  assert.equal(providerReads, 1, "the same start window reads the raw-standing provider once");
  for (let offset = 1000; offset < 2000; offset += 25)
    assert.equal(f.behavior.__testing.tryNpcPredatorPursuit(f.scene, hull, controller, f.now + offset).handled, false);
  assert.equal(counts.assess - before, 2, "the next cache window performs one further assessment");
  assert.equal(providerReads, 2);
  assert.equal(pursuitRequests, 0);
  assert.equal(Boolean(hull.pendingWarp || hull.warpState), false, "reporting must not admit nbl-pursuit");
  assert.ok(!f.lines.some(line => line.includes("sender=nbl-pursuit")));
  assert.equal(hull.activeModuleEffects.size, 0);
  const capable = f.behavior.__testing.beginNpcWarpToPoint(f.scene, hull, controller, fix.position,
    { nowMs: f.now, warpSender: "home-report-fixture-control" });
  assert.equal(capable.handled, true, JSON.stringify({ capable, order: require("../src/space/npc/pirateHuntOrders").get(hull, f.now),
    flags: { combatEscape: hull.combatEscape, fight: hull.c1Fight, travel: hull.flightTravelUntilMs, now: f.now } }));
});


function watchCombat(t, f) {
  const equipment = require("../src/space/npc/npcEquipment");
  const hostile = new Set(f.entities.flatMap(e => [
    ...equipment.getNpcWeaponModules(e).map(m => m.itemID),
    ...equipment.getNpcHostileModules(e).map(m => m.moduleItem.itemID),
  ]));
  assert.ok(hostile.size > 0, "this is a real armed raider");
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene), activate = port.activateGenericModule;
  const requests = [], launches = [], hits = [];
  const interop = f.space.droneInterop, apply = interop.applyWeaponDamageToTarget;
  t.mock.method(interop, "applyWeaponDamageToTarget", (...args) => {
    const result = apply(...args);
    if (f.entities.some(e => e.itemID === Number(args[1]?.controllerID)) && args[2]?.itemID === f.prey.itemID)
      hits.push(interop.getAppliedDamageAmount(result?.damageResult));
    return result;
  });
  t.mock.method(port, "activateGenericModule", (entity, moduleID, ...rest) => {
    if (f.entities.includes(entity) && hostile.has(Number(moduleID?.itemID ?? moduleID))) requests.push(moduleID);
    return activate(entity, moduleID, ...rest);
  });
  const drones = require("../src/services/drone/droneRuntime"), spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", (...args) => {
    const result = spawn(...args); launches.push({ result, targetID: args[2]?.itemID }); return result;
  });
  const tick = elapsed => {
    f.step(elapsed); f.runtime.machines.syncFlightDroneEngagement(f.space, f.now);
    drones.tickScene(f.scene, f.now); f.scene.tick(f.now);
  };
  return { requests, launches, hits, tick };
}
function expectRealReport(f) {
  const report = f.flight.huntReport;
  assert.equal(report.targetCharacterID, f.prey.session.characterID);
  assert.equal(report.typeID, f.prey.typeID);
  assert.equal(report.systemID, f.systemID);
  assert.equal(report.source, "sighting");
  assert.deepEqual(report.location.position, f.prey.position);
  assert.ok(sightings(f).some(row => row.characterID === report.targetCharacterID && row.systemID === report.systemID));
}
for (const systemID of [CORRIDOR, "home"]) test("HT4/HN2 drone-capable HOLD reports a real player with zero hostile requests or drones (" + systemID + ")", { skip }, t => {
  const f = stage(t, { systemID, hulls: 1, preyName: "Apocalypse", profileKey: "jita_pirate_veteran_moa_drone_v4", preyDistanceMeters: 5000 });
  const bay = f.actors[0].droneBay;
  assert.ok(bay?.some(entry => entry.quantity > 0), "the authored Moa carries combat drones");
  const issue = f.runtime.machines.getCorporationStockLedger().deployments.getIssue(CORP, f.actors[0].stockReservationID);
  assert.ok(bay.every(entry => issue.items.some(item => item.typeID === entry.typeID && item.quantity >= entry.quantity)), "the drones were actually issued");
  const combat = watchCombat(t, f);
  for (let elapsed = 0; elapsed <= 14_000; elapsed += 1000) combat.tick(elapsed);
  assert.ok(f.lines.some(line => line.includes("[CombatPilots] start hold")));
  expectRealReport(f);
  assert.equal(f.lockCount(), 0); assert.equal(combat.requests.length, 0);
  assert.equal(combat.launches.length, 0, "no attempted combat-drone launch on HOLD");
  assert.equal(combat.hits.length, 0);
});

test("HT4/HN2 positive control: the same issued Moa launches combat drones at an admitted weak player", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, preyName: "Kestrel", profileKey: "jita_pirate_veteran_moa_drone_v4", preyDistanceMeters: 5000 });
  assert.ok(f.actors[0].droneBay?.some(entry => entry.quantity > 0));
  const keep = () => {
    const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
    Object.assign(f.prey, health); f.prey.passiveDerivedState = { ...f.prey.passiveDerivedState, ...health };
  };
  const refresh = f.scene.refreshShipEntityDerivedState;
  t.mock.method(f.scene, "refreshShipEntityDerivedState", (...args) => { const result = refresh.apply(f.scene, args); keep(); return result; });
  keep();
  const combat = watchCombat(t, f);
  for (let elapsed = 0; elapsed <= 20_000; elapsed += 1000) combat.tick(elapsed);
  assert.ok(f.lines.some(line => line.includes("[CombatPilots] start allow")));
  assert.ok(combat.requests.length > 0, "the same hostile-module request spy observes ALLOW weapon requests");
  const launched = combat.launches.filter(row => row.result.success && row.targetID === f.prey.itemID);
  assert.ok(launched.length > 0, "the same hull and stock can launch on ALLOW");
  assert.ok(launched.some(row => row.result.droneEntityIDs.some(id =>
    Number(f.scene.getEntityByID(id)?.droneCombat?.targetID) === f.prey.itemID)), "the launched drones take the real player attack task");
  assert.ok(combat.hits.some(amount => amount > 0), "the admitted control drones really damage the player");
});

for (const systemID of [CORRIDOR, "home"]) test("HT5: raw-positive player stays safe for 30 s, then the same cached attacker receives full self-defence (" + systemID + ")", { skip }, t => {
  const f = stage(t, { systemID, hulls: 1, preyName: "Kestrel", profileKey: "jita_pirate_veteran_moa_drone_v4", preyDistanceMeters: 5000 });
  const standing = require("../src/services/character/standingRuntime"), raw = standing.getCharacterRawStanding;
  let rawReads = 0;
  t.mock.method(standing, "getCharacterRawStanding", (characterID, factionID) => {
    if (characterID === f.prey.session.characterID && factionID === FACTION) { rawReads++; return 1; }
    return raw(characterID, factionID);
  });
  const hostility = require("../src/services/character/factionHostilityRuntime");
  assert.equal(hostility.isAggressionHostile(f.prey.session.characterID, FACTION, f.now), false);
  const controller = f.npc.getControllerByEntityID(f.entities[0].itemID);
  assert.equal(require("../src/space/npc/npcThreatMemory").matches(controller, f.prey, f.now), false);
  const hull = f.entities[0], combat = watchCombat(t, f);
  const npcRuntime = require("../src/space/npc/npcRuntime"), warp = npcRuntime.warpToPoint;
  const warpRequests = [];
  t.mock.method(npcRuntime, "warpToPoint", (...args) => {
    if (args[0] === hull.itemID) warpRequests.push(args[2]?.warpSender || "unknown");
    return warp(...args);
  });
  for (let elapsed = 0; elapsed <= 30_000; elapsed += 1000) {
    combat.tick(elapsed);
    assert.equal(f.lockCount(), 0, "no lock during the entire unaggressed window");
    assert.notEqual(f.runtime.combatPilots.brain.verdictOf(f.systemID, FACTION), "fight");
    assert.equal(f.flight.huntReport?.targetCharacterID === f.prey.session.characterID, false);
    assert.equal(sightings(f).some(row => row.characterID === f.prey.session.characterID), false);
  }
  assert.equal(f.lines.some(line => line.includes("[CombatPilots] start allow")), false);
  assert.equal(f.lines.some(line => /\[CombatPilots\].*(?:fight fight|->fight)/.test(line)), false);
  assert.equal(combat.requests.length, 0); assert.equal(combat.launches.length, 0); assert.equal(combat.hits.length, 0);
  assert.deepEqual(warpRequests, [], "no pursuit or other warp request was hidden between endpoint samples");
  const beforeCacheHit = rawReads;
  assert.equal(require("../src/space/npc/ambientTraffic/hunterReportRelay")
    .rawHomePlayerStanding(f.prey.session.characterID, FACTION, f.systemID), 1);
  assert.equal(rawReads, beforeCacheHit, "the same player's positive standing decision is already cached");
  // Keep the real player alive long enough to observe all three ordinary retaliation paths.
  const keep = () => {
    const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
    Object.assign(f.prey, health); f.prey.passiveDerivedState = { ...f.prey.passiveDerivedState, ...health };
  };
  const refresh = f.scene.refreshShipEntityDerivedState;
  t.mock.method(f.scene, "refreshShipEntityDerivedState", (...args) => { const result = refresh.apply(f.scene, args); keep(); return result; });
  keep();
  assert.equal(f.npc.noteNpcIncomingAggression(hull, f.prey, f.now).success, true);
  assert.equal(require("../src/space/npc/npcThreatMemory").matches(controller, f.prey, f.now), true);
  let locked = false;
  for (let elapsed = 31_000; elapsed <= 45_000; elapsed += 1000) { combat.tick(elapsed); locked ||= f.lockCount() > 0; }
  assert.equal(locked, true, "the SAME player is locked after genuinely attacking");
  assert.ok(combat.requests.length > 0, "real hostile module requests follow the attack");
  assert.ok(combat.launches.some(row => row.result.success && row.targetID === f.prey.itemID),
    "combat drones are successfully launched against the same cached player");
  assert.ok(combat.hits.some(amount => amount > 0), "those retaliation drones damage the real player");
});

test("HT5 self-defence: the same raw-positive player can be answered after a genuine incoming attack", { skip }, t => {
  const f = stage(t, { systemID: "home", hulls: 1, preyName: "Kestrel", profileKey: "jita_pirate_veteran_moa_drone_v4", preyDistanceMeters: 5000 });
  const standing = require("../src/services/character/standingRuntime"), raw = standing.getCharacterRawStanding;
  t.mock.method(standing, "getCharacterRawStanding", (characterID, factionID) =>
    characterID === f.prey.session.characterID && factionID === FACTION ? 1 : raw(characterID, factionID));
  const hull = f.entities[0], combat = watchCombat(t, f);
  assert.equal(f.npc.noteNpcIncomingAggression(hull, f.prey, f.now).success, true);
  assert.equal(require("../src/space/npc/npcThreatMemory").matches(f.npc.getControllerByEntityID(hull.itemID), f.prey, f.now), true);
  assert.equal(f.behavior.admitsCombatTarget(hull, f.prey), true, "the normal self-defence admission remains live");
  for (let elapsed = 0; elapsed <= 6000; elapsed += 1000) combat.tick(elapsed);
  assert.ok(f.lockCount() > 0 || combat.requests.length > 0 || combat.launches.some(row => row.result.success),
    "a shot friend is a real combat target, not just a helper true result");
});
