"use strict";
const { isAmbientGas, ANOMALY, POLICY_VERSION } = require("./gasSiteCatalog");

// Executed inside the dungeon owner's durable mutation, before reconciliation.
// Identity, lifetime, encounter progress and recorded gas/custody all survive.
function migrate(instance, template, legacyMembers = []) {
  if (!isAmbientGas(instance) || instance.metadata?.gasPolicyVersion === POLICY_VERSION) return false;
  const originalSiteKind = instance.siteKind;
  const wasSignature = originalSiteKind === "signature";
  const siteID = Number(instance.metadata?.siteID || instance.spawnState?.siteID);
  if (!siteID) throw new Error("GAS_LEGACY_SITE_ID_MISSING:" + instance.instanceID);
  instance.siteKind = "anomaly";
  instance.entryObjectTypeID = ANOMALY.typeID;
  instance.siteKey = `sceneanomalysite:${instance.solarSystemID}:${siteID}`;
  instance.metadata = { ...instance.metadata, providerID: "sceneAnomalySite",
    gasPolicyVersion: POLICY_VERSION, gasLegacy: true,
    gasOriginalSiteKind: originalSiteKind,
    label: template?.populationHints?.safeFromNpc === true ? template.resolvedName
      : `${template?.resolvedName || instance.metadata?.label} (Defended)` };
  instance.spawnState = { ...instance.spawnState, groupID: ANOMALY.groupID,
    entryObjectTypeID: ANOMALY.typeID,
    populationHints: { ...(instance.spawnState?.populationHints || template?.populationHints), siteKind: "anomaly" } };
  if (wasSignature && legacyMembers.length) instance.spawnState.gasLegacyMembers = legacyMembers;
  return true;
}
module.exports = { migrate };
