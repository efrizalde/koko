//! Muse Code's saved sessions, read from a `muse serve` that can change nothing: `session/list` for the list and
//! `view/page` for a session's history. Neither loads the session nor starts a turn.

use super::*;
use crate::muse::history_items;

/// The most view events one page may carry (the protocol's own bound).
const VIEW_PAGE: usize = 1000;

async fn connect(context: &ProbeContext) -> Result<ReadRpc> {
    let bin = crate::binary::resolve(ProviderKind::Muse, context.binary.as_ref())?;
    let mut command = crate::muse::command(&bin, &context.env);
    command.args(["serve", "--disable-shell", "--disable-write"]);
    command.current_dir(context.cwd.clone().unwrap_or_else(std::env::temp_dir));
    let mut rpc = ReadRpc::spawn(command)?;
    rpc.call("initialize", json!({ "clientInfo": { "name": "koko", "version": env!("CARGO_PKG_VERSION") } })).await?;
    rpc.child.write(&json!({ "jsonrpc": "2.0", "method": "initialized" })).await?;
    Ok(rpc)
}

/// A session a person started. A subagent's own session is part of its parent's.
fn summary(value: &Value) -> Option<SavedSession> {
    if value["kind"].as_str().is_some_and(|kind| kind != "root") {
        return None;
    }
    let id = value["sessionId"].as_str().filter(|id| !id.is_empty() && id.len() <= 1024)?;
    let cwd = value["workspaceRoot"].as_str().filter(|cwd| !cwd.is_empty() && cwd.len() <= 4096)?;
    let named = ["name", "title", "firstUserPrompt"].into_iter().find_map(|key| value[key].as_str().filter(|text| !text.trim().is_empty()));
    Some(SavedSession {
        provider: ProviderKind::Muse,
        id: id.into(),
        title: title(named.unwrap_or("Untitled session")),
        cwd: cwd.strip_prefix(r"\\?\").unwrap_or(cwd).into(),
        updated_at: timestamp(&value["updatedAt"]).unwrap_or_else(Utc::now),
        model: value["modelId"].as_str().map(str::to_string),
        thread_id: None,
    })
}

async fn page(rpc: &mut ReadRpc, context: &ProbeContext, cursor: Option<&str>) -> Result<SessionsListResult> {
    let mut params = json!({ "limit": PAGE_SIZE });
    if let Some(cwd) = &context.cwd {
        params["workspaceRoot"] = json!(crate::muse::plain_root(cwd));
    }
    if let Some(cursor) = cursor {
        params["cursor"] = json!(cursor);
    }
    let (value, _) = rpc.call("session/list", params).await?;
    Ok(SessionsListResult {
        sessions: value["sessions"].as_array().into_iter().flatten().filter_map(summary).collect(),
        next_cursor: value["nextCursor"].as_str().filter(|cursor| !cursor.is_empty()).map(str::to_string),
    })
}

pub(super) async fn list(context: &ProbeContext, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
    let mut rpc = connect(context).await?;
    let mut cursor = cursor.map(str::to_string);
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let result = page(&mut rpc, context, cursor.as_deref()).await?;
        sessions.extend(result.sessions.into_iter().filter(|session| matches_query(session, query)));
        cursor = result.next_cursor;
        if sessions.len() >= PAGE_SIZE || cursor.as_ref().is_none_or(|next| !seen.insert(next.clone())) {
            return Ok(SessionsListResult { sessions, next_cursor: cursor });
        }
    }
}

pub(super) async fn read(context: &ProbeContext, id: &str) -> Result<SessionHistory> {
    read_with(&mut connect(context).await?, id).await
}

async fn read_with(rpc: &mut ReadRpc, id: &str) -> Result<SessionHistory> {
    let (value, _) = rpc.call("session/read", json!({ "sessionId": id, "excludeItems": true })).await?;
    let session = summary(&value["session"]).ok_or_else(|| DriverError::Protocol("Choose a saved Muse Code conversation.".into()))?;
    let mut history = History::default();
    let mut cursor: Option<String> = None;
    let mut seen = HashSet::new();
    let mut bytes = 0;
    loop {
        let mut params = json!({ "sessionId": id, "limit": VIEW_PAGE });
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let (page, _) = rpc.call("view/page", params).await?;
        bytes += page.to_string().len() as u64;
        if bytes > MAX_HISTORY_BYTES {
            return Err(DriverError::Unsupported(
                "Session history exceeds the 64 MB import limit. Fork a shorter conversation and try again.".into(),
            ));
        }
        for event in page["events"].as_array().into_iter().flatten() {
            record(&mut history, &session, event);
        }
        cursor = page["nextCursor"].as_str().map(str::to_string);
        if cursor.as_ref().is_none_or(|cursor| !seen.insert(cursor.clone())) {
            return Ok(history.finish(session));
        }
    }
}

pub(super) fn record(history: &mut History, session: &SavedSession, event: &Value) {
    let params = &event["params"];
    match event["method"].as_str() {
        Some("item/completed") => {
            let item = &params["item"];
            let at = timestamp(&item["recordedAt"]).unwrap_or(session.updated_at);
            let text = || item["displayText"].as_str().or_else(|| item["text"].as_str()).unwrap_or_default();
            match item["kind"].as_str() {
                Some("userMessage") => history.user(at, UserMessage::text(text())),
                Some("agentMessage") => history.assistant(at, text().into(), None),
                Some("reasoning") => {
                    let summary: Vec<&str> = item["summary"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                    history.assistant(at, String::new(), Some(summary.join("\n\n")));
                }
                Some("compaction") => history.notice(at, "Conversation compacted in Muse Code.".into()),
                Some("toolCall" | "userShell") => {
                    if let Some((name, input, output, is_error)) = history_items(item) {
                        let id = item["itemId"].as_str().unwrap_or("imported-tool");
                        history.tool(at, id, &name, input);
                        history.result(at, id, output, is_error);
                    }
                }
                _ => {}
            }
        }
        Some("turn/completed") => history.end(match params["terminal"].as_str() {
            Some("failed") => StopReason::Error,
            Some("cancelled") => StopReason::Interrupted,
            _ => StopReason::Completed,
        }),
        _ => {}
    }
}

/// One host for a whole scan or import, started on the first call.
pub(super) struct Reader {
    context: ProbeContext,
    rpc: Option<ReadRpc>,
}

impl Reader {
    pub(super) fn new(context: &ProbeContext) -> Self {
        Self { context: context.clone(), rpc: None }
    }

    async fn rpc(&mut self) -> Result<&mut ReadRpc> {
        let rpc = match self.rpc.take() {
            Some(rpc) => rpc,
            None => connect(&self.context).await?,
        };
        Ok(self.rpc.insert(rpc))
    }
}

#[async_trait::async_trait]
impl SessionReader for Reader {
    async fn list_page(&mut self, cursor: Option<&str>) -> Result<SessionsListResult> {
        let context = self.context.clone();
        page(self.rpc().await?, &context, cursor).await
    }

    async fn read(&mut self, id: &str) -> Result<SessionHistory> {
        let read = read_with(self.rpc().await?, id).await;
        // A dead host is started again for the next session.
        if matches!(read, Err(DriverError::ProcessExited(_) | DriverError::Io(_))) {
            self.rpc = None;
        }
        read
    }

    async fn close(self: Box<Self>) {}
}
