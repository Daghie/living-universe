"use strict";

// b26 Card 1: escorted LOW-SEC market pick-ups (RULING-market-routes-20261116, coordinator points 1-3).
// Design: internal-docs/reviewers/market/DESIGN-b26-escorted-routes-20261116.md.
//
// A faction market pick-up (station trading buy, b25 import) may fetch goods from an NPC station in low-sec, at most
// 12 jumps away, on a route that never enters null-sec or another empire's high-sec, and only with the existing
// mandatory freight escort (_secondary/shipmentEscort.js). Empire factions only; pirates are Card 2.
//
// The escorted mark is the collection job ID prefix. That ID already rides on every route spec, dynamic route spec and
// danger detour (`collectionJobID`), so the mark survives restarts and detours with no new plumbing. Only
// livingStationCollection.reserve() creates such an ID, and only while livingEconomyMarketEscortedRoutesEnabled is on.
// This module moves no money and no goods: escrow, refund once, loss once and arrival credit stay with the exchange
// and collection sagas.

// Stock reaches go through the named mod API, read inside functions only (modApi.test boundary).
const engine = require("../modApi");

const JOB_PREFIX = "station-collection:escorted:";
// b27 Card 2: a pirate pick-up inside its own null-sec home claim (no escort). Same shared mark (census, cap, cool-off,
// lines); the sub-prefix carries the route kind on every route spec and detour (review must-fix 5).
const HOME_PREFIX = `${JOB_PREFIX}home:`;
// Today's collection limit: at most 12 jumps (13 systems).
const MAX_SYSTEMS = 13;
const DEFAULT_GIVE_UP_MINUTES = 30;
const MAX_GIVE_UP_MINUTES = 1440;
const DEFAULT_PICKUPS_PER_FACTION = 2;
const MAX_PICKUPS_PER_FACTION = 8;
// The four empire faction IDs, built on first use (the empire list is static).
let empireFactions = null;
const empireFactionSet = () => (empireFactions ||= new Set(engine.empireEmployers.EMPIRES.map(row => row.factionID)));
// Coordinator ruling 16 Nov (sell-then-kill loop): escorted pick-ups pay at most valuation x this (high-sec keeps 1.5),
// and a faction that lost a pick-up hauler buys nothing for pick-up at that seller station for a cool-off.
const DEFAULT_PRICE_LIMIT = 1.1;
const MIN_PRICE_LIMIT = 1;
const MAX_PRICE_LIMIT = 1.5;
const DEFAULT_COOLOFF_HOURS = 24;
const MAX_COOLOFF_HOURS = 168;
const MAX_LOSS_ROWS = 256;

const isEscortedJobID = id => typeof id === "string" && id.startsWith(JOB_PREFIX);
const isEscortedRoute = route => isEscortedJobID(route?.collectionJobID);
// "home" | "lowsec" | null, from the job ID (= the route's collectionJobID).
const routeKind = id => typeof id !== "string" ? null : id.startsWith(HOME_PREFIX) ? "home" : isEscortedJobID(id) ? "lowsec" : null;

// Card 2 seam: the one place that says who may use escorted market routes. Card 2 adds pirates here behind its own
// switch; this cut admits the four empires only.
function factionAllowed(employer, { pirates = false } = {}) {
  if (!employer) return false;
  if (employer.pirate) return pirates === true;
  // b26 mod-API rule: the empire set is read through engine.empireEmployers (the EMPIRE_FACTIONS const is gone).
  return empireFactionSet().has(Number(employer.factionID));
}

