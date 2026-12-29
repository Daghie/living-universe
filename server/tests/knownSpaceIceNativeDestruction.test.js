"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { createKnownSpaceIceDestructionRecorder } = require("../src/_secondary/miningMissions/knownSpaceIceDestruction");

// Load the complete production module with local dependency fixtures. The
// destruction function itself is neither extracted nor replaced. This checks
// its custody/ordering seam, not real scene movement or a played database.
function fixture(removalSucceeds) {
  const events = [];
  const ship = { itemID: 42, kind: "ship", typeID: 1, systemID: 30000142,
    livingUniverseActorID: "pilot", livingUniverseFlightID: "flight" };
  const actor = { actorID: "pilot", flightID: "flight", liveEntityID: 42,
    hold: [{ typeID: 16265, quantity: 80 }] };
  const flight = { flightID: "flight", actorIDs: ["pilot"], missionID: "mission",
    knownSpaceIceExpedition: { ownerID: "mission", startedAtMs: 1, typeID: 16265 } };
  const state = { actors: { pilot: actor }, flights: { flight } };
  const recorder = createKnownSpaceIceDestructionRecorder({ state: () => state,
    setActorHold: (row, ore) => { row.hold = ore; }, mark: () => {}, checkpoint: () => true });
  let removed = false, wreck = null;
  const items = [];
  const scene = { systemID: 30000142, sceneKey: "solarSystem:30000142", sceneKind: "solarSystem",
    sceneDescriptor: { sceneKey: "solarSystem:30000142", sceneKind: "solarSystem", locationID: 30000142 },
    getCurrentSimTimeMs: () => 100,
    getEntityByID: id => id === 42 && !removed ? ship : null,
    spawnDynamicEntity: entity => ({ success: true, data: { entity } }),
  };
  const store = {
    getNativeEntity: () => ({ typeID: 1 }),
    resolveStoredEntityScopeMetadata: () => ({ success: true, data: { metadata: {} } }),
    allocateWreckID: () => ({ success: true, data: 900 }),
    upsertNativeWreck: row => { wreck = row; return { success: true }; },
    buildNativeFittedItems: () => [],
    buildNativeCargoItems: () => [{ typeID: 16265, quantity: 125, flagID: 5 }],
    allocateWreckItemID: () => ({ success: true, data: 901 + items.length }),
    upsertNativeWreckItem: row => { items.push(row); return { success: true }; },
    removeNativeWreckCascade: () => { events.push("discard-wreck"); wreck = null; items.length = 0; },
    removeNativeEntityCascade: () => { events.push("cascade"); return { success: true }; },
    getNativeWreck: () => wreck,
    buildNativeWreckInventoryItem: () => ({ itemID: 900, typeID: 2 }),
    listNativeWreckItemsForWreck: () => items,
    // The wreck service now reads a mining recovery transfer and the mining cargo rows
    // of the hull; this ship has none, so the cargo it carries is the exact cargo above.
    getMiningCargoWreckTransfer: () => null,
    listNativeCargoForEntity: () => [],
  };
  const stubs = {
    worldData: { getSolarSystemByID: () => null },
    miningCargoCommits: { reconcileActor: () => ({ success: true }) },
    numbers: { toFiniteNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback },
    logger: { warn: message => { throw new Error(message); }, debug: () => {} },
    runtime: {
      normalizeSceneDescriptor: () => scene.sceneDescriptor,
      getSceneByDescriptor: () => scene, ensureScene: () => scene,
      removeDynamicEntity() {
        events.push("remove"); removed = removalSucceeds;
        return { success: removalSucceeds, errorMsg: "REMOVAL_REFUSED" };
      },
      buildRuntimeSpaceEntityFromItemRecord: row => ({ ...row }),
    },
    spatialTrace: { recordWreckRecordCreated: () => {} },
    itemStore: { ITEM_FLAGS: { HANGAR: 4, CARGO_HOLD: 5 }, getItemMetadata: () => ({ volume: 1000 }) },
    itemCustody: {}, spaceDebrisState: { getSpaceDebrisLifetimeMs: () => 10000 },
    itemTypeRegistry: { resolveItemByTypeID: typeID => ({ typeID, name: "White Glaze" }) },
    liveFittingState: {}, npcData: {}, npcLoot: { rollNpcLootEntries: () => [] },
    npcRegistry: { getControllerByEntityID: () => null, unregisterController: () => events.push("unregister") },
    nativeNpcStore: store,
    wreckUtils: { resolveEntityWreckType: () => ({ typeID: 2, name: "Wreck" }), buildDunRotationFromDirection: () => [] },
    interactionScope: { resolveEntityInteractionScope: () => ({ valid: true }),
      buildChildEntityScopeMetadata: () => ({}) },
    spaceLootEntitlement: { LOOT_RIGHTS_SNAPSHOT_VERSION: 1 }, npcEquipment: {}, // 261108.1: wreck loot security reads the owner character.
    npcDropIdentity: { resolveNpcDropIdentity: () => ({}) }, // 261223.2; only sentries ask here
    characterState: { getCharacterRecord: () => null },
    npcSentryPolicy: { isDestructibleNpcSentry: () => false }, dungeonUniverseSiteService: {},
    // b23 rat loot chance setting at its default: multiplier 1, chances unchanged.
    ratLootChance: { resolveRatLootChanceMultiplier: () => 1, scaleChance: chance => Number(chance) },
    nativeCommit: require("../src/_secondary/capsuleerRecovery/nativeCommit"),
    killProfile: require("../src/_secondary/killProfile"),
    clone: require("../src/common/clone"), // stock 261115.2: shared pure clone helper
    nativeOwners: { get: () => null },
    livingUniverseRuntime: { capsuleerOutcomes: { prepare: () => null }, missions: { recordKnownSpaceIceDestruction(entity, outcome, now) {
      assert.equal(removed, true);
      assert.equal(events.includes("cascade"), false);
      assert.equal(actor.liveEntityID, 42);
      events.push("receipt");
      return recorder(entity, outcome, now);
    } } },
  };
  const filename = path.resolve(__dirname, "../src/space/npc/nativeNpcWreckService.js");
  // The LU add-ons of the wreck service run for real, on the same fixtures.
  const ADD_ONS = new Set(["luNpcWrecks", "luNpcLoot", "luShip"]);
  const load = (file) => {
    const loaded = new Module(file, module); loaded.filename = file;
    loaded.require = id => {
      if (id === "path") return path;
      const name = path.basename(id);
      if (ADD_ONS.has(name)) return load(path.resolve(path.dirname(file), id + ".js")).exports;
      assert.ok(Object.hasOwn(stubs, name), "unexpected dependency " + id);
      return stubs[name];
    };
    loaded._compile(fs.readFileSync(file, "utf8"), file);
    return loaded;
  };
  const loaded = load(filename);
  return { service: loaded.exports, ship, scene, state, events, items };
}

test("native destruction bridges exact cargo only after successful removal and before cargo cascade", () => {
  const f = fixture(true);
  const result = f.service.destroyNativeNpcEntityWithWreck(30000142, f.ship, { scene: f.scene });
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(f.events, ["remove", "unregister", "receipt", "cascade"]);
  assert.equal(f.state.actors.pilot.hold[0].quantity, 125);
  assert.equal(f.state.flights.flight.knownSpaceIceExpedition.cargoDestructionEvidence.pilot.units, 125);
  assert.equal(f.items[0].quantity, 125);
  assert.equal(f.items[0].sourceKind, "cargo");
});

test("refused native removal does not invoke the LU receipt callback or erase actor custody", () => {
  const f = fixture(false);
  const result = f.service.destroyNativeNpcEntityWithWreck(30000142, f.ship, { scene: f.scene });
  assert.equal(result.success, false);
  assert.deepEqual(f.events, ["remove", "discard-wreck"]);
  assert.equal(f.state.actors.pilot.hold[0].quantity, 80);
  assert.equal(f.state.flights.flight.knownSpaceIceExpedition.cargoLossReceipts, undefined);
});
