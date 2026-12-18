use std::sync::Barrier;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use super::*;

const STATION: u64 = 60_000_610;
const SYSTEM: u32 = 30_002_775;
const REGION: u32 = 10_000_033;
static FIXTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[test]
fn placement_replays_after_lost_reply_and_rejects_changed_intent() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let request: PlaceOrderRequest = serde_json::from_value(serde_json::json!({
        "idempotency_key": "faction:opening:1", "owner_id": 99, "is_corp": true,
        "station_id": STATION, "type_id": 34, "price": 5.0,
        "quantity": 20, "bid": true, "source": "living_economy"
    }))?;
    let placed = insert_order(&fixture.0, request.clone())?;
    // Each call opens a new connection, as it would after a process restart.
    let replay = insert_order(&fixture.0, request.clone())?;
    assert_eq!(placed.order_id, replay.order_id);
    let mut collision = request.clone();
    collision.quantity += 1;
    assert!(insert_order(&fixture.0, collision).is_err());
    let responses = run_concurrently(4, 3, |_, _| insert_order(&fixture.0, request.clone()))?;
    assert!(responses.iter().all(|row| row.order_id == placed.order_id));
    assert_eq!(fixture.quantity(placed.order_id)?, 20);
    let mut racing = request.clone();
    racing.idempotency_key = Some("faction:opening:first-concurrent-placement".to_string());
    let responses = run_concurrently(4, 3, |_, _| insert_order(&fixture.0, racing.clone()))?;
    assert!(
        responses
            .iter()
            .all(|row| row.order_id == responses[0].order_id)
    );
    assert_ne!(responses[0].order_id, placed.order_id);
    let connection = load_connection(&fixture.0)?;
    let count: u64 = connection.query_row(
        "SELECT COUNT(*) FROM market_placement_receipts",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 2);
    connection.execute_batch(
        "CREATE TRIGGER refuse_placement_receipt BEFORE INSERT ON market_placement_receipts
         BEGIN SELECT RAISE(ABORT, 'receipt storage refused'); END;",
    )?;
    let mut refused = request;
    refused.idempotency_key = Some("faction:refused".to_string());
    assert!(insert_order(&fixture.0, refused).is_err());
    let orders: u64 =
        connection.query_row("SELECT COUNT(*) FROM market_orders", [], |row| row.get(0))?;
    assert_eq!(
        orders, 4,
        "receipt failure must roll back the newly inserted order"
    );
    Ok(())
}

struct TestDatabase(PathBuf);

impl TestDatabase {
    fn new() -> Result<Self> {
        let unique = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let sequence = FIXTURE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let fixture = Self(std::env::temp_dir().join(format!(
            "evejs-market-transactions-{}-{unique}-{sequence}.sqlite",
            std::process::id()
        )));
        let connection = load_connection(&fixture.0).context("open isolated market fixture")?;
        connection
            .execute_batch(SCHEMA_SQL)
            .context("initialize isolated market fixture schema")?;
        connection.execute(
            "INSERT INTO stations VALUES (?1, ?2, 4, ?3, 'Test station', 0.9)",
            params![STATION, SYSTEM, REGION],
        )?;
        connection.execute_batch(
            "CREATE TABLE market_fill_receipts (
               idempotency_key TEXT PRIMARY KEY, order_id INTEGER NOT NULL,
               fill_quantity INTEGER NOT NULL, response_json TEXT NOT NULL,
               created_at TEXT NOT NULL
             );",
        )?;
        for type_id in [34, 35] {
            connection.execute(
                "INSERT INTO market_orders (
                   order_id, owner_id, station_id, solar_system_id, constellation_id, region_id,
                   type_id, price, vol_entered, vol_remaining, bid, issued_at, updated_at
                 ) VALUES (?1, 99, ?2, ?3, 4, ?4, ?5, 5.0, 1000, 1000, ?6, ?7, ?7)",
                params![
                    type_id + 8,
                    STATION,
                    SYSTEM,
                    REGION,
                    type_id,
                    i32::from(type_id == 34),
                    now_rfc3339()
                ],
            )?;
            for table in ["seed_stock", "seed_buy_orders"] {
                connection.execute(
                    &format!(
                        "INSERT INTO {table} (
                       station_id, solar_system_id, constellation_id, region_id, type_id,
                       price, quantity, initial_quantity, updated_at
                     ) VALUES (?1, ?2, 4, ?3, ?4, 5.0, 1000, 1000, ?5)"
                    ),
                    params![STATION, SYSTEM, REGION, type_id, now_rfc3339()],
                )?;
            }
        }
        Ok(fixture)
    }

    fn quantity(&self, order_id: i64) -> Result<u64> {
        let connection = load_connection(&self.0)?;
        if let Some((station, type_id)) = try_decode_seed_buy_order_id(order_id) {
            return Ok(connection.query_row(
                "SELECT quantity FROM seed_buy_orders WHERE station_id=?1 AND type_id=?2",
                params![station, type_id],
                |row| row.get(0),
            )?);
        }
        if let Some((station, type_id)) = try_decode_seed_sell_order_id(order_id) {
            return Ok(connection.query_row(
                "SELECT quantity FROM seed_stock WHERE station_id=?1 AND type_id=?2",
                params![station, type_id],
                |row| row.get(0),
            )?);
        }
        Ok(connection.query_row(
            "SELECT vol_remaining FROM market_orders WHERE order_id=?1",
            params![order_id],
            |row| row.get(0),
        )?)
    }
}

impl Drop for TestDatabase {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(PathBuf::from(format!("{}{suffix}", self.0.display())));
        }
    }
}

