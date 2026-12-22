//! The MCP gateway (#201): MCP servers configured once on a machine's daemon and brokered to the
//! agents of that machine's threads.
//!
//! **Trust model.** The daemon is the only MCP client. A configured server's tools reach an agent
//! through the session-scoped `koko` server every harness already gets, named
//! `<server>__<tool>`; the harness never sees the server's command, address, headers or
//! environment. A server outside a thread's scope is left out of that session's tool list, so the
//! agent never lists it; a call is checked against the scope again before it runs. Secret header and
//! environment values live in the daemon's secret store and never in the configuration file, a
//! client's view, a log or a transcript. The gateway is off until someone turns it on, and turning it
//! on changes nothing for a thread until a server whose scope includes that thread is added.
//!
//! The configuration is per machine and never shared with other machines. The methods are in
//! `methods.rs` (`mcp_gateway.*`).

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{ProjectId, ProviderKind, ThreadId};

/// The most servers one machine's gateway holds.
pub const MCP_GATEWAY_MAX_SERVERS: usize = 30;
/// The longest server name.
pub const MCP_GATEWAY_MAX_NAME_LEN: usize = 48;
/// What separates a server's name from its tool's in the name an agent sees.
pub const MCP_GATEWAY_TOOL_SEPARATOR: &str = "__";

/// Whether `name` is a valid server name: a lowercase letter, then lowercase letters, digits, `-` and
/// `_`, at most [`MCP_GATEWAY_MAX_NAME_LEN`] characters, never starting with Koko's own `koko` prefix
/// and never holding the tool separator.
pub fn mcp_gateway_valid_server_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && name.len() <= MCP_GATEWAY_MAX_NAME_LEN
        && !name.starts_with("koko")
        && !name.contains(MCP_GATEWAY_TOOL_SEPARATOR)
        && !name.ends_with('_')
}

/// One header or environment value. A plain value is kept in the configuration and may read the
/// daemon's environment as `${NAME}`, `${NAME:-default}` or `${env:NAME}`. A secret value is kept in
/// the daemon's secret store: a view never carries it, and a save that leaves `value` empty keeps the
/// stored one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayValue {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub secret: bool,
}

impl McpGatewayValue {
    pub fn plain(value: impl Into<String>) -> Self {
        Self { value: Some(value.into()), secret: false }
    }

    pub fn secret(value: impl Into<String>) -> Self {
        Self { value: Some(value.into()), secret: true }
    }
}

/// How the daemon reaches a server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpGatewayTransport {
    /// A program the daemon starts and talks to over its standard input and output. One process
    /// serves every thread that uses the server, or one per thread (`McpGatewayServer::process`).
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, McpGatewayValue>,
    },
    /// A Streamable HTTP server at `url`.
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, McpGatewayValue>,
    },
}

/// Which threads may use a server. Every list that is set must include the thread; an unset list
/// allows any. Project Coordinators and threads another machine started never use gateway servers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<ProjectId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threads: Option<Vec<ThreadId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harnesses: Option<Vec<ProviderKind>>,
}

impl McpGatewayScope {
    pub fn includes(&self, project_id: ProjectId, thread_id: ThreadId, harness: ProviderKind) -> bool {
        self.projects.as_ref().is_none_or(|projects| projects.contains(&project_id))
            && self.threads.as_ref().is_none_or(|threads| threads.contains(&thread_id))
            && self.harnesses.as_ref().is_none_or(|harnesses| harnesses.contains(&harness))
    }
}

/// One configured server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayServer {
    pub name: String,
    /// A server that is off is never started and never offered.
    #[serde(default = "enabled_default")]
    pub enabled: bool,
    pub transport: McpGatewayTransport,
    #[serde(default)]
    pub scope: McpGatewayScope,
    /// One process for every thread, or one per thread. `auto` (the default, left out when
    /// stored) runs a browser-driving local server once per thread and everything else once.
    #[serde(default, skip_serializing_if = "McpGatewayProcess::is_auto")]
    pub process: McpGatewayProcess,
    /// Keep a local server's process running while no thread uses it (#834). Left out (false),
    /// a local server with no call in flight that no thread has used for a quiet period is
    /// stopped, and the next session or call starts it again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keep_running: bool,
}

