//! Bounded workspace file access.
//!
//! A file whose bytes never arrive (an evicted cloud file, a stalled network mount) used to hang
//! its read forever and hold a blocking thread; repeated opens compounded it. Every workspace
//! open/read and header sniff that can touch such a mount now runs through this gate:
//!
//! - a deadline covers waiting for a slot plus the open and first bytes (for previews, the first
//!   streamed chunk). Total transfer after the first bytes is not bounded, so large healthy files
//!   stream as before.
//! - at most [`MAX_CONCURRENT_READS`] bounded phases run at once, so stuck reads cannot crowd out
//!   healthy ones: each stuck read frees its slot at the deadline, and queued reads are served in
//!   order.
//! - a path whose blocking work outlived its deadline is marked stuck; later reads of that path
//!   fail fast with the same problem instead of piling up more parked threads. The mark clears
//!   when the abandoned work finally returns, so a retry after the mount recovers works.
//!
//! On deadline the read fails with [`FileNotResponding`], which `problem` words as a retryable
//! problem naming the file. The daemon's other work is never blocked: the gate is async, and the
//! abandoned blocking thread is the only resource a stuck mount keeps.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use tokio::sync::Semaphore;

/// How long an open may take to produce its first bytes before the read fails as not responding.
/// Generous for slow-but-healthy mounts (a cloud placeholder's first byte normally lands in well
/// under a second); the error is retryable, so a file that needed longer works on the next try.
pub(crate) const READ_DEADLINE: Duration = Duration::from_secs(10);

/// Bounded phases in flight at once. Reads are short (open plus first bytes), so this is far above
/// healthy concurrency; it exists so stuck mounts queue behind the deadline, not behind each other.
pub(crate) const MAX_CONCURRENT_READS: usize = 16;

/// A workspace file did not answer within the deadline: it may sit on a stalled mount or still be
/// downloading. `name` is the file's display name, which the problem headline carries.
#[derive(Debug)]
pub(crate) struct FileNotResponding {
    pub(crate) name: String,
}

impl std::fmt::Display for FileNotResponding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} isn't responding", self.name)
    }
}

impl std::error::Error for FileNotResponding {}

/// What clients key the not-responding copy on (`packages/koko-client/src/problems.ts`).
pub(crate) const NOT_RESPONDING_SUBJECT: &str = "file_not_responding";

/// The file name a person reads for `path`: its last component, or the whole path when it has none.
pub(crate) fn display_name(path: &std::path::Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

/// One gate: a slot semaphore plus, per path, how many abandoned reads are still parked on it.
/// A path stays marked until the last of them returns, so one read finishing never clears the
/// mark another parked read still needs.
pub(crate) struct ReadGate {
    slots: Arc<Semaphore>,
    stuck: Arc<Mutex<HashMap<String, usize>>>,
}

impl ReadGate {
    pub(crate) fn new(permits: usize) -> Self {
        Self { slots: Arc::new(Semaphore::new(permits)), stuck: Arc::new(Mutex::new(HashMap::new())) }
    }

    fn is_stuck(&self, key: &str) -> bool {
        self.stuck.lock().is_ok_and(|stuck| stuck.contains_key(key))
    }

    /// Mark one abandoned read, unless its work already returned. The done check and the
    /// count change under the one lock the guard's clear also takes, so a return racing
    /// the deadline either prevents the mark or takes exactly its own mark back off.
    fn mark_stuck(&self, key: &str, done: &AtomicBool, marked: &AtomicBool) {
        if let Ok(mut stuck) = self.stuck.lock()
            && !done.load(Ordering::SeqCst)
        {
            marked.store(true, Ordering::SeqCst);
            *stuck.entry(key.to_string()).or_default() += 1;
        }
    }

    fn clear_stuck(&self, key: &str, marked: &AtomicBool) {
        if let Ok(mut stuck) = self.stuck.lock()
            && marked.swap(false, Ordering::SeqCst)
            && let Some(parked) = stuck.get_mut(key)
        {
            *parked -= 1;
            if *parked == 0 {
                stuck.remove(key);
            }
        }
    }

    /// Run blocking `work` (an open/read/sniff) under the gate. `key` identifies the path for the
    /// stuck mark; `name` is what the problem headline calls the file.
    pub(crate) async fn blocking<T, F>(&self, key: &str, name: &str, deadline: Duration, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T> + Send + 'static,
    {
        if self.is_stuck(key) {
            return Err(FileNotResponding { name: name.to_string() }.into());
        }
        let done = Arc::new(AtomicBool::new(false));
        let marked = Arc::new(AtomicBool::new(false));
        let guard = StuckGuard { gate: self.clone_handle(), key: key.to_string(), done: done.clone(), marked: marked.clone() };
        let slots = self.slots.clone();
        let run = async move {
            let _permit = slots.acquire_owned().await.map_err(|_| FileNotResponding { name: name.to_string() })?;
            tokio::task::spawn_blocking(move || {
                let _guard = guard;
                work()
            })
            .await?
        };
        match tokio::time::timeout(deadline, run).await {
            Ok(result) => result,
            Err(_) => {
                // The blocking work may still be parked in the kernel. Mark the path so the next
                // read fails fast instead of parking another thread; the guard clears the mark
                // when the work returns. The slot frees now, at the deadline.
                self.mark_stuck(key, &done, &marked);
                Err(FileNotResponding { name: name.to_string() }.into())
            }
        }
    }

    /// Run async `work` (a locate, a metadata read, a first streamed chunk) under the gate.
    pub(crate) async fn bounded<T, Fut>(&self, key: &str, name: &str, deadline: Duration, work: Fut) -> Result<T>
    where
        Fut: Future<Output = Result<T>>,
    {
        if self.is_stuck(key) {
            return Err(FileNotResponding { name: name.to_string() }.into());
        }
        let slots = self.slots.clone();
        let run = async move {
            let _permit = slots.acquire_owned().await.map_err(|_| FileNotResponding { name: name.to_string() })?;
            work.await
        };
        // No stuck mark here: an abandoned async fs op has no completion hook to clear one, so the
        // next attempt simply runs under the deadline again. The blocking open that follows a
        // successful locate is what marks a path stuck.
        match tokio::time::timeout(deadline, run).await {
            Ok(result) => result,
            Err(_) => Err(FileNotResponding { name: name.to_string() }.into()),
        }
    }

    fn clone_handle(&self) -> Self {
        Self { slots: self.slots.clone(), stuck: self.stuck.clone() }
    }
}

/// Takes this read's stuck mark off when its blocking work returns. A read that never
/// marked (it finished, or timed out still queued for a slot) takes nothing off, so it
/// cannot clear a mark another parked read of the same path still needs.
struct StuckGuard {
    gate: ReadGate,
    key: String,
    done: Arc<AtomicBool>,
    marked: Arc<AtomicBool>,
}

impl Drop for StuckGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::SeqCst);
        self.gate.clear_stuck(&self.key, &self.marked);
    }
}

