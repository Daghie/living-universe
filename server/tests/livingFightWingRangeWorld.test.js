"use strict";
// b20 fight-wing-range (SPEC-fight-wing-moves-to-range-20261104, CPL ad81019e; owner live report Z30S-A 04 Nov 14:15 ):
// police wing 1516 (Ares tackler, 2 Vigilant, Exequror logi) chose FIGHT right after a flight-plan warp; its hulls sat still, only
// drones hit the owner, the logi repaired nobody, 0 C4 engage-> lines. Fixture: livingArmedWingTravelWorld (real scene, real
// materialised police wing of the Angels police, real NPC loop at 250 ms, real flight tick), with per-hull profiles.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;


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
// ---- b20 fight-wing-range rows ------------------------------------------------------------------------------------------------
// The 1516 shape: Ares tackler, 2 Vigilant, Exequror logi (3 x Medium Remote Armor Repairer I, LU Fights).
const WING_1516 = ["lore_gallente_tackler_one_per_wing_experienced_ares_v1_tackler",
  "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
  "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
  "lore_gallente_police_escort_competent_exequror_v1"];
const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
const shootHull = (f, hull) => npc.noteNpcIncomingAggression(hull, f.prey, f.clock.now);
const { isEntityInActiveWarp } = require("../src/space/destiny/simulation/warpPhase");
const inWarpFlag = h => String(h.mode || "").toUpperCase() === "WARP" || Boolean(h.sessionlessWarpIngress) ||
  Boolean(require("../src/space/runtime").scenes.get(Number(h.systemID))?.hasQueuedWarpOrder(h));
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
function landingUnderFire(t, { hostile = true, staggerMs = 1_000, wingSize = 4 } = {}) {
  const f = callWing(t, { profiles: WING_1516, preyName: "Jaguar", wingSize }, true);
  advance(f, ARRIVE_SECONDS, { arm: true, each: () => f.guard.currentSystemID === f.UTOPIA && f.guard.materialized && armedHull(f) });
  assert.ok(f.guard.materialized && armedHull(f), "precondition: armed on the grid");
  const g = f.guard;
  f.runtime.protection.callManager.reset();
  f.runtime.combatPilots.dropGrid(f.UTOPIA);
  // The call phase that brought the wing formed its C4 group and wrote its pilot lines; this row starts from a quiet wing.
  require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles.reset();
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  f.mark = f.lines.length;   // this row's lines start here
  g.missionJourney = null;
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).manualOrder = null;
  g.currentNodeIndex = 1;
  hullsOf(f).forEach((h, i) => assert.equal(f.scene.teleportDynamicEntityToPoint(h,
    { x: f.spot.x + 3_000 + i * 1_500, y: f.spot.y, z: f.spot.z + 2_000 }, { direction: { x: 1, y: 0, z: 0 } }).success, true));
  f.clock.now += 1000; f.scene.tick(f.clock.now);   // Complete native placement before copying homes.
  // Their leash home is where they stand now (as a landing would have put it).
  for (const h of hullsOf(f)) npc.getControllerByEntityID(h.itemID).homePosition = { ...h.position };
  f.nextGate = f.scene.staticEntities.find(e => e.kind === "stargate" && Number(e.destinationSolarSystemID) === f.HOME);
  const land = i => ({ x: f.nextGate.position.x + 20_000 + i * 1_500, y: f.nextGate.position.y, z: f.nextGate.position.z });
  f.prey.position = { x: land(0).x + 9_000, y: land(0).y, z: land(0).z + 3_000 };
  const tackler = hullsOf(f)[0];
  g.phase = "aligning";
  g.warpPlan = { targetEntityID: f.nextGate.itemID, finalPhase: "warping_to_gate",
    orders: hullsOf(f).map((h, i) => ({ entityID: h.itemID, issueAtMs: i === 0 ? f.clock.now : f.clock.now + staggerMs, issuedAtMs: 0,
      destinationPoint: land(i) })) };
  g.nextTransitionAtMs = f.clock.now + 600_000;
  if (!hostile) f.hostility._reset();
  const tick = () => f.runtime.machines.tickPhysical(f.space, f.patrol, g, f.clock.now);
  let wasInWarp = false;
  advance(f, 240, { arm: hostile, flightTick: tick, each: () => {
    if (isEntityInActiveWarp(tackler)) wasInWarp = true;
    return wasInWarp && !inWarpFlag(tackler);
  } });
  assert.ok(wasInWarp && !inWarpFlag(tackler), "precondition: the tackler landed from its plan warp");
  f.prey.bubbleID = tackler.bubbleID;
  f.tick = tick; f.tackler = tackler;
  return f;
}

const tackleLib = require("../src/space/npc/npcTackle");
const POINT = /warpScramble|warpDisrupt/i, WEB = /webifier/i, GUN = /projectileFired|targetAttack|turret|missile|hybrid|laser/i;
const effectsOf = h => (h.activeModuleEffects instanceof Map ? [...h.activeModuleEffects.values()] : []);
const onTarget = (h, id, re) => effectsOf(h).some(e => Number(e.targetID) === id && (!re || re.test(String(e.effectName || ""))));
const engageLines = (lines, id) => lines.filter(l => l.startsWith("[LivingPilot]") && l.includes(`ship=${id} `) && l.includes("state=engage->"));
const moveLines = lines => lines.filter(l => l.startsWith("[LivingFightMove]"));
// C4 logs one engage-> line per ROLE change (fightRoles.announce): engage->tackle for the tackler, engage->logi for the logi, and
// ONE engage->primary per group (fightFlyingWorld asserts "once for the group"); a damage hull's sign is that it holds the primary.
function c4Engaged(f, lines, hulls, { tackler, logi }) {
  const has = (id, to) => lines.some(l => l.startsWith("[LivingPilot]") && l.includes(`ship=${id} `) && l.includes(`state=engage->${to} `));
  const primary = lines.filter(l => l.startsWith("[LivingPilot]") && l.includes("state=engage->primary") && l.includes(`target=${f.prey.itemID}`));
  const holds = hulls.filter(h => h !== logi).every(h => npc.getControllerByEntityID(h.itemID).currentTargetID === f.prey.itemID);
  return { tackle: has(tackler.itemID, "tackle"), logi: has(logi.itemID, "logi"), primary: primary.length, holds };
}

