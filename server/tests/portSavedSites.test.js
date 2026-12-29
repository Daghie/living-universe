"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test"), assert = require("node:assert/strict");

// Sites of a played 1.0.2 world on stock 261223.2: an open gas load and a recovered old wave.
const SYSTEM = 30_000_142;

// ---- F1: a wake never deletes a gas site whose load is not in a hold yet ----
test("a wake settles an open gas load first and keeps the site while that fails", t => {
  const runtime = require("../src/services/dungeon/dungeonRuntime");
  const state = require("../src/services/dungeon/dungeonRuntimeState");
  const gasSites = require("../src/_secondary/gasSites");
  const row = (instanceID, siteKey, spawnState) => ({ instanceID, siteKey, templateID: "old-gas", solarSystemID: SYSTEM,
    siteFamily: "gas", siteKind: "anomaly", siteOrigin: "sceneAnomaly", lifecycleState: "active",
    runtimeFlags: { universeSeeded: true, universePersistent: true }, metadata: { siteID: instanceID },
    position: { x: 0, y: 0, z: 0 }, timers: { createdAtMs: 1, expiresAtMs: 9e12 }, spawnState });
  const OPEN = 901, IDLE = 902;
  state.mutateState(table => {
    table.instancesByID[OPEN] = row(OPEN, "sceneanomalysite:open", { gasExtraction: { version: 1 } });
    table.instancesByID[IDLE] = row(IDLE, "sceneanomalysite:idle", {});
    return table;
  });
  assert.ok(state.getInstanceRef(OPEN)?.spawnState?.gasExtraction, "the fixture holds an open load");
  assert.ok(state.getInstanceRef(IDLE), "the fixture holds an idle site");
  let holdTakesIt = false;
  const asked = [];
  t.mock.method(gasSites, "settleBeforeRemoval", instance => {
    if (!instance?.spawnState?.gasExtraction) return true;
    asked.push(instance.instanceID);
    return holdTakesIt;
  });
  const wake = () => runtime.reconcileUniverseSeededInstances([], { systemIDs: [SYSTEM], nowMs: 1000 });
  wake();
  assert.ok(state.getInstanceRef(OPEN), "the site with the open load stays");
  assert.equal(state.getInstanceRef(IDLE) ?? null, null, "the same wake replaces a site without a load");
  assert.deepEqual(asked, [OPEN]);
  holdTakesIt = true;
  wake();
  assert.equal(state.getInstanceRef(OPEN) ?? null, null, "once the load is in the hold the site goes");
  assert.deepEqual(asked, [OPEN, OPEN], "asked once per wake");
});

// ---- F4: the ships of a recovered old wave are on disk before the wave counts as recovered ----
const TABLES = ["npcEntities", "npcRuntimeControllers", "npcModules", "npcCargo"];
const entries = ["a", "b"].map((key, index) => ({ key, typeID: 600 + index, profileID: `rat-${key}`, entityKind: "npc" }));
const plan = { key: "wave_01", trigger: "on_load", supported: true, waveIndex: 1, label: "Wave", spawnEntries: entries };
const legacyCombatRecovery = { survivors: entries.map((entry, index) => ({ originalEntityID: 980_050_000_001 + index, entry })) };

