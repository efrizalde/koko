use koko_protocol::process::NoWindow;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
#[cfg(all(test, unix))]
use serde_json::json;
use tokio::process::Command;
#[cfg(all(test, unix))]
use tokio::sync::mpsc;

#[cfg(all(test, unix))]
use super::Connection;
#[cfg(all(test, unix))]
use crate::DriverEvent;
use crate::{DriverError, ProbeContext, Result};

pub const SDK_VERSION: &str = "1.4.2";
const NODE_MINIMUM: &str = "22.13";
const SETUP_HINT: &str = "Install it in Settings → Agent providers, or run `koko cursor install`.";
const HOST: &str = include_str!("sdk/host.mjs");
const PACKAGE: &str = include_str!("sdk/package.json");
const LOCK: &str = include_str!("sdk/package-lock.json");

pub(super) fn env(context: &ProbeContext, name: &str) -> Option<String> {
    context.env.get(name).cloned().or_else(|| std::env::var(name).ok()).filter(|s| !s.is_empty())
}

pub(super) fn installed_dir(context: &ProbeContext) -> Result<PathBuf> {
    if let Some(path) = env(context, "KOKO_CURSOR_SDK_DIR") {
        return Ok(path.into());
    }
    let home = env(context, "HOME")
        .or_else(|| env(context, "USERPROFILE"))
        .ok_or_else(|| DriverError::Protocol("Set KOKO_CURSOR_SDK_DIR to the installed Cursor SDK directory".into()))?;
    Ok(PathBuf::from(home).join(".koko/cache/cursor-sdk").join(SDK_VERSION))
}

fn sdk_dir(context: &ProbeContext) -> Result<PathBuf> {
    let installed = installed_dir(context)?;
    if env(context, "KOKO_CURSOR_SDK_DIR").is_some() || installed.join("node_modules/@cursor/sdk/package.json").is_file() {
        return Ok(installed);
    }
    // Development builds reuse the exact-pinned package beside this host.
    // Release binaries never depend on the build machine's source checkout.
    if cfg!(debug_assertions) {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/cursor/sdk");
        if source.join("node_modules/@cursor/sdk/package.json").is_file() {
            return Ok(source);
        }
    }
    Ok(installed)
}

fn node(context: &ProbeContext) -> Result<PathBuf> {
    if let Some(path) = env(context, "KOKO_CURSOR_NODE") {
        return which::which_in(path, env(context, "PATH"), context.cwd.clone().unwrap_or_else(|| PathBuf::from(".")))
            .map_err(|_| DriverError::BinaryNotFound("KOKO_CURSOR_NODE must point to Node.js 22.13 or newer".into()));
    }
    which::which_in("node", env(context, "PATH"), context.cwd.clone().unwrap_or_else(|| PathBuf::from("."))).map_err(|_| {
        DriverError::BinaryNotFound(format!(
            "Cursor’s SDK needs Node.js {NODE_MINIMUM} or newer. Install Node.js, then set up Cursor in Settings → Agent providers"
        ))
    })
}

pub fn setup_command(context: &ProbeContext, action: &str) -> Result<Command> {
    if !matches!(action, "login" | "logout" | "status" | "version") {
        return Err(DriverError::Unsupported("Unknown Cursor SDK setup action".into()));
    }
    command(context, action)
}

pub(super) fn command(context: &ProbeContext, mode: &str) -> Result<Command> {
    let sdk = sdk_dir(context)?;
    let mut cmd = Command::new(node(context)?).no_window();
    // The SDK locates its platform helpers by walking up from argv[1], not
    // from require.resolve(). Give our embedded host its package-side origin;
    // an eval marker alone would resolve helpers from the user's workspace.
    cmd.args(["--input-type=module", "--eval", HOST, "--"]).arg(sdk.join("host.mjs")).args(["--koko-cursor-sdk", mode]);
    koko_protocol::process::apply_spawn_env(&mut cmd, &context.env);
    cmd.env("KOKO_CURSOR_SDK_DIR", sdk);
    if let Some(cwd) = &context.cwd {
        cmd.current_dir(cwd);
    }
    Ok(cmd)
}

