"use strict";
// SPEC-journey-leave-holds-fire-20261103 (CPL fa2c2744, FROZEN + AMENDMENT 1 + IPL shared flee point ruling): an LU fighter wing on a
// JOURNEY (missionJourneys owns its flight, so it has no fighterEscape plan) that is judged LEAVE holds fire and leaves together.
// Live: police 0821 (F1-L2, d07d6958) locked the player 2.5-3.2 s after its leave line before its hull flee; pirate gang 0835 (F1-L5)
// got leave on a journey and never warped: it orbited the pilot for 5 min (the pirate branch of leaveHull kept posture and guns, and
// byPlan(flight) is false, so no plan either). Plain nbl-flee also scatters: each hull warps to its own point (IPL ruling).
//
// Real scene, real hulls, real NPC controllers and the real behaviour loop; the flight holds at its journey's destination (a gate)
// and is ticked by the runtime's own scheduler (runScheduledFlights -> missionJourneys.tick).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  // "corporations" too: the police wing's corp (1000180) has no authored affiliation; stageWing resolves its faction from the table.
  for (const table of ["factions", "corporations"]) fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, table),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, table), { recursive: true });
}

function spawnGroupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

const SYSTEM = 30002813;
const PREY_CHARACTER = 92000995;
const FLIGHT = "jwing";

const KINDS = {
  // A Guristas gang (highsec_pirate) on a journey, PREDATOR as the runtime stamps it where it may hunt (F1-L5 0835 shape).
  pirate: { profile: "jita_pirate_standard_kestrel_v4", corp: 1000127, role: "highsec_pirate", family: "pirate", posture: "predator",
    pirate: true },
  // A police wing on a journey (F1-L2 0821 shape), RESPONDER as the runtime stamps an armed responder.
  police: { profile: "jita_police_standard_caracal_v1", corp: 1000180, role: "police", family: "police", posture: "responder",
    pirate: false },
};

