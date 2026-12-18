"use strict";

// Ordinary stock production pulls its own inputs.
//
// A Manufacturer station makes an ordinary product when its shelf is short and
// the inputs are already ON that station. Replacement demand has always raised
// `production_input` rows so that freight, refining and mining bring the inputs;
// ordinary stock production had nothing, so factories only ran after an uncovered
// loss. This is the same request for the ordinary case.
//
// WHAT IT DOES. Given the products each worker station would make next if only its
// inputs were there (industry.collectStockInputNeeds: same gates as the scheduler,
// at most K per station, worker stations only), it turns each missing input into
// one `production_input` row of class "stock" aimed at that station, and stamps it
// with the blocker vocabulary demand coverage already uses.
//
// WHAT IT NEVER DOES. It creates no stock and moves none. The rows are read by the
// consumers that exist: the faction freight planner (which hauls finite pool stock
// between authorized stations and nets cargo already in flight), demand-driven ore
// reprocessing (which nets minerals already promised) and mining-demand escalation
// (which waits for a blockage to age). A row with no finite source anywhere in the
// faction's pool stays `blocked_inputs / PRODUCTION_INPUT_STOCK_EXHAUSTED`, visibly.
//
// THE RANK. Stock rows sit below replacement in every consumer: freight orders
// them after, refining and mining serve replacement shortfalls first, and they do
// not enter the industry scheduler's reservation of inputs for priority output.
//
// IDEMPOTENCE. Nothing here is a persisted request. The rows are a pure function of
// the state, the stock and the worker index, with IDs derived from station, product
// and input, so a restart recomputes exactly the rows it had and cannot duplicate
// them. The only persisted piece is the small `stockInputWatch` (first-seen and
// blocked-since stamps for at most the per-pulse row cap), which is what gives a
// blockage an age.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const planning = require(path.join(__dirname, "./livingFactionPlanning"));
const lendableStock = require(path.join(__dirname, "./livingLendableStock"));
const refineEarmarks = require(path.join(__dirname, "./livingRefineEarmarks"));
const { normalizeWatch } = require(path.join(__dirname, "./livingStockInputWatch"));

const ACTIVE_FREIGHT = new Set(["reserving", "in_transit", "delivery_pending"]);
const STOCK_CLASS = "stock";
const BLOCKED = "blocked_inputs";
const AWAITING = "awaiting_inputs";
const BLOCKED_REASON = "PRODUCTION_INPUT_STOCK_EXHAUSTED";
const AWAITING_REASON = "AWAITING_PRODUCTION_INPUT_FREIGHT";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function rowID(stationID, productTypeID, materialTypeID) {
  return `stock:${Number(stationID)}:${Number(productTypeID)}:${Number(materialTypeID)}`;
}

// Cargo already on its way, as destinationStation:type -> units. One pass over the
// freight jobs, the same set the faction freight planner nets against.
function listInboundUnits(economyState) {
  const inbound = new Map();
  for (const job of Object.values(economyState.jobs || {})) {
    if (!job || !job.factionLogistics || !ACTIVE_FREIGHT.has(job.status)) continue;
    const key = `${Number(job.destinationStationID)}:${Number(job.typeID)}`;
    inbound.set(key, (inbound.get(key) || 0) + toPositiveInt(job.quantity, 0));
  }
  return inbound;
}

/**
 * @param {object} economyState
 * @param {object} dependencies
 *   needs        products short of inputs, from industry.collectStockInputNeeds
 *   stations     the faction industry planning view (regional availability is read over it)
 *   stockMap, getStockRow
 *   maxRows      per-pulse cap on rows
 *   keepTarget   a station's reserve floor for a type (0 = every unit lendable)
 *   openRequests lendableStock.createOpenRequestIndex rows: what each station's own requests protect
 */
