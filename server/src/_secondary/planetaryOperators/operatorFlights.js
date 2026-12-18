"use strict";

// The population owner feeds membership at its existing load, dirty-flight,
// scheduler and removal boundaries. Only operator IDs and faction membership
// are derived here; staffing and employer fields are read from live flights.
// Weak bindings expose that owner's view to the synchronous PI pulse, without
// retaining a retired population or inventing a TTL/invalidation cache.
const owners = new WeakMap();
const { operatorSlot } = require("./operators");

function createOperatorFlights() {
  const factions = new Map(), byID = new Map(), present = new Set();
  let source = null;
  function remove(id) {
    const factionID = byID.get(id), own = factions.get(factionID);
    own?.delete(id);
    if (own?.size === 0) factions.delete(factionID);
    byID.delete(id); present.delete(id);
  }
  function update(id, flight) {
    remove(id);
    if (!flight) return;
    present.add(id);
    if (!operatorSlot(flight)) return;
    const factionID = Number(flight.homeFactionID);
    let own = factions.get(factionID);
    if (!own) factions.set(factionID, own = new Set());
    own.add(id); byID.set(id, factionID);
  }
  const owner = {
    bind(flights) {
      if (source) owners.delete(source);
      source = flights || null;
      factions.clear(); byID.clear(); present.clear();
      if (source) owners.set(source, owner);
    },
    update, remove,
    get loaded() { return present.size > 0; },
    forFaction(factionID) { return [...(factions.get(Number(factionID)) || [])].map(id => source[id]).filter(Boolean); },
  };
  return owner;
}

function view(livingState) { return livingState?.flights ? owners.get(livingState.flights) || null : null; }
module.exports = { createOperatorFlights, view };
