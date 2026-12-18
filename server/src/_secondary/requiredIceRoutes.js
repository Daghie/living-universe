"use strict";

const CLOSED = new Set(["complete", "failed", "lost", "cancelled"]);
function ownsRequiredIceTrip(flight, kind = flight?.missionJourney?.kind) {
  const op = flight?.knownSpaceIceExpedition;
  return Boolean(flight?.family === "miner" && kind === "known_space_ice" &&
    op?.requiredIceSupply === true && op.resourceFamily === "ice" &&
    Number(op.factionID) === Number(flight.homeFactionID) && !CLOSED.has(op.status) &&
    (!flight.missionJourney || flight.missionJourney.ownerID === op.ownerID));
}

// Owner, 17 Oct: only required ice supply crosses faction borders. Source
// Pirate trips remain in low/null security, including gate transit. Empires
// retain the existing lowsec corridor targets.
// One reciprocal graph walk visits at most graph.size systems; retain at most
// 64 derived trees per world, never quantities, claims or equipment decisions.
function createRequiredIceRoutes(d) {
  const trees = new Map(), empires = [500001, 500002, 500003, 500004];
  const pirate = factionID => Number(factionID) > 500005;
  const empire = factionID => empires.includes(Number(factionID));
  const known = id => d.corridors.graph.has(Number(id)) && !d.corridors.excludes(Number(id)) &&
    d.corridors.classify(Number(id)) != null;
  function passable(factionID, id) {
    if (!known(id)) return false;
    const band = d.corridors.classify(Number(id));
    if (pirate(factionID)) return band === "lowsec" || band === "nullsec";
    return empire(factionID) && (band === "lowsec" || band === "highsec" &&
      empires.some(faction => d.empire.permits(faction, Number(id))));
  }
  function canMine(factionID, id) {
    if (!passable(factionID, id)) return false;
    const band = d.corridors.classify(Number(id));
    if (pirate(factionID)) return band === "lowsec" || band === "nullsec";
    return band === "highsec" || band === "lowsec" && d.corridors.corridorsFor(Number(id))
      .some(corridor => corridor.entries.some(entry => Number(entry.factionID) === Number(factionID)));
  }
  function path(factionID, source, target) {
    source = Number(source); target = Number(target);
    if (!passable(factionID, source) || !passable(factionID, target)) return null;
    const key = `${d.revision()}:${pirate(factionID) ? "pirate" : "empire"}:${source}`;
    if (!trees.has(key)) {
      if (trees.size >= 64) trees.delete(trees.keys().next().value);
      trees.set(key, d.reach.reach(d.corridors.graph, [source], id => passable(factionID, id), d.corridors.graph.size));
    }
    const route = d.reach.pathTo(trees.get(key), target);
    return route.length ? route : null;
  }
  function permits(factionID, ids) {
    return Array.isArray(ids) && ids.length > 0 && ids.every((id, index) =>
      passable(factionID, id) && (!index || d.corridors.graph.get(Number(ids[index - 1]))?.includes(Number(id))));
  }
  return { canMine, passable, path, permits };
}
module.exports = { createRequiredIceRoutes, ownsRequiredIceTrip };
