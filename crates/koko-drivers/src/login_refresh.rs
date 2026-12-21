//! Recovering a turn whose own stored Claude Code login token expired (#107).
//!
//! Koko never redeems a refresh token itself. When a turn fails on an expired
//! token and the account's login is a stored OAuth login with a refresh
//! token, Claude Code refreshes it through its own `auth status` path, run
//! to completion under a lock shared by every recovery for that account, and
//! the stored expiry is verified fresh before the caller continues the turn.
//! Direct credentials (an API key or a static token in the environment) and
//! revoked or invalid credentials never trigger a refresh: those fail as
//! they do today. Informational probes still never run Claude Code while a
//! login is due for a refresh (`claude_config::login_due_for_refresh`); this
//! path is the opposite, a deliberate refresh that waits for Claude Code to
//! save the rotated login and then checks that it did.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use koko_protocol::ProviderKind;
use koko_protocol::process::NoWindow;
use serde_json::Value;

use crate::ProbeContext;
use crate::claude_config;

/// How long Claude Code gets to refresh its login and answer `auth status`.
/// Bounded, so a hung refresh fails the turn instead of holding it open.
const REFRESH_TIMEOUT: Duration = Duration::from_secs(30);
/// Claude Code refreshes five minutes before the access token expires; a
/// stored login inside that margin counts as due.
const REFRESH_MARGIN_MS: u64 = 5 * 60 * 1000;
/// Environment variables that carry a direct credential instead of the
/// stored OAuth login. A turn running on one of these is never recovered.
const DIRECT_CREDENTIALS: [&str; 3] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/// Whether a stored login was made fresh again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginRefresh {
    /// The stored login's expiry is in the future again; continue the turn.
    Fresh,
    /// Not an expired-token failure on a refreshable stored login: a direct
    /// credential, a revoked or invalid credential, no stored OAuth login,
    /// or a login that is already fresh while the failure says otherwise.
    /// The turn fails as it does today, without running Claude Code.
    NotRefreshable,
    /// A refresh was attempted (or the login could not be read back fresh)
    /// and the stored login is still expired. The turn fails as today.
    StillExpired,
}

/// Whether `text` says the login token expired, in Claude Code's words.
pub fn is_expired_token_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "oauth token has expired",
        "oauth token expired",
        "access token has expired",
        "access token expired",
        "token has expired",
        "token expired",
        "expired token",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// A generic authentication failure that an expired token also produces (the
/// refresh-token race answers `authentication_failed`): recoverable only
/// when the stored login is actually due for a refresh.
fn is_generic_auth_failure(lower: &str) -> bool {
    [
        "authentication_failed",
        "authentication_error",
        "failed to authenticate",
        "invalid bearer token",
        "api error: 401",
        "401 unauthorized",
        "unauthorized (401)",
        "http 401",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// One lock per account config directory, shared by every recovery in this
/// process, so two turns on one account never race two refreshes and the
/// second waiter re-reads the login the first one refreshed.
fn refresh_lock(context: &ProbeContext) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let key = claude_config::config_dir(context).map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|| "default".to_string());
    LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry(key).or_default().clone()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.as_millis() as u64)
}

/// The stored login's expiry, when it is a refreshable OAuth login (it holds
/// a refresh token). Only the expiry is read; no token leaves this module.
async fn stored_expiry(context: &ProbeContext) -> Option<u64> {
    let login = claude_config::decode_login(&claude_config::stored_login(context).await?)?;
    let oauth = login.get("claudeAiOauth")?;
    let refreshable = oauth.get("refreshToken").and_then(Value::as_str).is_some_and(|token| !token.trim().is_empty());
    refreshable.then(|| oauth.get("expiresAt").and_then(Value::as_u64)).flatten()
}

/// Whether `error` could be an expired stored login at all: expired-token
/// wording, or a generic authentication failure an expired token also
/// produces. Revoked and invalid credentials are never candidates, so the
/// caller can fail those fast without holding the turn open.
pub fn is_recovery_candidate(error: &str) -> bool {
    // A temporary network-edge block is not an expired login, however it is
    // labelled: refreshing the token cannot clear it.
    if crate::failure::is_network_edge_block(error) {
        return false;
    }
    let lower = error.to_ascii_lowercase();
    !lower.contains("revoked") && !lower.contains("invalid api key") && (is_expired_token_failure(error) || is_generic_auth_failure(&lower))
}

/// Whether the turn runs on a direct credential instead of the stored
/// OAuth login, in which case it is never recovered.
pub fn has_direct_credential(context: &ProbeContext) -> bool {
    DIRECT_CREDENTIALS.iter().any(|key| {
        // An empty override suppresses the inherited value for named accounts.
        match context.env.get(*key) {
            Some(value) => !value.trim().is_empty(),
            None => std::env::var(key).is_ok_and(|value| !value.trim().is_empty()),
        }
    })
}

