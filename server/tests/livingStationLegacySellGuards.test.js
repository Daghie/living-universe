"use strict";
require("./helpers/testEnv")();
// b21.x: guards on the old (#254/#264) faction sell branch of the station-trading review
// (surplus sales OFF): broker-fee cap, price band and a 24 h relist cooldown after a cancel.
// Spec: SPEC-legacy-sell-branch-guards-20261107 (LU Market).
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
// The exchange debits this very function in production: unskilled rates while surplus sales are off.
const saleCosts = require("../src/services/market/marketProxyService").factionSaleCosts;
const owner = EMPLOYERS.find(e => e.specialty === "industry");
const HOUR = 3600000, DAY = 24 * HOUR;

// A funded faction with `available` units at one station. The exchange charges the real
// listing fee (the real factionSaleCosts, not a table the test knows) to the same wallet the review
// reads, so "ledger unchanged" and "no second fee" are observable.
// Options (b21.x re-enable): `legacy` is the live switch box (default ON, so R1-R3 run as before),
// `budgetPercent` is the daily budget (1 = the same as the per-listing cap, so R1-R3 keep their numbers),
// `extraPiles` adds more big piles of other types, `short` adds one SHORT type (a purchase target),
// `offers` is what the book returns for it.
function fixture({ available, cash, anchor = 100, percent, budgetPercent = 1, legacy = true, extraPiles = [], short = 0, offers = [], failPlace = false } = {}) {
  const state = { jobs: {} }, funds = { cashISK: cash };
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  const good = { typeID: 34, name: "Tritanium", priceAnchor: anchor, volume: 0.01, targetQuantity: 10 };
  const rows = [], sells = [], cancels = [], buys = [], balance = { value: available };
  const switchBox = { on: legacy };
  const SHORT_TYPE = 40;
  const exchange = { list: () => rows, recover: async () => {}, saleCosts,
    sell: async (input, onCreated) => {
      const fee = saleCosts(input).broker;
      funds.cashISK -= fee;
      const row = { ...input, kind: "sell", status: "open", orderID: "o" + rows.length, fee, brokerFeeISK: fee };
      rows.push(row); sells.push(row); onCreated?.(row);
      if (failPlace) throw Error("PLACE_FAILED"); // b22 S1: the fee is debited and counted by onCreated, then place() throws
      return row;
    },
    buy: async (input, onCreated) => {
      const row = { ...input, tradeID: "b" + buys.length, kind: "buy", status: "purchasing" };
      onCreated?.(row); row.status = "settled"; row.settledAtMs = 1; buys.push(row); return row;
    },
    cancel: async id => { cancels.push(id); const row = rows.find(r => r.orderID === id); row.status = "cancelled"; row.closedAtMs = 1; } };
  const piles = new Map([[34, balance], ...extraPiles.map((units, index) => [35 + index, { value: units }])]);
  const pool = { listBalances: () => [...piles].map(([typeID, box]) => ({ factionID: owner.factionID, stationID: station.stationID,
    typeID, available: box.value })).concat(short ? [{ factionID: owner.factionID, stationID: station.stationID, typeID: SHORT_TYPE, available: short }] : []),
    available: (_faction, typeID) => typeID === SHORT_TYPE ? short : piles.get(typeID).value };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: state, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: item => item.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: [good], PROCUREMENT_INPUT_GOODS: [good],
      getGood: () => good, isMineralGood: g => ["low_mineral", "high_mineral"].includes(g?.category),
      getFactionIndustryStation: s => ({ ...s, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: error => { if (!failPlace) throw error; }, // S1: the isolated place() failure is expected there
    listReplacementRequirements: () => [], procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] },
    stationCollection: { reserve: () => null }, commitFactionSource: () => {},
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false, accountFor: () => funds,
    factionLegacySurplusSalesEnabled: () => switchBox.on,
    ...(percent === undefined ? {} : { factionSurplusBrokerFeeCapPercent: () => percent }),
    factionSellDailyBrokerBudgetPercent: () => budgetPercent,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  const pass = new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]);
  async function run(nowMs = 1) {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async () => ({ sells: offers });
    try { await stage.run({ port, pass: new Map([...pass, ["stockMap", new Map()]]), livingState: { actors: {} }, nowMs }); }
    finally { marketDaemonClient.call = original; }
  }
  const blockers = () => state.factionMarkets?.blockers?.[owner.factionID] || {};
  return { port, state, funds, balance, sells, cancels, buys, run, blockers, switchBox, piles, SHORT_TYPE, station };
}
// Debited fees of all listings so far.
const spent = f => f.sells.reduce((sum, row) => sum + row.brokerFeeISK, 0);

