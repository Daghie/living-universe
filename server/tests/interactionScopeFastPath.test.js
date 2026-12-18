"use strict";

const test = require("node:test");
const assert = require("node:assert");

const {
  SCOPE_BEARING_FIELDS,
  carriesNoInteractionScopeForTesting,
  getScopeMetadataContainersForTesting,
  resolveEntityInteractionScope,
} = require("../src/space/destiny/identity/interactionScope.js");

// Every field the resolver reads off a scope container, written out by hand
// rather than read from SCOPE_BEARING_FIELDS. Comparing the two is the point:
// dropping a field from the guard's list while the resolver still reads it is
// how an entity would silently stop being scoped.
const EXPECTED_SCOPE_BEARING_FIELDS = [
  "dungeonCurrentInstanceID",
  "dungeonSiteInstanceID",
  "dungeonCurrentSiteID",
  "dungeonSiteID",
  "dungeonCurrentDungeonID",
  "dungeonCurrentRoomID",
  "dungeonCurrentRoomKey",
  "dungeonCurrentRoomPosition",
  "dungeonMaterializedContainer",
  "dungeonMaterializedSiteContent",
  "dungeonSiteContentBonus",
  "dungeonSiteContentFailureExplodes",
  "dungeonSiteContentPersistsAfterResponse",
  "dungeonEncounterKey",
  // EveJS 261115.2: Blood-Stained Stars spawns carry their spawn entry key.
  "dungeonSpawnEntryKey",
  "dungeonSiteContentKey",
  "dungeonSiteContentRole",
  "dungeonSiteContentAnalyzer",
  "dungeonSiteContentTrigger",
  "dungeonSiteContentLootProfile",
  "dungeonSiteContentHackingDifficulty",
  "dungeonSiteContentExplicitLoot",
  "dungeonSiteContentLootTags",
  "abyssalRunID",
  "evejsAbyssalInstanceID",
  "evejsAbyssalPocketInstanceID",
  "abyssalRoomIndex",
  "evejsAbyssalRoomIndex",
  "airNpeOwnerCharacterID",
  "airNpeOperationID",
  "airNpeInstanceID",
  "airNpeBoardingShipPresentation",
  "airNpeTutorialDebris",
  "airNpeHostile",
  "airNpeHostileWave",
];

// A ball in a fleet fight: no dungeon, no abyss, no tutorial. This is the shape
// the fast path exists for, and it carries the ordinary scene fields that must
// not be mistaken for scope.
function buildFleetShip(extra = {}) {
  return {
    kind: "ship",
    itemID: 90000001,
    typeID: 24698,
    ownerID: 98000001,
    position: { x: 1, y: 2, z: 3 },
    velocity: { x: 0, y: 0, z: 0 },
    sceneKey: "solarsystem:30000197",
    sceneKind: "solarsystem",
    instanceScope: "public",
    bubbleID: 1,
    spaceState: { sceneKey: "solarsystem:30000197", bubbleID: 1 },
    ...extra,
  };
}

test("the guard's field list matches the fields the resolver reads", () => {
  assert.deepStrictEqual(
    [...SCOPE_BEARING_FIELDS].sort(),
    [...new Set(EXPECTED_SCOPE_BEARING_FIELDS)].sort(),
  );
});

test("an ordinary fleet ball takes the fast path and reads as unscoped", () => {
  const entity = buildFleetShip();
  assert.strictEqual(carriesNoInteractionScopeForTesting(entity), true);

  const scope = resolveEntityInteractionScope(entity);
  assert.strictEqual(scope.scoped, false);
  assert.strictEqual(scope.valid, true);
  assert.strictEqual(scope.hasDungeonScope, false);
  assert.strictEqual(scope.hasAirScope, false);
  assert.strictEqual(scope.hasAbyssalScope, false);
  assert.strictEqual(scope.hasAbyssalRoomScope, false);
  assert.strictEqual(scope.dungeonInstanceID, null);
  assert.strictEqual(scope.dungeonSiteID, null);
  assert.strictEqual(scope.abyssalInstanceID, null);
  assert.strictEqual(scope.abyssalRoomIndex, null);
  assert.strictEqual(scope.airInstanceID, null);
  assert.strictEqual(scope.airOwnerCharacterID, null);
  assert.strictEqual(scope.airOperationID, null);
});

