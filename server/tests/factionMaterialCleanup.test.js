"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { buildCleanupManifest, applyReviewedCleanup } = require("../src/_secondary/factionMaterialCleanup");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const mineral = goods.find(good => good.name === "Tritanium");
const salvage = goods.find(good => good.category === "salvage");
const planetary = goods.find(good => good.name === "Bacteria");
const owner = EMPLOYERS.find(employer => employer.factionID === 500003);

function fixture({ readCleanupMarketAdjustments = () => marketAdjustments, withMarketReader = true } = {}) {
  const cache = new Map(); let disk = [], failPath = "", failFlush = false;
  const copy = row => row == null ? row : structuredClone(row);
  const options = { read: id => {
    if (cache.has(id)) return copy(cache.get(id));
    const rows = [...cache].filter(([key]) => key.startsWith(id + "/"));
    return rows.length ? Object.fromEntries(rows.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
  }, write: (id, row) => { if (id === failPath) return false; cache.set(id, copy(row)); return true; },
  remove: id => { cache.delete(id); return true; }, authorize: () => true,
  ...(withMarketReader ? { readCleanupMarketAdjustments } : {}),
  flush: () => { if (failFlush) throw Error("disk unavailable"); disk = copy([...cache]); } };
  return { pool: createFactionResources(options), cache,
    restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, row); return createFactionResources(options); },
    failWrite: id => { failPath = id; }, failFlush: value => { failFlush = value; } };
}
const supply = (typeID, quantity, token, stationID = 10) => ({ corporationID: owner.corporationID,
  factionID: owner.factionID, stationID, token, nowMs: 1000, items: [{ typeID, quantity }] });
const seedToken = `faction-market:${owner.factionID}:1:1000`;
const marketAdjustments = [
  { adjustment_id: `living-economy:auto-regional-stock:v1:10:${mineral.typeID}`, station_id: 10,
    type_id: mineral.typeID, delta_quantity: 100, quantity_after: 100, applied_at: "2026-10-03T00:00:00Z" },
  { adjustment_id: seedToken, station_id: 10, type_id: mineral.typeID,
    delta_quantity: -100, quantity_after: 0, applied_at: "2026-10-03T00:00:01Z" },
];
const manifest = (pool, market = marketAdjustments) => buildCleanupManifest({ snapshot: pool.snapshot(), marketAdjustments: market, goods, atMs: 10000 });
const rowAt = (plan, stationID, typeID) => plan.rows.find(row => row.stationID === stationID && row.typeID === typeID);
const apply = (pool, reviewed) => applyReviewedCleanup({ resources: pool, reviewed, enabled: true });

test("dry run proves seed and freight lineage, excludes mixed/refined stock and does not write", () => {
  const h = fixture();
  h.pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  const trip = { ...supply(mineral.typeID, 30, "seed-haul"), destinationStationID: 20 };
  h.pool.transfer(trip); h.pool.settleTransfer({ ...trip, delivered: true });
  h.pool.credit({ ...supply(mineral.typeID, 40, "refined", 20), reason: "Reprocessing yield ore" });
  h.pool.reserve(supply(mineral.typeID, 35, "factory-inputs", 20)); h.pool.consume(supply(mineral.typeID, 35, "factory-inputs", 20));
  h.pool.credit({ ...supply(mineral.typeID, 50, "mined-refined", 30), reason: "Reprocessing yield genuine mined ore" });
  const before = copyCache(h), plan = manifest(h.pool);
  assert.deepEqual(copyCache(h), before);
  assert.equal(plan.proposedDebit, 70);
  assert.deepEqual(rowAt(plan, 10, mineral.typeID).provenanceBound, { lower: 70, upper: 70 });
  assert.equal(rowAt(plan, 10, mineral.typeID).sourceReceipts.find(receipt => receipt.token === seedToken).marketReceipts.length, 2);
  assert.deepEqual(rowAt(plan, 20, mineral.typeID).provenanceBound, { lower: 0, upper: 30 });
  assert.equal(rowAt(plan, 20, mineral.typeID).proposedDebit, 0);
  assert.ok(rowAt(plan, 20, mineral.typeID).exclusions.includes("mixed-free-and-other-supply"));
  assert.equal(rowAt(plan, 30, mineral.typeID).proposedDebit, 0);
  apply(h.pool, plan);
  assert.equal(h.pool.available(owner.factionID, mineral.typeID, 10), 0);
  assert.equal(h.pool.available(owner.factionID, mineral.typeID, 20), 35);
  assert.equal(h.pool.available(owner.factionID, mineral.typeID, 30), 50);
  assert.equal(apply(h.restart(), plan).replayed, true);
});
function copyCache(h) { return structuredClone([...h.cache]); }

