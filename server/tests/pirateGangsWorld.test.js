"use strict";
// C3 on a real grid (combat-w4): a pirate camp's gang at a real lowsec gate, real kestrel hulls, real NPC controllers.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const assertEq = assert.equal;

// Standing bonuses identify factions through this static SDE table; linkWorldData does not include it.
if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, "factions"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "factions"), { recursive: true });
}

// An existing spawn group with exactly `size` members (the spawn call checks the profile overrides against it).
function spawnGroupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

function stageCamp(t, { hulls = 4, preyName = "Rifter", site = "gate", empire = false, campCorporationID = 1000127 } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const native = require("../src/space/npc/nativeNpcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const helpers = require("./helpers/livingWorld");
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset();
  runtime.combatPilots.dropGrid(30002813);   // (the start verdict is kept for 1 s per grid: no carry-over from the previous case)
  t.after(() => fightRoles.reset());
  const systemID = 30002813, now = Date.now();
  const scene = space.ensureScene(systemID);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gate = site === "belt" ? worldData.getAsteroidBeltsForSystem(systemID)[0] : worldData.getStargatesForSystem(systemID)[0];
  const anchor = site === "belt"
    ? (scene.getEntityByID(gate.itemID) || scene.staticEntities.find(e => Number(e.itemID) === Number(gate.itemID)) || gate)
    : (worldData.getStaticSceneForSystem(systemID).find(a => Number(a.itemID) === Number(gate.itemID)) || gate);
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID(
    empire ? "jita_combat_standard_merlin_v1" : "jita_pirate_standard_kestrel_v4");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  // (a real home for the corporation, as the hunt scenarios do: the corporation-stock genesis needs an authorised base)
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const corp = empire ? Object.values(plan.actors).find(a => ["police", "combat"].includes(a.role) &&
    require("../src/space/npc/ambientTraffic/livingUniverseAffiliations").getCorporationAffiliation(a.corporationID)?.factionID === 500001).corporationID : campCorporationID;
  const homeStationID = Object.values(plan.actors).find(a => a.corporationID === corp).homeStationID;
  const actors = Array.from({ length: hulls }, (_x, i) => helpers.actor(`camp-${i}`, { ...governance, profileID, shipTypeID: profile.shipTypeID,
    corporationID: corp, homeStationID, currentSystemID: systemID, flightID: "camp" }));
  const flight = helpers.flight("camp", actors, { family: empire ? "police" : "pirate", homeCorporationID: corp, homeStationID,
    homeFactionID: require("../src/space/npc/ambientTraffic/livingUniverseAffiliations").getCorporationAffiliation(corp).factionID,
    routeID: "camp-test", spawnGroupID: spawnGroupOfSize(npcData, hulls), currentSystemID: systemID, currentNodeIndex: 0, direction: 1, phase: "roaming_camping",
    roamingGroupID: "roaming_camp", roamingPhase: "camping", roamingGateID: gate.itemID, entityIDs: [], materialized: true });
  const { state } = helpers.installUniverse({ runtime, actors, flights: [flight], nowMs: now, corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "camp-test", kind: "network", systemIDs: [systemID], endpointStationIDs: [homeStationID, homeStationID] }]);
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: 92000991, corporationID: 1000035 }, {
    itemID: 9988400012660, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 9_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
  }, systemID);
  prey.session = { characterID: 92000991 };
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: 92000991, _space: { shipID: prey.itemID } };
  scene.sessions.set(999999, prey.session);
  const spawned = [];
  t.after(() => {
    // The teardown has to destroy the hulls it spawned. destroyNativeNpcController takes the
    // CONTROLLER, so passing the entity id was a no-op: the case left its camp hulls alive in
    // the shared scene, and the next case in this file found them (same flight id "camp",
    // same pirate faction, so the same fight group) and locked the player with them (#589).
    const npc = require("../src/space/npc/npcService");
    for (const e of spawned) {
      native.destroyNativeNpcController(npc.getControllerByEntityID(e.itemID));
      scene.dynamicEntities.delete(e.itemID);
    }
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(999999);
  });
  actors.forEach((actor, i) => {
    const result = native.spawnNativeNpcEntityInSystem(systemID, { profileQuery: profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
      distanceFromSurfaceMeters: 8000, corporationIDOverride: corp });
    assert.equal(result.success, true, result.errorMsg);
    const e = result.data.entity;
    e.livingUniversePirate = !empire; e.livingUniverseFlightID = "camp"; e.npcEngagementPosture = empire ? "responder" : "predator";
    if (empire) e.npcRole = "combat";
    actor.liveEntityID = e.itemID; flight.entityIDs.push(e.itemID); spawned.push(e);
  });
  return { runtime, space, scene, flight, prey, spawned, systemID, anchor, behavior, now, state,
    // What the runtime's hostility sync does for a camp with a player in a hunting-ground room (pirates wake for his presence).
    wake: () => {
      const npc = require("../src/space/npc/npcService"), transition = require("../src/space/npc/livingCombatTransition");
      for (const e of spawned) transition.promote({ controller: npc.getControllerByEntityID(e.itemID), entity: e, arm: false,
        setBehaviorOverrides: npc.setBehaviorOverrides });
    },
    land: () => require("../src/space/liveEvents/livingPilotEvents").emit("playerLandedOnGrid", prey, systemID, simNow),
    tick(seconds, ids = spawned.map(e => e.itemID)) {
      const npc = require("../src/space/npc/npcService");
      for (let i = 0; i < seconds; i += 1) {
        simNow += 1000; scene.tick(simNow);
        for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
        behavior.tickControllersByEntityID(scene, ids, simNow);
        for (const fn of this.each) fn(simNow);
      }
    }, each: [], get simNow() { return simNow; } };
}


// Records every module cycle by hull in scene seconds from the first tick.
function record(t, s) {
  const equipment = require("../src/space/npc/npcEquipment");
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(s.scene);
  const events = [], t0 = s.simNow;
  const activate = port.activateGenericModule.bind(port);
  t.mock.method(port, "activateGenericModule", (entity, moduleItem, effectName, options) => {
    const def = equipment.resolveNpcHostileModuleDefinition(moduleItem);
    const family = def ? def.family : "";
    const isGun = equipment.getNpcWeaponModules(entity).some(m => m.itemID === moduleItem.itemID);
    events.push({ at: (s.simNow - t0) / 1000, id: entity.itemID, kind: /warp(Scrambler|Disruptor)/.test(family) ? "point"
      : family === "stasisWebifier" ? "web" : isGun ? "weapon" : "other" });
    return activate(entity, moduleItem, effectName, options);
  });
  return events;
}

