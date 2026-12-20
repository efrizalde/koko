//! Confirmed wake (#419): a due schedule does not start into a brief background wake.
//!
//! The scheduler loop samples the wall clock against a monotonic clock, plus the session signals the
//! platform exposes (screen locked, display asleep, seconds since the last input). A sample that arrives
//! far later than its pace, or a wall clock that jumped against the monotonic one, means the machine
//! suspended (or the clock was set): the gate closes and due runs wait, unclaimed, so nothing is dropped
//! and catch-up still coalesces them once the gate opens.
//!
//! The gate opens on the first of: the screen unlocking, sustained input while the screen is not locked,
//! a stable-awake sampling window with the screen unlocked (or its state unknown), or a longer stable
//! window while locked, so an unattended machine that stays awake still runs its schedules. Sampling gaps
//! and further clock jumps reset the stability and input timers, so a dark wake shorter than the stability
//! window never starts a run: the next sample after it re-suspends is a gap, and the timers start over.
//!
//! The strict gate ([`WakeGate::strict`], #600) is for the remote read and auto-retry paths only: a
//! dark wake or a locked false wake never opens it, however long the machine stays awake locked. Only
//! an unlock, or sustained input while unlocked, counts as a real wake there. Where the platform
//! exposes no lock signal, the stable window still carries the confirmation, so a missed signal
//! cannot freeze those paths forever. The rest of the app keeps the normal gate above.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

/// How often the loop samples while the gate is closed.
pub const SAMPLE_WHILE_PENDING: Duration = Duration::from_secs(5);
/// Continuous sampling with the screen unlocked (or unknown) that confirms a wake.
const STABLE_WINDOW: Duration = Duration::from_secs(90);
/// Continuous sampling while locked or display-asleep that still confirms one: the bounded fallback for
/// an unattended machine that woke and stayed awake.
const LOCKED_FALLBACK: Duration = Duration::from_secs(300);
/// Input activity spanning this long, with the screen not locked, confirms a wake sooner.
const INPUT_WINDOW: Duration = Duration::from_secs(15);
/// Input this recent counts as activity at a sample.
const INPUT_IDLE_MAX: Duration = Duration::from_secs(6);
/// A sample this much later than the pending pace is a sampling gap and resets the timers.
const MAX_PENDING_GAP: Duration = Duration::from_secs(20);
/// A sample this much later than the confirmed loop's pace means the machine suspended or the process
/// was frozen; either way the wake is no longer confirmed. The loop ticks at most every 30 s.
const MAX_CONFIRMED_GAP: Duration = Duration::from_secs(75);
/// Wall and monotonic elapsed time disagreeing by more than this is a suspend or a clock jump.
const CLOCK_DIVERGENCE: Duration = Duration::from_secs(15);

/// What released a held run, logged and recorded on the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeRelease {
    Unlock,
    SustainedInput,
    StableAwake,
    LockedFallback,
}

impl WakeRelease {
    /// The run-history note for a run that waited, naming the signal that released it. Sleep is
    /// named only with sleep evidence; a clock jump or a sampling gap alone stays plain.
    pub fn waited_reason(self, after_sleep: bool) -> &'static str {
        match (self, after_sleep) {
            (WakeRelease::Unlock, true) => "Waited for a confirmed wake after sleep; released when the screen was unlocked.",
            (WakeRelease::Unlock, false) => "Waited for a confirmed wake; released when the screen was unlocked.",
            (WakeRelease::SustainedInput, true) => "Waited for a confirmed wake after sleep; released by sustained input.",
            (WakeRelease::SustainedInput, false) => "Waited for a confirmed wake; released by sustained input.",
            (WakeRelease::StableAwake, true) => "Waited for a confirmed wake after sleep; released after the computer stayed awake.",
            (WakeRelease::StableAwake, false) => "Waited for a confirmed wake; released after the computer stayed awake.",
            (WakeRelease::LockedFallback, true) => {
                "Waited for a confirmed wake after sleep; released after the computer stayed awake while locked."
            }
            (WakeRelease::LockedFallback, false) => "Waited for a confirmed wake; released after the computer stayed awake while locked.",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            WakeRelease::Unlock => "unlock",
            WakeRelease::SustainedInput => "sustained input",
            WakeRelease::StableAwake => "stable awake window",
            WakeRelease::LockedFallback => "locked stable-awake fallback",
        }
    }
}

