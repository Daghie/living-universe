# Phantom seed buy orders: market daemon RPC interface

Branch `local/b21-phantom-rpc-20261107`, base `8ea0856a`. Spec: `internal-docs/PLAN-phantom-buy-orders-20261107.md` section 0.
Interface version 1 (frozen 7 Nov 2026 for the phantom JS service; additive changes only after this).
Revision 1.1 (7 Nov, after the Market early review): daemon-side hold flags, `value_invalid`, `GetSeedBuyHoldState`, `ListPhantomSeedBuyStations`, `held` / `held_quantity` fields. See the sections marked 1.1.

A phantom buy order is a row of the existing daemon table `seed_buy_orders` with `source = 'phantom'`.
Everything else is unchanged: the order id is still `seed_buy_order_id(station, type)`, `FillOrder`
still decrements `quantity`, the JS sale saga (`marketProxyService.js`, `source === "seed"`) still pays
and destroys the item. Real seeder rows keep `source = 'seed'` and are never touched by these RPCs.

All numbers are JSON numbers (ids and quantities as integers, prices as floats).
Transport: `marketDaemonClient.call("<Method>", params)`; no new client code is needed.

## Errors

A failed call changes nothing (one SQLite transaction). The RPC error string always starts with
`seed_buy:<code>:` so callers can branch on it:

| code | meaning |
|---|---|
| `invalid_request` | malformed field, empty/oversized `cycle_id`, empty `adjustment_id`, bad limit, both `new_quantity` and `delta_quantity` set |
| `too_many_rows` | Replace over 1,000 rows, Adjust over 512 items |
| `station_not_found` | station id is not in the daemon `stations` table |
| `type_not_found` | type id is not in the daemon `market_types` table (message lists the ids) |
| `duplicate_type` | the same type twice in one Replace call |
| `value_invalid` | (1.1) price x stock of one row above config `runtime.phantom_max_row_value_isk` (default 1,500,000,000, above the 1B rare-item cap; JS enforces the finer caps; 0 = off); checked on Replace rows and on Adjust create/set/delta/price |
| `value_too_high` | (1.1) a row worth more than 25,000,000 ISK (price x stock) may hold at most 2 units; same checks as `value_invalid` |
| `price_invalid` | price missing (create), not finite, or below 0.01 |
| `quantity_invalid` | Replace quantity < 1; negative result of a delta; above 1,000,000,000 |
| `cycle_id_conflict` | the same `(station_id, cycle_id)` was already applied with different rows |
| `adjustment_id_conflict` | the same `adjustment_id` was already used for a different station/type/value/reason |

Prices are rounded to 2 decimals by the daemon (`round_isk`). **Always use the `price` returned in the
response**, because `FillOrder` checks `expected_price` against the stored price.

## 1. `ReplaceSeedBuyOrders` (atomic, per station)

Deletes every phantom row of one station and inserts the given rows, in one transaction, together
with the region and system summary refresh. After commit it invalidates the region, system, station
and per-type order-book caches exactly like `AdjustSeedStocks`.

Request:

```
{ "station_id": 60003760,
  "cycle_id": "c-000123",            // 1..128 chars, trimmed; identity of this roll
  "rows": [ { "type_id": 34, "price": 2.34, "quantity": 170000 }, ... ],   // 0..1000, quantity >= 1
  "reason": "roll" }                 // optional, stored in the receipt only
```

`rows` is the station's phantom rows for this cycle (for `replayed`: the current stored values, after any sales).

`held` is true when a hold flag covered the station.

`rows: []` is allowed and clears the station's phantom rows (per-station kill switch).

Behaviour:
- Rows that exist as real seed rows (`source = 'seed'`) for the same `(station, type)` are **skipped**, not
  overwritten, and reported in `skipped_real_seed`. This is not an error.
- Each inserted row stores `source = 'phantom'`, `cycle_id`, `initial_quantity = quantity`, `held_quantity = 0`.
- **Idempotent by `(station_id, cycle_id)`:** the daemon keeps a receipt (last 8 per station). A repeat with the
  same cycle and the same rows returns the original receipt with `status = "replayed"` and changes nothing
  (even if quantities were sold or adjusted since). Same cycle with different rows is `cycle_id_conflict`.
  Row order inside `rows` does not matter for the comparison.
- Phantom rows of this station that are not in the new set are deleted (their types are in the summary refresh).

Response:

```
{ "station_id": 60003760, "solar_system_id": 30000142, "region_id": 10000002,
  "cycle_id": "c-000123", "status": "replaced" | "replayed",
  "removed": 82, "inserted": 78,
  "skipped_real_seed": [ 35 ],
  "rows": [ { "type_id": 34, "price": 2.34, "quantity": 170000 }, ... ] }    // what is now stored (inserted rows)
```

For a replay `removed`/`inserted`/`rows` are the original receipt values.

## 2. `AdjustSeedBuyOrders` (batch, 1..512 items, one transaction)

