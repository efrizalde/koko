use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_drivers::registry::DriverRegistry;
use koko_protocol::{ProviderStatus, ThreadEvent};
use koko_store::Store;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, broadcast};
use tokio_util::sync::CancellationToken;

use crate::access::Pairing;
use crate::config::Paths;
use crate::orchestrator::Orchestrator;
use crate::settings::SettingsStore;
use crate::terminal::TerminalManager;

#[derive(Clone)]
pub struct AppState {
    pub inner: Arc<Inner>,
}

pub struct Inner {
    pub paths: Paths,
    pub store: Store,
    pub drivers: DriverRegistry,
    pub events: crate::bounded_broadcast::Sender<ThreadEvent>,
    pub orchestrator: Orchestrator,
    pub native_tools: crate::native_tools_mcp::NativeToolsGateway,
    pub terminals: TerminalManager,
    pub file_indexes: crate::files::FileIndexCache,
    /// Briefly cached directory listings for `files.list`, re-checked on delivery.
    pub dir_listings: crate::files::DirListingCache,
    /// One live mention search per composer panel; a new query cancels the last.
    pub panel_searches: crate::files::PanelSearches,
    /// Pushes running now, so `git.push_cancel` can stop one by thread.
    pub pushes: crate::github::Pushes,
    /// Files outside a workspace the desktop user opened once.
    pub file_once: crate::files_outside::OnceFiles,
    pub settings: SettingsStore,
    pub provider_catalogs: Arc<ProviderCatalogCache>,
    pub thread_projections: crate::thread_projection::ThreadProjectionCache,
    pub harness_updates: crate::harness_updates::HarnessUpdates,
    /// Manual "mark unread" marks, shared by every client of this machine (#50).
    pub manual_unread: crate::manual_unread::ManualUnread,
    /// Guided review reading orders, kept per pull request (#426).
    pub review_guides: crate::review_guide::ReviewGuides,
    /// Mutating requests running now, so a resend waits for the first outcome.
    pub commands_in_flight: Arc<crate::command_ledger::InFlight>,
    pub daemon_updates: crate::self_update::DaemonUpdates,
    /// Updates of the desktop app that manages this daemon (ADE-125): its attached windows and a pending request.
    pub app_updates: crate::app_update::AppUpdates,
    pub cursor_setup: crate::cursor_setup::CursorSetup,
    pub account_identities: crate::account_identity::AccountIdentities,
    pub account_logins: crate::account_login::AccountLogins,
    /// First-run scan and bulk import of saved harness sessions.
    pub session_imports: crate::session_import::SessionImports,
    pub session_picker: koko_drivers::sessions::Picker,
    /// Settings → Storage: compaction status and its progress notifications (#298).
    pub storage: crate::storage::Storage,
    /// Where this machine's user skill folders are (ADE-86 skill copies).
    pub plugin_runtime: crate::plugins::PluginRuntime,
    pub skill_homes: crate::network::skill_sync::SkillHomes,
    /// Preview file and proxy tickets (ADE-34).
    pub previews: Arc<crate::previews::tickets::PreviewTickets>,
    /// Started by the desktop app, whose bundle owns this binary.
    pub desktop_managed: std::sync::atomic::AtomicBool,
    /// This state belongs to a `kokod` process (`run`), not to a test harness: the process may be
    /// ended outright when a graceful shutdown that it asked for hangs.
    pub process_owned: std::sync::atomic::AtomicBool,
    /// Startup recovery finished and the daemon is serving; the readiness
    /// probe (`GET /health?challenge=…`) reports it. Set by `run` only.
    pub startup_ready: std::sync::atomic::AtomicBool,
    /// A newer binary is in place; hand over to it after the graceful shutdown.
    pub restart_pending: std::sync::atomic::AtomicBool,
    /// The binary to start after that shutdown when it is not this process's own path (an updated install moved it).
    pub restart_exe: std::sync::Mutex<Option<std::path::PathBuf>>,
    /// "Keep this machine reachable when Koko is closed": the login item that starts this daemon.
    pub login_service: crate::login_service::LoginService,
    pub pairing: Pairing,
    pub step_up: crate::access::StepUp,
    pub tickets: crate::access::Tickets,
    pub revoked_tokens: broadcast::Sender<uuid::Uuid>,
    /// Remote control: the connection to this computer's screen, and who may have one.
    pub screens: crate::screen::Screens,
    pub listen_addr: std::sync::RwLock<Option<std::net::SocketAddr>>,
    pub exposure: crate::exposure::Exposure,
    /// The machine network: this machine's identity and membership, and discovery and sessions with
    /// the other members (ADE-86).
    pub network: Arc<crate::network::Network>,
    pub advertised_urls: std::sync::RwLock<Vec<String>>,
    pub port: std::sync::atomic::AtomicU16,
    pub bootstrap_token: String,
    /// The bootstrap token's id in the store: how the local desktop app is recognized
    /// (`auth::is_bootstrap`).
    pub bootstrap_token_id: uuid::Uuid,
    pub environment_id: String,
    pub started_at: DateTime<Utc>,
    pub shutdown: CancellationToken,
    /// Admission gate for draining in-flight work before a restart or update (#305).
    pub drain: crate::drain::DrainGate,
    /// Open WebSocket connections. Maintained by `ws::run`.
    pub connections: std::sync::atomic::AtomicUsize,
    /// When the daemon last had no clients, sessions, terminals, or queued
    /// work; `None` while anything is active. Maintained by the maintenance sweep.
    pub idle_since: std::sync::RwLock<Option<DateTime<Utc>>>,
    /// Latest host power probe; `None` until the first sweep or on hosts
    /// that cannot report it. Maintained by the maintenance sweep.
    pub on_battery: std::sync::RwLock<Option<bool>>,
    /// The keep-awake hold right now. Maintained by the keep-awake controller.
    pub keep_awake: std::sync::RwLock<koko_protocol::methods::KeepAwakeStatus>,
}

