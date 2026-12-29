"use strict";
// One gas site change must not enumerate the dungeon table. The table is copy-on-write, so reading
// every row copied every saved site (about 4 s per gas change on a 6,000-site world).
// Since stock 261223.2 LU's sites change through stock's own dungeonRuntime calls (knownSpaceGasSites.js defaults()):
// the same demand, asked of each of those calls on the real runtime.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/_secondary/gasSiteCatalog");
const known = require("../src/_secondary/knownSpaceGasSites");
const authority = require("../src/services/dungeon/dungeonAuthority");
const runtime = require("../src/services/dungeon/dungeonRuntime");
const state = require("../src/services/dungeon/dungeonRuntimeState");

const DAY = 86_400_000, now = 200 + DAY, IDS = catalog.SITE_ROWS.map(row => known.PREFIX + row.dungeonID);
const gas = (id, lifecycleState = "active", more = {}) => ({ instanceID: id, solarSystemID: 1, siteFamily: "gas", siteKind: "anomaly",
  templateID: IDS[0], siteKey: `lu:known-gas:1:${id}`, lifecycleState,
  runtimeFlags: { universeSeeded: true, universePersistent: false, luOwnedSite: true },
  metadata: { siteID: id, spawnFamilyKey: "lu_known_gas", gasGroup: 1, rotationIndex: id }, spawnState: {}, position: { x: 1, y: 2, z: 3 },
  timers: { createdAtMs: 100, expiresAtMs: 200, completedAtMs: lifecycleState === "completed" ? 200 : null }, ...more });

// Every change goes through mutateState; its table is handed on with "list all rows" forbidden.
function noEnumeration(t) {
  const original = state.mutateState, seen = { changes: 0 };
  t.mock.method(state, "mutateState", (mutator, options) => original(working => {
    seen.changes += 1;
    const rows = new Proxy(working.instancesByID, { ownKeys() { throw new Error("the whole site table was read"); } });
    const view = new Proxy(working, { get: (table, key) => key === "instancesByID" ? rows : table[key] });
    const result = mutator(view);
    return result === view || result === undefined ? working : result;
  }, options));
  return seen;
}
function setup(t, rows, more = {}) {
  runtime.resetRuntimeForTests();
  assert.equal(state.writeState({ instancesByID: Object.fromEntries(rows.map(row => [row.instanceID, row])), nextInstanceSequence: 50 }), true);
  const template = id => ({ templateID: id, source: "living-universe", siteFamily: "gas", siteKind: "anomaly", siteOrigin: "living_universe_authored",
    sourceDungeonID: Number(id.slice(known.PREFIX.length)), resolvedName: "Nebula", populationHints: {} });
  t.mock.method(authority, "getTemplateByID", template); t.mock.method(authority, "getTemplateByIDReadOnly", template);
  const systems = [1, 2, 3, 4].map(systemID => ({ systemID, band: "highsec" }));
  return known.createKnownSpaceGas({ ...known.defaults(), systems: () => systems, template, position: () => ({ x: 0, y: 0, z: 0 }),
    settle: () => ({ success: true }), gridHeld: () => false, warn: line => assert.fail(line), ...more });
}

test("the guard itself bites: a change that lists the table fails", t => {
  setup(t, [gas(1)]); noEnumeration(t);
  const result = state.mutateState(table => { Object.keys(table.instancesByID); return table; });
  assert.equal(result.success, false); assert.match(String(result.cause), /whole site table was read/);
});

test("expiry, replacement and clearing never enumerate the site table", t => {
  const service = setup(t, [gas(1), gas(2, "completed", { siteFamily: "ore" })]), seen = noEnumeration(t);
  assert.equal(service.pass(now), 1); // expired
  assert.equal(runtime.getInstance(1).lifecycleState, "despawned");
  assert.equal(service.pass(now + DAY), 2); // the next one opened, the old one cleared
  assert.equal(runtime.getInstance(1), null);
  const rows = runtime.listInstancesByFamily("gas");
  assert.deepEqual(rows.map(row => [row.solarSystemID, row.lifecycleState]), [[2, "active"]]);
  assert.ok(runtime.getInstance(2), "nobody else's site is touched"); assert.equal(seen.changes, 3);
});