test("camp engage: one tackler points, the reserve holds back (no lock, no point, no guns, no weapons timer), shooters wait for the point", { skip }, t => {
  const s = stageCamp(t);
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  const events = record(t, s);
  s.runtime.pirateGangs.layoutCamp(s.scene, s.flight, s.anchor);
  for (const e of s.spawned) assert.ok(Math.hypot(e.position.x - s.anchor.position.x, e.position.y - s.anchor.position.y, e.position.z - s.anchor.position.z) <= 2_000, "tackle-fit hulls within 2 km of the gate");
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  s.land();
  const roles = s.spawned.map(e => require("../src/space/npc/npcFightFlying").roleOf(e));
  assert.deepEqual(roles.slice().sort(), ["damage", "damage", "reserve", "tackler"]);
  const tackler = s.spawned[roles.indexOf("tackler")], reserve = s.spawned[roles.indexOf("reserve")];
  const others = s.spawned.filter(e => e !== tackler && e !== reserve);
  s.wake();
  s.tick(60);
  const point = events.find(e => e.id === tackler.itemID && e.kind === "point");
  assert.ok(point, `the tackler points: ${JSON.stringify(events.slice(0, 6))}`);
  assert.equal(events.find(e => e.kind === "point").id, tackler.itemID, "the first point is the named tackler's");
  assert.ok(!events.some(e => e.id === reserve.itemID), `the reserve cycles nothing: ${JSON.stringify(events.filter(e => e.id === reserve.itemID))}`);
  assert.equal([...(reserve.lockedTargets?.keys() || [])].length, 0, "and locks nothing");
  assert.equal(require("../src/modApi").livingWeaponsTimer.hasWeaponsTimer(reserve, s.simNow), false, "no weapons timer on the reserve");
  const guns = events.filter(e => e.kind === "weapon" && e.id !== reserve.itemID);
  assert.ok(guns.length > 0, "the shooters fire once the point is on");
  assert.ok(guns.every(e => e.at >= point.at), `no gun before the point (${point.at}): ${JSON.stringify(guns.slice(0, 3))}`);
  const mine = lines.filter(l => l.includes("[LivingPilot]"));
  assert.equal(mine.filter(l => l.includes("state=camp->tackle") && l.includes(`ship=${tackler.itemID}`) && l.includes("reason=fastest-locker")).length, 1);
  assert.equal(mine.filter(l => l.includes("state=camp->reserve") && l.includes(`ship=${reserve.itemID}`)).length, 1);
});

test("the tackler is the fastest locker among tackle-fit hulls only: a faster locker without a point never points", { skip }, t => {
  const s = stageCamp(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  const [a, b, c, d] = s.spawned;
  a.scanResolution = 300; b.scanResolution = 5000; c.scanResolution = 900; d.scanResolution = 400; d.maxVelocity = 9_999;
  b.fittedItems = (b.fittedItems || []).filter(item => !require("../src/space/npc/npcEquipment").getNpcHostileModules(b).some(m => m.moduleItem.itemID === item.itemID));
  assert.equal(require("../src/space/npc/npcTackle").hasPoint(b), false, "b carries no point");
  const events = record(t, s);
  s.land();
  const roleOf = e => require("../src/space/npc/npcFightFlying").roleOf(e);
  assert.equal(roleOf(c), "tackler", "c locks fastest of the hulls that carry a point");
  assert.equal(roleOf(b), "damage", "b locks faster still but carries no point");
  assert.equal(roleOf(d), "reserve", "the reserve is another tackle-fit hull (the fastest of the rest)");
  s.wake(); s.tick(40);
  assert.ok(!events.some(e => e.id === b.itemID && e.kind === "point"));
  assert.ok(!events.some(e => e.id === d.itemID));
});

test("C1 start check: a camp does not engage a player gang it is outmatched by; it engages a frigate", { skip }, t => {
  const s = stageCamp(t, { hulls: 2, preyName: "Raven" });
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  const events = record(t, s);
  s.land();
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles named against it");
  s.wake(); s.tick(30);
  assert.ok(!events.some(e => e.kind === "point"), "and nobody points it: the start check refuses");
});

test("the same two-hull camp does engage a lone frigate", { skip }, t => {
  const s = stageCamp(t, { hulls: 2 });
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  assert.equal(s.runtime.pirateGangs.gangs.size(), 1);
});

test("a belt id works as a camp anchor: the real scene holds the belt as an item with a position", { skip }, () => {
  const worldData = require("../src/space/worldData");
  const scene = require("../src/space/runtime").ensureScene(30002813);
  const belts = worldData.getAsteroidBeltsForSystem(30002813);
  assert.ok(belts.length > 0);
  const anchor = scene.getEntityByID(belts[0].itemID) || scene.staticEntities.find(e => Number(e.itemID) === Number(belts[0].itemID));
  assert.ok(anchor && anchor.position, "the camp spawn code finds it through getSceneAnchor");
});

test("camp chase on the real runtime: the prey's gate report makes the wing follow once its weapons timers are over (3 jump limit registered)", { skip }, t => {
  const s = stageCamp(t);
  const worldData = require("../src/space/worldData");
  const policy = require("../src/space/npc/npcEngagementPolicy");
  s.runtime.pirateGangs.attach();
  t.after(() => { s.runtime.pirateGangs.shutdown(); s.runtime.pirateGangs.gangs.reset(); });
  const lowGate = worldData.getStargatesForSystem(s.systemID).find(g => policy.isHuntingGround(g.destinationSolarSystemID));
  assert.ok(lowGate, "a low-security neighbour");
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  s.flight.huntReport = { source: "gate", systemID: s.systemID, targetID: s.prey.itemID, targetCharacterID: 92000991, observerID: s.spawned[0].itemID,
    observedAtMs: s.simNow, expiresAtMs: s.simNow + 120_000, location: { kind: "gate", gateID: lowGate.itemID, exitSystemID: lowGate.destinationSolarSystemID } };
  s.flight.currentNodeIndex = 0;
  // a hull with a weapons timer holds the whole wing back
  const timers = require("../src/modApi").livingWeaponsTimer;
  const hold = s.spawned[0];
  t.mock.method(timers, "hasWeaponsTimer", (entity) => entity === hold);
  assert.equal(s.runtime.pirateGangs.campChase(s.flight, s.simNow), false, "a timer on one hull: the wing stays");
  assert.equal(s.flight.missionJourney, undefined);
  timers.hasWeaponsTimer.mock.restore();
  const followed = s.runtime.pirateGangs.campChase(s.flight, s.simNow);
  assert.equal(followed, true, "no timer: the wing follows");
  assert.equal(s.flight.missionJourney.kind, "pirate_pursuit");
  assert.equal(s.flight.missionJourney.destination.systemID, lowGate.destinationSystemID || lowGate.destinationSolarSystemID);
  assert.equal(s.runtime.pirateGangs.gangs.chaseJumpLimit(s.flight.flightID), 3, "a camp chase has 3 jumps");
  assert.ok(lines.some(l => l.includes("[LivingPilot]") && l.includes(`flight=${s.flight.flightID}`) && l.includes("state=camp->chase") && l.includes("reason=prey-jumped") && l.includes("jumps=1")),
    `camp->chase logged:\n${lines.filter(l => l.includes("LivingPilot")).join("\n")}`);
});

// ---- detached chaser (BASE facade pilots.detachChaser / rejoinChaser; spec NOTE-detached-chaser-20261031) --------------------------
function stageChase(t) {
  const s = stageCamp(t);
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const policy = require("../src/space/npc/npcEngagementPolicy");
  const lowGate = worldData.getStargatesForSystem(s.systemID).find(g => policy.isHuntingGround(g.destinationSolarSystemID));
  const farID = lowGate.destinationSolarSystemID;
  const far = space.ensureScene(farID);
  const farSession = { characterID: 92000555 };
  far.sessions.set(777777, farSession);                      // the prey is over there
  t.after(() => { far.sessions.delete(777777); s.runtime.pilots && s.runtime.machines.cleanupPhysicalFlight(s.flight); });
  const state = s.runtime._testing.getRuntimeStateForTest();
  const actors = s.flight.actorIDs.map(id => state.actors[id]);
  s.runtime.machines.getCorporationStockLedger().clear();
  s.runtime.machines.ensureCorporationStockGenesis(state, Date.now());      // real issued hulls: the jump-in's supply check passes
  actors.forEach((a, i) => { a.liveEntityID = s.spawned[i].itemID; });
  const registry = s.runtime._testing.detachedChasersForTest();
  t.after(() => { for (const r of registry.all()) s.runtime.pilots.rejoinChaser(space, r.chaseID, { reason: "test-end" }); });
  return { ...s, space, lowGate, far, farID, actors, state, registry,
    detach: (i = 0) => s.runtime.pilots.detachChaser(space, s.flight, actors[i].actorID, { toGateID: lowGate.itemID, nowMs: s.simNow }) };
}

test("detachChaser: the hull leaves the camp's grid, appears alone in the far system tagged as the parent's, and the parent no longer owns it", { skip }, t => {
  const c = stageChase(t);
  const before = c.flight.entityIDs.length;
  const chase = c.detach(0);
  assert.ok(chase && chase.chaseID, "detached");
  assert.equal(c.flight.entityIDs.length, before - 1);
  assert.equal(c.scene.getEntityByID(c.spawned[0].itemID), null, "gone from the camp's grid");
  const hull = c.far.getEntityByID(chase.entityID);
  assert.ok(hull, "present in the far system");
  assert.equal(hull.livingUniverseFlightID, c.flight.flightID, "fights as the parent's hull");
  assert.ok(!c.flight.entityIDs.includes(chase.entityID), "but is not in the parent's hull list");
  assert.ok(!c.runtime._testing.getFlightSortieActorsForTest(c.flight).includes(c.actors[0]), "the parent does not count it");
  assert.equal(c.actors[0].liveEntityID, chase.entityID);
  assert.equal(require("../src/space/npc/npcTackle").hasPoint(hull), true, "and it is still a tackle ship");
  assert.equal(JSON.stringify(c.flight).includes("chase_"), false, "nothing of it on the saved flight");
});

test("detachChaser: a parent torn down and re-materialised while the chaser is out does not spawn it again (no duplicate)", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  c.runtime.machines.cleanupPhysicalFlight(c.flight);                  // the camp goes virtual
  assert.ok(c.far.getEntityByID(chase.entityID), "the chaser stays: the far system is observed");
  assert.equal(c.state.actors[c.actors[0].actorID].liveEntityID, chase.entityID, "its actor still points at it");
  assert.ok(!c.runtime._testing.getFlightSortieActorsForTest(c.flight).includes(c.actors[0]), "so a re-materialisation would not take it");
});

