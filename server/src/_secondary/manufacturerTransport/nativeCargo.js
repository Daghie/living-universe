"use strict";

const { CARGO_PURPOSE } = require("./collection");

function createNativeResearchCargo(d) {
  function project(flight, trip, items) {
    // The ledger owns these units. Snapshots and native rows are replaceable
    // projections of that same receipt, never independently credited stock.
    for (const hulls of [flight.missionJourney?.hulls, flight.journeyHullState]) {
      const saved = hulls?.[trip.actorID];
      if (saved) saved.cargo = [...(saved.cargo || []).filter(row => row.cargoPurpose !== CARGO_PURPOSE), ...items];
    }
    const actor = d.actor(trip.actorID), entity = actor && d.entity(flight, actor.liveEntityID);
    if (flight.materialized && !entity) return false;
    if (entity) {
      for (const row of d.store.listNativeCargoForEntity(entity.itemID)) if (row.cargoPurpose === CARGO_PURPOSE) {
        if (d.store.removeNativeCargo(row.cargoID)?.success === false) return false;
      }
      for (const item of items) {
        const allocated = d.store.allocateCargoID({ transient: true });
        if (!allocated.success) return false;
        const result = d.store.upsertNativeCargo({ ...item, cargoID: allocated.data, entityID: entity.itemID,
          ownerID: entity.ownerID, flagID: 5, transient: true }, { transient: true });
        if (!result.success) return false;
      }
    }
    d.mark(flight);
    return true;
  }
  function usedM3(actor) {
    const flight = d.flight(actor.flightID), entity = d.entity(flight, actor.liveEntityID);
    const rows = entity ? d.store.listNativeCargoForEntity(entity.itemID)
      : flight?.missionJourney?.hulls?.[actor.actorID]?.cargo || flight?.journeyHullState?.[actor.actorID]?.cargo || [];
    let used = 0;
    for (const row of rows) if (!row.moduleID && row.cargoPurpose !== CARGO_PURPOSE) {
      const size = d.volume(row.typeID);
      if (!(size > 0)) return Infinity;
      used += size * Number(row.quantity);
    }
    return used;
  }
  return { project, clear: (flight, trip) => project(flight, trip, []), usedM3 };
}
module.exports = { createNativeResearchCargo };
