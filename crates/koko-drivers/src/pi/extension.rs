use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::Engine;
use koko_protocol::{ApprovalDecision, PermissionMode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;
use uuid::Uuid;

use crate::{DriverError, NativeToolBridge, Result};

const SOURCE: &str = include_str!("extension.ts");
const PROTOCOL_VERSION: u8 = 1;
const MAX_MARKER_BYTES: usize = 256 * 1024;
const MAX_APP_ARGUMENT_BYTES: usize = 768 * 1024;
// An app marker includes the serialized arguments plus three bounded strings
// and its envelope. Reserve space even when those strings need JSON escaping.
const MAX_APP_MARKER_BYTES: usize = MAX_APP_ARGUMENT_BYTES + 4096;
const MAX_ID_LEN: usize = 128;
const MAX_NAME_LEN: usize = 128;

pub const COMMAND_SENTINEL: &str = "koko-extension";
pub const MODE_COMMAND: &str = "koko-permission-mode";
pub const PERMISSION_TITLE_PREFIX: &str = "koko_permission_request:";
pub const APP_TOOL_TITLE_PREFIX: &str = "koko_app_tool_request:";

pub const ALLOW_ONCE: &str = "Allow once";
pub const ALLOW_ALWAYS: &str = "Always allow this exact call";
pub const DENY: &str = "Deny";
pub const APP_TOOL_NAMES: [&str; 57] = [
    "koko_thread_context",
    "koko_workspace_diff",
    "koko_read_file",
    "koko_list_files",
    "koko_runtime_tasks",
    "koko_project_map",
    "koko_project_memory",
    "koko_list_terminals",
    "koko_read_terminal",
    "koko_html_preview",
    "koko_html_publish",
    "koko_threads_search",
    "koko_thread_read",
    "koko_thread_send",
    "koko_thread_rename",
    "koko_schedule_list",
    "koko_schedule_propose",
    "koko_schedule_pause",
    "koko_schedule_delete",
    "koko_agent_capabilities",
    "koko_agent_delegate",
    "koko_agent_status",
    "koko_agent_cancel",
    "koko_agent_wait",
    "koko_pending_questions",
    "koko_answer_question",
    "koko_thread_interrupt",
    "koko_computer_apps",
    "koko_computer_observe",
    "koko_computer_act",
    "koko_computer_screenshot",
    "koko_computer_help",
    "koko_computer_note",
    "koko_browser_open",
    "koko_browser_read",
    "koko_browser_act",
    "koko_browser_screenshot",
    "koko_browser_script",
    "koko_notes_search",
    "koko_note_read",
    "koko_note_create",
    "koko_note_append",
    "koko_note_update",
    "koko_tasks_list",
    "koko_task_read",
    "koko_task_create",
    "koko_task_update",
    "koko_task_claim",
    "koko_request_secret",
    "koko_request_login",
    "koko_ask_user",
    "koko_request_permission",
    "koko_run_in_terminal",
    "koko_request_pick",
    "koko_git",
    "koko_coordinator_propose_brief",
    "koko_coordinator_propose_settings",
];
pub const DEFAULT_APP_TOOL_NAMES: [&str; 7] = [
    "koko_thread_context",
    "koko_workspace_diff",
    "koko_read_file",
    "koko_list_files",
    "koko_runtime_tasks",
    "koko_list_terminals",
    "koko_read_terminal",
];

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionRequest {
    pub version: u8,
    pub request_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub input: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppToolRequest {
    pub version: u8,
    pub id: String,
    pub name: String,
    pub arguments: Value,
    pub tool_call_id: String,
}

/// A process-owned copy of the bundled extension. Keeping this value alive
/// keeps the asset available for reloads; dropping it removes only its private
/// file and directory.
#[derive(Debug)]
pub struct StagedExtension {
    directory: PathBuf,
    path: PathBuf,
    mode: PermissionMode,
}

impl StagedExtension {
    pub fn new(mode: PermissionMode) -> Result<Self> {
        mode_name_checked(mode)?;
        let directory = std::env::temp_dir().join(format!("koko-pi-extension-{}-{}", std::process::id(), Uuid::new_v4().simple()));
        create_private_directory(&directory)?;
        let path = directory.join("koko-extension.ts");
        let write_result = write_private_file(&path, SOURCE.as_bytes());
        if let Err(error) = write_result {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_dir(&directory);
            return Err(error.into());
        }
        Ok(Self { directory, path, mode })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Add the supported Pi extension flag and fail-safe initial permission
    /// mode to a command before spawning it.
    pub fn configure(&self, command: &mut Command, bridge: Option<&NativeToolBridge>) {
        koko_protocol::process::strip_spawn_env(command);
        command.arg("--extension").arg(&self.path);
        command.env("KOKO_PI_PERMISSION_MODE", mode_name(self.mode));
        command.env_remove("KOKO_PI_APP_TOOLS");
        command.env_remove("KOKO_PI_SYSTEM_PROMPT");
        command.env_remove("KOKO_PI_NO_BOOTSTRAP");
        command.env_remove("KOKO_PI_COORDINATOR_ONLY");
        command.env_remove("KOKO_PI_ALLOWED_MCP_SERVERS");
        command.env_remove("KOKO_PI_READ_ONLY_BUILTINS");
        command.env_remove("KOKO_PI_DENIED_TOOLS");
        if let Some(bridge) = bridge {
            if let Some(instructions) = bridge.provider_instructions() {
                command.env("KOKO_PI_SYSTEM_PROMPT", instructions);
                if bridge.coordinator_instructions.is_none() {
                    command.env("KOKO_PI_NO_BOOTSTRAP", "1");
                }
            }
            let tools: Vec<_> = bridge
                .tools()
                .filter(|tool| APP_TOOL_NAMES.contains(&tool.name.as_str()))
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.input_schema,
                    })
                })
                .collect();
            command.env("KOKO_PI_APP_TOOLS", serde_json::to_string(&tools).unwrap_or_else(|_| "[]".into()));
            if bridge.restrictions.require_enforcement {
                command.env("KOKO_PI_COORDINATOR_ONLY", "1");
                command.env(
                    "KOKO_PI_ALLOWED_MCP_SERVERS",
                    serde_json::to_string(&bridge.restrictions.allowed_mcp_servers.keys().collect::<Vec<_>>())
                        .unwrap_or_else(|_| "[]".into()),
                );
                if bridge.restrictions.allow_read_only_builtins {
                    command.env("KOKO_PI_READ_ONLY_BUILTINS", "1");
                }
            }
            if !bridge.restrictions.denied_tools.is_empty() {
                command
                    .env("KOKO_PI_DENIED_TOOLS", serde_json::to_string(&bridge.restrictions.denied_tools).unwrap_or_else(|_| "[]".into()));
            }
        }
    }

    /// Require Pi to advertise our versioned sentinel before any prompt is
    /// sent. This is deliberately strict so an extension load error cannot
    /// silently widen permissions.
    pub fn verify(&self, command_response: &Value) -> Result<()> {
        let commands = command_response
            .get("commands")
            .and_then(Value::as_array)
            .ok_or_else(|| DriverError::Protocol("Pi extension handshake returned no command catalog".into()))?;
        let expected_description = format!("Koko extension protocol {PROTOCOL_VERSION}");
        let loaded = commands.iter().any(|command| {
            command.get("name").and_then(Value::as_str) == Some(COMMAND_SENTINEL)
                && command.get("source").and_then(Value::as_str) == Some("extension")
                && command.get("description").and_then(Value::as_str) == Some(expected_description.as_str())
        });
        if loaded {
            Ok(())
        } else {
            Err(DriverError::Protocol("Pi did not load Koko's permission extension; fix the extension error and send again".into()))
        }
    }

    /// OMP's RPC v2 advertises extension tools in `get_state.dumpTools` and
    /// does not implement Pi's `get_commands` request. Seeing every configured
    /// bridge tool proves that the private extension loaded before prompting.
    pub fn verify_omp_tools(&self, state: &Value, expected: &HashSet<String>) -> Result<()> {
        let advertised = state
            .get("dumpTools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect::<HashSet<_>>();
        if !expected.is_empty() && expected.iter().all(|name| advertised.contains(name.as_str())) {
            Ok(())
        } else {
            Err(DriverError::Protocol("OMP did not load Koko's configured tools; fix the extension error and send again".into()))
        }
    }
}

