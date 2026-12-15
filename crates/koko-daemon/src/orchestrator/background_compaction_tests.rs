use super::*;
use uuid::Uuid;

fn claude() -> ProviderInstance {
    ProviderInstance::default_for(ProviderKind::ClaudeCode)
}

fn anchor(session: &str, turn: TurnId) -> Anchor {
    Anchor { session_id: session.into(), turn_id: turn, cut: Cut::Through { end: "assistant-uuid".into() }, follows_turn: false }
}

/// Codex, OpenCode, Pi and OMP fork before a turn.
fn anchor_before(session: &str, turn: TurnId, follows_turn: bool) -> Anchor {
    Anchor { session_id: session.into(), turn_id: turn, cut: Cut::Before { turn: "provider-turn".into() }, follows_turn }
}

fn facts(used: u64) -> StartFacts {
    StartFacts {
        enabled: true,
        kind: ProviderKind::ClaudeCode,
        excluded: false,
        session: Some("source".into()),
        anchor: Some(anchor("source", Uuid::now_v7())),
        context: Some(ContextUsage { used_tokens: used, window_tokens: 200_000 }),
        auto_compact_tokens: None,
        start_percent: DEFAULT_BACKGROUND_START_PERCENT,
        copy_pending: false,
        last_attempt: None,
        harness: Some(BackgroundCompaction::Koko),
        adopted: None,
    }
}

#[test]
fn a_copy_starts_once_the_context_reaches_the_start_share_of_the_limit() {
    assert_eq!(start(&facts(149_999)).unwrap_err(), Skip::Small);
    let plan = start(&facts(150_000)).unwrap();
    assert_eq!(plan.source_session_id, "source");
    assert_eq!(plan.context_tokens, 150_000);
}

#[test]
fn the_limit_is_the_auto_compact_threshold_when_it_is_lower_than_the_window() {
    let mut facts = facts(80_000);
    facts.auto_compact_tokens = Some(100_000);
    assert!(start(&facts).is_ok(), "80% of a 100k threshold is past the 75% start");
    facts.auto_compact_tokens = Some(400_000);
    assert_eq!(start(&facts).unwrap_err(), Skip::Small, "the window caps a threshold above it");
}

#[test]
fn no_copy_when_the_switch_is_off_the_harness_has_no_safe_path_or_the_thread_is_excluded() {
    let mut off = facts(190_000);
    off.enabled = false;
    assert_eq!(start(&off).unwrap_err(), Skip::Off);
    let mut cursor = facts(190_000);
    cursor.kind = ProviderKind::Cursor;
    assert_eq!(start(&cursor).unwrap_err(), Skip::Unsupported);
    for kind in [ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp] {
        let mut other = facts(190_000);
        other.kind = kind;
        other.anchor = Some(anchor_before("source", Uuid::now_v7(), true));
        assert_eq!(start(&other).unwrap().kind, kind, "{kind:?} forks before a turn");
    }
    let mut excluded = facts(190_000);
    excluded.excluded = true;
    assert_eq!(start(&excluded).unwrap_err(), Skip::Excluded);
}

#[test]
fn no_copy_without_a_finished_turn_of_the_current_session() {
    let mut none = facts(190_000);
    none.anchor = None;
    assert_eq!(start(&none).unwrap_err(), Skip::NoAnchor);
    let mut other = facts(190_000);
    other.anchor = Some(anchor("older-session", Uuid::now_v7()));
    assert_eq!(start(&other).unwrap_err(), Skip::NoAnchor);
    let mut fresh = facts(190_000);
    fresh.session = None;
    assert_eq!(start(&fresh).unwrap_err(), Skip::NoSession);
    let mut first = facts(190_000);
    first.kind = ProviderKind::Codex;
    first.anchor = Some(anchor_before("source", Uuid::now_v7(), false));
    assert_eq!(start(&first).unwrap_err(), Skip::NoAnchor, "a cut before the session's first turn leaves nothing to compact");
}

