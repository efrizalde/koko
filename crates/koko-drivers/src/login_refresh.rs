//! Claude Code owns the stored login and any rotation. Short-lived probes
//! share one slot per profile, including while a cancelled caller's command
//! finishes saving the login (#107, #410).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use koko_protocol::ProviderKind;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::ProbeContext;
use crate::claude_config;

/// How long Claude Code gets to refresh its login and answer `auth status`.
/// Bounded, so a hung refresh fails the turn instead of holding it open.
const REFRESH_TIMEOUT: Duration = Duration::from_secs(30);
/// Environment variables that carry a direct credential instead of the
/// stored OAuth login. A turn running on one of these is never recovered.
const DIRECT_CREDENTIALS: [&str; 3] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/// Result of asking Claude Code whether the same turn can retry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginRefresh {
    SignedIn,
    NotRefreshable,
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

/// The refresh-token race can also surface as a generic authentication failure.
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

/// Acquire before spawning so a cancelled waiter never starts a stale probe.
pub(crate) async fn probe_permit(context: &ProbeContext) -> Option<OwnedSemaphorePermit> {
    static SLOTS: OnceLock<Mutex<HashMap<PathBuf, Arc<Semaphore>>>> = OnceLock::new();
    let key = claude_config::config_dir(context).unwrap_or_default();
    let slot = SLOTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(key)
        .or_insert_with(|| Arc::new(Semaphore::new(1)))
        .clone();
    slot.acquire_owned().await.ok()
}

/// Bound the caller's wait separately from the process lifetime. A probe
/// timeout must not interrupt Claude Code as it saves a rotated login.
pub(crate) async fn auth_status(context: &ProbeContext, binary: &Path, wait: Duration) -> Option<(bool, Value)> {
    tokio::time::timeout(wait, async {
        let permit = probe_permit(context).await?;
        let mut command = crate::claude::contextual_command(binary, context);
        command.args(["auth", "status", "--json"]).stdin(std::process::Stdio::null());
        let output = tokio::spawn(async move {
            let _permit = permit;
            tokio::time::timeout(REFRESH_TIMEOUT, crate::process_tree::output(&mut command)).await
        })
        .await
        .ok()?
        .ok()?
        .ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        let status = serde_json::from_str(text.trim())
            .ok()
            .or_else(|| serde_json::from_str(text.lines().rev().find(|line| !line.trim().is_empty())?).ok())?;
        Some((output.status.success(), status))
    })
    .await
    .ok()
    .flatten()
}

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

/// Only a successful status from a Claude subscription permits the
/// daemon's single retry. loginExpiresAt describes the whole login, not
/// the short-lived access token, so it cannot prove rotation.
pub async fn refresh_claude_login(context: &ProbeContext, error: &str) -> LoginRefresh {
    if !is_recovery_candidate(error) || has_direct_credential(context) {
        return LoginRefresh::NotRefreshable;
    }
    let Ok(binary) = crate::binary::resolve(ProviderKind::ClaudeCode, context.binary.as_ref()) else {
        return LoginRefresh::StillExpired;
    };
    let Some((true, status)) = auth_status(context, &binary, REFRESH_TIMEOUT).await else {
        return LoginRefresh::StillExpired;
    };
    if status["loggedIn"] != true || status["authMethod"] != "claude.ai" {
        return LoginRefresh::NotRefreshable;
    }
    LoginRefresh::SignedIn
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(dir: &Path, status: &str) -> ProbeContext {
        let mut env = std::collections::BTreeMap::from([
            ("CLAUDE_CONFIG_DIR".into(), dir.to_string_lossy().into_owned()),
            ("FIXTURE_CLAUDE_AUTH_STATUS".into(), status.into()),
        ]);
        for key in DIRECT_CREDENTIALS {
            env.insert(key.into(), String::new());
        }
        ProbeContext { binary: Some(crate::test_process::binary().into()), cwd: None, env }
    }

    #[test]
    fn expired_token_wording_is_recognized() {
        assert!(is_expired_token_failure("Failed to authenticate: OAuth token has expired. Please log in again"));
        assert!(is_expired_token_failure("API Error: 401 authentication_failed: token expired"));
        assert!(!is_expired_token_failure("Invalid API key · Please run /login"));
        assert!(!is_expired_token_failure("OAuth token revoked"));
    }

    #[tokio::test]
    async fn recovery_requires_native_subscription_status() {
        let dir = tempfile::tempdir().unwrap();
        let error = "OAuth token has expired";
        let mut profile = context(dir.path(), r#"{"loggedIn":true,"authMethod":"claude.ai"}"#);
        assert_eq!(refresh_claude_login(&profile, error).await, LoginRefresh::SignedIn);
        assert_eq!(refresh_claude_login(&profile, "API error: authentication_failed").await, LoginRefresh::SignedIn);
        for reason in ["OAuth token revoked", "Invalid API key", "http 429"] {
            assert_eq!(refresh_claude_login(&profile, reason).await, LoginRefresh::NotRefreshable);
        }
        for key in DIRECT_CREDENTIALS {
            profile.env.insert(key.into(), "direct".into());
            assert_eq!(refresh_claude_login(&profile, error).await, LoginRefresh::NotRefreshable);
            profile.env.insert(key.into(), String::new());
        }
        for status in [
            r#"{"loggedIn":false}"#,
            r#"{"loggedIn":true,"authMethod":"api_key"}"#,
            r#"{"loggedIn":true,"authMethod":"oauth_token"}"#,
            r#"{"loggedIn":true}"#,
            "invalid",
        ] {
            assert_ne!(refresh_claude_login(&context(dir.path(), status), error).await, LoginRefresh::SignedIn);
        }
    }

    #[tokio::test]
    async fn probes_serialize_only_within_one_profile() {
        let dir = tempfile::tempdir().unwrap();
        let first = context(dir.path(), "{}");
        let other = context(&dir.path().join("other"), "{}");
        let permit = probe_permit(&first).await.unwrap();
        let waiting = probe_permit(&first);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        assert!(futures::poll!(std::pin::pin!(probe_permit(&other))).is_ready());
        drop(permit);
        assert!(waiting.await.is_some());
    }
}
