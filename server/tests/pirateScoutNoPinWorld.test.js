"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { stageHunt, atStage } = require("./helpers/npcHuntScenarios");

// The runtime keeps the presence sweep's five-second due time across installed test worlds.
let lastPresencePassAtMs = 0;
function afterQuietPeriod(now) {
  lastPresencePassAtMs = Math.max(now + 61_000, lastPresencePassAtMs + 6000);
  return lastPresencePassAtMs;
}

function retaliation(t, dedicatedScout) {
  const pilot = require("../src/_secondary/livingPilotLog/livingPilotLog");
  const pilotLines = [];
  const capture = pilot.createPilotLog({ info: line => { pilotLines.push(line); t.diagnostic(line); } });
  t.mock.method(pilot, "logPilotState", fields => capture.logState(fields));
  const transition = require("../src/space/npc/livingCombatTransition");
  const promote = transition.promote;
  let ownOverrides;
  t.mock.method(transition, "promote", args => {
    if (args.entity?.livingUniverseFlightID === "scout" && args.controller.runtimeKind === "nativeAmbient") {
      ownOverrides = args.controller.behaviorOverrides;
    }
    return promote(args);
  });
  const f = atStage(t, t => stageHunt(t, { dedicatedScout }), "retaliation");
  return { ...f, ownOverrides, pilotLines };
}

