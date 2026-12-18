"use strict";

// MARKETS LANE D (owner ADDITION 7 Dec 2026 18:03): faction sell points.
//
// Most faction selling must happen at HIGH/LOW-sec stations players can reach, and pirate factions must not sell
// only in their null-sec home regions. Empire factions already sell exclusively at their own high-sec stations
// (livingEmpireBasePolicy.js:12-19); the gap is the five pirate factions, whose every SDE-owned station is null-sec.
//
// Each pirate faction gets up to MAX_POINTS_PER_FACTION sell points: one per each of the first two low-sec regions of
// its corridor (lowsecCorridorPolicy.json, the same regions it already buys in at 21-stationTrading.js:25-29). In
// each region the point is the main station of the busiest low-sec system with a catalog station (most NPC stations,
// then higher security, then lower systemID) that its haulers can reach by gate within the corridor staging cap. The
// pick is PINNED in runtimeState.factionMarkets.sellPoints on first use, so it is stable across boots and re-picked
// only when a pinned station disappears from the map.
//
// Goods travel to a sell point on the existing faction hauler jobs (pickup custody, delivered credit, loss recovery:
// freightCustody.js), never teleported. While the switch is on, a pirate faction may LIST at its sell points (a
// sell-only station allowance; buys, procurement and custody rules are unchanged), and only
// livingEconomyMarketSellPointsHomeShare of its sell-review targets may stay at the null home stations, so null-sec
// players still find pirate goods. Empires are unchanged. Behind livingEconomyMarketSellPointsEnabled (default off).

// The named API boundary (server/tests/modApi.test.js): this secondary module names no engine path. Every domain
// read happens inside a function, never at module scope, so requiring this file starts no engine work.
const api = () => require("../../modApi");
const securityBandsModule = () => api().securityBands;
const corridorPolicy = () => api().lowsecCorridorPolicy;

const MAX_POINTS_PER_FACTION = 2;
const HOME_SHARE_DEFAULT = 0.25;
const HOME_SHARE_MIN = 0;
const HOME_SHARE_MAX = 1;
// The state node under runtimeState.factionMarkets (the economy meta row; a handful of small numeric rows).
const SELL_POINTS_KEY = "sellPoints";

const homeShareOf = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= HOME_SHARE_MIN && number <= HOME_SHARE_MAX ? number : HOME_SHARE_DEFAULT;
};

function isLowsecSecurity(security) {
  const bands = securityBandsModule();
  return bands.classifySecurityStatus(security) === bands.SECURITY_BAND.LOWSEC;
}

function corridorOf(factionID, policy = null) {
  return ((policy || corridorPolicy()).corridors || [])
    .find((row) => Number(row.pirateFactionID) === Number(factionID)) || null;
}

function stagingCapOf(corridor, policy = null) {
  const value = Number(corridor && corridor.maxStagingJumps);
  if (Number.isFinite(value) && value > 0) return value;
  const source = policy || corridorPolicy();
  const fallback = Number(source && source.defaults && source.defaults.maxStagingJumps);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 36;
}

// The pure pick. Inputs are plain data so the rule is testable without a world:
//   systems: [{ solarSystemID, regionID, security }]            (worldData solar systems)
//   stationsBySystem: Map systemID -> [{ stationID }]           (worldData stations, ALL stations per system)
//   mainStationIDForSystem(systemID) -> stationID               (mainStation.js; the system's one trade station)
//   jumpsFromHome(systemID) -> number | Infinity                (bounded BFS over the gate graph)
// Returns up to MAX_POINTS_PER_FACTION points, one per corridor lowsec region, in corridor order.
function pickSellPoints({ factionID, systems, stationsBySystem, mainStationIDForSystem, jumpsFromHome, maxJumps = Infinity,
  policy = null }) {
  const corridor = corridorOf(factionID, policy);
  if (!corridor) return [];
  const regionIDs = [...new Set((corridor.lowsecRegionIDs || []).map(Number))].slice(0, MAX_POINTS_PER_FACTION);
  const systemByID = new Map((systems || []).map((row) => [Number(row.solarSystemID), row]));
  const bySystem = new Map();
  for (const [rawSystemID, rows] of stationsBySystem || []) {
    const systemID = Number(rawSystemID);
    const system = systemByID.get(systemID);
    if (!system || !regionIDs.includes(Number(system.regionID)) || !isLowsecSecurity(system.security)) continue;
    const stationRows = rows || [];
    if (!stationRows.length) continue;
    const existing = bySystem.get(systemID);
    if (existing) { existing.stationsInSystem += stationRows.length; continue; }
    bySystem.set(systemID, { systemID, regionID: Number(system.regionID), security: Number(system.security),
      stationsInSystem: stationRows.length });
  }
  const points = [];
  for (const regionID of regionIDs) {
    const candidates = [...bySystem.values()].filter((row) => row.regionID === Number(regionID))
      .sort((left, right) => right.stationsInSystem - left.stationsInSystem ||
        right.security - left.security || left.systemID - right.systemID);
    for (const candidate of candidates) {
      const jumps = Number(jumpsFromHome ? jumpsFromHome(candidate.systemID) : Infinity);
      if (!(jumps <= maxJumps)) continue;
      const stationID = Number(mainStationIDForSystem(candidate.systemID));
      if (!(stationID > 0)) continue;
      points.push({ stationID, systemID: candidate.systemID, regionID: candidate.regionID,
        security: candidate.security, stationsInSystem: candidate.stationsInSystem, jumps });
      break;
    }
  }
  return points;
}

