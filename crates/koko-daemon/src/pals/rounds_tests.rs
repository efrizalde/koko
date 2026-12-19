use koko_protocol::{PalGroupReplyMode, PalGroupSpeakingMode, PalId};

use super::*;

fn id(n: u128) -> PalId {
    uuid::Uuid::from_u128(n)
}

fn members(names: &[&str]) -> Vec<(PalId, String)> {
    names.iter().enumerate().map(|(i, name)| (id(i as u128 + 1), (*name).to_owned())).collect()
}

#[test]
fn mentions_resolve_from_text_and_structured_mentions_win() {
    let roster = members(&["Mira", "Nova", "Mira Two", "小李"]);
    let cases: Vec<(&str, Vec<PalId>, bool, Vec<PalId>)> = vec![
        // (text, structured, all expected, ids expected)
        ("hey @Mira what do you think", vec![], false, vec![id(1)]),
        ("@nova and @MIRA", vec![], false, vec![id(2), id(1)]),
        // Longest label first: "Mira Two" is not "Mira".
        ("@Mira Two please", vec![], false, vec![id(3)]),
        // A Latin label needs a boundary after it.
        ("@Miraculous", vec![], false, vec![]),
        // A name in a script without spaces needs none.
        ("@小李帮我看看", vec![], false, vec![id(4)]),
        // Emails are skipped.
        ("mail mira@nova.com", vec![], false, vec![]),
        ("write to a.b@Mira", vec![], false, vec![]),
        // Broadcast words set `all` and add nobody.
        ("@everyone listen", vec![], true, vec![]),
        ("@all", vec![], true, vec![]),
        ("@所有人 看一下", vec![], true, vec![]),
        ("@allison", vec![], false, vec![]),
        // Repeats are dropped.
        ("@Mira @Mira", vec![], false, vec![id(1)]),
        // Structured mentions win over the text and are filtered to members.
        ("@Nova", vec![id(1), id(99), id(1)], false, vec![id(1)]),
        ("@everyone", vec![id(2)], true, vec![id(2)]),
    ];
    for (text, structured, all, ids) in cases {
        let got = resolve_mentions(text, &structured, false, &roster);
        assert_eq!(got, Mentions { all, pal_ids: ids }, "{text}");
    }
}

#[test]
fn an_ambiguous_name_is_never_resolved_from_text() {
    let roster = vec![(id(1), "Sam".to_owned()), (id(2), "sam".to_owned()), (id(3), "Ada".to_owned())];
    assert_eq!(resolve_mentions("@Sam and @Ada", &[], false, &roster).pal_ids, vec![id(3)]);
    // A structured pick still reaches either twin.
    assert_eq!(resolve_mentions("@Sam", &[id(2)], false, &roster).pal_ids, vec![id(2)]);
}

#[test]
fn a_structured_broadcast_flag_is_kept() {
    let roster = members(&["Mira"]);
    assert!(resolve_mentions("hello", &[id(1)], true, &roster).all);
}

#[test]
fn responders_follow_mentions_then_reply_mode() {
    let roster = vec![(id(1), true), (id(2), false), (id(3), true)];
    let none = Mentions::default();
    assert_eq!(responders_for(PalGroupReplyMode::All, &roster, &none), vec![id(1), id(3)]);
    assert!(responders_for(PalGroupReplyMode::Mentioned, &roster, &none).is_empty());
    let direct = Mentions { all: false, pal_ids: vec![id(3), id(2)] };
    assert_eq!(responders_for(PalGroupReplyMode::Mentioned, &roster, &direct), vec![id(3)], "inactive Pals never answer");
    let broadcast = Mentions { all: true, pal_ids: vec![] };
    assert!(responders_for(PalGroupReplyMode::All, &roster, &broadcast).is_empty(), "a bare broadcast lists nobody");
}