fn gate() -> &'static ReadGate {
    static GATE: std::sync::OnceLock<ReadGate> = std::sync::OnceLock::new();
    GATE.get_or_init(|| ReadGate::new(MAX_CONCURRENT_READS))
}

/// [`ReadGate::blocking`] on the shared gate with [`READ_DEADLINE`].
pub(crate) async fn blocking<T, F>(key: &str, name: &str, work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    gate().blocking(key, name, READ_DEADLINE, work).await
}

/// [`ReadGate::blocking`] on the shared gate with an explicit deadline (preview phases share one
/// deadline across locate, open and first byte).
pub(crate) async fn blocking_within<T, F>(key: &str, name: &str, deadline: Duration, work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    gate().blocking(key, name, deadline, work).await
}

/// [`ReadGate::bounded`] on the shared gate with an explicit deadline.
pub(crate) async fn bounded_within<T, Fut>(key: &str, name: &str, deadline: Duration, work: Fut) -> Result<T>
where
    Fut: Future<Output = Result<T>>,
{
    gate().bounded(key, name, deadline, work).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    const SHORT: Duration = Duration::from_millis(60);

    fn not_responding(error: &anyhow::Error) -> bool {
        error.chain().any(|cause| cause.downcast_ref::<FileNotResponding>().is_some())
    }

    #[tokio::test]
    async fn a_never_returning_read_fails_within_the_deadline_and_frees_its_slot() {
        let gate = ReadGate::new(1);
        let (release, released) = mpsc::channel::<()>();
        let started = std::time::Instant::now();
        let stuck = gate
            .blocking("stuck.md", "stuck.md", SHORT, move || {
                let _ = released.recv();
                Ok(1)
            })
            .await;
        assert!(not_responding(&stuck.unwrap_err()));
        assert!(started.elapsed() < Duration::from_secs(5), "failed at the deadline, not eventually");
        // The only slot is free again: a healthy read completes while the stuck work is still parked.
        let healthy = gate.blocking("fine.md", "fine.md", SHORT, || Ok(2)).await.unwrap();
        assert_eq!(healthy, 2);
        let _ = release.send(());
    }

    #[tokio::test]
    async fn a_stuck_path_fails_fast_until_its_abandoned_work_returns() {
        let gate = ReadGate::new(2);
        let (release, released) = mpsc::channel::<()>();
        let first = gate
            .blocking("cloud.md", "cloud.md", SHORT, move || {
                let _ = released.recv();
                Ok(1)
            })
            .await;
        assert!(not_responding(&first.unwrap_err()));
        // The mount is still stuck: the next read of the same path fails at once, parking no thread.
        let started = std::time::Instant::now();
        let second = gate.blocking("cloud.md", "cloud.md", Duration::from_secs(30), || Ok(2)).await;
        assert!(not_responding(&second.unwrap_err()));
        assert!(started.elapsed() < SHORT, "fast fail, not another deadline wait");
        // The mount recovers: the abandoned work returns, the mark clears, and the retry reads.
        let _ = release.send(());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(gate.blocking("cloud.md", "cloud.md", SHORT, || Ok(3)).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn a_finishing_read_never_clears_another_parked_reads_mark() {
        let gate = Arc::new(ReadGate::new(2));
        let (release_parked, parked_released) = mpsc::channel::<()>();
        let (release_finishing, finishing_released) = mpsc::channel::<()>();
        let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        // Both reads of the one path start together; the parked one outlives its deadline
        // and marks the path while the other is still running.
        let parked = {
            let gate = gate.clone();
            let started_tx = started_tx.clone();
            tokio::spawn(async move {
                gate.blocking("cloud.md", "cloud.md", SHORT, move || {
                    let _ = started_tx.send(());
                    let _ = parked_released.recv();
                    Ok(1)
                })
                .await
            })
        };
        let finishing = {
            let gate = gate.clone();
            tokio::spawn(async move {
                gate.blocking("cloud.md", "cloud.md", Duration::from_secs(30), move || {
                    let _ = started_tx.send(());
                    let _ = finishing_released.recv();
                    Ok(2)
                })
                .await
            })
        };
        assert!(tokio::time::timeout(Duration::from_secs(5), started_rx.recv()).await.is_ok_and(|started| started.is_some()));
        assert!(tokio::time::timeout(Duration::from_secs(5), started_rx.recv()).await.is_ok_and(|started| started.is_some()));
        assert!(not_responding(&parked.await.unwrap().unwrap_err()));
        // The second read now finishes. It never marked the path, so its return must not
        // clear the parked read's mark: the next read still fails fast.
        let _ = release_finishing.send(());
        assert_eq!(finishing.await.unwrap().unwrap(), 2);
        let started = std::time::Instant::now();
        let next = gate.blocking("cloud.md", "cloud.md", Duration::from_secs(30), || Ok(3)).await;
        assert!(not_responding(&next.unwrap_err()), "the parked read still holds the mark");
        assert!(started.elapsed() < SHORT, "fast fail, not another deadline wait");
        let _ = release_parked.send(());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(gate.blocking("cloud.md", "cloud.md", SHORT, || Ok(4)).await.unwrap(), 4);
    }

    #[tokio::test]
    async fn concurrent_stuck_reads_cannot_exhaust_the_pool_for_healthy_files() {
        let gate = Arc::new(ReadGate::new(2));
        let (release, released) = mpsc::channel::<()>();
        let released = Arc::new(Mutex::new(released));
        let mut stuck = Vec::new();
        for n in 0..2 {
            let gate = gate.clone();
            let released = released.clone();
            stuck.push(tokio::spawn(async move {
                gate.blocking(&format!("stuck-{n}.md"), "stuck.md", SHORT, move || {
                    let _ = released.lock().unwrap().recv();
                    Ok(n)
                })
                .await
            }));
        }
        // Both slots are held by stuck reads; the healthy read queues and still completes once the
        // stuck reads hit their deadline and free their slots.
        let healthy = gate.blocking("fine.md", "fine.md", Duration::from_secs(5), || Ok(7)).await.unwrap();
        assert_eq!(healthy, 7);
        for handle in stuck {
            assert!(not_responding(&handle.await.unwrap().unwrap_err()));
        }
        let _ = release.send(());
    }

    #[tokio::test]
    async fn a_healthy_read_is_unchanged() {
        let gate = ReadGate::new(1);
        assert_eq!(gate.blocking("a.txt", "a.txt", SHORT, || Ok("bytes")).await.unwrap(), "bytes");
        let failed = gate.blocking("a.txt", "a.txt", SHORT, || Err::<(), _>(anyhow::anyhow!("not a file"))).await;
        assert_eq!(failed.unwrap_err().to_string(), "not a file");
    }

    #[tokio::test]
    async fn bounded_async_work_times_out_the_same_way() {
        let gate = ReadGate::new(1);
        let stuck = gate.bounded("slow.md", "slow.md", SHORT, std::future::pending::<Result<()>>()).await;
        assert!(not_responding(&stuck.unwrap_err()));
        assert_eq!(gate.bounded("ok.md", "ok.md", SHORT, async { Ok(4) }).await.unwrap(), 4);
    }
}