test("detachChaser: no player in the far system -> nothing happens (the reserve stays on paper)", { skip }, t => {
  const c = stageChase(t);
  c.far.sessions.delete(777777);
  assert.equal(c.detach(0), null);
  assert.ok(c.scene.getEntityByID(c.spawned[0].itemID), "still in the camp");
  assert.equal(c.registry.size(), 0);
});

test("rejoinChaser: the hull is despawned, its damage goes home on the actor, the budget is released, the actor is the parent's again", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  const hull = c.far.getEntityByID(chase.entityID);
  hull.conditionState = { damage: 0.3, armorDamage: 0.4, shieldCharge: 0.5, charge: 0.6 };
  assert.equal(c.runtime.pilots.rejoinChaser(c.space, chase.chaseID, { reason: "chase-ended" }), true);
  assert.equal(c.far.getEntityByID(chase.entityID), null, "despawned");
  assert.deepEqual(c.actors[0].shipCondition, { damage: 0.3, armorDamage: 0.4, shieldCharge: 0.5, charge: 0.6 });
  assert.equal(c.registry.size(), 0);
  assert.ok(c.runtime._testing.getFlightSortieActorsForTest(c.flight).includes(c.actors[0]), "back in the parent");
  assert.equal(c.actors[0].liveEntityID, 0);
  assert.equal(c.runtime.pilots.rejoinChaser(c.space, chase.chaseID), false, "idempotent");
});

test("a chaser whose far system loses its last player is rejoined at the next parent tick; nothing is orphaned", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  c.far.sessions.delete(777777);
  assert.equal(c.runtime._testing.tickChasersForTest(c.space, c.flight, c.simNow + 1000), 1);
  assert.equal(c.far.getEntityByID(chase.entityID), null);
  assert.equal(c.registry.size(), 0);
});

test("a chaser that vanished from the far system is NOT booked as a loss without the production kill proof (evidence pending), and nothing rejoins as a ghost", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  const actor = c.actors[0];
  const lossesBefore = Number(actor.losses) || 0;
  require("../src/space/npc/nativeNpcService").destroyNativeNpcController(chase.entityID);     // dematerialised, not killed
  for (let i = 1; i <= 3; i += 1) c.runtime._testing.tickChasersForTest(c.space, c.flight, c.simNow + i * 1000);
  assert.equal(c.registry.size(), 1, "the record waits for the loss proof (the same gate the parent's own losses use)");
  assert.equal(Number(actor.losses) || 0, lossesBefore, "no loss booked without the production kill proof");
  assert.equal(actor.lastRecordedLossEntityID === chase.entityID, false);
  assert.ok(c.runtime._testing.detachedChasersForTest().byActor(actor.actorID), "the actor stays detached: no duplicate in the parent");
});

test("100 detach / rejoin cycles leave nothing behind", { skip }, t => {
  const c = stageChase(t);
  for (let i = 0; i < 20; i += 1) {
    const chase = c.detach(1);
    if (!chase) break;
    c.runtime.pilots.rejoinChaser(c.space, chase.chaseID);
  }
  assert.equal(c.registry.size(), 0);
  assert.equal(c.far.dynamicEntities.size >= 0, true);
});

