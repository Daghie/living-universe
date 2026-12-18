"use strict";

const LIMITS = Object.freeze({ scouts: 32, contacts: 16, comparisons: 512, lifetimeMs: 60000 });

// Flights a scout could sight, by system: not materialized, not in an encounter, not pirate, and not sheltering
// in a station after an escape (IPL, 1 Nov 2026: a sheltered flight is back to duty on paper and would still be
// located at its belt, but it is docked and out of reach).
// The hunt tick builds this once and shares it (patrol anchors read it too); tick() builds its own
// when called without one.
function groupPreyBySystem(flights) {
  const systems = new Map();
  for (const f of flights) {
    if (f.materialized || f.encounterID || f.fleeShelter || f.family === "pirate") continue;
    if (!systems.has(f.currentSystemID)) systems.set(f.currentSystemID, []);
    systems.get(f.currentSystemID).push(f);
  }
  return systems;
}

// Observe public anchor occupancy, never a target's future route or cargo.
// Locations are resolved from the travel clock, so sharing a system is not a sighting.
function createVirtualHunterIntel(d) {
  let cursor = 0;
  const contactCursors = new Map();
  function tick(flights, scouts, now, preyBySystem = null) {
    const systems = preyBySystem || groupPreyBySystem(flights), reports = new Map();
    const active = scouts.filter(f => f.pirateHunt && f.pirateHunt.phase !== "returning");
    const selected = [...active];
    for (let i = 0; i < Math.min(LIMITS.scouts, scouts.length); i++) {
      const scout = scouts[cursor++ % scouts.length];
      if (!selected.includes(scout)) selected.push(scout);
    }
    let comparisons = 0;
    for (const scout of selected) {
      if (scout.materialized || scout.encounterID || !d.safe(scout.currentSystemID) || !d.supplied(scout)) continue;
      const location = d.location(scout, now);
      if (!location) continue;
      const candidates = systems.get(scout.currentSystemID) || [];
      const tracked = scout.pirateHunt?.report.targetFlightID;
      const target = tracked && candidates.find(f => f.flightID === tracked);
      const start = contactCursors.get(scout.flightID) || 0;
      for (let i = 0; i < Math.min(LIMITS.contacts, candidates.length); i++) {
        if (comparisons >= LIMITS.comparisons) break;
        const prey = i === 0 && target ? target : candidates[(start + i) % candidates.length];
        comparisons++;
        if (tracked && prey.flightID !== tracked) continue;
        const at = d.location(prey, now);
        if (!at || at.anchorID !== location.anchorID || !d.supplied(prey) || d.friendly(scout, prey)) continue;
        const actor = d.actor(prey);
        if (!actor) continue;
        const report = { source: "scan", certainty: "approximate", virtual: true,
          observerFlightID: scout.flightID, ...d.affiliation(scout),
          targetID: `virtual:${actor.actorID}`, targetActorID: actor.actorID, targetFlightID: prey.flightID,
          targetCharacterID: Number(actor.pilot?.characterID) || 0, typeID: actor.shipTypeID,
          observedHullTypes: (d.actors?.(prey) || [actor]).slice(0, 64).map(a => a.shipTypeID),
          systemID: scout.currentSystemID, observedAtMs: now, expiresAtMs: now + LIMITS.lifetimeMs,
          location: { kind: "public-anchor", anchorID: at.anchorID,
            candidates: [{ id: at.anchorID, position: { ...at.position } }] } };
        reports.set(scout.flightID, report);
        d.publish(scout, report);
        break;
      }
      contactCursors.set(scout.flightID, start + LIMITS.contacts);
    }
    const ids = new Set(scouts.map(f => f.flightID));
    for (const id of contactCursors.keys()) if (!ids.has(id)) contactCursors.delete(id);
    return { reports, comparisons };
  }
  return { tick };
}

module.exports = { createVirtualHunterIntel, groupPreyBySystem, LIMITS };
