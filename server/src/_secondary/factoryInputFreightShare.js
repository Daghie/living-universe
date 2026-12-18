"use strict";

// Owner decision, 13 October 2026. One tuning point for the planning-round share.
const FACTORY_INPUT_CREW_SHARE = 0.5;
const isFactoryInput = offer => offer.stockOnly === true && offer.factoryInputNeeded > 0;

function freeCrew(flight) {
  return ["hauler", "convoy"].includes(flight.family) && !flight.retirementOperationID &&
    flight.phase === "docked" && !flight.freightJobID && !flight.shipmentEscort && !flight.freightReposition;
}

// Count the existing free roster once. The pass's assignment ceiling bounds how
// many crews of any one faction can receive work in this round. Urgent work does
// not spend the input offer budget; an unusable input offer spills to normal work.
function createFactoryInputFreightShare({ flights, employerOf, hasCarrier, limit, remainingSlots = () => limit, trace = null }) {
  const counts = new Map(), remaining = new Map();
  for (const flight of flights) {
    if (!freeCrew(flight) || !hasCarrier(flight)) continue;
    const owner = employerOf(flight.homeCorporationID);
    if (owner) { counts.set(owner.factionID, (counts.get(owner.factionID) || 0) + 1); trace?.freeCrew(owner.factionID); }
  }
  function choose(flight, offers, chooseWork) {
    const id = employerOf(flight.homeCorporationID)?.factionID;
    if (freeCrew(flight) && !remaining.has(id)) {
      remaining.set(id, Math.ceil(Math.min(counts.get(id) || 0, Math.max(0, remainingSlots())) * FACTORY_INPUT_CREW_SHARE));
      trace?.inputShare(id, remaining.get(id));
    }
    if (!freeCrew(flight) || !(remaining.get(id) > 0) || !offers.some(isFactoryInput)) return chooseWork(offers);
    trace?.offeredInputFirst(id, flight);
    // Owner decision, 14 October 2026: also precede #290's ordinary resupply.
    // Grounded needs, higher-ranked factory work and other winners keep their rank.
    const normal = chooseWork(offers);
    const selected = normal?.candidate || normal?.reposition || normal;
    if (selected && !selected.reserveTopup && selected.deliveryClass !== "resupply") return normal;
    return chooseWork(offers.filter(isFactoryInput)) || normal;
  }
  function assigned(flight, offer) {
    if (!isFactoryInput(offer) && !offer.reserveTopup) return;
    const id = employerOf(flight.homeCorporationID)?.factionID;
    remaining.set(id, Math.max(0, (remaining.get(id) || 0) - 1));
  }
  return { choose, assigned };
}

module.exports = { FACTORY_INPUT_CREW_SHARE, createFactoryInputFreightShare, freeCrew, isFactoryInput };
