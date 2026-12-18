"use strict";

// #308: after the online clock and replacement audit, before manufacturing.
const issuers = new WeakMap();
module.exports = {
  id: "factionShipCopies", order: 205,
  requires: ["runtimeState", "getPilotProductionUsage", "getCorporationStockLedger",
    "createFactionSupply", "workforce", "listReplacementRequirements", "commitFactionSource", "markEconomyMetaDirty"],
  run({ port, nowMs }) {
    const state = port.runtimeState;
    let issuer = issuers.get(state);
    if (!issuer) {
      issuer = require("../livingFactionShipBlueprintCopies").createIssuer((_state, assetIDs) => {
        port.commitFactionSource({ sourceRecords: assetIDs.map(id => ({ collection: "industryBlueprints", id })) });
        return true;
      }, () => port.markEconomyMetaDirty());
      issuers.set(state, issuer);
    }
    return issuer.review(state, {
      onlineMs: port.getCorporationStockLedger().factionResources.usageSnapshot().clock?.onlineMs || 0,
      nowMs, usage: port.getPilotProductionUsage(), stations: port.createFactionSupply().stations(),
      workerIndex: port.workforce.createWorkerIndex(state), requirements: port.listReplacementRequirements(),
    });
  },
};
