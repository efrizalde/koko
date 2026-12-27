//! OpenCode driver: runs `opencode serve` per session and speaks its HTTP API,
//! consuming the server-sent event stream for progress.
//!
//! One server process per koko thread keeps lifecycle simple: the process's
//! cwd is the project directory, and closing the session kills it. Sessions
//! are persisted by OpenCode on disk, so resuming is just prompting the same
//! `ses_*` id from a fresh server.
//!
//! OpenCode 2 replaced the server API; `v2` speaks it. The installed version
//! picks the implementation at probe and spawn time.

pub(crate) mod v2;

use koko_protocol::process::NoWindow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use async_trait::async_trait;
use futures::StreamExt;
use koko_protocol::*;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::{Mutex, mpsc};

pub(crate) use v2::Server as V2Server;

use crate::binary::{at_least, parse_semver, resolve, version_of};
use crate::{
    AgentDriver, AgentSession, DriverError, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, NativeToolBridge, ProbeContext,
    Result, SessionConfig, SpawnedSession, summarize_tool_call,
};

const MIN_VERSION: (u64, u64, u64) = (1, 10, 0);
/// The v2 API Koko was built against; earlier 2.x builds predate it.
const MIN_V2_VERSION: (u64, u64, u64) = (2, 2, 0);
/// OpenCode writes the compaction summary in the background on its own from this
/// version (`compaction.background`, on by default).
const NATIVE_BACKGROUND_COMPACTION_VERSION: (u64, u64, u64) = (2, 3, 1);
const MAX_SKILL_DISCOVERY_BYTES: usize = 8 * 1024 * 1024;
const MODEL_DISCOVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

#[derive(Default)]
pub struct OpencodeDriver;

/// `opencode models` arguments. OpenCode 2 hands CLI commands to a shared
/// background server (`opencode serve --service`) that it starts on demand
/// and leaves running with the user's MCP servers loaded; `--standalone`
/// answers from a private server that exits with the command.
fn models_args(api: Option<Api>) -> &'static [&'static str] {
    match api {
        Some(Api::V2) => &["models", "--standalone"],
        _ => &["models"],
    }
}

async fn opencode_models(bin: &std::path::Path, api: Option<Api>, context: &ProbeContext) -> Vec<ProviderModel> {
    let mut command = crate::binary::command(bin).no_window();
    command.args(models_args(api)).stdin(Stdio::null()).kill_on_drop(true);
    if let Some(cwd) = &context.cwd {
        command.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut command, &context.env);
    let output = match tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, crate::process_tree::output(&mut command)).await {
        Ok(Ok(output)) if output.status.success() => output,
        _ => return Vec::new(),
    };
    let mut models: Vec<ProviderModel> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let id = line.trim();
            if id.is_empty() {
                return None;
            }
            let (provider, name) = id.split_once('/').unwrap_or(("", id));
            Some(ProviderModel {
                id: id.to_string(),
                display_name: name.to_string(),
                resolved_id: None,
                description: None,
                provider: (!provider.is_empty()).then(|| provider.to_string()),
                efforts: Vec::new(),
                efforts_reported: false,
                default_effort: None,
                is_default: false,
                parameters: Vec::new(),
                variants: Vec::new(),
                image_input: None,
                audio_input: None,
            })
        })
        .collect();
    models.sort_by(|a, b| a.provider.cmp(&b.provider).then_with(|| a.display_name.cmp(&b.display_name)));
    models
}

/// Efforts a model accepts: the ids of its v2 variants. Listing variant ids
/// directly covers variants that do not map `settings.reasoningEffort`, and
/// keeps what the picker shows in sync with what a session accepts.
fn variant_efforts(variants: &[Value]) -> Vec<String> {
    let mut efforts: Vec<String> = Vec::new();
    for variant in variants {
        let Some(id) = variant["id"].as_str().map(str::trim).filter(|id| !id.is_empty()) else { continue };
        if !efforts.iter().any(|seen| seen == id) {
            efforts.push(id.to_string());
        }
    }
    efforts
}

const VARIANT_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(600);
const VARIANT_CACHE_MISS_TTL: std::time::Duration = std::time::Duration::from_secs(60);

type VariantCacheKey = (PathBuf, BTreeMap<String, String>);
/// One `/api/model` row: its variants and whether it accepts image input, when reported.
type CatalogEntry = (Vec<Value>, Option<bool>, Option<bool>);
type VariantCache = HashMap<VariantCacheKey, (std::time::Instant, HashMap<String, CatalogEntry>)>;

fn cached_variants(cache: &VariantCache, key: &VariantCacheKey, now: std::time::Instant) -> Option<HashMap<String, CatalogEntry>> {
    cache.get(key).and_then(|(at, catalog)| {
        let ttl = if catalog.is_empty() { VARIANT_CACHE_MISS_TTL } else { VARIANT_CACHE_TTL };
        (now.duration_since(*at) < ttl).then(|| catalog.clone())
    })
}

async fn variant_catalog(bin: &Path, context: &ProbeContext) -> HashMap<String, CatalogEntry> {
    static CACHE: std::sync::Mutex<Option<VariantCache>> = std::sync::Mutex::new(None);
    static PROBE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let key = (bin.to_path_buf(), context.env.clone());
    if let Some(catalog) = CACHE.lock().unwrap().as_ref().and_then(|cache| cached_variants(cache, &key, std::time::Instant::now())) {
        return catalog;
    }
    let _flight = PROBE.lock().await;
    if let Some(catalog) = CACHE.lock().unwrap().as_ref().and_then(|cache| cached_variants(cache, &key, std::time::Instant::now())) {
        return catalog;
    }
    let catalog = read_variant_catalog(bin, &context.env).await.unwrap_or_default();
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(key, (std::time::Instant::now(), catalog.clone()));
    catalog
}

/// Parse `/api/model` variants into a catalog keyed by `providerID/id`.
fn parse_model_catalog(models: &[Value]) -> HashMap<String, CatalogEntry> {
    let mut catalog = HashMap::new();
    for model in models {
        let Some(id) = model["id"].as_str() else { continue };
        let key = match model["providerID"].as_str() {
            Some(provider) if !provider.is_empty() => format!("{provider}/{id}"),
            _ => id.to_string(),
        };
        let image_input = crate::models::image_input_from(model);
        let audio_input = crate::models::audio_input_from(model);
        if let Some(variants) = model["variants"].as_array() {
            catalog.insert(key, (variants.clone(), image_input, audio_input));
        } else if image_input.is_some() || audio_input.is_some() {
            catalog.insert(key, (Vec::new(), image_input, audio_input));
        }
    }
    catalog
}

/// One fixed, per-user folder for the variant probe. OpenCode 2 records every
/// folder it serves as a project, so a fresh folder per probe would add a
/// project to the user's OpenCode on every refresh. The folder is kept: a
/// server still exiting holds it as its working directory on Windows.
fn probe_folder(env: &BTreeMap<String, String>) -> PathBuf {
    let var = |key: &str| env.get(key).cloned().or_else(|| std::env::var(key).ok()).filter(|value| !value.is_empty()).map(PathBuf::from);
    // The system temp folder is per-user on macOS and Windows, shared on Linux.
    let base = if cfg!(target_os = "linux") {
        var("XDG_CACHE_HOME").or_else(|| var("HOME").map(|home| home.join(".cache"))).unwrap_or_else(std::env::temp_dir)
    } else {
        std::env::temp_dir()
    };
    base.join("koko").join("opencode-probe")
}

async fn read_variant_catalog(bin: &Path, env: &BTreeMap<String, String>) -> Option<HashMap<String, CatalogEntry>> {
    let folder = probe_folder(env);
    tokio::fs::create_dir_all(&folder).await.ok()?;
    let models = tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, async {
        let env = env.iter().collect::<Vec<_>>();
        let server = v2::Server::start(bin, Some(&folder), env, &[]).await.ok()?;
        server.call(reqwest::Method::GET, "/api/model", None).await.ok()?["data"].as_array().cloned()
    })
    .await
    .ok()
    .flatten();
    Some(parse_model_catalog(models.unwrap_or_default().as_slice()))
}

/// Merge v2 variant efforts into the CLI model catalog. Rows join on the
/// full `provider/model` id; v1 and failed probes keep the plain catalog.
fn merge_efforts(models: &mut [ProviderModel], catalog: &HashMap<String, CatalogEntry>) {
    for model in models {
        let Some((variants, image_input, audio_input)) = catalog.get(&model.id) else { continue };
        if model.image_input.is_none() {
            model.image_input = *image_input;
        }
        if model.audio_input.is_none() {
            model.audio_input = *audio_input;
        }
        if !model.efforts.is_empty() {
            continue;
        }
        // The catalog entry itself is the report: no variants means it
        // reported no tiers, not that tier information is missing.
        model.efforts_reported = true;
        let efforts = variant_efforts(variants);
        if !efforts.is_empty() {
            model.efforts = efforts;
        }
    }
}
/// Which server API an installed OpenCode speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Api {
    V1,
    V2,
}

/// The API for a parsed version, or why Koko cannot drive it.
fn api_for(version: (u64, u64, u64)) -> std::result::Result<Api, String> {
    let shown = format!("{}.{}.{}", version.0, version.1, version.2);
    match version {
        (major, ..) if major >= 3 => Err(format!(
            "OpenCode {shown} is newer than this Koko supports. Update Koko, or install OpenCode 2 with `opencode upgrade {}.{}.{}`",
            MIN_V2_VERSION.0, MIN_V2_VERSION.1, MIN_V2_VERSION.2
        )),
        (2, ..) if version < MIN_V2_VERSION => Err(format!(
            "OpenCode {shown} has an early 2.x server API. Update with `opencode upgrade` (Koko needs {}.{}.{} or later)",
            MIN_V2_VERSION.0, MIN_V2_VERSION.1, MIN_V2_VERSION.2
        )),
        (2, ..) => Ok(Api::V2),
        _ if version < MIN_VERSION => {
            Err(format!("OpenCode {shown} is older than the required {}.{}.{}", MIN_VERSION.0, MIN_VERSION.1, MIN_VERSION.2))
        }
        _ => Ok(Api::V1),
    }
}

/// Binary path -> (modification time, parsed version).
type VersionCache = HashMap<PathBuf, (Option<std::time::SystemTime>, Option<(u64, u64, u64)>)>;

/// The version of `bin`, cached by path and modification time.
async fn cached_version(bin: &Path) -> Option<(u64, u64, u64)> {
    static CACHE: std::sync::Mutex<Option<VersionCache>> = std::sync::Mutex::new(None);
    let modified = std::fs::metadata(bin).and_then(|meta| meta.modified()).ok();
    let cached = CACHE.lock().unwrap().as_ref().and_then(|cache| cache.get(bin).cloned());
    match cached {
        Some((stamp, version)) if stamp == modified && modified.is_some() => version,
        _ => {
            let version = version_of(bin, &["--version"]).await.and_then(|line| parse_semver(&line));
            CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(bin.to_path_buf(), (modified, version));
            version
        }
    }
}

/// The API of `bin`, cached by path and modification time. An unreadable
/// version keeps the v1 path, as before v2 support.
pub(crate) async fn api_of(bin: &Path) -> std::result::Result<Api, String> {
    let version = cached_version(bin).await;
    match version {
        // Spawning never rejected an old 1.x build; only 2.x and later are gated here.
        Some(version) if version.0 >= 2 => api_for(version),
        _ => Ok(Api::V1),
    }
}

impl OpencodeDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let mut status = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: ProviderKind::Opencode.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };
        let bin = match resolve(ProviderKind::Opencode, context.binary.as_ref()) {
            Ok(b) => b,
            Err(e) => {
                status.unavailable_reason = Some(format!("{e}. Install with: npm install -g opencode-ai"));
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        match version_of(&bin, &["--version"]).await {
            Some(v) => {
                let support = match parse_semver(&v) {
                    Some(version) => api_for(version).map(Some),
                    None if at_least(&v, MIN_VERSION) => Ok(None),
                    None => Err(format!("OpenCode {v} is older than the required {}.{}.{}", MIN_VERSION.0, MIN_VERSION.1, MIN_VERSION.2)),
                };
                status.version = Some(v);
                match support {
                    Ok(api) => {
                        status.available = true;
                        status.models = opencode_models(&bin, api, context).await;
                        if api == Some(Api::V2) {
                            let catalog = variant_catalog(&bin, context).await;
                            merge_efforts(&mut status.models, &catalog);
                            // Per-model efforts only: a global fallback list would
                            // accept an effort for models without variants, and a
                            // probe-time union changes order run to run.
                            if status.models.iter().any(|model| !model.efforts.is_empty()) {
                                status.supports_effort_switch = true;
                            }
                        }
                    }
                    Err(reason) => status.unavailable_reason = Some(reason),
                }
            }
            None => status.unavailable_reason = Some("could not run `opencode --version`".into()),
        }
        status
    }
}

/// Ask OpenCode for the effective skill catalog in this project. The CLI
/// applies OpenCode's own config, compatibility roots, and precedence rules,
/// which a filesystem walk cannot reconstruct reliably.
pub async fn discover_skills(cwd: &Path, binary: Option<&PathBuf>, env: &BTreeMap<String, String>) -> Option<Vec<SkillInfo>> {
    let bin = resolve(ProviderKind::Opencode, binary).ok()?;
    match api_of(&bin).await {
        Ok(Api::V2) => return v2::discover_skills(&bin, cwd, env).await,
        Err(_) => return None,
        Ok(Api::V1) => {}
    }
    let mut command = crate::binary::command(bin).no_window();
    command.current_dir(cwd).args(["debug", "skill"]).stdin(Stdio::null()).stderr(Stdio::null());
    koko_protocol::process::apply_spawn_env(&mut command, env);
    let output = tokio::time::timeout(std::time::Duration::from_secs(10), crate::process_tree::output(&mut command)).await.ok()?.ok()?;
    if !output.status.success() || output.stdout.len() > MAX_SKILL_DISCOVERY_BYTES {
        return None;
    }
    parse_skills(&output.stdout, cwd)
}

fn parse_skills(bytes: &[u8], cwd: &Path) -> Option<Vec<SkillInfo>> {
    let entries = serde_json::from_slice::<Vec<Value>>(bytes).ok()?;
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        let Some(name) = entry.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()) else { continue };
        let Some(location) = entry.get("location").and_then(Value::as_str).map(str::trim).filter(|path| !path.is_empty()) else { continue };
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let description =
            entry.get("description").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
        let scope = if location == "<built-in>" {
            SkillScope::System
        } else {
            let path = Path::new(location);
            let resolved = if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) };
            if resolved.starts_with(cwd) { SkillScope::Project } else { SkillScope::User }
        };
        skills.push(SkillInfo {
            name: name.to_string(),
            display_name: None,
            description,
            path: location.to_string(),
            scope,
            enabled: true,
            home: None,
            plugin: None,
        });
    }
    skills.sort_by_key(|skill| skill.name.to_ascii_lowercase());
    Some(skills)
}

#[async_trait]
impl AgentDriver for OpencodeDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Opencode
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_inner(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_inner(context).await
    }

    async fn list_sessions(
        &self,
        context: &ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<koko_protocol::methods::SessionsListResult> {
        crate::sessions::list(self.kind(), context, cursor, query).await
    }

    async fn read_session(&self, context: &ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(self.kind(), context, id).await
    }

    async fn open_session_reader(&self, context: &ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(self.kind(), context).await
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        let bin = resolve(ProviderKind::Opencode, config.binary.as_ref())?;
        if api_of(&bin).await.map_err(DriverError::Unsupported)? == Api::V2 {
            let native_background = cached_version(&bin).await.is_some_and(|version| version >= NATIVE_BACKGROUND_COMPACTION_VERSION);
            return v2::spawn(&bin, config, native_background).await;
        }
        let native_config = config
            .native_tool_bridge
            .as_ref()
            .map(|bridge| opencode_config_content(config.env.get("OPENCODE_CONFIG_CONTENT"), bridge))
            .transpose()?;
        let native_config = with_compaction(
            native_config,
            config.env.get("OPENCODE_CONFIG_CONTENT"),
            compaction_config(config.model.as_deref(), config.compaction.auto_compact_tokens),
        )?;
        let (child, tree, base) = retry_locked_start(|| start_server(&bin, &config.cwd, &config.env, native_config.as_deref())).await?;

        let http = reqwest::Client::builder().build().map_err(|e| DriverError::Protocol(e.to_string()))?;
        let dir = config.cwd.to_string_lossy().to_string();
        for _ in 0..50 {
            // Each probe is bounded: a server that accepts the connection
            // and then stalls must not hang the start (and its thread)
            // forever behind one health check.
            if http
                .get(format!("{base}/global/health"))
                .timeout(std::time::Duration::from_millis(500))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }

        let (tx, rx) = mpsc::channel(1024);
        let session = Arc::new(OpencodeSession {
            http,
            base: base.clone(),
            dir: dir.clone(),
            child: Mutex::new(child),
            events: tx,
            state: Mutex::new(State {
                compact_operation: None,
                manual_compaction: false,
                commands: Vec::new(),
                context_windows: HashMap::new(),
                session_id: None,
                model: config.model.clone(),
                coordinator_instructions: config.native_tool_bridge.as_ref().and_then(|bridge| bridge.provider_instructions()),
                mode: config.permission_mode,
                parts: HashMap::new(),
                message_roles: HashMap::new(),
                pending_images: HashMap::new(),
                turn_usage: Usage::default(),
                turn_cost: None,
                turn_started: None,
                active: false,
                pending: HashMap::new(),
                current_message_id: None,
                context_overflow: None,
                children: HashMap::new(),
                rule_locks: HashMap::new(),
            }),
        });

        // Subscribe before the session exists so no event of the first turn is
        // missed: a quick turn can finish before a late subscription attaches.
        let stream =
            tokio::time::timeout(FIRST_SUBSCRIBE_TIMEOUT, session.http.get(format!("{base}/event")).query(&[("directory", &dir)]).send())
                .await
                .map_err(|_| DriverError::Protocol("opencode /event did not answer".into()))?
                .map_err(net)?;
        if !stream.status().is_success() {
            return Err(DriverError::Protocol(format!("opencode /event: {}", stream.status())));
        }

        // Create or adopt the session.
        let session_id = match (&config.resume_session_id, config.fork) {
            (Some(id), false) => {
                // Verify it exists on this server.
                let r = session
                    .http
                    .get(format!("{base}/session/{id}"))
                    .query(&[("directory", &dir)])
                    .timeout(START_CALL_TIMEOUT)
                    .send()
                    .await
                    .map_err(net)?;
                if !r.status().is_success() {
                    return Err(DriverError::Protocol(format!("opencode session {id} not found in {dir}")));
                }
                id.clone()
            }
            (Some(id), true) => {
                // Fork keeps messages before `messageID`; the id of the first dropped turn's user message.
                let body = match config.rewind.as_ref().and_then(|r| r.drop_from.turn_id.clone()) {
                    Some(mid) => json!({ "messageID": mid }),
                    None => json!({}),
                };
                let r = session
                    .http
                    .post(format!("{base}/session/{id}/fork"))
                    .query(&[("directory", &dir)])
                    .json(&body)
                    .timeout(START_CALL_TIMEOUT)
                    .send()
                    .await
                    .map_err(net)?;
                let v: Value = r.json().await.map_err(net)?;
                v.get("id").and_then(|i| i.as_str()).ok_or_else(|| DriverError::Protocol("fork returned no id".into()))?.to_string()
            }
            (None, _) => {
                let mut body = json!({ "title": "koko", "permission": ruleset(config.permission_mode) });
                if let Some((provider, model)) = config.model.as_deref().and_then(split_model) {
                    body["model"] = json!({ "providerID": provider, "id": model });
                }
                let r = session
                    .http
                    .post(format!("{base}/session"))
                    .query(&[("directory", &dir)])
                    .json(&body)
                    .timeout(std::time::Duration::from_secs(600))
                    .send()
                    .await
                    .map_err(net)?;
                let v: Value = r.json().await.map_err(net)?;
                v.get("id")
                    .and_then(|i| i.as_str())
                    .ok_or_else(|| DriverError::Protocol(format!("session create failed: {v}")))?
                    .to_string()
            }
        };
        session.state.lock().await.session_id = Some(session_id.clone());
        if config.resume_session_id.is_some() {
            // A resumed or forked session keeps the rules it was stored with.
            // Write the ones for this thread's current mode: a session that kept
            // an older, looser mode while the thread shows this one is worse than
            // one that does not start. Its subagents are brought up to date too,
            // since the server forgets nothing about them across a restart.
            let rules = json!({ "permission": ruleset(config.permission_mode) });
            session.send(reqwest::Method::PATCH, &format!("/session/{session_id}"), rules, Some(CHILD_RULES_TIMEOUT)).await?;
            let listed = session.list_children(&session_id).await?;
            session.rewrite_child_rules(listed).await;
        }
        session.emit(DriverEvent::SessionBound { session_id, model: config.model.clone() }).await;

        let reader = session.clone();
        let worker = crate::process_tree::SessionTask(tokio::spawn(async move {
            tokio::join!(reader.discover_metadata(), reader.clone().event_loop(Some(stream)));
        }));

        Ok(SpawnedSession { session: Box::new(Handle(session, std::sync::Mutex::new(Some(tree)), Some(worker))), events: rx })
    }
}

