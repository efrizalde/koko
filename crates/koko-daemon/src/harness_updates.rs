//! Scheduled, daemon-owned harness maintenance, isolated from active conversations.
//!
//! * **Version check** (`check_harness_versions`, on by default): once a day per harness, or for all of them on
//!   request, ask the feed its installation names (`koko_drivers::latest`) for the newest version, and mark the
//!   record `update_available` when it is newer than the installed one. Feeds sit behind [`LatestFeed`], so tests
//!   use fakes and never reach the network; answers are cached for an hour.
//! * **Updater** (`auto_update_harnesses`, or a request): run the harness's own updater once that harness is
//!   idle on this machine. Harnesses update side by side, so a slow download or a busy agent holds up nobody
//!   else; only package managers, which write one shared folder, take turns.
//!
//! Every change to a record goes to clients as `harness_updates.changed`.
use crate::orchestrator::{AgentUpdateRefused, HarnessUpdateGuard};
use crate::state::AppState;
use chrono::{DateTime, Utc};
use futures::future::BoxFuture;
use koko_drivers::{
    latest::{self, Source},
    update::UpdateCommand,
};
use koko_protocol::{
    AgentUpdateWaitOutcome, HarnessInstall, HarnessUpdate, HarnessUpdateStatus as Status, PeerHarnessUpdatesRunResult, ProviderKind,
};
use koko_store::Store;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

/// How long a feed's answer is reused.
const CACHE_FOR: Duration = Duration::from_secs(60 * 60);
/// How often each harness's feed is asked.
const CHECK_EVERY_HOURS: i64 = 24;
/// How soon a feed that did not answer is asked again.
const RETRY_FEED: Duration = Duration::from_secs(10 * 60);
/// How often a waiting update looks for its agent to be idle, and for its turn with the package manager.
const IDLE_POLL: Duration = Duration::from_secs(3);
/// The same while only background work is left: finding it reads every thread of the agent.
const BACKGROUND_POLL: Duration = Duration::from_secs(15);
/// How long one feed request may take.
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
/// What a record says when its updater had nothing to do.
const UP_TO_DATE: &str = "Up to date for its configured release channel";
/// The largest feed body read; Cursor's install script is the biggest, a few kilobytes.
const MAX_BODY: usize = 1 << 20;

/// Where the newest version of an installation comes from.
pub trait LatestFeed: Send + Sync {
    /// The newest published version for this source, `None` when the feed has no readable answer.
    fn latest<'a>(&'a self, kind: ProviderKind, source: &'a Source) -> BoxFuture<'a, anyhow::Result<Option<String>>>;
}

/// The real feeds: one plain GET per URL, first readable answer wins.
pub struct HttpFeed {
    client: reqwest::Client,
}

impl HttpFeed {
    fn new() -> anyhow::Result<Self> {
        // Only the daemon's own name and version; nothing about the user or this machine.
        let client = reqwest::Client::builder()
            .user_agent(format!("kokod/{}", env!("CARGO_PKG_VERSION")))
            .timeout(FETCH_TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self { client })
    }
}

impl LatestFeed for HttpFeed {
    fn latest<'a>(&'a self, _kind: ProviderKind, source: &'a Source) -> BoxFuture<'a, anyhow::Result<Option<String>>> {
        Box::pin(async move {
            let mut last = None;
            for url in source.urls() {
                let attempt = async {
                    let response = self.client.get(&url).send().await?.error_for_status()?;
                    let bytes = response.bytes().await?;
                    anyhow::ensure!(bytes.len() <= MAX_BODY, "the answer is larger than a version feed");
                    Ok::<_, anyhow::Error>(source.parse(&String::from_utf8_lossy(&bytes)))
                };
                match attempt.await {
                    Ok(Some(version)) => return Ok(Some(version)),
                    Ok(None) => last = Some(anyhow::anyhow!("{url} named no version")),
                    Err(error) => last = Some(error.context(url)),
                }
            }
            match last {
                Some(error) => Err(error),
                None => Ok(None),
            }
        })
    }
}

/// A feed that answers from a fixed table by harness: tests, and a scratch daemon started with
/// `KOKO_HARNESS_FEED_FAKE=<fixture.json>` (`{"claude-code": "2.1.400"}`).
#[derive(Default)]
pub struct FakeFeed {
    versions: HashMap<ProviderKind, String>,
    pub asked: Mutex<Vec<ProviderKind>>,
}

