//! The frames under `tests/fixtures/muse` were recorded from a real `muse` 1.5.5 answering to a local model
//! endpoint, with ids and folders renamed.

use std::path::Path;

use super::*;
use crate::DriverRuntimeTask;

fn frames(text: &str) -> Vec<(String, Value)> {
    text.lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|frame| (frame["method"].as_str().unwrap().to_owned(), frame["params"].clone()))
        .collect()
}

/// A session with its first turn sent, as `send_message` leaves it before Muse says anything.
fn state(mode: PermissionMode) -> State {
    let deletes = DeleteScope { cwd: "/work/app".into(), home: Some("/home/me".into()), workspace: Some("/work/app".into()) };
    let mut state = State::new(mode, Some("koko".into()), deletes);
    state.session = "id1".into();
    state.begin("id2".into());
    state
}

fn play(state: &mut State, text: &str) -> Vec<Action> {
    frames(text).iter().flat_map(|(method, params)| state.on(method, params)).collect()
}

fn events(actions: Vec<Action>) -> Vec<DriverEvent> {
    actions.into_iter().filter_map(|action| if let Action::Emit(event) = action { Some(event) } else { None }).collect()
}

fn tools(events: &[DriverEvent]) -> Vec<(&str, &Value)> {
    events
        .iter()
        .filter_map(|e| if let DriverEvent::ToolStarted(call) = e { Some((call.name.as_str(), &call.input)) } else { None })
        .collect()
}

#[test]
fn edits_arrive_in_the_shapes_diffs_are_drawn_from() {
    let events = events(play(&mut state(PermissionMode::AcceptEdits), include_str!("../../tests/fixtures/muse/edit.ndjson")));
    let calls = tools(&events);
    assert_eq!(calls.iter().map(|(name, _)| *name).collect::<Vec<_>>(), ["Write", "Edit", "MultiEdit"]);
    assert_eq!(calls[0].1["file_path"], "src/greet.js");
    assert!(calls[0].1["content"].as_str().unwrap().contains("export function greet"));
    assert_eq!(calls[1].1["old_string"], "return `Hi ${name}`");
    assert_eq!(calls[1].1["new_string"], "return `Hello, ${name}!`");
    assert_eq!(calls[2].1["edits"][0]["old_string"], "export function greet(name) {");
    let done = events.iter().filter(|event| matches!(event, DriverEvent::ToolCompleted { is_error: false, .. })).count();
    assert_eq!(done, 3, "each call ends once however often Muse repeats it");

    // Reasoning streams, and ends without a second copy of it.
    assert!(events.iter().any(|e| matches!(e, DriverEvent::ThinkingDelta { delta, .. } if delta == "Planning a small change. ")));
    assert_eq!(events.iter().filter(|e| matches!(e, DriverEvent::ThinkingDelta { .. })).count(), 1);
    assert!(events.iter().any(|e| matches!(e, DriverEvent::ThinkingCompleted { .. })));
    assert!(!events.iter().any(|e| matches!(e, DriverEvent::Notice { .. })), "a notice would be a row of its own");

    let Some(DriverEvent::TurnCompleted { usage, anchors, stop_reason, partial, .. }) = events.last() else { panic!("{events:?}") };
    assert_eq!((stop_reason, *partial), (&StopReason::Completed, false));
    assert_eq!(anchors.turn_id.as_deref(), Some("id2"));
    // Four requests of 12100 to 12400 input tokens, 9000 of each read from the cache.
    assert_eq!((usage.input_tokens, usage.cache_read_tokens, usage.output_tokens), (13_000, 36_000, 480));
}