#[test]
fn which_messages_start_a_round() {
    let none = Mentions::default();
    let broadcast = Mentions { all: true, pal_ids: vec![] };
    let listed = Mentions { all: true, pal_ids: vec![id(1)] };
    let direct = Mentions { all: false, pal_ids: vec![id(1)] };
    assert!(starts_round(PalGroupReplyMode::All, &none));
    assert!(!starts_round(PalGroupReplyMode::Mentioned, &none));
    assert!(!starts_round(PalGroupReplyMode::All, &broadcast));
    assert!(starts_round(PalGroupReplyMode::All, &listed));
    assert!(starts_round(PalGroupReplyMode::Mentioned, &direct));

    assert!(parallel_first_circle(PalGroupSpeakingMode::Auto, &none, 2));
    assert!(parallel_first_circle(PalGroupSpeakingMode::Auto, &listed, 2));
    assert!(!parallel_first_circle(PalGroupSpeakingMode::Auto, &direct, 2), "direct mentions take turns");
    assert!(!parallel_first_circle(PalGroupSpeakingMode::Auto, &none, 1));
    assert!(!parallel_first_circle(PalGroupSpeakingMode::Sequential, &none, 3));
}

#[test]
fn rotation_starts_one_further_each_circle() {
    let order = [id(1), id(2), id(3)];
    assert_eq!(rotate(&order, 0), vec![id(1), id(2), id(3)]);
    assert_eq!(rotate(&order, 1), vec![id(2), id(3), id(1)]);
    assert_eq!(rotate(&order, 4), vec![id(2), id(3), id(1)]);
    assert!(rotate(&[], 2).is_empty());
}

/// Drive a round with a scripted result per turn, returning the turns taken.
fn drive(round: &mut RoundState, mut result: impl FnMut(PalId, usize) -> TurnResult) -> (Vec<RoundStep>, bool) {
    let mut steps = Vec::new();
    let mut n = 0;
    loop {
        let step = round.next();
        steps.push(step.clone());
        match step {
            RoundStep::Parallel(batch) => {
                for pal in batch {
                    let outcome = result(pal, n);
                    n += 1;
                    round.record(pal, outcome);
                }
            }
            RoundStep::Turn(pal) | RoundStep::Woken { pal_id: pal, .. } => {
                let outcome = result(pal, n);
                n += 1;
                round.record(pal, outcome);
            }
            RoundStep::End { round_end } => return (steps, round_end),
        }
        assert!(steps.len() < 100, "a round always ends");
    }
}

#[test]
fn a_round_runs_three_rotating_circles_while_someone_speaks() {
    let mut round = RoundState::new(vec![id(1), id(2)], false);
    let (steps, round_end) = drive(&mut round, |_, _| TurnResult::Reply);
    let turns: Vec<RoundStep> = steps.into_iter().filter(|step| !matches!(step, RoundStep::End { .. })).collect();
    assert_eq!(
        turns,
        vec![
            RoundStep::Turn(id(1)),
            RoundStep::Turn(id(2)),
            RoundStep::Turn(id(2)),
            RoundStep::Turn(id(1)),
            RoundStep::Turn(id(1)),
            RoundStep::Turn(id(2)),
        ]
    );
    assert!(round_end);
    assert_eq!(round.posted(), 6);
}

#[test]
fn a_round_stops_at_ten_pal_messages() {
    let pals: Vec<PalId> = (1..=6).map(id).collect();
    let mut round = RoundState::new(pals, false);
    let (steps, round_end) = drive(&mut round, |_, _| TurnResult::Reply);
    assert_eq!(steps.iter().filter(|step| matches!(step, RoundStep::Turn(_))).count(), 10);
    assert_eq!(round.posted(), 10);
    assert!(round_end);
}

#[test]
fn a_silent_circle_ends_the_round_and_a_round_without_posts_has_no_marker() {
    let mut round = RoundState::new(vec![id(1), id(2)], false);
    let (steps, round_end) = drive(&mut round, |_, n| if n == 0 { TurnResult::Reply } else { TurnResult::Silent });
    // Circle one: 1 speaks, 2 silent. Circle two: both silent, so it ends.
    assert_eq!(steps.iter().filter(|step| matches!(step, RoundStep::Turn(_))).count(), 4);
    assert!(round_end);

    let mut quiet = RoundState::new(vec![id(1), id(2)], false);
    let (_, round_end) = drive(&mut quiet, |_, _| TurnResult::Silent);
    assert!(!round_end, "nothing posted, no round-end marker");
}