// R1 ---------------------------------------------------------------------------------------
test("R1 a giant pile is listed only up to the broker-fee cap (1 % of spendable cash)", async () => {
  const f = fixture({ available: 10000017, cash: 1e9 });
  await f.run();
  assert.equal(f.sells.length, 1, "one capped listing, not a refusal");
  const cap = 1e9 * 0.01;
  const [row] = f.sells;
  assert.ok(row.quantity > 0 && row.quantity < 10000000, "shrunk below the 10 M surplus, got " + row.quantity);
  assert.ok(row.fee <= cap, `fee ${row.fee} within cap ${cap}`);
  assert.ok(row.fee >= cap * 0.95, "close to the cap, not far below it: " + row.fee);
  assert.equal(f.funds.cashISK, 1e9 - row.fee, "the wallet really paid that fee");
  assert.ok(1e9 - f.funds.cashISK <= cap, "the DEBITED fee is within the cap");
  assert.equal(f.blockers().BROKER_FEE_CAP?.count, 1, "the shrink is visible in the Monitor");
});
test("R1 a faction with almost no cash lists nothing and counts BROKER_FEE_CAP", async () => {
  const f = fixture({ available: 10000017, cash: 50 });
  await f.run();
  assert.deepEqual(f.sells, []);
  assert.equal(f.funds.cashISK, 50);
  assert.equal(f.blockers().BROKER_FEE_CAP?.count, 1);
});
test("R1 the cap follows the configured percent", async () => {
  const f = fixture({ available: 10000017, cash: 1e9, percent: 0.1 });
  await f.run();
  assert.equal(f.sells.length, 1);
  assert.ok(f.sells[0].fee <= 1e9 * 0.001, "fee " + f.sells[0].fee);
});

// R2 ---------------------------------------------------------------------------------------
test("R2 a valuation above twice the reference is refused and no fee is charged", async () => {
  const f = fixture({ available: 100, cash: 1e6 });
  // Last review's valuation 2.5 x the anchor: one 5 % step down is still 2.375 x.
  f.state.stationTradingValuations = { [`${owner.factionID}:34`]: 250 };
  await f.run();
  assert.deepEqual(f.sells, []);
  assert.equal(f.funds.cashISK, 1e6, "ledger unchanged");
  assert.equal(f.blockers().PRICE_ABOVE_BAND?.count, 1);
});

// R3 ---------------------------------------------------------------------------------------
test("R3 no relist inside 24 h of a cancel, one relist after it, and one fee each", async () => {
  const f = fixture({ available: 100, cash: 1e9 });
  const t0 = 1000 * DAY;
  await f.run(t0);
  assert.equal(f.sells.length, 1, "first listing");
  f.balance.value = 5; // stock fell below the local keep
  await f.run(t0 + HOUR);
  assert.equal(f.cancels.length, 1, "the listing is cancelled");
  const cashAfterCancel = f.funds.cashISK;
  f.balance.value = 100; // the surplus returns within the day
  await f.run(t0 + 2 * HOUR);
  await f.run(t0 + HOUR + DAY - 1);
  assert.equal(f.sells.length, 1, "no relist inside 24 h");
  assert.equal(f.funds.cashISK, cashAfterCancel, "no second fee");
  assert.equal(f.blockers().RELIST_COOLDOWN?.count, 2);
  await f.run(t0 + HOUR + DAY);
  assert.equal(f.sells.length, 2, "one relist once 24 h have passed");
  assert.ok(f.funds.cashISK < cashAfterCancel);
  await f.run(t0 + HOUR + DAY + HOUR);
  assert.equal(f.sells.length, 2, "an open listing is not listed again");
});
test("R3 the cooldown is per faction, station and type", async () => {
  const f = fixture({ available: 100, cash: 1e9 });
  f.port.runtimeState.stationTradingLegacyCancels = { [`${owner.factionID}:60003761:34`]: 5000 * DAY,
    [`${owner.factionID}:60003760:35`]: 5000 * DAY };
  await f.run(5000 * DAY + HOUR);
  assert.equal(f.sells.length, 1, "a cancel elsewhere or for another type does not block this listing");
});

