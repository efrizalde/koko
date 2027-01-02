//! Codex driver: speaks `codex app-server` (JSON-RPC 2.0 without the
//! `jsonrpc` member, newline-delimited over stdio).
//!
//! One app-server process per koko thread, hosting one Codex thread. The
//! server sends requests of its own for approvals; those become permission
//! requests and are answered by id.

use koko_protocol::process::NoWindow;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use async_trait::async_trait;
use base64::Engine;
use koko_protocol::*;
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};

use crate::binary::{at_least, auto_mode_refusal, resolve, version_of};
use crate::ndjson::NdjsonChild;
use crate::{
    AgentDriver, AgentSession, DriverError, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, NativeToolBridge, ProbeContext,
    Result, SessionConfig, SpawnedSession,
};

const MIN_VERSION: (u64, u64, u64) = (0, 140, 0);
/// The first release that knows the `auto_review` approval reviewer Auto
/// sends; older ones refuse Auto instead of running another approval behavior.
const AUTO_MIN_VERSION: (u64, u64, u64) = (0, 124, 0);

#[derive(Default)]
pub struct CodexDriver;

/// How long a discovery call may take. A cold or loaded Codex can take well
/// over 3 seconds to initialize (plugins, MCP, marketplaces) and still be fine.
fn catalog_timeout(method: &str) -> std::time::Duration {
    std::time::Duration::from_secs(if method == "initialize" { 30 } else { 15 })
}

async fn catalog_call(child: &NdjsonChild, id: i64, method: &str, params: Value) -> Option<Value> {
    child.write(&json!({ "id": id, "method": method, "params": params })).await.ok()?;
    tokio::time::timeout(catalog_timeout(method), async {
        loop {
            let frame = {
                let mut lines = child.lines.lock().await;
                lines.recv().await?
            };
            if frame.get("id").and_then(Value::as_i64) == Some(id) {
                return frame.get("result").cloned();
            }
            if let (Some(request_id), Some(_)) = (frame.get("id"), frame.get("method")) {
                let _ = child
                    .write(&json!({ "id": request_id, "error": { "code": -32601, "message": "unsupported during model discovery" } }))
                    .await;
            }
        }
    })
    .await
    .ok()
    .flatten()
}

fn parse_codex_model(item: &Value) -> Option<ProviderModel> {
    if item.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    let id = item.get("model").or_else(|| item.get("id")).and_then(Value::as_str)?.to_string();
    let display_name = item.get("displayName").and_then(Value::as_str).unwrap_or(&id).to_string();
    let efforts = item
        .get("supportedReasoningEfforts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|option| option.get("reasoningEffort").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    Some(ProviderModel {
        id,
        display_name,
        resolved_id: None,
        description: item.get("description").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_string),
        provider: None,
        efforts,
        efforts_reported: item.get("supportedReasoningEfforts").and_then(Value::as_array).is_some(),
        default_effort: item.get("defaultReasoningEffort").and_then(Value::as_str).map(str::to_string),
        is_default: item.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
        parameters: Vec::new(),
        variants: Vec::new(),
        image_input: crate::models::image_input_from(item),
        audio_input: crate::models::audio_input_from(item),
    })
}

fn ensure_requested_codex_model(requested: Option<&str>, effective: Option<&str>) -> Result<()> {
    if let (Some(requested), Some(effective)) = (requested, effective)
        && requested != effective
    {
        return Err(DriverError::Unsupported(format!(
            "Codex resolved requested model '{requested}' to '{effective}'. Choose an exact model ID from the provider catalog or omit the model to use the default."
        )));
    }
    Ok(())
}

async fn codex_catalog(bin: &std::path::Path, context: &ProbeContext) -> (Vec<ProviderModel>, Option<ManagedSandbox>) {
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.arg("app-server");
    if let Some(cwd) = context.cwd.as_deref() {
        cmd.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut cmd, &context.env);
    let child = match NdjsonChild::spawn(cmd) {
        Ok(child) => child,
        Err(_) => return (Vec::new(), None),
    };
    let initialized = catalog_call(
        &child,
        1,
        "initialize",
        json!({
            "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true }
        }),
    )
    .await
    .is_some();
    if !initialized {
        stop_after_startup_work(child);
        return (Vec::new(), None);
    }
    if child.write(&json!({ "method": "initialized" })).await.is_err() {
        stop_after_startup_work(child);
        return (Vec::new(), None);
    }

    let mut models = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..10i64 {
        let Some(result) =
            catalog_call(&child, page + 2, "model/list", json!({ "limit": 100, "cursor": cursor, "includeHidden": false })).await
        else {
            break;
        };
        if let Some(items) = result.get("data").and_then(Value::as_array) {
            models.extend(items.iter().filter_map(parse_codex_model));
        }
        cursor = result.get("nextCursor").and_then(Value::as_str).map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    // Managed requirements ride the same discovery session: a failed or
    // unreadable read leaves the offered modes exactly as they were.
    let managed = catalog_call(&child, 100, "configRequirements/read", json!({})).await.as_ref().and_then(managed_sandbox);
    stop_after_startup_work(child);
    (models, managed)
}

/// Sandbox modes an organization's managed requirements allow, converted to
/// the permission modes Koko offers. `workspace_write` says whether the
/// workspace sandbox itself is allowed; without it Supervised runs read-only.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ManagedSandbox {
    modes: Vec<PermissionMode>,
    workspace_write: bool,
}

/// Parse a `configRequirements/read` result defensively: no requirements, an
/// unknown shape, or no recognized sandbox mode all read as no restriction,
/// so a harness version that changes the shape cannot lock modes away.
fn managed_sandbox(result: &Value) -> Option<ManagedSandbox> {
    let requirements = result.get("requirements").unwrap_or(result);
    let allowed = requirements.get("allowedSandboxModes").or_else(|| requirements.get("allowed_sandbox_modes"))?.as_array()?;
    let names: Vec<String> =
        allowed.iter().filter_map(Value::as_str).map(|name| name.trim().to_ascii_lowercase().replace('_', "-")).collect();
    let has = |name: &str| names.iter().any(|candidate| candidate == name);
    let mut modes = Vec::new();
    if has("read-only") {
        modes.push(PermissionMode::Supervised);
    }
    if has("workspace-write") {
        modes.extend([PermissionMode::AcceptEdits, PermissionMode::Auto]);
    }
    if has("danger-full-access") || has("full-access") {
        modes.push(PermissionMode::FullAccess);
    }
    if modes.is_empty() {
        return None;
    }
    Some(ManagedSandbox { modes, workspace_write: has("workspace-write") })
}

/// `requested` limited to the managed modes: the strongest allowed mode at or
/// below it, or the weakest allowed above it when none is below (a thread set
/// to Supervised under workspace-write-only requirements runs Approve edits,
/// never a stronger mode than the nearest allowed one).
fn clamp_mode(requested: PermissionMode, managed: &ManagedSandbox) -> PermissionMode {
    if managed.modes.contains(&requested) {
        return requested;
    }
    let rank = |mode: PermissionMode| PermissionMode::ALL.iter().position(|candidate| *candidate == mode).unwrap_or(0);
    managed
        .modes
        .iter()
        .copied()
        .filter(|mode| rank(*mode) < rank(requested))
        .max_by_key(|mode| rank(*mode))
        .or_else(|| managed.modes.iter().copied().min_by_key(|mode| rank(*mode)))
        .unwrap_or(requested)
}

/// Codex's own background compaction (Labs, "Compact in the background"). Codex
/// compacts beside the turn and swaps the result in at a step boundary, keeping
/// everything after its cut, and drops a result the thread has moved past. It
/// starts at `model_async_compact_threshold_percent` of the window (65% unless the
/// user's config.toml says otherwise) and works only with a provider that speaks
/// remote compaction v2: built in for OpenAI and Azure; any other provider, such
/// as a proxy, needs `capabilities.remote_compaction = "v2"` in its
/// `[model_providers.<id>]` table. The feature is still marked under development,
/// so Codex would warn about it on every thread without the second key.
const BACKGROUND_COMPACTION_OVERRIDES: [&str; 2] = ["features.async_compaction=true", "suppress_unstable_features_warning=true"];

/// `-c` overrides for this process only, ahead of the user's `config.toml`:
/// Koko's auto-compact threshold is Codex's `model_auto_compact_token_limit`,
/// and "Compact in the background" turns on Codex's async compaction.
fn config_overrides(compaction: &crate::CompactionLaunch) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(tokens) = compaction.auto_compact_tokens {
        args.extend(["-c".to_string(), format!("model_auto_compact_token_limit={tokens}")]);
    }
    if compaction.background {
        for key in BACKGROUND_COMPACTION_OVERRIDES {
            args.extend(["-c".to_string(), key.to_string()]);
        }
    }
    args
}

/// Features a title or summary must not start: they would act on its prompt.
/// The tool surface is named explicitly (#297): image reading, goals and
/// user-input are off by name, not by whatever the CLI defaults to today, so
/// config drift cannot silently re-offer them to a helper call. Verified on
/// codex-cli 0.164.0-alpha.9, where `goals` and `view_image` default on and
/// these overrides flip them off in `codex features list`.
const ONE_SHOT_FEATURES_OFF: [&str; 8] = [
    "features.apps=false",
    "features.connectors=false",
    "features.plugins=false",
    "features.hooks=false",
    "features.codex_hooks=false",
    "features.goals=false",
    "features.view_image=false",
    "features.default_mode_request_user_input=false",
];

/// Config keys a one-shot passes with `-c`. A CLI that starts validating keys
/// may refuse one it no longer knows; the refused key is dropped, the request
/// retried, and the refusal remembered for that CLI version (#297), so a key
/// only older or only newer CLIs read never breaks the helper call.
const ONE_SHOT_CONFIG_KEYS: [&str; 9] = [
    "features.apps",
    "features.connectors",
    "features.plugins",
    "features.hooks",
    "features.codex_hooks",
    "features.goals",
    "features.view_image",
    "features.default_mode_request_user_input",
    "model_reasoning_effort",
];

/// Keys each CLI version has refused, remembered for the daemon's lifetime
/// so later one-shots do not pay the failed attempt again. Keyed by binary
/// and version (#297): an upgrade that reads the key again is offered it
/// again, and a downgrade back to a refusing version still skips it. A
/// binary whose version cannot be read keys under `None`.
type RefusedKeys = std::collections::HashSet<(PathBuf, Option<String>, String)>;

fn refused_one_shot_keys() -> &'static std::sync::Mutex<RefusedKeys> {
    static REFUSED: std::sync::OnceLock<std::sync::Mutex<RefusedKeys>> = std::sync::OnceLock::new();
    REFUSED.get_or_init(Default::default)
}

fn refused_keys_for(bin: &std::path::Path, version: Option<&str>) -> std::collections::HashSet<String> {
    refused_one_shot_keys()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .filter(|(path, refused_version, _)| path == bin && refused_version.as_deref() == version)
        .map(|(_, _, key)| key.clone())
        .collect()
}

fn remember_refused_key(bin: &std::path::Path, version: Option<&str>, key: &str) {
    refused_one_shot_keys().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert((
        bin.to_path_buf(),
        version.map(str::to_string),
        key.to_string(),
    ));
}

/// The CLI version a one-shot runs, cached per binary identity (path,
/// modification time and length) for ten minutes, like the Claude driver's
/// version cache: an in-place upgrade changes the identity and re-probes.
async fn one_shot_cli_version(bin: &std::path::Path) -> Option<String> {
    type Cache = std::collections::HashMap<PathBuf, (Option<std::time::SystemTime>, u64, std::time::Instant, String)>;
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Cache>> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let metadata = std::fs::metadata(bin).ok();
    let (modified, len) = (metadata.as_ref().and_then(|m| m.modified().ok()), metadata.as_ref().map_or(0, |m| m.len()));
    if let Some(version) = cache.lock().ok().and_then(|cache| {
        cache
            .get(bin)
            .filter(|(known_modified, known_len, checked, _)| {
                *known_modified == modified && *known_len == len && checked.elapsed() < std::time::Duration::from_secs(600)
            })
            .map(|(_, _, _, version)| version.clone())
    }) {
        return Some(version);
    }
    let version = version_of(bin, &["--version"]).await;
    if let Ok(mut cache) = cache.lock() {
        // A failed probe is not cached, so fixing the launcher is picked
        // up on the next ask instead of after the TTL.
        match &version {
            Some(found) => {
                cache.insert(bin.to_path_buf(), (modified, len, std::time::Instant::now(), found.clone()));
            }
            None => {
                cache.remove(bin);
            }
        }
    }
    version
}

/// The config key a failed one-shot's stderr says the CLI refused, if any.
fn refused_config_key(stderr: &str) -> Option<&'static str> {
    let lower = stderr.to_ascii_lowercase();
    if !(lower.contains("unknown") || lower.contains("unrecognized") || lower.contains("unexpected")) {
        return None;
    }
    ONE_SHOT_CONFIG_KEYS.iter().copied().find(|key| lower.contains(key))
}

/// Arguments for a one-shot `codex exec` (a title or summary). Nothing is saved
/// to the user's session list (`--ephemeral`), none of their MCP servers,
/// apps, plugins or hooks run, and the prompt is read from stdin (`-`). The
/// effort is the lightest accepted tier (`low`, then `medium` when `low` is
/// refused, never an undeclared minimal tier and never the thread model's
/// full effort inherited from the user's config).
fn one_shot_args(
    last_message: &std::path::Path,
    model: Option<&str>,
    mcp_servers: &[String],
    effort: Option<&str>,
    refused: &std::collections::HashSet<String>,
) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    // `mcp_servers={}` merges with config.toml instead of replacing it, so each
    // enabled server is turned off by name. A JSON string is a TOML key too.
    if !mcp_servers.is_empty() {
        let table = mcp_servers
            .iter()
            .map(|name| format!("{}={{enabled=false}}", serde_json::to_string(name).unwrap_or_default()))
            .collect::<Vec<_>>()
            .join(",");
        args.extend(["-c".into(), format!("mcp_servers={{{table}}}").into()]);
    }
    for feature in ONE_SHOT_FEATURES_OFF {
        if !refused.contains(feature.split('=').next().unwrap_or(feature)) {
            args.extend(["-c".into(), feature.into()]);
        }
    }
    if let Some(effort) = effort.filter(|_| !refused.contains("model_reasoning_effort")) {
        args.extend(["-c".into(), format!("model_reasoning_effort=\"{effort}\"").into()]);
    }
    args.extend(["exec", "--ephemeral", "-s", "read-only", "--skip-git-repo-check", "--output-last-message"].map(Into::into));
    args.push(last_message.into());
    if let Some(model) = model {
        args.extend(["--model".into(), model.into()]);
    }
    args.push("-".into());
    args
}

/// The MCP servers the user's config enables here, to turn off for a one-shot.
/// Empty when `codex mcp list` fails: the one-shot then keeps them.
async fn enabled_mcp_servers(
    bin: &std::path::Path,
    cwd: &std::path::Path,
    env: &std::collections::BTreeMap<String, String>,
    refused: &std::collections::HashSet<String>,
) -> Vec<String> {
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd);
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    // A key this CLI version already refused would fail the listing too,
    // and a failed listing keeps the user's MCP servers in the one-shot.
    for feature in &ONE_SHOT_FEATURES_OFF[..3] {
        if !refused.contains(feature.split('=').next().unwrap_or(feature)) {
            cmd.args(["-c", feature]);
        }
    }
    cmd.args(["mcp", "list", "--json"]);
    let output = match tokio::time::timeout(std::time::Duration::from_secs(10), crate::process_tree::output(&mut cmd)).await {
        Ok(Ok(output)) if output.status.success() => output,
        _ => {
            tracing::warn!("codex mcp list failed; this one-shot keeps the user's MCP servers");
            return Vec::new();
        }
    };
    serde_json::from_slice::<Vec<Value>>(&output.stdout)
        .unwrap_or_default()
        .iter()
        .filter(|server| server.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .filter_map(|server| server.get("name").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Stop a discovery app-server without cutting off its startup work. Codex
/// runs git (ssh for ssh remotes) to refresh plugin marketplaces at launch and
/// does not wait for it; stopping the process group mid-fetch kills ssh in the
/// middle of an SSH-agent request. Input closes now, so Codex itself exits;
/// the group is stopped once only Codex is left in it, or after a minute.
fn stop_after_startup_work(child: NdjsonChild) {
    tokio::spawn(stop_when_startup_work_ends(child, STARTUP_WORK_LIMIT, process_group_busy));
}

/// The longest a probe's startup work may run before its group is stopped.
const STARTUP_WORK_LIMIT: std::time::Duration = std::time::Duration::from_secs(60);

/// Close `child`'s input, wait while `busy` says its group has other members
/// (up to `limit`), then stop the whole group. Returns the stopped child.
async fn stop_when_startup_work_ends<Busy, Fut>(child: NdjsonChild, limit: std::time::Duration, busy: Busy) -> NdjsonChild
where
    Busy: Fn(u32) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let _ = child.close_stdin().await;
    if let Some(pid) = child.pid() {
        let deadline = tokio::time::Instant::now() + limit;
        while tokio::time::Instant::now() < deadline && busy(pid).await {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    }
    // Ends input, then signals the group (the job object on Windows), and
    // forces it after the grace.
    child.kill().await;
    child
}

/// Whether the process group led by `pid` has members besides its leader.
#[cfg(unix)]
async fn process_group_busy(pid: u32) -> bool {
    let mut pgrep = tokio::process::Command::new("pgrep");
    pgrep.args(["-g", &pid.to_string()]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    match tokio::time::timeout(std::time::Duration::from_secs(5), pgrep.output()).await {
        Ok(Ok(output)) => {
            String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| line.trim().parse::<u32>().ok()).any(|member| member != pid)
        }
        // No pgrep: stop now, as before.
        _ => false,
    }
}

/// Windows stops the job object's processes together; there is no group to watch.
#[cfg(not(unix))]
async fn process_group_busy(_pid: u32) -> bool {
    false
}

/// Read the account's current rate limits straight from the Codex app-server,
/// without starting a thread. Lets the Usage page show live plan limits on
/// demand instead of the last value a running turn happened to report.
pub async fn read_account_limits(
    cwd: &std::path::Path,
    binary: Option<&PathBuf>,
    env: &std::collections::BTreeMap<String, String>,
) -> Option<Vec<koko_protocol::UsageLimit>> {
    let bin = resolve(ProviderKind::Codex, binary).ok()?;
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd);
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    if cfg!(windows) {
        // Plugin marketplace discovery can start Git and SSH during app-server startup.
        for feature in &ONE_SHOT_FEATURES_OFF[..3] {
            cmd.args(["-c", feature]);
        }
    }
    cmd.arg("app-server");
    let child = NdjsonChild::spawn(cmd).ok()?;
    let initialized = catalog_call(
        &child,
        1,
        "initialize",
        json!({
            "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true }
        }),
    )
    .await
    .is_some();
    if !initialized || child.write(&json!({ "method": "initialized" })).await.is_err() {
        stop_after_startup_work(child);
        return None;
    }
    let result = catalog_call(&child, 2, "account/rateLimits/read", json!({})).await;
    stop_after_startup_work(child);
    account_limits(&result?)
}

/// [`read_account_limits`] plus the account's banked reset credits, when
/// the rate-limit snapshot reports them.
pub async fn read_account_limits_with_credits(
    cwd: &std::path::Path,
    binary: Option<&PathBuf>,
    env: &std::collections::BTreeMap<String, String>,
) -> Option<(Vec<koko_protocol::UsageLimit>, Option<koko_protocol::methods::ResetCredits>)> {
    let bin = resolve(ProviderKind::Codex, binary).ok()?;
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd);
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    if cfg!(windows) {
        for feature in &ONE_SHOT_FEATURES_OFF[..3] {
            cmd.args(["-c", feature]);
        }
    }
    cmd.arg("app-server");
    let child = NdjsonChild::spawn(cmd).ok()?;
    let initialized = catalog_call(
        &child,
        1,
        "initialize",
        json!({
            "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true }
        }),
    )
    .await
    .is_some();
    if !initialized || child.write(&json!({ "method": "initialized" })).await.is_err() {
        stop_after_startup_work(child);
        return None;
    }
    let result = catalog_call(&child, 2, "account/rateLimits/read", json!({})).await;
    stop_after_startup_work(child);
    let result = result?;
    let snapshot = result.pointer("/rateLimitsByLimitId/codex").unwrap_or(&result["rateLimits"]);
    Some((account_limits(&result)?, parse_reset_credits(snapshot)))
}

/// Banked reset credits in a rate-limit snapshot. The snapshot's `credits`
/// object reports a balance; a balance with credits held back reads as
/// that many banked resets. Redemption is not offered: no verified
/// app-server method spends one, so `redeemable` stays false and the
/// credits only show.
fn parse_reset_credits(snapshot: &Value) -> Option<koko_protocol::methods::ResetCredits> {
    let credits = snapshot.get("credits")?;
    if credits.get("hasCredits").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if credits.get("unlimited").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let balance = credits.get("balance")?;
    let available = balance
        .as_u64()
        .or_else(|| balance.as_f64().filter(|value| value.is_finite() && *value >= 0.0).map(|value| value as u64))
        .or_else(|| {
            balance.as_str().and_then(|text| text.trim().parse::<f64>().ok()).filter(|value| *value >= 0.0).map(|value| value as u64)
        })?;
    Some(koko_protocol::methods::ResetCredits { available: available.min(u32::MAX as u64) as u32, redeemable: false })
}

/// Have Codex renew its own login ahead of expiry: `account/read { refreshToken: true }` runs Codex's
/// normal refresh-token flow and saves the new tokens to its `auth.json`. Koko never redeems the
/// refresh token itself. Used by a machine that shares its Codex sign-in, so a borrowed token never
/// runs out while nobody uses Codex there.
pub async fn refresh_account_login(
    cwd: &std::path::Path,
    binary: Option<&PathBuf>,
    env: &std::collections::BTreeMap<String, String>,
) -> std::result::Result<(), String> {
    let bin = resolve(ProviderKind::Codex, binary).map_err(|error| error.to_string())?;
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd).arg("app-server");
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    let child = NdjsonChild::spawn(cmd).map_err(|error| format!("Codex could not start to renew its login: {error}"))?;
    let initialized = catalog_call(
        &child,
        1,
        "initialize",
        json!({
            "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true }
        }),
    )
    .await
    .is_some();
    if !initialized || child.write(&json!({ "method": "initialized" })).await.is_err() {
        stop_after_startup_work(child);
        return Err("Codex did not start to renew its login.".into());
    }
    let result = catalog_call(&child, 2, "account/read", json!({ "refreshToken": true })).await;
    // Input closes first, so Codex finishes saving what it refreshed before it exits.
    stop_after_startup_work(child);
    result.map(|_| ()).ok_or_else(|| "Codex could not renew its login. Use Codex on this machine once, or sign in again.".into())
}

