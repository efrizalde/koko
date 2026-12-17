//! Sessions against a fake ACP agent whose `initialize` answer varies its MCP capabilities
//! (`FAKE_MCP`): Koko's HTTP MCP server must be named as skipped — with the stdio fallback
//! standing in when there is one — instead of silently never appearing.

use std::path::Path;
use std::time::Duration;

use koko_protocol::{PermissionMode, ProviderKind, UserMessage};
use serde_json::{Value, json};
use tokio::process::Command;

use super::{AcpFlavor, Startup};
use crate::{DriverError, DriverEvent, NativeToolBridge, SessionConfig, SpawnedSession};

/// A plain ACP agent: every default fits, only the process and its errors are its own.
struct Echo;

impl AcpFlavor for Echo {
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Acp;
    const REPLAY_IDLE: Option<Duration> = None;
    const LOAD_TIMEOUT: Option<Duration> = None;

    fn name(&self) -> &str {
        "Echo"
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
        DriverError::ProcessExited("echo quit during startup".into())
    }
}

/// A stand-in ACP agent: answers `initialize` per `FAKE_MCP`, logs every message to
/// `received.jsonl`, and ends each prompt with a chunk and `end_turn`.
const FAKE_ECHO: &str = r##"#!/usr/bin/env python3
import json, os, sys
log = open("received.jsonl", "a")
def send(msg):
    msg["jsonrpc"] = "2.0"
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()
def read():
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    log.write(line)
    log.flush()
    return json.loads(line)
caps = os.environ.get("FAKE_MCP", "http")
while True:
    msg = read()
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        if caps == "v2_stdio":
            send({"id": mid, "result": {"protocolVersion": 2, "info": {"name": "echo", "version": "1"},
                "capabilities": {"session": {"mcp": {"stdio": {}}}}}})
        else:
            agent_caps = {"loadSession": False}
            if caps == "http":
                agent_caps["mcpCapabilities"] = {"http": True, "sse": True}
            elif caps == "no_http":
                agent_caps["mcpCapabilities"] = {"http": False}
            send({"id": mid, "result": {"protocolVersion": 1, "agentCapabilities": agent_caps,
                "agentInfo": {"name": "echo", "version": "1"}}})
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s1"}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        send({"method": "session/update", "params": {"sessionId": sid, "update":
            {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}}})
        send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif mid is not None:
        send({"id": mid, "result": {}})
"##;

fn bridge(stdio_command: Option<&str>) -> NativeToolBridge {
    NativeToolBridge {
        stdio_command: stdio_command.map(Into::into),
        server_name: "koko".into(),
        endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
        authorization: Some("session-capability".into()),
        coordinator_instructions: None,
        guide: None,
        tools: vec![],
        restrictions: Default::default(),
    }
}

