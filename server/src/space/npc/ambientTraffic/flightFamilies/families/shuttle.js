"use strict";

// Kept as a named doctrine for explicit journeys. No ambient shuttle quota.

module.exports = {
  key: "shuttle",
  planOrder: 60,
  emitOrder: 10,
  shipsPerFlight: 1,
  populationEnabled: false,

  planShips() {
    return 0;
  },

  bands: [
    { group: "shuttle", rung: 1 },
  ],

  regionalGroupKey({ keys }) {
    return keys.shuttle;
  },

  logisticsRouted: true,
  assignment: "courier",
};