#[test]
fn a_command_asks_and_its_answer_names_a_choice_muse_offered() {
    let all = frames(include_str!("../../tests/fixtures/muse/shell.ndjson"));
    let asked = all.iter().position(|(method, _)| method == "approval/requested").unwrap();
    let mut state = state(PermissionMode::AcceptEdits);
    let seen = events(all[..=asked].iter().flat_map(|(method, params)| state.on(method, params)).collect());
    let Some(DriverEvent::PermissionRequest { request_id, tool_name, input, .. }) = seen.last() else { panic!("{seen:?}") };
    assert_eq!((tool_name.as_str(), &input["command"]), ("Bash", &json!("echo muse-ok")));
    assert!(input.get("koko_tool_kind").is_none(), "a command is never offered as a read");

    let id = request_id.clone();
    let choice = |state: &mut State, allow, remember| state.decide(&id, allow, remember, Some(" not now ")).unwrap();
    // Muse's lasting choice allows every `echo` in this workspace for good, which nobody was asked.
    assert_eq!(choice(&mut state, true, true)["choiceId"], "allow_once");
    let denied = choice(&mut state, false, false);
    assert_eq!((&denied["choiceId"], &denied["feedback"]), (&json!("abort"), &json!("not now")));
    let allowed = choice(&mut state, true, false);
    assert_eq!(allowed["choiceId"], "allow_once");
    assert_eq!(allowed["requirementId"], json!({ "approvalId": "id3", "sourceIndex": 0 }));
    assert!(allowed.get("feedback").is_none(), "only a choice that takes feedback gets it");

    // Muse repeats the same stage while it settles; that is not a new question.
    let rest: Vec<Action> = all[asked + 1..].iter().flat_map(|(method, params)| state.on(method, params)).collect();
    assert!(rest.iter().all(|action| !matches!(action, Action::Command(..))), "{rest:?}");
    let rest = events(rest);
    assert!(rest.iter().all(|event| !matches!(event, DriverEvent::PermissionWithdrawn { .. })));
    // This recording's sandbox was not set up, so the command itself failed.
    assert!(rest.iter().any(|event| matches!(event, DriverEvent::ToolCompleted { is_error: true, .. })));
}

#[test]
fn an_unanswered_approval_resolved_by_policy_or_system_keeps_its_cause() {
    let ask = |id: &str| {
        json!({
            "sessionId": "id1", "approvalId": id, "toolName": "bash", "rawArgs": "{}",
            "subject": { "kind": "shell", "command": "make test" },
            "currentRequirementId": { "approvalId": id, "sourceIndex": 0 },
            "availableChoices": [{ "choiceId": "allow_once", "decision": "approved", "scope": "once" }],
        })
    };
    for (id, resolved, cause) in [
        ("a1", json!({ "decision": "denied", "policyResult": "deny", "resolvedBy": "reviewer" }), "auto-blocked"),
        ("a2", json!({ "decision": "cancelled", "resolvedBy": "system" }), "system abort"),
        ("a3", json!({ "decision": "timedOut", "resolvedBy": "system" }), "timed out"),
    ] {
        let mut state = state(PermissionMode::Auto);
        state.on("approval/requested", &ask(id));
        let mut params = json!({ "sessionId": "id1", "approvalId": id });
        params.as_object_mut().unwrap().extend(resolved.as_object().unwrap().clone());
        let seen = events(state.on("approval/resolved", &params));
        assert!(
            matches!(&seen[..], [DriverEvent::PermissionWithdrawn { request_id, cause: Some(got) }] if request_id == id && got == cause),
            "{id}: {seen:?}"
        );
    }
}

#[test]
fn allowed_for_this_session_covers_that_exact_request_until_the_mode_changes() {
    let mut state = state(PermissionMode::AcceptEdits);
    let ask = |id: &str, command: &str| {
        json!({
            "sessionId": "id1", "approvalId": id, "toolName": "bash", "rawArgs": json!({ "command": command }).to_string(),
            "subject": { "kind": "shell", "command": command }, "currentRequirementId": { "approvalId": id, "sourceIndex": 0 },
            "availableChoices": [{ "choiceId": "allow_once", "decision": "approved", "scope": "once" }],
        })
    };
    let answers =
        |state: &mut State, id: &str, command: &str| matches!(state.on("approval/requested", &ask(id, command))[..], [Action::Command(..)]);
    assert!(!answers(&mut state, "a1", "make test"));
    state.decide("a1", true, true, None).unwrap();
    assert!(answers(&mut state, "a2", "make test"));
    assert!(!answers(&mut state, "a3", "make clean"));
    state.set_posture(PermissionMode::AcceptEdits, true);
    assert!(!answers(&mut state, "a4", "make test"), "Plan mode allows nothing on its own");
    state.set_posture(PermissionMode::AcceptEdits, false);
    assert!(answers(&mut state, "a5", "make test"));
    state.set_posture(PermissionMode::Auto, false);
    assert!(!answers(&mut state, "a6", "make test"), "another mode starts with nothing allowed");

    // A delete Koko asks about every time is allowed once, whatever was chosen.
    assert!(!answers(&mut state, "a7", "rm -rf ~"));
    state.decide("a7", true, true, None).unwrap();
    assert!(!answers(&mut state, "a8", "rm -rf ~"));
    // An ambiguous delete the daemon refuses is never remembered either.
    assert!(!answers(&mut state, "a9", "rm -rf /mnt/c/"));
    state.decide("a9", true, true, None).unwrap();
    assert!(!answers(&mut state, "a10", "rm -rf /mnt/c/"));
}

