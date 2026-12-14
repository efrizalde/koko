//! What goes over the wire: a user message as ACP blocks (with Koko's guide once), Koko's MCP
//! server, and the generic names for tools and commands.

use agent_client_protocol::schema::v1::{
    AudioContent, AvailableCommandsUpdate, ContentBlock, EnvVariable, HttpHeader, ImageContent, McpServer, McpServerHttp, McpServerStdio,
    PermissionOption, TextContent, ToolKind,
};
use koko_protocol::{ContentPart, ProviderCommand, UserMessage, pull_request_reference_text, thread_reference_text};
use serde_json::{Value, json};

use super::wire::{McpSupport, McpTransports};
use crate::{DriverError, DriverEvent, NativeToolBridge, Result};

/// Where the composer files an ACP agent's `$name` command (`agentCommandSkills` in `packages/koko-client`).
pub(crate) const AGENT_SKILL_PREFIX: &str = "acp://skill/";

/// A user message as ACP blocks, one per part: text parts as text (a skill as its `/name` command, or
/// `$name` for the agent's own `$` command; a mention as `@name`), an image as an image block.
pub(crate) fn prompt_blocks(message: &UserMessage) -> Vec<ContentBlock> {
    let text = |text: String| ContentBlock::Text(TextContent::new(text));
    let mut out = Vec::new();
    for part in &message.parts {
        match part {
            ContentPart::Text { text: t } => out.push(text(t.clone())),
            ContentPart::FileMention { path } => out.push(text(format!("@{path}"))),
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                out.push(text(thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref())))
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                out.push(text(pull_request_reference_text(owner, repo, *number, url, title)))
            }
            // An agent's own `$` command, picked from the skills menu, goes back as the agent wrote it.
            ContentPart::Skill { name, path } if path.starts_with(AGENT_SKILL_PREFIX) => out.push(text(format!("${name}"))),
            ContentPart::Skill { name, .. } => out.push(text(format!("/{name}"))),
            ContentPart::Mention { name, .. } => out.push(text(format!("@{name}"))),
            ContentPart::Image { media_type, data } => out.push(ContentBlock::Image(ImageContent::new(data.clone(), media_type.clone()))),
            ContentPart::Audio { media_type, data, .. } => {
                out.push(ContentBlock::Audio(AudioContent::new(data.clone(), media_type.clone())))
            }
            ContentPart::Attachment { name, .. } => out.push(text(format!("[attached file: {name}]"))),
            ContentPart::Media { .. } => out.push(text("[image]".to_string())),
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(flat) = part.orchestration_text() {
                    out.push(text(flat));
                }
            }
        }
    }
    out
}

/// `blocks` with each run of text blocks joined into one, and empty text dropped; images stay their own blocks.
pub(crate) fn merge_text_blocks(blocks: Vec<ContentBlock>) -> Vec<ContentBlock> {
    let mut out = Vec::new();
    let mut text = String::new();
    let flush = |text: &mut String, out: &mut Vec<ContentBlock>| {
        if !text.is_empty() {
            out.push(ContentBlock::Text(TextContent::new(std::mem::take(text))));
        }
    };
    for block in blocks {
        match block {
            ContentBlock::Text(t) => text.push_str(&t.text),
            other => {
                flush(&mut text, &mut out);
                out.push(other);
            }
        }
    }
    flush(&mut text, &mut out);
    out
}

/// The prompt as the agent receives it: the guide once, in front of the first ordinary request.
/// A slash command stays at the start of its prompt; the guide waits for the next ordinary one.
/// Returns the text to send and the guide it carries, if any.
pub(crate) fn prompt_with_guide(guide: &mut Option<String>, text: String) -> (String, Option<String>) {
    if text.trim_start().starts_with('/') {
        return (text, None);
    }
    match guide.take() {
        Some(guide) => (crate::cursor::with_guide(&guide, &text), Some(guide)),
        None => (text, None),
    }
}