impl FakeFeed {
    #[cfg(test)]
    pub fn new(versions: impl IntoIterator<Item = (ProviderKind, &'static str)>) -> Self {
        Self { versions: versions.into_iter().map(|(kind, version)| (kind, version.to_string())).collect(), asked: Mutex::default() }
    }

    fn from_fixture(path: &std::path::Path) -> anyhow::Result<Self> {
        let versions: HashMap<ProviderKind, String> = serde_json::from_str(&std::fs::read_to_string(path)?)?;
        Ok(Self { versions, asked: Mutex::default() })
    }
}

impl LatestFeed for FakeFeed {
    fn latest<'a>(&'a self, kind: ProviderKind, _source: &'a Source) -> BoxFuture<'a, anyhow::Result<Option<String>>> {
        self.asked.lock().unwrap().push(kind);
        Box::pin(async move { Ok(self.versions.get(&kind).cloned()) })
    }
}

fn default_feed() -> Arc<dyn LatestFeed> {
    if cfg!(test) {
        return Arc::new(FakeFeed::default());
    }
    if let Some(path) = std::env::var_os("KOKO_HARNESS_FEED_FAKE").filter(|path| !path.is_empty()) {
        match FakeFeed::from_fixture(std::path::Path::new(&path)) {
            Ok(feed) => return Arc::new(feed),
            Err(error) => tracing::warn!(%error, "KOKO_HARNESS_FEED_FAKE is unreadable; harness version checks are off"),
        }
        return Arc::new(FakeFeed::default());
    }
    match HttpFeed::new() {
        Ok(feed) => Arc::new(feed),
        Err(error) => {
            tracing::warn!(%error, "could not set up harness version checks");
            Arc::new(FakeFeed::default())
        }
    }
}

pub struct HarnessUpdates {
    records: Mutex<HashMap<ProviderKind, HarnessUpdate>>,
    /// Updates somebody asked for, until they end.
    requested: Mutex<HashSet<ProviderKind>>,
    /// The one attempt each harness may have, waiting or updating, and what stops it.
    running: Mutex<HashMap<ProviderKind, CancellationToken>>,
    /// Held by the update that is using a package manager.
    packages: Arc<tokio::sync::Mutex<()>>,
    /// Held by the version check that is running.
    checking: tokio::sync::Mutex<()>,
    feed: RwLock<Arc<dyn LatestFeed>>,
    cache: Mutex<HashMap<Source, (Instant, Option<String>)>>,
    /// When each harness's feed last failed to answer.
    unanswered: Mutex<HashMap<ProviderKind, Instant>>,
    changed: tokio::sync::broadcast::Sender<Vec<HarnessUpdate>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Ends an attempt's claim on its harness, however the attempt ends.
struct Attempt<'a> {
    updates: &'a HarnessUpdates,
    kind: ProviderKind,
    stop: CancellationToken,
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        locked(&self.updates.running).remove(&self.kind);
    }
}

impl HarnessUpdates {
    pub fn new(store: &Store) -> anyhow::Result<Self> {
        let mut records = HashMap::new();
        let mut requested = HashSet::new();
        for kind in ProviderKind::ALL {
            let mut record = store
                .meta_get(&key(kind))?
                .and_then(|value| serde_json::from_str::<HarnessUpdate>(&value).ok())
                .unwrap_or_else(|| HarnessUpdate::unchecked(kind));
            match record.status {
                // It had not started, so it is still wanted.
                Status::Waiting => {
                    requested.insert(kind);
                }
                Status::Updating => {
                    record.status = Status::Failed;
                    record.message = "Koko restarted while this was updating.".into();
                    record.checked_at = Some(Utc::now());
                    record.started_at = None;
                    record.progress_percent = None;
                    // The next check finds out which version is in.
                    record.latest_checked_at = None;
                }
                _ => {}
            }
            records.insert(kind, record);
        }
        Ok(Self {
            records: Mutex::new(records),
            requested: Mutex::new(requested),
            running: Mutex::default(),
            packages: Arc::default(),
            checking: tokio::sync::Mutex::new(()),
            feed: RwLock::new(default_feed()),
            cache: Mutex::new(HashMap::new()),
            unanswered: Mutex::default(),
            changed: tokio::sync::broadcast::channel(16).0,
        })
    }
    pub fn list(&self) -> Vec<HarnessUpdate> {
        let records = self.records.lock().unwrap();
        ProviderKind::ALL.iter().map(|kind| records[kind].clone()).collect()
    }
    /// Every change to a record, as the whole list.
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Vec<HarnessUpdate>> {
        self.changed.subscribe()
    }
    #[cfg(test)]
    pub fn set_feed(&self, feed: Arc<dyn LatestFeed>) {
        *self.feed.write().unwrap() = feed;
        self.cache.lock().unwrap().clear();
    }
    fn record(&self, kind: ProviderKind) -> HarnessUpdate {
        self.records.lock().unwrap()[&kind].clone()
    }
    #[cfg(test)]
    pub(crate) fn save(&self, store: &Store, record: HarnessUpdate) {
        self.edit(store, record.kind, |current| *current = record);
    }
    /// Change a record in place and tell clients. A version check and an update of the same harness run at the same
    /// time, so neither may write back a copy it read earlier.
    fn edit(&self, store: &Store, kind: ProviderKind, change: impl FnOnce(&mut HarnessUpdate)) -> HarnessUpdate {
        let after = {
            let mut records = locked(&self.records);
            let record = records.entry(kind).or_insert_with(|| HarnessUpdate::unchecked(kind));
            let before = record.clone();
            change(record);
            if *record == before {
                return before;
            }
            // Progress is only worth sending: a restart ends the update it describes.
            if !(before.status == Status::Updating && record.status == Status::Updating) {
                let saved = serde_json::to_string(record).map_err(anyhow::Error::from).and_then(|text| store.meta_set(&key(kind), &text));
                if let Err(error) = saved {
                    tracing::error!(%error, "could not persist harness update status");
                }
            }
            record.clone()
        };
        self.publish();
        after
    }
    /// End an attempt. The request goes first, so whoever hears the result can ask again.
    fn settle(&self, store: &Store, kind: ProviderKind, change: impl FnOnce(&mut HarnessUpdate)) -> HarnessUpdate {
        locked(&self.requested).remove(&kind);
        let record = self.edit(store, kind, |record| {
            record.checked_at = Some(Utc::now());
            record.started_at = None;
            record.progress_percent = None;
            change(record);
        });
        self.publish();
        record
    }
    /// Claim `kind` for one attempt; `None` while another has it.
    fn begin(&self, kind: ProviderKind) -> Option<Attempt<'_>> {
        let mut running = locked(&self.running);
        if running.contains_key(&kind) {
            return None;
        }
        let stop = CancellationToken::new();
        running.insert(kind, stop.clone());
        Some(Attempt { updates: self, kind, stop })
    }
    /// Stop an update that is waiting or running; one that already ended stays as it ended. `None` for an agent that
    /// is not updated here.
    pub fn cancel(&self, store: &Store, kind: ProviderKind) -> Option<HarnessUpdate> {
        if !ProviderKind::ALL.contains(&kind) {
            return None;
        }
        let running = locked(&self.running).get(&kind).cloned();
        match running {
            Some(stop) => stop.cancel(),
            None if locked(&self.requested).contains(&kind) => {
                self.settle(store, kind, stopped);
            }
            None => {}
        }
        Some(self.record(kind))
    }
    /// Send the whole list to clients now, even when the record did not
    /// change: an update ending always publishes its refreshed status.
    pub(crate) fn publish(&self) {
        let _ = self.changed.send(self.list());
    }
    /// Queue an update for `kind`. One already queued or running is a typed
    /// refusal, never a second queued update.
    pub fn request(&self, store: &Store, kind: ProviderKind) -> Result<HarnessUpdate, AgentUpdateRefused> {
        if !ProviderKind::ALL.contains(&kind) {
            return Err(AgentUpdateRefused::Disabled { kind });
        }
        if self.record(kind).status == Status::Updating || !locked(&self.requested).insert(kind) {
            return Err(AgentUpdateRefused::AlreadyRunning { kind });
        }
        Ok(self.edit(store, kind, |record| {
            record.status = Status::Waiting;
            record.message = "Getting ready to update".into();
        }))
    }

    /// The feed's answer for `source`, from the cache when it is under an hour old.
    async fn latest(&self, kind: ProviderKind, source: &Source) -> anyhow::Result<Option<String>> {
        if let Some((at, version)) = self.cache.lock().unwrap().get(source)
            && at.elapsed() < CACHE_FOR
        {
            return Ok(version.clone());
        }
        let feed = self.feed.read().unwrap().clone();
        let version = feed.latest(kind, source).await?;
        self.cache.lock().unwrap().insert(source.clone(), (Instant::now(), version.clone()));
        Ok(version)
    }
}
fn key(kind: ProviderKind) -> String {
    format!("harness_update:{kind}")
}

