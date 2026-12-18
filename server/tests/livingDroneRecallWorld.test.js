"use strict";

// Real-scene rows for SPEC-drone-recall-before-warp-20261103.md.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");
const { isEntityInActiveWarp } = require("../src/space/destiny/simulation/warpPhase");
const hasWarpOrder = (scene, hull) => Boolean(hull) && (scene.hasQueuedWarpOrder(hull) || hull.mode === "WARP");
const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
const FULL = () => ({ damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 });
const BAY = [{ typeID: 2486, quantity: 5 }]; // Warrior II, as in the NPC/player world control.
// The native think cadence of the opening proofs. Each lane (lock, hostile, drone) is armed at one
// think and committed at a later one, so a 1000 ms step turns every lane transition into a full
// second; the approved lock + 7 s ceiling is measured in these finer native ticks.
const NATIVE_TICK_MS = 250;

// c8 (TO): every row used to restart the fixture clock at the same NOW while the process-wide UTOPIA scene kept module
// cycle times from an earlier row's later clock (final run W5: a point effect started 42 s after the row's clock, so its
// deactivation locked the module for 47 s). Disposing the scene is refused while earlier rows' LU pilots remain
// (SCENE_HAS_ACTIVE_LU_PILOTS), so each row starts after the previous one instead (as nativeEscortDefenseWorld steps
// nextClock): 30 min later, and at least 1 min after the latest clock the previous row reached. TO condition: 22 rows
// stay inside the fixture's UTC day (NOW = 2027-01-15T08:00Z; 22 x 30 min ends 19:30Z), witnessed per row.
let stageClock = G.NOW, lastRowEndMs = 0;
function stage(t, { encounter = false, opponents = [] } = {}) {
  stageClock = Math.max(stageClock + 1_800_000, lastRowEndMs + 60_000);
  assert.equal(new Date(stageClock).toISOString().slice(0, 10), new Date(G.NOW).toISOString().slice(0, 10),
    "witness: every row's fixture clock stays inside the fixture's UTC day");
  const f = G.setup(t, { preyName: "Rifter", wings: [{ flightID: "guard", size: 2 }], opponents, nowMs: stageClock });
  t.after(() => { lastRowEndMs = Math.max(lastRowEndMs, f.clock.now); });
  // One clock for scene.tick, tickPhysical and the controllers' thinks: G.setup already makes Date.now
  // follow the fixture clock (combatGuardWorld.js:31); the process sim clock restarts at zero offset
  // so simNow() == Date.now() == f.clock. Witness: all three agree.
  const simClockModule = require("../src/space/npc/ambientTraffic/livingSimClock");
  simClockModule.getDefaultLivingSimClock().reset(0);
  assert.equal(simClockModule.simNow(), f.clock.now, "witness: process sim clock == fixture clock at stage start");
  assert.equal(f.scene.getCurrentSimTimeMs(), f.clock.now, "witness: scene sim time == fixture clock at stage start");
  const npc = G.arrivedWithoutCall(f);
  const ids = [...f.guard.entityIDs];
  let leaveLineAt = null;
  const damage = [];
  const warpStarts = [];
  const logger = require("../src/utils/logger"), info = logger.info;
  t.mock.method(logger, "info", (line, ...args) => {
    if (String(line).includes("flight=guard ") && String(line).includes("->leave")) leaveLineAt = f.clock.now;
    if (String(line).startsWith("[LivingWarp] flight=guard ")) {
      const shipID = Number(String(line).match(/ ship=(\d+)/)?.[1]);
      const actor = actors.find(a => a.liveEntityID === shipID);
      const left = [...f.scene.dynamicEntities.values()].filter(e => e.kind === "drone" &&
        (Number(e.controllerID) === shipID || actor?.liveDroneEntityIDs?.includes(e.itemID))).length;
      warpStarts.push({ line: String(line), left });
    }
    return info.call(logger, line, ...args);
  });
  const interop = f.space.droneInterop, apply = interop.applyWeaponDamageToTarget;
  t.mock.method(interop, "applyWeaponDamageToTarget", (scene, drone, target, amount, now) => {
    const result = apply.call(interop, scene, drone, target, amount, now);
    if (ids.includes(Number(drone.controllerID)) && target.itemID === f.prey.itemID) {
      damage.push({ at: now, afterLeave: leaveLineAt !== null });
    }
    return result;
  });
  const actors = f.guard.actorIDs.map(id => f.state.actors[id]);
  for (const actor of actors) actor.droneBay = structuredClone(BAY);
  f.prey.conditionState = FULL();
  if (encounter) f.guard.encounterID = "drone-recall-world-encounter";
  assert.equal(npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, f.clock.now).success, true);
  const sweep = () => f.runtime.machines.syncFlightDroneEngagement(f.space, f.clock.now);
  const knownDroneIDs = new Set();
  const drones = () => {
    const found = [...f.scene.dynamicEntities.values()].filter(e => e.kind === "drone" &&
      (ids.includes(Number(e.controllerID)) || knownDroneIDs.has(e.itemID)));
    for (const drone of found) knownDroneIDs.add(drone.itemID);
    return found;
  };
  const remainingLockFor = (target, parentIDs = ids) => Math.max(0, ...parentIDs.map(id => {
    const hull = f.scene.getEntityByID(id);
    if (f.scene.getTargetsForEntity(hull).includes(target.itemID)) return 0;
    const pending = f.scene.getSortedPendingTargetLocks(hull).find(row => row.targetID === target.itemID);
    return pending ? Math.max(0, pending.completeAtMs - f.clock.now)
      : require("../src/space/runtime/targeting").computeTargetLockDurationMs(hull, target);
  }));
  // One native step at NATIVE_TICK_MS = production's own cadence: NPC controllers think every
  // thinkIntervalMs (npcBehaviorLoop.js:4542, default 250 ms) inside the 100 ms runtime tick
  // (runtimeClock.js:24 RUNTIME_TICK_INTERVAL_MS). No forced think: each controller's own
  // nextThinkAtMs decides, then the flight sweep.
  const nativeTick = () => {
    f.clock.now += NATIVE_TICK_MS;
    f.scene.tick(f.clock.now);
    sweep();
  };
  // The REAL native lock time of each parent: the completion of its actual pending lock (read
  // while pending), else the scene time it was first seen locked. The ceiling is that time + 7000.
  const nativeLockDoneAt = (target, parentIDs, seen) => {
    for (const id of parentIDs) {
      const hull = f.scene.getEntityByID(id);
      const row = f.scene.getSortedPendingTargetLocks(hull).find(r => r.targetID === target.itemID);
      if (row) seen.set(id, row.completeAtMs);
      else if (!seen.has(id) && f.scene.getTargetsForEntity(hull).includes(target.itemID)) seen.set(id, f.clock.now);
    }
    return seen.size === parentIDs.length ? Math.max(...seen.values()) : null;
  };
  // The reach of the hull's own hostile modules from native state (a module that declares no reach gates
  // nothing). npcModuleLanes.js skips a hostile module whose target is beyond this reach + 1 m, so the
  // hostile phase, and then the drone phase, cannot commit before the hull is in range.
  const hostileReachOf = hull => {
    const equipment = require("../src/space/npc/npcEquipment");
    const reaches = equipment.getNpcHostileModules(hull)
      .map(({ moduleItem }) => Number(equipment.estimateNpcHostileEffectiveRange(hull, moduleItem)) || 0);
    return reaches.length === 0 || reaches.some(reach => reach <= 0) ? Infinity : Math.max(...reaches);
  };
  const nativeInRangeAt = (target, parentIDs, inRange) => {
    const range = require("../src/space/destiny/authority/sceneRangeDecision");
    for (const id of parentIDs) {
      const hull = f.scene.getEntityByID(id);
      if (!inRange.has(id) && range.getSceneSurfaceDistance(f.scene, hull, target, { nowMs: f.clock.now }) <= hostileReachOf(hull) + 1) {
        inRange.set(id, f.clock.now);
      }
    }
    return inRange.size === parentIDs.length ? Math.max(...inRange.values()) : null;
  };
  // approachMs > 0 (a landed regroup): the 7 s ceiling starts at the later of the real lock time and the FIRST
  // native time every affected hull is inside its own weapon reach, and the approach itself must finish within
  // approachMs of the call (an orbit that never closes is RED, not a wider ceiling).
  const waitForTarget = (target, { parentIDs = ids, minimumAt = 0, approachMs = 0 } = {}) => {
    const seen = new Map(), inRange = new Map(), startedAt = f.clock.now;
    const guardAt = f.clock.now + remainingLockFor(target, parentIDs) + 14000 + approachMs;
    const readyAt = () => {
      const done = nativeLockDoneAt(target, parentIDs, seen);
      if (!approachMs) return done;
      const arrived = nativeInRangeAt(target, parentIDs, inRange);
      return done === null || arrived === null ? null : Math.max(done, arrived);
    };
    const first = readyAt();
    let latestAt = first !== null ? Math.min(guardAt, first + 7000) : guardAt;
    const assigned = () => drones().filter(drone => parentIDs.includes(Number(drone.controllerID)) &&
      Number(drone.droneCombat?.targetID) === target.itemID).length === parentIDs.length * 5;
    sweep();
    if (minimumAt) assert.equal(assigned(), false, "a genuinely new phase cannot launch at the final-gate instant");
    while (!assigned() && f.clock.now + NATIVE_TICK_MS <= latestAt) {
      nativeTick();
      const done = readyAt();
      if (done !== null) latestAt = Math.min(guardAt, done + 7000);
      if (approachMs) assert.ok(inRange.size === parentIDs.length || f.clock.now - startedAt <= approachMs,
        "approach witness: every regrouped hull is inside its weapon reach within " + approachMs + " ms of landing");
    }
    assert.ok(assigned(), "native targeting/readiness establishes every affected wing within the real native lock time +7s");
    if (minimumAt) assert.ok(f.clock.now >= minimumAt + 600);
    assert.ok(f.clock.now <= latestAt);
  };
  const launch = () => {
    // TO-approved R1: establish the same positive precondition through true
    // canonical locks/readiness before starting the unchanged safety scenario.
    const startedAt = f.clock.now;
    const expectedDrones = ids.length * BAY.reduce((sum, row) => sum + row.quantity, 0);
    const lockDuration = require("../src/space/runtime/targeting").computeTargetLockDurationMs;
    const remainingLockMs = Math.max(0, ...ids.map(id => {
      const hull = f.scene.getEntityByID(id);
      if (f.scene.getTargetsForEntity(hull).includes(f.prey.itemID)) return 0;
      const pending = f.scene.getSortedPendingTargetLocks(hull).find(row => row.targetID === f.prey.itemID);
      return pending ? Math.max(0, pending.completeAtMs - startedAt) : lockDuration(hull, f.prey);
    }));
    const seen = new Map();
    const guardAt = startedAt + remainingLockMs + 14000;
    let latestAt = guardAt;
    sweep();
    const parentsLocked = () => ids.every(id => f.scene.getTargetsForEntity(f.scene.getEntityByID(id)).includes(f.prey.itemID));
    while ((drones().length < expectedDrones || !parentsLocked()) && f.clock.now + NATIVE_TICK_MS <= latestAt) {
      nativeTick();
      { const done = nativeLockDoneAt(f.prey, ids, seen); if (done !== null) latestAt = Math.min(guardAt, done + 7000); }
    }
    assert.ok(drones().length >= 5, "precondition: the wing is fighting the player with its drones out");
    assert.equal(drones().length, expectedDrones, "all capable wings are out before the safety scenario starts");
    assert.ok(f.clock.now <= latestAt, "capable launch keeps the real native lock time +7s ceiling");
    assert.ok(drones().every(drone => {
      const parent = f.scene.getEntityByID(Number(drone.controllerID));
      return parent && f.scene.getTargetsForEntity(parent).includes(f.prey.itemID);
    }), "every launched wing has a genuinely locked parent");
  };
  // A second, stronger hostile lands. The real C1 landing event turns fight into leave.
  const leave = () => {
    const stronger = f.addPlayer("Apocalypse", G.OWNER + 77);
    stronger.conditionState = FULL();
    f.hostility.markHostile(G.OWNER + 77, G.ANGELS);
    f.clock.now += 2000;
    require("../src/space/liveEvents/livingPilotEvents")
      .emitPlayerEvent("playerLandedOnGrid", stronger, G.UTOPIA, f.clock.now);
    assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave");
    assert.ok(ids.every(id => f.scene.getEntityByID(id).combatEscape === true));
  };
  const fullBay = () => {
    for (const actor of actors) assert.deepEqual(condition.droneBay(actor), BAY, "bay stock conserved");
  };
  // The fight ends through a real native action: the player leaves the grid by the normal
  // dynamic-entity removal path (the one a dock or jump uses), then one native tick lets every
  // hull's own think drop its target and locks. Nothing is removed by hand from a hull.
  // The same player lands on the grid again through the normal spawn path (the C1 landing event).
  const landPrey = () => {
    const landed = f.scene.spawnDynamicEntity(f.prey, {});
    assert.equal(landed.success, true, landed.errorMsg);
    // The same prey (ID, hull object, session) is back on the grid through the normal admission path.
    assert.equal(f.scene.getEntityByID(f.prey.itemID), f.prey);
    assert.ok(f.prey.session && f.prey.session.characterID, "the landed prey keeps its session");
  };
  const losePrey = () => {
    const removed = f.scene.removeDynamicEntity(f.prey.itemID, { allowSessionOwned: true });
    assert.equal(removed.success, true, removed.errorMsg);
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
  };

  return { f, npc, ids, actors, sweep, drones, launch, leave, fullBay, damage, warpStarts,
    remainingLockFor, waitForTarget, nativeLockDoneAt, losePrey, landPrey, nativeTick, hostileReachOf,
    get leaveLineAt() { return leaveLineAt; } };
}

