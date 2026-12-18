use std::future::Future;
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::sync::watch;

pub async fn requested(mut receiver: watch::Receiver<bool>) {
    while !*receiver.borrow_and_update() {
        if receiver.changed().await.is_err() {
            break;
        }
    }
}

pub async fn signal() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! { result=tokio::signal::ctrl_c()=>result?, _=terminate.recv()=>{} }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

pub async fn run<S, F>(
    servers: S,
    signal: F,
    stop: watch::Sender<bool>,
    grace: Duration,
) -> Result<()>
where
    S: Future<Output = Result<()>>,
    F: Future<Output = Result<()>>,
{
    tokio::pin!(servers);
    tokio::select! {
        result=&mut servers=>result,
        signal=signal=> {
            signal?;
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
        run(server, async { Ok(()) }, stop, Duration::from_secs(1))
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
            run(server, async { Ok(()) }, stop, Duration::ZERO)
                .await
                .is_err()
        );
        assert!(released.load(Ordering::Acquire));
    }
}