pub(super) async fn probe(context: &ProbeContext) -> Result<(PathBuf, Value)> {
    ensure_current(context)?;
    let binary = node(context)?;
    let mut cmd = command(context, "probe")?;
    let output = tokio::time::timeout(Duration::from_secs(25), crate::process_tree::output(&mut cmd)).await.map_err(|_| {
        DriverError::Protocol("Cursor SDK model discovery timed out. Check your connection and refresh the provider list.".into())
    })??;
    if !output.status.success() {
        return Err(DriverError::Protocol(diagnostic(&output.stderr)));
    }
    let value: Value = serde_json::from_slice(&output.stdout).map_err(|e| DriverError::Protocol(format!("Cursor SDK probe: {e}")))?;
    super::pool::update_catalog(context, value["models"].clone());
    Ok((binary, value))
}

pub(super) fn diagnostic(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    if text.contains("ENOENT") || text.contains("Cannot find module") {
        return format!("Cursor’s SDK isn’t installed. {SETUP_HINT}");
    }
    let text: String = text.chars().take(4000).collect();
    if text.trim().is_empty() {
        "Cursor SDK host exited unexpectedly. Check Node.js, then install Cursor’s SDK again in Settings → Agent providers or with `koko cursor install`.".into()
    } else {
        text.trim().into()
    }
}

fn install_lock(destination: &std::path::Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: Mutex<BTreeMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> = Mutex::new(BTreeMap::new());
    LOCKS.lock().unwrap_or_else(|poison| poison.into_inner()).entry(destination.to_path_buf()).or_default().clone()
}

