//! Prompt reconnects and awake-time accounting (#600). The peer manager backs off up to five
//! minutes from a member that does not answer, and its discovery tick is five minutes when no
//! client shows Machines. A timer that fires every [`Timing::resume_tick`] samples three clocks
//! and tells apart the gaps that used to look alike:
//!
//! * **Sleep.** The platform's own suspend record advanced: on Linux the boottime clock ran
//!   ahead of the monotonic one, on macOS the continuous clock ran ahead of the absolute one,
//!   and on Windows the suspend/resume notifications bracketed an interval. That is evidence,
//!   not a guess from the wall clock. Waking ends every backoff wait, nudges the members that
//!   dial this machine, keeps last-known found state through a short post-wake grace while the
//!   network comes back ([`peers::Peers::after_resume`]), and a few passes follow over the next
//!   minute while Tailscale reconnects. A dial already in flight is reused, not given up: its
//!   deadline counts awake time only, so it finishes after the wake with the budget it had left
//!   before the sleep (plus any part of the sleep the monotonic clock itself counted, which is
//!   absorbed back). An authoritative removal or refusal still applies at once; the grace only
//!   retains state nobody has contradicted.
//! * **Event-loop stall.** The monotonic clock advanced far past the tick while the wall clock
//!   advanced with it and no suspend was recorded: this process was frozen or starved, the
//!   machine was not asleep. The stall is logged as a warning naming it a stall, never as
//!   sleep, and its excess is absorbed into in-flight deadlines and retention clocks
//!   ([`peers::Peers::absorb_gap`]) so healthy work is not killed for time it could not run.
//!   Backoff waits are not reset and no reconnect passes are scheduled: nothing about the
//!   network changed.
//! * **An unproven gap.** The wall clock jumped ahead of the monotonic one with no suspend
//!   record to explain it (a platform without sleep evidence, a missed resume notification, or
//!   the clock was set). Nothing is claimed: budgets fall back to the wall clock exactly as
//!   before, a diagnostic says so, and the worker is woken for one refresh pass. A network or
//!   relay reconnection alone is likewise never treated as wake evidence; the tailnet poll
//!   below only wakes the worker, it does not pause or absorb any budget.
//!
//! No sleep interval is ever held open in this state machine, so a missed wake signal cannot
//! freeze a budget forever: each gap is classified and closed by the next sample, and the
//! post-wake grace is a bounded awake-time deadline of its own.

use std::time::{Duration, Instant, SystemTime};

use super::Timing;
use super::peers;
use crate::state::AppState;

const TARGET: &str = "koko::network::session";

/// One reading of the clocks. `suspended` is the platform's accumulated suspend time where it
/// reports one; only differences between samples matter.
#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub wall: SystemTime,
    pub mono: Instant,
    pub suspended: Option<Duration>,
}

impl Sample {
    pub fn now() -> Self {
        Sample { wall: SystemTime::now(), mono: Instant::now(), suspended: platform::suspended_total() }
    }
}

/// What a gap between two samples was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gap {
    /// Nothing worth acting on.
    Normal,
    /// The platform recorded `asleep` of suspend. `absorb` is the part of it the monotonic
    /// clock counted anyway (some platforms include suspend in it), which deadlines and
    /// retention clocks get back so they consume awake time only.
    Slept { asleep: Duration, absorb: Duration },
    /// The event loop stalled for `stalled` beyond its tick. Absorb it; do not call it sleep.
    Stalled { stalled: Duration },
    /// The wall clock ran `wall_gap` ahead with no suspend record: fall back to the wall
    /// clock and say so, rather than guessing it was sleep.
    Unproven { wall_gap: Duration },
}

