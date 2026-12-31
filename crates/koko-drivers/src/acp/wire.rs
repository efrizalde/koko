//! ACP V2 on the wire, under a client written for V1 (T3 Code's `effect-acp` negotiation).
//!
//! Koko sends one `initialize` carrying both shapes: V2's `protocolVersion: 2`, `info` and
//! `capabilities` beside V1's `clientInfo` and `clientCapabilities`. An answer with `info` is V2; any
//! other is V1, whatever number it reports (Antigravity says `2` in V1's shape). On V1 every later line
//! passes untouched. On V2 this module rewrites each message between the two shapes, so the session
//! code reads and writes V1 types only:
//!
//! - `session/load` goes out as `session/resume` from the start; `authenticate` as `auth/login`;
//!   `session/set_config_option` gains its `type`; `session/set_mode` sets the config option whose
//!   category is `mode` (V2 has no modes), and the modes the session reports come from that option.
//! - `session/prompt` answers at once in V2: the answer is held, and the turn ends with
//!   `state_update` `idle`, which becomes the prompt's V1 answer with its stop reason and, in `_meta`
//!   under [`PROMPT_USAGE`], its token usage.
//! - V2 has no `tool_call`: a call's first `tool_call_update` starts it. Content chunks add to its
//!   content, and a diff's patch becomes text content marked [`DIFF`], with Git headers when it is one
//!   file's bare hunks (T3 Code's `acpToolCallDiffPatch`).
//! - A whole `agent_message` or `agent_thought` is one chunk of its text marked [`WHOLE_MESSAGE`], with
//!   T3 Code's placeholders for images, links and audio ([`display_text`]): the session replaces the
//!   message's streamed text with it (T3 Code's `replaceText`). Updates V1 has no place for (state,
//!   terminals, compaction) are dropped.
//! - `session/request_permission` names its subject instead of a tool call; a command becomes an
//!   `execute` call with the command as input.
//!
//!
//! On V1 one thing changes: a prompt answer's `usage`, which the V1 types drop, moves into its `_meta`
//! under [`PROMPT_USAGE`] ([`keep_prompt_usage`]; T3 Code reads `PromptResponse.usage`).
//!
//! The V2 shapes follow the draft schema T3 Code generates (`packages/effect-acp`, schema 1.5.0).

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{Map, Value, json};

/// `_meta` key of a V1 prompt answer: its own `usage`, or the usage V2's `idle` reported for the turn.
pub(crate) const PROMPT_USAGE: &str = "koko/promptUsage";
/// `_meta` key of a message chunk that is the whole message, not a piece of it.
pub(crate) const WHOLE_MESSAGE: &str = "koko/wholeMessage";
/// `_meta` key of tool call text content that is a unified diff.
pub(crate) const DIFF: &str = "koko/diff";
/// `_meta` key of tool call text content that is a patch no view can draw (`snippet` or `omitted`).
pub(crate) const UNPREVIEWABLE: &str = "koko/unpreviewableDiff";
/// `_meta` key of an [`UNPREVIEWABLE`] `snippet` patch that came with its old and new text
/// (`{ "oldText", "newText" }`), which the call shows as an edit (T3 Code's `acpToolCallSnippetEdit`).
pub(crate) const SNIPPET_EDIT: &str = "koko/snippetEdit";

/// The protocol generation an agent speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Generation {
    V1,
    V2,
}

impl Generation {
    pub(crate) fn number(self) -> u32 {
        match self {
            Self::V1 => 1,
            Self::V2 => 2,
        }
    }
}

/// `initialize`'s params as V1 writes them, offering V2 too.
pub(crate) fn negotiating_initialize(mut params: Value) -> Value {
    let Some(object) = params.as_object_mut() else { return params };
    object.insert("protocolVersion".into(), json!(2));
    let info = object.get("clientInfo").cloned().unwrap_or_else(|| json!({ "name": "koko", "version": env!("CARGO_PKG_VERSION") }));
    object.insert("info".into(), info);
    // The one client capability Koko advertises, in either shape: form
    // elicitation, so a standard agent form question reaches the question
    // card. No fs, terminal, or URL elicitation.
    let mut capabilities = Map::new();
    capabilities.insert("elicitation".into(), json!({ "form": {} }));
    if let Some(meta) = object.get("clientCapabilities").and_then(|caps| caps.get("_meta")).filter(|meta| !meta.is_null()) {
        capabilities.insert("_meta".into(), meta.clone());
    }
    object.insert("capabilities".into(), Value::Object(capabilities));
    let client_capabilities = object.entry("clientCapabilities").or_insert_with(|| json!({}));
    if let Some(client_capabilities) = client_capabilities.as_object_mut() {
        client_capabilities.insert("elicitation".into(), json!({ "form": {} }));
    }
    params
}

