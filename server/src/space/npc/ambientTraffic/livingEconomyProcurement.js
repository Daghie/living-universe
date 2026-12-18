"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");

const log = require("../../../utils/logger");
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const config = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const worldData = require(path.join(__dirname, "../../worldData"));
const { marketDaemonClient } = require(path.join(
  __dirname,
  "../../../services/market/marketDaemonClient",
));
const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const factionAccounts = require(path.join(__dirname, "./livingFactionAccounts"));
const { fundTradingAccount } = require(path.join(__dirname, "./livingStationTradingFunding"));

const ORDER_SOURCE = "living_economy";
// Legacy bids were effectively permanent. #255 Q6: with faction order expiry on,
// new bids last 30 days, like a player's (see livingProcurementJournal expire).
const LEGACY_ORDER_DURATION_DAYS = 3_650;
const ORDER_DURATION_DAYS = 30;
const orderExpiryEnabled = () => gates.isEnabled("livingEconomy.factionOrderExpiry", config);
const WAR_SUBSIDY_RETIRED = true;
// go1q 74 (owner 6 Dec 2026): no dust bids for raw materials. A shortage below one lot rounds UP to
// the lot, never above the station's own target; the lot is the catalog shipment plus a class floor
// in units, m3 and ISK. The wallet rules (per-bid value cap, routine 20% of spendable, per-faction
// 25% of spendable per review) still cap every bid; a clamped bid below the class unit floor is skipped.
const MINIMUM_LOTS = Object.freeze({
  mineral: Object.freeze({ units: 400, m3: 1, isk: 250_000 }),
  ore: Object.freeze({ units: 1_000, m3: 1_000, isk: 250_000 }),
  iceBlock: Object.freeze({ units: 50, m3: 50_000, isk: 1_000_000 }),
  iceProduct: Object.freeze({ units: 1_000, m3: 400, isk: 250_000 }),
  gas: Object.freeze({ units: 100, m3: 1_000, isk: 250_000 }),
  other: Object.freeze({ units: 250, m3: 2.5, isk: 100_000 }),
});
const REVIEW_BUDGET_SHARE = 0.25;
function minimumLotClass(good) {
  const category = String(good && good.category || "");
  if (category === "low_mineral" || category === "high_mineral") return "mineral";
  if (category === "ore") return "ore";
  if (category === "raw_ice") return "iceBlock";
  if (category === "ice_product") return "iceProduct";
  if (category === "raw_gas") return "gas";
  return "other";
}
function minimumLotFloor(good) {
  return MINIMUM_LOTS[minimumLotClass(good)];
}
function minimumLot(good, price) {
  const floor = minimumLotFloor(good);
  const volume = Math.max(0, toFiniteNumber(good && good.volume, 0));
  const unitPrice = Math.max(0.01, toFiniteNumber(price, 0));
  return Math.max(
    1,
    toPositiveInt(good && good.shipmentQuantity, 1),
    floor.units,
    volume > 0 ? Math.ceil(floor.m3 / volume) : 0,
    Math.ceil(floor.isk / unitPrice),
  );
}
function bulkQuantity(shortage, target, lot) {
  const wanted = Math.ceil(Math.max(0, toFiniteNumber(shortage, 0)) / lot) * lot;
  return Math.max(0, Math.min(Math.max(0, toFiniteNumber(target, 0)), wanted));
}
// F1 bounds: legacy/off-main/duplicate/dust withdrawals per review, and orphan station reads.
const LEGACY_WITHDRAWALS_PER_PASS = 8;
const ORPHAN_STATION_READS_PER_PASS = 8;
const ORPHAN_ADOPTIONS_PER_PASS = 8;
// go1q 74 F1: the sweep's own cadence. The economy pulse is 15 s and the procurement stage forces
// its review every pulse, so without its own gate the sweep would run ~40x the design's one pass
// per 10 minutes (8 tracked cancels + 8 station reads).
const LEGACY_WITHDRAW_INTERVAL_MS = 600_000;
// A truncated station answer is followed this many pages within the station read bound.
const ORPHAN_PAGES_PER_STATION = 4;
// Market Phase 2 A1 (owner 15 Nov 2026): pirate factions post the same funded bids at their own
// stations, paid from their real wallet (no allowance, no minting), with a low-sec premium.
const pirateProcurementEnabled = () => gates.isEnabled("livingEconomy.pirateProcurement", config);
const isPirateCorporation = corporationID =>
  require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID)?.pirate === true;
// Market review of A1 (15 Nov 2026): pirates share the one open-order pool and change budget with the empires, so
// they get at most a quarter of each: open pirate bids <= 25% of the order cap (60 of 240), new pirate placements
// <= 25% of the changes per review (10 of 40), reprices of pirate bids included. Empire candidates with priority
// (war) demand are placed first.
const PIRATE_SHARE = 0.25;
function getPirateLimits() {
  return {
    open: Math.max(1, Math.floor(getMaxOrders() * PIRATE_SHARE)),
    placements: Math.max(1, Math.floor(getMaxChanges() * PIRATE_SHARE)),
  };
}
function getPiratePremiumMultiplier() {
  const percent = Math.max(0, Math.min(50,
    toFiniteNumber(config.livingEconomyPirateProcurementPremiumPercent, 10)));
  return 1 + percent / 100;
}
const treasury = require(path.join(__dirname, "../../../_secondary/factionMarkets/treasury"));
const costBasis = require(path.join(__dirname, "../../../_secondary/factionMarkets/costBasis"));
const orderDuration = require(path.join(__dirname, "../../../_secondary/factionMarkets/orderDuration"));

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundMoney(value) {
  return Math.round(toFiniteNumber(value, 0) * 100) / 100;
}

function orderKey(stationID, typeID) {
  return `${Number(stationID)}:${Number(typeID)}`;
}

function ensureProcurementState(economyState) {
  if (!economyState.procurement || typeof economyState.procurement !== "object") {
    economyState.procurement = {};
  }
  if (!economyState.procurement.corporations || typeof economyState.procurement.corporations !== "object") {
    economyState.procurement.corporations = {};
  }
  if (!economyState.procurement.orders || typeof economyState.procurement.orders !== "object") {
    economyState.procurement.orders = {};
  }
  economyState.procurement.lastReviewAtMs = Math.max(
    0,
    toFiniteNumber(economyState.procurement.lastReviewAtMs, 0),
  );
  if (
    !economyState.procurement.lastReviewAtMsByRegion ||
    typeof economyState.procurement.lastReviewAtMsByRegion !== "object"
  ) {
    economyState.procurement.lastReviewAtMsByRegion = {};
  }
  return economyState.procurement;
}

function getStationCorporationID(station) {
  const authored = toPositiveInt(station && station.corporationID, 0);
  if (authored > 0) return authored;
  const row = worldData.getStationByID(station && station.stationID);
  return toPositiveInt(row && (row.corporationID || row.ownerID), 0);
}

function getStartingCapital(station) {
  if (gates.isEnabled("livingEconomy.stationTrading", config)) {
    return toFiniteNumber(config.livingEconomyStationTradingStartingCapitalISK, 50_000_000);
  }
  if (String(station && station.hubTier || "") === "regional") return 20_000_000_000;
  if (["satellite", "border", "resource"].includes(String(station && station.hubTier || ""))) {
    return 5_000_000_000;
  }
  return 2_000_000_000;
}

// #255 owner Q1, 4 October 2026: one opening grant per faction treasury, for
// testing until faction markets are validated. Not behind a feature flag.
function getOpeningGrant() {
  return Math.max(0, toFiniteNumber(config.livingEconomyFactionOpeningGrantISK, 10_000_000_000));
}

// Grants every existing faction account its opening grant once (boot on an
// existing world). Accounts made later receive it at creation instead.
function grantOpeningToExistingAccounts(economyState, nowMs) {
  const procurement = ensureProcurementState(economyState);
  const amount = getOpeningGrant();
  let granted = 0;
  for (const account of Object.values(procurement.factions || {})) {
    if (amount > 0 && treasury.grantOpening(account, amount, nowMs, { existingWorld: true }) > 0) granted += 1;
  }
  return granted;
}

// Owner Q15: migrate claims before the first pulse, even with trading off.
// Money and the pending exchanges' original debit receipts remain untouched.
function migrateTreasuries(economyState) {
  let changed = 0;
  for (const account of Object.values(economyState.procurement?.factions || {})) {
    if (treasury.migrate(account)) changed++;
  }
  if (economyState.factionMarkets?.factoryUse) {
    delete economyState.factionMarkets.factoryUse;
    changed++;
  }
  return changed;
}