// The escorted route rule. `ownHighsec(id)` answers whether a high-sec system is the faction's own; omitted, any
// high-sec system passes (publicRouteAllowed's public test). Low-sec always passes; null-sec, wormhole and unknown
// systems never do. An all-high-sec route also passes (a danger detour may leave low-sec); reserve() only uses the
// mark when the ordinary high-sec rule refused the route.
function systemsAllowed(world, systemIDs, ownHighsec = null) {
  if (!Array.isArray(systemIDs) || systemIDs.length < 1 || systemIDs.length > MAX_SYSTEMS) return false;
  const securityBands = engine.securityBands;
  for (const id of systemIDs) {
    const system = world.getSolarSystemByID(Number(id));
    const band = system ? securityBands.classifySystem({ solarSystemID: Number(id), ...system }) : null;
    if (band === securityBands.SECURITY_BAND.LOWSEC) continue;
    if (band !== securityBands.SECURITY_BAND.HIGHSEC) return false;
    if (ownHighsec && !ownHighsec(Number(id))) return false;
  }
  return true;
}

// b27: one rule, dispatched on the route kind (review must-fix 5).
//   home:   every system inside the pirate's own claim (the freight predicate pirateHomeTrip), <= 13 systems;
//   lowsec: empire: systemsAllowed (own high-sec + low-sec), unchanged; pirate: every system in its own claim or
//           low-sec, never other null-sec or any high-sec (no claim known: low-sec only).
// A home route is pirate-only by construction (no claim, no home route).
function routeAllowed({ world, kind, systemIDs, ownHighsec = null, claimed = null, pirate = false }) {
  if (!Array.isArray(systemIDs) || systemIDs.length < 1 || systemIDs.length > MAX_SYSTEMS) return false;
  if (kind === "home") {
    return pirate === true && Boolean(claimed) && require("./shipmentEscort").pirateHomeTrip(claimed, systemIDs);
  }
  if (kind !== "lowsec") return false;
  if (pirate !== true) return systemsAllowed(world, systemIDs, ownHighsec);
  return systemIDs.every(id => Boolean(claimed?.has(Number(id))) || lowsecSystem(world, id));
}

function lowsecSystem(world, id) {
  const securityBands = engine.securityBands;
  const system = world.getSolarSystemByID(Number(id));
  return Boolean(system) &&
    securityBands.classifySystem({ solarSystemID: Number(id), ...system }) === securityBands.SECURITY_BAND.LOWSEC;
}

// Settings, read live; out-of-range values fall back to the default (not clamped), as the other economy settings do.
function giveUpMinutes(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MAX_GIVE_UP_MINUTES ? n : DEFAULT_GIVE_UP_MINUTES;
}
function priceLimitFactor(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= MIN_PRICE_LIMIT && n <= MAX_PRICE_LIMIT ? n : DEFAULT_PRICE_LIMIT;
}
function cooloffHours(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= MAX_COOLOFF_HOURS ? n : DEFAULT_COOLOFF_HOURS;
}

// Loss cool-off rows: state.factionMarkets.escortLosses["faction:sellerStation"] = world ms of the last hauler loss.
// At most MAX_LOSS_ROWS; the oldest row is dropped to admit a new one. Written only when an escorted hauler is lost.
const lossKey = (factionID, stationID) => `${Number(factionID)}:${Number(stationID)}`;
function noteLoss(state, factionID, stationID, nowMs) {
  const rows = (state.factionMarkets ||= {}).escortLosses ||= {};
  const key = lossKey(factionID, stationID);
  if (!(key in rows)) {
    const keys = Object.keys(rows);
    if (keys.length >= MAX_LOSS_ROWS) delete rows[keys.reduce((a, b) => (rows[a] <= rows[b] ? a : b))];
  }
  rows[key] = Number(nowMs) || 0;
}
function coolingOff(state, factionID, stationID, nowMs, cooloffMs) {
  const at = state.factionMarkets?.escortLosses?.[lossKey(factionID, stationID)];
  return cooloffMs > 0 && Number.isFinite(at) && nowMs - at < cooloffMs;
}

function pickupsPerFaction(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PICKUPS_PER_FACTION ? n : DEFAULT_PICKUPS_PER_FACTION;
}