test("every scope-bearing field pulls an entity off the fast path", () => {
  for (const fieldName of EXPECTED_SCOPE_BEARING_FIELDS) {
    const entity = buildFleetShip({ [fieldName]: 12345 });
    assert.strictEqual(
      carriesNoInteractionScopeForTesting(entity),
      false,
      `${fieldName} must not be fast-pathed away`,
    );
  }
});

test("a scope-bearing field on spaceState alone is still seen", () => {
  const entity = buildFleetShip();
  entity.spaceState.dungeonSiteInstanceID = 777;
  assert.strictEqual(carriesNoInteractionScopeForTesting(entity), false);

  const scope = resolveEntityInteractionScope(entity);
  assert.strictEqual(scope.scoped, true);
  assert.strictEqual(scope.hasDungeonScope, true);
  assert.strictEqual(String(scope.dungeonInstanceID), "777");
});

// The failure this whole file exists to catch. Both flags are read straight off
// the entity rather than off a scope container, so a fast path that only asked
// "are any scope fields set" would hand back valid:true for an entity the rest
// of the server has explicitly marked broken.
test("the invalidation flags survive the fast path", () => {
  for (const fieldName of [
    "entityInteractionScopeInvalid",
    "playerCompanionScopeInvalid",
  ]) {
    const entity = buildFleetShip({ [fieldName]: true });
    assert.strictEqual(
      carriesNoInteractionScopeForTesting(entity),
      true,
      `${fieldName} is not itself a scope field`,
    );

    const scope = resolveEntityInteractionScope(entity);
    assert.strictEqual(
      scope.valid,
      false,
      `${fieldName} must still invalidate the scope`,
    );
    assert.strictEqual(scope.scoped, false);
  }
});

test("abyssal scene context is never fast-pathed, whichever field carries it", () => {
  const cases = [
    { sceneKind: "abyssal" },
    { instanceScope: "abyssal" },
    { sceneKey: "abyssal-run:4242" },
    { sceneDescriptor: { sceneKind: "abyssal", instanceID: 4242 } },
    { sceneDescriptor: { sceneKey: "abyssal-run:4242" } },
  ];
  for (const overrides of cases) {
    const entity = buildFleetShip(overrides);
    assert.strictEqual(
      carriesNoInteractionScopeForTesting(entity),
      false,
      `${JSON.stringify(overrides)} must not be fast-pathed away`,
    );
  }
});

test("an abyssal room entity resolves its run and room off the slow path", () => {
  const entity = buildFleetShip({
    sceneKey: "abyssal-run:4242",
    sceneKind: "abyssal",
    abyssalRunID: 4242,
    abyssalRoomIndex: 2,
  });
  const scope = resolveEntityInteractionScope(entity);
  assert.strictEqual(scope.valid, true);
  assert.strictEqual(scope.scoped, true);
  assert.strictEqual(scope.hasAbyssalScope, true);
  assert.strictEqual(scope.hasAbyssalRoomScope, true);
  assert.strictEqual(String(scope.abyssalInstanceID), "4242");
  assert.strictEqual(String(scope.abyssalRoomIndex), "2");
});

test("dungeon content markers scope an entity without an instance ID, and fail closed", () => {
  const marked = buildFleetShip({
    kind: "container",
    dungeonMaterializedContainer: true,
  });
  const scope = resolveEntityInteractionScope(marked);
  assert.strictEqual(scope.scoped, true);
  assert.strictEqual(scope.hasDungeonScope, true);
  // A marker with no dungeon authority behind it is invalid, not public.
  assert.strictEqual(scope.valid, false);

  const authorised = buildFleetShip({
    kind: "container",
    dungeonMaterializedContainer: true,
    dungeonSiteInstanceID: 555,
  });
  const authorisedScope = resolveEntityInteractionScope(authorised);
  assert.strictEqual(authorisedScope.scoped, true);
  assert.strictEqual(authorisedScope.valid, true);
  assert.strictEqual(String(authorisedScope.dungeonInstanceID), "555");
});

