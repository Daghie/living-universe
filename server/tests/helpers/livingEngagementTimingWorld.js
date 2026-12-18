"use strict";

// Real stock-issued LU controllers, adopted through the production materializer.
// Only the clock and observation are test-owned; targeting, module cycles,
// damage and the ordinary drone sweep remain the engine's implementations.
const assert = require("node:assert/strict");
let trace = null;
const cycles = require("../../src/space/runtime/weaponCycle");
const executeTurretCycle = cycles.executeTurretCycle;
cycles.executeTurretCycle = function (...args) {
  const result = executeTurretCycle.apply(this, args);
  const [, entity, effect, atMs] = args;
  if (trace && trace.hullIDs.has(entity.itemID) && result.success && result.data?.shotResult) {
    trace.cycles.push({ hullID: entity.itemID, moduleID: effect.moduleID, atMs });
    const damage = result.data && result.data.damageResult;
    const applied = require("../../src/space/runtime/combatDamageMessages").getAppliedDamageAmount(damage);
    if (applied > 0 && result.data.shotResult?.hit) {
      trace.damage.push({ hullID: entity.itemID, atMs, applied });
    }
  }
  return result;
};

const space = require("../../src/space/runtime");
const npc = require("../../src/space/npc/npcService");
const loop = require("../../src/space/npc/npcBehaviorLoop");
const npcData = require("../../src/space/npc/npcData");
const catalog = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
const { createLivingUniverseRuntime } = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
const drones = require("../../src/services/drone/droneRuntime");
const world = require("./livingWorld");
const { itemTypeIDByName } = require("../../src/space/npc/governance/doctrineAuthoring");

