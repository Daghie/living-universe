"use strict";

// Deliver Item corporation projects.
//
// Every corporation office has a "Projects" hangar, flag 184
// (flagCorpGoalDeliveries). Moving items into it is how a member contributes
// to a Deliver Item project: one unit of progress per unit delivered. Members
// have drop access only; viewing and taking use the Deliveries hangar roles.
//
// The client refuses a drop it knows to be wrong before sending it
// (eve/client/script/environment/invControllers.py:907-930
// BaseCorpContainer._IsItemExpected): the type must be wanted by an active
// Deliver Item project for this office (or for any office), and the quantity
// may not exceed what this pilot can still contribute
// (goalsController.get_items_pending_delivery). The server repeats that check
// with the same two UserErrors, and adds the item-state rules the client does
// not check: hulls must be packaged, nothing that holds other items, nothing
// damaged. Those are refused with the type message ("hangar only accepts
// items required by projects"), because the client has no dedicated one.

const path = require("path");

const goals = require("./corpGoalsState");
const notices = require("./corpGoalNotices");
const { throwWrappedUserError } = require(path.join(__dirname, "../../common/machoErrors"));

const FLAG_CORP_GOAL_DELIVERIES = 184;
const SHIP_CATEGORY_ID = 6;
// UI/Inventory/GoalDeliveriesHangar (message 656394).
const PROJECTS_HANGAR_NAME = "Projects";

function isGoalDeliveriesFlag(flagID) {
  return Number(flagID) === FLAG_CORP_GOAL_DELIVERIES;
}

function officeMatches(goalOfficeID, office) {
  if (!goalOfficeID) {
    return true; // free_office: any office of the corporation
  }
  if (!office) {
    return false;
  }
  return [office.itemID, office.officeID, office.officeFolderID].some(
    (candidate) => Number(candidate) > 0 && Number(candidate) === Number(goalOfficeID),
  );
}

// Oldest project first, so deliveries fill projects in the order they were set.
function listDeliveryGoals(corporationID, office, typeID) {
  return goals
    .getGoalsForCorporation(corporationID)
    .filter(
      (goal) =>
        goal.state === goals.GOAL_STATE.ACTIVE &&
        goal.deliverItem &&
        Number(goal.deliverItem.typeID) === Number(typeID) &&
        officeMatches(goal.deliverItem.officeID, office) &&
        !(goal.funding && goal.funding.state === "reserving"),
    )
    .sort((left, right) => left.createdAtMs - right.createdAtMs);
}

function getAcceptableQuantity(corporationID, characterID, office, typeID) {
  return listDeliveryGoals(corporationID, office, typeID).reduce(
    (sum, goal) => sum + goals.getRemainingContributionForCharacter(goal, characterID),
    0,
  );
}

function hasPositive(state, key) {
  const value = Number(state && state[key]);
  return Number.isFinite(value) && value > 0;
}

// Same damage markers repackaging refuses on (station/repackagingSupport.js
// getUnsafeCorporationRepackageState).
function isDamaged(item) {
  for (const state of [item && item.moduleState, item && item.conditionState]) {
    if (!state || typeof state !== "object") {
      continue;
    }
    if (hasPositive(state, "damage") || hasPositive(state, "armorDamage") || state.incapacitated) {
      return true;
    }
  }
  return false;
}

function hasContents(item) {
  // Only an assembled item can hold anything.
  if (!item || Number(item.singleton) === 0) {
    return false;
  }
  const { listContainerItems } = require("../inventory/itemStore");
  return listContainerItems(null, item.itemID).length > 0;
}

function getCorporationName(corporationID) {
  try {
    const record = require("./corporationState").getCorporationRecord(corporationID);
    return String((record && (record.corporationName || record.name)) || "");
  } catch (error) {
    return "";
  }
}

function refuseType(corporationID, typeID) {
  throwWrappedUserError("CannotMoveTypeToGoalDeliveries", {
    containerName: PROJECTS_HANGAR_NAME,
    corpName: getCorporationName(corporationID),
    item: Number(typeID) || 0,
  });
}

function refuseQuantity(corporationID, typeID, quantity, expectedQuantity) {
  throwWrappedUserError("CannotMoveQuantityToGoalDeliveries", {
    containerName: PROJECTS_HANGAR_NAME,
    corpName: getCorporationName(corporationID),
    item: Number(typeID) || 0,
    quantity: Number(quantity) || 0,
    expectedQuantity: Number(expectedQuantity) || 0,
  });
}

// Throws the client's UserError when this move may not enter the Projects
// hangar. pendingByType (optional Map typeID -> units) accumulates a batch that
// has not been credited yet, so a MultiAdd preflight sees the whole selection.
function assertGoalDelivery({
  corporationID,
  characterID,
  office,
  item,
  quantity,
  pendingByType = null,
}) {
  const typeID = Number(item && item.typeID) || 0;
  if (
    (Number(item && item.categoryID) === SHIP_CATEGORY_ID && Number(item.singleton) !== 0) ||
    isDamaged(item) ||
    hasContents(item)
  ) {
    refuseType(corporationID, typeID);
  }
  const pending = pendingByType ? pendingByType.get(typeID) || 0 : 0;
  const acceptable = getAcceptableQuantity(corporationID, characterID, office, typeID) - pending;
  if (acceptable <= 0) {
    refuseType(corporationID, typeID);
  }
  const units = Math.max(0, Math.trunc(Number(quantity) || 0));
  if (units > acceptable) {
    refuseQuantity(corporationID, typeID, units, acceptable);
  }
  if (pendingByType) {
    pendingByType.set(typeID, pending + units);
  }
}

// Credits a delivery that has already been moved into the hangar. Returns the
// number of units credited.
function creditGoalDelivery({ corporationID, characterID, office, typeID, quantity }) {
  let left = Math.max(0, Math.trunc(Number(quantity) || 0));
  for (const goal of listDeliveryGoals(corporationID, office, typeID)) {
    if (left <= 0) {
      break;
    }
    const result = goals.recordGoalContribution(goal.goalID, characterID, left);
    if (!result.success || result.data.credited <= 0) {
      continue;
    }
    left -= result.data.credited;
    const updated = result.data.goal;
    notices.publishContributed(
      updated,
      characterID,
      result.data.previousProgress,
      result.data.currentProgress,
    );
    notices.publishProgressed(updated);
    if (result.data.completed) {
      notices.publishCompleted(updated);
      if (updated.funding) {
        require("./corpGoalFunding").settleAsync(updated.goalID).catch(() => {});
      }
    }
  }
  return Math.max(0, Math.trunc(Number(quantity) || 0)) - left;
}

module.exports = {
  FLAG_CORP_GOAL_DELIVERIES,
  assertGoalDelivery,
  creditGoalDelivery,
  getAcceptableQuantity,
  isGoalDeliveriesFlag,
};