// One second of a fight, per hull, in scene seconds since `t0`: first landing, engage-> line, lock, point, web, gun, rep on `friendID`.
function watch(f, hulls, { t0 = f.clock.now, friendID = 0, from = f.lines.length } = {}) {
  const rows = new Map(hulls.map(h => [h.itemID, { landed: inWarpFlag(h) ? null : 0, engage: null, lock: null, point: null, web: null,
    gun: null, rep: null, orbit: null, home: null, c4: null }]));
  return { rows, step() {
    const at = Math.round((f.clock.now - t0) / 1000);
    const lines = f.lines.slice(from);
    for (const h of hulls) {
      const r = rows.get(h.itemID), c = npc.getControllerByEntityID(h.itemID) || {};
      if (inWarpFlag(h)) { r.landed = null; continue; }
      if (r.landed === null) r.landed = at;
      if (r.engage === null && engageLines(lines, h.itemID).length) r.engage = at;
      if (r.c4 === null) {
        const role = require("../src/space/npc/npcFightFlying").roleOf(h);
        const said = to => lines.some(l => l.startsWith("[LivingPilot]") && l.includes(`ship=${h.itemID} `) && l.includes(`state=engage->${to} `));
        const primary = lines.some(l => l.startsWith("[LivingPilot]") && l.includes("state=engage->primary") && l.includes(`target=${f.prey.itemID}`));
        // The logi's own line may fall to the pilot log's 6-lines-a-minute budget on a 4-hull wing (4 verdict lines + tackle +
        // primary): its role plus the group's primary line is the sign there.
        if (role === "tackler" ? said("tackle") : role === "logistics" ? said("logi") || primary
          : role && primary && c.currentTargetID === f.prey.itemID) r.c4 = at;
      }
      if (r.lock === null && h.lockedTargets instanceof Map && h.lockedTargets.has(f.prey.itemID)) r.lock = at;
      if (r.point === null && onTarget(h, f.prey.itemID, POINT)) r.point = at;
      if (r.web === null && onTarget(h, f.prey.itemID, WEB)) r.web = at;
      if (r.gun === null && onTarget(h, f.prey.itemID, GUN)) r.gun = at;
      if (r.rep === null && friendID && onTarget(h, friendID)) r.rep = at;
      if (r.orbit === null && ["ORBIT", "FOLLOW"].includes(String(h.mode || "").toUpperCase())) r.orbit = at;
      if (r.home === null && c.homePosition && between(c.homePosition, h.position) <= 1_000 && !policy.flightOwnsMovement(h, f.clock.now)) r.home = at;
    }
  } };
}
const report = (f, hulls, w) => `\n${JSON.stringify([...w.rows.entries()])}\n${JSON.stringify(hulls.map(h => probe(f, h)))}`;

