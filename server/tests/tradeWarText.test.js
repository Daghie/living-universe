"use strict";

// Market lane C: the /tradewars text (factionMarkets/tradeWarText.js) and the runtime call that serves it
// (livingEconomyRuntime.formatTradeWars). The command has NO switch of its own: this text is what a player
// reads whenever the war engine runs, so the rows below pin the exact words, the order and the plural head
// with literal rows, and then prove the runtime produces the same text from a literal state with the
// notices switch OFF and ON (owner 03:13: trade wars ship DEFAULT ON for 1.0, so the visible path is not
// allowed to depend on the notice switch).
//
// RED on dev before this lane: tradeWarText.js does not exist there, so this file cannot load.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const tradeWarText = require("../src/_secondary/factionMarkets/tradeWarText");

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 400 * DAY;
const NAMES = { 34: "Tritanium", 35: "Pyerite", 36: "Mexallon", 37: "Isogen" };
const goodName = typeID => NAMES[typeID] || `type ${typeID}`;
const REGIONS = { 10000002: "The Forge" };
const regionNameOf = regionID => REGIONS[regionID] || "";

function war(overrides = {}) {
  return {
    id: "tw:500001:500002:10000002:1",
    factionID: 500001, factionName: "Caldari State",
    enemyFactionID: 500002, enemyFactionName: "Minmatar Republic",
    regionID: 10000002, goods: 2, status: "open", closeReason: null,
    daysLeftMs: 5 * DAY, budgetISK: 1_000_000, spentPercent: 25,
    score: { total: 89 },
    topMovers: [{ typeID: 34, units: 60 }, { typeID: 35, units: 29 },
      { typeID: 36, units: 11 }, { typeID: 37, units: 3 }],
    ...overrides,
  };
}

test("C-text-1 no campaign is the one empty message, never a blank list", () => {
  assert.equal(tradeWarText.formatTradeWars([]), tradeWarText.NO_WARS_MESSAGE);
  assert.equal(tradeWarText.formatTradeWars([]), "No trade war is open or recently closed. A faction starts " +
    "one when it and another empire trade in the same region and the market shows a fight worth having.");
});

test("C-text-2 one open campaign: exact line, singular head, region and goods names, top three movers", () => {
  const text = tradeWarText.formatTradeWars([war()], { regionNameOf, goodName });
  assert.equal(text, "1 open trade war. Score counts units players moved: buying the undercut asks or " +
    "selling into the premium bids. Caldari State vs Minmatar Republic in The Forge: 2 goods, 25% of " +
    "1,000,000 ISK spent, score 89 units, 5d 0h left, top: Tritanium 60, Pyerite 29, Mexallon 11.");
});

test("C-text-3 several campaigns: open wars first, closed after, plural head, closed reasons and fallback region", () => {
  const rows = [
    war(),
    war({ id: "tw:500003:500004:10000033:2", factionName: "Gallente Federation",
      enemyFactionName: "Amarr Empire", regionID: 10000033, goods: 1, spentPercent: 0,
      budgetISK: 500, score: { total: 0 }, daysLeftMs: 3 * HOUR + 15 * 60_000, topMovers: [] }),
    war({ id: "tw:500002:500001:10000002:3", factionName: "Minmatar Republic",
      enemyFactionName: "Caldari State", goods: 3, spentPercent: 100, budgetISK: 250_000,
      status: "closed", closeReason: "BUDGET", daysLeftMs: 0, score: { total: 44 },
      topMovers: [{ typeID: 34, units: 5 }] }),
    war({ id: "tw:500004:500003:10000033:4", factionName: "Amarr Empire",
      enemyFactionName: "Gallente Federation", regionID: 10000033, goods: 2, spentPercent: 40,
      budgetISK: 1_000, status: "closed", closeReason: null, daysLeftMs: 0,
      score: { total: 12 }, topMovers: [] }),
  ];
  assert.equal(tradeWarText.formatTradeWars(rows, { regionNameOf, goodName }),
    "2 open trade wars. Score counts units players moved: buying the undercut asks or selling into the " +
    "premium bids. Caldari State vs Minmatar Republic in The Forge: 2 goods, 25% of 1,000,000 ISK spent, " +
    "score 89 units, 5d 0h left, top: Tritanium 60, Pyerite 29, Mexallon 11. Gallente Federation vs " +
    "Amarr Empire in region 10000033: 1 goods, 0% of 500 ISK spent, score 0 units, 3h 15m left. " +
    "Minmatar Republic vs Caldari State in The Forge: 3 goods, 100% of 250,000 ISK spent, score 44 " +
    "units, closed (budget), top: Tritanium 5. Amarr Empire vs Gallente Federation in region 10000033: " +
    "2 goods, 40% of 1,000 ISK spent, score 12 units, closed.");
});