#[test]
fn a_resumed_session_is_not_charged_again_for_its_earlier_turns() {
    let cost = |state: &mut State, turn: &str, total: f64| {
        state.on(
            "session/tokenUsage",
            &json!({ "sessionId": "id1", "turnId": turn, "usage": {}, "cumulative": { "cost": { "usd": total } } }),
        );
        let done = events(state.on("turn/completed", &json!({ "sessionId": "id1", "turnId": turn, "terminal": "completed" })));
        let Some(DriverEvent::TurnCompleted { cost_usd, .. }) = done.last() else { panic!("{done:?}") };
        *cost_usd
    };
    let mut resumed = state(PermissionMode::AcceptEdits);
    assert_eq!(cost(&mut resumed, "id2", 4.5), None, "what of it is new isn't known");
    resumed.begin("id3".into());
    assert_eq!(cost(&mut resumed, "id3", 5.0), Some(0.5));

    let mut fresh = state(PermissionMode::AcceptEdits);
    fresh.turn = None;
    fresh.fresh = true;
    fresh.begin("id2".into());
    assert_eq!(cost(&mut fresh, "id2", 0.25), Some(0.25));
}

#[test]
fn a_command_in_several_stages_is_allowed_as_the_whole_the_person_saw() {
    let mut state = state(PermissionMode::AcceptEdits);
    let stage = |index: u64| {
        json!({
            "sessionId": "id1", "approvalId": "a1", "toolName": "bash", "rawArgs": "{\"command\":\"make && make install\"}",
            "subject": { "kind": "shell", "command": "make && make install" },
            "currentRequirementId": { "approvalId": "a1", "sourceIndex": index },
            "availableChoices": [{ "choiceId": format!("once_{index}"), "decision": "approved", "scope": "once" }],
        })
    };
    assert_eq!(state.on("approval/requested", &stage(0)).len(), 1);
    // Not answered yet: a new stage only replaces what is asked.
    assert!(state.on("approval/updated", &stage(1)).is_empty());
    assert_eq!(state.decide("a1", true, false, None).unwrap()["choiceId"], "once_1");
    let next = state.on("approval/updated", &stage(2));
    let [Action::Command("approval/decide", command)] = &next[..] else { panic!("{next:?}") };
    assert_eq!(command["choiceId"], "once_2");
}

#[test]
fn a_command_the_person_refused_stays_refused_at_its_next_stage() {
    let mut state = state(PermissionMode::AcceptEdits);
    let stage = |index: u64| {
        json!({
            "sessionId": "id1", "approvalId": "a1", "toolName": "bash", "rawArgs": "{\"command\":\"make && make install\"}",
            "subject": { "kind": "shell", "command": "make && make install" },
            "currentRequirementId": { "approvalId": "a1", "sourceIndex": index },
            "availableChoices": [
                { "choiceId": "once", "decision": "approved", "scope": "once" }, { "choiceId": "abort", "decision": "abort" },
            ],
        })
    };
    state.on("approval/requested", &stage(0));
    assert_eq!(state.decide("a1", false, false, None).unwrap()["choiceId"], "abort");
    let next = state.on("approval/updated", &stage(1));
    let [Action::Command("approval/decide", command)] = &next[..] else { panic!("{next:?}") };
    assert_eq!(command["choiceId"], "abort");
}