// Bounded BFS from the faction's home systems (SDE sovereignty) over the gate graph: systemID -> jumps, absent = Infinity.
function homeReach({ worldData, marketTopology }, factionID, maxJumps) {
  const sources = worldData.getSolarSystems()
    .filter((row) => Number(row.factionID) === Number(factionID))
    .map((row) => Number(row.solarSystemID));
  const distance = new Map(sources.map((id) => [id, 0]));
  let frontier = sources;
  for (let jumps = 1; jumps <= maxJumps && frontier.length; jumps++) {
    const next = [];
    for (const systemID of frontier) {
      for (const rawNeighbourID of marketTopology.getNeighborSystemIDs(systemID) || []) {
        const neighbourID = Number(rawNeighbourID);
        if (distance.has(neighbourID)) continue;
        distance.set(neighbourID, jumps);
        next.push(neighbourID);
      }
    }
    frontier = next;
  }
  return (systemID) => (distance.has(Number(systemID)) ? distance.get(Number(systemID)) : Infinity);
}

// The production inputs for one pick, from the world. Called once per faction (the answer is pinned).
function livePick({ deps, factionID, policy = null }) {
  const source = policy || corridorPolicy();
  const corridor = corridorOf(factionID, source);
  if (!corridor) return [];
  const stationsBySystem = new Map();
  for (const row of deps.worldData.getStations()) {
    const systemID = Number(row.solarSystemID);
    if (!stationsBySystem.has(systemID)) stationsBySystem.set(systemID, []);
    stationsBySystem.get(systemID).push(row);
  }
  const jump = homeReach(deps, factionID, stagingCapOf(corridor, source));
  return pickSellPoints({ factionID, systems: deps.worldData.getSolarSystems(), stationsBySystem,
    mainStationIDForSystem: deps.mainStationIDForSystem, jumpsFromHome: jump,
    maxJumps: stagingCapOf(corridor, source), policy: source });
}

function defaultDeps() {
  const engine = api();
  return {
    worldData: engine.worldData,
    marketTopology: engine.marketTopology,
    mainStationIDForSystem: (systemID) => require("./mainStation").mainStationIDForSystem(systemID),
  };
}

// The pinned points of one faction, picking on first use. A pin is kept while every pinned station still exists on the
// map; a vanished station re-picks the whole list. markDirty runs only when the pin was written.
function pointsFor({ root, factionID, deps, nowMs = 0, markDirty = () => {}, policy = null }) {
  const key = String(Number(factionID));
  const pinned = root?.factionMarkets?.[SELL_POINTS_KEY]?.[key];
  if (pinned && Array.isArray(pinned.points) && pinned.points.length &&
      pinned.points.every((point) => deps.worldData.getStationByID(Number(point.stationID)))) {
    return pinned.points;
  }
  const points = deps.pick ? deps.pick(factionID) : livePick({ deps, factionID, policy });
  if (!points.length) return [];
  (root.factionMarkets ||= {})[SELL_POINTS_KEY] ||= {};
  root.factionMarkets[SELL_POINTS_KEY][key] = { revision: 1, pickedAtMs: Number(nowMs) || 0,
    points: points.map((point) => ({ stationID: Number(point.stationID), systemID: Number(point.systemID),
      regionID: Number(point.regionID), security: Number(point.security), jumps: Number(point.jumps) || 0 })) };
  markDirty();
  return root.factionMarkets[SELL_POINTS_KEY][key].points;
}