/// Put the guide in front of the prompt's first text (or before an image-only prompt). Returns the guide it carries.
pub(crate) fn blocks_with_guide(guide: &mut Option<String>, mut blocks: Vec<ContentBlock>) -> (Vec<ContentBlock>, Option<String>) {
    match blocks.first_mut() {
        Some(ContentBlock::Text(first)) => {
            let (text, carried) = prompt_with_guide(guide, std::mem::take(&mut first.text));
            first.text = text;
            (blocks, carried)
        }
        _ => match guide.take() {
            Some(text) => {
                blocks.insert(0, ContentBlock::Text(TextContent::new(crate::cursor::with_guide(&text, ""))));
                (blocks, Some(text))
            }
            None => (blocks, None),
        },
    }
}

/// Koko's MCP tools as an HTTP server the agent connects to (`name` in the refusals). Refused when the
/// coordinator's tool restrictions must be enforced, which an ACP agent can't be made to do.
pub(crate) fn mcp_servers(name: &str, bridge: Option<&NativeToolBridge>) -> Result<Vec<McpServer>> {
    let Some(bridge) = bridge else { return Ok(Vec::new()) };
    bridge.validate()?;
    if bridge.restrictions.require_enforcement {
        return Err(DriverError::Unsupported(format!(
            "{name} ACP can attach Koko MCP tools but cannot enforce coordinator tool restrictions at the native boundary"
        )));
    }
    let endpoint =
        bridge.endpoint.as_deref().ok_or_else(|| DriverError::Unsupported(format!("{name} Koko tools require a daemon MCP endpoint")))?;
    let authorization = bridge
        .authorization
        .as_deref()
        .ok_or_else(|| DriverError::Unsupported(format!("{name} Koko tools require a scoped MCP authorization capability")))?;
    Ok(vec![McpServer::Http(
        McpServerHttp::new(bridge.server_name.clone(), endpoint.to_string())
            .headers(vec![HttpHeader::new("Authorization", format!("Bearer {authorization}"))]),
    )])
}

/// The environment `koko mcp-bridge` reads its gateway endpoint and credential from.
const BRIDGE_URL: &str = "KOKO_MCP_URL";
const BRIDGE_AUTHORIZATION: &str = "KOKO_MCP_AUTHORIZATION";

/// Koko's MCP tools as a stdio server (`koko mcp-bridge` forwarding to the same gateway), for
/// an agent that cannot use the HTTP server. `None` when the bridge has no stdio command or
/// no endpoint to forward to.
pub(crate) fn stdio_mcp_server(bridge: &NativeToolBridge) -> Option<McpServer> {
    let command = bridge.stdio_command.clone()?;
    let endpoint = bridge.endpoint.clone()?;
    let authorization = bridge.authorization.clone()?;
    Some(McpServer::Stdio(
        McpServerStdio::new(bridge.server_name.clone(), command)
            .args(vec!["mcp-bridge".into()])
            .env(vec![EnvVariable::new(BRIDGE_URL, endpoint), EnvVariable::new(BRIDGE_AUTHORIZATION, authorization)]),
    ))
}

/// What adapting the session's MCP servers to the agent's transports left out.
pub(crate) struct SkippedMcp {
    /// The servers the agent cannot use, by name (never an endpoint: it may embed a credential).
    pub(crate) names: Vec<String>,
    /// The transports the agent refused, for the notice ("HTTP", "SSE", "stdio").
    pub(crate) transports: Vec<&'static str>,
    /// Koko's HTTP server was among the skipped, so its tools are the ones at stake.
    pub(crate) http_skipped: bool,
    /// The stdio fallback stands in for the skipped Koko server, so its tools still arrive.
    pub(crate) fallback_applied: bool,
}

