use super::stream::{TurnMapper, friendly_error};
use super::tools::{exited_nonzero, find_in_transcript, normalize};
use super::usage::{parse_agy_usage, to_limits};
use super::*;
use crate::{NativeToolBridge, NativeToolRestrictions};
use base64::Engine;

const CID: &str = "4324f2c8-c69e-4505-a32a-b3849aeef895";

/// Recorded output, with the blank lines `agy` writes between events.
fn feed(mapper: &mut TurnMapper, ndjson: &str) -> Vec<DriverEvent> {
    ndjson
        .lines()
        .filter(|line| !line.trim().is_empty())
        .flat_map(|line| mapper.handle(&serde_json::from_str::<Value>(line).unwrap_or_else(|error| panic!("{error}: {line}"))))
        .collect()
}

const TEXT_TURN: &str = r#"
{"event":"init","conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","init":{"model":"gemini-3.8-flash-low","cwd":"/work","permission_mode":"always-proceed","tools":["run_command","view_file"]}}

{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":0,"state":"DONE","step_type":"user_input"}}

{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"ok"}}

{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"\n","duration_seconds":3.796846,"usage":{"input_tokens":21361,"output_tokens":1,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":21362}}}

{"event":"result","result":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","status":"SUCCESS","response":"ok\n","duration_seconds":3.931191,"num_turns":1,"usage":{"input_tokens":21361,"output_tokens":1,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":21362}}}
"#;

#[test]
fn a_text_turn_streams_binds_and_completes_with_step_usage() {
    let mut mapper = TurnMapper::new(None);
    let mut events = feed(&mut mapper, TEXT_TURN);
    events.extend(mapper.finish(Some(0), None, false));
    assert!(
        matches!(&events[0], DriverEvent::SessionBound { session_id, model } if session_id == CID && model.as_deref() == Some("gemini-3.8-flash-low"))
    );
    let id = format!("{CID}:1");
    let deltas: Vec<&str> = events
        .iter()
        .filter_map(|event| match event {
            DriverEvent::TextDelta { message_id, delta, .. } if *message_id == id => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, ["ok", "\n"]);
    assert!(
        events
            .iter()
            .any(|event| matches!(event, DriverEvent::MessageCompleted { message_id, text, .. } if *message_id == id && text == "ok\n"))
    );
    // The final text matched what streamed: no second completion.
    assert_eq!(events.iter().filter(|event| matches!(event, DriverEvent::MessageCompleted { .. })).count(), 1);
    let Some(DriverEvent::TurnCompleted { stop_reason, usage, .. }) = events.last() else { panic!("{events:?}") };
    assert_eq!(*stop_reason, StopReason::Completed);
    assert_eq!((usage.input_tokens, usage.output_tokens), (21361, 1));
    assert_eq!(mapper.conversation(), Some(CID));
}

/// A resumed turn: step indices continue (7, 8, ...) and `result.usage` is
/// cumulative over the conversation, so only the steps of this turn are summed.
const TOOL_TURN: &str = r#"
{"event":"init","conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","init":{"model":"gemini-3.8-flash-low","cwd":"/work","permission_mode":"always-proceed"}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":7,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":8,"state":"DONE","step_type":"agent_response","duration_seconds":2.0,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":10,"total_tokens":120}}}

{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":9,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hi","Cwd":"/work"}}}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":9,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.2,"tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hi","Cwd":"/work"},"output":"Command exited with code 0.\n\nCommand output:\nhi\r\n"}}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":10,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"false"}}}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":10,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"false"},"output":"Command exited with code 1.\n"}}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":11,"state":"ACTIVE","step_type":"agent_response","text_delta":"done"}}
{"event":"step_update","step_update":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","step_index":11,"state":"DONE","step_type":"agent_response","text_delta":".","usage":{"input_tokens":200,"output_tokens":3,"thinking_tokens":0,"cache_read_tokens":50,"total_tokens":253}}}
{"event":"result","result":{"conversation_id":"4324f2c8-c69e-4505-a32a-b3849aeef895","status":"SUCCESS","response":"done.","duration_seconds":99.0,"num_turns":4,"usage":{"input_tokens":9999,"output_tokens":9999,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":19998}}}
"#;

#[test]
fn tool_steps_become_cards_and_cumulative_result_usage_is_ignored() {
    let mut mapper = TurnMapper::new(None);
    let mut events = feed(&mut mapper, TOOL_TURN);
    events.extend(mapper.finish(Some(0), None, false));
    let started: Vec<&ToolCall> =
        events.iter().filter_map(|event| if let DriverEvent::ToolStarted(call) = event { Some(call) } else { None }).collect();
    assert_eq!(started.len(), 2);
    assert_eq!(started[0].id, format!("agy:{CID}:9"));
    assert_eq!(started[0].name, "Bash");
    assert_eq!(started[0].input["command"], "echo hi");
    assert_eq!(started[0].input["cwd"], "/work");
    assert_eq!(started[0].input["raw"]["CommandLine"], "echo hi");
    let completed: Vec<(&str, &Value, bool)> = events
        .iter()
        .filter_map(|event| match event {
            DriverEvent::ToolCompleted { tool_call_id, output, is_error } => Some((tool_call_id.as_str(), output, *is_error)),
            _ => None,
        })
        .collect();
    assert_eq!(completed.len(), 2);
    assert!(completed[0].1.as_str().unwrap().contains("hi"));
    assert!(!completed[0].2);
    assert!(completed[1].2, "a nonzero exit code is an error");
    // The planning step (index 8) carried no text and made no message.
    let completions = events.iter().filter(|event| matches!(event, DriverEvent::MessageCompleted { .. })).count();
    assert_eq!(completions, 1);
    let Some(DriverEvent::TurnCompleted { usage, .. }) = events.last() else { panic!() };
    assert_eq!(usage.input_tokens, 300);
    assert_eq!(usage.output_tokens, 20 + 3, "output_tokens already includes thinking_tokens");
    assert_eq!(usage.cache_read_tokens, 60);
}

#[test]
fn a_tool_that_only_reports_done_still_gets_its_start() {
    let mut mapper = TurnMapper::new(None);
    let events = feed(
        &mut mapper,
        r#"{"event":"step_update","step_update":{"conversation_id":"c","step_index":3,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/abs/a.txt"},"output":"1 lines, 6 bytes"}}}"#,
    );
    assert!(matches!(&events[0], DriverEvent::ToolStarted(call) if call.name == "Read" && call.input["file_path"] == "/abs/a.txt"));
    assert!(matches!(&events[1], DriverEvent::ToolCompleted { is_error: false, .. }));
}

#[test]
fn a_koko_tool_call_is_named_like_the_other_harnesses_name_it() {
    let mut mapper = TurnMapper::new(None);
    let events = feed(
        &mut mapper,
        r#"{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"koko","ToolName":"koko_notes_search","Arguments":{"query":"auth"}}}}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"DONE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"koko","ToolName":"koko_notes_search","Arguments":{"query":"auth"}},"output":"2 notes"}}}"#,
    );
    assert!(matches!(&events[0], DriverEvent::ToolStarted(call)
        if call.name == "mcp__koko__koko_notes_search" && call.input["query"] == "auth"));
    assert!(matches!(&events[1], DriverEvent::ToolCompleted { output, is_error: false, .. } if output == "2 notes"));
}

#[test]
fn a_tool_step_that_ends_in_error_still_completes_with_the_error_text() {
    let mut mapper = TurnMapper::new(None);
    let events = feed(
        &mut mapper,
        r#"{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"koko","ToolName":"koko_project_map","Arguments":"{}"}}}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"ERROR","step_type":"tool","tool_name":"call_mcp_tool","error":"This project has no commits yet, so it has no map."}}"#,
    );
    assert!(matches!(&events[0], DriverEvent::ToolStarted(call) if call.name == "mcp__koko__koko_project_map"));
    assert!(matches!(&events[1], DriverEvent::ToolCompleted { output, is_error: true, .. }
        if output.as_str().is_some_and(|text| text.contains("no commits yet"))));
}

#[test]
fn agy_reading_its_own_mcp_schema_shows_nothing() {
    let mut mapper = TurnMapper::new(None);
    let events = feed(
        &mut mapper,
        r#"{"event":"step_update","step_update":{"conversation_id":"c","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/Users/me/.gemini/antigravity-cli/mcp/koko/koko_notes_search.json"}}}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/Users/me/.gemini/antigravity-cli/mcp/koko/koko_notes_search.json"},"output":"{}"}}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":3,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/work/src/mcp/notes.rs"},"output":"1 lines"}}}"#,
    );
    // Only the ordinary file read of step 3 is shown.
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(matches!(&events[0], DriverEvent::ToolStarted(call) if call.input["file_path"] == "/work/src/mcp/notes.rs"));
}

#[test]
fn an_interrupted_result_ends_the_turn_as_interrupted() {
    let mut mapper = TurnMapper::new(None);
    feed(
        &mut mapper,
        r#"
{"event":"init","conversation_id":"c1","init":{"model":"m"}}
{"event":"result","result":{"conversation_id":"c1","status":"ERROR","error":"interrupted","finished_reason":"USER_CANCELED"}}
"#,
    );
    let events = mapper.finish(Some(1), None, true);
    assert!(matches!(&events[..], [DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. }]));
    // Even a kill that came before `agy` wrote a result is an interrupt.
    let mut killed = TurnMapper::new(None);
    assert!(matches!(&killed.finish(None, None, true)[..], [DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. }]));
}

#[test]
fn failures_say_what_to_do_next() {
    let mut mapper = TurnMapper::new(None);
    feed(&mut mapper, r#"{"event":"result","result":{"conversation_id":"c","status":"ERROR","error":"authentication required"}}"#);
    let events = mapper.finish(Some(1), None, false);
    let [DriverEvent::TurnFailed { error, problem, .. }] = &events[..] else { panic!("{events:?}") };
    assert!(error.contains("Settings → Agents → Antigravity"), "{error}");
    // The friendly sentence is the headline text; the problem is what the buttons are keyed by.
    let problem = problem.as_ref().expect("a signed-out problem");
    assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::SignedOut, Some("antigravity")));
    assert_eq!(problem.detail.as_deref(), Some("authentication required"));

    // A crash with no result says what the process printed.
    let mut crashed = TurnMapper::new(None);
    let events = crashed.finish(Some(2), Some("authentication required"), false);
    assert!(matches!(&events[..], [DriverEvent::TurnFailed { error, .. }] if error.contains("Settings → Agents → Antigravity")));
    let mut other = TurnMapper::new(None);
    let events = other.finish(Some(3), Some("quota exhausted for today"), false);
    let [DriverEvent::TurnFailed { error, .. }] = &events[..] else { panic!() };
    assert!(error.starts_with("Antigravity stopped: quota exhausted for today."));
    assert!(error.ends_with("pick another agent."));
    // The structured `error` event is used when nothing was printed on stderr.
    let mut evented = TurnMapper::new(None);
    feed(&mut evented, r#"{"event":"error","error":"model not found"}"#);
    let events = evented.finish(Some(1), None, false);
    assert!(matches!(&events[..], [DriverEvent::TurnFailed { error, .. }] if error.contains("model not found")));
    assert!(friendly_error("").contains("Send your message again"));
}

#[test]
fn the_result_text_is_authoritative() {
    // Streaming missed the tail: the final message is corrected from `result.response`.
    let mut mapper = TurnMapper::new(None);
    let mut events = feed(
        &mut mapper,
        r#"
{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"hel"}}
{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"hello"}}
"#,
    );
    events.extend(mapper.finish(Some(0), None, false));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, DriverEvent::MessageCompleted { message_id, text, .. } if message_id == "c:1" && text == "hello"))
    );
    // Nothing streamed at all: the response becomes the message.
    let mut silent = TurnMapper::new(None);
    feed(&mut silent, r#"{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"just this"}}"#);
    let events = silent.finish(Some(0), None, false);
    assert!(events.iter().any(|event| matches!(event, DriverEvent::MessageCompleted { text, .. } if text == "just this")));
    assert_eq!(silent.one_shot_answer().as_deref(), Some("just this"));
}

