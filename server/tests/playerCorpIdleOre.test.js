"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIdleOreMarket } = require("../src/_secondary/playerCorporations/market/idleOre");
const { createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");

test("idle ore is valued at the real market and is never sold outside the buyback", async () => {
  const values = { 1230: { price: 12.5, source: "bid" }, 1228: { price: 3, source: "history" }, 20: { price: 1, source: "catalog" } };
  const market = createIdleOreMarket({ realMarket: { unitValue: async (typeID) => values[typeID] || null } });
  const priced = await market.price({ homeStationID: 60003760, ore: [{ typeID: 1230, quantity: 100 }, { typeID: 1228, quantity: 10 }] });
  assert.deepEqual(priced.data.sales.map((sale) => [sale.typeID, sale.unitPrice, sale.value, sale.regional]),
    [[1230, 12.5, 1250, true], [1228, 3, 30, false]]);
  assert.equal(priced.data.marketAnswered, true);
  assert.equal((await market.price({ homeStationID: 1, ore: [{ typeID: 20, quantity: 1 }] })).data.marketAnswered, false);
  assert.deepEqual(await market.deliver({}, "k"), { success: false, errorMsg: "PLAYER_CORP_ORE_SALE_REFUSED" });
});

test("the buyback is always on: an old row's switch and optional mode are ignored, and the CEO cannot set them", () => {
  let saved = null;
  const programs = createPrograms({
    store: {
      // A row saved before the switch was removed: off and optional.
      getPrograms: () => saved || { corporationID: 5, buyback: { enabled: false, mode: "optional", percent: 50 } },
      savePrograms: (row) => { saved = row; return { success: true }; },
      listPrograms: () => [],
    },
    corpWallet: {},
    getCorporationRecord: () => ({ corporationID: 5, ceoID: 7 }),
    home: { officeFor: () => ({ officeID: 264, stationID: 60003760, stationName: "Home" }) },
    wallets: {},
  });
  // Optional at 50% would lose to the market (950 net at 5% tax); always on takes it.
  const offer = programs.buybackOffer({ corporationID: 5, value: 1000, taxRate: 0.05 });
  assert.equal(offer.take, true);
  assert.equal(offer.payment, 500);
  const set = programs.setBuyback({ corporationID: 5, requestedByCharacterID: 7, enabled: false, mode: "optional", percent: 80 });
  assert.equal(set.success, true);
  assert.equal(set.data.buyback.enabled, true);
  assert.equal(set.data.buyback.mode, "required");
  assert.equal(set.data.buyback.percent, 80);
});
