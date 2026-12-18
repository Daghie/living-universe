"use strict";

// Phantom bids: the world row volume (coordinator decision 7 Nov: default 12-20 ranges per active station = ~84 rows per station,
// ~114k live rows world-wide). Runs the generator over P2's real universe file and the real 5,210 NPC stations (static reference data
// read from _local/gameStore/data, no world database). Skips with its reason when either input is absent in this tree.
// On the merged stack the universe file sits at server/src/_secondary/phantomBids/phantomBidUniverse.json; before the merge point
// PHANTOM_UNIVERSE_FILE at P2's branch copy.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { loadUniverse } = require(path.join(base, "universe"));
const { normalizePolicy, stationClassOf } = require(path.join(base, "policy"));
const generator = require(path.join(base, "generator"));

const UNIVERSE_FILE = process.env.PHANTOM_UNIVERSE_FILE || path.join(base, "phantomBidUniverse.json");
const STATIONS_FILE = path.join(__dirname, "../../_local/gameStore/data/stations/data.json");
const missing = !fs.existsSync(UNIVERSE_FILE)
  ? `no universe file at ${UNIVERSE_FILE} (P2's phantomBidUniverse.json; set PHANTOM_UNIVERSE_FILE before the merge)`
  : !fs.existsSync(STATIONS_FILE) ? "no linked reference data (_local/gameStore/data/stations)" : null;

test("world row volume: ~84 rows per active station, ~114k rows world-wide, within a tolerance and an upper bound", { skip: missing || false }, () => {
  const universe = loadUniverse(UNIVERSE_FILE);
  const policy = normalizePolicy({});
  assert.deepEqual([...policy.rangesPerStation], [12, 20], "the configured default");
  const stations = JSON.parse(fs.readFileSync(STATIONS_FILE, "utf8")).stations
    .map((s) => ({ stationID: s.stationID, security: s.security }));
  assert.ok(stations.length > 5000, "the real NPC station list");
  const SALT = "00112233445566778899aabbccddeeff";
  let active = 0, rows = 0, maxRows = 0, minRows = Infinity, rare = 0;
  for (const station of stations) {
    const result = generator.rollCycle({ salt: SALT, station: { ...station, class: stationClassOf(station, new Set()) }, cycleNo: 1,
      universe, policy, localRangeIDs: new Set(), priorFingerprints: [] });
    if (!result.active) {
      assert.deepEqual(result.rows, []);
      continue;
    }
    active += 1;
    rows += result.rows.length;
    maxRows = Math.max(maxRows, result.rows.length);
    minRows = Math.min(minRows, result.rows.length);
    if (result.rareStation) rare += 1;
    // Ranges per active station: the configured 12-20, clipped by what the universe offers this station.
    const eligible = universe.ranges.filter((r) => r.hasNonSpecial || result.rareStation).length;
    assert.ok(result.rangeIDs.length >= Math.min(policy.rangesPerStation[0], eligible) && result.rangeIDs.length <= policy.rangesPerStation[1],
      `station ${station.stationID}: ${result.rangeIDs.length} ranges`);
  }
  const average = rows / active;
  // Active stations: pActive 0.30 / 0.22 / 0.15 over 3,340 / 1,338 / 532 stations is ~1,376 expected.
  assert.ok(active > 1_250 && active < 1_500, `active stations ${active}`);
  assert.ok(average > 70 && average < 100, `average rows per active station ${average.toFixed(1)}`);
  assert.ok(rows > 97_000 && rows < 131_000, `world rows ${rows} (target ~114k +-15%)`);
  // UPPER bound: the daemon and summaries were sized for ~110-115k rows; a regression must not quietly double it.
  assert.ok(rows <= 140_000, `world rows ${rows} above the upper bound 140,000`);
  assert.ok(maxRows <= 400, `largest station book ${maxRows}`);
  assert.ok(minRows >= 10, `smallest station book ${minRows}`);
  assert.ok(rare > 60 && rare < 200, `rare-loot stations ${rare}`);
});

test("the row volume follows the configured range pair (a smaller pair gives a smaller world), within the same upper bound", { skip: missing || false }, () => {
  const universe = loadUniverse(UNIVERSE_FILE);
  const stations = JSON.parse(fs.readFileSync(STATIONS_FILE, "utf8")).stations.map((s) => ({ stationID: s.stationID, security: s.security }));
  const volume = (rangesPerStation) => {
    const policy = normalizePolicy({ rangesPerStation, pActive: { high: 1, low: 1, null: 1 } });
    let rows = 0;
    for (const station of stations.slice(0, 600)) {
      rows += generator.rollCycle({ salt: "ffeeddccbbaa99887766554433221100", station: { ...station, class: stationClassOf(station, new Set()) },
        cycleNo: 1, universe, policy, localRangeIDs: new Set(), priorFingerprints: [] }).rows.length;
    }
    return rows / 600;
  };
  const small = volume([3, 6]), large = volume([12, 20]);
  assert.ok(small < large * 0.5, `3-6 ranges (${small.toFixed(1)}) should be well under half of 12-20 (${large.toFixed(1)})`);
  assert.ok(large > 70 && large < 100, `12-20 ranges: ${large.toFixed(1)} rows per station`);
});