// A wing of `hulls` on a missionJourney that holds at its destination (the gate it was sent to), materialised there, a player
// `preyName` 9 km off the gate.
function stageWing(t, { kind = "pirate", hulls = 2, preyName = "Apocalypse", journeyKind = "conflict_attack" } = {}) {
  const k = KINDS[kind];
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const native = require("../src/space/npc/nativeNpcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const helpers = require("./helpers/livingWorld");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles.reset();
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  runtime.combatPilots.dropGrid(SYSTEM);
  runtime.fighterEscape.reset();
  const now = Date.now();
  const scene = space.ensureScene(SYSTEM);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  t.mock.method(Date, "now", () => simNow);
  const gate = worldData.getStargatesForSystem(SYSTEM)[0];
  const anchor = worldData.getStaticSceneForSystem(SYSTEM).find(a => Number(a.itemID) === Number(gate.itemID)) || gate;
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID(k.profile);
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homeStationID = (Object.values(plan.actors).find(a => a.corporationID === k.corp) ||
    Object.values(plan.actors)[0]).homeStationID;
  const actors = Array.from({ length: hulls }, (_x, i) => helpers.actor(`${FLIGHT}-${i}`, { ...governance, profileID,
    shipTypeID: profile.shipTypeID, role: k.role, corporationID: k.corp, homeStationID, currentSystemID: SYSTEM, stockDrawn: true,
    flightID: FLIGHT }));
  const factionID = affiliations.getCorporationAffiliation(k.corp).factionID;
  const flight = helpers.flight(FLIGHT, actors, { family: k.family, homeCorporationID: k.corp, homeStationID,
    homeFactionID: factionID, routeID: "jwing-test", operationalBaseStationID: homeStationID,
    spawnGroupID: spawnGroupOfSize(npcData, hulls), currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1,
    phase: "gate_arrival", entityIDs: [], materialized: true, nextTransitionAtMs: now });
  const { state } = helpers.installUniverse({ runtime, actors, flights: [flight], nowMs: now,
    corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "jwing-test", kind: "network", systemIDs: [SYSTEM],
    endpointStationIDs: [homeStationID, homeStationID] }]);
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: PREY_CHARACTER, corporationID: 1000035 }, {
    itemID: 9988400012690, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 9_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
  }, SYSTEM);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: PREY_CHARACTER, _space: { shipID: prey.itemID } };
  scene.sessions.set(999995, prey.session);
  const spawned = [];
  t.after(() => {
    for (const e of spawned) require("../src/space/npc/npcService").destroyNpcControllerByEntityID(e.itemID);
    for (const e of spawned) scene.dynamicEntities.delete(e.itemID);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(999995);
    runtime.combatPilots.dropGrid(SYSTEM);
    runtime.fighterEscape.reset();
  });
  actors.forEach(actor => {
    const result = native.spawnNativeNpcEntityInSystem(SYSTEM, { profileQuery: profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
      distanceFromSurfaceMeters: 8000, corporationIDOverride: k.corp });
    assert.equal(result.success, true, result.errorMsg);
    const e = result.data.entity;
    e.livingUniversePirate = k.pirate; e.livingUniverseFlightID = FLIGHT; e.npcEngagementPosture = k.posture;
    e.npcRole = k.role; e.warFactionID = factionID;
    actor.liveEntityID = e.itemID; actor.state = "physical"; flight.entityIDs.push(e.itemID); spawned.push(e);
  });
  flight.leadEntityID = flight.entityIDs[0];
  // The journey: sent to this gate and holding there (the wing is on the grid when it is shot).
  const assigned = runtime.journeys.assign(FLIGHT, { ownerID: "jwing-owner", kind: journeyKind,
    destination: { systemID: SYSTEM, anchorID: gate.itemID }, holdPosition: true }, now);
  assert.equal(assigned.success, true, `journey assigned (${assigned.errorMsg})`);
  assert.equal(flight.missionJourney?.stage, "holding", "precondition: the journey holds at the gate");
  runtime.machines.rebuildFlightSchedule(now, "test");
  const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
  const keepHealth = () => { Object.assign(prey, health); prey.passiveDerivedState = { ...prey.passiveDerivedState, ...health }; };
  const refresh = scene.refreshShipEntityDerivedState;
  t.mock.method(scene, "refreshShipEntityDerivedState", (entityOrID, options) => {
    const result = refresh.call(scene, entityOrID, options);
    if (Number(entityOrID?.itemID || entityOrID) === prey.itemID) keepHealth();
    return result;
  });
  keepHealth();
  return { runtime, space, scene, flight, prey, spawned, anchor, gate, behavior, state, factionID, native, kind: k,
    get simNow() { return simNow; },
    // One second of the world: scene, the hulls' behaviour loop, then the runtime's own flight scheduler (the journey tick).
    tick(seconds, each = null) {
      const npc = require("../src/space/npc/npcService");
      for (let i = 0; i < seconds; i += 1) {
        simNow += 1000; scene.tick(simNow);
        const ids = spawned.filter(e => scene.dynamicEntities.has(e.itemID)).map(e => e.itemID);
        for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
        behavior.tickControllersByEntityID(scene, ids, simNow);
        runtime.machines.runScheduledFlights(space, simNow);
        if (each) each(simNow, i + 1);
      }
    } };
}

function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}
const inWarp = e => String(e.mode || "").toUpperCase() === "WARP" || Boolean(e.pendingWarp || e.warpState || e.sessionlessWarpIngress);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const wingWarps = (lines, sender) => lines.filter(l => l.startsWith(`[LivingWarp] flight=${FLIGHT} `) && (!sender || l.includes(` sender=${sender} `)));
const wingLines = lines => lines.filter(l => l.includes(`flight=${FLIGHT} `) && !l.includes("Retaliation")).join("\n");
const hasLock = (s, e) => Boolean(e.lockedTargets?.has?.(s.prey.itemID));
// Any active module effect that is not propulsion (guns, point, EWAR).
const hostileEffects = e => e.activeModuleEffects instanceof Map
  ? [...e.activeModuleEffects.values()].filter(fx => !/afterburner|microwarp|propulsion/i.test(String(fx?.effectName || fx?.guid || ""))).length : 0;
