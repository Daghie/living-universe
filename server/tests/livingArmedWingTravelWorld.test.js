"use strict";
// h3 (live 233906, 2 Nov 2026): an ARMED help-call wing that jumps into the attacker's system and has a far grid to cross. Arming makes the
// hull nativeCombat, so the behaviour loop thinks for it; with no target in range its idle branch stopped it on every think, cancelling
// the wing's own warp for ever, with no log line. Setup of livingCallWorld, but with a real spawn group (without one the jump-in fails
// silently: PROFILE_REQUIRED), the attacker and victim beside a far planet, the real hostility pass and the real NPC loop.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { isEntityInActiveWarp: inActiveWarp } = require("../src/space/destiny/simulation/warpPhase");
const hasWarpOrder = (f, h) => Boolean(h) && (f.scene.hasQueuedWarpOrder(h) || h.mode === "WARP" || Boolean(h.sessionlessWarpIngress));
const pendingWarpOrder = (f, h) => hasWarpOrder(f, h) && !inActiveWarp(h);
function nativeTick(f) { f.clock.now += 1000; f.scene.tick(f.clock.now); }

// The hostility pass keeps its next-run time across tests, and scenes never run backwards: every setup starts later than the last.
let clockBase = 1_800_000_000_000;
function setup(t, { role = "police", profileName = "jita_police_standard_caracal_v1", preyName = "Confessor", wingSize = 2,
  wings = 1, nearGateMeters = 0, sceneOffsetMs = 0 } = {}) {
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
  const archangelsStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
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
      homeStationID: corporationID === ARCHANGELS ? archangelsStation.stationID || archangelsStation.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", ARCHANGELS, "client");
  const guardNames = Array.from({ length: wings }, (_, w) => w ? `guard${w + 1}` : "guard");
  const guardActors = guardNames.map((name, w) => Array.from({ length: wingSize }, (_, i) =>
    actor(`${name}-${i}`, profileName, POLICE, name, { role, currentSystemID: HOME })));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: ARCHANGELS, homeFactionID: ANGELS, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: archangelsStation.solarSystemID, currentSystemID: LITOM, currentNodeIndex: 1, direction: 1,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 600_000 });
  const guardFlights = guardNames.map((name, w) => world.flight(name, guardActors[w], { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME, homeFactionID: ANGELS,
    currentSystemID: HOME, currentNodeIndex: 0, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: NOW + 20_000, entityIDs: [],
    spawnGroupID: require("../src/space/npc/npcData").listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) && g.entries.every(e => npcData.getNpcProfile(e.profileID)) && g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === wingSize)?.spawnGroupID }));
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guardActors.flat()], flights: [client, ...guardFlights],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, ARCHANGELS].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === ARCHANGELS ? clientActor.homeStationID : BERTH,
          systemID: corporationID === ARCHANGELS ? archangelsStation.solarSystemID : HOME,
          operatingSystemIDs: [...new Set([...patrolSystems, UTOPIA, LITOM])] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, wings * wingSize + 1);
  const scene = space.ensureScene(UTOPIA);
  scene.broadcastAddBalls = () => {};
  const planet = scene.staticEntities.filter(e => e.kind === "planet").sort((p, q) => Math.hypot(q.position.x - gate.position.x, q.position.z - gate.position.z) - Math.hypot(p.position.x - gate.position.x, p.position.z - gate.position.z))[0];
  assert.ok(planet, "Utopia has a planet");
  const spot = nearGateMeters > 0 ? { x: gate.position.x + nearGateMeters, y: gate.position.y, z: gate.position.z }
    : { x: planet.position.x + (planet.radius || 0) + 15000, y: planet.position.y, z: planet.position.z };
  const shipType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: OWNER, corporationID: 1000035 }, {
    itemID: 9988400012653, typeID: shipType.typeID, groupID: shipType.groupID, categoryID: 6,
    spaceState: { position: { ...spot }, mode: "STOP" }, radius: 50 }, UTOPIA);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: OWNER };
  scene.sessions.set(999998, { characterID: OWNER });
  const session = { characterID: OWNER, socket: { destroyed: false }, _space: { shipID: prey.itemID, systemID: UTOPIA } };
  sessions.register(session);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow + sceneOffsetMs);
  t.after(() => {
    for (const g of guardFlights) runtime.machines.cleanupPhysicalFlight(g);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.clear(); hostility._reset(); sessions.unregister(session);
    runtime.protection.callManager.reset();
  });
  const f = { runtime, space, scene, state, client, guard: guardFlights[0], guards: guardFlights, guardActors, prey, gate, hostility, planet, spot, patrol,
    UTOPIA, LITOM, HOME, ANGELS, OWNER, NOW, lines, session,
    clock: { get now() { return simNow; }, set now(v) { simNow = v; } },
    manager: runtime.protection.callManager };
  // The engine's own hit hook for the hauler (a virtual flight has no hull; the hook only needs the target's identity).
  f.hit = (at = simNow) => {
    clientActor.liveEntityID = 8101;
    const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: UTOPIA, livingUniverseFlightID: "client",
      livingUniverseActorID: "hauler", warFactionID: ANGELS, position: { ...spot } };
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


const npc = require("../src/space/npc");
const policy = require("../src/space/npc/npcEngagementPolicy");
const hullsOf = (f, g = f.guard) => (g.entityIDs || []).map(id => f.scene.getEntityByID(id)).filter(Boolean);
const armedHull = (f, g = f.guard) => hullsOf(f, g).some(h => npc.getControllerByEntityID(h.itemID)?.runtimeKind === "nativeCombat");

// Server cadence: scene + NPC loop every 250 ms; hostility pass, call clock and the flight's own tick (only when due) every second.
function advance(f, seconds, { arm, each, flightTick = g => { if (g.missionJourney && f.clock.now >= g.nextTransitionAtMs) f.runtime.journeys.tick(f.space, g, f.clock.now); } }) {
  for (let i = 0; i < seconds; i++) {
    for (let q = 0; q < 4; q++) {
      const now = f.clock.now + 250;
      f.clock.now = now;
      f.scene.tick(now);
      npc.tickScene(f.scene, now);
      f.scene.processStargateJumpCloakExpirations(now);
    }
    if (arm) {
      f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
      f.runtime.machines.syncHostilityPostures(f.space, f.clock.now);
    }
    f.runtime.protection.tick(f.clock.now);
    flightTick(f.guard);
    if (each && each() === true) return true;
  }
  return false;
}
// Help-call true speed is ON (b26 default): a wing crosses a system with no player at its real speed, so reaching the grid
// takes up to three times the old budget. Every wait for the arrival ends as soon as the wing is there.
const ARRIVE_SECONDS = 240;
const arrivedHere = g => g.missionJourney?.status === "arrived" && g.materialized === true;

function callWing(t, options, arm) {
  const f = setup(t, { wingSize: 4, ...options });
  if (arm) f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
  f.hit();
  return f;
}