test("W1 world: a real leave verdict scoops the drones in one sweep, before warp, with no loss", { skip }, t => {
  const w = stage(t);
  w.launch();
  G.tickHulls(w.f, w.ids, 5, { each: () => { w.f.prey.conditionState = FULL(); w.sweep(); } });
  assert.ok(w.damage.length > 0, "precondition: drone damage events on the attacker before leave");
  w.leave();
  assert.ok(w.leaveLineAt !== null, "the leave line was emitted");
  assert.ok(w.ids.every(id => !hasWarpOrder(w.f.scene, w.f.scene.getEntityByID(id))), "no warp order yet");
  w.sweep();
  assert.equal(w.drones().length, 0, "the leave sweep scooped every drone");
  w.fullBay();
  let warped = false;
  for (let i = 0; i < 90 && w.f.guard.materialized; i++) {
    w.f.clock.now += 1000;
    w.f.scene.tick(w.f.clock.now);
    w.f.runtime.machines.tickPhysical(w.f.space, w.f.patrol, w.f.guard, w.f.clock.now);
    w.sweep();
    warped ||= w.ids.some(id => isEntityInActiveWarp(w.f.scene.getEntityByID(id)));
  }
  assert.ok(warped || !w.f.guard.materialized, "the wing really left the grid");
  assert.ok(w.warpStarts.length > 0, "a real [LivingWarp] start was logged");
  assert.ok(w.warpStarts.every(row => row.left === 0), "every scoop precedes its matching [LivingWarp] start");
  assert.equal(w.drones().length, 0, "no drone remains after the escape");
  assert.equal(w.damage.filter(hit => hit.afterLeave).length, 0, "zero drone damage events on the attacker after the leave line");
  w.fullBay();
});

