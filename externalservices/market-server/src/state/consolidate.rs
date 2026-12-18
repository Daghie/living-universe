// LU one-station-per-system (owner order 26/28 Nov 2026): ConsolidateStations, the one-time move.
// Plan: internal-docs/briefs/PLAN-market-one-station-20261128.md section 3.
//
// The server sends `moves` (non-main station -> the SAME system's main station, from the faction catalog).
// In ONE write transaction, per move:
//   * seed_stock: a row at the old station merges into the main station's row of the same type (quantity and
//     initial_quantity add up, price = the lower ask, price_version = the higher) or is re-keyed when the main
//     station has none. Nothing is lost: the best ask of a system already existed somewhere in it.
//   * seed_buy_orders: a PHANTOM row (tagged in phantom_seed_buy) is deleted, the server re-rolls phantom bids
//     only at main stations. Any other seed bid merges the same way (quantity adds up, price = the higher bid);
//     one that meets a phantom row at the main station stays where it is (counted in `skipped`).
//   * market_orders: never written. Player orders are untouched by rule; faction rows (living_station /
//     living_economy) are named in custody rows the server owns, so they are only COUNTED (`faction_orders_off_main`).
// Idempotent: the work is a pure function of the rows still at non-main stations, so a second run moves 0.
// A move whose two stations are not in the same solar system is refused (counted), never applied.
use super::*;
use market_common::STARTER_SEED_REMOVAL_KEY;
use serde::{Deserialize, Serialize};

