"use strict";

// Frozen b19 drone-recall spec, 3 Nov 2026. Exercise the real LU sweep and cleanup
// with separate grids: a flight's new system must never hide its surviving drones.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const budget = require("../src/space/npc/npcPhysicalBudget");

const NOW = 1_800_000_000_000, OLD = 30001045, NEXT = 30001048;
const HULL = 7101, PLAYER = 9500, DRONE = 2185;
const BAY = [{ typeID: DRONE, quantity: 2 }];

function stage(t) {
  budget._testing.resetForTests({ limits: { global: 40, perSystem: 40 } });
  t.after(() => budget._testing.resetForTests());
  const hull = { itemID: HULL, kind: "ship", nativeNpc: true, systemID: OLD,
    livingUniverseFlightID: "flight", mode: "STOP", position: { x: 0, y: 0, z: 0 } };
  const player = { itemID: PLAYER, kind: "ship", ownerID: 92000101 };
  const controller = { entityID: HULL, runtimeKind: "nativeCombat",
    currentTargetID: PLAYER, preferredTargetID: PLAYER };
  const grid = (systemID, entities = []) => {
    const dynamicEntities = new Map(entities.map(e => [e.itemID, e]));
    const removed = [];
    // EveJS 261028.1: a warp order waits in the scene's movement queue until the next Destiny tick.
    const queuedWarps = new Set();
    return { systemID, dynamicEntities, removed, sessions: new Map(), queuedWarps,
      hasQueuedWarpOrder: entity => queuedWarps.has(entity),
      getEntityByID: id => dynamicEntities.get(Number(id)) || null,
      getCurrentSimTimeMs: () => NOW,
      removeDynamicEntity(id) { removed.push(id); dynamicEntities.delete(id); return { success: true }; } };
  };
  const old = grid(OLD, [hull, player]), next = grid(NEXT);
  const space = { scenes: new Map([[OLD, old], [NEXT, next]]),
    findSceneContainingDynamicEntity: id => [...space.scenes.values()].find(s => s.getEntityByID(id)) || null };
  const launches = [];
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    npcService: { getControllerByEntityID: id => id === HULL ? controller : null,
      destroyNpcControllerByEntityID: () => ({ success: true }) },
    droneRuntime: { spawnTransientNpcDroneWing(scene, ship, target, entries) {
      const ids = entries.flatMap(entry => Array.from({ length: entry.quantity }, () => {
        const id = 60000 + launches.length * 10 + scene.dynamicEntities.size;
        scene.dynamicEntities.set(id, { itemID: id, kind: "drone", typeID: entry.typeID, controllerID: ship.itemID,
          droneCombat: { targetID: target.itemID } });
        return id;
      }));
      launches.push({ targetID: target.itemID, ids });
      return { success: true, droneEntityIDs: ids };
    } },
  });
  const actor = world.actor("pilot", { flightID: "flight", role: "combat", currentSystemID: OLD,
    liveEntityID: HULL, droneBay: structuredClone(BAY) });
  const flight = world.flight("flight", [actor], { currentSystemID: OLD, family: "police",
    materialized: true, phase: "gate_dwell", leadEntityID: HULL, entityIDs: [HULL] });
  world.installUniverse({ runtime, actors: [actor], flights: [flight], nowMs: NOW });
  const sweep = () => runtime.machines.syncFlightDroneEngagement(space, NOW);
  const drones = scene => [...scene.dynamicEntities.values()].filter(e => e.kind === "drone");
  return { runtime, space, actor, flight, hull, player, controller, old, next, launches, sweep, drones };
}

test("W1: a leaving combat hull scoops its wing in one sweep before any warp", t => {
  const w = stage(t);
  w.sweep();
  assert.equal(w.drones(w.old).length, 2, "precondition: the combat drones are out");
  w.hull.combatEscape = true;
  w.sweep();
  assert.equal(w.old.hasQueuedWarpOrder(w.hull), false, "the scoop precedes the warp order");
  assert.equal(w.drones(w.old).length, 0, "the leaving hull scooped its drones");
  assert.deepEqual(w.actor.remainingDroneBay, BAY, "a recall loses no bay stock");
  w.sweep();
  assert.equal(w.launches.length, 1, "a leaving hull never launches again at its saved attacker");
  assert.equal(budget.getStatus().reservedShips, 0, "the recalled wing releases its entity budget");
});

