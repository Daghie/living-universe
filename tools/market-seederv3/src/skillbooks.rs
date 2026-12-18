//! `skillbooks` — lay TQ's NPC skillbook book onto an EXISTING seed database.
//!
//! The Living Universe market is not built by `build`. It is the owner's current seed, run
//! through `syncLivingEconomyMarketTopology.js` and `bootstrapLivingEconomyMarket.js`, which
//! zeroes the seed tables in the pilot systems and writes only its own curated T1 basket
//! (minerals, ammo, drones, modules, hulls). Skillbooks are never in that basket, and the
//! overlay that does carry them (`build`, pass 1) is not part of that path. This command is
//! the missing step: run it AFTER the bootstrap and BEFORE the Linux `rebuild-summaries`.
//!
//! What it does, and nothing else:
//!
//! 1. streams the cached TQ snapshot through the same [`import_overlay`] `build` uses, with
//!    the configured `[import] order_filter` (default `npc_only`), so a skillbook lands at
//!    the stations, at the price and with the volume TQ's NPCs actually use;
//! 2. keeps only the published skills (SDE category 16);
//! 3. upserts those rows into `seed_stock` / `seed_buy_orders`;
//! 4. re-aggregates `system_seed_summaries` / `region_summaries` for those types only.
//!
//! No other type is read or written. That is not a promise, it is checked: the same fingerprint
//! of every non-skillbook row (and of `market_orders`, `market_order_events`, `price_history`)
//! is taken before and after inside the write transaction, and any difference rolls the whole
//! thing back. Re-running the command is idempotent.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use console::style;
use rusqlite::{Connection, OpenFlags, params};

use crate::build::{SEED_PRICE_VERSION, rebuild_summaries_for_types};
use crate::config::SeederConfig;
use crate::overlay::{OverlayImport, SeedLiquidity, import_overlay, sqlite_quantity};
use crate::snapshot::find_cached_snapshot;
use crate::staticdata::{StaticData, resolve_static_data_dir};

/// SDE `categoryID` of skills (the same id `classify` keeps out of the index seed).
pub const SKILL_CATEGORY_ID: u32 = 16;
const TYPES_TABLE: &str = "skillbook_types";
const UPSERT_SELL: &str = "INSERT INTO seed_stock (
       station_id, solar_system_id, constellation_id, region_id,
       type_id, price, quantity, initial_quantity, price_version, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9)
     ON CONFLICT(station_id, type_id) DO UPDATE SET
       solar_system_id = excluded.solar_system_id,
       constellation_id = excluded.constellation_id,
       region_id = excluded.region_id,
       price = excluded.price,
       quantity = excluded.quantity,
       initial_quantity = excluded.initial_quantity,
       price_version = seed_stock.price_version
         + CASE WHEN seed_stock.price <> excluded.price THEN 1 ELSE 0 END,
       updated_at = excluded.updated_at";
const UPSERT_BUY: &str = "INSERT INTO seed_buy_orders (
       station_id, solar_system_id, constellation_id, region_id,
       type_id, price, quantity, initial_quantity, price_version, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9)
     ON CONFLICT(station_id, type_id) DO UPDATE SET
       solar_system_id = excluded.solar_system_id,
       constellation_id = excluded.constellation_id,
       region_id = excluded.region_id,
       price = excluded.price,
       quantity = excluded.quantity,
       initial_quantity = excluded.initial_quantity,
       price_version = seed_buy_orders.price_version
         + CASE WHEN seed_buy_orders.price <> excluded.price THEN 1 ELSE 0 END,
       updated_at = excluded.updated_at";

/// Published skills in the static data: `type_id -> name`.
pub fn published_skillbooks(static_data: &StaticData) -> BTreeMap<u32, String> {
    static_data
        .item_types
        .iter()
        .filter(|item| item.published && item.category_id == Some(SKILL_CATEGORY_ID))
        .map(|item| (item.type_id, item.name.clone()))
        .collect()
}

/// The TQ book restricted to `skills`: the asks and bids to write.
pub fn skillbook_rows<'a>(
    import: &'a OverlayImport,
    skills: &BTreeMap<u32, String>,
) -> (Vec<&'a SeedLiquidity>, Vec<&'a SeedLiquidity>) {
    let keep = |row: &&SeedLiquidity| skills.contains_key(&row.type_id);
    (
        import.sell.values().filter(keep).collect(),
        import.buy.values().filter(keep).collect(),
    )
}