/// Ask Codex's own app-server for its effective skill catalog. This preserves
/// plugin namespaces, disabled state, and repo/system precedence that cannot be
/// reconstructed reliably from a blind filesystem walk.
pub async fn discover_skills(
    cwd: &std::path::Path,
    binary: Option<&PathBuf>,
    env: &std::collections::BTreeMap<String, String>,
    include_mentions: bool,
) -> Option<Vec<SkillInfo>> {
    let bin = resolve(ProviderKind::Codex, binary).ok()?;
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd).arg("app-server");
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    let child = NdjsonChild::spawn(cmd).ok()?;
    let initialized = catalog_call(
        &child,
        1,
        "initialize",
        json!({
            "clientInfo": { "name": "koko", "title": "Koko", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": false }
        }),
    )
    .await
    .is_some();
    if !initialized || child.write(&json!({ "method": "initialized" })).await.is_err() {
        stop_after_startup_work(child);
        return None;
    }

    let cwd_text = cwd.to_string_lossy().to_string();
    let result = catalog_call(&child, 2, "skills/list", json!({ "cwds": [&cwd_text] })).await;
    // Plugin-provided skills are already in skills/list. These extra calls are only for @ mentions,
    // and app/list can wait on the network even when every matching skill is on disk.
    let mut mentions = Vec::new();
    if include_mentions && result.is_some() {
        if let Some(plugins) = catalog_call(&child, 3, "plugin/installed", json!({})).await {
            mentions.extend(installed_plugins(&plugins));
        }
        let mut cursor = Value::Null;
        for page in 0..10 {
            let Some(value) = catalog_call(&child, 4 + page, "app/list", json!({ "cursor": cursor, "limit": 100 })).await else { break };
            mentions.extend(connected_apps(&value));
            cursor = value.get("nextCursor").cloned().unwrap_or(Value::Null);
            if cursor.is_null() {
                break;
            }
        }
    }
    stop_after_startup_work(child);
    let result = result?;
    let entries = result.get("data")?.as_array()?;
    let entry =
        entries.iter().find(|entry| entry.get("cwd").and_then(Value::as_str) == Some(cwd_text.as_str())).or_else(|| entries.first())?;
    let mut skills: Vec<SkillInfo> = entry
        .get("skills")?
        .as_array()?
        .iter()
        .filter_map(|skill| {
            let name = skill.get("name")?.as_str()?.trim();
            let path = skill.get("path")?.as_str()?.trim();
            if name.is_empty() || path.is_empty() {
                return None;
            }
            let interface = skill.get("interface");
            let display_name = interface
                .and_then(|value| value.get("displayName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let description = skill
                .get("shortDescription")
                .and_then(Value::as_str)
                .or_else(|| interface.and_then(|value| value.get("shortDescription")).and_then(Value::as_str))
                .or_else(|| skill.get("description").and_then(Value::as_str))
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let scope = match skill.get("scope").and_then(Value::as_str) {
                Some("repo") => SkillScope::Repo,
                Some("user") => SkillScope::User,
                Some("system") => SkillScope::System,
                Some("admin") => SkillScope::Admin,
                Some("project") => SkillScope::Project,
                _ => SkillScope::Other,
            };
            Some(SkillInfo {
                name: name.to_string(),
                display_name,
                description,
                path: path.to_string(),
                scope,
                enabled: skill.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                home: None,
                plugin: None,
            })
        })
        .collect();
    skills.extend(mentions);
    Some(skills)
}

fn connected_apps(result: &Value) -> Vec<SkillInfo> {
    result
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|app| {
            if app.get("isAccessible").and_then(Value::as_bool) != Some(true)
                || app.get("isEnabled").and_then(Value::as_bool) == Some(false)
            {
                return None;
            }
            let id = app.get("id")?.as_str()?;
            let name = app.get("name")?.as_str()?;
            Some(SkillInfo {
                name: name.into(),
                display_name: Some(name.into()),
                description: app.get("description").and_then(Value::as_str).map(str::to_string),
                path: format!("app://{id}"),
                scope: SkillScope::Plugin,
                enabled: true,
                home: None,
                plugin: None,
            })
        })
        .collect()
}

/// Installed plugins the composer can mention with `@name`, such as Computer
/// Use. Codex hides plugins without a display name from its own picker, so
/// they are skipped here too.
fn installed_plugins(result: &Value) -> Vec<SkillInfo> {
    let mut out = Vec::new();
    let marketplaces = result.get("marketplaces").and_then(Value::as_array).into_iter().flatten();
    for marketplace in marketplaces {
        let plugins = marketplace.get("plugins").and_then(Value::as_array).into_iter().flatten();
        for plugin in plugins {
            let Some(id) = plugin.get("id").and_then(Value::as_str).map(str::trim).filter(|id| !id.is_empty()) else { continue };
            let Some(name) = plugin.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()) else { continue };
            if plugin.get("installed").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let interface = plugin.get("interface");
            let Some(display_name) = interface
                .and_then(|value| value.get("displayName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let description = interface
                .and_then(|value| value.get("shortDescription"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            out.push(SkillInfo {
                name: name.to_string(),
                display_name: Some(display_name.to_string()),
                description,
                path: format!("plugin://{id}"),
                scope: SkillScope::Plugin,
                enabled: plugin.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                home: None,
                plugin: None,
            });
        }
    }
    out
}

impl CodexDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let mut status = ProviderStatus {
            kind: ProviderKind::Codex,
            display_name: ProviderKind::Codex.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };
        let bin = match resolve(ProviderKind::Codex, context.binary.as_ref()) {
            Ok(b) => b,
            Err(e) => {
                status.unavailable_reason = Some(format!("{e}. Install with: npm install -g @openai/codex"));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        match version_of(&bin, &["--version"]).await {
            Some(v) => {
                let ok = at_least(&v, MIN_VERSION);
                status.available = ok;
                if !ok {
                    status.unavailable_reason =
                        Some(format!("Codex {v} is older than the required {}.{}.{}", MIN_VERSION.0, MIN_VERSION.1, MIN_VERSION.2));
                }
                status.version = Some(v);
                if ok {
                    let (models, managed) = codex_catalog(&bin, context).await;
                    status.models = models;
                    if let Some(managed) = managed {
                        status.supported_permission_modes = managed.modes;
                    }
                    for model in &status.models {
                        for effort in &model.efforts {
                            if !status.supported_efforts.contains(effort) {
                                status.supported_efforts.push(effort.clone());
                            }
                        }
                    }
                }
            }
            None => status.unavailable_reason = Some("could not run `codex --version`".into()),
        }
        status
    }
}

#[async_trait]
impl AgentDriver for CodexDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Codex
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_inner(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_inner(context).await
    }

    async fn one_shot(
        &self,
        cwd: &std::path::Path,
        prompt: &str,
        binary: Option<&PathBuf>,
        env: &std::collections::BTreeMap<String, String>,
    ) -> Result<String> {
        self.one_shot_model(cwd, prompt, binary, env, None).await
    }

    async fn one_shot_model(
        &self,
        cwd: &std::path::Path,
        prompt: &str,
        binary: Option<&PathBuf>,
        env: &std::collections::BTreeMap<String, String>,
        requested: Option<&str>,
    ) -> Result<String> {
        let bin = resolve(ProviderKind::Codex, binary)?;
        let dir = tempfile_dir()?;
        let last = dir.join("last.txt");
        let version = one_shot_cli_version(&bin).await;
        let mut refused = refused_keys_for(&bin, version.as_deref());
        let mcp_servers = enabled_mcp_servers(&bin, cwd, env, &refused).await;
        let mut effort = Some("low");
        let result = loop {
            let mut command = crate::binary::command(&bin).no_window();
            command.current_dir(cwd).args(one_shot_args(&last, requested, &mcp_servers, effort, &refused));
            koko_protocol::process::apply_spawn_env(&mut command, env);
            let out = tokio::time::timeout(
                std::time::Duration::from_secs(90),
                crate::process_tree::output_with_input(&mut command, prompt.as_bytes()),
            )
            .await;
            let out = match out {
                Err(_) => break Err(DriverError::Protocol("codex one-shot timed out".into())),
                Ok(Err(e)) => break Err(DriverError::Io(e)),
                Ok(Ok(out)) => out,
            };
            if out.status.success() {
                let text = tokio::fs::read_to_string(&last).await;
                break Ok(text.unwrap_or_else(|_| String::from_utf8_lossy(&out.stdout).to_string()).trim().to_string());
            }
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            // A CLI that validates config keys, or rejects the lightest effort
            // tier: step down once (`low` to `medium`), then drop the refused
            // key, remember it for this CLI version, and retry the request.
            if effort == Some("low") && stderr.to_ascii_lowercase().contains("model_reasoning_effort") {
                tracing::warn!("codex one-shot refused low effort; retrying at medium");
                effort = Some("medium");
                continue;
            }
            match refused_config_key(&stderr).filter(|key| !refused.contains(*key)) {
                Some(key) => {
                    tracing::warn!(key, "codex one-shot config key refused; dropping it and retrying");
                    refused.insert(key.to_string());
                    remember_refused_key(&bin, version.as_deref(), key);
                }
                None => {
                    let tail: String = stderr.chars().rev().take(500).collect::<String>().chars().rev().collect();
                    break Err(DriverError::Protocol(format!("codex exited with {}: {tail}", out.status)));
                }
            }
        };
        let _ = tokio::fs::remove_dir_all(&dir).await;
        result
    }

    async fn list_sessions(
        &self,
        context: &crate::ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<koko_protocol::methods::SessionsListResult> {
        crate::sessions::list(self.kind(), context, cursor, query).await
    }

    fn uses_session_picker_cache(&self) -> bool {
        true
    }

    async fn read_session(&self, context: &crate::ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(self.kind(), context, id).await
    }

    async fn open_session_reader(&self, context: &crate::ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(self.kind(), context).await
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        if let Some(bridge) = config.native_tool_bridge.as_ref() {
            validate_codex_bridge(bridge)?;
        }
        let bin = resolve(ProviderKind::Codex, config.binary.as_ref())?;
        if config.permission_mode == PermissionMode::Auto {
            let version = one_shot_cli_version(&bin).await;
            if let Some(refusal) = auto_mode_refusal(ProviderKind::Codex, version.as_deref(), AUTO_MIN_VERSION) {
                return Err(refusal);
            }
        }
        let mut cmd = crate::binary::command(&bin).no_window();
        cmd.current_dir(&config.cwd).args(config_overrides(&config.compaction)).arg("app-server");
        koko_protocol::process::apply_spawn_env(&mut cmd, &config.env);
        tracing::info!(bin = %bin.display(), cwd = %config.cwd.display(), "spawning codex app-server");
        let child = Arc::new(NdjsonChild::spawn(cmd)?);

        let mut lifetime = crate::ndjson::SessionLifetime::new(child.clone());
        let (tx, rx) = mpsc::channel(1024);
        let mut state = State::new(config.permission_mode);
        state.binary = Some(bin.clone());
        state.model = config.model.clone();
        state.effort = config.effort.clone();
        let session = CodexSession::new(child, tx, state, config.native_tool_bridge.clone());
        session.native_compaction.store(config.compaction.background, Ordering::Relaxed);
        let reader = session.clone();
        lifetime.track(tokio::spawn(async move { reader.read_loop().await }));

        session
            .call(
                "initialize",
                json!({
                    "clientInfo": { "name": "koko", "title": "koko", "version": env!("CARGO_PKG_VERSION") },
                    "capabilities": {
                        "experimentalApi": true,
                        // Koko hosts MCP Apps: Codex tells servers so, and reports `mcpAppUi` on their calls.
                        "extensions": { crate::mcp_apps::MCP_APP_EXTENSION_ID: { "mimeTypes": [crate::mcp_apps::MCP_APP_MIME_TYPE] } }
                    }
                }),
            )
            .await?;
        session.child.write(&json!({ "method": "initialized" })).await?;
        // A login another machine lent (design §9.4): the app-server holds the token in memory and
        // asks us for a new one when it gets a 401. Nothing is written to `auth.json`.
        if let Some(source) = crate::login_lend::source_of(&config.env) {
            // Registered first: the app-server may ask for a new token while it is still logging in.
            lent_logins().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(session.lent_key(), source.clone());
            let lent = match source.current().await {
                Ok(login) => {
                    crate::login_lend::codex_external_auth(&login).ok_or_else(|| "The broker lent a login Codex cannot use.".to_string())
                }
                Err(reason) => Err(reason),
            };
            let started = match lent {
                Ok(mut auth) => {
                    auth["type"] = Value::String("chatgptAuthTokens".into());
                    session.call("account/login/start", auth).await.map_err(|error| format!("Codex did not accept the lent login: {error}"))
                }
                Err(reason) => Err(reason),
            };
            if let Err(reason) = started {
                lent_logins().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&session.lent_key());
                session.child.close().await;
                return Err(DriverError::Protocol(reason));
            }
        }

        // Managed requirements can forbid the mode this thread is set to: read
        // them fresh and clamp, so the turn runs at the strongest allowed mode
        // instead of failing to start. A failed or slow read changes nothing.
        let managed = session
            .call_timeout("configRequirements/read", json!({}), std::time::Duration::from_secs(5))
            .await
            .ok()
            .as_ref()
            .and_then(managed_sandbox);
        let mode = managed.as_ref().map_or(config.permission_mode, |managed| clamp_mode(config.permission_mode, managed));
        let policy = policy_for_managed(mode, managed.as_ref());
        {
            let mut state = session.state.lock().await;
            state.mode = mode;
            state.sandbox = policy.sandbox;
            state.managed = managed.clone();
        }
        let mut params = json!({
            "cwd": config.cwd,
            "approvalPolicy": policy.approval,
            "approvalsReviewer": policy.reviewer,
            "sandbox": policy.sandbox,
            "config": thread_config(&config.additional_dirs),
        });
        if let Some(bridge) = config.native_tool_bridge.as_ref() {
            params["dynamicTools"] = Value::Array(
                bridge
                    .tools()
                    .map(|tool| {
                        json!({
                            "type": "function",
                            "name": tool.name,
                            "description": tool.description,
                            "inputSchema": tool.input_schema,
                        })
                    })
                    .collect(),
            );
            if let Some(instructions) = bridge.provider_instructions() {
                params["developerInstructions"] = Value::String(instructions);
            }
        }
        if let Some(m) = &config.model {
            params["model"] = Value::String(m.clone());
        }
        let method = if let Some(id) = &config.resume_session_id {
            params["threadId"] = Value::String(id.clone());
            params["excludeTurns"] = Value::Bool(true);
            if config.fork {
                if let Some(turn) = config.rewind.as_ref().and_then(|r| r.drop_from.turn_id.clone()) {
                    params["beforeTurnId"] = Value::String(turn);
                }
                "thread/fork"
            } else {
                "thread/resume"
            }
        } else {
            "thread/start"
        };
        let resp = session.call(method, params).await?;
        let thread_id = resp
            .pointer("/thread/id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| DriverError::Protocol(format!("{method}: no thread id in response")))?
            .to_string();
        let model = resp.get("model").and_then(|m| m.as_str()).map(str::to_string);
        if let Err(error) = ensure_requested_codex_model(config.model.as_deref(), model.as_deref()) {
            session.child.close().await;
            return Err(error);
        }
        // The workspace sandbox the user's config.toml gave this thread, to go
        // back to after Full access.
        if let Some(sandbox) = resp
            .get("sandbox")
            .filter(|sandbox| sandbox["type"] == "workspaceWrite" && managed.as_ref().is_none_or(|managed| managed.workspace_write))
        {
            session.state.lock().await.configured_sandbox = Some(sandbox.clone());
        } else if writable_dirs(&config.additional_dirs).next().is_some() {
            // Started in Full access: leaving it must still reach the thread's writable folders.
            session.state.lock().await.configured_sandbox = Some(json!({
                "type": "workspaceWrite",
                "writableRoots": writable_dirs(&config.additional_dirs).collect::<Vec<_>>(),
            }));
        }
        session.bind_thread(thread_id, model).await;
        let usage_session = session.clone();
        lifetime.track(tokio::spawn(async move {
            if let Ok(value) = usage_session.call("account/rateLimits/read", json!({})).await
                && let Some(limits) = account_limits(&value)
            {
                usage_session
                    .emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                        context: None,
                        limits: Some(limits),
                        prompt_cache: None,
                    }))
                    .await;
            }
        }));
        let monitor = session.clone();
        lifetime.track(tokio::spawn(async move { monitor.poll_background_terminals().await }));
        let watchdog = session.clone();
        lifetime
            .track(tokio::spawn(async move { watchdog.watch_retry_stalls(RETRY_STALL_TIMEOUT, std::time::Duration::from_secs(5)).await }));

        Ok(SpawnedSession { session: Box::new(Handle(session, lifetime)), events: rx })
    }
}

fn validate_codex_bridge(bridge: &NativeToolBridge) -> Result<()> {
    // The daemon may provision one session capability for every provider. The
    // Codex app-server path deliberately ignores its MCP endpoint/credential
    // and carries only the filtered definitions over dynamicTools.
    bridge.validate()?;
    if bridge.restrictions.require_enforcement {
        return Err(DriverError::Unsupported(
            "Codex app-server dynamic tools cannot enforce coordinator restrictions on built-in tools".into(),
        ));
    }
    Ok(())
}

/// What Codex is told for a Koko permission mode. Codex 0.140 accepts all of
/// these: the granular approval policy, the `auto_review` reviewer and
/// `item/permissions/requestApproval`.
pub(crate) struct Policy {
    pub(crate) approval: Value,
    pub(crate) reviewer: &'static str,
    /// The `sandbox` mode of `thread/start`, `thread/resume` and `thread/fork`.
    pub(crate) sandbox: &'static str,
}

pub(crate) fn policy_for(mode: PermissionMode) -> Policy {
    policy_for_managed(mode, None)
}

/// `policy_for`, with Supervised on the read-only sandbox when managed
/// requirements allow no workspace writes.
fn policy_for_managed(mode: PermissionMode, managed: Option<&ManagedSandbox>) -> Policy {
    let (approval, reviewer, sandbox) = match mode {
        PermissionMode::Supervised => (
            json!("untrusted"),
            "user",
            if managed.is_some_and(|managed| !managed.workspace_write) { "read-only" } else { "workspace-write" },
        ),
        PermissionMode::AcceptEdits => (json!("on-request"), "user", "workspace-write"),
        // Codex's own reviewer answers sandbox escapes (network, git metadata), so
        // they are no longer refused outright.
        PermissionMode::Auto => (json!("on-request"), "auto_review", "workspace-write"),
        // `never` also refuses MCP and app prompts (browser, Computer Use)
        // before Koko sees them. Everything else stays unasked.
        PermissionMode::FullAccess => (
            json!({ "granular": {
                "mcp_elicitations": true,
                "request_permissions": false,
                "rules": false,
                "sandbox_approval": false,
                "skill_approval": false,
            } }),
            "user",
            "danger-full-access",
        ),
    };
    Policy { approval, reviewer, sandbox }
}

/// The `turn/start` sandbox for a mode, sent only when the mode's sandbox
/// changes. The thread starts with the plain `sandbox` mode, which keeps the
/// user's `config.toml` (writable roots, network access); a turn that names a
/// policy replaces it. Back from Full access, a workspace mode restores the
/// policy Codex reported at start (`configured`). A thread that started in
/// Full access never had one: it gets a bare `workspaceWrite`, which still
/// writes in the workspace, `/tmp` and `$TMPDIR` but drops the config's extra
/// writable roots and network setting.
fn sandbox_policy_for_managed(mode: PermissionMode, configured: Option<&Value>, managed: Option<&ManagedSandbox>) -> Value {
    if mode == PermissionMode::Supervised && managed.is_some_and(|managed| !managed.workspace_write) {
        return json!({ "type": "readOnly" });
    }
    match (mode, configured) {
        (PermissionMode::FullAccess, _) => json!({ "type": "dangerFullAccess" }),
        (_, Some(configured)) => configured.clone(),
        (_, None) => json!({ "type": "workspaceWrite" }),
    }
}

/// Per-thread config for this process: Codex 0.152 made the plan tool opt-in.
/// Older versions ignore the key and keep the tool on.
fn thread_config(dirs: &[crate::AdditionalDir]) -> Value {
    let mut config = json!({ "tools.update_plan.enabled": true });
    // Codex's workspace sandbox reads anywhere, so a read-only folder needs nothing; a
    // writable one joins the sandbox's writable roots (#997). The override replaces any
    // `writable_roots` from config.toml for this thread only.
    let writable: Vec<String> = writable_dirs(dirs).collect();
    if !writable.is_empty() {
        config["sandbox_workspace_write.writable_roots"] = json!(writable);
    }
    config
}

fn writable_dirs(dirs: &[crate::AdditionalDir]) -> impl Iterator<Item = String> + '_ {
    dirs.iter().filter(|dir| dir.writable).map(|dir| dir.path.to_string_lossy().into_owned())
}

/// The kind of Codex approval "Allow for this session" answers, the way T3
/// Code's Codex adapter does: every later command approval, or every later
/// file-change approval, on the same Codex thread, with no look at what the
/// request asks for. A permission mode change, the session closing or the
/// subagent's thread closing ends it. Koko keeps it, not Codex: each answer
/// goes to Codex as a one-time `accept`, so no Codex-side grant outlives a
/// mode change. Permission requests (`item/permissions/requestApproval`) are
/// never covered and always ask.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Allowance {
    Command,
    FileChange,
}

/// The Codex thread an approval request belongs to (the root or a subagent).
fn codex_thread_of(params: &Value) -> String {
    params.get("threadId").and_then(Value::as_str).unwrap_or_default().to_string()
}

/// What an `item/permissions/requestApproval` asks for, as the request's
/// summary: "Allow network access and writes to /repo/.git".
fn permissions_summary(permissions: &Value) -> String {
    let paths = |access: &str| -> Vec<String> {
        let fs = &permissions["fileSystem"];
        let mut out: Vec<String> = fs[access].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        for entry in fs["entries"].as_array().into_iter().flatten().filter(|entry| entry["access"] == access) {
            let path = &entry["path"];
            let label = path["path"]
                .as_str()
                .or_else(|| path["pattern"].as_str())
                .or_else(|| path["value"]["path"].as_str())
                .or_else(|| path["value"]["kind"].as_str());
            if let Some(label) = label.filter(|label| !out.iter().any(|seen| seen == label)) {
                out.push(label.to_string());
            }
        }
        out
    };
    let mut asks = Vec::new();
    if permissions.pointer("/network/enabled").and_then(Value::as_bool) == Some(true) {
        asks.push("network access".to_string());
    }
    for (access, noun) in [("write", "writes to"), ("read", "reads of")] {
        let paths = paths(access);
        if !paths.is_empty() {
            asks.push(format!("{noun} {}", paths.join(", ")));
        }
    }
    if asks.is_empty() { "Grant additional permissions".into() } else { format!("Allow {}", asks.join(" and ")) }
}

/// How long a turn may sit after Codex said it will retry, without any
/// progress, before Koko ends it. Retries that recover resume within about
/// 75 seconds.
const RETRY_STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

struct RetryStall {
    since: tokio::time::Instant,
    turn_id: Option<String>,
    message: String,
    info: Option<Value>,
}

/// Consecutive event-stream reconnect attempts in the current episode. The
/// first stays silent (a healthy reconnect is not a failure); from the second
/// one warning shows, merged under `key`, and recovery clears it.
struct Reconnect {
    key: String,
    seen: u32,
    warned: bool,
}

/// The attempt counter in a reconnect message (`Reconnecting... 2/5`), when
/// Codex writes one.
fn reconnect_attempt(message: &str) -> Option<u32> {
    let tail = message.trim().rsplit(char::is_whitespace).next()?;
    let (attempt, _of) = tail.split_once('/')?;
    attempt.parse().ok()
}

/// A stable identity for a retry failure: the error kind Codex names, else
/// the message without its attempt counter. A changed reason is a new entry.
fn retry_key(message: &str, info: Option<&Value>) -> String {
    if let Some(kind) = info.and_then(Value::as_object).and_then(|info| info.keys().next()) {
        return kind.clone();
    }
    let mut key = message.trim().to_string();
    if reconnect_attempt(&key).is_some()
        && let Some(at) = key.rfind(char::is_whitespace)
    {
        key.truncate(at);
    }
    key.trim_end_matches(['.', '…', ' ']).to_lowercase()
}

/// Whether a retry is the event stream reconnecting, rather than the request
/// itself being retried.
fn is_reconnect(message: &str, info: Option<&Value>) -> bool {
    message.trim_start().to_lowercase().starts_with("reconnecting")
        || info.and_then(Value::as_object).is_some_and(|info| info.contains_key("responseStreamDisconnected"))
}

struct State {
    deferred_notifications: Vec<(String, Value)>,
    thread_id: Option<String>,
    turn_id: Option<String>,
    mode: PermissionMode,
    /// The binary this session runs, so a live switch to Auto can check its
    /// version without probing on every spawn.
    binary: Option<PathBuf>,
    model: Option<String>,
    effort: Option<String>,
    /// The sandbox mode the Codex thread runs with now (`Policy::sandbox`).
    sandbox: &'static str,
    /// The workspace sandbox Codex reported when the thread started in a
    /// workspace mode (the user's config.toml: writable roots, network), to
    /// restore after Full access.
    configured_sandbox: Option<Value>,
    /// Managed-requirement sandbox limits read at spawn, when the harness
    /// reported any: live mode switches clamp to them too.
    managed: Option<ManagedSandbox>,
    /// The kinds of approval "Allow for this session" answers, by Codex
    /// thread id (the root or a subagent), as T3 Code does: every later
    /// command, or every later edit, on that thread. A permission mode
    /// change, the session closing or the subagent closing ends them.
    allowances: HashMap<String, HashSet<Allowance>>,
    /// Bumped whenever the allowances end, so an answer to a card shown
    /// before then never grants into the new mode.
    allowance_epoch: u64,
    /// The thread total at the previous `thread/tokenUsage/updated`, to turn
    /// totals into per-turn usage. `None` until the first update after a
    /// spawn, resume or fork.
    last_total_tokens: Option<Usage>,
    /// Codex said it will retry and nothing has happened since.
    retrying: Option<RetryStall>,
    /// The current reconnect episode, if the stream is reconnecting.
    reconnect: Option<Reconnect>,
    /// The newest turns that ended (completed, or failed by Koko after a
    /// stalled retry), oldest first and at most [`ENDED_TURNS_KEPT`]. Their
    /// late notifications are dropped: never a second completion, and never
    /// items, usage or retries in a newer turn.
    ended_turns: std::collections::VecDeque<String>,
    /// Koko failed a stalled turn before Codex named it: the next unknown
    /// turn id that starts or completes is that turn.
    abandoned_unnamed_turn: bool,
    /// Koko failed a stalled turn while the `turn/start` that began it was
    /// still waiting for its answer: the id that answer (or any notification
    /// before it) names is that turn.
    stalled_start: bool,
    /// A `turn/start` is waiting for its answer.
    starting_turn: bool,
    /// Agent message item ids seen this turn (for completion bookkeeping).
    message_ids: HashMap<String, ()>,
    /// fileChange item id -> changes[], so the approval card can show the diff.
    file_changes: HashMap<String, Value>,
    /// Child Codex thread id -> active turn, when one is running.
    subagents: HashMap<String, Option<String>>,
    /// MCP servers whose failed startup this session already warned about,
    /// so a repeat failure adds no second notice.
    mcp_startup_failures: HashSet<String>,
    /// Process ids returned by the experimental background terminal API.
    background_processes: HashMap<String, RuntimeTaskStats>,
    stopping_processes: HashSet<String>,
}

impl State {
    /// End every "Allow for this session", including the ones a card still
    /// on screen would grant.
    fn end_allowances(&mut self) {
        self.allowances.clear();
        self.allowance_epoch += 1;
    }

    fn new(mode: PermissionMode) -> Self {
        Self {
            deferred_notifications: Vec::new(),
            thread_id: None,
            turn_id: None,
            mode,
            binary: None,
            model: None,
            effort: None,
            sandbox: policy_for(mode).sandbox,
            configured_sandbox: None,
            managed: None,
            allowances: HashMap::new(),
            allowance_epoch: 0,
            last_total_tokens: None,
            retrying: None,
            reconnect: None,
            ended_turns: std::collections::VecDeque::new(),
            abandoned_unnamed_turn: false,
            stalled_start: false,
            starting_turn: false,
            message_ids: HashMap::new(),
            file_changes: HashMap::new(),
            subagents: HashMap::new(),
            mcp_startup_failures: HashSet::new(),
            background_processes: HashMap::new(),
            stopping_processes: HashSet::new(),
        }
    }

    fn turn_ended(&self, turn_id: &str) -> bool {
        self.ended_turns.iter().any(|ended| ended == turn_id)
    }

    /// Remember that `turn_id` ended, forgetting the oldest beyond the bound.
    fn end_turn(&mut self, turn_id: &str) {
        if self.turn_ended(turn_id) {
            return;
        }
        if self.ended_turns.len() == ENDED_TURNS_KEPT {
            self.ended_turns.pop_front();
        }
        self.ended_turns.push_back(turn_id.to_string());
    }

    /// Whether a turn id Codex just named belongs to a turn that already
    /// ended. A stalled turn Koko failed before Codex named it is the first
    /// id seen while no turn is current or starting: that id is recorded as
    /// ended. Once a new turn is under way, its own id tells them apart.
    fn turn_is_stale(&mut self, turn_id: &str) -> bool {
        if self.turn_ended(turn_id) {
            return true;
        }
        if self.stalled_start && self.starting_turn {
            self.end_turn(turn_id);
            return true;
        }
        if self.abandoned_unnamed_turn && self.turn_id.is_none() && !self.starting_turn {
            self.abandoned_unnamed_turn = false;
            self.end_turn(turn_id);
            return true;
        }
        false
    }
}

/// How many ended turn ids a session remembers. Late notifications come
/// right after a turn ends, never many turns later.
const ENDED_TURNS_KEPT: usize = 32;

struct CodexSession {
    notification_gate: Mutex<()>,
    child: Arc<NdjsonChild>,
    events: mpsc::Sender<DriverEvent>,
    next_id: AtomicI64,
    pending: Mutex<HashMap<i64, oneshot::Sender<std::result::Result<Value, String>>>>,
    /// Our request key -> (server request id, kind) for approvals awaiting the user.
    pending_approvals: Mutex<HashMap<String, (Value, ApprovalKind)>>,
    /// Dynamic tool request ids are provider JSON-RPC ids rendered as strings
    /// for the daemon event. Keep the original JSON value for the response.
    pending_app_tools: Mutex<HashMap<String, PendingAppTool>>,
    state: Mutex<State>,
    /// Per-turn usage derived from thread totals, consumed at turn/completed.
    turn_usage: Mutex<Option<Usage>>,
    bridge: Option<NativeToolBridge>,
    closed: AtomicBool,
    /// Started with Codex's own async compaction ([`BACKGROUND_COMPACTION_OVERRIDES`]).
    native_compaction: AtomicBool,
}

/// Sessions that run on a login another machine lent, by the address of their child process handle.
/// Kept beside the session instead of in it so the session keeps one shape.
fn lent_logins() -> &'static std::sync::Mutex<HashMap<usize, Arc<dyn crate::login_lend::LoginSource>>> {
    static LENT: std::sync::OnceLock<std::sync::Mutex<HashMap<usize, Arc<dyn crate::login_lend::LoginSource>>>> =
        std::sync::OnceLock::new();
    LENT.get_or_init(Default::default)
}

impl CodexSession {
    fn new(child: Arc<NdjsonChild>, events: mpsc::Sender<DriverEvent>, state: State, bridge: Option<NativeToolBridge>) -> Arc<Self> {
        Arc::new(Self {
            child,
            events,
            next_id: AtomicI64::new(1),
            pending: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            pending_app_tools: Mutex::new(HashMap::new()),
            notification_gate: Mutex::new(()),
            state: Mutex::new(state),
            turn_usage: Mutex::new(None),
            bridge,
            closed: AtomicBool::new(false),
            native_compaction: AtomicBool::new(false),
        })
    }

    fn lent_key(&self) -> usize {
        Arc::as_ptr(&self.child) as usize
    }

    /// Whether "Allow for this session" answers this request, and otherwise
    /// what choosing it on the card would grant.
    async fn session_allowance(&self, thread: String, kind: Allowance) -> std::result::Result<(), SessionGrant> {
        let st = self.state.lock().await;
        if st.allowances.get(&thread).is_some_and(|kinds| kinds.contains(&kind)) {
            return Ok(());
        }
        Err(SessionGrant { thread, kind, epoch: st.allowance_epoch })
    }
}

#[cfg(test)]
fn test_session(
    child: Arc<NdjsonChild>,
    events: mpsc::Sender<DriverEvent>,
    thread_id: Option<&str>,
    turn_id: Option<&str>,
) -> Arc<CodexSession> {
    let mut state = State::new(PermissionMode::Supervised);
    state.thread_id = thread_id.map(str::to_string);
    state.turn_id = turn_id.map(str::to_string);
    CodexSession::new(child, events, state, None)
}

struct PendingAppTool {
    provider_id: Value,
    turn_id: Option<String>,
}

/// What "Allow for this session" on a card grants: later approvals of one
/// kind on one Codex thread, unless the allowances ended (`epoch` moved on)
/// while the card was on screen.
#[derive(Clone)]
struct SessionGrant {
    thread: String,
    kind: Allowance,
    epoch: u64,
}

