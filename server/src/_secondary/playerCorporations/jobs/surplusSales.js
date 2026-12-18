"use strict";

// Selling surplus to keep the corp funded (step 2 build plan, phase 5): when
// the master wallet is below the floor the CEO set on the Settings page, the
// corp sells what its plans do not need from the Industry division, ore
// first, then minerals, until the sales cover the gap. 0 (the default) is off.
//
//   ore        sold only while the plans lack no minerals (otherwise it is
//              what reprocessing needs); ice (isIce) only while they lack
//              no ice products
//   gas        always: the plans never use it (reactions are out of scope)
//   minerals   what is on hand above the inputs of every batch on the job
//              board (projects and the stockpile)
//
// Sales go to the real market ("Corp on the real market", phase A): the
// corp's trader (lib/market/trader) sells each stack into the buy orders it
// can reach from the HQ, through raw's own sell window, and raw pays the
// master wallet less sales tax. Below the floor the trader took any bid
// until V-6; now every sale holds below its stop (see the V-6 paragraph).
//
// Raw keeps no record of a finished fill that a caller can look up, so each
// line saves the stack's quantity before the call ("sending"), and the
// stack's drop afterwards is what was sold. A restart in "sending" reads the
// drop the same way: a call that never ran sold nothing. Each sale is saved
// at /sales/<corpID>/<saleKey> before any call.
//
// Stock kept back (2026-11-12): the CEO's share (0-100, default 25,
// /stockReserve/<corpID>) of each stack type is never sold below the floor.
// Ore (ice ore too) and gas keep that share of what is on hand. Minerals and
// ice products keep the board's inputs plus the larger of that share of the
// rest and what industry used in the last 7 days (lib/jobs/industryUse);
// 0 keeps nothing back. Sale jobs never use the kept part either (reserveByType).
//
// What could not be sold, and why ("No buyer for Veldspar in The Forge"), is
// kept at /salesBlocked/<corpID> for the Settings page; the last sales at
// /salesLog/<corpID>.
//
// Sale jobs (lib/jobs/industryWorker) sell what they built straight away,
// whatever the wallet holds: sellProducts().
//
// Step 11b: with a trade center (deps.tradeHubs(corpID) -> the trade hubs
// [{ stationID, isHQ }], empty when none is set away from the HQ) the trader
// sells at the trade hubs, from each hub office's stock: stacks carry their
// stationID, the quote and the sale are made there, and a type held at several
// hubs sells first at the hub with the best net quote (ties: the hub order,
// nearest the HQ first). surplusAt() names what an office holds that this
// would sell now, which the planner moves to a trade hub.
//
// A sale job built at an office that is not a trade hub (sellProducts with
// the job's stationID, while a trade hub exists away from the HQ) is held:
// /saleHeld/<corpID> keeps { typeID, quantity, stationID } per job;
// heldItems() names those units to the planner, which moves them to the
// nearest trade hub (reason "for sale"), and each tick() sells what of them
// has reached a trade hub's office until the quantity is sold. With no trade hub left away from
// the HQ the held products sell from the HQ, as before. A hold not sold in
// HELD_MAX_MS is dropped.
//
// The trader on the work queue (work queue phase 2, P2-5; registerTradeWork):
// the sales above no longer sell at once. Each line a sale would sell is
// saved first in a new first stage of the /sales outbox, "wanted" (line
// stages: wanted, planned, sending, done), and the producer "sales" publishes
// one order per hub, `trade:<hubStationID>`, type "trade", covering every
// line waiting there (C2): priority urgent when a line is a floor sale ("the
// corp is below its wallet floor", Q15), else normal; the reason names the
// lines ("sell 2 lines at <hub>: 40 Rifter, 12,000 Tritanium"). A line whose
// quote at the hub is HELD or NO_BUYER gets no order (C3): nobody flies for
// nothing; it shows in "Surplus sales" as blocked, and quotes are made again
// every pass. The floor sale's lines are planned again each pass while none
// is under way (the gap and the stock move), the best hub first as above.
//
// The consumer "trade" (roles trader and industrialist, the Trader sub
// first, as pickTrader; kind "trade", instant) fits a member whose Marketing
// reaches the hub from its base in the hub's region (lib/jobs/workRange
// inSellRange, C1), closest first; it sells every line still wanted there,
// re-quoted with that member as the trader, its stand-in session standing at
// its base (no teleport). A member out of range fits only the long way round:
// a work trip (lib/members/workTrips, P2-1b) to the nearest station in the
// hub's region from which its Marketing reaches the hub, where it does the
// same on arrival; if the bids are gone by then it sells nothing, flies home,
// and the lines wait for a later pass to quote them well again (no retry
// storm). Nobody: the order waits, "no free trader is within Marketing range
// of <hub>". A member holding other work in the ledger (a Hauler's haul trip)
// is not free, so it takes no sale until that work is done: the order goes to
// another member who fits, or waits for it.
//
// Restarts: a line saved "planned" made no call and goes back to waiting; a
// line saved "sending" is read back from the stack's drop once, as above, and
// never sold again (a trader at the hub reads back every such line there
// before it sells anything, so another line's sale from the same stack is
// never counted as its own). eve.js answering false (nothing sold, e.g. a
// session in another region) counts as nothing sold, whatever the stack says.
//
// A line whose sale failed (eve.js answered false or refused) is not lost: it
// waits again (what is left of it, never more than its stack lost less than
// wanted) and pauses for RETRY_MS (no order, no run: no retry storm, C3); the
// floor sale's re-plan keeps that pause. So does a line the producer's quote
// (the window's trader) finds good but the chosen trader cannot sell. Nothing
// else pauses a line: one whose bid at the hub is under its stop is left as it
// is by a trade visit, so it is weighed for a sale run every pass, and a
// visit never touches a line that is pausing already. Lines dropped on purpose
// (stack gone, waited HELD_MAX_MS, the corp back at its floor, no buyer) never
// wait again.
//
// Sale runs (regional sales S-4, useSaleRuns): each pass a waiting line is
// also weighed against the other regions the corp has seen
// (lib/market/saleRoute). When another region nets more per unit after the
// haul, the line is tagged `run: { stationID, regionID, ... }` (its sale
// station) instead of going into the hub's trade order; no trader sells it
// at the hub. A sale run (lib/market/saleRuns) lists the tagged lines
// (runLines), takes the goods and hands the line off (handOff: the units
// leave the outbox, keyed by the run, so a restart never hands them off
// twice). When the home region wins again the tag goes. The floor sale's
// gap leaves out what runs under way are expected to bring (pendingValue).
// A line is tagged only when some pilot of the corp could fly it at a gain
// (saleRuns flyable). A tag withholds it from the trader at home only so long:
// once its type has waited at its hub for a run to sell some (RUN_WAIT_MS; a
// floor sale's line RUN_WAIT_URGENT_MS) the line keeps its tag, a run may still
// take it, and the trader may sell of it what a bid at home takes, whichever
// comes first; a floor sale then plans other goods for the gap too. Nothing is
// ever kept from a run. The wait is kept per type and hub at
// /saleRunWait/<corpID> = { "<typeID>:<hub>": { sinceMs, offMs?, backMs? } }: it
// begins with the first tag and ends when a run sells some of the type from
// that hub (runSold), or when none was tagged there for RUN_WAIT_FORGET_MS. A
// type tagged again before that (a new batch) is withheld for RUN_BACK_MS all
// the same, so a free pilot can take it before the trader does. Goods that
// come back, a refused trip, a price that dips, a re-planned floor sale or a
// restart do not start it over. The trader never sells from a stack a run is
// taking from, nor does a run take from one the trader is selling from: each
// looks and claims in one step.
//
// Pressure-aware selling (corp selling v2, V-6). Every quote carries a stop
// (lib/market/stance stopFor, by the corp's stance, stanceOf): a sale good
// stops at its unit cost (/saleCost, written when a sale job's products are
// offered) times the stance's margin, whatever the 30-day hold line is; one
// of unknown cost, and the floor sale, stop at the hold line. The sale builds
// plan to the same stop (saleStop). What sells, by the trader or on a run, and
// what a run loses, comes off the units /saleCost averages over (takeCost),
// and a new batch is averaged with no more old units than the corp still holds
// for sale (heldForSale). With the pressure book the
// trader sells a type at a hub only up to where the modelled next unit falls
// to the stop; the rest waits for a later pass, or a sale run takes it where
// the curve after the haul is better (saleRoute). The floor sale closes its
// gap cheapest damage first (cheapestDamageFirst). Each unit sold is recorded
// as the corp's own pressure (noteSold) with the anchor its quote saw. The
// trade division is offered again every pass (offerTradeGoods): what no sale
// wants yet becomes a waiting line, so goods that found no bid or were held
// are quoted again instead of silting up the division. dealingIn() names the
// types the corp holds for sale, whose bids are read again hourly.
//
// No buyer. A type no seen region bids for is kept (noBuyerKept): for a day,
// or until a new region is seen or a bid shows on the price board. While kept
// the trade division's goods at the corp's sale stations have no lines: they
// are not offered, and their waiting lines leave the outbox. The goods stay
// where they are, are listed once as "No buyer ..." and feed the scouts
// (unsoldLines), and are offered and quoted again by themselves once the mark
// lapses. A line nothing would offer again (a stack in the Industry division,
// or at a station goods are no longer sold from) waits as it is, not quoted.
// Trade visits pass every line of a kept type by.

const { SALE_RUN_MIN_GAIN } = require("../market/saleRuns");
const { normaliseStance, stopFor, stopParts } = require("../market/stance");
const pressureModel = require("../market/pressureModel");

const CORP_WALLET_KEY = 1000;
const ASTEROID_CATEGORY_ID = 25;
// No real cap: the CEO may hold hundreds of billions. The limit only keeps
// the floor a safe whole number in JS (about 9 quadrillion ISK).
const MAX_FLOOR = Number.MAX_SAFE_INTEGER;
const MAX_LOG = 30;
const DEFAULT_RESERVE = 25;
const MAX_RESERVE = 100;
const HELD_MAX_MS = 30 * 24 * 60 * 60 * 1000;
// A line that sold nothing waits this long before an order is made for it again.
const RETRY_MS = 30 * 60 * 1000;
// How long a line is withheld from the trader at home for a sale run to sell
// its type (a floor sale's line the shorter); how long after a type was last
// tagged at a hub its wait is forgotten (more than a failed run there and back at
// saleRoute's SALE_MAX_JUMPS with the RETRY_MS pause after it, or such a run
// would start the wait over); and how long a type tagged again is left to a
// run first.
const RUN_WAIT_MS = 2 * 60 * 60 * 1000;
const RUN_WAIT_URGENT_MS = 30 * 60 * 1000;
const RUN_WAIT_FORGET_MS = 2 * 60 * 60 * 1000;
const RUN_BACK_MS = 5 * 60 * 1000;
// What the corp holds for sale is counted again after this long (saleStop), or a write here.
const HELD_COUNT_MS = 10 * 1000;
// The last sale-run keys taken off a unit cost, kept so each counts once.
const MAX_TAKEN_KEYS = 50;
// A type kept as unsold in every seen region is quoted again after a day.
const NO_BUYER_KEEP_MS = 24 * 60 * 60 * 1000;
// A blocked line counts as unsold surplus (scout trips, S-3) this long after
// it was last noted: every pass notes again what it still tries to sell.
const UNSOLD_FRESH_MS = 60 * 60 * 1000;
// The trader on the work queue (P2-5).
const TRADE_PRODUCER = "sales";
const TRADE_TYPE = "trade";
// A work trip's cost over a fit in range: more than any Marketing range in
// jumps (lib/jobs/industryWorker TRIP_COST, the same number).
const TRIP_COST = 1000;
// What a member who is not a Trader adds to its cost: the Trader sub sells
// first (as pickTrader), yet any member in range beats a trip.
const NOT_TRADER_COST = 100;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function quantityOf(item) {
  return Number(item.singleton) === 1 ? 1 : toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0);
}

// What the board keeps: every batch's inputs, summed by type, and the inputs
// the sale material goals brought in (board.saleHeld, corp selling v2 V-9),
// so the floor sale never sells what a sale build is waiting for.
function keptByBoard(board) {
  const kept = {};
  for (const job of (board && board.jobs) || []) {
    for (const line of job.inputs || []) {
      const typeID = toPositiveInt(line.typeID, 0);
      if (typeID) kept[typeID] = (kept[typeID] || 0) + (Number(line.quantity) || 0);
    }
  }
  for (const [key, quantity] of Object.entries((board && board.saleHeld) || {})) {
    const typeID = toPositiveInt(key, 0);
    if (typeID) kept[typeID] = (kept[typeID] || 0) + (Number(quantity) || 0);
  }
  return kept;
}

// How many of `onHand` the reserve keeps: percent of it, rounded up.
function shareOf(onHand, percent) {
  return Math.ceil((Math.max(0, onHand) * Math.max(0, Number(percent) || 0)) / 100);
}

// What a mineral keeps beyond the board's inputs (`boardKeeps`): the larger
// of percent of the rest and the last 7 days of use. 0 percent keeps nothing.
function mineralReserve(onHand, boardKeeps, percent, used) {
  if (!(Number(percent) > 0)) return 0;
  return Math.max(shareOf(onHand - Math.max(0, boardKeeps || 0), percent), toPositiveInt(used, 0));
}

// What the corp keeps of each type beyond the board's inputs (the reserve):
// { [typeID]: quantity }. stock: { [typeID]: quantity on hand }. Ore and gas
// keep percent of it, and so do moon materials (isMoonMaterial); minerals
// (isMineral) mineralReserve. Other types: nothing.
function reserveOf({ stock, board, percent = 0, useLastWeek = {}, isMineral, isOre = () => false, isGas = () => false, isMoonMaterial = () => false }) {
  const kept = keptByBoard(board);
  const reserve = {};
  for (const [key, quantity] of Object.entries(stock || {})) {
    const typeID = toPositiveInt(key, 0);
    const onHand = Math.max(0, Number(quantity) || 0);
    let keep = 0;
    // Moon materials first: surplusStacks sells them as their own bucket, never as minerals.
    if (isMoonMaterial(typeID)) keep = shareOf(onHand, percent);
    else if (isMineral(typeID)) keep = mineralReserve(onHand, kept[typeID], percent, useLastWeek[typeID]);
    else if (isOre(typeID) || isGas(typeID)) keep = shareOf(onHand, percent);
    if (keep > 0) reserve[typeID] = keep;
  }
  return reserve;
}

// Lines for what is left of `items` (one type, item order) after keeping `keep` units.
function spareLines(items, keep) {
  let left = Math.max(0, keep);
  const lines = [];
  for (const item of items) {
    const held = Math.min(quantityOf(item), left);
    left -= held;
    const spare = quantityOf(item) - held;
    if (spare > 0) lines.push({ itemID: item.itemID, typeID: toPositiveInt(item.typeID, 0), quantity: spare, ...(item.stationID ? { stationID: item.stationID } : {}) });
  }
  return lines;
}

function byType(items) {
  const groups = new Map();
  for (const item of items) {
    const typeID = toPositiveInt(item.typeID, 0);
    if (!groups.has(typeID)) groups.set(typeID, []);
    groups.get(typeID).push(item);
  }
  return groups;
}

const totalOf = (items) => items.reduce((sum, item) => sum + quantityOf(item), 0);

// stacks: loose items in the Industry division. Returns the surplus, in sale
// order (ore, then gas, then minerals, then PI, then moon materials; each by typeID, then itemID):
// [{ itemID, typeID, quantity }]. isIce(typeID): ore that reprocesses into
// ice products; isGas(typeID): harvested gas. isMineral covers what the job
// board keeps (minerals and ice products). reservePercent and useLastWeek:
// the stock kept back (see the header); each type keeps from its lowest
// itemIDs.
// PI goods (isPi, with piTargets: { [typeID]: units the corp keeps }, the
// planner's stock target of each PI good, PI phase 4) are surplus only above
// their target; a PI good with no target is kept whole.
// Moon materials (isMoonMaterial) are their own bucket, after PI: surplus above
// the same kept-back share as ore. With no bid they simply do not sell.
function surplusStacks({ stacks, board, isMineral, corporationID, isIce = () => false, isGas = () => false, reservePercent = 0, useLastWeek = {}, isPi = () => false, piTargets = null, isMoonMaterial = () => false }) {
  const mineralsShort = ((board && board.minerals) || []).some((line) => Number(line.short) > 0);
  const iceShort = ((board && board.iceProducts) || []).some((line) => Number(line.short) > 0);
  const kept = keptByBoard(board);
  const own = (stacks || []).filter((item) => toPositiveInt(item.ownerID, corporationID) === corporationID &&
    Number(item.singleton) !== 1 && quantityOf(item) > 0)
    .sort((a, b) => (toPositiveInt(a.typeID, 0) - toPositiveInt(b.typeID, 0)) || (toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0)));
  const ore = [];
  for (const items of byType(own.filter((item) => toPositiveInt(item.categoryID, 0) === ASTEROID_CATEGORY_ID)
    .filter((item) => (isIce(toPositiveInt(item.typeID, 0)) ? !iceShort : !mineralsShort))).values()) {
    ore.push(...spareLines(items, shareOf(totalOf(items), reservePercent)));
  }
  const gas = [];
  for (const items of byType(own.filter((item) => toPositiveInt(item.categoryID, 0) !== ASTEROID_CATEGORY_ID && isGas(toPositiveInt(item.typeID, 0)))).values()) {
    gas.push(...spareLines(items, shareOf(totalOf(items), reservePercent)));
  }
  const minerals = [];
  for (const [typeID, items] of byType(own.filter((entry) => isMineral(toPositiveInt(entry.typeID, 0)) && !isMoonMaterial(toPositiveInt(entry.typeID, 0))))) {
    const board = Math.max(0, kept[typeID] || 0);
    minerals.push(...spareLines(items, board + mineralReserve(totalOf(items), board, reservePercent, useLastWeek[typeID])));
  }
  const pi = [];
  if (piTargets) {
    for (const [typeID, items] of byType(own.filter((entry) => isPi(toPositiveInt(entry.typeID, 0))))) {
      const target = Number(piTargets[typeID]);
      if (Number.isFinite(target) && target >= 0) pi.push(...spareLines(items, Math.ceil(target)));
    }
  }
  const moonMaterials = [];
  for (const items of byType(own.filter((item) => isMoonMaterial(toPositiveInt(item.typeID, 0)))).values()) {
    moonMaterials.push(...spareLines(items, shareOf(totalOf(items), reservePercent)));
  }
  return [...ore, ...gas, ...minerals, ...pi, ...moonMaterials];
}