/// The MCP servers to offer an agent that reported `transports`, and what was skipped for it.
/// Each server is kept unless the agent refused its transport: an agent that reported no MCP
/// capabilities (`Unknown`) is offered the servers as built, since a missing capability field
/// is not a refusal. A skipped HTTP server (Koko's tools) is replaced by `fallback` — the
/// same tools over stdio — when the agent takes stdio and a fallback exists.
pub(crate) fn adapt_mcp_servers(
    servers: Vec<McpServer>,
    transports: McpTransports,
    fallback: Option<McpServer>,
) -> (Vec<McpServer>, Option<SkippedMcp>) {
    let mut kept = Vec::new();
    let mut names = Vec::new();
    let mut refused: Vec<&'static str> = Vec::new();
    let mut http_skipped = false;
    for server in servers {
        let (name, transport, support) = match &server {
            McpServer::Http(http) => (http.name.clone(), "HTTP", transports.http),
            McpServer::Sse(sse) => (sse.name.clone(), "SSE", transports.sse),
            McpServer::Stdio(stdio) => (stdio.name.clone(), "stdio", transports.stdio),
            _ => {
                kept.push(server);
                continue;
            }
        };
        if support == McpSupport::Unsupported {
            names.push(name);
            if !refused.contains(&transport) {
                refused.push(transport);
            }
            http_skipped |= transport == "HTTP";
        } else {
            kept.push(server);
        }
    }
    if names.is_empty() {
        return (kept, None);
    }
    let fallback_applied = http_skipped && transports.stdio != McpSupport::Unsupported && fallback.is_some();
    if fallback_applied {
        kept.extend(fallback);
    }
    (kept, Some(SkippedMcp { names, transports: refused, http_skipped, fallback_applied }))
}

/// The session notice for skipped MCP servers: what was skipped, why, and what the user loses.
/// Names servers only; an endpoint may embed a credential and never belongs in a notice.
pub(crate) fn skipped_mcp_notice(agent: &str, skipped: &SkippedMcp) -> String {
    let named = skipped.names.iter().map(|name| format!("'{name}'")).collect::<Vec<_>>().join(", ");
    let (subject, verb) = if skipped.names.len() == 1 { ("the MCP server", "was") } else { ("the MCP servers", "were") };
    let transports = match skipped.transports.as_slice() {
        [only] => only.to_string(),
        [first, second] => format!("{first} or {second}"),
        _ => "HTTP, SSE or stdio".to_string(),
    };
    if skipped.fallback_applied {
        format!(
            "{agent} doesn't support {transports} MCP servers, so {subject} {named} {verb} skipped. Koko tools reach it over stdio instead."
        )
    } else if skipped.http_skipped {
        format!(
            "Koko tools are unavailable in this session: {agent} doesn't support {transports} MCP servers, so {subject} {named} {verb} skipped."
        )
    } else {
        format!("{agent} doesn't support {transports} MCP servers, so {subject} {named} {verb} skipped.")
    }
}

/// A tool's name from ACP alone: its kind (when it says something), else the call's title.
pub(crate) fn tool_name(kind: &ToolKind, title: &str) -> String {
    let kind = serde_json::to_value(kind).ok().and_then(|kind| kind.as_str().map(str::to_string));
    if let Some(kind) = kind.filter(|kind| kind != "other") {
        return kind;
    }
    let title = title.trim();
    if title.is_empty() { "other".into() } else { title.to_string() }
}

/// A permission request's options as a card shows them, with ACP's own kind names (`allow_once`).
pub(crate) fn option_list(options: &[PermissionOption]) -> Vec<Value> {
    options
        .iter()
        .map(|o| json!({ "id": o.option_id.to_string(), "name": o.name, "kind": serde_json::to_value(o.kind).unwrap_or(Value::Null) }))
        .collect()
}

