//! `strip-orders`: turn a copy of a played market into the STANDARD MARKET v1 "stock only" seed.
//!
//! The played market holds orders and an event history that belong to ONE world (faction sells,
//! procurement bids with escrow in that world's accounts, player orders). Shop stock and
//! skillbooks are `seed_stock` rows, not orders. This command empties `market_orders` and
//! `market_order_events` in one exclusive transaction and raises both id sequences to the b21
//! reset floors (never lowers them), so every id issued afterwards is larger than any old one.
//!
//! It writes nothing else. That is checked, not promised: a content fingerprint of every other
//! table (and of the other `sqlite_sequence` rows) is taken before and after inside the
//! transaction, and any difference rolls back and exits non-zero. A copy that is already clean
//! is not written at all. Offline only: a database with live WAL frames is refused.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};

use crate::idfloor::{ORDER_ID_CEILING, sequence, table_exists};
#[cfg(test)]
use crate::idfloor::{DEFAULT_EVENTS_MIN, DEFAULT_ORDERS_MIN};
use crate::skillbooks::SKILL_CATEGORY_ID;
use market_common::{STARTER_SEED_REMOVAL_KEY, STARTER_SEED_REMOVAL_MARKER};

const ORDERS: &str = "market_orders";
const EVENTS: &str = "market_order_events";
/// PlaceOrder idempotency receipts: their responses name the deleted orders' ids, so they go too.
const RECEIPTS: &str = "market_placement_receipts";
/// World-linked tables that stay as they are; their counts are printed for the manifest.
const KEPT_INFO: [&str; 6] = ["phantom_holds", "phantom_seed_buy", "seed_buy_orders", "seed_buy_replacements", "seed_buy_adjustments", "seed_stock_adjustments"];
const SOURCES: [&str; 6] = ["seed", "living_station", "living_economy", "procurement", "player", "other"];

/// What the database holds right now, for the before/after proof.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    /// (source bucket, "buy"|"sell") -> open or closed order rows.
    pub orders: BTreeMap<(&'static str, &'static str), i64>,
    pub order_rows: i64,
    pub events: i64,
    pub receipts: i64,
    /// The `starter_seed_removal` manifest row, if any (the only manifest row this tool may add).
    pub marker: Option<String>,
    /// Row counts of [`KEPT_INFO`] (kept untouched; 0 when the table is absent).
    pub info: Vec<(&'static str, i64)>,
    pub order_seq: Option<i64>,
    pub event_seq: Option<i64>,
    /// seed_stock rows with quantity > 0 (the banner's seed sells), and the skillbook share.
    pub stock_selling: i64,
    pub skillbook_selling: i64,
    pub stock_by_region: BTreeMap<i64, i64>,
}

/// Table -> (row count, order-independent content hash) for everything that must not move.
pub type Fingerprint = Vec<(String, i64, u64)>;

#[derive(Debug, Clone)]
pub struct StripReport {
    pub before: State,
    pub after: State,
    pub kept: Fingerprint,
    /// Something was (dry run: would be) written.
    pub needs_write: bool,
    pub committed: bool,
}

fn bucket(source: &str) -> &'static str {
    SOURCES.iter().copied().find(|known| *known == source).unwrap_or("other")
}

