"use strict";
const { failItem } = require("../../../../_secondary/economyFailureIsolation");

const { buildTargetsAsync } = require("../livingFactionLogistics");
const { marketDaemonClient } = require("../../../../services/market/marketDaemonClient");
const employers = require("../factionProductionOwners");
const { valueFromHistory } = require("../livingStationValuation");
const { readyMineralStock } = require("../../../../_secondary/factionMarkets/eligibility");
const { createFactionMarkets } = require("../../../../_secondary/factionMarkets");
const { createTradeReview } = require("../../../../_secondary/factionMarkets/tradeReview");
const starterVendor = require("../../../../_secondary/factionMarkets/starterVendor");
const pricing = require("../../../../_secondary/factionMarkets/pricing");
const phantomUniverse = () => { try { return require("../../../../_secondary/phantomBids/server").getLoadedUniverse(); } catch (_error) { return null; } };
const { salePileOf } = require("../../../../_secondary/exoticMaterials/datacoreSalePile");

// b26 Card 1: reserve's escorted blockers -> stationTradingBuyingSkips counters.
const ESCORT_SKIPS = Object.freeze({ TRADING_ESCORT_ROUTE: "escortRoute", TRADING_ESCORT_CAP: "escortCap",
  TRADING_ESCORT_NO_WING: "escortNoWing", TRADING_ESCORT_PRICE: "escortPrice", TRADING_ESCORT_DANGER: "escortDanger",
  TRADING_ESCORT_COOLOFF: "escortCooloff", TRADING_PICKUP_DAILY_CAP: "pickupDailyCap" });
// #594 (b29): reserve's other null answers (notes.miss) -> counters, so no pick-up refusal is silent any more.
const MISS_SKIPS = Object.freeze({ COLLECTION_NOT_AUTHORIZED: "collectionNotAuthorized", COLLECTION_CAP: "collectionCap",
  NO_HAULER: "noDockedHauler", HAULER_CARGO: "haulerCargo", ROUTE_PROFILE: "routeProfile", ROUTE_NOT_PUBLIC: "routeNotPublic" });

// b27: a pirate faction's home region plus the first two low-sec regions of its corridor (lowsecCorridorPolicy.json).
function pirateRegions(factionID, homeRegionID) {
  const corridor = (require("../lowsecCorridorPolicy.json").corridors || [])
    .find(row => Number(row.pirateFactionID) === Number(factionID));
  return [...new Set([homeRegionID, ...(corridor?.lowsecRegionIDs || []).slice(0, 2)])].filter(Boolean);
}

// LANE D home share (owner: "majority"): the pure target selection behind the stage's quota block. Inputs are plain
// data and callbacks so the rule is testable without a world (rows D28-D31). Returns the set of
// `${factionID}:${stationID}:${typeID}` home-target keys to block:
//   - a target at one of the faction's sell points counts one distinct `station:type` point (never a home target);
//   - every other target at a main station is a home target;
//   - an open/cancelling sell ask at a point adds a point unless that station:type was already counted;
//   - once the faction has pinned points and a point holds stock or an open ask, at most allowanceOf({homeCount,
//     pointCount}) home targets stay: the top goods by valueOf (priceAnchor x available), ties by typeID then
//     stationID. With no point stock/ask yet (the first delivery) nothing is blocked.
function homeQuotaFor({ targets = [], activeAsks = [], employerOf, isSellPoint, pointsFor, isMainStation,
  getGood, allowanceOf }) {
  const blocked = new Set();
  const perFaction = new Map();
  const entryOf = (factionID) => perFaction.get(factionID) ||
    perFaction.set(factionID, { home: [], points: 0, keys: new Set() }).get(factionID);
  const sellValue = (target) => (Number(getGood(target.typeID)?.priceAnchor) || 0) *
    Math.max(0, Number(target.available) || 0);
  for (const target of targets) {
    if (!employerOf(target.corporationID)) continue;
    const entry = entryOf(target.factionID);
    // isSellPoint answers globally (all regions); sellPointOf only knows this shard's views.
    if (isSellPoint(target.factionID, target.stationID)) {
      const key = `${target.stationID}:${target.typeID}`;
      if (!entry.keys.has(key)) { entry.keys.add(key); entry.points += 1; }
    } else if (isMainStation(target.stationID)) entry.home.push(target);
  }
  for (const row of activeAsks) {
    if (row.kind !== "sell" || !["open", "cancelling"].includes(row.status)) continue;
    const factionID = employerOf(row.corporationID)?.factionID;
    if (!factionID || !isSellPoint(factionID, row.stationID)) continue;
    const entry = entryOf(factionID), key = `${row.stationID}:${row.typeID}`;
    if (!entry.keys.has(key)) { entry.keys.add(key); entry.points += 1; }
  }
  for (const [factionID, entry] of perFaction) {
    if (!pointsFor(factionID).length || !entry.points) continue;
    const allowed = allowanceOf({ homeCount: entry.home.length, pointCount: entry.points });
    if (allowed >= entry.home.length) continue;
    const ranked = [...entry.home].sort((left, right) => sellValue(right) - sellValue(left) ||
      Number(left.typeID) - Number(right.typeID) || Number(left.stationID) - Number(right.stationID));
    for (const target of ranked.slice(allowed)) {
      blocked.add(`${target.factionID}:${target.stationID}:${target.typeID}`);
    }
  }
  return blocked;
}

// #451 R2: the once-per-process note about surplus asks without a faction employer.
let unownedWarned = false;