/// An `initialize` answer in V2's shape.
pub(crate) fn is_v2_initialize(result: &Value) -> bool {
    result.get("info").is_some()
}

/// What one message from the client turns into.
#[derive(Debug, Default)]
pub(crate) struct Outgoing {
    /// Lines for the agent.
    pub(crate) to_agent: Vec<Value>,
    /// Answers the client gets without the agent (a V1 method V2 has no counterpart for).
    pub(crate) to_client: Vec<Value>,
}

/// The translation state of one connection.
#[derive(Default)]
pub(crate) struct Wire {
    state: Mutex<State>,
}

/// Whether the agent's `initialize` answer says it can use an MCP transport. `Unknown` is an
/// answer with no MCP capability field at all: capability reporting varies, so a missing field
/// is not read as a refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum McpSupport {
    Supported,
    Unsupported,
    #[default]
    Unknown,
}

/// The MCP transports an `initialize` answer speaks to, read from the answer as sent (before
/// V2's is rewritten into V1's shape, which cannot tell a missing field from a refused one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct McpTransports {
    pub(crate) http: McpSupport,
    pub(crate) sse: McpSupport,
    pub(crate) stdio: McpSupport,
}

fn mcp_transports(result: &Value) -> McpTransports {
    if is_v2_initialize(result) {
        // V2: `capabilities.session.mcp` names each transport it supports (`{}` is support).
        let Some(mcp) = result.pointer("/capabilities/session/mcp").filter(|mcp| mcp.is_object()) else {
            return McpTransports::default();
        };
        let support = |name: &str| match mcp.get(name) {
            Some(value) if !value.is_null() => McpSupport::Supported,
            _ => McpSupport::Unsupported,
        };
        return McpTransports { http: support("http"), sse: support("sse"), stdio: support("stdio") };
    }
    // V1: `agentCapabilities.mcpCapabilities` gates the HTTP and SSE transports by name; stdio
    // is the baseline every V1 agent accepts, so it is supported whenever MCP capabilities are
    // reported.
    let Some(caps) = result.pointer("/agentCapabilities/mcpCapabilities").filter(|caps| caps.is_object()) else {
        return McpTransports::default();
    };
    let support = |name: &str| match caps.get(name) {
        Some(Value::Bool(true)) => McpSupport::Supported,
        Some(value) if value.is_object() => McpSupport::Supported,
        _ => McpSupport::Unsupported,
    };
    McpTransports { http: support("http"), sse: support("sse"), stdio: McpSupport::Supported }
}

#[derive(Default)]
struct State {
    generation: Option<Generation>,
    initialize_id: Option<String>,
    /// The MCP transports `initialize` reported (see [`mcp_transports`]).
    mcp: McpTransports,
    /// The V1 method of each of the client's requests still unanswered (V2 only).
    requests: HashMap<String, String>,
    /// Each session's prompts waiting for `idle`, by request id.
    prompts: HashMap<String, Vec<Value>>,
    /// Tool calls started, with the content their chunks built.
    tools: HashMap<String, Vec<Value>>,
    /// Each session's `mode` config option.
    mode_option: HashMap<String, String>,
}

fn key(id: &Value) -> String {
    id.to_string()
}

impl Wire {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The generation `initialize` settled on (`None` until it answered).
    pub(crate) fn generation(&self) -> Option<Generation> {
        self.lock().generation
    }

    /// The MCP transports the agent's `initialize` answer reported.
    pub(crate) fn mcp_transports(&self) -> McpTransports {
        self.lock().mcp
    }

    /// The agent speaks V1: lines pass as they are.
    pub(crate) fn passes_through(&self) -> bool {
        self.generation() == Some(Generation::V1)
    }

