//! Koko's one entry in Antigravity's MCP servers.
//!
//! `agy` has no per-session MCP configuration: only a global list, kept in
//! `$HOME/.gemini/config/mcp_config.json` and changed by `agy mcp add` and
//! `agy mcp remove`. Koko adds a single stdio entry, `koko`, that runs
//! `koko mcp-bridge`. The bridge is inert until a turn's environment gives it
//! the session's endpoint and credential, so every other `agy` session sees an
//! MCP server with no tools.
//!
//! The file is only ever changed through `agy`'s own CLI; Koko reads it to see
//! whether the entry is there and whose it is.
//!
//! A named Antigravity account has a profile of its own (`<account>/.gemini`), with its own
//! file; `agy mcp` reaches it with `HOME` set to the account folder. Turning the tools on or
//! off covers the machine's profile and every named account's.

use std::path::{Path, PathBuf};
use std::time::Duration;

use koko_protocol::process::NoWindow;
use serde_json::Value;
use tokio::process::Command;

pub const SERVER: &str = "koko";
const BRIDGE_ARG: &str = "mcp-bridge";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);

pub const FOREIGN: &str =
    "An Antigravity MCP server named koko already exists and isn't Koko's. Remove it with `agy mcp remove koko`, then turn this on again.";

/// Why the entry could not be put in place.
#[derive(Debug, PartialEq)]
pub enum Failure {
    /// Another program's entry already holds the name.
    Foreign,
    Other(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Foreign => formatter.write_str(FOREIGN),
            Failure::Other(text) => formatter.write_str(text),
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Entry {
    Missing,
    /// Koko's: a `koko` executable running `mcp-bridge`.
    Ours {
        command: PathBuf,
    },
    Foreign,
}

pub fn home() -> Option<PathBuf> {
    ["HOME", "USERPROFILE"].iter().find_map(std::env::var_os).filter(|home| !home.is_empty()).map(PathBuf::from)
}

fn config_path(home: &Path) -> PathBuf {
    home.join(".gemini/config/mcp_config.json")
}

/// Whether `config` (the parsed `mcp_config.json`) holds a `koko` entry, and whose.
pub fn classify(config: &Value) -> Entry {
    let Some(entry) = config.get("mcpServers").and_then(|servers| servers.get(SERVER)) else { return Entry::Missing };
    let args: Vec<&str> =
        entry.get("args").and_then(Value::as_array).map(|args| args.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let command = entry.get("command").and_then(Value::as_str).map(PathBuf::from);
    // Either separator: the file may have been written on Windows.
    let is_koko = |command: &Path| {
        let text = command.to_string_lossy();
        let name = text.rsplit(['/', '\\']).next().unwrap_or("");
        ["koko", "koko.exe"].iter().any(|candidate| name.eq_ignore_ascii_case(candidate))
    };
    match command {
        Some(command) if args == [BRIDGE_ARG] && is_koko(&command) => Entry::Ours { command },
        _ => Entry::Foreign,
    }
}

pub fn read_entry(home: &Path) -> Entry {
    match std::fs::read(config_path(home)).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) {
        Some(config) => classify(&config),
        None => Entry::Missing,
    }
}

/// One `agy mcp …` run, serialized so two sessions never write the file at once. `account` is a
/// named account's home, whose `.gemini` is its profile; `None` is the machine's own.
async fn agy_mcp(agy: &Path, account: Option<&Path>, args: &[&std::ffi::OsStr]) -> Result<(), Failure> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let mut command = Command::new(agy).no_window();
    koko_protocol::process::strip_spawn_env(&mut command);
    command.arg("mcp").args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    if let Some(home) = account {
        command.env("HOME", home).env("USERPROFILE", home);
    }
    match tokio::time::timeout(COMMAND_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(output)) => {
            let text = String::from_utf8_lossy(&output.stderr);
            let line = text.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("").trim();
            Err(Failure::Other(format!("`agy mcp` failed ({line}). Check that Antigravity runs, then turn this on again.")))
        }
        _ => Err(Failure::Other("`agy mcp` didn't answer. Check that Antigravity runs, then turn this on again.".into())),
    }
}

/// Make the `koko` entry present and Koko's. Adds it when it is missing or
/// its command no longer exists, and does nothing otherwise, so several daemons
/// on one machine do not rewrite each other's entry.
pub async fn ensure(agy: &Path, cli: &Path) -> Result<(), Failure> {
    let home = home().ok_or_else(|| Failure::Other("Koko can't find your home folder.".into()))?;
    ensure_in(agy, cli, &home, None).await
}

fn command_is_usable(command: &Path) -> bool {
    command.is_file() && !crate::askpass::is_windows_desktop_app(command)
}

async fn ensure_in(agy: &Path, cli: &Path, home: &Path, account: Option<&Path>) -> Result<(), Failure> {
    match read_entry(home) {
        Entry::Foreign => return Err(Failure::Foreign),
        Entry::Ours { command } if command_is_usable(&command) => return Ok(()),
        Entry::Ours { .. } | Entry::Missing => {}
    }
    agy_mcp(agy, account, &["add".as_ref(), SERVER.as_ref(), "--".as_ref(), cli.as_os_str(), BRIDGE_ARG.as_ref()]).await?;
    match read_entry(home) {
        Entry::Ours { command } if command_is_usable(&command) => Ok(()),
        Entry::Foreign => Err(Failure::Foreign),
        Entry::Ours { .. } | Entry::Missing => Err(Failure::Other("Antigravity didn't save the koko entry. Turn this on again.".into())),
    }
}