#[derive(Clone)]
enum ApprovalKind {
    /// A command, file-change or network approval; `Some` when "Allow for
    /// this session" grants more of the same kind on this Codex thread (a
    /// network request with no command offers no session option).
    Session(Option<SessionGrant>),
    /// `item/permissions/requestApproval`, with the permissions it asked for:
    /// an approval grants exactly those, for the turn. It has no session
    /// option (the GPUIX card offers none).
    Permissions(Value),
    UserInput,
    Elicitation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildNotificationRoute {
    /// Fold the notification into the child's compact runtime-task lifecycle.
    Activity,
    /// Child prose and command output: forwarded to the subagent's own thread,
    /// never to the root transcript.
    Forward,
    /// Child-owned metadata nothing consumes.
    Drop,
    /// The method is not child-owned; let the normal root handler inspect it.
    Root,
}

fn child_notification_route(method: &str) -> ChildNotificationRoute {
    match method {
        "turn/started"
        | "turn/completed"
        | "thread/status/changed"
        | "thread/tokenUsage/updated"
        | "thread/closed"
        | "item/started"
        | "item/completed"
        | "error" => ChildNotificationRoute::Activity,
        "item/agentMessage/delta"
        | "item/refusal/delta"
        | "item/reasoning/summaryTextDelta"
        | "item/reasoning/textDelta"
        | "item/commandExecution/outputDelta" => ChildNotificationRoute::Forward,
        "turn/plan/updated" | "thread/name/updated" => ChildNotificationRoute::Drop,
        _ => ChildNotificationRoute::Root,
    }
}

fn should_register_subagent(
    root_thread_id: Option<&str>,
    known_subagents: &HashMap<String, Option<String>>,
    thread_id: &str,
    parent_id: Option<&str>,
) -> bool {
    thread_id != root_thread_id.unwrap_or_default()
        && parent_id.is_some_and(|parent| Some(parent) == root_thread_id || known_subagents.contains_key(parent))
}

// Codex names tasks by path, e.g. /root/review_tests.
fn codex_agent_name(path: &Value) -> Option<String> {
    let name = path.as_str()?.trim_end_matches('/').rsplit('/').next()?.trim();
    (!name.is_empty() && name != "root").then(|| name.replace(['_', '-'], " "))
}

// Thread snapshots and subAgentActivity carry the child's resolved settings.
// A collab spawn request only describes what the parent asked for.
fn codex_subagent_settings(value: &Value) -> (Option<String>, Option<String>) {
    let field = |key: &str| value.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    (field("model"), field("reasoningEffort"))
}

fn codex_subagent_turn_status(status: Option<&str>) -> RuntimeTaskStatus {
    match status {
        Some("interrupted") => RuntimeTaskStatus::Interrupted,
        Some("failed") => RuntimeTaskStatus::Failed,
        _ => RuntimeTaskStatus::Completed,
    }
}

struct Handle(Arc<CodexSession>, #[allow(dead_code)] crate::ndjson::SessionLifetime);

impl CodexSession {
    async fn emit(&self, ev: DriverEvent) {
        let _ = self.events.send(ev).await;
    }

    async fn active_subagent_turn(&self, thread_id: &str) -> Result<Option<String>> {
        // Only the newest turn can still be running. Its items aren't needed to interrupt it.
        let params = json!({ "threadId": thread_id, "sortDirection": "desc", "limit": 1, "itemsView": "notLoaded" });
        let page = self.call("thread/turns/list", params).await?;
        Ok(page.pointer("/data/0").filter(|turn| turn["status"] == "inProgress").and_then(|turn| turn["id"].as_str()).map(str::to_owned))
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.call_timeout(method, params, std::time::Duration::from_secs(120)).await
    }

    async fn call_timeout(&self, method: &str, params: Value, limit: std::time::Duration) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        self.child.write(&json!({ "id": id, "method": method, "params": params })).await?;
        match tokio::time::timeout(limit, rx).await {
            Ok(Ok(Ok(v))) => Ok(v),
            Ok(Ok(Err(e))) => {
                let recovery = if method == "thread/resume" && e.contains("already has an active writer") {
                    " Another Codex session owns this conversation. Let that session finish and close it, then retry. Koko preserved the conversation and did not stop the other session."
                } else {
                    ""
                };
                Err(DriverError::Protocol(format!("{method}: {e}{recovery}")))
            }
            Ok(Err(_)) => Err(DriverError::ProcessExited("codex exited while waiting for a response".into())),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(DriverError::Protocol(format!("{method}: timed out")))
            }
        }
    }

    async fn poll_background_terminals(self: Arc<Self>) {
        loop {
            if self.closed.load(Ordering::Relaxed) {
                return;
            }
            let thread_id = match self.state.lock().await.thread_id.clone() {
                Some(thread_id) => thread_id,
                None => {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    continue;
                }
            };
            let result = match self.call("thread/backgroundTerminals/list", json!({ "threadId": thread_id, "limit": 100 })).await {
                Ok(result) => result,
                Err(error) => {
                    tracing::debug!(%error, "Codex background terminal API unavailable");
                    return;
                }
            };
            let rows = result.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
            let mut current = HashMap::new();
            let mut snapshots = Vec::new();
            for row in rows {
                let Some(process_id) = row.get("processId").and_then(Value::as_str).map(str::to_string) else { continue };
                let stats = RuntimeTaskStats {
                    token_count: None,
                    tool_uses: None,
                    duration_ms: None,
                    cpu_percent: row.get("cpuPercent").and_then(Value::as_f64),
                    rss_kb: row.get("rssKb").and_then(Value::as_u64),
                };
                current.insert(process_id.clone(), stats.clone());
                snapshots.push((process_id, row, stats));
            }
            let (previous, stopping) = {
                let mut state = self.state.lock().await;
                let previous = std::mem::replace(&mut state.background_processes, current.clone());
                (previous, state.stopping_processes.clone())
            };
            for (process_id, row, stats) in snapshots {
                let id = format!("process:{process_id}");
                if let Some(before) = previous.get(&process_id) {
                    if process_stats_changed(before, &stats) {
                        self.emit(DriverEvent::RuntimeTaskUpdated(DriverRuntimeTaskUpdate {
                            id,
                            status: Some(RuntimeTaskStatus::Running),
                            backgrounded: Some(true),
                            stats: Some(stats),
                            ..Default::default()
                        }))
                        .await;
                    }
                } else {
                    self.emit(DriverEvent::RuntimeTaskStarted(codex_background_process(&process_id, &row, stats))).await;
                }
            }
            for process_id in previous.keys().filter(|process_id| !current.contains_key(*process_id)) {
                let status = if stopping.contains(process_id) { RuntimeTaskStatus::Stopped } else { RuntimeTaskStatus::Completed };
                self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(format!("process:{process_id}"), status)))
                    .await;
                self.state.lock().await.stopping_processes.remove(process_id);
            }
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
    }

    /// End turns Codex said it would retry and then never resumed: without
    /// this the thread would show as working forever.
    async fn watch_retry_stalls(self: Arc<Self>, stall: std::time::Duration, tick: std::time::Duration) {
        loop {
            tokio::time::sleep(tick).await;
            if self.closed.load(Ordering::Relaxed) {
                return;
            }
            self.fail_stalled_retry(stall).await;
        }
    }

    /// Fail the turn when its retry has waited `stall` with no progress, then
    /// ask Codex to stop it. `true` when it did.
    async fn fail_stalled_retry(&self, stall: std::time::Duration) -> bool {
        let (thread_id, turn_id, message, info) = {
            // Serialized with notifications, so progress cannot slip in between.
            let _gate = self.notification_gate.lock().await;
            let mut st = self.state.lock().await;
            if st.retrying.as_ref().is_none_or(|retry| retry.since.elapsed() < stall) {
                return false;
            }
            let Some(retry) = st.retrying.take() else { return false };
            let turn_id = retry.turn_id.or_else(|| st.turn_id.clone());
            match &turn_id {
                Some(turn_id) => st.end_turn(turn_id),
                // Codex has not named the turn yet: the `turn/start` still waiting
                // for its answer started it, or else the first id it names is it.
                None if st.starting_turn => st.stalled_start = true,
                None => st.abandoned_unnamed_turn = true,
            }
            st.turn_id = None;
            st.message_ids.clear();
            st.file_changes.clear();
            (st.thread_id.clone(), turn_id, retry.message, retry.info)
        };
        self.pending_approvals.lock().await.clear();
        *self.turn_usage.lock().await = None;
        let problem = crate::failure::codex_stalled_retry(info.as_ref(), &message);
        self.emit(DriverEvent::TurnFailed {
            error: format!("Codex stopped responding while it retried: {message}"),
            problem: Some(problem),
            accounting: None,
        })
        .await;
        if let (Some(thread_id), Some(turn_id)) = (thread_id, turn_id) {
            let interrupt = self.call("turn/interrupt", json!({ "threadId": thread_id, "turnId": turn_id }));
            if let Ok(Err(error)) = tokio::time::timeout(std::time::Duration::from_secs(10), interrupt).await {
                tracing::warn!(%error, "could not stop a Codex turn stuck in a retry");
            }
        }
        true
    }

    /// A call that starts a turn (a message, a review, a compaction). While it
    /// waits, a turn that starts is the new one, never an older stalled turn
    /// Koko failed before Codex named it; once it answers, the "current turn"
    /// rule tells that old turn apart. If Koko fails the new turn itself
    /// before the answer comes (`stalled_start`), the id Codex names is that
    /// failed turn, and it never becomes current.
    async fn start_turn(&self, method: &str, params: Value) -> Result<Value> {
        {
            let mut st = self.state.lock().await;
            st.starting_turn = true;
            st.stalled_start = false;
        }
        // Written, then no acknowledgement: the turn may already be running,
        // so this is outcome unknown, never a plain retryable failure. A
        // definite RPC rejection from Codex stays a protocol error.
        let result = self.call(method, params).await.map_err(|error| match error {
            DriverError::ProcessExited(_) | DriverError::Io(_) => {
                DriverError::OutcomeUnknown(format!("{method} was sent but Codex exited before answering"))
            }
            DriverError::Protocol(text) if text == format!("{method}: timed out") => {
                DriverError::OutcomeUnknown(format!("{method} was sent but Codex did not answer in time"))
            }
            other => other,
        });
        let mut st = self.state.lock().await;
        st.starting_turn = false;
        if let Ok(response) = &result {
            st.abandoned_unnamed_turn = false;
            // Koko already failed the turn this call started: it never becomes
            // current, and its late completion is dropped.
            if st.stalled_start
                && let Some(id) = response.pointer("/turn/id").and_then(Value::as_str)
            {
                st.end_turn(id);
            }
        }
        st.stalled_start = false;
        result
    }

    async fn respond(&self, id: &Value, result: std::result::Result<Value, String>) -> Result<()> {
        let frame = match result {
            Ok(r) => json!({ "id": id, "result": r }),
            Err(e) => json!({ "id": id, "error": { "code": -32601, "message": e } }),
        };
        self.child.write(&frame).await
    }

    async fn read_loop(self: Arc<Self>) {
        loop {
            let line = {
                let mut rx = self.child.lines.lock().await;
                rx.recv().await
            };
            let Some(v) = line else { break };
            self.handle_frame(v).await;
        }
        let code = self.child.wait().await;
        self.closed.store(true, Ordering::Relaxed);
        self.state.lock().await.end_allowances();
        lent_logins().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&self.lent_key());
        // Codex says why it stopped on stderr (a bad config.toml, a crash).
        let stderr = self.child.stderr_tail().await;
        let reason = match (code, stderr.is_empty()) {
            (Some(c), false) => format!("Codex exited with code {c}: {stderr}"),
            (Some(c), true) => format!("Codex exited with code {c}"),
            (None, false) => format!("Codex exited: {stderr}"),
            (None, true) => "Codex exited".to_string(),
        };
        for (_, tx) in self.pending.lock().await.drain() {
            let _ = tx.send(Err(reason.clone()));
        }
        let error = match code {
            Some(0) | None => None,
            Some(c) if stderr.is_empty() => Some(format!("exit code {c}")),
            Some(_) => Some(stderr),
        };
        self.emit(DriverEvent::Exited { code, error }).await;
    }

    async fn handle_frame(&self, v: Value) {
        let has_id = v.get("id").is_some_and(|i| !i.is_null());
        let method = v.get("method").and_then(|m| m.as_str());
        match (has_id, method) {
            (true, Some(m)) => self.handle_server_request(v["id"].clone(), m, &v["params"]).await,
            (false, Some(m)) => self.handle_notification(m, &v["params"]).await,
            (true, None) => {
                let Some(id) = v["id"].as_i64() else { return };
                if let Some(tx) = self.pending.lock().await.remove(&id) {
                    let out = if let Some(err) = v.get("error") {
                        Err(err.get("message").and_then(|m| m.as_str()).unwrap_or("error").to_string())
                    } else {
                        Ok(v.get("result").cloned().unwrap_or(Value::Null))
                    };
                    let _ = tx.send(out);
                }
            }
            _ => {}
        }
    }

    async fn handle_server_request(&self, id: Value, method: &str, params: &Value) {
        let item_id = params.get("itemId").and_then(|i| i.as_str()).map(str::to_string);
        match method {
            // The app-server got a 401 on a lent login: borrow again and hand it the new token.
            "account/chatgptAuthTokens/refresh" => {
                let source = lent_logins().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&self.lent_key()).cloned();
                let renewed = match source {
                    Some(source) => source.renew(crate::login_lend::RenewReason::Unauthorized).await,
                    None => Err("This Codex session has no lent login to renew.".to_string()),
                };
                let answer = renewed.and_then(|login| {
                    crate::login_lend::codex_external_auth(&login).ok_or_else(|| "The broker lent a login Codex cannot use.".to_string())
                });
                let _ = self.respond(&id, answer).await;
            }
            "item/tool/call" => {
                let name = params.get("tool").and_then(Value::as_str).unwrap_or("").to_string();
                let allowed = self.bridge.as_ref().is_some_and(|bridge| bridge.has_tool(&name));
                if !allowed {
                    let _ = self.respond(&id, Err(format!("koko dynamic tool is not enabled: {name}"))).await;
                    return;
                }
                // Codex's callId is the stable application-level identifier;
                // retain the JSON-RPC id separately for the response frame.
                let request_id = params.get("callId").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| id.to_string());
                let bound_turn = self.state.lock().await.turn_id.clone();
                let turn_id = params.get("turnId").and_then(Value::as_str).map(str::to_string).or(bound_turn);
                let mut pending = self.pending_app_tools.lock().await;
                if pending.contains_key(&request_id) {
                    drop(pending);
                    let _ = self.respond(&id, Err("duplicate Koko dynamic tool request".into())).await;
                    return;
                }
                pending.insert(request_id.clone(), PendingAppTool { provider_id: id.clone(), turn_id });
                drop(pending);
                self.emit(DriverEvent::AppToolRequest {
                    request_id,
                    name,
                    arguments: params.get("arguments").cloned().unwrap_or_else(|| json!({})),
                })
                .await;
            }
            "item/commandExecution/requestApproval" => {
                let command = params.get("command").and_then(|c| c.as_str()).unwrap_or("").to_string();
                // Like T3 Code: after "Allow commands for this session", every
                // command approval on this thread is answered, in any mode.
                let grant = match self.session_allowance(codex_thread_of(params), Allowance::Command).await {
                    Ok(()) => {
                        let _ = self.respond(&id, Ok(json!({ "decision": "accept" }))).await;
                        return;
                    }
                    Err(grant) => grant,
                };
                // A network request names a host, not a command: its card offers no session option.
                let allowance = (!command.is_empty()).then_some(grant);
                let key = format!("cmd:{}", serde_json::to_string(&id).unwrap_or_default());
                self.pending_approvals.lock().await.insert(key.clone(), (id, ApprovalKind::Session(allowance)));
                let input = json!({
                    "command": command,
                    "cwd": params.get("cwd"),
                    "reason": params.get("reason"),
                    "network": params.get("networkApprovalContext"),
                });
                let summary = if command.is_empty() {
                    match params.pointer("/networkApprovalContext/host").and_then(|h| h.as_str()) {
                        Some(host) => format!("network access to {host}"),
                        None => "run command".into(),
                    }
                } else {
                    format!("run: {}", command.lines().next().unwrap_or("").chars().take(120).collect::<String>())
                };
                self.emit(DriverEvent::PermissionRequest {
                    request_id: key,
                    tool_call_id: item_id,
                    tool_name: "shell".into(),
                    input,
                    summary,
                    suggestions: vec![],
                })
                .await;
            }
            "item/fileChange/requestApproval" => {
                let mode = self.state.lock().await.mode;
                if matches!(mode, PermissionMode::AcceptEdits | PermissionMode::Auto | PermissionMode::FullAccess) {
                    let _ = self.respond(&id, Ok(json!({ "decision": "accept" }))).await;
                    return;
                }
                let grant = match self.session_allowance(codex_thread_of(params), Allowance::FileChange).await {
                    Ok(()) => {
                        let _ = self.respond(&id, Ok(json!({ "decision": "accept" }))).await;
                        return;
                    }
                    Err(grant) => grant,
                };
                let changes = match &item_id {
                    Some(i) => self.state.lock().await.file_changes.get(i).cloned().unwrap_or(Value::Null),
                    None => Value::Null,
                };
                let key = format!("patch:{}", serde_json::to_string(&id).unwrap_or_default());
                self.pending_approvals.lock().await.insert(key.clone(), (id, ApprovalKind::Session(Some(grant))));
                let paths: Vec<String> = changes
                    .as_array()
                    .map(|a| a.iter().filter_map(|c| c.get("path").and_then(|p| p.as_str()).map(str::to_string)).collect())
                    .unwrap_or_default();
                let summary = if paths.is_empty() { "apply file changes".to_string() } else { format!("edit: {}", paths.join(", ")) };
                let input = json!({ "changes": changes, "reason": params.get("reason"), "grant_root": params.get("grantRoot") });
                self.emit(DriverEvent::PermissionRequest {
                    request_id: key,
                    tool_call_id: item_id,
                    tool_name: "apply_patch".into(),
                    input,
                    summary,
                    suggestions: vec![],
                })
                .await;
            }
            "item/permissions/requestApproval" => {
                let permissions = params.get("permissions").cloned().unwrap_or_else(|| json!({}));
                let key = format!("perm:{}", serde_json::to_string(&id).unwrap_or_default());
                self.pending_approvals.lock().await.insert(key.clone(), (id, ApprovalKind::Permissions(permissions.clone())));
                let summary = permissions_summary(&permissions);
                self.emit(DriverEvent::PermissionRequest {
                    request_id: key,
                    tool_call_id: item_id,
                    tool_name: "request_permissions".into(),
                    input: json!({ "permissions": permissions, "reason": params.get("reason"), "cwd": params.get("cwd") }),
                    summary,
                    suggestions: vec![],
                })
                .await;
            }
            "item/tool/requestUserInput" | "mcpServer/elicitation/request" => {
                let elicitation = method == "mcpServer/elicitation/request";
                let request_id = id.to_string();
                self.pending_approvals.lock().await.insert(
                    request_id.clone(),
                    (id.clone(), if elicitation { ApprovalKind::Elicitation } else { ApprovalKind::UserInput }),
                );
                self.emit(DriverEvent::PermissionRequest {
                    request_id,
                    tool_call_id: params.get("itemId").and_then(Value::as_str).map(str::to_owned),
                    tool_name: if elicitation { "mcp_elicitation" } else { "request_user_input" }.into(),
                    input: params.clone(),
                    summary: params.get("message").and_then(Value::as_str).unwrap_or("Answer the agent's questions").into(),
                    suggestions: vec![],
                })
                .await;
            }
            other => {
                let _ = self.respond(&id, Err(format!("koko does not support {other}"))).await;
            }
        }
    }

    async fn handle_thread_started(&self, thread: &Value) {
        let Some(thread_id) = thread.get("id").and_then(Value::as_str).map(str::to_string) else { return };
        let Some(spawn) = thread.pointer("/source/subAgent/thread_spawn").or_else(|| thread.pointer("/source/subAgent/threadSpawn")) else {
            return;
        };
        let parent_id = spawn.get("parent_thread_id").or_else(|| spawn.get("parentThreadId")).and_then(Value::as_str).map(str::to_string);
        let known_parent = {
            let state = self.state.lock().await;
            should_register_subagent(state.thread_id.as_deref(), &state.subagents, &thread_id, parent_id.as_deref())
        };
        if !known_parent {
            return;
        }
        let field = |value: &Value| value.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let provider_type = field(&spawn["agent_role"]).or_else(|| field(&spawn["agentRole"])).or_else(|| field(&thread["agentRole"]));
        let title = codex_agent_name(&spawn["agent_path"])
            .or_else(|| codex_agent_name(&spawn["agentPath"]))
            .or_else(|| field(&thread["name"]))
            .or_else(|| field(&spawn["agent_nickname"]))
            .or_else(|| field(&spawn["agentNickname"]))
            .or_else(|| field(&thread["agentNickname"]))
            .or_else(|| provider_type.clone());
        let is_new = {
            let mut state = self.state.lock().await;
            if let std::collections::hash_map::Entry::Vacant(entry) = state.subagents.entry(thread_id.clone()) {
                entry.insert(None);
                true
            } else {
                false
            }
        };
        let (model, effort) = codex_subagent_settings(thread);
        if is_new {
            self.emit(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                id: thread_id.clone(),
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Pending,
                title: title.unwrap_or_else(|| "Subagent".into()),
                detail: None,
                provider_type,
                parent_id,
                tool_call_id: None,
                provider_thread_id: Some(thread_id),
                model,
                effort,
                backgrounded: true,
                last_tool_name: None,
                usage: None,
                stats: RuntimeTaskStats::default(),
                capabilities: RuntimeTaskCapabilities::default(),
            }))
            .await;
        } else if title.is_some() || model.is_some() || effort.is_some() {
            self.emit(DriverEvent::RuntimeTaskUpdated(DriverRuntimeTaskUpdate {
                id: thread_id,
                title,
                model,
                effort,
                ..Default::default()
            }))
            .await;
        }
    }

    async fn ensure_subagent(&self, thread_id: &str) -> bool {
        let is_new = {
            let mut state = self.state.lock().await;
            if state.thread_id.as_deref().is_none_or(|root| root == thread_id) {
                return false;
            }
            if let std::collections::hash_map::Entry::Vacant(entry) = state.subagents.entry(thread_id.to_string()) {
                entry.insert(None);
                true
            } else {
                false
            }
        };
        if is_new {
            self.emit(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                id: thread_id.to_string(),
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Pending,
                title: "Subagent".into(),
                detail: None,
                provider_type: Some("sub_agent".into()),
                parent_id: None,
                tool_call_id: None,
                provider_thread_id: Some(thread_id.to_string()),
                model: None,
                effort: None,
                backgrounded: true,
                last_tool_name: None,
                usage: None,
                stats: RuntimeTaskStats::default(),
                capabilities: RuntimeTaskCapabilities::default(),
            }))
            .await;
        }
        true
    }

    async fn handle_subagent_notification(&self, thread_id: &str, method: &str, p: &Value) {
        if !self.ensure_subagent(thread_id).await {
            return;
        }
        match method {
            "turn/started" => {
                let turn_id = p.pointer("/turn/id").and_then(Value::as_str).map(str::to_string);
                self.state.lock().await.subagents.insert(thread_id.to_string(), turn_id);
                self.emit(DriverEvent::RuntimeTaskResumed(DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(RuntimeTaskStatus::Running),
                    capabilities: Some(RuntimeTaskCapabilities { stop: true, background: false }),
                    ..Default::default()
                }))
                .await;
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let tool = codex_item_label(item);
                let detail = codex_item_detail(item);
                self.emit(DriverEvent::RuntimeTaskUpdated(DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(RuntimeTaskStatus::Running),
                    detail,
                    last_tool_name: tool,
                    capabilities: Some(RuntimeTaskCapabilities { stop: true, background: false }),
                    ..Default::default()
                }))
                .await;
                // The subagent's own messages and tool calls go to its thread.
                self.handle_item_for(Some(thread_id), item, method == "item/completed").await;
            }
            "thread/tokenUsage/updated" => {
                let usage = p.pointer("/tokenUsage/total").map(parse_usage);
                self.emit(DriverEvent::RuntimeTaskUpdated(DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    usage,
                    ..Default::default()
                }))
                .await;
            }
            "turn/completed" => {
                self.state.lock().await.subagents.insert(thread_id.to_string(), None);
                let status = codex_subagent_turn_status(p.pointer("/turn/status").and_then(Value::as_str));
                self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(status),
                    detail: p.pointer("/turn/error/message").and_then(Value::as_str).map(str::to_string),
                    capabilities: Some(RuntimeTaskCapabilities::default()),
                    ..Default::default()
                }))
                .await;
            }
            "thread/status/changed" => {
                let status = p.pointer("/status/type").and_then(Value::as_str).unwrap_or("");
                let mapped = match status {
                    "active" => RuntimeTaskStatus::Running,
                    "systemError" => RuntimeTaskStatus::Failed,
                    _ => RuntimeTaskStatus::Waiting,
                };
                let terminal = !mapped.is_active();
                let update = DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(mapped),
                    capabilities: Some(RuntimeTaskCapabilities { stop: mapped == RuntimeTaskStatus::Running, background: false }),
                    ..Default::default()
                };
                self.emit(if terminal { DriverEvent::RuntimeTaskCompleted(update) } else { DriverEvent::RuntimeTaskUpdated(update) }).await;
            }
            "thread/closed" => {
                {
                    // Its "Allow for this session" ends with it.
                    let mut st = self.state.lock().await;
                    st.subagents.remove(thread_id);
                    st.allowances.remove(thread_id);
                }
                self.emit(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(RuntimeTaskStatus::Completed),
                    capabilities: Some(RuntimeTaskCapabilities::default()),
                    ..Default::default()
                }))
                .await;
            }
            "error" => {
                let message = p.pointer("/error/message").and_then(Value::as_str).unwrap_or("Subagent failed").to_string();
                let retrying = p.get("willRetry").and_then(Value::as_bool).unwrap_or(false);
                let update = DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    status: Some(if retrying { RuntimeTaskStatus::Running } else { RuntimeTaskStatus::Failed }),
                    detail: Some(if retrying { format!("{message} (retrying)") } else { message }),
                    capabilities: Some(RuntimeTaskCapabilities { stop: retrying, background: false }),
                    ..Default::default()
                };
                self.emit(if retrying { DriverEvent::RuntimeTaskUpdated(update) } else { DriverEvent::RuntimeTaskCompleted(update) }).await;
            }
            _ => {}
        }
    }

    // Serialize binding with notifications so early root events are replayed in
    // wire order only after the start/resume/fork response identifies the root.
    async fn bind_thread(&self, thread_id: String, model: Option<String>) {
        let _gate = self.notification_gate.lock().await;
        let deferred = {
            let mut state = self.state.lock().await;
            state.thread_id = Some(thread_id.clone());
            if model.is_some() {
                state.model = model.clone();
            }
            std::mem::take(&mut state.deferred_notifications)
        };
        self.emit(DriverEvent::SessionBound { session_id: thread_id, model }).await;
        self.emit(DriverEvent::CommandsUpdated(crate::provider_commands(&json!([
            {"name":"review", "description":"Review changes; optionally base <branch> or commit <sha>"},
            {"name":"goal", "description":"Set the thread goal"},
            {"name":"rename", "description":"Rename this conversation"},
            {"name":"init", "description":"Write project instructions in AGENTS.md"}
        ]))))
        .await;
        for (method, params) in deferred {
            self.handle_bound_notification(&method, &params).await;
        }
    }

    async fn handle_notification(&self, method: &str, p: &Value) {
        let _gate = self.notification_gate.lock().await;
        {
            let mut state = self.state.lock().await;
            if state.thread_id.is_none() {
                state.deferred_notifications.push((method.to_string(), p.clone()));
                return;
            }
        }
        self.handle_bound_notification(method, p).await;
    }

    async fn handle_bound_notification(&self, method: &str, p: &Value) {
        if method == "thread/started" {
            self.handle_thread_started(&p["thread"]).await;
            return;
        }
        let root_thread_id = self.state.lock().await.thread_id.clone();
        if let Some(thread_id) = p.get("threadId").and_then(Value::as_str)
            && root_thread_id.as_deref() != Some(thread_id)
        {
            match child_notification_route(method) {
                ChildNotificationRoute::Activity => {
                    self.handle_subagent_notification(thread_id, method, p).await;
                    return;
                }
                ChildNotificationRoute::Forward => {
                    self.forward_child_delta(thread_id, method, p).await;
                    return;
                }
                ChildNotificationRoute::Drop => return,
                ChildNotificationRoute::Root => {}
            }
        }
        // A turn that already ended (Koko failed it after a stalled retry)
        // can still send items, retries and usage. They belong to no turn
        // Koko shows: never to a newer one. Its usage moves the baseline.
        // Another turn than the current one is an old one too; `turn/started`
        // is how the current turn changes.
        let named_turn = p.get("turnId").and_then(Value::as_str).or_else(|| p.pointer("/turn/id").and_then(Value::as_str));
        let stale = match named_turn.filter(|_| method != "turn/completed") {
            Some(turn) => {
                let mut st = self.state.lock().await;
                st.turn_is_stale(turn) || (method != "turn/started" && st.turn_id.as_deref().is_some_and(|current| current != turn))
            }
            None => false,
        };
        if let Some(turn) = named_turn.filter(|_| stale) {
            if method == "thread/tokenUsage/updated" {
                let mut st = self.state.lock().await;
                st.last_total_tokens = Some(p.pointer("/tokenUsage/total").map(parse_usage).unwrap_or_default());
            }
            tracing::debug!(method, turn, "dropped a notification from a Codex turn that already ended");
            return;
        }
        // Progress on the root turn means a retry recovered.
        if method.starts_with("item/") || matches!(method, "turn/started" | "turn/plan/updated") {
            let warned = {
                let mut st = self.state.lock().await;
                st.retrying = None;
                st.reconnect.take().is_some_and(|reconnect| reconnect.warned)
            };
            if warned {
                self.emit(DriverEvent::Notice {
                    level: NoticeLevel::Info,
                    text: String::new(),
                    data: Some(json!({ "kind": "stream_reconnect_cleared" })),
                })
                .await;
            }
        }
        match method {
            "account/rateLimits/updated" => {
                if let Some(limits) = parse_rate_limits(&p["rateLimits"]) {
                    self.emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                        context: None,
                        limits: Some(limits),
                        prompt_cache: None,
                    }))
                    .await;
                }
            }
            "turn/started" => {
                if let Some(id) = p.pointer("/turn/id").and_then(|i| i.as_str()) {
                    self.state.lock().await.turn_id = Some(id.to_string());
                }
            }
            "item/started" => self.handle_item(&p["item"], false).await,
            "item/completed" => self.handle_item(&p["item"], true).await,
            "item/agentMessage/delta" | "item/refusal/delta" => {
                if let (Some(id), Some(delta)) = (p.get("itemId").and_then(|i| i.as_str()), p.get("delta").and_then(|d| d.as_str())) {
                    self.emit(DriverEvent::TextDelta { message_id: id.to_string(), origin: EventOrigin::Root, delta: delta.to_string() })
                        .await;
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if let (Some(id), Some(delta)) = (p.get("itemId").and_then(|i| i.as_str()), p.get("delta").and_then(|d| d.as_str())) {
                    // Attribute reasoning to the turn's current message stream under the reasoning item id.
                    self.emit(DriverEvent::ThinkingDelta {
                        message_id: id.to_string(),
                        origin: EventOrigin::Root,
                        delta: delta.to_string(),
                    })
                    .await;
                }
            }
            "item/commandExecution/outputDelta" => {
                if let (Some(id), Some(delta)) = (p.get("itemId").and_then(|i| i.as_str()), p.get("delta").and_then(|d| d.as_str())) {
                    self.emit(DriverEvent::ToolOutputDelta { tool_call_id: id.to_string(), delta: delta.to_string() }).await;
                }
            }
            "turn/plan/updated" => {
                // Each update is the whole plan, shown like any harness's plan tool.
                let id = format!("plan:{}", uuid::Uuid::new_v4().simple());
                let plan = p.get("plan").cloned().unwrap_or_else(|| json!([]));
                let input = json!({ "explanation": p.get("explanation"), "plan": plan });
                self.emit(DriverEvent::ToolStarted(ToolCall { id: id.clone(), name: "update_plan".into(), input, parent_id: None })).await;
                self.emit(DriverEvent::ToolCompleted { tool_call_id: id, output: json!({ "plan": plan }), is_error: false }).await;
            }
            "thread/tokenUsage/updated" => {
                if let (Some(used_tokens), Some(window_tokens)) = (
                    p.pointer("/tokenUsage/last/totalTokens").and_then(Value::as_u64),
                    p.pointer("/tokenUsage/modelContextWindow").and_then(Value::as_u64),
                ) {
                    self.emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                        context: Some(koko_protocol::ContextUsage { used_tokens, window_tokens }),
                        limits: None,
                        prompt_cache: None,
                    }))
                    .await;
                }

                let total = p.pointer("/tokenUsage/total").map(parse_usage).unwrap_or_default();
                let last = p.pointer("/tokenUsage/last").map(parse_usage).unwrap_or_default();
                let mut st = self.state.lock().await;
                let delta = usage_delta(st.last_total_tokens.as_ref(), &total, &last);
                st.last_total_tokens = Some(total);
                drop(st);
                // An update for a turn that ended, or for another turn than the
                // current one, was dropped above and moved the baseline only. One
                // that comes before `turn/start` answers is this turn's.
                self.turn_usage.lock().await.get_or_insert_with(Usage::default).add(&delta);
            }
            "turn/completed" => {
                let turn = &p["turn"];
                {
                    let mut st = self.state.lock().await;
                    if let Some(id) = turn.get("id").and_then(Value::as_str) {
                        // Koko already ended this turn (a stalled retry), or
                        // it is not the turn running now: it must not end that one.
                        let other = st.turn_id.as_deref().is_some_and(|current| current != id);
                        if st.turn_is_stale(id) || other {
                            tracing::debug!(turn = id, "dropped the completion of a Codex turn that already ended");
                            return;
                        }
                        st.end_turn(id);
                    }
                    st.retrying = None;
                }
                // A turn that completes recovered: its reconnect warning goes.
                if turn.get("status").and_then(|s| s.as_str()).unwrap_or("completed") == "completed"
                    && self.state.lock().await.reconnect.take().is_some_and(|reconnect| reconnect.warned)
                {
                    self.emit(DriverEvent::Notice {
                        level: NoticeLevel::Info,
                        text: String::new(),
                        data: Some(json!({ "kind": "stream_reconnect_cleared" })),
                    })
                    .await;
                }
                let status = turn.get("status").and_then(|s| s.as_str()).unwrap_or("completed");
                let duration_ms = turn.get("durationMs").and_then(|d| d.as_u64()).unwrap_or(0);
                let usage = self.turn_usage.lock().await.take().unwrap_or_default();
                let anchors =
                    crate::TurnAnchors { turn_id: turn.get("id").and_then(|i| i.as_str()).map(str::to_string), previous_end: None };
                {
                    let mut st = self.state.lock().await;
                    st.turn_id = None;
                    st.message_ids.clear();
                    st.file_changes.clear();
                }
                self.pending_approvals.lock().await.clear();
                let ev = match status {
                    "completed" => DriverEvent::TurnCompleted {
                        stop_reason: StopReason::Completed,
                        usage,
                        cost_usd: None,
                        duration_ms,
                        anchors,
                        partial: false,
                    },
                    "interrupted" => DriverEvent::TurnCompleted {
                        stop_reason: StopReason::Interrupted,
                        usage,
                        cost_usd: None,
                        duration_ms,
                        anchors,
                        partial: true,
                    },
                    _ => {
                        let error = turn.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("turn failed").to_string();
                        let problem = crate::failure::classify_codex(turn.pointer("/error/codexErrorInfo"), &error);
                        DriverEvent::TurnFailed {
                            error,
                            problem,
                            accounting: Some(Box::new(crate::TurnAccounting { usage, cost_usd: None, duration_ms, partial: false })),
                        }
                    }
                };
                self.emit(ev).await;
            }
            "error" => {
                let msg = p.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("error").to_string();
                let retry = p.get("willRetry").and_then(|r| r.as_bool()).unwrap_or(false);
                let info = p.pointer("/error/codexErrorInfo");
                let reconnect = retry && is_reconnect(&msg, info);
                let key = retry_key(&msg, info);
                let mut silent = false;
                {
                    let mut st = self.state.lock().await;
                    // Each retry notice restarts the wait: Codex is still trying.
                    st.retrying = retry.then(|| RetryStall {
                        since: tokio::time::Instant::now(),
                        turn_id: p.get("turnId").and_then(Value::as_str).map(str::to_string).or_else(|| st.turn_id.clone()),
                        message: msg.clone(),
                        info: info.cloned(),
                    });
                    if reconnect {
                        let seen = match st.reconnect.as_mut() {
                            Some(episode) if episode.key == key => {
                                episode.seen += 1;
                                episode.seen
                            }
                            _ => {
                                st.reconnect = Some(Reconnect { key: key.clone(), seen: 1, warned: false });
                                1
                            }
                        };
                        // Codex's own counter wins when it writes one: the
                        // first failed attempt stays silent either way.
                        let attempt = reconnect_attempt(&msg).unwrap_or(seen);
                        silent = attempt < 2;
                        if !silent && let Some(episode) = st.reconnect.as_mut() {
                            episode.warned = true;
                        }
                    } else if !retry {
                        st.reconnect = None;
                    }
                }
                if !silent {
                    let mut data = p.clone();
                    if retry && let Some(data) = data.as_object_mut() {
                        // A stable identity, so repeats merge into one entry
                        // showing the latest attempt; a changed reason is new.
                        data.insert("kind".into(), json!(if reconnect { "stream_reconnect" } else { "provider_retry" }));
                        data.insert("key".into(), json!(key));
                    }
                    self.emit(DriverEvent::Notice {
                        level: if retry { NoticeLevel::Warning } else { NoticeLevel::Error },
                        text: if retry { format!("{msg} (retrying)") } else { msg },
                        data: Some(data),
                    })
                    .await;
                }
            }
            "mcpServer/startupStatus/updated" => {
                // A server that fails to start takes its tools with it, so
                // say so once in the thread. Starting, ready and cancelled
                // stay silent.
                let failed_name = (p.get("status").and_then(Value::as_str) == Some("failed"))
                    .then(|| p.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()))
                    .flatten();
                let first_failure = match failed_name {
                    Some(name) => self.state.lock().await.mcp_startup_failures.insert(name.to_string()),
                    None => false,
                };
                if let Some(name) = failed_name.filter(|_| first_failure) {
                    let reason = p
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|error| !error.is_empty())
                        .map(str::to_string)
                        .or_else(|| {
                            (p.get("failureReason").and_then(Value::as_str) == Some("reauthenticationRequired"))
                                .then(|| "sign in again to use its tools".to_string())
                        });
                    let text = match reason {
                        Some(reason) => format!("The MCP server {name} failed to start: {reason}"),
                        None => format!("The MCP server {name} failed to start, so its tools are missing."),
                    };
                    self.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None }).await;
                }
            }
            "warning" | "configWarning" | "deprecationNotice" => {
                let text = p.get("message").or_else(|| p.get("summary")).and_then(|m| m.as_str()).unwrap_or("").to_string();
                if !text.is_empty() {
                    self.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None }).await;
                }
            }
            "serverRequest/resolved" => {
                // A pending approval was resolved elsewhere (interrupt). Drop it if still pending.
                let rid = p.get("requestId").cloned().unwrap_or(Value::Null);
                let mut pend = self.pending_approvals.lock().await;
                if let Some(key) = pend.iter().find(|(_, (id, _))| *id == rid).map(|(k, _)| k.clone()) {
                    pend.remove(&key);
                    drop(pend);
                    self.emit(DriverEvent::PermissionWithdrawn { request_id: key, cause: None }).await;
                }
            }
            "thread/settings/updated" => {
                if let Some(model) = p.pointer("/threadSettings/model").and_then(|m| m.as_str()) {
                    let mut st = self.state.lock().await;
                    if st.model.as_deref() != Some(model) {
                        st.model = Some(model.to_string());
                        let tid = st.thread_id.clone().unwrap_or_default();
                        drop(st);
                        self.emit(DriverEvent::SessionBound { session_id: tid, model: Some(model.to_string()) }).await;
                    }
                }
            }
            _ => crate::diagnostics::record_unrecognized("codex", method, p),
        }
    }

    async fn handle_item(&self, item: &Value, completed: bool) {
        self.handle_item_for(None, item, completed).await;
    }

    /// Emit an item event for the root, or for the subagent thread `owner`
    /// when the item belongs to one.
    async fn emit_for(&self, owner: Option<&str>, event: DriverEvent) {
        match owner {
            Some(task_id) => self.emit(DriverEvent::SubagentOnly { task_id: task_id.to_string(), event: Box::new(event) }).await,
            None => self.emit(event).await,
        }
    }

    /// Streamed text, reasoning and command output of a subagent.
    async fn forward_child_delta(&self, thread_id: &str, method: &str, p: &Value) {
        let (Some(id), Some(delta)) = (p.get("itemId").and_then(Value::as_str), p.get("delta").and_then(Value::as_str)) else { return };
        let (message_id, delta) = (id.to_string(), delta.to_string());
        let event = match method {
            "item/agentMessage/delta" | "item/refusal/delta" => DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta },
            "item/commandExecution/outputDelta" => DriverEvent::ToolOutputDelta { tool_call_id: message_id, delta },
            _ => DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta },
        };
        self.emit_for(Some(thread_id), event).await;
    }

    /// Fold one thread item into driver events. `owner` is the subagent thread
    /// the item belongs to; its content then goes to that subagent's thread
    /// only, and runtime-task side effects are skipped.
    async fn handle_item_for(&self, owner: Option<&str>, item: &Value, completed: bool) {
        let ty = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let id = item.get("id").and_then(|i| i.as_str()).unwrap_or("").to_string();
        match ty {
            "userMessage" => {
                // A subagent's first input is the prompt it was launched with.
                if let Some(task_id) = owner {
                    let prompt = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|parts| {
                            parts.iter().filter_map(|part| part.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
                        })
                        .unwrap_or_default();
                    if !prompt.trim().is_empty() {
                        self.emit(DriverEvent::SubagentPrompt { task_id: task_id.to_string(), prompt }).await;
                    }
                }
            }
            "agentMessage" | "refusal" => {
                if completed {
                    if owner.is_none()
                        && item.get("delivery").and_then(Value::as_str) == Some("async")
                        && let Some(questions) =
                            item.get("questions").and_then(|v| serde_json::from_value::<Vec<koko_protocol::AsyncQuestion>>(v.clone()).ok())
                        && !id.is_empty()
                        && !questions.is_empty()
                    {
                        self.emit(DriverEvent::AsyncQuestions(koko_protocol::AsyncQuestionRequest { id: id.clone(), questions })).await;
                    }
                    let text = item
                        .get("text")
                        .and_then(|t| t.as_str())
                        .or_else(|| item.get("refusal").and_then(|t| t.as_str()))
                        .unwrap_or("")
                        .to_string();
                    self.emit_for(owner, DriverEvent::MessageCompleted { message_id: id, origin: EventOrigin::Root, text, thinking: None })
                        .await;
                }
            }
            "enteredReviewMode" | "exitedReviewMode" => {
                if completed {
                    let text = item.get("review").and_then(Value::as_str).unwrap_or(if item["type"] == "enteredReviewMode" {
                        "Review started"
                    } else {
                        "Review completed"
                    });
                    self.emit_for(
                        owner,
                        DriverEvent::MessageCompleted { message_id: id, origin: EventOrigin::Root, text: text.into(), thinking: None },
                    )
                    .await;
                }
            }
            "reasoning" => {
                if completed {
                    self.emit_for(owner, DriverEvent::ThinkingCompleted { message_id: id.clone(), origin: EventOrigin::Root }).await;
                    if owner.is_some() {
                        return;
                    }
                    let summary = item
                        .get("summary")
                        .and_then(|s| s.as_array())
                        .map(|a| a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join("\n\n"))
                        .unwrap_or_default();
                    if !summary.is_empty() {
                        // Reasoning belongs to the next agent message; surfaced as a notice with data for the UI.
                        self.emit(DriverEvent::Notice {
                            level: NoticeLevel::Info,
                            text: "reasoning".into(),
                            data: Some(json!({ "reasoning": summary, "item_id": id })),
                        })
                        .await;
                    }
                }
            }
            "commandExecution" => {
                if !completed {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall {
                            id,
                            name: "shell".into(),
                            input: json!({ "command": item.get("command"), "cwd": item.get("cwd"), "actions": item.get("commandActions") }),
                            parent_id: None,
                        }),
                    )
                    .await;
                } else {
                    let status = item.get("status").and_then(|s| s.as_str()).unwrap_or("");
                    self.emit_for(owner, DriverEvent::ToolCompleted {
                        tool_call_id: id.clone(),
                        output: json!({ "content": item.get("aggregatedOutput"), "exit_code": item.get("exitCode"), "status": status, "duration_ms": item.get("durationMs") }),
                        is_error: matches!(status, "failed" | "declined"),
                    })
                    .await;
                    if status == "inProgress"
                        && owner.is_none()
                        && let Some(process_id) = item.get("processId").and_then(Value::as_str)
                    {
                        let stats = RuntimeTaskStats { duration_ms: item.get("durationMs").and_then(Value::as_u64), ..Default::default() };
                        self.state.lock().await.background_processes.insert(process_id.to_string(), stats.clone());
                        self.emit(DriverEvent::RuntimeTaskStarted(codex_background_process(
                            process_id,
                            &json!({
                                "command": item.get("command"),
                                "cwd": item.get("cwd"),
                                "itemId": id,
                            }),
                            stats,
                        )))
                        .await;
                    }
                }
            }
            "fileChange" => {
                let changes = item.get("changes").cloned().unwrap_or(Value::Array(vec![]));
                if !completed {
                    self.state.lock().await.file_changes.insert(id.clone(), changes.clone());
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall {
                            id,
                            name: "apply_patch".into(),
                            input: json!({ "changes": changes }),
                            parent_id: None,
                        }),
                    )
                    .await;
                } else {
                    let status = item.get("status").and_then(|s| s.as_str()).unwrap_or("");
                    self.emit_for(
                        owner,
                        DriverEvent::ToolCompleted {
                            tool_call_id: id,
                            output: json!({ "status": status, "changes": changes }),
                            is_error: matches!(status, "failed" | "declined"),
                        },
                    )
                    .await;
                }
            }
            "mcpToolCall" => {
                let name = format!(
                    "mcp:{}/{}",
                    item.get("server").and_then(|s| s.as_str()).unwrap_or(""),
                    item.get("tool").and_then(|s| s.as_str()).unwrap_or("")
                );
                if !completed {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall {
                            id,
                            name,
                            input: item.get("arguments").cloned().unwrap_or(Value::Null),
                            parent_id: None,
                        }),
                    )
                    .await;
                } else {
                    let status = item.get("status").and_then(|s| s.as_str()).unwrap_or("");
                    let is_error = status == "failed" || !item.get("error").is_none_or(Value::is_null);
                    self.emit_for(
                        owner,
                        DriverEvent::ToolCompleted {
                            tool_call_id: id.clone(),
                            output: json!({ "result": item.get("result"), "error": item.get("error"), "status": status }),
                            is_error,
                        },
                    )
                    .await;
                    // A root call whose result arrived opened an app.
                    if owner.is_none()
                        && !is_error
                        && !item.get("result").is_none_or(Value::is_null)
                        && let (Some(server), Some(tool), Some(resource_uri)) = (
                            item.get("server").and_then(Value::as_str),
                            item.get("tool").and_then(Value::as_str),
                            crate::mcp_apps::codex_resource_uri(item),
                        )
                    {
                        self.emit(DriverEvent::McpAppFound { tool_call_id: id, server: server.into(), tool: tool.into(), resource_uri })
                            .await;
                    }
                }
            }
            "webSearch" => {
                if !completed {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall {
                            id,
                            name: "web_search".into(),
                            input: json!({ "query": item.get("query"), "action": item.get("action") }),
                            parent_id: None,
                        }),
                    )
                    .await;
                } else {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolCompleted { tool_call_id: id, output: json!({ "results": item.get("results") }), is_error: false },
                    )
                    .await;
                }
            }
            "dynamicToolCall" => {
                let name = item.get("tool").and_then(Value::as_str).unwrap_or("dynamic_tool").to_string();
                if !completed {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall {
                            id,
                            name,
                            input: item.get("arguments").cloned().unwrap_or(Value::Null),
                            parent_id: None,
                        }),
                    )
                    .await;
                } else {
                    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
                    let is_error = status == "failed" || item.get("success").and_then(Value::as_bool) == Some(false);
                    self.emit_for(owner, DriverEvent::ToolCompleted { tool_call_id: id, output: item.clone(), is_error }).await;
                }
            }
            "imageView" | "imageGeneration" => {
                if !completed {
                    self.emit_for(
                        owner,
                        DriverEvent::ToolStarted(ToolCall { id, name: ty.to_string(), input: item.clone(), parent_id: None }),
                    )
                    .await;
                } else {
                    self.emit_for(owner, DriverEvent::ToolCompleted { tool_call_id: id, output: item.clone(), is_error: false }).await;
                }
            }
            "collabAgentToolCall" => {
                let receiver_ids = item
                    .get("receiverThreadIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                // The spawn call carries the prompt each new subagent starts with.
                if item.get("tool").and_then(Value::as_str) == Some("spawnAgent")
                    && let Some(prompt) = item.get("prompt").and_then(Value::as_str).filter(|prompt| !prompt.trim().is_empty())
                {
                    for thread_id in &receiver_ids {
                        self.emit(DriverEvent::SubagentPrompt { task_id: thread_id.clone(), prompt: prompt.to_string() }).await;
                    }
                }
                for thread_id in receiver_ids {
                    self.ensure_subagent(&thread_id).await;
                }
                if let Some(states) = item.get("agentsStates").and_then(Value::as_object) {
                    for (thread_id, state) in states {
                        if !self.ensure_subagent(thread_id).await {
                            continue;
                        }
                        let status = codex_agent_status(state.get("status").and_then(Value::as_str).unwrap_or("running"));
                        let update = DriverRuntimeTaskUpdate {
                            id: thread_id.clone(),
                            status: Some(status),
                            detail: state.get("message").and_then(Value::as_str).map(str::to_string),
                            capabilities: Some(RuntimeTaskCapabilities { stop: status == RuntimeTaskStatus::Running, background: false }),
                            ..Default::default()
                        };
                        self.emit(if status.is_active() {
                            DriverEvent::RuntimeTaskUpdated(update)
                        } else {
                            DriverEvent::RuntimeTaskCompleted(update)
                        })
                        .await;
                    }
                }
            }
            "subAgentActivity" => {
                let Some(thread_id) = item.get("agentThreadId").and_then(Value::as_str) else { return };
                if !self.ensure_subagent(thread_id).await {
                    return;
                }
                let status = match item.get("kind").and_then(Value::as_str).unwrap_or("started") {
                    "interrupted" => RuntimeTaskStatus::Interrupted,
                    "completed" => RuntimeTaskStatus::Completed,
                    _ => RuntimeTaskStatus::Running,
                };
                let (model, effort) = codex_subagent_settings(item);
                let update = DriverRuntimeTaskUpdate {
                    id: thread_id.to_string(),
                    title: codex_agent_name(&item["agentPath"]),
                    model,
                    effort,
                    status: Some(status),
                    capabilities: Some(RuntimeTaskCapabilities { stop: status == RuntimeTaskStatus::Running, background: false }),
                    ..Default::default()
                };
                self.emit(if status.is_active() {
                    DriverEvent::RuntimeTaskUpdated(update)
                } else {
                    DriverEvent::RuntimeTaskCompleted(update)
                })
                .await;
            }
            "contextCompaction" => {
                self.emit(DriverEvent::Notice {
                    level: NoticeLevel::Info,
                    text: if completed { crate::mcp_apps::CONTEXT_COMPACTED } else { "Compacting context…" }.into(),
                    data: None,
                })
                .await;
            }
            _ => {}
        }
    }
}

