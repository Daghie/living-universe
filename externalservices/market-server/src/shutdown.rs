use std::future::Future;
use std::time::Duration;

use anyhow::{Context, Result};
use market_common::store_fence::{ClaimBusy, LeaseHeld};
use tokio::sync::watch;

/// Time the servers get to finish after a stop.
pub const DRAIN: Duration = Duration::from_secs(10);
/// Locked tries in a row before the start gives up: with the 5 s busy timeout and
/// the 10 s between tries about 10 minutes, longer than any lease and over before
/// the start scripts stop waiting (780 s).
const BUSY_TRIES: u32 = 40;
/// Windows ends a console program about 5 seconds after its window is closed, or
/// on sign-out and shutdown; the lease must be given back before that.
#[cfg_attr(not(windows), allow(dead_code))]
pub const CONSOLE_CLOSE_DRAIN: Duration = Duration::from_secs(3);

pub async fn requested(mut receiver: watch::Receiver<bool>) {
    while !*receiver.borrow_and_update() {
        if receiver.changed().await.is_err() {
            break;
        }
    }
}

/// Listens from the moment it is called (not from the first poll), so a stop that
/// arrives while the market is still loading also gives the lease back.
/// The future resolves to the drain time that stop allows.
/// SIGHUP (terminal closed) stops too, unless the server was started to ignore it (nohup).
#[cfg(unix)]
pub fn listen() -> Result<impl Future<Output = Result<Duration>>> {
    // No /proc (not Linux): hear it.
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    listen_unix(!ignores_hangup(&status))
}

#[cfg(unix)]
fn listen_unix(hear_hangup: bool) -> Result<impl Future<Output = Result<Duration>>> {
    use tokio::signal::unix::{Signal, SignalKind, signal};
    async fn heard(hangup: &mut Option<Signal>) {
        match hangup {
            Some(hangup) => {
                hangup.recv().await;
            }
            None => std::future::pending().await,
        }
    }
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hangup = if hear_hangup {
        Some(signal(SignalKind::hangup())?)
    } else {
        None
    };
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
            _ = heard(&mut hangup) => {}
        }
        Ok(DRAIN)
    })
}

/// The `SigIgn` mask of /proc/self/status; SIGHUP is signal 1, its lowest bit.
#[cfg(unix)]
fn ignores_hangup(status: &str) -> bool {
    status
        .lines()
        .find_map(|line| line.strip_prefix("SigIgn:"))
        .and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok())
        .is_some_and(|mask| mask & 1 == 1)
}

/// Ctrl+C, Ctrl+Break, window close, sign-out and shutdown.
#[cfg(windows)]
pub fn listen() -> Result<impl Future<Output = Result<Duration>>> {
    use tokio::signal::windows;
    let mut interrupt = windows::ctrl_c()?;
    let mut pause = windows::ctrl_break()?;
    let mut close = windows::ctrl_close()?;
    let mut logoff = windows::ctrl_logoff()?;
    let mut off = windows::ctrl_shutdown()?;
    Ok(async move {
        Ok(tokio::select! {
            _=interrupt.recv()=>DRAIN,
            _=pause.recv()=>DRAIN,
            _=close.recv()=>CONSOLE_CLOSE_DRAIN,
            _=logoff.recv()=>CONSOLE_CLOSE_DRAIN,
            _=off.recv()=>CONSOLE_CLOSE_DRAIN,
        })
    })
}

