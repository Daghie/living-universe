"use strict";

// b23 C2: phantom price-follow, the pure rule and the event queue bounds
// (spec internal-docs/reviewers/market/SPEC-b23-C2-phantom-price-follow-DRAFT-20261109.md, rows F1, F4, F8, F10, B2).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { orderEventOf, capOf, followPrice, floorCents, readFollowConfig, createFollowQueue, FOLLOW_KEYS } = require(path.join(base, "follow"));
const { policyFromConfig } = require(path.join(base, "policy"));

const M = 0.05;

test("F1: the cap is 5% under the best bid and the best ask, rounded down to cents; none means no cap", () => {
  assert.equal(capOf({ bestBid: null, bestAsk: null, margin: M }), null);
  assert.equal(capOf({ bestBid: 100, bestAsk: null, margin: M }), 95);
  assert.equal(capOf({ bestBid: null, bestAsk: 80, margin: M }), 76);
  assert.equal(capOf({ bestBid: 100, bestAsk: 80, margin: M }), 76, "both: the lower one");
  assert.equal(capOf({ bestBid: 10.07, bestAsk: null, margin: M }), 9.56, "9.5665 rounds DOWN");
  for (const bid of [0.02, 0.07, 1, 3.33, 99.99, 1234.57, 1e9]) {
    const cap = capOf({ bestBid: bid, bestAsk: null, margin: M });
    assert.ok(cap < bid, `strictly under the bid ${bid}`);
    assert.ok(Math.abs(cap * 100 - Math.round(cap * 100)) < 1e-6, "whole cents");
  }
  assert.equal(floorCents(94.999), 94.99);
  assert.equal(floorCents(94.99999999999), 95, "float noise is not a cent");
  assert.equal(floorCents(100 * 0.95), 95);
  assert.equal(floorCents(95.00000000001), 95);
});

test("F1: effective price = min(own, cap); no cap leaves the own price", () => {
  assert.deepEqual(followPrice({ own: 50, rolled: 50, cap: null, withdrawShare: 0.5 }), { price: 50, withdrawn: false });
  assert.deepEqual(followPrice({ own: 50, rolled: 50, cap: 60, withdrawShare: 0.5 }), { price: 50, withdrawn: false });
  assert.deepEqual(followPrice({ own: 50, rolled: 50, cap: 40, withdrawShare: 0.5 }), { price: 40, withdrawn: false });
  assert.deepEqual(followPrice({ own: 40, rolled: 50, cap: 45, withdrawShare: 0.5 }), { price: 40, withdrawn: false }, "a decayed price under the cap stays");
});

test("F8: a cap under withdrawShare x rolled withdraws the row; withdrawShare 0 always follows down", () => {
  assert.deepEqual(followPrice({ own: 100, rolled: 100, cap: 50, withdrawShare: 0.5 }), { price: 50, withdrawn: false }, "at the share it follows");
  assert.deepEqual(followPrice({ own: 100, rolled: 100, cap: 49.99, withdrawShare: 0.5 }), { price: null, withdrawn: true });
  assert.deepEqual(followPrice({ own: 100, rolled: 100, cap: 1, withdrawShare: 0 }), { price: 1, withdrawn: false });
});

test("B2: a cheap unit price rounds down to cents; a cap under 0.01 withdraws the row even with withdrawShare 0", () => {
  assert.equal(capOf({ bestBid: 0.02, bestAsk: null, margin: M }), 0.01);
  assert.equal(capOf({ bestBid: 0.01, bestAsk: null, margin: M }), 0, "0.0095 rounds down to 0");
  assert.deepEqual(followPrice({ own: 0.5, rolled: 0.5, cap: 0, withdrawShare: 0 }), { price: null, withdrawn: true });
  assert.deepEqual(followPrice({ own: 0.5, rolled: 0.5, cap: 0.01, withdrawShare: 0 }), { price: 0.01, withdrawn: false });
});

test("config: defaults, ranges and invalid -> default (no clamp); the switch is off in code", () => {
  const plain = readFollowConfig({});
  assert.deepEqual(plain, { enabled: false, margin: 0.05, minDepthIsk: 1_000_000, withdrawShare: 0.5, typesPerTick: 256, recheckMs: 6 * 3_600_000 });
  const custom = readFollowConfig({ phantomBidsPriceFollowEnabled: true, phantomBidsFollowMarginPercent: 10, phantomBidsFollowMinDepthIsk: 0,
    phantomBidsFollowWithdrawShare: 0, phantomBidsFollowTypesPerTick: 16, phantomBidsFollowRecheckHours: 48 });
  assert.deepEqual(custom, { enabled: true, margin: 0.1, minDepthIsk: 0, withdrawShare: 0, typesPerTick: 16, recheckMs: 48 * 3_600_000 });
  const bad = readFollowConfig({ phantomBidsPriceFollowEnabled: "yes", phantomBidsFollowMarginPercent: 26, phantomBidsFollowMinDepthIsk: -1,
    phantomBidsFollowWithdrawShare: 1.5, phantomBidsFollowTypesPerTick: 513, phantomBidsFollowRecheckHours: 0 });
  assert.deepEqual(bad, plain, "out of range -> default, never clamped");
  assert.deepEqual(Object.keys(FOLLOW_KEYS).sort(), ["margin", "minDepthIsk", "recheckHours", "typesPerTick", "withdrawShare"]);
  assert.deepEqual(policyFromConfig({ phantomBidsPriceFollowEnabled: true }).follow.enabled, true, "the policy carries the follow config");
  assert.equal(policyFromConfig({}).follow.enabled, false);
});

