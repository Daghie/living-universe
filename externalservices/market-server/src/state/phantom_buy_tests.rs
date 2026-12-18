// Phantom seed buy orders (plan 20261107 section 0.9 row 1 / 0.10 item 1).
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use market_common::{
    AdjustSeedBuyOrderRequest, AdjustSeedBuyOrdersRequest, GetSeedBuyOrdersRequest,
    HoldSeedBuyOrdersRequest, ListSeedBuyOrdersRequest, ReplaceSeedBuyOrdersRequest,
    SeedBuyRowInput, SeedStockKey,
};

use super::phantom_buy::*;
use super::*;

const A: u64 = 60_003_760; // system S1, region R1
const B: u64 = 60_000_682; // system S2, region R1
const C: u64 = 60_000_003; // system S3, region R2
const S1: u32 = 30_000_142;
const S2: u32 = 30_000_145;
const S3: u32 = 30_000_003;
const R1: u32 = 1;
const R2: u32 = 2;
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
        }
    }
}

fn fixture() -> Result<Fixture> {
    let unique = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "phantom-buy-{}-{unique}-{sequence}.sqlite",
        std::process::id()
    ));
    let db = load_connection(&path)?;
    db.execute_batch(SCHEMA_SQL)?;
    let manifest = serde_json::json!({
        "schema_version": 1, "generated_at": now_rfc3339(), "static_data_dir": "fixture",
        "database_path": path.to_string_lossy(), "selection_mode": "systems",
        "selection_label": "phantom_fixture", "selected_solar_system_ids": [S1, S2, S3],
        "region_count": 2, "solar_system_count": 3, "station_count": 3, "market_type_count": 5,
        "seed_row_count": 2, "default_quantity_per_station_type": 100,
        "seed_buy_orders_enabled": true, "history_days_seeded": 30, "seed_markup_percent": 8.0,
        "station_jitter_percent": 1.5, "region_jitter_percent": 2.0
    });
    db.execute(
        "INSERT INTO manifest VALUES (?1, ?2)",
        params![MANIFEST_KEY, manifest.to_string()],
    )?;
    db.execute_batch(
        "INSERT INTO regions VALUES (1, 'Forge'), (2, 'Other');
         INSERT INTO market_types VALUES
           (34, 1, 1, 1, 'Tritanium', 'Mineral', 5, 1, 1, 1),
           (35, 1, 1, 1, 'Pyerite', 'Mineral', 10, 1, 1, 1),
           (36, 1, 1, 1, 'Mexallon', 'Mineral', 50, 1, 1, 1),
           (37, 1, 1, 1, 'Isogen', 'Mineral', 80, 1, 1, 1),
           (38, 1, 1, 1, 'Nocxium', 'Mineral', 700, 1, 1, 1);
         CREATE TABLE market_fill_receipts (
           idempotency_key TEXT PRIMARY KEY, order_id INTEGER NOT NULL,
           fill_quantity INTEGER NOT NULL, response_json TEXT NOT NULL,
           created_at TEXT NOT NULL
         );",
    )?;
    for (station, system, region) in [(A, S1, R1), (B, S2, R1), (C, S3, R2)] {
        db.execute(
            "INSERT INTO solar_systems VALUES (?1, ?2, 20, 'System', 0.9)",
            params![system, region],
        )?;
        db.execute(
            "INSERT INTO stations VALUES (?1, ?2, 20, ?3, 'Station', 0.9)",
            params![station, system, region],
        )?;
    }
    // Real seeder rows: a sell for 34 at A, a real buy for 36 at A.
    db.execute(
        "INSERT INTO seed_stock VALUES (?1, ?2, 20, ?3, 34, 5, 100, 100, 1, ?4)",
        params![A, S1, R1, now_rfc3339()],
    )?;
    db.execute(
        "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 36, 4, 3, 3, 1, ?4)",
        params![A, S1, R1, now_rfc3339()],
    )?;
    rebuild_single_region_summary(&db, R1)?;
    rebuild_single_region_summary(&db, R2)?;
    Ok(Fixture(path))
}

fn row(type_id: u32, price: f64, quantity: u64) -> SeedBuyRowInput {
    SeedBuyRowInput {
        type_id,
        price,
        quantity,
    }
}

fn replace(
    f: &Fixture,
    station: u64,
    cycle: &str,
    rows: Vec<SeedBuyRowInput>,
) -> Result<market_common::ReplaceSeedBuyOrdersResponse> {
    replace_seed_buy_orders_in_db(
        &f.0,
        ReplaceSeedBuyOrdersRequest {
            station_id: station,
            cycle_id: cycle.to_string(),
            rows,
            reason: Some("test".to_string()),
        },
    )
    .map(|(response, _)| response)
}

fn adj(station: u64, type_id: u32) -> AdjustSeedBuyOrderRequest {
    AdjustSeedBuyOrderRequest {
        station_id: station,
        type_id,
        delta_quantity: None,
        new_quantity: None,
        new_price: None,
        reason: None,
        adjustment_id: None,
        cycle_id: None,
        allow_create: false,
        create_only: false,
    }
}

fn adjust(
    f: &Fixture,
    items: Vec<AdjustSeedBuyOrderRequest>,
) -> Result<Vec<market_common::AdjustSeedBuyOrderResponse>> {
    adjust_seed_buy_orders_in_db(&f.0, AdjustSeedBuyOrdersRequest { adjustments: items })
        .map(|(responses, _)| responses)
}

fn list(f: &Fixture, station: u64) -> Result<Vec<market_common::SeedBuyOrderRow>> {
    list_seed_buy_orders_in_db(
        &f.0,
        ListSeedBuyOrdersRequest {
            station_id: Some(station),
            ..Default::default()
        },
    )
}

fn quantity_price(f: &Fixture, station: u64, type_id: u32) -> Result<Option<(u64, f64)>> {
    Ok(load_connection(&f.0)?
        .query_row(
            "SELECT quantity, price FROM seed_buy_orders WHERE station_id=?1 AND type_id=?2",
            params![station, type_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn count(f: &Fixture, sql: &str) -> Result<u64> {
    Ok(load_connection(&f.0)?.query_row(sql, [], |r| r.get(0))?)
}

fn error_code(error: &anyhow::Error) -> String {
    let message = error.to_string();
    let rest = message
        .strip_prefix("seed_buy:")
        .unwrap_or_else(|| panic!("error lacks the seed_buy: prefix: {message}"));
    rest.split(':').next().unwrap_or("").to_string()
}

fn region_bid(f: &Fixture, region: u32, type_id: u32) -> Result<Option<(f64, u64, Option<u64>)>> {
    Ok(load_connection(&f.0)?
        .query_row(
            "SELECT best_bid_price, total_bid_quantity, best_bid_station_id
             FROM region_summaries WHERE region_id=?1 AND type_id=?2",
            params![region, type_id],
            |r| {
                Ok((
                    r.get::<_, Option<f64>>(0)?,
                    r.get::<_, u64>(1)?,
                    r.get::<_, Option<u64>>(2)?,
                ))
            },
        )
        .optional()?
        .and_then(|(price, qty, station)| price.map(|p| (p, qty, station))))
}

fn system_bid(f: &Fixture, system: u32, type_id: u32) -> Result<Option<(f64, u64)>> {
    Ok(load_connection(&f.0)?
        .query_row(
            "SELECT best_bid_price, total_bid_quantity
             FROM system_seed_summaries WHERE solar_system_id=?1 AND type_id=?2",
            params![system, type_id],
            |r| Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, u64>(1)?)),
        )
        .optional()?
        .and_then(|(price, qty)| price.map(|p| (p, qty))))
}

fn buy_order_id(station: u64, type_id: u32) -> i64 {
    seed_buy_order_id(station, type_id)
}

// ---------------------------------------------------------------- Replace

#[test]
fn replace_creates_tagged_rows_with_summaries_and_book_tag() -> Result<()> {
    let f = fixture()?;
    let response = replace(&f, A, "c1", vec![row(34, 2.5, 1000), row(35, 3.0, 50)])?;
    assert_eq!(response.status, "replaced");
    assert_eq!((response.removed, response.inserted), (0, 2));
    assert_eq!((response.region_id, response.solar_system_id), (R1, S1));
    assert!(response.skipped_real_seed.is_empty());
    assert_eq!(response.rows.len(), 2);
    let rows = list(&f, A)?;
    let phantom: Vec<_> = rows.iter().filter(|r| r.source == "phantom").collect();
    assert_eq!(phantom.len(), 2);
    assert!(phantom.iter().all(|r| r.cycle_id.as_deref() == Some("c1")));
    assert!(
        rows.iter()
            .any(|r| r.type_id == 36 && r.source == "seed" && r.cycle_id.is_none()),
        "the real seed row is listed as seed"
    );
    let stored = phantom.iter().find(|r| r.type_id == 34).unwrap();
    assert_eq!(
        (
            stored.quantity,
            stored.initial_quantity,
            stored.held_quantity
        ),
        (1000, 1000, 0)
    );
    assert_eq!(stored.price, 2.5);
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.5, 1000, Some(A))));
    assert_eq!(system_bid(&f, S1, 34)?, Some((2.5, 1000)));
    let book = query_order_book_rows_with_connection(&load_connection(&f.0)?, R1, 34)?;
    assert_eq!(book.buys.len(), 1);
    assert_eq!(book.buys[0].order_id, buy_order_id(A, 34));
    assert_eq!(
        book.buys[0].source, "seed",
        "the sale saga keys on source=seed"
    );
    assert_eq!(book.buys[0].seed_source.as_deref(), Some("phantom"));
    let real = query_order_book_rows_with_connection(&load_connection(&f.0)?, R1, 36)?;
    assert_eq!(
        real.buys[0].seed_source, None,
        "real seed rows carry no tag"
    );
    Ok(())
}