function ensureCorporation(economyState, station, nowMs) {
  const procurement = ensureProcurementState(economyState);
  const corporationID = getStationCorporationID(station);
  if (!corporationID) return null;
  if (gates.isEnabled("livingEconomy.stationTrading", config) &&
      !require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID)) return null;
  const shared = factionAccounts.ensureAccount(procurement, corporationID, getStartingCapital(station), nowMs,
    getOpeningGrant());
  const fund = account => {
    if (!require("./factionProductionOwners").getEmployer(corporationID)?.pirate &&
        gates.isEnabled("livingEconomy.stationTrading", config)) {
      fundTradingAccount(account, nowMs, toFiniteNumber(config.livingEconomyStationTradingDailyAllowanceISK, 5_000_000));
    }
    return account;
  };
  if (shared) return fund(shared);
  const key = String(corporationID);
  if (!procurement.corporations[key]) {
    const startingCapitalISK = getStartingCapital(station);
    procurement.corporations[key] = {
      corporationID,
      corporationName: `NPC industrial corporation ${corporationID}`,
      startingCapitalISK,
      cashISK: startingCapitalISK,
      escrowISK: 0,
      spentISK: 0,
      unitsBought: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  }
  return fund(procurement.corporations[key]);
}

function listOpenOrders(economyState) {
  const procurement = ensureProcurementState(economyState);
  return Object.values(procurement.orders).filter((order) => (
    String(order && order.state || "") === "open" &&
    toPositiveInt(order && order.remainingQuantity, 0) > 0
  ));
}

function getReviewIntervalMs() {
  return Math.max(
    60_000,
    toFiniteNumber(config.livingEconomyProcurementReviewSeconds, 600) * 1_000,
  );
}

function getMaxOrders() {
  return Math.max(1, Math.min(250, toPositiveInt(config.livingEconomyMaxProcurementOrders, 48)));
}

function getMaxChanges() {
  return Math.max(
    1,
    Math.min(50, toPositiveInt(config.livingEconomyMaxProcurementChangesPerReview, 8)),
  );
}

function marketCall(method, params, workBudget) {
  const call = () => marketDaemonClient.call(method, params);
  return workBudget && typeof workBudget.waitFor === "function"
    ? workBudget.waitFor(`market.${method}`, call)
    : call();
}

async function reconcileOrder(economyState, order, nowMs, workBudget, journal) {
  return journal.reconcile(order, nowMs);
}

// b22 #362: faction bids at stations that belong to NO planning shard (an old bid at a base that
// stopped being a material/production base, or in a region with no catalog stock) are never in a
// review's station list, so nothing reconciled them. Each review reconciles at most this many of
// them, round-robin by order id, with the same journal.reconcile as an in-shard bid.
const OUTSIDE_SHARD_RECONCILES_PER_PASS = 8;
// Entries looked at per pass that turn out not to be reconcilable (already closed, settling).
const OUTSIDE_SHARD_SKIPS_PER_PASS = 8;
// The outside-shard id list is built by one walk over the bids and reused until it is this old (sim
// ms). A bid only becomes "outside" when a base or shard changes, so a slow rebuild is enough.
const OUTSIDE_SHARD_LIST_TTL_MS = 600_000;

function orderIDCompare(left, right) {
  const a = Number(left), b = Number(right);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b;
  return String(left) < String(right) ? -1 : String(left) > String(right) ? 1 : 0;
}

// Keyed by the orders object, so a reloaded state (new object) rebuilds. Holds the sorted ids of
// open bids outside every shard and the position of the round-robin.
const outsideShardLists = new WeakMap();

function buildOutsideShardList(procurement, planned, nowMs) {
  const ids = [];
  for (const order of Object.values(procurement.orders)) {
    if (String(order && order.state || "") === "open" && !planned.has(Number(order.stationID))) {
      ids.push(String(order.orderID));
    }
  }
  ids.sort(orderIDCompare);
  // Resume after the persisted cursor (the last id visited); unknown or past the end -> the start.
  const cursor = procurement.outsideShardCursor;
  let pos = 0;
  if (cursor !== undefined && cursor !== null) {
    pos = ids.findIndex((id) => orderIDCompare(id, cursor) > 0);
    if (pos < 0) pos = 0;
  }
  const list = { ids, pos, builtAtMs: nowMs };
  outsideShardLists.set(procurement.orders, list);
  return list;
}

async function reconcileOutsideShardBids(economyState, procurement, nowMs, options, journal, isSettlementInFlight, fence = { failed: false }) {
  if (!options.planningStationIDs) return 0;
  let list = outsideShardLists.get(procurement.orders);
  if (!list || nowMs - list.builtAtMs >= OUTSIDE_SHARD_LIST_TTL_MS || nowMs < list.builtAtMs) {
    const planned = typeof options.planningStationIDs === "function"
      ? options.planningStationIDs()
      : options.planningStationIDs;
    list = buildOutsideShardList(procurement, planned, nowMs);
  }
  if (!list.ids.length) return 0;
  const picked = [];
  let skipped = 0;
  const total = list.ids.length;
  for (let looked = 0; looked < total && picked.length < OUTSIDE_SHARD_RECONCILES_PER_PASS; looked += 1) {
    const id = list.ids[(list.pos + looked) % total];
    const order = procurement.orders[id];
    if (order && String(order.state || "") === "open" && !isSettlementInFlight(order)) {
      picked.push(order);
    } else if (++skipped >= OUTSIDE_SHARD_SKIPS_PER_PASS) {
      break;
    }
  }
  if (!picked.length) {
    list.pos = (list.pos + Math.min(total, picked.length + skipped)) % total;
    return 0;
  }
  // Fail closed: a durable fence that reports false or throws means no external step this pass.
  try {
    if (options.checkpoint([]) === false) return 0;
  } catch (error) {
    failItem(economyState, "procurement", { orderID: "outside-shard-fence" }, error, nowMs, options.reportFailure || options.workBudget?.reportFailure);
    return 0;
  }
  const workBudget = options.workBudget;
  let visited = 0, released = 0;
  for (const order of picked) {
    fence.failed = false;
    const index = list.ids.indexOf(String(order.orderID));
    try {
      await reconcileOrder(economyState, order, nowMs, workBudget, journal);
      procurement.outsideShardCursor = String(order.orderID);
      list.pos = (index + 1) % total;
      visited += 1;
      if (String(order.state || "") !== "open") released += 1;
      if (workBudget && typeof workBudget.checkpoint === "function") await workBudget.checkpoint();
    } catch (error) {
      failItem(economyState, "procurement", order, error, nowMs, options.reportFailure || workBudget?.reportFailure);
      // A failed checkpoint stops the pass and the cursor stays on this bid (retried next pass);
      // any other error moves on past it.
      if (fence.failed || (error && error.message === "PROCUREMENT_CHECKPOINT_FAILED")) break;
      procurement.outsideShardCursor = String(order.orderID);
      list.pos = (index + 1) % total;
    }
  }
  if (released > 0) log.info(`[Procurement] outside-shard reconcile visited=${visited} released=${released}`);
  return visited;
}

// Ore an NPC crew has already hauled home but whose market credit has not
// landed yet, keyed station:type. A custody delivery writes its deposit down
// synchronously and the credit happens on the next pulse, so without this a
// review inside that window would place a buy order for ore that is sitting on
// the station's own dock -- the corporation bidding against its own miners.
function buildHeldStockByKey(heldStock) {
  const held = new Map();
  for (const entry of Array.isArray(heldStock) ? heldStock : []) {
    const stationID = toPositiveInt(entry && entry.stationID, 0);
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (!stationID || !typeID || !quantity) continue;
    const key = require("./livingFactionPlanning").inventoryKey(stationID, entry.corporationID, typeID);
    held.set(key, toPositiveInt(held.get(key), 0) + quantity);
  }
  return held;
}