test("an armed wing of 4 jumps into the attacker's system, crosses to the far grid, arrives and engages", { skip }, t => {
  const f = callWing(t, {}, true);
  let wasArmedInSystem = false, flips = 0, lastMode = "", ownedWhileAligning = null;
  advance(f, 200, { arm: true, each: () => {
    if (f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && !arrivedHere(f.guard) && armedHull(f)) wasArmedInSystem = true;
    // The align window before any warp order is issued: the flight owns the hull there too.
    if (f.guard.phase === "aligning" && f.guard.warpPlan && hullsOf(f)[0]?.mode === "STOP" && ownedWhileAligning === null) {
      ownedWhileAligning = hullsOf(f).every(h => policy.flightOwnsMovement(h, f.clock.now));
    }
    const mode = hullsOf(f)[0]?.mode || "";
    if (lastMode === "WARP" && mode === "STOP" && !arrivedHere(f.guard) && f.guard.missionJourney?.physicalStage !== null) flips += 1;
    lastMode = mode;
    return arrivedHere(f.guard);
  } });
  assert.equal(wasArmedInSystem, true, "precondition: the wing is armed while it crosses, as live");
  assert.ok(f.lines.some(l => /\[LivingGateTravel\] jumpIn/.test(l)), "precondition: a real jump-in");
  assert.equal(f.guard.missionJourney?.status, "arrived", `crossed (${f.guard.phase} ${f.guard.lastError} flips=${flips})`);
  assert.equal(flips, 0, "its warp was never cancelled");
  assert.ok(f.lines.some(l => /flight=guard .*event=arrive/.test(l)), "arrive line");
  assert.ok(f.lines.some(l => /flight=guard .*event=engage/.test(l)), "engage line");
  assert.equal(ownedWhileAligning, true, "the flight owned the hulls in the align window");
  assert.ok(hullsOf(f).every(h => !policy.flightOwnsMovement(h, f.clock.now)), "landed: the loop has them at once and it fights");
  // The lease is 15 s of scene time; it must not delay the fight: locked well inside it.
  const landedAt = f.clock.now;
  advance(f, 16, { arm: true, each: () => hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)) });
  assert.ok(hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)),
    `engaged within the lease length + 1 think (${(f.clock.now - landedAt) / 1000} s)`);
});

test("control: the same wing unarmed crosses as before", { skip }, t => {
  const f = callWing(t, {}, false);
  advance(f, 200, { arm: false, each: () => arrivedHere(f.guard) });
  assert.equal(f.guard.missionJourney?.status, "arrived", `crossed (${f.guard.phase} ${f.guard.lastError})`);
  assert.ok(f.lines.some(l => /\[LivingGateTravel\] jumpIn/.test(l)), "precondition: a real jump-in");
});

test("control: worker-role hulls (no escape lease) on the same crossing are armed and still cross", { skip }, t => {
  const f = callWing(t, {}, true);
  let armed = false;
  advance(f, 200, { arm: true, each: () => {
    for (const h of hullsOf(f)) h.npcRole = "hauler";
    if (f.guard.materialized && armedHull(f)) armed = true;
    return arrivedHere(f.guard);
  } });
  assert.equal(armed, true, "precondition: armed");
  assert.ok(hullsOf(f).every(h => policy.fleesByFlight(h) && !policy.flightOwnsMovement(h, f.clock.now)), "precondition: worker-role, no escape lease");
  assert.equal(f.guard.missionJourney?.status, "arrived", `crossed (${f.guard.phase} ${f.guard.lastError})`);
});

test("an armed wing with the attacker 60 km off the gate lands and locks him", { skip }, t => {
  const f = callWing(t, { nearGateMeters: 60_000 }, true);
  let locked = false;
  advance(f, 3 * ARRIVE_SECONDS / 2, { arm: true, each: () => {
    locked = hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID));
    return locked;
  } });
  assert.equal(locked, true, `locked the attacker (${f.guard.phase})`);
});

test("an armed LU hull that is not in warp is still stopped by the idle branch", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  // Hold the journey so it orders no warp, then push a hull that is not in warp: the loop stops it, as it always did.
  f.guard.missionJourney.stage = "waiting";
  f.guard.missionJourney.physicalStage = null;
  f.guard.missionJourney.readyAtMs = f.clock.now + 600_000;
  f.guard.warpPlan = null;
  advance(f, 30, { arm: true, flightTick: () => {} });
  const hull = hullsOf(f).find(h => h.mode === "STOP") || hullsOf(f)[0];
  assert.equal(policy.flightOwnsMovement(hull, f.clock.now), false, "not in warp: the guard is off");
  const { getNpcCombatPort } = require("../src/space/npc/npcScenePort");
  getNpcCombatPort(f.scene).gotoDirection(hull, { x: 1, y: 0, z: 0 }, {});
  nativeTick(f);
  assert.equal(hull.mode, "GOTO");
  advance(f, 4, { arm: true, flightTick: () => {} });
  assert.equal(hull.mode, "STOP", "idle branch stopped it");
});

for (const kind of ["pirate_pursuit", "traffic_escort", "shipment_escort"]) {
  test(`an armed wing on a ${kind} journey crosses too: the guard follows the warp, whatever ordered it`, { skip }, t => {
    const f = setup(t, { wingSize: 4 });
    f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
    const assigned = f.runtime.journeys.assign(f.guard.flightID, { ownerID: `row:${kind}`, kind,
      destination: { systemID: f.UTOPIA, anchorID: f.planet.itemID } }, f.clock.now);
    assert.equal(assigned.success, true, `assign ${kind}: ${assigned.errorMsg}`);
    let armed = false;
    advance(f, 200, { arm: true, each: () => {
      if (f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f)) armed = true;
      return arrivedHere(f.guard);
    } });
    assert.equal(armed, true, "precondition: armed while crossing");
    assert.equal(f.guard.missionJourney?.status, "arrived", `crossed (${f.guard.phase} ${f.guard.lastError})`);
  });
}

test("an armed wing mid-warp passing the attacker in range is not pulled out: no loop movement until it lands, then it engages", { skip }, t => {
  const f = callWing(t, {}, true);
  let passed = 0, aborted = 0, lastInWarp = false;
  advance(f, 200, { arm: true, each: () => {
    const hull = hullsOf(f)[0];
    const inWarp = inActiveWarp(hull);
    if (inWarp) {
      f.prey.position = { x: hull.position.x + 40_000, y: hull.position.y, z: hull.position.z };   // the hostile in range, on its way
      passed += 1;
    } else if (lastInWarp) {
      f.prey.position = { ...f.spot };
      if (Math.hypot(hull.position.x - f.spot.x, hull.position.z - f.spot.z) > 2_000_000) aborted += 1;
    }
    lastInWarp = inWarp;
    return arrivedHere(f.guard);
  } });
  f.prey.position = { ...f.spot };
  assert.ok(passed > 0, "precondition: the attacker was in range during the warp");
  assert.equal(aborted, 0, "the warp was not aborted");
  assert.equal(f.guard.missionJourney?.status, "arrived", `crossed (${f.guard.phase} ${f.guard.lastError})`);
  advance(f, 30, { arm: true, each: () => hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)) });
  assert.ok(hullsOf(f).some(h => h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)), "engages on landing");
});

test("an armed idle hull with a warp ordered and still aligning is not stopped: the warp starts and lands", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  f.guard.missionJourney.stage = "waiting";
  f.guard.missionJourney.physicalStage = null;
  f.guard.missionJourney.readyAtMs = f.clock.now + 600_000;
  const hull = hullsOf(f)[0];
  const order = f.space.warpDynamicEntityToPoint(f.UTOPIA, hull.itemID, { ...f.spot },
    { targetEntityID: f.planet.itemID, ignoreWarpDisruptionField: false, forceImmediateStart: false });
  assert.equal(order.success, true, `precondition: warp ordered (${order.errorMsg})`);
  assert.ok(pendingWarpOrder(f, hull), "precondition: queued or aligning, the warp has not started");
  let stoppedAligning = false, started = false, landed = false;
  advance(f, 90, { arm: true, flightTick: () => {}, each: () => {
    if (!started && !hasWarpOrder(f, hull)) stoppedAligning = true;
    if (inActiveWarp(hull)) started = true;
    landed = started && !hasWarpOrder(f, hull);
    return landed || stoppedAligning;
  } });
  assert.equal(stoppedAligning, false, "the loop did not cancel the align");
  assert.equal(started, true, "the warp started");
  assert.equal(landed, true, "and landed");
  assert.ok(Math.hypot(hull.position.x - f.spot.x, hull.position.y - f.spot.y, hull.position.z - f.spot.z) < 1_000_000, "at the far grid");
});

