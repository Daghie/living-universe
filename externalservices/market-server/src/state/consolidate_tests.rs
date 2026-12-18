// LU one-station-per-system: ConsolidateStations rows. In-memory databases only; never the configured market.
use super::consolidate::{ConsolidateStationsRequest, StationMove, consolidate_with_connection};
use super::*;
use market_common::STARTER_SEED_REMOVAL_KEY;

const T: &str = "2026-06-01T00:00:00Z";
const MAIN: u64 = 60_000_001;
const SIDE_A: u64 = 60_000_002;
const SIDE_B: u64 = 60_000_003;
const OTHER_SYSTEM: u64 = 60_000_009;

fn database() -> Result<Connection> {
    let connection = Connection::open_in_memory()?;
    connection.execute_batch(SCHEMA_SQL)?;
    // LU's own Standard Market carries this marker row; without it the move refuses to touch the seed.
    connection.execute(
        "INSERT INTO manifest (key, value) VALUES (?1, ?2)",
        params![STARTER_SEED_REMOVAL_KEY, market_common::STARTER_SEED_REMOVAL_MARKER],
    )?;
    for (station, system) in [(MAIN, 2), (SIDE_A, 2), (SIDE_B, 2), (OTHER_SYSTEM, 3)] {
        connection.execute(
            "INSERT INTO stations (station_id, solar_system_id, constellation_id, region_id, station_name, security)
             VALUES (?1, ?2, 4, 1, 'S', 0.9)",
            params![station, system],
        )?;
    }
    Ok(connection)
}

fn stock(c: &Connection, station: u64, type_id: u32, price: f64, quantity: i64, initial: i64) -> Result<()> {
    c.execute(
        "INSERT INTO seed_stock (station_id, solar_system_id, constellation_id, region_id, type_id, price,
           quantity, initial_quantity, price_version, updated_at)
         VALUES (?1, 2, 4, 1, ?2, ?3, ?4, ?5, 1, ?6)",
        params![station, type_id, price, quantity, initial, T],
    )?;
    Ok(())
}

fn bid(c: &Connection, station: u64, type_id: u32, price: f64, quantity: i64, phantom: bool) -> Result<()> {
    c.execute(
        "INSERT INTO seed_buy_orders (station_id, solar_system_id, constellation_id, region_id, type_id, price,
           quantity, initial_quantity, updated_at)
         VALUES (?1, 2, 4, 1, ?2, ?3, ?4, ?4, ?5)",
        params![station, type_id, price, quantity, T],
    )?;
    if phantom {
        c.execute(
            "INSERT INTO phantom_seed_buy (station_id, type_id, cycle_id) VALUES (?1, ?2, 'c1')",
            params![station, type_id],
        )?;
    }
    Ok(())
}

fn placed(c: &Connection, station: u64, type_id: u32, bid: bool, source: &str) -> Result<()> {
    c.execute(
        "INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id, type_id,
           price, vol_entered, vol_remaining, bid, range_value, min_volume, state, source, issued_at, updated_at)
         VALUES (90000001, ?1, 2, 4, 1, ?2, 10.0, 5, 5, ?3, 0, 1, 'open', ?4, ?5, ?5)",
        params![station, type_id, bid, source, T],
    )?;
    Ok(())
}

fn request(dry_run: bool) -> ConsolidateStationsRequest {
    ConsolidateStationsRequest {
        moves: vec![
            StationMove { from_station_id: SIDE_A, to_station_id: MAIN },
            StationMove { from_station_id: SIDE_B, to_station_id: MAIN },
        ],
        dry_run,
    }
}

fn count(c: &Connection, sql: &str) -> Result<i64> {
    Ok(c.query_row(sql, [], |row| row.get(0))?)
}

