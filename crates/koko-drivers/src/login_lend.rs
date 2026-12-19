//! Lending and borrowing a login between machines (ADE-86 S4, design §9.4).
//!
//! **Lender side** (the broker): read the access token a harness keeps for an account, without ever
//! touching the refresh token, and ask the harness to renew its own login when it is due. Koko never
//! redeems a refresh token itself.
//!
//! **Borrower side**: a [`LoginSource`] answers for one session. The daemon registers it and puts only an
//! opaque handle in the session's environment ([`BORROW_ENV`]); the Codex driver resolves the handle itself,
//! so a lent token is never in the daemon's session config, its fingerprint or its logs.
//!
//! **Claude Code is never lent.** A Claude subscription sign-in is for Claude Code on the machine that signed
//! in, so Koko never reads its OAuth token to send it elsewhere: each machine signs in to Claude Code itself.
//!
//! * Codex: the app-server's external auth, `account/login/start { type: "chatgptAuthTokens" }`, answering
//!   `account/chatgptAuthTokens/refresh` with a fresh borrow. The token is held in memory only.
//! * omp: its own broker (`omp auth-broker serve`); the daemon sets the two `OMP_AUTH_BROKER_*` variables.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use koko_protocol::{BorrowedLogin, ProviderKind};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The session environment variable that carries a handle to the session's [`LoginSource`]. It is a
/// random id, not a secret, and the drivers remove it before spawning the harness.
pub const BORROW_ENV: &str = "KOKO_BORROWED_LOGIN";
/// What the daemon sets for omp next to `PI_CODING_AGENT_DIR`.
pub const OMP_BROKER_URL_ENV: &str = "OMP_AUTH_BROKER_URL";
pub const OMP_BROKER_TOKEN_ENV: &str = "OMP_AUTH_BROKER_TOKEN";

/// Why a session asks for a new credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenewReason {
    /// The harness got a 401 and has no refresh token of its own.
    Unauthorized,
    /// The access token's own expiry is near.
    Expiring,
}

/// Where one session's borrowed credential comes from. Implemented by the daemon over `peer.login.*`.
#[async_trait]
pub trait LoginSource: Send + Sync {
    /// The credential this session currently holds. Never a network call.
    async fn current(&self) -> std::result::Result<BorrowedLogin, String>;
    /// Borrow again: the broker rotated, or the harness was rejected. The text of an error is for the
    /// user ("Codex signs in through the VPS, which is offline.").
    async fn renew(&self, reason: RenewReason) -> std::result::Result<BorrowedLogin, String>;
}

fn registry() -> &'static Mutex<HashMap<String, Arc<dyn LoginSource>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<dyn LoginSource>>>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

/// Register a session's source; returns the handle for [`BORROW_ENV`].
pub fn register(source: Arc<dyn LoginSource>) -> String {
    let handle = uuid::Uuid::new_v4().simple().to_string();
    registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(handle.clone(), source);
    handle
}

pub fn lookup(handle: &str) -> Option<Arc<dyn LoginSource>> {
    registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(handle).cloned()
}

/// Drop a handle once its session is gone.
pub fn unregister(handle: &str) {
    registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(handle);
}

/// The source a session's environment names, if any.
pub fn source_of(env: &HashMap<String, String>) -> Option<Arc<dyn LoginSource>> {
    env.get(BORROW_ENV).and_then(|handle| lookup(handle))
}

// ---- errors that mean "the lent login no longer works" ----

/// Whether a failed turn's text says the harness' login was rejected. Used to re-borrow, resume and
/// send the message again. The strings are the ones the spike saw (`Failed to authenticate: OAuth
/// token revoked…`, Codex `workspace routing discovery unauthorized (401)`); an expired token reads
/// "expired" instead of "revoked" on the same `authentication_failed` path.
pub fn is_login_failure(kind: ProviderKind, text: &str) -> bool {
    // A temporary network-edge block wears an auth label but the login is
    // fine: never re-borrow or re-authenticate for it.
    if crate::failure::is_network_edge_block(text) {
        return false;
    }
    let text = text.to_ascii_lowercase();
    match kind {
        ProviderKind::ClaudeCode => {
            text.contains("oauth token revoked")
                || text.contains("oauth token has expired")
                || text.contains("authentication_failed")
                || text.contains("failed to authenticate")
                || text.contains("invalid bearer token")
        }
        ProviderKind::Codex => {
            text.contains("unauthorized (401)") || text.contains("empty_string") || text.contains("failed to refresh token")
        }
        _ => false,
    }
}

// ---- borrower side: what each harness gets ----

