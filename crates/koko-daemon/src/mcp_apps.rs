//! MCP Apps (SEP-1865) in threads, ported from T3 Code (`packages/shared/src/mcpApp.ts`, `apps/server/src/mcpApps/`).
//!
//! A driver reports an app tool call (`DriverEvent::McpAppFound`); the daemon reads its `ui://` document through the
//! live session, snapshots it with the app's own CSP into `html_visuals` and appends `McpAppAttached`. Clients open
//! it through a one-use `/visual-frame/{ticket}` served with that CSP and a sandbox without `allow-same-origin`, and
//! proxy the app's `tools/call` and `resources/read` here (`threads.mcp_apps.*`), where the tool's visibility is checked.
use anyhow::{Result, bail, ensure};
use koko_protocol::*;
use serde_json::Value;
use std::time::Duration;

pub(crate) const MAX_HTML_BYTES: usize = 5 * 1024 * 1024;
/// A slow read leaves a plain tool row; it never holds the session's stream.
pub(crate) const CAPTURE_TIMEOUT: Duration = Duration::from_secs(20);
/// Tool calls and reads an app makes: long enough for a real tool, short enough that a hung server frees the request.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const MODEL_CONTEXT_MAX_BYTES: usize = 16 * 1024;
const MAX_DOMAINS: usize = 32;
const MAX_DOMAIN_LENGTH: usize = 256;
const DOCUMENT_MESSAGE: &str = "koko-mcp-app-document";
pub(crate) const COLOR_SCHEME_PARAM: &str = "koko-color-scheme";

/// `scheme://host[:port]` with an optional `*.` subdomain wildcard and nothing else, so a declared origin can never widen
/// the policy (no `'self'`, no paths, no bare `*`, no extra directives).
fn plain_origin(domain: &str) -> bool {
    if domain.len() > MAX_DOMAIN_LENGTH {
        return false;
    }
    let lower = domain.to_ascii_lowercase();
    let Some(rest) = ["https://", "http://", "wss://", "ws://"].iter().find_map(|scheme| lower.strip_prefix(scheme)) else { return false };
    let rest = rest.strip_prefix("*.").unwrap_or(rest);
    let (host, port) = match rest.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    let label = |label: &str| !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    port.is_none_or(|port| (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())) && host.split('.').all(label)
}

fn read_domains(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(domains)) = value else { return Vec::new() };
    domains.iter().filter_map(Value::as_str).filter(|domain| plain_origin(domain)).take(MAX_DOMAINS).map(str::to_owned).collect()
}

/// The resource's `_meta.ui.csp`, keeping only plain origins.
pub(crate) fn read_csp(value: Option<&Value>) -> Option<McpAppCsp> {
    let value = value.filter(|value| value.is_object())?;
    let csp = McpAppCsp {
        connect_domains: read_domains(value.get("connectDomains")),
        resource_domains: read_domains(value.get("resourceDomains")),
        frame_domains: read_domains(value.get("frameDomains")),
        base_uri_domains: read_domains(value.get("baseUriDomains")),
    };
    (csp != McpAppCsp::default()).then_some(csp)
}

pub(crate) fn read_permissions(value: Option<&Value>) -> Option<McpAppPermissions> {
    let value = value.filter(|value| value.is_object())?;
    let asked = |key: &str| value.get(key).is_some_and(Value::is_object);
    let permissions = McpAppPermissions {
        camera: asked("camera"),
        microphone: asked("microphone"),
        geolocation: asked("geolocation"),
        clipboard_write: asked("clipboardWrite"),
    };
    (permissions != McpAppPermissions::default()).then_some(permissions)
}

/// The app's policy: nothing it did not declare, never `'self'` (which would reach the daemon), no network by default.
pub(crate) fn content_security_policy(csp: Option<&McpAppCsp>) -> String {
    let empty = McpAppCsp::default();
    let csp = csp.unwrap_or(&empty);
    let resources = csp.resource_domains.join(" ");
    let list = |domains: &[String], fallback: &str| if domains.is_empty() { fallback.to_owned() } else { domains.join(" ") };
    let with = |prefix: &str, extra: &str| format!("{prefix} {extra}").trim().to_owned();
    [
        "default-src 'none'".to_owned(),
        with("script-src 'unsafe-inline'", &resources),
        with("style-src 'unsafe-inline'", &resources),
        with("img-src data: blob:", &resources),
        with("font-src data:", &resources),
        with("media-src data: blob:", &resources),
        format!("connect-src {}", list(&csp.connect_domains, "'none'")),
        // A blob: frame holds HTML the app already has and inherits its opaque origin, sandbox and policy.
        with("frame-src blob:", &csp.frame_domains.join(" ")),
        "object-src 'none'".to_owned(),
        format!("base-uri {}", list(&csp.base_uri_domains, "'none'")),
        "form-action 'none'".to_owned(),
    ]
    .join("; ")
}

