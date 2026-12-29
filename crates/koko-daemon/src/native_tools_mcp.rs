//! Session-scoped native tool transport. This endpoint never authenticates a
//! normal Koko client token and never accepts a caller-selected identity.
//!
//! JSON-response Streamable HTTP supports the legacy initialize lifecycle and
//! the per-request 2026-07-28 lifecycle. Provider sessions own capability
//! lifetime; no independent MCP session IDs or resumable streams are issued.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{Result, ensure};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use koko_drivers::{NativeToolBridge, NativeToolDefinition, NativeToolRestrictions};
use koko_protocol::ThreadId;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::state::AppState;

const CURRENT_VERSION: &str = "2026-07-28";
const LEGACY_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED_VERSIONS: &[&str] = &[CURRENT_VERSION, "2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_SESSIONS: usize = 1024;
const MAX_REQUEST_BYTES: usize = 1024 * 1024;
/// Room for one computer-use screenshot; text results stay under MAX_TEXT_BYTES.
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 256 * 1024;

#[derive(Clone, Default)]
pub(crate) struct NativeToolsGateway {
    sessions: Arc<Mutex<HashMap<String, Arc<NativeToolSession>>>>,
    /// `koko askpass` capabilities, one per agent session (see `askpass.rs`).
    askpass: Arc<Mutex<HashMap<String, AskpassSession>>>,
    /// `koko open-url` capabilities, one per agent session (see `browser_open.rs`).
    browser: Arc<Mutex<HashMap<String, AskpassSession>>>,
    endpoint: Arc<RwLock<Option<String>>>,
}

#[derive(Clone, Copy)]
struct AskpassSession {
    thread_id: ThreadId,
    session_instance_id: Uuid,
}

struct NativeToolSession {
    thread_id: ThreadId,
    session_instance_id: Uuid,
    tools: Vec<NativeToolDefinition>,
    instructions: Option<String>,
    permits: Semaphore,
}

impl NativeToolsGateway {
    pub(crate) fn set_endpoint(&self, mut addr: SocketAddr) {
        if addr.ip().is_unspecified() {
            addr.set_ip(if addr.is_ipv4() { std::net::Ipv4Addr::LOCALHOST.into() } else { std::net::Ipv6Addr::LOCALHOST.into() });
        }
        *self.endpoint.write().unwrap_or_else(|error| error.into_inner()) = Some(format!("http://{addr}/native-tools/mcp"));
    }

    /// Where this daemon answers on its own machine, e.g. `http://127.0.0.1:4199`.
    pub(crate) fn origin(&self) -> Option<String> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        endpoint.strip_suffix("/native-tools/mcp").map(str::to_owned)
    }

    #[cfg(test)]
    pub(crate) fn register(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        tools: Vec<NativeToolDefinition>,
        restrictions: NativeToolRestrictions,
    ) -> Result<NativeToolBridge> {
        self.register_coordinator(thread_id, session_instance_id, tools, restrictions, None, None)
    }

    pub(crate) fn register_coordinator(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        tools: Vec<NativeToolDefinition>,
        restrictions: NativeToolRestrictions,
        coordinator_instructions: Option<String>,
        guide: Option<String>,
    ) -> Result<NativeToolBridge> {
        let authorization = crate::auth::generate();
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone();
        let bridge = NativeToolBridge {
            // An ACP agent without HTTP MCP support can still reach these tools over stdio
            // (`koko mcp-bridge`); without a located CLI there is no fallback to offer.
            stdio_command: crate::askpass::find_cli(),
            server_name: "koko".into(),
            authorization: endpoint.as_ref().map(|_| authorization.clone()),
            endpoint,
            tools,
            restrictions,
            coordinator_instructions,
            guide,
        };
        bridge.validate()?;
        let mut sessions = self.sessions.lock().unwrap_or_else(|error| error.into_inner());
        // A replacement invalidates the previous session even if its process
        // finishes shutting down later. Revocation is keyed to the instance.
        let replacing = sessions.values().any(|session| session.thread_id == thread_id);
        ensure!(replacing || sessions.len() < MAX_SESSIONS, "Too many native tool sessions. Release an idle thread and retry.");
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(
            crate::auth::hash(&authorization),
            Arc::new(NativeToolSession {
                thread_id,
                session_instance_id,
                tools: bridge.tools().cloned().collect(),
                instructions: mcp_instructions(&bridge),
                permits: Semaphore::new(4),
            }),
        );
        Ok(bridge)
    }

    /// Issue the credential `koko askpass` uses in this session, and the
    /// address it calls. A replacement revokes the thread's earlier one.
    pub(crate) fn register_askpass(&self, thread_id: ThreadId, session_instance_id: Uuid) -> Option<(String, String)> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        let url = endpoint.strip_suffix("/mcp").map(|base| format!("{base}/askpass"))?;
        let token = crate::auth::generate();
        let mut sessions = self.askpass.lock().unwrap_or_else(|error| error.into_inner());
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(crate::auth::hash(&token), AskpassSession { thread_id, session_instance_id });
        Some((url, token))
    }

    /// Issue the credential `koko open-url` uses in this session, and the address it calls. A
    /// replacement revokes the thread's earlier one.
    pub(crate) fn register_browser(&self, thread_id: ThreadId, session_instance_id: Uuid) -> Option<(String, String)> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        let url = endpoint.strip_suffix("/mcp").map(|base| format!("{base}/browser"))?;
        let token = crate::auth::generate();
        let mut sessions = self.browser.lock().unwrap_or_else(|error| error.into_inner());
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(crate::auth::hash(&token), AskpassSession { thread_id, session_instance_id });
        Some((url, token))
    }

    fn authenticate_browser(&self, credential: &str) -> Option<AskpassSession> {
        if credential.len() > 256 {
            return None;
        }
        self.browser.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).copied()
    }

    fn authenticate_askpass(&self, credential: &str) -> Option<AskpassSession> {
        if credential.len() > 256 {
            return None;
        }
        self.askpass.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).copied()
    }

    pub(crate) fn revoke(&self, session_instance_id: Uuid) {
        self.browser
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
        self.askpass
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
        self.sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
    }

    fn authenticate(&self, credential: &str) -> Option<Arc<NativeToolSession>> {
        if credential.len() > 256 {
            return None;
        }
        self.sessions.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).cloned()
    }
}

