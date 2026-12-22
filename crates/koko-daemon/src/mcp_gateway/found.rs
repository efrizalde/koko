//! Servers named in the agents' own settings on this machine (#202).
//!
//! Read-only: nothing is started and no agent config is changed. A client only ever sees a masked
//! copy ([`masked`]); the real values stay inside the daemon and are copied into the secret store
//! when the user adds the server.

use std::collections::BTreeMap;
use std::path::PathBuf;

use koko_protocol::*;
use serde_json::Value;

/// One server as an agent's settings describe it, with its real values.
#[derive(Debug, Clone)]
pub(crate) struct Found {
    pub harness: ProviderKind,
    pub name: String,
    pub transport: McpGatewayTransport,
}

/// Harnesses whose settings name MCP servers in a shape Koko reads.
const HARNESSES: [ProviderKind; 5] =
    [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Omp, ProviderKind::Pi];

/// Every server the agents' machine-wide settings name, in harness then name order.
pub(crate) fn discover(settings: &koko_protocol::Settings) -> Vec<Found> {
    let mut found = Vec::new();
    for kind in HARNESSES {
        let provider = crate::settings::provider_settings(settings, kind, None);
        let env = crate::provider_accounts::environment(&provider, kind, "default").unwrap_or_default();
        let servers = if kind == ProviderKind::Codex {
            codex_servers(&env)
        } else {
            koko_drivers::coordinator_mcp::servers(kind, &koko_drivers::ProbeContext { binary: None, cwd: None, env })
        };
        for (name, config) in servers {
            if let Some(transport) = transport(kind, &config) {
                found.push(Found { harness: kind, name, transport });
            }
        }
    }
    found
}

/// The real transport of one found server.
pub(crate) fn lookup(settings: &koko_protocol::Settings, harness: ProviderKind, name: &str) -> Option<McpGatewayTransport> {
    discover(settings).into_iter().find(|f| f.harness == harness && f.name == name).map(|f| f.transport)
}

/// What a client may see: every value that is not a `${NAME}` reference becomes a secret with no
/// value, and the name becomes a valid gateway name.
pub(crate) fn masked(found: &Found, configured: &[McpGatewayServer]) -> McpGatewayFoundServer {
    let mut transport = found.transport.clone();
    let values = match &mut transport {
        McpGatewayTransport::Stdio { env, .. } => env,
        McpGatewayTransport::Http { headers, .. } => headers,
    };
    for value in values.values_mut() {
        if !value.value.as_deref().is_some_and(|v| v.contains("${")) {
            *value = McpGatewayValue { value: None, secret: true };
        }
    }
    let name = gateway_name(&found.name);
    let added = configured.iter().any(|server| server.name == name || same_target(&server.transport, &found.transport));
    McpGatewayFoundServer {
        harness: found.harness,
        name: found.name.clone(),
        server: McpGatewayServer {
            name,
            enabled: false,
            transport,
            scope: McpGatewayScope::default(),
            process: McpGatewayProcess::Auto,
            keep_running: false,
        },
        added,
    }
}

fn same_target(a: &McpGatewayTransport, b: &McpGatewayTransport) -> bool {
    match (a, b) {
        (McpGatewayTransport::Stdio { command: c1, args: a1, .. }, McpGatewayTransport::Stdio { command: c2, args: a2, .. }) => {
            c1 == c2 && a1 == a2
        }
        (McpGatewayTransport::Http { url: u1, .. }, McpGatewayTransport::Http { url: u2, .. }) => u1 == u2,
        _ => false,
    }
}

/// A valid gateway name from an agent's server name: lowercase, `-` for anything else, starting
/// with a letter, never Koko's own prefix.
pub(crate) fn gateway_name(raw: &str) -> String {
    let mut name = String::new();
    for c in raw.chars() {
        let c = c.to_ascii_lowercase();
        let c = if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' { c } else { '-' };
        if !(c == '-' && name.ends_with('-')) {
            name.push(c);
        }
    }
    let mut name = name.trim_matches('-').to_owned();
    if !name.starts_with(|c: char| c.is_ascii_lowercase()) || name.starts_with("koko") {
        name = format!("mcp-{name}");
    }
    name.truncate(MCP_GATEWAY_MAX_NAME_LEN);
    let name = name.trim_end_matches('-').to_owned();
    if mcp_gateway_valid_server_name(&name) { name } else { "server".to_owned() }
}

