//! Writer protocol shared with tools/lu-update/storeFence.js. This fences cooperating
//! LU writers, not older binaries or arbitrary external SQLite clients.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, params};

pub const WRITER_FENCE_PROTOCOL: u32 = 1;
const LEASE_MS: i64 = 600_000;
const OWNER_ROLE: &str = "market";
const DDL: &str = "CREATE TABLE IF NOT EXISTS _persistence_owners (
 owner_role TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(epoch>0),
 instance_id TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN(0,1)),
 exclusive INTEGER NOT NULL DEFAULT 0 CHECK(exclusive IN(0,1)),
 lease_expires_at INTEGER NOT NULL, acquired_at TEXT NOT NULL, released_at TEXT)";
static OWNERS: OnceLock<Mutex<HashMap<PathBuf, Weak<WriterFence>>>> = OnceLock::new();
static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock before epoch")
        .as_millis() as i64
}

fn raw_connection(path: &Path) -> Result<Connection> {
    let connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    Ok(connection)
}

/// A crashed update can outlive every lease. Inspect canonical and lexical
/// ancestry before reopening a database reached through an installation alias.
fn refuse_unfinished_operation(path: &Path) -> Result<()> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut existing = absolute.clone();
    let mut tail = Vec::new();
    let canonical = loop {
        match existing.canonicalize() {
            Ok(mut value) => {
                for part in tail.iter().rev() {
                    value.push(part);
                }
                break value;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name() else {
                    return Err(error.into());
                };
                tail.push(name.to_os_string());
                existing.pop();
            }
            Err(error) => {
                return Err(error).context("cannot verify the market's LU recovery journal");
            }
        }
    };
    let mut checked = std::collections::HashSet::new();
    for database in [&absolute, &canonical] {
        for parent in database.parent().into_iter().flat_map(Path::ancestors) {
            let journal = parent.join("_backup/lu-data/.lu-update-state.json");
            if !checked.insert(journal.clone()) {
                continue;
            }
            match std::fs::symlink_metadata(&journal) {
                Ok(_) => bail!(
                    "unfinished LU operation journal at {}; run LU recover before starting any market writer (an expired lease is not recovery)",
                    journal.display()
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!(
                            "cannot inspect LU recovery journal {}; market writes refused",
                            journal.display()
                        )
                    });
                }
            }
        }
    }
    Ok(())
}

fn renew_owner(path: &Path, instance: &str, epoch: i64, lease_ms: i64) -> Result<()> {
    let mut connection = raw_connection(path)?;
    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let at = now_ms();
    let changed = tx.execute(
        "UPDATE _persistence_owners SET lease_expires_at=?1
        WHERE owner_role=?2 AND instance_id=?3 AND epoch=?4 AND active=1 AND exclusive=0
        AND lease_expires_at>?5 AND NOT EXISTS(SELECT 1 FROM _persistence_owners
        WHERE owner_role<>?2 AND active=1 AND exclusive=1 AND lease_expires_at>?5)",
        params![at + lease_ms, OWNER_ROLE, instance, epoch, at],
    )?;
    if changed != 1 {
        bail!("market writer fence lost or expired; renewal changed no row");
    }
    tx.commit()?;
    Ok(())
}

/// The writer row is still held. The claim is refused without touching anything;
/// callers may try again, but never take the row over before it expires.
#[derive(Debug)]
pub struct LeaseHeld {
    pub role: String,
    pub expires_at_ms: i64,
}

impl LeaseHeld {
    pub fn remaining(&self) -> Duration {
        Duration::from_millis(self.expires_at_ms.saturating_sub(now_ms()).max(0) as u64)
    }
}

impl std::fmt::Display for LeaseHeld {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let minutes = self.remaining().as_millis().div_ceil(60_000).max(1);
        if self.role == OWNER_ROLE {
            write!(
                f,
                "market database is in use by {}. Nothing is lost. If no other market server is running, \
                 the last one was stopped without giving the market back; it frees itself in about {minutes} minute(s).",
                self.role
            )
        } else {
            // Any other holder is the LU update tool (its role is "maintenance").
            write!(
                f,
                "market database is held by the LU update tool ({} lease). Nothing is lost. Let the update finish. \
                 If no update is running, it was stopped without giving the market back; it frees itself in about {minutes} minute(s).",
                self.role
            )
        }
    }
}

impl std::error::Error for LeaseHeld {}

