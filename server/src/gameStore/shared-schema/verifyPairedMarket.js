// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const Database = require("better-sqlite3");

function verifyPairedMarket(game, snapshotPath) {
  const market = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    return market.transaction(() => {
      const eventHighWater = market.prepare(`
        SELECT max(
          COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'market_order_events'), 0),
          COALESCE((SELECT max(event_id) FROM market_order_events), 0)
        )
      `).pluck().safeIntegers().get();
      const gameCursor = game.prepare("SELECT last_processed_event_id FROM market_event_progress")
        .pluck().safeIntegers().get();
      if (gameCursor > eventHighWater) {
        throw new Error("The game cursor is ahead of the market snapshot's event high-water mark");
      }
      const latestHeldEvent = game.prepare("SELECT max(event_id) FROM market_terminal_holds")
        .pluck().safeIntegers().get();
      if (latestHeldEvent !== null && latestHeldEvent > eventHighWater) {
        throw new Error("A held terminal event is ahead of the market snapshot's event high-water mark");
      }

      const readOrder = market.prepare(`
        SELECT owner_id, is_corp, bid, type_id, station_id, state, vol_remaining
        FROM market_orders WHERE order_id = ? AND source = 'player'
      `).safeIntegers();
      const readEscrow = game.prepare("SELECT 1 FROM market_escrows WHERE rust_order_id = ?");
      const readOpenOrders = market.prepare(`
        SELECT order_id FROM market_orders WHERE source = 'player' AND state = 'open'
      `).pluck().safeIntegers();
      const readEscrows = game.prepare(`
        SELECT rust_order_id, escrow_type, escrow_state, actor_character_id, wallet_owner_id, is_corporate,
          type_id, station_id, remaining_quantity, return_owner_id, custody_location_id,
          EXISTS (SELECT 1 FROM market_fill_operations AS f WHERE
            f.escrow_key = e.escrow_key OR f.crossing_order_id = e.rust_order_id OR f.source_order_id = e.rust_order_id)
            OR EXISTS (SELECT 1 FROM market_terminal_holds AS h WHERE h.escrow_key = e.escrow_key) AS unsettled
        FROM market_escrows AS e WHERE rust_order_id IS NOT NULL
      `).safeIntegers();
      const readSellStock = game.prepare(`
        SELECT COALESCE(sum(CASE WHEN singleton_code = 1 THEN 1 ELSE max(0, COALESCE(stack_size, encoded_quantity, 0)) END), 0)
        FROM inventory_items WHERE location_id = ? AND owner_id = ? AND flag_id = 4 AND type_id = ?
      `).pluck().safeIntegers();

      let escrowsChecked = 0;
      let sellInventoriesChecked = 0;
      for (const escrow of readEscrows.iterate()) {
        const order = readOrder.get(escrow.rust_order_id);
        if (!order) throw new Error(`Market snapshot lacks player order ${escrow.rust_order_id} for its game escrow`);
        const matches = (expected, observed) => expected === null || expected === observed;
        const expectedOwner = escrow.wallet_owner_id ?? (escrow.is_corporate === 0n ? escrow.actor_character_id : null);
        if (order.bid !== (escrow.escrow_type === "buy" ? 1n : 0n) ||
            !matches(expectedOwner, order.owner_id) || !matches(escrow.is_corporate, order.is_corp) ||
            !matches(escrow.type_id, order.type_id) || !matches(escrow.station_id, order.station_id) ||
            (order.state === "open" && escrow.unsettled === 0n && !matches(escrow.remaining_quantity, order.vol_remaining))) {
          throw new Error(`Market snapshot order ${escrow.rust_order_id} disagrees with game escrow`);
        }
        const escrowState = escrow.escrow_state?.trim().toLowerCase() || "active";
        if (order.bid === 0n && order.state === "open" && escrowState === "active" && escrow.unsettled === 0n) {
          const stockOwner = escrow.return_owner_id > 0n ? escrow.return_owner_id : escrow.actor_character_id;
          if (!(stockOwner > 0n) || !(escrow.custody_location_id > 0n) ||
              readSellStock.get(escrow.custody_location_id, stockOwner, order.type_id) !== order.vol_remaining) {
            throw new Error(`Open sell order ${escrow.rust_order_id} disagrees with game inventory custody`);
          }
          sellInventoriesChecked += 1;
        }
        escrowsChecked += 1;
      }
      let openOrdersChecked = 0;
      for (const orderId of readOpenOrders.iterate()) {
        if (!readEscrow.get(orderId)) {
          throw new Error(`Open player order ${orderId} has no corresponding game escrow`);
        }
        openOrdersChecked += 1;
      }
      return { escrowsChecked, openOrdersChecked, sellInventoriesChecked, cursor: gameCursor.toString(), eventHighWater: eventHighWater.toString() };
    })();
  } finally {
    market.close();
  }
}

module.exports = { verifyPairedMarket };