fn unseeded_station_order() -> Result<PlaceOrderRequest> {
    Ok(serde_json::from_value(serde_json::json!({
        "owner_id": 77, "is_corp": false, "station_id": STATION + 1,
        "type_id": 34, "price": 7.0, "quantity": 114, "bid": false,
        "station_metadata": {
            "station_id": STATION + 1, "solar_system_id": SYSTEM,
            "constellation_id": 4, "region_id": REGION,
            "station_name": "Unseeded native station", "security": 0.9
        }
    }))?)
}

#[test]
fn native_station_metadata_allows_unseeded_trade_without_overwriting_the_catalog() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let mut missing = unseeded_station_order()?;
    missing.station_metadata = None;
    assert!(insert_order(&fixture.0, missing).is_err());
    let created = insert_order(&fixture.0, unseeded_station_order()?)?;
    assert_eq!(created.station_id, STATION + 1);
    assert_eq!(created.solar_system_id, SYSTEM);
    assert_eq!(created.region_id, REGION);
    let mut conflicting = unseeded_station_order()?;
    conflicting
        .station_metadata
        .as_mut()
        .unwrap()
        .solar_system_id = SYSTEM + 1;
    let repeated = insert_order(&fixture.0, conflicting)?;
    assert_eq!(
        repeated.solar_system_id, SYSTEM,
        "existing station metadata stays authoritative"
    );
    let connection = load_connection(&fixture.0)?;
    assert_eq!(
        connection.query_row(
            "SELECT COUNT(*) FROM stations WHERE station_id=?1",
            params![STATION + 1],
            |row| row.get::<_, u64>(0)
        )?,
        1
    );
    assert_eq!(fixture.quantity(42)?, 1000, "seed stock is unchanged");
    Ok(())
}

#[test]
fn invalid_native_station_metadata_cannot_create_a_station_or_an_order() -> Result<()> {
    let fixture = TestDatabase::new()?;
    for boundary in 0..5 {
        let mut request = unseeded_station_order()?;
        let metadata = request.station_metadata.as_mut().unwrap();
        match boundary {
            0 => metadata.station_id += 1,
            1 => metadata.solar_system_id = 0,
            2 => metadata.region_id = 0,
            3 => metadata.station_name = " ".to_string(),
            _ => metadata.security = 2.0,
        }
        assert!(insert_order(&fixture.0, request).is_err());
    }
    let connection = load_connection(&fixture.0)?;
    assert_eq!(
        connection.query_row(
            "SELECT COUNT(*) FROM stations WHERE station_id=?1",
            params![STATION + 1],
            |row| row.get::<_, u64>(0)
        )?,
        0
    );
    assert_eq!(
        connection.query_row(
            "SELECT COUNT(*) FROM market_orders WHERE owner_id=77",
            [],
            |row| row.get::<_, u64>(0)
        )?,
        0
    );
    Ok(())
}

#[test]
fn station_catalog_and_order_commit_together_and_retry_after_an_interrupted_write() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let connection = load_connection(&fixture.0)?;
    connection.execute_batch("CREATE TRIGGER refuse_new_order BEFORE INSERT ON market_orders BEGIN SELECT RAISE(ABORT, 'interrupted order'); END;")?;
    assert!(insert_order(&fixture.0, unseeded_station_order()?).is_err());
    assert!(
        lookup_station_meta(&connection, STATION + 1).is_err(),
        "rolled back catalog admission"
    );
    connection.execute_batch("DROP TRIGGER refuse_new_order;")?;
    let created = insert_order(&fixture.0, unseeded_station_order()?)?;
    drop(connection);
    let fresh = load_connection(&fixture.0)?;
    assert_eq!(lookup_station_meta(&fresh, STATION + 1)?.region_id, REGION);
    assert_eq!(
        fresh.query_row(
            "SELECT vol_remaining FROM market_orders WHERE order_id=?1",
            params![created.order_id],
            |row| row.get::<_, u64>(0)
        )?,
        114
    );
    Ok(())
}

