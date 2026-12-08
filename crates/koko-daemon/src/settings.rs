//! settings.json: loaded at startup, replaced atomically on update.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use anyhow::{Context, Result};
use koko_protocol::Settings;
use koko_store::Store;
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
#[error("Change trusted relay machines on this computer")]
pub(crate) struct RelayPolicyDenied;

#[derive(Clone)]
pub struct SettingsStore {
    path: PathBuf,
    current: Arc<RwLock<Settings>>,
    /// Held for each whole write, so writes never interleave and [`SettingsStore::update`] reads what it replaces.
    writer: Arc<Mutex<()>>,
    changed: tokio::sync::broadcast::Sender<Settings>,
    /// Where the stamps of shared-field changes are kept once the daemon attaches its store (S1).
    stamps: Arc<OnceLock<Store>>,
}

impl SettingsStore {
    pub fn load(path: &Path) -> Result<Self> {
        let mut settings = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let s = Settings::default();
                write_atomic(path, &s)?;
                s
            }
            Err(e) => return Err(e.into()),
        };
        validate_network(&mut settings.network)?;
        crate::provider_assets::prepare_existing(&settings);
        Ok(Self {
            path: path.to_path_buf(),
            current: Arc::new(RwLock::new(settings)),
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
        validate_network(&mut settings.network)?;
        validate_orchestration(&settings.orchestration)?;
        settings.compaction.validate().map_err(anyhow::Error::msg)?;
        for (kind, servers) in &settings.coordinator_mcp_servers {
            anyhow::ensure!(
                matches!(
                    kind,
                    koko_protocol::ProviderKind::ClaudeCode
                        | koko_protocol::ProviderKind::Opencode
                        | koko_protocol::ProviderKind::Pi
                        | koko_protocol::ProviderKind::Omp
                ),
                "This harness cannot restrict Coordinator tools. Choose Claude Code, OpenCode, Pi or OMP."
            );
            anyhow::ensure!(
                servers.len() <= 128 && servers.iter().all(|name| koko_drivers::coordinator_mcp::valid_server_name(name) && name != "koko"),
                "Choose valid MCP server names without wildcards and save again."
            );
        }
        if let Some(omp) = settings.providers.get(&koko_protocol::ProviderKind::Omp) {
            for profile in omp.env.get("OMP_PROFILE").into_iter().chain(omp.project_profiles.values()) {
                koko_drivers::omp_profile::normalize(profile)?;
            }
        }
        // Shared accounts and this machine's own account fields follow each other (`accounts_shared`).
        {
            let before = self.current.read().unwrap().clone();
            let store = self.stamps.get();
            let terminal = crate::accounts_shared::terminal_emails(store);
            let repos = crate::accounts_shared::project_repo_keys(store);
            crate::accounts_shared::normalize_with(&before, &mut settings, &terminal, &repos, choice);
        }
        crate::accounts_shared::validate(&settings.accounts_shared)?;
        crate::provider_accounts::validate(&settings)?;
        let _cache_guard = crate::network::list_cache::CACHE_LOCK.lock().unwrap();
        let before = self.current.read().unwrap().clone();
        let store = self.stamps.get();
        if let Some(store) = store
            && !settings.network.keep_network_data
        {
            store.meta_delete_prefix("network.list_cache.")?;
        }
        write_atomic(&self.path, &settings)?;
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

fn validate_network(network: &mut koko_protocol::NetworkSettings) -> Result<()> {
    let Some(relays) = network.trusted_relays.as_mut() else {
        return Ok(());
    };
    anyhow::ensure!(relays.len() <= 64, "At most 64 trusted relay machines may be configured.");
    let mut normalized = Vec::with_capacity(relays.len());
    for raw in relays.iter() {
        let trimmed = raw.trim();
        anyhow::ensure!(
            !trimmed.is_empty() && trimmed.len() <= 128 && trimmed.bytes().all(|b| b.is_ascii_graphic()),
            "Trusted relay machine IDs must be non-empty ASCII identifiers."
        );
        if !normalized.iter().any(|existing| existing == trimmed) {
            normalized.push(trimmed.to_string());
        }
    }
    *relays = normalized;
    Ok(())
}

/// Delegation limits must stay in the ranges the settings screen offers.
fn validate_orchestration(orchestration: &koko_protocol::OrchestrationSettings) -> Result<()> {
    anyhow::ensure!(
        (1..=16).contains(&orchestration.max_active_children),
        "Active agents per thread must be between 1 and 16. Change the value and save again."
    );
    anyhow::ensure!(
        (1..=16).contains(&orchestration.lead_max_children),
        "Active agents per Coordinator must be between 1 and 16. Change the value and save again."
    );
    anyhow::ensure!(
        (1..=4).contains(&orchestration.max_depth),
        "Delegation depth must be between 1 and 4. Change the value and save again."
    );
    orchestration.validate_coordinator().map_err(anyhow::Error::msg)?;
    Ok(())
}

fn write_atomic(path: &Path, settings: &Settings) -> Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(settings)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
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