test("W1 order control: the escape warp scoops at align start even without a drone sweep", { skip }, t => {
  const w = stage(t);
  w.launch();
  w.leave();
  w.f.runtime.machines.tickPhysical(w.f.space, w.f.patrol, w.f.guard, w.f.clock.now);
  assert.equal(w.f.guard.phase, "aligning", "the fighter escape has planned its warp");
  assert.equal(w.drones().length, 0, "scooped by the warp order without waiting for the sweep");
  w.fullBay();
});

test("W2 world: a journey warps to its exit gate and changes system without abandoning drones or reducing its bay", { skip }, t => {
  const w = stage(t);
  w.launch();
  const { f } = w;
  const launched = w.drones().map(d => d.itemID);
  t.after(() => {
    for (const id of launched) if (f.scene.getEntityByID(id)) f.scene.removeDynamicEntity(id);
  });
  // The fight is over; the next journey begins well away from the exit gate.
  // No sweep is run during this trip: the journey's own warp order must scoop.
  f.runtime.combatPilots.releaseCombat(f.guard.flightID, "journey-test");
  f.runtime.combatPilots.dropGrid(G.UTOPIA);
  // TO R3: explicit non-fight setup before this deliberately requested travel.
  for (const id of w.ids) f.scene.getEntityByID(id).c1Fight = false;
  for (const id of w.ids) {
    const hull = f.scene.getEntityByID(id);
    hull.position = { ...hull.position, x: hull.position.x + 300_000_000_000 };
    hull.lockedTargets?.clear();
    hull.activeModuleEffects?.clear();
    const c = w.npc.getControllerByEntityID(id);
    c.currentTargetID = 0; c.preferredTargetID = 0; c.lastAggressorID = 0; c.lastAggressedAtMs = 0;
  }
  const data = require("../src/space/worldData");
  const destination = data.getStargatesForSystem(G.LITOM).find(g => g.destinationSolarSystemID === G.UTOPIA);
  assert.ok(destination);
  assert.equal(f.runtime.journeys.assign(f.guard.flightID, { ownerID: "drone-recall-trip", kind: "escort",
    destination: { systemID: G.LITOM, anchorID: destination.itemID } }, f.clock.now).success, true);
  let warped = false;
  for (let i = 0; i < 300 && f.guard.currentSystemID === G.UTOPIA; i++) {
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
    f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
    warped ||= w.ids.some(id => isEntityInActiveWarp(f.scene.getEntityByID(id)));
  }
  assert.equal(warped, true, "the journey really warped across the old system");
  assert.equal(f.guard.currentSystemID, G.LITOM, `journey crossed the gate: ${f.guard.lastError}`);
  assert.equal(w.drones().length, 0, "no abandoned drone in the old system");
  w.fullBay();
});

