"use strict";

// b23 O1: the seed stations of a NEW world. Every region with NPC stations in high-sec or
// low-sec opens with start stock at up to five of its busiest stations, each in a different
// solar system, instead of at its one regional hub.
//
//   - high-sec stations first; low-sec only fills the places high-sec leaves empty
//   - a region with only low-sec stations gets up to five low-sec stations
//   - never null-sec (or wormhole, or unknown security) as a seed station: a null-sec-only region gets none
//     (null-sec hubs, reserves and factories still open with their old stock; see localStartStock.js)
//   - a region with fewer than five eligible systems gets what exists
//
// "Busiest" is computed from static reference data only, so every fresh world picks the same
// stations. Inside one security band the order is:
//   1. the region's catalog hub (the station the catalog already treats as its trade hub)
//   2. more NPC stations in the solar system (a trade-hub system has many)
//   3. the station's kind, read from its name (factory, then warehouse/trading, then navy)
//   4. more stargates in the solar system
//   5. higher security
//   6. lower stationID
// Station services per operation are not used: that table is an optional SDE file some installs
// lack, and a ranking that depends on it would differ between installs.
//
// Legacy only (owner, 17 Dec 2026): nothing marks a new world any more (the seed is left as installed);
// a world that already carries localPricingPolicy.seedStationsRevision keeps the rule.
//
// Pure: stations and lookups in, plan out. No clock, no config, no state, no engine imports.

const REVISION = 1;
const STATIONS_PER_REGION = 5;
const BAND_ORDER = Object.freeze(["highsec", "lowsec"]);

function kindScore(station) {
  const label = String(station && station.name || "").toLowerCase();
  let score = 0;
  if (/assembly|factory|production|manufactur|mineral reserve/.test(label)) score += 6;
  if (/storage|warehouse|logistic|distribution|trading/.test(label)) score += 4;
  if (/navy|security/.test(label)) score += 2;
  return score;
}

// Called right after localPricingPolicy.recordPolicy(): mark the policy record of a world
// created just now with local pricing on. Any world whose policy was recorded earlier keeps
// the start stock rule it was made with.
function isEligible(policy) {
  return Boolean(policy && policy.enabled === true && Number(policy.seedStationsRevision) >= REVISION);
}

// stations        catalog stations (one per solar system): stationID, systemID, regionID, name,
//                 security, hubTier
// classify        security status -> band name (securityBands.classifySecurityStatus)
// stationCountOf  systemID -> NPC stations in that solar system
// gateCountOf     systemID -> stargates in that solar system
const REFUSED_BANDS = Object.freeze(["nullsec", "wormhole"]);

function planSeedStations({ stations, classify, stationCountOf = () => 0, gateCountOf = () => 0,
  perRegion = STATIONS_PER_REGION }) {
  const byRegion = new Map();
  for (const station of stations) {
    const regionID = Number(station && station.regionID) || 0;
    const systemID = Number(station && station.systemID) || 0;
    if (!(regionID > 0) || !(systemID > 0)) continue;
    const band = classify(station.security);
    if (!BAND_ORDER.includes(band)) continue;
    if (!byRegion.has(regionID)) byRegion.set(regionID, []);
    byRegion.get(regionID).push({
      station, systemID, band: BAND_ORDER.indexOf(band),
      hub: station.hubTier === "regional" ? 1 : 0,
      stationCount: Number(stationCountOf(systemID)) || 0,
      kind: kindScore(station),
      gates: Number(gateCountOf(systemID)) || 0,
      security: Number(station.security) || 0,
      stationID: Number(station.stationID) || 0,
    });
  }
  const stationIDs = new Set();
  const regions = [];
  for (const regionID of [...byRegion.keys()].sort((left, right) => left - right)) {
    const ranked = byRegion.get(regionID).sort((left, right) => (
      left.band - right.band ||
      right.hub - left.hub ||
      right.stationCount - left.stationCount ||
      right.kind - left.kind ||
      right.gates - left.gates ||
      right.security - left.security ||
      left.stationID - right.stationID
    ));
    const systems = new Set();
    const picked = [];
    for (const entry of ranked) {
      if (picked.length >= perRegion) break;
      // The catalog holds one station per solar system; this keeps the rule true for any list.
      if (systems.has(entry.systemID)) continue;
      systems.add(entry.systemID);
      picked.push(entry);
      stationIDs.add(entry.stationID);
    }
    regions.push(Object.freeze({
      regionID,
      eligibleSystems: new Set(ranked.map((entry) => entry.systemID)).size,
      highsec: picked.filter((entry) => entry.band === 0).length,
      lowsec: picked.filter((entry) => entry.band === 1).length,
      stationIDs: Object.freeze(picked.map((entry) => entry.stationID)),
    }));
  }
  return Object.freeze({
    revision: REVISION,
    stationIDs,
    // A regional hub in null-sec (or wormhole space) is never replaced by seed stations: it keeps
    // the hub share it had before this rule.
    keepsOldHub: (station) => REFUSED_BANDS.includes(classify(station && station.security)),
    regions: Object.freeze(regions),
  });
}

module.exports = { REVISION, STATIONS_PER_REGION, kindScore, isEligible, planSeedStations };