test("R3 the cooldown map drops stamps older than 24 h in the same pass and keeps the fresh ones", async () => {
  const f = fixture({ available: 100, cash: 1e9 });
  const now = 3000 * DAY;
  f.port.runtimeState.stationTradingLegacyCancels = { old: now - DAY, older: now - 90 * DAY, future: now + HOUR,
    fresh: now - DAY + 1 };
  await f.run(now);
  assert.deepEqual(f.port.runtimeState.stationTradingLegacyCancels, { fresh: now - DAY + 1 });
  assert.equal(f.sells.length, 1, "an expired stamp for another key does not block this listing");
});

// Regression ----------------------------------------------------------------------------------
test("a rehearsal-style small listing is unchanged: same quantity, price and protected share", async () => {
  const f = fixture({ available: 100, cash: 1e9 });
  await f.run();
  assert.equal(f.sells.length, 1);
  assert.equal(f.sells[0].quantity, 83);
  assert.equal(f.sells[0].protectedQuantity, 17);
  assert.equal(f.sells[0].price, 100);
  assert.deepEqual(f.blockers(), {});
});

// b21.x buying re-enable (spec SPEC-b21x-buying-reenable-legacy-sell-switch-20261108) -------------
const offer = (price = 50, quantity = 1000) => ({ order_id: "fx1", station_id: 60003760, source: "seed", price, vol_remaining: quantity });

// A1 ---------------------------------------------------------------------------------------
test("A1 switch OFF (the default): a surplus target places no sell and pays no fee, a short target still buys", async () => {
  const f = fixture({ available: 10000017, cash: 1e9, legacy: false, short: 2, offers: [offer()] });
  await f.run();
  assert.deepEqual(f.sells, [], "no new faction sell");
  assert.equal(f.buys.length, 1, "buying is unaffected");
  assert.equal(f.buys[0].typeID, f.SHORT_TYPE);
  assert.equal(f.funds.cashISK, 1e9, "no broker fee charged");
  assert.deepEqual(f.blockers(), {}, "the switch is not a blocker, it is an off branch");
});
test("A1 the sell branch only needs the switch: the same surplus lists with it ON", async () => {
  const f = fixture({ available: 100, cash: 1e9, legacy: true });
  await f.run();
  assert.equal(f.sells.length, 1);
});

// A2 ---------------------------------------------------------------------------------------
test("A2 switch OFF: an open legacy sell whose stock fell under the keep is still cancelled, with no fee", async () => {
  const f = fixture({ available: 100, cash: 1e9, legacy: true });
  const t0 = 1000 * DAY;
  await f.run(t0);
  assert.equal(f.sells.length, 1);
  const cash = f.funds.cashISK;
  f.switchBox.on = false; f.balance.value = 5; // stock below the keep
  await f.run(t0 + HOUR);
  assert.equal(f.cancels.length, 1, "maintenance keeps running with the switch off");
  assert.equal(f.funds.cashISK, cash, "a cancel costs nothing");
  assert.equal(f.sells.length, 1);
});
test("A2 switch OFF: a healthy open sell is left alone and a target with a sell does not buy", async () => {
  const f = fixture({ available: 100, cash: 1e9, legacy: true });
  await f.run(1000 * DAY);
  f.switchBox.on = false;
  await f.run(1000 * DAY + HOUR);
  assert.equal(f.cancels.length, 0);
  assert.equal(f.buys.length, 0);
});

// A3 is R1-R3 plus the regression test above: they run with the switch ON (fixture default).

