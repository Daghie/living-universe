"use strict";

const { randomUUID } = require("node:crypto");
const { cloneValue } = require("../../../common/clone");
const { simNow } = require("./livingSimClock");
// #255 Phase 1 bookkeeping only: each cash change is noted before it happens.
const treasury = require("../../../_secondary/factionMarkets/treasury");
const costBasis = require("../../../_secondary/factionMarkets/costBasis");
const starterVendor = require("../../../_secondary/factionMarkets/starterVendor");
const locks = new WeakMap();
// #255 Phase 0: sell rows by daemon order ID, built once per trade collection
// and kept current by placement, so a fill lookup does not walk trade history.
const orderIndexes = new WeakMap();
// Only an active regional review subscribes; disposal releases its derived index.
// Key by the authoritative collection so separate exchange instances share changes.
const purchaseObservers = new WeakMap();
// b30: a refused trade names itself in the log once (its reason was only on the trade row). At most
// REJECT_LOG_LINES_PER_MIN lines a minute per world (keyed by state, so rebuilt exchanges share it); the rest are
// counted, and the next minute's first refusal first writes how many lines were dropped.
const REJECT_LOG_LINES_PER_MIN = 20;
const REJECT_LOG_WINDOW_MS = 60_000;
const rejectLogWindows = new WeakMap();
function notifyPurchase(rows, trade, status = trade.status) {
  if (trade.kind !== "buy") return;
  for (const listener of purchaseObservers.get(rows) || []) listener(trade, status);
}
function forgetStationOrder(state, trade) {
  notifyPurchase(state.stationTrades, trade, "pruned");
  return orderIndexes.get(state.stationTrades)?.delete(String(trade.orderID)) || false;
}
const ORDER_DURATION_DAYS = 30;
// An older daemon never sweeps faction orders; cancel one this long past due.
const EXPIRY_FALLBACK_MS = 6 * 3_600_000;
// b24 B2: economy-clock lifetimes (a TEST-ONLY short duration in a checkout shortens them; see orderDuration.js).
const orderDuration = require("../../../_secondary/factionMarkets/orderDuration");
const cents = value => {
  const result = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(result) || result < 0) throw Error("TRADING_MONEY_INVALID");
  return result;
};
const positive = value => {
  if (!Number.isSafeInteger(value) || value <= 0) throw Error("TRADING_QUANTITY_INVALID");
  return value;
};

