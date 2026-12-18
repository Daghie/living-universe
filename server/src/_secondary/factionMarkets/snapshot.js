"use strict";

// On-request, pure read model. No store, config, clock, daemon or retained cache.
// buildMarketSnapshot(input, options) returns plain JSON (schemaVersion: 3):
//   summary: station/item counts, stock-outs and row/station truncation flags;
//   buyingGuards: per-faction kept paid purchases, busiest source and cumulative
//     runtime skip counters (shopReserve, buyLimit, busyStationCap); b25 L1 adds, only once they exist,
//     the import skips (importShortageYoung, importHaulerShare, importRoute) and openImports (open import
//     collections of the faction, counted in the same trade pass);
//   stations[]: stationID, name, region {regionID,name}, hubTier, security,
//     factionID, rowsConsidered, rowsTruncated, rows[] for positive targets:
//     typeID, name, quantity, publicQuantity, factionQuantity, target, stockRatio,
//     listedPrice, anchorPrice, priceVsAnchor, asks {count,lowestPrice,volumeLeft},
//     bids {count,highestPrice,volumeLeft}, stockOut;
//   items[]: top N by targetedValue (default) or tradedValue, holdings, listed
//     min/median/max, max/min spreadRatio, named price extremes and both values;
//   concentration: windowStartMs, windowEndMs, coverage, overall and factions[]:
//     tradeValueISK, busiestShare, topThreeShare, busiestStation, topStations
//     (up to three, with names/value/share), reason ("no trades" when empty);
//   stationTradeHistogram {rows, byKind {buy|sell|other: {status: n}}, byReason {reason: n}}:
//     every kept station-trade row counted over FIXED key sets (unknown values land in
//     "other", never in a new key), so a quiet market shows what its trades did;
//   topAsksByBrokerFee [{factionID, asks[<=5]}]: each faction's open asks with the largest
//     broker fee: typeID, stationID, quantity, price, brokerISK, basis (the buy-back basis
//     recorded at listing, else null);
//   freight [{factionID, trips, feeISK, waivedISK, recent[<=5], today}] (b27 L6b paid haulers, from fee-carrying rows);
//   phantomBids: the phantom-bid service's own block (input.phantomBids, passed through), else null;
//   completeFitDepth: {value:null,reason}; cashFlow: reference to the existing
//     summarizeFactionMarkets projection; limits; work: input visit counts.
//
// Input: catalog {STATIONS, TRADE_GOODS (or GOODS), getTargetQuantity(station,
// good)}, stockMap (the pilot Map keyed "stationID:typeID", quantity/price),
// factionBalances (station-local ledger rows: factionID/stationID/typeID/available;
// NEVER aggregate balances or custody), stationTrades, procurementOrders,
// factionAccounts, buyingSkips (runtime counters), employerOf(corporationID),
// and explicit nowMs (default 0).
// Collections other than stockMap can be arrays, Maps or keyed objects.
// All inputs must describe the same synchronous generation. Missing inputs mean
// no supplied rows, not proof that the live world is empty. No world is loaded.
//
// quantity = public stock + available faction custody + open sell-order escrow.
// Faction custody is NOT a public offer. listedPrice is a stocked public row's
// price, else the lowest faction ask; unlisted custody has no listed price.
// Item medians are unweighted across stations with a listed price. Price/anchor
// and spread are ratios (1.2 means +20%). Ties use the lower station/type ID.
//
// Turnover is gross faction-side fill value, before fees. A transaction with two
// recorded faction sides counts on each side; this is not unique market volume.
// Buys use stationTrades.settledAtMs at stationID (not the delivery station).
// Sales use timestamped account ledger.contributions.rows of kind "sale";
// stationTrades sell receipts have no timestamp and MUST NOT also be counted.
// Procurement uses settled fillReceipts, never entered-minus-remaining (cancelled
// volume is not a fill). Current receipts have no timestamp: count them only if
// the order's entire createdAtMs..updatedAtMs lifetime is inside the window.
// Otherwise exclude and disclose them. Future timestamped receipts can use atMs.
// Retained trade/contribution history is bounded/pruned upstream, so coverage is
// explicitly incomplete; do not interpret these as an audited 30-day total.
//
// Options: topItems=50 (max 200), rankItemsBy="targetedValue"|"tradedValue",
// windowDays=30 (max 365), maxRowsPerStation=50 (max 500), maxTotalRows=5000
// (max 20000), maxStations=2000 (max 5000). Zero suppresses that output section.
// Counters/statistics include ALL supplied catalog stations, even omitted rows.
// Cost: one pass per source collection, one station x good target/stock lookup,
// then sorts of derived station/item/price arrays. No per-station world scans.
// Memory: operation-local indexes and per-item price samples O(S*G + B + O + F);
// detail allocation is capped. Nothing survives the synchronous request.

