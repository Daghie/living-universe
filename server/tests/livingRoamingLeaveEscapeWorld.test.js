"use strict";
// SPEC-roaming-leave-escapes-20261104 (CPL fa2c2744, FROZEN 04 Nov 2026): a ROAMING pirate gang whose C1 verdict is LEAVE flies its
// escape plan like a plan flight. Live F1-L5 (b19 d07d6958): Sansha roaming gang living_flight_1356 at a gate, shot by a much stronger
// Naglfar -> idle->leave on all hulls, 0 locks (hold-fire right) but no fighter-escape warp: the hulls sat stopped 6 min, then the
// flight went virtual and the balls were removed in front of the player. processRoamingFlight answered every tick before
// tickNativePhysical, the only caller of fighterEscape.physical, so the plan was ordered and never flown.
//
// Real scene, real hulls, real NPC controllers, a real roaming kernel group camping the gate (not a journey, not a trigger flight),
// and the flight ticked by the runtime's own scheduler (runScheduledFlights -> processRoamingFlight), not by the behaviour loop alone.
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
const PREY_CHARACTER = 92000994;

// A roaming Guristas gang (highsec_pirate, BYSTANDER posture as the runtime gives it where it may not hunt) camping a gate: its
// flight belongs to a live roaming kernel group in CAMPING at that gate, so the runtime's roaming path owns its tick.
function stageGang(t, { hulls = 2, preyName = "Apocalypse" } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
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
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID("jita_pirate_standard_kestrel_v4");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const corp = 1000127;   // Guristas
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homeStationID = Object.values(plan.actors).find(a => a.corporationID === corp).homeStationID;
  const actors = Array.from({ length: hulls }, (_x, i) => helpers.actor(`gang-${i}`, { ...governance, profileID,
    shipTypeID: profile.shipTypeID, role: "highsec_pirate", corporationID: corp, homeStationID, currentSystemID: SYSTEM, stockDrawn: true,
    flightID: "gang" }));
  const flight = helpers.flight("gang", actors, { family: "pirate", homeCorporationID: corp, homeStationID,
    homeFactionID: affiliations.getCorporationAffiliation(corp).factionID, routeID: "gang-test",
    spawnGroupID: spawnGroupOfSize(npcData, hulls), currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1,
    phase: "roaming_camping", roamingGroupID: "gang_group", roamingPhase: "camping", roamingGateID: gate.itemID,
    entityIDs: [], materialized: true, nextTransitionAtMs: now });
  const roaming = kernel.createState({ seed: 42 });
  const { group } = kernel.upsertTaskGroup(roaming, {
    groupID: "gang_group", systemIDs: [SYSTEM, Number(gate.destinationSolarSystemID || gate.destinationID || SYSTEM + 1)],
    memberFlightIDs: [flight.flightID], timing: { transit: 60_000 },
  }, now - 60_000);
  Object.assign(group, {
    phase: kernel.PHASE.CAMPING, currentSystemID: SYSTEM, currentGateID: gate.itemID, routeCursor: 0, direction: 1,
    nextActionAtMs: now + 30 * 60_000,
    presence: { windowID: "gang-window", kind: "gate_camp", systemID: SYSTEM, gateID: gate.itemID,
      fromMs: now - 60_000, untilMs: now + 30 * 60_000, keys: [`system:${SYSTEM}`] },
  });
  const { state } = helpers.installUniverse({ runtime, actors, flights: [flight], roamingConflict: roaming, nowMs: now,
    corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "gang-test", kind: "network", systemIDs: [SYSTEM],
    endpointStationIDs: [homeStationID, homeStationID] }]);
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: PREY_CHARACTER, corporationID: 1000035 }, {
    itemID: 9988400012680, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 9_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
  }, SYSTEM);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: PREY_CHARACTER, _space: { shipID: prey.itemID } };
  scene.sessions.set(999994, prey.session);
  const spawned = [];
  t.after(() => {
    for (const e of spawned) require("../src/space/npc/npcService").destroyNpcControllerByEntityID(e.itemID);
    for (const e of spawned) scene.dynamicEntities.delete(e.itemID);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(999994);
    runtime.combatPilots.dropGrid(SYSTEM);
    runtime.fighterEscape.reset();
  });
  actors.forEach(actor => {
    const result = native.spawnNativeNpcEntityInSystem(SYSTEM, { profileQuery: profileID, entityType: "npc", transient: true,
      runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
      distanceFromSurfaceMeters: 8000, corporationIDOverride: corp });
    assert.equal(result.success, true, result.errorMsg);
    const e = result.data.entity;
    e.livingUniversePirate = true; e.livingUniverseFlightID = "gang"; e.npcEngagementPosture = "bystander";
    e.npcRole = "highsec_pirate";
    actor.liveEntityID = e.itemID; actor.state = "physical"; flight.entityIDs.push(e.itemID); spawned.push(e);
  });
  flight.leadEntityID = flight.entityIDs[0];
  runtime.machines.rebuildFlightSchedule(now, "test");
  // The prey survives the whole window (pirateGangsWorld keepCampTargetAlive).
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
  return { runtime, kernel, space, scene, flight, group, prey, spawned, anchor, behavior, state, factionID, native,
    get simNow() { return simNow; },
    // One second of the world: scene, the hulls' behaviour loop, then the runtime's own flight scheduler (the roaming path).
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
// physical() calls per scheduler tick (LU Perf: at most once per flight per tick).
function countPhysical(t, s) {
  const perTick = new Map();
  const real = s.runtime.fighterEscape.physical;
  t.mock.method(s.runtime.fighterEscape, "physical", (...args) => {
    perTick.set(s.simNow, (perTick.get(s.simNow) || 0) + 1);
    return real(...args);
  });
  return perTick;
}
const inWarp = e => String(e.mode || "").toUpperCase() === "WARP" || Boolean(e.pendingWarp || e.warpState || e.sessionlessWarpIngress);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const gangWarps = (lines, sender) => lines.filter(l => l.startsWith("[LivingWarp] flight=gang ") && (!sender || l.includes(` sender=${sender} `)));

// R1 (RED-FIRST): the F1-L5 shape. Two Kestrels shot by an Apocalypse (no scram) judge LEAVE; every hull starts the fighter-escape
// warp within 15 s, nothing locks or shoots the player after the leave line, no ball is removed from the grid, the hulls land within
// 100 km of each other, physical() runs at most once per tick; the plan then ends (size 0) and the flight is not stuck.
test("R1: a roaming pirate gang judged LEAVE against a stronger player warps off by its escape plan within 15 s, no locks, no ball removed", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  const physical = countPhysical(t, s);
  s.tick(2);   // the camp settles under its own roaming tick first
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave", "2 Kestrels against an Apocalypse leave");
  assert.equal(s.runtime.fighterEscape.active("gang"), true, "the leave verdict ordered the escape plan");
  const leaveAt = s.simNow;
  const warpedAt = new Map(), lockedAfter = new Set(), removed = new Set();
  s.tick(60, (now, second) => {
    if (second <= 10 && second % 2 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);   // the Apocalypse keeps shooting
    for (const e of s.spawned) {
      if (!warpedAt.has(e.itemID) && inWarp(e)) warpedAt.set(e.itemID, (now - leaveAt) / 1000);
      if (e.lockedTargets?.has?.(s.prey.itemID)) lockedAfter.add(e.itemID);
      if (!s.scene.dynamicEntities.has(e.itemID)) removed.add(e.itemID);
    }
  });
  const escapeWarps = gangWarps(lines, "fighter-escape");
  assert.ok(s.spawned.every(e => warpedAt.has(e.itemID) && warpedAt.get(e.itemID) <= 15),
    `every hull starts its escape warp within 15 s (${JSON.stringify([...warpedAt])}):\n${lines.filter(l => l.includes("flight=gang ")).join("\n")}`);
  assert.equal(new Set(escapeWarps.map(l => l.match(/ ship=(\d+)/)[1])).size, s.spawned.length, "one fighter-escape warp per hull");
  assert.deepEqual(gangWarps(lines).filter(l => !l.includes(" sender=fighter-escape ")), [], "no other warp (no nbl-flee, no flight-plan back)");
  assert.deepEqual([...lockedAfter], [], "no hull locks the player after the leave line");
  assert.deepEqual([...removed], [], "no ball removed from the grid");
  assert.equal(s.flight.materialized, true, "the flight is still on the grid (at its celestial)");
  const far = Math.max(...s.spawned.flatMap(a => s.spawned.map(b => dist(a.position, b.position))));
  assert.ok(far <= 100_000, `the hulls land within 100 km of each other (${Math.round(far / 1000)} km)`);
  assert.ok(s.spawned.every(e => dist(e.position, s.anchor.position) > 1_000_000), "the hulls are off the gate grid");
  assert.ok(s.spawned.every(e => !inWarp(e)), "landed");
  assert.equal(s.runtime.fighterEscape.size(), 0, "the plan ended at the landing");
  assert.ok(Math.max(...physical.values()) <= 1, `physical() at most once per tick (${JSON.stringify([...physical])})`);
  assert.ok(s.spawned.every(e => e.combatEscape !== true), "the escape flag is cleared when the plan ends");
});