/// The frame route's header: the sandbox keeps the origin opaque, and the document's own copy can only tighten it.
pub(crate) fn frame_policy(app: &McpApp) -> String {
    format!(
        "sandbox allow-scripts allow-forms; {}; frame-ancestors tauri://localhost http://tauri.localhost http://localhost:1420 'self'",
        content_security_policy(app.csp.as_ref())
    )
}

fn escape_attribute(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;")
}

/// Length of a leading BOM, whitespace and `<!doctype …>`, if the document starts with one.
fn doctype_len(html: &str) -> Option<usize> {
    let start = html.len() - html.trim_start_matches('\u{feff}').trim_start().len();
    let rest = &html[start..];
    rest.get(..9).filter(|head| head.eq_ignore_ascii_case("<!doctype")).and_then(|_| rest.find('>')).map(|end| start + end + 1)
}

/// The policy goes right after the doctype (standards mode is kept; the parser moves it into the head).
fn inject_csp(html: &str, csp: Option<&McpAppCsp>) -> String {
    let meta = format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{}\">", escape_attribute(&content_security_policy(csp)));
    match doctype_len(html) {
        Some(end) => format!("{}{meta}{}", &html[..end], &html[end..]),
        None => format!("<!doctype html>{meta}{html}"),
    }
}

/// The resource's HTML and `_meta.ui`, bounded before it is decoded.
fn read_document(contents: &[Value], uri: &str) -> Result<Option<(String, Option<Value>)>> {
    use base64::Engine as _;
    for content in contents {
        if content.get("uri").and_then(Value::as_str).is_some_and(|got| got != uri) {
            continue;
        }
        let mime: String = content.get("mimeType").and_then(Value::as_str).unwrap_or("").chars().filter(|c| !c.is_whitespace()).collect();
        if !mime.eq_ignore_ascii_case(koko_drivers::mcp_apps::MCP_APP_MIME_TYPE) {
            continue;
        }
        let html = if let Some(text) = content.get("text").and_then(Value::as_str) {
            ensure!(text.len() <= MAX_HTML_BYTES, "The app's page is larger than 5 MB.");
            text.to_owned()
        } else if let Some(blob) = content.get("blob").and_then(Value::as_str) {
            ensure!(blob.len() <= MAX_HTML_BYTES.div_ceil(3) * 4, "The app's page is larger than 5 MB.");
            String::from_utf8(base64::engine::general_purpose::STANDARD.decode(blob)?)?
        } else {
            continue;
        };
        if html.trim().is_empty() {
            continue;
        }
        return Ok(Some((html, content.pointer("/_meta/ui").cloned())));
    }
    Ok(None)
}

/// The app reference and the document to store: the app's HTML with its CSP, or `None` when the resource holds no app.
pub(crate) fn snapshot(server: &str, tool: &str, resource_uri: &str, read: &Value) -> Result<Option<(McpApp, String)>> {
    ensure!(resource_uri.starts_with(koko_drivers::mcp_apps::MCP_APP_RESOURCE_SCHEME), "Not an app resource.");
    let contents = read.get("contents").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let Some((html, ui)) = read_document(contents, resource_uri)? else { return Ok(None) };
    let csp = read_csp(ui.as_ref().and_then(|ui| ui.get("csp")));
    let app = McpApp {
        id: uuid::Uuid::now_v7(),
        server: server.to_owned(),
        tool: tool.to_owned(),
        resource_uri: resource_uri.to_owned(),
        permissions: read_permissions(ui.as_ref().and_then(|ui| ui.get("permissions"))),
        prefers_border: ui.as_ref().and_then(|ui| ui.get("prefersBorder")).and_then(Value::as_bool),
        csp,
    };
    let html = inject_csp(&html, app.csp.as_ref());
    Ok(Some((app, html)))
}