const { createPurchaseIndex } = require("./tradeReview");
const { OPEN_IMPORT } = require("./imports");
// b25 L1: the import skip counters, shown only once stage 21 has counted one (an OFF world never has them).
// b26 Card 1 adds the escorted pick-up skips the same way.
const IMPORT_SKIPS = Object.freeze(["importShortageYoung", "importHaulerShare", "importRoute",
  "escortRoute", "escortCap", "escortNoWing", "escortPrice", "escortDanger", "escortCooloff",
  // b27 Card 2
  "pirateSameStation", "pickupDailyCap", "pirateHomeOffers",
  // b21 route refusal at reserve; b29 #594: every reserve / review refusal that was silent before; b29 #593-B
  // cross-faction trade. Counted in station trading since then but never shown here (only listed names are copied).
  "routeUnavailable", "needCoveredByBid", "noBudget", "offerBudget", "collectionNotAuthorized", "collectionCap",
  "noDockedHauler", "haulerCargo", "routeProfile", "routeNotPublic", "collectionOther",
  "crossFactionNoHub", "crossFactionOwnSurplus", "crossFactionCap", "crossFactionDayCap", "crossFactionRoute",
  "crossFactionTradeWar", "importNoReach"]);

const DAY_MS = 86_400_000;
const TRADE_KINDS = Object.freeze(["buy", "sell", "other"]);
const TRADE_STATUSES = Object.freeze(["reserving", "placing", "open", "cancelling", "purchasing",
  "awaiting_collection", "settled", "lost", "rejected", "filled", "expired", "cancelled", "other"]);
const TRADE_REASONS = Object.freeze(["TRADING_PURCHASE_REJECTED", "TRADING_QUOTE_CHANGED", "TRADING_SELF_TRADE",
  "TRADING_SELLER_BUSY", "TRADING_SOURCE_UNSUPPORTED", "collection-lost-before-purchase", "expiry-fallback",
  "unsettled-fill", "none", "other"]);
const TOP_ASKS_PER_FACTION = 5;
const positive = value => Math.max(0, Number.isFinite(Number(value)) ? Number(value) : 0);
const id = value => Math.trunc(positive(value));
const price = value => positive(value) || null;
const key = (stationID, typeID) => `${stationID}:${typeID}`;
const cap = (value, fallback, maximum) => value === undefined || !Number.isFinite(Number(value))
  ? fallback : Math.max(0, Math.min(maximum, Math.trunc(Number(value))));

function* values(collection) {
  if (collection instanceof Map || Array.isArray(collection)) yield* collection.values();
  else if (collection) for (const name in collection) {
    if (Object.hasOwn(collection, name)) yield collection[name];
  }
}

