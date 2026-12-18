"use strict";

// #255 Phase 1: the faction-markets review, built per regional review from
// explicit dependencies (services/industrialHirelings is the model).
//
// It owns the sell side behind livingEconomyFactionSurplusSalesEnabled and the
// shared treasury behind livingEconomyFactionTreasuryEnabled. Recovery stays
// in livingStationExchange and runs whatever the flags say.
//
// One pass builds its indexes once (active trades by station and type, open
// sells per faction, faction moon-material totals) instead of filtering the
// whole trade history per target.

const policy = require("./policy");
const pricing = require("./pricing");
const treasury = require("./treasury");
const moon = require("./moonMaterials");
const { skilledRates } = require("./fees");
const { createBrokerBudget } = require("./brokerBudget");

const ACTIVE = new Set(["reserving", "placing", "open", "cancelling", "purchasing", "awaiting_collection"]);
const SELL_ACTIVE = new Set(["reserving", "placing", "open", "cancelling"]);
// #445: free cancels of disabled-kind asks per sale pass (one pass = one stage run).
const SWEEP_LIMIT = 32;
const keyOf = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
// #451: a surplus ask is a faction sell row the surplus review placed. That path has always set durationDays
// (30/90-day orders, #255 Phase 1) and from b24 also sets surplusAsk. The legacy #254 sell branch sets neither,
// and player orders never live in the station exchange, so neither is ever touched by the switched-off sweep.
const isSurplusAsk = row => row?.kind === "sell" && (row.surplusAsk === true || row.durationDays !== undefined);
// #451: states a world is known to have no surplus ask left in (process memory only, never persisted: after a
// restart the first OFF pass looks once more). Cleared by every pass that runs with surplus selling ON.
const knownClean = new WeakSet();