function createSurplusSales(deps = {}) {
  const { getCorporationRecord, corpWallet, trader, itemStore, listIndustryStacks, getBoard, isMineral, industryFlag } = deps;
  for (const [name, value] of Object.entries({ getCorporationRecord, listIndustryStacks, getBoard, isMineral, itemStore, industryFlag })) {
    if (typeof value !== "function") throw new TypeError(`createSurplusSales requires ${name}`);
  }
  if (!corpWallet || !trader) throw new TypeError("createSurplusSales requires corpWallet and trader");
  const regionName = typeof deps.regionName === "function" ? deps.regionName : () => "the HQ region";
  // b3 (14 Dec), optional: ready() -> false while the server is still starting (see settleLine).
  const startupReady = typeof deps.ready === "function" ? () => { try { return deps.ready() !== false; } catch (_) { return true; } } : () => true;
  // Ice and gas mining (step 3), optional: which ore is ice, and what is gas.
  const guarded = (fn) => (typeof fn === "function" ? (typeID) => {
    try {
      return Boolean(fn(typeID));
    } catch (_) {
      return false;
    }
  } : () => false);
  const isIce = guarded(deps.isIce);
  const isGas = guarded(deps.isGas);
  // Optional: whether a type is ore (asteroid category), for the sale-job reserve.
  const isOreType = guarded(deps.isOre);
  // Optional (PI phase 4): whether a type is a PI good, and the planner's stock
  // target of each, piTargets(corpID) -> { [typeID]: units } or null.
  const isPi = guarded(deps.isPi);
  // Optional (regional sales S-5): moon ore and moon materials, and what an
  // ore reprocesses into (materialsOf(typeID) -> [{ materialTypeID }]).
  const isMoonOre = guarded(deps.isMoonOre);
  const isMoonMaterial = guarded(deps.isMoonMaterial);
  // Units that one reprocessing portion takes (1 when unknown).
  const portionOf = (typeID) => {
    try {
      return typeof deps.portionOf === "function" ? Math.max(1, toPositiveInt(deps.portionOf(typeID), 1)) : 1;
    } catch (_) {
      return 1;
    }
  };
  const materialsOf = (typeID) => {
    try {
      return typeof deps.materialsOf === "function" ? deps.materialsOf(typeID) || [] : [];
    } catch (_) {
      return [];
    }
  };
  // V-7, optional: refineYield(corpID, typeID) -> the share of an ore's
  // minerals the corp's best refiner gets (0..1); without it ore is not
  // weighed against its minerals. salesTax(corpID) -> the trader's sales tax.
  const refineYieldOf = (corpID, typeID) => {
    try {
      return typeof deps.refineYield === "function" ? Math.max(0, Math.min(1, Number(deps.refineYield(corpID, typeID)) || 0)) : 0;
    } catch (_) {
      return 0;
    }
  };
  const salesTaxOf = (corpID) => {
    try {
      return typeof deps.salesTax === "function" ? Math.max(0, Math.min(1, Number(deps.salesTax(corpID)) || 0)) : 0;
    } catch (_) {
      return 0;
    }
  };
  const piTargetsOf = typeof deps.piTargets === "function" ? (corpID) => {
    try {
      return deps.piTargets(corpID) || null;
    } catch (error) {
      return null;
    }
  } : () => null;
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (typeID) => `type ${typeID}`;
  const characterName = typeof deps.characterName === "function" ? (characterID) => {
    try { return String(deps.characterName(characterID) || ""); } catch (_) { return ""; }
  } : () => "";
  const stationName = typeof deps.stationName === "function" ? (stationID) => {
    try {
      return String(deps.stationName(stationID) || `station ${stationID}`);
    } catch (_) {
      return `station ${stationID}`;
    }
  } : (stationID) => `station ${stationID}`;
  // Optional (regional sales, S-2): the regions the corp has seen and the best
  // bids there (lib/market/marketSight, lib/market/priceBoard).
  const sight = deps.marketSight && typeof deps.marketSight.seenRegions === "function" ? deps.marketSight : null;
  const board = sight && deps.priceBoard && typeof deps.priceBoard.best === "function" ? deps.priceBoard : null;
  // Optional: a station's region ID (0 when unknown), so a type kept as
  // unsold is still quoted at a station in a region it was not checked in.
  const regionOf = typeof deps.regionOf === "function" ? (stationID) => {
    try {
      return toPositiveInt(deps.regionOf(stationID), 0);
    } catch (_) {
      return 0;
    }
  } : () => 0;
  // Optional: a board bid's region name, by its regionID (its solar system and station);
  // else by its station, as regionName.
  const regionNameByID = (bid) => {
    if (typeof deps.regionNameByID === "function") {
      try {
        const named = deps.regionNameByID(bid.regionID, bid.solarSystemID, bid.stationID);
        if (named) return String(named);
      } catch (_) {
        // falls through to the station's region
      }
    }
    return regionName(bid.stationID);
  };
  const tradeHubs = typeof deps.tradeHubs === "function" ? deps.tradeHubs : () => [];
  // Step 11b, optional: productStacks(corpID, stationID) -> the loose stacks of
  // every division a job's products land in at that office (0: the HQ).
  const productStacks = typeof deps.productStacks === "function" ? deps.productStacks : listIndustryStacks;
  // V-4, optional: tradeFlag(corpID) -> the item flag of the trade division
  // (lib/jobs/divisions), or 0. Sale products are sold from it; /salesBlocked
  // lists only its stacks, and an outbox line whose stack is in neither the
  // Industry division nor this one is dropped.
  const tradeFlagOf = (corpID) => {
    try {
      return typeof deps.tradeFlag === "function" ? toPositiveInt(deps.tradeFlag(corpID), 0) : 0;
    } catch (_) {
      return 0;
    }
  };
  // V-6, optional: the corp's own pressure (lib/market/pressureBook): every
  // unit the trader sells is recorded there with the anchor it sold against.
  const pressure = deps.pressure && typeof deps.pressure.record === "function" ? deps.pressure : null;
  // V-6, optional: tradeStacks(corpID, stationID) -> the loose stacks of the
  // trade division at that office (0: the HQ). Given, every pass offers what
  // of them no sale wants yet, so the division never silts up.
  const tradeStacks = typeof deps.tradeStacks === "function" ? deps.tradeStacks : null;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // Optional: the last 7 days of industry use, { [typeID]: quantity } (lib/jobs/industryUse).
  // stationID: that station's use only (an office's own reserve, surplusAt).
  const useLastWeek = (corpID, stationID = 0) => {
    try {
      return (typeof deps.useLastWeek === "function" && deps.useLastWeek(corpID, stationID)) || {};
    } catch (error) {
      warn(`use unreadable corp=${corpID}: ${error.message}`);
      return {};
    }
  };
  const floors = new Map();
  const reserves = new Map();
  const memory = new Map();
  const heldCounts = new Map(); // corpID -> { atMs, held }, see heldForSale
  // The work queue (P2-5), set by useQueue: { workRange, workTrips, ledger,
  // baseStationOf }. Null: the trader sells at once, as before.
  let onQueue = null;
  // Sale runs (S-4), set by useSaleRuns: { route, holdLine, pendingValue }.
  let saleRuns = null;
  // "<corpID>:<hubStationID>" while a trader sells there in this process.
  const selling = new Set();
  // "<corpID>:<hubStationID>" -> when a trader's last visit there ended (kept in
  // memory: a restart only lets the next trade order be as old as its goods).
  const visited = new Map();

  function warn(message) {
    if (log) log.warn(`[sales] ${message}`);
  }

  // A sale that went through, for the owner's eyes (watcher gap G1): item, quantity, price, station,
  // division, trader and the rule that put it on the market.
  function info(message) {
    if (log && typeof log.info === "function") log.info(`[sales] ${message}`);
  }

  // Reads that failed and were answered as empty: heldForSale trusts no count
  // made while this moved.
  let readFailures = 0;

  function read(path) {
    if (!repo) return memory.has(path) ? memory.get(path) : null;
    try {
      const result = repo.read(table, path);
      return result && result.success && result.data && typeof result.data === "object" && Object.keys(result.data).length
        ? result.data : null;
    } catch (error) {
      readFailures += 1;
      warn(`${path} unreadable: ${error.message}`);
      return null;
    }
  }

  function write(path, value) {
    heldCounts.clear();
    if (!repo) {
      if (value) memory.set(path, value);
      else memory.delete(path);
      return true;
    }
    try {
      const result = value ? repo.write(table, path, value) : repo.remove(table, path);
      return !(result && result.success === false);
    } catch (error) {
      warn(`${path} not saved: ${error.message}`);
      return false;
    }
  }

  // ---- the CEO's floor ----

  function floorOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (floors.has(corpID)) return floors.get(corpID);
    const stored = corpID ? read(`/walletFloor/${corpID}`) : null;
    const floor = stored ? Math.max(0, Math.min(MAX_FLOOR, Math.trunc(Number(stored.floor) || 0))) : 0;
    floors.set(corpID, floor);
    return floor;
  }

  function setFloor(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const floor = Number(request.floor);
    if (!Number.isInteger(floor) || floor < 0 || floor > MAX_FLOOR) return { success: false, errorMsg: "PLAYER_CORP_FLOOR_INVALID" };
    if (!write(`/walletFloor/${corpID}`, { floor, updatedAtMs: now() })) return { success: false, errorMsg: "PLAYER_CORP_FLOOR_NOT_SAVED" };
    floors.set(corpID, floor);
    return { success: true, data: { floor } };
  }

  // ---- the CEO's stock kept back ----

  function reservePercentOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (reserves.has(corpID)) return reserves.get(corpID);
    const stored = corpID ? read(`/stockReserve/${corpID}`) : null;
    const percent = stored ? Math.max(0, Math.min(MAX_RESERVE, Math.trunc(Number(stored.percent) || 0))) : DEFAULT_RESERVE;
    reserves.set(corpID, percent);
    return percent;
  }

  function setReserve(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const percent = Number(request.percent);
    if (!Number.isInteger(percent) || percent < 0 || percent > MAX_RESERVE) return { success: false, errorMsg: "PLAYER_CORP_RESERVE_INVALID" };
    if (!write(`/stockReserve/${corpID}`, { percent, updatedAtMs: now() })) return { success: false, errorMsg: "PLAYER_CORP_RESERVE_NOT_SAVED" };
    reserves.set(corpID, percent);
    return { success: true, data: { percent } };
  }

  // What sale jobs must leave of `stock` ({ [typeID]: quantity }) beyond the
  // board's inputs: { [typeID]: quantity }.
  function reserveByType(corporationID, stock, board) {
    const corpID = toPositiveInt(corporationID, 0);
    return reserveOf({ stock, board, percent: reservePercentOf(corpID), useLastWeek: useLastWeek(corpID), isMineral, isOre: isOreType, isGas, isMoonMaterial });
  }

  function recentSales(corporationID) {
    const stored = read(`/salesLog/${toPositiveInt(corporationID, 0)}`);
    return stored && Array.isArray(stored.sales) ? stored.sales : [];
  }

  // ---- the stop price (V-6) ----

  // The corp's market stance (lib/market/stance): deps.stance(corpID) when
  // given, else /marketStance/<corpID> = { stance }, else Steady. The CEO sets
  // it in Settings > Tax & wallet (setStance, V-9).
  function stanceOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (typeof deps.stance === "function") {
      try {
        return normaliseStance(deps.stance(corpID));
      } catch (_) {
        return normaliseStance(null);
      }
    }
    const stored = corpID ? read(`/marketStance/${corpID}`) : null;
    return normaliseStance(stored && stored.stance);
  }

  // CEO only. request: { corporationID, characterID, stance }: cautious,
  // steady or aggressive (V-9).
  function setStance(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const stance = String(request.stance || "").toLowerCase();
    if (normaliseStance(stance) !== stance) return { success: false, errorMsg: "PLAYER_CORP_STANCE_INVALID" };
    if (!write(`/marketStance/${corpID}`, { stance, updatedAtMs: now() })) return { success: false, errorMsg: "PLAYER_CORP_STANCE_NOT_SAVED" };
    return { success: true, data: { stance } };
  }

  // What a sale good cost to make, per unit, by type: /saleCost/<corpID> =
  // { [typeID]: { unitCost, units } }, the average over the units on hand
  // (a sale job adds its units at their cost; a sale takes them off).
  // An entry not added to for HELD_MAX_MS goes (the goods it priced are long
  // sold or dropped); keys: the last sale-job keys added, so a job counts once.
  const costPath = (corpID) => `/saleCost/${corpID}`;
  // An entry without atMs (written before it was stamped) counts as live.
  const liveCost = (entry) => Boolean(entry) && (entry.atMs === undefined || now() - (Number(entry.atMs) || 0) < HELD_MAX_MS);
  function costOf(corpID, typeID) {
    const stored = read(costPath(corpID));
    const entry = stored && stored[toPositiveInt(typeID, 0)];
    return liveCost(entry) && toPositiveInt(entry.units, 0) > 0 ? Math.max(0, Number(entry.unitCost) || 0) : 0;
  }

  // The unit cost of `units` more at `cost` each, averaged over those on hand.
  const blended = (entry, units, cost) => {
    const held = toPositiveInt(entry && entry.units, 0);
    return roundIsk(((Number(entry && entry.unitCost) || 0) * held + cost * units) / (held + units));
  };

  // The units of `entry` still there to average with, `added` new ones of the
  // type just made at stationID (undefined: not said; 0: nothing added yet):
  // no more than the corp holds for sale besides those, with what sold or was
  // lost and is still to be taken off the cost (owed: it is taken off once, not
  // here and then again) (units that left
  // without being taken off, sold by hand or before runs took theirs off, weigh
  // on no new batch). Taken as they stand when the count cannot be had or does
  // not show the new ones: a bad read never wipes a real cost.
  function unitsThere(corpID, type, entry, added = 0, stationID = undefined) {
    const units = toPositiveInt(entry && entry.units, 0);
    if (!units) return 0;
    const held = heldForSale(corpID, type);
    if (!held) return units;
    const seen = stationID === undefined ? held.units : held.at(toPositiveInt(stationID, 0) || hqStationOf(corpID));
    return seen < added ? units : Math.min(units, Math.max(0, held.units + held.owed + held.carried - added));
  }

  function addCost(corpID, typeID, quantity, unitCost, key = "", stationID = undefined) {
    const type = toPositiveInt(typeID, 0);
    const units = toPositiveInt(quantity, 0);
    const cost = Number(unitCost);
    if (!type || !units || !(cost > 0)) return;
    const stored = {};
    for (const [id, entry] of Object.entries(read(costPath(corpID)) || {})) if (liveCost(entry)) stored[id] = entry;
    const before = stored[type] || { unitCost: 0, units: 0, keys: [] };
    const keys = Array.isArray(before.keys) ? before.keys : [];
    if (key && keys.includes(String(key))) return;
    heldCounts.delete(corpID); // counted as it is now, the new units included
    const there = { ...before, units: unitsThere(corpID, type, before, units, stationID) };
    stored[type] = {
      unitCost: blended(there, units, cost), units: there.units + units, atMs: now(),
      keys: key ? [...keys, String(key)].slice(-20) : keys,
      ...(Array.isArray(before.taken) ? { taken: before.taken } : {}),
    };
    write(costPath(corpID), stored);
  }

  // `entry` with `quantity` units less and the key they went under.
  function costLess(entry, quantity, key = "") {
    const left = toPositiveInt(entry.units, 0) - toPositiveInt(quantity, 0);
    const taken = [...(Array.isArray(entry.taken) ? entry.taken : []), ...(key ? [key] : [])].slice(-MAX_TAKEN_KEYS);
    return {
      // Sold out: the entry stays at 0 units so its keys still count once.
      ...(left > 0 ? { ...entry, units: left } : { unitCost: 0, units: 0, atMs: entry.atMs, keys: entry.keys || [] }),
      ...(taken.length ? { taken } : {}),
    };
  }

  // Units the trader sold.
  function takeSold(corpID, typeID, quantity) {
    const stored = read(costPath(corpID));
    const type = toPositiveInt(typeID, 0);
    if (stored && stored[type]) write(costPath(corpID), { ...stored, [type]: costLess(stored[type], quantity) });
  }

  // Units a sale run sold or lost, once per key: true when they are off (or
  // there is nothing to take them off), false when it cannot be told or saved:
  // asked again.
  function takeCost(corporationID, { key, typeID, quantity } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const type = toPositiveInt(typeID, 0);
    if (!corpID || !type || !key || !toPositiveInt(quantity, 0)) return true;
    const before = readFailures;
    const stored = read(costPath(corpID));
    if (readFailures !== before) return false;
    const entry = stored && stored[type];
    if (!entry || (Array.isArray(entry.taken) && entry.taken.includes(String(key)))) return true;
    return write(costPath(corpID), { ...stored, [type]: costLess(entry, quantity, String(key)) });
  }

  // A sale good's stop at a unit cost (0: not known; only then does the
  // wallet floor matter, so it is not read for a known one).
  const goodStop = (corpID, unitCost) => stopFor({ stance: stanceOf(corpID), unitCost, belowFloor: !(unitCost > 0) && gapOf(corpID) > 0 });

  // The stop a line sells down to (lib/market/stance stopFor): urgent is the
  // floor sale (general stock: the hold line), anything else a sale good (its
  // unit cost; the hold line when that is not known).
  function stopOf(corpID, urgent, typeID) {
    return urgent ? stopFor({ stance: stanceOf(corpID), floorSale: true }) : goodStop(corpID, costOf(corpID, typeID));
  }

  // The stop `units` more of a sale good, made at unitCost each, would sell
  // down to, for the sale builds (lib/jobs/industryWorker): at their own cost,
  // or what /saleCost will hold for the type once they are added, whichever is
  // higher. Without units: the stop of those on hand.
  function saleStop(corporationID, typeID, { unitCost = 0, units = 0 } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const cost = Math.max(0, Number(unitCost) || 0);
    if (!(cost > 0 && toPositiveInt(units, 0) > 0)) return goodStop(corpID, Math.max(cost, costOf(corpID, typeID)));
    const type = toPositiveInt(typeID, 0);
    const entry = (read(costPath(corpID)) || {})[type];
    const there = liveCost(entry) ? { ...entry, units: unitsThere(corpID, type, entry) } : null;
    return goodStop(corpID, Math.max(cost, blended(there, toPositiveInt(units, 0), cost)));
  }

  // Each unit sold by the trader, recorded as the corp's own pressure at the
  // station it sold at (the anchor its quote saw; else its proceeds at the
  // bid), and taken off the type's cost.
  // floor: the floor sale's lines (general stock): never a sale good's cost.
  function noteSold(corpID, lines, floor = false) {
    for (const line of lines) {
      const sold = toPositiveInt(line && line.sold, 0);
      if (!sold) continue;
      if (!floor) takeSold(corpID, line.typeID, sold);
      if (!pressure) continue;
      const stationID = hubOf(corpID, line);
      try {
        pressure.record({
          typeID: toPositiveInt(line.typeID, 0), stationID, regionID: regionOf(stationID), quantity: sold, corporationID: corpID,
          ...(Number(line.anchor) > 0 ? { anchor: Number(line.anchor) } : { value: sold * (Number(line.price) || 0) }),
        });
      } catch (error) {
        warn(`corp=${corpID} ${typeName(line.typeID)}'s sale not recorded as pressure: ${error.message}`);
      }
    }
  }

  // ---- a sale ----

  const salePath = (corpID, key) => `/sales/${corpID}/${encodeURIComponent(key).replace(/\./g, "%2E")}`;

  // The division flag a stack sits in now (0: unknown or gone).
  function stackFlag(itemID) {
    try {
      const item = itemStore().findItemById(toPositiveInt(itemID, 0));
      return item ? toPositiveInt(item.flagID, 0) : 0;
    } catch (_) {
      return 0;
    }
  }

  // Whether a blocked line has a stack in the trade division. With the
  // trade division off (LU, until the CEO picks one) every line counts, as
  // before the division existed.
  function inTrade(corpID, line) {
    const flag = tradeFlagOf(corpID);
    if (!flag) return true;
    return Array.isArray(line && line.items) &&
      line.items.some((entry) => stackFlag(entry && entry.itemID) === flag && stackQuantity(entry.itemID) > 0);
  }

  function stackQuantity(itemID) {
    let item = null;
    try {
      item = itemStore().findItemById(toPositiveInt(itemID, 0));
    } catch (_) {
      item = null;
    }
    return item ? quantityOf(item) : 0;
  }

  function saveLine(corpID, sale, line) {
    sale.lines = sale.lines.map((entry) => (entry.itemID === line.itemID ? line : entry));
    return write(salePath(corpID, sale.key), sale);
  }

  function pendingSales(corpID) {
    const stored = read(`/sales/${corpID}`);
    return stored ? Object.values(stored).filter((sale) => sale && Array.isArray(sale.lines)) : [];
  }

  // What the stack lost since "before", valued at the line's quoted net per unit.
  // nothing: eve.js answered false, so nothing sold whatever the stack says.
  // drop: what the stack lost all the same (never waited for again).
  function closeLine(line, error, nothing = false) {
    const lost = Math.max(0, Math.min(line.quantity, toPositiveInt(line.before, 0) - stackQuantity(line.itemID)));
    const sold = nothing ? 0 : lost;
    const perUnit = line.quantity ? (Number(line.value) || 0) / line.quantity : 0;
    return { ...line, stage: "done", sold, soldValue: roundIsk(sold * perUnit), ...(nothing && lost ? { drop: lost } : {}), ...(error ? { error } : {}) };
  }

  // Where and by whom a sale was refused: the station, the hangar division (flag 115-121 = division 1-7) and the trader.
  function refusalWhere(corpID, line) {
    // A run sale names its station; a home sale is at the corporation's own station.
    const corp = getCorporationRecord(corpID) || {};
    const stationID = toPositiveInt(line.stationID, 0) || toPositiveInt(corp.stationID, 0);
    const flag = toPositiveInt(line.flagID, 0);
    const division = flag >= 115 && flag <= 121 ? `division ${flag - 114}` : "no division";
    const traderID = toPositiveInt(line.traderID, 0);
    const name = traderID ? characterName(traderID) : "";
    return `[station=${stationID ? stationName(stationID) : "unknown"}, ${division}, flag ${flag || "unknown"}, trader=${name ? `${name} (${traderID})` : traderID || "unknown"}]`;
  }

  // One line: the stack's quantity saved, then raw's sell window, then the
  // drop read back. Resolves the line, or null to retry the sale next pass.
  async function settleLine(corpID, sale, line) {
    if (line.stage === "sending") return closeLine(line, null);
    // b3 (14 Dec): not while the server is starting (a cold-boot freeze times the market call out): nothing is saved or
    // sent, and the line is asked again next pass.
    if (!startupReady()) return null;
    const sending = { ...line, stage: "sending", before: stackQuantity(line.itemID) };
    if (!saveLine(corpID, sale, sending)) return null;
    const result = await trader.sell({
      corporationID: corpID, traderID: line.traderID, itemID: line.itemID, typeID: line.typeID,
      quantity: line.quantity, price: line.price, flagID: line.flagID, ...(line.stationID ? { stationID: line.stationID } : {}),
      ...(toPositiveInt(line.standAt, 0) ? { standAt: toPositiveInt(line.standAt, 0) } : {}),
    });
    if (!result.success) warn(`corp=${corpID} ${line.quantity} x ${typeName(line.typeID)} not sold: ${result.errorMsg} ${refusalWhere(corpID, line)}`);
    // eve.js can answer false with no error: nothing sold (P2-0 spike).
    const unanswered = Boolean(result.success && result.data && result.data.answered === false);
    if (unanswered) warn(`corp=${corpID} ${line.quantity} x ${typeName(line.typeID)} not sold: eve.js sold nothing ${refusalWhere(corpID, line)}`);
    const closed = closeLine(sending, result.success ? (unanswered ? "NOT_SOLD" : null) : result.errorMsg, unanswered);
    if (result.success && !unanswered && closed.sold > 0) {
      // A log line must never turn a finished sale into an error: the lookups and the line are guarded.
      try {
        info(`corp=${corpID} sold ${closed.sold} x ${typeName(line.typeID)} at ${Number(line.price) || 0} ISK for ${Math.round(closed.soldValue).toLocaleString("en-US")} ISK ${refusalWhere(corpID, line)} reason=${(sale && sale.why) || "sale"}`);
      } catch (error) {
        warn(`corp=${corpID} sale line not logged: ${error.message}`);
      }
    }
    return closed;
  }

  async function settle(corpID, sale) {
    for (const line of sale.lines) {
      if (line.stage === "done") continue;
      const settled = await settleLine(corpID, sale, line);
      if (!settled) return false;
      if (!saveLine(corpID, sale, settled)) return false;
    }
    // The sale goes first: what sold is recorded (pressure, cost, log) only
    // once it is off the outbox, so a failed removal never records it twice.
    if (!write(salePath(corpID, sale.key), null)) return false;
    const sold = sale.lines.filter((line) => line.sold > 0);
    noteSold(corpID, sold, Boolean(sale.urgent));
    if (sold.length) {
      const entry = {
        atMs: sale.startedAtMs,
        value: roundIsk(sold.reduce((sum, line) => sum + line.soldValue, 0)),
        lines: sold.map((line) => ({ typeID: line.typeID, name: typeName(line.typeID), quantity: line.sold })),
      };
      write(`/salesLog/${corpID}`, { sales: [entry, ...recentSales(corpID)].slice(0, MAX_LOG) });
    }
    return true;
  }

  // ---- why something did not sell ----

  // The unsold goods of the trade division (V-4): a line stays while one of
  // its stacks is still there, and leaves when it is sold or taken out.
  function blockedOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const stored = read(`/salesBlocked/${corpID}`);
    return stored && Array.isArray(stored.lines) ? stored.lines.filter((line) => inTrade(corpID, line)) : [];
  }

  // ---- other regions' bids (regional sales, S-2) ----

  const seenOf = (corpID) => {
    try {
      return sight ? sight.seenRegions(corpID) : [];
    } catch (_) {
      return [];
    }
  };

  // Types nobody buys in any seen region: kept, not quoted again until a new
  // region is seen, or for at most NO_BUYER_KEEP_MS (a day: then quoted once
  // more, and kept again if still nobody buys). /salesNoBuyer/<corp> =
  // { [typeID]: { regions: [regionID], markedAtMs } }, the seen regions the
  // type was checked against.
  const liveMark = (entry) => Boolean(entry) && Array.isArray(entry.regions) &&
    now() - (Number(entry.markedAtMs) || 0) < NO_BUYER_KEEP_MS;
  // A bid the board shows now ends it at once.
  // stationID: where the line would be quoted (0: the HQ); a station in a
  // region the type was not checked in is quoted there. urgent (a floor sale
  // needing cash): kept only while the price board's own reads (at most a
  // day old, gone after a restart) still show no bid in any seen region.
  function noBuyerKept(corpID, typeID, stationID = 0, urgent = false) {
    const stored = read(`/salesNoBuyer/${corpID}`);
    const entry = stored && stored[typeID];
    if (!liveMark(entry)) return false;
    if (board && board.best(corpID, typeID).length > 0) return false;
    if (urgent && !(board && board.checked(corpID, typeID))) return false;
    const seen = seenOf(corpID);
    if (!seen.length || !seen.every((regionID) => entry.regions.includes(regionID))) return false;
    const region = regionOf(stationID || (getCorporationRecord(corpID) || {}).stationID);
    return !region || entry.regions.includes(region);
  }

  // Remembers or forgets the types of a pass's lines: a NO_BUYER type the
  // board has read in every seen region with no bid is kept; a bid (HELD, or
  // on the board), or a type tried that was not blocked (it sold), clears it.
  // A reason that says nothing of buyers (RETRY, MARKET_DOWN, ...) leaves it.
  // partial: one trader's visit to one hub, which sees too little to mark a type.
  function rememberNoBuyer(corpID, tried, entries, partial = false) {
    if (!board || !sight) return;
    const stored = { ...(read(`/salesNoBuyer/${corpID}`) || {}) };
    let changed = false;
    const seen = seenOf(corpID);
    const blockedTypes = new Set(entries.map((entry) => entry.typeID));
    // A bid at one hub, even under the stop, is a buyer, whatever another hub answers.
    const bidOn = new Set(entries.filter((entry) => entry.reason === "HELD").map((entry) => entry.typeID));
    for (const typeID of Object.keys(stored)) {
      if (liveMark(stored[typeID])) continue;
      delete stored[typeID]; // a day old: quoted again
      changed = true;
    }
    for (const typeID of tried || []) {
      if (blockedTypes.has(typeID) || !stored[typeID]) continue;
      delete stored[typeID];
      changed = true;
    }
    for (const entry of entries) {
      const typeID = entry.typeID;
      const has = Boolean(stored[typeID]);
      const keptRegions = has && Array.isArray(stored[typeID].regions) ? stored[typeID].regions : [];
      const bid = board.best(corpID, typeID).length > 0 || bidOn.has(typeID);
      if (entry.reason === "NO_BUYER" && !bid && partial) continue;
      if (entry.reason === "NO_BUYER" && seen.length && board.checked(corpID, typeID) && !bid) {
        if (!has || !seen.every((regionID) => keptRegions.includes(regionID))) {
          stored[typeID] = { regions: seen, markedAtMs: now() };
          changed = true;
        }
      } else if (stored[typeID] && bid) {
        delete stored[typeID];
        changed = true;
      }
    }
    if (changed) write(`/salesNoBuyer/${corpID}`, Object.keys(stored).length ? stored : null);
  }

  // The types whose bids are worth reading in the seen regions: every type a
  // pass tried to sell (`tried`), the NO_BUYER ones first, so a type that
  // sells at home is weighed against the other regions too (sale runs, S-4).
  // Read in the background (at most BOARD_MAX_CALLS daemon calls, a read kept
  // for the sight window); the next pass's text, routes and kept list use the answer.
  function readBoard(corpID, tried, entries) {
    if (!board || !sight) return;
    const typeIDs = [...new Set([
      ...entries.filter((entry) => entry.reason === "NO_BUYER").map((entry) => entry.typeID),
      ...(tried || []),
    ].map((typeID) => toPositiveInt(typeID, 0)).filter((typeID) => typeID > 0))];
    if (!typeIDs.length) return;
    // Not awaited: the pass does not wait on up to BOARD_MAX_CALLS daemon
    // calls. Every failure, thrown at once or later, ends in a warning.
    try {
      Promise.resolve(board.refresh(corpID, typeIDs)).catch((error) => warn(`corp=${corpID} price board: ${error.message}`));
    } catch (error) {
      warn(`corp=${corpID} price board: ${error.message}`);
    }
  }

  const iskText = (value) => Math.round(value).toLocaleString("en-US");

  function noBuyerText(corpID, typeID, quoted, stationID) {
    const name = typeName(typeID);
    const seen = seenOf(corpID);
    if (board && seen.length && board.checked(corpID, typeID)) {
      const best = board.best(corpID, typeID)[0];
      if (best) {
        const at = stationID || (getCorporationRecord(corpID) || {}).stationID;
        const pays = `${iskText(best.price)} ISK`;
        // The best bid is in the line's own region, out of its reach.
        if (regionOf(at) && regionOf(at) === best.regionID) return `No buyer for ${name} in reach of ${stationName(at)}; elsewhere in ${regionNameByID(best)} pays ${pays}`;
        return `No buyer for ${name} in ${regionName(at)}; ${regionNameByID(best)} pays ${pays}`;
      }
      return `No buyer for ${name} in the ${seen.length} region${seen.length === 1 ? "" : "s"} seen in the last day`;
    }
    if (seen.length && noBuyerKept(corpID, typeID, stationID)) return `No buyer for ${name} in the ${seen.length} region${seen.length === 1 ? "" : "s"} seen in the last day`;
    return `No buyer for ${name} in ${regionName(stationID || (getCorporationRecord(corpID) || {}).stationID)}`;
  }

  // " plus 5%" for a stance that asks more than the unit cost.
  const marginWords = (corpID) => {
    const percent = Math.round((goodStop(corpID, 1).margin - 1) * 100);
    return percent > 0 ? ` plus ${percent}%` : "";
  };

  function blockText(corpID, typeID, quoted, stationID = 0) {
    const name = typeName(typeID);
    switch (quoted.reason) {
      case "NO_BUYER": return noBuyerText(corpID, typeID, quoted, stationID);
      case "HELD": return quoted.resting
        ? `Resting ${name}: the corp's own sales have pushed the bid down, not to its stop; more sells as it recovers`
        : quoted.minVolume
        ? `Holding ${name}: the bid takes no fewer than ${numberWords(quoted.minVolume)} at once`
        : quoted.pressed
        ? `Holding ${name}: the corp's own sales have pushed the bid down to its stop of ${quoted.holdBelow} ISK; it waits for the bid to recover`
        : quoted.atCost
        ? `Holding ${name}: the best bid nets ${quoted.bestNet} ISK, under its unit cost${marginWords(corpID)} of ${quoted.holdBelow} ISK`
        : `Holding ${name}: the best bid nets ${quoted.bestNet} ISK, under the 30-day low of ${quoted.holdBelow} ISK after tax`;
      case "NO_TRADER": return "No trader: the corp has no industrialist to sell";
      case "MARKET_DOWN": return "The market is not answering";
      case "NO_HQ": return "The corp has no HQ station";
      case "RETRY": return `${name} sold nothing at the last try; tried again after a pause`;
      default: return `${name} not sold (${quoted.reason})`;
    }
  }

  // Replaces the reasons for the types just tried; others stay. Only the
  // trade division's stacks are listed (V-4); the reasons for general stock
  // (ore, minerals) still feed the no-buyer memory below, unlisted.
  function noteBlocked(corpID, tried, blocked, partial = false) {
    const kept = blockedOf(corpID).filter((line) => !tried.has(line.typeID));
    write(`/salesBlocked/${corpID}`, { lines: [...kept, ...blocked.filter((line) => inTrade(corpID, line))], updatedAtMs: now() });
    rememberNoBuyer(corpID, tried, blocked, partial);
    readBoard(corpID, tried, blocked);
  }

  // The unsold goods (regional sales S-3, scout trips; corp selling v2, V-10),
  // from the blocked lines noted within UNSOLD_FRESH_MS (older ones are for
  // goods nothing tries to sell any more: the stock gone). Only the trade
  // division's lines are listed (V-4), so general stock (ore, minerals) with
  // no buyer sends no scout:
  //   NO_BUYER  no bid in any seen region (the board has read every seen
  //             region for the type and found none, or the type is kept as
  //             unsold); minPrice 0
  //   HELD      no seen region's best bid reaches the hold line, as far as
  //             the board has read (the gross bid against the line: tax not
  //             counted); minPrice the hold line
  //   pressed out  a HELD line whose stop is the unit cost, or that the
  //             corp's own sales pushed down to its stop, and that the
  //             sale-run route (lib/market/saleRoute) would carry to no
  //             other seen region: the marginal net is under the unit cost
  //             everywhere seen; minPrice the stop
  // A HELD line that only rests (over its stop, pressed for now) has a buyer.
  // [{ typeID, quantity, minPrice, unitCost? }], quantity being what the
  // blocked lines' stacks still hold (a stack counted once). Nothing without
  // seen regions.
  function unsoldLines(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !board || !sight) return [];
    const units = new Map(); // typeID -> Map<itemID, quantity>
    const floors = new Map(); // typeID -> the bid a buyer must reach
    let kept = null; // /salesNoBuyer, read once
    const noneSeen = (typeID) => {
      if (board.checked(corpID, typeID) && board.best(corpID, typeID).length === 0) return true;
      if (kept === null) kept = read(`/salesNoBuyer/${corpID}`) || {};
      return liveMark(kept[typeID]) && seenOf(corpID).every((regionID) => kept[typeID].regions.includes(regionID));
    };
    const reached = (typeID, price) => board.best(corpID, typeID).some((bid) => Number(bid.price) >= price);
    // What a gross bid keeps after the sales tax (8% when the trader's is not known).
    const grossShare = () => {
      let tax = 0.08;
      if (typeof deps.salesTax === "function") {
        try {
          const rate = Number(deps.salesTax(corpID));
          if (Number.isFinite(rate) && rate >= 0 && rate < 1) tax = rate;
        } catch (_) {
          tax = 0.08;
        }
      }
      return 1 - tax;
    };
    // Some other seen region would take the type at or over the stop.
    const carriedElsewhere = (typeID, stop) => {
      const hq = hqStationOf(corpID);
      if (!saleRuns || !saleRuns.route || !hq) return false;
      const choice = saleRuns.route.choose(corpID, { typeID, fromStationID: hq, homeNet: 0, holdBelow: 0, unitCost: stop, urgent: false, resting: true });
      return Boolean(choice && !choice.home);
    };
    for (const entry of blockedOf(corpID)) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (!typeID || !Array.isArray(entry.items) || !(now() - (Number(entry.atMs) || 0) < UNSOLD_FRESH_MS)) continue;
      let minPrice = null;
      try {
        const stop = Number(entry.holdBelow) || 0;
        // The stop is net of tax per unit; bids (and the scouts' judge) are gross.
        const gross = stop / grossShare();
        if (entry.reason === "NO_BUYER" && noneSeen(typeID)) minPrice = 0;
        else if (entry.reason === "HELD" && !entry.resting && (!reached(typeID, gross) || (entry.pressedOut && !carriedElsewhere(typeID, stop)))) minPrice = gross;
      } catch (_) {
        minPrice = null;
      }
      if (minPrice === null) continue;
      floors.set(typeID, Math.max(floors.get(typeID) || 0, minPrice));
      const stacks = units.get(typeID) || new Map();
      for (const item of entry.items) {
        const itemID = toPositiveInt(item && item.itemID, 0);
        if (itemID) stacks.set(itemID, Math.max(stacks.get(itemID) || 0, toPositiveInt(item.quantity, 0)));
      }
      units.set(typeID, stacks);
    }
    const out = [];
    for (const [typeID, stacks] of units) {
      let quantity = 0;
      for (const [itemID, wanted] of stacks) quantity += Math.min(wanted, stackQuantity(itemID));
      const unitCost = costOf(corpID, typeID);
      if (quantity > 0) out.push({ typeID, quantity, minPrice: floors.get(typeID) || 0, ...(unitCost > 0 ? { unitCost } : {}) });
    }
    return out.sort((a, b) => a.typeID - b.typeID);
  }

  // ---- moon ore nobody buys (regional sales, S-5) ----
  //
  // Moon ore (isMoonOre) that no seen region buys is reprocessed for the
  // minerals it holds when a seen region bids for one of them; the minerals
  // then sell as any surplus mineral, and the moon materials sell as their
  // own bucket (V-5) when a bid reaches them. When no seen region bids for the ore or for its minerals it is
  // kept, not quoted: "Keeping X: no buyer for it or its minerals in the N
  // regions seen". Ore a seen region buys sells as any ore. Until the price
  // board has read what it needs the ore stays in the ordinary flow (quoted,
  // noted as unsold), and the board is asked for its minerals in the background.
  // The verdict is made from the regions the board has read: a region seen
  // but not read yet (a scout just landed) changes nothing until its read
  // shows a bid, so the reprocessing order does not come and go as regions
  // are added. The ore with no read anywhere goes by the kept list.
  //   "sell" | "reprocess" | "keep" | "unknown"
  const readSomewhere = (corpID, typeID) => (typeof board.readIn === "function"
    ? board.readIn(corpID, typeID).length > 0 : board.checked(corpID, typeID));
  function moonVerdict(corpID, typeID) {
    if (!board || !sight || !isMoonOre(typeID) || !seenOf(corpID).length) return "sell";
    const oreBids = readSomewhere(corpID, typeID) ? board.best(corpID, typeID).length > 0 : !noBuyerKept(corpID, typeID);
    if (oreBids) return "sell";
    const minerals = [...new Set(materialsOf(typeID).map((entry) => toPositiveInt(entry && (entry.materialTypeID ?? entry.typeID), 0)))]
      .filter((id) => id > 0 && isMineral(id));
    // Nothing known of what it yields (static data unreadable): left in the ordinary flow.
    if (!minerals.length) return "unknown";
    if (minerals.some((id) => board.best(corpID, id).length > 0)) return "reprocess";
    // Seen regions not read yet for a mineral are read in the background; a
    // bid found there turns the verdict to "reprocess" on a later pass.
    const unread = minerals.filter((id) => !board.checked(corpID, id));
    if (unread.length) {
      try {
        Promise.resolve(board.refresh(corpID, unread)).catch((error) => warn(`corp=${corpID} price board: ${error.message}`));
      } catch (error) {
        warn(`corp=${corpID} price board: ${error.message}`);
      }
    }
    // Every mineral read somewhere, none with a bid: kept.
    return minerals.every((id) => readSomewhere(corpID, id)) ? "keep" : "unknown";
  }

  // The verdict for one surplus line: a stack under one reprocessing portion
  // gives no minerals, so ore "to reprocess" in such a stack is kept
  // ("keep-portion": its minerals do sell, the stack is too small).
  //
  // Ore or refined (corp selling v2, V-7): an ore stack of the general stock
  // is also priced as its minerals (moon ore: and its moon materials, where
  // they have bids), each route by its marginal curve (valueOn) at its best
  // seen station, after sales tax. The ore route wins ties and anything within
  // ORE_TIE_MARGIN; the refined route wins only by more. Whole stacks only
  // (`whole`: itemID -> stack size, from the stacks the line was cut from): a
  // stack the stock reserve cuts into is sold as ore. Not decided without
  // refineYield, a price board and `whole`.
  const ORE_TIE_MARGIN = 0.05;

  // What `units` of a type bring at the best seen station, by the curve
  // (the pressure book's anchor and the corp's own pressure there), or at the
  // flat bid without a book; no more units than that bid's read quantity.
  function valueOn(corpID, typeID, units) {
    if (!(units > 0)) return 0;
    const tax = salesTaxOf(corpID);
    let best = 0;
    for (const bid of board.best(corpID, typeID) || []) {
      const price = Number(bid.seenPrice) > 0 ? Number(bid.seenPrice) : Number(bid.price);
      if (!(price > 0)) continue;
      const quantity = toPositiveInt(bid.quantity, 0) > 0 ? Math.min(units, toPositiveInt(bid.quantity, 0)) : units;
      const where = { typeID, stationID: toPositiveInt(bid.stationID, 0), regionID: toPositiveInt(bid.regionID, 0) };
      let net = price * quantity * (1 - tax);
      const curve = pressure && typeof pressure.curve === "function" ? pressure.curve(where, price) : null;
      if (curve && curve.anchor > 0) net = pressureModel.revenue({ anchor: curve.anchor, pressure: Number(curve.pressure) || 0, quantity, tax }).net;
      best = Math.max(best, net);
    }
    return best;
  }

  // { ore, refined } in ISK for a whole stack line, or null when it cannot be told.
  function routeValues(corpID, line) {
    const typeID = line.typeID;
    const yieldShare = refineYieldOf(corpID, typeID);
    if (!(yieldShare > 0)) return null;
    const portions = Math.floor(line.quantity / portionOf(typeID));
    let refined = 0;
    for (const entry of materialsOf(typeID)) {
      const materialID = toPositiveInt(entry && (entry.materialTypeID ?? entry.typeID), 0);
      const perPortion = Number(entry && entry.quantity) || 0;
      if (materialID > 0) refined += valueOn(corpID, materialID, Math.floor(portions * perPortion * yieldShare));
    }
    return { ore: valueOn(corpID, typeID, line.quantity), refined };
  }

  function refinedWins(corpID, line, whole) {
    if (!board || !sight || !(whole instanceof Map) || !isOreType(line.typeID) || !seenOf(corpID).length) return false;
    if (line.quantity !== whole.get(line.itemID) || line.quantity < portionOf(line.typeID)) return false;
    const values = routeValues(corpID, line);
    return Boolean(values) && values.refined > 0 && values.refined > values.ore * (1 + ORE_TIE_MARGIN);
  }

  function moonLineVerdict(corpID, line, whole = null) {
    const verdict = moonVerdict(corpID, line.typeID);
    if (verdict === "sell" && refinedWins(corpID, line, whole)) return "reprocess";
    return verdict === "reprocess" && line.quantity < portionOf(line.typeID) ? "keep-portion" : verdict;
  }

  const wholeOf = (stacks) => new Map((stacks || []).map((item) => [item.itemID, quantityOf(item)]));

  // surplus lines less the moon ore this pass reprocesses or keeps; notes
  // ({ tried, blocked }) gets the types dealt with, and a line for each one kept.
  function moonSplit(corpID, surplus, notes, whole = null) {
    if (!board || !sight) return surplus;
    const rest = [];
    for (const line of surplus) {
      const verdict = moonLineVerdict(corpID, line, whole);
      if (verdict === "sell" || verdict === "unknown") {
        rest.push(line);
        continue;
      }
      notes.tried.add(line.typeID);
      if (verdict === "keep") {
        const count = seenOf(corpID).length;
        notes.blocked.push({
          ...blockedEntry(corpID, line.typeID, { reason: "NO_BUYER" }, line.stationID, line),
          text: `Keeping ${typeName(line.typeID)}: no buyer for it or its minerals in the ${count} region${count === 1 ? "" : "s"} seen`,
        });
      } else if (verdict === "keep-portion") {
        notes.blocked.push({
          ...blockedEntry(corpID, line.typeID, { reason: "NO_BUYER" }, line.stationID, line),
          text: `Keeping ${typeName(line.typeID)}: under one reprocessing portion (${numberWords(line.quantity)} of ${numberWords(portionOf(line.typeID))})`,
        });
      }
    }
    return rest;
  }

  // Whether any moon ore could be reprocessed for sale: the corp is below its
  // floor, and the price board is on.
  function reprocessesForSale(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return Boolean(corpID && board && sight && gapOf(corpID));
  }

  // The moon ore stacks (of `stacks`, one office's Industry division) the
  // work queue's reprocessing should turn into minerals for sale: surplus
  // moon ore, whole stacks only (a reprocessing takes a whole stack, so a
  // stack the stock reserve cuts into is kept), while the corp is below its
  // floor (as with any surplus sale). Returns the itemIDs.
  function reprocessForSale(corporationID, stacks) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !board || !sight || !gapOf(corpID)) return [];
    const jobBoard = getBoard(corpID);
    if (!jobBoard) return [];
    const list = typeof stacks === "function" ? stacks() : stacks;
    const whole = wholeOf(list);
    const surplus = surplusStacks({ stacks: freeOf(list, pendingUse(corpID)), board: jobBoard, isMineral, corporationID: corpID, isIce, isGas, reservePercent: reservePercentOf(corpID), useLastWeek: useLastWeek(corpID), isPi, isMoonMaterial, piTargets: piTargetsOf(corpID) });
    return surplus
      .filter((line) => line.quantity === whole.get(line.itemID) && moonLineVerdict(corpID, line, whole) === "reprocess")
      .map((line) => line.itemID);
  }

  // A type held at several trade hubs: its lines go best net quote first
  // (the stable order keeps the hub order on ties). Other lines keep their order.
  async function bestHubFirst(corpID, wanted, urgent, quote = (request) => trader.quote(request)) {
    const stations = new Map(); // typeID -> Map<stationID, quantity>
    for (const want of wanted) {
      if (!want.stationID) continue;
      const map = stations.get(want.typeID) || new Map();
      map.set(want.stationID, (map.get(want.stationID) || 0) + want.quantity);
      stations.set(want.typeID, map);
    }
    const net = new Map(); // `${typeID}:${stationID}` -> net per unit
    for (const [typeID, map] of stations) {
      if (map.size < 2) continue;
      for (const [stationID, quantity] of map) {
        const quoted = await quote({ corporationID: corpID, typeID, quantity, urgent, stationID, stop: stopOf(corpID, urgent, typeID) });
        net.set(`${typeID}:${stationID}`, quoted.ok ? quoted.value / quoted.quantity : -1);
      }
    }
    if (!net.size) return wanted;
    const first = new Map(); // typeID -> index of its first line
    wanted.forEach((want, index) => { if (!first.has(want.typeID)) first.set(want.typeID, index); });
    return wanted.map((want, index) => ({ want, index }))
      .sort((a, b) => (first.get(a.want.typeID) - first.get(b.want.typeID)) ||
        ((net.get(`${b.want.typeID}:${b.want.stationID}`) || 0) - (net.get(`${a.want.typeID}:${a.want.stationID}`) || 0)) || (a.index - b.index))
      .map((entry) => entry.want);
  }

  // Quotes lines and starts a sale: [{ itemID, typeID, quantity }], sold in
  // order until `upTo` ISK of net proceeds (Infinity for all). Resolves the
  // net ISK sold (an estimate at the quoted bids), or null when nothing sold.
  async function sell(corpID, key, wanted, upTo, why, urgent) {
    const sale = await startSale(corpID, key, wanted, upTo, why, urgent);
    if (!sale) return null;
    const total = roundIsk(sale.lines.reduce((sum, line) => sum + (line.soldValue || 0), 0));
    return total > 0 ? total : null;
  }

  // item: the stack the line would have sold ({ itemID, quantity }); kept as
  // items [{ itemID, quantity }] so the unsold surplus can be valued
  // (unsoldLines), with when it was noted and a held line's hold line.
  const blockedEntry = (corpID, typeID, quoted, stationID, item = null) => {
    const itemID = toPositiveInt(item && item.itemID, 0);
    const quantity = toPositiveInt(item && item.quantity, 0);
    return {
      typeID, name: typeName(typeID), reason: quoted.reason, text: blockText(corpID, typeID, quoted, stationID), atMs: now(),
      ...(itemID && quantity ? { items: [{ itemID, quantity }] } : {}),
      ...(quoted.reason === "HELD" && Number(quoted.holdBelow) > 0 ? { holdBelow: Number(quoted.holdBelow) } : {}),
      // V-10: the stop is the unit cost, or the corp's own sales pushed the bid down to it.
      ...(quoted.reason === "HELD" && (quoted.pressed || quoted.atCost) ? { pressedOut: true } : {}),
      // The bid itself is under the unit cost (the Market page's words).
      ...(quoted.reason === "HELD" && quoted.atCost && !quoted.pressed ? { atCost: true } : {}),
      ...(quoted.reason === "HELD" && quoted.resting ? { resting: true } : {}),
      ...(quoted.reason === "HELD" && quoted.minVolume ? { minVolume: Number(quoted.minVolume) } : {}),
    };
  };

  // The units the pressure cap allows (quoted.capUnits; a capped quote
  // without it: what it took), Infinity when none: shared by every stack of a
  // type at a hub within one plan or one trader's visit (V-6). Takes up to
  // `quantity` from the budget under `key`, and returns what it may sell.
  function capOf(quoted) {
    if (Number.isFinite(Number(quoted && quoted.capUnits))) return Math.max(0, Number(quoted.capUnits));
    return quoted && quoted.capped ? toPositiveInt(quoted.quantity, 0) : Infinity;
  }

  function takeFromCap(budget, key, quoted, quantity) {
    if (!budget.has(key)) budget.set(key, capOf(quoted));
    const take = Math.min(quantity, budget.get(key));
    if (take > 0) budget.set(key, budget.get(key) - take);
    return take;
  }

  // The floor sale's order (V-6): type by type, cheapest damage first, the
  // type whose next 10M ISK of sales loses least to the corp's own pressure
  // at its hub (pressureBook lossOn, from the quote's top bid) going first,
  // instead of the fixed ore, gas, minerals, PI order. A type with no curve
  // (no book, no bid) keeps its place after those that have one. Lines of a
  // type stay together, in their order.
  async function cheapestDamageFirst(corpID, wanted, quote) {
    if (!pressure || typeof pressure.lossOn !== "function") return wanted;
    const loss = new Map(); // typeID -> ISK lost on the next 10M
    for (const want of wanted) {
      if (loss.has(want.typeID)) continue;
      loss.set(want.typeID, Infinity);
      // Kept as no buyer: not quoted again (planLines skips it too).
      if (noBuyerKept(corpID, want.typeID, want.stationID, true)) continue;
      try {
        const quoted = await quote({ corporationID: corpID, typeID: want.typeID, quantity: want.quantity, urgent: true, ...(want.stationID ? { stationID: want.stationID } : {}), stop: stopOf(corpID, true, want.typeID) });
        if (!quoted || !quoted.ok || !(Number(quoted.bestPrice) > 0)) continue;
        const stationID = hubOf(corpID, want);
        const lost = Number(pressure.lossOn({ typeID: want.typeID, stationID, regionID: regionOf(stationID) }, Number(quoted.bestPrice)));
        if (Number.isFinite(lost)) loss.set(want.typeID, lost);
      } catch (error) {
        warn(`corp=${corpID} ${typeName(want.typeID)}: pressure unreadable: ${error.message}`);
      }
    }
    const first = new Map(); // typeID -> index of its first line
    wanted.forEach((want, index) => { if (!first.has(want.typeID)) first.set(want.typeID, index); });
    const rank = (typeID) => loss.get(typeID);
    return wanted.map((want, index) => ({ want, index }))
      .sort((a, b) => {
        const la = rank(a.want.typeID);
        const lb = rank(b.want.typeID);
        if (la !== lb) return la === Infinity ? 1 : lb === Infinity ? -1 : la - lb;
        return (first.get(a.want.typeID) - first.get(b.want.typeID)) || (a.index - b.index);
      })
      .map((entry) => entry.want);
  }

  // Quotes `wanted` in sale order (the best hub first) until `upTo` ISK of
  // net proceeds: { lines (stage "planned"), tried, blocked }. quote: the
  // trader's quote, or a pass's cached one.
  // routed (the floor sale on the work queue, with sale runs): a line
  // another seen region buys better after the haul is planned at that net,
  // even when nobody buys it at the hub; tradeOrders then tags it for a run.
  // One that waited long enough (waits) covers the gap only with what a bid at
  // home takes of it, so other goods are planned for the rest. All such lines
  // together are planned for no more than the gap: should their run set off
  // after all, the sale brings at most that much over it, and from then on the
  // run's value counts against the gap (runsPending). The trader stops at the
  // floor whatever is planned (sellAt).
  async function planLines(corpID, wanted, upTo, urgent, ask = (request) => trader.quote(request), { routed = false, waits = null } = {}) {
    const flagID = industryFlag(corpID);
    // Each quote asked once in this plan (the damage order and the lines share them).
    const asked = new Map();
    const quote = (request) => {
      const key = JSON.stringify([request.typeID, request.stationID || 0, request.quantity, request.urgent ? 1 : 0, request.stop || null]);
      if (!asked.has(key)) asked.set(key, ask(request));
      return asked.get(key);
    };
    let gap = upTo;
    let lateGap = upTo; // what lines that waited too long may still be planned for
    const lines = [];
    const tried = new Set();
    const blocked = [];
    const bidTaken = new Map(); // `${stationID}:${typeID}` -> units of that bid this pass's run lines already plan
    const capLeft = new Map(); // `${stationID}:${typeID}` -> units the pressure cap still allows at home this plan (stacks share it)
    const ordered = urgent ? await cheapestDamageFirst(corpID, wanted, quote) : wanted;
    for (const want of await bestHubFirst(corpID, ordered, urgent, quote)) {
      if (!(gap > 0)) break;
      tried.add(want.typeID);
      // Nobody buys it in any seen region: kept, not quoted again until a new region is seen.
      if (noBuyerKept(corpID, want.typeID, want.stationID, urgent)) {
        blocked.push(blockedEntry(corpID, want.typeID, { reason: "NO_BUYER" }, want.stationID, want));
        continue;
      }
      const quoted = await quote({ corporationID: corpID, typeID: want.typeID, quantity: want.quantity, urgent, ...(want.stationID ? { stationID: want.stationID } : {}), stop: stopOf(corpID, urgent, want.typeID) });
      let remote = routed ? await remoteChoice(corpID, want.typeID, hubOf(corpID, want), quoted, urgent) : null;
      // A run sells no more than the region's bid takes, less what earlier
      // lines of this pass plan for the same bid.
      const bidKey = remote ? `${remote.stationID}:${want.typeID}` : "";
      const late = Boolean(remote && waits && waits.overdue(want.typeID, hubOf(corpID, want), urgent));
      const homeKey = `${hubOf(corpID, want)}:${want.typeID}`;
      let runUnits = 0;
      if (remote) {
        const left = late ? lateGap : gap;
        const room = remote.bidQuantity > 0 ? Math.max(0, remote.bidQuantity - (bidTaken.get(bidKey) || 0)) : Infinity;
        const most = Math.min(toPositiveInt(want.quantity, 0), room);
        runUnits = Number.isFinite(left) ? Math.min(most, Math.ceil(Math.max(0, left) / remote.net)) : most;
      }
      // A line too small for a run of its own (as many units as it would
      // carry) is planned at home (a run of several lines is weighed again
      // when the producer tags them).
      if (remote && (!(runUnits > 0) || runGain(remote, runUnits) < minRunGain())) remote = null;
      // Nor is one no pilot could fly.
      if (remote && !canFly(corpID, [{ itemID: want.itemID, typeID: want.typeID, quantity: runUnits, urgent, run: remote }]).has(0)) remote = null;
      if (!quoted.ok && !remote) {
        blocked.push(blockedEntry(corpID, want.typeID, quoted, want.stationID, want));
        if (quoted.reason === "NO_TRADER" || quoted.reason === "MARKET_DOWN" || quoted.reason === "NO_HQ") break;
        continue;
      }
      const perUnit = remote ? remote.net : quoted.value / quoted.quantity;
      let quantity = remote ? runUnits : (Number.isFinite(gap) ? Math.min(quoted.quantity, Math.ceil(gap / perUnit)) : quoted.quantity);
      // Stacks of one type at one hub share the quote's cap: a second stack
      // may not sell the same units' room again within the plan.
      if (!remote) {
        quantity = takeFromCap(capLeft, homeKey, quoted, quantity);
        if (!(quantity > 0)) continue;
      }
      if (remote) bidTaken.set(bidKey, (bidTaken.get(bidKey) || 0) + quantity);
      let value = roundIsk(quantity * perUnit);
      let covers = value;
      if (remote && late) {
        lateGap = roundIsk(lateGap - value);
        const homeNet = quoted.ok ? quoted.value / quoted.quantity : 0;
        const homeUnits = homeNet > 0 ? takeFromCap(capLeft, homeKey, quoted, Math.min(quoted.quantity, Number.isFinite(gap) ? Math.ceil(gap / homeNet) : quoted.quantity)) : 0;
        covers = roundIsk(homeUnits * homeNet);
        quantity = Math.max(quantity, homeUnits);
        value = Math.max(value, covers);
      }
      lines.push({
        itemID: want.itemID, typeID: want.typeID, quantity, price: remote ? remote.bid : quoted.price, value,
        traderID: remote ? 0 : quoted.traderID, flagID: toPositiveInt(want.flagID, 0) || flagID, stage: "planned", ...(want.stationID ? { stationID: want.stationID } : {}),
        ...(!remote && Number(quoted.anchor) > 0 ? { anchor: Number(quoted.anchor) } : {}),
      });
      gap = roundIsk(gap - covers);
    }
    return { lines, tried, blocked };
  }

  // sell() without the total: resolves the sale (its lines as settled so far) or null.
  async function startSale(corpID, key, wanted, upTo, why, urgent) {
    const { lines, tried, blocked } = await planLines(corpID, wanted, upTo, urgent);
    // A type that sells at one trade hub is not blocked by another hub's answer.
    noteBlocked(corpID, tried, blocked.filter((entry) => !lines.some((line) => line.typeID === entry.typeID)));
    if (!lines.length) return null;
    const sale = { key, why, startedAtMs: now(), lines, ...(urgent ? { urgent: true } : {}) };
    if (!write(salePath(corpID, key), sale)) return null;
    await settle(corpID, sale);
    return sale;
  }

  // Up to `quantity` of `typeID` from `stacks`, in item order: sale lines.
  function productLines(corpID, typeID, quantity, stacks) {
    let left = toPositiveInt(quantity, 0);
    const wanted = [];
    for (const item of (stacks || []).filter((entry) => toPositiveInt(entry.typeID, 0) === toPositiveInt(typeID, 0) &&
      toPositiveInt(entry.ownerID, corpID) === corpID && Number(entry.singleton) !== 1)
      .sort((a, b) => toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0))) {
      if (!(left > 0)) break;
      const take = Math.min(left, quantityOf(item));
      if (take > 0) {
        wanted.push({
          itemID: item.itemID, typeID: toPositiveInt(typeID, 0), quantity: take,
          ...(toPositiveInt(item.flagID, 0) ? { flagID: toPositiveInt(item.flagID, 0) } : {}),
          ...(item.stationID ? { stationID: item.stationID } : {}),
        });
      }
      left -= take;
    }
    return wanted;
  }

  // A sale job's products: up to `quantity` of `typeID` from `stacks` (loose
  // items where the job put them). key: unique per job. stationID (step 11b,
  // 0 for the HQ): where the job was built; given, and that office is not a
  // trade hub while one exists away from the HQ, the products are held for
  // the planner to move and sold at the trade hub later (see the header).
  async function sellProducts({ corporationID, key, typeID, quantity, stacks, stationID, unitCost }) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !key) return null;
    // V-6: what the units cost to make (the trade division's stop).
    addCost(corpID, typeID, quantity, unitCost, key, stationID);
    if (stationID !== undefined) {
      const hubs = remoteTradeHubs(corpID);
      const builtAt = toPositiveInt(stationID, 0) || hqStationOf(corpID);
      if (hubs.length && builtAt && !hubs.some((hub) => hub.stationID === builtAt)) {
        hold(corpID, key, { typeID: toPositiveInt(typeID, 0), quantity: toPositiveInt(quantity, 0), stationID: builtAt });
        return null;
      }
    }
    const saleKey = `dcsell:${corpID}:${key}`.replace(/\//g, "_");
    if (onQueue) {
      // On the work queue: the lines wait for a trader (units other sales
      // already want are left to them).
      const wanted = productLines(corpID, typeID, quantity, freeOf(stacks, pendingUse(corpID)));
      if (wanted.length) want(corpID, saleKey, wanted, { why: "sale job", urgent: false });
      return null;
    }
    const wanted = productLines(corpID, typeID, quantity, stacks);
    if (!wanted.length) return null;
    return sell(corpID, saleKey, wanted, Infinity, "sale job", false);
  }

  // ---- sale-job products held for a trade hub (step 11b) ----

  const heldPath = (corpID) => `/saleHeld/${corpID}`;

  function heldOf(corpID) {
    const stored = read(heldPath(corpID));
    return stored && stored.entries && typeof stored.entries === "object" ? { ...stored.entries } : {};
  }

  function hqStationOf(corpID) {
    try {
      return toPositiveInt((getCorporationRecord(corpID) || {}).stationID, 0);
    } catch (_) {
      return 0;
    }
  }

  function hold(corpID, key, entry) {
    if (!entry.typeID || !entry.quantity) return;
    const entries = heldOf(corpID);
    if (entries[key]) return;
    entries[key] = { ...entry, sinceMs: now() };
    write(heldPath(corpID), { entries });
  }

  // The held products of sale jobs built at one office, from its `stacks`
  // ([{ itemID, typeID, quantity }]) in item order: Map itemID -> quantity.
  function heldItems(corporationID, stationID, stacks) {
    const held = new Map(); // typeID -> quantity still to place
    for (const entry of Object.values(heldOf(toPositiveInt(corporationID, 0)))) {
      if (toPositiveInt(entry && entry.stationID, 0) !== toPositiveInt(stationID, 0)) continue;
      held.set(entry.typeID, (held.get(entry.typeID) || 0) + toPositiveInt(entry.quantity, 0));
    }
    const items = new Map();
    if (!held.size) return items;
    for (const stack of [...(stacks || [])].sort((a, b) => toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0))) {
      const left = held.get(toPositiveInt(stack.typeID, 0)) || 0;
      const take = Math.min(left, toPositiveInt(stack.quantity, 0));
      if (!(take > 0)) continue;
      items.set(stack.itemID, take);
      held.set(toPositiveInt(stack.typeID, 0), left - take);
    }
    return items;
  }

  // Sells what of the held products has reached a trade hub's office (the
  // HQ's when no trade hub is away from it any more).
  async function sellHeld(corpID) {
    const entries = heldOf(corpID);
    const keys = Object.keys(entries).sort();
    if (!keys.length) return;
    let stacks = null;
    let changed = false;
    // itemID -> quantity sold from it this pass (on the work queue: also what
    // other sales already want).
    const used = onQueue ? pendingUse(corpID) : new Map();
    for (const key of keys) {
      const entry = entries[key];
      if (!entry || !(now() - (Number(entry.sinceMs) || 0) < HELD_MAX_MS)) {
        warn(`corp=${corpID} sale job ${key} dropped: not sold in ${HELD_MAX_MS / 86_400_000} days`);
        delete entries[key];
        changed = true;
        continue;
      }
      if (!stacks) {
        const hubs = remoteTradeHubs(corpID);
        stacks = hubs.length
          ? hubs.flatMap((hub) => (productStacks(corpID, hub.isHQ ? 0 : hub.stationID) || []).map((item) => ({ ...item, stationID: hub.stationID })))
          : (productStacks(corpID, 0) || []);
      }
      const free = stacks.map((item) => ({ ...item, stacksize: undefined, quantity: quantityOf(item) - (used.get(item.itemID) || 0) }));
      const wanted = productLines(corpID, entry.typeID, entry.quantity, free);
      if (!wanted.length) continue;
      if (onQueue) {
        // On the work queue: what reached a trade hub waits there for a trader.
        // Kept as no buyer: no line. The trade division offers its own goods
        // again by itself, so they are no longer held; others stay held. LU:
        // with the trade division off nothing would: the line is what keeps
        // goods at a hub there (wantedAt), so every one gets it.
        const tradeOn = tradeFlagOf(corpID) > 0;
        const offer = wanted.filter((line) => !tradeOn || !noBuyerKept(corpID, line.typeID, line.stationID));
        if (offer.length && !want(corpID, `dcsell:${corpID}:${key}:${now()}`.replace(/\//g, "_"), offer, { why: "sale job", urgent: false })) continue;
        const settled = [...offer, ...wanted.filter((line) => tradeStacks && !offer.includes(line) && line.flagID && line.flagID === tradeFlagOf(corpID))];
        if (!settled.length) continue;
        for (const line of settled) used.set(line.itemID, (used.get(line.itemID) || 0) + line.quantity);
        const left = toPositiveInt(entry.quantity, 0) - settled.reduce((sum, line) => sum + line.quantity, 0);
        if (left > 0) entries[key] = { ...entry, quantity: left };
        else delete entries[key];
        changed = true;
        continue;
      }
      const sale = await startSale(corpID, `dcsell:${corpID}:${key}:${now()}`.replace(/\//g, "_"), wanted, Infinity, "sale job", false);
      if (!sale) continue;
      for (const line of sale.lines) used.set(line.itemID, (used.get(line.itemID) || 0) + line.quantity);
      // Lines a restart may still finish count as sold.
      const units = sale.lines.reduce((sum, line) => sum + (line.stage === "done" ? line.sold || 0 : line.quantity), 0);
      const left = toPositiveInt(entry.quantity, 0) - units;
      if (left > 0) entries[key] = { ...entry, quantity: left };
      else delete entries[key];
      changed = true;
    }
    if (changed) write(heldPath(corpID), Object.keys(entries).length ? { entries } : null);
  }

  // ---- the trade division, offered every pass (V-6) ----

  // The trade division's stacks at the corp's sale stations (the trade hubs
  // when one is away from the HQ, else the HQ), with their station.
  function tradeGoods(corpID) {
    if (!tradeStacks) return [];
    try {
      const hubs = remoteTradeHubs(corpID);
      return hubs.length
        ? hubs.flatMap((hub) => (tradeStacks(corpID, hub.isHQ ? 0 : hub.stationID) || []).map((item) => ({ ...item, stationID: hub.stationID })))
        : (tradeStacks(corpID, 0) || []);
    } catch (error) {
      readFailures += 1;
      warn(`corp=${corpID} trade division unreadable: ${error.message}`);
      return [];
    }
  }

  // Whether a trade-division stack is the corp's to offer.
  const isOffered = (corpID, item) => Number(item.singleton) !== 1 && toPositiveInt(item.ownerID, corpID) === corpID;
  // The trade division's units no sale wants yet.
  const freeGoods = (corpID) => freeOf(tradeGoods(corpID), pendingUse(corpID)).filter((item) => isOffered(corpID, item));

  // noBuyerKept, each type and station asked once.
  function keptOnce(corpID) {
    const asked = new Map();
    return (typeID, stationID, urgent = false) => {
      const key = `${toPositiveInt(typeID, 0)}:${toPositiveInt(stationID, 0)}:${urgent ? 1 : 0}`;
      if (!asked.has(key)) asked.set(key, noBuyerKept(corpID, toPositiveInt(typeID, 0), toPositiveInt(stationID, 0), urgent));
      return asked.get(key);
    };
  }

  // Every unit in the trade division that no sale wants yet is offered again
  // (a sale job's lines held, found no bid, or dropped; goods the CEO put
  // there): on the work queue as waiting lines, quoted every pass against
  // their stop (none for a type kept as no buyer); else sold at once as far
  // as the stop lets them.
  async function offerTradeGoods(corpID) {
    const kept = keptOnce(corpID);
    const free = freeGoods(corpID).filter((item) => !onQueue || !kept(item.typeID, item.stationID));
    if (!free.length) return;
    const units = new Map(); // typeID -> units free
    for (const item of free) {
      units.set(toPositiveInt(item.typeID, 0), (units.get(toPositiveInt(item.typeID, 0)) || 0) + quantityOf(item));
    }
    const wanted = [...units].sort((a, b) => a[0] - b[0]).flatMap(([typeID, quantity]) => productLines(corpID, typeID, quantity, free));
    if (!wanted.length) return;
    const key = `dcoffer:${corpID}:${now()}`;
    if (onQueue) {
      if (want(corpID, key, wanted, { why: "trade division", urgent: false })) unhold(corpID, wanted);
      return;
    }
    const sale = await startSale(corpID, key, wanted, Infinity, "trade division", false);
    if (sale) unhold(corpID, sale.lines);
  }

  // Units offered from the trade division at a hub that a /saleHeld entry
  // still counts (its goods no longer at the office it was built at, so they
  // reached a hub): the entry is cut by them, so sellHeld never sells them again.
  function unhold(corpID, lines) {
    const entries = heldOf(corpID);
    const keys = Object.keys(entries).sort();
    if (!keys.length) return;
    const offered = new Map(); // typeID -> units
    for (const line of lines) offered.set(toPositiveInt(line.typeID, 0), (offered.get(toPositiveInt(line.typeID, 0)) || 0) + toPositiveInt(line.quantity, 0));
    let changed = false;
    for (const key of keys) {
      const entry = entries[key];
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      const left = offered.get(typeID) || 0;
      if (!left) continue;
      let atOffice = 0;
      try {
        for (const item of productStacks(corpID, toPositiveInt(entry.stationID, 0)) || []) {
          if (toPositiveInt(item.typeID, 0) === typeID) atOffice += quantityOf(item);
        }
      } catch (_) {
        continue;
      }
      const cut = Math.min(left, Math.max(0, toPositiveInt(entry.quantity, 0) - atOffice));
      if (!(cut > 0)) continue;
      offered.set(typeID, left - cut);
      const rest = toPositiveInt(entry.quantity, 0) - cut;
      if (rest > 0) entries[key] = { ...entry, quantity: rest };
      else delete entries[key];
      changed = true;
    }
    if (changed) write(heldPath(corpID), Object.keys(entries).length ? { entries } : null);
  }

  // One pass for a corp: finishes sales a restart cut off, then sells when
  // the master wallet is below the floor. Resolves { sold: ISK } or null.
  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    // On the work queue the producer (tradeOrders) does this pass's work.
    if (!corpID || onQueue) return null;
    const pending = pendingSales(corpID);
    if (pending.length) {
      for (const sale of pending) await settle(corpID, sale);
      return null;
    }
    await sellHeld(corpID);
    await offerTradeGoods(corpID);
    const gap = gapOf(corpID);
    if (!gap) return null;
    const board = getBoard(corpID);
    if (!board) return null;
    const stacks = saleStacks(corpID);
    const all = surplusStacks({ stacks, board, isMineral, corporationID: corpID, isIce, isGas, reservePercent: reservePercentOf(corpID), useLastWeek: useLastWeek(corpID), isPi, isMoonMaterial, piTargets: piTargetsOf(corpID) });
    const notes = { tried: new Set(), blocked: [] };
    const surplus = moonSplit(corpID, all, notes, wholeOf(stacks));
    if (notes.tried.size) noteBlocked(corpID, notes.tried, notes.blocked);
    if (!surplus.length) return null;
    const sold = await sell(corpID, `dcsale:${corpID}:${now()}`, surplus, gap, "below the wallet floor", true);
    return sold === null ? null : { sold };
  }

  // Step 11b: the trade hubs' own stock when a trade center is set, else the HQ's.
  function saleStacks(corpID) {
    const hubs = remoteTradeHubs(corpID);
    return hubs.length
      ? hubs.flatMap((hub) => (listIndustryStacks(corpID, hub.isHQ ? 0 : hub.stationID) || []).map((item) => ({ ...item, stationID: hub.stationID })))
      : listIndustryStacks(corpID);
  }

  // How far the master wallet is below the CEO's floor (0: at or above it, or no floor).
  function gapOf(corpID) {
    const floor = floorOf(corpID);
    if (!floor) return 0;
    const balance = Number(corpWallet.getBalance(corpID, CORP_WALLET_KEY)) || 0;
    return balance >= floor ? 0 : roundIsk(floor - balance);
  }

  // The trade hubs, in order, only when one is away from the HQ: [] runs the
  // trader at the HQ as before.
  function remoteTradeHubs(corpID) {
    try {
      const hubs = tradeHubs(corpID) || [];
      return hubs.some((hub) => !hub.isHQ) ? hubs : [];
    } catch (error) {
      readFailures += 1;
      warn(`trade hubs unreadable corp=${corpID}: ${error.message}`);
      return [];
    }
  }

  // Step 11b: the stacks of one office (its Industry division, `stacks`, or a
  // function that lists them, called only when needed) that tick() would
  // sell now: [] unless the wallet is below the floor. stationID: the office's
  // station, whose own 7 days of use it keeps (not the whole corp's).
  function surplusAt(corporationID, stacks, stationID = 0) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !gapOf(corpID)) return [];
    const board = getBoard(corpID);
    if (!board) return [];
    const list = typeof stacks === "function" ? stacks() : stacks;
    const lines = surplusStacks({ stacks: list, board, isMineral, corporationID: corpID, isIce, isGas, reservePercent: reservePercentOf(corpID), useLastWeek: useLastWeek(corpID, toPositiveInt(stationID, 0)), isPi, isMoonMaterial, piTargets: piTargetsOf(corpID) });
    // Moon ore kept or reprocessed (S-5), and ore worth more refined (V-7), is not sold, so it is not carried to a trade hub.
    const whole = wholeOf(list);
    return lines.filter((line) => {
      const verdict = moonLineVerdict(corpID, line, whole);
      return verdict === "sell" || verdict === "unknown";
    });
  }


  // ---- the trader on the work queue (P2-5) ----

  const numberWords = (value) => Number(value).toLocaleString("en-US");
  // The hub a line sells at: its trade hub, else the HQ.
  const hubOf = (corpID, line) => toPositiveInt(line && line.stationID, 0) || hqStationOf(corpID);
  const flightOf = (corpID, hub) => `${corpID}:${hub}`;

  // What the sales on hand still want of each stack: Map itemID -> quantity
  // (lines not done; the sale `exceptKey` left out).
  function pendingUse(corpID, exceptKey = null) {
    const used = new Map();
    for (const sale of pendingSales(corpID)) {
      if (exceptKey && sale.key === exceptKey) continue;
      for (const line of sale.lines) {
        if (line.stage === "done") continue;
        used.set(line.itemID, (used.get(line.itemID) || 0) + toPositiveInt(line.quantity, 0));
      }
    }
    return used;
  }

  // The stacks a sale not done still names (planned, wanted or sending
  // lines): a drop's Stack All (playerCorpHome.dropToHangar) leaves them be,
  // since a sending line reads the stack's drop as what was sold.
  function claimedItemIDs(corporationID) {
    return new Set([...pendingUse(toPositiveInt(corporationID, 0)).keys()].map((itemID) => toPositiveInt(itemID, 0)).filter(Boolean));
  }

  // `stacks` less what `used` takes of each: the units left to sell.
  function freeOf(stacks, used) {
    return (stacks || []).map((item) => ({ ...item, stacksize: undefined, quantity: quantityOf(item) - (used.get(item.itemID) || 0) }))
      .filter((item) => item.quantity > 0);
  }

  // retryAtMs: no order for the line before then (it sold nothing lately); a
  // pause for runs alone (pausedFor: "run") is kept till it is over. The line
  // keeps its run tag until the next pass weighs it.
  function wantedLine(line, quantity, atMs, retryAtMs = 0) {
    const runPause = !(Number(retryAtMs) > 0) && line.pausedFor === "run" && cooling(line);
    return {
      itemID: line.itemID, typeID: toPositiveInt(line.typeID, 0), quantity: toPositiveInt(quantity, 0),
      flagID: line.flagID, stage: "wanted", wantedAtMs: Number(line.wantedAtMs) || atMs || now(),
      ...(toPositiveInt(line.stationID, 0) ? { stationID: toPositiveInt(line.stationID, 0) } : {}),
      ...(Number(retryAtMs) > 0 ? { retryAtMs: Number(retryAtMs) } : {}),
      ...(runPause ? { retryAtMs: line.retryAtMs, pausedFor: "run" } : {}),
      ...(line.run ? { run: line.run } : {}),
      // The sale runs that took units off it (handOff counts each once).
      ...(Array.isArray(line.runs) && line.runs.length ? { runs: line.runs } : {}),
    };
  }
  const cooling = (line) => Number(line && line.retryAtMs) > now();

  // Saves a sale's lines in the "wanted" stage (the outbox's first stage).
  // false when a sale with that key is on hand already, or the write failed.
  function want(corpID, key, wanted, { why, urgent = false, floor = false, since = 0 } = {}) {
    if (read(salePath(corpID, key))) return false;
    const atMs = since || now();
    const flagID = industryFlag(corpID);
    // A line keeps its stack's own division (the trade division's goods, V-4).
    return write(salePath(corpID, key), {
      key, why, urgent: Boolean(urgent), ...(floor ? { floor: true } : {}), startedAtMs: atMs,
      lines: wanted.map((line) => wantedLine({ ...line, flagID: toPositiveInt(line.flagID, 0) || flagID, wantedAtMs: atMs }, line.quantity, atMs)),
    });
  }

  function logSold(corpID, sale, lines) {
    const sold = lines.filter((line) => line.sold > 0);
    if (!sold.length) return;
    noteSold(corpID, sold, Boolean(sale.urgent));
    const entry = {
      atMs: sale.startedAtMs,
      value: roundIsk(sold.reduce((sum, line) => sum + (line.soldValue || 0), 0)),
      lines: sold.map((line) => ({ typeID: line.typeID, name: typeName(line.typeID), quantity: line.sold })),
    };
    write(`/salesLog/${corpID}`, { sales: [entry, ...recentSales(corpID)].slice(0, MAX_LOG) });
  }

  // A sale with settled lines and none in flight: what sold is logged, the
  // waiting lines stay (with what a partly sold line of a sale job still
  // wants: the bids ran out at its stop), a line that sold nothing waits
  // again after a pause (the floor sale's too: its re-plan keeps the pause),
  // the rest goes.
  function compact(corpID, key) {
    const sale = read(salePath(corpID, key));
    if (!sale || !Array.isArray(sale.lines)) return;
    if (sale.lines.some((line) => line.stage === "planned" || line.stage === "sending")) return;
    const done = sale.lines.filter((line) => line.stage === "done");
    if (!done.length) return;
    const rest = sale.lines.filter((line) => line.stage === "wanted");
    for (const line of done) {
      if (line.dropped) continue;
      const sold = toPositiveInt(line.sold, 0);
      const gone = Math.max(sold, toPositiveInt(line.drop, 0));
      const left = Math.min((toPositiveInt(line.wanted, 0) || toPositiveInt(line.quantity, 0)) - gone, stackQuantity(line.itemID));
      if (!(left > 0)) continue;
      if (line.error || !sold) rest.push(wantedLine(line, left, sale.startedAtMs, now() + RETRY_MS));
      else if (!sale.floor) rest.push(wantedLine(line, left, sale.startedAtMs));
    }
    // Logged (and recorded as pressure) only once the done lines are off the outbox.
    if (write(salePath(corpID, key), rest.length ? { ...sale, lines: rest } : null)) logSold(corpID, sale, done);
  }

  // Whether the stack sits in a division sales may take from: Industry or
  // the trade division. An unknown division counts as sellable, and so does
  // any with the trade division off (sale products land where they did).
  function sellableFlag(corpID, itemID) {
    const flag = stackFlag(itemID);
    const trade = tradeFlagOf(corpID);
    return !flag || !trade || flag === toPositiveInt(industryFlag(corpID), 0) || flag === trade;
  }

  // Drops a type's no-buyer mark (/salesNoBuyer).
  function forgetNoBuyer(corpID, typeID) {
    const stored = read(`/salesNoBuyer/${corpID}`);
    if (!stored || !stored[typeID]) return;
    const rest = { ...stored };
    delete rest[typeID];
    write(`/salesNoBuyer/${corpID}`, Object.keys(rest).length ? rest : null);
  }

  // After a restart (or a lost write): a "planned" line made no call and
  // waits again; a "sending" line is read back from its stack once. A
  // waiting line whose stack is gone, or that waited HELD_MAX_MS, goes.
  function recover(corpID) {
    for (const stored of pendingSales(corpID)) {
      const sale = { ...stored, lines: [...stored.lines] };
      let changed = false;
      for (const line of stored.lines) {
        if (selling.has(flightOf(corpID, hubOf(corpID, line)))) continue;
        if (line.stage === "planned") {
          changed = saveLine(corpID, sale, wantedLine(line, toPositiveInt(line.wanted, 0) || line.quantity, stored.startedAtMs)) || changed;
        } else if (line.stage === "sending") {
          changed = saveLine(corpID, sale, closeLine(line, null)) || changed;
        } else if (line.stage === "wanted") {
          const expired = !(now() - (Number(line.wantedAtMs || stored.startedAtMs) || 0) < HELD_MAX_MS);
          // V-4: only Industry (general stock) and the trade division (sale
          // goods) are sold from; a line for a stack elsewhere is dropped, and
          // the type's no-buyer mark with it.
          if (!expired && stackQuantity(line.itemID) > 0 && sellableFlag(corpID, line.itemID)) continue;
          if (!expired && stackQuantity(line.itemID) > 0) {
            changed = saveLine(corpID, sale, { ...line, stage: "done", sold: 0, soldValue: 0, dropped: true, error: "DIVISION" }) || changed;
            forgetNoBuyer(corpID, line.typeID);
            continue;
          }
          if (expired) warn(`corp=${corpID} ${line.quantity} x ${typeName(line.typeID)} dropped: not sold in ${HELD_MAX_MS / 86_400_000} days`);
          changed = saveLine(corpID, sale, { ...line, stage: "done", sold: 0, soldValue: 0, dropped: true, error: expired ? "EXPIRED" : "GONE" }) || changed;
        }
      }
      if (changed || stored.lines.some((line) => line.stage === "done")) compact(corpID, stored.key);
    }
  }

  // The floor sale's waiting lines, planned again each pass while none is
  // under way: the gap and the stock move. The best hub first, as tick().
  async function planFloor(corpID, quote, notes, waits) {
    const existing = pendingSales(corpID).find((sale) => sale.floor === true) || null;
    if (existing && existing.lines.some((line) => line.stage !== "wanted")) return;
    const gap = Math.max(0, roundIsk(gapOf(corpID) - runsPending(corpID)));
    const board = gap ? getBoard(corpID) : null;
    let lines = [];
    if (gap && board) {
      const held = saleStacks(corpID);
      const stacks = freeOf(held, pendingUse(corpID, existing && existing.key));
      const all = surplusStacks({ stacks, board, isMineral, corporationID: corpID, isIce, isGas, reservePercent: reservePercentOf(corpID), useLastWeek: useLastWeek(corpID), isPi, isMoonMaterial, piTargets: piTargetsOf(corpID) });
      // `whole` from the stacks before pending sales are taken off, as reprocessForSale reads them:
      // a stack other sales have a claim on is not a whole stack, and is sold as ore.
      const surplus = moonSplit(corpID, all, notes, wholeOf(held));
      if (surplus.length) {
        const planned = await planLines(corpID, surplus, gap, true, quote, { routed: Boolean(saleRuns), waits });
        for (const typeID of planned.tried) notes.tried.add(typeID);
        notes.blocked.push(...planned.blocked);
        lines = planned.lines;
      }
    }
    if (!lines.length) {
      if (existing) write(salePath(corpID, existing.key), null);
      return;
    }
    const since = existing ? Number(existing.startedAtMs) || now() : now();
    const key = existing ? existing.key : `dcsale:${corpID}:${since}`;
    // A stack that sold nothing lately keeps its pause.
    const pause = new Map((existing ? existing.lines : []).filter((line) => cooling(line) && line.pausedFor !== "run").map((line) => [line.itemID, Number(line.retryAtMs)]));
    const before = new Map((existing ? existing.lines : []).map((line) => [line.itemID, line]));
    // A line keeps its sale runs, and a pause for runs alone.
    const kept = (itemID) => {
      const { runs, retryAtMs, pausedFor } = before.get(itemID) || {};
      return { runs, ...(pausedFor === "run" ? { retryAtMs, pausedFor } : {}) };
    };
    write(salePath(corpID, key), {
      key, why: "below the wallet floor", urgent: true, floor: true, startedAtMs: since,
      lines: lines.map((line) => wantedLine({ ...line, wantedAtMs: since, ...kept(line.itemID) }, line.quantity, since, pause.get(line.itemID) || 0)),
    });
  }

  // The waiting lines of types kept as no buyer leave the outbox when
  // offerTradeGoods would offer their stack again once the mark lapses: the
  // trade division's at a sale station. Their goods stay where they are. What
  // of the trade division nobody buys is noted as blocked, once. A hub a
  // trader is selling at is left for the next pass.
  function dropKept(corpID, kept, notes) {
    if (!tradeStacks) return;
    const offered = new Set(tradeGoods(corpID).filter((item) => isOffered(corpID, item)).map((item) => toPositiveInt(item.itemID, 0)));
    for (const stored of pendingSales(corpID)) {
      const sale = { ...stored, lines: [...stored.lines] };
      let changed = false;
      for (const line of stored.lines) {
        if (line.stage !== "wanted" || !offered.has(toPositiveInt(line.itemID, 0)) || !kept(line.typeID, line.stationID, Boolean(stored.urgent))) continue;
        if (selling.has(flightOf(corpID, hubOf(corpID, line)))) continue;
        if (!saveLine(corpID, sale, { ...line, stage: "done", sold: 0, soldValue: 0, dropped: true, error: "NO_BUYER" })) continue;
        changed = true;
        // Not a listed line (no stack): it keeps the type's mark.
        notes.tried.add(line.typeID);
        notes.blocked.push(blockedEntry(corpID, line.typeID, { reason: "NO_BUYER" }, line.stationID));
      }
      if (changed) compact(corpID, stored.key);
    }
    for (const item of freeGoods(corpID)) {
      const typeID = toPositiveInt(item.typeID, 0);
      if (!kept(typeID, item.stationID)) continue;
      notes.tried.add(typeID);
      notes.blocked.push(blockedEntry(corpID, typeID, { reason: "NO_BUYER" }, item.stationID, { itemID: item.itemID, quantity: quantityOf(item) }));
    }
  }

  // The producer "sales" (C2, C3): one order per hub with a line a bid would
  // buy now. Also finishes what a restart cut off, turns held products that
  // reached a trade hub and the floor sale into waiting lines, and notes why
  // the rest waits ("Surplus sales").
  async function tradeOrders(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !onQueue) return [];
    recover(corpID);
    await sellHeld(corpID);
    await offerTradeGoods(corpID);
    // Quotes asked once a pass.
    const quotes = new Map();
    const quote = (request) => {
      const key = `${request.typeID}|${request.stationID || 0}|${request.quantity}|${request.urgent ? 1 : 0}|${JSON.stringify(request.stop || null)}`;
      if (!quotes.has(key)) quotes.set(key, trader.quote(request));
      return quotes.get(key);
    };
    const notes = { tried: new Set(), blocked: [] };
    const waits = runWaits(corpID);
    await planFloor(corpID, quote, notes, waits);
    const noBuyer = keptOnce(corpID);
    dropKept(corpID, noBuyer, notes);
    const byHub = new Map(); // hub -> [{ sale, line }]
    for (const sale of pendingSales(corpID)) {
      for (const line of sale.lines) {
        if (line.stage !== "wanted") continue;
        const hub = hubOf(corpID, line);
        if (!hub) continue;
        if (!byHub.has(hub)) byHub.set(hub, []);
        byHub.get(hub).push({ sale, line });
      }
    }
    const orders = [];
    const sellable = new Set();
    // Every line's quote at its hub and its best region first; then the runs
    // too small for a member's trip go home (dropSmallRuns); then the tags
    // are saved and the hubs' orders made.
    const weighed = []; // { hub, sale, line, quantity, quoted, remote, late }
    for (const [hub, entries] of [...byHub].sort((a, b) => a[0] - b[0])) {
      for (const { sale, line } of entries) {
        const quantity = Math.min(toPositiveInt(line.quantity, 0), stackQuantity(line.itemID));
        if (!(quantity > 0)) continue;
        notes.tried.add(line.typeID);
        // Sold nothing lately: no order for it until its pause is over; one for
        // runs alone keeps a line from the trader no longer than its tag would.
        const late = waits.overdue(line.typeID, hub, Boolean(sale.urgent));
        if (cooling(line) && !(line.pausedFor === "run" && late)) {
          notes.blocked.push(blockedEntry(corpID, line.typeID, { reason: "RETRY" }, line.stationID, { itemID: line.itemID, quantity }));
          continue;
        }
        if (noBuyer(line.typeID, line.stationID, Boolean(sale.urgent))) {
          // Nobody buys it in any seen region: a run tag left from before goes.
          if (line.run) saveTag(corpID, sale, line, null);
          notes.blocked.push(blockedEntry(corpID, line.typeID, { reason: "NO_BUYER" }, line.stationID, { itemID: line.itemID, quantity }));
          continue;
        }
        const quoted = await quote({ corporationID: corpID, typeID: line.typeID, quantity, urgent: Boolean(sale.urgent), ...(line.stationID ? { stationID: line.stationID } : {}), stop: stopOf(corpID, Boolean(sale.urgent), line.typeID) });
        // Sale runs (S-4): another region nets more after the haul, weighed
        // against this pass's quote at home (a home bid that is back as good
        // drops the tag).
        const remote = cooling(line) ? null : await remoteChoice(corpID, line.typeID, hub, quoted, Boolean(sale.urgent));
        weighed.push({ hub, sale, line, quantity, quoted, remote, late });
      }
    }
    dropSmallRuns(corpID, weighed);
    dropUnflyable(corpID, weighed);
    const okByHub = new Map(); // hub -> [{ sale, line, quantity }]
    for (const { hub, sale, line, quantity, quoted, remote, late } of weighed) {
      const tagged = saveTag(corpID, sale, line, remote);
      if (tagged) {
        waits.tagged(line.typeID, hub);
        sellable.add(line.typeID);
        // Withheld for a run until its wait is over; then what a bid takes sells too.
        if (!late || !quoted.ok) continue;
      }
      if (quoted.ok) {
        if (!okByHub.has(hub)) okByHub.set(hub, []);
        okByHub.get(hub).push({ sale, line, quantity: tagged ? Math.min(quantity, toPositiveInt(quoted.quantity, 0)) : quantity, tagged });
        sellable.add(line.typeID);
      } else {
        notes.blocked.push(blockedEntry(corpID, line.typeID, quoted, line.stationID, { itemID: line.itemID, quantity }));
      }
    }
    waits.save();
    // C3: no order where no bid would buy (nobody flies for nothing).
    for (const [hub, ok] of [...okByHub].sort((a, b) => a[0] - b[0])) orders.push(tradeOrder(corpID, hub, ok));
    // A type that sells somewhere is not blocked by another hub's answer.
    // One entry per type and text; the stacks of the ones dropped join it.
    const seen = new Map();
    const blocked = [];
    for (const entry of notes.blocked) {
      if (sellable.has(entry.typeID)) continue;
      const key = `${entry.typeID}|${entry.text}`;
      const kept = seen.get(key);
      if (kept) {
        if (entry.items) kept.items = [...(kept.items || []), ...entry.items];
        continue;
      }
      const copy = { ...entry };
      seen.set(key, copy);
      blocked.push(copy);
    }
    if (notes.tried.size) noteBlocked(corpID, notes.tried, blocked);
    return orders;
  }

  // C2: one order for every line a bid would buy at the hub, ready since its
  // oldest line began to wait or a trader last sold there, whichever is later.
  // So a bid that takes a few units a pass never keeps the one free pilot from
  // work that waited through the visit (a sale run); a line still tagged for a
  // run adds no age at all.
  function tradeOrder(corpID, hub, ok) {
    const units = new Map(); // typeID -> quantity, in line order
    for (const entry of ok) units.set(entry.line.typeID, (units.get(entry.line.typeID) || 0) + entry.quantity);
    const names = [...units].map(([typeID, quantity]) => `${numberWords(quantity)} ${typeName(typeID)}`);
    const where = stationName(hub);
    const since = Math.min(...ok.filter((entry) => !entry.tagged).map((entry) => Number(entry.line.wantedAtMs || entry.sale.startedAtMs) || now()));
    const readySinceMs = Number.isFinite(since) ? Math.max(since, visited.get(flightOf(corpID, hub)) || 0) : 0;
    return {
      orderID: `${TRADE_TYPE}:${hub}`,
      type: TRADE_TYPE,
      label: `Sell at ${where}`,
      // Q15: a floor sale is urgent, any other normal.
      priority: ok.some((entry) => entry.sale.urgent) ? "urgent" : "normal",
      reason: `sell ${names.length} line${names.length === 1 ? "" : "s"} at ${where}: ${names.join(", ")}`,
      ...(readySinceMs > 0 ? { readySinceMs } : {}),
      payload: { stationID: hub },
    };
  }

  // What the sales on hand still want of the stacks at a trade hub: Map
  // itemID -> quantity. The planner keeps these there (step 11b saleItems:
  // goods for sale at a trade hub stay), so lines waiting for a trader are
  // not hauled home before one comes.
  function wantedAt(corporationID, stationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const hub = toPositiveInt(stationID, 0);
    const items = new Map();
    if (!corpID || !hub) return items;
    for (const sale of pendingSales(corpID)) {
      for (const line of sale.lines) {
        if (line.stage === "done" || hubOf(corpID, line) !== hub) continue;
        items.set(line.itemID, (items.get(line.itemID) || 0) + (toPositiveInt(line.wanted, 0) || toPositiveInt(line.quantity, 0)));
      }
    }
    return items;
  }

  // Whether a trader has a line to sell at the hub (or a restart left one there).
  function hasWanted(corpID, hub) {
    const waits = runWaits(corpID);
    return pendingSales(corpID).some((sale) => sale.lines.some((line) =>
      (line.stage === "wanted" ? sellsHome(waits, line, hub, Boolean(sale.urgent)) : line.stage === "planned" || line.stage === "sending") && hubOf(corpID, line) === hub));
  }

  // Whether the trader may sell a waiting line at its hub: not one pausing, nor
  // one withheld for a sale run (tagged, or pausing for runs alone) whose wait
  // is not over.
  function sellsHome(waits, line, hub, urgent) {
    if (cooling(line) && line.pausedFor !== "run") return false;
    return !(line.run || cooling(line)) || waits.overdue(line.typeID, hub, urgent);
  }

  // The stacks a sale run is taking from now (saleRuns taking); null when that
  // cannot be told: then nothing a run may be after is sold.
  function runsTaking(corpID) {
    if (!saleRuns || !saleRuns.taking) return new Set();
    try {
      return new Set([...saleRuns.taking(corpID)].map((itemID) => toPositiveInt(itemID, 0)));
    } catch (error) {
      warn(`corp=${corpID} sale runs unreadable: ${error.message}`);
      return null;
    }
  }

  // The sale's lines as stored now, into `sale` (another pass may have tagged
  // or cut a line while the caller awaited, and a save of the copy would undo
  // that). Returns the line as it is now, or null when it left its stage.
  function refreshLine(corpID, sale, line) {
    const stored = read(salePath(corpID, sale.key));
    if (!stored || !Array.isArray(stored.lines)) return null;
    sale.lines = [...stored.lines];
    return sale.lines.find((entry) => entry.itemID === line.itemID && entry.stage === line.stage) || null;
  }

  // Sells every line still wanted at the hub, quoted again with this
  // trader, the session standing at standAt. Not the lines withheld for a sale
  // run, pausing or kept as no buyer, nor one a run is taking from now. A line no bid buys now is left as it
  // is; it pauses only when the window's trader (the producer's quote) would
  // sell it and this one cannot: the next pass would send for it again at
  // once. Resolves { sold: lines sold, tried: lines quoted }.
  async function sellAt(corpID, hub, traderID, standAt) {
    const out = { sold: 0, tried: 0 };
    const flight = flightOf(corpID, hub);
    if (selling.has(flight)) return out;
    selling.add(flight);
    const tried = new Set();
    const blocked = [];
    // V-6: the pressure cap of each type here, shared by its stacks this visit.
    const capLeft = new Map();
    // What the window's trader would do with a line this one's stop holds, each asked once.
    const windowID = windowTrader(corpID);
    const windowAsked = new Map();
    const windowSells = async (request) => {
      const key = JSON.stringify([request.typeID, request.stationID || 0, request.quantity, request.urgent, request.stop]);
      if (!windowAsked.has(key)) windowAsked.set(key, trader.quote(request));
      return Boolean((await windowAsked.get(key)).ok);
    };
    // Asked again right before a line is claimed, with no await between.
    const mine = (line, urgent) => {
      if (line.stage !== "wanted") return true;
      const taking = runsTaking(corpID);
      if (taking ? taking.has(toPositiveInt(line.itemID, 0)) : Boolean(line.run || line.pausedFor === "run")) return false;
      return sellsHome(runWaits(corpID), line, hub, urgent);
    };
    try {
      // Calls a restart cut off, read back first, before any sale here
      // takes from a stack they share: never sent again.
      for (const stored of pendingSales(corpID)) {
        const sale = { ...stored, lines: [...stored.lines] };
        let readBack = false;
        for (const line of stored.lines) {
          if (line.stage !== "sending" || hubOf(corpID, line) !== hub) continue;
          saveLine(corpID, sale, closeLine(line, null));
          readBack = true;
        }
        if (readBack) compact(corpID, stored.key);
      }
      for (const stored of pendingSales(corpID)) {
        const sale = { ...stored, lines: [...stored.lines] };
        let touched = false;
        for (const listed of stored.lines) {
          if (listed.stage === "done" || hubOf(corpID, listed) !== hub) continue;
          let line = refreshLine(corpID, sale, listed);
          if (!line) continue;
          if (!mine(line, Boolean(sale.urgent))) continue;
          if (line.stage !== "sending" && noBuyerKept(corpID, line.typeID, line.stationID, Boolean(sale.urgent))) continue;
          touched = true;
          // A call a restart cut off: read back, never sent again.
          if (line.stage === "sending") {
            saveLine(corpID, sale, closeLine(line, null));
            continue;
          }
          const want = toPositiveInt(line.wanted, 0) || toPositiveInt(line.quantity, 0);
          const quantity = Math.min(want, stackQuantity(line.itemID));
          let gap = Infinity;
          if (sale.floor) gap = gapOf(corpID);
          if (!(quantity > 0) || !(gap > 0)) {
            // The stack is gone, or the corp is back at its floor: not wanted any more.
            saveLine(corpID, sale, { ...line, stage: "done", sold: 0, soldValue: 0, dropped: true });
            continue;
          }
          out.tried += 1;
          tried.add(line.typeID);
          const request = { corporationID: corpID, typeID: line.typeID, quantity, urgent: Boolean(sale.urgent), ...(line.stationID ? { stationID: line.stationID } : {}), stop: stopOf(corpID, Boolean(sale.urgent), line.typeID) };
          const quoted = await trader.quote({ ...request, traderID });
          // Only the tax differs between two traders: no other refusal is worth a second read.
          const good = !quoted.ok && quoted.reason === "HELD" && windowID !== toPositiveInt(traderID, 0) && await windowSells(request);
          line = refreshLine(corpID, sale, line);
          if (!line || !mine(line, Boolean(sale.urgent)) || (toPositiveInt(line.wanted, 0) || toPositiveInt(line.quantity, 0)) !== want) continue;
          if (!quoted.ok) {
            blocked.push(blockedEntry(corpID, line.typeID, quoted, line.stationID, { itemID: line.itemID, quantity }));
            // Good for the window's trader, not this one: it waits with a pause.
            if (good) saveLine(corpID, sale, wantedLine(line, want, stored.startedAtMs, now() + RETRY_MS));
            else if (line.stage !== "wanted") saveLine(corpID, sale, wantedLine(line, want, stored.startedAtMs));
            continue;
          }
          const perUnit = quoted.value / quoted.quantity;
          const take = takeFromCap(capLeft, `${hub}:${line.typeID}`, quoted,
            Number.isFinite(gap) ? Math.min(quoted.quantity, Math.ceil(gap / perUnit)) : quoted.quantity);
          if (!(take > 0)) {
            // The cap is spent by this type's other stacks here: it waits for a later pass.
            saveLine(corpID, sale, wantedLine(line, want, stored.startedAtMs));
            continue;
          }
          const planned = {
            ...line, wanted: want, quantity: take, price: quoted.price, value: roundIsk(take * perUnit),
            traderID: toPositiveInt(traderID, 0), flagID: line.flagID || industryFlag(corpID), stage: "planned",
            ...(toPositiveInt(standAt, 0) ? { standAt: toPositiveInt(standAt, 0) } : {}),
            ...(Number(quoted.anchor) > 0 ? { anchor: Number(quoted.anchor) } : {}),
          };
          if (!saveLine(corpID, sale, planned)) continue;
          const settled = await settleLine(corpID, sale, planned);
          if (!settled) continue;
          refreshLine(corpID, sale, settled);
          if (!saveLine(corpID, sale, settled)) continue;
          if (settled.sold > 0) out.sold += 1;
        }
        if (touched) compact(corpID, stored.key);
      }
    } finally {
      selling.delete(flight);
      if (visited.size > 1000) visited.clear();
      visited.set(flight, now());
    }
    if (tried.size) noteBlocked(corpID, tried, blocked, true);
    return out;
  }

  // The trader the window quotes with (0: none, or not known).
  function windowTrader(corpID) {
    try {
      const member = typeof trader.traderOf === "function" ? trader.traderOf(corpID) : null;
      return toPositiveInt(member && (member.memberID || member.characterID), 0);
    } catch (_) {
      return 0;
    }
  }

  function baseOf(corpID, member) {
    let base = 0;
    if (onQueue && onQueue.baseStationOf) {
      try {
        base = toPositiveInt(onQueue.baseStationOf(corpID, member), 0);
      } catch (_) {
        base = 0;
      }
    }
    return base || hqStationOf(corpID);
  }

  const hubOfOrder = (order) => toPositiveInt(order && order.payload && order.payload.stationID, 0);
  const travelRef = (order) => `travel:${order.orderID}`;

  // The consumer "trade": a member whose Marketing reaches the hub from its
  // base (in the hub's region, C1), the closest first, a Trader before any
  // other industrialist; out of range, a work trip into range (P2-1b).
  function tradeFit(corporationID, order, member) {
    const corpID = toPositiveInt(corporationID, 0);
    const hub = hubOfOrder(order);
    if (!onQueue || !hub || !hasWanted(corpID, hub)) return null;
    const range = onQueue.workRange;
    const base = baseOf(corpID, member);
    const who = { skills: (member && member.skills) || {}, baseStationID: base };
    const extra = member && member.sub === "trader" ? 0 : NOT_TRADER_COST;
    const reach = range ? range.inSellRange(who, hub) : { ok: base === hub, jumps: 0 };
    if (reach.ok) return { cost: (Number(reach.jumps) || 0) + extra, data: { standAt: base } };
    // A trip is an industrialist's own work only (2.2).
    if (onQueue.workTrips && member && member.career === "industrialist" && range && typeof range.nearestInRange === "function") {
      const stop = range.nearestInRange(who, "sell", hub, { sameRegion: true });
      if (stop && toPositiveInt(stop.stationID, 0) && stop.stationID !== base && Number.isFinite(Number(stop.jumps))) {
        return { cost: TRIP_COST + Number(stop.jumps) + extra, data: { travel: stop.stationID }, fallback: true };
      }
    }
    return { blocked: `no free trader is within Marketing range of ${stationName(hub)}`, closeness: 0 };
  }

  function tradeHold(corporationID, order, member, data) {
    if (data && toPositiveInt(data.travel, 0)) return { kind: "travel", ref: travelRef(order), label: `Work trip: ${order.label || order.orderID}`.slice(0, 120) };
    return { kind: TRADE_TYPE, ref: order.orderID, label: String(order.label || order.orderID).slice(0, 120) };
  }

  // In range: sells at once and lets the member go. Out of range: the work
  // trip, which sells on arrival (tripSale).
  async function tradeStart(corporationID, order, member, data = null) {
    const corpID = toPositiveInt(corporationID, 0);
    const hub = hubOfOrder(order);
    const memberID = toPositiveInt(member && member.memberID, 0);
    if (!onQueue || !hub || !memberID) return { success: false, errorMsg: "TRADE_ORDER_INVALID" };
    if (data && toPositiveInt(data.travel, 0)) {
      if (!onQueue.workTrips) return { success: false, errorMsg: "NO_WORK_TRIPS" };
      const started = onQueue.workTrips.start(corpID, member, {
        toStationID: toPositiveInt(data.travel, 0),
        ref: travelRef(order),
        label: String(order.label || order.orderID),
        then: { action: TRADE_TYPE, payload: { stationID: hub } },
      });
      if (!started || !started.success) return { success: false, errorMsg: (started && started.errorMsg) || "WORK_TRIP_NOT_STARTED" };
      return { success: true, ref: started.ref };
    }
    const standAt = toPositiveInt(data && data.standAt, 0) || baseOf(corpID, member);
    try {
      await sellAt(corpID, hub, memberID, standAt);
    } finally {
      // Instant work: the hold goes when the sale settles.
      if (onQueue.ledger) {
        try {
          onQueue.ledger.release(corpID, memberID, order.orderID);
        } catch (error) {
          warn(`corp=${corpID} member=${memberID} hold ${order.orderID} not released: ${error.message}`);
        }
      }
    }
    return { success: true, ref: order.orderID };
  }

  // A trip's order is done once the trip is over; an instant one once its sale settled.
  function tradeFinished(corporationID, order) {
    const corpID = toPositiveInt(corporationID, 0);
    if (order && order.hold && order.hold.kind === "travel") {
      return !onQueue || !onQueue.workTrips || !onQueue.workTrips.has(corpID, order.memberID, order.hold.ref);
    }
    return !selling.has(flightOf(corpID, hubOfOrder(order)));
  }

  // On arrival at the trip's stop: sells what is still wanted at the hub,
  // standing there. Bids gone: nothing sold, home, and the lines wait.
  async function tripSale(corporationID, member, payload, { stationID }) {
    const corpID = toPositiveInt(corporationID, 0);
    const hub = toPositiveInt(payload && payload.stationID, 0);
    if (!hub) return { success: false, errorMsg: "TRADE_HUB_UNKNOWN" };
    const result = await sellAt(corpID, hub, toPositiveInt(member && member.memberID, 0), toPositiveInt(stationID, 0));
    if (result.tried && !result.sold) return { success: false, errorMsg: "nothing sold: no bid buys at the stop any more" };
    return { success: true };
  }

  // ---- sale runs (regional sales S-4) ----

  // What the runs under way are expected to bring to a floor sale (ISK).
  function runsPending(corpID) {
    if (!saleRuns || !saleRuns.pendingValue) return 0;
    try {
      return Math.max(0, Number(saleRuns.pendingValue(corpID)) || 0);
    } catch (error) {
      warn(`corp=${corpID} sale runs unreadable: ${error.message}`);
      return 0;
    }
  }

  // The region a sale run should carry a type to from `hub` (lib/market/saleRoute), given the hub's
  // quote: { stationID, regionID, jumps, bid, gross, haul, taxRate, net,
  // homeNet, holdGross, costNet, unitVolume } or null (stay home). gross: the
  // price the region's next unit sells at by the curve (anchor and pressure,
  // when there is one), haul and taxRate what net took off it, so a run's
  // pilot can be weighed at its own tax (saleRuns); holdGross
  // and costNet: the two parts of the line's stop (stance stopParts), the hold
  // line before tax (0: it does not count) and the unit cost net. A quote that
  // could not be made (no trader, no HQ, the market down) routes nothing.
  async function remoteChoice(corpID, typeID, hub, quoted, urgent) {
    if (!saleRuns || !hub || !(quoted.ok || quoted.reason === "NO_BUYER" || quoted.reason === "HELD")) return null;
    try {
      // A type that only rests at home sells there yet, at what its next unit nets.
      const homeNet = quoted.ok && quoted.quantity ? quoted.value / quoted.quantity : quoted.resting ? Math.max(0, Number(quoted.restNet) || 0) : 0;
      // V-6: the line's stop, as at home (a floor sale holds at the hold line
      // too); a sale good's unit cost counts after the haul (saleRoute).
      const stop = stopOf(corpID, urgent, typeID);
      const holdLine = stop.hold ? Number(await saleRuns.holdLine(typeID)) || 0 : 0;
      const parts = stopParts(stop, holdLine);
      const choice = saleRuns.route.choose(corpID, { typeID, fromStationID: hub, homeNet, holdBelow: parts.gross, unitCost: parts.net, urgent: false });
      if (!choice || choice.home || !toPositiveInt(choice.stationID, 0)) return null;
      return {
        stationID: toPositiveInt(choice.stationID, 0), regionID: toPositiveInt(choice.regionID, 0), jumps: Number(choice.jumps) || 0,
        bid: Number(choice.bid) || 0, gross: Number(choice.gross) || Number(choice.bid) || 0, haul: Number(choice.haulCost) || 0, taxRate: Number(choice.taxRate) || 0,
        net: roundIsk(choice.net), homeNet, holdGross: parts.gross, costNet: parts.net,
        unitVolume: Number(choice.unitVolume) || 0, bidQuantity: toPositiveInt(choice.bidQuantity, 0),
        ...(Number(choice.anchor) > 0 ? { anchor: Number(choice.anchor), pressure: Number(choice.pressure) || 0 } : {}),
      };
    } catch (error) {
      warn(`corp=${corpID} ${typeName(typeID)} not routed: ${error.message}`);
      return null;
    }
  }

  // The minimum a run must bring over selling at home (SALE_RUN_MIN_GAIN).
  const minRunGain = () => (saleRuns ? saleRuns.minGain : SALE_RUN_MIN_GAIN);

  // Units of each type the runs under way to a sale station carry and have
  // not sold yet: Map typeID -> quantity (none known: empty).
  function carriedTo(corpID, stationID) {
    if (!saleRuns || !saleRuns.carried) return new Map();
    try {
      const carried = saleRuns.carried(corpID, stationID);
      return carried instanceof Map ? carried : new Map();
    } catch (error) {
      warn(`corp=${corpID} sale runs unreadable: ${error.message}`);
      return new Map();
    }
  }

  // What carrying `quantity` units on a run brings over selling them at home,
  // no more units than the region's bid takes (bidQuantity; 0: not known).
  function runGain(remote, quantity) {
    const units = toPositiveInt(remote.bidQuantity, 0) > 0 ? Math.min(quantity, remote.bidQuantity) : quantity;
    return Math.max(0, units) * ((Number(remote.net) || 0) - (Number(remote.homeNet) || 0));
  }

  // weighed: [{ quantity, remote }] (remote null: stays home). Per sale
  // station, the lines a run would carry (up to what each type's bid takes,
  // the best gain a unit first) must bring at least SALE_RUN_MIN_GAIN more
  // than selling at home, else they all stay home; a line the bid takes
  // nothing of (runs under way carry all it takes) stays home too, so it is
  // never left tagged with no run to carry it. Sets remote to null on the
  // lines that stay.
  function dropSmallRuns(corpID, weighed) {
    const byStation = new Map();
    for (const entry of weighed) {
      if (!entry.remote) continue;
      if (!byStation.has(entry.remote.stationID)) byStation.set(entry.remote.stationID, []);
      byStation.get(entry.remote.stationID).push(entry);
    }
    for (const [stationID, entries] of byStation) {
      const carried = carriedTo(corpID, stationID);
      const room = new Map(); // typeID -> units the bid still takes
      let gain = 0;
      const unitGain = (entry) => entry.remote.net - entry.remote.homeNet;
      for (const entry of [...entries].sort((a, b) => unitGain(b) - unitGain(a))) {
        const typeID = entry.line.typeID;
        const cap = toPositiveInt(entry.remote.bidQuantity, 0);
        const left = room.has(typeID) ? room.get(typeID) : (cap > 0 ? Math.max(0, cap - (carried.get(typeID) || 0)) : Infinity);
        const units = Math.min(entry.quantity, left);
        if (!(units > 0)) {
          entry.remote = null;
          continue;
        }
        room.set(typeID, left - units);
        gain += units * unitGain(entry);
      }
      if (gain < minRunGain()) for (const entry of entries) entry.remote = null;
    }
  }

  // The indexes of the lines ([{ itemID, typeID, quantity, urgent, run }]) a
  // pilot of the corp could fly (saleRuns flyable); all when that cannot be told.
  function canFly(corpID, lines) {
    let able = null;
    try {
      able = saleRuns && saleRuns.flyable ? saleRuns.flyable(corpID, lines) : null;
    } catch (error) {
      warn(`corp=${corpID} sale runs' pilots unreadable: ${error.message}`);
    }
    return able instanceof Set ? able : new Set(lines.keys());
  }

  // Weighed lines no pilot could fly stay home (remote null).
  function dropUnflyable(corpID, weighed) {
    const routed = weighed.filter((entry) => entry.remote);
    if (!routed.length) return;
    const able = canFly(corpID, routed.map((entry) => ({
      saleKey: entry.sale.key, itemID: toPositiveInt(entry.line.itemID, 0), typeID: entry.line.typeID, quantity: entry.quantity,
      fromStationID: entry.hub, urgent: Boolean(entry.sale.urgent), run: entry.remote,
    })));
    routed.forEach((entry, index) => {
      if (!able.has(index)) entry.remote = null;
    });
  }

  // How long each type has waited at each hub for a sale run (see the header):
  // overdue(typeID, hub, urgent) -> whether it waited long enough; for a pass
  // also tagged(typeID, hub) (a run should carry some) and save().
  const waitPath = (corpID) => `/saleRunWait/${corpID}`;
  const waitKey = (typeID, hub) => `${toPositiveInt(typeID, 0)}:${toPositiveInt(hub, 0)}`;
  function runWaits(corpID) {
    const at = now();
    const entries = saleRuns ? { ...(read(waitPath(corpID)) || {}) } : {};
    const changed = new Set();
    const tags = new Set();
    const set = (key, value) => {
      if (value) entries[key] = value;
      else delete entries[key];
      changed.add(key);
    };
    const live = (entry) => Boolean(entry) && Number(entry.sinceMs) > 0 && !(Number(entry.offMs) > 0 && at - Number(entry.offMs) >= RUN_WAIT_FORGET_MS);
    function overdue(typeID, hub, urgent) {
      const entry = entries[waitKey(typeID, hub)];
      return live(entry) && at - Number(entry.sinceMs) >= (urgent ? RUN_WAIT_URGENT_MS : RUN_WAIT_MS) &&
        !(at - Number(entry.backMs) < RUN_BACK_MS);
    }
    function tagged(typeID, hub) {
      const key = waitKey(typeID, hub);
      const entry = entries[key];
      tags.add(key);
      if (!live(entry)) set(key, { sinceMs: at });
      else if (entry.offMs) set(key, { sinceMs: entry.sinceMs, backMs: at });
    }
    function save() {
      for (const [key, entry] of Object.entries(entries)) {
        if (tags.has(key)) continue;
        if (!live(entry)) set(key, null);
        else if (!entry.offMs) set(key, { ...entry, offMs: at });
      }
      if (!changed.size) return;
      const stored = { ...(read(waitPath(corpID)) || {}) };
      for (const key of changed) {
        if (entries[key]) stored[key] = entries[key];
        else delete stored[key];
      }
      write(waitPath(corpID), Object.keys(stored).length ? stored : null);
    }
    return { overdue, save, tagged };
  }

  // A run sold some of a type taken from a hub: its wait there is over.
  function runSold(corporationID, { typeID, fromStationID } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const stored = corpID ? read(waitPath(corpID)) : null;
    const key = waitKey(typeID, toPositiveInt(fromStationID, 0) || hqStationOf(corpID));
    if (!stored || !stored[key]) return;
    const rest = { ...stored };
    delete rest[key];
    write(waitPath(corpID), Object.keys(rest).length ? rest : null);
  }

  // Saves a waiting line's run tag (run null: none): true when a sale run
  // should carry it.
  function saveTag(corpID, sale, line, run) {
    // Read again after the pass's awaits: a trader selling at another hub may
    // have saved this sale since the pass read it, and the pass's copy would undo that.
    const stored = read(salePath(corpID, sale.key));
    const current = stored && Array.isArray(stored.lines)
      ? stored.lines.find((entry) => entry.itemID === line.itemID && entry.stage === "wanted") : null;
    if (!current) return Boolean(run);
    const same = run ? Boolean(current.run) && run.stationID === toPositiveInt(current.run.stationID, 0) &&
      ["bid", "haul", "taxRate", "net", "homeNet", "holdGross", "costNet"].every((key) => run[key] === Number(current.run[key])) &&
      run.bidQuantity === toPositiveInt(current.run.bidQuantity, 0) : !current.run;
    if (!same) {
      const next = { ...current };
      if (run) next.run = run;
      else delete next.run;
      saveLine(corpID, { ...stored, lines: [...stored.lines] }, next);
    }
    return Boolean(run);
  }

  // The lines tagged for a sale run (S-4), with what their stacks still
  // hold: [{ saleKey, itemID, typeID, quantity, fromStationID, flagID,
  // urgent, run }]. A line pausing after a failed try waits, and so does one
  // whose stack the trader is selling from now.
  function runLines(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = [];
    if (!corpID) return out;
    const inSale = new Set(pendingSales(corpID).flatMap((sale) => sale.lines)
      .filter((line) => line.stage === "planned" || line.stage === "sending").map((line) => toPositiveInt(line.itemID, 0)));
    for (const sale of pendingSales(corpID)) {
      for (const line of sale.lines) {
        if (line.stage !== "wanted" || !line.run || cooling(line) || inSale.has(toPositiveInt(line.itemID, 0))) continue;
        const quantity = Math.min(toPositiveInt(line.quantity, 0), stackQuantity(line.itemID));
        if (!(quantity > 0)) continue;
        out.push({
          saleKey: sale.key, itemID: toPositiveInt(line.itemID, 0), typeID: toPositiveInt(line.typeID, 0), quantity,
          fromStationID: hubOf(corpID, line), flagID: toPositiveInt(line.flagID, 0) || industryFlag(corpID),
          urgent: Boolean(sale.urgent), run: { ...line.run },
        });
      }
    }
    return out;
  }

  // The outbox for the Market page: every line a sale still wants, as
  // [{ typeID, name, quantity, stage, hubID, toStationID, net, cooling,
  // urgent }]. toStationID and net (per unit) come from a sale run's tag.
  function outbox(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = [];
    if (!corpID) return out;
    for (const sale of pendingSales(corpID)) {
      for (const line of sale.lines) {
        if (line.stage === "done") continue;
        out.push({
          typeID: toPositiveInt(line.typeID, 0), name: typeName(line.typeID), quantity: toPositiveInt(line.quantity, 0), stage: line.stage,
          hubID: hubOf(corpID, line), toStationID: toPositiveInt(line.run && line.run.stationID, 0), net: Number(line.run && line.run.net) || 0,
          cooling: cooling(line), urgent: Boolean(sale.urgent),
        });
      }
    }
    return out;
  }

  // A sale run took `quantity` of a line's stack: those units leave the
  // outbox. Keyed by runID: a second call for the same run does nothing.
  // true when done, or when nothing is left to do.
  function handOff(corporationID, saleKey, itemID, quantity, runID) {
    const corpID = toPositiveInt(corporationID, 0);
    const stored = corpID && saleKey ? read(salePath(corpID, saleKey)) : null;
    if (!stored || !Array.isArray(stored.lines)) return true;
    const sale = { ...stored, lines: [...stored.lines] };
    const line = sale.lines.find((entry) => toPositiveInt(entry.itemID, 0) === toPositiveInt(itemID, 0) && entry.stage === "wanted");
    if (!line) return true;
    const runs = Array.isArray(line.runs) ? line.runs : [];
    if (runs.includes(String(runID))) return true;
    const left = toPositiveInt(line.quantity, 0) - toPositiveInt(quantity, 0);
    const next = left > 0
      ? { ...line, quantity: left, runs: [...runs, String(runID)].slice(-10) }
      : { ...line, stage: "done", sold: 0, soldValue: 0, dropped: true, handedTo: String(runID) };
    if (!saveLine(corpID, sale, next)) return false;
    if (next.stage === "done") compact(corpID, sale.key);
    return true;
  }

  // A sale run could not take a line's stack: no run is offered for it
  // until RETRY_MS has passed (no retry storm); the trader's own sale of it
  // waits no longer than it would for a run.
  function pauseLine(corporationID, saleKey, itemID) {
    const corpID = toPositiveInt(corporationID, 0);
    const stored = corpID && saleKey ? read(salePath(corpID, saleKey)) : null;
    if (!stored || !Array.isArray(stored.lines)) return false;
    const line = stored.lines.find((entry) => toPositiveInt(entry.itemID, 0) === toPositiveInt(itemID, 0) && entry.stage === "wanted");
    if (!line) return false;
    return saveLine(corpID, { ...stored, lines: [...stored.lines] }, { ...line, retryAtMs: now() + RETRY_MS, pausedFor: "run" });
  }

  // A sale run's sale in "Surplus sales", once per entry.key.
  function logSale(corporationID, entry) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !entry || !entry.key) return;
    const recent = recentSales(corpID);
    if (recent.some((sale) => sale && sale.key === entry.key)) return;
    write(`/salesLog/${corpID}`, { sales: [entry, ...recent].slice(0, MAX_LOG) });
  }

  // A sale run's unsold goods, back in their division: a sale job's units
  // wait to be sold again, after a pause for runs (RETRY_MS: no run storm). A floor
  // sale's are planned again from the stock as always, so they need none.
  // Keyed: a second call with the same key does nothing.
  function wantAgain(corporationID, key, { itemID, typeID, quantity, stationID = 0, flagID = 0 } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !key || !toPositiveInt(itemID, 0) || !toPositiveInt(quantity, 0)) return false;
    const saleKey = String(key).replace(/\//g, "_");
    if (read(salePath(corpID, saleKey))) return true;
    const atMs = now();
    const hub = toPositiveInt(stationID, 0);
    const line = { itemID: toPositiveInt(itemID, 0), typeID: toPositiveInt(typeID, 0), flagID: toPositiveInt(flagID, 0) || industryFlag(corpID), ...(hub && hub !== hqStationOf(corpID) ? { stationID: hub } : {}) };
    return write(salePath(corpID, saleKey), {
      key: saleKey, why: "sale run return", urgent: false, startedAtMs: atMs,
      lines: [{ ...wantedLine(line, quantity, atMs, atMs + RETRY_MS), pausedFor: "run" }],
    });
  }

  // The types the corp holds for sale (V-6): the trade division at its sale
  // stations, the outbox's waiting lines and the held sale-job products,
  // [{ typeID, quantity }] by typeID. Their bids are read again hourly.
  function dealingIn(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return [];
    const units = new Map();
    const add = (typeID, quantity) => {
      const type = toPositiveInt(typeID, 0);
      if (type) units.set(type, (units.get(type) || 0) + Math.max(0, Number(quantity) || 0));
    };
    const goods = tradeGoods(corpID);
    for (const item of goods) add(item.typeID, quantityOf(item));
    const counted = new Set(goods.map((item) => toPositiveInt(item.itemID, 0)));
    for (const sale of pendingSales(corpID)) {
      for (const line of sale.lines) if (line.stage !== "done" && !counted.has(toPositiveInt(line.itemID, 0))) add(line.typeID, line.quantity);
    }
    for (const entry of Object.values(heldOf(corpID))) add(entry && entry.typeID, entry && entry.quantity);
    return [...units].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
  }

  // The units of each type made for sale and not sold yet, each counted once
  // (V-8: a sale job counts them against the bids first): { [typeID]: units }.
  // The trade division at the trade hubs and at the HQ (stacks by itemID),
  // the outbox's waiting lines for stacks not seen there (on a run, being
  // sold), and the held sale-job products only beyond what of their type the
  // trade division at their station shows (held units still at the office
  // they were built at are in that scan already; those carried away are not).
  function saleUnits(corporationID) {
    return countSaleUnits(toPositiveInt(corporationID, 0)).units;
  }

  // saleUnits' count, with what stands where and what the trader still owes
  // the unit cost (heldForSale).
  function countSaleUnits(corpID) {
    const units = {};
    const atStation = new Map(); // `${stationID}:${typeID}` -> units in the scan
    const owed = {}; // typeID -> units the trader sold that /saleCost still counts
    if (!corpID) return { units, atStation, owed };
    const add = (typeID, quantity, bucket = units) => {
      const type = toPositiveInt(typeID, 0);
      if (type && Number(quantity) > 0) bucket[type] = (bucket[type] || 0) + Number(quantity);
    };
    const pending = pendingSales(corpID);
    const hq = hqStationOf(corpID);
    const seen = new Set();
    const scan = (item, stationID) => {
      const itemID = toPositiveInt(item && item.itemID, 0);
      if (itemID && seen.has(itemID)) return;
      if (itemID) seen.add(itemID);
      const quantity = quantityOf(item);
      add(item.typeID, quantity);
      const key = `${toPositiveInt(stationID, 0) || hq}:${toPositiveInt(item.typeID, 0)}`;
      atStation.set(key, (atStation.get(key) || 0) + Math.max(0, Number(quantity) || 0));
    };
    for (const item of tradeGoods(corpID)) scan(item, item.stationID);
    if (tradeStacks) {
      try {
        for (const item of tradeStacks(corpID, 0) || []) scan(item, hq);
      } catch (error) {
        readFailures += 1;
        warn(`corp=${corpID} trade division unreadable: ${error.message}`);
      }
    }
    // What the trader sold of sale goods and /saleCost still counts: a call
    // under way (its stack's drop; a stack not seen counts as its line below),
    // and a line done but not off the outbox yet.
    for (const sale of pending) {
      for (const line of sale.urgent ? [] : sale.lines) {
        if (line.stage === "done") add(line.typeID, toPositiveInt(line.sold, 0), owed);
        else if (line.stage === "sending" && seen.has(toPositiveInt(line.itemID, 0))) {
          add(line.typeID, Math.max(0, Math.min(toPositiveInt(line.quantity, 0), toPositiveInt(line.before, 0) - stackQuantity(line.itemID))), owed);
        }
      }
    }
    for (const sale of pending) {
      for (const line of sale.lines) {
        // A stack seen in the scan has its lines counted there.
        if (line.stage === "done" || seen.has(toPositiveInt(line.itemID, 0))) continue;
        add(line.typeID, line.quantity);
      }
    }
    const held = new Map(); // `${stationID}:${typeID}` -> units held there
    for (const entry of Object.values(heldOf(corpID))) {
      const key = `${toPositiveInt(entry && entry.stationID, 0) || hq}:${toPositiveInt(entry && entry.typeID, 0)}`;
      held.set(key, (held.get(key) || 0) + toPositiveInt(entry && entry.quantity, 0));
    }
    for (const [key, quantity] of held) add(Number(key.split(":")[1]), quantity - (atStation.get(key) || 0));
    return { units, atStation, owed };
  }

  // What the corp holds of a type made for sale: { units (saleUnits' count),
  // at(stationID) -> units of it in the trade division there, owed (the
  // trader's sales not taken off the unit cost yet), carried (by sale runs,
  // with what they owe) }; null when any of it could not be read.
  function heldForSale(corpID, type) {
    // LU: with the trade division off (until the CEO picks one) what was made
    // for sale stands among other goods: not countable.
    if (!tradeStacks || !tradeFlagOf(corpID)) return null;
    let cached = heldCounts.get(corpID);
    if (!cached || now() - cached.atMs >= HELD_COUNT_MS) {
      const before = readFailures;
      const held = countSaleUnits(corpID);
      cached = { atMs: now(), held: readFailures === before ? held : null };
      if (heldCounts.size > 200) heldCounts.clear();
      heldCounts.set(corpID, cached);
    }
    if (!cached.held) return null;
    let carried = 0;
    if (saleRuns) {
      if (!saleRuns.carriedUnits) return null;
      try {
        carried = Math.max(0, Number(saleRuns.carriedUnits(corpID, type)) || 0);
      } catch (error) {
        warn(`corp=${corpID} sale runs unreadable: ${error.message}`);
        return null;
      }
    }
    return { units: cached.held.units[type] || 0, owed: cached.held.owed[type] || 0, at: (stationID) => cached.held.atStation.get(`${stationID}:${type}`) || 0, carried };
  }

  // Sale runs next to the trader (S-4). options: { route
  // (lib/market/saleRoute), holdLine(typeID) -> (Promise of) ISK, the 30-day
  // hold line, pendingValue(corpID) -> ISK the runs under way should still
  // bring to a floor sale, minGain: the least ISK a run must bring over
  // selling at home (default SALE_RUN_MIN_GAIN), carried(corpID, stationID)
  // -> Map typeID -> units the runs under way to that station carry,
  // flyable(corpID, lines) -> Set of the lines' indexes some pilot could fly
  // (null: not known; default), carriedUnits(corpID, typeID) -> units of a type
  // the corp's runs hold or still owe its unit cost, taking(corpID) -> the
  // stacks (itemIDs) they are taking from now (both throw when unreadable) }.
  function useSaleRuns(options = {}) {
    if (!options.route || typeof options.route.choose !== "function") throw new TypeError("useSaleRuns requires route");
    saleRuns = {
      route: options.route,
      holdLine: typeof options.holdLine === "function" ? options.holdLine : async () => 0,
      pendingValue: typeof options.pendingValue === "function" ? options.pendingValue : null,
      minGain: options.minGain !== undefined && Number(options.minGain) >= 0 ? Number(options.minGain) : SALE_RUN_MIN_GAIN,
      carried: typeof options.carried === "function" ? options.carried : null,
      flyable: typeof options.flyable === "function" ? options.flyable : null,
      carriedUnits: typeof options.carriedUnits === "function" ? options.carriedUnits : null,
      taking: typeof options.taking === "function" ? options.taking : null,
    };
  }

  // Puts the trader on the work queue (registerTradeWork): sales wait for
  // the dispatcher instead of selling at once. options: { workRange
  // (inSellRange, nearestInRange), workTrips, ledger, baseStationOf(corpID,
  // member) -> stationID (else the HQ) }.
  function useQueue(options = {}) {
    onQueue = {
      workRange: options.workRange && typeof options.workRange.inSellRange === "function" ? options.workRange : null,
      workTrips: options.workTrips && typeof options.workTrips.start === "function" ? options.workTrips : null,
      ledger: options.ledger && typeof options.ledger.release === "function" ? options.ledger : null,
      baseStationOf: typeof options.baseStationOf === "function" ? options.baseStationOf : null,
    };
    if (onQueue.workTrips && typeof onQueue.workTrips.handle === "function") onQueue.workTrips.handle(TRADE_TYPE, tripSale);
  }

  return Object.freeze({
    blockedOf, claimedItemIDs, costOf, dealingIn, floorOf, handOff, heldItems, logSale, outbox, pauseLine, recentSales, remoteTradeHubs, reprocessesForSale, reprocessForSale,
    reserveByType, reservePercentOf, runLines, runSold, saleStop, saleUnits, sellProducts, setFloor, setReserve, setStance, stanceOf, surplusAt, takeCost, tick, tradeFinished, tradeFit, tradeHold, tradeOrders,
    tradeStart, unsoldLines, useQueue, useSaleRuns, wantAgain, wantedAt,
  });
}

