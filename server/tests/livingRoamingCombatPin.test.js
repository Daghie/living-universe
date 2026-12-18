"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
const world = require("./helpers/livingWorld");

const NOW = 1_800_000_000_000;
const SYSTEM = 30_000_142;

function campFixture(hot = true) {
  const entity = {
    itemID: 7001, kind: "ship", nativeNpc: true,
    lockedTargets: new Map(hot ? [[9002, { itemID: 9002 }]] : []),
    activeModuleEffects: new Map(),
  };
  const removed = [];
  // EveJS 261028: a warp order waits in the scene's movement queue until the next Destiny tick.
  const queuedWarps = new Set();
  const scene = {
    systemID: SYSTEM, sessions: new Map([[1, { characterID: 9002 }]]),
    getEntityByID: (id) => id === entity.itemID && !removed.includes(id) ? entity : null,
    hasQueuedWarpOrder: (ball) => queuedWarps.has(ball),
    getSortedPendingTargetLocks: () => [],
  };
  const space = { scenes: new Map([[SYSTEM, scene]]) };
  const universe = createLivingUniverseRuntime({
    config: { livingConflictEnabled: true, livingConflictRoamingEnabled: true },
    spaceRuntime: space,
    npcService: {
      getControllerByEntityID: () => ({}),
      destroyNpcControllerByEntityID: (id) => removed.push(id),
    },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false },
  });
  const actor = world.actor("camp-pilot", { currentSystemID: SYSTEM, liveEntityID: entity.itemID });
  const flight = world.flight("camp-flight", [actor], {
    family: "pirate", currentSystemID: SYSTEM, materialized: true,
    entityIDs: [entity.itemID], leadEntityID: entity.itemID, roamingGroupID: "camp",
    nextTransitionAtMs: NOW,
  });
  const roaming = kernel.createState({ seed: 42 });
  const { group } = kernel.upsertTaskGroup(roaming, {
    groupID: "camp", systemIDs: [SYSTEM, SYSTEM + 1], memberFlightIDs: [flight.flightID],
    timing: { transit: 60_000 },
  }, NOW - 60_000);
  Object.assign(group, {
    phase: kernel.PHASE.CAMPING, currentSystemID: SYSTEM,
    currentGateID: 5001, routeCursor: 0, direction: 1, nextActionAtMs: NOW,
    presence: {
      windowID: "camp-window", kind: "gate_camp", systemID: SYSTEM, gateID: 5001,
      fromMs: NOW - 60_000, untilMs: NOW, keys: [`system:${SYSTEM}`],
    },
  });
  world.installUniverse({ runtime: universe, actors: [actor], flights: [flight], roamingConflict: roaming, nowMs: NOW - 1000 });
  return { universe, space, flight, group, entity, removed, roaming, queuedWarps };
}

test("a gate camp does not delete attacking ships when its departure timer expires", () => {
  const f = campFixture();
  f.universe.machines.tickRoamingConflict(f.space, NOW);
  assert.deepEqual(f.removed, [], "the camp's attacking hull must remain on grid");
  assert.equal(f.flight.materialized, true);
  assert.equal(f.group.phase, kernel.PHASE.CAMPING);
});

test("an overdue camp stays visible across repeated combat holds and leaves after combat ends", () => {
  const f = campFixture();
  let atMs = NOW + 60_000;
  for (let tick = 0; tick < 3; tick += 1) {
    f.universe.machines.tickRoamingConflict(f.space, atMs);
    assert.deepEqual(f.removed, []);
    assert.ok(f.group.nextActionAtMs > atMs, "catch-up must not consume the new hold");
    assert.equal(kernel.listActiveCamps(
      f.roaming, { nowMs: atMs, systemID: SYSTEM },
    ).length, 1);
    atMs = f.group.nextActionAtMs;
  }
  f.entity.lockedTargets.clear();
  f.universe.machines.tickRoamingConflict(f.space, atMs);
  assert.deepEqual(f.removed, [7001]);
});

test("incoming warp tackle holds a camp without an outgoing target lock", () => {
  const f = campFixture(false);
  f.entity.passiveDerivedState = { attributes: { 104: 2 } };
  f.universe.machines.tickRoamingConflict(f.space, NOW);
  assert.deepEqual(f.removed, []);
});

test("a camp with no players present does not keep a stale combat hold", () => {
  const f = campFixture();
  f.space.scenes.get(SYSTEM).sessions.clear();
  f.universe.machines.tickRoamingConflict(f.space, NOW);
  assert.deepEqual(f.removed, [7001]);
});

// The travel pin's ten-minute ceiling releases the camp's *schedule*, but holdForRoaming reads
// live combat state, so the hull itself stays on grid past the ceiling for as long as the fight
// lasts. Deleting a ship a player is still shooting is the defect this whole file guards.
test("a camp outlives the ten-minute pin ceiling while the fight is still live", () => {
  const f = campFixture();
  f.universe.machines.tickRoamingConflict(f.space, NOW);
  f.universe.machines.tickRoamingConflict(f.space, NOW + 10 * 60_000);
  assert.deepEqual(f.removed, [], "a hull under fire must not be despawned by the ceiling");
  assert.equal(f.flight.materialized, true);
  f.entity.lockedTargets.clear();
  f.universe.machines.tickRoamingConflict(f.space, f.group.nextActionAtMs);
  assert.deepEqual(f.removed, [7001], "the camp leaves once combat ends");
});

test("a quiet gate camp departs when its timer expires", () => {
  const f = campFixture(false);
  f.universe.machines.tickRoamingConflict(f.space, NOW);
  assert.deepEqual(f.removed, [7001]);
  assert.equal(f.flight.materialized, false);
  assert.equal(f.group.phase, kernel.PHASE.TRANSIT);
});

for (const { label, queuedWarp, ...motion } of [
  { label: "a queued warp order", queuedWarp: true },
  { label: "its align", mode: "WARP", effectStamp: -2 },
  { label: "warp", mode: "WARP", effectStamp: 5 },
  { label: "sessionlessWarpIngress", mode: "WARP", sessionlessWarpIngress: { completeAtMs: NOW + 30000 } },
]) {
  test(`a camp deadline cannot delete a hull during ${label}`, () => {
    const f = campFixture(false);
    Object.assign(f.entity, motion);
    if (queuedWarp) f.queuedWarps.add(f.entity);
    f.universe.machines.tickRoamingConflict(f.space, NOW);
    assert.deepEqual(f.removed, [], "the physical warp must finish before virtual travel takes over");
    assert.equal(f.group.phase, kernel.PHASE.CAMPING);
    assert.ok(f.group.nextActionAtMs > NOW);
    f.queuedWarps.clear();
    Object.assign(f.entity, { mode: "STOP", effectStamp: -1, sessionlessWarpIngress: null });
    f.universe.machines.tickRoamingConflict(f.space, f.group.nextActionAtMs);
    assert.deepEqual(f.removed, [7001], "finished travel releases the roaming deadline");
  });
}