// The caller supplies production custody and market adapters. Every external
// effect follows a durable intent and uses that intent's stable identity.
function createStationExchange({ state, checkpoint, accountFor, pool, market, reportFailure,
  purchase, bidSale = async () => { throw Error("TRADING_SOURCE_UNSUPPORTED"); }, canUseStation,
  // MARKETS LANE D: a sell point is a listing address for the faction's own surplus hauling (sell-only; buys and
  // procurement still ask canUseStation alone). Default: no sell point ever.
  isSellStation = () => false,
  isMainStation = () => true, saleLimit = () => Infinity, saleCosts = () => ({ broker: 0, tax: 0 }), now = simNow,
  orderExpiry = () => false,
  // b27 L6b: the paid-hauler trip fee (factionMarkets/freight.js), only while livingEconomyMarketFreightFeesEnabled is on.
  freightFee = null,
  // b30: where the refused-trade line goes (tests capture it).
  log = line => require("../../../utils/logger").info(line) }) {
  state.stationTrades ||= {};
  const rows = state.stationTrades;
  function orderIndex() {
    let index = orderIndexes.get(rows);
    if (!index) {
      index = new Map();
      for (const row of Object.values(rows)) if (row.kind === "sell" && row.orderID) index.set(row.orderID, row.tradeID);
      orderIndexes.set(rows, index);
    }
    return index;
  }
  const lifetimeMs = row => orderDuration.lifetimeMs(row.durationDays || ORDER_DURATION_DAYS);
  // A test-duration ask is due long before its daemon order: no 6 h wait for a sweep that cannot expire it.
  const fallbackMs = row => row.testDuration ? 0 : EXPIRY_FALLBACK_MS;
  const expiresAtMs = row => row.expiresAtMs || Number(row.createdAtMs || 0) + lifetimeMs(row);
  // b22 C3 3b: units of a datacore sale pile in open asks (reserved, out of `available`), by faction:station:type.
  // Rebuilt only after a row changed (save() bumps the revision), so bill planning reads it in O(1).
  let revision = 0, listedRevision = -1, listedIndex = null;
  if (typeof pool.readExoticSource === "function") {
    require("../../../_secondary/exoticMaterials/datacoreSalePile").registerListed(pool, (factionID, typeID, stationID) => {
      if (listedRevision !== revision || !listedIndex) {
        listedIndex = new Map(); listedRevision = revision;
        for (const trade of Object.values(rows)) {
          if (!["sell", "bidfill"].includes(trade.kind) || !["placing", "open", "cancelling"].includes(trade.status)) continue;
          let faction;
          try { faction = accountFor(trade.corporationID)?.factionID; } catch { faction = undefined; }
          const key = `${Number(faction)}:${Number(trade.stationID)}:${Number(trade.typeID)}`;
          listedIndex.set(key, (listedIndex.get(key) || 0) + Math.max(0, Number(trade.kind === "sell" ? trade.remainingQuantity : trade.quantity) || 0));
        }
      }
      return listedIndex.get(`${Number(factionID)}:${Number(stationID)}:${Number(typeID)}`) || 0;
    });
  }
  // A filled sale lowers the datacore sale pile once per fill key (noteSold dedupes; a replay changes nothing).
  const soldFromPile = (row, quantity, key) => {
    if (row.kind === "sell" || row.kind === "bidfill") {
      require("../../../_secondary/exoticMaterials/datacoreSalePile").noteSold(pool, {
        factionID: account(row).factionID, typeID: row.typeID, stationID: row.stationID, quantity, key });
    }
  };
  const save = row => {
    revision += 1;
    notifyPurchase(rows, row);
    return checkpoint(row.tradeID);
  };
  // The sale is applied in memory and only its checkpoint is owed: tag that pending so the market saga can tell it
  // from a pending thrown earlier (the sale pile write), where save(row) never ran. A replay of the receipt reaches it again.
  const saveSale = row => {
    try { return save(row); } catch (error) {
      if (error && error.pending === true) error.sellerSaveOwed = true;
      throw error;
    }
  };
  const exclusive = operation => {
    const previous = locks.get(state) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    locks.set(state, current);
    return current.finally(() => { if (locks.get(state) === current) locks.delete(state); });
  };
  const account = row => {
    const result = accountFor(row.corporationID);
    if (!result) throw Error("TRADING_ACCOUNT_MISSING");
    return result;
  };
  // b30: log only; a failure here never changes the trade.
  function noteRejected(row) {
    try {
      const at = Number(now());
      let window = rejectLogWindows.get(state);
      if (!window || !(at >= window.startMs && at - window.startMs < REJECT_LOG_WINDOW_MS)) {
        if (window?.suppressed) {
          log(`[StationExchange] rejected-suppressed count=${window.suppressed} window_s=${REJECT_LOG_WINDOW_MS / 1000}`);
        }
        window = { startMs: at, lines: 0, suppressed: 0 };
        rejectLogWindows.set(state, window);
      }
      if (window.lines >= REJECT_LOG_LINES_PER_MIN) { window.suppressed++; return; }
      window.lines++;
      let factionID;
      try { factionID = accountFor(row.corporationID)?.factionID; } catch { factionID = undefined; }
      log(`[StationExchange] rejected trade=${row.tradeID} kind=${row.kind || "unknown"} faction=${factionID ?? "unknown"} ` +
        `station=${row.stationID} type=${row.typeID} quantity=${row.quantity} ` +
        `reason=${String(row.reason || "unknown").replace(/\s+/g, "_")}`);
    } catch { /* the line is diagnostics only */ }
  }
  const details = row => ({ corporationID: row.corporationID, stationID: row.stationID,
    token: row.tradeID, items: [{ typeID: row.typeID, quantity: row.quantity }],
    authority: "station-trading" });
  function validate(input, sell = false) {
    for (const field of ["corporationID", "stationID", "typeID", "quantity"]) positive(input[field]);
    if (cents(input.price) <= 0 || cents(input.price) !== Number(input.price) * 100 &&
        Math.abs(cents(input.price) / 100 - input.price) > 1e-8) throw Error("TRADING_PRICE_INVALID");
    if (!canUseStation(input.corporationID, input.stationID) &&
        !(sell && isSellStation(input.corporationID, input.stationID))) throw Error("TRADING_STATION_FORBIDDEN");
    if (!Number.isSafeInteger(cents(input.price) * input.quantity)) throw Error("TRADING_VALUE_OVERFLOW");
  }
  async function place(row) {
    save(row);
    if (row.status === "reserving") {
      // A durable reservation may precede a lost economy checkpoint. Its stock
      // is already excluded from ready holdings; replay must not subtract twice.
      const custody = pool.getOperation(row.corporationID, row.tradeID);
      if (!custody && row.quantity > saleLimit(row)) throw Error("TRADING_MINERAL_RESERVE_PROTECTED");
      const held = pool.reserve(details(row));
      if (!held.success || held.status !== "reserved") throw Error("TRADING_RESERVATION_FAILED");
      row.status = "placing";
      save(row);
    }
    const response = await market("PlaceOrder", {
      owner_id: row.corporationID, is_corp: true, station_id: row.stationID,
      type_id: row.typeID, price: row.price, quantity: row.quantity,
      bid: false, min_volume: 1, duration_days: row.durationDays || ORDER_DURATION_DAYS, range_value: -1,
      source: "living_station", idempotency_key: row.tradeID,
    });
    if (!/^[1-9][0-9]*$/.test(String(response?.order_id))) throw Error("TRADING_PLACEMENT_RECEIPT_INVALID");
    row.orderID = String(response.order_id);
    if (!row.expiresAtMs && orderDuration.testMinutes()) row.testDuration = true;
    row.expiresAtMs ||= now() + lifetimeMs(row);
    orderIndex().set(row.orderID, row.tradeID);
    // Reconcile an ambiguous placement with its original idempotency key, then
    // cancel immediately if use or permissions changed while custody was held.
    // LANE D: a sell row at a sell point is usable there (sell-only address; buys never are).
    const usable = canUseStation(row.corporationID, row.stationID) ||
      (row.kind === "sell" && isSellStation(row.corporationID, row.stationID));
    row.status = !usable || saleLimit({ ...row, quantity: 0 }) < 0 ? "cancelling" : "open";
    save(row);
    if (row.status === "cancelling") await close(row);
    return row;
  }
  // Owner rule 7 Nov 2026: a faction also sells into a player's standing buy order, through the
  // same daemon fill saga. The goods leave custody under a reservation, the cash arrives only
  // after the daemon commits the fill, and a refusal returns the goods with no cash change.
  const BID_REFUSALS = ["TRADING_PURCHASE_REJECTED", "TRADING_QUOTE_CHANGED", "TRADING_SELLER_BUSY",
    "TRADING_SELF_TRADE", "TRADING_SOURCE_UNSUPPORTED"];
  async function fillBid(row) {
    save(row);
    if (row.status === "reserving") {
      const custody = pool.getOperation(row.corporationID, row.tradeID);
      if (!custody && row.quantity > saleLimit(row)) throw Error("TRADING_MINERAL_RESERVE_PROTECTED");
      const held = pool.reserve(details(row));
      if (!held.success || held.status !== "reserved") throw Error("TRADING_RESERVATION_FAILED");
      row.status = "placing";
      save(row);
    }
    let result;
    try { result = await bidSale(row); }
    catch (error) {
      if (!BID_REFUSALS.includes(error.message)) throw error;
      const released = pool.cancel(details(row));
      if (!released.success) throw Error(released.errorMsg || "TRADING_RELEASE_FAILED");
      row.status = "rejected"; row.reason = error.message; row.closedAtMs = now();
      save(row);
      noteRejected(row);
      return row;
    }
    if (!result || result.quantity !== row.quantity || cents(result.price) !== cents(row.price)) {
      throw Error("TRADING_PURCHASE_CHANGED");
    }
    const funds = account(row), gross = cents(row.price) * row.quantity, atMs = now();
    const tax = cents(saleCosts(row).tax);
    if (tax > gross) throw Error("TRADING_TAX_INVALID");
    const consumed = pool.consume(details(row));
    if (!consumed.success) throw Error(consumed.errorMsg || "TRADING_RELEASE_FAILED");
    soldFromPile(row, row.quantity, `${row.tradeID}:fill`);
    treasury.noteProceeds(funds, gross, atMs);
    treasury.noteSink(funds, "tax", tax, atMs);
    costBasis.recordContribution(funds, { kind: "sale", atMs, stationID: row.stationID, typeID: row.typeID,
      quantity: row.quantity, proceedsCents: gross, taxCents: tax,
      basisCents: costBasis.takeSaleBasis(funds, { stationID: row.stationID, typeID: row.typeID, quantity: row.quantity,
        stockUnits: pool.available(funds.factionID, row.typeID, row.stationID) + row.quantity, nowMs: atMs }) });
    funds.cashISK = (cents(funds.cashISK) + gross - tax) / 100;
    funds.feesISK = (cents(funds.feesISK || 0) + tax) / 100;
    funds.salesISK = (cents(funds.salesISK || 0) + gross) / 100;
    row.status = "filled"; row.settledAtMs = row.closedAtMs = atMs;
    save(row);
    return row;
  }
  async function buy(row) {
    save(row);
    if (row.collection && !row.marketSaga?.factionCompleted) {
      const job = state.jobs?.[row.collection.jobID];
      if (!job || job.stationTradeID !== row.tradeID) throw Error("TRADING_COLLECTION_MISSING");
      if (!row.collection.ready) return row;
    }
    // The adapter must settle the seller's real wallet, tax and inventory before
    // returning. An ambiguous failure retains both the intent and its cash.
    let result, reserveRefused = null;
    try {
      // Book selection can precede a player fill or a hauler's arrival. Re-quote
      // only a new saga: later stock must never invalidate a committed fill.
      if (!row.marketSaga) {
        // b23 C2: any seed offer (seedOffer), not only shop keys, keeps ceil(initial / 4) for players.
        const shopReserve = starterVendor.reserveQuantity(row.stationID, row.typeID);
        if (shopReserve || row.seedOffer) {
          const fresh = await market("GetOrder", { order_id: row.orderID });
          const order = fresh?.row || fresh;
          if (String(fresh?.source || order?.source || "") === "seed") {
            const remaining = Number(order?.vol_remaining);
            const reserve = starterVendor.seedReserve({ source: "seed", station_id: row.stationID,
              type_id: row.typeID, vol_entered: order?.vol_entered });
            const known = shopReserve || Number.isSafeInteger(Number(order?.vol_entered));
            if (!known || !Number.isSafeInteger(remaining) || remaining < row.quantity + reserve) {
              reserveRefused = starterVendor.reserveKind(row.stationID, row.typeID);
              throw Error("TRADING_QUOTE_CHANGED");
            }
          }
        }
      }
      // This check saves a daemon call and guards an older market program. The atomic guard is
      // the daemon's own floor (keep_remaining, plan C b24): a player fill in between is refused there.
      result = await purchase(row);
    }
    catch (error) {
      if (error.seedReserveFloor) reserveRefused = starterVendor.reserveKind(row.stationID, row.typeID);
      if (["TRADING_PURCHASE_REJECTED", "TRADING_QUOTE_CHANGED", "TRADING_SELF_TRADE",
        "TRADING_SELLER_BUSY", "TRADING_SOURCE_UNSUPPORTED"].includes(error.message)) {
        const funds = account(row), cost = cents(row.price) * row.quantity;
        if (cents(funds.escrowISK) < cost) throw Error("TRADING_ESCROW_UNDERFLOW");
        if (reserveRefused) {
          const counters = state.stationTradingBuyingSkips ||= {};
          const skipped = counters[funds.factionID] ||= { shopReserve: 0, seedReserve: 0, buyLimit: 0, busyStationCap: 0 };
          skipped[reserveRefused] = Number(skipped[reserveRefused] || 0) + 1;
        }
        funds.escrowISK = (cents(funds.escrowISK) - cost) / 100;
        funds.cashISK = (cents(funds.cashISK) + cost) / 100;
        treasury.refund(funds, row.treasuryDebit || row.regionalDebit);
        row.status = "rejected"; row.reason = error.message;
        save(row);
        noteRejected(row);
      }
      throw error;
    }
    if (!result || result.quantity !== row.quantity || cents(result.price) !== cents(row.price)) {
      throw Error("TRADING_PURCHASE_CHANGED");
    }
    if (!row.collection) {
      const credited = pool.credit({ ...details(row), token: `${row.tradeID}:receipt` });
      if (!credited.success) throw Error("TRADING_CUSTODY_FAILED");
    }
    const funds = account(row), cost = cents(row.price) * row.quantity;
    if (cents(funds.escrowISK) < cost) throw Error("TRADING_ESCROW_UNDERFLOW");
    treasury.notePayment(funds, cost, now());
    // A local purchase is in custody now; a collected one gains its basis on arrival.
    if (!row.collection) costBasis.recordPurchase(funds, { stationID: row.stationID, typeID: row.typeID,
      quantity: row.quantity, unitCents: cents(row.price), nowMs: now() });
    funds.escrowISK = (cents(funds.escrowISK) - cost) / 100;
    funds.spentISK = (cents(funds.spentISK || 0) + cost) / 100;
    funds.unitsBought = Number(funds.unitsBought || 0) + row.quantity;
    row.status = row.collection ? "awaiting_collection" : "settled";
    row.settledAtMs = now();
    save(row);
    return row;
  }
  async function close(row) {
    save(row);
    if (row.status === "cancelling") await market("CancelOrder", { order_id: row.orderID });
    const remote = await market("GetOrder", { order_id: row.orderID });
    const order = remote?.order || remote;
    const data = order?.row || order;
    if (!["cancelled", "expired", "filled"].includes(order?.state)) return false;
    // A daemon fill without a matching local receipt is a hold, never a refund.
    if (Number(data.vol_remaining) !== row.remainingQuantity) {
      row.holdReason = "unsettled-fill"; save(row); return false;
    }
    const consumed = pool.consume(details(row));
    if (!consumed.success) throw Error(consumed.errorMsg || "TRADING_RELEASE_FAILED");
    // LANE D: unsold units at a sell point stay in custody there (the stock was really hauled there), so an expiry
    // returns them to that station instead of marking them lost; buys keep the old rule.
    const returnable = canUseStation(row.corporationID, row.stationID) ||
      (row.kind === "sell" && isSellStation(row.corporationID, row.stationID));
    if (row.remainingQuantity && returnable) {
      const returned = pool.credit({ ...details(row), token: `${row.tradeID}:return`,
        items: [{ typeID: row.typeID, quantity: row.remainingQuantity }] });
      if (!returned.success) throw Error("TRADING_RETURN_FAILED");
    } else if (row.remainingQuantity) row.lostQuantity = row.remainingQuantity;
    // A resolved hold must not keep the closed trade out of retention.
    delete row.holdReason;
    row.status = order.state;
    row.closedAtMs = now();
    save(row);
    return true;
  }
  function findOrder(orderID) {
    const key = String(orderID), index = orderIndex(), row = rows[index.get(key)];
    if (row?.kind === "sell" && row.orderID === key) return row;
    // A retention prune removed the row; forget its stale index entry.
    index.delete(key);
    return undefined;
  }
  return {
    list: () => Object.values(rows),
    // b21.x: the cost function sell() debits with, so a fee cap is sized on the real fee, not a guess.
    saleCosts,
    findOrder,
    sell: (input, onCreated) => exclusive(async () => {
      // LANE D: a sell is the one path a sell point may authorize (a sell-only address); mainStation still applies below.
      validate(input, true);
      // One station per solar system (owner order 26/28 Nov): the faction lists only at the system's main station.
      // Refused before custody is reserved, so the goods never leave the pool.
      if (!isMainStation(input.stationID)) throw Error("TRADING_STATION_NOT_MAIN");
      if (input.quantity > saleLimit(input)) throw Error("TRADING_MINERAL_RESERVE_PROTECTED");
      const reserve = Number(input.protectedQuantity);
      if (!Number.isSafeInteger(reserve) || reserve < 0) throw Error("TRADING_RESERVE_REQUIRED");
      // Player order lifetimes; #255 Q17 relists unsold surplus on 90-day orders.
      if (input.durationDays !== undefined && ![30, 90].includes(input.durationDays)) throw Error("TRADING_DURATION_INVALID");
      if (pool.available(account(input).factionID, input.typeID, input.stationID) - input.quantity < reserve) {
        throw Error("TRADING_RESERVE_PROTECTED");
      }
      const funds = account(input), broker = cents(saleCosts(input).broker);
      if (cents(funds.cashISK) < broker) throw Error("TRADING_FUNDS_UNAVAILABLE");
      const treasuryDebit = input.treasuryBudget || input.budgetRegionID !== undefined
        ? treasury.spend(funds, input.budgetRegionID, broker) : undefined;
      treasury.noteSink(funds, "broker", broker, now());
      costBasis.recordContribution(funds, { kind: "listing", atMs: now(), stationID: input.stationID,
        typeID: input.typeID, brokerCents: broker });
      funds.cashISK = (cents(funds.cashISK) - broker) / 100;
      funds.feesISK = (cents(funds.feesISK || 0) + broker) / 100;
      const row = { ...input, brokerFeeISK: broker / 100, tradeID: `station-sale:${randomUUID()}`, kind: "sell",
        status: "reserving", remainingQuantity: input.quantity, receipts: {}, createdAtMs: now(),
        ...(treasuryDebit ? { treasuryDebit } : {}) };
      rows[row.tradeID] = row;
      onCreated?.(row);
      return place(row);
    }),
    sellToBid: (input, onCreated) => exclusive(async () => {
      validate(input, true);
      if (!input.orderID) throw Error("TRADING_ORDER_REQUIRED");
      if (input.quantity > saleLimit(input)) throw Error("TRADING_MINERAL_RESERVE_PROTECTED");
      const reserve = Number(input.protectedQuantity);
      if (!Number.isSafeInteger(reserve) || reserve < 0) throw Error("TRADING_RESERVE_REQUIRED");
      if (pool.available(account(input).factionID, input.typeID, input.stationID) - input.quantity < reserve) {
        throw Error("TRADING_RESERVE_PROTECTED");
      }
      const row = { ...input, tradeID: `station-bidfill:${randomUUID()}`, kind: "bidfill",
        status: "reserving", createdAtMs: now() };
      rows[row.tradeID] = row;
      onCreated?.(row);
      return fillBid(row);
    }),
    watchPurchases(listener) {
      let listeners = purchaseObservers.get(rows);
      if (!listeners) purchaseObservers.set(rows, listeners = new Set());
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) purchaseObservers.delete(rows);
      };
    },
    buy: (input, onCreated) => exclusive(async () => {
      validate({ ...input, stationID: input.destinationStationID || input.stationID });
      positive(input.stationID);
      if (input.destinationStationID && input.destinationStationID !== input.stationID) {
        const job = state.jobs?.[input.collection?.jobID];
        if (!job || job.stationTradeID || job.sourceStationID !== input.destinationStationID ||
            job.destinationStationID !== input.stationID || job.quantity < input.quantity ||
            job.corporationID !== input.corporationID || job.status !== "reserving") {
          throw Error("TRADING_COLLECTION_REQUIRED");
        }
      } else if (input.collection) throw Error("TRADING_COLLECTION_INVALID");
      if (!input.orderID) throw Error("TRADING_ORDER_REQUIRED");
      const funds = account(input), cost = cents(input.price) * input.quantity;
      if (cents(funds.cashISK) < cost) throw Error("TRADING_FUNDS_UNAVAILABLE");
      const row = { ...input, tradeID: `station-buy:${randomUUID()}`, kind: "buy",
        status: "purchasing", createdAtMs: now() };
      if (input.treasuryBudget || input.budgetRegionID !== undefined) row.treasuryDebit = treasury.spend(funds, input.budgetRegionID, cost);
      rows[row.tradeID] = row;
      if (row.collection) state.jobs[row.collection.jobID].stationTradeID = row.tradeID;
      funds.cashISK = (cents(funds.cashISK) - cost) / 100;
      funds.escrowISK = (cents(funds.escrowISK) + cost) / 100;
      onCreated?.(row);
      return buy(row);
    }),
    settleSale: async input => {
      const row = findOrder(input.orderID);
      if (!row || !input.idempotencyKey) throw Error("TRADING_SALE_UNKNOWN");
      positive(input.quantity);
      if (cents(input.price) !== cents(row.price)) throw Error("TRADING_SALE_PRICE_CHANGED");
      const fingerprint = JSON.stringify([input.quantity, cents(input.price), input.buyerID]);
      const receipt = row.receipts[input.idempotencyKey];
      if (receipt) {
        if (receipt !== fingerprint) throw Error("TRADING_RECEIPT_COLLISION");
        saveSale(row); return { success: true, replayed: true };
      }
      if (!["open", "cancelling"].includes(row.status) || row.remainingQuantity < input.quantity) {
        throw Error("TRADING_SALE_UNAVAILABLE");
      }
      const funds = account(row);
      if (input.buyerFactionID && input.buyerFactionID === funds.factionID) throw Error("TRADING_SELF_TRADE");
      const tax = cents(saleCosts({ ...row, quantity: input.quantity }).tax);
      if (tax > cents(row.price) * input.quantity) throw Error("TRADING_TAX_INVALID");
      const gross = cents(row.price) * input.quantity, atMs = now();
      treasury.noteProceeds(funds, gross, atMs);
      treasury.noteSink(funds, "tax", tax, atMs);
      costBasis.recordContribution(funds, { kind: "sale", atMs, stationID: row.stationID, typeID: row.typeID,
        quantity: input.quantity, proceedsCents: gross, taxCents: tax,
        basisCents: costBasis.takeSaleBasis(funds, { stationID: row.stationID, typeID: row.typeID, quantity: input.quantity,
          stockUnits: pool.available(funds.factionID, row.typeID, row.stationID) + row.remainingQuantity, nowMs: atMs }) });
      funds.cashISK = (cents(funds.cashISK) + cents(row.price) * input.quantity - tax) / 100;
      funds.feesISK = (cents(funds.feesISK || 0) + tax) / 100;
      funds.salesISK = (cents(funds.salesISK || 0) + cents(row.price) * input.quantity) / 100;
      row.remainingQuantity -= input.quantity;
      row.receipts[input.idempotencyKey] = fingerprint;
      soldFromPile(row, input.quantity, `${row.tradeID}:${input.idempotencyKey}`);
      saveSale(row);
      return { success: true };
    },
    cancelCollectionPurchase(tradeID) {
      const row = rows[tradeID];
      const job = state.jobs?.[row?.collection?.jobID];
      if (!row || row.status !== "purchasing" || row.marketSaga || !job || !["lost", "cancelled"].includes(job.status)) {
        throw Error("TRADING_PURCHASE_UNCERTAIN");
      }
      save(row);
      const funds = account(row), cost = cents(row.price) * row.quantity;
      if (cents(funds.escrowISK) < cost) throw Error("TRADING_ESCROW_UNDERFLOW");
      funds.escrowISK = (cents(funds.escrowISK) - cost) / 100;
      funds.cashISK = (cents(funds.cashISK) + cost) / 100;
      treasury.refund(funds, row.treasuryDebit || row.regionalDebit);
      row.status = "rejected"; row.reason = "collection-lost-before-purchase";
      save(row);
      noteRejected(row);
    },
    collect(tradeID, delivered) {
      const row = rows[tradeID];
      if (!row?.collection) throw Error("TRADING_COLLECTION_MISSING");
      const job = state.jobs?.[row.collection.jobID];
      if (["settled", "lost"].includes(row.status)) { save(row); return row; }
      if (row.status !== "awaiting_collection" || !job ||
          (delivered ? job.status !== "delivery_pending" || !row.collection.returning : !["lost", "cancelled"].includes(job.status))) {
        throw Error("TRADING_COLLECTION_NOT_ARRIVED");
      }
      save(row);
      if (delivered) {
        const credited = pool.credit({ ...details(row), stationID: row.destinationStationID, token: `${row.tradeID}:arrival` });
        if (!credited.success) throw Error("TRADING_CUSTODY_FAILED");
        costBasis.recordPurchase(account(row), { stationID: row.destinationStationID, typeID: row.typeID,
          quantity: row.quantity, unitCents: cents(row.price), nowMs: now() });
        // b27 L6b: the trip's freight fee (an ISK sink), once: a settled row returned above, and the fee rides this save.
        if (freightFee && row.freightFeeCents === undefined) row.freightFeeCents = freightFee(row, job, account(row), now());
      }
      row.status = delivered ? "settled" : "lost";
      row.collectedAtMs = now();
      save(row);
      // b28: a market import's arrival (once: a settled row returns above), named by the trade the import line logged.
      if (delivered && row.marketImport) {
        require("../../../utils/logger").info(`[MarketImports] arrived ` +
          `faction=${require("./factionProductionOwners").getEmployer(row.corporationID)?.factionID || 0} ` +
          `station=${row.destinationStationID} type=${row.typeID} quantity=${row.quantity} trade=${row.tradeID}`);
      }
      // b29 #593-B: a cross-faction pick-up's arrival, once (same early return).
      if (delivered && row.crossFactionTrade) {
        require("../../../utils/logger").info(require("../../../_secondary/factionMarkets/crossFactionTrade").deliveredLine({
          buyerFactionID: require("./factionProductionOwners").getEmployer(row.corporationID)?.factionID || 0,
          sellerFactionID: row.crossFactionTrade.sellerFactionID, stationID: row.destinationStationID, typeID: row.typeID,
          quantity: row.quantity, tradeID: row.tradeID, jobID: row.collection?.jobID }));
      }
      return row;
    },
    savePurchaseSaga(tradeID, saga) {
      const row = rows[tradeID];
      if (!row || !["buy", "bidfill"].includes(row.kind)) throw Error("TRADING_PURCHASE_UNKNOWN");
      // W111 (go1q22, R39 money path): the trade row is a faction source record, and the faction
      // checkpoint's identity for it is the row's own bytes: a fill-recovery retry that changed no
      // durable saga state must read as "unchanged" (owed-ack refence, no rewrite/no new fence)
      // while the row stays byte-equal. Store a DETACHED copy, never the live saga object (whose
      // later mutations would keep changing a written row), and keep the volatile updatedAt out of
      // it - persistSeedMarketFillSaga stamps a fresh one on every persist. The escrow record keeps
      // the whole saga, updatedAt included. Readers of row.marketSaga (orderSource, factionCompleted,
      // fillResponse, presence) never read updatedAt.
      const { updatedAt, ...checkpointedSaga } = cloneValue(saga);
      row.marketSaga = checkpointedSaga;
      save(row);
    },
    cancel: orderID => exclusive(async () => {
      const row = findOrder(orderID);
      if (!row) throw Error("TRADING_SALE_UNKNOWN");
      if (!["open", "cancelling"].includes(row.status)) return false;
      row.status = "cancelling";
      return close(row);
    }),
    recover: (limit = 8, workBudget = null) => exclusive(async () => {
      let processed = 0;
      const active = Object.values(rows).filter(row => ["reserving", "placing", "purchasing", "open", "cancelling"].includes(row.status));
      if (!active.length) return 0;
      const start = Number(state.stationTradingRecoveryCursor || 0) % active.length;
      const selected = active.slice(start).concat(active.slice(0, start)).slice(0, limit);
      state.stationTradingRecoveryCursor = (start + selected.length) % active.length;
      let swept = false;
      for (const row of selected) {
        try {
          if (workBudget) await workBudget.checkpoint();
          if (["reserving", "placing"].includes(row.status)) { processed++; await (row.kind === "bidfill" ? fillBid(row) : place(row)); }
          else if (row.status === "purchasing") { processed++; await buy(row); }
          else if (["open", "cancelling"].includes(row.status)) {
            // One station per solar system (coord F2=B, 28 Nov): an ask already at a non-main station is NOT withdrawn; it runs
            // to its own expiry. Only new listings are refused (sell()). LANE D: a sell row at its faction's sell point stays.
            const usable = canUseStation(row.corporationID, row.stationID) ||
              (row.kind === "sell" && isSellStation(row.corporationID, row.stationID));
            if (!usable || saleLimit({ ...row, quantity: 0 }) < 0) row.status = "cancelling";
            const due = row.status === "open" && orderExpiry() && now() >= expiresAtMs(row);
            // Ask the daemon to expire due orders once per pass, as player orders are.
            if (due && !swept) { swept = true; await market("SweepExpiredOrders", {}); }
            processed++;
            if (!await close(row) && due && row.status === "open" && !row.holdReason &&
                now() >= expiresAtMs(row) + fallbackMs(row)) {
              row.status = "cancelling"; row.closeReason = "expiry-fallback";
              await close(row);
            }
          }
        } catch (error) {
          require("../../../_secondary/economyFailureIsolation").failItem(state, "stationTrading", row, error, now(), reportFailure || workBudget?.reportFailure);
        }
      }
      return processed;
    }),
  };
}

module.exports = { createStationExchange, forgetStationOrder };