test("taking the old 1.0.2 sites off stock's clock is one change, and it reads only their rows", t => {
  const old = id => gas(id, "active", { solarSystemID: 1, templateID: "client-dungeon:3545", siteKey: `sceneanomalysite:1:${id}`,
    runtimeFlags: { universeSeeded: true, universePersistent: true }, timers: { createdAtMs: 100, expiresAtMs: now + DAY },
    metadata: { siteID: id, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 } });
  const service = setup(t, [old(1), old(2), gas(3, "active", { siteFamily: "ore" })]), before = runtime.getInstance(1), seen = noEnumeration(t);
  service.index();
  assert.equal(seen.changes, 1);
  assert.deepEqual(runtime.getInstance(1), { ...before, runtimeFlags: { ...before.runtimeFlags, universePersistent: false } },
    "a site that is not in the gas list stays as saved, but for the flag");
  assert.equal(runtime.getInstance(2).runtimeFlags.universePersistent, false);
});

// Stock's own gas and 1.0.2's old site have one and the same site number in a system. Red without asOwnSite: the
// visit removes the half-mined site. Red without the free number: one entry point and one set of clouds for two sites.
test("a visit leaves a half-mined 1.0.2 site alone, beside stock's own gas site of that system", t => {
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService"), gasSites = require("../src/_secondary/gasSites");
  const listed = catalog.SITE_ROWS.find(row => row.valueBand === "highsec"), templateID = `client-dungeon:${listed.dungeonID}`;
  const hints = { siteFamily: "gas", resourceYieldKind: "gas", miningRocks: Object.entries(listed.quantities)
    .flatMap(([typeID, quantity]) => [{ typeID: Number(typeID), quantity: quantity / 2, count: 2 }]) };
  const stockNumber = 6_520_000_000_000 + 1 * 1_000 + 1;
  const old = gas(1, "active", { templateID, sourceDungeonID: listed.dungeonID, siteKey: `sceneanomalysite:1:${stockNumber}`,
    siteOrigin: "universe_dungeon", runtimeFlags: { universeSeeded: true, universePersistent: true }, timers: { createdAtMs: 100, expiresAtMs: now + DAY },
    metadata: { siteID: stockNumber, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 } });
  const clouds = row => siteService.listGasCloudDescriptors(row, hints), first = clouds(old)[0];
  assert.equal(clouds(old).length, 2);
  old.spawnState = { miningRockRemainingByID: { [first.cloudID]: 40 } };
  const service = setup(t, [old]);
  const template = id => ({ templateID: id, source: "client", siteFamily: "gas", siteKind: "signature", siteOrigin: "universe_dungeon",
    sourceDungeonID: listed.dungeonID, resolvedName: "Nebula", populationHints: structuredClone(hints) });
  t.mock.method(authority, "getTemplateByID", template); t.mock.method(authority, "getTemplateByIDReadOnly", template);
  service.index();
  const visit = () => runtime.reconcileUniverseSeededInstances([{ templateID, solarSystemID: 1, siteKey: `scenesignaturesite:1:${stockNumber}`,
    siteFamily: "gas", siteKind: "signature", siteOrigin: "universe_dungeon", lifecycleState: "active", instanceScope: "shared", expiresAtMs: now + DAY,
    position: { x: 9, y: 9, z: 9 }, runtimeFlags: { universeSeeded: true, universePersistent: true },
    metadata: { siteID: stockNumber, spawnFamilyKey: "gas_nebula", definitionHash: "stock" }, spawnState: { siteID: stockNumber } }], { systemIDs: [1], nowMs: 150 });
  assert.equal(visit().createdCount, 1); visit();
  const rows = runtime.listInstancesByFamily("gas", { full: true });
  assert.equal(rows.length, 2);
  const kept = rows.find(row => row.instanceID === 1), stock = rows.find(row => row.instanceID !== 1);
  assert.equal(kept.lifecycleState, "active"); assert.equal(kept.timers.expiresAtMs, now + DAY); assert.deepEqual(kept.position, old.position);
  // On the grid and on the scanner: two entry points, LU's still an anomaly (no probes), stock's a signature.
  const [ours, theirs] = [kept, stock].map(row => siteService.buildSiteEntity(row));
  assert.notEqual(ours.itemID, theirs.itemID); assert.equal(theirs.itemID, stockNumber);
  assert.equal(ours.signalTrackerAnomalySite, true); assert.equal(theirs.signalTrackerSignatureSite, true);
  // The clouds: LU's half mined, stock's full, no number twice.
  assert.deepEqual(clouds(kept).map(cloud => cloud.remainingQuantity), [40, first.originalQuantity]);
  assert.deepEqual(clouds(stock).map(cloud => cloud.remainingQuantity), [first.originalQuantity, first.originalQuantity]);
  assert.equal(new Set([...clouds(kept), ...clouds(stock)].map(cloud => cloud.cloudID)).size, 4);
  const onGrid = siteService._testing.buildMiningRockEntities(kept, ours, hints);
  assert.deepEqual(onGrid.map(cloud => cloud.itemID), clouds(kept).map(cloud => Number(cloud.cloudID)));
  assert.equal(onGrid[0].miningRemainingQuantity, 40); assert.ok(onGrid.every(cloud => cloud.gasPersistentSource === true && cloud.kind === "gasCloud"));
  assert.deepEqual(gasSites.findGasSites(1).map(site => site.instanceID).sort((a, b) => a - b), [1, stock.instanceID]);
});

