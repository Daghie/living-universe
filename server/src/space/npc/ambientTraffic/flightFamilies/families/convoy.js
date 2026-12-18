"use strict";

// Frontier freight: three secure freighters. No escorts ride along -- guards are
// reserved per shipment from cargo value and route risk -- so this share buys
// specialised frontier cargo capacity rather than a formation.
//
// The share is unchanged at 3% of ships. It used to be written as 2% escorts
// scaled up by the formation size, which produced the same number.

module.exports = {
  key: "convoy",
  planOrder: 40,
  emitOrder: 30,
  shipsPerFlight: 3,

  planShips(target, { quantiseShips }) {
    return quantiseShips(target, 0.03, 3);
  },

  bands: [
    // Bustards, which is the same class the hauler family's rung three flies.
    { group: "convoySecure", rung: 3 },
  ],

  regionalGroupKey({ keys }) {
    return keys.convoySecure;
  },

  logisticsRouted: true,
  assignment: "escort",
};
