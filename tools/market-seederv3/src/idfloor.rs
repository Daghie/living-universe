//! `id-floor`: start a NEW seed's order and event ids above every id an older market issued.
//!
//! Why (b21 market reset, owner order 07 Nov 2026): a fresh seed has no orders, so SQLite's
//! AUTOINCREMENT hands out order and event ids from 1 again. The world keeps old ids in escrow
//! records, faction bids, wallet idempotency keys (`market:terminal:<event>:<orderID>:...`) and
//! the order-event cursor; a reused id can then lose or block a refund. Raising
//! `sqlite_sequence` for both tables on the new seed, before the daemon ever runs on it, makes
//! every new id larger than any old one.
//!
//! Safety: it refuses any database that already holds an order or an order event, so it can
//! never touch a played market, and it refuses an order floor at or above
//! [`ORDER_ID_CEILING`]. Nothing but `sqlite_sequence` is written, and every other table's row
//! count is checked unchanged before the commit.

use std::path::Path;

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};

/// Sell escrow parks items at `9_200_000_000 + orderID`, and the market's escrow slot ends
/// 100,000,000 later (server/src/services/inventory/marketItemCustody.js); past it, escrow
/// locations land in the seed-fill escrow range. Order ids must stay below this.
pub const ORDER_ID_CEILING: i64 = 100_000_000;
/// Leaves 90 M new order ids of headroom under the ceiling.
pub const DEFAULT_ORDERS_MIN: i64 = 10_000_000;
/// Event ids have no slot; they only have to exceed the world's saved event cursor.
pub const DEFAULT_EVENTS_MIN: i64 = 1_000_000_000_000;

const ORDERS: &str = "market_orders";
const EVENTS: &str = "market_order_events";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloorReport {
    pub orders_before: Option<i64>,
    pub events_before: Option<i64>,
    pub orders_after: i64,
    pub events_after: i64,
    pub changed: bool,
}

pub(crate) fn table_exists(connection: &Connection, name: &str) -> Result<bool> {
    Ok(connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

pub(crate) fn sequence(connection: &Connection, name: &str) -> Result<Option<i64>> {
    Ok(connection
        .query_row(
            "SELECT MAX(seq) FROM sqlite_sequence WHERE name = ?1",
            params![name],
            |row| row.get::<_, Option<i64>>(0),
        )?)
}

/// Row count of every table except `sqlite_sequence`: the guard that nothing else changed.
fn table_counts(connection: &Connection) -> Result<Vec<(String, i64)>> {
    let mut statement = connection.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence' ORDER BY name",
    )?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    names
        .into_iter()
        .map(|name| {
            let count = connection.query_row(&format!("SELECT COUNT(*) FROM \"{name}\""), [], |row| row.get(0))?;
            Ok((name, count))
        })
        .collect()
}

pub fn apply_id_floor(
    connection: &mut Connection,
    orders_min: i64,
    events_min: i64,
    old_max_order_id: i64,
) -> Result<FloorReport> {
    if orders_min <= 0 || orders_min >= ORDER_ID_CEILING {
        bail!("--orders-min {orders_min} refused: it must be > 0 and < {ORDER_ID_CEILING} (market escrow slot)");
    }
    // Fail closed: the caller must say the old world's highest order id (from server logs),
    // and it must sit below the floor, or new ids could still repeat old ones.
    if old_max_order_id < 0 || old_max_order_id >= orders_min {
        bail!("--old-max-order-id {old_max_order_id} refused: it must be >= 0 and below --orders-min {orders_min}");
    }
    if events_min <= 0 {
        bail!("--events-min {events_min} refused: it must be > 0");
    }
    for table in [ORDERS, EVENTS, "sqlite_sequence"] {
        if !table_exists(connection, table)? {
            bail!("refused: table {table} is missing; this is not a market seed database");
        }
    }
    for table in [ORDERS, EVENTS] {
        let has_rows: bool = connection.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table})"), [], |row| row.get(0))?;
        if has_rows {
            bail!("refused: {table} has rows; id-floor only runs on a fresh seed, never on a played market");
        }
    }
    let orders_before = sequence(connection, ORDERS)?;
    let events_before = sequence(connection, EVENTS)?;
    let orders_after = orders_before.unwrap_or(0).max(orders_min);
    let events_after = events_before.unwrap_or(0).max(events_min);
    if orders_after >= ORDER_ID_CEILING {
        bail!("refused: {ORDERS} sequence {orders_after} is already at or above {ORDER_ID_CEILING}");
    }
    let changed = Some(orders_after) != orders_before || Some(events_after) != events_before;
    if changed {
        // Nothing is written unless something changes, so a second run leaves the file as it is.
        let counts_before = table_counts(connection)?;
        let transaction = connection.transaction()?;
        for (table, value, before) in [(ORDERS, orders_after, orders_before), (EVENTS, events_after, events_before)] {
            if before.is_none() {
                transaction.execute("INSERT INTO sqlite_sequence(name, seq) VALUES (?1, ?2)", params![table, value])?;
            } else if before != Some(value) {
                transaction.execute("UPDATE sqlite_sequence SET seq = ?2 WHERE name = ?1", params![table, value])?;
            }
        }
        if table_counts(&transaction)? != counts_before {
            bail!("refused: a table other than sqlite_sequence changed; rolled back");
        }
        transaction.commit()?;
    }
    Ok(FloorReport { orders_before, events_before, orders_after, events_after, changed })
}