test("W3 world control: a wing that stays and fights keeps the same live drones", { skip }, t => {
  const w = stage(t);
  w.launch();
  const first = w.drones().map(d => d.itemID).sort();
  G.tickHulls(w.f, w.ids, 10, { each: () => { w.f.prey.conditionState = FULL(); w.sweep(); } });
  assert.equal(w.f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "fight");
  assert.deepEqual(w.drones().map(d => d.itemID).sort(), first, "no recall or relaunch during a continuing fight");
  w.fullBay();
});

test("W5 world: C1 cancels an aligning journey warp and the wing relaunches within one sweep", { skip }, t => {
  const w = stage(t);
  w.launch();
  const { f } = w;
  w.losePrey();
  f.runtime.combatPilots.releaseCombat(f.guard.flightID, "journey-test");
  f.runtime.combatPilots.dropGrid(G.UTOPIA);
  const far = { position: { ...f.prey.position, x: f.prey.position.x + 300_000_000_000 } };
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, f.guard, far, 0, f.clock.now, "mission").success, true);
  assert.equal(w.drones().length, 0, "scooped at the journey's align start");
  for (let i = 0; i < 20 && !w.ids.some(id => hasWarpOrder(f.scene, f.scene.getEntityByID(id))); i++) {
    f.clock.now += 100;
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
  }
  assert.ok(w.ids.some(id => hasWarpOrder(f.scene, f.scene.getEntityByID(id))), "the journey has issued a queued or aligning warp");
  assert.ok(w.ids.every(id => !isEntityInActiveWarp(f.scene.getEntityByID(id))), "precondition: the order has not entered active warp");
  w.landPrey();
  const pointed = f.scene.getEntityByID(w.ids[0]);
  pointed.passiveDerivedState = { ...pointed.passiveDerivedState,
    attributes: { ...pointed.passiveDerivedState?.attributes, 104: 1 } };
  assert.equal(w.npc.noteNpcIncomingAggression(pointed, f.prey, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "fight");
  f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
  // Stop follows WarpTo in the native queue; observe its application, then the first sweep.
  f.clock.now += 1000;
  f.scene.tick(f.clock.now);
  assert.ok(w.ids.every(id => !hasWarpOrder(f.scene, f.scene.getEntityByID(id))), "C1 cancelled the queued or aligning warps");
  w.waitForTarget(f.prey, { minimumAt: f.clock.now }); // TO R4 new post-cancel phase.
  w.sweep();
  assert.ok(w.drones().length >= 5, "drones are back out within one sweep of the fight hold");
  t.diagnostic(`cancel applied on native tick; remaining warp orders 0; relaunched ${w.drones().length} drones`);
  w.fullBay();
});

