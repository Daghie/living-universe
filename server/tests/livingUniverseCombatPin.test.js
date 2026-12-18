"use strict";

// A ship you have tackled does not get deleted out from under you.
//
// Dhaginator's 2026-09-03 gate camp in PF-QHK: a scrambled Drake and a scrambled Rattlesnake
// both "disappeared while I was hitting them". They did not warp off. `tickPhysical` decides
// every phase transition on `nowMs >= flight.nextTransitionAtMs` and nothing else, and two of
// those transitions despawn the flight — GATE_DWELL expiring jumps it to the next system,
// STATION_DWELL docks it — so the travel clock ran the ship off the grid mid-fight.
//
// `isFlightPinnedByCombat` is the guard, and these cases hold it to four properties:
//
//   - a warp scramble pins, because that is the player's explicit "you are not leaving";
//   - live combat state pins even with no scrambler on the field;
//   - a quiet flight does not pin, so ordinary traffic still flies;
//   - the pin RELEASES at COMBAT_PIN_MAX_MS when only the aggression grace is holding it, so a
//     timestamp nobody is refreshing cannot strand a flight on the grid for the rest of the run
//     -- and does NOT release while a scramble or a live module cycle is still on the hull,
//     because releasing there is the despawn-mid-fight this whole file is about.
//
// No world needed: the pin reads the scene and the flight, both of which are fixtures here.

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
const NOW_MS = 1_800_000_000_000;
const COMBAT_PIN_MAX_MS = 10 * 60 * 1_000;

// `getSceneWithPlayers` and `getLiveEntities` both key scenes by the numeric system ID, so this
// stands in for the registry without the sceneKey indirection the scheduler lane needs.
function buildSpaceRuntime(entity) {
  const scene = {
    systemID: SYSTEM_ID,
    sessions: new Map([[1, { sessionID: 1 }]]),
    getEntityByID: (itemID) => (itemID === ENTITY_ID ? entity : null),
    getSortedPendingTargetLocks: () => [],
  };
  return { scenes: new Map([[SYSTEM_ID, scene]]) };
}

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

// A scrambler landed on this hull.
//
// It has to be written as a passive derived attribute rather than as hostileModuleState:
// getEntityWarpScrambleStatus reads the derived value first and its "missing" fallback is 0,
// which is finite, so the target-state branch below it is never reached for a live hull. 104 is
// `warpScrambleStatus` both in the SDE and in the runtime's hardcoded fallback, so this fixture
// reads the same in the fast lane and the world lane.
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;

function buildScrambledEntity() {
  return buildEntity({
    passiveDerivedState: {
      attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: 2 },
    },
  });
}

function installFlight(runtime) {
  const actor = world.actor("living_actor_0", {
    currentSystemID: SYSTEM_ID,
    liveEntityID: ENTITY_ID,
  });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      currentSystemID: SYSTEM_ID,
      phase: "gate_dwell",
      materialized: true,
      entityIDs: [ENTITY_ID],
      leadEntityID: ENTITY_ID,
      nextTransitionAtMs: NOW_MS - 1,
    })],
    runtime,
  });
  return flight;
}

test("a warp-scrambled hull pins its flight to the grid", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  // The derived attribute the scramble runtime reads. A passive value on the entity is the
  // documented shortcut past the incoming-effect ledger, which needs a live scene to populate.
  const entity = buildScrambledEntity();

  assert.equal(
    universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(entity), flight, NOW_MS),
    true,
  );
});

test("a hull with weapons and locks hot pins even with no scrambler on the field", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  const entity = buildEntity({ lockedTargets: new Map([[9_002, { itemID: 9_002 }]]) });

  assert.equal(
    universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(entity), flight, NOW_MS),
    true,
  );
});

test("a flight nobody is shooting is not pinned", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);

  assert.equal(
    universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(buildEntity()), flight, NOW_MS),
    false,
    "ordinary traffic must still be allowed to fly",
  );
});