/// How a record reads once its update was stopped: nothing failed, and the version it had is still on offer.
fn stopped(record: &mut HarnessUpdate) {
    record.status = Status::NotChecked;
    record.message = "Update stopped".into();
}

/// Whether an automatic update runs: once a day, and not when the version check knows there is nothing newer, since even
/// an updater with nothing to do closes the agent's idle sessions.
fn due(record: &HarnessUpdate) -> bool {
    let nothing_newer = record.latest_version.is_some() && !record.update_available;
    !nothing_newer && record.checked_at.is_none_or(|at| Utc::now().signed_duration_since(at).num_hours() >= 24)
}

/// Whether the version check asks this harness's feed again.
fn version_check_due(record: &HarnessUpdate, now: DateTime<Utc>) -> bool {
    record.latest_checked_at.is_none_or(|at| now.signed_duration_since(at).num_hours() >= CHECK_EVERY_HOURS)
}

/// Whether the record's newest version is newer than what is installed.
fn compare(record: &HarnessUpdate) -> bool {
    match (&record.latest_version, &record.version) {
        (Some(latest), Some(installed)) => latest::update_available(record.kind, latest, installed),
        _ => false,
    }
}

/// Check every harness now (`harness_updates.check`), past the cache and the daily schedule. Returns the harnesses whose
/// feed did not answer.
pub async fn check_now(state: &AppState) -> Vec<ProviderKind> {
    let _checking = state.harness_updates.checking.lock().await;
    locked(&state.harness_updates.cache).clear();
    check_versions(state, true).await
}

/// One pass of the version check: each harness whose last check is a day old, or every harness when `force`. Returns the
/// harnesses whose feed did not answer. With the setting off it asks nothing and clears what earlier checks found.
pub async fn check_versions(state: &AppState, force: bool) -> Vec<ProviderKind> {
    // ACP agents' newer versions come from the registry, offered in Settings → Agents.
    let settings = state.settings.get();
    crate::acp_agents::refresh_registry(state, force && settings.check_harness_versions).await;
    let updates = &state.harness_updates;
    if !settings.check_harness_versions {
        for kind in ProviderKind::ALL {
            updates.edit(&state.store, kind, |record| {
                record.latest_version = None;
                record.update_available = false;
                record.latest_checked_at = None;
            });
        }
        return Vec::new();
    }
    let now = Utc::now();
    let wanted = ProviderKind::ALL.into_iter().filter(|kind| {
        force
            || (version_check_due(&updates.record(*kind), now)
                && locked(&updates.unanswered).get(kind).is_none_or(|at| at.elapsed() >= RETRY_FEED))
    });
    let checks = wanted.map(|kind| {
        let custom = settings.providers.get(&kind).is_some_and(|config| config.binary.is_some());
        async move { (!check_one(state, kind, custom).await).then_some(kind) }
    });
    futures::future::join_all(checks).await.into_iter().flatten().collect()
}