// 1.0.2 never ended a site with an open load. Stock's one-second ticker does, in a system with a ship in it.
test("stock's ticker ends a site with an open load: the load is paid once, then the site is cleared", t => {
  const gasSites = require("../src/_secondary/gasSites"), paid = [], retired = [];
  gasSites.bindNpcCustody({ grant: pending => { paid.push([pending.receiptKey, pending.quantity]); return { success: true, durable: true }; },
    retire: key => { retired.push(key); return { success: true, durable: true }; } });
  t.after(() => gasSites.bindNpcCustody(null));
  const pending = { sequence: 1, receiptKey: "gas:1:1", cloudID: "77", typeID: 25268, quantity: 5, ownerID: 1, shipID: 2, flagID: 5,
    custody: { actorID: "pilot" }, before: 100, after: 95, atMs: 150 };
  const service = setup(t, [gas(1, "active", { spawnState: { gasExtraction: pending } })], { settle: known.defaults().settle });
  runtime.tickRuntime({ nowMs: now, excludeUniversePersistent: true });
  const ended = runtime.getInstance(1);
  assert.equal(ended.lifecycleState, "despawned"); assert.deepEqual(ended.spawnState.gasExtraction, pending, "the load is still in the row");
  service.pass(now + DAY - 1); assert.ok(runtime.getInstance(1), "the pause is not over"); assert.deepEqual(paid, []);
  service.pass(now + DAY); service.pass(now + DAY + 10_000);
  assert.deepEqual(paid, [["gas:1:1", 5]]); assert.deepEqual([...new Set(retired)], ["gas:1:1"]);
  assert.equal(runtime.getInstance(1), null);
  assert.deepEqual(runtime.listInstancesByFamily("gas").map(row => [row.solarSystemID, row.lifecycleState]), [[2, "active"]]);
});

