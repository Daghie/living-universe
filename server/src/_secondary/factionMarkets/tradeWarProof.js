"use strict";

// TEST ONLY (b28 lane A, coordinator a75ac5fd 18 Nov): open a trade-war campaign in a staged run.
// b27 shipped trade wars OFF because no region saw 2 empire-vs-empire engagements within 24 h during the run.
//
//   EVEJS_TEST_TRADE_WAR=<factionID>:<enemyFactionID>:<regionID>
//   EVEJS_TEST_TRADE_WAR=auto
//
// Honoured only in a source checkout (shared gate _secondary/testOnlyEnv.js); unset = nothing at all (one cached
// read per process). Never a config key. While trade wars are ON, the stage 21-marketCampaigns books 2 synthetic
// empire-vs-empire engagements for the chosen pair in one system of the region at every hourly check, so the normal
// war detection sees a live war and the normal open rules run (budget, basket, 1 per faction). The booked rows are
// fed to detectWars only; they are never written to the conflict state, so no fleet or other system sees them.
// `auto` picks the first ordered empire pair (not friendly) and region where the enemy trades and the basket is
// not empty (enemy asks there the faction can undercut from its own stock, or enemy bids it can outbid), regions
// where the faction owns a station first; logs up to 5 candidates and keeps its choice (state.proof) and its report stamps (proofWarnedAtMs, proofWaitLoggedAtMs) in the trade-war state. A restart continues with the same war. Switching TRADE WARS off drops the whole state, those fields with it. Unsetting only this variable clears nothing: the kept fields stay in the state, unread (the hook is inert unset), and a later run with it set again continues from them.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const ENV = "EVEJS_TEST_TRADE_WAR";
const ENGAGEMENT = "regional_campaign_engagement";
const MAX_AUTO_TRIES = 24;       // pickBasket calls per hourly check while nothing is chosen
const MAX_AUTO_PER_PAIR = 2;     // ... and per ordered empire pair, so the first pair cannot use them all
const MAX_LOGGED = 5;

let decided;
function readSpec(options = {}) {
  if (decided !== undefined && !options.env) return decided;
  const spec = readTestOnlyEnv(ENV, { ...options,
    describe: "<factionID>:<enemyFactionID>:<regionID> or auto",
    parse: raw => {
      if (raw === "auto") return { auto: true };
      const parts = raw.split(":").map(Number);
      if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n <= 0) || parts[0] === parts[1]) return undefined;
      return { factionID: parts[0], enemyFactionID: parts[1], regionID: parts[2] };
    } });
  if (!options.env) decided = spec;
  return spec;
}

// The 2 engagements for a chosen war, both inside the 24 h window, plus the 2 synthetic flights their sides name.
function engagementsFor(chosen, corpOf, nowMs) {
  const flights = { "tw-proof-attacker": { homeCorporationID: corpOf(chosen.factionID), tradeWarProof: true },
    "tw-proof-defender": { homeCorporationID: corpOf(chosen.enemyFactionID), tradeWarProof: true } };
  const encounters = {};
  for (const n of [1, 2]) {
    encounters[`tw-proof-${n}`] = { kind: ENGAGEMENT, attackerFlightIDs: ["tw-proof-attacker"],
      defenderFlightIDs: ["tw-proof-defender"], targetSystemID: chosen.systemID, startsAtMs: nowMs - n * 120_000,
      resolvedAtMs: nowMs - n * 60_000, tradeWarProof: true };
  }
  return { encounters, flights };
}

