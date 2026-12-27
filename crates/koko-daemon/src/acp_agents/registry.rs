//! The ACP registry: fetch, cache, validate, and what of it this machine can run.
//!
//! - One HTTPS GET of [`REGISTRY_URL`], at most 1 MiB in 30 seconds, kept in `<data>/cache/acp-registry.json`
//!   and reused for a day. Offline, the last copy serves (T3 Code, `AcpRegistrySupport.ts`).
//! - Each agent is checked on its own and a bad one is dropped: ids and versions in a safe alphabet, HTTPS
//!   links without credentials, npm and PyPI packages pinned to an exact version, SHA-256 in hex.
//! - Agents Koko drives natively are hidden, and only agents with a build for this machine are listed.
//! - A name a typo away from another agent's is flagged ([`looks_like`]).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use koko_protocol::methods::{AcpInstallKind, AcpRegistryAgent};
use serde::{Deserialize, Serialize};

pub const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_BYTES: usize = 1 << 20;
const MAX_AGENTS: usize = 512;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a fetched registry is used before it is fetched again.
pub const FRESH_FOR: chrono::Duration = chrono::Duration::hours(24);

/// Registry ids of agents Koko drives with its own driver: Claude Code, Codex, Cursor, Grok Build,
/// Antigravity, OpenCode and pi (T3 Code hides the same).
pub const NATIVE: &[&str] =
    &["claude-acp", "codex-acp", "cursor", "grok-build", "antigravity-acp", "opencode", "opencode-v2", "pi-acp", "muse-code"];

/// Well-known agent names a look-alike would imitate, besides the registry's own ids.
const FAMOUS: &[&str] = &["claude", "codex", "gemini", "cursor", "copilot", "opencode", "goose", "cline", "qwen", "kimi", "amp", "junie"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Registry {
    #[serde(default)]
    pub version: Option<String>,
    pub agents: Vec<Entry>,
}

/// One agent as the registry lists it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub website: Option<String>,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    pub distribution: Distribution,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Distribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npx: Option<Package>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uvx: Option<Package>,
    /// By platform (`linux-x86_64`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<BTreeMap<String, Binary>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Package {
    /// `name@1.2.3`, `@scope/name@1.2.3`, or for PyPI also `name==1.2.3`.
    pub package: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Binary {
    pub archive: String,
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub sha256: Option<String>,
}

/// The registry as cached on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cached {
    pub fetched_at: DateTime<Utc>,
    pub registry: Registry,
}

pub fn cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join("acp-registry.json")
}

