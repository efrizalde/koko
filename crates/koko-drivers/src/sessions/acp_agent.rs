//! The saved sessions of an ACP agent, and of Grok Build, which speaks the same protocol: read the way T3 Code reads them: `initialize`, then `session/list` pages,
//! and the replay `session/load` sends as the history. Never `session/new`.
//!
//! Only an agent that advertises both `sessionCapabilities.list` and `loadSession` lists anything: Koko
//! reopens an imported thread with `session/load`, so a session it could not reopen is not offered. The
//! agent's own requests are refused (`ReadRpc`) and no MCP server is passed, so reading runs nothing.

use super::*;
use crate::acp_agent::{Launch, agent_command, probe};

/// What a replayed image becomes in the imported history.
const IMAGE_NOTE: &str = "[Image from the original session]";

/// One running agent, after `initialize`.
struct Agent {
    kind: ProviderKind,
    rpc: ReadRpc,
    name: String,
    /// It lists sessions and can load them.
    importable: bool,
}

/// The agent's process and its name as people read it.
fn command(kind: ProviderKind, context: &ProbeContext) -> Result<(Command, String)> {
    if kind == ProviderKind::GrokBuild {
        let bin = crate::binary::resolve(kind, context.binary.as_ref())?;
        let args = ["--no-auto-update", "agent", "stdio"];
        return Ok((crate::grok::agent_command(&bin, &args, &context.env), kind.display_name().into()));
    }
    let launch = Launch::from_env(&context.env).ok_or_else(|| DriverError::Unsupported("Add an ACP agent in Settings → Agents.".into()))?;
    let bin = launch.resolve_program(context.env.get("PATH").map(String::as_str))?;
    Ok((agent_command(&launch, &bin, &context.env), launch.name))
}

async fn connect(kind: ProviderKind, context: &ProbeContext) -> Result<Agent> {
    let (mut cmd, name) = command(kind, context)?;
    cmd.current_dir(context.cwd.clone().unwrap_or_else(std::env::temp_dir));
    let mut rpc = ReadRpc::spawn_acp(cmd)?;
    let (init, _) = rpc
        .call(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"koko","version":env!("CARGO_PKG_VERSION")}}),
        )
        .await?;
    let capabilities = probe::capabilities(&init);
    Ok(Agent { kind, rpc, name, importable: capabilities.list_sessions && capabilities.load_session })
}

fn summary(kind: ProviderKind, value: &Value) -> Option<SavedSession> {
    let id = value["sessionId"].as_str().filter(|id| !id.is_empty() && id.len() <= 1024)?;
    let cwd = value["cwd"].as_str().filter(|cwd| !cwd.is_empty() && cwd.len() <= 4096)?;
    Some(SavedSession {
        provider: kind,
        id: id.into(),
        title: title(value["title"].as_str().unwrap_or("Untitled session")),
        cwd: cwd.into(),
        updated_at: timestamp(&value["updatedAt"]).unwrap_or_else(Utc::now),
        model: None,
        thread_id: None,
    })
}

/// One native page. `cwd` and `cursor` are sent only when set: ACP makes both optional.
async fn page(agent: &mut Agent, context: &ProbeContext, cursor: Option<&str>) -> Result<SessionsListResult> {
    let mut params = json!({});
    if let Some(cwd) = &context.cwd {
        params["cwd"] = json!(cwd);
    }
    if let Some(cursor) = cursor {
        params["cursor"] = json!(cursor);
    }
    let (value, _) = agent.rpc.call("session/list", params).await?;
    Ok(SessionsListResult {
        sessions: value["sessions"].as_array().into_iter().flatten().filter_map(|session| summary(agent.kind, session)).collect(),
        next_cursor: value["nextCursor"].as_str().filter(|cursor| !cursor.is_empty()).map(str::to_string),
    })
}