/// One `opencode serve` start: the process, its process tree and its address.
async fn start_server(
    bin: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    native_config: Option<&str>,
) -> std::result::Result<(Child, crate::process_tree::ProcessTree, String), StartFailure> {
    let mut cmd = crate::binary::command(bin).no_window();
    cmd.current_dir(cwd)
        .args(["serve", "--port", "0", "--hostname", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    koko_protocol::process::apply_spawn_env(&mut cmd, env);
    if let Some(native_config) = native_config {
        cmd.env("OPENCODE_CONFIG_CONTENT", native_config);
    }
    tracing::info!(bin = %bin.display(), cwd = %cwd.display(), "spawning opencode serve");
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|error| StartFailure::plain(error.into()))?;
    let tree = crate::process_tree::ProcessTree::server(child.id().expect("spawned opencode"));
    let stdout = child.stdout.take().ok_or_else(|| DriverError::Protocol("no stdout".into()))?;
    let stderr = child.stderr.take().ok_or_else(|| DriverError::Protocol("no stderr".into()))?;
    let stderr = StderrTail::capture(stderr);

    // Wait for "opencode server listening on http://127.0.0.1:PORT".
    let mut lines = BufReader::new(stdout).lines();
    let found = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while let Ok(Some(l)) = lines.next_line().await {
            tracing::debug!(target: "provider.stdout", "{l}");
            if let Some(idx) = l.find("http://") {
                return Some(l[idx..].trim().trim_end_matches('/').to_string());
            }
        }
        None
    })
    .await;
    match found {
        Ok(Some(url)) => {
            tokio::spawn(async move {
                while let Ok(Some(l)) = lines.next_line().await {
                    tracing::debug!(target: "provider.stdout", "{l}");
                }
            });
            Ok((child, tree, url))
        }
        _ => {
            let _ = child.kill().await;
            let database_locked = is_database_locked(&stderr.finish().await);
            Err(StartFailure {
                error: DriverError::Protocol("opencode serve did not announce a listening address".into()),
                database_locked,
            })
        }
    }
}

fn net(e: reqwest::Error) -> DriverError {
    DriverError::Protocol(format!("opencode http: {e}"))
}

fn split_model(s: &str) -> Option<(String, String)> {
    let (p, m) = s.split_once('/')?;
    Some((p.to_string(), m.to_string()))
}

/// How long an event stream may stay silent. OpenCode sends a heartbeat every
/// 10-15 seconds, so more silence than this means the stream is stuck, not idle.
pub(super) const SILENT_STREAM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);
/// How long a re-subscription to the event stream may take to answer.
pub(super) const SUBSCRIBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// The first subscription also waits for a cold server to load its project.
pub(super) const FIRST_SUBSCRIBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// One start-up call (session lookup or fork) while a session starts. A
/// stalled answer fails the start, which the daemon retries with backoff,
/// instead of quarantining the thread behind a silent server.
const START_CALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// One read or write while settling a turn after a reconnect.
pub(super) const RECONCILE_CALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// Messages read per request while looking for a turn's prompt, and how many
/// are read at most (the page doubles until it holds the prompt).
const SETTLE_PAGE: usize = 100;
const SETTLE_PAGE_CAP: usize = 1600;
/// One rules update sent to a subagent session.
pub(super) const CHILD_RULES_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Server-sent events cut out of a byte stream. A network chunk can end in the
/// middle of a multibyte character, so bytes are kept until a whole event
/// (ending in a blank line) has arrived and only that is decoded.
#[derive(Default)]
pub(super) struct SseFrames {
    buf: Vec<u8>,
}

impl SseFrames {
    /// Add a chunk and return the JSON `data:` payloads of every event it completed.
    pub(super) fn push(&mut self, chunk: &[u8]) -> Vec<Value> {
        self.buf.extend_from_slice(chunk);
        let mut payloads = Vec::new();
        while let Some(end) = self.buf.windows(2).position(|pair| pair == b"\n\n") {
            let frame: Vec<u8> = self.buf.drain(..end + 2).collect();
            for line in String::from_utf8_lossy(&frame[..end]).lines() {
                if let Some(data) = line.strip_prefix("data:")
                    && let Ok(value) = serde_json::from_str::<Value>(data.trim())
                {
                    payloads.push(value);
                }
            }
        }
        payloads
    }
}

/// Why [`read_frames`] stopped.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum StreamEnd {
    /// The server closed the stream or the connection broke, with the
    /// failure detail when the connection broke.
    Closed(Option<String>),
    /// No bytes (not even a heartbeat) arrived for the silence limit.
    Silent,
}

/// Feed every event of `stream` to `on_event` until it ends, breaks or stays
/// silent for `silence`. Returns why it stopped and how many events it
/// delivered.
pub(super) async fn read_frames<S, B, E, F, Fut>(mut stream: S, silence: std::time::Duration, mut on_event: F) -> (StreamEnd, usize)
where
    S: futures::Stream<Item = std::result::Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut frames = SseFrames::default();
    let mut delivered = 0;
    loop {
        match tokio::time::timeout(silence, stream.next()).await {
            Err(_) => return (StreamEnd::Silent, delivered),
            Ok(None) => return (StreamEnd::Closed(None), delivered),
            Ok(Some(Err(error))) => return (StreamEnd::Closed(Some(error.to_string())), delivered),
            Ok(Some(Ok(chunk))) => {
                for event in frames.push(chunk.as_ref()) {
                    delivered += 1;
                    on_event(event).await;
                }
            }
        }
    }
}

/// Consecutive event-stream disconnects with no events delivered in between.
/// The first stays silent, since a single blip that recovers is not news.
/// From the second, one warning shows for the outage, and delivered events
/// reset the count so a later outage can warn again.
#[derive(Default)]
pub(super) struct DisconnectNotice {
    consecutive: u32,
    warned: bool,
}

impl DisconnectNotice {
    /// The stream delivered events: the outage, if any, is over.
    pub(super) fn delivered(&mut self) {
        *self = Self::default();
    }

    /// The stream disconnected or could not be subscribed, with the failure
    /// detail when there is one. Returns the warning to post, if this
    /// disconnect is the one that earns it.
    pub(super) fn disconnected(&mut self, detail: Option<String>) -> Option<DriverEvent> {
        self.consecutive += 1;
        if self.consecutive < 2 || self.warned {
            return None;
        }
        self.warned = true;
        let text = match detail {
            Some(detail) => format!("OpenCode event stream disconnected. Reconnecting. ({detail})"),
            None => "OpenCode event stream disconnected. Reconnecting.".into(),
        };
        Some(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: None })
    }
}

/// The context window a model offers: its input limit when it has one, else its whole context.
pub(super) fn model_window(limit: &Value) -> Option<u64> {
    let size = |key: &str| limit.get(key).and_then(Value::as_u64).filter(|size| *size > 0);
    size("input").or_else(|| size("context"))
}

fn event_of(ty: &str, properties: Value) -> Value {
    json!({ "type": ty, "properties": properties })
}

/// Rules as a list, for either server API.
fn rule_list(rules: &Value) -> Vec<Value> {
    rules.as_array().cloned().unwrap_or_default()
}

/// Every mode's ruleset, the rules Koko itself ever writes into a session.
fn all_rulesets() -> Vec<Vec<Value>> {
    [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess]
        .into_iter()
        .map(|mode| rule_list(&ruleset(mode)))
        .collect()
}

/// A subagent's own rules (its agent's restrictions): what is left of its
/// rules once the thread's policy is taken off. That policy was written by
/// Koko under whichever mode was current then, or copied by OpenCode when
/// the session was made, so the mode that wrote it is read from the rules
/// themselves instead of assumed:
/// 1. a whole ruleset of some mode comes first (Koko wrote it);
/// 2. else the part of one OpenCode copies (denies and `external_directory`);
/// 3. else the layout is unknown, and one of each rule Koko writes is taken
///    off, so a rule of the agent's that merely equals one of them (a `bash`
///    deny) is still kept.
///
/// Only the child's own `deny` rules are kept, whatever came before them.
fn child_own_rules(child: &[Value]) -> Vec<Value> {
    // Only a deny can restrict the thread's mode. An `allow` or `ask` of the
    // child's own would come last, where it wins: one OpenCode adds from an
    // agent's own defaults, or one left by a write that went wrong, must not
    // loosen what the thread shows.
    unlayered_child_rules(child).into_iter().filter(|rule| rule["action"] == "deny").collect()
}

fn unlayered_child_rules(child: &[Value]) -> Vec<Value> {
    let rulesets = all_rulesets();
    let longest =
        |lists: Vec<Vec<Value>>| lists.into_iter().filter(|list| !list.is_empty() && child.starts_with(list)).map(|list| list.len()).max();
    if let Some(len) = longest(rulesets.clone()) {
        return child[len..].to_vec();
    }
    let copies = rulesets.iter().map(|list| list.iter().filter(|rule| v1_inherits(rule)).cloned().collect()).collect();
    if let Some(len) = longest(copies) {
        return child[len..].to_vec();
    }
    let mut written: Vec<&Value> = Vec::new();
    for rule in rulesets.iter().flatten() {
        if !written.contains(&rule) {
            written.push(rule);
        }
    }
    let mut own = child.to_vec();
    for rule in written {
        if let Some(index) = own.iter().position(|candidate| candidate == rule) {
            own.remove(index);
        }
    }
    own
}

/// The rules a subagent session ends up with after Koko writes the parent's
/// policy into it: the parent's rules first, then whatever the child set for
/// itself. Last match wins, so rules Koko wrote under an older mode must not
/// survive as the child's own: [`child_own_rules`] takes them off.
fn merge_child_rules(parent: &[Value], child: &[Value]) -> Vec<Value> {
    parent.iter().cloned().chain(child_own_rules(child)).collect()
}

/// Server start-up failed because another OpenCode holds the shared database.
pub(super) fn is_database_locked(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("sqlite_busy") || lower.contains("database is locked")
}

/// Start-up tries after the first one, when OpenCode cannot get its database.
const START_RETRIES: usize = 3;
const START_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

/// A failed server start, with whether the shared database was locked.
pub(super) struct StartFailure {
    pub(super) error: DriverError,
    pub(super) database_locked: bool,
}

impl StartFailure {
    pub(super) fn plain(error: DriverError) -> Self {
        Self { error, database_locked: false }
    }
}

impl From<DriverError> for StartFailure {
    fn from(error: DriverError) -> Self {
        Self::plain(error)
    }
}

/// Run `attempt` again after a database lock (OpenCode instances share one
/// database, and a migration or checkpoint in another holds it briefly).
/// Every other failure is final.
pub(super) async fn retry_locked_start<T, F, Fut>(mut attempt: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::result::Result<T, StartFailure>>,
{
    let mut retries = 0;
    loop {
        match attempt().await {
            Ok(value) => return Ok(value),
            Err(failure) if failure.database_locked && retries < START_RETRIES => {
                retries += 1;
                tracing::debug!(retries, "opencode serve could not open its database; starting again");
                tokio::time::sleep(START_RETRY_DELAY).await;
            }
            Err(failure) => return Err(failure.error),
        }
    }
}

/// Epoch milliseconds now, for turning OpenCode's absolute retry time into a wait.
pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.as_millis() as u64)
}

/// A retry wait OpenCode reported, in the words a person reads. Both APIs
/// report the upcoming attempt and the absolute epoch-millisecond time of
/// the next try (`next` on 1.x, `at` on 2.x); the wait and attempt lead so
/// the clipped reason never pushes them off the line, and the same fields
/// ride in the notice data for the live countdown. A report missing the
/// attempt or the time keeps the plain notice as it was. A time already
/// past is due now, never a negative wait.
pub(super) fn retry_notice(attempt: Option<u64>, next_ms: Option<u64>, reason: &str, now_ms: u64) -> (String, Value) {
    let (Some(attempt), Some(next_ms)) = (attempt.filter(|attempt| *attempt > 0), next_ms) else {
        let reason = if reason.trim().is_empty() { "retrying" } else { reason };
        return (reason.to_string(), crate::retry_notice_data(reason));
    };
    let delay_ms = next_ms.saturating_sub(now_ms);
    let wait = match delay_ms {
        0 => "now".to_string(),
        ms if ms < 1_000 => "in under a second".to_string(),
        ms if ms < 60_000 => format!("in {} s", ms.div_ceil(1_000)),
        ms => format!("in {} min", ms.div_ceil(60_000)),
    };
    let reason_line = reason_line(reason);
    let mut data = crate::retry_notice_data(reason);
    data["retry"] = json!({ "attempt": attempt, "retry_delay_ms": delay_ms });
    let text = if reason_line.is_empty() {
        format!("Retrying {wait} (attempt {attempt}).")
    } else {
        format!("Retrying {wait} (attempt {attempt}): {reason_line}")
    };
    (text, data)
}

/// The provider error as one clipped line, empty when there is none.
fn reason_line(reason: &str) -> String {
    reason.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("").chars().take(120).collect()
}

/// A subagent waiting on a retry, for detail surfaces that do not tick:
/// the attempt and the reason only, never a wait that would go stale.
/// The transcript notice keeps the live countdown.
pub(super) fn retry_detail(attempt: Option<u64>, reason: &str) -> String {
    let reason_line = reason_line(reason);
    match (attempt.filter(|attempt| *attempt > 0), reason_line.is_empty()) {
        (Some(attempt), false) => format!("Retrying (attempt {attempt}): {reason_line}"),
        (Some(attempt), true) => format!("Retrying (attempt {attempt})"),
        (None, false) => reason_line,
        (None, true) => "retrying".into(),
    }
}

/// Why a compaction ran, in the trigger words clients read. OpenCode names
/// its own (`auto`, `overflow`) and the asked-for one (`manual`); anything
/// else is unknown and stays unsaid.
pub(super) fn compaction_trigger(reason: Option<&str>) -> Option<&'static str> {
    match reason {
        Some("auto" | "automatic" | "overflow" | "threshold") => Some("auto"),
        Some("manual") => Some("manual"),
        _ => None,
    }
}

/// The notice a finished compaction leaves: automatic reads differently
/// from asked-for, and an unknown reason keeps the plain notice.
pub(super) fn compacted_notice(trigger: Option<&str>) -> (String, Option<Value>) {
    match trigger {
        Some("auto") => ("Context compacted automatically".into(), Some(json!({ "trigger": "auto" }))),
        Some("manual") => ("context compacted".into(), Some(json!({ "trigger": "manual" }))),
        _ => ("context compacted".into(), None),
    }
}

/// The tail of a server's stderr, kept so a failed start can say why.
pub(super) struct StderrTail {
    text: Arc<std::sync::Mutex<String>>,
    reader: tokio::task::JoinHandle<()>,
}

const STDERR_TAIL_BYTES: usize = 16 * 1024;

impl StderrTail {
    pub(super) fn capture(stderr: tokio::process::ChildStderr) -> Self {
        let text = Arc::new(std::sync::Mutex::new(String::new()));
        let kept = text.clone();
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "provider.stderr", "{line}");
                let mut kept = kept.lock().unwrap();
                kept.push_str(&line);
                kept.push('\n');
                if kept.len() > STDERR_TAIL_BYTES {
                    let mut cut = kept.len() - STDERR_TAIL_BYTES;
                    while !kept.is_char_boundary(cut) {
                        cut += 1;
                    }
                    kept.drain(..cut);
                }
            }
        });
        Self { text, reader }
    }

    /// What the server wrote, once its pipe closed (or after a short wait for it).
    pub(super) async fn finish(self) -> String {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), self.reader).await;
        self.text.lock().unwrap().clone()
    }
}