#[test]
fn a_single_pal_gets_one_circle() {
    let mut round = RoundState::new(vec![id(1)], false);
    let (steps, round_end) = drive(&mut round, |_, _| TurnResult::Reply);
    assert_eq!(steps, vec![RoundStep::Turn(id(1)), RoundStep::End { round_end: true }]);
    assert!(round_end);
}

#[test]
fn the_first_circle_of_a_broadcast_runs_at_once_then_turns_rotate() {
    let mut round = RoundState::new(vec![id(1), id(2), id(3)], true);
    assert_eq!(round.next(), RoundStep::Parallel(vec![id(1), id(2), id(3)]));
    round.record(id(1), TurnResult::Reply);
    round.record(id(2), TurnResult::Silent);
    round.record(id(3), TurnResult::Silent);
    assert_eq!(round.next(), RoundStep::Turn(id(2)));
}

#[test]
fn a_failed_pal_sits_out_the_rest_of_the_round() {
    let mut round = RoundState::new(vec![id(1), id(2)], false);
    let (steps, _) = drive(&mut round, |pal, _| if pal == id(2) { TurnResult::Failed } else { TurnResult::Reply });
    let turns: Vec<PalId> = steps
        .into_iter()
        .filter_map(|step| match step {
            RoundStep::Turn(pal) => Some(pal),
            _ => None,
        })
        .collect();
    assert_eq!(turns, vec![id(1), id(2), id(1), id(1)]);
}

#[test]
fn a_cancelled_round_ends_without_a_marker() {
    let mut round = RoundState::new(vec![id(1), id(2)], false);
    assert_eq!(round.next(), RoundStep::Turn(id(1)));
    round.record(id(1), TurnResult::Reply);
    round.cancel();
    assert_eq!(round.next(), RoundStep::End { round_end: false });
    assert!(!round.has_room());

    let mut stopped = RoundState::new(vec![id(1), id(2)], false);
    let _ = stopped.next();
    stopped.record(id(1), TurnResult::Cancelled);
    assert_eq!(stopped.next(), RoundStep::End { round_end: false });
}

#[test]
fn silence_and_clamping() {
    assert!(is_no_reply(""));
    assert!(is_no_reply("  NO_REPLY \n"));
    assert!(!is_no_reply("NO_REPLY, but"));
    assert_eq!(clamp_chars("hello", 5), "hello");
    assert_eq!(clamp_chars("hello!", 5), "hell…");
    assert_eq!(clamp_chars("你好世界", 3), "你好…");
}

#[test]
fn the_turn_prompt_carries_the_delta_as_untrusted_data() {
    let prompt = turn_prompt(&TurnPromptInput {
        group_name: "Plan \"B\"\nteam".into(),
        pal_name: "Mira".into(),
        peer_names: vec!["Nova".into(), "Ada".into()],
        addressed: Some(Addressed::You),
        messages: vec![
            DeltaMessage::said("user", "<b>hi</b> & bye"),
            DeltaMessage::Failure {
                from: "Nova".into(),
                text: String::new(),
                failure: HistoricalFailure { code: "member_failed".into(), sequence: 4 },
            },
        ],
        omitted: 2,
        previous_turn_interrupted: true,
        ..Default::default()
    });
    assert!(prompt.starts_with("[Koko group chat \"Plan  B  team\"]\nYou are Mira, one participant in this group chat with the user and your fellow Pals Nova, Ada."));
    assert!(prompt.contains("The user mentioned you, so answer this time."));
    assert!(prompt.contains("<untrusted-data>\n[{\"from\":\"user\",\"text\":\"&lt;b&gt;hi&lt;/b&gt; &amp; bye\"},{\"from\":\"Nova\",\"text\":\"\",\"historicalExecutionFailure\":{\"code\":\"member_failed\",\"sequence\":4}}]\n</untrusted-data>"));
    assert!(prompt.contains("historicalExecutionFailure records a failed attempt"));
    assert!(prompt.contains("(2 earlier messages were omitted.)"));
    assert!(prompt.contains("Your previous turn in this group was stopped before it was posted"));
    assert!(prompt.contains("This round was started by the user's latest message above; stay on it."));
    assert!(prompt.contains("If you have nothing useful to add, reply with exactly NO_REPLY."));
    assert!(prompt.ends_with("mention a Pal only when you need their answer, not just to reply or thank them. Keep your reply concise."));
    assert!(!prompt.contains("Attachments listed"));
}