/// The history `session/load` replays. An agent may replay and leave the load unanswered; a quiet replay ends it.
async fn load(agent: &mut Agent, session: SavedSession) -> Result<SessionHistory> {
    let params = json!({"sessionId":session.id,"cwd":session.cwd,"mcpServers":[]});
    let (_, updates) = agent.rpc.call_until("session/load", params, crate::acp::LOAD_TIMEOUT, Some(crate::acp::LOAD_REPLAY_IDLE)).await?;
    Ok(super::cursor_acp::parse_replay(session, updates, IMAGE_NOTE))
}

fn cannot_reopen(agent: &Agent) -> DriverError {
    DriverError::Unsupported(format!("{} can't reopen saved conversations, so they can't be imported.", agent.name))
}

/// The listing entry for `id`, paging until it turns up.
async fn find(agent: &mut Agent, context: &ProbeContext, id: &str) -> Result<SavedSession> {
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let result = page(agent, context, cursor.as_deref()).await?;
        if let Some(session) = result.sessions.into_iter().find(|s| s.id == id) {
            return Ok(session);
        }
        cursor = result.next_cursor;
        if cursor.as_ref().is_none_or(|cursor| !seen.insert(cursor.clone())) {
            return Err(DriverError::Protocol(format!("{} no longer lists this session. Scan again and retry.", agent.name)));
        }
    }
}

pub(super) async fn list(kind: ProviderKind, context: &ProbeContext, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
    let mut agent = connect(kind, context).await?;
    if !agent.importable {
        return Ok(SessionsListResult { sessions: vec![], next_cursor: None });
    }
    let mut cursor = cursor.map(str::to_string);
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let result = page(&mut agent, context, cursor.as_deref()).await?;
        sessions.extend(result.sessions.into_iter().filter(|s| matches_query(s, query)));
        cursor = result.next_cursor;
        if sessions.len() >= PAGE_SIZE || cursor.as_ref().is_none_or(|next| !seen.insert(next.clone())) {
            break;
        }
    }
    Ok(SessionsListResult { sessions, next_cursor: cursor })
}

pub(super) async fn read(kind: ProviderKind, context: &ProbeContext, id: &str) -> Result<SessionHistory> {
    let mut agent = connect(kind, context).await?;
    if !agent.importable {
        return Err(cannot_reopen(&agent));
    }
    let session = find(&mut agent, context, id).await?;
    load(&mut agent, session).await
}

/// One agent process for a whole scan or import, started on the first call.
pub(super) struct Reader {
    kind: ProviderKind,
    context: ProbeContext,
    agent: Option<Agent>,
    /// What each listed session's entry said, so a read needs no second listing.
    listed: HashMap<String, SavedSession>,
}

impl Reader {
    pub(super) fn new(kind: ProviderKind, context: &ProbeContext) -> Self {
        Self { kind, context: context.clone(), agent: None, listed: HashMap::new() }
    }

    async fn agent(&mut self) -> Result<&mut Agent> {
        if self.agent.is_none() {
            self.agent = Some(connect(self.kind, &self.context).await?);
        }
        Ok(self.agent.as_mut().expect("connected above"))
    }
}

#[async_trait::async_trait]
impl SessionReader for Reader {
    async fn list_page(&mut self, cursor: Option<&str>) -> Result<SessionsListResult> {
        let context = self.context.clone();
        let agent = self.agent().await?;
        if !agent.importable {
            return Ok(SessionsListResult { sessions: vec![], next_cursor: None });
        }
        let result = page(agent, &context, cursor).await?;
        self.listed.extend(result.sessions.iter().map(|session| (session.id.clone(), session.clone())));
        Ok(result)
    }

    async fn read(&mut self, id: &str) -> Result<SessionHistory> {
        let context = self.context.clone();
        let known = self.listed.get(id).cloned();
        let agent = self.agent().await?;
        if !agent.importable {
            return Err(cannot_reopen(agent));
        }
        let session = match known {
            Some(session) => session,
            None => find(agent, &context, id).await?,
        };
        let result = load(agent, session).await;
        // A dead agent is started again for the next session.
        if matches!(result, Err(DriverError::ProcessExited(_) | DriverError::Io(_))) {
            self.agent = None;
        }
        result
    }

    async fn close(self: Box<Self>) {}
}