    /// A message the client sends.
    pub(crate) fn outgoing(&self, mut message: Value) -> Outgoing {
        let mut state = self.lock();
        let method = message.get("method").and_then(Value::as_str).map(str::to_owned);
        let id = message.get("id").cloned();
        if method.as_deref() == Some("initialize") {
            if let Some(id) = &id {
                state.initialize_id = Some(key(id));
            }
            if let Some(params) = message.get_mut("params") {
                *params = negotiating_initialize(params.take());
            }
            return Outgoing { to_agent: vec![message], to_client: vec![] };
        }
        if state.generation != Some(Generation::V2) {
            return Outgoing { to_agent: vec![message], to_client: vec![] };
        }
        let (Some(method), Some(id)) = (method, id) else {
            // A notification (`session/cancel` keeps its shape) or an answer to the agent's request.
            return Outgoing { to_agent: vec![message], to_client: vec![] };
        };
        let params = message.get_mut("params").map(Value::take).unwrap_or(Value::Null);
        let session = params.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_owned();
        let (wire_method, params) = match method.as_str() {
            "session/new" => ("session/new".to_owned(), with_v2_mcp_servers(params)),
            "session/load" => {
                let mut params = with_v2_mcp_servers(params);
                if let Some(object) = params.as_object_mut() {
                    object.insert("replayFrom".into(), json!({ "type": "start" }));
                }
                ("session/resume".to_owned(), params)
            }
            "authenticate" => ("auth/login".to_owned(), params),
            "logout" => ("auth/logout".to_owned(), params),
            "session/set_config_option" => ("session/set_config_option".to_owned(), typed_config_value(params)),
            "session/set_mode" => {
                let Some(option) = state.mode_option.get(&session).cloned() else {
                    let error = json!({ "code": -32601, "message": "session/set_mode: this ACP v2 agent has no mode option" });
                    return Outgoing { to_agent: vec![], to_client: vec![json!({ "jsonrpc": "2.0", "id": id, "error": error })] };
                };
                let value = params.get("modeId").cloned().unwrap_or(Value::Null);
                let params = json!({ "sessionId": session, "configId": option, "value": value, "type": "id" });
                ("session/set_config_option".to_owned(), params)
            }
            "session/prompt" => {
                state.prompts.entry(session).or_default().push(id.clone());
                ("session/prompt".to_owned(), params)
            }
            other => (other.to_owned(), params),
        };
        state.requests.insert(key(&id), method);
        message["method"] = Value::String(wire_method);
        message["params"] = params;
        Outgoing { to_agent: vec![message], to_client: vec![] }
    }

    /// A message the agent sends, as the messages the client reads.
    pub(crate) fn incoming(&self, mut message: Value) -> Vec<Value> {
        let mut state = self.lock();
        let method = message.get("method").and_then(Value::as_str).map(str::to_owned);
        let id = message.get("id").cloned();

        // An answer to one of the client's requests.
        if method.is_none()
            && let Some(id) = &id
        {
            if state.initialize_id.as_deref() == Some(key(id).as_str()) {
                state.initialize_id = None;
                let Some(result) = message.get_mut("result") else { return vec![message] };
                state.mcp = mcp_transports(result);
                if is_v2_initialize(result) {
                    state.generation = Some(Generation::V2);
                    *result = v1_initialize(result);
                } else {
                    state.generation = Some(Generation::V1);
                }
                return vec![message];
            }
            if state.generation != Some(Generation::V2) {
                keep_prompt_usage(&mut message);
                return vec![message];
            }
            let Some(sent) = state.requests.remove(&key(id)) else { return vec![message] };
            if sent == "session/prompt" {
                // A refused prompt fails as in V1. An accepted one ends with `idle`, which may already
                // have answered it.
                if message.get("error").is_some() {
                    for ids in state.prompts.values_mut() {
                        ids.retain(|pending| pending != id);
                    }
                    return vec![message];
                }
                return vec![];
            }
            if let Some(result) = message.get_mut("result") {
                match sent.as_str() {
                    "session/new" | "session/load" => {
                        let session = result.get("sessionId").and_then(Value::as_str).map(str::to_owned);
                        *result = state.v1_session_setup(result, session);
                    }
                    "session/set_config_option" => {
                        let options = v1_config_options(result.get("configOptions"));
                        *result = json!({ "configOptions": options });
                    }
                    "session/set_mode" => *result = json!({}),
                    _ => {}
                }
            }
            return vec![message];
        }
        if state.generation != Some(Generation::V2) {
            return vec![message];
        }
        match (method.as_deref(), id) {
            (Some("session/update"), None) => {
                let Some(params) = message.get("params") else { return vec![message] };
                let session = params.get("sessionId").cloned().unwrap_or(Value::Null);
                let update = params.get("update").cloned().unwrap_or(Value::Null);
                let meta = params.get("_meta").cloned();
                let (updates, answers) = state.v1_updates(&session, update);
                let mut out: Vec<Value> = updates
                    .into_iter()
                    .map(|update| {
                        let mut params = json!({ "sessionId": session, "update": update });
                        if let Some(meta) = &meta {
                            params["_meta"] = meta.clone();
                        }
                        json!({ "jsonrpc": "2.0", "method": "session/update", "params": params })
                    })
                    .collect();
                out.extend(answers);
                out
            }
            (Some("session/request_permission"), Some(id)) => {
                if let Some(params) = message.get_mut("params") {
                    *params = v1_permission_request(params, &id);
                }
                vec![message]
            }
            _ => vec![message],
        }
    }
}

