"use strict";

// WHY A PIRATE GANG WAKES UP, AND WHY IT SOMETIMES DOES NOT.
//
// Dhaginator's 2026-09-05 run through Stain: pirate flights on grid stayed aligned to their
// destination while being tackled and killed, and never fired a shot. The machinery all read
// correctly on the page, and the logs could not say which term was false, because the decision
// that arms a flight produced no output and had no test seam -- `machines` exported
// `syncFlightDroneEngagement` and not its sibling `syncHostilityPostures`.
//
// A living flight spawns `runtimeKind: "nativeAmbient"`, and both behaviour-tick entry points
// (`npcBehaviorLoop.js:5955` and `:5995`) `continue` past a nativeAmbient controller before
// `nextThinkAtMs` is even read. So this sweep is the gate in front of all three engagement
// doctrines: a hull it refuses can never acquire, lock or fire, whatever its overrides say.
//
// These cases hold the sweep to the doctrine in npcEngagementPolicy:
//
//   - a pirate outside empire law wakes for a player being in the room at all;
//   - a pirate inside empire law does not, absent a hostility timer;
//   - an empty grid wakes nobody, so a quiet cluster still costs nothing;
//   - everything that is not a pirate wakes for aggression only, and is ARMED on the way up,
//     because promotion alone only makes a controller think;
//   - the promotion is reversed when the room empties, and only when we made it;
//   - a hull with weapons or locks still hot is NOT demoted, because nothing would turn them off.
//
// No world needed. `npcEngagementPolicy.isHuntingGround` decides the wormhole ID range on the ID
// alone and treats an unresolvable ID as lawful, which is the same trick npcEngagementPolicy.test
// uses to reach both branches in the fast lane.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const npcEngagementPolicy = require(path.join(
  repoRoot,
  "server/src/space/npc/npcEngagementPolicy",
));
const factionHostilityRuntime = require(path.join(
  repoRoot,
  "server/src/services/character/factionHostilityRuntime",
));
const world = require("./helpers/livingWorld");

// A wormhole ID: a hunting ground decided by the ID alone, with no SDE loaded.
const HUNTING_GROUND = 31_000_007;
// An unresolvable ID: lawful, because a lookup miss must never hand a pirate a licence.
const LAWFUL_SPACE = 77_777_701;
const ENTITY_ID = 8_101;
const PLAYER_CHARACTER_ID = 92_000_101;
const GURISTAS = 500_010;
const NOW_MS = 1_800_000_000_000;
const SYNC_INTERVAL_MS = 5_000;

// A scene as the sweep reads it: sessions decide `sceneHasPlayers`, `getEntityByID` is how the
// hull's posture and hot-combat state are found.
function buildScene(systemID, entity, { players = 1 } = {}) {
  const sessions = new Map();
  for (let index = 0; index < players; index += 1) {
    sessions.set(index + 1, { sessionID: index + 1, characterID: PLAYER_CHARACTER_ID + index });
  }
  return {
    systemID,
    sessions,
    getEntityByID: (itemID) => (itemID === ENTITY_ID ? entity : null),
    getSortedPendingTargetLocks: () => [],
  };
}

function buildSpaceRuntime(systemID, entity, options) {
  return { scenes: new Map([[systemID, buildScene(systemID, entity, options)]]) };
}

function buildEntity(posture, overrides = {}) {
  return {
    itemID: ENTITY_ID,
    kind: "ship",
    nativeNpc: true,
    livingUniverseFlightID: "flight-under-test",
    npcEngagementPosture: posture,
    npcRole: "highsec_pirate",
    warFactionID: GURISTAS,
    activeModuleEffects: new Map(),
    lockedTargets: new Map(),
    ...overrides,
  };
}

// The two calls the sweep makes into npcService, recorded rather than stubbed away: whether a
// non-pirate hull was ARMED is half of what these cases are about, and it arrives here.
function buildNpcService(controller) {
  const overrideWrites = [];
  return {
    controller,
    overrideWrites,
    getControllerByEntityID: (entityID) => (entityID === ENTITY_ID ? controller : null),
    setBehaviorOverrides: (entityID, overrides) => {
      overrideWrites.push({ entityID, overrides });
      controller.behaviorOverrides = overrides;
      return { success: true };
    },
  };
}