/// Check one harness and record what was found. `false` when its feed did not answer: the record keeps the last answer and
/// its age, and the feed is asked again soon instead of tomorrow.
async fn check_one(state: &AppState, kind: ProviderKind, custom_binary: bool) -> bool {
    let updates = &state.harness_updates;
    // A custom binary is the user's own to update; a harness that is not installed has nothing to compare.
    let binary = koko_drivers::binary::resolve(kind, None).ok();
    let (install, source) = match &binary {
        Some(binary) if !custom_binary => {
            let install = latest::detect(kind, binary, &latest::Places::current());
            (Some(install.method), install.source)
        }
        found => (found.is_some().then_some(HarnessInstall::Other), None),
    };
    let latest = match &source {
        None => None,
        Some(source) => match updates.latest(kind, source).await {
            // `None` when the feed names no version (Cursor's install page can change shape): say nothing rather than
            // something wrong.
            Ok(version) => version,
            Err(error) => {
                tracing::debug!(%kind, error = format!("{error:#}"), "harness version feed did not answer");
                locked(&updates.unanswered).insert(kind, Instant::now());
                updates.edit(&state.store, kind, |record| record.install = install);
                return false;
            }
        },
    };
    let installed = match &binary {
        Some(binary) if latest.is_some() => koko_drivers::binary::version_of(binary, &["--version"]).await,
        _ => None,
    };
    locked(&updates.unanswered).remove(&kind);
    updates.edit(&state.store, kind, |record| {
        record.install = install;
        record.latest_version = latest;
        record.latest_checked_at = Some(Utc::now());
        if installed.is_some() && record.status != Status::Updating {
            record.version = installed;
        }
        record.update_available = compare(record);
        // The newest version is in after all: finished by hand, or by an updater that was cut off at its end.
        if record.status == Status::Failed && record.latest_version.is_some() && record.version.is_some() && !record.update_available {
            record.status = Status::Current;
            record.message = UP_TO_DATE.into();
        }
    });
    true
}

/// Run the version check and any due or requested update in the background.
pub fn spawn_tick(state: &AppState) {
    tokio::spawn(tick(state.clone()));
}

/// This machine's part of `harness_updates.run_all` and `peer.harness_updates.run`: queue the named harnesses,
/// or with none named every harness the version check found a newer version for. Each one waits until it is
/// idle here.
pub fn start_local(state: &AppState, kinds: &[ProviderKind]) -> PeerHarnessUpdatesRunResult {
    let settings = state.settings.get();
    let wanted: Vec<ProviderKind> = if kinds.is_empty() {
        state
            .harness_updates
            .list()
            .into_iter()
            .filter(|record| record.update_available && !settings.disabled_providers.contains(&record.kind))
            .map(|record| record.kind)
            .collect()
    } else {
        // Only harnesses installed here: another machine may name one this machine never had.
        let mut seen = HashSet::new();
        kinds
            .iter()
            .copied()
            .filter(|kind| seen.insert(*kind))
            .filter(|kind| {
                !settings.disabled_providers.contains(kind) && {
                    let binary = settings.providers.get(kind).and_then(|config| config.binary.clone()).map(std::path::PathBuf::from);
                    koko_drivers::binary::resolve(*kind, binary.as_ref()).is_ok()
                }
            })
            .collect()
    };
    if wanted.is_empty() {
        let reason = if kinds.is_empty() && !settings.check_harness_versions {
            "Version checks are off on this machine"
        } else if kinds.is_empty() {
            "Every harness is up to date"
        } else {
            "Not installed on this machine"
        };
        return PeerHarnessUpdatesRunResult { started: Vec::new(), reason: Some(reason.into()) };
    }
    let mut started = Vec::new();
    let mut already_running = false;
    for kind in &wanted {
        match state.harness_updates.request(&state.store, *kind) {
            Ok(_) => started.push(*kind),
            Err(AgentUpdateRefused::AlreadyRunning { .. }) => already_running = true,
            Err(_) => {}
        }
    }
    if started.is_empty() {
        let reason = if already_running { "An update is already running on this machine" } else { "Not installed on this machine" };
        return PeerHarnessUpdatesRunResult { started, reason: Some(reason.into()) };
    }
    spawn_tick(state);
    PeerHarnessUpdatesRunResult { started, reason: None }
}

/// Start every update that is due or was asked for, and the version check, and wait for the ones this call started.
pub async fn tick(state: AppState) {
    let check = async {
        if !state.saving_power()
            && let Ok(_checking) = state.harness_updates.checking.try_lock()
        {
            check_versions(&state, false).await;
        }
    };
    tokio::join!(check, futures::future::join_all(ProviderKind::ALL.map(|kind| attempt(&state, kind))));
}

/// Update `kind` if somebody asked, or automatic updates are on and it is due. Returns once that update ended.
async fn attempt(state: &AppState, kind: ProviderKind) {
    let updates = &state.harness_updates;
    if !is_requested(state, kind) && !(automatic(state) && due(&updates.record(kind))) {
        return;
    }
    let Some(attempt) = updates.begin(kind) else { return };
    let (binary, env, plan) = match prepare(state, kind).await {
        Ok(ready) => ready,
        Err(error) => {
            updates.settle(&state.store, kind, |record| {
                record.status = Status::Unsupported;
                record.message = error.to_string();
            });
            return;
        }
    };
    if let Some((guard, _turn)) = wait_until_idle(state, kind, plan.shared, &attempt.stop).await {
        install(state, kind, &binary, &env, &plan, guard, &attempt.stop).await;
    }
}

