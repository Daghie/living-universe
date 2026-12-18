"use strict";

// How a hostile wing looks for a PLAYER, with no combat probes (owner decision 2 Dec 2026: the
// combat-probe scan and the probe fits are removed). This is the PREVIOUS hunt logic, the one
// hunters have used since "make hunters locate prey through sightings and scans" (604f0f43b,
// 2026-09-07): a scan narrows the mark to PUBLIC warp destinations — station, stargate, planet,
// moon, asteroid belt, and an active ANOMALY (which every pilot sees and can warp to) — and the
// wing visits them and looks with its own sensors (250 km). A mark at a private safe spot has no
// candidate and is never found: no probe is simulated and no private position is exposed.
//
// The rule itself is NOT re-written here: `scanCandidates` is hunterIntel's own scan, exported
// and shared, so the gank searches exactly the way a hunter hunts.
const path = require("path");

// Named API domain (docs/MOD-API.md): read on first call, so importing this file starts no engine work.
const engine = require(path.join(__dirname, "../../modApi"));
const sensor = () => engine.hunterIntel.SENSOR;

// `locations` are the system scene's static entities. Returns the public destinations a scan from
// `origin` is consistent with, nearest to `origin` first (the searcher's order).
function candidatesFor({ origin, target, locations, maxCandidates } = {}) {
  if (!origin || !target) return [];
  const { scanCandidates, SENSOR } = engine.hunterIntel;
  return scanCandidates(origin, target, locations, {
    order: "distance",
    maxCandidates: maxCandidates || SENSOR.maxCandidates,
  }).map(candidate => ({ anchorID: candidate.id, position: candidate.position, kind: candidate.kind }));
}

module.exports = {
  candidatesFor,
  // Getter, not a module-scope read: the domain stays unloaded until a caller asks.
  get SIGHT_RANGE_METERS() { return sensor().sightRangeMeters; },
  get SCAN_RANGE_METERS() { return sensor().scanRangeMeters; },
};