#[test]
fn replace_swaps_one_station_only_and_never_touches_real_rows() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10), row(35, 3.0, 20)])?;
    replace(&f, B, "c1", vec![row(34, 2.1, 77)])?;
    let response = replace(
        &f,
        A,
        "c2",
        vec![row(35, 3.5, 25), row(37, 9.0, 5), row(36, 1.0, 9)],
    )?;
    assert_eq!((response.removed, response.inserted), (2, 2));
    assert_eq!(response.skipped_real_seed, vec![36]);
    assert_eq!(quantity_price(&f, A, 34)?, None, "old phantom row gone");
    assert_eq!(
        quantity_price(&f, A, 35)?,
        Some((25, 3.5)),
        "re-listed row takes the new values"
    );
    assert_eq!(quantity_price(&f, A, 37)?, Some((5, 9.0)));
    assert_eq!(
        quantity_price(&f, A, 36)?,
        Some((3, 4.0)),
        "real seed bid untouched"
    );
    assert_eq!(
        quantity_price(&f, B, 34)?,
        Some((77, 2.1)),
        "other station untouched"
    );
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM phantom_seed_buy WHERE station_id=60003760"
        )?,
        2
    );
    // summaries follow: 34 is only bid at B now, 36 stays the real bid.
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.1, 77, Some(B))));
    assert_eq!(system_bid(&f, S1, 34)?, None);
    assert_eq!(system_bid(&f, S2, 34)?, Some((2.1, 77)));
    assert_eq!(region_bid(&f, R1, 36)?, Some((4.0, 3, Some(A))));
    Ok(())
}

#[test]
fn replace_with_no_rows_clears_only_phantom_rows_of_the_station() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let response = replace(&f, A, "c2", vec![])?;
    assert_eq!((response.removed, response.inserted), (1, 0));
    assert_eq!(quantity_price(&f, A, 34)?, None);
    assert_eq!(quantity_price(&f, A, 36)?, Some((3, 4.0)));
    assert_eq!(region_bid(&f, R1, 34)?, None);
    Ok(())
}

#[test]
fn replace_failure_rolls_back_everything() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10), row(35, 3.0, 20)])?;
    // Unknown type: validation error, nothing changes.
    let unknown = replace(&f, A, "c2", vec![row(35, 3.0, 20), row(999, 1.0, 1)]).unwrap_err();
    assert_eq!(error_code(&unknown), "type_not_found");
    assert!(unknown.to_string().contains("999"));
    // Storage failure half way through the inserts: the old rows must survive.
    load_connection(&f.0)?.execute_batch(
        "CREATE TRIGGER refuse_type_37 BEFORE INSERT ON phantom_seed_buy
         WHEN NEW.type_id = 37 BEGIN SELECT RAISE(ABORT, 'disk refused'); END;",
    )?;
    assert!(replace(&f, A, "c3", vec![row(36 + 1, 5.0, 5), row(38, 6.0, 6)]).is_err());
    assert_eq!(quantity_price(&f, A, 34)?, Some((10, 2.0)));
    assert_eq!(quantity_price(&f, A, 35)?, Some((20, 3.0)));
    assert_eq!(quantity_price(&f, A, 38)?, None);
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_replacements WHERE cycle_id IN ('c2','c3')"
        )?,
        0
    );
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.0, 10, Some(A))));
    // After the fault is gone the same cycle applies normally.
    load_connection(&f.0)?.execute_batch("DROP TRIGGER refuse_type_37;")?;
    assert_eq!(
        replace(&f, A, "c3", vec![row(37, 5.0, 5), row(38, 6.0, 6)])?.status,
        "replaced"
    );
    Ok(())
}

#[test]
fn replace_is_idempotent_by_cycle_and_survives_sales() -> Result<()> {
    let f = fixture()?;
    let rows = vec![row(34, 2.0, 10), row(35, 3.0, 20)];
    let first = replace(&f, A, "c1", rows.clone())?;
    assert_eq!(first.status, "replaced");
    // A player sells 4 units, then the caller retries after a lost reply.
    fill_order_in_db(
        &f.0,
        FillOrderRequest {
            order_id: buy_order_id(A, 34),
            fill_quantity: 4,
            idempotency_key: Some("sale-1".to_string()),
            expected_price: Some(2.0),
            keep_remaining: None,
        },
    )?;
    let reversed: Vec<_> = rows.iter().rev().cloned().collect();
    let replay = replace(&f, A, "c1", reversed)?;
    assert_eq!(replay.status, "replayed");
    assert_eq!(
        (replay.removed, replay.inserted),
        (first.removed, first.inserted)
    );
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((6, 2.0)),
        "a replay never resets sold quantity"
    );
    assert_eq!(
        replay
            .rows
            .iter()
            .find(|r| r.type_id == 34)
            .unwrap()
            .quantity,
        6
    );
    let conflict = replace(&f, A, "c1", vec![row(34, 2.0, 11), row(35, 3.0, 20)]).unwrap_err();
    assert_eq!(error_code(&conflict), "cycle_id_conflict");
    assert_eq!(quantity_price(&f, A, 34)?, Some((6, 2.0)));
    // The same cycle id at another station is a different receipt.
    assert_eq!(replace(&f, B, "c1", rows)?.status, "replaced");
    Ok(())
}

#[test]
fn replace_keeps_only_the_last_eight_receipts_per_station() -> Result<()> {
    let f = fixture()?;
    for n in 0..12 {
        replace(
            &f,
            A,
            &format!("c{n}"),
            vec![row(34, 2.0 + f64::from(n), 10)],
        )?;
    }
    replace(&f, B, "other", vec![row(34, 2.0, 1)])?;
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_replacements WHERE station_id=60003760"
        )?,
        8
    );
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_replacements WHERE station_id=60000682"
        )?,
        1
    );
    assert_eq!(
        replace(&f, A, "c11", vec![row(34, 13.0, 10)])?.status,
        "replayed"
    );
    assert_eq!(
        replace(&f, A, "c0", vec![row(34, 2.0, 10)])?.status,
        "replaced",
        "pruned cycle ids are new again"
    );
    Ok(())
}

#[test]
fn replace_rejects_bad_requests_with_stable_codes() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "base", vec![row(34, 2.0, 10)])?;
    let many: Vec<_> = (0..1001).map(|n| row(34 + n % 5, 1.0, 1)).collect();
    let cases: Vec<(&str, u64, String, Vec<SeedBuyRowInput>)> = vec![
        ("invalid_request", A, " ".into(), vec![row(34, 1.0, 1)]),
        ("invalid_request", A, "x".repeat(129), vec![row(34, 1.0, 1)]),
        ("too_many_rows", A, "many".into(), many),
        ("station_not_found", 1, "s".into(), vec![row(34, 1.0, 1)]),
        (
            "duplicate_type",
            A,
            "d".into(),
            vec![row(34, 1.0, 1), row(34, 2.0, 2)],
        ),
        ("price_invalid", A, "p0".into(), vec![row(34, 0.0, 1)]),
        ("price_invalid", A, "p1".into(), vec![row(34, 0.004, 1)]),
        ("price_invalid", A, "p2".into(), vec![row(34, f64::NAN, 1)]),
        ("price_invalid", A, "p3".into(), vec![row(34, -3.0, 1)]),
        (
            "price_invalid",
            A,
            "p4".into(),
            vec![row(34, f64::INFINITY, 1)],
        ),
        ("quantity_invalid", A, "q0".into(), vec![row(34, 1.0, 0)]),
        (
            "quantity_invalid",
            A,
            "q1".into(),
            vec![row(34, 1.0, 1_000_000_001)],
        ),
    ];
    for (code, station, cycle, rows) in cases {
        let error = replace(&f, station, &cycle, rows).unwrap_err();
        assert_eq!(error_code(&error), code, "{cycle}: {error}");
    }
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((10, 2.0)),
        "no rejected call changed anything"
    );
    assert_eq!(count(&f, "SELECT COUNT(*) FROM seed_buy_replacements")?, 1);
    // A price is stored rounded to 2 decimals and reported.
    let rounded = replace(&f, B, "r", vec![row(34, 2.346, 1)])?;
    assert_eq!(rounded.rows[0].price, 2.35);
    assert_eq!(quantity_price(&f, B, 34)?, Some((1, 2.35)));
    Ok(())
}