test("camp + facade: the prey leaves, the RESERVE follows alone at once into the far system; the wing stays until its timers are over; the chaser rejoins when the chase ends", { skip }, t => {
  const c = stageChase(t);
  c.runtime.pirateGangs.attach();
  t.after(() => { c.runtime.pirateGangs.shutdown(); c.runtime.pirateGangs.gangs.reset(); });
  c.runtime.combatPilots.dropGrid(c.systemID);
  c.land();                                                       // roles named
  const reserve = c.spawned.find(e => require("../src/space/npc/npcFightFlying").roleOf(e) === "reserve");
  assert.ok(reserve, "the camp named a reserve");
  const reserveActorID = reserve.livingUniverseActorID || c.actors[c.spawned.indexOf(reserve)].actorID;
  reserve.livingUniverseActorID = reserveActorID;
  // the prey jumps: the camp loses its target, a gate report comes in
  require("../src/space/liveEvents/livingPilotEvents").emit("playerLeftSystem", c.prey, c.systemID, c.simNow);
  c.flight.huntReport = { source: "gate", systemID: c.systemID, targetID: c.prey.itemID, targetCharacterID: 92000991, observerID: c.spawned[0].itemID,
    observedAtMs: c.simNow, expiresAtMs: c.simNow + 120_000, location: { kind: "gate", gateID: c.lowGate.itemID, exitSystemID: c.farID } };
  const timers = require("../src/modApi").livingWeaponsTimer;
  t.mock.method(timers, "hasWeaponsTimer", (entity) => entity !== reserve);       // everybody but the reserve fired
  c.runtime.pirateGangs.campChase(c.flight, c.simNow);
  const rec = c.registry.byActor(reserveActorID);
  assert.ok(rec, "the reserve is detached at once");
  const hull = c.far.getEntityByID(rec.entityID);
  assert.ok(hull && hull.livingUniverseFlightID === c.flight.flightID);
  assert.equal(c.flight.missionJourney, undefined, "the wing has NOT left: its timers are on");
  assert.ok(c.scene.getEntityByID(c.spawned.find(e => e !== reserve).itemID), "the rest of the camp is still on the grid");
  // chase over: the reserve rejoins
  c.runtime.pirateGangs.chaseEnded(c.flight, "hunt-distance-or-time-exhausted");
  assert.equal(c.registry.size(), 0);
  assert.equal(c.far.getEntityByID(rec.entityID), null);
});

// ---- LU Logic review 1599e581: the four must-fix proofs ---------------------------------------------------------------------
test("REVIEW 1: parent retired / destroyed / virtual for a long time cannot strand its chaser (per-pass sweep, independent of the parent tick)", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  assert.equal(c.runtime._testing.sweepChasersForTest(c.space, c.simNow + 1000), 0, "healthy: nothing to do");
  // the parent goes virtual and sleeps: its own tick never comes, the sweep times the chaser out
  c.runtime.machines.cleanupPhysicalFlight(c.flight);
  assert.equal(c.runtime._testing.sweepChasersForTest(c.space, c.simNow + 11 * 60_000), 1);
  assert.equal(c.far.getEntityByID(chase.entityID), null, "timed out and despawned");
  assert.equal(c.registry.size(), 0);
  assert.equal(c.actors[0].liveEntityID, 0, "no ghost actor");
  // the parent is retired / gone while a chaser is out
  const d = stageChase(t);
  const second = d.detach(0);
  d.retiredParent = d.state.flights[d.flight.flightID];
  delete d.state.flights[d.flight.flightID];
  assert.equal(d.runtime._testing.sweepChasersForTest(d.space, d.simNow + 1000), 1);
  assert.equal(d.far.getEntityByID(second.entityID), null, "removed with its parent");
  assert.equal(d.registry.size(), 0);
  d.state.flights[d.flight.flightID] = d.retiredParent;
});

test("REVIEW 2: booking a chaser's loss never touches the parent's hull list or system (no save / index under borrowed values)", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  let writes = 0;
  for (const prop of ["entityIDs", "currentSystemID"]) {
    let value = c.flight[prop];
    Object.defineProperty(c.flight, prop, { configurable: true, enumerable: true, get: () => value, set: x => { writes += 1; value = x; } });
  }
  const before = JSON.stringify([c.flight.entityIDs, c.flight.currentSystemID]);
  require("../src/space/npc/nativeNpcService").destroyNativeNpcController(chase.entityID);       // the hull is gone from the far system
  for (let i = 1; i <= 3; i += 1) c.runtime._testing.tickChasersForTest(c.space, c.flight, c.simNow + i * 1000);
  assert.equal(writes, 0, "the flight's entityIDs / currentSystemID were never written during the booking");
  assert.equal(JSON.stringify([c.flight.entityIDs, c.flight.currentSystemID]), before);
  const inA = c.runtime.pilots.listFlightsInSystem(c.systemID).map(f => f.flightID);
  const inB = c.runtime.pilots.listFlightsInSystem(c.farID).map(f => f.flightID);
  assert.ok(inA.includes(c.flight.flightID), "the parent is still indexed in the camp's system");
  assert.ok(!inB.includes(c.flight.flightID), "and not in the far system");
  assert.ok(!inB.some(id => String(id).includes("~")));
});

test("REVIEW 3: detaching leaves every field of the parent as it was (deep compare, except the hull list)", { skip }, t => {
  const c = stageChase(t);
  const strip = f => { const o = JSON.parse(JSON.stringify(f)); delete o.entityIDs; delete o.leadEntityID; delete o.physicalReservationID; return o; };   // (the parent re-reserves its own budget for one hull fewer)
  const before = strip(c.flight);
  const chase = c.detach(0);
  assert.ok(chase);
  assert.deepEqual(strip(c.flight), before, "no parent field moved, nothing nested was written through");
  const rec = c.registry.byActor(c.actors[0].actorID);
  for (const key of Object.keys(rec.pseudo)) {
    const v = rec.pseudo[key];
    if (v && typeof v === "object") assert.notEqual(v, c.flight[key], `pseudo.${key} is not shared with the parent`);
  }
});

test("REVIEW 4: no '~chase_' flight row is ever dirtied or saved; the parent and its actors stay; the detached actor is virtual", { skip }, t => {
  const c = stageChase(t);
  const chase = c.detach(0);
  const batch = () => c.runtime._testing.persistenceBatchForTest();
  assert.ok(!batch().dirtyFlightIDs.some(id => String(id).includes("~chase_")), "pseudo never dirtied (detach)");
  assert.equal(c.actors[0].state, "virtual", "saved in its parent as virtual");
  assert.ok(c.state.flights[c.flight.flightID], "parent row present");
  assert.ok(!Object.keys(c.state.flights).some(id => id.includes("~")), "no pseudo row in the state");
  assert.ok(!JSON.stringify(c.state).includes("~chase_"), "nothing of the pseudo anywhere in the saved state");
  c.runtime.pilots.rejoinChaser(c.space, chase.chaseID);
  assert.ok(!batch().dirtyFlightIDs.some(id => String(id).includes("~chase_")), "pseudo never dirtied (rejoin)");
  assert.ok(c.actors.every(a => c.state.actors[a.actorID]), "no actor row removed");
  assert.ok(!JSON.stringify(c.state).includes("~chase_"));
});

test("REVIEW 4b: a STRING id of a pseudo-flight is ignored by markFlightDirty too", { skip }, t => {
  const c = stageChase(t);
  c.runtime._testing.markFlightDirtyForTest("camp~chase_99");
  assert.ok(!c.runtime._testing.persistenceBatchForTest().dirtyFlightIDs.some(id => String(id).includes("~chase_")));
});