for (const sender of ["hunt-move", "hunt-retreat", "nbl-flee", "nbl-pursuit", "nbl-drifter", "nbl-idle-anchor", "nbl-follow"]) {
  test(`warp sender ${sender}: the behaviour-loop order scoops before the engine starts aligning`, { skip }, t => {
    const w = stage(t);
    w.launch();
    const hull = w.f.scene.getEntityByID(w.ids[0]);
    hull.c1Fight = false;
    assert.equal(hasWarpOrder(w.f.scene, hull), false, "precondition: no previous warp order");
    const before = [...w.actors[0].liveDroneEntityIDs];
    const destination = { ...hull.position, x: hull.position.x + 300_000_000_000 };
    const result = require("../src/space/npc/npcBehaviorLoop").__testing.beginNpcWarpToPoint(
      w.f.scene, hull, w.npc.getControllerByEntityID(hull.itemID), destination,
      { nowMs: w.f.clock.now, warpSender: sender });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(hasWarpOrder(w.f.scene, hull), "the engine received the warp");
    assert.ok(before.every(id => !w.f.scene.getEntityByID(id)), "every drone was scooped at the order");
    const owned = () => [...w.f.scene.dynamicEntities.values()].filter(e => e.kind === "drone" &&
      (Number(e.controllerID) === hull.itemID || before.includes(e.itemID)));
    assert.equal(owned().length, 0, "no live owned drone at the admitted warp call's return");
    w.fullBay();
    let activeAt = null;
    for (let tick = 0; tick < 90; tick++) {
      w.f.clock.now += 1000;
      w.f.scene.tick(w.f.clock.now);
      assert.equal(owned().length, 0, "no live owned drone before or at the first native active-warp tick");
      if (isEntityInActiveWarp(hull)) { activeAt = w.f.clock.now; break; }
    }
    assert.ok(activeAt !== null, "the sender's real admitted order entered active warp");
    w.fullBay();
    t.diagnostic(`${sender}: real active warp at ${activeAt}; owned drones 0; bay conserved; ` +
      `admission-log rows ${JSON.stringify(w.warpStarts.filter(row => row.line.includes(`sender=${sender} `)))}`);
  });
}

test("W4 world: an encounter hull shot by a player launches its drones at that player", { skip }, t => {
  const w = stage(t, { encounter: true });
  // Tick target selection, but do not configure a second NPC encounter side: the player's
  // aggression must work through the common flight sweep, as ordinary retaliation does.
  w.launch(); // TO R4: genuine native locks/readiness before the unchanged positive.
  const onPlayer = w.drones().filter(d => Number(d.droneCombat?.targetID) === w.f.prey.itemID);
  assert.ok(onPlayer.length >= 5, `drones engaging the encounter's player aggressor: ${onPlayer.length}`);
});