#[test]
fn concurrent_replaces_of_the_same_cycle_apply_once() -> Result<()> {
    let f = fixture()?;
    let results: Vec<_> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| replace(&f, A, "race", vec![row(34, 2.0, 10), row(35, 3.0, 5)]))
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let statuses: Vec<_> = results.into_iter().map(|r| r.unwrap().status).collect();
    assert_eq!(
        statuses.iter().filter(|s| *s == "replaced").count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(statuses.iter().filter(|s| *s == "replayed").count(), 3);
    assert_eq!(count(&f, "SELECT COUNT(*) FROM phantom_seed_buy")?, 2);
    Ok(())
}

// ----------------------------------------------------------------- Adjust

#[test]
fn adjust_creates_updates_and_reports_each_status() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let mut create = adj(A, 35);
    create.allow_create = true;
    create.new_quantity = Some(40);
    create.new_price = Some(3.5);
    create.cycle_id = Some("c9".into());
    let mut update = adj(A, 34);
    update.new_quantity = Some(25);
    update.new_price = Some(2.25);
    let mut same = adj(A, 34);
    same.new_quantity = Some(25);
    same.new_price = Some(2.25);
    let mut exists = adj(A, 34);
    exists.create_only = true;
    exists.allow_create = true;
    exists.new_quantity = Some(1);
    exists.new_price = Some(1.0);
    let missing = adj(A, 37);
    let mut real = adj(A, 36);
    real.new_quantity = Some(99);
    real.new_price = Some(1.0);
    let mut real_create = adj(A, 36);
    real_create.allow_create = true;
    real_create.new_quantity = Some(99);
    real_create.new_price = Some(1.0);
    // order matters: update happens before `same`.
    let results = adjust(
        &f,
        vec![create, update, same, exists, missing, real, real_create],
    )?;
    let statuses: Vec<_> = results.iter().map(|r| r.status.as_str()).collect();
    assert_eq!(
        statuses,
        [
            "created",
            "updated",
            "unchanged",
            "exists",
            "not_found",
            "skipped_real_seed",
            "skipped_real_seed"
        ]
    );
    assert_eq!(
        results.iter().map(|r| r.applied).collect::<Vec<_>>(),
        [true, true, false, false, false, false, false]
    );
    assert!(
        results
            .iter()
            .filter(|r| r.status != "skipped_real_seed")
            .all(|r| r.source == "phantom")
    );
    assert!(
        results
            .iter()
            .filter(|r| r.status == "skipped_real_seed")
            .all(|r| r.source == "seed")
    );
    assert_eq!((results[0].quantity, results[0].price), (40, 3.5));
    assert_eq!((results[1].quantity, results[1].price), (25, 2.25));
    assert_eq!((results[3].quantity, results[3].price), (25, 2.25));
    assert_eq!((results[4].quantity, results[4].price), (0, 0.0));
    assert_eq!(quantity_price(&f, A, 34)?, Some((25, 2.25)));
    assert_eq!(quantity_price(&f, A, 35)?, Some((40, 3.5)));
    assert_eq!(
        quantity_price(&f, A, 36)?,
        Some((3, 4.0)),
        "real seed bid never changes"
    );
    let rows = list(&f, A)?;
    let created = rows.iter().find(|r| r.type_id == 35).unwrap();
    assert_eq!(
        (created.source.as_str(), created.cycle_id.as_deref()),
        ("phantom", Some("c9"))
    );
    let updated = rows.iter().find(|r| r.type_id == 34).unwrap();
    assert_eq!(
        updated.price_version, 2,
        "price change bumps the version once"
    );
    assert_eq!(
        updated.initial_quantity, 25,
        "a higher quantity raises initial_quantity"
    );
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.25, 25, Some(A))));
    assert_eq!(region_bid(&f, R1, 35)?, Some((3.5, 40, Some(A))));
    assert_eq!(system_bid(&f, S1, 35)?, Some((3.5, 40)));
    Ok(())
}

#[test]
fn adjust_quantity_changes_and_zeroing_hide_the_row_from_the_book() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let mut delta = adj(A, 34);
    delta.delta_quantity = Some(-4);
    assert_eq!(adjust(&f, vec![delta])?[0].quantity, 6);
    let mut zero = adj(A, 34);
    zero.new_quantity = Some(0);
    assert_eq!(adjust(&f, vec![zero])?[0].quantity, 0);
    let conn = load_connection(&f.0)?;
    assert!(
        query_order_book_rows_with_connection(&conn, R1, 34)?
            .buys
            .is_empty()
    );
    assert_eq!(region_bid(&f, R1, 34)?, None);
    assert_eq!(
        list(&f, A)?.iter().filter(|r| r.type_id == 34).count(),
        1,
        "row stays listed at 0"
    );
    let mut price_only = adj(A, 34);
    price_only.new_price = Some(2.5);
    let results = adjust(&f, vec![price_only])?;
    assert_eq!((results[0].quantity, results[0].price), (0, 2.5));
    let mut below = adj(A, 34);
    below.delta_quantity = Some(-1);
    assert_eq!(
        error_code(&adjust(&f, vec![below]).unwrap_err()),
        "quantity_invalid"
    );
    Ok(())
}

#[test]
fn adjust_idempotency_key_replays_and_detects_reuse() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let mut first = adj(A, 34);
    first.new_quantity = Some(30);
    first.new_price = Some(2.4);
    first.adjustment_id = Some("adj-1".into());
    assert_eq!(adjust(&f, vec![first.clone()])?[0].status, "updated");
    // A sale happens, then the retry arrives.
    fill_order_in_db(
        &f.0,
        FillOrderRequest {
            order_id: buy_order_id(A, 34),
            fill_quantity: 5,
            idempotency_key: Some("sale-2".into()),
            expected_price: Some(2.4),
            keep_remaining: None,
        },
    )?;
    let replay = adjust(&f, vec![first.clone()])?;
    assert_eq!(
        (
            replay[0].status.as_str(),
            replay[0].applied,
            replay[0].quantity
        ),
        ("replayed", false, 30)
    );
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((25, 2.4)),
        "a replay does not re-apply"
    );
    let mut reused = first.clone();
    reused.new_quantity = Some(31);
    assert_eq!(
        error_code(&adjust(&f, vec![reused]).unwrap_err()),
        "adjustment_id_conflict"
    );
    let mut other_type = first.clone();
    other_type.type_id = 35;
    assert_eq!(
        error_code(&adjust(&f, vec![other_type]).unwrap_err()),
        "adjustment_id_conflict"
    );
    let mut blank = adj(A, 34);
    blank.adjustment_id = Some("  ".into());
    assert_eq!(
        error_code(&adjust(&f, vec![blank]).unwrap_err()),
        "invalid_request"
    );
    Ok(())
}

#[test]
fn adjust_batch_is_atomic_and_validates_every_field() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let mut good = adj(A, 34);
    good.new_quantity = Some(99);
    let mut bad_price = adj(A, 34);
    bad_price.new_price = Some(f64::NAN);
    assert_eq!(
        error_code(&adjust(&f, vec![good.clone(), bad_price]).unwrap_err()),
        "price_invalid"
    );
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((10, 2.0)),
        "batch rolled back"
    );
    let mut both = adj(A, 34);
    both.new_quantity = Some(1);
    both.delta_quantity = Some(1);
    let mut no_price = adj(A, 35);
    no_price.allow_create = true;
    no_price.new_quantity = Some(5);
    let mut unknown_type = adj(A, 999);
    unknown_type.allow_create = true;
    unknown_type.new_price = Some(1.0);
    unknown_type.new_quantity = Some(1);
    let mut unknown_station = adj(7, 34);
    unknown_station.new_quantity = Some(1);
    let mut huge = adj(A, 34);
    huge.new_quantity = Some(1_000_000_001);
    for (item, code) in [
        (both, "invalid_request"),
        (no_price, "price_invalid"),
        (unknown_type, "type_not_found"),
        (unknown_station, "station_not_found"),
        (huge, "quantity_invalid"),
    ] {
        assert_eq!(
            error_code(&adjust(&f, vec![good.clone(), item]).unwrap_err()),
            code
        );
    }
    let too_many: Vec<_> = (0..513).map(|_| adj(A, 34)).collect();
    assert_eq!(
        error_code(&adjust(&f, too_many).unwrap_err()),
        "too_many_rows"
    );
    assert_eq!(quantity_price(&f, A, 34)?, Some((10, 2.0)));
    Ok(())
}

// ------------------------------------------------------------- fills etc.