/// agy 1.5.12, recorded: a first turn that failed (here a model the run could not
/// load; in the field, a `NOT_FOUND (code 404)` from the model API) writes an
/// `error_message` step.
const FAILED_TURN: &str = r#"
{"event":"init","conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","init":{"cwd":"/work","permission_mode":"always-proceed","tools":["run_command","view_file"]}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":1,"state":"DONE","step_type":"error_message"}}
{"event":"result","result":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","status":"ERROR","response":"","error":"failed to construct executor: plan model not specified; you must specify a valid model","duration_seconds":0,"num_turns":1,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}}
"#;

/// The next turn of that conversation, recorded: it answers and `agy` exits 0, yet
/// the result repeats the first turn's error. Every later turn does the same.
const ANSWERED_AFTER_A_FAILED_TURN: &str = r#"
{"event":"init","conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","init":{"model":"gemini-4-neon-low","cwd":"/work","permission_mode":"always-proceed","tools":["run_command","view_file"]}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":2,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":3,"state":"DONE","step_type":"system_message","duration_seconds":0.000115952}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":4,"state":"ACTIVE","step_type":"agent_response","text_delta":"hi"}}
{"event":"step_update","step_update":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","step_index":4,"state":"DONE","step_type":"agent_response","text_delta":"\n","duration_seconds":3.636149031,"usage":{"input_tokens":13097,"output_tokens":22,"thinking_tokens":20,"cache_read_tokens":0,"total_tokens":13119}}}
{"event":"result","result":{"conversation_id":"3769f60d-02b2-4146-ad16-e8ce648d976d","status":"ERROR","response":"hi\n","error":"failed to construct executor: plan model not specified; you must specify a valid model","duration_seconds":10.773591171,"num_turns":2,"usage":{"input_tokens":13097,"output_tokens":22,"thinking_tokens":20,"cache_read_tokens":0,"total_tokens":13119},"finished_reason":"error"}}
"#;

#[test]
fn a_failed_turn_with_an_error_step_still_fails() {
    let mut mapper = TurnMapper::new(None);
    feed(&mut mapper, FAILED_TURN);
    let events = mapper.finish(Some(3), None, false);
    assert!(matches!(&events[..], [DriverEvent::TurnFailed { error, .. }] if error.contains("plan model not specified")), "{events:?}");
    // The field case: the model API's 404 on the first turn (before the model answered) is not retryable.
    let mut field = TurnMapper::new(None);
    feed(
        &mut field,
        &FAILED_TURN.replace(
            "failed to construct executor: plan model not specified; you must specify a valid model",
            "NOT_FOUND (code 404): Requested entity was not found.",
        ),
    );
    let events = field.finish(Some(1), None, false);
    let [DriverEvent::TurnFailed { error, problem, .. }] = &events[..] else { panic!("{events:?}") };
    assert!(error.contains("NOT_FOUND"), "{error}");
    let problem = problem.as_ref().expect("404 problem");
    assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::NotFound, Some("antigravity")));
    assert_eq!(problem.title.as_deref(), Some("Antigravity couldn't use this model"));
    assert_eq!(problem.hint.as_deref(), Some("Choose another model, then send your message again."));
    let action = problem.action.as_ref().expect("model-picker action");
    assert_eq!((action.id.as_str(), action.label.as_str()), ("choose_model", "Choose another model"));
    assert_eq!(action.params, Some(json!({ "provider": "antigravity" })));
    assert!(!problem.retryable, "a 404 before reaching the model is not retryable: {problem:?}");

    // A 404 after the model already answered in this turn is a transient edge error and retryable.
    let mut mid_turn = TurnMapper::new(None);
    feed(
        &mut mid_turn,
        r#"
{"event":"init","conversation_id":"c-404","init":{"model":"gemini-4-neon-low"}}
{"event":"step_update","step_update":{"conversation_id":"c-404","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"c-404","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"checking"}}
{"event":"step_update","step_update":{"conversation_id":"c-404","step_index":2,"state":"DONE","step_type":"error_message"}}
{"event":"result","result":{"conversation_id":"c-404","status":"ERROR","response":"","error":"NOT_FOUND (code 404): Requested entity was not found.","finished_reason":"error"}}
"#,
    );
    let events = mid_turn.finish(Some(1), None, false);
    let [DriverEvent::TurnFailed { problem, .. }] = &events[..] else { panic!("{events:?}") };
    let problem = problem.as_ref().expect("mid-turn 404 problem");
    assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::Internal, Some("antigravity")));
    assert_eq!(problem.title.as_deref(), Some("Antigravity hit a temporary error"));
    assert_eq!(problem.hint.as_deref(), Some("Send your message again to continue."));
    assert!(problem.retryable, "a mid-turn 404 is retryable: {problem:?}");
    assert_eq!(problem.action.as_ref().map(|a| (a.id.as_str(), a.label.as_str())), Some(("retry", "Try again")));
}

#[test]
fn friendly_error_does_not_blame_sign_in_for_runtime_crashes() {
    assert!(!friendly_error("panic in oauth_client.go: nil pointer").contains("Settings → Agents → Antigravity"));
    assert!(!friendly_error("failed reading login.go").contains("Settings → Agents → Antigravity"));
    assert!(!friendly_error("credential store locked").contains("Settings → Agents → Antigravity"));
    assert!(!friendly_error("timed out after 401ms").contains("Settings → Agents → Antigravity"));
    assert!(friendly_error("Authentication required. Please visit the URL to log in:").contains("Settings → Agents → Antigravity"));
}

#[test]
fn invalid_thinking_signature_is_detected_and_poisons_the_mapper() {
    let missing = r#"Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"}}, Status: INVALID_ARGUMENT"#;
    let invalid = r#"Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT"#;
    assert!(is_invalid_thinking_signature(missing));
    assert!(is_invalid_thinking_signature(invalid));
    assert!(!is_invalid_thinking_signature("xmessages.1.content.0.thinking.signature: Field required"));
    assert!(!is_invalid_thinking_signature("Error 400, Message: Request contains an invalid argument."));

    let mut mapper = TurnMapper::resumed(None, Some("conv-old".into()));
    feed(
        &mut mapper,
        &serde_json::json!({
            "event": "result",
            "result": {"conversation_id": "conv-old", "status": "ERROR", "response": "", "error": invalid, "finished_reason": "error"}
        })
        .to_string(),
    );
    let events = mapper.finish(Some(1), None, false);
    assert!(mapper.conversation_poisoned());
    let [DriverEvent::TurnFailed { error, problem, .. }] = &events[..] else { panic!("{events:?}") };
    assert!(error.contains("fresh conversation"), "{error}");
    let problem = problem.as_ref().expect("problem");
    assert!(problem.retryable);
    assert_eq!(problem.detail.as_deref(), Some(invalid));
}

#[test]
fn an_earlier_turns_error_repeated_after_an_answer_does_not_fail_the_turn() {
    let mut mapper = TurnMapper::resumed(None, Some("3769f60d-02b2-4146-ad16-e8ce648d976d".into()));
    let mut events = feed(&mut mapper, ANSWERED_AFTER_A_FAILED_TURN);
    events.extend(mapper.finish(Some(0), None, false));
    assert!(!events.iter().any(|event| matches!(event, DriverEvent::TurnFailed { .. })), "{events:?}");
    assert!(events.iter().any(|event| matches!(event, DriverEvent::MessageCompleted { text, .. } if text == "hi\n")));
    let Some(DriverEvent::TurnCompleted { stop_reason, usage, .. }) = events.last() else { panic!("{events:?}") };
    assert_eq!(*stop_reason, StopReason::Completed);
    assert_eq!((usage.input_tokens, usage.output_tokens), (13097, 22));

    // The same error with an error step of this turn's own is a real failure.
    let mut own = TurnMapper::new(None);
    let with_step = ANSWERED_AFTER_A_FAILED_TURN.replace(
        r#""step_index":3,"state":"DONE","step_type":"system_message""#,
        r#""step_index":3,"state":"DONE","step_type":"error_message""#,
    );
    feed(&mut own, &with_step);
    assert!(matches!(&own.finish(Some(1), None, false)[..], [DriverEvent::TurnFailed { .. }]));
    // A partial answer cut off by `--print-timeout` is not a complete answer.
    let mut timed_out = TurnMapper::new(None);
    feed(&mut timed_out, &ANSWERED_AFTER_A_FAILED_TURN.replace(r#""finished_reason":"error""#, r#""finished_reason":"print_timeout""#));
    assert!(matches!(&timed_out.finish(Some(1), None, false)[..], [DriverEvent::TurnFailed { .. }]));
    // An error with no answer at all still fails.
    let mut empty = TurnMapper::new(None);
    feed(
        &mut empty,
        r#"{"event":"result","result":{"conversation_id":"c","status":"ERROR","response":"","error":"boom","finished_reason":"error"}}"#,
    );
    assert!(matches!(&empty.finish(Some(1), None, false)[..], [DriverEvent::TurnFailed { .. }]));
}

#[test]
fn tool_names_and_inputs_are_normalised_with_the_original_kept() {
    let none = |_: &str| None;
    let cases: [(&str, Value, &str, (&str, &str)); 9] = [
        ("view_file", json!({"Path": "/a"}), "Read", ("file_path", "/a")),
        ("write_to_file", json!({"TargetFile": "/b"}), "Write", ("file_path", "/b")),
        ("replace_file_content", json!({"Path": "/c"}), "Edit", ("file_path", "/c")),
        ("grep_search", json!({"query": "needle", "SearchPath": "/src"}), "Grep", ("pattern", "needle")),
        ("find_by_name", json!({"Pattern": "*.rs", "SearchDirectory": "/src"}), "Glob", ("pattern", "*.rs")),
        ("list_dir", json!({"directory_path": "/src"}), "LS", ("path", "/src")),
        ("search_web", json!({"query": "rust"}), "WebSearch", ("query", "rust")),
        ("read_url_content", json!({"Url": "https://example.com"}), "WebFetch", ("url", "https://example.com")),
        ("invoke_subagent", json!({"Prompt": "look around", "TaskName": "scout"}), "Task", ("prompt", "look around")),
    ];
    for (agy, params, name, (key, value)) in cases {
        let (mapped, input) = normalize(agy, &params, none);
        assert_eq!(mapped, name, "{agy}");
        assert_eq!(input[key], value, "{agy}");
        assert_eq!(input["raw"], params, "{agy} keeps the original");
    }
    let (name, input) =
        normalize("call_mcp_tool", &json!({"ServerName": "git hub", "ToolName": "list_issues", "Arguments": {"repo": "x"}}), none);
    assert_eq!(name, "mcp__git_hub__list_issues");
    assert_eq!(input["repo"], "x");
    let (name, input) = normalize(
        "invoke_subagent",
        &json!({"Role": "Docs & Overview Scout", "TypeName": "research", "Model": "inherit", "Prompt": "check README"}),
        none,
    );
    assert_eq!(name, "Task");
    assert_eq!(input["description"], "Docs & Overview Scout");
    assert_eq!(input["subagent_type"], "research");
    assert_eq!(input["prompt"], "check README");
    assert!(input.get("model").is_none(), "inherit is not a concrete model name");
    let (_, input) = normalize("invoke_subagent", &json!({"Role": "Builder", "Model": "gemini-4-neon-high", "Prompt": "build"}), none);
    assert_eq!(input["model"], "gemini-4-neon-high");
    let (name, input) = normalize("generate_image", &json!({"Prompt": "a cat"}), none);
    assert_eq!((name.as_str(), input["Prompt"].as_str()), ("generate_image", Some("a cat")));
    // The edit-path guard understands the mapped calls.
    let (name, input) = normalize("write_to_file", &json!({"Path": "/work/a.rs"}), none);
    let call = ToolCall { id: "t".into(), name, input, parent_id: None };
    assert_eq!(crate::edit_paths::edited_paths(&call), vec!["/work/a.rs".to_string()]);
}

#[test]
fn a_thin_call_borrows_arguments_from_the_transcript_without_failing() {
    let transcript = r#"{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"ls -la\"","Cwd":"\"/work\""}}]}
not json at all
{"step_index":5,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"later\""}}]}
"#;
    let args = find_in_transcript(transcript, 2, "run_command").unwrap();
    assert_eq!(args["CommandLine"], "ls -la");
    assert_eq!(args["Cwd"], "/work");
    let (name, input) = normalize("run_command", &json!({}), |agy| find_in_transcript(transcript, 2, agy));
    assert_eq!((name.as_str(), input["command"].as_str()), ("Bash", Some("ls -la")));
    // A missing file or a path that tries to leave the brain folder is ignored.
    assert!(super::tools::transcript_args(Some(Path::new("/definitely/not/here")), "abc", 3, "run_command").is_none());
    assert!(super::tools::transcript_args(Some(Path::new("/tmp")), "../x", 3, "run_command").is_none());
    assert!(exited_nonzero("Command exited with code 2.\n"));
    assert!(!exited_nonzero("Command exited with code 0.\n"));
    assert!(!exited_nonzero("1 lines, 6 bytes"));
}

#[test]
fn models_come_from_the_tab_separated_list() {
    let models = parse_models(
        "Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n\nnoise without a tab\ngemini-3.8-flash-high\tduplicate\n",
    );
    assert_eq!(models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(), ["gemini-3.8-flash-high", "claude-sonnet-4-6"]);
    assert!(models[0].is_default && !models[1].is_default);
    assert_eq!(models[1].display_name, "Claude Sonnet 4.6 (Thinking)");
    assert!(parse_models("Fetching available models...\n").is_empty());
}

/// `agy models` as 1.4.12 prints it on a signed-in Mac.
const TIERED_MODELS: &str = "Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\nclaude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n";

#[test]
fn tiers_of_one_model_become_one_row_with_efforts() {
    let models = parse_models(TIERED_MODELS);
    let rows: Vec<(&str, &str)> = models.iter().map(|model| (model.id.as_str(), model.display_name.as_str())).collect();
    assert_eq!(
        rows,
        [
            ("gemini-3.8-flash-high", "Gemini 3.8 Flash"),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"),
            ("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"),
            // A single tier is just a model.
            ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
        ]
    );
    assert_eq!(models[0].efforts, ["low", "medium", "high"]);
    assert_eq!(models[0].default_effort.as_deref(), Some("high"));
    assert!(models[0].is_default);
    assert!(models[1..].iter().all(|model| model.efforts.is_empty() && model.default_effort.is_none() && !model.is_default));
}