impl Drop for StagedExtension {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        let _ = fs::remove_dir(&self.directory);
    }
}

/// A one-session OMP settings overlay (`--config <file>`), so Koko's
/// auto-compact threshold and small-window keep-recent amount apply without
/// writing the user's `config.yml`. Removed with the session.
pub struct CompactionOverlay {
    directory: PathBuf,
    path: PathBuf,
}

impl CompactionOverlay {
    pub fn new(threshold_tokens: Option<u64>, keep_recent_tokens: Option<u64>) -> Result<Self> {
        let directory = std::env::temp_dir().join(format!("koko-omp-config-{}-{}", std::process::id(), Uuid::new_v4().simple()));
        create_private_directory(&directory)?;
        let path = directory.join("koko-compaction.yml");
        if let Err(error) = write_private_file(&path, overlay_yaml(threshold_tokens, keep_recent_tokens).as_bytes()) {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_dir(&directory);
            return Err(error.into());
        }
        Ok(Self { directory, path })
    }

    pub fn configure(&self, command: &mut Command) {
        command.arg("--config").arg(&self.path);
    }
}

/// OMP's fixed compaction trigger (a positive `thresholdTokens` wins over
/// `thresholdPercent`) and, on a small window, the scaled keep-recent amount.
fn overlay_yaml(threshold_tokens: Option<u64>, keep_recent_tokens: Option<u64>) -> String {
    let mut yaml = "compaction:\n".to_string();
    if let Some(tokens) = threshold_tokens {
        yaml.push_str(&format!("  thresholdTokens: {tokens}\n"));
    }
    if let Some(tokens) = keep_recent_tokens {
        yaml.push_str(&format!("  keepRecentTokens: {tokens}\n"));
    }
    yaml
}