fn state(connection: &Connection) -> Result<State> {
    let mut orders = BTreeMap::new();
    for source in SOURCES {
        for side in ["buy", "sell"] {
            orders.insert((source, side), 0);
        }
    }
    let mut statement = connection.prepare(&format!("SELECT source, bid <> 0, COUNT(*) FROM {ORDERS} GROUP BY 1, 2"))?;
    for found in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get::<_, i64>(2)?)))? {
        let (source, buy, count) = found?;
        *orders.entry((bucket(&source), if buy { "buy" } else { "sell" })).or_insert(0) += count;
    }
    let count = |sql: &str| connection.query_row(sql, [], |row| row.get::<_, i64>(0));
    let mut stock_by_region = BTreeMap::new();
    let mut by_region = connection.prepare("SELECT region_id, COUNT(*) FROM seed_stock WHERE quantity > 0 GROUP BY 1")?;
    for found in by_region.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))? {
        let (region, rows) = found?;
        stock_by_region.insert(region, rows);
    }
    Ok(State {
        orders,
        order_rows: count(&format!("SELECT COUNT(*) FROM {ORDERS}"))?,
        events: count(&format!("SELECT COUNT(*) FROM {EVENTS}"))?,
        receipts: count(&format!("SELECT COUNT(*) FROM {RECEIPTS}"))?,
        marker: connection
            .query_row("SELECT value FROM manifest WHERE key = ?1", params![STARTER_SEED_REMOVAL_KEY], |row| row.get(0))
            .optional()?,
        info: KEPT_INFO
            .iter()
            .map(|table| Ok((*table, if table_exists(connection, table)? { count(&format!("SELECT COUNT(*) FROM {table}"))? } else { 0 })))
            .collect::<Result<Vec<_>>>()?,
        order_seq: sequence(connection, ORDERS)?,
        event_seq: sequence(connection, EVENTS)?,
        stock_selling: count("SELECT COUNT(*) FROM seed_stock WHERE quantity > 0")?,
        skillbook_selling: count(&format!(
            "SELECT COUNT(*) FROM seed_stock s JOIN market_types t ON t.type_id = s.type_id
              WHERE s.quantity > 0 AND t.category_id = {SKILL_CATEGORY_ID}"
        ))?,
        stock_by_region,
    })
}

fn fnv(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100_0000_01b3);
    }
    hash
}

fn query_fingerprint(connection: &Connection, label: &str, sql: &str) -> Result<(String, i64, u64)> {
    let mut statement = connection.prepare(sql)?;
    let columns = statement.column_count();
    let mut rows = statement.query([])?;
    let (mut count, mut sum) = (0i64, 0u64);
    while let Some(row) = rows.next()? {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for column in 0..columns {
            hash = match row.get_ref(column)? {
                ValueRef::Null => fnv(hash, &[0]),
                ValueRef::Integer(value) => fnv(fnv(hash, &[1]), &value.to_le_bytes()),
                ValueRef::Real(value) => fnv(fnv(hash, &[2]), &value.to_bits().to_le_bytes()),
                ValueRef::Text(text) => fnv(fnv(fnv(hash, &[3]), &(text.len() as u64).to_le_bytes()), text),
                ValueRef::Blob(blob) => fnv(fnv(fnv(hash, &[4]), &(blob.len() as u64).to_le_bytes()), blob),
            };
        }
        count += 1;
        sum = sum.wrapping_add(hash); // order-independent, so scan order cannot matter
    }
    Ok((label.to_string(), count, sum))
}

/// Every table except the two being emptied, plus the other `sqlite_sequence` rows.
fn kept_fingerprint(connection: &Connection) -> Result<Fingerprint> {
    let mut names = connection.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN (?1, ?2, ?3) ORDER BY name",
    )?;
    let names = names.query_map(params![ORDERS, EVENTS, RECEIPTS], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut lines = Vec::new();
    for name in names {
        // The starter-seed marker is the one row this tool is allowed to add to a kept table.
        let sql = if name == "manifest" {
            format!("SELECT * FROM manifest WHERE key <> '{STARTER_SEED_REMOVAL_KEY}'")
        } else {
            format!("SELECT * FROM \"{name}\"")
        };
        lines.push(query_fingerprint(connection, &name, &sql)?);
    }
    lines.push(query_fingerprint(
        connection,
        "sqlite_sequence (other tables)",
        &format!("SELECT name, seq FROM sqlite_sequence WHERE name NOT IN ('{ORDERS}', '{EVENTS}')"),
    )?);
    Ok(lines)
}

