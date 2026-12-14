//! `koko status`: a readiness gate for scripts and supervisors (issue #291).
//!
//! Discovers the runtime origin persisted for a data directory
//! (`daemon.listen` / `daemon.port`, with `daemon.pid` naming the recorded
//! process), or probes an explicit http(s) `--url`. Either way the answering
//! process must prove it holds that directory's `daemon.token` (a challenge
//! HMAC, see `koko_client::readiness`) before its health report is trusted.
//! The command never starts or stops anything, and never prints the token or
//! the proof.
//!
//! Exit codes: 0 ready, 2 discovery failed (no recorded daemon, bad probe
//! URL, no token), 3 unreachable, 4 identity mismatch (wrong process or wrong
//! data directory), 5 reachable and verified but not ready.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use koko_client::Endpoint;
use koko_client::readiness::{self, HealthReport};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Discovery,
    Unreachable,
    Identity,
    NotReady,
}

impl Class {
    fn name(self) -> &'static str {
        match self {
            Class::Discovery => "discovery",
            Class::Unreachable => "unreachable",
            Class::Identity => "identity",
            Class::NotReady => "not_ready",
        }
    }
    fn code(self) -> i32 {
        match self {
            Class::Discovery => 2,
            Class::Unreachable => 3,
            Class::Identity => 4,
            Class::NotReady => 5,
        }
    }
}

#[derive(Debug, Serialize)]
struct Failure {
    class: &'static str,
    code: i32,
    message: String,
}

/// The stable `--json` shape: every field is always present, `null` when the
/// probe never got far enough to learn it.
#[derive(Debug, Serialize)]
struct Outcome {
    ready: bool,
    origin: Option<String>,
    data_dir: Option<String>,
    pid: Option<u32>,
    recorded_pid: Option<u32>,
    environment_id: Option<String>,
    startup_ready: Option<bool>,
    projection_ready: Option<bool>,
    identity_verified: bool,
    error: Option<Failure>,
}

impl Outcome {
    fn failed(class: Class, message: String) -> Self {
        Self {
            ready: false,
            origin: None,
            data_dir: None,
            pid: None,
            recorded_pid: None,
            environment_id: None,
            startup_ready: None,
            projection_ready: None,
            identity_verified: false,
            error: Some(Failure { class: class.name(), code: class.code(), message }),
        }
    }
    fn exit_code(&self) -> i32 {
        self.error.as_ref().map_or(0, |failure| failure.code)
    }
}

struct Target {
    origin: String,
    recorded_pid: Option<u32>,
    token: String,
    data_dir: Option<PathBuf>,
}

fn read_recorded_pid(dir: &Path) -> Result<Option<u32>, String> {
    match std::fs::read_to_string(dir.join("daemon.pid")) {
        Ok(text) => {
            text.trim().parse::<u32>().map(Some).map_err(|_| format!("{} does not name a process id", dir.join("daemon.pid").display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("could not read {}: {error}", dir.join("daemon.pid").display())),
    }
}

/// The origin a data directory recorded for its daemon. Unlike the general
/// client there is no default-port fallback: guessing a port is exactly the
/// wrong-process answer this command exists to refuse.
fn discover_origin(dir: &Path) -> Result<String, String> {
    let port_text = std::fs::read_to_string(dir.join("daemon.port"))
        .map_err(|_| format!("no daemon recorded for {} (daemon.port is missing); is kokod running?", dir.display()))?;
    let port: u16 = port_text
        .trim()
        .parse()
        .ok()
        .filter(|port| *port != 0)
        .ok_or_else(|| format!("{} does not name a port", dir.join("daemon.port").display()))?;
    let bound = match std::fs::read_to_string(dir.join("daemon.listen")) {
        Ok(text) => {
            let addr: SocketAddr =
                text.trim().parse().map_err(|_| format!("{} does not name a listen address", dir.join("daemon.listen").display()))?;
            if addr.port() != port {
                return Err(format!("recorded endpoint files disagree: daemon.port says {port}, daemon.listen says {addr}"));
            }
            Some(addr)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("could not read {}: {error}", dir.join("daemon.listen").display())),
    };
    let mut addr = bound.unwrap_or_else(|| SocketAddr::from(([127, 0, 0, 1], port)));
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() { std::net::Ipv4Addr::LOCALHOST.into() } else { std::net::Ipv6Addr::LOCALHOST.into() });
    }
    Ok(format!("http://{addr}"))
}