pub fn read_cache(data_dir: &Path) -> Option<Cached> {
    std::fs::read(cache_path(data_dir)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

fn write_cache(data_dir: &Path, cached: &Cached) -> Result<()> {
    let path = cache_path(data_dir);
    std::fs::create_dir_all(path.parent().expect("has a parent"))?;
    let tmp = path.with_extension(format!("json.{}-{}.tmp", std::process::id(), uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, serde_json::to_vec(cached)?)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

/// The registry from the network, or from `KOKO_ACP_REGISTRY_FILE` for a scratch daemon and tests.
async fn fetch() -> Result<Registry> {
    if let Some(file) = std::env::var_os("KOKO_ACP_REGISTRY_FILE") {
        return parse(&std::fs::read(&file).with_context(|| format!("read {}", PathBuf::from(&file).display()))?);
    }
    let client = reqwest::Client::builder()
        .user_agent(format!("kokod/{}", env!("CARGO_PKG_VERSION")))
        .timeout(FETCH_TIMEOUT)
        .connect_timeout(Duration::from_secs(10))
        .build()?;
    let mut response = client.get(REGISTRY_URL).send().await.context("fetch the ACP registry")?.error_for_status()?;
    ensure!(response.content_length().is_none_or(|length| length as usize <= MAX_BYTES), "the ACP registry is unexpectedly large");
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        body.extend_from_slice(&chunk);
        ensure!(body.len() <= MAX_BYTES, "the ACP registry is unexpectedly large");
    }
    parse(&body)
}

/// The registry, fetched again when the cached copy is older than a day (or `force`). Offline, the
/// cached copy and the error.
pub async fn load(data_dir: &Path, force: bool) -> (Option<Cached>, Option<anyhow::Error>) {
    let cached = read_cache(data_dir);
    if !force && let Some(cached) = cached.as_ref().filter(|cached| Utc::now() - cached.fetched_at < FRESH_FOR) {
        return (Some(cached.clone()), None);
    }
    match fetch().await {
        Ok(registry) => {
            let fresh = Cached { fetched_at: Utc::now(), registry };
            if let Err(error) = write_cache(data_dir, &fresh) {
                tracing::warn!(target: "koko::acp", %error, "could not cache the ACP registry");
            }
            (Some(fresh), None)
        }
        Err(error) => (cached, Some(error)),
    }
}

/// The registry's JSON, each agent checked on its own: a bad one is dropped, not the whole list.
pub fn parse(bytes: &[u8]) -> Result<Registry> {
    let text = std::str::from_utf8(bytes).context("the ACP registry is not UTF-8")?;
    let raw: serde_json::Value = serde_json::from_str(text).context("the ACP registry is not JSON")?;
    let Some(agents) = raw.get("agents").and_then(serde_json::Value::as_array) else { bail!("the ACP registry lists no agents") };
    let agents: Vec<Entry> = agents
        .iter()
        .take(MAX_AGENTS)
        .filter_map(|agent| match serde_json::from_value::<Entry>(agent.clone()).map_err(anyhow::Error::from).and_then(valid) {
            Ok(entry) => Some(entry),
            Err(error) => {
                tracing::warn!(target: "koko::acp", agent = ?agent.get("id"), %error, "skipped an ACP registry entry");
                None
            }
        })
        .collect();
    Ok(Registry { version: raw.get("version").and_then(|v| v.as_str()).map(str::to_owned), agents })
}

fn valid(entry: Entry) -> Result<Entry> {
    ensure!(valid_id(&entry.id), "id {:?}", entry.id);
    ensure!(valid_version(&entry.version), "version {:?}", entry.version);
    ensure!(!entry.name.trim().is_empty() && entry.name.len() <= 120, "name");
    for url in [&entry.repository, &entry.website, &entry.icon].into_iter().flatten() {
        ensure!(https_url(url), "link {url:?}");
    }
    if let Some(npx) = &entry.distribution.npx {
        ensure!(npm_spec(&npx.package).is_some(), "npm package {:?} is not pinned", npx.package);
        ensure!(npx.args.len() <= 64, "too many arguments");
    }
    if let Some(uvx) = &entry.distribution.uvx {
        ensure!(pypi_spec(&uvx.package).is_some(), "PyPI package {:?} is not pinned", uvx.package);
        ensure!(uvx.args.len() <= 64, "too many arguments");
    }
    for (target, binary) in entry.distribution.binary.iter().flatten() {
        ensure!(https_url(&binary.archive), "{target} archive {:?}", binary.archive);
        ensure!(binary.args.len() <= 64, "too many arguments");
        ensure!(command_segments(&binary.cmd).is_some(), "{target} command {:?}", binary.cmd);
        if let Some(sha) = &binary.sha256 {
            ensure!(sha.len() == 64 && sha.chars().all(|c| c.is_ascii_hexdigit()), "{target} sha256");
        }
    }
    Ok(entry)
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version.starts_with(|c: char| c.is_ascii_alphanumeric())
        && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

fn https_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|url| url.scheme() == "https" && url.username().is_empty() && url.password().is_none())
}

/// An npm package pinned to an exact version: `(name, version)`. A range or tag is refused.
pub fn npm_spec(spec: &str) -> Option<(&str, &str)> {
    let at = spec.rfind('@').filter(|at| *at > 0)?;
    let (name, version) = (&spec[..at], &spec[at + 1..]);
    let exact = version.split(['-', '+']).next().is_some_and(|core| {
        let parts: Vec<&str> = core.split('.').collect();
        parts.len() == 3 && parts.iter().all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
    }) && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    let name_ok = name.split('/').count() <= 2
        && (name.starts_with('@') == name.contains('/'))
        && name.trim_start_matches('@').split('/').all(|part| {
            !part.is_empty() && part.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '.' | '_'))
        });
    (exact && name_ok).then_some((name, version))
}

/// A PyPI package pinned to an exact version (`name@1.2.3` or `name==1.2.3`): `(name, version)`.
pub fn pypi_spec(spec: &str) -> Option<(&str, &str)> {
    let (name, version) = spec.split_once("==").or_else(|| spec.split_once('@'))?;
    let ok = !name.is_empty()
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
        && valid_version(version)
        && version.starts_with(|c: char| c.is_ascii_digit());
    ok.then_some((name, version))
}

/// The parts of a binary's `cmd` inside its archive (`./bin/goose` → `bin`, `goose`). An absolute path,
/// a drive, `.` or `..` is refused.
pub fn command_segments(cmd: &str) -> Option<Vec<String>> {
    let cmd = cmd.trim().replace('\\', "/");
    let cmd = cmd.strip_prefix("./").unwrap_or(&cmd);
    if cmd.is_empty() || cmd.starts_with('/') || cmd.contains(':') {
        return None;
    }
    let parts: Vec<String> = cmd.split('/').map(str::to_owned).collect();
    parts.iter().all(|part| !part.is_empty() && part != "." && part != "..").then_some(parts)
}