/// Another connection kept the file locked past the busy timeout, so nothing was
/// claimed. Callers may try again under the same rules as for a held lease.
#[derive(Debug)]
pub struct ClaimBusy;

impl std::fmt::Display for ClaimBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the market file is locked by another program")
    }
}

impl std::error::Error for ClaimBusy {}

fn claim_error(error: rusqlite::Error) -> anyhow::Error {
    let busy = error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy);
    let error = anyhow::Error::from(error);
    if busy {
        error.context(ClaimBusy)
    } else {
        error
    }
}

#[derive(Debug)]
pub struct WriterFence {
    path: PathBuf,
    instance: String,
    epoch: i64,
    lease_ms: i64,
    stopped: Arc<AtomicBool>,
    heartbeat: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl WriterFence {
    fn verify(&self, connection: &Connection, at: i64) -> Result<()> {
        let valid: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM _persistence_owners WHERE owner_role=?1
             AND instance_id=?2 AND epoch=?3 AND active=1 AND exclusive=0 AND lease_expires_at>?4)
             AND NOT EXISTS(SELECT 1 FROM _persistence_owners WHERE owner_role<>?1
             AND active=1 AND exclusive=1 AND lease_expires_at>?4)",
            params![OWNER_ROLE, self.instance, self.epoch, at],
            |row| row.get(0),
        )?;
        if !valid {
            bail!("market writer fence lost or expired; stop and restart after maintenance");
        }
        Ok(())
    }

    pub fn renew(&self) -> Result<()> {
        renew_owner(&self.path, &self.instance, self.epoch, self.lease_ms)
    }

    fn acquire(path: PathBuf, lease_ms: i64, heartbeat: bool) -> Result<Arc<Self>> {
        Self::acquire_configured(path, lease_ms, heartbeat, None)
    }

    fn acquire_configured(
        path: PathBuf,
        lease_ms: i64,
        heartbeat: bool,
        page_size_bytes: Option<u32>,
    ) -> Result<Arc<Self>> {
        refuse_unfinished_operation(&path)?;
        let mut connection = raw_connection(&path)?;
        if let Some(size) = page_size_bytes {
            connection.pragma_update(None, "page_size", size)?;
        }
        let tx = connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(claim_error)?;
        refuse_unfinished_operation(&path)?;
        tx.execute_batch(DDL).map_err(claim_error)?;
        let at = now_ms();
        let busy: Option<LeaseHeld> = tx
            .query_row(
                "SELECT owner_role,lease_expires_at FROM _persistence_owners
            WHERE active=1 AND lease_expires_at>?1 AND (exclusive=1 OR owner_role=?2)
            ORDER BY lease_expires_at DESC LIMIT 1",
                params![at, OWNER_ROLE],
                |row| {
                    Ok(LeaseHeld {
                        role: row.get(0)?,
                        expires_at_ms: row.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(claim_error)?;
        if let Some(held) = busy {
            return Err(held.into());
        }
        let epoch: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(epoch),0)+1 FROM _persistence_owners WHERE owner_role=?1",
                [OWNER_ROLE],
                |row| row.get(0),
            )
            .map_err(claim_error)?;
        let instance = format!(
            "market:{}:{}:{}",
            std::process::id(),
            at,
            NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed)
        );
        tx.execute("INSERT INTO _persistence_owners(owner_role,epoch,instance_id,active,exclusive,lease_expires_at,acquired_at,released_at)
            VALUES(?1,?2,?3,1,0,?4,?5,NULL) ON CONFLICT(owner_role) DO UPDATE SET
            epoch=excluded.epoch,instance_id=excluded.instance_id,active=1,exclusive=0,
            lease_expires_at=excluded.lease_expires_at,acquired_at=excluded.acquired_at,released_at=NULL",
            params![OWNER_ROLE, epoch, instance, at+lease_ms, crate::now_rfc3339()]).map_err(claim_error)?;
        tx.commit().map_err(claim_error)?;
        // WAL permits the commit hook to read through its own, separate connection.
        // No business schema/data is touched before acquiring the owner above.
        connection.pragma_update(None, "journal_mode", "WAL")?;
        let owner = Arc::new(Self {
            path,
            instance,
            epoch,
            lease_ms,
            stopped: Arc::new(AtomicBool::new(false)),
            heartbeat: Mutex::new(None),
        });
        if heartbeat {
            let path = owner.path.clone();
            let instance = owner.instance.clone();
            let stopped = Arc::clone(&owner.stopped);
            let handle = std::thread::spawn(move || {
                loop {
                    std::thread::park_timeout(Duration::from_secs(5));
                    if stopped.load(Ordering::Acquire) {
                        break;
                    }
                    // A blocked heartbeat never authorizes a late commit. The commit
                    // hook checks expiry independently, including cached/autocommit SQL.
                    let _ = renew_owner(&path, &instance, epoch, lease_ms);
                }
            });
            *owner.heartbeat.lock().expect("heartbeat poisoned") = Some(handle);
        }
        Ok(owner)
    }

    fn attach(self: &Arc<Self>, connection: &mut Connection) -> Result<()> {
        let probe = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // Opening the first WAL reader can contend with recovery. This is
        // outside a write transaction, so the normal bounded wait is safe.
        probe.busy_timeout(Duration::from_secs(5))?;
        self.verify(&probe, now_ms())?;
        probe.busy_timeout(Duration::ZERO)?;
        let owner = Arc::clone(self);
        connection.commit_hook(Some(move || {
            // SQLite already holds this database's write lock until after the
            // hook/commit. Maintenance cannot claim the owner row in between
            // this check and the commit. Never query the invoking connection.
            owner.verify(&probe, now_ms()).is_err()
        }))
        .context("install Market writer commit hook")?;
        Ok(())
    }
}