fn run_concurrently<T: Send>(
    workers: usize,
    rounds: usize,
    work: impl Fn(usize, usize) -> Result<T> + Sync,
) -> Result<Vec<T>> {
    let barrier = Barrier::new(workers);
    let results = thread::scope(|scope| {
        let work = &work;
        let barrier = &barrier;
        let handles: Vec<_> = (0..workers)
            .map(|worker| {
                scope.spawn(move || {
                    (0..rounds)
                        .map(|round| {
                            barrier.wait();
                            // Keep participating after errors so peers never strand at a barrier.
                            work(worker, round)
                                .with_context(|| format!("worker={worker} round={round}"))
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|handle| handle.join().expect("market worker panicked"))
            .collect::<Vec<_>>()
    });
    results.into_iter().collect()
}

#[test]
fn concurrent_player_and_seed_fills_and_history_preserve_all_writes() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let orders = [
        42,
        43,
        seed_buy_order_id(STATION, 34),
        seed_sell_order_id(STATION, 35),
    ];
    let rounds = 50;
    let responses = run_concurrently(4, rounds, |worker, round| {
        let response = fill_order_in_db(
            &fixture.0,
            FillOrderRequest {
                order_id: orders[worker],
                fill_quantity: 2,
                idempotency_key: Some(format!("concurrent:{worker}:{round}")),
                expected_price: None,
                keep_remaining: None,
            },
        )?;
        record_trade_in_db(
            &fixture.0,
            RecordTradeRequest {
                type_id: 34,
                price: (worker + 1) as f64,
                quantity: (worker + 1) as u64,
            },
        )?;
        Ok(response)
    })?;
    assert_eq!(responses.len(), 4 * rounds);
    assert!(
        responses
            .iter()
            .all(|response| !response.duplicate && response.filled_quantity == 2)
    );
    for order in orders {
        assert_eq!(fixture.quantity(order)?, 900);
    }
    let connection = load_connection(&fixture.0)?;
    let receipt_count: u64 =
        connection.query_row("SELECT COUNT(*) FROM market_fill_receipts", [], |row| {
            row.get(0)
        })?;
    assert_eq!(receipt_count, 200);
    let history = connection.query_row(
        "SELECT SUM(volume), SUM(order_count), SUM(avg_price * volume) / SUM(volume), MIN(low_price), MAX(high_price)
         FROM price_history WHERE type_id=34", [],
        |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?, row.get::<_, f64>(2)?, row.get::<_, f64>(3)?, row.get::<_, f64>(4)?)),
    )?;
    assert_eq!((history.0, history.1), (500, 200));
    assert!((history.2 - 3.0).abs() < 1e-10);
    assert_eq!((history.3, history.4), (1.0, 4.0));
    let region_bid: u64 = connection.query_row(
        "SELECT total_bid_quantity FROM region_summaries WHERE region_id=?1 AND type_id=34",
        params![REGION],
        |row| row.get(0),
    )?;
    let seed_ask: u64 = connection.query_row(
        "SELECT total_ask_quantity FROM system_seed_summaries WHERE solar_system_id=?1 AND type_id=35",
        params![SYSTEM], |row| row.get(0),
    )?;
    assert_eq!(region_bid, 1800);
    assert_eq!(seed_ask, 900);
    Ok(())
}

#[test]
fn concurrent_duplicate_fills_decrement_once_per_receipt() -> Result<()> {
    for order in [
        42,
        seed_buy_order_id(STATION, 34),
        seed_sell_order_id(STATION, 35),
    ] {
        let fixture = TestDatabase::new()?;
        let responses = run_concurrently(4, 25, |_, round| {
            fill_order_in_db(
                &fixture.0,
                FillOrderRequest {
                    order_id: order,
                    fill_quantity: 2,
                    idempotency_key: Some(format!("duplicate:{round}")),
                    expected_price: None,
                    keep_remaining: None,
                },
            )
        })?;
        assert_eq!(
            responses
                .iter()
                .filter(|response| !response.duplicate)
                .count(),
            25
        );
        assert_eq!(
            responses
                .iter()
                .filter(|response| response.duplicate)
                .count(),
            75
        );
        assert_eq!(fixture.quantity(order)?, 950);
        let connection = load_connection(&fixture.0)?;
        let receipts: u64 =
            connection.query_row("SELECT COUNT(*) FROM market_fill_receipts", [], |row| {
                row.get(0)
            })?;
        assert_eq!(receipts, 25);
    }
    Ok(())
}

#[test]
fn summary_failure_rolls_back_fill_and_receipt_before_retry() -> Result<()> {
    for (order, summary_table) in [
        (42, "region_summaries"),
        (43, "region_summaries"),
        (seed_buy_order_id(STATION, 34), "region_summaries"),
        (seed_buy_order_id(STATION, 34), "system_seed_summaries"),
        (seed_sell_order_id(STATION, 35), "system_seed_summaries"),
    ] {
        let fixture = TestDatabase::new()?;
        let connection = load_connection(&fixture.0)?;
        connection.execute_batch(&format!(
            "CREATE TRIGGER fail_summary BEFORE INSERT ON {summary_table}
             BEGIN SELECT RAISE(ABORT, 'test summary failure'); END;"
        ))?;
        let request = FillOrderRequest {
            order_id: order,
            fill_quantity: 3,
            idempotency_key: Some("summary-failure".to_string()),
            expected_price: None,
            keep_remaining: None,
        };
        let error = fill_order_in_db(&fixture.0, request.clone())
            .expect_err("summary and fill must commit together");
        assert!(error.to_string().contains("test summary failure"));
        assert_eq!(fixture.quantity(order)?, 1000);
        let receipts: u64 =
            connection.query_row("SELECT COUNT(*) FROM market_fill_receipts", [], |row| {
                row.get(0)
            })?;
        assert_eq!(receipts, 0);
        let summaries: u64 =
            connection.query_row("SELECT COUNT(*) FROM region_summaries", [], |row| {
                row.get(0)
            })?;
        assert_eq!(summaries, 0);
        connection.execute_batch("DROP TRIGGER fail_summary")?;
        assert!(!fill_order_in_db(&fixture.0, request.clone())?.duplicate);
        assert!(fill_order_in_db(&fixture.0, request)?.duplicate);
        assert_eq!(fixture.quantity(order)?, 997);
    }
    Ok(())
}

#[test]
fn rejected_overfill_leaves_quantity_and_receipts_unchanged() -> Result<()> {
    let fixture = TestDatabase::new()?;
    for order in [
        42,
        seed_buy_order_id(STATION, 34),
        seed_sell_order_id(STATION, 35),
    ] {
        let error = fill_order_in_db(
            &fixture.0,
            FillOrderRequest {
                order_id: order,
                fill_quantity: 1001,
                idempotency_key: Some(format!("overfill:{order}")),
                expected_price: None,
                keep_remaining: None,
            },
        )
        .expect_err("overfills must still be rejected");
        assert!(error.to_string().contains("exceeds remaining order volume"));
        assert_eq!(fixture.quantity(order)?, 1000);
    }
    let connection = load_connection(&fixture.0)?;
    let receipts: u64 =
        connection.query_row("SELECT COUNT(*) FROM market_fill_receipts", [], |row| {
            row.get(0)
        })?;
    assert_eq!(receipts, 0);
    Ok(())
}

#[test]
fn writer_lock_precedes_reads_and_busy_wait_is_bounded() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let mut first = load_connection(&fixture.0)?;
    let mut second = load_connection(&fixture.0)?;
    let timeout: u32 = second.pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
    assert_eq!(timeout, 5000);
    // Use a shorter wait for this contention test, retaining production behavior.
    second.busy_timeout(StdDuration::from_millis(20))?;
    let transaction = begin_write_transaction(&mut first)?;
    let reader = open_read_connection(
        &fixture.0,
        &ReadConnectionTuning {
            cache_size_kib: 1000,
            mmap_size_bytes: 0,
            statement_cache_capacity: 16,
        },
    )?;
    let quantity: u64 = reader.query_row(
        "SELECT vol_remaining FROM market_orders WHERE order_id=42",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(
        quantity, 1000,
        "WAL readers must remain available during a write transaction"
    );
    let error = begin_write_transaction(&mut second)
        .expect_err("writer must be reserved even before the first read");
    assert_eq!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy)
    );
    transaction.rollback()?;
    begin_write_transaction(&mut second)?.commit()?;
    assert_eq!(fixture.quantity(42)?, 1000);
    Ok(())
}

