"use strict";
// Owner finding F1 (3 Nov 2026), spec SPEC-wing-cohesion-F1: a combat wing that chose FIGHT stays on the grid together.
// Wing 0837 was a roaming Guristas deployment (4 x highsec_pirate) materialised at a gate by an observed arrival, in a system
// where it may not hunt, so its hulls flew the BYSTANDER posture; the C1 fight verdict woke them with the bystander flee table
// and three of four flee-warped 10,000,000 km off while the fourth (pointed) died alone.
// Real scene, real hulls, real NPC controllers (the camp fixture of pirateGangsWorld, posture as the runtime gives it).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, "factions"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "factions"), { recursive: true });
}

function spawnGroupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

const SYSTEM = 30002813;

// A roaming pirate wing parked at a gate (roamingGroupID set, as wing 0837), its hulls tagged as the runtime tags a
// highsec_pirate hull in a system where it may not hunt: livingUniversePirate true, posture BYSTANDER.
function stageWing(t, { hulls = 4, preyName = "Rifter", posture = "bystander" } = {}) {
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
  const now = Date.now();
  const scene = space.ensureScene(SYSTEM);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  t.mock.method(Date, "now", () => simNow);
  const gate = worldData.getStargatesForSystem(SYSTEM)[0];
  const anchor = worldData.getStaticSceneForSystem(SYSTEM).find(a => Number(a.itemID) === Number(gate.itemID)) || gate;
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID("jita_pirate_standard_kestrel_v4");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const corp = 1000127;   // Guristas
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homeStationID = Object.values(plan.actors).find(a => a.corporationID === corp).homeStationID;
  const actors = Array.from({ length: hulls }, (_x, i) => helpers.actor(`wing-${i}`, { ...governance, profileID,
    shipTypeID: profile.shipTypeID, role: "highsec_pirate", corporationID: corp, homeStationID, currentSystemID: SYSTEM,
    flightID: "wing" }));
  const flight = helpers.flight("wing", actors, { family: "pirate", homeCorporationID: corp, homeStationID,
    homeFactionID: affiliations.getCorporationAffiliation(corp).factionID, routeID: "wing-test",
    spawnGroupID: spawnGroupOfSize(npcData, hulls), currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1,
    phase: "roaming_camping", roamingGroupID: "roaming_wing", roamingPhase: "camping", roamingGateID: gate.itemID,
    entityIDs: [], materialized: true });
  const { state } = helpers.installUniverse({ runtime, actors, flights: [flight], nowMs: now, corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "wing-test", kind: "network", systemIDs: [SYSTEM], endpointStationIDs: [homeStationID, homeStationID] }]);
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: 92000993, corporationID: 1000035 }, {
    itemID: 9988400012670, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 9_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
  }, SYSTEM);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: 92000993, _space: { shipID: prey.itemID } };
  scene.sessions.set(999993, prey.session);
  const spawned = [];
  t.after(() => {
    for (const e of spawned) native.destroyNativeNpcController(e.itemID);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(999993);
    runtime.combatPilots.dropGrid(SYSTEM);
  });
  actors.forEach(actor => {
    const result = native.spawnNativeNpcEntityInSystem(SYSTEM, { profileQuery: profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
      distanceFromSurfaceMeters: 8000, corporationIDOverride: corp });
    assert.equal(result.success, true, result.errorMsg);
    const e = result.data.entity;
    e.livingUniversePirate = true; e.livingUniverseFlightID = "wing"; e.npcEngagementPosture = posture;
    e.npcRole = "highsec_pirate";
    actor.liveEntityID = e.itemID; flight.entityIDs.push(e.itemID); spawned.push(e);
  });
  // The prey survives the whole window while the real lock, gun and point code runs (pirateGangsWorld keepCampTargetAlive).
  const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
  const keepHealth = () => { Object.assign(prey, health); prey.passiveDerivedState = { ...prey.passiveDerivedState, ...health }; };
  const refresh = scene.refreshShipEntityDerivedState;
  t.mock.method(scene, "refreshShipEntityDerivedState", (entityOrID, options) => {
    const result = refresh.call(scene, entityOrID, options);
    if (Number(entityOrID?.itemID || entityOrID) === prey.itemID) keepHealth();
    return result;
  });
  keepHealth();
  const factionID = affiliations.getCorporationAffiliation(corp).factionID;
  return { runtime, space, scene, flight, prey, spawned, anchor, behavior, state, factionID,
    get simNow() { return simNow; },
    tick(seconds, each = null) {
      const npc = require("../src/space/npc/npcService");
      const ids = spawned.map(e => e.itemID);
      for (let i = 0; i < seconds; i += 1) {
        simNow += 1000; scene.tick(simNow);
        for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
        behavior.tickControllersByEntityID(scene, ids, simNow);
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

test("W1 (F1 shape): a roaming highsec_pirate wing that chose FIGHT holds the grid for 3 min, every hull locks the attacker, none warps", { skip }, t => {
  const s = stageWing(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  const pointed = s.spawned[0];
  assert.equal(npc.noteNpcIncomingAggression(pointed, s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight", "4 Kestrels against a Rifter fight");
  const lockedAt = new Map(), warped = new Set();
  let farthest = 0;
  s.tick(180, (now, second) => {
    // The attacker keeps shooting the pointed hull (the C1 fight stays live).
    if (second % 5 === 0) npc.noteNpcIncomingAggression(pointed, s.prey, now);
    for (const e of s.spawned) {
      if (inWarp(e)) warped.add(e.itemID);
      if (!lockedAt.has(e.itemID) && e.lockedTargets?.has?.(s.prey.itemID)) lockedAt.set(e.itemID, second);
      farthest = Math.max(farthest, dist(e.position, pointed.position));
    }
  });
  const wingWarps = lines.filter(l => l.startsWith("[LivingWarp]") && l.includes("flight=wing "));
  assert.deepEqual(wingWarps, [], "no warp start by any wing hull");
  assert.deepEqual([...warped], [], "no wing hull entered warp");
  for (const e of s.spawned) {
    assert.ok(lockedAt.has(e.itemID) && lockedAt.get(e.itemID) <= 30,
      `hull ${e.itemID} locks the attacker within 30 s (locked at ${lockedAt.get(e.itemID)})`);
  }
  assert.ok(farthest <= 150_000, `all hulls stay within 150 km of the pointed hull (farthest ${Math.round(farthest / 1000)} km)`);
});

// W5 (fight end, roaming camp half; the journey half is W2 (c) on the patrol wing): when the attacker (a) warps off or (b) dies,
// the release hands every hull its own posture and overrides back and drops the fight flag; nothing flee-warps, the camp stays
// together (a camp has no journey to resume).
for (const exit of ["warps off", "dies"]) {
  test(`W5 (camp): the attacker ${exit}; on release every hull has its own posture and overrides back, no fight flag, no flee warp`, { skip }, t => {
    const s = stageWing(t);
    const npc = require("../src/space/npc/npcService");
    const lines = capture(t);
    const own = s.spawned.map(e => ({ posture: e.npcEngagementPosture,
      overrides: JSON.stringify(npc.getControllerByEntityID(e.itemID).behaviorOverrides) }));
    const pointed = s.spawned[0];
    assert.equal(npc.noteNpcIncomingAggression(pointed, s.prey, s.simNow).success, true);
    s.tick(60, (now, second) => { if (second % 5 === 0) npc.noteNpcIncomingAggression(pointed, s.prey, now); });
    assert.ok(s.spawned.every(e => e.c1Fight === true), "precondition: the wing is fighting");
    if (exit === "dies") s.scene.dynamicEntities.delete(s.prey.itemID);
    else s.prey.position = { x: s.prey.position.x + 5_000_000_000, y: s.prey.position.y, z: s.prey.position.z };
    s.scene.sessions.delete(999993);
    const sync = now => s.runtime.machines.syncHostilityPostures(s.space, now);
    let released = null, farthest = 0;
    s.tick(240, (now, second) => {
      sync(now);
      if (released === null && s.spawned.every(e => e.c1Fight !== true)) released = second;
      for (const e of s.spawned) farthest = Math.max(farthest, dist(e.position, pointed.position));
    });
    assert.ok(released !== null, "the fight flag is dropped on release");
    s.spawned.forEach((e, i) => {
      assert.equal(e.npcEngagementPosture, own[i].posture, "its own posture");
      assert.equal(JSON.stringify(npc.getControllerByEntityID(e.itemID).behaviorOverrides), own[i].overrides, "its own overrides");
    });
    assert.deepEqual(lines.filter(l => l.startsWith("[LivingWarp]") && l.includes("flight=wing ")), [], "nothing warped, no nbl-flee");
    assert.ok(farthest <= 150_000, `the camp stays together (${Math.round(farthest / 1000)} km)`);
  });
}

// ---- SPEC-wing-cohesion-F1 ADDENDUM 1 + 2 (owner additions, 3 Nov 2026) ------------------------------------------------------------
// W6: the first player hit on any hull of the wing turns its faction's system red (danger map, one dangerRed line); a second hit
// 10 s later inside the red window writes no second line. Same on a wing that decides to leave.
function dangerFeed(t) {
  const danger = require("../src/_secondary/livingDangerMap");
  const { calls } = require("../src/_secondary/livingCombatPilots/calls");
  danger.setSharedForTests(null);
  calls.reset();   // the attack feed's 60 s throttle per (faction, system, attacker) is per process: each row starts clean
  const off = calls.onAttack.subscribe(event => danger.onAttack(event));
  t.after(() => { off(); danger.setSharedForTests(null); });
}
const redLines = (lines, factionID) => lines.filter(l => l.includes("reason=dangerRed") && l.includes(`flight=danger_${factionID}_${SYSTEM}_`));
for (const [label, opts, verdict] of [["fight", {}, "fight"], ["leave", { hulls: 2, preyName: "Apocalypse" }, "leave"]]) {
  test(`W6 (${label}): the first hit on the wing turns its faction red in the system (one dangerRed line), a second hit 10 s later does not`, { skip }, t => {
    const s = stageWing(t, opts);
    const npc = require("../src/space/npc/npcService");
    const lines = capture(t);
    dangerFeed(t);
    assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
    assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), verdict);
    assert.equal(redLines(lines, s.factionID).length, 1, `one dangerRed line at the first hit:\n${lines.filter(l => l.includes("danger")).join("\n")}`);
    s.tick(10);
    assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
    assert.equal(redLines(lines, s.factionID).length, 1, "no second red line inside the red window");
  });
}

// W7 (b) (ADDENDUM 2, MUST-PASS): the 0837 kind (roaming Guristas camp, highsec_pirate) that decides to LEAVE asks its faction for
// help: one [LivingCall] open/join (or refused, with a reason) line with the wing as victim; it leaves by its escape plan (every hull
// combatEscape), and no hull flee-warps (nbl-flee) in the minute after.
// (The camp fixture runs the scene and the behaviour loop, not the roaming flight tick: the escape journey itself is W3's row.)
test("W7 (b): a roaming highsec_pirate wing that decides to LEAVE logs one help call with the wing as victim, leaves by its escape plan, no flee warp", { skip }, t => {
  const s = stageWing(t, { hulls: 2, preyName: "Apocalypse" });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.runtime.protection.callManager.reset();
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave", "2 Kestrels against an Apocalypse leave");
  const callLines = () => lines.filter(l => l.startsWith("[LivingCall] flight=wing ") && / event=(open|join|refused)( |$)/.test(l));
  assert.equal(callLines().length, 1, `one help-call line for the wing:\n${lines.filter(l => l.startsWith("[LivingCall]") || l.includes("state=")).join("\n")}`);
  assert.match(callLines()[0], / faction=\d+ attacker=c92000993 /, "the call names the attacker");
  assert.ok(s.spawned.every(e => e.combatEscape === true), "every hull leaves by the flight's escape plan");
  s.tick(60, (now, second) => { if (second % 5 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); });
  assert.equal(callLines().length, 1, "repeated hits do not open a second call");
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingWarp]") && l.includes("flight=wing ") && l.includes("sender=nbl-flee")), [],
    "no hull flee-warps");
  // ADDENDUM 2 answer rule: every wing sent for a pirate gang's call is its own faction's or a friendly pirate faction's, never empire.
  const { areFriendly } = require("../src/space/npc/governance/factionFriendship");
  for (const wave of lines.filter(l => l.startsWith("[LivingCall] ") && / event=wave( |$)/.test(l) && !l.startsWith("[LivingCall] flight=wing "))) {
    const wing = s.state.flights[wave.match(/flight=(\S+)/)[1]];
    assert.ok(wing && areFriendly(s.factionID, wing.homeFactionID), `answering wing is own or friendly faction: ${wave}`);
  }
});

// W7 (e) control (ADDENDUM 2 add): a pirate gang that is an attacker in a planned encounter keeps the encounter's own response flow --
// a leave verdict logs no [LivingCall] line at all (fighterCall's encounter guard runs ahead of the faction fallback).
test("W7 (e): a pirate gang in a planned encounter that decides to LEAVE logs no help-call line", { skip }, t => {
  const s = stageWing(t, { hulls: 2, preyName: "Apocalypse" });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.runtime.protection.callManager.reset();
  s.flight.encounterID = "encounter-w7e";
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  s.tick(30, (now, second) => { if (second % 5 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); });
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingCall] ")), [], "no call line for an encounter flight");
});

// W7 (c) control: a wing that is winning (W1 fight verdict, never damaged below hostile) never calls.
test("W7 (c): a roaming pirate wing that chose FIGHT logs no help call for 3 min", { skip }, t => {
  const s = stageWing(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.runtime.protection.callManager.reset();
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight");
  s.tick(180, (now, second) => { if (second % 5 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); });
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingCall] flight=wing ")), [], "no call line for a winning wing");
});

// ---- SPEC-wing-reassess-F1c (owner F1, 3 Nov 2026) ------------------------------------------------------------------------------
const wear = (s, damage) => { for (const e of s.spawned) e.conditionState = { ...(e.conditionState || {}), damage, armorDamage: damage }; };
// W7 (d), the 0837 kind: a roaming pirate wing that chose FIGHT, ground down until the assess turns: it re-judges to leave, calls its
// faction once (ADDENDUM 2) and leaves by its escape plan; no flee warp.
test("W7 (d) camp: a roaming pirate wing that chose FIGHT and is ground down re-judges to leave, calls once, leaves by its escape plan", { skip }, t => {
  const s = stageWing(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.runtime.protection.callManager.reset();
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight");
  s.tick(5);
  wear(s, 0.85);                                  // four Kestrels at 15 % against a Rifter
  let leftAt = null;
  s.tick(15, (now, second) => {
    npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    if (leftAt === null && s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID) === "leave") leftAt = second;
  });
  assert.ok(leftAt !== null, `re-judged to leave:\n${lines.filter(l => l.includes("flight=wing ") && l.includes("state=")).join("\n")}`);
  assert.ok(lines.some(l => l.startsWith("[LivingPilot] flight=wing ") && l.includes("->leave") && l.includes("trigger=damage")), "trigger=damage");
  assert.equal(lines.filter(l => l.startsWith("[LivingCall] flight=wing ") && / event=(open|join|refused)( |$)/.test(l)).length, 1, "one call line");
  assert.ok(s.spawned.every(e => e.combatEscape === true), "every hull leaves by the flight's escape plan");
  s.tick(30);
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingWarp]") && l.includes("flight=wing ") && l.includes("sender=nbl-flee")), [], "no flee warp");
});

// W14 control: a winning wing taking light damage (under 25 %) keeps fighting for 3 min (W1 holds) and never calls.
test("W14: a winning roaming pirate wing taking light damage (< 25 %) fights on for 3 min, no call, no warp", { skip }, t => {
  const s = stageWing(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  s.runtime.protection.callManager.reset();
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  wear(s, 0.15);
  s.tick(180, (now, second) => { if (second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight");
  assert.ok(s.spawned.every(e => e.c1Fight === true), "every hull still fighting");
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingCall] flight=wing ")), [], "no call");
  assert.deepEqual(lines.filter(l => l.startsWith("[LivingWarp]") && l.includes("flight=wing ")), [], "no warp");
});