impl Drop for WriterFence {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(handle) = self.heartbeat.get_mut().expect("heartbeat poisoned").take() {
            handle.thread().unpark();
            let _ = handle.join();
        }
        if let Ok(connection) = raw_connection(&self.path) {
            let _ = connection.execute(
                "UPDATE _persistence_owners SET active=0,lease_expires_at=0,released_at=?1
                WHERE owner_role=?2 AND instance_id=?3 AND epoch=?4",
                params![crate::now_rfc3339(), OWNER_ROLE, self.instance, self.epoch],
            );
        }
        if let Some(owners) = OWNERS.get() {
            let mut owners = owners.lock().expect("writer registry poisoned");
            if owners
                .get(&self.path)
                .is_some_and(|weak| std::ptr::eq(weak.as_ptr(), self))
            {
                owners.remove(&self.path);
            }
        }
    }
}

/// Keep this Arc in the runtime so an idle daemon owns its lease before it binds
/// ports and between database connections. PID reuse never overrides a live TTL.
pub fn acquire_writer(path: &Path) -> Result<Arc<WriterFence>> {
    // Schema initialization can create a new database. Merely opening an empty
    // file grants no authority: the atomic owner claim below decides the winner.
    if !path.exists() {
        refuse_unfinished_operation(path)?;
        drop(raw_connection(path)?);
    }
    let path = path
        .canonicalize()
        .with_context(|| format!("market database not found: {}", path.display()))?;
    loop {
        let mut owners = OWNERS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .expect("writer registry poisoned");
        if let Some(weak) = owners.get(&path) {
            if let Some(owner) = weak.upgrade() {
                // An established live owner excludes the updater. If it expired
                // or lost its token, attach/commit checks refuse it; it cannot
                // reacquire behind a recovery journal. No filesystem polling
                // is added to steady-state business connections.
                return Ok(owner);
            }
            // The previous last handle is releasing its row. Do not mistake
            // its still-running destructor for a different live process.
            drop(owners);
            std::thread::yield_now();
            continue;
        }
        let owner = WriterFence::acquire(path.clone(), LEASE_MS, true)?;
        owners.insert(path.clone(), Arc::downgrade(&owner));
        return Ok(owner);
    }
}

pub fn open_writer(path: &Path) -> Result<Connection> {
    let owner = acquire_writer(path)?;
    let mut connection = raw_connection(path)?;
    owner.attach(&mut connection)?;
    Ok(connection)
}

/// A one-transaction offline tool can retain SQLite's exclusive writer lock
/// instead of a renewable lease. Check committed lifetime owners only AFTER
/// taking the lock, and keep this transaction until all business writes finish.
/// Rollback/no-op therefore leaves even the database's bytes unchanged.
pub fn begin_offline_maintenance(connection: &mut Connection) -> Result<rusqlite::Transaction<'_>> {
    let file = connection.path().map(PathBuf::from);
    if let Some(file) = &file {
        refuse_unfinished_operation(file)?;
    }
    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Exclusive)?;
    if let Some(file) = &file {
        refuse_unfinished_operation(file)?;
    }
    let owners_exist:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='_persistence_owners')",[],|row|row.get(0))?;
    if owners_exist {
        let owner:Option<String>=tx.query_row("SELECT owner_role FROM _persistence_owners WHERE active=1 AND lease_expires_at>?1 LIMIT 1",[now_ms()],|row|row.get(0)).optional()?;
        if let Some(owner) = owner {
            bail!(
                "market database is in use by {owner}; stop every writer before offline maintenance"
            );
        }
    }
    Ok(tx)
}