/// Brief MCP metadata only. Do not copy this into provider prompts or user
/// messages; native-tool providers already receive the tool descriptions. A
/// lead's role and a thread's project brief reach the provider through its own
/// instructions channel, so repeating them here would only double their cost.
fn mcp_instructions(bridge: &NativeToolBridge) -> Option<String> {
    bridge.tools().next()?;
    let mut parts = vec!["Koko tools are scoped to this conversation and its permissions."];
    if bridge.has_tool("koko_thread_read") {
        parts.push("Read conversation references with koko_thread_read.");
    }
    if bridge.has_tool("koko_computer_act") {
        parts.push("Use and open apps on the user's Mac with koko_computer_apps, observe and act, not shell commands.");
    }
    if bridge.has_tool("koko_browser_open") {
        parts.push("Open and use web pages in a real browser with koko_browser_open, read and act, not shell commands.");
    }
    parts.push("See individual tool descriptions for details. Respect explicit plugin or provider-native choices.");
    Some(parts.join(" "))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/native-tools/mcp", post(handle))
        .route("/native-tools/askpass", post(handle_askpass))
        .route("/native-tools/browser", post(handle_browser))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

fn peer_addr(extensions: &axum::http::Extensions) -> Option<SocketAddr> {
    extensions.get::<axum::extract::ConnectInfo<SocketAddr>>().map(|info| info.0)
}

/// Session capabilities belong to an agent process on this machine: the same
/// route table is served on the remote-access listener and on non-loopback
/// binds, so a browser Origin or a non-loopback (or unknown) peer is refused
/// before the capability is even checked.
fn is_local_request(headers: &HeaderMap, peer: Option<SocketAddr>) -> bool {
    !headers.contains_key(header::ORIGIN) && peer.is_some_and(|peer| peer.ip().is_loopback())
}

/// `koko askpass`: one prompt from a command in an agent session. The reply
/// is `{"answer": ...}` or `{"cancelled": true, "message": ...}`; it is never
/// cached, logged or kept.
async fn handle_askpass(State(state): State<AppState>, extensions: axum::http::Extensions, headers: HeaderMap, body: Bytes) -> Response {
    // Loopback only: the Tailscale listener serves the same routes, and a prompt never comes from another machine.
    let peer = peer_addr(&extensions);
    if !is_local_request(&headers, peer) {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let credential =
        headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    let Some((session, credential)) =
        credential.and_then(|credential| Some((state.native_tools.authenticate_askpass(credential)?, credential)))
    else {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    };
    #[derive(serde::Deserialize)]
    struct Body {
        prompt: String,
        #[serde(default)]
        pid: u32,
    }
    let Ok(Body { prompt, pid }) = serde_json::from_slice::<Body>(&body) else {
        return no_store(StatusCode::BAD_REQUEST.into_response());
    };
    // The pid is the client's word: it must own this very connection, or any process with the token could borrow a real
    // sudo's helper to raise a card whose answer comes back to it.
    let owned = match peer {
        Some(peer) => tokio::task::spawn_blocking(move || crate::askpass::connection_owned_by(pid, peer)).await.unwrap_or(false),
        None => false,
    };
    let reply = if owned {
        state.orchestrator.ask_prompt(session.thread_id, session.session_instance_id, prompt, pid, credential.to_string()).await
    } else {
        crate::orchestrator::PromptReply::Cancelled(
            "Koko only shows a password prompt that sudo, ssh or git asked for. Run the real command (for example `sudo -A …`) instead."
                .into(),
        )
    };
    let value = match reply {
        crate::orchestrator::PromptReply::Answer(answer) => json!({ "answer": answer }),
        crate::orchestrator::PromptReply::Cancelled(message) => json!({ "cancelled": true, "message": message }),
    };
    no_store(Json(value).into_response())
}

/// `koko open-url`: a page a command in an agent session asked to open. Answers at once with
/// `{"status": "shown" | "duplicate" | "limited" | "refused", "message": ...}`; the page waits in the
/// thread for the user and is never opened here.
async fn handle_browser(State(state): State<AppState>, extensions: axum::http::Extensions, headers: HeaderMap, body: Bytes) -> Response {
    // Loopback only, like askpass: the Tailscale listener serves the same routes.
    let peer = peer_addr(&extensions);
    if !is_local_request(&headers, peer) {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let credential =
        headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    let Some(session) = credential.and_then(|credential| state.native_tools.authenticate_browser(credential)) else {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    };
    #[derive(serde::Deserialize)]
    struct Body {
        url: String,
        #[serde(default)]
        pid: u32,
        #[serde(default)]
        opener: Option<String>,
    }
    let Ok(Body { url, pid, opener }) = serde_json::from_slice::<Body>(&body) else {
        return no_store(StatusCode::BAD_REQUEST.into_response());
    };
    // The pid must own this very connection: the token alone, copied out of a session, is not enough.
    let owned = match peer {
        Some(peer) => tokio::task::spawn_blocking(move || crate::askpass::connection_owned_by(pid, peer)).await.unwrap_or(false),
        None => false,
    };
    if !owned {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let reply = state.orchestrator.request_browser_open(session.thread_id, session.session_instance_id, url, opener).await;
    no_store(Json(reply.to_json()).into_response())
}

fn authorize(
    gateway: &NativeToolsGateway,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
) -> std::result::Result<Arc<NativeToolSession>, StatusCode> {
    // Native provider clients connect over loopback and do not send browser
    // origins. No browser origin or remote peer is authorized to use this
    // endpoint, including the desktop WebView, even with a valid capability.
    if !is_local_request(headers, peer) {
        return Err(StatusCode::FORBIDDEN);
    }
    let credential = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    gateway.authenticate(credential).ok_or(StatusCode::UNAUTHORIZED)
}

async fn handle(State(state): State<AppState>, extensions: axum::http::Extensions, headers: HeaderMap, body: Bytes) -> Response {
    let session = match authorize(&state.native_tools, &headers, peer_addr(&extensions)) {
        Ok(session) => session,
        // The same quiet refusal the askpass and open-url helpers return.
        Err(StatusCode::FORBIDDEN) => return no_store(StatusCode::FORBIDDEN.into_response()),
        Err(status) => return no_store((status, "Native tool session is unavailable").into_response()),
    };
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("");
    if content_type.split(';').next().map(str::trim) != Some("application/json") {
        return no_store((StatusCode::UNSUPPORTED_MEDIA_TYPE, "Use application/json").into_response());
    }
    if headers.get(header::ACCEPT).and_then(|value| value.to_str().ok()).is_some_and(|accept| {
        !accept.split(',').any(|part| matches!(part.split(';').next().unwrap_or("").trim(), "application/json" | "application/*" | "*/*"))
    }) {
        return no_store((StatusCode::NOT_ACCEPTABLE, "This endpoint returns application/json").into_response());
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return rpc_error(None, -32700, "Invalid JSON", StatusCode::BAD_REQUEST),
    };
    // A null id is no id: the message cannot be answered either way.
    let id = request.get("id").filter(|id| !id.is_null()).cloned();
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || !request.is_object()
        || id.as_ref().is_some_and(|id| !(id.is_string() || id.is_i64() || id.is_u64()))
    {
        return rpc_error(None, -32600, "Invalid JSON-RPC request", StatusCode::BAD_REQUEST);
    }
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return rpc_error(id, -32600, "A method is required", StatusCode::BAD_REQUEST);
    };
    // Any client notification is accepted silently and never executes tools,
    // whatever its params look like: answering one (even with an error) can
    // make a harness drop this server before it lists tools. Cancellation of
    // a request does not cancel an already accepted durable assignment; that
    // has its own tool. Id-less requests are still refused.
    if id.is_none() {
        return if method.strip_prefix("notifications/").is_some_and(|name| !name.is_empty()) {
            no_store(StatusCode::ACCEPTED.into_response())
        } else {
            rpc_error(None, -32600, "This method requires a request ID", StatusCode::BAD_REQUEST)
        };
    }
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    if !params.is_object() {
        return rpc_error(id, -32602, "Parameters must be an object", StatusCode::BAD_REQUEST);
    }
    let modern = match request_version(&headers, method, &params) {
        Ok(modern) => modern,
        Err((-32022, message)) => {
            let requested = headers
                .get("mcp-protocol-version")
                .and_then(|value| value.to_str().ok())
                .or_else(|| params.pointer("/_meta/io.modelcontextprotocol~1protocolVersion").and_then(Value::as_str))
                .unwrap_or("");
            let mut body = json!({ "jsonrpc": "2.0", "error": {
                "code": -32022, "message": message, "data": { "supported": SUPPORTED_VERSIONS, "requested": requested },
            }});
            if let Some(id) = id {
                body["id"] = id;
            }
            return no_store((StatusCode::BAD_REQUEST, Json(body)).into_response());
        }
        Err((code, message)) => return rpc_error(id, code, message, StatusCode::BAD_REQUEST),
    };
    let result = match method {
        "initialize" => {
            let Some(requested) = params.get("protocolVersion").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "protocolVersion is required", StatusCode::BAD_REQUEST);
            };
            if !params.get("capabilities").is_some_and(Value::is_object)
                || params.pointer("/clientInfo/name").and_then(Value::as_str).is_none()
                || params.pointer("/clientInfo/version").and_then(Value::as_str).is_none()
            {
                return rpc_error(id, -32602, "capabilities and clientInfo are required", StatusCode::BAD_REQUEST);
            }
            let version = if LEGACY_VERSIONS.contains(&requested) { requested } else { LEGACY_VERSIONS[0] };
            let mut result =
                json!({ "protocolVersion": version, "capabilities": { "tools": { "listChanged": false } }, "serverInfo": server_info() });
            if let Some(instructions) = &session.instructions {
                result["instructions"] = json!(instructions);
            }
            result
        }
        "server/discover" => json!({
            "supportedVersions": SUPPORTED_VERSIONS,
            "capabilities": { "tools": { "listChanged": false } },
            "ttlMs": 0,
            "cacheScope": "private",
        }),
        "ping" => json!({}),
        "tools/list" => {
            if params.get("cursor").is_some_and(|value| !value.is_null()) {
                return rpc_error(id, -32602, "The tool catalog has no additional page", StatusCode::BAD_REQUEST);
            }
            let mut catalog = json!({ "tools": session.tools.iter().map(|tool| {
                let mut definition = json!({"name": tool.name, "description": tool.description, "inputSchema": tool.input_schema});
                if matches!(tool.name.as_str(), "koko_html_preview" | "koko_html_publish") {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"idempotentHint":tool.name == "koko_html_preview","openWorldHint":true});
                }
                if matches!(tool.name.as_str(), "koko_browser_read" | "koko_browser_screenshot") {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"openWorldHint":true});
                }
                if tool.name == "koko_preview_open" {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false});
                }
                definition
            }).collect::<Vec<_>>() });
            if modern {
                catalog["ttlMs"] = json!(0);
                catalog["cacheScope"] = json!("private");
            }
            catalog
        }
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "Tool name is required", StatusCode::BAD_REQUEST);
            };
            if !session.tools.iter().any(|tool| tool.name == name) {
                return rpc_error(id, -32602, "Tool is unavailable in this session", StatusCode::BAD_REQUEST);
            }
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if !arguments.is_object() {
                return rpc_error(id, -32602, "Tool arguments must be an object", StatusCode::BAD_REQUEST);
            }
            let Ok(_permit) = session.permits.try_acquire() else {
                return rpc_error(id, -32000, "Too many concurrent tool requests", StatusCode::TOO_MANY_REQUESTS);
            };
            let budget = crate::secrets::call_budget(name, &arguments)
                .or_else(|| crate::pick::call_budget(name, &arguments))
                .or_else(|| crate::lead_git::call_budget(name, &arguments))
                .or_else(|| crate::visuals::call_budget(name, &arguments))
                .or_else(|| crate::orchestrator::request_call_budget(name, &arguments))
                .or_else(|| crate::browser_use::BrowserUse::call_budget(name, &arguments))
                .or_else(|| crate::mcp_gateway::call_budget(name))
                .unwrap_or(Duration::from_secs(65));
            let response = tokio::time::timeout(
                budget,
                state.orchestrator.execute_native_app_tool_call(
                    session.thread_id,
                    session.session_instance_id,
                    &format!("mcp:{}", id.as_ref().expect("tools/call has a request id")),
                    name,
                    arguments,
                ),
            )
            .await;
            match response {
                Ok(Ok(value)) => content_result(crate::computer::content_blocks(&value)),
                Ok(Err(error)) => tool_result(bounded_text(&error.to_string(), 4096), true),
                Err(_) => tool_result("The tool request timed out. Inspect its operation ID before retrying.".into(), true),
            }
        }
        _ => return rpc_error(id, -32601, "Method is not supported", StatusCode::NOT_FOUND),
    };
    rpc_result(id.unwrap(), result, modern)
}