// The trader on the work queue (P2-5): puts `sales` on the queue (useQueue
// with options), registers the `trade` consumer (roles trader and
// industrialist, kind trade) and returns the producer for the corp pass
// ({ tick(corpID) } publishing sales.tradeOrders).
function registerTradeWork(queue, sales, options = {}) {
  sales.useQueue(options);
  queue.consumer({
    type: TRADE_TYPE,
    roles: ["trader", "industrialist"],
    kind: TRADE_TYPE,
    fit: (corporationID, order, member) => sales.tradeFit(corporationID, order, member),
    hold: (corporationID, order, member, data) => sales.tradeHold(corporationID, order, member, data),
    start: (corporationID, order, member, data) => sales.tradeStart(corporationID, order, member, data),
    finished: (corporationID, order) => sales.tradeFinished(corporationID, order),
  });
  return Object.freeze({
    tick: async (corporationID) => queue.publish(corporationID, TRADE_PRODUCER, await sales.tradeOrders(corporationID)),
  });
}

module.exports = { DEFAULT_RESERVE, MAX_FLOOR, MAX_RESERVE, NOT_TRADER_COST, RETRY_MS, RUN_BACK_MS, RUN_WAIT_FORGET_MS, RUN_WAIT_MS, RUN_WAIT_URGENT_MS, TRADE_PRODUCER, TRIP_COST, createSurplusSales, registerTradeWork, reserveOf, surplusStacks };
