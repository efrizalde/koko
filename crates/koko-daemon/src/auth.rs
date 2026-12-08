//! Bearer tokens. The raw token lives only in the client's hands and the
//! bootstrap file; the store keeps SHA-256 hashes.

use anyhow::Result;
use base64::Engine;
use chrono::{DateTime, Utc};
use koko_protocol::{ClientRole, ProjectId, Scope};
use koko_store::Store;
use rand::RngExt;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub fn hash(token: &str) -> String {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    hex(&h.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn generate() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    format!("kyb_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// The label the bootstrap token is stored under. A label is only a name: a paired device chooses
/// its own, so nothing may be authorized by it. Pairing refuses it (see [`is_reserved_label`]).
pub const BOOTSTRAP_LABEL: &str = "bootstrap";

/// Whether a device may not pair under this name: the bootstrap token's, in any case.
pub fn is_reserved_label(label: &str) -> bool {
    label.trim().eq_ignore_ascii_case(BOOTSTRAP_LABEL)
}

/// The bootstrap token: its raw value (only for the local desktop app) and its id in the store.
pub struct Bootstrap {
    pub token: String,
    pub id: Uuid,
}

/// Ensure a bootstrap token exists on disk and in the store.
pub fn ensure_bootstrap(store: &Store, path: &std::path::Path) -> Result<Bootstrap> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        crate::network::keys::ensure_private_unix_mode(path)?;
        let existing = existing.trim().to_string();
        if !existing.is_empty()
            && let Some(rec) = store.token_lookup(&hash(&existing))?
            && !rec.revoked
        {
            return Ok(Bootstrap { token: existing, id: rec.id });
        }
    }
    let token = generate();
    let id = Uuid::now_v7();
    store.token_insert(id, &hash(&token), BOOTSTRAP_LABEL, &Scope::ALL)?;
    write_private(path, &token)?;
    tracing::info!(path = %path.display(), "wrote new bootstrap token");
    Ok(Bootstrap { token, id })
}

fn write_private(path: &std::path::Path, contents: &str) -> Result<()> {
    let dir = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => std::path::Path::new("."),
    };
    let file_name =
        path.file_name().and_then(|n| n.to_str()).ok_or_else(|| anyhow::anyhow!("invalid token file path: {}", path.display()))?;
    crate::network::keys::write_private_file(dir, file_name, contents.as_bytes())
}

/// Who is on the other end of a connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrincipalKind {
    /// A paired client (or the bootstrap token): a row in the token store.
    Device,
    /// Another member of the machine network, holding a session grant (design §3.3). The grant is
    /// bound to the machine and to the tailnet address it came from.
    Machine { machine_id: String, origin_ip: std::net::IpAddr },
}

#[derive(Debug, Clone)]
pub struct Principal {
    /// The token's id; for a machine, the grant's id.
    pub token_id: Uuid,
    pub label: String,
    pub scopes: Vec<Scope>,
    pub kind: PrincipalKind,
    pub role: Option<ClientRole>,
    pub expires_at: Option<DateTime<Utc>>,
    pub allowed_machines: Option<Vec<String>>,
    pub allowed_projects: Option<Vec<String>>,
}

impl Principal {
    pub fn has(&self, scope: Scope) -> bool {
        self.scopes.contains(&scope)
    }

    pub fn is_expired(&self) -> bool {
        self.expires_at.is_some_and(|exp| exp <= Utc::now())
    }

    pub fn allows_project(&self, project_id: ProjectId) -> bool {
        let Some(allowed) = &self.allowed_projects else {
            return true;
        };
        allowed.iter().any(|entry| entry.parse::<ProjectId>().map_or_else(|_| entry == &project_id.to_string(), |id| id == project_id))
    }

    pub fn allows_machine(&self, machine_id: &str) -> bool {
        self.allowed_machines.as_ref().is_none_or(|allowed| allowed.iter().any(|m| m == machine_id))
    }
}

/// Whether the principal holds this daemon's bootstrap token, the one only the local desktop app
/// reads from the data directory. Decided by token id, never by label.
pub fn is_bootstrap(state: &crate::state::AppState, principal: &Principal) -> bool {
    principal.kind == PrincipalKind::Device && principal.token_id == state.bootstrap_token_id
}

/// Whether the principal may still use the connection: a device token that is not revoked, or a
/// machine whose grant is live and which is still a member (design §3.3). Checked on every request,
/// so removal and revocation take effect at use time.
pub fn principal_is_active(state: &crate::state::AppState, principal: &Principal) -> bool {
    match &principal.kind {
        PrincipalKind::Device => !principal.is_expired() && state.store.token_is_active(principal.token_id).unwrap_or(false),
        PrincipalKind::Machine { machine_id, .. } => {
            state.network.grants.is_active(principal.token_id)
                && state.network.is_enabled()
                && state.network.membership().is_some_and(|membership| membership.is_member(machine_id))
        }
    }
}