impl State {
    /// `session/new` or `session/resume`'s answer as V1's, with the modes its `mode` option offers.
    fn v1_session_setup(&mut self, result: &Value, session: Option<String>) -> Value {
        let mut out = Map::new();
        if let Some(session) = &session {
            out.insert("sessionId".into(), json!(session));
        }
        if let Some(options) = result.get("configOptions") {
            let options = v1_config_options(Some(options));
            if let Some(modes) = modes_of(&options) {
                if let (Some(session), Some(id)) = (&session, mode_option_id(&options)) {
                    self.mode_option.insert(session.clone(), id);
                }
                out.insert("modes".into(), modes);
            }
            out.insert("configOptions".into(), Value::Array(options));
        }
        if let Some(meta) = result.get("_meta") {
            out.insert("_meta".into(), meta.clone());
        }
        Value::Object(out)
    }

    /// One V2 session update as the V1 updates it stands for, and the prompt answers it settles.
    fn v1_updates(&mut self, session: &Value, mut update: Value) -> (Vec<Value>, Vec<Value>) {
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default().to_owned();
        match kind.as_str() {
            "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" => (vec![update], vec![]),
            // A whole message replaces the text streamed for it (T3 Code's `replaceText`); one with no
            // `content` changes nothing.
            "agent_message" | "agent_thought" => {
                let Some(content) = update.get("content") else { return (vec![], vec![]) };
                let chunk = if kind == "agent_message" { "agent_message_chunk" } else { "agent_thought_chunk" };
                let text: Vec<String> = content.as_array().into_iter().flatten().map(display_text).collect();
                let whole = json!({
                    "sessionUpdate": chunk,
                    "messageId": update.get("messageId"),
                    "content": { "type": "text", "text": text.join("\n") },
                    "_meta": { WHOLE_MESSAGE: true },
                });
                (vec![whole], vec![])
            }
            "tool_call_update" => (self.v1_tool_update(update), vec![]),
            "tool_call_content_chunk" => {
                let Some(call) = update.get("toolCallId").and_then(Value::as_str).map(str::to_owned) else { return (vec![], vec![]) };
                let content = update.get("content").and_then(v1_tool_content);
                let mut out = vec![];
                if !self.tools.contains_key(&call) {
                    self.tools.insert(call.clone(), vec![]);
                    out.push(json!({ "sessionUpdate": "tool_call", "toolCallId": call, "title": "", "status": "in_progress" }));
                }
                if let (Some(content), Some(built)) = (content, self.tools.get_mut(&call)) {
                    built.push(content);
                }
                (out, vec![])
            }
            "state_update" => {
                if update.get("state").and_then(Value::as_str) != Some("idle") {
                    return (vec![], vec![]);
                }
                let session = session.as_str().unwrap_or_default();
                let ids = self.prompts.remove(session).unwrap_or_default();
                let stop = v1_stop_reason(update.get("stopReason"));
                let mut result = json!({ "stopReason": stop });
                if let Some(meta) = update.get("_meta").filter(|meta| !meta.is_null()) {
                    result["_meta"] = meta.clone();
                }
                // V1's answer has no usage field the session reads (T3 Code's `PromptResponse.usage`).
                if let Some(usage) = update.get("usage").filter(|usage| usage.is_object()) {
                    if !result["_meta"].is_object() {
                        result["_meta"] = json!({});
                    }
                    result["_meta"][PROMPT_USAGE] = usage.clone();
                }
                let answers = ids.into_iter().map(|id| json!({ "jsonrpc": "2.0", "id": id, "result": result })).collect();
                (vec![], answers)
            }
            "plan_update" => {
                let plan = update.get("plan").cloned().unwrap_or(Value::Null);
                if plan.get("type").and_then(Value::as_str) != Some("items") {
                    return (vec![], vec![]);
                }
                (vec![json!({ "sessionUpdate": "plan", "entries": plan.get("entries").cloned().unwrap_or(json!([])) })], vec![])
            }
            "available_commands_update" => {
                if let Some(commands) = update.get_mut("availableCommands").and_then(Value::as_array_mut) {
                    for command in commands {
                        let input = command.get("input").cloned().unwrap_or(Value::Null);
                        command["input"] = match input.get("type").and_then(Value::as_str) {
                            Some("text") => json!({ "hint": input.get("hint") }),
                            _ => Value::Null,
                        };
                    }
                }
                (vec![update], vec![])
            }
            "config_option_update" => {
                let options = v1_config_options(update.get("configOptions"));
                if let (Some(session), Some(id)) = (session.as_str(), mode_option_id(&options)) {
                    self.mode_option.insert(session.to_owned(), id);
                }
                let mut out = vec![json!({ "sessionUpdate": "config_option_update", "configOptions": options })];
                if let Some(modes) = modes_of(&options) {
                    out.push(json!({ "sessionUpdate": "current_mode_update", "currentModeId": modes["currentModeId"] }));
                }
                (out, vec![])
            }
            "usage_update" | "session_info_update" => (vec![update], vec![]),
            // Nothing in V1 carries these.
            _ => (vec![], vec![]),
        }
    }