/// One reading of the clocks and the session. `None` signals are ones this platform does not expose.
#[derive(Debug, Clone, Copy)]
pub struct WakeSample {
    pub wall: DateTime<Utc>,
    /// Monotonic time since an arbitrary origin; only differences matter.
    pub mono: Duration,
    pub locked: Option<bool>,
    pub display_asleep: Option<bool>,
    pub input_idle: Option<Duration>,
}

/// A change of the gate, for logging and for telling clients a held schedule moved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeEvent {
    /// The machine suspended (or the clock jumped): due runs wait from here.
    Pending,
    /// The wake is confirmed by this signal: held runs may start.
    Confirmed(WakeRelease),
}

#[derive(Debug)]
pub struct WakeGate {
    /// Strict gates (#600) never open on the locked fallback: a locked false wake is not awake.
    strict: bool,
    confirmed: bool,
    started: bool,
    last_wall: DateTime<Utc>,
    last_mono: Duration,
    stable_since: Option<Duration>,
    input_since: Option<Duration>,
    last_locked: Option<bool>,
    last_release: Option<WakeRelease>,
    /// Sleep evidence for the pending episode: the screen was locked or the display asleep while
    /// the wake was unconfirmed. A clock jump or a sampling gap alone is not evidence, and where
    /// the platform exposes neither signal there is none, so lateness stays plain there.
    pending_sleep_evidence: bool,
    last_sleep_evidence: bool,
    /// When the current or most recent pending episode began, for giving held time back (#600).
    /// With lock or display evidence at the resume sample it is the last awake sample before the
    /// sleep, so the sleep itself is held too. Without evidence it is the resume sample, so a
    /// bare clock jump is never guessed into held time.
    held_since: Option<DateTime<Utc>>,
}

impl Default for WakeGate {
    fn default() -> Self {
        Self::new()
    }
}

impl WakeGate {
    /// Confirmed until a sample says otherwise, so a schedule due while the machine plainly stayed awake
    /// is never delayed. The first sample closes the gate when the screen is already locked or the
    /// display asleep, which is how a daemon starting inside a background wake is caught.
    pub fn new() -> Self {
        WakeGate {
            strict: false,
            confirmed: true,
            started: false,
            last_wall: DateTime::UNIX_EPOCH,
            last_mono: Duration::ZERO,
            stable_since: None,
            input_since: None,
            last_locked: None,
            last_release: None,
            pending_sleep_evidence: false,
            last_sleep_evidence: false,
            held_since: None,
        }
    }

    /// The strict gate for remote runs (#600): after a resume, only an unlock or sustained input
    /// while unlocked is a real wake. A dark wake or a locked false wake that falls back to sleep
    /// restores the pending state through the sampling gap, and one that stays awake locked still
    /// never confirms. Where no lock signal exists, the stable window confirms instead.
    pub fn strict() -> Self {
        WakeGate { strict: true, ..Self::new() }
    }

    pub fn is_confirmed(&self) -> bool {
        self.confirmed
    }

    /// When the current or most recent pending episode began (#600). Read it with the
    /// [`WakeEvent::Confirmed`] that ends the episode to give the held time back once.
    pub fn held_since(&self) -> Option<DateTime<Utc>> {
        self.held_since
    }

    /// The signal that opened the gate most recently; held runs record it.
    pub fn last_release(&self) -> Option<WakeRelease> {
        self.last_release
    }

    /// Whether the most recent confirmed wake carried sleep evidence.
    pub fn last_sleep_evidence(&self) -> bool {
        self.last_sleep_evidence
    }

