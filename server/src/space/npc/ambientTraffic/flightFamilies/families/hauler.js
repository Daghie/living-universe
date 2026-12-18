"use strict";

// Ordinary freight sails as three freighters and no escorts: guards are reserved
// per shipment from cargo value and route risk. The two hulls that used to ride
// along as permanent escorts are freight capacity here instead.
//
// Freight uses the budget left after mining and security, including what used to
// fund unassigned shuttles.

module.exports = {
  key: "hauler",
  planOrder: 50,
  emitOrder: 20,
  shipsPerFlight: 3,

  planShips(target, { reservedShips }) {
    return Math.max(0, target - reservedShips);
  },

  bands: [
    // Five bands over four rungs: a bulk Tayra is a better fit of the hull the
    // standard wing already flies, so the two share rung two and the step up is
    // the Bustard, which is a different class of hull rather than a better one.
    { upTo: 55, group: "haulerCivilian", rung: 1 },
    { upTo: 82, group: "haulerStandard", rung: 2 },
    { upTo: 94, group: "haulerBulk", rung: 2 },
    { upTo: 99, group: "haulerSecure", rung: 3 },
    { group: "haulerTrunk", rung: 4 },
  ],

  regionalGroupKey({ legacyGroupID, groups, keys }) {
    if (legacyGroupID === groups.haulerCivilian) return keys.haulerCivilian;
    if (legacyGroupID === groups.haulerStandard) return keys.haulerStandard;
    if (legacyGroupID === groups.haulerBulk) return keys.haulerBulk;
    if (legacyGroupID === groups.haulerSecure) return keys.haulerSecure;
    return keys.haulerTrunk;
  },

  logisticsRouted: true,
  // No dedicated label: a hauler with no freight job reports its own family.
  assignment: "hauler",
};