const offGrid = (s, e) => dist(e.position, s.anchor.position) > 1_000_000;

// The leave line, then a 60 s window while the attacker keeps shooting for 10 s: when each hull starts its warp (s after the
// leave line), which hulls locked the attacker or ran a hostile effect after the leave line, and where they are at +30 s.
function leaveWindow(t, s, { seconds = 60, shootFor = 10 } = {}) {
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.tick(2);   // the wing settles at its gate first
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave", "the wing is outmatched and leaves");
  const leaveAt = s.simNow;
  const warpedAt = new Map(), locked = new Set(), firing = new Set(), onGridAt30 = new Set();
  s.tick(seconds, (now, second) => {
    if (second <= shootFor && second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    for (const e of s.spawned) {
      if (!warpedAt.has(e.itemID) && inWarp(e)) warpedAt.set(e.itemID, (now - leaveAt) / 1000);
      if (hasLock(s, e)) locked.add(e.itemID);
      if (hostileEffects(e) > 0) firing.add(e.itemID);
      if (second === 30 && !offGrid(s, e)) onGridAt30.add(e.itemID);
    }
  });
  return { lines, leaveAt, warpedAt, locked, firing, onGridAt30 };
}

// ---- R1 / R2 / R3 (RED-FIRST) -----------------------------------------------------------------------------------------------

for (const kind of ["pirate", "police"]) {
  const row = kind === "pirate" ? "R1+R3" : "R2";
  test(`${row}: a ${kind} wing on a journey judged LEAVE holds fire (0 locks, 0 hostile effects), every hull warps within 15 s, ` +
    "0 left on grid at +30 s, all land within 100 km of each other", { skip }, t => {
    const s = stageWing(t, { kind });
    const w = leaveWindow(t, s);
    assert.ok(w.lines.some(l => l.startsWith(`[LivingPilot] flight=${FLIGHT} `) && l.includes("->leave")),
      `the leave line:\n${wingLines(w.lines)}`);
    assert.deepEqual([...w.locked], [], `no hull locks the attacker after the leave line:\n${wingLines(w.lines)}`);
    assert.deepEqual([...w.firing], [], "no hull runs a gun / point / EWAR effect after the leave line");
    assert.ok(s.spawned.every(e => w.warpedAt.has(e.itemID) && w.warpedAt.get(e.itemID) <= 15),
      `every hull starts its warp within 15 s (${JSON.stringify([...w.warpedAt])}):\n${wingLines(w.lines)}`);
    assert.deepEqual([...w.onGridAt30], [], "no hull is left on the grid at +30 s");
    const flee = wingWarps(w.lines, "nbl-flee");
    assert.equal(new Set(flee.map(l => l.match(/ ship=(\d+)/)[1])).size, s.spawned.length, "one hull flee warp per hull");
    assert.ok(s.spawned.every(e => !inWarp(e)), "landed");
    const far = Math.max(...s.spawned.flatMap(a => s.spawned.map(b => dist(a.position, b.position))));
    assert.ok(far <= 100_000, `the hulls land within 100 km of each other (${Math.round(far / 1000)} km)`);
    assert.equal(s.runtime.fighterEscape.size(), 0, "no flight-level plan for a journey flight");
  });
}

// R3 (AMENDMENT 1, the F1-L5 0835 shape): the pirate gang was already awake by presence (the hostility sync promotes a pirate
// without arming it: its own predator set) when it was shot and judged LEAVE. leaveHull's pirate branch kept its posture and
// guns and a journey flight has no plan, so it orbited the pilot. It must leave like the police wing, together.
test("R3 (0835 shape): an awake predator gang on a journey judged LEAVE flies out together: all warp within 15 s, 0 on grid at +30 s, " +
  "0 locks, land within 100 km", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const npc = require("../src/space/npc/npcService");
  const transition = require("../src/space/npc/livingCombatTransition");
  for (const e of s.spawned) {
    transition.promote({ controller: npc.getControllerByEntityID(e.itemID), entity: e, arm: false,
      setBehaviorOverrides: npc.setBehaviorOverrides });
  }
  const w = leaveWindow(t, s);
  assert.deepEqual([...w.locked], [], `no hull locks the attacker after the leave line:\n${wingLines(w.lines)}`);
  assert.deepEqual([...w.firing], [], "no hull runs a gun / point / EWAR effect after the leave line");
  assert.ok(s.spawned.every(e => w.warpedAt.has(e.itemID) && w.warpedAt.get(e.itemID) <= 15),
    `every hull starts its warp within 15 s (${JSON.stringify([...w.warpedAt])}):\n${wingLines(w.lines)}`);
  assert.deepEqual([...w.onGridAt30], [], "no straggler on the grid at +30 s");
  const far = Math.max(...s.spawned.flatMap(a => s.spawned.map(b => dist(a.position, b.position))));
  assert.ok(far <= 100_000, `the hulls land within 100 km of each other (${Math.round(far / 1000)} km)`);
  assert.equal(wingWarps(w.lines).filter(l => l.includes(" sender=flight-plan ")).length, 0, "flee warps are not plan warps (P3)");
});