fn codex_background_process(process_id: &str, value: &Value, stats: RuntimeTaskStats) -> DriverRuntimeTask {
    let command = value
        .get("command")
        .and_then(|command| {
            command
                .as_str()
                .map(str::to_string)
                .or_else(|| command.as_array().map(|parts| parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")))
        })
        .filter(|command| !command.trim().is_empty())
        .unwrap_or_else(|| "Background process".into());
    DriverRuntimeTask {
        id: format!("process:{process_id}"),
        kind: RuntimeTaskKind::Process,
        status: RuntimeTaskStatus::Running,
        title: crate::background_command_label(&command).chars().take(120).collect(),
        detail: value.get("cwd").and_then(Value::as_str).map(str::to_string),
        provider_type: Some("background_terminal".into()),
        parent_id: None,
        tool_call_id: value.get("itemId").and_then(Value::as_str).map(str::to_string),
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: true,
        last_tool_name: Some("shell".into()),
        usage: None,
        stats,
        capabilities: RuntimeTaskCapabilities { stop: true, background: false },
    }
}

fn process_stats_changed(before: &RuntimeTaskStats, after: &RuntimeTaskStats) -> bool {
    let cpu_changed = match (before.cpu_percent, after.cpu_percent) {
        (Some(before), Some(after)) => (before - after).abs() >= 1.0,
        (before, after) => before != after,
    };
    let memory_changed = match (before.rss_kb, after.rss_kb) {
        (Some(before), Some(after)) => before.abs_diff(after) >= 1024,
        (before, after) => before != after,
    };
    cpu_changed || memory_changed
}

fn codex_agent_status(status: &str) -> RuntimeTaskStatus {
    match status {
        "pendingInit" => RuntimeTaskStatus::Pending,
        "running" => RuntimeTaskStatus::Running,
        "interrupted" => RuntimeTaskStatus::Interrupted,
        "completed" | "shutdown" => RuntimeTaskStatus::Completed,
        "errored" | "notFound" => RuntimeTaskStatus::Failed,
        _ => RuntimeTaskStatus::Waiting,
    }
}

fn codex_item_label(item: &Value) -> Option<String> {
    match item.get("type").and_then(Value::as_str)? {
        "commandExecution" => Some("shell".into()),
        "fileChange" => Some("apply_patch".into()),
        "mcpToolCall" => Some(format!(
            "mcp:{}/{}",
            item.get("server").and_then(Value::as_str).unwrap_or(""),
            item.get("tool").and_then(Value::as_str).unwrap_or("")
        )),
        "webSearch" => Some("web_search".into()),
        "imageView" => Some("image_view".into()),
        "imageGeneration" => Some("image_generation".into()),
        "dynamicToolCall" => item.get("tool").and_then(Value::as_str).map(str::to_string).or_else(|| Some("tool".into())),
        _ => None,
    }
}

fn codex_item_detail(item: &Value) -> Option<String> {
    item.get("command")
        .or_else(|| item.get("query"))
        .or_else(|| item.get("tool"))
        .and_then(Value::as_str)
        .map(|detail| detail.lines().next().unwrap_or(detail).chars().take(160).collect())
}

fn tempfile_dir() -> Result<PathBuf> {
    let dir = std::env::temp_dir().join(format!("koko-codex-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// The tokens one `thread/tokenUsage/updated` adds. `total` is thread-wide and
/// `last` covers the newest model response. The first update after a spawn,
/// resume or fork has no baseline, and its total includes every earlier turn;
/// a total that went backwards (a rollback) can't be subtracted. Both count
/// `last`.
fn usage_delta(previous: Option<&Usage>, total: &Usage, last: &Usage) -> Usage {
    match previous {
        Some(prev)
            if total.input_tokens >= prev.input_tokens
                && total.output_tokens >= prev.output_tokens
                && total.cache_read_tokens >= prev.cache_read_tokens =>
        {
            Usage {
                input_tokens: total.input_tokens - prev.input_tokens,
                output_tokens: total.output_tokens - prev.output_tokens,
                cache_read_tokens: total.cache_read_tokens - prev.cache_read_tokens,
                cache_write_tokens: total.cache_write_tokens.saturating_sub(prev.cache_write_tokens),
                ..Usage::default()
            }
        }
        _ => last.clone(),
    }
}

/// Basis: `inputTokens` includes cache reads and writes. Stored as reported;
/// the store reduces it to fresh input, for old rows too.
fn parse_usage(u: &Value) -> Usage {
    let g = |k: &str| u.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
    Usage {
        input_tokens: g("inputTokens"),
        output_tokens: g("outputTokens"),
        cache_read_tokens: g("cachedInputTokens"),
        cache_write_tokens: g("cacheWriteInputTokens"),
        ..Usage::default()
    }
}

fn input_items(message: &UserMessage) -> Vec<Value> {
    let mut items = Vec::new();
    for part in &message.parts {
        match part {
            ContentPart::Text { text } => items.push(json!({ "type": "text", "text": text, "text_elements": [] })),
            ContentPart::FileMention { path } => items.push(json!({ "type": "text", "text": format!("@{path}"), "text_elements": [] })),
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                items.push(json!({ "type": "text", "text": thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()), "text_elements": [] }))
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                items.push(json!({ "type": "text", "text": pull_request_reference_text(owner, repo, *number, url, title), "text_elements": [] }))
            }
            ContentPart::Skill { name, path } => {
                // App-server currently expects both the visible `$skill` text
                // and the structured item that identifies the canonical file.
                items.push(json!({ "type": "text", "text": format!("${name}"), "text_elements": [] }));
                items.push(json!({ "type": "skill", "name": name, "path": path }));
            }
            ContentPart::Mention { name, path, display_name } => {
                // Plugins and apps: the `@name` token in the text plus a
                // `mention` item carrying the exact `plugin://` or `app://` id.
                items.push(json!({ "type": "text", "text": format!("@{name}"), "text_elements": [] }));
                items.push(json!({ "type": "mention", "name": display_name.as_deref().unwrap_or(name), "path": path }));
            }
            ContentPart::Image { media_type, data } => {
                if base64::engine::general_purpose::STANDARD.decode(data).is_ok() {
                    items.push(json!({ "type": "image", "url": format!("data:{media_type};base64,{data}"), "detail": "auto" }));
                }
            }
            ContentPart::Attachment { name, .. } => {
                items.push(json!({ "type": "text", "text": format!("[attached file: {name}]"), "text_elements": [] }))
            }
            ContentPart::Audio { name, .. } => items.push(json!({
                "type": "text",
                "text": format!("[attached audio: {}]", name.as_deref().unwrap_or("recording")),
                "text_elements": []
            })),
            ContentPart::Media { .. } => items.push(json!({ "type": "text", "text": "[image]", "text_elements": [] })),
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(text) = part.orchestration_text() {
                    items.push(json!({ "type": "text", "text": text, "text_elements": [] }));
                }
            }
        }
    }
    items
}

#[async_trait]
impl AgentSession for Handle {
    fn background_compaction(&self) -> crate::BackgroundCompaction {
        if self.0.native_compaction.load(Ordering::Relaxed) {
            crate::BackgroundCompaction::Native
        } else {
            crate::BackgroundCompaction::Koko
        }
    }

    async fn mcp_app_tools(&self, server: &str) -> Result<Vec<Value>> {
        let thread_id = self.0.state.lock().await.thread_id.clone().ok_or_else(|| DriverError::Protocol("no Codex thread".into()))?;
        let response = self
            .0
            .call("mcpServerStatus/list", json!({ "threadId": thread_id, "serverName": server, "detail": "toolsAndAuthOnly" }))
            .await?;
        let entry = response
            .get("data")
            .and_then(Value::as_array)
            .and_then(|data| data.iter().find(|entry| entry.get("name").and_then(Value::as_str) == Some(server)));
        Ok(match entry.and_then(|entry| entry.get("tools")) {
            Some(Value::Object(tools)) => tools.values().cloned().collect(),
            Some(Value::Array(tools)) => tools.clone(),
            _ => Vec::new(),
        })
    }
    async fn mcp_app_call(&self, server: &str, tool: &str, arguments: Value) -> Result<Value> {
        let thread_id = self.0.state.lock().await.thread_id.clone().ok_or_else(|| DriverError::Protocol("no Codex thread".into()))?;
        let response = self
            .0
            .call("mcpServer/tool/call", json!({ "threadId": thread_id, "server": server, "tool": tool, "arguments": arguments }))
            .await?;
        Ok(crate::mcp_apps::call_tool_result(&response))
    }
    async fn mcp_app_read(&self, server: &str, uri: &str) -> Result<Value> {
        let thread_id = self.0.state.lock().await.thread_id.clone().ok_or_else(|| DriverError::Protocol("no Codex thread".into()))?;
        let response = self.0.call("mcpServer/resource/read", json!({ "threadId": thread_id, "server": server, "uri": uri })).await?;
        Ok(json!({ "contents": response.get("contents").cloned().unwrap_or_else(|| json!([])) }))
    }
    fn pid(&self) -> Option<u32> {
        self.0.child.pid()
    }
    async fn compact(&self) -> Result<()> {
        let thread_id = self.0.state.lock().await.thread_id.clone().ok_or_else(|| DriverError::Protocol("no Codex thread".into()))?;
        *self.0.turn_usage.lock().await = None;
        self.0.start_turn("thread/compact/start", json!({ "threadId": thread_id })).await.map(|_| ())
    }

    async fn send_message(&self, message_id: &str, message: &UserMessage) -> Result<()> {
        let s = &self.0;
        let (thread_id, mode, model, effort, sandbox, configured_sandbox, managed) = {
            let st = s.state.lock().await;
            (
                st.thread_id.clone().ok_or_else(|| DriverError::Protocol("no codex thread".into()))?,
                st.mode,
                st.model.clone(),
                st.effort.clone(),
                st.sandbox,
                st.configured_sandbox.clone(),
                st.managed.clone(),
            )
        };
        let text = message
            .parts
            .iter()
            .filter_map(|part| match part {
                ContentPart::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();
        let mut words = text.trim().splitn(2, char::is_whitespace);
        let command = words.next().unwrap_or("");
        let arguments = words.next().unwrap_or("").trim();
        if command == "/review" {
            let target = if arguments.is_empty() {
                json!({"type":"uncommittedChanges"})
            } else if let Some(branch) = arguments.strip_prefix("base ").map(str::trim).filter(|s| !s.is_empty()) {
                json!({"type":"baseBranch", "branch":branch})
            } else if let Some(sha) = arguments.strip_prefix("commit ").map(str::trim).filter(|s| !s.is_empty()) {
                json!({"type":"commit", "sha":sha})
            } else {
                return Err(DriverError::Protocol("Use /review, /review base <branch>, or /review commit <sha>.".into()));
            };
            s.start_turn("review/start", json!({"threadId":thread_id, "target":target, "delivery":"inline"})).await?;
            return Ok(());
        }
        if matches!(command, "/goal" | "/rename") {
            // Whole word only: "edition" and "editing" still set a goal.
            let text = if command == "/goal" && arguments.split_whitespace().next() == Some("edit") {
                let response = s.call("thread/goal/get", json!({"threadId":thread_id})).await?;
                match response.pointer("/goal/objective").and_then(Value::as_str) {
                    Some(objective) => format!("Current goal: {objective}"),
                    None => "No goal is set for this thread.".into(),
                }
            } else {
                if arguments.is_empty() {
                    return Err(DriverError::Protocol(format!("Add text after {command} and send again.")));
                }
                let (method, params) = if command == "/goal" {
                    ("thread/goal/set", json!({"threadId":thread_id, "objective":arguments}))
                } else {
                    ("thread/name/set", json!({"threadId":thread_id, "name":arguments}))
                };
                s.call(method, params).await?;
                if command == "/rename" {
                    s.emit(DriverEvent::SessionMetadata { title: Some(arguments.into()), effort: None }).await;
                }
                if command == "/goal" { format!("Goal set: {arguments}") } else { format!("Renamed to {arguments}") }
            };
            s.emit(DriverEvent::MessageCompleted { message_id: message_id.into(), origin: EventOrigin::Root, text, thinking: None }).await;
            s.emit(DriverEvent::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 0,
                anchors: crate::TurnAnchors::default(),
                partial: false,
            })
            .await;
            return Ok(());
        }
        let policy = policy_for_managed(mode, managed.as_ref());
        let mut params = json!({
            "threadId": thread_id,
            "clientUserMessageId": message_id,
            "input": input_items(message),
            "approvalPolicy": policy.approval,
            "approvalsReviewer": policy.reviewer,
        });
        // Only a mode change names a sandbox: otherwise the thread keeps the one
        // it started with, built from the user's config.toml.
        let sandbox_changed = policy.sandbox != sandbox;
        if sandbox_changed {
            params["sandboxPolicy"] = sandbox_policy_for_managed(mode, configured_sandbox.as_ref(), managed.as_ref());
        }
        if let Some(m) = model {
            params["model"] = Value::String(m);
        }
        if let Some(effort) = effort {
            params["effort"] = Value::String(effort);
        }
        if command == "/init" {
            params["input"] = json!([{"type":"text", "text":"Inspect this repository and write or update AGENTS.md with concise, accurate instructions for coding agents: architecture, setup, build and test commands, conventions, and important pitfalls. Preserve existing project guidance. Verify commands against the repository.", "text_elements":[]}]);
        }
        let resp = s.start_turn("turn/start", params).await?;
        let mut st = s.state.lock().await;
        if sandbox_changed {
            st.sandbox = policy.sandbox;
        }
        // A turn that already completed (before this answer came) is not current.
        if let Some(id) = resp.pointer("/turn/id").and_then(|i| i.as_str())
            && !st.turn_ended(id)
        {
            st.turn_id = Some(id.to_string());
        }
        Ok(())
    }

    async fn steer(&self, message_id: &str, message: &UserMessage) -> Result<()> {
        let (thread_id, turn_id) = {
            let state = self.0.state.lock().await;
            (state.thread_id.clone(), state.turn_id.clone())
        };
        let (Some(thread_id), Some(turn_id)) = (thread_id, turn_id) else {
            return Err(DriverError::Protocol("The turn has ended. Submit your answer again to continue the conversation.".into()));
        };
        self.0
            .call(
                "turn/steer",
                json!({
                    "threadId": thread_id, "expectedTurnId": turn_id,
                    "clientUserMessageId": message_id, "input": input_items(message),
                }),
            )
            .await
            .map(|_| ())
    }

    async fn interrupt(&self) -> Result<()> {
        let (thread_id, turn_id) = {
            let st = self.0.state.lock().await;
            (st.thread_id.clone(), st.turn_id.clone())
        };
        match (thread_id, turn_id) {
            (Some(t), Some(turn)) => self.0.call("turn/interrupt", json!({ "threadId": t, "turnId": turn })).await.map(|_| ()),
            _ => Ok(()),
        }
    }

    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()> {
        if mode == PermissionMode::Auto {
            // Refuse before the mode changes, so the running session stays usable as it was.
            let binary = self.0.state.lock().await.binary.clone();
            if let Some(binary) = binary {
                let version = one_shot_cli_version(&binary).await;
                if let Some(refusal) = auto_mode_refusal(ProviderKind::Codex, version.as_deref(), AUTO_MIN_VERSION) {
                    return Err(refusal);
                }
            }
        }
        let mut state = self.0.state.lock().await;
        let mode = state.managed.as_ref().map_or(mode, |managed| clamp_mode(mode, managed));
        if state.mode != mode {
            // "Allow for this session" holds within one permission mode.
            state.end_allowances();
        }
        state.mode = mode;
        Ok(())
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        self.0.state.lock().await.model = Some(model.to_string());
        Ok(())
    }

    async fn set_effort(&self, effort: &str) -> Result<()> {
        self.0.state.lock().await.effort = Some(effort.to_string());
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()> {
        let Some((id, kind)) = self.0.pending_approvals.lock().await.get(request_id).cloned() else {
            return Err(DriverError::Protocol(format!("no pending approval {request_id}")));
        };
        if matches!(kind, ApprovalKind::UserInput | ApprovalKind::Elicitation) {
            let response = match decision {
                ApprovalDecision::Submit { response } => response.clone(),
                ApprovalDecision::Deny { .. } if matches!(kind, ApprovalKind::Elicitation) => json!({ "action": "decline" }),
                ApprovalDecision::Deny { .. } => json!({ "answers": {} }),
                _ => return Err(DriverError::Protocol("this request needs an answer".into())),
            };
            self.0.respond(&id, Ok(response)).await?;
            self.0.pending_approvals.lock().await.remove(request_id);
            return Ok(());
        }
        if matches!(decision, ApprovalDecision::Submit { .. }) {
            return Err(DriverError::Protocol("expected permission decision".into()));
        }
        let always = matches!(decision, ApprovalDecision::AllowAlways);
        let response = match (&kind, decision) {
            // Granted exactly as asked, for this turn only, whatever the answer:
            // a session grant would let later network access and writes outside
            // the workspace run unasked, and Codex keeps it past a mode change.
            (ApprovalKind::Permissions(asked), ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => {
                json!({ "permissions": asked, "scope": "turn" })
            }
            (ApprovalKind::Permissions(_), _) => json!({ "permissions": {}, "scope": "turn" }),
            // Codex's `acceptForSession` would keep its own grant past a mode
            // change; Koko's allowance remembers "for this session" instead.
            (_, ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => json!({ "decision": "accept" }),
            (_, _) => json!({ "decision": "decline" }),
        };
        self.0.respond(&id, Ok(response)).await?;
        self.0.pending_approvals.lock().await.remove(request_id);
        if always && let ApprovalKind::Session(Some(grant)) = kind {
            let mut st = self.0.state.lock().await;
            // A mode change or close while the card was on screen ended the allowances.
            if st.allowance_epoch == grant.epoch {
                st.allowances.entry(grant.thread).or_default().insert(grant.kind);
            }
        }
        Ok(())
    }

    async fn respond_app_tool(&self, request_id: &str, result: std::result::Result<Value, String>) -> Result<()> {
        let pending = self
            .0
            .pending_app_tools
            .lock()
            .await
            .remove(request_id)
            .ok_or_else(|| DriverError::Protocol("Codex dynamic tool request has expired".into()))?;
        let current_turn = self.0.state.lock().await.turn_id.clone();
        if pending.turn_id.is_some() && pending.turn_id != current_turn {
            let error = "Codex dynamic tool request belongs to a finished turn".to_string();
            let response_result = self.0.respond(&pending.provider_id, Err(error.clone())).await;
            return response_result.map_err(|_| DriverError::Protocol(error));
        }
        let response = match result {
            Ok(data) => json!({
                "success": true,
                "contentItems": [{ "type": "inputText", "text": serde_json::to_string(&data).unwrap_or_else(|_| "null".into()) }]
            }),
            Err(error) => json!({
                "success": false,
                "contentItems": [{ "type": "inputText", "text": error }]
            }),
        };
        self.0.respond(&pending.provider_id, Ok(response)).await
    }

    async fn stop_runtime_task(&self, task: &RuntimeTask) -> Result<()> {
        match task.kind {
            RuntimeTaskKind::Process => {
                let process_id = task.id.strip_prefix("process:").unwrap_or(&task.id);
                let thread_id =
                    self.0.state.lock().await.thread_id.clone().ok_or_else(|| DriverError::Protocol("no Codex thread".into()))?;
                let result =
                    self.0.call("thread/backgroundTerminals/terminate", json!({ "threadId": thread_id, "processId": process_id })).await?;
                if result.get("terminated").and_then(Value::as_bool) == Some(false) {
                    return Err(DriverError::Protocol("Codex could not terminate this background process".into()));
                }
                self.0.state.lock().await.stopping_processes.insert(process_id.to_string());
                Ok(())
            }
            RuntimeTaskKind::Agent => {
                let thread_id = task.provider_thread_id.as_deref().unwrap_or(&task.id);
                let mut turn_id = self.0.state.lock().await.subagents.get(thread_id).cloned().flatten();
                if turn_id.is_none() {
                    turn_id = self.0.active_subagent_turn(thread_id).await?;
                }
                let turn_id = turn_id.ok_or_else(|| DriverError::Unsupported("this subagent has no active turn to interrupt".into()))?;
                self.0.call("turn/interrupt", json!({ "threadId": thread_id, "turnId": turn_id })).await.map(|_| ())
            }
            RuntimeTaskKind::Monitor => Err(DriverError::Unsupported("Codex does not expose a targeted monitor stop".into())),
        }
    }

    async fn close(&self) -> Result<()> {
        self.0.closed.store(true, Ordering::Relaxed);
        // The thread unloads: its "Allow for this session" ends with it.
        self.0.state.lock().await.end_allowances();
        self.0.child.close().await;
        Ok(())
    }
}

/// The main Codex allowance in an `account/rateLimits/read` answer. The
/// legacy `rateLimits` snapshot can name another limit (Spark).
fn account_limits(result: &Value) -> Option<Vec<koko_protocol::UsageLimit>> {
    result.pointer("/rateLimitsByLimitId/codex").and_then(parse_rate_limits).or_else(|| parse_rate_limits(&result["rateLimits"]))
}

/// The windows of one rate-limit snapshot. A snapshot for a model-specific
/// limit (Spark) is ignored so it never replaces the main allowance; older
/// versions omit `limitId`.
fn parse_rate_limits(value: &Value) -> Option<Vec<koko_protocol::UsageLimit>> {
    if !value.is_object() {
        return None;
    }
    if value.get("limitId").and_then(Value::as_str).is_some_and(|id| id != "codex") {
        return None;
    }
    let limits = [("primary", "Primary"), ("secondary", "Secondary")]
        .into_iter()
        .filter_map(|(key, label)| {
            let window = &value[key];
            let used_percent = window.get("usedPercent")?.as_f64()?;
            if !used_percent.is_finite() {
                return None;
            }
            let window_minutes = window.get("windowDurationMins").and_then(Value::as_u64);
            let name = label.to_string();
            Some(koko_protocol::UsageLimit {
                name,
                used_percent,
                window_minutes,
                resets_at: window.get("resetsAt").and_then(Value::as_i64),
                resets_text: None,
            })
        })
        .collect::<Vec<_>>();
    if limits.is_empty() { None } else { Some(limits) }
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_mode, ensure_requested_codex_model, managed_sandbox, parse_codex_model, policy_for_managed, sandbox_policy_for_managed,
    };
    use koko_protocol::PermissionMode;
    use serde_json::json;

    #[tokio::test]
    async fn subagent_settings_follow_the_child_in_either_notification_order() {
        use super::*;

        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(16);
        let session = test_session(child, events, Some("root"), None);
        let snapshot = |id: &str| {
            json!({"thread": {
                "id": id, "source": {"subAgent": {"thread_spawn": {"parent_thread_id": "root", "agent_path": "/root/check_tests", "agent_nickname": null}}},
                "model": "snapshot", "reasoningEffort": "medium"
            }})
        };
        session.handle_notification("thread/started", &snapshot("first")).await;
        assert!(matches!(rx.try_recv(), Ok(DriverEvent::RuntimeTaskStarted(t))
            if t.id == "first" && t.title == "check tests" && t.model.as_deref() == Some("snapshot") && t.effort.as_deref() == Some("medium")));

        let spawn = json!({
            "type": "collabAgentToolCall", "tool": "spawnAgent", "receiverThreadIds": ["second"],
            "model": "requested", "reasoningEffort": "low"
        });
        session.handle_item(&spawn, true).await;
        assert!(matches!(rx.try_recv(), Ok(DriverEvent::RuntimeTaskStarted(t))
            if t.id == "second" && t.model.is_none() && t.effort.is_none()));

        let activity = json!({
            "type": "subAgentActivity", "kind": "started", "agentThreadId": "second",
            "model": "resolved", "reasoningEffort": "high"
        });
        session.handle_item(&activity, false).await;
        assert!(matches!(rx.try_recv(), Ok(DriverEvent::RuntimeTaskUpdated(t))
            if t.id == "second" && t.model.as_deref() == Some("resolved") && t.effort.as_deref() == Some("high")));
        session.handle_notification("thread/started", &snapshot("second")).await;
        assert!(matches!(rx.try_recv(), Ok(DriverEvent::RuntimeTaskUpdated(t))
            if t.id == "second" && t.title.as_deref() == Some("check tests") && t.status.is_none() && t.model.as_deref() == Some("snapshot") && t.effort.as_deref() == Some("medium")));
        session.child.kill().await;
    }

    #[tokio::test]
    async fn subagent_lookup_only_requests_the_latest_turn_without_items() {
        use super::*;

        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, _rx) = mpsc::channel(8);
        let session = test_session(child, events, Some("root"), None);
        for (status, expected) in [("inProgress", Some("latest")), ("completed", None)] {
            let child = session.clone();
            let lookup = tokio::spawn(async move { child.active_subagent_turn("child").await });
            let request =
                tokio::time::timeout(std::time::Duration::from_secs(2), session.child.lines.lock().await.recv()).await.unwrap().unwrap();
            assert_eq!(request["method"], "thread/turns/list");
            assert_eq!(request["params"], json!({"threadId":"child","sortDirection":"desc","limit":1,"itemsView":"notLoaded"}));
            let reply = session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap();
            reply.send(Ok(json!({"data":[{"id":"latest","status":status}]}))).unwrap();
            assert_eq!(lookup.await.unwrap().unwrap().as_deref(), expected);
        }
        session.child.kill().await;
    }

    #[test]
    fn model_catalog_preserves_exact_ids_defaults_and_effort_levels() {
        let model = parse_codex_model(&json!({
            "model": "gpt-6-astra",
            "displayName": "GPT-6 Astra",
            "supportedReasoningEfforts": [
                {"reasoningEffort": "low"},
                {"reasoningEffort": "high"},
                {"reasoningEffort": "max"}
            ],
            "defaultReasoningEffort": "high",
            "isDefault": true
        }))
        .expect("visible model");

        assert_eq!(model.id, "gpt-6-astra");
        assert_eq!(model.display_name, "GPT-6 Astra");
        assert_eq!(model.efforts, ["low", "high", "max"]);
        assert_eq!(model.default_effort.as_deref(), Some("high"));
        assert!(model.is_default);
    }

    #[test]
    fn model_catalog_excludes_hidden_and_malformed_entries() {
        assert!(parse_codex_model(&json!({"model": "internal", "hidden": true})).is_none());
        assert!(parse_codex_model(&json!({"displayName": "Missing selector"})).is_none());
    }

    #[test]
    fn explicit_model_must_not_silently_fall_back() {
        assert!(ensure_requested_codex_model(Some("custom/luna"), Some("gpt-6-astra")).is_err());
        assert!(ensure_requested_codex_model(Some("custom/luna"), Some("custom/luna")).is_ok());
        assert!(ensure_requested_codex_model(None, Some("gpt-6-astra")).is_ok());
        assert!(ensure_requested_codex_model(Some("custom/luna"), None).is_ok());
    }

    #[test]
    fn managed_requirements_map_to_modes_and_clamp() {
        let managed = managed_sandbox(&json!({
            "requirements": { "allowedSandboxModes": ["read-only", "workspace-write"] }
        }))
        .unwrap();
        assert_eq!(managed.modes, [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto]);
        assert!(managed.workspace_write);
        assert_eq!(clamp_mode(PermissionMode::FullAccess, &managed), PermissionMode::Auto);
        assert_eq!(clamp_mode(PermissionMode::Supervised, &managed), PermissionMode::Supervised);
        assert_eq!(policy_for_managed(PermissionMode::Supervised, Some(&managed)).sandbox, "workspace-write");

        let read_only = managed_sandbox(&json!({ "requirements": { "allowedSandboxModes": ["read-only"] } })).unwrap();
        assert_eq!(read_only.modes, [PermissionMode::Supervised]);
        assert_eq!(clamp_mode(PermissionMode::FullAccess, &read_only), PermissionMode::Supervised);
        assert_eq!(policy_for_managed(PermissionMode::Supervised, Some(&read_only)).sandbox, "read-only");
        assert_eq!(sandbox_policy_for_managed(PermissionMode::Supervised, None, Some(&read_only)), json!({ "type": "readOnly" }));

        let workspace_only = managed_sandbox(&json!({ "allowed_sandbox_modes": ["workspace_write"] })).unwrap();
        assert_eq!(clamp_mode(PermissionMode::Supervised, &workspace_only), PermissionMode::AcceptEdits);

        // No requirements or an unknown shape is no restriction.
        assert!(managed_sandbox(&json!({})).is_none());
        assert!(managed_sandbox(&json!({ "requirements": null })).is_none());
        assert!(managed_sandbox(&json!({ "requirements": { "allowedSandboxModes": [] } })).is_none());
        assert!(managed_sandbox(&json!({ "requirements": { "allowedSandboxModes": ["something-new"] } })).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn model_discovery_uses_project_and_configured_environment() {
        use crate::{AgentDriver, ProbeContext};

        let fixture = tempfile::tempdir().unwrap();
        std::fs::write(fixture.path().join("project-marker"), "present").unwrap();
        let binary = fixture.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'codex-cli 0.154.0\n'
  exit 0
fi
[ "$1" = "app-server" ] || exit 2
IFS= read -r initialize
printf '{"id":1,"result":{}}\n'
IFS= read -r initialized
IFS= read -r models
if [ "$CODEX_DISCOVERY_FIXTURE" = "from-env" ] && [ -f project-marker ]; then
  printf '{"id":2,"result":{"data":[{"model":"custom/from-context","displayName":"Context model","supportedReasoningEfforts":[{"reasoningEffort":"max"}],"defaultReasoningEffort":"max","isDefault":true}]}}\n'
else
  printf '{"id":2,"result":{"data":[]}}\n'
fi
"##,
        )
        .unwrap();

        let status = super::CodexDriver
            .probe_with_context(&ProbeContext {
                binary: Some(binary),
                cwd: Some(fixture.path().to_path_buf()),
                env: [("CODEX_DISCOVERY_FIXTURE".into(), "from-env".into())].into(),
            })
            .await;

        assert!(status.available);
        assert_eq!(status.models.len(), 1);
        assert_eq!(status.models[0].id, "custom/from-context");
        assert_eq!(status.models[0].efforts, ["max"]);
        assert_eq!(status.models[0].default_effort.as_deref(), Some("max"));
    }

    #[test]
    fn dynamic_tools_accept_shared_gateway_credentials_without_using_mcp() {
        use super::*;
        use crate::{NativeToolDefinition, NativeToolRestrictions};

        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![NativeToolDefinition {
                name: "koko_collaboration_read".into(),
                description: "Read collaboration state".into(),
                input_schema: json!({"type":"object"}),
            }],
            restrictions: NativeToolRestrictions::default(),
        };
        assert!(validate_codex_bridge(&bridge).is_ok());

        let mut restricted = bridge;
        restricted.restrictions.require_enforcement = true;
        assert!(matches!(
            validate_codex_bridge(&restricted),
            Err(DriverError::Unsupported(message)) if message.contains("cannot enforce coordinator restrictions")
        ));
    }

    #[tokio::test]
    async fn dynamic_tool_requests_round_trip_with_native_ids() {
        use super::*;
        use crate::{NativeToolDefinition, NativeToolRestrictions};

        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let mut state = State::new(PermissionMode::Supervised);
        state.thread_id = Some("root".into());
        state.turn_id = Some("turn-1".into());
        let session = CodexSession::new(
            child.clone(),
            events,
            state,
            Some(NativeToolBridge {
                stdio_command: None,
                server_name: "koko".into(),
                endpoint: None,
                authorization: None,
                coordinator_instructions: None,
                guide: None,
                tools: vec![NativeToolDefinition {
                    name: "koko_collaboration_read".into(),
                    description: "Read collaboration state".into(),
                    input_schema: json!({"type":"object"}),
                }],
                restrictions: NativeToolRestrictions::default(),
            }),
        );

        session
            .handle_server_request(
                json!(17),
                "item/tool/call",
                &json!({"callId":"call-17","threadId":"root","turnId":"turn-1","tool":"koko_collaboration_read","arguments":{"group_id":"g"}}),
            )
            .await;
        assert!(matches!(
            rx.recv().await,
            Some(DriverEvent::AppToolRequest { request_id, name, arguments })
                if request_id == "call-17" && name == "koko_collaboration_read" && arguments["group_id"] == "g"
        ));

        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
        handle.respond_app_tool("call-17", Ok(json!({"messages":[]}))).await.unwrap();
        assert!(session.pending_app_tools.lock().await.is_empty());
        handle.close().await.unwrap();
    }

    #[tokio::test]
    async fn questions_round_trip_and_withdraw_on_provider_resolution() {
        use super::*;

        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = test_session(child.clone(), events, Some("test"), None);
        session
            .handle_server_request(json!(42), "item/tool/requestUserInput", &json!({"questions":[{"id":"choice", "question":"Which?"}]}))
            .await;
        let Some(DriverEvent::PermissionRequest { request_id, tool_name, .. }) = rx.recv().await else {
            panic!("missing question");
        };
        assert_eq!(tool_name, "request_user_input");
        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(session.child.clone()));
        let answer = json!({"answers":{"choice":{"answers":["Custom answer"]}}});
        handle.respond_permission(&request_id, &ApprovalDecision::Submit { response: answer.clone() }).await.unwrap();
        let wire = tokio::time::timeout(std::time::Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() })
            .await
            .unwrap();
        assert_eq!(wire["id"], 42);
        assert_eq!(wire["result"], answer);
        session.handle_server_request(json!(43), "item/tool/requestUserInput", &json!({"questions":[]})).await;
        let _ = rx.recv().await;
        session.handle_notification("serverRequest/resolved", &json!({"requestId":43})).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::PermissionWithdrawn { .. })));
        assert!(session.pending_approvals.lock().await.is_empty());
        child.kill().await;
    }
    #[test]
    fn installed_plugins_become_mentionable_catalog_entries() {
        let result = json!({
            "marketplaces": [{
                "name": "openai-bundled",
                "plugins": [
                    { "id": "computer-use@openai-bundled", "name": "computer-use", "installed": true, "enabled": true,
                      "interface": { "displayName": "Computer Use", "shortDescription": "Control Mac apps from ChatGPT" } },
                    { "id": "unified-computer-use@openai-bundled", "name": "unified-computer-use", "installed": true, "enabled": true,
                      "interface": { "displayName": null } },
                    { "id": "sites@openai-bundled", "name": "sites", "installed": false, "enabled": true,
                      "interface": { "displayName": "Sites" } }
                ]
            }]
        });
        let plugins = installed_plugins(&result);
        assert_eq!(plugins.len(), 1);
        let plugin = &plugins[0];
        assert_eq!(plugin.name, "computer-use");
        assert_eq!(plugin.display_name.as_deref(), Some("Computer Use"));
        assert_eq!(plugin.path, "plugin://computer-use@openai-bundled");
        assert_eq!(plugin.scope, SkillScope::Plugin);
        assert!(plugin.enabled);
    }

    #[test]
    fn plugin_mentions_send_the_token_and_a_structured_mention_item() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Mention {
                    name: "computer-use".into(),
                    path: "plugin://computer-use@openai-bundled".into(),
                    display_name: Some("Computer Use".into()),
                },
                ContentPart::Text { text: " open Finder".into() },
            ],
        };
        let items = input_items(&message);
        assert_eq!(items[0]["text"], "@computer-use");
        assert_eq!(items[1], json!({ "type": "mention", "name": "Computer Use", "path": "plugin://computer-use@openai-bundled" }));
        assert_eq!(items[2]["text"], " open Finder");
    }

    use std::collections::HashMap;

    use super::{
        ChildNotificationRoute, child_notification_route, codex_agent_status, codex_background_process, codex_subagent_turn_status,
        input_items, installed_plugins, process_stats_changed, should_register_subagent,
    };
    use koko_protocol::{ContentPart, RuntimeTaskKind, RuntimeTaskStats, RuntimeTaskStatus, SkillScope, UserMessage};

    #[test]
    fn sends_codex_skills_as_visible_text_and_structured_items() {
        let message = UserMessage {
            parts: vec![ContentPart::Skill { name: "Expo UI SwiftUI".into(), path: "/skills/expo-ui-swiftui/SKILL.md".into() }],
        };
        assert_eq!(
            input_items(&message),
            vec![
                json!({ "type": "text", "text": "$Expo UI SwiftUI", "text_elements": [] }),
                json!({ "type": "skill", "name": "Expo UI SwiftUI", "path": "/skills/expo-ui-swiftui/SKILL.md" }),
            ]
        );
    }

    #[test]
    fn maps_subagent_states_and_background_terminal_inventory() {
        assert_eq!(codex_agent_status("pendingInit"), RuntimeTaskStatus::Pending);
        assert_eq!(codex_agent_status("running"), RuntimeTaskStatus::Running);
        assert_eq!(codex_agent_status("completed"), RuntimeTaskStatus::Completed);
        assert_eq!(codex_agent_status("errored"), RuntimeTaskStatus::Failed);
        assert_eq!(codex_subagent_turn_status(Some("completed")), RuntimeTaskStatus::Completed);
        assert_eq!(codex_subagent_turn_status(Some("failed")), RuntimeTaskStatus::Failed);
        assert_eq!(codex_subagent_turn_status(Some("interrupted")), RuntimeTaskStatus::Interrupted);

        let task = codex_background_process(
            "42",
            &json!({ "command": ["pnpm", "dev"], "cwd": "/tmp/project", "itemId": "item-9" }),
            RuntimeTaskStats { cpu_percent: Some(2.5), rss_kb: Some(4096), ..Default::default() },
        );
        assert_eq!(task.id, "process:42");
        assert_eq!(task.kind, RuntimeTaskKind::Process);
        assert_eq!(task.title, "pnpm dev");
        assert!(task.backgrounded);
        assert!(task.capabilities.stop);
        assert_eq!(task.stats.rss_kb, Some(4096));
    }

    #[test]
    fn background_process_labels_powershell_here_strings() {
        for (command, expected) in [
            ("@'\nprint(42)\n'@ | python -", "python -"),
            ("@\"\r\npayload\r\n\"@|Set-Content file.txt", "Set-Content file.txt"),
            ("@'\nprivate data\n'@", "PowerShell here-string"),
            ("@'\nprivate data", "PowerShell here-string"),
            ("echo hello\necho world", "echo hello"),
        ] {
            let task = codex_background_process("42", &json!({ "command": command }), RuntimeTaskStats::default());
            assert_eq!(task.title, expected);
        }
    }

    #[test]
    fn suppresses_noisy_background_process_metric_updates() {
        let before = RuntimeTaskStats { cpu_percent: Some(2.0), rss_kb: Some(4096), ..Default::default() };
        let noise = RuntimeTaskStats { cpu_percent: Some(2.5), rss_kb: Some(4600), ..Default::default() };
        let meaningful = RuntimeTaskStats { cpu_percent: Some(3.0), rss_kb: Some(5120), ..Default::default() };
        assert!(!process_stats_changed(&before, &noise));
        assert!(process_stats_changed(&before, &meaningful));
    }

    #[test]
    fn registers_only_descendants_of_the_root_thread() {
        let mut known = HashMap::new();
        assert!(!should_register_subagent(Some("root"), &known, "root", Some("root")));
        assert!(!should_register_subagent(Some("root"), &known, "unrelated", Some("elsewhere")));
        assert!(should_register_subagent(Some("root"), &known, "child", Some("root")));

        known.insert("child".to_string(), None);
        assert!(should_register_subagent(Some("root"), &known, "grandchild", Some("child")));
    }

    #[test]
    fn routes_child_lifecycle_without_leaking_child_prose() {
        assert_eq!(child_notification_route("turn/started"), ChildNotificationRoute::Activity);
        assert_eq!(child_notification_route("item/started"), ChildNotificationRoute::Activity);
        assert_eq!(child_notification_route("error"), ChildNotificationRoute::Activity);

        assert_eq!(child_notification_route("item/agentMessage/delta"), ChildNotificationRoute::Forward);
        assert_eq!(child_notification_route("item/reasoning/textDelta"), ChildNotificationRoute::Forward);
        assert_eq!(child_notification_route("item/commandExecution/outputDelta"), ChildNotificationRoute::Forward);
        assert_eq!(child_notification_route("turn/plan/updated"), ChildNotificationRoute::Drop);

        assert_eq!(child_notification_route("serverRequest/resolved"), ChildNotificationRoute::Root);
        assert_eq!(child_notification_route("future/method"), ChildNotificationRoute::Root);
    }
}

