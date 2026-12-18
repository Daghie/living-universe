"use strict";

// The bid universe: P2's generated file (phantomBidUniverse.json) read into an index the
// generator uses. Range = one item group; item = {typeID, base, ceiling, grade}.
//   base    reference bid (high-sec, before the random spread)
//   ceiling absolute maximum bid (anti-loop clamp), applied after spread/jitter/security factors
//   grade   "common" | "mid" (datacores, decryptors, filaments: its own value cap) |
//           "special" (faction/deadspace/officer: rare lane, quantity <= 2, its own value cap)
//   rowCapISK  optional lower per-row ISK cap (estimated prices); the row uses min(class cap, rowCapISK)
//   volume  optional m3 per unit; with policy.rowVolumeCapM3 it bounds a row's quantity
// An item that is unpriced, duplicated, has base > ceiling or an unknown grade is dropped and
// counted, never guessed. The file is validated here so a bad build cannot reach the market.

const fs = require("fs");

const KINDS = new Set(["ore", "ice", "gas", "mineral", "salvage", "ammo", "module", "drone", "commodity"]);
const GRADES = new Set(["common", "mid", "special"]);

// b22 C3 (#253, Market R1): datacores are also sold by factions (ask floor 0.8 x anchor, anchor = this file's base). Their
// phantom bids are therefore clamped to 0.75 x base (ceiling AND base, so bids sit below it instead of piling on it):
// a core bought from a faction can never be sold to a phantom bid at a profit, and faction asks stay near market.
const DATACORE_RANGE_ID = 333;
const DATACORE_BID_SHARE = 0.75;

function createUniverse(raw, options = {}) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.ranges)) {
    throw new Error("phantom bid universe: expected { ranges: [...] }");
  }
  let droppedItems = 0;
  const seenTypes = new Set();
  const ranges = [];
  const rangeByID = new Map();
  const rangesByType = new Map();
  const gradeByType = new Map();
  const ceilingByType = new Map();
  for (const range of raw.ranges) {
    const rangeID = Math.trunc(Number(range && range.rangeID));
    if (!(rangeID > 0) || rangeByID.has(rangeID) || !Array.isArray(range.items)) {
      droppedItems += Array.isArray(range && range.items) ? range.items.length : 0;
      continue;
    }
    const kind = KINDS.has(range.kind) ? range.kind : "commodity";
    const items = [];
    for (const item of range.items) {
      const typeID = Math.trunc(Number(item && item.typeID));
      let itemBase = Number(item && item.base);
      let ceiling = Number(item && item.ceiling);
      if (rangeID === DATACORE_RANGE_ID && itemBase > 0 && ceiling > 0) {
        ceiling = Math.min(ceiling, itemBase * DATACORE_BID_SHARE);
        itemBase = Math.min(itemBase, ceiling);
      }
      // P2 emits both "grade" and "class" (same value); either is accepted, so a file with only one never turns rare loot into common.
      const grade = item && (item.grade ?? item.class ?? "common");
      if (!(typeID > 0) || seenTypes.has(typeID) || !(itemBase > 0) || !(ceiling > 0) ||
          itemBase > ceiling || !GRADES.has(grade)) {
        droppedItems += 1;
        continue;
      }
      seenTypes.add(typeID);
      const volume = Number(item.volume) > 0 ? Number(item.volume)
        : (options.volumeOf && Number(options.volumeOf(typeID)) > 0 ? Number(options.volumeOf(typeID)) : 0);
      // Estimated prices (group median x meta factor) carry a lower per-row ISK cap of their own.
      const rowCapIsk = Number(item.rowCapISK ?? item.rowCapIsk) > 0 ? Number(item.rowCapISK ?? item.rowCapIsk) : 0;
      items.push(Object.freeze({ typeID, base: itemBase, ceiling, grade, volume, rowCapIsk, estimated: item.estimated === true }));
      rangesByType.set(typeID, rangeID);
      gradeByType.set(typeID, grade);
      ceilingByType.set(typeID, ceiling);
    }
    if (items.length === 0) continue;
    const normalized = Object.freeze({ rangeID, name: String(range.name || `range ${rangeID}`), kind, items: Object.freeze(items),
      // False for a range of rare loot only: a station without rare buying must not spend a range slot on it.
      hasNonSpecial: items.some((item) => item.grade !== "special") });
    ranges.push(normalized);
    rangeByID.set(rangeID, normalized);
  }
  ranges.sort((a, b) => a.rangeID - b.rangeID);
  return Object.freeze({
    version: Number(raw.version) || 0,
    generatedAt: raw.generatedAt || null,
    ranges: Object.freeze(ranges),
    rangeByID,
    summary: Object.freeze({
      ranges: ranges.length,
      items: seenTypes.size,
      droppedItems,
      // P2's coverage report counts items it left out for lack of a price; passed through for the Monitor.
      skippedUnpriced: Math.max(0, Math.trunc(Number(raw.coverage && raw.coverage.skippedUnpriced) || 0)),
      // Items P2 priced by a group-median estimate rather than a real reference (flagged, smaller rows).
      estimated: Math.max(0, Math.trunc(Number(raw.coverage && raw.coverage.estimated) || 0)),
    }),
    gradeOf(typeID) {
      return gradeByType.get(Number(typeID)) || null;
    },
    // The absolute maximum bid for a type (the anti-loop clamp); 0 when the universe holds no bid for it.
    ceilingOf(typeID) {
      return ceilingByType.get(Number(typeID)) || 0;
    },
    // Ranges that hold any of these types (the ores/ice/gas that exist near a station).
    localRangeIDs(typeIDs) {
      const out = new Set();
      if (!typeIDs) return out;
      for (const typeID of typeIDs) {
        const rangeID = rangesByType.get(Number(typeID));
        if (rangeID) out.add(rangeID);
      }
      return out;
    },
  });
}

function loadUniverse(filePath, options) {
  return createUniverse(JSON.parse(fs.readFileSync(filePath, "utf8")), options);
}


module.exports = { createUniverse, loadUniverse, KINDS, GRADES, DATACORE_RANGE_ID, DATACORE_BID_SHARE };