// LANE D API. createSellPoints binds the runtime state, config and dependencies once:
//   enabled                         the switch (and its chain) is on
//   homeShare                       0..1, default 0.25 (livingEconomyMarketSellPointsHomeShare)
//   pointsFor(factionID)            the pinned sell points ([] for an empire or a faction with no reachable point)
//   isSellPoint(factionID, station) true when that station is one of the faction's sell points
//   sellStationFor(factionID, good, { stationID, regionID })
//                                   the station the faction should list at: its sell point while the switch is on,
//                                   else the caller's stationID (today's station). `good` is carried for later
//                                   per-good placement; all goods use the same points today.
//   homeTargetAllowance({ homeCount, pointCount })
//                                   how many of a pirate faction's home-station sell targets may still list
function createSellPoints({ root, config = null, gates = null, deps = null, nowMs = 0, markDirty = () => {},
  policy = null }) {
  const readGates = gates || api().subsystemGates;
  const enabled = readGates.isEnabled("livingEconomy.marketSellPoints", config);
  const homeShare = homeShareOf(config ? config.livingEconomyMarketSellPointsHomeShare : undefined);
  const bound = () => deps || defaultDeps();
  function factionPoints(factionID) {
    if (!enabled) return [];
    return pointsFor({ root, factionID, deps: bound(), nowMs, markDirty, policy });
  }
  function isSellPoint(factionID, stationID) {
    if (!enabled) return false;
    const id = Number(stationID);
    return factionPoints(factionID).some((point) => Number(point.stationID) === id);
  }
  function sellStationFor(factionID, good, { stationID = 0, regionID = 0 } = {}) {
    if (!enabled) return Number(stationID) || 0;
    const points = factionPoints(factionID);
    if (!points.length) return Number(stationID) || 0;
    if (Number(regionID) > 0) {
      const inRegion = points.find((point) => Number(point.regionID) === Number(regionID));
      if (inRegion) return inRegion.stationID;
    }
    const source = Number(stationID) || 0;
    return points.some((point) => Number(point.stationID) === source) ? source : points[0].stationID;
  }
  function homeTargetAllowance({ homeCount = 0, pointCount = 0 } = {}) {
    return allowanceOf({ homeCount, pointCount, share: homeShare });
  }
  return { enabled, homeShare, pointsFor: factionPoints, isSellPoint, sellStationFor, homeTargetAllowance };
}

// Pure home-share rule (owner: "majority", so at most homeShare of a pirate faction's sell-review targets may stay
// at the null home). Until a sell point holds stock or an open ask (pointCount 0) the home keeps every target, so a
// faction never stops selling while the first delivery is still flying. With sell-point targets present, the home
// keeps ceil(share x (home + point)) of them: the caller admits its top goods by value. A share of 0 keeps nothing.
function allowanceOf({ homeCount = 0, pointCount = 0, share = HOME_SHARE_DEFAULT } = {}) {
  const home = Math.max(0, Math.trunc(Number(homeCount) || 0));
  const points = Math.max(0, Math.trunc(Number(pointCount) || 0));
  if (!home) return 0;
  if (!points) return home;
  return Math.min(home, Math.ceil(homeShareOf(share) * (home + points)));
}

// Module-level convenience for lanes A and B: the same answer without binding an instance first.
// options: { root | state, config, gates, deps, nowMs, markDirty, stationID, regionID }.
function sellStationFor(factionID, good, options = {}) {
  const root = options.root || options.state || null;
  if (!root) return Number(options.stationID) || 0;
  return createSellPoints({ root, config: options.config || null, gates: options.gates || null,
    deps: options.deps || null, nowMs: options.nowMs || 0, markDirty: options.markDirty || (() => {}) })
    .sellStationFor(factionID, good, { stationID: options.stationID || 0, regionID: options.regionID || 0 });
}

// The sell-only station question behind the seams (exchange placement/close/recovery, freight delivery custody):
// (employer, stationID) => true only for a pirate faction whose sell points are on and that owns this point.
// Never used for source stations, buys or procurement.
function sellStationCheck({ root, config = null, gates = null, deps = null, nowMs = 0, markDirty = () => {} }) {
  const api = createSellPoints({ root, config, gates, deps, nowMs, markDirty });
  return (employer, stationID) => Boolean(api.enabled && employer?.pirate === true &&
    api.isSellPoint(employer.factionID, stationID));
}

module.exports = {
  MAX_POINTS_PER_FACTION,
  HOME_SHARE_DEFAULT,
  SELL_POINTS_KEY,
  createSellPoints,
  sellStationFor,
  sellStationCheck,
  pickSellPoints,
  homeReach,
  homeShareOf,
  allowanceOf,
  corridorOf,
  stagingCapOf,
  isLowsecSecurity,
};