test("W2: after a journey changes system, recall finds the drones on their old grid and keeps the bay", t => {
  const w = stage(t);
  w.sweep();
  assert.equal(w.drones(w.old).length, 2, "precondition: the combat drones are out");
  // A journey/handoff can change these projections before the next traffic sweep.
  w.flight.currentSystemID = NEXT;
  w.actor.currentSystemID = NEXT;
  w.hull.systemID = NEXT;
  w.old.dynamicEntities.delete(HULL);
  w.next.dynamicEntities.set(HULL, w.hull);
  w.controller.runtimeKind = "nativeAmbient";
  w.sweep();
  assert.equal(w.drones(w.old).length, 0, "no drone abandoned in the old system");
  assert.deepEqual(w.actor.remainingDroneBay, BAY, "surviving drones are not written off as lost");
  assert.deepEqual(w.actor.liveDroneEntityIDs, []);
});

test("W3 control: a hull that keeps fighting retains its live drones", t => {
  const w = stage(t);
  w.sweep();
  const ids = [...w.actor.liveDroneEntityIDs];
  w.sweep();
  assert.deepEqual(w.actor.liveDroneEntityIDs, ids);
  assert.equal(w.launches.length, 1);
});

test("a live hunt keeps combatEscape's target and its drones; returning does not", t => {
  const w = stage(t);
  const hunts = require("../src/space/npc/pirateHuntOrders");
  w.hull.livingUniversePirate = true;
  w.flight.missionJourney = { stage: "holding" };
  hunts.set(w.flight, { mode: "committed", targetID: PLAYER });
  t.after(() => hunts.set(w.flight, null));
  w.sweep();
  w.hull.combatEscape = true;
  w.sweep();
  assert.equal(w.drones(w.old).length, 2, "the hunt still owns the target");
  hunts.set(w.flight, { mode: "returning" });
  w.sweep();
  assert.equal(w.drones(w.old).length, 0, "returning is not a live hunt exemption");
  assert.deepEqual(w.actor.remainingDroneBay, BAY);
});

test("same-grid recall avoids cross-scene scans; stale-grid lookup is shared by reconciliation and removal", t => {
  const w = stage(t);
  const find = w.space.findSceneContainingDynamicEntity;
  let lookups = 0;
  w.space.findSceneContainingDynamicEntity = id => { lookups++; return find(id); };
  w.sweep();
  w.hull.combatEscape = true;
  w.sweep();
  assert.equal(lookups, 0, "ordinary recalls do no global scene scan");
  w.hull.combatEscape = false;
  w.sweep();
  w.flight.currentSystemID = NEXT; w.actor.currentSystemID = NEXT;
  w.old.dynamicEntities.delete(HULL); w.next.dynamicEntities.set(HULL, w.hull);
  w.controller.runtimeKind = "nativeAmbient";
  w.sweep();
  assert.equal(lookups, 2, "one cross-scene lookup per surviving drone, not twice");
  w.sweep();
  assert.equal(lookups, 2, "an empty recalled wing adds no cross-scene work");
});

// EveJS 261028.1 states: a queued warp order, the align (mode WARP, no effectStamp), warp proper.
for (const [label, enter] of [
  ["queued warp order", w => w.old.queuedWarps.add(w.hull)],
  ["aligning", w => { w.hull.mode = "WARP"; }],
  ["in warp", w => Object.assign(w.hull, { mode: "WARP", effectStamp: 100 })],
]) {
  test(`W1 control: ${label} scoops before another launch check`, t => {
    const w = stage(t);
    w.sweep();
    enter(w);
    w.sweep();
    assert.equal(w.drones(w.old).length, 0);
    assert.deepEqual(w.actor.remainingDroneBay, BAY);
    w.sweep();
    assert.equal(w.launches.length, 1);
  });
}

test("W5 control: after an aligning warp is cancelled to keep fighting, drones launch again next sweep", t => {
  const w = stage(t);
  w.sweep();
  w.hull.mode = "WARP";
  w.sweep();
  assert.equal(w.drones(w.old).length, 0, "scooped while aligning");
  w.hull.mode = "STOP";
  w.sweep();
  assert.equal(w.drones(w.old).length, 2, "relaunched within one sweep after the cancellation");
  assert.deepEqual(w.actor.remainingDroneBay, BAY);
});