// M0b / M1 / M1-tackler / M3 (route): the Z30S-A shape. The tackler lands and is shot at once; its three mates are still in the
// flight-plan warp at the FIGHT verdict and land under the combat pin. The tackler is the shot friend the logi must rep.
test("M0b/M1/M3 (route, Z30S-A 1516): a wing landing under fire takes the attacker, closes to fit range, points, fires, reps", { skip }, t => {
  const f = landingUnderFire(t);
  const hulls = hullsOf(f), [tackler, vigA, vigB, logi] = hulls;
  assert.equal(shootHull(f, tackler).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: the wing chose FIGHT");
  assert.ok([vigA, vigB, logi].every(inWarpFlag), "precondition: the three mates are still in warp at the verdict");
  tackler.conditionState = { ...(tackler.conditionState || {}), armorDamage: 0.4 };   // the shot friend needs repairs
  const w = watch(f, hulls, { friendID: tackler.itemID, from: f.mark });
  advance(f, 40, { arm: true, flightTick: f.tick, each: () => {
    if (f.clock.now % 5000 < 1000) shootHull(f, tackler);
    tackler.conditionState = { ...(tackler.conditionState || {}), armorDamage: Math.max(0.2, Number(tackler.conditionState?.armorDamage) || 0) };
    w.step();
  } });
  const r = id => w.rows.get(id), why = report(f, hulls, w);
  for (const h of hulls) {
    const x = r(h.itemID);
    assert.ok(x.landed !== null, `${h.itemID} landed${why}`);
    // M0b: within 2 s of its landing every hull is in the C4 fight: its role line / the group primary, and it holds the target.
    assert.ok(x.c4 !== null && x.c4 - x.landed <= 2, `M0b: ${h.itemID} in the C4 fight within 2 s of landing${why}`);
    // M1: within 10 s of landing the flight no longer owns it and its leash home is where it landed; it flies its fit range.
    assert.ok(x.home !== null && x.home - x.landed <= 10, `M1: ${h.itemID} home at its landing point, no lease, within 10 s${why}`);
    assert.ok(x.orbit !== null && x.orbit - x.landed <= 10, `M1: ${h.itemID} orbits/follows within 10 s${why}`);
  }
  // M1 tackler: orbits at ~0.7 x point range, point and web ACTIVE on the player within 10 s.
  assert.ok(r(tackler.itemID).point !== null && r(tackler.itemID).point <= 10, `M1: tackler point on the player within 10 s${why}`);
  assert.ok(r(tackler.itemID).web !== null && r(tackler.itemID).web <= 10, `M1: tackler web on the player within 10 s${why}`);
  assert.equal(String(tackler.mode).toUpperCase(), "ORBIT", "M1: the tackler orbits the player");
  assert.ok(Math.abs(Number(tackler.orbitDistance) - tackleLib.tacklerOrbitMeters(tackler)) <= 500,
    `M1: tackler orbit ${Math.round(tackler.orbitDistance)} m = 0.7 x point range ${tackleLib.tacklerOrbitMeters(tackler)} m`);
  // M1: guns cycle once in range (the damage hulls).
  // (Fights 3: hold fire now applies to unordered wings too) the damage hulls open on the tackler's point or by 20 s, never silent.
  for (const h of [vigA, vigB]) assert.ok(r(h.itemID).gun !== null && r(h.itemID).gun - r(h.itemID).landed <= 20,
    `M1: ${h.itemID} guns cycle on the player within 20 s of landing${why}`);
  // M3: the logi follows the shot friend and cycles a remote repairer on it.
  assert.ok(r(logi.itemID).rep !== null, `M3: the logi reps the shot friend${why}`);
  // One rehome line per hull per landing under the pin (diag, bounded).
  const moves = moveLines(f.lines);
  for (const h of hulls) assert.equal(moves.filter(l => l.includes(`ship=${h.itemID} `)).length, 1, `one [LivingFightMove] line for ${h.itemID}\n${moves.join("\n")}`);
});

// M0 + C6: the wing is already on the grid (landed normally, home at its landing point) when the tackler is shot.
test("M0 + C6: a wing already on the grid: every hull logs an engage-> role within 2 s of the FIGHT verdict; its leash is unchanged", { skip }, t => {
  const f = landingUnderFire(t, { staggerMs: 0, hostile: false });
  const hulls = hullsOf(f);
  advance(f, 20, { arm: false, flightTick: f.tick, each: () => hulls.every(h => !inWarpFlag(h)) && f.guard.phase === "gate_dwell" });
  assert.equal(f.guard.phase, "gate_dwell", "precondition: landed with no fight (normal landing branch)");
  const homes = hulls.map(h => ({ ...npc.getControllerByEntityID(h.itemID).homePosition }));
  const before = f.lines.length;
  assert.equal(shootHull(f, f.tackler).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  const w = watch(f, hulls, { from: before });
  advance(f, 6, { arm: true, flightTick: f.tick, each: () => w.step() });
  if (process.env.FWR_LINES) console.log(f.lines.filter(l => l.startsWith("[LivingPilot]") || l.startsWith("[LivingFight")).join("\n"));
  for (const h of hulls) assert.ok(w.rows.get(h.itemID).c4 !== null && w.rows.get(h.itemID).c4 <= 2, `M0: ${h.itemID} in the C4 fight (role line / primary) within 2 s${report(f, hulls, w)}`);
  const e = c4Engaged(f, f.lines.slice(before), hulls, { tackler: hulls[0], logi: hulls[3] });
  assert.deepEqual({ ...e, logi: undefined }, { tackle: true, logi: undefined, primary: 1, holds: true }, "M0: engage->tackle, ONE engage->primary, every gun hull holds it");
  hulls.forEach((h, i) => assert.deepEqual(npc.getControllerByEntityID(h.itemID).homePosition, homes[i], "C6: home unchanged"));
  assert.deepEqual(moveLines(f.lines.slice(before)), [], "C6: no rehome line for a wing that did not land under the pin");
  // Test Orch: by STATE as well (the logi line can fall to the pilot log budget): the tackler's point is on the player, every gun
  // hull holds the primary, the logi follows the shot friend (its rep target).
  advance(f, 6, { arm: true, flightTick: f.tick, each: () => { if (f.clock.now % 5000 < 1000) shootHull(f, f.tackler); } });
  const [tackler, , , logi] = hulls;
  const state = JSON.stringify(hulls.map(h => probe(f, h)));
  assert.ok(onTarget(tackler, f.prey.itemID, POINT), `M0: the tackler's point is active on the player${state}`);
  for (const h of hulls.slice(0, 3)) assert.equal(npc.getControllerByEntityID(h.itemID).currentTargetID, f.prey.itemID, `M0: ${h.itemID} holds the primary${state}`);
  const plan = require("../src/space/npc/npcFightFlying").logisticsPlan(f.scene, logi);
  assert.equal(plan && plan.friend.itemID, tackler.itemID, `M0: the logi's follow / rep target is the shot friend${state}`);
});

// M4 (owner rule A): a mate is scrammed by the player on landing: it takes the target and orbits at gun range within 2 s, fires.
test("M4: a scrammed hull of a FIGHT wing that landed under fire takes the target, orbits at its gun range within 2 s, fires", { skip }, t => {
  const f = landingUnderFire(t);
  const hulls = hullsOf(f), scrammed = hulls[1];
  assert.equal(shootHull(f, f.tackler).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  let scrammedAt = null;
  const real = hostile.isEntityWarpScrambled.bind(hostile), realStatus = hostile.getEntityWarpScrambleStatus.bind(hostile);
  t.mock.method(hostile, "isEntityWarpScrambled", e => (scrammedAt !== null && e?.itemID === scrammed.itemID) || real(e));
  t.mock.method(hostile, "getEntityWarpScrambleStatus", e => (scrammedAt !== null && e?.itemID === scrammed.itemID ? 2 : realStatus(e)));
  const t0 = f.clock.now;
  let target = null, orbit = null, gun = null;
  advance(f, 40, { arm: true, flightTick: f.tick, each: () => {
    if (f.clock.now % 5000 < 1000) shootHull(f, f.tackler);
    if (scrammedAt === null && !inWarpFlag(scrammed)) scrammedAt = f.clock.now;   // the player scrams it the second it lands
    if (scrammedAt === null) return;
    const s = (f.clock.now - scrammedAt) / 1000, c = npc.getControllerByEntityID(scrammed.itemID);
    if (target === null && c.currentTargetID === f.prey.itemID) target = s;
    if (orbit === null && String(scrammed.mode).toUpperCase() === "ORBIT") orbit = s;
    if (gun === null && onTarget(scrammed, f.prey.itemID, GUN)) gun = s;
  } });
  const why = `\n${JSON.stringify(probe(f, scrammed))} t0+${(scrammedAt - t0) / 1000}s`;
  assert.ok(scrammedAt !== null, "precondition: it landed and was scrammed");
  assert.ok(target !== null && target <= 2, `M4: takes the player as its target within 2 s (${target})${why}`);
  assert.ok(orbit !== null && orbit <= 2, `M4: starts its orbit within 2 s (${orbit})${why}`);
  assert.ok(gun !== null, `M4: fires once in range${why}`);
  assert.equal(f.runtime.fighterEscape.active(f.guard.flightID), false, "M4: the wing stays (no leave)");
});

// M7: a hull that lands > 150 km from the fight is regrouped (fight-regroup warp) beside it; after that landing it takes the
// target and its fight movement within 5 s (no leash return).
test("M7: a hull landing from a fight-regroup warp takes the target and its fight movement within 5 s", { skip }, t => {
  const f = landingUnderFire(t, { staggerMs: 3_600_000, shootAtLanding: false });
  const hulls = hullsOf(f), runner = f.tackler, pointed = hulls[1];
  // The fight is on the planet grid the runner warped from; the attacker shoots a hull there.
  f.prey.position = { x: pointed.position.x + 9_000, y: pointed.position.y, z: pointed.position.z };
  f.prey.bubbleID = pointed.bubbleID;
  assert.equal(shootHull(f, pointed).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  let regroupLanded = null, target = null, moving = null, sawRegroup = false;
  advance(f, 180, { arm: true, flightTick: f.tick, each: () => {
    if (f.clock.now % 5000 < 1000) shootHull(f, pointed);
    if (!sawRegroup && f.lines.some(l => l.startsWith("[LivingWarp]") && l.includes(`ship=${runner.itemID} `) && l.includes("sender=fight-regroup"))) sawRegroup = true;
    if (sawRegroup && regroupLanded === null && !inWarpFlag(runner) && between(runner.position, pointed.position) <= 150_000) regroupLanded = f.clock.now;
    if (regroupLanded === null) return;
    const s = (f.clock.now - regroupLanded) / 1000, c = npc.getControllerByEntityID(runner.itemID);
    if (target === null && c.currentTargetID === f.prey.itemID) target = s;
    if (moving === null && ["ORBIT", "FOLLOW"].includes(String(runner.mode).toUpperCase())) moving = s;
    return target !== null && moving !== null && s >= 6;
  } });
  const why = `\n${JSON.stringify(probe(f, runner))}`;
  assert.ok(sawRegroup && regroupLanded !== null, `precondition: the runner flew a fight-regroup warp and landed beside the fight${why}`);
  assert.ok(target !== null && target <= 5, `M7: takes the target within 5 s of the regroup landing (${target})${why}`);
  assert.ok(moving !== null && moving <= 5, `M7: fight movement within 5 s (${moving})${why}`);
});

// The 1516 wing landed normally (no fight yet: the landing branch rehomed it), the attacker 9 km from the tackler.
function landedWing(t, opts = {}) {
  // Z30S-A: the pilot had no standing hostility with the wing until after his first shot (anyHostile 6 s after the verdict).
  const f = landingUnderFire(t, { staggerMs: 0, hostile: false, ...opts });
  const hulls = hullsOf(f);
  advance(f, 20, { arm: false, flightTick: f.tick, each: () => hulls.every(h => !inWarpFlag(h)) && f.guard.phase === "gate_dwell" });
  assert.equal(f.guard.phase, "gate_dwell", "precondition: landed with no fight");
  f.guard.nextTransitionAtMs = f.clock.now + 600_000;
  return { f, hulls };
}
function secondPilot(f, characterID = 92000995, itemID = 9988400012699) {
  const space = require("../src/space/runtime"), types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === "Jaguar" && x.published);
  const ship = space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
    itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: f.prey.position.x - 4_000, y: f.prey.position.y, z: f.prey.position.z + 2_000 }, mode: "STOP" }, radius: 50 }, f.UTOPIA);
  f.scene.dynamicEntities.set(ship.itemID, ship);
  ship.session = { characterID };
  ship.bubbleID = f.prey.bubbleID;
  f.hostility.markHostile(characterID, f.ANGELS, f.clock.now);
  return ship;
}

