"use strict";

// #334: a home-duty wing that is only mining is not in a fight.
//
// The combat pin reads "any active module or locked target" as combat, so a physical wing with
// its lasers cycling on a rock was held "held-in-combat" for as long as it worked: its duty clock
// was pushed back every few seconds and the Monitor showed a fight on a pirate-free belt. Mining
// lasers, command bursts and survey scans on a rock are work. Weapons, a lock on a ship, a warp
// scramble and a recent aggression still hold the flight.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");
const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));

const SYSTEM_ID = 30_000_142;
const ENTITY_ID = 7_001;
const ROCK_ID = 9_001;
const SHIP_ID = 9_002;
const NOW_MS = 1_800_000_000_000;

function buildSpaceRuntime(entity, { pending = [] } = {}) {
  const others = new Map([
    [ENTITY_ID, entity],
    [ROCK_ID, { itemID: ROCK_ID, kind: "asteroid", typeID: 1230 }],
    [SHIP_ID, { itemID: SHIP_ID, kind: "ship", typeID: 601 }],
  ]);
  const scene = {
    systemID: SYSTEM_ID,
    sessions: new Map([[1, { sessionID: 1 }]]),
    getEntityByID: itemID => others.get(itemID) || null,
    getSortedPendingTargetLocks: () => pending,
  };
  return { scenes: new Map([[SYSTEM_ID, scene]]) };
}

const laser = { miningEffect: true, moduleID: 1 };
const gun = { moduleID: 2 };

function buildEntity(overrides = {}) {
  return {
    itemID: ENTITY_ID,
    kind: "ship",
    systemID: SYSTEM_ID,
    nativeNpc: true,
    livingUniverseFlightID: "flight-under-test",
    activeModuleEffects: new Map(),
    lockedTargets: new Map(),
    ...overrides,
  };
}

function installFlight(runtime) {
  const actor = world.actor("living_actor_0", { currentSystemID: SYSTEM_ID, liveEntityID: ENTITY_ID });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      currentSystemID: SYSTEM_ID, phase: "duty_live", materialized: true,
      entityIDs: [ENTITY_ID], leadEntityID: ENTITY_ID, nextTransitionAtMs: NOW_MS + 3_600_000,
    })],
    runtime,
  });
  return flight;
}

function pinned(entity, options) {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  return universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(entity, options), flight, NOW_MS);
}

test("lasers cycling on a rock do not pin a flight as combat", () => {
  const entity = buildEntity({
    activeModuleEffects: new Map([[1, laser]]),
    lockedTargets: new Map([[ROCK_ID, { itemID: ROCK_ID }]]),
  });
  assert.equal(pinned(entity), false);
});

test("a lock still being acquired on a rock does not pin a flight either", () => {
  assert.equal(pinned(buildEntity(), { pending: [{ targetID: ROCK_ID }] }), false);
});

test("a command burst running for the wing is not combat", () => {
  const entity = buildEntity({ activeModuleEffects: new Map([[3, { commandBurstEffect: true, moduleID: 3 }]]) });
  assert.equal(pinned(entity), false);
});

test("a weapon cycling beside the lasers still pins the flight", () => {
  const entity = buildEntity({
    activeModuleEffects: new Map([[1, laser], [2, gun]]),
    lockedTargets: new Map([[ROCK_ID, { itemID: ROCK_ID }]]),
  });
  assert.equal(pinned(entity), true);
});

test("a lock on a ship pins the flight even while the lasers run", () => {
  const entity = buildEntity({
    activeModuleEffects: new Map([[1, laser]]),
    lockedTargets: new Map([[ROCK_ID, { itemID: ROCK_ID }], [SHIP_ID, { itemID: SHIP_ID }]]),
  });
  assert.equal(pinned(entity), true);
});

test("a lock being acquired on a ship pins the flight", () => {
  assert.equal(pinned(buildEntity(), { pending: [{ targetID: SHIP_ID }] }), true);
});

test("a warp scramble pins a mining flight whatever its lasers do", () => {
  const entity = buildEntity({
    activeModuleEffects: new Map([[1, laser]]),
    passiveDerivedState: { attributes: { 104: 2 } },
  });
  assert.equal(pinned(entity), true);
});

test("a recent aggression pins a mining flight whatever its lasers do", () => {
  npcRegistry.registerController({ entityID: ENTITY_ID, systemID: SYSTEM_ID, lastAggressedAtMs: NOW_MS });
  try {
    assert.equal(pinned(buildEntity({ activeModuleEffects: new Map([[1, laser]]) })), true);
  } finally {
    npcRegistry.unregisterController(ENTITY_ID);
  }
});

test("holding is not applied to a flight that is only mining", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  const entity = buildEntity({
    activeModuleEffects: new Map([[1, laser]]),
    lockedTargets: new Map([[ROCK_ID, { itemID: ROCK_ID }]]),
  });
  const before = flight.nextTransitionAtMs;
  assert.equal(universe.machines.holdFlightForCombat(buildSpaceRuntime(entity), flight, NOW_MS), false);
  assert.equal(flight.nextTransitionAtMs, before, "the duty clock is left alone");
  assert.notEqual(flight.lastTransitionReason, "held-in-combat");
});