// C1: a roaming camp that FIGHTS (own >= hostile) stays on the grid under the roaming tick: no escape plan, no warp, it locks.
test("C1: a roaming pirate camp that FIGHTS stays and fights under its roaming tick (no plan, no warp)", { skip }, t => {
  const s = stageGang(t, { hulls: 4, preyName: "Rifter" });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "fight");
  let locked = 0;
  s.tick(40, (now, second) => {
    if (second % 5 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    locked = Math.max(locked, s.spawned.filter(e => e.lockedTargets?.has?.(s.prey.itemID)).length);
  });
  assert.equal(s.runtime.fighterEscape.active("gang"), false, "a fighting camp has no escape plan");
  assert.deepEqual(gangWarps(lines), [], "no hull warps");
  assert.ok(locked > 0, "the camp locks the attacker");
  assert.ok(s.spawned.every(e => s.scene.dynamicEntities.has(e.itemID)), "every hull still on grid");
});

// C2: a scrammed roaming hull stays and fights: the plan turns 'staying' (escape_stay), the escape flag drops, the pin holds the gang
// on the grid, it locks the attacker and nothing warps.
// (One hit only: a LATER hit re-flags combatEscape through combatPilots.onHit even while the plan is staying - pre-existing for every
// fighter flight, livingCombatPilotsRuntime.js, outside this 1-file fix; reported to CPL + LU Fights.)
test("C2: a scrammed roaming gang judged LEAVE stays and fights (no escape warp)", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const lines = capture(t);
  const scrammed = new Set(s.spawned.map(e => e.itemID));
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity => scrammed.has(Number(entity?.itemID)) ? 2 : 0);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  let locked = 0;
  s.tick(30, () => { locked = Math.max(locked, s.spawned.filter(e => e.lockedTargets?.has?.(s.prey.itemID)).length); });
  assert.ok(lines.some(l => l.startsWith("[LivingPilot] flight=gang ") && l.includes("escape_stay")), "the stay line");
  assert.deepEqual(gangWarps(lines), [], "a scrammed hull cannot warp: no warp line");
  assert.ok(s.spawned.every(e => s.scene.dynamicEntities.has(e.itemID) && !inWarp(e)), "every hull still on grid");
  assert.ok(s.spawned.every(e => e.combatEscape !== true), "staying: the escape flag is off");
  assert.ok(locked > 0, "the scrammed gang locks the attacker (it fights)");
  assert.equal(s.runtime.fighterEscape.active("gang"), true, "the plan is kept (staying) for when the scram drops");
});