let clockBase = 1_800_000_000_000;
function setup(t, { count = 5, episode = "opening", controlledRange = false, natural = false, incoming = true, ordered = controlledRange, targetHullName = "Raven", extraPopulation = null, anchorSurfaceMeters = 100_000, profileName =
  "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1" } = {}) {
  const clock = { now: clockBase += 3_600_000 };
  t.mock.method(Date, "now", () => clock.now);
  require("../../src/common/random").setRandomSeed("b21-timing-controlled-hits");
  const systemID = 30001045;
  const scene = space.ensureScene(systemID);
  t.mock.method(scene, "getCurrentSimTimeMs", () => clock.now);
  t.mock.method(scene, "broadcastAddBalls", () => {});
  // The engine's real incoming-hit hook addresses the default LU runtime.
  // The controlled fight must install its actors there so C4 receives the same
  // genuine hit events as a live wing, instead of waiting on an unrelated runtime.
  const universe = controlledRange
    ? require("../../src/space/npc/ambientTraffic/livingUniverseRuntime").getDefaultLivingUniverseRuntime()
    : createLivingUniverseRuntime({ spaceRuntime: space });
  const profileID = catalog.getLivingProfileID(profileName);
  const profile = npcData.getNpcProfile(profileID);
  assert.ok(profile, profileName);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const flightID = "timing-" + episode;
  const actors = Array.from({ length: count }, (_, i) => world.actor(flightID + "-" + i, {
    ...governance, profileID, doctrineID: profileName, shipTypeID: profile.shipTypeID,
    role: "police", flightID, corporationID: 1000133, factionID: 500011,
    currentSystemID: systemID, homeStationID: 60012781,
  }));
  const group = npcData.listNpcSpawnGroups().find(g =>
    !/concord/i.test(g.spawnGroupID) && Array.isArray(g.entries) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === count);
  assert.ok(group, "a real spawn-group roster has the required hull count");
  const flight = world.flight(flightID, actors, {
    family: "police", homeFactionID: 500011, homeCorporationID: 1000133,
    operationalBaseStationID: 60012781, homeStationID: 60012781,
    currentSystemID: systemID, homeSystemID: 30001047, phase: "gate_dwell",
    materialized: false, entityIDs: [], spawnGroupID: group.spawnGroupID,
  });
  const extra = extraPopulation ? extraPopulation({ world, profile, governance, profileID,
    actors, flight, group, systemID, clock }) : { actors: [], flights: [] };
  const extraActors = extra.actors || [], extraFlights = extra.flights || [];
  const { state } = world.installUniverse({ runtime: universe, actors: [...actors, ...extraActors],
    flights: [flight, ...extraFlights], nowMs: clock.now,
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID: 1000133,
      bases: [{ stationID: 60012781, systemID: 30001047, operatingSystemIDs: [systemID] }] },
      ...(extra.corporations || [])] } });
  const stock = universe.machines.getCorporationStockLedger();
  stock.clear();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, clock.now).issued, count + extraActors.length);
  const planet = scene.staticEntities.find(e => e.kind === "planet");
  assert.ok(planet);
  const position = { ...planet.position, x: planet.position.x + planet.radius + anchorSurfaceMeters };
  const targetTypeID = itemTypeIDByName(targetHullName);
  const targetType = require("../../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(targetTypeID);
  const target = space._testing.buildShipEntityForTesting({ characterID: 92000991, corporationID: 1000035 }, {
    itemID: 9988400012991, typeID: targetTypeID, groupID: targetType.groupID, categoryID: 6,
    spaceState: { position, mode: "STOP" }, radius: targetHullName === "Raven" ? 250 : 50,
  }, systemID);
  target.session = { characterID: 92000991 };
  target.shieldCapacity = 100_000_000;
  target.armorHP = 100_000_000;
  target.structureHP = 100_000_000;
  scene.dynamicEntities.set(target.itemID, target);
  const session = { characterID: 92000991, socket: { destroyed: false },
    _space: { shipID: target.itemID, systemID } };
  const sessions = require("../../src/services/chat/sessionRegistry");
  sessions.register(session);
  scene.sessions.set(92000991, session);
  const result = npc.spawnNpcGroupInSystem(systemID, {
    spawnGroupQuery: group.spawnGroupID, profileIDOverrides: actors.map(a => a.profileID),
    entityType: "npc", runtimeKind: "nativeAmbient", transient: true,
    // The production LU spawn constant (livingUniverseRuntime.js OPERATOR_KIND, used by its spawnNpcGroupInSystem call).
    // The encounter producer's mutual allowFriendlyNpcTargets handshake admits an NPC pair only when both
    // operatorKinds are equal (npcCombatTargetAdmission.js isFriendlyCombatTarget), so a hyphenated label made
    // every configured encounter between an issued crew and a producer-spawned side friendly.
    operatorKind: "livingUniverse", corporationIDOverrides: actors.map(a => a.corporationID),
    warFactionIDOverrides: actors.map(a => a.factionID),
    anchorEntity: target, distanceFromSurfaceMeters: 3_000, spreadMeters: 0,
    // Equal center distance with physical separation; overlapping spawn points
    // let bumping and C4 orbit bands turn an opening test into a range-entry test.
    spawnStateOverrides: actors.map((_, i) => ({ position: controlledRange
      ? { x: position.x + 3_000 * Math.cos(2 * Math.PI * i / count),
        y: position.y + 3_000 * Math.sin(2 * Math.PI * i / count), z: position.z }
      : { ...position, x: position.x + 3_000 }, mode: "STOP" })),
    skipInitialBehaviorTick: true, broadcast: false,
  });
  assert.equal(result.success, true, JSON.stringify({ errorMsg: result.errorMsg }));
  assert.equal(universe.machines.adoptSpawnedFlight(scene, flight, result, { actors, broadcast: false }), true);
  const hulls = flight.entityIDs.map(id => scene.getEntityByID(id));
  const recording = { hullIDs: new Set(flight.entityIDs), requests: [], locks: [], completions: [], cycles: [], damage: [], launches: [] };
  trace = recording;
  const activate = scene.activateGenericModule;
  t.mock.method(scene, "activateGenericModule", function (session, moduleItem, effectName, options = {}) {
    const outcome = activate.call(this, session, moduleItem, effectName, options);
    const hullID = Number(session?._space?.shipID);
    const hull = scene.getEntityByID(hullID);
    const victim = scene.getEntityByID(Number(options.targetID));
    if (recording.hullIDs.has(hullID)) recording.requests.push({ hullID, moduleID: moduleItem.itemID,
      atMs: clock.now, targetID: options.targetID, weapon: options.activationHint === "weapon",
      surfaceDistance: victim ? scene.getEntitySurfaceDistance(hull, victim) : null,
      effectAtMs: hull.activeModuleEffects.get(moduleItem.itemID)?.startedAtMs ?? null,
      deferMs: options.deferInitialCycleMs, success: outcome?.success === true });
    return outcome;
  });
  const finalize = scene.finalizeTargetLock;
  t.mock.method(scene, "finalizeTargetLock", function (source, victim, options) {
    const result = finalize.call(this, source, victim, options);
    if (recording.hullIDs.has(source?.itemID) && result?.success) recording.completions.push({
      hullID: source.itemID, targetID: victim?.itemID, atMs: clock.now,
      scanResolution: source.scanResolution, signatureRadius: victim?.signatureRadius });
    return result;
  });
  const addTarget = scene.addTarget;
  t.mock.method(scene, "addTarget", function (session, id, ...rest) {
    const outcome = addTarget.call(this, session, id, ...rest);
    const hullID = Number(session?._space?.shipID);
    if (recording.hullIDs.has(hullID)) recording.locks.push({ hullID, targetID: id, atMs: clock.now,
      success: outcome?.success === true, pending: scene.getSortedPendingTargetLocks(scene.getEntityByID(hullID))
        .map(p => ({ targetID: p.targetID, completeAtMs: p.completeAtMs })) });
    return outcome;
  });
  const spawnDrones = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", function (s, hull, victim, ...args) {
    const outcome = spawnDrones.call(this, s, hull, victim, ...args);
    if (recording.hullIDs.has(hull.itemID)) recording.launches.push({ hullID: hull.itemID,
      targetID: victim?.itemID, atMs: clock.now, success: outcome?.success === true,
      count: outcome?.droneEntityIDs?.length || 0 });
    return outcome;
  });
  const controllers = hulls.map(h => npc.getControllerByEntityID(h.itemID));
  for (const [i, h] of hulls.entries()) {
    npc.setBehaviorOverrides(h.itemID, { autoAggro: true, autoActivateWeapons: true,
      autoAggroTargetClasses: ["player", "npc"],
      aggressionRangeMeters: 180_000, returnToHomeWhenIdle: false, movementMode: "keepRange",
      followRangeMeters: 3_000, thinkIntervalMs: 250 });
    const c = controllers[i];
    c.runtimeKind = "nativeCombat";
    c.currentTargetID = natural ? 0 : target.itemID;
    c.preferredTargetID = natural ? 0 : target.itemID;
    c.nextThinkAtMs = 0;
    if (incoming) {
    const hit = require("../../src/space/runtime/targetDamageApplication")
      .applyWeaponDamageToTarget(scene, target, h, { kinetic: 1 }, clock.now);
    assert.ok(hit.damageResult && hit.damageResult.success !== false, "the quiet hull takes genuine incoming damage");
    }
    assert.ok(h.livingUniverseActorID && h.livingUniverseFlightID);
  }
  if (ordered) {
    // A real attack order explicitly holding position keeps the identical-fit
    // fixture at equal capable range. It does not bypass admission, true locks,
    // C4 hold/release, module activation, cycle processing or damage application.
    for (const hull of hulls) {
      assert.equal(npc.issueManualOrder(hull.itemID, { type: "attack", targetID: target.itemID,
        movementMode: "stop", orbitDistanceMeters: 3_000 }).success, true);
      assert.equal(loop.admitsCombatTarget(hull, target), true);
      assert.equal(scene.getTargetsForEntity(hull).length, 0);
      assert.equal(scene.getSortedPendingTargetLocks(hull).length, 0);
    }
  }
  t.after(() => {
    trace = null;
    universe.machines.cleanupPhysicalFlight(flight);
    scene.dynamicEntities.delete(target.itemID);
    scene.sessions.delete(92000991);
    sessions.unregister(session);
    require("../../src/space/combat/fightLossRecord")._testing.stopSweepTimer();
  });
  function step(ms = 250) {
    clock.now += ms;
    scene.tick(clock.now);
    loop.tickControllersByEntityID(scene, flight.entityIDs, clock.now);
    universe.machines.syncFlightDroneEngagement(space, clock.now);
    drones.tickScene(scene, clock.now);
  }
  return { clock, scene, space, npc, universe, state, stock, flight, actors, hulls, controllers,
    target, recording, step, extra, startAtMs: clock.now };
}

function firstByHull(rows, hulls, predicate = () => true) {
  return hulls.map(h => rows.find(r => r.hullID === h.itemID && predicate(r))?.atMs ?? null);
}
function spread(times) { return times.every(Number.isFinite) ? Math.max(...times) - Math.min(...times) : null; }
module.exports = { setup, firstByHull, spread };
