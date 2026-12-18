"use strict";

const KIND = "security_rearm";
const recovering = flight => flight?.missionJourney?.kind === KIND;
const docked = flight => recovering(flight) && flight.missionJourney.status === "arrived" &&
  flight.missionJourney.stage === "holding" && flight.phase === "docked" && !flight.materialized;

// Only the crew of a guard already visited by protection. Fit resolution uses
// the existing deployment resolver; no inventory listing or population walk.
function createSecurityStandbyRecovery(d) {
  // Magazine targets belong to the issued fit, not to mutable skill/drone or
  // survivor quantities. Weak keys retain no departed population. A new issue,
  // fitting identity or catalog revision discards the derived target; callers
  // without revisioned catalogs read live. Claim readiness still validates the
  // complete current fit before any journey can take the wing.
  const targets = new WeakMap();
  function bindings(actor, revision) {
    const prior = revision != null && targets.get(actor);
    if (prior && prior.revision === revision && prior.token === actor.stockReservationID &&
        prior.corporationID === actor.corporationID && prior.profileID === actor.profileID &&
        prior.shipTypeID === actor.shipTypeID && prior.doctrineID === actor.doctrineID &&
        prior.role === actor.role && prior.band === actor.equipmentBand) return prior.bindings;
    const fit = d.fit?.(actor);
    if (revision != null && fit) targets.set(actor, { revision, token: actor.stockReservationID,
      corporationID: actor.corporationID, profileID: actor.profileID, shipTypeID: actor.shipTypeID,
      doctrineID: actor.doctrineID, role: actor.role, band: actor.equipmentBand, bindings: fit.chargeBindings || [] });
    return fit?.chargeBindings || [];
  }
  function needed(flight) {
    const live = flight.materialized ? d.live?.(flight) || [] : [];
    const revision = d.fit?.catalogRevision?.();
    return d.actors(flight).some(saved => {
      const entity = live.find(row => row.itemID === saved.liveEntityID);
      const actor = entity && d.standbySnapshot ? d.standbySnapshot(saved, entity) : saved;
      const equipment = actor.shipEquipment;
      if (!equipment || !actor.stockReservationID) return false;
      if (d.damaged?.(actor)) return true;
      if (equipment.rearmed) return false;
      return bindings(saved, revision).some(binding => {
        let quantity = 0;
        for (const charge of equipment.charges || []) if (Number(charge.flagID) === Number(binding.moduleFlagID) &&
            Number(charge.typeID) === Number(binding.chargeTypeID)) quantity += Number(charge.quantity || 0);
        return quantity < Number(binding.quantityPerModule);
      });
    });
  }
  function ready(flight, now) {
    if (!docked(flight) || !d.recoverStandby?.(flight, flight.missionJourney.destination.anchorID, now)) return false;
    // The dock's existing recovery paid for the new magazines. A later journey
    // must not restore its pre-dock image over that recovered equipment.
    flight.missionJourney.hulls = {};
    delete flight.journeyHullState;
    d.mark(flight);
    return true;
  }
  return { needed, ready };
}

// The journey machine calls this only after its station leg really arrives.
// Keep custody and stay docked through observation/restart until supply is ready.
function dockSecurityRecovery(d, runtime, flight, anchor) {
  const journey = flight.missionJourney;
  if (!recovering(flight) || journey.status !== "arrived" || journey.stage !== "holding" ||
      !(anchor?.kind === "station" || Number(anchor?.stationID) > 0) ||
      Number(anchor.itemID || anchor.stationID) !== Number(journey.destination.anchorID) ||
      Number(flight.currentSystemID) !== Number(journey.destination.systemID)) return false;
  if (flight.phase !== "docked" || flight.materialized) {
    d.capture(runtime, flight);
    d.cleanup(flight);
    flight.phase = "docked";
    flight.virtualTravel = null;
  }
  journey.origin = JSON.parse(JSON.stringify(anchor));
  return true;
}

module.exports = { KIND, recovering, docked, createSecurityStandbyRecovery, dockSecurityRecovery };