impl std::ops::Deref for AppState {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl AppState {
    /// Whether `background.save_power_on_battery` applies right now.
    pub fn saving_power(&self) -> bool {
        self.settings.get().background.save_power_on_battery
            && *self.on_battery.read().unwrap_or_else(|poisoned| poisoned.into_inner()) == Some(true)
    }

    /// Construct daemon state before restart recovery. The desktop cold-start
    /// handshake binds its socket after this step, then recovery completes
    /// before axum begins accepting requests.
    pub fn initialize(paths: &Paths) -> Result<Self> {
        Self::initialize_with(paths, crate::network::tailscale::from_env(), crate::network::Timing::default())
    }

    /// [`AppState::initialize`] with the Tailscale seam and the network's intervals chosen by the
    /// caller: the multi-daemon harness passes a fixture-driven fake and short intervals.
    pub fn initialize_with(paths: &Paths, tailscale: Arc<dyn crate::network::Tailscale>, timing: crate::network::Timing) -> Result<Self> {
        Self::initialize_with_drivers(paths, tailscale, timing, DriverRegistry::with_cache_dir(&paths.root.join("cache")))
    }

    /// [`AppState::initialize_with`] with the harness drivers chosen by the caller (the multi-daemon
    /// harness registers scripted ones).
    pub fn initialize_with_drivers(
        paths: &Paths,
        tailscale: Arc<dyn crate::network::Tailscale>,
        timing: crate::network::Timing,
        drivers: DriverRegistry,
    ) -> Result<Self> {
        Self::initialize_with_store(paths, tailscale, timing, drivers, Store::open(&paths.db)?)
    }

    #[cfg(test)]
    pub(crate) fn initialize_in_memory(paths: &Paths) -> Result<Self> {
        Self::initialize_with_store(
            paths,
            crate::network::tailscale::from_env(),
            crate::network::Timing::default(),
            DriverRegistry::with_cache_dir(&paths.root.join("cache")),
            Store::open_in_memory()?,
        )
    }

