"use strict";
// b20 landed-position-sync (SPEC-b20-landed-position-sync-20261104, IPL 18cdfc64 ruling after step 0; owner Z30S-A 04 Nov 14:20 ):
// a scram held at 14-25 km on an LU hull that had just landed. Step 0 (EVIDENCE-b20-landed-position-sync-step0-20261104) proved the
// cause at packet level: the landing batch (SetBallPosition + Stop) of a sessionless hull is stamped 4 ticks ahead, its next order
// 1 tick ahead, so an order within ~3 s of landing reached the client stamped before the Stop; the client played the order, then the
// Stop, and parked the ball while the server flew. Rows: R-S2b (LU hull's first order after landing stamped after its Stop, every
// observer, real police wing + orders at +1/+3/+5 s), C1 stock NPC unchanged, C2 player warp unchanged, C3 no added delay later and
// no packets without an observer, C4 command warp-in unchanged.
// Real-scene setup copied from b20-fight-wing-range livingFightWingRangeWorld.test.js (f7153d8c).
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
// 261028: skipped. Its subject, contractDispatch's stamp after a sessionless hull's landing batch, is gone with the retail Destiny
// tick: a warp drop sends no SetBallPosition + Stop batch (scene/evolve.js handleWarpDropped), so no order can be stamped before it.
const skip = "261028: the landing batch these rows stamp against no longer exists";


// The hostility pass keeps its next-run time across tests, and scenes never run backwards: every setup starts later than the last.
let clockBase = 1_800_000_000_000;
function setup(t, { role = "police", profileName = "jita_police_standard_caracal_v1", profiles = null, preyName = "Confessor", wingSize = 2,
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
    actor(`${name}-${i}`, (profiles && profiles[i]) || profileName, POLICE, name, { role, currentSystemID: HOME })));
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
const arrivedHere = g => g.missionJourney?.status === "arrived" && g.materialized === true;

function callWing(t, options, arm) {
  const f = setup(t, { wingSize: 4, ...options });
  if (arm) f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
  f.hit();
  return f;
}
// ---- b20 fight-wing-range rows ------------------------------------------------------------------------------------------------
// The 1516 shape: Ares tackler, 2 Vigilant, Exequror logi (3 x Medium Remote Armor Repairer I, LU Fights).
const WING_1516 = ["lore_gallente_tackler_one_per_wing_experienced_ares_v1_tackler",
  "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
  "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
  "lore_gallente_police_escort_competent_exequror_v1"];
const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
const shootHull = (f, hull) => npc.noteNpcIncomingAggression(hull, f.prey, f.clock.now);
const inWarpFlag = h => String(h.mode || "").toUpperCase() === "WARP" || Boolean(h.pendingWarp || h.warpState || h.sessionlessWarpIngress);
const between = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const leashOf = c => Number({ ...(c.behaviorProfile || {}), ...behaviorLoop.normalizeBehaviorOverrides(c.behaviorOverrides) }.leashRangeMeters) || 0;

// Per-hull state the step-0 report reads (test-side probe; no src diag needed to read it).
function probe(f, h) {
  const c = npc.getControllerByEntityID(h.itemID) || {};
  const home = c.homePosition;
  const leash = leashOf(c);
  const active = h.activeModuleEffects instanceof Map ? [...h.activeModuleEffects.values()] : [];
  return { id: h.itemID, type: h.typeID, inWarp: inWarpFlag(h), mode: h.mode,
    homeKm: home ? Math.round(between(h.position, home) / 100) / 10 : null, leashKm: leash / 1000,
    beyondLeash: Boolean(home && leash > 0 && between(h.position, home) > leash && !c.manualOrder),
    owns: policy.flightOwnsMovement(h, f.clock.now), lease: Number(h.flightTravelUntilMs) > f.clock.now,
    c1Fight: h.c1Fight === true, escape: h.combatEscape === true, cur: c.currentTargetID || 0, pref: c.preferredTargetID || 0,
    locked: h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID), activeOnPrey: active.filter(e => Number(e.targetID) === f.prey.itemID).length,
    km: Math.round(between(h.position, f.prey.position) / 100) / 10 };
}

// The wing stands on the planet grid; its plan warps it to the patrol's gate home, where the attacker waits. The tackler's order
// goes first, the mates' 3 s later, so the tackler lands first and is shot while its three mates are still in warp (Z30S-A).