    /// A V2 tool call update: the call's start the first time it is seen, else a V1 update. A call
    /// that ends carries the content its chunks built unless the update brings its own.
    fn v1_tool_update(&mut self, mut update: Value) -> Vec<Value> {
        let Some(call) = update.get("toolCallId").and_then(Value::as_str).map(str::to_owned) else { return vec![] };
        let content: Option<Vec<Value>> =
            update.get("content").and_then(Value::as_array).map(|content| content.iter().filter_map(v1_tool_content).collect());
        let ends = matches!(update.get("status").and_then(Value::as_str), Some("completed" | "failed" | "cancelled"));
        let started = self.tools.contains_key(&call);
        match &content {
            Some(content) => update["content"] = Value::Array(content.clone()),
            None if ends => update["content"] = Value::Array(self.tools.get(&call).cloned().unwrap_or_default()),
            None => {}
        }
        if let Some(object) = update.as_object_mut() {
            object.remove("name");
        }
        if ends {
            self.tools.remove(&call);
        } else if !started || content.is_some() {
            self.tools.insert(call, content.unwrap_or_default());
        }
        if started {
            return vec![update];
        }
        // First sight: the call starts, and one that already ended ends with it.
        let mut start = update.clone();
        start["sessionUpdate"] = json!("tool_call");
        start["title"] = update.get("title").cloned().filter(|title| !title.is_null()).unwrap_or(json!(""));
        if !ends {
            return vec![start];
        }
        start["status"] = json!("in_progress");
        if let Some(object) = start.as_object_mut() {
            object.remove("content");
            object.remove("rawOutput");
        }
        vec![start, update]
    }
}

/// V2's typed MCP server list: a stdio server names its `type`.
fn with_v2_mcp_servers(mut params: Value) -> Value {
    if let Some(servers) = params.get_mut("mcpServers").and_then(Value::as_array_mut) {
        for server in servers {
            if let Some(object) = server.as_object_mut() {
                object.entry("type").or_insert_with(|| json!("stdio"));
            }
        }
    }
    params
}

/// `session/set_config_option` names its value's type in V2.
fn typed_config_value(mut params: Value) -> Value {
    let kind = if params.get("value").is_some_and(Value::is_boolean) { "boolean" } else { "id" };
    if let Some(object) = params.as_object_mut() {
        object.insert("type".into(), json!(kind));
    }
    params
}