function buildCandidates(stockMap, getStockRow, options = {}) {
  const planning = require("./livingFactionPlanning");
  const candidates = [];
  const heldByKey = buildHeldStockByKey(options.heldStock);
  const stations = Array.isArray(options.stations)
    ? options.stations
    : catalog.STATIONS;
  const priorityByKey = new Map();
  const priorityOldestByKey = new Map();
  // Only the bid review asks for pirate stations; the miner-shortage half (listOreShortages) keeps
  // leaving them out, so pirate mining is not driven from here.
  const includePirates = options.includePirates === true;
  for (const requirement of Array.isArray(options.priorityRequirements)
    ? options.priorityRequirements
    : []) {
    // #254/#264 owner, 3 October 2026: strategic floors only block selling.
    // Internal reserve placement must never acquire market purchasing priority.
    if (requirement.demandClass === "reserve") continue;
    const stationID = toPositiveInt(requirement && requirement.stationID, 0);
    const typeID = toPositiveInt(requirement && requirement.typeID, 0);
    const quantity = toPositiveInt(requirement && requirement.remainingQuantity, 0);
    const good = catalog.getGood(typeID);
    if (!stationID || !quantity || !catalog.isProcurementGood(good)) continue;
    const key = planning.inventoryKey(stationID, requirement.corporationID, typeID);
    priorityByKey.set(key, toPositiveInt(priorityByKey.get(key), 0) + quantity);
    const createdAtMs = toPositiveInt(requirement.demandCreatedAtMs, 0);
    if (
      createdAtMs > 0 &&
      (
        !priorityOldestByKey.has(key) ||
        createdAtMs < priorityOldestByKey.get(key)
      )
    ) {
      priorityOldestByKey.set(key, createdAtMs);
    }
  }
  for (const station of stations) {
    const corporationID = getStationCorporationID(station);
    const pirate = corporationID > 0 && isPirateCorporation(corporationID);
    if (!corporationID || (pirate && !includePirates)) continue;
    for (const good of catalog.PROCUREMENT_INPUT_GOODS) {
      try {
        const target = catalog.getTargetQuantity(station, good);
        // Pirate bids follow the ordinary shortage rule only: priority (war) demand would lift the
        // 20% cash rule and add the war premium, which stay empire-only.
        const priorityDemandUnits = pirate ? 0 : toPositiveInt(
          priorityByKey.get(planning.inventoryKey(station.stationID, corporationID, good.typeID)),
          0,
        );
        if (target <= 0 && priorityDemandUnits <= 0) continue;
        const row = getStockRow(stockMap, station.stationID, good.typeID);
        // Stock on the seed row, plus ore already delivered here and awaiting its
        // credit. Held stock is spent before the market is asked for any.
        const heldUnits = toPositiveInt(
          heldByKey.get(planning.inventoryKey(station.stationID, corporationID, good.typeID)),
          0,
        );
        const current = toPositiveInt(row && row.quantity, 0) + heldUnits;
        const normalShortage = Math.max(0, target - current);
        const priorityShortage = Math.max(0, priorityDemandUnits - current);
        const shortage = Math.max(normalShortage, priorityShortage);
        const shortageRatio = shortage / Math.max(1, target, priorityDemandUnits);
        if (
          shortage <= 0 ||
          (priorityShortage <= 0 && shortageRatio < 0.15)
        ) continue;
        candidates.push({
          station,
          corporationID,
          pirate,
          good,
          current,
          target,
          shortage,
          shortageRatio,
          priorityDemandUnits,
          priorityShortage,
          priorityOldestAtMs: toPositiveInt(
            priorityOldestByKey.get(planning.inventoryKey(station.stationID, corporationID, good.typeID)),
            0,
          ),
          score:
            (priorityShortage > 0 ? 1_000_000_000 : 0) +
            (shortageRatio * 100) +
            (String(station.hubTier || "") === "regional" ? 20 : 0) +
            (String(station.archetype || "").includes("assembly") ? 10 : 0),
        });
      } catch (error) {
        failItem(options.economyState || {}, "procurement", { stationID: station.stationID, typeID: good.typeID }, error, options.nowMs || simNow(), options.reportFailure || options.workBudget?.reportFailure);
      }
    }
  }
  candidates.sort((left, right) => right.score - left.score);
  const claimed = new Set();
  const ordersByPool = new Map((options.openOrders || []).map(order => [
    planning.inventoryKey(order.stationID, order.corporationID, order.typeID), order,
  ]));
  const byStationID = new Map();
  for (const candidate of candidates) {
    const poolKey = planning.inventoryKey(candidate.station.stationID, candidate.corporationID, candidate.good.typeID);
    const open = ordersByPool.get(poolKey);
    if (open && Number(open.stationID) !== Number(candidate.station.stationID)) continue;
    if (claimed.has(poolKey)) continue;
    claimed.add(poolKey);
    const key = String(candidate.station.stationID);
    if (!byStationID.has(key)) byStationID.set(key, []);
    byStationID.get(key).push(candidate);
  }
  const stationQueues = [...byStationID.values()].sort((left, right) => (
    toFiniteNumber(right[0] && right[0].score, 0) -
    toFiniteNumber(left[0] && left[0].score, 0)
  ));
  const interleaved = [];
  let remaining = stationQueues.reduce((sum, queue) => sum + queue.length, 0);
  while (remaining > 0) {
    for (const queue of stationQueues) {
      if (queue.length <= 0) continue;
      interleaved.push(queue.shift());
      remaining -= 1;
    }
  }
  return interleaved;
}

// The mining-resource half of the same shortage computation, for the half of
// the loop that answers a raw ore/ice shortage by sending a miner rather than
// by bidding on the market.
//
// It is deliberately the *same* `buildCandidates` call the review makes rather
// than a second shortage rule: `listUncreditedCustodyStock` is already
// subtracted there, so a corporation cannot ask its miners for ore its miners
// have already landed on the dock. Filtering afterwards costs one pass over a
// list that is stations x six goods long.
function listOreShortages(stockMap, getStockRow, options = {}) {
  return buildCandidates(stockMap, getStockRow, options)
    .filter((candidate) => (
      candidate &&
      candidate.good &&
      catalog.isMiningResourceGood(candidate.good) &&
      candidate.shortage > 0
    ))
    .map((candidate) => ({
      stationID: toPositiveInt(candidate.station.stationID, 0),
      systemID: toPositiveInt(candidate.station.systemID, 0),
      corporationID: candidate.corporationID,
      factionID: toPositiveInt(candidate.station.factionID, 0),
      resourceFamily: catalog.miningResourceFamily(candidate.good) || "ore",
      oreTypeID: toPositiveInt(candidate.good.typeID, 0),
      oreTypeName: String(candidate.good.name || candidate.good.typeID),
      shortage: candidate.shortage,
      target: candidate.target,
      current: candidate.current,
      shortageRatio: candidate.shortageRatio,
    }));
}

function getWarPremiumMaxMultiplier() {
  return Math.max(
    1,
    Math.min(
      3,
      toFiniteNumber(
        config.livingEconomyProcurementWarPremiumMaxPercent,
        150,
      ) / 100,
    ),
  );
}

function getBestAskPrice(book) {
  const sells = (Array.isArray(book && book.sells) ? book.sells : [])
    .map((row) => toFiniteNumber(row && row.price, 0))
    .filter((price) => price > 0);
  return sells.length > 0 ? Math.min(...sells) : 0;
}

function applyWarPremium(competitivePrice, candidate, book, nowMs) {
  // Replacement-priority input shortages bid loudly: the longer the demand
  // has waited, the closer the bid climbs toward the capped premium over the
  // anchor price. This is deliberately player-visible — supplying the war
  // effort should pay. The bid never undercuts the competitive book price,
  // and never crosses the best ask: paying more than the good can be bought
  // for locally would be a riskless same-station arbitrage faucet.
  const maxMultiplier = getWarPremiumMaxMultiplier();
  if (
    maxMultiplier <= 1 ||
    toPositiveInt(candidate && candidate.priorityShortage, 0) <= 0
  ) {
    return competitivePrice;
  }
  const anchor = toFiniteNumber(
    candidate.good && candidate.good.priceAnchor,
    0,
  );
  if (anchor <= 0) return competitivePrice;
  const oldestAtMs = toPositiveInt(candidate.priorityOldestAtMs, 0);
  const ageHours = oldestAtMs > 0
    ? Math.max(0, (nowMs - oldestAtMs) / 3_600_000)
    : 0;
  // Linear ramp: reaches the full premium after 48 wall-clock hours of
  // unmet demand.
  const rampRatio = Math.min(1, ageHours / 48);
  const premium = 1 + ((maxMultiplier - 1) * rampRatio);
  let premiumPrice = Math.round(anchor * premium * 100) / 100;
  const bestAsk = getBestAskPrice(book);
  if (bestAsk > 0) {
    premiumPrice = Math.min(
      premiumPrice,
      Math.round(bestAsk * 0.98 * 100) / 100,
    );
  }
  return Math.max(competitivePrice, premiumPrice);
}

// A pirate bid pays the premium over the price an empire bid would pay there, but never 98% of the
// best ask or more: paying more than the good sells for would be a same-region buy-and-resell faucet.
function applyPiratePremium(competitivePrice, candidate, book) {
  if (!candidate || candidate.pirate !== true) return competitivePrice;
  let price = Math.round(competitivePrice * getPiratePremiumMultiplier() * 100) / 100;
  const bestAsk = getBestAskPrice(book);
  if (bestAsk > 0) price = Math.min(price, Math.round(bestAsk * 0.98 * 100) / 100);
  return Math.max(competitivePrice, price);
}

