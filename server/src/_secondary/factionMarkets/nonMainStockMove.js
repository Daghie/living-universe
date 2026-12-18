"use strict";

// One station per solar system, part 2 (owner order 29 Nov 2026, option A): an OLD faction sell ask at a non-main
// station is cancelled through the exchange's own cancel() (the close saga returns the unsold units to faction
// custody at that station), and those returned units are then MOVED to the system's main station
// (pool.moveStock: one durable token, debit + credit in one stock transaction) so the normal review lists them there.
// Only the units an ask returned move; other stock at the non-main station (factory inputs, reserves) stays.
// Player orders and bids are never read (only the exchange's own sell rows). No ISK is created or lost: the broker
// fee was paid when the ask was listed and a cancel is free.
//
// Restart safety: a marker on the trade row (row.oneStation) is saved BEFORE each step, with the quantity fixed at
// that time and a token derived from the trade, so a restart re-drives the same step: a cancel on an open row
// continues, a move with the saved token is a replay in the pool (exactly one debit and one credit).
// Bounded per pass, like sweepSwitchedOff; the sweep ends for the process once nothing is left.

const { BOOT_DEFER_MS, createBootDefer } = require("./bootDefer");

const SWEEP_LIMIT = 16;
const SELL_ACTIVE = new Set(["reserving", "placing", "open", "cancelling"]);
const FINISHED = new Set(["moved", "nothing", "blocked"]);
const knownClean = new WeakSet();
const totalsByState = new WeakMap();
// R39 round 1 (F1): this sweep paid the two livingCorporationStock custody fences in the post-boot
// burst (faction.credit 1,942 ms at boot+85 s, faction.moveStock 2,173 ms at boot+107 s behind 38.8 MB
// of queued batches). The first pass only arms BOOT_DEFER_MS (bootDefer.js), then the sweep runs as before.
const bootDeferByState = new WeakMap();

function createNonMainStockMove({ state, exchange, pool, employerOf, isMainStation, mainStationIDOf, save, log, now = Date.now,
  bootDeferMs = BOOT_DEFER_MS }) {
  const totals = totalsByState.get(state) || { moved: 0, cancelled: 0, quantity: 0, blocked: 0 };
  totalsByState.set(state, totals);
  const kept = totals.kept ||= new Set(); // asks left listed because the faction cannot use the main station
  const deferBoot = bootDeferByState.get(state) || createBootDefer({ delayMs: bootDeferMs });
  bootDeferByState.set(state, deferBoot);
  async function run({ rows, limit = SWEEP_LIMIT, checkpoint, onError } = {}) {
    if (deferBoot(now())) return { clean: false, attempted: 0, pending: 0, deferred: true, ...totals };
    if (knownClean.has(state)) return { clean: true, attempted: 0, pending: 0, ...totals };
    let attempted = 0, pending = 0;
    for (const row of rows || exchange.list()) {
      if (row.kind !== "sell" || isMainStation(row.stationID)) continue;
      const factionID = employerOf(row.corporationID)?.factionID;
      if (!factionID) continue;
      let marker = row.oneStation;
      if (marker && FINISHED.has(marker.phase)) continue;
      try {
        if (SELL_ACTIVE.has(row.status)) {
          // reserving/placing: recovery places it first, a later pass cancels it. cancelling: recovery finishes the close.
          if (row.status !== "open" || !row.orderID || attempted >= limit) { pending++; continue; }
          // The faction must be able to use the main station, else the move would strand the goods: leave the ask listed.
          const to = mainStationIDOf(row.stationID);
          if (to === row.stationID || !pool.canMove({ corporationID: row.corporationID, stationID: row.stationID, destinationStationID: to })) {
            if (!kept.has(row.tradeID)) { kept.add(row.tradeID); totals.blocked++; }
            continue;
          }
          if (checkpoint) await checkpoint();
          attempted++; // a failing cancel still spends the bound
          marker = row.oneStation = { phase: "cancel" };
          await save(row.tradeID);
          await exchange.cancel(row.orderID);
          if (row.status === "cancelled" || row.status === "expired") totals.cancelled++;
          if (SELL_ACTIVE.has(row.status)) { pending++; continue; }
        } else if (!marker) continue; // closed by the normal review before the sweep reached it: nothing of ours
        if (marker.phase === "cancel") {
          const to = mainStationIDOf(row.stationID);
          const quantity = row.lostQuantity || !(row.remainingQuantity > 0) || to === row.stationID ? 0
            : Math.min(row.remainingQuantity, pool.available(factionID, row.typeID, row.stationID));
          if (quantity <= 0) { marker.phase = "nothing"; await save(row.tradeID); continue; }
          marker = row.oneStation = { phase: "moving", token: `one-station-move:${row.tradeID}`, quantity, toStationID: to };
          await save(row.tradeID); // the quantity is fixed on disk before the pool is touched
        }
        if (marker.phase === "moving") {
          if (attempted >= limit) { pending++; continue; }
          if (checkpoint) await checkpoint();
          attempted++;
          const send = () => pool.moveStock({ corporationID: row.corporationID, stationID: row.stationID,
            destinationStationID: marker.toStationID, token: marker.token, items: [{ typeID: row.typeID, quantity: marker.quantity }], nowMs: now() });
          try {
            try { send(); }
            catch (error) {
              // Stock used since the quantity was fixed, and no operation exists yet: re-clamp (an existing op replays as before).
              if (error?.message !== "FACTION_STOCK_UNAVAILABLE" || pool.getOperation(row.corporationID, marker.token)) throw error;
              marker.quantity = Math.min(marker.quantity, pool.available(factionID, row.typeID, row.stationID));
              if (marker.quantity <= 0) { marker.phase = "nothing"; await save(row.tradeID); attempted--; continue; }
              await save(row.tradeID);
              send();
            }
          } catch (error) {
            if (error?.message !== "FACTION_BASE_UNAUTHORIZED") throw error;
            marker.phase = "blocked"; totals.blocked++; await save(row.tradeID); continue;
          }
          marker.phase = "moved"; marker.movedAtMs = now();
          totals.moved++; totals.quantity += marker.quantity;
          await save(row.tradeID);
        }
      } catch (error) {
        pending++;
        if (!onError) throw error;
        onError(row, error);
      }
    }
    if (!pending) {
      knownClean.add(state);
      if (totals.moved || totals.cancelled || totals.blocked) {
        log.info(`[MarketOneStation] moved=${totals.moved} orders_cancelled=${totals.cancelled} quantity=${totals.quantity} blocked=${totals.blocked} source=faction-stock`);
      }
    }
    return { clean: knownClean.has(state), attempted, pending, ...totals };
  }
  return Object.freeze({ run });
}

module.exports = { createNonMainStockMove, SWEEP_LIMIT };
