"use strict";

// A member's hull killed on grid outside a fleet op (on-grid salvage and
// explorer hulls): the loss is booked as a fleet op's is (the pod goes home,
// the corp's SRP follows), then the wreck is claimed for the member and corp.
// Same order as the op loss checks: the claim comes last and in a finally, so
// it can never undo the loss and still happens if booking throws.

const { claimMemberWreck, wreckOf } = require("./memberWrecks");

// deps: { recordLoss(request) -> { success, errorMsg }, memberWrecks, log }
// Returns a function (loss) -> { booked, reason? }; it never throws.
//   loss: { scene, entityID, shipItemID, characterID, corporationID, systemID, key, label, wreckSeen }
//   shipItemID is the ship that died, which need not be the member's active
//   hull (an on-grid salvage hull is a branch's second ship). wreckSeen: the
//   caller already saw the wreck (a PI ship whose loss is booked after a
//   restart): the loss is booked without it, and there is no wreck to claim.
function createHullLossBooker(deps = {}) {
  const { recordLoss, memberWrecks = null, log = null } = deps;
  if (typeof recordLoss !== "function") throw new TypeError("createHullLossBooker requires recordLoss");
  return function bookHullLoss(loss = {}) {
    const { scene, entityID, shipItemID, characterID, corporationID, systemID, key, label = "hull", wreckSeen = false } = loss;
    const wreck = wreckOf(scene, entityID);
    if (!wreck && !wreckSeen) {
      // Without a wreck the engine removed the hull for another reason: no loss.
      if (log) log.warn(`[HullLoss] ${label} ${entityID} of ${characterID} left the scene without a wreck; no loss booked`);
      return { booked: false, reason: "no wreck" };
    }
    let result = { booked: false, reason: "not booked" };
    try {
      const lost = recordLoss({ characterID, corporationID, solarSystemID: systemID, key, hullItemID: shipItemID });
      if (lost && lost.success === false) {
        if (log) log.warn(`[HullLoss] loss of ${characterID} (${label}) not booked: ${lost.errorMsg}`);
        result = { booked: false, reason: lost.errorMsg || "refused" };
      } else {
        result = { booked: true };
      }
    } catch (error) {
      if (log) log.warn(`[HullLoss] loss of ${characterID} (${label}) not booked: ${error.message}`);
      result = { booked: false, reason: error.message };
    } finally {
      if (wreck) claimMemberWreck({ memberWrecks, op: { opID: label, corporationID }, wreck, characterID, scene, log });
    }
    return result;
  };
}

module.exports = { createHullLossBooker, wreckOf };