// M8 (CPL): an unordered police wing, two hostile players on the grid, each shooting a different hull: every fighter hull flies
// against the SAME group primary (C4 focus), not each its own shooter.
test("M8: an unordered wing with two hostile players on grid: all fighter hulls take the same group primary", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const other = secondPilot(f);
  t.after(() => f.scene.dynamicEntities.delete(other.itemID));
  const [tackler, vigA, vigB] = hulls;
  assert.equal(shootHull(f, tackler).success, true);
  assert.equal(npc.noteNpcIncomingAggression(vigB, other, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  advance(f, 10, { arm: true, flightTick: f.tick, each: () => {
    f.hostility.markHostile(92000995, f.ANGELS, f.clock.now);
    if (f.clock.now % 5000 < 1000) { shootHull(f, tackler); npc.noteNpcIncomingAggression(vigB, other, f.clock.now); }
  } });
  const fighters = [tackler, vigA, vigB];
  const targets = fighters.map(h => npc.getControllerByEntityID(h.itemID).currentTargetID);
  assert.ok(targets.every(id => id > 0) && new Set(targets).size === 1, `M8: one primary for every fighter hull: ${targets}${JSON.stringify(fighters.map(h => probe(f, h)))}`);
});

// M9 (CPL): an assist/repair order and a camp reserve tackler (C3 hold) are unchanged by the gate: no C4 focus for the ordered hull,
// the reserve holds (no target, no point, no guns); the other hulls fight.
test("M9: an assist-ordered hull and a reserve tackler are unchanged (no focus / held), the rest of the wing engages", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const fightFlying = require("../src/space/npc/npcFightFlying");
  const [tackler, vigA, vigB, logi] = hulls;
  const before = f.lines.length;
  npc.getControllerByEntityID(logi.itemID).manualOrder = { type: "repair", targetID: tackler.itemID };
  assert.equal(shootHull(f, vigA).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  fightFlying.setCampRole(vigB, "reserve");
  advance(f, 10, { arm: true, flightTick: f.tick, each: () => { fightFlying.setCampRole(vigB, "reserve"); if (f.clock.now % 5000 < 1000) shootHull(f, vigA); } });
  const lines = f.lines.slice(before);
  assert.deepEqual(engageLines(lines, logi.itemID), [], "M9: the assist-ordered hull gets no C4 focus");
  assert.equal(npc.getControllerByEntityID(logi.itemID).manualOrder?.type, "repair", "M9: keeps its order");
  assert.equal(npc.getControllerByEntityID(vigB.itemID).currentTargetID || 0, 0, "M9: the reserve takes no target");
  assert.equal(onTarget(vigB, f.prey.itemID), false, "M9: the reserve runs nothing on the player");
  assert.ok(engageLines(lines, tackler.itemID).length >= 1, `M9: the unordered tackler engages (engage->tackle)${JSON.stringify(hulls.map(h => probe(f, h)))}`);
});

// M10 (CPL): a hull flying a hunt order (pirateHuntOrders) is not a C4 hull (eligible excludes inHunt): no engage-> line for it,
// while its unordered mates engage.
test("M10: a hull under a hunt order gets no C4 focus; its unordered mates do", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const hunts = require("../src/space/npc/pirateHuntOrders");
  const hunter = hulls[2];
  const realGet = hunts.get.bind(hunts);
  t.mock.method(hunts, "get", (entity, ...rest) => (entity?.itemID === hunter.itemID ? { mode: "staging" } : realGet(entity, ...rest)));
  const before = f.lines.length;
  assert.equal(shootHull(f, f.tackler).success, true);
  advance(f, 6, { arm: true, flightTick: f.tick });
  const lines = f.lines.slice(before);
  assert.deepEqual(engageLines(lines, hunter.itemID), [], "M10: the hunt hull is not a C4 hull");
  assert.ok(engageLines(lines, hulls[0].itemID).length >= 1, "M10: an unordered mate engages (engage->tackle)");
});