// C5 (IPL G4): the flight going virtual (the camp leaves the grid) ends the plan through end(): size 0, combatEscape false, and a
// later leave orders a new plan.
test("C5: a roaming flight cleaned up mid-escape ends its plan (size 0, combatEscape off) and a later leave orders anew", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.fighterEscape.active("gang"), true);
  const hulls = s.spawned.slice();
  s.runtime.machines.cleanupPhysicalFlight(s.flight, { reason: "virtualize" });
  assert.equal(s.runtime.fighterEscape.size(), 0, "no plan left behind by the virtualise");
  assert.equal(s.runtime.fighterEscape.active("gang"), false);
  assert.ok(hulls.every(e => e.combatEscape !== true), "combatEscape cleared with the plan");
  const counted = s.runtime.fighterEscape.counters.ordered;
  assert.equal(s.runtime.fighterEscape.order(s.flight, s.simNow, { reason: "assess" }), true, "a later leave orders a new plan");
  assert.equal(s.runtime.fighterEscape.counters.ordered, counted + 1);
});

// C7 (IPL G2): after the celestial landing nothing warps the gang back to its camp gate while the attacker is there (no
// sender=flight-plan / route warp), and the plan's landing hands the flight back to its roaming group.
test("C7: after the escape lands no flight-plan warp takes the roaming gang back to the camp gate while the attacker is there", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  s.tick(120);
  assert.ok(gangWarps(lines, "fighter-escape").length > 0, "the gang escaped");
  assert.deepEqual(gangWarps(lines, "flight-plan"), [], "no flight-plan warp back");
  assert.ok(s.spawned.every(e => dist(e.position, s.anchor.position) > 1_000_000), "still away from the camp gate");
  assert.equal(s.flight.roamingGroupID, "gang_group", "still a member of its roaming group");
  assert.equal(s.runtime.fighterEscape.size(), 0);
});