function computeCompetitivePrice(book, good) {
  const buys = (Array.isArray(book && book.buys) ? book.buys : [])
    .filter((row) => String(row && row.source || "").toLowerCase() !== ORDER_SOURCE)
    // Phantom (system-funded) bids sit far below player prices on purpose; pricing a faction bid
    // 0.25% over one would drag every faction bid at that station down to it.
    .filter((row) => String(row && row.seed_source || "").toLowerCase() !== "phantom")
    .map((row) => toFiniteNumber(row && row.price, 0))
    .filter((price) => price > 0);
  const sells = (Array.isArray(book && book.sells) ? book.sells : [])
    .map((row) => toFiniteNumber(row && row.price, 0))
    .filter((price) => price > 0);
  const bestBuy = buys.length > 0 ? Math.max(...buys) : 0;
  const bestAsk = sells.length > 0 ? Math.min(...sells) : 0;
  let desired = bestBuy > 0
    ? bestBuy * 1.0025
    : bestAsk > 0
      ? bestAsk * 0.82
      : toFiniteNumber(good && good.priceAnchor, 1);
  if (bestAsk > 0) {
    desired = Math.min(desired, bestAsk * 0.98);
  }
  // b24 (market review, ruling B): never above max(anchor, 0.98 x the lowest NON-PLAYER ask in the region). Following
  // a player bid x1.0025 without a cap let one baiting bid (1 unit at 50x anchor, with or without the player's own
  // matching ask) lift a funded faction bid to ~50x for up to the order value cap, then the player sold into it.
  // Non-player asks (NPC seed lines, faction surplus asks) keep the scarcity-following: a player can only raise one
  // by buying that stock out. War bids add their own capped premium on top (applyWarPremium).
  const anchor = toFiniteNumber(good && good.priceAnchor, 0);
  if (anchor > 0) {
    const nonPlayerAsks = (Array.isArray(book && book.sells) ? book.sells : [])
      // Sell rows a player cannot place: NPC seed stock and faction (living station) asks.
      .filter((row) => ["seed", "living_station"].includes(String(row && row.source || "").toLowerCase()))
      .map((row) => toFiniteNumber(row && row.price, 0))
      .filter((price) => price > 0);
    const lowestNonPlayerAsk = nonPlayerAsks.length > 0 ? Math.min(...nonPlayerAsks) : 0;
    desired = Math.min(desired, Math.max(anchor, lowestNonPlayerAsk * 0.98));
  }
  return Math.max(0.01, Math.round(desired * 100) / 100);
}

async function cancelOrder(economyState, order, nowMs, workBudget, journal) {
  const settled = await journal.cancel(order, nowMs);
  if (settled) {
    economyState.metrics.procurementOrdersCancelled += 1;
    // Root fix: a closed premium bid gives its unused war-chest hold back at once (adopt is the hourly backstop).
    if (order?.tradeWar?.campaignID) {
      require("../../../_secondary/factionMarkets/campaigns").forState(economyState, nowMs)?.releasePremiumOrder(order);
    }
  }
  return settled;
}

function applyWarSubsidy(economyState, corporation, requiredISK, nowMs) {
  // #255 owner Q2, 4 October 2026: the war subsidy is turned off. It created
  // money from nothing; war orders now spend existing cash only. Totals paid
  // before stay on the account and in the ledger's warSubsidy source.
  if (WAR_SUBSIDY_RETIRED) return 0;
  if (gates.isEnabled("livingEconomy.stationTrading", config)) return 0;
  // Replacement-priority procurement must never die for lack of simulated
  // cash: an explicit unlimited subsidy covers the difference. There is no
  // finite treasury debited behind it — NPC procurement funding is simulated
  // (accepted design decision, 2026-07-26).
  const shortfall = roundMoney(
    Math.max(0, requiredISK - toFiniteNumber(corporation.cashISK, 0)),
  );
  if (shortfall <= 0) return 0;
  factionAccounts.recordFunding(corporation, shortfall, nowMs, "replacement procurement shortfall");
  corporation.cashISK = roundMoney(corporation.cashISK + shortfall);
  corporation.warSubsidyISK = roundMoney(
    toFiniteNumber(corporation.warSubsidyISK, 0) + shortfall,
  );
  corporation.updatedAtMs = nowMs;
  economyState.metrics.procurementWarSubsidyISK = roundMoney(
    toFiniteNumber(economyState.metrics.procurementWarSubsidyISK, 0) +
      shortfall,
  );
  return shortfall;
}

// b27 L7 review must-fix: an existing bid in a campaign basket gets the campaign tag (once; a tag already there stays).
function tagExistingForTradeWar(existing, warPremium) {
  if (!existing || !warPremium || existing.tradeWar) return false;
  existing.tradeWar = { ...warPremium.tag };
  return true;
}

// b27 L7: the lowest ask in a procurement book (0 when none), for the trade-war premium's faucet guard.
function bestAskOf(book) {
  const sells = (Array.isArray(book && book.sells) ? book.sells : [])
    .map((row) => toFiniteNumber(row && row.price, 0)).filter((price) => price > 0);
  return sells.length > 0 ? Math.min(...sells) : 0;
}

async function placeOrder(economyState, candidate, price, nowMs, workBudget, journal, reviewBudgets = null) {
  // One station per solar system (owner order 26/28 Nov): a bid is only ever placed at the system's main station.
  if (!require("../../../_secondary/factionMarkets/mainStation").isMainStation(candidate.station.stationID)) return null;
  const corporation = ensureCorporation(economyState, candidate.station, nowMs);
  if (!corporation) return null;
  const warOrder = toPositiveInt(candidate.priorityShortage, 0) > 0;
  const floor = minimumLotFloor(candidate.good);
  const lot = minimumLot(candidate.good, price);
  const maxOrderValue = (String(candidate.station.hubTier || "") === "regional"
    ? 100_000_000
    : 25_000_000) * (warOrder ? 4 : 1);
  // War orders are sized at the priority shortage only: premium pricing must
  // not spill onto routine restock volume, which the ordinary path buys at
  // competitive prices on later reviews. go1q 74: both lanes round a small
  // shortage up to one lot; war demand smaller than a lot still buys the lot.
  const shortageBasis = warOrder
    ? toPositiveInt(candidate.priorityShortage, 0)
    : candidate.shortage;
  const targetQuantity = warOrder
    ? bulkQuantity(shortageBasis, Math.max(toPositiveInt(candidate.priorityDemandUnits, 0), lot), lot)
    : bulkQuantity(shortageBasis, candidate.target, lot);
  if (warOrder) {
    const desiredQuantity = Math.max(
      1,
      Math.min(
        targetQuantity,
        Math.floor(maxOrderValue / Math.max(0.01, price)),
      ),
    );
    applyWarSubsidy(
      economyState,
      corporation,
      roundMoney(price * desiredQuantity),
      nowMs,
    );
  }
  // The Q18 emergency reserve is a claim on cash that copying and station
  // trading already leave alone; bids must not escrow it either.
  const availableISK = treasury.spendable(corporation) / 100;
  // go1q 74: per faction and review, new escrow is at most 25% of the spendable at the first
  // placement, so a review full of candidates cannot walk the wallet down to zero.
  let reviewRoomISK = Infinity;
  if (reviewBudgets) {
    const key = String(corporation.factionID || corporation.corporationID || candidate.corporationID);
    let budget = reviewBudgets.get(key);
    if (!budget) {
      budget = { startISK: treasury.spendable(corporation) / 100, usedISK: 0 };
      reviewBudgets.set(key, budget);
    }
    reviewRoomISK = Math.max(0, budget.startISK * REVIEW_BUDGET_SHARE - budget.usedISK);
  }
  const maximumByBudget = Math.floor(
    Math.min(
      maxOrderValue,
      availableISK * (warOrder ? 1 : 0.2),
      reviewRoomISK,
    ) / Math.max(0.01, price),
  );
  const quantity = Math.max(0, Math.min(targetQuantity, maximumByBudget));
  // A clamp below the class unit floor (when it is not the whole target) is dust: no bid.
  if (quantity > 0 && quantity < floor.units && quantity < targetQuantity) return null;
  if (quantity <= 0) return null;
  const escrowISK = roundMoney(price * quantity);
  if (escrowISK > availableISK) return null;
  // Root fix (coord, 8 Dec): a premium bid holds its premium exposure (premium price - base price) x quantity in
  // the faction's war chest BEFORE the order reaches the market. No room in the chest = no premium bid at all;
  // the hold is confirmed onto the order id after placement and released if the placement fails.
  let premiumHold = null;
  let warTradeWars = null;
  if (candidate.tradeWarTag?.campaignID) {
    warTradeWars = require("../../../_secondary/factionMarkets/campaigns").forState(economyState, nowMs);
    premiumHold = warTradeWars
      ? warTradeWars.reservePremiumBid(candidate.tradeWarTag.campaignID, price, candidate.tradeWarTag.basePrice, quantity)
      : null;
    if (!premiumHold) return null;
  }
  corporation.updatedAtMs = nowMs;
  const order = {
    corporationID: candidate.corporationID,
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    typeID: candidate.good.typeID,
    typeName: candidate.good.name,
    price,
    enteredQuantity: quantity,
    remainingQuantity: quantity,
    escrowISK,
    state: "open",
    source: ORDER_SOURCE,
    // go1q 74 fix2 (FINAL-74 finding 2): this bid was sized by the lot rules (or is the whole target)
    // even when it sits below the class floor; the sweep must not cancel it as dust. A pre-lot row has
    // no marker and stays dust below the floor.
    lotSized: true,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    // b27 L7: a trade-war premium bid remembers its campaign and the price it would have had without the premium.
    ...(candidate.tradeWarTag ? { tradeWar: { ...candidate.tradeWarTag } } : {}),
  };
  const expiring = orderExpiryEnabled();
  if (expiring) {
    // b24 B2: the economy-clock lifetime (30 days; a TEST-ONLY short duration in a checkout, orderDuration.js).
    order.expiresAtMs = nowMs + orderDuration.lifetimeMs(ORDER_DURATION_DAYS);
    if (orderDuration.testMinutes()) order.testDuration = true;
  }
  const placed = await journal.place({
    owner_id: candidate.corporationID, is_corp: true, wallet_division: 1000,
    station_id: candidate.station.stationID, type_id: candidate.good.typeID,
    price, quantity, min_volume: 1, duration_days: expiring ? ORDER_DURATION_DAYS : LEGACY_ORDER_DURATION_DAYS,
    range_value: -1, bid: true, source: ORDER_SOURCE,
  }, order);
  if (premiumHold && warTradeWars) {
    if (placed) warTradeWars.confirmPremiumBid(premiumHold, placed.orderID);
    else warTradeWars.releasePremiumBid(premiumHold);
  }
  if (placed && reviewBudgets) {
    const key = String(corporation.factionID || corporation.corporationID || candidate.corporationID);
    const budget = reviewBudgets.get(key);
    if (budget) budget.usedISK = roundMoney(budget.usedISK + escrowISK);
  }
  return placed;
}