/// What the principal may do right now. A device keeps the scopes it was issued; a machine keeps
/// the grant's scopes narrowed by this machine's current policy for it, so pausing a machine or
/// turning a capability off cuts it at once (a paused machine keeps `machine:peer`).
pub fn effective_scopes(state: &crate::state::AppState, principal: &Principal) -> Vec<Scope> {
    match &principal.kind {
        PrincipalKind::Device => principal.scopes.clone(),
        PrincipalKind::Machine { machine_id, .. } => {
            let policy = state.network.policy_scopes(machine_id);
            principal.scopes.iter().copied().filter(|scope| policy.contains(scope)).collect()
        }
    }
}

/// Extract one unambiguous bearer token. Missing and invalid credentials are both refused by callers.
pub fn parse_bearer_header<'a>(headers: &'a axum::http::HeaderMap, name: &axum::http::HeaderName) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let (first, None) = (values.next()?, values.next()) else { return None };
    let (scheme, token) = first.to_str().ok()?.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic() && b != b','))
        .then_some(token)
}

pub fn authenticate(store: &Store, raw: &str) -> Result<Option<Principal>> {
    let Some(rec) = store.token_lookup(&hash(raw))? else { return Ok(None) };
    if rec.revoked || rec.expires_at.is_some_and(|exp| exp <= Utc::now()) {
        return Ok(None);
    }
    let _ = store.token_touch(rec.id);
    Ok(Some(Principal {
        token_id: rec.id,
        label: rec.label,
        scopes: rec.scopes,
        kind: PrincipalKind::Device,
        role: rec.role,
        expires_at: rec.expires_at,
        allowed_machines: rec.allowed_machines,
        allowed_projects: rec.allowed_projects,
    }))
}