/// What the frame serves: the stored document with T3's bootstraps ahead of the app's own scripts, after its policy.
/// - the color scheme before `ui/initialize` (from the frame URL's fragment) and after it;
/// - an empty `document.cookie` instead of the opaque origin's SecurityError;
/// - first, a private port that binds the host bridge to this document, not to the frame's window, which outlives it.
pub(crate) fn served_document(stored: &str) -> String {
    let theme = format!(
        r#"<script>(()=>{{try{{const m=/[#&]{COLOR_SCHEME_PARAM}=(light|dark)/.exec(location.hash);if(m){{const meta=document.createElement("meta");meta.name="color-scheme";meta.content=m[1];document.head.append(meta)}}}}catch{{}}window.addEventListener("message",e=>{{if(e.source!==window.parent)return;const d=e.data;if(!d||d.jsonrpc!=="2.0")return;const t=d.method==="ui/notifications/host-context-changed"?d.params?.theme:d.id!==undefined&&d.method===undefined?d.result?.hostContext?.theme:undefined;if(t==="light"||t==="dark")document.documentElement.style.colorScheme=t}})}})();</script>"#
    );
    let cookie = r#"<script>(function(){try{void document.cookie;}catch(error){if(error&&error.name==="SecurityError"){Object.defineProperty(document,"cookie",{configurable:true,get:function(){return "";},set:function(){}});}}})();</script>"#;
    let bridge = format!(
        r#"<script>(function(){{var host=window.parent,port=new MessageChannel(),own=port.port1;own.onmessage=function(event){{var data=event.data;if(!data)return;if("alive" in data)own.postMessage({{alive:data.alive}});else window.dispatchEvent(new MessageEvent("message",{{data:data.message,origin:data.origin,source:host}}));}};host.postMessage({{koko:"{DOCUMENT_MESSAGE}"}},"*",[port.port2]);}})();</script>"#
    );
    // Keep the stored policy ahead of every script, these included.
    let mut end = doctype_len(stored).unwrap_or(0);
    let rest = &stored[end..];
    let trimmed = rest.trim_start();
    if trimmed.starts_with("<meta http-equiv=\"Content-Security-Policy\"")
        && let Some(close) = trimmed.find('>')
    {
        end += rest.len() - trimmed.len() + close + 1;
    }
    format!("{}{bridge}{cookie}{theme}{}", &stored[..end], &stored[end..])
}

// ---- model context (`ui/update-model-context`, T3 Code's `McpAppRequests.updateModelContext` and `McpAppModelContext`) ----

/// The note an app's `ui/update-model-context` sets: its text blocks and its structured content as JSON, one per line.
/// Empty content clears the note.
pub(crate) fn context_text(content: Option<&[Value]>, structured: Option<&Value>) -> Result<String> {
    let mut texts = Vec::new();
    for block in content.unwrap_or_default() {
        match (block.get("type").and_then(Value::as_str), block.get("text").and_then(Value::as_str)) {
            (Some("text"), Some(text)) => texts.push(text.to_owned()),
            _ => bail!("Only text and structured content are supported."),
        }
    }
    if let Some(structured) = structured {
        ensure!(structured.is_object(), "Only text and structured content are supported.");
        texts.push(structured.to_string());
    }
    let text = texts.join("\n");
    ensure!(text.len() <= MODEL_CONTEXT_MAX_BYTES, "Model context is too large.");
    Ok(text)
}

/// T3's key for a note: the tool call id alone is unique and needs no escaping (server and tool names are free text).
fn context_key(tool_call_id: &str) -> String {
    let id: String = tool_call_id.chars().map(|c| if c.is_ascii_alphanumeric() || "_.-".contains(c) { c } else { '_' }).collect();
    format!("mcp_app_{id}")
}

/// What a completed turn records as delivered: each note's tool call id and the digest of its text.
pub(crate) type Delivery = Vec<(String, String)>;

pub(crate) fn context_digest(text: &str) -> String {
    use base64::Engine as _;
    use sha2::Digest as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(text.as_bytes()))
}

