"use strict";

// b22 R2: the NPC seed-stock restock (Market SPEC-b22-R2-npc-restock-20261109).
//
// Every 48 h of sim time a NPC seed line that sold down is refilled to its initial quantity, at a price
// that stays ABOVE the best player/faction ask and bid and above the phantom bid ceiling of the type, so
// the NPC is always the worse deal and never an arbitrage source. Necessity fallback, off by default.
//
// Cost per pulse (Perf N1-N8): switch OFF = one flag read. ON = ONE ListSeedStocks page (read-only),
// at most K_books GetOrders, at most ONE AdjustSeedStocks batch, all inside the work budget. The scan
// is a keyset cursor over the seed table, so no pulse ever reads the whole table. The cursor and the
// restock map are their own small `npcRestock` row, marked dirty only when a restock, a prune or a
// wrap changed it. Nothing here touches faction stock, player or faction orders, phantom rows,
// escrow or wallets. A daemon error skips the affected lines; nothing is half-applied.

const rules = require("../../../../_secondary/factionMarkets/npcRestock");
const { marketDaemonClient } = require("../../../../services/market/marketDaemonClient");
const log = require("../../../../utils/logger");
const mainStation = require("../../../../_secondary/factionMarkets/mainStation");

// One log line per (line, blocker, day), bounded.
const LOG_CAP = 4096;
let loggedDay = -1;
const logged = new Set();
function logBlockerOnce(code, key, nowMs) {
  const day = Math.floor(nowMs / rules.DAY_MS);
  if (day !== loggedDay) { logged.clear(); loggedDay = day; }
  const id = `${code}|${key}`;
  if (logged.has(id) || logged.size >= LOG_CAP) return;
  logged.add(id);
  log.info(`[NpcRestock] ${code} line ${key}: not restocked this window`);
}

const call = (workBudget, name, method, request) => {
  const read = () => marketDaemonClient.call(method, request);
  return workBudget && typeof workBudget.waitFor === "function" ? workBudget.waitFor(name, read) : read();
};

module.exports = {
  id: "npcRestock",
  order: 255,
  requires: ["runtimeState", "npcRestockEnabled", "npcRestockConfig", "isEconomyStockKey", "referencePrice",
    "shopListPrice", "phantomCeilingOf", "markNpcRestockDirty", "markNpcRestockLine", "markNpcRestockLineRemoved"],

  async run({ port, nowMs, workBudget }) {
    if (!port.npcRestockEnabled()) return;
    const cfg = port.npcRestockConfig();
    const state = port.runtimeState.npcRestock || (port.runtimeState.npcRestock = rules.newState());
    const lines = port.runtimeState.npcRestockLines || (port.runtimeState.npcRestockLines = {});
    let changed = false;

    let page;
    try {
      page = await call(workBudget, "npc-restock-page", "ListSeedStocks", {
        limit: cfg.pageRows,
        after_station_id: state.cursor ? state.cursor.station_id : 0,
        after_type_id: state.cursor ? state.cursor.type_id : 0,
      });
      if (!Array.isArray(page)) throw new Error("ListSeedStocks returned no rows array");
    } catch (error) {
      state.errors.page += 1;
      return;
    }

    if (!state.pass.startedAtMs) state.pass.startedAtMs = nowMs;
    if (page.length === 0) {
      // End of the table: the next pulse starts the next pass.
      state.cursor = null;
      state.pass.count += 1;
      state.pass.lastPassMs = Math.max(0, nowMs - state.pass.startedAtMs);
      state.pass.startedAtMs = nowMs;
      changed = true;
    } else {
      const last = page[page.length - 1];
      state.cursor = { station_id: Number(last.station_id) || 0, type_id: Number(last.type_id) || 0 };
      changed = await restockPage({ port, cfg, state, lines, page, nowMs, workBudget }) || changed;
    }

    // Strict 48-h horizon: an entry that old is due again anyway. At most 32 deletes, only the changed rows saved.
    const removed = rules.prune(lines, nowMs, cfg.intervalMs, rules.PRUNE_BATCH);
    for (const key of removed) port.markNpcRestockLineRemoved(key);
    if (removed.length > 0) changed = true;
    if (changed) port.markNpcRestockDirty();
  },
};