for (const playerTakesOver of [false, true]) {
  test(`W4 world: an encounter wing already fighting an NPC; player takes over=${playerTakesOver}`, { skip }, t => {
    // TO 00:23 option (i): the NPC fight is a REAL conflict encounter. Its own producer (materializeConflictEncounter
    // -> configureConflictCombat) spawns the opposing LU flight and makes both sides hostile through its mutual
    // allowFriendlyNpcTargets handshake (npcCombatTargetAdmission.js isFriendlyCombatTarget, equal operatorKind).
    // No hand-set target, relation or order. The opposing employer is Caldari Navy (500001), not a friend of the
    // guard's Angel Cartel (500011) in factionFriendship.
    // c3 (TO ruling 1): the wing is the encounter ATTACKER. configureConflictCombat arms every attacker, but arms a
    // defender only for an armed-responder role (roleTaxonomy: escort, police); this wing's role is "combat", so as
    // the defender it was given weapons off and no drone launch (livingUniverseRuntime.js:5097-5136).
    const w = stage(t, { encounter: true, opponents: [{ flightID: "w4-foe", size: 1, corporationID: 1000035,
      factionID: 500001, stationID: 60003760, homeSystemID: 30000142 }] });
    // The prey that noted the first aggression is the group's sticky C4 primary (intended). The player leaves
    // the grid by the normal removal path first, so the encounter's NPC side is the only eligible threat.
    w.losePrey();
    const drones = require("../src/services/drone/droneRuntime");
    const enemyFlight = w.f.opponents[0];
    // The real roaming producer anchors an encounter at the stargate (livingRoamingKernel.js:697-698 ->
    // livingUniverseRuntime.js:7268-7269), as N7d; production getConflictAnchor has no planet fallback.
    const encounterGate = w.f.scene.staticEntities.find(entity => entity.kind === "stargate");
    assert.ok(encounterGate, "precondition: the encounter system has a real stargate anchor");
    const encounter = { encounterID: w.f.guard.encounterID, phase: "active", targetSystemID: w.f.scene.systemID,
      targetAnchorID: encounterGate.itemID, targetGateID: encounterGate.itemID,
      attackerFlightID: w.f.guard.flightID, defenderFlightID: enemyFlight.flightID,
      attackerActorIDs: [...w.f.guard.actorIDs], defenderActorIDs: [...enemyFlight.actorIDs],
      materialized: false, playerNeutral: true, endsAtMs: w.f.clock.now + 120_000 };
    require("../src/space/npc/ambientTraffic/livingConflictRuntime")._testing.ensureState(w.f.state);
    w.f.state.encounters[encounter.encounterID] = encounter;
    enemyFlight.encounterID = encounter.encounterID;
    const configured = w.f.runtime.machines.materializeConflictEncounter(w.f.space, encounter, w.f.clock.now);
    assert.equal(configured.success, true, configured.errorMsg);
    encounter.materialized = true;
    const opponent = w.f.scene.getEntityByID(w.f.state.actors[enemyFlight.actorIDs[0]].liveEntityID);
    assert.ok(opponent?.nativeNpc, "the encounter producer materialized the opposing LU hull");
    const wingHulls = w.actors.map(actor => w.f.scene.getEntityByID(actor.liveEntityID));
    // Pre-flight G1: the producer spawns its defender side 8 km off the encounter anchor; the row is about drone
    // targeting, not approach, so the opponent stands inside the wing's reach before the measured window.
    assert.equal(w.f.scene.teleportDynamicEntityToPoint(opponent,
      { ...wingHulls[0].position, x: wingHulls[0].position.x + 1500 }, { direction: { x: 1, y: 0, z: 0 } }).success, true);
    for (const hull of wingHulls) {
      const placed = w.f.scene.getEntitySurfaceDistance(hull, opponent);
      assert.ok(placed <= w.hostileReachOf(hull) && placed <= 20_000,
        `precondition: every wing hull stands inside its weapon reach and drone range of the opponent (${Math.round(placed)} m)`);
    }
    // Pre-flight A1: admissible both ways through the producer's own handshake, before the window and after the
    // first native think below.
    const admission = require("../src/space/npc/npcBehaviorLoop").__testing;
    const admitted = () => wingHulls.every(hull => admission.isValidCombatTarget(hull, opponent) === true &&
      admission.isFriendlyCombatTarget(hull, opponent) === false && admission.isFriendlyCombatTarget(opponent, hull) === false);
    assert.ok(admitted(), "witness: the encounter producer makes the opponent admissible to every wing hull");
    const shieldOf = hull => Number(hull.conditionState?.shieldCharge ?? 1);
    const shieldAtStart = new Map([opponent, ...wingHulls].map(hull => [hull.itemID, shieldOf(hull)]));
    for (let k = 0; k < 160 && !w.actors.every(a => w.npc.getControllerByEntityID(a.liveEntityID).currentTargetID === opponent.itemID); k++) {
      w.nativeTick();
    }
    w.nativeTick();
    assert.ok(admitted(), "witness: the opponent stays admissible after the native think");
    assert.ok(w.actors.every(a => w.npc.getControllerByEntityID(a.liveEntityID).currentTargetID === opponent.itemID),
      "native selection makes the real NPC aggressor every wing's target");
    // The producer's own one-shot launch (deferred until the real parent lock, then retried once by the flight
    // sweep) replaces the row's former direct spawnTransientNpcDroneWing loop. The same ceiling: every wing's
    // five drones on the opponent within the real native lock completion + 7 s.
    w.waitForTarget(opponent);
    const oldIDs = w.drones().map(d => d.itemID).sort();
    assert.equal(oldIDs.length, 10, "precondition: the encounter already has two NPC-targeted wings");
    if (playerTakesOver) {
      // The Rifter leaves the grid by the normal NPC destroy path and the same player lands again through the normal
      // spawn path and really aggresses; native selection must then move every wing to the player (no hand-set target).
      w.npc.destroyNpcControllerByEntityID(opponent.itemID, { removeContents: true });
      w.landPrey();
      for (const hull of wingHulls) {
        assert.equal(w.npc.noteNpcIncomingAggression(hull, w.f.prey, w.f.clock.now).success, true);
      }
      for (let k = 0; k < 160 && !w.actors.every(a => w.npc.getControllerByEntityID(a.liveEntityID).currentTargetID === w.f.prey.itemID); k++) {
        w.nativeTick();
      }
      assert.ok(w.actors.every(a => w.npc.getControllerByEntityID(a.liveEntityID).currentTargetID === w.f.prey.itemID),
        "native selection moves every wing to the landed player");
    }
    if (playerTakesOver) w.waitForTarget(w.f.prey); // TO R4: native retarget lock/readiness.
    w.sweep();
    const expected = playerTakesOver ? w.f.prey.itemID : opponent.itemID;
    assert.equal(w.drones().length, 10);
    assert.ok(w.drones().every(d => Number(d.droneCombat?.targetID) === expected),
      "all drones follow the hull's own target; NPC-only encounters retain their assignment");
    if (!playerTakesOver) assert.deepEqual(w.drones().map(d => d.itemID).sort(), oldIDs);
    const after = w.drones().map(d => d.itemID).sort();
    w.sweep();
    assert.deepEqual(w.drones().map(d => d.itemID).sort(), after, "no repeated relaunch on a stable target");
    w.fullBay();
    if (!playerTakesOver) assert.ok([opponent, ...wingHulls].some(hull => shieldOf(hull) < shieldAtStart.get(hull.itemID)),
      "witness: the encounter produced real weapon damage between the two sides (no order, no hand-set hit)");
  });
}