// R3 / IPL P2: once the leave warp has landed and the journey takes its movement back (the pin drops), the wing does not go back
// to the left grid within 3 min while the attacker is still there.
test("R3 (P2): after the leave landing the journey wing does not return to the left grid within 3 min while the attacker is there", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const w = leaveWindow(t, s, { seconds: 40 });
  assert.ok(s.spawned.every(e => offGrid(s, e) && !inWarp(e)), "precondition: the wing landed away from the gate");
  let back = 0;
  s.tick(180, () => { for (const e of s.spawned) if (!offGrid(s, e)) back += 1; });
  assert.equal(back, 0, `no hull back on the gate grid within 3 min:\n${wingLines(w.lines)}`);
  assert.ok(s.scene.dynamicEntities.has(s.prey.itemID), "the attacker is still at the gate");
});

// A second player ship (the 'new valid target' of C3).
function addPlayer(s, t, { name = "Rifter", characterID = 92000996, itemID = 9988400012691, position, sessionKey = 999996 }) {
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === name && x.published);
  const ship = s.space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
    itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6, spaceState: { position: { ...position }, mode: "STOP" }, radius: 30,
  }, SYSTEM);
  Object.assign(ship, { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 });
  s.scene.dynamicEntities.set(ship.itemID, ship);
  ship.session = { characterID, _space: { shipID: ship.itemID } };
  s.scene.sessions.set(sessionKey, ship.session);
  t.after(() => { s.scene.dynamicEntities.delete(ship.itemID); s.scene.sessions.delete(sessionKey); });
  return ship;
}

