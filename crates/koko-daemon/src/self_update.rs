//! The daemon's own updater verifies the release archive against an independently
//! provisioned public key before replacing binaries and restarting under the service manager.
//! It runs on the maintenance cadence when `auto_update_daemon` is on, or on
//! request from a client, and only while no turn, approval, background task or
//! queued message is in flight. A check that finds a newer release also
//! downloads and verifies its archive in the background and keeps it cached
//! under `update-downloads`, so the install that is later asked for starts
//! without downloading; a newer release replaces the cached archive and a
//! failed or partial background download never blocks the manual path, which
//! resumes or restarts the download and verifies again before swapping.
//! A daemon the desktop app started never replaces itself: that binary belongs to the installed app, which `app_update` updates instead.
//!
//! Stable reads the latest GitHub Release. Dev also reads the fixed `dev-feed`
//! prerelease manifest (`latest-nightly.json`, replaced on each nightly) and
//! takes the newer SemVer. Switching tracks never downgrades.
use crate::state::AppState;
use anyhow::{Context, Result, anyhow, bail};
use chrono::Utc;
use koko_protocol::process::NoWindow;
use koko_protocol::{DaemonUpdate, DaemonUpdateStatus as Status, UpdateTrack};
use koko_store::Store;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const META_KEY: &str = "daemon_update";
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Exit status after a successful swap under systemd, so `Restart=on-failure`
/// starts the new binary.
pub const RESTART_EXIT_CODE: i32 = 75;

pub struct DaemonUpdates {
    record: Mutex<DaemonUpdate>,
    network: std::sync::OnceLock<std::sync::Weak<crate::network::Network>>,
    requested: AtomicBool,
    worker: tokio::sync::Mutex<()>,
    /// The version a background pre-download is fetching, so checks do not start a second one
    /// and an install waits for it instead of downloading the same archive twice.
    prefetching: Mutex<Option<String>>,
    /// A newer release offered while a pre-download runs; fetched next, replacing the cache.
    prefetch_next: Mutex<Option<Release>>,
    /// A test build is a development build, which never replaces itself; the machine-network tests
    /// set this to see a request get as far as being queued.
    #[cfg(test)]
    pub(crate) allow_development: AtomicBool,
    /// Loopback feeds a test serves in place of GitHub's.
    #[cfg(test)]
    pub(crate) test_feeds: Mutex<Option<Feeds>>,
}

impl DaemonUpdates {
    pub fn new(store: &Store) -> Result<Self> {
        let mut record =
            store.meta_get(META_KEY)?.and_then(|value| serde_json::from_str::<DaemonUpdate>(&value).ok()).unwrap_or_else(|| DaemonUpdate {
                update_id: None,
                target_version: None,
                download_percent: None,
                busy_thread: None,
                status: Status::NotChecked,
                message: "Not checked yet".into(),
                current_version: CURRENT_VERSION.into(),
                latest_version: None,
                checked_at: None,
            });
        reconcile_restart(&mut record, CURRENT_VERSION);
        Ok(Self {
            record: Mutex::new(record),
            network: std::sync::OnceLock::new(),
            requested: AtomicBool::new(false),
            worker: tokio::sync::Mutex::new(()),
            prefetching: Mutex::new(None),
            prefetch_next: Mutex::new(None),
            #[cfg(test)]
            allow_development: AtomicBool::new(false),
            #[cfg(test)]
            test_feeds: Mutex::new(None),
        })
    }

    pub fn attach_network(&self, network: &std::sync::Arc<crate::network::Network>) {
        let _ = self.network.set(std::sync::Arc::downgrade(network));
        network.set_update(self.get());
    }

    pub fn get(&self) -> DaemonUpdate {
        self.record.lock().unwrap().clone()
    }

    fn save(&self, store: &Store, record: DaemonUpdate) {
        if let Err(error) = store.meta_set(META_KEY, &serde_json::to_string(&record).expect("serializable record")) {
            tracing::error!(%error, "could not persist daemon update status");
        }
        *self.record.lock().unwrap() = record.clone();
        if let Some(network) = self.network.get().and_then(|network| network.upgrade()) {
            network.set_update(record);
        }
    }

    /// Record progress made elsewhere: the desktop app's update (`app_update`).
    pub(crate) fn record(&self, store: &Store, record: DaemonUpdate) {
        self.save(store, record);
    }

    /// Queue an install; the worker picks it up on its next pass.
    pub fn request(&self, store: &Store) -> DaemonUpdate {
        let record = self.get();
        if matches!(record.status, Status::Updating | Status::Restarting) {
            return record;
        }
        self.requested.store(true, Ordering::SeqCst);
        self.begin_attempt(store, None)
    }

    pub(crate) fn begin_attempt(&self, store: &Store, target: Option<String>) -> DaemonUpdate {
        let mut record = self.get();
        record.update_id = Some(uuid::Uuid::now_v7().to_string());
        record.target_version = target;
        record.download_percent = None;
        record.busy_thread = None;
        record.status = Status::Waiting;
        record.message = "Waiting for running work to finish".into();
        self.save(store, record.clone());
        record
    }
}

/// Whether `version` is at least `target` (same version or newer in semver precedence).
fn reached(version: &str, target: &str) -> bool {
    version == target || newer(version, target)
}

/// Reconcile a persisted update attempt on startup. Running the target (or a newer) version
/// completes the attempt, including upgrades from older daemons that did not record `update_id`
/// or `target_version`; rolling back to an older version fails.
fn reconcile_restart(record: &mut DaemonUpdate, version: &str) {
    let pending = matches!(record.status, Status::Checking | Status::Waiting | Status::Updating | Status::Restarting);
    let wanted = record.target_version.as_deref().or(record.latest_version.as_deref()).map(str::to_string);
    if pending {
        let completed = match wanted.as_deref() {
            Some(target) => reached(version, target),
            None => newer(version, &record.current_version),
        };
        record.status = if completed { Status::Current } else { Status::Failed };
        record.message =
            if completed { format!("Updated to {version}") } else { "The requested version did not start. Retry the update.".into() };
        if completed && record.target_version.is_none() {
            record.target_version = wanted.or_else(|| Some(version.into()));
        }
        record.checked_at = Some(Utc::now());
    } else if record.status == Status::Failed
        && wanted.as_deref().is_some_and(|target| reached(version, target))
        && (newer(version, &record.current_version) || record.message.starts_with("The requested version did not start"))
    {
        record.status = Status::Current;
        record.message = format!("Updated to {version}");
        if record.target_version.is_none() {
            record.target_version = wanted;
        }
        record.checked_at = Some(Utc::now());
    }
    record.current_version = version.into();
}

