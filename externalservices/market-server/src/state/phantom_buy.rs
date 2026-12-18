// Phantom (system-funded) seed buy orders: runtime RPCs over seed_buy_orders.
//
// A phantom row is an ordinary seed_buy_orders row whose (station_id, type_id)
// is also present in the side table phantom_seed_buy. Order ids, FillOrder and
// the JS sale saga are unchanged. Interface: docs/PHANTOM-SEED-BUY-RPC.md.
use super::*;
use market_common::{
    AdjustSeedBuyOrderRequest, AdjustSeedBuyOrderResponse, AdjustSeedBuyOrdersRequest,
    GetSeedBuyOrdersRequest, HoldSeedBuyOrdersRequest, HoldSeedBuyOrdersResponse,
    ListSeedBuyOrdersRequest, PHANTOM_SEED_SOURCE, ReplaceSeedBuyOrdersRequest,
    ReplaceSeedBuyOrdersResponse, SEEDER_SEED_SOURCE, SeedBuyOrderRow, SeedBuyRowInput,
};
use rusqlite::types::Value;
use std::sync::atomic::{AtomicU64, Ordering};

use market_common::{
    BestMarketOrderRow, GetBestMarketOrdersRequest, GetSeedBuyHoldStateResponse,
    ListPhantomSeedBuyStationsRequest, PhantomSeedBuyStationRow,
};

// Daemon-side insurance: price x quantity of one phantom row. Set from the
// runtime config at load (f64 bits); 0 disables. The JS caps are the real limit.
static MAX_ROW_VALUE_BITS: AtomicU64 = AtomicU64::new(0x41d65a0bc0000000); // 1,500,000,000.0

pub(super) fn set_max_row_value(value: f64) {
    MAX_ROW_VALUE_BITS.store(value.max(0.0).to_bits(), Ordering::Relaxed);
}

// A row worth more than this is a rare item and may hold at most
// MAX_RARE_ROW_QUANTITY units, whatever the configured bound says.
const RARE_ROW_VALUE: f64 = 25_000_000.0;
const MAX_RARE_ROW_QUANTITY: u64 = 2;

fn checked_row_value(type_id: u32, price: f64, quantity: u64) -> Result<()> {
    let cap = f64::from_bits(MAX_ROW_VALUE_BITS.load(Ordering::Relaxed));
    let value = price * quantity as f64;
    if cap > 0.0 && value > cap {
        return Err(error(
            "value_invalid",
            format!(
                "type {type_id}: price {price} x quantity {quantity} exceeds the row value limit {cap}"
            ),
        ));
    }
    if value > RARE_ROW_VALUE && quantity > MAX_RARE_ROW_QUANTITY {
        return Err(error(
            "value_too_high",
            format!(
                "type {type_id}: a row worth more than {RARE_ROW_VALUE} may hold at most {MAX_RARE_ROW_QUANTITY} units (price {price} x quantity {quantity})"
            ),
        ));
    }
    Ok(())
}

/// A world-wide (scope 0) or per-station hold flag covers the station.
fn is_held(transaction: &Transaction<'_>, station_id: u64) -> Result<bool> {
    Ok(transaction
        .prepare_cached("SELECT 1 FROM phantom_holds WHERE scope_station_id IN (0, ?1)")?
        .exists(params![station_id])?)
}

const MAX_REPLACE_ROWS: usize = 1_000;
const MAX_ADJUST_ITEMS: usize = 512;
const MAX_HOLD_STATIONS: usize = 2_000;
const MAX_GET_KEYS: usize = 10_000;
const MAX_PAGE: u32 = 10_000;
const MAX_QUANTITY: u64 = 1_000_000_000;
const MAX_PRICE: f64 = 1.0e12;
const MAX_CYCLE_ID_CHARS: usize = 128;
const RECEIPTS_PER_STATION: i64 = 8;
const ADJUSTMENT_RECEIPT_RETENTION_DAYS: i64 = 7;
// Above this many touched (region, type) books one global generation bump is
// cheaper than a write-lock round trip per book.
const GRANULAR_BOOK_INVALIDATION_LIMIT: usize = 256;
// Above this many touched (region, type) pairs summaries are rebuilt per region/system.
const BULK_REFRESH_LIMIT: usize = 1_000;
// A Hold of many stations commits this many stations per transaction and pauses between
// slices, so the single SQLite writer is never held for the whole world at once.
const HOLD_SLICE_STATIONS: usize = 100;
const HOLD_SLICE_PAUSE_MS: u64 = 20;

fn error(code: &str, message: impl std::fmt::Display) -> anyhow::Error {
    anyhow!("seed_buy:{code}: {message}")
}

/// What a committed call changed, for summary refresh and cache invalidation.
#[derive(Debug, Default)]
pub(super) struct Touched {
    pub region_types: HashSet<(u32, u32)>,
    pub system_types: HashSet<(u32, u32)>,
    pub stations: HashSet<u64>,
}

impl Touched {
    fn merge(&mut self, other: Touched) {
        self.region_types.extend(other.region_types);
        self.system_types.extend(other.system_types);
        self.stations.extend(other.stations);
    }

    fn add(&mut self, region_id: u32, solar_system_id: u32, station_id: u64, type_id: u32) {
        self.region_types.insert((region_id, type_id));
        self.system_types.insert((solar_system_id, type_id));
        self.stations.insert(station_id);
    }

    /// Per (region, type) / (system, type) refresh for ordinary calls; a whole
    /// region or system is rebuilt in one pass when a bulk Hold touches thousands
    /// of pairs (measured: the per-pair route took 34 s for 104k rows).
    fn refresh_summaries(&self, transaction: &Transaction<'_>) -> Result<()> {
        if self.region_types.len() > BULK_REFRESH_LIMIT {
            self.refresh_summaries_bulk(transaction)
        } else {
            self.refresh_summaries_per_pair(transaction)
        }
    }

    pub(super) fn refresh_summaries_per_pair(&self, transaction: &Transaction<'_>) -> Result<()> {
        for (region_id, type_id) in &self.region_types {
            refresh_region_summary_in_transaction(transaction, *region_id, *type_id)?;
        }
        for (solar_system_id, type_id) in &self.system_types {
            refresh_system_seed_summary_in_transaction(transaction, *solar_system_id, *type_id)?;
        }
        Ok(())
    }