fn is_requested(state: &AppState, kind: ProviderKind) -> bool {
    locked(&state.harness_updates.requested).contains(&kind)
}

/// Whether updates nobody asked for run now.
fn automatic(state: &AppState) -> bool {
    state.settings.get().auto_update_harnesses && !state.saving_power()
}

fn disabled_reason(kind: ProviderKind) -> String {
    format!("{} is disabled on this machine. Enable it in Settings \u{203a} Agent providers before updating it.", kind.display_name())
}

type Env = std::collections::BTreeMap<String, String>;

/// The program, environment and updater for `kind`, or why Koko does not update it.
async fn prepare(state: &AppState, kind: ProviderKind) -> anyhow::Result<(PathBuf, Env, UpdateCommand)> {
    let settings = state.settings.get();
    let config = settings.providers.get(&kind).cloned().unwrap_or_default();
    let set =
        |name: &str| config.env.get(name).cloned().or_else(|| std::env::var(name).ok()).is_some_and(|v| matches!(v.as_str(), "1" | "true"));
    if settings.disabled_providers.contains(&kind) {
        anyhow::bail!(disabled_reason(kind));
    }
    if config.binary.is_some() {
        anyhow::bail!("Custom executable. Update it through its owner or remove the binary override.");
    }
    if set("DISABLE_UPDATES") || (!is_requested(state, kind) && set("DISABLE_AUTOUPDATER")) {
        anyhow::bail!("Updates are disabled by this harness's environment settings.");
    }
    let binary = koko_drivers::binary::resolve(kind, None)?;
    let plan = koko_drivers::update::plan(kind, &binary, &config.env, &state.paths.root).await?;
    Ok((binary, config.env, plan))
}

/// Wait until nothing uses `kind`, and for the package manager when the update needs it (`shared`). The record says what
/// it waits for. `None` when the update ended instead: stopped, disabled, no longer wanted, or the daemon is closing.
async fn wait_until_idle(
    state: &AppState,
    kind: ProviderKind,
    shared: bool,
    stop: &CancellationToken,
) -> Option<(HarnessUpdateGuard, Option<tokio::sync::OwnedMutexGuard<()>>)> {
    let updates = &state.harness_updates;
    let failed = |error: anyhow::Error| {
        updates.settle(&state.store, kind, |record| {
            record.status = Status::Failed;
            record.message = error.to_string();
        });
    };
    loop {
        if stop.is_cancelled() {
            updates.settle(&state.store, kind, stopped);
            return None;
        }
        // Settings may change while it waits.
        if state.settings.get().disabled_providers.contains(&kind) {
            updates.settle(&state.store, kind, |record| {
                record.status = Status::Unsupported;
                record.message = disabled_reason(kind);
            });
            return None;
        }
        if !is_requested(state, kind) && !automatic(state) {
            updates.edit(&state.store, kind, |record| {
                record.status = Status::NotChecked;
                record.message = "Automatic updates are off".into();
            });
            return None;
        }
        let (reason, look_again) = match state.orchestrator.running_chats(kind) {
            Ok(0) => match shared.then(|| updates.packages.clone().try_lock_owned()).transpose() {
                Err(_) => ("Waiting for another update to finish".into(), IDLE_POLL),
                Ok(turn) => match state.orchestrator.idle_harness_for_update(kind).await {
                    Ok(Some(guard)) => return Some((guard, turn)),
                    Ok(None) => ("Waiting for background work to finish".into(), BACKGROUND_POLL),
                    Err(error) => {
                        failed(error);
                        return None;
                    }
                },
            },
            Ok(1) => ("Updates when 1 running chat finishes".into(), IDLE_POLL),
            Ok(count) => (format!("Updates when {count} running chats finish"), IDLE_POLL),
            Err(error) => {
                failed(error);
                return None;
            }
        };
        updates.edit(&state.store, kind, |record| {
            record.status = Status::Waiting;
            record.message = reason;
        });
        tokio::select! {
            _ = stop.cancelled() => {}
            // The record stays waiting, so the next start takes it up again.
            _ = state.shutdown.cancelled() => return None,
            _ = tokio::time::sleep(look_again) => {}
        }
    }
}

/// How a run of the updater ended.
enum Ended {
    Finished,
    Stopped,
    Failed(String),
}

/// What an ended update leaves on its record: judged by the version that is in, not by the updater's word. `before` and
/// `after` are the installed version around the run.
fn conclude(record: &mut HarnessUpdate, ended: Ended, before: Option<&str>, after: Option<String>) {
    let changed = after.is_some() && after.as_deref() != before;
    record.version = after;
    record.update_available = compare(record);
    let (status, message) = match (ended, &record.version, &record.latest_version) {
        // An updater that failed or was cut off after it replaced the program still updated it.
        (_, Some(_), _) if changed => (Status::Updated, "Updated. New turns use this version.".into()),
        (Ended::Stopped, Some(_), _) => return stopped(record),
        (Ended::Stopped, None, _) => {
            (Status::Failed, "The update was stopped, and the CLI no longer reports a version. Check the installation and retry.".into())
        }
        (Ended::Failed(reason), ..) => (Status::Failed, reason),
        (Ended::Finished, None, _) => {
            (Status::Failed, "The updater exited, but the CLI did not report a version. Check the installation and retry.".into())
        }
        (Ended::Finished, Some(version), Some(latest)) if record.update_available => {
            (Status::Failed, format!("The updater finished, but {version} is still installed and {latest} is out."))
        }
        (Ended::Finished, Some(_), _) => (Status::Current, UP_TO_DATE.into()),
    };
    record.status = status;
    record.message = message;
}