#[cfg(all(test, unix))]
mod startup_cleanup_tests {
    use super::*;
    use std::time::Duration;

    /// Linux refuses to run a file that another test's freshly forked child
    /// still holds open for writing (ETXTBSY) until that child execs. Retry.
    async fn spawn_fixture(config: SessionConfig) -> Result<SpawnedSession> {
        for _ in 0..50 {
            match CodexDriver.spawn(config.clone()).await {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    tokio::time::sleep(Duration::from_millis(20)).await
                }
                result => return result,
            }
        }
        CodexDriver.spawn(config).await
    }

    #[tokio::test]
    async fn auto_refuses_an_old_codex_before_starting_and_live() {
        let spawn = |version: &'static str, mode: PermissionMode| async move {
            let root = tempfile::tempdir().unwrap();
            let binary = root.path().join("codex-fixture");
            let requests = root.path().join("requests");
            koko_protocol::process::write_executable(
                &binary,
                format!(
                    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'codex-cli {version}\n'; exit 0; fi\nprintf 'started\n' >> \"$REQUESTS\"\nIFS= read -r line\nprintf '{{\"id\":1,\"result\":{{}}}}\n'\nIFS= read -r line\nIFS= read -r line\nprintf '{{\"id\":2,\"result\":{{}}}}\n'\nIFS= read -r line\nprintf '{{\"id\":3,\"result\":{{\"thread\":{{\"id\":\"root\"}},\"model\":\"fixture\"}}}}\n'\nIFS= read -r line\nprintf '{{\"id\":4,\"result\":{{\"rateLimits\":{{}}}}}}\n'\nwait\n"
                ),
            )
            .unwrap();
            let result = spawn_fixture(SessionConfig {
                cwd: root.path().into(),
                model: None,
                effort: None,
                permission_mode: mode,
                native_tool_bridge: None,
                resume_session_id: None,
                resume_lacks_instructions: false,
                fork: false,
                rewind: None,
                binary: Some(binary),
                env: HashMap::from([("REQUESTS".into(), requests.to_string_lossy().into_owned())]),
                compaction: Default::default(),
                additional_dirs: Vec::new(),
            })
            .await;
            (root, requests, result)
        };
        // Below the minimum Auto refuses before the app-server starts.
        let (_root, requests, result) = spawn("0.123.9", PermissionMode::Auto).await;
        let error = result.err().expect("old Codex must refuse Auto").to_string();
        assert!(error.contains("0.123.9") && error.contains("0.124.0"), "{error}");
        assert!(!requests.exists(), "no app-server process started");
        // At the minimum, unreadable, and other modes on an old binary all start.
        for (version, mode) in [
            ("0.124.0", PermissionMode::Auto),
            ("custom", PermissionMode::Auto),
            ("0.123.9", PermissionMode::Supervised),
            ("0.123.9", PermissionMode::AcceptEdits),
            ("0.123.9", PermissionMode::FullAccess),
        ] {
            let (_root, _requests, result) = spawn(version, mode).await;
            result.unwrap().session.close().await.unwrap();
        }
        // Switching a live old session to Auto refuses; other modes still apply.
        let (_root, _requests, result) = spawn("0.123.9", PermissionMode::Supervised).await;
        let spawned = result.unwrap();
        let error = spawned.session.set_permission_mode(PermissionMode::Auto).await.unwrap_err().to_string();
        assert!(error.contains("0.123.9") && error.contains("0.124.0"), "{error}");
        spawned.session.set_permission_mode(PermissionMode::AcceptEdits).await.unwrap();
        spawned.session.close().await.unwrap();
    }

    #[tokio::test]
    async fn provider_session_attach_scopes_tools_and_coordinator_instructions() {
        use crate::{NativeToolDefinition, NativeToolRestrictions};

        for (resume, fork, coordinator, guide, method) in [
            (None, false, true, false, "thread/start"),
            (Some("saved"), false, true, false, "thread/resume"),
            (Some("saved"), true, true, false, "thread/fork"),
            (Some("ordinary"), false, false, false, "thread/resume"),
            // The guide reaches ordinary threads on every attach, and precedes a coordinator role.
            (None, false, false, true, "thread/start"),
            (Some("saved"), false, false, true, "thread/resume"),
            (Some("saved"), true, false, true, "thread/fork"),
            (Some("saved"), false, true, true, "thread/resume"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let binary = root.path().join("codex-fixture");
            let requests = root.path().join("requests");
            koko_protocol::process::write_executable(
                &binary,
                r#"#!/bin/sh
IFS= read -r line
printf '%s\n' "$line" >> "$REQUESTS"
printf '{"id":1,"result":{}}\n'
IFS= read -r line
printf '%s\n' "$line" >> "$REQUESTS"
IFS= read -r line
printf '%s\n' "$line" >> "$REQUESTS"
printf '{"id":2,"result":{}}\n'
IFS= read -r line
printf '%s\n' "$line" >> "$REQUESTS"
printf '{"id":3,"result":{"thread":{"id":"root"},"model":"fixture"}}\n'
IFS= read -r line
printf '{"id":4,"result":{"rateLimits":{}}}\n'
wait
"#,
            )
            .unwrap();
            let bridge = NativeToolBridge {
                stdio_command: None,
                server_name: "koko".into(),
                endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
                authorization: Some("session-capability".into()),
                coordinator_instructions: coordinator.then(|| "COORDINATOR ROLE SENTINEL".into()),
                guide: guide.then(|| "KOKO GUIDE SENTINEL".into()),
                tools: vec![NativeToolDefinition {
                    name: "koko_collaboration_spawn".into(),
                    description: "Delegate bounded work".into(),
                    input_schema: json!({"type":"object"}),
                }],
                restrictions: NativeToolRestrictions::default(),
            };
            let spawned = spawn_fixture(SessionConfig {
                cwd: root.path().into(),
                model: None,
                effort: None,
                permission_mode: PermissionMode::Supervised,
                native_tool_bridge: Some(bridge),
                resume_session_id: resume.map(str::to_string),
                resume_lacks_instructions: false,
                fork,
                rewind: None,
                binary: Some(binary),
                env: HashMap::from([("REQUESTS".into(), requests.to_string_lossy().into_owned())]),
                compaction: Default::default(),
                additional_dirs: Vec::new(),
            })
            .await
            .unwrap();
            let recorded = std::fs::read_to_string(requests).unwrap();
            let lines = recorded.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
            assert_eq!(lines.len(), 4);
            assert_eq!(lines[2]["method"], "configRequirements/read");
            assert_eq!(lines[3]["method"], method);
            assert_eq!(lines[3]["params"].get("excludeTurns").and_then(Value::as_bool), resume.map(|_| true));
            assert!(lines.iter().all(|line| line["method"] != "config/read"));
            assert_eq!(lines[3]["params"].get("developerInstructions").is_some(), coordinator || guide);
            match (guide, coordinator) {
                (true, true) => assert_eq!(lines[3]["params"]["developerInstructions"], "KOKO GUIDE SENTINEL\nCOORDINATOR ROLE SENTINEL"),
                (true, false) => assert_eq!(lines[3]["params"]["developerInstructions"], "KOKO GUIDE SENTINEL"),
                (false, true) => assert_eq!(lines[3]["params"]["developerInstructions"], "COORDINATOR ROLE SENTINEL"),
                (false, false) => {}
            }
            assert_eq!(lines[3]["params"]["dynamicTools"][0]["name"], "koko_collaboration_spawn");
            spawned.session.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn failed_resume_cleans_up_and_preserves_history() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        std::fs::write(root.path().join("history"), "existing conversation").unwrap();
        koko_protocol::process::write_executable(
            &binary,
            r#"#!/bin/sh
read line
printf '{"id":1,"result":{}}\n'
read line
read line
printf '{"id":2,"result":{}}\n'
read line
(sleep 0.3; touch escaped) &
printf '{"id":3,"error":{"message":"thread fixture already has an active writer"}}\n'
wait
"#,
        )
        .unwrap();
        let result = spawn_fixture(SessionConfig {
            cwd: root.path().into(),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            native_tool_bridge: None,
            resume_session_id: Some("fixture".into()),
            resume_lacks_instructions: false,
            fork: false,
            rewind: None,
            binary: Some(binary),
            env: HashMap::new(),
            compaction: Default::default(),
            additional_dirs: Vec::new(),
        })
        .await;
        let error = match result {
            Ok(_) => panic!("resume should fail"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("did not stop the other session"), "{error}");
        tokio::time::sleep(Duration::from_millis(450)).await;
        assert!(!root.path().join("escaped").exists());
        assert_eq!(std::fs::read_to_string(root.path().join("history")).unwrap(), "existing conversation");
    }

    #[tokio::test]
    async fn parent_context_and_account_limits_ignore_child_token_usage() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = test_session(child.clone(), events, Some("test"), None);
        let tokens = json!({"threadId":"test","tokenUsage":{"last":{"totalTokens":1234},"modelContextWindow":200000}});
        session.handle_notification("thread/tokenUsage/updated", &tokens).await;
        let Some(DriverEvent::UsageUpdated(usage)) = rx.recv().await else { panic!("missing parent usage") };
        assert_eq!(usage.context.unwrap().used_tokens, 1234);
        session
            .handle_notification(
                "thread/tokenUsage/updated",
                &json!({"threadId":"child","tokenUsage":{"last":{"totalTokens":999999},"modelContextWindow":1000000}}),
            )
            .await;
        while let Ok(event) = rx.try_recv() {
            assert!(!matches!(event, DriverEvent::UsageUpdated(_)));
        }
        session
            .handle_notification(
                "account/rateLimits/updated",
                &json!({"rateLimits":{"primary":{"usedPercent":42,"windowDurationMins":300}}}),
            )
            .await;
        let Some(DriverEvent::UsageUpdated(usage)) = rx.recv().await else { panic!("missing account usage") };
        assert_eq!(usage.limits.unwrap()[0].used_percent, 42.0);
        child.kill().await;
    }

    #[tokio::test]
    async fn early_resume_notifications_never_register_the_root_as_a_subagent() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(64);
        let session = test_session(child.clone(), events, None, None);

        // Codex may notify before returning thread/resume (also start/fork).
        session.handle_notification("turn/started", &json!({"threadId":"root", "turn":{"id":"root-turn"}})).await;
        session.handle_notification("item/agentMessage/delta", &json!({"threadId":"root", "itemId":"message", "delta":"root prose"})).await;
        session.handle_notification("turn/started", &json!({"threadId":"child", "turn":{"id":"child-turn"}})).await;
        assert!(rx.try_recv().is_err());
        assert!(session.state.lock().await.subagents.is_empty());
        session.bind_thread("root".into(), None).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::SessionBound { session_id, .. }) if session_id == "root"));
        assert_eq!(session.state.lock().await.turn_id.as_deref(), Some("root-turn"));
        assert!(session.state.lock().await.subagents.contains_key("child"));
        assert!(!session.ensure_subagent("root").await);
        session.handle_notification("item/started", &json!({"threadId":"root", "item":{"type":"collabAgentToolCall", "id":"collab", "receiverThreadIds":["root"], "agentsStates":{"root":{"status":"running"}}}})).await;
        session
            .handle_notification(
                "item/started",
                &json!({"threadId":"root", "item":{"type":"subAgentActivity", "id":"activity", "agentThreadId":"root"}}),
            )
            .await;
        let mut child_started = false;
        let mut root_prose = String::new();
        while let Ok(event) = rx.try_recv() {
            match event {
                DriverEvent::TextDelta { origin: EventOrigin::Root, delta, .. } => root_prose.push_str(&delta),
                DriverEvent::RuntimeTaskStarted(task) => {
                    assert_ne!(task.id, "root");
                    child_started |= task.id == "child";
                }
                DriverEvent::RuntimeTaskUpdated(task) | DriverEvent::RuntimeTaskCompleted(task) => assert_ne!(task.id, "root"),
                _ => {}
            }
        }
        assert!(child_started, "real child activity must still be delivered");
        assert_eq!(root_prose, "root prose", "early root prose must survive binding");
        assert!(!session.state.lock().await.subagents.contains_key("root"));
        child.kill().await;
    }

    #[tokio::test]
    async fn subagent_items_and_deltas_are_forwarded_to_the_subagent_only() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(64);
        let session = test_session(child.clone(), events, Some("root"), None);
        session
            .handle_notification(
                "thread/started",
                &json!({"thread":{"id":"kid", "source":{"subAgent":{"thread_spawn":{"parent_thread_id":"root", "agent_role":"worker"}}}}}),
            )
            .await;
        let kid = |method: &str, params: Value| (method.to_string(), params);
        let notifications = [
            kid(
                "item/started",
                json!({"threadId":"kid", "item":{"type":"userMessage", "id":"u1", "content":[{"type":"text","text":"Check the diff"}]}}),
            ),
            kid(
                "item/started",
                json!({"threadId":"kid", "item":{"type":"commandExecution", "id":"cmd", "command":"git diff", "cwd":"/tmp"}}),
            ),
            kid("item/commandExecution/outputDelta", json!({"threadId":"kid", "itemId":"cmd", "delta":"+x"})),
            kid(
                "item/completed",
                json!({"threadId":"kid", "item":{"type":"commandExecution", "id":"cmd", "status":"completed", "aggregatedOutput":"+x", "exitCode":0}}),
            ),
            kid("item/reasoning/textDelta", json!({"threadId":"kid", "itemId":"r", "delta":"thinking"})),
            kid("item/agentMessage/delta", json!({"threadId":"kid", "itemId":"m", "delta":"All"})),
            kid("item/completed", json!({"threadId":"kid", "item":{"type":"agentMessage", "id":"m", "text":"All good"}})),
        ];
        for (method, params) in &notifications {
            session.handle_notification(method, params).await;
        }
        let mut forwarded = Vec::new();
        let mut leaked_to_root = false;
        while let Ok(event) = rx.try_recv() {
            match event {
                DriverEvent::SubagentOnly { task_id, event } => {
                    assert_eq!(task_id, "kid");
                    forwarded.push(*event);
                }
                DriverEvent::SubagentPrompt { task_id, prompt } => {
                    assert_eq!((task_id.as_str(), prompt.as_str()), ("kid", "Check the diff"));
                    forwarded.push(DriverEvent::SubagentPrompt { task_id, prompt });
                }
                DriverEvent::TextDelta { .. }
                | DriverEvent::ThinkingDelta { .. }
                | DriverEvent::MessageCompleted { .. }
                | DriverEvent::ToolStarted(_)
                | DriverEvent::ToolCompleted { .. }
                | DriverEvent::ToolOutputDelta { .. } => leaked_to_root = true,
                _ => {}
            }
        }
        assert!(!leaked_to_root, "a subagent's content never reaches the root as a bare event");
        let shape: Vec<&str> = forwarded
            .iter()
            .map(|event| match event {
                DriverEvent::SubagentPrompt { .. } => "prompt",
                DriverEvent::ToolStarted(call) if call.name == "shell" && call.parent_id.is_none() => "tool",
                DriverEvent::ToolOutputDelta { .. } => "output",
                DriverEvent::ToolCompleted { .. } => "done",
                DriverEvent::ThinkingDelta { .. } => "thinking",
                DriverEvent::TextDelta { delta, .. } if delta == "All" => "text",
                DriverEvent::MessageCompleted { text, .. } if text == "All good" => "message",
                _ => "other",
            })
            .collect();
        assert_eq!(shape, ["prompt", "tool", "output", "done", "thinking", "text", "message"]);
        child.kill().await;
    }

    #[tokio::test]
    async fn native_commands_use_typed_requests() {
        for (text, method, expected) in [
            ("/review", "review/start", json!({"threadId":"test", "target":{"type":"uncommittedChanges"}, "delivery":"inline"})),
            (
                "/review base main",
                "review/start",
                json!({"threadId":"test", "target":{"type":"baseBranch", "branch":"main"}, "delivery":"inline"}),
            ),
            (
                "/review commit abc",
                "review/start",
                json!({"threadId":"test", "target":{"type":"commit", "sha":"abc"}, "delivery":"inline"}),
            ),
            ("/goal Ship it", "thread/goal/set", json!({"threadId":"test", "objective":"Ship it"})),
            ("/rename Work", "thread/name/set", json!({"threadId":"test", "name":"Work"})),
        ] {
            let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
            let (events, mut rx) = mpsc::channel(8);
            let session = test_session(child.clone(), events, Some("test"), None);

            let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
            let sending = tokio::spawn(async move {
                let result = handle.send_message("input", &UserMessage::text(text)).await;
                (handle, result)
            });
            let request =
                tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
            assert_eq!(request["method"], method);
            assert_eq!(request["params"], expected);
            session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap().send(Ok(json!({}))).unwrap();
            let (handle, result) = sending.await.unwrap();
            result.unwrap();
            if method == "review/start" {
                assert!(rx.try_recv().is_err());
                session.handle_item(&json!({"type":"exitedReviewMode","id":"review-output","review":"**No issues found**"}), true).await;
                assert!(matches!(rx.recv().await, Some(DriverEvent::MessageCompleted { text, .. }) if text == "**No issues found**"));
            } else {
                let mut completed = false;
                while let Ok(event) = rx.try_recv() {
                    completed |= matches!(event, DriverEvent::TurnCompleted { .. });
                }
                assert!(completed);
            }
            handle.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn goal_edit_shows_current_goal_without_setting_it() {
        for (text, method, expected, response, message) in [
            (
                "/goal edit tighten the scope",
                "thread/goal/get",
                json!({"threadId":"test"}),
                json!({"goal":{"objective":"Ship it"}}),
                "Current goal: Ship it",
            ),
            ("/goal edit", "thread/goal/get", json!({"threadId":"test"}), json!({"goal":{"objective":"Ship it"}}), "Current goal: Ship it"),
            ("/goal edit", "thread/goal/get", json!({"threadId":"test"}), json!({"goal":null}), "No goal is set for this thread."),
            (
                "/goal edition of the plan",
                "thread/goal/set",
                json!({"threadId":"test", "objective":"edition of the plan"}),
                json!({}),
                "Goal set: edition of the plan",
            ),
            (
                "/goal editing the plan",
                "thread/goal/set",
                json!({"threadId":"test", "objective":"editing the plan"}),
                json!({}),
                "Goal set: editing the plan",
            ),
        ] {
            let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
            let (events, mut rx) = mpsc::channel(8);
            let session = test_session(child.clone(), events, Some("test"), None);
            let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
            let sending = tokio::spawn(async move {
                let result = handle.send_message("input", &UserMessage::text(text)).await;
                (handle, result)
            });
            let request =
                tokio::time::timeout(Duration::from_secs(2), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
            assert_eq!(request["method"], method, "{text}");
            assert_eq!(request["params"], expected, "{text}");
            session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap().send(Ok(response)).unwrap();
            let (handle, result) = sending.await.unwrap();
            result.unwrap();
            assert!(child.lines.lock().await.try_recv().is_err(), "{text} sent a second request");
            assert!(matches!(rx.recv().await, Some(DriverEvent::MessageCompleted { text, .. }) if text == message), "{text}");
            assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })), "{text}");
            handle.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn manual_compaction_uses_native_rpc_and_waits_for_turn_completion() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = test_session(child.clone(), events, Some("test"), None);

        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
        let task = tokio::spawn(async move {
            let result = handle.compact().await;
            (handle, result)
        });
        let request = tokio::time::timeout(Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        assert_eq!(request["method"], "thread/compact/start");
        assert_eq!(request["params"], json!({"threadId":"test"}));
        session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap().send(Ok(json!({}))).unwrap();
        let (handle, result) = task.await.unwrap();
        result.unwrap();
        assert!(rx.try_recv().is_err(), "request acceptance is not completion");
        session.handle_notification("turn/started", &json!({"threadId":"test", "turn":{"id":"compact-turn"}})).await;
        session
            .handle_notification("turn/completed", &json!({"threadId":"test", "turn":{"id":"compact-turn", "status":"completed"}}))
            .await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })));
        let task = tokio::spawn(async move {
            let result = handle.compact().await;
            (handle, result)
        });
        let request = tokio::time::timeout(Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        session
            .pending
            .lock()
            .await
            .remove(&request["id"].as_i64().unwrap())
            .unwrap()
            .send(Err("unsupported installed version".into()))
            .unwrap();
        let (handle, result) = task.await.unwrap();
        assert!(result.is_err());
        handle.close().await.unwrap();
    }

    #[tokio::test]
    async fn async_questions_keep_native_fields_and_answers_steer_the_current_turn() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(8);
        let session = test_session(child.clone(), events, Some("test"), None);
        session.state.lock().await.turn_id = Some("active-turn".into());
        let item = json!({"type":"agentMessage", "id":"call-question", "text":"Choose a window", "delivery":"async",
            "questions":[{"title":"Allow a QA window?", "options":["Allow", "Keep current window"]}, {"title":"Any constraints?", "options":null}]});
        session.handle_item(&item, false).await;
        assert!(rx.try_recv().is_err());
        session.handle_item(&item, true).await;
        let Some(DriverEvent::AsyncQuestions(request)) = rx.recv().await else { panic!("missing structured question") };
        assert_eq!(request.id, "call-question");
        assert_eq!(request.questions[0].options, ["Allow", "Keep current window"]);
        assert!(request.questions[1].options.is_empty());
        assert!(matches!(rx.recv().await, Some(DriverEvent::MessageCompleted { .. })));
        assert!(session.pending_approvals.lock().await.is_empty());
        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(child.clone()));
        let task = tokio::spawn(async move {
            let result = handle.steer("answer-id", &UserMessage::text("Keep current window")).await;
            (handle, result)
        });
        let request = tokio::time::timeout(Duration::from_secs(1), async { child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        assert_eq!(request["method"], "turn/steer");
        assert_eq!(request["params"]["expectedTurnId"], "active-turn");
        assert_eq!(request["params"]["clientUserMessageId"], "answer-id");
        assert_eq!(request["params"]["input"][0]["text"], "Keep current window");
        session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap().send(Ok(json!({}))).unwrap();
        let (handle, result) = task.await.unwrap();
        result.unwrap();
        assert!(rx.try_recv().is_err(), "steering must not complete or interrupt the turn");
        session.state.lock().await.turn_id = None;
        assert!(handle.steer("late", &UserMessage::text("late answer")).await.unwrap_err().to_string().contains("turn has ended"));
        handle.close().await.unwrap();
    }

    #[test]
    fn limits_preserve_reported_windows_and_reset_times() {
        let limits = parse_rate_limits(&json!({"primary":{"usedPercent":23.5,"windowDurationMins":300,"resetsAt":1900000000},"secondary":{"usedPercent":40,"windowDurationMins":10080}})).unwrap();
        assert_eq!(limits[0].name, "Primary");
        assert_eq!(limits[0].window_minutes, Some(300));
        assert_eq!(limits[0].resets_at, Some(1900000000));
        assert_eq!(limits[1].name, "Secondary");
        assert_eq!(limits[1].window_minutes, Some(10080));
        assert!(limits[1].resets_at.is_none());
        assert!(parse_rate_limits(&json!({"primary":null})).is_none());
    }
}