fn opencode_config_content(base: Option<&String>, bridge: &NativeToolBridge) -> Result<String> {
    let mut config = mcp_config(base, bridge)?;
    let config_object = config.as_object_mut().expect("mcp_config returns an object");
    if bridge.restrictions.require_enforcement {
        let tools = config_object.entry("tools").or_insert_with(|| json!({}));
        let Some(tool_permissions) = tools.as_object_mut() else {
            return Err(DriverError::Unsupported("OpenCode inline config has a non-object tools section".into()));
        };
        // OpenCode registers remote MCP tools with the server name as a prefix.
        // The gateway's tools/list response applies the exact bridge allow/deny
        // set, so this wildcard only admits that already-filtered server.
        // Discard inherited per-tool exceptions: only this policy may widen the catalog.
        tool_permissions.clear();
        tool_permissions.insert("*".into(), json!(false));
        for server in bridge.restrictions.allowed_mcp_servers.keys() {
            tool_permissions.insert(format!("{server}_*"), json!(true));
        }
        tool_permissions.insert(format!("{}_*", bridge.server_name), json!(true));
        if bridge.restrictions.allow_read_only_builtins {
            for tool in OPENCODE_READ_ONLY_TOOLS {
                tool_permissions.insert((*tool).into(), json!(true));
            }
        }
    }
    serde_json::to_string(&config).map_err(|error| DriverError::Other(error.into()))
}

/// Context windows OpenCode reported, by `provider/model`. A later launch turns
/// Koko's token threshold into OpenCode's `compaction.buffer` with them.
static KNOWN_WINDOWS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, u64>>> = std::sync::LazyLock::new(Default::default);

pub(super) fn remember_windows(windows: &HashMap<String, u64>) {
    if let Ok(mut known) = KNOWN_WINDOWS.lock() {
        known.extend(windows.iter().map(|(model, window)| (model.clone(), *window)));
    }
}

/// OpenCode's default recent-history amount kept verbatim beside a summary
/// (`compaction.keep.tokens`; the legacy name is `preserve_recent_tokens`).
const DEFAULT_KEEP_RECENT_TOKENS: u64 = 15_000;
/// OpenCode's default buffer below the window when none is set: 15% of the
/// window, at least 16K.
fn default_buffer(window: u64) -> u64 {
    (window * 15 / 100).max(16_000)
}

/// OpenCode compacts once the context passes the model's window less
/// `compaction.buffer`, so a threshold needs the window. A model this daemon
/// has not seen yet keeps OpenCode's default until the next launch.
///
/// On a small window the default keep-recent amount can reach past that
/// trigger line, leaving no room for a summary plus usable output. Then the
/// keep amount scales to half the trigger line (`scaled_keep_recent`), so
/// compaction runs between a tool result and the next request and the latest
/// tool result stays in the retained tail. Large windows set nothing new.
pub(super) fn compaction_config(model: Option<&str>, tokens: Option<u64>) -> Option<Value> {
    let model = model?;
    let window = KNOWN_WINDOWS.lock().ok()?.get(model).copied().filter(|window| *window > 0)?;
    let mut config = serde_json::Map::new();
    let trigger = match tokens {
        Some(tokens) if tokens < window => {
            config.insert("auto".into(), json!(true));
            config.insert("buffer".into(), json!(window - tokens));
            tokens
        }
        _ => {
            // The default buffer can eat most of a small window, leaving a
            // trigger line too low to summarize against. Cap it at half the
            // window so compaction runs with output room after it.
            let buffer = default_buffer(window).min(window / 2);
            if buffer < default_buffer(window) {
                config.insert("auto".into(), json!(true));
                config.insert("buffer".into(), json!(buffer));
            }
            window - buffer
        }
    };
    if let Some(keep) = crate::scaled_keep_recent(trigger, DEFAULT_KEEP_RECENT_TOKENS) {
        config.insert("auto".into(), json!(true));
        config.insert("keep".into(), json!({ "tokens": keep }));
        config.insert("preserve_recent_tokens".into(), json!(keep));
        tracing::info!(model, window, trigger, keep, "small window: scaling OpenCode keep-recent so compaction leaves output room");
    }
    (!config.is_empty()).then_some(Value::Object(config))
}

/// Whether the user's own inline config already sets the keep-recent amount
/// (either name) or the buffer the trigger line is derived from. An explicit
/// value is respected: Koko's scaled keep is dropped, never silently merged
/// over it.
fn explicit_compaction_knobs(raw: Option<&String>) -> bool {
    let Some(raw) = raw else { return false };
    let Ok(value) = serde_json::from_str::<Value>(raw) else { return false };
    let Some(section) = value.get("compaction").and_then(Value::as_object) else { return false };
    ["keep", "preserve_recent_tokens", "buffer", "reserved"].iter().any(|key| section.contains_key(*key))
}

/// The inline config with `compaction` merged in, over the user's own inline
/// config when Koko adds nothing else.
pub(super) fn with_compaction(native: Option<String>, base: Option<&String>, compaction: Option<Value>) -> Result<Option<String>> {
    let Some(mut compaction) = compaction else { return Ok(native) };
    if (explicit_compaction_knobs(base) || explicit_compaction_knobs(native.as_ref()))
        && let Some(object) = compaction.as_object_mut()
    {
        // A scaled keep travels with its capped buffer; both give way to
        // an explicit user value. A threshold buffer (no keep beside it)
        // is Koko's own setting and stays.
        if object.remove("keep").is_some() {
            object.remove("buffer");
        }
        object.remove("preserve_recent_tokens");
        // Nothing left but forcing auto-compaction on: leave the user's
        // own config exactly as it was.
        if object.len() == 1 && object.contains_key("auto") {
            return Ok(native);
        }
    }
    let mut config = match native.as_ref().or(base) {
        Some(raw) => serde_json::from_str::<Value>(raw)
            .map_err(|error| DriverError::Unsupported(format!("OPENCODE_CONFIG_CONTENT is not valid JSON: {error}")))?,
        None => json!({}),
    };
    let Some(object) = config.as_object_mut() else {
        return Err(DriverError::Unsupported("OpenCode inline config must be a JSON object".into()));
    };
    let section = object.entry("compaction").or_insert_with(|| json!({}));
    let Some(section) = section.as_object_mut() else {
        return Err(DriverError::Unsupported("OpenCode inline config has a non-object compaction section".into()));
    };
    section.extend(compaction.as_object().into_iter().flatten().map(|(key, value)| (key.clone(), value.clone())));
    serde_json::to_string(&config).map(Some).map_err(|error| DriverError::Other(error.into()))
}

/// OpenCode 2.3.1+ writes its compaction summary in the background unless told
/// not to. With "Compact in the background" off, Koko tells it not to; with it
/// on, OpenCode's own config (an explicit `background: false` or `auto: false`
/// included) is left alone. An inline config Koko can't read, such as one with an
/// unquoted `{env:…}` substitution, is passed on unchanged.
pub(super) fn with_background(native: Option<String>, base: Option<&String>, background: bool) -> Option<String> {
    if background {
        return native;
    }
    let mut config = match native.as_ref().or(base) {
        Some(raw) => match serde_json::from_str::<Value>(raw) {
            Ok(config) => config,
            Err(_) => return native,
        },
        None => json!({}),
    };
    let Some(object) = config.as_object_mut() else { return native };
    let section = object.entry("compaction").or_insert_with(|| json!({}));
    let Some(section) = section.as_object_mut() else { return native };
    section.insert("background".into(), json!(false));
    serde_json::to_string(&config).ok().or(native)
}

/// The inline config with the Koko MCP server added. Both APIs read this
/// v1 `mcp` shape.
fn mcp_config(base: Option<&String>, bridge: &NativeToolBridge) -> Result<Value> {
    bridge.validate()?;
    let endpoint =
        bridge.endpoint.as_deref().ok_or_else(|| DriverError::Unsupported("OpenCode Koko tools require a daemon MCP endpoint".into()))?;
    let authorization = bridge
        .authorization
        .as_deref()
        .ok_or_else(|| DriverError::Unsupported("OpenCode Koko tools require a scoped MCP authorization capability".into()))?;
    let mut config = match base {
        Some(raw) => serde_json::from_str::<Value>(raw)
            .map_err(|error| DriverError::Unsupported(format!("OPENCODE_CONFIG_CONTENT is not valid JSON: {error}")))?,
        None => json!({}),
    };
    let Some(config_object) = config.as_object_mut() else {
        return Err(DriverError::Unsupported("OpenCode inline config must be a JSON object".into()));
    };
    let mcp = config_object.entry("mcp").or_insert_with(|| json!({}));
    let Some(mcp_servers) = mcp.as_object_mut() else {
        return Err(DriverError::Unsupported("OpenCode inline config has a non-object mcp section".into()));
    };
    mcp_servers.insert(
        bridge.server_name.clone(),
        json!({
            "type": "remote",
            "url": endpoint,
            "enabled": true,
            "oauth": false,
            // Koko owns person-facing waits; both config APIs map this to tool execution.
            "timeout": 21_600_000,
            "headers": { "Authorization": format!("Bearer {authorization}") },
        }),
    );
    Ok(config)
}

/// Built-in tools a project Coordinator keeps: reading, searching and web lookups,
/// plus asking the user a question and running a skill. None of them edits a file.
const OPENCODE_READ_ONLY_TOOLS: &[&str] = &["read", "grep", "glob", "list", "webfetch", "question", "skill"];

/// Permissions a mode asks for or allows one by one.
const RESTRICTED_PERMISSIONS: [&str; 6] = ["bash", "edit", "webfetch", "websearch", "external_directory", "doom_loop"];

/// Per-session permission ruleset for a koko mode. Last matching rule wins.
///
/// A subagent session copies only the parent's `deny` and `external_directory`
/// rules when it starts, before Koko can write the whole policy into it. So
/// the modes that ask start with denies: later rules override them in the
/// parent, but they are all a new subagent has until it is updated, and a
/// subagent that is never updated can do nothing without a person's say.
pub(crate) fn ruleset(mode: PermissionMode) -> Value {
    let rule = |permission: &str, action: &str| json!({ "permission": permission, "pattern": "*", "action": action });
    let denies = || std::iter::once(rule("*", "deny")).chain(RESTRICTED_PERMISSIONS.iter().map(|permission| rule(permission, "deny")));
    let rules: Vec<Value> = match mode {
        PermissionMode::Supervised => denies()
            .chain([
                rule("*", "ask"),
                rule("read", "allow"),
                rule("glob", "allow"),
                rule("grep", "allow"),
                rule("list", "allow"),
                rule("todowrite", "allow"),
                rule("question", "allow"),
                rule("skill", "allow"),
                rule("task", "allow"),
                rule("lsp", "allow"),
            ])
            .collect(),
        PermissionMode::AcceptEdits => denies()
            .chain([
                rule("*", "allow"),
                rule("bash", "ask"),
                rule("webfetch", "ask"),
                rule("websearch", "ask"),
                rule("external_directory", "ask"),
                rule("doom_loop", "ask"),
            ])
            .collect(),
        PermissionMode::Auto => denies().chain([rule("*", "allow"), rule("external_directory", "ask"), rule("doom_loop", "ask")]).collect(),
        // `external_directory` is one of the two rules a subagent copies.
        PermissionMode::FullAccess => vec![rule("*", "allow"), rule("external_directory", "allow")],
    };
    Value::Array(rules)
}

/// What OpenCode 1 copies from a parent session into a subagent session.
fn v1_inherits(rule: &Value) -> bool {
    rule["permission"] == "external_directory" || rule["action"] == "deny"
}

/// How the mode is named to people.
pub(super) fn mode_label(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Supervised => "Supervised",
        PermissionMode::AcceptEdits => "Accept edits",
        PermissionMode::Auto => "Auto",
        PermissionMode::FullAccess => "Full access",
    }
}

/// The notice for a subagent whose rules could not be written: `stopped` says
/// whether it was stopped, which is what keeps it from running under another mode.
pub(super) fn unruled_child_notice(mode: PermissionMode, stopped: bool) -> DriverEvent {
    let label = mode_label(mode);
    let (level, text) = if stopped {
        (NoticeLevel::Warning, format!("Stopped a subagent that couldn't switch to {label}. Ask the agent to run it again."))
    } else {
        (NoticeLevel::Error, format!("A subagent couldn't switch to {label} and is still running. Stop it from its task row."))
    };
    DriverEvent::Notice { level, text, data: None }
}

/// How many times a write of a subagent's rules is repeated when the mode
/// changes underneath it.
pub(super) const RULE_WRITE_TRIES: usize = 3;

/// Most subagent sessions read below one thread when listing them.
pub(super) const MAX_LISTED_CHILDREN: usize = 256;

struct PartInfo {
    kind: String,
    message_id: String,
    started: bool,
}

#[derive(Default)]
struct ChildRuntime {
    task_id: String,
    /// The tool call that started (or last resumed) this child.
    call_id: Option<String>,
    /// The rules the child holds once Koko wrote this thread's policy into it.
    /// `None` until written, or when the last write failed.
    rules: Option<Vec<Value>>,
    seen_tool_parts: HashSet<String>,
    stats: RuntimeTaskStats,
    stop_requested: bool,
    terminal: bool,
    /// Message id -> role, so only the subagent's own (assistant) output is
    /// forwarded; its first message is the prompt it was launched with.
    message_roles: HashMap<String, String>,
    parts: HashMap<String, ChildPart>,
    /// Parts that arrived before their message's role, replayed once it is known.
    held_parts: Vec<Value>,
}

#[derive(Default)]
struct ChildPart {
    kind: String,
    message_id: String,
    started: bool,
    finished: bool,
}

/// How many parts may wait for their message's role.
const CHILD_HELD_PARTS: usize = 64;

fn opencode_child_status(status: &str, backgrounded: bool) -> RuntimeTaskStatus {
    match status {
        "error" | "failed" => RuntimeTaskStatus::Failed,
        "cancelled" | "canceled" | "aborted" | "stopped" => RuntimeTaskStatus::Stopped,
        // A background task's parent tool returns immediately. The child
        // session's own idle/error event is the authoritative terminal edge.
        "completed" if !backgrounded => RuntimeTaskStatus::Completed,
        "pending" => RuntimeTaskStatus::Pending,
        _ => RuntimeTaskStatus::Running,
    }
}

fn opencode_model(metadata: &Value) -> Option<String> {
    let model = metadata.get("model")?;
    let provider = model.get("providerID").and_then(Value::as_str)?;
    let id = model.get("modelID").and_then(Value::as_str)?;
    Some(format!("{provider}/{id}"))
}

/// OpenCode's native `task` tool publishes the child session id in part
/// metadata. The SSE stream then carries that child's status and tool events.
fn opencode_child_task(part: &Value, parent_id: Option<String>) -> Option<(String, DriverRuntimeTask)> {
    if part.get("type").and_then(Value::as_str) != Some("tool") || part.get("tool").and_then(Value::as_str) != Some("task") {
        return None;
    }
    let state = part.get("state")?;
    let metadata = state.get("metadata")?;
    let child_id = metadata.get("sessionId").and_then(Value::as_str)?.to_string();
    let input = state.get("input").unwrap_or(&Value::Null);
    let backgrounded =
        metadata.get("background").and_then(Value::as_bool) == Some(true) || input.get("background").and_then(Value::as_bool) == Some(true);
    let raw_status = state.get("status").and_then(Value::as_str).unwrap_or("running");
    let title = state
        .get("title")
        .or_else(|| input.get("description"))
        .or_else(|| input.get("prompt"))
        .and_then(Value::as_str)
        .map(|value| value.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or(value).chars().take(120).collect())
        .filter(|value: &String| !value.is_empty())
        .unwrap_or_else(|| "Subagent".into());
    let provider_type =
        input.get("subagent_type").and_then(Value::as_str).map(|value| format!("task:{value}")).or_else(|| Some("task".into()));
    let status = opencode_child_status(raw_status, backgrounded);
    let task = DriverRuntimeTask {
        id: format!("opencode:{child_id}"),
        kind: RuntimeTaskKind::Agent,
        status,
        title,
        detail: None,
        provider_type,
        parent_id,
        tool_call_id: part.get("callID").and_then(Value::as_str).map(str::to_string),
        provider_thread_id: Some(child_id.clone()),
        model: opencode_model(metadata),
        effort: None,
        backgrounded,
        last_tool_name: None,
        usage: None,
        stats: RuntimeTaskStats::default(),
        capabilities: RuntimeTaskCapabilities { stop: status.is_active(), background: false },
    };
    Some((child_id, task))
}