/// The two variables that point omp at the broker's `omp auth-broker serve`.
pub fn omp_env(login: &BorrowedLogin) -> Option<Vec<(&'static str, String)>> {
    match login {
        BorrowedLogin::Omp { url, token } => Some(vec![(OMP_BROKER_URL_ENV, url.clone()), (OMP_BROKER_TOKEN_ENV, token.clone())]),
        _ => None,
    }
}

/// The params of Codex's `account/login/start` for external auth, or of the answer to
/// `account/chatgptAuthTokens/refresh` (without the `type`).
pub fn codex_external_auth(login: &BorrowedLogin) -> Option<Value> {
    match login {
        BorrowedLogin::Codex { access_token, account_id, plan_type, .. } => Some(serde_json::json!({
            "accessToken": access_token,
            "chatgptAccountId": account_id,
            "chatgptPlanType": plan_type,
        })),
        _ => None,
    }
}

// ---- lender side: reading what the harness keeps ----

// ---- Claude Code: never lent, only located ----

/// The macOS Keychain service Claude Code uses for a config directory: the plain name for the default
/// directory, and the name plus the first 8 hex digits of the SHA-256 of the path for a custom one.
pub fn claude_keychain_service(custom_config_dir: Option<&str>) -> String {
    match custom_config_dir {
        Some(dir) => {
            let digest = Sha256::digest(dir.as_bytes());
            let suffix: String = digest.iter().take(4).map(|byte| format!("{byte:02x}")).collect();
            format!("Claude Code-credentials-{suffix}")
        }
        None => "Claude Code-credentials".into(),
    }
}

/// A Codex login as the broker reads it from `auth.json`.
#[derive(Clone)]
pub struct CodexStored {
    pub access_token: String,
    pub id_token: Option<String>,
    pub account_id: String,
    pub plan_type: Option<String>,
    /// The access token's own expiry (JWT `exp`), in seconds.
    pub expires_at: Option<i64>,
}

impl std::fmt::Debug for CodexStored {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CodexStored").field("plan_type", &self.plan_type).field("expires_at", &self.expires_at).finish_non_exhaustive()
    }
}

fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(text.trim_end_matches('=')).ok()
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    serde_json::from_slice(&base64url_decode(payload)?).ok()
}

/// Read the broker's Codex login from `<CODEX_HOME>/auth.json`. Codex 0.165 keeps it there when
/// `cli_auth_credentials_store = "file"`; with the OS keyring the broker cannot lend it.
pub fn read_codex(env: &BTreeMap<String, String>) -> std::result::Result<CodexStored, String> {
    let home = env
        .get("CODEX_HOME")
        .cloned()
        .or_else(|| std::env::var("CODEX_HOME").ok())
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env.get("HOME")
                .cloned()
                .or_else(|| std::env::var("HOME").ok())
                .or_else(|| std::env::var("USERPROFILE").ok())
                .map(|home| PathBuf::from(home).join(".codex"))
        })
        .ok_or_else(|| "Codex has no home folder on this machine.".to_string())?;
    let bytes = std::fs::read(home.join("auth.json")).map_err(|_| {
        "Codex is not signed in here, or keeps its login in the system keyring. Set cli_auth_credentials_store = \"file\" in Codex's config and sign in again.".to_string()
    })?;
    codex_stored_from_json(&serde_json::from_slice::<Value>(&bytes).map_err(|_| "Codex's auth.json could not be read.".to_string())?)
}

pub fn codex_stored_from_json(value: &Value) -> std::result::Result<CodexStored, String> {
    let tokens = value.get("tokens").ok_or(
        "Codex is signed in with an API key, which can't be shared. Sign in to Codex with ChatGPT there, or push the key instead.",
    )?;
    let access_token =
        tokens.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty()).ok_or("Codex is not signed in here.")?.to_string();
    let id_token = tokens.get("id_token").and_then(Value::as_str).map(str::to_string);
    let account_id = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            id_token.as_deref().and_then(jwt_claims).and_then(|claims| {
                claims.pointer("/https:~1~1api.openai.com~1auth/chatgpt_account_id").and_then(Value::as_str).map(str::to_string)
            })
        })
        .ok_or("Codex's login has no account id.")?;
    let plan_type = id_token
        .as_deref()
        .and_then(jwt_claims)
        .and_then(|claims| claims.pointer("/https:~1~1api.openai.com~1auth/chatgpt_plan_type").and_then(Value::as_str).map(str::to_string));
    let expires_at = jwt_claims(&access_token).and_then(|claims| claims.get("exp").and_then(Value::as_i64));
    Ok(CodexStored { access_token, id_token, account_id, plan_type, expires_at })
}

/// When a lent Codex access token expires (its JWT `exp`), in seconds.
pub fn codex_expires_at(access_token: &str) -> Option<i64> {
    jwt_claims(access_token).and_then(|claims| claims.get("exp").and_then(Value::as_i64))
}