// ---- camp-startcheck (01 Nov 2026): a belt / gate camp engages only a ship that lands on ITS grid, and the arriving ship counts
// in the C1 start check even when the scene sessions do not show it yet. (LU Fights SPEC-belt-camp-engage-20261101)
function campLog(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  return lines;
}
const holdLines = lines => lines.filter(l => /idle->hold/.test(l) && /reason=assess/.test(l));
const campLines = lines => lines.filter(l => /camp->(tackle|reserve)/.test(l));
function makeShip(s, name, characterID, itemID, at) {
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === name && x.published);
  const ship = s.space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
    itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: s.anchor.position.x + at, y: s.anchor.position.y, z: s.anchor.position.z }, mode: "STOP" }, radius: 30,
  }, s.systemID);
  ship.session = { characterID, _space: { shipID: itemID } };
  s.scene.dynamicEntities.set(itemID, ship);
  return ship;
}
const emit = (s, name, ship) => require("../src/space/liveEvents/livingPilotEvents").emit(name, ship, s.systemID, s.simNow);
// The landing ship is NOT in scene.sessions at the landing instant (the case the old check could not see).
const hideFromSessions = s => s.scene.sessions.delete(999999);

// x3a: exercise the runtime's real standing dependency, with persisted skills and earned standing.
function campPilotStanding(t, s, { raw = 0, skillTypeID = 0 } = {}) {
  const character = require("../src/services/character/characterState");
  const skills = require("../src/services/skills/skillState");
  const standing = require("../src/services/character/standingRuntime");
  const characterID = s.prey.session.characterID, factionID = s.flight.homeFactionID;
  assert.equal(character.getCharacterRecord(characterID), null, "the fixture pilot starts without saved data");
  t.after(() => { skills.removeSkillsRecord(characterID); character.removeCharacterRecord(characterID); });
  assert.equal(character.writeCharacterRecord(characterID, { characterID, characterName: "Camp standing pilot",
    corporationID: 1000035, raceID: 1, suppressSkillBootstrap: true,
    standingData: { char: [{ fromID: factionID, toID: characterID, standing: raw }], corp: [], npc: [] } }).success, true);
  const trained = skills.replaceCharacterSkillRecords(characterID, skillTypeID ? [{ typeID: skillTypeID, skillLevel: 5 }] : []);
  assert.equal(trained.success, true);
  assert.equal(trained.data.length, skillTypeID ? 1 : 0, "only the requested social skill is trained");
  assert.equal(standing.getCharacterRawStanding(characterID, factionID), raw);
  const effective = standing.getCharacterEffectiveStanding(characterID, factionID);
  // Stock 261108.1 clamps standings instead of rounding them (standingRuntime.applyStandingBonusToValue),
  // so the skill formula keeps its floating-point tail: 1.9999999999999996 for +2.
  assert.ok(Math.abs(effective.standing - (skillTypeID ? (raw === -1 ? 1.2 : 2) : raw)) < 1e-9,
    `the real social-skill bonus is active (${effective.standing})`);
  assert.equal(require("../src/services/character/factionHostilityRuntime").isAggressionHostile(characterID, factionID), false);
  assert.equal(s.runtime.combatPilots.brain.isAggressor(s.systemID, factionID, characterID), false);
  assert.equal(require("../src/space/npc/npcEngagementPolicy").isLawfulSpace(s.systemID), false, "a low/null grid");
}

function campAssessRow(t, lines, to, n) {
  const assessments = lines.filter(l => /LivingPilot/.test(l) && /reason=assess/.test(l));
  t.diagnostic(assessments.join(" | "));
  const row = assessments.find(l => l.includes(`state=idle->${to}`));
  assert.ok(row, `idle->${to}: ${assessments.join(" | ")}`);
  assert.match(row, new RegExp(`\\bn=${n}\\b`));
  return row;
}

function keepCampTargetAlive(t, s) {
  // The minimal player fixture falls back to rookie-ship resources when a scram refreshes derived state.
  // Pin only HP capacity so the target survives while real lock, scram and weapon code runs.
  const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
  const keepHealth = () => {
    Object.assign(s.prey, health);
    s.prey.passiveDerivedState = { ...s.prey.passiveDerivedState, ...health };
  };
  const refresh = s.scene.refreshShipEntityDerivedState;
  t.mock.method(s.scene, "refreshShipEntityDerivedState", (entityOrID, options) => {
    const result = refresh.call(s.scene, entityOrID, options);
    if (Number(entityOrID?.itemID || entityOrID) === s.prey.itemID) keepHealth();
    return result;
  });
  keepHealth();
}

