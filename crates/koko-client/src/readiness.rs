//! Identity proof for the daemon readiness probe (`koko status`, issue #291).
//!
//! The CLI sends a random challenge to `GET /health?challenge=<hex>`; the daemon
//! answers with an HMAC keyed by its bootstrap token (the secret in the data
//! directory's `daemon.token`). Only the daemon recorded for that directory can
//! produce the proof, and neither the token nor the proof is ever printed by
//! the CLI: a wrong process or a daemon from another data directory fails the
//! check instead of looking healthy.

use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// What `GET /health?challenge=…` returns. Without a challenge the endpoint
/// still answers the plain text `ok` it always has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthReport {
    pub status: String,
    pub pid: u32,
    pub environment_id: String,
    /// Startup recovery finished and the daemon is serving.
    pub startup_ready: bool,
    /// The persisted state projection is readable.
    pub projection_ready: bool,
    /// Hex HMAC over the challenge, pid, and environment id. Verified by the
    /// caller and never displayed.
    pub proof: String,
}

/// A challenge is 32 to 128 hex characters (16 to 64 random bytes).
pub fn valid_challenge(challenge: &str) -> bool {
    (32..=128).contains(&challenge.len()) && challenge.len().is_multiple_of(2) && challenge.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        key_block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let inner: Vec<u8> = key_block.iter().map(|b| b ^ 0x36).chain(message.iter().copied()).collect();
    let outer: Vec<u8> = key_block.iter().map(|b| b ^ 0x5c).chain(Sha256::digest(&inner)).collect();
    Sha256::digest(&outer).into()
}

/// The proof a daemon holding `token` gives for one challenge. Binding the pid
/// and environment id stops a proof being replayed for a different process.
pub fn proof(token: &str, challenge: &str, pid: u32, environment_id: &str) -> String {
    let message = format!("koko-health-v1\n{challenge}\n{pid}\n{environment_id}");
    hmac_sha256(token.as_bytes(), message.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether `report` proves the answering process holds `token` for `challenge`.
pub fn verify(token: &str, challenge: &str, report: &HealthReport) -> bool {
    let expected = proof(token, challenge, report.pid, &report.environment_id);
    expected.len() == report.proof.len() && expected.bytes().zip(report.proof.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// Validate an explicit probe URL: http(s) only, a host, and no embedded
/// credentials, query, or fragment. Returns the origin (with any path prefix)
/// without a trailing slash, ready for `/health` to be appended.
pub fn validate_probe_url(raw: &str) -> Result<String> {
    let url = url::Url::parse(raw).map_err(|_| anyhow!("invalid probe URL {raw:?}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(anyhow!("probe URL must be http or https, not {}", url.scheme()));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(anyhow!("probe URL must not embed credentials"));
    }
    if url.host().is_none() {
        return Err(anyhow!("probe URL must name a host"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(anyhow!("probe URL must not carry a query or fragment"));
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(token: &str, challenge: &str) -> HealthReport {
        HealthReport {
            status: "ok".into(),
            pid: 4242,
            environment_id: "env-1".into(),
            startup_ready: true,
            projection_ready: true,
            proof: proof(token, challenge, 4242, "env-1"),
        }
    }

    #[test]
    fn proof_verifies_only_for_the_recorded_token_challenge_and_process() {
        let challenge = "0123456789abcdef0123456789abcdef";
        let report = report("token-a", challenge);
        assert!(verify("token-a", challenge, &report));
        // Another data directory's token, a replayed challenge, and a proof
        // re-labelled with another pid all fail.
        assert!(!verify("token-b", challenge, &report));
        assert!(!verify("token-a", "fedcba9876543210fedcba9876543210", &report));
        let mut relabelled = report.clone();
        relabelled.pid = 99;
        assert!(!verify("token-a", challenge, &relabelled));
        assert!(!report.proof.contains("token-a"));
    }

    #[test]
    fn challenge_shape_is_bounded_hex() {
        assert!(valid_challenge(&"ab".repeat(16)));
        assert!(valid_challenge(&"AB".repeat(64)));
        assert!(!valid_challenge("abcd"));
        assert!(!valid_challenge(&"ab".repeat(65)));
        assert!(!valid_challenge(&"zz".repeat(16)));
        assert!(!valid_challenge(&format!("{}a", "ab".repeat(16))));
    }

    #[test]
    fn probe_url_must_be_http_without_credentials() {
        assert_eq!(validate_probe_url("http://127.0.0.1:4173/").unwrap(), "http://127.0.0.1:4173");
        assert_eq!(validate_probe_url("https://host.example/koko").unwrap(), "https://host.example/koko");
        for bad in [
            "ws://127.0.0.1:4173/ws",
            "http://user:secret@127.0.0.1:4173",
            "http://user@127.0.0.1:4173",
            "http://127.0.0.1:4173/?token=x",
            "http://127.0.0.1:4173/#frag",
            "not a url",
        ] {
            assert!(validate_probe_url(bad).is_err(), "{bad}");
        }
    }
}
