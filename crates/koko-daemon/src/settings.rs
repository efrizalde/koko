//! settings.json: loaded at startup, replaced atomically on update.
//!
//! A file the daemon cannot use is rejected with a [`SettingsDiagnosis`] that names the file, the
//! line and column or the field at fault, and the way out ([`recover_settings`]), instead of a raw
//! parser message. The same diagnosis backs `kokod --check-settings`, so it is available while the
//! daemon is down. Diagnosis text never echoes values from the file: parser detail has quoted
//! strings stripped, because provider environment values can sit in the file.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use anyhow::{Context, Result, anyhow};
use koko_protocol::Settings;
use koko_store::Store;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
#[error("Change trusted relay machines on this computer")]
pub(crate) struct RelayPolicyDenied;

#[derive(Clone)]
pub struct SettingsStore {
    path: PathBuf,
    current: Arc<RwLock<Settings>>,
    /// Top-level entries this version does not know, kept exactly as written and put back on every
    /// save, so a newer version's settings survive this one saving something else. They never
    /// enter `Settings`, so they are never logged by value or shared with other machines.
    unknown: Arc<serde_json::Map<String, Value>>,
    /// Held for each whole write, so writes never interleave and [`SettingsStore::update`] reads what it replaces.
    writer: Arc<Mutex<()>>,
    changed: tokio::sync::broadcast::Sender<Settings>,
    /// Where the stamps of shared-field changes are kept once the daemon attaches its store (S1).
    stamps: Arc<OnceLock<Store>>,
}

impl SettingsStore {
    pub fn load(path: &Path) -> Result<Self> {
        let mut unknown = serde_json::Map::new();
        let settings = match std::fs::read_to_string(path) {
            Ok(text) => {
                // One unreadable account record (an older or hand-edited agent entry) is set aside, not allowed
                // to refuse the whole file and push the user toward a reset that loses every account (#422).
                // An entry under a provider name this version does not know is set aside the same way.
                let text = set_aside_unreadable_accounts(path, text);
                let (settings, entries) = parse_and_validate(path, &text).map_err(|diagnosis| anyhow!(diagnosis.render()))?;
                for key in entries.keys() {
                    tracing::warn!(settings = %path.display(), key, "unknown setting kept as written; check for a typo");
                }
                unknown = entries;
                settings
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let s = Settings::default();
                write_atomic(path, &s).with_context(|| format!("create default settings at {}", path.display()))?;
                s
            }
            Err(e) => return Err(anyhow!(io_diagnosis(path, &e).render())),
        };
        crate::provider_assets::prepare_existing(&settings);
        Ok(Self {
            path: path.to_path_buf(),
            current: Arc::new(RwLock::new(settings)),
            unknown: Arc::new(unknown),
            writer: Arc::new(Mutex::new(())),
            changed: tokio::sync::broadcast::channel(32).0,
            stamps: Arc::new(OnceLock::new()),
        })
    }

    /// Stamp every later change of a shared field in `store` (see `settings_share`).
    pub fn attach_stamps(&self, store: Store) {
        let _ = self.stamps.set(store);
    }

    /// The data directory `settings.json` lives in.
    pub fn dir(&self) -> &Path {
        self.path.parent().unwrap_or(Path::new("."))
    }

    pub fn get(&self) -> Settings {
        self.current.read().unwrap().clone()
    }

    pub(crate) fn trusted_relays(&self) -> Option<Vec<String>> {
        self.current.read().unwrap().network.trusted_relays.clone()
    }

    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Settings> {
        self.changed.subscribe()
    }

    /// Tests only: a plain save of a document read earlier could undo a write made since (#378). Production
    /// writers use [`SettingsStore::update`], and client documents go through [`SettingsStore::replace`].
    #[cfg(test)]
    pub fn set(&self, settings: Settings) -> Result<Settings> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        self.write(settings, AccountChoice::Shared)
    }

    #[cfg(test)]
    pub(crate) fn seed_raw_for_test(&self, settings: Settings) {
        *self.current.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = settings;
    }

    /// Change the current settings in place: `change` sees what is saved at that moment, and no other write
    /// lands between that read and this write. `None` from `change` writes nothing. A background writer uses
    /// this so it never overwrites an edit made since it last read the settings.
    pub fn update<T>(&self, change: impl FnOnce(&Settings) -> Option<(Settings, T)>) -> Result<Option<(Settings, T)>> {
        self.update_with(|settings, _| Ok(change(settings)))
    }

    /// [`SettingsStore::update`] for a change that can fail, and that says how its own change of this machine's
    /// default or project accounts reaches the shared values (`AccountChoice`, `Shared` unless `change` says).
    pub fn update_with<T>(
        &self,
        change: impl FnOnce(&Settings, &mut AccountChoice) -> Result<Option<(Settings, T)>>,
    ) -> Result<Option<(Settings, T)>> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut choice = AccountChoice::Shared;
        let Some((next, out)) = change(&self.get(), &mut choice)? else { return Ok(None) };
        Ok(Some((self.write(next, choice)?, out)))
    }

    /// Save a whole document a client sent, against the `base` it was edited from (#378). Every value the client
    /// left as it was in `base` keeps its current value, so a default, name, account or network value that
    /// arrived from another machine (or another writer) since the client read the settings is never undone
    /// ([`merge_document`]). Without a `base` (an older client, `koko settings set`) the document is saved as
    /// sent. Either way the values that have their own RPC keep what is saved ([`keep_owned_fields`]).
    pub fn replace(&self, client: Settings, base: Option<&Settings>, may_change_relay_policy: bool) -> Result<Settings> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = self.get();
        let mut next = match base {
            Some(base) => merge_document(&current, base, client)?,
            None => client,
        };
        keep_owned_fields(&current, &mut next);
        // Older full-document clients omit fields they do not know, even with the owner token.
        if base.is_none() && next.network.trusted_relays.is_none() {
            next.network.trusted_relays = current.network.trusted_relays;
        } else if !may_change_relay_policy && current.network.trusted_relays != next.network.trusted_relays {
            return Err(RelayPolicyDenied.into());
        }
        self.write(next, AccountChoice::Shared)
    }

    fn write(&self, mut settings: Settings, choice: AccountChoice) -> Result<Settings> {
        // A credential a client just typed goes into the secret store; settings keep the reference.
        crate::secret_store::externalize(&mut settings)?;
        validate_core(&mut settings).map_err(|rejected| anyhow!(rejected.message))?;
        // Shared accounts and this machine's own account fields follow each other (`accounts_shared`).
        {
            let before = self.current.read().unwrap().clone();
            let store = self.stamps.get();
            let terminal = crate::accounts_shared::terminal_emails(store);
            let repos = crate::accounts_shared::project_repo_keys(store);
            crate::accounts_shared::normalize_with(&before, &mut settings, &terminal, &repos, choice);
        }
        validate_accounts(&settings).map_err(|rejected| anyhow!(rejected.message))?;
        let _cache_guard = crate::network::list_cache::CACHE_LOCK.lock().unwrap();
        let before = self.current.read().unwrap().clone();
        let store = self.stamps.get();
        if let Some(store) = store
            && !settings.network.keep_network_data
        {
            store.meta_delete_prefix("network.list_cache.")?;
        }
        write_atomic_with_unknown(&self.path, &settings, &self.unknown)?;
        *self.current.write().unwrap() = settings.clone();
        if let Some(store) = store {
            crate::settings_share::note_local_change(store, &before, &settings);
        }
        crate::secret_store::collect_garbage(&settings);
        let _ = self.changed.send(settings.clone());
        Ok(settings)
    }
}

/// How a write's own change of this machine's default or project accounts reaches `accounts_shared`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AccountChoice {
    /// Chosen on this machine by a route that only knows the local fields (an older client, the CLI): every
    /// machine follows it.
    #[default]
    Shared,
    /// A change nobody made for the whole network (a machine's first sign-in, removing the default account):
    /// it stays on this machine, and the shared default and project choices stay as they are.
    LocalOnly,
}