// ---- b20 landed-position-sync rows ----------------------------------------------------------------------------------------------
const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
const MOVE_ORDER = new Set(["Orbit", "FollowBall", "GotoPoint", "GotoDirection"]);
const argID = args => (Array.isArray(args) ? Number(typeof args[0] === "bigint" ? args[0] : args[0]) : 0);

// A recording observer session for a ship of the scene: every destiny update it is sent, unpacked, with the clock time.
function recordObserver(scene, ship, clock, clientID) {
  const obs = { clientID, characterID: ship.session && ship.session.characterID || 0, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: scene.systemID, shipID: ship.itemID, visibleDynamicEntityIDs: new Set() } };
  scene.sessions.set(clientID, obs);
  ship.session = obs;
  const sent = [];
  const orig = scene.sendDestinyUpdates;
  scene.sendDestinyUpdates = function (recipient, updates, wait, options = {}) {
    if (recipient === obs) {
      for (const update of updates) {
        const packaged = inspectPackagedActionPayload(update.payload);
        const list = packaged ? packaged.actions.map(([stamp, payload]) => ({ stamp, name: String(payload[0]), args: payload[1] }))
          : [{ stamp: update.stamp, name: String(update.payload && update.payload[0]), args: update.payload && update.payload[1] }];
        for (const u of list) sent.push({ at: clock(), ...u });
      }
      options.onDeliveryCommit?.({ highestStamp: updates[0] && updates[0].stamp });
      return updates[0] && updates[0].stamp;
    }
    return orig.call(this, recipient, updates, wait, options);
  };
  return { obs, sent, restore: () => { scene.sendDestinyUpdates = orig; scene.sessions.delete(clientID); } };
}

// Per hull: the landing Stop the observer got, and the first move order after it.
function landingOrder(sent, id) {
  const mine = sent.filter(u => argID(u.args) === id);
  const stop = mine.find(u => u.name === "Stop");
  const order = stop ? mine.find(u => u.at > stop.at && MOVE_ORDER.has(u.name)) : null;
  return { stop, order, names: mine.map(u => u.name) };
}

// The step-0 scene: the 1516 police wing flies a plan warp to the gate grid where the Jaguar waits (A: from the planet grid, so the
// observer first gets the balls in warp; B: from 1,500 km off the gate, same grid). Mates leave 1 s after the tackler.
function wingLanding(t, onGrid, { holdMs = 15_000 } = {}) {
  const f = callWing(t, { profiles: WING_1516, preyName: "Jaguar", wingSize: 4 }, true);
  advance(f, 60, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  f.runtime.protection.callManager.reset();
  g.missionJourney = null;
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).manualOrder = null;
  g.currentNodeIndex = 1;
  const gate = f.scene.staticEntities.find(e => e.kind === "stargate" && Number(e.destinationSolarSystemID) === f.HOME);
  const land = i => ({ x: gate.position.x + 20_000 + i * 1_500, y: gate.position.y, z: gate.position.z });
  const startAt = i => onGrid ? { x: gate.position.x - 1_500_000, y: gate.position.y, z: gate.position.z + 2_000 + i * 1_500 }
    : { x: f.spot.x + 3_000 + i * 1_500, y: f.spot.y, z: f.spot.z + 2_000 };
  hullsOf(f).forEach((h, i) => assert.equal(f.scene.teleportDynamicEntityToPoint(h, startAt(i), { direction: { x: 1, y: 0, z: 0 } }).success, true));
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).homePosition = { ...h.position };
  f.prey.position = { x: land(0).x + 9_000, y: land(0).y, z: land(0).z + 3_000 };
  f.scene.reconcileEntityPublicGrid(f.prey);
  const o = recordObserver(f.scene, f.prey, () => f.clock.now, 999997);
  t.after(o.restore);
  advance(f, 2, {});
  const ids = hullsOf(f).map(h => h.itemID);
  assert.equal(ids.every(id => o.obs._space.visibleDynamicEntityIDs.has(id)), onGrid, "observer has the balls before the warp only on grid");
  g.phase = "aligning";
  g.warpPlan = { targetEntityID: gate.itemID, finalPhase: "warping_to_gate",
    orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: i === 0 ? f.clock.now : f.clock.now + 1_000, issuedAtMs: 0,
      destinationPoint: land(i) })) };
  g.nextTransitionAtMs = f.clock.now + 600_000;
  const tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  const landedAt = new Map(); const warped = new Set();
  const track = new Map(ids.map(id => [id, []])); const landedState = new Map();
  advance(f, 180, { arm: true, flightTick: tick, each: () => {
    for (const h of hullsOf(f)) {
      if (h.mode === "WARP") warped.add(h.itemID);
      if (warped.has(h.itemID) && !inWarpFlag(h) && !landedAt.has(h.itemID)) {
        landedAt.set(h.itemID, f.clock.now);
        landedState.set(h.itemID, { maxVelocity: h.maxVelocity, mass: h.mass, inertia: h.inertia, agility: h.agility,
          alignTime: h.alignTime, maxAccelerationTime: h.maxAccelerationTime, radius: h.radius, typeID: h.typeID });
      }
      track.get(h.itemID)?.push({ ms: f.clock.now, pos: { ...h.position }, mode: h.mode });
    }
    return landedAt.size === ids.length && [...landedAt.values()].every(at => f.clock.now - at >= holdMs);
  } });
  assert.equal(landedAt.size, ids.length, "precondition: every hull landed from its plan warp");
  return { f, ids, sent: o.sent, landedAt, landedState, track };
}