fn opencode_child_session(info: &Value, parent_id: Option<String>) -> Option<(String, DriverRuntimeTask)> {
    let child_id = info.get("id").and_then(Value::as_str)?.to_string();
    let provider_type = info.get("agent").and_then(Value::as_str).map(|value| format!("task:{value}"));
    let title = info
        .get("title")
        .and_then(Value::as_str)
        .map(|value| value.rsplit_once(" (@").map_or(value, |(description, _)| description).trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Subagent".into());
    Some((
        child_id.clone(),
        DriverRuntimeTask {
            id: format!("opencode:{child_id}"),
            kind: RuntimeTaskKind::Agent,
            status: RuntimeTaskStatus::Running,
            title,
            detail: None,
            provider_type,
            parent_id,
            tool_call_id: None,
            provider_thread_id: Some(child_id),
            model: None,
            effort: None,
            backgrounded: false,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities { stop: true, background: false },
        },
    ))
}

struct State {
    compact_operation: Option<String>,
    /// A compaction Koko asked for has not been reported finished yet, so
    /// the next `session.compacted` is the asked-for one, not automatic.
    manual_compaction: bool,
    context_windows: HashMap<String, u64>,
    commands: Vec<koko_protocol::ProviderCommand>,
    session_id: Option<String>,
    model: Option<String>,
    /// Stable role supplied on each coordinator prompt. OpenCode uses the
    /// latest user message's system field, not earlier message metadata.
    coordinator_instructions: Option<String>,
    mode: PermissionMode,
    parts: HashMap<String, PartInfo>,
    message_roles: HashMap<String, String>,
    pending_images: HashMap<String, Value>,
    turn_usage: Usage,
    turn_cost: Option<f64>,
    turn_started: Option<std::time::Instant>,
    active: bool,
    /// permission id -> session id
    pending: HashMap<String, String>,
    /// Client-chosen OpenCode message id of the current turn's user message.
    current_message_id: Option<String>,
    /// A context overflow OpenCode reported during this turn. It compacts and
    /// carries on; the turn fails only if it goes idle without compacting.
    context_overflow: Option<String>,
    /// Provider child session id -> runtime bookkeeping. Child output stays out
    /// of the parent transcript; only compact lifecycle/progress is projected.
    children: HashMap<String, ChildRuntime>,
    /// One lock per subagent session, held from reading the mode to the end
    /// of the write, so writes to one session land in the order they read the
    /// mode and the last to land is the current one.
    rule_locks: HashMap<String, Arc<Mutex<()>>>,
}

struct OpencodeSession {
    http: reqwest::Client,
    base: String,
    dir: String,
    child: Mutex<Child>,
    events: mpsc::Sender<DriverEvent>,
    state: Mutex<State>,
}

struct Handle(
    Arc<OpencodeSession>,
    #[allow(dead_code)] std::sync::Mutex<Option<crate::process_tree::ProcessTree>>,
    #[allow(dead_code)] Option<crate::process_tree::SessionTask>,
);

impl OpencodeSession {
    async fn discover_metadata(&self) {
        let read = |path: &'static str| async move {
            let response = self
                .http
                .get(format!("{}{path}", self.base))
                .query(&[("directory", &self.dir)])
                .timeout(std::time::Duration::from_secs(3))
                .send()
                .await
                .ok()?;
            if !response.status().is_success() {
                return None;
            }
            response.json::<Value>().await.ok()
        };
        let (commands, providers) = tokio::join!(read("/command"), read("/provider"));
        if let Some(value) = commands {
            let commands = crate::provider_commands(&value);
            self.state.lock().await.commands = commands.clone();
            self.emit(DriverEvent::CommandsUpdated(commands)).await;
        }
        if let Some(value) = providers {
            let mut windows = HashMap::new();
            for provider in value["all"].as_array().into_iter().flatten() {
                if let (Some(id), Some(models)) = (provider["id"].as_str(), provider["models"].as_object()) {
                    for (model, value) in models {
                        if let Some(window) = value.get("limit").and_then(model_window) {
                            windows.insert(format!("{id}/{model}"), window);
                        }
                    }
                }
            }
            remember_windows(&windows);
            self.state.lock().await.context_windows = windows;
        }
    }

    async fn emit(&self, ev: DriverEvent) {
        let _ = self.events.send(ev).await;
    }

    /// A subagent session showed up (or showed up again). Its rules are written
    /// before it is announced, so what it does next follows this thread's mode.
    /// One that cannot be given them is stopped, once it is announced.
    async fn observe_child(&self, child_id: String, task: DriverRuntimeTask, rules: Option<Vec<Value>>) {
        let task_id = task.id.clone();
        {
            let mut state = self.state.lock().await;
            let child = state.children.entry(child_id.clone()).or_default();
            // A new tool call for a finished child resumes it: its earlier end
            // must not swallow the new run's, and its rules may be stale.
            let resumed = child.terminal && matches!((&child.call_id, &task.tool_call_id), (Some(old), Some(new)) if old != new);
            if resumed {
                child.terminal = false;
                child.stop_requested = false;
                child.rules = None;
            }
            if task.tool_call_id.is_some() {
                child.call_id = task.tool_call_id.clone();
            }
            child.task_id = task_id;
        }
        let failed = self.install_child_rules(&child_id, rules).await;
        self.emit(DriverEvent::RuntimeTaskStarted(task)).await;
        if let Some(error) = failed {
            self.child_rules_failed(&child_id, &error).await;
        }
    }

    /// Write this thread's rules into a subagent session. OpenCode 1 gives it
    /// only the parent's denies, so without this it would run on its agent's
    /// defaults and never ask. `known` is the rules the session already holds,
    /// when the event that announced it carried them. The error is the write's
    /// failure, for [`Self::child_rules_failed`].
    async fn install_child_rules(&self, child_id: &str, known: Option<Vec<Value>>) -> Option<DriverError> {
        if self.state.lock().await.children.get(child_id).is_none_or(|child| child.rules.is_some()) {
            return None;
        }
        self.refresh_child_rules(child_id, known).await.err()
    }

    /// The lock that orders writes to one subagent session.
    async fn child_write_lock(&self, child_id: &str) -> Arc<Mutex<()>> {
        self.state.lock().await.rule_locks.entry(child_id.to_string()).or_default().clone()
    }

    /// Replace a subagent's rules with this thread's current policy plus its
    /// own. `held` is the rules it has, read from the server when `None`. The
    /// mode can change while the write is on its way, so a write that lost that
    /// race is done again; one that cannot settle on the current mode is an
    /// error, never a success that leaves an older mode in place.
    async fn refresh_child_rules(&self, child_id: &str, held: Option<Vec<Value>>) -> Result<()> {
        let lock = self.child_write_lock(child_id).await;
        let _writing = lock.lock().await;
        let mut held = held;
        for _ in 0..RULE_WRITE_TRIES {
            let mode = self.state.lock().await.mode;
            let parent = rule_list(&ruleset(mode));
            let current = match held.take() {
                Some(rules) => rules,
                None => {
                    let info =
                        self.send(reqwest::Method::GET, &format!("/session/{child_id}"), Value::Null, Some(CHILD_RULES_TIMEOUT)).await?;
                    rule_list(&info["permission"])
                }
            };
            let rules = merge_child_rules(&parent, &current);
            self.write_rules(child_id, &rules).await?;
            let mut state = self.state.lock().await;
            if let Some(child) = state.children.get_mut(child_id) {
                child.rules = Some(rules.clone());
            }
            if state.mode == mode {
                return Ok(());
            }
            held = Some(rules);
        }
        if let Some(child) = self.state.lock().await.children.get_mut(child_id) {
            child.rules = None;
        }
        Err(DriverError::Protocol(format!("the approval mode kept changing while the rules of {child_id} were written")))
    }

    /// Replace a session's permission rules.
    async fn write_rules(&self, session_id: &str, rules: &[Value]) -> Result<()> {
        self.send(reqwest::Method::PATCH, &format!("/session/{session_id}"), json!({ "permission": rules }), Some(CHILD_RULES_TIMEOUT))
            .await
            .map(|_| ())
    }

    /// Every subagent session below `root`, nested ones too, as OpenCode lists
    /// them. After a daemon restart this is the only record of them.
    async fn list_children(&self, root: &str) -> Result<Vec<String>> {
        let mut found: Vec<String> = Vec::new();
        let mut queue = vec![root.to_string()];
        while let Some(parent) = queue.pop() {
            let list =
                self.send(reqwest::Method::GET, &format!("/session/{parent}/children"), Value::Null, Some(CHILD_RULES_TIMEOUT)).await?;
            for id in list.as_array().into_iter().flatten().filter_map(|info| info["id"].as_str()) {
                if id != root && !found.iter().any(|known| known == id) && found.len() < MAX_LISTED_CHILDREN {
                    found.push(id.to_string());
                    queue.push(id.to_string());
                }
            }
        }
        if found.len() >= MAX_LISTED_CHILDREN {
            tracing::warn!(
                root,
                limit = MAX_LISTED_CHILDREN,
                "an OpenCode thread lists more subagents than are rewritten at once; the rest are written when they resume"
            );
        }
        Ok(found)
    }

    /// A subagent's rules could not be written, so it may hold the rules of an
    /// older, looser mode. One that is running is stopped: letting it carry on
    /// is the one outcome that contradicts the mode the thread shows. A finished
    /// one has no rules marked, so they are written again before it resumes, and
    /// stopped then if that fails too.
    async fn child_rules_failed(&self, child_id: &str, error: &DriverError) {
        tracing::warn!(%error, child_id, "could not write approval rules into an OpenCode subagent");
        let (running, mode) = {
            let mut state = self.state.lock().await;
            let mode = state.mode;
            let running = state.children.get_mut(child_id).is_some_and(|child| {
                child.rules = None;
                !child.terminal
            });
            (running, mode)
        };
        if running {
            let stopped = self.stop_child(child_id).await.is_ok();
            self.emit(unruled_child_notice(mode, stopped)).await;
        }
    }

    /// Write the thread's current rules into every subagent session, finished
    /// ones too: a finished subagent can be resumed, and what it holds then
    /// must not be the rules of an earlier mode. `listed` is what the server
    /// knows of them, which after a restart is more than this driver does. A
    /// running subagent that cannot be updated is stopped; a finished one is
    /// marked to be written again before it resumes.
    async fn rewrite_child_rules(&self, listed: Vec<String>) {
        let known: Vec<(String, bool, Option<Vec<Value>>)> =
            self.state.lock().await.children.iter().map(|(id, child)| (id.clone(), child.terminal, child.rules.clone())).collect();
        for (id, terminal, held) in &known {
            if let Err(error) = self.refresh_child_rules(id, held.clone()).await {
                if *terminal {
                    if let Some(child) = self.state.lock().await.children.get_mut(id) {
                        child.rules = None;
                    }
                } else {
                    self.child_rules_failed(id, &error).await;
                }
            }
        }
        // Sessions this driver never saw, finished by definition: when they
        // resume they are announced and written like any other.
        for id in listed.into_iter().filter(|id| !known.iter().any(|(known, ..)| known == id)) {
            if let Err(error) = self.refresh_child_rules(&id, None).await {
                tracing::warn!(%error, child_id = %id, "could not write approval rules into a finished OpenCode subagent");
            }
        }
    }

    async fn update_child(
        &self,
        child_id: &str,
        status: Option<RuntimeTaskStatus>,
        detail: Option<String>,
        last_tool_name: Option<String>,
        stats: Option<RuntimeTaskStats>,
        terminal: bool,
    ) {
        let task_id = {
            let mut state = self.state.lock().await;
            let Some(child) = state.children.get_mut(child_id) else { return };
            if child.terminal {
                return;
            }
            child.terminal = terminal;
            child.task_id.clone()
        };
        let update = DriverRuntimeTaskUpdate {
            id: task_id,
            status,
            detail,
            backgrounded: None,
            last_tool_name,
            usage: None,
            stats,
            capabilities: terminal.then(RuntimeTaskCapabilities::default),
        };
        self.emit(if terminal { DriverEvent::RuntimeTaskCompleted(update) } else { DriverEvent::RuntimeTaskUpdated(update) }).await;
    }

    async fn stop_child(&self, session_id: &str) -> Result<()> {
        {
            let mut state = self.state.lock().await;
            let child = state
                .children
                .get_mut(session_id)
                .ok_or_else(|| DriverError::Unsupported("OpenCode child session is no longer active".into()))?;
            if child.terminal {
                return Err(DriverError::Unsupported("OpenCode child session is no longer active".into()));
            }
            child.stop_requested = true;
        }
        if let Err(error) = self.post(&format!("/session/{session_id}/abort"), json!({})).await {
            if let Some(child) = self.state.lock().await.children.get_mut(session_id) {
                child.stop_requested = false;
            }
            return Err(error);
        }
        self.update_child(session_id, Some(RuntimeTaskStatus::Stopped), Some("Stopped by user".into()), None, None, true).await;
        Ok(())
    }

    async fn event_loop(self: Arc<Self>, first: Option<reqwest::Response>) {
        self.event_loop_with(first, SILENT_STREAM_TIMEOUT).await
    }

    /// Read events until the server exits. A stream that closes, breaks or goes
    /// silent is subscribed again, and the turn it may have lost the end of is
    /// settled from the stored messages.
    async fn event_loop_with(self: Arc<Self>, mut first: Option<reqwest::Response>, silence: std::time::Duration) {
        let mut backoff = 200u64;
        let mut reconnect = false;
        let mut notice = DisconnectNotice::default();
        loop {
            let mut detail = None;
            let response = match first.take() {
                Some(response) => Some(response),
                None => match tokio::time::timeout(
                    SUBSCRIBE_TIMEOUT,
                    self.http.get(format!("{}/event", self.base)).query(&[("directory", &self.dir)]).send(),
                )
                .await
                {
                    Ok(Ok(response)) => Some(response),
                    Ok(Err(error)) => {
                        detail = Some(error.to_string());
                        None
                    }
                    Err(_) => {
                        detail = Some("event endpoint did not answer".into());
                        None
                    }
                },
            };
            match response {
                Some(response) if response.status().is_success() => {
                    backoff = 200;
                    if reconnect {
                        self.resync_requests().await;
                        self.settle_after_reconnect().await;
                    }
                    reconnect = true;
                    let this = &*self;
                    let (end, delivered) =
                        read_frames(response.bytes_stream(), silence, |event| async move { this.handle_event(&event).await }).await;
                    if delivered > 0 {
                        notice.delivered();
                    }
                    detail = match end {
                        StreamEnd::Closed(detail) => detail,
                        StreamEnd::Silent => Some(format!("no events for {silence:?}")),
                    };
                }
                Some(response) => detail = Some(format!("event endpoint answered {}", response.status())),
                None => {}
            }
            // Stream dropped: is the server still alive?
            if let Ok(Some(status)) = self.child.lock().await.try_wait() {
                let code = status.code();
                self.emit(DriverEvent::Exited {
                    code,
                    error: code.filter(|c| *c != 0).map(|c| format!("opencode serve exited with code {c}")),
                })
                .await;
                return;
            }
            if let Some(event) = notice.disconnected(detail) {
                self.emit(event).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(backoff)).await;
            backoff = (backoff * 2).min(5000);
        }
    }

    /// The requests for approval and answers that are still open. After a
    /// reconnect, one asked while the stream was down was never seen, and one
    /// answered elsewhere was never withdrawn.
    async fn resync_requests(&self) {
        let get =
            |path: &'static str| async move { self.send(reqwest::Method::GET, path, Value::Null, Some(RECONCILE_CALL_TIMEOUT)).await.ok() };
        let before: Vec<(String, bool)> =
            self.state.lock().await.pending.iter().map(|(id, session)| (id.clone(), session == "__question")).collect();
        let (permissions, questions) = tokio::join!(get("/permission"), get("/question"));
        let ids = |list: &Option<Value>| -> Option<HashSet<String>> {
            Some(list.as_ref()?.as_array()?.iter().filter_map(|item| item["id"].as_str().map(str::to_owned)).collect())
        };
        for (kind, list, ty) in [(false, &permissions, "permission.asked"), (true, &questions, "question.asked")] {
            let Some(open) = ids(list) else { continue };
            for item in list.iter().filter_map(Value::as_array).flatten() {
                let known = match item["id"].as_str() {
                    Some(id) => self.state.lock().await.pending.contains_key(id),
                    None => true,
                };
                if !known {
                    self.handle_event(&event_of(ty, item.clone())).await;
                }
            }
            for (id, question) in &before {
                if *question == kind && !open.contains(id) && self.state.lock().await.pending.remove(id).is_some() {
                    self.emit(DriverEvent::PermissionWithdrawn { request_id: id.clone(), cause: None }).await;
                }
            }
        }
    }

    /// The stored messages from a turn's prompt on. The newest `limit` messages
    /// are read, and the page doubles until the prompt is in it: a long turn
    /// pushes its own prompt out of a short page.
    /// `None` when the prompt is not stored yet. Otherwise the messages after it
    /// and whether it was found: not found means the turn is longer than the
    /// most that is read.
    async fn turn_messages(&self, session_id: &str, message_id: &str) -> Option<(Vec<Value>, bool)> {
        let mut limit = SETTLE_PAGE;
        loop {
            let page = self
                .send(
                    reqwest::Method::GET,
                    &format!("/session/{session_id}/message?limit={limit}"),
                    Value::Null,
                    Some(RECONCILE_CALL_TIMEOUT),
                )
                .await
                .ok()?;
            let messages = page.as_array().map(Vec::as_slice).unwrap_or_default();
            if let Some(start) = messages.iter().position(|message| message.pointer("/info/id").and_then(Value::as_str) == Some(message_id))
            {
                return Some((messages[start + 1..].to_vec(), true));
            }
            // The whole history is in the page, and the prompt is not stored yet.
            if messages.len() < limit {
                return None;
            }
            // A turn that long, in a session that is idle, is over: there is no
            // reply text to read back, but the turn must still end.
            if limit >= SETTLE_PAGE_CAP {
                return Some((Vec::new(), false));
            }
            limit *= 2;
        }
    }

    /// The event stream was down, so the end of the running turn may have gone
    /// by. Read what OpenCode stored: if the session is idle and the turn's
    /// reply is there, finish the turn with the text and usage it was missing.
    async fn settle_after_reconnect(&self) {
        let (session_id, message_id) = {
            let state = self.state.lock().await;
            match (state.active, state.compact_operation.is_none(), &state.session_id, &state.current_message_id) {
                (true, true, Some(session), Some(message)) => (session.clone(), message.clone()),
                _ => return,
            }
        };
        let Ok(status) = self.send(reqwest::Method::GET, "/session/status", Value::Null, Some(RECONCILE_CALL_TIMEOUT)).await else {
            return;
        };
        if status.get(&session_id).is_some_and(|status| status["type"] != "idle") {
            return;
        }
        // The prompt may not have been stored yet; then there is nothing to settle.
        let Some((after, prompt_found)) = self.turn_messages(&session_id, &message_id).await else { return };
        let replies: Vec<&Value> = after.iter().filter(|message| message.pointer("/info/role") == Some(&json!("assistant"))).collect();
        if replies.is_empty() && prompt_found {
            return;
        }
        // The turn may have ended, or another begun, while the messages were read.
        if !self.is_current_turn(&message_id).await {
            return;
        }
        for reply in &replies {
            for part in
                reply["parts"].as_array().into_iter().flatten().filter(|part| matches!(part["type"].as_str(), Some("text" | "step-finish")))
            {
                self.handle_part(part).await;
            }
        }
        match replies.last().and_then(|reply| reply.pointer("/info/error")).filter(|error| !error.is_null()) {
            Some(error) => {
                if error.get("name").and_then(Value::as_str) == Some("ContextOverflowError") {
                    let message = error.pointer("/data/message").and_then(Value::as_str).unwrap_or("");
                    self.state.lock().await.context_overflow = Some(format!("ContextOverflowError: {message}"));
                    self.finish_turn_idle_of(Some(&message_id), false).await;
                } else {
                    self.handle_session_error_of(error, Some(&message_id)).await;
                }
            }
            // A reply that ended without an error is the answer to any overflow
            // OpenCode compacted: `session.compacted` may have been missed.
            None => self.finish_turn_idle_of(Some(&message_id), true).await,
        }
    }

    /// Whether `message_id` is the turn still running.
    async fn is_current_turn(&self, message_id: &str) -> bool {
        let state = self.state.lock().await;
        state.active && state.current_message_id.as_deref() == Some(message_id)
    }

    /// `session.idle`: the turn ended. A context overflow that was never
    /// followed by a compaction fails it.
    async fn finish_turn_idle(&self) {
        self.finish_turn_idle_of(None, false).await
    }

    /// End the turn. With `turn`, only if that is the turn still running;
    /// `forgive_overflow` drops an overflow that was already dealt with.
    async fn finish_turn_idle_of(&self, turn: Option<&str>, forgive_overflow: bool) {
        let (usage, cost, duration_ms, active, anchors, overflow) = {
            let mut st = self.state.lock().await;
            if turn.is_some_and(|turn| st.current_message_id.as_deref() != Some(turn)) {
                return;
            }
            if forgive_overflow {
                st.context_overflow = None;
            }
            let active = st.active;
            st.compact_operation = None;
            st.active = false;
            let d = st.turn_started.take().map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
            let anchors = crate::TurnAnchors { turn_id: st.current_message_id.take(), previous_end: None };
            (std::mem::take(&mut st.turn_usage), st.turn_cost.take(), d, active, anchors, st.context_overflow.take())
        };
        if !active {
            return;
        }
        match overflow {
            Some(text) => self.emit(DriverEvent::turn_failed(ProviderKind::Opencode, text)).await,
            None => {
                self.emit(DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage,
                    cost_usd: cost,
                    duration_ms,
                    anchors,
                    partial: false,
                })
                .await
            }
        }
    }

    /// `session.error`.
    async fn handle_session_error(&self, err: &Value) {
        self.handle_session_error_of(err, None).await
    }

    /// `session.error`, for the turn `turn` only when given.
    async fn handle_session_error_of(&self, err: &Value, turn: Option<&str>) {
        let name = err.get("name").and_then(|n| n.as_str()).unwrap_or("error");
        let msg = err.pointer("/data/message").and_then(|m| m.as_str()).unwrap_or("");
        let current = {
            let st = self.state.lock().await;
            turn.is_none_or(|turn| st.current_message_id.as_deref() == Some(turn))
        };
        if !current {
            return;
        }
        if name == "ContextOverflowError" && self.state.lock().await.active {
            // OpenCode stays busy and compacts; the idle that follows decides.
            self.state.lock().await.context_overflow = Some(format!("{name}: {msg}"));
            return;
        }
        let active = {
            let mut st = self.state.lock().await;
            let a = st.active;
            st.compact_operation = None;
            st.active = false;
            st.turn_started = None;
            st.context_overflow = None;
            a
        };
        if name == "MessageAbortedError" {
            if active {
                self.emit(DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Interrupted,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    anchors: crate::TurnAnchors::default(),
                    partial: false,
                })
                .await;
            }
        } else if active {
            self.emit(DriverEvent::turn_failed(ProviderKind::Opencode, format!("{name}: {msg}"))).await;
        } else {
            self.emit(DriverEvent::Notice { level: NoticeLevel::Error, text: format!("{name}: {msg}"), data: Some(err.clone()) }).await;
        }
    }

    async fn handle_event(&self, v: &Value) {
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let p = &v["properties"];
        let my_session = self.state.lock().await.session_id.clone();

        if ty == "session.created" {
            let info = &p["info"];
            let parent_session_id = info.get("parentID").and_then(Value::as_str);
            let parent_task_id = {
                let state = self.state.lock().await;
                match (my_session.as_deref(), parent_session_id) {
                    (Some(root), Some(parent)) if root == parent => Some(None),
                    (_, Some(parent)) => state.children.get(parent).map(|child| Some(child.task_id.clone())),
                    _ => None,
                }
            };
            if let Some(parent_task_id) = parent_task_id
                && let Some((child_id, task)) = opencode_child_session(info, parent_task_id)
            {
                self.observe_child(child_id, task, Some(rule_list(&info["permission"]))).await;
            }
            return;
        }

        let sid =
            p.get("sessionID").or_else(|| p.pointer("/part/sessionID")).or_else(|| p.pointer("/info/sessionID")).and_then(|s| s.as_str());
        let child_task_id = match sid {
            Some(session_id) => self.state.lock().await.children.get(session_id).map(|child| child.task_id.clone()),
            None => None,
        };
        let child_request = child_task_id.is_some()
            && matches!(ty, "question.asked" | "question.replied" | "question.rejected" | "permission.asked" | "permission.replied");
        if !child_request && let (Some(session_id), Some(task_id)) = (sid, child_task_id) {
            self.handle_child_event(session_id, &task_id, ty, p).await;
            return;
        }
        if let (Some(mine), Some(theirs)) = (&my_session, sid)
            && mine != theirs
            && !child_request
        {
            return;
        }
        match ty {
            "message.part.updated" => self.handle_part(&p["part"]).await,
            "message.part.delta" => {
                let part_id = p.get("partID").and_then(|s| s.as_str()).unwrap_or("");
                let delta = p.get("delta").and_then(|s| s.as_str()).unwrap_or("");
                // A part already reported complete takes no more text: the deltas
                // that were buffered while a turn was settled are old news.
                let info = {
                    let st = self.state.lock().await;
                    st.parts.get(part_id).filter(|i| !i.started).map(|i| (i.kind.clone(), i.message_id.clone()))
                };
                match info.as_ref().map(|(k, m)| (k.as_str(), m.clone())) {
                    Some(("text" | "refusal", message_id)) => {
                        self.emit(DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta: delta.to_string() }).await
                    }
                    Some(("reasoning", message_id)) => {
                        self.emit(DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta: delta.to_string() }).await
                    }
                    _ => {}
                }
            }
            "message.updated" => {
                let info = &p["info"];
                if info["role"].as_str() == Some("assistant") && info.pointer("/time/completed").and_then(Value::as_u64).is_some() {
                    let model = format!("{}/{}", info["providerID"].as_str().unwrap_or(""), info["modelID"].as_str().unwrap_or(""));
                    let window = self.state.lock().await.context_windows.get(&model).copied();
                    if let (Some(window_tokens), Some(tokens)) = (window, info.get("tokens")) {
                        let used_tokens = ["/input", "/output", "/reasoning", "/cache/read", "/cache/write"]
                            .iter()
                            .filter_map(|path| tokens.pointer(path).and_then(Value::as_u64))
                            .sum();
                        self.emit(DriverEvent::UsageUpdated(koko_protocol::ProviderUsage {
                            context: Some(koko_protocol::ContextUsage { used_tokens, window_tokens }),
                            limits: None,
                            prompt_cache: None,
                        }))
                        .await;
                    }
                }
                if let (Some(id), Some(role)) = (info.get("id").and_then(Value::as_str), info.get("role").and_then(Value::as_str)) {
                    let pending = {
                        let mut st = self.state.lock().await;
                        st.message_roles.insert(id.to_owned(), role.to_owned());
                        let ids: Vec<_> = st
                            .pending_images
                            .iter()
                            .filter(|(_, part)| part.get("messageID").and_then(Value::as_str) == Some(id))
                            .map(|(id, _)| id.clone())
                            .collect();
                        ids.into_iter().filter_map(|id| st.pending_images.remove(&id)).collect::<Vec<_>>()
                    };
                    for part in pending {
                        self.handle_part(&part).await;
                    }
                }
                if info.get("role").and_then(|r| r.as_str()) == Some("assistant")
                    && let Some(err) = info.get("error")
                    && !err.is_null()
                {
                    let msg = err.pointer("/data/message").and_then(|m| m.as_str()).unwrap_or("provider error");
                    self.emit(DriverEvent::Notice { level: NoticeLevel::Error, text: msg.to_string(), data: Some(err.clone()) }).await;
                }
            }
            "permission.asked" => {
                let id = p.get("id").and_then(|s| s.as_str()).unwrap_or("").to_string();
                let permission = p.get("permission").and_then(|s| s.as_str()).unwrap_or("tool").to_string();
                let metadata = p.get("metadata").cloned().unwrap_or(Value::Null);
                let patterns = p.get("patterns").cloned().unwrap_or(Value::Null);
                let input = json!({ "permission": permission, "patterns": patterns, "metadata": metadata });
                let summary = match metadata.get("command").and_then(|c| c.as_str()) {
                    Some(c) => format!("run: {}", c.lines().next().unwrap_or("").chars().take(120).collect::<String>()),
                    None => match patterns.as_array().and_then(|a| a.first()).and_then(|f| f.as_str()) {
                        Some(pat) => format!("{permission}: {pat}"),
                        None => summarize_tool_call(&permission, &metadata),
                    },
                };
                let suggestions = p.get("always").and_then(|a| a.as_array()).cloned().unwrap_or_default();
                let tool_call_id = p.pointer("/tool/callID").and_then(|c| c.as_str()).map(str::to_string);
                // One request is shown once, however many times it is announced.
                let owner = sid.or(my_session.as_deref()).unwrap_or("").to_owned();
                if self.state.lock().await.pending.insert(id.clone(), owner).is_some() {
                    return;
                }
                self.emit(DriverEvent::PermissionRequest {
                    request_id: id,
                    tool_call_id,
                    tool_name: permission,
                    input,
                    summary,
                    suggestions,
                })
                .await;
            }
            "permission.replied" => {
                let id = p.get("requestID").and_then(|s| s.as_str()).unwrap_or("").to_string();
                if self.state.lock().await.pending.remove(&id).is_some() {
                    self.emit(DriverEvent::PermissionWithdrawn { request_id: id, cause: None }).await;
                }
            }
            "question.asked" => {
                let id = p.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                if self.state.lock().await.pending.insert(id.clone(), "__question".into()).is_some() {
                    return;
                }
                self.emit(DriverEvent::PermissionRequest {
                    request_id: id,
                    tool_call_id: p.pointer("/tool/callID").and_then(Value::as_str).map(str::to_owned),
                    tool_name: "opencode_question".into(),
                    input: p.clone(),
                    summary: "Answer the agent's questions".into(),
                    suggestions: vec![],
                })
                .await;
            }
            "question.replied" | "question.rejected" => {
                let id = p.get("requestID").and_then(Value::as_str).unwrap_or("").to_owned();
                if self.state.lock().await.pending.remove(&id).is_some() {
                    self.emit(DriverEvent::PermissionWithdrawn { request_id: id, cause: None }).await;
                }
            }
            "session.status" => {
                let status = p.pointer("/status/type").and_then(|s| s.as_str()).unwrap_or("");
                let mut st = self.state.lock().await;
                match status {
                    "busy" if !st.active => {
                        st.active = true;
                        st.turn_started = Some(std::time::Instant::now());
                        st.turn_usage = Usage::default();
                        st.turn_cost = None;
                    }
                    "retry" => {
                        let msg = p.pointer("/status/message").and_then(|m| m.as_str()).unwrap_or("retrying");
                        let attempt = p.pointer("/status/attempt").and_then(Value::as_u64);
                        let next = p.pointer("/status/next").and_then(Value::as_u64);
                        let (text, data) = retry_notice(attempt, next, msg, now_ms());
                        drop(st);
                        self.emit(DriverEvent::Notice { level: NoticeLevel::Warning, text, data: Some(data) }).await;
                    }
                    _ => {}
                }
            }
            "session.idle" => self.finish_turn_idle().await,
            "session.error" => self.handle_session_error(&p["error"]).await,
            "session.compacted" => {
                // 1.x does not name the trigger: a compaction Koko asked for
                // is manual, one OpenCode ran on its own is automatic.
                let manual = {
                    let mut state = self.state.lock().await;
                    state.context_overflow = None;
                    std::mem::take(&mut state.manual_compaction)
                };
                let (text, data) = compacted_notice(Some(if manual { "manual" } else { "auto" }));
                self.emit(DriverEvent::Notice { level: NoticeLevel::Info, text, data }).await
            }
            "todo.updated" => {
                self.emit(DriverEvent::Notice { level: NoticeLevel::Info, text: "todo list updated".into(), data: Some(p.clone()) }).await
            }
            // Recognized but deliberately not surfaced: server lifecycle and
            // session bookkeeping the transcript does not need.
            "server.connected" | "server.heartbeat" | "session.created" | "session.updated" | "session.deleted" | "session.diff" => {}
            _ => crate::diagnostics::record_unrecognized("opencode", ty, v),
        }
    }

    async fn handle_child_event(&self, session_id: &str, task_id: &str, ty: &str, properties: &Value) {
        match ty {
            "message.part.updated" => self.handle_child_part(session_id, task_id, &properties["part"]).await,
            "message.updated" => self.handle_child_message(session_id, task_id, &properties["info"]).await,
            "message.part.delta" => {
                let part_id = properties.get("partID").and_then(Value::as_str).unwrap_or("");
                let delta = properties.get("delta").and_then(Value::as_str).unwrap_or("");
                let part = {
                    let state = self.state.lock().await;
                    state
                        .children
                        .get(session_id)
                        .and_then(|child| child.parts.get(part_id))
                        .map(|part| (part.kind.clone(), part.message_id.clone()))
                };
                let event = match part.as_ref().map(|(kind, message_id)| (kind.as_str(), message_id.clone())) {
                    Some(("text" | "refusal", message_id)) => {
                        DriverEvent::TextDelta { message_id, origin: EventOrigin::Root, delta: delta.to_string() }
                    }
                    Some(("reasoning", message_id)) => {
                        DriverEvent::ThinkingDelta { message_id, origin: EventOrigin::Root, delta: delta.to_string() }
                    }
                    _ => return,
                };
                self.emit_child(task_id, event).await;
            }
            "session.status" => {
                let status = properties.pointer("/status/type").and_then(Value::as_str).unwrap_or("");
                match status {
                    "busy" => self.update_child(session_id, Some(RuntimeTaskStatus::Running), None, None, None, false).await,
                    "retry" => {
                        let msg = properties.pointer("/status/message").and_then(Value::as_str).unwrap_or("");
                        let attempt = properties.pointer("/status/attempt").and_then(Value::as_u64);
                        let detail = retry_detail(attempt, msg);
                        self.update_child(session_id, Some(RuntimeTaskStatus::Waiting), Some(detail), None, None, false).await;
                    }
                    _ => {}
                }
            }
            "session.idle" => {
                let stop_requested = self.state.lock().await.children.get(session_id).is_some_and(|child| child.stop_requested);
                let status = if stop_requested { RuntimeTaskStatus::Stopped } else { RuntimeTaskStatus::Completed };
                self.update_child(session_id, Some(status), None, None, None, true).await;
            }
            "session.error" => {
                let error = &properties["error"];
                let name = error.get("name").and_then(Value::as_str).unwrap_or("error");
                let detail = error.pointer("/data/message").and_then(Value::as_str).map(str::to_string);
                let stop_requested = self.state.lock().await.children.get(session_id).is_some_and(|child| child.stop_requested);
                let status =
                    if stop_requested || name == "MessageAbortedError" { RuntimeTaskStatus::Stopped } else { RuntimeTaskStatus::Failed };
                self.update_child(session_id, Some(status), detail, None, None, true).await;
            }
            _ => {}
        }
    }

    async fn emit_child(&self, task_id: &str, event: DriverEvent) {
        self.emit(DriverEvent::SubagentOnly { task_id: task_id.to_string(), event: Box::new(event) }).await;
    }

    /// A subagent session announced a message. Its role decides whether its
    /// parts are the subagent's own output or the prompt it was given.
    async fn handle_child_message(&self, session_id: &str, task_id: &str, info: &Value) {
        let (Some(id), Some(role)) = (info.get("id").and_then(Value::as_str), info.get("role").and_then(Value::as_str)) else { return };
        let held = {
            let mut state = self.state.lock().await;
            let Some(child) = state.children.get_mut(session_id) else { return };
            child.message_roles.insert(id.to_owned(), role.to_owned());
            let (ready, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut child.held_parts)
                .into_iter()
                .partition(|part| part.get("messageID").and_then(Value::as_str) == Some(id));
            child.held_parts = waiting;
            ready
        };
        for part in held {
            self.forward_child_part(session_id, task_id, &part).await;
        }
    }

    /// Forward the subagent's own text, reasoning and tool calls to its thread.
    async fn forward_child_part(&self, session_id: &str, task_id: &str, part: &Value) {
        let message_id = part.get("messageID").and_then(Value::as_str).unwrap_or("").to_string();
        let id = part.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let kind = part.get("type").and_then(Value::as_str).unwrap_or("").to_string();
        if id.is_empty() || !matches!(kind.as_str(), "text" | "refusal" | "reasoning" | "tool") {
            return;
        }
        {
            let mut state = self.state.lock().await;
            let Some(child) = state.children.get_mut(session_id) else { return };
            match child.message_roles.get(&message_id).map(String::as_str) {
                Some("assistant") => {}
                Some(_) => return,
                None => {
                    if child.held_parts.len() < CHILD_HELD_PARTS {
                        child.held_parts.push(part.clone());
                    }
                    return;
                }
            }
            child.parts.entry(id.clone()).or_insert_with(|| ChildPart {
                kind: kind.clone(),
                message_id: message_id.clone(),
                ..ChildPart::default()
            });
        }
        let finished_at = |part: &Value| part.pointer("/time/end").is_some_and(|end| !end.is_null());
        match kind.as_str() {
            "text" | "refusal" => {
                let text = crate::assistant_block_text(part).unwrap_or("").to_string();
                let synthetic = part.get("synthetic").and_then(Value::as_bool).unwrap_or(false);
                if finished_at(part) && !synthetic && !text.is_empty() && self.set_child_part_flag(session_id, &id, false).await {
                    self.emit_child(task_id, DriverEvent::MessageCompleted { message_id, origin: EventOrigin::Root, text, thinking: None })
                        .await;
                }
            }
            "reasoning" => {
                if finished_at(part) && self.set_child_part_flag(session_id, &id, false).await {
                    self.emit_child(task_id, DriverEvent::ThinkingCompleted { message_id, origin: EventOrigin::Root }).await;
                }
            }
            "tool" => {
                let status = part.pointer("/state/status").and_then(Value::as_str).unwrap_or("");
                let call_id = part.get("callID").and_then(Value::as_str).unwrap_or(&id).to_string();
                let tool = part.get("tool").and_then(Value::as_str).unwrap_or("tool").to_string();
                let input = part.pointer("/state/input").cloned().unwrap_or(Value::Null);
                let terminal = matches!(status, "completed" | "error");
                if (status == "running" || terminal) && self.set_child_part_flag(session_id, &id, true).await {
                    self.emit_child(
                        task_id,
                        DriverEvent::ToolStarted(ToolCall { id: call_id.clone(), name: tool, input, parent_id: None }),
                    )
                    .await;
                }
                if terminal && self.set_child_part_flag(session_id, &id, false).await {
                    let output = json!({
                        "content": part.pointer("/state/output").or_else(|| part.pointer("/state/error")),
                        "title": part.pointer("/state/title"),
                        "metadata": part.pointer("/state/metadata"),
                        "attachments": part.pointer("/state/attachments"),
                    });
                    self.emit_child(task_id, DriverEvent::ToolCompleted { tool_call_id: call_id, output, is_error: status == "error" })
                        .await;
                }
            }
            _ => {}
        }
    }

    /// Set the started (`started`) or finished flag of a subagent part. True
    /// only the first time, so each event is forwarded once.
    async fn set_child_part_flag(&self, session_id: &str, part_id: &str, started: bool) -> bool {
        let mut state = self.state.lock().await;
        let Some(part) = state.children.get_mut(session_id).and_then(|child| child.parts.get_mut(part_id)) else { return false };
        let flag = if started { &mut part.started } else { &mut part.finished };
        !std::mem::replace(flag, true)
    }

    async fn handle_child_part(&self, session_id: &str, owner_task_id: &str, part: &Value) {
        if let Some((child_id, task)) = opencode_child_task(part, Some(owner_task_id.to_string())) {
            self.observe_child(child_id, task, None).await;
        }
        self.forward_child_part(session_id, owner_task_id, part).await;

        match part.get("type").and_then(Value::as_str).unwrap_or("") {
            "tool" => {
                let status = part.pointer("/state/status").and_then(Value::as_str).unwrap_or("");
                if !matches!(status, "running" | "completed" | "error") {
                    return;
                }
                let part_id = part.get("id").and_then(Value::as_str).unwrap_or("");
                let tool = part.get("tool").and_then(Value::as_str).unwrap_or("tool").to_string();
                let stats = {
                    let mut state = self.state.lock().await;
                    let Some(child) = state.children.get_mut(session_id) else { return };
                    if !part_id.is_empty() && child.seen_tool_parts.insert(part_id.to_string()) {
                        child.stats.tool_uses = Some(child.stats.tool_uses.unwrap_or(0) + 1);
                    }
                    child.stats.clone()
                };
                self.update_child(session_id, Some(RuntimeTaskStatus::Running), None, Some(tool), Some(stats), false).await;
            }
            "step-finish" => {
                let step_tokens = part
                    .get("tokens")
                    .map(|tokens| {
                        tokens.get("input").and_then(Value::as_u64).unwrap_or(0)
                            + tokens.get("output").and_then(Value::as_u64).unwrap_or(0)
                            + tokens.get("reasoning").and_then(Value::as_u64).unwrap_or(0)
                            + tokens.pointer("/cache/write").and_then(Value::as_u64).unwrap_or(0)
                    })
                    .unwrap_or(0);
                let stats = {
                    let mut state = self.state.lock().await;
                    let Some(child) = state.children.get_mut(session_id) else { return };
                    child.stats.token_count = Some(child.stats.token_count.unwrap_or(0) + step_tokens);
                    child.stats.clone()
                };
                self.update_child(session_id, Some(RuntimeTaskStatus::Running), None, None, Some(stats), false).await;
            }
            _ => {}
        }
    }

    async fn handle_part(&self, part: &Value) {
        if let Some((child_id, task)) = opencode_child_task(part, None) {
            self.observe_child(child_id, task, None).await;
        }
        let id = part.get("id").and_then(|s| s.as_str()).unwrap_or("").to_string();
        let kind = part.get("type").and_then(|s| s.as_str()).unwrap_or("").to_string();
        let message_id = part.get("messageID").and_then(|s| s.as_str()).unwrap_or("").to_string();
        let mut st = self.state.lock().await;
        if kind == "file" {
            match st.message_roles.get(&message_id).map(String::as_str) {
                Some("assistant") => {}
                Some(_) => return,
                None => {
                    st.pending_images.insert(id, part.clone());
                    return;
                }
            }
        }
        let info =
            st.parts.entry(id.clone()).or_insert_with(|| PartInfo { kind: kind.clone(), message_id: message_id.clone(), started: false });
        match kind.as_str() {
            "file" if !info.started && part.get("mime").and_then(Value::as_str).is_some_and(|mime| mime.starts_with("image/")) => {
                info.started = true;
                drop(st);
                if let Some(source) = part.get("url").and_then(Value::as_str) {
                    self.emit(DriverEvent::ImageReceived { id, origin: EventOrigin::Root, source: source.to_owned() }).await;
                }
            }
            "text" | "refusal" => {
                let text = crate::assistant_block_text(part).unwrap_or("").to_string();
                let finished = part.pointer("/time/end").is_some_and(|e| !e.is_null());
                let synthetic = part.get("synthetic").and_then(|b| b.as_bool()).unwrap_or(false);
                // `started` marks the text as reported: a reply read back after a
                // reconnect must not repeat one the event stream already delivered.
                let report = finished && !synthetic && !text.is_empty() && !std::mem::replace(&mut info.started, true);
                drop(st);
                if report {
                    self.emit(DriverEvent::MessageCompleted { message_id, origin: EventOrigin::Root, text, thinking: None }).await;
                }
            }
            "reasoning" => {
                // `started` marks the end as reported; the part updates again later.
                if !info.started && part.pointer("/time/end").is_some_and(|end| !end.is_null()) {
                    info.started = true;
                    drop(st);
                    self.emit(DriverEvent::ThinkingCompleted { message_id, origin: EventOrigin::Root }).await;
                }
            }
            "tool" => {
                let status = part.pointer("/state/status").and_then(|s| s.as_str()).unwrap_or("");
                let call_id = part.get("callID").and_then(|s| s.as_str()).unwrap_or(&id).to_string();
                let tool = part.get("tool").and_then(|s| s.as_str()).unwrap_or("tool").to_string();
                let input = part.pointer("/state/input").cloned().unwrap_or(Value::Null);
                match status {
                    "running" if !info.started => {
                        info.started = true;
                        drop(st);
                        self.emit(DriverEvent::ToolStarted(ToolCall { id: call_id, name: tool, input, parent_id: None })).await;
                    }
                    "completed" | "error" => {
                        let started = info.started;
                        info.started = true;
                        drop(st);
                        if !started {
                            self.emit(DriverEvent::ToolStarted(ToolCall { id: call_id.clone(), name: tool, input, parent_id: None })).await;
                        }
                        let output = json!({
                            "content": part.pointer("/state/output").or_else(|| part.pointer("/state/error")),
                            "title": part.pointer("/state/title"),
                            "metadata": part.pointer("/state/metadata"),
                            "attachments": part.pointer("/state/attachments"),
                        });
                        self.emit(DriverEvent::ToolCompleted { tool_call_id: call_id, output, is_error: status == "error" }).await;
                    }
                    _ => {}
                }
            }
            // `started` marks the step as counted: one read back after a
            // reconnect must not be counted again.
            "step-finish" if !std::mem::replace(&mut info.started, true) => {
                // Basis: `tokens.input` is fresh input; cache reads and writes are apart.
                if let Some(t) = part.get("tokens") {
                    st.turn_usage.input_tokens += t.get("input").and_then(|v| v.as_u64()).unwrap_or(0);
                    st.turn_usage.output_tokens +=
                        t.get("output").and_then(|v| v.as_u64()).unwrap_or(0) + t.get("reasoning").and_then(|v| v.as_u64()).unwrap_or(0);
                    // Reasoning is reported apart but counted in output above.
                    st.turn_usage.reasoning_tokens += t.get("reasoning").and_then(|v| v.as_u64()).unwrap_or(0);
                    st.turn_usage.cache_read_tokens += t.pointer("/cache/read").and_then(|v| v.as_u64()).unwrap_or(0);
                    st.turn_usage.cache_write_tokens += t.pointer("/cache/write").and_then(|v| v.as_u64()).unwrap_or(0);
                }
                // No cost on any step is no reported cost, not a reported zero.
                if let Some(cost) = part.get("cost").and_then(|c| c.as_f64()) {
                    *st.turn_cost.get_or_insert(0.0) += cost;
                }
            }
            _ => {}
        }
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.send(reqwest::Method::POST, path, body, Some(std::time::Duration::from_secs(600))).await
    }

    /// The request for `path`; a `Null` body sends none.
    fn request(&self, method: reqwest::Method, path: &str, body: &Value, timeout: Option<std::time::Duration>) -> reqwest::RequestBuilder {
        let mut request = self.http.request(method, format!("{}{path}", self.base)).query(&[("directory", &self.dir)]);
        if !body.is_null() {
            request = request.json(body);
        }
        match timeout {
            Some(timeout) => request.timeout(timeout),
            None => request,
        }
    }

    /// Send one request and return its JSON body (`Null` for an empty reply).
    /// `timeout: None` waits as long as the server takes.
    async fn send(&self, method: reqwest::Method, path: &str, body: Value, timeout: Option<std::time::Duration>) -> Result<Value> {
        let r = self.request(method, path, &body, timeout).send().await.map_err(net)?;
        let status = r.status();
        let text = r.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(DriverError::Protocol(format!("opencode {path}: {status} {text}")));
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }
}

