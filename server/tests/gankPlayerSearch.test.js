"use strict";

// The hostile-wing player search: the PREVIOUS hunt scan (hunterIntel 604f0f43b), no probes. A scan
// narrows a mark to PUBLIC warp destinations, anomalies included, nearest to the searcher first. A safe
// spot has no destination and is never found; a signature (not warpable without a probe) is not one.
const test = require("node:test");
const assert = require("node:assert/strict");
const { scanCandidates, PUBLIC_CANDIDATE_KINDS } = require("../src/space/npc/hunterIntel");
const { candidatesFor } = require("../src/_secondary/livingGank/playerSearch");

const AU = 149_597_870_700;
const at = (x, y = 0, z = 0) => ({ x: x * AU, y: y * AU, z: z * AU });
const ORIGIN = at(0);
const TARGET = at(2);
const LOCATIONS = [
  { itemID: 1, kind: "station", position: at(1) },
  { itemID: 2, kind: "planet", position: at(2) },
  { itemID: 3, kind: "asteroidBelt", position: at(3) },
  { itemID: 4, kind: "universeAnomalySite", position: at(2) },
  { itemID: 5, kind: "universeSignatureSite", position: at(2) },   // needs a probe: never a candidate
  { itemID: 6, kind: "moon", position: at(-2) },                   // the other bearing: not in the sector
];

test("the scan returns the public destinations consistent with the mark's range and bearing", () => {
  const rows = scanCandidates(ORIGIN, TARGET, LOCATIONS, { order: "distance" });
  const ids = rows.map(row => row.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [1, 2, 3, 4], "station, planet, belt and the anomaly; no signature, no wrong bearing");
  assert.equal(rows[0].id, 1, "nearest to the searcher first");
  assert.equal(rows.at(-1).id, 3, "farthest last");
  assert.equal(rows.find(row => row.id === 4).kind, "universeAnomalySite");
});

test("a mark at a safe spot has no public destination: nothing to search, no probes invented", () => {
  const safe = at(12);
  assert.deepEqual(scanCandidates(ORIGIN, safe, LOCATIONS), []);
});

test("a mark outside the 14 AU scan range has no candidates", () => {
  const far = at(20);
  assert.deepEqual(scanCandidates(ORIGIN, far, LOCATIONS), []);
});

test("an anomaly is a public warp destination (owner addendum: players inside anomalies)", () => {
  assert.ok(PUBLIC_CANDIDATE_KINDS.includes("universeAnomalySite"));
  assert.equal(PUBLIC_CANDIDATE_KINDS.includes("universeSignatureSite"), false);
  const onlyAnomaly = LOCATIONS.filter(row => row.itemID === 4);
  const rows = scanCandidates(ORIGIN, TARGET, onlyAnomaly);
  assert.deepEqual(rows, [{ id: 4, position: at(2), kind: "universeAnomalySite" }]);
});

test("playerSearch maps the scan to hunt candidates with an anchorID and keeps the nearest-first order", () => {
  const rows = candidatesFor({ origin: ORIGIN, target: TARGET, locations: LOCATIONS });
  assert.deepEqual(rows.map(row => row.anchorID), [1, 2, 4, 3]);
  assert.ok(rows.every(row => row.position && row.kind && Number(row.anchorID) > 0));
  assert.deepEqual(candidatesFor({ origin: ORIGIN, target: at(12), locations: LOCATIONS }), []);
});

test("a mark inside the searcher's sight range keeps the destinations inside its own range band", () => {
  const veryClose = { x: 200_000, y: 0, z: 0 }; // 200 km: no bearing filter, but the ±1 AU band still applies
  const rows = scanCandidates(ORIGIN, veryClose, LOCATIONS);
  assert.deepEqual(rows.map(row => row.id), [1], "only the station at 1 AU falls inside 200 km ± 1 AU");
});
