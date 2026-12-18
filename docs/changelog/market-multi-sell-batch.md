# Selling many items at once (b23 L5)

## What was wrong

Selling a stack of items from the hangar in one go (the client's multi-sell window,
`PlaceMultiSellOrder`) took 4 to 10 seconds on a played server. The client waited the whole time.
The log showed one `Synced inventory item` line every 0.2 to 0.3 s, one per item sold.

That log line was only where each item's work ended. Each line of the list paid the full
single-sell cost, one item after another:

- a `GetCharOrders` round trip to the market daemon, which also re-sent the expiry job of every
  open order the character had (so a player with many orders paid more per line);
- a synchronous save of the items table for the escrow move, which waits for any save of that
  busy table already in progress;
- a second synchronous save of the escrow table to mark the order `active`;
- an awaited round trip to the scheduler for the new order's expiry job.

## What it does now

One multi-sell is one batch (`createSellPlacementBatch` in
`server/src/services/market/marketProxyService.js`):

- The character's open orders are fetched once. Orders the batch places are added to that list,
  so the order-limit check still counts them. If the list says the limit is reached, the daemon
  is asked once more before the line is refused, because an order may have filled meanwhile.
- The escrow moves join one inventory move batch (the one the hangar's multi-item move already
  uses) and the items table is saved once, after the last line.
- After that save, the orders are marked `active` together and the escrow table is saved once.
  Each record is read again first, so a fill that happened during the batch is kept.
- Expiry jobs are sent as each order is placed and awaited together at the end.

The `placing` escrow record is still saved before each item moves. That is what keeps a crash
safe: at startup, a `placing` order whose items reached escrow is completed, and one whose items
did not is cancelled on the daemon (`reconcilePlacingSellEscrowRecords`). The batch only makes the
second case possible for a few seconds longer. As before, a crash in that window does not refund
the broker fee.

For 4 items the saves go from 8 escrow + 4 items-table saves to 5 + 1, and from 4 `GetCharOrders`
calls to 1. The client sees the same notifications in the same order and ends in the same state.

**A line that fails** (an item that is gone, a price the client may not use, the order limit)
stops the list there, as before. The earlier lines stay placed. The batch saves them and marks
them `active` before the error goes back to the client. If the one items-table save itself fails,
the orders stay `placing`, the client gets an error, and startup reconciliation settles them.

Selling a single item from the market window is unchanged.

## Files and tests

- `server/src/services/market/marketProxyService.js`: the batch, `Handle_PlaceMultiSellOrder`, and
  the batch path in `executeSellEntryUnlocked`.
- `server/src/services/inventory/marketItemCustody.js` and `itemCustody.js`: let an escrow
  placement join an inventory move batch. Other market moves cannot.
- `server/src/services/market/marketEscrowState.js`: exports `flushEscrowTableSync`.
- `server/tests/marketMultiSellBatch.test.js`: counts the saves and daemon calls for a 4-line sell,
  compares the end state with four single-line sells, and checks a list that fails on line 3.

## Still open

These market calls are also slow on a played server. They are not changed here:

- `BuyMultipleItems` (2.8 s) buys line by line through `executeBuyRequest`. Each line reads the
  region's order book (`GetOrders`) and settles every fill with its own saved wallet and item
  steps. The order-fetch problem above does not apply, because these buys place no order.
  Batching the fills would mean changing the fill sagas, which is a larger change.
- `GetRegionBest` (3.5 s) and `GetOrders` (1.6 s) are a single daemon query each
  (`Handle_GetRegionBest`, `Handle_GetOrders`). The time is spent in the daemon's region-wide query
  and in building the rows for the client. Next step: time the daemon side, and cache
  `GetRegionBest` per region for a few seconds.
- `PlaceBuyOrder` (up to 1.9 s) forces an expiry sweep and fetches the character's orders, which
  re-sends every open order's expiry job (`executeBuyRequest`). Then it fills against the book with
  saved steps. Sending each expiry job only when it changes would remove the per-order part.
