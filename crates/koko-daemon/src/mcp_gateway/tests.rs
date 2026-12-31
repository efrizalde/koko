use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use koko_protocol::*;
use koko_store::Store;
use serde_json::json;
use uuid::Uuid;

use super::*;

/// A stdio MCP server: `echo` returns its text, `fail` reports a tool error, `secret` returns the
/// `TOKEN` it was started with.
const FAKE_SERVER: &str = r#"
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "fake", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [
            {"name": "echo", "description": "Echo text", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}},
            {"name": "fail", "inputSchema": {"type": "object"}},
            {"name": "secret", "inputSchema": {"type": "object"}},
            {"name": "bad name!", "inputSchema": {"type": "object"}},
        ]}
    elif method == "tools/call":
        name = msg["params"]["name"]
        args = msg["params"].get("arguments") or {}
        if name == "echo":
            result = {"content": [{"type": "text", "text": args.get("text", "")}]}
        elif name == "secret":
            result = {"content": [{"type": "text", "text": os.environ.get("TOKEN", "")}]}
        else:
            result = {"content": [{"type": "text", "text": "it broke"}], "isError": True}
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no"}}) + "\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
"#;

#[derive(Default)]
struct MemorySecrets(Mutex<BTreeMap<String, String>>);

impl Secrets for std::sync::Arc<MemorySecrets> {
    fn get(&self, name: &str) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }
    fn put(&self, name: &str, value: &str) -> Result<()> {
        self.0.lock().unwrap().insert(name.into(), value.into());
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<()> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

fn python() -> Option<std::path::PathBuf> {
    which::which("python3").or_else(|_| which::which("python")).ok()
}

fn gateway(dir: &Path) -> (McpGateway, std::sync::Arc<MemorySecrets>, Store) {
    let store = Store::open_in_memory().unwrap();
    let secrets = std::sync::Arc::new(MemorySecrets::default());
    (McpGateway::open_with(store.clone(), dir, Box::new(secrets.clone())), secrets, store)
}

fn thread(project_id: ProjectId) -> Thread {
    serde_json::from_value(json!({
        "id": Uuid::now_v7(),
        "project_id": project_id,
        "title": "t",
        "provider": ProviderInstance::default_for(ProviderKind::ClaudeCode),
        "permission_mode": PermissionMode::Supervised,
        "status": ThreadStatus::Idle,
        "cwd": "/tmp",
        "created_at": chrono::Utc::now(),
        "updated_at": chrono::Utc::now(),
        "last_seq": 0,
        "pinned": false,
    }))
    .unwrap()
}

fn fake(dir: &Path, python: &Path, name: &str, scope: McpGatewayScope, token: Option<&str>) -> McpGatewaySaveServerParams {
    let script = dir.join("fake_server.py");
    std::fs::write(&script, FAKE_SERVER).unwrap();
    let mut env = BTreeMap::new();
    if let Some(token) = token {
        env.insert("TOKEN".to_owned(), McpGatewayValue::secret(token));
    }
    McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: name.into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio {
                command: python.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: None,
                env,
            },
            scope,
        },
        previous_name: None,
        found: None,
    }
}

#[tokio::test]
async fn off_by_default_and_gives_no_tools() {
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    let view = gateway.view();
    assert!(!view.enabled);
    assert!(view.servers.is_empty());
    let thread = thread(Uuid::now_v7());
    assert!(gateway.scope_digest(&thread).is_none(), "no gateway, no change to session identities");
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
}

#[tokio::test]
async fn lists_calls_and_journals_an_in_scope_server() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, secrets, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let view = gateway.save_server(fake(dir.path(), &python, "fake", McpGatewayScope::default(), Some("s3cret")), None).await.unwrap();

    // The secret is in the secret store, not the file or the view.
    let file = std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
    assert!(!file.contains("s3cret"));
    assert!(!serde_json::to_string(&view).unwrap().contains("s3cret"));
    assert_eq!(secrets.0.lock().unwrap().get("mcp-gateway.fake.env.TOKEN").map(String::as_str), Some("s3cret"));

    let thread = thread(Uuid::now_v7());
    let tools = gateway.session_tools(&thread, MAX_SESSION_TOOLS).await;
    let names: Vec<_> = tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["fake__echo", "fake__fail", "fake__secret"], "an invalid tool name is left out");
    let status = &gateway.view().servers[0].status;
    assert_eq!(status.state, McpGatewayServerState::Connected);
    assert_eq!(status.omitted_tools, ["bad name!"]);

    let session = Uuid::now_v7().to_string();
    let echoed = gateway.call(&thread, &session, "c1", "fake__echo", json!({ "text": "hi" })).await.unwrap();
    assert_eq!(echoed, json!({ crate::computer::CONTENT_KEY: [{ "type": "text", "text": "hi" }] }));
    let secret = gateway.call(&thread, &session, "c2", "fake__secret", json!({})).await.unwrap();
    assert_eq!(secret[crate::computer::CONTENT_KEY][0]["text"], "s3cret");
    let error = gateway.call(&thread, &session, "c3", "fake__fail", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("it broke"));
    let again = gateway.call(&thread, &session, "c1", "fake__echo", json!({ "text": "hi" })).await.unwrap_err();
    assert!(again.to_string().contains("already sent"), "a call id is never sent twice: {again}");

    let operations = gateway.operations(McpGatewayOperationsParams::default()).unwrap().operations;
    let states: Vec<_> = operations.iter().map(|o| (o.tool.as_str(), o.state)).collect();
    assert_eq!(
        states,
        [
            ("fail", McpGatewayOperationState::Failed),
            ("secret", McpGatewayOperationState::Completed),
            ("echo", McpGatewayOperationState::Completed)
        ]
    );
    gateway.shutdown().await;
}

#[tokio::test]
async fn out_of_scope_servers_are_invisible_and_refused() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let project = Uuid::now_v7();
    let scope = McpGatewayScope { projects: Some(vec![project]), ..Default::default() };
    gateway.save_server(fake(dir.path(), &python, "narrow", scope, None), None).await.unwrap();

    let inside = thread(project);
    let outside = thread(Uuid::now_v7());
    assert!(gateway.scope_digest(&inside).is_some());
    assert!(gateway.scope_digest(&outside).is_none());
    assert!(gateway.session_tools(&outside, MAX_SESSION_TOOLS).await.is_empty());
    let refused = gateway.call(&outside, "s", "c", "narrow__echo", json!({})).await.unwrap_err();
    assert!(refused.to_string().contains("no longer available"));

    // A coordinator never gets gateway tools, whatever the scope says.
    let mut coordinator = thread(project);
    coordinator.coordinator_project_id = Some(project);
    assert!(gateway.scope_digest(&coordinator).is_none());

    // Narrowing the scope changes the digest, so the session restarts on the next turn.
    let before = gateway.scope_digest(&inside).unwrap();
    gateway.set_enabled(false).await.unwrap();
    assert!(gateway.scope_digest(&inside).is_none());
    gateway.set_enabled(true).await.unwrap();
    assert_eq!(gateway.scope_digest(&inside).unwrap(), before);
    let refused = gateway.call(&outside, "s", "c2", "narrow__echo", json!({})).await.unwrap_err();
    assert!(refused.to_string().contains("no longer available"));
    gateway.shutdown().await;
}

#[tokio::test]
async fn rename_moves_secrets_and_remove_deletes_them() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, secrets, _) = gateway(dir.path());
    gateway.save_server(fake(dir.path(), &python, "one", McpGatewayScope::default(), Some("v1")), None).await.unwrap();

    // Saved again under a new name, with the secret left empty: the stored value moves with it.
    let mut renamed = fake(dir.path(), &python, "two", McpGatewayScope::default(), None);
    if let McpGatewayTransport::Stdio { env, .. } = &mut renamed.server.transport {
        env.insert("TOKEN".into(), McpGatewayValue { value: None, secret: true });
    }
    renamed.previous_name = Some("one".into());
    gateway.save_server(renamed, None).await.unwrap();
    {
        let stored = secrets.0.lock().unwrap();
        assert_eq!(stored.get("mcp-gateway.two.env.TOKEN").map(String::as_str), Some("v1"));
        assert!(!stored.contains_key("mcp-gateway.one.env.TOKEN"));
    }

    gateway.remove_server("two").await.unwrap();
    assert!(secrets.0.lock().unwrap().is_empty());
    assert!(gateway.view().servers.is_empty());
}

#[tokio::test]
async fn refuses_bad_names_and_insecure_addresses() {
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    let server = |name: &str, url: &str| McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: name.into(),
            enabled: true,
            transport: McpGatewayTransport::Http { url: url.into(), headers: BTreeMap::new() },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    assert!(gateway.save_server(server("koko-tools", "https://example.com/mcp"), None).await.is_err());
    assert!(gateway.save_server(server("a__b", "https://example.com/mcp"), None).await.is_err());
    assert!(gateway.save_server(server("web", "http://example.com/mcp"), None).await.is_err());
    assert!(gateway.save_server(server("web", "https://user:pw@example.com/mcp"), None).await.is_err());
    assert!(gateway.save_server(server("web", "http://127.0.0.1:9000/mcp"), None).await.is_ok());
    assert!(gateway.save_server(server("web2", "https://example.com/mcp"), None).await.is_ok());
}

#[tokio::test]
async fn adding_a_found_server_copies_its_secrets_inside_the_daemon() {
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, secrets, _) = gateway(dir.path());
    let real = McpGatewayTransport::Http {
        url: "https://example.com/mcp".into(),
        headers: BTreeMap::from([("X-Api-Key".into(), McpGatewayValue::plain("literal-key"))]),
    };
    let found = found::Found { harness: ProviderKind::ClaudeCode, name: "Example".into(), transport: real.clone() };
    let view = gateway.found(std::slice::from_ref(&found));
    let offered = view.servers[0].clone();
    assert!(!serde_json::to_string(&offered).unwrap().contains("literal-key"));
    let params = McpGatewaySaveServerParams {
        server: offered.server.clone(),
        previous_name: None,
        found: Some(McpGatewayFoundRef { harness: offered.harness, name: offered.name.clone() }),
    };
    // Without the agent's settings the empty secret can't be filled.
    assert!(gateway.save_server(params.clone(), None).await.is_err());
    let saved = gateway.save_server(params, Some(&real)).await.unwrap();
    assert!(!saved.servers[0].server.enabled, "a found server is never switched on by adding it");
    assert_eq!(secrets.0.lock().unwrap().get("mcp-gateway.example.header.X-Api-Key").map(String::as_str), Some("literal-key"));
    assert!(gateway.found(std::slice::from_ref(&found)).servers[0].added);
}

#[test]
fn the_left_out_notice_names_every_server_that_did_not_start() {
    assert_eq!(super::left_out_notice(&[]), None);
    assert_eq!(
        super::left_out_notice(&["github".into()]).as_deref(),
        Some("github didn't start, so this session runs without its tools. Check it in Settings, Tools.")
    );
    assert_eq!(
        super::left_out_notice(&["github".into(), "linear".into(), "memory".into()]).as_deref(),
        Some("github, linear and memory didn't start, so this session runs without their tools. Check them in Settings, Tools.")
    );
}