/// `client` three-way merged against `base` (what the client read) and `current` (what is saved now), leaf by
/// leaf on the JSON document: objects recurse, arrays and scalars are leaves. A value the client left as it was in
/// `base` is `current`'s; one it changed is the client's, also when `current` changed it too. A key the client
/// removed is removed, unless `current` changed it meanwhile.
pub fn merge_document(current: &Settings, base: &Settings, client: Settings) -> Result<Settings> {
    let current = serde_json::to_value(current)?;
    let base = serde_json::to_value(base)?;
    let client = serde_json::to_value(client)?;
    let merged = merge_value(Some(&current), Some(&base), Some(client)).unwrap_or_default();
    serde_json::from_value(merged).context("merge the settings with the saved ones")
}

fn merge_value(current: Option<&Value>, base: Option<&Value>, client: Option<Value>) -> Option<Value> {
    if client.as_ref() == base {
        return current.cloned();
    }
    match (client, base, current) {
        (None, _, current) => (current != base).then(|| current.cloned()).flatten(),
        (Some(Value::Object(mut client)), Some(Value::Object(base)), Some(Value::Object(current))) => {
            let mut keys: Vec<String> = client.keys().cloned().collect();
            for key in base.keys().chain(current.keys()) {
                if !keys.contains(key) {
                    keys.push(key.clone());
                }
            }
            let merged = keys
                .into_iter()
                .filter_map(|key| {
                    let theirs = client.remove(&key);
                    merge_value(current.get(&key), base.get(&key), theirs).map(|value| (key, value))
                })
                .collect();
            Some(Value::Object(merged))
        }
        (client, _, _) => client,
    }
}

/// Values with their own RPC (`network.set_enabled`, `network.keep_reachable.set`, `access.exposure.set`) that
/// a whole-document save never changes: those RPCs act on them (listeners, login items, sessions), a plain save
/// would only flip the saved value behind their back.
fn keep_owned_fields(current: &Settings, next: &mut Settings) {
    next.network.enabled = current.network.enabled;
    next.network.configured = current.network.configured;
    next.network.keep_reachable = current.network.keep_reachable;
    next.access.tailscale = current.access.tailscale;
    next.access.tailscale_mode = current.access.tailscale_mode;
    next.access.tailscale_serve_port = current.access.tailscale_serve_port;
}

/// One rejected setting: the field to fix and why, in words safe to show the user. The write path
/// surfaces `message` alone; startup diagnosis names the field too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldRejection {
    pub field: String,
    pub message: String,
}

type ValidateResult = std::result::Result<(), FieldRejection>;

fn reject(field: impl Into<String>, message: impl Into<String>) -> FieldRejection {
    FieldRejection { field: field.into(), message: message.into() }
}

/// Every check a settings document must pass, shared by the write path and startup so a file that
/// cannot be saved cannot silently run either. The write path runs the account checks after its
/// shared-account normalization; startup runs them as saved.
fn validate_settings(settings: &mut Settings) -> ValidateResult {
    validate_core(settings)?;
    validate_accounts(settings)
}

fn validate_core(settings: &mut Settings) -> ValidateResult {
    // Bounded like the prompt that carries it; the desktop caps typing at
    // the same length, so this only trims a hand-edited file or a patch
    // from another machine instead of rejecting the whole document.
    let custom = &mut settings.source_control.custom_writing_style;
    if custom.chars().count() > koko_protocol::CUSTOM_WRITING_STYLE_MAX_CHARS {
        *custom = custom.chars().take(koko_protocol::CUSTOM_WRITING_STYLE_MAX_CHARS).collect();
    }
    validate_network(&mut settings.network)?;
    validate_orchestration(&settings.orchestration)?;
    settings.compaction.validate().map_err(|message| reject("compaction.auto_compact_tokens", message))?;
    validate_coordinator_mcp(settings)?;
    validate_omp_profiles(settings)
}

fn validate_accounts(settings: &Settings) -> ValidateResult {
    crate::accounts_shared::validate(&settings.accounts_shared).map_err(|e| reject("accounts_shared", e.to_string()))?;
    crate::provider_accounts::validate(settings).map_err(|e| reject("providers", e.to_string()))
}

fn validate_coordinator_mcp(settings: &Settings) -> ValidateResult {
    for (kind, servers) in &settings.coordinator_mcp_servers {
        if !matches!(
            kind,
            koko_protocol::ProviderKind::ClaudeCode
                | koko_protocol::ProviderKind::Opencode
                | koko_protocol::ProviderKind::Pi
                | koko_protocol::ProviderKind::Omp
        ) {
            return Err(reject(
                "coordinator_mcp_servers",
                "This harness cannot restrict Coordinator tools. Choose Claude Code, OpenCode, Pi or OMP.",
            ));
        }
        if !(servers.len() <= 128 && servers.iter().all(|name| koko_drivers::coordinator_mcp::valid_server_name(name) && name != "koko")) {
            return Err(reject("coordinator_mcp_servers", "Choose valid MCP server names without wildcards and save again."));
        }
    }
    Ok(())
}

fn validate_omp_profiles(settings: &Settings) -> ValidateResult {
    if let Some(omp) = settings.providers.get(&koko_protocol::ProviderKind::Omp) {
        if let Some(profile) = omp.env.get("OMP_PROFILE") {
            koko_drivers::omp_profile::normalize(profile).map_err(|e| reject("providers.omp.env.OMP_PROFILE", e.to_string()))?;
        }
        for profile in omp.project_profiles.values() {
            koko_drivers::omp_profile::normalize(profile).map_err(|e| reject("providers.omp.project_profiles", e.to_string()))?;
        }
    }
    Ok(())
}

fn validate_network(network: &mut koko_protocol::NetworkSettings) -> ValidateResult {
    let Some(relays) = network.trusted_relays.as_mut() else {
        return Ok(());
    };
    if relays.len() > 64 {
        return Err(reject("network.trusted_relays", "At most 64 trusted relay machines may be configured."));
    }
    let mut normalized = Vec::with_capacity(relays.len());
    for raw in relays.iter() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 128 || !trimmed.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(reject("network.trusted_relays", "Trusted relay machine IDs must be non-empty ASCII identifiers."));
        }
        if !normalized.iter().any(|existing| existing == trimmed) {
            normalized.push(trimmed.to_string());
        }
    }
    *relays = normalized;
    Ok(())
}

/// Delegation limits must stay in the ranges the settings screen offers.
fn validate_orchestration(orchestration: &koko_protocol::OrchestrationSettings) -> ValidateResult {
    if !(1..=16).contains(&orchestration.max_active_children) {
        return Err(reject(
            "orchestration.max_active_children",
            "Active agents per thread must be between 1 and 16. Change the value and save again.",
        ));
    }
    if !(1..=16).contains(&orchestration.lead_max_children) {
        return Err(reject(
            "orchestration.lead_max_children",
            "Active agents per Coordinator must be between 1 and 16. Change the value and save again.",
        ));
    }
    if !(1..=4).contains(&orchestration.max_depth) {
        return Err(reject("orchestration.max_depth", "Delegation depth must be between 1 and 4. Change the value and save again."));
    }
    orchestration.validate_coordinator().map_err(|message| reject("orchestration", message))
}

// ---- Startup diagnosis and recovery ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingsStatus {
    Healthy,
    Missing,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectionKind {
    Syntax,
    InvalidValue,
    Validation,
    Io,
}

/// What is wrong with a settings file, in terms a user can act on. `reason` is plain language;
/// `detail` keeps the parser or validator detail for support, with quoted file contents stripped.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SettingsDiagnosis {
    pub path: String,
    pub status: SettingsStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<RejectionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<usize>,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unknown_keys: Vec<String>,
}

impl SettingsDiagnosis {
    pub fn is_rejected(&self) -> bool {
        self.status == SettingsStatus::Rejected
    }

    fn data_dir(&self) -> String {
        Path::new(&self.path).parent().map(|dir| dir.display().to_string()).unwrap_or_else(|| ".".into())
    }