fn resolve_target(url: Option<String>, token: Option<String>, data_dir: Option<PathBuf>) -> Result<Target, Box<Outcome>> {
    let explicit_dir = data_dir.is_some();
    let root = Endpoint::data_dir(data_dir);
    let (origin, recorded_pid) = match url {
        Some(raw) => {
            let origin =
                readiness::validate_probe_url(&raw).map_err(|error| Box::new(Outcome::failed(Class::Discovery, error.to_string())))?;
            // A pid is only meaningful for the directory the caller named.
            let recorded_pid = match (explicit_dir, &root) {
                (true, Some(dir)) => read_recorded_pid(dir).map_err(|m| Box::new(Outcome::failed(Class::Discovery, m)))?,
                _ => None,
            };
            (origin, recorded_pid)
        }
        None => {
            let dir =
                root.clone().ok_or_else(|| Outcome::failed(Class::Discovery, "no home directory to discover a daemon from".into()))?;
            let origin = discover_origin(&dir).map_err(|m| Box::new(Outcome::failed(Class::Discovery, m)))?;
            let recorded_pid = read_recorded_pid(&dir).map_err(|m| Box::new(Outcome::failed(Class::Discovery, m)))?;
            (origin, recorded_pid)
        }
    };
    let token = match token.or_else(|| std::env::var("KOKO_TOKEN").ok()).filter(|t| !t.trim().is_empty()) {
        Some(token) => token.trim().to_string(),
        None => {
            let dir =
                root.clone().ok_or_else(|| Box::new(Outcome::failed(Class::Discovery, "no home directory to read a token from".into())))?;
            let path = dir.join("daemon.token");
            std::fs::read_to_string(&path)
                .map(|text| text.trim().to_string())
                .ok()
                .filter(|t| !t.is_empty())
                .ok_or_else(|| Outcome::failed(Class::Discovery, format!("no token at {}; identity cannot be verified", path.display())))?
        }
    };
    Ok(Target { origin, recorded_pid, token, data_dir: root })
}

/// Judge one health report. Identity first: an unverified report's readiness
/// claims are not facts about the recorded daemon.
fn evaluate(outcome: &mut Outcome, target: &Target, challenge: &str, report: &HealthReport) {
    outcome.pid = Some(report.pid);
    outcome.environment_id = Some(report.environment_id.clone());
    outcome.startup_ready = Some(report.startup_ready);
    outcome.projection_ready = Some(report.projection_ready);
    let fail = |outcome: &mut Outcome, class: Class, message: String| {
        outcome.error = Some(Failure { class: class.name(), code: class.code(), message });
    };
    if report.status != "ok" || !readiness::verify(&target.token, challenge, report) {
        return fail(
            outcome,
            Class::Identity,
            "the answering process did not prove it is the daemon recorded for this data directory (wrong process or wrong directory)"
                .into(),
        );
    }
    outcome.identity_verified = true;
    if let Some(recorded) = target.recorded_pid
        && recorded != report.pid
    {
        return fail(
            outcome,
            Class::Identity,
            format!("process {} answered, but daemon.pid records {recorded}; the recorded daemon is not the one serving", report.pid),
        );
    }
    if !report.startup_ready || !report.projection_ready {
        let waiting = match (report.startup_ready, report.projection_ready) {
            (false, false) => "startup and projection are not ready",
            (false, true) => "startup is not ready",
            _ => "projection is not ready",
        };
        return fail(outcome, Class::NotReady, format!("daemon verified but {waiting}"));
    }
    outcome.ready = true;
}

async fn probe(target: &Target) -> Outcome {
    let mut outcome = Outcome::failed(Class::Unreachable, String::new());
    outcome.error = None;
    outcome.origin = Some(target.origin.clone());
    outcome.data_dir = target.data_dir.as_ref().map(|dir| dir.display().to_string());
    outcome.recorded_pid = target.recorded_pid;
    let challenge = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let client =
        match reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(5)).build() {
            Ok(client) => client,
            Err(error) => {
                outcome.error =
                    Some(Failure { class: Class::Unreachable.name(), code: Class::Unreachable.code(), message: error.to_string() });
                return outcome;
            }
        };
    let url = format!("{}/health?challenge={challenge}", target.origin);
    let response = match client.get(&url).send().await {
        Ok(response) => response,
        Err(error) => {
            outcome.error = Some(Failure {
                class: Class::Unreachable.name(),
                code: Class::Unreachable.code(),
                message: format!("{} did not answer: {}", target.origin, error.without_url()),
            });
            return outcome;
        }
    };
    if !response.status().is_success() {
        outcome.error = Some(Failure {
            class: Class::Unreachable.name(),
            code: Class::Unreachable.code(),
            message: format!("{} answered HTTP {} for /health", target.origin, response.status().as_u16()),
        });
        return outcome;
    }
    let body = response.text().await.unwrap_or_default();
    match serde_json::from_str::<HealthReport>(&body) {
        Ok(report) => evaluate(&mut outcome, target, &challenge, &report),
        Err(_) => {
            outcome.error = Some(Failure {
                class: Class::Identity.name(),
                code: Class::Identity.code(),
                message: "the answering process is not a koko daemon (its /health reply carries no identity proof)".into(),
            });
        }
    }
    outcome
}