/// What the database holds for the skillbook types right now.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct SkillbookState {
    ask_rows: i64,
    stocked_ask_rows: i64,
    ask_quantity: i64,
    bid_rows: i64,
    types_for_sale: i64,
    stations_selling: i64,
    regions_selling: i64,
}

fn skillbook_state(connection: &Connection) -> Result<SkillbookState> {
    let set = format!("type_id IN (SELECT type_id FROM temp.{TYPES_TABLE})");
    let (ask_rows, stocked_ask_rows, ask_quantity, types_for_sale, stations_selling, regions_selling): (
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = connection.query_row(
        &format!(
            "SELECT COUNT(*),
                    COALESCE(SUM(quantity > 0), 0),
                    COALESCE(SUM(quantity), 0),
                    COUNT(DISTINCT CASE WHEN quantity > 0 THEN type_id END),
                    COUNT(DISTINCT CASE WHEN quantity > 0 THEN station_id END),
                    COUNT(DISTINCT CASE WHEN quantity > 0 THEN region_id END)
               FROM seed_stock WHERE {set}"
        ),
        [],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        },
    )?;
    let bid_rows: i64 = connection.query_row(
        &format!("SELECT COUNT(*) FROM seed_buy_orders WHERE {set}"),
        [],
        |row| row.get(0),
    )?;
    Ok(SkillbookState {
        ask_rows,
        stocked_ask_rows,
        ask_quantity,
        bid_rows,
        types_for_sale,
        stations_selling,
        regions_selling,
    })
}

/// One line per table: an exact integer fingerprint of everything that must not move.
/// Prices are summed as integer cents so the sum is exact whatever order SQLite scans in.
fn non_skillbook_fingerprint(connection: &Connection) -> Result<Vec<(&'static str, [i64; 5])>> {
    let not_skill = format!("type_id NOT IN (SELECT type_id FROM temp.{TYPES_TABLE})");
    let mut lines = Vec::new();
    for table in ["seed_stock", "seed_buy_orders"] {
        let line = connection.query_row(
            &format!(
                "SELECT COUNT(*), COALESCE(SUM(quantity), 0), COALESCE(SUM(initial_quantity), 0),
                        COALESCE(SUM(CAST(ROUND(price * 100) AS INTEGER)), 0),
                        COALESCE(SUM(price_version), 0)
                   FROM {table} WHERE {not_skill}"
            ),
            [],
            |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?]),
        )?;
        lines.push((table, line));
    }
    for table in ["system_seed_summaries", "region_summaries"] {
        let line = connection.query_row(
            &format!(
                "SELECT COUNT(*), COALESCE(SUM(total_ask_quantity), 0),
                        COALESCE(SUM(total_bid_quantity), 0),
                        COALESCE(SUM(CAST(ROUND(COALESCE(best_ask_price, 0) * 100) AS INTEGER)), 0),
                        COALESCE(SUM(CAST(ROUND(COALESCE(best_bid_price, 0) * 100) AS INTEGER)), 0)
                   FROM {table} WHERE {not_skill}"
            ),
            [],
            |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?]),
        )?;
        lines.push((table, line));
    }
    for table in ["market_orders", "market_order_events", "price_history"] {
        let rows: i64 =
            connection.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))?;
        lines.push((table, [rows, 0, 0, 0, 0]));
    }
    Ok(lines)
}

fn register_types(connection: &Connection, skills: &BTreeMap<u32, String>) -> Result<()> {
    connection.execute_batch(&format!(
        "DROP TABLE IF EXISTS temp.{TYPES_TABLE};
         CREATE TEMP TABLE {TYPES_TABLE} (type_id INTEGER PRIMARY KEY);"
    ))?;
    let mut insert =
        connection.prepare(&format!("INSERT INTO temp.{TYPES_TABLE} (type_id) VALUES (?1)"))?;
    for type_id in skills.keys() {
        insert.execute(params![type_id])?;
    }
    Ok(())
}