    /// The user-facing message: what is wrong, where, and the way out.
    pub fn render(&self) -> String {
        let mut out = String::new();
        match self.status {
            SettingsStatus::Healthy => {
                out.push_str(&format!("{} is valid.", self.path));
            }
            SettingsStatus::Missing => {
                out.push_str(&format!("{} does not exist yet. Koko will create it with default settings on first start.", self.path));
            }
            SettingsStatus::Rejected => {
                out.push_str(&format!("Koko cannot start because the settings file {} was rejected.\n{}", self.path, self.reason));
                if let Some(detail) = &self.detail {
                    out.push_str(&format!("\nDetail: {detail}"));
                }
                let dir = self.data_dir();
                if self.kind == Some(RejectionKind::Io) {
                    out.push_str("\nCheck that the file exists and Koko can read it, then start Koko again.");
                } else {
                    out.push_str(&format!(
                        "\nFix the file and start Koko again, or recover: run `koko settings recover --data-dir {dir}` to move the rejected file aside as a timestamped backup and start with default settings. The backup keeps the rejected file unchanged so you can restore or diff it. Provider sign-ins and this machine's identity are stored separately and are not touched."
                    ));
                }
                out.push_str(&format!("\nRun `koko settings check --data-dir {dir}` to see this diagnosis without starting Koko."));
            }
        }
        for key in &self.unknown_keys {
            out.push_str(&format!("\nWarning: unknown setting `{key}` is kept as written. Check for a typo."));
        }
        out
    }
}

fn io_diagnosis(path: &Path, error: &std::io::Error) -> SettingsDiagnosis {
    SettingsDiagnosis {
        path: path.display().to_string(),
        status: SettingsStatus::Rejected,
        kind: Some(RejectionKind::Io),
        field: None,
        line: None,
        column: None,
        reason: format!("Koko could not read the settings file: {error}"),
        detail: None,
        unknown_keys: Vec::new(),
    }
}

/// Diagnose the settings file at `path` without starting the daemon or changing anything.
pub fn diagnose_settings(path: &Path) -> SettingsDiagnosis {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            // Mirror startup: unreadable account records are set aside there, so they do not make the file unusable.
            let (text, aside) = match split_unreadable_accounts(path, &text) {
                Some((stripped, aside)) => (
                    stripped,
                    aside
                        .values()
                        .map(|entry| {
                            entry.get("accounts").and_then(Value::as_object).map_or(0, |a| a.len())
                                + usize::from(entry.get("settings").is_some())
                        })
                        .sum(),
                ),
                None => (text, 0usize),
            };
            match parse_and_validate(path, &text) {
                Ok((_, unknown)) => SettingsDiagnosis {
                    path: path.display().to_string(),
                    status: SettingsStatus::Healthy,
                    kind: None,
                    field: None,
                    line: None,
                    column: None,
                    reason: if aside == 0 {
                        "The settings file is valid.".into()
                    } else {
                        format!(
                            "The settings file is valid. {aside} unreadable record(s) will be set aside at start, kept in {}.",
                            unreadable_accounts_path(path).display()
                        )
                    },
                    detail: None,
                    unknown_keys: unknown.keys().cloned().collect(),
                },
                Err(diagnosis) => *diagnosis,
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => SettingsDiagnosis {
            path: path.display().to_string(),
            status: SettingsStatus::Missing,
            kind: None,
            field: None,
            line: None,
            column: None,
            reason: "No settings file yet; Koko will create one with default settings on first start.".into(),
            detail: None,
            unknown_keys: Vec::new(),
        },
        Err(e) => io_diagnosis(path, &e),
    }
}

/// Settings text without a leading UTF-8 byte order mark. Windows editors add one when a person
/// saves a hand-edited file, and the JSON parser rejects it, so a valid file would refuse to
/// load and push the user toward a reset. The next save writes the file without the mark.
fn without_byte_order_mark(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// Parse and validate settings text. On success returns the settings (network values normalized)
/// and any unknown top-level entries, which are kept as written for forward compatibility but
/// worth a warning, since a typo looks the same.
fn parse_and_validate(path: &Path, text: &str) -> std::result::Result<(Settings, serde_json::Map<String, Value>), Box<SettingsDiagnosis>> {
    let text = without_byte_order_mark(text);
    let rejected = |kind, field, line, column, reason, detail, unknown_keys| {
        Box::new(SettingsDiagnosis {
            path: path.display().to_string(),
            status: SettingsStatus::Rejected,
            kind: Some(kind),
            field,
            line,
            column,
            reason,
            detail,
            unknown_keys,
        })
    };
    let mut settings = match serde_json::from_str::<Settings>(text) {
        Ok(settings) => settings,
        Err(error) => {
            let (line, column) = (Some(error.line()), Some(error.column()));
            let detail = Some(sanitize_detail(&error.to_string()));
            return Err(match serde_json::from_str::<Value>(text) {
                Err(_) => rejected(RejectionKind::Syntax, None, line, column, syntax_reason(&error), detail, Vec::new()),
                Ok(value) => {
                    let unknown_keys = unknown_entries(&value).keys().cloned().collect();
                    let field = attribute_field(&value);
                    let reason = match &field {
                        Some(field) => {
                            format!("The setting `{field}` has an invalid value at line {}, column {}.", error.line(), error.column())
                        }
                        None if !value.is_object() => "The settings file must contain a JSON object of settings.".into(),
                        None => format!("A setting has an invalid value at line {}, column {}.", error.line(), error.column()),
                    };
                    rejected(RejectionKind::InvalidValue, field, line, column, reason, detail, unknown_keys)
                }
            });
        }
    };
    let unknown = serde_json::from_str::<Value>(text).map(|value| unknown_entries(&value)).unwrap_or_default();
    if let Err(rejected_field) = validate_settings(&mut settings) {
        return Err(rejected(
            RejectionKind::Validation,
            Some(rejected_field.field.clone()),
            None,
            None,
            format!("The setting `{}` is invalid: {}", rejected_field.field, rejected_field.message),
            None,
            unknown.keys().cloned().collect(),
        ));
    }
    Ok((settings, unknown))
}

fn syntax_reason(error: &serde_json::Error) -> String {
    let message = error.to_string();
    let plain = if message.contains("EOF while parsing") {
        "the file ends in the middle of a value — it may be truncated"
    } else if message.contains("trailing comma") {
        "a trailing comma is not allowed in JSON"
    } else if message.contains("key must be a string") {
        "object keys must be quoted strings"
    } else if message.contains("control character") {
        "a string contains a character JSON does not allow unescaped"
    } else {
        return format!(
            "The settings file is not valid JSON at line {}, column {}: {}.",
            error.line(),
            error.column(),
            sanitize_detail(&message)
        );
    };
    format!("The settings file is not valid JSON at line {}, column {}: {plain}.", error.line(), error.column())
}

/// Parser detail with quoted contents stripped: serde echoes string values in type errors, and a
/// settings file can hold provider environment values that must not reach an error message.
fn sanitize_detail(message: &str) -> String {
    let mut out = String::with_capacity(message.len());
    let mut chars = message.chars();
    while let Some(c) = chars.next() {
        if c != '"' {
            out.push(c);
            continue;
        }
        out.push('"');
        let mut escaped = false;
        for inner in chars.by_ref() {
            if escaped {
                escaped = false;
            } else if inner == '\\' {
                escaped = true;
            } else if inner == '"' {
                break;
            }
        }
        out.push('…');
        out.push('"');
    }
    if out.chars().count() > 300 {
        out = out.chars().take(300).collect::<String>() + "…";
    }
    out
}

/// The top-level field whose value alone makes the document invalid, if one can be named: each
/// field from the file is tried against the defaults, so the diagnosis can name it without a
/// path-tracking deserializer.
fn attribute_field(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    let defaults = serde_json::to_value(Settings::default()).ok()?;
    let defaults = defaults.as_object()?;
    for (key, field_value) in object {
        let mut candidate = defaults.clone();
        candidate.insert(key.clone(), field_value.clone());
        if serde_json::from_value::<Settings>(Value::Object(candidate)).is_err() {
            return Some(key.clone());
        }
    }
    None
}

/// Top-level entries the settings schema does not know, exactly as written. A newer Koko may have
/// written them, so they survive saves; a typo looks exactly like that, so their keys are reported.
/// Values are never logged or shown: an unknown entry could hold a credential.
fn unknown_entries(value: &Value) -> serde_json::Map<String, Value> {
    let Some(object) = value.as_object() else { return serde_json::Map::new() };
    let schema = serde_json::to_value(schemars::schema_for!(Settings)).unwrap_or_default();
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else { return serde_json::Map::new() };
    object.iter().filter(|(key, _)| !properties.contains_key(*key)).map(|(key, value)| (key.clone(), value.clone())).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum RecoveryOutcome {
    /// The rejected file was moved aside and default settings written.
    Recovered { backup: PathBuf },
    /// The file is valid (or absent): there is nothing to recover.
    NothingToRecover,
    /// Recovery was not confirmed; the file is untouched.
    NotConfirmed(SettingsDiagnosis),
}

/// Move a rejected settings file aside as a timestamped backup and write default settings, but
/// only when `confirmed`. The backup is a rename, so the rejected bytes survive unchanged; it is
/// not `settings.json`, so it is never synced to other machines as a settings change. Credentials
/// and machine identity live outside the settings file and are not touched.
pub fn recover_settings(path: &Path, confirmed: bool) -> Result<RecoveryOutcome> {
    let diagnosis = diagnose_settings(path);
    if !diagnosis.is_rejected() {
        return Ok(RecoveryOutcome::NothingToRecover);
    }
    if !confirmed {
        return Ok(RecoveryOutcome::NotConfirmed(diagnosis));
    }
    let backup = backup_path(path, chrono::Local::now());
    std::fs::rename(path, &backup).with_context(|| format!("move the rejected settings file {} aside", path.display()))?;
    if let Err(error) = write_atomic(path, &Settings::default()) {
        // Put the rejected file back rather than leave the machine with no settings file at all.
        let _ = std::fs::rename(&backup, path);
        return Err(error.context(format!("write default settings to {}; the rejected file was put back", path.display())));
    }
    Ok(RecoveryOutcome::Recovered { backup })
}

fn backup_path(path: &Path, now: chrono::DateTime<chrono::Local>) -> PathBuf {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "settings.json".into());
    let stamp = now.format("%Y%m%d-%H%M%S");
    let mut candidate = path.with_file_name(format!("{name}.rejected-{stamp}"));
    let mut suffix = 2;
    while candidate.exists() {
        candidate = path.with_file_name(format!("{name}.rejected-{stamp}-{suffix}"));
        suffix += 1;
    }
    candidate
}

/// Where account records that could not be read at startup are kept, beside the settings file.
pub(crate) fn unreadable_accounts_path(path: &Path) -> PathBuf {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "settings.json".into());
    path.with_file_name(format!("{name}.unreadable-accounts.json"))
}

