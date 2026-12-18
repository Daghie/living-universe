"use strict";

const { CARGO_PURPOSE } = require("./collection");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

// Restart removes the old native projection under the existing safe-return
// fence, but resumes this owned journey from its saved position. Research
// cargo stays in its transfer receipt; a projection removal cannot credit it
// remotely at clone home, or create a second copy on rematerialization.
function createJourneyRecovery(d) {
  function capture(actor, flight, nativeCargo, entity) {
    const trip = flight?.manufacturerTrip;
    if (!trip || trip.actorID !== actor.actorID) return null;
    const items = nativeCargo.filter(row => row.cargoPurpose === CARGO_PURPOSE);
    const op = trip.cargoToken && d.pool().getOperation(trip.corporationID, trip.cargoToken);
    if (items.length && !op) throw Error("RESEARCH_CARGO_RECEIPT_REQUIRED");
    const totals = new Map();
    for (const item of items) totals.set(Number(item.typeID), (totals.get(Number(item.typeID)) || 0) + Number(item.quantity));
    if ([...totals].some(([typeID, quantity]) => quantity > Number(op?.items.find(item => item.typeID === typeID)?.quantity || 0))) {
      throw Error("RESEARCH_CARGO_EXCEEDS_RECEIPT");
    }
    const journey = flight.missionJourney?.ownerID === trip.id ? copy(flight.missionJourney) : null;
    if (journey) {
      journey.lastPosition = { kind: "coordinates", itemID: 0, radius: 0,
        position: copy(entity.position), direction: copy(entity.direction) };
      if (journey.stage === "travel") journey.physicalStage ||= "recover";
      const condition = {};
      for (const field of ["conditionState", "damageState", "capacitorChargeRatio", "shieldChargeRatio", "armorDamage", "hullDamage"])
        if (entity[field] !== undefined) condition[field] = copy(entity[field]);
      journey.hulls[actor.actorID] = { profileID: actor.profileID, typeID: entity.typeID,
        condition, cargo: copy(d.nativeCargo(entity.itemID)), modules: copy(d.nativeModules(entity.itemID)) };
    }
    return { items: [...totals].map(([typeID, quantity]) => ({ typeID, quantity })),
      snapshot: journey ? { tripID: trip.id, systemID: flight.currentSystemID, journey } : null };
  }
  function project(row) {
    const actor = d.actor(row.actorID), flight = d.flight(row.flightID);
    if (!actor || flight?.manufacturerTrip?.id !== row.researchJourney.tripID) return false;
    actor.shipCondition = copy(row.shipCondition); actor.shipEquipment = copy(row.shipEquipment);
    actor.remainingDroneBay = copy(row.remainingDroneBay);
    flight.currentSystemID = row.researchJourney.systemID;
    flight.missionJourney = copy(row.researchJourney.journey);
    d.journeys.recover(flight, row.atMs);
    d.mark(flight); d.markActor(actor);
    return d.checkpoint(row.atMs);
  }
  function complete(row) {
    const actor = d.actor(row.actorID), flight = d.flight(row.flightID);
    if (!actor || flight?.manufacturerTrip?.id !== row.researchJourney.tripID) return false;
    actor.liveEntityID = 0; actor.state = "virtual"; actor.currentSystemID = flight.currentSystemID;
    flight.entityIDs = (flight.entityIDs || []).filter(id => Number(id) !== row.entityID);
    flight.leadEntityID = flight.entityIDs[0] || 0;
    if (!flight.entityIDs.length) { flight.materialized = false; d.releaseBudget(flight); }
    flight.nextTransitionAtMs = row.atMs;
    d.mark(flight); d.markActor(actor);
    return d.checkpoint(row.atMs);
  }
  return { capture, project, complete };
}

module.exports = { createJourneyRecovery };