#[cfg(test)]
mod app_catalog_tests {
    #[test]
    fn only_connected_enabled_apps_can_be_mentioned() {
        let apps = super::connected_apps(&serde_json::json!({"data":[
            {"id":"app-one","name":"One","isAccessible":true,"isEnabled":true},
            {"id":"app-two","name":"Two","isAccessible":false},
            {"id":"app-three","name":"Three","isAccessible":true,"isEnabled":false}
        ]}));
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].path, "app://app-one");
        assert_eq!(apps[0].scope, koko_protocol::SkillScope::Plugin);
    }
}

#[cfg(test)]
mod orchestration_part_tests {
    use super::*;
    use crate::test_support::*;

    #[test]
    fn thread_messages_and_agent_results_flatten_to_text_items() {
        let items = input_items(&orchestration_message());
        assert_flattened(&items.iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n"));
    }
}

#[cfg(test)]
mod compaction_tests {
    #[test]
    fn the_auto_compact_threshold_is_codexs_token_limit_for_this_process_only() {
        let launch = |tokens| crate::CompactionLaunch { auto_compact_tokens: tokens, ..crate::CompactionLaunch::default() };
        assert!(super::config_overrides(&launch(None)).is_empty(), "no threshold keeps the user's config.toml");
        assert_eq!(super::config_overrides(&launch(Some(400_000))), ["-c", "model_auto_compact_token_limit=400000"]);
    }