#[test]
fn concurrent_order_maintenance_preserves_quantities_and_terminal_events() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let connection = load_connection(&fixture.0)?;
    connection.execute(
        "INSERT INTO market_orders (
           order_id, owner_id, station_id, solar_system_id, constellation_id, region_id,
           type_id, price, vol_entered, vol_remaining, bid, issued_at, updated_at
         ) VALUES (44, 99, ?1, ?2, 4, ?3, 34, 5.0, 1000, 1000, 1, '2010-01-01', '2010-01-01')",
        params![STATION, SYSTEM, REGION],
    )?;
    run_concurrently(5, 25, |worker, round| {
        match worker {
            0 => {
                modify_order_in_db(
                    &fixture.0,
                    ModifyOrderRequest {
                        order_id: 42,
                        new_price: (round + 1) as f64,
                    },
                )?;
            }
            1 => {
                adjust_seed_stock_in_db(
                    &fixture.0,
                    AdjustSeedStockRequest {
                        station_id: STATION,
                        type_id: 35,
                        delta_quantity: Some(1),
                        new_quantity: None,
                        new_price: None,
                        reason: None,
                        // Living Universe's three additions to this request.
                        // adjustment_id must stay None: it is an idempotency
                        // token, so reusing one across the 25 rounds below
                        // would collapse every round after the first into a
                        // replay and the 1025 assertion would fail. The row
                        // already exists, so neither create flag applies.
                        adjustment_id: None,
                        allow_create: false,
                        create_only: false,
                    },
                )?;
            }
            2 => {
                expire_due_orders_in_db(&fixture.0, &now_rfc3339(), EXPIRY_SWEEP_BATCH_LIMIT)?;
            }
            3 => {
                cancel_order_in_db(&fixture.0, 43)?;
            }
            _ => {
                rebuild_region_summary_cache(&fixture.0, None)?;
            }
        }
        Ok(())
    })?;
    assert_eq!(fixture.quantity(seed_sell_order_id(STATION, 35))?, 1025);
    let price: f64 = connection.query_row(
        "SELECT price FROM market_orders WHERE order_id=42",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(price, 25.0);
    for (order, state) in [(43, "cancelled"), (44, "expired")] {
        let row = connection.query_row(
            "SELECT state, (SELECT COUNT(*) FROM market_order_events WHERE order_id=?1 AND event_type=?2)
             FROM market_orders WHERE order_id=?1", params![order, state],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)),
        )?;
        assert_eq!(row, (state.to_string(), 1));
    }
    Ok(())
}

async fn load_test_runtime(fixture: &TestDatabase) -> Result<MarketRuntime> {
    let connection = load_connection(&fixture.0)?;
    let manifest = MarketManifest {
        schema_version: 1,
        generated_at: now_rfc3339(),
        static_data_dir: String::new(),
        database_path: fixture.0.to_string_lossy().into_owned(),
        selection_mode: String::new(),
        selection_label: "transaction test".to_string(),
        selected_solar_system_ids: vec![SYSTEM],
        selected_solar_system_names: vec![],
        region_count: 1,
        solar_system_count: 1,
        station_count: 1,
        market_type_count: 2,
        seed_row_count: 4,
        default_quantity_per_station_type: 1000,
        seed_buy_orders_enabled: true,
        history_days_seeded: 0,
        seed_markup_percent: 0.0,
        station_jitter_percent: 0.0,
        region_jitter_percent: 0.0,
    };
    connection.execute(
        "INSERT INTO manifest VALUES (?1, ?2)",
        params![MANIFEST_KEY, serde_json::to_string(&manifest)?],
    )?;
    for type_id in [34, 35] {
        refresh_single_region_summary_row(&fixture.0, REGION, type_id)?;
        refresh_single_system_seed_summary_row(&fixture.0, SYSTEM, type_id)?;
    }
    let mut config = MarketServerConfig::default();
    config.storage.database_path = fixture.0.clone();
    config.runtime.read_connection_pool_size = 2;
    config.runtime.sqlite_mmap_size_mb = 0;
    config.runtime.preload_system_seed_summaries = true;
    config.runtime.cache_system_summaries = true;
    MarketRuntime::load(config).await
}

