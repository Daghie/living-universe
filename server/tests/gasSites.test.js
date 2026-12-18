"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const catalog = require("../src/_secondary/gasSiteCatalog");
const real = require("./helpers/realDungeonBase");
const { createPlacement } = require("../src/_secondary/gasSitePlacement");
const { createExtraction } = require("../src/_secondary/gasSiteExtraction");
const { createLifecycle, BATCH_LIMIT } = require("../src/_secondary/gasSiteLifecycle");
const { applyTransitions } = require("../src/_secondary/gasSiteTransitions");
const { migrate } = require("../src/_secondary/gasSiteMigration");
const { createGasSites } = require("../src/_secondary/gasSites");
const clone = value => structuredClone(value);
const gas = (id = 1, systemID = 1, state = "active") => ({ instanceID: id,
  solarSystemID: systemID, siteFamily: "gas", siteKind: "anomaly", templateID: "t",
  siteKey: `sceneanomalysite:${systemID}:${id}`, lifecycleState: state,
  runtimeFlags: { universeSeeded: true, universePersistent: true },
  metadata: { siteID: id }, spawnState: {}, position: { x: 1, y: 2, z: 3 },
  timers: { createdAtMs: 100, expiresAtMs: 200, completedAtMs: state === "completed" ? 200 : null } });
const now = 200 + catalog.DAY_MS;

// Stock 261126.2 gas rows are bindings: rocks and layout come from the generated resources at merge
// time, which is the shape applyGasSitePolicy sees in the runtime.
function payload() {
  const { pack, templates } = real.mergedPack("evejs-gas-sites-1.2.1.json");
  return { templatesByID: structuredClone(templates),
    spawnProfiles: { families: { gas: { enabled: true }, ...structuredClone(pack.payload.dungeon.spawnProfilesByFamily) } } };
}
function resolver(name) {
  return name === catalog.ANOMALY.name ? catalog.ANOMALY : catalog.GAS_ITEMS.find(gas => gas.name === name);
}

test("G1/G6: all 74 finite templates follow total value; event gases never enter the catalog", { skip: real.skipReason() }, () => {
  const source = payload();
  const defenders = Object.fromEntries(Object.entries(source.templatesByID).map(([id, row]) =>
    [id, clone({ encounters: row.populationHints.encounters, encounter: row.populationHints.encounter })]));
  const reads = new Map();
  catalog.applyGasSitePolicy(source, name => { reads.set(name, (reads.get(name) || 0) + 1); return resolver(name); });
  assert.deepEqual(source.gasPolicy.errors, []);
  assert.equal(source.gasPolicy.templateCount, 74);
  const counts = { highsec: 0, nullsec: 0, lowsec: 0 };
  for (const row of Object.values(source.templatesByID)) {
    assert.equal(row.siteKind, "anomaly");
    assert.equal(row.entryObjectTypeID, 28356);
    assert.equal(row.populationHints.siteKind, "anomaly");
    const value = row.populationHints.miningRocks.reduce((sum, cloud) =>
      sum + cloud.quantity * (cloud.count || 1) * resolver(catalog.BY_TYPE.get(cloud.typeID).name).averagePrice, 0);
    assert.ok(Math.abs(row.gasFiniteValue - value) < 0.01);
    const expected = value <= 150e6 ? "highsec" : value <= 650e6 ? "nullsec" : "lowsec";
    assert.equal(row.gasValueBand, expected);
    counts[expected] += 1;
    assert.deepEqual({ encounters: row.populationHints.encounters, encounter: row.populationHints.encounter }, defenders[row.templateID]);
    if (row.gasValueBand === "nullsec") assert.ok(row.securityBands.includes("lowsec"));
  }
  assert.deepEqual(counts, { highsec: 28, nullsec: 37, lowsec: 9 });
  assert.ok([...reads.values()].every(count => count === 1), "name resolution is once per reference item");
  assert.equal(source.spawnProfiles.families.gas.enabled, false);
  assert.equal(catalog.isAmbientGas({ ...gas(), metadata: { spawnFamilyKey: "event_gas" } }), false);
  assert.equal(source.spawnProfiles.families.gas_nebula.templateIDs.length, 74);
  assert.equal(source.spawnProfiles.families.wormhole_gas.templateIDs.length, 9);
  for (const name of ["Chartreuse Cytoserocin", "Gamboge Cytoserocin", "Hiemal Vapor"])
    assert.equal(catalog.GAS_ITEMS.some(row => row.name === name), false);
});