#[test]
fn seed_stock_merges_and_rekeys_onto_the_main_station() -> Result<()> {
    let mut c = database()?;
    stock(&c, MAIN, 34, 6.0, 100, 100)?; // merged with SIDE_A's and SIDE_B's
    stock(&c, SIDE_A, 34, 5.0, 40, 50)?;
    stock(&c, SIDE_B, 34, 7.0, 10, 10)?;
    stock(&c, SIDE_B, 35, 9.0, 7, 7)?; // main has none: re-keyed
    let response = consolidate_with_connection(&mut c, &request(false))?;
    assert_eq!(response.seed_stock_merged, 2);
    assert_eq!(response.seed_stock_rekeyed, 1);
    let merged: (f64, i64, i64) = c.query_row(
        "SELECT price, quantity, initial_quantity FROM seed_stock WHERE station_id = ?1 AND type_id = 34",
        params![MAIN],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    assert_eq!(merged, (5.0, 150, 160), "price = lower ask, quantities add up");
    let moved: i64 = c.query_row(
        "SELECT quantity FROM seed_stock WHERE station_id = ?1 AND type_id = 35",
        params![MAIN],
        |row| row.get(0),
    )?;
    assert_eq!(moved, 7);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id != 60000001")?, 0);
    Ok(())
}

#[test]
fn phantom_rows_are_cleared_and_plain_bids_merge() -> Result<()> {
    let mut c = database()?;
    bid(&c, SIDE_A, 34, 4.0, 30, true)?; // phantom: cleared, tag gone
    bid(&c, SIDE_A, 35, 3.0, 20, false)?; // plain: merges into MAIN's
    bid(&c, MAIN, 35, 3.5, 10, false)?;
    bid(&c, SIDE_B, 36, 2.0, 5, false)?; // plain: re-keyed
    let response = consolidate_with_connection(&mut c, &request(false))?;
    assert_eq!(response.phantom_cleared, 1);
    assert_eq!(response.seed_buy_merged, 1);
    assert_eq!(response.seed_buy_rekeyed, 1);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM phantom_seed_buy")?, 0);
    let merged: (f64, i64) = c.query_row(
        "SELECT price, quantity FROM seed_buy_orders WHERE station_id = ?1 AND type_id = 35",
        params![MAIN],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(merged, (3.5, 30), "price = higher bid, quantities add up");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_buy_orders WHERE station_id != 60000001")?, 0);
    Ok(())
}

#[test]
fn player_and_faction_orders_are_never_written() -> Result<()> {
    let mut c = database()?;
    placed(&c, SIDE_A, 34, true, "player")?;
    placed(&c, SIDE_A, 34, false, "living_station")?;
    placed(&c, SIDE_B, 35, true, "living_economy")?;
    stock(&c, SIDE_A, 34, 5.0, 1, 1)?;
    let response = consolidate_with_connection(&mut c, &request(false))?;
    assert_eq!(response.faction_orders_off_main, 2);
    assert_eq!(response.faction_asks_off_main, 1, "only the living_station ask is counted as an ask");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM market_orders WHERE station_id = 60000002")?, 2);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM market_orders WHERE station_id = 60000003")?, 1);
    assert_eq!(
        count(&c, "SELECT COUNT(*) FROM market_orders WHERE source = 'player' AND station_id = 60000002")?,
        1
    );
    Ok(())
}

#[test]
fn second_run_moves_nothing_and_dry_run_writes_nothing() -> Result<()> {
    let mut c = database()?;
    stock(&c, SIDE_A, 34, 5.0, 40, 50)?;
    bid(&c, SIDE_B, 35, 2.0, 5, true)?;
    let dry = consolidate_with_connection(&mut c, &request(true))?;
    assert_eq!(dry.moved, 2);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id = 60000002")?, 1, "dry run wrote");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM manifest WHERE key = 'one_station_move'")?, 0);
    let first = consolidate_with_connection(&mut c, &request(false))?;
    assert_eq!(first.moved, 2);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM manifest WHERE key = 'one_station_move'")?, 1);
    let second = consolidate_with_connection(&mut c, &request(false))?;
    assert_eq!(second.moved, 0, "second run must move nothing");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id = 60000001")?, 1);
    Ok(())
}

#[test]
fn a_move_across_systems_is_refused() -> Result<()> {
    let mut c = database()?;
    stock(&c, OTHER_SYSTEM, 34, 5.0, 40, 50)?;
    let response = consolidate_with_connection(
        &mut c,
        &ConsolidateStationsRequest {
            moves: vec![
                StationMove { from_station_id: OTHER_SYSTEM, to_station_id: MAIN },
                StationMove { from_station_id: SIDE_A, to_station_id: 99 },
            ],
            dry_run: false,
        },
    )?;
    assert_eq!(response.refused_moves, 2);
    assert_eq!(response.moved, 0);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id = 60000009")?, 1);
    Ok(())
}