/// Builders must never unlink or rename an existing destination: that would
/// strand the owner row in an old inode while a new writer opens the same path.
pub fn refuse_replacement(path: &Path) -> Result<()> {
    if path.exists() {
        bail!(
            "refused: replacing an existing market database bypasses writer fencing. Build to a NEW output path; preserve the existing world database: {}",
            path.display()
        );
    }
    Ok(())
}

pub fn open_new_writer(path: &Path, page_size_bytes: u32) -> Result<Connection> {
    refuse_unfinished_operation(path)?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("refused: market build path must be new: {}", path.display()))?;
    // The file was just exclusively created. Set this before the first owner
    // table creates SQLite pages, otherwise the seeder's page size is ignored.
    let canonical = path.canonicalize()?;
    let owner =
        WriterFence::acquire_configured(canonical.clone(), LEASE_MS, true, Some(page_size_bytes))?;
    OWNERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .expect("writer registry poisoned")
        .insert(canonical, Arc::downgrade(&owner));
    let mut connection = raw_connection(path)?;
    owner.attach(&mut connection)?;
    Ok(connection)
}

pub fn quick_check_new_build(connection: &Connection) -> Result<()> {
    let mut statement = connection.prepare("PRAGMA quick_check")?;
    let checks = statement.query_map([], |row| row.get::<_, String>(0))?;
    for check in checks {
        let check = check?;
        if check != "ok" {
            bail!("new market database failed quick_check: {check}");
        }
    }
    Ok(())
}