module.exports = {
  id: "stationTrading", order: 215,
  // LANE D: exported for the pure-rule rows (the stage binds the campaign state and the port).
  homeQuotaFor,
  requires: ["getStationExchange", "stationCollection", "stationTradingEnabled", "getCorporationStockLedger", "marketSellPoints",
    "runtimeState", "catalog", "listReplacementRequirements", "procurement",
    "reportFailure", "commitFactionSource", "createFactionSupply",
    "factionTreasuryEnabled", "factionSurplusSalesEnabled", "factionLegacySurplusSalesEnabled", "factionSurplusCategories", "accountFor", "computePrice", "getStockRow",
    "factoryBatches"],
  consumes: ["planningShard", "stockMap"],
  async run({ port, pass, livingState, nowMs, workBudget }) {
    const sourceExchange = port.getStationExchange();
    await sourceExchange.recover(8, workBudget);
    // b25 L1 (review must-fix 3): a switch that is off (itself or through station trading / surplus) drops its own
    // state, so switching it on again starts every shortage clock and markdown level from zero. Only L1's keys.
    // Only a real delete marks meta dirty (once), so an OFF world that never had L1 writes nothing; the mark makes the
    // delete durable even when station trading is off and the stage returns before its checkpoint (review 15 Nov).
    const l1State = port.runtimeState.factionMarkets;
    let l1Dropped = false;
    if (l1State?.importShortages && port.marketImportsEnabled?.() !== true) { delete l1State.importShortages; l1Dropped = true; }
    // b29 servable clocks: the one-time reach check of saved rows goes with the clocks (OFF -> ON checks at admission).
    if (port.marketImportsEnabled?.() !== true && (l1State?.importShortagesReachChecked || l1State?.importShortagesReachPending)) {
      delete l1State.importShortagesReachChecked; delete l1State.importShortagesReachPending; l1Dropped = true;
    }
    if (l1State?.markdowns && port.deadStockMarkdownEnabled?.() !== true) { delete l1State.markdowns; l1Dropped = true; }
    // b29 #593-B: cross-faction trade OFF drops its day rows (open pick-ups finish under their mark; guard rows age out).
    if (l1State?.crossFactionTrade && port.crossFactionTradeEnabled?.() !== true &&
        require("../../../../_secondary/factionMarkets/crossFactionTrade").drop(port.runtimeState)) l1Dropped = true;
    if (l1Dropped) port.markEconomyMetaDirty?.();
    if (!port.stationTradingEnabled()) return;
    // b29 T2 item D (measure only): own work-budget buckets for the steps before the review loop, so the pulse
    // telemetry names the step behind the 278-350 ms slice. No yield is added.
    // b29 T2 item D step 3 (a): a pause at each step boundary (due()-gated, as the targets walk).
    const due = typeof workBudget?.due === "function" ? workBudget.due : null;
    const step = async (name, run) => {
      const result = await (workBudget?.runStage ? workBudget.runStage(`stationTrading.${name}`, run) : run());
      if (due && due()) await workBudget.checkpoint();
      return result;
    };
    const tradeReview = await step("tradeReview", () => createTradeReview(sourceExchange, employers.getEmployer));
    try {
      const exchange = { ...sourceExchange, list: () => tradeReview.rows,
        sell: async (input, onCreated) => {
          const added = row => { tradeReview.add(row); onCreated?.(row); };
          const row = await sourceExchange.sell(input, added); added(row); return row;
        },
        buy: async (input, onCreated) => {
          let created;
          try {
            const row = await sourceExchange.buy(input, value => { created = value; tradeReview.add(value); onCreated?.(value); });
            tradeReview.add(row); return row;
          } finally { tradeReview.add(created); }
        } };
      const skip = (factionID, reason, count = 1) => {
        const counters = port.runtimeState.stationTradingBuyingSkips ||= {};
        const row = counters[factionID] ||= { shopReserve: 0, seedReserve: 0, buyLimit: 0, busyStationCap: 0 };
        row[reason] = Number(row[reason] || 0) + count;
      };
      const ledger = port.getCorporationStockLedger(), pool = ledger.factionResources;
      const supply = port.createFactionSupply();
      const stations = supply.stations(pass.get("planningShard").stations);
      const allStations = supply.stations();
      const byStation = new Map(stations.map(station => [Number(station.stationID), station]));
      // MARKETS LANE D: a sell point joins this pass as a SELL-ONLY station view (a pirate faction lists its surplus
      // there; the store can never be an industry/procurement base). Points live in other regions than the home, so
      // each region shard carries only its own. Off (or an empire): no views, nothing changes.
      const sellPoints = port.marketSellPoints?.(nowMs) || null;
      const shardRegionID = Number(pass.get("planningShard").regionID) || 0;
      const sellPointViews = new Map();
      if (sellPoints?.enabled) for (const employer of employers.EMPLOYERS) {
        for (const point of sellPoints.pointsFor(employer.factionID)) {
          if (Number(point.regionID) !== shardRegionID) continue;
          sellPointViews.set(`${Number(employer.factionID)}:${Number(point.stationID)}`, {
            stationID: Number(point.stationID), systemID: Number(point.systemID), regionID: Number(point.regionID),
            factionID: employer.factionID, corporationID: employer.corporationID, security: Number(point.security),
            sellPoint: true, mineralReservePlacementTargets: {} });
        }
      }
      const sellPointOf = (factionID, stationID) => sellPointViews.get(`${Number(factionID)}:${Number(stationID)}`) || null;
      const targets = await step("targets", () => buildTargetsAsync({ state: port.runtimeState, livingState, pool,
        access: ledger.factionAccess, catalog: port.catalog, requirements: port.listReplacementRequirements(), reportFailure: port.reportFailure, nowMs, forPurchase: true }, workBudget));
      // Finished products need an offer too, even before a replacement demand
      // names them. Keep the normal station target behind the sale reserve.
      const balances = pool.listBalances();
      await step("balances", () => { for (const balance of balances) {
        try {
          // LANE D: delivered stock at a sell point makes a sell target there (target 0: nothing is held for own use).
          const station = sellPointOf(balance.factionID, balance.stationID) || byStation.get(Number(balance.stationID));
          const good = port.catalog.getGood(balance.typeID);
          if (!station || station.factionID !== balance.factionID || !good || balance.available <= 0) continue;
          const key = `${balance.factionID}:${balance.stationID}:${balance.typeID}`;
          if (targets.has(key)) continue;
          const quantity = station.sellPoint ? 0
            : Math.max(1, port.catalog.getTargetQuantity(station, good), good.targetQuantity || 0);
          targets.set(key, { factionID: balance.factionID, corporationID: station.corporationID,
            stationID: Number(balance.stationID), typeID: Number(balance.typeID), quantity,
            available: balance.available, shortfall: Math.max(0, quantity - balance.available) });
        } catch (error) {
          failItem(port.runtimeState, "stationTrading", balance, error, nowMs, port.reportFailure);
        }
      } });
      const books = new Map();
      let changes = 0, inspected = 0;
      // One shared book per region and type, at most sixteen per review.
      // b27 phase A priority: with imports on, home-region reads stop at 14 so 2 stay for remote import regions.
      const homeBookLimit = port.marketImportsEnabled?.() === true
        ? 16 - require("../../../../_secondary/factionMarkets/imports").REMOTE_BOOKS : 16;
      const readBook = async (regionID, typeID) => {
        const key = `${regionID}:${typeID}`;
        if (!books.has(key)) {
          if (books.size >= homeBookLimit) return null;
          const read = () => marketDaemonClient.call("GetOrders", { region_id: regionID, type_id: typeID });
          books.set(key, await (workBudget ? workBudget.waitFor("station-trading-book", read) : read()));
        }
        return books.get(key);
      };
      // b25 L1 (market later phase A), each behind its own switch (shipped: imports on, dead-stock markdown off): off = null, no state, no reads.
      const markdown = port.deadStockMarkdownEnabled?.() === true
        ? require("../../../../_secondary/factionMarkets/markdown").createMarkdown({ state: port.runtimeState, nowMs }) : null;
      // b26 Card 1: escorted low-sec pick-ups (shipped default on). Only reserve() reads the switch for new pick-ups; here it
      // adds the price limit to the reserve input and, with imports on, widens the import area to low-sec.
      const escortsOn = port.marketEscortedRoutesEnabled?.() === true;
      const pickupProof = escortsOn && require("../../../../_secondary/factionMarkets/pickupProof").readSpec()
        ? require("../../../../_secondary/factionMarkets/pickupProof") : null;
      // b27 Card 2: pirates buy from sell orders with their own haulers (needs Card 1's switch). Off: pirates skip as before.
      const pirateBuying = escortsOn && port.marketPirateHaulersEnabled?.() === true;
      // Coordinator ruling 16 Nov: an escorted low-sec pick-up pays at most valuation x this (default 1.1).
      const lowsecPriceFactor = escortsOn ? Number(port.marketLowsecPickupPriceLimit?.()) || 1.1 : 0;
      const imports = port.marketImportsEnabled?.() === true
        ? await step("imports", () => require("../../../../_secondary/factionMarkets/imports").createMarketImports({ state: port.runtimeState,
          onlineMs: port.getOnlineMs(), rows: tradeReview.active(), livingState,
          // #536: the shortage clock rows are shared between the planning regions (a memoised list).
          regionCount: typeof port.listPlanningShards === "function" ? port.listPlanningShards().length : 0,
          getFactionID: corporationID => employers.getEmployer(corporationID)?.factionID,
          ...(escortsOn ? { lowsec: true } : {}),
          ...(port.marketImportReach ? { reach: port.marketImportReach, regionOf: port.marketImportRegionOf,
            stationSystemOf: port.marketImportStationSystemOf } : {}),
          // b29: clock rows only for shortages an import can reach, and fast turnover of rows no offer serves.
          servableClocks: true })) : null;
      // b29 #593-B (default off; needs imports and rides their shortage clock and hauler share): an empire short for
      // the lasting time may buy a partner empire's surplus ask at one of that empire's bases. Off: null, nothing read.
      const crossTrade = imports && port.crossFactionTradeEnabled?.() === true
        ? require("../../../../_secondary/factionMarkets/crossFactionTrade") : null;
      // Created at the first cross-faction offer (an ON world with no trade writes no state).
      let tradeBookRow = null;
      const tradeBook = () => (tradeBookRow ||= crossTrade.createTradeBook(port.runtimeState, nowMs));
      // #255 Phase 1: treasury and surplus sales, each behind its own flag.
      const markets = await step("markets", () => createFactionMarkets({ state: port.runtimeState, pool, access: ledger.factionAccess,
        catalog: port.catalog, exchange, employers, accountFor: port.accountFor, nowMs, readBook, balances,
        stations: allStations, treasuryEnabled: port.factionTreasuryEnabled(),
        surplusEnabled: port.factionSurplusSalesEnabled(),
        brokerFeeCapPercent: port.factionSurplusBrokerFeeCapPercent?.(),
        brokerBudgetPercent: port.factionSellDailyBrokerBudgetPercent?.() ?? port.factionLegacySellDailyBrokerBudgetPercent?.(),
        // b22 C3 section 4: the kinds of surplus that may list (the configured default is all five kinds). The member is in `requires`, so the real runtime cannot start the stage without it.
        surplusCategories: port.factionSurplusCategories?.(),
        // Phantom buy orders (b21): while on, no surplus ask lists below the local price floor (0.8 x anchor);
        // their bid ceilings assume that floor. 0 leaves the valuation untouched.
        surplusAskFloorFactor: require("../../../../config").phantomBidsEnabled === true ? 0.8 : 0,
        // b25 L1: dead-stock markdown of idle surplus asks; null (nothing written) while its switch is off.
        markdown,
        // MARKETS LANE D: the sell-only station allowance for an open ask at a sell point.
        sellPoints }));
      // b21.x: the sell-branch relist cooldown keeps only stamps still inside their 24 h (a stamp in the future is
      // dropped too), so the map holds one entry per cancel of the last day, whatever the world's age.
      const legacyCancels = port.runtimeState.stationTradingLegacyCancels;
      if (legacyCancels) for (const [id, at] of Object.entries(legacyCancels)) if (!(nowMs >= at && nowMs - at < 86400000)) delete legacyCancels[id];
      // b21.x: the daily broker budget keeps only today's entry per faction (an entry of another day, past or future, goes).
      const today = Math.floor(nowMs / 86400000);
      const legacyDays = port.runtimeState.stationTradingLegacyBrokerDays;
      if (legacyDays) for (const [id, row] of Object.entries(legacyDays)) if (row?.day !== today) delete legacyDays[id];
      // Existing balances are the opening allocation. This mode grants no goods
      // and never refreshes the public seed from an external snapshot.
      port.runtimeState.stationTradingPolicy ||= { opening: "preserve-existing-no-grants", recordedAtMs: nowMs };
      // Step 3 (c): sub-step names only (measure first), no cut.
      // One station per solar system (owner order 26/28 Nov): the review trades only at a system's main station. A
      // side station's surplus is carried there by B2 (sideSurplusFreight); reviewing it here would only reach the
      // exchange's TRADING_STATION_NOT_MAIN refusal, fail the target (STALLED) and spend one of the 16 inspect slots.
      const mainStation = require("../../../../_secondary/factionMarkets/mainStation");
      const eligibleTargets = await step("eligible", () => [...targets.values()].filter(target =>
        employers.getEmployer(target.corporationID) && (byStation.has(target.stationID) ||
          Boolean(sellPointOf(target.factionID, target.stationID))) && mainStation.isMainStation(target.stationID)));
      // LANE D home share (owner: "majority"): while the sell points are on, a pirate faction keeps at most
      // livingEconomyMarketSellPointsHomeShare of its sell-review targets at the null home stations - its TOP goods by
      // value; the rest list nothing there and their open asks are cancelled on the next review. Until a sell point
      // holds stock or an open ask, the home keeps every target (a faction never stops selling during the first
      // delivery). Empires and factions without points are untouched. The selection itself is homeQuotaFor (pure).
      const homeQuotaBlocked = sellPoints?.enabled ? homeQuotaFor({
        targets: targets.values(),
        activeAsks: tradeReview.active(),
        employerOf: employers.getEmployer,
        isSellPoint: (factionID, stationID) => sellPoints.isSellPoint(factionID, stationID),
        pointsFor: (factionID) => sellPoints.pointsFor(factionID),
        isMainStation: mainStation.isMainStation,
        getGood: (typeID) => port.catalog.getGood(typeID),
        allowanceOf: ({ homeCount, pointCount }) => sellPoints.homeTargetAllowance({ homeCount, pointCount }),
      }) : new Set();
      const region = String(pass.get("planningShard").regionID);
      const cursors = port.runtimeState.stationTradingPlanningCursors ||= {};
      const start = Number(cursors[region] || 0) % Math.max(1, eligibleTargets.length);
      // b27 phase A priority: with imports on, up to 4 lasting-shortage targets come first (own rotating cursor),
      // then the normal window. Imports off: exactly the old window and cursor.
      let review;
      if (imports) {
        const priorityCursors = port.runtimeState.stationTradingImportCursors ||= {};
        const window = require("../../../../_secondary/factionMarkets/imports").reviewWindow({ targets: eligibleTargets,
          start, size: 16, priorityStart: Number(priorityCursors[region] || 0),
          isLasting: target => imports.lasting(`${target.factionID}:${target.stationID}:${target.typeID}`) });
        review = window.review;
        cursors[region] = window.nextStart;
        priorityCursors[region] = window.nextPriority;
      } else {
        review = eligibleTargets.slice(start).concat(eligibleTargets.slice(0, start)).slice(0, 16);
        cursors[region] = (start + review.length) % Math.max(1, eligibleTargets.length);
      }
      // #445: a disabled surplus kind loses its open asks in this pass (bounded, free), not on a later round-robin visit.
      const sweepOptions = { checkpoint: workBudget ? () => workBudget.checkpoint() : undefined,
        onError: (row, error) => failItem(port.runtimeState, "stationTrading", row, error, nowMs, port.reportFailure) };
      // One station per solar system (owner order 29 Nov): old faction asks at a non-main station are cancelled and the
      // returned stock moves to the system's main station (bounded per pass; silent once nothing is left).
      {
        await require("../../../../_secondary/factionMarkets/nonMainStockMove").createNonMainStockMove({
          state: port.runtimeState, exchange, pool, employerOf: employers.getEmployer, isMainStation: mainStation.isMainStation,
          mainStationIDOf: mainStation.mainStationIDOf, log: require("../../../../utils/logger"),
          save: id => port.commitFactionSource({ sourceRecords: [{ collection: "stationTrades", id }] }),
          now: () => nowMs }).run({ ...sweepOptions, rows: tradeReview.rows });
      }
      if (markets.surplusEnabled) await markets.sweepDisallowed(sweepOptions);
      // #451: surplus selling OFF also takes its open asks off the market (<= 32 free cancels per pass, no relist).
      else {
        const off = await markets.sweepSwitchedOff({ ...sweepOptions, rows: tradeReview.active() });
        // Proof counter + one INFO line per pass that cancelled something (silent otherwise).
        if (off.cancelled) {
          const metrics = port.runtimeState.metrics;
          if (metrics) metrics.factionSurplusOffCancels = Number(metrics.factionSurplusOffCancels || 0) + off.cancelled;
          require("../../../../utils/logger").info(`[FactionMarkets] surplus OFF sweep cancelled=${off.cancelled} remaining=${off.remaining} region=${pass.get("planningShard").regionID}`);
        }
        // R2 (review): asks with no faction employer stay listed; say so once per process.
        if (off.unowned && !unownedWarned) {
          unownedWarned = true;
          require("../../../../utils/logger").warn(`[FactionMarkets] surplus OFF sweep: ${off.unowned} surplus ask(s) without a faction employer stay listed`);
        }
      }
      // Lane A (markets, 7 Dec 2026): own-need keeps for the gas, salvage and planetary surplus kinds. Both indexes
      // are built at the first target of their kind (never for a world that has none) and read once per pass. A key
      // can appear on several plan rows (one per planned output line that is short this pulse); the keep must be
      // their SUM - a last-wins Map lists stock the plan still needs (RV 20261209 F1). Gas target rows are already
      // deduped per key by gasHarvestingDemand's targetRows (max), so summing them changes nothing.
      const needByKey = (rows, field) => {
        const index = new Map();
        for (const row of rows || []) {
          const key = `${row.factionID}:${row.stationID}:${row.typeID}`;
          index.set(key, (index.get(key) || 0) + (Number(row[field]) || 0));
        }
        return index;
      };
      let gasNeedByKey = null, inputNeedByKey = null, inputRows = null, batchNeedByKey = null;
      const factionInputRows = () => (inputRows ||= port.listFactionStockInputNeed?.() || []);
      // C2 (final review 9 Dec): a fully supplied bill waiting for a slot has no plan row of its own. The
      // protection's per-bill "additional" units (the bill's line quantity minus what a plan row already covers,
      // exactly as the B2 freight hauler keys it, sideSurplusFreight.js:75) are factory need too; the review keeps
      // them ON TOP of the band, like sideSurplusFreight.sellable.
      const factionBatchNeed = () => (batchNeedByKey ||= require("../../../../_secondary/factoryBatchProtection")
        .createFactoryBatchProtection({ employerOf: employers.getEmployer })
        .index(port.factoryBatches?.() || [], factionInputRows(), null));
      const ownUseNeedFor = (kind, factionID, stationID, typeID) => {
        const key = `${factionID}:${stationID}:${typeID}`;
        if (kind === "gas") {
          gasNeedByKey ||= needByKey(port.listGasNeedTargets?.(), "targetQuantity");
          return gasNeedByKey.get(key) || 0;
        }
        if (kind === "salvage" || kind === "planetary") {
          inputNeedByKey ||= needByKey(factionInputRows(), "remainingQuantity");
          return inputNeedByKey.get(key) || 0;
        }
        return 0;
      };
      const batchUseNeedFor = (kind, factionID, stationID, typeID) => kind === "salvage" || kind === "planetary"
        ? factionBatchNeed().get(`${factionID}:${stationID}:${typeID}`) || 0 : 0;
      await step("review", async () => { for (const target of review) {
        try {
          if (workBudget) await workBudget.checkpoint();
          if (changes >= 4 || inspected >= 16) break;
          const station = sellPointOf(target.factionID, target.stationID) || byStation.get(target.stationID);
          const good = port.catalog.getGood(target.typeID);
          if (!station || !good || !(good.priceAnchor > 0)) continue;
          if (good.category === port.catalog.CATEGORY.ORE) continue;
          inspected++;
          const valuations = port.runtimeState.stationTradingValuations ||= {};
          const valuationKey = `${target.factionID}:${target.typeID}`;
          const samples = tradeReview.samples(target.factionID, target.typeID);
          const valuation = valueFromHistory({ reference: good.priceAnchor, previous: valuations[valuationKey] || good.priceAnchor,
            samples, nowMs, minimumVolume: Math.max(1, Math.ceil(target.quantity / 3)) });
          valuations[valuationKey] = valuation;
          const funds = port.procurement.ensureCorporation(port.runtimeState,
            { ...station, corporationID: target.corporationID }, nowMs);
          if (!funds) continue;
          const active = tradeReview.active();
          const owned = tradeReview.owned(target.factionID, target.stationID, target.typeID);
          const sell = owned.find(row => row.kind === "sell");
          const available = pool.available(target.factionID, target.typeID, target.stationID);
          const pirate = employers.getEmployer(target.corporationID)?.pirate;
          const reserveFaction = port.runtimeState.mineralReservePolicy?.factions.find(row => row.factionID === target.factionID);
          const mineral = reserveFaction?.minerals.find(row => row.typeID === target.typeID);
          const saleReserve = good.category === (port.catalog.CATEGORY.ICE_PRODUCT || "ice_product")
            ? reserveFaction?.materials?.find(row => row.typeID === target.typeID)
            : mineral;
          // The same reachable count the exchange's sale ceiling uses (#255 Phase 0).
          const ready = saleReserve ? readyMineralStock({ pool, access: ledger.factionAccess, faction: reserveFaction, typeID: target.typeID }) : 0;
          const localFloor = Math.max(target.quantity, station.mineralReservePlacementTargets?.[target.typeID] || 0);
          if (markets.surplusEnabled) {
            // #255 Phase 1: one rule for all nine factions (D20). Allowlisted
            // minerals, refined ice, finished goods and moon materials above their keep.
            // #253: a datacore lists only its sale pile (the rest is held for invention bills).
            const kind = markets.classify(good);
            const salePile = kind === "datacore" ? salePileOf(pool, target.factionID, target.typeID, target.stationID) : 0;
            const ownUseNeed = ownUseNeedFor(kind, target.factionID, target.stationID, target.typeID);
            const batchUseNeed = batchUseNeedFor(kind, target.factionID, target.stationID, target.typeID);
            const outcome = await markets.reviewSale({ target, station, good, valuation, available, mineral: saleReserve, ready, localFloor, salePile,
              ownUseNeed, batchUseNeed,
              homeQuotaBlocked: homeQuotaBlocked.has(`${target.factionID}:${target.stationID}:${target.typeID}`) });
            changes += outcome.changes;
            if (outcome.handled) continue;
            // Faction sell orders have their own 128 cap; purchases keep 64.
            if (owned.length || active.filter(row => row.kind === "buy").length >= 64) continue;
          } else {
            // #254/#264 authorizes mineral surplus sales. Other pirate station-market
            // trading, including imports, belongs to #255.
            const unauthorizedSale = pirate && !mineral;
            if (sell) {
              if (unauthorizedSale || available < localFloor || mineral && ready < mineral.sellFloor ||
                  !ledger.factionAccess.authorize(employers.getEmployer(sell.corporationID), sell.stationID)) {
                await exchange.cancel(sell.orderID); changes++;
                (port.runtimeState.stationTradingLegacyCancels ||= {})[`${target.factionID}:${target.stationID}:${target.typeID}`] = nowMs;
              }
              continue;
            }
            // b27 Card 2 (coordinator rule change 16 Nov): with pirate pick-ups on, a pirate may still BUY a non-mineral
            // target for its own needs, only through the marked pick-up job below; this older sell branch never lists
            // one (see the `!unauthorizedSale` on the listing; surplus sales on use the D20 rule). Off: the b24 skip.
            if (unauthorizedSale && !pirateBuying) continue;
            if (owned.length || active.length >= 64) continue;
            // Keep the existing 5/3 sale band at both placement and faction level.
            // Listing down to the exact floor would cancel on the next consumption
            // or temporary internal haul and charge another broker fee on relisting.
            const protectedQuantity = Math.ceil(localFloor * 5 / 3);
            const surplus = Math.min(Math.max(0, available - protectedQuantity), mineral ? Math.max(0, ready - Math.ceil(mineral.sellFloor * 5 / 3)) : Infinity);
            // b21.x: only the NEW listing is behind the legacy switch (default off); the existing-sell
            // maintenance above always runs. Off: fall through to buying, no fee from this branch.
            if (!unauthorizedSale && surplus > 0 && port.factionLegacySurplusSalesEnabled()) {
              // b21.x guards (LU Market spec 7 Nov): the same limits the surplus path has (#355), so this
              // branch can neither drain a faction in broker fees nor churn cancel/relist.
              const blocked = code => { const row = ((port.runtimeState.factionMarkets ||= {}).blockers ||= {})[target.factionID] ||= {};
                row[code] = { count: (row[code]?.count || 0) + 1, lastAtMs: nowMs, key: `${target.factionID}:${target.stationID}:${target.typeID}` }; };
              if (port.runtimeState.stationTradingLegacyCancels?.[`${target.factionID}:${target.stationID}:${target.typeID}`] !== undefined) { blocked("RELIST_COOLDOWN"); continue; }
              if (pricing.aboveBand({ price: valuation, reference: good.priceAnchor })) { blocked("PRICE_ABOVE_BAND"); continue; }
              // Daily broker budget per faction: fixed at the first attempt of the day, spent by the DEBITED fee.
              const spendable = markets.spendable(funds, station.regionID);
              const day = markets.brokerBudget.dayFor(target.factionID, spendable);
              const budgetLeft = markets.brokerBudget.left(day);
              const listingCapISK = pricing.feeCapISK({ spendable, percent: port.factionSurplusBrokerFeeCapPercent?.() ?? 1 });
              // A faction too poor even for the 100 ISK minimum fee is the per-listing cap's case, not the budget's.
              if (!(budgetLeft >= 100) && listingCapISK >= 100) { blocked("BROKER_DAILY_BUDGET"); continue; }
              const capISK = Math.min(budgetLeft, listingCapISK);
              // Size on the fee the exchange will really debit (unskilled rates while surplus sales are off), not on the skilled table.
              const brokerFor = count => exchange.saleCosts ? exchange.saleCosts({ corporationID: target.corporationID,
                stationID: target.stationID, typeID: target.typeID, price: valuation, quantity: count }).broker
                : Math.max(100, valuation * count * markets.rates.broker);
              let quantity = surplus;
              if (brokerFor(quantity) > capISK) {
                quantity = pricing.maxQuantityWithinFee({ price: valuation, quantity: surplus,
                  rates: { broker: brokerFor(surplus) / (valuation * surplus) }, capISK });
                for (let step = 0; quantity > 0 && brokerFor(quantity) > capISK; step++) quantity = step < 60 ? Math.floor(quantity * 0.99) : 0;
                blocked("BROKER_FEE_CAP"); if (!(quantity > 0)) continue;
              }
              const listed = await exchange.sell({ corporationID: target.corporationID, stationID: target.stationID,
                typeID: target.typeID, quantity, price: valuation, protectedQuantity },
                markets.brokerBudget.onCreated(target.factionID));
              markets.brokerBudget.count(target.factionID, listed);
              changes++;
              continue;
            }
          }
          // #263 owner, 3 October 2026: market imports come later with #255.
          // #254/#264 permits real surplus sell orders; it does not permit buys.
          if (pirate && !pirateBuying) continue;
          const bids = port.procurement.listOpenOrders(port.runtimeState).filter(order =>
            order.stationID === target.stationID && order.typeID === target.typeID);
          const needed = Math.max(0, target.shortfall - bids.reduce((sum, order) => sum + order.remainingQuantity, 0));
          // Every region draws the faction wallet outside its emergency budget.
          if (markets.treasuryEnabled) markets.ensureTreasury(target.factionID, funds);
          const budget = markets.spendable(funds, station.regionID);
          // b25 L1 imports: the shortage clock runs on world online time while the switch is on (D09).
          const shortage = imports && !pirate ? imports.noteTarget(`${target.factionID}:${target.stationID}:${target.typeID}`, needed > 0) : null;
          if (shortage?.noReach) skip(target.factionID, "importNoReach");
          // #594 (b29): TEST ONLY proof target (pickupProof seeded it): one line per reason it is not bought. Unset: no call.
          const proofMiss = pickupProof ? (reason, sellerStationID = 0) => pickupProof.noteMiss(port.runtimeState, target, pirate,
            reason, { sellerStationID, log: line => require("../../../../utils/logger").info(line) }) : null;
          if (!needed || budget <= 0) {
            // #594: a shortfall an open procurement bid already covers, or no cash: counted, not silent.
            if (!needed && target.shortfall > 0) { skip(target.factionID, "needCoveredByBid"); proofMiss?.("NEED_COVERED_BY_BID"); }
            else if (needed) { skip(target.factionID, "noBudget"); proofMiss?.("NO_BUDGET"); }
            continue;
          }
          // TEST ONLY (EVEJS_TEST_ESCORTED_PICKUP, pickupProof.js): note a target it really tries to buy for. Unset: null.
          if (pickupProof && escortsOn) pickupProof.noteNeed(port.runtimeState, target, pirate);
          // b25 L1 imports ON: the home region always; other regions only after a lasting shortage, and then the
          // nearest regions of the faction's own high-sec territory within 12 jumps (the collection route rule).
          // OFF: unchanged (home plus the first two other-faction base regions).
          const importFrom = shortage?.lasting ? imports.candidates(target.factionID,
            Number(station.systemID || station.solarSystemID) || 0, station.regionID) : null;
          // b29 #593-B: with a lasting shortage, the nearest partner-empire bases (<= 2, <= 12 jumps over the buyer's
          // and the seller's high-sec); their regions join the read (the same 16-book budget). Off: null.
          const hubs = crossTrade && shortage?.lasting ? crossTrade.hubsForTarget({ buyerFactionID: target.factionID,
            systemID: Number(station.systemID || station.solarSystemID) || 0, bases: allStations,
            ...(port.crossFactionTradeReach ? { reach: port.crossFactionTradeReach } : {}) }) : null;
          if (hubs && !hubs.length) skip(target.factionID, "crossFactionNoHub");
          const hubByStation = hubs?.length ? new Map(hubs.map(hub => [hub.stationID, hub])) : null;
          // b27: a pirate reads its home region plus the first two low-sec regions of its corridor (no imports).
          const regions = pirate ? pirateRegions(target.factionID, station.regionID) : imports ? [...new Set([station.regionID,
            ...(importFrom?.regions || []).map(row => row.regionID), ...(hubs || []).map(hub => hub.regionID)])].filter(Boolean)
            : [...new Set([station.regionID, ...allStations.filter(base => base.factionID !== target.factionID)
              .map(base => base.regionID)])].filter(Boolean).slice(0, 3);
          const rows = [];
          // b25 L1: offer row -> { regionID, jumps, delivered } for a remote import; null (no allocation, no lookups) while off.
          const remote = imports && !pirate ? new WeakMap() : null;
          for (const regionID of regions) {
            const key = `${regionID}:${target.typeID}`;
            // b27 phase A priority: a home read stops at the home limit (14 with imports on); remote may use all 16.
            // Pirate corridor reads are not imports: they stay on the home limit (review note on the b27 merge).
            if (!books.has(key) && books.size < (imports && !pirate && regionID !== station.regionID ? 16 : homeBookLimit)) {
              const read = () => marketDaemonClient.call("GetOrders", { region_id: regionID, type_id: target.typeID });
              books.set(key, await (workBudget ? workBudget.waitFor("station-trading-book", read) : read()));
            }
            let sells = books.get(key)?.sells || [];
            // b27 (R7 note): how many sell rows a pirate finds in its home region at all (rows already read; no new read).
            if (pirate && regionID === station.regionID) skip(target.factionID, "pirateHomeOffers", sells.length);
            // b29 #593-B: a partner empire's own surplus ask at a hub is a cross-faction offer (delivered price as an
            // import); every other row of the region keeps the normal path below.
            if (hubByStation) {
              const rest = [];
              for (const order of sells) {
                const hub = hubByStation.get(Number(order.station_id));
                if (!hub || order.source !== "living_station" ||
                    employers.getEmployer(Number(order.owner_id))?.factionID !== hub.sellerFactionID) { rest.push(order); continue; }
                remote.set(order, { regionID, jumps: hub.jumps, delivered: imports.deliveredPrice(order.price, hub.jumps),
                  crossFaction: hub.sellerFactionID, hubStationID: hub.stationID });
                rows.push(order);
              }
              sells = rest;
            }
            if (!imports || pirate || regionID === station.regionID) { rows.push(...sells); continue; }
            for (const order of sells) {
              const jumps = imports.jumpsTo(importFrom, order);
              // A route the collection rule would refuse (outside own high-sec territory, > 12 jumps): never quoted.
              if (jumps === null) { skip(target.factionID, "importRoute"); continue; }
              remote.set(order, { regionID, jumps, delivered: imports.deliveredPrice(order.price, jumps) });
              rows.push(order);
            }
          }
          const ownOrderIDs = tradeReview.ownOrderIDs(target.factionID);
          // The same public destination stock and physical profile as Phase 1 pricing,
          // including its OFF path. Never use the fixed starter-shop price wrapper.
          const priceStation = port.catalog.getStation?.(target.stationID) || station;
          const priceStock = port.getStockRow(pass.get("stockMap"), target.stationID, target.typeID);
          const buyLimit = Math.min(valuation * 1.5,
            port.computePrice(good, priceStation, Number(priceStock?.quantity) || 0));
          const offers = rows.filter(order => {
            // b27 review must-fix 4: a pirate never buys at its own target station (no hauler, so no pick-up guards).
            if (pirate && Number(order.station_id) === Number(target.stationID)) { skip(target.factionID, "pirateSameStation"); return false; }
            if (ownOrderIDs.has(String(order.order_id)) || !(Number(order.price) > 0) ||
                !["seed", "player", "living_station"].includes(order.source) ||
                employers.getEmployer(Number(order.owner_id))?.factionID === target.factionID) {
              proofMiss?.("OFFER_NOT_ELIGIBLE", order.station_id); return false;
            }
            // b25 L1: a remote import must fit the limit at its delivered price (ask + 1% per jump).
            if (!(Number(remote ? remote.get(order)?.delivered ?? order.price : order.price) <= buyLimit)) {
              skip(target.factionID, "buyLimit"); proofMiss?.("BUY_LIMIT", order.station_id); return false;
            }
            // b28: a seed offer already down to its players' quarter is dropped here, before the 8-offer window, so
            // cheaper offers at their floor cannot hide a dearer one that still has stock. Counter note (b29): the filter
            // runs over the WHOLE book each review, so seedReserve/shopReserve now counts every depleted seed row in it
            // (before b28 only the 8-offer window, so at most 8); a Monitor reader sees the larger number.
            const floorReserve = order.source === "seed" ? starterVendor.seedReserve({ ...order, type_id: target.typeID }) : 0;
            if (floorReserve && !(Number(order.vol_remaining) - floorReserve > 0)) {
              skip(target.factionID, starterVendor.reserveKind(order.station_id, target.typeID));
              proofMiss?.("SEED_RESERVE", order.station_id); return false;
            }
            return true;
          })
            // b25 L1: local offers first (D09: import only when the region cannot supply), then delivered price.
            // OFF: the old comparator, unchanged.
            .sort(remote ? (a, b) => (remote.has(a) ? 1 : 0) - (remote.has(b) ? 1 : 0) ||
              Number(remote.get(a)?.delivered ?? a.price) - Number(remote.get(b)?.delivered ?? b.price) ||
              String(a.order_id).localeCompare(String(b.order_id))
              : (a, b) => Number(a.price) - Number(b.price) || String(a.order_id).localeCompare(String(b.order_id)));
          // b29: a lasting shortage whose import area offers nothing usable (route, price, eligibility) this visit.
          // A miss counts only when every import region was really read this visit (the 16-book cap may skip one).
          if (importFrom && remote) imports.noteRemoteOffer(`${target.factionID}:${target.stationID}:${target.typeID}`,
            offers.some(order => remote.has(order)),
            importFrom.regions.every(row => books.has(`${row.regionID}:${target.typeID}`)));
          let bought = false;
          // #594: the proof seller's ask, when present, must reach the 8-offer window (cheaper local asks come first).
          const proofSeller = proofMiss ? pickupProof.seededSeller(port.runtimeState, target, pirate) : 0;
          if (proofSeller && rows.some(order => Number(order.station_id) === proofSeller) &&
              !offers.slice(0, 8).some(order => Number(order.station_id) === proofSeller)) proofMiss("OUTSIDE_OFFER_WINDOW", proofSeller);
          for (const offer of offers.slice(0, 8)) {
            try {
              // b23 C2: every seed offer keeps ceil(initial / 4) for players, not only shop keys.
              const reserve = starterVendor.seedReserve({ ...offer, type_id: target.typeID });
              const buyable = Math.max(0, Number(offer.vol_remaining) - reserve);
              if (reserve && !(buyable > 0)) {
                skip(target.factionID, starterVendor.reserveKind(offer.station_id, target.typeID));
                proofMiss?.("SEED_RESERVE", offer.station_id); continue;
              }
              let quantity = Math.min(needed, buyable, Math.floor(budget / Number(offer.price)));
              if (!(quantity > 0)) { skip(target.factionID, "offerBudget"); proofMiss?.("OFFER_BUDGET", offer.station_id); continue; }
              quantity = Math.min(quantity, tradeReview.purchases.quantityLimit(target.factionID,
                Number(offer.station_id), Number(offer.price)));
              if (!(quantity > 0)) { skip(target.factionID, "busyStationCap"); proofMiss?.("BUSY_STATION_CAP", offer.station_id); continue; }
              // b29 #593-B: a cross-faction offer: never a type the buyer itself lists for sale, <= 2 open pick-ups per
              // buyer faction, <= half of the ask and 10% of the day's spendable cash per world day.
              const traded = remote?.get(offer)?.crossFaction ? remote.get(offer) : null;
              if (traded) {
                if (active.some(row => row.kind === "sell" && Number(row.typeID) === target.typeID &&
                    employers.getEmployer(row.corporationID)?.factionID === target.factionID)) {
                  skip(target.factionID, "crossFactionOwnSurplus"); continue;
                }
                if (tradeBook().openCount(port.runtimeState.jobs, target.factionID) >= crossTrade.MAX_OPEN_PER_FACTION) {
                  skip(target.factionID, "crossFactionCap"); break;
                }
                quantity = Math.min(quantity, tradeBook().quantityLimit(target.factionID, { orderID: String(offer.order_id),
                  remainingQuantity: Number(offer.vol_remaining), price: Number(offer.price) }, budget));
                if (!(quantity > 0)) { skip(target.factionID, "crossFactionDayCap"); continue; }
              }
              const input = { corporationID: target.corporationID, stationID: Number(offer.station_id),
                destinationStationID: target.stationID, typeID: target.typeID, typeName: good.name,
                quantity, volume: good.volume, price: Number(offer.price), orderID: String(offer.order_id),
                ...(offer.source === "seed" ? { seedOffer: true } : {}),
                ...(markets.treasuryEnabled ? { treasuryBudget: true } : {}) };
              // b25 L1: an import uses spare haulers only: <= 20% of the faction's haulers, <= 4 world-wide (D15).
              const imported = remote?.get(offer);
              if (imported) {
                if (!imports.shareAllows(target.factionID)) {
                  skip(target.factionID, "importHaulerShare"); proofMiss?.("IMPORT_HAULER_SHARE", offer.station_id); break;
                }
                input.marketImport = { fromRegionID: imported.regionID, jumps: imported.jumps, shortageOnlineMs: shortage.ageMs };
                // b29 #593-B: reserve() flies it under the trade mark (buyer's or seller's high-sec only).
                if (traded) input.crossFactionTrade = { sellerFactionID: traded.crossFaction, jumps: traded.jumps };
              }
              // b26 Card 1: the escorted rule needs the buyer's price limit (ask + 1%/jump <= limit). Off: no new field.
              // Low-sec band: min(the normal limit, valuation x 1.1); reserve adds the 1%/jump markup.
              if (escortsOn) input.priceLimit = Math.min(buyLimit, valuation * lowsecPriceFactor);
              // b27: the pirate day budget is fixed from this spendable cash at the faction's first pick-up of the day.
              if (pirate) input.spendableISK = budget;
              let escortedPickup = null;
              if (input.stationID !== target.stationID) {
                const notes = {};
                const reserved = port.stationCollection.reserve(input, livingState, nowMs, notes);
                // A route the hauler may not fly is refused here, before any escrow (TRADING_ROUTE_UNAVAILABLE).
                if (!reserved) {
                  if (notes.blocker === "TRADING_ROUTE_UNAVAILABLE") skip(target.factionID, "routeUnavailable");
                  if (notes.blocker === "TRADING_TRADE_ROUTE") skip(target.factionID, "crossFactionRoute");
                  // #594: reserve's other refusals (cap, no docked hauler, cargo, route profile, ...) were silent.
                  if (notes.miss) skip(target.factionID, MISS_SKIPS[notes.miss] || "collectionOther");
                  proofMiss?.(notes.escortBlocker || notes.blocker || notes.miss || "RESERVE_REFUSED", input.stationID);
                  if (notes.escortBlocker) {
                    const reason = ESCORT_SKIPS[notes.escortBlocker] || "escortRoute";
                    skip(target.factionID, reason);
                    // b28 (diag): at most one line per faction:type:reason per sim hour, with the deciding numbers.
                    const line = require("../../../../_secondary/marketEscortedRoutes").skipLine({ factionID: target.factionID,
                      stationID: target.stationID, typeID: target.typeID, reason, sourceStationID: input.stationID,
                      price: input.price, detail: notes.escortDetail }, nowMs);
                    if (line) require("../../../../utils/logger").info(line);
                  }
                  continue;
                }
                input.collection = { jobID: reserved.jobID, ready: false, returning: false };
                input.quantity = quantity = reserved.quantity;
                escortedPickup = reserved.escorted || null;
                // #594 TEST ONLY: the seeded proof target's pick-up is running; its proof is never re-armed.
                if (escortedPickup && pickupProof) pickupProof.noteStarted(port.runtimeState, target, pirate, nowMs);
              }
              if (escortsOn) delete input.priceLimit;
              if (pirate) delete input.spendableISK;
              // b28: the trade row's id, for the import line (the arrival line names the same trade).
              let tradeID = null;
              await exchange.buy(input, row => { tradeID = row?.tradeID || null; });
              offer.vol_remaining -= quantity;
              changes++;
              bought = true;
              if (escortedPickup) {
                const metrics = port.runtimeState.metrics;
                if (metrics) metrics.marketEscortedPickupsStarted = Number(metrics.marketEscortedPickupsStarted || 0) + 1;
                require("../../../../utils/logger").info(`[MarketEscort] pickup faction=${target.factionID} station=${target.stationID} ` +
                  `type=${target.typeID} source_station=${input.stationID} route_security=${escortedPickup.kind === "home" ? "nullsec-home" : "lowsec"} ` +
                  `kind=${escortedPickup.kind || "lowsec"} pirate=${escortedPickup.pirate ? 1 : 0} jumps=${escortedPickup.jumps} ` +
                  `lowsec_systems=${escortedPickup.lowsecSystems} price=${input.price} quantity=${quantity} job=${input.collection.jobID}`);
              }
              if (traded) {
                // Day cap, ping-pong guard and the pick-up line, once per bought pick-up (the reserve took the job).
                tradeBook().spend(target.factionID, String(offer.order_id), quantity, Number(offer.price), budget);
                tradeBook().noteBought(target.factionID, target.stationID, target.typeID);
                const metrics = port.runtimeState.metrics;
                if (metrics) metrics.crossFactionTradesStarted = Number(metrics.crossFactionTradesStarted || 0) + 1;
                require("../../../../utils/logger").info(crossTrade.pickupLine({ buyerFactionID: target.factionID,
                  sellerFactionID: traded.crossFaction, hubStationID: input.stationID, targetStationID: target.stationID,
                  typeID: target.typeID, quantity, price: input.price, jumps: traded.jumps, jobID: input.collection?.jobID || "-" }));
              }
              if (imported) {
                imports.noteImport(target.factionID);
                const metrics = port.runtimeState.metrics;
                if (metrics) metrics.marketImportsStarted = Number(metrics.marketImportsStarted || 0) + 1;
                require("../../../../utils/logger").info(`[MarketImports] import faction=${target.factionID} station=${target.stationID} ` +
                  `type=${target.typeID} from_region=${imported.regionID} source_station=${input.stationID} jumps=${imported.jumps} ` +
                  `price=${input.price} quantity=${quantity} shortage_online_h=${(shortage.ageMs / 3600000).toFixed(1)} ` +
                  `job=${input.collection?.jobID || "-"} trade=${tradeID || "-"}`);
              }
              break;
            } catch (error) {
              failItem(port.runtimeState, "stationTrading", offer.order_id, error, nowMs, port.reportFailure);
            }
          }
          // b25 L1: short, nothing bought locally, and the shortage is not yet lasting: counted, no remote read.
          if (imports && !pirate && !bought && !shortage?.lasting) skip(target.factionID, "importShortageYoung");
          if (workBudget) await workBudget.checkpoint();
        } catch (error) {
          failItem(port.runtimeState, "stationTrading", target, error, nowMs, port.reportFailure);
        }
      } });
      // b25 L1: bounded clean-up of old shortage clocks and markdown entries (at most 32 each).
      imports?.prune(); markdown?.prune();
      // Trade operations already fence account changes before external effects.
      // A read-only review needs one metadata checkpoint, not one per target.
      port.commitFactionSource({ sourceRecords: [] });
    } finally { tradeReview.dispose(); }
  },
};