#[test]
fn one_copy_at_a_time_and_no_retry_until_the_context_grew() {
    let mut pending = facts(190_000);
    pending.copy_pending = true;
    assert_eq!(start(&pending).unwrap_err(), Skip::Pending);

    let mut retried = facts(160_000);
    retried.last_attempt = Some(Attempt { session_id: "source".into(), context_tokens: 150_000 });
    assert_eq!(start(&retried).unwrap_err(), Skip::Retried, "10k is less than 10% of a 200k limit");
    retried.context = Some(ContextUsage { used_tokens: 170_000, window_tokens: 200_000 });
    assert!(start(&retried).is_ok());

    let mut new_session = facts(160_000);
    new_session.last_attempt = Some(Attempt { session_id: "older-session".into(), context_tokens: 150_000 });
    assert!(start(&new_session).is_ok(), "an attempt on another session does not count");
}

#[test]
fn no_copy_when_the_harness_writes_its_own_summary_or_the_person_turned_those_off() {
    let mut native = facts(190_000);
    native.harness = Some(BackgroundCompaction::Native);
    assert_eq!(start(&native).unwrap_err(), Skip::Native);
    let mut opted_out = facts(190_000);
    opted_out.harness = Some(BackgroundCompaction::OptedOut);
    assert_eq!(start(&opted_out).unwrap_err(), Skip::OptedOut);

    let mut codex = facts(190_000);
    codex.kind = ProviderKind::Codex;
    codex.anchor = Some(anchor_before("source", Uuid::now_v7(), true));
    codex.harness = None;
    assert_eq!(start(&codex).unwrap_err(), Skip::Native, "Codex compacts itself when the switch is on");
    codex.harness = Some(BackgroundCompaction::Koko);
    assert!(start(&codex).is_ok(), "a Codex process started before the switch was turned on gets a copy");
    let mut claude = facts(190_000);
    claude.harness = None;
    assert!(start(&claude).is_ok());
}

#[test]
fn after_a_switch_the_next_copy_is_measured_from_what_the_summary_kept() {
    let adopted = |retained| Some(Adopted { session_id: "source".into(), retained_tokens: retained });
    // A summary kept 80k of a 200k limit: the next copy starts at 80k + 75% of the other 120k.
    let mut kept = facts(169_999);
    kept.adopted = adopted(Some(80_000));
    assert_eq!(start(&kept).unwrap_err(), Skip::Small);
    kept.context = Some(ContextUsage { used_tokens: 170_000, window_tokens: 200_000 });
    assert!(start(&kept).is_ok());

    let mut unmeasured = facts(150_000);
    unmeasured.adopted = adopted(None);
    assert!(start(&unmeasured).is_ok(), "before the copy's first report it counts from zero");
    let mut other = facts(150_000);
    other.adopted = Some(Adopted { session_id: "older-session".into(), retained_tokens: Some(80_000) });
    assert!(start(&other).is_ok(), "a switch to another session does not count");
    let mut nonsense = facts(150_000);
    nonsense.adopted = adopted(Some(250_000));
    assert!(start(&nonsense).is_ok(), "a kept size at or past the limit is ignored");
}

fn plan() -> StartPlan {
    StartPlan {
        kind: ProviderKind::ClaudeCode,
        source_session_id: "source".into(),
        anchor: anchor("source", Uuid::now_v7()),
        context_tokens: 150_000,
    }
}

fn compacted() -> Outcome {
    Outcome {
        session_id: Some("copy".into()),
        compacted: true,
        pre_tokens: Some(150_000),
        post_tokens: Some(20_000),
        context_after: None,
        stop_reason: Some(StopReason::Completed),
        usage: None,
        cost_usd: Some(0.4),
    }
}

