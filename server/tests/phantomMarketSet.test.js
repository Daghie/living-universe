"use strict";

// b22 R1: the fixed phantom market set (pure selection). Rows S1-S4, C1 (set config), R1 (rare stations).
// Spec: internal-docs/reviewers/market/SPEC-b22-R1-phantom-concentration-20261109.md. Real station counts come from the
// static reference data (_local/gameStore/data/stations, no world database).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { buildMarketSet, normalizeSetConfig } = require(path.join(base, "marketSet"));

const STATIONS_FILE = path.join(__dirname, "../../_local/gameStore/data/stations/data.json");
const missing = fs.existsSync(STATIONS_FILE) ? false : "no linked reference data (_local/gameStore/data/stations)";
const CFG = { min: 10, share: 0.08, max: 30, rare: 2 };

function realStations() {
  return JSON.parse(fs.readFileSync(STATIONS_FILE, "utf8")).stations.map((s) => ({
    stationID: Number(s.stationID), solarSystemID: Number(s.solarSystemID), regionID: Number(s.regionID), security: Number(s.security),
  }));
}
function expectedSize(n) {
  return n < 10 ? n : Math.min(30, Math.max(10, Math.ceil(0.08 * n)));
}
function shuffled(list, seed = 7) {
  const out = [...list];
  let s = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
// n stations in one region, one system each unless given.
function region(regionID, n, make = (i) => ({})) {
  return Array.from({ length: n }, (_, i) => ({ stationID: regionID * 1000 + i + 1, solarSystemID: regionID * 1000 + i + 1, regionID, security: 0.5, ...make(i) }));
}
const ids = (set) => [...set].sort((a, b) => a - b);

test("S1 size per region: table over ALL real regions vs the formula; total is the sum; owner floor 10 (or all)", { skip: missing }, () => {
  const stations = realStations();
  const set = buildMarketSet({ stations, hubStationIDs: new Set(), config: CFG });
  const counts = new Map();
  for (const s of stations) counts.set(s.regionID, (counts.get(s.regionID) || 0) + 1);
  assert.equal(counts.size, 40);
  let total = 0;
  for (const [regionID, n] of counts) {
    const row = set.regions.find((r) => r.regionID === regionID);
    const inSet = stations.filter((s) => s.regionID === regionID && set.members.has(s.stationID)).length;
    assert.equal(inSet, expectedSize(n), `region ${regionID} (${n} stations)`);
    assert.equal(row.size, inSet);
    assert.ok(inSet >= Math.min(10, n), `owner floor, region ${regionID}`);
    total += expectedSize(n);
  }
  assert.equal(set.total, total);
  assert.equal(set.members.size, total);
  assert.ok(total > 480 && total < 560, `about 515, got ${total}`);
  assert.equal(set.regions.find((r) => r.stations === 449).size, 30, "the 449-station region clamps to 30");
  assert.equal(set.regions.filter((r) => r.stations < 10).every((r) => r.size === r.stations), true, "small regions get all");
});

test("S1 rows: <10 -> all; 10..125 -> exactly 10; 126+ -> ceil(8%) up to the 30 clamp", () => {
  const stations = [...region(1, 9), ...region(2, 10), ...region(3, 125), ...region(4, 126), ...region(5, 200), ...region(6, 449)];
  const set = buildMarketSet({ stations, hubStationIDs: new Set(), config: CFG });
  const size = (r) => set.regions.find((x) => x.regionID === r).size;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(size), [9, 10, 10, 11, 16, 30]);
});

test("S2 ranking: hub first, then busiest system, then higher security, then lower stationID (one fixture per level)", () => {
  const cfg = { ...CFG, min: 10, max: 10, rare: 2 };
  // 30 stations; the set has 10. Level 1: hub outranks everything.
  const lvl = (make) => region(1, 30, make);
  let stations = lvl((i) => ({ solarSystemID: i < 15 ? 5000 : 6000 + i, security: 0.9 }));
  const hubID = stations[29].stationID; // the last, in a one-station system
  let set = buildMarketSet({ stations, hubStationIDs: new Set([hubID]), config: cfg });
  assert.ok(set.members.has(hubID), "hub first");
  // Level 2: no hub; system 5000 has 15 stations, others 1 -> the 10 members are all in system 5000 even with lower security.
  stations = lvl((i) => ({ solarSystemID: i < 15 ? 5000 : 6000 + i, security: i < 15 ? 0.2 : 0.9 }));
  set = buildMarketSet({ stations, hubStationIDs: new Set(), config: cfg });
  assert.ok(stations.slice(0, 15).filter((s) => set.members.has(s.stationID)).length === 10, "busiest system wins over security");
  // Level 3: same system size -> higher security wins (stations 20..29 are 0.9, others 0.3; all single-station systems).
  stations = lvl((i) => ({ security: i >= 20 ? 0.9 : 0.3 }));
  set = buildMarketSet({ stations, hubStationIDs: new Set(), config: cfg });
  assert.deepEqual(ids(set.members), stations.slice(20).map((s) => s.stationID));
  // Level 4: everything equal -> the lowest stationIDs.
  stations = lvl(() => ({}));
  set = buildMarketSet({ stations, hubStationIDs: new Set(), config: cfg });
  assert.deepEqual(ids(set.members), stations.slice(0, 10).map((s) => s.stationID));
});

