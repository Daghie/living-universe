"use strict";

// Law-enforcement patrols. Three-ship wings that hunt roaming pirates.

module.exports = {
  key: "police",
  planOrder: 30,
  emitOrder: 40,
  shipsPerFlight: 3,

  planShips(target, { quantiseShips }) {
    return quantiseShips(target, 0.15, 3);
  },

  // A patrol climbs as a wing rather than a ship at a time: frigates, then
  // cruisers, then battlecruisers, then a battleship with its escort. The pilot
  // hull ladder moves each of these pilots again once its tier is dealt, and it
  // deals them the wing's tier -- so the wing that launches as frigates is the
  // wing whose pilots have earned frigates.
  tiers: {
    entry: "policeRookie",
    competent: "policeStandard",
    experienced: "policeElite",
    specialist: "policeCommand",
  },

  regionalGroupKey({ legacyGroupID, groups, keys }) {
    if (legacyGroupID === groups.policeRookie) return keys.policeRookie;
    if (legacyGroupID === groups.policeStandard) return keys.policeStandard;
    if (legacyGroupID === groups.policeElite) return keys.policeElite;
    return keys.policeCommand;
  },

  // Deployment is selected around corporate bases with local economic work.
  routePool({ networkSpecs }) {
    return networkSpecs.network;
  },

  assignment: "patrol",
  roamingAssignment: "counter_roam",

  hostileTo: ["pirate"],
  roams: true,
  roamingSide: "responder",
};