    fn initialize_with_store(
        paths: &Paths,
        tailscale: Arc<dyn crate::network::Tailscale>,
        timing: crate::network::Timing,
        drivers: DriverRegistry,
        store: Store,
    ) -> Result<Self> {
        let crate::auth::Bootstrap { token: bootstrap_token, id: bootstrap_token_id } =
            crate::auth::ensure_bootstrap(&store, &paths.token_file)?;
        let environment_id = match store.meta_get("environment_id")? {
            Some(id) => id,
            None => {
                let id = uuid::Uuid::now_v7().to_string();
                store.meta_set("environment_id", &id)?;
                id
            }
        };
        let (events, _) = crate::bounded_broadcast::channel(8192, 8 * 1024 * 1024);
        // Secret store (S3): move plaintext provider keys out of settings.json before it is read.
        let secrets = crate::secret_store::start(&paths.root, &paths.settings, &store)?;
        crate::secret_store::install(secrets);
        let settings = SettingsStore::load(&paths.settings)?;
        settings.attach_stamps(store.clone());
        let harness_updates = crate::harness_updates::HarnessUpdates::new(&store)?;
        let daemon_updates = crate::self_update::DaemonUpdates::new(&store)?;
        let terminals = TerminalManager::default();
        terminals.set_history_sink(std::sync::Arc::new(crate::terminal::StoreCommandHistory::new(store.clone())));
        {
            // Provider account commands (#295) plan from the live settings
            // each time a shell terminal opens.
            let settings = settings.clone();
            let data_dir = paths.root.clone();
            terminals.set_account_command_source(std::sync::Arc::new(move || crate::account_commands::Source {
                settings: settings.get(),
                data_dir: data_dir.clone(),
                daemon_exe: std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("kokod")),
            }));
        }
        let native_tools = crate::native_tools_mcp::NativeToolsGateway::default();
        let previews = Arc::new(crate::previews::tickets::PreviewTickets::new());
        // The network comes first: remote delegation reaches other machines through it.
        let network = Arc::new(crate::network::Network::new(&paths.root, &store, &environment_id, tailscale, timing));
        network.ports.attach_tickets(previews.clone());
        daemon_updates.attach_network(&network);
        let shutdown = CancellationToken::new();
        let hub = crate::network::outbox::NetworkHub::new(network.clone(), shutdown.clone());
        // The login broker (S4) calls other machines through the same hub.
        let login_broker = crate::network::broker::LoginBroker::new(hub.clone(), network.clone(), store.clone(), settings.clone());
        let orchestrator = Orchestrator::new(store.clone(), drivers.clone(), events.clone(), paths.clone(), settings.clone())
            .with_terminal_manager(terminals.clone())
            .with_previews(previews.clone())
            .with_native_tools(native_tools.clone())
            .with_remote_hub(hub)
            .with_login_broker(login_broker.clone());
        orchestrator.usage().set_bound_reader(login_broker);
        let drain = orchestrator.drain_gate();
        let provider_catalogs = orchestrator.provider_catalog_cache();
        network.set_enabled(settings.get().network.enabled);
        network.refresh_trusted_relays(&settings);
        let revoked_tokens = broadcast::channel(128).0;
        network.attach_revocations(revoked_tokens.clone());
        // Other machines learn from presence whether this one's computer and browser tools are ready.
        let feature_network = network.clone();
        orchestrator.computer().set_offer_sink(Arc::new(move |on| {
            feature_network.set_dynamic_feature(koko_protocol::features::COMPUTER_USE_V1, on);
        }));
        let feature_network = network.clone();
        orchestrator.browser().set_offer_sink(Arc::new(move |on| {
            feature_network.set_dynamic_feature(koko_protocol::features::BROWSER_USE_V1, on);
        }));
        // A device revoked while this daemon was down, but already in its operation set, stays revoked.
        network.revoke_revoked_devices();
        let manual_unread = crate::manual_unread::ManualUnread::new(store.clone());
        let review_guides = crate::review_guide::ReviewGuides::new(store.clone());
        Ok(Self {
            inner: Arc::new(Inner {
                paths: paths.clone(),
                store,
                drivers,
                events,
                orchestrator,
                native_tools,
                terminals,
                file_indexes: crate::files::FileIndexCache::default(),
                dir_listings: crate::files::DirListingCache::default(),
                panel_searches: crate::files::PanelSearches::default(),
                pushes: crate::github::Pushes::default(),
                file_once: Default::default(),
                settings,
                provider_catalogs,
                thread_projections: crate::thread_projection::ThreadProjectionCache::default(),
                harness_updates,
                manual_unread,
                review_guides,
                commands_in_flight: Arc::default(),
                daemon_updates,
                app_updates: Default::default(),
                cursor_setup: Default::default(),
                account_identities: crate::account_identity::AccountIdentities::with_disk(
                    paths.root.join("cache").join("provider-account-status.json"),
                ),
                account_logins: Default::default(),
                session_imports: Default::default(),
                session_picker: Default::default(),
                storage: Default::default(),
                skill_homes: Default::default(),
                plugin_runtime: Default::default(),
                previews,
                desktop_managed: std::sync::atomic::AtomicBool::new(false),
                process_owned: std::sync::atomic::AtomicBool::new(false),
                startup_ready: std::sync::atomic::AtomicBool::new(false),
                restart_pending: std::sync::atomic::AtomicBool::new(false),
                restart_exe: std::sync::Mutex::new(None),
                login_service: Default::default(),
                pairing: Pairing::default(),
                step_up: crate::access::StepUp::default(),
                tickets: crate::access::Tickets::default(),
                revoked_tokens,
                screens: Default::default(),
                listen_addr: std::sync::RwLock::new(None),
                exposure: Default::default(),
                network,
                advertised_urls: std::sync::RwLock::new(vec![]),
                port: std::sync::atomic::AtomicU16::new(0),
                bootstrap_token,
                bootstrap_token_id,
                environment_id,
                started_at: Utc::now(),
                shutdown,
                drain,
                connections: std::sync::atomic::AtomicUsize::new(0),
                idle_since: std::sync::RwLock::new(None),
                on_battery: std::sync::RwLock::new(None),
                keep_awake: std::sync::RwLock::new(crate::keep_awake::initial_status()),
            }),
        })
    }
}

const PROVIDER_CATALOG_TTL: Duration = Duration::from_secs(60);

struct CachedProviderCatalog {
    providers: Vec<ProviderStatus>,
    refreshed_at: Instant,
    checked_at: DateTime<Utc>,
}

