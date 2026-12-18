"use strict";

// +810 global combat missions P6 payout (go1q 67d, 6 Dec 2026): the level's BASE loyalty points of one
// global mission, for the stock runtime's LP formula.
//
// A global mission authors its ISK legs per offer (level pay x the site's difficulty ratio) but no LP.
// Its LP is the level's base LP x system security x Division Connections, exactly what stock pays a
// computed LP and what the block-1 LU combat generator authors per offer. The generator offers chain
// part 1 only; the stock settlement offers parts 2-3 from the registered shell with no generator call,
// so the base LP is read here by content ID from the same generated/combat-global.json the content
// registration and the generator use (agentMissionRuntime's LU seam calls this for every part).
//
// A missing or broken catalogue answers 0, and the stock pay path stays for every other mission.

const content = require("./content");

const CATALOG_FILE = "combat-global.json";

let payIndexCache = null;

function payIndex() {
  if (payIndexCache) return payIndexCache;
  let catalog = null;
  try {
    catalog = content.catalogFor(CATALOG_FILE);
  } catch (_error) {
    catalog = null;
  }
  const byContentID = new Map();
  for (const row of (catalog && Array.isArray(catalog.missions)) ? catalog.missions : []) {
    const contentID = Number(row && row.contentID);
    const baseLP = Number(row && row.reward && row.reward.baseLP);
    if (Number.isInteger(contentID) && contentID > 0 && Number.isFinite(baseLP) && baseLP > 0) {
      byContentID.set(contentID, baseLP);
    }
  }
  payIndexCache = byContentID;
  return payIndexCache;
}

/** The level's base loyalty points of one global mission, or 0 when the ID is not a global mission. */
function baseLoyaltyPointsFor(missionID) {
  const contentID = Number(missionID);
  if (!Number.isInteger(contentID) || contentID <= 0) return 0;
  return payIndex().get(contentID) || 0;
}

module.exports = { CATALOG_FILE, baseLoyaltyPointsFor, _testing: { reset() { payIndexCache = null; } } };