/// Start the fake agent, run `turns` prompts, and collect the events and what the agent received.
async fn run(caps: &str, bridge: Option<NativeToolBridge>, turns: usize) -> (Vec<DriverEvent>, Vec<Value>) {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("echo");
    koko_protocol::process::write_executable(&binary, FAKE_ECHO).unwrap();
    let config = SessionConfig {
        cwd: root.path().into(),
        model: None,
        effort: None,
        permission_mode: PermissionMode::Supervised,
        native_tool_bridge: bridge,
        resume_session_id: None,
        resume_lacks_instructions: false,
        fork: false,
        rewind: None,
        binary: Some(binary),
        env: [("FAKE_MCP".to_string(), caps.to_string())].into_iter().collect(),
        compaction: Default::default(),
        additional_dirs: Vec::new(),
    };
    // Another test's forked child can briefly hold the new script open (Linux ETXTBSY).
    let mut attempts = 0;
    let SpawnedSession { session, mut events } = loop {
        match tokio::time::timeout(Duration::from_secs(20), super::spawn(Echo, config.clone())).await.expect("the session starts") {
            Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            result => break result.unwrap(),
        }
    };
    let mut seen = Vec::new();
    let collect = async {
        // The bind (and any skip notice) lands before the first prompt is needed.
        while let Some(event) = events.recv().await {
            let bound = matches!(event, DriverEvent::SessionBound { .. });
            seen.push(event);
            if bound {
                break;
            }
        }
        for turn in 0..turns {
            session.send_message(&format!("m{turn}"), &UserMessage::text("Go")).await.unwrap();
            while let Some(event) = events.recv().await {
                let done = matches!(event, DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. });
                seen.push(event);
                if done {
                    break;
                }
            }
        }
        // Notices ride with the bind; give the stream a beat to deliver any that trail it.
        while let Ok(Some(event)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
            seen.push(event);
        }
    };
    tokio::time::timeout(Duration::from_secs(20), collect).await.expect("the session settles");
    session.close().await.unwrap();
    let received = std::fs::read_to_string(root.path().join("received.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    (seen, received)
}

fn notices(events: &[DriverEvent]) -> Vec<&str> {
    events
        .iter()
        .filter_map(|event| match event {
            DriverEvent::Notice { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn session_new_servers(received: &[Value]) -> Vec<Value> {
    let new = received.iter().find(|msg| msg["method"] == "session/new").expect("session/new was sent");
    new["params"]["mcpServers"].as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn an_agent_with_http_mcp_support_gets_the_http_server_and_no_notice() {
    let (events, received) = run("http", Some(bridge(Some("/opt/koko/bin/koko"))), 1).await;
    let servers = session_new_servers(&received);
    assert_eq!(servers.len(), 1);
    assert_eq!(servers[0]["type"], "http");
    assert_eq!(servers[0]["name"], "koko");
    assert!(notices(&events).is_empty(), "no skip, no notice: {:?}", notices(&events));
}

#[tokio::test]
async fn an_agent_without_http_mcp_support_gets_the_stdio_fallback_and_one_notice() {
    let (events, received) = run("no_http", Some(bridge(Some("/opt/koko/bin/koko"))), 2).await;
    let servers = session_new_servers(&received);
    assert_eq!(servers.len(), 1, "the stdio fallback stands in: {servers:?}");
    assert_eq!(servers[0]["name"], "koko");
    assert_eq!(servers[0]["command"], "/opt/koko/bin/koko");
    assert_eq!(servers[0]["args"], json!(["mcp-bridge"]));
    let env: Vec<(&str, &str)> =
        servers[0]["env"].as_array().unwrap().iter().map(|var| (var["name"].as_str().unwrap(), var["value"].as_str().unwrap())).collect();
    assert!(env.contains(&("KOKO_MCP_URL", "http://127.0.0.1:4199/native-tools/mcp")));
    assert!(env.contains(&("KOKO_MCP_AUTHORIZATION", "session-capability")));
    let notices = notices(&events);
    assert_eq!(notices.len(), 1, "once per session, not per turn: {notices:?}");
    assert!(notices[0].contains("'koko'") && notices[0].contains("stdio"), "{}", notices[0]);
    assert!(!notices[0].contains("127.0.0.1"), "the notice names the server, not its endpoint: {}", notices[0]);
}

#[tokio::test]
async fn an_agent_without_http_mcp_support_and_no_fallback_is_told_the_tools_are_unavailable() {
    let (events, received) = run("no_http", Some(bridge(None)), 1).await;
    assert!(session_new_servers(&received).is_empty(), "no unusable server is offered");
    let notices = notices(&events);
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(notices[0].contains("Koko tools are unavailable in this session"), "{}", notices[0]);
    assert!(notices[0].contains("'koko'"), "{}", notices[0]);
}

#[tokio::test]
async fn an_agent_that_reports_no_mcp_capabilities_is_offered_the_http_server_as_before() {
    let (events, received) = run("missing", Some(bridge(Some("/opt/koko/bin/koko"))), 1).await;
    let servers = session_new_servers(&received);
    assert_eq!(servers.len(), 1);
    assert_eq!(servers[0]["type"], "http", "a missing capability field is unknown, not absent");
    assert!(notices(&events).is_empty(), "no false alarm: {:?}", notices(&events));
}

#[tokio::test]
async fn a_v2_agent_with_only_stdio_mcp_gets_the_fallback_and_the_notice() {
    let (events, received) = run("v2_stdio", Some(bridge(Some("/opt/koko/bin/koko"))), 0).await;
    let servers = session_new_servers(&received);
    assert_eq!(servers.len(), 1, "{servers:?}");
    assert_eq!(servers[0]["type"], "stdio");
    assert_eq!(servers[0]["command"], "/opt/koko/bin/koko");
    let notices = notices(&events);
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(notices[0].contains("'koko'"), "{}", notices[0]);
}