const MAX_PROVIDER_CATALOGS: usize = 32;

/// One `providers.list` answer: the catalog, when it was checked, and whether
/// it is the seeded last-known catalog with a background refresh still running
/// (#478). A seeded answer carries its original checked-at time, so staleness
/// is visible rather than silent, and `refreshing` tells the reader to read
/// again shortly instead of treating the seed as the final word.
pub struct ProviderCatalogAnswer {
    pub providers: Vec<ProviderStatus>,
    pub checked_at: Option<DateTime<Utc>>,
    pub refreshing: bool,
}

/// Keeps expensive, harness-owned model discovery off repeated app boots.
///
/// The cache key includes project context and provider settings. Project discovery
/// and single-account lookups each coalesce refreshes independently, so one slow
/// full catalog cannot block a model picker. The `providers.list` path also
/// seeds from the last catalog saved for the exact same key (#478): a cold
/// start answers at once while one background refresh replaces the seed, so
/// first paint never waits on the slowest CLI. A settings change is a
/// different key and never reads a seed taken under other settings; settings
/// that cannot affect providers leave the key alone and start no probe.
pub struct ProviderCatalogCache {
    entries: Mutex<HashMap<String, CachedProviderCatalog>>,
    discovery: tokio::sync::Semaphore,
    account: tokio::sync::Semaphore,
    /// Bumped by `invalidate`: a refresh that began before it describes the machine as it was.
    generation: std::sync::atomic::AtomicU64,
    last_known: std::sync::Mutex<LastKnown>,
    /// Keys with a seeded background refresh already running; concurrent
    /// seeded readers share it instead of spawning their own probes.
    seed_refreshing: std::sync::Mutex<HashSet<String>>,
    /// Seeds answer only until the first invalidation of the run: a sign-in,
    /// sign-out, install, or update makes every saved catalog describe the
    /// machine as it was, so the next read probes instead of seeding.
    seeds_armed: std::sync::atomic::AtomicBool,
}

impl Default for ProviderCatalogCache {
    fn default() -> Self {
        Self {
            entries: Mutex::default(),
            discovery: tokio::sync::Semaphore::new(1),
            account: tokio::sync::Semaphore::new(1),
            generation: std::sync::atomic::AtomicU64::default(),
            last_known: std::sync::Mutex::default(),
            seed_refreshing: std::sync::Mutex::default(),
            seeds_armed: std::sync::atomic::AtomicBool::new(true),
        }
    }
}

/// Most projects whose last catalog is kept on disk.
const MAX_KNOWN_CATALOGS: usize = 16;
/// Most exact-key catalogs kept on disk to seed `providers.list`.
const MAX_SEEDED_CATALOGS: usize = 32;

/// The last catalog that listed models for a project, kept across restarts so a
/// slow probe can still be answered (see [`ProviderCatalogCache::last_known`]),
/// plus the last catalog per exact `providers.list` cache key, which seeds a
/// cold start (see [`ProviderCatalogCache::get_or_refresh_seeded`]).
#[derive(Default)]
struct LastKnown {
    file: Option<PathBuf>,
    loaded: bool,
    projects: HashMap<String, KnownCatalog>,
    seeded: HashMap<String, KnownCatalog>,
}

#[derive(Clone, Serialize, Deserialize)]
struct KnownCatalog {
    saved_at: DateTime<Utc>,
    providers: Vec<ProviderStatus>,
    /// Consecutive refreshes that regressed against this catalog (a working
    /// harness suddenly unavailable or model-less). The first is held, so one
    /// slow probe cannot demote a working provider in the seed; the second
    /// confirming refresh replaces it.
    #[serde(default)]
    regressions: u8,
}

#[derive(Default, Serialize, Deserialize)]
struct KnownCatalogsFile {
    #[serde(default)]
    projects: HashMap<String, KnownCatalog>,
    #[serde(default)]
    seeded: HashMap<String, KnownCatalog>,
}

/// Write `saved` to `file` through a temporary file, so a crash never leaves half of it.
fn write_known_catalogs(file: &std::path::Path, saved: &KnownCatalogsFile) -> Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = file.with_extension(format!("json.tmp-{}", uuid::Uuid::now_v7().simple()));
    std::fs::write(&temporary, serde_json::to_vec(saved)?)?;
    std::fs::rename(&temporary, file).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })?;
    Ok(())
}