function buildController(overrides = {}) {
  const controller = {
    entityID: ENTITY_ID,
    runtimeKind: "nativeAmbient",
    nextThinkAtMs: Number.MAX_SAFE_INTEGER,
    ...overrides,
  };
  if (overrides.livingHostilityPromoted) {
    controller.runtimeKind = "nativeAmbient";
    require("../src/space/npc/livingCombatTransition").promote({ controller, arm: false });
  }
  return controller;
}

// A flight as adoptSpawnedFlight leaves it: materialised, its actor holding the live entity, and
// the pilot carrying the faction the hostility timer is keyed on.
function installFlight(universe, { family, systemID }) {
  const role = family === "pirate" ? "highsec_pirate" : "hauler";
  const actor = world.actor("living_actor_0", {
    role,
    factionID: GURISTAS,
    currentSystemID: systemID,
    liveEntityID: ENTITY_ID,
    pilot: { characterID: 3_100_001, factionID: GURISTAS },
  });
  return world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      family,
      homeFactionID: GURISTAS,
      currentSystemID: systemID,
      phase: "in_space",
      materialized: true,
      entityIDs: [ENTITY_ID],
      leadEntityID: ENTITY_ID,
    })],
    runtime: universe,
  }).flight;
}

// One sweep, with the pieces each case wants to inspect afterwards.
function sweep({
  family = "pirate",
  systemID = HUNTING_GROUND,
  posture = npcEngagementPolicy.POSTURE.PREDATOR,
  controller = buildController(),
  entityOverrides = {},
  players = 1,
  flightOverrides = {},
  nowMs = NOW_MS,
} = {}) {
  const npcService = buildNpcService(controller);
  const universe = createLivingUniverseRuntime({ npcService });
  const flight = installFlight(universe, { family, systemID });
  Object.assign(flight, flightOverrides);
  const entity = buildEntity(posture, entityOverrides);
  const spaceRuntime = buildSpaceRuntime(systemID, entity, { players });
  universe.machines.syncHostilityPostures(spaceRuntime, nowMs);
  return { universe, npcService, controller, entity, spaceRuntime, flight };
}

// ------------------------------------------------------------------ pirates

test("a pirate outside empire law wakes for a player being in the room", () => {
  const { controller } = sweep();

  assert.equal(
    controller.runtimeKind,
    "nativeCombat",
    "a nativeAmbient controller is never ticked, so this IS the fight",
  );
  assert.equal(controller.livingHostilityPromoted, true, "flagged so the sweep may demote it");
  assert.equal(controller.nextThinkAtMs, 0, "thinks on the next tick, not in five seconds");
});

test("reserving a gang for a distant encounter does not silence it during the journey", () => {
  const { controller } = sweep({ flightOverrides: {
    encounterID: "distant-fight", missionJourney: { status: "outbound" },
  } });
  assert.equal(controller.runtimeKind, "nativeCombat");
});

test("a pirate inside empire law holds its fire against a player it has no quarrel with", () => {
  const { controller } = sweep({ systemID: LAWFUL_SPACE });

  assert.equal(controller.runtimeKind, "nativeAmbient");
  assert.notEqual(controller.livingHostilityPromoted, true);
});

test("an empty grid wakes nobody, so a quiet cluster costs nothing", () => {
  const { controller } = sweep({ players: 0 });

  assert.equal(controller.runtimeKind, "nativeAmbient");
});

test("a pirate keeps its own wide hunting overrides rather than being handed the narrow set", () => {
  const { npcService } = sweep();

  assert.deepEqual(
    npcService.overrideWrites,
    [],
    "pirates are armed at adoption; re-arming here would be a downgrade dressed as a fix",
  );
});

// -------------------------------------------------------------- non-pirates