for (const sender of ["flight-plan", "mission", "mission-escape", "police-tour", "flight-escape"]) {
  test(`owner align start: ${sender} scoops at plan creation before any matching warp log`, { skip }, t => {
    const w = stage(t);
    w.launch();
    const { f } = w;
    w.losePrey();
    f.runtime.combatPilots.releaseCombat(f.guard.flightID, "align-order-row");
    f.runtime.combatPilots.dropGrid(G.UTOPIA);
    // TO R3: explicit non-fight setup before this deliberately requested travel.
    for (const id of w.ids) f.scene.getEntityByID(id).c1Fight = false;
    assert.equal(w.drones().length, 10, "precondition: live drones before the travel order");
    const before = w.warpStarts.length;
    const far = { position: { ...f.prey.position, x: f.prey.position.x + 300_000_000_000 } };
    assert.equal(f.runtime.pilots.warpFlightTo(f.space, f.guard, far, 0, f.clock.now, sender).success, true);
    assert.equal(f.guard.phase, "aligning", "the journey is at align start");
    assert.equal(w.warpStarts.length, before, "no [LivingWarp] start has happened yet");
    assert.ok(w.ids.every(id => !hasWarpOrder(f.scene, f.scene.getEntityByID(id))), "the engine has not received any warp yet");
    assert.equal(w.drones().length, 0, "the travel order already scooped every drone at align start");
    w.fullBay();
    for (let i = 0; i < 30 && w.warpStarts.length === before; i++) {
      f.clock.now += 100;
      f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
    }
    const starts = w.warpStarts.slice(before).filter(row => row.line.includes(`sender=${sender} `));
    assert.ok(starts.length > 0, "the planned order reached its real engine warp start");
    assert.ok(starts.every(row => row.left === 0), "scoop precedes every matching [LivingWarp] line");
    w.fullBay();
  });
}