function fixture(t, { scout = true, miner = false } = {}) {
  const f = retaliation(t, scout);
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const world = require("../src/space/worldData");
  const registry = require("../src/space/npc/npcRegistry");
  const equipment = require("../src/space/npc/npcEquipment");
  const memory = require("../src/space/npc/npcThreatMemory");
  const state = runtime._testing.getRuntimeStateForTest(), flight = state.flights.scout;
  // Finish the stage on the real escape/quiet-release path before this scenario begins.
  const start = afterQuietPeriod(f.now);
  let now = start, prey = f.prey;
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => now);
  t.mock.method(require("../src/space/npc/ambientTraffic/livingSimClock"), "simNow", () => now);
  Object.assign(f.controller, { lastAggressorID: 0, lastAggressedAtMs: 0,
    lastAggressorOwnerID: 0, preferredTargetID: 0, currentTargetID: 0 });
  memory.clear(f.controller);
  f.scout.lockedTargets.clear();
  f.scout.pendingTargetLocks.clear();
  runtime.fighterEscape.cancel(flight.flightID, "fixture-reset");
  const transition = require("../src/space/npc/livingCombatTransition");
  assert.equal(transition.release({ controller: f.controller, entity: f.scout, scene: f.scene, nowMs: now }), true);
  assert.equal(f.controller.behaviorOverrides, f.ownOverrides, "the real release restores the hull's own overrides");
  f.scene.sessions.set(999999, { ...f.prey.session, _space: { shipID: f.prey.itemID } });
  runtime.machines.syncHostilityPostures(space, now);
  assert.equal(f.controller.runtimeKind, "nativeCombat", "the real player-presence pass wakes the raider");
  assert.equal(f.scout.combatEscape, false, "the stage's C1 leave state ends before this scenario");
  assert.equal(f.scout.c1Fight, false);
  assert.equal(runtime.fighterEscape.active(flight.flightID), false);
  assert.equal(f.scout.npcEngagementPosture, "predator");

  if (miner) {
    f.scene.dynamicEntities.delete(f.prey.itemID);
    const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
      .getLivingProfileID("jita_miner_standard_venture_v1");
    const spawned = f.native.spawnNativeNpcEntityInSystem(flight.currentSystemID, {
      profileQuery: profileID, entityType: "npc", transient: true, runtimeKind: "nativeAmbient",
      operatorKind: "livingUniverse", corporationIDOverride: 1000035,
      anchorEntity: f.scout, distanceFromSurfaceMeters: 1000,
      broadcast: false, skipInitialBehaviorTick: true,
    });
    assert.equal(spawned.success, true, spawned.errorMsg);
    prey = spawned.data.entity;
    prey.livingUniverseActorID = "miner-prey";
    prey.livingUniverseFlightID = "miner-prey";
    prey.npcRole = "miner";
    const helper = require("./helpers/livingWorld");
    const actor = helper.actor("miner-prey", { role: "miner", profileID, shipTypeID: prey.typeID,
      corporationID: 1000035, currentSystemID: flight.currentSystemID,
      liveEntityID: prey.itemID, pilot: { corporationID: 1000035, factionID: 500001 } });
    state.actors[actor.actorID] = actor;
    state.flights[actor.actorID] = helper.flight(actor.actorID, [actor], { family: "miner",
      currentSystemID: flight.currentSystemID, phase: "mining", materialized: true,
      entityIDs: [prey.itemID] });
    assert.equal(require("../src/space/npc/npcHostilityClasses").isPiratePreyPair(
      f.scout, f.controller, prey, registry.getControllerByEntityID(prey.itemID)), true,
    "this is the actual pirate/AI miner predation path");
    t.after(() => f.native.destroyNativeNpcController(prey.itemID));
  }
  prey.position = { ...f.scout.position, x: f.scout.position.x + 1000 };
  const logs = [];
  const hunts = require("../src/space/npc/ambientTraffic/livingPirateHunts").createPirateHunts({
    log: { info: line => logs.push(String(line)), warn: line => logs.push(String(line)) },
  });
  t.after(() => hunts.disable(now));
  const pass = new Map([["livingState", state]]);
  if (scout) {
    const anchor = world.getStaticSceneForSystem(flight.currentSystemID)
      .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
    const ownerID = `pirate-scout:${flight.flightID}`;
    const assigned = runtime.journeys.assign(flight.flightID, { ownerID, kind: "pirate_scout_patrol",
      destination: { systemID: flight.currentSystemID, anchorID: anchor.itemID || anchor.stationID } }, now);
    assert.equal(assigned.success, true, assigned.errorMsg);
    // Hold the physical arrival dwell for 30 s. Real journey ticks retain the combat-pin gate.
    Object.assign(flight.missionJourney, { stage: "travel", status: "outbound", physicalStage: "dwell",
      legStartedAtMs: now, legDurationMs: 30_000, dueAtMs: now + 30_000, dwellUntilMs: now + 30_000 });
    flight.phase = "mission_travel";
  }
  hunts.tick({ runtime: space, nowMs: now, pass });
  const hostileIDs = equipment.getNpcHostileModules(f.scout).map(m => m.moduleItem.itemID);
  const weaponIDs = equipment.getNpcWeaponModules(f.scout).map(m => m.itemID);
  const snapshots = [];
  return { ...f, now: start, prey, flight, runtime, space, state, hunts, logs, snapshots, equipment,
    get time() { return now; },
    shot() { return require("../src/space/npc/npcService").noteNpcIncomingAggression(f.scout, prey, now); },
    step(elapsed) {
      now = start + elapsed;
      f.scene.validateEntityTargetLocks(f.scout, now);
      f.controller.nextThinkAtMs = 0;
      f.behavior.tickControllersByEntityID(f.scene, [f.scout.itemID], now);
      const snapshot = { elapsed, target: f.controller.currentTargetID,
        locks: f.scout.lockedTargets.size + f.scout.pendingTargetLocks.size,
        hostileEffects: hostileIDs.filter(id => f.scout.activeModuleEffects.has(id)).length,
        weaponEffects: weaponIDs.filter(id => f.scout.activeModuleEffects.has(id)).length,
        orderMode: f.orders.get(f.scout, now)?.mode,
        pinned: runtime.machines.isFlightPinnedByCombat(space, flight, now) };
      snapshots.push(snapshot);
      if (scout && flight.missionJourney) runtime.journeys.tick(space, flight, now);
      hunts.tick({ runtime: space, nowMs: now, pass });
      return snapshot;
    },
  };
}

function leavingScout(t) {
  const f = retaliation(t, true);
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const equipment = require("../src/space/npc/npcEquipment");
  const flight = runtime._testing.getRuntimeStateForTest().flights.scout;
  assert.ok(f.pilotLines.some(line => line.includes("flight=scout ") &&
    line.includes("state=idle->leave reason=assess")), "the real pilot chose LEAVE before any reset");
  assert.equal(f.scout.combatEscape, true);
  assert.equal(f.scout.c1Fight, false);
  assert.equal(runtime.fighterEscape.active(flight.flightID), true);
  let now = f.now;
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => now);
  const hostileIDs = equipment.getNpcHostileModules(f.scout).map(m => m.moduleItem.itemID);
  const weaponIDs = equipment.getNpcWeaponModules(f.scout).map(m => m.itemID);
  const snapshots = [];
  return { ...f, runtime, flight, snapshots,
    get time() { return now; },
    advance(elapsed) { now = f.now + elapsed; },
    step(elapsed) {
      now = f.now + elapsed;
      f.scene.validateEntityTargetLocks(f.scout, now);
      f.controller.nextThinkAtMs = 0;
      f.behavior.tickControllersByEntityID(f.scene, [f.scout.itemID], now);
      const snapshot = { elapsed, locks: f.scout.lockedTargets.size + f.scout.pendingTargetLocks.size,
        hostileEffects: hostileIDs.filter(id => f.scout.activeModuleEffects.has(id)).length,
        weaponEffects: weaponIDs.filter(id => f.scout.activeModuleEffects.has(id)).length };
      snapshots.push(snapshot);
      return snapshot;
    },
  };
}