// Owner rule 28 Oct 2026 (Q3) changed this case: it asserted a promoted hauler's guns go ON
// ("a hauler that will not shoot the player killing it is the defect"). A hauler now runs and
// does not shoot back, so it carries no weapons timer that would forbid its gate jump or dock.
test("a hauler wakes for a player who has shot its faction, and runs with its guns off", () => {
  // Left at the default wall clock, which is the whole point: the sweep reads the hostility
  // window on `Date.now()` regardless of the pass clock it is handed, so a caller no longer has
  // to know which of the two nearby numbers a given path happens to hold.
  factionHostilityRuntime.markHostile(PLAYER_CHARACTER_ID, GURISTAS);
  try {
    const { controller, npcService } = sweep({
      family: "regional",
      posture: npcEngagementPolicy.POSTURE.BYSTANDER,
      entityOverrides: { npcRole: "hauler" },
    });

    assert.equal(controller.runtimeKind, "nativeCombat");
    assert.equal(npcService.overrideWrites.length, 1, "promotion alone only makes it think");
    assert.equal(
      npcService.overrideWrites[0].overrides.autoActivateWeapons,
      false,
      "a fleeing hauler does not shoot back (owner rule 28 Oct 2026)",
    );
    assert.equal(npcService.overrideWrites[0].overrides.movementMode, "flee");
  } finally {
    // Process-wide state: the timer map outlives this case and the next one asserts its absence.
    factionHostilityRuntime._reset();
  }
});

test("a hauler does not wake for a player who has merely turned up", () => {
  const { controller } = sweep({
    family: "regional",
    posture: npcEngagementPolicy.POSTURE.BYSTANDER,
    entityOverrides: { npcRole: "hauler" },
  });

  assert.equal(controller.runtimeKind, "nativeAmbient");
});

// ------------------------------------------------------------------ demotion

test("the promotion is reversed once the room empties", () => {
  const controller = buildController({
    runtimeKind: "nativeCombat",
    livingHostilityPromoted: true,
    preferredTargetID: 4_242,
    currentTargetID: 4_242,
  });
  const { controller: after } = sweep({ controller, players: 0 });

  assert.equal(after.runtimeKind, "nativeAmbient");
  assert.equal(after.livingHostilityPromoted, false);
  assert.equal(after.preferredTargetID, 0, "a leftover player target survives a demotion");
  assert.equal(after.currentTargetID, 0);
});

test("a promotion we did not make is never demoted", () => {
  const controller = buildController({ runtimeKind: "nativeCombat" });
  const { controller: after } = sweep({ controller, players: 0 });

  assert.equal(
    after.runtimeKind,
    "nativeCombat",
    "a GM order or a conflict encounter owns this hull, not us",
  );
});

test("a hull with weapons still hot keeps thinking, because nothing else turns them off", () => {
  const controller = buildController({
    runtimeKind: "nativeCombat",
    livingHostilityPromoted: true,
  });
  const { controller: after } = sweep({
    controller,
    players: 0,
    entityOverrides: { lockedTargets: new Map([[9_003, { itemID: 9_003 }]]) },
  });

  assert.equal(after.runtimeKind, "nativeCombat");
  assert.equal(after.livingHostilityPromoted, true);
});

// ----------------------------------------------------------------- the skip

test("an encounter flight is skipped, and says so", () => {
  const { controller } = sweep({ flightOverrides: { encounterID: "encounter-1" } });

  assert.equal(
    controller.runtimeKind,
    "nativeAmbient",
    "encounter combat belongs to configureConflictCombat -- but a skipped flight can never be "
      + "woken by a player's presence, which is why the skip is logged once per flight",
  );
});

// ---------------------------------------------------------------- the throttle

test("the sweep runs at most once per five seconds", () => {
  const controller = buildController();
  const { universe, spaceRuntime } = sweep({ controller, players: 0 });

  // Inside the interval: refused outright, so a state change here is invisible until it passes.
  const entity = buildEntity(npcEngagementPolicy.POSTURE.PREDATOR);
  const busy = buildSpaceRuntime(HUNTING_GROUND, entity, { players: 1 });
  universe.machines.syncHostilityPostures(busy, NOW_MS + SYNC_INTERVAL_MS - 1);
  assert.equal(controller.runtimeKind, "nativeAmbient");

  universe.machines.syncHostilityPostures(busy, NOW_MS + SYNC_INTERVAL_MS);
  assert.equal(controller.runtimeKind, "nativeCombat");
  assert.ok(spaceRuntime, "the first sweep's runtime is what set the throttle");
});