// Per-faction counts for one pulse, all factions in one pass each (review must-fix 4):
//   free    = Escort Corps wings that could answer a shipment call now (docked, not in space, not retiring, no journey
//             or assignment);
//   open    = escorted pick-ups not closed (the cap);
//   waiting = those of them that have not left home yet (each will take one of the free wings).
// The caller memoizes it per pulse and calls noteReserved() after each escorted reserve, so the cap stays live.
// b27 must-fix 2: `employerOf(flight)` is the shipment call's own escort predicate (livingSpecialtyProtection.employer:
// empire Escort Corps wings and pirate all-escort wings; pirate police have none). A wing counts when its employer's
// specialty is escort and its family is one of that employer's families (= guards(flight, "traffic_escort")).
function census(livingState, jobs, employerOf = flight => engine.livingSpecialtyProtection.employer(flight)) {
  const rows = new Map();
  const row = factionID => {
    let found = rows.get(Number(factionID));
    if (!found) rows.set(Number(factionID), found = { free: 0, open: 0, waiting: 0 });
    return found;
  };
  for (const flight of Object.values(livingState?.flights || {})) {
    const employer = employerOf(flight);
    if (employer?.specialty !== "escort" || !(employer.families || []).includes(flight.family) ||
        flight.phase !== "docked" || flight.materialized || flight.retirementOperationID || flight.missionJourney ||
        flight.securityAssignment || !Array.isArray(flight.actorIDs) || !flight.actorIDs.length) continue;
    row(employer.factionID).free++;
  }
  for (const job of Object.values(jobs || {})) {
    if (!job?.stationCollection || job.collectionClosed || !isEscortedJobID(job.jobID)) continue;
    const counts = row(job.factionID);
    counts.open++;
    // A home pick-up (b27) takes no wing.
    if (job.marketEscort?.kind !== "home" && !job.marketEscort?.departedAtMs &&
        !["lost", "cancelled", "delivered"].includes(job.status)) counts.waiting++;
  }
  return {
    get: factionID => rows.get(Number(factionID)) || { free: 0, open: 0, waiting: 0 },
    noteReserved: (factionID, home = false) => { const counts = row(factionID); counts.open++; if (!home) counts.waiting++; },
  };
}

// The b25 import freight markup (ask + 1% per jump), applied to every escorted pick-up against the buy limit.
const FREIGHT_PER_JUMP = 0.01;
const deliveredPrice = (price, jumps) => Number(price) * (1 + FREIGHT_PER_JUMP * Math.max(0, Number(jumps) || 0));
// The price test in whole ISK cents (no bare float compare): an ask exactly at the limit passes even when the float
// product carries noise (3 x 1.01 = 3.0300000000000002). Market prices are in cents.
const cents = value => Math.round(Number(value) * 100);
const withinPriceLimit = (price, jumps, limit) =>
  Number.isFinite(Number(limit)) && cents(deliveredPrice(price, jumps)) <= cents(limit);

// b27 (coordinator final ruling): a pirate faction's pick-ups together spend at most percent x spendable cash per world day.
// The day's row is fixed at its first attempt; counted once per reserved pick-up, in the same step as the job.
const DAY_MS = 86_400_000;
const DEFAULT_PIRATE_DAILY_PERCENT = 1;
const MAX_PIRATE_DAILY_PERCENT = 5;
function pirateDailyPercent(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= MAX_PIRATE_DAILY_PERCENT ? n : DEFAULT_PIRATE_DAILY_PERCENT;
}
function pirateBudget(state, factionID, nowMs, percent, spendableISK) {
  const rows = (state.factionMarkets ||= {}).piratePickupBudgets ||= {};
  const day = Math.floor(Number(nowMs) / DAY_MS);
  let row = rows[factionID];
  if (!row || row.day !== day) {
    row = rows[factionID] = { day, budgetISK: Math.max(0, Number(spendableISK) || 0) * Math.max(0, Number(percent) || 0) / 100, spentISK: 0 };
  }
  return { row, left: Math.max(0, row.budgetISK - row.spentISK), spend: amount => { row.spentISK += Math.max(0, Number(amount) || 0); } };
}

