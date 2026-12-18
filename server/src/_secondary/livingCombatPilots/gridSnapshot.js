"use strict";

// Who is on a grid, for the C1 assess (design sec 2): the group's own armed hulls and everything hostile to it.
//
// Hostile to a group of faction F on this grid:
//   - players who aggressed F in this fight (aggressors) or hold an aggression timer against F;
//   - players in the same fleet as any of those;
//   - in low / null security: every player who is not friendly to F (standing > 0 or a friendly corporation).
// Pure over injected providers; the engine side reads the scene.
//   fighters(systemID, factionID, anchorEntityID) -> [hull]   the group's armed hulls ON THE ANCHOR'S GRID (friends on the grid count)
//   players(systemID, anchorEntityID)             -> [{ characterID, fleetID, typeID, damage, armorDamage }] on that grid
// The anchor is a hull of the group where the fight is (the one hit, or one the last assessment knew): a system is not a grid, the
// providers cut it down to the anchor's grid (live finding 31 Oct 2026: nine wings parked at a station were counted as 'own').
//   timerHostile(characterID, factionID), friendly(characterID, factionID), lawful(systemID)

function createGridSnapshot(d) {
  function hostilePlayers(systemID, factionID, aggressors, anchorEntityID = 0, extra = null) {
    const players = [...(d.players(systemID, anchorEntityID) || [])];
    // A player handed in (the ship that just arrived) joins the list when the sessions do not show it yet; the same hostility
    // rules then decide whether it is hostile.
    for (const e of extra || []) if (e && !players.some(p => p.characterID === e.characterID)) players.push(e);
    if (!players.length) return [];
    const named = new Set(aggressors || []);
    const seeds = players.filter(p => named.has(p.characterID) || d.timerHostile(p.characterID, factionID));
    const fleets = new Set(seeds.map(p => p.fleetID).filter(Boolean));
    const open = !d.lawful(systemID);
    return players.filter(p => seeds.includes(p) || (p.fleetID && fleets.has(p.fleetID)) ||
      (open && !d.friendly(p.characterID, factionID)));
  }

  function snapshot({ systemID, factionID, aggressors = [], anchorEntityID = 0, extraHostile = null }) {
    const own = d.fighters(systemID, factionID, anchorEntityID) || [];
    if (!own.length) return { own, hostile: [] };
    return { own, hostile: hostilePlayers(systemID, factionID, aggressors, anchorEntityID, extraHostile) };
  }

  return { snapshot, hostilePlayers };
}

module.exports = { createGridSnapshot };