async fn install(
    state: &AppState,
    kind: ProviderKind,
    binary: &std::path::Path,
    env: &Env,
    plan: &UpdateCommand,
    mut guard: HarnessUpdateGuard,
    stop: &CancellationToken,
) {
    let updates = &state.harness_updates;
    updates.edit(&state.store, kind, |record| {
        record.status = Status::Updating;
        record.message = "Starting the updater".into();
        record.started_at = Some(Utc::now());
        record.progress_percent = None;
    });
    let before = koko_drivers::binary::version_of(binary, &["--version"]).await;
    updates.edit(&state.store, kind, |record| record.version = before.clone());
    // A test build never runs a real harness's updater: the binary on PATH belongs to whoever runs the tests.
    #[cfg(test)]
    let run = async {
        let _ = (env, plan);
        Err::<(), _>(anyhow::anyhow!("Test builds never run a harness updater."))
    };
    #[cfg(not(test))]
    let on_progress = |progress: koko_drivers::update::Progress| {
        updates.edit(&state.store, kind, |record| {
            if let Some(step) = progress.step
                && record.message != step
            {
                record.message = step.into();
                record.progress_percent = None;
            }
            record.progress_percent = progress.percent.or(record.progress_percent);
        });
    };
    #[cfg(not(test))]
    let run = koko_drivers::update::run(plan, env, &state.paths.root, &on_progress);
    let ended = tokio::select! {
        result = run => match result {
            Ok(()) => Ended::Finished,
            Err(error) => Ended::Failed(error.to_string()),
        },
        _ = stop.cancelled() => Ended::Stopped,
        _ = state.shutdown.cancelled() => Ended::Failed("Koko closed while this was updating.".into()),
    };
    let after = koko_drivers::binary::version_of(binary, &["--version"]).await;
    state.provider_catalogs.invalidate().await;
    let record = updates.settle(&state.store, kind, |record| conclude(record, ended, before.as_deref(), after));
    // A send that waited goes out once the update is over and the agent still runs; one that failed refuses it cleanly.
    match record.status {
        Status::Updated | Status::Current => guard.finish(AgentUpdateWaitOutcome::Succeeded),
        // Stopped: nothing was replaced, and the send proceeds.
        Status::NotChecked => {}
        _ => guard.finish(AgentUpdateWaitOutcome::Failed),
    }
}