for (const gapS of [1, 5]) test(`an armed wing on a short approach leg (under warp range, no warp flags) flies to the anchor, flight ticks ${gapS} s apart`, { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  // Off the far planet by less than warp range: the journey's approach leg.
  const radius = f.planet.radius || 0;
  hullsOf(f).forEach((h, i) => {
    const moved = f.space.teleportDynamicEntityToPoint(f.UTOPIA, h.itemID, { x: f.planet.position.x + radius + 60_000, y: f.planet.position.y + i * 300, z: f.planet.position.z }, { direction: { x: -1, y: 0, z: 0 } });
    assert.equal(Boolean(moved && moved.success), true, "placed");
  });
  nativeTick(f);   // Complete the accepted placement before capturing the approach origin.
  const j = f.guard.missionJourney;
  Object.assign(j, { stage: "waiting", readyAtMs: f.clock.now, physicalStage: null,
    origin: { kind: "coordinates", itemID: 0, radius: 0, position: { ...hullsOf(f)[0].position } } });
  f.guard.nextTransitionAtMs = f.clock.now;
  const hull = hullsOf(f)[0], from = { ...hull.position };
  let approaching = 0;
  let flownIn40 = 0, ticks = 0;
  advance(f, 400, { arm: true, flightTick: g => {
    ticks += 1;
    if (ticks % gapS === 0 && g.missionJourney && f.clock.now >= g.nextTransitionAtMs) f.runtime.journeys.tick(f.space, g, f.clock.now);
  }, each: () => {
    if (j.physicalStage === "approaching") approaching += 1;
    if (approaching === 40) flownIn40 = Math.hypot(hull.position.x - from.x, hull.position.y - from.y, hull.position.z - from.z);
    return arrivedHere(f.guard);
  } });
  assert.ok(approaching > 0, `precondition: the approach leg ran (${f.guard.phase} ${j.physicalStage})`);
  // Measured in 40 s: flags only (no lease) 0 m, the idle stop cancelled each GOTO; a 3 s lease with ticks 5 s apart 6.1 km; 15 s lease 9.8 km.
  assert.ok(flownIn40 > 8_000, `it flew without being stopped: ${Math.round(flownIn40)} m in 40 s`);
  assert.equal(f.guard.missionJourney?.status, "arrived", `reached the anchor (${f.guard.phase} ${j.physicalStage})`);
});

test("a wing the combat pin holds between legs belongs to the loop: the lease runs out, it fights where it is, nothing freezes it", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const ids = new Set(hullsOf(f).map(h => h.itemID));
  t.mock.method(hostile, "isEntityWarpScrambled", entity => ids.has(entity?.itemID));
  advance(f, 2, { arm: true, flightTick: g => { g.nextTransitionAtMs = f.clock.now; f.runtime.journeys.tick(f.space, g, f.clock.now); } });
  assert.notEqual(f.guard.missionJourney?.status, "arrived");
  assert.ok(hullsOf(f).every(h => !hasWarpOrder(f, h) && !policy.flightOwnsMovement(h, f.clock.now)),
    "pinned: no warp, and the flight does not own the hull");
});

test("guard rule: an LU hull in warp is the flight's to fly; non-LU NPCs and hulls not in warp are unchanged; the worker lease still counts", () => {
  const lu = extra => ({ livingUniverseFlightID: "w", npcRole: "police", mode: "STOP", ...extra });
  // EveJS 261028.1: in warp is mode WARP (align included), an ingress, or a warp order queued in the scene for the next tick.
  for (const inWarp of [{ mode: "WARP" }, { mode: "WARP", effectStamp: 10 }, { sessionlessWarpIngress: {} }]) {
    assert.equal(policy.flightOwnsMovement(lu(inWarp), 1_000), true, JSON.stringify(inWarp));
    assert.equal(policy.flightOwnsMovement({ npcRole: "police", mode: "STOP", ...inWarp }, 1_000), false, `not an LU hull: ${JSON.stringify(inWarp)}`);
  }
  const queuedHull = lu({});
  const scene = { hasQueuedWarpOrder: entity => entity === queuedHull };
  assert.equal(policy.flightOwnsMovement(queuedHull, 1_000, scene), true, "a queued warp order");
  assert.equal(policy.flightOwnsMovement(lu({}), 1_000, scene), false, "another hull's queued order");
  assert.equal(policy.flightOwnsMovement({ npcRole: "police", mode: "STOP" }, 1_000,
    { hasQueuedWarpOrder: () => true }), false, "not an LU hull: a queued warp order");
  assert.equal(policy.flightOwnsMovement(lu({}), 1_000), false, "not in warp");
  assert.equal(policy.flightOwnsMovement(lu({ flightTravelUntilMs: 2_000 }), 1_000), true, "the flight is flying it");
  assert.equal(policy.flightOwnsMovement(lu({ flightTravelUntilMs: 1_000 }), 1_000), false, "travel lease over");
  assert.equal(policy.flightOwnsMovement({ npcRole: "police", mode: "STOP", flightTravelUntilMs: 2_000 }, 1_000), false, "not an LU hull");
  assert.equal(policy.flightOwnsMovement(lu({ npcRole: "hauler", flightEscapeUntilMs: 2_000 }), 1_000), true, "worker lease");
  assert.equal(policy.flightOwnsMovement(lu({ npcRole: "hauler", flightEscapeUntilMs: 1_000 }), 1_000), false, "worker lease over");
  assert.equal(policy.flightOwnsMovement(null, 1_000), false);
});

test("a scrambled armed LU hull does not warp: the scene cancels the pending warp, the loop's guard does not save it", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const hull = hullsOf(f)[0];
  f.guard.missionJourney.stage = "waiting";
  f.guard.missionJourney.physicalStage = null;
  f.guard.missionJourney.readyAtMs = f.clock.now + 600_000;
  const order = f.space.warpDynamicEntityToPoint(f.UTOPIA, hull.itemID, { ...f.spot },
    { targetEntityID: f.planet.itemID, ignoreWarpDisruptionField: false, forceImmediateStart: false });
  assert.equal(order.success, true, `precondition: warp ordered (${order.errorMsg})`);
  assert.ok(pendingWarpOrder(f, hull), "precondition: queued or aligning");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  t.mock.method(hostile, "isEntityWarpScrambled", entity => entity?.itemID === hull.itemID);
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity => (entity?.itemID === hull.itemID ? 2 : 0));
  const before = { ...hull.position };
  let enteredWarp = false;
  advance(f, 30, { arm: true, flightTick: () => {}, each: () => { enteredWarp ||= inActiveWarp(hull); } });
  assert.equal(enteredWarp, false, "never entered warp");
  assert.ok(Math.hypot(hull.position.x - before.x, hull.position.y - before.y, hull.position.z - before.z) < 1_000_000,
    "still on the grid it was scrambled on");
  // The refused start clears the flags, so a scrambled hull that fights gets loop movement back.
  assert.ok(!hasWarpOrder(f, hull), "refused: no queued or aligning warp left");
  assert.notEqual(hull.mode, "WARP");
  assert.equal(policy.flightOwnsMovement(hull, f.clock.now), false, "the guard is off");
  const { getNpcCombatPort } = require("../src/space/npc/npcScenePort");
  getNpcCombatPort(f.scene).gotoDirection(hull, { x: 1, y: 0, z: 0 }, {});
  nativeTick(f);
  assert.equal(hull.mode, "GOTO");
  advance(f, 4, { arm: true, flightTick: () => {} });
  assert.equal(hull.mode, "STOP", "the loop moves it again");
});