#[test]
fn a_copy_is_kept_only_when_it_compacted_into_a_new_and_much_smaller_session() {
    assert_eq!(check_copy(&compacted(), &plan()).unwrap(), ("copy".into(), 150_000, Some(20_000)));

    type Change = fn(&mut Outcome);
    let checks: [(&str, Change); 6] = [
        ("no compaction", |outcome| outcome.compacted = false),
        ("interrupted", |outcome| outcome.stop_reason = Some(StopReason::Interrupted)),
        ("no new session", |outcome| outcome.session_id = None),
        ("the source itself", |outcome| outcome.session_id = Some("source".into())),
        ("barely smaller", |outcome| outcome.post_tokens = Some(100_000)),
        ("size unknown", |outcome| outcome.post_tokens = None),
    ];
    for (case, change) in checks {
        let mut outcome = compacted();
        change(&mut outcome);
        assert_eq!(check_copy(&outcome, &plan()).unwrap_err(), BackgroundCompactionDiscard::ValidationFailed, "{case}");
    }

    let mut from_usage = compacted();
    from_usage.post_tokens = None;
    from_usage.context_after = Some(30_000);
    assert_eq!(check_copy(&from_usage, &plan()).unwrap().2, Some(30_000), "the usage report stands in for the notice's size");
}

#[test]
fn a_harness_that_reports_no_size_until_its_next_reply_is_checked_by_its_own_notice() {
    let mut codex = plan();
    codex.kind = ProviderKind::Codex;
    let mut outcome = compacted();
    outcome.pre_tokens = None;
    outcome.post_tokens = None;
    // What Codex reports as the compaction ends is the summarizing call, about the source's size.
    outcome.context_after = Some(149_000);
    assert_eq!(check_copy(&outcome, &codex).unwrap(), ("copy".into(), 150_000, None));
    outcome.compacted = false;
    assert_eq!(check_copy(&outcome, &codex).unwrap_err(), BackgroundCompactionDiscard::ValidationFailed, "no notice, no switch");
    let mut grew = compacted();
    grew.post_tokens = Some(140_000);
    assert_eq!(check_copy(&grew, &codex).unwrap_err(), BackgroundCompactionDiscard::ValidationFailed, "a size it does report still counts");
}

#[test]
fn opencode_says_it_compacted_in_lower_case() {
    assert!(is_compacted_notice("Context compacted to 18000 tokens"));
    assert!(is_compacted_notice("context compacted"));
    assert!(!is_compacted_notice("Compacting context…"));
    assert!(!is_compacted_notice("Context compaction failed: too short"));
}

struct Log {
    events: Vec<ThreadEvent>,
}

impl Log {
    fn new() -> Self {
        Self { events: Vec::new() }
    }

    fn push(&mut self, turn_id: Option<TurnId>, payload: EventPayload) {
        let seq = self.events.len() as EventSeq + 1;
        self.events.push(ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id, at: chrono::Utc::now(), payload });
    }

    fn turn(&mut self, message: UserMessage, reply: &str) -> TurnId {
        let turn = Uuid::now_v7();
        self.push(Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message, interaction_mode: Default::default() });
        let message_id = Uuid::now_v7();
        self.push(
            Some(turn),
            EventPayload::AssistantMessageCompleted { message_id, origin: EventOrigin::Root, text: reply.into(), thinking: None },
        );
        self.push(
            Some(turn),
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 1,
                terminal_message_id: Some(message_id),
                quiet: false,
            },
        );
        turn
    }

    fn decide(&self, copy: &Copy, current: TurnId) -> Result<Tail, BackgroundCompactionDiscard> {
        self.decide_with(copy, &switch_facts(), current)
    }

    fn decide_with(&self, copy: &Copy, facts: &SwitchFacts, current: TurnId) -> Result<Tail, BackgroundCompactionDiscard> {
        let entries = koko_store::project_transcript(&self.events);
        decide_switch(copy, facts, &self.events, &entries, current)
    }
}

fn switch_facts() -> SwitchFacts {
    SwitchFacts { enabled: true, provider: claude(), session: Some("source".into()), compact_message: false }
}