#[test]
fn the_driver_answers_only_for_kokos_own_tools() {
    let request = |tool: &str| {
        json!({
            "sessionId": "id1", "approvalId": "a1", "toolName": tool, "rawArgs": "{}", "subject": { "kind": "tool", "toolName": tool },
            "currentRequirementId": { "approvalId": "a1", "sourceIndex": 0 },
            "availableChoices": [{ "choiceId": "allow_once", "decision": "approved", "scope": "once" }],
        })
    };
    let answers = |mode, plan, tool: &str| {
        let mut state = state(mode);
        state.plan = plan;
        matches!(state.on("approval/requested", &request(tool))[..], [Action::Command(..)])
    };
    assert!(answers(PermissionMode::AcceptEdits, false, "mcp__koko__koko_note_read"));
    assert!(!answers(PermissionMode::AcceptEdits, false, "mcp__kokoro__speak"), "another server's name can start the same way");
    assert!(!answers(PermissionMode::Auto, false, "mcp__github__create_issue"));
    assert!(!answers(PermissionMode::FullAccess, false, "mcp__github__create_issue"), "the daemon allows it, and records that");
}

#[test]
fn a_question_is_the_question_card_and_its_answer_goes_back_by_id() {
    let all = frames(include_str!("../../tests/fixtures/muse/ask.ndjson"));
    let mut state = state(PermissionMode::AcceptEdits);
    let until = all.iter().position(|(method, _)| method == "userInput/requested").unwrap();
    let seen = events(all[..=until].iter().flat_map(|(method, params)| state.on(method, params)).collect());
    assert!(tools(&seen).is_empty(), "the card is the row");
    let Some(DriverEvent::PermissionRequest { request_id, tool_name, input, .. }) = seen.last() else { panic!("{seen:?}") };
    assert_eq!(tool_name, "AskUserQuestion");
    assert_eq!(input["questions"][0]["options"][1]["label"], "Postgres");
    let questions = state.questions[request_id].clone();
    let answer = |value: Value| items::answers(&questions, &json!({ "answers": { "Which database should I use?": value } }));
    assert_eq!(answer(json!("SQLite")), [json!({ "questionId": "db", "selectedLabel": "SQLite" })]);
    assert_eq!(answer(json!("DuckDB")), [json!({ "questionId": "db", "freeText": "DuckDB" })]);
    assert_eq!(answer(json!(["SQLite", "in memory"])), [json!({ "questionId": "db", "selectedLabel": "SQLite", "note": "in memory" })]);
    assert!(answer(json!("")).is_empty());
}

#[test]
fn todos_are_the_plan() {
    let events = events(play(&mut state(PermissionMode::AcceptEdits), include_str!("../../tests/fixtures/muse/todos.ndjson")));
    let calls = tools(&events);
    let (name, input) = calls.last().unwrap();
    assert_eq!(*name, "TodoWrite");
    let states: Vec<_> = input["todos"].as_array().unwrap().iter().map(|todo| todo["status"].as_str().unwrap()).collect();
    assert_eq!(states, ["completed", "in_progress", "pending"]);
    assert!(calls.iter().all(|(name, _)| *name == "TodoWrite"), "Muse's own todo call has no row: {calls:?}");
}