for (const onGrid of [false, true]) {
  test(`R-S2b (Z30S-A 1516, warp started ${onGrid ? "on" : "off"} the observer's grid): each LU hull's first move order after landing is stamped after its landing Stop`, { skip }, t => {
    const { ids, sent } = wingLanding(t, onGrid);
    const rows = ids.map(id => ({ id, ...landingOrder(sent, id) }));
    for (const row of rows) {
      assert.ok(row.stop, `hull ${row.id}: the observer gets the landing Stop (${row.names.join(",")})`);
      assert.ok(row.order, `hull ${row.id}: the wing takes a move order on the grid after landing (${row.names.join(",")})`);
    }
    const parked = rows.filter(row => !(row.order.stamp > row.stop.stamp))
      .map(row => `${row.id}: Stop st=${row.stop.stamp} ${row.order.name} st=${row.order.stamp}`);
    assert.deepEqual(parked, [], "an order stamped at or before the landing Stop is played first by the client, which then parks the ball");
  });
}

// Engine scene (Jita): one hull, 3 AU/s, warps to a gate grid where a player waits; the observer first gets the ball in warp.
// kind: "lu" (livingUniverseFlightID), "npc" (stock sessionless), "ingress" (stock command warp-in contract, npcRuntime ~372).
function engineLanding(t, { kind, orderAfterMs = null, observer = true, playerOffset = 12_000 }) {
  const space = require("../src/space/runtime");
  const NOW = (clockBase += 3_600_000);
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const scene = space.ensureScene(30000142);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gate = scene.staticEntities.find(e => e.kind === "stargate");
  const dest = { x: gate.position.x + 20_000, y: gate.position.y, z: gate.position.z };
  const start = { x: gate.position.x - 19_723_000_000, y: gate.position.y, z: gate.position.z + 3_000_000_000 };
  const ship = (itemID, over) => ({ itemID, typeID: 24688, groupID: 27, categoryID: 6, kind: "ship", nativeNpc: true,
    systemID: 30000142, mode: "STOP", velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 }, targetEntityID: 0,
    speedFraction: 0, maxVelocity: 300, mass: 1e8, agility: 0.5, inertia: 0.5, alignTime: 5, warpSpeedAU: 3, radius: 60,
    movementSerial: 1, movementEpoch: 1, lockedTargets: new Map(), pendingTargetLocks: new Map(), targetedBy: new Set(),
    activeModuleEffects: new Map(), moduleReactivationLocks: new Map(), ...over });
  const h = ship(990200029100 + (clockBase / 3_600_000 % 50), { position: { ...start }, targetPoint: { ...start } });
  if (kind === "lu") h.livingUniverseFlightID = "landed-sync-flight";
  scene.dynamicEntities.set(h.itemID, h);
  scene.reconcileEntityPublicGrid(h);
  const player = ship(h.itemID + 90, { nativeNpc: false, position: { x: dest.x + playerOffset, y: dest.y, z: dest.z } });
  scene.dynamicEntities.set(player.itemID, player);
  scene.reconcileEntityPublicGrid(player);
  const o = observer ? recordObserver(scene, player, () => simNow, 3391) : null;
  const calls = [];
  const origSend = scene.sendDestinyUpdates;
  if (!observer) scene.sendDestinyUpdates = function (...args) { calls.push(args); return origSend.apply(this, args); };
  t.after(() => {
    if (o) o.restore(); else scene.sendDestinyUpdates = origSend;
    for (const e of [h, player]) if (scene.dynamicEntities.has(e.itemID)) { e.session = null; scene.removeDynamicEntity(e.itemID, { broadcast: false, persistSpaceState: false }); }
    assert.equal([h, player].every(e => !scene.dynamicEntities.has(e.itemID)), true, "test hulls removed");
  });
  scene.tick(simNow);
  const result = kind === "ingress"
    ? scene.startSessionlessWarpIngress(h, dest, { forceImmediateStart: true, broadcastWarpStartToVisibleSessions: true,
      useNativeWarpProfile: true, suppressCompletionStopUpdates: true, ignoreWarpDisruptionField: true })
    : space.warpDynamicEntityToPoint(30000142, h.itemID, dest, { targetEntityID: gate.itemID,
      ignoreWarpDisruptionField: true, forceImmediateStart: false, warpSender: "flight-plan" });
  assert.equal(result && result.success, true, String(result && result.errorMsg));
  let landedAt = null; let orderStamp = null; let orderCurrentStamp = null; let wasWarp = false;
  for (let ms = NOW + 250; ms <= NOW + 180_000; ms += 250) {
    simNow = ms;
    scene.tick(ms);
    if (h.mode === "WARP") wasWarp = true;
    if (landedAt === null && wasWarp && h.mode !== "WARP" && !h.warpState && !h.pendingWarp) landedAt = ms;
    if (landedAt !== null && orderAfterMs !== null && ms === landedAt + orderAfterMs) {
      orderCurrentStamp = scene.getCurrentDestinyStamp(ms);
      assert.notEqual(scene.orbitShipEntity(h, player.itemID, 5_000), false, "the orbit order is taken");
    }
    if (landedAt !== null && ms >= landedAt + (orderAfterMs || 0) + 2_000) break;
  }
  assert.ok(landedAt !== null, "precondition: the hull landed");
  const row = o ? landingOrder(o.sent, h.itemID) : {};
  const firstOrder = o ? o.sent.find(u => argID(u.args) === h.itemID && u.at >= landedAt && MOVE_ORDER.has(u.name)) : null;
  if (firstOrder) orderStamp = firstOrder.stamp;
  return { ...row, orderStamp, orderLead: orderStamp !== null && orderCurrentStamp !== null ? orderStamp - orderCurrentStamp : null,
    calls, landedAt, names: row.names || [], scene, hull: h, player, clock: { get: () => simNow, set: v => { simNow = v; } } };
}