/// Staging folders left by an install that a crash or a daemon exit cut short.
/// Only ones older than an hour go, so another process's running install stays.
fn remove_abandoned_staging(cache: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(cache) else { return };
    for entry in entries.flatten() {
        let abandoned = entry.file_name().to_string_lossy().starts_with(".cursor-install-")
            && entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(3600));
        if abandoned {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Explicit setup only (the Update button, `koko cursor install`, or the
/// automatic update of an SDK this machine already has); a fresh machine never
/// downloads or installs code on its own.
/// Install into a staging directory and rename after npm succeeds, so existing
/// sessions never see a partly-installed SDK. Package versions/integrities are
/// committed in the lockfile and lifecycle scripts are disabled.
pub async fn install(context: &ProbeContext) -> Result<PathBuf> {
    let _ = node(context)?;
    let destination = installed_dir(context)?;
    // One install per directory at a time: the Update button and the automatic
    // update can both ask, and the second finds the first's result in place.
    let _install = install_lock(&destination).lock_owned().await;
    let manifest = destination.join("node_modules/@cursor/sdk/package.json");
    if manifest.is_file() {
        let value: Value = serde_json::from_slice(&std::fs::read(manifest)?).map_err(|e| DriverError::Protocol(e.to_string()))?;
        if value["version"] == SDK_VERSION {
            return Ok(destination);
        }
        return Err(DriverError::Protocol(
            "This Cursor SDK directory contains a different version. Choose an empty KOKO_CURSOR_SDK_DIR.".into(),
        ));
    }
    if destination.exists() {
        return Err(DriverError::Protocol(
            "Cursor SDK directory is incomplete. Choose an empty KOKO_CURSOR_SDK_DIR and install again.".into(),
        ));
    }
    let parent = destination.parent().ok_or_else(|| DriverError::Protocol("Cursor SDK directory has no parent".into()))?;
    std::fs::create_dir_all(parent)?;
    remove_abandoned_staging(parent);
    let staging = parent.join(format!(".cursor-install-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&staging)?;
    struct Staging(PathBuf);
    impl Drop for Staging {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Staging(staging.clone());
    std::fs::write(staging.join("package.json"), PACKAGE)?;
    std::fs::write(staging.join("package-lock.json"), LOCK)?;
    let npm = npm_in(context).map_err(|_| {
        DriverError::BinaryNotFound("Cursor’s SDK installs with npm, which comes with Node.js. Install Node.js, then try again.".into())
    })?;
    let mut cmd = Command::new(npm).no_window();
    cmd.args(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]).current_dir(&staging);
    koko_protocol::process::apply_spawn_env(&mut cmd, &context.env);
    let output = tokio::time::timeout(Duration::from_secs(300), crate::process_tree::output(&mut cmd))
        .await
        .map_err(|_| DriverError::Protocol("Cursor SDK installation timed out. Check your network and try again.".into()))??;
    if !output.status.success() {
        return Err(DriverError::Protocol(diagnostic(&output.stderr)));
    }
    promote(&staging, &destination)?;
    Ok(destination)
}

/// Whether `dir` holds the pinned SDK.
fn holds_pinned(dir: &std::path::Path) -> bool {
    std::fs::read(dir.join("node_modules/@cursor/sdk/package.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|manifest| manifest["version"] == SDK_VERSION)
}

/// Moves the finished install into place. Another process (the CLI beside the
/// daemon) can install the same version at the same moment, and the second
/// rename then fails because the destination is not empty; that is a success.
fn promote(staging: &std::path::Path, destination: &std::path::Path) -> Result<()> {
    match std::fs::rename(staging, destination) {
        Ok(()) => Ok(()),
        Err(_) if holds_pinned(destination) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn npm_in(context: &ProbeContext) -> std::result::Result<PathBuf, which::Error> {
    which::which_in(
        if cfg!(windows) { "npm.cmd" } else { "npm" },
        env(context, "PATH"),
        context.cwd.clone().unwrap_or_else(|| PathBuf::from(".")),
    )
}

/// npm installs the SDK; it ships with Node.js but can be missing. Looked up
/// on the same PATH the install runs with.
pub fn npm_available(context: &ProbeContext) -> bool {
    npm_in(context).is_ok()
}

/// The newest SDK an earlier Koko release installed beside the pinned one
/// (`~/.koko/cache/cursor-sdk/<version>`). Each release pins its own version
/// and never upgrades on its own, so after an update this is the one the user
/// set up. `None` with `KOKO_CURSOR_SDK_DIR`, which names one directory.
pub fn previous_version(context: &ProbeContext) -> Option<String> {
    if env(context, "KOKO_CURSOR_SDK_DIR").is_some() {
        return None;
    }
    let cache = installed_dir(context).ok()?.parent()?.to_path_buf();
    std::fs::read_dir(cache)
        .ok()?
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .filter_map(|entry| {
            let bytes = std::fs::read(entry.path().join("node_modules/@cursor/sdk/package.json")).ok()?;
            let version = serde_json::from_slice::<Value>(&bytes).ok()?["version"].as_str()?.to_string();
            (version != SDK_VERSION).then_some(version)
        })
        .max_by_key(|version| version.split('.').map(|part| part.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>())
}

/// Why Cursor can't run when only an earlier release's SDK is installed.
pub fn outdated(previous: &str) -> String {
    format!(
        "This machine has Cursor’s SDK {previous}, and this Koko release uses {SDK_VERSION}. Update it in Settings → Agent providers, or run `koko cursor install`."
    )
}

/// Why Cursor can't run yet while Koko moves an earlier SDK to the pinned one.
pub fn updating(previous: &str) -> String {
    format!("Updating Cursor’s SDK from {previous} to {SDK_VERSION}. Cursor will be ready in a minute.")
}

/// Fails with what is wrong when only an earlier release's SDK is installed:
/// that it is being updated now, or how to update it. Asking also starts the
/// automatic update (see `auto_update`), so no probe or session start waits on it.
pub(super) fn ensure_current(context: &ProbeContext) -> Result<()> {
    if installed(context) {
        return Ok(());
    }
    let Some(previous) = previous_version(context) else { return Ok(()) };
    Err(DriverError::Protocol(match super::auto_update::request(context) {
        Some(super::auto_update::Update::Running) => updating(&previous),
        _ => outdated(&previous),
    }))
}

/// Whether the pinned SDK is in place where new sessions load it.
pub fn installed(context: &ProbeContext) -> bool {
    sdk_dir(context).is_ok_and(|dir| holds_pinned(&dir))
}

/// The Node.js that will run the SDK, e.g. `v24.1.0`, or why it cannot.
pub async fn node_version(context: &ProbeContext) -> Result<String> {
    let mut cmd = Command::new(node(context)?).no_window();
    cmd.arg("--version");
    koko_protocol::process::apply_spawn_env(&mut cmd, &context.env);
    let output = tokio::time::timeout(Duration::from_secs(10), crate::process_tree::output(&mut cmd))
        .await
        .map_err(|_| DriverError::Protocol("Node.js did not report its version. Check your Node.js installation.".into()))??;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !node_supported(&version) {
        return Err(DriverError::BinaryNotFound(format!(
            "Cursor’s SDK needs Node.js {NODE_MINIMUM} or newer, and this machine has {}. Update Node.js, then try again.",
            if version.is_empty() { "an unknown version" } else { &version }
        )));
    }
    Ok(version)
}

fn node_supported(version: &str) -> bool {
    let mut parts = version.trim().trim_start_matches('v').split('.').map(|part| part.parse::<u32>().ok());
    match (parts.next().flatten(), parts.next().flatten()) {
        (Some(major), Some(minor)) => major > 22 || (major == 22 && minor >= 13),
        _ => false,
    }
}

/// Sign-in state from the SDK's credential store. Never includes the key.
pub async fn auth_status(context: &ProbeContext) -> Result<Value> {
    let mut cmd = command(context, "status")?;
    let output = tokio::time::timeout(Duration::from_secs(20), crate::process_tree::output(&mut cmd))
        .await
        .map_err(|_| DriverError::Protocol("Cursor SDK did not report its sign-in state in time.".into()))??;
    if !output.status.success() {
        return Err(DriverError::Protocol(diagnostic(&output.stderr)));
    }
    let line = String::from_utf8_lossy(&output.stdout);
    let line = line.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default();
    serde_json::from_str(line).map_err(|e| DriverError::Protocol(format!("Cursor SDK status: {e}")))
}

/// Forget the SDK's saved sign-in on this machine.
pub async fn sign_out(context: &ProbeContext) -> Result<()> {
    let mut cmd = command(context, "logout")?;
    let output = tokio::time::timeout(Duration::from_secs(20), crate::process_tree::output(&mut cmd))
        .await
        .map_err(|_| DriverError::Protocol("Cursor didn’t finish signing out. Try again.".into()))??;
    if !output.status.success() {
        return Err(DriverError::Protocol(diagnostic(&output.stderr)));
    }
    Ok(())
}

/// A browser sign-in that prints its page as `{"status":"login-url","url":…}`
/// on stdout instead of opening a browser here: the daemon may be remote, so
/// the client that asked opens the page. Ends with `{"status":"logged-in"}`.
pub fn login_command(context: &ProbeContext) -> Result<Command> {
    let mut cmd = command(context, "login")?;
    cmd.env("KOKO_CURSOR_LOGIN_EVENTS", "1");
    Ok(cmd)
}

/// The SDK's error text for a failed setup process, without credentials.
pub fn setup_error(stderr: &[u8]) -> String {
    diagnostic(stderr)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn fixture(root: &std::path::Path, body: &str) -> ProbeContext {
        let path = root.join("node-fixture");
        koko_protocol::process::write_executable(&path, format!("#!/usr/bin/env python3\n{body}")).unwrap();
        ProbeContext {
            cwd: Some(root.into()),
            env: std::collections::BTreeMap::from([("KOKO_CURSOR_NODE".into(), path.display().to_string())]),
            ..Default::default()
        }
    }

    /// Linux refuses to run a file that another test's freshly forked child
    /// still holds open for writing (ETXTBSY) until that child execs. Retry.
    fn spawn(context: &ProbeContext) -> (Connection, mpsc::Receiver<DriverEvent>) {
        for _ in 0..50 {
            match Connection::spawn(context) {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                result => return result.unwrap(),
            }
        }
        Connection::spawn(context).unwrap()
    }

    #[tokio::test]
    async fn correlates_protocol_calls_and_delivers_stream_before_exit() {
        let root = tempfile::tempdir().unwrap();
        let context = fixture(
            root.path(),
            r#"
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    op = request['type']
    if op == 'send':
        print(json.dumps({'type':'run_started','runId':'r1'}), flush=True)
        print(json.dumps({'type':'update','runId':'r1','update':{'type':'text-delta','text':'Hello'}}), flush=True)
        print(json.dumps({'type':'run_completed','result':{'status':'finished','result':'Hello **world**'}}), flush=True)
    print(json.dumps({'id':request['id'],'result':{'agentId':'a1'}}), flush=True)
    if op == 'close': break
"#,
        );
        let (connection, mut events) = spawn(&context);
        assert_eq!(connection.call("open", json!({})).await.unwrap()["agentId"], "a1");
        connection.call("send", json!({})).await.unwrap();
        let mut completed = false;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if matches!(event, DriverEvent::MessageCompleted { ref text, .. } if text == "Hello **world**") {
                    completed = true;
                }
                if matches!(event, DriverEvent::TurnCompleted { .. }) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(completed);
        connection.close().await.unwrap();
    }

    #[tokio::test]
    async fn process_exit_rejects_pending_and_later_requests_without_timeout() {
        let root = tempfile::tempdir().unwrap();
        let context = fixture(root.path(), "import sys\nsys.stdin.readline()\nsys.exit(1)\n");
        let (connection, _events) = spawn(&context);
        tokio::time::timeout(Duration::from_secs(5), async {
            assert!(connection.call("open", json!({})).await.is_err());
            assert!(connection.call("send", json!({})).await.is_err());
        })
        .await
        .unwrap();
    }

    #[test]
    fn node_minimum_is_22_13() {
        assert!(node_supported("v22.13.0"));
        assert!(node_supported("v24.1.0\n"));
        assert!(!node_supported("v22.12.1"));
        assert!(!node_supported("v20.19.0"));
        assert!(!node_supported(""));
    }

    #[test]
    fn installed_requires_the_pinned_sdk_version() {
        let root = tempfile::tempdir().unwrap();
        let context = ProbeContext {
            env: std::collections::BTreeMap::from([("KOKO_CURSOR_SDK_DIR".into(), root.path().display().to_string())]),
            ..Default::default()
        };
        assert!(!installed(&context));
        let package = root.path().join("node_modules/@cursor/sdk");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), r#"{"version":"0.0.1"}"#).unwrap();
        assert!(!installed(&context));
        std::fs::write(package.join("package.json"), format!(r#"{{"version":"{SDK_VERSION}"}}"#)).unwrap();
        assert!(installed(&context));
    }

    #[test]
    fn sdk_version_pin_matches_embedded_host_and_npm_manifests() {
        assert!(HOST.contains(&format!(r#"export const SDK_VERSION = "{SDK_VERSION}";"#)));
        let manifest: Value = serde_json::from_str(PACKAGE).unwrap();
        assert_eq!(manifest["dependencies"]["@cursor/sdk"].as_str(), Some(SDK_VERSION));
        let lock: Value = serde_json::from_str(LOCK).unwrap();
        assert_eq!(lock["packages"][""]["dependencies"]["@cursor/sdk"].as_str(), Some(SDK_VERSION));
        assert_eq!(lock["packages"]["node_modules/@cursor/sdk"]["version"].as_str(), Some(SDK_VERSION));
    }

    #[tokio::test]
    async fn an_earlier_releases_sdk_makes_setup_an_update() {
        let home = tempfile::tempdir().unwrap();
        let context = ProbeContext {
            env: std::collections::BTreeMap::from([("HOME".into(), home.path().display().to_string())]),
            ..Default::default()
        };
        let sdk = |version: &str| {
            let package = home.path().join(".koko/cache/cursor-sdk").join(version).join("node_modules/@cursor/sdk");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(package.join("package.json"), format!(r#"{{"version":"{version}"}}"#)).unwrap();
        };
        assert_eq!(previous_version(&context), None);
        sdk("1.0.35");
        sdk("1.2.0");
        // A staging folder from an interrupted install is not a release's SDK.
        std::fs::create_dir_all(home.path().join(".koko/cache/cursor-sdk/.cursor-install-x/node_modules/@cursor/sdk")).unwrap();
        assert_eq!(previous_version(&context).as_deref(), Some("1.2.0"));
        // Model discovery says what happened instead of "isn't installed", without starting Node.
        let error = reason_of(probe(&context).await.unwrap_err());
        assert!(error.contains("SDK 1.2.0") && error.contains(SDK_VERSION) && error.contains("Update it"), "{error}");
        // An explicit directory is the only SDK Koko looks at.
        let explicit = ProbeContext {
            env: std::collections::BTreeMap::from([
                ("HOME".into(), home.path().display().to_string()),
                ("KOKO_CURSOR_SDK_DIR".into(), home.path().join("elsewhere").display().to_string()),
            ]),
            ..Default::default()
        };
        assert_eq!(previous_version(&explicit), None);
    }

    #[tokio::test]
    async fn upgrade_from_1_2_0_reports_update_and_installs_pinned_sdk_alongside_old_version() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let old_pkg = home.path().join(".koko/cache/cursor-sdk/1.2.0/node_modules/@cursor/sdk");
        std::fs::create_dir_all(&old_pkg).unwrap();
        std::fs::write(old_pkg.join("package.json"), r#"{"version":"1.2.0"}"#).unwrap();

        let fake_node = bin.join("node");
        koko_protocol::process::write_executable(&fake_node, "#!/usr/bin/env sh\necho v24.0.0\n").unwrap();
        let fake_npm = bin.join("npm");
        koko_protocol::process::write_executable(
            &fake_npm,
            r#"#!/usr/bin/env python3
import json, os, pathlib, sys
assert sys.argv[1:] == ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], sys.argv
pkg = json.loads(pathlib.Path('package.json').read_text())
lock = json.loads(pathlib.Path('package-lock.json').read_text())
version = pkg['dependencies']['@cursor/sdk']
assert lock['packages']['node_modules/@cursor/sdk']['version'] == version
out = pathlib.Path('node_modules/@cursor/sdk')
out.mkdir(parents=True, exist_ok=True)
(out / 'package.json').write_text(json.dumps({'version': version}))
"#,
        )
        .unwrap();

        let context = ProbeContext {
            env: std::collections::BTreeMap::from([
                ("HOME".into(), home.path().display().to_string()),
                ("PATH".into(), format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default())),
            ]),
            ..Default::default()
        };
        assert!(!installed(&context));
        assert_eq!(previous_version(&context).as_deref(), Some("1.2.0"));
        let err = reason_of(probe(&context).await.unwrap_err());
        assert!(err.contains("SDK 1.2.0") && err.contains(SDK_VERSION) && err.contains("Update it"), "{err}");

        let destination = install(&context).await.unwrap();
        assert_eq!(destination, home.path().join(".koko/cache/cursor-sdk").join(SDK_VERSION));
        assert!(installed(&context));
        // The earlier 1.2.0 directory stays untouched for any running host.
        assert!(old_pkg.join("package.json").is_file());
        // Re-running install is a fast idempotent no-op.
        assert_eq!(install(&context).await.unwrap(), destination);
    }

    #[test]
    fn new_sessions_are_told_to_update_or_wait_instead_of_that_the_sdk_is_missing() {
        let home = tempfile::tempdir().unwrap();
        let context = ProbeContext {
            env: std::collections::BTreeMap::from([("HOME".into(), home.path().display().to_string())]),
            ..Default::default()
        };
        // A fresh machine is left to the usual "isn't installed" path.
        assert!(ensure_current(&context).is_ok());
        let old = home.path().join(".koko/cache/cursor-sdk/1.2.0/node_modules/@cursor/sdk");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("package.json"), r#"{"version":"1.2.0"}"#).unwrap();
        assert_eq!(reason_of(ensure_current(&context).unwrap_err()), outdated("1.2.0"));
        assert!(updating("1.2.0").contains("1.2.0") && updating("1.2.0").contains(SDK_VERSION));
    }

    #[test]
    fn a_second_process_that_installed_the_same_sdk_first_is_not_an_error() {
        let root = tempfile::tempdir().unwrap();
        let staged = |name: &str| {
            let dir = root.path().join(name);
            std::fs::create_dir_all(dir.join("node_modules/@cursor/sdk")).unwrap();
            dir
        };
        // The other process finished first: the destination holds the pinned SDK.
        let destination = staged("destination");
        std::fs::write(destination.join("node_modules/@cursor/sdk/package.json"), format!(r#"{{"version":"{SDK_VERSION}"}}"#)).unwrap();
        let ours = staged("ours");
        std::fs::write(ours.join("node_modules/@cursor/sdk/package.json"), format!(r#"{{"version":"{SDK_VERSION}"}}"#)).unwrap();
        assert!(promote(&ours, &destination).is_ok());
        assert!(holds_pinned(&destination));
        // A destination that does not hold the pinned SDK stays an error.
        let other = staged("other");
        std::fs::write(other.join("node_modules/@cursor/sdk/package.json"), r#"{"version":"0.0.1"}"#).unwrap();
        assert!(promote(&ours, &other).is_err());
        // Nothing in the way: a plain move.
        let free = root.path().join("free");
        assert!(promote(&ours, &free).is_ok() && holds_pinned(&free));
    }

    #[test]
    fn install_removes_only_abandoned_staging_folders() {
        let cache = tempfile::tempdir().unwrap();
        let stale = cache.path().join(".cursor-install-stale");
        let running = cache.path().join(".cursor-install-running");
        let release = cache.path().join("1.2.0");
        for dir in [&stale, &running, &release] {
            std::fs::create_dir(dir).unwrap();
        }
        let long_ago = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
        std::fs::File::open(&stale).unwrap().set_modified(long_ago).unwrap();
        std::fs::File::open(&release).unwrap().set_modified(long_ago).unwrap();
        remove_abandoned_staging(cache.path());
        assert!(!stale.exists() && running.exists() && release.exists());
    }

    fn reason_of(error: DriverError) -> String {
        match error {
            DriverError::Protocol(text) => text,
            error => error.to_string(),
        }
    }

    async fn status_retrying(context: &ProbeContext) -> Result<Value> {
        for _ in 0..50 {
            match auth_status(context).await {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    tokio::time::sleep(Duration::from_millis(20)).await
                }
                result => return result,
            }
        }
        auth_status(context).await
    }

    #[tokio::test]
    async fn auth_status_reads_the_last_json_line_and_reports_failures() {
        let root = tempfile::tempdir().unwrap();
        let context = fixture(root.path(), "import json\nprint('noise')\nprint(json.dumps({'status':'logged-in','email':'a@b.c'}))\n");
        let status = status_retrying(&context).await.unwrap();
        assert_eq!(status["status"], "logged-in");
        assert_eq!(status["email"], "a@b.c");
        let failing = fixture(root.path(), "import sys\nsys.stderr.write('Cannot find module @cursor/sdk')\nsys.exit(1)\n");
        let error = status_retrying(&failing).await.unwrap_err().to_string();
        assert!(error.contains("isn’t installed"), "{error}");
    }
}
