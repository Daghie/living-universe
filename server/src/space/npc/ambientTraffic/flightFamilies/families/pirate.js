"use strict";

// Hostile gangs. The only family that carries a pirate faction identity, that
// spawns with weapons live, and that roams looking for a fight.

module.exports = {
  key: "pirate",
  planOrder: 10,
  emitOrder: 60,
  shipsPerFlight: 4,

  planShips(target, { quantiseShips }) {
    return quantiseShips(target, 0.19, 4);
  },

  bands: [
    { upTo: 62, group: "pirateStandard", rung: 1 },
    { upTo: 87, group: "pirateVeteran", rung: 2 },
    { upTo: 98, group: "pirateElite", rung: 3 },
    { group: "pirateCommand", rung: 4 },
  ],

  // Gang strength tracks how lawless the route is, not the flight's index.
  regionalGroupKey({ route, getPirateGroupKeyForSecurity, getRouteMinimumSecurity }) {
    return getPirateGroupKeyForSecurity(getRouteMinimumSecurity(route));
  },

  routePool({ networkSpecs }) {
    return networkSpecs.pirate;
  },

  assignment: "raiding",
  campaignAssignment: "combat",

  usesPirateFaction: true,
  hostileTo: ["police"],
  roams: true,
  roamingSide: "aggressor",
  aggressiveSpawn: true,
};