#[tokio::test]
async fn runtime_invalidates_cached_summaries_after_atomic_seed_fills() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    assert_eq!(
        runtime.get_region_summary(REGION).await?[0].total_bid_quantity,
        2000
    );
    runtime.get_system_summary(SYSTEM).await?;
    runtime.get_order_book(REGION, 34).await?;
    let (buy, sell) = tokio::join!(
        runtime.fill_order(FillOrderRequest {
            order_id: seed_buy_order_id(STATION, 34),
            fill_quantity: 10,
            idempotency_key: Some("runtime-buy".to_string()),
            expected_price: None,
            keep_remaining: None,
        }),
        runtime.fill_order(FillOrderRequest {
            order_id: seed_sell_order_id(STATION, 35),
            fill_quantity: 20,
            idempotency_key: Some("runtime-sell".to_string()),
            expected_price: None,
            keep_remaining: None,
        }),
    );
    assert_eq!(buy?.vol_remaining, 990);
    assert_eq!(sell?.vol_remaining, 980);
    let region = runtime.get_region_summary(REGION).await?;
    let system = runtime.get_system_summary(SYSTEM).await?;
    for summary in [&region, &system] {
        assert_eq!(
            summary
                .iter()
                .find(|row| row.type_id == 34)
                .unwrap()
                .total_bid_quantity,
            1990
        );
        assert_eq!(
            summary
                .iter()
                .find(|row| row.type_id == 35)
                .unwrap()
                .total_ask_quantity,
            1980
        );
    }
    let book = runtime.get_order_book(REGION, 34).await?;
    assert_eq!(
        book.buys
            .iter()
            .find(|row| row.order_id == seed_buy_order_id(STATION, 34))
            .unwrap()
            .vol_remaining,
        990
    );
    Ok(())
}

fn total_bid(rows: &[SummaryRow], type_id: u32) -> u64 {
    rows.iter()
        .find(|row| row.type_id == type_id)
        .unwrap()
        .total_bid_quantity
}

