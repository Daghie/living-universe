"use strict";

// #255 faction markets: one answer to "how much of this may a faction offer".
//
// Phase 0 keeps the review and the exchange's sale ceiling on the same count of
// ready mineral stock: only reserve bases the faction may still reach
// (`authorizeTransport`) count. Before this, the review summed every base and
// could propose a sale the exchange then refused each review.

function readyMineralStock({ pool, access, faction, typeID }) {
  if (!faction) return 0;
  const factionID = faction.factionID;
  return (faction.bases || []).reduce((sum, base) => sum +
    (access.authorizeTransport({ factionID }, base.stationID)
      ? pool.available(factionID, typeID, base.stationID) : 0), 0);
}

module.exports = { readyMineralStock };