for (const afterMs of [1_000, 3_000, 5_000]) {
  test(`R-S2b: an LU hull ordered ${afterMs / 1000} s after landing -> the order reaches the observer stamped after the landing Stop`, { skip }, t => {
    const row = engineLanding(t, { kind: "lu", orderAfterMs: afterMs });
    assert.ok(row.stop && row.order, `the observer gets the landing Stop and the order (${row.names.join(",")})`);
    assert.ok(row.order.stamp > row.stop.stamp, `Orbit st=${row.order.stamp} must come after the landing Stop st=${row.stop.stamp}`);
  });
}

test("C3: an LU hull ordered 5 s after landing (landing batch already played) keeps the stock order stamp, no added delay", { skip }, t => {
  const lu = engineLanding(t, { kind: "lu", orderAfterMs: 5_000 });
  const stock = engineLanding(t, { kind: "npc", orderAfterMs: 5_000 });
  assert.ok(lu.orderLead !== null && stock.orderLead !== null, "both orders reach the observer");
  assert.equal(lu.orderLead, stock.orderLead, "same lead over the current stamp as a stock NPC order");
});

test("C1: a stock NPC (no LU flight) ordered 1 s after landing keeps its stock stamps (stock case is a separate item)", { skip }, t => {
  const stock = engineLanding(t, { kind: "npc", orderAfterMs: 1_000 });
  const late = engineLanding(t, { kind: "npc", orderAfterMs: 5_000 });
  assert.ok(stock.stop && stock.order, "stock landing batch and order reach the observer");
  assert.equal(stock.orderLead, late.orderLead, "a stock order has the same lead over the current stamp right after landing as later");
  assert.ok(stock.order.stamp <= stock.stop.stamp, "unchanged stock behaviour: the order is still stamped at or before the landing Stop");
});