#[test]
fn the_effort_picks_the_tier_slug() {
    let families = tier_families(&parse_models(TIERED_MODELS));
    assert_eq!(families, [TierFamily { base: "gemini-3.8-flash".into(), tiers: vec!["low".into(), "medium".into(), "high".into()] }]);
    let run = |model: Option<&str>, effort: Option<&str>| turn_model(model, effort, &families);
    let pair = |model: &str, effort: Option<&str>| (Some(model.to_string()), effort.map(str::to_string));
    // The row's id at low effort runs the low tier, without --effort.
    assert_eq!(run(Some("gemini-3.8-flash-high"), Some("low")), pair("gemini-3.8-flash-low", None));
    // A thread that picked a tier before rows were grouped follows the effort too.
    assert_eq!(run(Some("gemini-3.8-flash-medium"), Some("high")), pair("gemini-3.8-flash-high", None));
    // No tier for the effort (or no effort): the held tier.
    assert_eq!(run(Some("gemini-3.8-flash-medium"), Some("max")), pair("gemini-3.8-flash-medium", None));
    assert_eq!(run(Some("gemini-3.8-flash-low"), None), pair("gemini-3.8-flash-low", None));
    // Other models keep their effort; a look-alike prefix is not a tier.
    assert_eq!(run(Some("gpt-oss-120b-medium"), Some("high")), pair("gpt-oss-120b-medium", Some("high")));
    assert_eq!(run(Some("gemini-3.8-flash-highx"), Some("low")), pair("gemini-3.8-flash-highx", Some("low")));
    assert_eq!(run(None, Some("xhigh")), (None, Some("xhigh".to_string())));
    // Without a catalog the slug runs as listed.
    assert_eq!(turn_model(Some("gemini-3.8-flash-high"), Some("low"), &[]), pair("gemini-3.8-flash-high", Some("low")));
}

#[test]
fn a_helper_one_shot_runs_at_the_lightest_tier() {
    let pair = |model: Option<&str>, effort: Option<&str>| (model.map(str::to_string), effort.map(str::to_string));
    // A tiered default runs its lightest tier slug, not the high default.
    assert_eq!(one_shot_model(&parse_models(TIERED_MODELS)), pair(Some("gemini-3.8-flash-low"), None));
    // No low tier listed: the lightest tier there is.
    let medium_first = "gemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n";
    assert_eq!(one_shot_model(&parse_models(medium_first)), pair(Some("gemini-3.8-flash-medium"), None));
    // A plain default, or no catalog read yet, keeps agy's model and pins low.
    assert_eq!(one_shot_model(&parse_models("claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n")), pair(None, Some("low")));
    assert_eq!(one_shot_model(&[]), pair(None, Some("low")));
    let args: Vec<String> = one_shot_args(Some("gemini-3.8-flash-low"), None, Path::new("/tmp/s/agy.log"))
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        [
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--mode",
            "plan",
            "--model",
            "gemini-3.8-flash-low",
            "--log-file",
            "/tmp/s/agy.log",
            "-p="
        ]
    );
}

#[test]
fn one_turn_is_built_exactly_as_the_spec_says() {
    let log = Path::new("/tmp/s/agy.log");
    let args: Vec<String> = turn_args(Some("gemini-3.8-flash-low"), Some("high"), Some("abc"), log)
        .into_iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        [
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--model",
            "gemini-3.8-flash-low",
            "--effort",
            "high",
            "--conversation",
            "abc",
            "--log-file",
            "/tmp/s/agy.log",
            "-p="
        ]
    );
    let bare: Vec<String> = turn_args(None, None, None, log).into_iter().map(|a| a.to_string_lossy().into_owned()).collect();
    assert!(!bare.iter().any(|arg| arg == "--conversation" || arg == "--model" || arg == "--effort"));
    assert_eq!(bare.last().unwrap(), "-p=");
    let line = prompt_line("hi \"there\"\nsecond");
    assert_eq!(line["event"], "user");
    assert_eq!(line["message"]["role"], "user");
    assert_eq!(line["message"]["content"], "hi \"there\"\nsecond");
    assert!(valid_model("gemini-3.8-flash-low") && !valid_model("--model") && !valid_model("a b") && !valid_model(""));
}

#[test]
fn only_full_access_is_accepted_everywhere() {
    assert!(require_full_access(PermissionMode::FullAccess).is_ok());
    for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        assert_eq!(require_full_access(mode), Err("Antigravity only runs in Full access. Choose Full access, or pick another agent."));
    }
}

fn config(binary: &Path, cwd: &Path) -> SessionConfig {
    SessionConfig {
        cwd: cwd.into(),
        model: None,
        effort: None,
        permission_mode: PermissionMode::FullAccess,
        native_tool_bridge: None,
        resume_session_id: None,
        resume_lacks_instructions: false,
        fork: false,
        rewind: None,
        binary: Some(binary.into()),
        env: Default::default(),
        compaction: Default::default(),
        additional_dirs: Vec::new(),
    }
}

#[test]
fn an_acp_check_holds_for_its_version_and_a_failure_only_for_a_while() {
    let now = Instant::now();
    let binary = Path::new("/opt/agy/agy.cmd");
    let check = |usable| AcpCheck { binary: binary.into(), version: "1.5.14".into(), usable, at: now };
    assert_eq!(check(false).answer(binary, "1.5.14", now + ACP_RETRY - Duration::from_secs(1)), Some(false));
    assert_eq!(check(false).answer(binary, "1.5.14", now + ACP_RETRY), None, "a failure is checked again");
    assert_eq!(check(true).answer(binary, "1.5.14", now + Duration::from_secs(86_400)), Some(true));
    assert_eq!(check(true).answer(binary, "1.5.15", now), None, "a new version is checked again");
    assert_eq!(check(true).answer(Path::new("/usr/bin/agy"), "1.5.14", now), None);
}

#[tokio::test]
async fn spawn_refuses_what_agy_cannot_do() {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("agy");
    std::fs::write(&binary, "").unwrap();
    let driver = AntigravityDriver::default();
    for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        // An agy that can't run ACP takes Full access alone, and says how to get the other modes.
        let mut refused = config(&binary, root.path());
        refused.permission_mode = mode;
        let Err(error) = driver.spawn(refused).await else { panic!("{mode:?} must be refused") };
        let problem = crate::failure::classify_error(ProviderKind::Antigravity, &error).expect("a worded problem");
        assert_eq!(problem.title.as_deref(), Some("Antigravity couldn't start in this permission mode"), "{error}");
        // Forced to `-p`, it only runs in Full access.
        let mut forced = config(&binary, root.path());
        forced.permission_mode = mode;
        forced.env.insert(PRINT_MODE_ENV.into(), "1".into());
        let Err(error) = driver.spawn(forced).await else { panic!("{mode:?} must be refused") };
        assert!(error.to_string().contains("Antigravity only runs in Full access. Choose Full access, or pick another agent."), "{error}");
    }
    assert!(driver.accepts_permission_mode(PermissionMode::FullAccess) && !driver.accepts_permission_mode(PermissionMode::Supervised));
    let mut forked = config(&binary, root.path());
    forked.fork = true;
    assert!(driver.spawn(forked).await.is_err());
    let mut lead = config(&binary, root.path());
    lead.native_tool_bridge = Some(NativeToolBridge {
        stdio_command: None,
        server_name: "koko".into(),
        endpoint: None,
        authorization: None,
        coordinator_instructions: None,
        guide: None,
        tools: vec![],
        restrictions: NativeToolRestrictions { require_enforcement: true, ..Default::default() },
    });
    let Err(error) = driver.spawn(lead).await else { panic!("a lead must be refused") };
    assert!(error.to_string().contains("Antigravity can't lead a project"), "{error}");
    let ok = driver.spawn(config(&binary, root.path())).await.unwrap();
    assert!(ok.session.set_permission_mode(PermissionMode::FullAccess).await.is_ok());
    assert!(ok.session.set_permission_mode(PermissionMode::Auto).await.is_err());
    assert!(ok.session.set_effort("ludicrous").await.is_err());
    assert!(ok.session.set_effort("xhigh").await.is_ok());
    assert!(ok.session.set_model("--evil").await.is_err());
    assert!(ok.session.set_model("gemini-3.8-flash-low").await.is_ok());
    assert!(!driver.supports_fork());
}

#[test]
fn a_prompt_flattens_parts_and_saves_images_in_the_scratch_folder() {
    let scratch = Scratch::new().unwrap();
    let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG fake");
    let message = UserMessage {
        parts: vec![
            ContentPart::Text { text: "look ".into() },
            ContentPart::FileMention { path: "src/a.rs".into() },
            ContentPart::Text { text: " ".into() },
            ContentPart::Image { media_type: "image/png".into(), data: png },
            ContentPart::Image { media_type: "image/png".into(), data: "!!not base64".into() },
        ],
    };
    let text = prompt_text(&message, &scratch);
    assert!(text.starts_with("look @src/a.rs [image 1: "), "{text}");
    assert!(text.ends_with("[image]"), "an undecodable image is named, not dropped: {text}");
    let saved = std::fs::read_dir(scratch.image_dir()).unwrap().count();
    assert_eq!(saved, 1);
    let path = scratch.0.clone();
    drop(scratch);
    assert!(!path.exists(), "the scratch folder goes with the session");
    crate::test_support::assert_flattened(&prompt_text(&crate::test_support::orchestration_message(), &Scratch::new().unwrap()));
}

#[test]
fn parse_agy_usage_skips_disabled_unknown_and_unstarted_windows() {
    let usage = json!({"command": {"data": {"groups": [
        {"name": "Claude and GPT models", "buckets": [
            {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "reset_time": "2026-11-26T14:58:55Z", "remaining_fraction": 1},
            {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "reset_time": "2026-11-19T19:58:55Z", "remaining_fraction": 1},
            {"id": "odd", "window": "monthly", "remaining_fraction": 0.5}]},
        {"name": "Off", "buckets": [
            {"id": "off", "window": "5h", "remaining_fraction": 0.1, "disabled": true}]},
        {"name": "Gemini", "buckets": [
            {"id": "gem-5h", "window": "5h", "reset_time": "2026-11-19T19:58:55Z", "remaining_fraction": 0.75}]}]}}});
    let limits = to_limits(&parse_agy_usage(&usage));
    assert_eq!(limits.len(), 3, "disabled and unknown windows are skipped: {limits:?}");
    assert_eq!(limits[0].name, "Gemini · 5-hour");
    assert_eq!(limits[0].used_percent, 25.0);
    assert_eq!(limits[0].window_minutes, Some(300));
    assert_eq!(limits[0].resets_at, Some(1_795_118_335));
    assert_eq!(limits[1].name, "Claude and GPT models · 5-hour");
    assert_eq!(limits[2].name, "Claude and GPT models · Weekly");
    assert!(limits[1..].iter().all(|limit| limit.used_percent == 0.0 && limit.resets_at.is_none()), "{limits:?}");
}

#[tokio::test]
async fn shared_login_mark_detects_metadata_changes_without_reading_secrets() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let dir = home.join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&dir).unwrap();

    let absent = super::login::shared_login_mark(Some(home)).await;
    assert!(!absent.changed(&super::login::shared_login_mark(Some(home)).await));

    // Write non-UTF-8 / invalid-JSON bytes: metadata-only inspection must succeed and never parse it.
    let creds = dir.join("oauth_creds.json");
    std::fs::write(&creds, b"\xff\xfe\x00not-json-at-all").unwrap();
    let created = super::login::shared_login_mark(Some(home)).await;
    assert!(absent.changed(&created));
    assert!(!created.changed(&super::login::shared_login_mark(Some(home)).await));

    // Changing size/mtime updates the mark without reading bytes.
    std::fs::write(&creds, b"\xff\xfe\x00longer-secret-payload").unwrap();
    let updated = super::login::shared_login_mark(Some(home)).await;
    assert!(created.changed(&updated));

    // Removing the file updates the mark back.
    std::fs::remove_file(&creds).unwrap();
    let removed = super::login::shared_login_mark(Some(home)).await;
    assert!(updated.changed(&removed));
}

#[tokio::test]
async fn read_account_usage_handles_missing_binary_without_reading_token_files() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;

    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("oauth_creds.json"), b"\xff\xfe\x00unparseable").unwrap();
    let missing = root.path().join(if cfg!(windows) { "missing-agy.exe" } else { "missing-agy" });
    let env =
        BTreeMap::from([("HOME".into(), root.path().display().to_string()), ("USERPROFILE".into(), root.path().display().to_string())]);

    let first = read_account_usage(root.path(), Some(&missing), &env, false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::Unavailable);
    let second = read_account_usage(root.path(), Some(&missing), &env, false).await.unwrap_err();
    assert_eq!(second.reason, LimitsStale::Throttled);
}