fn request_version(headers: &HeaderMap, method: &str, params: &Value) -> std::result::Result<bool, (i64, &'static str)> {
    let header_version = headers.get("mcp-protocol-version").and_then(|value| value.to_str().ok());
    let meta = params.get("_meta");
    let body_version = meta.and_then(|meta| meta.get("io.modelcontextprotocol/protocolVersion")).and_then(Value::as_str);
    let modern = header_version == Some(CURRENT_VERSION) || body_version == Some(CURRENT_VERSION) || method == "server/discover";
    if modern {
        if header_version != Some(CURRENT_VERSION) || body_version != Some(CURRENT_VERSION) {
            return Err((-32602, "Protocol version header and request metadata must agree"));
        }
        if !meta.and_then(|meta| meta.get("io.modelcontextprotocol/clientCapabilities")).is_some_and(Value::is_object) {
            return Err((-32602, "Client capabilities are required in request metadata"));
        }
        if headers.get("mcp-method").and_then(|value| value.to_str().ok()) != Some(method) {
            return Err((-32602, "Mcp-Method must match the request method"));
        }
        if method == "tools/call"
            && headers.get("mcp-name").and_then(|value| value.to_str().ok()) != params.get("name").and_then(Value::as_str)
        {
            return Err((-32602, "Mcp-Name must match the requested tool"));
        }
    } else if header_version.is_some_and(|version| !LEGACY_VERSIONS.contains(&version))
        || body_version.is_some_and(|version| !LEGACY_VERSIONS.contains(&version))
    {
        return Err((-32022, "Protocol version is not supported"));
    }
    Ok(modern)
}