/// The on-disk name of a seed. The cache key itself embeds the provider
/// settings (environment included), so only its digest is ever written.
fn seed_key(key: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(key.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether `next` lost a harness `previous` had working: a kind that was
/// available with models is now missing, unavailable, or model-less. Gains
/// and same-shape answers never regress.
fn catalog_regressed(previous: &[ProviderStatus], next: &[ProviderStatus]) -> bool {
    previous
        .iter()
        .filter(|status| status.available && !status.models.is_empty())
        .any(|status| !next.iter().any(|candidate| candidate.kind == status.kind && candidate.available && !candidate.models.is_empty()))
}

impl ProviderCatalogCache {
    /// A cache that also keeps each project's last good catalog in `file`.
    pub fn with_disk(file: PathBuf) -> Self {
        Self { last_known: std::sync::Mutex::new(LastKnown { file: Some(file), ..Default::default() }), ..Default::default() }
    }

    fn known(&self) -> std::sync::MutexGuard<'_, LastKnown> {
        let mut known = self.last_known.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !known.loaded {
            known.loaded = true;
            if let Some(file) = known.file.clone() {
                match std::fs::read(&file) {
                    Ok(bytes) => match serde_json::from_slice::<KnownCatalogsFile>(&bytes) {
                        Ok(saved) => {
                            known.projects = saved.projects;
                            known.seeded = saved.seeded;
                        }
                        Err(error) => tracing::warn!(%error, file = %file.display(), "ignoring an unreadable provider catalog cache"),
                    },
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => tracing::warn!(%error, file = %file.display(), "could not read the provider catalog cache"),
                }
            }
        }
        known
    }

    /// Write the whole last-known file (project catalogs and seeds together,
    /// so neither save wipes the other) off the caller's path.
    fn persist_known(&self) {
        let (file, saved) = {
            let known = self.known();
            (known.file.clone(), KnownCatalogsFile { projects: known.projects.clone(), seeded: known.seeded.clone() })
        };
        let Some(file) = file else { return };
        let write = move || {
            if let Err(error) = write_known_catalogs(&file, &saved) {
                tracing::warn!(%error, file = %file.display(), "could not save the provider catalog cache");
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn_blocking(write);
            }
            Err(_) => write(),
        }
    }

    /// Keep `providers` as the project's last good catalog. A probe that found
    /// no harness with models (everything still loading, or all failed) never
    /// replaces a catalog that had some.
    pub fn remember(&self, project_key: &str, providers: &[ProviderStatus]) {
        if !providers.iter().any(|status| status.available && !status.models.is_empty()) {
            return;
        }
        {
            let mut known = self.known();
            known
                .projects
                .insert(project_key.to_owned(), KnownCatalog { saved_at: Utc::now(), providers: providers.to_vec(), regressions: 0 });
            while known.projects.len() > MAX_KNOWN_CATALOGS {
                let Some(oldest) = known.projects.iter().min_by_key(|(_, catalog)| catalog.saved_at).map(|(key, _)| key.clone()) else {
                    break;
                };
                known.projects.remove(&oldest);
            }
        }
        self.persist_known();
    }

    /// Keep `providers` as the seed for this exact cache key, unless it
    /// regresses against the saved seed for the first time: a harness that
    /// was available with models and now is not may only have probed slowly
    /// once, so the working seed stands (with its original checked-at time)
    /// until a second confirming refresh demotes it.
    fn remember_seed(&self, key: &str, providers: &[ProviderStatus]) {
        let key = seed_key(key);
        {
            let mut known = self.known();
            if let Some(previous) = known.seeded.get_mut(&key)
                && catalog_regressed(&previous.providers, providers)
                && previous.regressions == 0
            {
                previous.regressions = 1;
            } else {
                known.seeded.insert(key, KnownCatalog { saved_at: Utc::now(), providers: providers.to_vec(), regressions: 0 });
                while known.seeded.len() > MAX_SEEDED_CATALOGS {
                    let Some(oldest) = known.seeded.iter().min_by_key(|(_, catalog)| catalog.saved_at).map(|(key, _)| key.clone()) else {
                        break;
                    };
                    known.seeded.remove(&oldest);
                }
            }
        }
        self.persist_known();
    }

    /// The saved seed for this exact key, while seeds are still armed.
    fn seed(&self, key: &str) -> Option<KnownCatalog> {
        if !self.seeds_armed.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        self.known().seeded.get(&seed_key(key)).cloned()
    }

    /// The project's last good catalog and when it was taken, from this run or
    /// an earlier one.
    pub fn last_known(&self, project_key: &str) -> Option<(Vec<ProviderStatus>, DateTime<Utc>)> {
        self.known().projects.get(project_key).map(|catalog| (catalog.providers.clone(), catalog.saved_at))
    }

    pub async fn invalidate(&self) {
        self.generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.seeds_armed.store(false, std::sync::atomic::Ordering::SeqCst);
        self.entries.lock().await.clear();
    }
    pub async fn get_if_fresh(&self, key: &str) -> Option<Vec<ProviderStatus>> {
        self.fresh(key).await.map(|answer| answer.providers)
    }
    pub async fn get_or_refresh<F, Fut>(&self, key: String, force_refresh: bool, refresh: F) -> Vec<ProviderStatus>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Vec<ProviderStatus>>,
    {
        self.refresh_answer(key, force_refresh, false, &self.discovery, refresh).await.providers
    }

    /// Account model lookups use their own permit while a full discovery is running.
    pub async fn account_catalog<F, Fut>(&self, key: String, force_refresh: bool, refresh: F) -> Vec<ProviderStatus>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Vec<ProviderStatus>>,
    {
        self.refresh_answer(key, force_refresh, false, &self.account, refresh).await.providers
    }

    /// The `providers.list` read (#478): a fresh entry answers as before; with
    /// none, the seed saved for this exact key answers at once while one
    /// background refresh replaces it, and concurrent seeded readers share
    /// that refresh instead of spawning their own probes. A forced refresh
    /// always probes. Every completed probe on this path is kept as the next
    /// seed, subject to the one-regression hold in `remember_seed`.
    pub async fn get_or_refresh_seeded<F, Fut>(self: &Arc<Self>, key: String, force_refresh: bool, refresh: F) -> ProviderCatalogAnswer
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Vec<ProviderStatus>> + Send + 'static,
    {
        if !force_refresh {
            if let Some(answer) = self.fresh(&key).await {
                return answer;
            }
            if let Some(seed) = self.seed(&key) {
                let spawn = self.seed_refreshing.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(key.clone());
                if spawn {
                    let cache = self.clone();
                    let background_key = key.clone();
                    tokio::spawn(async move {
                        // The marker clears even if the probe panics, so a
                        // later read can schedule a refresh again.
                        struct Clear<'a> {
                            cache: &'a ProviderCatalogCache,
                            key: &'a str,
                        }
                        impl Drop for Clear<'_> {
                            fn drop(&mut self) {
                                self.cache.seed_refreshing.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(self.key);
                            }
                        }
                        let _clear = Clear { cache: &cache, key: &background_key };
                        cache.refresh_answer(background_key.clone(), false, true, &cache.discovery, refresh).await;
                    });
                }
                return ProviderCatalogAnswer { providers: seed.providers, checked_at: Some(seed.saved_at), refreshing: true };
            }
        }
        self.refresh_answer(key, force_refresh, true, &self.discovery, refresh).await
    }

    /// Probe (or join the probe already running) and keep the answer. With
    /// `persist_seed`, a kept answer also becomes the seed for its key.
    async fn refresh_answer<F, Fut>(
        &self,
        key: String,
        force_refresh: bool,
        persist_seed: bool,
        lane: &tokio::sync::Semaphore,
        refresh: F,
    ) -> ProviderCatalogAnswer
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Vec<ProviderStatus>>,
    {
        let requested_at = Instant::now();
        if !force_refresh && let Some(answer) = self.fresh(&key).await {
            return answer;
        }

        let _permit = match lane.acquire().await {
            Ok(permit) => permit,
            Err(error) => {
                tracing::warn!(%error, "catalog gate closed");
                return ProviderCatalogAnswer { providers: refresh().await, checked_at: Some(Utc::now()), refreshing: false };
            }
        };
        if force_refresh {
            // A concurrent request already refreshed this exact account after
            // this call began. Share its result instead of probing it again.
            if let Some(entry) = self.entries.lock().await.get(&key)
                && entry.refreshed_at >= requested_at
            {
                return ProviderCatalogAnswer { providers: entry.providers.clone(), checked_at: Some(entry.checked_at), refreshing: false };
            }
        } else if let Some(answer) = self.fresh(&key).await {
            return answer;
        }

        let generation = self.generation.load(std::sync::atomic::Ordering::SeqCst);
        let providers = refresh().await;
        let checked_at = Utc::now();
        {
            let mut entries = self.entries.lock().await;
            if generation != self.generation.load(std::sync::atomic::Ordering::SeqCst) {
                // Something changed while this probed (a Cursor SDK update, a sign-in): answer it, but never keep it.
                return ProviderCatalogAnswer { providers, checked_at: Some(checked_at), refreshing: false };
            }
            entries.retain(|_, entry| entry.refreshed_at.elapsed() < PROVIDER_CATALOG_TTL);
            if !entries.contains_key(&key)
                && entries.len() >= MAX_PROVIDER_CATALOGS
                && let Some(oldest) = entries.iter().min_by_key(|(_, entry)| entry.refreshed_at).map(|(key, _)| key.clone())
            {
                entries.remove(&oldest);
            }
            entries.insert(key.clone(), CachedProviderCatalog { providers: providers.clone(), refreshed_at: Instant::now(), checked_at });
        }
        if persist_seed {
            self.remember_seed(&key, &providers);
        }
        ProviderCatalogAnswer { providers, checked_at: Some(checked_at), refreshing: false }
    }

    async fn fresh(&self, key: &str) -> Option<ProviderCatalogAnswer> {
        self.entries.lock().await.get(key).filter(|entry| entry.refreshed_at.elapsed() < PROVIDER_CATALOG_TTL).map(|entry| {
            ProviderCatalogAnswer { providers: entry.providers.clone(), checked_at: Some(entry.checked_at), refreshing: false }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn unavailable_secret_store_stops_startup_without_rewriting_settings() {
        let dir = crate::network::testutil::TempDir::new("locked-secret-store");
        let paths = Paths::resolve(Some(dir.path().to_path_buf())).unwrap();
        let network = dir.path().join(crate::network::keys::NETWORK_DIR);
        let marker = b"koko-os-key-v1:invalid";
        crate::network::keys::write_private_file(&network, crate::secret_store::DATA_KEY_FILE, marker).unwrap();
        let original = br#"{"providers":{"opencode":{"env":{"OPENAI_API_KEY":"synthetic fixture"}}}}"#;
        std::fs::write(&paths.settings, original).unwrap();

        let error = AppState::initialize_in_memory(&paths).err().expect("startup must fail closed");
        assert!(format!("{error:#}").contains("opening the secret store"));
        assert_eq!(std::fs::read(&paths.settings).unwrap(), original);
        assert_eq!(std::fs::read(network.join(crate::secret_store::DATA_KEY_FILE)).unwrap(), marker);
        assert!(!dir.path().join(crate::secret_store::SETTINGS_BACKUP_FILE).exists());
    }

    #[tokio::test]
    async fn a_refresh_that_overlaps_an_invalidation_is_answered_but_not_kept() {
        let cache = ProviderCatalogCache::default();
        let calls = AtomicUsize::new(0);
        let load = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            // The Cursor SDK update (or a sign-in) finishes while the providers are being read.
            cache.invalidate().await;
            Vec::new()
        };
        cache.get_or_refresh("project".into(), false, load).await;
        cache.get_or_refresh("project".into(), false, load).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "the stale answer was not cached");
        // Without an overlapping invalidation, the answer is kept as before.
        let quiet = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        };
        cache.get_or_refresh("project".into(), false, quiet).await;
        cache.get_or_refresh("project".into(), false, quiet).await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn provider_catalog_refreshes_are_coalesced() {
        let cache = ProviderCatalogCache::default();
        let calls = AtomicUsize::new(0);
        let load = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Vec::new()
        };

        let (first, second) =
            tokio::join!(cache.get_or_refresh("global".into(), false, load), cache.get_or_refresh("global".into(), false, load));

        assert!(first.is_empty());
        assert!(second.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn provider_catalog_cache_evicts_oldest_project() {
        let cache = ProviderCatalogCache::default();
        for index in 0..=MAX_PROVIDER_CATALOGS {
            cache.get_or_refresh(index.to_string(), false, || async { Vec::new() }).await;
        }
        assert_eq!(cache.entries.lock().await.len(), MAX_PROVIDER_CATALOGS);
        assert!(cache.fresh("0").await.is_none());
        assert!(cache.fresh(&MAX_PROVIDER_CATALOGS.to_string()).await.is_some());
        let calls = AtomicUsize::new(0);
        cache
            .get_or_refresh("0".into(), false, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            })
            .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(cache.entries.lock().await.len(), MAX_PROVIDER_CATALOGS);
    }

    #[tokio::test]
    async fn forced_provider_catalog_refresh_bypasses_cache() {
        let cache = ProviderCatalogCache::default();
        let calls = AtomicUsize::new(0);
        let mut load = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        };

        cache.get_or_refresh("global".into(), false, &mut load).await;
        cache.get_or_refresh("global".into(), true, &mut load).await;

        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
    #[tokio::test]
    async fn account_catalog_can_answer_during_full_discovery() {
        let cache = ProviderCatalogCache::default();
        let discovery = cache.get_or_refresh("all".into(), false, std::future::pending);
        tokio::pin!(discovery);
        assert!(futures::poll!(&mut discovery).is_pending());
        let account = cache.account_catalog("account".into(), false, || async { Vec::new() });
        tokio::pin!(account);
        assert!(futures::poll!(&mut account).is_ready());
    }

    #[tokio::test]
    async fn simultaneous_forced_account_catalog_refreshes_share_one_native_probe() {
        let cache = ProviderCatalogCache::default();
        let calls = AtomicUsize::new(0);
        let entered = tokio::sync::Notify::new();
        let release = tokio::sync::Notify::new();
        let first = cache.account_catalog("named-account".into(), true, || async {
            calls.fetch_add(1, Ordering::SeqCst);
            entered.notify_one();
            release.notified().await;
            Vec::new()
        });
        let second = async {
            entered.notified().await;
            let second = cache.account_catalog("named-account".into(), true, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            });
            tokio::pin!(second);
            // Poll into the refresh gate before allowing the first probe to end.
            assert!(futures::poll!(&mut second).is_pending());
            release.notify_one();
            second.await
        };
        let _ = tokio::join!(first, second);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    fn catalog_status(available: bool, model: Option<&str>) -> ProviderStatus {
        ProviderStatus {
            kind: koko_protocol::ProviderKind::ClaudeCode,
            display_name: "Claude Code".into(),
            available,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: vec![],
            supports_fork: false,
            supports_model_switch: false,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: model
                .map(|id| serde_json::from_value(serde_json::json!({"id": id, "display_name": "M"})).unwrap())
                .into_iter()
                .collect(),
            instances: vec!["default".into()],
        }
    }

    #[tokio::test]
    async fn a_cold_start_seeds_the_catalog_and_ten_readers_share_one_background_refresh() {
        let dir = crate::network::testutil::TempDir::new("seeded-catalog");
        let file = dir.path().join("cache").join("provider-catalogs.json");
        let first = Arc::new(ProviderCatalogCache::with_disk(file.clone()));
        let answer = first.get_or_refresh_seeded("global".into(), false, || async { vec![catalog_status(true, Some("seeded"))] }).await;
        assert!(!answer.refreshing && answer.checked_at.is_some());
        // The seed reaches disk off the caller's path; wait for it to land.
        for _ in 0..200 {
            if std::fs::read_to_string(&file).is_ok_and(|text| text.contains("seeded")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(std::fs::read_to_string(&file).unwrap().contains("seeded"), "the seed was saved");

        // A restart: the seed answers at once, marked refreshing with its
        // original checked-at time, while one background probe runs.
        let restarted = Arc::new(ProviderCatalogCache::with_disk(file));
        let calls = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        for _ in 0..10 {
            let calls = calls.clone();
            let gate = gate.clone();
            let answer = restarted
                .get_or_refresh_seeded("global".into(), false, move || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    let _permit = gate.acquire().await.unwrap();
                    vec![catalog_status(true, Some("fresh"))]
                })
                .await;
            assert!(answer.refreshing, "the seed is marked while the refresh runs");
            assert_eq!(answer.providers[0].models[0].id, "seeded");
            assert!(answer.checked_at.is_some_and(|at| at <= Utc::now()));
        }
        for _ in 0..200 {
            if calls.load(Ordering::SeqCst) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "ten seeded readers spawned one refresh");
        gate.add_permits(1);
        // The background answer replaces the seed without another probe.
        let mut answer = None;
        for _ in 0..200 {
            let read =
                restarted.get_or_refresh_seeded("global".into(), false, || async { vec![catalog_status(true, Some("extra"))] }).await;
            if !read.refreshing {
                answer = Some(read);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let answer = answer.expect("the background refresh landed");
        assert_eq!(answer.providers[0].models[0].id, "fresh");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn one_regressed_probe_keeps_the_seed_and_a_second_demotes_it() {
        let cache = Arc::new(ProviderCatalogCache::default());
        cache.remember_seed("global", &[catalog_status(true, Some("working"))]);
        // One slow probe: the working seed stands.
        cache.remember_seed("global", &[catalog_status(false, None)]);
        let seed = cache.seed("global").expect("the seed stands");
        assert!(seed.providers[0].available && seed.regressions == 1);
        // A second confirming failure demotes it.
        cache.remember_seed("global", &[catalog_status(false, None)]);
        let seed = cache.seed("global").expect("the demoted catalog is the new seed");
        assert!(!seed.providers[0].available && seed.regressions == 0);
        // A recovery replaces it at once, and a gain never regresses.
        cache.remember_seed("global", &[catalog_status(true, Some("back"))]);
        assert!(cache.seed("global").unwrap().providers[0].available);
        assert!(!catalog_regressed(&[catalog_status(false, None)], &[catalog_status(true, Some("x"))]));
        // The disk name is a digest: the key embeds provider settings.
        assert_eq!(seed_key("global"), seed_key("global"));
        assert!(!seed_key("secret-env-value").contains("secret"));
        assert!(catalog_regressed(&[catalog_status(true, Some("x"))], &[]));
    }

    #[tokio::test]
    async fn an_invalidation_disarms_seeds_and_a_forced_read_always_probes() {
        let cache = Arc::new(ProviderCatalogCache::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let probe = |calls: Arc<AtomicUsize>| {
            move || async move {
                calls.fetch_add(1, Ordering::SeqCst);
                vec![catalog_status(true, Some("probed"))]
            }
        };
        cache.get_or_refresh_seeded("global".into(), false, probe(calls.clone())).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // A forced read probes even with a fresh entry and a seed.
        cache.get_or_refresh_seeded("global".into(), true, probe(calls.clone())).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // After a sign-in style invalidation the seed no longer answers: the
        // next read probes instead of serving the pre-change catalog.
        cache.invalidate().await;
        assert!(cache.seed("global").is_none());
        let answer = cache.get_or_refresh_seeded("global".into(), false, probe(calls.clone())).await;
        assert!(!answer.refreshing);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }
}