test("materialisation and the sweep produce the same ready pirate controller", () => {
  const controller = buildController();
  const npcService = buildNpcService(controller);
  npcService.wakeNpcController = () => assert.fail("promotion owns waking");
  const universe = createLivingUniverseRuntime({ npcService });
  const flight = installFlight(universe, { family: "pirate", systemID: HUNTING_GROUND });
  const entity = buildEntity(npcEngagementPolicy.POSTURE.PREDATOR);
  const scene = buildScene(HUNTING_GROUND, entity);
  assert.equal(universe.machines.adoptSpawnedFlight(scene, flight,
    { data: { spawned: [{ entity }] } }, { broadcast: false }), true);
  const swept = sweep().controller;
  for (const field of ["runtimeKind", "livingHostilityPromoted", "nextThinkAtMs"]) {
    assert.equal(controller[field], swept[field], field);
  }
  assert.equal(controller.behaviorOverrides.autoActivateWeapons, true);
  assert.equal(controller.behaviorOverrides.aggressionRangeMeters, 150_000);
  scene.sessions.clear();
  universe.machines.syncHostilityPostures({ scenes: new Map([[HUNTING_GROUND, scene]]) }, NOW_MS);
  assert.equal(controller.runtimeKind, "nativeAmbient", "adoption releases through the same owner");
  assert.equal(controller.behaviorOverrides.autoActivateWeapons, true, "pirate spawn armament is retained");
});

for (const hold of ["effects", "pending locks", "aggression"]) {
  test(`${hold} delay quiet-flight release until combat settles`, () => {
    const result = sweep();
    const scene = result.spaceRuntime.scenes.get(HUNTING_GROUND);
    scene.sessions.clear();
    if (hold === "effects") result.entity.activeModuleEffects.set(1, {});
    if (hold === "pending locks") scene.getSortedPendingTargetLocks = () => [{}];
    if (hold === "aggression") result.controller.lastAggressedAtMs = NOW_MS;
    result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + SYNC_INTERVAL_MS);
    assert.equal(result.controller.runtimeKind, "nativeCombat");
    result.entity.activeModuleEffects.clear();
    scene.getSortedPendingTargetLocks = () => [];
    result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + 60_000);
    assert.equal(result.controller.runtimeKind, "nativeAmbient");
  });
}

for (const takeover of ["manual order", "overrides", "encounter"]) {
  test(`${takeover} takes precedence over a promotion owned by hostility`, () => {
    const result = sweep();
    result.spaceRuntime.scenes.get(HUNTING_GROUND).sessions.clear();
    if (takeover === "manual order") result.controller.manualOrder = { type: "attack" };
    if (takeover === "overrides") result.controller.behaviorOverrides = { autoActivateWeapons: true };
    if (takeover === "encounter") result.flight.encounterID = "new-encounter";
    result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + SYNC_INTERVAL_MS);
    assert.equal(result.controller.runtimeKind, "nativeCombat");
    assert.equal(result.controller.livingHostilityPromoted, false);
    delete result.controller.manualOrder;
    delete result.flight.encounterID;
    result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + 2 * SYNC_INTERVAL_MS);
    assert.equal(result.controller.runtimeKind, "nativeCombat", "ownership does not silently return");
  });
}

test("a quiet hauler gets its exact pre-combat overrides back", () => {
  const original = { autoActivateWeapons: false, movementMode: "follow", followRangeMeters: 1234 };
  const controller = buildController({ behaviorOverrides: original });
  factionHostilityRuntime.markHostile(PLAYER_CHARACTER_ID, GURISTAS);
  try {
    const result = sweep({ controller, family: "regional", posture: npcEngagementPolicy.POSTURE.BYSTANDER });
    assert.equal(controller.behaviorOverrides.autoActivateWeapons, true);
    result.spaceRuntime.scenes.get(HUNTING_GROUND).sessions.clear();
    result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + SYNC_INTERVAL_MS);
    assert.equal(controller.runtimeKind, "nativeAmbient");
    assert.strictEqual(controller.behaviorOverrides, original);
  } finally {
    factionHostilityRuntime._reset();
  }
});