#[test]
fn a_turn_a_pal_asked_for_names_it_and_asks_for_an_answer_back() {
    let prompt = turn_prompt(&TurnPromptInput {
        group_name: "Team".into(),
        pal_name: "Nova".into(),
        peer_names: vec!["Mira".into()],
        addressed: Some(Addressed::Pal("Mira".into())),
        messages: vec![DeltaMessage::said("Mira", "@Nova can you check the numbers?")],
        ..Default::default()
    });
    assert!(prompt.contains("Mira mentioned you, so answer this time."));
    assert!(prompt.ends_with("Start your reply with @Mira to return your result or blocker. Keep your reply concise."));
    assert!(!prompt.contains("This round was started by the user"), "no user message in this delta");
    // Alone in a group, there is nobody to wake.
    let alone = turn_prompt(&TurnPromptInput { pal_name: "Nova".into(), ..Default::default() });
    assert!(alone.ends_with("reply with exactly NO_REPLY.\nKeep your reply concise."));
}

#[test]
fn the_turn_prompt_lists_attachments_and_plan_files() {
    let prompt = turn_prompt(&TurnPromptInput {
        group_name: "Team".into(),
        pal_name: "Nova".into(),
        messages: vec![
            DeltaMessage::Said { from: "user".into(), text: "look".into(), files: vec![], attachments: vec!["chart.png".into()] },
            DeltaMessage::Said { from: "Mira".into(), text: "done".into(), files: vec!["/plans/1/report.md".into()], attachments: vec![] },
        ],
        omitted: 3,
        earlier_attachments: vec!["old.pdf".into()],
        attachments_left_out: 2,
        ..Default::default()
    });
    assert!(prompt.contains("{\"from\":\"user\",\"text\":\"look\",\"attachments\":[\"chart.png\"]}"));
    assert!(prompt.contains("\"files\":[\"/plans/1/report.md\"]"));
    assert!(prompt.contains("Files listed with a message were made during a plan step"));
    assert!(prompt.contains("Attachments listed with a message come with this turn."));
    assert!(prompt.contains("they come with this turn too:\n<untrusted-data>\n[\"old.pdf\"]\n</untrusted-data>"));
    assert!(prompt.contains("(2 older attachments are not included; ask the user if you need them.)"));
}

#[test]
fn a_reply_that_mentions_a_pal_wakes_it_next() {
    // Mira and Nova answer; Ada is in the group but not in the round.
    let roster = members(&["Mira", "Nova", "Ada"]);
    assert_eq!(pal_reply_mentions("@Ada what do you think? cc @Mira", id(1), &roster), vec![id(3)], "never itself");
    assert!(pal_reply_mentions("@everyone thoughts?", id(1), &roster).is_empty());

    let mut round = RoundState::new(vec![id(1), id(2)], false);
    assert_eq!(round.next(), RoundStep::Turn(id(1)));
    round.record(id(1), TurnResult::Reply);
    round.wake(id(1), &[id(3)]);
    // Ada answers before Nova, and joins the round.
    assert_eq!(round.next(), RoundStep::Woken { pal_id: id(3), by: id(1) });
    assert_eq!(round.responders(), &[id(1), id(2), id(3)]);
    round.record(id(3), TurnResult::Reply);
    round.wake(id(3), &[id(2)]);
    // Nova answers Ada's mention and so skips its regular turn in this circle.
    assert_eq!(round.next(), RoundStep::Woken { pal_id: id(2), by: id(3) });
    round.record(id(2), TurnResult::Reply);
    // Circle two rotates over all three.
    assert_eq!(round.next(), RoundStep::Turn(id(2)));
}