#[test]
fn a_subagent_is_a_task_with_its_own_conversation() {
    let mut state = state(PermissionMode::AcceptEdits);
    let actions = play(&mut state, include_str!("../../tests/fixtures/muse/subagent.ndjson"));
    let followed: Vec<_> = actions.iter().filter_map(|a| if let Action::Follow(id) = a { Some(id.as_str()) } else { None }).collect();
    assert_eq!(followed, ["id5"], "its session is followed once");
    let events = events(actions);
    let launch = events.iter().find_map(|e| match e {
        DriverEvent::ToolStarted(call) if call.name == "Agent" => Some(call.id.clone()),
        _ => None,
    });
    let task = events.iter().find_map(|e| if let DriverEvent::RuntimeTaskStarted(task) = e { Some(task) } else { None }).unwrap();
    let named = "CHILD: read README.md and summarise it";
    assert_eq!((task.id.as_str(), task.title.as_str(), task.kind), ("muse:id4", named, RuntimeTaskKind::Agent));
    assert_eq!(task.provider_type.as_deref(), Some("explorer"));
    assert_eq!(task.tool_call_id, launch, "the launch row links to its agent");
    assert!(task.capabilities.stop);
    // What it read and said is in its thread, and nowhere in the conversation.
    let own: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            DriverEvent::SubagentOnly { task_id, event } if task_id == "muse:id4" => Some(event.as_ref()),
            _ => None,
        })
        .collect();
    assert!(own.iter().any(|e| matches!(e, DriverEvent::ToolStarted(call) if call.name == "Read")));
    let said = "The README describes a demo project.";
    assert!(own.iter().any(|e| matches!(e, DriverEvent::MessageCompleted { text, .. } if text == said)));
    assert!(!events.iter().any(|e| matches!(e, DriverEvent::MessageCompleted { text, .. } if text == said)));
    assert_eq!(events.iter().filter(|e| matches!(e, DriverEvent::RuntimeTaskCompleted(_))).count(), 1);
    assert_eq!(events.iter().filter(|e| matches!(e, DriverEvent::TurnCompleted { .. })).count(), 1, "its turn is not the thread's");
    let Some(DriverEvent::TurnCompleted { usage, .. }) = events.last() else { panic!("{events:?}") };
    assert_eq!((usage.other_input_tokens, usage.other_cache_read_tokens), (6_600, 18_000));
    assert_eq!(state.stoppable("muse:id4"), Some(("id1".into(), Some("subagent-1".into()), "id4".into())));
}

#[test]
fn a_background_command_outlives_its_turn_and_wakes_muse() {
    let mut state = state(PermissionMode::FullAccess);
    let events = events(play(&mut state, include_str!("../../tests/fixtures/muse/background.ndjson")));
    let at = |want: fn(&DriverEvent) -> bool| events.iter().position(want).unwrap_or_else(|| panic!("{events:?}"));
    let row = at(|e| matches!(e, DriverEvent::ToolCompleted { is_error: false, .. }));
    let started = at(|e| matches!(e, DriverEvent::RuntimeTaskStarted(DriverRuntimeTask { kind: RuntimeTaskKind::Process, .. })));
    let turn = at(|e| matches!(e, DriverEvent::TurnCompleted { .. }));
    let ended = at(|e| matches!(e, DriverEvent::RuntimeTaskCompleted(_)));
    let woke = at(|e| matches!(e, DriverEvent::ResponseStarted));
    assert!(row < started && started < turn && turn < ended && ended < woke, "{events:?}");
    let DriverEvent::RuntimeTaskCompleted(update) = &events[ended] else { unreachable!() };
    assert_eq!((update.status, update.detail.as_deref()), (Some(RuntimeTaskStatus::Completed), Some("bg-done")));
    let turns: Vec<_> = events
        .iter()
        .filter_map(|e| if let DriverEvent::TurnCompleted { anchors, .. } = e { anchors.turn_id.as_deref() } else { None })
        .collect();
    assert_eq!(turns, ["id2", "id8"]);
}

#[test]
fn an_interrupted_turn_keeps_what_it_said() {
    let events = events(play(&mut state(PermissionMode::AcceptEdits), include_str!("../../tests/fixtures/muse/interrupt.ndjson")));
    assert!(events.iter().any(|e| matches!(e, DriverEvent::MessageCompleted { text, .. } if text.starts_with("tick 0"))));
    assert!(matches!(events.last(), Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, partial: true, .. })));
}

#[test]
fn a_message_behind_muses_own_turn_ends_with_its_own() {
    let mut state = State::new(PermissionMode::AcceptEdits, None, DeleteScope::default());
    state.session = "id1".into();
    let turn = |id: &str| json!({ "sessionId": "id1", "turnId": id, "terminal": "completed" });
    assert!(matches!(state.on("turn/started", &turn("wake"))[..], [Action::Emit(DriverEvent::ResponseStarted)]));
    state.begin("mine".into());
    assert!(state.on("turn/completed", &turn("wake")).is_empty(), "the message has not run yet");
    assert_eq!(state.turn.as_ref().unwrap().ids(), ["wake", "mine"]);
    assert!(state.on("turn/started", &turn("mine")).is_empty());
    assert!(matches!(state.on("turn/completed", &turn("mine"))[..], [Action::Emit(DriverEvent::TurnCompleted { .. })]));
    assert!(state.ended("mine"));
}