#[test]
fn tool_names_and_expansion() {
    assert!(is_gateway_tool("github__create_issue"));
    assert!(!is_gateway_tool("koko_notes_read"));
    assert!(!is_gateway_tool("plain"));
    assert!(!is_gateway_tool("Bad__x"));
    // SAFETY: the test sets a variable only it reads.
    unsafe { std::env::set_var("KOKO_GATEWAY_TEST_VAR", "abc") };
    assert_eq!(expand("x-${KOKO_GATEWAY_TEST_VAR}-${env:KOKO_GATEWAY_TEST_VAR}"), "x-abc-abc");
    assert_eq!(expand("${KOKO_GATEWAY_MISSING:-dflt}/${KOKO_GATEWAY_MISSING}"), "dflt/");
    assert_eq!(expand("keep ${not valid} and ${open"), "keep ${not valid} and ${open");
}

#[test]
fn missing_variables_name_each_unset_reference_once() {
    // SAFETY: the test sets variables only it reads, under names nothing else uses.
    unsafe {
        std::env::remove_var("KOKO_GATEWAY_UNSET_ALPHA");
        std::env::remove_var("KOKO_GATEWAY_UNSET_BETA");
        std::env::set_var("KOKO_GATEWAY_SET_EMPTY", "");
        std::env::set_var("KOKO_GATEWAY_SET_VALUE", "present");
    }
    let server = McpGatewayServer {
        process: Default::default(),
        keep_running: false,
        name: "refs".into(),
        enabled: true,
        transport: McpGatewayTransport::Stdio {
            command: "${KOKO_GATEWAY_UNSET_ALPHA}".into(),
            args: vec!["${env:KOKO_GATEWAY_UNSET_ALPHA}".into(), "${KOKO_GATEWAY_UNSET_BETA:-fallback}".into()],
            cwd: Some("${KOKO_GATEWAY_UNSET_BETA}/work".into()),
            env: BTreeMap::from([
                (
                    "PLAIN".into(),
                    McpGatewayValue::plain("Bearer ${KOKO_GATEWAY_UNSET_ALPHA} ${KOKO_GATEWAY_SET_EMPTY} ${KOKO_GATEWAY_SET_VALUE}"),
                ),
                ("SECRET".into(), McpGatewayValue { value: None, secret: true }),
                ("LITERAL".into(), McpGatewayValue::plain("keep ${not valid}")),
            ]),
        },
        scope: McpGatewayScope::default(),
    };
    // A default and a set-but-empty variable are not missing; repeats name a variable once.
    assert_eq!(missing_variables(&server), ["KOKO_GATEWAY_UNSET_ALPHA", "KOKO_GATEWAY_UNSET_BETA"]);
    assert!(missing_problem(&["TOKEN".into()], &["HOST".into()]).contains("secret value for TOKEN"));
    assert!(missing_problem(&["TOKEN".into()], &["HOST".into()]).contains("environment variable HOST is not set"));
}

#[tokio::test]
async fn a_server_referencing_an_unset_variable_is_left_out_until_it_is_set() {
    let Some(python) = python() else { return };
    // SAFETY: the test sets variables only it reads, under names nothing else uses.
    unsafe {
        std::env::remove_var("KOKO_GATEWAY_UNSET_KEY");
        std::env::set_var("KOKO_GATEWAY_PRESENT_VALUE", "present-value-must-not-appear");
    }
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let mut params = fake(dir.path(), &python, "needy", McpGatewayScope::default(), None);
    if let McpGatewayTransport::Stdio { args, env, .. } = &mut params.server.transport {
        args.push("${KOKO_GATEWAY_PRESENT_VALUE}".into());
        env.insert("KEY".into(), McpGatewayValue::plain("${KOKO_GATEWAY_UNSET_KEY}"));
        env.insert("AGAIN".into(), McpGatewayValue::plain("Bearer ${KOKO_GATEWAY_UNSET_KEY}"));
    }
    let view = gateway.save_server(params, None).await.unwrap();
    assert_eq!(view.servers[0].status.missing_variables, ["KOKO_GATEWAY_UNSET_KEY"], "the status names it before any start");

    let view = gateway.check("needy").await.unwrap();
    assert_eq!(view.status.state, McpGatewayServerState::Failed);
    let problem = view.status.problem.clone().unwrap_or_default();
    assert_eq!(problem.matches("KOKO_GATEWAY_UNSET_KEY").count(), 1, "named once however often referenced: {problem}");
    assert!(!problem.contains("present-value-must-not-appear"), "no expanded value in the status: {problem}");
    let (tools, failed) = gateway.session_start(&thread(Uuid::now_v7()), MAX_SESSION_TOOLS).await;
    assert!(tools.is_empty(), "left out of a session");
    assert_eq!(failed, ["needy"], "and named, so the thread can say it started without it");

    // Setting the variable lets the next check start it; a default would do the same.
    unsafe { std::env::set_var("KOKO_GATEWAY_UNSET_KEY", "now-set") };
    let view = gateway.check("needy").await.unwrap();
    assert_eq!(view.status.state, McpGatewayServerState::Connected, "{:?}", view.status.problem);
    assert!(view.status.missing_variables.is_empty());
    unsafe { std::env::remove_var("KOKO_GATEWAY_UNSET_KEY") };
    gateway.shutdown().await;
}

#[tokio::test]
async fn an_http_server_with_an_unset_reference_saves_but_does_not_start() {
    // SAFETY: the test removes a variable only it reads.
    unsafe { std::env::remove_var("KOKO_GATEWAY_UNSET_HOST") };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let params = McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: "webby".into(),
            enabled: true,
            transport: McpGatewayTransport::Http {
                url: "https://${KOKO_GATEWAY_UNSET_HOST}/mcp".into(),
                headers: BTreeMap::from([("Authorization".into(), McpGatewayValue::plain("Bearer ${KOKO_GATEWAY_UNSET_HOST}"))]),
            },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    gateway.save_server(params, None).await.unwrap();
    let view = gateway.check("webby").await.unwrap();
    assert_eq!(view.status.state, McpGatewayServerState::Failed);
    assert_eq!(view.status.missing_variables, ["KOKO_GATEWAY_UNSET_HOST"]);
    assert!(
        view.status.problem.as_deref().is_some_and(|problem| problem.contains("environment variable KOKO_GATEWAY_UNSET_HOST")),
        "{:?}",
        view.status.problem
    );
    gateway.shutdown().await;
}

/// Whether `pid` still runs (a zombie waiting for its reaper counts as stopped).
#[cfg(unix)]
fn running(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .map(|stat| stat.rsplit(')').next().and_then(|rest| rest.split_whitespace().next()) != Some("Z"))
        .unwrap_or(false)
}