pub async fn run(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(30));
    let mut settings = state.settings.subscribe();
    loop {
        // Not awaited: an update can take many minutes, and the others keep their schedule.
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = interval.tick() => spawn_tick(&state),
            // Turning version checks on or off shows at once, not on the next tick.
            changed = settings.recv() => {
                if matches!(changed, Err(tokio::sync::broadcast::error::RecvError::Closed)) { break; }
                spawn_tick(&state);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state() -> (AppState, crate::network::testutil::TempDir) {
        let dir = crate::network::testutil::TempDir::new("harness-updates");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        (AppState::initialize_in_memory(&paths).unwrap(), dir)
    }

    #[test]
    fn daily_schedule_does_not_retry_recent_failures_or_restart_into_a_loop() {
        let mut record =
            HarnessUpdate { status: Status::Failed, checked_at: Some(Utc::now()), ..HarnessUpdate::unchecked(ProviderKind::Codex) };
        assert!(!due(&record));
        record.checked_at = Some(Utc::now() - chrono::Duration::hours(25));
        assert!(due(&record));
        record.latest_version = Some("0.170.0".into());
        assert!(!due(&record), "nothing newer is out");
        record.update_available = true;
        assert!(due(&record));
    }

    #[test]
    fn the_version_check_runs_once_a_day_and_compares_what_is_installed() {
        let now = Utc::now();
        let mut record = HarnessUpdate::unchecked(ProviderKind::Codex);
        assert!(version_check_due(&record, now), "never checked");
        record.latest_checked_at = Some(now - chrono::Duration::hours(23));
        assert!(!version_check_due(&record, now));
        record.latest_checked_at = Some(now - chrono::Duration::hours(24));
        assert!(version_check_due(&record, now));

        record.version = Some("codex-cli 0.167.0".into());
        record.latest_version = Some("0.170.0".into());
        assert!(compare(&record));
        record.version = Some("codex-cli 0.170.0".into());
        assert!(!compare(&record), "updated to it");
        record.latest_version = None;
        assert!(!compare(&record), "nothing known");
        let cursor = HarnessUpdate {
            version: Some("2026.10.30-0a1b2c3".into()),
            latest_version: Some("2026.11.17-f532c45".into()),
            ..HarnessUpdate::unchecked(ProviderKind::Cursor)
        };
        assert!(compare(&cursor));
    }

    #[tokio::test]
    async fn the_feed_is_cached_for_an_hour() {
        let (state, _dir) = test_state();
        let feed = Arc::new(FakeFeed::new([(ProviderKind::ClaudeCode, "2.1.330")]));
        state.harness_updates.set_feed(feed.clone());
        let source = Source::ClaudeNative { channel: "latest".into() };
        for _ in 0..3 {
            assert_eq!(state.harness_updates.latest(ProviderKind::ClaudeCode, &source).await.unwrap().as_deref(), Some("2.1.330"));
        }
        assert_eq!(feed.asked.lock().unwrap().len(), 1, "one request, then the cache");
        // An answer older than an hour is asked again.
        state.harness_updates.cache.lock().unwrap().get_mut(&source).unwrap().0 = Instant::now() - CACHE_FOR - Duration::from_secs(1);
        state.harness_updates.latest(ProviderKind::ClaudeCode, &source).await.unwrap();
        assert_eq!(feed.asked.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn turning_version_checks_off_asks_nothing_and_clears_what_was_found() {
        let (state, _dir) = test_state();
        let feed = Arc::new(FakeFeed::new([(ProviderKind::ClaudeCode, "99.0.0")]));
        state.harness_updates.set_feed(feed.clone());
        let mut changes = state.harness_updates.subscribe();
        let stale = HarnessUpdate {
            version: Some("2.1.0".into()),
            latest_version: Some("2.1.330".into()),
            update_available: true,
            latest_checked_at: Some(Utc::now()),
            ..HarnessUpdate::unchecked(ProviderKind::ClaudeCode)
        };
        state.harness_updates.save(&state.store, stale);
        assert!(changes.try_recv().unwrap().iter().any(|record| record.update_available), "clients hear about it");

        let mut settings = state.settings.get();
        settings.check_harness_versions = false;
        state.settings.set(settings).unwrap();
        check_versions(&state, true).await;
        let record = state.harness_updates.record(ProviderKind::ClaudeCode);
        assert!(!record.update_available && record.latest_version.is_none() && record.latest_checked_at.is_none(), "{record:?}");
        assert!(feed.asked.lock().unwrap().is_empty(), "nothing is asked while checks are off");
        assert!(changes.try_recv().unwrap().iter().all(|record| !record.update_available));

        // Once checked, a harness is not asked again the same day; a record that did not change is not resent.
        let mut settings = state.settings.get();
        settings.check_harness_versions = true;
        state.settings.set(settings).unwrap();
        check_versions(&state, false).await;
        let asked = feed.asked.lock().unwrap().len();
        while changes.try_recv().is_ok() {}
        check_versions(&state, false).await;
        assert_eq!(feed.asked.lock().unwrap().len(), asked, "checked today already");
        assert!(changes.try_recv().is_err(), "nothing changed, nothing sent");
    }

    #[tokio::test]
    async fn run_on_this_machine_queues_the_harnesses_with_updates() {
        let (state, _dir) = test_state();
        let result = start_local(&state, &[]);
        assert!(result.started.is_empty());
        assert_eq!(result.reason.as_deref(), Some("Every harness is up to date"));
        let flagged = HarnessUpdate { update_available: true, ..HarnessUpdate::unchecked(ProviderKind::GrokBuild) };
        state.harness_updates.save(&state.store, flagged);
        let result = start_local(&state, &[]);
        assert_eq!(result.started, [ProviderKind::GrokBuild]);
        assert!(state.harness_updates.requested.lock().unwrap().contains(&ProviderKind::GrokBuild));
        let mut settings = state.settings.get();
        settings.check_harness_versions = false;
        state.settings.set(settings).unwrap();
        state.harness_updates.save(&state.store, HarnessUpdate::unchecked(ProviderKind::GrokBuild));
        assert_eq!(start_local(&state, &[]).reason.as_deref(), Some("Version checks are off on this machine"));
    }

    #[tokio::test]
    async fn a_busy_agent_holds_up_only_its_own_update_and_can_be_stopped() {
        let (state, _dir) = test_state();
        let updates = &state.harness_updates;
        let _busy = state.orchestrator.hold_harness_gate_for_test(ProviderKind::Codex).await;
        for kind in [ProviderKind::Codex, ProviderKind::GrokBuild] {
            updates.request(&state.store, kind).unwrap();
        }
        let codex = updates.begin(ProviderKind::Codex).unwrap();
        assert!(updates.begin(ProviderKind::Codex).is_none(), "one attempt at a time");
        let mut changes = updates.subscribe();
        let waiting = wait_until_idle(&state, ProviderKind::Codex, false, &codex.stop);
        let others = async {
            while updates.record(ProviderKind::Codex).message != "Waiting for background work to finish" {
                changes.recv().await.unwrap();
            }
            let grok = updates.begin(ProviderKind::GrokBuild).unwrap();
            assert!(wait_until_idle(&state, ProviderKind::GrokBuild, false, &grok.stop).await.is_some(), "Grok Build is idle");
            updates.cancel(&state.store, ProviderKind::Codex).unwrap();
        };
        let (codex_ready, ()) = tokio::join!(waiting, others);
        assert!(codex_ready.is_none());
        let record = updates.record(ProviderKind::Codex);
        assert_eq!((record.status, record.message.as_str()), (Status::NotChecked, "Update stopped"));
        drop(codex);
        assert!(updates.request(&state.store, ProviderKind::Codex).is_ok(), "it can be asked for again");
    }

    #[tokio::test]
    async fn package_managers_take_turns_and_nobody_else_waits_for_them() {
        let (state, _dir) = test_state();
        let updates = &state.harness_updates;
        updates.request(&state.store, ProviderKind::Pi).unwrap();
        let using = updates.packages.clone().try_lock_owned().unwrap();
        let pi = updates.begin(ProviderKind::Pi).unwrap();
        assert!(wait_until_idle(&state, ProviderKind::Pi, false, &pi.stop).await.is_some(), "an updater of its own needs no turn");
        let mut changes = updates.subscribe();
        let finish = async {
            while updates.record(ProviderKind::Pi).message != "Waiting for another update to finish" {
                changes.recv().await.unwrap();
            }
            drop(using);
        };
        let (ready, ()) = tokio::join!(wait_until_idle(&state, ProviderKind::Pi, true, &pi.stop), finish);
        assert!(ready.is_some_and(|(_, turn)| turn.is_some()));
    }

    #[test]
    fn an_ended_update_is_judged_by_the_version_that_is_in() {
        let end = |ended, before: Option<&str>, after: Option<&str>| {
            let mut record = HarnessUpdate {
                status: Status::Updating,
                latest_version: Some("1.6.5".into()),
                ..HarnessUpdate::unchecked(ProviderKind::Antigravity)
            };
            conclude(&mut record, ended, before, after.map(str::to_string));
            record
        };
        let failed = || Ended::Failed("Update timed out after 20 minutes.".into());
        assert_eq!(end(Ended::Finished, Some("1.6.4"), Some("1.6.5")).status, Status::Updated);
        assert_eq!(end(Ended::Finished, Some("1.6.5"), Some("1.6.5")).status, Status::Current);
        // An updater that says it worked and changed nothing is no success.
        let unchanged = end(Ended::Finished, Some("1.6.4"), Some("1.6.4"));
        assert_eq!(unchanged.status, Status::Failed);
        assert!(unchanged.update_available && unchanged.message.contains("1.6.4 is still installed"), "{unchanged:?}");
        // One that was cut off after it replaced the program is.
        assert_eq!(end(failed(), Some("1.6.4"), Some("1.6.5")).status, Status::Updated);
        let timed_out = end(failed(), Some("1.6.4"), Some("1.6.4"));
        assert!(timed_out.status == Status::Failed && timed_out.message.contains("timed out"));
        assert_eq!(end(Ended::Finished, Some("1.6.4"), None).status, Status::Failed);
        assert_eq!(end(Ended::Stopped, Some("1.6.4"), Some("1.6.4")).status, Status::NotChecked);
        assert_eq!(end(Ended::Stopped, Some("1.6.4"), None).status, Status::Failed, "stopping broke it");
    }

    #[test]
    fn a_restart_takes_up_a_waiting_update_and_checks_an_interrupted_one() {
        let (state, _dir) = test_state();
        let now = Some(Utc::now());
        for (kind, status) in [(ProviderKind::Codex, Status::Waiting), (ProviderKind::GrokBuild, Status::Updating)] {
            let record = HarnessUpdate { status, latest_checked_at: now, started_at: now, ..HarnessUpdate::unchecked(kind) };
            state.harness_updates.save(&state.store, record);
        }
        let restarted = HarnessUpdates::new(&state.store).unwrap();
        assert_eq!(restarted.record(ProviderKind::Codex).status, Status::Waiting);
        assert!(restarted.requested.lock().unwrap().contains(&ProviderKind::Codex));
        let interrupted = restarted.record(ProviderKind::GrokBuild);
        assert_eq!((interrupted.status, interrupted.started_at), (Status::Failed, None));
        assert!(version_check_due(&interrupted, Utc::now()), "the next check finds out which version is in");
        assert!(!restarted.requested.lock().unwrap().contains(&ProviderKind::GrokBuild));
    }

    #[test]
    fn a_second_update_request_is_refused_typed_instead_of_queueing() {
        let (state, _dir) = test_state();
        state.harness_updates.request(&state.store, ProviderKind::Codex).unwrap();
        let refused = state.harness_updates.request(&state.store, ProviderKind::Codex).unwrap_err();
        assert_eq!(refused, AgentUpdateRefused::AlreadyRunning { kind: ProviderKind::Codex });
        let problem = crate::problem::problem_from(&refused.into());
        assert_eq!(problem.subject.as_deref(), Some(crate::orchestrator::AGENT_UPDATE_RUNNING_SUBJECT));
        assert!(problem.title.is_some() && problem.hint.is_some());
        // An agent with no harness update record is refused, never a panic.
        assert_eq!(
            state.harness_updates.request(&state.store, ProviderKind::Acp).unwrap_err(),
            AgentUpdateRefused::Disabled { kind: ProviderKind::Acp }
        );
    }

    #[tokio::test]
    async fn an_agent_disabled_while_its_update_queued_is_refused_when_it_starts_and_publishes() {
        let (state, _dir) = test_state();
        let mut settings = state.settings.get();
        settings.check_harness_versions = false;
        state.settings.set(settings).unwrap();
        state.harness_updates.request(&state.store, ProviderKind::Codex).unwrap();
        // Disabled after queueing, before the update starts.
        let mut settings = state.settings.get();
        settings.disabled_providers.insert(ProviderKind::Codex);
        state.settings.set(settings).unwrap();
        let mut changes = state.harness_updates.subscribe();
        tick(state.clone()).await;
        let record = state.harness_updates.record(ProviderKind::Codex);
        assert_eq!(record.status, Status::Unsupported, "{record:?}");
        assert!(record.message.contains("disabled"), "{record:?}");
        assert!(!state.harness_updates.requested.lock().unwrap().contains(&ProviderKind::Codex));
        let published = changes.try_recv().expect("the refused update publishes its status");
        assert!(published.iter().any(|record| record.kind == ProviderKind::Codex && record.status == Status::Unsupported));
    }
}