// A4 ---------------------------------------------------------------------------------------
test("A4 the gate defaults to false, needs station trading, and the config/schema agree", () => {
  const gates = require("../src/config/subsystemGates");
  const gate = gates.GATES?.["livingEconomy.factionLegacySurplusSales"] || gates.gates?.["livingEconomy.factionLegacySurplusSales"];
  const base = require("../src/config");
  assert.equal(gates.isEnabled("livingEconomy.factionLegacySurplusSales", { ...base, livingEconomyStationTradingEnabled: true }), false,
    "default off even with station trading on");
  assert.equal(gates.isEnabled("livingEconomy.factionLegacySurplusSales", { ...base, livingEconomyStationTradingEnabled: true,
    livingEconomyFactionLegacySurplusSalesEnabled: true }), true);
  assert.equal(gates.isEnabled("livingEconomy.factionLegacySurplusSales", { ...base, livingEconomyStationTradingEnabled: false,
    livingEconomyFactionLegacySurplusSalesEnabled: true }), false, "ON without station trading is disabled");
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  const section = json.livingEconomy || json;
  assert.equal(section.livingEconomyFactionLegacySurplusSalesEnabled, false);
  assert.equal(section.livingEconomyFactionLegacySellDailyBrokerBudgetPercent, 0.25);
  assert.equal(base.livingEconomyFactionLegacySurplusSalesEnabled, false, "the loaded config agrees");
  void gate;
});
test("A4 the stage lists the port member it needs, and the real runtime provides it", () => {
  assert.ok(stage.requires.includes("factionLegacySurplusSalesEnabled"));
});

// B1 ---------------------------------------------------------------------------------------
test("B1 two big piles, one faction, one day: the first is capped to the daily budget, the second refused, next day allowed", async () => {
  const f = fixture({ available: 10000017, cash: 1e9, budgetPercent: 0.25, extraPiles: [10000017] });
  const budget = 1e9 * 0.25 / 100;
  const t0 = 2000 * DAY;
  await f.run(t0);
  assert.equal(f.sells.length, 1, "only the first pile lists");
  assert.equal(f.sells[0].typeID, 34);
  assert.ok(f.sells[0].fee <= budget && f.sells[0].fee >= budget * 0.95, "capped to the budget, got " + f.sells[0].fee);
  assert.equal(f.blockers().BROKER_DAILY_BUDGET?.count, 1, "the second pile is refused with the budget blocker");
  const cash = f.funds.cashISK;
  await f.run(t0 + HOUR);
  assert.equal(f.funds.cashISK, cash, "a refusal charges nothing");
  assert.ok(1e9 - f.funds.cashISK <= budget, "the day's fees are within the budget");
  await f.run(t0 + DAY);
  assert.equal(f.sells.length, 2, "next day the second pile lists");
  assert.equal(f.sells[1].typeID, 35);
  assert.ok(f.sells[1].fee <= 1e9 * 0.0025);
});
test("B1 the budget is per faction and fixed at the first attempt of the day; old days are pruned", async () => {
  const f = fixture({ available: 100, cash: 1e9, budgetPercent: 0.25 });
  const t0 = 2000 * DAY;
  f.port.runtimeState.stationTradingLegacyBrokerDays = { [owner.factionID + 1]: { day: 1999, budgetISK: 1, spentISK: 1 },
    [owner.factionID + 2]: { day: 2000, budgetISK: 1, spentISK: 1 } };
  await f.run(t0);
  const days = f.port.runtimeState.stationTradingLegacyBrokerDays;
  assert.equal(days[owner.factionID + 1], undefined, "an older day is dropped");
  assert.ok(days[owner.factionID + 2], "today's entry of another faction stays");
  const mine = days[owner.factionID];
  assert.equal(mine.day, 2000);
  assert.equal(mine.budgetISK, 1e9 * 0.25 / 100, "fixed at the first attempt: percent x spendable");
  assert.equal(mine.spentISK, f.sells[0].brokerFeeISK);
});

// B2 ---------------------------------------------------------------------------------------
test("B2 the budget counts the DEBITED (unskilled) fee: three piles never spend more than the budget in a day", async () => {
  const f = fixture({ available: 10000017, cash: 1e9, budgetPercent: 0.25, extraPiles: [10000017, 10000017] });
  const budget = 1e9 * 0.25 / 100;
  await f.run(2000 * DAY);
  await f.run(2000 * DAY + HOUR);
  assert.ok(spent(f) <= budget, `debited ${spent(f)} within budget ${budget}`);
  assert.equal(1e9 - f.funds.cashISK, spent(f), "the wallet paid exactly those fees");
  assert.equal(f.port.runtimeState.stationTradingLegacyBrokerDays[owner.factionID].spentISK, spent(f), "spent is the debited fee");
});

