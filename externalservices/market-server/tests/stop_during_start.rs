//! The built program, stopped while it counts down on a left lease. Only a temp file.
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_stop_during_the_countdown_exits_cleanly_and_leaves_the_lease_row_alone() {
    let dir = std::env::temp_dir().join(format!("lu-market-stop-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let database = dir.join("market.sqlite");
    let config = dir.join("market-server.toml");
    std::fs::write(
        &config,
        format!("[storage]\ndatabase_path = '{}'\n", database.display()),
    )
    .unwrap();

    // What a killed market server leaves behind.
    let expires = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 600_000;
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "CREATE TABLE _persistence_owners (owner_role TEXT PRIMARY KEY, epoch INTEGER NOT NULL,
         instance_id TEXT NOT NULL, active INTEGER NOT NULL, exclusive INTEGER NOT NULL DEFAULT 0,
         lease_expires_at INTEGER NOT NULL, acquired_at TEXT NOT NULL, released_at TEXT)",
    )
    .unwrap();
    db.execute(
        "INSERT INTO _persistence_owners VALUES('market',1,'left',1,0,?1,'t',NULL)",
        [expires],
    )
    .unwrap();
    let row = || -> (i64, String, i64, i64, Option<String>) {
        db.query_row(
            "SELECT epoch,instance_id,active,lease_expires_at,released_at FROM _persistence_owners",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap()
    };
    let before = row();

    let mut server = Server(
        Command::new(env!("CARGO_BIN_EXE_market-server"))
            .arg("--config")
            .arg(&config)
            .arg("serve")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let output = BufReader::new(server.0.stdout.take().unwrap());
    let (send, lines) = mpsc::channel();
    std::thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            let _ = send.send(line);
        }
    });
    loop {
        let line = lines
            .recv_timeout(Duration::from_secs(30))
            .expect("no countdown");
        if line.contains("Waiting for the market") {
            break;
        }
    }
    let sent = Command::new("kill")
        .arg("-TERM")
        .arg(server.0.id().to_string())
        .status()
        .unwrap();
    assert!(sent.success());
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = server.0.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the stop did not end the wait");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(status.success(), "{status}");
    let rest: Vec<String> = lines.iter().collect();
    assert!(
        rest.iter()
            .any(|line| line.contains("Market start stopped")),
        "{rest:?}"
    );
    assert_eq!(row(), before, "the lease row is untouched");

    drop(db);
    for name in [
        "market.sqlite",
        "market.sqlite-wal",
        "market.sqlite-shm",
        "market-server.toml",
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
}
