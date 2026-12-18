"use strict";

// One fixed input for the market snapshot: used to pin that schema 3 = schema 2 + phantomBids.
const DAY = 86_400_000;
const nowMs = 40 * DAY;
const goods = [
  { typeID: 34, name: "Tritanium", priceAnchor: 10, targetQuantity: 100 },
  { typeID: 35, name: "Pyerite", priceAnchor: 20, targetQuantity: 50 },
];
const station = (id, factionID, hubTier) => ({ stationID: id, name: `Dock ${id}`, regionID: 1, regionName: "Test region",
  hubTier, security: 0.7, factionID });

module.exports = function snapshotInput() {
  return {
    catalog: { STATIONS: [station(1, 9, "regional"), station(2, 9, "local"), station(3, 8, "local")], TRADE_GOODS: goods,
      getTargetQuantity: (_station, good) => good.targetQuantity },
    stockMap: new Map([["1:34", { quantity: 80, price: 11 }], ["2:34", { quantity: 0, price: 12 }], ["2:35", { quantity: 20, price: 19 }]]),
    factionBalances: [{ factionID: 9, stationID: 1, typeID: 34, available: 30 }],
    stationTrades: {
      a: { kind: "buy", status: "settled", corporationID: 90, stationID: 1, destinationStationID: 2, typeID: 34, quantity: 10, price: 10, settledAtMs: nowMs - DAY },
      b: { kind: "buy", status: "settled", corporationID: 90, stationID: 2, destinationStationID: 1, typeID: 35, quantity: 5, price: 21, settledAtMs: nowMs - 2 * DAY },
    },
    procurementOrders: { 7: { orderID: "7", corporationID: 90, stationID: 1, typeID: 34, state: "open", price: 9, remainingQuantity: 20, createdAtMs: nowMs - DAY, updatedAtMs: nowMs } },
    factionAccounts: { 9: { factionID: 9 }, 8: { factionID: 8 } },
    employerOf: (id) => (id === 90 ? { factionID: 9 } : null),
    buyingSkips: { 9: { shopReserve: 2, buyLimit: 1 } },
    nowMs,
  };
};