    #[test]
    fn compacting_in_the_background_turns_on_codexs_own_async_compaction() {
        let background = crate::CompactionLaunch { auto_compact_tokens: Some(400_000), background: true, ..Default::default() };
        assert_eq!(
            super::config_overrides(&background),
            [
                "-c",
                "model_auto_compact_token_limit=400000",
                "-c",
                "features.async_compaction=true",
                "-c",
                "suppress_unstable_features_warning=true"
            ]
        );
    }
}

/// The gaps an audit against T3Code found: approval policy, sandbox, session
/// allowances, usage, limits, discovery, one-shots, plans and robustness.
#[cfg(all(test, unix))]
mod gap_tests {
    use super::*;
    use std::time::Duration;

    fn echo_session(mode: PermissionMode) -> (Arc<CodexSession>, mpsc::Receiver<DriverEvent>) {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, rx) = mpsc::channel(64);
        let mut state = State::new(mode);
        state.thread_id = Some("root".into());
        state.turn_id = Some("turn-1".into());
        (CodexSession::new(child, events, state, None), rx)
    }

    fn handle(session: &Arc<CodexSession>) -> Handle {
        Handle(session.clone(), crate::ndjson::SessionLifetime::new(session.child.clone()))
    }

    /// The next frame Koko wrote to the provider (the echo child sends it back).
    async fn next_wire(session: &CodexSession) -> Value {
        tokio::time::timeout(Duration::from_secs(2), async { session.child.lines.lock().await.recv().await.unwrap() }).await.unwrap()
    }

    async fn answer(session: &CodexSession, request: &Value, result: Value) {
        session.pending.lock().await.remove(&request["id"].as_i64().unwrap()).unwrap().send(Ok(result)).unwrap();
    }

    /// Send one message and return the `turn/start` params it produced.
    async fn turn_start(session: &Arc<CodexSession>, handle: Handle) -> (Handle, Value) {
        let task = tokio::spawn(async move {
            let result = handle.send_message("message", &UserMessage::text("hello")).await;
            (handle, result)
        });
        let request = next_wire(session).await;
        assert_eq!(request["method"], "turn/start");
        answer(session, &request, json!({ "turn": { "id": "turn-1" } })).await;
        let (handle, result) = task.await.unwrap();
        result.unwrap();
        (handle, request["params"].clone())
    }

    fn drain(rx: &mut mpsc::Receiver<DriverEvent>) -> Vec<DriverEvent> {
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    fn fixture_config(root: &std::path::Path, binary: PathBuf, mode: PermissionMode, env: HashMap<String, String>) -> SessionConfig {
        SessionConfig {
            cwd: root.into(),
            model: None,
            effort: None,
            permission_mode: mode,
            native_tool_bridge: None,
            resume_session_id: None,
            resume_lacks_instructions: false,
            fork: false,
            rewind: None,
            binary: Some(binary),
            env,
            compaction: Default::default(),
            additional_dirs: Vec::new(),
        }
    }

    async fn spawn_fixture(config: SessionConfig) -> Result<SpawnedSession> {
        for _ in 0..50 {
            match CodexDriver.spawn(config.clone()).await {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    tokio::time::sleep(Duration::from_millis(20)).await
                }
                result => return result,
            }
        }
        CodexDriver.spawn(config).await
    }

    /// Item 1 and 4: Full access no longer refuses MCP and app prompts, and
    /// Auto routes sandbox escapes to Codex's reviewer instead of refusing them.
    #[tokio::test]
    async fn full_access_asks_for_app_prompts_and_auto_escalates_to_the_reviewer() {
        let full = policy_for(PermissionMode::FullAccess);
        assert_eq!(full.approval["granular"]["mcp_elicitations"], true);
        for refused in ["request_permissions", "rules", "sandbox_approval", "skill_approval"] {
            assert_eq!(full.approval["granular"][refused], false, "{refused}");
        }
        assert_eq!((full.reviewer, full.sandbox), ("user", "danger-full-access"));
        let auto = policy_for(PermissionMode::Auto);
        assert_eq!((auto.approval.clone(), auto.reviewer), (json!("on-request"), "auto_review"));

        // The thread starts with them, and every turn repeats them.
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        let requests = root.path().join("requests");
        koko_protocol::process::write_executable(
            &binary,
            r#"#!/bin/sh
IFS= read -r line
printf '{"id":1,"result":{}}\n'
IFS= read -r line
IFS= read -r line
printf '{"id":2,"result":{}}\n'
IFS= read -r line
printf '%s\n' "$line" >> "$REQUESTS"
printf '{"id":3,"result":{"thread":{"id":"root"},"model":"fixture"}}\n'
IFS= read -r line
printf '{"id":4,"result":{"rateLimits":{}}}\n'
wait
"#,
        )
        .unwrap();
        let env = HashMap::from([("REQUESTS".into(), requests.to_string_lossy().into_owned())]);
        let spawned = spawn_fixture(fixture_config(root.path(), binary, PermissionMode::FullAccess, env)).await.unwrap();
        let start: Value = serde_json::from_str(std::fs::read_to_string(&requests).unwrap().trim()).unwrap();
        assert_eq!(start["method"], "thread/start");
        assert_eq!(start["params"]["approvalPolicy"]["granular"]["mcp_elicitations"], true);
        assert_eq!(start["params"]["approvalsReviewer"], "user");
        assert_eq!(start["params"]["sandbox"], "danger-full-access");
        spawned.session.close().await.unwrap();

        let (session, _rx) = echo_session(PermissionMode::Auto);
        let (handle, params) = turn_start(&session, handle(&session)).await;
        assert_eq!((params["approvalPolicy"].clone(), params["approvalsReviewer"].clone()), (json!("on-request"), json!("auto_review")));
        handle.close().await.unwrap();
    }

    /// Managed requirements forbidding Full access: the probe offers no Full
    /// access, and a thread set to it starts and turns clamped to Auto.
    #[tokio::test]
    async fn managed_requirements_clamp_a_full_access_thread() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        let requests = root.path().join("requests");
        koko_protocol::process::write_executable(
            &binary,
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli 0.154.0\n'; exit 0; fi
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$REQUESTS"
  id=$(printf '%s' "$line" | sed 's/^{"id":\([0-9]*\).*/\1/')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"model/list"'*) printf '{"id":%s,"result":{"data":[]}}\n' "$id" ;;
    *'"method":"configRequirements/read"'*)
      printf '{"id":%s,"result":{"requirements":{"allowedSandboxModes":["read-only","workspace-write"]}}}\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"result":{"thread":{"id":"root"},"model":"fixture"}}\n' "$id" ;;
    *'"method":"turn/start"'*) printf '{"id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$id" ;;
    *'"method":"account/rateLimits/read"'*) printf '{"id":%s,"result":{"rateLimits":{}}}\n' "$id" ;;
  esac
done
"#,
        )
        .unwrap();
        let env = HashMap::from([("REQUESTS".into(), requests.to_string_lossy().into_owned())]);
        let status = CodexDriver
            .probe_with_context(&ProbeContext {
                binary: Some(binary.clone()),
                cwd: Some(root.path().into()),
                env: env.clone().into_iter().collect(),
            })
            .await;
        assert!(status.available);
        assert_eq!(status.supported_permission_modes, [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto]);

        let spawned = spawn_fixture(fixture_config(root.path(), binary, PermissionMode::FullAccess, env)).await.unwrap();
        let session = spawned.session;
        session.set_permission_mode(PermissionMode::FullAccess).await.unwrap();
        session.send_message("m", &UserMessage::text("hello")).await.unwrap();
        let lines: Vec<Value> =
            std::fs::read_to_string(&requests).unwrap().lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
        let start = lines.iter().find(|line| line["method"] == "thread/start").unwrap();
        assert_eq!(start["params"]["sandbox"], "workspace-write", "{start}");
        assert_eq!(start["params"]["approvalPolicy"], "on-request", "{start}");
        assert_eq!(start["params"]["approvalsReviewer"], "auto_review", "{start}");
        let turn = lines.iter().find(|line| line["method"] == "turn/start").unwrap();
        assert_eq!(turn["params"]["approvalPolicy"], "on-request", "{turn}");
        assert_eq!(turn["params"]["approvalsReviewer"], "auto_review", "{turn}");
        session.close().await.unwrap();
    }

    /// Item 2: a permission request is an approval, and approving grants what it asked for.
    #[tokio::test]
    async fn permission_requests_are_approvals_that_grant_what_was_asked() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let handle = handle(&session);
        let asked = json!({ "network": { "enabled": true }, "fileSystem": { "entries": [
            { "access": "write", "path": { "type": "path", "path": "/repo/.git" } },
            { "access": "write", "path": { "type": "glob_pattern", "pattern": "/repo/**/*.lock" } }
        ] } });
        let params =
            json!({ "threadId": "root", "turnId": "turn-1", "itemId": "item-1", "cwd": "/repo", "reason": "commit", "permissions": asked });
        for (id, decision, expected) in [
            (7, ApprovalDecision::AllowOnce, json!({ "permissions": asked, "scope": "turn" })),
            // Review finding 3: never a session grant, which Codex would keep past a mode change.
            (8, ApprovalDecision::AllowAlways, json!({ "permissions": asked, "scope": "turn" })),
            (9, ApprovalDecision::Deny { reason: None }, json!({ "permissions": {}, "scope": "turn" })),
        ] {
            session.handle_server_request(json!(id), "item/permissions/requestApproval", &params).await;
            let Some(DriverEvent::PermissionRequest { request_id, tool_name, summary, input, .. }) = rx.recv().await else {
                panic!("the permission request must reach the user");
            };
            assert_eq!(tool_name, "request_permissions");
            assert_eq!(summary, "Allow network access and writes to /repo/.git, /repo/**/*.lock");
            assert_eq!(input["reason"], "commit");
            handle.respond_permission(&request_id, &decision).await.unwrap();
            let wire = next_wire(&session).await;
            assert_eq!((wire["id"].clone(), wire["result"].clone()), (json!(id), expected));
        }
        handle.close().await.unwrap();
    }

    /// Item 3: turns keep the sandbox the thread started with (the user's
    /// config.toml) and name one only when the mode changes it.
    #[tokio::test]
    async fn turns_keep_the_configured_sandbox_until_the_mode_changes_it() {
        let (session, _rx) = echo_session(PermissionMode::Supervised);
        let (handle, params) = turn_start(&session, handle(&session)).await;
        assert!(params.get("sandboxPolicy").is_none(), "{params}");
        handle.set_permission_mode(PermissionMode::FullAccess).await.unwrap();
        let (handle, params) = turn_start(&session, handle).await;
        assert_eq!(params["sandboxPolicy"], json!({ "type": "dangerFullAccess" }));
        let (handle, params) = turn_start(&session, handle).await;
        assert!(params.get("sandboxPolicy").is_none(), "{params}");
        handle.set_permission_mode(PermissionMode::AcceptEdits).await.unwrap();
        let (handle, params) = turn_start(&session, handle).await;
        assert_eq!(params["sandboxPolicy"], json!({ "type": "workspaceWrite" }));
        handle.close().await.unwrap();
    }

    /// Review finding 7: back from Full access, a workspace mode restores the
    /// sandbox Codex reported at start (the user's writable roots and network).
    #[tokio::test]
    async fn leaving_full_access_restores_the_configured_sandbox() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        let requests = root.path().join("requests");
        let configured = json!({ "type": "workspaceWrite", "writableRoots": ["/home/me/.cache/bun"], "networkAccess": true,
            "excludeTmpdirEnvVar": false, "excludeSlashTmp": false });
        koko_protocol::process::write_executable(
            &binary,
            format!(
                r#"#!/bin/sh
IFS= read -r line
printf '{{"id":1,"result":{{}}}}\n'
IFS= read -r line
IFS= read -r line
printf '{{"id":2,"result":{{}}}}\n'
IFS= read -r line
printf '{{"id":3,"result":{{"thread":{{"id":"root"}},"model":"fixture","sandbox":{configured}}}}}\n'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$REQUESTS"
  case "$line" in
    *'"method":"turn/start"'*)
      id=$(printf '%s' "$line" | sed 's/^{{"id":\([0-9]*\).*/\1/')
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-%s"}}}}}}\n' "$id" "$id" ;;
  esac
done
"#
            ),
        )
        .unwrap();
        let env = HashMap::from([("REQUESTS".into(), requests.to_string_lossy().into_owned())]);
        let spawned = spawn_fixture(fixture_config(root.path(), binary, PermissionMode::Supervised, env)).await.unwrap();
        let session = spawned.session;
        let mut sent = Vec::new();
        for mode in [PermissionMode::FullAccess, PermissionMode::AcceptEdits] {
            session.set_permission_mode(mode).await.unwrap();
            session.send_message("m", &UserMessage::text("hello")).await.unwrap();
            let turns: Vec<Value> = std::fs::read_to_string(&requests)
                .unwrap()
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter(|line| line["method"] == "turn/start")
                .collect();
            sent.push(turns.last().unwrap()["params"]["sandboxPolicy"].clone());
        }
        assert_eq!(sent, [json!({ "type": "dangerFullAccess" }), configured]);
        session.close().await.unwrap();
    }

    /// Item 5, as T3 Code does it: "Allow for this session" on a command
    /// answers every later command approval on that Codex thread, and on an
    /// edit every later file-change approval, whatever the request asks for.
    #[tokio::test]
    async fn allow_for_this_session_answers_every_later_command_or_edit_on_the_thread() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let handle = handle(&session);
        let base = json!({ "threadId": "root", "turnId": "turn-1", "itemId": "c", "command": "git commit", "cwd": "/repo" });
        let with = |key: &str, value: Value| {
            let mut params = base.clone();
            params[key] = value;
            params
        };
        session.handle_server_request(json!(1), "item/commandExecution/requestApproval", &base).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) = rx.recv().await else { panic!("the first command asks") };
        handle.respond_permission(&request_id, &ApprovalDecision::AllowAlways).await.unwrap();
        // Koko remembers it; Codex gets a one-time answer it can't keep past a mode change.
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }));

        // No look at escalation, network, reasons or rules.
        let later = [
            with("command", json!("cargo test")),
            with("reason", json!("Needs to write ~/.cargo")),
            with("proposedExecpolicyAmendment", json!(["cargo", "install"])),
            with("additionalPermissions", json!({ "network": { "enabled": true } })),
            json!({ "threadId": "root", "itemId": "n", "networkApprovalContext": { "host": "crates.io" } }),
        ];
        for (id, params) in (2..).zip(later) {
            session.handle_server_request(json!(id), "item/commandExecution/requestApproval", &params).await;
            let wire = next_wire(&session).await;
            assert_eq!((wire["id"].clone(), wire["result"].clone()), (json!(id), json!({ "decision": "accept" })), "{params}");
        }
        assert!(drain(&mut rx).is_empty(), "an allowed command must not ask again");

        // A subagent's thread has its own; edits are a kind of their own; permission requests always ask.
        session.handle_server_request(json!(10), "item/commandExecution/requestApproval", &with("threadId", json!("child"))).await;
        let edit = |grant_root: Value| json!({ "threadId": "root", "itemId": "e", "grantRoot": grant_root });
        session.handle_server_request(json!(11), "item/fileChange/requestApproval", &edit(Value::Null)).await;
        let permissions = json!({ "threadId": "root", "itemId": "p", "permissions": { "network": { "enabled": true } } });
        session.handle_server_request(json!(12), "item/permissions/requestApproval", &permissions).await;
        let asked: Vec<String> = drain(&mut rx)
            .into_iter()
            .filter_map(|event| match event {
                DriverEvent::PermissionRequest { request_id, .. } => Some(request_id),
                _ => None,
            })
            .collect();
        assert_eq!(asked.len(), 3, "{asked:?}");

        // "Allow edits for this session" answers every later edit, a write root and a reason too.
        handle.respond_permission(&asked[1], &ApprovalDecision::AllowAlways).await.unwrap();
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }));
        session.handle_server_request(json!(13), "item/fileChange/requestApproval", &edit(json!("/etc"))).await;
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }));
        let retry = json!({ "threadId": "root", "itemId": "e", "reason": "command failed; retry without sandbox?" });
        session.handle_server_request(json!(14), "item/fileChange/requestApproval", &retry).await;
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }));

        // A permission request is granted for the turn, even when the answer says "always", and keeps asking.
        handle.respond_permission(&asked[2], &ApprovalDecision::AllowAlways).await.unwrap();
        assert_eq!(next_wire(&session).await["result"]["scope"], "turn");
        session.handle_server_request(json!(15), "item/permissions/requestApproval", &permissions).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::PermissionRequest { .. })));
        handle.close().await.unwrap();
    }

    /// Another permission mode ends every allowance: it is gone from the
    /// session, and the next command and edit ask again.
    #[tokio::test]
    async fn another_mode_ends_the_allowance() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let handle = handle(&session);
        let command = json!({ "threadId": "root", "turnId": "turn-1", "itemId": "c", "command": "ls" });
        session.handle_server_request(json!(1), "item/commandExecution/requestApproval", &command).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) = rx.recv().await else { panic!("asks") };
        handle.respond_permission(&request_id, &ApprovalDecision::AllowAlways).await.unwrap();
        let _ = next_wire(&session).await;
        session.state.lock().await.allowances.entry("child".into()).or_default().insert(Allowance::FileChange);

        // The same mode again keeps it.
        handle.set_permission_mode(PermissionMode::Supervised).await.unwrap();
        assert!(session.state.lock().await.allowances["root"].contains(&Allowance::Command));

        handle.set_permission_mode(PermissionMode::AcceptEdits).await.unwrap();
        assert!(session.state.lock().await.allowances.is_empty(), "every thread's allowance ends");
        session.handle_server_request(json!(2), "item/commandExecution/requestApproval", &command).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) = rx.recv().await else { panic!("the command asks again") };

        // The allowance holds in every mode once it is given in it, as T3 Code's does.
        handle.respond_permission(&request_id, &ApprovalDecision::AllowAlways).await.unwrap();
        let _ = next_wire(&session).await;
        session.handle_server_request(json!(3), "item/commandExecution/requestApproval", &command).await;
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }));
        assert!(drain(&mut rx).is_empty());
        handle.close().await.unwrap();
    }

    /// A card still on screen when the mode changes grants nothing into the
    /// new mode, even if it is answered "for this session" afterwards.
    #[tokio::test]
    async fn a_card_answered_after_a_mode_change_grants_nothing() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let handle = handle(&session);
        let command = json!({ "threadId": "root", "turnId": "turn-1", "itemId": "c", "command": "ls" });
        session.handle_server_request(json!(1), "item/commandExecution/requestApproval", &command).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) = rx.recv().await else { panic!("asks") };
        handle.set_permission_mode(PermissionMode::Auto).await.unwrap();
        handle.respond_permission(&request_id, &ApprovalDecision::AllowAlways).await.unwrap();
        assert_eq!(next_wire(&session).await["result"], json!({ "decision": "accept" }), "this one runs");
        assert!(session.state.lock().await.allowances.is_empty());
        session.handle_server_request(json!(2), "item/commandExecution/requestApproval", &command).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::PermissionRequest { .. })), "the next one asks");
        handle.close().await.unwrap();
    }

    /// Releasing or closing the session (the thread unloading) ends it.
    #[tokio::test]
    async fn closing_the_session_ends_the_allowance() {
        let (session, _rx) = echo_session(PermissionMode::Supervised);
        let handle = handle(&session);
        session.state.lock().await.allowances.entry("root".into()).or_default().insert(Allowance::Command);
        let epoch = session.state.lock().await.allowance_epoch;
        handle.close().await.unwrap();
        let st = session.state.lock().await;
        assert!(st.allowances.is_empty());
        assert!(st.allowance_epoch > epoch, "a card answered after the close grants nothing");
    }

    /// Review finding 8: a subagent that closes takes its allowance with it.
    #[tokio::test]
    async fn a_closed_subagent_drops_its_allowance() {
        let (session, _rx) = echo_session(PermissionMode::Supervised);
        {
            let mut st = session.state.lock().await;
            st.subagents.insert("child".into(), None);
            st.allowances.entry("child".into()).or_default().insert(Allowance::Command);
            st.allowances.entry("root".into()).or_default().insert(Allowance::Command);
        }
        session.handle_notification("thread/closed", &json!({ "threadId": "child" })).await;
        let st = session.state.lock().await;
        assert!(!st.allowances.contains_key("child"));
        assert!(st.allowances.contains_key("root"));
        drop(st);
        session.child.kill().await;
    }

    /// Item 6: after a resume or fork the first total covers every earlier
    /// turn, and a rollback moves it backwards; both count the newest response.
    #[tokio::test]
    async fn turn_usage_after_a_resume_counts_only_this_turn() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let usage = |total: u64, last: u64| {
            json!({ "threadId": "root", "turnId": "turn-1", "tokenUsage": {
                "total": { "inputTokens": total, "outputTokens": total / 10, "cachedInputTokens": 0 },
                "last": { "inputTokens": last, "outputTokens": last / 10, "cachedInputTokens": 0 },
                "modelContextWindow": 200000 } })
        };
        // A resumed thread: 900k tokens of history, 1k in this turn's first response.
        session.handle_notification("thread/tokenUsage/updated", &usage(900_000, 1_000)).await;
        session.handle_notification("thread/tokenUsage/updated", &usage(902_000, 2_000)).await;
        // Rolled back to an earlier snapshot.
        session.handle_notification("thread/tokenUsage/updated", &usage(500_000, 3_000)).await;
        session
            .handle_notification("turn/completed", &json!({ "threadId": "root", "turn": { "id": "turn-1", "status": "completed" } }))
            .await;
        let completed = drain(&mut rx).into_iter().find_map(|event| match event {
            DriverEvent::TurnCompleted { usage, .. } => Some(usage),
            _ => None,
        });
        let usage = completed.expect("turn completed");
        assert_eq!((usage.input_tokens, usage.output_tokens), (6_000, 600));
        // Late usage for the finished turn is not billed to the next one.
        session.handle_notification("thread/tokenUsage/updated", &usage_late()).await;
        assert!(session.turn_usage.lock().await.is_none());
        session.child.kill().await;

        fn usage_late() -> Value {
            json!({ "threadId": "root", "turnId": "turn-1", "tokenUsage": {
                "total": { "inputTokens": 510_000, "outputTokens": 1, "cachedInputTokens": 0 },
                "last": { "inputTokens": 10_000, "outputTokens": 1, "cachedInputTokens": 0 } } })
        }
    }

    /// Review finding 4: usage Codex reports before `turn/start` answers (so
    /// before Koko knows the turn's id) belongs to that turn.
    #[tokio::test]
    async fn usage_before_turn_start_answers_counts_for_the_turn() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let usage = |turn: &str, total: u64, last: u64| {
            json!({ "threadId": "root", "turnId": turn, "tokenUsage": {
                "total": { "inputTokens": total, "outputTokens": 0, "cachedInputTokens": 0 },
                "last": { "inputTokens": last, "outputTokens": 0, "cachedInputTokens": 0 } } })
        };
        {
            let mut st = session.state.lock().await;
            st.turn_id = None;
            st.last_total_tokens = Some(Usage { input_tokens: 1_000, ..Usage::default() });
        }
        let handle = handle(&session);
        let sending = tokio::spawn(async move {
            let result = handle.send_message("m", &UserMessage::text("hello")).await;
            (handle, result)
        });
        let request = next_wire(&session).await;
        assert_eq!(request["method"], "turn/start");
        session.handle_notification("thread/tokenUsage/updated", &usage("turn-2", 1_500, 500)).await;
        answer(&session, &request, json!({ "turn": { "id": "turn-2" } })).await;
        let (handle, result) = sending.await.unwrap();
        result.unwrap();
        session.handle_notification("thread/tokenUsage/updated", &usage("turn-2", 1_700, 200)).await;
        session
            .handle_notification("turn/completed", &json!({ "threadId": "root", "turn": { "id": "turn-2", "status": "completed" } }))
            .await;
        let usage = drain(&mut rx).into_iter().find_map(|event| match event {
            DriverEvent::TurnCompleted { usage, .. } => Some(usage),
            _ => None,
        });
        assert_eq!(usage.expect("turn completed").input_tokens, 700);
        handle.close().await.unwrap();
    }

    #[test]
    fn banked_reset_credits_parse_only_when_held() {
        let held = json!({ "credits": { "hasCredits": true, "unlimited": false, "balance": "2" } });
        let credits = parse_reset_credits(&held).unwrap();
        assert_eq!(credits.available, 2);
        assert!(!credits.redeemable, "no verified redemption path yet");
        assert!(parse_reset_credits(&json!({ "credits": { "hasCredits": false, "balance": "2" } })).is_none());
        assert!(parse_reset_credits(&json!({ "credits": { "hasCredits": true, "unlimited": true, "balance": "2" } })).is_none());
        assert!(parse_reset_credits(&json!({})).is_none());
        assert!(parse_reset_credits(&json!({ "credits": { "hasCredits": true, "balance": "soon" } })).is_none());
    }

    /// Item 7: a model-specific (Spark) snapshot never replaces the main allowance.
    #[tokio::test]
    async fn spark_limits_never_replace_the_main_allowance() {
        let spark = json!({ "limitId": "codex_bengalfox", "primary": { "usedPercent": 90, "windowDurationMins": 300 } });
        let main = json!({ "limitId": "codex", "primary": { "usedPercent": 12, "windowDurationMins": 300 } });
        assert!(parse_rate_limits(&spark).is_none());
        let read = json!({ "rateLimits": spark, "rateLimitsByLimitId": { "codex": main, "codex_bengalfox": spark } });
        assert_eq!(account_limits(&read).unwrap()[0].used_percent, 12.0);
        // Older versions send no limit id: the snapshot is the main allowance.
        assert_eq!(account_limits(&json!({ "rateLimits": { "primary": { "usedPercent": 5 } } })).unwrap()[0].used_percent, 5.0);

        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        session.handle_notification("account/rateLimits/updated", &json!({ "rateLimits": spark })).await;
        assert!(drain(&mut rx).is_empty());
        session.child.kill().await;
    }

    /// Item 8: a Codex that takes more than 3 seconds to initialize still lists its models.
    #[tokio::test]
    async fn a_slow_initialize_still_lists_models() {
        let fixture = tempfile::tempdir().unwrap();
        let binary = fixture.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'codex-cli 0.154.0\n'
  exit 0
fi
IFS= read -r initialize
sleep 3.5
printf '{"id":1,"result":{}}\n'
IFS= read -r initialized
IFS= read -r models
printf '{"id":2,"result":{"data":[{"model":"slow-but-fine","displayName":"Slow"}]}}\n'
"##,
        )
        .unwrap();
        let status = CodexDriver.probe_with_context(&ProbeContext { binary: Some(binary), ..ProbeContext::default() }).await;
        assert!(status.available);
        assert_eq!(status.models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(), ["slow-but-fine"]);
    }

    #[tokio::test]
    async fn skills_only_never_requests_plugins_or_connected_apps() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            r#"#!/bin/sh
