//! A prompt that makes no real progress fails at the idle budget, even while the agent keeps
//! sending housekeeping updates, and the session stays usable for the next prompt.

use std::path::Path;
use std::time::{Duration, Instant};

use agent_client_protocol::schema::v1::{
    AvailableCommandsUpdate, ContentBlock, ContentChunk, CurrentModeUpdate, Plan, SessionUpdate, TextContent, UsageUpdate,
};
use koko_protocol::{PermissionMode, ProviderKind, UserMessage};
use tokio::process::Command;

use super::{AcpFlavor, Startup, idle_words, is_progress, turn};
use crate::{DriverError, DriverEvent, SessionConfig, SpawnedSession};

/// A plain ACP agent with no watchdog override of its own: the default budget applies.
struct Plain;

impl AcpFlavor for Plain {
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Acp;
    const REPLAY_IDLE: Option<Duration> = None;
    const LOAD_TIMEOUT: Option<Duration> = None;

    fn name(&self) -> &str {
        "Plain"
    }

    fn command(&self, bin: &Path, config: &SessionConfig) -> Command {
        let mut cmd = Command::new(bin);
        for (key, value) in &config.env {
            cmd.env(key, value);
        }
        cmd
    }

    fn startup_error(&self, step: Startup, detail: &str, _stderr: &str) -> DriverError {
        DriverError::Protocol(format!("{step:?}: {detail}"))
    }

    fn exited_during_startup(&self, _stderr: &std::sync::Mutex<String>) -> DriverError {
        DriverError::ProcessExited("plain quit during startup".into())
    }
}

/// A stand-in agent whose first prompt wedges: it sends only housekeeping updates (command list,
/// usage, mode) until Koko cancels it, then answers the next prompt normally.
const FAKE_WEDGED: &str = r##"#!/usr/bin/env python3
import json, sys, threading
lock = threading.Lock()
stop = threading.Event()
def send(msg):
    msg["jsonrpc"] = "2.0"
    with lock:
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()
def housekeeping(sid):
    updates = [
        {"sessionUpdate": "available_commands_update", "availableCommands": []},
        {"sessionUpdate": "usage_update", "used": 10, "size": 1000},
        {"sessionUpdate": "current_mode_update", "currentModeId": "default"},
    ]
    i = 0
    while not stop.wait(0.1):
        send({"method": "session/update", "params": {"sessionId": sid, "update": updates[i % len(updates)]}})
        i += 1
prompts = 0
wedged_id = None
for line in sys.stdin:
    msg = json.loads(line)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1, "agentCapabilities": {},
            "agentInfo": {"name": "plain", "version": "1"}}})
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s1"}})
    elif method == "session/cancel":
        stop.set()
        send({"id": wedged_id, "result": {"stopReason": "cancelled"}})
    elif method == "session/prompt":
        prompts += 1
        sid = params["sessionId"]
        if prompts == 1:
            wedged_id = mid
            threading.Thread(target=housekeeping, args=(sid,), daemon=True).start()
        else:
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "back"}}}})
            send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif mid is not None:
        send({"id": mid, "result": {}})
"##;

#[test]
fn housekeeping_is_not_progress_and_output_is() {
    let chunk = || ContentChunk::new(ContentBlock::Text(TextContent::new("hi")));
    assert!(is_progress(&SessionUpdate::AgentMessageChunk(chunk())));
    assert!(is_progress(&SessionUpdate::AgentThoughtChunk(chunk())));
    assert!(is_progress(&SessionUpdate::Plan(Plan::new(vec![]))));
    assert!(!is_progress(&SessionUpdate::UserMessageChunk(chunk())), "a replayed user chunk is not the agent progressing");
    assert!(!is_progress(&SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![]))));
    assert!(!is_progress(&SessionUpdate::UsageUpdate(UsageUpdate::new(10, 1000))));
    assert!(!is_progress(&SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("default"))));
}

#[test]
fn every_flavor_gets_the_watchdog_by_default_and_the_budget_reads_plainly() {
    assert_eq!(Plain::INACTIVITY_LIMIT, Some(turn::DEFAULT_INACTIVITY));
    assert_eq!(idle_words(Duration::from_secs(15 * 60)), "15 minutes");
    assert_eq!(idle_words(Duration::from_secs(90)), "90 seconds");
    assert_eq!(idle_words(Duration::from_secs(60)), "1 minute");
    assert_eq!(idle_words(Duration::from_secs(1)), "1 second");
}

#[tokio::test]
async fn a_wedged_prompt_fails_at_the_budget_despite_housekeeping_and_the_session_recovers() {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("plain");
    koko_protocol::process::write_executable(&binary, FAKE_WEDGED).unwrap();
    let config = SessionConfig {
        cwd: root.path().into(),
        model: None,
        effort: None,
        permission_mode: PermissionMode::Supervised,
        native_tool_bridge: None,
        resume_session_id: None,
        resume_lacks_instructions: false,
        fork: false,
        rewind: None,
        binary: Some(binary),
        env: [(turn::INACTIVITY_ENV.to_string(), "1".to_string())].into_iter().collect(),
        compaction: Default::default(),
        additional_dirs: Vec::new(),
    };
    // Another test's forked child can briefly hold the new script open (Linux ETXTBSY).
    let mut attempts = 0;
    let SpawnedSession { session, mut events } = loop {
        match tokio::time::timeout(Duration::from_secs(20), super::spawn(Plain, config.clone())).await.expect("the session starts") {
            Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            result => break result.unwrap(),
        }
    };
    let collect = async {
        while let Some(event) = events.recv().await {
            if matches!(event, DriverEvent::SessionBound { .. }) {
                break;
            }
        }
        let started = Instant::now();
        session.send_message("m0", &UserMessage::text("Go")).await.unwrap();
        let failure = loop {
            match events.recv().await.expect("the wedged turn ends") {
                DriverEvent::TurnFailed { error, .. } => break error,
                DriverEvent::TurnCompleted { .. } => panic!("a wedged turn must fail, not complete"),
                _ => {}
            }
        };
        assert!(started.elapsed() < Duration::from_secs(10), "housekeeping must not postpone the budget: {:?}", started.elapsed());
        assert!(failure.contains("made no progress for 1 second"), "{failure}");
        // The thread is usable again at once: the next prompt runs on the same session.
        session.send_message("m1", &UserMessage::text("Again")).await.unwrap();
        loop {
            match events.recv().await.expect("the next turn ends") {
                DriverEvent::TurnCompleted { .. } => break,
                DriverEvent::TurnFailed { error, .. } => panic!("the recovered turn must complete: {error}"),
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(30), collect).await.expect("the session settles");
    session.close().await.unwrap();
}