/// Classify the gap between two samples of a timer that ticks every `tick`.
pub fn classify(previous: &Sample, now: &Sample, tick: Duration) -> Gap {
    let mono_elapsed = now.mono.saturating_duration_since(previous.mono);
    // `None`: the clock was set back; that alone is neither sleep nor a stall.
    let wall_elapsed = now.wall.duration_since(previous.wall).ok();
    if let (Some(before), Some(after)) = (previous.suspended, now.suspended) {
        let asleep = after.saturating_sub(before);
        if asleep > tick {
            // Where the monotonic clock excludes suspend, the wall clock ran ahead of it by
            // about the asleep time and deadlines already paused: absorb nothing. Where it
            // includes suspend, wall and monotonic agree and the whole asleep time is given
            // back. Anything between is absorbed in proportion.
            let divergence = wall_elapsed.map_or(Duration::ZERO, |wall| wall.saturating_sub(mono_elapsed));
            return Gap::Slept { asleep, absorb: asleep.saturating_sub(divergence).min(asleep) };
        }
    }
    let wall_ahead = wall_elapsed.map_or(Duration::ZERO, |wall| wall.saturating_sub(mono_elapsed));
    if wall_ahead > tick.saturating_mul(4) {
        return Gap::Unproven { wall_gap: wall_ahead };
    }
    if mono_elapsed > tick.saturating_mul(4) {
        return Gap::Stalled { stalled: mono_elapsed.saturating_sub(tick) };
    }
    Gap::Normal
}

/// Whether this platform reports suspend time, and how, for diagnostics. `None` means gaps
/// fall back to the wall clock ([`Gap::Unproven`]).
pub fn sleep_evidence() -> Option<&'static str> {
    platform::evidence()
}

/// The passes after a wake, from the wake: Tailscale needs a few seconds to reconnect, and the first
/// pass may run before it has.
pub fn resume_passes(timing: &Timing) -> Vec<Duration> {
    [1u32, 3, 8, 20, 45].iter().map(|step| timing.backoff_min.saturating_mul(*step)).collect()
}

/// How long last-known found state survives a wake while the network is still coming back:
/// past the last resume pass and one status poll, capped so it can never linger.
pub fn resume_grace(timing: &Timing) -> Duration {
    let last_pass = resume_passes(timing).last().copied().unwrap_or_default();
    last_pass.saturating_add(timing.status_poll).min(Duration::from_secs(300))
}

/// How often Tailscale is read while a member is not linked.
pub fn status_poll(timing: &Timing, on_battery: bool) -> Duration {
    if on_battery { timing.status_poll.saturating_mul(3) } else { timing.status_poll }
}

impl super::Network {
    /// This machine woke from sleep: retry everyone now and a few times more while Tailscale
    /// reconnects. Dials in flight are reused with their remaining awake budget, and a server
    /// retry hint still holds its member back ([`peers::Peers::due`]).
    pub fn after_resume(self: &std::sync::Arc<Self>) {
        if let Some(running) = self.peers.pass_running_for().filter(|running| *running > Duration::from_secs(60)) {
            tracing::warn!(target: TARGET, running_s = running.as_secs(), "a pass of the machine network was still running at the wake; its dials keep their remaining awake budget");
        }
        let grace_until = Instant::now() + resume_grace(&self.timing);
        self.peers.after_resume(grace_until);
        self.wake();
        let network = self.clone();
        tokio::spawn(async move {
            let started = tokio::time::Instant::now();
            for at in resume_passes(&network.timing) {
                tokio::time::sleep_until(started + at).await;
                network.peers.after_resume(grace_until);
                network.wake();
            }
        });
    }
}

/// Members other than this machine that are not paused, when the network is on and this machine is in it.
fn reachable_members(state: &AppState) -> Vec<String> {
    let network = &state.network;
    let Some(membership) = network.membership().filter(|membership| network.is_enabled() && membership.self_is_member()) else {
        return Vec::new();
    };
    let me = membership.machine_id();
    membership.projection().members().filter(|(id, entry)| **id != me && !entry.paused).map(|(id, _)| id.clone()).collect()
}