// M5: a wing that chose LEAVE flips to FIGHT when its mates land (the stronger wing is now on grid): within one flight tick no
// escape lease and combatEscape false on every hull; it then flies its fight.
test("M5: LEAVE -> FIGHT flip clears combatEscape and the escape lease within one tick, then the wing flies its fight", { skip }, t => {
  const f = landingUnderFire(t, { staggerMs: 3_000 });
  const hulls = hullsOf(f);
  assert.equal(shootHull(f, f.tackler).success, true);
  const brain = f.runtime.combatPilots.brain;
  assert.equal(brain.verdictOf(f.UTOPIA, f.ANGELS), "leave", "precondition: the lone landed tackler is outmatched");
  advance(f, 20, { arm: true, flightTick: f.tick, each: () => hulls.every(h => !inWarpFlag(h)) });
  assert.ok(hulls.every(h => !inWarpFlag(h)), "precondition: the mates landed before the escape warped them");
  f.runtime.pilots.events.emit("livingFlightArrived", { flight: f.guard, systemID: f.UTOPIA, at: f.clock.now, reason: "test" });
  assert.equal(brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: the landed wing flips to FIGHT");
  advance(f, 1, { arm: true, flightTick: f.tick });
  for (const h of hulls) {
    assert.notEqual(h.combatEscape, true, `M5: ${h.itemID} combatEscape cleared`);
    assert.equal(policy.flightOwnsMovement(h, f.clock.now), false, `M5: ${h.itemID} no escape lease${JSON.stringify(probe(f, h))}`);
  }
  advance(f, 10, { arm: true, flightTick: f.tick, each: () => { if (f.clock.now % 5000 < 1000) shootHull(f, f.tackler); } });
  assert.ok(hulls.some(h => ["ORBIT", "FOLLOW"].includes(String(h.mode).toUpperCase())), `M5: the wing flies its fight${JSON.stringify(hulls.map(h => probe(f, h)))}`);
});

// C5 + C4 drones: a hull that never warped (its home far away, so beyond its leash) keeps that leash (no rehome without an LU warp);
// a hull that holds the target keeps its drones. M6 proper (no drones from a hull that holds no target) is OPEN: the traffic sweep
// launches at the C1 aim before the hull's first think by design (livingDroneRecallWorld preconditions) -> CPL / Fights / Test Orch.
test("C5 + C4: a hull that never warped keeps its leash; a hull that holds the target keeps its drones", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const [tackler, vigA, vigB] = hulls;
  const far = { x: vigB.position.x + 1_000_000_000, y: vigB.position.y, z: vigB.position.z };
  npc.getControllerByEntityID(vigB.itemID).homePosition = { ...far };
  const actorOf = h => f.guardActors[0].find(a => a.liveEntityID === h.itemID);
  assert.equal(shootHull(f, tackler).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  let strayDrones = 0, heldDrones = 0;
  advance(f, 20, { arm: true, flightTick: f.tick, each: () => {
    f.runtime.machines.syncFlightDroneEngagement(f.space, f.clock.now);
    if (f.clock.now % 5000 < 1000) shootHull(f, tackler);
    const c = npc.getControllerByEntityID(vigB.itemID);
    if (c.currentTargetID !== f.prey.itemID && (actorOf(vigB)?.liveDroneEntityIDs || []).length > 0) strayDrones += 1;
    if (npc.getControllerByEntityID(vigA.itemID).currentTargetID === f.prey.itemID && (actorOf(vigA)?.liveDroneEntityIDs || []).length > 0) heldDrones += 1;
  } });
  assert.deepEqual(npc.getControllerByEntityID(vigB.itemID).homePosition, far, "C5: a hull that never warped keeps its leash home");
  t.diagnostic(`stray drone-seconds from the hull without a target: ${strayDrones} (M6 open)`);
  assert.ok(heldDrones > 0, `C4/M6: the hull that holds the target keeps its drones${JSON.stringify(probe(f, vigA))} drones=${JSON.stringify(actorOf(vigA)?.liveDroneEntityIDs)}`);
});

// M2 (IPL: a REAL journey wing): the 1516 wing flies a traffic_escort journey into the attacker's system and across to the far
// planet grid (no call, no manual order). The first hull that lands there is shot while its mates are still in the leg's warp:
// the journey's own combat pin holds it (no completeLeg rehome). Within 10 s of landing each hull has no lease, its home where it
// landed, a target, and it flies its fit range.
test("M2 (journey): a journey wing landing mid-leg under fire takes the attacker and flies its fit range", { skip }, t => {
  const f = setup(t, { wingSize: 4, profiles: WING_1516, preyName: "Jaguar" });
  f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
  const assigned = f.runtime.journeys.assign(f.guard.flightID, { ownerID: "row:m2", kind: "traffic_escort",
    destination: { systemID: f.UTOPIA, anchorID: f.planet.itemID } }, f.clock.now);
  assert.equal(assigned.success, true, `assign: ${assigned.errorMsg}`);
  let shot = null, legWarp = false;
  advance(f, 300, { arm: true, each: () => {
    const hulls = hullsOf(f);
    if (f.guard.currentSystemID !== f.UTOPIA || hulls.length < 4) return false;
    if (hulls.some(h => isEntityInActiveWarp(h))) legWarp = true;
    const first = legWarp && hulls.find(h => !inWarpFlag(h) && between(h.position, f.spot) <= 150_000);
    if (first && hulls.some(inWarpFlag)) { shot = first; return true; }
    return f.guard.missionJourney?.status === "arrived";
  } });
  assert.ok(shot, `precondition: a hull landed on the attacker's grid with mates still in warp (${f.guard.missionJourney?.status} ${f.guard.missionJourney?.stage})`);
  for (const h of hullsOf(f)) assert.equal(npc.getControllerByEntityID(h.itemID).manualOrder || null, null, "precondition: no manual order");
  f.prey.bubbleID = shot.bubbleID;
  assert.equal(shootHull(f, shot).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  const hulls = hullsOf(f);
  const w = watch(f, hulls);
  // b21 item 1, read from native state each second: the wing's logistics hull (nobody to repair) has the friendly wing centre as its
  // movement goal -- a GOTO whose point is at the centre of its on-grid mates, or a hold already inside its 0.7 x rep-reach band of
  // it -- and is never ORBIT/FOLLOW on the attacker.
  const fightFlying = require("../src/space/npc/npcFightFlying"), equipment = require("../src/space/npc/npcEquipment");
  const logiHull = hulls.find(h => fightFlying.roleOf(h) === "logistics");
  const logiGoal = { centreAt: null, againstAttacker: false, at0: f.clock.now };
  const repReach = () => {
    const mod = equipment.getNpcAssistanceModules(logiHull).find(m => ["remoteArmor", "remoteShield"].includes(m.definition.family));
    return mod ? 0.7 * Number(equipment.estimateNpcAssistanceEffectiveRange(logiHull, mod.moduleItem)) : 0;
  };
  const stepLogi = () => {
    if (!logiHull || inWarpFlag(logiHull)) return;
    const mode = String(logiHull.mode || "").toUpperCase();
    if (["ORBIT", "FOLLOW"].includes(mode) && logiHull.targetEntityID === f.prey.itemID) logiGoal.againstAttacker = true;
    const mates = hulls.filter(h => h !== logiHull && !inWarpFlag(h));
    if (logiGoal.centreAt !== null || !mates.length) return;
    const centre = { x: 0, y: 0, z: 0 };
    for (const h of mates) { centre.x += h.position.x / mates.length; centre.y += h.position.y / mates.length; centre.z += h.position.z / mates.length; }
    const goalAtCentre = mode === "GOTO" && logiHull.targetPoint && between(logiHull.targetPoint, centre) <= 20_000;
    const holdsInBand = mode === "STOP" && between(logiHull.position, centre) <= repReach();
    if (goalAtCentre || holdsInBand) logiGoal.centreAt = Math.round((f.clock.now - logiGoal.at0) / 1000);
  };
  advance(f, 30, { arm: true, each: () => { if (f.clock.now % 5000 < 1000) shootHull(f, shot); w.step(); stepLogi(); } });
  const why = report(f, hulls, w) + ` journey=${f.guard.missionJourney?.status}/${f.guard.missionJourney?.stage} logiGoal=${JSON.stringify(logiGoal)}`;
  for (const h of hulls) {
    const x = w.rows.get(h.itemID);
    assert.ok(x.landed !== null, `${h.itemID} landed${why}`);
    assert.ok(x.home !== null && x.home - x.landed <= 10, `M2: ${h.itemID} no lease, home at its landing point within 10 s${why}`);
    // b21 item 1: the wing's logistics hull flies with its wing (patient / centre), never against the attacker, so it has no
    // fit range to fly: its positive claim is the wing centre (read from native state), its negative claim never the attacker.
    // Every other hull still orbits/follows within 10 s, unchanged.
    if (h === logiHull) {
      assert.ok(!logiGoal.againstAttacker, `M2: logistics ${h.itemID} is never ORBIT/FOLLOW on the attacker${why}`);
      assert.ok(logiGoal.centreAt !== null && logiGoal.centreAt - x.landed <= 10,
        `M2: logistics ${h.itemID} has the friendly wing centre as its movement goal within 10 s of landing${why}`);
    } else {
      assert.ok(x.orbit !== null && x.orbit - x.landed <= 10, `M2: ${h.itemID} flies its fit range within 10 s${why}`);
    }
    assert.equal(npc.getControllerByEntityID(h.itemID).currentTargetID, f.prey.itemID, `M2: ${h.itemID} holds the attacker${why}`);
  }
});

// LU Perf 2322eb6c work row (asked: 8 fighters <= 80 reads; the fixture's call brings one wing and spawn groups stop at 5 hulls, so
// the same per-hull bound on the 4-hull wing: <= 10 reads per hull in 10 s): 2 hostile players shooting two hulls, the real loop;
// the admission reads focus() asks for (the group primary) are cached per hull for 1 s or until the primary changes.
test("LU Perf: unordered fighters, 2 players, 10 s: focus admission reads <= 10 per hull, nothing saved", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const other = secondPilot(f);
  t.after(() => f.scene.dynamicEntities.delete(other.itemID));
  const stats = behaviorLoop.__testing.focusAdmissionStats;
  const fightFlying = require("../src/space/npc/npcFightFlying");
  const realFocus = fightFlying.focus;
  let focusCalls = 0;
  t.mock.method(fightFlying, "focus", (...args) => { focusCalls += 1; return realFocus(...args); });
  const keysBefore = Object.keys(f.guard).sort();
  assert.equal(shootHull(f, hulls[0]).success, true);
  assert.equal(npc.noteNpcIncomingAggression(hulls[1], other, f.clock.now).success, true);
  const reads0 = stats.reads;
  advance(f, 10, { arm: true, flightTick: f.tick, each: () => {
    f.hostility.markHostile(92000995, f.ANGELS, f.clock.now);
    if (f.clock.now % 5000 < 1000) { shootHull(f, hulls[0]); npc.noteNpcIncomingAggression(hulls[1], other, f.clock.now); }
  } });
  const reads = stats.reads - reads0;
  t.diagnostic(`hulls ${hulls.length}, focus calls ${focusCalls}, admission reads ${reads}`);
  assert.ok(focusCalls > 0, "precondition: focus runs for the unordered wing");
  assert.ok(reads <= 10 * hulls.length, `admission reads from focus ${reads} <= ${10 * hulls.length} (focus calls ${focusCalls})`);
  const added = Object.keys(f.guard).sort().filter(k => !keysBefore.includes(k));
  assert.deepEqual(added.filter(k => /fight|rehome|focus|diag|admission/i.test(k)), [], `no field of this fix on the saved flight (new keys: ${added})`);
});

// Fights (1): a real order whose target rule is none (goto) keeps skipping C4: no focus for that hull; its unordered mates get it.
test("C7: a goto-ordered hull gets no C4 focus; the unordered mates do", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const ordered = hulls[1];
  npc.getControllerByEntityID(ordered.itemID).manualOrder = { type: "goto",
    gotoPoint: { x: ordered.position.x + 5_000, y: ordered.position.y, z: ordered.position.z } };
  const fightFlying = require("../src/space/npc/npcFightFlying");
  const realFocus = fightFlying.focus;
  const calls = new Map();
  t.mock.method(fightFlying, "focus", (scene, entity, ...rest) => {
    calls.set(entity.itemID, (calls.get(entity.itemID) || 0) + 1); return realFocus(scene, entity, ...rest); });
  assert.equal(shootHull(f, f.tackler).success, true);
  advance(f, 6, { arm: true, flightTick: f.tick });
  assert.equal(calls.get(ordered.itemID) || 0, 0, "C7: the goto hull is not a C4 hull");
  assert.equal(npc.getControllerByEntityID(ordered.itemID).manualOrder?.type, "goto", "C7: keeps its order");
  assert.ok((calls.get(f.tackler.itemID) || 0) > 0, "C7: an unordered mate is");
});