test("C4: a stock command warp-in (suppressCompletionStopUpdates) sends no landing Stop and its order keeps the stock stamp", { skip }, t => {
  const ingress = engineLanding(t, { kind: "ingress", orderAfterMs: 1_000 });
  const late = engineLanding(t, { kind: "npc", orderAfterMs: 5_000 });
  assert.equal(ingress.names.includes("Stop"), false, "no landing Stop for a command warp-in");
  assert.ok(ingress.orderLead !== null, "the order reaches the observer");
  assert.equal(ingress.orderLead, late.orderLead, "stock order lead");
});

test("C3: an LU hull that lands and is ordered with no observer session sends no destiny update", { skip }, t => {
  const row = engineLanding(t, { kind: "lu", orderAfterMs: 1_000, observer: false });
  assert.equal(row.calls.length, 0, "nothing is sent without a session that has the ball");
});

test("C2: a player's warp landing sends the observer no landing Stop or position (Carbon owns the dropout)", { skip }, t => {
  const space = require("../src/space/runtime");
  const NOW = (clockBase += 3_600_000);
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const scene = space.ensureScene(30000142);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gate = scene.staticEntities.find(e => e.kind === "stargate");
  const dest = { x: gate.position.x + 20_000, y: gate.position.y, z: gate.position.z };
  const ship = (itemID, position) => ({ itemID, typeID: 24688, groupID: 27, categoryID: 6, kind: "ship", nativeNpc: false,
    systemID: 30000142, mode: "STOP", position, targetPoint: { ...position }, velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    targetEntityID: 0, speedFraction: 0, maxVelocity: 300, mass: 1e8, agility: 0.5, inertia: 0.5, alignTime: 5, warpSpeedAU: 3,
    radius: 60, movementSerial: 1, movementEpoch: 1, lockedTargets: new Map(), pendingTargetLocks: new Map(), targetedBy: new Set(),
    activeModuleEffects: new Map(), moduleReactivationLocks: new Map() });
  const pilotShip = ship(990200039100, { x: gate.position.x - 19_723_000_000, y: gate.position.y, z: gate.position.z + 3_000_000_000 });
  const watcher = ship(990200039190, { x: dest.x + 12_000, y: dest.y, z: dest.z });
  for (const e of [pilotShip, watcher]) { scene.dynamicEntities.set(e.itemID, e); scene.reconcileEntityPublicGrid(e); }
  const pilot = { clientID: 3392, characterID: 140000002, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: 30000142, shipID: pilotShip.itemID, visibleDynamicEntityIDs: new Set() } };
  pilotShip.session = pilot;
  scene.sessions.set(pilot.clientID, pilot);
  const o = recordObserver(scene, watcher, () => simNow, 3393);
  t.after(() => {
    o.restore(); scene.sessions.delete(pilot.clientID);
    for (const e of [pilotShip, watcher]) if (scene.dynamicEntities.has(e.itemID)) { e.session = null; scene.removeDynamicEntity(e.itemID, { broadcast: false, persistSpaceState: false }); }
    assert.equal([pilotShip, watcher].every(e => !scene.dynamicEntities.has(e.itemID)), true, "test hulls removed");
  });
  scene.tick(simNow);
  assert.equal(scene.warpToPoint(pilot, dest, {}).success, true);
  let landed = null; let wasWarp = false;
  for (let ms = NOW + 250; ms <= NOW + 180_000; ms += 250) {
    simNow = ms; scene.tick(ms);
    if (pilotShip.mode === "WARP") wasWarp = true;
    if (landed === null && wasWarp && pilotShip.mode !== "WARP" && !pilotShip.warpState) landed = ms;
    if (landed !== null && ms >= landed + 3_000) break;
  }
  assert.ok(landed !== null, "precondition: the player landed");
  const names = o.sent.filter(u => argID(u.args) === pilotShip.itemID).map(u => u.name);
  assert.ok(o.obs._space.visibleDynamicEntityIDs.has(pilotShip.itemID), "the observer has the player's ball " + JSON.stringify([...scene.dynamicEntities.keys()].filter(id => String(id).startsWith("9902000"))));
  assert.deepEqual(names.filter(n => n === "Stop" || n === "SetBallPosition"), [], "no landing Stop/position for a player warp");
});