#[tokio::test]
async fn fill_invalidates_summary_rebuilt_during_cache_invalidation() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture)
        .await
        .context("load cache-invalidation fixture runtime")?;
    assert_eq!(
        total_bid(&runtime.get_system_summary(SYSTEM).await?, 34),
        2000
    );
    // Hold the next cache lock so the fill pauses after its first system-cache
    // invalidation, while the previous seed-summary cache is still readable.
    let station_guard = runtime.station_summaries.write().await;
    let filling_runtime = runtime.clone();
    let fill = tokio::spawn(async move {
        filling_runtime
            .fill_order(FillOrderRequest {
                order_id: seed_buy_order_id(STATION, 34),
                fill_quantity: 10,
                idempotency_key: Some("interleaved-cache-fill".to_string()),
                expected_price: None,
                keep_remaining: None,
            })
            .await
    });
    tokio::time::timeout(StdDuration::from_secs(10), async {
        while runtime.system_summaries.read().await.contains_key(&SYSTEM) {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert_eq!(
        total_bid(&runtime.get_system_summary(SYSTEM).await?, 34),
        2000
    );
    drop(station_guard);
    assert_eq!(
        fill.await?
            .context("complete interleaved cache fill")?
            .vol_remaining,
        990
    );
    assert_eq!(
        total_bid(&runtime.get_system_summary(SYSTEM).await?, 34),
        1990
    );
    assert_eq!(fixture.quantity(seed_buy_order_id(STATION, 34))?, 990);
    Ok(())
}

#[tokio::test]
async fn summary_read_started_before_fill_cannot_repopulate_invalidated_cache() -> Result<()> {
    use std::future::{Future, poll_fn};
    use std::task::Poll;

    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    // Exhaust the two read connections. The summary call can capture cached seed
    // totals but cannot finish its player-order query until after the fill.
    let first_lease = runtime.read_pool.acquire()?;
    let second_lease = runtime.read_pool.acquire()?;
    let mut summary = Box::pin(runtime.get_system_summary(SYSTEM));
    poll_fn(|cx| {
        assert!(summary.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    let fill = runtime
        .fill_order(FillOrderRequest {
            order_id: seed_buy_order_id(STATION, 34),
            fill_quantity: 10,
            idempotency_key: Some("late-summary-read".to_string()),
            expected_price: None,
            keep_remaining: None,
        })
        .await?;
    assert_eq!(fill.vol_remaining, 990);
    drop(first_lease);
    drop(second_lease);
    let old_rows = summary.await?;
    assert_eq!(
        total_bid(&old_rows, 34),
        2000,
        "the in-flight reader captured the old seed totals"
    );
    // The already-running request may finish with its earlier view, but must not
    // poison subsequent reads by publishing that view after invalidation.
    assert_eq!(
        total_bid(&runtime.get_system_summary(SYSTEM).await?, 34),
        1990
    );
    Ok(())
}

#[tokio::test]
async fn late_seed_summary_publication_cannot_restore_pre_fill_totals() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    let generation = runtime.system_summary_generation(SYSTEM).await;
    let old_rows = runtime
        .get_or_load_system_seed_summary_rows(SYSTEM)
        .await?
        .unwrap();
    assert_eq!(total_bid(&old_rows, 34), 1000);
    runtime
        .fill_order(FillOrderRequest {
            order_id: seed_buy_order_id(STATION, 34),
            fill_quantity: 10,
            idempotency_key: Some("late-seed-cache-fill".to_string()),
            expected_price: None,
            keep_remaining: None,
        })
        .await?;
    // Simulate a seed-loader result ready to publish after the fill completed.
    // This is the same publication boundary used by actual seed-cache misses.
    runtime
        .cache_system_summary_rows(&runtime.system_seed_summaries, SYSTEM, generation, old_rows)
        .await;
    assert!(
        !runtime
            .system_seed_summaries
            .read()
            .await
            .contains_key(&SYSTEM)
    );
    assert_eq!(
        total_bid(&runtime.get_system_summary(SYSTEM).await?, 34),
        1990
    );
    assert_eq!(
        total_bid(
            &runtime
                .get_or_load_system_seed_summary_rows(SYSTEM)
                .await?
                .unwrap(),
            34
        ),
        990
    );
    Ok(())
}

#[tokio::test]
async fn system_cache_invalidation_does_not_discard_unrelated_system_reads() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    let generation = runtime.system_summary_generation(SYSTEM).await;
    let rows = runtime
        .get_or_load_system_seed_summary_rows(SYSTEM)
        .await?
        .unwrap();
    runtime
        .invalidate_system_summary_caches(SYSTEM + 1, true)
        .await;
    runtime
        .cache_system_summary_rows(&runtime.system_summaries, SYSTEM, generation, rows)
        .await;
    assert!(runtime.system_summaries.read().await.contains_key(&SYSTEM));
    assert_eq!(runtime.system_summary_generation(SYSTEM).await, generation);
    Ok(())
}

#[tokio::test]
async fn late_order_book_publication_after_invalidation_is_refused() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    let key = (REGION, 34);
    let generation = *runtime.order_book_generations.read().await;
    // A miss captured this generation and read the book before the fill; its
    // publication arrives only after the fill invalidated the key.
    let old = runtime.get_order_book(REGION, 34).await?;
    runtime
        .fill_order(FillOrderRequest {
            order_id: 42,
            fill_quantity: 10,
            idempotency_key: Some("late-book-publication".to_string()),
            expected_price: None,
            keep_remaining: None,
        })
        .await?;
    assert!(
        !publish_order_book_if_current(
            &runtime.order_book_generations,
            &runtime.order_books,
            key,
            generation,
            Arc::new(old),
            16,
        )
        .await
    );
    assert!(!runtime.order_books.read().await.contains_key(&key));
    let fresh = runtime.get_order_book(REGION, 34).await?;
    let remaining = fresh
        .buys
        .iter()
        .find(|row| row.order_id == 42)
        .unwrap()
        .vol_remaining;
    assert_eq!(remaining, 990);
    Ok(())
}

#[tokio::test]
async fn order_book_guard_retains_no_per_type_write_history_and_keeps_unrelated_cached_books()
-> Result<()> {
    let fixture = TestDatabase::new()?;
    let runtime = load_test_runtime(&fixture).await?;
    let old = runtime.get_order_book(REGION, 34).await?;
    let generation = *runtime.order_book_generations.read().await;
    for type_id in 100_000..110_000 {
        invalidate_order_book(
            &runtime.order_book_generations,
            &runtime.order_books,
            (REGION, type_id),
        )
        .await;
    }
    assert_eq!(
        *runtime.order_book_generations.read().await,
        generation + 10_000
    );
    assert_eq!(runtime.order_books.read().await.len(), 1);
    assert!(runtime.order_books.read().await.contains_key(&(REGION, 34)));
    assert!(
        !publish_order_book_if_current(
            &runtime.order_book_generations,
            &runtime.order_books,
            (REGION, 34),
            generation,
            Arc::new(old),
            16,
        )
        .await
    );
    Ok(())
}

#[test]
fn priced_fill_rejects_repriced_or_closed_orders_before_moving_quantity() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let fill = |order_id: i64, expected: Option<f64>, key: String| {
        fill_order_in_db(
            &fixture.0,
            FillOrderRequest {
                order_id,
                fill_quantity: 10,
                idempotency_key: Some(key),
                expected_price: expected,
                keep_remaining: None,
            },
        )
    };
    for order_id in [
        43,
        seed_sell_order_id(STATION, 35),
        seed_buy_order_id(STATION, 34),
    ] {
        let error = fill(order_id, Some(5.5), format!("repriced:{order_id}"))
            .expect_err("a quote that no longer matches must not fill");
        assert!(error.to_string().contains("fill price changed"));
        assert_eq!(fixture.quantity(order_id)?, 1000);
        let committed = fill(order_id, Some(5.0), format!("quoted:{order_id}"))?;
        assert_eq!(
            (committed.filled_quantity, committed.vol_remaining),
            (10, 990)
        );
        assert_eq!(committed.price, 5.0);
    }
    load_connection(&fixture.0)?.execute(
        "UPDATE market_orders SET state = 'cancelled' WHERE order_id = 43",
        [],
    )?;
    let error = fill(43, Some(5.0), "closed".to_string())
        .expect_err("a closed order must reject a priced fill");
    assert!(error.to_string().contains("is not open"));
    assert_eq!(fixture.quantity(43)?, 990);
    // Unpriced player fills keep their existing zero-quantity answer.
    let unpriced = fill(43, None, "unpriced-closed".to_string())?;
    assert_eq!(unpriced.filled_quantity, 0);
    Ok(())
}

#[tokio::test]
async fn faction_expiry_batches_through_its_due_index_after_player_orders() -> Result<()> {
    let fixture = TestDatabase::new()?;
    // The runtime schema swaps LU's faction expiry index for a due-order one, as 261108.1
    // does for player orders.
    ensure_runtime_schema(Arc::new(fixture.0.clone())).await?;
    {
        let connection = load_connection(&fixture.0)?;
        connection.execute(
            "UPDATE market_orders SET source = 'living_economy', duration_days = 1,
               issued_at = '2026-01-01T00:00:00Z' WHERE order_id = 42",
            [],
        )?;
        connection.execute(
            "UPDATE market_orders SET source = 'player', duration_days = 1,
               issued_at = '2026-01-05T00:00:00Z' WHERE order_id = 43",
            [],
        )?;
        let old_index: u64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'idx_market_orders_faction_expiry'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(old_index, 0);
        let plan = connection
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT order_id FROM market_orders
                 WHERE state = 'open'
                   AND source IN ('living_station', 'living_economy')
                   AND datetime(issued_at, '+' || duration_days || ' days') <= datetime(?1)
                 ORDER BY datetime(issued_at, '+' || duration_days || ' days'), order_id
                 LIMIT ?2",
            )?
            .query_map(params!["2026-02-01T00:00:00Z", 1], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            plan,
            vec!["SEARCH market_orders USING INDEX idx_market_orders_faction_due (<expr><?)"]
        );
    }
    let ids = |orders: Vec<OwnerOrderRow>| -> Vec<i64> {
        orders.iter().map(|order| order.order_id as i64).collect()
    };
    let as_of = "2026-02-01T00:00:00Z";
    // Player orders take the batch first; a full batch leaves the faction order for the next.
    assert_eq!(ids(expire_due_orders_in_db(&fixture.0, as_of, 1)?), vec![43]);
    assert_eq!(ids(expire_due_orders_in_db(&fixture.0, as_of, 1)?), vec![42]);
    assert!(expire_due_orders_in_db(&fixture.0, as_of, 1)?.is_empty());
    Ok(())
}