/// Refresh the account's stored Claude Code login after a turn failed with
/// `error`, when that failure is an expired token on a refreshable login.
/// See the module docs for what never triggers a refresh.
pub async fn refresh_claude_login(context: &ProbeContext, error: &str) -> LoginRefresh {
    if !is_recovery_candidate(error) {
        return LoginRefresh::NotRefreshable;
    }
    let explicit = is_expired_token_failure(error);
    if has_direct_credential(context) {
        return LoginRefresh::NotRefreshable;
    }
    let lock = refresh_lock(context);
    let _guard = lock.lock().await;
    let Some(expires_at) = stored_expiry(context).await else {
        return LoginRefresh::NotRefreshable;
    };
    let now = now_ms();
    if expires_at > now.saturating_add(REFRESH_MARGIN_MS) {
        // Already fresh: another process refreshed it first, and an explicit
        // expiry failure may continue. A generic failure on a fresh login is
        // a revoked or invalid credential, which fails fast.
        return if explicit { LoginRefresh::Fresh } else { LoginRefresh::NotRefreshable };
    }
    // Due (or expired): Claude Code refreshes its own login through its
    // auth-status path, waited to completion so it saves the rotation.
    let Ok(binary) = crate::binary::resolve(ProviderKind::ClaudeCode, context.binary.as_ref()) else {
        return LoginRefresh::StillExpired;
    };
    let mut command = crate::binary::command(&binary).no_window();
    command.args(["auth", "status", "--json"]).stdin(std::process::Stdio::null());
    if let Some(cwd) = context.cwd.as_deref() {
        command.current_dir(cwd);
    }
    koko_protocol::process::apply_spawn_env(&mut command, &context.env);
    let output = tokio::time::timeout(REFRESH_TIMEOUT, crate::process_tree::output(&mut command)).await;
    let logged_in = match output {
        Ok(Ok(output)) => {
            let text = String::from_utf8_lossy(&output.stdout);
            let status = serde_json::from_str::<Value>(text.trim())
                .ok()
                .or_else(|| text.lines().rev().find(|line| !line.trim().is_empty()).and_then(|line| serde_json::from_str(line).ok()));
            status.is_some_and(|status| {
                status.get("loggedIn").and_then(Value::as_bool) == Some(true)
                    && !status.get("authMethod").and_then(Value::as_str).is_some_and(|method| method.to_ascii_lowercase().contains("api"))
            })
        }
        _ => false,
    };
    if !logged_in {
        return LoginRefresh::StillExpired;
    }
    match stored_expiry(context).await {
        Some(expires_at) if expires_at > now_ms() => LoginRefresh::Fresh,
        _ => LoginRefresh::StillExpired,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::path::{Path, PathBuf};

    #[cfg(unix)]
    fn context(dir: &Path, binary: Option<PathBuf>, extra: &[(&str, &str)]) -> ProbeContext {
        let mut env: std::collections::BTreeMap<String, String> =
            [("CLAUDE_CONFIG_DIR".to_string(), dir.to_string_lossy().into_owned())].into();
        for (key, value) in extra {
            env.insert((*key).to_string(), (*value).to_string());
        }
        // Named accounts suppress inherited direct credentials; do the same so
        // the test machine's own environment cannot leak in.
        for key in DIRECT_CREDENTIALS {
            env.entry(key.to_string()).or_default();
        }
        ProbeContext { binary, cwd: None, env }
    }

    #[cfg(unix)]
    fn write_login(dir: &Path, expires_at: u64, refresh_token: Option<&str>) {
        let mut oauth = serde_json::json!({ "accessToken": "a", "expiresAt": expires_at, "subscriptionType": "max" });
        if let Some(token) = refresh_token {
            oauth["refreshToken"] = Value::String(token.into());
        }
        std::fs::write(dir.join(".credentials.json"), serde_json::json!({ "claudeAiOauth": oauth }).to_string()).unwrap();
    }

    /// A fake `claude` whose `auth status` counts its runs in `runs` and,
    /// when `refresh` is set, rewrites the stored login with a fresh expiry
    /// the way Claude Code saves a rotation.
    #[cfg(unix)]
    fn fake_claude(dir: &Path, refresh: bool) -> PathBuf {
        let binary = dir.join("claude");
        let fresh = now_ms() + 8 * 60 * 60 * 1000;
        let rotate = if refresh {
            format!(
                "printf '%s' '{{\"claudeAiOauth\":{{\"accessToken\":\"b\",\"refreshToken\":\"r2\",\"expiresAt\":{fresh}}}}}' > \"$CLAUDE_CONFIG_DIR/.credentials.json\"\n"
            )
        } else {
            String::new()
        };
        koko_protocol::process::write_executable(
            &binary,
            format!(
                "#!/bin/sh\necho run >> \"$CLAUDE_CONFIG_DIR/runs\"\n{rotate}echo '{{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"subscriptionType\":\"max\"}}'\n"
            ),
        )
        .unwrap();
        binary
    }

    #[cfg(unix)]
    fn runs(dir: &Path) -> usize {
        std::fs::read_to_string(dir.join("runs")).map_or(0, |text| text.lines().count())
    }

    #[test]
    fn expired_token_wording_is_recognized() {
        assert!(is_expired_token_failure("Failed to authenticate: OAuth token has expired. Please log in again"));
        assert!(is_expired_token_failure("API Error: 401 authentication_failed: token expired"));
        assert!(!is_expired_token_failure("Invalid API key · Please run /login"));
        assert!(!is_expired_token_failure("OAuth token revoked"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_expired_login_is_refreshed_through_auth_status_and_verified_fresh() {
        let dir = tempfile::tempdir().unwrap();
        write_login(dir.path(), now_ms() - 1_000, Some("r"));
        let binary = fake_claude(dir.path(), true);
        let context = context(dir.path(), Some(binary), &[]);
        let outcome = refresh_claude_login(&context, "Failed to authenticate: OAuth token has expired").await;
        assert_eq!(outcome, LoginRefresh::Fresh);
        assert_eq!(runs(dir.path()), 1);
        assert!(stored_expiry(&context).await.unwrap() > now_ms());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_login_still_expired_after_the_refresh_falls_through() {
        let dir = tempfile::tempdir().unwrap();
        write_login(dir.path(), now_ms() - 1_000, Some("r"));
        let binary = fake_claude(dir.path(), false);
        let context = context(dir.path(), Some(binary), &[]);
        let outcome = refresh_claude_login(&context, "OAuth token has expired").await;
        assert_eq!(outcome, LoginRefresh::StillExpired);
        assert_eq!(runs(dir.path()), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn direct_credentials_and_revoked_logins_never_refresh() {
        let dir = tempfile::tempdir().unwrap();
        write_login(dir.path(), now_ms() - 1_000, Some("r"));
        let binary = fake_claude(dir.path(), true);
        let direct = context(dir.path(), Some(binary.clone()), &[("ANTHROPIC_API_KEY", "sk-test")]);
        assert_eq!(refresh_claude_login(&direct, "OAuth token has expired").await, LoginRefresh::NotRefreshable);
        let stored = context(dir.path(), Some(binary), &[]);
        assert_eq!(
            refresh_claude_login(&stored, "Failed to authenticate: OAuth token revoked. Please log in again").await,
            LoginRefresh::NotRefreshable
        );
        assert_eq!(refresh_claude_login(&stored, "Invalid API key · Please run /login").await, LoginRefresh::NotRefreshable);
        assert_eq!(runs(dir.path()), 0, "Claude Code never ran");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_signed_out_or_unrefreshable_login_never_refreshes() {
        let dir = tempfile::tempdir().unwrap();
        let binary = fake_claude(dir.path(), true);
        let context = context(dir.path(), Some(binary), &[]);
        // No stored login at all.
        assert_eq!(refresh_claude_login(&context, "OAuth token has expired").await, LoginRefresh::NotRefreshable);
        // A stored login with no refresh token to redeem.
        write_login(dir.path(), now_ms() - 1_000, None);
        assert_eq!(refresh_claude_login(&context, "OAuth token has expired").await, LoginRefresh::NotRefreshable);
        assert_eq!(runs(dir.path()), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_generic_failure_recovers_only_when_the_login_is_due() {
        let dir = tempfile::tempdir().unwrap();
        let binary = fake_claude(dir.path(), true);
        let context = context(dir.path(), Some(binary), &[]);
        // Fresh login, generic failure: a revoked or invalid credential.
        write_login(dir.path(), now_ms() + 8 * 60 * 60 * 1000, Some("r"));
        assert_eq!(refresh_claude_login(&context, "API error: authentication_failed").await, LoginRefresh::NotRefreshable);
        assert_eq!(runs(dir.path()), 0);
        // Due login, generic failure: the refresh-token race.
        write_login(dir.path(), now_ms() - 1_000, Some("r"));
        assert_eq!(refresh_claude_login(&context, "API error: authentication_failed").await, LoginRefresh::Fresh);
        assert_eq!(runs(dir.path()), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_explicit_expiry_on_an_already_fresh_login_continues_without_running_claude() {
        let dir = tempfile::tempdir().unwrap();
        // Another process refreshed the login seconds after the turn failed.
        write_login(dir.path(), now_ms() + 8 * 60 * 60 * 1000, Some("r"));
        let binary = fake_claude(dir.path(), true);
        let context = context(dir.path(), Some(binary), &[]);
        assert_eq!(refresh_claude_login(&context, "OAuth token has expired").await, LoginRefresh::Fresh);
        assert_eq!(runs(dir.path()), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_recoveries_for_one_account_refresh_once() {
        let dir = tempfile::tempdir().unwrap();
        write_login(dir.path(), now_ms() - 1_000, Some("r"));
        let binary = fake_claude(dir.path(), true);
        let context = context(dir.path(), Some(binary), &[]);
        let (first, second) = tokio::join!(
            refresh_claude_login(&context, "OAuth token has expired"),
            refresh_claude_login(&context, "OAuth token has expired")
        );
        assert_eq!((first, second), (LoginRefresh::Fresh, LoginRefresh::Fresh));
        assert_eq!(runs(dir.path()), 1, "the shared lock serialized the refresh");
    }
}