/// Read Tailscale once and wake the worker when who is online changed since the last pass.
/// A tailnet change refreshes the worker; it is not wake evidence and absorbs no budget, and
/// dials in flight are reused rather than given up.
async fn poll_tailnet(state: &AppState) {
    let network = &state.network;
    let members = reachable_members(state);
    if !network.peers.any_unlinked(&members) {
        return;
    }
    let Ok(status) = network.tailscale.status().await else { return };
    if status.running && network.peers.signature_changed(&peers::signature(&status)) {
        // A pass updates the signature before it dials, so this repeats only while no pass gets that far.
        let running = network.peers.pass_running_for();
        tracing::debug!(target: TARGET, pass_running_s = ?running.map(|running| running.as_secs()), "the tailnet changed while a member was away; looking now");
        network.wake();
    }
}

/// Runs until the daemon shuts down.
pub async fn run(state: AppState) {
    let network = state.network.clone();
    let tick = network.timing.resume_tick;
    let mut interval = tokio::time::interval(tick);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval.tick().await;
    let mut last = Sample::now();
    let mut next_poll = Instant::now() + network.timing.status_poll;
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = interval.tick() => {}
        }
        let now = Sample::now();
        let gap = classify(&last, &now, tick);
        last = now;
        match gap {
            Gap::Slept { asleep, absorb } => {
                if network.is_enabled() {
                    tracing::info!(
                        target: TARGET,
                        asleep_s = asleep.as_secs(),
                        evidence = sleep_evidence().unwrap_or("none"),
                        "this machine woke up; reconnecting to the other machines now"
                    );
                    if !absorb.is_zero() {
                        network.peers.absorb_gap(absorb);
                    }
                    network.after_resume();
                }
                next_poll = Instant::now() + network.timing.status_poll;
                continue;
            }
            Gap::Stalled { stalled } => {
                // A stall, not sleep: the machine stayed awake and this process could not
                // run. Absorb the excess so in-flight deadlines and retained state keep the
                // awake budget they had, and refresh once.
                tracing::warn!(
                    target: TARGET,
                    stalled_s = stalled.as_secs_f32(),
                    "the machine network event loop stalled; absorbing the stall into in-flight deadlines (this was a stall, not sleep)"
                );
                network.peers.absorb_gap(stalled);
                network.wake();
            }
            Gap::Unproven { wall_gap } => {
                tracing::warn!(
                    target: TARGET,
                    wall_gap_s = wall_gap.as_secs(),
                    evidence = sleep_evidence().unwrap_or("none"),
                    "the wall clock jumped with no sleep evidence to explain it; timeouts and grace periods fall back to the wall clock for this gap"
                );
                network.wake();
            }
            Gap::Normal => {}
        }
        if Instant::now() >= next_poll {
            let on_battery = *state.on_battery.read().unwrap_or_else(|poisoned| poisoned.into_inner()) == Some(true);
            next_poll = Instant::now() + status_poll(&network.timing, on_battery);
            poll_tailnet(&state).await;
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    //! Suspend evidence from the kernel clocks: `CLOCK_BOOTTIME` counts suspend,
    //! `CLOCK_MONOTONIC` does not, so their difference is accumulated suspend time.

    use std::time::Duration;

    fn clock(id: libc::clockid_t) -> Option<Duration> {
        let mut spec = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: spec is a valid out-parameter for the call.
        if unsafe { libc::clock_gettime(id, &mut spec) } != 0 {
            return None;
        }
        Some(Duration::new(spec.tv_sec.max(0) as u64, spec.tv_nsec.clamp(0, 999_999_999) as u32))
    }

    pub fn suspended_total() -> Option<Duration> {
        Some(clock(libc::CLOCK_BOOTTIME)?.saturating_sub(clock(libc::CLOCK_MONOTONIC)?))
    }

    pub fn evidence() -> Option<&'static str> {
        suspended_total().map(|_| "kernel boottime clock")
    }
}

#[cfg(target_os = "macos")]
mod platform {
    //! Suspend evidence from the Mach clocks: `mach_continuous_time` counts sleep,
    //! `mach_absolute_time` does not, so their difference is accumulated sleep time.

    use std::time::Duration;

