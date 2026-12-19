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

#[test]
fn a_strict_gate_never_opens_on_a_locked_false_wake() {
    let mut gate = WakeGate::strict();
    gate.observe(locked(at(1_000, 0), false));
    // The lid is closed for an hour, then a locked false wake stays awake far past the normal
    // locked fallback: for remote runs that is still not awake (#600).
    assert_eq!(gate.observe(locked(at(4_600, 30), true)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 900, |s| active(locked(s, true))), None, "input at the lock screen is not a wake");
    assert!(!gate.is_confirmed(), "a locked false wake never confirms, however long it lasts");
    // It falls back to sleep, then wakes locked again: the pending state is restored, not spent.
    assert_eq!(gate.observe(locked(at(9_000, 905), true)), None);
    assert_eq!(run(&mut gate, 9_005, 910, 1_200, |s| locked(s, true)), None);
    assert!(!gate.is_confirmed());
    // Only the unlock opens it.
    assert_eq!(gate.observe(locked(at(9_300, 1_205), false)), Some(WakeEvent::Confirmed(WakeRelease::Unlock)));
    assert!(gate.is_confirmed());
}

#[test]
fn a_strict_gate_opens_on_sustained_input_while_unlocked() {
    let mut gate = WakeGate::strict();
    gate.observe(locked(at(1_000, 0), false));
    // Woke already unlocked, so no unlock transition is coming; sustained input is the real wake.
    assert_eq!(gate.observe(locked(at(4_600, 30), false)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 45, |s| active(locked(s, false))), None, "10 s of input is not sustained yet");
    assert_eq!(gate.observe(active(locked(at(4_620, 50), false))), Some(WakeEvent::Confirmed(WakeRelease::SustainedInput)));
}

#[test]
fn a_strict_gate_without_lock_signals_still_confirms_on_the_stable_window() {
    let mut gate = WakeGate::strict();
    gate.observe(at(1_000, 0));
    // No session signals on this platform: a brief dark wake still never confirms, and a machine
    // that stays awake confirms on the stable window, so nothing freezes forever.
    assert_eq!(gate.observe(at(4_600, 30)), Some(WakeEvent::Pending));
    assert_eq!(run(&mut gate, 4_605, 35, 90, |s| s), None, "a brief wake is not the window yet");
    assert_eq!(gate.observe(at(8_200, 95)), None, "re-suspending resets the window");
    assert_eq!(run(&mut gate, 8_205, 100, 185, |s| s), None);
    assert_eq!(gate.observe(at(8_300, 195)), Some(WakeEvent::Confirmed(WakeRelease::StableAwake)));
}

#[test]
fn a_strict_gate_ignores_awake_sampling_gaps_but_not_sleep() {
    let mut gate = WakeGate::strict();
    gate.observe(locked(at(1_000, 0), false));
    // Its consumers sample irregularly: five awake minutes between samples, clocks agreeing,
    // is not a suspend and must not hold remote reads.
    assert_eq!(gate.observe(locked(at(1_300, 300), false)), None);
    assert!(gate.is_confirmed());
    // Sleep makes the wall clock run ahead of the monotonic one: that closes it.
    assert_eq!(gate.observe(locked(at(4_900, 330), true)), Some(WakeEvent::Pending));
    assert!(!gate.is_confirmed());
}

#[test]
fn held_time_starts_at_the_last_awake_sample_only_with_sleep_evidence() {
    // Locked at the resume sample: the sleep itself is held, from the last awake sample.
    let mut gate = WakeGate::strict();
    gate.observe(locked(at(1_000, 0), false));
    gate.observe(locked(at(1_300, 300), false));
    assert_eq!(gate.observe(locked(at(4_900, 330), true)), Some(WakeEvent::Pending));
    assert_eq!(gate.held_since(), Some(DateTime::from_timestamp(1_300, 0).unwrap()));
    assert_eq!(gate.observe(locked(at(5_200, 360), false)), Some(WakeEvent::Confirmed(WakeRelease::Unlock)));
    assert_eq!(gate.held_since(), Some(DateTime::from_timestamp(1_300, 0).unwrap()), "read with the confirmation");

    // No lock or display evidence: a bare clock jump is not guessed into held time, so only
    // the pending window itself is held.
    let mut gate = WakeGate::strict();
    gate.observe(at(1_000, 0));
    assert_eq!(gate.observe(at(4_600, 30)), Some(WakeEvent::Pending));
    assert_eq!(gate.held_since(), Some(DateTime::from_timestamp(4_600, 0).unwrap()));
}