test("C-text-4 the head counts every open war but only `limit` lines are shown; closed wars fill the rest", () => {
  const open = war(), closed = war({ id: "tw:500002:500001:10000002:3", status: "closed",
    closeReason: "BUDGET", daysLeftMs: 0, score: { total: 7 } });
  const onlyOne = tradeWarText.formatTradeWars([open, closed], { limit: 1, regionNameOf, goodName });
  assert.match(onlyOne, /^1 open trade war\./);
  assert.match(onlyOne, /top: Tritanium 60/);
  assert.ok(!onlyOne.includes("closed (budget)"), onlyOne);
  const roomForClosed = tradeWarText.formatTradeWars([open, closed], { limit: 2, regionNameOf, goodName });
  assert.match(roomForClosed, /closed \(budget\)/);
  // The head is the count of open wars (2) even when limit clamps the lines to one of them.
  const twoOpen = tradeWarText.formatTradeWars([open, war({ id: "tw:500003:500004:10000033:2" })],
    { limit: 1, regionNameOf, goodName });
  assert.match(twoOpen, /^2 open trade wars\./);
});

// ---- the runtime call /tradewars makes, from a literal state: no world, no market store ---------------
test("C-text-5 runtime formatTradeWars renders a literal campaign; the notices switch OFF and ON give the same text", (t) => {
  const simClock = require("../src/space/npc/ambientTraffic/livingSimClock");
  const originalClock = simClock.getDefaultLivingSimClock();
  simClock.setDefaultLivingSimClock(simClock.createLivingSimClock({ store: false, realNow: () => NOW }));
  t.after(() => simClock.setDefaultLivingSimClock(originalClock));

  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const CATALOG = {
    STATIONS: [{ stationID: 60000001, regionID: 10000002, regionName: "The Forge", systemID: 30000142 }],
    getGood: typeID => (NAMES[typeID] ? { typeID, name: NAMES[typeID] } : null),
  };
  const OPEN_ID = "tw:500001:500002:10000002:1";
  const state = {
    factionMarkets: { tradeWars: { checkedAtMs: NOW, campaigns: {
      [OPEN_ID]: { id: OPEN_ID, factionID: 500001, enemyFactionID: 500002, regionID: 10000002,
        basket: [{ typeID: 34, mode: "undercut" }], budgetCents: 1_000_000_00, spentCents: 250_000_00,
        openedAtMs: NOW - DAY, endsAtMs: NOW + 5 * DAY, status: "open" } } } },
    stationTrades: { t1: { tradeID: "t1", kind: "sell", typeID: 34, stationID: 60000001, quantity: 100,
      remainingQuantity: 40, price: 10, tradeWarCampaignID: OPEN_ID } },
    procurement: { orders: { o1: { orderID: "o1", typeID: 35, remainingQuantity: 5, price: 100,
      tradeWar: { campaignID: OPEN_ID }, fillReceipts: { r1: { state: "settled", quantity: 7, price: 104 } } } } },
  };
  const textFor = (noticesEnabled) => {
    const runtime = createLivingEconomyRuntime({
      config: { livingEconomyTradeWarsEnabled: true, livingEconomyTradeWarNoticesEnabled: noticesEnabled },
      catalog: CATALOG,
      log: { info() {}, warn() {}, error() {} },
    });
    runtime._testing.setRuntimeStateForTest(JSON.parse(JSON.stringify(state)), NOW);
    return { text: runtime.formatTradeWars(), pulse: runtime.getTradeWarSummary() };
  };
  const expected = "1 open trade war. Score counts units players moved: buying the undercut asks or " +
    "selling into the premium bids. Caldari State vs Minmatar Republic in The Forge: 1 goods, 25% of " +
    "1,000,000 ISK spent, score 67 units, 5d 0h left, top: Tritanium 60, Pyerite 7.";
  const off = textFor(false);
  const on = textFor(true);
  assert.equal(off.text, expected, "switch off: /tradewars still shows the war, names from the catalog");
  assert.equal(on.text, expected, "switch on: the same text; the visible path never depends on the notice switch");
  assert.deepEqual(off.pulse, { warsOpen: 1, warGoods: 1, warSpendISK: 250_000, warBudgetISK: 1_000_000,
    warScoreUnits: 67 }, "the /tradewars stats block reads the same literal state");
});