test("S3 deterministic: same set twice, from a shuffled list, and from a fresh module", () => {
  const stations = [...region(1, 60, (i) => ({ solarSystemID: 100 + (i % 9), security: 0.1 * (i % 8) })), ...region(2, 400, (i) => ({ solarSystemID: 900 + (i % 31), security: 0.05 * (i % 19) }))];
  const hubs = new Set([stations[3].stationID, stations[70].stationID]);
  const a = buildMarketSet({ stations, hubStationIDs: hubs, config: CFG });
  const b = buildMarketSet({ stations, hubStationIDs: hubs, config: CFG });
  const c = buildMarketSet({ stations: shuffled(stations), hubStationIDs: hubs, config: CFG });
  assert.deepEqual(ids(a.members), ids(b.members));
  assert.deepEqual(ids(a.members), ids(c.members), "list order does not matter");
  assert.deepEqual(ids(a.rare), ids(c.rare));
  const file = path.join(base, "marketSet.js");
  delete require.cache[require.resolve(file)];
  const fresh = require(file).buildMarketSet({ stations, hubStationIDs: hubs, config: CFG });
  assert.deepEqual(ids(a.members), ids(fresh.members), "a restart builds the same set");
});

test("S4 hubs: every regional hub is a member; size = max(N, hubs); hubs rank first", () => {
  const stations = region(1, 50);
  const two = new Set([stations[40].stationID, stations[45].stationID]);
  let set = buildMarketSet({ stations, hubStationIDs: two, config: CFG });
  assert.equal(set.regions[0].size, 10);
  for (const id of two) assert.ok(set.members.has(id));
  const twelve = new Set(stations.slice(20, 32).map((s) => s.stationID));
  set = buildMarketSet({ stations, hubStationIDs: twelve, config: CFG });
  assert.equal(set.regions[0].size, 12, "12 hubs + N 10 -> 12");
  for (const id of twelve) assert.ok(set.members.has(id));
  assert.equal(set.members.size, 12);
  // A hub that is not an NPC station in the list is ignored.
  set = buildMarketSet({ stations, hubStationIDs: new Set([999999999]), config: CFG });
  assert.equal(set.members.size, 10);
});

test("R1 rare: top 2 members per region plus every hub; capped at N; none random", () => {
  const stations = [...region(1, 50), ...region(2, 5)];
  const hub = stations[44].stationID;
  const set = buildMarketSet({ stations, hubStationIDs: new Set([hub]), config: CFG });
  const rare1 = stations.filter((s) => s.regionID === 1 && set.rare.has(s.stationID)).map((s) => s.stationID);
  assert.equal(rare1.length, 2, "hub is rank 1 and one of the top 2; the second is the next ranked");
  assert.ok(set.rare.has(hub));
  assert.ok(rare1.every((id) => set.members.has(id)), "rare stations are members");
  const next = ids(set.members).filter((id) => id !== hub && stations.find((s) => s.stationID === id).regionID === 1)[0];
  assert.ok(set.rare.has(next), "second rare = best-ranked non-hub");
  assert.equal(stations.filter((s) => s.regionID === 2 && set.rare.has(s.stationID)).length, 2);
  const two = buildMarketSet({ stations, hubStationIDs: new Set(stations.slice(0, 4).map((s) => s.stationID)), config: CFG });
  assert.equal(stations.filter((s) => s.regionID === 1 && two.rare.has(s.stationID)).length, 4, "hubs are always rare, beyond the top 2");
  const capped = buildMarketSet({ stations: region(3, 4), hubStationIDs: new Set(), config: { ...CFG, rare: 9 } });
  assert.equal(capped.rare.size, 4, "rare > N is capped at N");
});

test("C1 set config: min<10/invalid -> 10 + one warn; max<min -> min; bad share -> 0.08; rare invalid -> 2", () => {
  assert.deepEqual(normalizeSetConfig({}), { min: 10, share: 0.08, max: 30, rare: 2, warnings: [] });
  const low = normalizeSetConfig({ min: 5 });
  assert.equal(low.min, 10);
  assert.equal(low.warnings.length, 1);
  assert.match(low.warnings[0], /10/);
  const junk = normalizeSetConfig({ min: "abc" });
  assert.equal(junk.min, 10);
  assert.equal(junk.warnings.length, 1);
  assert.equal(normalizeSetConfig({ min: 10, max: 3 }).max, 10);
  assert.equal(normalizeSetConfig({ min: 12, max: 3 }).max, 12);
  for (const bad of [0, -1, "x", NaN, null]) assert.equal(normalizeSetConfig({ share: bad }).share, 0.08);
  for (const bad of [-1, "x", NaN, 0.5]) assert.equal(normalizeSetConfig({ rare: bad }).rare, 2);
  assert.equal(normalizeSetConfig({ rare: 5 }).rare, 5);
  assert.equal(normalizeSetConfig({ min: 10.9 }).min, 10, "whole numbers");
});