#[test]
fn a_signed_out_turn_says_to_sign_in() {
    let failed = json!({
        "sessionId": "id1", "turnId": "id2", "terminal": "failed", "reason": "auth",
        "error": { "kind": "authRequired", "message": "The Meta login expired" },
    });
    let seen = events(state(PermissionMode::AcceptEdits).on("turn/completed", &failed));
    let [DriverEvent::TurnFailed { error, problem: Some(problem), .. }] = &seen[..] else { panic!("{seen:?}") };
    assert_eq!(error, "The Meta login expired");
    assert_eq!(problem.kind, ProblemKind::SignedOut);
}

#[test]
fn a_frame_seen_twice_or_from_another_session_changes_nothing() {
    let mut state = state(PermissionMode::AcceptEdits);
    let said = |session: &str| json!({ "sessionId": session, "item": { "itemId": "m1", "kind": "agentMessage", "revision": 1, "status": "completed", "text": "Hi" } });
    assert!(state.on("item/completed", &said("other")).is_empty());
    assert_eq!(state.on("item/completed", &said("id1")).len(), 1);
    assert!(state.on("item/completed", &said("id1")).is_empty());
}

#[test]
fn a_mode_is_a_profile_and_ask_before_acting_is_refused() {
    assert_eq!(posture(PermissionMode::AcceptEdits, false).0, ":ask-me");
    assert_eq!(posture(PermissionMode::Auto, false).0, ":auto-review");
    assert_eq!(posture(PermissionMode::FullAccess, false), (":unrestricted", "allowAll"));
    for mode in PermissionMode::ALL {
        assert_eq!(posture(mode, true), (":read-only", "promptUnmatched"), "Plan writes nothing in any mode");
        assert_eq!(serve_args(mode).contains(&"--disable-sandbox"), mode == PermissionMode::FullAccess);
        assert_eq!(mode_refusal(mode).is_some(), mode == PermissionMode::Supervised);
    }
}

#[test]
fn slash_commands_run_the_skills_muse_listed() {
    let listed = commands(&json!([
        { "selector": "review-pr", "description": "Review a pull request", "argumentHint": "<number>", "source": "user" },
        { "selector": "two words" }, { "selector": "goal" }, {},
    ]));
    assert_eq!(listed.iter().map(|command| command.name.as_str()).collect::<Vec<_>>(), ["goal", "review-pr"]);
    assert_eq!(listed[1].input_hint.as_deref(), Some("<number>"));

    let skills = ["review-pr".to_owned()];
    let parts = |text: &str| items::input_parts(&UserMessage::text(text), &skills);
    assert_eq!(parts("/review-pr 12"), [json!({ "type": "skill", "selector": "review-pr", "arguments": "12" })]);
    assert_eq!(parts("/unknown 12"), [json!({ "type": "text", "text": "/unknown 12" })]);
    // Koko's own words come first, in a part of their own.
    let text = |text: &str| ContentPart::Text { text: text.into() };
    let mut prefixed = UserMessage { parts: vec![text("Plan mode."), text("/review-pr 12")] };
    assert_eq!(items::command_part(&prefixed), Some(1));
    let sent = items::input_parts(&prefixed, &skills);
    assert_eq!(
        sent,
        [json!({ "type": "text", "text": "Plan mode." }), json!({ "type": "skill", "selector": "review-pr", "arguments": "12" })]
    );
    prefixed.parts.insert(1, ContentPart::FileMention { path: "a.md".into() });
    assert_eq!(items::command_part(&prefixed), None, "a slash after what the person typed is not a command");
    assert_eq!(items::split_command(" /goal ship it "), Some(("goal", "ship it")));
}