pub fn run_skillbooks(
    config_path: &Path,
    database_override: Option<&Path>,
    snapshot_override: Option<&Path>,
    dry_run: bool,
) -> Result<()> {
    let config = SeederConfig::load(config_path)?;
    let (static_data_dir, static_data_dir_source) =
        resolve_static_data_dir(config.input.static_data_dir.as_deref());
    let database_path: PathBuf = database_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| config.output.database_path.clone());

    println!(
        "{} market-seederv3 skillbooks{}",
        style("[config]").cyan().bold(),
        if dry_run { "  (dry run — nothing is written)" } else { "" }
    );
    crate::print_path("config file", config_path);
    println!(
        "  {:<24}: {} (from {})",
        "static data dir",
        crate::display_path(&static_data_dir),
        static_data_dir_source.label()
    );
    crate::print_path("database", &database_path);
    println!(
        "  {:<24}: {} ({}), NPC when duration > {} days",
        "order filter",
        config.import.order_filter.mode_key(),
        config.import.order_filter.summary_label(),
        config.import.npc_order_duration_threshold_days
    );
    if config.import.order_filter.uses_market_scope() {
        bail!(
            "[import] order_filter = \"{}\" needs a set of in-scope solar systems, which v3 \
             does not have. Use \"npc_only\" (the default), \"player_only\" or \"all_station\".",
            config.import.order_filter.mode_key()
        );
    }
    if !database_path.is_file() {
        bail!(
            "no market database at {} — this command only adds rows to an existing seed and \
             never creates one.",
            crate::display_path(&database_path)
        );
    }

    let snapshot_path = match snapshot_override {
        Some(path) => path.to_path_buf(),
        None => match find_cached_snapshot(&config.source.download_dir)? {
            Some(cached) => cached.path,
            None => bail!(
                "no market-order snapshot is cached in {} and no --snapshot was given. Run \
                 `market-seederv3 snapshot-info --download --reuse-download` first; this \
                 command never downloads.",
                crate::display_path(&config.source.download_dir)
            ),
        },
    };
    crate::print_path("snapshot", &snapshot_path);

    let static_data = StaticData::load_stations_and_items(&static_data_dir)?;
    let skills = published_skillbooks(&static_data);
    if skills.is_empty() {
        bail!("the static data holds no published skill types (categoryID {SKILL_CATEGORY_ID}); is {} the right data dir?", crate::display_path(&static_data_dir));
    }
    println!("  {:<24}: {}", "published skillbooks", crate::count(skills.len()));

    println!();
    let import = import_overlay(
        &snapshot_path,
        &static_data,
        config.import.order_filter,
        config.import.npc_order_duration_threshold_days,
        &BTreeSet::new(),
        config.price_manifest.reference_solar_system_id,
        false,
    )?;
    let (sells, buys) = skillbook_rows(&import, &skills);
    let tq_types: BTreeSet<u32> = sells.iter().chain(buys.iter()).map(|row| row.type_id).collect();
    let tq_stations: BTreeSet<u64> =
        sells.iter().chain(buys.iter()).map(|row| row.station_id).collect();
    let tq_regions: BTreeSet<u32> =
        sells.iter().chain(buys.iter()).map(|row| row.region_id).collect();

    let mut connection = if dry_run {
        Connection::open_with_flags(&database_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
    } else {
        market_common::store_fence::open_writer(&database_path).map_err(|error| rusqlite::Error::ToSqlConversionFailure(error.into()))
    }
    .with_context(|| format!("failed to open {}", crate::display_path(&database_path)))?;
    connection.busy_timeout(std::time::Duration::from_millis(5000))?;
    register_types(&connection, &skills)?;

    let before = skillbook_state(&connection)?;
    let fingerprint_before = non_skillbook_fingerprint(&connection)?;

    println!();
    println!("{} TQ NPC skillbook book (from the snapshot)", style("[plan]").yellow().bold());
    row("asks to write", sells.len() as i64);
    row("bids to write", buys.len() as i64);
    row("skillbook types in TQ's book", tq_types.len() as i64);
    row("stations in TQ's book", tq_stations.len() as i64);
    row("regions in TQ's book", tq_regions.len() as i64);
    let missing: Vec<&String> = skills
        .iter()
        .filter(|(type_id, _)| !tq_types.contains(type_id))
        .map(|(_, name)| name)
        .collect();
    row("published skillbooks TQ NPCs do not sell", missing.len() as i64);
    for name in missing.iter().take(40) {
        println!("      not sold by TQ NPCs: {name}");
    }
    if missing.len() > 40 {
        println!("      … and {} more", missing.len() - 40);
    }

    if dry_run {
        print_state("skillbooks in the database now", &before);
        println!();
        println!("Dry run only: nothing was written.");
        return Ok(());
    }

    let updated_at = market_common::now_rfc3339();
    let transaction = connection.transaction()?;
    {
        let mut sell = transaction.prepare(UPSERT_SELL)?;
        for row in &sells {
            sell.execute(params![
                row.station_id,
                row.solar_system_id,
                row.constellation_id,
                row.region_id,
                row.type_id,
                row.price(),
                sqlite_quantity(row.quantity),
                SEED_PRICE_VERSION,
                updated_at,
            ])?;
        }
        let mut buy = transaction.prepare(UPSERT_BUY)?;
        for row in &buys {
            buy.execute(params![
                row.station_id,
                row.solar_system_id,
                row.constellation_id,
                row.region_id,
                row.type_id,
                row.price(),
                sqlite_quantity(row.quantity),
                SEED_PRICE_VERSION,
                updated_at,
            ])?;
        }
    }
    let system_summary_rows = rebuild_summaries_for_types(
        &transaction,
        "system_seed_summaries",
        "solar_system_id",
        TYPES_TABLE,
    )?;
    let region_summary_rows =
        rebuild_summaries_for_types(&transaction, "region_summaries", "region_id", TYPES_TABLE)?;

    let after = skillbook_state(&transaction)?;
    let fingerprint_after = non_skillbook_fingerprint(&transaction)?;
    if fingerprint_before != fingerprint_after {
        // Dropping the transaction rolls it back; nothing has been committed.
        for (before_line, after_line) in fingerprint_before.iter().zip(&fingerprint_after) {
            if before_line != after_line {
                println!(
                    "  CHANGED {}: {:?} -> {:?}",
                    before_line.0, before_line.1, after_line.1
                );
            }
        }
        bail!("a non-skillbook row would have changed; rolled back, database untouched");
    }
    transaction.commit()?;

    println!();
    println!("{} before / after (skillbook types only)", style("[result]").green().bold());
    print_state("before", &before);
    print_state("after", &after);
    row("system summary rows rewritten (skillbooks)", system_summary_rows as i64);
    row("region summary rows rewritten (skillbooks)", region_summary_rows as i64);
    println!();
    println!(
        "{} non-skillbook fingerprint, identical before and after (rows, qty, initial qty, cents, version):",
        style("[check]").green().bold()
    );
    for (table, line) in &fingerprint_after {
        println!("  {table:<24}: {line:?}");
    }
    Ok(())
}