/// The settings text with every provider account record that does not read or fails its own rules
/// (`provider_accounts::validate_account`) taken out, together with the default and project
/// choices that point at it, and with every entry under a provider name this version does not
/// know taken out whole. What was taken out is merged into [`unreadable_accounts_path`] first,
/// so nothing is lost when the settings are next saved; each record is logged by provider and id
/// only, never by value. Text that is not a JSON object, or has nothing to set aside, comes back as
/// it was, and a record that cannot be kept aside safely is left in place for the normal diagnosis.
fn set_aside_unreadable_accounts(path: &Path, text: String) -> String {
    let Some((stripped, aside)) = split_unreadable_accounts(path, &text) else { return text };
    if let Err(error) = keep_unreadable_accounts(&unreadable_accounts_path(path), aside) {
        // Without a safe copy, setting the records aside would lose them at the next save: leave
        // the file as it was and let the normal diagnosis explain it.
        tracing::warn!(settings = %path.display(), error = %error, "could not keep unreadable accounts aside; settings left unchanged");
        return text;
    }
    stripped
}

/// The settings text without its unreadable account records and unknown provider entries, and
/// what was taken out grouped by provider, or `None` when there is nothing to set aside. An
/// unknown provider entry is kept whole under `settings`, with its reason under `problems`.
/// Changes nothing on disk.
fn split_unreadable_accounts(path: &Path, text: &str) -> Option<(String, serde_json::Map<String, Value>)> {
    let mut document = serde_json::from_str::<Value>(without_byte_order_mark(text)).ok()?;
    let providers = document.get_mut("providers").and_then(Value::as_object_mut)?;
    let mut aside = serde_json::Map::new();
    let names: Vec<String> = providers.keys().cloned().collect();
    for kind_name in names {
        let Ok(kind) = kind_name.parse::<koko_protocol::ProviderKind>() else {
            // A newer version's provider, or a typo: set the whole entry aside with its reason
            // instead of refusing the file. The value is never logged; it can hold credentials.
            if let Some(raw) = providers.remove(&kind_name) {
                let problem = "This version does not know this provider.";
                tracing::warn!(settings = %path.display(), provider = %kind_name, problem, "unknown provider entry set aside; the other settings load");
                aside.insert(kind_name, serde_json::json!({ "settings": raw, "problems": { "settings": problem } }));
            }
            continue;
        };
        let Some(provider) = providers.get_mut(&kind_name).and_then(Value::as_object_mut) else { continue };
        let Some(accounts) = provider.get_mut("accounts").and_then(Value::as_object_mut) else { continue };
        let unreadable: Vec<(String, String)> = accounts
            .iter()
            .filter_map(|(id, raw)| {
                let problem = match serde_json::from_value::<koko_protocol::ProviderAccount>(raw.clone()) {
                    Err(error) => sanitize_detail(&error.to_string()),
                    Ok(account) => crate::provider_accounts::validate_account(kind, id, &account).err()?.to_string(),
                };
                Some((id.clone(), problem))
            })
            .collect();
        if unreadable.is_empty() {
            continue;
        }
        let mut entry = serde_json::Map::new();
        let mut records = serde_json::Map::new();
        let mut reasons = serde_json::Map::new();
        for (id, problem) in &unreadable {
            if let Some(raw) = accounts.remove(id) {
                records.insert(id.clone(), raw);
            }
            reasons.insert(id.clone(), Value::String(problem.clone()));
            tracing::warn!(settings = %path.display(), provider = %kind_name, account = %id, problem = %problem, "unreadable account set aside; the other accounts load");
        }
        let ids: std::collections::HashSet<&str> = unreadable.iter().map(|(id, _)| id.as_str()).collect();
        if provider.get("default_account").and_then(Value::as_str).is_some_and(|id| ids.contains(id)) {
            entry.insert("default_account".into(), provider.remove("default_account").unwrap_or(Value::Null));
        }
        if let Some(projects) = provider.get_mut("project_accounts").and_then(Value::as_object_mut) {
            let pointing: Vec<String> =
                projects.iter().filter(|(_, id)| id.as_str().is_some_and(|id| ids.contains(id))).map(|(path, _)| path.clone()).collect();
            let mut moved = serde_json::Map::new();
            for project in pointing {
                if let Some(id) = projects.remove(&project) {
                    moved.insert(project, id);
                }
            }
            if !moved.is_empty() {
                entry.insert("project_accounts".into(), Value::Object(moved));
            }
        }
        entry.insert("accounts".into(), Value::Object(records));
        entry.insert("problems".into(), Value::Object(reasons));
        aside.insert(kind_name, Value::Object(entry));
    }
    if aside.is_empty() {
        return None;
    }
    Some((serde_json::to_string_pretty(&document).ok()?, aside))
}

/// Merge `aside` into the file of set-aside records: newer records replace older ones of the same
/// id, and a newer unknown provider entry replaces the older one whole.
fn keep_unreadable_accounts(file: &Path, aside: serde_json::Map<String, Value>) -> Result<()> {
    let mut kept = match std::fs::read_to_string(file) {
        Ok(text) => serde_json::from_str::<Value>(without_byte_order_mark(&text))
            .ok()
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(error) => return Err(error.into()),
    };
    for (kind, entry) in aside {
        let into = kept.entry(kind).or_insert_with(|| Value::Object(Default::default()));
        if !into.is_object() {
            *into = Value::Object(Default::default());
        }
        let into = into.as_object_mut().expect("object");
        for (key, value) in entry.as_object().cloned().unwrap_or_default() {
            match (into.get_mut(&key), value) {
                (Some(Value::Object(existing)), Value::Object(update)) if key != "settings" => existing.extend(update),
                (_, value) => {
                    into.insert(key, value);
                }
            }
        }
    }
    write_durable(file, &serde_json::to_string_pretty(&Value::Object(kept))?)
}

