"use strict";
const expedition = require("./livingLowsecExpeditionPermission");
const corridors = require("./livingLowsecCorridors");
const empire = require("./livingEmpireTerritory");
const territories = require("./livingTerritories");
const custody = require("./livingFlightAssignments");
// Dispatch context exists only during the synchronous reservation. Persistent
// authority is derived from the journey and its live encounter, never a flag.
const contexts = new WeakMap(), settings = new WeakMap(), anyLowsecSettings = new WeakMap();
const EMPIRE_FACTIONS = new Set([500001, 500002, 500003, 500004]);
// b25 option B: anyLowsec (livingConflictEmpireLowsecResponseAnyLowsec, schema default true) lets a
// response road cross and end in any lowsec system (owner offer: any lowsec to reach the own
// faction's ship, still at most maximum() lowsec jumps). Own-traffic, readiness and strength stay.
function configure(state, maximum, anyLowsec) {
  settings.set(state, maximum);
  if (anyLowsec !== undefined) anyLowsecSettings.set(state, anyLowsec);
}
function anyLowsec(state) {
  const setting = anyLowsecSettings.get(state);
  return (typeof setting === "function" ? setting() : setting) === true;
}
function maximum(state) {
  const setting = settings.get(state);
  return Math.max(0, Math.min(5, Number(typeof setting === "function" ? setting() : setting ?? 5) || 0));
}
function during(state, encounter, run) {
  const previous = contexts.get(state);
  contexts.set(state, { encounter, plans: new Map(), clients: new Map() });
  try { return run(); } finally {
    if (previous) contexts.set(state, previous); else contexts.delete(state);
  }
}
// Memo keys for facts that depend on the encounter being answered.
function encounterKey(state) { return contexts.get(state)?.encounter?.encounterID ?? ""; }
function faction(state, flight) {
  return Number(flight?.homeFactionID || territories.forState(state).corporation(flight?.homeCorporationID)?.factionID ||
    state.actors?.[flight?.actorIDs?.[0]]?.factionID);
}
// The client half depends only on the encounter: read it once per reservation.
function clientSide(state, encounter) {
  const memo = contexts.get(state)?.clients;
  if (memo?.has(encounter)) return memo.get(encounter);
  const client = state.flights?.[encounter?.defenderFlightID];
  const side = { factionID: faction(state, client),
    ready: client?.missionJourney && custody.encounterReady({ ...client, encounterID: null }) };
  memo?.set(encounter, side);
  return side;
}
function ownTraffic(state, flight, encounter) {
  const id = faction(state, flight);
  if (flight?.family !== "police" || !EMPIRE_FACTIONS.has(id)) return false;
  const client = clientSide(state, encounter);
  return id === client.factionID && client.ready;
}
function owned(state, flight, kind = flight?.missionJourney?.kind) {
  if (kind !== "security_response" || flight?.family !== "police") return null;
  const j = flight.missionJourney;
  const encounter = j?.kind === "security_response" ? state.encounters?.[j.ownerID] : contexts.get(state)?.encounter;
  return encounter?.phase === "active" && ownTraffic(state, flight, encounter) ? encounter : null;
}
// freeLowsec: lowsec hops need no own-corridor entry (option B, and every saved road home, so a
// wing sent under option B can return after it is switched off; a road issued without option B
// is all-corridor and passes either way).
function validRoute(state, flight, ids, world, limit = maximum(state), freeLowsec = false) {
  const id = faction(state, flight), authority = corridors.forWorld(world), rights = empire.forWorld(world);
  let lowsec = 0;
  return Array.isArray(ids) && ids.length > 0 && ids.every((system, i) => {
    if (i && !authority.graph.get(ids[i - 1])?.includes(system)) return false;
    if (authority.classify(system) === "highsec") return rights.permits(id, system);
    return authority.classify(system) === "lowsec" && ++lowsec <= limit && (freeLowsec ||
      authority.corridorsFor(system).some(c => c.entries.some(e => Number(e.factionID) === id)));
  });
}
function route(state, flight, source, target, world, kind = flight?.missionJourney?.kind) {
  if (kind !== "security_response" || flight?.family !== "police" ||
      !territories.forState(state).empireCorporation(flight.homeCorporationID)) return null;
  const j = flight.missionJourney;
  // Return authority cannot redirect a wing to another lowsec destination. It
  // survives resolution/switch-off only over the finite saved road toward home.
  if (j && target === Number(j.home?.systemID) && Array.isArray(j.systemIDs)) {
    const a = j.systemIDs.indexOf(Number(source)), b = j.systemIDs.indexOf(Number(target));
    if (a >= 0 && b >= 0) {
      const ids = a <= b ? j.systemIDs.slice(a, b + 1) : j.systemIDs.slice(b, a + 1).reverse();
      if (validRoute(state, flight, ids, world, 5, true)) return ids;
    }
  }
  const encounter = owned(state, flight, kind);
  if (!maximum(state) || j && (j.status === "returning" || j.pending?.returning) || !encounter) return null;
  if (Number(target) !== Number(encounter.targetSystemID)) return null;
  const home = empire.forWorld(world).permits(faction(state, flight), Number(source)) ? Number(source)
    : Number(j?.home?.systemID || territories.forState(state).baseFor(flight)?.systemID);
  const memo = contexts.get(state)?.plans;
  const key = `${faction(state, flight)}:${home}:${target}:${maximum(state)}:${anyLowsec(state)}`;
  let ids;
  if (memo?.has(key)) ids = memo.get(key);
  else {
    ids = expedition.plan(world, faction(state, flight), home, Number(target), 32, 0, anyLowsec(state));
    if (!validRoute(state, flight, ids, world, maximum(state), anyLowsec(state))) ids = null;
    memo?.set(key, ids);
  }
  if (!ids) return null;
  const cursor = ids.indexOf(Number(source));
  return cursor < 0 ? null : ids.slice(cursor);
}
function permits(state, flight, ids, world, kind = flight?.missionJourney?.kind) {
  if (kind !== "security_response" || flight?.family !== "police" ||
      !territories.forState(state).empireCorporation(flight.homeCorporationID) ||
      !EMPIRE_FACTIONS.has(faction(state, flight)) || !Array.isArray(ids) || !ids.length) return false;
  const j = flight?.missionJourney;
  // redirect() finishes an already-issued warp/transit before replacing its
  // itinerary. Let that saved road reach the pending home handoff, rather than
  // holding it outside territory before the mover can adopt its return.
  if (j?.kind === "security_response" && j.pending?.returning &&
      Number(j.pending.destination?.systemID) === Number(j.home?.systemID) &&
      ids.length === j.systemIDs?.length && ids.every((id, i) => id === j.systemIDs[i]) &&
      validRoute(state, flight, ids, world, 5, true)) return true;
  const expected = route(state, flight, ids[0], ids.at(-1), world, kind);
  return expected?.length === ids.length && ids.every((id, i) => id === expected[i]);
}
module.exports = { configure, during, encounterKey, faction, ownTraffic, owned, route, permits };