test("a leaving pirate scout without a fixture reset locks and fires nothing for 30 seconds", { skip }, t => {
  const f = leavingScout(t);
  for (let elapsed = 0; elapsed <= 30_000; elapsed += 1000) {
    const snapshot = f.step(elapsed);
    assert.equal(f.scout.combatEscape, true);
    assert.equal(f.runtime.fighterEscape.active(f.flight.flightID), true);
    assert.deepEqual(snapshot, { elapsed, locks: 0, hostileEffects: 0, weaponEffects: 0 });
  }
  assert.equal(f.snapshots.length, 31, "observe the whole 30-second window after the LEAVE verdict");
});

test("an already active pirate leave plan survives a repeated order and shot without locks", { skip }, t => {
  const f = leavingScout(t);
  assert.equal(f.runtime.fighterEscape.order(f.flight, f.time), false, "false means the plan already exists");
  f.advance(3000);
  assert.equal(require("../src/space/npc/npcService").noteNpcIncomingAggression(f.scout, f.prey, f.time).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(f.flight.currentSystemID, f.flight.homeFactionID), "leave");
  for (let elapsed = 3000; elapsed <= 33_000; elapsed += 1000) {
    assert.equal(f.scout.combatEscape, true);
    assert.equal(f.runtime.fighterEscape.active(f.flight.flightID), true);
    assert.deepEqual(f.step(elapsed), { elapsed, locks: 0, hostileEffects: 0, weaponEffects: 0 });
  }
});

for (const reason of ["evicted", "reset"]) test(`a pirate escape ${reason} by the runtime clears both flags and permits the next lock`, { skip }, t => {
  const f = leavingScout(t);
  assert.deepEqual(f.step(0), { elapsed: 0, locks: 0, hostileEffects: 0, weaponEffects: 0 });
  if (reason === "evicted") {
    for (let i = 0; i < 256; i++) f.runtime.fighterEscape.order({ flightID: `other-${i}`,
      currentSystemID: f.flight.currentSystemID }, f.time);
    assert.equal(f.runtime.fighterEscape.size(), 256, "the plan map stays bounded");
    // The evicted plan writes its escape end once; the journey-leave c1Leaving clear line (leave->left) is intended and comes at
    // most once (CPL ruling 04 Nov 2026).
    const evicted = f.pilotLines.filter(line => line.includes("flight=scout ") && line.includes("reason=evicted"));
    assert.equal(evicted.filter(line => line.includes("state=leave->escape_ended ")).length, 1, evicted.join("\n"));
    assert.ok(evicted.filter(line => line.includes("state=leave->left ")).length <= 1, evicted.join("\n"));
  } else f.runtime.fighterEscape.reset();
  t.after(() => f.runtime.fighterEscape.reset());
  assert.equal(f.runtime.fighterEscape.active(f.flight.flightID), false);
  assert.equal(f.scout.combatEscape, false);
  assert.equal(f.scout.c1Fight, false);
  assert.ok(f.step(1000).locks > 0, "the real next think can lock its attacker after the plan ends");
});