// 1.0.2 was killed between a cloud and the hold. The first look comes before the open loads are paid, so it must leave
// that site as saved. Red without takeOver(), or without its call in start(): the site keeps stock's number and the
// visit removes it, half mined.
test("a running 1.0.2 site with a cut-off load: paid once, LU's own at the start after that, still there after a visit", t => {
  const api = require("../src/modApi"), gasSites = require("../src/_secondary/gasSites"), paid = [];
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  let holdFull = true;
  gasSites.bindNpcCustody({ retire: () => ({ success: true, durable: true }), grant: pending => {
    if (holdFull) return { success: false, errorMsg: "HOLD_FULL" };
    paid.push([pending.receiptKey, pending.quantity]); return { success: true, durable: true }; } });
  t.after(() => gasSites.bindNpcCustody(null));
  const listed = catalog.SITE_ROWS.find(row => row.valueBand === "highsec"), templateID = `client-dungeon:${listed.dungeonID}`;
  const hints = { siteFamily: "gas", resourceYieldKind: "gas", miningRocks: Object.entries(listed.quantities)
    .flatMap(([typeID, quantity]) => [{ typeID: Number(typeID), quantity: quantity / 2, count: 2 }]) };
  const systemID = 30_000_001, stockNumber = 6_520_000_000_000 + systemID * 1_000 + 1;
  const old = gas(1, "active", { templateID, sourceDungeonID: listed.dungeonID, solarSystemID: systemID, siteKey: `sceneanomalysite:${systemID}:${stockNumber}`,
    siteOrigin: "universe_dungeon", runtimeFlags: { universeSeeded: true, universePersistent: true }, timers: { createdAtMs: 100, expiresAtMs: now + DAY },
    metadata: { siteID: stockNumber, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 } });
  const clouds = row => siteService.listGasCloudDescriptors(row, hints), [first] = clouds(old);
  old.spawnState = { miningRockRemainingByID: { [first.cloudID]: 40 }, gasExtraction: { sequence: 1, receiptKey: "gas:1:1", cloudID: String(first.cloudID),
    typeID: first.typeID, quantity: 5, ownerID: 1, shipID: 2, flagID: 5, custody: { actorID: "pilot" }, before: 40, after: 35, atMs: 150 } };
  setup(t, [old]);
  const template = id => ({ templateID: id, source: "client", siteFamily: "gas", siteKind: "signature", siteOrigin: "universe_dungeon",
    sourceDungeonID: listed.dungeonID, resolvedName: "Nebula", populationHints: structuredClone(hints) });
  t.mock.method(authority, "getTemplateByID", template); t.mock.method(authority, "getTemplateByIDReadOnly", template);
  t.mock.method(api.worldData, "getSolarSystems", () => [1, 2, 3, 4].map(n => ({ solarSystemID: 30_000_000 + n, regionID: 10_000_002, security: 0.9 })));
  const asSaved = () => {
    const row = runtime.getInstance(1);
    assert.equal(row.metadata.siteID, stockNumber); assert.notEqual(row.runtimeFlags.luOwnedSite, true); assert.ok(row.spawnState.gasExtraction);
  };
  // The first start: the hold is full, the load stays open, the site stays as saved.
  const service = known.createKnownSpaceGas({ ...known.defaults(), warn: line => assert.fail(line) });
  service.index(); asSaved();
  assert.equal(gasSites.recoverPending(now), 0); service.takeOver(); asSaved();
  // The second start, in the server's order: first look, loads, start().
  known.firstLook(); asSaved();
  holdFull = false; assert.equal(gasSites.recoverPending(now), 1);
  const interval = t.mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  known.start(); interval.mock.restore();
  assert.equal(gasSites.recoverPending(now), 0, "nothing is left to pay");
  const mine = runtime.getInstance(1);
  assert.notEqual(mine.metadata.siteID, stockNumber); assert.equal(mine.runtimeFlags.luOwnedSite, true);
  assert.deepEqual(clouds(mine).map(cloud => cloud.remainingQuantity), [35, first.originalQuantity]);
  // A visit: stock wants nothing here, so it clears every gas site that is its own.
  for (const nowMs of [now + 1, now + 2]) runtime.reconcileUniverseSeededInstances([], { systemIDs: [systemID], nowMs });
  const kept = runtime.getInstance(1);
  assert.ok(kept, "still there after the visit"); assert.deepEqual(kept.spawnState, mine.spawnState);
  assert.equal(kept.timers.expiresAtMs, now + DAY); assert.deepEqual(paid, [["gas:1:1", 5]]);
});

test("a site key is never used twice: an open one refuses, a rotated one is new", t => {
  const service = setup(t, []);
  const first = service.onSystemWake(1, now);
  assert.throws(() => known.defaults().create({ templateID: IDS[0], solarSystemID: 1, siteKey: first.siteKey, lifecycleState: "active", nowMs: now }),
    { dungeonError: "DUNGEON_SITE_KEY_IN_USE" });
  const keys = new Set([first.siteKey]), siteIDs = new Set([first.metadata.siteID]), seen = new Set([first.instanceID]);
  for (let at = now, turn = 0; turn < 20; turn++) {
    at += DAY; service.pass(at);
    const rows = runtime.listInstancesByFamily("gas"); assert.equal(rows.length, 1);
    if (seen.has(rows[0].instanceID)) continue;
    seen.add(rows[0].instanceID);
    assert.ok(!keys.has(rows[0].siteKey) && !siteIDs.has(rows[0].metadata.siteID));
    keys.add(rows[0].siteKey); siteIDs.add(rows[0].metadata.siteID);
  }
  assert.equal(seen.size, 11);
});