Mirror of `AdjustSeedStocks`, for phantom rows only. Creates a row, sets its quantity, and/or sets its price.

Request:

```
{ "adjustments": [
  { "station_id": 60003760, "type_id": 34,
    "new_quantity": 120000,        // OR "delta_quantity": -500 (not both; neither = keep)
    "new_price": 2.40,             // optional on update, REQUIRED when the row is created
    "allow_create": false,         // default false
    "create_only": false,          // default false: if the row exists do nothing ("exists")
    "adjustment_id": "px:c-000123:60003760:34:v2",   // optional idempotency key
    "cycle_id": "c-000123",        // optional, stored on a created row
    "reason": "decay" } ] }
```

Per-item `status` (these are results, not errors; the batch still commits):

| status | applied | meaning |
|---|---|---|
| `created` | true | new phantom row inserted (needs `allow_create: true`, `new_price`, `new_quantity` or positive `delta_quantity`) |
| `updated` | true | quantity and/or price changed (`price_version` +1 only when the price changed; `initial_quantity` raised if the new quantity is higher) |
| `unchanged` | false | row already has exactly these values |
| `exists` | false | `create_only` and the row already exists |
| `not_found` | false | no row and `allow_create` false |
| `skipped_real_seed` | false | a real seeder row occupies `(station, type)`; never modified |
| `replayed` | false | `adjustment_id` seen before with the same fingerprint; original receipt returned |

Response: array in request order:
`{ "station_id", "type_id", "region_id", "solar_system_id", "quantity", "price", "applied", "status", "source": "phantom" }`
(`quantity`/`price` are the stored values; `0`/`0.0` for `not_found`).

Rules: a phantom row's quantity set to 0 stays in the table (hidden from books because books list `quantity > 0`).
Setting `new_quantity` clears any `held_quantity` of that row. Use `new_quantity`, not `delta_quantity`, for
anything that races with player sales (a delta that would go below 0 is `quantity_invalid` and aborts the batch).
Cache invalidation and the in-transaction summary refresh happen only for items with `applied = true`.

## 3. `HoldSeedBuyOrders` (bulk kill switch / ceiling, added so no loop over 100k rows is needed)

```
{ "station_ids": [60003760, ...],   // omit or [] = ALL phantom rows
  "hold": true | false,
  "reason": "world_ceiling" }
```

- `hold: true`: every phantom row with `quantity > 0` gets `held_quantity = quantity`, `quantity = 0`
  (rows already held are untouched).
- `hold: false`: every phantom row with `quantity = 0 AND held_quantity > 0` gets
  `quantity = held_quantity`, `held_quantity = 0`.
- Real seed rows are never changed. Idempotent: repeating the same call changes nothing the second time.

Response: `{ "hold": true, "stations": 1300, "rows_changed": 98123, "regions_touched": 35 }`.
Summaries are refreshed per affected `(region, type)` inside the transaction; caches invalidated after commit.
Station-scoped calls are capped at 2,000 station ids.

## 3a. Hold flags (1.1, daemon side, survive restarts)

`HoldSeedBuyOrders` stores a flag, not only a one-off zeroing: scope `0` = world (`station_ids` omitted), or one flag per
station id. The flag is stored even when no row exists yet. While a flag covers a station (world flag OR its own):

- `ReplaceSeedBuyOrders` stores the new rows **held** (`quantity 0`, stock in `held_quantity`); the response has `held: true` and `rows`
  still echoes the intended stock.
- `AdjustSeedBuyOrders` create / `new_quantity` / `delta_quantity` park the stock held (`quantity 0`, `held_quantity` = intended stock;
  result items carry `held_quantity`). Price changes still apply.
- `hold:false` with station ids removes those flags and restores their rows, **unless the world flag is still set** (then nothing
  changes for them). `hold:false` with no ids clears the world flag and every station flag and restores everything.
- A scheduled roll or decay can therefore never reopen a held station, even after a JS restart.

`GetSeedBuyHoldState {}` -> `{ "world_hold": bool, "held_stations": [station_id, ...] }`.
Response of Hold also has `world_hold` (the flag after the call).

Cost and behaviour (1.1): a Hold or release of many stations commits **100 stations per transaction** with a 20 ms pause between
slices, so the single SQLite writer is never held for the whole world (fills and rolls get in between). The flags are committed
first, so an interrupted Hold is still a hold for every new write; **calling Hold again finishes the zeroing** (P3: if
`GetSeedBuyHoldState` shows a flag at start, repeat the Hold once). Within a slice more than 1,000 touched (region,type) pairs
rewrite the touched types' region and system summaries from one grouped pass per region/system. Measured numbers are in the P1 hand-in.
Cached books and summaries are invalidated after the whole call, so for a few seconds a cached book may still show a bid the
daemon has already zeroed; a fill against it fails on the daemon and the sale saga compensates.