test("wrong reference identity or changed finite quantity quarantines the affected templates", { skip: real.skipReason() }, () => {
  const p = payload();
  const [firstID] = Object.keys(p.templatesByID);
  p.templatesByID[firstID].populationHints.miningRocks[0].quantity += 1;
  catalog.applyGasSitePolicy(p, resolver);
  assert.equal(p.templatesByID[firstID].randomSpawnEligible, false);
  assert.ok(!p.spawnProfiles.families.gas_nebula.templateIDs.includes(firstID));
  assert.equal(p.gasPolicy.errors.length, 1);
  const all = payload();
  catalog.applyGasSitePolicy(all, () => null);
  assert.equal(all.spawnProfiles.families.gas_nebula.enabled, false);
  assert.equal(all.gasPolicy.templateCount, 0);
  assert.doesNotThrow(() => catalog.applyGasSitePolicy({}, () => { throw new Error("unnecessary resolution"); }));
});

test("lowsec mixture keeps the full best and middle pools and uses exactly the 30% boundary", () => {
  assert.equal(catalog.poolBand("lowsec", 0.299999), "nullsec");
  assert.equal(catalog.poolBand("lowsec", 0.3), "lowsec");
  assert.equal(catalog.poolBand("highsec", 0), "highsec");
  assert.equal(Array.from({ length: 1000 }, (_, i) => catalog.poolBand("lowsec", i / 1000))
    .filter(band => band === "nullsec").length, 300);
});

test("G2/G3/G5: one slot per four systems, excluded systems empty, restart restores rotating host", () => {
  const rows = Array.from({ length: 8490 }, (_, i) => ({ solarSystemID: i + 1,
    band: i < 3000 ? "highsec" : i < 4500 ? "lowsec" : i < 5886 ? "nullsec" : "wormhole" }));
  const instances = new Map();
  let reads = 0;
  const deps = { systems: () => { reads += 1; return rows; }, band: row => row.band,
    excluded: row => row.solarSystemID === 1, instances: id => instances.get(id) || [] };
  const placement = createPlacement(deps);
  const initial = rows.map(row => placement.initial(row.solarSystemID)).filter(Boolean);
  assert.equal(reads, 1);
  assert.ok(initial.length < 8490 / 4 + 4);
  assert.ok(initial.length > 2000);
  assert.equal(placement.initial(1), null);
  const site = gas(2, 2, "completed");
  instances.set(2, [site]);
  assert.equal(placement.initial(2), null);
  assert.deepEqual(placement.replacement(site), { systemID: 3, band: "highsec" });
  assert.deepEqual(createPlacement(deps).replacement(site), placement.replacement(site));
  instances.set(4, [gas(3, 4)]);
  assert.equal(placement.replacement(site), null, "legacy surplus cannot multiply canonical slots");
  assert.equal(catalog.respawnAt(site), now);
  assert.equal(catalog.respawnAt(clone(site)), now);
});

test("G5: in-place migration is idempotent and keeps identity, clouds, encounter progress and deadlines", () => {
  const site = gas(); site.siteKind = "signature"; site.siteKey = "scenesignaturesite:1:1";
  site.spawnState = { miningRockRemainingByID: { "77": 12 },
    populationHints: { encounters: [{ key: "defenders" }] }, encounterStatesByKey: { defenders: { completedAtMs: 40 } } };
  const before = clone(site);
  const members = [{ entityID: 88, remainingQuantity: 20, originalQuantity: 500 }];
  assert.equal(migrate(site, { resolvedName: "Danger", populationHints: {} }, members), true);
  assert.equal(site.instanceID, before.instanceID);
  assert.deepEqual(site.timers, before.timers);
  assert.deepEqual(site.spawnState.miningRockRemainingByID, before.spawnState.miningRockRemainingByID);
  assert.deepEqual(site.spawnState.encounterStatesByKey, before.spawnState.encounterStatesByKey);
  assert.deepEqual(site.spawnState.gasLegacyMembers, members);
  assert.match(site.metadata.label, /Defended/);
  assert.equal(site.siteKey, "sceneanomalysite:1:1");
  assert.equal(migrate(site, {}, []), false);
});

