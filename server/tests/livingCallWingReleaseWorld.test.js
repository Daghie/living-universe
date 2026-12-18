"use strict";
// #378 (b21.x bug hunt, Gridcheck fight A, 08 Nov 2026): a help-call wing that kills its attacker's ship (only the pod is left;
// LU never shoots a pod) idled 43-48 s before its journey took it home. The call ended at the kill (event=end reason=destroyed),
// but the journey's combat pin held the wing for the 60 s aggression grace of the hull's last hit (C1 promote stamps it).
// Owner (b21.y): release the call wing promptly after the kill. Setup of livingArmedWingTravelWorld: a real help call, a real
// spawn group jumping in, the attacker in a real player ship, the real hostility pass and the real NPC loop at server cadence.
// The attacker's hits on the wing go through the engine's own hook (npcService.noteNpcIncomingAggression); the ship loss is the
// session's ship turning into a capsule, which the call's own attacker watch reads (as live: no player event is needed).
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { isEntityInActiveWarp: inActiveWarp } = require("../src/space/destiny/simulation/warpPhase");

let clockBase = 1_830_000_000_000;   // scenes never run backwards: every setup starts later than the last
const OTHER = 92000993;              // a second player who is not in the call

function setup(t, { wingSize = 4, profileName = "jita_police_standard_caracal_v1", preyName = "Confessor" } = {}) {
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
  const NOW = (clockBase += 3_600_000), UTOPIA = 30001045, LITOM = 30001048, HOME = 30001047;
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
  const station = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
  const trade = { routeID: "archangels-utopia-litom", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0]?.itemID || BERTH, data.getStationsForSystem(LITOM)[0]?.itemID || BERTH],
    edges: edges([UTOPIA, LITOM]) };
  const patrolSystems = [HOME, UTOPIA, HOME];
  const patrol = { routeID: "lowsec_patrol_60012781_test", kind: "network", systemIDs: patrolSystems,
    endpointStationIDs: [BERTH, BERTH], territorialPatrol: true, edges: edges(patrolSystems) };
  function actor(id, name, corporationID, flightID, extra = {}) {
    const profileID = catalog.getLivingProfileID(name), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID, profileID, shipTypeID: profile.shipTypeID, corporationID,
      factionID: ANGELS, homeStationID: corporationID === ARCHANGELS ? station.stationID || station.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", ARCHANGELS, "client");
  const guardActors = Array.from({ length: wingSize }, (_, i) => actor(`guard-${i}`, profileName, POLICE, "guard",
    { role: "police", currentSystemID: HOME }));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: ARCHANGELS, homeFactionID: ANGELS, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: station.solarSystemID, currentSystemID: LITOM, currentNodeIndex: 1, direction: 1,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 600_000 });
  const guard = world.flight("guard", guardActors, { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME, homeFactionID: ANGELS,
    currentSystemID: HOME, currentNodeIndex: 0, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: NOW + 20_000, entityIDs: [],
    spawnGroupID: npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
      g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
      g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === wingSize)?.spawnGroupID });
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guardActors], flights: [client, guard],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, ARCHANGELS].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === ARCHANGELS ? clientActor.homeStationID : BERTH,
          systemID: corporationID === ARCHANGELS ? station.solarSystemID : HOME,
          operatingSystemIDs: [...new Set([...patrolSystems, UTOPIA, LITOM])] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, wingSize + 1);
  const scene = space.ensureScene(UTOPIA);
  scene.broadcastAddBalls = () => {};
  const spot = { x: gate.position.x + 10_000, y: gate.position.y, z: gate.position.z };
  const shipType = name => types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === name && x.published);
  const ship = (characterID, itemID, name, position, radius = 50) => {
    const type = shipType(name) || types.resolveItemByTypeID(name);
    const entity = space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
      itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
      spaceState: { position: { ...position }, mode: "STOP" }, radius }, UTOPIA);
    entity.session = { characterID };
    scene.dynamicEntities.set(itemID, entity);
    return entity;
  };
  const prey = ship(OWNER, 9988400022653, preyName, spot);
  const session = { characterID: OWNER, socket: { destroyed: false }, _space: { shipID: prey.itemID, systemID: UTOPIA } };
  scene.sessions.set(999998, session);   // the scene reads his current ship through his session, as live
  sessions.register(session);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const extra = [];
  t.after(() => {
    runtime.machines.cleanupPhysicalFlight(guard);
    for (const id of [prey.itemID, ...extra]) scene.dynamicEntities.delete(id);
    scene.sessions.clear(); hostility._reset(); sessions.unregister(session);
    for (const s of f.sessions) sessions.unregister(s);
    runtime.protection.callManager.reset();
    runtime.combatPilots.dropGrid(UTOPIA);
  });
  const f = { runtime, space, scene, state, guard, prey, gate, hostility, spot, UTOPIA, ANGELS, OWNER, lines, session, ship, extra,
    sessions: [], clock: { get now() { return simNow; }, set now(v) { simNow = v; } }, manager: runtime.protection.callManager };
  f.hit = () => {
    clientActor.liveEntityID = 8101;
    const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: UTOPIA, livingUniverseFlightID: "client",
      livingUniverseActorID: "hauler", warFactionID: ANGELS, position: { ...spot } };
    return runtime.protection.reportHit(target, prey, simNow, { playerCharacterID: OWNER });
  };
  // A second player on the grid (not in the call), with a session of his own.
  f.other = () => {
    const entity = ship(OTHER, 9988400022700, preyName, { ...spot, z: spot.z + 3000 });
    extra.push(entity.itemID);
    const s = { characterID: OTHER, socket: { destroyed: false }, _space: { shipID: entity.itemID, systemID: UTOPIA } };
    scene.sessions.set(999997, s);
    sessions.register(s); f.sessions.push(s);
    return entity;
  };
  // The attacker loses his ship: it leaves the scene and his session flies a capsule where it was.
  // reship: he is in another (non-capsule) ship on the same grid at once instead (CRITERIA O1-b).
  f.kill = ({ reship = false } = {}) => {
    const capsule = reship ? ship(OWNER, prey.itemID + 1, preyName, prey.position) : ship(OWNER, prey.itemID + 1, 670, prey.position, 2);
    extra.push(capsule.itemID);
    assert.equal(capsule.groupID === 29, !reship, reship ? "precondition: a new ship, not a pod" : "precondition: a Capsule");
    capsule.session = session;
    scene.dynamicEntities.delete(prey.itemID);
    session._space.shipID = capsule.itemID;
    return capsule;
  };
  return f;
}