pub const ONE_STATION_MOVE_KEY: &str = "one_station_move";
pub const MAXIMUM_MOVES: usize = 8_192;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StationMove {
    pub from_station_id: u64,
    pub to_station_id: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConsolidateStationsRequest {
    #[serde(default)]
    pub moves: Vec<StationMove>,
    /// Count what a real run would do; write nothing.
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConsolidateStationsResponse {
    pub dry_run: bool,
    /// The database does not positively identify itself as LU's own Standard Market: nothing was read
    /// or written (owner, 17 Dec 2026: a foreign seed keeps its stations exactly as installed).
    #[serde(default)]
    pub foreign_seed: bool,
    /// Rows that changed (re-keyed, merged or deleted). 0 on a repeated run.
    pub moved: u64,
    pub seed_stock_rekeyed: u64,
    pub seed_stock_merged: u64,
    pub seed_buy_rekeyed: u64,
    pub seed_buy_merged: u64,
    pub phantom_cleared: u64,
    /// Open faction rows still at a non-main station (not written; the server withdraws them itself).
    pub faction_orders_off_main: u64,
    /// Of those, open faction ASKS (living_station, sell side): they run to expiry and are not moved.
    #[serde(default)]
    pub faction_asks_off_main: u64,
    pub refused_moves: u64,
    pub skipped: u64,
    pub summaries_refreshed: u64,
}

struct Place {
    system: u32,
    constellation: u32,
    region: u32,
}

fn place_of(connection: &Connection, station_id: u64) -> Result<Option<Place>> {
    Ok(connection
        .query_row(
            "SELECT solar_system_id, constellation_id, region_id FROM stations WHERE station_id = ?1",
            params![station_id],
            |row| {
                Ok(Place {
                    system: row.get(0)?,
                    constellation: row.get(1)?,
                    region: row.get(2)?,
                })
            },
        )
        .optional()?)
}

/// LU's own seed is identified POSITIVELY: the `starter_seed_removal` manifest row that `market-seederv3
/// strip-orders` writes into every LU Standard Market, with source "lu-standard-market". No row, another
/// source, another status or unreadable JSON all mean "foreign": leave it alone. A database that already
/// holds LU's own `one_station_move` receipt (and no marker row) is LU-managed too.
fn is_lu_own_seed(connection: &Connection) -> Result<bool> {
    let value: Option<String> = connection
        .query_row(
            "SELECT value FROM manifest WHERE key = ?1",
            params![STARTER_SEED_REMOVAL_KEY],
            |row| row.get(0),
        )
        .optional()?;
    let Some(value) = value else {
        // A market LU already moved (the receipt is written only after a real LU move) stays LU-managed:
        // the owner's played market never carried the strip-orders marker.
        let moved: Option<String> = connection
            .query_row(
                "SELECT value FROM manifest WHERE key = ?1",
                params![ONE_STATION_MOVE_KEY],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(moved.is_some());
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&value) else { return Ok(false) };
    Ok(json.get("source").and_then(|v| v.as_str()) == Some("lu-standard-market")
        && json.get("status").and_then(|v| v.as_str()) == Some("removed"))
}

pub(super) fn consolidate_with_connection(
    connection: &mut Connection,
    request: &ConsolidateStationsRequest,
) -> Result<ConsolidateStationsResponse> {
    if request.moves.len() > MAXIMUM_MOVES {
        bail!("consolidate stations request exceeds {MAXIMUM_MOVES} moves");
    }
    let mut response = ConsolidateStationsResponse {
        dry_run: request.dry_run,
        ..Default::default()
    };
    if !is_lu_own_seed(connection)? {
        response.foreign_seed = true;
        return Ok(response);
    }
    let transaction = begin_write_transaction(connection)?;
    let now = now_rfc3339();
    let mut region_keys = HashSet::<(u32, u32)>::new();
    let mut system_keys = HashSet::<(u32, u32)>::new();
    for step in &request.moves {
        let (from, to) = (step.from_station_id, step.to_station_id);
        let (Some(origin), Some(target)) = (place_of(&transaction, from)?, place_of(&transaction, to)?)
        else {
            response.refused_moves += 1;
            continue;
        };
        if from == to || origin.system != target.system {
            response.refused_moves += 1;
            continue;
        }
        response.faction_orders_off_main += transaction.query_row(
            "SELECT COUNT(*) FROM market_orders
             WHERE station_id = ?1 AND state = 'open' AND source IN ('living_station', 'living_economy')",
            params![from],
            |row| row.get::<_, u64>(0),
        )?;

        response.faction_asks_off_main += transaction.query_row(
            "SELECT COUNT(*) FROM market_orders
             WHERE station_id = ?1 AND state = 'open' AND bid = 0 AND source = 'living_station'",
            params![from],
            |row| row.get::<_, u64>(0),
        )?;

        // Seed stock (sell side): merge or re-key, then drop the old rows.
        let stock: Vec<(u32, f64, i64, i64, i64)> = {
            let mut statement = transaction.prepare(
                "SELECT type_id, price, quantity, initial_quantity, price_version
                 FROM seed_stock WHERE station_id = ?1",
            )?;
            statement
                .query_map(params![from], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
                })?
                .collect::<rusqlite::Result<_>>()?
        };
        for (type_id, price, quantity, initial, version) in stock {
            let held: Option<(f64, i64, i64, i64)> = transaction
                .query_row(
                    "SELECT price, quantity, initial_quantity, price_version FROM seed_stock
                     WHERE station_id = ?1 AND type_id = ?2",
                    params![to, type_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            if !request.dry_run {
                match held {
                    Some((p, q, i, v)) => {
                        transaction.execute(
                            "UPDATE seed_stock SET price = ?3, quantity = ?4, initial_quantity = ?5,
                               price_version = ?6, updated_at = ?7
                             WHERE station_id = ?1 AND type_id = ?2",
                            params![to, type_id, p.min(price), q + quantity, i + initial, v.max(version), now],
                        )?;
                    }
                    None => {
                        transaction.execute(
                            "INSERT INTO seed_stock (station_id, solar_system_id, constellation_id, region_id,
                               type_id, price, quantity, initial_quantity, price_version, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                            params![to, target.system, target.constellation, target.region, type_id,
                                    price, quantity, initial, version, now],
                        )?;
                    }
                }
                transaction.execute(
                    "DELETE FROM seed_stock WHERE station_id = ?1 AND type_id = ?2",
                    params![from, type_id],
                )?;
            }
            if held.is_some() {
                response.seed_stock_merged += 1;
            } else {
                response.seed_stock_rekeyed += 1;
            }
            region_keys.insert((origin.region, type_id));
            system_keys.insert((origin.system, type_id));
        }

        // Seed bids (buy side): phantom rows are cleared, plain rows merge or re-key.
        let bids: Vec<(u32, f64, i64, i64, i64, bool)> = {
            let mut statement = transaction.prepare(
                "SELECT s.type_id, s.price, s.quantity, s.initial_quantity, s.price_version,
                        p.station_id IS NOT NULL
                 FROM seed_buy_orders s
                 LEFT JOIN phantom_seed_buy p ON p.station_id = s.station_id AND p.type_id = s.type_id
                 WHERE s.station_id = ?1",
            )?;
            statement
                .query_map(params![from], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))
                })?
                .collect::<rusqlite::Result<_>>()?
        };
        for (type_id, price, quantity, initial, version, phantom) in bids {
            if phantom {
                if !request.dry_run {
                    // The AFTER DELETE trigger drops the phantom tag with the row.
                    transaction.execute(
                        "DELETE FROM seed_buy_orders WHERE station_id = ?1 AND type_id = ?2",
                        params![from, type_id],
                    )?;
                }
                response.phantom_cleared += 1;
            } else {
                let held: Option<(f64, i64, i64, i64, bool)> = transaction
                    .query_row(
                        "SELECT s.price, s.quantity, s.initial_quantity, s.price_version,
                                p.station_id IS NOT NULL
                         FROM seed_buy_orders s
                         LEFT JOIN phantom_seed_buy p ON p.station_id = s.station_id AND p.type_id = s.type_id
                         WHERE s.station_id = ?1 AND s.type_id = ?2",
                        params![to, type_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                    )
                    .optional()?;
                if matches!(held, Some((_, _, _, _, true))) {
                    response.skipped += 1;
                    continue;
                }
                if !request.dry_run {
                    match held {
                        Some((p, q, i, v, _)) => {
                            transaction.execute(
                                "UPDATE seed_buy_orders SET price = ?3, quantity = ?4, initial_quantity = ?5,
                                   price_version = ?6, updated_at = ?7
                                 WHERE station_id = ?1 AND type_id = ?2",
                                params![to, type_id, p.max(price), q + quantity, i + initial, v.max(version), now],
                            )?;
                        }
                        None => {
                            transaction.execute(
                                "INSERT INTO seed_buy_orders (station_id, solar_system_id, constellation_id,
                                   region_id, type_id, price, quantity, initial_quantity, price_version, updated_at)
                                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                                params![to, target.system, target.constellation, target.region, type_id,
                                        price, quantity, initial, version, now],
                            )?;
                        }
                    }
                    transaction.execute(
                        "DELETE FROM seed_buy_orders WHERE station_id = ?1 AND type_id = ?2",
                        params![from, type_id],
                    )?;
                }
                if held.is_some() {
                    response.seed_buy_merged += 1;
                } else {
                    response.seed_buy_rekeyed += 1;
                }
            }
            region_keys.insert((origin.region, type_id));
            system_keys.insert((origin.system, type_id));
        }
    }
    response.moved = response.seed_stock_rekeyed
        + response.seed_stock_merged
        + response.seed_buy_rekeyed
        + response.seed_buy_merged
        + response.phantom_cleared;

    if request.dry_run || response.moved == 0 {
        // Nothing to write; dropping the transaction rolls back the (empty) work.
        return Ok(response);
    }
    for (region_id, type_id) in &region_keys {
        transaction.execute(
            "DELETE FROM region_summaries WHERE region_id = ?1 AND type_id = ?2",
            params![region_id, type_id],
        )?;
        if let Some(row) = compute_single_summary_row_for_region(&transaction, *region_id, *type_id)? {
            insert_region_summary_row(&transaction, *region_id, &row)?;
        }
        response.summaries_refreshed += 1;
    }
    for (system_id, type_id) in &system_keys {
        transaction.execute(
            "DELETE FROM system_seed_summaries WHERE solar_system_id = ?1 AND type_id = ?2",
            params![system_id, type_id],
        )?;
        if let Some(row) = compute_single_system_seed_summary_row(&transaction, *system_id, *type_id)? {
            insert_system_seed_summary_row(&transaction, *system_id, &row)?;
        }
        response.summaries_refreshed += 1;
    }
    transaction.execute(
        "INSERT OR REPLACE INTO manifest (key, value) VALUES (?1, ?2)",
        params![ONE_STATION_MOVE_KEY, serde_json::to_string(&response)?],
    )?;
    transaction.commit()?;
    Ok(response)
}

fn consolidate_in_db(
    database_path: &Path,
    request: ConsolidateStationsRequest,
) -> Result<ConsolidateStationsResponse> {
    let mut connection = load_connection(database_path)?;
    consolidate_with_connection(&mut connection, &request)
}

impl MarketRuntime {
    pub async fn consolidate_stations(
        &self,
        request: ConsolidateStationsRequest,
    ) -> Result<ConsolidateStationsResponse> {
        let database_path = self.database_path.clone();
        let applied = !request.dry_run;
        let response =
            tokio::task::spawn_blocking(move || consolidate_in_db(&database_path, request))
                .await
                .context("consolidate stations task join failed")??;
        if applied && response.moved > 0 {
            // The database has committed: every lazy summary/book reader reloads the surviving rows.
            self.region_summaries.write().await.clear();
            self.system_seed_summaries.write().await.clear();
            self.system_summaries.write().await.clear();
            self.station_summaries.write().await.clear();
            let mut generation = self.order_book_generations.write().await;
            *generation = generation.wrapping_add(1);
            self.order_books.write().await.clear();
        }
        Ok(response)
    }
}