function extractionFixture(fault) {
  let stored = gas(); let cargo = 0; let saves = 0;
  const receipts = new Map();
  let fail = fault;
  const deps = { retire: key => {
    if (fail === "retire-before") { fail = null; throw new Error("injected retire failure"); }
    receipts.delete(key);
    if (fail === "retire-after") { fail = null; throw new Error("lost retire reply"); }
    return { success: true, durable: true };
  }, read: () => clone(stored), save: (_, patch) => {
    saves += 1;
    if (fail === `save${saves}`) { fail = null; throw new Error("injected source failure"); }
    stored.spawnState = { ...stored.spawnState, ...clone(patch) };
  }, grant: pending => {
    if (fail === "grant-before") { fail = null; throw new Error("injected cargo failure"); }
    if (!receipts.has(pending.receiptKey)) { cargo += pending.quantity; receipts.set(pending.receiptKey, pending.quantity); }
    if (fail === "grant-after") { fail = null; throw new Error("lost durable cargo reply"); }
    return { success: true, durable: true };
  } };
  return { deps, stored: () => stored, cargo: () => cargo, receipts };
}
const cycle = { instanceID: 1, cloudID: 77, typeID: 25268, ownerID: 5, shipID: 6, flagID: 5,
  before: 100, debit: 10, quantity: 10, nowMs: 50 };
for (const fault of [null, "save1", "grant-before", "grant-after", "save2", "retire-before", "retire-after"]) {
  test(`real cargo is credited once and source debited once across restart at ${fault || "normal completion"}`, () => {
    const f = extractionFixture(fault);
    const extraction = createExtraction(f.deps);
    if (fault) assert.throws(() => extraction.transfer(cycle));
    else assert.equal(extraction.transfer(cycle).success, true);
    const restarted = createExtraction(f.deps);
    if (fault === "save1") assert.equal(restarted.transfer(cycle).success, true);
    else assert.equal(restarted.recover(1, 60).success, true);
    assert.equal(f.cargo(), 10);
    assert.equal(f.stored().spawnState.miningRockRemainingByID["77"], 90);
    assert.equal(f.stored().spawnState.gasExtraction, null);
    assert.equal(f.receipts.size, 0, "confirmed custody retires its temporary inventory receipt");
    assert.equal(restarted.transfer(cycle).replayed, true, "stale scene refreshes without re-crediting gas");
  });
}

test("successful cycles keep no growing gas receipt history", () => {
  const f = extractionFixture();
  const service = createExtraction(f.deps);
  for (let i = 0; i < 100; i++) {
    assert.equal(service.transfer({ ...cycle, before: 100 - i, quantity: 1, debit: 1 }).success, true);
    assert.equal(f.receipts.size, 0);
  }
  assert.equal(f.cargo(), 100);
  assert.equal(f.stored().spawnState.gasExtractionSequence, 100);
  assert.equal(f.stored().spawnState.miningRockRemainingByID["77"], 0);
});

test("pending cycle replay asks the scene to refresh, and invalid debits never create custody", () => {
  const f = extractionFixture("grant-before");
  assert.throws(() => createExtraction(f.deps).transfer(cycle));
  const replay = createExtraction(f.deps).transfer(cycle);
  assert.equal(replay.replayed, true); assert.equal(f.cargo(), 10);
  for (const debit of [0, -1, 101, NaN, Infinity]) {
    const fresh = extractionFixture();
    assert.equal(createExtraction(fresh.deps).transfer({ ...cycle, debit }).success, false);
    assert.equal(fresh.cargo(), 0);
  }
});

test("the authoritative cloud rejects invented identities, gas types and quantities before any custody write", () => {
  for (const patch of [{ cloudID: 88 }, { typeID: 30370 }, { before: 101 }]) {
    const f = extractionFixture();
    const service = createExtraction({ ...f.deps, source: (_, id) => Number(id) === 77
      ? { typeID: 25268, remainingQuantity: 100 } : null });
    assert.equal(service.transfer({ ...cycle, ...patch }).errorMsg, "GAS_SOURCE_MISMATCH");
    assert.equal(f.cargo(), 0); assert.deepEqual(f.stored().spawnState, {});
  }
});