    /// Why a due run is waiting, worded for a person.
    pub fn waiting_reason(&self) -> &'static str {
        "Waiting for a confirmed wake after sleep; it runs once this computer is really awake."
    }

    fn confirm(&mut self, release: WakeRelease) -> Option<WakeEvent> {
        self.confirmed = true;
        self.stable_since = None;
        self.input_since = None;
        self.last_release = Some(release);
        self.last_sleep_evidence = self.pending_sleep_evidence;
        self.pending_sleep_evidence = false;
        Some(WakeEvent::Confirmed(release))
    }

    pub fn observe(&mut self, sample: WakeSample) -> Option<WakeEvent> {
        let event = self.observe_inner(sample);
        self.last_wall = sample.wall;
        self.last_mono = sample.mono;
        if sample.locked.is_some() {
            self.last_locked = sample.locked;
        }
        event
    }

    fn observe_inner(&mut self, sample: WakeSample) -> Option<WakeEvent> {
        let locked_or_asleep = sample.locked == Some(true) || sample.display_asleep == Some(true);
        if !self.started {
            self.started = true;
            if locked_or_asleep {
                self.confirmed = false;
                self.stable_since = Some(sample.mono);
                self.pending_sleep_evidence = true;
                self.held_since = Some(sample.wall);
                return Some(WakeEvent::Pending);
            }
            return None;
        }
        let mono_delta = sample.mono.saturating_sub(self.last_mono);
        let wall_delta = sample.wall.signed_duration_since(self.last_wall).num_milliseconds();
        let divergence = (wall_delta - mono_delta.as_millis() as i64).unsigned_abs();
        let jumped = divergence > CLOCK_DIVERGENCE.as_millis() as u64;
        if self.confirmed {
            // The strict gate's consumers sample irregularly (a follower between long polls, the
            // outbox between passes), so a plain sampling gap while awake is not a suspend there:
            // only the clocks diverging, which is what sleep does to them, closes it (#600).
            if jumped || (!self.strict && mono_delta > MAX_CONFIRMED_GAP) {
                self.confirmed = false;
                self.stable_since = Some(sample.mono);
                self.input_since = None;
                self.last_release = None;
                self.last_sleep_evidence = false;
                self.pending_sleep_evidence = locked_or_asleep;
                self.held_since = Some(if locked_or_asleep { self.last_wall } else { sample.wall });
                return Some(WakeEvent::Pending);
            }
            return None;
        }
        if locked_or_asleep {
            self.pending_sleep_evidence = true;
        }
        // Unlocking confirms at once, even when the sample that sees it follows a gap: a person is here.
        if self.last_locked == Some(true) && sample.locked == Some(false) && sample.display_asleep != Some(true) {
            return self.confirm(WakeRelease::Unlock);
        }
        if jumped || mono_delta > MAX_PENDING_GAP {
            // A sampling gap or another clock jump: whatever stability was counted is gone.
            self.stable_since = Some(sample.mono);
            self.input_since = None;
            return None;
        }
        let stable_since = *self.stable_since.get_or_insert(sample.mono);
        let stable_for = sample.mono.saturating_sub(stable_since);
        // Sustained input: activity at every sample across the window, screen not locked. Where the lock
        // state is unknown, input still means a person is at a machine that is really awake, never a
        // background wake.
        let active = !locked_or_asleep && sample.input_idle.is_some_and(|idle| idle <= INPUT_IDLE_MAX);
        if active {
            let input_since = *self.input_since.get_or_insert(sample.mono);
            if sample.mono.saturating_sub(input_since) >= INPUT_WINDOW {
                return self.confirm(WakeRelease::SustainedInput);
            }
        } else {
            self.input_since = None;
        }
        if locked_or_asleep {
            // The strict gate has no locked fallback (#600): staying awake locked is a false
            // wake, not a real one, so only an unlock or later sustained input opens it.
            if !self.strict && stable_for >= LOCKED_FALLBACK {
                return self.confirm(WakeRelease::LockedFallback);
            }
        } else if stable_for >= STABLE_WINDOW {
            return self.confirm(WakeRelease::StableAwake);
        }
        None
    }
}