test("live window: warp plan built, staggered orders still open, hulls STOP: the loop gives no movement, the warp starts, the wing lands", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  f.runtime.protection.callManager.reset();
  g.missionJourney = null;
  g.phase = "aligning";
  g.warpPlan = { targetEntityID: f.planet.itemID, finalPhase: "warping_across_system",
    orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: f.clock.now + 5_000 + i * 1_000, issuedAtMs: 0, destinationPoint: { ...f.spot } })) };
  g.nextTransitionAtMs = f.clock.now + 600_000;
  const tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  const hull = hullsOf(f)[0], from = { ...hull.position };
  let ownedWhileOpen = 0, movedWhileOpen = 0, issued = false, started = false;
  advance(f, 90, { arm: true, flightTick: tick, each: () => {
    if (hasWarpOrder(f, hull)) issued = true;
    if (inActiveWarp(hull)) started = true;
    if (!issued && g.warpPlan) {
      if (policy.flightOwnsMovement(hull, f.clock.now)) ownedWhileOpen += 1;
      if (hull.mode !== "STOP") movedWhileOpen += 1;
    }
    return started && !hasWarpOrder(f, hull);
  } });
  assert.ok(ownedWhileOpen >= 3, `the flight owned the hull while its order was open (${ownedWhileOpen} s)`);
  assert.equal(movedWhileOpen, 0, "the loop gave it no movement");
  assert.equal(started, true, "the warp started");
  assert.ok(Math.hypot(hull.position.x - from.x, hull.position.y - from.y, hull.position.z - from.z) > 1_000_000, "it flew off its grid");
  assert.ok(Math.hypot(hull.position.x - f.spot.x, hull.position.y - f.spot.y, hull.position.z - f.spot.z) < 1_000_000, "it landed on the far grid");
});

test("a journey dropped mid-leg without landing: nothing renews the lease, it lapses within 15 s, the loop has the hulls again", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) && f.guard.missionJourney?.stage === "travel" });
  assert.equal(f.guard.missionJourney?.stage, "travel", "precondition: on its leg");
  const hull = hullsOf(f)[0];
  assert.equal(policy.flightOwnsMovement(hull, f.clock.now), true, "precondition: the flight owns the hull");
  f.runtime.protection.callManager.reset();
  f.guard.missionJourney = null;
  f.guard.warpPlan = null;
  advance(f, 16, { arm: true, flightTick: () => {} });
  assert.equal(policy.flightOwnsMovement(hull, f.clock.now), false, "lapsed: the loop owns it");
  const { getNpcCombatPort } = require("../src/space/npc/npcScenePort");
  getNpcCombatPort(f.scene).gotoDirection(hull, { x: 1, y: 0, z: 0 }, {});
  nativeTick(f);
  assert.equal(hull.mode, "GOTO");
  advance(f, 4, { arm: true, flightTick: () => {} });
  assert.equal(hull.mode, "STOP", "the idle branch moves it again");
});

test("no flapping: pinned, then let go: the lease comes back and the warp completes", { skip }, t => {
  const f = callWing(t, {}, true);
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  let held = new Set();
  const real = hostile.isEntityWarpScrambled;
  t.mock.method(hostile, "isEntityWarpScrambled", entity => held.has(entity?.itemID) || real.call(hostile, entity));
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) && f.guard.missionJourney?.stage === "travel" });
  assert.equal(f.guard.missionJourney?.stage, "travel", "precondition: on its leg");
  held = new Set(hullsOf(f).map(h => h.itemID));
  let leasedWhilePinned = 0;
  advance(f, 6, { arm: true, each: () => { if (hullsOf(f).some(h => Number(h.flightTravelUntilMs) > f.clock.now)) leasedWhilePinned += 1; } });
  assert.equal(leasedWhilePinned, 0, "pinned: no lease, from the first tick");
  held = new Set();
  let leasedAgain = false;
  advance(f, 200, { arm: true, each: () => {
    if (hullsOf(f).some(h => Number(h.flightTravelUntilMs) > f.clock.now)) leasedAgain = true;
    return arrivedHere(f.guard);
  } });
  assert.equal(leasedAgain, true, "let go: the lease is back");
  assert.equal(f.guard.missionJourney?.status, "arrived", `the warp completed (${f.guard.phase} ${f.guard.lastError})`);
});

for (const sceneOffsetMs of [-3_600_000, 3_600_000]) {
  test(`the lease runs on the hull's scene clock: a scene ${sceneOffsetMs / 60_000} min from world time`, { skip }, t => {
    const f = callWing(t, { sceneOffsetMs }, true);
    let leased = null;
    advance(f, ARRIVE_SECONDS, { arm: true, each: () => {
      if (f.guard.currentSystemID !== f.UTOPIA || !f.guard.materialized || f.guard.missionJourney?.stage !== "travel") return false;
      const hull = hullsOf(f).find(h => Number(h.flightTravelUntilMs) > 0);
      if (!hull) return false;
      leased = { hull, left: hull.flightTravelUntilMs - f.scene.getCurrentSimTimeMs() };
      return true;
    } });
    assert.ok(leased, `precondition: leased on its leg (${f.guard.phase})`);
    assert.ok(leased.left > 0 && leased.left <= 15_000, `lease left on the scene clock: ${leased.left} ms`);
    assert.equal(policy.flightOwnsMovement(leased.hull, f.scene.getCurrentSimTimeMs()), true, "the guard reads it on the same clock");
  });
}

test("a journey redirected mid-leg: the lease ends at once and comes back when the flight flies the new leg", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) &&
    hullsOf(f).some(h => Number(h.flightTravelUntilMs) > f.clock.now) });
  const g = f.guard, j = g.missionJourney;
  assert.ok(hullsOf(f).some(h => Number(h.flightTravelUntilMs) > f.clock.now), "precondition: leased");
  const redirected = f.runtime.journeys.divert(g.flightID, j.ownerID, { systemID: f.UTOPIA, anchorID: f.gate.itemID }, f.clock.now);
  assert.equal(redirected.success, true, `redirect: ${redirected.errorMsg}`);
  assert.ok(hullsOf(f).every(h => !(Number(h.flightTravelUntilMs) > f.clock.now)), "lease ended by the redirect");
  let back = false;
  advance(f, 30, { arm: true, each: () => { back = hullsOf(f).some(h => Number(h.flightTravelUntilMs) > f.clock.now); return back; } });
  assert.equal(back, true, "renewed by the new leg");
});

test("an armed patrol wing keeps the warp of its own warp plan (network flight, not a journey)", { skip }, t => {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  // The same hulls, now a patrol leg: no journey, a warp plan to the far planet.
  f.runtime.protection.callManager.reset();
  g.missionJourney = null;
  g.phase = "aligning";
  g.warpPlan = { targetEntityID: f.planet.itemID, finalPhase: "warping_across_system",
    orders: hullsOf(f).map(h => ({ entityID: h.itemID, issueAtMs: f.clock.now, issuedAtMs: 0, destinationPoint: { ...f.spot } })) };
  g.nextTransitionAtMs = f.clock.now + 600_000;
  let flips = 0, warped = false, lastMode = "";
  advance(f, 15, { arm: true, flightTick: () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now), each: () => {
    const mode = hullsOf(f)[0]?.mode || "";
    if (inActiveWarp(hullsOf(f)[0])) warped = true;
    if (lastMode === "WARP" && mode === "STOP" && !hasWarpOrder(f, hullsOf(f)[0]) && Math.hypot(hullsOf(f)[0].position.x - f.spot.x, hullsOf(f)[0].position.z - f.spot.z) > 1_000_000) flips += 1;
    lastMode = mode;
  } });
  assert.equal(warped, true, `precondition: it went into warp (${g.phase} ${g.lastError})`);
  assert.equal(flips, 0, "its warp was not cancelled");
});

