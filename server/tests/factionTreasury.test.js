"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const policy = require("../src/_secondary/factionMarkets/policy");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { fundTradingAccount, DAY_MS } = require("../src/space/npc/ambientTraffic/livingStationTradingFunding");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const owner = employers.EMPLOYERS.find(row => row.specialty === "industry");
const pirate = employers.EMPLOYERS.find(row => row.pirate);
const BILLION = 1_000_000_000;

function withConfig(values, run) {
  const config = require("../src/config");
  const old = Object.fromEntries(Object.keys(values).map(key => [key, config[key]]));
  Object.assign(config, values);
  return Promise.resolve().then(run).finally(() => Object.assign(config, old));
}

// #255 owner Q1: every faction gets 10 billion ISK once.
test("an existing world grants each faction treasury 10 billion once, recorded as opening money", async () => {
  await withConfig({ livingEconomyFactionOpeningGrantISK: 10 * BILLION }, () => {
    const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
    // An old world: balances from the old 20bn start, a held escrow, no ledger.
    let state = { procurement: { corporations: {}, factions: {
      [owner.factionID]: { factionID: owner.factionID, cashISK: 20 * BILLION, escrowISK: 250, startingCapitalISK: 20 * BILLION },
      [pirate.factionID]: { factionID: pirate.factionID, cashISK: 0, escrowISK: 0 } } } };
    assert.equal(procurement.grantOpeningToExistingAccounts(state, 1_000), 2);
    const account = state.procurement.factions[owner.factionID];
    assert.equal(account.cashISK, 30 * BILLION);
    assert.equal(account.escrowISK, 250, "escrow carries over untouched");
    assert.equal(account.ledger.sources.opening, 10 * BILLION * 100);
    assert.equal(account.ledger.legacy.cashISK, 20 * BILLION, "Q16: the old balance is kept and shown");
    assert.deepEqual(account.ledger.openingGrant, { receiptID: `faction-opening:${owner.factionID}`,
      amountISK: 10 * BILLION, grantedAtMs: 1_000, existingWorld: true });
    assert.equal(state.procurement.factions[pirate.factionID].cashISK, 10 * BILLION, "pirates are treasuries too");
    // A restart reloads the persisted account; the receipt stops a second grant.
    state = JSON.parse(JSON.stringify(state));
    assert.equal(procurement.grantOpeningToExistingAccounts(state, 2_000), 0);
    assert.equal(state.procurement.factions[owner.factionID].cashISK, 30 * BILLION);
    for (const row of Object.values(state.procurement.factions)) assert.equal(treasury.balance(row).balanced, true);
  });
  // A later change of the configured amount grants nothing more.
  await withConfig({ livingEconomyFactionOpeningGrantISK: 20 * BILLION }, () => {
    const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
    const state = { procurement: { corporations: {}, factions: { [owner.factionID]: { factionID: owner.factionID, cashISK: 5 } } } };
    procurement.grantOpeningToExistingAccounts(state, 1);
    assert.equal(procurement.grantOpeningToExistingAccounts(state, 2), 0);
    assert.equal(state.procurement.factions[owner.factionID].cashISK, 20 * BILLION + 5);
  });
});

// Owner Q14, 4 Oct evening: the opening grant replaces old genesis capital.
test("a new world grants only the opening money when each faction treasury is created, once", () => {
  const procurement = { corporations: {} };
  const sisters = employers.EMPLOYERS.filter(row => row.factionID === owner.factionID);
  const first = accounts.ensureAccount(procurement, sisters[0].corporationID, 50, 1, 10 * BILLION);
  assert.equal(first.cashISK, 10 * BILLION);
  assert.equal(first.ledger.sources.startingGrant, 0);
  assert.equal(first.ledger.sources.opening, 10 * BILLION * 100);
  assert.equal(first.ledger.openingGrant.existingWorld, false);
  for (const sister of sisters) assert.equal(accounts.ensureAccount(procurement, sister.corporationID, 50, 2, 10 * BILLION), first);
  assert.equal(first.cashISK, 10 * BILLION, "sister employers share one wallet and one grant");
  assert.equal(treasury.balance(first).balanced, true);
});

