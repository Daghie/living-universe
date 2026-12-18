"use strict";

// TEST ONLY: the market phase A proof hook (_secondary/factionMarkets/phaseAProof.js). Unset
// EVEJS_TEST_PHASE_A_IMPORT (every shipped install): one cached env read per process, nothing else. Set in a
// source checkout and with market imports ON: marks the named shortage lasting, seeds one in-reach remote seller
// once per world and logs the import chain, just before station trading reviews the key.

const proof = require("../../../../_secondary/factionMarkets/phaseAProof");
const { marketDaemonClient } = require("../../../../services/market/marketDaemonClient");

module.exports = {
  id: "phaseAProofHook",
  order: 212,
  requires: ["runtimeState", "marketImportsEnabled", "getOnlineMs", "catalog", "markEconomyMetaDirty", "getDockedStationID"],

  async run({ port, livingState, workBudget }) {
    const spec = proof.readSpec();
    if (!spec || port.marketImportsEnabled() !== true) return;
    const worldData = require("../../../worldData");
    const employers = require("../factionProductionOwners");
    const onlineMs = port.getOnlineMs();
    const imports = require("../../../../_secondary/factionMarkets/imports").createMarketImports({
      state: port.runtimeState, onlineMs, getFactionID: corporationID => employers.getEmployer(corporationID)?.factionID });
    const homeOf = stationID => {
      const row = worldData.getStationByID(Number(stationID));
      return row ? { solarSystemID: Number(row.solarSystemID), regionID: Number(row.regionID) } : null;
    };
    const { isCargoHauler } = require("../../../../_secondary/factionMarkets/imports");
    // `auto`: a docked cargo hauler of that faction at the home station (the collection reserve needs one).
    const hasHauler = (factionID, stationID) => Object.values(livingState?.flights || {}).some(flight =>
      flight.phase === "docked" && isCargoHauler(flight, livingState.actors) &&
      employers.getEmployer(flight.homeCorporationID)?.factionID === Number(factionID) &&
      Number(port.getDockedStationID(flight)) === Number(stationID));
    const seed = request => {
      const call = () => marketDaemonClient.call("AdjustSeedStock", request);
      return workBudget && typeof workBudget.waitFor === "function" ? workBudget.waitFor("phase-a-proof-seed", call) : call();
    };
    await proof.run({ spec, state: port.runtimeState, onlineMs, imports,
      home: spec.auto ? null : homeOf(spec.stationID), homeOf, hasHauler,
      anchorOf: typeID => Number(port.catalog.getGood(typeID)?.priceAnchor) || 0,
      regionOf: systemID => Number(worldData.getSolarSystemByID(Number(systemID))?.regionID) || 0,
      stationsForSystem: systemID => worldData.getStationsForSystem(Number(systemID)) || [],
      anchorPrice: spec.auto ? 0 : Number(port.catalog.getGood(spec.typeID)?.priceAnchor) || 0,
      seed, metrics: port.runtimeState.metrics || {}, trades: Object.values(port.runtimeState.stationTrades || {}),
      log: message => require("../../../../utils/logger").info(message), markDirty: port.markEconomyMetaDirty });
  },
};