fn enabled_default() -> bool {
    true
}

/// How many processes a local server runs (#853).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum McpGatewayProcess {
    /// `per_thread` for a server recognised as driving a browser, `shared` for any other.
    #[default]
    Auto,
    /// One process every thread uses.
    Shared,
    /// A process of its own for each thread, stopped when the thread's session ends. A browser
    /// server started this way keeps its profile, tabs and sign-ins to that thread.
    PerThread,
}

impl McpGatewayProcess {
    pub fn is_auto(&self) -> bool {
        *self == Self::Auto
    }
}

/// Command and package names of local servers that drive a browser, compared without case.
const BROWSER_SERVERS: &[&str] = &[
    "@playwright/mcp",
    "playwright-mcp",
    "mcp-server-playwright",
    "chrome-devtools-mcp",
    "@modelcontextprotocol/server-puppeteer",
    "puppeteer-mcp",
    "@browsermcp/mcp",
    "@browserbasehq/mcp",
    "mcp-server-browserbase",
    "browser-use",
    "mcp-selenium",
];

impl McpGatewayServer {
    /// Whether this is a local server recognised, by its command or package name, as driving a browser.
    pub fn drives_browser(&self) -> bool {
        let McpGatewayTransport::Stdio { command, args, .. } = &self.transport else { return false };
        std::iter::once(command).chain(args).any(|word| {
            let word = word.to_lowercase();
            BROWSER_SERVERS.iter().any(|name| word == *name || word.starts_with(&format!("{name}@")) || word.ends_with(&format!("/{name}")))
        })
    }

    /// Whether each thread gets a process of its own. Only a local server can: an HTTP server is one
    /// remote endpoint, whatever is asked.
    pub fn per_thread(&self) -> bool {
        matches!(self.transport, McpGatewayTransport::Stdio { .. })
            && match self.process {
                McpGatewayProcess::Auto => self.drives_browser(),
                McpGatewayProcess::Shared => false,
                McpGatewayProcess::PerThread => true,
            }
    }
}

/// Where a server stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum McpGatewayServerState {
    /// Connected and listing its tools.
    Connected,
    /// The server refused the daemon's credentials (HTTP 401). Sign-in through the gateway is not
    /// supported yet: give it a secret header instead.
    NeedsSignIn,
    /// Could not be started or reached, or broke the protocol. `problem` says why.
    Failed,
    /// Configured and allowed, but not started yet: it starts when a thread needs it or on a check.
    NotRunning,
    /// The server or the whole gateway is off.
    Off,
    #[default]
    Unknown,
}

/// A server's status, as the last start or check left it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayServerStatus {
    pub state: McpGatewayServerState,
    /// What went wrong and what to do about it, in a sentence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    /// The tools the server lists, by their own names.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<String>,
    /// Tools left out of agents' lists: bad names or schemas, or over the per-session limit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub omitted_tools: Vec<String>,
    /// Secret values the configuration names but the secret store does not hold.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_secrets: Vec<String>,
    /// Environment variables the configuration references as `${NAME}` (with no default) that
    /// are not set for the daemon. The server is not started while any are missing, rather
    /// than starting with the reference silently replaced by empty text.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_variables: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<DateTime<Utc>>,
    /// The server was stopped because no thread used it for a quiet period (#834). It starts again
    /// when a session or call needs it. Only with `state` `not_running`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped_idle: bool,
}

/// A server with its status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayServerView {
    pub server: McpGatewayServer,
    pub status: McpGatewayServerStatus,
    /// The process mode in effect: `server.process` with `auto` decided (`McpGatewayServer::per_thread`).
    #[serde(default)]
    pub per_thread: bool,
}

/// The gateway of one machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayView {
    /// Off by default. While off, no server is started and no thread sees a gateway tool.
    pub enabled: bool,
    pub servers: Vec<McpGatewayServerView>,
    pub max_servers: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewaySetEnabledParams {
    pub enabled: bool,
}