// Price exactly the virtual mover's legs, using its anchor estimate and transit
// clock. Security responses never receive the help-call speed multiplier.
function estimateTravelMs(flight, ids, destination, ports) {
  let origin = ports.origin, total = Math.max(0, Number(ports.initialDelayMs) || 0);
  for (let i = 0; i < ids.length; i++) {
    const target = i + 1 < ids.length ? ports.gate(ids[i], ids[i + 1]) : ports.anchor(destination);
    if (!origin || !target) return Infinity;
    total += Math.max(1000, ports.estimate(flight, origin, target));
    if (i + 1 < ids.length) {
      total += ports.transitMs;
      origin = ports.gate(ids[i + 1], ids[i]);
    }
  }
  return total;
}
function recall(state, flight, world, now, returnHome) {
  const j = flight?.missionJourney;
  if (j?.kind !== "security_response" || flight.family !== "police" ||
      !EMPIRE_FACTIONS.has(faction(state, flight)) ||
      j.status === "returning" || j.pending?.returning ||
      !j.systemIDs?.some(id => corridors.forWorld(world).classify(id) === "lowsec")) return null;
  const encounter = state.encounters?.[j.ownerID];
  const gaveUp = encounter?.phase === "active" && j.status !== "arrived" && now > Number(encounter.endsAtMs) + 300000;
  if (encounter?.phase === "active" && !gaveUp) return null;
  const result = returnHome(flight.flightID, j.ownerID, now);
  if (!result?.success) return null;
  flight.encounterID = null;
  if (encounter?.response?.flightID === flight.flightID) {
    encounter.response.status = "unavailable";
    encounter.response.reason = gaveUp ? "empire-lowsec-timeout" : "encounter-ended";
  }
  return { gaveUp, encounter };
}
module.exports.estimateTravelMs = estimateTravelMs;
module.exports.recall = recall;
