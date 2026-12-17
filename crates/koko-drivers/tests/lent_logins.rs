//! A login another machine lent, through the real Claude and Codex drivers (ADE-86 S4, design §9.4).
//!
//! The harnesses are fake: a shell script for Claude and a Python app-server for Codex. They record what
//! they were given. Claude Code never runs on a lent login: a Claude subscription sign-in stays on the
//! machine that signed in, and Koko never labels itself as another client. Codex' app-server is given the
//! tokens over `account/login/start` and asks the host for new ones with `account/chatgptAuthTokens/refresh`.
//! No real login is read or written.
#![cfg(unix)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use koko_drivers::login_lend::{self, BORROW_ENV, LoginSource, RenewReason};
use koko_drivers::{AgentDriver, DriverEvent, SessionConfig};
use koko_protocol::{BorrowedLogin, PermissionMode, UserMessage};

/// A source that lends `current` and, when asked to renew, moves on to the next token in `next`.
struct Scripted {
    current: Mutex<BorrowedLogin>,
    next: Mutex<Vec<BorrowedLogin>>,
    renewals: Mutex<Vec<RenewReason>>,
}

impl Scripted {
    fn codex(token: &str, next: &[&str]) -> Arc<Self> {
        let codex = |token: &str| BorrowedLogin::Codex {
            access_token: token.into(),
            account_id: "acct-1".into(),
            plan_type: Some("pro".into()),
            id_token: None,
        };
        Arc::new(Self {
            current: Mutex::new(codex(token)),
            next: Mutex::new(next.iter().rev().map(|token| codex(token)).collect()),
            renewals: Mutex::new(Vec::new()),
        })
    }
}

#[async_trait]
impl LoginSource for Scripted {
    async fn current(&self) -> Result<BorrowedLogin, String> {
        Ok(self.current.lock().unwrap().clone())
    }

    async fn renew(&self, reason: RenewReason) -> Result<BorrowedLogin, String> {
        self.renewals.lock().unwrap().push(reason);
        let next = self.next.lock().unwrap().pop().ok_or("the broker is offline")?;
        *self.current.lock().unwrap() = next.clone();
        Ok(next)
    }
}

fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    koko_protocol::process::write_executable(&path, body).unwrap();
    path
}

/// A `claude` that records its environment and answers every user message: with success when
/// `CLAUDE_CODE_OAUTH_TOKEN` is the token in `$FAKE_OUT/valid`, with Claude's own rejection when it is not.
const FAKE_CLAUDE: &str = r#"#!/bin/sh
printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" > "$FAKE_OUT/token"
printf '%s|%s|%s' "${KOKO_BORROWED_LOGIN:-unset}" "${CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH:-unset}" "${CLAUDE_CODE_ENTRYPOINT:-unset}" > "$FAKE_OUT/other"
token="$CLAUDE_CODE_OAUTH_TOKEN"
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*)
      valid=$(cat "$FAKE_OUT/valid")
      if [ "$token" = "$valid" ]; then
        echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","duration_ms":1,"total_cost_usd":0,"usage":{}}'
      else
        echo '{"type":"assistant","error":"authentication_failed","message":{"id":"m1","content":[]}}'
        echo '{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.","duration_ms":1,"total_cost_usd":0,"usage":{}}'
      fi;;
  esac
done
"#;

fn config(binary: &Path, cwd: &Path, env: HashMap<String, String>) -> SessionConfig {
    SessionConfig {
        cwd: cwd.to_path_buf(),
        model: None,
        effort: None,
        permission_mode: PermissionMode::Supervised,
        native_tool_bridge: None,
        resume_session_id: None,
        resume_lacks_instructions: false,
        fork: false,
        rewind: None,
        binary: Some(binary.to_path_buf()),
        env,
        compaction: Default::default(),
        additional_dirs: Vec::new(),
    }
}

async fn next_turn_end(events: &mut tokio::sync::mpsc::Receiver<DriverEvent>) -> DriverEvent {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        match tokio::time::timeout_at(deadline, events.recv()).await {
            Ok(Some(event @ (DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. }))) => return event,
            Ok(Some(_)) => {}
            Ok(None) => panic!("the session ended without finishing the turn"),
            Err(_) => panic!("no turn end within 20s"),
        }
    }
}

fn read(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name)).unwrap_or_default()
}

#[tokio::test]
async fn claude_never_starts_on_a_lent_login() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("valid"), "tok-A").unwrap();
    let binary = script(dir.path(), "claude", FAKE_CLAUDE);
    let source = Scripted::codex("tok-A", &[]);
    let handle = login_lend::register(source.clone());
    let env = HashMap::from([
        (BORROW_ENV.to_string(), handle.clone()),
        // The old opt-in for posing as the VS Code extension does nothing any more.
        ("KOKO_CLAUDE_LOGIN_HOTSWAP".to_string(), "1".to_string()),
        ("FAKE_OUT".to_string(), out.to_string_lossy().into_owned()),
    ]);
    let error = match koko_drivers::claude::ClaudeDriver::default().spawn(config(&binary, dir.path(), env)).await {
        Ok(_) => panic!("Claude Code started on another machine's sign-in"),
        Err(error) => error.to_string(),
    };
    assert!(error.contains("Sign in to Claude Code on this machine"), "{error}");
    assert!(!out.join("token").exists(), "the harness never ran");
    assert!(source.renewals.lock().unwrap().is_empty(), "nothing was borrowed");
    login_lend::unregister(&handle);
}