/// Add or replace a server. `previous_name` renames: the server saved under that name is replaced and
/// its stored secrets move with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewaySaveServerParams {
    pub server: McpGatewayServer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_name: Option<String>,
    /// Adding a server found in an agent's own settings: a secret value left empty is copied from
    /// that agent's config, which no client ever reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub found: Option<McpGatewayFoundRef>,
}

/// A server found in an agent's own settings on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayFoundRef {
    pub harness: ProviderKind,
    pub name: String,
}

/// A server named in an agent's own settings, read without starting it. Every header and environment
/// value that is not a `${NAME}` reference comes back as a secret with no value; adding the server
/// with [`McpGatewaySaveServerParams::found`] copies those values inside the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayFoundServer {
    pub harness: ProviderKind,
    /// The name the agent's settings use, which may not be a valid gateway name.
    pub name: String,
    /// A ready-to-review server: a valid name, switched off, open to every thread.
    pub server: McpGatewayServer,
    /// A server with the same name or the same command or address is already set up.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub added: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayFoundResult {
    pub servers: Vec<McpGatewayFoundServer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayServerRef {
    pub name: String,
}

/// A tool call the gateway ran or is running. Arguments and results are never kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpGatewayOperation {
    pub id: uuid::Uuid,
    pub server: String,
    pub tool: String,
    pub thread_id: ThreadId,
    pub state: McpGatewayOperationState,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
    /// Why it failed or was interrupted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpGatewayOperationState {
    Running,
    Completed,
    Failed,
    /// The daemon stopped while the call ran. Koko never runs it again by itself; whether the server
    /// acted on it is unknown.
    Interrupted,
}

impl McpGatewayOperationState {
    pub fn as_str(self) -> &'static str {
        match self {
            McpGatewayOperationState::Running => "running",
            McpGatewayOperationState::Completed => "completed",
            McpGatewayOperationState::Failed => "failed",
            McpGatewayOperationState::Interrupted => "interrupted",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "running" => McpGatewayOperationState::Running,
            "completed" => McpGatewayOperationState::Completed,
            "failed" => McpGatewayOperationState::Failed,
            "interrupted" => McpGatewayOperationState::Interrupted,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayOperationsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// At most this many, newest first (default 50, at most 500).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
pub struct McpGatewayOperationsResult {
    pub operations: Vec<McpGatewayOperation>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_names_follow_the_wire_contract() {
        for good in ["github", "a", "linear-2", "my_tools", &"a".repeat(48)] {
            assert!(mcp_gateway_valid_server_name(good), "{good}");
        }
        for bad in ["", "GitHub", "1abc", "koko", "kokoro", "a__b", "a b", "a.b", "trail_", &"a".repeat(49)] {
            assert!(!mcp_gateway_valid_server_name(bad), "{bad}");
        }
    }

    #[test]
    fn an_unset_scope_list_allows_any_and_a_set_one_must_match() {
        let (project, thread) = (uuid::Uuid::now_v7(), uuid::Uuid::now_v7());
        assert!(McpGatewayScope::default().includes(project, thread, ProviderKind::Codex));
        let scope = McpGatewayScope { projects: Some(vec![project]), threads: None, harnesses: Some(vec![ProviderKind::ClaudeCode]) };
        assert!(scope.includes(project, thread, ProviderKind::ClaudeCode));
        assert!(!scope.includes(project, thread, ProviderKind::Codex));
        assert!(!scope.includes(uuid::Uuid::now_v7(), thread, ProviderKind::ClaudeCode));
        let none = McpGatewayScope { projects: Some(vec![]), ..Default::default() };
        assert!(!none.includes(project, thread, ProviderKind::ClaudeCode), "an empty list allows nobody");
    }

    #[test]
    fn a_secret_value_is_marked_and_a_plain_one_is_not() {
        assert_eq!(serde_json::to_value(McpGatewayValue::plain("x")).unwrap(), serde_json::json!({"value":"x"}));
        assert_eq!(serde_json::to_value(McpGatewayValue { value: None, secret: true }).unwrap(), serde_json::json!({"secret":true}));
    }
}