#[test]
fn fills_use_the_current_price_and_decrement_quantity() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    replace(&f, A, "c2", vec![row(34, 3.0, 8)])?;
    let stale = fill_order_in_db(
        &f.0,
        FillOrderRequest {
            order_id: buy_order_id(A, 34),
            fill_quantity: 2,
            idempotency_key: None,
            expected_price: Some(2.0),
            keep_remaining: None,
        },
    );
    assert!(
        stale.is_err(),
        "a quote taken before the roll no longer fills"
    );
    let ok = fill_order_in_db(
        &f.0,
        FillOrderRequest {
            order_id: buy_order_id(A, 34),
            fill_quantity: 3,
            idempotency_key: None,
            expected_price: Some(3.0),
            keep_remaining: None,
        },
    )?;
    assert_eq!((ok.price, ok.vol_remaining, ok.owner_id), (3.0, 5, 0));
    assert_eq!(region_bid(&f, R1, 34)?, Some((3.0, 5, Some(A))));
    let mut top_up = adj(A, 34);
    top_up.new_quantity = Some(20);
    adjust(&f, vec![top_up])?;
    assert_eq!(quantity_price(&f, A, 34)?, Some((20, 3.0)));
    Ok(())
}

// ------------------------------------------------------------------- Hold

#[test]
fn hold_zeroes_and_restores_phantom_rows_only() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10), row(35, 3.0, 20)])?;
    replace(&f, B, "c1", vec![row(34, 2.1, 7)])?;
    replace(&f, C, "c1", vec![row(34, 2.2, 9)])?;
    let hold = |stations: Vec<u64>, hold: bool| {
        hold_seed_buy_orders_in_db(
            &f.0,
            HoldSeedBuyOrdersRequest {
                station_ids: stations,
                hold,
                reason: Some("test".into()),
            },
        )
        .map(|(response, _)| response)
    };
    let one = hold(vec![A], true)?;
    assert_eq!(
        (one.stations, one.rows_changed, one.regions_touched),
        (1, 2, 1)
    );
    assert_eq!(quantity_price(&f, A, 34)?, Some((0, 2.0)));
    assert_eq!(quantity_price(&f, B, 34)?, Some((7, 2.1)));
    assert_eq!(
        quantity_price(&f, A, 36)?,
        Some((3, 4.0)),
        "real seed bid never held"
    );
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.1, 7, Some(B))));
    assert_eq!(system_bid(&f, S1, 34)?, None);
    let held = list(&f, A)?;
    assert_eq!(
        held.iter().find(|r| r.type_id == 34).unwrap().held_quantity,
        10
    );
    assert!(
        query_order_book_rows_with_connection(&load_connection(&f.0)?, R1, 35)?
            .buys
            .is_empty(),
        "held rows are not in the book"
    );
    assert_eq!(
        hold(vec![A], true)?.rows_changed,
        0,
        "holding twice changes nothing"
    );
    let all = hold(vec![], true)?;
    assert_eq!(
        (all.stations, all.rows_changed, all.regions_touched),
        (2, 2, 2)
    );
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((0, 2.0)),
        "already-held quantity is not lost"
    );
    let restored = hold(vec![], false)?;
    assert_eq!(restored.rows_changed, 4);
    assert_eq!(quantity_price(&f, A, 34)?, Some((10, 2.0)));
    assert_eq!(quantity_price(&f, A, 35)?, Some((20, 3.0)));
    assert_eq!(quantity_price(&f, C, 34)?, Some((9, 2.2)));
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.1, 17, Some(B))));
    assert_eq!(region_bid(&f, R2, 34)?, Some((2.2, 9, Some(C))));
    assert_eq!(hold(vec![], false)?.rows_changed, 0);
    Ok(())
}

#[test]
fn hold_flag_makes_replace_and_adjust_store_held_stock() -> Result<()> {
    let f = fixture()?;
    let hold = |stations: Vec<u64>, on: bool| {
        hold_seed_buy_orders_in_db(
            &f.0,
            HoldSeedBuyOrdersRequest {
                station_ids: stations,
                hold: on,
                reason: Some("ceiling".into()),
            },
        )
        .map(|(response, _)| response)
    };
    replace(&f, A, "c1", vec![row(34, 2.0, 10), row(35, 3.0, 20)])?;
    let on = hold(vec![], true)?;
    assert!(on.world_hold);
    let state = get_seed_buy_hold_state_in_db(&f.0)?;
    assert!(state.world_hold && state.held_stations.is_empty());
    // A roll during the hold must not reopen the tap.
    let rolled = replace(&f, A, "c2", vec![row(34, 2.5, 30), row(37, 7.0, 4)])?;
    assert!(rolled.held);
    assert_eq!(
        rolled
            .rows
            .iter()
            .find(|r| r.type_id == 34)
            .unwrap()
            .quantity,
        30,
        "echo shows intended stock"
    );
    assert_eq!(
        quantity_price(&f, A, 34)?,
        Some((0, 2.5)),
        "stored held: not buyable"
    );
    let stored = list(&f, A)?;
    assert_eq!(
        stored
            .iter()
            .find(|r| r.type_id == 34)
            .unwrap()
            .held_quantity,
        30
    );
    assert_eq!(region_bid(&f, R1, 34)?, None);
    assert!(
        query_order_book_rows_with_connection(&load_connection(&f.0)?, R1, 37)?
            .buys
            .is_empty()
    );
    // Station never rolled before the hold, also a new station: held too.
    assert!(replace(&f, B, "c1", vec![row(34, 2.1, 7)])?.held);
    assert_eq!(quantity_price(&f, B, 34)?, Some((0, 2.1)));
    // Adjust: set, delta and create all park the stock; price changes still apply.
    let mut set = adj(A, 34);
    set.new_quantity = Some(44);
    set.new_price = Some(2.75);
    let mut delta = adj(A, 37);
    delta.delta_quantity = Some(6);
    let mut create = adj(A, 38);
    create.allow_create = true;
    create.new_quantity = Some(9);
    create.new_price = Some(8.0);
    let results = adjust(&f, vec![set, delta, create])?;
    assert_eq!(
        results
            .iter()
            .map(|r| (r.status.as_str(), r.quantity, r.held_quantity))
            .collect::<Vec<_>>(),
        [("updated", 0, 44), ("updated", 0, 10), ("created", 0, 9)]
    );
    assert_eq!(quantity_price(&f, A, 34)?, Some((0, 2.75)));
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_orders WHERE quantity > 0 AND station_id IN (60003760, 60000682) AND type_id <> 36"
        )?,
        0
    );
    // Releasing opens everything at the latest intended stock.
    let off = hold(vec![], false)?;
    assert!(!off.world_hold);
    assert_eq!(quantity_price(&f, A, 34)?, Some((44, 2.75)));
    assert_eq!(quantity_price(&f, A, 37)?, Some((10, 7.0)));
    assert_eq!(quantity_price(&f, A, 38)?, Some((9, 8.0)));
    assert_eq!(quantity_price(&f, B, 34)?, Some((7, 2.1)));
    assert_eq!(region_bid(&f, R1, 34)?, Some((2.75, 51, Some(A))));
    assert!(!get_seed_buy_hold_state_in_db(&f.0)?.world_hold);
    // After release a roll opens normally again.
    assert!(!replace(&f, A, "c3", vec![row(35, 3.0, 6)])?.held);
    assert_eq!(quantity_price(&f, A, 35)?, Some((6, 3.0)));
    Ok(())
}

#[test]
fn station_hold_flag_covers_only_that_station_and_world_release_rules() -> Result<()> {
    let f = fixture()?;
    let hold = |stations: Vec<u64>, on: bool| {
        hold_seed_buy_orders_in_db(
            &f.0,
            HoldSeedBuyOrdersRequest {
                station_ids: stations,
                hold: on,
                reason: None,
            },
        )
        .map(|(response, _)| response)
    };
    // The flag is stored even when the station has no rows yet.
    assert_eq!(hold(vec![A], true)?.rows_changed, 0);
    assert_eq!(get_seed_buy_hold_state_in_db(&f.0)?.held_stations, vec![A]);
    assert!(replace(&f, A, "c1", vec![row(34, 2.0, 10)])?.held);
    assert!(!replace(&f, B, "c1", vec![row(34, 2.1, 7)])?.held);
    assert_eq!(quantity_price(&f, A, 34)?, Some((0, 2.0)));
    assert_eq!(quantity_price(&f, B, 34)?, Some((7, 2.1)));
    let stations = list_phantom_seed_buy_stations_in_db(&f.0, Default::default())?;
    assert_eq!(
        stations
            .iter()
            .map(|s| (s.station_id, s.held))
            .collect::<Vec<_>>(),
        [(B, false), (A, true)]
    );
    // World hold on top, then releasing the station keeps its rows held.
    hold(vec![], true)?;
    let released = hold(vec![A], false)?;
    assert!(released.world_hold);
    assert_eq!(released.rows_changed, 0);
    assert_eq!(quantity_price(&f, A, 34)?, Some((0, 2.0)));
    assert!(
        get_seed_buy_hold_state_in_db(&f.0)?
            .held_stations
            .is_empty()
    );
    // Releasing the world restores both and clears every flag.
    let all = hold(vec![], false)?;
    assert!(!all.world_hold);
    assert_eq!(quantity_price(&f, A, 34)?, Some((10, 2.0)));
    assert_eq!(quantity_price(&f, B, 34)?, Some((7, 2.1)));
    assert_eq!(count(&f, "SELECT COUNT(*) FROM phantom_holds")?, 0);
    Ok(())
}

