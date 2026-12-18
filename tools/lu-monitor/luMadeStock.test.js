"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { pairsFrom, unmark } = require("./luMadeStock.js");

const adj = (s, t, r, d, qa, a) => ({ s, t, r, d, qa, a });

test("stock the Living Universe delivered into empty stock is LU-made; seed and mixed stock is not", () => {
  const pairs = pairsFrom([
    adj(1, 100, "living freight delivery LEF-1", 4, 4, "2026-12-06T10:00:00Z"),          // delivered into empty: LU-made
    adj(1, 100, "living freight delivery LEF-2", 2, 6, "2026-12-07T10:00:00Z"),          // a later top-up: still LU-made
    adj(2, 100, "living economy automatic regional stock v1", 2, 2, "2026-11-11T10:00:00Z"),
    adj(2, 100, "living freight delivery LEF-3", 1, 3, "2026-12-08T10:00:00Z"),          // mixed: seed came first
    adj(3, 100, "npc-restock:essential", 5, 5, "2026-11-12T10:00:00Z"),
    adj(3, 100, "living freight delivery LEF-4", 1, 6, "2026-12-08T10:00:00Z"),          // mixed
    adj(4, 100, "living economy stock-sensitive reprice", null, 9, "2026-12-01T10:00:00Z"), // a price change is not stock
    adj(5, 100, "living freight delivery LEF-5", 1, 1, "2026-12-09T10:00:00Z"),
  ].reverse());                                                                           // order of rows must not matter
  assert.deepEqual([...pairs].sort(), ["1:100", "5:100"]);
});

test("the player answer loses the seeded mark only on LU-made rows, on a station and on a book", () => {
  const pairs = new Set(["1:100"]);
  const station = unmark({ stationID: 9, sells: [
    { stationID: 1, typeID: 100, seeded: true, npcShop: true },
    { stationID: 1, typeID: 101, seeded: true, npcShop: true },
    { stationID: 1, typeID: 100, seeded: false, npcShop: false }], buys: [] }, pairs);
  assert.deepEqual(station.sells.map((r) => r.seeded), [false, true, false]);
  assert.equal(station.sells[0].npcShop, false);
  const own = unmark({ stationID: 1, sells: [{ typeID: 100, seeded: true, npcShop: true }, { typeID: 7, seeded: true }], buys: [] }, pairs);
  assert.deepEqual(own.sells.map((r) => r.seeded), [false, true], "a station answer names its station once");
  const book = unmark({ typeID: 100, sells: [{ stationID: 1, seeded: true }, { stationID: 2, seeded: true }], buys: [{ stationID: 1, seeded: true }] }, pairs);
  assert.deepEqual([book.sells[0].seeded, book.sells[1].seeded, book.buys[0].seeded], [false, true, false], "a book names its item once");
  assert.equal(unmark(null, pairs), null);
  assert.deepEqual(unmark({ sells: [{ stationID: 1, typeID: 100, seeded: true }] }, new Set()).sells[0].seeded, true, "nothing to clear");
});