function wave(t, { flush, saved = [] }) {
  const log = [], ships = new Map(saved.map(record => [record.entityID, record]));
  const instance = { instanceID: 77, solarSystemID: SYSTEM, siteFamily: "combat", templateID: "wave", lifecycleState: "active",
    runtimeFlags: {}, spawnState: { encounterStatesByKey: { wave_01: { spawnedAtMs: 5,
      legacyCombatRecovery: { version: 1, status: "pending" } } } } };
  const template = { templateID: "wave", spawnFamilyKey: "combat_anomaly", populationHints: { encounters: [plan] } };
  const authority = require("../src/services/dungeon/dungeonAuthority"), runtime = require("../src/services/dungeon/dungeonRuntime");
  const store = require("../src/space/npc/nativeNpcStore"), native = require("../src/space/npc/nativeNpcService");
  const spawner = require("../src/space/npc/npcService"), gameStore = require("../src/gameStore");
  t.mock.method(authority, "getTemplateByID", () => template);
  t.mock.method(authority, "getTemplateByIDReadOnly", () => template);
  t.mock.method(runtime, "getInstance", () => instance);
  t.mock.method(runtime, "mergeSpawnState", (id, patch) => {
    const status = patch.encounterStatesByKey?.wave_01?.legacyCombatRecovery?.status;
    if (status === "complete") log.push("complete");
    instance.spawnState = { ...instance.spawnState, ...patch };
    return instance;
  });
  const spawned = record => ({ entity: { itemID: record.entityID, typeID: record.typeID, kind: "ship" } });
  t.mock.method(store, "listNativeEntitiesForSystem", () => [...ships.values()]);
  t.mock.method(store, "removeNativeEntityCascade", id => { ships.delete(id); return { success: true }; });
  t.mock.method(native, "dematerializeNativeController", () => ({ success: true }));
  t.mock.method(native, "materializeStoredNativeController", (scene, id) => ({ success: true, data: spawned(ships.get(id)) }));
  let nextID = 5000;
  t.mock.method(spawner, "spawnNpcBatchInSystem", (systemID, options) => {
    const entry = entries.find(candidate => candidate.profileID === options.profileQuery);
    const record = { entityID: ++nextID, typeID: entry.typeID, ...options.entityScopeMetadata };
    ships.set(record.entityID, record); log.push(`born:${entry.key}`);
    return { success: true, data: { spawned: [spawned(record)] } };
  });
  t.mock.method(gameStore, "flushTableSync", (table, options) => {
    log.push(`save:${table}`);
    assert.ok(options?.syncWaitMs > 0, "the wait on the game thread has a limit");
    return flush(table);
  });
  const scene = { systemID: SYSTEM, dynamicEntities: new Map(), sessions: new Map(), broadcastAddBalls() {}, getEntityByID: () => null };
  const site = { itemID: 4242, itemName: "Site", position: { x: 0, y: 0, z: 0 } };
  const run = () => require("../src/services/dungeon/dungeonUniverseSiteService")._testing
    .spawnEncounterPlan(scene, instance, site, plan, { nowMs: 1000, legacyCombatRecovery, broadcast: false });
  return { log, ships, instance, run };
}

test("the four NPC tables are saved after the ships are born and before the wave is marked recovered", t => {
  const { log, run } = wave(t, { flush: () => ({ success: true }) });
  assert.equal(run(), 2);
  assert.deepEqual(log, ["born:a", "born:b", ...TABLES.map(table => `save:${table}`), "complete"]);
});

test("a save that runs out of time takes the ships back and leaves the wave pending; the next try works", t => {
  let slow = true;
  const { log, ships, instance, run } = wave(t, { flush: () => slow ? { success: false, timedOut: true } : { success: true } });
  assert.equal(run(), 0);
  assert.equal(ships.size, 0, "no ship is left behind to be doubled");
  assert.ok(!log.includes("complete"));
  assert.equal(instance.spawnState.encounterStatesByKey.wave_01.legacyCombatRecovery.status, "pending");
  slow = false;
  assert.equal(run(), 2);
  assert.equal(ships.size, 2);
  assert.equal(log.at(-1), "complete");
});

test("after a kill between the two saves the stored ships are used, not made again", t => {
  const saved = entries.map((entry, index) => ({ entityID: 7001 + index, typeID: entry.typeID, dungeonSiteInstanceID: 77,
    dungeonSiteID: 4242, dungeonEncounterKey: "instance:77:wave_01", dungeonSiteContentKey: entry.key }));
  const { log, ships, run } = wave(t, { flush: () => ({ success: true }), saved });
  assert.equal(run(), 2);
  assert.ok(!log.some(line => line.startsWith("born:")));
  assert.deepEqual([...ships.keys()], [7001, 7002]);
  assert.equal(log.at(-1), "complete");
});
