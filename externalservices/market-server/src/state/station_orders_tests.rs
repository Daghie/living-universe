// b26 L5: ListStationOrders answers one station's rows exactly as the per-type
// order book (GetOrders, what the client's market window reads) answers them
// for that station: same rows, same fields, same order within a type.
use super::*;
use super::station_orders::{
    ListStationOrdersRequest, PLACED_ROWS_SQL, SEED_BUY_ROWS_SQL, SEED_SELL_ROWS_SQL,
    query_station_orders_with_connection,
};

const ISSUE_TIME: &str = "2026-06-01T00:00:00Z";
const STATION: u64 = 60_003_760;
const OTHER_STATION: u64 = 60_003_761;

// In-memory only; never open the configured market database.
fn database() -> Result<Connection> {
    let connection = Connection::open_in_memory()?;
    connection.execute_batch(SCHEMA_SQL)?;
    Ok(connection)
}

fn seed_stock(connection: &Connection, station: u64, type_id: u32, price: f64, quantity: u64) -> Result<()> {
    connection.execute(
        "INSERT INTO seed_stock (station_id, solar_system_id, constellation_id, region_id, type_id,
           price, quantity, initial_quantity, price_version, updated_at)
         VALUES (?1, 2, 4, 1, ?2, ?3, ?4, 100, 1, ?5)",
        params![station, type_id, price, quantity, ISSUE_TIME],
    )?;
    Ok(())
}

fn seed_bid(connection: &Connection, station: u64, type_id: u32, price: f64, phantom: bool) -> Result<()> {
    connection.execute(
        "INSERT INTO seed_buy_orders (station_id, solar_system_id, constellation_id, region_id, type_id,
           price, quantity, initial_quantity, updated_at)
         VALUES (?1, 2, 4, 1, ?2, ?3, 50, 50, ?4)",
        params![station, type_id, price, ISSUE_TIME],
    )?;
    if phantom {
        connection.execute(
            "INSERT INTO phantom_seed_buy (station_id, type_id, cycle_id) VALUES (?1, ?2, 'c1')",
            params![station, type_id],
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn order(
    connection: &Connection,
    order_id: u64,
    station: u64,
    type_id: u32,
    price: f64,
    bid: bool,
    source: &str,
    state: &str,
    remaining: u64,
) -> Result<()> {
    connection.execute(
        "INSERT INTO market_orders (order_id, owner_id, station_id, solar_system_id, constellation_id,
           region_id, type_id, price, vol_entered, vol_remaining, bid, range_value, min_volume,
           state, source, issued_at, updated_at)
         VALUES (?1, 90000001, ?2, 2, 4, 1, ?3, ?4, 100, ?5, ?6, 0, 1, ?7, ?8, ?9, ?9)",
        params![order_id, station, type_id, price, remaining, bid, state, source, ISSUE_TIME],
    )?;
    Ok(())
}

fn mixed_fixture(connection: &Connection) -> Result<()> {
    // Two types at the station, every source, plus rows that must never show.
    seed_stock(connection, STATION, 34, 5.5, 1_000)?;
    seed_stock(connection, STATION, 35, 12.0, 0)?; // sold out: not in the book
    seed_stock(connection, OTHER_STATION, 34, 4.0, 1_000)?;
    seed_bid(connection, STATION, 34, 4.2, true)?;
    seed_bid(connection, STATION, 35, 9.0, false)?;
    order(connection, 10, STATION, 34, 5.0, false, "player", "open", 10)?;
    order(connection, 11, STATION, 34, 6.0, false, "living_station", "open", 20)?;
    order(connection, 12, STATION, 34, 4.5, true, "player", "open", 30)?;
    order(connection, 13, STATION, 35, 13.0, false, "living_economy", "open", 40)?;
    order(connection, 14, STATION, 35, 8.0, true, "player", "open", 50)?;
    order(connection, 15, STATION, 34, 3.0, false, "player", "filled", 0)?; // closed
    order(connection, 16, STATION, 34, 3.0, false, "player", "open", 0)?; // nothing left
    order(connection, 17, OTHER_STATION, 34, 5.0, false, "player", "open", 10)?;
    Ok(())
}

fn ids(rows: &[OrderRow]) -> Vec<i64> {
    rows.iter().map(|row| row.order_id).collect()
}

#[test]
fn station_rows_match_the_type_order_book_filtered_to_that_station() -> Result<()> {
    let connection = database()?;
    mixed_fixture(&connection)?;
    let answer = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: STATION, limit: None, ..Default::default() },
    )?;
    assert!(!answer.truncated);
    assert_eq!(answer.station_id, STATION);

    for type_id in [34_u32, 35] {
        let book = query_order_book_rows_with_connection(&connection, 1, type_id)?;
        let want_sells: Vec<&OrderRow> = book.sells.iter().filter(|row| row.station_id == STATION).collect();
        let want_buys: Vec<&OrderRow> = book.buys.iter().filter(|row| row.station_id == STATION).collect();
        let got_sells: Vec<&OrderRow> = answer.sells.iter().filter(|row| row.type_id == type_id).collect();
        let got_buys: Vec<&OrderRow> = answer.buys.iter().filter(|row| row.type_id == type_id).collect();
        // Every field, not only the IDs: the client reads price, range, volumes and source.
        assert_eq!(
            serde_json::to_value(&got_sells)?,
            serde_json::to_value(&want_sells)?,
            "sell rows of type {type_id}"
        );
        assert_eq!(
            serde_json::to_value(&got_buys)?,
            serde_json::to_value(&want_buys)?,
            "buy rows of type {type_id}"
        );
    }
    assert_eq!(
        ids(&answer.sells),
        vec![10, seed_sell_order_id(STATION, 34), 11, 13],
        "types ascending, then the book's own price/time order"
    );
    assert_eq!(
        ids(&answer.buys),
        vec![12, seed_buy_order_id(STATION, 34), seed_buy_order_id(STATION, 35), 14],
    );
    let phantom = answer.buys.iter().find(|row| row.order_id == seed_buy_order_id(STATION, 34)).unwrap();
    assert_eq!(phantom.seed_source.as_deref(), Some(market_common::PHANTOM_SEED_SOURCE));
    Ok(())
}

