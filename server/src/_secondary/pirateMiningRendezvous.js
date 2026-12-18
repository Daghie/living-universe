"use strict";

// Rendezvous and mine legs can overlap. Route on their bounded, saved edges
// instead of concatenating them: indexOf on a repeated system loses a leg.
function route(operation, source, target) {
  if (!operation.rendezvousSystemIDs) return null;
  const graph = new Map();
  for (const leg of [operation.rendezvousSystemIDs, operation.systemIDs]) {
    for (const id of leg) if (!graph.has(id)) graph.set(id, []);
    for (let i = 1; i < leg.length; i++) {
      graph.get(leg[i - 1]).push(leg[i]); graph.get(leg[i]).push(leg[i - 1]);
    }
  }
  if (!graph.has(source) || !graph.has(target)) return null;
  const parents = new Map([[source, null]]), queue = [source];
  for (let cursor = 0; cursor < queue.length && !parents.has(target); cursor++) {
    for (const next of graph.get(queue[cursor])) if (!parents.has(next)) {
      parents.set(next, queue[cursor]); queue.push(next);
    }
  }
  if (!parents.has(target)) return null;
  const path = [];
  for (let id = target; id !== null; id = parents.get(id)) path.unshift(id);
  return path;
}

// Journey handoff preserves each crew's original berth and hull custody. The
// persisted expedition is also the reservation while the escort is travelling.
function resumeRendezvous(miner, d, nowMs) {
  const op = miner.lowsecExpedition;
  if (op?.status !== "rendezvous") return false;
  const escort = d.state().flights[op.escortFlightID];
  if (miner.missionJourney?.status !== "arrived" || escort?.missionJourney?.status !== "arrived" ||
      miner.currentSystemID !== escort.currentSystemID || !d.supplied(miner) || !d.supplied(escort)) return false;
  const destination = { systemID: op.site.systemID, anchorID: op.site.anchorID };
  const spec = { ownerID: op.ownerID, kind: "mining_escort", destination, preserveHome: true };
  const guarded = d.journeys.handoff(escort.flightID, op.ownerID, spec, nowMs);
  const moved = guarded.success && d.journeys.handoff(miner.flightID, op.ownerID,
    { ...spec, kind: "mining_expedition" }, nowMs).success;
  for (const flight of [miner, escort]) {
    flight.lowsecExpedition.status = moved ? "outbound" : "returning";
    if (!moved) d.journeys.returnHome(flight.flightID, op.ownerID, nowMs);
    d.mark(flight);
  }
  return moved;
}

function createEscortSelector(d, ready, supplied, rows) {
  // At most sixteen different escort origins are routed in a dispatch. Ships
  // at a shared berth reuse that route. No cache survives the dispatch.
  const paths = new Map(), byFaction = new Map(), selections = new Map(), claimed = new Set();
  const checkedFactions = new Set();
  for (const escort of rows) {
    if (!ready(escort)) continue;
    if (!byFaction.has(escort.homeFactionID)) byFaction.set(escort.homeFactionID, []);
    byFaction.get(escort.homeFactionID).push(escort);
  }
  const keyFor = (escort, miner) => `${escort.homeFactionID}:${escort.currentSystemID}:${miner.currentSystemID}`;
  function select(miner) {
    const origin = `${miner.homeFactionID}:${miner.currentSystemID}`;
    if (selections.has(origin)) return selections.get(origin);
    // Readiness still observes every row once. Fitted supply can affect only
    // a faction asked for an escort; other factions cannot enter this choice.
    // Qualify the whole needed faction before routing, keeping the old order
    // and the sixteen-origin routing bound, including unsupplied exclusions.
    if (!checkedFactions.has(miner.homeFactionID)) {
      byFaction.set(miner.homeFactionID, (byFaction.get(miner.homeFactionID) || []).filter(escort => supplied(escort)));
      checkedFactions.add(miner.homeFactionID);
    }
    const candidates = [];
    for (const escort of byFaction.get(miner.homeFactionID) || []) {
      if (claimed.has(escort)) continue;
      if (escort.currentSystemID === miner.currentSystemID) {
        selections.set(origin, escort); return escort;
      }
      if (!d.rendezvousPath) continue;
      const key = keyFor(escort, miner);
      if (!paths.has(key)) {
        if (paths.size >= 16) continue;
        paths.set(key, d.rendezvousPath(escort, miner));
      }
      const path = paths.get(key);
      if (path) candidates.push({ escort, jumps: path.length - 1 });
    }
    candidates.sort((a, b) => a.jumps - b.jumps || String(a.escort.flightID).localeCompare(String(b.escort.flightID)));
    const selected = candidates[0]?.escort || null;
    selections.set(origin, selected);
    return selected;
  }
  select.path = (escort, miner) => paths.get(keyFor(escort, miner));
  select.claim = escort => {
    claimed.add(escort);
    // Other origins may have picked this same hull. Null results and choices
    // from other factions remain valid for the rest of the dispatch.
    for (const [origin, selected] of selections) if (selected === escort) selections.delete(origin);
  };
  return select;
}
module.exports = { createEscortSelector, resumeRendezvous, route };
