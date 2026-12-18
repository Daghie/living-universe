"use strict";

// Stock the Living Universe made, told apart from NPC seed stock (no database here, so it is testable).
//
// The daemon reports every seed_stock row as "seed", and freight the factions delivered is a seed_stock row
// too. Nothing per row tells them apart (a delivery raises initial_quantity), but seed_stock_adjustments logs
// each change: a (station, type) whose FIRST logged adjustment is a freight delivery into empty stock was made
// by the Living Universe. Stock the seeder placed has no such first entry, and a row that already held system
// or NPC stock before its first delivery is mixed, so it stays seeded.

const KINDS = /^(living freight delivery|living economy automatic|npc-restock)/;

/** `rows`: { s: station, t: type, r: reason, d: delta, qa: quantity after, a: applied at }, any order. */
function pairsFrom(rows) {
  const first = new Map();
  for (const row of [...rows].filter((r) => KINDS.test(String(r.r))).sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : 0))) {
    const key = row.s + ":" + row.t;
    if (!first.has(key)) first.set(key, row);
  }
  const pairs = new Set();
  for (const [key, row] of first) {
    if (/^living freight delivery/.test(String(row.r)) && Number(row.qa) - Number(row.d) <= 0) pairs.add(key);
  }
  return pairs;
}

/** Clears the seeded marks on rows whose stock is in `pairs`. `answer` is a player station or book answer. */
function unmark(answer, pairs) {
  if (!answer || typeof answer !== "object" || !pairs || !pairs.size) return answer;
  for (const side of ["sells", "buys"]) {
    for (const row of Array.isArray(answer[side]) ? answer[side] : []) {
      if (!row || row.seeded !== true) continue;
      if (pairs.has((row.stationID || answer.stationID) + ":" + (row.typeID || answer.typeID))) {
        row.seeded = false;
        row.npcShop = false;
      }
    }
  }
  return answer;
}

module.exports = { pairsFrom, unmark };