// Fights (2): the C4 group key is system-wide (system:guard:faction). Two halves of a police force on DIFFERENT grids of one
// system, each shot by its own attacker: each half keeps its own attacker; the primary never pulls a hull off its grid.
test("C8: same-faction hulls on two grids of one system each keep their own attacker", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const [a0, a1, b0, b1] = hulls;
  const far = { x: a0.position.x + 5_000_000_000, y: a0.position.y, z: a0.position.z };
  [b0, b1].forEach((h, i) => {
    assert.equal(f.scene.teleportDynamicEntityToPoint(h, { x: far.x + i * 1_500, y: far.y, z: far.z }, { direction: { x: 1, y: 0, z: 0 } }).success, true);
  });
  const other = secondPilot(f);
  t.after(() => f.scene.dynamicEntities.delete(other.itemID));
  other.position = { x: far.x + 9_000, y: far.y, z: far.z + 2_000 };
  // One flight here (the fixture brings one wing): no flight tick, or its own fight-regroup would warp half B back (F1, by design).
  const noFlight = () => {};
  advance(f, 1, { arm: false, flightTick: noFlight });   // the scene files the moved hulls into their new bubble
  for (const h of [b0, b1]) npc.getControllerByEntityID(h.itemID).homePosition = { ...h.position };
  other.bubbleID = b0.bubbleID;
  assert.notEqual(b0.bubbleID, a0.bubbleID, `precondition: two grids (${b0.bubbleID} / ${a0.bubbleID})`);
  assert.equal(shootHull(f, a0).success, true);
  assert.equal(npc.noteNpcIncomingAggression(b0, other, f.clock.now).success, true);
  advance(f, 10, { arm: true, flightTick: noFlight, each: () => {
    f.hostility.markHostile(92000995, f.ANGELS, f.clock.now);
    if (f.clock.now % 5000 < 1000) { shootHull(f, a0); npc.noteNpcIncomingAggression(b0, other, f.clock.now); }
  } });
  const target = h => npc.getControllerByEntityID(h.itemID).currentTargetID;
  const why = JSON.stringify(hulls.map(h => probe(f, h)));
  assert.equal(target(a1), f.prey.itemID, `C8: grid A keeps its attacker${why}`);
  assert.equal(target(b0), other.itemID, `C8: grid B keeps its own attacker${why}`);
  assert.ok(between(b0.position, far) < 200_000 && between(a1.position, a0.position) < 200_000, `C8: nobody left its grid${why}`);
});