fn copy_at(turn: TurnId) -> Copy {
    Copy {
        provider: claude(),
        source_session_id: "source".into(),
        session_id: "copy".into(),
        anchor_turn: turn,
        anchor_in_tail: false,
        context_tokens_before: 150_000,
        context_tokens_after: Some(20_000),
        cost_usd: None,
    }
}

/// A log with the anchor turn, then the turn about to be sent (started, as `start_turn_with` sees it).
fn log_with_anchor() -> (Log, TurnId) {
    let mut log = Log::new();
    log.turn(UserMessage::text("first"), "first reply");
    let anchor = log.turn(UserMessage::text("second"), "second reply");
    (log, anchor)
}

fn send(log: &mut Log, text: &str) -> TurnId {
    let turn = Uuid::now_v7();
    log.push(
        Some(turn),
        EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text(text), interaction_mode: Default::default() },
    );
    turn
}

#[test]
fn a_copy_cut_at_the_last_turn_switches_with_nothing_to_carry() {
    let (mut log, anchor) = log_with_anchor();
    let current = send(&mut log, "next");
    assert_eq!(log.decide(&copy_at(anchor), current).unwrap(), Tail { turns: 0, text: None });
}

#[test]
fn turns_after_the_cut_ride_along_as_text() {
    let (mut log, anchor) = log_with_anchor();
    log.turn(UserMessage::text("third question"), "third answer");
    let current = send(&mut log, "next");
    let tail = log.decide(&copy_at(anchor), current).unwrap();
    assert_eq!(tail.turns, 1);
    let text = tail.text.unwrap();
    assert!(text.starts_with("[Koko] This session continues from a compacted copy"), "{text}");
    assert!(text.contains("[User]\nthird question") && text.contains("[Assistant]\nthird answer"), "{text}");
    assert!(!text.contains("second"), "the copy already holds the anchor turn: {text}");
}

#[test]
fn a_copy_cut_before_the_anchor_turn_carries_that_turn_too() {
    let (mut log, anchor) = log_with_anchor();
    log.turn(UserMessage::text("third question"), "third answer");
    let current = send(&mut log, "next");
    let copy = Copy { anchor_in_tail: true, ..copy_at(anchor) };
    let tail = log.decide(&copy, current).unwrap();
    assert_eq!(tail.turns, 2);
    let text = tail.text.unwrap();
    let (second, third) = (text.find("[User]\nsecond").unwrap(), text.find("[User]\nthird question").unwrap());
    assert!(second < third, "oldest first: {text}");
    assert!(text.contains("[Assistant]\nsecond reply"), "{text}");
    assert!(!text.contains("[User]\nfirst"), "the copy holds the turns before the anchor: {text}");

    let mut compact = Log::new();
    compact.turn(UserMessage::text("first"), "first reply");
    let compacting = compact.turn(UserMessage::text("/compact"), "done");
    let current = send(&mut compact, "next");
    let copy = Copy { anchor_in_tail: true, ..copy_at(compacting) };
    assert_eq!(compact.decide(&copy, current).unwrap_err(), BackgroundCompactionDiscard::Stale);
}