const transitionsDeps = { clone, build: (id, definition, atMs) => ({ ...gas(id, definition.solarSystemID),
  ...definition, instanceID: id, timers: { createdAtMs: atMs, expiresAtMs: atMs + catalog.DAY_MS } }) };
test("G3: atomic replacement, replay, conflicting identity, early deadline and pending custody", () => {
  const old = gas(1, 1, "completed");
  const table = { instancesByID: { "1": old }, nextInstanceSequence: 2 };
  const action = { instanceID: 1, nextDefinition: { ...gas(2, 2), siteKey: "sceneanomalysite:2:2" } };
  assert.equal(applyTransitions(table, [action], now - 1, transitionsDeps).rotatedCount, 0);
  assert.equal(applyTransitions(table, [action], now, transitionsDeps).rotatedCount, 1);
  const persisted = clone(table);
  assert.equal(applyTransitions(persisted, [action], now + 99 * catalog.DAY_MS, transitionsDeps).rotatedCount, 0);
  assert.equal(Object.keys(persisted.instancesByID).length, 1);
  assert.equal(persisted.instancesByID["2"].solarSystemID, 2);
  const blocked = { instancesByID: { "1": gas(1, 1, "completed"), "2": gas(2, 2) }, nextInstanceSequence: 3 };
  assert.equal(applyTransitions(blocked, [action], now, transitionsDeps).failedCount, 1);
  blocked.instancesByID["1"].spawnState.gasExtraction = { receiptKey: "pending" };
  assert.equal(applyTransitions(blocked, [action], now, transitionsDeps).rotatedCount, 0);
});

test("normal expiry keeps the 24h journal; a corrupt successor rolls back at the owner mutation", () => {
  const table = { instancesByID: { "1": gas() }, nextInstanceSequence: 2 };
  assert.equal(applyTransitions(table, [{ instanceID: 1, expire: true }], 200, transitionsDeps).expiredCount, 1);
  assert.equal(catalog.respawnAt(table.instancesByID["1"]), now);
  const before = clone(table);
  assert.throws(() => applyTransitions(table, [{ instanceID: 1, nextDefinition: gas(2, 2) }], now,
    { ...transitionsDeps, build() { throw new Error("bad template"); } }));
  assert.deepEqual(table, before);
});

test("bounded gas lifecycle skips occupied grids, isolates bad sites and moves only its retry boundary", () => {
  const sites = [gas(1, 1, "completed"), gas(2, 2, "completed"), gas(3, 3, "completed")];
  const applied = [];
  const lane = createLifecycle({ gridHeld: row => row.instanceID === 3,
    recover: () => ({ success: true }), replacement: row => {
      if (row.instanceID === 1) throw new Error("damaged catalog");
      return { solarSystemID: 4 };
    }, apply: actions => { applied.push(...actions); return { rotatedCount: actions.length }; }, report() {} });
  assert.equal(lane.advance(sites, now).failedCount, 1);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].instanceID, 2);
  assert.ok(lane.boundary(sites[0], now) > now);
  assert.equal(lane.boundary({ ...sites[0], siteFamily: "combat" }, now), now);
  assert.equal(lane.advance(sites, now + 1).rotatedCount, 0);
  let count = 0;
  const bounded = createLifecycle({ gridHeld: () => false, recover: () => ({ success: true }),
    replacement: () => null, apply: actions => { count += actions.length; return {}; }, report() {} });
  const summary = bounded.advance(Array.from({ length: 200 }, (_, i) => gas(i + 1, i + 1, "completed")), now);
  assert.equal(count, BATCH_LIMIT);
  assert.equal(summary.deferredCount, 200 - BATCH_LIMIT);
  assert.ok(summary.retryAtMs > now);
});