for (const destroyed of [false, true]) {
  test(`W6: cleanup in a new system removes drones in their old scene; destroyed=${destroyed}`, t => {
    const w = stage(t);
    w.sweep();
    if (destroyed) w.old.dynamicEntities.delete(w.actor.liveDroneEntityIDs[0]);
    w.flight.currentSystemID = NEXT;
    w.actor.currentSystemID = NEXT;
    w.hull.systemID = NEXT;
    w.old.dynamicEntities.delete(HULL);
    w.next.dynamicEntities.set(HULL, w.hull);
    w.runtime.machines.cleanupPhysicalFlight(w.flight);
    assert.equal(w.drones(w.old).length, 0, "removed from their actual grid");
    assert.deepEqual(w.actor.remainingDroneBay, [{ typeID: DRONE, quantity: destroyed ? 1 : 2 }],
      "only an actually destroyed drone is lost from stock");
    assert.equal(budget.getStatus().reservedShips, 0);
  });
}

test("W4: an encounter hull sends its drones at its player aggressor", t => {
  const w = stage(t);
  w.flight.encounterID = "live-encounter";
  w.sweep();
  assert.equal(w.launches.length, 1, "the encounter does not skip its player's retaliation target");
  assert.equal(w.launches[0].targetID, PLAYER);
});

test("W4 control: an encounter's NPC wing keeps its target and live drones", t => {
  const w = stage(t);
  const opponent = { itemID: 9501, kind: "ship", nativeNpc: true };
  w.old.dynamicEntities.set(opponent.itemID, opponent);
  w.controller.currentTargetID = opponent.itemID;
  // Seed the same live wing configureConflictCombat owns, then enable its encounter.
  w.sweep();
  const ids = [...w.actor.liveDroneEntityIDs];
  w.flight.encounterID = "live-encounter";
  w.sweep();
  assert.deepEqual(w.actor.liveDroneEntityIDs, ids);
  assert.equal(w.launches.length, 1);
  assert.equal(w.launches[0].targetID, opponent.itemID);
});

test("W4: an existing encounter NPC wing switches to its hull's player target once", t => {
  const w = stage(t);
  const opponent = { itemID: 9501, kind: "ship", nativeNpc: true };
  w.old.dynamicEntities.set(opponent.itemID, opponent);
  w.controller.currentTargetID = opponent.itemID;
  w.sweep();
  const oldIDs = [...w.actor.liveDroneEntityIDs];
  w.flight.encounterID = "live-encounter";
  w.controller.currentTargetID = PLAYER;
  w.sweep();
  assert.equal(w.launches.at(-1).targetID, PLAYER, "live NPC drones follow their hull's player target");
  assert.ok(oldIDs.every(id => !w.old.getEntityByID(id)), "the previous assignment is scooped once");
  assert.deepEqual(w.actor.remainingDroneBay, BAY);
  const launches = w.launches.length;
  w.sweep();
  assert.equal(w.launches.length, launches, "no repeated scoop/relaunch on the same player");
});

test("W4 cost: three sweeps on one player target launch once and recall the previous NPC wing once", t => {
  const w = stage(t);
  const opponent = { itemID: 9501, kind: "ship", nativeNpc: true };
  w.old.dynamicEntities.set(opponent.itemID, opponent);
  w.controller.currentTargetID = opponent.itemID;
  w.sweep();
  const launchesBefore = w.launches.length, removedBefore = w.old.removed.length;
  const release = budget.release, releases = [];
  t.mock.method(budget, "release", (...args) => { releases.push(args[0]); return release(...args); });
  w.flight.encounterID = "live-encounter";
  w.controller.currentTargetID = PLAYER;
  for (let sweep = 0; sweep < 3; sweep++) w.sweep();
  assert.equal(w.launches.length - launchesBefore, 1, "exactly one player launch over three sweeps");
  assert.equal(releases.length, 1, "exactly one wing recall, with no repeated budget release");
  assert.equal(w.old.removed.length - removedBefore, 2, "only the two drones in the former NPC wing were removed");
  assert.equal(w.launches.at(-1).targetID, PLAYER);
  assert.deepEqual(w.actor.remainingDroneBay, BAY);
});
