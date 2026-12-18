"use strict";
// b24 (market review, pre-existing b23 fault): a faction bid followed a PLAYER bid x1.0025 with no cap against the
// good's reference (anchor) price. A player could post a 1-unit bid at 50x anchor, the faction bid ~50x for up to
// 25M ISK (100M at a hub), and the player sold their own goods into it, every review. The ordinary faction bid is
// now never above max(anchor, 0.98 x the lowest NON-PLAYER ask: NPC seed line or faction ask) and still below 0.98 x
// the best ask (ruling B: bait-proof, keeps following scarcity); war bids keep their own <= max-premium x anchor ceiling.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

const compute = procurement._testing.computeCompetitivePrice;
const good = { priceAnchor: 100 };
const bait = { source: "player", price: 5_000 }; // a 1-unit player bid at 50x anchor

test("no ask in the region: a 50x-anchor player bid cannot lift the faction bid above the anchor", () => {
  assert.equal(compute({ buys: [bait], sells: [] }, good), 100);
});

test("an ask in the region: the bid stays under min(anchor, 0.98 x best ask), also against a bid above the ask", () => {
  assert.equal(compute({ buys: [bait], sells: [{ price: 90 }] }, good), 88.2, "0.98 x 90");
  // The two-sided bait: the player's own ask at 50x too. The ask cap alone would allow 0.98 x 5,000.
  assert.equal(compute({ buys: [bait], sells: [{ price: 5_000 }] }, good), 100, "the anchor cap still holds");
  assert.equal(compute({ buys: [bait], sells: [{ price: 5_000, source: "player" }] }, good), 100,
    "a player ask never raises the cap");
});

test("scarce region: an NPC seed or faction ask above the anchor lets the bid follow, up to 0.98 x that ask", () => {
  assert.equal(compute({ buys: [bait], sells: [{ price: 160, source: "seed" }] }, good), 156.8, "0.98 x 1.6 x anchor");
  assert.equal(compute({ buys: [bait], sells: [{ price: 160, source: "living_station" }] }, good), 156.8);
  assert.equal(compute({ buys: [], sells: [{ price: 160, source: "seed" }] }, good), 131.2, "0.82 x seed ask, as in b23");
  // A player ask at 5,000 next to a seed line at 160 changes nothing: the lowest non-player ask sets the cap.
  assert.equal(compute({ buys: [bait], sells: [{ price: 5_000, source: "player" }, { price: 160, source: "seed" }] }, good),
    156.8);
  // A cheaper player ask still caps below it, as before.
  assert.equal(compute({ buys: [bait], sells: [{ price: 120, source: "player" }, { price: 160, source: "seed" }] }, good),
    117.6, "0.98 x the best ask");
});

test("unchanged under the anchor: ordinary bids follow the player bid and the ask as before", () => {
  assert.equal(compute({ buys: [{ source: "player", price: 70 }], sells: [{ price: 120 }] }, good), 70.18);
  assert.equal(compute({ buys: [], sells: [{ price: 120 }] }, good), 98.4, "0.82 x ask");
  assert.equal(compute({ buys: [], sells: [] }, good), 100, "empty book: the anchor");
});

test("a war (priority) bid keeps its own ceiling: never above the max premium x anchor, whatever the bait", async t => {
  const owner = EMPLOYERS.find(e => e.specialty === "industry");
  const NOW = 1_800_000_000_000, CASH = 10_000_000_000;
  const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { 34: 50_000_000 }, quantities: { 34: 50_000_000 } }] }] };
  const view = stationView(base, policy), tritanium = catalog.getGood(34);
  const inputs = catalog.PROCUREMENT_INPUT_GOODS, placed = [];
  catalog.PROCUREMENT_INPUT_GOODS = [tritanium];
  t.mock.method(marketDaemonClient, "call", async (method, input) => {
    if (method === "GetOrders") return { buys: [{ source: "player", price: tritanium.priceAnchor * 50 }], sells: [] };
    if (method === "PlaceOrder") { placed.push(input); return { order_id: "101" }; }
    throw Error("unexpected market call " + method);
  });
  const account = { factionID: owner.factionID, cashISK: CASH, escrowISK: 0, createdAtMs: NOW, updatedAtMs: NOW,
    lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: NOW, baseline: { cashCents: CASH * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: NOW, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
  const state = { metrics: {}, procurement: { corporations: {}, factions: { [owner.factionID]: account },
    factionInitialFundingAllowed: false } };
  try {
    await procurement.review(state, new Map(), () => ({ quantity: 0 }), () => {}, NOW, {
      stations: [view], forceReview: true, checkpoint() {}, reportFailure(_s, _i, error) { throw error; },
      priorityRequirements: [{ stationID: view.stationID, corporationID: owner.corporationID, typeID: 34,
        remainingQuantity: 1_000_000, demandCreatedAtMs: NOW - 100 * 3_600_000 }] });
    assert.equal(placed.length, 1);
    const ceiling = Math.round(tritanium.priceAnchor * 1.5 * 100) / 100;
    assert.ok(placed[0].price <= ceiling, `war bid ${placed[0].price} <= 1.5 x anchor ${ceiling}`);
  } finally { catalog.PROCUREMENT_INPUT_GOODS = inputs; }
});