async function repriceOrder(economyState, order, desiredPrice, nowMs, workBudget, options = {}, journal) {
  const oldPrice = toFiniteNumber(order.price, 0);
  if (oldPrice <= 0 || Math.abs(desiredPrice - oldPrice) / oldPrice < 0.025) return false;
  // Cancel durably before replacing on a later review. This avoids changing
  // price while an older fill is still committing against the original escrow.
  return cancelOrder(economyState, order, nowMs, workBudget, journal);
}

// #73: (state, stockMap, dependencies, nowMs), like every other pulse stage. `dependencies` carries
// what used to be the positional getStockRow and addEvent beside the old options object (regionID,
// stations, planningStationIDs, priorityRequirements, heldStock, workBudget, reportFailure,
// forceReview, checkpoint). The old call (state, stockMap, getStockRow, addEvent, nowMs, options)
// is still answered, so a branch written against it keeps working; it is told apart by its
// function in the dependencies position.
async function review(economyState, stockMap, dependencies, nowMs, ...legacyRest) {
  if (typeof dependencies === "function") {
    const [legacyNowMs, legacyOptions] = legacyRest;
    return review(
      economyState,
      stockMap,
      { ...(legacyOptions || {}), getStockRow: dependencies, addEvent: nowMs },
      legacyNowMs,
    );
  }
  const { getStockRow, addEvent, ...options } = dependencies || {};
  if (nowMs === undefined) nowMs = simNow();
  // First, as before: the journal reads economyState.procurement.
  ensureProcurementState(economyState);
  const fence = { failed: false };
  const journal = require(path.join(__dirname, "./livingProcurementJournal")).createProcurementJournal({
    state: economyState,
    // Remembers that a durable fence failed, so the outside-shard cursor does not pass that bid.
    checkpoint: (ids) => {
      try {
        const result = options.checkpoint(ids);
        if (result === false) fence.failed = true;
        return result;
      } catch (error) { fence.failed = true; throw error; }
    },
    call: (method, params) => marketCall(method, params, options.workBudget),
    accountFor: factionAccounts.accountFor,
    reportFailure: options.reportFailure || options.workBudget?.reportFailure,
    orderExpiry: orderExpiryEnabled,
  });
  try {
    return await reviewPass(economyState, stockMap, getStockRow, addEvent, nowMs, options, journal, fence);
  } finally {
    // b21 market reset: one line per faction for bids released as missing from the market.
    journal.flushMissingLog();
  }
}

