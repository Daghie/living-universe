"use strict";
const isolation = require("./helpers/testEnv")({
  universeSiteCountDefault: 0,
  universeSiteCountsByFamily: { gas: 4, gas_nebula: 3, wormhole_gas: 2 },
});
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = !world.available && world.reason;
let initialized = false;
let authority, runtime, universe, siteService, state, store, worldData, catalog, gasSites;
let hosts;
function setup() {
  if (initialized) return;
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  const manager = require("../src/contentPacks/contentPackManager");
  manager.installContentPack(path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.1.json"), { engineVersion: "0.12.9" });
  authority = require("../src/services/dungeon/dungeonAuthority");
  runtime = require("../src/services/dungeon/dungeonRuntime");
  universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  state = require("../src/services/dungeon/dungeonRuntimeState");
  store = require("../src/gameStore");
  worldData = require("../src/space/worldData");
  catalog = require("../src/_secondary/gasSiteCatalog");
  gasSites = require("../src/_secondary/gasSites");
  hosts = [];
  for (const system of worldData.getSolarSystems()) {
    const plan = universe._testing.resolveSystemSitePlan(system.solarSystemID,
      { families: ["gas", "gas_nebula", "wormhole_gas"] });
    if (plan.length) hosts.push({ systemID: system.solarSystemID, plan: plan[0] });
  }
  initialized = true;
}
function highHost() { return hosts.find(row => row.plan.band === "highsec").systemID; }
function definition(atMs = 1000) {
  const result = universe.listDesiredUniverseDungeonSiteDefinitions([highHost()], atMs, { families: ["gas_nebula"] });
  assert.equal(result.definitions.length, 1);
  return result.definitions[0];
}
function fakeScene(instance, rocks = []) {
  const anchor = siteService.buildSiteEntity(instance);
  const entities = [anchor, ...rocks];
  return { systemID: instance.solarSystemID, staticEntities: entities,
    staticEntitiesByID: new Map(entities.map(entity => [entity.itemID, entity])), dynamicEntities: new Map(),
    getEntityByID: id => entities.find(entity => entity.itemID === id) || null };
}

test("real authority includes all known-space reservoirs, verifies names and compiles sparse single slots", { skip }, () => {
  setup();
  const nebula = authority.getSpawnProfile("gas_nebula");
  assert.equal(nebula.templateIDs.length, 74);
  assert.equal(nebula.selectionAuthority, "living_gas");
  // Reference tables from EveJS 0.12.9 no longer carry the generic `gas` family;
  // older tables do, and the gas policy disables it there.
  const legacyGas = authority.getSpawnProfile("gas");
  assert.ok(!legacyGas || legacyGas.enabled === false, "a generic gas quota is never an active family");
  assert.ok(hosts.length > 1500 && hosts.length <= 8490 / 4 + 4);
  assert.ok(hosts.every(row => row.plan.count === 1), "operator surplus counts cannot duplicate gas deposits");
  assert.ok(hosts.some(row => row.plan.band === "wormhole"));
  for (const row of catalog.SITE_ROWS) {
    const template = authority.getTemplateByID("client-dungeon:" + row.dungeonID);
    assert.equal(template.siteKind, "anomaly"); assert.equal(template.gasValueBand, row.valueBand);
    assert.equal(template.gasPolicyVersion, catalog.POLICY_VERSION);
    if (template.securityBands.includes("wormhole")) {
      const evaluation = universe._testing.evaluateTemplateSpawnPolicy(template, "gas_nebula", highHost(),
        template.gasValueBand, universe._testing.buildTemplatePolicyContext("gas_nebula", highHost(), template.gasValueBand));
      assert.equal(evaluation.allowed, true, "wormhole class restrictions do not exclude known-space reservoirs");
    }
  }
  const low = hosts.find(row => row.plan.band === "lowsec").systemID;
  let middle = 0;
  for (let generation = 0; generation < 1000; generation++) {
    const picked = universe._testing.pickUniverseTemplateDescriptorForSlotWithPolicy("gas_nebula", low, 0, generation, "lowsec", {});
    assert.ok(picked); const band = picked.descriptor.gasValueBand;
    assert.ok(band === "lowsec" || band === "nullsec");
    if (band === "nullsec") middle += 1;
  }
  assert.ok(middle >= 240 && middle <= 360, `middle-value pool ${middle}/1000`);
});

test("scanner lists gas without probes; clearing defenders preserves gas; finite depletion starts the saved 24h wait", { skip }, () => {
  setup();
  const site = runtime.createInstance({ ...definition(), lifecycleState: "active", nowMs: 1000 });
  try {
    assert.equal(universe.buildUniverseSpawnCountMap("gas_nebula", { systemIDs: [site.solarSystemID] })
      .get(site.solarSystemID), 1, "occupied slots remain visible in the client count projection");
    const anchor = siteService.buildSiteEntity(site);
    const hints = site.spawnState.populationHints || authority.getTemplateByID(site.templateID).populationHints;
    const rocks = siteService._testing.buildMiningRockEntities(site, anchor, hints);
    const scene = fakeScene(site, rocks);
    const anomalies = require("../src/services/exploration/signatures/providers/sceneAnomalySiteProvider");
    const signatures = require("../src/services/exploration/signatures/providers/sceneSignatureSiteProvider");
    assert.equal(anomalies.listAnomalySites(site.solarSystemID, { scene }).length, 1);
    assert.equal(signatures.listSignatureSites(site.solarSystemID, { scene }).length, 0);
    assert.equal(siteService._testing.maybeCompleteClearedEncounterSite(site,
      { encounters: [{ key: "defenders" }] }, { nowMs: 1100 }), false);
    const clouds = gasSites.findGasSites(site.solarSystemID)[0].clouds;
    assert.equal(rocks.length, clouds.length);
    assert.equal(rocks.reduce((sum, rock) => sum + rock.miningRemainingQuantity, 0),
      clouds.reduce((sum, cloud) => sum + cloud.originalQuantity, 0));
    assert.equal(siteService._testing.maybeCompleteMinedOutSite(fakeScene(site), site, hints, { nowMs: 1100 }), false);
    const zero = Object.fromEntries(clouds.map(cloud => [cloud.cloudID, 0]));
    runtime.mergeSpawnState(site.instanceID, { miningRockRemainingByID: zero }, { durable: true, nowMs: 1100 });
    const depleted = runtime.getInstance(site.instanceID);
    assert.equal(siteService._testing.buildMiningRockEntities(depleted, anchor, hints).length, 0);
    assert.equal(siteService._testing.maybeCompleteMinedOutSite(fakeScene(depleted), depleted, hints, { nowMs: 1200 }), true);
    assert.equal(catalog.respawnAt(runtime.getPersistedInstance(site.instanceID)), 1200 + catalog.DAY_MS);
    assert.equal(universe.buildUniverseSpawnCountMap("gas_nebula", { systemIDs: [site.solarSystemID] })
      .get(site.solarSystemID), 0, "depleted slots are not advertised as active");
    assert.equal(universe.advanceUniversePersistentSites({ nowMs: 1200 + catalog.DAY_MS - 1,
      systemIDs: [site.solarSystemID] }).rotatedCount, 0);
  } finally { runtime.purgeInstances([site.instanceID]); }
});

test("signature upgrade keeps authored and legacy cloud identity/remainders, progress and wrong-band lifetime", { skip }, () => {
  setup();
  const def = definition();
  delete def.metadata.gasPolicyVersion;
  def.siteKind = "signature"; def.entryObjectTypeID = 28354;
  def.siteKey = `scenesignaturesite:${def.solarSystemID}:${def.metadata.siteID}`;
  def.metadata.providerID = "sceneSignatureSite";
  const old = runtime.createInstance({ ...def, lifecycleState: "active", nowMs: 1000 });
  try {
    const resources = require("../src/services/mining/miningResourceSiteService");
    const legacy = resources.snapshotLegacyGasMembers(old);
    assert.ok(legacy.length >= 14);
    const cloud = legacy[0];
    assert.equal(store.write("miningRuntimeState", `/systems/${old.solarSystemID}/entities/${cloud.entityID}`,
      { ...cloud, siteInstanceID: old.instanceID, remainingQuantity: 7 }).success, true);
    const hints = old.spawnState.populationHints || authority.getTemplateByID(old.templateID).populationHints;
    const authored = siteService.listGasCloudDescriptors(old, hints)[0];
    runtime.mergeSpawnState(old.instanceID, { miningRockRemainingByID: { [authored.cloudID]: 9 },
      encounterStatesByKey: { saved: { spawnedAtMs: 10, completedAtMs: 11, remainingEntityIDs: [] } } }, { durable: true });
    const before = runtime.getInstance(old.instanceID);
    runtime.reconcileUniverseSeededInstances([], { systemIDs: [old.solarSystemID], nowMs: 1500 });
    const migrated = runtime.getPersistedInstance(old.instanceID);
    assert.equal(migrated.siteKind, "anomaly"); assert.equal(migrated.metadata.gasLegacy, true);
    assert.deepEqual(migrated.timers, before.timers);
    assert.deepEqual(migrated.spawnState.encounterStatesByKey, before.spawnState.encounterStatesByKey);
    assert.equal(migrated.spawnState.gasLegacyMembers[0].remainingQuantity, 7);
    const descriptors = siteService.listGasCloudDescriptors(migrated, hints);
    assert.equal(descriptors.find(row => row.cloudID === cloud.entityID).remainingQuantity, 7);
    assert.equal(descriptors.find(row => row.cloudID === authored.cloudID).remainingQuantity, 9);
    assert.equal(new Set(descriptors.map(row => row.cloudID)).size, descriptors.length);
    const entities = siteService._testing.buildMiningRockEntities(migrated, siteService.buildSiteEntity(migrated), hints);
    assert.equal(entities.find(row => row.itemID === cloud.entityID).miningRemainingQuantity, 7);
    runtime.reconcileUniverseSeededInstances([], { systemIDs: [old.solarSystemID], nowMs: 2000 });
    assert.deepEqual(runtime.getInstance(old.instanceID).spawnState.gasLegacyMembers, migrated.spawnState.gasLegacyMembers);
    assert.equal(runtime.listInstancesBySystem(old.solarSystemID).length, 1);
    assert.equal(universe.listDesiredUniverseDungeonSiteDefinitions([old.solarSystemID], 2000,
      { families: ["gas_nebula"] }).definitions.length, 0, "legacy deposits block replacement quotas until drained");
    const authoredIDs = descriptors.filter(row => !migrated.spawnState.gasLegacyMembers
      .some(member => member.entityID === row.cloudID)).map(row => row.cloudID);
    runtime.mergeSpawnState(old.instanceID, {
      miningRockRemainingByID: Object.fromEntries(authoredIDs.map(id => [id, 0])),
      gasLegacyMembers: migrated.spawnState.gasLegacyMembers.map(member => ({ ...member, remainingQuantity: 0 })),
    }, { durable: true });
    const drained = runtime.getInstance(old.instanceID);
    assert.equal(siteService._testing.maybeCompleteMinedOutSite(fakeScene(drained), drained, hints, { nowMs: 2500 }), true,
      "frozen zero legacy quantities count as persisted depletion on an unloaded grid");
  } finally { runtime.purgeInstances([old.instanceID]); }
});

test("R1-a: a held/failed sync flush does not throw or block the gas rotation; one successor, replay does nothing", { skip }, () => {
  setup();
  const site = runtime.createInstance({ ...definition(), lifecycleState: "active", nowMs: 1000 });
  try {
    runtime.setLifecycleState(site.instanceID, "completed", { nowMs: 1200, completedAtMs: 1200,
      lifecycleReason: "depleted", durable: true });
    const due = 1200 + catalog.DAY_MS;
    const next = universe._testing.buildRotationDefinitionFromInstance(runtime.getInstance(site.instanceID), due);
    assert.ok(next);
    const action = { instanceID: site.instanceID, nextDefinition: next };
    const original = store.flushTableSync;
    let syncFlushes = 0;
    // A held/busy table answers exactly like this; the row proves the transition never asks.
    store.flushTableSync = (table, ...rest) => {
      if (table !== "dungeonRuntimeState") return original(table, ...rest);
      syncFlushes += 1;
      return { success: false, errorMsg: "INJECTED_GAS_SYNC_FLUSH_FAILURE" };
    };
    let summary;
    try { summary = runtime.applyGasSiteTransitions([action], due); }
    finally { store.flushTableSync = original; }
    assert.equal(summary.rotatedCount, 1, "the transition is returned, not thrown (RED on a63e325bf)");
    assert.equal(syncFlushes, 0, "no synchronous flush on the gas transition path");
    // Predecessor pin (kept from the durable-commit row): the transition is not durable by
    // itself, so the durable row is still the predecessor until the async flush lands.
    assert.equal(runtime.getPersistedInstance(site.instanceID).instanceID, site.instanceID,
      "the durable row is still the predecessor, not the successor");
    const gasRows = runtime.listInstancesByFamily("gas");
    assert.equal(gasRows.length, 1, "the predecessor was replaced: exactly one row");
    const siteKeys = gasRows.map(row => row.siteKey);
    assert.equal(new Set(siteKeys).size, siteKeys.length, `no duplicate siteKey (${JSON.stringify(siteKeys)})`);
    assert.notEqual(gasRows[0].solarSystemID, site.solarSystemID, "the successor is the new rotation");
    assert.equal(runtime.applyGasSiteTransitions([action], due).rotatedCount, 0,
      "replaying the old instance ID does nothing");
    assert.equal(runtime.listInstancesByFamily("gas").length, 1, "replay creates no second successor");
  } finally { runtime.purgeInstances(runtime.listInstancesByFamily("gas").map(row => row.instanceID)); }
});

// Safety pin, not a RED row: on a63e325bf this pass already called flushOwnerState (its async
// flush handoff predates the non-durable commit), so the row passes on both builds. It guards
// the handoff from being dropped; the RED half of Item 4 P1 is R1-a/R1-b in gasSites.test.js.
test("R1-a2: the scheduler pass that expires gas queues the dungeon table's async flush in the same pass", { skip }, async () => {
  setup();
  const { createGlobalSiteSchedulerRuntime } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
  const gasSite = runtime.createInstance({ ...definition(), lifecycleState: "active", nowMs: 1000 });
  const gasExpiry = runtime.getInstance(gasSite.instanceID).timers.expiresAtMs;
  assert.ok(gasExpiry > 1000);
  const scheduled = [];
  const scheduler = { schedule: async job => { scheduled.push(job); return job; }, cancel: async () => true, list: async () => [] };
  const flushCalls = [];
  // flushOwnerState is the scheduler's own handoff: the only place the now non-durable gas row is queued.
  const owner = createGlobalSiteSchedulerRuntime({ database: { flushTableAsync: table => flushCalls.push(table) } });
  owner.bindDurableScheduler(scheduler);
  try {
    const job = owner.buildDurableGlobalSiteLifecycleJob(gasExpiry);
    assert.equal(job.payload.instanceID, gasSite.instanceID);
    const outcome = await owner.handleDurableGlobalSiteLifecycle(job, { nowMs: gasExpiry });
    assert.equal(outcome.stale, false);
    assert.equal(outcome.expired, 1, "the pass returns the transition (safety pin, green on both builds)");
    assert.ok(flushCalls.includes("dungeonRuntimeState"),
      `the same pass queues the dungeon table's async flush (${JSON.stringify(flushCalls)})`);
    assert.equal(runtime.getInstance(gasSite.instanceID).lifecycleState, "despawned");
  } finally {
    owner.unbindDurableScheduler(scheduler);
    runtime.purgeInstances(runtime.listInstancesByFamily("gas").map(row => row.instanceID));
  }
});

test("an expired ambient gas site keeps its 24h respawn and does not freeze the one global site timer", { skip }, async () => {
  setup();
  const { createGlobalSiteSchedulerRuntime } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
  const gas = runtime.createInstance({ ...definition(), lifecycleState: "active", nowMs: 1000 });
  const otherHost = hosts.find(row => row.systemID !== gas.solarSystemID && row.plan.band === "highsec").systemID;
  const otherDef = universe.listDesiredUniverseDungeonSiteDefinitions([otherHost], 1000,
    { families: ["gas_nebula"] }).definitions[0];
  const gasExpiry = runtime.getInstance(gas.instanceID).timers.expiresAtMs;
  assert.ok(gasExpiry > 1000);
  // A plain (non-gas) universe site in another system that expires after the gas site.
  const other = runtime.createInstance({ ...otherDef, siteFamily: "combat",
    siteKey: `${otherDef.siteKey}:combat-regression`,
    metadata: { ...otherDef.metadata, spawnFamilyKey: "combat" },
    lifecycleState: "active", nowMs: 1000 });
  runtime.setLifecycleState(other.instanceID, "active", { nowMs: 1000, expiresAtMs: gasExpiry + 1000, durable: true });
  const ids = [gas.instanceID, other.instanceID];
  const scheduled = [];
  const cancelled = [];
  let listed = [];
  const scheduler = { schedule: async job => { scheduled.push(job); return job; },
    cancel: async jobID => { cancelled.push(jobID); return true; }, list: async () => listed };
  const owner = createGlobalSiteSchedulerRuntime({ database: { flushTableAsync() {} } });
  owner.bindDurableScheduler(scheduler);
  try {
    // The gas site runs out the way the live lifecycle expires it (despawned, despawnAtMs = now).
    universe.advanceUniversePersistentSites({ nowMs: gasExpiry, systemIDs: [gas.solarSystemID] });
    const expired = runtime.getInstance(gas.instanceID);
    assert.equal(expired.lifecycleState, "despawned");
    const due = catalog.respawnAt(expired);
    assert.equal(due, gasExpiry + catalog.DAY_MS);
    // (b) Its boundary is the 24h gas respawn, not an immediate rotation.
    assert.deepEqual(universe.getUniversePersistentLifecycleBoundariesBySystem(gasExpiry + 2000,
      { systemIDs: [gas.solarSystemID] }).map(row => [row.instanceID, row.phase, row.boundaryAtMs]),
    [[gas.instanceID, "gas-respawn", due]]);
    // A world whose old build dead-lettered the bad rotation job heals at the next boot reconcile.
    const deadJobID = `global-site:${gas.instanceID}:rotation:${gasExpiry}:advance`;
    listed = [{ jobID: deadJobID, type: owner.DURABLE_LIFECYCLE_JOB_TYPE, state: "dead-letter", attempt: 25 }];
    await owner.reconcileDurableGlobalSites({ nowMs: gasExpiry + 2000 });
    listed = [];
    assert.ok(cancelled.includes(deadJobID), "the dead-lettered rotation job is cancelled");
    assert.equal(scheduled.at(-1).payload.instanceID, other.instanceID, "the timer re-arms on the next due site");
    // (a)+(c) The one universe timer names the other site, settles it, and moves on.
    const nowMs = gasExpiry + 2000;
    let job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    assert.equal(job.payload.instanceID, other.instanceID);
    assert.equal(job.payload.phase, "expiry");
    await owner.handleDurableGlobalSiteLifecycle(job, { nowMs });
    job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    if (job && job.payload.instanceID === other.instanceID) {
      assert.equal(job.payload.phase, "rotation");
      await owner.handleDurableGlobalSiteLifecycle(job, { nowMs });
      job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    }
    const left = runtime.getInstance(other.instanceID);
    assert.ok(!left || !["despawned", "completed", "failed"].includes(left.lifecycleState),
      "the other site expired and rotated instead of waiting behind the gas site");
    assert.ok(!job || job.payload.boundaryAtMs > nowMs, "nothing is left due: the timer is settled");
    runtime.purgeInstances(runtime.listInstancesByFamily("combat").map(row => row.instanceID));
    // (b) The gas site keeps waiting until its 24h respawn, then the same timer replaces it.
    const early = owner.buildDurableGlobalSiteLifecycleJob(due - 1);
    assert.equal(early.payload.instanceID, gas.instanceID);
    assert.equal(early.payload.boundaryAtMs, due);
    assert.equal(universe.advanceUniversePersistentSites({ nowMs: due - 1,
      systemIDs: [gas.solarSystemID] }).rotatedCount, 0);
    assert.equal(runtime.getInstance(gas.instanceID).lifecycleState, "despawned");
    const outcome = await owner.handleDurableGlobalSiteLifecycle(owner.buildDurableGlobalSiteLifecycleJob(due),
      { nowMs: due });
    assert.equal(outcome.stale, false);
    assert.equal(runtime.getInstance(gas.instanceID), null, "the expired gas site was replaced after 24h");
  } finally {
    owner.unbindDurableScheduler(scheduler);
    runtime.purgeInstances([...new Set([...ids.filter(id => runtime.getInstance(id)), ...["gas", "combat"]
      .flatMap(family => runtime.listInstancesByFamily(family).map(row => row.instanceID))])]);
  }
});

test("fresh process recovery credits real ship inventory once; cooldown survives restart and replacement rotates exactly once", { skip }, async () => {
  setup();
  const site = runtime.createInstance({ ...definition(), lifecycleState: "active", nowMs: 1000 });
  const items = require("../src/services/inventory/itemStore");
  const registry = require("../src/services/chat/shipTypeRegistry");
  const ownerID = 90000999;
  const resolution = registry.resolveShipByName("Venture");
  assert.equal(resolution.success, true, JSON.stringify(resolution));
  const venture = resolution.match;
  assert.equal(venture.categoryID, 6);
  assert.equal(store.write("characters", `/${ownerID}`,
    { characterID: ownerID, characterName: "Gas site scratch pilot" }).success, true);
  const shipGrant = items.grantItemsToCharacterLocation(ownerID, 60003760, 4,
    [{ itemType: venture.typeID, quantity: 1, options: { singleton: 1 } }]);
  assert.equal(shipGrant.success, true);
  const shipID = shipGrant.data.items[0].itemID;
  const cloud = gasSites.findGasSites(site.solarSystemID)[0].clouds[0];
  const result = gasSites.transfer({ instanceID: site.instanceID, cloudID: cloud.cloudID,
    before: cloud.remainingQuantity, debit: 1, quantity: 1, typeID: cloud.typeID,
    ownerID, shipID, flagID: 5, nowMs: 1100 });
  assert.equal(result.success, true);
  const pending = { sequence: 2, receiptKey: `gas:${site.instanceID}:2`, cloudID: String(cloud.cloudID),
    typeID: cloud.typeID, quantity: 2, ownerID, shipID, flagID: 5,
    before: cloud.remainingQuantity - 1, after: cloud.remainingQuantity - 3, atMs: 1200 };
  runtime.mergeSpawnState(site.instanceID, { gasExtraction: pending }, { nowMs: 1200, durable: true });
  assert.equal(items.grantItemToOwnerLocationIdempotent(ownerID, shipID, 5, cloud.typeID, 2,
    { receiptKey: pending.receiptKey, requireDurable: true }).durable, true);
  runtime.setLifecycleState(site.instanceID, "completed", { nowMs: 1300, completedAtMs: 1300,
    lifecycleReason: "depleted", expiresAtMs: 1400, durable: true });
  const due = 1300 + catalog.DAY_MS;
  // Let import-time recovery finish while this process still owns the store.
  await new Promise(resolve => setImmediate(resolve));
  await require("../src/services/killmail/killmailPostCommitPipeline").shutdown();
  assert.equal(store.flushAllSync().success, true);
  await store._shutdownPersistenceWorkerForTests();
  store._closeSqliteForTests();
  function restart(atMs) {
    const out = execFileSync(process.execPath, ["--max-old-space-size=1024",
      path.join(__dirname, "fixtures/gasSiteRestart.cjs"), String(site.instanceID), String(atMs), String(shipID), String(cloud.typeID)],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, env: { ...process.env } });
    assert.doesNotMatch(out, /\bERROR\b/, "fresh-process fixture logs no owner/worker errors");
    const result = out.split("\n").find(line => line.startsWith("GAS_RESTART_RESULT="));
    assert.ok(result, out); return JSON.parse(result.slice("GAS_RESTART_RESULT=".length));
  }
  const early = restart(due - 1);
  assert.equal(early.cargo, 3);
  assert.equal(early.settled.spawnState.gasExtraction, null);
  assert.equal(early.settled.spawnState.miningRockRemainingByID[String(cloud.cloudID)], cloud.remainingQuantity - 3);
  assert.equal(early.outcome.rotatedCount, 0); assert.equal(early.sites.length, 1);
  // A long offline interval creates one current generation, with lifetime starting now.
  const offlineNow = due + 365 * catalog.DAY_MS;
  const rotated = restart(offlineNow);
  assert.equal(rotated.outcome.rotatedCount, 1); assert.equal(rotated.sites.length, 1);
  assert.notEqual(rotated.sites[0].solarSystemID, site.solarSystemID);
  assert.equal(require("../src/space/securityBands").classifySystem(
    worldData.getSolarSystemByID(rotated.sites[0].solarSystemID)), "highsec");
  assert.equal(rotated.sites[0].timers.createdAtMs, offlineNow);
  assert.equal(rotated.sites[0].metadata.rotationIndex, 1);
  assert.equal(rotated.cargo, 3);
  assert.equal(rotated.receiptPresent, false, "completed source receipt retired before deletion");
  const replay = restart(offlineNow);
  assert.equal(replay.outcome.rotatedCount, 0); assert.equal(replay.sites.length, 1);
  assert.equal(replay.sites[0].instanceID, rotated.sites[0].instanceID);
  assert.equal(replay.cargo, 3);
});