for (const journey of [false, true]) test(`a pirate's real fight end restores on-sight locks (${journey ? "with" : "without"} journey)`, { skip }, t => {
  const f = leavingScout(t);
  const space = require("../src/space/runtime");
  assert.deepEqual(f.step(0), { elapsed: 0, locks: 0, hostileEffects: 0, weaponEffects: 0 });
  const endElapsed = afterQuietPeriod(f.now) - f.now;
  f.advance(endElapsed);
  if (journey) {
    const world = require("../src/space/worldData");
    const anchor = world.getStaticSceneForSystem(f.flight.currentSystemID)
      .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
    const assigned = f.runtime.journeys.assign(f.flight.flightID, { ownerID: `pirate-scout:${f.flight.flightID}`, kind: "pirate_scout_patrol",
      destination: { systemID: f.flight.currentSystemID, anchorID: anchor.itemID || anchor.stationID } }, f.time);
    assert.equal(assigned.success, true, assigned.errorMsg);
  }
  const changes = [];
  const escapeChanged = f.runtime.combatPilots.escapeChanged;
  t.mock.method(f.runtime.combatPilots, "escapeChanged", (...args) => {
    changes.push(args);
    return escapeChanged(...args);
  });
  f.runtime.fighterEscape.cancel(f.flight.flightID, "fixture-ended");
  assert.deepEqual(changes, [[f.flight.flightID, "ended", "fixture-ended"]], "the real end path notifies C1");
  assert.equal(f.runtime.fighterEscape.active(f.flight.flightID), false);
  assert.equal(f.scout.combatEscape, false, "the ended callback clears the leave flag");
  assert.equal(f.scout.c1Fight, false);
  const transition = require("../src/space/npc/livingCombatTransition");
  assert.equal(transition.release({ controller: f.controller, entity: f.scout, scene: f.scene, nowMs: f.time }), true);
  assert.equal(f.controller.behaviorOverrides, f.ownOverrides, "quiet release restores the hull's own overrides");
  assert.equal(f.controller.runtimeKind, "nativeAmbient");
  f.scene.sessions.set(999999, { ...f.prey.session, _space: { shipID: f.prey.itemID } });
  f.runtime.machines.syncHostilityPostures(space, f.time);
  assert.equal(f.controller.runtimeKind, "nativeCombat", "player presence re-arms the ended raider without a manual promotion");
  for (let elapsed = endElapsed; elapsed <= endElapsed + 10_000; elapsed += 1000) f.step(elapsed);
  assert.ok(f.snapshots.some(s => s.elapsed >= endElapsed && s.locks > 0), "the ended hull locks within 10 seconds of player presence");
});

for (const miner of [false, true]) {
  test(`travelling scout watches ${miner ? "an AI miner" : "a player"} without locking or webbing and discovers a hunt`, { skip }, t => {
    const f = fixture(t, { miner });
    assert.equal(f.scout.npcEngagementPosture, "predator");
    assert.equal(f.orders.get(f.scout, f.time).mode, "staging", "transit movement keeps staging");
    for (let elapsed = 0; elapsed <= 60_000; elapsed += 1000) {
      f.step(elapsed);
      if (elapsed >= 30_000 && f.flight.pirateHunt) break;
    }
    const transit = f.snapshots.filter(s => s.elapsed <= 30_000);
    assert.equal(transit.length, 31, "the scout is observed throughout the full 30-second transit");
    assert.ok(transit.every(s => s.locks === 0 && s.hostileEffects === 0),
      `unprovoked transit must not self-pin: ${JSON.stringify(transit)}`);
    assert.ok(transit.every(s => s.orderMode === "staging"), "admission does not change transit movement modes");
    assert.ok(f.flight.pirateHunt, "the real coordinator accepts the unpinned scout");
    assert.ok(f.flight.pirateHunt.startedAtMs - f.now <= 60_000);
    assert.ok(f.logs.some(line => line.includes("[PirateHunt]") && line.includes("scout-discovery")));
    assert.equal(f.flight.pirateHunt.report.targetID, f.prey.itemID);
    assert.equal(f.scout.npcEngagementPosture, "predator");
  });
}

// A scout shot by a player it BEATS is judged FIGHT (C1): it retaliates, and the real combat pin prevents hunt discovery. The
// stage's group verdict is dropped with its grid (a new fight; the brain's quiet window is wall time) and the player is worn down
// (hostile power 3.3 -> ~1.0 < own 2.1).
test("a shot scout retaliates and the real combat pin prevents hunt discovery", { skip }, t => {
  const f = fixture(t);
  f.runtime.combatPilots.dropGrid(f.flight.currentSystemID);
  f.prey.conditionState = { ...(f.prey.conditionState || {}), damage: 0.7 };
  const from = f.pilotLines.length;
  assert.equal(f.shot().success, true);
  assert.ok(f.pilotLines.slice(from).some(line => line.includes("flight=scout ") && line.includes("->fight ")),
    `the scout is judged FIGHT\n${f.pilotLines.join("\n")}`);
  assert.equal(f.behavior.__testing.isValidCombatTarget(f.scout, f.prey), true);
  for (let elapsed = 0; elapsed <= 30_000; elapsed += 1000) f.step(elapsed);
  assert.ok(f.snapshots.some(s => s.locks > 0), "the scout really locks its attacker");
  assert.ok(f.snapshots.some(s => s.hostileEffects > 0 || s.weaponEffects > 0), "real fitted modules fire back");
  assert.equal(f.runtime.machines.isFlightPinnedByCombat(f.space, f.flight, f.time), true);
  assert.equal(f.flight.pirateHunt, undefined);
  assert.equal(f.logs.some(line => line.includes("scout-discovery")), false);
  assert.equal(f.scout.npcEngagementPosture, "predator");
});

