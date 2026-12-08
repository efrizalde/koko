//! Metadata-only change detection for Antigravity's login storage.
//!
//! Koko never reads, opens, or parses Antigravity OAuth tokens or keyring secrets.
//! Instead, [`shared_login_mark`] inspects only file metadata (size and modification
//! time of `agy`'s credential files) and keyring item timestamps (`cdat`/`mdat` on
//! macOS via `security` without `-w`, `get_created`/`get_modified` on Linux Secret
//! Service without `get_secret`), so Koko can tell when a sign-in or token refresh
//! changed storage without ever touching secret bytes.

use std::path::{Path, PathBuf};

fn token_files(home: &Path) -> [PathBuf; 2] {
    let dir = home.join(".gemini").join("antigravity-cli");
    [dir.join("antigravity-oauth-token"), dir.join("oauth_creds.json")]
}

/// Where the machine's own `agy` login lives, cheaply: the token files' sizes and times and the
/// keyring item's timestamps, never the token. Used both to detect when a named account's sign-in
/// overwrote the machine's own login and to lift usage-read sign-in pauses when an external
/// sign-in occurs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedLoginMark {
    files: String,
    /// `None` when the keyring couldn't be asked; then only the files are compared.
    keyring: Option<String>,
}

impl SharedLoginMark {
    /// The login metadata changed between `self` and `later`.
    pub fn changed(&self, later: &SharedLoginMark) -> bool {
        self.files != later.files || matches!((&self.keyring, &later.keyring), (Some(before), Some(after)) if before != after)
    }
}

/// The [`SharedLoginMark`] of the login `agy` uses with `home` as its home.
pub async fn shared_login_mark(home: Option<&Path>) -> SharedLoginMark {
    let files = home
        .map(|home| {
            token_files(home)
                .iter()
                .map(|file| match std::fs::metadata(file) {
                    Ok(meta) => format!("{}:{:?}", meta.len(), meta.modified().ok()),
                    Err(_) => "-".into(),
                })
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_default();
    SharedLoginMark { files, keyring: keyring_mark(home).await }
}

/// `security`'s exit status when the keychain has no such item (`errSecItemNotFound`).
#[cfg(target_os = "macos")]
const SECURITY_ITEM_NOT_FOUND: i32 = 44;

/// Whether `home` is known to be some other folder than the person's own: a named account's
/// home, whose login is a file in its profile. The Keychain item belongs to the machine's login.
#[cfg(target_os = "macos")]
fn is_other_home(home: Option<&Path>) -> bool {
    match (home, std::env::var_os("HOME").map(PathBuf::from)) {
        (Some(home), Some(own)) => home != own,
        _ => false,
    }
}

/// Whether `home` is the person's own home folder, whose `agy` uses their keyring.
#[cfg(target_os = "linux")]
fn is_user_home(home: Option<&Path>) -> bool {
    let own = std::env::var_os("HOME").map(PathBuf::from);
    match (home, own) {
        (Some(home), Some(own)) => home == own,
        _ => false,
    }
}

/// The Keychain item's attributes (`cdat`, `mdat`) through `security` without `-w`: metadata only,
/// which never asks for the Keychain password and never reads the token.
#[cfg(target_os = "macos")]
async fn keyring_mark(home: Option<&Path>) -> Option<String> {
    use koko_protocol::process::NoWindow;
    if is_other_home(home) {
        return Some("other home".into());
    }
    let mut command = tokio::process::Command::new("/usr/bin/security").no_window();
    command.args(["find-generic-password", "-s", "gemini", "-a", "antigravity"]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(3), crate::process_tree::output(&mut command)).await.ok()?.ok()?;
    if output.status.code() == Some(SECURITY_ITEM_NOT_FOUND) {
        return Some("absent".into());
    }
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let dates: Vec<&str> =
        text.lines().map(str::trim).filter(|line| line.starts_with("\"cdat\"") || line.starts_with("\"mdat\"")).collect();
    (!dates.is_empty()).then(|| dates.join(" "))
}

/// The Secret Service items' creation and modification times, which locked items show too.
#[cfg(target_os = "linux")]
async fn keyring_mark(home: Option<&Path>) -> Option<String> {
    if !is_user_home(home) {
        return Some("other home".into());
    }
    let read = tokio::task::spawn_blocking(|| {
        use dbus_secret_service::{EncryptionType, SecretService};
        let Ok(service) = SecretService::connect(EncryptionType::Plain) else { return Some("no secret service".to_string()) };
        let attributes = std::collections::HashMap::from([("service", "gemini"), ("username", "antigravity")]);
        let found = service.search_items(attributes).ok()?;
        let mut marks: Vec<String> = found
            .unlocked
            .iter()
            .chain(found.locked.iter())
            .map(|item| format!("{}/{}", item.get_created().unwrap_or(0), item.get_modified().unwrap_or(0)))
            .collect();
        marks.sort();
        Some(if marks.is_empty() { "absent".into() } else { marks.join(",") })
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), read).await.ok()?.ok()?
}

/// The Windows Credential Manager shows no modification time without reading the credential.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
async fn keyring_mark(_home: Option<&Path>) -> Option<String> {
    None
}