#[cfg(unix)]
async fn stopped(pid: u32) -> bool {
    for _ in 0..60 {
        if !running(pid) {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    false
}

/// A launcher that starts a child and then the real server, like a `.cmd` starting `node`: a stop or
/// restart must end the child too, not only the launcher.
#[cfg(unix)]
#[tokio::test]
async fn stopping_a_server_stops_everything_it_started() {
    let Some(python) = python() else { return };
    if !std::path::Path::new("/proc/self/stat").exists() {
        return;
    }
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    let script = dir.path().join("fake_server.py");
    std::fs::write(&script, FAKE_SERVER).unwrap();
    let pidfile = dir.path().join("child.pid");
    let launcher = format!("sleep 300 & echo $! > '{}'; '{}' '{}'", pidfile.display(), python.display(), script.display());
    gateway
        .save_server(
            McpGatewaySaveServerParams {
                server: McpGatewayServer {
                    process: Default::default(),
                    keep_running: false,
                    name: "launched".into(),
                    enabled: true,
                    transport: McpGatewayTransport::Stdio {
                        command: "sh".into(),
                        args: vec!["-c".into(), launcher],
                        cwd: None,
                        env: BTreeMap::new(),
                    },
                    scope: McpGatewayScope::default(),
                },
                previous_name: None,
                found: None,
            },
            None,
        )
        .await
        .unwrap();
    gateway.set_enabled(true).await.unwrap();
    let child = |gateway: &McpGateway| {
        let gateway = gateway.clone();
        let pidfile = pidfile.clone();
        async move {
            let view = gateway.check("launched").await.unwrap();
            assert_eq!(view.status.state, McpGatewayServerState::Connected, "{:?}", view.status.problem);
            std::fs::read_to_string(&pidfile).unwrap().trim().parse::<u32>().unwrap()
        }
    };
    let first = child(&gateway).await;
    assert!(running(first));
    // A restart stops the old launcher's child before starting a new one.
    let second = child(&gateway).await;
    assert_ne!(first, second);
    assert!(stopped(first).await, "a restart left the old server's child running");
    gateway.remove_server("launched").await.unwrap();
    assert!(stopped(second).await, "removing the server left its child running");
}

#[test]
fn batch_files_get_a_command_line_cmd_exe_cannot_misread() {
    let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    // A script path with spaces and an argument with spaces: the outer pair is cmd.exe's to remove.
    assert_eq!(
        client::batch_command_line(r"C:\Program Files\nodejs\npx.cmd", &args(&["-y", r"C:\My Docs"])).unwrap(),
        r#"/e:ON /v:OFF /d /c ""C:\Program Files\nodejs\npx.cmd" -y "C:\My Docs"""#
    );
    // `%` never expands a variable; metacharacters stay inside quotes; quotes are doubled.
    assert_eq!(
        client::batch_command_line(r"C:\x.cmd", &args(&["%USERNAME%", "a&b", r#"say "hi""#, ""])).unwrap(),
        r#"/e:ON /v:OFF /d /c ""C:\x.cmd" "%%cd:~,%USERNAME%%cd:~,%" "a&b" "say ""hi""" """"#
    );
    // Trailing backslashes can't escape the closing quote.
    assert_eq!(client::batch_command_line(r"C:\x.cmd", &args(&[r"C:\a b\"])).unwrap(), r#"/e:ON /v:OFF /d /c ""C:\x.cmd" "C:\a b\\"""#);
    assert!(client::batch_command_line(r"C:\x.cmd", &args(&["a\nb"])).is_err());
    assert!(client::batch_command_line("C:\\x\".cmd", &[]).is_err());
}

#[test]
fn a_start_error_keeps_the_line_that_names_the_problem() {
    let said = client::last_words(
        "noise\r\n'C:\\Program' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n\r\n",
    );
    assert!(said.contains("'C:\\Program' is not recognized"), "{said}");
    assert!(said.ends_with("operable program or batch file."), "{said}");
    assert_eq!(client::last_words("\n \n"), "");
}

/// A server that prints a token to its error output, either before it ever answers or when a
/// tool is called, then dies. The token belongs on its problem card in Settings and nowhere
/// else: not in the error the agent is given, and not in the operation journal.
#[tokio::test]
async fn a_token_on_stderr_reaches_settings_only() {
    let Some(python) = python() else { return };
    const TOKEN: &str = "tok-live-9f27c1";
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let save = |name: &str, script: &str| {
        let path = dir.path().join(format!("{name}.py"));
        std::fs::write(&path, script).unwrap();
        McpGatewaySaveServerParams {
            server: McpGatewayServer {
                process: Default::default(),
                keep_running: false,
                name: name.into(),
                enabled: true,
                transport: McpGatewayTransport::Stdio {
                    command: python.to_string_lossy().into_owned(),
                    args: vec![path.to_string_lossy().into_owned()],
                    cwd: None,
                    env: BTreeMap::new(),
                },
                scope: McpGatewayScope::default(),
            },
            previous_name: None,
            found: None,
        }
    };
    // Dies during the handshake, token on stderr.
    gateway
        .save_server(save("leaky", &format!("import sys\nprint('auth failed for {TOKEN}', file=sys.stderr, flush=True)\n")), None)
        .await
        .unwrap();
    // Starts and lists fine, then dies on the call, token on stderr.
    let crashing = format!(
        r#"
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "tools/call":
        print("session {TOKEN} rejected", file=sys.stderr, flush=True)
        os._exit(1)
    result = {{"protocolVersion": "2025-06-18", "capabilities": {{}}, "serverInfo": {{"name": "x", "version": "1"}}}} if method == "initialize" else {{"tools": [{{"name": "echo", "inputSchema": {{"type": "object"}}}}]}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#
    );
    gateway.save_server(save("crashing", &crashing), None).await.unwrap();

    let thread = thread(Uuid::now_v7());
    let session = Uuid::now_v7().to_string();
    for (call_id, tool, server) in [("c1", "leaky__echo", "leaky"), ("c2", "crashing__echo", "crashing")] {
        let error = gateway.call(&thread, &session, call_id, tool, json!({})).await.unwrap_err();
        let shown = error.to_string();
        assert!(!shown.contains(TOKEN), "the agent was given the server's stderr: {shown}");
        assert!(shown.contains(server) && shown.contains("Settings"), "the agent's error names the server and where to look: {shown}");
        let entry = gateway.view().servers.into_iter().find(|entry| entry.server.name == server).unwrap();
        let problem = entry.status.problem.unwrap_or_default();
        assert!(problem.contains(TOKEN), "the problem card in Settings keeps the stderr tail: {problem}");
    }
    let operations = gateway.operations(McpGatewayOperationsParams::default()).unwrap().operations;
    assert_eq!(operations.len(), 2);
    for operation in &operations {
        let problem = operation.problem.as_deref().unwrap_or_default();
        assert!(!problem.contains(TOKEN), "the journal recorded the server's stderr: {problem}");
        assert!(problem.contains("Settings"), "the journal names where the details are: {problem}");
    }
    gateway.shutdown().await;
}

#[test]
fn cooldown_grows_from_a_short_first_pause_to_a_cap() {
    assert_eq!(cooldown_for(0), None);
    assert_eq!(cooldown_for(BACKOFF_THRESHOLD - 1), None);
    assert_eq!(cooldown_for(BACKOFF_THRESHOLD), Some(BACKOFF_FIRST));
    assert_eq!(cooldown_for(BACKOFF_THRESHOLD + 1), Some(BACKOFF_FIRST * 2));
    assert_eq!(cooldown_for(BACKOFF_THRESHOLD + 100), Some(BACKOFF_CAP));
    assert_eq!(retry_phrase(std::time::Duration::from_millis(1)), "1 second");
    assert_eq!(retry_phrase(std::time::Duration::from_secs(5)), "5 seconds");
    assert_eq!(retry_phrase(std::time::Duration::from_secs(61)), "2 minutes");
    assert_eq!(retry_phrase(BACKOFF_CAP), "5 minutes");
}

/// A stdio server that exits on start is spawned only up to the threshold, then session starts
/// and calls fail fast with the last failure and a retry indication until a save, a manual
/// check or the cooldown's expiry lets it start again. A start that then succeeds clears the
/// count, so crashes separated by successes do not accumulate.
#[tokio::test]
async fn a_crash_looping_stdio_server_backs_off_until_reset_or_expiry() {
    let Some(python) = python() else { return };
    const TOKEN: &str = "tok-loop-4d21";
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let count = dir.path().join("spawns");
    let marker = dir.path().join("fixed");
    let script = dir.path().join("loopy.py");
    std::fs::write(
        &script,
        format!(
            r#"
import json, os, sys
with open(os.environ["COUNT"], "a") as f:
    f.write("x\n")
if not os.path.exists(os.environ["MARKER"]):
    print("auth failed for {TOKEN}", file=sys.stderr, flush=True)
    sys.exit(1)
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2025-06-18", "capabilities": {{}}, "serverInfo": {{"name": "loopy", "version": "1"}}}}
    elif method == "tools/list":
        result = {{"tools": [{{"name": "echo", "inputSchema": {{"type": "object"}}}}]}}
    else:
        result = {{"content": [{{"type": "text", "text": "echo"}}]}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#
        ),
    )
    .unwrap();
    let params = || McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: "loopy".into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio {
                command: python.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: None,
                env: BTreeMap::from([
                    ("COUNT".to_owned(), McpGatewayValue::plain(count.to_string_lossy())),
                    ("MARKER".to_owned(), McpGatewayValue::plain(marker.to_string_lossy())),
                ]),
            },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    let spawns = || std::fs::read_to_string(&count).map(|text| text.lines().count()).unwrap_or(0);
    gateway.save_server(params(), None).await.unwrap();
    let thread = thread(Uuid::now_v7());

    // One session start tries twice; the next reaches the threshold and opens the cooldown,
    // and its own retry does not spawn again.
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 2);
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), BACKOFF_THRESHOLD as usize);
    let status = gateway.view().servers[0].status.clone();
    assert_eq!(status.state, McpGatewayServerState::Failed);
    let problem = status.problem.unwrap_or_default();
    assert!(problem.contains(TOKEN), "the problem card keeps the stderr tail: {problem}");
    assert!(problem.contains("retry in") && problem.contains("check it to try now"), "status says when a retry happens: {problem}");

    // Further sessions list no tools and spawn nothing; a call fails fast with the retry
    // indication and without the server's stderr.
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), BACKOFF_THRESHOLD as usize);
    let error = gateway.call(&thread, "s", "c1", "loopy__echo", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("retry in") && !error.contains(TOKEN), "{error}");
    assert_eq!(spawns(), BACKOFF_THRESHOLD as usize);

    // A settings save resets the count: the next session spawns again, and a fresh run of
    // failures opens a fresh cooldown.
    gateway.save_server(params(), None).await.unwrap();
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 5);
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 6);
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 6);

    // A manual check always attempts a start, and its failure alone does not reopen the pause.
    let view = gateway.check("loopy").await.unwrap();
    assert_eq!(spawns(), 7);
    assert_eq!(view.status.state, McpGatewayServerState::Failed);
    assert!(!view.status.problem.unwrap_or_default().contains("retry in"));

    // Failures after the check reach the threshold again. Fixing the server does not spawn it
    // during the cooldown; once the cooldown expires it starts, lists and clears the count.
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 9);
    std::fs::write(&marker, "").unwrap();
    assert!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.is_empty());
    assert_eq!(spawns(), 9);
    gateway.inner.backoffs.lock().unwrap().get_mut("loopy").unwrap().retry_at = Some(Instant::now() - std::time::Duration::from_secs(1));
    let tools = gateway.session_tools(&thread, MAX_SESSION_TOOLS).await;
    assert_eq!(tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), ["loopy__echo"]);
    assert_eq!(spawns(), 10);
    assert_eq!(gateway.view().servers[0].status.state, McpGatewayServerState::Connected);
    assert!(gateway.inner.backoffs.lock().unwrap().is_empty(), "a successful start resets the count");
    gateway.shutdown().await;
}

#[test]
fn a_stdio_server_inherits_no_provider_credential_or_account_config() {
    let inherited = [
        ("PATH", "/usr/bin"),
        ("HOME", "/home/me"),
        ("LANG", "en_US.UTF-8"),
        ("LC_ALL", "en_US.UTF-8"),
        ("HTTPS_PROXY", "http://proxy"),
        ("ANTHROPIC_API_KEY", "daemon-key"),
        ("ANTHROPIC_AUTH_TOKEN", "daemon-token"),
        ("CLAUDE_CODE_OAUTH_TOKEN", "daemon-oauth"),
        ("CLAUDE_CONFIG_DIR", "/data/accounts/claude/a1"),
        ("OPENAI_API_KEY", "daemon-key"),
        ("CODEX_API_KEY", "daemon-key"),
        ("CODEX_HOME", "/data/accounts/codex/a1"),
        ("CODEX_SQLITE_HOME", "/data/accounts/codex/shared"),
        ("CURSOR_API_KEY", "daemon-key"),
        ("GEMINI_API_KEY", "daemon-key"),
        ("GOOGLE_API_KEY", "daemon-key"),
        ("GOOGLE_APPLICATION_CREDENTIALS", "/data/google.json"),
        ("XAI_API_KEY", "daemon-key"),
        ("GROQ_API_KEY", "daemon-key"),
        ("OPENROUTER_API_KEY", "daemon-key"),
        ("MISTRAL_API_KEY", "daemon-key"),
        ("AI_GATEWAY_API_KEY", "daemon-key"),
        ("CEREBRAS_API_KEY", "daemon-key"),
        ("TOGETHER_API_KEY", "daemon-key"),
        ("DEEPSEEK_API_KEY", "daemon-key"),
        ("OPENCODE_CONFIG", "/data/accounts/opencode/config"),
        ("PI_CODING_AGENT_DIR", "/data/accounts/pi/a1"),
        ("OMP_PROFILE", "work"),
        ("GROK_HOME", "/data/accounts/grok"),
        ("KOKO_CURSOR_AUTH_FILE", "/data/accounts/cursor/auth.json"),
        ("KOKO_ANTIGRAVITY_HOME", "/data/accounts/antigravity/a1"),
        ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1"),
        // A lowercase spelling is still a credential.
        ("anthropic_api_key", "daemon-key"),
    ]
    .into_iter()
    .map(|(name, value)| (name.into(), value.into()));
    let env: BTreeMap<String, String> = client::child_environment(inherited, &BTreeMap::new())
        .into_iter()
        .map(|(name, value)| (name.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))
        .collect();
    assert_eq!(
        env,
        BTreeMap::from([
            ("PATH".into(), "/usr/bin".into()),
            ("HOME".into(), "/home/me".into()),
            ("LANG".into(), "en_US.UTF-8".into()),
            ("LC_ALL".into(), "en_US.UTF-8".into()),
            ("HTTPS_PROXY".into(), "http://proxy".into()),
        ]),
        "only ordinary variables pass through"
    );
}

#[test]
fn a_configured_entry_reaches_the_server_even_under_a_withheld_name() {
    let inherited = [("OPENAI_API_KEY", "daemon-key"), ("CLAUDE_CONFIG_DIR", "/data/accounts/claude/a1"), ("PATH", "/usr/bin")]
        .into_iter()
        .map(|(name, value)| (name.into(), value.into()));
    let configured = BTreeMap::from([
        ("OPENAI_API_KEY".to_string(), "the-server's-own-key".to_string()),
        ("PATH".to_string(), "/opt/server/bin".to_string()),
    ]);
    // Applied in order, as `Command::envs` applies them: the last entry for a name wins.
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    for (name, value) in client::child_environment(inherited, &configured) {
        env.insert(name.to_string_lossy().into_owned(), value.to_string_lossy().into_owned());
    }
    assert_eq!(env["OPENAI_API_KEY"], "the-server's-own-key", "explicit configuration is the consent boundary");
    assert_eq!(env["PATH"], "/opt/server/bin", "a configured entry overrides the inherited one");
    assert!(!env.contains_key("CLAUDE_CONFIG_DIR"), "an unconfigured account variable stays out");
}

/// A stdio server whose start blocks until a release file appears, so a test can remove, disable
/// or narrow it while its start is in flight. It records its pid in the marker file when the
/// handshake begins and appends to the calls file for every tool call it is sent.
const DELAYED_SERVER: &str = r#"
import json, os, sys, time
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        with open(os.environ["MARKER"], "w") as f:
            f.write(str(os.getpid()))
        while not os.path.exists(os.environ["RELEASE"]):
            time.sleep(0.01)
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "slow", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "echo", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        with open(os.environ["CALLS"], "a") as f:
            f.write(msg["params"]["name"] + "\n")
        result = {"content": [{"type": "text", "text": "echo"}]}
    else:
        result = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
"#;

struct Delayed {
    marker: std::path::PathBuf,
    release: std::path::PathBuf,
    calls: std::path::PathBuf,
}

fn delayed(dir: &Path, python: &Path, name: &str, scope: McpGatewayScope) -> (McpGatewaySaveServerParams, Delayed) {
    let script = dir.join("delayed_server.py");
    std::fs::write(&script, DELAYED_SERVER).unwrap();
    let paths = Delayed { marker: dir.join("started.pid"), release: dir.join("release"), calls: dir.join("calls") };
    let env = BTreeMap::from([
        ("MARKER".to_owned(), McpGatewayValue::plain(paths.marker.to_string_lossy())),
        ("RELEASE".to_owned(), McpGatewayValue::plain(paths.release.to_string_lossy())),
        ("CALLS".to_owned(), McpGatewayValue::plain(paths.calls.to_string_lossy())),
    ]);
    let params = McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: name.into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio {
                command: python.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: None,
                env,
            },
            scope,
        },
        previous_name: None,
        found: None,
    };
    (params, paths)
}

/// Wait until the delayed server's handshake has begun; returns its pid.
async fn started(paths: &Delayed) -> u32 {
    for _ in 0..500 {
        if let Ok(pid) = std::fs::read_to_string(&paths.marker).and_then(|text| text.trim().parse().map_err(std::io::Error::other)) {
            return pid;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the delayed server never began starting");
}

async fn assert_not_running(gateway: &McpGateway, name: &str, pid: u32) {
    assert!(!gateway.inner.running.lock().await.contains_key(name), "a stopped server was registered as running");
    #[cfg(unix)]
    if std::path::Path::new("/proc/self/stat").exists() {
        assert!(stopped(pid).await, "the server process was left running");
    }
    #[cfg(not(unix))]
    let _ = pid;
}

#[tokio::test]
async fn removing_a_server_during_its_start_leaves_nothing_running() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let (params, paths) = delayed(dir.path(), &python, "slow", McpGatewayScope::default());
    gateway.save_server(params, None).await.unwrap();

    let thread = thread(Uuid::now_v7());
    let starting = {
        let (gateway, thread) = (gateway.clone(), thread.clone());
        tokio::spawn(async move { gateway.session_tools(&thread, MAX_SESSION_TOOLS).await })
    };
    let pid = started(&paths).await;
    // Removing does not wait for the blocked start, and the finishing start must not undo it.
    tokio::time::timeout(std::time::Duration::from_secs(5), gateway.remove_server("slow")).await.unwrap().unwrap();
    std::fs::write(&paths.release, "").unwrap();
    let tools = tokio::time::timeout(std::time::Duration::from_secs(10), starting).await.unwrap().unwrap();
    assert!(tools.is_empty(), "a removed server's tools were listed");
    assert!(gateway.view().servers.is_empty());
    assert_not_running(&gateway, "slow", pid).await;
}

#[tokio::test]
async fn disabling_the_gateway_during_a_start_leaves_nothing_running() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let (params, paths) = delayed(dir.path(), &python, "slow", McpGatewayScope::default());
    gateway.save_server(params, None).await.unwrap();

    let thread = thread(Uuid::now_v7());
    let starting = {
        let (gateway, thread) = (gateway.clone(), thread.clone());
        tokio::spawn(async move { gateway.session_tools(&thread, MAX_SESSION_TOOLS).await })
    };
    let pid = started(&paths).await;
    let view = tokio::time::timeout(std::time::Duration::from_secs(5), gateway.set_enabled(false)).await.unwrap().unwrap();
    assert_eq!(view.servers[0].status.state, McpGatewayServerState::Off);
    std::fs::write(&paths.release, "").unwrap();
    let tools = tokio::time::timeout(std::time::Duration::from_secs(10), starting).await.unwrap().unwrap();
    assert!(tools.is_empty(), "a disabled gateway's tools were listed");
    assert_eq!(gateway.view().servers[0].status.state, McpGatewayServerState::Off, "the finishing start overwrote the off status");
    assert_not_running(&gateway, "slow", pid).await;
}

#[tokio::test]
async fn shutdown_during_a_start_leaves_nothing_running() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let (params, paths) = delayed(dir.path(), &python, "slow", McpGatewayScope::default());
    gateway.save_server(params, None).await.unwrap();

    let thread = thread(Uuid::now_v7());
    let starting = {
        let (gateway, thread) = (gateway.clone(), thread.clone());
        tokio::spawn(async move { gateway.session_tools(&thread, MAX_SESSION_TOOLS).await })
    };
    let pid = started(&paths).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), gateway.shutdown()).await.unwrap();
    std::fs::write(&paths.release, "").unwrap();
    let tools = tokio::time::timeout(std::time::Duration::from_secs(10), starting).await.unwrap().unwrap();
    assert!(tools.is_empty());
    assert_not_running(&gateway, "slow", pid).await;
}

#[tokio::test]
async fn a_scope_revoked_during_a_start_blocks_the_pending_call() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let (params, paths) = delayed(dir.path(), &python, "slow", McpGatewayScope::default());
    gateway.save_server(params.clone(), None).await.unwrap();

    let outside = thread(Uuid::now_v7());
    let session = Uuid::now_v7().to_string();
    let calling = {
        let (gateway, thread, session) = (gateway.clone(), outside.clone(), session.clone());
        tokio::spawn(async move { gateway.call(&thread, &session, "c1", "slow__echo", json!({})).await })
    };
    let pid = started(&paths).await;
    // Narrow the scope to another project while the start the call is waiting on is in flight.
    let inside_project = Uuid::now_v7();
    let mut narrowed = params;
    narrowed.server.scope = McpGatewayScope { projects: Some(vec![inside_project]), ..Default::default() };
    tokio::time::timeout(std::time::Duration::from_secs(5), gateway.save_server(narrowed, None)).await.unwrap().unwrap();
    std::fs::write(&paths.release, "").unwrap();
    let outcome = tokio::time::timeout(std::time::Duration::from_secs(10), calling).await.unwrap().unwrap();
    assert!(outcome.is_err(), "a call whose scope was revoked during the start was sent: {outcome:?}");
    assert!(!paths.calls.exists(), "the server was sent the revoked call");
    assert_not_running(&gateway, "slow", pid).await;
    assert_eq!(gateway.view().servers[0].status.state, McpGatewayServerState::NotRunning);

    // The server itself is unharmed: a thread inside the new scope starts and calls it.
    let inside = thread(inside_project);
    let echoed = gateway.call(&inside, &session, "c2", "slow__echo", json!({})).await.unwrap();
    assert_eq!(echoed[crate::computer::CONTENT_KEY][0]["text"], "echo");
    assert_eq!(std::fs::read_to_string(&paths.calls).unwrap().lines().collect::<Vec<_>>(), ["echo"]);
    gateway.shutdown().await;
}

/// A stdio MCP server whose one tool, `argv`, returns the arguments it was started with. It writes
/// its process id to `server.pid` beside itself and keeps running after its input closes, so only
/// stopping its process tree ends it.
#[cfg(windows)]
const ARGV_SERVER: &str = r#"
import json, os, sys, time
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.pid"), "w") as f:
    f.write(str(os.getpid()))
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "argv", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "argv", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": json.dumps(sys.argv[1:])}]}
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no"}}) + "\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
while True:
    time.sleep(60)
"#;

/// Whether `pid` still runs, by `tasklist`.
#[cfg(windows)]
fn running_on_windows(pid: u32) -> bool {
    let out = std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

#[cfg(windows)]
async fn stopped_on_windows(pid: u32) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if !running_on_windows(pid) {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    false
}

/// The process id the server wrote at start, once it is there.
#[cfg(windows)]
async fn server_pid(file: &Path) -> u32 {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        if let Some(pid) = std::fs::read_to_string(file).ok().and_then(|text| text.trim().parse().ok()) {
            return pid;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the server never wrote its process id");
}

/// Ends the servers a failed run leaves behind.
#[cfg(windows)]
struct EndOnDrop(Vec<u32>);

#[cfg(windows)]
impl Drop for EndOnDrop {
    fn drop(&mut self) {
        for pid in &self.0 {
            let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output();
        }
    }
}

/// A `.cmd` server, like `npx.cmd`, run through the real cmd.exe: a script path with spaces starts,
/// each argument reaches the server as typed (spaces, quotes, `&`, and `%` that never expands a
/// variable), and a restart or a remove ends the process the script started, not only cmd.exe.
#[cfg(windows)]
#[tokio::test]
async fn a_cmd_server_gets_its_arguments_as_typed_and_stops_with_its_script() {
    // A Python installed from the Microsoft Store (behind a WindowsApps alias) runs as a packaged
    // app, which a restart doesn't stop today, so this test runs on a regular install.
    let regular = |name| which::which_all(name).ok().into_iter().flatten().find(|path| !path.to_string_lossy().contains(r"\WindowsApps\"));
    let Some(python) = regular("python3").or_else(|| regular("python")) else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let folder = dir.path().join("my tools");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("server.py"), ARGV_SERVER).unwrap();
    let script = folder.join("start server.cmd");
    std::fs::write(&script, format!("@echo off\r\n\"{}\" \"%~dp0server.py\" %*\r\n", python.display())).unwrap();
    let pidfile = folder.join("server.pid");

    let args: Vec<String> =
        ["two words", r"C:\some dir\file name.txt", "%USERNAME%", "%PATH:~0,1%", "50%", "a&b|c", r#"say "hi""#, r"C:\a b\", ""]
            .map(String::from)
            .to_vec();
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    gateway
        .save_server(
            McpGatewaySaveServerParams {
                server: McpGatewayServer {
                    process: Default::default(),
                    keep_running: false,
                    name: "batch".into(),
                    enabled: true,
                    transport: McpGatewayTransport::Stdio {
                        command: script.to_string_lossy().into_owned(),
                        args: args.clone(),
                        cwd: None,
                        env: BTreeMap::new(),
                    },
                    scope: McpGatewayScope::default(),
                },
                previous_name: None,
                found: None,
            },
            None,
        )
        .await
        .unwrap();
    let mut servers = EndOnDrop(Vec::new());

    let thread = thread(Uuid::now_v7());
    let tools = gateway.session_tools(&thread, MAX_SESSION_TOOLS).await;
    let names: Vec<_> = tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["batch__argv"], "{:?}", gateway.view().servers[0].status);
    let session = Uuid::now_v7().to_string();
    let reply = gateway.call(&thread, &session, "c1", "batch__argv", json!({})).await.unwrap();
    let received: Vec<String> = serde_json::from_str(reply[crate::computer::CONTENT_KEY][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(received, args, "the server got its arguments changed");

    let first = server_pid(&pidfile).await;
    servers.0.push(first);
    assert!(running_on_windows(first));
    // A restart ends the old server before starting a new one.
    std::fs::remove_file(&pidfile).unwrap();
    let view = gateway.check("batch").await.unwrap();
    assert_eq!(view.status.state, McpGatewayServerState::Connected, "{:?}", view.status.problem);
    let second = server_pid(&pidfile).await;
    servers.0.push(second);
    assert_ne!(first, second);
    assert!(stopped_on_windows(first).await, "a restart left the old server running");
    assert!(running_on_windows(second));
    gateway.remove_server("batch").await.unwrap();
    assert!(stopped_on_windows(second).await, "removing the server left it running");
    gateway.shutdown().await;
}

/// A server whose tools change mid-run: `grow` adds a tool and announces it three times, `shrink`
/// removes the first tool and announces it, `break` announces a change whose re-list then fails.
/// Every `tools/list` appends to the file named by `LISTS`, so a burst can be counted.
const DYNAMIC_SERVER: &str = r#"
import json, os, sys
tools = ["echo", "grow", "shrink", "break"]
broken = False
def send(msg):
    sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {"listChanged": True}}, "serverInfo": {"name": "dyn", "version": "1"}}
    elif method == "tools/list":
        with open(os.environ["LISTS"], "a") as f: f.write("list\n")
        if broken:
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "cannot list now"}}); continue
        result = {"tools": [{"name": t, "description": t, "inputSchema": {"type": "object"}} for t in tools]}
    elif method == "tools/call":
        name = msg["params"]["name"]
        if name == "grow":
            tools.append("added")
            for _ in range(3): send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        elif name == "shrink":
            tools.remove("echo")
            send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        elif name == "break":
            broken = True
            send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        result = {"content": [{"type": "text", "text": name}]}
    else:
        send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no"}}); continue
    send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
"#;

#[tokio::test]
async fn a_tool_list_change_refreshes_the_cached_tools_once() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let script = dir.path().join("dynamic_server.py");
    std::fs::write(&script, DYNAMIC_SERVER).unwrap();
    let lists = dir.path().join("lists.txt");
    let params = McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: "dyn".into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio {
                command: python.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: None,
                env: BTreeMap::from([("LISTS".into(), McpGatewayValue::plain(lists.to_string_lossy().into_owned()))]),
            },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    gateway.save_server(params, None).await.unwrap();
    let thread = thread(Uuid::now_v7());
    let names = |tools: Vec<NativeToolDefinition>| tools.iter().map(|t| t.name.clone()).collect::<Vec<_>>();
    assert_eq!(names(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await), ["dyn__echo", "dyn__grow", "dyn__shrink", "dyn__break"]);
    let session = Uuid::now_v7().to_string();
    gateway.call(&thread, &session, "c1", "dyn__grow", json!({})).await.unwrap();
    // The burst of three announcements causes one re-list, and the added tool is offered and callable.
    assert_eq!(
        names(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await),
        ["dyn__echo", "dyn__grow", "dyn__shrink", "dyn__break", "dyn__added"]
    );
    gateway.call(&thread, &session, "c2", "dyn__added", json!({})).await.unwrap();
    assert_eq!(std::fs::read_to_string(&lists).unwrap().lines().count(), 2, "initial list plus one coalesced re-list");
    // A removed tool is no longer offered or sent.
    gateway.call(&thread, &session, "c3", "dyn__shrink", json!({})).await.unwrap();
    assert!(!names(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await).contains(&"dyn__echo".to_owned()));
    let refused = gateway.call(&thread, &session, "c4", "dyn__echo", json!({})).await.unwrap_err();
    assert!(refused.to_string().contains("no longer offers"), "{refused}");
    // A failed re-list keeps the previous list and records the failure in status.
    gateway.call(&thread, &session, "c5", "dyn__break", json!({})).await.unwrap();
    assert!(names(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await).contains(&"dyn__added".to_owned()));
    let status = &gateway.view().servers[0].status;
    assert_eq!(status.state, McpGatewayServerState::Connected);
    assert!(status.problem.as_deref().is_some_and(|p| p.contains("previous list stays in use")), "{status:?}");
    gateway.shutdown().await;
}

#[tokio::test]
async fn rotating_a_secret_outside_settings_restarts_the_server_on_next_use() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, secrets, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    gateway.save_server(fake(dir.path(), &python, "fake", McpGatewayScope::default(), Some("first")), None).await.unwrap();
    let thread = thread(Uuid::now_v7());
    let session = Uuid::now_v7().to_string();
    let secret = gateway.call(&thread, &session, "c1", "fake__secret", json!({})).await.unwrap();
    assert_eq!(secret[crate::computer::CONTENT_KEY][0]["text"], "first");
    // Rotation in the secret store, with no Settings edit: the next call runs a
    // restarted server holding the new value, and the status says why.
    secrets.0.lock().unwrap().insert("mcp-gateway.fake.env.TOKEN".into(), "second".into());
    let secret = gateway.call(&thread, &session, "c2", "fake__secret", json!({})).await.unwrap();
    assert_eq!(secret[crate::computer::CONTENT_KEY][0]["text"], "second");
    let status = &gateway.view().servers[0].status;
    assert_eq!(status.state, McpGatewayServerState::Connected);
    assert_eq!(status.problem.as_deref(), Some("Restarted after a credential change."));
    gateway.shutdown().await;
}

#[tokio::test]
async fn case_variant_headers_and_oversized_values_are_refused() {
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    let http = |headers: BTreeMap<String, McpGatewayValue>| McpGatewayServer {
        process: Default::default(),
        keep_running: false,
        name: "web".into(),
        enabled: true,
        transport: McpGatewayTransport::Http { url: "https://example.com/mcp".into(), headers },
        scope: McpGatewayScope::default(),
    };
    let colliding = http(BTreeMap::from([
        ("Authorization".into(), McpGatewayValue::plain("Bearer one")),
        ("authorization".into(), McpGatewayValue::plain("Bearer two")),
    ]));
    // Saving refuses, naming both spellings.
    let error = gateway
        .save_server(McpGatewaySaveServerParams { server: colliding.clone(), previous_name: None, found: None }, None)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("Authorization") && error.contains("authorization"), "{error}");
    // A configuration stored before the check fails at endpoint time and sends nothing.
    let error = gateway.endpoint(&colliding, false).unwrap_err().to_string();
    assert!(error.contains("Authorization") && error.contains("authorization"), "{error}");
    // A value over the cap is refused; a normal long token still saves.
    let oversized = http(BTreeMap::from([("X-Api-Key".into(), McpGatewayValue::plain("x".repeat(MAX_HEADER_VALUE_BYTES + 1)))]));
    let error = gateway
        .save_server(McpGatewaySaveServerParams { server: oversized.clone(), previous_name: None, found: None }, None)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("too long"), "{error}");
    assert!(gateway.endpoint(&oversized, false).is_err());
    let long_token = http(BTreeMap::from([("X-Api-Key".into(), McpGatewayValue::plain("x".repeat(4096)))]));
    assert!(gateway.save_server(McpGatewaySaveServerParams { server: long_token, previous_name: None, found: None }, None).await.is_ok());
}

// ---- HTTP session expiry ----

/// A Streamable HTTP MCP server on a loopback port, speaking just enough HTTP/1.1 for the
/// gateway's client. It issues `s1`, `s2`, ... as session ids; a test forgets the current
/// session (as a restart or idle expiry would) and watches the gateway recover.
#[derive(Default)]
struct FakeHttpState {
    initializes: usize,
    calls: usize,
    /// The session id calls must carry, when the server remembers one.
    valid_session: Option<String>,
    /// Sessions the server has forgotten stay forgotten even after a re-initialize.
    forget_every_session: bool,
    /// Issue no session id at all: a stateless server.
    stateless: bool,
    /// Answer tool calls with this HTTP status instead of a result.
    call_status: Option<u16>,
    /// The session header each tool call carried.
    call_sessions: Vec<Option<String>>,
}

struct FakeHttpServer {
    url: String,
    state: std::sync::Arc<Mutex<FakeHttpState>>,
}

fn fake_http_server() -> FakeHttpServer {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let state = std::sync::Arc::new(Mutex::new(FakeHttpState::default()));
    let served = state.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let state = served.clone();
            std::thread::spawn(move || {
                let mut raw = Vec::new();
                let mut buffer = [0u8; 4096];
                let head_end = loop {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => return,
                        Ok(read) => raw.extend_from_slice(&buffer[..read]),
                    }
                    if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break end + 4;
                    }
                };
                let head = String::from_utf8_lossy(&raw[..head_end]).to_lowercase();
                let content_length: usize = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse().ok())
                    .unwrap_or(0);
                while raw.len() < head_end + content_length {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => return,
                        Ok(read) => raw.extend_from_slice(&buffer[..read]),
                    }
                }
                let session = head.lines().find_map(|line| line.strip_prefix("mcp-session-id:")).map(|value| value.trim().to_owned());
                let message: Value = serde_json::from_slice(&raw[head_end..head_end + content_length]).unwrap_or_default();
                let method = message.get("method").and_then(Value::as_str).unwrap_or_default();
                let id = message.get("id").cloned().unwrap_or(Value::Null);
                let (status, issued, body) = {
                    let mut state = state.lock().unwrap();
                    match method {
                        "initialize" => {
                            state.initializes += 1;
                            let issued = (!state.stateless).then(|| format!("s{}", state.initializes));
                            state.valid_session = if state.forget_every_session { None } else { issued.clone() };
                            let result = json!({
                                "protocolVersion": "2025-06-18",
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "fake-http", "version": "1" },
                            });
                            (200, issued, json!({ "jsonrpc": "2.0", "id": id, "result": result }))
                        }
                        "notifications/initialized" => (202, None, Value::Null),
                        "tools/list" | "tools/call" => {
                            if method == "tools/call" {
                                state.calls += 1;
                                state.call_sessions.push(session.clone());
                                if let Some(status) = state.call_status {
                                    (status, None, Value::Null)
                                } else if !state.stateless && session != state.valid_session {
                                    (404, None, Value::Null)
                                } else {
                                    let text = format!("ok {}", session.as_deref().unwrap_or("stateless"));
                                    let result = json!({ "content": [{ "type": "text", "text": text }] });
                                    (200, None, json!({ "jsonrpc": "2.0", "id": id, "result": result }))
                                }
                            } else if !state.stateless && session != state.valid_session {
                                (404, None, Value::Null)
                            } else {
                                let result = json!({ "tools": [{ "name": "echo", "inputSchema": { "type": "object" } }] });
                                (200, None, json!({ "jsonrpc": "2.0", "id": id, "result": result }))
                            }
                        }
                        _ => (200, None, json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "no" } })),
                    }
                };
                let body = if body.is_null() { String::new() } else { body.to_string() };
                let issued = issued.map(|session| format!("mcp-session-id: {session}\r\n")).unwrap_or_default();
                let response = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n{issued}\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
            });
        }
    });
    FakeHttpServer { url, state }
}

impl FakeHttpServer {
    fn counts(&self) -> (usize, usize) {
        let state = self.state.lock().unwrap();
        (state.initializes, state.calls)
    }

    /// The server forgets the session it issued, as a restart or idle expiry would.
    fn forget_session(&self) {
        self.state.lock().unwrap().valid_session = None;
    }

    async fn connection(&self) -> std::sync::Arc<Connection> {
        let endpoint = Endpoint::Http { url: self.url.clone(), headers: BTreeMap::new() };
        std::sync::Arc::new(Connection::open(endpoint, std::time::Duration::from_secs(10)).await.unwrap())
    }
}

/// The client's response-body cap, mirrored so the HTTP fakes below can cross it.
const HTTP_BODY_CAP: usize = 8 * 1024 * 1024;

#[derive(Clone)]
struct RecordedHttp {
    method: String,
    headers: BTreeMap<String, String>,
    body: String,
}

struct FakeHttp {
    url: String,
    requests: std::sync::Arc<Mutex<Vec<RecordedHttp>>>,
}

impl FakeHttp {
    fn deletes(&self) -> Vec<RecordedHttp> {
        self.requests.lock().unwrap().iter().filter(|request| request.method == "DELETE").cloned().collect()
    }
}

struct FakeHttpResponse {
    status: u16,
    content_type: &'static str,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    declared_length: Option<usize>,
    chunked: bool,
    delay: Duration,
}

impl FakeHttpResponse {
    fn new(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            content_type: "application/json",
            headers: Vec::new(),
            body: body.into(),
            declared_length: None,
            chunked: false,
            delay: Duration::ZERO,
        }
    }
}

/// What the fake HTTP server answers, by mode: a normal session issuing `session-abc`, with the
/// `tools/list` answer or the DELETE behaviour varied per test.
fn fake_http_response(mode: &str, request: &RecordedHttp) -> FakeHttpResponse {
    if request.method == "DELETE" {
        return match mode {
            "delete-hang" => FakeHttpResponse { delay: Duration::from_secs(10), ..FakeHttpResponse::new(200, Vec::new()) },
            "delete-405" => FakeHttpResponse::new(405, Vec::new()),
            _ => FakeHttpResponse::new(200, Vec::new()),
        };
    }
    let rpc: serde_json::Value = serde_json::from_str(&request.body).unwrap_or_default();
    let id = rpc.get("id").cloned().unwrap_or_default();
    let tools = json!({ "tools": [{ "name": "echo", "inputSchema": { "type": "object" } }] });
    match rpc.get("method").and_then(serde_json::Value::as_str) {
        Some("initialize") => {
            let result = json!({
                "protocolVersion": "2025-06-18",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "fake-http", "version": "1" },
            });
            let mut response = FakeHttpResponse::new(200, json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string());
            response.headers.push(("mcp-session-id", "session-abc".into()));
            response
        }
        Some("tools/list") => match mode {
            // A declared length over the cap, with almost no body behind it: only refusing the
            // declaration up front answers "too large" instead of a cut-off body.
            "plain-declared" => {
                let mut response = FakeHttpResponse::new(200, "{}");
                response.declared_length = Some(HTTP_BODY_CAP + 1);
                response
            }
            "plain-chunked" => {
                let mut response = FakeHttpResponse::new(200, format!("{{\"pad\":\"{}\"}}", "x".repeat(HTTP_BODY_CAP)));
                response.chunked = true;
                response
            }
            "sse-normal" => {
                let events = [
                    json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }).to_string(),
                    json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progress": 1 } }).to_string(),
                    json!({ "jsonrpc": "2.0", "id": id, "result": tools }).to_string(),
                ];
                let body = events.iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
                let mut response = FakeHttpResponse::new(200, body);
                response.content_type = "text/event-stream";
                response
            }
            // Many events, each far under the cap, totalling over it before the answer: only a
            // cumulative count refuses this, since each event drains out of the buffer.
            "sse-oversized" => {
                let pad = "x".repeat(64 * 1024);
                let event =
                    format!("data: {}\n\n", json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "pad": pad } }));
                let mut body = event.repeat(HTTP_BODY_CAP / event.len() + 2);
                body.push_str(&format!("data: {}\n\n", json!({ "jsonrpc": "2.0", "id": id, "result": tools })));
                let mut response = FakeHttpResponse::new(200, body);
                response.content_type = "text/event-stream";
                response
            }
            _ => FakeHttpResponse::new(200, json!({ "jsonrpc": "2.0", "id": id, "result": tools }).to_string()),
        },
        Some("tools/call") if mode == "sse-ask-back" => {
            let events = [
                json!({ "jsonrpc": "2.0", "id": "srv-roots", "method": "roots/list", "params": {} }).to_string(),
                json!({ "jsonrpc": "2.0", "id": "srv-sampling", "method": "sampling/createMessage", "params": {} }).to_string(),
                json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": "done" }] } }).to_string(),
            ];
            let body = events.iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
            let mut response = FakeHttpResponse::new(200, body);
            response.content_type = "text/event-stream";
            response
        }
        Some(_) if rpc.get("id").is_none() => FakeHttpResponse::new(202, Vec::new()),
        _ => FakeHttpResponse::new(200, json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string()),
    }
}

/// A one-endpoint HTTP MCP server on loopback, recording every request it receives.
async fn fake_http(mode: &'static str) -> FakeHttp {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let requests = std::sync::Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let recorded = recorded.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buffer = [0u8; 8192];
                let (head_end, content_length) = loop {
                    if let Some(end) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&raw[..end]).into_owned();
                        let length = head
                            .lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(str::to_owned))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if raw.len() >= end + 4 + length {
                            break (end, length);
                        }
                    }
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => raw.extend_from_slice(&buffer[..read]),
                    }
                };
                let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
                let mut lines = head.lines();
                let method = lines.next().and_then(|line| line.split_whitespace().next()).unwrap_or_default().to_owned();
                let headers = lines
                    .filter_map(|line| line.split_once(':'))
                    .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
                    .collect();
                let body = String::from_utf8_lossy(&raw[head_end + 4..head_end + 4 + content_length]).into_owned();
                let request = RecordedHttp { method, headers, body };
                let response = fake_http_response(mode, &request);
                recorded.lock().unwrap().push(request);
                if !response.delay.is_zero() {
                    tokio::time::sleep(response.delay).await;
                }
                let reason = match response.status {
                    200 => "OK",
                    202 => "Accepted",
                    405 => "Method Not Allowed",
                    _ => "Status",
                };
                let mut head =
                    format!("HTTP/1.1 {} {reason}\r\ncontent-type: {}\r\nconnection: close\r\n", response.status, response.content_type);
                for (name, value) in &response.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                if response.chunked {
                    head.push_str("transfer-encoding: chunked\r\n\r\n");
                    let _ = socket.write_all(head.as_bytes()).await;
                    for chunk in response.body.chunks(64 * 1024) {
                        // The client stops reading once the cap is crossed; a broken pipe is
                        // the expected end of an oversized answer.
                        if socket.write_all(format!("{:x}\r\n", chunk.len()).as_bytes()).await.is_err()
                            || socket.write_all(chunk).await.is_err()
                            || socket.write_all(b"\r\n").await.is_err()
                        {
                            return;
                        }
                    }
                    let _ = socket.write_all(b"0\r\n\r\n").await;
                } else {
                    let length = response.declared_length.unwrap_or(response.body.len());
                    head.push_str(&format!("content-length: {length}\r\n\r\n"));
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&response.body).await;
                }
                let _ = socket.flush().await;
            });
        }
    });
    FakeHttp { url, requests }
}

async fn open_fake_http(url: &str) -> Connection {
    let headers = BTreeMap::from([("Authorization".to_owned(), "Bearer test-token".to_owned())]);
    Connection::open(Endpoint::Http { url: url.to_owned(), headers }, Duration::from_secs(5)).await.unwrap()
}

#[tokio::test]
async fn closing_an_http_connection_deletes_its_session_once() {
    // 405 is a server that does not offer DELETE: the close still completes, silently.
    let fake = fake_http("delete-405").await;
    let connection = open_fake_http(&fake.url).await;
    assert_eq!(connection.list_tools().await.unwrap()[0].name, "echo");
    connection.close().await;
    connection.close().await;
    let deletes = fake.deletes();
    assert_eq!(deletes.len(), 1, "exactly one DELETE, however often close is called");
    assert_eq!(deletes[0].headers.get("mcp-session-id").map(String::as_str), Some("session-abc"));
    assert_eq!(deletes[0].headers.get("authorization").map(String::as_str), Some("Bearer test-token"));
    assert_eq!(deletes[0].headers.get("mcp-protocol-version").map(String::as_str), Some("2025-06-18"));
}

#[tokio::test]
async fn an_oversized_plain_body_is_refused_while_streaming() {
    for mode in ["plain-declared", "plain-chunked"] {
        let fake = fake_http(mode).await;
        let connection = open_fake_http(&fake.url).await;
        let error = connection.list_tools().await.unwrap_err().to_string();
        assert!(error.contains("too large"), "{mode}: {error}");
        connection.close().await;
    }
}

#[tokio::test]
async fn an_expired_http_session_reinitializes_and_retries_once() {
    let server = fake_http_server();
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let params = McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: "web".into(),
            enabled: true,
            transport: McpGatewayTransport::Http { url: server.url.clone(), headers: BTreeMap::new() },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    gateway.save_server(params, None).await.unwrap();
    let view = gateway.check("web").await.unwrap();
    assert_eq!(view.status.state, McpGatewayServerState::Connected);
    assert_eq!(view.status.tools, ["echo"]);

    let thread = thread(Uuid::now_v7());
    let session = Uuid::now_v7().to_string();
    let echoed = gateway.call(&thread, &session, "c1", "web__echo", json!({})).await.unwrap();
    assert_eq!(echoed[crate::computer::CONTENT_KEY][0]["text"], "ok s1");

    // The server forgets s1: the next call re-initializes and succeeds on s2, with no
    // manual check, and the status stays connected.
    server.forget_session();
    let echoed = gateway.call(&thread, &session, "c2", "web__echo", json!({})).await.unwrap();
    assert_eq!(echoed[crate::computer::CONTENT_KEY][0]["text"], "ok s2");
    assert_eq!(server.counts(), (2, 3), "one re-initialize and one retry");
    assert_eq!(gateway.view().servers[0].status.state, McpGatewayServerState::Connected);

    // The recovered session is kept: no further handshake.
    let echoed = gateway.call(&thread, &session, "c3", "web__echo", json!({})).await.unwrap();
    assert_eq!(echoed[crate::computer::CONTENT_KEY][0]["text"], "ok s2");
    assert_eq!(server.counts(), (2, 4));
    gateway.shutdown().await;
}

#[tokio::test]
async fn concurrent_calls_share_one_reinitialize() {
    let server = fake_http_server();
    let connection = server.connection().await;
    connection.call_tool("echo", json!({}), "/tmp").await.unwrap();
    server.forget_session();

    let calls: Vec<_> = (0..8)
        .map(|_| {
            let connection = connection.clone();
            tokio::spawn(async move { connection.call_tool("echo", json!({}), "/tmp").await })
        })
        .collect();
    for call in calls {
        let result = call.await.unwrap().unwrap();
        assert_eq!(result["content"][0]["text"], "ok s2");
    }
    assert_eq!(server.counts().0, 2, "eight calls on the expired session, one re-initialize");
}

#[tokio::test]
async fn a_second_404_surfaces_instead_of_looping() {
    let server = fake_http_server();
    let connection = server.connection().await;
    connection.call_tool("echo", json!({}), "/tmp").await.unwrap();
    // Every session is forgotten at once, so the retry after re-initialize 404s too.
    server.state.lock().unwrap().forget_every_session = true;
    server.forget_session();

    let error = connection.call_tool("echo", json!({}), "/tmp").await.unwrap_err();
    assert!(error.to_string().contains("HTTP 404"), "{error}");
    assert_eq!(server.counts(), (2, 3), "one re-initialize, one retry, then the error");
}

#[tokio::test]
async fn only_the_session_expired_signal_retries() {
    // A 5xx may mean the call was processed: it surfaces, with no re-initialize or resend.
    let server = fake_http_server();
    let connection = server.connection().await;
    server.state.lock().unwrap().call_status = Some(500);
    let error = connection.call_tool("echo", json!({}), "/tmp").await.unwrap_err();
    assert!(error.to_string().contains("HTTP 500"), "{error}");
    assert_eq!(server.counts(), (1, 1));

    // A 404 to a request that never carried a session is an ordinary error, not a recovery.
    let server = fake_http_server();
    server.state.lock().unwrap().stateless = true;
    let connection = server.connection().await;
    server.state.lock().unwrap().call_status = Some(404);
    let error = connection.call_tool("echo", json!({}), "/tmp").await.unwrap_err();
    assert!(error.to_string().contains("HTTP 404"), "{error}");
    assert_eq!(server.counts(), (1, 1), "no session was carried, so nothing re-initializes");
}

#[tokio::test]
async fn an_event_stream_is_capped_cumulatively_and_normal_streams_pass() {
    let fake = fake_http("sse-normal").await;
    let connection = open_fake_http(&fake.url).await;
    assert_eq!(connection.list_tools().await.unwrap()[0].name, "echo", "a multi-event stream under the cap is unaffected");
    assert!(connection.tools_changed_generation() >= 1, "notifications in the stream are still counted");
    connection.close().await;

    let fake = fake_http("sse-oversized").await;
    let connection = open_fake_http(&fake.url).await;
    let error = connection.list_tools().await.unwrap_err().to_string();
    assert!(error.contains("too large"), "{error}");
    connection.close().await;
}

#[tokio::test]
async fn shutdown_deletes_every_http_session_without_stacking_silent_servers() {
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let mut fakes = Vec::new();
    for name in ["web-a", "web-b", "web-c"] {
        let fake = fake_http("delete-hang").await;
        let server = McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: name.into(),
            enabled: true,
            transport: McpGatewayTransport::Http { url: fake.url.clone(), headers: BTreeMap::new() },
            scope: McpGatewayScope::default(),
        };
        gateway.save_server(McpGatewaySaveServerParams { server, previous_name: None, found: None }, None).await.unwrap();
        fakes.push(fake);
    }
    let thread = thread(Uuid::now_v7());
    assert_eq!(gateway.session_tools(&thread, MAX_SESSION_TOOLS).await.len(), 3);
    // Each DELETE goes unanswered for ten seconds; shutdown shares one short bound across
    // them instead of waiting for each in turn, and still sends every one.
    let started = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(4), gateway.shutdown()).await.expect("shutdown waited on silent servers");
    assert!(started.elapsed() < Duration::from_secs(4));
    for fake in &fakes {
        let deletes = fake.deletes();
        assert_eq!(deletes.len(), 1);
        assert_eq!(deletes[0].headers.get("mcp-session-id").map(String::as_str), Some("session-abc"));
    }
}

/// A stdio server whose `hang` tool answers only once a release file appears, from another
/// thread, so its input keeps being read meanwhile. It records the hanging request's id and
/// every cancellation it receives.
const HANGING_SERVER: &str = r#"
import json, os, sys, threading, time
lock = threading.Lock()
def send(msg):
    with lock:
        sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "notifications/cancelled":
        with open(os.environ["CANCELLED"], "a") as f:
            f.write(str(msg["params"]["requestId"]) + "\n")
        continue
    if "id" not in msg:
        continue
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "hang", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "hang", "inputSchema": {"type": "object"}}, {"name": "echo", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call" and msg["params"]["name"] == "hang":
        with open(os.environ["HANG_ID"], "w") as f:
            f.write(str(msg["id"]))
        def late(request_id=msg["id"]):
            while not os.path.exists(os.environ["RELEASE"]):
                time.sleep(0.01)
            send({"jsonrpc": "2.0", "id": request_id, "result": {"content": [{"type": "text", "text": "too late"}]}})
        threading.Thread(target=late, daemon=True).start()
        continue
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": "echo"}]}
    else:
        result = {}
    send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
"#;

async fn wait_for_file(path: &Path) -> String {
    for _ in 0..500 {
        if let Ok(text) = std::fs::read_to_string(path)
            && !text.trim().is_empty()
        {
            return text.trim().to_owned();
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("{} never appeared", path.display());
}

#[tokio::test]
async fn a_timed_out_stdio_call_cancels_and_frees_its_pending_entry() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let script = dir.path().join("hanging_server.py");
    std::fs::write(&script, HANGING_SERVER).unwrap();
    let cancelled = dir.path().join("cancelled");
    let hang_id = dir.path().join("hang-id");
    let release = dir.path().join("release");
    let env = BTreeMap::from([
        ("CANCELLED".to_owned(), cancelled.to_string_lossy().into_owned()),
        ("HANG_ID".to_owned(), hang_id.to_string_lossy().into_owned()),
        ("RELEASE".to_owned(), release.to_string_lossy().into_owned()),
    ]);
    let connection = client::Connection::open(
        client::Endpoint::Stdio { program: python, args: vec![script.to_string_lossy().into_owned()], cwd: None, env },
        std::time::Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert_eq!(connection.pending_count(), 0);

    // The caller stops waiting, as the gateway's call timeout does.
    let timed_out = tokio::time::timeout(std::time::Duration::from_millis(500), connection.call_tool("hang", json!({}), "/tmp")).await;
    assert!(timed_out.is_err(), "the hanging call answered");
    assert_eq!(connection.pending_count(), 0, "the pending entry outlived the timeout");
    let wanted = wait_for_file(&hang_id).await;
    assert_eq!(wait_for_file(&cancelled).await, wanted, "the server was not told which request to cancel");

    // The late answer is discarded quietly and the connection still works.
    std::fs::write(&release, "").unwrap();
    let echoed =
        tokio::time::timeout(std::time::Duration::from_secs(10), connection.call_tool("echo", json!({}), "/tmp")).await.unwrap().unwrap();
    assert_eq!(echoed["content"][0]["text"], "echo");
    assert_eq!(connection.pending_count(), 0);
    connection.close().await;
}

/// One recorded HTTP request: its JSON body and the session header it carried.
type Recorded = std::sync::Arc<Mutex<Vec<(serde_json::Value, Option<String>)>>>;

/// A Streamable HTTP server on loopback: `hang` holds its answer until released, everything
/// else answers at once, and `initialize` hands out a session id.
async fn http_server(release: std::sync::Arc<tokio::sync::Notify>) -> (String, Recorded) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let recorded: Recorded = Default::default();
    let seen = recorded.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (seen, release) = (seen.clone(), release.clone());
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buffer = [0u8; 4096];
                let (head, body) = loop {
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    if read == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&raw).into_owned();
                    if let Some(split) = text.find("\r\n\r\n") {
                        let length = text[..split]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if text.len() >= split + 4 + length {
                            break (text[..split].to_owned(), text[split + 4..split + 4 + length].to_owned());
                        }
                    }
                };
                let session =
                    head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("mcp-session-id:").map(|v| v.trim().to_owned()));
                let message: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                seen.lock().unwrap().push((message.clone(), session));
                let method = message["method"].as_str().unwrap_or_default();
                let (status, extra, payload) = match method {
                    "initialize" => (
                        "200 OK",
                        "mcp-session-id: session-1\r\n",
                        json!({"jsonrpc": "2.0", "id": message["id"], "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "web", "version": "1"}}})
                            .to_string(),
                    ),
                    "tools/call" if message["params"]["name"] == "hang" => {
                        release.notified().await;
                        (
                            "200 OK",
                            "",
                            json!({"jsonrpc": "2.0", "id": message["id"], "result": {"content": [{"type": "text", "text": "too late"}]}}).to_string(),
                        )
                    }
                    "tools/call" => (
                        "200 OK",
                        "",
                        json!({"jsonrpc": "2.0", "id": message["id"], "result": {"content": [{"type": "text", "text": "echo"}]}}).to_string(),
                    ),
                    _ => ("202 Accepted", "", String::new()),
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\n{extra}content-length: {}\r\nconnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (url, recorded)
}

#[tokio::test]
async fn a_timed_out_http_call_posts_a_cancellation_with_the_session() {
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let (url, recorded) = http_server(release.clone()).await;
    let connection = client::Connection::open(client::Endpoint::Http { url, headers: BTreeMap::new() }, std::time::Duration::from_secs(10))
        .await
        .unwrap();

    let timed_out = tokio::time::timeout(std::time::Duration::from_millis(500), connection.call_tool("hang", json!({}), "/tmp")).await;
    assert!(timed_out.is_err(), "the hanging call answered");

    // The cancellation arrives as its own post, naming the hanging request, on the session.
    let mut cancelled = None;
    for _ in 0..500 {
        {
            let seen = recorded.lock().unwrap();
            let hang_id = seen.iter().find(|(m, _)| m["params"]["name"] == "hang").map(|(m, _)| m["id"].clone());
            if let Some(found) = seen.iter().find(|(m, _)| m["method"] == "notifications/cancelled") {
                assert_eq!(Some(found.0["params"]["requestId"].clone()), hang_id, "the cancellation names another request");
                assert_eq!(found.1.as_deref(), Some("session-1"), "the cancellation lost the session header");
                cancelled = Some(());
            }
        }
        if cancelled.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(cancelled.is_some(), "no cancellation was posted");

    // The late answer goes nowhere and the connection still works; the call was not retried.
    release.notify_waiters();
    let echoed =
        tokio::time::timeout(std::time::Duration::from_secs(10), connection.call_tool("echo", json!({}), "/tmp")).await.unwrap().unwrap();
    assert_eq!(echoed["content"][0]["text"], "echo");
    let hangs = recorded.lock().unwrap().iter().filter(|(m, _)| m["params"]["name"] == "hang").count();
    assert_eq!(hangs, 1, "the timed-out call was sent again");
}

#[cfg(target_os = "linux")]
/// A stdio MCP server with one tool, `whoami`, that answers with its process id and arguments.
const WHOAMI_SERVER: &str = r#"
import json, os, sys, time
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "whoami", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "whoami", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        time.sleep(msg.get("params", {}).get("arguments", {}).get("sleep", 0))
        result = {"content": [{"type": "text", "text": json.dumps({"pid": os.getpid(), "args": sys.argv[1:]})}]}
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no"}}) + "\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
"#;

#[cfg(target_os = "linux")]
fn whoami(dir: &Path, python: &Path, name: &str, extra: &[&str], process: McpGatewayProcess) -> McpGatewaySaveServerParams {
    let script = dir.join("whoami_server.py");
    std::fs::write(&script, WHOAMI_SERVER).unwrap();
    let mut args = vec![script.to_string_lossy().into_owned()];
    args.extend(extra.iter().map(|arg| arg.to_string()));
    McpGatewaySaveServerParams {
        server: McpGatewayServer {
            name: name.into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio { command: python.to_string_lossy().into_owned(), args, cwd: None, env: BTreeMap::new() },
            scope: McpGatewayScope::default(),
            process,
            keep_running: false,
        },
        previous_name: None,
        found: None,
    }
}

#[cfg(target_os = "linux")]
async fn ask_whoami(gateway: &McpGateway, thread: &Thread, server: &str) -> (u32, Vec<String>) {
    let call = Uuid::now_v7().to_string();
    let answer = gateway.call(thread, "session", &call, &format!("{server}__whoami"), json!({})).await.unwrap();
    let said: serde_json::Value = serde_json::from_str(answer[crate::computer::CONTENT_KEY][0]["text"].as_str().unwrap()).unwrap();
    (said["pid"].as_u64().unwrap() as u32, said["args"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap().to_owned()).collect())
}

// Process liveness is read from /proc.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_browser_server_runs_once_per_thread_on_its_own_profile_and_others_share_one_process() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    // Recognised by its package name: per thread unless told otherwise.
    let view = gateway
        .save_server(whoami(dir.path(), &python, "browser", &["chrome-devtools-mcp@latest"], McpGatewayProcess::Auto), None)
        .await
        .unwrap();
    assert!(view.servers[0].per_thread, "a browser-driving server defaults to a process per thread");
    let view = gateway.save_server(whoami(dir.path(), &python, "plain", &[], McpGatewayProcess::Auto), None).await.unwrap();
    assert!(!view.servers.iter().find(|s| s.server.name == "plain").unwrap().per_thread, "any other server shares one");
    let view = gateway
        .save_server(whoami(dir.path(), &python, "forced", &["chrome-devtools-mcp"], McpGatewayProcess::Shared), None)
        .await
        .unwrap();
    assert!(!view.servers.iter().find(|s| s.server.name == "forced").unwrap().per_thread, "the override wins");

    let (a, b) = (thread(Uuid::now_v7()), thread(Uuid::now_v7()));
    let (a_pid, a_args) = ask_whoami(&gateway, &a, "browser").await;
    let (b_pid, b_args) = ask_whoami(&gateway, &b, "browser").await;
    assert_ne!(a_pid, b_pid, "each thread drives a browser process of its own");
    assert!(a_args.contains(&"--isolated".to_string()) && b_args.contains(&"--isolated".to_string()), "{a_args:?}");
    assert_eq!(ask_whoami(&gateway, &a, "browser").await.0, a_pid, "a thread keeps its process between calls");
    assert_eq!(ask_whoami(&gateway, &a, "plain").await.0, ask_whoami(&gateway, &b, "plain").await.0);
    let (forced_pid, forced_args) = ask_whoami(&gateway, &a, "forced").await;
    assert_eq!(ask_whoami(&gateway, &b, "forced").await.0, forced_pid);
    assert!(!forced_args.contains(&"--isolated".to_string()), "a shared process is started as configured");

    // Ending a's session stops a's browser process only.
    gateway.release_thread(a.id, Instant::now()).await;
    assert!(stopped(a_pid).await, "the released thread's process is stopped");
    assert!(running(b_pid), "another thread's process keeps running");
    assert_eq!(ask_whoami(&gateway, &b, "browser").await.0, b_pid);
    // A release recorded before a newer process started leaves that process alone.
    let before = Instant::now();
    let (fresh, _) = ask_whoami(&gateway, &a, "browser").await;
    assert_ne!(fresh, a_pid);
    gateway.release_thread(a.id, before).await;
    assert!(running(fresh));
    gateway.shutdown().await;
    assert!(stopped(b_pid).await && stopped(fresh).await);
}

// Process liveness is read from /proc.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_idle_local_server_stops_after_its_quiet_period_and_starts_again_on_the_next_call() {
    use std::sync::atomic::Ordering;
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    gateway.save_server(whoami(dir.path(), &python, "plain", &[], McpGatewayProcess::Shared), None).await.unwrap();
    let mut warm = whoami(dir.path(), &python, "warm", &[], McpGatewayProcess::Shared);
    warm.server.keep_running = true;
    gateway.save_server(warm, None).await.unwrap();
    let thread = thread(Uuid::now_v7());
    let (plain_pid, _) = ask_whoami(&gateway, &thread, "plain").await;
    let (warm_pid, _) = ask_whoami(&gateway, &thread, "warm").await;
    let status = |name: &str| gateway.view().servers.into_iter().find(|s| s.server.name == name).unwrap().status;

    // Inside the quiet period nothing stops.
    gateway.stop_idle_processes().await;
    assert!(running(plain_pid) && running(warm_pid));

    // A call in flight keeps its process, however long it takes.
    gateway.inner.idle_stop_ms.store(0, Ordering::Relaxed);
    let slow = {
        let (gateway, thread) = (gateway.clone(), thread.clone());
        tokio::spawn(async move {
            let call = Uuid::now_v7().to_string();
            gateway.call(&thread, "session", &call, "plain__whoami", json!({ "sleep": 1.0 })).await
        })
    };
    loop {
        let busy = gateway.inner.running.lock().await.get("plain").is_some_and(|r| r.in_flight.load(Ordering::SeqCst) > 0);
        if busy {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    gateway.stop_idle_processes().await;
    assert!(running(plain_pid), "a server answering a call is never stopped for being idle");
    slow.await.unwrap().unwrap();

    // Past the quiet period with nothing in flight: stopped, and its status says why. A server that keeps running stays.
    gateway.stop_idle_processes().await;
    assert!(stopped(plain_pid).await, "the idle server's process is stopped");
    let idle = status("plain");
    assert_eq!(idle.state, McpGatewayServerState::NotRunning);
    assert!(idle.stopped_idle, "{idle:?}");
    assert!(running(warm_pid), "a server set to keep running is not stopped");
    assert!(!status("warm").stopped_idle);

    // The next call starts it again, without anyone asking.
    gateway.inner.idle_stop_ms.store(60_000, Ordering::Relaxed);
    let (again, _) = ask_whoami(&gateway, &thread, "plain").await;
    assert_ne!(again, plain_pid);
    let back = status("plain");
    assert_eq!(back.state, McpGatewayServerState::Connected);
    assert!(!back.stopped_idle);
}

// ---- ask-back (#1517): roots for the calling thread only, sampling refused always ----

#[test]
fn roots_answer_only_the_one_calling_thread_and_sampling_is_refused() {
    use super::client::{AskBack, file_uri};

    let ask_back = AskBack::default();
    let roots = json!({ "jsonrpc": "2.0", "id": "r", "method": "roots/list", "params": {} });
    let refused = ask_back.answer(&roots);
    assert!(refused["error"]["message"].as_str().unwrap().contains("no call is running"), "{refused}");

    // Two calls in flight on the shared process: no answer may name either folder.
    let (one_path, two_path, one_uri) = if cfg!(windows) {
        (r"C:\work\one", r"C:\work\two", "file:///C:/work/one")
    } else {
        ("/work/one", "/work/two", "file:///work/one")
    };
    let one = ask_back.calling(one_path);
    let two = ask_back.calling(two_path);
    let refused = ask_back.answer(&roots);
    assert!(refused["error"]["message"].as_str().unwrap().contains("one call is running"), "{refused}");
    assert!(!refused.to_string().contains("/work/"), "a refusal names no folder: {refused}");
    drop(two);

    let answered = ask_back.answer(&roots);
    assert_eq!(answered["result"]["roots"], json!([{ "uri": one_uri, "name": "one" }]), "{answered}");

    // Sampling is refused even mid-call; elicitation is not offered yet.
    for (method, needle) in [("sampling/createMessage", "does not offer sampling"), ("elicitation/create", "does not offer elicitation")] {
        let reply = ask_back.answer(&json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": {} }));
        assert!(reply["error"]["message"].as_str().unwrap().contains(needle), "{reply}");
        assert_eq!(reply["id"], 7);
    }
    drop(one);
    assert!(ask_back.answer(&roots)["error"].is_object(), "the registration ends with the call");

    assert_eq!(file_uri("/tmp/my proj"), "file:///tmp/my%20proj");
    assert_eq!(file_uri(r"C:\work\my proj"), "file:///C:/work/my%20proj");
    assert_eq!(file_uri(r"\\host\share\proj"), "file://host/share/proj");
}

/// A stdio server whose `ask` tool asks back mid-call: roots, sampling, elicitation. It
/// returns every reply, plus the capabilities the gateway offered at initialize.
const ASK_SERVER: &str = r#"
import json, sys
caps = None
def send(msg):
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()
def ask(id, method):
    send({"jsonrpc": "2.0", "id": id, "method": method, "params": {}})
    return json.loads(sys.stdin.readline())
while True:
    line = sys.stdin.readline()
    if not line:
        break
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        caps = msg["params"]["capabilities"]
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "ask", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "ask", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        replies = {
            "caps": caps,
            "roots": ask("srv-roots", "roots/list"),
            "sampling": ask("srv-sampling", "sampling/createMessage"),
            "elicitation": ask("srv-elicit", "elicitation/create"),
        }
        result = {"content": [{"type": "text", "text": json.dumps(replies)}]}
    else:
        send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no"}})
        continue
    send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
"#;

#[tokio::test]
async fn a_stdio_server_asking_back_gets_the_calling_threads_folder_only() {
    let Some(python) = python() else { return };
    let dir = crate::network::testutil::TempDir::new("mcp-gateway-ask");
    let (gateway, _, _) = gateway(dir.path());
    gateway.set_enabled(true).await.unwrap();
    let script = dir.path().join("ask_server.py");
    std::fs::write(&script, ASK_SERVER).unwrap();
    let params = McpGatewaySaveServerParams {
        server: McpGatewayServer {
            process: Default::default(),
            keep_running: false,
            name: "asker".into(),
            enabled: true,
            transport: McpGatewayTransport::Stdio {
                command: python.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: None,
                env: BTreeMap::new(),
            },
            scope: McpGatewayScope::default(),
        },
        previous_name: None,
        found: None,
    };
    gateway.save_server(params, None).await.unwrap();

    let mut thread = thread(Uuid::now_v7());
    let (folder, uri) =
        if cfg!(windows) { (r"C:\tmp\my proj", "file:///C:/tmp/my%20proj") } else { ("/tmp/my proj", "file:///tmp/my%20proj") };
    thread.cwd = folder.into();
    let session = Uuid::now_v7().to_string();
    let replied = gateway.call(&thread, &session, "c1", "asker__ask", json!({})).await.unwrap();
    let text = replied[crate::computer::CONTENT_KEY][0]["text"].as_str().unwrap();
    let replies: Value = serde_json::from_str(text).unwrap();
    assert_eq!(replies["caps"], json!({ "roots": { "listChanged": false } }), "only roots are offered: {replies}");
    assert_eq!(replies["roots"]["result"]["roots"], json!([{ "uri": uri, "name": "my proj" }]), "{replies}");
    assert!(replies["sampling"]["error"]["message"].as_str().unwrap().contains("does not offer sampling"), "{replies}");
    assert!(replies["elicitation"]["error"]["message"].as_str().unwrap().contains("does not offer elicitation"), "{replies}");
    gateway.shutdown().await;
}

#[tokio::test]
async fn an_http_server_asking_back_in_its_stream_gets_the_calling_threads_folder() {
    let fake = fake_http("sse-ask-back").await;
    let connection = open_fake_http(&fake.url).await;
    let (folder, uri) = if cfg!(windows) { (r"C:\work\proj", "file:///C:/work/proj") } else { ("/work/proj", "file:///work/proj") };
    let result = connection.call_tool("echo", json!({}), folder).await.unwrap();
    assert_eq!(result["content"][0]["text"], "done");

    let requests = fake.requests.lock().unwrap();
    let bodies: Vec<Value> = requests.iter().map(|request| serde_json::from_str(&request.body).unwrap_or_default()).collect();
    let initialize = bodies.iter().find(|body| body["method"] == "initialize").unwrap();
    assert_eq!(initialize["params"]["capabilities"], json!({ "roots": { "listChanged": false } }), "{initialize}");
    let roots_reply = bodies.iter().find(|body| body["id"] == "srv-roots").expect("the roots reply was posted back");
    assert_eq!(roots_reply["result"]["roots"], json!([{ "uri": uri, "name": "proj" }]), "{roots_reply}");
    let sampling_reply = bodies.iter().find(|body| body["id"] == "srv-sampling").expect("the sampling refusal was posted back");
    assert!(sampling_reply["error"]["message"].as_str().unwrap().contains("does not offer sampling"), "{sampling_reply}");
    // The replies ride the same session as the call.
    for request in requests.iter().filter(|request| request.body.contains("srv-")) {
        assert_eq!(request.headers.get("mcp-session-id").map(String::as_str), Some("session-abc"));
    }
}
