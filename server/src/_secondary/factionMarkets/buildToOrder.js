"use strict";

// b26 L6a (D16): factions build to order. A player buy order for a T1 item at a faction FACTORY station, priced
// at least the margin above what the faction's inputs for it are worth, may get a build job in a spare factory
// slot; when the job is done the built units are sold into that bid through the station exchange's existing
// sellToBid (proceeds once). Behind livingEconomyBuildToOrderEnabled, default off.
// Design + review: internal-docs/reviewers/market/DESIGN-b26-L6a-build-to-order-20261117.md (section 7 = must-fix).
//
// This module owns the order records only. It never reads the market book: bids come from the server's own buy
// escrow records (one in-memory list per scan), and the daemon fill inside sellToBid stays the authority on price
// and volume. The industry planner (livingEconomyIndustry) builds and installs the job; the stage 21-industry calls
// settle() after it.
//
// State: runtimeState.factionMarkets.buildToOrder (economy meta row) =
//   { scanAtMs, days: { [factionID]: { day, accepted } }, orders: { [bidOrderID]: record } }
// The test hook's once-per-world flag is the sibling key factionMarkets.buildToOrderTestBidPlaced, so a switch
// OFF (which drops buildToOrder) followed by ON in one staged run does not place a second test order.
// record = { orderID, factionID, corporationID, stationID, typeID, price, unitCostISK, units, jobID, status,
//            tradeID?, filledUnits?, reason?, createdAtMs, closedAtMs? }; status building -> filling -> filled|lapsed.
//
// Cost: OFF = nothing (the caller reads the flag). ON: one escrow list per SCAN_MS when a faction has room and a
// slot is free; at most MAX_BIDS candidates; settle walks only the open records (<= daily limit x factions) and
// builds the exchange's buildOrderID index only when a record is due to fill.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const DAY_MS = 86_400_000;
const SCAN_MS = 600_000;            // one bid scan per 10 sim minutes [A]
const MAX_BIDS = 8;                 // customer candidates per scan [A]
const BACKOFF_MS = 3_600_000;       // a refused bid waits 1 sim hour (process memory) [A]
const BACKOFF_CAP = 1024;
const JOB_GRACE_MS = 6 * 3_600_000; // a job not done 6 h after its end time is given up [A]
const MAX_AGE_MS = 2 * DAY_MS;      // hard age limit of an open record [A]
const MAX_FILLS = 4;                // sellToBid calls per pass (advisory B)
const CLOSED_KEEP_MS = DAY_MS;      // filled/lapsed rows stay listed for a day
const DEFAULT_DAILY_LIMIT = 3;
const DEFAULT_MARGIN_PERCENT = 15;
const OPEN = new Set(["building", "filling"]);

const backoff = new Map(); // bid orderID -> until (sim ms)
// #595 (b29): bids the scan ignores for a static reason (station is not a faction factory base, or the type is not
// built there) used to vanish without a line - run8's test bid at Jita 4-4 did. One line per bid per process, and
// at most IGNORED_LOG_CAP such lines per process (then one "not logged" line): ordinary player bids at trade hubs
// are ignored on every scan, so the log stays bounded in a played world.
const IGNORED_LOG_CAP = 64;
const ignored = new Set();

const toInt = value => { const n = Math.trunc(Number(value) || 0); return n > 0 ? n : 0; };
const cents = value => Math.round(Number(value) * 100) / 100;

function stateOf(root) {
  const markets = root.factionMarkets ||= {};
  const state = markets.buildToOrder ||= {};
  state.days ||= {};
  state.orders ||= {};
  state.scanAtMs = Number(state.scanAtMs) || 0;
  return state;
}

// Switch OFF: drop the state once (like L1's keys), so a later ON starts clean. True when something was deleted.
function drop(root) {
  backoff.clear();
  if (!root?.factionMarkets?.buildToOrder) return false;
  delete root.factionMarkets.buildToOrder;
  return true;
}

function dailyLimitOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 20 ? n : DEFAULT_DAILY_LIMIT;
}
function marginOf(percent) {
  const n = Number(percent);
  return 1 + (Number.isFinite(n) && n >= 0 && n <= 200 ? n : DEFAULT_MARGIN_PERCENT) / 100;
}