/// Whether the user's own OMP config already sets `compaction.keepRecentTokens`
/// (global, project, or a `PI_CONFIG_FILES` overlay). The overlay Koko passes
/// would win over all of those, so an explicit value is respected by not
/// scaling at all. A plain key scan: any mention counts, which only ever
/// leaves the user's value in charge.
pub fn explicit_keep_recent(cwd: &Path, env: &HashMap<String, String>) -> bool {
    let mut files = vec![cwd.join(".omp").join("config.yml"), cwd.join(".omp").join("settings.json")];
    let home = env.get("HOME").cloned().or_else(|| std::env::var("HOME").ok()).or_else(|| env.get("USERPROFILE").cloned());
    if let Some(home) = home {
        files.push(PathBuf::from(home).join(".omp").join("agent").join("config.yml"));
    }
    if let Some(overlays) = env.get("PI_CONFIG_FILES").cloned().or_else(|| std::env::var("PI_CONFIG_FILES").ok()) {
        files.extend(std::env::split_paths(&overlays));
    }
    files.iter().any(|file| fs::read_to_string(file).is_ok_and(|text| text.contains("keepRecentTokens")))
}

impl Drop for CompactionOverlay {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        let _ = fs::remove_dir(&self.directory);
    }
}

pub fn mode_command(mode: PermissionMode) -> Result<String> {
    Ok(format!("/{MODE_COMMAND} {}", mode_name_checked(mode)?))
}

pub fn permission_response(decision: &ApprovalDecision) -> Result<&'static str> {
    match decision {
        ApprovalDecision::AllowOnce => Ok(ALLOW_ONCE),
        ApprovalDecision::AllowAlways => Ok(ALLOW_ALWAYS),
        ApprovalDecision::Deny { .. } => Ok(DENY),
        ApprovalDecision::Submit { .. } => Err(DriverError::Protocol("expected a permission decision".into())),
    }
}