// C3 + C14: after the journey hulls land elsewhere, c1Leaving is down (one clear line, reason=left-grid), the pirate posture is
// PREDATOR again, and a new valid target there (a weaker player that shoots them) is locked.
test("C3 + C14: landed away from the grid -> c1Leaving false (1 clear line), posture predator again, locks a new valid target there", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const npc = require("../src/space/npc/npcService");
  const w = leaveWindow(t, s, { seconds: 40 });
  assert.ok(s.spawned.every(e => offGrid(s, e) && !inWarp(e)), "precondition: landed away");
  s.tick(2);
  assert.ok(s.spawned.every(e => e.c1Leaving !== true), "the leave flag is down after the landing");
  assert.ok(s.spawned.every(e => e.npcEngagementPosture === "predator"), "posture predator again (C14)");
  const clears = w.lines.filter(l => l.startsWith(`[LivingPilot] flight=${FLIGHT} `) && l.includes("leave->left"));
  assert.equal(clears.length, 1, `one clear line per leave episode:\n${clears.join("\n")}`);
  assert.ok(clears[0].includes("reason=left-grid"), clears[0]);
  const here = s.spawned[0].position;
  const rifter = addPlayer(s, t, { position: { x: here.x + 6_000, y: here.y, z: here.z } });
  let locked = false;
  s.tick(30, (now, second) => {
    if (second % 2 === 1) npc.noteNpcIncomingAggression(s.spawned[0], rifter, now);
    if (s.spawned.some(e => e.lockedTargets?.has?.(rifter.itemID))) locked = true;
  });
  const dbg = s.spawned.map(e => { const c = npc.getControllerByEntityID(e.itemID); return { id: e.itemID, kind: c?.runtimeKind, cur: c?.currentTargetID, pref: c?.preferredTargetID, ov: c?.behaviorOverrides, mode: e.mode, d: Math.round(dist(e.position, rifter.position)), lease: e.flightEscapeUntilMs, travel: e.flightTravelUntilMs }; });
  assert.ok(locked, `a hull locks the new attacker on its new grid: ${JSON.stringify(dbg)} ${s.flight.phase} ${JSON.stringify(s.flight.missionJourney?.stage)}\n${wingLines(w.lines)}`);
});

// C4 / C13 (owner A, 4 Nov 2026): a scrambler on ONE hull keeps the WHOLE journey wing staying and fighting (locks, no warp); when
// the scram drops the wing leaves together, holding fire.
test("C4 + C13: a scrammed journey pirate keeps its whole wing fighting; when the scram drops they leave together, holding fire", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const npc = require("../src/space/npc/npcService");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const lines = capture(t);
  let scram = true;
  const real = hostile.getEntityWarpScrambleStatus;
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity =>
    scram && Number(entity?.itemID) === s.spawned[0].itemID ? 2 : real(entity));
  s.tick(2);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  const lockedBy = new Set();
  s.tick(20, (now, second) => {
    if (second % 3 === 0) npc.noteNpcIncomingAggression(s.spawned[second % 2], s.prey, now);
    for (const e of s.spawned) if (hasLock(s, e)) lockedBy.add(e.itemID);
  });
  assert.deepEqual(wingWarps(lines), [], `no hull warps while one is scrammed:\n${wingLines(lines)}`);
  assert.equal(lockedBy.size, s.spawned.length, `every hull of the wing fights (locks) while scrammed:\n${wingLines(lines)}`);
  assert.ok(s.spawned.every(e => !offGrid(s, e)), "the whole wing stays");
  scram = false;
  const dropAt = s.simNow;
  const warpedAt = new Map();
  let lockedLate = 0;
  s.tick(40, (now, second) => {
    if (second <= 10 && second % 3 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    if (second >= 5) lockedLate += s.spawned.filter(e => hasLock(s, e)).length;
    for (const e of s.spawned) if (!warpedAt.has(e.itemID) && inWarp(e)) warpedAt.set(e.itemID, (now - dropAt) / 1000);
  });
  assert.equal(lockedLate, 0, "from 5 s after the scram dropped no hull keeps a lock");
  assert.ok(s.spawned.every(e => warpedAt.has(e.itemID) && warpedAt.get(e.itemID) <= 15),
    `every hull warps within 15 s of the scram dropping (${JSON.stringify([...warpedAt])}):\n${wingLines(lines)}`);
  const far = Math.max(...s.spawned.flatMap(a => s.spawned.map(b => dist(a.position, b.position))));
  assert.ok(far <= 100_000, `together (${Math.round(far / 1000)} km)`);
});