const npc = require("../src/space/npc");
const npcService = require("../src/space/npc/npcService");
const hullsOf = f => (f.guard.entityIDs || []).map(id => f.scene.getEntityByID(id)).filter(Boolean);
const hasWarpOrder = (f, h) => Boolean(h) && (f.scene.hasQueuedWarpOrder(h) || h.mode === "WARP" || Boolean(h.sessionlessWarpIngress) || inActiveWarp(h));
const arrivedHere = g => g.missionJourney?.status === "arrived" && g.materialized === true;

// Server cadence: scene + NPC loop every 250 ms; hostility pass (the attacker keeps his faction timer, as live), the call clock and
// the flight's own tick (only when due) every second.
function advance(f, seconds, each) {
  for (let i = 0; i < seconds; i++) {
    for (let q = 0; q < 4; q++) {
      const now = f.clock.now + 250;
      f.clock.now = now;
      f.scene.tick(now);
      npc.tickScene(f.scene, now);
      f.scene.processStargateJumpCloakExpirations(now);
    }
    f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
    f.runtime.machines.syncHostilityPostures(f.space, f.clock.now);
    f.runtime.protection.tick(f.clock.now);
    if (f.guard.missionJourney && f.clock.now >= f.guard.nextTransitionAtMs) f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
    if (each && each(i) === true) return true;
  }
  return false;
}

// The call wing arrives, locks its attacker and is shot by him for a while (the engine's hit hook), as wing 0991 in fight A.
function wingInFight(t, options) {
  const f = setup(t, options);
  f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
  f.hit();
  const call = f.manager.list()[0];
  assert.ok(call && call.wings.has("guard"), "precondition: the call sent the wing");
  advance(f, 240, () => arrivedHere(f.guard));
  assert.ok(arrivedHere(f.guard), `precondition: the wing arrived on its attacker (${f.guard.phase} ${f.guard.lastError})`);
  const keepAlive = () => { f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 }; };
  advance(f, 20, () => { keepAlive(); return hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)); });
  assert.ok(hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)), "precondition: the wing locked him");
  // He shoots back at a wing hull every 2 s for 10 s.
  const shot = hullsOf(f)[0];
  advance(f, 10, i => { keepAlive(); if (i % 2 === 0) assert.equal(npcService.noteNpcIncomingAggression(shot, f.prey, f.clock.now).success, true); });
  assert.ok(hullsOf(f).some(h => Number(npc.getControllerByEntityID(h.itemID)?.lastAggressedAtMs) > 0), "precondition: the hulls are in the fight");
  assert.equal(f.manager.inspect().live, 1, "precondition: the call is live");
  return { f, call, shot, keepAlive };
}

// Seconds from the kill until the call wing's journey sends a hull on a warp (its way home), within `limit` s.
function secondsToLeave(f, limit, each) {
  const killedAt = f.clock.now;
  let left = null;
  advance(f, limit, i => {
    if (each) each(i);
    if (hullsOf(f).some(h => hasWarpOrder(f, h))) { left = (f.clock.now - killedAt) / 1000; return true; }
    return false;
  });
  return left;
}

function evidence(label, f, call, left) {
  const hulls = hullsOf(f).map(h => {
    const c = npc.getControllerByEntityID(h.itemID);
    return { id: h.itemID, kind: c?.runtimeKind, c1Fight: h.c1Fight === true, lastAggressedAgoMs: c?.lastAggressedAtMs ? f.clock.now - c.lastAggressedAtMs : null,
      locks: h.lockedTargets instanceof Map ? [...h.lockedTargets.keys()] : [], mode: h.mode };
  });
  console.log(`378_EVIDENCE ${label}`, JSON.stringify({ endReason: call.endReason, left, phase: f.guard.phase,
    journey: f.guard.missionJourney && { status: f.guard.missionJourney.status, ownerID: f.guard.missionJourney.ownerID },
    pin: f.guard.lastTransitionReason, hulls,
    lines: f.lines.filter(l => /\[LivingCall\].*event=end|flight=guard .*(fight->released|sender=mission)/.test(l)).slice(-8) }));
}