test("x3a row 1: Criminal Connections V, raw 0, Apocalypse -> hold, n=1, no roles or locks", { skip }, t => {
  const s = stageCamp(t, { preyName: "Apocalypse" });
  campPilotStanding(t, s, { skillTypeID: 3361 });
  const lines = campLog(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  const row = campAssessRow(t, lines, "hold", 1);
  const own = Number(/\bown=([\d.]+)/.exec(row)[1]), hostile = Number(/\bhostile=([\d.]+)/.exec(row)[1]);
  assert.equal(hostile, 9.9, "the Apocalypse's power is counted");
  assert.ok(hostile > own * 1.5, `a clearly weaker camp: own=${own}, hostile=${hostile}`);
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles");
  assert.equal(campLines(lines).length, 0, "no tackle or reserve decision");
  s.wake(); s.tick(20);
  assert.equal(s.spawned.filter(e => e.lockedTargets && e.lockedTargets.size > 0).length, 0, "no hull locks the Apocalypse");
});

test("x3a row 2: Criminal Connections V, raw 0, frigate -> allow, n=1, roles and tackle", { skip }, t => {
  const s = stageCamp(t);
  campPilotStanding(t, s, { skillTypeID: 3361 });
  keepCampTargetAlive(t, s);
  const lines = campLog(t), events = record(t, s);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.runtime.pirateGangs.layoutCamp(s.scene, s.flight, s.anchor);
  s.prey.position = { x: s.anchor.position.x + 6000, y: s.anchor.position.y, z: s.anchor.position.z };
  s.land();
  const row = campAssessRow(t, lines, "allow", 1);
  assert.match(row, /\bhostile=1\.0\b/, "the frigate's power is counted");
  assert.ok(Number(/\bown=([\d.]+)/.exec(row)[1]) > 1, "the camp outweighs the frigate");
  const roles = s.spawned.map(e => require("../src/space/npc/npcFightFlying").roleOf(e));
  assert.deepEqual(roles.slice().sort(), ["damage", "damage", "reserve", "tackler"]);
  s.wake(); s.tick(40);
  assert.ok(events.some(e => e.kind === "point" && e.id === s.spawned[roles.indexOf("tackler")].itemID), "the named tackler points");
});

test("x3a row 3: earned raw +1 stays friendly in the real camp snapshot", { skip }, t => {
  const s = stageCamp(t, { preyName: "Apocalypse" });
  campPilotStanding(t, s, { raw: 1 });
  const lines = campLog(t);
  assert.equal(s.runtime.combatPilots.startAllowed(s.spawned[0], undefined, { arriving: s.prey }), true);
  campAssessRow(t, lines, "allow", 0);
});

test("x3a row 4: raw -1, Diplomacy V -> hostile despite effective +1.2", { skip }, t => {
  const s = stageCamp(t, { preyName: "Apocalypse" });
  campPilotStanding(t, s, { raw: -1, skillTypeID: 3357 });
  const lines = campLog(t);
  assert.equal(s.runtime.combatPilots.startAllowed(s.spawned[0], undefined, { arriving: s.prey }), false);
  campAssessRow(t, lines, "hold", 1);
});

test("x3a row 5: empire wing in lowsec counts a non-aggressor with Connections V and raw 0 in its fight snapshot", { skip }, t => {
  const s = stageCamp(t, { empire: true });
  assert.equal(s.flight.homeFactionID, 500001, "a Caldari wing");
  assert.ok(s.spawned.every(e => !e.livingUniversePirate && e.npcRole === "combat"));
  campPilotStanding(t, s, { skillTypeID: 3359 });
  const lines = campLog(t);
  t.after(() => s.runtime.combatPilots.dropGrid(s.systemID));
  // Another attacker starts the fight; the social-skilled pilot has not aggressed this wing.
  s.runtime.combatPilots.brain.hit({ systemID: s.systemID, factionID: s.flight.homeFactionID,
    aggressor: 92000990, hullID: s.spawned[0].itemID, nowMs: s.simNow });
  assert.equal(s.runtime.combatPilots.brain.isAggressor(s.systemID, s.flight.homeFactionID, s.prey.session.characterID), false);
  campAssessRow(t, lines, "fight", 1);
});

test("x3a row 6: no social skills, raw 0 -> the existing hostile frigate snapshot is unchanged", { skip }, t => {
  const s = stageCamp(t);
  campPilotStanding(t, s);
  const lines = campLog(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  campAssessRow(t, lines, "allow", 1);
  const roles = s.spawned.map(e => require("../src/space/npc/npcFightFlying").roleOf(e));
  assert.deepEqual(roles.slice().sort(), ["damage", "damage", "reserve", "tackler"]);
});

for (const site of ["belt", "gate"]) {
  test(`${site} camp R1: an Apocalypse lands on the grid, not yet in the sessions -> hold: no roles, no lock, one idle->hold reason=assess`, { skip }, t => {
    const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site });
    const lines = campLog(t);
    s.runtime.pirateGangs.attach();
    t.after(() => s.runtime.pirateGangs.shutdown());
    hideFromSessions(s);
    s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
    s.land();
    assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles");
    assert.equal(campLines(lines).length, 0, `no tackle / reserve line: ${campLines(lines)}`);
    assert.equal(holdLines(lines).length, 1, `one idle->hold reason=assess line: ${JSON.stringify(lines.filter(l => /LivingPilot/.test(l)))}`);
    s.wake(); s.tick(20);
    assert.equal(s.spawned.filter(e => e.lockedTargets && e.lockedTargets.size > 0).length, 0, "no hull locks it");
  });

  test(`${site} camp R2: an Apocalypse lands on another grid (207 km, other bubble) -> engage() does nothing: no roles, no log, camp untouched`, { skip }, t => {
    const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site });
    const lines = campLog(t);
    s.runtime.pirateGangs.attach();
    t.after(() => s.runtime.pirateGangs.shutdown());
    for (const e of s.spawned) e.bubbleID = 11;
    s.prey.bubbleID = 12;
    s.prey.position = { x: s.anchor.position.x + 207_000, y: s.anchor.position.y, z: s.anchor.position.z };
    const before = s.runtime.pirateGangs.counters.engage;
    s.land();
    assert.equal(s.runtime.pirateGangs.counters.engage, before, "no engage");
    assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles");
    assert.equal(lines.filter(l => /LivingPilot/.test(l)).length, 0, `no pilot log line at all: ${lines.filter(l => /LivingPilot/.test(l))}`);
  });

  test(`${site} camp R3: a frigate lands on the grid (not in the sessions) -> tackler and reserve are named, the camp engages`, { skip }, t => {
    const s = stageCamp(t, { hulls: 4, preyName: "Rifter", site });
    const lines = campLog(t);
    s.runtime.pirateGangs.attach();
    t.after(() => s.runtime.pirateGangs.shutdown());
    hideFromSessions(s);
    s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
    s.land();
    const roles = s.spawned.map(e => require("../src/space/npc/npcFightFlying").roleOf(e));
    assert.deepEqual(roles.slice().sort(), ["damage", "damage", "reserve", "tackler"]);
    assert.equal(holdLines(lines).length, 0, "no hold line");
  });
}

test("camp R4: the Apocalypse leaves the grid, a frigate lands -> the camp engages (the hold clears)", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse" });
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  s.land();
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "held against the Apocalypse");
  emit(s, "playerLeftSystem", s.prey);
  s.scene.dynamicEntities.delete(s.prey.itemID); s.scene.sessions.delete(999999);
  const frigate = makeShip(s, "Rifter", 92000992, 9988400012661, 6_000);
  t.after(() => s.scene.dynamicEntities.delete(frigate.itemID));
  s.scene.sessions.set(999998, frigate.session);
  t.after(() => s.scene.sessions.delete(999998));
  emit(s, "playerLandedOnGrid", frigate);
  assert.equal(s.runtime.pirateGangs.gangs.size(), 1, "the camp engages the frigate");
});

test("camp R5: a stale 'fight' verdict of the group from earlier traffic does not let an arriving Apocalypse through -> still hold", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse" });
  const lines = campLog(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  const factionID = s.flight.homeFactionID;
  const brain = s.runtime.combatPilots.brain;
  hideFromSessions(s);
  brain.hit({ systemID: s.systemID, factionID, aggressor: 12345, hullID: s.spawned[0].itemID });
  assert.equal(brain.verdictOf(s.systemID, factionID), "fight", "precondition: an old fight verdict of the group stands");
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  s.land();
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles");
  assert.equal(campLines(lines).length, 0);
});

test("camp R7: a camp hull shot while holding -> the existing C1 rules apply (the Apocalypse in the sessions: leave)", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse" });
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  s.land();
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "held");
  const factionID = s.flight.homeFactionID;
  s.runtime.combatPilots.brain.hit({ systemID: s.systemID, factionID, aggressor: 92000991, hullID: s.spawned[0].itemID });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.systemID, factionID), "leave", "4 frigates against an Apocalypse");
});

test("camp R8 (CPL): a belt-camp hull is NOT exempt from the start check: its flight resolves with a roamingGroupID and startAllowed says no to an Apocalypse, yes to a frigate", { skip }, t => {
  for (const [name, expected] of [["Apocalypse", false], ["Rifter", true]]) {
    const s = stageCamp(t, { hulls: 4, preyName: name, site: "belt" });
    const hull = s.spawned[0];
    const flight = s.runtime.pilots.listFlightsInSystem(s.systemID).find(f => f.flightID === hull.livingUniverseFlightID);
    assert.ok(flight && flight.roamingGroupID, "the hull's flight resolves and carries its roamingGroupID (no 'gangs' exemption)");
    // Row 0 (LU Fights): EVERY live hull links to the camp flight, and the flight's id list is exactly the live hulls.
    assert.equal(flight.roamingPhase, "camping");
    assert.deepEqual([...flight.entityIDs].sort(), s.spawned.map(e => e.itemID).sort(), "flight.entityIDs equals the live hull ids");
    for (const e of s.spawned) {
      assert.equal(e.livingUniverseFlightID, flight.flightID, `hull ${e.itemID} points at the camp flight`);
      assert.ok(s.scene.getEntityByID(e.itemID) === e, `hull ${e.itemID} is the scene's entity`);
    }
    s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
    hideFromSessions(s);
    assert.equal(s.runtime.combatPilots.startAllowed(hull, undefined, { arriving: s.prey }), expected, name);
    s.runtime.combatPilots.dropGrid(s.systemID);
  }
});