// #578 (TickGap): the world build visits every station x good (~1M target lookups, ~1 s). It is a generator that pauses every
// SLICE_STATIONS stations of that loop; `buildMarketSnapshot` drains it (the exact answer it always gave), the Monitor's refresh drives
// it in time slices (_secondary/slicedRun.js). Everything the loop reads while paused is a local copy (the sorted station and good
// arrays, the balance and order maps built above) or a read-only lookup (the stock map, the catalog's target function).
// LU JOB M4b (20 Nov 2026): 15 stations made 126-181 ms CPU turns on the aged 10k world (one 283 ms wall); 4 keeps a turn near
// the 8 ms slice budget there. Pauses never change the answer (sliced == drained).
// LU JOB M5d (21 Nov 2026, R14 FINAL 10k read): 4 still gave 'stations' turns of 103 / 143 / 104 ms (cpu 76 of 143) on the first world
// build. 1 = a pause after every station (~550 goods, ~35 ms there); the slicer still packs several stations into one 8 ms turn when
// they are small, so a pause costs a resume, not a turn.
const SLICE_STATIONS = 1;

function* buildMarketSnapshotSteps(input = {}, options = {}) {
  const nowMs = positive(input.nowMs);
  const limits = {
    topItems: cap(options.topItems, 50, 200),
    maxRowsPerStation: cap(options.maxRowsPerStation, 50, 500),
    maxTotalRows: cap(options.maxTotalRows, 5_000, 20_000),
    maxStations: cap(options.maxStations, 2_000, 5_000),
    windowDays: cap(options.windowDays, 30, 365),
    rankItemsBy: options.rankItemsBy === "tradedValue" ? "tradedValue" : "targetedValue",
  };
  const windowStartMs = nowMs - limits.windowDays * DAY_MS;
  const work = { stationsVisited: 0, goodsVisited: 0, targetLookups: 0,
    balanceRowsVisited: 0, stationTradesVisited: 0, procurementOrdersVisited: 0,
    factionAccountsVisited: 0, fillRowsVisited: 0 };
  const catalog = input.catalog || {};
  const stations = new Map(), goods = new Map(), factions = new Map();
  const purchases = createPurchaseIndex(input.employerOf);
  const balances = new Map(), orders = new Map(), overall = new Map();
  const stocked = new Set(), asking = new Set(), bidding = new Set();
  const coverage = {
    complete: false,
    reason: "retained history is bounded; no complete window journal is available",
    valueBasis: "gross faction-side fills before fees; two faction sides count twice",
    undatedProcurementFillsExcluded: 0, undatedProcurementValueISK: 0,
    orderLifetimeFillsIncluded: 0,
  };
  const histogram = { rows: 0,
    byKind: Object.fromEntries(TRADE_KINDS.map(kind => [kind, Object.fromEntries(TRADE_STATUSES.map(status => [status, 0]))])),
    byReason: Object.fromEntries(TRADE_REASONS.map(reason => [reason, 0])) };
  const topAsks = new Map();
  // b25 L1: open import collections per faction (a tagged buy still purchasing or awaiting its hauler).
  const openImports = new Map();
  function countTrade(trade, factionID) {
    histogram.rows++;
    if (trade.marketImport && trade.kind === "buy" && factionID && OPEN_IMPORT.has(trade.status)) {
      openImports.set(factionID, (openImports.get(factionID) || 0) + 1);
    }
    const kind = trade.kind === "buy" || trade.kind === "sell" ? trade.kind : "other";
    histogram.byKind[kind][TRADE_STATUSES.includes(trade.status) ? trade.status : "other"]++;
    const reason = trade.reason || trade.closeReason || trade.holdReason;
    histogram.byReason[!reason ? "none" : TRADE_REASONS.includes(reason) && reason !== "none" ? reason : "other"]++;
    if (trade.kind !== "sell" || !factionID || !["open", "cancelling"].includes(trade.status)) return;
    const asks = topAsks.get(factionID) || topAsks.set(factionID, []).get(factionID);
    asks.push({ typeID: id(trade.typeID), stationID: id(trade.stationID), quantity: positive(trade.remainingQuantity),
      price: positive(trade.price), brokerISK: positive(trade.brokerFeeISK),
      basis: trade.priceBasis ? String(trade.priceBasis) : null });
    asks.sort((a, b) => b.brokerISK - a.brokerISK || a.stationID - b.stationID || a.typeID - b.typeID || a.price - b.price);
    if (asks.length > TOP_ASKS_PER_FACTION) asks.length = TOP_ASKS_PER_FACTION;
  }
  const ensureFaction = factionID => {
    if (factionID && !factions.has(factionID)) factions.set(factionID, new Map());
    return factions.get(factionID);
  };
  const factionOf = row => id(row.factionID || input.employerOf?.(row.corporationID)?.factionID);
  for (const station of values(catalog.STATIONS)) {
    work.stationsVisited++;
    const stationID = id(station.stationID);
    if (!stationID) continue;
    stations.set(stationID, station);
    ensureFaction(id(station.factionID));
  }
  for (const good of values(catalog.TRADE_GOODS || catalog.GOODS)) {
    work.goodsVisited++;
    const typeID = id(good.typeID);
    if (typeID) goods.set(typeID, { good, targetedCents: 0, tradedCents: 0,
      stationsHolding: 0, prices: [], lowest: null, highest: null });
  }
  for (const balance of values(input.factionBalances)) {
    work.balanceRowsVisited++;
    const stationID = id(balance.stationID), typeID = id(balance.typeID);
    if (!stations.has(stationID) || !typeID) continue;
    ensureFaction(id(balance.factionID));
    const quantity = positive(balance.available);
    const stockKey = key(stationID, typeID);
    balances.set(stockKey, (balances.get(stockKey) || 0) + quantity);
    if (quantity) stocked.add(stationID);
  }
  const stationRef = stationID => ({ stationID,
    name: String(stations.get(stationID)?.name || `Station ${stationID}`) });
  function addFill(factionID, stationID, typeID, valueISK, atMs) {
    if (!factionID || !stationID || atMs === null || !Number.isFinite(Number(atMs)) ||
        atMs < windowStartMs || atMs > nowMs) return;
    const cents = Math.round(positive(valueISK) * 100);
    if (!cents) return;
    const byStation = ensureFaction(factionID);
    byStation.set(stationID, (byStation.get(stationID) || 0) + cents);
    overall.set(stationID, (overall.get(stationID) || 0) + cents);
    const item = goods.get(typeID);
    if (item) item.tradedCents += cents;
  }
  function addOrder(row, side, factionID) {
    const stationID = id(row.stationID), typeID = id(row.typeID);
    const volume = positive(row.remainingQuantity), unitPrice = price(row.price);
    if (!factionID || !stationID || !typeID || !volume || !unitPrice) return;
    const orderKey = key(stationID, typeID);
    let book = orders.get(orderKey);
    if (!book) {
      book = { asks: { count: 0, lowestPrice: null, volumeLeft: 0 },
        bids: { count: 0, highestPrice: null, volumeLeft: 0 } };
      orders.set(orderKey, book);
    }
    const group = book[side];
    group.count++;
    group.volumeLeft += volume;
    if (side === "asks") {
      group.lowestPrice = Math.min(group.lowestPrice ?? unitPrice, unitPrice);
      asking.add(stationID);
      stocked.add(stationID);
    } else {
      group.highestPrice = Math.max(group.highestPrice ?? unitPrice, unitPrice);
      bidding.add(stationID);
    }
  }
  // b27 L6b: today's freight cap per faction (account.freightDay), read in the account pass below.
  const freightDays = new Map();
  for (const account of values(input.factionAccounts)) {
    work.factionAccountsVisited++;
    const factionID = id(account.factionID);
    ensureFaction(factionID);
    if (account.freightDay) freightDays.set(factionID, account.freightDay);
    for (const fill of values(account.ledger?.contributions?.rows)) {
      work.fillRowsVisited++;
      if (fill.kind === "sale") addFill(factionID, id(fill.stationID), id(fill.typeID),
        positive(fill.proceedsCents) / 100, fill.atMs);
    }
  }
  const freightRows = [];
  for (const trade of values(input.stationTrades)) {
    work.stationTradesVisited++;
    purchases.update(trade);
    if (trade.freightFeeCents !== undefined) freightRows.push(trade); // b27 L6b: a trip that paid (or was waived) a fee
    const factionID = factionOf(trade);
    ensureFaction(factionID);
    countTrade(trade, factionID);
    if (["open", "cancelling"].includes(trade.status)) {
      if (trade.kind === "sell") addOrder(trade, "asks", factionID);
      // Current station buys are immediate purchases, not standing bids. Only
      // an explicitly open bid belongs in the order summary.
      if (trade.kind === "buy") addOrder(trade, "bids", factionID);
    }
    if (trade.kind === "buy" && ["settled", "awaiting_collection", "lost"].includes(trade.status)) {
      work.fillRowsVisited++;
      addFill(factionID, id(trade.stationID), id(trade.typeID),
        positive(trade.quantity) * positive(trade.price), trade.settledAtMs);
    }
  }
  for (const order of values(input.procurementOrders)) {
    work.procurementOrdersVisited++;
    const factionID = factionOf(order);
    ensureFaction(factionID);
    if (["open", "cancelling"].includes(order.state)) addOrder(order, "bids", factionID);
    for (const fill of values(order.fillReceipts)) {
      work.fillRowsVisited++;
      if (fill.state !== "settled") continue;
      const value = positive(fill.spent ?? (positive(fill.quantity) * positive(fill.price)));
      let atMs = fill.atMs;
      if (atMs === null || !Number.isFinite(Number(atMs))) {
        const created = Number(order.createdAtMs), updated = Number(order.updatedAtMs);
        if (created >= windowStartMs && created <= updated && updated <= nowMs) {
          atMs = updated;
          coverage.orderLifetimeFillsIncluded++;
        } else {
          coverage.undatedProcurementFillsExcluded++;
          coverage.undatedProcurementValueISK += value;
          continue;
        }
      }
      addFill(factionID, id(order.stationID), id(order.typeID), value, atMs);
    }
  }
  const summary = { stationsConsidered: stations.size, itemsConsidered: goods.size,
    stationsWithStock: 0, stationsWithFactionAsk: 0, stationsWithFactionBuyOrder: 0,
    stockOutCount: 0, rowsConsidered: 0, rowsReturned: 0, rowsTruncated: false,
    stationsTruncated: stations.size > limits.maxStations };
  const stationRows = [];
  const orderedGoods = [...goods.values()].sort((a, b) => a.good.typeID - b.good.typeID);
  const orderedStations = [...stations.values()].sort((a, b) => a.stationID - b.stationID);
  yield "before-stations";
  let stationsDone = 0;
  for (const station of orderedStations) {
    if (++stationsDone % SLICE_STATIONS === 0) yield "stations";
    const stationID = id(station.stationID);
    const outputStation = stationRows.length < limits.maxStations ? {
      ...stationRef(stationID), region: { regionID: id(station.regionID), name: String(station.regionName || "") },
      hubTier: String(station.hubTier || ""), security: Number.isFinite(Number(station.security))
        ? Number(station.security) : null, factionID: id(station.factionID),
      rowsConsidered: 0, rowsTruncated: false, rows: [],
    } : null;
    for (const item of orderedGoods) {
      const good = item.good, typeID = id(good.typeID), stockKey = key(stationID, typeID);
      work.targetLookups++;
      const target = positive(catalog.getTargetQuantity?.(station, good));
      const publicRow = input.stockMap?.get(stockKey);
      const publicQuantity = positive(publicRow?.quantity);
      const factionQuantity = balances.get(stockKey) || 0;
      const book = orders.get(stockKey);
      const askQuantity = book?.asks.volumeLeft || 0;
      const quantity = publicQuantity + factionQuantity + askQuantity;
      const listedPrice = (publicQuantity > 0 && price(publicRow.price)) || book?.asks.lowestPrice || null;
      const anchorPrice = price(good.priceAnchor);
      item.targetedCents += Math.round(target * (anchorPrice || 0) * 100);
      if (quantity > 0) { stocked.add(stationID); item.stationsHolding++; }
      if (listedPrice !== null) {
        item.prices.push(listedPrice);
        if (!item.lowest || listedPrice < item.lowest.price) item.lowest = { ...stationRef(stationID), price: listedPrice };
        if (!item.highest || listedPrice > item.highest.price) item.highest = { ...stationRef(stationID), price: listedPrice };
      }
      if (!target) continue;
      const stockOut = quantity === 0;
      summary.rowsConsidered++;
      if (stockOut) summary.stockOutCount++;
      if (outputStation) outputStation.rowsConsidered++;
      if (outputStation && outputStation.rows.length < limits.maxRowsPerStation &&
          summary.rowsReturned < limits.maxTotalRows) {
        outputStation.rows.push({ typeID, name: String(good.name || typeID), quantity,
          publicQuantity, factionQuantity, target, stockRatio: quantity / target,
          listedPrice, anchorPrice, priceVsAnchor: listedPrice && anchorPrice ? listedPrice / anchorPrice : null,
          asks: book ? { ...book.asks } : { count: 0, lowestPrice: null, volumeLeft: 0 },
          bids: book ? { ...book.bids } : { count: 0, highestPrice: null, volumeLeft: 0 }, stockOut });
        summary.rowsReturned++;
      }
    }
    if (stocked.has(stationID)) summary.stationsWithStock++;
    if (asking.has(stationID)) summary.stationsWithFactionAsk++;
    if (bidding.has(stationID)) summary.stationsWithFactionBuyOrder++;
    if (outputStation) {
      outputStation.rowsTruncated = outputStation.rows.length < outputStation.rowsConsidered;
      stationRows.push(outputStation);
    }
  }
  summary.rowsTruncated = summary.rowsReturned < summary.rowsConsidered;
  const ranking = limits.rankItemsBy === "tradedValue" ? "tradedCents" : "targetedCents";
  const items = [...goods.values()].sort((a, b) => b[ranking] - a[ranking] ||
    b.targetedCents - a.targetedCents || a.good.typeID - b.good.typeID)
    .slice(0, limits.topItems).map(item => {
      const prices = item.prices.sort((a, b) => a - b), n = prices.length;
      return { typeID: id(item.good.typeID), name: String(item.good.name || item.good.typeID),
        stationsHolding: item.stationsHolding, stationsWithListedPrice: n,
        listedPrice: { min: n ? prices[0] : null, median: n
          ? (prices[Math.floor((n - 1) / 2)] + prices[Math.floor(n / 2)]) / 2 : null,
        max: n ? prices[n - 1] : null }, spreadRatio: n ? prices[n - 1] / prices[0] : null,
        lowestPricedStation: item.lowest, highestPricedStation: item.highest,
        targetedValueISK: item.targetedCents / 100, tradedValueISK: item.tradedCents / 100 };
    });
  function concentration(byStation) {
    let total = 0;
    for (const value of byStation.values()) total += value;
    const leaders = [...byStation].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 3);
    return { tradeValueISK: total / 100,
      busiestShare: total ? leaders[0][1] / total : null,
      topThreeShare: total ? leaders.reduce((sum, row) => sum + row[1], 0) / total : null,
      busiestStation: total ? stationRef(leaders[0][0]) : null,
      topStations: leaders.map(([stationID, cents]) => ({ ...stationRef(stationID),
        tradeValueISK: cents / 100, share: cents / total })), reason: total ? null : "no trades" };
  }
  const buyingFactionIDs = new Set([...factions.keys(), ...purchases.factionIDs(), ...openImports.keys(),
    ...Object.keys(input.buyingSkips || {}).map(id).filter(Boolean)]);
  const buyingGuards = {
    retention: "exchange-kept purchase records; terminal buys retained 31 days, uncollected buys retained",
    factions: [...buyingFactionIDs].sort((a, b) => a - b).map(factionID => {
      const totals = purchases.summary(factionID), skips = input.buyingSkips?.[factionID];
      return { factionID, purchases: { count: totals.count, valueISK: totals.valueISK },
        busiestSourceStation: totals.stationID ? stationRef(totals.stationID) : null,
        busiestSourceShare: totals.share,
        skipped: { shopReserve: id(skips?.shopReserve), seedReserve: id(skips?.seedReserve), buyLimit: id(skips?.buyLimit),
          busyStationCap: id(skips?.busyStationCap),
          ...Object.fromEntries(IMPORT_SKIPS.filter(name => skips?.[name] !== undefined).map(name => [name, id(skips[name])])) },
        ...(openImports.has(factionID) ? { openImports: openImports.get(factionID) } : {}) };
    }),
  };
  // b22 C3: the ONE shared daily broker budget (old sell branch + surplus path), one row per faction, today's entry only.
  const brokerBudgets = Object.entries(input.brokerBudgetDays || {}).slice(0, 64)
    .filter(([, row]) => row && typeof row === "object")
    .map(([factionID, row]) => ({ factionID: Number(factionID), dayKey: Number(row.day) || 0,
      budgetISK: Number(row.budgetISK) || 0, spentISK: Number(row.spentISK) || 0 }))
    .filter(row => row.factionID > 0).sort((a, b) => a.factionID - b.factionID);
  // b22 C3 3b: the datacore sale pile per faction (cap, units held, units by type), read from the datacore source rows.
  const datacoreSalePiles = (input.datacoreSources || []).slice(0, 64)
    .filter(row => row && row.lane === "datacore" && Number(row.factionID) > 0)
    .map(row => {
      const byType = {};
      const add = held => { for (const [typeID, units] of Object.entries(held || {})) byType[typeID] = (byType[typeID] || 0) + (Number(units) || 0); };
      add(row.saleHeld);
      for (const held of Object.values(row.saleHeldOld || {})) add(held);
      return { factionID: Number(row.factionID), cap: Number(row.lastSalePileCap) || 0,
        held: Object.values(byType).reduce((sum, units) => sum + units, 0), byType };
    }).sort((a, b) => a.factionID - b.factionID);
  const topAsksByBrokerFee = [...topAsks].sort((a, b) => a[0] - b[0]).map(([factionID, asks]) => ({ factionID, asks }));
  // b27 L6b: paid haulers per faction: trips, fee and waived totals, today's cap use and the latest 5 trips.
  const freight = require("./freight").summarize(freightRows, corporationID => ({ factionID: factionOf({ corporationID }) }))
    .map(row => {
      const day = freightDays.get(row.factionID);
      return { ...row, today: day ? { day: day.day, capISK: day.capCents / 100, usedISK: day.usedCents / 100 } : null };
    });
  return { schemaVersion: 3, asOfMs: nowMs, summary, stations: stationRows, items, buyingGuards, brokerBudgets, datacoreSalePiles,
    stationTradeHistogram: histogram, topAsksByBrokerFee, freight,
    concentration: { windowStartMs, windowEndMs: nowMs, coverage,
      overall: concentration(overall), factions: [...factions].sort((a, b) => a[0] - b[0])
        .map(([factionID, rows]) => ({ factionID, ...concentration(rows) })) },
    phantomBids: input.phantomBids && typeof input.phantomBids === "object" ? input.phantomBids : null,
    completeFitDepth: { value: null, reason: "station fit requirements are not supplied; no fit scan performed" },
    cashFlow: { projection: "summarizeFactionMarkets", statusField: "factionMarkets" }, limits, work };
}

/** The sync build: every pause drained, the same snapshot as before the pauses existed. */
function buildMarketSnapshot(input = {}, options = {}) {
  return require("../slicedRun").drain(buildMarketSnapshotSteps(input, options));
}

module.exports = { buildMarketSnapshot, buildMarketSnapshotSteps, SLICE_STATIONS };
