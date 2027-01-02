//! Open-file budget and dead-connection reaping for the daemon's listeners.
//!
//! A daemon started by the macOS login item inherits a soft open-file limit
//! of 256, shared by every client connection, agent, terminal, and watched
//! file. Startup raises that limit toward a generous target, and every
//! accepted connection gets TCP keepalive so a peer that vanished without
//! closing (sleep, network change) frees its descriptor instead of holding
//! it until the daemon restarts.

use std::time::Duration;

/// Soft open-file limit startup aims for. Matches the per-process cap macOS
/// enforces when the hard limit is unlimited, so the raise succeeds there.
const OPEN_FILE_TARGET: u64 = 10_240;

/// Silence before the first keepalive probe. Long enough that a phone
/// briefly offline keeps its connection.
const KEEPALIVE_IDLE: Duration = Duration::from_secs(120);
/// Gap between unanswered probes.
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);
/// Unanswered probes before the connection is dropped: idle plus six
/// intervals is about five minutes of silence.
const KEEPALIVE_RETRIES: u32 = 6;

/// The soft limit to set, or `None` to leave it alone. `hard` is `None` when
/// the hard limit is unlimited. The result never lowers the soft limit and
/// never exceeds the hard limit or the target.
fn raised_soft_limit(soft: u64, hard: Option<u64>) -> Option<u64> {
    let desired = hard.map_or(OPEN_FILE_TARGET, |hard| hard.min(OPEN_FILE_TARGET));
    (desired > soft).then_some(desired)
}

/// Raise the soft open-file limit before state or listeners open. A failure
/// to read or set the limit warns and startup continues on the inherited
/// budget. Windows has no such per-process limit to raise.
#[cfg(unix)]
pub(crate) fn raise_open_file_limit() {
    // SAFETY: getrlimit writes only into the rlimit value passed by pointer.
    let mut limits: libc::rlimit = unsafe { std::mem::zeroed() };
    // SAFETY: `limits` is a valid, writable rlimit for the call.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limits) } != 0 {
        tracing::warn!(error = %std::io::Error::last_os_error(), "could not read the open-file limit; keeping the inherited one");
        return;
    }
    let soft = limits.rlim_cur as u64;
    let hard = (limits.rlim_max != libc::RLIM_INFINITY).then_some(limits.rlim_max as u64);
    let Some(raised) = raised_soft_limit(soft, hard) else {
        tracing::info!(soft, hard = ?hard, "open-file limit already sufficient");
        return;
    };
    limits.rlim_cur = raised as libc::rlim_t;
    // SAFETY: `limits` came from getrlimit with only rlim_cur raised, capped
    // at the hard limit by `raised_soft_limit`.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limits) } != 0 {
        tracing::warn!(
            error = %std::io::Error::last_os_error(),
            soft,
            hard = ?hard,
            "could not raise the open-file limit; keeping the inherited one"
        );
        return;
    }
    tracing::info!(before = soft, after = raised, hard = ?hard, "raised the open-file limit");
}

#[cfg(not(unix))]
pub(crate) fn raise_open_file_limit() {}

/// Tune one accepted connection on either listener: TCP_NODELAY for the
/// small, latency-bound frames, plus keepalive so a gone peer is reaped.
/// A failure to set either option leaves the connection usable, so it is
/// logged at debug level instead of dropping a client over it.
pub(crate) fn tune_accepted(socket: &mut tokio::net::TcpStream) {
    if let Err(error) = socket.set_nodelay(true) {
        tracing::debug!(%error, "could not set TCP_NODELAY on an accepted connection");
    }
    let keepalive =
        socket2::TcpKeepalive::new().with_time(KEEPALIVE_IDLE).with_interval(KEEPALIVE_INTERVAL).with_retries(KEEPALIVE_RETRIES);
    if let Err(error) = socket2::SockRef::from(&*socket).set_tcp_keepalive(&keepalive) {
        tracing::debug!(%error, "could not set TCP keepalive on an accepted connection");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_soft_limit_rises_to_the_target_and_never_goes_down() {
        // The macOS login item's 256 with an unlimited hard limit.
        assert_eq!(raised_soft_limit(256, None), Some(OPEN_FILE_TARGET));
        // A hard limit below the target caps the raise.
        assert_eq!(raised_soft_limit(256, Some(1_024)), Some(1_024));
        // A hard limit above the target still stops at the target.
        assert_eq!(raised_soft_limit(256, Some(1_048_576)), Some(OPEN_FILE_TARGET));
        // Already at or above the target: left alone, never lowered.
        assert_eq!(raised_soft_limit(OPEN_FILE_TARGET, None), None);
        assert_eq!(raised_soft_limit(65_536, Some(1_048_576)), None);
        // A hard limit at or below the soft limit cannot raise anything.
        assert_eq!(raised_soft_limit(1_024, Some(1_024)), None);
        assert_eq!(raised_soft_limit(2_048, Some(1_024)), None);
    }

    #[tokio::test]
    async fn an_accepted_connection_gets_nodelay_and_keepalive() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _client = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (mut accepted, _) = listener.accept().await.unwrap();
        tune_accepted(&mut accepted);
        assert!(accepted.nodelay().unwrap(), "TCP_NODELAY stays on");
        let socket = socket2::SockRef::from(&accepted);
        assert!(socket.keepalive().unwrap(), "keepalive is enabled");
        // Windows exposes no per-socket probe count and reports the values
        // back differently, so the exact timings are checked on Unix, where
        // the login-item limit problem lives.
        #[cfg(unix)]
        {
            assert_eq!(socket.tcp_keepalive_time().unwrap(), KEEPALIVE_IDLE);
            assert_eq!(socket.tcp_keepalive_interval().unwrap(), KEEPALIVE_INTERVAL);
            assert_eq!(socket.tcp_keepalive_retries().unwrap(), KEEPALIVE_RETRIES);
        }
    }
}