test("#252 discovery and Monitor inspect existing finite gas without seeding, claims or writes", () => {
  const active = gas(); const terminal = gas(2, 1, "completed");
  let reads = 0;
  const service = createGasSites({ dungeonRuntime: {
    listActiveInstancesBySystem(id) { reads += 1; assert.equal(id, 1); return [clone(active)]; },
    listInstancesBySystem() { return [clone(active), clone(terminal)]; },
  }, dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Reservoir", gasValueBand: "highsec", populationHints: {} }) },
  dungeonUniverseSiteService: { listGasCloudDescriptors: () => [{ cloudID: 77, typeID: 30370,
    originalQuantity: 100, remainingQuantity: 12 }] } });
  const found = service.findGasSites(1);
  assert.equal(found.length, 1); assert.equal(found[0].clouds[0].name, "Fullerite-C50");
  assert.equal(found[0].totalRemainingQuantity, 12);
  assert.equal(service.inspectGasSites(1)[1].respawnAtMs, now);
  found[0].position.x = 999; assert.equal(active.position.x, 1);
  assert.deepEqual(service.findGasSites("invalid"), []); assert.equal(reads, 1);
});

test("Monitor Atlas: world-wide gas list and rotation groups are reads, never seeds", () => {
  const active = gas(1, 5), terminal = gas(2, 9, "completed"), other = { ...gas(3, 6), siteFamily: "ore" };
  const asked = [];
  const service = createGasSites({ dungeonRuntime: {
    listInstancesByFamily(family, options) { asked.push([family, options]); return [clone(active), clone(terminal), clone(other)]; },
  }, dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Reservoir", gasValueBand: "highsec", populationHints: {} }) },
  dungeonUniverseSiteService: { listGasCloudDescriptors: () => [{ cloudID: 77, typeID: 30370,
    originalQuantity: 100, remainingQuantity: 12 }] } });
  const listed = service.listGasSites();
  assert.deepEqual(asked, [["gas", { full: true }]]);
  assert.deepEqual(listed.map(row => [row.systemID, row.lifecycleState]), [[5, "active"], [9, "completed"]]);
  const rows = Array.from({ length: 10 }, (_, i) => ({ solarSystemID: i + 1, band: i < 8 ? "highsec" : "lowsec" }));
  const instances = new Map([[3, [gas(4, 3)]]]);
  const placement = createPlacement({ systems: () => rows, band: row => row.band, excluded: () => false,
    instances: id => instances.get(id) || [] });
  assert.deepEqual(placement.list(), [
    { band: "highsec", members: [1, 2, 3, 4], hostSystemIDs: [3] },
    { band: "highsec", members: [5, 6, 7, 8], hostSystemIDs: [] },
    { band: "lowsec", members: [9, 10], hostSystemIDs: [] }]);
  assert.equal(instances.size, 1, "listing creates nothing");
});

// W44/R39 Item 1 rows: the ambient-gas transition no longer pays a synchronous dungeon flush
// (dungeonRuntime.js applyGasSiteTransitions). The scheduler pass queues the async flush
// (globalSiteSchedulerRuntime.flushOwnerState); the no-throw and replay rows below are the
// fast-lane half, the same pass's async flush is row R1-a2 in gasSitesWorld.test.js.
// RED on a63e325bf: applyGasSiteTransitions committed with { durable: true }, so a held/failed
// flush threw DUNGEON_RUNTIME_STATE_WRITE_FAILED before returning any summary.
function seedDungeonState(instancesByID) {
  const state = require("../src/services/dungeon/dungeonRuntimeState");
  const runtime = require("../src/services/dungeon/dungeonRuntime");
  runtime.resetRuntimeForTests();
  assert.equal(state.writeState({ instancesByID, nextInstanceSequence: 2 }), true);
  return { state, runtime };
}

test("R1-a: a held dungeon flush neither throws nor blocks the gas transition", () => {
  const store = require("../src/gameStore");
  const { runtime } = seedDungeonState({ "1": gas(1, 1, "active") });
  const original = store.flushTableSync;
  let syncFlushes = 0;
  store.flushTableSync = (table, ...rest) => {
    if (table !== "dungeonRuntimeState") return original(table, ...rest);
    syncFlushes += 1;
    return { success: false, errorMsg: "TABLE_FLUSH_HELD" };
  };
  try {
    const summary = runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now);
    assert.equal(summary.expiredCount, 1, "the transition is returned, not thrown");
    assert.equal(syncFlushes, 0, "no synchronous flush on the gas transition path");
  } finally {
    store.flushTableSync = original;
  }
  assert.equal(runtime.getInstance(1).lifecycleState, "despawned", "the row still lands in the runtime state");
  assert.equal(store.read("dungeonRuntimeState", "/instancesByID/1/lifecycleState").data, "despawned",
    "the row write still lands in the store, where the async flush picks it up");
});