fn tool_result(text: String, is_error: bool) -> Value {
    content_result_with(vec![json!({ "type": "text", "text": text })], is_error)
}

fn content_result(blocks: Vec<Value>) -> Value {
    content_result_with(blocks, false)
}

fn content_result_with(blocks: Vec<Value>, is_error: bool) -> Value {
    let text: usize = blocks.iter().filter_map(|block| block.get("text").and_then(Value::as_str)).map(str::len).sum();
    if text > MAX_TEXT_BYTES {
        return json!({ "isError": true, "content": [{ "type": "text", "text": "Tool result is too large. Narrow the request and retry." }] });
    }
    json!({ "isError": is_error, "content": blocks })
}

fn server_info() -> Value {
    json!({ "name": "Koko", "version": env!("CARGO_PKG_VERSION") })
}

fn rpc_result(id: Value, mut result: Value, modern: bool) -> Response {
    if modern {
        result["resultType"] = json!("complete");
        result["_meta"] = json!({ "io.modelcontextprotocol/serverInfo": server_info() });
    }
    let response = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    if response.to_string().len() > MAX_RESPONSE_BYTES {
        return rpc_error(
            response.get("id").cloned(),
            -32603,
            "Response is too large; narrow the request",
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    }
    no_store(Json(response).into_response())
}

fn rpc_error(id: Option<Value>, code: i64, message: &str, status: StatusCode) -> Response {
    let mut body = json!({ "jsonrpc": "2.0", "error": { "code": code, "message": message } });
    if let Some(id) = id {
        body["id"] = id;
    }
    if code == -32022 {
        body["error"]["data"] = json!({ "supported": SUPPORTED_VERSIONS });
    }
    no_store((status, Json(body)).into_response())
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn bounded_text(text: &str, limit: usize) -> String {
    // Byte budget, grapheme-safe cut: error text must not end inside a
    // cluster (flag, ZWJ sequence, combining marks).
    text[..koko_store::text::grapheme_floor(text, limit)].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extensions_for(peer: &str) -> axum::http::Extensions {
        let mut extensions = axum::http::Extensions::new();
        extensions.insert(axum::extract::ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
        extensions
    }

    #[test]
    fn bounded_text_never_splits_a_cluster() {
        for cluster in
            ["\u{1F1EF}\u{1F1F5}", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", "\u{1F44D}\u{1F3FD}", "e\u{0301}"]
        {
            let pad = "a".repeat(4095);
            let bounded = bounded_text(&format!("{pad}{cluster}tail"), 4096);
            assert!(bounded.len() <= 4096, "byte budget holds");
            assert_eq!(bounded, pad, "cluster {cluster:?} must not be split");
        }
        assert_eq!(bounded_text("short", 4096), "short");
    }

    #[tokio::test]
    async fn initialize_explains_effective_tools_before_discovery_without_widening_policy() {
        let root = std::env::temp_dir().join(format!("koko-mcp-routing-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        for allow_spawn in [true, false] {
            let tools = ["koko_thread_read", "koko_computer_act"]
                .into_iter()
                .map(|name| NativeToolDefinition { name: name.into(), description: name.into(), input_schema: json!({"type":"object"}) })
                .collect();
            let restrictions = NativeToolRestrictions {
                denied_tools: if allow_spawn { vec![] } else { vec!["koko_computer_act".into()] },
                ..Default::default()
            };
            let bridge = state.native_tools.register(Uuid::new_v4(), Uuid::new_v4(), tools, restrictions).unwrap();
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.as_deref().unwrap()).parse().unwrap());
            let response = handle(
                State(state.clone()),
                extensions_for("127.0.0.1:5000"),
                headers.clone(),
                Bytes::from(
                    json!({
                        "jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
                            "protocolVersion":"2025-11-25", "capabilities":{}, "clientInfo":{"name":"fixture","version":"1"}
                        }
                    })
                    .to_string(),
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            let instructions = body["result"]["instructions"].as_str().expect("MCP initialization must explain host routing");
            assert!(instructions.contains("koko_thread_read"));
            assert_eq!(instructions.contains("koko_computer_apps"), allow_spawn);
            assert!(instructions.len() <= 400, "MCP metadata should stay brief");
            assert!(!instructions.contains(bridge.authorization.as_deref().unwrap()));
            let response = handle(
                State(state.clone()),
                extensions_for("127.0.0.1:5000"),
                headers,
                Bytes::from(
                    json!({
                        "jsonrpc":"2.0", "id":2, "method":"tools/list", "params":{}
                    })
                    .to_string(),
                ),
            )
            .await;
            let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            let names: Vec<_> = body["result"]["tools"].as_array().unwrap().iter().filter_map(|tool| tool["name"].as_str()).collect();
            assert!(names.contains(&"koko_thread_read"));
            assert_eq!(names.contains(&"koko_computer_act"), allow_spawn);
        }
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn notifications_are_accepted_silently_and_discovery_still_reaches_tools_list() {
        let root = std::env::temp_dir().join(format!("koko-mcp-notification-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let tools = vec![NativeToolDefinition {
            name: "koko_thread_read".into(),
            description: "read".into(),
            input_schema: json!({"type":"object"}),
        }];
        let bridge = state.native_tools.register(Uuid::new_v4(), Uuid::new_v4(), tools, NativeToolRestrictions::default()).unwrap();
        let credential = bridge.authorization.as_deref().unwrap().to_string();
        async fn call(state: &AppState, credential: &str, method: &str, body: Value) -> (StatusCode, Bytes) {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
            headers.insert("mcp-protocol-version", HeaderValue::from_static(CURRENT_VERSION));
            headers.insert("mcp-method", method.parse().unwrap());
            let response = handle(State(state.clone()), extensions_for("127.0.0.1:5000"), headers, Bytes::from(body.to_string())).await;
            let status = response.status();
            (status, axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap())
        }
        let meta = json!({"_meta": {
            "io.modelcontextprotocol/protocolVersion": CURRENT_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
        }});
        // Discovery, then a roots-changed notification right behind it, then
        // the tool list: the sequence a harness sends at startup.
        let (status, body) =
            call(&state, &credential, "server/discover", json!({"jsonrpc":"2.0", "id":1, "method":"server/discover", "params": meta}))
                .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["id"], 1);
        for notification in [
            json!({"jsonrpc":"2.0", "method":"notifications/roots/list_changed"}),
            json!({"jsonrpc":"2.0", "method":"notifications/initialized", "params":{}}),
            json!({"jsonrpc":"2.0", "method":"notifications/cancelled", "params":{"requestId":1}}),
            // Unknown notifications, odd params, and a null id are all inert.
            json!({"jsonrpc":"2.0", "method":"notifications/anything/at-all", "params":["not", "an", "object"]}),
            json!({"jsonrpc":"2.0", "id":null, "method":"notifications/roots/list_changed", "params":{}}),
        ] {
            let method = notification["method"].as_str().unwrap().to_string();
            let (status, body) = call(&state, &credential, &method, notification).await;
            assert_eq!(status, StatusCode::ACCEPTED, "{method} is accepted");
            assert!(body.is_empty(), "{method} is never answered");
        }
        let (status, body) =
            call(&state, &credential, "tools/list", json!({"jsonrpc":"2.0", "id":2, "method":"tools/list", "params": meta})).await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["result"]["tools"][0]["name"], "koko_thread_read");
        // Id-less requests are still refused and never execute a tool.
        let (status, body) = call(
            &state,
            &credential,
            "tools/call",
            json!({"jsonrpc":"2.0", "method":"tools/call", "params":{"name":"koko_thread_read", "arguments":{}}}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], -32600);
        assert!(body.get("id").is_none());
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_page_route_takes_only_a_session_token_from_the_process_holding_the_connection() {
        let root = std::env::temp_dir().join(format!("koko-browser-route-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let session = Uuid::new_v4();
        let (url, token) = state.native_tools.register_browser(Uuid::new_v4(), session).unwrap();
        assert_eq!(url, "http://127.0.0.1:4199/native-tools/browser");
        // A real loopback connection this process holds, as `koko open-url` would.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let _server = listener.accept().unwrap();
        let ours = client.local_addr().unwrap();
        let call = |credential: Option<&str>, pid: u32, peer: std::net::SocketAddr, origin: bool| {
            let mut extensions = axum::http::Extensions::new();
            extensions.insert(axum::extract::ConnectInfo(peer));
            let mut headers = HeaderMap::new();
            if let Some(credential) = credential {
                headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
            }
            if origin {
                headers.insert(header::ORIGIN, HeaderValue::from_static("https://untrusted.example"));
            }
            let body = Bytes::from(json!({ "url": "https://dash.cloudflare.com/", "pid": pid, "opener": "xdg-open" }).to_string());
            handle_browser(State(state.clone()), extensions, headers, body)
        };
        let me = std::process::id();
        assert_eq!(call(None, me, ours, false).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(call(Some("normal-daemon-token"), me, ours, false).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(call(Some(&token), me, ours, true).await.status(), StatusCode::FORBIDDEN, "no browser origin");
        assert_eq!(
            call(Some(&token), me, "100.64.0.7:5000".parse().unwrap(), false).await.status(),
            StatusCode::FORBIDDEN,
            "loopback only"
        );
        assert_eq!(call(Some(&token), 1, ours, false).await.status(), StatusCode::FORBIDDEN, "the pid must own the connection");
        // The session's own token from the process that holds the connection reaches the orchestrator (which has no
        // live session for this made-up thread, and says so).
        let answered = call(Some(&token), me, ours, false).await;
        assert_eq!(answered.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(&axum::body::to_bytes(answered.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["status"], "refused");
        state.native_tools.revoke(session);
        assert_eq!(call(Some(&token), me, ours, false).await.status(), StatusCode::UNAUTHORIZED, "it dies with the session");
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn session_replacement_revokes_old_credentials_without_revoking_the_replacement() {
        let gateway = NativeToolsGateway::default();
        gateway.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let thread_id = Uuid::new_v4();
        let old_id = Uuid::new_v4();
        let old = gateway.register(thread_id, old_id, vec![], NativeToolRestrictions::default()).unwrap();
        let new_id = Uuid::new_v4();
        let new = gateway.register(thread_id, new_id, vec![], NativeToolRestrictions::default()).unwrap();
        assert!(gateway.authenticate(old.authorization.as_deref().unwrap()).is_none());
        gateway.revoke(old_id);
        assert!(gateway.authenticate(new.authorization.as_deref().unwrap()).is_some());
        gateway.revoke(new_id);
        assert!(gateway.authenticate(new.authorization.as_deref().unwrap()).is_none());
    }

    #[test]
    fn browser_origins_non_loopback_peers_and_unregistered_tokens_cannot_use_native_capabilities() {
        let gateway = NativeToolsGateway::default();
        gateway.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let bridge = gateway.register(Uuid::new_v4(), Uuid::new_v4(), vec![], NativeToolRestrictions::default()).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.unwrap()).parse().unwrap());
        let loopback: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        // Loopback without an Origin header behaves exactly as before.
        assert!(authorize(&gateway, &headers, Some(loopback)).is_ok());
        assert!(authorize(&gateway, &headers, Some("[::1]:5000".parse().unwrap())).is_ok());
        // A browser Origin is refused even with a valid capability.
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://untrusted.example"));
        assert!(matches!(authorize(&gateway, &headers, Some(loopback)), Err(StatusCode::FORBIDDEN)));
        headers.remove(header::ORIGIN);
        // A non-loopback or unknown peer is refused even with a valid capability.
        assert!(matches!(authorize(&gateway, &headers, Some("100.64.0.7:5000".parse().unwrap())), Err(StatusCode::FORBIDDEN)));
        assert!(matches!(authorize(&gateway, &headers, None), Err(StatusCode::FORBIDDEN)));
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer unregistered-token"));
        assert!(matches!(authorize(&gateway, &headers, Some(loopback)), Err(StatusCode::UNAUTHORIZED)));
    }

    #[tokio::test]
    async fn session_endpoint_refuses_browser_origins_and_non_loopback_peers() {
        let root = std::env::temp_dir().join(format!("koko-mcp-origin-guard-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let bridge = state.native_tools.register(Uuid::new_v4(), Uuid::new_v4(), vec![], NativeToolRestrictions::default()).unwrap();
        let credential = bridge.authorization.as_deref().unwrap().to_string();
        let call = |peer: &str, origin: bool| {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
            if origin {
                headers.insert(header::ORIGIN, HeaderValue::from_static("https://untrusted.example"));
            }
            let body = Bytes::from(json!({ "jsonrpc": "2.0", "id": 1, "method": "ping", "params": {} }).to_string());
            handle(State(state.clone()), extensions_for(peer), headers, body)
        };
        // Loopback without an Origin header behaves exactly as before.
        assert_eq!(call("127.0.0.1:5000", false).await.status(), StatusCode::OK);
        // A browser Origin and a non-loopback peer get the quiet refusal,
        // even with a valid capability.
        for response in [call("127.0.0.1:5000", true).await, call("100.64.0.7:5000", false).await] {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert!(axum::body::to_bytes(response.into_body(), 4096).await.unwrap().is_empty());
        }
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn modern_requests_require_matching_per_request_metadata() {
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", HeaderValue::from_static(CURRENT_VERSION));
        headers.insert("mcp-method", HeaderValue::from_static("tools/call"));
        headers.insert("mcp-name", HeaderValue::from_static("inspect"));
        let mut params = json!({ "name": "inspect", "_meta": {
            "io.modelcontextprotocol/protocolVersion": CURRENT_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
        }});
        assert_eq!(request_version(&headers, "tools/call", &params), Ok(true));
        params["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("2025-11-25");
        assert!(request_version(&headers, "tools/call", &params).is_err());
        assert_eq!(request_version(&HeaderMap::new(), "initialize", &json!({ "protocolVersion": "2025-11-25" })), Ok(false));
    }
}