/// A WAL with frames (or a shared-memory file) means a daemon has it open or died holding it.
fn refuse_if_in_use(database: &Path) -> Result<()> {
    let sibling = |suffix: &str| {
        let mut name: OsString = database.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    if std::fs::metadata(sibling("-wal")).is_ok_and(|meta| meta.len() > 0) {
        bail!("refused: {}-wal has frames; the database is in use or was not stopped cleanly. Use a cold copy.", database.display());
    }
    if sibling("-shm").exists() {
        bail!("refused: {}-shm exists; the database is open somewhere. Use a cold copy.", database.display());
    }
    Ok(())
}

pub fn strip_orders(database: &Path, orders_min: i64, events_min: i64, dry_run: bool) -> Result<StripReport> {
    if orders_min <= 0 || orders_min >= ORDER_ID_CEILING {
        bail!("--orders-min {orders_min} refused: it must be > 0 and < {ORDER_ID_CEILING} (market escrow slot)");
    }
    if events_min <= 0 {
        bail!("--events-min {events_min} refused: it must be > 0");
    }
    if !database.is_file() {
        bail!("database {} does not exist", database.display());
    }
    refuse_if_in_use(database)?;
    // A dry run opens the file immutable: a plain read-only open of a WAL-mode file leaves an
    // empty -wal and a -shm behind, which would make the next (real) run refuse.
    let mut connection = if dry_run {
        let encoded: String = database
            .to_string_lossy()
            .bytes()
            .map(|b| if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect();
        Connection::open_with_flags(
            format!("file:{encoded}?immutable=1"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )
    } else {
        Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)
    }
    .with_context(|| format!("opening {}", database.display()))?;
    connection.busy_timeout(std::time::Duration::from_millis(1500))?;
    // The exclusive lock is taken first, even for a database that turns out to be clean.
    let transaction = if dry_run {
        connection.transaction_with_behavior(TransactionBehavior::Deferred).map_err(anyhow::Error::from)
    } else {
        market_common::store_fence::begin_offline_maintenance(&mut connection)
    }
        .map_err(|error| anyhow::anyhow!("refused: cannot take an exclusive lock on {} ({error}); is a daemon running on it?", database.display()))?;
    for table in [ORDERS, EVENTS, RECEIPTS, "manifest", "sqlite_sequence", "seed_stock", "market_types"] {
        if !table_exists(&transaction, table)? {
            bail!("refused: table {table} is missing; this is not a market database");
        }
    }
    let before = state(&transaction)?;
    let holds = before.info.iter().find(|(table, _)| *table == "phantom_holds").map_or(0, |(_, rows)| *rows);
    if holds > 0 {
        bail!("refused: phantom_holds has {holds} row(s); holds belong to a world's in-flight phantom fills (expected 0). Nothing was written.");
    }
    if before.marker.as_deref().is_some_and(|found| found != STARTER_SEED_REMOVAL_MARKER) {
        bail!("refused: manifest {STARTER_SEED_REMOVAL_KEY} already holds a different value; not overwriting it. Nothing was written.");
    }
    let kept_before = kept_fingerprint(&transaction)?;
    let orders_after = before.order_seq.unwrap_or(0).max(orders_min);
    let events_after = before.event_seq.unwrap_or(0).max(events_min);
    if orders_after >= ORDER_ID_CEILING {
        bail!("refused: {ORDERS} sequence {orders_after} is already at or above {ORDER_ID_CEILING} (market escrow slot)");
    }
    let needs_write = before.order_rows > 0
        || before.events > 0
        || before.receipts > 0
        || before.marker.is_none()
        || Some(orders_after) != before.order_seq
        || Some(events_after) != before.event_seq;
    if dry_run || !needs_write {
        // Dropping the transaction rolls it back; a clean copy is never written.
        return Ok(StripReport { after: before.clone(), before, kept: kept_before, needs_write, committed: false });
    }

    transaction.execute(&format!("DELETE FROM {ORDERS}"), [])?;
    transaction.execute(&format!("DELETE FROM {EVENTS}"), [])?;
    transaction.execute(&format!("DELETE FROM {RECEIPTS}"), [])?;
    for (table, value, existing) in [(ORDERS, orders_after, before.order_seq), (EVENTS, events_after, before.event_seq)] {
        if existing.is_none() {
            transaction.execute("INSERT INTO sqlite_sequence(name, seq) VALUES (?1, ?2)", params![table, value])?;
        } else {
            transaction.execute("UPDATE sqlite_sequence SET seq = ?2 WHERE name = ?1", params![table, value])?;
        }
    }
    let mut after = state(&transaction)?;
    let kept_after = kept_fingerprint(&transaction)?;
    if kept_before != kept_after {
        for (first, second) in kept_before.iter().zip(&kept_after).filter(|(first, second)| first != second) {
            println!("  CHANGED {}: {:?} -> {:?}", first.0, (first.1, first.2), (second.1, second.2));
        }
        bail!("a kept table would have changed; rolled back, database untouched");
    }
    if after.order_rows != 0 || after.events != 0 || after.receipts != 0 || after.order_seq != Some(orders_after) || after.event_seq != Some(events_after) {
        bail!("orders/events/sequences are not as planned after the strip; rolled back, database untouched");
    }
    // The marker goes in only after the strip is proven complete, and only when absent (once).
    if after.marker.is_none() {
        transaction.execute("INSERT INTO manifest (key, value) VALUES (?1, ?2)", params![STARTER_SEED_REMOVAL_KEY, STARTER_SEED_REMOVAL_MARKER])?;
        after.marker = Some(STARTER_SEED_REMOVAL_MARKER.to_string());
    }
    if kept_fingerprint(&transaction)? != kept_before {
        bail!("a kept table would have changed after the marker was written; rolled back, database untouched");
    }
    transaction.commit()?;
    Ok(StripReport { before, after, kept: kept_after, needs_write, committed: true })
}

pub fn run_strip_orders(database: &Path, orders_min: i64, events_min: i64, dry_run: bool) -> Result<()> {
    println!("[strip-orders] database {}{}", database.display(), if dry_run { "  (dry run: nothing is written)" } else { "" });
    let report = strip_orders(database, orders_min, events_min, dry_run)?;
    // A dry run writes nothing, so it has no "after" to show.
    for (label, state) in [("before", &report.before), ("after", &report.after)].into_iter().filter(|(label, _)| !dry_run || *label == "before") {
        println!("[strip-orders] orders {label} (source x side): {} rows, {} events, {} placement receipts", state.order_rows, state.events, state.receipts);
        for ((source, side), count) in state.orders.iter().filter(|(_, count)| **count > 0 || label == "before") {
            println!("    {source:<15} {side:<5} {count}");
        }
        let seq = |value: Option<i64>| value.map_or_else(|| "none".to_string(), |v| v.to_string());
        println!("    sequences: orders {} / events {}", seq(state.order_seq), seq(state.event_seq));
        println!("    manifest {STARTER_SEED_REMOVAL_KEY}: {}", state.marker.as_deref().unwrap_or("absent"));
    }
    let after = &report.after;
    println!(
        "[strip-orders] kept stock: seed sells (qty > 0) {} = {} skillbook + {} other",
        after.stock_selling,
        after.skillbook_selling,
        after.stock_selling - after.skillbook_selling
    );
    println!("[strip-orders] other world-linked tables, kept as they are (rows): {:?}", after.info);
    println!("[strip-orders] seed_stock qty > 0 rows per region: {:?}", after.stock_by_region);
    println!("[strip-orders] kept tables (rows, content hash):");
    for (table, rows, hash) in &report.kept {
        println!("    {table:<34} {rows:>9}  {hash:016x}");
    }
    if dry_run {
        println!("[strip-orders] dry run: {}", if report.needs_write { "a real run would strip the orders above" } else { "already clean; a real run writes nothing" });
    } else if report.committed {
        println!("[strip-orders] committed: kept-table fingerprints equal before and after");
        match std::process::Command::new("sha256sum").arg(database).output() {
            Ok(out) if out.status.success() => print!("[strip-orders] sha256 {}", String::from_utf8_lossy(&out.stdout)),
            _ => println!("[strip-orders] sha256: sha256sum unavailable, hash the file yourself"),
        }
    } else {
        println!("[strip-orders] already clean (no orders, events or placement receipts, sequences at or above the floors, starter-seed marker present): nothing written");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("striporders-{label}-{}.sqlite", std::process::id()));
        for suffix in ["", "-wal", "-shm"] {
            let mut name: OsString = path.as_os_str().to_owned();
            name.push(suffix);
            let _ = std::fs::remove_file(name);
        }
        let c = Connection::open(&path).unwrap();
        c.execute_batch(market_common::SCHEMA_SQL).unwrap();
        c.execute_batch(
            "INSERT INTO market_types VALUES (34, 18, 4, 1, 'Tritanium', 'Mineral', 5.0, 0.01, 1, 1);
             INSERT INTO market_types VALUES (3300, 255, 16, 2, 'Gunnery', 'Skills', 1.0, 0.01, 1, 1);
             INSERT INTO seed_stock VALUES (60000001, 30000001, 20000001, 10000001, 34, 5.0, 100, 100, 1, 't');
             INSERT INTO seed_stock VALUES (60000001, 30000001, 20000001, 10000001, 3300, 9000.5, 7, 7, 3, 't');
             INSERT INTO seed_stock VALUES (60000002, 30000002, 20000002, 10000002, 34, 5.5, 0, 100, 1, 't');
             INSERT INTO seed_buy_orders VALUES (60000001, 30000001, 20000001, 10000001, 34, 4.0, 50, 50, 1, 't');
             INSERT INTO phantom_seed_buy VALUES (60000001, 34, 'c1', 0);
             INSERT INTO region_summaries VALUES (10000001, 34, 5.0, 100, 60000001, 4.0, 50, 60000001, 't');
             INSERT INTO system_seed_summaries VALUES (30000001, 34, 5.0, 100, 60000001, 4.0, 50, 60000001, 't');
             INSERT INTO price_history VALUES (34, '2026-11-01', 4.0, 6.0, 5.0, 10, 2);
             INSERT INTO manifest VALUES ('k', 'v');
             INSERT INTO market_placement_receipts VALUES ('key', '{}', '{}');
             INSERT INTO seed_buy_replacements (station_id, cycle_id, request_hash, removed, inserted, skipped_json, applied_at)
               VALUES (60000001, 'c1', 'h', 0, 1, '[]', 't');",
        )
        .unwrap();
        // One order per source and side, plus a source nobody has heard of, and a few events.
        for (index, (source, bid)) in [
            ("seed", 0), ("living_station", 0), ("living_economy", 1), ("procurement", 1),
            ("procurement", 0), ("player", 1), ("player", 0), ("mystery", 0),
        ]
        .into_iter()
        .enumerate()
        {
            c.execute(
                "INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id, type_id, price, vol_entered, vol_remaining, bid, source, issued_at, updated_at)
                 VALUES (?1, 60000001, 30000001, 20000001, 10000001, 34, 5.0, 1, 1, ?2, ?3, 't', 't')",
                params![index as i64 + 1, bid, source],
            )
            .unwrap();
            c.execute(
                "INSERT INTO market_order_events (event_type, order_id, owner_id, state, source, price, vol_remaining, type_id, range_value, vol_entered, bid, issued_at, station_id, region_id, solar_system_id, constellation_id, occurred_at)
                 VALUES ('placed', ?1, 1, 'open', ?2, 5.0, 1, 34, 0, 1, ?3, 't', 60000001, 10000001, 30000001, 20000001, 't')",
                params![index as i64 + 1, source, bid],
            )
            .unwrap();
        }
        path
    }

    fn cleanup(path: &Path) {
        let _ = std::fs::remove_file(path);
    }

    fn run(path: &Path) -> Result<StripReport> {
        strip_orders(path, DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, false)
    }

    // 1
    #[test]
    fn empties_orders_and_events_and_keeps_every_stock_table_identical() {
        let path = fixture("all");
        let report = run(&path).unwrap();
        assert!(report.committed);
        assert_eq!(report.before.order_rows, 8);
        assert_eq!(report.before.events, 8);
        assert_eq!(report.before.orders[&("other", "sell")], 1, "unknown source is counted as other");
        assert_eq!(report.before.orders[&("procurement", "buy")], 1);
        assert_eq!((report.after.order_rows, report.after.events), (0, 0));
        assert_eq!((report.before.receipts, report.after.receipts), (1, 0), "placement receipts of the deleted orders go too");
        assert_eq!((report.before.marker.as_deref(), report.after.marker.as_deref()), (None, Some(STARTER_SEED_REMOVAL_MARKER)));
        let marker_rows: i64 = Connection::open(&path).unwrap().query_row("SELECT COUNT(*) FROM manifest WHERE key = 'starter_seed_removal'", [], |row| row.get(0)).unwrap();
        assert_eq!(marker_rows, 1);
        assert_eq!((report.after.stock_selling, report.after.skillbook_selling), (2, 1));
        let c = Connection::open(&path).unwrap();
        assert_eq!(kept_fingerprint(&c).unwrap(), report.kept);
        let seed: i64 = c.query_row("SELECT COUNT(*) FROM seed_stock", [], |row| row.get(0)).unwrap();
        assert_eq!(seed, 3);
        cleanup(&path);
    }

    // 2
    #[test]
    fn sequences_reach_the_floors_and_a_higher_one_is_kept() {
        let path = fixture("floors");
        let report = run(&path).unwrap();
        assert_eq!((report.after.order_seq, report.after.event_seq), (Some(DEFAULT_ORDERS_MIN), Some(DEFAULT_EVENTS_MIN)));
        cleanup(&path);

        let path = fixture("higher");
        let c = Connection::open(&path).unwrap();
        c.execute("UPDATE sqlite_sequence SET seq = 20000000 WHERE name = 'market_orders'", []).unwrap();
        c.execute("UPDATE sqlite_sequence SET seq = 5000000000000 WHERE name = 'market_order_events'", []).unwrap();
        drop(c);
        let report = run(&path).unwrap();
        assert_eq!((report.after.order_seq, report.after.event_seq), (Some(20_000_000), Some(5_000_000_000_000)));
        cleanup(&path);

        let path = fixture("ceiling");
        let c = Connection::open(&path).unwrap();
        c.execute("UPDATE sqlite_sequence SET seq = ?1 WHERE name = 'market_orders'", params![ORDER_ID_CEILING]).unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        assert!(run(&path).unwrap_err().to_string().contains("escrow slot"));
        assert!(strip_orders(&path, ORDER_ID_CEILING, 1, false).is_err(), "a floor at the ceiling is refused");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        cleanup(&path);
    }

    // 3
    #[test]
    fn a_change_in_a_kept_table_rolls_everything_back() {
        let path = fixture("guard");
        let c = Connection::open(&path).unwrap();
        // Whatever the DELETE touches besides the orders trips the guard.
        c.execute_batch("CREATE TRIGGER sneaky AFTER DELETE ON market_orders BEGIN UPDATE seed_stock SET quantity = quantity + 1; END;").unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        let error = run(&path).unwrap_err();
        assert!(error.to_string().contains("kept table would have changed"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before, "rolled back, byte-identical");
        cleanup(&path);
    }

    // 4
    #[test]
    fn a_second_run_and_a_dry_run_write_nothing() {
        let path = fixture("again");
        let dry_before = std::fs::read(&path).unwrap();
        let dry = strip_orders(&path, DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, true).unwrap();
        assert!(dry.needs_write && !dry.committed);
        assert_eq!(std::fs::read(&path).unwrap(), dry_before, "dry run wrote nothing");
        run(&path).unwrap();
        let done = std::fs::read(&path).unwrap();
        let again = run(&path).unwrap();
        assert!(!again.needs_write && !again.committed);
        assert_eq!(std::fs::read(&path).unwrap(), done, "2nd run wrote nothing");
        cleanup(&path);
    }

    #[test]
    fn a_dry_run_on_a_wal_mode_file_leaves_no_side_files_so_the_real_run_still_works() {
        let path = fixture("walmode");
        let c = Connection::open(&path).unwrap();
        let _: String = c.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).unwrap();
        drop(c); // last connection closed: checkpointed, -wal and -shm removed
        let dry = strip_orders(&path, DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, true).unwrap();
        assert!(dry.needs_write);
        for suffix in ["-wal", "-shm"] {
            let mut name: OsString = path.as_os_str().to_owned();
            name.push(suffix);
            assert!(!PathBuf::from(name).exists(), "dry run left {suffix}");
        }
        assert!(run(&path).unwrap().committed);
        cleanup(&path);
    }

    #[test]
    fn leftover_receipts_alone_are_cleared_and_a_phantom_hold_is_refused() {
        // Receipts only: orders and events already gone, sequences at the floors.
        let path = fixture("receipts");
        let c = Connection::open(&path).unwrap();
        c.execute_batch("DELETE FROM market_orders; DELETE FROM market_order_events;").unwrap();
        drop(c);
        run(&path).unwrap();
        let again = run(&path).unwrap();
        assert!(!again.needs_write, "after the strip a rerun is clean");
        let c = Connection::open(&path).unwrap();
        c.execute("INSERT INTO market_placement_receipts VALUES ('k2', '{}', '{}')", []).unwrap();
        drop(c);
        let report = run(&path).unwrap();
        assert!(report.committed && report.before.receipts == 1 && report.after.receipts == 0);
        cleanup(&path);

        let path = fixture("hold");
        let c = Connection::open(&path).unwrap();
        c.execute("INSERT INTO phantom_holds VALUES (0, 'world', 't')", []).unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        for dry in [false, true] {
            let error = strip_orders(&path, DEFAULT_ORDERS_MIN, DEFAULT_EVENTS_MIN, dry).unwrap_err();
            assert!(error.to_string().contains("phantom_holds has 1"), "{error}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let info = {
            let c = Connection::open(&path).unwrap();
            c.execute("DELETE FROM phantom_holds", []).unwrap();
            drop(c);
            run(&path).unwrap().after.info
        };
        assert!(info.contains(&("seed_buy_orders", 1)) && info.contains(&("phantom_seed_buy", 1)) && info.contains(&("seed_buy_replacements", 1)));
        cleanup(&path);
    }

    #[test]
    fn the_marker_is_written_once_only_after_the_strip_and_never_overwritten() {
        // Orders that survive the strip (a trigger puts one back) mean NO marker and a rollback.
        let path = fixture("marker-late");
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TRIGGER comeback AFTER DELETE ON market_order_events BEGIN
               INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id, type_id, price, vol_entered, vol_remaining, bid, issued_at, updated_at)
               VALUES (9, 60000001, 30000001, 20000001, 10000001, 34, 5.0, 1, 1, 0, 't', 't'); END;",
        )
        .unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        assert!(run(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before, "no marker, nothing written");
        cleanup(&path);

        // A different value already there is not overwritten.
        let path = fixture("marker-other");
        Connection::open(&path).unwrap().execute("INSERT INTO manifest VALUES ('starter_seed_removal', '{\"status\":\"pending\"}')", []).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(run(&path).unwrap_err().to_string().contains("different value"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        cleanup(&path);

        // Marker already right but orders left: strip them, marker row count stays 1.
        let path = fixture("marker-have");
        Connection::open(&path).unwrap().execute("INSERT INTO manifest VALUES ('starter_seed_removal', ?1)", params![STARTER_SEED_REMOVAL_MARKER]).unwrap();
        let report = run(&path).unwrap();
        assert!(report.committed && report.before.marker.is_some());
        assert_eq!(Connection::open(&path).unwrap().query_row::<i64, _, _>("SELECT COUNT(*) FROM manifest WHERE key = 'starter_seed_removal'", [], |r| r.get(0)).unwrap(), 1);
        cleanup(&path);
    }

    #[test]
    fn the_guard_allows_only_the_marker_row_in_manifest() {
        let path = fixture("marker-guard");
        let c = Connection::open(&path).unwrap();
        c.execute_batch("CREATE TRIGGER sneaky2 AFTER DELETE ON market_orders BEGIN UPDATE manifest SET value = 'changed' WHERE key = 'k'; END;").unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        assert!(run(&path).unwrap_err().to_string().contains("kept table would have changed"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        cleanup(&path);
    }

    // 5
    #[test]
    fn a_live_wal_or_a_held_lock_is_refused_and_nothing_changes() {
        let path = fixture("wal");
        let live = Connection::open(&path).unwrap();
        let _: String = live.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).unwrap();
        live.execute("UPDATE seed_stock SET quantity = quantity + 1 WHERE type_id = 34", []).unwrap(); // frames in -wal
        let error = run(&path).unwrap_err();
        assert!(error.to_string().contains("refused"), "{error}");
        assert_eq!(live.query_row::<i64, _, _>("SELECT COUNT(*) FROM market_orders", [], |row| row.get(0)).unwrap(), 8);
        drop(live);
        cleanup(&path);

        let path = fixture("lock");
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let error = run(&path).unwrap_err();
        assert!(error.to_string().contains("exclusive lock"), "{error}");
        holder.execute_batch("ROLLBACK").unwrap();
        drop(holder);
        assert_eq!(run(&path).unwrap().before.order_rows, 8, "nothing was stripped by the refused run");
        cleanup(&path);
    }

    // 6 (the real daemon boot is the rehearsal in the hand-in report)
    #[test]
    fn new_ids_start_above_the_floors_and_only_seed_stock_is_left_to_sell() {
        let path = fixture("boot");
        run(&path).unwrap();
        let c = Connection::open(&path).unwrap();
        c.execute(
            "INSERT INTO market_orders (owner_id, station_id, solar_system_id, constellation_id, region_id, type_id, price, vol_entered, vol_remaining, bid, issued_at, updated_at)
             VALUES (1, 60000001, 30000001, 20000001, 10000001, 34, 5.0, 1, 1, 1, 't', 't')",
            [],
        )
        .unwrap();
        assert_eq!(c.last_insert_rowid(), DEFAULT_ORDERS_MIN + 1);
        let new_id = c.last_insert_rowid();
        assert!(new_id >= 10_000_000 && new_id < ORDER_ID_CEILING);
        c.execute(
            "INSERT INTO market_order_events (event_type, order_id, owner_id, state, source, price, vol_remaining, type_id, range_value, vol_entered, bid, issued_at, station_id, region_id, solar_system_id, constellation_id, occurred_at)
             VALUES ('placed', 1, 1, 'open', 'player', 5.0, 1, 34, 0, 1, 1, 't', 60000001, 10000001, 30000001, 20000001, 't')",
            [],
        )
        .unwrap();
        assert_eq!(c.last_insert_rowid(), DEFAULT_EVENTS_MIN + 1);
        cleanup(&path);
    }
}