/// A V2 `initialize` answer in V1's shape (T3 Code's `normalizeInitializeResponse`).
pub(crate) fn v1_initialize(result: &Value) -> Value {
    let caps = result.get("capabilities").cloned().unwrap_or(Value::Null);
    let session = caps.get("session").filter(|session| !session.is_null());
    let present = |value: Option<&Value>| value.is_some_and(|value| !value.is_null());
    let prompt = session.and_then(|session| session.get("prompt"));
    let mcp = session.and_then(|session| session.get("mcp"));
    let mut capabilities = json!({
        "loadSession": session.is_some(),
        "promptCapabilities": {
            "image": present(prompt.and_then(|p| p.get("image"))),
            "audio": present(prompt.and_then(|p| p.get("audio"))),
            "embeddedContext": present(prompt.and_then(|p| p.get("embeddedContext"))),
        },
        "mcpCapabilities": {
            "http": present(mcp.and_then(|m| m.get("http"))),
        },
    });
    // V2 signs out with `auth/logout` whenever it lists a sign-in (T3 Code's `normalizeInitializeResponse`).
    if result.get("authMethods").and_then(Value::as_array).is_some_and(|methods| !methods.is_empty()) {
        capabilities["auth"] = json!({ "logout": {} });
    }
    if let Some(session) = session {
        let mut list = json!({ "list": {}, "resume": {}, "close": {} });
        for extra in ["delete", "fork", "additionalDirectories"] {
            if present(session.get(extra)) {
                list[extra] = json!({});
            }
        }
        capabilities["sessionCapabilities"] = list;
    }
    let mut out = json!({
        "protocolVersion": result.get("protocolVersion").cloned().unwrap_or(json!(2)),
        "agentInfo": result.get("info").cloned().unwrap_or(Value::Null),
        "agentCapabilities": capabilities,
    });
    if let Some(methods) = result.get("authMethods").and_then(Value::as_array) {
        let methods: Vec<Value> = methods
            .iter()
            .filter_map(|method| {
                let mut method = method.clone();
                let object = method.as_object_mut()?;
                let id = object.remove("methodId").or_else(|| object.get("id").cloned())?;
                object.insert("id".into(), id);
                // V2 lists a terminal sign-in's environment as variables; V1 as a map.
                if let Some(env) = object.get("env").and_then(Value::as_array) {
                    let env: Map<String, Value> = env
                        .iter()
                        .filter_map(|var| Some((var.get("name")?.as_str()?.to_owned(), var.get("value").cloned().unwrap_or(json!("")))))
                        .collect();
                    object.insert("env".into(), Value::Object(env));
                }
                Some(method)
            })
            .collect();
        out["authMethods"] = Value::Array(methods);
    }
    if let Some(meta) = result.get("_meta") {
        out["_meta"] = meta.clone();
    }
    out
}

/// V2 config options as V1's: `configId` is `id`, a group's `groupId` its `group`.
fn v1_config_options(options: Option<&Value>) -> Vec<Value> {
    let Some(options) = options.and_then(Value::as_array) else { return vec![] };
    options
        .iter()
        .filter(|option| matches!(option.get("type").and_then(Value::as_str), Some("select" | "boolean")))
        .filter_map(|option| {
            let mut option = option.clone();
            let object = option.as_object_mut()?;
            let id = object.remove("configId").or_else(|| object.get("id").cloned())?;
            object.insert("id".into(), id);
            if let Some(choices) = object.get_mut("options").and_then(Value::as_array_mut) {
                for choice in choices {
                    if let Some(choice) = choice.as_object_mut()
                        && let Some(group) = choice.remove("groupId")
                    {
                        choice.insert("group".into(), group);
                    }
                }
            }
            Some(option)
        })
        .collect()
}

/// The `mode` option's id among V1-shaped options.
fn mode_option_id(options: &[Value]) -> Option<String> {
    options
        .iter()
        .find(|option| {
            option.get("category").and_then(Value::as_str) == Some("mode") && option.get("type").and_then(Value::as_str) == Some("select")
        })
        .and_then(|option| option.get("id").and_then(Value::as_str).map(str::to_owned))
}

/// The modes a `mode` option offers, as V1's `SessionModeState` (T3 Code's `parseSessionModeState`).
fn modes_of(options: &[Value]) -> Option<Value> {
    let id = mode_option_id(options)?;
    let option = options.iter().find(|option| option.get("id").and_then(Value::as_str) == Some(id.as_str()))?;
    let current = option.get("currentValue")?.as_str()?;
    let choices = option.get("options").and_then(Value::as_array)?;
    let modes: Vec<Value> = choices
        .iter()
        .flat_map(|choice| match choice.get("options").and_then(Value::as_array) {
            Some(grouped) => grouped.clone(),
            None => vec![choice.clone()],
        })
        .filter_map(|choice| {
            let id = choice.get("value")?.as_str()?;
            let name = choice.get("name").and_then(Value::as_str).unwrap_or(id);
            Some(json!({ "id": id, "name": name, "description": choice.get("description") }))
        })
        .collect();
    (!modes.is_empty()).then(|| json!({ "currentModeId": current, "availableModes": modes }))
}

