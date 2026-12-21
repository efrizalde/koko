//! A generic ACP agent that advertises a `compact` command mid-session and
//! later withdraws it: the compact action follows the latest list.

use std::path::Path;
use std::time::Duration;

use koko_protocol::{PermissionMode, ProviderKind, UserMessage};
use serde_json::Value;
use tokio::process::Command;

use super::{AcpFlavor, Startup};
use crate::{DriverError, DriverEvent, SessionConfig, SpawnedSession};

struct Plain;

impl AcpFlavor for Plain {
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Acp;
    const REPLAY_IDLE: Option<Duration> = None;
    const LOAD_TIMEOUT: Option<Duration> = None;

    fn name(&self) -> &str {
        "Plain"
    }

    fn command(&self, bin: &Path, _config: &SessionConfig) -> Command {
        Command::new(bin)
    }

    fn startup_error(&self, step: Startup, detail: &str, _stderr: &str) -> DriverError {
        DriverError::Protocol(format!("{step:?}: {detail}"))
    }

    fn exited_during_startup(&self, _stderr: &std::sync::Mutex<String>) -> DriverError {
        DriverError::ProcessExited("plain quit during startup".into())
    }
}

/// Advertises `review` at session start. The prompt `advertise` adds
/// `compact` to the list, `withdraw` takes it back off, and every prompt
/// ends with a chunk and `end_turn`. Prompts are logged to `received.jsonl`.
const FAKE_PLAIN: &str = r##"#!/usr/bin/env python3
import json, sys
log = open("received.jsonl", "a")
def send(msg):
    msg["jsonrpc"] = "2.0"
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()
def commands(sid, names):
    send({"method": "session/update", "params": {"sessionId": sid, "update":
        {"sessionUpdate": "available_commands_update",
         "availableCommands": [{"name": n, "description": n} for n in names]}}})
while True:
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    log.write(line)
    log.flush()
    msg = json.loads(line)
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1,
            "agentCapabilities": {"loadSession": False},
            "agentInfo": {"name": "plain", "version": "1"}}})
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s1"}})
        commands("s1", ["review"])
    elif method == "session/prompt":
        sid = params["sessionId"]
        text = "".join(block.get("text", "") for block in params.get("prompt", []))
        if text == "advertise":
            commands(sid, ["review", "compact"])
        elif text == "withdraw":
            commands(sid, ["review"])
        send({"method": "session/update", "params": {"sessionId": sid, "update":
            {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "done"}}}})
        send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif mid is not None:
        send({"id": mid, "result": {}})
"##;

async fn next_event(events: &mut tokio::sync::mpsc::Receiver<DriverEvent>) -> DriverEvent {
    tokio::time::timeout(Duration::from_secs(20), events.recv()).await.expect("an event arrives").expect("the event stream stays open")
}

async fn wait_commands(events: &mut tokio::sync::mpsc::Receiver<DriverEvent>, names: &[&str]) {
    loop {
        if let DriverEvent::CommandsUpdated(commands) = next_event(events).await {
            let got: Vec<&str> = commands.iter().map(|command| command.name.as_str()).collect();
            if got == names {
                return;
            }
        }
    }
}

async fn wait_turn(events: &mut tokio::sync::mpsc::Receiver<DriverEvent>) {
    loop {
        match next_event(events).await {
            DriverEvent::TurnCompleted { .. } => return,
            DriverEvent::TurnFailed { error, .. } => panic!("the turn failed: {error}"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn compact_follows_the_advertised_command_list() {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("plain");
    koko_protocol::process::write_executable(&binary, FAKE_PLAIN).unwrap();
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
        env: Default::default(),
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

    // No compact advertised: unsupported, with the usual explanation.
    wait_commands(&mut events, &["review"]).await;
    let error = session.compact().await.unwrap_err();
    assert!(matches!(error, DriverError::Unsupported(_)), "{error:?}");
    assert!(error.to_string().contains("does not expose manual compaction"), "{error}");

    // Advertised mid-session: compact sends the command once and its outcome
    // arrives as the usual turn events.
    session.send_message("m1", &UserMessage::text("advertise")).await.unwrap();
    wait_commands(&mut events, &["review", "compact"]).await;
    wait_turn(&mut events).await;
    session.compact().await.unwrap();
    wait_turn(&mut events).await;

    // Withdrawn mid-session: unsupported again.
    session.send_message("m2", &UserMessage::text("withdraw")).await.unwrap();
    wait_commands(&mut events, &["review"]).await;
    wait_turn(&mut events).await;
    assert!(matches!(session.compact().await, Err(DriverError::Unsupported(_))));

    session.close().await.unwrap();
    let received: Vec<Value> = std::fs::read_to_string(root.path().join("received.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let prompts: Vec<String> = received
        .iter()
        .filter(|msg| msg["method"] == "session/prompt")
        .map(|msg| {
            msg["params"]["prompt"].as_array().unwrap().iter().filter_map(|block| block["text"].as_str()).collect::<Vec<_>>().join("")
        })
        .collect();
    assert_eq!(prompts, ["advertise", "/compact", "withdraw"], "the advertised command is sent once, under its name");
}