for (const attackerKind of ["ship", "drone"]) {
  test(`${attackerKind} aggression wakes flight mates through the same transition and repeats cheaply`, t => {
    const service = require("../src/space/npc/npcService");
    const registry = require("../src/space/npc/npcRegistry");
    const space = require("../src/space/runtime");
    const sessions = require("../src/services/chat/sessionRegistry");
    const session = { characterID: PLAYER_CHARACTER_ID, socket: { destroyed: false } };
    sessions.register(session);
    const entities = [ENTITY_ID, ENTITY_ID + 1].map(itemID => buildEntity(
      npcEngagementPolicy.POSTURE.BYSTANDER, { itemID, systemID: HUNTING_GROUND },
    ));
    const controllers = entities.map(entity => registry.registerController(buildController({
      entityID: entity.itemID, systemID: HUNTING_GROUND,
      behaviorOverrides: { autoActivateWeapons: false, movementMode: "orbit" },
    })));
    const originalOverrides = controllers.map(c => c.behaviorOverrides);
    controllers[1].preferredTargetID = 88_001;
    controllers[1].currentTargetID = 88_001;
    const scene = buildScene(HUNTING_GROUND, entities[0]);
    scene.getEntityByID = t.mock.fn(id => entities.find(e => e.itemID === id));
    const sceneLookup = t.mock.method(space, "ensureScene", () => scene);
    const attacker = { itemID: 99_001, kind: attackerKind, ownerID: PLAYER_CHARACTER_ID,
      ...(attackerKind === "ship" ? { session } : { controllerOwnerID: PLAYER_CHARACTER_ID }) };
    try {
      assert.equal(service.noteNpcIncomingAggression(entities[0], attacker, NOW_MS).success, true);
      const swept = sweep().controller;
      for (const controller of controllers) {
        for (const field of ["runtimeKind", "livingHostilityPromoted", "nextThinkAtMs"]) {
          assert.equal(controller[field], swept[field], field);
        }
        assert.equal(controller.behaviorOverrides.autoActivateWeapons, true);
        assert.equal(controller.behaviorOverrides.movementMode, "flee");
        assert.equal(controller.lastAggressorID, attacker.itemID);
        assert.equal(controller.lastAggressorOwnerID, PLAYER_CHARACTER_ID);
        assert.equal(controller.lastAggressedAtMs, NOW_MS);
      }
      const lookups = sceneLookup.mock.callCount();
      assert.equal(controllers[1].preferredTargetID, 88_001, "a flight mate keeps its existing fight");
      assert.equal(controllers[1].currentTargetID, 88_001);
      const entityReads = scene.getEntityByID.mock.callCount();
      service.noteNpcIncomingAggression(entities[0], attacker, NOW_MS + 100);
      // The independent drifter hook still reads the attacked hull once.
      assert.equal(sceneLookup.mock.callCount(), lookups + 1);
      assert.equal(scene.getEntityByID.mock.callCount(), entityReads + 1, "repeat damage does not scan flight mates");
      assert.equal(controllers[0].lastAggressedAtMs, NOW_MS + 100);

      const universe = createLivingUniverseRuntime({ npcService: service });
      const flight = installFlight(universe, { family: "regional", systemID: HUNTING_GROUND });
      flight.entityIDs = entities.map(e => e.itemID);
      scene.sessions.clear();
      const runtime = { scenes: new Map([[HUNTING_GROUND, scene]]) };
      universe.machines.syncHostilityPostures(runtime, NOW_MS + 5000);
      assert.ok(controllers.every(c => c.runtimeKind === "nativeCombat"));
      universe.machines.syncHostilityPostures(runtime, NOW_MS + 65_000);
      controllers.forEach((controller, index) => {
        assert.equal(controller.runtimeKind, "nativeAmbient");
        assert.strictEqual(controller.behaviorOverrides, originalOverrides[index]);
      });
    } finally {
      controllers.forEach(c => registry.unregisterController(c.entityID));
      sessions.unregister(session);
      factionHostilityRuntime._reset();
    }
  });
}

test("a manual order already present at promotion keeps its overrides and cannot be demoted", () => {
  const original = { autoActivateWeapons: true, targetPreference: "nearestNpc" };
  const controller = buildController({ manualOrder: { type: "attack" }, behaviorOverrides: original });
  const result = sweep({ controller });
  assert.equal(controller.runtimeKind, "nativeCombat");
  assert.strictEqual(controller.behaviorOverrides, original);
  result.spaceRuntime.scenes.get(HUNTING_GROUND).sessions.clear();
  result.universe.machines.syncHostilityPostures(result.spaceRuntime, NOW_MS + SYNC_INTERVAL_MS);
  assert.equal(controller.runtimeKind, "nativeCombat");
  assert.strictEqual(controller.behaviorOverrides, original);
});
