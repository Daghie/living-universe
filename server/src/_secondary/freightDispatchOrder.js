"use strict";

const { CLASSES } = require("./factionDeliveryQueue");

function requestClass(request) {
  return request.demandClass === "reserve" ? request.reservePurpose === "working" ? "working" : "reserve" : "factory";
}

// A factory tag describes the original combined target. Once its real bill is
// covered, the remaining buffer must compete at its own importance.
function dispatchClass(offer) {
  if (offer.deliveryClass === "factory" && offer.remainderClass && !(offer.factoryInputNeeded > 0)) return offer.remainderClass;
  if (Object.hasOwn(CLASSES, offer.deliveryClass)) return offer.deliveryClass;
  // Auxiliary collection already distinguishes a factory destination from hub
  // shelves. Keep those bounded planners and their existing destination choices.
  if (offer.miningDropoff || offer.planetaryPickup && !offer.hubTier) return "factory";
  return offer.reserveTopup || offer.hubTier ? "reserve" : "resupply";
}

// One bounded offer index for this planning round; no world reads or retention.
// Filtering keeps the existing offer order and observes load/forecast decrements.
function createFreightDispatchOrder({ opportunities }) {
  const byFaction = new Map(), classes = Object.keys(CLASSES);
  for (const offer of opportunities) {
    if (!byFaction.has(offer.factionID)) byFaction.set(offer.factionID, []);
    byFaction.get(offer.factionID).push(offer);
  }
  return {
    classes,
    offers(factionID, importance, forecast = offer => offer) {
      return (byFaction.get(factionID) || []).filter(offer => offer.sourceAvailable > 0 &&
        offer.destinationNeeded > 0 && (dispatchClass(offer) === importance || dispatchClass(forecast(offer)) === importance));
    },
  };
}

module.exports = { requestClass, dispatchClass, createFreightDispatchOrder };