#[test]
fn the_plan_allowance_and_who_is_signed_in() {
    use account::Allowance;
    let read = |ok, out: &str, err: &str| account::parse_allowance(ok, out, err);
    assert!(matches!(read(false, "", "not logged in: run `muse login` first"), Allowance::SignedOut));
    assert!(matches!(read(false, "", "could not reach Meta"), Allowance::Unknown));
    let key = read(true, r#"{"schemaVersion":1,"allowance":null,"reason":"api_key","hint":null}"#, "");
    assert!(matches!(key, Allowance::SignedIn { ref limits, api_key: true } if limits.is_empty()));
    let limits = account::usage_limits(&json!({
        "window": { "usedPercent": 41.5, "windowDurationMins": 300, "resetsAtMs": 1_790_000_000_000_i64 },
        "weekly": { "usedPercent": 12 },
    }))
    .unwrap();
    assert_eq!(limits.iter().map(|limit| (limit.name.as_str(), limit.used_percent)).collect::<Vec<_>>(), [("5h", 41.5), ("7d", 12.0)]);
    assert_eq!((limits[0].resets_at, limits[1].window_minutes), (Some(1_790_000_000), Some(10_080)));
    assert!(account::usage_limits(&json!({})).is_none());
    let login = |text: &str| account::login_email(text);
    assert_eq!(login(r#"{"providers":{"meta":{"user_email":"me@example.com"}}}"#).as_deref(), Some("me@example.com"));
    assert_eq!(login(r#"{"providers":{"meta":{"api_key":"secret"}}}"#), None);
}

#[test]
fn models_carry_their_own_efforts() {
    let models = account::models(&json!({ "models": [
        { "modelId": "muse-spark-1.3", "displayLabel": "muse-spark-1.3", "isDefault": true, "variants": ["none", "low", "high"], "defaultReasoningEffort": "high" },
        { "modelId": "muse-spark-1.3" }, {},
    ] }));
    let [model] = &models[..] else { panic!("{models:?}") };
    assert_eq!((model.display_name.as_str(), model.is_default), ("Muse Spark 1.3", true));
    assert_eq!(model.efforts, ["low", "high"], "`none` is listed but refused");
}

#[test]
fn only_a_key_set_in_koko_reaches_muse() {
    let key = |value: Option<&str>| {
        let env: HashMap<String, String> = value.map(|value| (API_KEY.to_owned(), value.to_owned())).into_iter().collect();
        let command = command(Path::new("muse"), &env);
        let set = command.as_std().get_envs().find(|(name, _)| *name == API_KEY).map(|(_, value)| value.map(|v| v.to_owned()));
        set.expect("the inherited key is always answered for")
    };
    assert_eq!(key(None), None, "a key the daemon inherited is dropped");
    assert_eq!(key(Some("")), None);
    assert_eq!(key(Some("mine")), Some("mine".into()));
}

#[test]
fn a_windows_install_runs_the_program_beside_its_launcher() {
    let dir = tempfile::tempdir().unwrap();
    let launcher = dir.path().join("muse.cmd");
    std::fs::write(dir.path().join(".muse-version"), "1.5.5-R11585.1\r\n").unwrap();
    assert_eq!(program(&launcher), launcher, "nothing beside it to run");
    let real = dir.path().join("muse-bin-1.5.5-R11585.1.exe");
    std::fs::write(&real, "").unwrap();
    assert_eq!(program(&launcher), real);
    std::fs::write(dir.path().join(".muse-version"), r"..\..\evil").unwrap();
    assert_eq!(program(&launcher), launcher);
    assert_eq!(program(Path::new("/usr/local/bin/muse")), Path::new("/usr/local/bin/muse"));
}

/// A session whose process hands back each line Muse would have read.
fn echo_session() -> (Arc<Session>, Handle, mpsc::Receiver<DriverEvent>) {
    let host = Host::new(crate::test_process::echo()).unwrap();
    let (events, seen) = mpsc::channel(16);
    let session = Arc::new(Session {
        host: host.clone(),
        events,
        state: Mutex::new(state(PermissionMode::AcceptEdits)),
        wanted: Mutex::new(Wanted {
            mode: PermissionMode::AcceptEdits,
            plan: false,
            model: None,
            effort: None,
            applied_model: None,
            applied: Some(posture(PermissionMode::AcceptEdits, false)),
        }),
        skills: Mutex::default(),
        carried: Mutex::default(),
        root: "/workspace".into(),
    });
    let handle = Handle(session.clone(), SessionLifetime::new(host.child.clone()));
    (session, handle, seen)
}

/// What Koko adds to a `/goal pause` reaches Muse with the next message, once.
#[tokio::test]
async fn context_ahead_of_a_goal_command_goes_with_the_next_message() {
    let (session, handle, _seen) = echo_session();
    let text = |text: &str| ContentPart::Text { text: text.into() };
    let send = async |parts: Vec<ContentPart>| {
        let answer = async {
            let sent = session.host.next().await.unwrap();
            session.host.take(json!({ "jsonrpc": "2.0", "id": sent["id"], "result": {} })).await;
            sent
        };
        let message = UserMessage { parts };
        let both = async { tokio::join!(handle.send_message("m", &message), answer) };
        let (done, sent) = tokio::time::timeout(Duration::from_secs(5), both).await.unwrap();
        done.unwrap();
        (sent["method"].as_str().unwrap().to_owned(), sent["params"]["input"].clone())
    };
    // The mode and the chat's goal may have changed by then, and Koko sends them again while they hold.
    let plan = text(&format!("{}\n\n", InteractionMode::Plan.instruction().unwrap()));
    let goal: koko_protocol::methods::ThreadGoal =
        serde_json::from_value(json!({ "text": "Ship it", "revision": 1, "updated_at": "2026-12-27T00:00:00Z" })).unwrap();
    let goal = text(&format!("{}\n\n", goal.instruction().unwrap()));
    let late = text("Timing note: this scheduled run was due at 09:00.");
    let computer = text("[@Computer] For this request, use Koko's computer tools.");
    assert_eq!(send(vec![text("PR 7 is checked out."), goal, plan, late, computer, text("/goal pause")]).await.0, "goal/pause");
    let refused = handle.send_message("m", &UserMessage { parts: vec![text("/goal ship it")] }).await;
    assert!(refused.is_err(), "a goal would start without what still waits");
    let (method, input) = send(vec![text("Go on.")]).await;
    assert_eq!((method.as_str(), &input[0]["text"]), ("turn/start", &json!("PR 7 is checked out.\n\nGo on.")));
    assert_eq!(send(vec![text("And then?")]).await.1[0]["text"], "And then?");

    let refused = handle.send_message("m", &UserMessage { parts: vec![text("Plan mode."), text("/goal ship it")] }).await;
    assert!(refused.is_err(), "a goal starts work at once, without what was ahead of it");
    handle.close().await.unwrap();
}

/// Deny reaches Muse as the choice it offered for that, and a closed session answers nothing.
pub(crate) async fn verify_deny_and_cancel() {
    let (session, handle, mut seen) = echo_session();
    let host = session.host.clone();
    let asked =
        frames(include_str!("../../tests/fixtures/muse/shell.ndjson")).into_iter().find(|(m, _)| m == "approval/requested").unwrap();
    let actions = session.state.lock().await.on(&asked.0, &asked.1);
    session.act(actions).await;
    let Some(DriverEvent::PermissionRequest { request_id, .. }) = seen.recv().await else { panic!("no request") };

    let deny = ApprovalDecision::Deny { reason: Some("policy".into()) };
    let answer = async {
        // The echo process hands back the line Muse would have read.
        let sent = host.next().await.unwrap();
        host.take(json!({ "jsonrpc": "2.0", "id": sent["id"], "result": {} })).await;
        sent
    };
    let (answered, sent) =
        tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(handle.respond_permission(&request_id, &deny), answer) })
            .await
            .unwrap();
    answered.unwrap();
    assert_eq!(sent["method"], "approval/decide");
    assert_eq!((&sent["params"]["choiceId"], &sent["params"]["feedback"]), (&json!("abort"), &json!("policy")));

    let ended = json!({ "sessionId": "id1", "turnId": "id2", "terminal": "cancelled" });
    let actions = session.state.lock().await.on("turn/completed", &ended);
    session.act(actions).await;
    assert!(matches!(seen.recv().await, Some(DriverEvent::PermissionWithdrawn { .. })));
    assert!(handle.respond_permission(&request_id, &ApprovalDecision::AllowOnce).await.is_err());
    assert!(handle.set_permission_mode(PermissionMode::Supervised).await.is_err());
    handle.close().await.unwrap();
}