// #255 owner Q2: the war subsidy is off; the daily allowance stays as a reported source.
test("the war subsidy never mints money, even with station trading off", async () => {
  await withConfig({ livingEconomyStationTradingEnabled: false, livingEconomyProcurementEnabled: true,
    livingEconomyEnabled: true, livingEconomyFactionOpeningGrantISK: 0 }, async () => {
    const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
    const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
    const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
    const call = marketDaemonClient.call;
    const placed = [];
    marketDaemonClient.call = async (method, request) => {
      if (method === "GetOrders") return { buys: [], sells: [] };
      if (method === "PlaceOrder") { placed.push(request); return { order_id: String(placed.length) }; }
      throw Error(`unexpected ${method}`);
    };
    try {
      const station = { ...catalog.STATIONS[0], corporationID: owner.corporationID };
      const good = catalog.PROCUREMENT_INPUT_GOODS[0];
      const state = { metrics: { procurementOrdersPlaced: 0, procurementWarSubsidyISK: 0 } };
      procurement._testing.ensureCorporation(state, station, DAY_MS);
      const account = accounts.accountFor(state.procurement, owner.corporationID);
      account.cashISK = 0;
      await procurement.review(state, new Map(), () => ({ quantity: 0 }), null, DAY_MS, {
        stations: [station], forceReview: true, checkpoint: () => {},
        priorityRequirements: [{ stationID: station.stationID, corporationID: owner.corporationID,
          typeID: good.typeID, remainingQuantity: 100 }] });
      assert.equal(placed.length, 0, "a war order with no cash is not funded from nowhere");
      assert.equal(state.metrics.procurementWarSubsidyISK, 0);
      assert.equal(account.cashISK, 0);
      assert.equal(account.ledger.sources.warSubsidy, 0);
    } finally { marketDaemonClient.call = call; }
  });
});

test("the daily allowance is recorded as an explicit source and keeps the books balanced", () => {
  const account = { factionID: owner.factionID, cashISK: 100, escrowISK: 7 };
  treasury.ensureLedger(account, 0);
  assert.equal(fundTradingAccount(account, DAY_MS, 5_000_000), 5_000_000);
  assert.equal(fundTradingAccount(account, DAY_MS + 1, 5_000_000), 0);
  assert.equal(account.ledger.sources.allowance, 500_000_000);
  assert.equal(treasury.balance(account).balanced, true);
});

// The money equation over real exchange flows: listing fee, a buyer's fill with
// tax, a purchase from an ask and a refused purchase.
test("cash plus escrow equals baseline plus sources less sinks plus proceeds less payments", async () => {
  const stock = new Map();
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  const funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 40 };
  const state = { stationTrades: {} }, remote = new Map();
  let refuse = false;
  const exchange = createStationExchange({ state, pool, checkpoint: () => {}, accountFor: () => funds,
    canUseStation: () => true, now: () => 5,
    saleCosts: row => ({ broker: 1.5, tax: Math.round(row.price * row.quantity * 3.6) / 100 }),
    market: async (method, request) => {
      if (method === "PlaceOrder") { remote.set("1", { state: "open", vol_remaining: request.quantity }); return { order_id: "1" }; }
      return structuredClone(remote.get(request.order_id));
    },
    purchase: async row => { if (refuse) throw Error("TRADING_QUOTE_CHANGED"); return { quantity: row.quantity, price: row.price }; } });
  await exchange.sell({ corporationID: owner.corporationID, stationID: 10, typeID: 34, quantity: 30, protectedQuantity: 70, price: 2 });
  await exchange.settleSale({ orderID: "1", quantity: 10, price: 2, buyerID: 9, idempotencyKey: "fill-1" });
  await exchange.settleSale({ orderID: "1", quantity: 10, price: 2, buyerID: 9, idempotencyKey: "fill-1" });
  await exchange.buy({ corporationID: owner.corporationID, stationID: 10, typeID: 35, quantity: 4, price: 3, orderID: "77" });
  refuse = true;
  await assert.rejects(exchange.buy({ corporationID: owner.corporationID, stationID: 10, typeID: 35, quantity: 1, price: 3, orderID: "78" }));
  const ledger = funds.ledger;
  assert.deepEqual([ledger.baseline.cashCents, ledger.baseline.escrowCents], [100_000, 4_000]);
  assert.equal(ledger.sinks.broker, 150);
  assert.equal(ledger.proceedsCents, 2_000, "a replayed fill receipt is counted once");
  assert.equal(ledger.sinks.tax, 72);
  assert.equal(ledger.paymentsCents, 1_200);
  assert.deepEqual(treasury.balance(funds), { expectedCents: 104_578, actualCents: 104_578, balanced: true });
  // Contribution rows sum to the cash the selling changed (listing fee, fill, tax).
  const rows = ledger.contributions.rows;
  assert.equal(rows.reduce((sum, row) => sum + row.proceedsCents - row.taxCents - row.brokerCents, 0), 2_000 - 72 - 150);
  // Mined opening stock has no cash basis; a purchase carries its price.
  assert.equal(rows.find(row => row.kind === "sale").basisCents, 0);
  assert.deepEqual(ledger.basis["10:35"], { units: 4, costCents: 1_200, provenance: { bought: 4 } });
});