fn render(outcome: &Outcome, json: bool) {
    if json {
        println!("{}", serde_json::to_string_pretty(outcome).unwrap_or_else(|_| "{}".into()));
        return;
    }
    if outcome.ready {
        println!(
            "ready: {} (pid {}, environment {})",
            outcome.origin.as_deref().unwrap_or("?"),
            outcome.pid.unwrap_or(0),
            outcome.environment_id.as_deref().unwrap_or("?")
        );
        println!("identity verified; startup and projection ready");
    } else if let Some(failure) = &outcome.error {
        eprintln!("not ready ({}): {}", failure.class, failure.message);
    }
}

/// Run the command and return its exit code.
pub async fn run(url: Option<String>, token: Option<String>, data_dir: Option<PathBuf>, json: bool) -> i32 {
    let outcome = match resolve_target(url, token, data_dir) {
        Ok(target) => probe(&target).await,
        Err(outcome) => *outcome,
    };
    render(&outcome, json);
    outcome.exit_code()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-status-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Serve one canned HTTP response and return its origin.
    async fn serve_once(body: String) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut request = [0u8; 2048];
                let _ = stream.read(&mut request).await;
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    fn target(origin: String, recorded_pid: Option<u32>) -> Target {
        Target { origin, recorded_pid, token: "recorded-token".into(), data_dir: None }
    }

    fn report_body(token: &str, pid: u32, startup: bool, projection: bool) -> String {
        // The challenge is random per probe, so canned bodies cannot carry a
        // valid proof; identity-positive paths are covered through evaluate.
        let _ = token;
        serde_json::to_string(&HealthReport {
            status: "ok".into(),
            pid,
            environment_id: "env-1".into(),
            startup_ready: startup,
            projection_ready: projection,
            proof: "00".repeat(32),
        })
        .unwrap()
    }

    #[test]
    fn discovery_reads_the_recorded_origin_and_refuses_to_guess() {
        let dir = temp_dir("discover");
        assert!(discover_origin(&dir).is_err(), "no port file, no guessing");
        std::fs::write(dir.join("daemon.port"), "4555\n").unwrap();
        assert_eq!(discover_origin(&dir).unwrap(), "http://127.0.0.1:4555");
        std::fs::write(dir.join("daemon.listen"), "0.0.0.0:4555").unwrap();
        assert_eq!(discover_origin(&dir).unwrap(), "http://127.0.0.1:4555");
        std::fs::write(dir.join("daemon.listen"), "127.0.0.1:9999").unwrap();
        assert!(discover_origin(&dir).unwrap_err().contains("disagree"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn evaluate_separates_identity_from_readiness() {
        let challenge = "ab".repeat(32);
        let target = target("http://127.0.0.1:1".into(), Some(4242));
        let report = |token: &str, pid: u32, startup: bool, projection: bool| HealthReport {
            status: "ok".into(),
            pid,
            environment_id: "env-1".into(),
            startup_ready: startup,
            projection_ready: projection,
            proof: readiness::proof(token, &challenge, pid, "env-1"),
        };
        let judge = |report: &HealthReport| {
            let mut outcome = Outcome::failed(Class::Unreachable, String::new());
            outcome.error = None;
            evaluate(&mut outcome, &target, &challenge, report);
            outcome
        };
        assert!(judge(&report("recorded-token", 4242, true, true)).ready);
        // Wrong directory: its daemon proves a different token.
        let wrong_dir = judge(&report("other-token", 4242, true, true));
        assert_eq!(wrong_dir.exit_code(), 4);
        assert!(!wrong_dir.identity_verified);
        // Right directory, but not the recorded process.
        let wrong_pid = judge(&report("recorded-token", 777, true, true));
        assert_eq!(wrong_pid.exit_code(), 4);
        assert!(wrong_pid.identity_verified);
        // Verified but still starting.
        let starting = judge(&report("recorded-token", 4242, false, false));
        assert_eq!(starting.exit_code(), 5);
        assert!(starting.error.unwrap().message.contains("startup and projection"));
    }

    #[tokio::test]
    async fn probe_classes_unreachable_wrong_process_and_bad_proof_distinctly() {
        // Nothing listening.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        assert_eq!(probe(&target(closed, None)).await.exit_code(), 3);
        // Something else answering /health.
        let origin = serve_once("ok".into()).await;
        let wrong_process = probe(&target(origin, None)).await;
        assert_eq!(wrong_process.exit_code(), 4);
        // A daemon-shaped reply whose proof is for another token.
        let origin = serve_once(report_body("other-token", 4242, true, true)).await;
        let bad_proof = probe(&target(origin, Some(4242))).await;
        assert_eq!(bad_proof.exit_code(), 4);
        assert!(!bad_proof.identity_verified);
    }

    #[test]
    fn explicit_url_must_be_http_without_credentials() {
        for bad in ["ws://127.0.0.1:4173/ws", "http://user:secret@127.0.0.1:4173"] {
            let outcome = resolve_target(Some(bad.into()), Some("t".into()), None).err().unwrap();
            assert_eq!(outcome.exit_code(), 2, "{bad}");
        }
    }
}
