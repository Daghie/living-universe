"use strict";

const fixture = require("./helpers/testEnv")({ universeSiteCountDefault: 0 });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const references = require("./helpers/referenceData").linkWorldData();

test("Hideaway records each authored spawn entry on its actual NPC and encounter membership", async (t) => {
  if (!references.available) return t.skip(references.reason);

  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(fixture.storeRoot, "combat-packs");
  const packs = require("../src/contentPacks/contentPackManager");
  packs.installContentPack(path.join(__dirname, "../../content-packs/evejs-combat-anomalies-1.5.2.json"));
  packs.clearContentPackSnapshotForTests();

  const store = require("../src/gameStore");
  t.after(async () => {
    const stopped = await store.shutdown("dungeon-spawn-identity-test");
    assert.equal(stopped.success, true, JSON.stringify(stopped));
  });
  const runtime = require("../src/space/runtime");
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const authority = require("../src/services/dungeon/dungeonAuthority");
  const sites = require("../src/services/dungeon/dungeonUniverseSiteService");
  const native = require("../src/space/npc/npcService");
  const systemID = 30000142;
  const template = authority.getTemplateByID("client-dungeon:3433");
  const initial = template.populationHints.encounters.find(plan => plan.key === "initial");
  const expectedKeys = initial.spawnEntries.map(entry => entry.key).sort();
  assert.equal(new Set(expectedKeys).size, 9);

  const instance = dungeon.createInstance({
    templateID: template.templateID,
    solarSystemID: systemID,
    lifecycleState: "active",
    runtimeFlags: { universeSeeded: true },
    metadata: { siteID: 991800000716 },
    position: { x: 100000000, y: 0, z: 0 },
  });
  const scene = runtime.ensureScene(systemID);
  const materialized = sites.ensureSiteContentsMaterialized(scene, { instanceID: instance.instanceID }, { spawnEncounters: true });
  assert.equal(materialized.success, true, JSON.stringify(materialized));

  function readMembership() {
    return dungeon.getInstanceReadOnly(instance.instanceID).spawnState.encounterStatesByKey.initial;
  }
  const birth = readMembership();
  assert.equal(birth.spawnedEntityIDs.length, 9);
  const bodies = birth.spawnedEntityIDs.map(entityID => {
    const entity = scene.getEntityByID(entityID);
    assert.ok(entity && native.getControllerByEntityID(entityID), `actual Native NPC ${entityID}`);
    assert.equal(entity.dungeonSiteInstanceID, instance.instanceID);
    return entity;
  });
  assert.deepEqual(bodies.map(entity => entity.dungeonSpawnEntryKey).sort(), expectedKeys);
  for (const entity of bodies) {
    const identity = birth.spawnedIdentitiesByEntityID[entity.itemID];
    assert.equal(identity.spawnEntryKey, entity.dungeonSpawnEntryKey);
    assert.equal(identity.contentKey, null);
    assert.equal(entity.dungeonObjectiveTargetKey, undefined);
  }
  const [sentry] = birth.nonBlockingEntityIDs;
  assert.equal(birth.nonBlockingEntityIDs.length, 1);
  assert.equal(birth.spawnedIdentitiesByEntityID[sentry].spawnEntryKey, "client-sentry:930902");
  assert.equal(birth.remainingEntityIDs.length, 8);
  assert.equal(sites.combatEncountersCleared(instance.instanceID), false);

  const repeated = sites.ensureSiteContentsMaterialized(scene, { instanceID: instance.instanceID }, {
    spawnEncounters: true,
    retainCorpCombatRoster: true,
  });
  assert.equal(dungeon.getInstanceReadOnly(instance.instanceID).spawnState.corpCombatRoster, undefined);
  assert.equal(repeated.success, true, JSON.stringify(repeated));
  const after = readMembership();
  assert.deepEqual(after.spawnedIdentitiesByEntityID, birth.spawnedIdentitiesByEntityID);
  assert.deepEqual(after.spawnedEntityIDs, birth.spawnedEntityIDs);

  const flushed = store.flushTablesSync(["dungeonRuntimeState"]);
  assert.equal(flushed.success, true, JSON.stringify(flushed));
  const saved = dungeon.getPersistedInstance(instance.instanceID);
  assert.deepEqual(saved.spawnState.encounterStatesByKey.initial.spawnedIdentitiesByEntityID,
    birth.spawnedIdentitiesByEntityID);

  const scope = { instanceID: instance.instanceID, siteID: 991800000716, systemID };
  assert.equal(sites.hasUnobservedOrdinaryPublishedWave(scope), true);
  assert.equal(sites.hasUnobservedOrdinaryPublishedWave({ ...scope, siteID: 991800000717 }), false);
  const observer = Symbol("ordinary-wave observer");
  scene.sessions.set(observer, {});
  try {
    assert.equal(sites.hasUnobservedOrdinaryPublishedWave(scope), false);
  } finally {
    scene.sessions.delete(observer);
  }

  const uncertain = t.mock.method(dungeon, "getPersistedInstance", () => ({
    ...saved,
    spawnState: {
      ...saved.spawnState,
      encounterStatesByKey: {
        ...saved.spawnState.encounterStatesByKey,
        initial: { ...saved.spawnState.encounterStatesByKey.initial, spawnedIdentitiesByEntityID: {} },
      },
    },
  }));
  try {
    assert.equal(sites.hasUnobservedOrdinaryPublishedWave(scope), false);
  } finally {
    uncertain.mock.restore();
  }

  await t.test("a fresh Corp fight saves its exact enemy roster, damage and deaths", (trackedTest) => {
    const tracked = dungeon.createInstance({
      templateID: template.templateID,
      solarSystemID: systemID,
      lifecycleState: "active",
      runtimeFlags: { universeSeeded: true },
      metadata: { siteID: 991800000717 },
      position: { x: 200000000, y: 0, z: 0 },
    });
    const trackedScope = { instanceID: tracked.instanceID, siteID: 991800000717, systemID };
    assert.equal(sites.hasUnobservedOrdinaryPublishedWave(trackedScope), false);
    const result = sites.ensureSiteContentsMaterialized(scene, { instanceID: tracked.instanceID }, {
      spawnEncounters: true,
      retainCorpCombatRoster: true,
    });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(sites.hasUnobservedOrdinaryPublishedWave(trackedScope), false);
    const persisted = () => dungeon.getPersistedInstance(tracked.instanceID).spawnState;
    const roster = persisted().corpCombatRoster;
    const authoredEntries = template.populationHints.encounters.flatMap(plan => plan.spawnEntries);
    assert.deepEqual(roster.actors.map(actor => actor.key), authoredEntries.map(entry => entry.key));
    assert.deepEqual(roster.actors.filter(actor => actor.planKey === "initial").map(actor => actor.key).sort(), expectedKeys);
    const membership = persisted().encounterStatesByKey.initial;
    assert.equal(membership.remainingEntityIDs.length, 8);
    assert.equal(membership.nonBlockingEntityIDs.length, 1);

    const actualFlush = store.flushTablesSync;
    const flush = trackedTest.mock.method(store, "flushTablesSync", function (...args) {
      return actualFlush.apply(this, args);
    });
    for (let pass = 0; pass < 2; pass += 1) {
      sites.tickSceneSiteBehaviors(scene, { nowMs: scene.getCurrentSimTimeMs() });
    }
    const checkpoints = flush.mock.calls.filter(call => call.arguments[0]?.includes("npcEntities"));
    flush.mock.restore();
    assert.equal(checkpoints.length, 2, "checkpoint the whole tracked roster once per site pass");

    const [destroyed, survivor] = membership.remainingEntityIDs.map(id => scene.getEntityByID(id));
    const { applyWeaponDamageToTarget } = require("../src/space/runtime/targetDamageApplication");
    const shieldBefore = survivor.conditionState.shieldCharge;
    const nowMs = scene.getCurrentSimTimeMs();
    const hit = applyWeaponDamageToTarget(scene, null, survivor, { kinetic: 61 }, nowMs);
    assert.equal(hit.damageResult?.success, true);
    assert.ok(survivor.conditionState.shieldCharge < shieldBefore);
    const nativeRow = store.readPersisted("npcEntities", `/entities/${survivor.itemID}`);
    assert.equal(nativeRow.success, true, JSON.stringify(nativeRow));
    assert.equal(nativeRow.data.transient, false);
    assert.deepEqual(nativeRow.data.conditionState, survivor.conditionState);

    const death = applyWeaponDamageToTarget(scene, null, destroyed, { kinetic: 100000 }, nowMs);
    assert.equal(death.destroyResult?.success, true);
    assert.equal(scene.getEntityByID(destroyed.itemID), null);
    assert.equal(persisted().requiredActorRetirements[destroyed.dungeonSpawnEntryKey].entityID, destroyed.itemID);
    const revisited = sites.ensureSiteContentsMaterialized(scene, { instanceID: tracked.instanceID }, { spawnEncounters: true });
    assert.equal(revisited.success, true);
    assert.equal(scene.getEntityByID(destroyed.itemID), null);
    assert.deepEqual(scene.getEntityByID(survivor.itemID).conditionState, nativeRow.data.conditionState);
  });
});