#[test]
fn list_phantom_stations_reports_rows_cycle_and_holds() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10), row(35, 3.0, 20)])?;
    replace(
        &f,
        A,
        "c2",
        vec![row(34, 2.0, 10), row(35, 3.0, 20), row(37, 7.0, 3)],
    )?;
    replace(&f, C, "c1", vec![row(34, 2.2, 9)])?;
    let mut zero = adj(A, 35);
    zero.new_quantity = Some(0);
    adjust(&f, vec![zero])?;
    hold_seed_buy_orders_in_db(
        &f.0,
        HoldSeedBuyOrdersRequest {
            station_ids: vec![C],
            hold: true,
            reason: None,
        },
    )?;
    let rows = list_phantom_seed_buy_stations_in_db(&f.0, Default::default())?;
    assert_eq!(
        rows.len(),
        2,
        "real-only stations and empty stations are not listed"
    );
    let (c, a) = (&rows[0], &rows[1]);
    assert_eq!(
        (
            c.station_id,
            c.region_id,
            c.rows,
            c.rows_live,
            c.rows_held,
            c.held
        ),
        (C, R2, 1, 0, 1, true)
    );
    assert_eq!(c.cycle_id.as_deref(), Some("c1"));
    assert_eq!(
        (
            a.station_id,
            a.region_id,
            a.rows,
            a.rows_live,
            a.rows_held,
            a.held
        ),
        (A, R1, 3, 2, 0, false)
    );
    assert_eq!(a.cycle_id.as_deref(), Some("c2"), "latest replace cycle");
    let page = list_phantom_seed_buy_stations_in_db(
        &f.0,
        market_common::ListPhantomSeedBuyStationsRequest {
            after_station_id: Some(C),
            limit: Some(1),
        },
    )?;
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].station_id, A);
    Ok(())
}

#[test]
fn row_value_bound_and_rare_row_quantity_rule_hold_everywhere() -> Result<()> {
    let f = fixture()?;
    // Per-row bound (default 1,500,000,000 ISK).
    let big = replace(&f, A, "big", vec![row(34, 750_000_001.0, 2)]).unwrap_err();
    assert_eq!(error_code(&big), "value_invalid");
    assert!(
        replace(&f, B, "rare-edge", vec![row(35, 750_000_000.0, 2)]).is_ok(),
        "exactly at the bound with 2 units"
    );
    // Rows worth more than 25,000,000 ISK hold at most 2 units.
    let too_high = replace(&f, A, "high", vec![row(34, 100_000.0, 251)]).unwrap_err();
    assert_eq!(error_code(&too_high), "value_too_high");
    let rare3 = replace(&f, A, "rare3", vec![row(34, 10_000_000.0, 3)]).unwrap_err();
    assert_eq!(error_code(&rare3), "value_too_high");
    assert!(
        replace(&f, A, "edge", vec![row(34, 100_000.0, 250)]).is_ok(),
        "exactly 25,000,000 is not above the rare line"
    );
    assert!(
        replace(&f, A, "rare2", vec![row(35, 13_000_000.0, 2)]).is_ok(),
        "two units of a rare row are fine"
    );
    assert_eq!(quantity_price(&f, A, 35)?, Some((2, 13_000_000.0)));
    // Market's exact cases: 26M x 3 refused, a 1B row of 2 units accepted, raised to 3 refused.
    assert_eq!(
        error_code(&replace(&f, C, "m26", vec![row(34, 26_000_000.0, 3)]).unwrap_err()),
        "value_too_high"
    );
    assert!(
        replace(&f, C, "m1b", vec![row(36, 500_000_000.0, 2)]).is_ok(),
        "1B worth in 2 units"
    );
    let mut one_b_raise = adj(C, 36);
    one_b_raise.new_quantity = Some(3);
    assert_eq!(
        error_code(&adjust(&f, vec![one_b_raise]).unwrap_err()),
        "value_too_high"
    );
    assert_eq!(quantity_price(&f, C, 36)?, Some((2, 500_000_000.0)));
    // An existing 26,000,000 ISK row cannot be raised from 2 to 3 units.
    let mut rare_raise = adj(A, 35);
    rare_raise.new_quantity = Some(3);
    assert_eq!(
        error_code(&adjust(&f, vec![rare_raise]).unwrap_err()),
        "value_too_high"
    );
    let mut rare_delta = adj(A, 35);
    rare_delta.delta_quantity = Some(1);
    assert_eq!(
        error_code(&adjust(&f, vec![rare_delta]).unwrap_err()),
        "value_too_high"
    );
    assert_eq!(quantity_price(&f, A, 35)?, Some((2, 13_000_000.0)));
    replace(&f, A, "edge2", vec![row(34, 100_000.0, 250)])?;
    let mut raise = adj(A, 34);
    raise.new_quantity = Some(251);
    assert_eq!(
        error_code(&adjust(&f, vec![raise]).unwrap_err()),
        "value_too_high"
    );
    let mut price = adj(A, 34);
    price.new_price = Some(100_001.0);
    assert_eq!(
        error_code(&adjust(&f, vec![price]).unwrap_err()),
        "value_too_high"
    );
    let mut rare_set = adj(A, 34);
    rare_set.new_quantity = Some(2);
    rare_set.new_price = Some(750_000_001.0);
    assert_eq!(
        error_code(&adjust(&f, vec![rare_set]).unwrap_err()),
        "value_invalid"
    );
    let mut create = adj(A, 36 + 1);
    create.allow_create = true;
    create.new_quantity = Some(3);
    create.new_price = Some(10_000_000.0);
    assert_eq!(
        error_code(&adjust(&f, vec![create]).unwrap_err()),
        "value_too_high"
    );
    let mut huge = adj(A, 38);
    huge.allow_create = true;
    huge.new_quantity = Some(1_000_000_000);
    huge.new_price = Some(5.0);
    assert_eq!(
        error_code(&adjust(&f, vec![huge]).unwrap_err()),
        "value_invalid"
    );
    assert_eq!(quantity_price(&f, A, 34)?, Some((250, 100_000.0)));
    assert_eq!(quantity_price(&f, A, 38)?, None);
    Ok(())
}

#[test]
fn adjustment_receipts_older_than_a_week_are_pruned() -> Result<()> {
    let f = fixture()?;
    replace(&f, A, "c1", vec![row(34, 2.0, 10)])?;
    let mut keep = adj(A, 34);
    keep.new_quantity = Some(11);
    keep.adjustment_id = Some("recent".into());
    adjust(&f, vec![keep])?;
    let db = load_connection(&f.0)?;
    let old = (OffsetDateTime::now_utc() - time::Duration::days(8)).format(&Rfc3339)?;
    let fresh = (OffsetDateTime::now_utc() - time::Duration::days(6)).format(&Rfc3339)?;
    for (id, at) in [("old-1", &old), ("old-2", &old), ("six-days", &fresh)] {
        db.execute(
            "INSERT INTO seed_buy_adjustments VALUES (?1, ?2, ?3, ?4, 34, 'h', '{}', ?5)",
            params![id, A, S1, R1, at],
        )?;
    }
    drop(db);
    assert_eq!(count(&f, "SELECT COUNT(*) FROM seed_buy_adjustments")?, 4);
    adjust(&f, vec![])?;
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_adjustments WHERE adjustment_id IN ('recent','six-days')"
        )?,
        2
    );
    assert_eq!(
        count(&f, "SELECT COUNT(*) FROM seed_buy_adjustments")?,
        2,
        "the two 8-day-old receipts are gone"
    );
    Ok(())
}

// ------------------------------------- other writers of seed_buy_orders

