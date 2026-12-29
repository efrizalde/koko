//! Koko-owned, checksum-pinned Chrome for Testing: the headless browser behind HTML previews and
//! browser use. Never discovers the user's browsers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use koko_protocol::methods::{BrowserInstall, BrowserStatus};
use koko_protocol::process::NoWindow;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

pub(crate) const VERSION: &str = "154.0.8037.92";

struct Release {
    platform: &'static str,
    bytes: u64,
    sha256: &'static str,
}

/// Pin and SHA-256s reviewed against T3 611132c; a bump must update all hashes.
fn release() -> Option<Release> {
    let (platform, bytes, sha256) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => ("mac-arm64", 99_221_129, "77da14e75d7f2568e6f7898d3df7cdc6faac74b15e903b2c9d486ebb6ca9b929"),
        ("macos", "x86_64") => ("mac-x64", 104_748_425, "a54292aaacbb77f76f6ef47558e7c51ab884044e0adacca315567f83c060bcc4"),
        ("linux", "x86_64") => ("linux64", 120_477_194, "636aa5c79f2693632e9921b8bbb050038ba11672e02346c06c20f991aed096f9"),
        ("linux", "aarch64") => ("linux-arm64", 121_182_296, "0ed0e47d9e9f639197f508d62ada09e5c6b4c4c60edab3160a9312a733091df6"),
        ("windows", "x86_64" | "aarch64") => ("win64", 120_822_223, "3ac2561f02d9d87aadc0399d00b9002d718a4c365624fa67db9e7bfaf6b1a568"),
        ("windows", "x86") => ("win32", 114_295_943, "56b30d2d6c35775ebf8dc3618680f6529e1c38c87f7feb28a16e9904273d51f7"),
        _ => return None,
    };
    Some(Release { platform, bytes, sha256 })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum State {
    /// No pinned build for this OS and architecture.
    Unsupported,
    Missing,
    Installing {
        received: u64,
    },
    Installed(PathBuf),
    Failed(String),
}

impl State {
    pub(crate) fn supported(&self) -> bool {
        *self != State::Unsupported
    }

    /// Installed, or about to be.
    pub(crate) fn usable(&self) -> bool {
        matches!(self, State::Installed(_) | State::Installing { .. })
    }

    pub(crate) fn status(self, enabled: bool, open_chats: u32) -> BrowserStatus {
        let download_bytes = release().map_or(0, |release| release.bytes);
        let (install, progress, error) = match self {
            State::Unsupported => (BrowserInstall::Unsupported, None, None),
            State::Missing => (BrowserInstall::Missing, None, None),
            State::Installing { received } => {
                (BrowserInstall::Installing, Some((received * 100 / download_bytes.max(1)).min(100) as u8), None)
            }
            State::Installed(_) => (BrowserInstall::Installed, None, None),
            State::Failed(error) => (BrowserInstall::Failed, None, Some(error)),
        };
        BrowserStatus {
            enabled,
            ready: enabled && install == BrowserInstall::Installed,
            install,
            progress,
            error,
            version: VERSION.into(),
            download_bytes,
            open_chats,
        }
    }
}

enum Install {
    Running { received: u64 },
    Failed(String),
}

/// Installs of this process, by cache folder. A finished one is the file on disk.
fn installs() -> MutexGuard<'static, HashMap<PathBuf, Install>> {
    static INSTALLS: OnceLock<Mutex<HashMap<PathBuf, Install>>> = OnceLock::new();
    INSTALLS.get_or_init(Default::default).lock().unwrap_or_else(|error| error.into_inner())
}

fn cache(root: &Path) -> PathBuf {
    // The folder keeps the name it got when only previews used the browser, so nobody downloads it twice.
    root.join("cache/html-preview")
}

fn executable_in(folder: &Path, platform: &str) -> PathBuf {
    let name = if cfg!(windows) { "chrome-headless-shell.exe" } else { "chrome-headless-shell" };
    folder.join(format!("chrome-headless-shell-{platform}")).join(name)
}

pub(crate) fn state(root: &Path) -> State {
    let Some(release) = release() else { return State::Unsupported };
    let cache = cache(root);
    let executable = executable_in(&cache.join(VERSION), release.platform);
    if executable.is_file() {
        return State::Installed(executable);
    }
    match installs().get(&cache) {
        Some(Install::Running { received }) => State::Installing { received: *received },
        Some(Install::Failed(error)) => State::Failed(error.clone()),
        None => State::Missing,
    }
}

/// A failure was shown: the next look finds the browser missing, not failed.
pub(crate) fn forget_failure(root: &Path) {
    installs().remove(&cache(root));
}

/// Start an install unless the browser is there or on its way. Needs a runtime.
pub(crate) fn ensure(root: &Path) -> State {
    let now = state(root);
    if !matches!(now, State::Missing | State::Failed(_)) {
        return now;
    }
    let Some(release) = release() else { return State::Unsupported };
    let cache = cache(root);
    {
        let mut installs = installs();
        if matches!(installs.get(&cache), Some(Install::Running { .. })) {
            return State::Installing { received: 0 };
        }
        installs.insert(cache.clone(), Install::Running { received: 0 });
    }
    tokio::spawn(async move {
        tracing::info!(version = VERSION, platform = release.platform, "installing the headless browser");
        let result = install(&cache, &release).await;
        let mut installs = installs();
        match result {
            Ok(()) => {
                tracing::info!("the headless browser is installed");
                installs.remove(&cache);
            }
            Err(error) => {
                tracing::warn!(error = format!("{error:#}"), "the headless browser could not install");
                installs.insert(cache, Install::Failed(error.to_string()));
            }
        }
    });
    State::Installing { received: 0 }
}