fn parts(message: &UserMessage) -> Vec<Value> {
    let mut out = Vec::new();
    for part in &message.parts {
        match part {
            ContentPart::Text { text } => out.push(json!({ "type": "text", "text": text })),
            ContentPart::FileMention { path } => out.push(json!({ "type": "text", "text": format!("@{path}") })),
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                out.push(json!({ "type": "text", "text": thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()) }))
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                out.push(json!({ "type": "text", "text": pull_request_reference_text(owner, repo, *number, url, title) }))
            }
            ContentPart::Skill { name, .. } => out.push(json!({ "type": "text", "text": format!("/{name}") })),
            ContentPart::Mention { name, .. } => out.push(json!({ "type": "text", "text": format!("@{name}") })),
            ContentPart::Image { media_type, data } => out.push(
                json!({ "type": "file", "mime": media_type, "url": format!("data:{media_type};base64,{data}"), "filename": "image" }),
            ),
            ContentPart::Audio { media_type, data, name, .. } => out.push(json!({
                "type": "file",
                "mime": media_type,
                "url": format!("data:{media_type};base64,{data}"),
                "filename": name.as_deref().unwrap_or("audio"),
            })),
            ContentPart::Attachment { name, .. } => out.push(json!({ "type": "text", "text": format!("[attached file: {name}]") })),
            ContentPart::Media { .. } => out.push(json!({ "type": "text", "text": "[image]" })),
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(text) = part.orchestration_text() {
                    out.push(json!({ "type": "text", "text": text }));
                }
            }
        }
    }
    out
}