test("a virtual flight is never pinned, because it is not on anyone's grid", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  flight.materialized = false;

  assert.equal(
    universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(buildEntity()), flight, NOW_MS),
    false,
  );
});

test("holding a flight defers its travel clock rather than cancelling it", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  const spaceRuntime = buildSpaceRuntime(buildScrambledEntity());

  assert.equal(universe.machines.holdFlightForCombat(spaceRuntime, flight, NOW_MS), true);
  assert.ok(
    flight.nextTransitionAtMs > NOW_MS,
    "the transition it was about to make is pushed into the future, not discarded",
  );
  assert.equal(flight.lastTransitionReason, "held-in-combat");
  assert.equal(flight.combatPinnedSinceMs, NOW_MS, "the fight's start time is what the cap measures from");
});

// THE CEILING IS FOR A PIN NOBODY IS HOLDING ANY MORE.
//
// It was applied to all three pin clauses, so at ten minutes a flight was
// released whatever the grid looked like -- which does the exact thing the pin
// was written to prevent: a hull a player is scrambling and shooting transits
// or despawns out from under them. It now asks whether anything is holding the
// flight *now*, and only the aggression grace can age out. The cost that buys
// is the one the old comment worried about: a genuinely stuck module effect can
// hold a flight past the ceiling, which the second case below pins down as
// deliberate rather than accidental.
test("the ceiling still releases a flight held only by a stale aggression timer", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  // The aggression clause is the one that keeps answering true for a minute
  // after the shooting stopped, and it is the one the ceiling is for.
  npcRegistry.registerController({
    entityID: ENTITY_ID,
    systemID: SYSTEM_ID,
    lastAggressedAtMs: NOW_MS,
  });
  const quiet = buildSpaceRuntime(buildEntity());

  assert.equal(universe.machines.holdFlightForCombat(quiet, flight, NOW_MS), true);
  assert.equal(
    universe.machines.holdFlightForCombat(quiet, flight, NOW_MS + COMBAT_PIN_MAX_MS),
    false,
    "nothing is holding this flight down any more, so the ceiling lets it fly",
  );
  assert.ok(!flight.combatPinnedSinceMs, "the release clears the pin rather than leaving it set");
  npcRegistry.unregisterController(ENTITY_ID);
});

test("a live scramble holds the flight past the ceiling", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  const hot = buildSpaceRuntime(buildScrambledEntity());

  universe.machines.holdFlightForCombat(hot, flight, NOW_MS);
  assert.equal(
    universe.machines.holdFlightForCombat(hot, flight, NOW_MS + COMBAT_PIN_MAX_MS),
    true,
    "a scramble still on the hull at the ceiling is a fight, not a stale timestamp",
  );
  assert.ok(flight.combatPinnedSinceMs, "the pin stays taken while somebody is holding it");
});

test("a released flight takes a fresh pin if the fight starts again", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  const quiet = buildSpaceRuntime(buildEntity());
  const hot = buildSpaceRuntime(buildScrambledEntity());

  universe.machines.holdFlightForCombat(hot, flight, NOW_MS);
  assert.equal(universe.machines.holdFlightForCombat(quiet, flight, NOW_MS + 1_000), false);
  assert.ok(!flight.combatPinnedSinceMs, "the clock resets when the fight ends");

  assert.equal(universe.machines.holdFlightForCombat(hot, flight, NOW_MS + 2_000), true);
  assert.equal(
    flight.combatPinnedSinceMs,
    NOW_MS + 2_000,
    "the second fight gets its own ten minutes rather than inheriting the first's",
  );
});