// ---- Owner finding F1 / b19 row 0j (SPEC-wing-cohesion-F1 fix 4, rows W2): a wing that chose FIGHT mid warp plan stays together.
// Orders issued before the combat pin kept flying (the loop leaves a hull in warp alone, the pin cancelled nothing), so a wing
// shot while aligning split: the ordered hulls warped, the rest stayed.
const distanceTo = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
function armedOnGridWithPlan(t, issueAt) {
  const f = callWing(t, {}, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  f.runtime.protection.callManager.reset();
  f.runtime.combatPilots.dropGrid(f.UTOPIA);   // no verdict carried over from an earlier case
  g.missionJourney = null;
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).manualOrder = null;
  // A patrol leg on: in Utopia (node 1 of the patrol), the next warp is to the route's own gate home, far off this planet grid.
  g.currentNodeIndex = 1;
  // The wing stands at the far planet grid (where the attacker is), not at the gate it came in by.
  hullsOf(f).forEach((h, i) => assert.equal(f.scene.teleportDynamicEntityToPoint(h,
    { x: f.spot.x + 3_000 + i * 1_500, y: f.spot.y, z: f.spot.z + 2_000 }, { direction: { x: 1, y: 0, z: 0 } }).success, true));
  nativeTick(f);   // Fight/plan positions refer to completed native placement.
  f.nextGate = f.scene.staticEntities.find(e => e.kind === "stargate" && Number(e.destinationSolarSystemID) === f.HOME);
  assert.ok(f.nextGate, "Utopia has the patrol's gate home");
  g.phase = "aligning";
  g.warpPlan = { targetEntityID: f.nextGate.itemID, finalPhase: "warping_to_gate",
    orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: issueAt(i, f.clock.now), issuedAtMs: 0,
      destinationPoint: { x: f.nextGate.position.x + 20_000 + i * 1_500, y: f.nextGate.position.y, z: f.nextGate.position.z } })) };
  g.nextTransitionAtMs = f.clock.now + 600_000;
  return f;
}
const shootHull = (f, hull) => npc.noteNpcIncomingAggression(hull, f.prey, f.clock.now);

