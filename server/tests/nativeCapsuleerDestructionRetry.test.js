"use strict";
const repo = require("node:path").resolve(__dirname, "../..");
require(repo + "/server/tests/helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), Module = require("node:module");
const { createDestructionOutcomes } = require(repo + "/server/src/_secondary/capsuleerRecovery/outcomes");
const { createNativeDestructionCommit } = require(repo + "/server/src/_secondary/capsuleerRecovery/nativeCommit");

// Compile the complete production destruction service, as the maintained ice
// destruction seam test does. Only native/scene/persistence ports are fixtures.
// Use real outcome and native-commit factories; do not replace destruction.
function fixture(failure) {
  const ship = { itemID: 42, kind: "ship", typeID: 1, systemID: 30000142,
    transient: true, livingUniverseActorID: "pilot", livingUniverseFlightID: "flight", capsuleerIssueToken: "fit", capsuleerStockGeneration: 0 };
  let live = true, stored = true, nextWreck = 900, nextItem = 1900, failed = false;
  const wrecks = new Map(), items = new Map(), rows = new Map(), disk = new Map(), spawned = [], projections = new Map();
  const counts = { allocations: 0, rolls: 0, fitReads: 0, cargoReads: 0, consumes: 0 };
  const scene = { systemID: ship.systemID, sceneKey: "solarSystem:" + ship.systemID, sceneKind: "solarSystem",
    sceneDescriptor: { sceneKey: "solarSystem:" + ship.systemID, sceneKind: "solarSystem", locationID: ship.systemID },
    getCurrentSimTimeMs: () => 100, getEntityByID: id => id === 42 ? live ? ship : null : projections.get(id),
    spawnDynamicEntity: entity => { spawned.push(entity.itemID); projections.set(entity.itemID, entity); return { success: true, data: { entity } }; } };
  const store = {
    getNativeEntity: () => stored ? { ...ship, entityID: 42 } : null,
    resolveStoredEntityScopeMetadata: () => ({ success: true, data: { metadata: {} } }),
    allocateWreckID: () => { counts.allocations++; return { success: true, data: nextWreck++ }; },
    upsertNativeWreck(row) {
      if (failure === "link" && row.capsuleerOutcomeID && !failed) {
        failed = true; return { success: false, errorMsg: "INJECTED_LINK_FAILURE" };
      }
      wrecks.set(row.wreckID, structuredClone(row)); return { success: true };
    },
    buildNativeFittedItems: () => { counts.fitReads++; return []; },
    buildNativeCargoItems: () => { counts.cargoReads++; return [{ typeID: 16265, quantity: 125, flagID: 5 }]; },
    allocateWreckItemID: () => ({ success: true, data: nextItem++ }),
    upsertNativeWreckItem: row => { items.set(row.wreckItemID, structuredClone(row)); return { success: true }; },
    removeNativeWreckCascade(id) {
      wrecks.delete(id); for (const [key, row] of items) if (row.wreckID === id) items.delete(key);
      return { success: true };
    },
    removeNativeEntityCascade(_entityID, options) {
      assert.equal(options?.capsuleerRemoval, "combat", "backing removal carries its combat authority");
      const row = disk.get(options.capsuleerOutcomeID);
      assert.equal(row?.sourceEntityID, ship.itemID, "backing removal uses the durably fenced original intent");
      assert.equal(wrecks.get(row.evidence.wreckID)?.capsuleerOutcomeID, row.id);
      stored = false; return { success: true };
    },
    getNativeWreck: id => structuredClone(wrecks.get(id)),
    buildNativeWreckInventoryItem: id => ({ itemID: id, typeID: 2 }),
    listNativeWreckItemsForWreck: id => [...items.values()].filter(row => row.wreckID === id),
    // The wreck service now reads a mining recovery transfer and the mining cargo rows of the hull; this ship has none.
    getMiningCargoWreckTransfer: () => null,
    listNativeCargoForEntity: () => [],
  };
  const runtime = { normalizeSceneDescriptor: () => scene.sceneDescriptor, getSceneByDescriptor: () => scene,
    ensureScene: () => scene, removeDynamicEntity(_system, _id, options) {
      assert.equal(options?.capsuleerRemoval, "combat", "scene removal carries its combat authority");
      assert.equal(disk.get(options.capsuleerOutcomeID)?.sourceEntityID, ship.itemID,
        "scene removal uses the durably fenced original intent");
      if (failure === "remove" && !failed) { failed = true; return { success: false, errorMsg: "INJECTED_REMOVE_FAILURE" }; }
      live = false; return { success: true };
    },
    buildRuntimeSpaceEntityFromItemRecord: row => ({ ...row }) };
  const ports = {
    storage: { list: () => Object.fromEntries(rows), get: (_collection, id) => structuredClone(rows.get(id) || null),
      put(_collection, id, row) {
        rows.set(id, structuredClone(row));
        if (failure === "prepare-flush" && !failed) { failed = true; throw Error("INJECTED_PREPARE_FLUSH_FAILURE"); }
        disk.set(id, structuredClone(row));
        if (failure === "prepare-reply" && !failed) { failed = true; throw Error("INJECTED_PREPARE_REPLY_FAILURE"); }
        return structuredClone(row);
      } },
    describe: () => ({ pilotID: "pilot", issueToken: "fit", generation: 0, worldCreatedAtMs: 100 }),
    entitySnapshot: entity => entity, consume: () => { counts.consumes++; return true; },
  };
  let outcomes = createDestructionOutcomes(ports);
  const stubs = { worldData: { getSolarSystemByID: () => null }, miningCargoCommits: { reconcileActor: () => ({ success: true }) },
    numbers: { toFiniteNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback },
    logger: { warn: message => { throw Error(message); }, debug() {} }, runtime,
    spatialTrace: { recordWreckRecordCreated() {} },
    itemStore: { ITEM_FLAGS: { HANGAR: 4, CARGO_HOLD: 5 }, getItemMetadata: () => ({ volume: 1000 }) },
    itemCustody: {}, spaceDebrisState: { getSpaceDebrisLifetimeMs: () => 10000 },
    itemTypeRegistry: { resolveItemByTypeID: typeID => ({ typeID, name: "White Glaze" }) },
    liveFittingState: {}, npcData: {}, npcLoot: { rollNpcLootEntries: () => { counts.rolls++; return []; } },
    npcRegistry: { getControllerByEntityID: () => null, unregisterController() {} }, nativeNpcStore: store,
    wreckUtils: { resolveEntityWreckType: () => ({ typeID: 2, name: "Wreck" }), buildDunRotationFromDirection: () => [] },
    interactionScope: { canEntitiesInteractLocally: () => true, resolveEntityInteractionScope: () => ({ valid: true }), buildChildEntityScopeMetadata: () => ({}) },
    spaceLootEntitlement: { LOOT_RIGHTS_SNAPSHOT_VERSION: 1 }, npcEquipment: {}, // 261108.1: wreck loot security reads the owner character.
    npcDropIdentity: { resolveNpcDropIdentity: () => ({}) }, // 261223.2; only sentries ask here
    characterState: { getCharacterRecord: () => null },
    npcSentryPolicy: { isDestructibleNpcSentry: () => false }, dungeonUniverseSiteService: {},
    // b23 rat loot chance setting at its default: multiplier 1, chances unchanged.
    ratLootChance: { resolveRatLootChanceMultiplier: () => 1, scaleChance: chance => Number(chance) },
    nativeCommit: { createNativeDestructionCommit }, nativeOwners: { get: () => outcomes },
    nativeReplay: require("../src/_secondary/capsuleerRecovery/nativeReplay"),
    killProfile: require("../src/_secondary/killProfile"),
    clone: require("../src/common/clone"), // stock 261115.2: shared pure clone helper
    tableRepository: { createTableRepository: () => ({ setTransientPath() {}, flushTablesSync: () => ({ success: true }) }) },
    livingUniverseRuntime: { capsuleerOutcomes: outcomes, missions: { recordKnownSpaceIceDestruction: () => ({ success: true }) } },
  };
  const filename = repo + "/server/src/space/npc/nativeNpcWreckService.js";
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
  ports.commitRemoval = loaded.exports.commitCapsuleerDestruction;
  return { service: loaded.exports, ship, scene, wrecks, items, rows, spawned, counts,
    get outcomes() { return outcomes; },
    restart() { rows.clear(); for (const [id, row] of disk) rows.set(id, structuredClone(row));
      outcomes = createDestructionOutcomes(ports); projections.clear(); } };
}

for (const failure of ["none", "prepare-flush", "link"]) test("one cargo copy after destruction retry: " + failure, () => {
  const f = fixture(failure);
  const first = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
  let second;
  if (failure !== "none") {
    assert.equal(first.success, false, "the injected first operation failed before hull removal");
    assert.match(first.errorMsg, /CAPSULEER_DESTRUCTION_PREPARE/);
    second = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
    assert.equal(second.success, true, second.errorMsg);
  } else assert.equal(first.success, true, first.errorMsg);
  const total = [...f.items.values()].reduce((n, row) => n + row.quantity, 0);
  const evidence = { failure, first: first.success ? "success" : first.errorMsg, second: second?.success,
    wrecks: [...f.wrecks.values()].map(row => ({ wreckID: row.wreckID, transient: row.transient, outcomeID: row.capsuleerOutcomeID })),
    items: [...f.items.values()].map(row => ({ wreckID: row.wreckID, quantity: row.quantity, transient: row.transient })), total,
    outcome: [...f.rows.values()].map(row => ({ phase: row.phase, canonicalWreck: row.evidence.wreckID })), spawned: f.spawned };
  console.log(JSON.stringify(evidence));
  assert.equal(total, 125, "all wreck custody must contain exactly the original cargo once");
  assert.equal(f.wrecks.size, 1, "one original death must have one wreck");
  assert.equal(f.counts.allocations, 1); assert.equal(f.counts.rolls, 1);
  assert.equal(f.counts.fitReads, 1); assert.equal(f.counts.cargoReads, 1);
  assert.equal((second || first).data.wreck.wreckID, [...f.rows.values()][0].evidence.wreckID);
});

for (const failure of ["prepare-reply", "link", "remove"]) test(`restart resumes canonical native intent after ${failure}`, () => {
  const f = fixture(failure);
  const first = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
  assert.equal(first.success, false);
  const intent = [...f.rows.values()][0];
  assert.equal(intent.phase, "prepared");
  f.restart();
  const resumed = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
  assert.equal(resumed.success, true, resumed.errorMsg);
  assert.equal(resumed.data.wreck.wreckID, intent.evidence.wreckID);
  assert.equal(f.wrecks.size, 1); assert.equal(f.counts.allocations, 1); assert.equal(f.counts.rolls, 1);
  assert.equal([...f.items.values()].reduce((n, row) => n + row.quantity, 0), 125);
  f.outcomes.tick(100); f.restart(); f.outcomes.tick(100);
  assert.equal(f.counts.consumes, 1);
});

test("completed and looted native outcomes replay without restoring cargo or a removed wreck", () => {
  const f = fixture("none");
  const first = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
  assert.equal(first.success, true); f.outcomes.tick(100);
  const original = [...f.items.values()][0]; f.items.set(original.wreckItemID, { ...original, quantity: 25 });
  f.restart();
  for (let i = 0; i < 3; i++) {
    const result = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
    assert.equal(result.success, true, result.errorMsg); assert.equal(result.data.wreck.wreckID, first.data.wreck.wreckID);
    assert.equal(result.data.wreckItems.reduce((n, row) => n + row.quantity, 0), 25);
  }
  f.items.clear(); f.wrecks.clear();
  const gone = f.service.destroyNativeNpcEntityWithWreck(f.ship.systemID, f.ship, { scene: f.scene });
  assert.equal(gone.success, true); assert.equal(gone.data.wreck.wreckID, first.data.wreck.wreckID);
  assert.deepEqual(gone.data.wreckItems, []); assert.equal(f.wrecks.size, 0);
  assert.equal(f.counts.allocations, 1); assert.equal(f.counts.rolls, 1); assert.equal(f.counts.consumes, 1);
});