test("AIR tutorial scope is resolved, not fast-pathed", () => {
  const entity = buildFleetShip({
    airNpeInstanceID: 31337,
    airNpeOwnerCharacterID: 98000001,
    airNpeOperationID: 7,
  });
  const scope = resolveEntityInteractionScope(entity);
  assert.strictEqual(scope.scoped, true);
  assert.strictEqual(scope.hasAirScope, true);
  assert.strictEqual(scope.valid, true);
  assert.strictEqual(String(scope.airInstanceID), "31337");
  assert.strictEqual(String(scope.airOwnerCharacterID), "98000001");
  assert.strictEqual(String(scope.airOperationID), "7");
});

test("a player ship's dungeon tracker context still needs dungeon authority", () => {
  const tracked = buildFleetShip({ dungeonCurrentRoomKey: "room-1" });
  const scope = resolveEntityInteractionScope(tracked);
  assert.strictEqual(scope.hasDungeonScope, true);
  assert.strictEqual(scope.valid, false);

  const authorised = buildFleetShip({
    dungeonCurrentRoomKey: "room-1",
    dungeonCurrentInstanceID: 909,
  });
  const authorisedScope = resolveEntityInteractionScope(authorised);
  assert.strictEqual(authorisedScope.hasDungeonScope, true);
  assert.strictEqual(authorisedScope.valid, true);
  assert.strictEqual(String(authorisedScope.dungeonInstanceID), "909");
});

test("conflicting aliases for one identity are invalid, not silently merged", () => {
  const entity = buildFleetShip({
    dungeonCurrentInstanceID: 1,
    dungeonSiteInstanceID: 2,
  });
  const scope = resolveEntityInteractionScope(entity);
  assert.strictEqual(scope.valid, false);
});

// The guard walks the entity and its spaceState by hand instead of building the
// container array, so the two walks have to be kept honest against each other.
test("the guard visits exactly the containers getScopeMetadataContainers returns", () => {
  const shared = { kind: "ship", itemID: 1 };
  shared.spaceState = shared;
  const cases = [
    buildFleetShip(),
    buildFleetShip({ spaceState: null }),
    buildFleetShip({ spaceState: undefined }),
    buildFleetShip({ spaceState: [1, 2, 3] }),
    buildFleetShip({ spaceState: "not-an-object" }),
    shared,
  ];
  for (const entity of cases) {
    const containers = getScopeMetadataContainersForTesting(entity);
    const walked = containers.every(
      (container) => Object.keys(container).every((key) => (
        !SCOPE_BEARING_FIELDS.includes(key) ||
        container[key] === null ||
        container[key] === undefined
      )),
    );
    assert.strictEqual(
      carriesNoInteractionScopeForTesting(entity),
      walked,
      `guard disagreed with the container list for ${JSON.stringify(Object.keys(entity))}`,
    );
  }

  // A scope field hidden on a container the guard forgot to walk is the whole
  // failure mode, so plant one on each container in turn.
  for (const target of ["entity", "spaceState"]) {
    const entity = buildFleetShip();
    const container = target === "entity" ? entity : entity.spaceState;
    container.airNpeInstanceID = 31337;
    assert.strictEqual(
      carriesNoInteractionScopeForTesting(entity),
      false,
      `a scope field on ${target} must be seen`,
    );
    assert.strictEqual(resolveEntityInteractionScope(entity).hasAirScope, true);
  }
});

test("a non-entity resolves to the unscoped invalid answer", () => {
  for (const value of [null, undefined, 0, "ship", [], [1, 2]]) {
    const scope = resolveEntityInteractionScope(value);
    assert.strictEqual(scope.scoped, false);
    assert.strictEqual(scope.valid, false);
  }
});