#[tokio::test]
async fn claude_is_labelled_as_koko_and_never_as_another_client() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("valid"), "mine").unwrap();
    let binary = script(dir.path(), "claude", FAKE_CLAUDE);
    let env = HashMap::from([
        ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "mine".to_string()),
        ("KOKO_CLAUDE_LOGIN_HOTSWAP".to_string(), "1".to_string()),
        ("FAKE_OUT".to_string(), out.to_string_lossy().into_owned()),
    ]);
    let spawned = koko_drivers::claude::ClaudeDriver::default().spawn(config(&binary, dir.path(), env)).await.unwrap();
    let (session, mut events) = (spawned.session, spawned.events);
    session.send_message("m1", &UserMessage::text("hello")).await.unwrap();
    assert!(matches!(next_turn_end(&mut events).await, DriverEvent::TurnCompleted { .. }));
    assert_eq!(read(&out, "other"), "unset|unset|koko", "no handle, no SDK refresh hook, and requests are labelled as Koko");
    session.close().await.unwrap();
}

#[tokio::test]
async fn a_session_that_is_not_lent_keeps_the_ordinary_behaviour() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("valid"), "other").unwrap();
    let binary = script(dir.path(), "claude", FAKE_CLAUDE);
    let env = HashMap::from([
        ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "mine".to_string()),
        ("FAKE_OUT".to_string(), out.to_string_lossy().into_owned()),
    ]);
    let spawned = koko_drivers::claude::ClaudeDriver::default().spawn(config(&binary, dir.path(), env)).await.unwrap();
    let (session, mut events) = (spawned.session, spawned.events);
    session.send_message("m1", &UserMessage::text("hello")).await.unwrap();
    // On a session that borrowed nothing, a refused login still fails the turn, now with a signed-out problem
    // (actionable errors, #234), but nothing about lending is triggered.
    match next_turn_end(&mut events).await {
        DriverEvent::TurnFailed { problem, .. } => {
            assert_eq!(problem.map(|p| p.kind), Some(koko_protocol::rpc::ProblemKind::SignedOut));
        }
        other => panic!("expected a failed turn, got {other:?}"),
    }
    assert_eq!(read(&out, "token"), "mine");
    session.close().await.unwrap();
}

/// A Codex app-server that is given tokens by the host. On `turn/start` it behaves as if the API answered 401:
/// it asks the host for new tokens with the typed server request and finishes the turn once it has them.
const FAKE_CODEX: &str = r#"#!/usr/bin/env python3
import json, os, sys

out = os.environ["FAKE_OUT"]
borrowed_env = os.environ.get("KOKO_BORROWED_LOGIN")
open(os.path.join(out, "env"), "w").write(borrowed_env or "unset")

def send(frame):
    sys.stdout.write(json.dumps(frame) + "\n")
    sys.stdout.flush()

def log(name, value):
    with open(os.path.join(out, name), "w") as handle:
        handle.write(json.dumps(value))

for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    ident = frame.get("id")
    if method is None:
        # A response to our server request: the host's answer to the refresh.
        if ident == 900:
            log("refresh_answer", frame.get("result"))
            send({"method": "turn/completed", "params": {"threadId": "t1", "turn": {"id": "turn1", "status": "completed"}}})
        continue
    if method == "initialize":
        send({"id": ident, "result": {}})
    elif method == "account/login/start":
        log("login", frame["params"])
        send({"id": ident, "result": {"type": "chatgptAuthTokens"}})
    elif method == "thread/start":
        send({"id": ident, "result": {"thread": {"id": "t1"}, "model": "gpt-test"}})
    elif method == "turn/start":
        send({"id": ident, "result": {"turn": {"id": "turn1"}}})
        send({"id": 900, "method": "account/chatgptAuthTokens/refresh", "params": {"reason": "unauthorized", "previousAccountId": "acct-1"}})
    elif ident is not None:
        send({"id": ident, "error": {"code": -32601, "message": "not supported in the fake"}})
"#;

#[tokio::test]
async fn codex_gets_its_tokens_over_the_app_server_and_answers_the_refresh_request() {
    if std::process::Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipped: python3 is not installed");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    let binary = script(dir.path(), "codex", FAKE_CODEX);
    let source = Scripted::codex("access-1", &["access-2"]);
    let handle = login_lend::register(source.clone());
    let env = HashMap::from([(BORROW_ENV.to_string(), handle.clone()), ("FAKE_OUT".to_string(), out.to_string_lossy().into_owned())]);
    let spawned = koko_drivers::codex::CodexDriver.spawn(config(&binary, dir.path(), env)).await.unwrap();
    let (session, mut events) = (spawned.session, spawned.events);
    assert_eq!(read(&out, "env"), "unset", "the handle never reaches the app-server");
    let login: serde_json::Value = serde_json::from_str(&read(&out, "login")).unwrap();
    assert_eq!(login["type"], "chatgptAuthTokens");
    assert_eq!(login["accessToken"], "access-1");
    assert_eq!(login["chatgptAccountId"], "acct-1");
    assert_eq!(login["chatgptPlanType"], "pro");
    assert!(!dir.path().join("out").join("auth.json").exists(), "no auth.json is written");

    session.send_message("m1", &UserMessage::text("hello")).await.unwrap();
    assert!(matches!(next_turn_end(&mut events).await, DriverEvent::TurnCompleted { .. }), "the turn finishes after the host answered");
    let answer: serde_json::Value = serde_json::from_str(&read(&out, "refresh_answer")).unwrap();
    assert_eq!(answer["accessToken"], "access-2", "a fresh borrow, not the old token");
    assert_eq!(answer["chatgptAccountId"], "acct-1");
    assert_eq!(*source.renewals.lock().unwrap(), vec![RenewReason::Unauthorized]);
    session.close().await.unwrap();
    login_lend::unregister(&handle);
}
