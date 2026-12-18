"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { fundTradingAccount, DAY_MS } = require("../src/space/npc/ambientTraffic/livingStationTradingFunding");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

test("one allowance per faction survives restart, multiple employers and downtime", () => {
  let state = { corporations: {} };
  const [a, b] = EMPLOYERS;
  const first = accounts.ensureAccount(state, a.corporationID, 100, 1);
  assert.equal(fundTradingAccount(first, DAY_MS, 5), 5);
  state = JSON.parse(JSON.stringify(state));
  const second = accounts.ensureAccount(state, b.corporationID, 100, 1);
  assert.equal(fundTradingAccount(second, DAY_MS + 1, 5), 0);
  assert.equal(fundTradingAccount(second, 100 * DAY_MS, 5), 5);
  assert.equal(second.cashISK, 110);
  assert.equal(second.tradingAllowanceISK, 10);
  assert.equal(second.openingTradingCashISK, 100);
  assert.equal(fundTradingAccount(second, 99 * DAY_MS, 5), 0);
});

test("zero income preserves an empty treasury and invalid income cannot mutate it", () => {
  const account = { cashISK: 0, escrowISK: 25 };
  assert.equal(fundTradingAccount(account, DAY_MS, 0), 0);
  assert.equal(account.cashISK, 0);
  assert.equal(account.openingTradingEscrowISK, 25);
  for (const amount of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER]) {
    const before = structuredClone(account);
    assert.throws(() => fundTradingAccount(account, 2 * DAY_MS, amount), /INVALID/);
    assert.deepEqual(account, before);
  }
});

test("finite procurement pools opening capital and records legacy money without refilling it", () => {
  const config = require("../src/config");
  const old = { enabled: config.livingEconomyStationTradingEnabled,
    capital: config.livingEconomyStationTradingStartingCapitalISK,
    allowance: config.livingEconomyStationTradingDailyAllowanceISK,
    opening: config.livingEconomyFactionOpeningGrantISK };
  config.livingEconomyStationTradingEnabled = true;
  config.livingEconomyStationTradingStartingCapitalISK = 50;
  config.livingEconomyStationTradingDailyAllowanceISK = 5;
  // The #255 opening grant is its own source, proven in factionTreasury.test.js.
  config.livingEconomyFactionOpeningGrantISK = 0;
  try {
    const { ensureCorporation } = require("../src/space/npc/ambientTraffic/livingEconomyProcurement")._testing;
    const state = {}, station = { corporationID: EMPLOYERS[0].corporationID };
    const account = ensureCorporation(state, station, DAY_MS);
    assert.equal(account.cashISK, 55);
    assert.equal(ensureCorporation(state, { corporationID: EMPLOYERS[1].corporationID }, DAY_MS), account);
    assert.equal(account.cashISK, 55);
    account.cashISK = 0;
    assert.equal(ensureCorporation(state, station, DAY_MS).cashISK, 0);
    const legacy = { procurement: { corporations: { [station.corporationID]: {
      corporationID: station.corporationID, cashISK: 17, escrowISK: 3,
    } } } };
    const migrated = ensureCorporation(legacy, station, DAY_MS);
    assert.equal(migrated.cashISK, 22);
    assert.equal(migrated.openingTradingCashISK, 17);
    assert.equal(migrated.openingTradingEscrowISK, 3);
  } finally {
    config.livingEconomyStationTradingEnabled = old.enabled;
    config.livingEconomyStationTradingStartingCapitalISK = old.capital;
    config.livingEconomyStationTradingDailyAllowanceISK = old.allowance;
    config.livingEconomyFactionOpeningGrantISK = old.opening;
  }
});

test("replacement shortages cannot mint subsidies when finite funding is exhausted", async () => {
  const config = require("../src/config");
  const keys = ["livingEconomyStationTradingEnabled", "livingEconomyProcurementEnabled",
    "livingEconomyEnabled", "livingEconomyStationTradingStartingCapitalISK",
    "livingEconomyStationTradingDailyAllowanceISK", "livingEconomyFactionOpeningGrantISK"];
  const original = Object.fromEntries(keys.map(key => [key, config[key]]));
  Object.assign(config, { livingEconomyStationTradingEnabled: true, livingEconomyProcurementEnabled: true,
    livingEconomyEnabled: true, livingEconomyStationTradingStartingCapitalISK: 0,
    livingEconomyStationTradingDailyAllowanceISK: 0, livingEconomyFactionOpeningGrantISK: 0 });
  const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
  const call = marketDaemonClient.call;
  let placements = 0;
  marketDaemonClient.call = async method => {
    if (method === "GetOrders") return { buys: [], sells: [] };
    placements++;
    throw Error("unfunded order reached daemon");
  };
  try {
    const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
    const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
    const station = { ...catalog.STATIONS[0], corporationID: EMPLOYERS[0].corporationID };
    const good = catalog.PROCUREMENT_INPUT_GOODS[0];
    assert.ok(station.stationID && good.typeID, "real procurement definitions are present");
    const state = { metrics: { procurementOrdersPlaced: 0, procurementWarSubsidyISK: 0 } };
    const candidates = procurement._testing.buildCandidates(new Map(), () => ({ quantity: 0 }), {
      stations: [station], priorityRequirements: [{ stationID: station.stationID,
        corporationID: station.corporationID, typeID: good.typeID, remainingQuantity: 100 }],
    });
    assert.ok(candidates.some(c => c.priorityShortage > 0));
    const result = await procurement.review(state, new Map(), () => ({ quantity: 0 }), null, DAY_MS, {
      stations: [station], forceReview: true, checkpoint: () => {},
      priorityRequirements: [{ stationID: station.stationID, corporationID: station.corporationID,
        typeID: good.typeID, remainingQuantity: 100 }],
    });
    assert.equal(result.reviewed, true);
    assert.equal(placements, 0);
    assert.equal(state.metrics.procurementWarSubsidyISK, 0);
    assert.equal(accounts.accountFor(state.procurement, station.corporationID).cashISK, 0);
  } finally {
    marketDaemonClient.call = call;
    Object.assign(config, original);
  }
});
