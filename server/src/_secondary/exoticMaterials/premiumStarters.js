"use strict";

// Premium starters for elite pilots, new worlds only (#262 X8).
//
// Owner decision, 4 Oct 2026: on a NEW world, some elite pilots start in
// premium (T2 or pirate) hulls, inside each faction's 10% cap. Existing worlds
// are unchanged: the runtime calls this only when it builds a population from
// an empty store and an empty stock ledger.
//
// Pure planning over a finished population, after the skill-tier ladder:
//   * a faction's roster, premium count and cap are measured the way the live
//     usage index measures them (premiumCap.js), so starters never exceed it;
//   * elites are the pilots of the top skill tier, by the existing tier
//     ranking; among equals the order is a stable hash of the world seed and
//     the actor ID, so a replan picks the same pilots;
//   * a starter flies an EXISTING authored doctrine (fits authored by item
//     name, validated like every other doctrine) that `optionsFor` offers for
//     that pilot. A pilot with no premium doctrine to fly keeps its hull.
// Which roles may be offered a premium doctrine is the caller's: the runtime
// offers the tier-ladder roles' own packages, matched on role and heritage.

const premium = require("./premiumCap");

// FNV-1a over the seed and actor ID: a deterministic order that a resize
// cannot renumber.
function stableOrder(seed, actorID) {
  let hash = 0x811c9dc5;
  const text = `${seed}\u001f${actorID}`;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

// The hull an actor is assigned: its saved primary during a fallback.
function assignedHull(actor) {
  return actor.primaryDoctrineID && Number(actor.primaryShipTypeID) > 0
    ? Number(actor.primaryShipTypeID) : Number(actor.shipTypeID) || 0;
}

// Returns { moves: [{ actorID, factionID, doctrine }], factions: [...] }.
// `factionOf(actor)` is the faction the actor counts for (0: none);
// `isElite(actor)` says whether it holds the top skill tier; `eligible(actor)`
// whether its hull may be re-pointed at all; `optionsFor(actor)` returns the
// premium doctrine it would fly, or null.
function planPremiumStarters({ actors = [], premiumIDs, factionOf, isElite, eligible = () => true, optionsFor,
  seed = "" }) {
  const factions = new Map();
  for (const actor of actors) {
    const factionID = Number(factionOf(actor)) || 0;
    if (!factionID || actor.retiredAtMs) continue;
    let row = factions.get(factionID);
    if (!row) factions.set(factionID, row = { factionID, roster: 0, premiumBefore: 0, elites: [] });
    row.roster += 1;
    if (premiumIDs.has(assignedHull(actor))) row.premiumBefore += 1;
    else if (isElite(actor) && eligible(actor)) row.elites.push(actor);
  }
  const moves = [];
  const summary = [];
  for (const row of [...factions.values()].sort((a, b) => a.factionID - b.factionID)) {
    const cap = premium.premiumCap(row.roster);
    let room = Math.max(0, cap - row.premiumBefore);
    let added = 0;
    const order = row.elites.map(actor => ({ actor, key: stableOrder(seed, actor.actorID) }))
      .sort((a, b) => a.key - b.key || String(a.actor.actorID).localeCompare(String(b.actor.actorID)));
    for (const { actor } of order) {
      if (room <= 0) break;
      const doctrine = optionsFor(actor);
      if (!doctrine || !premiumIDs.has(Number(doctrine.shipTypeID))) continue;
      moves.push({ actorID: actor.actorID, factionID: row.factionID, doctrine });
      room -= 1;
      added += 1;
    }
    summary.push({ factionID: row.factionID, roster: row.roster, cap, premiumBefore: row.premiumBefore, added,
      elites: row.elites.length });
  }
  return { moves, factions: summary };
}

module.exports = { planPremiumStarters, assignedHull, stableOrder };