// C8 (LU Fights 'loss first'): a hull killed in the leave tick is booked once (one FightLoss / ledger loss), the rest escape.
test("C8: a hull killed in the leave tick is booked once and the rest of the roaming gang escapes", { skip }, t => {
  const s = stageGang(t, { hulls: 3 });
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  const victim = s.spawned[0];
  const actor = s.state.actors["gang-0"];
  // The production kill proof (a confirmed capsuleer outcome) for the dead hull, as the destruction path leaves it.
  const outcomes = s.runtime.capsuleerOutcomes;
  const realGet = outcomes.get;
  t.mock.method(outcomes, "get", (entityID, who) => Number(entityID) === victim.itemID
    ? { id: `outcome-${victim.itemID}`, preparedAtMs: s.simNow, sourceEntityID: victim.itemID, systemID: SYSTEM,
      pilot: { ownerKind: "livingUniverse", pilotID: actor.actorID } }
    : realGet.call(outcomes, entityID, who));
  assert.equal(npc.destroyNpcControllerByEntityID(victim.itemID).success, true, "the hull is destroyed");
  s.scene.dynamicEntities.delete(victim.itemID);
  s.tick(40);
  assert.equal(lines.filter(l => l.startsWith("[LivingFlightLoss] flight=gang ")).length, 1,
    `the dead hull is booked once:\n${lines.filter(l => l.includes("flight=gang")).join("\n")}`);
  assert.equal(Number(actor.lastRecordedLossEntityID), victim.itemID, "booked to its own actor");
  assert.ok(!s.flight.entityIDs.includes(victim.itemID), "the dead hull left the flight's list");
  const rest = s.spawned.slice(1);
  const escaped = new Set(gangWarps(lines, "fighter-escape").map(l => Number(l.match(/ ship=(\d+)/)[1])));
  assert.ok(rest.every(e => escaped.has(e.itemID)), "the surviving hulls escape\n" + lines.filter(l => l.includes("flight=gang")).join("\n") + JSON.stringify([s.flight.entityIDs, s.flight.lastError, s.flight.phase, s.runtime.fighterEscape.size()]));
});

// R1 (drones, LU Fights): drones already out when the gang turns to LEAVE are scooped before the escape warp (recall-before-warp
// e8301443), and none is left on the grid after the warp. Four Kestrels with Warrior IIs fight a Rifter, are ground down, re-judge to
// leave and fly the escape under the roaming tick.
test("R1 (drones): a roaming gang that turns to LEAVE with drones out scoops them before its escape warp, 0 left on grid", { skip }, t => {
  const s = stageGang(t, { hulls: 4, preyName: "Rifter" });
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
  assert.ok(drones().length > 0, `precondition: the fighting gang has its drones out (${drones().length})`);
  for (const e of s.spawned) e.conditionState = { ...(e.conditionState || {}), damage: 0.85, armorDamage: 0.85 };
  const atWarp = [];
  let warpSeen = false;
  s.tick(60, (now, second) => {
    if (second <= 15) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    sweep();
    if (!warpSeen && s.spawned.some(inWarp)) { warpSeen = true; atWarp.push(drones().length); }
  });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave", "re-judged to leave");
  assert.ok(warpSeen && gangWarps(lines, "fighter-escape").length === s.spawned.length,
    `every hull takes its escape warp:\n${lines.filter(l => l.includes("flight=gang ") && !l.includes("Retaliation")).join("\n")}`);
  assert.deepEqual(atWarp, [0], "no drone left out when the first hull enters warp");
  assert.equal(drones().length, 0, "no drone left on the grid after the warp");
});