/// Probe binaries without opening configuration, databases, or network ports.
pub fn print_capability_if_requested() -> bool {
    if std::env::args_os().len() == 2
        && std::env::args_os()
            .nth(1)
            .is_some_and(|arg| arg == "--writer-fence-capability")
    {
        println!(
            "{{\"protocol\":{WRITER_FENCE_PROTOCOL},\"ownerRole\":\"market\",\"commitFence\":\"sqlite-commit-hook\",\"replacement\":\"refuse-existing\"}}"
        );
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    static NEXT_TEST: AtomicU64 = AtomicU64::new(1);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "lu-fence-{}-{}.sqlite",
                std::process::id(),
                NEXT_TEST.fetch_add(1, Ordering::Relaxed)
            ));
            let connection = Connection::open(&path).unwrap();
            connection.execute_batch("CREATE TABLE progress(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO progress VALUES(1,'kept')").unwrap();
            Self(path)
        }
        fn owner(&self, ttl: i64) -> Arc<WriterFence> {
            WriterFence::acquire(self.0.canonicalize().unwrap(), ttl, false).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
            }
        }
    }

    #[test]
    fn before_port_owner_blocks_maintenance_and_second_writer() {
        let file = Fixture::new();
        let _owner = file.owner(60_000);
        assert!(WriterFence::acquire(file.0.clone(), 60_000, false).is_err());
        let db = Connection::open(&file.0).unwrap();
        let live: i64 = db
            .query_row(
                "SELECT count(*) FROM _persistence_owners WHERE active=1 AND lease_expires_at>?",
                [now_ms()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(live, 1);
    }

    #[test]
    fn a_held_lease_is_refused_with_the_minutes_left_and_is_not_taken_over() {
        let file = Fixture::new();
        let _owner = file.owner(600_000);
        let row = || -> (i64, String, i64) {
            Connection::open(&file.0)
                .unwrap()
                .query_row(
                    "SELECT epoch,instance_id,lease_expires_at FROM _persistence_owners",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap()
        };
        let before = row();
        let error = WriterFence::acquire(file.0.clone(), 600_000, false).unwrap_err();
        let held = error.downcast_ref::<LeaseHeld>().expect("typed refusal");
        assert_eq!(held.expires_at_ms, before.2);
        let text = error.to_string();
        assert!(text.contains("in about 10 minute(s)"), "{text}");
        assert!(text.contains("Nothing is lost"), "{text}");
        assert_eq!(row(), before, "a refusal changes nothing");
    }

    #[test]
    fn a_lease_of_the_update_tool_is_told_in_its_own_words() {
        let file = Fixture::new();
        let db = Connection::open(&file.0).unwrap();
        db.execute_batch(DDL).unwrap();
        db.execute(
            "INSERT INTO _persistence_owners VALUES('maintenance',1,'update',1,1,?1,'t',NULL)",
            [now_ms() + 600_000],
        )
        .unwrap();
        let text = WriterFence::acquire(file.0.clone(), 600_000, false)
            .unwrap_err()
            .to_string();
        assert!(text.contains("held by the LU update tool"), "{text}");
        assert!(!text.contains("market server"), "{text}");
    }

    #[test]
    fn a_locked_file_is_reported_as_busy_and_claims_nothing() {
        let file = Fixture::new();
        let other = Connection::open(&file.0).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        // Takes the whole busy timeout (5 s).
        let error = WriterFence::acquire(file.0.clone(), 600_000, false).unwrap_err();
        assert!(error.downcast_ref::<ClaimBusy>().is_some(), "{error:#}");
        other.execute_batch("COMMIT").unwrap();
        drop(file.owner(600_000));
    }

    #[test]
    fn a_left_lease_frees_itself_and_a_clean_stop_frees_it_at_once() {
        let file = Fixture::new();
        // No heartbeat and no drop: what a killed server leaves behind.
        let killed = file.owner(2_000);
        assert!(WriterFence::acquire(file.0.clone(), 2_000, false).is_err());
        std::thread::sleep(Duration::from_millis(2_200));
        let next = file.owner(600_000);
        drop(killed);
        drop(next);
        drop(file.owner(600_000));
    }

    #[test]
    fn commit_hook_fences_cached_autocommit_and_transactions_after_token_loss() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        let mut db = raw_connection(&file.0).unwrap();
        owner.attach(&mut db).unwrap();
        db.prepare_cached("UPDATE progress SET value=? WHERE id=1")
            .unwrap()
            .execute(["first"])
            .unwrap();
        let thief = raw_connection(&file.0).unwrap();
        thief
            .execute("UPDATE _persistence_owners SET epoch=epoch+1", [])
            .unwrap();
        assert!(
            db.prepare_cached("UPDATE progress SET value=? WHERE id=1")
                .unwrap()
                .execute(["bad"])
                .is_err()
        );
        let tx = db.transaction().unwrap();
        tx.execute("UPDATE progress SET value='also bad'", [])
            .unwrap();
        assert!(tx.commit().is_err());
        assert_eq!(
            db.query_row("SELECT value FROM progress", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "first"
        );
    }

    #[test]
    fn expiry_renewal_and_replacement_epoch_are_enforced() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        owner.renew().unwrap();
        let mut db = raw_connection(&file.0).unwrap();
        owner.attach(&mut db).unwrap();
        let control = raw_connection(&file.0).unwrap();
        control
            .execute("UPDATE _persistence_owners SET lease_expires_at=0", [])
            .unwrap();
        assert!(owner.renew().is_err());
        assert!(
            db.execute("INSERT INTO progress VALUES(2,'bad')", [])
                .is_err()
        );
        let replacement = file.owner(60_000);
        assert!(replacement.epoch > owner.epoch);
        drop(owner);
        replacement.verify(&control, now_ms()).unwrap();
    }

    #[test]
    fn competing_exclusive_owner_aborts_commit_without_changing_business_data() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        let mut db = raw_connection(&file.0).unwrap();
        owner.attach(&mut db).unwrap();
        let control = raw_connection(&file.0).unwrap();
        control
            .execute(
                "INSERT INTO _persistence_owners VALUES('maintenance',1,'other',1,1,?1,'now',NULL)",
                [now_ms() + 60_000],
            )
            .unwrap();
        assert!(db.execute("DELETE FROM progress", []).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM progress", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn commits_hold_write_lock_against_maintenance_claim() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        let mut db = raw_connection(&file.0).unwrap();
        owner.attach(&mut db).unwrap();
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        tx.execute("UPDATE progress SET value='committed'", [])
            .unwrap();
        let rival = Connection::open(&file.0).unwrap();
        rival.busy_timeout(Duration::ZERO).unwrap();
        assert!(rival.execute_batch("BEGIN IMMEDIATE").is_err());
        tx.commit().unwrap();
    }

    #[test]
    fn new_build_is_exclusive_keeps_configured_pages_and_releases_normally() {
        let file = Fixture::new();
        assert!(refuse_replacement(&file.0).is_err());
        assert!(open_new_writer(&file.0, 8192).is_err());
        let target = file.0.with_extension("new.sqlite");
        {
            let db = open_new_writer(&target, 8192).unwrap();
            db.execute_batch("CREATE TABLE seeded(value); INSERT INTO seeded VALUES('ready')")
                .unwrap();
            assert_eq!(
                db.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                8192
            );
            assert!(open_new_writer(&target, 8192).is_err());
        }
        let db = Connection::open(&target).unwrap();
        assert_eq!(
            db.query_row("SELECT value FROM seeded", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ready"
        );
        assert_eq!(
            db.query_row("SELECT active FROM _persistence_owners", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);
        std::fs::remove_file(target).unwrap();
    }

    #[test]
    fn node_updater_and_rust_writer_share_the_same_protocol() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        let module =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tools/lu-update/storeFence.js");
        let run = |script: &str| {
            let result = std::process::Command::new("node")
                .arg("-e")
                .arg(script)
                .arg(&module)
                .arg(&file.0)
                .output()
                .expect("Node 24+ is required by LU");
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        };
        run(
            "const a=require('node:assert/strict'),f=require(process.argv[1]); a.equal(f.acquireStoreFence(process.argv[2]).refusals[0].code,'LEASE_ACTIVE');",
        );
        drop(owner);
        run(
            "const a=require('node:assert/strict'),f=require(process.argv[1]); a.equal(f.acquireStoreFence(process.argv[2]).ok,true);",
        );
        assert!(WriterFence::acquire(file.0.clone(), 60_000, false).is_err());
    }

    #[test]
    fn offline_maintenance_checks_idle_owners_then_holds_the_physical_lock() {
        let file = Fixture::new();
        let owner = file.owner(60_000);
        let mut db = raw_connection(&file.0).unwrap();
        assert!(begin_offline_maintenance(&mut db).is_err());
        drop(owner);
        let tx = begin_offline_maintenance(&mut db).unwrap();
        let rival = Connection::open(&file.0).unwrap();
        rival.busy_timeout(Duration::ZERO).unwrap();
        assert!(rival.execute_batch("BEGIN IMMEDIATE").is_err());
        tx.execute("UPDATE progress SET value='maintenance'", [])
            .unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn unfinished_operation_blocks_expired_owner_new_build_and_offline_tool_without_writes() {
        let root = std::env::temp_dir().join(format!(
            "lu-journal-{}-{}",
            std::process::id(),
            NEXT_TEST.fetch_add(1, Ordering::Relaxed)
        ));
        let directory = root.join("externalservices/market-server/data/generated");
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("market.sqlite");
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch(DDL).unwrap();
            db.execute_batch("CREATE TABLE saved_progress(owner TEXT,value INTEGER); INSERT INTO saved_progress VALUES('npc-corp',42);
                INSERT INTO _persistence_owners VALUES('maintenance',1,'crashed-updater',1,1,0,'before',NULL)").unwrap();
        }
        let journal = root.join("_backup/lu-data/.lu-update-state.json");
        std::fs::create_dir_all(journal.parent().unwrap()).unwrap();
        let bytes = std::fs::read(&file).unwrap();
        for body in [r#"{"op":"update","phase":"migrating"}"#, "broken JSON"] {
            std::fs::write(&journal, body).unwrap();
            assert!(
                open_writer(&file)
                    .unwrap_err()
                    .to_string()
                    .contains("unfinished LU operation")
            );
            assert!(acquire_writer(&file).is_err());
            let new_file = directory.join("new.sqlite");
            assert!(open_new_writer(&new_file, 4096).is_err());
            assert!(
                !new_file.exists(),
                "journal check must precede file creation"
            );
            let mut db = Connection::open(&file).unwrap();
            assert!(begin_offline_maintenance(&mut db).is_err());
            drop(db);
            assert_eq!(
                std::fs::read(&file).unwrap(),
                bytes,
                "refusal must not change owner rows, schema or business data"
            );
        }
        std::fs::remove_file(&journal).unwrap();
        {
            let db = open_writer(&file).unwrap();
            db.execute("UPDATE saved_progress SET value=43", [])
                .unwrap();
        }
        let db = Connection::open(&file).unwrap();
        assert_eq!(
            db.query_row("SELECT value FROM saved_progress", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            43
        );
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