`seed_buy_adjustments` receipts (one per `adjustment_id`, about 300 bytes) are pruned after 7 days; `seed_buy_replacements` keeps the last 8 per station.

## 3b. `ListPhantomSeedBuyStations` (1.1) for start-up reconciliation

`ListPhantomSeedBuyStations { "after_station_id"?, "limit"? }` (default and max 10,000) ->
`[ { "station_id", "region_id", "rows", "rows_live", "rows_held", "cycle_id": "<latest Replace receipt cycle>"|null, "updated_at", "held": bool } ]`
ordered by station id; only stations that hold phantom rows are listed.

## 3c. `GetBestMarketOrders` (b23 C2) for the phantom price-follow

`GetBestMarketOrders { "region_id", "type_ids": [..], "min_depth_isk"? }` ->
`[ { "type_id", "best_bid": number|null, "best_ask": number|null } ]`, one row per distinct type, in
request order. Read-only (a read-pool connection, no write transaction). It reads `market_orders` only,
so seed and phantom rows can never count: `best_bid` is the highest open buy of source `player` or
`living_economy`, `best_ask` the lowest open sell of source `player` or `living_station`, anywhere in
the region. An order counts only when `vol_remaining x price >= min_depth_isk` (default 0). At most
256 types per call (`seed_buy:too_many_types`). One indexed lookup per type and side on
`(region_id, type_id, bid, state, price, station_id)`. An older daemon answers "unsupported"; the
phantom service then keeps its own prices (see [PHANTOM-BIDS.md](PHANTOM-BIDS.md#price-follow-b23)).

## 4. Read RPCs

`GetSeedBuyOrders { "keys": [ { "station_id", "type_id" } ] }` (max 10,000 keys) and
`ListSeedBuyOrders { "station_id"?, "region_id"?, "source"?: "phantom"|"seed", "after_station_id"?, "after_type_id"?, "limit"? }`
(keyset pages ordered by `(station_id, type_id)`, default and max 10,000, `quantity = 0` rows included).
Both return an array of rows:

```
{ "station_id", "solar_system_id", "constellation_id", "region_id", "type_id",
  "quantity", "initial_quantity", "held_quantity", "price", "price_version",
  "updated_at", "source": "phantom"|"seed", "cycle_id": "c-000123" | null }
```

Use them for start-up reconciliation, the Monitor "rows live" count and restart tests.

## 5. How phantom rows look in order books

The order book row keeps `"source": "seed"` (so the sale saga is unchanged) and gains
`"seed_source": "phantom"` on phantom buy rows only (absent on every other row). Summaries
(station/system/region best bid, volume) include phantom rows like any seed bid.

## 6. Interaction with other daemon features

- `FillOrder` on a phantom row: unchanged (decrement, `expected_price` check). A `Replace`/`Adjust` that changes
  the price between the player's quote and the fill makes that fill fail with the existing price-mismatch error;
  the saga already compensates.
- (`RemoveStarterSeed`, which once skipped phantom rows, was removed on 17 Dec 2026; nothing deletes seed rows any more.)
- Other writers of `seed_buy_orders` (offline seeders, skillbook upsert, topology/seed build): SQLite triggers drop the phantom tag
  whenever a key is deleted or inserted (this includes `INSERT OR REPLACE` and `INSERT .. ON CONFLICT DO UPDATE`). The row is the
  seeder's from then on: it carries seeder values, is not held, and `Replace` skips it as real. A plain `INSERT` that the primary key
  refuses changes nothing (tag included). A whole-table rebuild leaves no tag. At daemon start tags without a row are deleted.
  Receipts are not cleared by an offline wipe: after rebuilding a market, use a new `cycle_id`.
- Schema (additive, created at daemon start on old databases by the existing `CREATE TABLE IF NOT EXISTS` batch):
  `seed_buy_orders` itself is **unchanged**. A row is phantom exactly when the side table
  `phantom_seed_buy (station_id, type_id, cycle_id, held_quantity)` has its key. New tables
  `seed_buy_adjustments` and `seed_buy_replacements` hold the idempotency receipts. The offline seeders keep
  working (untagged rows are `source = "seed"`).
- An old daemon answers `unsupported market RPC method: ReplaceSeedBuyOrders`; the JS service must treat that
  as "feature off", log once, and place nothing.

## Installer note

The three Rust files below change, so the installer must rebuild and re-stamp the market daemon
(`make manifest` regenerates `packaging/patches/manifest.json` hashes; this branch does not touch the overlay copy, which is generated):
`externalservices/market-server/crates/market-common/src/lib.rs`, `src/rpc.rs`, `src/state.rs`.
No new files in the overlay (the new Rust module `src/state/phantom_buy.rs` is a child of `state.rs`; the installer's market build must include it, so the overlay file list needs `externalservices/market-server/src/state/phantom_buy.rs` added to `packaging/patches/modules.json` livingEconomy files). A new daemon on an old database creates the three new tables at start; no ALTER.