async function reviewPass(economyState, stockMap, getStockRow, addEvent, nowMs, options, journal, fence) {
  const procurement = ensureProcurementState(economyState);
  await journal.recover(nowMs);
  if (!gates.isEnabled("livingEconomy.procurement", config)) {
    return { reviewed: false, reason: "disabled", changes: 0 };
  }
  const stations = Array.isArray(options.stations)
    ? options.stations
    : catalog.STATIONS;
  const stationIDs = new Set(stations.map((station) => Number(station.stationID)));
  const isSettlementInFlight = (order) => (
    toFiniteNumber(order && order.settlementInFlightAtMs, 0) > 0 &&
    nowMs - toFiniteNumber(order.settlementInFlightAtMs, 0) < 120_000
  );
  const regionKey = options.regionID === undefined || options.regionID === null
    ? "all"
    : String(Number(options.regionID));
  const previousReviewAtMs = toFiniteNumber(
    procurement.lastReviewAtMsByRegion[regionKey],
    regionKey === "all" ? procurement.lastReviewAtMs : 0,
  );
  if (options.forceReview !== true && nowMs - previousReviewAtMs < getReviewIntervalMs()) {
    return { reviewed: false, reason: "not-due", changes: 0 };
  }
  procurement.lastReviewAtMsByRegion[regionKey] = nowMs;
  procurement.lastReviewAtMs = nowMs;
  if (gates.isEnabled("livingEconomy.stationTrading", config)) {
    for (const station of stations) ensureCorporation(economyState, station, nowMs);
    options.checkpoint([]);
  }
  const workBudget = options.workBudget;
  for (const order of Object.values(procurement.orders)) {
    try {
      if (
        String(order.state || "") !== "open" ||
        !stationIDs.has(Number(order.stationID)) ||
        isSettlementInFlight(order)
      ) {
        continue;
      }
      await reconcileOrder(economyState, order, nowMs, workBudget, journal);
      if (workBudget && typeof workBudget.checkpoint === "function") {
        await workBudget.checkpoint();
      }

    } catch (error) {
      failItem(economyState, "procurement", order, error, nowMs, options.reportFailure || workBudget?.reportFailure);
    }
  }

  await reconcileOutsideShardBids(
    economyState, procurement, nowMs, options, journal, isSettlementInFlight, fence,
  );

  const committedOrders = () => Object.values(procurement.orders).filter(order =>
    ["open", "cancelling"].includes(order.state) && order.remainingQuantity > 0);
  const candidates = buildCandidates(stockMap, getStockRow, {
    economyState, nowMs, reportFailure: options.reportFailure, workBudget,
    stations,
    priorityRequirements: options.priorityRequirements,
    heldStock: options.heldStock,
    openOrders: committedOrders(),
    includePirates: pirateProcurementEnabled(),
  });
  const existingByKey = new Map(committedOrders().map(
    (order) => [orderKey(order.stationID, order.typeID), order],
  ));
  const candidateByKey = new Map(candidates.map(
    (candidate) => [orderKey(candidate.station.stationID, candidate.good.typeID), candidate],
  ));
  let changes = 0;
  // b27 L7: the trade-war state (null while the switch is off); a premium bid whose campaign is no longer open is
  // cancelled through this same path (review must-fix 2: no fill after close can pass the budget).
  const tradeWars = require("../../../_secondary/factionMarkets/campaigns").forState(economyState, nowMs);
  const tradeWarEnded = order => Boolean(order.tradeWar) && !(tradeWars && tradeWars.isOpen(order.tradeWar.campaignID));
  // Market lane B: a war-lane campaign's premium bids sit BESIDE the normal procurement order cap, up to
  // WAR_BID_CAP per campaign. Counted once per run from the committed orders; a campaign that did not open
  // with the war lanes keeps the b27 behaviour (its bids stay inside the normal cap).
  const warOpenByCampaign = new Map();
  for (const order of committedOrders()) {
    const campaignID = order.tradeWar?.campaignID;
    if (campaignID) warOpenByCampaign.set(campaignID, (warOpenByCampaign.get(campaignID) || 0) + 1);
  }
  const warLaneFor = campaignID => tradeWars?.state?.campaigns?.[campaignID]?.modes?.warLanes === true;
  const warBidRoom = campaignID => warLaneFor(campaignID) &&
    (warOpenByCampaign.get(campaignID) || 0) < require("../../../_secondary/factionMarkets/campaigns").TRADE_WAR.WAR_BID_CAP;
  for (const order of listOpenOrders(economyState)) {
    try {
      if (changes >= getMaxChanges()) break;
      if (!stationIDs.has(Number(order.stationID))) continue;
      if (!candidateByKey.has(orderKey(order.stationID, order.typeID)) || tradeWarEnded(order)) {
        await cancelOrder(economyState, order, nowMs, workBudget, journal);
        changes += 1;
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
      }

    } catch (error) {
      failItem(economyState, "procurement", order, error, nowMs, options.reportFailure || workBudget?.reportFailure);
    }
  }

  const slots = Math.max(0, getMaxOrders() - committedOrders().length);
  // Candidates with an existing open order are always reviewed so stale
  // war-premium prices are walked back down once the priority demand clears;
  // only NEW placements compete for the bounded slice. Candidates whose
  // priority demand has CLEARED sort first: walking a premium back down must
  // not starve behind active war repricing inside the change budget.
  const existingOrderCandidates = candidates
    .filter((candidate) => (
      existingByKey.has(orderKey(candidate.station.stationID, candidate.good.typeID))
    ))
    .sort((left, right) => (
      Number(toPositiveInt(left.priorityShortage, 0) > 0) -
      Number(toPositiveInt(right.priorityShortage, 0) > 0)
    ));
  let freshCandidates = candidates.filter((candidate) => (
    !existingByKey.has(orderKey(candidate.station.stationID, candidate.good.typeID))
  ));
  const pirateLimits = getPirateLimits();
  let pirateOpen = committedOrders().filter((order) => isPirateCorporation(order.corporationID)).length;
  let pirateChanges = 0;
  if (freshCandidates.some((candidate) => candidate.pirate)) {
    // Only with pirate candidates present (switch on): empire priority candidates first, then the usual order with
    // pirate candidates trimmed to this review's pirate room, so they cannot fill the bounded slice either.
    const room = Math.max(0, Math.min(pirateLimits.placements, pirateLimits.open - pirateOpen));
    const empirePriority = (candidate) => !candidate.pirate && toPositiveInt(candidate.priorityShortage, 0) > 0;
    let pirates = 0;
    freshCandidates = [
      ...freshCandidates.filter(empirePriority),
      ...freshCandidates.filter((candidate) => !empirePriority(candidate) && (!candidate.pirate || pirates++ < room)),
    ];
  }
  // Market lane B (R3): a war-lane campaign's premium basket line keeps its FRESH candidates even when the normal
  // order cap is full (slots = 0), gated by its own campaign room (warBidRoom); every other fresh candidate keeps
  // the normal slots rule. The placement loop still applies the premium hook and the per-campaign bid cap, and
  // placeOrder keeps every cash/lot rule.
  const warBasketFresh = (candidate) => {
    if (!candidate || candidate.pirate) return false;
    const hit = tradeWars?.lookup(candidate.station.factionID, candidate.station.regionID, candidate.good.typeID, "premium");
    return Boolean(hit && warLaneFor(hit.campaign.id) && warBidRoom(hit.campaign.id));
  };
  const warFresh = freshCandidates.filter(warBasketFresh);
  const newOrderCandidates = slots > 0
    ? [...new Set([...freshCandidates.slice(0, Math.max(getMaxChanges() * 2, 16)), ...warFresh])]
    : warFresh;
  const reviewCandidates = [...existingOrderCandidates, ...newOrderCandidates];
  const books = [];
  for (const candidate of reviewCandidates) {
    try {
      books.push({
        candidate,
        book: await marketCall("GetOrders", {
          region_id: toPositiveInt(candidate.station.regionID, catalog.PILOT_REGION_ID),
          type_id: candidate.good.typeID,
        }, workBudget),
      });
      if (workBudget && typeof workBudget.checkpoint === "function") {
        await workBudget.checkpoint();
      }

    } catch (error) {
      failItem(economyState, "procurement", candidate, error, nowMs, options.reportFailure || workBudget?.reportFailure);
    }
  }

  let openCount = committedOrders().length;
  // go1q 74: new escrow per faction per review is capped at 25% of its spendable at the first placement.
  const reviewBudgets = new Map();
  for (const { candidate, book } of books) {
    try {
      const key = orderKey(candidate.station.stationID, candidate.good.typeID);
      const existing = existingByKey.get(key);
      // A pirate bid whose price must come DOWN (an ask appeared under it) is a safety change: neither the
      // pirate share nor the global change budget may hold it back, or an above-ask bid stays exposed for
      // another review. It is not counted in either; the extra work per review is bounded by the open
      // pirate bids (25% of the order cap). Every other change keeps both caps.
      if (changes >= getMaxChanges() && !(candidate.pirate && existing)) continue;
      const basePrice = applyPiratePremium(applyWarPremium(
        computeCompetitivePrice(book, candidate.good),
        candidate,
        book,
        nowMs,
      ), candidate, book);
      // b27 L7 trade wars: the one named premium hook (a basket type of the faction's open campaign in this region).
      // The placed bid keeps { campaignID, basePrice } so a fill counts only the premium against the budget.
      const warPremium = tradeWars && !candidate.pirate ? tradeWars.premium({
        factionID: candidate.station.factionID, regionID: candidate.station.regionID, typeID: candidate.good.typeID,
        price: basePrice, bestAsk: bestAskOf(book),
        openBids: campaignID => warOpenByCampaign.get(campaignID) || 0 }) : null;
      // An EXISTING bid never takes the premium price in place: repriceOrder only cancels it (durably), and the
      // replacement comes from placeOrder, which stores this tag. So every premium-priced bid carries its tag.
      candidate.tradeWarTag = warPremium ? warPremium.tag : null;
      const desiredPrice = warPremium ? warPremium.price : basePrice;
      const pirateSafety = Boolean(candidate.pirate && existing && desiredPrice < toFiniteNumber(existing.price, 0));
      // A war-lane premium bid may open beside the normal change budget too, within its own campaign cap.
      const warPlacement = Boolean(candidate.tradeWarTag?.campaignID && !existing &&
        warBidRoom(candidate.tradeWarTag.campaignID));
      if (changes >= getMaxChanges() && !pirateSafety && !warPlacement) continue;
      if (existing) {
        // b27 L7 review must-fix (coordinator d617d0ef): an existing bid in a campaign's basket carries the campaign
        // tag too, set before any reprice, so a fill on it is counted against the budget by its receipt id whatever
        // path changed it (repriceOrder cancels today; the tag keeps that invariant from being load-bearing). A fill
        // below the tag's basePrice counts 0.
        tagExistingForTradeWar(existing, warPremium);
        // Root fix: an existing bid newly tagged for the war holds its premium exposure from now (best effort;
        // adopt re-reserves from the order row, and a fill beyond the hold is clamped and recorded as overrun).
        if (existing.tradeWar) tradeWars?.reservePremiumOrder(existing);
        if (existing.state === "cancelling" || existing.reconciliationError) continue;
        // Pirate reprices count inside the pirate share of the change budget too (review of A1), except safety ones.
        if (candidate.pirate && !pirateSafety && pirateChanges >= pirateLimits.placements) continue;
        if (await repriceOrder(
          economyState,
          existing,
          desiredPrice,
          nowMs,
          workBudget,
          {
            allowWarSubsidy: toPositiveInt(candidate.priorityShortage, 0) > 0,
            maxOrderValueISK:
              (String(candidate.station.hubTier || "") === "regional"
                ? 100_000_000
                : 25_000_000) * 4,
          },
          journal,
        )) {
          if (pirateSafety) {
            economyState.metrics.procurementPirateSafetyReprices =
              toPositiveInt(economyState.metrics.procurementPirateSafetyReprices, 0) + 1;
          } else {
            changes += 1;
            if (candidate.pirate) pirateChanges += 1;
          }
        }
        continue;
      }
      // Market lane B: a tagged premium bid of a war-lane campaign takes its own per-campaign cap and may
      // open beside the normal order cap; every other candidate keeps the normal cap.
      const warCampaignID = candidate.tradeWarTag?.campaignID;
      if (openCount >= getMaxOrders() && !(warCampaignID && warBidRoom(warCampaignID))) continue;
      if (candidate.pirate && (pirateChanges >= pirateLimits.placements || pirateOpen >= pirateLimits.open)) continue;
      const placed = await placeOrder(economyState, candidate, desiredPrice, nowMs, workBudget, journal, reviewBudgets);
      if (!placed) continue;
      existingByKey.set(key, placed);
      openCount += 1;
      changes += 1;
      if (warCampaignID) warOpenByCampaign.set(warCampaignID, (warOpenByCampaign.get(warCampaignID) || 0) + 1);
      if (candidate.pirate) {
        pirateChanges += 1;
        pirateOpen += 1;
        economyState.metrics.procurementPirateOrdersPlaced =
          toPositiveInt(economyState.metrics.procurementPirateOrdersPlaced, 0) + 1;
        log.info(`[Procurement] pirate bid placed corp=${placed.corporationID} station=${placed.stationID} ` +
          `type=${placed.typeID} qty=${placed.enteredQuantity} price=${placed.price} escrow=${placed.escrowISK}`);
      }
      if (typeof addEvent === "function") {
        addEvent("procurement_order_placed", null, {
          orderID: placed.orderID,
          corporationID: placed.corporationID,
          stationID: placed.stationID,
          typeID: placed.typeID,
          quantity: placed.enteredQuantity,
          price: placed.price,
        }, nowMs);
      }

    } catch (error) {
      failItem(economyState, "procurement", candidate, error, nowMs, options.reportFailure || workBudget?.reportFailure);
    }
  }
  // go1q 74 F1: withdraw off-main/duplicate/orphan/dust bids after the review placed or repriced its own.
  // The pulse stage opts in; a unit test of the review mechanics keeps its own mocked book untouched.
  if (options.withdrawLegacyBids === true) await withdrawLegacyBids(economyState, nowMs, options, journal, workBudget);
  options.checkpoint([]);
  return { reviewed: true, changes, openOrders: listOpenOrders(economyState).length };
}