test("W2 (0j): a wing aligning on its warp plan when it is shot and chooses FIGHT: pending warps cancelled, no hull leaves", { skip }, t => {
  const f = armedOnGridWithPlan(t, () => 0);
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  tick();
  assert.ok(hulls.every(h => pendingWarpOrder(f, h)), "precondition: every order issued, every hull aligning " + JSON.stringify({ phase: g.phase, err: g.lastError, r: g.lastTransitionReason, plan: !!g.warpPlan, km: Math.round(distanceTo(hulls[0].position, f.nextGate.position) / 1000) }));
  f.prey.position = { x: hulls[0].position.x + 9_000, y: hulls[0].position.y, z: hulls[0].position.z };
  f.prey.bubbleID = hulls[0].bubbleID;   // on the wing's grid (C1 counts it)
  assert.equal(shootHull(f, hulls[0]).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight");
  let left = 0, farthest = 0;
  advance(f, 60, { arm: true, flightTick: tick, each: () => {
    if (f.clock.now % 5000 < 1000) shootHull(f, hulls[0]);
    for (const h of hulls) { if (inActiveWarp(h)) left += 1; farthest = Math.max(farthest, distanceTo(h.position, hulls[0].position)); }
  } });
  assert.equal(left, 0, "no hull entered warp after the fight verdict");
  assert.ok(farthest <= 150_000, `the wing is together (farthest ${Math.round(farthest / 1000)} km)`);
  assert.ok(hulls.every(h => !hasWarpOrder(f, h)), "no warp order left open");
  assert.equal(g.phase, "aligning", "the journey is kept: the flight re-issues its plan when the fight ends");
});

test("W2 (0j variant): a hull already in warp when the fight starts lands and is back on the fight grid within 60 s (fight-regroup), then stays", { skip }, t => {
  const f = armedOnGridWithPlan(t, (i, now) => (i === 0 ? 0 : now + 3_600_000));
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  const runner = hulls[0], pointed = hulls[1];
  advance(f, 60, { arm: true, flightTick: tick, each: () => inActiveWarp(runner) });
  assert.ok(inActiveWarp(runner), "precondition: one hull is in warp, the others wait for their orders");
  f.prey.position = { x: pointed.position.x + 9_000, y: pointed.position.y, z: pointed.position.z };
  f.prey.bubbleID = pointed.bubbleID;   // on the wing's grid (C1 counts it)
  const before = f.lines.length;
  assert.equal(shootHull(f, pointed).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight");
  let landedAt = null, backAt = null, warpsAfterBack = 0, wasInWarp = true;
  const t0 = f.clock.now;
  advance(f, 240, { arm: true, flightTick: tick, each: () => {
    if (f.clock.now % 5000 < 1000) shootHull(f, pointed);
    const warping = hasWarpOrder(f, runner);
    if (landedAt === null && !warping) landedAt = f.clock.now;
    if (backAt !== null && warping && !wasInWarp) warpsAfterBack += 1;
    if (landedAt !== null && backAt === null && !warping && distanceTo(runner.position, pointed.position) <= 150_000) backAt = f.clock.now;
    wasInWarp = warping;
    for (const h of hulls.slice(1)) assert.ok(!inActiveWarp(h), `the hulls on the fight grid never leave: ${h.itemID} at ${(f.clock.now - t0) / 1000} s\n${f.lines.slice(before).filter(l => l.includes("[LivingWarp]") || l.includes("[LivingPilot]")).join("\n")}`);
  } });
  const regroups = f.lines.slice(before).filter(l => l.startsWith("[LivingWarp]") && l.includes(`ship=${runner.itemID} `));
  assert.ok(landedAt !== null, "the runner landed");
  assert.ok(backAt !== null && backAt - landedAt <= 60_000 + 30_000,
    `back on the fight grid within 60 s of landing (+ the warp itself): landed ${landedAt}, back ${backAt}`);
  assert.ok(regroups.length >= 1 && regroups.every(l => l.includes("sender=fight-regroup")), regroups.join("\n"));
  assert.equal(warpsAfterBack, 0, "no further warp by that hull for the rest of the window");
  assert.equal(regroups.length, 1, "one regroup warp");
});

test("W2 (c): the fight ends after a cancel: the wing re-plans from the fight grid to its real next target, no arrival there", { skip }, t => {
  const f = armedOnGridWithPlan(t, () => 0);
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  tick();
  f.prey.position = { x: hulls[0].position.x + 9_000, y: hulls[0].position.y, z: hulls[0].position.z };
  f.prey.bubbleID = hulls[0].bubbleID;   // on the wing's grid (C1 counts it)
  shootHull(f, hulls[0]);
  advance(f, 20, { arm: true, flightTick: tick });
  assert.ok(hulls.every(h => !hasWarpOrder(f, h)), "precondition: the orders were cancelled");
  // The attacker leaves: off the grid, no more shots, no faction timer.
  f.prey.position = { x: f.prey.position.x + 5_000_000_000, y: f.prey.position.y, z: f.prey.position.z };
  f.prey.bubbleID = 0;
  f.hostility._reset();
  // (No new help call picks the idle wing up in this window: the release is the flight's own.)
  t.mock.method(f.runtime.protection, "tick", () => {});
  const before = f.lines.length;
  const phases = [];
  advance(f, 600, { flightTick: tick, each: () => {
    phases.push(g.phase);
    return hulls.every(h => !hasWarpOrder(f, h)) && distanceTo(hulls[0].position, f.nextGate.position) < 150_000;
  } });
  const after = f.lines.slice(before);
  assert.ok(!phases.slice(0, phases.findIndex(p => p.startsWith("warping")) + 1 || phases.length).includes("gate_dwell"),
    `no gate dwell at the fight grid: ${[...new Set(phases)]}`);
  assert.ok(!after.some(l => l.includes("[LivingFlightArrive]") && distanceTo(hulls[0].position, f.nextGate.position) > 150_000));
  assert.ok(hulls.every(h => distanceTo(h.position, f.nextGate.position) < 150_000), "every hull is at the gate: the next jump is from the gate: " +
    JSON.stringify({ phases: [...new Set(phases)], phase: g.phase, plan: g.warpPlan, err: g.lastError, reason: g.lastTransitionReason,
      km: hulls.map(h => Math.round(distanceTo(h.position, f.nextGate.position) / 1000)),
      locks: hulls.map(h => [...(h.lockedTargets?.keys?.() || [])]), fx: hulls.map(h => h.activeModuleEffects?.size || 0),
      pinned: f.runtime.machines.isFlightPinnedByCombat(f.space, g, f.clock.now), flags: hulls.map(h => h.c1Fight),
      aggr: hulls.map(h => f.clock.now - (npc.getControllerByEntityID(h.itemID)?.lastAggressedAtMs || 0)), warps: after.filter(l => l.includes("[LivingWarp]") || l.includes("[LivingPilot]")).slice(0, 12) }));
  const warps = after.filter(l => l.startsWith("[LivingWarp]") && l.includes(`flight=${g.flightID} `));
  assert.equal(warps.length, hulls.length, warps.join("\n"));
  assert.ok(warps.every(l => l.includes("sender=flight-plan") && l.includes("c1=none")), warps.join("\n"));
  for (const h of hulls) assert.notEqual(h.c1Fight, true, "no hull keeps the fight flag");
});

// IPL review N1 (F1, 3 Nov 2026): the leg the fight hold took apart is kept until the release re-plan to it succeeds. A wing on a
// gate leg whose re-plan is not due yet when the fight ends still re-plans that leg later (warping_to_gate), not the generic
// ALIGNING fallback (warping_across_system; a station leg would lose its station, a duty flight would go to its mining anchor).
test("W2 (d, N1): the fight ends while the re-plan is not due: the wing re-plans its held gate leg later, not the generic fallback", { skip }, t => {
  const f = armedOnGridWithPlan(t, () => 0);
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  tick();
  assert.ok(hulls.every(h => pendingWarpOrder(f, h)), "precondition: every hull is aligning on its warp");
  // A gate leg in progress (fixture shortcut: the leg's phase without a plan, as after a warp that is under way).
  g.warpPlan = null;
  g.phase = "warping_to_gate";
  f.prey.position = { x: hulls[0].position.x + 9_000, y: hulls[0].position.y, z: hulls[0].position.z };
  f.prey.bubbleID = hulls[0].bubbleID;
  shootHull(f, hulls[0]);
  advance(f, 20, { arm: true, flightTick: tick });
  assert.ok(g.phase === "aligning" && !g.warpPlan, `precondition: the hold took the leg apart: ${g.phase} plan=${Boolean(g.warpPlan)}`);
  f.prey.position = { x: f.prey.position.x + 5_000_000_000, y: f.prey.position.y, z: f.prey.position.z };
  f.prey.bubbleID = 0;
  f.hostility._reset();
  t.mock.method(f.runtime.protection, "tick", () => {});
  // The flight's re-plan is not due for 90 s (an earlier attempt), so the release itself cannot plan.
  f.runtime.presence.policy.attempted(`${g.flightID}:plan`, f.clock.now, 90_000);
  let plan = null;
  advance(f, 300, { flightTick: tick, each: () => { if (g.warpPlan) { plan = g.warpPlan; return true; } return false; } });
  assert.ok(plan, `the wing re-plans: ${g.phase} ${g.lastError || ""}`);
  assert.equal(plan.finalPhase, "warping_to_gate",
    `the held gate leg, not the ALIGNING fallback: final=${plan.finalPhase} target=${plan.targetEntityID} reason=${g.lastTransitionReason}`);
});

// ---- Owner finding F1 R4 / b19 row 00 (SPEC-wing-cohesion-F1 fix 5, rows W3): a wing that decides to LEAVE leaves together by its
// escape plan. c1-weaker run 194633: an outmatched patrol wing aligning on its own patrol/tour warp kept that warp (the escape step
// only waited for it to land) and left by the patrol warp, not by its escape.
function leaveRow(t, setPlan, preyName = "Apocalypse") {
  const f = setup(t, { wingSize: 2, preyName });
  f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
  f.hit();
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  f.runtime.protection.callManager.reset();
  f.runtime.combatPilots.dropGrid(f.UTOPIA);   // no verdict carried over from an earlier case
  g.missionJourney = null;
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).manualOrder = null;
  setPlan(f, g);
  // The attacker's session names its ship, so the C1 check counts it on the grid.
  f.scene.sessions.set(999998, { characterID: f.OWNER, _space: { shipID: f.prey.itemID } });
  return f;
}
function leaveTogether(f, label) {
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  tick();
  assert.ok(hulls.some(h => pendingWarpOrder(f, h)), `${label}: precondition, the wing is aligning on its own warp`);
  f.prey.position = { x: hulls[0].position.x + 9_000, y: hulls[0].position.y, z: hulls[0].position.z };
  f.prey.bubbleID = hulls[0].bubbleID;   // on the wing's grid (C1 counts it)
  const before = f.lines.length;
  assert.equal(npc.noteNpcIncomingAggression(hulls[0], f.prey, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "leave",
    `${label}: 2 Caracals against an Apocalypse leave: ${f.lines.slice(before).filter(l => l.includes("[LivingPilot]")).join("\n")}`);
  leftTogether(f, label, before, tick);
}
// From the leave line on: every hull leaves by the escape plan, together, to one destination, nothing locked after it.
function leftTogether(f, label, before, tick) {
  const g = f.guard, hulls = hullsOf(f);
  const leaveAt = f.clock.now, startAt = new Map();
  const lockedAtLeave = hulls.map(h => Boolean(h.lockedTargets?.has?.(f.prey.itemID)));
  let lockedAfter = 0;
  const lockSeconds = [];
  advance(f, 90, { arm: true, flightTick: tick, each: () => {
    for (const h of hulls) {
      if (!startAt.has(h.itemID) && inActiveWarp(h)) startAt.set(h.itemID, f.clock.now);
      if (f.clock.now - leaveAt > 3_000 && h.lockedTargets?.has?.(f.prey.itemID)) { lockedAfter += 1; lockSeconds.push([h.itemID, (f.clock.now - leaveAt) / 1000, h.mode]); }
    }
  } });
  const after = f.lines.slice(before);
  const warps = after.filter(l => l.startsWith("[LivingWarp]") && l.includes(`flight=${g.flightID} `));
  assert.equal(warps.length, hulls.length, `${label}: one warp start per hull:\n${warps.join("\n")}`);
  assert.ok(warps.every(l => /sender=(fighter|flight)-escape /.test(l)), `${label}: every hull leaves by the escape plan:\n${warps.join("\n")}`);
  assert.equal(new Set(warps.map(l => l.match(/ to=(\S+)/)[1])).size, 1, `${label}: one destination:\n${warps.join("\n")}`);
  const times = [...startAt.values()];
  assert.equal(times.length, hulls.length, `${label}: every hull went into warp`);
  assert.ok(Math.max(...times) - Math.min(...times) <= 15_000, `${label}: within 15 s of each other`);
  assert.equal(after.filter(l => l.includes("sender=police-tour") || l.includes("sender=nbl-flee")).length, 0, `${label}: no tour or flee warp`);
  assert.equal(lockedAfter, 0, `${label}: no lock on the attacker after the leave line ` +
    JSON.stringify({ lockedAtLeave, first: lockSeconds.slice(0, 6), n: lockSeconds.length }));
}

test("W3 (a): a patrol wing aligning on its warp plan to the gate decides to leave: the whole wing leaves by its escape, together", { skip }, t => {
  const f = leaveRow(t, (f, g) => {
    g.phase = "aligning";
    g.warpPlan = { targetEntityID: f.gate.itemID, finalPhase: "warping_to_gate",
      orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: 0, issuedAtMs: 0,
        destinationPoint: { x: f.gate.position.x + 20_000 + i * 1_500, y: f.gate.position.y, z: f.gate.position.z } })) };
    g.nextTransitionAtMs = f.clock.now + 600_000;
  });
  leaveTogether(f, "transit");
});

test("W3 (b, row 00): a no-journey wing in gate_dwell that has just taken its tour warp decides to leave: it leaves by its escape, not the tour", { skip }, t => {
  const f = leaveRow(t, (f, g) => {
    g.phase = "gate_dwell";
    g.currentNodeIndex = 1;
    // The tour's warp to a stop (policeTour.dwell -> warpFlightTo, sender police-tour), issued as the shot lands.
    assert.equal(f.runtime.pilots.warpFlightTo(f.space, g, f.planet.itemID, 0, f.clock.now, "police-tour").success, true);
    for (const order of g.warpPlan.orders) order.issueAtMs = 0;
  });
  leaveTogether(f, "gate_dwell");
});