#[test]
fn station_rows_are_capped_per_side_and_say_so() -> Result<()> {
    let connection = database()?;
    for index in 0..7_u64 {
        order(&connection, 100 + index, STATION, 40 + index as u32, 1.0, false, "player", "open", 5)?;
    }
    order(&connection, 200, STATION, 34, 1.0, true, "player", "open", 5)?;
    let answer = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: STATION, limit: Some(5), ..Default::default() },
    )?;
    assert_eq!(answer.sells.len(), 5);
    assert_eq!(answer.buys.len(), 1);
    assert!(answer.truncated);
    Ok(())
}

#[test]
fn an_empty_or_unknown_station_answers_empty_not_an_error() -> Result<()> {
    let connection = database()?;
    mixed_fixture(&connection)?;
    let answer = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: 1, limit: None, ..Default::default() },
    )?;
    assert!(answer.sells.is_empty() && answer.buys.is_empty() && !answer.truncated);
    Ok(())
}

#[test]
fn the_read_never_writes() -> Result<()> {
    // A read-only connection fails on any write, so the query passing proves it writes nothing.
    let path = std::env::temp_dir().join(format!("station-orders-{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&path);
    {
        let connection = Connection::open(&path)?;
        connection.execute_batch(SCHEMA_SQL)?;
        mixed_fixture(&connection)?;
    }
    let read_only = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let answer = query_station_orders_with_connection(
        &read_only,
        &ListStationOrdersRequest { station_id: STATION, limit: None, ..Default::default() },
    )?;
    drop(read_only);
    let _ = std::fs::remove_file(&path);
    assert_eq!(answer.sells.len(), 4);
    Ok(())
}

// b27: a big hub (Jita) has more types than one answer holds; the next page and an item search
// reach the types the first page cut off (e.g. high type IDs such as citadel cores).
#[test]
fn pages_continue_after_the_boundary_and_never_split_an_item() -> Result<()> {
    let connection = database()?;
    for index in 0..7_u64 {
        order(&connection, 100 + index, STATION, 40 + index as u32, 1.0, false, "player", "open", 5)?;
    }
    for index in 0..3_u64 {
        order(&connection, 200 + index, STATION, 41 + index as u32 * 2, 0.5, true, "player", "open", 5)?; // 41, 43, 45
    }
    let first = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: STATION, limit: Some(3), ..Default::default() },
    )?;
    assert!(first.truncated);
    assert_eq!(first.next_after_type_id, Some(42), "sells keep 40-42; buys are cut to the same boundary");
    assert!(first.sells.iter().all(|row| row.type_id <= 42));
    assert!(first.buys.iter().all(|row| row.type_id <= 42));
    let second = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: STATION, limit: Some(3), after_type_id: first.next_after_type_id, ..Default::default() },
    )?;
    assert_eq!(second.sells.iter().map(|row| row.type_id).collect::<Vec<_>>(), vec![43, 44, 45]);
    assert_eq!(second.buys.iter().map(|row| row.type_id).collect::<Vec<_>>(), vec![43, 45]);
    let mut seen: Vec<u32> = first.sells.iter().chain(second.sells.iter()).map(|row| row.type_id).collect();
    seen.dedup();
    assert_eq!(seen, vec![40, 41, 42, 43, 44, 45], "no type skipped or repeated between pages");
    Ok(())
}