pub fn run_id_floor(database: &Path, orders_min: i64, events_min: i64, old_max_order_id: i64) -> Result<()> {
    if !database.is_file() {
        bail!("database {} does not exist", database.display());
    }
    let mut connection =
        market_common::store_fence::open_writer(database).with_context(|| format!("opening {}", database.display()))?;
    let report = apply_id_floor(&mut connection, orders_min, events_min, old_max_order_id)?;
    let show = |value: Option<i64>| value.map_or_else(|| "none".to_string(), |v| v.to_string());
    println!("[id-floor] database {}", database.display());
    println!("[id-floor] {ORDERS}: sequence {} -> {} (next order id {})", show(report.orders_before), report.orders_after, report.orders_after + 1);
    println!("[id-floor] {EVENTS}: sequence {} -> {} (next event id {})", show(report.events_before), report.events_after, report.events_after + 1);
    println!("[id-floor] {}", if report.changed { "written; every other table's row count unchanged" } else { "already at the floor; nothing written" });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A plausible old-world maximum, well under the floor.
    const OLD_MAX: i64 = 250_000;

    fn temp_db(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("idfloor-{label}-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(market_common::SCHEMA_SQL).unwrap();
        // A seed is not empty: it carries seed stock, which the floor must leave alone.
        connection
            .execute("INSERT INTO seed_stock VALUES (60000001, 30000001, 20000001, 10000001, 34, 5.0, 100, 100, 1, 't')", [])
            .unwrap();
        path
    }

    fn insert_order(connection: &Connection) -> i64 {
        connection
            .execute(
                "INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id, type_id, price, vol_entered, vol_remaining, min_volume, bid, range_value, duration_days, escrow, state, source, issued_at, updated_at)
                 VALUES (1, 60000001, 30000001, 20000001, 10000001, 34, 5.0, 1, 1, 1, 0, 0, 90, 0, 'open', 'player', 't', 't')",
                [],
            )
            .unwrap();
        connection.last_insert_rowid()
    }

    fn insert_event(connection: &Connection) {
        connection
            .execute(
                "INSERT INTO market_order_events (event_type, order_id, owner_id, state, source, price, vol_remaining, type_id, range_value, vol_entered, bid, issued_at, station_id, region_id, solar_system_id, constellation_id, occurred_at)
                 VALUES ('placed', 1, 1, 'open', 'player', 5.0, 1, 34, 0, 1, 0, 't', 60000001, 10000001, 30000001, 20000001, 't')",
                [],
            )
            .unwrap();
    }

    #[test]
    fn fresh_seed_gets_both_floors_and_the_next_ids_start_above_them() {
        let path = temp_db("fresh");
        let mut connection = Connection::open(&path).unwrap();
        let report = apply_id_floor(&mut connection, DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap();
        assert!(report.changed);
        assert_eq!((report.orders_after, report.events_after), (DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN));
        assert_eq!(insert_order(&connection), DEFAULT_ORDERS_MIN + 1);
        insert_event(&connection);
        assert_eq!(connection.last_insert_rowid(), DEFAULT_EVENTS_MIN + 1);
        let seed: i64 = connection.query_row("SELECT COUNT(*) FROM seed_stock", [], |row| row.get(0)).unwrap();
        assert_eq!(seed, 1, "seed stock untouched");
        drop(connection);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_second_run_writes_nothing_and_leaves_the_file_byte_identical() {
        let path = temp_db("again");
        apply_id_floor(&mut Connection::open(&path).unwrap(), DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap();
        let before = std::fs::read(&path).unwrap();
        let report = apply_id_floor(&mut Connection::open(&path).unwrap(), DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap();
        assert!(!report.changed);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_market_with_orders_is_refused_and_left_byte_identical() {
        let path = temp_db("played");
        insert_order(&Connection::open(&path).unwrap());
        let before = std::fs::read(&path).unwrap();
        let error = apply_id_floor(&mut Connection::open(&path).unwrap(), DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap_err();
        assert!(error.to_string().contains("market_orders has rows"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_market_with_only_events_is_refused_too() {
        let path = temp_db("events");
        insert_event(&Connection::open(&path).unwrap());
        let before = std::fs::read(&path).unwrap();
        let error = apply_id_floor(&mut Connection::open(&path).unwrap(), DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap_err();
        assert!(error.to_string().contains("market_order_events has rows"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn an_old_max_order_id_at_or_above_the_floor_is_refused() {
        let path = temp_db("oldmax");
        let before = std::fs::read(&path).unwrap();
        for old_max in [DEFAULT_ORDERS_MIN, DEFAULT_ORDERS_MIN + 1, -1] {
            let error = apply_id_floor(&mut Connection::open(&path).unwrap(), DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, old_max).unwrap_err();
            assert!(error.to_string().contains("--old-max-order-id"), "{error}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn the_next_sell_escrow_location_stays_inside_the_market_slot() {
        // marketItemCustody.js: location = 9_200_000_000 + orderID; the market slot ends 1e8 later.
        const MARKET_ESCROW_LOCATION_BASE: i64 = 9_200_000_000;
        let next = MARKET_ESCROW_LOCATION_BASE + DEFAULT_ORDERS_MIN + 1;
        assert!(next < MARKET_ESCROW_LOCATION_BASE + ORDER_ID_CEILING);
        assert_eq!(ORDER_ID_CEILING, 100_000_000, "the slot width the server uses");
        assert!(ORDER_ID_CEILING - DEFAULT_ORDERS_MIN >= 50_000_000, "headroom for new orders");
    }

    #[test]
    fn an_order_floor_at_the_escrow_ceiling_is_refused() {
        let path = temp_db("ceiling");
        let before = std::fs::read(&path).unwrap();
        for orders_min in [ORDER_ID_CEILING, 1_000_000_000_000] {
            let error = apply_id_floor(&mut Connection::open(&path).unwrap(), orders_min, DEFAULT_EVENTS_MIN, OLD_MAX).unwrap_err();
            assert!(error.to_string().contains("market escrow slot"), "{error}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let _ = std::fs::remove_file(&path);
    }
}