// R-S2c: replay what the observer was sent for each hull through the engine's own movement integrator (advanceMovement): the client
// ball starts at the landing SetBallPosition, plays each update when its stamp comes up (never before it arrived) and is flown by
// the same solver as the server; physical values the client gets from AddBalls/SetMaxSpeed are taken from the server hull.
// What it proves: the client ball is never parked while the server hull flies (mode at +10/+30/+60 s), and the overview range (the
// ball's distance to the observer's ship) is within 1 km of the server's at +1 s and +60 s. The replay cannot prove IPL's 500 m:
// the absolute position is not comparable (two solvers on the same orbit drift apart in phase, km by +60 s), and the range of a hull
// that was never overridden already differs by ~0.7 km at +60 s (replay floor). The live gridcheck R-S2 keeps the 500 m bound.
const num = v => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : (v && typeof v === "object" && Number.isFinite(Number(v.value)) ? Number(v.value) : NaN));
function replayClientBall(f, id, sent, landedAt, state, untilMs) {
  const { advanceMovementForTesting } = f.space._testing;
  const updates = sent.filter(u => argID(u.args) === id).map((u, order) => ({ ...u, order }));
  const landing = updates.find(u => u.name === "SetBallPosition" && u.at >= landedAt);
  assert.ok(landing, `hull ${id}: the observer got its landing position`);
  const ball = { itemID: id + 7_000_000, kind: "ship", nativeNpc: true, systemID: f.UTOPIA, mode: "STOP", speedFraction: 0,
    position: { x: num(landing.args[1]), y: num(landing.args[2]), z: num(landing.args[3]) }, velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 }, targetPoint: null, targetEntityID: 0, ...state, lockedTargets: new Map(), pendingTargetLocks: new Map(),
    targetedBy: new Set(), activeModuleEffects: new Map(), moduleReactivationLocks: new Map() };
  ball.targetPoint = { ...ball.position };
  const pending = updates.filter(u => u.order >= landing.order).sort((a, b) => a.stamp - b.stamp || a.order - b.order);
  const quiet = { broadcast: false };
  const play = u => {
    const a = u.args;
    switch (u.name) {
      case "SetBallPosition": ball.position = { x: num(a[1]), y: num(a[2]), z: num(a[3]) }; break;
      case "SetBallVelocity": ball.velocity = { x: num(a[1]), y: num(a[2]), z: num(a[3]) }; break;
      case "SetSpeedFraction": ball.speedFraction = num(a[1]); break;
      case "SetMaxSpeed": ball.maxVelocity = num(a[1]); break;
      case "Stop": ball.mode = "STOP"; ball.speedFraction = 0; ball.targetEntityID = 0; ball.targetPoint = { ...ball.position }; break;
      case "Orbit": f.scene.orbitShipEntity(ball, num(a[1]), num(a[2]), quiet); break;
      case "FollowBall": f.scene.followShipEntity(ball, num(a[1]), num(a[2]), quiet); break;
      case "GotoPoint": f.scene.gotoDynamicEntityPoint(ball, { x: num(a[1]), y: num(a[2]), z: num(a[3]) }, quiet); break;
      default: break;
    }
  };
  const positions = new Map();
  for (let ms = landing.at; ms <= untilMs; ms += 250) {
    const current = f.scene.getCurrentDestinyStamp(ms);
    while (pending.length && pending[0].stamp <= current && pending[0].at <= ms) play(pending.shift());
    advanceMovementForTesting(ball, f.scene, 0.25, ms + 250);
    positions.set(ms + 250, { ...ball.position, mode: ball.mode });
  }
  return positions;
}