test("#378: the call wing kills its attacker's ship, his pod stays on the grid: the wing ends the call and warps home within 10 s", { skip }, t => {
  const { f, call } = wingInFight(t);
  const capsule = f.kill();
  const killedAt = f.clock.now;
  // TO ruling 02:01 : (1) leave ORDER <= 10 s, (2) ACTIVE WARP of every hull <= 15 s, both from the ship loss.
  const hullIDs = hullsOf(f).map(h => h.itemID);
  const warpS = new Map();
  const noteWarps = () => { for (const h of hullsOf(f)) if (!warpS.has(h.itemID) && inActiveWarp(h)) warpS.set(h.itemID, (f.clock.now - killedAt) / 1000); };
  const left = secondsToLeave(f, 75, noteWarps);
  evidence("pod-stays", f, call, left);
  assert.equal(call.endReason, "destroyed", "the call ended on the ship loss");
  assert.ok(f.scene.getEntityByID(capsule.itemID), "precondition: the pod is still on the grid");
  assert.ok(left !== null, "the wing left at all");
  assert.ok(left <= 10, `the wing left ${left} s after the kill (owner: promptly; was ~45-60 s)`);
  assert.ok(hullsOf(f).every(h => !(h.lockedTargets instanceof Map && h.lockedTargets.has(capsule.itemID))), "nobody locks the pod");
  // CPL (c): the C1 group record is kept, and still nothing fights after the release: 0 new locks / attack orders for 30 s.
  const fights = [];
  advance(f, 30, () => {
    noteWarps();
    for (const h of hullsOf(f)) {
      const order = npc.getControllerByEntityID(h.itemID)?.manualOrder;
      const locks = h.lockedTargets instanceof Map ? h.lockedTargets.size : 0;
      if (locks || order?.type === "attack") fights.push({ t: f.clock.now, id: h.itemID, locks, order: order?.type });
    }
  });
  const warps = Object.fromEntries(hullIDs.map(id => [id, warpS.has(id) ? warpS.get(id) : null]));
  console.log("378_EVIDENCE pod-stays-30s", JSON.stringify({ orderS: left, warpS: warps, fights: fights.slice(0, 8), n: fights.length, phase: f.guard.phase }));
  for (const id of hullIDs) assert.ok(warps[id] !== null && warps[id] <= 15, `hull ${id} in active warp ${warps[id]} s after the kill (bound 15 s)`);
  assert.deepEqual(fights, [], "no lock or attack order on any wing hull in the 30 s after it left");
});

test("#378: the call wing kills its attacker's ship and his pod warps off the grid: the wing warps home within 10 s", { skip }, t => {
  const { f, call } = wingInFight(t);
  const capsule = f.kill();
  const left = secondsToLeave(f, 75, i => { if (i === 1) f.scene.dynamicEntities.delete(capsule.itemID); });
  evidence("pod-gone", f, call, left);
  assert.equal(call.endReason, "destroyed");
  assert.ok(left !== null && left <= 10, `the wing left ${left} s after the kill (was ~45-60 s)`);
});

test("#378 guard: a wing hull another player (not in the call) is still shooting stays in that fight after the kill", { skip }, t => {
  const { f, call, shot, keepAlive } = wingInFight(t);
  const other = f.other();
  f.hostility.markHostile(OTHER, f.ANGELS, f.clock.now);
  assert.equal(npcService.noteNpcIncomingAggression(shot, other, f.clock.now).success, true);
  f.kill();
  advance(f, 3, () => { keepAlive(); other.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 }; });
  evidence("other-attacker", f, call, null);
  assert.equal(call.endReason, "destroyed", "the call on the dead ship ended");
  const controller = npc.getControllerByEntityID(shot.itemID);
  assert.ok(Number(controller?.lastAggressedAtMs) > 0, "the hull the other player shoots keeps its aggression");
  assert.equal(controller?.runtimeKind, "nativeCombat", "and is not released (still awake for that fight)");
});

test("#378 O1-b: the attacker is in another (non-pod) ship on the grid at once: the wing is not released early", { skip }, t => {
  const { f, call, keepAlive } = wingInFight(t);
  const ship2 = f.kill({ reship: true });
  const left = secondsToLeave(f, 10, () => { keepAlive(); ship2.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 }; });
  evidence("reship", f, call, left);
  assert.equal(call.endReason, "destroyed", "the call (on his old ship) ended as before");
  assert.ok(hullsOf(f).some(h => Number(npc.getControllerByEntityID(h.itemID)?.lastAggressedAtMs) > 0), "the hulls keep their fight: no release while his new ship is on the grid");
  assert.equal(left, null, "and the wing does not leave inside 10 s");
});