fn strings(value: Option<&Value>) -> BTreeMap<String, McpGatewayValue> {
    value
        .and_then(Value::as_object)
        .map(|map| map.iter().filter_map(|(key, value)| Some((key.clone(), McpGatewayValue::plain(value.as_str()?.to_owned())))).collect())
        .unwrap_or_default()
}

/// Claude Code, Omp and Pi share one shape; OpenCode has its own.
fn transport(kind: ProviderKind, config: &Value) -> Option<McpGatewayTransport> {
    let kind_field = config.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == ProviderKind::Opencode {
        return match kind_field {
            "remote" => {
                Some(McpGatewayTransport::Http { url: config.get("url")?.as_str()?.to_owned(), headers: strings(config.get("headers")) })
            }
            _ => {
                let mut parts = config.get("command")?.as_array()?.iter().map(|v| v.as_str().map(str::to_owned));
                let command = parts.next()??;
                let args = parts.collect::<Option<Vec<_>>>()?;
                Some(McpGatewayTransport::Stdio { command, args, cwd: None, env: strings(config.get("environment")) })
            }
        };
    }
    match kind_field {
        // Server-sent events is the older protocol the gateway's client does not speak.
        "sse" => None,
        "http" | "streamable-http" | "streamable_http" => {
            Some(McpGatewayTransport::Http { url: config.get("url")?.as_str()?.to_owned(), headers: strings(config.get("headers")) })
        }
        _ if config.get("command").is_none() && config.get("url").is_some() => {
            Some(McpGatewayTransport::Http { url: config.get("url")?.as_str()?.to_owned(), headers: strings(config.get("headers")) })
        }
        _ => Some(McpGatewayTransport::Stdio {
            command: config.get("command")?.as_str()?.to_owned(),
            args: config
                .get("args")
                .and_then(Value::as_array)
                .map(|args| args.iter().filter_map(|a| a.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            cwd: config.get("cwd").and_then(Value::as_str).map(str::to_owned),
            env: strings(config.get("env")),
        }),
    }
}

/// Codex keeps its servers in `config.toml` under `[mcp_servers.<name>]`.
fn codex_servers(env: &BTreeMap<String, String>) -> BTreeMap<String, Value> {
    let var = |key: &str| env.get(key).cloned().or_else(|| std::env::var(key).ok());
    let Some(home) = var("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| var("HOME").or_else(|| var("USERPROFILE")).map(|h| PathBuf::from(h).join(".codex")))
    else {
        return BTreeMap::new();
    };
    let path = home.join("config.toml");
    if std::fs::metadata(&path).map(|m| m.len() > 2 * 1024 * 1024).unwrap_or(true) {
        return BTreeMap::new();
    }
    std::fs::read_to_string(&path).ok().map(|raw| codex_from_toml(&raw)).unwrap_or_default()
}

pub(crate) fn codex_from_toml(raw: &str) -> BTreeMap<String, Value> {
    let Ok(document) = raw.parse::<toml_edit::DocumentMut>() else { return BTreeMap::new() };
    let Some(servers) = document.get("mcp_servers").and_then(toml_edit::Item::as_table_like) else { return BTreeMap::new() };
    let mut result = BTreeMap::new();
    for (name, item) in servers.iter() {
        let Some(table) = item.as_table_like() else { continue };
        let text = |key: &str| table.get(key).and_then(toml_edit::Item::as_str).map(str::to_owned);
        if table.get("enabled").and_then(toml_edit::Item::as_bool) == Some(false) {
            continue;
        }
        let map = |key: &str| -> serde_json::Map<String, Value> {
            table
                .get(key)
                .and_then(toml_edit::Item::as_table_like)
                .map(|t| t.iter().filter_map(|(k, v)| Some((k.to_owned(), Value::from(v.as_str()?)))).collect())
                .unwrap_or_default()
        };
        let mut config = serde_json::Map::new();
        if let Some(command) = text("command") {
            let args: Vec<Value> = table
                .get("args")
                .and_then(toml_edit::Item::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(Value::from)).collect())
                .unwrap_or_default();
            let mut env = map("env");
            // `env_vars` forwards the daemon's own values by name.
            if let Some(names) = table.get("env_vars").and_then(toml_edit::Item::as_array) {
                for name in names.iter().filter_map(|v| v.as_str()) {
                    env.entry(name.to_owned()).or_insert_with(|| Value::from(format!("${{{name}}}")));
                }
            }
            config.insert("command".into(), command.into());
            config.insert("args".into(), args.into());
            if let Some(cwd) = text("cwd") {
                config.insert("cwd".into(), cwd.into());
            }
            config.insert("env".into(), env.into());
        } else if let Some(url) = text("url") {
            let mut headers = map("http_headers");
            if let Some(name) = text("bearer_token_env_var") {
                headers.insert("Authorization".into(), Value::from(format!("Bearer ${{{name}}}")));
            }
            for (header, name) in map("env_http_headers") {
                if let Some(name) = name.as_str() {
                    headers.insert(header, Value::from(format!("${{{name}}}")));
                }
            }
            config.insert("type".into(), "http".into());
            config.insert("url".into(), url.into());
            config.insert("headers".into(), headers.into());
        } else {
            continue;
        }
        result.insert(name.to_owned(), Value::Object(config));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_become_valid_gateway_names() {
        assert_eq!(gateway_name("github"), "github");
        assert_eq!(gateway_name("My.Server_2"), "my-server-2");
        assert_eq!(gateway_name("koko-helper"), "mcp-koko-helper");
        assert_eq!(gateway_name("1password"), "mcp-1password");
        assert_eq!(gateway_name("__"), "mcp");
        assert!(mcp_gateway_valid_server_name(&gateway_name(&"x".repeat(200))));
    }

    #[test]
    fn claude_and_opencode_shapes_are_read() {
        let stdio =
            transport(ProviderKind::ClaudeCode, &serde_json::json!({ "command": "npx", "args": ["-y", "pkg"], "env": { "TOKEN": "abc" } }))
                .unwrap();
        assert!(
            matches!(&stdio, McpGatewayTransport::Stdio { command, args, env, .. } if command == "npx" && args.len() == 2 && env["TOKEN"].value.as_deref() == Some("abc"))
        );
        let http = transport(ProviderKind::ClaudeCode, &serde_json::json!({ "type": "http", "url": "https://x.dev/mcp" })).unwrap();
        assert!(matches!(http, McpGatewayTransport::Http { url, .. } if url == "https://x.dev/mcp"));
        assert!(transport(ProviderKind::ClaudeCode, &serde_json::json!({ "type": "sse", "url": "https://x.dev/sse" })).is_none());
        let local = transport(
            ProviderKind::Opencode,
            &serde_json::json!({ "type": "local", "command": ["bunx", "tool"], "environment": { "A": "1" } }),
        )
        .unwrap();
        assert!(matches!(local, McpGatewayTransport::Stdio { command, args, .. } if command == "bunx" && args == ["tool"]));
    }

    #[test]
    fn codex_toml_is_read_and_bearer_tokens_stay_references() {
        let servers = codex_from_toml(
            r#"
[mcp_servers.docs]
command = "docs-mcp"
args = ["--stdio"]
env = { KEY = "value" }
env_vars = ["HOME_TOKEN"]

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"

[mcp_servers.off]
command = "x"
enabled = false
"#,
        );
        assert_eq!(servers.keys().collect::<Vec<_>>(), ["docs", "linear"]);
        let docs = transport(ProviderKind::Codex, &servers["docs"]).unwrap();
        assert!(matches!(&docs, McpGatewayTransport::Stdio { env, .. } if env["HOME_TOKEN"].value.as_deref() == Some("${HOME_TOKEN}")));
        let linear = transport(ProviderKind::Codex, &servers["linear"]).unwrap();
        assert!(
            matches!(&linear, McpGatewayTransport::Http { headers, .. } if headers["Authorization"].value.as_deref() == Some("Bearer ${LINEAR_TOKEN}"))
        );
    }

    #[test]
    fn a_client_sees_no_literal_values() {
        let found = Found {
            harness: ProviderKind::ClaudeCode,
            name: "GitHub".into(),
            transport: McpGatewayTransport::Stdio {
                command: "gh-mcp".into(),
                args: vec![],
                cwd: None,
                env: BTreeMap::from([
                    ("TOKEN".into(), McpGatewayValue::plain("ghp_literal")),
                    ("HOME_DIR".into(), McpGatewayValue::plain("${HOME}")),
                ]),
            },
        };
        let view = masked(&found, &[]);
        assert_eq!(view.server.name, "github");
        assert!(!view.server.enabled && !view.added);
        let McpGatewayTransport::Stdio { env, .. } = &view.server.transport else { panic!() };
        assert_eq!(env["TOKEN"], McpGatewayValue { value: None, secret: true });
        assert_eq!(env["HOME_DIR"].value.as_deref(), Some("${HOME}"));
        assert!(!serde_json::to_string(&view).unwrap().contains("ghp_literal"));
    }
}