/// Remove the entry, only when it is Koko's.
pub async fn remove(agy: &Path) -> Result<(), Failure> {
    let Some(home) = home() else { return Ok(()) };
    remove_in(agy, &home, None).await
}

async fn remove_in(agy: &Path, home: &Path, account: Option<&Path>) -> Result<(), Failure> {
    match read_entry(home) {
        Entry::Ours { .. } => agy_mcp(agy, account, &["remove".as_ref(), SERVER.as_ref()]).await,
        Entry::Missing | Entry::Foreign => Ok(()),
    }
}

/// Every named Antigravity account's home folder that exists.
fn account_homes(settings: &koko_protocol::Settings) -> Vec<PathBuf> {
    settings
        .providers
        .get(&koko_protocol::ProviderKind::Antigravity)
        .map(|provider| provider.accounts.values().map(|account| PathBuf::from(&account.directory)).filter(|home| home.is_dir()).collect())
        .unwrap_or_default()
}

fn agy_binary(settings: &koko_protocol::Settings) -> Result<PathBuf, Failure> {
    let configured = settings.providers.get(&koko_protocol::ProviderKind::Antigravity).and_then(|provider| provider.binary.clone());
    koko_drivers::binary::resolve(koko_protocol::ProviderKind::Antigravity, configured.map(PathBuf::from).as_ref())
        .map_err(|_| Failure::Other("Antigravity isn't installed, so Koko can't add its tools yet.".into()))
}

/// Turning "Koko tools" on: put the entry in place with this machine's `agy` and `koko`.
pub async fn turn_on(settings: &koko_protocol::Settings) -> Result<(), Failure> {
    let agy = agy_binary(settings)?;
    let cli = crate::askpass::find_cli()
        .ok_or_else(|| Failure::Other("Koko can't find its command-line tool, so Antigravity can't start the bridge.".into()))?;
    ensure(&agy, &cli).await?;
    for account in account_homes(settings) {
        ensure_in(&agy, &cli, &account, Some(&account)).await?;
    }
    Ok(())
}

/// Turning it off: take the entry out when it is Koko's.
pub async fn turn_off(settings: &koko_protocol::Settings) -> Result<(), Failure> {
    let agy = agy_binary(settings)?;
    remove(&agy).await?;
    for account in account_homes(settings) {
        remove_in(&agy, &account, Some(&account)).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn upstream_bridge_is_left_alone() {
        assert_eq!(classify(&json!({"mcpServers": {"other-bridge": {"command": "other-bridge", "args": ["mcp-bridge"]}}})), Entry::Missing);
        assert_eq!(classify(&json!({"mcpServers": {"koko": {"command": "other-bridge", "args": ["mcp-bridge"]}}})), Entry::Foreign);
    }

    #[test]
    fn only_a_koko_bridge_entry_is_ours() {
        assert_eq!(classify(&json!({})), Entry::Missing);
        assert_eq!(classify(&json!({"mcpServers": {"other": {"command": "x"}}})), Entry::Missing);
        let ours = json!({"mcpServers": {"koko": {"command": "/Applications/Koko.app/Contents/MacOS/koko", "args": ["mcp-bridge"]}}});
        assert_eq!(classify(&ours), Entry::Ours { command: PathBuf::from("/Applications/Koko.app/Contents/MacOS/koko") });
        let windows = json!({"mcpServers": {"koko": {"command": "C:\\k\\koko.exe", "args": ["mcp-bridge"]}}});
        assert!(matches!(classify(&windows), Entry::Ours { .. }));
        for foreign in [
            json!({"mcpServers": {"koko": {"command": "node", "args": ["server.js"]}}}),
            json!({"mcpServers": {"koko": {"command": "koko", "args": ["mcp-bridge", "--x"]}}}),
            json!({"mcpServers": {"koko": {"serverUrl": "https://example.com/mcp"}}}),
        ] {
            assert_eq!(classify(&foreign), Entry::Foreign, "{foreign}");
        }
    }

    #[test]
    fn a_missing_file_has_no_entry() {
        let dir = std::env::temp_dir().join(format!("koko-agy-mcp-{}", uuid::Uuid::new_v4()));
        assert_eq!(read_entry(&dir), Entry::Missing);
        std::fs::create_dir_all(dir.join(".gemini/config")).unwrap();
        std::fs::write(config_path(&dir), r#"{"mcpServers":{"koko":{"command":"/a/koko","args":["mcp-bridge"]}}}"#).unwrap();
        assert_eq!(read_entry(&dir), Entry::Ours { command: PathBuf::from("/a/koko") });
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn windows_desktop_app_entry_is_rejected_as_unusable() {
        let dir = std::env::temp_dir().join(format!("koko-agy-usable-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let gui = dir.join("koko.exe");
        let cli = dir.join("bin").join("koko.exe");
        let uninstaller = dir.join("uninstall.exe");
        for file in [&gui, &cli, &uninstaller] {
            std::fs::write(file, b"").unwrap();
        }
        assert!(!command_is_usable(&gui));
        assert!(command_is_usable(&cli));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