/// Reserved prefixes return `Some` even when malformed so callers can fail
/// closed instead of showing an internal bridge request as an ordinary dialog.
pub fn parse_permission_request(title: &str) -> Option<Result<PermissionRequest>> {
    parse_marker(title, PERMISSION_TITLE_PREFIX, MAX_MARKER_BYTES).map(|result| {
        let request: PermissionRequest = result?;
        if request.version != PROTOCOL_VERSION
            || !valid_bounded_string(&request.request_id, MAX_ID_LEN)
            || !valid_bounded_string(&request.tool_call_id, MAX_ID_LEN)
            || !valid_bounded_string(&request.tool_name, MAX_NAME_LEN)
            || !request.input.is_object()
        {
            return Err(DriverError::Protocol("invalid Koko Pi permission request".into()));
        }
        Ok(request)
    })
}

/// Reserved prefixes return `Some` even when malformed so callers can cancel
/// them without surfacing an internal bridge request to the user.
pub fn parse_app_tool_request(title: &str) -> Option<Result<AppToolRequest>> {
    parse_marker(title, APP_TOOL_TITLE_PREFIX, MAX_APP_MARKER_BYTES).map(|result| {
        let request: AppToolRequest = result?;
        if request.version != PROTOCOL_VERSION
            || !valid_bounded_string(&request.id, MAX_ID_LEN)
            || !valid_bounded_string(&request.name, MAX_NAME_LEN)
            || !valid_bounded_string(&request.tool_call_id, MAX_ID_LEN)
            || !request.arguments.is_object()
            || !APP_TOOL_NAMES.contains(&request.name.as_str())
            || serde_json::to_vec(&request.arguments).map_or(true, |bytes| bytes.len() > MAX_APP_ARGUMENT_BYTES)
        {
            return Err(DriverError::Protocol("invalid Koko Pi app tool request".into()));
        }
        Ok(request)
    })
}

pub fn encode_app_tool_result(success: bool, data: Option<&Value>, error: Option<&str>) -> String {
    let value = json!({
        "version": PROTOCOL_VERSION,
        "success": success,
        "data": data,
        "error": error,
    });
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string())
}

fn parse_marker<T: for<'de> Deserialize<'de>>(title: &str, prefix: &str, max_bytes: usize) -> Option<Result<T>> {
    let encoded = title.strip_prefix(prefix)?;
    Some((|| {
        if encoded.is_empty() || encoded.len() > max_bytes.div_ceil(3).saturating_mul(4) {
            return Err(DriverError::Protocol("invalid Koko Pi extension marker".into()));
        }
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| DriverError::Protocol("invalid Koko Pi extension marker encoding".into()))?;
        if bytes.len() > max_bytes {
            return Err(DriverError::Protocol("Koko Pi extension marker is too large".into()));
        }
        serde_json::from_slice(&bytes).map_err(|_| DriverError::Protocol("invalid Koko Pi extension marker payload".into()))
    })())
}

fn valid_bounded_string(value: &str, max_len: usize) -> bool {
    !value.is_empty() && value.len() <= max_len
}

fn mode_name(mode: PermissionMode) -> &'static str {
    mode_name_checked(mode).unwrap_or("supervised")
}

fn mode_name_checked(mode: PermissionMode) -> Result<&'static str> {
    match mode {
        PermissionMode::Supervised => Ok("supervised"),
        PermissionMode::AcceptEdits => Ok("accept_edits"),
        PermissionMode::FullAccess => Ok("full_access"),
        PermissionMode::Auto => {
            Err(DriverError::Unsupported("Pi does not support Auto permissions; choose Supervised, Accept edits, or Full access".into()))
        }
    }
}

#[cfg(unix)]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    fs::create_dir(path)
}