// C6 (LU Fights): a cancelled warp keeps the hull on the grid, so the leave flag stays up: still 0 locks.
test("C6: a journey hull whose leave warp is cancelled on the grid keeps c1Leaving and locks nothing", { skip }, t => {
  const s = stageWing(t, { kind: "police" });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  // The first leave warp of hull 0 is cancelled right after it is ordered (the W5 regroup shape): the hull stays on the grid.
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const realWarp = npcRuntime.warpToPoint;
  let stopped = null;
  t.mock.method(npcRuntime, "warpToPoint", (entityID, ...rest) => {
    const result = realWarp.call(npcRuntime, entityID, ...rest);
    const e = s.spawned[0];
    if (!stopped && Number(entityID) === e.itemID) { stopped = e; s.space.stopDynamicEntity(SYSTEM, e, { reason: "test-cancel" }); }
    return result;
  });
  s.tick(2);
  npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow);
  s.tick(12);
  assert.ok(stopped, `precondition: hull 0 ordered its leave warp:\n${wingLines(lines)}`);
  assert.ok(!offGrid(s, stopped) && !inWarp(stopped), `precondition: the cancelled hull is still on the grid (mode ${stopped.mode})`);
  let locks = 0, flagDown = 0;
  s.tick(8, (now, second) => {
    if (second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    if (!offGrid(s, stopped) && stopped.c1Leaving !== true) flagDown += 1;
    locks += s.spawned.filter(e => hasLock(s, e)).length;
  });
  assert.equal(flagDown, 0, "the cancelled hull keeps its leave flag while it is on the grid");
  assert.equal(locks, 0, "no lock after the cancelled warp");
});

// C10 / C7 (LU Fights): the leave warp fails (it never starts): 0 locks while the C1 group lives; once the group is dropped the
// flag is down, the posture is its own again, and the hull may lock a valid target.
test("C10 + C7: a journey leave whose warp never starts holds fire while the group lives; after dropGrid the flag is down", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const npc = require("../src/space/npc/npcService");
  const npcRuntime = require("../src/space/npc/npcRuntime");
  t.mock.method(npcRuntime, "warpToPoint", () => ({ success: false, errorMsg: "TEST_NO_WARP" }));
  const lines = capture(t);
  s.tick(2);
  npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow);
  let locks = 0;
  s.tick(20, (now, second) => {
    if (second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    locks += s.spawned.filter(e => hasLock(s, e)).length;
  });
  assert.ok(s.spawned.every(e => !offGrid(s, e)), "precondition: the warp never started");
  assert.equal(locks, 0, `0 locks while the group lives:\n${wingLines(lines)}`);
  assert.ok(s.spawned.every(e => e.c1Leaving === true), "still leaving");
  s.runtime.combatPilots.dropGrid(SYSTEM);
  assert.ok(s.spawned.every(e => e.c1Leaving !== true), "flag down after the group is dropped");
  assert.ok(s.spawned.every(e => e.npcEngagementPosture === "predator"), "own posture back");
  assert.equal(lines.filter(l => l.startsWith(`[LivingPilot] flight=${FLIGHT} `) && l.includes("leave->left reason=group-ended")).length, 1);
});

// C11 (LU Fights): a journey wing that turns to LEAVE with drones out scoops them before its warp, and launches none after the
// leave line. Four Kestrels with Warrior IIs fight a Rifter, are ground down and re-judge to leave.
test("C11: a journey wing that turns to LEAVE with drones out scoops them before its warp; 0 launches after the leave line", { skip }, t => {
  const s = stageWing(t, { kind: "pirate", hulls: 4, preyName: "Rifter" });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  for (const id of s.flight.actorIDs) s.state.actors[id].droneBay = [{ typeID: 2486, quantity: 5 }];
  const ids = s.spawned.map(e => e.itemID);
  const drones = () => [...s.scene.dynamicEntities.values()].filter(e => e.kind === "drone" && ids.includes(Number(e.controllerID)));
  const sweep = () => s.runtime.machines.syncFlightDroneEngagement(s.space, s.simNow);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight");
  for (let second = 0; second < 20 && drones().length < s.spawned.length; second += 1) {
    s.tick(1, (now) => { npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); sweep(); });
  }
  assert.ok(drones().length > 0, `precondition: the fighting wing has its drones out (${drones().length})`);
  for (const e of s.spawned) e.conditionState = { ...(e.conditionState || {}), damage: 0.85, armorDamage: 0.85 };
  const seen = new Set(drones().map(d => d.itemID));
  let leaveSeen = false, launchedAfter = 0, warpSeen = false;
  const atWarp = [];
  s.tick(60, (now, second) => {
    if (second <= 15) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    sweep();
    if (!leaveSeen && s.spawned.some(e => e.c1Leaving === true)) leaveSeen = true;
    for (const d of drones()) if (!seen.has(d.itemID)) { seen.add(d.itemID); if (leaveSeen) launchedAfter += 1; }
    if (!warpSeen && s.spawned.some(inWarp)) { warpSeen = true; atWarp.push(drones().length); }
  });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID) ?? "leave", "leave", "re-judged to leave");
  assert.ok(leaveSeen && warpSeen, `the wing left:\n${wingLines(lines)}`);
  assert.equal(launchedAfter, 0, "no drone launched after the leave line");
  assert.deepEqual(atWarp, [0], "no drone left out when the first hull enters warp");
  assert.equal(drones().length, 0, "no drone left on the grid");
});