#[test]
fn every_unsafe_case_discards_the_copy() {
    use BackgroundCompactionDiscard as Discard;
    let provider = claude();
    type Setup = Box<dyn Fn(&mut Log)>;
    let cases: Vec<(Discard, Setup)> = vec![
        (
            Discard::Reverted,
            Box::new(|log| {
                log.push(
                    None,
                    EventPayload::WorkspaceReverted {
                        to_turn_id: Uuid::now_v7(),
                        commit: "abc".into(),
                        files_restored: false,
                        conversation: RewindConversation::Forked,
                        removed_turn_ids: Vec::new(),
                    },
                )
            }),
        ),
        (
            Discard::Cleared,
            Box::new(move |log| {
                log.push(None, EventPayload::SessionCleared { previous_session_id: Some("source".into()), provider: provider.clone() })
            }),
        ),
        (
            Discard::Stale,
            Box::new(|log| {
                log.push(
                    None,
                    EventPayload::ProviderNotice {
                        level: NoticeLevel::Info,
                        text: koko_drivers::mcp_apps::CONTEXT_COMPACTED.into(),
                        data: None,
                        problem: None,
                    },
                )
            }),
        ),
        (
            Discard::Stale,
            Box::new(|log| {
                log.turn(UserMessage::text("/compact"), "");
            }),
        ),
        (
            Discard::Attachment,
            Box::new(|log| {
                let mut message = UserMessage::text("see this");
                message.parts.push(ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "a.pdf".into(),
                    media_type: "application/pdf".into(),
                    size: 1,
                    duration_ms: None,
                });
                log.turn(message, "seen");
            }),
        ),
        (
            Discard::TailTooLarge,
            Box::new(|log| {
                for n in 0..=MAX_TAIL_TURNS {
                    log.turn(UserMessage::text(format!("turn {n}")), "ok");
                }
            }),
        ),
        (
            Discard::TailTooLarge,
            Box::new(|log| {
                log.turn(UserMessage::text("x".repeat(MAX_TAIL_BYTES)), "ok");
            }),
        ),
    ];
    for (expected, change) in cases {
        let (mut log, anchor) = log_with_anchor();
        change(&mut log);
        let current = send(&mut log, "next");
        assert_eq!(log.decide(&copy_at(anchor), current).unwrap_err(), expected);
    }
}

#[test]
fn a_copy_of_a_session_the_thread_left_or_a_dropped_turn_is_discarded() {
    use BackgroundCompactionDiscard as Discard;
    let (mut log, anchor) = log_with_anchor();
    let current = send(&mut log, "next");
    let copy = copy_at(anchor);

    let mut moved = switch_facts();
    moved.session = Some("another".into());
    assert_eq!(log.decide_with(&copy, &moved, current).unwrap_err(), Discard::SessionChanged);
    let mut account = switch_facts();
    account.provider = ProviderInstance { instance: "work".into(), ..claude() };
    assert_eq!(log.decide_with(&copy, &account, current).unwrap_err(), Discard::SessionChanged);
    let mut off = switch_facts();
    off.enabled = false;
    assert_eq!(log.decide_with(&copy, &off, current).unwrap_err(), Discard::SettingOff);
    let mut compact = switch_facts();
    compact.compact_message = true;
    assert_eq!(log.decide_with(&copy, &compact, current).unwrap_err(), Discard::Superseded);

    assert_eq!(log.decide(&copy_at(Uuid::now_v7()), current).unwrap_err(), Discard::Reverted, "the anchor turn is not in the log");
}

#[test]
fn the_limit_ignores_an_unknown_window() {
    assert_eq!(limit(&ContextUsage { used_tokens: 1, window_tokens: 0 }, Some(90_000)), 90_000);
    assert_eq!(limit(&ContextUsage { used_tokens: 1, window_tokens: 0 }, None), 0);
    assert_eq!(
        start(&StartFacts { context: Some(ContextUsage { used_tokens: 10, window_tokens: 0 }), ..facts(0) }).unwrap_err(),
        Skip::Small
    );
}

#[test]
fn only_two_copies_are_prepared_at_once_and_one_per_thread() {
    let compactions = BackgroundCompactions::default();
    let (a, b, c) = (ThreadId::now_v7(), ThreadId::now_v7(), ThreadId::now_v7());
    assert!(compactions.claim(a));
    assert!(!compactions.claim(a));
    assert!(compactions.claim(b));
    assert!(!compactions.claim(c), "the daemon prepares at most {MAX_PREPARING} at once");
    compactions.release(a);
    assert!(!compactions.preparing(a));
    assert!(compactions.claim(c));
}