test("opening salvage cleanup excludes transit, reserved and issued custody and keeps its grant marker", () => {
  const h = fixture();
  const grant = { ...supply(salvage.typeID, 100, `faction-salvage-start:v1:${owner.factionID}`), authority: "faction-starting-salvage" };
  h.pool.grantOnce(grant);
  const cargo = { ...supply(salvage.typeID, 20, "in-transit"), destinationStationID: 20 };
  h.pool.transfer(cargo);
  h.pool.reserve(supply(salvage.typeID, 10, "reserved-input"));
  const fit = { ...supply(salvage.typeID, 5, "issued-fit"), actorID: "synthetic-custody", shipTypeID: 999 };
  h.pool.reserve(fit); h.pool.issue(fit);
  const before = [cargo, fit, supply(salvage.typeID, 10, "reserved-input")].map(details => h.pool.getOperation(details.corporationID, details.token));
  const marker = structuredClone(h.cache.get(`/factionGrantsByID/${owner.factionID}:${grant.token}`));
  const plan = manifest(h.pool);
  assert.equal(plan.proposedDebit, 65);
  assert.equal(plan.excludedCustody.length, 3);
  apply(h.pool, plan);
  assert.deepEqual([cargo, fit, supply(salvage.typeID, 10, "reserved-input")].map(details => h.pool.getOperation(details.corporationID, details.token)), before);
  assert.deepEqual(h.cache.get(`/factionGrantsByID/${owner.factionID}:${grant.token}`), marker);
  h.pool.grantOnce(grant); assert.equal(h.pool.available(owner.factionID, salvage.typeID), 0);
});

test("planetary removal needs generated receipts; expired history and a bare accrual clock cannot authorize it", () => {
  assert.ok(planetary);
  for (const expire of [false, true]) {
    const h = fixture();
    const details = { corporationID: owner.corporationID, stationID: 10, source: "planetary:v1", intervalMs: 60000,
      items: [{ typeID: planetary.typeID, quantity: 10, cap: 5000 }] };
    h.pool.accrue({ ...details, nowMs: 1000 }); h.pool.accrue({ ...details, nowMs: 61000 });
    if (expire) for (const key of h.cache.keys()) if (key.startsWith("/factionReceiptsByID/")) h.cache.delete(key);
    const plan = manifest(h.pool), row = rowAt(plan, 10, planetary.typeID);
    assert.equal(row.proposedDebit, expire ? 0 : 10);
    assert.deepEqual(row.provenanceBound, expire ? { lower: 0, upper: 10 } : { lower: 10, upper: 10 });
    if (expire) assert.ok(row.exclusions.includes("receipt-history-does-not-reconcile"));
  }
});

test("cleanup refuses missing market proof, mixed salvage, unlocalized totals and both default-off entry points", () => {
  const h = fixture();
  h.pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  assert.equal(manifest(h.pool, []).proposedDebit, 0);
  const free = { ...supply(salvage.typeID, 100, `faction-salvage-start:v1:${owner.factionID}`), authority: "faction-starting-salvage" };
  h.pool.credit(free); h.pool.credit({ ...supply(salvage.typeID, 1, "salvage-flight"), reason: "real salvage" });
  const plan = manifest(h.pool);
  assert.equal(rowAt(plan, 10, salvage.typeID).proposedDebit, 0);
  assert.throws(() => applyReviewedCleanup({ resources: h.pool, reviewed: plan, current: plan }), /CLEANUP_DISABLED/);
  assert.throws(() => h.pool.cleanupMaterialsOnce(plan), /CLEANUP_DISABLED/);
  h.cache.get(`/factionBalancesByID/${owner.factionID}:${mineral.typeID}`).available++;
  assert.equal(manifest(h.pool).proposedDebit, 0, "aggregate mismatch fails closed");
});

test("a reviewed manifest is immutable and stale evidence cannot debit newer genuine stock", () => {
  const h = fixture();
  h.pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  const plan = manifest(h.pool), tampered = structuredClone(plan); tampered.rows[0].proposedDebit--;
  assert.throws(() => apply(h.pool, tampered), /MANIFEST_INVALID/);
  assert.throws(() => apply(h.pool, { ...plan, proposedDebit: plan.proposedDebit + 1 }), /MANIFEST_INVALID/);
  h.pool.credit(supply(mineral.typeID, 1, "new-mined-stock"));
  const before = copyCache(h);
  assert.throws(() => apply(h.pool, plan), /REVIEW_STALE/);
  assert.deepEqual(copyCache(h), before);
});