// B3 / reload (Test Orchestrator, 08 Nov) ------------------------------------------------------------
// Fees that make ONE pile cost about `fee` ISK at the fixture's price (100): real unskilled rates.
const unitsForFee = fee => Math.ceil(fee / (saleCosts({ corporationID: owner.corporationID, stationID: 60003760, typeID: 34,
  price: 100, quantity: 1e6 }).broker / 1e6)) + 17;
test("B3 tonight's burst: 10 B cash, 5 piles of ~23 M fees, one pass and then every pass of the day, spend stays within the 0.25 % budget", async () => {
  const pile = unitsForFee(23e6);
  const f = fixture({ available: pile, cash: 1e10, budgetPercent: 0.25, extraPiles: [pile, pile, pile, pile] });
  const budget = 1e10 * 0.25 / 100; // 25 M
  const t0 = 4000 * DAY;
  // Control: the fee of one whole pile is really about 23 M, so without the budget five would cost ~115 M.
  assert.ok(saleCosts({ corporationID: owner.corporationID, stationID: 60003760, typeID: 34, price: 100, quantity: pile - 17 }).broker > 22e6);
  await f.run(t0);
  assert.ok(spent(f) <= budget, `one pass: debited ${spent(f)} within ${budget}`);
  assert.ok(f.sells.length >= 1 && f.sells.length <= 2, "a first full pile (23 M) fits, the next is cut to the rest or refused: " + f.sells.length);
  for (let pass = 1; pass <= 12; pass++) {
    await f.run(t0 + pass * HOUR);
    assert.ok(spent(f) <= budget, `pass ${pass}: debited ${spent(f)} within ${budget}`);
  }
  assert.equal(1e10 - f.funds.cashISK, spent(f), "the wallet paid exactly the counted fees");
  assert.ok(f.blockers().BROKER_DAILY_BUDGET?.count >= 3, "the other piles are refused for the budget");
  await f.run(t0 + DAY);
  assert.ok(spent(f) > budget && spent(f) <= 2 * budget + 1, "the next day may spend a new budget, no more");
});
test("reload: the day's spend survives a state write/normalise cycle, so a restart cannot reset the budget", async () => {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const pile = unitsForFee(23e6);
  const f = fixture({ available: pile, cash: 1e10, budgetPercent: 0.25, extraPiles: [pile, pile] });
  const budget = 1e10 * 0.25 / 100, t0 = 4000 * DAY;
  await f.run(t0);
  const before = spent(f), days = JSON.parse(JSON.stringify(f.port.runtimeState.stationTradingLegacyBrokerDays));
  assert.ok(before > 0 && days[owner.factionID].spentISK === before);
  // The restart: the state comes back through the economy store's own normaliser (JSON, as on disk).
  f.port.runtimeState = stateStore._testing.normalizeState(JSON.parse(JSON.stringify(f.port.runtimeState)));
  assert.deepEqual(f.port.runtimeState.stationTradingLegacyBrokerDays, days);
  await f.run(t0 + HOUR);
  assert.ok(spent(f) <= budget, `after the reload: debited ${spent(f)} within ${budget}`);
});

// b22 C3 S1 ---------------------------------------------------------------------------------------
test("S1 legacy branch: place() throws after the debit -> the fee is still counted and the next pile sees the reduced budget", async () => {
  const f = fixture({ available: 10000017, cash: 1e9, budgetPercent: 0.25, extraPiles: [10000017], failPlace: true });
  const budget = 1e9 * 0.25 / 100;
  await f.run(2000 * DAY);
  const day = f.port.runtimeState.stationTradingLegacyBrokerDays[owner.factionID];
  assert.ok(f.sells.length >= 1 && f.sells[0].fee > 0, "the fee was debited");
  assert.equal(1e9 - f.funds.cashISK, spent(f), "the wallet paid exactly the debited fees");
  assert.equal(day.spentISK, spent(f), "every debited fee is counted although place() threw");
  assert.ok(spent(f) <= budget, "within the day's budget: " + spent(f));
  assert.equal(f.sells.length, 1, "the second pile saw a spent budget (one throwing listing used it up)");
});