// Twin (owner F1: no locks after a LEAVE verdict, no pirate exception; LU Fights ruling 04 Nov 2026): a scout shot by a player it
// LOSES to (own 2.1 < hostile 3.3) holds fire and really leaves; it never discovers a hunt. Sitting with guns off = a real red.
const inWarp = e => String(e.mode || "").toUpperCase() === "WARP" || Boolean(e.pendingWarp || e.warpState);
test("a weaker shot scout is judged LEAVE: 0 locks, it really leaves within 15 s, no hunt discovery", { skip }, t => {
  const f = fixture(t);
  f.runtime.combatPilots.dropGrid(f.flight.currentSystemID);
  const from = f.pilotLines.length;
  assert.equal(f.shot().success, true);
  assert.ok(f.pilotLines.slice(from).some(line => line.includes("flight=scout ") && line.includes("->leave ")),
    `the scout is judged LEAVE\n${f.pilotLines.join("\n")}`);
  let leftAt = null, gone = false;
  const startPosition = { ...f.scout.position };
  for (let elapsed = 0; elapsed <= 30_000; elapsed += 1000) {
    f.step(elapsed);
    f.scene.tick(f.time);   // the world moves on (step() alone thinks the hull but never advances its align / warp)
    if (leftAt === null && (f.runtime.fighterEscape.active(f.flight.flightID) || inWarp(f.scout))) leftAt = elapsed;
    // Really gone: in ACTIVE warp (not only aligning: pendingWarp) or off the grid (LU Fights / Test Orch).
    const activeWarp = String(f.scout.mode || "").toUpperCase() === "WARP" && !f.scout.pendingWarp;   // stock isEntityInActiveWarp
    const goneFromScene = !f.scene.dynamicEntities.has(f.scout.itemID);
    const offGrid = Math.hypot(f.scout.position.x - startPosition.x, f.scout.position.y - startPosition.y,
      f.scout.position.z - startPosition.z) > 1_000_000;
    if (activeWarp || offGrid || goneFromScene) gone = true;
  }
  assert.ok(f.snapshots.every(s => s.locks === 0), `no lock after the leave line: ${JSON.stringify(f.snapshots.map(s => s.locks))}`);
  assert.ok(f.snapshots.every(s => s.hostileEffects === 0 && s.weaponEffects === 0), "no module fires");
  assert.ok(leftAt !== null && leftAt <= 15_000, `the scout starts leaving (escape plan or warp) within 15 s (at ${leftAt})`);
  assert.ok(gone, `the scout is in active warp or off the grid by 30 s (mode=${f.scout.mode} pendingWarp=${Boolean(f.scout.pendingWarp)})`);
  assert.equal(f.flight.pirateHunt, undefined);
  assert.equal(f.logs.some(line => line.includes("scout-discovery")), false);
  // Predator posture kept: during the leave a journey hull flies the leave's BYSTANDER posture (journey-leave e6c73bb1); once it
  // has landed off the grid the leave is over and its own predator posture is back (restorePosture).
  assert.notEqual(f.scout.c1Leaving, true, "the leave is over (landed off the grid)");
  assert.equal(f.scout.npcEngagementPosture, "predator");
});

test("a committed scout's real fitted tackle and weapons engage its named target", { skip }, t => {
  const f = atStage(t, t => stageHunt(t, { dedicatedScout: true }), "weapon-and-tackle-cycles");
  assert.equal(f.orders.get(f.scout, f.now + 20_000).mode, "committed");
  assert.equal(f.orders.get(f.scout, f.now + 20_000).role, "tackle");
  assert.equal(f.behavior.__testing.isValidCombatTarget(f.scout, f.prey), true);
  assert.ok(f.scout.activeModuleEffects.has(f.point.moduleItem.itemID));
  assert.ok(f.equipment.getNpcWeaponModules(f.scout).some(m => f.scout.activeModuleEffects.has(m.itemID)));
  assert.equal(f.scout.npcEngagementPosture, "predator");
});

test("ordinary non-scout pirate raiders still engage a player on sight", { skip }, t => {
  const f = fixture(t, { scout: false });
  assert.notEqual(f.flight.pirateRole, "scout");
  assert.equal(f.behavior.__testing.isValidCombatTarget(f.scout, f.prey), true);
  for (let elapsed = 0; elapsed <= 10_000; elapsed += 1000) f.step(elapsed);
  assert.ok(f.snapshots.some(s => s.locks > 0));
  assert.ok(f.snapshots.some(s => s.hostileEffects > 0 || s.weaponEffects > 0));
  assert.equal(f.scout.npcEngagementPosture, "predator");
});