    #[repr(C)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    unsafe extern "C" {
        fn mach_absolute_time() -> u64;
        fn mach_continuous_time() -> u64;
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
    }

    pub fn suspended_total() -> Option<Duration> {
        let mut info = MachTimebaseInfo { numer: 0, denom: 0 };
        // SAFETY: plain Mach queries; info is a valid out-parameter.
        if unsafe { mach_timebase_info(&mut info) } != 0 || info.denom == 0 {
            return None;
        }
        // SAFETY: plain Mach queries with no pointers to keep.
        let ticks = unsafe { mach_continuous_time().saturating_sub(mach_absolute_time()) };
        let nanos = (ticks as u128) * (info.numer as u128) / (info.denom as u128);
        Some(Duration::from_nanos(nanos.min(u64::MAX as u128) as u64))
    }

    pub fn evidence() -> Option<&'static str> {
        suspended_total().map(|_| "Mach continuous clock")
    }
}

#[cfg(windows)]
mod platform {
    //! Suspend evidence from the system's suspend/resume notifications: each bracketed
    //! interval is added to an accumulated total the sampler reads. A resume notification
    //! that never arrives leaves the interval uncounted (the gap then reads as unproven and
    //! falls back to the wall clock) and the next suspend overwrites the stale start, so no
    //! interval is ever held open. Registration failure means no evidence at all.

    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const DEVICE_NOTIFY_CALLBACK: u32 = 2;
    const PBT_APMSUSPEND: u32 = 4;
    const PBT_APMRESUMECRITICAL: u32 = 6;
    const PBT_APMRESUMESUSPEND: u32 = 7;
    const PBT_APMRESUMEAUTOMATIC: u32 = 18;

    static SUSPENDED_MS: AtomicU64 = AtomicU64::new(0);
    static SUSPEND_START_MS: AtomicU64 = AtomicU64::new(0);
    static REGISTERED: AtomicBool = AtomicBool::new(false);
    static REGISTRATION_FAILED: AtomicBool = AtomicBool::new(false);