struct SkillCommand {
    name: String,
    arguments: String,
    files: Vec<Value>,
}

/// OpenCode exposes every discovered skill as a native session command. Use
/// that endpoint instead of hoping a `$name` text mention makes the model load
/// it. The last selected skill is the command; earlier skills remain explicit
/// slash references in its arguments, matching the single-command behavior of
/// the OpenCode and Claude harnesses.
fn skill_command(message: &UserMessage) -> Option<SkillCommand> {
    let command_index = message.parts.iter().rposition(|part| matches!(part, ContentPart::Skill { .. }))?;
    let ContentPart::Skill { name, .. } = &message.parts[command_index] else { unreachable!() };
    let mut arguments = String::new();
    let mut files = Vec::new();
    for (index, part) in message.parts.iter().enumerate() {
        if index == command_index {
            continue;
        }
        match part {
            ContentPart::Text { text } => arguments.push_str(text),
            ContentPart::FileMention { path } => {
                arguments.push('@');
                arguments.push_str(path);
            }
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                arguments.push_str(&thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()));
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                arguments.push_str(&pull_request_reference_text(owner, repo, *number, url, title));
            }
            ContentPart::Skill { name, .. } => {
                arguments.push('/');
                arguments.push_str(name);
            }
            ContentPart::Mention { name, .. } => {
                arguments.push('@');
                arguments.push_str(name);
            }
            ContentPart::Image { media_type, data } => files.push(
                json!({ "type": "file", "mime": media_type, "url": format!("data:{media_type};base64,{data}"), "filename": "image" }),
            ),
            ContentPart::Audio { media_type, data, name, .. } => files.push(json!({
                "type": "file",
                "mime": media_type,
                "url": format!("data:{media_type};base64,{data}"),
                "filename": name.as_deref().unwrap_or("audio"),
            })),
            ContentPart::Attachment { name, .. } => arguments.push_str(&format!("[attached file: {name}]")),
            ContentPart::Media { .. } => arguments.push_str("[image]"),
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(text) = part.orchestration_text() {
                    arguments.push('\n');
                    arguments.push_str(&text);
                }
            }
        }
    }
    Some(SkillCommand { name: name.clone(), arguments: arguments.trim().to_string(), files })
}