// SPEC-wing-cohesion-F1 ADDENDUM 1, W7 (a) (control by code): a wing that decides to leave asks for help -- one [LivingCall] open
// or join line naming the attacker with the wing as victim, plus a distress report -- and leaves together by its escape (W3 rule).
test("W7 (a): a patrol wing that decides to leave logs one help call with the wing as victim, files distress, and leaves together", { skip }, t => {
  const f = leaveRow(t, (f, g) => {
    g.phase = "aligning";
    g.warpPlan = { targetEntityID: f.gate.itemID, finalPhase: "warping_to_gate",
      orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: 0, issuedAtMs: 0,
        destinationPoint: { x: f.gate.position.x + 20_000 + i * 1_500, y: f.gate.position.y, z: f.gate.position.z } })) };
    g.nextTransitionAtMs = f.clock.now + 600_000;
  });
  const before = f.lines.length;
  const distress = [];
  const report = f.runtime.protection.report;
  t.mock.method(f.runtime.protection, "report", (flight, event, now) => {
    if (event?.source === "distress") distress.push(flight.flightID);
    return report.call(f.runtime.protection, flight, event, now);
  });
  leaveTogether(f, "W7a");
  const calls = f.lines.slice(before).filter(l => l.startsWith(`[LivingCall] flight=${f.guard.flightID} `) && / event=(open|join)( |$)/.test(l));
  assert.equal(calls.length, 1, `one help-call line for the leaving wing:\n${f.lines.slice(before).filter(l => l.startsWith("[LivingCall]")).join("\n")}`);
  assert.match(calls[0], new RegExp(` attacker=c${f.OWNER} `), "the call names the attacker");
  assert.deepEqual(distress, [f.guard.flightID], "one distress report for the wing");
});

// ---- SPEC-wing-reassess-F1c, row W7 (d): a patrol wing that chose FIGHT is ground down by the same attacker until the assess turns:
// it re-judges to leave (trigger=damage), calls once, files distress, and every free hull leaves together by its escape plan.
test("W7 (d): a patrol wing that chose FIGHT and is ground down re-judges to leave: one call + distress, the wing leaves together", { skip }, t => {
  // Isolation: the pilot decision log is one module-wide log, rate-limited per flight ID (6 lines a minute, same state once),
  // and every row's wing is "guard": earlier rows in this file would use up this row's log budget. Start it clean.
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  const f = leaveRow(t, (f, g) => { g.phase = "gate_dwell"; g.currentNodeIndex = 1; }, "Rifter");
  const g = f.guard, hulls = hullsOf(f), tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  const distress = [];
  const report = f.runtime.protection.report;
  t.mock.method(f.runtime.protection, "report", (flight, event, now) => {
    if (event?.source === "distress") distress.push(flight.flightID);
    return report.call(f.runtime.protection, flight, event, now);
  });
  tick();
  f.prey.position = { x: hulls[0].position.x + 9_000, y: hulls[0].position.y, z: hulls[0].position.z };
  f.prey.bubbleID = hulls[0].bubbleID;
  const before = f.lines.length;
  assert.equal(npc.noteNpcIncomingAggression(hulls[0], f.prey, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "2 Caracals against a Rifter fight");
  advance(f, 4, { arm: true, flightTick: tick });
  // The Rifter grinds the wing down to a tenth of its hulls (own 0.7 against the Rifter's 1.0).
  for (const h of hulls) h.conditionState = { ...(h.conditionState || {}), damage: 0.9, armorDamage: 0.9 };
  let leftAt = null;
  advance(f, 15, { arm: true, flightTick: tick, each: () => {
    npc.noteNpcIncomingAggression(hulls[0], f.prey, f.clock.now);
    if (f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS) === "leave") { leftAt = f.clock.now; return true; }
    return false;
  } });
  assert.ok(leftAt !== null, `the worn wing re-judges to leave within 15 s:\n${f.lines.slice(before).filter(l => l.includes("[LivingPilot]")).join("\n")}`);
  assert.ok(f.lines.slice(before).some(l => l.includes(`flight=${g.flightID} `) && l.includes("->leave") && l.includes("trigger=damage")),
    `leave line trigger=damage:\n${f.lines.slice(before).filter(l => l.includes("[LivingPilot]") || l.includes("[LivingCall]")).join("\n")}`);
  leftTogether(f, "W7d", before, tick);
  const calls = f.lines.slice(before).filter(l => l.startsWith(`[LivingCall] flight=${g.flightID} `) && / event=(open|join)( |$)/.test(l));
  assert.equal(calls.length, 1, `one help call:\n${f.lines.slice(before).filter(l => l.startsWith("[LivingCall]")).join("\n")}`);
  assert.deepEqual(distress, [g.flightID], "one distress report");
});

