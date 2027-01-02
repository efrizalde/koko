use super::*;
use agent_client_protocol::schema::v1::{PermissionOptionKind, RequestPermissionOutcome, ToolCallLocation, ToolCallUpdateFields, ToolKind};
use serde_json::json;

fn options() -> Vec<PermissionOption> {
    serde_json::from_value(json!([
        { "optionId": "once", "name": "Allow once", "kind": "allow_once" },
        { "optionId": "always", "name": "Always allow", "kind": "allow_always" },
        { "optionId": "no", "name": "Reject", "kind": "reject_once" },
    ]))
    .unwrap()
}

/// The option Koko picks without asking, or `None` when the request is shown.
fn answer(mode: PermissionMode, fields: &ToolCallUpdateFields, cwd: &Path) -> Option<String> {
    policy::auto_response(mode, fields, cwd, &options()).map(|response| match response.outcome {
        RequestPermissionOutcome::Selected(selected) => selected.option_id.to_string(),
        other => format!("{other:?}"),
    })
}

#[test]
fn permissions_are_answered_by_mode_and_reads_never_wait() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    let at = |kind: ToolKind, path: PathBuf| ToolCallUpdateFields::new().kind(kind).locations(vec![ToolCallLocation::new(path)]);
    let read = at(ToolKind::Read, cwd.join("a.rs"));
    let search = ToolCallUpdateFields::new().kind(ToolKind::Search);
    let edit = at(ToolKind::Edit, cwd.join("a.rs"));
    let edit_outside = at(ToolKind::Edit, root.path().parent().unwrap().join("elsewhere.rs"));
    let shell = ToolCallUpdateFields::new().kind(ToolKind::Execute);
    let fetch = ToolCallUpdateFields::new().kind(ToolKind::Fetch);

    for mode in PermissionMode::ALL {
        assert_eq!(answer(mode, &read, cwd).as_deref(), Some("once"), "a read never waits in {mode:?}");
        assert_eq!(answer(mode, &search, cwd).as_deref(), Some("once"), "a search never waits in {mode:?}");
    }
    // Supervised: everything else is shown.
    for fields in [&edit, &edit_outside, &shell, &fetch] {
        assert_eq!(answer(PermissionMode::Supervised, fields, cwd), None);
    }
    // Accept edits: workspace edits pass, the rest is shown.
    assert_eq!(answer(PermissionMode::AcceptEdits, &edit, cwd).as_deref(), Some("once"));
    for fields in [&edit_outside, &shell, &fetch] {
        assert_eq!(answer(PermissionMode::AcceptEdits, fields, cwd), None);
    }
    // Auto: the agent's own classifier asked, so the user decides.
    assert_eq!(answer(PermissionMode::Auto, &shell, cwd), None);
    // Full access: allowed.
    for fields in [&edit, &edit_outside, &shell, &fetch] {
        assert_eq!(answer(PermissionMode::FullAccess, fields, cwd).as_deref(), Some("once"));
    }
    // A read naming a secret path waits, in every mode.
    let secret = at(ToolKind::Read, cwd.join(".env"));
    for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        assert_eq!(answer(mode, &secret, cwd), None, "a secret read waits in {mode:?}");
    }
    // An agent that only offers "always" is asked: its allow-always may save a grant that outlives the thread.
    let always_only: Vec<PermissionOption> = options().into_iter().filter(|o| o.kind != PermissionOptionKind::AllowOnce).collect();
    assert!(policy::auto_response(PermissionMode::Supervised, &shell, cwd, &always_only).is_none());
}

#[test]
fn auto_is_offered_only_to_an_agent_with_its_own_auto_mode() {
    use PermissionMode::*;
    assert_eq!(policy::offered_modes(&[]), vec![Supervised, AcceptEdits, FullAccess]);
    let gemini = ["default".to_string(), "autoEdit".into(), "yolo".into()];
    assert_eq!(policy::offered_modes(&gemini), vec![Supervised, AcceptEdits, FullAccess]);
    assert_eq!(policy::session_mode(AcceptEdits, &gemini), Some("autoEdit"));
    assert_eq!(policy::session_mode(FullAccess, &gemini), Some("yolo"));
    let with_auto = ["default".to_string(), "auto".into()];
    assert_eq!(policy::offered_modes(&with_auto), PermissionMode::ALL.to_vec());
    assert_eq!(policy::session_mode(AcceptEdits, &with_auto), None, "no native mode: Koko's answers alone");
}