test("R3 control: real releaseCombat and dropGrid before deliberate travel, without a fight-flag clear", { skip }, t => {
  const w = stage(t);
  w.launch();
  const { f } = w;
  w.losePrey();
  const released = f.runtime.combatPilots.releaseCombat(f.guard.flightID, "native-release-control");
  f.runtime.combatPilots.dropGrid(G.UTOPIA);
  const afterRelease = w.ids.map(id => {
    const hull = f.scene.getEntityByID(id), controller = w.npc.getControllerByEntityID(id);
    return { id, c1Fight: hull.c1Fight, runtimeKind: controller.runtimeKind,
      order: controller.manualOrder, effects: [...hull.activeModuleEffects.values()].map(e => e.effectName) };
  });
  const far = { position: { ...f.prey.position, x: f.prey.position.x + 300_000_000_000 } };
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, f.guard, far, 0, f.clock.now, "mission").success, true);
  const startedAt = f.clock.now;
  while (!w.warpStarts.length && f.clock.now < startedAt + 3000) {
    f.clock.now += 100;
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
  }
  console.log("B21_RELEASE_TRAVEL_CONTROL", JSON.stringify({ released, afterRelease,
    warpStarts: w.warpStarts, phase: f.guard.phase,
    hulls: w.ids.map(id => { const h = f.scene.getEntityByID(id); return { id,
      c1Fight: h.c1Fight, pendingWarp: Boolean(h.pendingWarp), warp: Boolean(h.warpState) }; }) }));
  assert.ok(w.warpStarts.length > 0, "a genuinely released wing reaches its native warp start within the existing3s deadline");
  assert.ok(w.warpStarts.every(row => row.left === 0));
  w.fullBay();
});

test("W5 regroup: a separated fighting hull scoops before its regroup warp and relaunches on the first landed sweep", { skip }, t => {
  const w = stage(t);
  w.launch();
  const { f } = w;
  const runner = f.scene.getEntityByID(w.ids[0]), anchor = f.scene.getEntityByID(w.ids[1]);
  // A separated member that must return to the pointed hull's fight grid.
  anchor.passiveDerivedState = { ...anchor.passiveDerivedState,
    attributes: { ...anchor.passiveDerivedState?.attributes, 104: 1 } };
  assert.equal(w.npc.noteNpcIncomingAggression(anchor, f.prey, f.clock.now).success, true);
  assert.equal(f.scene.teleportDynamicEntityToPoint(runner,
    { ...anchor.position, x: anchor.position.x + 300_000_000_000 }, { direction: { x: 1, y: 0, z: 0 } }).success, true);
  const before = [...w.actors[0].liveDroneEntityIDs];
  f.clock.now += 1000;
  f.scene.tick(f.clock.now);
  assert.ok(Math.hypot(runner.position.x - anchor.position.x, runner.position.y - anchor.position.y,
    runner.position.z - anchor.position.z) > 150_000, "precondition: the real teleport separated the hull");
  f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
  assert.ok(hasWarpOrder(f.scene, runner), "the real fight hold ordered the separated hull's regroup");
  assert.ok(before.every(id => !f.scene.getEntityByID(id)), "scooped at the regroup's align order");
  assert.equal(w.actors[1].liveDroneEntityIDs.length, 5, "the hull remaining in the fight keeps its drones");
  assert.ok(w.warpStarts.some(row => row.line.includes("sender=fight-regroup ") && row.left === 0),
    "no drone was present at its matching regroup [LivingWarp] start");
  let warped = false;
  for (let i = 0; i < 240; i++) {
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, f.clock.now);
    warped ||= isEntityInActiveWarp(runner);
    if (warped && !hasWarpOrder(f.scene, runner)) break;
  }
  assert.equal(warped, true, "a real regroup warp occurred");
  assert.ok(!hasWarpOrder(f.scene, runner), "the regroup really landed");
  assert.ok(Math.hypot(runner.position.x - anchor.position.x, runner.position.y - anchor.position.y,
    runner.position.z - anchor.position.z) < 20_000, "back inside drone control range on the fight grid");
  w.waitForTarget(f.prey, { parentIDs: [runner.itemID], minimumAt: f.clock.now, approachMs: 30_000 });
  w.sweep();
  assert.equal(w.actors[0].liveDroneEntityIDs.length, 5, "relaunched on the first sweep after regroup landing");
  assert.ok(w.actors[0].liveDroneEntityIDs.every(id =>
    f.scene.getEntityByID(id)?.droneCombat?.targetID === f.prey.itemID));
  assert.ok(before.every(id => !f.scene.getEntityByID(id)), "no previous drone left behind");
  t.diagnostic(`regroup active warp witnessed, landed inside 20 km, first-sweep relaunch ${w.actors[0].liveDroneEntityIDs.length}`);
  w.fullBay();
});