/// A V2 tool call content item as V1's. A diff names its changes and a patch, not old and new text:
/// the patch becomes text content marked [`DIFF`], which the transcript draws as a diff. A patch
/// marked `snippet` (no known line) or `omitted` (too large) stays text marked [`UNPREVIEWABLE`]: T3 Code
/// then previews none of the call's diffs (`acpToolCallDiffUnpreviewable`). A `snippet` that also
/// carries its old and new text keeps them under [`SNIPPET_EDIT`].
fn v1_tool_content(content: &Value) -> Option<Value> {
    match content.get("type").and_then(Value::as_str)? {
        "content" | "terminal" => Some(content.clone()),
        "diff" => {
            let text = content.pointer("/patch/text").and_then(Value::as_str)?;
            let format = content.pointer("/patch/format").and_then(Value::as_str);
            if matches!(format, Some("snippet" | "omitted")) {
                let mut meta = json!({ UNPREVIEWABLE: true });
                let (old, new) = (content.get("oldText").and_then(Value::as_str), content.get("newText").and_then(Value::as_str));
                if let (Some("snippet"), Some(old), Some(new)) = (format, old, new) {
                    meta[SNIPPET_EDIT] = json!({ "oldText": old, "newText": new });
                }
                return Some(json!({ "type": "content", "content": { "type": "text", "text": text }, "_meta": meta }));
            }
            let text = with_git_headers(text, format, content.get("changes"));
            Some(json!({ "type": "content", "content": { "type": "text", "text": text }, "_meta": { DIFF: true } }))
        }
        _ => None,
    }
}

/// One file's bare `git_patch` hunks with the Git headers a diff view needs to name the file (T3 Code's
/// `acpToolCallDiffPatch`); any other patch as it is.
fn with_git_headers(text: &str, format: Option<&str>, changes: Option<&Value>) -> String {
    let change = changes.and_then(Value::as_array).filter(|changes| changes.len() == 1).map(|changes| &changes[0]);
    let path = change.and_then(|change| change.get("path")).and_then(Value::as_str);
    let (Some(change), Some(path)) = (change, path) else { return text.to_owned() };
    if format != Some("git_patch") || !text.trim_start().starts_with("@@ ") {
        return text.to_owned();
    }
    let quoted = |path: String| serde_json::to_string(&path).unwrap_or(path);
    let old = change.get("oldPath").and_then(Value::as_str).unwrap_or(path);
    let operation = change.get("operation").and_then(Value::as_str);
    let before = if operation == Some("add") { "/dev/null".to_owned() } else { quoted(format!("a/{old}")) };
    let after = if operation == Some("delete") { "/dev/null".to_owned() } else { quoted(format!("b/{path}")) };
    format!("diff --git {} {}\n--- {before}\n+++ {after}\n{}", quoted(format!("a/{old}")), quoted(format!("b/{path}")), text.trim_start())
}

/// Whether a line from a V1 agent may be a prompt answer with `usage` ([`keep_prompt_usage`]), so it is
/// worth reading as JSON; every other V1 line passes as it is.
pub(crate) fn may_carry_prompt_usage(line: &str) -> bool {
    line.contains("\"stopReason\"") && line.contains("\"usage\"")
}

/// A V1 prompt answer's `usage` (which the V1 types drop) moved into its `_meta` under [`PROMPT_USAGE`],
/// where a flavor's `turn_usage` reads it (T3 Code's `PromptResponse.usage`).
pub(crate) fn keep_prompt_usage(message: &mut Value) {
    let Some(result) = message.get_mut("result").and_then(Value::as_object_mut) else { return };
    if result.get("stopReason").is_none() || !result.get("usage").is_some_and(Value::is_object) {
        return;
    }
    let Some(usage) = result.remove("usage") else { return };
    let meta = result.entry("_meta").or_insert_with(|| json!({}));
    if !meta.is_object() {
        *meta = json!({});
    }
    meta[PROMPT_USAGE] = usage;
}

/// The longest text a content block shows (T3 Code's `MAX_ACP_CONTENT_TEXT_LENGTH`).
const MAX_TEXT: usize = 65_536;