fn config_options() -> Vec<SessionConfigOption> {
    serde_json::from_value(json!([
        { "id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "fast",
          "options": [{ "group": "small", "name": "Small", "options": [{ "value": "fast", "name": "Fast" }] },
                      { "group": "big", "name": "Big", "options": [{ "value": "large", "name": "Large", "description": "Slow" }] }] },
        { "id": "reasoning", "name": "Thinking", "category": "thought_level", "type": "select", "currentValue": "low",
          "options": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High" }] },
    ]))
    .unwrap()
}

fn agent() -> Agent {
    let launch = Launch { instance: "a".into(), name: "Echo".into(), program: "echo-acp".into(), args: vec![], registry_id: None };
    Agent { quirks: launch.quirks(), launch, learned: None, last_options: Mutex::new(None) }
}

#[test]
fn models_and_effort_come_from_the_agents_options_and_default_is_never_sent() {
    let mut learned = Learned::default();
    learned.take_options(&config_options());
    let ids: Vec<_> = learned.models.iter().map(|m| (m.id.as_str(), m.is_default)).collect();
    assert_eq!(ids, [("fast", true), ("large", false)]);
    assert_eq!((learned.model_option.as_deref(), learned.effort_option.as_deref()), (Some("model"), Some("reasoning")));
    assert_eq!(learned.efforts, ["low", "high"]);

    let agent = agent();
    // A custom model id the agent doesn't list is still sent: some agents hide models.
    let picked = agent.config_selection(Some("custom-1"), Some("high"), &config_options()).unwrap();
    assert_eq!(picked.writes, [("model".into(), "custom-1".into()), ("reasoning".into(), "high".into())]);
    for sentinel in ["default", "auto", ""] {
        let picked = agent.config_selection(Some(sentinel), Some(sentinel), &config_options()).unwrap();
        assert!(picked.writes.is_empty() && picked.model.is_none(), "{sentinel:?} must not reach the agent");
    }
    // Nothing advertised: nothing written, and no made-up `model` option.
    assert_eq!(agent.config_selection(Some("m"), Some("high"), &[]), Some(ConfigSelection::default()));
}

#[test]
fn an_agent_never_inherits_a_credential_its_account_did_not_set() {
    let launch = Launch { instance: "a".into(), name: "Echo".into(), program: "/bin/echo".into(), args: vec![], registry_id: None };
    let account = BTreeMap::from([("GEMINI_API_KEY".to_string(), "mine".to_string())]);
    let env = agent_environment(&launch, &account, &["OPENAI_API_KEY", "GEMINI_API_KEY"]);
    assert_eq!(env["GEMINI_API_KEY"], "mine");
    assert_eq!(env["OPENAI_API_KEY"], "", "emptied, so the driver removes the daemon's own");
    assert_eq!(Launch::from_env(&env), Some(launch.clone()));

    let mut config_env = std::collections::HashMap::new();
    config_env.extend(env);
    let cmd = agent().command(
        Path::new("/bin/echo"),
        &SessionConfig {
            cwd: PathBuf::from("/"),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            native_tool_bridge: None,
            resume_session_id: None,
            resume_lacks_instructions: false,
            fork: false,
            rewind: None,
            binary: None,
            env: config_env,
            compaction: Default::default(),
            additional_dirs: Vec::new(),
        },
    );
    let envs: BTreeMap<_, _> =
        cmd.as_std().get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect();
    assert_eq!(envs["OPENAI_API_KEY"], None, "removed from the agent's environment");
    assert_eq!(envs["GEMINI_API_KEY"].as_deref(), Some("mine"));
    assert!(!envs.contains_key(LAUNCH_ENV), "Koko's own key never reaches the agent");
}

#[test]
fn initialize_answers_name_what_the_agent_can_do() {
    let caps = probe::capabilities(&json!({
        "protocolVersion": 1,
        "agentInfo": { "name": "echo", "title": "Echo", "version": "0.1.0" },
        "agentCapabilities": { "loadSession": true, "promptCapabilities": { "image": true }, "sessionCapabilities": { "list": {} } },
        "authMethods": [
            { "id": "browser", "name": "Sign in" },
            { "id": "key", "name": "API key", "type": "env_var", "vars": [{ "name": "ECHO_API_KEY", "label": "Key" }, { "name": "1BAD" }] },
        ],
    }));
    assert_eq!((caps.agent_name.as_deref(), caps.agent_version.as_deref()), (Some("Echo"), Some("0.1.0")));
    assert!(caps.load_session && caps.list_sessions && caps.images && !caps.fork);
    assert_eq!(caps.auth_methods[0].kind, koko_protocol::methods::AcpAuthKind::Agent);
    let key = &caps.auth_methods[1];
    assert_eq!(key.kind, koko_protocol::methods::AcpAuthKind::EnvVar);
    assert_eq!(
        key.env.iter().map(|v| (v.name.as_str(), v.secret)).collect::<Vec<_>>(),
        [("ECHO_API_KEY", true)],
        "invalid names are dropped"
    );
}

#[test]
fn quirks_live_in_named_modules() {
    // Mistral Vibe's `-31001` is a usage limit; plain agents' errors keep their text.
    let vibe = flavors::for_agent(Some("mistral-vibe"), "/x/vibe");
    let Some(DriverEvent::TurnFailed { problem: Some(problem), .. }) = vibe.prompt_failure(-31001, "quota") else { panic!() };
    assert_eq!(problem.subject.as_deref(), Some("rate_limit"));
    // A reset time the error names is in the copy, as for Antigravity.
    let Some(DriverEvent::TurnFailed { problem: Some(problem), .. }) =
        vibe.prompt_failure(-31001, "quota exhausted [quotaResetDelay:3600s]")
    else {
        panic!()
    };
    assert!(problem.hint.as_deref().is_some_and(|hint| !hint.starts_with("Wait for the limit")), "{:?}", problem.hint);
    assert!(flavors::for_agent(None, "/usr/local/bin/vibe").prompt_failure(-31001, "quota").is_some(), "a local `vibe` too");
    assert!(flavors::for_agent(Some("goose"), "goose").prompt_failure(-31001, "quota").is_none());
}

#[test]
fn a_generic_agent_records_its_prompt_usage() {
    // No allowlist: a plain agent outside any named flavor records the standard counters its
    // prompt answer carried, with cached tokens kept apart from the input.
    let agent = agent();
    let meta: Meta = json!({ acp::wire::PROMPT_USAGE: {
        "totalTokens": 150, "inputTokens": 120, "outputTokens": 30, "cachedReadTokens": 100
    } })
    .as_object()
    .cloned()
    .expect("an object");
    let (usage, cost) = agent.turn_usage(Some(&meta));
    assert_eq!((usage.input_tokens, usage.cache_read_tokens, usage.output_tokens), (20, 100, 30), "{usage:?}");
    assert_eq!(cost, None);

    // No counters, or counters that do not parse: unavailable, not a guessed zero-cost turn.
    assert_eq!(agent.turn_usage(None), (Usage::default(), None));
    let broken: Meta = json!({ acp::wire::PROMPT_USAGE: { "inputTokens": "many" } }).as_object().cloned().expect("an object");
    assert_eq!(agent.turn_usage(Some(&broken)), (Usage::default(), None));
}

#[test]
fn learned_persists_signed_out_flag() {
    let dir = std::env::temp_dir().join(format!("koko-acp-learned-{}", uuid::Uuid::now_v7()));
    let path = dir.join("copilot.json");
    assert!(!Learned::read(&path).signed_out);
    Learned::set_signed_out(&path, true);
    assert!(Learned::read(&path).signed_out);
    Learned::set_signed_out(&path, false);
    assert!(!Learned::read(&path).signed_out);
    let _ = std::fs::remove_dir_all(&dir);
}
