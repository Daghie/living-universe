"use strict";

// Operation centers step 11b: where goods go. destinationFor() answers, for
// one kind of goods at one office, the station it should move to:
//
//   for sale (surplus the trader would sell)   the nearest trade hub
//   ore                                        the nearest refining hub
//   minerals                                   the manufacturing hub, other than
//                                              the source, with the largest open
//                                              need for the type (the batches
//                                              listed for it), and larger than
//                                              the source hub's own
//   salvage                                    the nearest manufacturing hub (rigs)
//   datacores                                  the nearest research hub
//   everything else                            the HQ
//
// "Nearest" is by jumps from the source office's system (ties: the hub order
// of lib/centers/industryHubs, the HQ first). A role with no center set has
// the HQ as its only hub, so every answer is the HQ then, as before. The
// answer is never the source office's own station: 0 means "stays where it
// is" (goods already at a hub of their role, or the HQ's own goods with no
// other place to go).

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// deps: hubsOf(corporationID, role) -> [{ stationID, solarSystemID, isHQ }],
// hqStationOf(corporationID) -> stationID, and optional jumps(fromSystemID,
// toSystemID) and systemOf(stationID) for "nearest" (without them the hub
// order decides).
function createRouting(deps = {}) {
  const hubsOf = typeof deps.hubsOf === "function" ? deps.hubsOf : () => [];
  const hqStationOf = typeof deps.hqStationOf === "function" ? deps.hqStationOf : () => 0;
  const jumps = typeof deps.jumps === "function" ? deps.jumps : null;
  const systemOf = typeof deps.systemOf === "function" ? deps.systemOf : () => 0;

  function hubs(corporationID, role) {
    try {
      return (hubsOf(corporationID, role) || []).filter((hub) => toPositiveInt(hub && hub.stationID, 0));
    } catch (_) {
      return [];
    }
  }

  // Whether the corp has a hub of the role that is not the HQ (a center was set).
  const hasRemote = (corporationID, role) => hubs(corporationID, role).some((hub) => !hub.isHQ);

  // The role's hubs, nearest to the station first (stable: ties keep hub order).
  function ordered(corporationID, role, fromStationID) {
    const from = systemOf(toPositiveInt(fromStationID, 0));
    const distance = (hub) => {
      if (!jumps || !from || !toPositiveInt(hub.solarSystemID, 0)) return Infinity;
      const count = Number(jumps(from, hub.solarSystemID));
      return Number.isFinite(count) && count >= 0 ? count : Infinity;
    };
    return hubs(corporationID, role).map((hub, index) => ({ hub, index, distance: distance(hub) }))
      .sort((a, b) => (a.distance - b.distance) || (a.index - b.index) || 0).map((entry) => entry.hub);
  }

  // The batches' open need per station: the input quantities of the jobs
  // listed for it (of one type when typeID is given).
  function needsOf(jobs, typeID = 0) {
    const needs = new Map();
    for (const job of jobs || []) {
      const stationID = toPositiveInt(job && job.stationID, 0);
      if (!stationID) continue;
      const sum = (job.inputs || []).reduce((total, line) =>
        (typeID && toPositiveInt(line && line.typeID, 0) !== typeID ? total : total + toPositiveInt(line && line.quantity, 0)), 0);
      needs.set(stationID, (needs.get(stationID) || 0) + sum);
    }
    return needs;
  }

  // options: { jobs (the job board's batches), typeID (the stack's type, for
  // minerals), forSale, datacore }.
  function destinationFor(corporationID, kind, sourceOffice, options = {}) {
    const source = toPositiveInt(sourceOffice && sourceOffice.stationID, 0);
    const hq = toPositiveInt(hqStationOf(corporationID), 0);
    const other = (list) => (list.find((hub) => hub.stationID !== source) || {}).stationID || 0;
    const home = () => (hq && hq !== source ? hq : 0);
    // Goods already at a hub of the role they belong to stay.
    const toHub = (role) => {
      const list = ordered(corporationID, role, source);
      return list.some((hub) => hub.stationID === source) ? 0 : other(list) || home();
    };
    if (options.forSale) return toHub("trade");
    if (kind === "ore") return toHub("refining");
    if (kind === "minerals") {
      const needs = needsOf(options.jobs, toPositiveInt(options.typeID, 0));
      const manufacturing = hubs(corporationID, "manufacturing");
      // A manufacturing hub's own surplus only goes to a hub that needs more
      // than it does, so two hubs never send the same minerals back and forth.
      let bestNeed = manufacturing.some((hub) => hub.stationID === source) ? needs.get(source) || 0 : 0;
      let best = 0;
      for (const hub of manufacturing) {
        const need = needs.get(hub.stationID) || 0;
        if (hub.stationID === source || !(need > bestNeed)) continue;
        best = hub.stationID;
        bestNeed = need;
      }
      return best || home();
    }
    if (kind === "salvage") return toHub("manufacturing");
    if (kind === "items" && options.datacore) return toHub("research");
    return home();
  }

  return Object.freeze({ destinationFor, hasRemote, hubs, ordered });
}

module.exports = { createRouting };