function createBuildToOrder({ root, nowMs, dailyLimit = DEFAULT_DAILY_LIMIT, marginPercent = DEFAULT_MARGIN_PERCENT,
  factionIDs = [], employerOf = () => null, stationOf = () => null, eligible = () => false,
  listBids = () => [], getBid = () => null, markDirty = () => {}, log = () => {} }) {
  const state = stateOf(root);
  const limit = dailyLimitOf(dailyLimit);
  const margin = marginOf(marginPercent);
  const day = Math.floor(nowMs / DAY_MS);
  const accepted = factionID => (state.days[factionID]?.day === day ? toInt(state.days[factionID].accepted) : 0);
  const open = factionID => Object.values(state.orders)
    .filter(record => record.factionID === factionID && OPEN.has(record.status)).length;
  const room = factionID => Math.max(0, Math.min(limit - accepted(factionID), limit - open(factionID)));

  function noteIgnored(orderID, bid, reason) {
    if (ignored.has(orderID) || ignored.size > IGNORED_LOG_CAP) return;
    ignored.add(orderID);
    if (ignored.size > IGNORED_LOG_CAP) {
      log(`[BuildToOrder] ignored: more than ${IGNORED_LOG_CAP} bids skipped; further ones are not logged until restart`);
      return;
    }
    log(`[BuildToOrder] ignored bid=${orderID} station=${toInt(bid.stationId)} type=${toInt(bid.typeId)} reason=${reason}`);
  }

  // The customer requirements for this pulse's industry plan, or [] (no scan due, no faction with room).
  function intake() {
    if (limit <= 0) return [];
    if (state.scanAtMs && nowMs >= state.scanAtMs && nowMs - state.scanAtMs < SCAN_MS) return [];
    const rooms = new Map(factionIDs.map(factionID => [factionID, room(factionID)]));
    // Advisory A: no faction under its cap -> not even the escrow list is read.
    if (![...rooms.values()].some(count => count > 0)) return [];
    state.scanAtMs = nowMs;
    markDirty();
    if (backoff.size > BACKOFF_CAP) backoff.clear();
    const rows = [];
    for (const bid of listBids() || []) {
      if (!bid || String(bid.escrowType || "").toLowerCase() !== "buy") continue;
      const orderID = String(bid.orderId || "").trim(), units = toInt(bid.remainingQuantity), price = cents(bid.price);
      if (!orderID || !units || !(price > 0) || state.orders[orderID]) continue;
      if ((backoff.get(orderID) || 0) > nowMs) continue;
      const station = stationOf(toInt(bid.stationId));
      const factionID = station && employerOf(station.corporationID)?.factionID;
      if (!factionID) { noteIgnored(orderID, bid, "station is not a faction factory base"); continue; }
      if (!(rooms.get(factionID) > 0)) continue;
      // A faction's own corporation never buys from itself.
      if (employerOf(toInt(bid.walletOwnerId))?.factionID || employerOf(toInt(bid.ownerId))?.factionID) continue;
      // Must-fix 4: the static filters come BEFORE the top-N cut.
      if (!eligible(station, toInt(bid.typeId))) { noteIgnored(orderID, bid, "type is not built at this base"); continue; }
      rows.push({ orderID, factionID, corporationID: station.corporationID, stationID: toInt(bid.stationId),
        typeID: toInt(bid.typeId), units, price });
    }
    rows.sort((a, b) => b.price - a.price || (a.orderID < b.orderID ? -1 : a.orderID > b.orderID ? 1 : 0));
    const picked = [];
    for (const row of rows) {
      if (picked.length >= MAX_BIDS) break;
      if (!(rooms.get(row.factionID) > 0)) continue;
      rooms.set(row.factionID, rooms.get(row.factionID) - 1);
      picked.push(row);
    }
    return picked;
  }

  // Input value per built unit (the job's own unitValue, before material efficiency: conservative).
  function unitCost(candidate) {
    const output = toInt(candidate?.outputQuantity);
    if (!output) return Infinity;
    return (candidate.inputs || []).reduce((sum, input) => sum + Number(input.valueISK || 0), 0) / output;
  }
  const pays = (price, cost) => Number.isFinite(cost) && cents(price) >= cost * margin;

  // b28 (diag): `why` = { requirement, reason, unitCost? } logs one line per refusal; the 1 h backoff bounds it.
  function refuse(orderID, why = null) {
    if (orderID) backoff.set(String(orderID), nowMs + BACKOFF_MS);
    if (!orderID || !why?.reason) return;
    const row = why.requirement || {};
    const cost = Number.isFinite(Number(why.unitCost)) ? ` unit_cost=${Math.round(Number(why.unitCost) * 100) / 100} margin=${margin}` : "";
    log(`[BuildToOrder] refused order=${orderID} faction=${row.factionID || 0} station=${row.stationID || 0} ` +
      `type=${row.typeID || 0} reason=${why.reason} price=${row.price ?? "?"}${cost}`);
  }

  // The planner installed a customer job: open the record and count it against the faction's day.
  function accept(requirement, candidate, job) {
    const units = Math.min(toInt(job.productQuantity), toInt(requirement.units));
    if (!units || state.orders[requirement.orderID]) return null;
    const record = { orderID: requirement.orderID, factionID: requirement.factionID,
      corporationID: toInt(job.corporationID) || requirement.corporationID, stationID: requirement.stationID,
      typeID: requirement.typeID, price: requirement.price, unitCostISK: Math.round(unitCost(candidate) * 100) / 100,
      units, jobID: String(job.jobID), status: "building", createdAtMs: nowMs };
    state.orders[record.orderID] = record;
    const row = state.days[record.factionID];
    state.days[record.factionID] = { day, accepted: (row?.day === day ? toInt(row.accepted) : 0) + 1 };
    backoff.delete(record.orderID);
    markDirty();
    return record;
  }

  function close(record, status, reason) {
    record.status = status;
    if (reason) record.reason = reason;
    record.closedAtMs = nowMs;
    markDirty();
  }

  // Every open record moves towards a terminal state; a completed job's units are sold into the bid ONCE.
  async function settle({ exchange, getJob = () => null, tradeRow = () => null, available = () => 0,
    checkpoint = null, maxFills = MAX_FILLS } = {}) {
    let fills = 0, byBuildOrder = null;
    const adopt = orderID => {
      if (!byBuildOrder) {
        byBuildOrder = new Map();
        for (const row of exchange?.list?.() || []) {
          if (row?.kind === "bidfill" && row.buildOrderID) byBuildOrder.set(String(row.buildOrderID), row);
        }
      }
      return byBuildOrder.get(orderID) || null;
    };
    const result = { filled: 0, lapsed: 0, waiting: 0, pruned: 0 };
    for (const record of Object.values(state.orders).sort((a, b) => a.createdAtMs - b.createdAtMs)) {
      if (!OPEN.has(record.status)) {
        if (nowMs - Number(record.closedAtMs || 0) > CLOSED_KEEP_MS) { delete state.orders[record.orderID]; result.pruned++; markDirty(); }
        continue;
      }
      const job = getJob(record.jobID);
      const done = job?.status === "completed";
      // A row already written for this record (by id, or adopted after a lost meta save) is the only fill there is.
      let row = record.tradeID ? tradeRow(record.tradeID) : done || record.status === "filling" ? adopt(record.orderID) : null;
      if (row && !record.tradeID) { record.tradeID = row.tradeID; record.status = "filling"; markDirty(); }
      if (record.tradeID) {
        row ||= adopt(record.orderID);
        if (row?.status === "filled") { record.filledUnits = toInt(row.quantity); close(record, "filled"); result.filled++; continue; }
        if (!row || row.status === "rejected" || row.closedAtMs) {
          close(record, "lapsed", row ? row.reason || "TRADE_REJECTED" : "TRADE_ROW_MISSING"); result.lapsed++; continue;
        }
        if (nowMs - record.createdAtMs > MAX_AGE_MS) { close(record, "lapsed", "AGE_LIMIT"); result.lapsed++; continue; }
        result.waiting++; continue; // reserving/placing: the exchange's recover() finishes it
      }
      if (nowMs - record.createdAtMs > MAX_AGE_MS) { close(record, "lapsed", "AGE_LIMIT"); result.lapsed++; continue; }
      if (!job) { close(record, "lapsed", "JOB_MISSING"); result.lapsed++; continue; }
      if (["failed", "cancelled"].includes(String(job.status))) { close(record, "lapsed", "JOB_FAILED"); result.lapsed++; continue; }
      if (!done) {
        if (Number(job.endsAtMs) > 0 && nowMs > Number(job.endsAtMs) + JOB_GRACE_MS) {
          close(record, "lapsed", "JOB_OVERDUE"); result.lapsed++;
        } else result.waiting++;
        continue;
      }
      if (fills >= maxFills) { result.waiting++; continue; }
      // Must-fix 1: the bid's CURRENT price, still above cost x margin.
      const bid = getBid(record.orderID);
      const left = toInt(bid?.remainingQuantity), price = cents(bid?.price);
      if (!bid || String(bid.escrowType || "").toLowerCase() !== "buy" || !left) { close(record, "lapsed", "BID_GONE"); result.lapsed++; continue; }
      if (!pays(price, Number(record.unitCostISK))) { close(record, "lapsed", "BELOW_COST"); result.lapsed++; continue; }
      const have = toInt(available(record.factionID, record.typeID, record.stationID));
      const quantity = Math.min(record.units, left, have);
      if (!quantity) { close(record, "lapsed", "NO_UNITS"); result.lapsed++; continue; }
      fills++;
      if (checkpoint) await checkpoint();
      try {
        const filled = await exchange.sellToBid({ corporationID: record.corporationID, stationID: record.stationID,
          typeID: record.typeID, quantity, price, orderID: record.orderID, protectedQuantity: have - quantity,
          buildOrderID: record.orderID }, created => {
          if (created?.tradeID) { record.tradeID = created.tradeID; record.status = "filling"; markDirty(); }
        });
        if (filled?.status === "filled") { record.filledUnits = toInt(filled.quantity); close(record, "filled"); result.filled++; }
        else if (filled?.status === "rejected") { close(record, "lapsed", filled.reason || "TRADE_REJECTED"); result.lapsed++; }
        else result.waiting++;
      } catch (error) {
        // A row exists: it is recover()'s now, never a second sellToBid. No row: nothing happened.
        if (record.tradeID) result.waiting++;
        else { close(record, "lapsed", String(error?.message || "FILL_FAILED")); result.lapsed++; }
      }
    }
    return result;
  }

  return { intake, accept, refuse, settle, unitCost, pays, room, state, margin, limit };
}