// ---- release feed ----------------------------------------------------------

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(format!("kokod/{CURRENT_VERSION}"))
        .timeout(Duration::from_secs(120))
        .connect_timeout(Duration::from_secs(15))
        .build()?)
}

/// Where each track's newest release is announced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Feeds {
    /// dist's manifest of the latest (non-prerelease) GitHub release; its `announcement_tag` names it.
    pub stable: String,
    /// The fixed `dev-feed` prerelease manifest (`latest-nightly.json`); its version names the newest nightly.
    pub dev: String,
}

#[cfg(not(test))]
const STABLE_FEED: &str = "https://github.com/efrizalde/koko/releases/latest/download/dist-manifest.json";
#[cfg(not(test))]
const DEV_FEED: &str = "https://github.com/efrizalde/koko/releases/download/dev-feed/latest-nightly.json";

fn feeds(state: &AppState) -> Option<Feeds> {
    #[cfg(test)]
    {
        // Tests never reach for the network.
        state.daemon_updates.test_feeds.lock().unwrap().clone()
    }
    #[cfg(not(test))]
    {
        let _ = state;
        Some(Feeds { stable: STABLE_FEED.into(), dev: DEV_FEED.into() })
    }
}

async fn read_json(client: &reqwest::Client, url: &str) -> Result<serde_json::Value> {
    client.get(url).send().await?.error_for_status()?.json().await.context("read the release manifest")
}

#[derive(Debug, Clone)]
struct Release {
    tag: String,
    version: String,
}

impl Release {
    fn stable(tag: &str) -> Result<Self> {
        let version = tag.strip_prefix("release-v").or_else(|| tag.strip_prefix('v')).context("Invalid stable release tag")?;
        let semver = semver::Version::parse(version).context("Invalid stable release version")?;
        anyhow::ensure!(semver.pre.is_empty() && semver.build.is_empty(), "Stable feed did not name a stable release");
        Ok(Self { tag: tag.into(), version: version.into() })
    }

    fn dev(version: &str) -> Result<Self> {
        let version = version.strip_prefix('v').unwrap_or(version);
        let semver = semver::Version::parse(version).context("Invalid dev release version")?;
        anyhow::ensure!(semver.build.is_empty(), "Dev feed did not name a nightly release");
        // A nightly carries a plain version under its `nightly-vX.Y.Z` tag; a legacy dev
        // build carries `X.Y.Z-dev.N` under `vX.Y.Z-dev.N`. Nothing else is a dev release.
        if semver.pre.is_empty() {
            return Ok(Self { tag: format!("nightly-v{version}"), version: version.into() });
        }
        let valid = semver.pre.as_str().strip_prefix("dev.").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        anyhow::ensure!(valid, "Dev feed did not name a nightly release");
        Ok(Self { tag: format!("v{version}"), version: version.into() })
    }

    fn archive_base(&self, repo: &str) -> String {
        format!("https://github.com/{repo}/releases/download/{}", self.tag)
    }
}

async fn stable_release(client: &reqwest::Client, feeds: &Feeds) -> Result<Release> {
    let manifest = read_json(client, &feeds.stable).await?;
    Release::stable(manifest["announcement_tag"].as_str().context("The release manifest has no tag")?)
}

async fn dev_release(client: &reqwest::Client, feeds: &Feeds) -> Result<Release> {
    let manifest = read_json(client, &feeds.dev).await?;
    Release::dev(manifest["version"].as_str().context("The dev feed has no version")?)
}

/// The newest release `track` offers, from what each feed answered. Dev also takes stable releases, so a
/// stable version that overtakes the dev line reaches both tracks, and a missing dev feed (before the first
/// dev release) only matters when the stable one fails too.
fn track_latest(track: UpdateTrack, stable: Result<Release>, dev: Option<Result<Release>>) -> Result<Release> {
    match (track, dev) {
        (UpdateTrack::Stable, _) | (UpdateTrack::Dev, None) => stable,
        (UpdateTrack::Dev, Some(dev)) => match (stable, dev) {
            (Ok(stable), Ok(dev)) => Ok(if newer(&dev.version, &stable.version) { dev } else { stable }),
            (Ok(version), Err(_)) | (Err(_), Ok(version)) => Ok(version),
            (Err(error), Err(_)) => Err(error),
        },
    }
}

async fn latest_release(client: &reqwest::Client, feeds: &Feeds, track: UpdateTrack) -> Result<Release> {
    let stable = stable_release(client, feeds).await;
    let dev = match track {
        UpdateTrack::Stable => None,
        UpdateTrack::Dev if feeds.dev.is_empty() => None,
        UpdateTrack::Dev => Some(dev_release(client, feeds).await),
    };
    track_latest(track, stable, dev)
}

/// The newest version this daemon's update track offers, when it can be read.
pub async fn feed_latest(state: &AppState) -> Option<String> {
    let feeds = feeds(state)?;
    latest_release(&http().ok()?, &feeds, state.settings.get().update_track).await.ok().map(|release| release.version)
}

fn parse_version(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version.trim().trim_start_matches('v')).ok()
}

/// Whether `latest` is a newer release than `current`, in semver precedence: `0.2.0-dev.10` is newer
/// than `0.2.0-dev.9` and older than `0.2.0`.
pub fn newer(latest: &str, current: &str) -> bool {
    match (parse_version(latest), parse_version(current)) {
        (Some(a), Some(b)) => a.cmp_precedence(&b).is_gt(),
        _ => false,
    }
}