#[test]
fn offline_seeder_writes_never_leave_a_row_wrongly_phantom() -> Result<()> {
    let f = fixture()?;
    replace(
        &f,
        A,
        "c1",
        vec![
            row(34, 2.0, 10),
            row(35, 3.0, 20),
            row(37, 7.0, 3),
            row(38, 8.0, 4),
        ],
    )?;
    let db = load_connection(&f.0)?;
    let now = now_rfc3339();
    // (a) INSERT OR REPLACE (seederv3 build): the seeder now owns the row.
    db.execute(
        "INSERT OR REPLACE INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 34, 1.5, 99, 99, 1, ?4)",
        params![A, S1, R1, now],
    )?;
    // (b) DELETE then INSERT (rebuild of one row).
    db.execute(
        "DELETE FROM seed_buy_orders WHERE station_id = ?1 AND type_id = 35",
        params![A],
    )?;
    db.execute(
        "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 35, 1.6, 98, 98, 1, ?4)",
        params![A, S1, R1, now],
    )?;
    // (c) INSERT .. ON CONFLICT DO UPDATE (skillbooks): also a seeder write, so the
    //     row is the seeder's from then on (its values, no phantom tag).
    db.execute(
        "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 37, 1.7, 97, 97, 1, ?4)
         ON CONFLICT(station_id, type_id) DO UPDATE SET price = excluded.price, quantity = excluded.quantity",
        params![A, S1, R1, now],
    )?;
    // (d) plain INSERT over an existing key (overlay) is refused outright.
    assert!(
        db.execute(
            "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 38, 1.8, 96, 96, 1, ?4)",
            params![A, S1, R1, now],
        )
        .is_err()
    );
    drop(db);
    let rows = list(&f, A)?;
    let source = |t: u32| rows.iter().find(|r| r.type_id == t).unwrap().source.clone();
    assert_eq!(
        source(34),
        "seed",
        "replaced by a seeder: real from then on"
    );
    assert_eq!(source(35), "seed");
    assert_eq!(source(37), "seed", "an upsert is a seeder write too");
    assert_eq!(
        source(38),
        "phantom",
        "a refused plain INSERT changes nothing, tag included"
    );
    // Hold zeroes only phantom rows; the seeder-owned rows stay buyable.
    hold_seed_buy_orders_in_db(
        &f.0,
        HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: true,
            reason: None,
        },
    )?;
    assert_eq!(quantity_price(&f, A, 34)?, Some((99, 1.5)));
    assert_eq!(quantity_price(&f, A, 35)?, Some((98, 1.6)));
    assert_eq!(quantity_price(&f, A, 37)?, Some((97, 1.7)));
    assert_eq!(
        quantity_price(&f, A, 38)?.unwrap().0,
        0,
        "the phantom row is held"
    );
    // The next roll removes phantom rows but never the seeder-owned ones.
    hold_seed_buy_orders_in_db(
        &f.0,
        HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: false,
            reason: None,
        },
    )?;
    let response = replace(&f, A, "c2", vec![row(34, 2.0, 10)])?;
    assert_eq!(response.skipped_real_seed, vec![34]);
    assert_eq!(
        response.removed, 1,
        "only the one remaining phantom row (38) was removed"
    );
    assert_eq!(quantity_price(&f, A, 34)?, Some((99, 1.5)));
    assert_eq!(quantity_price(&f, A, 35)?, Some((98, 1.6)));
    assert_eq!(quantity_price(&f, A, 37)?, Some((97, 1.7)));
    assert_eq!(
        quantity_price(&f, A, 38)?,
        None,
        "phantom row replaced away"
    );
    // (e) whole-table wipe by a rebuild leaves no tag behind.
    replace(&f, B, "c9", vec![row(35, 3.0, 5), row(37, 7.0, 2)])?;
    assert_eq!(count(&f, "SELECT COUNT(*) FROM phantom_seed_buy")?, 2);
    load_connection(&f.0)?.execute("DELETE FROM seed_buy_orders", [])?;
    assert_eq!(
        count(&f, "SELECT COUNT(*) FROM phantom_seed_buy")?,
        0,
        "a whole-table rebuild leaves no tag behind"
    );
    Ok(())
}

#[tokio::test]
async fn daemon_start_drops_orphan_tags_so_a_new_real_row_is_never_phantom() -> Result<()> {
    let f = fixture()?;
    // Debris from a writer that bypassed the triggers (for example an older build).
    load_connection(&f.0)?.execute(
        "INSERT INTO phantom_seed_buy VALUES (?1, 35, 'x', 0)",
        params![A],
    )?;
    let mut config = MarketServerConfig::default();
    config.storage.database_path = f.0.clone();
    let _runtime = MarketRuntime::load(config).await?;
    assert_eq!(count(&f, "SELECT COUNT(*) FROM phantom_seed_buy")?, 0);
    load_connection(&f.0)?.execute(
        "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 35, 1.0, 5, 5, 1, ?4)",
        params![A, S1, R1, now_rfc3339()],
    )?;
    assert_eq!(
        list(&f, A)?
            .iter()
            .find(|r| r.type_id == 35)
            .unwrap()
            .source,
        "seed"
    );
    Ok(())
}

#[test]
fn hold_all_runs_in_slices_and_still_covers_every_station() -> Result<()> {
    let f = fixture()?;
    let db = load_connection(&f.0)?;
    let count_stations = 250u64; // more than two slices of 100
    for n in 0..count_stations {
        db.execute(
            "INSERT INTO stations VALUES (?1, ?2, 20, ?3, 'Bulk', 0.9)",
            params![70_000_000 + n, S1, R1],
        )?;
    }
    drop(db);
    for n in 0..count_stations {
        replace(
            &f,
            70_000_000 + n,
            "c1",
            vec![row(34, 2.0 + (n % 7) as f64 / 10.0, 5 + n)],
        )?;
    }
    assert_eq!(
        region_bid(&f, R1, 34)?.map(|b| b.1),
        Some((0..count_stations).map(|n| 5 + n).sum::<u64>())
    );
    let hold = |on: bool| {
        hold_seed_buy_orders_in_db(
            &f.0,
            HoldSeedBuyOrdersRequest {
                station_ids: vec![],
                hold: on,
                reason: None,
            },
        )
        .map(|(response, touched)| (response, touched))
    };
    let (held, touched) = hold(true)?;
    assert_eq!(
        (held.stations, held.rows_changed),
        (count_stations, count_stations)
    );
    assert_eq!(touched.stations.len() as u64, count_stations);
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_orders WHERE quantity > 0 AND station_id >= 70000000"
        )?,
        0
    );
    assert_eq!(
        count(&f, "SELECT SUM(held_quantity) FROM phantom_seed_buy")?,
        (0..count_stations).map(|n| 5 + n).sum::<u64>()
    );
    assert_eq!(region_bid(&f, R1, 34)?, None);
    let (released, _) = hold(false)?;
    assert_eq!(released.rows_changed, count_stations);
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM seed_buy_orders WHERE quantity > 0 AND station_id >= 70000000"
        )?,
        count_stations
    );
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM phantom_seed_buy WHERE held_quantity > 0"
        )?,
        0
    );
    assert_eq!(
        region_bid(&f, R1, 34)?.map(|b| b.1),
        Some((0..count_stations).map(|n| 5 + n).sum::<u64>())
    );
    Ok(())
}

// ------------------------------------------------------------------- Read