fn row(label: &str, value: i64) {
    println!("  {:<44}: {}", label, crate::count(value.max(0) as usize));
}

fn print_state(label: &str, state: &SkillbookState) {
    println!("  [{label}]");
    row("skillbook ask rows", state.ask_rows);
    row("  of which stocked", state.stocked_ask_rows);
    row("skillbook units for sale", state.ask_quantity);
    row("skillbook bid rows", state.bid_rows);
    row("skillbook types for sale", state.types_for_sale);
    row("stations selling a skillbook", state.stations_selling);
    row("regions selling a skillbook", state.regions_selling);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let connection = Connection::open_in_memory().expect("memory db");
        connection.execute_batch(market_common::SCHEMA_SQL).expect("schema");
        connection
    }

    fn seed(connection: &Connection, station: u64, type_id: u32, price: f64, quantity: i64) {
        connection
            .execute(
                "INSERT INTO seed_stock VALUES (?1, 30000001, 20000001, 10000001, ?2, ?3, ?4, ?4, 1, 't')",
                params![station, type_id, price, quantity],
            )
            .expect("seed row");
    }

    #[test]
    fn upsert_replaces_a_zeroed_skillbook_row_and_leaves_other_types_alone() {
        let connection = memory_db();
        let skills: BTreeMap<u32, String> = [(3300, "Gunnery".to_string())].into();
        register_types(&connection, &skills).unwrap();
        seed(&connection, 60000001, 3300, 99.0, 0); // bootstrap-zeroed skillbook row
        seed(&connection, 60000001, 34, 4.25, 200_000); // a non-skillbook row
        let before = non_skillbook_fingerprint(&connection).unwrap();

        connection
            .execute(
                UPSERT_SELL,
                params![60000001u64, 30000001u32, 20000001u32, 10000001u32, 3300u32, 8000.0, 5i64, 1i64, "t2"],
            )
            .unwrap();
        connection
            .execute(
                UPSERT_SELL,
                params![60000002u64, 30000002u32, 20000001u32, 10000001u32, 3300u32, 8000.0, 5i64, 1i64, "t2"],
            )
            .unwrap();
        rebuild_summaries_for_types(&connection, "region_summaries", "region_id", TYPES_TABLE)
            .unwrap();

        let state = skillbook_state(&connection).unwrap();
        assert_eq!((state.ask_rows, state.stocked_ask_rows, state.ask_quantity), (2, 2, 10));
        assert_eq!(state.stations_selling, 2);
        assert_eq!(before, non_skillbook_fingerprint(&connection).unwrap());
    }
}
