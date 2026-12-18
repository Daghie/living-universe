"use strict";

const { isAmbientGas } = require("./gasSiteCatalog");

// Static owner: one immutable partition per process/static world. Four eligible
// systems share one slot; its persisted dungeon instance owns the current host
// and deadline. No second journal, per-cloud timer, or per-pilot world scan.
function createPlacement(d) {
  let groups = null;
  function partition() {
    if (groups) return groups;
    groups = new Map();
    const bands = new Map();
    for (const system of d.systems()) {
      const band = d.band(system);
      if (!band || d.excluded(system)) continue;
      if (!bands.has(band)) bands.set(band, []);
      bands.get(band).push(Number(system.solarSystemID));
    }
    for (const [band, ids] of bands) {
      ids.sort((a, b) => a - b);
      for (let offset = 0; offset < ids.length; offset += 4) {
        const members = ids.slice(offset, offset + 4);
        // A singleton cannot rotate to another system. Leave it unpopulated.
        if (members.length < 2) continue;
        const group = Object.freeze({ band, members: Object.freeze(members) });
        for (const id of members) groups.set(id, group);
      }
    }
    return groups;
  }
  function occupants(group, exceptID = 0) {
    return group.members.flatMap(id => d.instances(id))
      .filter(row => isAmbientGas(row) && row.instanceID !== exceptID);
  }
  function initial(systemID) {
    const group = partition().get(systemID);
    if (!group || group.members[0] !== systemID || occupants(group).length) return null;
    return { systemID, band: group.band };
  }
  function replacement(instance) {
    const group = partition().get(Number(instance.solarSystemID));
    if (!group) return null;
    // Legacy surplus drains once. Any surviving occupant retains this slot;
    // we never turn every old duplicate into another canonical generation.
    if (occupants(group, instance.instanceID).length) return null;
    const index = group.members.indexOf(Number(instance.solarSystemID));
    return { systemID: group.members[(index + 1) % group.members.length], band: group.band };
  }
  // Every rotation group once, for LU Monitor's Atlas: its band, its systems
  // in rotation order, and where its site (live or awaiting respawn) is now.
  // An empty host list means the group's site appears when a ship first
  // enters members[0]. Reads the same per-system index initial() does.
  function list() {
    const seen = new Set(), out = [];
    for (const group of partition().values()) {
      if (seen.has(group)) continue;
      seen.add(group);
      out.push({ band: group.band, members: [...group.members],
        hostSystemIDs: [...new Set(occupants(group).map(row => Number(row.solarSystemID)))] });
    }
    return out;
  }
  return { initial, replacement, list, clear: () => { groups = null; } };
}

module.exports = { createPlacement };