// CPL N3: a help-call wing redirects to the attacker's new grid with its drones conserved.
test("N3 drones: a help-call wing scoops at travel align start and relaunches after landing on the attacker", { skip }, t => {
  const f = callWing(t, { profileName: "jita_combat_standard_merlin_v1", role: "combat",
    preyName: "Rifter", nearGateMeters: 10_000 }, true);
  advance(f, 200, { arm: true, each: () => arrivedHere(f.guard) });
  assert.ok(arrivedHere(f.guard), "precondition: the real help-call wing arrived on its attacker's first grid");
  const actors = f.guard.actorIDs.map(id => f.state.actors[id]);
  const bay = [{ typeID: 2486, quantity: 5 }];
  for (const actor of actors) actor.droneBay = structuredClone(bay);
  const sweep = () => f.runtime.machines.syncFlightDroneEngagement(f.space, f.clock.now);
  advance(f, 30, { arm: true, each: () => {
    f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
    sweep();
    return actors.every(actor => actor.liveDroneEntityIDs?.length === 5);
  } });
  assert.ok(actors.every(actor => actor.liveDroneEntityIDs?.length === 5), "precondition: every help-call hull has drones out");
  const oldIDs = actors.flatMap(actor => actor.liveDroneEntityIDs);
  const logger = require("../src/utils/logger"), info = logger.info, starts = [];
  t.mock.method(logger, "info", (line, ...rest) => {
    if (String(line).startsWith("[LivingWarp] flight=guard ")) {
      const shipID = Number(String(line).match(/ ship=(\d+)/)?.[1]);
      const actor = actors.find(a => a.liveEntityID === shipID);
      starts.push({ line: String(line), left: [...f.scene.dynamicEntities.values()].filter(e => e.kind === "drone" &&
        (Number(e.controllerID) === shipID || actor?.liveDroneEntityIDs?.includes(e.itemID))).length });
    }
    return info.call(logger, line, ...rest);
  });
  // The call's redirect port uses journeys.divert. The player has landed on the far planet grid.
  f.runtime.combatPilots.releaseCombat(f.guard.flightID, "help-call-redirect-row");
  f.runtime.combatPilots.dropGrid(f.UTOPIA);
  for (const hull of hullsOf(f)) {
    hull.lockedTargets?.clear();
    hull.activeModuleEffects?.clear();
    const controller = npc.getControllerByEntityID(hull.itemID);
    controller.currentTargetID = 0; controller.preferredTargetID = 0;
    controller.lastAggressorID = 0; controller.lastAggressedAtMs = 0;
    controller.manualOrder = null;
  }
  const destination = { ...f.planet.position, x: f.planet.position.x + (f.planet.radius || 0) + 15_000 };
  assert.equal(f.scene.teleportDynamicEntityToPoint(f.prey, destination,
    { direction: { x: 1, y: 0, z: 0 } }).success, true);
  const ownerID = f.guard.missionJourney.ownerID;
  assert.equal(f.runtime.journeys.divert(f.guard.flightID, ownerID,
    { systemID: f.UTOPIA, anchorID: f.planet.itemID }, f.clock.now).success, true);
  let aligned = false, warped = false;
  for (let second = 0; second < 240; second++) {
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
    f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
    if (!aligned && f.guard.phase === "aligning") {
      aligned = true;
      assert.ok(oldIDs.every(id => !f.scene.getEntityByID(id)), "scooped at the help-call journey's align start");
      assert.equal(starts.length, 0, "align-start scoop happens before its first [LivingWarp] start");
    }
    warped ||= hullsOf(f).some(h => inActiveWarp(h));
    if (warped && arrivedHere(f.guard)) break;
  }
  console.log("N3_TRAVEL_EVIDENCE", JSON.stringify({ ownerID, phase: f.guard.phase,
    status: f.guard.missionJourney?.status, starts }));
  assert.equal(aligned, true, "the redirected help-call journey aligned");
  assert.equal(warped, true, "the redirected help-call journey really warped");
  assert.ok(arrivedHere(f.guard), "the help-call wing landed on its attacker's new grid");
  assert.ok(starts.length > 0 && starts.every(row => row.left === 0), "every help-call scoop precedes its matching warp start");
  // Item 14 natural timing (SPEC-b21-natural-engagement-timing s3; CPL + Test Orch ruling 07 Nov): landing after the
  // redirect is a new opening. A hull's first legal sweep is the first one where it holds a real lock on the attacker;
  // its drones wait 600-1200 ms from there, >= 200 ms after the hull's own previous phase and >= 600 ms after the
  // previous hull's launch. The deadline and own phase come from the hull's native record (engagementTiming.inspect,
  // read-only). Sweep on every 250 ms native tick; a launch can only land on a tick, so upper bounds add SWEEP_MS.
  const DRONE_WAIT_MIN_MS = 600, DRONE_WAIT_MAX_MS = 1200, HULL_GAP_MS = 600, OWN_PHASE_GAP_MS = 200, SWEEP_MS = 250;
  const legalAt = new Map(), launchedAt = new Map(), readyAt = new Map(), ownPhaseAt = new Map(), firstPhaseAt = new Map();
  const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  // A hull's first phase after landing (engagementTiming lastPhaseAtMs going from null to a time). A hull whose drones are
  // its FIRST phase also waits for the wing's hull slot, >= 600 ms after the previous hull's first phase
  // (engagementTiming.available: flight.hullAtMs). Since port 261115.2 a hull can reach its drones before its point.
  const noteFirstPhases = () => {
    for (const actor of actors) if (!firstPhaseAt.has(actor)) {
      const at = timing.inspect(npc.getControllerByEntityID(actor.liveEntityID))?.lastPhaseAtMs;
      if (Number.isFinite(at)) firstPhaseAt.set(actor, at);
    }
  };
  // The wing's tackler arms its drone wait only once its point is held (droneRuntime prepareLivingDroneOpening: the
  // tackler points first), so its first legal sweep is the first with the lock AND the point.
  const tackle = require("../src/space/npc/npcTackle");
  const combatPort = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const waitsForPoint = hull => tackle.isActiveTackler(hull) && tackle.hasPoint(hull) &&
    !tackle.isPointHeld(hull, f.prey.itemID, (e, id) => combatPort.effect(e, id));
  const pacedSweep = () => {
    noteFirstPhases();
    for (const actor of actors) {
      const hull = f.scene.getEntityByID(actor.liveEntityID);
      if (!legalAt.has(actor) && hull && f.scene.getTargetsForEntity(hull).includes(f.prey.itemID) &&
        !waitsForPoint(hull)) legalAt.set(actor, f.clock.now);
    }
    for (const actor of actors) if (!launchedAt.has(actor))
      ownPhaseAt.set(actor, timing.inspect(npc.getControllerByEntityID(actor.liveEntityID))?.lastPhaseAtMs);
    sweep();
    for (const actor of actors) if (!launchedAt.has(actor) && actor.liveDroneEntityIDs?.length === 5) {
      launchedAt.set(actor, f.clock.now);
      // The hull's own native opening record: the drone deadline it armed (read-only snapshot).
      readyAt.set(actor, timing.inspect(npc.getControllerByEntityID(actor.liveEntityID))?.droneAtMs);
    }
    noteFirstPhases();
    return launchedAt.size === actors.length;
  };
  const landedAt = f.clock.now;
  f.runtime.protection.tick(f.clock.now);
  pacedSweep();
  assert.ok(actors.every(actor => !actor.liveDroneEntityIDs?.length), "no relaunch on the first sweep after landing: travel cannot pre-age the drone phase");
  for (let tick = 1; tick <= 60; tick++) {
    f.clock.now += SWEEP_MS;
    f.scene.tick(f.clock.now);
    npc.tickScene(f.scene, f.clock.now);
    f.scene.processStargateJumpCloakExpirations(f.clock.now);
    if (tick % 4 === 0) {
      f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
      f.runtime.machines.syncHostilityPostures(f.space, f.clock.now);
      f.runtime.protection.tick(f.clock.now);
    }
    if (pacedSweep()) break;
  }
  // The 60-tick (15 s) loop is only a bound on waiting; the contract is the per-hull window below.
  const window = actors.map(actor => ({ actorID: actor.actorID, lockedAt: legalAt.get(actor),
    readyAt: readyAt.get(actor), ownPhaseAt: ownPhaseAt.get(actor), launchedAt: launchedAt.get(actor),
    // Drones as the hull's first phase: the latest other hull's first phase before it, + 600 ms.
    hullSlotAt: Number.isFinite(ownPhaseAt.get(actor)) ? null : Math.max(-Infinity, ...actors
      .filter(other => other !== actor && firstPhaseAt.get(other) < launchedAt.get(actor))
      .map(other => firstPhaseAt.get(other) + HULL_GAP_MS)) }))
    .sort((a, b) => (a.launchedAt ?? Infinity) - (b.launchedAt ?? Infinity));
  window.forEach((row, index) => { row.gapMs = index ? row.launchedAt - window[index - 1].launchedAt : null; });
  console.log("N3_RELAUNCH_EVIDENCE", JSON.stringify({ landedAt, window }));
  for (const [index, row] of window.entries()) {
    const at = `${row.actorID} L=${row.lockedAt} R=${row.launchedAt} R-L=${row.launchedAt - row.lockedAt} ready-L=${row.readyAt - row.lockedAt} ownPhase-L=${row.ownPhaseAt - row.lockedAt} hullSlot-L=${row.hullSlotAt - row.lockedAt} gap=${row.gapMs}`;
    assert.ok(Number.isFinite(row.lockedAt), `(1) real lock on the actual attacker observed after landing: ${at}`);
    assert.ok(Number.isFinite(row.launchedAt), `(3) all 5 drones relaunched: ${at}`);
    assert.ok(row.readyAt - row.lockedAt >= DRONE_WAIT_MIN_MS && row.readyAt - row.lockedAt <= DRONE_WAIT_MAX_MS,
      `(2) the drone wait armed at the first legal sweep is 600-1200 ms: ${at}`);
    assert.ok(row.launchedAt >= row.readyAt && row.launchedAt - row.lockedAt >= DRONE_WAIT_MIN_MS,
      `(2) relaunch no earlier than its wait and L + 600 ms: ${at}`);
    if (index) assert.ok(row.gapMs >= HULL_GAP_MS, `(2) later hull keeps >= 600 ms after the previous relaunch: ${at}`);
    const due = Math.max(row.readyAt, (Number.isFinite(row.ownPhaseAt) ? row.ownPhaseAt : -Infinity) + OWN_PHASE_GAP_MS,
      index ? window[index - 1].launchedAt + HULL_GAP_MS : -Infinity, row.hullSlotAt ?? -Infinity);
    assert.ok(row.launchedAt <= due + SWEEP_MS,
      `(2) relaunch on the first tick after max(deadline, own phase + 200, previous + 600): ${at}`);
  }
  assert.ok(actors.flatMap(actor => actor.liveDroneEntityIDs).every(id =>
    f.scene.getEntityByID(id)?.droneCombat?.targetID === f.prey.itemID), "relaunched at the call's actual attacker");
  const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
  for (const actor of actors) assert.deepEqual(condition.droneBay(actor), bay, "no drone stock lost on help-call travel");
});