// CROSS-CLOCK (combat, 31 Oct 2026): the engine hit hooks stamp controller.lastAggressedAtMs on the hull's SCENE clock
// (scene.getCurrentSimTimeMs()); the flight tick runs on world time (simNow), which differs from it on a warped world. The
// aggression grace must be read on the scene clock, so a hull shot within the grace on its own clock stays pinned whatever
// the world clock says (and a stale stamp is stale whatever it says). pinnedSince / COMBAT_PIN_MAX_MS stay world time.
const HOURS_40_MS = 40 * 3_600_000;
function sceneAt(sceneNowMs, entity) {
  const spaceRuntime = buildSpaceRuntime(entity);
  spaceRuntime.scenes.get(SYSTEM_ID).getCurrentSimTimeMs = () => sceneNowMs;
  return spaceRuntime;
}
function aggressedAt(atMs) {
  npcRegistry.registerController({ entityID: ENTITY_ID, systemID: SYSTEM_ID, lastAggressedAtMs: atMs });
}

for (const [label, offsetMs] of [["world clock 40 h ahead of the scene", HOURS_40_MS], ["world clock 40 h behind the scene", -HOURS_40_MS]]) {
  test(`aggression grace is read on the scene clock: ${label}`, () => {
    const universe = createLivingUniverseRuntime();
    const flight = installFlight(universe);
    const worldNow = NOW_MS + offsetMs;
    try {
      aggressedAt(NOW_MS - 10_000);        // shot 10 s ago on the scene clock
      assert.equal(universe.machines.isFlightPinnedByCombat(sceneAt(NOW_MS, buildEntity()), flight, worldNow), true,
        "shot 10 s ago on its own clock: still pinned, whatever the world clock says");
      aggressedAt(NOW_MS - 61_000);        // 61 s ago on the scene clock: past the 60 s grace
      assert.equal(universe.machines.isFlightPinnedByCombat(sceneAt(NOW_MS, buildEntity()), flight, worldNow), false,
        "a stamp older than the grace on the scene clock does not pin");
    } finally { npcRegistry.unregisterController(ENTITY_ID); }
  });
}

test("aggression grace with no clock offset: scene clock equal to world time is unchanged", () => {
  const universe = createLivingUniverseRuntime();
  const flight = installFlight(universe);
  try {
    aggressedAt(NOW_MS - 10_000);
    assert.equal(universe.machines.isFlightPinnedByCombat(sceneAt(NOW_MS, buildEntity()), flight, NOW_MS), true);
    assert.equal(universe.machines.isFlightPinnedByCombat(buildSpaceRuntime(buildEntity()), flight, NOW_MS), true,
      "a scene with no clock falls back to the caller's time");
    aggressedAt(NOW_MS - 61_000);
    assert.equal(universe.machines.isFlightPinnedByCombat(sceneAt(NOW_MS, buildEntity()), flight, NOW_MS), false);
  } finally { npcRegistry.unregisterController(ENTITY_ID); }
});

// The same cross-clock rule for the stamp an encounter (configureConflictCombat) makes: it must land on the hull's scene clock,
// where the pin above reads it.
test("a conflict encounter stamps its aggression note on the scene clock (world clock 40 h ahead / behind / no offset)", () => {
  const calls = [];
  const npcService = { noteNpcIncomingAggression: (entity, attacker, at) => { calls.push(at); return { success: true }; } };
  const universe = createLivingUniverseRuntime({ npcService });
  const SCENE_NOW = NOW_MS;
  for (const worldNow of [SCENE_NOW + HOURS_40_MS, SCENE_NOW - HOURS_40_MS, SCENE_NOW]) {
    calls.length = 0;
    universe._testing.noteConflictAggression({ getCurrentSimTimeMs: () => SCENE_NOW }, { itemID: 1 }, { itemID: 2 }, worldNow);
    assert.deepEqual(calls, [SCENE_NOW], `stamped on the scene clock, world time ${worldNow - SCENE_NOW} ms away`);
  }
  calls.length = 0;
  universe._testing.noteConflictAggression({}, { itemID: 1 }, { itemID: 2 }, 777);
  universe._testing.noteConflictAggression(null, { itemID: 1 }, { itemID: 2 }, 888);
  assert.deepEqual(calls, [777, 888], "no scene clock: the caller\x27s time");
});
