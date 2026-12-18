"use strict";

// Faction IDs resolved by name from the static factions table (03 Nov 2026).
const PAIRS = [
  [500004, 500002], // Gallente Federation / Minmatar Republic
  [500003, 500001], // Amarr Empire / Caldari State
  [500011, 500010], // Angel Cartel / Guristas Pirates
  [500011, 500020], // Angel Cartel / Serpentis
  [500010, 500020], // Guristas Pirates / Serpentis
];
const friends = new Map();
for (const [a, b] of PAIRS) {
  if (!friends.has(a)) friends.set(a, []);
  if (!friends.has(b)) friends.set(b, []);
  friends.get(a).push(b); friends.get(b).push(a);
}
for (const list of friends.values()) Object.freeze(list);
const EMPTY = Object.freeze([]);
const friendsOf = factionID => friends.get(Number(factionID)) || EMPTY;
const areFriendly = (a, b) => Number(a) === Number(b) || friendsOf(a).includes(Number(b));

module.exports = { areFriendly, friendsOf };