// LU Perf 2322eb6c cache path: one hull's own pick (player B) differs from the group primary (player A) for 10 s, so every think
// asks admission for A: the per-hull cache answers <= 1 read a second; the primary changing mid-row (to player C) costs +1 read.
test("LU Perf (cache path): own pick != primary for 10 s -> <= 1 admission read a second; a primary change -> +1", { skip }, t => {
  const { f, hulls } = landedWing(t);
  const pilotB = secondPilot(f), pilotC = secondPilot(f, 92000996, 9988400012698);
  t.after(() => { f.scene.dynamicEntities.delete(pilotB.itemID); f.scene.dynamicEntities.delete(pilotC.itemID); });
  const hull = hulls[1];
  const stats = behaviorLoop.__testing.focusAdmissionStats;
  const fightFlying = require("../src/space/npc/npcFightFlying");
  const { fightRoles } = require("../src/_secondary/livingCombatPilots/fightRoles");
  let primaryID = f.prey.itemID;
  t.mock.method(fightRoles, "primaryOf", () => primaryID);
  const realFocus = fightFlying.focus;
  let hullFocus = 0, reads = 0;
  t.mock.method(fightFlying, "focus", (scene, entity, desired, opts) => {
    if (entity !== hull) return realFocus(scene, entity, desired, opts);
    hullFocus += 1;
    const before = stats.reads;
    const out = realFocus(scene, entity, pilotB, opts);   // its own pick is player B
    reads += stats.reads - before;
    return out;
  });
  assert.equal(shootHull(f, f.tackler).success, true);
  let readsAtChange = null, second = 0;
  advance(f, 10, { arm: true, flightTick: f.tick, each: () => {
    second += 1;
    f.hostility.markHostile(92000995, f.ANGELS, f.clock.now); f.hostility.markHostile(92000996, f.ANGELS, f.clock.now);
    if (f.clock.now % 5000 < 1000) shootHull(f, f.tackler);
    if (readsAtChange === null && second === 5) { readsAtChange = reads; primaryID = pilotC.itemID; }
  } });
  t.diagnostic(`hull focus calls ${hullFocus}, admission reads ${reads}, reads before the primary change ${readsAtChange}`);
  assert.ok(hullFocus > reads, `precondition: the hull thinks more often than it reads (${hullFocus} > ${reads})`);
  assert.ok(reads >= 2, `the cache path ran: a read for A and one after the change (${reads})`);
  assert.ok(reads <= 11, `<= 1 read a second for 10 s, +1 at the primary change (${reads})`);
  assert.ok(readsAtChange !== null && reads > readsAtChange, "the primary change costs a fresh read");
});