/// The browser's executable, installing it first when it is missing. Gives up after `limit` with how far it got.
pub(crate) async fn wait(root: &Path, limit: Duration) -> Result<PathBuf> {
    let deadline = tokio::time::Instant::now() + limit;
    ensure(root);
    loop {
        match state(root) {
            State::Installed(path) => return Ok(path),
            State::Unsupported => bail!("Koko has no browser for this computer."),
            State::Failed(error) => {
                bail!("Koko's browser could not install: {error}. Ask the user to try again in Koko Settings → Browser use.")
            }
            now @ (State::Missing | State::Installing { .. }) => {
                if tokio::time::Instant::now() >= deadline {
                    let progress = now.status(true, 0).progress.unwrap_or(0);
                    bail!("Koko is still installing its browser ({progress}% of about 120 MB). Make this call again in a minute.");
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn install(cache: &Path, release: &Release) -> Result<()> {
    tokio::fs::create_dir_all(cache).await?;
    let staging = cache.join(format!("install-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&staging).await?;
    let result = tokio::time::timeout(Duration::from_secs(900), download(cache, &staging, release)).await;
    let _ = tokio::fs::remove_dir_all(staging).await;
    result.context("The browser installation took longer than 15 minutes")?
}

async fn download(cache: &Path, staging: &Path, release: &Release) -> Result<()> {
    let platform = release.platform;
    let archive = staging.join("browser.zip");
    let client = reqwest::Client::builder().timeout(Duration::from_secs(900)).build()?;
    let url = format!("https://storage.googleapis.com/chrome-for-testing-public/{VERSION}/{platform}/chrome-headless-shell-{platform}.zip");
    let mut response = client.get(url).send().await?.error_for_status()?;
    ensure!(response.content_length().is_none_or(|n| n == release.bytes), "The browser archive size does not match its pin.");
    let mut output = tokio::fs::File::create(&archive).await?;
    let mut digest = Sha256::new();
    let mut received = 0;
    while let Some(chunk) = response.chunk().await? {
        received += chunk.len() as u64;
        ensure!(received <= release.bytes, "The browser archive exceeds its pin.");
        digest.update(&chunk);
        output.write_all(&chunk).await?;
        if let Some(Install::Running { received: shown }) = installs().get_mut(cache) {
            *shown = received;
        }
    }
    output.flush().await?;
    drop(output);
    ensure!(
        received == release.bytes && digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect::<String>() == release.sha256,
        "The browser archive failed its SHA-256 or size check."
    );
    tracing::debug!(bytes = received, "headless browser downloaded; extracting");
    let unpack = staging.join("unpacked");
    tokio::fs::create_dir(&unpack).await?;
    // Only an exact hash-verified archive reaches the system extractor.
    #[cfg(not(windows))]
    let status = Command::new("unzip").no_window().arg("-q").arg(&archive).arg("-d").arg(&unpack).status().await;
    // `-Command` joins every later argument into the script text, so `$args` would be empty: the paths go
    // through the environment instead.
    #[cfg(windows)]
    let status = Command::new("powershell")
        .no_window()
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Expand-Archive -LiteralPath $env:KOKO_PREVIEW_ARCHIVE -DestinationPath $env:KOKO_PREVIEW_UNPACK",
        ])
        .env("KOKO_PREVIEW_ARCHIVE", &archive)
        .env("KOKO_PREVIEW_UNPACK", &unpack)
        .status()
        .await;
    let status = match status {
        Ok(status) => status,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => bail!("Install unzip on this computer, then try again."),
        Err(error) => return Err(anyhow!(error)),
    };
    tracing::debug!(%status, "headless browser extractor exited");
    ensure!(status.success(), "The browser archive could not be unpacked.");
    ensure!(tokio::fs::try_exists(executable_in(&unpack, platform)).await?, "The browser archive is incomplete.");
    tokio::fs::rename(unpack, cache.join(VERSION)).await?;
    Ok(())
}

/// A folder a test has to itself, removed with it.
#[cfg(test)]
pub(crate) struct TestDir(PathBuf);

#[cfg(test)]
impl TestDir {
    pub(crate) fn new() -> Self {
        let path = std::env::temp_dir().join(format!("koko-browser-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&path).expect("a test folder");
        Self(path)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

#[cfg(test)]
impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Use the browser unpacked in this folder, for tests that drive a real one.
#[cfg(test)]
pub(crate) fn link_for_test(root: &Path, unpacked: &Path) {
    let version = cache(root).join(VERSION);
    std::fs::create_dir_all(&version).expect("a cache folder");
    let platform = release().expect("a pinned browser").platform;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as symlink;

    symlink(unpacked, version.join(format!("chrome-headless-shell-{platform}"))).expect("a link to the browser");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_install_reports_missing_progress_failure_and_done() {
        let Some(release) = release() else { return };
        let root = TestDir::new();
        assert_eq!(state(root.path()), State::Missing);
        installs().insert(cache(root.path()), Install::Running { received: release.bytes / 4 });
        assert!(state(root.path()).usable());
        assert!(matches!(state(root.path()).status(true, 0).progress, Some(24 | 25)));
        installs().insert(cache(root.path()), Install::Failed("offline".into()));
        let failed = state(root.path()).status(true, 0);
        assert_eq!((failed.install, failed.ready, failed.error.as_deref()), (BrowserInstall::Failed, false, Some("offline")));
        forget_failure(root.path());
        assert_eq!(state(root.path()), State::Missing);
        let executable = executable_in(&cache(root.path()).join(VERSION), release.platform);
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, "").unwrap();
        assert_eq!(state(root.path()), State::Installed(executable));
        assert!(state(root.path()).status(true, 0).ready);
        assert!(!state(root.path()).status(false, 0).ready);
    }
}