#[test]
fn get_and_list_page_rows_with_source_filters() -> Result<()> {
    let f = fixture()?;
    replace(
        &f,
        A,
        "c1",
        vec![row(34, 2.0, 10), row(35, 3.0, 20), row(37, 7.0, 3)],
    )?;
    replace(&f, C, "c1", vec![row(34, 2.2, 9)])?;
    let got = get_seed_buy_orders_in_db(
        &f.0,
        GetSeedBuyOrdersRequest {
            keys: vec![
                SeedStockKey {
                    station_id: A,
                    type_id: 35,
                },
                SeedStockKey {
                    station_id: A,
                    type_id: 35,
                },
                SeedStockKey {
                    station_id: A,
                    type_id: 99,
                },
                SeedStockKey {
                    station_id: A,
                    type_id: 36,
                },
            ],
        },
    )?;
    assert_eq!(got.len(), 2, "duplicates and misses are dropped");
    assert_eq!(got[0].source, "phantom");
    assert_eq!(got[1].source, "seed");
    let mut seen = Vec::new();
    let mut after = (None, None);
    loop {
        let page = list_seed_buy_orders_in_db(
            &f.0,
            ListSeedBuyOrdersRequest {
                source: Some("phantom".into()),
                after_station_id: after.0,
                after_type_id: after.1,
                limit: Some(2),
                ..Default::default()
            },
        )?;
        if page.is_empty() {
            break;
        }
        let last = page.last().unwrap();
        after = (Some(last.station_id), Some(last.type_id));
        seen.extend(page.into_iter().map(|r| (r.station_id, r.type_id)));
    }
    assert_eq!(seen, vec![(C, 34), (A, 34), (A, 35), (A, 37)]);
    let region2 = list_seed_buy_orders_in_db(
        &f.0,
        ListSeedBuyOrdersRequest {
            region_id: Some(R2),
            ..Default::default()
        },
    )?;
    assert_eq!(region2.len(), 1);
    let seed_only = list_seed_buy_orders_in_db(
        &f.0,
        ListSeedBuyOrdersRequest {
            source: Some("seed".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(seed_only.len(), 1);
    let bad = list_seed_buy_orders_in_db(
        &f.0,
        ListSeedBuyOrdersRequest {
            source: Some("x".into()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(error_code(&bad), "invalid_request");
    Ok(())
}

// ------------------------------------------------- live caches (runtime)

#[tokio::test]
async fn runtime_calls_refresh_every_cache_layer() -> Result<()> {
    let f = fixture()?;
    let mut config = MarketServerConfig::default();
    config.storage.database_path = f.0.clone();
    config.runtime.preload_system_seed_summaries = true;
    let runtime = MarketRuntime::load(config).await?;
    // Prime every cache with the state before any phantom row exists.
    assert!(
        runtime
            .get_region_summary(R1)
            .await?
            .iter()
            .all(|r| r.type_id != 35)
    );
    runtime.get_system_summary(S1).await?;
    runtime.get_station_summary(A).await?;
    assert!(runtime.get_order_book(R1, 34).await?.buys.is_empty());
    let response = runtime
        .replace_seed_buy_orders(ReplaceSeedBuyOrdersRequest {
            station_id: A,
            cycle_id: "c1".into(),
            rows: vec![row(34, 2.0, 10), row(35, 3.0, 20)],
            reason: None,
        })
        .await?;
    assert_eq!(response.inserted, 2);
    let book = runtime.get_order_book(R1, 34).await?;
    assert_eq!(book.buys.len(), 1);
    assert_eq!(book.buys[0].seed_source.as_deref(), Some("phantom"));
    let region = runtime.get_region_summary(R1).await?;
    assert_eq!(
        region
            .iter()
            .find(|r| r.type_id == 35)
            .unwrap()
            .best_bid_price,
        Some(3.0)
    );
    let system = runtime.get_system_summary(S1).await?;
    assert_eq!(
        system
            .iter()
            .find(|r| r.type_id == 34)
            .unwrap()
            .total_bid_quantity,
        10
    );
    let station = runtime.get_station_summary(A).await?;
    assert!(
        station
            .iter()
            .any(|r| r.type_id == 35 && r.best_bid_price == Some(3.0))
    );
    // Adjust refreshes them too.
    let mut set = adj(A, 34);
    set.new_price = Some(2.5);
    set.new_quantity = Some(12);
    let results = runtime
        .adjust_seed_buy_orders(AdjustSeedBuyOrdersRequest {
            adjustments: vec![set],
        })
        .await?;
    assert_eq!(results[0].status, "updated");
    assert_eq!(runtime.get_order_book(R1, 34).await?.buys[0].price, 2.5);
    assert_eq!(
        runtime
            .get_region_summary(R1)
            .await?
            .iter()
            .find(|r| r.type_id == 34)
            .unwrap()
            .total_bid_quantity,
        12
    );
    // A fill through the runtime keeps working and refreshes.
    runtime
        .fill_order(FillOrderRequest {
            order_id: buy_order_id(A, 34),
            fill_quantity: 2,
            idempotency_key: None,
            expected_price: Some(2.5),
            keep_remaining: None,
        })
        .await?;
    assert_eq!(
        runtime.get_order_book(R1, 34).await?.buys[0].vol_remaining,
        10
    );
    // Hold empties every layer; restore brings them back.
    let held = runtime
        .hold_seed_buy_orders(HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: true,
            reason: None,
        })
        .await?;
    assert_eq!(held.rows_changed, 2);
    assert!(runtime.get_order_book(R1, 34).await?.buys.is_empty());
    assert!(
        runtime
            .get_region_summary(R1)
            .await?
            .iter()
            .all(|r| r.type_id != 35 || r.best_bid_price.is_none())
    );
    assert!(
        runtime
            .get_system_summary(S1)
            .await?
            .iter()
            .all(|r| r.type_id != 34 || r.best_bid_price.is_none())
    );
    assert!(
        runtime
            .get_station_summary(A)
            .await?
            .iter()
            .all(|r| r.type_id != 35 || r.best_bid_price.is_none())
    );
    runtime
        .hold_seed_buy_orders(HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: false,
            reason: None,
        })
        .await?;
    assert_eq!(
        runtime.get_order_book(R1, 34).await?.buys[0].vol_remaining,
        10
    );
    // Reads through the runtime.
    let listed = runtime
        .list_seed_buy_orders(ListSeedBuyOrdersRequest {
            source: Some("phantom".into()),
            ..Default::default()
        })
        .await?;
    assert_eq!(listed.len(), 2);
    let got = runtime
        .get_seed_buy_orders(GetSeedBuyOrdersRequest {
            keys: vec![SeedStockKey {
                station_id: A,
                type_id: 34,
            }],
        })
        .await?;
    assert_eq!(got[0].quantity, 10);
    // Clearing the station removes the bid from every layer.
    runtime
        .replace_seed_buy_orders(ReplaceSeedBuyOrdersRequest {
            station_id: A,
            cycle_id: "c2".into(),
            rows: vec![],
            reason: None,
        })
        .await?;
    assert!(runtime.get_order_book(R1, 34).await?.buys.is_empty());
    assert!(
        runtime
            .get_station_summary(A)
            .await?
            .iter()
            .all(|r| r.type_id != 35 || r.best_bid_price.is_none())
    );
    Ok(())
}

// ----------------------------------------- bulk vs per-pair summaries

fn summary_snapshot(f: &Fixture) -> Result<Vec<String>> {
    let db = load_connection(&f.0)?;
    let mut out = Vec::new();
    for (table, key) in [
        ("region_summaries", "region_id"),
        ("system_seed_summaries", "solar_system_id"),
    ] {
        let mut statement = db.prepare(&format!(
            "SELECT {key}, type_id, best_ask_price, total_ask_quantity, best_ask_station_id,
                    best_bid_price, total_bid_quantity, best_bid_station_id FROM {table}
             ORDER BY {key}, type_id"
        ))?;
        let rows = statement.query_map([], |r| {
            Ok(format!(
                "{table}|{}|{}|{:?}|{}|{:?}|{:?}|{}|{:?}",
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<f64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, Option<f64>>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, Option<i64>>(7)?
            ))
        })?;
        for row in rows {
            out.push(row?);
        }
    }
    Ok(out)
}

#[test]
fn bulk_summary_rebuild_matches_the_per_pair_refresh() -> Result<()> {
    let f = fixture()?;
    // Mixed world: real bids and asks, ties on price, phantom rows in two systems
    // of one region and one of another, held and live rows.
    let db = load_connection(&f.0)?;
    for (station, system, region, ty, price, qty) in [
        (B, S2, R1, 34u32, 4.0f64, 11u64),
        (B, S2, R1, 37, 9.0, 4),
        (C, S3, R2, 36, 4.0, 6),
    ] {
        db.execute(
            "INSERT INTO seed_stock VALUES (?1, ?2, 20, ?3, ?4, ?5, ?6, ?6, 1, ?7)",
            params![station, system, region, ty, price, qty, now_rfc3339()],
        )?;
    }
    db.execute(
        "INSERT INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, 34, 2.0, 5, 5, 1, ?4)",
        params![B, S2, R1, now_rfc3339()],
    )?;
    drop(db);
    replace(
        &f,
        A,
        "c1",
        vec![row(34, 2.0, 10), row(35, 3.0, 20), row(37, 7.0, 3)],
    )?;
    replace(&f, C, "c1", vec![row(34, 2.2, 9), row(36, 3.5, 2)])?;
    // A second station in S1 bidding a different price for 34, and a price tie for 37.
    load_connection(&f.0)?.execute(
        "INSERT INTO stations VALUES (60003761, ?1, 20, ?2, 'Second', 0.9)",
        params![S1, R1],
    )?;
    replace(&f, 60_003_761, "c1", vec![row(34, 3.0, 4), row(37, 7.0, 8)])?;
    let mut hold = adj(A, 35);
    hold.new_quantity = Some(0);
    adjust(&f, vec![hold])?;
    // Everything as a Touched set.
    let mut touched = Touched::default();
    for r in list_seed_buy_orders_in_db(&f.0, Default::default())? {
        touched.region_types.insert((r.region_id, r.type_id));
        touched.system_types.insert((r.solar_system_id, r.type_id));
    }
    let reference = summary_snapshot(&f)?;
    assert!(
        reference
            .iter()
            .any(|r| r.contains("system_seed_summaries"))
    );
    // Per-pair route rewrites the rows it touches; the bulk route recomputes whole
    // scopes but rewrites only the touched types. Corrupt every summary row first so
    // the bulk route has to repair them.
    let mut connection = load_connection(&f.0)?;
    let transaction = begin_write_transaction(&mut connection)?;
    touched.refresh_summaries_per_pair(&transaction)?;
    transaction.commit()?;
    let per_pair = summary_snapshot(&f)?;
    let transaction = begin_write_transaction(&mut connection)?;
    transaction.execute("UPDATE region_summaries SET best_bid_price = 99999, total_bid_quantity = 99999, best_bid_station_id = 1", [])?;
    transaction.execute("UPDATE system_seed_summaries SET best_bid_price = 99999, total_bid_quantity = 99999, best_bid_station_id = 1", [])?;
    transaction.execute(
        "DELETE FROM system_seed_summaries WHERE type_id = 34 AND solar_system_id = ?1",
        params![S2],
    )?;
    // Stale rows for a type that has no stock and no bids any more must be removed.
    assert!(
        !per_pair
            .iter()
            .any(|l| l.starts_with(&format!("region_summaries|{R1}|35|")))
    );
    transaction.execute(
        "INSERT OR REPLACE INTO region_summaries VALUES (?1, 35, NULL, 0, NULL, 9.0, 9, ?2, 'stale')",
        params![R1, A],
    )?;
    transaction.execute(
        "INSERT OR REPLACE INTO system_seed_summaries VALUES (?1, 35, NULL, 0, NULL, 9.0, 9, ?2, 'stale')",
        params![S1, A],
    )?;
    touched.refresh_summaries_bulk(&transaction)?;
    transaction.commit()?;
    let bulk = summary_snapshot(&f)?;
    drop(connection);
    let touched_types: HashSet<i64> = touched
        .region_types
        .iter()
        .map(|(_, t)| i64::from(*t))
        .collect();
    let in_scope = |line: &String| {
        let type_id: i64 = line.split('|').nth(2).unwrap().parse().unwrap();
        touched_types.contains(&type_id)
    };
    let expected: Vec<_> = per_pair.iter().filter(|l| in_scope(l)).cloned().collect();
    let actual: Vec<_> = bulk.iter().filter(|l| in_scope(l)).cloned().collect();
    assert!(expected.iter().any(|l| l.starts_with("region_summaries")));
    assert!(
        expected
            .iter()
            .any(|l| l.starts_with("system_seed_summaries"))
    );
    assert_eq!(
        expected, actual,
        "bulk repairs exactly what the per-pair route computes"
    );
    Ok(())
}

// ------------------------------------------------------ scale (on demand)

/// Process CPU seconds (user + system) from /proc/self/stat; load-independent.
fn process_cpu_seconds() -> f64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    let after_name = stat.rsplit(')').next().unwrap_or("");
    let fields: Vec<&str> = after_name.split_whitespace().collect();
    // fields[11] = utime, fields[12] = stime (clock ticks, 100/s on Linux)
    let ticks = |i: usize| {
        fields
            .get(i)
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0)
    };
    (ticks(11) + ticks(12)) / 100.0
}

#[test]
#[ignore = "scale probe: cargo test phantom_scale -- --ignored --nocapture"]
fn phantom_scale_replace_and_hold_of_a_full_world() -> Result<()> {
    let f = fixture()?;
    let db = load_connection(&f.0)?;
    db.execute_batch("PRAGMA synchronous=OFF;")?;
    let (stations, types) = (1360u64, 3000u32);
    db.execute_batch("BEGIN;")?;
    for n in 0..types {
        db.execute(
            "INSERT OR IGNORE INTO market_types VALUES (?1, 1, 1, 1, 'T', 'G', 5, 1, 1, 1)",
            params![100_000 + n],
        )?;
    }
    for s in 0..stations {
        let (system, region) = (40_000_000 + (s / 2) as u32, 1 + (s % 35) as u32);
        db.execute(
            "INSERT INTO stations VALUES (?1, ?2, 20, ?3, 'S', 0.9)",
            params![70_000_000 + s, system, region],
        )?;
    }
    db.execute_batch("COMMIT;")?;
    drop(db);
    // 400,000 real seed buy rows elsewhere: hold/release must not scan them.
    let db = load_connection(&f.0)?;
    db.execute_batch("BEGIN;")?;
    for s in 0..stations {
        for k in 0..300u32 {
            db.execute(
                "INSERT OR IGNORE INTO seed_buy_orders VALUES (?1, ?2, 20, ?3, ?4, 3.0, 50, 50, 1, ?5)",
                params![
                    70_000_000 + s,
                    40_000_000 + (s / 2) as u32,
                    1 + (s % 35) as u32,
                    200_000 + k,
                    now_rfc3339()
                ],
            )?;
        }
    }
    db.execute_batch("COMMIT;")?;
    drop(db);
    let started = std::time::Instant::now();
    for s in 0..stations {
        let rows: Vec<_> = (0..84u32)
            .map(|k| {
                row(
                    100_000 + ((s as u32 * 37 + k * 11) % types),
                    3.0 + f64::from(k),
                    1000,
                )
            })
            .collect();
        replace(&f, 70_000_000 + s, "scale-1", rows)?;
    }
    println!(
        "replace {stations} stations x 84 rows: {:?}",
        started.elapsed()
    );
    let (started, cpu0) = (std::time::Instant::now(), process_cpu_seconds());
    let held = hold_seed_buy_orders_in_db(
        &f.0,
        HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: true,
            reason: None,
        },
    )?;
    println!(
        "hold ALL: {:?} cpu={:.2}s rows={}",
        started.elapsed(),
        process_cpu_seconds() - cpu0,
        held.0.rows_changed
    );
    let (started, cpu0) = (std::time::Instant::now(), process_cpu_seconds());
    hold_seed_buy_orders_in_db(
        &f.0,
        HoldSeedBuyOrdersRequest {
            station_ids: vec![],
            hold: false,
            reason: None,
        },
    )?;
    println!(
        "restore ALL: {:?} cpu={:.2}s",
        started.elapsed(),
        process_cpu_seconds() - cpu0
    );
    Ok(())
}

// ------------------------------------------- b23 C2 GetBestMarketOrders (F2, F3, F4, F14)

fn market_order(
    f: &Fixture,
    station: u64,
    system: u32,
    region: u32,
    type_id: u32,
    price: f64,
    quantity: u64,
    bid: bool,
    source: &str,
    state: &str,
) -> Result<()> {
    load_connection(&f.0)?.execute(
        "INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id,
           type_id, price, vol_entered, vol_remaining, bid, state, source, issued_at, updated_at)
         VALUES (90000001, ?1, ?2, 20, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10, ?10)",
        params![station, system, region, type_id, price, quantity, bid, state, source, now_rfc3339()],
    )?;
    Ok(())
}

