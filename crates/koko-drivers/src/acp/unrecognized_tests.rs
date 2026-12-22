//! A fake ACP agent emitting frames Koko does not map: an unknown
//! `session/update` kind (which the typed client cannot deserialize), an
//! unknown extension notification, and an unknown extension request. Each
//! must land in the diagnostics registry, redacted, and the turn must still
//! complete with its real output.

use std::path::Path;
use std::time::Duration;

use koko_protocol::{PermissionMode, ProviderKind, UserMessage};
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

/// On the prompt: an unknown update kind carrying a credential, a known usage
/// update, an unknown extension notification, an unknown extension request
/// (whose method-not-found answer is read and ignored), then the real reply.
const FAKE_AGENT: &str = r##"#!/usr/bin/env python3
import json, sys
def send(msg):
    msg["jsonrpc"] = "2.0"
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()
def read():
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    return json.loads(line)
while True:
    msg = read()
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1,
            "agentCapabilities": {"loadSession": False},
            "agentInfo": {"name": "plain", "version": "1"}}})
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s1"}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        send({"method": "session/update", "params": {"sessionId": sid, "update":
            {"sessionUpdate": "future_kind_fake_agent", "api_key": "test-secret-value-123", "note": "new"}}})
        send({"method": "session/update", "params": {"sessionId": sid, "update":
            {"sessionUpdate": "usage_update", "used": 10, "size": 100}}})
        send({"method": "future/notice_fake_agent", "params": {"phase": "warming"}})
        send({"id": 9001, "method": "future/request_fake_agent", "params": {"what": "ever"}})
        read()  # the method-not-found answer
        send({"method": "session/update", "params": {"sessionId": sid, "update":
            {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "done"}}}})
        send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif mid is not None:
        send({"id": mid, "result": {}})
"##;

#[tokio::test]
async fn unknown_acp_frames_are_captured_and_the_turn_is_unaffected() {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("plain");
    koko_protocol::process::write_executable(&binary, FAKE_AGENT).unwrap();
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
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let collect = async {
        let mut seen = Vec::new();
        while let Some(event) = events.recv().await {
            let ended = matches!(event, DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. });
            seen.push(event);
            if ended {
                break;
            }
        }
        seen
    };
    let seen = tokio::time::timeout(Duration::from_secs(10), collect).await.expect("the turn ends");
    assert!(matches!(seen.last(), Some(DriverEvent::TurnCompleted { .. })), "{seen:?}");
    assert!(seen.iter().any(|event| matches!(event, DriverEvent::TextDelta { delta, .. } if delta == "done")), "{seen:?}");
    session.close().await.unwrap();

    let entries = crate::diagnostics::unrecognized_snapshot();
    for native_type in ["future_kind_fake_agent", "future/notice_fake_agent", "future/request_fake_agent"] {
        let entry = entries
            .iter()
            .find(|entry| entry.harness == "acp" && entry.native_type == native_type)
            .unwrap_or_else(|| panic!("{native_type} captured: {entries:?}"));
        assert!(entry.count >= 1, "{entry:?}");
        assert!(!entry.samples.is_empty(), "{entry:?}");
    }
    let update = entries.iter().find(|entry| entry.native_type == "future_kind_fake_agent").unwrap();
    let sample = update.samples[0].to_string();
    assert!(!sample.contains("test-secret-value"), "{sample}");
    assert!(sample.contains("new"), "{sample}");
    // The known usage update was recognized-but-ignored, not captured.
    assert!(!entries.iter().any(|entry| entry.harness == "acp" && entry.native_type == "usage_update"), "{entries:?}");
}