// M6' (CPL a3920b8e ruling, replaces M6): the Z30S-A drones-only shape is gone: from 10 s after the FIGHT verdict on, every hull
// with drones out also holds the group primary (the traffic sweep still launches at the C1 aim by design: livingDroneRecallWorld).
test("M6': from 10 s after the verdict every hull with drones out also holds the group primary (no drones-only fight)", { skip }, t => {
  const f = landingUnderFire(t);
  const hulls = hullsOf(f);
  assert.equal(shootHull(f, f.tackler).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.UTOPIA, f.ANGELS), "fight", "precondition: FIGHT");
  const actorOf = h => f.guardActors[0].find(a => a.liveEntityID === h.itemID);
  let second = 0, droneSeconds = 0;
  const strays = [];
  advance(f, 30, { arm: true, flightTick: f.tick, each: () => {
    second += 1;
    f.runtime.machines.syncFlightDroneEngagement(f.space, f.clock.now);
    if (f.clock.now % 5000 < 1000) shootHull(f, f.tackler);
    for (const h of hulls) {
      const out = (actorOf(h)?.liveDroneEntityIDs || []).length > 0;
      if (out) droneSeconds += 1;
      if (second >= 10 && out && npc.getControllerByEntityID(h.itemID).currentTargetID !== f.prey.itemID) strays.push(`${second}s:${h.itemID}`);
    }
  } });
  assert.ok(droneSeconds > 0, "precondition: the wing's drones are out");
  assert.deepEqual(strays, [], `M6': drones out from a hull that does not hold the primary${JSON.stringify(hulls.map(h => probe(f, h)))}`);
});