// F1 (R26): a player fill that arrives AFTER the move finds no seed row at the old station. fill_order_in_db and the
// move are both IMMEDIATE write transactions, so they serialize; the late fill is refused before any write.
#[test]
fn a_fill_after_the_move_is_refused_and_writes_nothing() -> Result<()> {
    let path = std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/consolidate-fill-test.sqlite"));
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    let outcome = (|| -> Result<()> {
        let mut c = load_connection(&path)?;
        c.execute_batch(SCHEMA_SQL)?;
        // The runtime creates this table beside the schema (ensure_runtime_schema); fill_order_in_db needs it.
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS market_fill_receipts (
               idempotency_key TEXT PRIMARY KEY, order_id INTEGER NOT NULL, fill_quantity INTEGER NOT NULL,
               response_json TEXT NOT NULL, created_at TEXT NOT NULL);",
        )?;
        // An identified LU seed (the marker row), as in database(); a foreign seed would not be moved at all.
        c.execute(
            "INSERT INTO manifest (key, value) VALUES (?1, ?2)",
            params![STARTER_SEED_REMOVAL_KEY, market_common::STARTER_SEED_REMOVAL_MARKER],
        )?;
        for (station, system) in [(MAIN, 2), (SIDE_A, 2)] {
            c.execute(
                "INSERT INTO stations (station_id, solar_system_id, constellation_id, region_id, station_name, security)
                 VALUES (?1, ?2, 4, 1, 'S', 0.9)",
                params![station, system],
            )?;
        }
        stock(&c, SIDE_A, 34, 5.0, 40, 50)?;
        let request = ConsolidateStationsRequest {
            moves: vec![StationMove { from_station_id: SIDE_A, to_station_id: MAIN }],
            dry_run: false,
        };
        assert_eq!(consolidate_with_connection(&mut c, &request)?.moved, 1);
        let late = fill_order_in_db(
            &path,
            FillOrderRequest {
                order_id: seed_sell_order_id(SIDE_A, 34),
                fill_quantity: 1,
                idempotency_key: Some("late".to_string()),
                expected_price: None,
                keep_remaining: None,
            },
        );
        let message = format!("{:#}", late.expect_err("a fill at the vanished row must be refused"));
        assert!(message.contains("not found"), "refusal text: {message}");
        let left: i64 = c.query_row(
            "SELECT quantity FROM seed_stock WHERE station_id = ?1 AND type_id = 34",
            params![MAIN],
            |row| row.get(0),
        )?;
        assert_eq!(left, 40, "the refused fill moved nothing");
        Ok(())
    })();
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    outcome
}

#[test]
fn a_foreign_seed_is_never_moved_even_with_outer_station_rows() -> Result<()> {
    // No marker, another source, another status, junk: all foreign. Rows must stay byte-for-byte.
    for value in [None, Some(r#"{"revision":1,"status":"removed","source":"someone-else"}"#),
                  Some(r#"{"revision":1,"status":"pending","source":"lu-standard-market"}"#), Some("not json")] {
        let mut c = database()?;
        c.execute("DELETE FROM manifest WHERE key = ?1", params![STARTER_SEED_REMOVAL_KEY])?;
        if let Some(v) = value {
            c.execute("INSERT INTO manifest (key, value) VALUES (?1, ?2)", params![STARTER_SEED_REMOVAL_KEY, v])?;
        }
        stock(&c, SIDE_A, 34, 5.0, 10, 10)?;
        stock(&c, MAIN, 34, 6.0, 4, 4)?;
        bid(&c, SIDE_B, 35, 2.0, 7, false)?;
        for _ in 0..2 {
            let response = consolidate_with_connection(&mut c, &request(false))?;
            assert!(response.foreign_seed, "{value:?}");
            assert_eq!(response.moved, 0);
        }
        assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id IN (60000002)")?, 1, "{value:?}");
        assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_buy_orders WHERE station_id = 60000003")?, 1, "{value:?}");
        assert_eq!(count(&c, "SELECT quantity FROM seed_stock WHERE station_id = 60000001")?, 4, "{value:?}");
    }
    Ok(())
}

#[test]
fn lu_own_seed_still_merges_as_before() -> Result<()> {
    let mut c = database()?;
    stock(&c, SIDE_A, 34, 5.0, 10, 10)?;
    stock(&c, MAIN, 34, 6.0, 4, 4)?;
    let response = consolidate_with_connection(&mut c, &request(false))?;
    assert!(!response.foreign_seed);
    assert!(response.moved >= 1);
    assert_eq!(count(&c, "SELECT quantity FROM seed_stock WHERE station_id = 60000001 AND type_id = 34")?, 14);
    Ok(())
}

#[test]
fn a_market_with_an_lu_move_receipt_and_no_marker_stays_lu_managed() -> Result<()> {
    // The owner's played market has no strip-orders marker but carries the receipt of LU's earlier move.
    let mut c = database()?;
    c.execute("DELETE FROM manifest WHERE key = ?1", params![STARTER_SEED_REMOVAL_KEY])?;
    c.execute("INSERT INTO manifest (key, value) VALUES ('one_station_move', '{}')", [])?;
    stock(&c, SIDE_A, 34, 5.0, 10, 10)?;
    let response = consolidate_with_connection(&mut c, &request(false))?;
    assert!(!response.foreign_seed);
    assert!(response.moved >= 1);
    Ok(())
}

#[test]
fn an_empty_dry_run_only_identifies_the_seed_and_writes_nothing() -> Result<()> {
    let mut c = database()?;
    stock(&c, SIDE_A, 34, 5.0, 10, 10)?;
    let ask = ConsolidateStationsRequest { moves: vec![], dry_run: true };
    let own = consolidate_with_connection(&mut c, &ask)?;
    assert!(!own.foreign_seed);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM seed_stock WHERE station_id = 60000002")?, 1);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM manifest WHERE key = 'one_station_move'")?, 0);
    c.execute("DELETE FROM manifest WHERE key = ?1", params![STARTER_SEED_REMOVAL_KEY])?;
    assert!(consolidate_with_connection(&mut c, &ask)?.foreign_seed);
    Ok(())
}
