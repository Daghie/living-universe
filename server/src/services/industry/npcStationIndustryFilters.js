"use strict";

// What an NPC station lets players build and invent.
//
// TQ sends these as each activity's categories and groups in facilityManager
// GetFacilities (golden log "Career missions part 2 - Amarr", 2026-10-30: the
// Hedion University stations 60014602, 60014626 and 60014650 in low-sec Azedi
// and Korridi, the Zoar and Sons Factory 60006628 in 0.7 Ashokon, and the
// Center for Advanced Studies 60015215 in 1.0 Rotonos). The client turns them
// into the set of blueprints the facility accepts (industryCommon.Facility) and
// refuses any other blueprint with FACILITY_TYPE.
//
// Every station sent the same manufacturing categories and the same 36 ship
// groups. The low-sec stations also sent the six capital groups the high-sec
// stations left out. No station allowed strategic cruisers, tactical
// destroyers, subsystems, supercarriers or titans. Invention was limited to
// blueprints whose product is a ship, module, charge, drone, deployable,
// structure module or fighter, so relics cannot be invented at a station.
// Research and copying had no filter.

const MANUFACTURING_CATEGORY_IDS = Object.freeze([
  2, 4, 5, 7, 8, 17, 18, 20, 22, 23, 39, 40, 46, 65, 66, 87,
]);

const MANUFACTURING_SHIP_GROUP_IDS = Object.freeze([
  25, 26, 27, 28, 31, 324, 358, 380, 381, 419, 420, 463, 513, 540, 541, 543,
  830, 831, 832, 833, 834, 893, 894, 898, 900, 902, 906, 941, 1201, 1202, 1283,
  1527, 1534, 1972, 4902, 5087,
]);

// Dreadnought, carrier, capital industrial ship, force auxiliary, Lancer
// dreadnought and command carrier: sent only by the low-sec stations.
const LOW_SECURITY_CAPITAL_GROUP_IDS = Object.freeze([
  485, 547, 883, 1538, 4594, 5120,
]);

const INVENTION_CATEGORY_IDS = Object.freeze([6, 7, 8, 18, 22, 66, 87]);

// eveuniverse/security.py SecurityClassFromLevel: below 0.45 is low or null.
const HIGH_SECURITY_MINIMUM = 0.45;

const MANUFACTURING_ACTIVITY_ID = 1;
const INVENTION_ACTIVITY_ID = 8;

function isLowOrNullSecurity(security) {
  const numeric = Number(security);
  return Number.isFinite(numeric) && numeric < HIGH_SECURITY_MINIMUM;
}

/**
 * The categories and groups an NPC station accepts for one activity, or null
 * where the activity has no filter.
 */
function getNpcStationActivityFilter(activityID, security) {
  const numericActivityID = Number(activityID);
  if (numericActivityID === MANUFACTURING_ACTIVITY_ID) {
    return {
      categories: [...MANUFACTURING_CATEGORY_IDS],
      groups: isLowOrNullSecurity(security)
        ? [...MANUFACTURING_SHIP_GROUP_IDS, ...LOW_SECURITY_CAPITAL_GROUP_IDS]
        : [...MANUFACTURING_SHIP_GROUP_IDS],
    };
  }
  if (numericActivityID === INVENTION_ACTIVITY_ID) {
    return { categories: [...INVENTION_CATEGORY_IDS], groups: [] };
  }
  return null;
}

/** Whether a source blueprint's product passes an activity filter. */
function productPassesFilter(filter, productCategoryID, productGroupID) {
  if (!filter) {
    return true;
  }
  return filter.categories.includes(Number(productCategoryID)) ||
    filter.groups.includes(Number(productGroupID));
}

module.exports = {
  INVENTION_CATEGORY_IDS,
  LOW_SECURITY_CAPITAL_GROUP_IDS,
  MANUFACTURING_CATEGORY_IDS,
  MANUFACTURING_SHIP_GROUP_IDS,
  getNpcStationActivityFilter,
  productPassesFilter,
};