// C12 / C2: a journey pirate with a live hunt order keeps its target (the hunt owns targeting).
test("C12 + C2: a journey pirate with a live hunt order keeps its target after the leave verdict", { skip }, t => {
  const s = stageWing(t, { kind: "pirate" });
  const npc = require("../src/space/npc/npcService");
  const orders = require("../src/space/npc/pirateHuntOrders");
  t.mock.method(orders, "live", entity => s.spawned.some(e => e.itemID === Number(entity?.itemID)));
  s.tick(2);
  npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  let locked = 0;
  s.tick(8, (now, second) => {
    if (second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    locked += s.spawned.filter(e => hasLock(s, e)).length;
  });
  assert.ok(locked > 0, "the hunt hull keeps its lock");
});

// W (LU Perf work row): a leaving journey hull shot every 100 ms for 10 s: 0 locks, 0 promote after the first wake (the re-arm
// paths return early), at most 1 drone recall per hull, one clear line after the warp, no new timer.
test("W: a leaving journey hull shot every 100 ms for 10 s: 0 locks, 0 promote after the wake, <= 1 drone recall per hull, 1 clear line, 0 timers", { skip }, t => {
  const s = stageWing(t, { kind: "police" });
  const npc = require("../src/space/npc/npcService");
  const transition = require("../src/space/npc/livingCombatTransition");
  const lines = capture(t);
  s.tick(2);
  npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow);
  assert.ok(s.spawned.every(e => e.c1Leaving === true), "precondition: leaving");
  let promotes = 0, recalls = 0, timers = 0;
  const realPromote = transition.promote;
  t.mock.method(transition, "promote", (...args) => { promotes += 1; return realPromote(...args); });
  const realRecall = s.runtime.machines.recallHullDroneWing;
  t.mock.method(s.runtime.machines, "recallHullDroneWing", (...args) => { recalls += 1; return realRecall(...args); });
  const realTimeout = global.setTimeout, realInterval = global.setInterval;
  t.mock.method(global, "setTimeout", (...args) => { timers += 1; return realTimeout(...args); });
  t.mock.method(global, "setInterval", (...args) => { timers += 1; return realInterval(...args); });
  let locks = 0;
  s.tick(10, (now) => {
    for (let k = 0; k < 10; k += 1) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now + k * 100);
    locks += s.spawned.filter(e => hasLock(s, e)).length;
  });
  const shotPromotes = promotes;
  s.tick(30);
  assert.equal(locks, 0, "0 locks");
  assert.equal(shotPromotes, 0, "0 promote while the leaving hull is shot");
  assert.ok(recalls <= s.spawned.length, `<= 1 drone recall per hull (${recalls})`);
  assert.equal(timers, 0, "no new timer");
  assert.equal(lines.filter(l => l.startsWith(`[LivingPilot] flight=${FLIGHT} `) && l.includes("leave->left")).length, 1, "one clear line");
});
