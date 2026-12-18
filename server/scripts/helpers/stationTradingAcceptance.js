"use strict";
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

// Called only by disposable verification entry points. Uses production custody,
// wallet, saga and economy persistence against the supplied real daemon.
async function qualify(call) {
  const root = "../../src/space/npc/ambientTraffic/";
  const store = require(root + "livingEconomyState");
  const accounts = require(root + "livingFactionAccounts");
  const { EMPLOYERS } = require("../../src/services/corporation/empireEmployers");
  const first = EMPLOYERS.find(e => e.specialty === "industry");
  const second = EMPLOYERS.find(e => e.specialty === "industry" && e.factionID !== first.factionID);
  const pool = require(root + "livingCorporationStock").createCorporationStockLedger({ authorizeFactionBase: () => true }).factionResources;
  const proxy = require("../../src/services/market/marketProxyService");
  const { marketDaemonClient } = require("../../src/services/market/marketDaemonClient");
  const characters = require("../../src/services/character/characterState");
  const wallets = require("../../src/services/account/walletState");
  const items = require("../../src/services/inventory/itemStore");
  const custody = require("../../src/services/inventory/marketItemCustody");
  const escrow = require("../../src/services/market/marketEscrowState");
  const state = store.buildDefaultState(), stationID = 60003760, typeID = 34;
  const id = randomUUID(), playerID = 90000051;
  let writes = 0, bytes = 0;
  const checkpoint = () => {
    writes++; bytes += Buffer.byteLength(JSON.stringify(state));
    assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
    assert.equal(store.flushDurably().success, true);
  };
  for (const employer of [first, second]) accounts.ensureAccount(state.procurement, employer.corporationID, 10000, 1);
  const exchange = require(root + "livingStationExchange").createStationExchange({ state, checkpoint, pool,
    accountFor: corporationID => accounts.accountFor(state.procurement, corporationID),
    canUseStation: () => true, saleCosts: proxy.factionSaleCosts, market: call,
    purchase: row => proxy.executeFactionPurchase(row) });
  const runtimePath = require.resolve(root + "livingEconomyRuntime");
  require(runtimePath);
  const previousRuntime = require.cache[runtimePath].exports, previousCall = marketDaemonClient.call;
  require.cache[runtimePath].exports = { getStationExchange: () => exchange };
  marketDaemonClient.call = call;
  const buy = (orderID, quantity, corporationID = second.corporationID, price = 10) => exchange.buy({
    corporationID, stationID, typeID, quantity, price, orderID: String(orderID) });
  const place = (source, owner_id, quantity) => call("PlaceOrder", { owner_id, is_corp: false, station_id: stationID,
    type_id: typeID, price: 10, quantity, bid: false, duration_days: 30, min_volume: 1,
    range_value: -1, source, idempotency_key: `${id}:${source}` });
  const started = performance.now(), cpu = process.cpuUsage();
  try {
    // Public seed stock is finite and paid for. A real seed row, as the daemon lists it: a faction purchase
    // of one sends the players' quarter (keep_remaining, plan C b24), which the daemon refuses on any
    // other order. This step used a PlaceOrder row labelled "seed" and was rejected after 15 Nov (#554).
    const listed = await call("ListStationOrders", { station_id: stationID, type_ids: [typeID] });
    const seed = (listed.sells || []).find(row => row.source === "seed" && Number(row.type_id) === typeID);
    assert.ok(seed && Number(seed.vol_remaining) > 3, "the station lists a seed sell row of the test item");
    const seedBefore = Number(seed.vol_remaining);
    // 10,000 opening cash less 3 seed units at the row's price, 5 player units at 10 and 4 units at 0.01.
    const cashAfter = (1_000_000 - 3 * Math.round(Number(seed.price) * 100) - 5_000 - 4) / 100;
    await buy(seed.order_id, 3, second.corporationID, Number(seed.price)); // at the row's own price
    const seedAfter = await call("GetOrder", { order_id: seed.order_id });
    assert.equal(Number(seedAfter.vol_remaining ?? seedAfter.row?.vol_remaining), seedBefore - 3);
    assert.equal(pool.available(second.factionID, typeID, stationID), 3);

    assert.equal(characters.writeCharacterRecord(playerID, { characterID: playerID, name: "Acceptance trader",
      balance: 1000, corporationID: 1000001, stationID, solarSystemID: 30000142 }).success, true);
    const ask = await place("player", playerID, 5), location = custody.getEscrowLocationID(ask.order_id);
    assert.equal(items.grantItemToOwnerLocation(playerID, location, items.ITEM_FLAGS.HANGAR,
      { typeID, name: "Tritanium", categoryID: 4, groupID: 18, volume: 0.01 }, 5).success, true);
    assert.equal(escrow.putEscrowRecordDurable({ orderId: ask.order_id, ownerId: playerID, escrowType: "sell",
      escrowLocationID: location, stationId: stationID, typeId: typeID, remainingQuantity: 5 }).success, true);
    await buy(ask.order_id, 5);
    assert.equal(pool.available(second.factionID, typeID, stationID), 8);
    const paid = wallets.getCharacterWallet(playerID).balance;
    assert.ok(paid > 1000 && paid < 1050, "seller receives the sale less real tax");
    assert.equal(items.listContainerItems(playerID, location, items.ITEM_FLAGS.HANGAR).length, 0);

    pool.credit({ corporationID: first.corporationID, stationID, token: `${id}:opening`, items: [{ typeID, quantity: 20 }] });
    const sale = await exchange.sell({ corporationID: first.corporationID, stationID, typeID,
      quantity: 10, protectedQuantity: 10, price: 0.01 });
    await buy(sale.orderID, 4, second.corporationID, 0.01);
    assert.equal(pool.available(second.factionID, typeID, stationID), 12);
    assert.equal(sale.remainingQuantity, 6);
    const buyer = await proxy.__testHooks.executeBuyRequest({ session: null, characterID: playerID,
      stationID, regionID: 10000002, typeID, maxPrice: 0.01, requestedQuantity: 6,
      orderRange: -1, minVolume: 1, durationDays: 0 });
    assert.equal(buyer.boughtQuantity, 6);
    assert.equal(wallets.getCharacterWallet(playerID).balance, Math.round((paid - 0.06) * 100) / 100);
    assert.equal(items.listContainerItems(playerID, stationID, items.ITEM_FLAGS.HANGAR)
      .filter(item => Number(item.typeID) === typeID).reduce((sum, item) => sum + item.stacksize, 0), 6);
    assert.equal(sale.remainingQuantity, 0);
    const history = wallets.getCharacterMarketTransactions(playerID);
    assert.equal(history.length, 2);
    assert.equal(history.find(row => row.quantity === 5).buyerID, second.corporationID);
    assert.equal(history.find(row => row.quantity === 6).sellerID, first.corporationID);
    await exchange.recover(); await exchange.recover();
    assert.equal(pool.available(first.factionID, typeID, stationID), 10);
    assert.equal(pool.available(second.factionID, typeID, stationID), 12);
    assert.equal(accounts.accountFor(state.procurement, second.corporationID).cashISK, cashAfter);
    assert.equal(accounts.accountFor(state.procurement, second.corporationID).escrowISK, 0);
    assert.equal(sale.status, "filled");
    const elapsedCpu = process.cpuUsage(cpu);
    return { counterparties: 4, elapsedMs: performance.now() - started,
      cpuMs: (elapsedCpu.user + elapsedCpu.system) / 1000, checkpoints: writes,
      serializedCheckpointBytes: bytes, note: "Full-state acceptance checkpoints; production writes individual records." };
  } finally {
    marketDaemonClient.call = previousCall; require.cache[runtimePath].exports = previousRuntime;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}
module.exports = { qualify };
