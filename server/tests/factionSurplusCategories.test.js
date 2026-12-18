"use strict";
require("./helpers/testEnv")();
// b22 C3 section 4: a category allowlist decides what surplus sales list. b30: the switch and the tested allowlist
// (all five kinds) ship ON; an invalid or missing value handed to the stage still falls back to datacores only.
// Lane A (7 Dec 2026): the shipped list also names gas, salvage and planetary; the runtime lists them only while
// their own switches are on, so the shipped list is eight kinds while the b30 five keep shipping ON.
const test = require("node:test");
const assert = require("node:assert/strict");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const goods = {
  34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 },
  16272: { typeID: 16272, name: "Heavy Water", category: "ice_product", priceAnchor: 50 },
  2454: { typeID: 2454, name: "Hobgoblin I", category: "drone", priceAnchor: 3000 },
  99: { typeID: 99, name: "Datacore - Quantum Physics", category: "exotic", exoticLane: "datacore", priceAnchor: 29000 },
};
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: g => g?.category === "low_mineral" };

function fixture(categories, rows = []) {
  const calls = [], account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 };
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", orderID: "o" + calls.length, brokerFeeISK: 100 };
      calls.push(row); rows.push(row); onCreated?.(row); return row; },
    cancel: async orderID => { calls.push({ cancel: orderID }); const row = rows.find(r => r.orderID === orderID); if (row) row.status = "cancelled"; return true; } };
  const m = markets.createFactionMarkets({ state: {}, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
    surplusEnabled: true, balances: [], stations: [station], readBook: async () => ({ sells: [] }),
    ...(categories === undefined ? {} : { surplusCategories: categories }) });
  const review = (typeID, extra = {}) => m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID, quantity: 10 }, station, good: goods[typeID], valuation: goods[typeID].priceAnchor,
    available: 1000, mineral: { typeID, sellFloor: 30 }, ready: 1000, localFloor: 10, salePile: 40, ...extra });
  return { m, calls, review, rows };
}