/// Scrub bearer credentials, query token/ticket values, and raw token literals from log strings.
pub fn redact_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    let is_tok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'~' | b'+' | b'/' | b'=');
    while i < bytes.len() {
        // URL query/form secrets: token=<val> or ticket=<val> (case-insensitive at key boundary).
        let boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        let rest_lower_key = |kw: &str| bytes.get(i..i + kw.len()).is_some_and(|s| s.eq_ignore_ascii_case(kw.as_bytes()));
        if boundary && (rest_lower_key("token=") || rest_lower_key("ticket=")) {
            let eq = i + if rest_lower_key("token=") { 6 } else { 7 };
            out.push_str(std::str::from_utf8(&bytes[i..eq]).unwrap_or_default());
            let mut end = eq;
            while end < bytes.len() && !bytes[end].is_ascii_whitespace() && !matches!(bytes[end], b'&' | b'#' | b'"' | b'\'' | b',' | b')')
            {
                end += 1;
            }
            if end > eq {
                out.push_str("[redacted]");
            }
            i = end;
            continue;
        }
        // Authorization header values: Bearer <token>.
        if boundary && rest_lower_key("bearer ") {
            out.push_str(std::str::from_utf8(&bytes[i..i + 7]).unwrap_or_default());
            let mut j = i + 7;
            while j < bytes.len() && bytes[j] == b' ' {
                out.push(' ');
                j += 1;
            }
            let start = j;
            while j < bytes.len() && is_tok(bytes[j]) {
                j += 1;
            }
            if j > start {
                out.push_str("[redacted]");
                i = j;
                continue;
            }
            i = start;
            continue;
        }
        // Capability URL path tickets (`/preview-proxy/<t>`, `/preview-files/<t>`, `/artifact-preview/<t>`,
        // `/visual-frame/<t>`, and `/relay/<machine>/page/<t>`).
        let is_seg = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'%');
        let capability_prefix_len = ["/preview-proxy/", "/preview-files/", "/artifact-preview/", "/visual-frame/"]
            .iter()
            .find(|prefix| bytes[i..].starts_with(prefix.as_bytes()))
            .map(|prefix| prefix.len())
            .or_else(|| {
                let after = bytes[i..].strip_prefix(b"/relay/")?;
                let slash = after.iter().position(|b| matches!(*b, b'/' | b'?' | b'#' | b' ' | b'\t' | b'\n' | b'\r'))?;
                (after.get(slash..slash + 6) == Some(b"/page/") && slash > 0 && slash <= 128).then_some(7 + slash + 6)
            });
        if let Some(plen) = capability_prefix_len {
            out.push_str(&text[i..i + plen]);
            let start = i + plen;
            if bytes[start..].starts_with(b"[redacted]") {
                out.push_str("[redacted]");
                i = start + 10;
                continue;
            }
            let mut end = start;
            while end < bytes.len() && is_seg(bytes[end]) {
                end += 1;
            }
            if end > start {
                out.push_str("[redacted]");
                i = end;
                continue;
            }
            i = start;
            continue;
        }
        // Raw koko/session/grant token literals.
        if boundary && (bytes[i..].starts_with(b"kyb_") || bytes[i..].starts_with(b"kbn_") || bytes[i..].starts_with(b"kyg_")) {
            let mut end = i + 4;
            while end < bytes.len() && is_tok(bytes[end]) {
                end += 1;
            }
            if end > i + 4 {
                out.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::redact_tokens;

    #[derive(Clone, Default)]
    pub(crate) struct Capture(pub(crate) std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for Capture {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    pub(crate) fn captured_logs() -> &'static Capture {
        static CAPTURE: std::sync::OnceLock<Capture> = std::sync::OnceLock::new();
        CAPTURE.get_or_init(|| {
            let capture = Capture::default();
            let writer = capture.clone();
            let subscriber = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish();
            let _ = tracing::subscriber::set_global_default(subscriber);
            capture
        })
    }

    #[test]
    fn redact_tokens_scrubs_headers_queries_and_raw_tokens_idempotently() {
        let sample = "GET /ws?token=kyb_abc123&ticket=tkt_999 Authorization: Bearer secret+/Tok=.123 kyb_xyz789 kbn_other";
        let once = redact_tokens(sample);
        assert!(!once.contains("kyb_abc123"), "{once}");
        assert!(!once.contains("tkt_999"), "{once}");
        assert!(!once.contains("secret+/Tok=.123"), "{once}");
        assert!(!once.contains("kyb_xyz789"), "{once}");
        assert!(!once.contains("kbn_other"), "{once}");
        assert_eq!(once, "GET /ws?token=[redacted]&ticket=[redacted] Authorization: Bearer [redacted] [redacted] [redacted]");
        assert_eq!(redact_tokens(&once), once);
    }

    #[test]
    fn redact_tokens_handles_utf8_boundaries_and_empty_query_values() {
        let sample = "🔑 token=secret1 — ticket=t1 ’ Bearer abc+/== kyb_unicode_✓?token=&next=1 —tail";
        let redacted = redact_tokens(sample);
        assert!(!redacted.contains("secret1"), "{redacted}");
        assert!(!redacted.contains("t1"), "{redacted}");
        assert!(!redacted.contains("abc+/=="), "{redacted}");
        assert!(!redacted.contains("kyb_unicode_"), "{redacted}");
        assert!(redacted.contains("🔑 token=[redacted] — ticket=[redacted] ’ Bearer [redacted] [redacted]"), "{redacted}");
        assert!(redacted.contains("?token=&next=1 —tail"), "{redacted}");
    }

    #[test]
    fn redact_tokens_scrubs_capability_url_tickets_idempotently() {
        let ticket = "550e8400-e29b-41d4-a716-446655440000";
        let sample = format!(
            "GET /preview-proxy/{ticket}/api?x=1 /preview-files/{ticket}/index.html /artifact-preview/{ticket} /visual-frame/{ticket} /relay/mach-1/page/{ticket}/sub"
        );
        let once = redact_tokens(&sample);
        assert!(!once.contains(ticket), "{once}");
        assert_eq!(
            once,
            "GET /preview-proxy/[redacted]/api?x=1 /preview-files/[redacted]/index.html /artifact-preview/[redacted] /visual-frame/[redacted] /relay/mach-1/page/[redacted]/sub"
        );
        assert_eq!(redact_tokens(&once), once);
    }

    #[test]
    fn ensure_bootstrap_writes_private_token_and_checks_permissions() {
        let dir = std::env::temp_dir().join(format!("koko-bootstrap-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let token_path = dir.join("daemon.token");
        let store = koko_store::Store::open_in_memory().unwrap();

        let created = super::ensure_bootstrap(&store, &token_path).unwrap();
        assert!(created.token.starts_with("kyb_"));
        assert_eq!(std::fs::read_to_string(&token_path).unwrap(), created.token);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(super::ensure_bootstrap(&store, &token_path).is_err());
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let reloaded = super::ensure_bootstrap(&store, &token_path).unwrap();
        assert_eq!(reloaded.token, created.token);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_bearer_header_is_strict_and_rejects_ambiguity() {
        use axum::http::{HeaderMap, HeaderValue, header};

        let mut h = HeaderMap::new();
        assert_eq!(super::parse_bearer_header(&h, &header::AUTHORIZATION), None);

        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer kyb_abc123"));
        assert_eq!(super::parse_bearer_header(&h, &header::AUTHORIZATION), Some("kyb_abc123"));

        h.insert(header::AUTHORIZATION, HeaderValue::from_static("bearer kyb_lower"));
        assert_eq!(super::parse_bearer_header(&h, &header::AUTHORIZATION), Some("kyb_lower"));

        for bad in ["Bearer ", "Bearer   tok", "Bearer tok extra", "Bearer tok\t", "Basic dXNlcjpw", "kyb_raw", "Bearer a,b"] {
            h.insert(header::AUTHORIZATION, HeaderValue::from_static(bad));
            assert_eq!(super::parse_bearer_header(&h, &header::AUTHORIZATION), None, "{bad:?}");
        }

        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer first"));
        h.append(header::AUTHORIZATION, HeaderValue::from_static("Bearer second"));
        assert_eq!(super::parse_bearer_header(&h, &header::AUTHORIZATION), None);
    }
}