// go1q 74 F1: withdraw legacy faction BIDS. One open bid per faction/main-station/type; bids at a
// non-main station, orphan rows the economy state does not track (the 1-31 unit Mexallon rows), and
// dust below the class floor are cancelled through the journal, so escrow moves back to the faction
// wallet exactly once and a restart re-drives a "cancelling" row (journal.recover).
const orphanStationCursor = new WeakMap();
function escrowHeldBy(procurement, account) {
  let sum = 0;
  for (const order of Object.values(procurement.orders)) {
    const held = toFiniteNumber(order && order.escrowISK, 0);
    if (held <= 0) continue;
    if (factionAccounts.accountFor(procurement, order.corporationID) === account) sum += held;
  }
  // go1q 74 fix2 (FINAL-74 finding 1): a placement whose PlaceOrder reply was lost has already moved
  // its escrow to the account, and until the replay finishes only the pending intent names it. That
  // money is held, not unattributed: handing it to an unrelated orphan lets the replay record it again
  // and the later fill clamps the account at 0, keeping ISK the faction never escrowed for the orphan.
  for (const intent of Object.values(procurement.pendingPlacements || {})) {
    const order = intent && intent.order;
    const held = toFiniteNumber(order && order.escrowISK, 0);
    if (held <= 0) continue;
    if (factionAccounts.accountFor(procurement, order.corporationID) === account) sum += held;
  }
  return roundMoney(sum);
}
// go1q 74 F1(c): the identity a lost PlaceOrder reply shares with its daemon row. Owner, station,
// type, price and unit count never change on an order, so a match is that placement's own row.
function placementKey(ownerID, stationID, typeID, price, quantity) {
  return `${toPositiveInt(ownerID, 0)}:${toPositiveInt(stationID, 0)}:${toPositiveInt(typeID, 0)}:` +
    `${Math.round(Math.max(0, toFiniteNumber(price, 0)) * 100)}:${toPositiveInt(quantity, 0)}`;
}
async function withdrawLegacyBids(economyState, nowMs, options, journal, workBudget) {
  const procurement = ensureProcurementState(economyState);
  // go1q 74 F1: one sweep per 10 min whatever the review cadence (the stage forces every review).
  // The stamp rides the procurement state, so a restart inside the window keeps the cadence.
  const lastWithdrawAtMs = toFiniteNumber(procurement.lastLegacyWithdrawAtMs, 0);
  if (lastWithdrawAtMs > 0 && nowMs >= lastWithdrawAtMs &&
      nowMs - lastWithdrawAtMs < LEGACY_WITHDRAW_INTERVAL_MS) {
    return { offMain: 0, duplicates: 0, dust: 0, adopted: 0, orphans: 0, noWallet: 0,
      stations: 0, unsupported: 0, cancelled: 0, skipped: true };
  }
  procurement.lastLegacyWithdrawAtMs = nowMs;
  const mainStation = require("../../../_secondary/factionMarkets/mainStation");
  const counts = { offMain: 0, duplicates: 0, dust: 0, adopted: 0, orphans: 0, noWallet: 0, stations: 0, unsupported: 0 };
  let cancelled = 0, adopted = 0;
  const settlementInFlight = (order) => toFiniteNumber(order && order.settlementInFlightAtMs, 0) > 0 &&
    nowMs - toFiniteNumber(order.settlementInFlightAtMs, 0) < 120_000;
  const cancelTracked = async (order, reason) => {
    if (cancelled >= LEGACY_WITHDRAWALS_PER_PASS || settlementInFlight(order)) return false;
    try {
      if (typeof workBudget?.checkpoint === "function") await workBudget.checkpoint();
      const done = await journal.cancel(order, nowMs);
      if (done) { cancelled += 1; counts[reason] += 1; }
      return done;
    } catch (error) {
      failItem(economyState, "procurement", order, error, nowMs, options.reportFailure || workBudget?.reportFailure);
      return false;
    }
  };
  // (a) off-main, (b) duplicate at one main station, (d) dust; adopted rows left open by a restart.
  const groups = new Map();
  for (const order of listOpenOrders(economyState)) {
    if (cancelled >= LEGACY_WITHDRAWALS_PER_PASS) break;
    if (order.adopted === true) { await cancelTracked(order, "orphans"); continue; }
    if (!mainStation.isMainStation(order.stationID)) { await cancelTracked(order, "offMain"); continue; }
    const key = orderKey(order.stationID, order.typeID);
    const list = groups.get(key) || [];
    list.push(order);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (cancelled >= LEGACY_WITHDRAWALS_PER_PASS) break;
    const healthy = list.filter((order) => order.state === "open" && !order.reconciliationError)
      .sort((left, right) => (toPositiveInt(right.remainingQuantity, 0) - toPositiveInt(left.remainingQuantity, 0)) ||
        (Number(left.orderID) - Number(right.orderID)));
    const keeper = healthy[0] || null;
    for (const order of list) {
      if (keeper && order === keeper) continue;
      await cancelTracked(order, "duplicates");
    }
    if (keeper) {
      const floor = minimumLotFloor(catalog.getGood(keeper.typeID));
      // go1q 74 fix2 (FINAL-74 finding 2): dust is a below-floor remainder the sweep may withdraw, not a
      // bid placeOrder itself sized below the floor on purpose (a station target smaller than one lot, or
      // a wallet clamp under the ISK floor). Cancelling those made the next review place the same bid
      // again every 600 s. A lot-sized bid is dust only once a fill has taken it below the floor.
      const belowFloor = toPositiveInt(keeper.remainingQuantity, 0) < floor.units ||
        toFiniteNumber(keeper.escrowISK, 0) < floor.isk;
      const partlyFilled = toPositiveInt(keeper.remainingQuantity, 0) <
        toPositiveInt(keeper.enteredQuantity, 0);
      if (belowFloor && (partlyFilled || keeper.lotSized !== true)) await cancelTracked(keeper, "dust");
    }
  }
  // (c) orphan rows the state never tracked, read from the daemon's own station book (read-only).
  const stations = (Array.isArray(options.stations) ? options.stations : catalog.STATIONS)
    .filter((station) => mainStation.isMainStation(station.stationID))
    .map((station) => Number(station.stationID)).filter((id) => id > 0).sort((a, b) => a - b);
  // F1(c): a row that matches a pending placement is that placement's lost reply. Its replay owns
  // it; adopting and cancelling it here would release escrow the replay then records again.
  const pendingPlacementKeys = new Set();
  for (const intent of Object.values(procurement.pendingPlacements || {})) {
    const request = intent && intent.request;
    if (!request) continue;
    pendingPlacementKeys.add(placementKey(request.owner_id, request.station_id, request.type_id,
      request.price, request.quantity));
  }
  if (stations.length && adopted < ORPHAN_ADOPTIONS_PER_PASS) {
    const start = orphanStationCursor.get(procurement.orders) || 0;
    const visits = Math.min(stations.length, ORPHAN_STATION_READS_PER_PASS);
    let stationReads = 0, visited = 0, unsupported = false;
    for (let step = 0; step < visits && stationReads < ORPHAN_STATION_READS_PER_PASS &&
      adopted < ORPHAN_ADOPTIONS_PER_PASS; step += 1) {
      const stationID = stations[(start + step) % stations.length];
      let afterTypeID = 0;
      for (let page = 0; page < ORPHAN_PAGES_PER_STATION && adopted < ORPHAN_ADOPTIONS_PER_PASS; page += 1) {
        if (stationReads >= ORPHAN_STATION_READS_PER_PASS) break;
        const request = { station_id: stationID, limit: 2_000 };
        if (afterTypeID > 0) request.after_type_id = afterTypeID;
        let answer;
        stationReads += 1;
        try {
          answer = await marketCall("ListStationOrders", request, workBudget);
        } catch (error) {
          const message = String(error && error.message || error);
          if (/unsupported market RPC method|unknown method|method not found|unknown RPC|unsupported method/i.test(message) ||
              error?.code === -32601) { counts.unsupported = 1; unsupported = true; break; }
          failItem(economyState, "procurement", { stationID }, error, nowMs,
            options.reportFailure || workBudget?.reportFailure);
          break;
        }
        counts.stations += 1;
        for (const row of Array.isArray(answer && answer.buys) ? answer.buys : []) {
          if (adopted >= ORPHAN_ADOPTIONS_PER_PASS) break;
          if (String(row && row.source || "") !== ORDER_SOURCE) continue;
          const orderID = String(row && row.order_id || "");
          if (!orderID || procurement.orders[orderID]) continue;
          const corporationID = toPositiveInt(row.owner_id, 0);
          // Skip the placement's own row: its replay finishes the record, not this sweep.
          if (pendingPlacementKeys.size && pendingPlacementKeys.has(placementKey(corporationID,
            row.station_id, row.type_id, row.price,
            row.vol_entered !== undefined && row.vol_entered !== null ? row.vol_entered : row.vol_remaining))) continue;
          const account = corporationID > 0 ? factionAccounts.accountFor(procurement, corporationID) : null;
          if (!account) { counts.noWallet += 1; continue; }
          const remaining = toPositiveInt(row.vol_remaining, 0);
          if (!remaining) continue;
          const price = Math.max(0.01, toFiniteNumber(row.price, 0));
          const unattributed = Math.max(0, roundMoney(toFiniteNumber(account.escrowISK, 0) - escrowHeldBy(procurement, account)));
          const wantedEscrow = roundMoney(price * remaining);
          const adoptedEscrow = Math.min(wantedEscrow, unattributed);
          const typeID = toPositiveInt(row.type_id, 0);
          const rowStationID = toPositiveInt(row.station_id, stationID);
          const good = catalog.getGood(typeID);
          if (wantedEscrow > adoptedEscrow) {
            // Design F1(c): a lost state row leaves less escrow than the market holds. Log the gap;
            // the bucket is the only money this wallet can receive, so the shortfall is never minted.
            log.info(`[Procurement] orphan adopt shortfall order=${orderID} station=${rowStationID} ` +
              `type=${typeID} wanted=${wantedEscrow} bucket=${unattributed} ` +
              `shortfall=${roundMoney(wantedEscrow - adoptedEscrow)}`);
          }
          const order = {
            orderID, corporationID,
            stationID: rowStationID, systemID: toPositiveInt(row.solar_system_id, 0),
            typeID, typeName: good && good.name ? good.name : String(typeID), price,
            enteredQuantity: toPositiveInt(row.vol_entered, remaining), remainingQuantity: remaining,
            escrowISK: adoptedEscrow,
            state: "open", source: ORDER_SOURCE, adopted: true,
            createdAtMs: toPositiveInt(row.issued_at, nowMs), updatedAtMs: nowMs,
          };
          try {
            if (typeof workBudget?.checkpoint === "function") await workBudget.checkpoint();
            journal.adopt(order);
            adopted += 1;
            counts.adopted = adopted;
            await cancelTracked(order, "orphans");
          } catch (error) {
            failItem(economyState, "procurement", order, error, nowMs,
              options.reportFailure || workBudget?.reportFailure);
          }
        }
        // S3: follow the daemon's cut (lowest type IDs first, 2,000 rows a side).
        const nextAfterTypeID = toPositiveInt(answer && answer.next_after_type_id, 0);
        if (!(answer && answer.truncated === true) || nextAfterTypeID <= afterTypeID) break;
        afterTypeID = nextAfterTypeID;
      }
      visited += 1;
      if (unsupported) break;
    }
    orphanStationCursor.set(procurement.orders, (start + visited) % stations.length);
  }
  if (counts.offMain || counts.duplicates || counts.dust || counts.adopted || counts.noWallet) {
    log.info(`[Procurement] legacy withdraw offMain=${counts.offMain} duplicates=${counts.duplicates} ` +
      `dust=${counts.dust} adopted=${counts.adopted} orphans=${counts.orphans} noWallet=${counts.noWallet} ` +
      `cancelled=${cancelled} stations=${counts.stations}`);
  }
  return { ...counts, cancelled };
}