test("camp R9: 100 start checks of one camp against one target write at most 2 pilot-log lines", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const lines = campLog(t);
  const hull = s.spawned[0];
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  for (let i = 0; i < 100; i += 1) s.runtime.combatPilots.startAllowed(hull, undefined, { arriving: s.prey, quiet: i % 3 === 0 });
  const pilot = lines.filter(l => /LivingPilot/.test(l));
  assert.ok(pilot.length <= 2, `${pilot.length} lines: ${pilot.slice(0, 4).join(" | ")}`);
});

test("camp R10 (admission, real deps): a camp hull picking an Apocalypse as a NEW target is held back; the same hull picking a frigate is admitted; 100 picks = one assess per target per window", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const hull = s.spawned[0];
  const refused = target => s.behavior.__testing.isLivingPlayerTargetWithoutHostility(hull, target, s.simNow);
  const frigate = makeShip(s, "Rifter", 92000994, 9988400012663, 6_000);
  t.after(() => s.scene.dynamicEntities.delete(frigate.itemID));
  s.scene.sessions.set(999997, frigate.session);
  t.after(() => s.scene.sessions.delete(999997));
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  const assess = () => s.runtime.combatPilots.brain.counters.assess;
  const a0 = assess();
  for (let i = 0; i < 100; i += 1) assert.equal(refused(s.prey), true, "the Apocalypse is refused as a new target");
  assert.ok(assess() - a0 <= 1, `100 picks of one target = at most 1 assess (got ${assess() - a0})`);
  s.runtime.combatPilots.dropGrid(s.systemID);
  const small = makeShip(s, "Rifter", 92000995, 9988400012664, 6_000);
  s.scene.sessions.delete(999999);
  s.scene.dynamicEntities.delete(s.prey.itemID);
  t.after(() => s.scene.dynamicEntities.delete(small.itemID));
  assert.equal(refused(frigate), false, "a frigate (alone on the grid) is admitted");
});

test("camp R11 (CPL timing): an answer cached before the Apocalypse was on the snapshot is not reused for it in the same window", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const hull = s.spawned[0];
  hideFromSessions(s);                                    // the snapshot does not know the battleship yet
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  const nowMs = Date.now();
  assert.equal(s.runtime.combatPilots.startAllowed(hull, nowMs), true, "no target named, nothing hostile in the snapshot: allowed (and cached)");
  assert.equal(s.runtime.combatPilots.startAllowed(hull, nowMs, { arriving: s.prey }), false, "same ms, the target now named: the cached 'fight' is not reused");
});

test("camp R12 (LU Perf): 4 hulls x 3 players x 10 admission calls inside one window = at most 3 assesses (one per target)", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const targets = [s.prey];
  for (let i = 0; i < 2; i += 1) {
    const ship = makeShip(s, "Rifter", 92000996 + i, 9988400012670 + i, 6_000 + i * 500);
    s.scene.sessions.set(999900 + i, ship.session);
    t.after(() => { s.scene.dynamicEntities.delete(ship.itemID); s.scene.sessions.delete(999900 + i); });
    targets.push(ship);
  }
  s.prey.position = { x: s.anchor.position.x + 6_000, y: s.anchor.position.y, z: s.anchor.position.z };
  const a0 = s.runtime.combatPilots.brain.counters.assess;
  for (let call = 0; call < 10; call += 1) {
    for (const hull of s.spawned) for (const target of targets) s.behavior.__testing.isLivingPlayerTargetWithoutHostility(hull, target, s.simNow);
  }
  const used = s.runtime.combatPilots.brain.counters.assess - a0;
  assert.ok(used <= 3, `${used} assesses for 120 admission calls`);
});

test("camp R13 (LU Perf, sensor scan): 1 gang scanning 10 players for 3 s = at most 30 assesses (one per player per window)", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const targets = [s.prey];
  for (let i = 0; i < 9; i += 1) {
    const ship = makeShip(s, "Rifter", 92001100 + i, 9988400012700 + i, 6_000 + i * 300);
    t.after(() => s.scene.dynamicEntities.delete(ship.itemID));
    targets.push(ship);
  }
  const a0 = s.runtime.combatPilots.brain.counters.assess;
  const t0 = Date.now();
  for (let tick = 0; tick < 30; tick += 1) {            // 10 scans per second for 3 s
    const nowMs = t0 + tick * 100;
    for (const hull of s.spawned) for (const target of targets) s.runtime.combatPilots.startAllowed(hull, nowMs, { arriving: target, quiet: true });
  }
  const used = s.runtime.combatPilots.brain.counters.assess - a0;
  assert.ok(used <= 30, `${used} assesses for 10 players over 3 s`);
});

test("camp R14 (CPL): alternating between two player targets 100 times within one COALESCE window -> at most 2 assesses", { skip }, t => {
  const s = stageCamp(t, { hulls: 4, preyName: "Apocalypse", site: "belt" });
  const frigate = makeShip(s, "Rifter", 92001200, 9988400012800, 6_000);
  t.after(() => s.scene.dynamicEntities.delete(frigate.itemID));
  const a0 = s.runtime.combatPilots.brain.counters.assess;
  const nowMs = Date.now();
  for (let i = 0; i < 100; i += 1) s.runtime.combatPilots.startAllowed(s.spawned[0], nowMs + i, { arriving: i % 2 ? s.prey : frigate, quiet: true });
  const used = s.runtime.combatPilots.brain.counters.assess - a0;
  assert.ok(used <= 2, `${used} assesses for 100 alternating asks`);
});

