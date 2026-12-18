"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { rates } = require("../src/_secondary/factionResourceUsage");
const policyConfig = require("../src/_secondary/mineralReserveConfig");
function harness() {
  const cache = new Map(); let disk = new Map(), failed = false, afterFlush = false;
  const clone = value => value == null ? value : structuredClone(value);
  const deps = {
    read: id => cache.has(id) ? clone(cache.get(id)) : Object.fromEntries([...cache]
      .filter(([key]) => key.startsWith(id + "/")).map(([key, value]) => [key.slice(id.length + 1), clone(value)])),
    write: (id, value) => { cache.set(id, clone(value)); return true; }, remove: id => cache.delete(id),
    flush() { if (failed && !afterFlush) throw Error("flush refused");
      disk = new Map([...cache].map(([id, value]) => [id, clone(value)])); if (failed) throw Error("reply lost"); },
    authorize: () => true, now: () => 1000,
  };
  // Parent reads return null for an absent scalar, an object for collections.
  const read = deps.read; deps.read = id => { const value = read(id); return Object.keys(value || {}).length ? value : null; };
  return { cache, pool: createFactionResources(deps), fail(value, after = false) { failed = value; afterFlush = after; },
    restart() { cache.clear(); for (const [id, value] of disk) cache.set(id, clone(value)); return createFactionResources(deps); } };
}
const deposit = { corporationID: 98190102, stationID: 10, token: "ore-refining", items: [{ typeID: 34, quantity: 100 }] };
const input = { ...deposit, token: "industry-1-input", items: [{ typeID: 34, quantity: 30 }], reason: "NPC industry input reservation industry-1" };
test("all nine factions share schema and clamped integer strategic floors", () => {
  const defaults = policyConfig.settings();
  assert.deepEqual(policyConfig.MINERALS.map(row => defaults["strategic" + row.name]),
    [500_000_000, 500_000_000, 200_000_000, 50_000_000, 12_000_000, 5_000_000, 5_000_000, 500_000]);
  assert.equal(defaults.workingDays, 3); assert.equal(defaults.burstShips, 24);
  assert.equal(policyConfig.settings({ livingEconomyStrategicTritanium: Infinity }).strategicTritanium, 500_000_000);
  assert.equal(policyConfig.settings({ livingEconomyStrategicTritanium: -1 }).strategicTritanium, 0);
  assert.equal(policyConfig.settings({ livingEconomyStrategicTritanium: 1e12 }).strategicTritanium, 10_000_000_000);
  for (const entry of policyConfig.schema) {
    assert.equal(entry.defaultValue, policyConfig.clamps[Object.keys(policyConfig.clamps).find(name => policyConfig.clamps[name].key === entry.key)].fallback);
  }
});
test("input commitment and refinery income record once through retry, partial batches and restart", () => {
  const h = harness(); h.pool.advanceUsageClock(1000); h.pool.advanceUsageClock(61_000);
  h.pool.credit({ ...deposit, reason: "Reprocessing yield run-1" });
  h.fail(true, true);
  assert.throws(() => h.pool.reserve(input), /reply lost/);
  h.fail(false); const pool = h.restart();
  assert.equal(pool.reserve(input).replayed, true); pool.consume(input); pool.reserve(input);
  const snapshot = pool.usageSnapshot(), row = snapshot.rows[0];
  assert.equal(rates(row, snapshot.clock.onlineMs).used, 30);
  assert.equal(rates(row, snapshot.clock.onlineMs).refined, 100);
  assert.equal(pool.available(500001, 34, 10), 70);
  // Transfers, grants, replacement equipment and returns never count as mineral burn.
  pool.credit({ ...deposit, token: "starting-stock" });
  assert.equal(rates(pool.usageSnapshot().rows[0], snapshot.clock.onlineMs).refined, 100);
});
test("restart and offline wall time add no online sample time", () => {
  const h = harness(); h.pool.advanceUsageClock(1000); h.pool.advanceUsageClock(61_000);
  const pool = h.restart(); pool.advanceUsageClock(900_000_000);
  assert.equal(pool.usageSnapshot().clock.onlineMs, 60_000);
  pool.advanceUsageClock(900_030_000); assert.equal(pool.usageSnapshot().clock.onlineMs, 90_000);
});
test("cancelled factory reservations are not consumption, and consumption is recorded at settlement", () => {
  const h = harness(); h.pool.advanceUsageClock(1000); h.pool.advanceUsageClock(61_000);
  h.pool.credit(deposit); h.pool.reserve(input);
  assert.equal(h.pool.usageSnapshot().rows.length, 0, "reserved material has not been used");
  h.pool.cancel(input);
  const pool = h.restart();
  assert.equal(pool.usageSnapshot().rows.length, 0, "cancel and restart do not create use");
  const next = { ...input, token: "consumed-input" };
  pool.reserve(next); h.fail(true, true);
  assert.throws(() => pool.consume(next), /reply lost/);
  h.fail(false); const recovered = h.restart();
  assert.equal(recovered.consume(next).replayed, true);
  assert.equal(rates(recovered.usageSnapshot().rows[0], 60_000).used, 30);
  assert.equal(recovered.available(500001, 34, 10), 70);
});
test("legacy bootstrap is resumable, preserves balances, and visits custody only once", async () => {
  const h = harness(); h.pool.credit(deposit); h.pool.reserve(input); h.pool.consume(input);
  const reserved = { ...input, token: "legacy-reserved" }, cancelled = { ...input, token: "legacy-cancelled" };
  h.pool.reserve(reserved); h.pool.reserve(cancelled); h.pool.cancel(cancelled);
  for (const [address, row] of h.cache) if (row?.token === reserved.token || row?.token === cancelled.token) {
    row.usageRevision = 1; h.cache.set(address, row);
  }
  h.cache.set("/factionUsageBootstrap", { revision: 1 });
  const [id, op] = [...h.cache].find(([id]) => id.startsWith("/factionCustodyByID/") && h.cache.get(id).token === input.token);
  delete op.usageRevision; h.cache.set(id, op);
  for (const [address, row] of h.cache) if (address.startsWith("/factionUsageByID/")) {
    row.buckets[0].used += 60; // v1 counted all three reservations.
    delete row.measurementRevision; h.cache.set(address, row);
  }
  for (let i = 0; i < 44_613; i++) h.cache.set("/factionCustodyByID/unrelated:" + i,
    { token: "unrelated:" + i, corporationID: 1, status: "issued", reason: "pilot-fit", items: [] });
  const before = h.pool.listBalances(); let checkpoints = 0;
  const result = await h.pool.bootstrapUsage({ async checkpoint() { checkpoints++; } });
  assert.equal(result.visited, 44_617); assert.equal(result.imported, 1); assert.ok(checkpoints >= 348);
  assert.equal(h.pool.usageSnapshot().rows[0].legacyUsed, 30);
  assert.equal(rates(h.pool.usageSnapshot().rows[0], 60000).used, 0, "old reservation-based rates are reset, not presented as measured use");
  assert.deepEqual(h.pool.listBalances(), before);
  const pool = h.restart(); assert.equal((await pool.bootstrapUsage()).visited, 0);
  assert.equal(pool.usageSnapshot().rows[0].legacyUsed, 30);
  pool.consume(reserved);
  assert.equal(rates(pool.usageSnapshot().rows[0], 60000).used, 30, "a reserved v1 input records use only when actually consumed after upgrade");
});
test("usage retention stays at 168 hourly buckets and failed stock debit records nothing", () => {
  const h = harness(); h.pool.advanceUsageClock(1000); h.pool.credit(deposit);
  assert.throws(() => h.pool.reserve({ ...input, items: [{ typeID: 34, quantity: 101 }] }), /STOCK_UNAVAILABLE/);
  assert.equal(h.pool.usageSnapshot().rows.length, 0);
  const row = { buckets: Object.fromEntries(Array.from({ length: 200 }, (_, hour) => [hour, { used: 1, refined: 2 }])) };
  assert.equal(rates(row, 199 * 3_600_000).used, 168);
});