function previewFill(economyState, details = {}) {
  const procurement = ensureProcurementState(economyState);
  const orderID = String(details.orderID || "");
  const order = procurement.orders[orderID] || null;
  if (!order || !["open", "cancelling"].includes(String(order.state || ""))) {
    return { success: false, errorMsg: "PROCUREMENT_ORDER_NOT_TRACKED" };
  }
  const quantity = Math.min(
    toPositiveInt(details.quantity, 0),
    toPositiveInt(order.remainingQuantity, 0),
  );
  if (quantity <= 0) {
    return { success: false, errorMsg: "PROCUREMENT_FILL_QUANTITY_INVALID" };
  }
  const price = Math.max(0.01, toFiniteNumber(details.price, order.price));
  const gross = roundMoney(price * quantity);
  const availableEscrow = roundMoney(toFiniteNumber(order.escrowISK, 0));
  if (gross > availableEscrow + 0.001) {
    return { success: false, errorMsg: "PROCUREMENT_ESCROW_INSUFFICIENT" };
  }
  return { success: true, order, quantity, price, gross, spent: gross };
}

function settleFill(economyState, details = {}, nowMs = simNow()) {
  const preview = previewFill(economyState, details);
  if (!preview.success) return preview;
  const procurement = ensureProcurementState(economyState);
  const { order, quantity, spent } = preview;
  const corporation = factionAccounts.accountFor(procurement, order.corporationID);
  order.remainingQuantity = Math.max(0, toPositiveInt(order.remainingQuantity, 0) - quantity);
  order.escrowISK = roundMoney(Math.max(0, toFiniteNumber(order.escrowISK, 0) - spent));
  order.updatedAtMs = nowMs;
  order.filledQuantity = toPositiveInt(order.filledQuantity, 0) + quantity;
  order.spentISK = roundMoney(toFiniteNumber(order.spentISK, 0) + spent);
  if (order.remainingQuantity <= 0) order.state = "filled";
  if (corporation) {
    treasury.notePayment(corporation, treasury.cents(spent), nowMs);
    costBasis.recordPurchase(corporation, { stationID: order.stationID, typeID: order.typeID, quantity,
      unitCents: Math.round(treasury.cents(spent) / quantity), nowMs });
    corporation.escrowISK = roundMoney(Math.max(0, corporation.escrowISK - spent));
    corporation.spentISK = roundMoney(corporation.spentISK + spent);
    corporation.unitsBought += quantity;
    corporation.updatedAtMs = nowMs;
  }
  economyState.metrics.procurementUnitsBought += quantity;
  economyState.metrics.procurementIskSpent = roundMoney(
    economyState.metrics.procurementIskSpent + spent,
  );
  if (String(details.sellerKind || "player") === "player") {
    economyState.metrics.procurementPlayerUnitsBought += quantity;
    economyState.metrics.procurementPlayerIskSpent = roundMoney(
      economyState.metrics.procurementPlayerIskSpent + spent,
    );
  }
  return { success: true, order, quantity, spent };
}

function getStatus(economyState) {
  const procurement = ensureProcurementState(economyState);
  const corporations = factionAccounts.listAccounts(procurement);
  const open = listOpenOrders(economyState);
  return {
    enabled: gates.isEnabled("livingEconomy.procurement", config),
    openOrders: open.length,
    pirateEnabled: pirateProcurementEnabled(),
    pirateOpenOrders: open.filter(order => isPirateCorporation(order.corporationID)).length,
    corporations: Object.keys(procurement.corporations).length,
    factions: Object.keys(procurement.factions || {}).length,
    cashISK: roundMoney(corporations.reduce((sum, corp) => sum + toFiniteNumber(corp.cashISK, 0), 0)),
    escrowISK: roundMoney(corporations.reduce((sum, corp) => sum + toFiniteNumber(corp.escrowISK, 0), 0)),
    spentISK: roundMoney(corporations.reduce((sum, corp) => sum + toFiniteNumber(corp.spentISK, 0), 0)),
    lastReviewAtMs: procurement.lastReviewAtMs,
  };
}

module.exports = {
  ensureCorporation,
  getOpeningGrant,
  grantOpeningToExistingAccounts,
  migrateTreasuries,
  ORDER_SOURCE,
  OUTSIDE_SHARD_RECONCILES_PER_PASS,
  getReviewIntervalMs,
  getStatus,
  listOpenOrders,
  listOreShortages,
  previewFill,
  review,
  settleFill,
  _testing: {
    buildCandidates,
    buildHeldStockByKey,
    computeCompetitivePrice,
    applyPiratePremium,
    getPirateLimits,
    minimumLot,
    minimumLotFloor,
    minimumLotClass,
    bulkQuantity,
    withdrawLegacyBids,
    MINIMUM_LOTS,
    ensureCorporation,
    ensureProcurementState,
    reconcileOutsideShardBids,
  // b27 L7 review: proves a reprice never changes an existing bid's price in place (it cancels; the replacement is a
  // placeOrder, which tags a trade-war premium bid).
  repriceOrder,
  tagExistingForTradeWar,
  placeOrder,
  },
};
