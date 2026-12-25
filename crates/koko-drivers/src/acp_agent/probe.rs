//! A status probe: start the agent, send `initialize`, read what it says it can do, stop it.
//!
//! Never `session/new`: a session can start the agent's MCP servers, run its hooks or launch a sign-in,
//! none of which a background check may do (T3 Code's probe does open one; Koko doesn't). The answer
//! is read as plain JSON, so sign-in methods an agent describes beyond the crate's stable types
//! (`env_var` and `terminal`, with their variables) come through whole.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use koko_protocol::methods::{AcpAgentCapabilities, AcpAuthEnvVar, AcpAuthKind, AcpAuthMethod};
use koko_protocol::process::NoWindow;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::{DriverError, Result};

/// The longest an agent may take to answer `initialize` (an npm agent's first start is slow).
pub const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);

/// Start `bin` and return what its `initialize` answer says.
pub async fn initialize(bin: &Path, args: &[String], env: &BTreeMap<String, String>, cwd: &Path) -> Result<AcpAgentCapabilities> {
    initialize_answer(bin, args, env, cwd, INITIALIZE_TIMEOUT).await.map(|answer| capabilities(&answer))
}

/// Start `bin` and return its `initialize` answer as it came, an agent's own `_meta` included.
pub(crate) async fn initialize_answer(
    bin: &Path,
    args: &[String],
    env: &BTreeMap<String, String>,
    cwd: &Path,
    timeout: Duration,
) -> Result<Value> {
    let mut cmd = Command::new(bin).no_window();
    koko_protocol::process::strip_spawn_env(&mut cmd);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in env {
        if koko_protocol::process::is_stripped_spawn_env(key) {
            continue;
        }
        if value.is_empty() {
            cmd.env_remove(key);
        } else {
            cmd.env(key, value);
        }
    }
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn()?;
    let _tree = child.id().map(crate::process_tree::ProcessTree::new);
    let mut stdin = child.stdin.take().ok_or_else(|| DriverError::Protocol("no stdin".into()))?;
    let stdout = child.stdout.take().ok_or_else(|| DriverError::Protocol("no stdout".into()))?;
    let stderr = child.stderr.take();
    let tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    if let Some(stderr) = stderr {
        let tail = tail.clone();
        tokio::spawn(async move {
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                crate::acp::remember_stderr(&tail, &line);
            }
        });
    }
    let request = json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        // V2 offered first, as a session's `initialize` does.
        "params": crate::acp::wire::negotiating_initialize(json!({
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": { "name": "koko", "version": env!("CARGO_PKG_VERSION") },
        })),
    });
    stdin.write_all(format!("{request}\n").as_bytes()).await?;
    stdin.flush().await?;
    let answer = async {
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        while let Some(line) = lines.next_line().await? {
            let Ok(message) = serde_json::from_str::<Value>(line.trim()) else { continue };
            if message.get("id") != Some(&json!(0)) || message.get("method").is_some() {
                continue;
            }
            if let Some(error) = message.get("error") {
                let text = error.get("message").and_then(Value::as_str).unwrap_or("initialize failed");
                return Err(DriverError::Protocol(format!("initialize: {text}")));
            }
            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
        }
        Err(DriverError::ProcessExited("the agent quit before it answered initialize".into()))
    };
    let result = tokio::time::timeout(timeout, answer).await;
    drop(stdin);
    let _ = child.start_kill();
    let detail = |text: String| {
        let stderr = crate::acp::stderr_text(&tail);
        if stderr.is_empty() { text } else { format!("{text}\n{stderr}") }
    };
    match result {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(DriverError::ProcessExited(text))) => Err(DriverError::ProcessExited(detail(text))),
        Ok(Err(error)) => Err(DriverError::Protocol(detail(error.to_string()))),
        Err(_) => Err(DriverError::Protocol(detail(format!("no answer to initialize in {} seconds", timeout.as_secs())))),
    }
}

/// What an `initialize` answer says the agent can do, in V1's shape or V2's (an answer with `info`).
/// The protocol version is the shape's, not the number: Antigravity reports `2` in V1's shape.
pub fn capabilities(result: &Value) -> AcpAgentCapabilities {
    let v2 = crate::acp::wire::is_v2_initialize(result);
    let normalized;
    let result = if v2 {
        normalized = crate::acp::wire::v1_initialize(result);
        &normalized
    } else {
        result
    };
    let caps = result.get("agentCapabilities").cloned().unwrap_or(Value::Null);
    let info = result.get("agentInfo").cloned().unwrap_or(Value::Null);
    let text = |value: &Value| value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let flag = |pointer: &str| caps.pointer(pointer).is_some_and(|value| value.as_bool().unwrap_or(value.is_object()));
    AcpAgentCapabilities {
        protocol_version: if v2 { 2 } else { 1 },
        agent_name: text(&info["title"]).or_else(|| text(&info["name"])),
        agent_version: text(&info["version"]),
        load_session: flag("/loadSession"),
        list_sessions: flag("/sessionCapabilities/list"),
        fork: flag("/sessionCapabilities/fork"),
        images: flag("/promptCapabilities/image"),
        audio: flag("/promptCapabilities/audio"),
        mcp_http: flag("/mcpCapabilities/http"),
        auth_methods: result.get("authMethods").and_then(Value::as_array).into_iter().flatten().filter_map(auth_method).collect(),
    }
}

fn auth_method(method: &Value) -> Option<AcpAuthMethod> {
    let id = method.get("id").and_then(Value::as_str)?.to_owned();
    let kind = match method.get("type").and_then(Value::as_str) {
        Some("env_var") => AcpAuthKind::EnvVar,
        Some("terminal") => AcpAuthKind::Terminal,
        _ => AcpAuthKind::Agent,
    };
    let env = method
        .get("vars")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(16)
        .filter_map(|var| {
            let name = var.get("name").and_then(Value::as_str)?.to_owned();
            valid_env_name(&name).then(|| AcpAuthEnvVar {
                name,
                label: var.get("label").and_then(Value::as_str).map(str::to_owned),
                // ACP: secret unless said otherwise.
                secret: var.get("secret").and_then(Value::as_bool).unwrap_or(true),
                optional: var.get("optional").and_then(Value::as_bool).unwrap_or(false),
                set: false,
            })
        })
        .collect();
    let args = method
        .get("args")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(32)
        .filter_map(|arg| arg.as_str().map(str::to_owned))
        .collect();
    Some(AcpAuthMethod {
        args,
        name: method.get("name").and_then(Value::as_str).unwrap_or(&id).to_owned(),
        description: method.get("description").and_then(Value::as_str).map(str::to_owned),
        id,
        kind,
        env,
    })
}

/// An environment variable name an agent may ask for: letters, digits and `_`, not starting with a digit.
pub fn valid_env_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.starts_with(|c: char| c.is_ascii_digit())
}