// Owner Q15 supersedes Q7: only Q18's emergency claim restricts the wallet.
test("all regions share the whole wallet outside the 5% emergency budget", () => {
  const account = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const shares = treasury.rebalance(account, [{ regionID: 1, weight: 9 }, { regionID: 2, weight: 1 }, { regionID: 3, weight: 0 }], 0);
  assert.equal(shares.emergencyCents, 5_000_000);
  assert.equal(shares.centralCents, undefined);
  assert.equal(shares.allocations, undefined);
  const busy = treasury.spendable(account, 1);
  assert.equal(busy, 95_000_000);
  assert.equal(treasury.spendable(account, 2), busy);
  assert.equal(treasury.spendable(account, 999), busy);
  treasury.spend(account, 1, busy);
  // The exchange's immediately following cash debit is the sole spending balance.
  account.cashISK -= busy / 100;
  assert.throws(() => treasury.spend(account, 1, 1), /FACTION_CASH_UNAVAILABLE/);
  assert.equal(treasury.spendable(account, 2), 0);
  assert.equal(treasury.rebalance(account, [{ regionID: 1, weight: 1 }], 1_000), account.ledger.treasury);
  account.cashISK = 100;
  treasury.spendable(account, 2);
  assert.equal(account.ledger.treasury.emergencyCents, 10_000, "the claim never exceeds cash");
});

test("the emergency budget grows back only from realized profit", () => {
  const account = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  treasury.rebalance(account, [{ regionID: 1, weight: 1 }], 0);
  account.ledger.treasury.emergencyCents = 1_000;
  account.cashISK = 2_000_000; // An allowance or grant is not profit.
  treasury.rebalance(account, [{ regionID: 1, weight: 1 }], policy.REBALANCE_INTERVAL_MS);
  assert.equal(account.ledger.treasury.emergencyCents, 1_000);
  require("../src/_secondary/factionMarkets/costBasis").recordContribution(account,
    { kind: "sale", atMs: 1, stationID: 1, typeID: 34, quantity: 1, proceedsCents: 50_000 });
  treasury.rebalance(account, [{ regionID: 1, weight: 1 }], 2 * policy.REBALANCE_INTERVAL_MS);
  assert.equal(account.ledger.treasury.emergencyCents, 51_000);
});

// Restart standing test: the boot grant is fenced durably. A boot whose write
// fails grants nothing that survives; the next boot grants once; later boots none.
test("a boot that cannot persist the opening grant starts nothing, and the next boot grants exactly once", async () => {
  await withConfig({ livingEconomyFactionOpeningGrantISK: 100 }, () => {
    const runtimeModule = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
    const base = require("../src/space/npc/ambientTraffic/livingEconomyState");
    let disk = base.buildDefaultState();
    disk.catalogRevision = runtimeModule.CATALOG_REVISION; disk.schemaVersion = base.SCHEMA_VERSION;
    disk.procurement = { corporations: {}, orders: {}, factions: { [owner.factionID]: { factionID: owner.factionID, cashISK: 7, escrowISK: 0 } } };
    let fail = true;
    const stateStore = { ...base, readState: () => structuredClone(disk),
      writeState: state => { if (fail) return { success: false }; disk = structuredClone(state); return { success: true }; } };
    const boot = () => runtimeModule.createLivingEconomyRuntime({ stateStore,
      config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } });
    assert.throws(() => boot().getStatus(), /LIVING_ECONOMY_OPENING_GRANT_PERSIST_FAILED/);
    assert.equal(disk.procurement.factions[owner.factionID].cashISK, 7);
    fail = false;
    boot().getStatus();
    assert.equal(disk.procurement.factions[owner.factionID].cashISK, 107);
    assert.equal(disk.procurement.factions[owner.factionID].ledger.openingGrant.amountISK, 100);
    boot().getStatus();
    assert.equal(disk.procurement.factions[owner.factionID].cashISK, 107);
  });
});