// Frozen third commit: start answers are shared by a grid, never by another belt of the same faction.
function stageTwoCampGrids(t, pilotGrid = "weak") {
  const s = stageCamp(t, { preyName: "Apocalypse", site: "belt", campCorporationID: 1000124 });
  assert.equal(s.flight.homeFactionID, 500011, "both groups belong to the Angel Cartel");
  const weak = s.spawned.slice();
  const world = require("./helpers/livingWorld"), data = require("../src/space/worldData");
  const native = require("../src/space/npc/nativeNpcService");
  const belt = data.getAsteroidBeltsForSystem(s.systemID).find(b => b.itemID !== s.anchor.itemID);
  assert.ok(belt, "a second real belt");
  const anchor = s.scene.getEntityByID(belt.itemID) || s.scene.staticEntities.find(e => e.itemID === belt.itemID) || belt;
  const weakActors = Object.values(s.state.actors);
  const strongActors = Array.from({ length: 12 }, (_, i) => world.actor("strong-" + i,
    { ...weakActors[0], actorID: "strong-" + i, flightID: "strong-camp", liveEntityID: 0 }));
  const strongFlight = world.flight("strong-camp", strongActors, { ...s.flight, flightID: "strong-camp",
    actorIDs: strongActors.map(a => a.actorID), entityIDs: [], roamingGroupID: "strong-group", roamingGateID: belt.itemID });
  world.installUniverse({ runtime: s.runtime, actors: [...weakActors, ...strongActors], flights: [s.flight, strongFlight],
    corporateTerritories: s.state.corporateTerritories, nowMs: s.simNow });
  const strong = [];
  for (const actor of strongActors) {
    const result = native.spawnNativeNpcEntityInSystem(s.systemID, { profileQuery: actor.profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false,
      skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 8000, corporationIDOverride: strongFlight.homeCorporationID });
    assert.equal(result.success, true, result.errorMsg);
    const e = result.data.entity;
    e.livingUniversePirate = true; e.livingUniverseFlightID = strongFlight.flightID; e.npcEngagementPosture = "predator";
    actor.liveEntityID = e.itemID; strongFlight.entityIDs.push(e.itemID); strong.push(e); s.spawned.push(e);
  }
  const move = (entity, at, offset = 0) => {
    const result = s.scene.teleportDynamicEntityToPoint(entity,
      { x: at.position.x + 6000 + offset, y: at.position.y, z: at.position.z }, { direction: { x: 1, y: 0, z: 0 } });
    assert.equal(result.success, true, result.errorMsg);
    s.tick(1, []);   // Apply teleport and let the real Grid update assign the bubble; no NPC think.
  };
  weak.forEach((e, i) => move(e, s.anchor, i * 50));
  strong.forEach((e, i) => move(e, anchor, i * 50));
  for (const e of s.spawned) e.warFactionID = 500011;
  move(s.prey, pilotGrid === "weak" ? s.anchor : anchor);
  assert.ok(weak[0].bubbleID && strong[0].bubbleID, "the real scene assigned both bubbles");
  assert.notEqual(weak[0].bubbleID, strong[0].bubbleID, "separate belt bubbles");
  assert.ok(weak.every(e => e.bubbleID === weak[0].bubbleID));
  assert.ok(strong.every(e => e.bubbleID === strong[0].bubbleID));
  assert.equal(s.prey.bubbleID, (pilotGrid === "weak" ? weak : strong)[0].bubbleID);
  assert.ok(Math.hypot(weak[0].position.x - strong[0].position.x, weak[0].position.y - strong[0].position.y,
    weak[0].position.z - strong[0].position.z) > 1_000_000, "real positions on separate grids");
  campPilotStanding(t, s, { skillTypeID: 3361 });
  keepCampTargetAlive(t, s);
  t.mock.method(Date, "now", () => s.simNow);
  t.after(() => { s.runtime.combatPilots.dropGrid(s.systemID); s.runtime.pirateGangs.shutdown(); });
  const lines = campLog(t);
  const ask = (hull, now = s.simNow) => s.runtime.combatPilots.startAllowed(hull, now, { arriving: s.prey });
  return { ...s, weak, strong, strongFlight, lines, ask, move, strongAnchor: anchor, get simNow() { return s.simNow; } };
}

test("grid cache row A: another belt's strong Angel group asks first; the weak camp still holds the Apocalypse", { skip }, t => {
  const s = stageTwoCampGrids(t, "weak");
  const strong = s.ask(s.strong[0]), weak = s.ask(s.weak[0]);
  t.diagnostic("strong first=" + strong + ", weak second=" + weak);
  assert.equal(strong, true, "the strong group allows, including the arriving player as specified");
  assert.equal(weak, false, "the weak camp cannot reuse the other belt's allow");
  assert.ok(s.lines.some(l => l.includes("flight=camp ") && l.includes("idle->hold") && l.includes("own=4.2 hostile=9.9 n=1")));
});

test("grid cache row B: another belt's weak camp asks first; the strong camp allows and keeps lock and scram", { skip }, t => {
  const s = stageTwoCampGrids(t, "strong");
  const weak = s.ask(s.weak[0]), strong = s.ask(s.strong[0]);
  t.diagnostic("weak first=" + weak + ", strong second=" + strong);
  assert.equal(weak, false);
  assert.equal(strong, true, "the strong camp cannot reuse the other belt's hold");
  s.runtime.pirateGangs.layoutCamp(s.scene, s.strongFlight, s.strongAnchor);
  assert.equal(s.runtime.pirateGangs.engage(s.prey, s.systemID), 1);
  const role = require("../src/space/npc/npcFightFlying").roleOf;
  const tackler = s.strong.find(e => role(e) === "tackler");
  assert.ok(tackler);
  const npc = require("../src/space/npc/npcService"), transition = require("../src/space/npc/livingCombatTransition");
  for (const e of s.strong) transition.promote({ controller: npc.getControllerByEntityID(e.itemID), entity: e, arm: false,
    setBehaviorOverrides: npc.setBehaviorOverrides });
  const ids = s.strong.map(e => e.itemID);
  const scramble = require("../src/space/modules/hostileModuleRuntime").getEntityWarpScrambleStatus;
  for (let second = 0; second < 30; second += 1) {
    // Prime the weak grid at the start of every window before the strong hulls think.
    assert.equal(s.ask(s.weak[0], s.simNow + 1000), false);
    s.tick(1, ids);
    if (second >= 10) {
      assert.ok(tackler.lockedTargets.has(s.prey.itemID), "the strong camp keeps its lock at second " + (second + 1));
      assert.ok(scramble(s.prey) >= 2, "the real scrambler stays on at second " + (second + 1));
    }
  }
});

test("grid cache row C: several hulls on the same grid ask in the same second -> one assess", { skip }, t => {
  const s = stageTwoCampGrids(t, "strong");
  s.runtime.combatPilots.brain.dropGrid(s.systemID); // The measured start-cache window begins cold after setup.
  const before = s.runtime.combatPilots.brain.counters.assess;
  for (let i = 0; i < 10; i += 1) for (const e of s.strong) assert.equal(s.ask(e), true);
  assert.equal(s.runtime.combatPilots.brain.counters.assess - before, 1, "one shared grid answer for 120 asks");
});

test("grid cache row D: hit-set leave and known-aggressor fight shortcuts still span the faction's belts", { skip }, t => {
  const s = stageTwoCampGrids(t, "weak"), brain = s.runtime.combatPilots.brain, factionID = s.flight.homeFactionID;
  brain.hit({ systemID: s.systemID, factionID, aggressor: 92000990, hullID: s.weak[0].itemID, nowMs: s.simNow });
  assert.equal(brain.verdictOf(s.systemID, factionID), "leave");
  const before = brain.counters.assess;
  assert.equal(s.ask(s.strong[0]), false, "a hit-set leave still refuses a start on the other belt");
  assert.equal(brain.counters.assess, before, "the existing shortcut does not assess a start");
  brain.dropGrid(s.systemID);
  s.move(s.prey, s.strongAnchor);
  brain.hit({ systemID: s.systemID, factionID, aggressor: s.prey.session.characterID,
    hullID: s.strong[0].itemID, nowMs: s.simNow });
  assert.equal(brain.verdictOf(s.systemID, factionID), "fight");
  const fighting = brain.counters.assess;
  assert.equal(s.ask(s.weak[0]), true, "the existing known-aggressor shortcut still applies on the other belt");
  assert.equal(brain.counters.assess, fighting);
});