#[test]
fn faction_orders_expire_once_like_player_orders() -> Result<()> {
    let fixture = TestDatabase::new()?;
    {
        let connection = load_connection(&fixture.0)?;
        connection.execute(
            "UPDATE market_orders SET source = 'living_economy', duration_days = 30,
               issued_at = '2026-01-01T00:00:00Z' WHERE order_id = 42",
            [],
        )?;
        connection.execute(
            "UPDATE market_orders SET source = 'living_station', duration_days = 30,
               issued_at = '2026-01-02T00:00:00Z' WHERE order_id = 43",
            [],
        )?;
    }
    assert!(expire_due_orders_in_db(&fixture.0, "2026-01-30T23:59:59Z", EXPIRY_SWEEP_BATCH_LIMIT)?.is_empty());
    let bid = expire_due_orders_in_db(&fixture.0, "2026-01-31T00:00:00Z", EXPIRY_SWEEP_BATCH_LIMIT)?;
    assert_eq!(
        bid.iter().map(|row| row.order_id).collect::<Vec<_>>(),
        vec![42]
    );
    assert_eq!(bid[0].source, "living_economy");
    let ask = expire_due_orders_in_db(&fixture.0, "2026-02-01T00:00:01Z", EXPIRY_SWEEP_BATCH_LIMIT)?;
    assert_eq!(
        ask.iter().map(|row| row.order_id).collect::<Vec<_>>(),
        vec![43]
    );
    assert!(expire_due_orders_in_db(&fixture.0, "2026-03-01T00:00:00Z", EXPIRY_SWEEP_BATCH_LIMIT)?.is_empty());
    let connection = load_connection(&fixture.0)?;
    let events: u64 = connection.query_row(
        "SELECT COUNT(*) FROM market_order_events WHERE event_type = 'expired'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(events, 2);
    // Expiry never touches finite seed rows or their quantities.
    assert_eq!(fixture.quantity(seed_sell_order_id(STATION, 35))?, 1000);
    Ok(())
}

#[test]
fn order_book_rows_name_the_owner_of_placed_orders_only() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let connection = load_connection(&fixture.0)?;
    let book = query_order_book_rows_with_connection(&connection, REGION, 35)?;
    let placed = book.sells.iter().find(|row| row.order_id == 43).unwrap();
    assert_eq!(placed.owner_id, Some(99));
    assert_eq!(serde_json::to_value(placed)?["owner_id"], 99);
    let seed = book.sells.iter().find(|row| row.source == "seed").unwrap();
    assert_eq!(seed.owner_id, None);
    assert!(serde_json::to_value(seed)?.get("owner_id").is_none());
    Ok(())
}

// Plan C (b24): the players' quarter on a seed sell row is held by the daemon itself.
// The floor check and the decrement share one write transaction, so a player fill
// between a faction's quote and its fill can never leave less than `keep_remaining`.
fn floor_fill(
    fixture: &TestDatabase,
    order_id: i64,
    quantity: u64,
    keep: Option<u64>,
    key: &str,
) -> Result<FillOrderResponse> {
    fill_order_in_db(
        &fixture.0,
        FillOrderRequest {
            order_id,
            fill_quantity: quantity,
            idempotency_key: Some(key.to_string()),
            expected_price: Some(5.0),
            keep_remaining: keep,
        },
    )
}

fn receipt_count(fixture: &TestDatabase) -> Result<u64> {
    Ok(load_connection(&fixture.0)?.query_row(
        "SELECT COUNT(*) FROM market_fill_receipts",
        [],
        |row| row.get(0),
    )?)
}

#[test]
fn seed_reserve_floor_refuses_a_fill_into_the_players_quarter_before_moving_quantity() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let seed = seed_sell_order_id(STATION, 35);
    let error = floor_fill(&fixture, seed, 751, Some(250), "floor:over")
        .expect_err("a fill that leaves 249 of a 250 floor must be refused");
    assert!(error.to_string().contains("reserve floor"), "{error}");
    assert_eq!(fixture.quantity(seed)?, 1000);
    assert_eq!(receipt_count(&fixture)?, 0, "a refusal writes no receipt");
    let exact = floor_fill(&fixture, seed, 750, Some(250), "floor:exact")?;
    assert_eq!((exact.filled_quantity, exact.vol_remaining), (750, 250));
    let error = floor_fill(&fixture, seed, 1, Some(250), "floor:after")
        .expect_err("a row at its floor sells nothing more to a faction");
    assert!(error.to_string().contains("reserve floor"));
    assert_eq!(fixture.quantity(seed)?, 250);
    // Players are never limited: a fill without the field may take the quarter.
    let player = floor_fill(&fixture, seed, 250, None, "floor:player")?;
    assert_eq!((player.vol_remaining, player.state.as_str()), (0, "filled"));
    let zero = floor_fill(&fixture, seed_sell_order_id(STATION, 34), 1000, Some(0), "floor:zero")?;
    assert_eq!(zero.vol_remaining, 0, "keep 0 is the old behaviour");
    Ok(())
}

