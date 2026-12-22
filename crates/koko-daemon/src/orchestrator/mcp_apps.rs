//! MCP Apps in threads (T3 Code's `McpAppSnapshot` and `McpAppRequests`): the snapshot an app tool call leaves, and the
//! requests its page makes through the thread's live session. Requests never start a session: an app's view must not
//! spend provider turns, so a stopped thread's app says so instead.
use std::sync::Arc;

use anyhow::{Result, anyhow, bail};
use koko_protocol::*;
use serde_json::Value;

use super::{LiveSession, Orchestrator};
use crate::mcp_apps::{CAPTURE_TIMEOUT, REQUEST_TIMEOUT};

/// Why an app request failed, worded for the person (the page shows it, and the card when the session is gone).
pub(crate) const SESSION_STOPPED: &str = "The agent's session has ended. Send a message in this thread to use the app again.";

impl Orchestrator {
    /// Read the app's document through the session that ran the tool and keep it with the thread. A failed or slow read
    /// leaves the plain tool row.
    pub(super) fn capture_mcp_app(
        &self,
        thread_id: ThreadId,
        live: Arc<LiveSession>,
        tool_call_id: String,
        server: String,
        tool: String,
        resource_uri: String,
    ) {
        if self.subagent_holds_call(thread_id, &tool_call_id) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let read = match tokio::time::timeout(CAPTURE_TIMEOUT, live.session.mcp_app_read(&server, &resource_uri)).await {
                Ok(Ok(read)) => read,
                Ok(Err(error)) => {
                    tracing::warn!(%thread_id, %server, %error, "could not read an MCP app; showing a plain tool row");
                    return;
                }
                Err(_) => {
                    tracing::warn!(%thread_id, %server, "reading an MCP app took over 20 s; showing a plain tool row");
                    return;
                }
            };
            let (app, html) = match crate::mcp_apps::snapshot(&server, &tool, &resource_uri, &read) {
                Ok(Some(found)) => found,
                Ok(None) => return,
                Err(error) => {
                    tracing::warn!(%thread_id, %server, %error, "MCP app document refused; showing a plain tool row");
                    return;
                }
            };
            let events = this.inner.events.clone();
            if let Err(error) = this.inner.store.mcp_app_attach_publishing(thread_id, &tool_call_id, &app, &html, |event| {
                let _ = events.send(event.clone());
            }) {
                tracing::warn!(%thread_id, %error, "could not keep an MCP app snapshot");
            }
        });
    }

    /// The app a tool call opened and the thread's live session.
    async fn mcp_app_session(&self, thread_id: ThreadId, tool_call_id: &str) -> Result<(McpApp, Arc<LiveSession>)> {
        let app = self.inner.store.mcp_app_for_call(thread_id, tool_call_id)?.ok_or_else(|| anyhow!("This tool call has no app."))?;
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned().ok_or_else(|| anyhow!(SESSION_STOPPED))?;
        if live.stop_cleanup.load(std::sync::atomic::Ordering::Relaxed) {
            bail!(SESSION_STOPPED);
        }
        Ok((app, live))
    }

    async fn mcp_app_find_tool(app: &McpApp, live: &LiveSession, name: &str) -> Result<Option<Value>> {
        let tools = tokio::time::timeout(REQUEST_TIMEOUT, live.session.mcp_app_tools(&app.server))
            .await
            .map_err(|_| anyhow!("The app's server didn't answer."))??;
        Ok(tools.into_iter().find(|tool| tool.get("name").and_then(Value::as_str) == Some(name)))
    }

    pub(crate) fn mcp_app_frame(&self, params: methods::McpAppFrameParams) -> Result<methods::ArtifactPreviewResult> {
        let app = self
            .inner
            .store
            .mcp_app_for_call(params.thread_id, &params.tool_call_id)?
            .ok_or_else(|| anyhow!("This tool call has no app."))?;
        let stored = self
            .inner
            .store
            .visual_read(params.thread_id, app.id)?
            .ok_or_else(|| anyhow!("This app's page is no longer in this thread."))?;
        crate::visuals::issue_document(params.thread_id, crate::mcp_apps::served_document(&stored), crate::mcp_apps::frame_policy(&app))
    }

    pub(crate) async fn mcp_app_tool(&self, params: methods::McpAppToolParams) -> Result<methods::McpAppToolInfo> {
        let (app, live) = self.mcp_app_session(params.thread_id, &params.tool_call_id).await?;
        let tool = Self::mcp_app_find_tool(&app, &live, &params.name).await?;
        let meta = tool.as_ref().and_then(|tool| tool.get("_meta")).cloned().unwrap_or(Value::Null);
        Ok(methods::McpAppToolInfo {
            callable: tool.is_some() && koko_drivers::mcp_apps::tool_callable_by_app(&meta),
            read_only: tool.as_ref().and_then(|tool| tool.pointer("/annotations/readOnlyHint")).and_then(Value::as_bool) == Some(true),
            title: tool.as_ref().and_then(|tool| tool.pointer("/annotations/title")).and_then(Value::as_str).map(str::to_owned),
            tool,
        })
    }

    /// The spec's visibility rule is enforced here, not in the page's host: a tool without `"app"` is refused.
    pub(crate) async fn mcp_app_call(&self, params: methods::McpAppCallParams) -> Result<Value> {
        let (app, live) = self.mcp_app_session(params.thread_id, &params.tool_call_id).await?;
        let tool = Self::mcp_app_find_tool(&app, &live, &params.name).await?;
        mcp_app_callable(tool.as_ref())?;
        let arguments = if params.arguments.is_null() { Value::Object(Default::default()) } else { params.arguments };
        if !arguments.is_object() {
            bail!("Tool arguments must be an object.");
        }
        live.touch();
        tokio::time::timeout(REQUEST_TIMEOUT, live.session.mcp_app_call(&app.server, &params.name, arguments))
            .await
            .map_err(|_| anyhow!("The tool didn't answer in 2 minutes."))?
            .map_err(Into::into)
    }

    pub(crate) async fn mcp_app_read(&self, params: methods::McpAppReadParams) -> Result<Value> {
        let (app, live) = self.mcp_app_session(params.thread_id, &params.tool_call_id).await?;
        live.touch();
        tokio::time::timeout(REQUEST_TIMEOUT, live.session.mcp_app_read(&app.server, &params.uri))
            .await
            .map_err(|_| anyhow!("The app's server didn't answer."))?
            .map_err(Into::into)
    }

    /// A turn ended: the app notes its messages carried count as delivered to its session only if it `completed`.
    pub(super) fn mcp_context_turn_ended(&self, thread: &Thread, live: &LiveSession, completed: bool) {
        let offered = live.mcp_context_offered.lock().unwrap_or_else(|poison| poison.into_inner()).take();
        if let (true, Some(offered), Some(session)) = (completed, offered, thread.provider_session_id.as_deref())
            && let Err(error) = self.inner.store.mcp_app_context_delivered(thread.id, session, &offered)
        {
            tracing::warn!(thread_id = %thread.id, %error, "could not record delivered MCP app context");
        }
    }

    /// Kept with the thread (T3 stores it in SQLite) and sent with its provider turns until the session has it.
    pub(crate) fn mcp_app_context(&self, params: methods::McpAppContextParams) -> Result<()> {
        let app = self
            .inner
            .store
            .mcp_app_for_call(params.thread_id, &params.tool_call_id)?
            .ok_or_else(|| anyhow!("This tool call has no app."))?;
        let text = crate::mcp_apps::context_text(params.content.as_deref(), params.structured_content.as_ref())?;
        self.inner.store.mcp_app_context_set(params.thread_id, &params.tool_call_id, &app.server, &app.tool, &text)
    }
}

/// A tool an app may call: it exists on the app's server and its `_meta.ui.visibility` includes `"app"` (or is unset).
fn mcp_app_callable(tool: Option<&Value>) -> Result<()> {
    let Some(tool) = tool else { bail!("The app's server has no tool by that name.") };
    if !koko_drivers::mcp_apps::tool_callable_by_app(tool.get("_meta").unwrap_or(&Value::Null)) {
        bail!("This app can't call that tool.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tools_hidden_from_the_app_are_refused() {
        assert!(mcp_app_callable(Some(&json!({"name":"get","_meta":{"ui":{"visibility":["model","app"]}}}))).is_ok());
        assert!(mcp_app_callable(Some(&json!({"name":"plain"}))).is_ok(), "no visibility: both may call it");
        let hidden = mcp_app_callable(Some(&json!({"name":"secret","_meta":{"ui":{"visibility":["model"]}}})));
        assert_eq!(hidden.unwrap_err().to_string(), "This app can't call that tool.");
        assert!(mcp_app_callable(None).is_err(), "an unknown tool is refused, not passed through");
    }
}