/// The notes to put ahead of a provider turn's message, as quoted user input (app-written, never instructions), and the
/// delivery to record if the turn completes (every note's digest). Only notes `session` has not received in their
/// current text go; a message that is a slash command carries none, so its notes wait for the next turn. Claude's copy
/// names when the app set each note (`ClaudeAdapterV2.withClaudeAppContext`); Codex's is the quoted form it resends
/// (`CodexAdapterV2`).
pub(crate) fn provider_context(
    notes: &[koko_store::McpAppNote],
    session: Option<&str>,
    claude: bool,
    message: &UserMessage,
) -> Option<(Vec<ContentPart>, Delivery)> {
    let slash = matches!(message.parts.as_slice(), [ContentPart::Text { text }] if text.starts_with('/'));
    if notes.is_empty() || slash {
        return None;
    }
    let digests: Delivery = notes.iter().map(|note| (note.tool_call_id.clone(), context_digest(&note.text))).collect();
    let parts: Vec<ContentPart> = notes
        .iter()
        .zip(&digests)
        .filter(|(note, (_, digest))| {
            !(session.is_some() && note.delivered_session.as_deref() == session && note.delivered_digest.as_deref() == Some(digest))
        })
        .map(|(note, _)| {
            let key = context_key(&note.tool_call_id);
            let updated = if claude { format!(" updated_at=\"{}\"", note.updated_at) } else { String::new() };
            ContentPart::Text { text: format!("<external_{key}{updated}>{}</external_{key}>", note.text) }
        })
        .collect();
    (!parts.is_empty()).then_some((parts, digests))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_policy_never_loosens_past_what_the_app_declared() {
        let none = content_security_policy(None);
        assert!(none.contains("connect-src 'none'"), "no network unless declared: {none}");
        assert!(none.contains("default-src 'none'") && none.contains("base-uri 'none'") && none.contains("form-action 'none'"));
        assert!(!none.contains("'self'") && !none.contains("https:"), "{none}");
        let declared = read_csp(Some(&json!({
            "connectDomains": ["https://api.example.com", "'self'", "*", "https:", "https://x.com; script-src *", "https://a.com/path", "wss://live.example.com:8443"],
            "resourceDomains": ["https://*.cdn.example.com", "javascript:alert(1)", "data:"],
            "frameDomains": "https://not-a-list.example.com",
            "baseUriDomains": [42, "http://localhost:4199"],
        })))
        .unwrap();
        assert_eq!(declared.connect_domains, ["https://api.example.com", "wss://live.example.com:8443"]);
        assert_eq!(declared.resource_domains, ["https://*.cdn.example.com"]);
        assert!(declared.frame_domains.is_empty());
        let policy = content_security_policy(Some(&declared));
        assert!(policy.contains("connect-src https://api.example.com wss://live.example.com:8443"));
        assert!(policy.contains("script-src 'unsafe-inline' https://*.cdn.example.com"));
        assert!(!policy.contains("'self'") && !policy.contains(" * ") && !policy.contains("javascript:"), "{policy}");
        assert_eq!(policy.matches(';').count(), none.matches(';').count(), "a domain never adds a directive");
        assert!(read_csp(Some(&json!({"connectDomains": ["'self'"]}))).is_none(), "nothing usable is no policy at all");
        let header = frame_policy(&McpApp {
            id: uuid::Uuid::nil(),
            server: "s".into(),
            tool: "t".into(),
            resource_uri: "ui://s/t".into(),
            csp: None,
            permissions: None,
            prefers_border: None,
        });
        assert!(header.starts_with("sandbox allow-scripts allow-forms;") && !header.contains("allow-same-origin"));
        assert!(header.contains("frame-ancestors tauri://localhost http://tauri.localhost http://localhost:1420 'self'"));
    }

    #[test]
    fn snapshots_carry_the_policy_ahead_of_every_script() {
        let read = json!({"contents":[
            {"uri":"ui://other","mimeType":"text/html;profile=mcp-app","text":"<p>wrong</p>"},
            {"uri":"ui://c/app","mimeType":"text/html; profile=mcp-app","text":"<!DOCTYPE html><html><script>x()</script>",
             "_meta":{"ui":{"prefersBorder":true,"permissions":{"clipboardWrite":{}},"csp":{"connectDomains":["https://api.example.com"]}}}}
        ]});
        let (app, html) = snapshot("c", "show", "ui://c/app", &read).unwrap().unwrap();
        assert_eq!(app.prefers_border, Some(true));
        assert!(app.permissions.unwrap().clipboard_write);
        assert!(html.starts_with("<!DOCTYPE html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';"));
        assert!(html.contains("connect-src https://api.example.com"));
        let served = served_document(&html);
        let policy = served.find("Content-Security-Policy").unwrap();
        assert!(policy < served.find("<script>").unwrap(), "the policy applies to the bootstraps too");
        assert!(served.find(DOCUMENT_MESSAGE).unwrap() < served.find("x()").unwrap(), "the bridge port is the first script");
        assert!(
            snapshot("c", "show", "ui://c/none", &json!({"contents":[{"uri":"ui://c/none","mimeType":"text/html","text":"<p>x</p>"}]}))
                .unwrap()
                .is_none()
        );
        let huge = json!({"contents":[{"mimeType":"text/html;profile=mcp-app","text":"x".repeat(MAX_HTML_BYTES + 1)}]});
        assert!(snapshot("c", "show", "ui://c/app", &huge).is_err());
        assert!(snapshot("c", "show", "https://c/app", &read).is_err());
        let bare = snapshot("c", "show", "ui://c/app", &json!({"contents":[{"mimeType":"text/html;profile=mcp-app","text":"<p>hi</p>"}]}))
            .unwrap()
            .unwrap()
            .1;
        assert!(bare.starts_with("<!doctype html><meta http-equiv=\"Content-Security-Policy\""));
    }

    #[test]
    fn a_document_starting_with_wide_characters_is_not_a_doctype() {
        // Nine bytes can land inside a multi-byte character; slicing there
        // would panic on an app page that starts with emoji or accents.
        for html in ["\u{1f380}\u{1f380}\u{1f380}<p>hi</p>", "\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}<p>hi</p>"] {
            assert_eq!(doctype_len(html), None, "{html}");
            let stored = inject_csp(html, None);
            assert!(stored.starts_with("<!doctype html><meta http-equiv=\"Content-Security-Policy\""), "{stored}");
            assert!(stored.ends_with(html), "{stored}");
            assert!(served_document(&stored).contains(html));
        }
        assert_eq!(doctype_len("<!DOCTYPE html><p>hi</p>"), Some(15));
    }

    #[test]
    fn model_context_goes_ahead_of_the_message_until_the_session_has_it() {
        assert_eq!(context_text(Some(&[json!({"type":"text","text":"count"})]), Some(&json!({"n":1}))).unwrap(), "count\n{\"n\":1}");
        assert!(context_text(Some(&[json!({"type":"image","data":"x"})]), None).is_err());
        assert!(context_text(Some(&[json!({"type":"text","text":"x".repeat(MODEL_CONTEXT_MAX_BYTES + 1)})]), None).is_err());
        let note = |id: &str, text: &str, delivered: Option<(&str, &str)>| koko_store::McpAppNote {
            tool_call_id: id.into(),
            server: "counter".into(),
            tool: "show".into(),
            text: text.into(),
            updated_at: "2026-11-29T00:00:00+00:00".into(),
            delivered_digest: delivered.map(|(_, text)| context_digest(text)),
            delivered_session: delivered.map(|(session, _)| session.into()),
        };
        let message = UserMessage::text("next");
        let notes = [note("toolu_1", "count is 4", Some(("s1", "count is 4"))), note("toolu/2", "draft", Some(("s1", "older")))];
        let (parts, delivered) = provider_context(&notes, Some("s1"), true, &message).unwrap();
        assert_eq!(parts.len(), 1, "an unchanged note the session has is not sent again");
        assert!(
            matches!(&parts[0], ContentPart::Text { text } if text == "<external_mcp_app_toolu_2 updated_at=\"2026-11-29T00:00:00+00:00\">draft</external_mcp_app_toolu_2>")
        );
        assert_eq!(delivered.len(), 2, "a completed turn records every note");
        let (parts, _) = provider_context(&notes, Some("s2"), false, &message).unwrap();
        assert_eq!(parts.len(), 2, "another session has none of them");
        assert!(
            matches!(&parts[0], ContentPart::Text { text } if text == "<external_mcp_app_toolu_1>count is 4</external_mcp_app_toolu_1>")
        );
        assert!(provider_context(&notes, None, true, &UserMessage::text("/compact")).is_none(), "a slash command carries none");
        assert!(provider_context(&notes[..1], Some("s1"), true, &message).is_none());
    }
}
