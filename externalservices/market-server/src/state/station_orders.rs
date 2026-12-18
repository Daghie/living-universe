// b26 L5: ListStationOrders, read-only. Every open row one station holds, in
// the shape GetOrders gives the client's market window: seed (NPC shop) sells,
// placed sells (player and faction), seed buys (phantom tagged) and placed buys.
//
// GetStationAsks only sums a station per type and GetOrders reads one type per
// region, so the LU Monitor's "load this station" had no read to use. Cost: four
// index range scans on (station_id, type_id, ...) over the read pool, capped
// per side; nothing is cached here (the Monitor keeps its answer a minute) and
// nothing is written. Within a type the rows keep the order book's own
// price/time order, so a station's rows of one type are exactly that type's
// book filtered to the station.
use super::*;
use serde::{Deserialize, Serialize};

pub(super) const DEFAULT_STATION_ORDER_ROWS: u32 = 2_000;
pub(super) const MAXIMUM_STATION_ORDER_ROWS: u32 = 5_000;
pub(super) const MAXIMUM_STATION_TYPE_IDS: usize = 100;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ListStationOrdersRequest {
    pub station_id: u64,
    /// Rows per side; DEFAULT_STATION_ORDER_ROWS when missing, at most MAXIMUM_STATION_ORDER_ROWS.
    #[serde(default)]
    pub limit: Option<u32>,
    /// b27: the next page of a big station, types above this ID (the last answer's next_after_type_id).
    #[serde(default)]
    pub after_type_id: Option<u32>,
    /// b27: only these items (an item search at the station), at most MAXIMUM_STATION_TYPE_IDS.
    #[serde(default)]
    pub type_ids: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListStationOrdersResponse {
    pub station_id: u64,
    pub sells: Vec<OrderRow>,
    pub buys: Vec<OrderRow>,
    /// A side held more rows than the limit; the lowest type IDs were kept.
    pub truncated: bool,
    /// b27: when truncated, where the next page starts (pass it back as after_type_id). Both sides
    /// stop at the same type, so a page never shows one side of an item without the other.
    #[serde(default)]
    pub next_after_type_id: Option<u32>,
}

fn seed_row(
    row: &rusqlite::Row<'_>,
    station_id: u64,
    bid: bool,
) -> rusqlite::Result<OrderRow> {
    let type_id = row.get::<_, u32>(0)?;
    Ok(OrderRow {
        order_id: if bid {
            seed_buy_order_id(station_id, type_id)
        } else {
            seed_sell_order_id(station_id, type_id)
        },
        price: row.get(1)?,
        vol_remaining: row.get::<_, u64>(2)?,
        type_id,
        range_value: 32_767,
        vol_entered: row.get::<_, u64>(3)?,
        min_volume: 1,
        bid,
        issued_at: row.get(4)?,
        duration_days: 3650,
        station_id,
        region_id: row.get(5)?,
        solar_system_id: row.get(6)?,
        constellation_id: row.get(7)?,
        source: "seed".to_string(),
        owner_id: None,
        seed_source: if bid && row.get::<_, bool>(8)? {
            Some(market_common::PHANTOM_SEED_SOURCE.to_string())
        } else {
            None
        },
    })
}

fn placed_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<OrderRow> {
    Ok(OrderRow {
        order_id: row.get(0)?,
        price: row.get(1)?,
        vol_remaining: row.get::<_, u64>(2)?,
        type_id: row.get(3)?,
        range_value: row.get(4)?,
        vol_entered: row.get::<_, u64>(5)?,
        min_volume: row.get::<_, u64>(6)?,
        bid: row.get(7)?,
        issued_at: row.get(8)?,
        duration_days: row.get(9)?,
        station_id: row.get(10)?,
        region_id: row.get(11)?,
        solar_system_id: row.get(12)?,
        constellation_id: row.get(13)?,
        source: row.get(14)?,
        owner_id: Some(row.get::<_, u64>(15)?),
        seed_source: None,
    })
}

// Rows of one source with after < type_id <= upto. A page reads (after, u32::MAX); an item search
// reads (type_id - 1, type_id). A plain range on type_id keeps every read on the
// (station_id, type_id, ...) index (b27 review: an "(?3 = 0 OR type_id = ?3)" filter is planned
// without its value and walked the whole station for each searched item).
pub(super) const PLACED_ROWS_SQL: &str =
    "SELECT order_id, price, vol_remaining, type_id, range_value, vol_entered, min_volume, bid,
            issued_at, duration_days, station_id, region_id, solar_system_id, constellation_id,
            source, owner_id
     FROM market_orders
     WHERE station_id = ?1 AND type_id > ?4 AND type_id <= ?5
       AND bid = ?2 AND state = 'open' AND vol_remaining > 0
     ORDER BY type_id ASC
     LIMIT ?3";
pub(super) const SEED_BUY_ROWS_SQL: &str =
    "SELECT seed_buy_orders.type_id, price, quantity, initial_quantity, updated_at, region_id,
            solar_system_id, constellation_id, phantom_seed_buy.station_id IS NOT NULL
     FROM seed_buy_orders
     LEFT JOIN phantom_seed_buy
       ON phantom_seed_buy.station_id = seed_buy_orders.station_id
      AND phantom_seed_buy.type_id = seed_buy_orders.type_id
     WHERE seed_buy_orders.station_id = ?1 AND seed_buy_orders.type_id > ?3 AND seed_buy_orders.type_id <= ?4
       AND quantity > 0
     ORDER BY seed_buy_orders.type_id ASC
     LIMIT ?2";
pub(super) const SEED_SELL_ROWS_SQL: &str =
    "SELECT type_id, price, quantity, initial_quantity, updated_at, region_id,
            solar_system_id, constellation_id, 0
     FROM seed_stock
     WHERE station_id = ?1 AND type_id > ?3 AND type_id <= ?4 AND quantity > 0
     ORDER BY type_id ASC
     LIMIT ?2";

fn placed_rows(
    connection: &Connection,
    station_id: u64,
    bid: bool,
    take: usize,
    after: u32,
    upto: u32,
) -> Result<Vec<OrderRow>> {
    let mut statement = connection.prepare_cached(PLACED_ROWS_SQL)?;
    let rows = statement
        .query_map(params![station_id, bid, take as i64, after, upto], placed_row)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn seed_rows(
    connection: &Connection,
    station_id: u64,
    bid: bool,
    take: usize,
    after: u32,
    upto: u32,
) -> Result<Vec<OrderRow>> {
    let sql = if bid { SEED_BUY_ROWS_SQL } else { SEED_SELL_ROWS_SQL };
    let mut statement = connection.prepare_cached(sql)?;
    let rows = statement
        .query_map(params![station_id, take as i64, after, upto], |row| seed_row(row, station_id, bid))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

// The order book's sort for one side, with type first.
fn sort_side(rows: &mut [OrderRow], bid: bool) {
    rows.sort_by(|left, right| {
        left.type_id
            .cmp(&right.type_id)
            .then_with(|| {
                let by_price = left
                    .price
                    .partial_cmp(&right.price)
                    .unwrap_or(std::cmp::Ordering::Equal);
                if bid { by_price.reverse() } else { by_price }
            })
            .then_with(|| compare_order_issue_times(&left.issued_at, &right.issued_at))
            .then(left.station_id.cmp(&right.station_id))
            .then(left.order_id.cmp(&right.order_id))
    });
}

// Keep whole types from the lowest type ID up, so a capped answer never shows
// half of one type's book.
fn cap_side(rows: &mut Vec<OrderRow>, limit: usize) -> bool {
    if rows.len() <= limit {
        return false;
    }
    let cut_type = rows[limit].type_id;
    let mut keep = limit;
    while keep > 0 && rows[keep - 1].type_id == cut_type {
        keep -= 1;
    }
    rows.truncate(if keep == 0 { limit } else { keep });
    true
}

pub(crate) fn query_station_orders_with_connection(
    connection: &Connection,
    request: &ListStationOrdersRequest,
) -> Result<ListStationOrdersResponse> {
    let station_id = request.station_id;
    let limit = request
        .limit
        .unwrap_or(DEFAULT_STATION_ORDER_ROWS)
        .clamp(1, MAXIMUM_STATION_ORDER_ROWS) as usize;
    // One row over the limit per source tells a full side from a capped one.
    let take = limit + 1;
    let after = request.after_type_id.unwrap_or(0);
    // An item search reads each named type on its own (each an index point lookup); a page reads
    // types above `after`.
    let mut wanted: Vec<u32> = request.type_ids.iter().copied().filter(|type_id| *type_id > 0).collect();
    wanted.sort_unstable();
    wanted.dedup();
    wanted.truncate(MAXIMUM_STATION_TYPE_IDS);
    let passes: Vec<(u32, u32)> = if wanted.is_empty() {
        vec![(after, u32::MAX)]
    } else {
        wanted.iter().map(|type_id| (type_id - 1, *type_id)).collect()
    };

    let mut sells = Vec::new();
    let mut buys = Vec::new();
    for (pass_after, upto) in passes {
        sells.extend(seed_rows(connection, station_id, false, take, pass_after, upto)?);
        sells.extend(placed_rows(connection, station_id, false, take, pass_after, upto)?);
        buys.extend(seed_rows(connection, station_id, true, take, pass_after, upto)?);
        buys.extend(placed_rows(connection, station_id, true, take, pass_after, upto)?);
    }

    sort_side(&mut sells, false);
    sort_side(&mut buys, true);
    let sells_capped = cap_side(&mut sells, limit);
    let buys_capped = cap_side(&mut buys, limit);
    let truncated = sells_capped || buys_capped;
    // One page boundary for both sides: the lower of the capped sides' last kept type.
    let mut next_after_type_id = None;
    if truncated {
        let last = |rows: &Vec<OrderRow>| rows.last().map(|row| row.type_id);
        let boundary = [
            if sells_capped { last(&sells) } else { None },
            if buys_capped { last(&buys) } else { None },
        ]
        .into_iter()
        .flatten()
        .min();
        if let Some(boundary) = boundary {
            sells.retain(|row| row.type_id <= boundary);
            buys.retain(|row| row.type_id <= boundary);
            next_after_type_id = Some(boundary);
        }
    }
    Ok(ListStationOrdersResponse {
        station_id,
        sells,
        buys,
        truncated,
        next_after_type_id,
    })
}

impl MarketRuntime {
    pub async fn list_station_orders(
        &self,
        request: ListStationOrdersRequest,
    ) -> Result<ListStationOrdersResponse> {
        let read_pool = self.read_pool.clone();
        tokio::task::spawn_blocking(move || {
            let lease = read_pool.acquire()?;
            query_station_orders_with_connection(lease.connection(), &request)
        })
        .await
        .context("list station orders task join failed")?
    }
}