test("4 fallback allowlist is ['datacore']: with surplus ON a mineral, ice and finished good list nothing, a datacore sale pile lists", async () => {
  const f = fixture(markets.surplusCategories(undefined)); // the fallback when the stage is handed no list
  for (const typeID of [34, 16272, 2454]) {
    const outcome = await f.review(typeID);
    assert.equal(outcome.blocker, "CATEGORY_NOT_ENABLED", "type " + typeID);
    assert.equal(outcome.handled, false);
  }
  assert.deepEqual(f.calls, [], "no listing, no fee");
  await f.review(99);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].typeID, 99);
  assert.equal(f.calls[0].quantity, 40);
});
test("4 an explicit allowlist opens the other categories one by one; [] lists nothing", async () => {
  const withMineral = fixture(["datacore", "mineral"]);
  await withMineral.review(34); await withMineral.review(16272);
  assert.deepEqual(withMineral.calls.map(call => call.typeID), [34], "mineral yes, ice still no");
  const all = fixture(["datacore", "mineral", "ice", "moon", "finished"]);
  await all.review(34); await all.review(16272); await all.review(2454);
  assert.deepEqual(all.calls.map(call => call.typeID), [34, 16272, 2454]);
  const none = fixture([]);
  await none.review(99); await none.review(34);
  assert.deepEqual(none.calls, []);
});
test("4 an open ask of a kind that is not allowed is CANCELLED (free) and not relisted (Market FINAL 9 Nov); an allowed kind keeps its ask", async () => {
  const DEFAULT = markets.surplusCategories(undefined);
  const open = () => [{ kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 10.5, remainingQuantity: 100, createdAtMs: 0 }];
  for (const list of [DEFAULT, []]) {
    const f = fixture(list, open());
    const outcome = await f.review(34);
    assert.deepEqual(f.calls, [{ cancel: "old" }], "cancel for " + JSON.stringify(list));
    assert.equal(outcome.handled, true);
    const after = fixture(list); // next pass, fresh indexes
    await after.review(34);
    assert.deepEqual(after.calls, [], "no relist while the kind is not enabled");
  }
  const kept = fixture(["mineral"], open());
  await kept.review(34);
  assert.deepEqual(kept.calls, [], "a healthy ask of an ALLOWED kind is left alone");
});
test("4 ON + [] fails closed: no new listing of any kind, datacore included; absent or invalid -> default", async () => {
  const none = fixture([]);
  for (const typeID of [99, 34, 16272, 2454]) await none.review(typeID);
  assert.deepEqual(none.calls, []);
  assert.deepEqual(markets.surplusCategories(undefined), ["datacore"]);
  for (const bad of ["datacore", [42], ["datacore", 42], ["bogus"], {}, null, 7]) {
    assert.deepEqual(markets.surplusCategories(bad), ["datacore"], "invalid " + JSON.stringify(bad));
  }
  assert.deepEqual(markets.surplusCategories([]), []);
});
test("4 normalisation: unknown names are ignored, duplicates collapse, [] stays []", () => {
  assert.deepEqual(markets.surplusCategories(["datacore", "mineral", "mineral", "bogus"]), ["datacore", "mineral"]);
  assert.deepEqual(markets.surplusCategories([]), [], "an empty list is a valid choice: nothing new sells");
});
test("4 config: the switch and the eight-kind allowlist ship in the schema, config/xeve.json and the loaded config", () => {
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  const section = json.livingEconomy || json;
  assert.equal(section.livingEconomyFactionSurplusSalesEnabled, true);
  assert.equal(section.livingEconomyFactionLegacySurplusSalesEnabled, false);
  assert.deepEqual(section.livingEconomyFactionSurplusCategories, ["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]);
  const config = require("../src/config");
  assert.deepEqual(config.livingEconomyFactionSurplusCategories, ["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]);
  assert.deepEqual(require("../src/config/schema/xeve").find(row => row.key === "livingEconomyFactionSurplusCategories").defaultValue,
    ["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]);
  assert.equal(config.livingEconomyFactionSurplusSalesEnabled, true);
  assert.equal(config.livingEconomyFactionSurplusBrokerFeeCapPercent, 1, "the 1% per-listing cap stays");
});
// #445: switching a category off cancels its open asks in ONE sale pass (a bounded sweep), not only when the
// round-robin review next reaches each target.
test("445 sweepDisallowed cancels every open ask of a disabled kind up to the per-pass limit, bounded, free, restart-safe", async () => {
  const open = (orderID, typeID) => ({ kind: "sell", status: "open", orderID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID, price: 10.5, remainingQuantity: 100, createdAtMs: 0, brokerFeeISK: 0 });
  const rows = () => [open("m1", 34), open("i1", 16272), open("f1", 2454), open("d1", 99), open("m2", 34)];
  const f = fixture(["datacore"], rows());
  const first = await f.m.sweepDisallowed({ limit: 3 });
  assert.equal(first.cancelled, 3, "bounded by the limit");
  assert.deepEqual(f.calls.map(call => call.cancel), ["m1", "i1", "f1"], "disabled kinds only, datacore ask kept");
  assert.equal(f.calls.every(call => call.brokerFeeISK === undefined), true, "no fee row, no relist");
  // The next pass is a fresh factory over the persisted rows (a restart): it finishes the rest and stops.
  const next = fixture(["datacore"], f.rows.map(row => ({ ...row })));
  const second = await next.m.sweepDisallowed({ limit: 3 });
  assert.deepEqual(next.calls.map(call => call.cancel), ["m2"]);
  assert.equal(second.cancelled, 1);
  assert.equal((await fixture(["datacore"], next.rows).m.sweepDisallowed({ limit: 3 })).cancelled, 0, "idempotent when clean");
  const all = fixture(["datacore", "mineral", "ice", "moon", "finished"], rows());
  assert.equal((await all.m.sweepDisallowed({ limit: 3 })).cancelled, 0, "an allowed kind is never swept");
});
test("445 the default sweep limit is 32: 30 disabled asks are all gone after ONE pass; 40 asks -> 32 then 8", async () => {
  const many = count => Array.from({ length: count }, (_, i) => ({ kind: "sell", status: "open", orderID: "x" + i,
    corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, price: 10.5, remainingQuantity: 100, createdAtMs: 0 }));
  const thirty = fixture(["datacore"], many(30));
  assert.equal((await thirty.m.sweepDisallowed()).cancelled, 30);
  const forty = fixture(["datacore"], many(40));
  assert.equal((await forty.m.sweepDisallowed()).cancelled, 32, "bounded per pass");
  const rest = fixture(["datacore"], forty.rows.map(row => ({ ...row })));
  assert.equal((await rest.m.sweepDisallowed()).cancelled, 8, "the next pass finishes the rest");
});
test("445 a cancel that throws is reported and skipped; the sweep goes on and stays bounded; checkpoint runs per cancel", async () => {
  const open = (orderID, typeID) => ({ kind: "sell", status: "open", orderID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID, price: 10.5, remainingQuantity: 100, createdAtMs: 0 });
  const f = fixture(["datacore"], [open("bad", 34), open("a", 34), open("b", 2454)]);
  const realCancel = f.m.sweepDisallowed; assert.ok(realCancel);
  const failures = [], marks = [];
  const exchange = { list: () => f.rows, cancel: async id => { if (id === "bad") throw new Error("market down"); f.calls.push({ cancel: id }); } };
  const m = markets.createFactionMarkets({ state: {}, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => null, treasuryEnabled: false,
    surplusEnabled: true, balances: [], stations: [station], readBook: async () => ({ sells: [] }), surplusCategories: ["datacore"] });
  const out = await m.sweepDisallowed({ onError: (row, error) => failures.push([row.orderID, error.message]), checkpoint: () => marks.push(1) });
  assert.deepEqual(failures, [["bad", "market down"]]);
  assert.deepEqual(f.calls.map(call => call.cancel), ["a", "b"], "the rest still cancel");
  assert.equal(out.cancelled, 2); assert.equal(out.attempted, 3); assert.equal(marks.length, 3);
  const capped = await m.sweepDisallowed({ limit: 1, onError: () => {} });
  assert.equal(capped.attempted, 1, "failed attempts spend the bound");
});
test("445 the sweep yields at the work-budget checkpoint before every cancel and still finishes 30 asks in one pass", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ kind: "sell", status: "open", orderID: "y" + i, corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 34, price: 10.5, remainingQuantity: 100, createdAtMs: 0 }));
  const f = fixture(["datacore"], rows);
  let yields = 0, cancelsAtYield = [];
  const checkpoint = async () => { cancelsAtYield.push(f.calls.length); yields++; await new Promise(resolve => setImmediate(resolve)); };
  const out = await f.m.sweepDisallowed({ checkpoint });
  assert.equal(out.cancelled, 30);
  assert.equal(yields, 30, "one checkpoint per cancel");
  assert.deepEqual(cancelsAtYield, Array.from({ length: 30 }, (_, i) => i), "each yield comes before its cancel, work resumes after it");
});