/// A plan name for a client: "pro" reads "Pro".
pub fn codex_plan_label(plan_type: Option<&str>) -> Option<String> {
    let plan = plan_type.filter(|plan| !plan.is_empty())?;
    Some(plan[..1].to_uppercase() + &plan[1..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn jwt(claims: Value) -> String {
        use base64::Engine;
        let part = |value: &Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap());
        format!("{}.{}.sig", part(&json!({"alg":"none"})), part(&claims))
    }

    #[test]
    fn keychain_services_match_what_claude_code_derives() {
        assert_eq!(claude_keychain_service(None), "Claude Code-credentials");
        // sha256("/x") starts 0x2d... ; only the shape is fixed here, the digest is Claude's own.
        let service = claude_keychain_service(Some("/some/dir"));
        assert!(service.starts_with("Claude Code-credentials-") && service.len() == "Claude Code-credentials-".len() + 8);
        assert_eq!(service, claude_keychain_service(Some("/some/dir")));
        assert_ne!(service, claude_keychain_service(Some("/some/other")));
    }

    #[test]
    fn codex_logins_come_from_auth_json_and_the_jwts() {
        let id_token = jwt(json!({"https://api.openai.com/auth": {"chatgpt_plan_type": "pro", "chatgpt_account_id": "acct-1"}}));
        let access = jwt(json!({"exp": 1_791_000_000i64}));
        let stored = codex_stored_from_json(
            &json!({"tokens": {"id_token": id_token, "access_token": access, "refresh_token": "r", "account_id": "acct-9"}}),
        )
        .unwrap();
        assert_eq!(
            (stored.account_id.as_str(), stored.plan_type.as_deref(), stored.expires_at),
            ("acct-9", Some("pro"), Some(1_791_000_000))
        );
        assert_eq!(codex_plan_label(stored.plan_type.as_deref()).as_deref(), Some("Pro"));
        assert!(!format!("{stored:?}").contains("sig"), "Debug never shows a token");
        // The account id falls back to the id token's claim.
        let from_claim = codex_stored_from_json(&json!({"tokens": {"id_token": id_token, "access_token": access}})).unwrap();
        assert_eq!(from_claim.account_id, "acct-1");
        assert!(codex_stored_from_json(&json!({"OPENAI_API_KEY": "sk-x"})).unwrap_err().contains("API key"));
    }

    #[test]
    fn login_failures_are_recognized_per_harness() {
        assert!(is_login_failure(ProviderKind::ClaudeCode, "Failed to authenticate: OAuth token revoked. Please log in again"));
        assert!(is_login_failure(ProviderKind::ClaudeCode, "API error: authentication_failed"));
        assert!(!is_login_failure(ProviderKind::ClaudeCode, "claude: error_max_turns"));
        assert!(is_login_failure(ProviderKind::Codex, "workspace routing discovery unauthorized (401)"));
        assert!(!is_login_failure(ProviderKind::Pi, "OAuth token revoked"));
    }

    #[test]
    fn borrowed_logins_map_to_each_harness_and_never_cross() {
        let codex =
            BorrowedLogin::Codex { access_token: "a".into(), account_id: "acct".into(), plan_type: Some("pro".into()), id_token: None };
        assert_eq!(codex_external_auth(&codex).unwrap()["chatgptAccountId"], "acct");
        assert!(omp_env(&codex).is_none());
        let omp = BorrowedLogin::Omp { url: "http://100.64.0.1:7878".into(), token: "b".into() };
        assert_eq!(omp_env(&omp).unwrap().len(), 2);
        assert!(codex_external_auth(&omp).is_none());
        assert!(!format!("{omp:?}").contains("7878"));
    }

    struct Fixed;
    #[async_trait]
    impl LoginSource for Fixed {
        async fn current(&self) -> std::result::Result<BorrowedLogin, String> {
            Ok(BorrowedLogin::Omp { url: "http://broker".into(), token: "x".into() })
        }
        async fn renew(&self, _: RenewReason) -> std::result::Result<BorrowedLogin, String> {
            Err("offline".into())
        }
    }

    #[tokio::test]
    async fn the_registry_hands_a_session_its_source_by_handle() {
        let handle = register(Arc::new(Fixed));
        let env: HashMap<String, String> = [(BORROW_ENV.to_string(), handle.clone())].into();
        assert!(matches!(source_of(&env).unwrap().current().await, Ok(BorrowedLogin::Omp { .. })));
        unregister(&handle);
        assert!(source_of(&env).is_none());
        assert!(source_of(&HashMap::new()).is_none());
    }
}
