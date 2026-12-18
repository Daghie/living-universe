"use strict";

// Phantom bids: the FIXED market set (b22 R1). Pure: from the static NPC station list and the regional hub IDs it
// picks, once at service start, the stations that carry phantom bids; the same answer every boot.
// Spec: internal-docs/reviewers/market/SPEC-b22-R1-phantom-concentration-20261109.md.
//   N(region) = all stations if the region has fewer than `min` (the owner floor, 10); else clamp(ceil(share x stations), min, max).
//   Ranking: regional hub, then the busiest system (most stations), then higher security, then the lower stationID.
//   More hubs than N: all hubs are members (size = max(N, hubs)). Rare buyers: every hub plus the top `rare` members.

const FLOOR = 10;
const DEFAULT_SET_CONFIG = Object.freeze({ min: FLOOR, share: 0.08, max: 30, rare: 2 });

function wholeAtLeast(value, floor) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && Math.trunc(numeric) >= floor ? Math.trunc(numeric) : null;
}

// Raw config -> the numbers the set uses, plus the warning lines (none when the config is fine).
function normalizeSetConfig(raw = {}) {
  const given = raw && typeof raw === "object" ? raw : {};
  const warnings = [];
  let min = wholeAtLeast(given.min, FLOOR);
  if (given.min !== undefined && given.min !== null && min === null) {
    warnings.push(`phantomBidsStationsPerRegionMin=${String(given.min)} is below the owner floor or invalid; using ${FLOOR}`);
  }
  if (min === null) min = FLOOR;
  const maxGiven = wholeAtLeast(given.max, 1);
  const max = Math.max(min, maxGiven === null ? DEFAULT_SET_CONFIG.max : maxGiven);
  const shareNumber = Number(given.share);
  const share = Number.isFinite(shareNumber) && shareNumber > 0 ? shareNumber : DEFAULT_SET_CONFIG.share;
  const rareGiven = given.rare === null || given.rare === undefined || given.rare === "" ? null : Number(given.rare);
  const rare = Number.isInteger(rareGiven) && rareGiven >= 0 ? rareGiven : DEFAULT_SET_CONFIG.rare;
  return { min, share, max, rare, warnings };
}

function setSizeFor(stationCount, config) {
  if (stationCount < config.min) return stationCount;
  return Math.min(config.max, Math.max(config.min, Math.ceil(config.share * stationCount)));
}

function buildMarketSet({ stations, hubStationIDs = new Set(), config = DEFAULT_SET_CONFIG }) {
  const cfg = { min: config.min, share: config.share, max: config.max, rare: config.rare };
  const byRegion = new Map();
  const perSystem = new Map();
  for (const station of stations) {
    const regionID = Number(station.regionID);
    if (!byRegion.has(regionID)) byRegion.set(regionID, []);
    byRegion.get(regionID).push(station);
    const key = Number(station.solarSystemID);
    perSystem.set(key, (perSystem.get(key) || 0) + 1);
  }
  const members = new Set();
  const rare = new Set();
  const regions = [];
  for (const regionID of [...byRegion.keys()].sort((a, b) => a - b)) {
    const list = byRegion.get(regionID);
    const isHub = (station) => hubStationIDs.has(Number(station.stationID));
    const ranked = [...list].sort((a, b) =>
      (isHub(b) ? 1 : 0) - (isHub(a) ? 1 : 0) ||
      (perSystem.get(Number(b.solarSystemID)) || 0) - (perSystem.get(Number(a.solarSystemID)) || 0) ||
      Number(b.security) - Number(a.security) ||
      Number(a.stationID) - Number(b.stationID));
    const hubs = ranked.filter(isHub).length;
    const size = Math.min(list.length, Math.max(setSizeFor(list.length, cfg), hubs));
    const chosen = ranked.slice(0, size);
    let rareCount = 0;
    chosen.forEach((station, index) => {
      members.add(Number(station.stationID));
      if (isHub(station) || index < Math.min(cfg.rare, size)) {
        rare.add(Number(station.stationID));
        rareCount += 1;
      }
    });
    regions.push({ regionID, stations: list.length, size, hubs, rare: rareCount });
  }
  return { members, rare, regions, total: members.size, rareTotal: rare.size };
}

// Mode tag stored on a station record; a different tag means the station is re-rolled (policy-version bump).
function modeTagFor(marketSet, stationID, concentrated) {
  if (!concentrated || !marketSet) return "l";
  const id = Number(stationID);
  if (!marketSet.members.has(id)) return "n";
  return marketSet.rare.has(id) ? "mr" : "m";
}

module.exports = { buildMarketSet, normalizeSetConfig, setSizeFor, modeTagFor, DEFAULT_SET_CONFIG, FLOOR };
