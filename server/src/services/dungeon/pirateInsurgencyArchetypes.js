"use strict";

// appConst.dunArchetypesInsurgencySites in the 24.02 anomaly tracker.
const PIRATE_INSURGENCY_ARCHETYPES = Object.freeze([72, 73, 74, 75, 76, 77, 78, 79]);

function isNativeInsurgencyTemplate(templateID, archetypeID) {
  return templateID.startsWith("client-dungeon:") && PIRATE_INSURGENCY_ARCHETYPES.includes(archetypeID);
}

module.exports = { PIRATE_INSURGENCY_ARCHETYPES, isNativeInsurgencyTemplate };