fn mono_now() -> Duration {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed()
}

/// The clocks and session signals as they are now.
pub fn sample_now() -> WakeSample {
    let (locked, display_asleep, input_idle) = platform::session();
    WakeSample { wall: Utc::now(), mono: mono_now(), locked, display_asleep, input_idle }
}

#[cfg(target_os = "macos")]
mod platform {
    //! Session state from CoreGraphics: `CGSessionCopyCurrentDictionary` names the lock, the main
    //! display names its sleep, and the HID event source names the last input.

    use std::ffi::{CString, c_char, c_void};
    use std::time::Duration;

    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFBooleanRef = *const c_void;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
        fn CGMainDisplayID() -> u32;
        fn CGDisplayIsAsleep(display: u32) -> i32;
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(alloc: *const c_void, c_str: *const c_char, encoding: u32) -> CFStringRef;
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    /// `kCGEventSourceStateHIDSystemState`.
    const HID_SYSTEM_STATE: i32 = 1;
    /// `kCGAnyInputEventType`.
    const ANY_INPUT_EVENT: u32 = u32::MAX;

    fn session_locked() -> Option<bool> {
        // SAFETY: the copy is released below; a null dictionary means no GUI session to ask.
        let dict = unsafe { CGSessionCopyCurrentDictionary() };
        if dict.is_null() {
            return None;
        }
        let key_text = CString::new("CGSSessionScreenIsLocked").ok()?;
        // SAFETY: key_text is a valid C string for the call; the string is released below.
        let key = unsafe { CFStringCreateWithCString(std::ptr::null(), key_text.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
        if key.is_null() {
            // SAFETY: dict came from the copy above and is released once.
            unsafe { CFRelease(dict) };
            return None;
        }
        // SAFETY: dict and key are live; the value is borrowed from the dictionary.
        let value = unsafe { CFDictionaryGetValue(dict, key) };
        // The key is absent when the screen is not locked.
        let locked = if value.is_null() {
            Some(false)
        } else {
            // SAFETY: the value for this key is a CFBoolean.
            Some(unsafe { CFBooleanGetValue(value) } != 0)
        };
        // SAFETY: key and dict were created above and are each released once.
        unsafe {
            CFRelease(key);
            CFRelease(dict);
        }
        locked
    }

    pub fn session() -> (Option<bool>, Option<bool>, Option<Duration>) {
        // SAFETY: plain CoreGraphics queries with no pointers to keep.
        let display_asleep = unsafe { CGDisplayIsAsleep(CGMainDisplayID()) != 0 };
        // SAFETY: plain CoreGraphics query with constant arguments.
        let idle = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
        let input_idle = (idle.is_finite() && idle >= 0.0).then(|| Duration::from_secs_f64(idle));
        (session_locked(), Some(display_asleep), input_idle)
    }
}

#[cfg(windows)]
mod platform {
    //! Last-input time from `GetLastInputInfo`. The lock state is not read here, so the stable window
    //! and the locked fallback carry a locked machine; sustained input still means a person is present.

    use std::time::Duration;

    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetTickCount() -> u32;
    }

    pub fn session() -> (Option<bool>, Option<bool>, Option<Duration>) {
        let mut info = LastInputInfo { cb_size: std::mem::size_of::<LastInputInfo>() as u32, dw_time: 0 };
        // SAFETY: info is a valid, sized out-parameter for the call.
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return (None, None, None);
        }
        // SAFETY: plain Win32 query.
        let idle_ms = unsafe { GetTickCount() }.wrapping_sub(info.dw_time);
        (None, None, Some(Duration::from_millis(u64::from(idle_ms))))
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    //! No session signal is read on this platform; the sampling windows carry the confirmation.

    use std::time::Duration;

    pub fn session() -> (Option<bool>, Option<bool>, Option<Duration>) {
        (None, None, None)
    }
}

#[cfg(test)]
#[path = "wake_tests.rs"]
mod tests;