// C3: after the escape lands the gang is its roaming group's again: when the group's camp timer runs out it moves on with the group
// (no stuck flight, no plan left).
test("C3: after the escape lands the roaming gang follows its group on (group in transit -> flight off the grid, no plan)", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const lines = capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  s.tick(90);   // past the combat pin's 60 s aggression grace: the fight is over
  assert.ok(gangWarps(lines, "fighter-escape").length > 0 && s.spawned.every(e => !inWarp(e)), "escaped and landed");
  assert.equal(s.runtime.fighterEscape.size(), 0);
  // The landing leaves the phase the escape warp set (no route replan for a roaming flight); the roaming path does not read it.
  assert.equal(s.flight.phase, "warping_across_system", "phase after the landing");
  // The camp is over: the kernel moves the group into transit (as its own CAMPING -> TRANSIT step does), and the flight's roaming
  // tick hands the gang to it.
  Object.assign(s.group, { phase: s.kernel.PHASE.TRANSIT, currentGateID: 0, nextActionAtMs: s.simNow + 60_000 });
  s.tick(2);
  assert.equal(s.flight.materialized, false, "the gang left its celestial with its group");
  assert.equal(s.flight.roamingGroupID, "gang_group");
  assert.equal(s.runtime.fighterEscape.size(), 0, "no plan left");
});

// C9 (CPL ad81019e): the GROUP path (tickRoamingConflict -> syncRoamingGroupFlights) must not take a leaving gang apart either. The
// gang is still aligning for its escape warp and no longer pinned (no lock, aggression grace gone) when the camp's own timer runs
// out: the group moves on (CAMPING -> TRANSIT), yet no hull is removed or re-phased before every hull has started its escape warp.
test("C9: a leaving roaming gang still aligning is not removed or re-projected when its group's camp ends; it flies its escape", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const config = require("../src/config");
  const saved = { livingConflictEnabled: config.livingConflictEnabled, livingConflictRoamingEnabled: config.livingConflictRoamingEnabled };
  Object.assign(config, { livingConflictEnabled: true, livingConflictRoamingEnabled: true });
  t.after(() => Object.assign(config, saved));
  s.group.route.routeID = "gang-test";   // a real group projects its flights onto its route
  const lines = capture(t);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  s.tick(1);
  assert.equal(s.flight.phase, "aligning", "precondition: the escape warp is planned and the gang aligns");
  for (const e of s.spawned) { const c = npc.getControllerByEntityID(e.itemID); if (c) c.lastAggressedAtMs = 0; }
  assert.equal(s.runtime.machines.isFlightPinnedByCombat(s.space, s.flight, s.simNow), false, "precondition: not pinned");
  s.group.nextActionAtMs = s.simNow;
  s.kernel.rebuildDeadlineHeap(s.state.roamingConflict);
  s.runtime.machines.tickRoamingConflict(s.space, s.simNow);
  assert.notEqual(s.group.phase, s.kernel.PHASE.CAMPING, "precondition: the camp ended and the group moved on");
  const warpedAt = new Map(), removedAt = new Map();
  s.tick(20, (now, second) => {
    s.runtime.machines.tickRoamingConflict(s.space, now);
    for (const e of s.spawned) {
      if (!warpedAt.has(e.itemID) && inWarp(e)) warpedAt.set(e.itemID, second);
      if (!removedAt.has(e.itemID) && !s.scene.dynamicEntities.has(e.itemID)) removedAt.set(e.itemID, second);
    }
  });
  const escaped = new Set(gangWarps(lines, "fighter-escape").map(l => Number(l.match(/ ship=(\d+)/)[1])));
  assert.ok(s.spawned.every(e => escaped.has(e.itemID)),
    `every hull starts its fighter-escape warp (${JSON.stringify([...escaped])}; removed ${JSON.stringify([...removedAt])}; phase ${s.flight.phase}):\n${lines.filter(l => l.includes("flight=gang ") && !l.includes("Retaliation")).join("\n")}`);
  for (const [id, second] of removedAt) {
    assert.ok(warpedAt.has(id) && warpedAt.get(id) < second, `hull ${id} is not removed before its escape warp started`);
  }
});