// b28 (diag, proof run): one '[MarketEscort] skip' line per faction:type:reason per sim hour, with what decided it
// (price: ask, delivered, limit, jumps; route: jumps; no wing: free/waiting wings). Process memory, at most
// SKIP_LINE_KEYS keys, nothing persisted. Keys are kept oldest-first (a re-insert on every new line), so the keys
// past their hour are always at the front: each call releases them from the front (amortised O(1), no sweep).
// b29 tidy: a table full of LIVE keys never evicts one (an evicted key logs again at once, which turned the throttle
// into spam on the per-offer skip path); the new key is dropped instead (no line, counted in _skipLineStats().dropped)
// until a slot frees an hour later (one 'skip table full' notice per hour names the first dropped key). Memory bound: SKIP_LINE_KEYS short strings + numbers.
const SKIP_LINE_MS = 3_600_000;
const SKIP_LINE_KEYS = 512;
const skipLines = new Map();
let skipLinesDropped = 0;
let skipFullNoticeAt = -Infinity;
function skipLine({ factionID, stationID, typeID, reason, sourceStationID, price, detail = {} }, nowMs) {
  const key = `${factionID}:${typeID}:${reason}`;
  const at = skipLines.get(key);
  if (at !== undefined && nowMs >= at && nowMs - at < SKIP_LINE_MS) return null;
  skipLines.delete(key); // re-insert so Map order stays oldest-first
  for (const [k, t] of skipLines) { if (nowMs >= t && nowMs - t < SKIP_LINE_MS) break; skipLines.delete(k); }
  if (skipLines.size >= SKIP_LINE_KEYS) {
    skipLinesDropped += 1;
    // Not silent: the first drop in an hour returns ONE notice line (the key is named, the total is counted), so a
    // first-time skip reason lost to a full table is still visible in the log.
    if (!(nowMs >= skipFullNoticeAt && nowMs - skipFullNoticeAt < SKIP_LINE_MS)) {
      skipFullNoticeAt = nowMs;
      return `[MarketEscort] skip table full (${SKIP_LINE_KEYS} live keys): faction=${factionID} station=${stationID} type=${typeID} ` +
        `reason=${reason} not logged until a slot frees; dropped=${skipLinesDropped}`;
    }
    return null;
  }
  skipLines.set(key, nowMs);
  const parts = [`[MarketEscort] skip faction=${factionID} station=${stationID} type=${typeID} reason=${reason}`,
    `source_station=${sourceStationID} ask=${price}`];
  if (Number.isFinite(Number(detail.limit))) {
    parts.push(`delivered=${Math.round(deliveredPrice(price, detail.jumps) * 100) / 100} limit=${detail.limit}`);
  }
  if (Number.isFinite(Number(detail.jumps))) parts.push(`jumps=${detail.jumps}`);
  if (Number.isFinite(Number(detail.free))) parts.push(`free=${detail.free} waiting=${detail.waiting}`);
  return parts.join(" ");
}

module.exports = { skipLine, _skipLineStats: () => ({ size: skipLines.size, dropped: skipLinesDropped }),
  _resetSkipLinesForTest: () => { skipLines.clear(); skipLinesDropped = 0; skipFullNoticeAt = -Infinity; }, JOB_PREFIX, MAX_SYSTEMS, DEFAULT_GIVE_UP_MINUTES, DEFAULT_PICKUPS_PER_FACTION,
  isEscortedJobID, isEscortedRoute, factionAllowed, systemsAllowed, lowsecSystem, giveUpMinutes, pickupsPerFaction,
  census, deliveredPrice, withinPriceLimit, priceLimitFactor, cooloffHours, noteLoss, coolingOff, MAX_LOSS_ROWS,
  HOME_PREFIX, routeKind, routeAllowed, pirateDailyPercent, pirateBudget, DAY_MS };