/// The first `max` characters of `text`.
fn bounded(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// A block's `key`, trimmed and bounded (T3 Code's `boundedContentMetadata`).
fn metadata(block: &Value, key: &str, max: usize) -> String {
    block.get(key).and_then(Value::as_str).map(|value| bounded(value.trim(), max)).unwrap_or_default()
}

/// A block's `uri`, left out when it is a `data:` URI (T3 Code's `boundedContentUri`).
fn content_uri(block: &Value) -> String {
    let uri = metadata(block, "uri", 4_096);
    if uri.to_lowercase().starts_with("data:") { String::new() } else { uri }
}

/// The text a content block shows in a message (T3 Code's `acpContentBlockDisplayText`): its text, an
/// embedded resource's text, or a placeholder naming the image, link, audio or resource it is.
pub(crate) fn display_text(block: &Value) -> String {
    let kind = block.get("type").and_then(Value::as_str).unwrap_or_default();
    let with_uri = |uri: String| if uri.is_empty() { String::new() } else { format!(": {uri}") };
    match kind {
        "text" => bounded(block.get("text").and_then(Value::as_str).unwrap_or_default(), MAX_TEXT),
        // A refusal's explanation is prose, not an unsupported placeholder.
        "refusal" => bounded(crate::refusal_block_text(block).unwrap_or_default(), MAX_TEXT),
        "resource_link" => {
            let label = [metadata(block, "title", 512), metadata(block, "name", 512)]
                .into_iter()
                .find(|label| !label.is_empty())
                .unwrap_or_else(|| "resource".to_owned());
            let description = metadata(block, "description", 2_048);
            let uri = content_uri(block);
            let head = if description.is_empty() { label } else { format!("{label}: {description}") };
            if uri.is_empty() { head } else { format!("{head}\n{uri}") }
        }
        "resource" => {
            let resource = block.get("resource").unwrap_or(&Value::Null);
            if let Some(text) = resource.get("text").and_then(Value::as_str) {
                return bounded(text, MAX_TEXT);
            }
            let mime = metadata(resource, "mimeType", 256);
            let mime = if mime.is_empty() { String::new() } else { format!(" ({mime})") };
            format!("[ACP binary resource{mime}{}]", with_uri(content_uri(resource)))
        }
        "image" => {
            let mime = Some(metadata(block, "mimeType", 256)).filter(|mime| !mime.is_empty()).unwrap_or_else(|| "unknown type".into());
            format!("[ACP image ({mime}){}]", with_uri(content_uri(block)))
        }
        "audio" => {
            let mime = Some(metadata(block, "mimeType", 256)).filter(|mime| !mime.is_empty()).unwrap_or_else(|| "unknown type".into());
            format!("[ACP audio ({mime})]")
        }
        other => {
            let other = bounded(other.trim(), 128);
            format!("[Unsupported ACP content: {}]", if other.is_empty() { "unknown" } else { other.as_str() })
        }
    }
}

/// The text a streamed message or reasoning chunk shows ([`display_text`], as T3 Code's chunks do).
pub(crate) fn chunk_text(block: &agent_client_protocol::schema::v1::ContentBlock) -> String {
    match block {
        agent_client_protocol::schema::v1::ContentBlock::Text(text) if text.text.len() <= MAX_TEXT => text.text.clone(),
        other => serde_json::to_value(other).map(|block| display_text(&block)).unwrap_or_default(),
    }
}

/// A V2 stop reason V1 knows, else `end_turn`.
fn v1_stop_reason(reason: Option<&Value>) -> &'static str {
    match reason.and_then(Value::as_str) {
        Some("max_tokens") => "max_tokens",
        Some("max_turn_requests") => "max_turn_requests",
        Some("refusal") => "refusal",
        Some("cancelled") => "cancelled",
        _ => "end_turn",
    }
}

/// A V2 permission request as V1's: its subject becomes the tool call (T3 Code's `normalizePermissionRequest`).
fn v1_permission_request(params: &Value, request_id: &Value) -> Value {
    let title = params.get("title").cloned().unwrap_or(json!(""));
    let subject = params.get("subject").cloned().unwrap_or(Value::Null);
    let fallback_id = match request_id {
        Value::String(id) => id.clone(),
        other => other.to_string(),
    };
    let tool_call = match subject.get("type").and_then(Value::as_str) {
        Some("tool_call") if subject.get("toolCall").is_some() => {
            let mut call = subject["toolCall"].clone();
            if let Some(object) = call.as_object_mut() {
                object.remove("name");
                if object.get("title").is_none_or(Value::is_null) {
                    object.insert("title".into(), title.clone());
                }
                if let Some(content) = object.get("content").and_then(Value::as_array) {
                    let content: Vec<Value> = content.iter().filter_map(v1_tool_content).collect();
                    object.insert("content".into(), Value::Array(content));
                }
            }
            call
        }
        Some("command") => json!({
            "toolCallId": subject.get("toolCallId").and_then(Value::as_str).unwrap_or(&fallback_id),
            "title": title,
            "kind": "execute",
            "rawInput": { "command": subject.get("command"), "cwd": subject.get("cwd") },
        }),
        _ => json!({ "toolCallId": fallback_id, "title": title, "kind": "other" }),
    };
    let mut out = json!({
        "sessionId": params.get("sessionId"),
        "toolCall": tool_call,
        "options": params.get("options").cloned().unwrap_or(json!([])),
    });
    if let Some(meta) = params.get("_meta") {
        out["_meta"] = meta.clone();
    }
    out
}

#[cfg(test)]
#[path = "wire_tests.rs"]
mod tests;