async function restockPage({ port, cfg, state, lines, page, nowMs, workBudget }) {
  const candidates = [];
  for (const row of page) {
    if (candidates.length >= cfg.lines) break;
    if (!rules.isRestockable(row, port.isEconomyStockKey)) continue;
    // One station per solar system (owner order 26/28 Nov): a line left at a non-main station (before the one-time move
    // reached it) is never refilled there.
    if (!mainStation.isMainStation(row.station_id)) continue;
    if (!rules.isDue(lines, rules.lineKey(row.station_id, row.type_id), nowMs, cfg.intervalMs)) continue;
    candidates.push(row);
  }
  if (candidates.length === 0) return false;

  // Books: one GetOrders per (region, type), at most K_books a pulse; a line without a book waits.
  // Market N9: a full table of young entries defers new restocks (never a double restock inside the interval).
  const room = rules.MAX_ENTRIES - rules.trackedCount(lines);
  const books = new Map();
  let bookReads = 0;
  const adjustments = [];
  const pending = [];
  for (const row of candidates) {
    const key = rules.lineKey(row.station_id, row.type_id);
    if (pending.length >= room) {
      state.skipped.trackFull += 1;
      logBlockerOnce(rules.BLOCKERS.trackFull, key, nowMs);
      continue;
    }
    const bookKey = `${row.region_id}:${row.type_id}`;
    if (!books.has(bookKey)) {
      if (bookReads >= cfg.books) { state.skipped.noBook += 1; continue; }
      bookReads += 1;
      try {
        books.set(bookKey, await call(workBudget, "npc-restock-book", "GetOrders",
          { region_id: Number(row.region_id), type_id: Number(row.type_id) }));
      } catch (error) {
        state.errors.book += 1;
        books.set(bookKey, null);
      }
    }
    const book = books.get(bookKey);
    if (book === null) continue;

    const shopPrice = Number(port.shopListPrice(row.station_id, row.type_id)) || 0;
    const reference = Number(port.referencePrice(row.type_id)) || 0;
    // A stable anchor only: the shop list price, else the catalog/SDE reference. No anchor, no restock.
    const anchor = shopPrice || reference;
    if (!(anchor > 0)) {
      state.skipped.noAnchor += 1;
      logBlockerOnce(rules.BLOCKERS.noAnchor, key, nowMs);
      continue;
    }
    const { bestAsk, bestBid } = rules.bestOrders(book);
    const decision = rules.priceLine({
      anchor, previous: Number(row.price), bestAsk, bestBid,
      phantomCeil: Number(port.phantomCeilingOf(row.type_id)) || 0,
      markup: cfg.markup, walk: cfg.walk,
      seed: `${key}:${Math.floor(nowMs / cfg.intervalMs)}`, shopPrice,
    });
    if (decision.action === "skip") {
      if (decision.blocker === rules.BLOCKERS.band) state.skipped.band += 1; else state.skipped.shopLock += 1;
      logBlockerOnce(decision.blocker, key, nowMs);
      continue;
    }
    adjustments.push({
      station_id: Number(row.station_id), type_id: Number(row.type_id),
      delta_quantity: null, new_quantity: Number(row.initial_quantity), new_price: decision.price,
      reason: rules.REASON,
      adjustment_id: rules.reseedID(row.station_id, row.type_id, nowMs, cfg.intervalMs),
      allow_create: false,
    });
    pending.push(key);
  }
  if (adjustments.length === 0) return false;

  let responses;
  try {
    responses = await call(workBudget, "npc-restock-write", "AdjustSeedStocks", { adjustments });
    if (!Array.isArray(responses) || responses.length !== adjustments.length) {
      throw new Error("AdjustSeedStocks returned an invalid response count");
    }
  } catch (error) {
    state.errors.write += 1;
    return false;
  }
  for (const key of pending) {
    rules.recordRestock(state, lines, key, nowMs);
    port.markNpcRestockLine(key);
  }
  return true;
}
