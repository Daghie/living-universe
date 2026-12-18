"use strict";

// Hull class for sizing a help call against an attacker (owner choice, 28 Oct 2026):
// frigate < destroyer < cruiser < battlecruiser < battleship < capital, from the SDE group.
// A T2 or faction hull counts one step up: `rank` is the plain class, `effective` the
// class it fights as. Non-combat hulls (haulers, barges, shuttles, capsules) have no class.
const path = require("path");

const CLASS_BY_GROUP = new Map([
  // frigates
  ...[25, 237, 324, 830, 831, 834, 893, 1283, 1527].map(id => [id, 0]),
  // destroyers
  ...[420, 541, 1305, 1534].map(id => [id, 1]),
  // cruisers
  ...[26, 358, 832, 833, 894, 906, 963, 1972].map(id => [id, 2]),
  // battlecruisers
  ...[419, 540, 1201].map(id => [id, 3]),
  // battleships
  ...[27, 898, 900].map(id => [id, 4]),
  // capitals
  ...[30, 485, 547, 659, 1538, 4594].map(id => [id, 5]),
]);
const FACTION_META_GROUPS = new Set([3, 4, 5, 6]); // storyline, faction, officer, deadspace

let registry = null, fitting = null;
const itemType = typeID => (registry ||= require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry")))
  .resolveItemByTypeID(typeID);
const attribute = (typeID, name) => (fitting ||= require(path.join(__dirname, "../../../services/fitting/liveFittingState")))
  .getTypeAttributeValue(typeID, name);

// `resolved`: the item type the caller already looked up, so a hit costs one lookup.
function classOf(typeID, resolved = undefined) {
  const id = Math.trunc(Number(typeID) || 0);
  const type = resolved !== undefined ? resolved : id > 0 ? itemType(id) : null;
  const rank = type ? CLASS_BY_GROUP.get(Number(type.groupID)) : undefined;
  if (rank === undefined) return null;
  const advanced = Number(attribute(id, "techLevel")) >= 2 ||
    FACTION_META_GROUPS.has(Number(attribute(id, "metaGroupID")));
  return { rank, effective: rank + (advanced ? 1 : 0) };
}

// The class to size against when several hulls are involved: the highest.
function highest(classes) {
  let best = null;
  for (const c of classes) {
    if (!c) continue;
    if (!best || c.rank > best.rank) best = { rank: c.rank, effective: Math.max(c.effective, best?.effective ?? 0) };
    else best = { rank: best.rank, effective: Math.max(best.effective, c.effective) };
  }
  return best;
}

// A wing fights as its smallest hull: "a wing whose hulls are at least the attacker's class".
function lowest(classes) {
  const known = classes.filter(Boolean);
  if (!known.length) return null;
  return { rank: Math.min(...known.map(c => c.rank)), effective: Math.min(...known.map(c => c.effective)) };
}

module.exports = { classOf, highest, lowest };