#[test]
fn seed_reserve_floor_replays_a_committed_fill_after_the_row_fell_below_it() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let seed = seed_sell_order_id(STATION, 35);
    let first = floor_fill(&fixture, seed, 700, Some(250), "floor:replay")?;
    assert_eq!(first.vol_remaining, 300);
    floor_fill(&fixture, seed, 200, None, "floor:replay-player")?;
    // A lost reply retried after a player bought: the committed fill answers again, once.
    let replay = floor_fill(&fixture, seed, 700, Some(250), "floor:replay")?;
    assert!(replay.duplicate);
    assert_eq!(replay.filled_quantity, 700);
    assert_eq!(fixture.quantity(seed)?, 100);
    Ok(())
}

#[test]
fn seed_reserve_floor_is_refused_on_rows_that_are_not_seed_sells() -> Result<()> {
    let fixture = TestDatabase::new()?;
    for order in [43, seed_buy_order_id(STATION, 34)] {
        let error = floor_fill(&fixture, order, 10, Some(1), &format!("floor:other:{order}"))
            .expect_err("a floor on a player or seed buy row is a caller error");
        assert!(error.to_string().contains("seed sell orders only"), "{error}");
        assert_eq!(fixture.quantity(order)?, 1000);
    }
    assert_eq!(receipt_count(&fixture)?, 0);
    Ok(())
}

#[test]
fn seed_reserve_floor_holds_under_racing_player_and_faction_fills() -> Result<()> {
    let seed = seed_sell_order_id(STATION, 35);
    for round in 0..20 {
        // Two faction fills of 500 with a 250 floor: exactly one fits.
        let fixture = TestDatabase::new()?;
        let barrier = Barrier::new(2);
        let results = thread::scope(|scope| {
            let handles: Vec<_> = (0..2)
                .map(|worker| {
                    let (fixture, barrier) = (&fixture, &barrier);
                    scope.spawn(move || {
                        barrier.wait();
                        floor_fill(fixture, seed, 500, Some(250), &format!("race:{round}:{worker}"))
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().expect("fill worker panicked")).collect::<Vec<_>>()
        });
        let committed = results.iter().filter(|r| r.is_ok()).count();
        assert_eq!(committed, 1, "round {round}: exactly one faction fill fits above the floor");
        assert!(results.iter().filter_map(|r| r.as_ref().err())
            .all(|e| e.to_string().contains("reserve floor")));
        assert_eq!(fixture.quantity(seed)?, 500);
        assert_eq!(receipt_count(&fixture)?, 1);

        // A player fill of 400 races a faction fill of 500 (floor 250): whichever goes
        // first, the faction never takes the row under 250 and the player is never refused.
        let fixture = TestDatabase::new()?;
        let barrier = Barrier::new(2);
        let (player, faction) = thread::scope(|scope| {
            let (f, b) = (&fixture, &barrier);
            let player = scope.spawn(move || {
                b.wait();
                floor_fill(f, seed, 400, None, &format!("mixed:{round}:player"))
            });
            let faction = scope.spawn(move || {
                b.wait();
                floor_fill(f, seed, 500, Some(250), &format!("mixed:{round}:faction"))
            });
            (player.join().expect("player panicked"), faction.join().expect("faction panicked"))
        });
        let player = player?;
        assert_eq!(player.filled_quantity, 400);
        match faction {
            Ok(fill) => {
                assert!(fill.vol_remaining >= 250, "faction fill left {}", fill.vol_remaining);
                assert_eq!(fixture.quantity(seed)?, 100);
            }
            Err(error) => {
                assert!(error.to_string().contains("reserve floor"), "{error}");
                assert_eq!(fixture.quantity(seed)?, 600);
            }
        }
    }
    Ok(())
}

#[test]
fn a_fill_request_from_older_game_code_has_no_floor_and_fills_as_before() -> Result<()> {
    // Older game code sends no keep_remaining: it must parse as "no floor" and sell the whole pile.
    let fixture = TestDatabase::new()?;
    let seed = seed_sell_order_id(STATION, 35);
    let request: FillOrderRequest = serde_json::from_value(serde_json::json!({
        "order_id": seed.to_string(),
        "fill_quantity": 1000,
        "idempotency_key": "old-game-code",
        "expected_price": 5.0,
    }))?;
    assert_eq!(request.keep_remaining, None);
    let fill = fill_order_in_db(&fixture.0, request)?;
    assert_eq!((fill.filled_quantity, fill.vol_remaining), (1000, 0));
    assert_eq!(fixture.quantity(seed)?, 0);
    Ok(())
}

// LU (Standard Market seal): with another connection holding the file open, as the daemon's read pool
// does, a write leaves frames in the -wal file; CheckpointWal folds them into the main file and
// truncates the -wal to 0 bytes, and the data stays readable.
#[test]
fn checkpoint_wal_truncates_the_wal_while_the_file_stays_open() -> Result<()> {
    let fixture = TestDatabase::new()?;
    let wal_path = PathBuf::from(format!("{}-wal", fixture.0.display()));
    let held_open = load_connection(&fixture.0)?;
    held_open.execute("UPDATE market_orders SET price = price + 1.0", [])?;
    assert!(
        std::fs::metadata(&wal_path)?.len() > 0,
        "the write is in the -wal file"
    );
    let result = checkpoint_wal_in_db(&fixture.0)?;
    assert_eq!(result["busy"], 0, "{result}");
    assert_eq!(result["wal_bytes"], 0, "{result}");
    assert_eq!(std::fs::metadata(&wal_path)?.len(), 0);
    let price: f64 = held_open.query_row(
        "SELECT price FROM market_orders ORDER BY order_id LIMIT 1",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(price, 6.0);
    Ok(())
}