function buildPlan(economyState, dependencies = {}, nowMs = simNow()) {
  const maxRows = Math.max(0, toPositiveInt(dependencies.maxRows, 0));
  const needs = Array.isArray(dependencies.needs) ? dependencies.needs : [];
  const stations = Array.isArray(dependencies.stations) ? dependencies.stations : [];
  const getStockRow = dependencies.getStockRow;
  const stockMap = dependencies.stockMap;
  const reader = typeof getStockRow === "function"
    ? (getStockRow.planningSnapshot?.() || getStockRow)
    : null;
  const inbound = listInboundUnits(economyState);
  const plan = {
    rows: [],
    factoryBatches: dependencies.factoryBatches || needs,
    inboundUnits: inbound,
    byStatus: {},
    blockedShortfalls: [],
    mineralShortfallsByScope: new Map(),
    stats: { needs: needs.length, rows: 0, regionalReads: 0, productsSkippedForCap: 0 },
  };
  if (maxRows <= 0 || needs.length <= 0 || !reader) {
    economyState.stockInputWatch = {};
    return plan;
  }
  const previousWatch = normalizeWatch(economyState.stockInputWatch);
  const nextWatch = {};
  const regionalCache = new Map();
  // What the faction's pool could actually lend, per scope and type: each station's
  // stock above the reserve it keeps for itself (`keepTarget`), counted once per
  // inventory address. The rule and the counting live in livingLendableStock, shared
  // with replacement production's coverage audit. Without a keepTarget every unit
  // counts (the old, coverage-style count).
  const hasKeepTarget = typeof dependencies.keepTarget === "function";
  const keepTarget = hasKeepTarget ? dependencies.keepTarget : () => 0;
  // A station also holds back what its OWN open requests need (replacement rows from
  // the caller plus this pulse's stock needs), exactly as faction freight does.
  const ownRequests = new Map(dependencies.openRequests instanceof Map ? dependencies.openRequests : []);
  for (const need of needs) {
    for (const input of need.inputs.filter((entry) => entry.availableForCandidate < entry.quantity)) {
      const key = `${Number(need.station.stationID)}:${Number(input.typeID)}`;
      ownRequests.set(key, (ownRequests.get(key) || 0) + toPositiveInt(input.quantity, 0));
    }
  }
  // Keep every material of the selected next batches, including inputs already
  // here. Missing-input rows alone cannot protect a ready or partial local bill.
  require("../../../_secondary/factoryBatchProtection").createFactoryBatchProtection({
    employerOf: require("./factionProductionOwners").getEmployer,
  }).addToRequests(ownRequests, plan.factoryBatches, [
    ...(dependencies.requestRows || []),
    ...needs.flatMap(need => need.inputs.filter(input => input.availableForCandidate < input.quantity).map(input => ({
      corporationID: need.station.corporationID, stationID: need.station.stationID,
      outputTypeID: need.good.typeID, typeID: input.typeID, remainingQuantity: input.quantity,
      demandKind: "production_input", demandClass: STOCK_CLASS,
    }))),
  ]);
  const lendable = (scope, typeID) => {
    const key = `${scope}:${typeID}`;
    if (regionalCache.has(key)) return regionalCache.get(key);
    const pool = lendableStock.createPool();
    const counted = new Set();
    for (const station of stations) {
      if (planning.scope(station.corporationID) !== scope) continue;
      const inventoryKey = planning.inventoryKey(station.stationID, station.corporationID, typeID);
      if (counted.has(inventoryKey)) continue;
      counted.add(inventoryKey);
      const held = reader(stockMap, station.stationID, typeID, station.corporationID).quantity;
      lendableStock.addStation(pool, station.stationID, held, keepTarget(station, typeID),
        hasKeepTarget ? lendableStock.protectedByRequests(ownRequests, station.stationID, typeID) : 0);
      plan.stats.regionalReads += 1;
    }
    regionalCache.set(key, pool);
    return pool;
  };

  // Build every candidate product's rows first (no side effects), so the budget
  // can be shared on what each one is: a request some station can lend to is
  // SERVABLE; one no station in the faction can lend to is BLOCKED (kept visible
  // and still feeds refining and mining escalation, but it must not hold a slot
  // a servable request could use).
  const built = [];
  for (const need of needs) {
    const shortInputs = need.inputs.filter((input) => input.availableForCandidate < input.quantity);
    if (shortInputs.length <= 0) continue;
    const station = need.station;
    const stationID = Number(station.stationID);
    const corporationID = toPositiveInt(station.corporationID, 0);
    const scope = planning.scope(corporationID);
    const rows = shortInputs.map((input) => {
      const id = rowID(stationID, need.good.typeID, input.typeID);
      const missing = Math.max(0, input.quantity - input.availableForCandidate);
      const inFlight = toPositiveInt(inbound.get(`${stationID}:${Number(input.typeID)}`), 0);
      const pool = lendable(scope, input.typeID);
      // Units refining produced for this very request count too, even on a dock
      // whose reserve holds them back (livingRefineEarmarks).
      const routable = lendableStock.routableTo(pool, stationID, refineEarmarks.forDestination(economyState, stationID, input.typeID));
      const stillNeeded = Math.max(0, missing - inFlight);
      const blocked = stillNeeded > 0 && routable < stillNeeded;
      // Keep the clock even when this product does not fit this pulse's row
      // budget. The next full candidate evaluation removes resolved/absent rows.
      const previous = previousWatch[id] || {};
      nextWatch[id] = { firstSeenAtMs: previous.firstSeenAtMs || nowMs,
        blockedSinceMs: blocked ? previous.blockedSinceMs || nowMs : 0 };
      return { id, input, missing, inFlight, pool, routable, stillNeeded, blocked };
    });
    built.push({ need, stationID, corporationID, scope, rows, blocked: rows.every((row) => row.blocked) });
  }
  // Fair budget. Each class (servable, blocked) has `maxRows`; within a class the
  // stations take turns, one product each per round, starting after the station
  // served last (a persisted cursor), so no station is favoured by its ID and every
  // station is reached within ceil(stations / slots) pulses. Bounded: one sort and
  // one pass over the candidate products.
  const cursor = economyState.stockInputCursor && typeof economyState.stockInputCursor === "object"
    ? economyState.stockInputCursor : {};
  const nextCursor = {};
  const accepted = [];
  for (const klass of ["servable", "blocked"]) {
    const wantBlocked = klass === "blocked";
    const byStation = new Map();
    for (const item of built.filter((entry) => entry.blocked === wantBlocked)) {
      if (!byStation.has(item.stationID)) byStation.set(item.stationID, []);
      byStation.get(item.stationID).push(item);
    }
    for (const list of byStation.values()) {
      list.sort((left, right) => right.need.score - left.need.score || Number(left.need.good.typeID) - Number(right.need.good.typeID));
    }
    const ids = [...byStation.keys()].sort((left, right) => left - right);
    const after = toPositiveInt(cursor[klass], 0);
    const start = ids.findIndex((id) => id > after);
    const order = start <= 0 ? ids : [...ids.slice(start), ...ids.slice(0, start)];
    let used = 0, last = after, progressed = true, firstSkipped = 0;
    for (let round = 0; progressed; round += 1) {
      progressed = false;
      for (const stationID of order) {
        const item = byStation.get(stationID)[round];
        if (!item) continue;
        progressed = true;
        if (used + item.rows.length > maxRows) {
          plan.stats.productsSkippedForCap += 1;
          // A product wider than the whole budget can never be served, so it must
          // not hold the cursor; one that merely did not fit this pulse goes first next.
          if (!firstSkipped && item.rows.length <= maxRows) firstSkipped = stationID;
          continue;
        }
        used += item.rows.length;
        last = stationID;
        accepted.push(item);
      }
    }
    // The cursor is where the next pulse starts AFTER. Left on the last station
    // served, a station skipped for not fitting the remaining rows was passed over
    // for good (maxRows 3, stations needing 2, 2 and 1 rows: the middle one starved).
    // Stopping just before the first skipped station makes it the first served next.
    nextCursor[klass] = firstSkipped
      ? ids.filter((id) => id < firstSkipped).pop() || 0
      : last;
  }
  economyState.stockInputCursor = nextCursor;
  accepted.sort((left, right) => (
    right.need.score - left.need.score ||
    left.stationID - right.stationID ||
    Number(left.need.good.typeID) - Number(right.need.good.typeID)
  ));
  for (const { need, stationID, corporationID, scope, rows } of accepted) {
    const station = need.station;
    for (const { id, input, missing, inFlight, pool, routable, stillNeeded, blocked } of rows) {
      const regional = pool.heldTotal;
      const entry = nextWatch[id];
      const status = blocked ? BLOCKED : AWAITING;
      plan.byStatus[status] = (plan.byStatus[status] || 0) + 1;
      plan.rows.push({
        demandID: id,
        parentDemandID: `stock:${stationID}:${Number(need.good.typeID)}`,
        corporationID,
        stationID,
        systemID: toPositiveInt(station.systemID, 0),
        typeID: Number(input.typeID),
        // The full requirement of one line, like every production_input row: the
        // freight planner nets what is already at the station and what is inbound.
        remainingQuantity: input.quantity,
        missingQuantity: missing,
        inboundQuantity: inFlight,
        routableQuantity: routable,
        regionalAvailableQuantity: regional,
        demandKind: "production_input",
        demandClass: STOCK_CLASS,
        outputTypeID: Number(need.good.typeID),
        outputRequirementKind: STOCK_CLASS,
        demandCreatedAtMs: entry.firstSeenAtMs,
        supplyStatus: status,
        blockingReason: blocked ? BLOCKED_REASON : AWAITING_REASON,
        blockedInputsSinceMs: entry.blockedSinceMs,
      });
      if (blocked) {
        const good = catalog.getGood(input.typeID);
        const shortfall = Math.max(0, stillNeeded - routable);
        if (shortfall > 0 && good && (catalog.isMineralGood(good) || good.category === "moon_material")) {
          plan.blockedShortfalls.push({
            stationID,
            mineralTypeID: Number(input.typeID),
            mineralTypeName: String(good.name || input.typeID),
            shortfall,
            blockedSinceMs: entry.blockedSinceMs,
          });
          if (!plan.mineralShortfallsByScope.has(scope)) plan.mineralShortfallsByScope.set(scope, new Map());
          const byType = plan.mineralShortfallsByScope.get(scope);
          byType.set(Number(input.typeID), (byType.get(Number(input.typeID)) || 0) + shortfall);
          // Which factory station asked, so refining can earmark its output for it.
          byType.stationShortfalls = byType.stationShortfalls || new Map();
          if (!byType.stationShortfalls.has(Number(input.typeID))) byType.stationShortfalls.set(Number(input.typeID), new Map());
          const perStation = byType.stationShortfalls.get(Number(input.typeID));
          perStation.set(stationID, (perStation.get(stationID) || 0) + shortfall);
        }
      }
    }
  }
  plan.stats.rows = plan.rows.length;
  economyState.stockInputWatch = nextWatch;
  return plan;
}

function summarize(plan) {
  if (!plan) return { rows: 0, byStatus: {}, blockedMinerals: 0 };
  return { rows: plan.rows.length, byStatus: { ...plan.byStatus }, blockedMinerals: plan.blockedShortfalls.length, ...plan.stats };
}

module.exports = {
  ACTIVE_FREIGHT,
  AWAITING,
  BLOCKED,
  BLOCKED_REASON,
  AWAITING_REASON,
  STOCK_CLASS,
  buildPlan,
  normalizeWatch,
  rowID,
  summarize,
};