fn write_private_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_compaction_overlay_sets_omps_fixed_threshold_and_is_removed_with_the_session() {
        assert_eq!(
            super::overlay_yaml(Some(250_000), None),
            "compaction:
  thresholdTokens: 250000
"
        );
        let overlay = super::CompactionOverlay::new(Some(250_000), None).unwrap();
        let path = overlay.path.clone();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "compaction:
  thresholdTokens: 250000
"
        );
        let mut command = tokio::process::Command::new("omp");
        overlay.configure(&mut command);
        let args: Vec<_> = command.as_std().get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["--config".to_string(), path.to_string_lossy().into_owned()]);
        drop(overlay);
        assert!(!path.exists());
    }

    #[test]
    fn the_compaction_overlay_can_carry_only_a_scaled_keep_recent() {
        assert_eq!(super::overlay_yaml(None, Some(8192)), "compaction:\n  keepRecentTokens: 8192\n");
        assert_eq!(super::overlay_yaml(Some(16_384), Some(8192)), "compaction:\n  thresholdTokens: 16384\n  keepRecentTokens: 8192\n");
    }

    #[test]
    fn an_explicit_keep_recent_in_the_users_config_is_detected() {
        let root = std::env::temp_dir().join(format!("koko-omp-explicit-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(root.join(".omp")).unwrap();
        let env = std::collections::HashMap::from([("HOME".to_string(), root.display().to_string())]);
        assert!(!super::explicit_keep_recent(&root, &env));
        std::fs::write(root.join(".omp").join("config.yml"), "compaction:\n  keepRecentTokens: 9000\n").unwrap();
        assert!(super::explicit_keep_recent(&root, &env));
        std::fs::remove_dir_all(&root).unwrap();
    }

    use std::ffi::OsStr;
    use std::process::Command as StdCommand;

    use super::*;
    use crate::{NativeToolDefinition, NativeToolRestrictions};

    fn marker(prefix: &str, value: Value) -> String {
        format!("{prefix}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string()))
    }

    fn command_env<'a>(command: &'a Command, name: &str) -> Option<Option<&'a OsStr>> {
        command.as_std().get_envs().find_map(|(key, value)| (key == OsStr::new(name)).then_some(value))
    }

    #[test]
    fn staged_extension_is_private_and_removed_on_drop() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let path = staged.path().to_path_buf();
        let directory = staged.directory.clone();
        assert_eq!(fs::read_to_string(&path).unwrap(), SOURCE);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&directory).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(staged);
        assert!(!path.exists());
        assert!(!directory.exists());
    }

    #[test]
    fn handshake_requires_the_versioned_extension_command() {
        let staged = StagedExtension::new(PermissionMode::AcceptEdits).unwrap();
        staged
            .verify(&json!({
                "commands": [{
                    "name": COMMAND_SENTINEL,
                    "description": "Koko extension protocol 1",
                    "source": "extension"
                }]
            }))
            .unwrap();
        assert!(staged.verify(&json!({"commands": []})).is_err());
        assert!(
            staged
                .verify(&json!({
                    "commands": [{
                        "name": COMMAND_SENTINEL,
                        "description": "Koko extension protocol 2",
                        "source": "extension"
                    }]
                }))
                .is_err()
        );
    }

    #[test]
    fn omp_handshake_requires_every_configured_bridge_tool() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let expected = HashSet::from(["koko_thread_context".to_string(), "koko_thread_read".to_string()]);
        staged
            .verify_omp_tools(
                &json!({"dumpTools": [
                    {"name": "koko_thread_context"},
                    {"name": "koko_thread_read"}
                ]}),
                &expected,
            )
            .unwrap();
        assert!(staged.verify_omp_tools(&json!({"dumpTools": [{"name": "koko_thread_context"}]}), &expected).is_err());
    }

    #[test]
    fn configure_passes_exact_effective_tool_definitions_without_prompt_guidance() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let search_schema = json!({
            "type": "object",
            "properties": {"query": {"type": ["string", "null"]}},
            "additionalProperties": false
        });
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: Some("COORDINATOR ROLE SENTINEL".into()),
            guide: None,
            tools: vec![
                NativeToolDefinition {
                    name: "koko_threads_search".into(),
                    description: "Find persisted threads.".into(),
                    input_schema: search_schema.clone(),
                },
                NativeToolDefinition {
                    name: "koko_thread_read".into(),
                    description: "Read a thread.".into(),
                    input_schema: json!({"type": "object"}),
                },
                NativeToolDefinition {
                    name: "unsupported_daemon_tool".into(),
                    description: "Must not reach Pi.".into(),
                    input_schema: json!({"type": "object"}),
                },
            ],
            restrictions: NativeToolRestrictions {
                allowed_tools: vec!["koko_threads_search".into(), "unsupported_daemon_tool".into()],
                denied_tools: vec!["bash".into()],
                require_enforcement: true,
                allow_read_only_builtins: false,
                allowed_mcp_servers: Default::default(),
            },
        };
        let mut bridge = bridge;
        bridge.restrictions.allowed_mcp_servers.insert("memory".into(), json!({}));
        let mut command = Command::new("pi");
        staged.configure(&mut command, Some(&bridge));
        assert_eq!(command_env(&command, "KOKO_PI_ALLOWED_MCP_SERVERS").unwrap().unwrap(), r#"["memory"]"#);

        let encoded = command_env(&command, "KOKO_PI_APP_TOOLS").unwrap().unwrap().to_str().unwrap();
        let tools: Value = serde_json::from_str(encoded).unwrap();
        assert_eq!(
            tools,
            json!([{
                "name": "koko_threads_search",
                "description": "Find persisted threads.",
                "parameters": search_schema,
            }])
        );
        assert_eq!(command_env(&command, "KOKO_PI_SYSTEM_PROMPT").unwrap().unwrap(), "COORDINATOR ROLE SENTINEL");
        assert_eq!(command_env(&command, "KOKO_PI_COORDINATOR_ONLY").unwrap().unwrap(), "1");
        assert_eq!(command_env(&command, "KOKO_PI_DENIED_TOOLS").unwrap().unwrap(), r#"["bash"]"#);
    }

    #[test]
    fn a_lead_may_keep_read_only_builtins_only_while_enforced() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        for (enforced, read_only, expected) in [(true, true, Some("1")), (true, false, None), (false, true, None)] {
            let bridge = NativeToolBridge {
                stdio_command: None,
                server_name: "koko".into(),
                endpoint: None,
                authorization: None,
                coordinator_instructions: Some("LEAD".into()),
                guide: None,
                tools: vec![],
                restrictions: NativeToolRestrictions {
                    allowed_tools: vec![],
                    denied_tools: vec![],
                    require_enforcement: enforced,
                    allow_read_only_builtins: read_only,
                    allowed_mcp_servers: Default::default(),
                },
            };
            let mut command = Command::new("pi");
            command.env("KOKO_PI_READ_ONLY_BUILTINS", "stale");
            staged.configure(&mut command, Some(&bridge));
            let value = command_env(&command, "KOKO_PI_READ_ONLY_BUILTINS").unwrap().map(|value| value.to_str().unwrap().to_owned());
            assert_eq!(value.as_deref(), expected, "enforced={enforced} read_only={read_only}");
        }
    }

    #[test]
    fn html_tools_are_forwarded_and_their_requests_are_accepted() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let names = ["koko_html_preview", "koko_html_publish"];
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: None,
            tools: names
                .iter()
                .map(|name| NativeToolDefinition {
                    name: (*name).into(),
                    description: format!("HTML tool {name}"),
                    input_schema: json!({"type": "object", "properties": {"html": {"type": "string"}}, "required": ["html"]}),
                })
                .collect(),
            restrictions: NativeToolRestrictions::default(),
        };
        let mut command = Command::new("pi");
        staged.configure(&mut command, Some(&bridge));
        let encoded = command_env(&command, "KOKO_PI_APP_TOOLS").unwrap().unwrap().to_str().unwrap();
        let tools: Vec<Value> = serde_json::from_str(encoded).unwrap();
        assert_eq!(tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect::<Vec<_>>(), names);
        for (tool, definition) in tools.iter().zip(&bridge.tools) {
            assert_eq!(tool["parameters"], definition.input_schema);
            let request = marker(
                APP_TOOL_TITLE_PREFIX,
                json!({"version": 1, "id": "html-request", "name": definition.name,
                    "arguments": {"html": "<button>Chart</button>"}, "toolCallId": "html-call"}),
            );
            let parsed = parse_app_tool_request(&request).unwrap().unwrap();
            assert_eq!(parsed.name, definition.name);
            assert_eq!(parsed.arguments["html"], "<button>Chart</button>");
        }
        let expected = names.map(str::to_owned).into_iter().collect();
        staged.verify_omp_tools(&json!({"dumpTools": [{"name": names[0]}, {"name": names[1]}]}), &expected).unwrap();
        assert!(staged.verify_omp_tools(&json!({"dumpTools": [{"name": names[0]}]}), &expected).is_err());
    }

    #[test]
    fn configure_delivers_the_guide_before_a_coordinator_role() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let mut bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: Some("KOKO GUIDE SENTINEL".into()),
            tools: vec![],
            restrictions: NativeToolRestrictions::default(),
        };
        let mut ordinary = Command::new("pi");
        staged.configure(&mut ordinary, Some(&bridge));
        assert_eq!(command_env(&ordinary, "KOKO_PI_SYSTEM_PROMPT").unwrap().unwrap(), "KOKO GUIDE SENTINEL");
        assert_eq!(command_env(&ordinary, "KOKO_PI_NO_BOOTSTRAP").unwrap().unwrap(), "1");

        bridge.coordinator_instructions = Some("COORDINATOR ROLE SENTINEL".into());
        let mut coordinator = Command::new("pi");
        staged.configure(&mut coordinator, Some(&bridge));
        assert_eq!(command_env(&coordinator, "KOKO_PI_SYSTEM_PROMPT").unwrap().unwrap(), "KOKO GUIDE SENTINEL\nCOORDINATOR ROLE SENTINEL");
        assert_eq!(command_env(&coordinator, "KOKO_PI_NO_BOOTSTRAP"), Some(None));
    }

    #[test]
    fn configure_clears_bridge_environment_when_disabled() {
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let mut command = Command::new("pi");
        staged.configure(&mut command, None);
        for name in
            ["KOKO_PI_APP_TOOLS", "KOKO_PI_SYSTEM_PROMPT", "KOKO_PI_NO_BOOTSTRAP", "KOKO_PI_COORDINATOR_ONLY", "KOKO_PI_DENIED_TOOLS"]
        {
            assert_eq!(command_env(&command, name), Some(None));
        }
    }

    #[test]
    fn parses_structured_permission_and_app_tool_markers() {
        let permission = marker(
            PERMISSION_TITLE_PREFIX,
            json!({
                "version": 1,
                "requestId": "permission-1",
                "toolCallId": "call-1",
                "toolName": "bash",
                "input": {"command": "cargo test"}
            }),
        );
        let parsed = parse_permission_request(&permission).unwrap().unwrap();
        assert_eq!(parsed.tool_name, "bash");
        assert_eq!(parsed.input["command"], "cargo test");

        let app = marker(
            APP_TOOL_TITLE_PREFIX,
            json!({
                "version": 1,
                "id": "request-1",
                "name": "koko_read_file",
                "arguments": {"path": "README.md"},
                "toolCallId": "call-2"
            }),
        );
        let parsed = parse_app_tool_request(&app).unwrap().unwrap();
        assert_eq!(parsed.name, "koko_read_file");
        assert_eq!(parsed.arguments["path"], "README.md");
    }

    #[test]
    fn html_markers_accept_supported_sources_and_exact_escaped_argument_budget() {
        for name in ["koko_html_preview", "koko_html_publish"] {
            let mut boundary_arguments = if name == "koko_html_publish" {
                json!({"html": "", "title": "HTML boundary", "height": 240})
            } else {
                json!({"html": ""})
            };
            let overhead = serde_json::to_vec(&boundary_arguments).unwrap().len();
            let text_budget = MAX_APP_ARGUMENT_BYTES - overhead;
            let escaped_html = format!("{}{}", "\"".repeat(text_budget / 2), "x".repeat(text_budget % 2));
            boundary_arguments["html"] = json!(escaped_html);
            assert_eq!(serde_json::to_vec(&boundary_arguments).unwrap().len(), MAX_APP_ARGUMENT_BYTES);
            assert!(escaped_html.len() <= 512_000, "The escaped source itself fits the supported HTML limit");
            let mut plain_arguments = boundary_arguments.clone();
            plain_arguments["html"] = json!("x".repeat(512_000));
            for arguments in [plain_arguments, boundary_arguments.clone()] {
                let request = marker(
                    APP_TOOL_TITLE_PREFIX,
                    json!({"version": 1, "id": "html-request", "name": name,
                        "arguments": arguments, "toolCallId": "html-call"}),
                );
                let parsed = parse_app_tool_request(&request).unwrap().unwrap();
                assert_eq!(parsed.name, name);
                assert_eq!(parsed.arguments, arguments);
            }
            boundary_arguments["html"] = json!(format!("{escaped_html}x"));
            let over_limit = marker(
                APP_TOOL_TITLE_PREFIX,
                json!({"version": 1, "id": "html-request", "name": name,
                    "arguments": boundary_arguments, "toolCallId": "html-call"}),
            );
            assert!(parse_app_tool_request(&over_limit).unwrap().is_err(), "One byte over the argument budget: {name}");
        }
        let permission = marker(
            PERMISSION_TITLE_PREFIX,
            json!({"version": 1, "requestId": "permission", "toolCallId": "call", "toolName": "write",
                "input": {"content": "x".repeat(MAX_MARKER_BYTES)}}),
        );
        assert!(parse_permission_request(&permission).unwrap().is_err(), "The permission marker keeps its smaller budget");
        let oversized_marker = format!(
            "{APP_TOOL_TITLE_PREFIX}{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(vec![b'x'; MAX_APP_MARKER_BYTES + 1])
        );
        assert!(parse_app_tool_request(&oversized_marker).unwrap().is_err(), "The enlarged app marker is still bounded");
    }

    #[test]
    fn malformed_reserved_markers_fail_closed() {
        assert!(parse_permission_request("ordinary title").is_none());
        assert!(parse_permission_request(PERMISSION_TITLE_PREFIX).unwrap().is_err());
        assert!(parse_app_tool_request(&format!("{APP_TOOL_TITLE_PREFIX}not-base64")).unwrap().is_err());
    }

    #[test]
    fn rust_and_typescript_allow_lists_match_and_daemon_owns_app_tool_deadlines() {
        let source = include_str!("extension.ts");
        let typescript_tools: HashSet<_> = source
            .split("const APP_TOOL_NAMES = new Set([")
            .nth(1)
            .unwrap()
            .split("]);")
            .next()
            .unwrap()
            .lines()
            .filter_map(|line| line.trim().strip_prefix('"').and_then(|name| name.split_once('"').map(|(name, _)| name)))
            .collect();
        assert_eq!(typescript_tools, APP_TOOL_NAMES.into_iter().collect(), "The native and extension catalogs must agree");
        assert!(source.contains("ctx.ui.input(title, \"Koko app tool bridge\", { signal })"));
    }

    #[test]
    fn maps_modes_and_decisions_without_auto() {
        assert_eq!(mode_command(PermissionMode::AcceptEdits).unwrap(), "/koko-permission-mode accept_edits");
        assert!(mode_command(PermissionMode::Auto).is_err());
        assert_eq!(permission_response(&ApprovalDecision::AllowOnce).unwrap(), ALLOW_ONCE);
        assert_eq!(permission_response(&ApprovalDecision::AllowAlways).unwrap(), ALLOW_ALWAYS);
        assert_eq!(permission_response(&ApprovalDecision::Deny { reason: None }).unwrap(), DENY);
    }

    #[test]
    fn extension_behavior_passes_the_fake_pi_harness() {
        if StdCommand::new("node").arg("--version").output().is_err() {
            return;
        }
        let staged = StagedExtension::new(PermissionMode::Supervised).unwrap();
        let module_path = staged.directory.join("extension.mjs");
        let harness_path = staged.directory.join("extension.test.mjs");
        fs::copy(staged.path(), &module_path).unwrap();
        write_private_file(&harness_path, include_bytes!("extension.test.mjs")).unwrap();
        let output = StdCommand::new("node").arg(&harness_path).arg(&module_path).output().unwrap();
        assert!(
            output.status.success(),
            "fake Pi harness failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let _ = fs::remove_file(module_path);
        let _ = fs::remove_file(harness_path);
    }
}