#[async_trait]
impl AgentSession for Handle {
    fn pid(&self) -> Option<u32> {
        self.1.lock().ok()?.as_ref().map(|tree| tree.pid())
    }
    async fn compact(&self) -> Result<()> {
        let operation = uuid::Uuid::now_v7().to_string();
        let (id, provider, model) = {
            let mut state = self.0.state.lock().await;
            let id = state.session_id.clone().ok_or_else(|| DriverError::Protocol("no OpenCode session".into()))?;
            let (provider, model) = state
                .model
                .as_deref()
                .and_then(split_model)
                .ok_or_else(|| DriverError::Unsupported("Choose a provider/model before compacting.".into()))?;
            state.active = true;
            state.turn_started = Some(std::time::Instant::now());
            state.turn_usage = Usage::default();
            state.turn_cost = None;
            state.current_message_id = None;
            state.context_overflow = None;
            state.compact_operation = Some(operation.clone());
            state.manual_compaction = true;
            (id, provider, model)
        };
        self.0.emit(DriverEvent::Notice { level: NoticeLevel::Info, text: "Compacting context…".into(), data: None }).await;
        let result =
            self.0.post(&format!("/session/{id}/summarize"), json!({ "providerID": provider, "modelID": model, "auto": false })).await;
        let active = {
            let mut state = self.0.state.lock().await;
            if state.compact_operation.as_deref() != Some(&operation) {
                return Ok(());
            }
            state.compact_operation = None;
            if result.is_err() {
                // No compaction is coming: the next one is not this ask.
                state.manual_compaction = false;
            }
            std::mem::take(&mut state.active)
        };
        result?;
        if active {
            self.0
                .emit(DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    anchors: crate::TurnAnchors::default(),
                    partial: false,
                })
                .await;
        }
        Ok(())
    }

    async fn send_message(&self, message_id: &str, message: &UserMessage) -> Result<()> {
        let s = &self.0;
        let (session_id, model) = {
            let st = s.state.lock().await;
            (st.session_id.clone().ok_or_else(|| DriverError::Protocol("no opencode session".into()))?, st.model.clone())
        };
        // OpenCode ids must start with "msg"; derive a stable one from ours.
        let oc_message_id = format!("msg_{}", message_id.replace('-', ""));
        let commands = s.state.lock().await.commands.clone();
        let command = skill_command(message).or_else(|| {
            let text = message
                .parts
                .iter()
                .filter_map(|part| match part {
                    ContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" ");
            let rest = text.trim().strip_prefix('/')?;
            let (name, arguments) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            // Only advertised commands are routed to /command; prose stays prose.
            commands.iter().any(|command| command.name == name).then(|| SkillCommand {
                name: name.into(),
                arguments: arguments.trim().into(),
                files: parts(message).into_iter().filter(|part| part["type"] == "file").collect(),
            })
        });
        let mut body = match &command {
            Some(command) => json!({
                "messageID": oc_message_id,
                "command": command.name,
                "arguments": command.arguments,
                "parts": command.files,
            }),
            None => json!({ "parts": parts(message), "messageID": oc_message_id }),
        };
        if let Some(model) = model.as_deref() {
            if command.is_some() {
                body["model"] = Value::String(model.to_string());
            } else if let Some((provider, model)) = split_model(model) {
                body["model"] = json!({ "providerID": provider, "modelID": model });
            }
        }
        // OpenCode constructs the system prefix from the latest user message's
        // system field. It is not a session-level bootstrap: repeat the stable
        // role on every prompt, including after an idle process resume.
        let coordinator_instructions = if command.is_none() { s.state.lock().await.coordinator_instructions.clone() } else { None };
        if let Some(instructions) = coordinator_instructions.as_ref() {
            body["system"] = Value::String(instructions.clone());
        }
        {
            let mut st = s.state.lock().await;
            st.active = true;
            st.turn_started = Some(std::time::Instant::now());
            st.turn_usage = Usage::default();
            st.turn_cost = None;
            st.current_message_id = Some(oc_message_id.clone());
            st.context_overflow = None;
        }
        if command.is_some() {
            let session = s.clone();
            tokio::spawn(async move {
                // OpenCode answers a command only when it has finished generating,
                // however long that takes, so this request has no time limit; the
                // event stream reports the outcome.
                let result = session.send(reqwest::Method::POST, &format!("/session/{session_id}/command"), body, None).await;
                if let Err(error) = result {
                    // Only this command's own turn fails: one the event stream
                    // already ended, or one that a newer message replaced, is not.
                    let failed = {
                        let mut st = session.state.lock().await;
                        let own = st.current_message_id.as_deref() == Some(oc_message_id.as_str());
                        let failed = own && std::mem::take(&mut st.active);
                        if failed {
                            st.turn_started = None;
                            st.current_message_id = None;
                            st.context_overflow = None;
                        }
                        failed
                    };
                    if failed {
                        session.emit(DriverEvent::turn_failed(ProviderKind::Opencode, error.to_string())).await;
                    }
                }
            });
            Ok(())
        } else {
            s.post(&format!("/session/{session_id}/prompt_async"), body).await.map(|_| ())
        }
    }

    async fn interrupt(&self) -> Result<()> {
        let s = &self.0;
        let Some(session_id) = s.state.lock().await.session_id.clone() else { return Ok(()) };
        s.post(&format!("/session/{session_id}/abort"), json!({})).await.map(|_| ())
    }

    /// The thread's rules are replaced in place, then its subagents'. The mode is
    /// recorded only once the thread's own rules were written: a failure there
    /// leaves the mode, and the thread, as they were. So does a failure to list
    /// the subagents, which is read first: a subagent nobody can find would keep
    /// an older mode. A subagent that cannot be updated does not undo the change:
    /// the thread really is in the new mode, so the call succeeds and the
    /// subagent is stopped, with a notice.
    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()> {
        let s = &self.0;
        let session_id = s.state.lock().await.session_id.clone().ok_or_else(|| DriverError::Protocol("no opencode session".into()))?;
        let listed = s.list_children(&session_id).await?;
        s.write_rules(&session_id, &rule_list(&ruleset(mode))).await?;
        s.state.lock().await.mode = mode;
        s.rewrite_child_rules(listed).await;
        Ok(())
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        if split_model(model).is_none() {
            return Err(DriverError::Unsupported(format!("OpenCode models are named provider/model, got {model}")));
        }
        self.0.state.lock().await.model = Some(model.to_string());
        Ok(())
    }

    async fn set_effort(&self, _effort: &str) -> Result<()> {
        Err(DriverError::Unsupported("OpenCode did not report effort controls for this model".into()))
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()> {
        let s = &self.0;
        let Some(session_id) = s.state.lock().await.pending.get(request_id).cloned() else {
            return Err(DriverError::Protocol(format!("no pending permission {request_id}")));
        };
        if session_id == "__question" {
            let (action, body) = match decision {
                ApprovalDecision::Submit { response } => ("reply", response.clone()),
                ApprovalDecision::Deny { .. } => ("reject", json!({})),
                _ => return Err(DriverError::Protocol("this question needs an answer".into())),
            };
            s.post(&format!("/question/{request_id}/{action}"), body).await?;
            s.state.lock().await.pending.remove(request_id);
            return Ok(());
        }
        let response = match decision {
            ApprovalDecision::Submit { .. } => return Err(DriverError::Protocol("expected permission decision".into())),
            ApprovalDecision::AllowOnce => "once",
            ApprovalDecision::AllowAlways => "always",
            ApprovalDecision::Deny { .. } => "reject",
        };
        s.post(&format!("/session/{session_id}/permissions/{request_id}"), json!({ "response": response })).await?;
        s.state.lock().await.pending.remove(request_id);
        Ok(())
    }

    async fn stop_runtime_task(&self, task: &RuntimeTask) -> Result<()> {
        let session_id = task
            .provider_thread_id
            .as_deref()
            .ok_or_else(|| DriverError::Unsupported("OpenCode did not expose the child session id needed to stop this task".into()))?;
        self.0.stop_child(session_id).await
    }

    async fn close(&self) -> Result<()> {
        self.1.lock().unwrap().take();
        let mut child = self.0.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {

    #[tokio::test]
    async fn child_session_output_reaches_the_subagent_and_never_the_root() {
        use super::*;
        let (events, mut rx) = mpsc::channel(64);
        let mut command = crate::test_process::sleep();
        command.arg("30").kill_on_drop(true);
        let session = Arc::new(OpencodeSession {
            http: reqwest::Client::new(),
            base: "http://127.0.0.1:9".into(),
            dir: "/tmp".into(),
            child: Mutex::new(command.spawn().unwrap()),
            events,
            state: Mutex::new(State {
                compact_operation: None,
                manual_compaction: false,
                commands: vec![],
                context_windows: HashMap::new(),
                session_id: Some("root".into()),
                model: None,
                coordinator_instructions: None,
                mode: PermissionMode::Supervised,
                parts: HashMap::new(),
                message_roles: HashMap::new(),
                pending_images: HashMap::new(),
                turn_usage: Usage::default(),
                turn_cost: None,
                turn_started: None,
                active: true,
                pending: HashMap::new(),
                current_message_id: None,
                context_overflow: None,
                children: HashMap::new(),
                rule_locks: HashMap::new(),
            }),
        });
        let event = |ty: &str, properties: Value| json!({"type": ty, "properties": properties});
        // The parent's task tool part announces the child session.
        session
            .handle_event(&event(
                "message.part.updated",
                json!({"sessionID":"root", "part":{"id":"p0", "type":"tool", "tool":"task", "callID":"call-1", "messageID":"rm",
                    "state":{"status":"running", "input":{"description":"Look around", "prompt":"List the files"}, "metadata":{"sessionId":"kid"}}}}),
            ))
            .await;
        let frames = [
            // Its first message is the prompt it was given: never forwarded.
            event("message.updated", json!({"info":{"id":"um", "role":"user", "sessionID":"kid"}})),
            event(
                "message.part.updated",
                json!({"sessionID":"kid", "part":{"id":"up", "type":"text", "messageID":"um", "text":"List the files", "time":{"end":1}}}),
            ),
            // A part may precede the message that gives it a role.
            event(
                "message.part.updated",
                json!({"sessionID":"kid", "part":{"id":"tp", "type":"tool", "tool":"ls", "callID":"c1", "messageID":"am", "state":{"status":"running", "input":{"path":"."}}}}),
            ),
            event("message.updated", json!({"info":{"id":"am", "role":"assistant", "sessionID":"kid"}})),
            event(
                "message.part.updated",
                json!({"sessionID":"kid", "part":{"id":"tp", "type":"tool", "tool":"ls", "callID":"c1", "messageID":"am", "state":{"status":"completed", "input":{"path":"."}, "output":"a.txt"}}}),
            ),
            event(
                "message.part.updated",
                json!({"sessionID":"kid", "part":{"id":"xp", "type":"text", "messageID":"am", "text":"", "time":{"start":1}}}),
            ),
            event("message.part.delta", json!({"sessionID":"kid", "messageID":"am", "partID":"xp", "field":"text", "delta":"One file."})),
            event(
                "message.part.updated",
                json!({"sessionID":"kid", "part":{"id":"xp", "type":"text", "messageID":"am", "text":"One file.", "time":{"start":1, "end":2}}}),
            ),
        ];
        for frame in &frames {
            session.handle_event(frame).await;
        }
        let mut shape = Vec::new();
        while let Ok(event) = rx.try_recv() {
            match event {
                DriverEvent::SubagentOnly { task_id, event } => {
                    assert_eq!(task_id, "opencode:kid");
                    shape.push(match *event {
                        DriverEvent::ToolStarted(call) => format!("tool {} {}", call.name, call.id),
                        DriverEvent::ToolCompleted { tool_call_id, .. } => format!("done {tool_call_id}"),
                        DriverEvent::TextDelta { delta, .. } => format!("text {delta}"),
                        DriverEvent::MessageCompleted { text, .. } => format!("message {text}"),
                        other => panic!("unexpected {other:?}"),
                    });
                }
                DriverEvent::TextDelta { .. } | DriverEvent::MessageCompleted { .. } => panic!("child prose leaked to the root"),
                _ => {}
            }
        }
        assert_eq!(shape, ["tool ls c1", "done c1", "text One file.", "message One file."]);
    }

    #[tokio::test]
    async fn native_compaction_and_advertised_commands_use_their_own_endpoints() {
        use super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = vec![];
            for _ in 0..4 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![];
                loop {
                    let mut chunk = [0; 4096];
                    let count = socket.read(&mut chunk).await.unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&chunk[..count]);
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length: usize = text[..end]
                            .lines()
                            .find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(bytes).unwrap());
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await
                    .unwrap();
            }
            requests
        });
        let (events, mut rx) = mpsc::channel(8);
        let mut command = crate::test_process::sleep();
        command.arg("30").kill_on_drop(true);
        let session = Arc::new(OpencodeSession {
            http: reqwest::Client::new(),
            base,
            dir: "/tmp".into(),
            child: Mutex::new(command.spawn().unwrap()),
            events,
            state: Mutex::new(State {
                compact_operation: None,
                manual_compaction: false,
                commands: vec![koko_protocol::ProviderCommand {
                    name: "review".into(),
                    description: "Review".into(),
                    ..Default::default()
                }],
                context_windows: HashMap::new(),
                session_id: Some("root".into()),
                model: Some("test/model".into()),
                coordinator_instructions: Some("COORDINATOR ROLE SENTINEL".into()),
                mode: PermissionMode::Supervised,
                parts: HashMap::new(),
                message_roles: HashMap::new(),
                pending_images: HashMap::new(),
                turn_usage: Usage::default(),
                turn_cost: None,
                turn_started: None,
                active: true,
                pending: HashMap::new(),
                current_message_id: None,
                context_overflow: None,
                children: HashMap::new(),
                rule_locks: HashMap::new(),
            }),
        });

        let handle = Handle(session.clone(), std::sync::Mutex::new(None), None);
        handle.compact().await.unwrap();
        assert!(matches!(rx.recv().await, Some(DriverEvent::Notice { .. })));
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })));
        handle.send_message("message", &UserMessage::text("/review changed files")).await.unwrap();
        handle.send_message("plain", &UserMessage::text("delegate a review")).await.unwrap();
        handle.send_message("plain-two", &UserMessage::text("continue coordinating")).await.unwrap();
        let requests = tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        assert!(requests[0].starts_with("POST /session/root/summarize?"));
        let body: Value = serde_json::from_str(requests[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body, json!({"providerID":"test", "modelID":"model", "auto":false}));
        let command_request = requests.iter().find(|request| request.starts_with("POST /session/root/command?")).unwrap();
        let body: Value = serde_json::from_str(command_request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["command"], "review");
        assert_eq!(body["arguments"], "changed files");
        assert!(body.get("system").is_none(), "command dispatch must retain its native payload");
        let prompt_bodies = requests
            .iter()
            .filter(|request| request.starts_with("POST /session/root/prompt_async?"))
            .map(|request| serde_json::from_str::<Value>(request.split("\r\n\r\n").nth(1).unwrap()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(prompt_bodies.len(), 2);
        assert_eq!(prompt_bodies[0]["system"], "COORDINATOR ROLE SENTINEL");
        assert_eq!(prompt_bodies[0]["parts"][0]["text"], "delegate a review");
        assert_eq!(prompt_bodies[1]["system"], prompt_bodies[0]["system"], "coordinator system prefix must remain stable");
        assert_eq!(prompt_bodies[1]["parts"][0]["text"], "continue coordinating");
        session.state.lock().await.context_windows.insert("test/model".into(), 200000);
        session.handle_event(&json!({"type":"message.updated", "properties":{"info":{"id":"context", "sessionID":"root", "role":"assistant", "providerID":"test", "modelID":"model", "time":{"completed":1}, "tokens":{"input":1000,"output":100,"reasoning":10,"cache":{"read":200,"write":0}}}}})).await;
        let Some(DriverEvent::UsageUpdated(usage)) = rx.recv().await else { panic!("missing context usage") };
        let context = usage.context.unwrap();
        assert_eq!(context.used_tokens, 1310);
        assert_eq!(context.window_tokens, 200000);
        handle.close().await.unwrap();
    }

    #[tokio::test]
    async fn questions_reply_to_native_endpoint_and_can_be_declined() {
        use super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = vec![];
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![];
                loop {
                    let mut chunk = [0; 4096];
                    let count = socket.read(&mut chunk).await.unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&chunk[..count]);
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length: usize = text[..end]
                            .lines()
                            .find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(bytes).unwrap());
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await
                    .unwrap();
            }
            requests
        });
        let (events, mut rx) = mpsc::channel(8);
        let mut command = crate::test_process::sleep();
        command.arg("30").kill_on_drop(true);
        let session = Arc::new(OpencodeSession {
            http: reqwest::Client::new(),
            base,
            dir: "/tmp".into(),
            child: Mutex::new(command.spawn().unwrap()),
            events,
            state: Mutex::new(State {
                compact_operation: None,
                manual_compaction: false,
                commands: Vec::new(),
                context_windows: HashMap::new(),
                session_id: Some("root".into()),
                model: None,
                coordinator_instructions: None,
                mode: PermissionMode::Supervised,
                parts: HashMap::new(),
                message_roles: HashMap::new(),
                pending_images: HashMap::new(),
                turn_usage: Usage::default(),
                turn_cost: None,
                turn_started: None,
                active: true,
                pending: HashMap::new(),
                current_message_id: None,
                context_overflow: None,
                children: HashMap::new(),
                rule_locks: HashMap::new(),
            }),
        });
        // Parts can arrive before message metadata. Only assistant-authored images are emitted.
        for role in ["user", "assistant"] {
            let part = json!({"id":role,"messageID":role,"type":"file","mime":"image/png","url":"data:image/png;base64,aW1hZ2U="});
            session.handle_part(&part).await;
            assert!(rx.try_recv().is_err());
            session.handle_event(&json!({"type":"message.updated","properties":{"info":{"id":role,"role":role,"sessionID":"root"}}})).await;
            if role == "assistant" {
                assert!(matches!(rx.recv().await, Some(DriverEvent::ImageReceived { .. })));
            } else {
                assert!(rx.try_recv().is_err());
            }
            session.handle_part(&part).await;
            assert!(rx.try_recv().is_err());
        }
        let handle = Handle(session.clone(), std::sync::Mutex::new(None), None);
        for id in ["question-1", "question-2"] {
            session.handle_event(&json!({"type":"question.asked","properties":{"id":id,"sessionID":"root","questions":[{"question":"Which?","multiple":true}]}})).await;
            assert!(matches!(rx.recv().await, Some(DriverEvent::PermissionRequest { tool_name, .. }) if tool_name == "opencode_question"));
            let decision = if id == "question-1" {
                ApprovalDecision::Submit { response: json!({"answers":[["A","Custom"]]}) }
            } else {
                ApprovalDecision::Deny { reason: None }
            };
            handle.respond_permission(id, &decision).await.unwrap();
        }
        let requests = tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        assert!(requests[0].starts_with("POST /question/question-1/reply?"));
        assert_eq!(
            serde_json::from_str::<Value>(requests[0].split("\r\n\r\n").nth(1).unwrap()).unwrap(),
            json!({"answers":[["A","Custom"]]})
        );
        assert!(requests[1].starts_with("POST /question/question-2/reject?"));
        assert!(session.state.lock().await.pending.is_empty());
        handle.close().await.unwrap();
    }

    #[test]
    fn builds_remote_mcp_config_and_enforces_coordinator_tool_scope() {
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: crate::NativeToolRestrictions { require_enforcement: true, ..Default::default() },
        };
        let config = opencode_config_content(Some(&r#"{"theme":"dark"}"#.to_string()), &bridge).unwrap();
        let value: Value = serde_json::from_str(&config).unwrap();
        assert_eq!(value["theme"], "dark");
        assert_eq!(value["mcp"]["koko"]["type"], "remote");
        assert_eq!(value["mcp"]["koko"]["timeout"], 21_600_000, "human waits outlive short MCP defaults");
        assert_eq!(value["mcp"]["koko"]["headers"]["Authorization"], "Bearer session-capability");
        assert_eq!(value["tools"]["*"], false);
        assert_eq!(value["tools"]["koko_*"], true);
    }

    #[test]
    fn a_lead_keeps_only_the_read_only_builtins() {
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1:4199/native-tools/mcp".into()),
            authorization: Some("session-capability".into()),
            coordinator_instructions: None,
            guide: None,
            tools: vec![],
            restrictions: crate::NativeToolRestrictions { require_enforcement: true, allow_read_only_builtins: true, ..Default::default() },
        };
        let value: Value = serde_json::from_str(&opencode_config_content(None, &bridge).unwrap()).unwrap();
        assert_eq!(value["tools"]["*"], false);
        assert_eq!(value["tools"]["koko_*"], true);
        for name in ["read", "grep", "glob", "list", "webfetch", "question", "skill"] {
            assert_eq!(value["tools"][name], true, "{name}");
        }
        for name in ["bash", "edit", "write", "patch"] {
            assert!(value["tools"].get(name).is_none(), "{name} stays behind the wildcard");
        }
        let without = NativeToolBridge {
            restrictions: crate::NativeToolRestrictions {
                require_enforcement: false,
                allow_read_only_builtins: true,
                ..Default::default()
            },
            ..bridge
        };
        let value: Value = serde_json::from_str(&opencode_config_content(None, &without).unwrap()).unwrap();
        assert!(value.get("tools").is_none(), "an unenforced harness keeps all of its tools");
    }

    #[test]
    fn rejects_invalid_inline_opencode_config() {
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
        assert!(matches!(
            opencode_config_content(Some(&"[]".to_string()), &bridge),
            Err(DriverError::Unsupported(message)) if message.contains("JSON object")
        ));
    }

    use super::{
        MODEL_DISCOVERY_TIMEOUT, opencode_child_session, opencode_child_task, opencode_config_content, parse_skills, skill_command,
    };
    use crate::{DriverError, NativeToolBridge};
    use koko_protocol::{ContentPart, RuntimeTaskKind, RuntimeTaskStatus, SkillScope, UserMessage};
    use serde_json::{Value, json};
    use std::path::Path;
    use std::time::Duration;

    #[test]
    fn versions_pick_the_api_or_explain_why_not() {
        use super::{Api, api_for};
        assert_eq!(api_for((1, 19, 4)), Ok(Api::V1));
        assert_eq!(api_for((2, 2, 0)), Ok(Api::V2));
        assert_eq!(api_for((2, 9, 1)), Ok(Api::V2));
        assert!(api_for((1, 9, 0)).unwrap_err().contains("older than the required 1.10.0"));
        assert!(api_for((2, 1, 2)).unwrap_err().contains("early 2.x server API"));
        assert!(api_for((3, 0, 0)).unwrap_err().contains("newer than this Koko supports"));
    }

    #[test]
    fn model_discovery_never_starts_opencodes_background_service() {
        use super::{Api, models_args};
        assert_eq!(models_args(Some(Api::V2)), ["models", "--standalone"]);
        assert_eq!(models_args(Some(Api::V1)), ["models"]);
        assert_eq!(models_args(None), ["models"]);
    }

    #[test]
    fn model_discovery_budget_covers_a_cold_provider_refresh() {
        assert!(MODEL_DISCOVERY_TIMEOUT >= Duration::from_secs(10));
    }

    #[test]
    fn parses_opencodes_effective_skill_catalog() {
        let skills = parse_skills(
            br#"[
                {"name":"built-in","description":"Bundled","location":"<built-in>"},
                {"name":"review","description":"Review code","location":"/work/repo/.opencode/skills/review/SKILL.md"},
                {"name":"global","description":null,"location":"/home/me/.config/opencode/skills/global/SKILL.md"}
            ]"#,
            Path::new("/work/repo"),
        )
        .expect("valid catalog");

        assert_eq!(skills.iter().map(|skill| skill.name.as_str()).collect::<Vec<_>>(), ["built-in", "global", "review"]);
        assert_eq!(skills[0].scope, SkillScope::System);
        assert_eq!(skills[1].scope, SkillScope::User);
        assert_eq!(skills[2].scope, SkillScope::Project);
    }

    #[test]
    fn dispatches_selected_skill_through_opencodes_command_contract() {
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "Review ".into() },
                ContentPart::Skill { name: "security".into(), path: "/skills/security/SKILL.md".into() },
                ContentPart::Text { text: " then ".into() },
                ContentPart::Skill { name: "fix-ci".into(), path: "/skills/fix-ci/SKILL.md".into() },
                ContentPart::Text { text: " carefully".into() },
                ContentPart::Image { media_type: "image/png".into(), data: "aW1hZ2U=".into() },
            ],
        };

        let command = skill_command(&message).expect("skill command");
        assert_eq!(command.name, "fix-ci");
        assert_eq!(command.arguments, "Review /security then  carefully");
        assert_eq!(
            command.files,
            vec![json!({ "type": "file", "mime": "image/png", "url": "data:image/png;base64,aW1hZ2U=", "filename": "image" })]
        );
    }

    #[test]
    fn maps_opencode_child_session_metadata_to_native_runtime_activity() {
        let (child_id, task) = opencode_child_task(
            &json!({
                "id": "part-task-1",
                "sessionID": "ses_parent",
                "messageID": "msg_parent",
                "type": "tool",
                "callID": "call-task-1",
                "tool": "task",
                "state": {
                    "status": "running",
                    "input": {
                        "description": "Audit the driver",
                        "prompt": "Check native lifecycle support",
                        "subagent_type": "general",
                        "background": true
                    },
                    "title": "Audit the driver",
                    "metadata": {
                        "parentSessionId": "ses_parent",
                        "sessionId": "ses_child",
                        "background": true,
                        "model": { "providerID": "openai", "modelID": "gpt-5.6-sol" }
                    }
                }
            }),
            None,
        )
        .expect("OpenCode child task");

        assert_eq!(child_id, "ses_child");
        assert_eq!(task.id, "opencode:ses_child");
        assert_eq!(task.kind, RuntimeTaskKind::Agent);
        assert_eq!(task.status, RuntimeTaskStatus::Running);
        assert_eq!(task.title, "Audit the driver");
        assert_eq!(task.provider_thread_id.as_deref(), Some("ses_child"));
        assert_eq!(task.tool_call_id.as_deref(), Some("call-task-1"));
        assert_eq!(task.model.as_deref(), Some("openai/gpt-5.6-sol"));
        assert!(task.backgrounded);
        assert!(task.capabilities.stop);
    }

    #[test]
    fn discovers_nested_children_from_session_events() {
        let (child_id, task) = opencode_child_session(
            &json!({
                "id": "ses_nested",
                "parentID": "ses_child",
                "title": "Trace lifecycle edges (@explore subagent)",
                "agent": "explore"
            }),
            Some("opencode:ses_child".into()),
        )
        .expect("OpenCode child session");

        assert_eq!(child_id, "ses_nested");
        assert_eq!(task.title, "Trace lifecycle edges");
        assert_eq!(task.parent_id.as_deref(), Some("opencode:ses_child"));
        assert_eq!(task.provider_type.as_deref(), Some("task:explore"));
    }

    #[test]
    fn keeps_promoted_opencode_children_active_after_the_parent_tool_returns() {
        let (_, task) = opencode_child_task(
            &json!({
                "id": "part-task-2",
                "type": "tool",
                "callID": "call-task-2",
                "tool": "task",
                "state": {
                    "status": "completed",
                    "input": { "description": "Run independently" },
                    "metadata": { "sessionId": "ses_background", "background": true }
                }
            }),
            Some("opencode:ses_parent_child".into()),
        )
        .expect("promoted OpenCode child");

        assert_eq!(task.status, RuntimeTaskStatus::Running);
        assert_eq!(task.parent_id.as_deref(), Some("opencode:ses_parent_child"));
    }
}