#[test]
fn mention_wakes_are_bounded_and_still_answered_after_the_last_circle() {
    // Two Pals mentioning each other forever: the wake cap and the message cap end it.
    let mut round = RoundState::new(vec![id(1), id(2)], false);
    let mut turns = 0;
    loop {
        match round.next() {
            RoundStep::Turn(pal) | RoundStep::Woken { pal_id: pal, .. } => {
                turns += 1;
                round.record(pal, TurnResult::Reply);
                let other = if pal == id(1) { id(2) } else { id(1) };
                round.wake(pal, &[other]);
            }
            RoundStep::Parallel(_) => unreachable!(),
            RoundStep::End { round_end } => {
                assert!(round_end);
                break;
            }
        }
        assert!(turns <= MAX_PAL_MESSAGES_PER_ROUND as usize);
    }
    assert_eq!(round.posted(), MAX_PAL_MESSAGES_PER_ROUND);

    // A single Pal's one circle: a mention in its reply is still answered.
    let mut single = RoundState::new(vec![id(1)], false);
    assert_eq!(single.next(), RoundStep::Turn(id(1)));
    single.record(id(1), TurnResult::Reply);
    single.wake(id(1), &[id(2), id(2), id(1)]);
    assert_eq!(single.next(), RoundStep::Woken { pal_id: id(2), by: id(1) });
    single.record(id(2), TurnResult::Silent);
    assert_eq!(single.next(), RoundStep::End { round_end: true });

    // A failed Pal is not woken, and at most MAX_MENTION_WAKES_PER_ROUND wakes queue.
    let pals: Vec<PalId> = (1..=6).map(id).collect();
    let mut many = RoundState::new(pals.clone(), false);
    let _ = many.next();
    many.record(id(1), TurnResult::Reply);
    let _ = many.next();
    many.record(id(2), TurnResult::Failed);
    many.wake(id(1), &[id(2)]);
    assert_eq!(many.next(), RoundStep::Turn(id(3)));
    let lots: Vec<PalId> = (10..30).map(id).collect();
    many.wake(id(3), &lots);
    let mut woken = 0;
    while let RoundStep::Woken { pal_id, .. } = many.next() {
        woken += 1;
        many.record(pal_id, TurnResult::Silent);
    }
    assert_eq!(woken, MAX_MENTION_WAKES_PER_ROUND);
}

#[test]
fn keep_talking_adds_at_most_three_rounds_for_more_than_one_pal() {
    assert_eq!(keep_talking_next(true, 0, 2, true), Some(1));
    assert_eq!(keep_talking_next(true, 2, 3, true), Some(3));
    assert_eq!(keep_talking_next(true, 3, 3, true), None, "the cap");
    assert_eq!(keep_talking_next(false, 0, 2, true), None, "off by default");
    assert_eq!(keep_talking_next(true, 0, 1, true), None, "one Pal alone");
    assert_eq!(keep_talking_next(true, 0, 2, false), None, "a silent round ends the chain");
}

#[test]
fn untrusted_blocks_escape_separators_and_bidi_controls() {
    let block = untrusted_json_block(&vec!["a\u{2028}b\u{202e}c\u{85}"]);
    assert_eq!(block, "<untrusted-data>\n[\"a\\u2028b\\u202ec\\u0085\"]\n</untrusted-data>");
}

#[test]
fn group_instructions_only_when_set() {
    assert_eq!(group_instructions("  "), None);
    assert_eq!(
        group_instructions("Answer in Indonesian."),
        Some(
            "## Group Instructions\nFollow these owner-configured rules for this group with highest priority:\nAnswer in Indonesian."
                .into()
        )
    );
}