/// Start, and while the lease of a stopped server still runs, count down and try
/// again. A lease that moves forward belongs to a live holder: give up. A locked
/// file is tried again too, at most `BUSY_TRIES` times in a row. Nothing
/// here releases or takes over a lease; only `attempt` claims, under its own rules.
pub async fn when_free<T, F, Fut>(
    mut attempt: F,
    retry: Duration,
    mut say: impl FnMut(String),
) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let mut seen: Option<i64> = None;
    let mut busy = 0;
    loop {
        let error = match attempt().await {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        if error.downcast_ref::<ClaimBusy>().is_some() {
            busy += 1;
            if busy > BUSY_TRIES {
                return Err(error);
            }
            if busy == 1 {
                say("The market file is locked by another program; trying again. Nothing is lost. To stop waiting press Ctrl+C or close this window.".into());
            }
            tokio::time::sleep(retry).await;
            continue;
        }
        busy = 0;
        let Some(held) = error.downcast_ref::<LeaseHeld>() else {
            return Err(error);
        };
        let expires = held.expires_at_ms;
        let left = held.remaining().as_secs();
        match seen {
            Some(before) if expires > before => {
                let who = if held.role == "market" {
                    "another market server is running on this market: use that one, or stop it first"
                } else {
                    "the LU update tool is still working on this market: let it finish, then start again"
                };
                return Err(error.context(who));
            }
            Some(_) => {}
            None => say(format!(
                "{held}\nThis window waits and starts the market by itself. If your launcher has stopped waiting, start again after that time. To stop waiting press Ctrl+C or close it."
            )),
        }
        seen = Some(expires);
        say(format!(
            "  Waiting for the market: {} min {:02} s left (Ctrl+C stops)",
            left / 60,
            left % 60
        ));
        tokio::time::sleep(retry).await;
    }
}