function openingSalvage(pool) {
  pool.grantOnce({ ...supply(salvage.typeID, 100, `faction-salvage-start:v1:${owner.factionID}`),
    authority: "faction-starting-salvage" });
}
function replaceWithGenuineSalvage(pool) {
  const spent = supply(salvage.typeID, 100, "spend-free-salvage");
  pool.reserve(spent); pool.consume(spent);
  pool.credit({ ...supply(salvage.typeID, 100, "genuine-salvage"), authority: "salvage-job" });
}
function refuseCallerFreshness(pool, reviewed) {
  assert.throws(() => applyReviewedCleanup({ resources: pool, reviewed, current: reviewed, enabled: true }), /REVIEW_STALE/);
  assert.throws(() => pool.cleanupMaterialsOnce(reviewed, { current: reviewed, enabled: true }), /REVIEW_STALE/);
  assert.equal(pool.getMaterialCleanup(reviewed.cleanupID), null);
}
// Astra finding 1, 3 October 2026: a balance-only check accepted the stale
// reviewed manifest as "current" and removed all 100 genuine salvage units.
test("both mutation entry points reject equal-quantity free-to-genuine substitution with a stale current manifest", () => {
  const h = fixture(); openingSalvage(h.pool);
  const reviewed = manifest(h.pool); assert.equal(reviewed.proposedDebit, 100);
  replaceWithGenuineSalvage(h.pool);
  assert.equal(manifest(h.pool).proposedDebit, 0);
  assert.equal(h.pool.available(owner.factionID, salvage.typeID, 10), 100);
  const before = copyCache(h);
  refuseCallerFreshness(h.pool, reviewed);
  assert.deepEqual(copyCache(h), before, "refusal changes no balance, custody, receipt or cleanup marker");
  assert.equal(h.restart().available(owner.factionID, salvage.typeID, 10), 100);
});
test("cleanup validates staged stock, custody and receipts inside an enclosing ledger transaction", () => {
  const h = fixture(); openingSalvage(h.pool);
  const reviewed = manifest(h.pool);
  h.pool.transaction(() => {
    replaceWithGenuineSalvage(h.pool);
    assert.equal(h.pool.available(owner.factionID, salvage.typeID, 10), 100);
    assert.equal(manifest(h.pool).digest, reviewed.digest, "the public detached snapshot does not see uncommitted changes");
    refuseCallerFreshness(h.pool, reviewed);
  });
  assert.equal(manifest(h.pool).proposedDebit, 0);
  assert.equal(h.pool.available(owner.factionID, salvage.typeID, 10), 100);
  assert.equal(h.restart().getMaterialCleanup(reviewed.cleanupID), null);
});
test("a custody transition with unchanged availability invalidates the reviewed cleanup", () => {
  const h = fixture(); openingSalvage(h.pool);
  const fit = { ...supply(salvage.typeID, 10, "fit-custody"), actorID: "synthetic-custody", shipTypeID: 999 };
  h.pool.reserve(fit);
  const reviewed = manifest(h.pool); h.pool.issue(fit);
  assert.equal(h.pool.available(owner.factionID, salvage.typeID, 10), 90);
  const before = copyCache(h); refuseCallerFreshness(h.pool, reviewed);
  assert.deepEqual(copyCache(h), before);
});
test("expired generation receipts invalidate cleanup without a stock or custody change", () => {
  const h = fixture();
  const accrual = { corporationID: owner.corporationID, stationID: 10, source: "planetary:v1", intervalMs: 60000,
    items: [{ typeID: planetary.typeID, quantity: 10, cap: 5000 }] };
  h.pool.accrue({ ...accrual, nowMs: 1000 }); h.pool.accrue({ ...accrual, nowMs: 61000 });
  const reviewed = manifest(h.pool); assert.equal(reviewed.proposedDebit, 10);
  for (const [id, row] of h.cache) if (row.kind === "generated") h.cache.delete(id);
  const before = copyCache(h); refuseCallerFreshness(h.pool, reviewed);
  assert.deepEqual(copyCache(h), before); assert.equal(h.pool.available(owner.factionID, planetary.typeID, 10), 10);
});
test("cleanup obtains fresh market receipts from the ledger dependency and fails closed without that proof", () => {
  let market = structuredClone(marketAdjustments);
  const h = fixture({ readCleanupMarketAdjustments: () => market });
  h.pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  const reviewed = manifest(h.pool, market);
  market = []; const before = copyCache(h);
  refuseCallerFreshness(h.pool, reviewed); assert.deepEqual(copyCache(h), before);
  const { pool } = fixture({ withMarketReader: false });
  pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  refuseCallerFreshness(pool, manifest(pool));
  assert.equal(pool.available(owner.factionID, mineral.typeID, 10), 100);
});

test("interrupted writes roll back every debit; cached retries must complete their durability fence", () => {
  const h = fixture();
  h.pool.credit({ ...supply(mineral.typeID, 100, seedToken), authority: "market-custody-transfer" });
  const plan = manifest(h.pool), before = copyCache(h);
  h.failWrite("/factionMaterialCleanupByID/free-materials-v1");
  assert.throws(() => apply(h.pool, plan), /WRITE_FAILED/);
  assert.deepEqual(copyCache(h), before);
  h.failWrite(""); h.failFlush(true);
  assert.throws(() => apply(h.pool, plan), /disk unavailable/);
  assert.throws(() => h.pool.getMaterialCleanup(plan.cleanupID), /disk unavailable/);
  h.failFlush(false); assert.equal(apply(h.pool, plan).replayed, true);
  const pool = h.restart(); assert.equal(apply(pool, plan).replayed, true);
  assert.equal(pool.available(owner.factionID, mineral.typeID), 0);
  assert.equal(pool.listCustody().filter(op => op.authority === "operator-reviewed-free-material-cleanup").length, 1);
});