// b22 C3 section 4: which kinds of surplus the sell review may list. The first owner switch-on sells datacores only;
// minerals, ice, moon materials and finished goods need an explicit later owner OK (a config list).
// Lane A (markets, owner order 7 Dec 2026): gas, salvage and planetary (PI) goods join the same list. Each new kind
// is still behind its own switch in the runtime (the category list is filtered there while the switch is off).
const SURPLUS_CATEGORIES = Object.freeze(["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]);
const DEFAULT_SURPLUS_CATEGORIES = Object.freeze(["datacore"]);
// A list of strings (unknown names dropped, duplicates collapsed). [] is valid and fails closed: no NEW listings.
// Anything else (absent, a bare string, a non-string item, a non-empty list with no known name) is invalid and
// falls back to the default.
// `gateOn(id)` is the caller's gate reader (the runtime passes gates.isEnabled bound to its config). Lane A kinds
// (gas, salvage, planetary) are configured like every other kind but listable only while their own switch is on;
// without a reader the list parses as before (reporting, unit callers).
function surplusCategories(value, gateOn = null) {
  if (!Array.isArray(value) || value.some(name => typeof name !== "string")) return [...DEFAULT_SURPLUS_CATEGORIES];
  const known = [...new Set(value.filter(name => SURPLUS_CATEGORIES.includes(name)))];
  const parsed = value.length && !known.length ? [...DEFAULT_SURPLUS_CATEGORIES] : known;
  if (typeof gateOn !== "function") return parsed;
  return parsed.filter(kind => {
    if (kind === "gas") return gateOn("livingEconomy.marketGasSurplus") !== false;
    if (kind === "salvage" || kind === "planetary") return gateOn("livingEconomy.marketPiSalvageSurplus") !== false;
    return true;
  });
}

function classify(good, catalog) {
  if (!good) return null;
  if (good.category === catalog.CATEGORY.ORE) return "ore";
  if (catalog.isMineralGood(good)) return "mineral";
  if (good.category === "ice_product") return "ice";
  // Lane A (owner order 7 Dec 2026, item 1/2): gas is a factory input today and never listed; the faction's spare
  // salvage (settled wrecks) and planetary goods (its PI operators) are real stock sources, never minted here.
  if (good.category === "raw_gas") return "gas";
  if (good.category === "salvage") return "salvage";
  if (good.category === "planetary") return "planetary";
  if (good.category === "moon_material") return moon.tierOf(good.name) ? "moon" : null;
  // b22 C3 (#253): an ordinary datacore (the exotic datacore lane) sells from its SALE PILE only.
  if (good.category === "exotic") return good.exoticLane === "datacore" ? "datacore" : null;
  if (policy.FINISHED_GOOD_CATEGORIES.includes(good.category)) return "finished";
  return null;
}

function createFactionMarkets({ state, pool, access, catalog, exchange, employers, accountFor, nowMs,
  treasuryEnabled, surplusEnabled, readBook, balances = [], stations = [], moonPrice = moon.referencePrice,
  brokerFeeCapPercent = 1, surplusAskFloorFactor = 0, brokerBudgetPercent, surplusCategories: allowedCategories = SURPLUS_CATEGORIES,
  // b25 L1: dead-stock markdown (markdown.js), null while livingEconomyDeadStockMarkdownEnabled is off.
  markdown = null,
  // MARKETS LANE D: the bound sell-points API (sellPoints.js), null while its switch is off. Used for the sell-only
  // station allowance of an open ask; the destination itself is chosen by the stage's targets and the freight path.
  sellPoints = null,
  // b27 L7: trade wars (campaigns.js). Default: read from the state the 21-tradeWars stage keeps (null while the
  // switch is off or no campaign state exists), so no caller has to thread it through.
  tradeWars = require("./campaigns").forState(state, nowMs) }) {
  const markets = state.factionMarkets ||= {};
  if (surplusEnabled) knownClean.delete(state);
  markets.relistDurations ||= {};
  const rates = skilledRates();
  // Unit-level default: every kind. The station-trading stage ALWAYS passes the configured list (the configured default is all eight kinds; three are switch-gated).
  const allowed = new Set(surplusCategories(allowedCategories));
  const brokerBudget = createBrokerBudget({ state, nowMs, percent: brokerBudgetPercent });
  const activeByKey = new Map(), openSells = new Map(), ownOrderIDs = new Map(), lastClosedSell = new Map();
  // Market lane B: war asks sit BESIDE the normal SELL_ORDER_CAP. Only asks of a campaign opened with the war
  // order lanes count here; a legacy campaign's asks stay inside the normal cap, exactly as in b27.
  const openWarLaneSells = new Map();
  const indexedRows = new WeakSet();
  // #445: faction sell rows seen by the one index build, in list order, for the disabled-kind sweep.
  const sellRows = [];
  function indexRow(row) {
    if (!row || indexedRows.has(row)) return;
    indexedRows.add(row);
    const factionID = employers.getEmployer(row.corporationID)?.factionID;
    if (!factionID) return;
    const key = keyOf(factionID, row.destinationStationID || row.stationID, row.typeID);
    const status = row.status;
    if (ACTIVE.has(status)) (activeByKey.get(key) || activeByKey.set(key, []).get(key)).push(row);
    if (row.kind !== "sell") return;
    if (status === "open") sellRows.push(row);
    if (row.orderID) (ownOrderIDs.get(factionID) || ownOrderIDs.set(factionID, new Set()).get(factionID)).add(row.orderID);
    if (SELL_ACTIVE.has(status)) openSells.set(factionID, (openSells.get(factionID) || 0) + 1);
    if (SELL_ACTIVE.has(status) && row.tradeWarCampaignID &&
        tradeWars?.state?.campaigns?.[row.tradeWarCampaignID]?.modes?.warLanes === true) {
      openWarLaneSells.set(factionID, (openWarLaneSells.get(factionID) || 0) + 1);
    }
    if (!SELL_ACTIVE.has(status) && row.closedAtMs && !(lastClosedSell.get(key)?.closedAtMs >= row.closedAtMs)) lastClosedSell.set(key, row);
  }
  // Built on the first sale decision, so a review with surplus sales off pays nothing.
  let indexed = false;
  function ensureIndexes() {
    if (indexed) return;
    indexed = true;
    for (const row of exchange.list()) indexRow(row);
  }
  let moonBalances = null;
  // Index metadata once, then read current stock and permissions only for this
  // faction/material. A market await or another offer can change ready stock.
  function moonTotal(factionID, typeID) {
    if (!moonBalances) {
      moonBalances = new Map();
      for (const balance of balances) {
        const good = catalog.getGood(balance.typeID);
        if (good?.category !== "moon_material") continue;
        const id = `${balance.factionID}:${balance.typeID}`;
        if (!moonBalances.has(id)) moonBalances.set(id, []);
        moonBalances.get(id).push(balance);
      }
    }
    return (moonBalances.get(`${factionID}:${typeID}`) || []).reduce((total, row) => total +
      (access.authorizeTransport({ factionID }, Number(row.stationID))
        ? (pool?.available ? pool.available(factionID, typeID, Number(row.stationID)) : row.available) : 0), 0);
  }
  const blockers = markets.blockers ||= {};
  function block(factionID, code, key) {
    const faction = blockers[factionID] ||= {};
    faction[code] = { count: (faction[code]?.count || 0) + 1, lastAtMs: nowMs, key };
    return { changes: 0, handled: true, blocker: code };
  }

  // Q18: review the emergency budget once for each faction touched here.
  const rebalanced = new Set();
  function ensureTreasury(factionID, account) {
    if (!treasuryEnabled || rebalanced.has(factionID)) return;
    rebalanced.add(factionID);
    treasury.rebalance(account, [], nowMs);
  }

  // Every region can draw the wallet, with the emergency budget held aside.
  function spendable(account, regionID) {
    return treasuryEnabled ? treasury.spendable(account, regionID) / 100 : Number(account.cashISK || 0);
  }
  function spend(account, regionID, amountISK) {
    if (treasuryEnabled) treasury.spend(account, regionID, Math.round(amountISK * 100));
  }

  // The reference a listing starts from: the faction's trade valuation (moving
  // within 0.5-2x the catalog anchor) for minerals and finished goods, the
  // reviewed snapshot price for moon materials.
  // Phantom buy orders (b21): while they are on, a surplus ask never lists below this share of the catalog anchor
  // (0.8 = the local price floor). The valuation can sit at 0.5x the anchor, and the phantom bid ceiling assumes
  // no NPC ask below the floor. 0 (default) leaves the valuation untouched.
  function referenceFor(kind, good, valuation) {
    if (kind === "moon") return moonPrice(good.name);
    if (!(valuation > 0) || !(surplusAskFloorFactor > 0)) return valuation;
    return Math.max(valuation, surplusAskFloorFactor * Number(good.priceAnchor || 0));
  }

  // b25 L1: the lowest reference a listing or reprice may use while markdown is on (markdown.floorReference): 0.5x
  // anchor, the phantom floor and the faction's cost basis after fees (costBasis.js; imported units carry theirs).
  function markdownFloor({ target, good, reference }) {
    const anchor = Number(good.priceAnchor) > 0 ? Number(good.priceAnchor) : reference;
    const basis = accountFor(target.corporationID)?.ledger?.basis?.[`${Number(target.stationID)}:${Number(target.typeID)}`];
    const basisUnitISK = basis?.units > 0 ? Number(basis.costCents || 0) / basis.units / 100 : 0;
    return require("./markdown").floorReference({ anchor, rates, basisUnitISK,
      phantomFloor: surplusAskFloorFactor > 0 ? surplusAskFloorFactor * Number(good.priceAnchor || 0) : 0 });
  }

  // The sell decision for one target. `handled` tells the stage not to try a
  // purchase for it in the same review.
  async function reviewSale({ target, station, good, valuation, available, mineral, ready, localFloor, salePile = 0,
    homeQuotaBlocked = false, ownUseNeed = 0, batchUseNeed = 0 }) {
    ensureIndexes();
    const { factionID, stationID, typeID } = target;
    const key = keyOf(factionID, stationID, typeID);
    const kind = classify(good, catalog);
    const sell = (activeByKey.get(key) || []).find(row => row.kind === "sell");
    const employer = employers.getEmployer(target.corporationID);
    if (kind === "ore") return { changes: 0, handled: false };
    // LANE D: over the pirate faction's home share, this home target lists nothing and gives up its open ask (the same
    // free cancel a disallowed kind gets); the goods are carried to a sell point instead. Purchases are untouched.
    // AD integration (coord ruling 9 Dec): the lane-A surplus kinds are exempt - their home ask stays (the freight
    // keeps their own-factory need, so what lists is true surplus), which is what keeps them selling at all.
    if (homeQuotaBlocked && kind !== "gas" && kind !== "salvage" && kind !== "planetary") {
      if (sell && ["open", "cancelling"].includes(sell.status)) { await exchange.cancel(sell.orderID); return { changes: 1, handled: true }; }
      return { changes: 0, handled: false };
    }
    // Section 4 (Market FINAL, 9 Nov): a kind the owner has not enabled is treated like an unlisted good: an open
    // ask of it is cancelled (free), nothing new lists. [] therefore cancels and lists nothing.
    if (kind && !allowed.has(kind)) {
      if (sell && ["open", "cancelling"].includes(sell.status)) { await exchange.cancel(sell.orderID); return { changes: 1, handled: true }; }
      return { ...block(factionID, "CATEGORY_NOT_ENABLED", key), handled: false };
    }
    if (!kind) {
      if (sell && ["open", "cancelling"].includes(sell.status)) { await exchange.cancel(sell.orderID); return { changes: 1, handled: true }; }
      return { ...block(factionID, "NOT_ALLOWLISTED", key), handled: false };
    }
    let floor, protectedQuantity, surplus;
    if (kind === "mineral" || kind === "ice") {
      floor = localFloor;
      protectedQuantity = Math.ceil(localFloor * 5 / 3);
      surplus = Math.min(Math.max(0, available - protectedQuantity),
        mineral ? Math.max(0, ready - Math.ceil(mineral.sellFloor * 5 / 3)) : 0);
    } else if (kind === "datacore") {
      // The keep rule: only the sale pile is surplus. Everything else is held for invention bills. The sale pile can
      // be larger than what is on hand (a bill may have used some), so it never lists more than `available`.
      floor = 0;
      surplus = Math.max(0, Math.min(available, Math.floor(Number(salePile) || 0)));
      protectedQuantity = available - surplus;
    } else if (kind === "gas" || kind === "salvage" || kind === "planetary") {
      // Lane A (owner Q6, 7 Dec 2026: surplus only): the faction keeps what its own factories need at this station
      // and sells only what is above that. Gas keeps twice the gasHarvestingDemand own-need target (factory-input
      // plans plus usage/burst reserves) so the next batch is never sold from under a factory; salvage and planetary
      // goods keep their own factory-input need itself. A fully supplied bill still waiting for a slot has no plan
      // row, so its uncovered input bill is kept ON TOP of the band (C2; sideSurplusFreight.sellable holds it the
      // same way). Stock sources are real (gas harvesting, settled wrecks, the faction's PI operators); this path
      // never creates goods.
      const needed = Math.max(0, Math.ceil(Number(ownUseNeed) || 0));
      const billKeep = kind === "gas" ? 0 : Math.max(0, Math.ceil(Number(batchUseNeed) || 0));
      const keep = Math.max(Math.ceil(localFloor * 5 / 3), kind === "gas" ? needed * 2 : needed) + billKeep;
      // C1 (final review 9 Dec): the cancel floor is the band floor or the 1x own need, never the full keep. An ask
      // listed down to the exact keep would cancel on the next consumption or internal haul and pay a new broker fee
      // to relist (the b21 rule, 21-stationTrading.js:321-323); gas keeps its [1x, 2x] need band as hysteresis.
      floor = Math.max(localFloor, needed);
      protectedQuantity = keep;
      surplus = Math.max(0, available - protectedQuantity);
    } else if (kind === "finished") {
      const spareKeep = policy.SPARE_FIT_KEEP_MULTIPLIER * (target.spareFitQuantity || 0);
      floor = Math.max(localFloor, spareKeep);
      protectedQuantity = Math.max(Math.ceil(localFloor * 5 / 3), spareKeep);
      surplus = Math.max(0, available - protectedQuantity);
    } else {
      const quota = moon.quotaFor(good.name), total = moonTotal(factionID, typeID);
      floor = localFloor;
      surplus = Math.min(Math.max(0, available - Math.ceil(localFloor * 5 / 3)), Math.max(0, total - quota));
      protectedQuantity = available - surplus;
    }
    // b29 #593-B ping-pong guard: a type this faction bought cross-faction for this station in the last 7 world days
    // does not list here as surplus (rows exist only after a cross-faction pick-up; an open ask keeps its rules).
    if (!sell && require("./crossFactionTrade").recentlyBought(state, factionID, stationID, typeID, nowMs)) {
      return { ...block(factionID, "CROSS_FACTION_BOUGHT", key), handled: false };
    }
    const baseReference = referenceFor(kind, good, valuation);
    // b27 L7 (review must-fix 3): a basket type of an open undercut campaign in this region uses the campaign price
    // and NOT markdown (exactly one applies); its 50% floor is taken from baseReference (un-marked-down).
    const warLine = tradeWars ? tradeWars.lookup(factionID, station.regionID, typeID, "undercut") : null;
    // Market lane B: `bestBid` is the best regional bid INCLUDING phantom bids (campaigns.js bestRegionalBid);
    // the campaign's bidFloor mode lifts the war ask above it x1.02, closing the buy-cheap -> sell-to-phantom loop.
    // Market lane D: a war ask lists only at the station the faction should sell at (sellPoints.sellStationFor;
    // empires and the lane-D switch off return this same station, so nothing moves today). A review at any other
    // station leaves war pricing to that station's own review. An ask already open at the old station is NOT
    // cancelled here: it keeps its war price until that station's normal reprice/cancel path touches it (the
    // switch-flip residual in RV-markets-B R5; the player-visible listing path is the one this wiring owns).
    // Root fix F3: `ownTradeID` names the EXISTING ask being reviewed (null on the listing path), so the engine can
    // add that ask's own reservation back to the room instead of quoting null and letting the reprice move it off
    // the war price. See campaigns.js undercut().
    const warPrice = (book, ownTradeID = null) => {
      if (!warLine) return null;
      const sellStationID = Number(require("./sellPoints").sellStationFor(factionID, good, {
        root: state, config: require("../../config"), stationID, regionID: station.regionID, nowMs,
      })) || Number(stationID);
      if (sellStationID !== Number(stationID)) return null;
      return tradeWars.undercut({ factionID, regionID: station.regionID, typeID, baseReference, ownTradeID,
        enemyAsk: require("./campaigns").lowestEnemyAsk(book, warLine.campaign.enemyFactionID, employers.getEmployer),
        bestBid: require("./campaigns").bestRegionalBid(book) });
    };
    // b25 L1: while markdown is on, the marked-down level and the cost-basis floor feed the REFERENCE; the normal
    // buy-back, bid-floor, under-bid and band rules below still run on it at every listing and reprice.
    const markdownFloorRef = markdown && !warLine && baseReference > 0 ? markdownFloor({ target, good, reference: baseReference }) : 0;
    // The 2x band stays measured against the normal reference (baseReference === reference while markdown is off).
    const reference = markdownFloorRef ? markdown.reference(key, baseReference, markdownFloorRef) : baseReference;
    if (sell) {
      if (!["open", "cancelling"].includes(sell.status)) return { changes: 0, handled: true };
      const belowFloor = kind === "datacore" ? false : kind === "mineral" || kind === "ice" ? available < floor || !mineral || ready < mineral.sellFloor
        : kind === "moon" ? available < floor || moonTotal(factionID, typeID) < moon.quotaFor(good.name) : available < floor;
      // LANE D: an open ask at one of the faction's sell points is authorized there (sell-only address).
      const stationAllowed = access.authorize(employers.getEmployer(sell.corporationID), sell.stationID) ||
        Boolean(sellPoints?.enabled && sellPoints.isSellPoint(factionID, sell.stationID));
      if (belowFloor || !stationAllowed) {
        await exchange.cancel(sell.orderID); return { changes: 1, handled: true };
      }
      if (!(reference > 0) || sell.status !== "open") return { changes: 0, handled: true };
      const book = await readBook(station.regionID, typeID);
      if (!book) return block(factionID, "BOOK_BUDGET", key);
      const buyBack = pricing.buyBackPrice({ asks: book.sells || [], stationID, reference,
        ownFaction: order => isOwn(factionID, order) });
      // b27 L7: inside an undercut campaign the buy-back floor is waived (the campaign gives value up on purpose,
      // within its budget); the deep-bid floor below still holds. F3: the live ask's own reservation counts as room.
      const war = warPrice(book, sell.tradeID);
      // A real ask supplies the buy-back floor. Every price change still waits
      // for the owner's daily, fee-worthy rule, including a raised floor.
      const minimum = war || buyBack.basis === "reference" ? 0 : pricing.minimumAsk(buyBack.price, rates, sell.remainingQuantity);
      const unguarded = war ? Math.round(war.reference * 100) / 100
        : pricing.desiredAsk({ reference, buyBack: buyBack.price, rates, quantity: sell.remainingQuantity });
      // b24 hotfix: never reprice below the region's best deep non-phantom bid x 1.02.
      const floorByBid = pricing.bidFloor(book.buys, { askValueISK: unguarded * sell.remainingQuantity });
      const desired = Math.max(unguarded, floorByBid);
      // b24 hotfix: an open ask under a standing bid can be bought and resold into that bid right now, so it is
      // replaced at once (no daily interval, no gain test); the relist fee is still gated by the budget below.
      const underBid = floorByBid > 0 && sell.price < floorByBid / pricing.BID_FLOOR_MULTIPLIER;
      // b25 L1 dead-stock markdown: an ask idle for 7 days steps its reference ~10% down. The next price comes from
      // the same pricing (buy-back test, deep-bid floor x 1.02, band) on that reference; cancel now, the next review
      // relists through the normal listing path. Not while the ask sits under a bid (that path replaces it below).
      if (markdown && !underBid && markdownFloorRef) {
        const entry = markdown.observe(key, sell);
        const nextReference = markdown.idleDue(entry) ? markdown.nextReference(reference, markdownFloorRef) : null;
        if (nextReference !== null) {
          const nextBuyBack = pricing.buyBackPrice({ asks: book.sells || [], stationID, reference: nextReference,
            ownFaction: order => isOwn(factionID, order) });
          const nextUnguarded = pricing.desiredAsk({ reference: nextReference, buyBack: nextBuyBack.price, rates, quantity: sell.remainingQuantity });
          const next = Math.max(nextUnguarded, pricing.bidFloor(book.buys, { askValueISK: nextUnguarded * sell.remainingQuantity }));
          if (next < Number(sell.price) - 0.005 && !pricing.aboveBand({ price: next, reference: baseReference })) {
            const account = accountFor(target.corporationID);
            if (!account) return { changes: 0, handled: true };
            ensureTreasury(factionID, account);
            const markdownDay = brokerBudget.dayFor(factionID, spendable(account, station.regionID));
            if (brokerBudget.left(markdownDay) < Math.max(100, next * sell.remainingQuantity * rates.broker)) {
              return block(factionID, "BROKER_DAILY_BUDGET", key);
            }
            const from = sell.price;
            markdown.step(entry, nextReference);
            await exchange.cancel(sell.orderID);
            markets.markdownSteps = Number(markets.markdownSteps || 0) + 1;
            require("../../utils/logger").info(`[FactionMarkets] markdown faction=${factionID} station=${stationID} type=${typeID} ` +
              `from=${from} to=${next} reference=${nextReference} level=${entry.level} remaining=${sell.remainingQuantity}`);
            return { changes: 1, handled: true, repriced: "markdown", price: next };
          }
        }
      }
      // #355: an outlier buy-back floor leaves the open offer as it is; no relist at an absurd price.
      if (pricing.aboveBand({ price: desired, reference: baseReference })) {
        const code = pricing.aboveBand({ price: unguarded, reference: baseReference }) ? "PRICE_ABOVE_BAND" : "BID_FLOOR_ABOVE_BAND";
        // Review FIX 1: an ask UNDER such a bid must not stay listed: cancel it (free, no relist), then block.
        if (underBid) { await exchange.cancel(sell.orderID); return { ...block(factionID, code, key), changes: 1 }; }
        return block(factionID, code, key);
      }
      const decision = underBid ? { reprice: true, reason: "below-bid" }
        : pricing.shouldReprice({ current: sell.price, desired, minimum, remaining: sell.remainingQuantity,
          rates, lastPricedAtMs: sell.createdAtMs, nowMs });
      if (!decision.reprice) return { changes: 0, handled: true };
      // b22 C3: a reprice is cancel + relist = a new broker fee, so it is gated by the same daily budget. Without
      // room for the relist fee the open ask stays as it is (a cancel the faction cannot relist would leave no ask).
      const repriceAccount = accountFor(target.corporationID);
      if (!repriceAccount) return { changes: 0, handled: true };
      ensureTreasury(factionID, repriceAccount);
      const repriceDay = brokerBudget.dayFor(factionID, spendable(repriceAccount, station.regionID));
      if (brokerBudget.left(repriceDay) < Math.max(100, desired * sell.remainingQuantity * rates.broker)) {
        return block(factionID, "BROKER_DAILY_BUDGET", key);
      }
      // Cancel now; the next review relists at the new price on a fresh order.
      await exchange.cancel(sell.orderID);
      return { changes: 1, handled: true, repriced: decision.reason };
    }
    // b25 L1: nothing listed and nothing left to list: the next surplus here lists at the normal price.
    if (!(surplus > 0)) { markdown?.clear(key); return { changes: 0, handled: false }; }
    if (kind === "moon" && !(reference > 0)) return block(factionID, "MOON_PRICE_UNREVIEWED", key);
    const book = await readBook(station.regionID, typeID);
    if (!book) return block(factionID, "BOOK_BUDGET", key);
    if (kind === "moon") {
      available = pool?.available ? pool.available(factionID, typeID, stationID) : available;
      surplus = Math.min(Math.max(0, available - Math.ceil(localFloor * 5 / 3)),
        Math.max(0, moonTotal(factionID, typeID) - moon.quotaFor(good.name)));
      protectedQuantity = available - surplus;
      if (!(surplus > 0)) return { changes: 0, handled: false };
    }
    const buyBack = pricing.buyBackPrice({ asks: book.sells || [], stationID, reference,
      ownFaction: order => isOwn(factionID, order) });
    // Owner rule 7 Nov 2026: faction trades are real orders. A player's standing buy order here
    // that pays at least what a listing would ask is a real buyer: fill it through the exchange's
    // daemon fill saga (the player's own escrow pays) instead of listing. Never below the
    // listing minimum; the same allowlist, floors and reserve already decided `surplus`.
    const bid = bestPlayerBid({ factionID, stationID, book, reference, buyBack: buyBack.price, surplus });
    if (bid) {
      const filled = await exchange.sellToBid({ corporationID: employer.corporationID, stationID, typeID,
        quantity: bid.quantity, price: bid.price, orderID: bid.orderID, protectedQuantity }, indexRow);
      indexRow(filled);
      if (filled?.status !== "rejected") return { changes: 1, handled: true, price: bid.price, bid: true };
    }
    // A fill opens no order, so the open-ask cap applies only to listing a new ask (Market, 7 Nov).
    // Market lane B: a war ask of a campaign opened with the war order lanes takes its own cap (WAR_ASK_CAP,
    // counted per faction) instead of the normal one; normal asks count the normal cap without those rows.
    if (warLine && warLine.campaign.modes?.warLanes === true) {
      if ((openWarLaneSells.get(factionID) || 0) >= require("./campaigns").TRADE_WAR.WAR_ASK_CAP) {
        return block(factionID, "SELL_ORDER_CAP", key);
      }
    } else if ((openSells.get(factionID) || 0) - (openWarLaneSells.get(factionID) || 0) >= policy.SELL_ORDER_CAP) {
      return block(factionID, "SELL_ORDER_CAP", key);
    }
    // b24 hotfix: never list below the region's best bid x 1.02 (any source), so the ask cannot be bought and
    // resold into a standing bid. book.buys is the book already read: no extra market call.
    // Only deep bids count (pricing.bidFloor), judged against this listing's own value.
    // b27 L7: an undercut campaign lists at its price (buy-back floor waived, bid floor kept), sized to its budget.
    const war = warPrice(book);
    if (war) surplus = Math.min(surplus, war.maxUnits);
    const askFor = count => {
      const unguarded = war ? Math.round(war.reference * 100) / 100
        : pricing.desiredAsk({ reference, buyBack: buyBack.price, rates, quantity: count });
      return Math.max(unguarded, pricing.bidFloor(book.buys, { askValueISK: unguarded * count }));
    };
    let price = askFor(surplus);
    // #355: refuse an absurd buy-back floor before any fee is charged; the same ceiling when the bid floor lifts it.
    if (pricing.aboveBand({ price, reference: baseReference })) {
      const unguarded = pricing.desiredAsk({ reference, buyBack: buyBack.price, rates, quantity: surplus });
      return block(factionID, pricing.aboveBand({ price: unguarded, reference: baseReference }) ? "PRICE_ABOVE_BAND" : "BID_FLOOR_ABOVE_BAND", key);
    }
    // Q17: once an offer here expired unsold, relists run on 90-day orders.
    const closed = lastClosedSell.get(key);
    // b24 B2: an ask the expiry fallback cancelled (an older daemon, or a test-duration run) also ran out unsold.
    const ranOut = closed?.status === "expired" || closed?.status === "cancelled" && closed.closeReason === "expiry-fallback";
    if (ranOut && closed.remainingQuantity > 0) markets.relistDurations[key] = policy.RELIST_DURATION_DAYS;
    const durationDays = markets.relistDurations[key] || policy.ORDER_DURATION_DAYS;
    const account = accountFor(target.corporationID);
    if (!account) return block(factionID, "NO_TREASURY", key);
    ensureTreasury(factionID, account);
    // #355: one listing's broker fee stays within a share of spendable cash. A
    // bigger one is shrunk to fit, or refused when even the 100 ISK minimum fee is over.
    const cash = spendable(account, station.regionID);
    if (cash < 100) return block(factionID, "FACTION_CASH_UNAVAILABLE", key);
    // b22 C3 (#355 proper): ONE daily broker budget per faction, shared with the old sell branch. The listing is cut
    // to what is left of it; under the 100 ISK minimum fee the day is spent (a faction too poor even for one
    // minimum fee is the per-listing cap's case, below).
    const day = brokerBudget.dayFor(factionID, cash);
    const listingCapISK = pricing.feeCapISK({ spendable: cash, percent: brokerFeeCapPercent });
    if (!(brokerBudget.left(day) >= 100) && listingCapISK >= 100) return block(factionID, "BROKER_DAILY_BUDGET", key);
    const capISK = Math.min(listingCapISK, brokerBudget.left(day));
    const feeFor = (unitPrice, count) => Math.max(100, unitPrice * count * rates.broker);
    let quantity = surplus;
    if (feeFor(price, quantity) > capISK) {
      quantity = pricing.maxQuantityWithinFee({ price, quantity, rates, capISK });
      if (quantity > 0) price = askFor(quantity);
      if (!(quantity > 0) || feeFor(price, quantity) > capISK) return block(factionID, "BROKER_FEE_CAP", key);
      if (pricing.aboveBand({ price, reference: baseReference })) return block(factionID, "PRICE_ABOVE_BAND", key);
      block(factionID, "BROKER_FEE_CAP", key);
    }
    // S1: the fee is counted from onCreated (before place()), so a throwing place() still spends the budget.
    const created = brokerBudget.onCreated(factionID, indexRow);
    // b27 L7 (must-fix 1): the given-up value is counted once, keyed by the listing's tradeID, when the exchange
    // creates the row (before place); the row carries the campaign so a close can cancel it.
    const warPerUnitCents = war ? Math.round(baseReference * 100) - Math.round(price * 100) : 0;
    const placed = await exchange.sell({ corporationID: employer.corporationID, stationID, typeID,
      quantity, price, protectedQuantity, durationDays, priceBasis: buyBack.basis, surplusAsk: true,
      ...(war ? { tradeWarCampaignID: war.campaignID, tradeWarPerUnitCents: Math.max(0, warPerUnitCents) } : {}),
      ...(treasuryEnabled ? { treasuryBudget: true } : {}) }, row => {
      created(row);
      if (war && warPerUnitCents > 0 && row?.tradeID) tradeWars.noteListing(war.campaignID, row.tradeID, warPerUnitCents, row.quantity);
    });
    indexRow(placed);
    brokerBudget.count(factionID, placed);
    return { changes: 1, handled: true, price, buyBack };
  }

  // The best player bid at this station the faction may fill: price first, then the lower order id.
  function bestPlayerBid({ factionID, stationID, book, reference, buyBack, surplus }) {
    let best = null;
    for (const bid of book.buys || []) {
      const price = Number(bid.price), open = Number(bid.vol_remaining);
      if (bid.source !== "player" || Number(bid.station_id) !== Number(stationID) || !(price > 0) || !(open > 0) ||
          isOwn(factionID, bid)) continue;
      const quantity = Math.min(surplus, open), minVolume = Math.max(1, Number(bid.min_volume) || 1);
      if (quantity < minVolume && !(open < minVolume && quantity >= open)) continue;
      if (price < pricing.desiredAsk({ reference, buyBack, rates, quantity })) continue;
      const orderID = String(bid.order_id);
      if (!best || price > best.price || price === best.price && orderID < best.orderID) best = { orderID, price, quantity };
    }
    return best;
  }

  // #445: a kind switched off (or never listable) has its open asks cancelled within ONE pass, not only when the
  // round-robin review reaches each target. Reads the rows the pass already indexed (no extra list/DB read), does
  // at most `limit` (32) free cancels, and keeps no state: a restart or the next pass picks up what is left.
  async function sweepDisallowed({ limit = SWEEP_LIMIT, onError, checkpoint } = {}) {
    ensureIndexes();
    let cancelled = 0, attempted = 0, inspected = 0;
    for (const row of sellRows) {
      if (attempted >= limit) break;
      if (row.status !== "open" || !row.orderID) continue;
      inspected++;
      const kind = classify(catalog.getGood(row.typeID), catalog);
      if (kind === "ore" || kind && allowed.has(kind)) continue;
      if (checkpoint) await checkpoint(); // the pass's work budget may stop the sweep between cancels
      attempted++; // a failing cancel still spends the bound, so one bad order cannot make the pass unbounded
      try { await exchange.cancel(row.orderID); cancelled++; }
      catch (error) { if (!onError) throw error; onError(row, error); }
    }
    return { cancelled, attempted, inspected };
  }

  // #451: surplus selling switched OFF (master switch) cancels the open surplus asks: at most `limit` (32) free
  // cancels per pass, no relist, no fee. Legacy-branch asks and player orders are never touched (isSurplusAsk).
  // A cancel returns the unsold units to the faction's station stock once (the exchange's close saga); a datacore
  // sale pile is unchanged (only a fill lowers it). `rows` is the pass's active trade rows, already in memory: no
  // extra list or database read. No state is kept: a restart or the next pass picks up what is left. Once a pass
  // sees no surplus ask in any active state, later passes of this process return at once until surplus is ON again.
  async function sweepSwitchedOff({ rows, limit = SWEEP_LIMIT, onError, checkpoint } = {}) {
    if (surplusEnabled) return { cancelled: 0, attempted: 0, inspected: 0, remaining: 0 };
    if (knownClean.has(state)) return { cancelled: 0, attempted: 0, inspected: 0, remaining: 0, clean: true };
    let cancelled = 0, attempted = 0, inspected = 0, remaining = 0, unowned = 0;
    for (const row of rows || exchange.list()) {
      if (!isSurplusAsk(row) || !SELL_ACTIVE.has(row.status)) continue;
      // R2 (review): a surplus ask whose corporation no longer maps to a faction employer is not cancelled here
      // (only rows a faction owns are), but it keeps the world from being marked clean and is reported.
      if (!employers.getEmployer(row.corporationID)?.factionID) { unowned++; continue; }
      inspected++;
      // reserving/placing: recovery places it first, a later pass cancels it. cancelling: recovery finishes the close.
      if (row.status !== "open" || !row.orderID || attempted >= limit) { remaining++; continue; }
      if (checkpoint) await checkpoint(); // the pass's work budget may stop the sweep between cancels
      attempted++; // a failing cancel still spends the bound
      try { await exchange.cancel(row.orderID); cancelled++; }
      catch (error) { if (!onError) throw error; onError(row, error); }
      if (SELL_ACTIVE.has(row.status)) remaining++;
    }
    if (!remaining && !unowned) knownClean.add(state);
    return { cancelled, attempted, inspected, remaining, unowned };
  }

  function isOwn(factionID, order) {
    return ownOrderIDs.get(factionID)?.has(String(order.order_id)) ||
      employers.getEmployer(Number(order.owner_id))?.factionID === factionID;
  }

  return { classify: good => classify(good, catalog), reviewSale, sweepDisallowed, sweepSwitchedOff, spendable, spend, ensureTreasury,
    treasuryEnabled, surplusEnabled, rates, brokerBudget };
}

module.exports = { createFactionMarkets, classify, isSurplusAsk, surplusCategories, SURPLUS_CATEGORIES, DEFAULT_SURPLUS_CATEGORIES };