/// Replace `path` with `text` so a crash or power loss leaves the old file or the new one, never
/// an empty or partial one: the temporary file is flushed to disk before the rename makes it
/// visible, and the containing directory is synced after, where the platform supports it.
fn write_durable(path: &Path, text: &str) -> Result<()> {
    write_durable_flushing(path, text, |file| file.sync_all())
}

fn write_durable_flushing(path: &Path, text: &str, flush: impl FnOnce(&std::fs::File) -> std::io::Result<()>) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(text.as_bytes())?;
        flush(&file)?;
    }
    std::fs::rename(&tmp, path)?;
    sync_dir(path);
    Ok(())
}

#[cfg(unix)]
fn sync_dir(path: &Path) {
    // Best effort: a directory that cannot be synced does not fail the save.
    if let Some(dir) = path.parent()
        && let Ok(dir) = std::fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_dir(_path: &Path) {}

fn write_atomic(path: &Path, settings: &Settings) -> Result<()> {
    write_atomic_with_unknown(path, settings, &serde_json::Map::new())
}

/// Write `settings` with the unknown top-level entries put back exactly as they were read, so
/// saving a known setting never deletes a newer version's. A known key always wins its own name.
fn write_atomic_with_unknown(path: &Path, settings: &Settings, unknown: &serde_json::Map<String, Value>) -> Result<()> {
    let mut document = serde_json::to_value(settings)?;
    if let Some(object) = document.as_object_mut() {
        for (key, value) in unknown {
            object.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    write_durable(path, &serde_json::to_string_pretty(&document)?)
}

/// Profile overrides use the registered project, never a temporary worktree cwd.
/// Supply the effective OMP environment to discovery, imports and process spawn.
pub fn provider_settings(
    settings: &Settings,
    kind: koko_protocol::ProviderKind,
    project_path: Option<&str>,
) -> koko_protocol::ProviderSettings {
    let mut provider = settings.providers.get(&kind).cloned().unwrap_or_default();
    if kind == koko_protocol::ProviderKind::Omp
        && let Some(profile) = project_path.and_then(|path| provider.project_profiles.get(path))
    {
        provider.env.insert("OMP_PROFILE".into(), profile.trim().into());
    }
    let instance = crate::provider_accounts::resolve(&provider, project_path, None);
    // Settings are validated before persistence. Legacy defaults stay unchanged.
    if let Ok(env) = crate::provider_accounts::environment(&provider, kind, &instance) {
        provider.env = env;
    }
    provider
}

#[cfg(test)]
mod durable_write_tests {
    use super::*;

    #[test]
    fn the_temporary_file_is_flushed_before_the_rename() {
        let dir = std::env::temp_dir().join(format!("koko-settings-durable-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, "old").unwrap();
        let tmp = path.with_extension("json.tmp");
        // At flush time the new text is whole in the temporary file and the old file is still
        // the visible one, so the rename is what publishes already flushed bytes.
        write_durable_flushing(&path, "new", |_file| {
            assert_eq!(std::fs::read_to_string(&tmp).unwrap(), "new");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
            Ok(())
        })
        .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        assert!(!tmp.exists(), "the temporary file became the settings file");
        // A failed flush fails the save and leaves the old file in place.
        let error = write_durable_flushing(&path, "newer", |_file| Err(std::io::Error::other("flush failed"))).unwrap_err();
        assert!(error.to_string().contains("flush failed"), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod orchestration_tests {
    use super::*;

    #[test]
    fn orchestration_limits_are_range_checked_on_update() {
        let dir = std::env::temp_dir().join(format!("koko-settings-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::load(&dir.join("settings.json")).unwrap();
        let mut settings = store.get();
        for (children, depth) in [(0, 2), (17, 2), (4, 0), (4, 5)] {
            settings.orchestration.max_active_children = children;
            settings.orchestration.max_depth = depth;
            let error = store.set(settings.clone()).unwrap_err().to_string();
            assert!(error.contains("between"), "{error}");
        }
        settings.orchestration.max_active_children = 4;
        settings.orchestration.max_depth = 2;
        for lead in [0, 17] {
            settings.orchestration.lead_max_children = lead;
            let error = store.set(settings.clone()).unwrap_err().to_string();
            assert!(error.contains("Coordinator must be between 1 and 16"), "{error}");
        }
        settings.orchestration.lead_max_children = 6;
        assert_eq!(store.get().orchestration, koko_protocol::OrchestrationSettings::default(), "rejected updates change nothing");
        settings.orchestration.max_active_children = 16;
        settings.orchestration.max_depth = 4;
        settings.orchestration.lead_max_children = 16;
        let saved = store.set(settings).unwrap().orchestration;
        assert_eq!((saved.max_active_children, saved.lead_max_children), (16, 16));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;
    use koko_protocol::ProviderKind;

    #[test]
    fn project_profile_overrides_global_env_including_explicit_default() {
        let mut settings = Settings::default();
        let omp = settings.providers.entry(ProviderKind::Omp).or_default();
        omp.env.insert("OMP_PROFILE".into(), "global".into());
        omp.env.insert("PI_PROFILE".into(), "legacy".into());
        omp.project_profiles.insert("/projects/work".into(), "work".into());
        omp.project_profiles.insert("/projects/default".into(), "".into());
        assert_eq!(provider_settings(&settings, ProviderKind::Omp, Some("/projects/work")).env["OMP_PROFILE"], "work");
        assert_eq!(provider_settings(&settings, ProviderKind::Omp, Some("/projects/default")).env["OMP_PROFILE"], "");
        assert_eq!(provider_settings(&settings, ProviderKind::Omp, Some("/projects/else")).env["OMP_PROFILE"], "global");
        assert_eq!(provider_settings(&settings, ProviderKind::Omp, None).env["OMP_PROFILE"], "global");
        assert!(provider_settings(&settings, ProviderKind::Pi, Some("/projects/work")).env.is_empty());
    }

    #[test]
    fn coordinator_mcp_defaults_off_round_trips_and_rejects_globs() {
        let dir = std::env::temp_dir().join(format!("koko-mcp-settings-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let store = SettingsStore::load(&path).unwrap();
        let mut settings = store.get();
        assert!(settings.coordinator_mcp_servers.is_empty());
        settings.coordinator_mcp_servers.insert(koko_protocol::ProviderKind::Omp, vec!["memory".into()]);
        store.set(settings.clone()).unwrap();
        assert_eq!(SettingsStore::load(&path).unwrap().get().coordinator_mcp_servers, settings.coordinator_mcp_servers);
        settings.coordinator_mcp_servers.insert(koko_protocol::ProviderKind::Omp, vec!["*".into()]);
        assert!(store.set(settings).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod replace_tests {
    use super::*;
    use koko_protocol::{AccountProfile, ProviderAccount, ProviderKind};

    fn account(name: &str, email: &str, dir: &Path) -> ProviderAccount {
        ProviderAccount {
            name: name.into(),
            directory: dir.join(name).to_string_lossy().into_owned(),
            color: Some("blue".into()),
            email: Some(email.into()),
            plan: None,
            acp: None,
        }
    }

    /// #378: a client that read the settings, then saved its whole document after a sync (or another writer)
    /// changed the accounts, keeps what arrived meanwhile and changes only what it changed.
    #[test]
    fn a_whole_document_save_never_undoes_accounts_that_arrived_meanwhile() {
        let dir = std::env::temp_dir().join(format!("koko-settings-replace-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::load(&dir.join("settings.json")).unwrap();
        let mut settings = store.get();
        let claude = settings.providers.entry(ProviderKind::ClaudeCode).or_default();
        claude.accounts.insert("w1".into(), account("Work", "work@example.com", &dir));
        claude.accounts.insert("p1".into(), account("Personal", "me@home.org", &dir));
        claude.default_account = Some("p1".into());
        store.set(settings).unwrap();
        // The client reads the settings...
        let base = store.get();
        assert_eq!(base.accounts_shared.defaults[&ProviderKind::ClaudeCode], "claude-code:me@home.org");
        // ...meanwhile another machine's sync makes Work the default and renames it, and a sign-in adds an account.
        store
            .update(|current| {
                let mut next = current.clone();
                next.accounts_shared.defaults.insert(ProviderKind::ClaudeCode, "claude-code:work@example.com".into());
                next.accounts_shared.profiles.insert(
                    "claude-code:work@example.com".into(),
                    AccountProfile { name: "Office".into(), color: Some("blue".into()), manual_only: false },
                );
                next.providers
                    .get_mut(&ProviderKind::ClaudeCode)
                    .unwrap()
                    .accounts
                    .insert("n1".into(), account("New", "new@example.com", &dir));
                next.providers
                    .entry(ProviderKind::Codex)
                    .or_default()
                    .accounts
                    .insert("c1".into(), account("Codex", "c@example.com", &dir));
                Some((next, ()))
            })
            .unwrap();
        assert_eq!(store.get().providers[&ProviderKind::ClaudeCode].default_account.as_deref(), Some("w1"));
        // ...and the client saves an unrelated change with the whole document it read.
        let mut client = base.clone();
        client.generate_titles = !base.generate_titles;
        let saved = store.replace(client.clone(), Some(&base), true).unwrap();
        assert_eq!(saved.generate_titles, client.generate_titles, "the client's own change lands");
        assert_eq!(saved.accounts_shared.defaults[&ProviderKind::ClaudeCode], "claude-code:work@example.com", "the synced default stays");
        assert_eq!(saved.accounts_shared.profiles["claude-code:work@example.com"].name, "Office");
        let claude = &saved.providers[&ProviderKind::ClaudeCode];
        assert_eq!(claude.default_account.as_deref(), Some("w1"));
        assert_eq!(claude.accounts["w1"].name, "Office");
        assert!(claude.accounts.contains_key("n1"), "an account added meanwhile stays");
        assert!(saved.providers[&ProviderKind::Codex].accounts.contains_key("c1"), "so does a harness set up meanwhile");

        // What the client did change is the client's: here, Personal is the default again and New is removed.
        let base = store.get();
        let mut client = base.clone();
        client.accounts_shared.defaults.insert(ProviderKind::ClaudeCode, "claude-code:me@home.org".into());
        client.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().accounts.remove("n1");
        let saved = store.replace(client, Some(&base), true).unwrap();
        assert_eq!(saved.providers[&ProviderKind::ClaudeCode].default_account.as_deref(), Some("p1"));
        assert!(!saved.providers[&ProviderKind::ClaudeCode].accounts.contains_key("n1"));

        // Without a base (an older client) the document is saved as sent, as before.
        let stale = base.clone();
        let saved = store.replace(stale, None, true).unwrap();
        assert!(saved.providers[&ProviderKind::ClaudeCode].accounts.contains_key("n1"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// #378 beyond accounts: any value a stale client didn't touch keeps what was saved meanwhile, and what the
    /// client did change is the client's, also when the saved value changed too.
    #[test]
    fn a_stale_document_keeps_newer_values_and_the_clients_edit_wins_a_conflict() {
        let dir = std::env::temp_dir().join(format!("koko-settings-merge-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::load(&dir.join("settings.json")).unwrap();
        let base = store.get();
        store
            .update(|current| {
                let mut next = current.clone();
                next.network.keep_network_data = !current.network.keep_network_data;
                next.network.port = 4321;
                next.preview_allowed_folders.push("/granted/meanwhile".into());
                next.computer_use.always_allowed_apps.push("Calculator".into());
                next.notifications = !current.notifications;
                Some((next, ()))
            })
            .unwrap();
        let mut client = base.clone();
        client.generate_titles = !base.generate_titles;
        client.notifications = base.notifications; // unchanged by the client: the saved value stays
        let saved = store.replace(client.clone(), Some(&base), true).unwrap();
        assert_eq!(saved.generate_titles, client.generate_titles, "the client's own change lands");
        assert_eq!(saved.network.keep_network_data, !base.network.keep_network_data, "a newer network value stays");
        assert_eq!(saved.network.port, 4321);
        assert_eq!(saved.preview_allowed_folders, vec!["/granted/meanwhile".to_string()], "a grant made meanwhile stays");
        assert_eq!(saved.computer_use.always_allowed_apps, vec!["Calculator".to_string()]);
        assert_eq!(saved.notifications, !base.notifications);

        // Both changed the same value: the client's edit wins.
        let base = store.get();
        store
            .update(|current| {
                let mut next = current.clone();
                next.network.port = 5555;
                Some((next, ()))
            })
            .unwrap();
        let mut client = base.clone();
        client.network.port = 6666;
        assert_eq!(store.replace(client, Some(&base), true).unwrap().network.port, 6666);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The switches with their own RPC never change through a whole-document save, with or without a base.
    #[test]
    fn a_whole_document_save_never_flips_the_switches_that_have_their_own_rpc() {
        let dir = std::env::temp_dir().join(format!("koko-settings-owned-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::load(&dir.join("settings.json")).unwrap();
        let base = store.get();
        // `network.set_enabled`, `network.keep_reachable.set` and `access.exposure.set` saved new values...
        store
            .update(|current| {
                let mut next = current.clone();
                next.network.enabled = true;
                next.network.configured = true;
                next.network.keep_reachable = !current.network.keep_reachable;
                next.access.tailscale = true;
                next.access.tailscale_mode = koko_protocol::TailscaleAccessMode::MagicDnsHttps;
                next.access.tailscale_serve_port = Some(8443);
                Some((next, ()))
            })
            .unwrap();
        let owned = |s: &Settings| {
            (
                s.network.enabled,
                s.network.configured,
                s.network.keep_reachable,
                s.access.tailscale,
                s.access.tailscale_mode,
                s.access.tailscale_serve_port,
            )
        };
        let expected = owned(&store.get());
        // ...a stale document (an older client, `koko settings set`) sends the old ones, or flips them itself.
        let mut flipped = base.clone();
        flipped.network.enabled = false;
        flipped.network.keep_reachable = !expected.2;
        flipped.access.tailscale = false;
        flipped.access.tailscale_mode = koko_protocol::TailscaleAccessMode::TailscaleIpWs;
        flipped.access.tailscale_serve_port = None;
        for (client, base) in [(base.clone(), None), (base.clone(), Some(&base)), (flipped, Some(&base))] {
            assert_eq!(owned(&store.replace(client, base, true).unwrap()), expected);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_the_local_owner_can_change_the_relay_policy() {
        let dir = crate::network::testutil::TempDir::new("relay-policy");
        let path = dir.path().join("settings.json");
        let store = SettingsStore::load(&path).unwrap();
        let base = store.get();
        let mut client = base.clone();
        client.network.trusted_relays = Some(vec![" a ".into(), "a".into()]);
        assert!(store.replace(client.clone(), Some(&base), false).unwrap_err().is::<RelayPolicyDenied>());
        let restricted = store.replace(client, Some(&base), true).unwrap();
        assert_eq!(restricted.network.trusted_relays, Some(vec!["a".into()]));

        let mut clear = restricted.clone();
        clear.network.trusted_relays = None;
        assert!(store.replace(clear.clone(), Some(&restricted), false).unwrap_err().is::<RelayPolicyDenied>());
        for owner in [false, true] {
            let saved = store.replace(base.clone(), None, owner).unwrap();
            assert_eq!(saved.network.trusted_relays, restricted.network.trusted_relays);
        }
        assert_eq!(SettingsStore::load(&path).unwrap().trusted_relays(), restricted.network.trusted_relays);
        assert!(store.replace(clear, Some(&restricted), true).unwrap().network.trusted_relays.is_none());
    }

    /// The background writers read and save under the settings lock: concurrent ones never drop each other's change.
    #[test]
    fn concurrent_writers_never_lose_a_change() {
        let dir = std::env::temp_dir().join(format!("koko-settings-race-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::load(&dir.join("settings.json")).unwrap();
        let start = Arc::new(std::sync::Barrier::new(16));
        let writers: Vec<_> = (0..16)
            .map(|n| {
                let (store, start) = (store.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    if n % 2 == 0 {
                        crate::previews::persist_grant(&store, Path::new(&format!("/grant/{n}"))).unwrap();
                    } else {
                        // A client save, edited from a document read before every other write.
                        let base = Settings::default();
                        let mut client = base.clone();
                        client.computer_use.always_allowed_apps = vec![format!("app{n}")];
                        store.replace(client, Some(&base), true).unwrap();
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let saved = store.get();
        let grants: Vec<String> = (0..16).step_by(2).map(|n| format!("/grant/{n}")).collect();
        for grant in &grants {
            assert!(saved.preview_allowed_folders.contains(grant), "{grant} was lost: {:?}", saved.preview_allowed_folders);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod diagnosis_tests {
    use super::*;

    fn temp_settings(text: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("koko-settings-diagnosis-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, text).unwrap();
        (dir, path)
    }

    fn default_json() -> Value {
        serde_json::to_value(Settings::default()).unwrap()
    }

    #[test]
    fn a_syntax_error_names_the_file_line_and_column() {
        let (dir, path) = temp_settings("{\n  \"network\": {\n    \"port\": 4173,\n  }\n}");
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Rejected);
        assert_eq!(diagnosis.kind, Some(RejectionKind::Syntax));
        assert!(diagnosis.line.is_some() && diagnosis.column.is_some(), "{diagnosis:?}");
        let rendered = diagnosis.render();
        assert!(rendered.contains(&path.display().to_string()), "{rendered}");
        assert!(rendered.contains("line"), "{rendered}");
        assert!(rendered.contains("koko settings recover"), "{rendered}");
        assert!(rendered.contains("koko settings check"), "{rendered}");
        // Startup fails with the same message, and the file is left alone.
        let error = SettingsStore::load(&path).err().unwrap().to_string();
        assert!(error.contains("was rejected"), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\n  \"network\": {\n    \"port\": 4173,\n  }\n}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_invalid_field_value_names_the_field_and_never_echoes_the_value() {
        let mut json = default_json();
        json["network"]["port"] = Value::String("sk-test-secret-value".into());
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.kind, Some(RejectionKind::InvalidValue));
        assert_eq!(diagnosis.field.as_deref(), Some("network"), "{diagnosis:?}");
        assert!(diagnosis.line.is_some(), "{diagnosis:?}");
        let rendered = diagnosis.render();
        assert!(!rendered.contains("sk-test-secret-value"), "the value must not be echoed: {rendered}");
        assert!(rendered.contains("expected u16"), "the parser detail stays available: {rendered}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unknown_enum_variant_names_the_field() {
        let mut json = default_json();
        json["default_provider"] = Value::String("bogus-provider".into());
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.kind, Some(RejectionKind::InvalidValue));
        assert_eq!(diagnosis.field.as_deref(), Some("default_provider"), "{diagnosis:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_validation_failure_names_the_field_and_reason() {
        let mut json = default_json();
        json["network"]["trusted_relays"] = serde_json::json!(["bad id"]);
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.kind, Some(RejectionKind::Validation));
        assert_eq!(diagnosis.field.as_deref(), Some("network.trusted_relays"), "{diagnosis:?}");
        assert!(diagnosis.reason.contains("ASCII identifiers"), "{}", diagnosis.reason);
        std::fs::remove_dir_all(&dir).unwrap();

        let mut json = default_json();
        json["orchestration"]["max_active_children"] = serde_json::json!(99);
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.kind, Some(RejectionKind::Validation));
        assert_eq!(diagnosis.field.as_deref(), Some("orchestration.max_active_children"), "{diagnosis:?}");
        assert!(SettingsStore::load(&path).is_err(), "startup rejects what the write path rejects");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unknown_top_level_key_warns_but_still_loads() {
        let mut json = default_json();
        json["netwrok"] = serde_json::json!({ "port": 1 });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Healthy);
        assert_eq!(diagnosis.unknown_keys, vec!["netwrok".to_string()]);
        assert!(diagnosis.render().contains("unknown setting `netwrok`"), "{}", diagnosis.render());
        assert!(SettingsStore::load(&path).is_ok(), "unknown keys stay forward-compatible");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A newer version's top-level setting is reported, kept exactly as written through saves of
    /// other settings, and its value is never echoed in the diagnosis.
    #[test]
    fn an_unknown_top_level_key_survives_saving_another_setting() {
        let mut json = default_json();
        json["future_setting"] = serde_json::json!({ "nested": [1, "two", { "token": "sk-test-secret-value" }], "on": true });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Healthy, "{diagnosis:?}");
        assert_eq!(diagnosis.unknown_keys, vec!["future_setting".to_string()]);
        assert!(!diagnosis.render().contains("sk-test-secret-value"), "{}", diagnosis.render());

        let store = SettingsStore::load(&path).unwrap();
        let mut settings = store.get();
        settings.notifications = !settings.notifications;
        store.set(settings).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["future_setting"], json["future_setting"], "the unknown entry is unchanged after a save");

        // And again after a reload and another save, through the client document path too.
        let store = SettingsStore::load(&path).unwrap();
        let base = store.get();
        let mut client = base.clone();
        client.generate_titles = !base.generate_titles;
        store.replace(client, Some(&base), true).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["future_setting"], json["future_setting"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// One entry under a provider name this version does not know is set aside whole with its
    /// reason; the known providers and settings load, and a later save loses nothing.
    #[test]
    fn an_unknown_provider_entry_is_set_aside_and_the_rest_load() {
        let good_dir = std::env::temp_dir().join("koko-good-agent");
        let mut json = default_json();
        json["providers"] = serde_json::json!({
            "codex": { "accounts": { "good": { "name": "Work", "directory": good_dir } }, "default_account": "good" },
            "future-harness": {
                "accounts": { "a1": { "name": "Later", "directory": good_dir } },
                "model": "future-model",
                "env": { "TOKEN": "sk-test-secret-value" }
            },
            "codxe": "hand-edited junk"
        });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let aside = unreadable_accounts_path(&path);

        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Healthy, "{diagnosis:?}");
        assert!(diagnosis.reason.contains("2 unreadable record"), "{}", diagnosis.reason);
        assert!(!diagnosis.render().contains("sk-test-secret-value"), "{}", diagnosis.render());
        assert!(!aside.exists(), "the check changes nothing");

        let store = SettingsStore::load(&path).unwrap();
        let codex = store.get().providers[&koko_protocol::ProviderKind::Codex].clone();
        assert_eq!(codex.accounts.keys().collect::<Vec<_>>(), ["good"]);
        assert_eq!(codex.default_account.as_deref(), Some("good"));

        let kept: Value = serde_json::from_str(&std::fs::read_to_string(&aside).unwrap()).unwrap();
        assert_eq!(kept["future-harness"]["settings"], json["providers"]["future-harness"]);
        assert_eq!(kept["codxe"]["settings"], "hand-edited junk");
        for provider in ["future-harness", "codxe"] {
            let problem = kept[provider]["problems"]["settings"].as_str().unwrap();
            assert!(problem.contains("does not know this provider"), "{problem}");
            assert!(!problem.contains("sk-test"), "{problem}");
        }

        // Saving drops the unknown entries from the settings file only; the aside copy stays.
        let mut settings = store.get();
        settings.notifications = !settings.notifications;
        store.set(settings).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved["providers"].get("future-harness").is_none());
        assert!(saved["providers"].get("codxe").is_none());
        assert!(saved["providers"]["codex"]["accounts"].get("good").is_some());
        let kept: Value = serde_json::from_str(&std::fs::read_to_string(&aside).unwrap()).unwrap();
        assert_eq!(kept["future-harness"]["settings"], json["providers"]["future-harness"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_healthy_file_produces_no_warning() {
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&default_json()).unwrap());
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Healthy);
        assert!(diagnosis.unknown_keys.is_empty(), "{diagnosis:?}");
        assert_eq!(diagnosis.render(), format!("{} is valid.", path.display()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A settings file saved by a Windows editor carries a byte order mark. It is still the
    /// same settings, so diagnosis and startup accept it, including the set-aside pass for an
    /// entry this version cannot read.
    #[test]
    fn a_byte_order_mark_does_not_reject_the_settings_file() {
        let text = format!("\u{feff}{}", serde_json::to_string_pretty(&default_json()).unwrap());
        let (dir, path) = temp_settings(&text);
        assert_eq!(diagnose_settings(&path).status, SettingsStatus::Healthy);
        assert_eq!(SettingsStore::load(&path).unwrap().get(), Settings::default());
        std::fs::remove_dir_all(&dir).unwrap();

        let mut json = default_json();
        json["providers"] = serde_json::json!({ "future-harness": { "accounts": {}, "model": "future-model" } });
        let text = format!("\u{feff}{}", serde_json::to_string_pretty(&json).unwrap());
        let (dir, path) = temp_settings(&text);
        assert_eq!(diagnose_settings(&path).status, SettingsStatus::Healthy);
        assert!(SettingsStore::load(&path).is_ok(), "the unknown entry is set aside, mark or not");
        assert!(unreadable_accounts_path(&path).exists(), "the set-aside copy was kept");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backup_and_reset_preserves_the_rejected_bytes_and_starts_on_defaults() {
        let rejected = "{\n  \"network\": {\n    \"port\": 4173,\n  }\n}";
        let (dir, path) = temp_settings(rejected);
        let outcome = recover_settings(&path, true).unwrap();
        let RecoveryOutcome::Recovered { backup } = outcome else { panic!("expected recovery, got {outcome:?}") };
        assert!(backup.file_name().unwrap().to_string_lossy().contains(".rejected-"), "{backup:?}");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), rejected, "the backup is byte-for-byte");
        assert_eq!(SettingsStore::load(&path).unwrap().get(), Settings::default(), "defaults are in place");
        assert_eq!(diagnose_settings(&path).status, SettingsStatus::Healthy);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn declining_recovery_leaves_the_file_untouched() {
        let rejected = "{ not json";
        let (dir, path) = temp_settings(rejected);
        let outcome = recover_settings(&path, false).unwrap();
        let RecoveryOutcome::NotConfirmed(diagnosis) = outcome else { panic!("expected refusal, got {outcome:?}") };
        assert!(diagnosis.is_rejected());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), rejected);
        let siblings: Vec<_> = std::fs::read_dir(&dir).unwrap().collect();
        assert_eq!(siblings.len(), 1, "no backup was made");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovery_of_a_healthy_or_missing_file_does_nothing() {
        let healthy = serde_json::to_string_pretty(&default_json()).unwrap();
        let (dir, path) = temp_settings(&healthy);
        assert_eq!(recover_settings(&path, true).unwrap(), RecoveryOutcome::NothingToRecover);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), healthy);
        std::fs::remove_dir_all(&dir).unwrap();

        let dir = std::env::temp_dir().join(format!("koko-settings-diagnosis-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        assert_eq!(diagnose_settings(&path).status, SettingsStatus::Missing);
        assert_eq!(recover_settings(&path, true).unwrap(), RecoveryOutcome::NothingToRecover);
        assert!(!path.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn parser_detail_keeps_names_but_strips_quoted_values() {
        let detail = sanitize_detail("invalid type: string \"hunter2\", expected u16 at line 3 column 9");
        assert_eq!(detail, "invalid type: string \"…\", expected u16 at line 3 column 9");
        let detail = sanitize_detail("unknown variant `bogus`, expected `stable` at line 1 column 2");
        assert!(detail.contains("`bogus`"), "{detail}");
    }

    /// #422: an ACP agent record missing fields (an older or hand-registered install) used to refuse the
    /// whole file. It is now set aside with the choices that point at it, the other accounts load, and
    /// the record is kept beside the settings so the next save loses nothing.
    #[test]
    fn one_unreadable_agent_record_is_set_aside_and_the_rest_load() {
        let good_dir = std::env::temp_dir().join("koko-good-agent");
        let mut json = default_json();
        json["providers"] = serde_json::json!({
            "acp": {
                "accounts": {
                    "good": { "name": "Goose", "directory": good_dir, "acp": { "source": "local", "program": "goose" } },
                    "broken": { "name": "Old", "directory": good_dir, "acp": { "args": ["--x"], "env": { "TOKEN": "sk-test-secret-value" } } }
                },
                "default_account": "broken",
                "project_accounts": { "/work/a": "broken", "/work/b": "good" }
            }
        });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let aside = unreadable_accounts_path(&path);

        // The check mirrors startup and changes nothing.
        let diagnosis = diagnose_settings(&path);
        assert_eq!(diagnosis.status, SettingsStatus::Healthy, "{diagnosis:?}");
        assert!(diagnosis.reason.contains("1 unreadable record"), "{}", diagnosis.reason);
        assert!(!aside.exists());

        let store = SettingsStore::load(&path).unwrap();
        let acp = store.get().providers[&koko_protocol::ProviderKind::Acp].clone();
        assert_eq!(acp.accounts.keys().collect::<Vec<_>>(), ["good"]);
        assert_eq!(acp.default_account, None);
        assert_eq!(acp.project_accounts.into_iter().collect::<Vec<_>>(), [("/work/b".to_string(), "good".to_string())]);

        let kept: Value = serde_json::from_str(&std::fs::read_to_string(&aside).unwrap()).unwrap();
        assert_eq!(kept["acp"]["accounts"]["broken"]["acp"]["env"]["TOKEN"], "sk-test-secret-value");
        assert_eq!(kept["acp"]["default_account"], "broken");
        assert_eq!(kept["acp"]["project_accounts"]["/work/a"], "broken");
        let problem = kept["acp"]["problems"]["broken"].as_str().unwrap();
        assert!(!problem.contains("sk-test"), "{problem}");
        // The settings file itself is untouched until the next save.
        assert!(std::fs::read_to_string(&path).unwrap().contains("broken"));

        // Loading again (the record still unreadable) keeps one copy, merged, not a second file.
        SettingsStore::load(&path).unwrap();
        let again: Value = serde_json::from_str(&std::fs::read_to_string(&aside).unwrap()).unwrap();
        assert_eq!(again["acp"]["accounts"].as_object().unwrap().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// #422: a hand-registered record that only lacks the audit fields (where the program came
    /// from, registry id and version) loads as a local command. It is not set aside, and a
    /// truly unreadable record beside it still does not take the rest down.
    #[test]
    fn a_record_missing_only_audit_fields_loads_as_a_local_command() {
        let good_dir = std::env::temp_dir().join("koko-good-agent");
        let mut json = default_json();
        json["providers"] = serde_json::json!({
            "acp": {
                "accounts": {
                    "hand": { "name": "Hand", "directory": good_dir, "acp": { "program": "goose" } },
                    "broken": { "name": "Old", "directory": good_dir, "acp": { "args": ["--x"] } }
                }
            }
        });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let store = SettingsStore::load(&path).unwrap();
        let acp = store.get().providers[&koko_protocol::ProviderKind::Acp].clone();
        assert_eq!(acp.accounts.keys().collect::<Vec<_>>(), ["hand"]);
        let agent = acp.accounts["hand"].acp.as_ref().unwrap();
        assert_eq!(agent.source, koko_protocol::AcpAgentSource::Local);
        assert_eq!(agent.registry_id, None);
        assert_eq!(agent.version, None);
        let kept: Value = serde_json::from_str(&std::fs::read_to_string(unreadable_accounts_path(&path)).unwrap()).unwrap();
        assert_eq!(kept["acp"]["accounts"].as_object().unwrap().keys().collect::<Vec<_>>(), ["broken"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_record_failing_its_own_rules_is_set_aside_and_healthy_files_write_nothing_aside() {
        let mut json = default_json();
        json["providers"] = serde_json::json!({
            "codex": { "accounts": { "rel": { "name": "Relative", "directory": "not/absolute" } } }
        });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        let store = SettingsStore::load(&path).unwrap();
        assert!(store.get().providers[&koko_protocol::ProviderKind::Codex].accounts.is_empty());
        assert!(unreadable_accounts_path(&path).exists());
        std::fs::remove_dir_all(dir).unwrap();

        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&default_json()).unwrap());
        SettingsStore::load(&path).unwrap();
        assert!(!unreadable_accounts_path(&path).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn other_invalid_settings_are_still_refused_after_setting_accounts_aside() {
        let mut json = default_json();
        json["network"]["port"] = Value::String("nope".into());
        json["providers"] = serde_json::json!({ "acp": { "accounts": { "broken": { "name": "Old" } } } });
        let (dir, path) = temp_settings(&serde_json::to_string_pretty(&json).unwrap());
        assert_eq!(diagnose_settings(&path).status, SettingsStatus::Rejected);
        assert!(SettingsStore::load(&path).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