fn best(
    f: &Fixture,
    region: u32,
    types: Vec<u32>,
    min_depth: f64,
) -> Result<Vec<market_common::BestMarketOrderRow>> {
    // Read-only connection: any write in the query would fail (F14).
    let connection =
        rusqlite::Connection::open_with_flags(&f.0, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    get_best_market_orders_with_connection(
        &connection,
        &market_common::GetBestMarketOrdersRequest {
            region_id: region,
            type_ids: types,
            min_depth_isk: min_depth,
        },
    )
}

#[test]
fn best_orders_count_player_and_faction_never_seed_or_phantom() -> Result<()> {
    let f = fixture()?;
    // The fixture's seed sell (34 at 5 ISK) and seed buy (36 at 4 ISK) and a phantom row never count.
    replace(&f, A, "A:1.0", vec![row(34, 50.0, 10), row(35, 60.0, 10)])?;
    let rows = best(&f, R1, vec![34, 35, 36], 0.0)?;
    assert!(
        rows.iter()
            .all(|r| r.best_bid.is_none() && r.best_ask.is_none()),
        "{rows:?}"
    );

    market_order(&f, A, S1, R1, 34, 7.0, 10, true, "player", "open")?;
    market_order(&f, A, S1, R1, 34, 8.0, 10, true, "living_economy", "open")?;
    market_order(&f, A, S1, R1, 34, 99.0, 10, true, "living_station", "open")?; // not a bid source
    market_order(&f, A, S1, R1, 34, 98.0, 10, true, "player", "closed")?;
    market_order(&f, A, S1, R1, 35, 12.0, 10, false, "living_station", "open")?;
    market_order(&f, A, S1, R1, 35, 11.0, 10, false, "player", "open")?;
    market_order(&f, A, S1, R1, 35, 1.0, 10, false, "living_economy", "open")?; // not an ask source
    let rows = best(&f, R1, vec![34, 35, 34], 0.0)?;
    assert_eq!(rows.len(), 2, "duplicates are answered once");
    assert_eq!(
        rows[0],
        market_common::BestMarketOrderRow {
            type_id: 34,
            best_bid: Some(8.0),
            best_ask: None
        }
    );
    assert_eq!(
        rows[1],
        market_common::BestMarketOrderRow {
            type_id: 35,
            best_bid: None,
            best_ask: Some(11.0)
        }
    );
    Ok(())
}

#[test]
fn best_orders_are_region_wide_and_region_bound() -> Result<()> {
    let f = fixture()?;
    market_order(&f, B, S2, R1, 37, 20.0, 10, true, "player", "open")?; // other station and system, same region
    market_order(&f, C, S3, R2, 37, 90.0, 10, true, "player", "open")?; // other region
    let rows = best(&f, R1, vec![37], 0.0)?;
    assert_eq!(rows[0].best_bid, Some(20.0));
    let rows = best(&f, R2, vec![37], 0.0)?;
    assert_eq!(rows[0].best_bid, Some(90.0));
    Ok(())
}

#[test]
fn best_orders_apply_min_depth() -> Result<()> {
    let f = fixture()?;
    market_order(&f, A, S1, R1, 38, 1_000.0, 1, true, "player", "open")?; // 1,000 ISK deep
    market_order(&f, A, S1, R1, 38, 500.0, 2_000, true, "player", "open")?; // 1,000,000 ISK deep
    let rows = best(&f, R1, vec![38], 1_000_000.0)?;
    assert_eq!(
        rows[0].best_bid,
        Some(500.0),
        "below min depth is ignored, at it counts"
    );
    let rows = best(&f, R1, vec![38], 0.0)?;
    assert_eq!(rows[0].best_bid, Some(1_000.0));
    Ok(())
}

#[test]
fn best_orders_refuse_more_than_256_types() -> Result<()> {
    let f = fixture()?;
    let error = best(&f, R1, (1..=257).collect(), 0.0).unwrap_err();
    assert!(error.to_string().contains("too_many_types"), "{error}");
    assert_eq!(best(&f, R1, (1..=256).collect(), 0.0)?.len(), 256);
    Ok(())
}