/// Whether a machine on `track` takes `version`: Stable never takes a prerelease.
pub fn on_track(track: UpdateTrack, version: &str) -> bool {
    track == UpdateTrack::Dev || parse_version(version).is_some_and(|version| version.pre.is_empty())
}

fn archive_name() -> Result<String> {
    let arch = match std::env::consts::ARCH {
        arch @ ("x86_64" | "aarch64") => arch,
        other => bail!("No published build for {other}. Install from source instead."),
    };
    let (os, extension) = match std::env::consts::OS {
        "macos" => ("apple-darwin", "tar.xz"),
        "linux" => ("unknown-linux-musl", "tar.xz"),
        "windows" if arch == "x86_64" => ("pc-windows-msvc", "zip"),
        other => bail!("No published build for {other} {arch}. Install from source instead."),
    };
    Ok(format!("koko-{arch}-{os}.{extension}"))
}

// ---- install -----------------------------------------------------------------

/// Why this daemon must not replace itself, if it must not.
pub(crate) fn unsupported(state: &AppState) -> Option<String> {
    if state.desktop_managed.load(Ordering::SeqCst) {
        return Some("Managed by the Koko desktop app on this machine; updating the app updates it.".into());
    }
    #[cfg(test)]
    let development = !state.daemon_updates.allow_development.load(Ordering::SeqCst);
    #[cfg(not(test))]
    let development = true;
    if cfg!(debug_assertions) && development {
        return Some("Development build; rebuild it instead.".into());
    }
    let exe = std::env::current_exe().ok()?;
    if exe.components().any(|part| part.as_os_str().to_string_lossy().ends_with(".app")) {
        return Some("Runs from an app bundle; update the app instead.".into());
    }
    if cfg!(windows) && exe.parent().is_some_and(|dir| crate::askpass::is_windows_desktop_app(&dir.join("Koko.exe"))) {
        return Some("Runs from the Koko desktop install; update the app instead.".into());
    }
    None
}

fn find_binary(root: &Path, name: &str) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(dir).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.file_name().is_some_and(|file| file == name) {
                return Some(path);
            }
        }
    }
    None
}

/// Atomically put `source` in place of `dest`, which may be the running binary.
fn replace_binary(source: &Path, dest: &Path) -> Result<()> {
    let dir = dest.parent().context("binary has no parent directory")?;
    let staged = dir.join(format!(".{}.new", dest.file_name().unwrap_or_default().to_string_lossy()));
    std::fs::copy(source, &staged).with_context(|| format!("write {}", staged.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(windows)]
    {
        // A running executable cannot be overwritten, but it can be renamed away.
        let old = dir.join(format!(".{}.old", dest.file_name().unwrap_or_default().to_string_lossy()));
        let _ = std::fs::remove_file(&old);
        if dest.exists() {
            std::fs::rename(dest, &old)?;
        }
    }
    std::fs::rename(&staged, dest).with_context(|| format!("replace {}", dest.display()))?;
    Ok(())
}

async fn verify_release_archive(key: &Path, signature: &Path, archive: &Path) -> Result<()> {
    let status = tokio::process::Command::new("openssl")
        .no_window()
        .args(["dgst", "-sha256", "-verify"])
        .arg(key)
        .arg("-signature")
        .arg(signature)
        .arg(archive)
        .kill_on_drop(true)
        .output()
        .await
        .context("Install OpenSSL to verify Koko daemon updates.")?;
    if !status.status.success() {
        bail!("The downloaded archive signature is invalid. Check the trusted Koko release key and try again.");
    }
    Ok(())
}

/// The independently provisioned release public key, when one is installed.
fn release_key() -> Option<PathBuf> {
    std::env::var_os("KOKO_RELEASE_PUBLIC_KEY")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().join(".config/koko/release-public.pem")))
        .filter(|path| path.is_file())
}

fn archive_file_name(version: &str, name: &str) -> String {
    format!("daemon-{version}-{name}")
}