test("F4/F10: events only for listed (region, type), min depth applied, dedup, cap with a counted overflow", () => {
  const warnings = [];
  const queue = createFollowQueue({ capacity: 3, minDepthIsk: 1_000_000, log: { warn: (m) => warnings.push(m) } });
  const listed = new Set(["1:34", "1:35", "1:36", "1:37", "2:34"]);
  queue.setListed((regionID, typeID) => listed.has(`${regionID}:${typeID}`));
  assert.equal(queue.note({ regionID: 1, typeID: 99, bid: true, price: 1e6, quantity: 10 }, 0), false, "not listed by phantom");
  assert.equal(queue.note({ regionID: 1, typeID: 34, bid: true, price: 999_999, quantity: 1 }, 0), false, "under min depth");
  assert.equal(queue.note({ regionID: 1, typeID: 34, bid: true, price: 1_000_000, quantity: 1 }, 0), true, "at min depth");
  queue.note({ regionID: 1, typeID: 34, bid: true, price: 2_000_000, quantity: 1 }, 0);
  queue.note({ regionID: 1, typeID: 34, bid: false, price: 3_000_000, quantity: 1 }, 0);
  queue.note({ regionID: 1, typeID: 34, bid: false, price: 2_500_000, quantity: 1 }, 0);
  assert.equal(queue.size(), 1, "dedup by (region, type)");
  assert.deepEqual(queue.pendingOf(1, 34), { maxBid: 2_000_000, minAsk: 2_500_000 }, "keeps the max bid and the min ask");
  queue.note({ regionID: 1, typeID: 35, bid: true, price: 2e6, quantity: 1 }, 0);
  queue.note({ regionID: 2, typeID: 34, bid: true, price: 2e6, quantity: 1 }, 0);
  assert.equal(queue.note({ regionID: 1, typeID: 36, bid: true, price: 2e6, quantity: 1 }, 0), false, "full");
  queue.note({ regionID: 1, typeID: 37, bid: true, price: 2e6, quantity: 1 }, 1000);
  assert.equal(queue.size(), 3);
  assert.equal(queue.dropped(), 2, "every overflow is counted");
  assert.equal(warnings.length, 1, "logged once per hour");
  queue.note({ regionID: 1, typeID: 37, bid: true, price: 2e6, quantity: 1 }, 3_600_001);
  assert.equal(warnings.length, 2);
  // Oldest first, one region per batch, at most `limit` types.
  const batch = queue.take(1);
  assert.equal(batch.regionID, 1);
  assert.deepEqual(batch.typeIDs, [34]);
  const next = queue.take(10);
  assert.deepEqual([next.regionID, next.typeIDs], [1, [34, 35]], "the batch's region, oldest first; taken entries stay pending until done");
  // An event that arrives while its batch is being read stays queued: the read may predate it.
  queue.note({ regionID: 1, typeID: 35, bid: true, price: 3e6, quantity: 1 }, 2000);
  queue.done(next);
  assert.equal(queue.pendingOf(1, 34), null);
  assert.deepEqual(queue.pendingOf(1, 35), { maxBid: 3e6, minAsk: null });
  const third = queue.take(10);
  assert.deepEqual([third.regionID, third.typeIDs], [1, [35]]);
});

test("events: player and faction PlaceOrder/ModifyOrder become (region, type) events; other sources do not", () => {
  const placed = { order_id: "1", region_id: 10000002, solar_system_id: 1, station_id: 2, type_id: 34 };
  assert.deepEqual(orderEventOf("PlaceOrder", { bid: true, price: 5, quantity: 10, source: "player", type_id: 34 }, placed),
    { regionID: 10000002, typeID: 34, bid: true, price: 5, quantity: 10 });
  assert.deepEqual(orderEventOf("PlaceOrder", { bid: true, price: 5, quantity: 10, source: "living_economy" }, placed).bid, true);
  assert.deepEqual(orderEventOf("PlaceOrder", { bid: false, price: 6, quantity: 10, source: "living_station" }, placed).bid, false);
  assert.equal(orderEventOf("PlaceOrder", { bid: true, price: 5, quantity: 10, source: "living_station" }, placed), null, "not a bid source");
  assert.equal(orderEventOf("PlaceOrder", { bid: false, price: 5, quantity: 10, source: "living_economy" }, placed), null, "not an ask source");
  assert.deepEqual(orderEventOf("ModifyOrder", { order_id: "1", new_price: 7 },
    { region_id: 10000002, type_id: 35, bid: true, price: 7, vol_remaining: 3, state: "open" }),
  { regionID: 10000002, typeID: 35, bid: true, price: 7, quantity: 3 });
});

test("the market daemon client hands every committed order write to the observer, and an observer error never fails the call", async () => {
  const { MarketDaemonClient, setOrderWriteObserver } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
  const client = new MarketDaemonClient({});
  client.ensureConnected = async () => {};
  client._ensureCompatible = async () => true;
  client._sendRequest = async (method) => ({ method, region_id: 1, type_id: 34 });
  const seen = [];
  setOrderWriteObserver((method, params, result) => { seen.push(method); throw new Error("observer bug"); });
  try {
    assert.equal((await client.call("PlaceOrder", { bid: true })).method, "PlaceOrder");
    await client.call("ModifyOrder", {});
    await client.call("GetOrders", {});
    assert.deepEqual(seen, ["PlaceOrder", "ModifyOrder"]);
  } finally {
    setOrderWriteObserver(null);
  }
});