// Monitor rows (read-only): open records and those closed in the last day, newest first.
function listRecords(root, nowMs) {
  const orders = root?.factionMarkets?.buildToOrder?.orders || {};
  return Object.values(orders)
    .filter(record => OPEN.has(record.status) || nowMs - Number(record.closedAtMs || 0) <= CLOSED_KEEP_MS)
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

// L6-1 test hook (must-fix 6). EVEJS_TEST_BUILD_TO_ORDER_BID=<characterID>:<stationID>:<typeID>:<quantity>:<price>
// places ONE real player buy order (daemon order source "player" + escrow) through the stock buy path, once per
// world. Honoured only in a source checkout (testOnlyEnv); unset = nothing. Read once per process.
// #595 (b29): <stationID> may be "auto" (stationID 0 in the spec): the hook then picks the lowest-ID Caldari factory
// base that has a worker and builds the type (resolveTestBidStation), because faction bases differ per world and
// run8's fixed Jita 4-4 bid was never a candidate.
const TEST_BID_AUTO_FACTION_ID = 500001;
const TEST_BID_AUTO_MAX_WAITS = 30; // pulses to wait for such a base (workforce seeding) before giving up
let testBidSpec;
function readTestBid(options = {}) {
  if (testBidSpec !== undefined && !options.env) return testBidSpec;
  const spec = readTestOnlyEnv("EVEJS_TEST_BUILD_TO_ORDER_BID", { ...options,
    describe: "<characterID>:<stationID|auto>:<typeID>:<quantity>:<price>",
    parse: raw => {
      const tokens = raw.split(":").map(token => token.trim());
      const auto = tokens[1]?.toLowerCase() === "auto";
      const parts = tokens.map((token, index) => (index === 1 && auto ? 0 : Number(token)));
      if (parts.length !== 5 || parts.slice(0, 4).some((n, index) => !Number.isInteger(n) || (n <= 0 && !(index === 1 && auto))) ||
          !(parts[4] > 0)) return undefined;
      const [characterID, stationID, typeID, quantity, price] = parts;
      return { characterID, stationID, typeID, quantity, price };
    } });
  if (!options.env) testBidSpec = spec;
  return spec;
}

// The docked character session the stock buy path reads (buildCharacterMarketContext, the remote-placement range
// check, the open-order limit), built the way the market tests build one: no socket, no client, no route.
function testBidSession(spec, { station = {}, character = {} } = {}) {
  const systemID = Number(station.solarSystemID) || 0;
  return { charid: spec.characterID, characterID: spec.characterID, corpid: Number(character.corporationID) || 0,
    stationid: spec.stationID, stationID: spec.stationID, locationid: spec.stationID,
    solarsystemid: systemID, solarsystemid2: systemID, constellationid: Number(station.constellationID) || 0,
    regionid: Number(station.regionID) || 0, sendNotification() {} };
}

// #595: the station an "auto" spec resolves to - the lowest stationID among the faction's (non-pirate) bases whose
// corporation has a worker there and may build the type there (the same filters the scan and the planner apply).
// 0 = none yet. An explicit stationID is returned as it is.
function resolveTestBidStation(spec, { stations = [], employerOf = () => null, hasWorker = () => false,
  eligible = () => false, factionID = TEST_BID_AUTO_FACTION_ID } = {}) {
  if (toInt(spec?.stationID)) return toInt(spec.stationID);
  let best = 0;
  for (const station of stations || []) {
    const stationID = toInt(station?.stationID), employer = employerOf(station?.corporationID);
    if (!stationID || (best && stationID >= best) || employer?.factionID !== factionID || employer.pirate) continue;
    if (hasWorker(stationID) && eligible(station, toInt(spec.typeID))) best = stationID;
  }
  return best;
}

// `sessionFor(spec)` builds the minimal docked character session the stock buy path reads (station, system,
// region, corporation); it never reaches a client or a route. `resolveStation(spec)` answers an "auto" station.
async function placeTestBid({ root, executeBuy, sessionFor, spec = readTestBid(), resolveStation = null,
  log = () => {}, markDirty = () => {} }) {
  if (!spec || typeof executeBuy !== "function" || typeof sessionFor !== "function") return null;
  const markets = root.factionMarkets ||= {};
  if (markets.buildToOrderTestBidPlaced) return null;
  if (!toInt(spec.stationID)) {
    let stationID = 0;
    try { stationID = toInt(typeof resolveStation === "function" ? await resolveStation(spec) : 0); } catch (_error) { stationID = 0; }
    if (!stationID) {
      const waits = markets.buildToOrderTestBidWaits = toInt(markets.buildToOrderTestBidWaits) + 1;
      markDirty();
      if (waits === 1) log(`[BuildToOrder] TEST ONLY: station=auto waiting for a faction ${TEST_BID_AUTO_FACTION_ID} factory base ` +
        `with a worker that builds type ${spec.typeID}`);
      if (waits < TEST_BID_AUTO_MAX_WAITS) return null;
      markets.buildToOrderTestBidPlaced = true;
      log(`[BuildToOrder] TEST ONLY: station=auto found no such base after ${waits} pulses; no test buy order placed`);
      return null;
    }
    log(`[BuildToOrder] TEST ONLY: station=auto -> ${stationID}`);
    spec = { ...spec, stationID };
  }
  markets.buildToOrderTestBidPlaced = true; // once per world, also when the attempt fails (no retry storm)
  markDirty();
  try {
    const session = sessionFor(spec);
    const result = await executeBuy({ session, characterID: spec.characterID, stationID: spec.stationID,
      regionID: Number(session.regionid) || 0, typeID: spec.typeID, maxPrice: spec.price,
      requestedQuantity: spec.quantity, orderRange: -1, minVolume: 1, durationDays: 30 });
    log(`[BuildToOrder] TEST ONLY: placed a player buy order ${JSON.stringify(spec)} bought=${Number(result?.boughtQuantity) || 0} ` +
      `remaining=${result?.remainingQuantity ?? "?"} standing_order=${result?.createdOrder?.order_id ?? "none"}`);
    return result;
  } catch (error) {
    log(`[BuildToOrder] TEST ONLY: test buy order refused: ${error.message}`);
    return null;
  }
}

module.exports = { createBuildToOrder, drop, listRecords, readTestBid, placeTestBid, resolveTestBidStation, testBidSession,
  dailyLimitOf, marginOf, TEST_BID_AUTO_FACTION_ID, TEST_BID_AUTO_MAX_WAITS, DAY_MS, SCAN_MS, MAX_BIDS, BACKOFF_MS, JOB_GRACE_MS, MAX_AGE_MS, MAX_FILLS, DEFAULT_DAILY_LIMIT,
  DEFAULT_MARGIN_PERCENT, _resetForTest: () => { backoff.clear(); ignored.clear(); testBidSpec = undefined; } };
