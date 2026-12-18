// #531 M3: GetTypeRegionSummaries answers, per region, the best sell and best buy the client's own
// order book for that region has (seed stock and placed orders alike).
use super::*;
use super::type_regions::{normalize_region_ids, type_row_in_region, MAXIMUM_TYPE_REGIONS};

const ISSUE: &str = "2026-06-01T00:00:00Z";

fn database() -> Result<Connection> {
    let connection = Connection::open_in_memory()?;
    connection.execute_batch(SCHEMA_SQL)?;
    Ok(connection)
}

fn seed_sell(connection: &Connection, station: u64, region: u32, type_id: u32, price: f64, quantity: u64) -> Result<()> {
    connection.execute(
        "INSERT INTO seed_stock (station_id, solar_system_id, constellation_id, region_id, type_id,
           price, quantity, initial_quantity, price_version, updated_at)
         VALUES (?1, 2, 4, ?2, ?3, ?4, ?5, ?5, 1, ?6)",
        params![station, region, type_id, price, quantity, ISSUE],
    )?;
    Ok(())
}

fn placed(connection: &Connection, order_id: u64, station: u64, region: u32, type_id: u32, price: f64, bid: bool) -> Result<()> {
    connection.execute(
        "INSERT INTO market_orders (order_id, owner_id, station_id, solar_system_id, constellation_id,
           region_id, type_id, price, vol_entered, vol_remaining, bid, range_value, min_volume,
           state, source, issued_at, updated_at)
         VALUES (?1, 90000001, ?2, 2, 4, ?3, ?4, ?5, 10, 10, ?6, 0, 1, 'open', 'player', ?7, ?7)",
        params![order_id, station, region, type_id, price, bid, ISSUE],
    )?;
    Ok(())
}

#[test]
fn each_region_row_matches_that_regions_order_book() -> Result<()> {
    let connection = database()?;
    seed_sell(&connection, 60_000_001, 1, 34, 5.0, 100)?;
    placed(&connection, 10, 60_000_002, 1, 34, 4.5, false)?; // cheaper than the shop
    placed(&connection, 11, 60_000_001, 1, 34, 4.0, true)?;
    seed_sell(&connection, 60_000_003, 2, 34, 6.0, 50)?;
    placed(&connection, 12, 60_000_004, 3, 35, 9.0, false)?; // region 3 has no Tritanium
    for region in [1, 2, 3] {
        rebuild_single_region_summary(&connection, region)?;
    }
    for region in [1_u32, 2] {
        let rows = query_region_summary_rows_with_connection(&connection, region)?;
        let row = type_row_in_region(region, &rows, 34).expect("the region has Tritanium");
        let book = query_order_book_rows_with_connection(&connection, region, 34)?;
        assert_eq!(row.best_ask_price, book.sells.first().map(|order| order.price), "region {region} best sell");
        assert_eq!(row.best_bid_price, book.buys.first().map(|order| order.price), "region {region} best buy");
        assert_eq!(row.total_ask_quantity, book.sells.iter().map(|order| order.vol_remaining).sum::<u64>());
    }
    let rows = query_region_summary_rows_with_connection(&connection, 3)?;
    assert!(type_row_in_region(3, &rows, 34).is_none(), "a region without the item is left out");
    Ok(())
}

#[test]
fn region_ids_are_deduplicated_and_capped() {
    let (ids, truncated) = normalize_region_ids(&[3, 0, 3, 1]);
    assert_eq!(ids, vec![3, 1]);
    assert!(!truncated);
    let many: Vec<u32> = (1..=(MAXIMUM_TYPE_REGIONS as u32 + 5)).collect();
    let (ids, truncated) = normalize_region_ids(&many);
    assert_eq!(ids.len(), MAXIMUM_TYPE_REGIONS);
    assert!(truncated);
}
