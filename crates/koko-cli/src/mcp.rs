//! `koko mcp`: manage MCP gateway servers from the command line.
//!
//! The daemon already exposes the whole gateway (`mcp_gateway.*`); this is
//! only the terminal surface over it, so a headless or remote machine can be
//! set up and checked without opening desktop Settings. Secret values are
//! never printed: the daemon's views already strip them, and every view is
//! redacted again here before it reaches plain or `--json` output.

use std::future::Future;
use std::io::Read;

use anyhow::{Result, anyhow};
use clap::Subcommand;
use koko_client::Client;
use koko_protocol::methods::*;
use koko_protocol::*;

#[derive(Subcommand)]
pub enum McpCmd {
    /// Show whether the gateway is on and each server with its state.
    List {
        /// Check each enabled server first, so the states are fresh.
        #[arg(long)]
        probe: bool,
    },
    /// Turn the gateway on.
    Enable,
    /// Turn the gateway off.
    Disable,
    /// Add or replace a server from its JSON form, the same shape the daemon
    /// stores. Use `-` as the JSON to read it from standard input instead:
    /// that keeps secret values out of shell history and the process list.
    /// Values marked secret go to the secret store and are never printed back.
    Save {
        /// The server's name. The JSON may leave `name` out, or repeat this.
        name: String,
        /// The server as JSON, or `-` to read it from standard input.
        json: String,
        /// Rename the existing server with this name, moving its stored
        /// secrets to the new name.
        #[arg(long)]
        rename_from: Option<String>,
    },
    /// Remove a server and its stored secrets.
    Remove { name: String },
    /// List servers named in the agents' own settings on this machine.
    Found,
    /// Check one server now and show the resulting state.
    Check { name: String },
}

fn state_label(state: McpGatewayServerState) -> &'static str {
    match state {
        McpGatewayServerState::Connected => "connected",
        McpGatewayServerState::NeedsSignIn => "needs-sign-in",
        McpGatewayServerState::Failed => "failed",
        McpGatewayServerState::NotRunning => "not-running",
        McpGatewayServerState::Off => "off",
        McpGatewayServerState::Unknown => "unknown",
    }
}

/// One server as a stable plain line: name, state, tool count, then the
/// problem sentence and any missing secret or variable names it has.
fn server_line(view: &McpGatewayServerView) -> String {
    let status = &view.status;
    let tools = status.tools.len();
    let mut line = format!("{}  {}  {} {}", view.server.name, state_label(status.state), tools, if tools == 1 { "tool" } else { "tools" });
    let problem = status.problem.as_deref().filter(|problem| !problem.trim().is_empty()).or_else(|| {
        (status.state == McpGatewayServerState::NeedsSignIn)
            .then_some("The server refused Koko's credentials. Add its token as a secret header, then check it again.")
    });
    if let Some(problem) = problem {
        line.push_str("  ");
        line.push_str(problem);
    }
    if !status.missing_secrets.is_empty() {
        line.push_str(&format!("  missing secrets: {}", status.missing_secrets.join(", ")));
    }
    if !status.missing_variables.is_empty() {
        line.push_str(&format!("  missing variables: {}", status.missing_variables.join(", ")));
    }
    line
}

fn gateway_line(enabled: bool) -> &'static str {
    if enabled { "gateway: on" } else { "gateway: off" }
}

fn render_view(view: &McpGatewayView) -> String {
    let mut lines = vec![gateway_line(view.enabled).to_owned()];
    if view.servers.is_empty() {
        lines.push("no servers".into());
    }
    lines.extend(view.servers.iter().map(server_line));
    lines.join("\n")
}