#[cfg(test)]
pub(crate) mod resilience_tests;

#[cfg(test)]
mod orchestration_part_tests {
    use super::*;
    use crate::test_support::*;

    #[test]
    fn thread_messages_and_agent_results_flatten_to_text_parts() {
        let out = parts(&orchestration_message());
        assert_flattened(&out.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"));
    }

    #[test]
    fn audio_goes_as_a_file_part_in_its_original_format() {
        let message = UserMessage {
            parts: vec![ContentPart::Audio {
                media_type: "audio/mp4".into(),
                data: "AAAA".into(),
                name: Some("note.m4a".into()),
                duration_ms: None,
            }],
        };
        let out = parts(&message);
        assert_eq!(out[0]["type"], "file");
        assert_eq!(out[0]["mime"], "audio/mp4");
        assert_eq!(out[0]["url"], "data:audio/mp4;base64,AAAA");
        assert_eq!(out[0]["filename"], "note.m4a");
    }

    #[test]
    fn they_also_flatten_into_skill_command_arguments() {
        let mut message = orchestration_message();
        message.parts.insert(0, ContentPart::Skill { name: "review".into(), path: "/s/SKILL.md".into() });
        assert_flattened(&skill_command(&message).unwrap().arguments);
    }

    #[test]
    fn the_variant_probe_reuses_one_folder() {
        let env = BTreeMap::from([("XDG_CACHE_HOME".to_string(), "/cache".to_string())]);
        assert_eq!(probe_folder(&env), probe_folder(&env));
        assert!(probe_folder(&env).ends_with("koko/opencode-probe"));
        if cfg!(target_os = "linux") {
            assert_eq!(probe_folder(&env), PathBuf::from("/cache/koko/opencode-probe"));
        }
    }

    #[test]
    fn parse_model_catalog_joins_variants_on_provider_and_id() {
        let models = vec![
            json!({"id": "m1", "providerID": "prov", "variants": [{"id": "high"}], "capabilities": {"input": {"text": true, "image": false, "audio": true}}}),
            json!({"id": "m2", "providerID": "", "variants": []}),
            json!({"id": "m3", "providerID": "prov"}),
            json!({"providerID": "prov", "variants": [{"id": "x"}]}),
            json!({"id": "m5", "providerID": "prov", "variants": "not-an-array"}),
        ];
        let catalog = parse_model_catalog(&models);
        assert_eq!(catalog.get("prov/m1").unwrap(), &(vec![json!({"id": "high"})], Some(false), Some(true)));
        assert_eq!(catalog.get("m2").unwrap(), &(Vec::<Value>::new(), None, None));
        assert!(!catalog.contains_key("prov/m3"));
        assert!(!catalog.contains_key("prov/m5"));
        assert_eq!(catalog.len(), 2);
    }

    #[test]
    fn variant_cache_ages_full_reads_and_misses_differently() {
        let key: VariantCacheKey = ("/bin/opencode".into(), BTreeMap::new());
        let now = std::time::Instant::now();
        let mut cache: VariantCache = HashMap::new();
        cache.insert(key.clone(), (now, HashMap::from([("prov/m".to_string(), (vec![json!({"id": "high"})], None, None))])));
        assert!(cached_variants(&cache, &key, now).is_some());
        assert!(cached_variants(&cache, &key, now + VARIANT_CACHE_TTL).is_none());
        cache.insert(key.clone(), (now, HashMap::new()));
        assert!(cached_variants(&cache, &key, now + VARIANT_CACHE_MISS_TTL - std::time::Duration::from_secs(1)).is_some());
        assert!(cached_variants(&cache, &key, now + VARIANT_CACHE_MISS_TTL).is_none());
        let other_env = (key.0.clone(), BTreeMap::from([("OTHER".to_string(), "1".to_string())]));
        assert!(cached_variants(&cache, &other_env, now).is_none());
    }

    #[test]
    fn variant_efforts_lists_variant_ids_in_order_without_duplicates() {
        let variants = vec![
            json!({ "id": "max", "settings": { "reasoningEffort": "max" } }),
            json!({ "id": "low", "settings": { "reasoningEffort": "low" } }),
            json!({ "id": "low2", "settings": { "reasoningEffort": "low" } }),
            json!({ "id": "off", "settings": { "reasoningEffort": "" } }),
            json!({ "id": "bare", "settings": {} }),
        ];
        // Variant ids, not their reasoningEffort values: what a session
        // accepts is the variant, and ids cover variants without an effort.
        assert_eq!(variant_efforts(&variants), ["max", "low", "low2", "off", "bare"]);
        assert!(variant_efforts(&[]).is_empty());
    }

    #[test]
    fn merge_efforts_joins_on_the_full_catalog_id_and_keeps_plain_rows() {
        let catalog = HashMap::from([
            ("prov/m1".to_string(), (vec![json!({"id": "high", "settings": {"reasoningEffort": "high"}})], Some(false), Some(true))),
            ("prov/bare".to_string(), (vec![], None, None)),
        ]);
        let row = |id: &str, provider: &str| ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: Some(provider.into()),
            efforts: Vec::new(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input: None,
            audio_input: None,
        };
        let mut models = vec![row("prov/m1", "prov"), row("prov/bare", "prov"), row("other/m2", "other")];
        merge_efforts(&mut models, &catalog);
        assert_eq!(models[0].efforts, ["high"]);
        assert_eq!(models[0].image_input, Some(false));
        assert_eq!(models[0].audio_input, Some(true));
        assert_eq!(models[1].image_input, None);
        assert!(models[1].efforts.is_empty());
        assert!(models[2].efforts.is_empty());
    }

    #[test]
    fn coordinator_allows_chosen_mcp_and_discards_other_tool_exceptions() {
        let mut bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://localhost/mcp".into()),
            authorization: Some("secret".into()),
            guide: None,
            coordinator_instructions: None,
            tools: vec![],
            restrictions: Default::default(),
        };
        bridge.restrictions.allowed_mcp_servers.insert("memory".into(), json!({"command":"memory"}));
        let base = json!({"tools":{"other_*":true,"bash":true}}).to_string();
        bridge.restrictions.require_enforcement = true;
        let value: Value = serde_json::from_str(&opencode_config_content(Some(&base), &bridge).unwrap()).unwrap();
        assert_eq!(value["tools"]["memory_*"], true);
        assert_eq!(value["tools"]["*"], false);
        assert!(value["tools"].get("other_*").is_none());
        assert!(value["tools"].get("bash").is_none());
        bridge.restrictions.require_enforcement = false;
        let value: Value = serde_json::from_str(&opencode_config_content(Some(&base), &bridge).unwrap()).unwrap();
        assert_eq!(value["tools"]["other_*"], true);
        assert!(value["tools"].get("memory_*").is_none());
    }
}

#[cfg(test)]
pub(crate) mod compaction_tests {
    use serde_json::{Value, json};

    #[test]
    fn the_threshold_becomes_opencodes_buffer_below_a_known_window() {
        super::remember_windows(&[("anthropic/claude-test-window".to_string(), 1_000_000)].into_iter().collect());
        assert_eq!(
            super::compaction_config(Some("anthropic/claude-test-window"), Some(300_000)),
            Some(json!({ "auto": true, "buffer": 700_000 }))
        );
        assert_eq!(super::compaction_config(Some("anthropic/claude-test-window"), None), None, "no threshold, OpenCode's default");
        assert_eq!(super::compaction_config(Some("anthropic/claude-test-window"), Some(1_000_000)), None, "at the window: nothing to set");
        assert_eq!(super::compaction_config(Some("vendor/never-seen"), Some(300_000)), None, "an unknown window keeps the default");
        assert_eq!(super::compaction_config(None, Some(300_000)), None);
    }

    #[test]
    fn a_small_window_scales_keep_recent_below_the_trigger_line() {
        // 32K window: buffer 16K, trigger 16,768, default keep 15K fits.
        super::remember_windows(&[("vendor/small-32k".to_string(), 32_768)].into_iter().collect());
        assert_eq!(super::compaction_config(Some("vendor/small-32k"), None), None);
        // 24K window: the 16K default buffer caps at half the window, the
        // 12,288 trigger is below the 15K default keep, so keep halves the
        // trigger and a summary plus output room remain.
        super::remember_windows(&[("vendor/small-24k".to_string(), 24_576)].into_iter().collect());
        assert_eq!(
            super::compaction_config(Some("vendor/small-24k"), None),
            Some(json!({ "auto": true, "buffer": 12288, "keep": { "tokens": 6144 }, "preserve_recent_tokens": 6144 }))
        );
        // 16K window: the default buffer eats the window, so it caps at
        // half and compaction can run at all.
        super::remember_windows(&[("vendor/small-16k".to_string(), 16_384)].into_iter().collect());
        assert_eq!(
            super::compaction_config(Some("vendor/small-16k"), None),
            Some(json!({ "auto": true, "buffer": 8192, "keep": { "tokens": 4096 }, "preserve_recent_tokens": 4096 }))
        );
        // An explicit user keep or buffer in the inline config is respected:
        // the scaled keep is dropped, never merged over it.
        let scaled = super::compaction_config(Some("vendor/small-24k"), None);
        for base in [
            r#"{"compaction":{"keep":{"tokens":9000}}}"#.to_string(),
            r#"{"compaction":{"preserve_recent_tokens":9000}}"#.to_string(),
            r#"{"compaction":{"buffer":2000}}"#.to_string(),
        ] {
            assert_eq!(super::with_compaction(None, Some(&base), scaled.clone()).unwrap(), None, "{base}");
        }
    }

    #[test]
    fn compaction_merges_into_the_inline_config_without_dropping_the_users_keys() {
        let base = r#"{"model":"anthropic/x","compaction":{"prune":true}}"#.to_string();
        let compaction = Some(json!({ "auto": true, "buffer": 500 }));
        let merged: Value = serde_json::from_str(&super::with_compaction(None, Some(&base), compaction.clone()).unwrap().unwrap()).unwrap();
        assert_eq!(merged, json!({ "model": "anthropic/x", "compaction": { "prune": true, "auto": true, "buffer": 500 } }));
        // Koko's own inline config (its MCP server) wins over the user's raw one, which it already contains.
        let native = r#"{"mcp":{"koko":{}}}"#.to_string();
        let merged: Value = serde_json::from_str(&super::with_compaction(Some(native), Some(&base), compaction).unwrap().unwrap()).unwrap();
        assert_eq!(merged, json!({ "mcp": { "koko": {} }, "compaction": { "auto": true, "buffer": 500 } }));
        assert_eq!(super::with_compaction(None, Some(&base), None).unwrap(), None, "nothing to add: the user's env stays as it is");
    }

    #[test]
    fn opencodes_own_background_summary_follows_the_labs_switch() {
        let base = r#"{"model":"anthropic/x","compaction":{"auto":true}}"#.to_string();
        // On: OpenCode's own config decides, an explicit opt-out included.
        assert_eq!(super::with_background(None, Some(&base), true), None, "switch on: the user's env stays as it is");
        let native = r#"{"compaction":{"buffer":500}}"#.to_string();
        assert_eq!(super::with_background(Some(native.clone()), Some(&base), true), Some(native.clone()));
        // Off: OpenCode is told not to write one, over the user's inline config or Koko's own.
        let off: Value = serde_json::from_str(&super::with_background(None, Some(&base), false).unwrap()).unwrap();
        assert_eq!(off, json!({ "model": "anthropic/x", "compaction": { "auto": true, "background": false } }));
        let off: Value = serde_json::from_str(&super::with_background(Some(native), Some(&base), false).unwrap()).unwrap();
        assert_eq!(off, json!({ "compaction": { "buffer": 500, "background": false } }));
        let off: Value = serde_json::from_str(&super::with_background(None, None, false).unwrap()).unwrap();
        assert_eq!(off, json!({ "compaction": { "background": false } }));
        // An inline config Koko can't read is passed on as it is.
        let substituted = r#"{"compaction": {env:COMPACTION}}"#.to_string();
        assert_eq!(super::with_background(None, Some(&substituted), false), None);
        let odd = r#"{"compaction": true}"#.to_string();
        assert_eq!(super::with_background(None, Some(&odd), false), None);
    }

    pub(crate) async fn verify_deny_and_cancel() {
        use super::*;
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut chunk = [0u8; 4096];
                let read = socket.read(&mut chunk).await.unwrap();
                assert!(read > 0);
                bytes.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let length: usize = text[..end]
                        .lines()
                        .find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                        .unwrap_or(0);
                    if bytes.len() >= end + 4 + length {
                        break;
                    }
                }
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await
                .unwrap();
            String::from_utf8(bytes).unwrap()
        });

        let (events, mut rx) = mpsc::channel(8);
        let mut command = crate::test_process::sleep();
        command.arg("30").kill_on_drop(true);
        let session = Arc::new(OpencodeSession {
            http: reqwest::Client::new(),
            base,
            dir: "/tmp".into(),
            child: Mutex::new(command.spawn().unwrap()),
            events,
            state: Mutex::new(State {
                compact_operation: None,
                manual_compaction: false,
                commands: Vec::new(),
                context_windows: HashMap::new(),
                session_id: Some("root".into()),
                model: None,
                coordinator_instructions: None,
                mode: PermissionMode::Supervised,
                parts: HashMap::new(),
                message_roles: HashMap::new(),
                pending_images: HashMap::new(),
                turn_usage: Usage::default(),
                turn_cost: None,
                turn_started: None,
                active: true,
                pending: HashMap::new(),
                current_message_id: None,
                context_overflow: None,
                children: HashMap::new(),
                rule_locks: HashMap::new(),
            }),
        });
        let handle = Handle(session.clone(), std::sync::Mutex::new(None), None);
        session
            .handle_event(&json!({
                "type": "permission.asked",
                "properties": {"id":"per-v1-deny","sessionID":"root","title":"Run ls","type":"bash","metadata":{"command":"ls"}}
            }))
            .await;
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap(),
            Some(DriverEvent::PermissionRequest { .. })
        ));
        handle.respond_permission("per-v1-deny", &ApprovalDecision::Deny { reason: None }).await.unwrap();
        let req = tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        assert!(req.starts_with("POST /session/root/permissions/per-v1-deny"), "{req}");
        assert_eq!(serde_json::from_str::<Value>(req.split("\r\n\r\n").nth(1).unwrap()).unwrap(), json!({"response":"reject"}));
        handle.close().await.unwrap();
        assert!(handle.respond_permission("per-v1-deny", &ApprovalDecision::AllowOnce).await.is_err());
    }
}