    fn wall_ms() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
    }

    unsafe extern "system" fn on_power_event(_context: *mut c_void, event: u32, _setting: *mut c_void) -> u32 {
        match event {
            PBT_APMSUSPEND => SUSPEND_START_MS.store(wall_ms(), Ordering::SeqCst),
            PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND | PBT_APMRESUMECRITICAL => {
                let started = SUSPEND_START_MS.swap(0, Ordering::SeqCst);
                if started != 0 {
                    SUSPENDED_MS.fetch_add(wall_ms().saturating_sub(started), Ordering::SeqCst);
                }
            }
            _ => {}
        }
        0
    }

    #[repr(C)]
    struct SubscribeParameters {
        callback: unsafe extern "system" fn(*mut c_void, u32, *mut c_void) -> u32,
        context: *mut c_void,
    }

    #[link(name = "powrprof")]
    unsafe extern "system" {
        fn PowerRegisterSuspendResumeNotification(flags: u32, recipient: *mut c_void, handle: *mut *mut c_void) -> u32;
    }

    fn ensure_registered() -> bool {
        if REGISTERED.load(Ordering::SeqCst) {
            return true;
        }
        if REGISTRATION_FAILED.load(Ordering::SeqCst) {
            return false;
        }
        let mut parameters = SubscribeParameters { callback: on_power_event, context: std::ptr::null_mut() };
        let mut handle: *mut c_void = std::ptr::null_mut();
        // SAFETY: parameters and handle are valid for the call; the system copies the
        // callback and context, and the registration (and its handle) intentionally lives
        // for the rest of the process, which is how long the sampler needs it.
        let result = unsafe {
            PowerRegisterSuspendResumeNotification(
                DEVICE_NOTIFY_CALLBACK,
                (&mut parameters as *mut SubscribeParameters).cast(),
                &mut handle,
            )
        };
        if result == 0 {
            REGISTERED.store(true, Ordering::SeqCst);
            true
        } else {
            REGISTRATION_FAILED.store(true, Ordering::SeqCst);
            false
        }
    }

    pub fn suspended_total() -> Option<Duration> {
        ensure_registered().then(|| Duration::from_millis(SUSPENDED_MS.load(Ordering::SeqCst)))
    }

    pub fn evidence() -> Option<&'static str> {
        ensure_registered().then_some("suspend/resume notifications")
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod platform {
    //! No sleep record is read on this platform; gaps fall back to the wall clock and the
    //! diagnostic says so.

    use std::time::Duration;

    pub fn suspended_total() -> Option<Duration> {
        None
    }

    pub fn evidence() -> Option<&'static str> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::harness::{Cluster, NodeSpec, WAIT, eventually, linked};
    use koko_protocol::JoinVia;

    fn sample(wall_s: u64, mono: Instant, suspended_s: Option<u64>) -> Sample {
        Sample { wall: SystemTime::UNIX_EPOCH + Duration::from_secs(wall_s), mono, suspended: suspended_s.map(Duration::from_secs) }
    }

    #[test]
    fn recorded_suspend_is_sleep_and_only_the_counted_part_is_absorbed() {
        let tick = Duration::from_secs(5);
        let start = Instant::now();
        // A night asleep where the monotonic clock paused: wall ran 8 h ahead, monotonic one
        // tick, the suspend record grew by the night. Deadlines already paused, absorb none.
        let before = sample(0, start, Some(100));
        let after = sample(8 * 3600 + 5, start + tick, Some(100 + 8 * 3600));
        assert_eq!(classify(&before, &after, tick), Gap::Slept { asleep: Duration::from_secs(8 * 3600), absorb: Duration::ZERO });
        // The same night where the monotonic clock counted the sleep: wall and monotonic
        // agree, so the whole asleep time is absorbed back into the budgets.
        let after = sample(8 * 3600 + 5, start + Duration::from_secs(8 * 3600 + 5), Some(100 + 8 * 3600));
        assert_eq!(
            classify(&before, &after, tick),
            Gap::Slept { asleep: Duration::from_secs(8 * 3600), absorb: Duration::from_secs(8 * 3600) }
        );
        // A brief doze under one tick is not acted on.
        let after = sample(8, start + tick, Some(103));
        assert_eq!(classify(&before, &after, tick), Gap::Normal);
    }

    #[test]
    fn a_stall_is_named_a_stall_and_absorbed_not_called_sleep() {
        let tick = Duration::from_secs(5);
        let start = Instant::now();
        let before = sample(0, start, Some(100));
        // Wall and monotonic advanced together for a minute, no suspend recorded: the loop
        // stalled. Everything past the tick is absorbed so healthy work keeps its budget.
        let after = sample(60, start + Duration::from_secs(60), Some(100));
        assert_eq!(classify(&before, &after, tick), Gap::Stalled { stalled: Duration::from_secs(55) });
        // A busy runtime a little late is neither.
        let after = sample(19, start + Duration::from_secs(19), Some(100));
        assert_eq!(classify(&before, &after, tick), Gap::Normal);
        // The clock set back during a stall still reads as a stall.
        let before = sample(3600, start, Some(100));
        let after = sample(0, start + Duration::from_secs(60), Some(100));
        assert_eq!(classify(&before, &after, tick), Gap::Stalled { stalled: Duration::from_secs(55) });
    }

    #[test]
    fn a_wall_jump_without_sleep_evidence_falls_back_instead_of_guessing() {
        let tick = Duration::from_secs(5);
        let start = Instant::now();
        // No suspend record on this platform: the same night is unproven, never claimed as
        // sleep, and no budget is absorbed.
        let before = sample(0, start, None);
        let after = sample(8 * 3600 + 5, start + tick, None);
        assert_eq!(classify(&before, &after, tick), Gap::Unproven { wall_gap: Duration::from_secs(8 * 3600) });
        // The clock set forward while awake reads the same way, honestly.
        let after = sample(3605, start + tick, Some(100));
        let before = sample(0, start, Some(100));
        assert_eq!(classify(&before, &after, tick), Gap::Unproven { wall_gap: Duration::from_secs(3600) });
        // The clock set back is nothing.
        let before = sample(3600, start, Some(100));
        let after = sample(0, start + tick, Some(100));
        assert_eq!(classify(&before, &after, tick), Gap::Normal);
    }

    #[test]
    fn after_a_wake_the_passes_come_soon_and_stop_within_two_minutes() {
        let passes = resume_passes(&Timing::default());
        assert_eq!(passes.first(), Some(&Duration::from_secs(2)));
        assert!(passes.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(*passes.last().unwrap() <= Duration::from_secs(120), "no reconnect storm: a few passes, then the usual backoff");
        assert_eq!(status_poll(&Timing::default(), false), Duration::from_secs(30));
        assert_eq!(status_poll(&Timing::default(), true), Duration::from_secs(90));
        // The found-state grace covers the passes and one poll, and is capped.
        assert_eq!(resume_grace(&Timing::default()), Duration::from_secs(120));
        let slow = Timing { backoff_min: Duration::from_secs(60), ..Timing::default() };
        assert_eq!(resume_grace(&slow), Duration::from_secs(300));
    }

    /// Slow enough that only the wake can explain a quick reconnect: a growing backoff and a long tick.
    fn sleepy(timing: &mut Timing) {
        timing.backoff_min = Duration::from_secs(4);
        timing.backoff_max = Duration::from_secs(120);
        timing.offline_retry = Duration::from_secs(120);
        timing.tick_idle = Duration::from_secs(300);
        timing.tick_watching = Duration::from_secs(300);
        timing.found_ttl = Duration::from_secs(300);
        // The tests wake the machine by hand; ticks this long never fire on their own.
        timing.resume_tick = Duration::from_secs(600);
        timing.status_poll = Duration::from_secs(600);
    }

    /// `sleeper` slept: its listener and links went away, and the other side, when it is the one that
    /// dials, failed until its wait grew long. The sleeper's settings come back without waking its
    /// worker, as a frozen process's would, and nothing reconnects until it notices the wake.
    async fn sleeps_then_wakes(sleeper_id: &str, other_id: &str) {
        let Some(cluster) = Cluster::new(&[NodeSpec::owner("mac"), NodeSpec::owner("pc")]).map(|cluster| cluster.timing(sleepy)) else {
            return;
        };
        let other = cluster.start_as("mac", other_id, false).await;
        let sleeper = cluster.start_as("pc", sleeper_id, false).await;
        cluster.form(&other, &[&sleeper], JoinVia::Auto).await;
        sleeper.state.network.wake();
        eventually("linked before the sleep", WAIT, || linked(&other, &sleeper)).await;

        let mut settings = sleeper.state.settings.get();
        settings.network.enabled = false;
        sleeper.state.settings.set(settings.clone()).unwrap();
        sleeper.state.network.wake();
        eventually("the other side loses it", WAIT, || other.state.network.peers.link(&sleeper.id()).is_none()).await;
        // The links closing wake the sleeper's worker once more; let that pass run with the network still off.
        tokio::time::sleep(Duration::from_secs(1)).await;
        if other_id < sleeper_id {
            // 4 s after the first failure, 8 s after the second. (Failing to reach a closed port takes
            // seconds on Windows, so the count grows slowly there.)
            eventually("the dialer backs off", Duration::from_secs(45), || other.state.network.peers.status(&sleeper.id()).failures >= 2)
                .await;
        }
        settings.network.enabled = true;
        sleeper.state.settings.set(settings).unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!linked(&other, &sleeper), "nothing reconnects before the wake");

        let woke = Instant::now();
        sleeper.state.network.after_resume();
        eventually("linked again within seconds of the wake", Duration::from_secs(10), || linked(&other, &sleeper)).await;
        assert!(woke.elapsed() < Duration::from_secs(3), "{:?}", woke.elapsed());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_machine_that_dials_reconnects_within_seconds_of_waking() {
        sleeps_then_wakes("00000000-0000-7000-8000-000000000001", "ffffffff-ffff-7fff-8fff-ffffffffffff").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_machine_that_is_dialed_gets_its_dialer_back_within_seconds_of_waking() {
        sleeps_then_wakes("ffffffff-ffff-7fff-8fff-ffffffffffff", "00000000-0000-7000-8000-000000000001").await;
    }
}