pub(crate) fn command_update(update: AvailableCommandsUpdate) -> DriverEvent {
    DriverEvent::CommandsUpdated(
        update
            .available_commands
            .into_iter()
            .map(|c| ProviderCommand { name: c.name, description: c.description, ..Default::default() })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NativeToolRestrictions;

    #[test]
    fn merged_blocks_are_one_text_per_run_and_images_between() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "a".into() },
                ContentPart::Text { text: String::new() },
                ContentPart::Skill { name: "s".into(), path: "/s".into() },
                ContentPart::Image { media_type: "image/png".into(), data: "x".into() },
                ContentPart::Text { text: String::new() },
            ],
        };
        let per_part = prompt_blocks(&message);
        assert_eq!(per_part.len(), 5);
        let merged = merge_text_blocks(per_part);
        let [ContentBlock::Text(text), ContentBlock::Image(_)] = merged.as_slice() else { panic!("{merged:?}") };
        assert_eq!(text.text, "a/s");
    }

    #[test]
    fn audio_goes_as_an_audio_block_in_its_original_format() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "listen".into() },
                ContentPart::Audio {
                    media_type: "audio/webm".into(),
                    data: "AAAA".into(),
                    name: Some("voice.webm".into()),
                    duration_ms: Some(1500),
                },
            ],
        };
        let blocks = prompt_blocks(&message);
        let [ContentBlock::Text(_), ContentBlock::Audio(audio)] = blocks.as_slice() else { panic!("{blocks:?}") };
        assert_eq!(audio.mime_type, "audio/webm");
        assert_eq!(audio.data, "AAAA");
    }

    #[test]
    fn an_agents_dollar_command_goes_back_as_its_own_text() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Skill { name: "review".into(), path: format!("{AGENT_SKILL_PREFIX}review") },
                ContentPart::Text { text: " the diff".into() },
            ],
        };
        let merged = merge_text_blocks(prompt_blocks(&message));
        let [ContentBlock::Text(text)] = merged.as_slice() else { panic!("{merged:?}") };
        assert_eq!(text.text, "$review the diff");
    }

    // Moved from the Cursor ACP driver: every flavor builds its MCP server here.
    #[test]
    fn builds_scoped_http_mcp_server_for_acp() {
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: Default::default(),
        };
        let servers = mcp_servers("Cursor", Some(&bridge)).unwrap();
        let [McpServer::Http(server)] = servers.as_slice() else { panic!("expected one HTTP MCP server") };
        assert_eq!(server.name, "koko");
        assert_eq!(server.url, "http://127.0.0.1:4199/native-tools/mcp");
        assert_eq!(server.headers[0].name, "Authorization");
        assert_eq!(server.headers[0].value, "Bearer session-capability");
    }

    #[test]
    fn rejects_required_coordinator_restrictions() {
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: NativeToolRestrictions { require_enforcement: true, ..Default::default() },
        };
        assert!(
            matches!(mcp_servers("Cursor", Some(&bridge)), Err(DriverError::Unsupported(message)) if message.contains("cannot enforce"))
        );
    }

    fn bridge_with_stdio() -> NativeToolBridge {
        NativeToolBridge {
            stdio_command: Some("/opt/koko/bin/koko".into()),
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: Default::default(),
        }
    }

    #[test]
    fn builds_stdio_fallback_server_for_acp() {
        let bridge = bridge_with_stdio();
        let Some(McpServer::Stdio(server)) = stdio_mcp_server(&bridge) else { panic!("expected a stdio MCP server") };
        assert_eq!(server.name, "koko");
        assert_eq!(server.command, std::path::PathBuf::from("/opt/koko/bin/koko"));
        assert_eq!(server.args, ["mcp-bridge"]);
        assert_eq!(
            server.env.iter().map(|var| (var.name.as_str(), var.value.as_str())).collect::<Vec<_>>(),
            [("KOKO_MCP_URL", "http://127.0.0.1:4199/native-tools/mcp"), ("KOKO_MCP_AUTHORIZATION", "session-capability")]
        );
        let mut no_command = bridge.clone();
        no_command.stdio_command = None;
        assert!(stdio_mcp_server(&no_command).is_none(), "no located CLI, no fallback");
    }

    #[test]
    fn adapting_servers_names_what_the_agent_cannot_use() {
        use McpSupport::{Supported, Unknown, Unsupported};
        let bridge = bridge_with_stdio();
        let http = || mcp_servers("Echo", Some(&bridge)).unwrap();
        let fallback = || stdio_mcp_server(&bridge);

        // Capability present, and capability unreported: the HTTP server goes as built, no skip.
        for http_support in [Supported, Unknown] {
            let (servers, skipped) =
                adapt_mcp_servers(http(), McpTransports { http: http_support, sse: Supported, stdio: Supported }, fallback());
            assert!(matches!(servers.as_slice(), [McpServer::Http(_)]), "{http_support:?} keeps the HTTP server");
            assert!(skipped.is_none(), "{http_support:?} skips nothing");
        }

        // Capability absent with a stdio fallback: the fallback stands in, the skip is named.
        let (servers, skipped) =
            adapt_mcp_servers(http(), McpTransports { http: Unsupported, sse: Supported, stdio: Supported }, fallback());
        assert!(matches!(servers.as_slice(), [McpServer::Stdio(_)]), "the stdio fallback replaces the HTTP server");
        let skipped = skipped.expect("the skip is reported");
        assert_eq!(skipped.names, ["koko"]);
        assert!(skipped.fallback_applied);
        let notice = skipped_mcp_notice("Echo", &skipped);
        assert!(notice.contains("'koko'") && notice.contains("stdio"), "{notice}");
        assert!(!notice.contains("127.0.0.1") && !notice.contains("session-capability"), "a notice names servers, not endpoints: {notice}");

        // Capability absent with no fallback to offer: nothing is sent, the loss is named.
        let (servers, skipped) = adapt_mcp_servers(http(), McpTransports { http: Unsupported, sse: Supported, stdio: Supported }, None);
        assert!(servers.is_empty());
        let skipped = skipped.expect("the skip is reported");
        assert!(!skipped.fallback_applied);
        let notice = skipped_mcp_notice("Echo", &skipped);
        assert!(notice.contains("Koko tools are unavailable in this session") && notice.contains("'koko'"), "{notice}");

        // An agent that also refuses stdio gets no fallback.
        let (servers, skipped) =
            adapt_mcp_servers(http(), McpTransports { http: Unsupported, sse: Supported, stdio: Unsupported }, fallback());
        assert!(servers.is_empty());
        assert!(!skipped.expect("the skip is reported").fallback_applied);

        // Each transport is judged on its own support: an SSE refusal skips only the SSE
        // server, keeps Koko's HTTP one, and draws no stdio fallback.
        let sse = McpServer::Sse(agent_client_protocol::schema::v1::McpServerSse::new("stream", "http://127.0.0.1:4199/sse"));
        let mut both = http();
        both.push(sse);
        let (servers, skipped) = adapt_mcp_servers(both, McpTransports { http: Supported, sse: Unsupported, stdio: Supported }, fallback());
        assert!(matches!(servers.as_slice(), [McpServer::Http(_)]), "the HTTP server stays: {servers:?}");
        let skipped = skipped.expect("the skip is reported");
        assert_eq!(skipped.names, ["stream"]);
        assert!(!skipped.http_skipped && !skipped.fallback_applied);
        let notice = skipped_mcp_notice("Echo", &skipped);
        assert!(notice.contains("SSE") && notice.contains("'stream'"), "{notice}");
        assert!(!notice.contains("unavailable"), "Koko's tools still arrive over HTTP: {notice}");

        // Nothing configured, nothing skipped, even for an agent without HTTP support.
        let (servers, skipped) =
            adapt_mcp_servers(Vec::new(), McpTransports { http: Unsupported, sse: Unsupported, stdio: Supported }, fallback());
        assert!(servers.is_empty() && skipped.is_none());
    }

    #[test]
    fn acp_command_update_reaches_the_composer() {
        let update = serde_json::from_value(json!({"availableCommands":[{"name":"review","description":"Review changes"}]})).unwrap();
        let DriverEvent::CommandsUpdated(commands) = command_update(update) else { panic!("wrong event") };
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].name, "review");
        assert_eq!(commands[0].description, "Review changes");
    }
}