test("a real exchange checkpoints wallet spending with escrow and refunds once after restart", async () => {
  let funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 }, state = { stationTrades: {} }, disk;
  treasury.rebalance(funds, [{ regionID: 1, weight: 1 }, { regionID: 2, weight: 1 }], 0);
  const initial = structuredClone(funds.ledger.treasury);
  let fail = true, reject = false;
  const make = () => createStationExchange({ state, accountFor: () => funds, now: () => 10,
    checkpoint: () => { disk = structuredClone({ state, funds }); }, canUseStation: () => true,
    pool: { credit: () => ({ success: true }) },
    purchase: async row => {
      assert.equal(disk.funds.cashISK, funds.cashISK);
      assert.deepEqual(disk.funds.ledger.treasury, funds.ledger.treasury);
      if (reject) throw Error("TRADING_QUOTE_CHANGED");
      if (fail) throw Error("purchase reply lost");
      return { quantity: row.quantity, price: row.price };
    } });
  const input = { corporationID: owner.corporationID, stationID: 10, typeID: 34,
    quantity: 5, price: 2, orderID: "77", budgetRegionID: 1 };
  await assert.rejects(make().buy(input), /reply lost/);
  assert.equal(funds.cashISK, 990); assert.equal(funds.escrowISK, 10);
  assert.equal(treasury.spendable(funds, 1), 94_000);
  assert.equal(treasury.spendable(funds, 2), 94_000);
  assert.deepEqual(funds.ledger.treasury, initial);
  ({ state, funds } = structuredClone(disk)); fail = false;
  await make().recover(); await make().recover();
  assert.equal(funds.cashISK, 990); assert.equal(funds.escrowISK, 0);
  assert.equal(treasury.spendable(funds, 1), 94_000);
  assert.equal(treasury.spendable(funds, 2), 94_000);
  const beforeRefusal = structuredClone(funds.ledger.treasury);
  reject = true;
  await assert.rejects(make().buy({ ...input, orderID: "78" }), /TRADING_QUOTE_CHANGED/);
  assert.deepEqual(funds.ledger.treasury, beforeRefusal, "a definitive refusal preserves the emergency claim");
  assert.equal(treasury.spendable(funds, 2), 94_000, "the cash refund is available everywhere");
  ({ state, funds } = structuredClone(disk)); await make().recover();
  assert.deepEqual(funds.ledger.treasury, beforeRefusal, "restart cannot refund twice");
  assert.equal(treasury.balance(funds).balanced, true);
});

test("a listing fee is durable before an ambiguous placement without regional claims", async () => {
  const stock = new Map(), funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 };
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  treasury.rebalance(funds, [{ regionID: 1, weight: 1 }, { regionID: 2, weight: 1 }], 0);
  const initial = structuredClone(funds.ledger.treasury);
  const state = {}; let disk;
  const exchange = createStationExchange({ state, pool, accountFor: () => funds, canUseStation: () => true,
    checkpoint: () => { disk = structuredClone({ state, funds }); }, saleCosts: () => ({ broker: 100, tax: 0 }),
    market: async () => { assert.equal(treasury.spendable(disk.funds, 1), 85_000);
      throw Error("placement reply lost"); } });
  await assert.rejects(exchange.sell({ corporationID: owner.corporationID, stationID: 10, typeID: 34,
    quantity: 30, price: 2, protectedQuantity: 70, budgetRegionID: 1 }), /reply lost/);
  assert.equal(disk.funds.cashISK, 900);
  assert.deepEqual(disk.funds.ledger.treasury, initial);
  assert.equal(treasury.spendable(disk.funds, 2), 85_000);
  assert.equal(disk.funds.ledger.sinks.broker, 10_000);
  assert.equal(pool.available(owner.factionID, 34, 10), 70);
  assert.equal(treasury.balance(funds).balanced, true);
});

test("a catalog upgrade preserves old money, escrow, live market identities and the opening receipt", async () => {
  await withConfig({ livingEconomyFactionOpeningGrantISK: 100 }, () => {
    const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
    const base = require("../src/space/npc/ambientTraffic/livingEconomyState");
    let disk = base.buildDefaultState(); disk.catalogRevision = runtime.CATALOG_REVISION - 1;
    const funds = { factionID: owner.factionID, cashISK: 7, escrowISK: 10 };
    treasury.grantOpening(funds, 100, 1, { existingWorld: true });
    disk.procurement = { corporations: {}, factions: { [owner.factionID]: funds },
      orders: { 77: { orderID: "77", corporationID: owner.corporationID, state: "open", escrowISK: 10,
        stationID: 10, typeID: 34, price: 2, remainingQuantity: 5 } }, pendingPlacements: {} };
    disk.stationTrades = { held: { tradeID: "held", kind: "buy", status: "purchasing", corporationID: owner.corporationID,
      stationID: 10, typeID: 34, quantity: 5, price: 2, orderID: "78", collection: { jobID: "collection" } } };
    disk.jobs.collection = { jobID: "collection", stationCollection: true, stationTradeID: "held", status: "in_transit" };
    require("../src/space/npc/ambientTraffic/livingEconomyProcurement")._testing.ensureProcurementState(disk);
    const expected = structuredClone({ procurement: disk.procurement, stationTrades: disk.stationTrades, job: disk.jobs.collection });
    const store = { ...base, readState: () => structuredClone(disk),
      writeState: state => { disk = structuredClone(state); return { success: true }; } };
    const boot = () => runtime.createLivingEconomyRuntime({ stateStore: store,
      config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } }).getStatus();
    boot(); boot();
    assert.deepEqual(disk.procurement, expected.procurement);
    assert.deepEqual(disk.stationTrades, expected.stationTrades);
    assert.deepEqual(disk.jobs.collection, expected.job);
    assert.equal(disk.procurement.factions[owner.factionID].cashISK, 107);
    assert.equal(treasury.balance(disk.procurement.factions[owner.factionID]).balanced, true);
  });
});