#[test]
fn an_item_search_reads_only_the_named_types_even_past_the_cap() -> Result<()> {
    let connection = database()?;
    for index in 0..7_u64 {
        order(&connection, 100 + index, STATION, 40 + index as u32, 1.0, false, "player", "open", 5)?;
    }
    order(&connection, 300, STATION, 40_000, 9.0, false, "player", "open", 1)?; // a high type ID
    let found = query_station_orders_with_connection(
        &connection,
        &ListStationOrdersRequest { station_id: STATION, limit: Some(3), type_ids: vec![40_000, 46, 46, 0], ..Default::default() },
    )?;
    assert_eq!(found.sells.iter().map(|row| row.type_id).collect::<Vec<_>>(), vec![46, 40_000]);
    assert!(!found.truncated);
    Ok(())
}

// b27 review must-fix: every read keeps to the station's type_id index range, page or search, so an
// item search is a point lookup per item and not a walk of the whole station.
#[test]
fn every_station_read_is_an_index_range_on_station_and_type() -> Result<()> {
    let connection = database()?;
    for (name, sql) in [("market_orders", PLACED_ROWS_SQL), ("seed_buy_orders", SEED_BUY_ROWS_SQL),
        ("seed_stock", SEED_SELL_ROWS_SQL)] {
        let mut statement = connection.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
        // EXPLAIN QUERY PLAN still needs every '?' bound; NULLs are enough to get the plan.
        let nulls = rusqlite::params_from_iter(std::iter::repeat(rusqlite::types::Null).take(statement.parameter_count()));
        let details: Vec<String> = statement
            .query_map(nulls, |row| row.get::<_, String>(3))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let plan = details.join(" | ");
        let scan = details.iter().find(|line| line.contains(name)).cloned().unwrap_or_default();
        assert!(
            scan.contains("station_id=?") && scan.contains("type_id>?") && scan.contains("type_id<?"),
            "{name} must be read on (station_id, type_id) with both bounds, plan: {plan}"
        );
        assert!(!scan.starts_with("SCAN"), "{name} must not be scanned, plan: {plan}");
    }
    Ok(())
}