// R1-a reads the cache, so on its own it cannot tell a queued async flush from a mutation that
// only lives in memory. R1-a1 pins the durable half: after a held sync flush the durable row is
// still the predecessor, and the async flush persists the dirty transition.
test("R1-a1: a failed sync flush leaves the gas mutation dirty for the async flush", async () => {
  const store = require("../src/gameStore");
  const state = require("../src/services/dungeon/dungeonRuntimeState");
  const runtime = require("../src/services/dungeon/dungeonRuntime");
  runtime.resetRuntimeForTests();
  assert.equal(state.writeState({ instancesByID: { "1": gas(1, 1, "active") }, nextInstanceSequence: 2 },
    { durable: true }), true, "the predecessor row is durable before the transition");
  const original = store.flushTableSync;
  let syncFlushes = 0;
  store.flushTableSync = (table, ...rest) => {
    if (table !== "dungeonRuntimeState") return original(table, ...rest);
    syncFlushes += 1;
    return { success: false, errorMsg: "TABLE_FLUSH_HELD" };
  };
  let summary;
  try {
    summary = runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now);
  } finally {
    store.flushTableSync = original;
  }
  assert.equal(summary.expiredCount, 1, "the transition is returned, not thrown");
  assert.equal(syncFlushes, 0, "no synchronous flush on the gas transition path");
  // Predecessor pin: the durable row is still the old one until a flush lands.
  assert.equal(runtime.getPersistedInstance(1).lifecycleState, "active",
    "the held sync flush did not commit the mutation");
  // The row write stayed dirty in the store: the async flush is what persists it.
  store.flushTableAsync("dungeonRuntimeState");
  await store.waitForTableFlush("dungeonRuntimeState");
  assert.equal(runtime.getPersistedInstance(1).lifecycleState, "despawned",
    "the async flush picks up the dirty gas mutation");
});

test("R1-b: a transition lost before its flush lands replays on the old row with one site set", () => {
  const seeded = { instancesByID: { "1": gas(1, 1, "active") }, nextInstanceSequence: 2 };
  // seedDungeonState takes the instancesByID map, not a whole table: passing the table
  // wrapped the seed one level deep, normalizeState dropped the un-keyed row, and the
  // first expire found nothing to transition.
  const { state, runtime } = seedDungeonState(structuredClone(seeded.instancesByID));
  const first = runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now);
  assert.equal(first.expiredCount, 1);
  // The process died before the async batch landed: the durable state is still the old row.
  assert.equal(state.writeState(structuredClone(seeded)), true);
  state.clearRuntimeCache();
  const replay = runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now);
  assert.equal(replay.expiredCount, 1, "the old row expires again on the next pass");
  const rows = runtime.listInstancesByFamily("gas");
  assert.equal(rows.length, 1, "same site set: one row, no duplicate");
  assert.equal(rows[0].instanceID, 1, "the same instance ID comes back");
  const siteKeys = rows.map(row => row.siteKey);
  assert.equal(new Set(siteKeys).size, siteKeys.length, `no duplicate siteKey (${JSON.stringify(siteKeys)})`);
  assert.equal(runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now).expiredCount, 0,
    "replaying an already-settled instance ID does nothing");
});

test("R1-c: a gasExtraction row is never transitioned (pin)", () => {
  const pending = gas(1, 1, "active");
  pending.spawnState = { gasExtraction: { receiptKey: "pending-extraction", cloudID: 77 } };
  const { runtime } = seedDungeonState({ "1": pending });
  const before = structuredClone(runtime.getInstance(1));
  const summary = runtime.applyGasSiteTransitions([{ instanceID: 1, expire: true }], now);
  assert.equal(summary.expiredCount, 0, "a row with a frozen extraction is not expired");
  assert.equal(summary.failedCount, 1, "the action is refused for that row");
  assert.deepEqual(runtime.getInstance(1), before, "the gasExtraction row is untouched");
});
