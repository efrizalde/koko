use super::*;

fn at(wall_secs: i64, mono_secs: u64) -> WakeSample {
    WakeSample {
        wall: DateTime::from_timestamp(wall_secs, 0).unwrap(),
        mono: Duration::from_secs(mono_secs),
        locked: None,
        display_asleep: None,
        input_idle: None,
    }
}

fn locked(sample: WakeSample, locked: bool) -> WakeSample {
    WakeSample { locked: Some(locked), ..sample }
}

fn active(sample: WakeSample) -> WakeSample {
    WakeSample { input_idle: Some(Duration::from_secs(1)), ..sample }
}

/// Sample every 5 s from `from` to `to` (mono seconds), wall keeping pace from `wall_from`.
fn run(gate: &mut WakeGate, wall_from: i64, from: u64, to: u64, shape: impl Fn(WakeSample) -> WakeSample) -> Option<WakeEvent> {
    let mut event = None;
    let mut mono = from;
    while mono <= to {
        event = gate.observe(shape(at(wall_from + (mono - from) as i64, mono))).or(event);
        mono += 5;
    }
    event
}

#[test]
fn an_awake_machine_is_never_gated() {
    let mut gate = WakeGate::new();
    assert_eq!(run(&mut gate, 1_000, 0, 600, |s| s), None);
    assert!(gate.is_confirmed());
    assert_eq!(gate.last_release(), None, "nothing was held, so no release is recorded");
}

#[test]
fn a_dark_wake_shorter_than_the_stability_window_never_confirms() {
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), false));
    // The lid is closed for an hour: wall time jumps, monotonic time barely moves.
    assert_eq!(gate.observe(locked(at(4_600, 30), true)), Some(WakeEvent::Pending));
    // A 60 s background wake, sampled throughout: still not confirmed.
    assert_eq!(run(&mut gate, 4_605, 35, 90, |s| locked(s, true)), None);
    assert!(!gate.is_confirmed());
    // It suspends again for an hour, then another brief wake: the timers reset, still nothing.
    assert_eq!(gate.observe(locked(at(8_200, 95), true)), None);
    assert_eq!(run(&mut gate, 8_205, 100, 160, |s| locked(s, true)), None);
    assert!(!gate.is_confirmed(), "brief wakes never add up to a confirmed one");
}

#[test]
fn unlocking_confirms_at_once() {
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), false));
    assert_eq!(gate.observe(locked(at(4_600, 30), true)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 60, |s| locked(s, true)), None);
    assert_eq!(gate.observe(locked(at(4_635, 65), false)), Some(WakeEvent::Confirmed(WakeRelease::Unlock)));
    assert!(gate.is_confirmed());
    assert_eq!(gate.last_release(), Some(WakeRelease::Unlock));
}

#[test]
fn sustained_input_confirms_before_the_stability_window() {
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), false));
    // Woke already unlocked (no lock on wake): no unlock transition is coming.
    assert_eq!(gate.observe(locked(at(4_600, 30), false)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 45, |s| active(locked(s, false))), None, "10 s of input is not sustained yet");
    assert_eq!(gate.observe(active(locked(at(4_620, 50), false))), Some(WakeEvent::Confirmed(WakeRelease::SustainedInput)));
}

#[test]
fn input_while_locked_does_not_confirm() {
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), true));
    assert!(!gate.is_confirmed(), "starting locked closes the gate");
    // Typing at the lock screen is activity, but the screen is still locked.
    assert_eq!(run(&mut gate, 1_005, 5, 60, |s| active(locked(s, true))), None);
    assert!(!gate.is_confirmed());
}

#[test]
fn a_stable_awake_window_confirms_and_a_gap_resets_it() {
    let mut gate = WakeGate::new();
    gate.observe(at(1_000, 0));
    // Suspended for an hour, then awake with no session signals (the Linux shape).
    assert_eq!(gate.observe(at(4_600, 30)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 110, |s| s), None, "80 s stable is not the window yet");
    // A sampling gap (another suspend, a frozen process) resets the count.
    assert_eq!(gate.observe(at(4_800, 140)), None);
    assert_eq!(run(&mut gate, 4_805, 145, 225, |s| s), None, "85 s since the gap");
    assert_eq!(gate.observe(at(4_895, 235)), Some(WakeEvent::Confirmed(WakeRelease::StableAwake)));
}

#[test]
fn a_locked_machine_that_stays_awake_runs_on_the_bounded_fallback() {
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), false));
    assert_eq!(gate.observe(locked(at(4_600, 30), true)), Some(WakeEvent::Pending));
    // Nobody unlocks it, but it stays awake: the fallback releases it, so nothing is dropped.
    assert_eq!(run(&mut gate, 4_605, 35, 325, |s| locked(s, true)), None, "295 s locked is not the fallback yet");
    assert_eq!(gate.observe(locked(at(4_905, 335), true)), Some(WakeEvent::Confirmed(WakeRelease::LockedFallback)));
}

#[test]
fn a_wall_clock_jump_closes_the_gate_and_resets_the_timer() {
    let mut gate = WakeGate::new();
    gate.observe(at(1_000, 0));
    // The clock is set back an hour while the machine stays awake.
    assert_eq!(gate.observe(at(1_005 - 3_600, 5)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, -2_590, 10, 60, |s| s), None);
    // Set forward again mid-window: the stability count starts over.
    assert_eq!(gate.observe(at(1_100, 65)), None);
    assert_eq!(run(&mut gate, 1_105, 70, 150, |s| s), None, "85 s since the jump");
    assert_eq!(gate.observe(at(1_195, 160)), Some(WakeEvent::Confirmed(WakeRelease::StableAwake)));
}

#[test]
fn starting_with_the_display_asleep_closes_the_gate_until_it_stays_awake() {
    let mut gate = WakeGate::new();
    let asleep = WakeSample { display_asleep: Some(true), ..at(1_000, 0) };
    assert_eq!(gate.observe(asleep), Some(WakeEvent::Pending));
    // The display wakes but nobody touches anything: the stable window confirms.
    assert_eq!(run(&mut gate, 1_005, 5, 85, |s| WakeSample { display_asleep: Some(false), ..s }), None);
    let awake = WakeSample { display_asleep: Some(false), ..at(1_095, 95) };
    assert_eq!(gate.observe(awake), Some(WakeEvent::Confirmed(WakeRelease::StableAwake)));
}

#[test]
fn sleep_is_named_only_with_sleep_evidence() {
    // A clock jump with no session signals: held, then confirmed, but no sleep evidence.
    let mut gate = WakeGate::new();
    gate.observe(at(1_000, 0));
    assert_eq!(gate.observe(at(4_600, 30)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 125, |s| s), Some(WakeEvent::Confirmed(WakeRelease::StableAwake)));
    assert!(!gate.last_sleep_evidence(), "a clock gap alone never claims sleep");
    assert!(!WakeRelease::StableAwake.waited_reason(false).contains("after sleep"));

    // Locked while the wake was unconfirmed is evidence, and the note may name sleep.
    let mut gate = WakeGate::new();
    gate.observe(locked(at(1_000, 0), false));
    assert_eq!(gate.observe(locked(at(4_600, 30), true)), Some(WakeEvent::Pending));
    assert_eq!(gate.observe(locked(at(4_605, 35), false)), Some(WakeEvent::Confirmed(WakeRelease::Unlock)));
    assert!(gate.last_sleep_evidence());
    assert!(WakeRelease::Unlock.waited_reason(true).contains("after sleep"));
}