pub async fn run<S, F>(servers: S, signal: F, stop: watch::Sender<bool>) -> Result<()>
where
    S: Future<Output = Result<()>>,
    F: Future<Output = Result<Duration>>,
{
    tokio::pin!(servers);
    tokio::select! {
        result=&mut servers=>result,
        signal=signal=> {
            let grace = signal?;
            let _=stop.send(true);
            tokio::time::timeout(grace,&mut servers).await
                .context("market shutdown exceeded its drain limit; any unfinished writer retains its fence until exit/TTL")?
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    struct Guard(Arc<AtomicBool>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    #[tokio::test]
    async fn signal_notifies_servers_and_drops_their_lifetime_guard_after_drain() {
        let released = Arc::new(AtomicBool::new(false));
        let guard = Guard(Arc::clone(&released));
        let (stop, receiver) = watch::channel(false);
        let server = async move {
            let _guard = guard;
            requested(receiver).await;
            Ok(())
        };
        run(server, async { Ok(Duration::from_secs(1)) }, stop)
            .await
            .unwrap();
        assert!(released.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn stuck_server_is_cancelled_at_the_bound_and_its_guard_is_dropped() {
        let released = Arc::new(AtomicBool::new(false));
        let guard = Guard(Arc::clone(&released));
        let (stop, _receiver) = watch::channel(false);
        let server = async move {
            let _guard = guard;
            std::future::pending::<Result<()>>().await
        };
        assert!(
            run(server, async { Ok(Duration::ZERO) }, stop)
                .await
                .is_err()
        );
        assert!(released.load(Ordering::Acquire));
    }

    fn held(expires_at_ms: i64) -> anyhow::Error {
        LeaseHeld {
            role: "market".into(),
            expires_at_ms,
        }
        .into()
    }

    // Far ahead of any clock: these rows never depend on the time of day.
    const LATER: i64 = i64::MAX / 2;

    #[tokio::test]
    async fn a_held_lease_is_told_once_and_retried_until_it_ends() {
        let mut tries = 0;
        let mut said = Vec::new();
        let started = when_free(
            || {
                tries += 1;
                let outcome = if tries < 4 {
                    Err(held(LATER))
                } else {
                    Ok(tries)
                };
                async move { outcome }
            },
            Duration::ZERO,
            |line| said.push(line),
        )
        .await
        .unwrap();
        assert_eq!(started, 4);
        assert_eq!(said.len(), 4, "{said:?}");
        assert!(said[0].contains("Nothing is lost"), "{said:?}");
        assert!(said[0].contains("start again after that time"), "{said:?}");
        assert!(said[1..].iter().all(|line| line.contains("s left")));
    }

    #[tokio::test]
    async fn a_lease_that_is_renewed_belongs_to_a_live_server_and_ends_the_wait() {
        let mut tries = 0;
        let error = when_free(
            || {
                tries += 1;
                // Stops moving after a while, so a wait without the check ends too.
                let outcome: Result<()> = if tries < 5 {
                    Err(held(LATER + tries))
                } else {
                    Ok(())
                };
                async move { outcome }
            },
            Duration::ZERO,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(tries, 2);
        assert!(
            error
                .to_string()
                .contains("another market server is running")
        );
    }

    #[tokio::test]
    async fn any_other_start_error_is_not_retried() {
        let mut tries = 0;
        let error = when_free(
            || {
                tries += 1;
                // Starts after a few tries, so a wait that retries it still ends.
                let outcome: Result<()> = if tries < 5 {
                    Err(anyhow::anyhow!("market database not found"))
                } else {
                    Ok(())
                };
                async move { outcome }
            },
            Duration::ZERO,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(tries, 1);
        assert_eq!(error.to_string(), "market database not found");
    }

    fn locked() -> anyhow::Error {
        anyhow::anyhow!("database is locked").context(ClaimBusy)
    }

    #[tokio::test]
    async fn a_locked_file_is_tried_again_and_the_live_server_rule_still_holds() {
        let mut tries = 0;
        let error = when_free(
            || {
                tries += 1;
                let outcome: Result<()> = match tries {
                    1 => Err(held(LATER)),
                    2 => Err(locked()),
                    3 => Err(held(LATER + 1)),
                    _ => Ok(()),
                };
                async move { outcome }
            },
            Duration::ZERO,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(tries, 3);
        assert!(
            error
                .to_string()
                .contains("another market server is running")
        );
    }

    #[tokio::test]
    async fn a_file_that_stays_locked_ends_the_wait() {
        let mut tries = 0;
        let error = when_free(
            || {
                tries += 1;
                // Frees in the end, so a wait without the limit ends too.
                let outcome: Result<()> = if tries < 200 { Err(locked()) } else { Ok(()) };
                async move { outcome }
            },
            Duration::ZERO,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(tries, BUSY_TRIES + 1);
        // 5 s busy timeout per try and 10 s between: over before the 780 s of the start scripts.
        assert!(tries * 5 + BUSY_TRIES * 10 < 780, "{tries} tries");
        assert!(error.downcast_ref::<ClaimBusy>().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn an_ignored_hangup_is_seen_in_the_signal_mask() {
        assert!(ignores_hangup("Name:\tx\nSigIgn:\t0000000000000001\n"));
        assert!(!ignores_hangup("SigIgn:\t0000000000001002\n"));
        assert!(!ignores_hangup(""));
    }

    #[test]
    fn a_window_close_leaves_time_to_give_the_lease_back() {
        assert!(CONSOLE_CLOSE_DRAIN < Duration::from_secs(5));
        assert_eq!(DRAIN, Duration::from_secs(10));
    }

    /// A real SIGTERM, SIGINT and SIGHUP reach the listener, also before it is first polled.
    #[cfg(unix)]
    #[tokio::test]
    async fn sigterm_and_ctrl_c_stop_with_the_normal_drain_time() {
        for name in ["-TERM", "-INT", "-HUP"] {
            // Not listen(): the test run itself may be under nohup.
            let stopper = listen_unix(true).unwrap();
            let sent = std::process::Command::new("kill")
                .arg(name)
                .arg(std::process::id().to_string())
                .status()
                .unwrap();
            assert!(sent.success());
            let grace = tokio::time::timeout(Duration::from_secs(5), stopper)
                .await
                .expect("signal not heard")
                .unwrap();
            assert_eq!(grace, DRAIN);
        }
    }
}