/// This machine's registry platform: `darwin|linux|windows` and `aarch64|x86_64`.
pub fn platform() -> String {
    platform_for(std::env::consts::OS, std::env::consts::ARCH)
}

pub fn platform_for(os: &str, arch: &str) -> String {
    let os = match os {
        "macos" => "darwin",
        other => other,
    };
    let arch = match arch {
        "arm64" => "aarch64",
        "x64" | "amd64" => "x86_64",
        other => other,
    };
    format!("{os}-{arch}")
}

/// The build of `entry` for `platform`: Windows on Arm runs the x86_64 build when there is no Arm one.
pub fn binary_for<'a>(entry: &'a Entry, platform: &str) -> Option<&'a Binary> {
    let builds = entry.distribution.binary.as_ref()?;
    builds.get(platform).or_else(|| (platform == "windows-aarch64").then(|| builds.get("windows-x86_64")).flatten())
}

/// How Koko installs `entry` here, or why it can't. A binary goes first, then npm, then uv (T3 Code's
/// order). A download without a SHA-256 is never installed; the user can run their own copy instead.
pub fn install_plan(entry: &Entry, platform: &str, has_uv: bool) -> std::result::Result<AcpInstallKind, String> {
    let binary = binary_for(entry, platform);
    if binary.is_some_and(|binary| binary.sha256.is_some()) {
        return Ok(AcpInstallKind::Binary);
    }
    if entry.distribution.npx.is_some() {
        return Ok(AcpInstallKind::Npm);
    }
    if entry.distribution.uvx.is_some() {
        return if has_uv {
            Ok(AcpInstallKind::Uv)
        } else {
            Err("It installs with uv. Install uv (docs.astral.sh/uv), then try again.".into())
        };
    }
    if binary.is_some() {
        return Err("The registry lists no checksum for this download, so Koko won't install it. Install it yourself and choose its program instead.".into());
    }
    Err("It has no build for this computer.".into())
}

/// What the registry browser shows for `entry` on `platform`; `None` for an agent Koko drives natively
/// or one with nothing for this machine at all.
pub fn listing(entry: &Entry, all: &[Entry], platform: &str, has_uv: bool) -> Option<AcpRegistryAgent> {
    if NATIVE.contains(&entry.id.as_str()) {
        return None;
    }
    let binary = binary_for(entry, platform);
    let runs_here = binary.is_some() || entry.distribution.npx.is_some() || entry.distribution.uvx.is_some();
    if !runs_here {
        return None;
    }
    let plan = install_plan(entry, platform, has_uv);
    let package = match plan {
        Ok(AcpInstallKind::Npm) => entry.distribution.npx.as_ref().map(|p| p.package.clone()),
        Ok(AcpInstallKind::Uv) | Err(_) if entry.distribution.uvx.is_some() => entry.distribution.uvx.as_ref().map(|p| p.package.clone()),
        _ => None,
    };
    Some(AcpRegistryAgent {
        id: entry.id.clone(),
        name: entry.name.clone(),
        version: entry.version.clone(),
        description: entry.description.clone(),
        authors: entry.authors.clone(),
        repository: entry.repository.clone(),
        website: entry.website.clone(),
        license: entry.license.clone(),
        icon: entry.icon.clone(),
        install: plan.as_ref().ok().copied(),
        package,
        unavailable_reason: plan.err(),
        allows_override: binary.is_some(),
        looks_like: looks_like(entry, all),
    })
}

/// The id and name, lowercased with only letters and digits, and a trailing `acp`, `cli`, `agent` or `code` dropped.
fn normalized(text: &str) -> String {
    let mut text: String = text.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect();
    for suffix in ["acp", "cli", "agent", "code"] {
        if text.len() > suffix.len() + 2
            && let Some(stripped) = text.strip_suffix(suffix)
        {
            text = stripped.to_owned();
        }
    }
    text
}

/// Edit distance with adjacent swaps (`gemnii` is one edit from `gemini`).
fn distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1).min(d[i][j - 1] + 1).min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

