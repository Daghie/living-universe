"use strict";

// Lazy modApi boundary: the world still owns native movement, inventory and
// identity. Secondary fleets receive the same factories as LU, not a second
// simulator or a second stock ledger.
function createPorts() {
  const npcData = require("../npcData");
  let skillTiers;
  return {
    npcData,
    repository: require("../../../gameStore/tableRepository").createTableRepository("in-space"),
    nativeStore: require("../nativeNpcStore"),
    nativeService: require("../nativeNpcService"),
    nativeWrecks: require("../nativeNpcWreckService"),
    pilotDirectory: require("./livingUniversePilotDirectory"),
    nativeOwners: require("../../../_secondary/capsuleerRecovery/nativeOwners"),
    physicalBudget: require("../npcPhysicalBudget"),
    createRecovery: require("./livingCapsuleerRecovery").createLivingCapsuleerRecovery,
    createGroups: require("./livingCapsuleerGroups").createLivingCapsuleerGroups,
    createTravel: require("./livingMissionTravel").createMissionTravel,
    createSupply: require("./livingDeploymentSupply").createDeploymentSupply,
    travelPorts: owner => require("./livingUniverseRuntime").createExternalTravelPorts(owner),
    ledger: () => require("./livingCorporationStock").getDefaultCorporationStockLedger(),
    skillTier: doctrineID => {
      skillTiers ||= new Map(npcData.listNpcLoadouts().map(row => [row.governance?.doctrineID, row.governance?.skillTier || ""]));
      return skillTiers.get(doctrineID) || "";
    },
  };
}
module.exports = { createPorts, normalizeItems: items => require("./livingDeploymentStock").normalizeItems(items) };