fn render_found(result: &McpGatewayFoundResult) -> String {
    if result.servers.is_empty() {
        return "no servers found".into();
    }
    result
        .servers
        .iter()
        .map(|found| {
            let mut line = format!("{}  {}", found.harness.as_str(), found.name);
            if found.server.name != found.name {
                line.push_str(&format!("  as {}", found.server.name));
            }
            if found.added {
                line.push_str("  already set up");
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Strip every secret-marked value from a server, so no output path can print
/// one even if a daemon view ever carried it.
fn redact_server(server: &mut McpGatewayServer) {
    let values = match &mut server.transport {
        McpGatewayTransport::Stdio { env, .. } => env.values_mut().collect::<Vec<_>>(),
        McpGatewayTransport::Http { headers, .. } => headers.values_mut().collect::<Vec<_>>(),
    };
    for value in values {
        if value.secret {
            value.value = None;
        }
    }
}

fn redact_view(view: &mut McpGatewayView) {
    for server in &mut view.servers {
        redact_server(&mut server.server);
    }
}

fn redact_found(result: &mut McpGatewayFoundResult) {
    for found in &mut result.servers {
        redact_server(&mut found.server);
    }
}

fn print_json(value: &impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

/// The save JSON: the argument itself, or standard input when it is `-`.
fn read_save_input(argument: &str, stdin: impl Read) -> Result<String> {
    if argument != "-" {
        return Ok(argument.to_owned());
    }
    let mut text = String::new();
    let mut stdin = stdin;
    stdin.read_to_string(&mut text).map_err(|_| anyhow!("The server JSON on standard input could not be read as text."))?;
    Ok(text)
}

/// Parse the save JSON into a server. Errors name the problem in a sentence
/// and never echo the input, which may carry secret values.
fn parse_server(name: &str, text: &str) -> Result<McpGatewayServer> {
    let mut value: serde_json::Value = serde_json::from_str(text).map_err(|error| {
        anyhow!("The server JSON is not valid JSON (line {}, column {}). Fix it and save again.", error.line(), error.column())
    })?;
    let object = value.as_object_mut().ok_or_else(|| anyhow!("The server JSON must be one server object, with a name and a transport."))?;
    match object.get("name").and_then(serde_json::Value::as_str) {
        Some(given) if given != name => {
            return Err(anyhow!("The JSON names the server \"{given}\" but the command names it \"{name}\". Make them match."));
        }
        Some(_) => {}
        None => {
            object.insert("name".into(), serde_json::Value::String(name.to_owned()));
        }
    }
    serde_json::from_value(value)
        .map_err(|_| anyhow!("The server JSON does not match the shape the daemon stores. Check the transport and its fields."))
}

/// Check each name in order, collecting every result: one server failing its
/// check never hides the others.
async fn probe_all<F, Fut>(names: Vec<String>, mut check: F) -> Vec<(String, Result<McpGatewayServerView>)>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<McpGatewayServerView>>,
{
    let mut results = Vec::with_capacity(names.len());
    for name in names {
        let result = check(name.clone()).await;
        results.push((name, result));
    }
    results
}

pub async fn run(client: &Client, cmd: McpCmd, json: bool) -> Result<()> {
    match cmd {
        McpCmd::List { probe } => {
            let mut view = client.call::<McpGatewayGet>(Empty {}).await?;
            let mut probe_error = None;
            if probe && view.enabled {
                let names: Vec<String> =
                    view.servers.iter().filter(|server| server.server.enabled).map(|server| server.server.name.clone()).collect();
                let results =
                    probe_all(names, |name| async move { client.call::<McpGatewayCheck>(McpGatewayServerRef { name }).await }).await;
                for (name, result) in results {
                    if let Err(error) = result {
                        probe_error.get_or_insert_with(|| anyhow!("Checking {name} failed: {error}"));
                    }
                }
                view = client.call::<McpGatewayGet>(Empty {}).await?;
            }
            redact_view(&mut view);
            if json {
                print_json(&view)?
            } else {
                println!("{}", render_view(&view))
            }
            if let Some(error) = probe_error {
                return Err(error);
            }
        }
        McpCmd::Enable => {
            let mut view = client.call::<McpGatewaySetEnabled>(McpGatewaySetEnabledParams { enabled: true }).await?;
            redact_view(&mut view);
            if json { print_json(&view)? } else { println!("{}", gateway_line(view.enabled)) }
        }
        McpCmd::Disable => {
            let mut view = client.call::<McpGatewaySetEnabled>(McpGatewaySetEnabledParams { enabled: false }).await?;
            redact_view(&mut view);
            if json { print_json(&view)? } else { println!("{}", gateway_line(view.enabled)) }
        }
        McpCmd::Save { name, json: argument, rename_from } => {
            let text = read_save_input(&argument, std::io::stdin().lock())?;
            let server = parse_server(&name, &text)?;
            let mut view =
                client.call::<McpGatewaySaveServer>(McpGatewaySaveServerParams { server, previous_name: rename_from, found: None }).await?;
            redact_view(&mut view);
            if json { print_json(&view)? } else { println!("saved {name}") }
        }
        McpCmd::Remove { name } => {
            let mut view = client.call::<McpGatewayRemoveServer>(McpGatewayServerRef { name: name.clone() }).await?;
            redact_view(&mut view);
            if json { print_json(&view)? } else { println!("removed {name}") }
        }
        McpCmd::Found => {
            let mut result = client.call::<McpGatewayFound>(Empty {}).await?;
            redact_found(&mut result);
            if json { print_json(&result)? } else { println!("{}", render_found(&result)) }
        }
        McpCmd::Check { name } => {
            let mut view = client.call::<McpGatewayCheck>(McpGatewayServerRef { name }).await?;
            redact_server(&mut view.server);
            if json { print_json(&view)? } else { println!("{}", server_line(&view)) }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::collections::BTreeMap;
    use std::io::Cursor;
    use std::sync::{Arc, Mutex};

    #[derive(Parser)]
    struct TestCli {
        #[command(subcommand)]
        cmd: McpCmd,
    }

    fn parse(args: &[&str]) -> McpCmd {
        TestCli::try_parse_from(std::iter::once("koko-mcp").chain(args.iter().copied())).expect("arguments parse").cmd
    }

    #[test]
    fn every_subcommand_parses() {
        assert!(matches!(parse(&["list"]), McpCmd::List { probe: false }));
        assert!(matches!(parse(&["list", "--probe"]), McpCmd::List { probe: true }));
        assert!(matches!(parse(&["enable"]), McpCmd::Enable));
        assert!(matches!(parse(&["disable"]), McpCmd::Disable));
        assert!(matches!(parse(&["found"]), McpCmd::Found));
        assert!(matches!(parse(&["remove", "github"]), McpCmd::Remove { name } if name == "github"));
        assert!(matches!(parse(&["check", "github"]), McpCmd::Check { name } if name == "github"));
        match parse(&["save", "github", "-", "--rename-from", "gh"]) {
            McpCmd::Save { name, json, rename_from } => {
                assert_eq!(name, "github");
                assert_eq!(json, "-");
                assert_eq!(rename_from.as_deref(), Some("gh"));
            }
            _ => panic!("save parses as save"),
        }
        assert!(TestCli::try_parse_from(["koko-mcp", "list", "--nope"]).is_err());
        assert!(TestCli::try_parse_from(["koko-mcp", "save", "github"]).is_err());
    }

    #[test]
    fn save_reads_json_from_stdin_or_the_argument() {
        let from_stdin = read_save_input("-", Cursor::new("{\"transport\":{}}")).unwrap();
        assert_eq!(from_stdin, "{\"transport\":{}}");
        let from_argument = read_save_input("{\"name\":\"x\"}", Cursor::new("ignored")).unwrap();
        assert_eq!(from_argument, "{\"name\":\"x\"}");
    }

    #[test]
    fn save_parses_the_daemon_shape_and_names_problems() {
        let server = parse_server(
            "github",
            r#"{"transport":{"kind":"http","url":"https://example.test/mcp","headers":{"Authorization":{"value":"Bearer s3cr3t","secret":true}}}}"#,
        )
        .unwrap();
        assert_eq!(server.name, "github");
        assert!(server.enabled);

        let mismatch = parse_server("github", r#"{"name":"other","transport":{"kind":"stdio","command":"run"}}"#).unwrap_err().to_string();
        assert!(mismatch.contains("\"other\"") && mismatch.contains("\"github\""), "{mismatch}");

        let invalid = parse_server("github", "{not json, Bearer s3cr3t").unwrap_err().to_string();
        assert!(invalid.contains("not valid JSON"), "{invalid}");
        assert!(!invalid.contains("s3cr3t"), "errors never echo the input: {invalid}");

        let wrong_shape = parse_server("github", r#"{"transport":{"kind":"carrier-pigeon","value":"s3cr3t"}}"#).unwrap_err().to_string();
        assert!(wrong_shape.contains("does not match the shape"), "{wrong_shape}");
        assert!(!wrong_shape.contains("s3cr3t"), "errors never echo the input: {wrong_shape}");
    }

    fn view_with_secret() -> McpGatewayView {
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".to_owned(), McpGatewayValue::secret("Bearer s3cr3t"));
        headers.insert("X-Team".to_owned(), McpGatewayValue::plain("core"));
        McpGatewayView {
            enabled: true,
            max_servers: 30,
            servers: vec![McpGatewayServerView {
                server: McpGatewayServer {
                    name: "github".into(),
                    enabled: true,
                    transport: McpGatewayTransport::Http { url: "https://example.test/mcp".into(), headers },
                    scope: McpGatewayScope::default(),
                    process: McpGatewayProcess::Auto,
                    keep_running: false,
                },
                status: McpGatewayServerStatus {
                    state: McpGatewayServerState::NeedsSignIn,
                    problem: None,
                    tools: vec![],
                    omitted_tools: vec![],
                    missing_secrets: vec!["Authorization".into()],
                    missing_variables: vec!["GITHUB_HOST".into()],
                    checked_at: None,
                    stopped_idle: false,
                },
                per_thread: false,
            }],
        }
    }

    #[test]
    fn output_never_carries_a_secret_value() {
        let mut view = view_with_secret();
        redact_view(&mut view);
        let plain = render_view(&view);
        let json = serde_json::to_string_pretty(&view).unwrap();
        for output in [&plain, &json] {
            assert!(!output.contains("s3cr3t"), "secret leaked: {output}");
        }
        assert!(plain.starts_with("gateway: on\n"), "{plain}");
        assert!(plain.contains("github  needs-sign-in  0 tools"), "{plain}");
        assert!(plain.contains("Add its token as a secret header"), "{plain}");
        assert!(plain.contains("missing secrets: Authorization"), "{plain}");
        assert!(plain.contains("missing variables: GITHUB_HOST"), "{plain}");
        assert!(json.contains("\"secret\": true"), "{json}");
    }

    #[test]
    fn found_marks_servers_already_set_up() {
        let server = view_with_secret().servers.remove(0).server;
        let mut result = McpGatewayFoundResult {
            servers: vec![
                McpGatewayFoundServer { harness: ProviderKind::ClaudeCode, name: "github".into(), server: server.clone(), added: true },
                McpGatewayFoundServer { harness: ProviderKind::Codex, name: "GitHub Tools".into(), server, added: false },
            ],
        };
        redact_found(&mut result);
        let plain = render_found(&result);
        assert!(plain.contains("already set up"), "{plain}");
        assert!(plain.contains("as github"), "{plain}");
        assert!(!plain.contains("s3cr3t"), "{plain}");
        assert!(!serde_json::to_string(&result).unwrap().contains("s3cr3t"));
        assert_eq!(render_found(&McpGatewayFoundResult::default()), "no servers found");
    }

    #[tokio::test]
    async fn probe_checks_every_server_even_when_one_fails() {
        let checked = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&checked);
        let results = probe_all(vec!["a".into(), "b".into(), "c".into()], move |name| {
            let seen = Arc::clone(&seen);
            async move {
                seen.lock().unwrap().push(name.clone());
                if name == "b" { Err(anyhow!("There is no server named b.")) } else { Ok(view_with_secret().servers.remove(0)) }
            }
        })
        .await;
        assert_eq!(*checked.lock().unwrap(), ["a", "b", "c"]);
        assert!(results[0].1.is_ok() && results[1].1.is_err() && results[2].1.is_ok());
    }
}
