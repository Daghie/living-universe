"use strict";

// TEST ONLY: the escorted / pirate pick-up proof hook (_secondary/factionMarkets/pickupProof.js). Unset
// EVEJS_TEST_ESCORTED_PICKUP (every shipped install): one cached env read per process, nothing else. Set in a source
// checkout and with escorted routes ON: seeds ONE cheap reachable seller per kind (empire low-sec, pirate home claim)
// for a target station trading really tried to buy for, just before station trading reviews it.

const proof = require("../../../../_secondary/factionMarkets/pickupProof");
const { marketDaemonClient } = require("../../../../services/market/marketDaemonClient");

module.exports = {
  id: "pickupProofHook",
  order: 213,
  requires: ["runtimeState", "marketEscortedRoutesEnabled", "catalog", "markEconomyMetaDirty", "getDockedStationID"],

  async run({ port, livingState, nowMs, workBudget }) {
    const spec = proof.readSpec();
    if (!spec || port.marketEscortedRoutesEnabled() !== true) return;
    const worldData = require("../../../worldData");
    const employers = require("../factionProductionOwners");
    const { isCargoHauler } = require("../../../../_secondary/factionMarkets/imports");
    const engine = require("../../../../modApi");
    const escorted = require("../../../../_secondary/marketEscortedRoutes");
    const authority = engine.livingEmpireTerritory.forWorld(worldData);
    const factionOfFlight = flight => employers.getEmployer(flight.homeCorporationID)?.factionID;
    const hauler = need => Object.values(livingState?.flights || {}).find(flight =>
      flight.phase === "docked" && !flight.freightJobID && isCargoHauler(flight, livingState.actors) &&
      factionOfFlight(flight) === need.factionID && Number(port.getDockedStationID(flight)) === need.stationID) || null;
    const reachMap = found => new Map([...found].map(([id, row]) => [Number(id), row.jumps]));
    const seed = request => {
      const call = () => marketDaemonClient.call("AdjustSeedStock", request);
      return workBudget && typeof workBudget.waitFor === "function" ? workBudget.waitFor("pickup-proof-seed", call) : call();
    };
    // #594: world time for the re-arm; a target an open procurement bid covers is never chosen (station trading only
    // buys the shortfall left after open bids, so such a seed would never be bought - run8's empire case).
    // Read once, and only when a target is being chosen.
    let openBids = null;
    const openBid = need => (openBids ||= port.procurement?.listOpenOrders?.(port.runtimeState) || []).some(order => Number(order.stationID) === need.stationID &&
      Number(order.typeID) === need.typeID && Number(order.remainingQuantity) > 0);
    await proof.run({ spec, state: port.runtimeState, hauler, nowMs, openBid,
      homeOf: stationID => {
        const row = worldData.getStationByID(Number(stationID));
        return row ? { solarSystemID: Number(row.solarSystemID), regionID: Number(row.regionID) } : null;
      },
      // The escorted empire rule: own high-sec + low-sec, never null-sec or another empire's high-sec.
      empireReach: (factionID, systemID) => authority.permits(factionID, systemID)
        ? reachMap(engine.territoryReach.reach(authority.graph, [Number(systemID)],
          id => authority.permits(factionID, id) || escorted.lowsecSystem(worldData, id), 12)) : new Map(),
      // The pirate home rule: inside the hauler corporation's own claim (the claim reserve() reads).
      claimReach: (flight, systemID) => {
        const claim = new Set((engine.livingTerritories.forState(livingState).corporation(flight.homeCorporationID)
          ?.pirateTerritory?.claimedSystemIDs || []).map(Number));
        return claim.has(Number(systemID))
          ? reachMap(engine.territoryReach.reach(authority.graph, [Number(systemID)], id => claim.has(Number(id)), 12)) : null;
      },
      lowsec: systemID => escorted.lowsecSystem(worldData, systemID),
      regionOf: systemID => Number(worldData.getSolarSystemByID(Number(systemID))?.regionID) || 0,
      stationsForSystem: systemID => worldData.getStationsForSystem(Number(systemID)) || [],
      anchorOf: typeID => Number(port.catalog.getGood(typeID)?.priceAnchor) || 0,
      seed, log: message => require("../../../../utils/logger").info(message), markDirty: port.markEconomyMetaDirty });
  },
};
