"use strict";

// One seller's stack, a stand-in market daemon with the given buy orders, and the real market
// service, wallets and item custody: who bought is read from the fills and from where the goods are.
// bids: [{ id, source: "player" | "seed", price, volume }], best first. A player's bid has its real
// escrow record. `corpPilotSale` sells as a corporation's sale pilot (wiring buildSaleRunGoods),
// `playerSale` is the same call from a session of the seller's own. `addBid` puts one more buy order
// in the same book, for a control: the same seller, goods and call, with a buyer it may sell to.
//
// Region-wide bids (the daemon's seed bids are always that) reach a seller by its station's region, and
// a test's throwaway store has no station table: without STATION_ROW no bid is in range and every sale
// answers "nothing sold". Each bid is checked to be in range when it is put in the book.

const assert = require("node:assert/strict");
const worldData = require("../../src/space/worldData");
const marketTopology = require("../../src/services/market/marketTopology");
const { marketDaemonClient } = require("../../src/services/market/marketDaemonClient");
const MarketProxyService = require("../../src/services/market/marketProxyService");
const escrow = require("../../src/services/market/marketEscrowState");
const items = require("../../src/services/inventory/itemStore");
const characters = require("../../src/services/character/characterState");
const wallets = require("../../src/services/account/walletState");
const coreBridge = require("../../src/_secondary/playerCorporations/coreBridge");
const { buildSaleRunGoods } = require("../../src/_secondary/playerCorporations/wiring");

const STATION = 60000004, REGION = 10000033, SYSTEM = 30002780, TYPE = 34, START = 1_000_000;
// The station's own row of the reference data (stations), the fields the market reads.
const STATION_ROW = Object.freeze({ stationID: STATION, stationName: "Muvolailen X - Moon 3 - CBD Corporation Storage", stationTypeID: 1531,
  operationID: 26, corporationID: 1000002, solarSystemID: SYSTEM, solarSystemName: "Muvolailen", constellationID: 20000407,
  constellationName: "Outartoh", regionID: REGION, regionName: "The Citadel", security: 0.708087 });
const HANGAR = items.ITEM_FLAGS.HANGAR;
let next = 140_010_000;

function character(name) {
  const id = ++next;
  assert.equal(characters.writeCharacterRecord(id, { characterID: id, name, balance: START,
    corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  return id;
}

function npcBidMarket(t, { bids, quantity }) {
  const originalStationByID = worldData.getStationByID;
  worldData.getStationByID = (stationID) => originalStationByID(stationID) || (Number(stationID) === STATION ? STATION_ROW : null);
  t.after(() => { worldData.getStationByID = originalStationByID; });
  const seller = character("Seller"), buyer = character("Buyer");
  assert.equal(items.grantItemToCharacterLocation(seller, STATION, HANGAR, TYPE, quantity).success, true);
  const goodsOf = (ownerID) => items.listContainerItems(ownerID, STATION, HANGAR).filter((item) => item.typeID === TYPE);
  const units = (ownerID) => goodsOf(ownerID).reduce((sum, item) => sum + item.stacksize, 0);
  const itemID = goodsOf(seller)[0].itemID;
  const book = new Map();
  const row = (bid) => ({ order_id: bid.id, source: bid.source, type_id: TYPE, price: bid.price, vol_remaining: bid.left,
    vol_entered: bid.volume, min_volume: 1, station_id: STATION, solar_system_id: SYSTEM, region_id: REGION, range_value: 32767, bid: true });
  function addBid(bid) {
    book.set(bid.id, { ...bid, left: bid.volume });
    assert.equal(marketTopology.isBidOrderInRange(row(book.get(bid.id)), STATION, SYSTEM), true, `bid ${bid.id} reaches the seller's station`);
    if (bid.source !== "player") return;
    assert.equal(escrow.putEscrowRecordDurable({ orderId: bid.id, ownerId: buyer, isCorp: false, walletOwnerId: buyer,
      accountKey: null, escrowType: "buy", typeId: TYPE, stationId: STATION, price: bid.price, remainingQuantity: bid.volume,
      escrowAmount: bid.price * bid.volume, durationDays: 90, fillAttemptSequence: 0 }).success, true);
  }
  bids.forEach(addBid);
  const fills = [];
  const originalCall = marketDaemonClient.call;
  marketDaemonClient.call = async (method, request) => {
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrderEvents" || method === "GetCharOrders") return [];
    if (method === "GetOrders") return { sells: [], buys: [...book.values()].filter((bid) => bid.left > 0).sort((a, b) => b.price - a.price).map(row) };
    if (method === "GetOrder") {
      const bid = book.get(String(request.order_id));
      return { order_id: bid.id, owner_id: bid.source === "player" ? buyer : 0, is_corp: false, source: bid.source, state: "open", row: row(bid) };
    }
    if (method === "FillOrder") {
      const bid = book.get(String(request.order_id));
      fills.push([bid.id, request.fill_quantity]);
      bid.left -= request.fill_quantity;
      return { filled_quantity: request.fill_quantity, vol_remaining: bid.left, state: bid.left > 0 ? "open" : "filled", price: bid.price };
    }
    if (method === "AdjustSeedStock" || method === "RecordTrade") return { applied: true };
    throw new Error(`unexpected market call ${method}`);
  };
  const service = new MarketProxyService();
  coreBridge.setServiceManager({ lookup: (name) => (name === "marketProxy" ? service : null) });
  t.after(() => {
    marketDaemonClient.call = originalCall;
    coreBridge.setServiceManager(null);
    MarketProxyService.__testHooks.stopMarketExpiryPollerForTests();
  });
  const session = () => ({ charid: seller, characterID: seller, corpid: 1000001, regionid: REGION, solarsystemid: SYSTEM,
    solarsystemid2: SYSTEM, stationid: STATION, stationID: STATION, sendNotification() {} });
  const goods = buildSaleRunGoods({
    engine: { itemStore: items, corporationRuntimeState: { getCorporationOffices: () => [] } },
    standIn: { rolesFor: () => 0n, sessionFor: () => ({ success: true, data: { session: session() } }) },
  });
  return {
    buyer, seller, itemID, fills, units, addBid,
    balance: () => wallets.getCharacterWallet(seller).balance,
    bidRecord: (id) => escrow.getEscrowRecord(id),
    corpPilotSale: ({ price, quantity: sold = quantity }) => goods.sell({ memberID: seller, itemID, typeID: TYPE, quantity: sold, price, stationID: STATION }),
    playerSale: ({ price, quantity: sold = quantity }) => service.Handle_PlaceMultiSellOrder([[{ typeID: TYPE, itemID, stationID: STATION, price, quantity: sold }], false, 0], session()),
  };
}

module.exports = { START, STATION, TYPE, npcBidMarket };