    /// Recomputes whole regions / systems with one grouped pass each but
    /// rewrites only the touched types, so the work follows the phantom rows.
    pub(super) fn refresh_summaries_bulk(&self, transaction: &Transaction<'_>) -> Result<()> {
        let mut by_region: HashMap<u32, HashSet<u32>> = HashMap::new();
        for (region_id, type_id) in &self.region_types {
            by_region.entry(*region_id).or_default().insert(*type_id);
        }
        let now = now_rfc3339();
        for (region_id, types) in by_region {
            let rows = compute_summary_rows_for_region(transaction, region_id)?;
            // Types that no longer have any summary row are deleted; every other touched
            // type is overwritten in place (one statement instead of delete + insert).
            let present: HashSet<u32> = rows.iter().map(|row| row.type_id).collect();
            let mut delete = transaction.prepare_cached(
                "DELETE FROM region_summaries WHERE region_id = ?1 AND type_id = ?2",
            )?;
            for type_id in types.iter().filter(|type_id| !present.contains(type_id)) {
                delete.execute(params![region_id, type_id])?;
            }
            for row in rows.iter().filter(|row| types.contains(&row.type_id)) {
                put_summary_row(transaction, REGION_SUMMARY_INSERT, region_id, row, &now)?;
            }
        }
        let mut by_system: HashMap<u32, HashSet<u32>> = HashMap::new();
        for (solar_system_id, type_id) in &self.system_types {
            by_system
                .entry(*solar_system_id)
                .or_default()
                .insert(*type_id);
        }
        for (solar_system_id, types) in by_system {
            rebuild_system_seed_summaries(transaction, solar_system_id, &types)?;
        }
        Ok(())
    }
}

/// Recomputes one system with one grouped pass per side and rewrites the given
/// types' system_seed_summaries rows (the same values compute_single_system_seed_summary_row gives).
const REGION_SUMMARY_INSERT: &str = "INSERT OR REPLACE INTO region_summaries (
           region_id, type_id, best_ask_price, total_ask_quantity, best_ask_station_id,
           best_bid_price, total_bid_quantity, best_bid_station_id, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)";
const SYSTEM_SUMMARY_INSERT: &str = "INSERT OR REPLACE INTO system_seed_summaries (
           solar_system_id, type_id, best_ask_price, total_ask_quantity, best_ask_station_id,
           best_bid_price, total_bid_quantity, best_bid_station_id, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)";

/// Same rows as insert_region_summary_row / insert_system_seed_summary_row, but
/// with a cached prepared statement and one timestamp for the whole pass (the
/// stock helpers re-prepare the statement and re-format the time per row).
fn put_summary_row(
    transaction: &Transaction<'_>,
    sql: &str,
    scope_id: u32,
    row: &SummaryRow,
    now: &str,
) -> Result<()> {
    transaction.prepare_cached(sql)?.execute(params![
        scope_id,
        row.type_id,
        row.best_ask_price,
        row.total_ask_quantity,
        row.best_ask_station_id,
        row.best_bid_price,
        row.total_bid_quantity,
        row.best_bid_station_id,
        now,
    ])?;
    Ok(())
}