#[test]
fn resolve_usage_home_handles_empty_home_and_platform_precedence() {
    use super::usage::resolve_usage_home;

    let fallback = Path::new("/fallback");
    // Empty/whitespace HOME must fall through to non-empty USERPROFILE on every platform.
    let empty_home = BTreeMap::from([("HOME".into(), String::new()), ("USERPROFILE".into(), r"C:\Users\win".into())]);
    assert_eq!(resolve_usage_home(fallback, &empty_home), PathBuf::from(r"C:\Users\win"));
    let blank_home = BTreeMap::from([("HOME".into(), "   ".into()), ("USERPROFILE".into(), "/home/u".into())]);
    assert_eq!(resolve_usage_home(fallback, &blank_home), PathBuf::from("/home/u"));

    // When both are non-empty, Windows prefers USERPROFILE and non-Windows prefers HOME.
    let both = BTreeMap::from([("HOME".into(), "/home/unix".into()), ("USERPROFILE".into(), r"C:\Users\win".into())]);
    #[cfg(windows)]
    assert_eq!(resolve_usage_home(fallback, &both), PathBuf::from(r"C:\Users\win"));
    #[cfg(not(windows))]
    assert_eq!(resolve_usage_home(fallback, &both), PathBuf::from("/home/unix"));

    // Named account home overrides both, and empty values fall back to the caller's `home`.
    let named = BTreeMap::from([
        ("HOME".into(), "/home/unix".into()),
        ("USERPROFILE".into(), r"C:\Users\win".into()),
        (account::HOME_ENV.into(), "/accounts/named".into()),
    ]);
    assert_eq!(resolve_usage_home(fallback, &named), PathBuf::from("/accounts/named"));
    let both_empty = BTreeMap::from([("HOME".into(), String::new()), ("USERPROFILE".into(), " ".into())]);
    assert_eq!(resolve_usage_home(fallback, &both_empty), fallback);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_native_agy_usage_reads_limits_and_pauses_signed_out_until_metadata_changes() {
    use super::usage::{read_account_usage, read_agy_usage};
    use koko_protocol::methods::LimitsStale;

    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls.log");
    let read_calls =
        || -> Vec<String> { std::fs::read_to_string(&calls).unwrap_or_default().lines().map(|line| line.trim().to_string()).collect() };
    let binary = tools.path().join("agy.cmd");
    let script = format!(
        "@echo off\r\n\
         >> \"{calls}\" echo %*\r\n\
         if \"%~1\"==\"usage\" if \"%~2\"==\"--json\" (\r\n\
           if exist \"%USERPROFILE%\\old\" (\r\n\
             >&2 echo Error: unexpected argument \"usage\"\r\n\
             exit /b 2\r\n\
           )\r\n\
           if exist \"%USERPROFILE%\\signed-out\" (\r\n\
             >&2 echo Error: Please sign in to view account usage.\r\n\
             exit /b 1\r\n\
           )\r\n\
           if exist \"%USERPROFILE%\\rate-limit\" (\r\n\
             >&2 echo Error 429: rate limit exceeded\r\n\
             exit /b 1\r\n\
           )\r\n\
           type \"%USERPROFILE%\\answer.json\"\r\n\
           exit /b 0\r\n\
         )\r\n\
         if \"%~1\"==\"models\" (\r\n\
           echo Fetching available models...\r\n\
           if exist \"%USERPROFILE%\\signed-out\" (\r\n\
             echo Error: Please sign in to view available models.\r\n\
             exit /b 1\r\n\
           )\r\n\
           echo gemini-4-neon-high\tGemini 4 Neon\r\n\
           exit /b 0\r\n\
         )\r\n\
         if \"%~1\"==\"-p\" if \"%~2\"==\"/usage\" (\r\n\
           if exist \"%USERPROFILE%\\rate-limit\" (\r\n\
             >&2 echo Error 429: rate limit exceeded\r\n\
             exit /b 1\r\n\
           )\r\n\
           type \"%USERPROFILE%\\answer.json\"\r\n\
           exit /b 0\r\n\
         )\r\n\
         exit /b 3\r\n",
        calls = calls.display(),
    );
    koko_protocol::process::write_executable(&binary, script).unwrap();

    // Valid `agy usage --json` with expired/invalid token file returns limits.
    let home = tempfile::tempdir().unwrap();
    let agy_dir = home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&agy_dir).unwrap();
    std::fs::write(agy_dir.join("oauth_creds.json"), b"\xff\xfeexpired-or-opaque").unwrap();
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let env =
        BTreeMap::from([("HOME".into(), home.path().display().to_string()), ("USERPROFILE".into(), home.path().display().to_string())]);
    let limits = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(limits[0].name, "Gemini Models · 5-hour");
    assert_eq!(read_calls(), ["usage --json"]);
    assert_eq!(read_agy_usage(Some(&binary), &env, home.path(), None).await.len(), 5);
    assert_eq!(read_calls().len(), 1, "60s cache must prevent duplicate `usage` call");

    // Signed-out account on `agy usage --json`: pauses without `models` and lifts when login metadata changes.
    let signed_out_home = tempfile::tempdir().unwrap();
    std::fs::write(signed_out_home.path().join("signed-out"), "").unwrap();
    std::fs::write(signed_out_home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let so_env = BTreeMap::from([
        ("HOME".into(), signed_out_home.path().display().to_string()),
        ("USERPROFILE".into(), signed_out_home.path().display().to_string()),
    ]);
    let err = read_account_usage(signed_out_home.path(), Some(&binary), &so_env, false).await.unwrap_err();
    assert_eq!(err.reason, LimitsStale::SignedOut);
    assert_eq!(read_calls(), ["usage --json", "usage --json"]);
    let err2 = read_account_usage(signed_out_home.path(), Some(&binary), &so_env, false).await.unwrap_err();
    assert_eq!(err2.reason, LimitsStale::SignedOut);
    assert_eq!(read_calls().len(), 2, "SignedOut pause must prevent re-spawning `agy`");

    // External sign-in updates credential file metadata -> pause lifts and `agy usage --json` succeeds.
    std::fs::remove_file(signed_out_home.path().join("signed-out")).unwrap();
    let so_dir = signed_out_home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&so_dir).unwrap();
    std::fs::write(so_dir.join("antigravity-oauth-token"), b"opaque").unwrap();
    let limits = read_account_usage(signed_out_home.path(), Some(&binary), &so_env, false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(read_calls(), ["usage --json", "usage --json", "usage --json"]);

    // Older `agy` without `usage --json`: `agy models` stops `-p /usage` when signed out, and lifts on sign-in.
    let legacy_home = tempfile::tempdir().unwrap();
    std::fs::write(legacy_home.path().join("old"), "").unwrap();
    std::fs::write(legacy_home.path().join("signed-out"), "").unwrap();
    std::fs::write(legacy_home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let legacy_env = BTreeMap::from([
        ("HOME".into(), legacy_home.path().display().to_string()),
        ("USERPROFILE".into(), legacy_home.path().display().to_string()),
    ]);
    let err3 = read_account_usage(legacy_home.path(), Some(&binary), &legacy_env, false).await.unwrap_err();
    assert_eq!(err3.reason, LimitsStale::SignedOut);
    assert_eq!(
        read_calls(),
        ["usage --json", "usage --json", "usage --json", "usage --json", "models"],
        "signed-out `models` must prevent `-p /usage`"
    );
    std::fs::remove_file(legacy_home.path().join("signed-out")).unwrap();
    let legacy_dir = legacy_home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    std::fs::write(legacy_dir.join("antigravity-oauth-token"), b"opaque").unwrap();
    let limits = read_account_usage(legacy_home.path(), Some(&binary), &legacy_env, false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(
        read_calls(),
        [
            "usage --json",
            "usage --json",
            "usage --json",
            "usage --json",
            "models",
            "usage --json",
            "models",
            "-p /usage --output-format json"
        ],
        "metadata change must lift pause and fall back to `models` + `/usage`"
    );

    // Failing / rate-limited `agy usage` sets Unavailable then Throttled backoff.
    let fail_home = tempfile::tempdir().unwrap();
    std::fs::write(fail_home.path().join("rate-limit"), "").unwrap();
    let fail_env = BTreeMap::from([
        ("HOME".into(), fail_home.path().display().to_string()),
        ("USERPROFILE".into(), fail_home.path().display().to_string()),
    ]);
    let failed = read_account_usage(fail_home.path(), Some(&binary), &fail_env, false).await.unwrap_err();
    assert_eq!(failed.reason, LimitsStale::Unavailable);
    assert_eq!(read_calls().len(), 9);
    let paused = read_account_usage(fail_home.path(), Some(&binary), &fail_env, false).await.unwrap_err();
    assert_eq!(paused.reason, LimitsStale::Throttled);
    assert_eq!(read_calls().len(), 9, "Throttled pause must prevent re-spawning `agy`");

    std::fs::remove_file(fail_home.path().join("rate-limit")).unwrap();
    std::fs::write(fail_home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let limits = read_account_usage(fail_home.path(), Some(&binary), &fail_env, true).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(read_calls().len(), 10);

    std::fs::write(fail_home.path().join("signed-out"), "").unwrap();
    for force in [true, false, true] {
        let error = read_account_usage(fail_home.path(), Some(&binary), &fail_env, force).await.unwrap_err();
        assert_eq!(error.reason, LimitsStale::SignedOut);
        assert_eq!(read_calls().len(), 11, "only the first refresh should run `agy`");
    }
}

#[test]
fn agy_is_found_where_its_installer_puts_it() {
    let home = Path::new("/home/me");
    let local = Path::new("C:/Users/me/AppData/Local");
    let candidates = crate::binary::antigravity_candidates(Some(home), Some(local));
    assert_eq!(candidates[0], home.join(".local/bin/agy"));
    assert_eq!(candidates[1], local.join("agy/bin/agy.exe"));
}

#[test]
fn env_home_prefers_platform_home_variable_and_skips_empty() {
    let both = BTreeMap::from([("HOME".into(), "/home/unix".into()), ("USERPROFILE".into(), r"C:\Users\win".into())]);
    #[cfg(windows)]
    assert_eq!(env_home_with(&both, |_| None), Some(PathBuf::from(r"C:\Users\win")));
    #[cfg(not(windows))]
    assert_eq!(env_home_with(&both, |_| None), Some(PathBuf::from("/home/unix")));
    let empty_primary = BTreeMap::from([("HOME".into(), String::new()), ("USERPROFILE".into(), r"C:\Users\win".into())]);
    assert_eq!(env_home_with(&empty_primary, |_| None), Some(PathBuf::from(r"C:\Users\win")));
    assert_eq!(
        env_home_with(&BTreeMap::new(), |key| (key == "USERPROFILE").then(|| r"C:\Users\fallback".into())),
        Some(PathBuf::from(r"C:\Users\fallback"))
    );
}

#[test]
fn one_shot_cleanup_only_deletes_summary_rows_for_its_scratch_workspace() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let real_scratch = root.path().join("real-scratch/work");
    std::fs::create_dir_all(&real_scratch).unwrap();
    #[cfg(unix)]
    let scratch_work = {
        let link = root.path().join("link-scratch");
        std::os::unix::fs::symlink(root.path().join("real-scratch"), &link).unwrap();
        link.join("work")
    };
    #[cfg(not(unix))]
    let scratch_work = real_scratch.clone();
    let canonical_work = std::fs::canonicalize(&real_scratch).unwrap();
    #[cfg(unix)]
    assert_ne!(scratch_work, canonical_work, "test must compare a non-canonical path against a canonical file:// URI");

    let agy_dir = home.join(".gemini/antigravity-cli");
    std::fs::create_dir_all(agy_dir.join("conversations")).unwrap();
    for id in ["conv-scratch", "conv-null", "conv-empty", "conv-real"] {
        std::fs::create_dir_all(agy_dir.join("brain").join(id)).unwrap();
        std::fs::write(agy_dir.join(format!("conversations/{id}.db")), id).unwrap();
    }

    let slash = canonical_work.display().to_string().replace('\\', "/");
    let scratch_uri = if slash.starts_with('/') { format!("file://{slash}") } else { format!("file:///{slash}") };
    let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
    db.execute_batch(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, parent_conversation_id TEXT);",
    )
    .unwrap();
    db.execute(
        "INSERT INTO conversation_summaries VALUES ('conv-scratch', 'Title', '', 1790000100, ?1, NULL)",
        [serde_json::to_string(&vec![scratch_uri]).unwrap()],
    )
    .unwrap();
    db.execute("INSERT INTO conversation_summaries VALUES ('conv-null', 'No workspace', '', 1790000101, NULL, NULL)", []).unwrap();
    db.execute("INSERT INTO conversation_summaries VALUES ('conv-empty', 'Empty workspace', '', 1790000102, '[]', NULL)", []).unwrap();
    db.execute(
        "INSERT INTO conversation_summaries VALUES ('conv-real', 'Real', '', 1790000200, '[\"file:///work/real-project\"]', NULL)",
        [],
    )
    .unwrap();
    drop(db);

    // Matching scratch workspace (via canonical URI vs symlinked path), NULL workspace, and `[]`:
    // all have their summary rows and files removed.
    for id in ["conv-scratch", "conv-null", "conv-empty"] {
        cleanup_one_shot_conversation(&home, id, &scratch_work);
        assert!(!agy_dir.join(format!("conversations/{id}.db")).exists(), "{id} db leaked");
        assert!(!agy_dir.join("brain").join(id).exists(), "{id} brain leaked");
    }

    // Mismatched workspace: neither the summary row nor the files are touched.
    cleanup_one_shot_conversation(&home, "conv-real", &scratch_work);
    assert!(agy_dir.join("conversations/conv-real.db").exists());
    assert!(agy_dir.join("brain/conv-real").exists());

    let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
    let remaining: Vec<String> = db
        .prepare("SELECT conversation_id FROM conversation_summaries ORDER BY conversation_id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(std::result::Result::unwrap)
        .collect();
    assert_eq!(remaining, ["conv-real"]);
}

#[cfg(unix)]
mod process {
    use super::*;

    /// A stand-in `agy`: records its arguments and stdin, then plays a script.
    fn fake_agy(root: &Path, script: &str) -> PathBuf {
        let binary = root.join("agy");
        koko_protocol::process::write_executable(
            &binary,
            format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.4.12; exit 0; fi\nif [ \"$1\" = models ]; then printf 'Fetching available models...\\ngemini-3.8-flash-low\\tGemini 3.8 Flash (Low)\\nclaude-sonnet-4-6\\tClaude Sonnet 4.6\\n'; exit 0; fi\nprintf '%s\\n' \"$*\" >> \"{root}/args.log\"\nIFS= read -r line\nprintf '%s\\n' \"$line\" >> \"{root}/stdin.log\"\n{script}\n",
                root = root.display()
            ),
        )
        .unwrap();
        binary
    }

    const REPLY: &str = r#"printf '%s\n\n' '{"event":"init","conversation_id":"conv-1","init":{"model":"gemini-3.8-flash-low"}}'
printf '%s\n\n' '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"hi","usage":{"input_tokens":4,"output_tokens":2}}}'
printf '%s\n\n' '{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"hi"}}'"#;

    async fn next_turn_end(events: &mut mpsc::Receiver<DriverEvent>) -> Vec<DriverEvent> {
        let mut seen = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(15), events.recv()).await.expect("the turn ended").expect("events open");
            let done = matches!(event, DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. });
            seen.push(event);
            if done {
                return seen;
            }
        }
    }

    #[tokio::test]
    async fn turns_run_one_process_each_and_resume_the_conversation() {
        let root = tempfile::tempdir().unwrap();
        let binary = fake_agy(root.path(), REPLY);
        let driver = AntigravityDriver::default();
        let mut config = config(&binary, root.path());
        config.model = Some("gemini-3.8-flash-low".into());
        config.native_tool_bridge = Some(NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: Some("GUIDE TEXT".into()),
            tools: vec![],
            restrictions: Default::default(),
        });
        let SpawnedSession { session, mut events } = driver.spawn(config).await.unwrap();
        session.send_message("m1", &UserMessage::text("first")).await.unwrap();
        let first = next_turn_end(&mut events).await;
        assert!(matches!(&first[0], DriverEvent::CommandsUpdated(commands) if commands.iter().any(|c| c.name == "goal")));
        assert!(matches!(&first[1], DriverEvent::SessionBound { session_id, .. } if session_id == "conv-1"));
        assert!(matches!(first.last(), Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. })));
        session.send_message("m2", &UserMessage::text("second")).await.unwrap();
        next_turn_end(&mut events).await;
        let args = std::fs::read_to_string(root.path().join("args.log")).unwrap();
        let args: Vec<&str> = args.lines().collect();
        assert_eq!(args.len(), 2, "one process per turn");
        assert!(
            args[0].contains("--dangerously-skip-permissions")
                && args[0].contains("--model gemini-3.8-flash-low")
                && args[0].ends_with("-p=")
        );
        assert!(!args[0].contains("--conversation"));
        assert!(args[1].contains("--conversation conv-1"), "{}", args[1]);
        let stdin = std::fs::read_to_string(root.path().join("stdin.log")).unwrap();
        let lines: Vec<Value> = stdin.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        let first_prompt = lines[0]["message"]["content"].as_str().unwrap();
        assert!(first_prompt.starts_with("<koko_instructions>\nGUIDE TEXT\n</koko_instructions>\n\nfirst"), "{first_prompt}");
        assert_eq!(lines[1]["message"]["content"], "second", "the guide rides in the first prompt only");
        // The log file lives in the session's scratch folder, not the checkout.
        assert!(args[0].contains("koko-agy-"), "{}", args[0]);
        session.close().await.unwrap();
        assert!(matches!(events.recv().await, Some(DriverEvent::Exited { .. })));
    }

    #[tokio::test]
    async fn the_bridge_endpoint_travels_in_the_environment_not_on_the_command_line() {
        let root = tempfile::tempdir().unwrap();
        let script =
            format!("printf '%s|%s\\n' \"$KOKO_MCP_URL\" \"$KOKO_MCP_AUTHORIZATION\" >> \"{}/env.log\"\n{REPLY}", root.path().display());
        let binary = fake_agy(root.path(), &script);
        let driver = AntigravityDriver::default();
        let mut config = config(&binary, root.path());
        config.env.insert("KOKO_MCP_URL".into(), "http://stale".into());
        config.native_tool_bridge = Some(NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("secret-credential".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: Default::default(),
        });
        assert!(!format!("{:?}", config.native_tool_bridge).contains("secret-credential"));
        let SpawnedSession { session, mut events } = driver.spawn(config).await.unwrap();
        session.send_message("m1", &UserMessage::text("hi")).await.unwrap();
        next_turn_end(&mut events).await;
        let env = std::fs::read_to_string(root.path().join("env.log")).unwrap();
        assert_eq!(env.trim(), "http://127.0.0.1:4199/native-tools/mcp|secret-credential");
        let args = std::fs::read_to_string(root.path().join("args.log")).unwrap();
        assert!(!args.contains("secret-credential") && !args.contains("127.0.0.1"), "{args}");
        session.close().await.unwrap();
    }

    #[tokio::test]
    async fn a_resumed_session_sends_the_guide_only_when_the_conversation_lacks_it() {
        for (lacks, expect) in [(false, false), (true, true)] {
            let root = tempfile::tempdir().unwrap();
            let binary = fake_agy(root.path(), REPLY);
            let mut config = config(&binary, root.path());
            config.resume_session_id = Some("conv-9".into());
            config.resume_lacks_instructions = lacks;
            config.native_tool_bridge = Some(NativeToolBridge {
                stdio_command: None,
                server_name: "koko".into(),
                endpoint: None,
                authorization: None,
                coordinator_instructions: None,
                guide: Some("GUIDE".into()),
                tools: vec![],
                restrictions: Default::default(),
            });
            let SpawnedSession { session, mut events } = AntigravityDriver::default().spawn(config).await.unwrap();
            session.send_message("m", &UserMessage::text("go")).await.unwrap();
            next_turn_end(&mut events).await;
            let stdin = std::fs::read_to_string(root.path().join("stdin.log")).unwrap();
            assert_eq!(stdin.contains("GUIDE"), expect);
            assert!(std::fs::read_to_string(root.path().join("args.log")).unwrap().contains("--conversation conv-9"));
        }
    }

    #[tokio::test]
    async fn a_failed_first_turn_keeps_the_guide_for_the_retry() {
        let root = tempfile::tempdir().unwrap();
        let binary = fake_agy(root.path(), "echo 'authentication required' >&2\nexit 1");
        let mut config = config(&binary, root.path());
        config.native_tool_bridge = Some(NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: Some("GUIDE".into()),
            tools: vec![],
            restrictions: Default::default(),
        });
        let SpawnedSession { session, mut events } = AntigravityDriver::default().spawn(config).await.unwrap();
        session.send_message("m", &UserMessage::text("go")).await.unwrap();
        let ended = next_turn_end(&mut events).await;
        assert!(
            matches!(ended.last(), Some(DriverEvent::TurnFailed { error, .. }) if error.contains("Settings → Agents → Antigravity")),
            "{ended:?}"
        );
        session.send_message("m2", &UserMessage::text("again")).await.unwrap();
        next_turn_end(&mut events).await;
        let stdin = std::fs::read_to_string(root.path().join("stdin.log")).unwrap();
        assert_eq!(stdin.matches("GUIDE").count(), 2, "{stdin}");
    }

    /// `agy` on SIGINT writes its own interrupted result and takes its tool
    /// children down; here the sleep is a child in the same process group.
    #[tokio::test]
    async fn interrupt_sends_sigint_and_ends_the_turn_as_interrupted() {
        let root = tempfile::tempdir().unwrap();
        let script = format!(
            "trap 'printf \"%s\\n\" \"{{\\\"event\\\":\\\"result\\\",\\\"result\\\":{{\\\"status\\\":\\\"ERROR\\\",\\\"error\\\":\\\"interrupted\\\"}}}}\"; kill $child; exit 1' INT\nsleep 30 &\nchild=$!\necho $child > \"{root}/child\"\nprintf '%s\\n' '{{\"event\":\"init\",\"conversation_id\":\"c\",\"init\":{{}}}}'\nwait $child; wait $child",
            root = root.path().display()
        );
        let binary = fake_agy(root.path(), &script);
        let SpawnedSession { session, mut events } = AntigravityDriver::default().spawn(config(&binary, root.path())).await.unwrap();
        session.send_message("m", &UserMessage::text("sleep")).await.unwrap();
        let child_file = root.path().join("child");
        tokio::time::timeout(Duration::from_secs(10), async {
            while std::fs::read_to_string(&child_file).map_or(true, |text| text.trim().is_empty()) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let child: u32 = std::fs::read_to_string(&child_file).unwrap().trim().parse().unwrap();
        session.interrupt().await.unwrap();
        let ended = next_turn_end(&mut events).await;
        assert!(matches!(ended.last(), Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. })), "{ended:?}");
        assert!(!pid_alive(child).await, "the tool's child died with the tree");
    }

    /// A process that ignores SIGINT is taken down by the SIGTERM and SIGKILL steps.
    #[tokio::test]
    async fn a_process_that_ignores_sigint_is_escalated_to_a_stop() {
        let root = tempfile::tempdir().unwrap();
        let binary = fake_agy(root.path(), "trap '' INT\nsleep 30 &\necho $! > \"$(dirname \"$0\")/child\"\nwait");
        let SpawnedSession { session, mut events } = AntigravityDriver::default().spawn(config(&binary, root.path())).await.unwrap();
        session.send_message("m", &UserMessage::text("stuck")).await.unwrap();
        let child_file = root.path().join("child");
        tokio::time::timeout(Duration::from_secs(10), async {
            while std::fs::read_to_string(&child_file).map_or(true, |text| text.trim().is_empty()) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let child: u32 = std::fs::read_to_string(&child_file).unwrap().trim().parse().unwrap();
        session.interrupt().await.unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(20), next_turn_end(&mut events)).await.expect("escalation ended the turn");
        assert!(matches!(ended.last(), Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Interrupted, .. })), "{ended:?}");
        assert!(!pid_alive(child).await);
    }

    #[tokio::test]
    async fn a_second_message_during_a_turn_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let binary = fake_agy(root.path(), "sleep 30");
        let SpawnedSession { session, events: _events } = AntigravityDriver::default().spawn(config(&binary, root.path())).await.unwrap();
        session.send_message("m", &UserMessage::text("one")).await.unwrap();
        let Err(error) = session.send_message("m2", &UserMessage::text("two")).await else { panic!("a turn is running") };
        assert!(error.to_string().contains("still working"), "{error}");
        session.close().await.unwrap();
    }

    #[tokio::test]
    async fn probe_lists_models_and_checks_the_version() {
        let root = tempfile::tempdir().unwrap();
        let binary = fake_agy(root.path(), "true");
        let driver = AntigravityDriver::with_catalog_file(root.path().join("models.json"));
        let status = driver.probe(Some(&binary)).await;
        assert!(status.available, "{:?}", status.unavailable_reason);
        assert_eq!(status.version.as_deref(), Some("1.4.12"));
        assert_eq!(status.supported_permission_modes, vec![PermissionMode::FullAccess]);
        assert!(!status.supports_fork && status.supports_model_switch && status.supports_effort_switch);
        assert_eq!(status.supported_efforts, ["low", "medium", "high", "xhigh", "max"]);
        assert_eq!(status.models.len(), 2);
        assert!(status.models[0].is_default);
        // A restarted daemon lists the saved catalog when `agy models` fails.
        let broken = root.path().join("agy");
        std::fs::write(&broken, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.4.12; exit 0; fi\nexit 1\n").unwrap();
        let restarted = AntigravityDriver::with_catalog_file(root.path().join("models.json"));
        assert_eq!(restarted.probe(Some(&broken)).await.models.len(), 2);
        // Too old is unavailable with the fix named.
        std::fs::write(&broken, "#!/bin/sh\necho 1.4.10\n").unwrap();
        let old = AntigravityDriver::default().probe(Some(&broken)).await;
        assert!(!old.available && old.unavailable_reason.unwrap().contains("agy update"));
        let missing = AntigravityDriver::default().probe(Some(&root.path().join("nope"))).await;
        assert!(!missing.available);
        assert!(missing.unavailable_reason.unwrap().contains(&install_hint()));
    }

    #[tokio::test]
    async fn each_account_lists_its_own_models() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("agy");
        koko_protocol::process::write_executable(
            &binary,
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.4.12; exit 0; fi\necho 'Fetching available models...'\n\
             if [ -e \"$HOME/fewer\" ]; then printf 'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\ngemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n'; \
             else printf 'gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\ngemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n'; fi\n",
        )
        .unwrap();
        let (machine, named) = (root.path().join("machine"), root.path().join("named"));
        std::fs::create_dir_all(&machine).unwrap();
        std::fs::create_dir_all(&named).unwrap();
        std::fs::write(named.join("fewer"), "").unwrap();
        let context = |env: (&str, &Path)| ProbeContext {
            binary: Some(binary.clone()),
            env: BTreeMap::from([(env.0.to_string(), env.1.display().to_string())]),
            ..Default::default()
        };
        let (own, account) = (context(("HOME", &machine)), context((account::HOME_ENV, &named)));
        let names = |status: ProviderStatus| status.models.into_iter().map(|model| model.display_name).collect::<Vec<_>>();
        let catalog = root.path().join("models.json");
        let driver = AntigravityDriver::with_catalog_file(catalog.clone());
        // Read one after the other, within the cache's lifetime, neither list leaks into the other.
        assert_eq!(names(driver.probe_with_context(&own).await), ["Gemini 4 Neon", "Gemini 4 Hydrogen"]);
        assert_eq!(names(driver.probe_with_context(&account).await), ["Gemini 4 Hydrogen"]);
        assert_eq!(names(driver.probe_with_context(&own).await), ["Gemini 4 Neon", "Gemini 4 Hydrogen"]);
        // Only the machine's own login is saved for a restart.
        let saved: Vec<ProviderModel> = serde_json::from_slice(&std::fs::read(&catalog).unwrap()).unwrap();
        assert_eq!(saved.len(), 2);
        // A failing read keeps that account's own last list.
        koko_protocol::process::write_executable(&binary, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.4.12; exit 0; fi\nexit 1\n")
            .unwrap();
        assert_eq!(names(driver.probe_fresh_with_context(&account).await), ["Gemini 4 Hydrogen"]);
        assert_eq!(names(driver.probe_fresh_with_context(&own).await), ["Gemini 4 Neon", "Gemini 4 Hydrogen"]);
    }

    /// An empty Antigravity model list says why, and the provider stays available for its configured model.
    #[tokio::test]
    async fn an_empty_antigravity_model_list_says_why() {
        async fn listing(models_script: &str, timeout: Duration) -> (Vec<ProviderModel>, Option<String>) {
            let root = tempfile::tempdir().unwrap();
            let binary = root.path().join("agy");
            koko_protocol::process::write_executable(&binary, format!("#!/bin/sh\n{models_script}\n")).unwrap();
            AntigravityDriver::default().models_with_timeout(&binary, &ProbeContext::default(), true, timeout).await
        }

        // Nonzero exit: a reason with the exit code, and agy's own output stays out.
        let (models, reason) = listing("echo 'boom at /home/me/.agy' >&2; exit 3", Duration::from_secs(5)).await;
        assert!(models.is_empty());
        let reason = reason.expect("the failed listing is reported");
        assert!(reason.contains("could not be listed (exit code 3)") && reason.contains("signed in"), "{reason}");
        assert!(!reason.contains("/home/me"), "{reason}");

        // Timeout: the reason names the timeout.
        let (models, reason) = listing("sleep 5", Duration::from_millis(50)).await;
        assert!(models.is_empty());
        assert!(reason.expect("the timeout is reported").contains("timed out"));

        // Empty success: still a reason, not a silent empty list.
        let (models, reason) = listing("echo 'Fetching available models...'", Duration::from_secs(5)).await;
        assert!(models.is_empty());
        assert!(reason.expect("the empty list is reported").contains("listed no models"));

        // Signed out: the reason names sign-in as the thing to try.
        let (models, reason) = listing("echo 'Please sign in to continue' >&2; exit 1", Duration::from_secs(5)).await;
        assert!(models.is_empty());
        let reason = reason.expect("the signed-out listing is reported");
        assert!(reason.contains("isn't signed in") && reason.contains("Sign in from Settings"), "{reason}");

        // Normal success: models and no reason. A later failure keeps that list, still with no reason.
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("agy");
        koko_protocol::process::write_executable(
            &binary,
            "#!/bin/sh\nprintf 'Fetching available models...\\ngemini-3.8-flash-low\\tGemini 3.8 Flash (Low)\\n'\n",
        )
        .unwrap();
        let driver = AntigravityDriver::default();
        let (models, reason) = driver.models_with_timeout(&binary, &ProbeContext::default(), true, Duration::from_secs(5)).await;
        assert_eq!(models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(), ["gemini-3.8-flash-low"]);
        assert_eq!(reason, None);
        koko_protocol::process::write_executable(&binary, "#!/bin/sh\nexit 1\n").unwrap();
        let (models, reason) = driver.models_with_timeout(&binary, &ProbeContext::default(), true, Duration::from_secs(5)).await;
        assert_eq!(models.len(), 1);
        assert_eq!(reason, None);

        // The probe carries the reason while keeping the provider available.
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("agy");
        koko_protocol::process::write_executable(&binary, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.4.12; exit 0; fi\nexit 1\n")
            .unwrap();
        let status = AntigravityDriver::default().probe(Some(&binary)).await;
        assert!(status.available && status.models.is_empty());
        assert!(status.unavailable_reason.expect("the probe reports the empty list").contains("could not be listed"));
    }

    #[tokio::test]
    async fn one_shot_answers_from_the_result_in_plan_mode() {
        let root = tempfile::tempdir().unwrap();
        let reply = REPLY.replace("\"hi\"", "\"A short title\"");
        let binary = fake_agy(root.path(), &reply);
        let answer = AntigravityDriver::default().one_shot(root.path(), "title please", Some(&binary), &BTreeMap::new()).await.unwrap();
        assert_eq!(answer, "A short title");
        let args = std::fs::read_to_string(root.path().join("args.log")).unwrap();
        assert!(args.contains("--mode plan") && !args.contains("--dangerously-skip-permissions"), "{args}");
    }

    #[tokio::test]
    async fn one_shot_cleans_up_its_temporary_conversation_and_leaves_others_alone() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let agy_dir = home.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(agy_dir.join("conversations")).unwrap();
        std::fs::create_dir_all(agy_dir.join("annotations")).unwrap();
        std::fs::create_dir_all(agy_dir.join("presence")).unwrap();
        // Seed an existing real conversation that must survive one-shot cleanup.
        let keep_logs = agy_dir.join("brain/keep-conv/.system_generated/logs");
        std::fs::create_dir_all(&keep_logs).unwrap();
        std::fs::write(keep_logs.join("transcript.jsonl"), "{\"step_index\":0,\"type\":\"USER_INPUT\",\"content\":\"keep\"}\n").unwrap();
        std::fs::write(agy_dir.join("conversations/keep-conv.db"), "keep").unwrap();
        let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, parent_conversation_id TEXT);
             INSERT INTO conversation_summaries VALUES ('keep-conv', 'Keep me', '', 1790000000, '[\"file:///work\"]', NULL);",
        )
        .unwrap();
        drop(db);

        // Fake `agy` writes all the artifacts a real `-p=` run creates for `conv-temp`,
        // including a summary row whose workspace is `pwd -P`.
        let script = format!(
            r#"mkdir -p "{agy}/brain/conv-temp/.system_generated/logs"
printf '{{"step_index":0,"type":"USER_INPUT","content":"title"}}\n' > "{agy}/brain/conv-temp/.system_generated/logs/transcript.jsonl"
printf 'x' > "{agy}/conversations/conv-temp.db"
printf 'x' > "{agy}/conversations/conv-temp.db-wal"
printf 'x' > "{agy}/annotations/conv-temp.pbtxt"
printf 'x' > "{agy}/presence/conv-temp.lock"
ws=$(pwd -P)
python3 -c 'import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, NULL)", ("conv-temp", "Title", "", 1790000100, json.dumps(["file://" + sys.argv[2]])))
conn.commit()
conn.close()' "{agy}/conversation_summaries.db" "$ws"
printf '%s\n\n' '{{"event":"init","conversation_id":"conv-temp","init":{{"model":"gemini-3.8-flash-low"}}}}'
printf '%s\n\n' '{{"event":"result","result":{{"conversation_id":"conv-temp","status":"SUCCESS","response":"Short title"}}}}'"#,
            agy = agy_dir.display()
        );
        let binary = fake_agy(root.path(), &script);

        let env = BTreeMap::from([("HOME".to_string(), home.display().to_string())]);
        let answer = AntigravityDriver::default().one_shot(root.path(), "title please", Some(&binary), &env).await.unwrap();
        assert_eq!(answer, "Short title");
        assert!(!agy_dir.join("conversations/conv-temp.db").exists());
        assert!(!agy_dir.join("conversations/conv-temp.db-wal").exists());
        assert!(!agy_dir.join("brain/conv-temp").exists());
        assert!(!agy_dir.join("annotations/conv-temp.pbtxt").exists());
        assert!(!agy_dir.join("presence/conv-temp.lock").exists());
        // The real conversation stays intact and is the only one listed in SQLite and the session scanner.
        let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
        let rows: Vec<String> = db
            .prepare("SELECT conversation_id FROM conversation_summaries ORDER BY conversation_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect();
        assert_eq!(rows, ["keep-conv"]);
        drop(db);
        assert!(agy_dir.join("conversations/keep-conv.db").exists());
        assert!(keep_logs.join("transcript.jsonl").exists());
        let listed = crate::sessions::list(ProviderKind::Antigravity, &ProbeContext { env, ..Default::default() }, None, "").await.unwrap();
        let ids: Vec<&str> = listed.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["keep-conv"]);
    }

    #[tokio::test]
    async fn one_shot_cleans_up_summary_row_with_no_workspace() {
        for (conv_id, workspace_sql) in [("conv-null-ws", "NULL"), ("conv-empty-ws", "'[]'")] {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().join("home");
            let agy_dir = home.join(".gemini/antigravity-cli");
            std::fs::create_dir_all(agy_dir.join("conversations")).unwrap();
            let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
            db.execute_batch(
                "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time INTEGER, workspace_uris TEXT, parent_conversation_id TEXT);",
            )
            .unwrap();
            drop(db);

            let script = format!(
                r#"mkdir -p "{agy}/brain/{id}/.system_generated/logs"
printf '{{"step_index":0,"type":"USER_INPUT","content":"title"}}\n' > "{agy}/brain/{id}/.system_generated/logs/transcript.jsonl"
printf 'x' > "{agy}/conversations/{id}.db"
python3 -c 'import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute(f"INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, {ws}, NULL)", (sys.argv[2], "Title", "", 1790000100))
conn.commit()
conn.close()' "{agy}/conversation_summaries.db" "{id}"
printf '%s\n\n' '{{"event":"init","conversation_id":"{id}","init":{{"model":"gemini-3.8-flash-low"}}}}'
printf '%s\n\n' '{{"event":"result","result":{{"conversation_id":"{id}","status":"SUCCESS","response":"Done"}}}}'"#,
                agy = agy_dir.display(),
                id = conv_id,
                ws = workspace_sql,
            );
            let binary = fake_agy(root.path(), &script);
            let env = BTreeMap::from([("HOME".to_string(), home.display().to_string())]);
            let answer = AntigravityDriver::default().one_shot(root.path(), "title", Some(&binary), &env).await.unwrap();
            assert_eq!(answer, "Done");
            assert!(!agy_dir.join(format!("conversations/{conv_id}.db")).exists(), "{conv_id} db leaked");
            assert!(!agy_dir.join("brain").join(conv_id).exists(), "{conv_id} brain leaked");
            let db = rusqlite::Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
            let count: i64 = db
                .query_row("SELECT COUNT(*) FROM conversation_summaries WHERE conversation_id = ?1", [conv_id], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0, "{conv_id} summary row leaked");
        }
    }

    #[tokio::test]
    async fn a_poisoned_thinking_signature_drops_the_conversation_id_for_the_next_turn() {
        let root = tempfile::tempdir().unwrap();
        let flag = root.path().join("failed-once");
        let script = format!(
            r#"if [ ! -e "{flag}" ]; then
  touch "{flag}"
  printf '%s\n\n' '{{"event":"init","conversation_id":"conv-poisoned","init":{{"model":"claude-sonnet-4-6"}}}}'
  printf '%s\n\n' '{{"event":"result","result":{{"conversation_id":"conv-poisoned","status":"ERROR","response":"","error":"Error 400, Message: {{\"type\":\"error\",\"error\":{{\"message\":\"messages.1.content.0.thinking.signature: Field required\"}}}}, Status: INVALID_ARGUMENT","finished_reason":"error"}}}}'
  exit 1
fi
printf '%s\n\n' '{{"event":"init","conversation_id":"conv-fresh","init":{{"model":"claude-sonnet-4-6"}}}}'
printf '%s\n\n' '{{"event":"result","result":{{"conversation_id":"conv-fresh","status":"SUCCESS","response":"recovered"}}}}'"#,
            flag = flag.display()
        );
        let binary = fake_agy(root.path(), &script);
        let mut cfg = config(&binary, root.path());
        cfg.resume_session_id = Some("conv-poisoned".into());
        let SpawnedSession { session, mut events } = AntigravityDriver::default().spawn(cfg).await.unwrap();
        session.send_message("m1", &UserMessage::text("first")).await.unwrap();
        let failed = next_turn_end(&mut events).await;
        assert!(matches!(failed.last(), Some(DriverEvent::TurnFailed { .. })), "{failed:?}");
        session.send_message("m2", &UserMessage::text("retry")).await.unwrap();
        let recovered = next_turn_end(&mut events).await;
        assert!(matches!(recovered.last(), Some(DriverEvent::TurnCompleted { stop_reason: StopReason::Completed, .. })), "{recovered:?}");
        let args = std::fs::read_to_string(root.path().join("args.log")).unwrap();
        let lines: Vec<&str> = args.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("--conversation conv-poisoned"), "{}", lines[0]);
        assert!(!lines[1].contains("--conversation"), "poisoned conversation must be dropped: {}", lines[1]);
    }

    async fn pid_alive(pid: u32) -> bool {
        for _ in 0..100 {
            let output = tokio::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().await.unwrap();
            let state = String::from_utf8_lossy(&output.stdout);
            if state.trim().is_empty() || state.trim_start().starts_with('Z') {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        true
    }
}

/// `agy -p "/usage" --output-format json` answer (trimmed to the parts Koko reads).
fn agy_usage_json() -> serde_json::Value {
    json!({"conversation_id": "", "status": "SUCCESS", "num_turns": 0, "command": {"name": "usage", "data": {"groups": [
        {"name": "Gemini Models", "description": "Models within this group: Gemini 4 Neon", "buckets": [
            {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9127, "reset_time": "2026-11-26T14:43:26Z"},
            {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.7545, "reset_time": "2026-11-19T19:43:26Z"}]},
        {"name": "Claude and GPT models", "buckets": [
            {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-26T16:10:27Z"},
            {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1, "reset_time": "2026-11-19T21:10:27Z"}]},
        {"name": "Gemini 4 Argon", "buckets": [
            {"id": "gemini-argon-wtu-weekly", "name": "Gemini 4 Argon Weekly Limit", "window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-26T16:10:27Z"}]}]}}})
}

#[test]
fn agy_usage_json_parses_into_the_same_rows() {
    let from_agy = to_limits(&parse_agy_usage(&agy_usage_json()));
    let names: Vec<_> = from_agy.iter().map(|limit| limit.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "Gemini Models · 5-hour",
            "Gemini Models · Weekly",
            "Gemini 4 Argon · Weekly",
            "Claude and GPT models · 5-hour",
            "Claude and GPT models · Weekly"
        ]
    );
    assert_eq!(from_agy[0].used_percent, 24.6);
    assert_eq!(from_agy[0].resets_at, Some(1_795_117_406));
    assert_eq!(from_agy[1].used_percent, 8.7);
    assert!(from_agy[2..].iter().all(|limit| limit.used_percent == 0.0 && limit.resets_at.is_none()));
    assert!(parse_agy_usage(&json!({"response": "no command data"})).is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn agy_usage_runs_once_without_a_turn_and_is_reused() {
    use super::usage::read_agy_usage;
    let dir = tempfile::tempdir().unwrap();
    let binary = dir.path().join("agy");
    let calls = dir.path().join("calls");
    let answer = dir.path().join("answer.json");
    std::fs::write(&answer, agy_usage_json().to_string()).unwrap();
    koko_protocol::process::write_executable(
        &binary,
        format!("#!/bin/sh\necho \"$*\" >> '{}'\n[ \"$*\" = 'usage --json' ] || exit 3\ncat '{}'\n", calls.display(), answer.display()),
    )
    .unwrap();
    let env = std::collections::BTreeMap::new();
    let first = read_agy_usage(Some(&binary), &env, dir.path(), None).await;
    assert_eq!(first.len(), 5);
    let second = read_agy_usage(Some(&binary), &env, dir.path(), None).await;
    assert_eq!(second.len(), 5);
    let log = std::fs::read_to_string(&calls).unwrap();
    assert_eq!(log.lines().collect::<Vec<_>>(), ["usage --json"], "one call, then the cached answer");
}

#[cfg(unix)]
#[tokio::test]
async fn a_failing_agy_usage_reads_as_nothing() {
    use super::usage::read_agy_usage;
    let dir = tempfile::tempdir().unwrap();
    let binary = dir.path().join("agy");
    koko_protocol::process::write_executable(&binary, "#!/bin/sh\necho 'not json'\nexit 1\n").unwrap();
    assert!(read_agy_usage(Some(&binary), &std::collections::BTreeMap::new(), dir.path(), None).await.is_empty());
}

/// What a signed-out `agy 1.5.13 -p /usage --output-format json` writes (sign-in URL cut short).
const AGY_SIGNED_OUT_STDERR: &str = "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?access_type=offline&state=x\n\nWaiting for authentication (timeout 60s)...\nOr, paste the authorization code here and press Enter:\n";
const AGY_SIGNED_OUT_STDOUT: &str = r#"{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}"#;

#[test]
fn a_signed_out_agy_is_told_from_its_output() {
    use super::usage::agy_signed_out;
    // The sign-in prompt arrives at once; the JSON error only after agy's own minute.
    assert!(agy_signed_out(b"", AGY_SIGNED_OUT_STDERR.as_bytes()));
    assert!(agy_signed_out(AGY_SIGNED_OUT_STDOUT.as_bytes(), b""));
    assert!(!agy_signed_out(agy_usage_json().to_string().as_bytes(), b""));
    assert!(!agy_signed_out(b"", b"dial tcp: lookup failed"));
    // `agy usage` (1.5.25) answers a signed-out account with a line and exits.
    assert!(agy_signed_out(b"", b"Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n"));
}

#[test]
fn an_unused_third_party_bucket_has_no_reset_not_a_date_in_1970() {
    // Recorded from `agy usage --json` 1.5.25: the Claude and GPT buckets answer the Unix epoch.
    let used = json!({"command": {"data": {"groups": [{"name": "Claude and GPT models", "buckets": [
        {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"},
        {"id": "3p-5h", "window": "5h", "remaining_fraction": 0.4, "reset_time": "1970-01-01T00:00:00Z"}]}]}}});
    let limits = to_limits(&parse_agy_usage(&used));
    assert_eq!(limits.iter().map(|limit| limit.used_percent).collect::<Vec<_>>(), [60.0, 0.0]);
    assert!(limits.iter().all(|limit| limit.resets_at.is_none()), "{limits:?}");
    // A group with a single window (a named account's Gemini weekly) still reads.
    let weekly_only = json!({"command": {"data": {"groups": [{"name": "Gemini Models", "buckets": [
        {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.5, "reset_time": "2026-12-13T05:59:06Z"}]}]}}});
    assert_eq!(to_limits(&parse_agy_usage(&weekly_only)).len(), 1);
}

/// A home with `agy`'s token file, expiring `hours` from now (negative: already expired).
#[cfg(all(unix, not(target_os = "macos")))]
fn home_with_token(hours: i64) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&dir).unwrap();
    let expiry = (chrono::Utc::now() + chrono::Duration::hours(hours)).to_rfc3339();
    std::fs::write(dir.join("oauth_creds.json"), json!({"access_token": "ya29.test", "expiry": expiry}).to_string()).unwrap();
    home
}

/// A fake `agy` that logs each call (`$HOME` and arguments). `agy usage --json` waits a moment, then answers
/// from `$HOME/answer.json`; with `$HOME/signed-out` it says to sign in, and with `$HOME/old` it doesn't know
/// the command, as before 1.5.25. `-p /usage ...` answers the same way, except that a signed-out one tries to
/// open a browser and waits, as the real one does.
#[cfg(unix)]
fn fake_agy(dir: &std::path::Path, calls: &std::path::Path) -> std::path::PathBuf {
    let binary = dir.join("agy");
    koko_protocol::process::write_executable(
        &binary,
        format!(
            "#!/bin/sh\necho \"$HOME $*\" >> '{calls}'\n\
             if [ \"$*\" = 'usage --json' ]; then\n\
               if [ -e \"$HOME/old\" ]; then echo 'Error: unexpected argument \"usage\"' >&2; exit 2; fi\n\
               if [ -e \"$HOME/signed-out\" ]; then echo 'Error: Please sign in to view account usage.' >&2; exit 1; fi\n\
               sleep 0.3; cat \"$HOME/answer.json\"; exit 0\n\
             fi\n\
             if [ \"$*\" = 'models' ]; then echo 'Fetching available models...'; \
             if [ -e \"$HOME/signed-out\" ]; then echo 'Error: Please sign in to view available models.'; \
             else printf 'gemini-4-neon-high\\tGemini 4 Neon\\n'; fi; exit 0; fi\n\
             [ \"$*\" = '-p /usage --output-format json' ] || exit 3\n\
             if [ -e \"$HOME/signed-out\" ]; then\n\
               xdg-open 'https://accounts.google.com/o/oauth2/auth' || open 'https://accounts.google.com/o/oauth2/auth'\n\
               printf '%s' '{signed_out}' >&2; exec sleep 30\n\
             fi\n\
             cat \"$HOME/answer.json\"\n",
            calls = calls.display(),
            signed_out = AGY_SIGNED_OUT_STDERR.replace('\'', "")
        ),
    )
    .unwrap();
    binary
}

#[cfg(unix)]
fn account_home(answer: Option<&serde_json::Value>) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    if let Some(answer) = answer {
        std::fs::write(home.path().join("answer.json"), answer.to_string()).unwrap();
    }
    home
}

#[cfg(unix)]
fn env_for(home: &std::path::Path) -> std::collections::BTreeMap<String, String> {
    std::collections::BTreeMap::from([("HOME".to_string(), home.display().to_string())])
}

/// The calls the fake `agy` logged, as `<arguments>` lines.
#[cfg(unix)]
fn logged_calls(calls: &std::path::Path) -> Vec<String> {
    let log = std::fs::read_to_string(calls).unwrap_or_default();
    log.lines().map(|line| line.split_once(' ').map_or(String::new(), |(_, args)| args.to_string())).collect()
}

/// How many times `agy usage --json` or `agy -p /usage` ran.
#[cfg(all(unix, not(target_os = "macos")))]
fn call_count(calls: &std::path::Path) -> usize {
    std::fs::read_to_string(calls)
        .map(|log| log.lines().filter(|line| line.contains("/usage") || line.contains("usage --json")).count())
        .unwrap_or(0)
}

/// How many times `agy models` ran.
#[cfg(all(unix, not(target_os = "macos")))]
fn models_count(calls: &std::path::Path) -> usize {
    std::fs::read_to_string(calls).map(|log| log.lines().filter(|line| line.ends_with(" models")).count()).unwrap_or(0)
}

#[cfg(unix)]
#[tokio::test]
async fn limits_come_from_agy_usage_and_reads_that_arrive_together_share_one_process() {
    use super::usage::read_account_usage;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = account_home(Some(&agy_usage_json()));
    let env = env_for(home.path());
    let (a, b, c) = tokio::join!(
        read_account_usage(home.path(), Some(&binary), &env, false),
        read_account_usage(home.path(), Some(&binary), &env, false),
        read_account_usage(home.path(), Some(&binary), &env, false)
    );
    assert_eq!(a.unwrap().len(), 5);
    assert!(b.is_ok() && c.is_ok());
    // A repeat inside the minute is served from the account's cache too.
    assert!(read_account_usage(home.path(), Some(&binary), &env, false).await.is_ok());
    assert_eq!(logged_calls(&calls), ["usage --json"]);
}

#[cfg(unix)]
#[tokio::test]
async fn an_agy_older_than_the_usage_command_is_read_through_the_prompt_command() {
    use super::usage::read_account_usage;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = account_home(Some(&agy_usage_json()));
    std::fs::write(home.path().join("old"), "").unwrap();
    let limits = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(logged_calls(&calls), ["usage --json", "models", "-p /usage --output-format json"]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_signed_out_agy_is_not_asked_again_right_away_and_opens_no_browser() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;
    crate::no_browser::set_test_root();
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let browser = tools.path().join("browser");
    std::fs::create_dir_all(&browser).unwrap();
    let opened = tools.path().join("opened");
    for name in ["open", "xdg-open"] {
        koko_protocol::process::write_executable(&browser.join(name), format!("#!/bin/sh\necho \"$*\" >> '{}'\n", opened.display()))
            .unwrap();
    }
    let binary = fake_agy(tools.path(), &calls);
    let home = account_home(Some(&agy_usage_json()));
    std::fs::write(home.path().join("signed-out"), "").unwrap();
    let first = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::SignedOut);
    assert_eq!(logged_calls(&calls), ["usage --json"]);
    let again = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap_err();
    assert_eq!(again.reason, LimitsStale::SignedOut);
    assert_eq!(logged_calls(&calls), ["usage --json"], "remembered: not asked again right away");

    // An older `agy` opens a browser sign-in from `/usage`: `agy models` stops it first and opens no browser.
    let old = account_home(Some(&agy_usage_json()));
    std::fs::write(old.path().join("old"), "").unwrap();
    std::fs::write(old.path().join("signed-out"), "").unwrap();
    let mut env = env_for(old.path());
    env.insert("PATH".into(), format!("{}:/usr/bin:/bin", browser.display()));
    let first = read_account_usage(old.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::SignedOut);
    assert!(!opened.exists(), "no browser opened: {:?}", std::fs::read_to_string(&opened).ok());
    let calls_before = logged_calls(&calls).len();
    let again = read_account_usage(old.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(again.reason, LimitsStale::SignedOut);
    assert_eq!(logged_calls(&calls).len(), calls_before, "asked once");
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn an_expired_token_reads_the_limits_from_agy_instead_of_going_stale() {
    use super::usage::read_account_usage;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = home_with_token(-1);
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let limits = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(limits[0].name, "Gemini Models · 5-hour");
    assert_eq!(call_count(&calls), 1);
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn a_token_koko_cannot_find_reads_the_limits_from_agy_too() {
    use super::usage::read_account_usage;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    // The login lives in a keyring Koko doesn't read: no token file at all.
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let limits = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(call_count(&calls), 1);
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn accounts_keep_their_own_agy_answers_and_pauses() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let (first, second) = (home_with_token(-1), home_with_token(-1));
    let mut one = agy_usage_json();
    one.pointer_mut("/command/data/groups/0/buckets/1/remaining_fraction").unwrap().clone_from(&json!(0.5));
    std::fs::write(first.path().join("answer.json"), one.to_string()).unwrap();
    std::fs::write(second.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let a = read_account_usage(first.path(), Some(&binary), &env_for(first.path()), false).await.unwrap();
    let b = read_account_usage(second.path(), Some(&binary), &env_for(second.path()), false).await.unwrap();
    assert_ne!(a[0].used_percent, b[0].used_percent, "one account's cached answer must not serve the other");
    assert_eq!(call_count(&calls), 2);
    // A repeat inside a minute is served from the account's own cache.
    read_account_usage(first.path(), Some(&binary), &env_for(first.path()), false).await.unwrap();
    assert_eq!(call_count(&calls), 2);
    // One account failing must not pause the other: a third account with no answer file fails,
    // and the first two still read.
    let third = tempfile::tempdir().unwrap();
    let failed = read_account_usage(third.path(), Some(&binary), &env_for(third.path()), false).await.unwrap_err();
    assert_eq!(failed.reason, LimitsStale::Unavailable);
    let paused = read_account_usage(third.path(), Some(&binary), &env_for(third.path()), false).await.unwrap_err();
    assert_eq!(paused.reason, LimitsStale::Throttled);
    std::fs::remove_file(second.path().join("answer.json")).unwrap();
    assert!(
        read_account_usage(second.path(), Some(&binary), &env_for(second.path()), false).await.is_ok(),
        "cached, and not paused by the third account"
    );
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn a_signed_out_agy_is_asked_once_and_remembered_until_a_login_appears() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("old"), "").unwrap();
    std::fs::write(home.path().join("signed-out"), "").unwrap();
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let first = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::SignedOut);
    // A signed-out `/usage` opens a browser sign-in: `agy models` said so first, so `/usage` never ran.
    assert_eq!(models_count(&calls), 1);
    assert_eq!(logged_calls(&calls).iter().filter(|l| l.contains("/usage")).count(), 0);
    let again = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap_err();
    assert_eq!(again.reason, LimitsStale::SignedOut);
    assert_eq!(models_count(&calls), 1, "remembered: not asked again right away");
    // Signing in leaves a token file (expired here, so `agy` is asked once more): the pause lifts.
    std::fs::remove_file(home.path().join("signed-out")).unwrap();
    let dir = home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("oauth_creds.json"), json!({"access_token": "ya29.test", "expiry": "2020-01-01T00:00:00Z"}).to_string())
        .unwrap();
    let limits = read_account_usage(home.path(), Some(&binary), &env_for(home.path()), false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(logged_calls(&calls).iter().filter(|l| l.contains("/usage")).count(), 1);
}

#[test]
fn a_signed_out_agy_models_is_told_from_its_output() {
    use super::usage::models_signed_out;
    assert!(models_signed_out(
        b"Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n",
        b""
    ));
    assert!(!models_signed_out(b"Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon\n", b""));
    assert!(!models_signed_out(b"", b"dial tcp: lookup failed"));
}

/// `agy` keeps a login that `agy models` accepts, but an older `agy`'s `/usage` in the
/// background can't renew it and opens Google's sign-in page each time.
#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn a_usage_that_asks_to_sign_in_opens_no_browser_and_is_not_repeated_for_the_same_login() {
    use super::usage::{read_account_usage, read_agy_usage};
    use koko_protocol::methods::LimitsStale;
    crate::no_browser::set_test_root();
    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    // The person's real browser, found through PATH the way Go's browser helpers find it.
    let browser = tools.path().join("browser");
    std::fs::create_dir_all(&browser).unwrap();
    let opened = tools.path().join("opened");
    for name in ["open", "xdg-open"] {
        koko_protocol::process::write_executable(&browser.join(name), format!("#!/bin/sh\necho \"$*\" >> '{}'\n", opened.display()))
            .unwrap();
    }
    let binary = tools.path().join("agy");
    koko_protocol::process::write_executable(
        &binary,
        format!(
            "#!/bin/sh\necho \"$HOME $*\" >> '{}'\n\
             if [ \"$*\" = 'usage --json' ]; then echo 'Error: unexpected argument \"usage\"' >&2; exit 2; fi\n\
             if [ \"$*\" = 'models' ]; then echo 'Fetching available models...'; printf 'gemini-4-neon-high\\tGemini 4 Neon\\n'; exit 0; fi\n\
             [ \"$*\" = '-p /usage --output-format json' ] || exit 3\n\
             xdg-open 'https://accounts.google.com/o/oauth2/auth' || open 'https://accounts.google.com/o/oauth2/auth'\n\
             printf '%s' '{}' >&2; exec sleep 30\n",
            calls.display(),
            AGY_SIGNED_OUT_STDERR.replace('\'', "")
        ),
    )
    .unwrap();
    let home = home_with_token(-1);
    let mut env = env_for(home.path());
    env.insert("PATH".into(), format!("{}:/usr/bin:/bin", browser.display()));

    let first = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::Throttled, "`agy models` is signed in, so this is not a sign-out: {first:?}");
    assert!(first.retry_at.is_some(), "the caption says when the next check is");
    let usage_calls = || logged_calls(&calls).into_iter().filter(|line| line.contains("/usage")).count();
    assert_eq!(usage_calls(), 1);
    assert!(!opened.exists(), "no browser opened: {:?}", std::fs::read_to_string(&opened).ok());

    // The next reads don't start `/usage` again for the same login metadata.
    let again = read_account_usage(home.path(), Some(&binary), &env, true).await.unwrap_err();
    assert_eq!(again.reason, LimitsStale::Throttled);
    assert!(read_agy_usage(Some(&binary), &env, home.path(), None).await.is_empty());
    let mark = super::login::shared_login_mark(Some(home.path())).await;
    assert!(read_agy_usage(Some(&binary), &env, home.path(), Some(&mark)).await.is_empty());
    assert_eq!(usage_calls(), 1, "asked once for this login metadata");

    // `agy` stored a new login (signed in again, or renewed in a terminal): read at once.
    let dir = home.path().join(".gemini/antigravity-cli");
    std::fs::write(dir.join("oauth_creds.json"), json!({"access_token": "ya29.renewed", "expiry": "2020-01-01T00:00:00Z"}).to_string())
        .unwrap();
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let after = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(usage_calls(), 2, "the new login metadata gets `/usage` back: {after:?}");
    assert!(!opened.exists());
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn read_account_usage_never_opens_locked_credential_files_and_makes_no_http_calls() {
    use super::usage::read_account_usage;
    use std::os::unix::fs::PermissionsExt;

    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = tempfile::tempdir().unwrap();
    let agy_dir = home.path().join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&agy_dir).unwrap();
    for name in ["oauth_creds.json", "antigravity-oauth-token"] {
        let path = agy_dir.join(name);
        std::fs::write(&path, r#"{"access_token":"secret","id_token_email":"secret@example.com"}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    std::fs::write(home.path().join("answer.json"), agy_usage_json().to_string()).unwrap();

    let mut env = env_for(home.path());
    // Any direct HTTP call would fail against this closed proxy.
    env.insert("HTTP_PROXY".into(), "http://127.0.0.1:1".into());
    env.insert("HTTPS_PROXY".into(), "http://127.0.0.1:1".into());

    let limits = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(call_count(&calls), 1);

    for name in ["oauth_creds.json", "antigravity-oauth-token"] {
        let _ = std::fs::set_permissions(agy_dir.join(name), std::fs::Permissions::from_mode(0o600));
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn failing_or_rate_limited_agy_usage_pauses_subsequent_reads() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;

    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = tools.path().join("agy");
    koko_protocol::process::write_executable(
        &binary,
        format!(
            "#!/bin/sh\necho \"$HOME $*\" >> '{}'\n\
             if [ \"$*\" = 'models' ]; then echo 'Fetching available models...'; printf 'gemini-4-neon-high\\tGemini 4 Neon\\n'; exit 0; fi\n\
             echo 'Error 429: rate limit exceeded' >&2\nexit 1\n",
            calls.display(),
        ),
    )
    .unwrap();
    let home = tempfile::tempdir().unwrap();
    let env = env_for(home.path());

    let first = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::Unavailable);
    assert_eq!(call_count(&calls), 1);

    let second = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap_err();
    assert_eq!(second.reason, LimitsStale::Throttled);
    assert!(second.retry_at.is_some());
    assert_eq!(call_count(&calls), 1, "rate-limited/failed read is paused until retry");
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn a_forced_refresh_bypasses_the_failed_pause_and_fresh_cache_but_not_sign_out() {
    use super::usage::read_account_usage;
    use koko_protocol::methods::LimitsStale;

    let tools = tempfile::tempdir().unwrap();
    let calls = tools.path().join("calls");
    let binary = fake_agy(tools.path(), &calls);
    let home = account_home(Some(&agy_usage_json()));
    let env = env_for(home.path());

    // A successful read fills the 60 s cache: a normal repeat uses it, a forced read spawns `agy` again.
    let limits = read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap();
    assert_eq!(limits.len(), 5);
    read_account_usage(home.path(), Some(&binary), &env, false).await.unwrap();
    assert_eq!(call_count(&calls), 1);
    read_account_usage(home.path(), Some(&binary), &env, true).await.unwrap();
    assert_eq!(call_count(&calls), 2, "a forced read skips the answer cache");

    // A failed read pauses normal repeats; a forced read tries `agy` again at once.
    let failing = tempfile::tempdir().unwrap();
    let fail_env = env_for(failing.path());
    let failed = read_account_usage(failing.path(), Some(&binary), &fail_env, false).await.unwrap_err();
    assert_eq!(failed.reason, LimitsStale::Unavailable);
    let after_fail = call_count(&calls);
    let paused = read_account_usage(failing.path(), Some(&binary), &fail_env, false).await.unwrap_err();
    assert_eq!(paused.reason, LimitsStale::Throttled);
    assert_eq!(call_count(&calls), after_fail, "a normal read stays paused");
    let retried = read_account_usage(failing.path(), Some(&binary), &fail_env, true).await.unwrap_err();
    assert_eq!(retried.reason, LimitsStale::Unavailable, "a forced read attempts `agy` despite the failure pause");
    assert_eq!(call_count(&calls), after_fail + 1);

    // Forcing keeps a sign-out pause: a signed-out account must not be spawned again.
    let signed_out = tempfile::tempdir().unwrap();
    std::fs::write(signed_out.path().join("signed-out"), "").unwrap();
    std::fs::write(signed_out.path().join("answer.json"), agy_usage_json().to_string()).unwrap();
    let so_env = env_for(signed_out.path());
    let first = read_account_usage(signed_out.path(), Some(&binary), &so_env, false).await.unwrap_err();
    assert_eq!(first.reason, LimitsStale::SignedOut);
    let calls_so = call_count(&calls);
    let again = read_account_usage(signed_out.path(), Some(&binary), &so_env, true).await.unwrap_err();
    assert_eq!(again.reason, LimitsStale::SignedOut);
    assert_eq!(call_count(&calls), calls_so, "a forced read keeps the sign-out pause");
}

#[test]
fn unknown_stream_events_and_step_types_are_captured_not_dropped() {
    let mut mapper = TurnMapper::new(None);
    let events = feed(
        &mut mapper,
        r#"
{"event":"future_event_capture_test","api_key":"test-secret-value-123","note":"new"}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"DONE","step_type":"future_step_capture_test","note":"step"}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":2,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"c","step_index":3,"state":"DONE","step_type":"system_message"}}
"#,
    );
    assert!(events.is_empty(), "{events:?}");
    let entries = crate::diagnostics::unrecognized_snapshot();
    for native_type in ["future_event_capture_test", "step:future_step_capture_test"] {
        let entry = entries
            .iter()
            .find(|entry| entry.harness == "antigravity" && entry.native_type == native_type)
            .unwrap_or_else(|| panic!("{native_type} captured: {entries:?}"));
        assert!(entry.count >= 1, "{entry:?}");
        assert!(!entry.samples.is_empty(), "{entry:?}");
    }
    let event = entries.iter().find(|entry| entry.native_type == "future_event_capture_test").unwrap();
    let sample = event.samples[0].to_string();
    assert!(!sample.contains("test-secret-value"), "{sample}");
    assert!(sample.contains("new"), "{sample}");
    // Recognized bookkeeping steps are not captured.
    for native_type in ["step:user_input", "step:system_message"] {
        assert!(
            !entries.iter().any(|entry| entry.harness == "antigravity" && entry.native_type == native_type),
            "{native_type}: {entries:?}"
        );
    }
}

#[test]
fn missing_binary_hint_names_the_vendor_install_command_for_the_platform() {
    assert_eq!(install_hint_for(false), "Install Antigravity CLI with: curl -fsSL https://antigravity.google/cli/install.sh | bash");
    assert_eq!(install_hint_for(true), "Install Antigravity CLI in PowerShell with: irm https://antigravity.google/cli/install.ps1 | iex");
}
