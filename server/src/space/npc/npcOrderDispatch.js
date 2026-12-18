"use strict";

// One copy of send-these-hulls-at-that-hull.
//
// Alliance defence, escort protection and the alliance FC's persistent fleets all issue the
// same {type:"attack"} / {type:"resume"} pair, and all three need the same question answered
// before they issue it: is the order this controller is flying still the one *we* asked for?
// Answering it from a remembered orderID rather than from the controller's current target is
// what stops a stand-down resuming an order some other caller has since placed -- a controller
// that was rebuilt underneath us hands out a fresh orderID, and the stale entry no longer
// matches.
//
// Target selection stays with the caller. The two shapes it asks for are spread, so a defence
// wing does not stack four hulls on one frigate, and focus, so an escort answers the ship
// actually doing the damage; neither is this module's decision to make.
function createNpcOrderDispatch(d) {
  const issued = new Map();
  const npc = () => d.npc();

  // The controller only if it is still flying this owner's remembered order.
  function held(entityID, ownerID) {
    const prior = issued.get(entityID);
    if (!prior || prior.ownerID !== ownerID) return null;
    const controller = npc().getControllerByEntityID(entityID);
    return controller?.manualOrder?.orderID === prior.orderID ? controller : null;
  }

  // Re-issuing an identical order every pass would reset the think clock and
  // churn order IDs, so an order already on target is left alone.
  function issueOne(ownerID, entityID, order) {
    const controller = held(entityID, ownerID);
    if (controller && Object.keys(order).every(key => controller.manualOrder[key] === order[key])) return true;
    const result = npc().issueManualOrder(entityID, order);
    if (!result?.success) return false;
    issued.set(entityID, { ownerID, orderID: result.orderID });
    return true;
  }

  const engageOne = (ownerID, entityID, targetID, allowWeapons) => issueOne(ownerID, entityID,
    { type: "attack", targetID, ...(allowWeapons === undefined ? {} : { allowWeapons }) });
  // A warp-follow range lets the hull warp after a target that is off grid.
  // A warp-arrival range makes that warp land that far off the target (a battleship lands at its weapon range, not in the target's face).
  const followOne = (ownerID, entityID, targetID, followRangeMeters, warpFollowRangeMeters = 0, warpArrivalRangeMeters = 0) =>
    issueOne(ownerID, entityID, { type: "follow", targetID, followRangeMeters,
      ...(warpFollowRangeMeters > 0 ? { warpFollowRangeMeters } : {}),
      ...(warpArrivalRangeMeters > 0 && warpFollowRangeMeters > 0 ? { warpArrivalRangeMeters } : {}) });

  function engage({ ownerID, entityIDs, targetIDs, spread = true, allowWeapons }) {
    if (!targetIDs?.length) return 0;
    let engaged = 0;
    entityIDs.forEach((entityID, index) => {
      const targetID = spread ? targetIDs[index % targetIDs.length] : targetIDs[0];
      if (engageOne(ownerID, entityID, targetID, allowWeapons)) engaged += 1;
    });
    return engaged;
  }

  // Stand down. Only an order this owner still holds is resumed; the entry goes
  // either way, because an owner that has let go must not resume it later.
  function clear({ ownerID, entityIDs = null }) {
    for (const entityID of entityIDs || [...issued.keys()]) {
      const prior = issued.get(entityID);
      if (!prior || prior.ownerID !== ownerID) continue;
      if (held(entityID, ownerID)) npc().issueManualOrder(entityID, { type: "resume" });
      issued.delete(entityID);
    }
  }

  // A controller that no longer exists cannot be resumed, and its entry would
  // otherwise keep this cache growing for the life of the process.
  function prune() {
    for (const entityID of [...issued.keys()]) {
      if (!npc().getControllerByEntityID(entityID)) issued.delete(entityID);
    }
  }

  return { engage, engageOne, followOne, issueOne, clear, prune, size: () => issued.size };
}

module.exports = { createNpcOrderDispatch };