/// Drop cached daemon archives of every release but `keep`: a newer release replaces the cached one.
fn prune_cached_archives(downloads: &Path, keep: &str) {
    let Ok(entries) = std::fs::read_dir(downloads) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("daemon-") && !name.starts_with(keep) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Fetch `release`'s archive into the download cache (resuming a partial, reusing a completed
/// download) and return it with its detached signature. `report` records download progress on
/// the update record, as an install does; a background pre-download stays silent.
async fn fetch_archive(
    state: &AppState,
    client: &reqwest::Client,
    release: &Release,
    base: &str,
    report: bool,
) -> Result<(PathBuf, Vec<u8>)> {
    let version = &release.version;
    let name = archive_name()?;
    let signature = client.get(format!("{base}/{name}.koko.sig")).send().await?.error_for_status()?.bytes().await?.to_vec();
    // The archive streams to a partial file under the data root and resumes
    // across interruptions and restarts; a completed download from an earlier
    // attempt is reused. Either way the signature check runs on the
    // completed file, and a file that fails it is discarded.
    let downloads = state.paths.root.join("update-downloads");
    let file_name = archive_file_name(version, &name);
    let archive_path = match crate::update_download::completed(&downloads, &file_name) {
        Some(done) => done,
        None => {
            let mut last_percent = None;
            crate::update_download::download(
                &crate::update_download::download_client()?,
                &format!("{base}/{name}"),
                &downloads,
                "daemon",
                &file_name,
                &crate::update_download::DownloadPolicy::default(),
                &mut |have, total| {
                    if !report {
                        return;
                    }
                    let percent = total.filter(|total| *total > 0).map(|total| ((have * 100 / total).min(100)) as u8);
                    if percent != last_percent {
                        let mut record = state.daemon_updates.get();
                        record.download_percent = percent;
                        record.message = format!("Downloading {version}…");
                        state.daemon_updates.save(&state.store, record);
                        last_percent = percent;
                    }
                },
            )
            .await?
        }
    };
    Ok((archive_path, signature))
}

/// Download and verify `release` into the cache without installing it. A completed cache hit
/// needs no network (the install verifies it again before swapping). An archive that fails
/// verification is discarded, never kept.
async fn prefetch_release(state: &AppState, release: &Release, base: &str, key: &Path) -> Result<PathBuf> {
    let downloads = state.paths.root.join("update-downloads");
    let file_name = archive_file_name(&release.version, &archive_name()?);
    if let Some(done) = crate::update_download::completed(&downloads, &file_name) {
        prune_cached_archives(&downloads, &file_name);
        return Ok(done);
    }
    let (archive_path, signature) = fetch_archive(state, &http()?, release, base, false).await?;
    let stage = std::env::temp_dir().join(format!("koko-update-prefetch-{}", uuid::Uuid::now_v7()));
    std::fs::create_dir_all(&stage)?;
    let verified = async {
        let signature_path = stage.join("archive.sig");
        std::fs::write(&signature_path, &signature)?;
        verify_release_archive(key, &signature_path, &archive_path).await
    }
    .await;
    let _ = std::fs::remove_dir_all(&stage);
    if let Err(error) = verified {
        let _ = std::fs::remove_file(&archive_path);
        return Err(error);
    }
    prune_cached_archives(&downloads, &file_name);
    Ok(archive_path)
}

/// Fetch and verify the offered release in the background, best effort: no key, an unsupported
/// install, a download already running or one already installing all skip it, and a failure is
/// only logged. Installing still waits for the explicit request.
fn prefetch_in_background(state: AppState, release: Release) {
    #[cfg(test)]
    if state.daemon_updates.test_feeds.lock().unwrap().is_some() {
        // Tests never reach for the network; `prefetch_release` is tested against a loopback feed.
        return;
    }
    if unsupported(&state).is_some() || matches!(state.daemon_updates.get().status, Status::Updating | Status::Restarting) {
        return;
    }
    {
        let mut prefetching = state.daemon_updates.prefetching.lock().unwrap();
        if let Some(running) = prefetching.as_ref() {
            // A newer offer queues behind the running download instead of being dropped.
            if *running != release.version {
                *state.daemon_updates.prefetch_next.lock().unwrap() = Some(release);
            }
            return;
        }
        *prefetching = Some(release.version.clone());
    }
    // Clears the running mark even if the task panics, so an install never waits forever.
    struct PrefetchGuard(AppState);
    impl Drop for PrefetchGuard {
        fn drop(&mut self) {
            *self.0.daemon_updates.prefetching.lock().unwrap() = None;
            *self.0.daemon_updates.prefetch_next.lock().unwrap() = None;
        }
    }
    tokio::spawn(async move {
        let _guard = PrefetchGuard(state.clone());
        let mut release = release;
        loop {
            let result = async {
                let key = release_key().context("no trusted Koko release public key is provisioned")?;
                let repo = crate::github::configured_koko_repo()?;
                prefetch_release(&state, &release, &release.archive_base(&repo), &key).await
            }
            .await;
            if let Err(error) = result {
                tracing::debug!(version = %release.version, "daemon update pre-download did not finish: {error:#}");
            }
            let next = state.daemon_updates.prefetch_next.lock().unwrap().take();
            match next {
                Some(next) if next.version != release.version => {
                    *state.daemon_updates.prefetching.lock().unwrap() = Some(next.version.clone());
                    release = next;
                }
                _ => break,
            }
        }
    });
}

/// Install the release. `Ok(false)` means the drain deferred: work started
/// during the download, admission has resumed, and the caller waits and retries.
async fn install(state: &AppState, client: &reqwest::Client, release: &Release) -> Result<bool> {
    let version = &release.version;
    let key = release_key().context("Provision a trusted Koko release public key before updating the daemon.")?;
    let exe = std::env::current_exe()?.canonicalize()?;
    let dir = exe.parent().context("binary has no parent directory")?.to_path_buf();
    let probe = dir.join(".koko-update-probe");
    std::fs::write(&probe, b"").with_context(|| format!("{} is not writable by this user", dir.display()))?;
    let _ = std::fs::remove_file(&probe);

    let repo = crate::github::configured_koko_repo()?;
    let base = release.archive_base(&repo);
    // A background pre-download of this archive may still be running; wait for it and reuse
    // its verified cache instead of downloading the same bytes twice.
    while state.daemon_updates.prefetching.lock().unwrap().is_some() {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let (archive_path, signature) = fetch_archive(state, client, release, &base, true).await?;
    // Drain before the swap (#305): admission closes, so work that started
    // during the download is named as a blocker instead of being interrupted
    // by the restart, and nothing new can start between the check and the
    // swap. No wait here: the busy check already waited, and a deferral
    // resumes admission and retries on the next pass.
    let drain = crate::drain::drain(state, "an update", Duration::ZERO).await;
    if !drain.settled {
        let mut record = state.daemon_updates.get();
        record.download_percent = None;
        record.status = Status::Waiting;
        record.message = format!("{version} is ready. Waiting for running work to finish ({})", crate::drain::summarize(&drain.blockers));
        state.daemon_updates.save(&state.store, record);
        return Ok(false);
    }
    let mut record = state.daemon_updates.get();
    record.download_percent = None;
    record.message = format!("Installing {version}…");
    state.daemon_updates.save(&state.store, record);

    let stage = std::env::temp_dir().join(format!("koko-update-{}", uuid::Uuid::now_v7()));
    std::fs::create_dir_all(&stage)?;
    let result = async {
        let signature_path = stage.join("archive.sig");
        std::fs::write(&signature_path, &signature)?;
        if let Err(error) = verify_release_archive(&key, &signature_path, &archive_path).await {
            // A corrupt or spliced download never installs and is not kept:
            // the next attempt starts from a fresh download.
            let _ = std::fs::remove_file(&archive_path);
            return Err(error);
        }
        let output = tokio::process::Command::new("tar")
            .no_window()
            .arg("-xf")
            .arg(&archive_path)
            .arg("-C")
            .arg(&stage)
            .output()
            .await
            .context("run tar; install tar and xz on this machine")?;
        if !output.status.success() {
            bail!("Unable to unpack the release archive: {}", String::from_utf8_lossy(&output.stderr).trim());
        }
        let daemon_name = exe.file_name().context("binary name")?.to_string_lossy().to_string();
        let new_daemon = find_binary(&stage, &daemon_name).with_context(|| format!("the archive has no {daemon_name}"))?;
        replace_binary(&new_daemon, &exe)?;
        // The CLI ships in the same archive; keep it in step when it sits beside us (in `bin` on Windows desktop installs).
        let cli_name = if cfg!(windows) { "koko.exe" } else { "koko" };
        let cli_dest = if cfg!(windows) {
            let bin_cli = dir.join("bin").join("koko.exe");
            let sibling_cli = dir.join("koko.exe");
            if bin_cli.is_file() {
                Some(bin_cli)
            } else if sibling_cli.is_file() && !crate::askpass::is_windows_desktop_app(&sibling_cli) {
                Some(sibling_cli)
            } else {
                None
            }
        } else {
            let sibling_cli = dir.join("koko");
            sibling_cli.is_file().then_some(sibling_cli)
        };
        if let Some(cli_dest) = cli_dest
            && let Some(new_cli) = find_binary(&stage, cli_name)
        {
            replace_binary(&new_cli, &cli_dest)?;
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let _ = std::fs::remove_dir_all(&stage);
    if result.is_ok() {
        let _ = std::fs::remove_file(&archive_path);
    }
    result.map(|()| true)
}

// ---- scheduling --------------------------------------------------------------

fn due(record: &DaemonUpdate) -> bool {
    record.checked_at.is_none_or(|at| Utc::now().signed_duration_since(at).num_hours() >= 24)
}

/// Anything a restart would interrupt. Automatic updates also wait for open
/// terminals; a requested update treats those as the user's call.
pub(crate) async fn busy(state: &AppState, automatic: bool) -> Result<bool> {
    let activity = crate::maintenance::activity(state).await?;
    Ok(activity.running_threads > 0
        || activity.live_sessions != activity.idle_sessions
        || activity.queued_messages > 0
        // A sign-in waiting in a browser or for a code isn't a terminal, and a restart would end it.
        || activity.sign_ins > 0
        || (automatic && activity.terminals > 0))
}

/// Ask the feed for the newest version and record whether it is newer. A newer release is
/// downloaded and verified in the background, so a later install starts at once.
pub async fn check(state: &AppState) -> DaemonUpdate {
    let (record, release) = check_release(state).await;
    if record.status == Status::Available
        && let Some(release) = release
    {
        prefetch_in_background(state.clone(), release);
    }
    record
}

async fn check_release(state: &AppState) -> (DaemonUpdate, Option<Release>) {
    let mut record = state.daemon_updates.get();
    if let Some(reason) = unsupported(state) {
        record.status = Status::Unsupported;
        record.message = reason;
        record.checked_at = Some(Utc::now());
        state.daemon_updates.save(&state.store, record.clone());
        return (record, None);
    }
    record.status = Status::Checking;
    record.message = "Checking the release feed…".into();
    state.daemon_updates.save(&state.store, record.clone());
    let track = state.settings.get().update_track;
    let latest = async { latest_release(&http()?, &feeds(state).context("Koko release updates are not configured")?, track).await }.await;
    record.checked_at = Some(Utc::now());
    match &latest {
        Ok(release) => {
            let latest = &release.version;
            if newer(latest, CURRENT_VERSION) {
                record.status = Status::Available;
                record.message = format!("{latest} is available");
            } else {
                record.status = Status::Current;
                record.message = if on_track(track, CURRENT_VERSION) {
                    "Up to date".into()
                } else {
                    // Dev → Stable never downgrades: the dev build stays until a stable release passes it.
                    format!("Up to date. Stays on {CURRENT_VERSION} until a stable release is newer")
                };
            }
            record.latest_version = Some(latest.clone());
        }
        Err(error) => {
            record.status = Status::Failed;
            record.message = format!("Unable to check the release feed: {error:#}");
        }
    }
    state.daemon_updates.save(&state.store, record.clone());
    (record, latest.ok())
}

pub async fn tick(state: AppState) {
    let Ok(_worker) = state.daemon_updates.worker.try_lock() else { return };
    let manual = state.daemon_updates.requested.load(Ordering::SeqCst);
    let settings = state.settings.get();
    let record = state.daemon_updates.get();
    // "Keep all machines on the same version" (`follow_updates`) implies automatic updates whenever
    // another online member runs a newer version on this machine's track, regardless of local `auto_update_daemon`.
    let follow = crate::network::updates::follow_version(&state);
    let auto = settings.auto_update_daemon || follow.is_some();
    let due_now = due(&record) || follow.as_deref().is_some_and(|version| !crate::network::updates::follow_attempted(&state, version));
    if !manual && (!auto || !due_now || state.saving_power() || unsupported(&state).is_some()) {
        return;
    }
    if !manual && !settings.auto_update_daemon && follow.is_some() && busy(&state, true).await.unwrap_or(true) {
        return;
    }
    let finish = |record: DaemonUpdate| {
        state.daemon_updates.save(&state.store, record);
        state.daemon_updates.requested.store(false, Ordering::SeqCst);
    };
    let (mut record, release) = check_release(&state).await;
    let Some(release) = release.filter(|_| record.status == Status::Available) else {
        if !manual && let Some(version) = &follow {
            let _ = crate::network::updates::mark_follow_attempted(&state, version);
        }
        finish(record);
        return;
    };
    let latest = &release.version;
    let still_auto = state.settings.get().auto_update_daemon || crate::network::updates::follow_version(&state).is_some();
    if !manual && !still_auto {
        finish(record);
        return;
    }
    if !manual {
        record = state.daemon_updates.begin_attempt(&state.store, Some(latest.clone()));
    }
    record.target_version = Some(latest.clone());
    match busy(&state, !manual).await {
        Ok(false) => {}
        Ok(true) => {
            record.status = Status::Waiting;
            record.message = format!("{latest} is ready. Waiting for running work to finish");
            record.busy_thread =
                state.store.threads_running().ok().and_then(|threads| threads.into_iter().next()).map(|thread| thread.title);
            state.daemon_updates.save(&state.store, record);
            // Download and verify while the work finishes, so the restart decision is the only wait left.
            prefetch_in_background(state.clone(), release.clone());
            if !manual {
                state.daemon_updates.requested.store(true, Ordering::SeqCst);
            }
            return;
        }
        Err(error) => {
            record.status = Status::Failed;
            record.message = format!("{error:#}");
            finish(record);
            return;
        }
    }
    if !manual && let Some(version) = &follow {
        let _ = crate::network::updates::mark_follow_attempted(&state, version);
    }
    record.status = Status::Updating;
    record.busy_thread = None;
    record.message = format!("Downloading {latest}…");
    state.daemon_updates.save(&state.store, record.clone());
    let result = tokio::select! {
        result = async { install(&state, &http()?, &release).await } => result,
        _ = state.shutdown.cancelled() => Err(anyhow!("Update interrupted by daemon shutdown. Retry the update.")),
    };
    match result {
        Ok(false) => {
            // The drain deferred and admission resumed; look again next pass.
            state.daemon_updates.requested.store(true, Ordering::SeqCst);
        }
        Ok(true) => {
            record.status = Status::Restarting;
            record.message = format!("Restarting on {latest}");
            finish(record);
            tracing::info!(version = %latest, "daemon updated; restarting");
            state.network.broadcast_update().await;
            state.restart_pending.store(true, Ordering::SeqCst);
            state.shutdown.cancel();
        }
        Err(error) => {
            // A settled drain kept admission closed for the swap; a failed
            // install resumes it instead of leaving the daemon closed.
            crate::drain::cancel(&state).await;
            record.status = Status::Failed;
            record.message = format!("{error:#}");
            finish(record);
        }
    }
}

pub async fn run(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(30));
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = interval.tick() => tick(state.clone()).await,
        }
    }
}

/// Hand over to the freshly installed binary after the graceful shutdown.
/// Under systemd the unit restarts us on a non-zero exit; anywhere else we
/// start the replacement ourselves with the same arguments and log file.
pub fn restart(log_file: &Path, exe: Option<PathBuf>) -> ! {
    if std::env::var_os("INVOCATION_ID").is_some() {
        std::process::exit(RESTART_EXIT_CODE);
    }
    // The installed path, not what this process reports for itself after the swap: Linux names a replaced binary
    // `<path> (deleted)`. An app update may name the new daemon itself.
    let exe = exe.unwrap_or_else(|| {
        let exe = std::env::current_exe().expect("current executable");
        crate::login_service::installed_binary(exe.clone()).unwrap_or(exe)
    });
    let mut command = std::process::Command::new(exe).no_window();
    command.args(std::env::args_os().skip(1)).stdin(std::process::Stdio::null());
    match std::fs::OpenOptions::new().append(true).create(true).open(log_file) {
        Ok(log) => {
            let err = log.try_clone().expect("clone log handle");
            command.stdout(log).stderr(err);
        }
        Err(_) => {
            command.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    match command.spawn() {
        Ok(_) => std::process::exit(0),
        Err(error) => {
            tracing::error!(%error, "could not start the updated daemon");
            std::process::exit(RESTART_EXIT_CODE)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_succeeds_on_target_or_newer_and_fails_on_rollback() {
        let record = || DaemonUpdate {
            update_id: Some("attempt".into()),
            target_version: Some("0.23.0".into()),
            download_percent: None,
            busy_thread: None,
            status: Status::Restarting,
            message: String::new(),
            current_version: "0.22.1".into(),
            latest_version: Some("0.23.0".into()),
            checked_at: None,
        };
        for actual in ["0.23.0", "0.24.0"] {
            let mut success = record();
            reconcile_restart(&mut success, actual);
            assert_eq!(success.status, Status::Current, "actual {actual} reached target");
            assert_eq!(success.update_id.as_deref(), Some("attempt"));
            assert_eq!(success.current_version, actual);
        }
        for actual in ["0.22.1", "0.22.0"] {
            let mut wrong = record();
            reconcile_restart(&mut wrong, actual);
            assert_eq!(wrong.status, Status::Failed, "actual {actual} rolled back");
        }
        // Upgrading from a pre-0.23 daemon (e.g. 0.21.6 → 0.27.1) leaves update_id and target_version unset.
        let mut legacy = DaemonUpdate {
            update_id: None,
            target_version: None,
            download_percent: None,
            busy_thread: None,
            status: Status::Restarting,
            message: "Restarting on 0.27.1".into(),
            current_version: "0.21.6".into(),
            latest_version: Some("0.27.1".into()),
            checked_at: None,
        };
        reconcile_restart(&mut legacy, "0.27.1");
        assert_eq!(legacy.status, Status::Current);
        assert_eq!(legacy.target_version.as_deref(), Some("0.27.1"));
        assert_eq!(legacy.message, "Updated to 0.27.1");

        // An already-stuck false failure heals once the daemon runs the target (or newer).
        let mut stuck = DaemonUpdate {
            update_id: None,
            target_version: None,
            download_percent: None,
            busy_thread: None,
            status: Status::Failed,
            message: "The requested version did not start. Retry the update.".into(),
            current_version: "0.27.1".into(),
            latest_version: Some("0.27.1".into()),
            checked_at: None,
        };
        reconcile_restart(&mut stuck, "0.27.1");
        assert_eq!(stuck.status, Status::Current);
        assert_eq!(stuck.message, "Updated to 0.27.1");

        // A feed-check failure on the same version stays Failed.
        let mut check_failed = DaemonUpdate {
            update_id: None,
            target_version: None,
            download_percent: None,
            busy_thread: None,
            status: Status::Failed,
            message: "Unable to check the release feed: network error".into(),
            current_version: "0.27.1".into(),
            latest_version: Some("0.27.1".into()),
            checked_at: None,
        };
        reconcile_restart(&mut check_failed, "0.27.1");
        assert_eq!(check_failed.status, Status::Failed);
    }

    #[test]
    fn compares_release_versions() {
        assert!(newer("0.1.4", "0.1.3"));
        assert!(newer("v1.0.0", "0.9.9"));
        assert!(!newer("0.1.3", "0.1.3"));
        assert!(!newer("0.1.3-rc.1", "0.1.3"));
        assert!(!newer("garbage", "0.1.3"));
    }

    #[test]
    fn orders_dev_builds_between_releases() {
        assert!(newer("0.21.0-dev.1", "0.20.9"));
        assert!(newer("0.21.0", "0.21.0-dev.9"));
        assert!(newer("0.21.0-dev.10", "0.21.0-dev.9"), "numeric prerelease parts compare as numbers");
        assert!(!newer("0.21.0-dev.9", "0.21.0-dev.10"));
        assert!(!newer("0.21.0-dev.3", "0.21.0-dev.3"));
        assert!(!newer("0.20.9", "0.21.0-dev.1"), "a stable release older than the dev build is not an update");
        assert!(!newer("0.21.0-dev.1", "0.21.0"));
        assert!(newer("v0.22.0-dev.1", "0.21.0"));
    }

    #[test]
    fn a_track_takes_its_releases() {
        assert!(on_track(UpdateTrack::Stable, "0.21.0"));
        assert!(!on_track(UpdateTrack::Stable, "0.21.0-dev.2"));
        assert!(on_track(UpdateTrack::Dev, "0.21.0-dev.2"));
        assert!(on_track(UpdateTrack::Dev, "0.21.0"));
        assert!(!on_track(UpdateTrack::Stable, "garbage"));
    }

    #[test]
    fn update_feeds_accept_only_their_own_tags_and_preserve_the_download_tag() {
        for tag in ["release-v1.2.3", "v1.2.3"] {
            let release = Release::stable(tag).unwrap();
            assert_eq!(release.version, "1.2.3");
            assert_eq!(release.archive_base("owner/koko"), format!("https://github.com/owner/koko/releases/download/{tag}"));
        }
        let nightly = Release::dev("0.21.0").unwrap();
        assert_eq!(nightly.archive_base("owner/koko"), "https://github.com/owner/koko/releases/download/nightly-v0.21.0");
        let dev = Release::dev("0.21.0-dev.2").unwrap();
        assert_eq!(dev.archive_base("owner/koko"), "https://github.com/owner/koko/releases/download/v0.21.0-dev.2");
        assert_eq!(Release::dev("v0.21.0-dev.2").unwrap().tag, dev.tag);
        for tag in ["nightly-v1.2.3", "staging-v1.2.3", "release-v01.2.3", "release-v1.2.3/dev", "release-v1.2.3+build", "v1.2.3-dev.1"] {
            assert!(Release::stable(tag).is_err(), "{tag}");
        }
        for version in ["nightly-v1.2.3", "staging-v1.2.3", "release-v1.2.3", "v1.2.3-rc.1", "v1.2.3-dev.1/extra", "1.2.3+build"] {
            assert!(Release::dev(version).is_err(), "{version}");
        }
    }

    #[test]
    fn dev_takes_the_newer_feed_and_stable_reads_only_its_own() {
        let old = || Release::stable("v0.20.1");
        let new = || Release::stable("release-v0.21.0");
        let dev = || Some(Release::dev("0.21.0-dev.2"));
        let gone = || Err(anyhow!("404"));
        assert_eq!(track_latest(UpdateTrack::Stable, old(), dev()).unwrap().tag, "v0.20.1");
        assert_eq!(track_latest(UpdateTrack::Stable, old(), None).unwrap().tag, "v0.20.1");
        assert_eq!(track_latest(UpdateTrack::Dev, old(), dev()).unwrap().tag, "v0.21.0-dev.2");
        assert_eq!(track_latest(UpdateTrack::Dev, new(), dev()).unwrap().tag, "release-v0.21.0");
        assert_eq!(track_latest(UpdateTrack::Dev, old(), Some(gone())).unwrap().tag, "v0.20.1");
        assert_eq!(track_latest(UpdateTrack::Dev, gone(), dev()).unwrap().tag, "v0.21.0-dev.2");
        assert!(track_latest(UpdateTrack::Dev, gone(), Some(gone())).is_err());
        assert!(track_latest(UpdateTrack::Stable, gone(), dev()).is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_daemon_checks_the_feed_of_its_own_update_track() {
        use axum::{Json, Router, routing::get};
        let current = semver::Version::parse(CURRENT_VERSION).unwrap();
        let dev = format!("{}.{}.0-dev.1", current.major, current.minor + 1);
        let stable = format!("{}.{}.{}", current.major, current.minor, current.patch);
        let stable_status = if newer(&stable, CURRENT_VERSION) { Status::Available } else { Status::Current };
        let stable_body = serde_json::json!({ "announcement_tag": format!("release-v{stable}") });
        let dev_body = serde_json::json!({ "version": dev, "platforms": {} });
        let app = Router::new()
            .route("/dist-manifest.json", get(move || async move { Json(stable_body) }))
            .route("/latest-nightly.json", get(move || async move { Json(dev_body) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let root = std::env::temp_dir().join(format!("koko-track-test-{}", uuid::Uuid::now_v7()));
        let state = AppState::initialize(&crate::config::Paths::resolve(Some(root.clone())).unwrap()).unwrap();
        state.daemon_updates.allow_development.store(true, Ordering::SeqCst);
        let feeds = |dev: &str| Feeds { stable: format!("{base}/dist-manifest.json"), dev: format!("{base}/{dev}") };
        *state.daemon_updates.test_feeds.lock().unwrap() = Some(feeds("latest-nightly.json"));
        let set_track = |track| {
            let mut settings = state.settings.get();
            settings.update_track = track;
            state.settings.set(settings).unwrap();
        };

        // A new install is on Stable and does not see the dev build.
        assert_eq!(state.settings.get().update_track, UpdateTrack::Stable);
        let record = check(&state).await;
        assert_eq!((record.status, record.latest_version.as_deref()), (stable_status, Some(stable.as_str())), "{record:?}");

        set_track(UpdateTrack::Dev);
        let record = check(&state).await;
        assert_eq!((record.status, record.latest_version.as_deref()), (Status::Available, Some(dev.as_str())), "{record:?}");
        assert_eq!(feed_latest(&state).await.as_deref(), Some(dev.as_str()), "update_all aims at the dev build too");

        // Before the first dev release the dev feed is missing; Dev still reads the stable one.
        *state.daemon_updates.test_feeds.lock().unwrap() = Some(feeds("missing.json"));
        let record = check(&state).await;
        assert_eq!((record.status, record.latest_version.as_deref()), (stable_status, Some(stable.as_str())), "{record:?}");

        set_track(UpdateTrack::Stable);
        *state.daemon_updates.test_feeds.lock().unwrap() = Some(feeds("latest-nightly.json"));
        assert_eq!(check(&state).await.status, stable_status);
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn names_the_archive_for_this_platform() {
        let name = archive_name().unwrap();
        assert!(name.starts_with("koko-"));
        assert!(name.ends_with(".tar.xz") || name.ends_with(".zip"));
    }

    #[tokio::test]
    async fn release_archive_requires_an_authentic_detached_signature() {
        use std::ffi::OsStr;
        let dir = std::env::temp_dir().join(format!("koko-update-signature-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir(&dir).unwrap();
        let private = dir.join("private.pem");
        let public = dir.join("public.pem");
        let archive = dir.join("archive.tar.xz");
        let signature = dir.join("archive.sig");
        let openssl = |args: &[&OsStr]| {
            let output = std::process::Command::new("openssl").no_window().args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        };
        openssl(&[OsStr::new("genrsa"), OsStr::new("-out"), private.as_os_str(), OsStr::new("2048")]);
        openssl(&[
            OsStr::new("rsa"),
            OsStr::new("-in"),
            private.as_os_str(),
            OsStr::new("-pubout"),
            OsStr::new("-out"),
            public.as_os_str(),
        ]);
        std::fs::write(&archive, b"signed release archive").unwrap();
        openssl(&[
            OsStr::new("dgst"),
            OsStr::new("-sha256"),
            OsStr::new("-sign"),
            private.as_os_str(),
            OsStr::new("-out"),
            signature.as_os_str(),
            archive.as_os_str(),
        ]);
        assert!(verify_release_archive(&public, &signature, &archive).await.is_ok());
        std::fs::write(&archive, b"changed release archive").unwrap();
        assert!(verify_release_archive(&public, &signature, &archive).await.is_err());
        std::fs::remove_file(&signature).unwrap();
        assert!(verify_release_archive(&public, &signature, &archive).await.is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_newer_release_replaces_the_cached_archive() {
        let dir = std::env::temp_dir().join(format!("koko-update-cache-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["daemon-0.9.2-koko.tar.xz", "daemon-0.9.2-koko.tar.xz.part", "daemon-0.9.3-koko.tar.xz", "app-0.9.2-koko.tar.xz"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        prune_cached_archives(&dir, "daemon-0.9.3-koko.tar.xz");
        let mut left: Vec<String> =
            std::fs::read_dir(&dir).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().to_string()).collect();
        left.sort();
        assert_eq!(left, ["app-0.9.2-koko.tar.xz", "daemon-0.9.3-koko.tar.xz"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_prefetch_downloads_verifies_and_caches_without_installing() {
        use axum::{Router, routing::get};
        use std::ffi::OsStr;
        let root = std::env::temp_dir().join(format!("koko-prefetch-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let private = root.join("private.pem");
        let public = root.join("public.pem");
        let archive = root.join("archive.tar.xz");
        let signature = root.join("archive.sig");
        std::fs::write(&archive, b"signed release archive").unwrap();
        let openssl = |args: &[&OsStr]| {
            let output = std::process::Command::new("openssl").no_window().args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        };
        openssl(&[OsStr::new("genrsa"), OsStr::new("-out"), private.as_os_str(), OsStr::new("2048")]);
        openssl(&[
            OsStr::new("rsa"),
            OsStr::new("-in"),
            private.as_os_str(),
            OsStr::new("-pubout"),
            OsStr::new("-out"),
            public.as_os_str(),
        ]);
        openssl(&[
            OsStr::new("dgst"),
            OsStr::new("-sha256"),
            OsStr::new("-sign"),
            private.as_os_str(),
            OsStr::new("-out"),
            signature.as_os_str(),
            archive.as_os_str(),
        ]);
        let name = archive_name().unwrap();
        let archive_bytes = std::fs::read(&archive).unwrap();
        let signature_bytes = std::fs::read(&signature).unwrap();
        let bad_signature = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = bad_signature.clone();
        let app = Router::new().route(&format!("/{name}"), get(move || async move { archive_bytes.clone() })).route(
            &format!("/{name}.koko.sig"),
            get(move || {
                let flag = flag.clone();
                let signature_bytes = signature_bytes.clone();
                async move { if flag.load(Ordering::SeqCst) { b"not a signature".to_vec() } else { signature_bytes } }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = AppState::initialize(&crate::config::Paths::resolve(Some(root.join("data"))).unwrap()).unwrap();
        let release = Release::stable("v9.9.9").unwrap();
        let cached = prefetch_release(&state, &release, &base, &public).await.unwrap();
        assert_eq!(std::fs::read(&cached).unwrap(), b"signed release archive");
        // A second prefetch is a cache hit and needs no feed at all.
        assert_eq!(prefetch_release(&state, &release, "http://127.0.0.1:1", &public).await.unwrap(), cached);
        // A newer release whose signature does not verify is discarded, never kept as the cache.
        bad_signature.store(true, Ordering::SeqCst);
        let newer = Release::stable("v9.9.10").unwrap();
        assert!(prefetch_release(&state, &newer, &base, &public).await.is_err());
        let downloads = state.paths.root.join("update-downloads");
        assert!(crate::update_download::completed(&downloads, &archive_file_name("9.9.10", &name)).is_none());
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn replaces_a_binary_in_place() {
        let dir = std::env::temp_dir().join(format!("koko-replace-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("kokod");
        let source = dir.join("incoming");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::write(&source, b"new").unwrap();
        replace_binary(&source, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert!(!dir.join(".kokod.new").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