fn rebuild_system_seed_summaries(
    transaction: &Transaction<'_>,
    solar_system_id: u32,
    types: &HashSet<u32>,
) -> Result<()> {
    let rows: Vec<SummaryRow> = {
        let mut statement = transaction.prepare(
            "WITH sells AS (
               SELECT type_id, MIN(price) AS ask, SUM(quantity) AS ask_qty
               FROM seed_stock WHERE solar_system_id = ?1 AND quantity > 0 GROUP BY type_id
             ), sell_station AS (
               SELECT s.type_id, MIN(s.station_id) AS station_id
               FROM seed_stock s JOIN sells x ON x.type_id = s.type_id AND s.price = x.ask
               WHERE s.solar_system_id = ?1 AND s.quantity > 0 GROUP BY s.type_id
             ), buys AS (
               SELECT type_id, MAX(price) AS bid, SUM(quantity) AS bid_qty
               FROM seed_buy_orders WHERE solar_system_id = ?1 AND quantity > 0 GROUP BY type_id
             ), buy_station AS (
               SELECT s.type_id, MIN(s.station_id) AS station_id
               FROM seed_buy_orders s JOIN buys x ON x.type_id = s.type_id AND s.price = x.bid
               WHERE s.solar_system_id = ?1 AND s.quantity > 0 GROUP BY s.type_id
             ), types AS (
               SELECT type_id FROM sells UNION SELECT type_id FROM buys
             )
             SELECT types.type_id, sells.ask, COALESCE(sells.ask_qty, 0), sell_station.station_id,
                    buys.bid, COALESCE(buys.bid_qty, 0), buy_station.station_id
             FROM types
             LEFT JOIN sells ON sells.type_id = types.type_id
             LEFT JOIN sell_station ON sell_station.type_id = types.type_id
             LEFT JOIN buys ON buys.type_id = types.type_id
             LEFT JOIN buy_station ON buy_station.type_id = types.type_id
             ORDER BY types.type_id",
        )?;
        statement
            .query_map(params![solar_system_id], |row| {
                Ok(SummaryRow {
                    type_id: row.get(0)?,
                    best_ask_price: row.get(1)?,
                    total_ask_quantity: row.get(2)?,
                    best_ask_station_id: row.get(3)?,
                    best_bid_price: row.get(4)?,
                    total_bid_quantity: row.get(5)?,
                    best_bid_station_id: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let now = now_rfc3339();
    let present: HashSet<u32> = rows.iter().map(|row| row.type_id).collect();
    let mut delete = transaction.prepare_cached(
        "DELETE FROM system_seed_summaries WHERE solar_system_id = ?1 AND type_id = ?2",
    )?;
    for type_id in types.iter().filter(|type_id| !present.contains(type_id)) {
        delete.execute(params![solar_system_id, type_id])?;
    }
    for row in rows.iter().filter(|row| types.contains(&row.type_id)) {
        put_summary_row(
            transaction,
            SYSTEM_SUMMARY_INSERT,
            solar_system_id,
            row,
            &now,
        )?;
    }
    Ok(())
}

struct StationScope {
    station_id: u64,
    solar_system_id: u32,
    constellation_id: u32,
    region_id: u32,
}

fn fnv1a(text: &str, offset: u64) -> u64 {
    let mut hash = offset;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// 128-bit fingerprint (two FNV-1a passes); a retry guard, not a security hash.
fn fingerprint(text: &str) -> String {
    format!(
        "{:016x}{:016x}",
        fnv1a(text, 0xcbf2_9ce4_8422_2325),
        fnv1a(text, 0x8422_2325_cbf2_9ce4)
    )
}

fn checked_price(price: f64) -> Result<f64> {
    if !price.is_finite() || price < 0.01 || price > MAX_PRICE {
        return Err(error(
            "price_invalid",
            format!("price {price} must be finite, at least 0.01 and below {MAX_PRICE}"),
        ));
    }
    let rounded = round_isk(price);
    if rounded < 0.01 {
        return Err(error(
            "price_invalid",
            format!("price {price} rounds below 0.01"),
        ));
    }
    Ok(rounded)
}

fn checked_quantity(quantity: u64) -> Result<u64> {
    if quantity > MAX_QUANTITY {
        return Err(error(
            "quantity_invalid",
            format!("quantity {quantity} exceeds {MAX_QUANTITY}"),
        ));
    }
    Ok(quantity)
}

fn checked_cycle_id(cycle_id: &str) -> Result<String> {
    let trimmed = cycle_id.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_CYCLE_ID_CHARS {
        return Err(error(
            "invalid_request",
            format!("cycle_id must be 1..{MAX_CYCLE_ID_CHARS} characters"),
        ));
    }
    Ok(trimmed.to_string())
}

fn lookup_station(transaction: &Transaction<'_>, station_id: u64) -> Result<StationScope> {
    transaction
        .query_row(
            "SELECT solar_system_id, constellation_id, region_id FROM stations WHERE station_id = ?1",
            params![station_id],
            |row| {
                Ok(StationScope {
                    station_id,
                    solar_system_id: row.get(0)?,
                    constellation_id: row.get(1)?,
                    region_id: row.get(2)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| error("station_not_found", format!("station {station_id} not found")))
}

fn require_types(transaction: &Transaction<'_>, type_ids: &[u32]) -> Result<()> {
    let mut statement =
        transaction.prepare_cached("SELECT 1 FROM market_types WHERE type_id = ?1")?;
    let mut missing = Vec::new();
    for type_id in type_ids {
        if !statement.exists(params![type_id])? {
            missing.push(type_id.to_string());
        }
    }
    if missing.is_empty() {
        Ok(())
    } else {
        Err(error(
            "type_not_found",
            format!("unknown type ids: {}", missing.join(",")),
        ))
    }
}

fn phantom_rows_for_cycle(
    transaction: &Transaction<'_>,
    station_id: u64,
    cycle_id: &str,
) -> Result<Vec<SeedBuyRowInput>> {
    let mut statement = transaction.prepare(
        "SELECT s.type_id, s.price, s.quantity + p.held_quantity
         FROM phantom_seed_buy p
         JOIN seed_buy_orders s ON s.station_id = p.station_id AND s.type_id = p.type_id
         WHERE p.station_id = ?1 AND p.cycle_id = ?2
         ORDER BY s.type_id",
    )?;
    let rows = statement
        .query_map(params![station_id, cycle_id], |row| {
            Ok(SeedBuyRowInput {
                type_id: row.get(0)?,
                price: row.get(1)?,
                quantity: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ------------------------------------------------------------------ Replace

pub(super) fn replace_seed_buy_orders_in_db(
    database_path: &Path,
    request: ReplaceSeedBuyOrdersRequest,
) -> Result<(ReplaceSeedBuyOrdersResponse, Touched)> {
    let cycle_id = checked_cycle_id(&request.cycle_id)?;
    if request.rows.len() > MAX_REPLACE_ROWS {
        return Err(error(
            "too_many_rows",
            format!("replace request exceeds {MAX_REPLACE_ROWS} rows"),
        ));
    }
    let mut rows = Vec::with_capacity(request.rows.len());
    let mut seen = HashSet::new();
    for input in &request.rows {
        let price = checked_price(input.price)?;
        if input.quantity < 1 {
            return Err(error(
                "quantity_invalid",
                format!("type {} quantity must be at least 1", input.type_id),
            ));
        }
        let quantity = checked_quantity(input.quantity)?;
        checked_row_value(input.type_id, price, quantity)?;
        if !seen.insert(input.type_id) {
            return Err(error(
                "duplicate_type",
                format!("type {} appears twice", input.type_id),
            ));
        }
        rows.push(SeedBuyRowInput {
            type_id: input.type_id,
            price,
            quantity,
        });
    }
    rows.sort_by_key(|row| row.type_id);
    let canonical = rows
        .iter()
        .map(|row| format!("{}:{}:{}", row.type_id, row.price.to_bits(), row.quantity))
        .collect::<Vec<_>>()
        .join(";");
    let request_hash = fingerprint(&format!("{}|{canonical}", request.station_id));

    let mut connection = load_connection(database_path)?;
    let transaction = begin_write_transaction(&mut connection)?;
    let station = lookup_station(&transaction, request.station_id)?;

    let receipt = transaction
        .query_row(
            "SELECT request_hash, removed, inserted, skipped_json
             FROM seed_buy_replacements WHERE station_id = ?1 AND cycle_id = ?2",
            params![station.station_id, cycle_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, u64>(1)?,
                    row.get::<_, u64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    if let Some((recorded_hash, removed, inserted, skipped_json)) = receipt {
        if recorded_hash != request_hash {
            return Err(error(
                "cycle_id_conflict",
                format!(
                    "cycle {cycle_id} was already applied to station {} with different rows",
                    station.station_id
                ),
            ));
        }
        let response = ReplaceSeedBuyOrdersResponse {
            station_id: station.station_id,
            solar_system_id: station.solar_system_id,
            region_id: station.region_id,
            cycle_id: cycle_id.clone(),
            status: "replayed".to_string(),
            removed,
            inserted,
            skipped_real_seed: serde_json::from_str(&skipped_json)?,
            rows: phantom_rows_for_cycle(&transaction, station.station_id, &cycle_id)?,
            held: is_held(&transaction, station.station_id)?,
        };
        transaction.commit()?;
        return Ok((response, Touched::default()));
    }

    let type_ids: Vec<u32> = rows.iter().map(|row| row.type_id).collect();
    require_types(&transaction, &type_ids)?;

    let old_types: Vec<u32> = {
        let mut statement =
            transaction.prepare("SELECT type_id FROM phantom_seed_buy WHERE station_id = ?1")?;
        statement
            .query_map(params![station.station_id], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    transaction.execute(
        "DELETE FROM seed_buy_orders
         WHERE station_id = ?1
           AND type_id IN (SELECT type_id FROM phantom_seed_buy WHERE station_id = ?1)",
        params![station.station_id],
    )?;
    transaction.execute(
        "DELETE FROM phantom_seed_buy WHERE station_id = ?1",
        params![station.station_id],
    )?;

    let applied_at = now_rfc3339();
    let held = is_held(&transaction, station.station_id)?;
    let mut touched = Touched::default();
    for type_id in &old_types {
        touched.add(
            station.region_id,
            station.solar_system_id,
            station.station_id,
            *type_id,
        );
    }
    let mut skipped_real_seed = Vec::new();
    let mut inserted = 0u64;
    let mut stored = Vec::with_capacity(rows.len());
    for input in &rows {
        let occupied = transaction
            .prepare_cached("SELECT 1 FROM seed_buy_orders WHERE station_id = ?1 AND type_id = ?2")?
            .exists(params![station.station_id, input.type_id])?;
        if occupied {
            skipped_real_seed.push(input.type_id);
            continue;
        }
        insert_phantom_row(
            &transaction,
            &station,
            input.type_id,
            input.price,
            input.quantity,
            held,
            Some(&cycle_id),
            &applied_at,
        )?;
        touched.add(
            station.region_id,
            station.solar_system_id,
            station.station_id,
            input.type_id,
        );
        stored.push(input.clone());
        inserted += 1;
    }
    let removed = old_types.len() as u64;

    transaction.execute(
        "INSERT INTO seed_buy_replacements (
           station_id, cycle_id, request_hash, removed, inserted, skipped_json, reason, applied_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            station.station_id,
            cycle_id,
            request_hash,
            removed,
            inserted,
            serde_json::to_string(&skipped_real_seed)?,
            request.reason.as_deref(),
            applied_at,
        ],
    )?;
    transaction.execute(
        "DELETE FROM seed_buy_replacements
         WHERE station_id = ?1
           AND seq NOT IN (
             SELECT seq FROM seed_buy_replacements
             WHERE station_id = ?1 ORDER BY seq DESC LIMIT ?2
           )",
        params![station.station_id, RECEIPTS_PER_STATION],
    )?;
    touched.refresh_summaries(&transaction)?;
    transaction.commit()?;

    Ok((
        ReplaceSeedBuyOrdersResponse {
            station_id: station.station_id,
            solar_system_id: station.solar_system_id,
            region_id: station.region_id,
            cycle_id,
            status: "replaced".to_string(),
            removed,
            inserted,
            skipped_real_seed,
            rows: stored,
            held,
        },
        touched,
    ))
}

fn insert_phantom_row(
    transaction: &Transaction<'_>,
    station: &StationScope,
    type_id: u32,
    price: f64,
    quantity: u64,
    held: bool,
    cycle_id: Option<&str>,
    applied_at: &str,
) -> Result<()> {
    transaction
        .prepare_cached(
            "INSERT INTO seed_buy_orders (
               station_id, solar_system_id, constellation_id, region_id, type_id,
               price, quantity, initial_quantity, price_version, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)",
        )?
        .execute(params![
            station.station_id,
            station.solar_system_id,
            station.constellation_id,
            station.region_id,
            type_id,
            price,
            if held { 0 } else { quantity },
            quantity,
            applied_at,
        ])?;
    transaction
        .prepare_cached(
            "INSERT OR REPLACE INTO phantom_seed_buy (station_id, type_id, cycle_id, held_quantity)
             VALUES (?1, ?2, ?3, ?4)",
        )?
        .execute(params![
            station.station_id,
            type_id,
            cycle_id,
            if held { quantity } else { 0 }
        ])?;
    Ok(())
}

// ------------------------------------------------------------------- Adjust

struct CurrentRow {
    quantity: u64,
    held_quantity: u64,
    price: f64,
    phantom: bool,
}

fn adjustment_fingerprint(request: &AdjustSeedBuyOrderRequest) -> String {
    // Like AdjustSeedStock the price is not part of the identity: a caller that
    // restarts after a commit may legitimately recompute a different price.
    fingerprint(&format!(
        "{}|{}|{:?}|{:?}|{:?}",
        request.station_id,
        request.type_id,
        request.new_quantity,
        request.delta_quantity,
        request.reason
    ))
}

pub(super) fn adjust_seed_buy_orders_in_db(
    database_path: &Path,
    request: AdjustSeedBuyOrdersRequest,
) -> Result<(Vec<AdjustSeedBuyOrderResponse>, Touched)> {
    if request.adjustments.len() > MAX_ADJUST_ITEMS {
        return Err(error(
            "too_many_rows",
            format!("adjust request exceeds {MAX_ADJUST_ITEMS} adjustments"),
        ));
    }
    let mut connection = load_connection(database_path)?;
    let transaction = begin_write_transaction(&mut connection)?;
    // Idempotency receipts only matter for retries of a lost reply; keep a week.
    let cutoff = (OffsetDateTime::now_utc()
        - time::Duration::days(ADJUSTMENT_RECEIPT_RETENTION_DAYS))
    .format(&Rfc3339)?;
    transaction.execute(
        "DELETE FROM seed_buy_adjustments WHERE applied_at < ?1",
        params![cutoff],
    )?;
    let mut touched = Touched::default();
    let mut responses = Vec::with_capacity(request.adjustments.len());
    for item in &request.adjustments {
        responses.push(adjust_one(&transaction, item, &mut touched)?);
    }
    touched.refresh_summaries(&transaction)?;
    transaction.commit()?;
    Ok((responses, touched))
}

fn adjust_one(
    transaction: &Transaction<'_>,
    item: &AdjustSeedBuyOrderRequest,
    touched: &mut Touched,
) -> Result<AdjustSeedBuyOrderResponse> {
    if item.new_quantity.is_some() && item.delta_quantity.is_some() {
        return Err(error(
            "invalid_request",
            "adjustment cannot set both new_quantity and delta_quantity",
        ));
    }
    let adjustment_id = match item.adjustment_id.as_deref() {
        None => None,
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(error("invalid_request", "adjustment_id cannot be blank"));
            }
            Some(trimmed.to_string())
        }
    };
    let new_price = item.new_price.map(checked_price).transpose()?;
    let new_quantity = item.new_quantity.map(checked_quantity).transpose()?;
    let cycle_id = item.cycle_id.as_deref().map(checked_cycle_id).transpose()?;
    let station = lookup_station(transaction, item.station_id)?;
    require_types(transaction, &[item.type_id])?;
    let request_hash = adjustment_fingerprint(item);

    if let Some(adjustment_id) = &adjustment_id {
        let recorded = transaction
            .query_row(
                "SELECT station_id, type_id, request_hash, response_json
                 FROM seed_buy_adjustments WHERE adjustment_id = ?1",
                params![adjustment_id],
                |row| {
                    Ok((
                        row.get::<_, u64>(0)?,
                        row.get::<_, u32>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        if let Some((recorded_station, recorded_type, recorded_hash, response_json)) = recorded {
            if recorded_station != item.station_id
                || recorded_type != item.type_id
                || recorded_hash != request_hash
            {
                return Err(error(
                    "adjustment_id_conflict",
                    format!(
                        "adjustment id {adjustment_id} was already used for a different adjustment"
                    ),
                ));
            }
            let mut response: AdjustSeedBuyOrderResponse = serde_json::from_str(&response_json)?;
            response.applied = false;
            response.status = "replayed".to_string();
            return Ok(response);
        }
    }

    let response_for = |quantity: u64,
                        held_quantity: u64,
                        price: f64,
                        applied: bool,
                        status: &str,
                        source: &str| {
        AdjustSeedBuyOrderResponse {
            station_id: station.station_id,
            type_id: item.type_id,
            region_id: station.region_id,
            solar_system_id: station.solar_system_id,
            quantity,
            held_quantity,
            price,
            applied,
            status: status.to_string(),
            source: source.to_string(),
        }
    };

    let current = transaction
        .query_row(
            "SELECT s.quantity, COALESCE(p.held_quantity, 0), s.price, p.station_id IS NOT NULL
             FROM seed_buy_orders s
             LEFT JOIN phantom_seed_buy p ON p.station_id = s.station_id AND p.type_id = s.type_id
             WHERE s.station_id = ?1 AND s.type_id = ?2",
            params![item.station_id, item.type_id],
            |row| {
                Ok(CurrentRow {
                    quantity: row.get(0)?,
                    held_quantity: row.get(1)?,
                    price: row.get(2)?,
                    phantom: row.get(3)?,
                })
            },
        )
        .optional()?;

    let applied_at = now_rfc3339();
    let station_held = is_held(transaction, station.station_id)?;
    // (status, stored quantity, stored held quantity, price)
    let (outcome, final_quantity, final_held, final_price) = match current {
        Some(current) if !current.phantom => {
            return Ok(response_for(
                current.quantity,
                0,
                current.price,
                false,
                "skipped_real_seed",
                SEEDER_SEED_SOURCE,
            ));
        }
        Some(current) => {
            if item.create_only {
                return Ok(response_for(
                    current.quantity,
                    current.held_quantity,
                    current.price,
                    false,
                    "exists",
                    PHANTOM_SEED_SOURCE,
                ));
            }
            // The stock the row stands for, whether it is on the book or parked.
            let current_stock = current.quantity + current.held_quantity;
            let target_stock = match (new_quantity, item.delta_quantity) {
                (Some(quantity), _) => quantity,
                (None, Some(delta)) => i64::try_from(current_stock)
                    .ok()
                    .and_then(|quantity| quantity.checked_add(delta))
                    .filter(|quantity| *quantity >= 0)
                    .map(|quantity| quantity as u64)
                    .ok_or_else(|| error("quantity_invalid", "quantity cannot become negative"))?,
                (None, None) => current_stock,
            };
            checked_quantity(target_stock)?;
            let target_price = new_price.unwrap_or(current.price);
            checked_row_value(item.type_id, target_price, target_stock)?;
            let sets_quantity = new_quantity.is_some() || item.delta_quantity.is_some();
            // A hold flag decides where the stock sits: a held station never gets a
            // buyable row from an adjustment, so a roll cannot reopen a hold.
            let (store_quantity, store_held) = if sets_quantity {
                if station_held {
                    (0, target_stock)
                } else {
                    (target_stock, 0)
                }
            } else {
                (current.quantity, current.held_quantity)
            };
            if store_quantity == current.quantity
                && store_held == current.held_quantity
                && (target_price - current.price).abs() < 1e-9
            {
                return Ok(response_for(
                    current.quantity,
                    current.held_quantity,
                    current.price,
                    false,
                    "unchanged",
                    PHANTOM_SEED_SOURCE,
                ));
            }
            transaction.execute(
                "UPDATE seed_buy_orders
                 SET quantity = ?3,
                     initial_quantity = MAX(initial_quantity, ?6),
                     price = ?4,
                     updated_at = ?5,
                     price_version = price_version + CASE WHEN price <> ?4 THEN 1 ELSE 0 END
                 WHERE station_id = ?1 AND type_id = ?2",
                params![
                    item.station_id,
                    item.type_id,
                    store_quantity,
                    target_price,
                    applied_at,
                    target_stock
                ],
            )?;
            transaction.execute(
                "UPDATE phantom_seed_buy SET held_quantity = ?3 WHERE station_id = ?1 AND type_id = ?2",
                params![item.station_id, item.type_id, store_held],
            )?;
            ("updated", store_quantity, store_held, target_price)
        }
        None => {
            if !item.allow_create {
                return Ok(response_for(
                    0,
                    0,
                    0.0,
                    false,
                    "not_found",
                    PHANTOM_SEED_SOURCE,
                ));
            }
            let price = new_price
                .ok_or_else(|| error("price_invalid", "new_price is required to create a row"))?;
            let quantity = match (new_quantity, item.delta_quantity) {
                (Some(quantity), _) => quantity,
                (None, Some(delta)) if delta > 0 => checked_quantity(delta as u64)?,
                _ => 0,
            };
            if quantity < 1 {
                return Err(error(
                    "quantity_invalid",
                    "creating a row needs new_quantity or a positive delta_quantity",
                ));
            }
            checked_row_value(item.type_id, price, quantity)?;
            insert_phantom_row(
                transaction,
                &station,
                item.type_id,
                price,
                quantity,
                station_held,
                cycle_id.as_deref(),
                &applied_at,
            )?;
            if station_held {
                ("created", 0, quantity, price)
            } else {
                ("created", quantity, 0, price)
            }
        }
    };

    let response = response_for(
        final_quantity,
        final_held,
        final_price,
        true,
        outcome,
        PHANTOM_SEED_SOURCE,
    );
    if let Some(adjustment_id) = &adjustment_id {
        transaction.execute(
            "INSERT INTO seed_buy_adjustments (
               adjustment_id, station_id, solar_system_id, region_id, type_id,
               request_hash, response_json, applied_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                adjustment_id,
                station.station_id,
                station.solar_system_id,
                station.region_id,
                item.type_id,
                request_hash,
                serde_json::to_string(&response)?,
                applied_at,
            ],
        )?;
    }
    touched.add(
        station.region_id,
        station.solar_system_id,
        station.station_id,
        item.type_id,
    );
    Ok(response)
}

// --------------------------------------------------------------------- Hold

pub(super) fn hold_seed_buy_orders_in_db(
    database_path: &Path,
    request: HoldSeedBuyOrdersRequest,
) -> Result<(HoldSeedBuyOrdersResponse, Touched)> {
    let mut station_ids = request.station_ids.clone();
    station_ids.sort_unstable();
    station_ids.dedup();
    if station_ids.len() > MAX_HOLD_STATIONS {
        return Err(error(
            "too_many_rows",
            format!("hold request exceeds {MAX_HOLD_STATIONS} stations"),
        ));
    }
    let mut connection = load_connection(database_path)?;
    let applied_at = now_rfc3339();

    // Transaction 1: the flags. The flag is the contract: it is stored even when no
    // row is affected, and while it is set Replace/Adjust park their stock instead of
    // opening it. So a hold that is interrupted part way is still a hold for every
    // new write; calling Hold again finishes the zeroing.
    let world_hold = {
        let transaction = begin_write_transaction(&mut connection)?;
        if request.hold {
            if station_ids.is_empty() {
                transaction.execute(
                    "INSERT OR REPLACE INTO phantom_holds (scope_station_id, reason, held_at) VALUES (0, ?1, ?2)",
                    params![request.reason.as_deref(), applied_at],
                )?;
            }
            for station_id in &station_ids {
                transaction.execute(
                    "INSERT OR REPLACE INTO phantom_holds (scope_station_id, reason, held_at) VALUES (?1, ?2, ?3)",
                    params![station_id, request.reason.as_deref(), applied_at],
                )?;
            }
        } else if station_ids.is_empty() {
            transaction.execute("DELETE FROM phantom_holds", [])?;
        } else {
            for station_id in &station_ids {
                transaction.execute(
                    "DELETE FROM phantom_holds WHERE scope_station_id = ?1",
                    params![station_id],
                )?;
            }
        }
        let world_hold = transaction
            .prepare_cached("SELECT 1 FROM phantom_holds WHERE scope_station_id = 0")?
            .exists([])?;
        transaction.commit()?;
        world_hold
    };

    // Releasing a station while the world hold is still on changes nothing.
    let mut scopes: Vec<u64> = if !request.hold && world_hold {
        Vec::new()
    } else if station_ids.is_empty() {
        let mut statement =
            connection.prepare("SELECT DISTINCT station_id FROM phantom_seed_buy")?;
        statement
            .query_map([], |row| row.get::<_, u64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        station_ids.clone()
    };
    // Stations of one region (then system) end up in the same slice, so a slice
    // rebuilds a few regions' summaries instead of every region's.
    {
        let mut place = connection
            .prepare("SELECT region_id, solar_system_id FROM stations WHERE station_id = ?1")?;
        let mut keyed: Vec<((u32, u32), u64)> = Vec::with_capacity(scopes.len());
        for station_id in &scopes {
            let place = place
                .query_row(params![station_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?
                .unwrap_or((u32::MAX, u32::MAX));
            keyed.push((place, *station_id));
        }
        keyed.sort_unstable();
        scopes = keyed
            .into_iter()
            .map(|(_, station_id)| station_id)
            .collect();
    }

    // Then the rows, a slice of stations per transaction, so a whole-world hold
    // never keeps the single writer longer than a slice (fills and rolls get in
    // between). Every slice commits its rows and summaries together.
    let mut touched = Touched::default();
    let mut changed_stations = HashSet::new();
    let mut regions = HashSet::new();
    let mut rows_changed = 0u64;
    let affected_condition = if request.hold {
        "s.quantity > 0"
    } else {
        "s.quantity = 0 AND p.held_quantity > 0"
    };
    // Driven from the phantom table by primary key: the cost follows the number of
    // phantom rows, never the number of real seed buy rows.
    let select = format!(
        "SELECT s.station_id, s.solar_system_id, s.region_id, s.type_id, s.quantity, p.held_quantity
         FROM phantom_seed_buy p
         CROSS JOIN seed_buy_orders s ON s.station_id = p.station_id AND s.type_id = p.type_id
         WHERE {affected_condition} AND p.station_id = ?1"
    );
    for (slice_index, slice) in scopes.chunks(HOLD_SLICE_STATIONS).enumerate() {
        if slice_index > 0 {
            std::thread::sleep(std::time::Duration::from_millis(HOLD_SLICE_PAUSE_MS));
        }
        let transaction = begin_write_transaction(&mut connection)?;
        let mut slice_touched = Touched::default();
        {
            let mut select_statement = transaction.prepare_cached(&select)?;
            let mut set_quantity = transaction.prepare_cached(
                "UPDATE seed_buy_orders SET quantity = ?3, updated_at = ?4 WHERE station_id = ?1 AND type_id = ?2",
            )?;
            let mut set_held = transaction.prepare_cached(
                "UPDATE phantom_seed_buy SET held_quantity = ?3 WHERE station_id = ?1 AND type_id = ?2",
            )?;
            for station_id in slice {
                let affected: Vec<(u64, u32, u32, u32, u64, u64)> = select_statement
                    .query_map(params![station_id], |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (station_id, solar_system_id, region_id, type_id, quantity, held) in affected {
                    if request.hold {
                        // remember the stock, then take it off the book
                        set_held.execute(params![station_id, type_id, quantity])?;
                        set_quantity.execute(params![station_id, type_id, 0u64, applied_at])?;
                    } else {
                        set_quantity.execute(params![station_id, type_id, held, applied_at])?;
                        set_held.execute(params![station_id, type_id, 0u64])?;
                    }
                    slice_touched.add(region_id, solar_system_id, station_id, type_id);
                    changed_stations.insert(station_id);
                    regions.insert(region_id);
                    rows_changed += 1;
                }
            }
        }
        slice_touched.refresh_summaries(&transaction)?;
        transaction.commit()?;
        touched.merge(slice_touched);
    }
    Ok((
        HoldSeedBuyOrdersResponse {
            hold: request.hold,
            world_hold,
            stations: changed_stations.len() as u64,
            rows_changed,
            regions_touched: regions.len() as u64,
        },
        touched,
    ))
}

pub(super) fn get_seed_buy_hold_state_in_db(
    database_path: &Path,
) -> Result<GetSeedBuyHoldStateResponse> {
    let connection = load_connection(database_path)?;
    let mut statement = connection
        .prepare("SELECT scope_station_id FROM phantom_holds ORDER BY scope_station_id")?;
    let ids = statement
        .query_map([], |row| row.get::<_, u64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(GetSeedBuyHoldStateResponse {
        world_hold: ids.contains(&0),
        held_stations: ids.into_iter().filter(|id| *id != 0).collect(),
    })
}

pub(super) fn list_phantom_seed_buy_stations_in_db(
    database_path: &Path,
    request: ListPhantomSeedBuyStationsRequest,
) -> Result<Vec<PhantomSeedBuyStationRow>> {
    let limit = request.limit.unwrap_or(MAX_PAGE).clamp(1, MAX_PAGE);
    let connection = load_connection(database_path)?;
    let world_hold = connection
        .prepare_cached("SELECT 1 FROM phantom_holds WHERE scope_station_id = 0")?
        .exists([])?;
    let mut statement = connection.prepare(
        "SELECT s.station_id, MIN(s.region_id), COUNT(*),
                SUM(CASE WHEN s.quantity > 0 THEN 1 ELSE 0 END),
                SUM(CASE WHEN p.held_quantity > 0 THEN 1 ELSE 0 END),
                MAX(s.updated_at),
                (SELECT r.cycle_id FROM seed_buy_replacements r
                 WHERE r.station_id = s.station_id ORDER BY r.seq DESC LIMIT 1),
                EXISTS (SELECT 1 FROM phantom_holds h WHERE h.scope_station_id = s.station_id)
         FROM phantom_seed_buy p
         JOIN seed_buy_orders s ON s.station_id = p.station_id AND s.type_id = p.type_id
         WHERE s.station_id > ?1
         GROUP BY s.station_id
         ORDER BY s.station_id
         LIMIT ?2",
    )?;
    let rows = statement
        .query_map(
            params![
                i64::try_from(request.after_station_id.unwrap_or(0)).unwrap_or(i64::MAX),
                limit
            ],
            |row| {
                Ok(PhantomSeedBuyStationRow {
                    station_id: row.get(0)?,
                    region_id: row.get(1)?,
                    rows: row.get(2)?,
                    rows_live: row.get(3)?,
                    rows_held: row.get(4)?,
                    updated_at: row.get(5)?,
                    cycle_id: row.get(6)?,
                    held: world_hold || row.get::<_, bool>(7)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ------------------------------------------------- b23 C2 best player/faction orders

/// At most this many types per GetBestMarketOrders call.
pub(super) const MAX_BEST_ORDER_TYPES: usize = 256;

/// The best player/faction bid (sources player, living_economy) and ask (player,
/// living_station) of each type in one region. Reads market_orders only: seed_stock and
/// seed_buy_orders (seed and phantom rows) are never read, so they can never count.
/// One indexed lookup per type on (region_id, type_id, bid, state, price). Read-only.
pub(super) fn get_best_market_orders_with_connection(
    connection: &Connection,
    request: &GetBestMarketOrdersRequest,
) -> Result<Vec<BestMarketOrderRow>> {
    if request.type_ids.len() > MAX_BEST_ORDER_TYPES {
        return Err(error(
            "too_many_types",
            format!("best order request exceeds {MAX_BEST_ORDER_TYPES} types"),
        ));
    }
    let min_depth = if request.min_depth_isk.is_finite() {
        request.min_depth_isk.max(0.0)
    } else {
        0.0
    };
    let mut bids = connection.prepare_cached(
        "SELECT MAX(price) FROM market_orders
         WHERE region_id = ?1 AND type_id = ?2 AND bid = 1 AND state = 'open'
           AND vol_remaining > 0 AND price > 0
           AND source IN ('player', 'living_economy')
           AND vol_remaining * price >= ?3",
    )?;
    let mut asks = connection.prepare_cached(
        "SELECT MIN(price) FROM market_orders
         WHERE region_id = ?1 AND type_id = ?2 AND bid = 0 AND state = 'open'
           AND vol_remaining > 0 AND price > 0
           AND source IN ('player', 'living_station')
           AND vol_remaining * price >= ?3",
    )?;
    let mut seen = HashSet::new();
    let mut rows = Vec::with_capacity(request.type_ids.len());
    for &type_id in &request.type_ids {
        if !seen.insert(type_id) {
            continue;
        }
        let best_bid: Option<f64> = bids
            .query_row(params![request.region_id, type_id, min_depth], |row| {
                row.get(0)
            })?;
        let best_ask: Option<f64> = asks
            .query_row(params![request.region_id, type_id, min_depth], |row| {
                row.get(0)
            })?;
        rows.push(BestMarketOrderRow {
            type_id,
            best_bid,
            best_ask,
        });
    }
    Ok(rows)
}

// -------------------------------------------------------------------- Reads

const SELECT_SEED_BUY_ROW: &str = "SELECT s.station_id, s.solar_system_id, s.constellation_id,
        s.region_id, s.type_id, s.quantity, s.initial_quantity, COALESCE(p.held_quantity, 0),
        s.price, s.price_version, s.updated_at, p.station_id IS NOT NULL, p.cycle_id
     FROM seed_buy_orders s
     LEFT JOIN phantom_seed_buy p ON p.station_id = s.station_id AND p.type_id = s.type_id";

fn map_seed_buy_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SeedBuyOrderRow> {
    let phantom: bool = row.get(11)?;
    Ok(SeedBuyOrderRow {
        station_id: row.get(0)?,
        solar_system_id: row.get(1)?,
        constellation_id: row.get(2)?,
        region_id: row.get(3)?,
        type_id: row.get(4)?,
        quantity: row.get(5)?,
        initial_quantity: row.get(6)?,
        held_quantity: row.get(7)?,
        price: row.get(8)?,
        price_version: row.get(9)?,
        updated_at: row.get(10)?,
        source: if phantom {
            PHANTOM_SEED_SOURCE
        } else {
            SEEDER_SEED_SOURCE
        }
        .to_string(),
        cycle_id: row.get(12)?,
    })
}

pub(super) fn get_seed_buy_orders_in_db(
    database_path: &Path,
    request: GetSeedBuyOrdersRequest,
) -> Result<Vec<SeedBuyOrderRow>> {
    if request.keys.len() > MAX_GET_KEYS {
        return Err(error(
            "too_many_rows",
            format!("get request exceeds {MAX_GET_KEYS} keys"),
        ));
    }
    let connection = load_connection(database_path)?;
    let mut statement = connection.prepare(&format!(
        "{SELECT_SEED_BUY_ROW} WHERE s.station_id = ?1 AND s.type_id = ?2"
    ))?;
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for key in request.keys {
        if !seen.insert((key.station_id, key.type_id)) {
            continue;
        }
        if let Some(row) = statement
            .query_row(params![key.station_id, key.type_id], map_seed_buy_row)
            .optional()?
        {
            rows.push(row);
        }
    }
    Ok(rows)
}

pub(super) fn list_seed_buy_orders_in_db(
    database_path: &Path,
    request: ListSeedBuyOrdersRequest,
) -> Result<Vec<SeedBuyOrderRow>> {
    let mut conditions = vec!["(s.station_id, s.type_id) > (?, ?)".to_string()];
    let mut values: Vec<Value> = vec![
        Value::Integer(i64::try_from(request.after_station_id.unwrap_or(0)).unwrap_or(i64::MAX)),
        Value::Integer(i64::from(request.after_type_id.unwrap_or(0))),
    ];
    if let Some(station_id) = request.station_id {
        conditions.push("s.station_id = ?".to_string());
        values.push(Value::Integer(
            i64::try_from(station_id).unwrap_or(i64::MAX),
        ));
    }
    if let Some(region_id) = request.region_id {
        conditions.push("s.region_id = ?".to_string());
        values.push(Value::Integer(i64::from(region_id)));
    }
    match request.source.as_deref() {
        None => {}
        Some(PHANTOM_SEED_SOURCE) => conditions.push("p.station_id IS NOT NULL".to_string()),
        Some(SEEDER_SEED_SOURCE) => conditions.push("p.station_id IS NULL".to_string()),
        Some(other) => {
            return Err(error(
                "invalid_request",
                format!("unknown source filter {other:?}"),
            ));
        }
    }
    let limit = request.limit.unwrap_or(MAX_PAGE).clamp(1, MAX_PAGE);
    values.push(Value::Integer(i64::from(limit)));
    let sql = format!(
        "{SELECT_SEED_BUY_ROW} WHERE {} ORDER BY s.station_id, s.type_id LIMIT ?",
        conditions.join(" AND ")
    );
    let connection = load_connection(database_path)?;
    let mut statement = connection.prepare(&sql)?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values), map_seed_buy_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ------------------------------------------------------------ runtime layer

impl MarketRuntime {
    /// Same layers `adjust_seed_stocks` clears, but the system summaries use the
    /// generation fence so a reader that started before the commit cannot
    /// publish its old view afterwards.
    async fn invalidate_seed_buy_caches(&self, touched: &Touched) {
        {
            let mut cache = self.region_summaries.write().await;
            for (region_id, _) in &touched.region_types {
                cache.remove(region_id);
            }
        }
        let systems: HashSet<u32> = touched
            .system_types
            .iter()
            .map(|(system, _)| *system)
            .collect();
        for solar_system_id in systems {
            self.invalidate_system_summary_caches(solar_system_id, true)
                .await;
        }
        {
            let mut cache = self.station_summaries.write().await;
            for station_id in &touched.stations {
                cache.remove(station_id);
            }
        }
        if touched.region_types.len() > GRANULAR_BOOK_INVALIDATION_LIMIT {
            let mut generation = self.order_book_generations.write().await;
            *generation = generation.wrapping_add(1);
            self.order_books.write().await.clear();
        } else {
            for key in &touched.region_types {
                invalidate_order_book(&self.order_book_generations, &self.order_books, *key).await;
            }
        }
    }

    pub async fn replace_seed_buy_orders(
        &self,
        request: ReplaceSeedBuyOrdersRequest,
    ) -> Result<ReplaceSeedBuyOrdersResponse> {
        let database_path = self.database_path.clone();
        let (response, touched) = tokio::task::spawn_blocking(move || {
            replace_seed_buy_orders_in_db(&database_path, request)
        })
        .await
        .context("replace seed buy orders task join failed")??;
        self.invalidate_seed_buy_caches(&touched).await;
        Ok(response)
    }

    pub async fn adjust_seed_buy_orders(
        &self,
        request: AdjustSeedBuyOrdersRequest,
    ) -> Result<Vec<AdjustSeedBuyOrderResponse>> {
        let database_path = self.database_path.clone();
        let (responses, touched) = tokio::task::spawn_blocking(move || {
            adjust_seed_buy_orders_in_db(&database_path, request)
        })
        .await
        .context("adjust seed buy orders task join failed")??;
        self.invalidate_seed_buy_caches(&touched).await;
        Ok(responses)
    }

    pub async fn hold_seed_buy_orders(
        &self,
        request: HoldSeedBuyOrdersRequest,
    ) -> Result<HoldSeedBuyOrdersResponse> {
        let database_path = self.database_path.clone();
        let (response, touched) = tokio::task::spawn_blocking(move || {
            hold_seed_buy_orders_in_db(&database_path, request)
        })
        .await
        .context("hold seed buy orders task join failed")??;
        self.invalidate_seed_buy_caches(&touched).await;
        Ok(response)
    }

    pub async fn get_seed_buy_orders(
        &self,
        request: GetSeedBuyOrdersRequest,
    ) -> Result<Vec<SeedBuyOrderRow>> {
        let database_path = self.database_path.clone();
        tokio::task::spawn_blocking(move || get_seed_buy_orders_in_db(&database_path, request))
            .await
            .context("get seed buy orders task join failed")?
    }

    pub async fn list_seed_buy_orders(
        &self,
        request: ListSeedBuyOrdersRequest,
    ) -> Result<Vec<SeedBuyOrderRow>> {
        let database_path = self.database_path.clone();
        tokio::task::spawn_blocking(move || list_seed_buy_orders_in_db(&database_path, request))
            .await
            .context("list seed buy orders task join failed")?
    }

    pub async fn get_seed_buy_hold_state(&self) -> Result<GetSeedBuyHoldStateResponse> {
        let database_path = self.database_path.clone();
        tokio::task::spawn_blocking(move || get_seed_buy_hold_state_in_db(&database_path))
            .await
            .context("get seed buy hold state task join failed")?
    }

    pub async fn get_best_market_orders(
        &self,
        request: GetBestMarketOrdersRequest,
    ) -> Result<Vec<BestMarketOrderRow>> {
        let read_pool = self.read_pool.clone();
        tokio::task::spawn_blocking(move || {
            let lease = read_pool.acquire()?;
            get_best_market_orders_with_connection(lease.connection(), &request)
        })
        .await
        .context("best market orders task join failed")?
    }

    pub async fn list_phantom_seed_buy_stations(
        &self,
        request: ListPhantomSeedBuyStationsRequest,
    ) -> Result<Vec<PhantomSeedBuyStationRow>> {
        let database_path = self.database_path.clone();
        tokio::task::spawn_blocking(move || {
            list_phantom_seed_buy_stations_in_db(&database_path, request)
        })
        .await
        .context("list phantom seed buy stations task join failed")?
    }
}
