"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { buildCleanupManifest } = require("../src/_secondary/factionMaterialCleanup");
const rollup = require("../src/_secondary/factionCustodyRollup");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const mineral = goods.find(good => good.name === "Tritanium");
const owner = EMPLOYERS.find(employer => employer.factionID === 500003);
const DAY = 24 * 60 * 60 * 1000, NOW = 10 * DAY;

function fixture() {
  const cache = new Map();
  const copy = row => row == null ? row : structuredClone(row);
  const pool = createFactionResources({ read: id => {
    if (cache.has(id)) return copy(cache.get(id));
    const rows = [...cache].filter(([key]) => key.startsWith(id + "/"));
    return rows.length ? Object.fromEntries(rows.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
  }, write: (id, row) => { cache.set(id, copy(row)); return true; },
  remove: id => { cache.delete(id); return true; }, authorize: () => true, flush: () => {}, now: () => NOW });
  cache.set("/factionUsageBootstrap", { revision: 2 });
  return { pool, cache };
}
const supply = (token, quantity, { stationID = 10, nowMs = DAY, ...extra } = {}) => ({ corporationID: owner.corporationID,
  factionID: owner.factionID, stationID, token, nowMs, items: [{ typeID: mineral.typeID, quantity }], ...extra });
const consume = (pool, details) => { pool.reserve(details); pool.consume(details); };
const custodyTokens = cache => [...cache].filter(([key]) => key.startsWith("/factionCustodyByID/")).map(([, row]) => row.token).sort();
const compact = (pool, live = new Set(), extra = {}) => pool.compactCustody({
  nowMs: NOW, minAgeMs: DAY, maxOperations: 100, sourceLive: (collection, id) => live.has(id), ...extra });

test("only economy job tokens name a source record; grants, fits and freight never do", () => {
  const cases = [
    ["LER-REPRO-000042:ore:1230", "reprocessingRuns", "LER-REPRO-000042"],
    ["LER-REPRO-000042:mineral:34:r2", "reprocessingRuns", "LER-REPRO-000042"],
    [`LER-REPRO-000159:correction:v1:${"ab".repeat(32)}:mineral:35`, "reprocessingRuns", "LER-REPRO-000159"],
    ["living-industry-v2:1792402453092:1792402500000:LEI-00002874:60003760:587:input:34", "industryJobs", "LEI-00002874"],
    ["living-industry:1792402453092:LEI-00000001:60003760:output:587", "industryJobs", "LEI-00000001"],
    ["LEM-living_flight_0046:mining:1792402454539:000028:refine:1230", "miningDeposits", "LEM-living_flight_0046:mining:1792402454539:000028"],
    ["LEM-CUSTODY-7:ore:1230:r1", "miningDeposits", "LEM-CUSTODY-7"],
    ["pirate-ore:LEM-living_flight_9:mining:1:2", "miningDeposits", "LEM-living_flight_9:mining:1:2"],
    ["pirate-ore:LEM-living_flight_9:mining:1:2:refine-surplus:v1", "miningDeposits", "LEM-living_flight_9:mining:1:2"],
  ];
  for (const [token, collection, id] of cases) assert.deepEqual(rollup.sourceOf(token), { collection, id }, token);
  for (const token of ["pilot-genesis:living_actor_1", "pilot-mining-kit:v1:living_actor_1:ice", "fit-recovery:1:living_actor_1",
    "LEF-12-abcdef01", "living_actor_1:0:jita_escort_standard_merlin_v1", "faction-market:500003:1:1000",
    "LEM-living_flight_9:mining:1:2", "gas-deposit:OTHER-1", "exotic:500003:datacore:4", "", null]) {
    assert.equal(rollup.sourceOf(token), null, String(token));
  }
});

test("compaction folds finished economy rows whose source is gone and leaves stock and every other row alone", () => {
  const { pool, cache } = fixture();
  pool.credit(supply("LER-REPRO-000042:mineral:34", 40));
  consume(pool, supply("LER-REPRO-000042:ore:1230", 15));
  pool.credit(supply("living-industry-v2:1:2:LEI-00000009:10:587:output:34", 25, { stationID: 20 }));
  pool.credit(supply("LER-REPRO-000007:mineral:34", 5));                       // run still live
  pool.credit(supply("LER-REPRO-000050:mineral:34", 6, { nowMs: NOW - 60 }));  // younger than the floor
  pool.credit(supply("pilot-genesis:living_actor_1", 3, { authority: "living-universe-genesis" }));
  const trip = supply("LEF-12-abcdef01", 4, { destinationStationID: 20 });
  pool.transfer(trip); pool.settleTransfer({ ...trip, delivered: true });
  const before = [10, 20].map(station => pool.available(owner.factionID, mineral.typeID, station));

  const result = compact(pool, new Set(["LER-REPRO-000007"]));

  assert.equal(result.folded, 3);
  assert.deepEqual(custodyTokens(cache), ["LEF-12-abcdef01", "LER-REPRO-000007:mineral:34",
    "LER-REPRO-000050:mineral:34", "pilot-genesis:living_actor_1"]);
  assert.deepEqual([10, 20].map(station => pool.available(owner.factionID, mineral.typeID, station)), before);
  const totals = Object.fromEntries(pool.snapshot().custodyRollup.map(row => [row.stationID, row]));
  assert.deepEqual([totals[10].credited, totals[10].consumed, totals[10].operations], [40, 15, 2]);
  assert.deepEqual([totals[20].credited, totals[20].consumed, totals[20].operations], [25, 0, 1]);
  assert.equal(compact(pool, new Set(["LER-REPRO-000007"])).folded, 0, "a second pass finds nothing new");
});

test("the refinery run floor survives its rows and receipts being gone", () => {
  const { pool, cache } = fixture();
  pool.credit(supply("LER-REPRO-000042:mineral:34", 40));
  pool.credit(supply("LER-REPRO-000007:mineral:34", 5));
  compact(pool, new Set(["LER-REPRO-000007"]));
  for (const key of [...cache.keys()]) if (key.startsWith("/factionReceiptsByID/")) cache.delete(key);
  assert.equal(pool.reprocessingRunNumberFloor(), 43);
});

test("nothing folds until legacy usage has been imported from raw custody", () => {
  const { pool, cache } = fixture();
  cache.set("/factionUsageBootstrap", { revision: 1 });
  pool.credit(supply("LER-REPRO-000042:mineral:34", 40));
  assert.deepEqual(compact(pool), { folded: 0, skipped: "usage-bootstrap-pending" });
  assert.deepEqual(custodyTokens(cache), ["LER-REPRO-000042:mineral:34"]);
});

test("one pass folds at most its bound and the next pass continues", () => {
  const { pool, cache } = fixture();
  for (let run = 1; run <= 5; run++) pool.credit(supply(`LER-REPRO-00000${run}:mineral:34`, run));
  assert.equal(compact(pool, new Set(), { maxOperations: 2 }).folded, 2);
  assert.equal(custodyTokens(cache).length, 3);
  assert.equal(compact(pool, new Set(), { maxOperations: 2 }).folded, 2);
  assert.equal(compact(pool, new Set(), { maxOperations: 2 }).folded, 1);
  assert.equal(custodyTokens(cache).length, 0);
  assert.equal(pool.snapshot().custodyRollup[0].credited, 15);
  assert.throws(() => compact(pool, new Set(), { maxOperations: 0 }), /CUSTODY_ROLLUP_BOUNDS_REQUIRED/);
});

test("material cleanup reaches the same verdict from folded totals as from the rows", () => {
  const { pool } = fixture();
  const seedToken = `faction-market:${owner.factionID}:1:1000`;
  const market = [
    { adjustment_id: `living-economy:auto-regional-stock:v1:10:${mineral.typeID}`, station_id: 10,
      type_id: mineral.typeID, delta_quantity: 100, quantity_after: 100, applied_at: "2026-10-03T00:00:00Z" },
    { adjustment_id: seedToken, station_id: 10, type_id: mineral.typeID,
      delta_quantity: -100, quantity_after: 0, applied_at: "2026-10-03T00:00:01Z" }];
  pool.credit({ ...supply(seedToken, 100, { stationID: 30 }), authority: "market-custody-transfer" });
  pool.credit(supply("LER-REPRO-000042:mineral:34", 40));
  consume(pool, supply("living-industry-v2:1:2:LEI-00000009:10:587:input:34", 25));
  const verdict = () => buildCleanupManifest({ snapshot: pool.snapshot(), marketAdjustments: market, goods, atMs: NOW })
    .rows.map(({ sourceReceipts, ...row }) => row);
  const before = verdict();
  assert.equal(compact(pool).folded, 2);
  assert.deepEqual(verdict(), before);

  const snapshot = pool.snapshot();
  const digest = rows => buildCleanupManifest({ snapshot: { ...snapshot, custodyRollup: rows }, marketAdjustments: market, goods, atMs: NOW }).evidenceDigest;
  const { custodyRollup, ...withoutRollup } = snapshot;
  assert.equal(digest([]), buildCleanupManifest({ snapshot: withoutRollup, marketAdjustments: market, goods, atMs: NOW }).evidenceDigest,
    "an empty rollup leaves earlier reviews' digest unchanged");
  assert.notEqual(digest(custodyRollup), digest([]));
});