for (const onGrid of [false, true]) {
  test(`R-S2c (Z30S-A 1516, warp started ${onGrid ? "on" : "off"} the grid): the client ball replayed from the observer's packets is never parked while the server flies and shows the server's range to the observer (1 km at +1 s and +60 s)`, { skip }, t => {
    const { f, ids, sent, landedAt, landedState, track } = wingLanding(t, onGrid, { holdMs: 61_000 });
    const off = [];
    const report = [];
    for (const id of ids) {
      const at = landedAt.get(id);
      const client = replayClientBall(f, id, sent, at, landedState.get(id), at + 61_000);
      for (const [dt, bound] of [[1_000, 1_000], [10_000, Infinity], [20_000, Infinity], [30_000, Infinity], [60_000, 1_000]]) {
        const server = track.get(id).find(s => s.ms === at + dt);
        const ball = client.get(at + dt);
        assert.ok(server && ball, `hull ${id}: samples at +${dt / 1000} s`);
        const serverRange = between(server.pos, f.prey.position), clientRange = between(ball, f.prey.position);
        const gap = Math.round(Math.abs(serverRange - clientRange));
        report.push(`${id}+${dt / 1000}s=${gap}m(${server.mode}/${ball.mode} pos${Math.round(between(server.pos, ball))})`);
        if (dt >= 10_000 && server.mode !== "STOP" && ball.mode === "STOP") off.push(`${id} +${dt / 1000} s: client ball parked, server ${server.mode}`);
        if (gap > bound) off.push(`${id} +${dt / 1000} s: overview ${Math.round(clientRange)} m, server ${Math.round(serverRange)} m (server ${server.mode}, client ${ball.mode})`);
      }
    }
    t.diagnostic(report.join(" "));
    assert.deepEqual(off, [], "the observer's ball must fly with the server hull");
  });
}

// R-S3 (server side): a cold True Sansha scram (11,250 m, no falloff) held by the player on a just-landed LU hull that sits still;
// the player flies straight out at 300 m/s to 20 km. Every 5 s cycle end re-checks the SERVER surface distance (stock
// refreshHostileModuleState with the scene's own callbacks): it holds up to 11,250 m and stops at the first cycle end past it.
test("R-S3 (server): a cold scram on a just-landed LU hull stops at the first cycle end past 11.25 km of server distance", { skip }, t => {
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const { buildHostileModuleRuntimeCallbacks } = require("../src/space/runtime/moduleRuntimeCallbacks");
  const { scene, hull, player, clock, landedAt } = engineLanding(t, { kind: "lu", playerOffset: 4_000 });
  assert.equal(hull.mode, "STOP", "the hull sits still after landing");
  const callbacks = buildHostileModuleRuntimeCallbacks(scene);
  const away = (() => { const d = { x: player.position.x - hull.position.x, y: player.position.y - hull.position.y, z: player.position.z - hull.position.z };
    const l = Math.hypot(d.x, d.y, d.z); return { x: d.x / l, y: d.y / l, z: d.z / l }; })();
  const effectState = { hostileModuleEffect: true, hostileFamily: "warpScrambler", hostileMaxRangeMeters: 11_250, hostileFalloffMeters: 0,
    hostileStrengthValue: 2, targetID: hull.itemID, moduleID: 990200049001 };
  const cycles = [];
  let ms = clock.get();
  for (let cycle = 1; cycle <= 40; cycle += 1) {
    for (let q = 0; q < 20; q += 1) {
      ms += 250; clock.set(ms);
      player.position = { x: player.position.x + away.x * 75, y: player.position.y + away.y * 75, z: player.position.z + away.z * 75 };
      scene.tick(ms);
    }
    const surface = callbacks.getEntitySurfaceDistance(player, hull);
    const result = hostile.refreshHostileModuleState({ scene, sourceEntity: player, targetEntity: hull, effectState, nowMs: ms, callbacks });
    cycles.push({ cycle, surface: Math.round(surface), held: result.success === true, reason: result.errorMsg || null });
    if (!result.success || surface > 20_000) break;
  }
  t.diagnostic(JSON.stringify({ landedAt, cycles }));
  const firstPast = cycles.find(c => c.surface > 11_251);
  assert.ok(firstPast, "the player got past 11.25 km");
  assert.ok(cycles.filter(c => c.surface <= 11_251).length >= 3, "several cycles inside 11.25 km");
  assert.ok(cycles.filter(c => c.surface <= 11_251).every(c => c.held), "every cycle end inside 11.25 km holds");
  assert.equal(firstPast.held, false, `the scram stops at the first cycle end past 11.25 km (server ${firstPast.surface} m)`);
  assert.equal(firstPast.reason, "TARGET_OUT_OF_RANGE");
  assert.equal(cycles[cycles.length - 1], firstPast, "nothing holds after it");
});