while IFS= read -r request; do
  case "$request" in
    *'"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'skills/list'*) echo '{"id":2,"result":{"data":[{"skills":[{"name":"release","path":"/release/SKILL.md","enabled":false}]}]}}' ;;
    *'plugin/installed'*) echo plugins >> calls; echo '{"id":3,"result":{}}' ;;
    *'app/list'*) echo apps >> calls; echo '{"id":4,"result":{"data":[{"id":"test","name":"Test","isAccessible":true}]}}' ;;
  esac
done
"#,
        )
        .unwrap();
        let calls = root.path().join("calls");
        let env = Default::default();
        let skills = discover_skills(root.path(), Some(&binary), &env, false).await.unwrap();
        assert_eq!(skills.len(), 1);
        assert!(!skills[0].enabled);
        assert!(!calls.exists());
        let full = discover_skills(root.path(), Some(&binary), &env, true).await.unwrap();
        assert_eq!(full[1].path, "app://test");
        assert_eq!(std::fs::read_to_string(calls).unwrap(), "plugins\napps\n");
    }

    /// Item 9: a title is generated without saving a session, without the
    /// user's MCP servers, apps, plugins or hooks, and with the prompt on stdin.
    /// The tool surface is explicit (#297): image reading, goals and
    /// user-input are off by name, not by CLI default.
    #[tokio::test]
    async fn one_shots_run_ephemeral_without_mcp_plugins_or_hooks() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli 0.154.0\n'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "mcp" ]; then
    printf '[{"name":"github","enabled":true},{"name":"dotted.name","enabled":true},{"name":"off","enabled":false}]\n'
    exit 0
  fi
done
printf '%s\n' "$@" > args
cat > prompt
last=""
take=0
for arg in "$@"; do
  if [ "$take" = 1 ]; then last="$arg"; take=0; fi
  [ "$arg" = "--output-last-message" ] && take=1
done
printf 'A short title\n' > "$last"
"##,
        )
        .unwrap();
        let prompt = "Name this conversation: --not-a-flag";
        let title = CodexDriver.one_shot(root.path(), prompt, Some(&binary), &Default::default()).await.unwrap();
        assert_eq!(title, "A short title");
        let args = std::fs::read_to_string(root.path().join("args")).unwrap();
        let args = args.lines().collect::<Vec<_>>();
        assert!(args.contains(&"--ephemeral"), "{args:?}");
        assert!(args.contains(&r#"mcp_servers={"github"={enabled=false},"dotted.name"={enabled=false}}"#), "{args:?}");
        for feature in [
            "features.plugins=false",
            "features.apps=false",
            "features.hooks=false",
            "features.codex_hooks=false",
            "features.goals=false",
            "features.view_image=false",
            "features.default_mode_request_user_input=false",
        ] {
            assert!(args.contains(&feature), "{feature} in {args:?}");
        }
        assert!(args.contains(&"model_reasoning_effort=\"low\""), "lightest effort, not the user's full effort: {args:?}");
        assert_eq!(args.last(), Some(&"-"));
        assert!(!args.contains(&prompt));
        assert_eq!(std::fs::read_to_string(root.path().join("prompt")).unwrap(), prompt);
    }

    /// A CLI that starts validating config keys refuses one: the key is
    /// dropped, the request retried, and the refusal remembered (#297).
    #[tokio::test]
    async fn one_shot_drops_a_refused_config_key_and_retries() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli 0.154.0\n'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "mcp" ]; then printf '[]\n'; exit 0; fi
  if [ "$arg" = "features.codex_hooks=false" ]; then
    printf 'Error loading config: unknown key features.codex_hooks\n' >&2
    exit 1
  fi
done
printf '%s\n' "$@" > args
cat > /dev/null
last=""
take=0
for arg in "$@"; do
  if [ "$take" = 1 ]; then last="$arg"; take=0; fi
  [ "$arg" = "--output-last-message" ] && take=1
done
printf 'Recovered title\n' > "$last"
"##,
        )
        .unwrap();
        let title = CodexDriver.one_shot(root.path(), "Name it", Some(&binary), &Default::default()).await.unwrap();
        assert_eq!(title, "Recovered title");
        let args = std::fs::read_to_string(root.path().join("args")).unwrap();
        assert!(!args.contains("features.codex_hooks"), "{args}");
        assert!(args.contains("features.hooks=false"), "only the refused key is dropped: {args}");
        // The explicit tool-surface keys ride the same drop-and-retry path, so
        // a CLI too old to know one still generates instead of failing (#297).
        for key in ["features.goals", "features.view_image", "features.default_mode_request_user_input"] {
            assert_eq!(super::refused_config_key(&format!("unknown key {key}")), Some(key));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_version_probe_is_not_cached() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex");
        // The launcher prints its version either way; a marker file beside
        // it makes it fail, so the binary itself never changes identity.
        koko_protocol::process::write_executable(
            &binary,
            format!("#!/bin/sh\necho 'codex-cli 0.154.0'\nif [ -f '{}/broken' ]; then exit 1; fi\n", root.path().display()),
        )
        .unwrap();
        std::fs::write(root.path().join("broken"), "").unwrap();
        assert_eq!(super::one_shot_cli_version(&binary).await, None, "a failed launcher reports no version");
        std::fs::remove_file(root.path().join("broken")).unwrap();
        assert_eq!(
            super::one_shot_cli_version(&binary).await.as_deref(),
            Some("codex-cli 0.154.0"),
            "the failure was not cached, so the fixed launcher is seen at once"
        );
    }

    /// Refused-key memory is keyed by CLI version (#297): an upgrade is
    /// offered the key again, and returning to the refusing version skips
    /// it without paying a failed attempt.
    #[tokio::test]
    async fn one_shot_refused_keys_are_remembered_per_cli_version() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        let write_fixture = |version: &str, padding: &str| {
            std::fs::write(root.path().join("version"), version).unwrap();
            koko_protocol::process::write_executable(
                &binary,
                format!(
                    r##"#!/bin/sh
# {padding}
if [ "$1" = "--version" ]; then printf 'codex-cli %s\n' "$(cat '{root}/version')"; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "mcp" ]; then printf '[]\n'; exit 0; fi
done
printf 'attempt\n' >> '{root}/attempts'
if [ "$(cat '{root}/version')" = "1.0.0" ]; then
  for arg in "$@"; do
    if [ "$arg" = "features.codex_hooks=false" ]; then
      printf 'Error loading config: unknown key features.codex_hooks\n' >&2
      exit 1
    fi
  done
fi
printf '%s\n' "$@" > '{root}/args'
cat > /dev/null
last=""
take=0
for arg in "$@"; do
  if [ "$take" = 1 ]; then last="$arg"; take=0; fi
  [ "$arg" = "--output-last-message" ] && take=1
done
printf 'Versioned title\n' > "$last"
"##,
                    root = root.path().display()
                ),
            )
            .unwrap();
        };
        let attempts = || std::fs::read_to_string(root.path().join("attempts")).unwrap_or_default().lines().count();
        let args = || std::fs::read_to_string(root.path().join("args")).unwrap();

        write_fixture("1.0.0", "a");
        let title = CodexDriver.one_shot(root.path(), "Name it", Some(&binary), &Default::default()).await.unwrap();
        assert_eq!(title, "Versioned title");
        assert!(!args().contains("features.codex_hooks"), "refused key dropped: {}", args());
        assert_eq!(attempts(), 2, "one refusal, one retry");

        // The upgrade reads the key again, so it is offered again. The
        // longer padding changes the binary identity, as an upgrade would.
        write_fixture("2.0.0", "a longer padding for the upgraded binary");
        CodexDriver.one_shot(root.path(), "Name it", Some(&binary), &Default::default()).await.unwrap();
        assert!(args().contains("features.codex_hooks=false"), "upgrade re-offers the key: {}", args());
        assert_eq!(attempts(), 3);

        // Back on the refusing version the key is skipped up front.
        write_fixture("1.0.0", "a");
        CodexDriver.one_shot(root.path(), "Name it", Some(&binary), &Default::default()).await.unwrap();
        assert!(!args().contains("features.codex_hooks"), "downgrade still skips it: {}", args());
        assert_eq!(attempts(), 4, "remembered, so no failed attempt");
    }

    /// Item 10: the plan tool is on, and a plan update is a plan tool call.
    #[tokio::test]
    async fn plan_updates_are_plan_tool_calls() {
        assert_eq!(thread_config(&[])["tools.update_plan.enabled"], true);
        assert!(thread_config(&[]).get("sandbox_workspace_write.writable_roots").is_none());
        let dirs = [
            crate::AdditionalDir { path: "/work/api".into(), writable: true },
            crate::AdditionalDir { path: "/refs/specs".into(), writable: false },
        ];
        assert_eq!(thread_config(&dirs)["sandbox_workspace_write.writable_roots"], json!(["/work/api"]));
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let plan = json!([{ "step": "Read the driver", "status": "completed" }, { "step": "Fix it", "status": "inProgress" }]);
        session
            .handle_notification(
                "turn/plan/updated",
                &json!({ "threadId": "root", "turnId": "turn-1", "explanation": "Two steps", "plan": plan }),
            )
            .await;
        let events = drain(&mut rx);
        let [DriverEvent::ToolStarted(call), DriverEvent::ToolCompleted { tool_call_id, is_error: false, .. }] = &events[..] else {
            panic!("expected one plan tool call, got {events:?}");
        };
        assert_eq!((call.name.as_str(), tool_call_id), ("update_plan", &call.id));
        assert_eq!((call.input["plan"].clone(), call.input["explanation"].clone()), (plan, json!("Two steps")));
        session.child.kill().await;
    }

    /// Item 11: a turn whose retry never resumes fails once, says why, and is stopped.
    #[tokio::test]
    async fn a_retry_that_never_resumes_fails_the_turn_once() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let retry = json!({ "threadId": "root", "turnId": "turn-1", "willRetry": true,
            "error": { "message": "Reconnecting... 2/5", "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": 429 } } } });
        session.handle_notification("error", &retry).await;
        // Progress means the retry recovered.
        session.handle_notification("item/started", &json!({ "threadId": "root", "item": { "type": "reasoning", "id": "r" } })).await;
        assert!(!session.fail_stalled_retry(Duration::ZERO).await);
        session.handle_notification("error", &retry).await;
        assert!(!session.fail_stalled_retry(Duration::from_secs(600)).await, "the wait has not run out");
        drain(&mut rx);

        let stalled = session.clone();
        let failing = tokio::spawn(async move { stalled.fail_stalled_retry(Duration::ZERO).await });
        let interrupt = next_wire(&session).await;
        assert_eq!(
            (interrupt["method"].clone(), interrupt["params"].clone()),
            (json!("turn/interrupt"), json!({ "threadId": "root", "turnId": "turn-1" }))
        );
        answer(&session, &interrupt, json!({})).await;
        assert!(failing.await.unwrap());
        let Some(DriverEvent::TurnFailed { problem: Some(problem), .. }) = rx.recv().await else { panic!("the stalled turn fails") };
        // A retry that ends on 429 is the usage limit.
        assert_eq!(problem.subject.as_deref(), Some("rate_limit"));
        assert!(session.state.lock().await.turn_id.is_none());
        session
            .handle_notification("turn/completed", &json!({ "threadId": "root", "turn": { "id": "turn-1", "status": "interrupted" } }))
            .await;
        assert!(drain(&mut rx).is_empty(), "the stopped turn ends once");
        session.child.kill().await;
    }

    /// A reconnect warns only from the second consecutive failed attempt,
    /// under one stable identity, and recovery clears the warning.
    #[tokio::test]
    async fn a_reconnect_warns_from_the_second_attempt_and_clears_on_recovery() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let reconnect = |attempt: u32| {
            json!({ "threadId": "root", "turnId": "turn-1", "willRetry": true,
                "error": { "message": format!("Reconnecting... {attempt}/5"),
                           "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": null } } } })
        };
        session.handle_notification("error", &reconnect(1)).await;
        assert!(drain(&mut rx).is_empty(), "the first failed reconnect stays silent");
        session.handle_notification("error", &reconnect(2)).await;
        session.handle_notification("error", &reconnect(3)).await;
        let warnings: Vec<_> = drain(&mut rx)
            .into_iter()
            .filter_map(|event| match event {
                DriverEvent::Notice { level, text, data } => Some((level, text, data.unwrap())),
                _ => None,
            })
            .collect();
        assert_eq!(warnings.len(), 2, "one warning per attempt from the second: {warnings:?}");
        assert!(warnings.iter().all(|(level, _, data)| *level == NoticeLevel::Warning && data["kind"] == "stream_reconnect"));
        assert_eq!(warnings[0].2["key"], warnings[1].2["key"], "repeats share one identity and merge");
        assert!(warnings[1].1.contains("3/5"), "the merged entry shows the latest attempt: {}", warnings[1].1);
        // Progress is recovery: the warning clears with no leftover entry.
        session.handle_notification("item/started", &json!({ "threadId": "root", "item": { "type": "reasoning", "id": "r" } })).await;
        let cleared: Vec<_> = drain(&mut rx)
            .into_iter()
            .filter_map(|event| match event {
                DriverEvent::Notice { data, .. } => data,
                _ => None,
            })
            .collect();
        assert_eq!(cleared, [json!({ "kind": "stream_reconnect_cleared" })]);
        // A later episode starts silent again.
        session.handle_notification("error", &reconnect(1)).await;
        assert!(drain(&mut rx).is_empty(), "a new episode's first attempt stays silent");
        session.child.kill().await;
    }

    /// A Codex MCP server that fails to start warns once in the thread,
    /// naming the server and the reason. Starting and ready stay silent,
    /// and the same server failing again adds no duplicate.
    #[tokio::test]
    async fn a_failed_mcp_server_startup_warns_once() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let status = |name: &str, status: &str, error: Value| json!({ "threadId": "root", "name": name, "status": status, "error": error, "failureReason": null });
        session.handle_notification("mcpServer/startupStatus/updated", &status("linear", "starting", Value::Null)).await;
        session.handle_notification("mcpServer/startupStatus/updated", &status("linear", "ready", Value::Null)).await;
        assert!(drain(&mut rx).is_empty(), "starting and ready stay silent");
        session.handle_notification("mcpServer/startupStatus/updated", &status("linear", "failed", json!("subscription expired"))).await;
        session.handle_notification("mcpServer/startupStatus/updated", &status("linear", "failed", json!("subscription expired"))).await;
        let notices: Vec<_> = drain(&mut rx)
            .into_iter()
            .filter_map(|event| match event {
                DriverEvent::Notice { level, text, .. } => Some((level, text)),
                _ => None,
            })
            .collect();
        assert_eq!(
            notices,
            [(NoticeLevel::Warning, "The MCP server linear failed to start: subscription expired".to_string())],
            "one warning, no duplicate on the repeat failure"
        );
        // A different server failing is its own warning.
        session.handle_notification("mcpServer/startupStatus/updated", &status("figma", "failed", Value::Null)).await;
        let notices: Vec<_> = drain(&mut rx)
            .into_iter()
            .filter_map(|event| match event {
                DriverEvent::Notice { level, text, .. } => Some((level, text)),
                _ => None,
            })
            .collect();
        assert_eq!(notices, [(NoticeLevel::Warning, "The MCP server figma failed to start, so its tools are missing.".to_string())]);
        session.child.kill().await;
    }

    /// Review finding 5: a stalled turn Codex never named still ends once, and
    /// what it sends after Koko failed it never reaches a newer turn.
    #[tokio::test]
    async fn a_stalled_turn_ends_once_and_stays_out_of_the_next_turn() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        session.state.lock().await.turn_id = None;
        // An older Codex names no turn in its retry notice, and `turn/start` has not answered.
        let retry = json!({ "threadId": "root", "willRetry": true, "error": { "message": "Reconnecting... 1/5" } });
        session.handle_notification("error", &retry).await;
        drain(&mut rx);
        assert!(session.fail_stalled_retry(Duration::ZERO).await);
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnFailed { .. })));
        // Codex names the turn later: its items and its completion end nothing twice.
        let message =
            |turn: &str| json!({ "threadId": "root", "turnId": turn, "item": { "type": "agentMessage", "id": "m", "text": "late" } });
        session.handle_notification("item/completed", &message("turn-old")).await;
        let completed = |turn: &str| json!({ "threadId": "root", "turn": { "id": turn, "status": "completed" } });
        session.handle_notification("turn/completed", &completed("turn-old")).await;
        assert!(drain(&mut rx).is_empty(), "the failed turn must not complete again");

        // A newer turn is retrying; the old turn's late items neither end that
        // retry nor show up in it, and its usage is not billed to it.
        session.state.lock().await.turn_id = Some("turn-new".into());
        let mut new_retry = retry.clone();
        new_retry["turnId"] = json!("turn-new");
        session.handle_notification("error", &new_retry).await;
        drain(&mut rx);
        session.handle_notification("item/completed", &message("turn-old")).await;
        let usage = json!({ "threadId": "root", "turnId": "turn-old", "tokenUsage": {
            "total": { "inputTokens": 9, "outputTokens": 0 }, "last": { "inputTokens": 9, "outputTokens": 0 } } });
        session.handle_notification("thread/tokenUsage/updated", &usage).await;
        let mut old_retry = retry.clone();
        old_retry["turnId"] = json!("turn-old");
        session.handle_notification("error", &old_retry).await;
        assert!(drain(&mut rx).is_empty(), "nothing of the old turn reaches the new one");
        assert_eq!(session.state.lock().await.retrying.as_ref().and_then(|retry| retry.turn_id.clone()).as_deref(), Some("turn-new"));
        assert!(session.turn_usage.lock().await.is_none());
        session.handle_notification("turn/completed", &completed("turn-new")).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })));

        // The ended turns kept are bounded.
        let mut st = session.state.lock().await;
        for turn in 0..100 {
            st.end_turn(&format!("t{turn}"));
        }
        assert_eq!(st.ended_turns.len(), ENDED_TURNS_KEPT);
        assert!(st.turn_ended("t99") && !st.turn_ended("t0") && !st.turn_ended("turn-old"));
        drop(st);
        session.child.kill().await;
    }

    /// Review finding 1 (round 3): a turn that stalls before `turn/start`
    /// answers is failed once and never becomes current when the answer
    /// comes; its late completion cannot end the user's next turn.
    #[tokio::test]
    async fn a_turn_that_stalls_while_starting_never_becomes_current() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        session.state.lock().await.turn_id = None;
        let handle = handle(&session);
        let sending = tokio::spawn(async move {
            let result = handle.send_message("m", &UserMessage::text("hello")).await;
            (handle, result)
        });
        let start = next_wire(&session).await;
        assert_eq!(start["method"], "turn/start");
        // Codex retries before it answers, and names no turn.
        let retry = json!({ "threadId": "root", "willRetry": true, "error": { "message": "Reconnecting... 1/5" } });
        session.handle_notification("error", &retry).await;
        drain(&mut rx);
        assert!(session.fail_stalled_retry(Duration::ZERO).await);
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnFailed { .. })));
        // Now `turn/start` answers with the turn Koko already failed.
        answer(&session, &start, json!({ "turn": { "id": "turn-stalled" } })).await;
        let (handle, result) = sending.await.unwrap();
        result.unwrap();
        {
            let st = session.state.lock().await;
            assert_eq!(st.turn_id, None, "the failed turn is not current");
            assert!(st.turn_ended("turn-stalled"));
        }
        let completed = |turn: &str| json!({ "threadId": "root", "turn": { "id": turn, "status": "completed" } });
        session.handle_notification("turn/completed", &completed("turn-stalled")).await;
        assert!(drain(&mut rx).is_empty(), "the failed turn must not complete again");

        // The next turn is the user's own and ends normally, once.
        let (handle, _) = {
            let task = tokio::spawn(async move {
                let result = handle.send_message("m2", &UserMessage::text("again")).await;
                (handle, result)
            });
            let start = next_wire(&session).await;
            answer(&session, &start, json!({ "turn": { "id": "turn-next" } })).await;
            let (handle, result) = task.await.unwrap();
            result.unwrap();
            (handle, ())
        };
        assert_eq!(session.state.lock().await.turn_id.as_deref(), Some("turn-next"));
        session.handle_notification("turn/completed", &completed("turn-stalled")).await;
        assert!(drain(&mut rx).is_empty(), "a late completion of the failed turn ends nothing");
        session.handle_notification("turn/completed", &completed("turn-next")).await;
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })));
        handle.close().await.unwrap();
    }

    /// Item 11: a failed turn is classified by `codexErrorInfo` before its text.
    #[tokio::test]
    async fn failed_turns_are_classified_by_codex_error_info() {
        let (session, mut rx) = echo_session(PermissionMode::Supervised);
        let failed = |turn: &str, info: Value, message: &str| json!({ "threadId": "root", "turn": { "id": turn, "status": "failed", "error": { "message": message, "codexErrorInfo": info } } });
        // The text alone reads as a usage limit; Codex says the context is too long.
        session
            .handle_notification("turn/completed", &failed("turn-1", json!("contextWindowExceeded"), "Token limit reached for this model"))
            .await;
        let Some(DriverEvent::TurnFailed { problem, .. }) = rx.recv().await else { panic!("turn failed") };
        assert!(problem.is_none(), "{problem:?}");
        session.handle_notification("turn/completed", &failed("turn-2", json!("usageLimitExceeded"), "Request failed")).await;
        let Some(DriverEvent::TurnFailed { problem: Some(problem), .. }) = rx.recv().await else { panic!("turn failed") };
        assert_eq!(problem.subject.as_deref(), Some("rate_limit"));
        session.child.kill().await;
    }

    /// Item 11: when Codex exits, the error says why, from its stderr.
    #[tokio::test]
    async fn an_exit_says_why_from_codex_stderr() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        koko_protocol::process::write_executable(
            &binary,
            "#!/bin/sh\nIFS= read -r initialize\nprintf 'Error loading config.toml: unknown variant `fast` for key model_reasoning_effort\\n' >&2\nexit 1\n",
        )
        .unwrap();
        let error = match spawn_fixture(fixture_config(root.path(), binary, PermissionMode::Supervised, HashMap::new())).await {
            Ok(_) => panic!("a Codex that exits cannot start"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("unknown variant `fast`"), "{error}");
        assert!(error.contains("code 1"), "{error}");
    }

    /// Review finding 1: a probe whose Codex ignores the end of its input (and
    /// SIGTERM) is stopped when the wait for startup work runs out, and the
    /// wait ends there. One with nothing else in its group stops at once.
    #[tokio::test(start_paused = true)]
    async fn a_probe_that_ignores_end_of_input_is_stopped_at_the_deadline() {
        let stubborn = || {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.args(["-c", "trap '' TERM; while :; do sleep 1; done"]);
            NdjsonChild::spawn(cmd).unwrap()
        };
        for busy in [true, false] {
            let checks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let counted = checks.clone();
            let started = tokio::time::Instant::now();
            let stop = stop_when_startup_work_ends(stubborn(), STARTUP_WORK_LIMIT, move |_| {
                counted.fetch_add(1, Ordering::SeqCst);
                std::future::ready(busy)
            });
            // No timeout around it: paused time jumps to any pending timer
            // while the process is being reaped.
            let child = stop.await;
            assert!(matches!(child.child.lock().await.try_wait(), Ok(Some(_))), "the probe's process was stopped");
            if busy {
                assert!(started.elapsed() >= STARTUP_WORK_LIMIT);
                assert!(checks.load(Ordering::SeqCst) <= 121, "one check every 500 ms, until the deadline");
            } else {
                assert_eq!(checks.load(Ordering::SeqCst), 1, "nothing else in the group: no wait");
            }
        }
    }

    /// Item 11: stopping a probe waits for Codex's startup git/ssh to finish.
    /// The fixture's "fetch" runs until Codex's input closes, then reports
    /// through a FIFO: it reports only if its group was not stopped first.
    #[tokio::test]
    async fn probes_let_codex_startup_work_finish() {
        use tokio::io::AsyncReadExt;
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("codex-fixture");
        let done = root.path().join("fetched");
        assert!(std::process::Command::new("mkfifo").arg(&done).status().unwrap().success());
        koko_protocol::process::write_executable(
            &binary,
            format!(
                r##"#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'codex-cli 0.154.0\n'
  exit 0
fi
IFS= read -r initialize
printf '{{"id":1,"result":{{}}}}\n'
IFS= read -r initialized
IFS= read -r models
exec 3<&0
(cat <&3 >/dev/null; printf 'fetched\n' > '{done}') >/dev/null 2>&1 &
printf '{{"id":2,"result":{{"data":[]}}}}\n'
"##,
                done = done.display()
            ),
        )
        .unwrap();
        let mut fetched = tokio::net::unix::pipe::OpenOptions::new().open_receiver(&done).unwrap();
        // Held open, so the read waits for the fetch instead of ending at once.
        let _writer = tokio::net::unix::pipe::OpenOptions::new().open_sender(&done).unwrap();
        let context = ProbeContext { binary: Some(binary), cwd: Some(root.path().into()), ..ProbeContext::default() };
        assert!(CodexDriver.probe_with_context(&context).await.available);
        let mut line = [0u8; 8];
        tokio::time::timeout(Duration::from_secs(30), fetched.read_exact(&mut line))
            .await
            .expect("the probe stopped Codex's startup work before it finished")
            .unwrap();
        assert_eq!(&line, b"fetched\n");
    }
}

#[cfg(test)]
pub(crate) mod matrix_tests {
    use super::*;
    use std::time::Duration;

    pub(crate) async fn verify_deny_and_cancel() {
        let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
        let (events, mut rx) = mpsc::channel(16);
        let mut state = State::new(PermissionMode::Supervised);
        state.thread_id = Some("root".into());
        state.turn_id = Some("turn-1".into());
        let session = CodexSession::new(child, events, state, None);
        let handle = Handle(session.clone(), crate::ndjson::SessionLifetime::new(session.child.clone()));
        let asked = json!({ "network": { "enabled": true } });
        let params =
            json!({ "threadId": "root", "turnId": "turn-1", "itemId": "item-1", "cwd": "/repo", "reason": "commit", "permissions": asked });
        session.handle_server_request(json!(42), "item/permissions/requestApproval", &params).await;
        let Some(DriverEvent::PermissionRequest { request_id, .. }) = rx.recv().await else {
            panic!("the permission request must reach the user");
        };
        handle.respond_permission(&request_id, &ApprovalDecision::Deny { reason: Some("blocked".into()) }).await.unwrap();
        let response =
            tokio::time::timeout(Duration::from_secs(5), async { session.child.lines.lock().await.recv().await.unwrap() }).await.unwrap();
        assert_eq!(response["id"], json!(42));
        assert_eq!(response["result"], json!({ "permissions": {}, "scope": "turn" }));
        handle.close().await.unwrap();
        assert!(handle.respond_permission(&request_id, &ApprovalDecision::AllowOnce).await.is_err());
    }
}