// ---- ADDENDUM 1 (coordinator d5f57be4, 04 Nov; LU Fights a6610551 + CPL ad81019e): a scrammed leaving hull keeps fighting ----------
// combatPilots.onHit re-flagged every hull of a 'leave' wing on each hit (combatEscape, and for non-pirates the BYSTANDER posture and
// the leave rearm), also while its escape plan was 'staying' because it is scrammed; escapeChanged('staying') fires once, so from the
// next hit on the hull dropped its lock and stopped firing: a free kill, against owner R5 (scrammed hulls stay and fight).
const hasLock = (s, e) => Boolean(e.lockedTargets?.has?.(s.prey.itemID));

// R-S1: a scrammed roaming pirate gang judged LEAVE, hit again and again, keeps its lock and keeps firing.
test("R-S1: a scrammed roaming pirate gang judged LEAVE keeps its lock and keeps firing through repeated hits", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const lines = capture(t);
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity => s.spawned.some(e => e.itemID === Number(entity?.itemID)) ? 2 : 0);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM, s.factionID), "leave");
  let hits = 0, lockedAfterHits = 0, flagged = 0, firing = 0;
  s.tick(40, (now, second) => {
    if (second >= 10 && second % 3 === 0) { npc.noteNpcIncomingAggression(s.spawned[second % 2], s.prey, now); hits += 1; }
    if (second >= 20) {
      lockedAfterHits = Math.max(lockedAfterHits, s.spawned.filter(e => hasLock(s, e)).length);
      flagged += s.spawned.filter(e => e.combatEscape === true).length;
      firing += s.spawned.filter(e => e.activeModuleEffects instanceof Map && e.activeModuleEffects.size > 0).length;
    }
  });
  assert.ok(hits >= 3, `hit ${hits} times`);
  assert.ok(lines.some(l => l.startsWith("[LivingPilot] flight=gang ") && l.includes("escape_stay")), "the stay line");
  assert.equal(flagged, 0, "no hull is flagged to leave while it is scrammed");
  assert.equal(lockedAfterHits, s.spawned.length, "every hull keeps its lock on the attacker after the repeated hits");
  assert.ok(s.spawned.every(e => hasLock(s, e)), "still locked at the end");
  assert.ok(firing > 0, "the gang keeps its weapons running");
  assert.deepEqual(gangWarps(lines), [], "no warp while scrammed");
});

// C-S2: the scram drops -> the plan goes back to leaving (scram-dropped) -> the gang holds fire and flies its escape.
test("C-S2: when the scram drops the roaming gang goes back to leaving: it holds fire and flies its escape", { skip }, t => {
  const s = stageGang(t);
  const npc = require("../src/space/npc/npcService");
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const lines = capture(t);
  let scram = true;
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity =>
    scram && s.spawned.some(e => e.itemID === Number(entity?.itemID)) ? 2 : 0);
  assert.equal(npc.noteNpcIncomingAggression(s.spawned[0], s.prey, s.simNow).success, true);
  s.tick(20, (now, second) => { if (second % 3 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now); });
  assert.ok(s.spawned.some(e => hasLock(s, e)), "precondition: the scrammed gang fights");
  scram = false;
  let lockedLate = 0;
  s.tick(40, (now, second) => {
    if (second <= 12 && second % 3 === 0) npc.noteNpcIncomingAggression(s.spawned[0], s.prey, now);
    if (second >= 5) lockedLate += s.spawned.filter(e => hasLock(s, e)).length;
  });
  assert.equal(lockedLate, 0, "from 5 s after the scram dropped no hull keeps a lock (R4 hold fire)");
  const escaped = new Set(gangWarps(lines, "fighter-escape").map(l => Number(l.match(/ ship=(\d+)/)[1])));
  assert.ok(s.spawned.every(e => escaped.has(e.itemID)), "every hull flies its escape once the scram is gone");
});