/// The agent `entry` is a typo away from, when it isn't that agent: a well-known name, or another
/// registry agent's. Names of five letters or more are compared, one edit apart (two from nine letters).
pub fn looks_like(entry: &Entry, all: &[Entry]) -> Option<String> {
    let mine = [normalized(&entry.id), normalized(&entry.name)];
    let others = FAMOUS
        .iter()
        .map(|name| (name.to_string(), normalized(name)))
        .chain(all.iter().filter(|other| other.id != entry.id).map(|other| (other.name.clone(), normalized(&other.id))));
    for (label, theirs) in others {
        if theirs.len() < 5 {
            continue;
        }
        let limit = if theirs.len() >= 9 { 2 } else { 1 };
        if mine.iter().any(|mine| *mine != theirs && mine.len() >= 5 && distance(mine, &theirs) <= limit) {
            return Some(label);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, name: &str) -> Entry {
        Entry {
            id: id.into(),
            name: name.into(),
            version: "1.0.0".into(),
            description: None,
            repository: None,
            website: None,
            authors: vec![],
            license: None,
            icon: None,
            distribution: Distribution {
                npx: Some(Package { package: format!("{id}@1.0.0"), args: vec![], env: BTreeMap::new() }),
                ..Default::default()
            },
        }
    }

    #[test]
    fn look_alike_names_are_flagged_and_real_ones_are_not() {
        let all = [entry("gemini", "Gemini CLI"), entry("goose", "goose"), entry("qwen-code", "Qwen Code"), entry("kimi-code", "Kimi")];
        assert_eq!(looks_like(&entry("gemnii", "Gemnii"), &all).as_deref(), Some("gemini"));
        assert_eq!(looks_like(&entry("geminii-acp", "Geminii"), &all).as_deref(), Some("gemini"));
        assert_eq!(looks_like(&entry("c1aude", "C1aude Agent"), &all).as_deref(), Some("claude"));
        assert_eq!(looks_like(&entry("copiIot", "copiIot"), &all).as_deref(), Some("copilot"));
        // The agents themselves, and different names, are not.
        for real in &all {
            assert_eq!(looks_like(real, &all), None, "{}", real.id);
        }
        assert_eq!(looks_like(&entry("auggie", "Auggie CLI"), &all), None);
        assert_eq!(looks_like(&entry("cortex-code", "Cortex Code"), &all), None);
    }

    #[test]
    fn a_download_without_a_checksum_is_never_installed() {
        let mut agent = entry("tool", "Tool");
        agent.distribution.npx = None;
        let build = |sha256: Option<&str>| Binary {
            archive: "https://example.com/tool.tar.gz".into(),
            cmd: "./tool".into(),
            args: vec![],
            env: BTreeMap::new(),
            sha256: sha256.map(str::to_owned),
        };
        agent.distribution.binary = Some(BTreeMap::from([("linux-x86_64".into(), build(None))]));
        let refused = install_plan(&agent, "linux-x86_64", true).unwrap_err();
        assert!(refused.contains("no checksum"), "{refused}");
        let listed = listing(&agent, &[], "linux-x86_64", true).unwrap();
        assert!(listed.install.is_none() && listed.allows_override, "listed, to run from the user's own copy");

        agent.distribution.binary = Some(BTreeMap::from([("linux-x86_64".into(), build(Some(&"a".repeat(64))))]));
        assert_eq!(install_plan(&agent, "linux-x86_64", true), Ok(AcpInstallKind::Binary));
        // Nothing for this machine: not listed.
        assert!(listing(&agent, &[], "darwin-aarch64", true).is_none());
    }

    #[test]
    fn entries_are_checked_one_by_one_and_native_agents_are_hidden() {
        let registry = parse(
            br#"{"version":"1","agents":[
                {"id":"ok","name":"Ok","version":"1.0.0","distribution":{"npx":{"package":"ok-agent@1.2.3"}}},
                {"id":"range","name":"Range","version":"1.0.0","distribution":{"npx":{"package":"r@^1.2.3"}}},
                {"id":"latest","name":"Latest","version":"1.0.0","distribution":{"npx":{"package":"r@latest"}}},
                {"id":"Bad Id","name":"x","version":"1.0.0","distribution":{"npx":{"package":"x@1.0.0"}}},
                {"id":"http","name":"x","version":"1.0.0","repository":"http://x.dev","distribution":{"npx":{"package":"x@1.0.0"}}},
                {"id":"escape","name":"x","version":"1.0.0","distribution":{"binary":{"linux-x86_64":{"archive":"https://x.dev/a.zip","cmd":"../../bin/sh"}}}},
                {"id":"claude-acp","name":"Claude","version":"1.0.0","distribution":{"npx":{"package":"@agentclientprotocol/claude-agent-acp@0.3.1"}}}
            ]}"#,
        )
        .unwrap();
        let ids: Vec<_> = registry.agents.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["ok", "claude-acp"]);
        assert!(listing(&registry.agents[1], &registry.agents, "linux-x86_64", true).is_none(), "driven natively");
        assert_eq!(npm_spec("@scope/name@1.2.3-beta.1"), Some(("@scope/name", "1.2.3-beta.1")));
        assert_eq!(pypi_spec("fast-agent-mcp==0.4.2"), Some(("fast-agent-mcp", "0.4.2")));
        assert_eq!(command_segments("./bin/goose"), Some(vec!["bin".into(), "goose".into()]));
        assert_eq!(command_segments("C:\\x.exe"), None);
        assert_eq!(platform_for("macos", "aarch64"), "darwin-aarch64");
    }
}
