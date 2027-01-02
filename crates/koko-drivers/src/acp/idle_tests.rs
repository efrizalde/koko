//! Sessions against a fake ACP agent that wedges: alive, prompt accepted, then
//! silence (or heartbeat-style updates only), or alive at spawn but never reaching
//! its ready state. The idle-progress watchdog must fail the turn and cancel the
//! prompt: an agent that settles keeps its session for the next message, one that
//! ignores the cancel loses it so the next message restarts the agent. The startup
//! bound must fail a stalled start; steady progress, and the user's Off choice,
//! must never be failed by either.

use std::path::Path;
use std::time::Duration;

use koko_protocol::{AcpIdleLimit, PermissionMode, ProviderKind, UserMessage};
use tokio::process::Command;

use super::{AcpFlavor, Startup};
use crate::{DriverError, DriverEvent, SessionConfig, SpawnedSession};

/// A plain ACP flavor with a test-sized idle bound instead of the default budget.
struct Wedge;

impl AcpFlavor for Wedge {
    type Completion = std::convert::Infallible;
    const KIND: ProviderKind = ProviderKind::Acp;
    const REPLAY_IDLE: Option<Duration> = None;
    const LOAD_TIMEOUT: Option<Duration> = None;
    const INACTIVITY_LIMIT: Option<Duration> = Some(Duration::from_millis(500));

    fn name(&self) -> &str {
        "Wedge"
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
        DriverError::ProcessExited("wedge quit during startup".into())
    }
}

