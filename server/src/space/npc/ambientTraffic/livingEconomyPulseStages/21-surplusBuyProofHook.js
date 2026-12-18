"use strict";

// TEST ONLY (#593): the surplus buy proof hook (_secondary/factionMarkets/surplusBuyProof.js). Unset
// EVEJS_TEST_SURPLUS_BUY (every shipped install): one cached env read per process, nothing else. Set in a source
// checkout and with faction surplus sales ON: once per process, a player buys a few units of one open faction surplus
// ask through the stock buy path, just after station trading listed its asks.

const proof = require("../../../../_secondary/factionMarkets/surplusBuyProof");

module.exports = {
  id: "surplusBuyProofHook",
  order: 216,
  requires: ["runtimeState", "factionSurplusSalesEnabled", "markEconomyMetaDirty"],

  async run({ port }) {
    const spec = proof.readSpec();
    if (!spec || port.factionSurplusSalesEnabled() !== true) return;
    const buildToOrder = require("../../../../_secondary/factionMarkets/buildToOrder");
    await proof.run({ spec, state: port.runtimeState, rows: port.runtimeState.stationTrades || {},
      executeBuy: require("../../../../services/market/marketProxyService").__testHooks.executeBuyRequest,
      // The docked character session the stock buy path reads, built as the build-to-order test hook builds it.
      sessionFor: (row, stationID) => buildToOrder.testBidSession({ characterID: row.characterID, stationID }, {
        station: require("../../../../services/_shared/stationStaticData").getStationRecord(null, stationID) || {},
        character: require("../../../../services/character/characterState").getCharacterRecord(row.characterID) || {} }),
      factionOf: corporationID => require("../factionProductionOwners").getEmployer(corporationID)?.factionID || 0,
      log: message => require("../../../../utils/logger").info(message), markDirty: port.markEconomyMetaDirty });
  },
};