// One hourly check. Returns { encounters, flights } to hand to detectWars (the real rows plus the booked ones), or
// the real rows unchanged while nothing could be chosen.
//   empires: empire faction IDs; friendly(a, b); corpOf(factionID) -> employer corporationID;
//   stationsOf(factionID) -> [{ stationID, regionID, solarSystemID }] the faction owns;
//   enemyRegions(enemyFactionID) -> Map regionID -> a solarSystemID of the enemy there (or a Set of regionIDs, which
//   limits the choice to regions the faction owns a station in), from its open asks or bids (one pass, by the caller);
//   pickBasket(factionID, enemyFactionID, regionID) -> basket (async).
async function book({ spec, state, nowMs, encounters, flights, empires, friendly, corpOf, stationsOf, enemyRegions,
  pickBasket, log = () => {}, markDirty = () => {} }) {
  const real = { encounters: encounters || {}, flights: flights || {} };
  if (!spec || !state) return real;
  let chosen = state.proof?.systemID ? state.proof : null;
  if (!chosen && !spec.auto) {
    const station = (stationsOf(spec.factionID) || []).filter(row => Number(row.regionID) === spec.regionID)
      .sort((a, b) => a.stationID - b.stationID)[0];
    // No station of its own there is fine when the enemy trades in the region (empires own stations only at home, so
    // that is the usual case): the war is booked in a system of the enemy's there, as in `auto`.
    const enemies = enemyRegions(spec.enemyFactionID);
    const systemID = Number(station?.solarSystemID) || (enemies instanceof Map ? Number(enemies.get(spec.regionID)) || 0 : 0);
    if (!systemID) {
      // Hourly, not once: the enemy may open its first order at a later check, and a restart must still report.
      const last = Number(state.proofWarnedAtMs);
      if (!(last <= nowMs) || nowMs - last >= 3_600_000) { state.proofWarnedAtMs = nowMs; markDirty(); log(`[TradeWarProof] TEST ONLY: faction=${spec.factionID} owns no station in region=${spec.regionID} and enemy=${spec.enemyFactionID} has no open order there; nothing booked`); }
      return real;
    }
    chosen = { factionID: spec.factionID, enemyFactionID: spec.enemyFactionID, regionID: spec.regionID,
      systemID };
  }
  if (!chosen) {
    const fit = [];
    let tries = 0, candidates = 0;
    for (const a of [...empires].sort((x, y) => x - y)) {
      for (const b of [...empires].sort((x, y) => x - y)) {
        if (a === b || friendly(a, b)) continue;
        // Where the enemy trades: a Set of regions, or a Map region -> one system of its there (the stage gives the Map).
        const wanted = enemyRegions(b);
        const enemySystem = wanted instanceof Map ? wanted : new Map();
        const own = new Map();
        for (const row of stationsOf(a) || []) {
          const regionID = Number(row.regionID);
          if (!wanted.has(regionID)) continue;
          const current = own.get(regionID);
          if (!current || row.stationID < current.stationID) own.set(regionID, row);
        }
        // The real war has no such rule: the region is wherever the two fought, and a premium basket needs only the
        // enemy's bids there. So the pair's regions are the enemy's trading regions, ones where `a` owns a station
        // first (its stock can undercut), then the rest; an empire rarely owns a station in another's region.
        const regions = new Map();
        for (const [regionID, row] of [...own].sort((x, y) => x[0] - y[0])) regions.set(regionID, Number(row.solarSystemID));
        for (const [regionID, systemID] of [...enemySystem].sort((x, y) => x[0] - y[0])) {
          if (!regions.has(regionID) && Number(systemID) > 0) regions.set(regionID, Number(systemID));
        }
        candidates += regions.size;
        let pairTries = 0;
        for (const [regionID, systemID] of regions) {
          if (pairTries >= MAX_AUTO_PER_PAIR || tries >= MAX_AUTO_TRIES || fit.length >= MAX_LOGGED) break;
          tries++; pairTries++;
          const basket = await pickBasket(a, b, regionID);
          if (basket && basket.length) fit.push({ factionID: a, enemyFactionID: b, regionID, systemID, size: basket.length });
        }
      }
    }
    for (const row of fit) log(`[TradeWarProof] TEST ONLY: candidate faction=${row.factionID} enemy=${row.enemyFactionID} region=${row.regionID} basket=${row.size}`);
    if (!fit.length) {
      // Once per sim hour (not once ever: a restart or a later hour with new orders must still report its tries).
      const last = Number(state.proofWaitLoggedAtMs);
      if (!(last <= nowMs) || nowMs - last >= 3_600_000) {
        state.proofWaitLoggedAtMs = nowMs; markDirty();
        log(`[TradeWarProof] TEST ONLY: no empire pair/region with a non-empty basket yet; waiting (tried ${tries} / candidates ${candidates})`);
      }
      return real;
    }
    const { size, ...pick } = fit[0];
    chosen = pick;
  }
  if (!state.proof?.systemID) {
    state.proof = { ...chosen };
    markDirty();
    log(`[TradeWarProof] TEST ONLY: booking 2 engagements per check faction=${chosen.factionID} enemy=${chosen.enemyFactionID} ` +
      `region=${chosen.regionID} system=${chosen.systemID}`);
  }
  const booked = engagementsFor(chosen, corpOf, nowMs);
  return { encounters: { ...real.encounters, ...booked.encounters }, flights: { ...real.flights, ...booked.flights } };
}

module.exports = { readSpec, book, engagementsFor, ENV, MAX_AUTO_TRIES, _resetForTest: () => { decided = undefined; } };