/// A stand-in ACP agent whose first prompt behaves per `FAKE_MODE` and whose later
/// prompts answer at once:
/// - `silent`: never answers; reads until the cancel arrives, then settles cancelled.
/// - `ignore_cancel`: never answers and never reads again, cancel included.
/// - `heartbeat`: sends usage and mode updates every 100ms, never progress.
/// - `progress`: sends a message chunk every 100ms, then answers after ~1.2s.
/// - `tool_update`: announces a running tool by update only, stays silent ~1.2s, then completes it and answers.
/// - `stale_tool`: first prompt announces a tool that never completes and answers; second prompt
///   only repeats that tool's in-progress update, then stays silent until cancelled.
/// - `stall_initialize` / `stall_new`: alive, but that startup step never answers.
const FAKE_WEDGE: &str = r##"#!/usr/bin/env python3
import json, os, select, sys, time
def send(msg):
    msg["jsonrpc"] = "2.0"
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()
def read():
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    return json.loads(line)
mode = os.environ.get("FAKE_MODE", "silent")
prompts = 0
while True:
    msg = read()
    method, mid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize" and mode == "stall_initialize":
        time.sleep(60)
    elif method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1,
            "agentCapabilities": {"loadSession": False},
            "agentInfo": {"name": "wedge", "version": "1"}}})
    elif method in ("session/new", "session/resume") and mode == "stall_new":
        time.sleep(60)
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s1"}})
    elif method == "session/prompt":
        prompts += 1
        sid = params["sessionId"]
        if mode == "stale_tool" and prompts == 1:
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "in_progress", "title": "Build"}}})
            send({"id": mid, "result": {"stopReason": "end_turn"}})
        elif mode == "stale_tool" and prompts == 2:
            # A late update for the earlier turn's tool, then silence: the stale
            # update must neither refresh the clock nor pause it as running work.
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "in_progress", "title": "Build"}}})
            while True:
                incoming = read()
                if incoming.get("method") == "session/cancel":
                    send({"id": mid, "result": {"stopReason": "cancelled"}})
                    break
        elif prompts > 1 or mode == "answer":
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "back"}}}})
            send({"id": mid, "result": {"stopReason": "end_turn"}})
        elif mode == "progress":
            for _ in range(12):
                send({"method": "session/update", "params": {"sessionId": sid, "update":
                    {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "."}}}})
                time.sleep(0.1)
            send({"id": mid, "result": {"stopReason": "end_turn"}})
        elif mode == "tool_update":
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "in_progress", "title": "Build"}}})
            time.sleep(1.2)
            send({"method": "session/update", "params": {"sessionId": sid, "update":
                {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed"}}})
            send({"id": mid, "result": {"stopReason": "end_turn"}})
        elif mode == "ignore_cancel":
            # Wedged hard: the cancel is never even read, let alone settled.
            time.sleep(60)
        else:
            # Wedged: heartbeat updates if asked, otherwise nothing, until cancelled.
            while True:
                ready, _, _ = select.select([sys.stdin], [], [], 0.1)
                if ready:
                    incoming = read()
                    if incoming.get("method") == "session/cancel":
                        send({"id": mid, "result": {"stopReason": "cancelled"}})
                        break
                elif mode == "heartbeat":
                    send({"method": "session/update", "params": {"sessionId": sid, "update":
                        {"sessionUpdate": "usage_update", "used": 10, "size": 100}}})
                    send({"method": "session/update", "params": {"sessionId": sid, "update":
                        {"sessionUpdate": "current_mode_update", "currentModeId": "default"}}})
    elif mid is not None:
        send({"id": mid, "result": {}})
"##;

async fn start(mode: &str) -> (tempfile::TempDir, SpawnedSession) {
    let (root, spawned) = start_result(mode, None, None).await;
    (root, spawned.unwrap())
}

async fn start_result(mode: &str, startup_ms: Option<&str>, grace_ms: Option<&str>) -> (tempfile::TempDir, crate::Result<SpawnedSession>) {
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("wedge");
    koko_protocol::process::write_executable(&binary, FAKE_WEDGE).unwrap();
    let mut env: std::collections::HashMap<String, String> = [("FAKE_MODE".to_string(), mode.to_string())].into_iter().collect();
    if let Some(ms) = startup_ms {
        env.insert(super::turn::TEST_STARTUP_MS.to_string(), ms.to_string());
    }
    if let Some(ms) = grace_ms {
        env.insert(super::turn::TEST_CANCEL_GRACE_MS.to_string(), ms.to_string());
    }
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
        env,
        compaction: Default::default(),
        additional_dirs: Vec::new(),
    };
    // Another test's forked child can briefly hold the new script open (Linux ETXTBSY).
    let mut attempts = 0;
    let spawned = loop {
        match tokio::time::timeout(Duration::from_secs(20), super::spawn(Wedge, config.clone())).await.expect("the session starts") {
            Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            result => break result,
        }
    };
    (root, spawned)
}

/// Collect events until a turn ends; `None` when nothing ends it within `within`.
async fn turn_end(events: &mut tokio::sync::mpsc::Receiver<DriverEvent>, within: Duration) -> Option<DriverEvent> {
    let collect = async {
        while let Some(event) = events.recv().await {
            if matches!(event, DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. }) {
                return Some(event);
            }
        }
        None
    };
    tokio::time::timeout(within, collect).await.ok().flatten()
}

#[tokio::test]
async fn a_silent_agent_fails_its_turn_and_the_next_message_works() {
    let (_root, SpawnedSession { session, mut events }) = start("silent").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let failed = turn_end(&mut events, Duration::from_secs(10)).await.expect("the watchdog fails the silent turn");
    let DriverEvent::TurnFailed { error, problem, .. } = &failed else { panic!("{failed:?}") };
    assert!(error.contains("stopped responding"), "{error}");
    let problem = problem.as_ref().expect("a typed problem");
    // The prompt was sent and may already have run: outcome unknown, with
    // the silence in the detail and no retry action to duplicate it.
    assert_eq!(problem.subject.as_deref(), Some("outcome_unknown"));
    assert!(problem.action.is_none(), "{problem:?}");
    assert!(!problem.retryable, "{problem:?}");
    assert!(problem.detail.as_deref().is_some_and(|detail| detail.contains("no turn progress")), "{problem:?}");
    // The session is usable: the cancel reached the agent and the next prompt answers.
    session.send_message("m2", &UserMessage::text("Again")).await.unwrap();
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the next turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn an_agent_that_ignores_the_cancel_loses_its_session() {
    let (_root, spawned) = start_result("ignore_cancel", None, Some("300")).await;
    let SpawnedSession { session, mut events } = spawned.unwrap();
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let failed = turn_end(&mut events, Duration::from_secs(10)).await.expect("the watchdog fails the silent turn");
    let DriverEvent::TurnFailed { error, .. } = &failed else { panic!("{failed:?}") };
    assert!(error.contains("stopped responding"), "{error}");
    // The wedged process is ended with the session, so the daemon restarts the
    // agent for the next message instead of prompting a process whose previous
    // prompt is still open.
    let exited = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(event) = events.recv().await {
            if matches!(event, DriverEvent::Exited { .. }) {
                return true;
            }
        }
        false
    })
    .await
    .expect("the session ends");
    assert!(exited, "the session ends after the ignored cancel");
    assert!(session.send_message("m2", &UserMessage::text("Again")).await.is_err(), "no prompt goes to the wedged process");
    session.close().await.unwrap();
}

#[tokio::test]
async fn heartbeat_updates_do_not_keep_a_wedged_turn_alive() {
    let (_root, SpawnedSession { session, mut events }) = start("heartbeat").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let failed = turn_end(&mut events, Duration::from_secs(10)).await.expect("usage and mode updates are not progress");
    assert!(matches!(failed, DriverEvent::TurnFailed { .. }), "{failed:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn steady_progress_is_never_failed_by_the_watchdog() {
    let (_root, SpawnedSession { session, mut events }) = start("progress").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    // ~1.2s of chunks against a 500ms bound: silence never reaches the bound.
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the progressing turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn a_tool_announced_by_update_only_pauses_the_watchdog() {
    let (_root, SpawnedSession { session, mut events }) = start("tool_update").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    // The tool runs silent for ~1.2s against a 500ms bound: waiting on a
    // running tool is not agent silence, however the tool was announced.
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the tool turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn a_stale_tool_update_neither_refreshes_nor_pauses_the_next_turn() {
    let (_root, SpawnedSession { session, mut events }) = start("stale_tool").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the first turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    // The second turn hears only a late in-progress update for the first
    // turn's tool, then silence. It still fails at the 500ms bound: the
    // stale update is not progress and not a running tool in this turn.
    session.send_message("m2", &UserMessage::text("Again")).await.unwrap();
    let failed = turn_end(&mut events, Duration::from_secs(10)).await.expect("the watchdog fails the silent turn");
    let DriverEvent::TurnFailed { error, .. } = &failed else { panic!("{failed:?}") };
    assert!(error.contains("stopped responding"), "{error}");
    session.send_message("m3", &UserMessage::text("Once more")).await.unwrap();
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the next turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn turning_the_watchdog_off_applies_to_new_turns_only() {
    let (_root, SpawnedSession { session, mut events }) = start("silent").await;
    // Off before the turn is sent: the silent prompt is left alone.
    session.set_acp_idle_limit(AcpIdleLimit::Off);
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    assert!(turn_end(&mut events, Duration::from_millis(1500)).await.is_none(), "off means no watchdog");
    session.interrupt().await.unwrap();
    let _ = turn_end(&mut events, Duration::from_secs(10)).await;
    session.close().await.unwrap();

    // A change during a turn keeps that turn's original bound.
    let (_root, SpawnedSession { session, mut events }) = start("silent").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    session.set_acp_idle_limit(AcpIdleLimit::Off);
    let failed = turn_end(&mut events, Duration::from_secs(10)).await.expect("the running turn keeps its bound");
    assert!(matches!(failed, DriverEvent::TurnFailed { .. }), "{failed:?}");
    // The session still works for the next message.
    session.send_message("m2", &UserMessage::text("Again")).await.unwrap();
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("the next turn ends");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}

#[tokio::test]
async fn an_agent_that_stalls_before_its_ready_state_fails_the_start() {
    // Spawn-stall shape: the process is alive but `initialize` (then `session/new`)
    // never answers, so the start must fail at the bound instead of hanging forever,
    // and a fresh start against a healthy agent still works.
    for (mode, step) in [("stall_initialize", "Initialize"), ("stall_new", "NewSession")] {
        let started = std::time::Instant::now();
        let (_root, spawned) = start_result(mode, Some("1000"), None).await;
        let error = spawned.err().expect("a stalled start fails");
        assert!(error.to_string().contains(step), "{mode}: {error}");
        assert!(error.to_string().contains("no answer in 1 second"), "{mode}: {error}");
        assert!(started.elapsed() < Duration::from_secs(20), "{mode} gave up at its bound, not the agent's pace");
    }
    let (_root, SpawnedSession { session, mut events }) = start("answer").await;
    session.send_message("m1", &UserMessage::text("Go")).await.unwrap();
    let done = turn_end(&mut events, Duration::from_secs(10)).await.expect("a healthy start still works");
    assert!(matches!(done, DriverEvent::TurnCompleted { .. }), "{done:?}");
    session.close().await.unwrap();
}
