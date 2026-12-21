//! Installing a registry agent into `<data>/tools/acp/<id>/<version>/`, stricter than T3 Code:
//!
//! - **npm:** the exact version into its own folder with `--ignore-scripts` (no install script of the
//!   package or any dependency runs), then `npm audit signatures` must pass. The agent runs from that
//!   folder with `node`, never as `npx` at each start, so nothing resolves anew later.
//! - **Binaries:** only when the registry lists a SHA-256, checked before the archive is opened. The
//!   listing is refused for absolute or `..` paths, and the command must resolve inside the folder.
//! - **uv:** `uv tool install` at the exact version into a Koko-owned tool folder.
//!
//! Each install goes to a staging folder and is renamed into place once checked, one at a time per
//! version folder, so a running agent never sees a half-installed one. Nothing updates by itself.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use koko_protocol::process::NoWindow;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::process::Command;

use super::registry::{self, Entry};

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const PACKAGE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// What runs the installed agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

pub fn tools_root(data_dir: &Path) -> PathBuf {
    data_dir.join("tools").join("acp")
}

/// `<tools>/<id>/<version>`, after checking both are safe folder names.
pub fn version_dir(data_dir: &Path, id: &str, version: &str) -> Result<PathBuf> {
    ensure!(registry::valid_id(id) && !version.contains(['/', '\\']) && version != "." && version != "..", "unsafe agent folder");
    Ok(tools_root(data_dir).join(id).join(version))
}

/// One install per version folder at a time.
fn lock_for(dir: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<StdMutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner()).entry(dir.to_path_buf()).or_default().clone()
}

/// A staging folder removed when dropped.
struct Staging(PathBuf);
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn staging_in(parent: &Path) -> Result<Staging> {
    std::fs::create_dir_all(parent)?;
    let dir = parent.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&dir)?;
    Ok(Staging(dir))
}

/// Move a checked install into place, replacing an older copy of the same version.
fn promote(from: &Path, to: &Path) -> Result<()> {
    if to.exists() {
        std::fs::remove_dir_all(to).with_context(|| format!("replace {}", to.display()))?;
    }
    std::fs::rename(from, to).with_context(|| format!("move the agent into {}", to.display()))
}

async fn run(cmd: &mut Command, timeout: Duration, what: &str) -> Result<std::process::Output> {
    cmd.stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output()).await.with_context(|| format!("{what} timed out"))??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let text = if stderr.trim().is_empty() { stdout.trim().to_owned() } else { stderr.trim().to_owned() };
        let tail: String = text.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
        bail!("{what} failed: {tail}");
    }
    Ok(output)
}

// ---- npm ----

/// The arguments `npm install` gets: the pinned package, no install scripts, an exact lockfile.
pub fn npm_install_args() -> [&'static str; 5] {
    ["install", "--ignore-scripts", "--save-exact", "--no-fund", "--no-audit"]
}

/// Install an npm agent with `npm` (on `PATH`, or the one given for tests).
pub async fn install_npm(data_dir: &Path, entry: &Entry, npm: Option<&Path>) -> Result<Installed> {
    let package = entry.distribution.npx.as_ref().context("no npm package")?;
    let (name, version) = registry::npm_spec(&package.package).context("the npm package is not pinned to an exact version")?;
    let npm = match npm {
        Some(npm) => npm.to_path_buf(),
        None => which::which("npm")
            .map_err(|_| anyhow::anyhow!("npm isn't installed. Install Node.js (which includes npm), then try again."))?,
    };
    let root = version_dir(data_dir, &entry.id, &entry.version)?.join("npm");
    let lock = lock_for(&root);
    let _held = lock.lock().await;
    if installed_version(&root, name).as_deref() != Some(version) {
        let staging = staging_in(root.parent().expect("has a parent"))?;
        let manifest = serde_json::json!({
            "name": "koko-acp-agent",
            "private": true,
            "description": "Installed by Koko from the ACP registry. Do not edit.",
            "dependencies": { name: version },
        });
        std::fs::write(staging.0.join("package.json"), serde_json::to_vec_pretty(&manifest)?)?;
        let mut cmd = Command::new(&npm).no_window();
        koko_protocol::process::strip_spawn_env(&mut cmd);
        cmd.args(npm_install_args()).current_dir(&staging.0);
        run(&mut cmd, PACKAGE_TIMEOUT, "npm install").await?;
        ensure!(installed_version(&staging.0, name).as_deref() == Some(version), "npm installed a different version of {name}");
        let mut audit = Command::new(&npm).no_window();
        koko_protocol::process::strip_spawn_env(&mut audit);
        audit.args(["audit", "signatures"]).current_dir(&staging.0);
        run(&mut audit, PACKAGE_TIMEOUT, "npm audit signatures").await.context("the package's registry signatures didn't verify")?;
        promote(&staging.0, &root)?;
    }
    let script = bin_script(&root, name, &entry.id)?;
    let mut args = vec![script.to_string_lossy().into_owned()];
    args.extend(package.args.iter().cloned());
    Ok(Installed { program: "node".into(), args, env: package.env.clone() })
}

fn installed_version(root: &Path, name: &str) -> Option<String> {
    let manifest = std::fs::read(root.join("node_modules").join(name).join("package.json")).ok()?;
    serde_json::from_slice::<Value>(&manifest).ok()?.get("version")?.as_str().map(str::to_owned)
}

/// The package's command script, from its `bin`: the only one, or the one named after the agent or package.
fn bin_script(root: &Path, name: &str, id: &str) -> Result<PathBuf> {
    let package_dir = root.join("node_modules").join(name);
    let manifest: Value = serde_json::from_slice(&std::fs::read(package_dir.join("package.json"))?)?;
    let unscoped = name.rsplit('/').next().unwrap_or(name);
    let relative = match &manifest["bin"] {
        Value::String(path) => path.clone(),
        Value::Object(bins) => {
            let preferred = [id, unscoped, unscoped.trim_end_matches("-acp")];
            let pick =
                preferred.iter().find_map(|key| bins.get(*key)).or_else(|| (bins.len() == 1).then(|| bins.values().next()).flatten());
            pick.and_then(Value::as_str).context("the package has several commands and none is named after the agent")?.to_owned()
        }
        _ => bail!("the package has no command to run"),
    };
    let script = package_dir.join(relative);
    let canonical = script.canonicalize().context("the package's command is missing")?;
    ensure!(canonical.starts_with(package_dir.canonicalize()?), "the package's command is outside the package");
    Ok(canonical)
}

// ---- uv ----

pub fn has_uv() -> bool {
    which::which("uv").is_ok()
}

pub async fn install_uv(data_dir: &Path, entry: &Entry) -> Result<Installed> {
    let package = entry.distribution.uvx.as_ref().context("no PyPI package")?;
    let (name, version) = registry::pypi_spec(&package.package).context("the PyPI package is not pinned to an exact version")?;
    let uv = which::which("uv").map_err(|_| anyhow::anyhow!("uv isn't installed. Install uv (docs.astral.sh/uv), then try again."))?;
    let root = version_dir(data_dir, &entry.id, &entry.version)?.join("python");
    let lock = lock_for(&root);
    let _held = lock.lock().await;
    let bin_dir = root.join("bin");
    let mut cmd = Command::new(uv).no_window();
    koko_protocol::process::strip_spawn_env(&mut cmd);
    cmd.args(["tool", "install", "--force", &format!("{name}=={version}")])
        .env("UV_TOOL_DIR", root.join("tools"))
        .env("UV_TOOL_BIN_DIR", &bin_dir);
    run(&mut cmd, PACKAGE_TIMEOUT, "uv tool install").await?;
    let exe = if cfg!(windows) { ".exe" } else { "" };
    let candidates = [entry.id.as_str(), name, name.trim_end_matches("-acp")];
    let program = candidates
        .iter()
        .map(|candidate| bin_dir.join(format!("{candidate}{exe}")))
        .find(|path| path.is_file())
        .context("uv installed the package, but it has no command named after the agent")?;
    Ok(Installed { program: program.to_string_lossy().into_owned(), args: package.args.clone(), env: package.env.clone() })
}

// ---- binaries ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Archive {
    TarGz,
    TarBz2,
    Zip,
    /// The download is the program itself.
    Raw,
}

pub fn archive_kind(url: &str) -> Archive {
    let path = reqwest::Url::parse(url).map(|url| url.path().to_ascii_lowercase()).unwrap_or_default();
    if path.ends_with(".tar.gz") || path.ends_with(".tgz") {
        Archive::TarGz
    } else if path.ends_with(".tar.bz2") || path.ends_with(".tbz2") {
        Archive::TarBz2
    } else if path.ends_with(".zip") {
        Archive::Zip
    } else {
        Archive::Raw
    }
}

pub async fn install_binary(data_dir: &Path, entry: &Entry, platform: &str) -> Result<Installed> {
    let build = registry::binary_for(entry, platform).context("no build for this computer")?;
    let Some(expected) = build.sha256.as_deref() else {
        bail!("The registry lists no checksum for this download, so Koko won't install it.");
    };
    let segments = registry::command_segments(&build.cmd).context("unsafe command path")?;
    let root = version_dir(data_dir, &entry.id, &entry.version)?.join(platform);
    let lock = lock_for(&root);
    let _held = lock.lock().await;
    let staging = staging_in(root.parent().expect("has a parent"))?;
    let kind = archive_kind(&build.archive);
    let download = staging.0.join(match kind {
        Archive::TarGz => "agent.tar.gz",
        Archive::TarBz2 => "agent.tar.bz2",
        Archive::Zip => "agent.zip",
        Archive::Raw => "agent.bin",
    });
    download_to(&build.archive, &download).await?;
    install_download(&download, kind, expected, &segments, &staging.0, &root).await?;
    let program = segments.iter().fold(root.clone(), |path, part| path.join(part));
    Ok(Installed { program: program.to_string_lossy().into_owned(), args: build.args.clone(), env: build.env.clone() })
}

async fn download_to(url: &str, to: &Path) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let client = reqwest::Client::builder().timeout(DOWNLOAD_TIMEOUT).user_agent(format!("kokod/{}", env!("CARGO_PKG_VERSION"))).build()?;
    let mut response = client.get(url).send().await.with_context(|| format!("download {url}"))?.error_for_status()?;
    ensure!(response.content_length().is_none_or(|length| length <= MAX_DOWNLOAD_BYTES), "the download is unexpectedly large");
    let mut file = tokio::fs::File::create(to).await?;
    let mut written = 0u64;
    while let Some(chunk) = response.chunk().await? {
        written += chunk.len() as u64;
        ensure!(written <= MAX_DOWNLOAD_BYTES, "the download is unexpectedly large");
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    Ok(())
}

fn sha256_file(path: &Path) -> Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// A downloaded archive into `final_dir`: checksum first (nothing is opened before), then the listing,
/// then extraction and the command's own checks. Split from the download so tests can drive it.
pub async fn install_download(
    download: &Path,
    kind: Archive,
    sha256: &str,
    cmd: &[String],
    staging: &Path,
    final_dir: &Path,
) -> Result<()> {
    let actual = sha256_file(download)?;
    ensure!(
        actual.eq_ignore_ascii_case(sha256),
        "The download doesn't match the checksum the registry lists, so it was not installed (expected {sha256}, got {actual})."
    );
    let unpacked = staging.join("unpacked");
    std::fs::create_dir_all(&unpacked)?;
    if kind == Archive::Raw {
        let target = cmd.iter().fold(unpacked.clone(), |path, part| path.join(part));
        std::fs::create_dir_all(target.parent().expect("has a parent"))?;
        std::fs::rename(download, &target)?;
    } else {
        let (list, extract) = archive_commands(kind, download, &unpacked)?;
        let listing = String::from_utf8_lossy(&run_tool(list).await?.stdout).into_owned();
        check_listing(&listing)?;
        run_tool(extract).await?;
    }
    let program = cmd.iter().fold(unpacked.clone(), |path, part| path.join(part));
    let canonical = program.canonicalize().context("the archive doesn't contain the agent's command")?;
    ensure!(canonical.starts_with(unpacked.canonicalize()?), "the agent's command points outside its folder");
    ensure!(std::fs::metadata(&canonical)?.is_file(), "the agent's command is not a file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&canonical, std::fs::Permissions::from_mode(0o755))?;
    }
    if let Some(parent) = final_dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    promote(&unpacked, final_dir)
}

/// Refuse an archive listing with an absolute path, a drive or a `..` part.
pub fn check_listing(listing: &str) -> Result<()> {
    for line in listing.lines().map(str::trim).filter(|line| !line.is_empty()) {
        ensure!(!line.starts_with('/') && !line.starts_with('\\') && !line.contains(':'), "the archive has an absolute path: {line}");
        ensure!(!line.split(['/', '\\']).any(|part| part == ".."), "the archive has a '..' path: {line}");
    }
    Ok(())
}

struct Tool {
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
}

async fn run_tool(tool: Tool) -> Result<std::process::Output> {
    let mut cmd = Command::new(&tool.program).no_window();
    koko_protocol::process::strip_spawn_env(&mut cmd);
    cmd.args(&tool.args);
    run(&mut cmd, Duration::from_secs(300), &tool.program.display().to_string()).await
}

/// The system `tar`, by absolute path: a `tar` earlier on `PATH` is not trusted.
fn system_tar() -> PathBuf {
    if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("windir")).unwrap_or_else(|| r"C:\Windows".into());
        PathBuf::from(root).join("System32").join("tar.exe")
    } else {
        PathBuf::from("/usr/bin/tar")
    }
}

/// The commands that list and extract an archive, with the system's own tools by absolute path.
fn archive_commands(kind: Archive, archive: &Path, into: &Path) -> Result<(Tool, Tool)> {
    let tar = system_tar();
    let os = |s: &str| std::ffi::OsString::from(s);
    let (a, d) = (archive.as_os_str().to_owned(), into.as_os_str().to_owned());
    let tar_pair = |list: &str, extract: &str| {
        (
            Tool { program: tar.clone(), args: vec![os(list), a.clone()] },
            Tool { program: tar.clone(), args: vec![os(extract), a.clone(), os("-C"), d.clone()] },
        )
    };
    Ok(match kind {
        Archive::TarGz => tar_pair("-tzf", "-xzf"),
        Archive::TarBz2 => tar_pair("-tjf", "-xjf"),
        // macOS and Windows ship bsdtar as `tar`, which reads zip. GNU tar doesn't: use unzip or bsdtar.
        Archive::Zip if !cfg!(target_os = "linux") => tar_pair("-tf", "-xf"),
        Archive::Zip => {
            let unzip = PathBuf::from("/usr/bin/unzip");
            let bsdtar = PathBuf::from("/usr/bin/bsdtar");
            if unzip.is_file() {
                (
                    Tool { program: unzip.clone(), args: vec![os("-Z1"), a.clone()] },
                    Tool { program: unzip, args: vec![os("-q"), a.clone(), os("-d"), d.clone()] },
                )
            } else if bsdtar.is_file() {
                (
                    Tool { program: bsdtar.clone(), args: vec![os("-tf"), a.clone()] },
                    Tool { program: bsdtar, args: vec![os("-xf"), a.clone(), os("-C"), d.clone()] },
                )
            } else {
                bail!("This agent comes as a zip file. Install unzip, then try again.");
            }
        }
        Archive::Raw => unreachable!("a raw download is not an archive"),
    })
}

/// Remove an agent's installed version folder once no account runs it.
pub fn remove_version(data_dir: &Path, id: &str, version: &str) {
    let Ok(dir) = version_dir(data_dir, id, version) else { return };
    if let Err(error) = std::fs::remove_dir_all(&dir)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(target: "koko::acp", path = %dir.display(), %error, "could not remove an ACP agent's files");
    }
    if let Some(agent_dir) = dir.parent() {
        let _ = std::fs::remove_dir(agent_dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder removed when the test ends.
    struct Scratch(PathBuf);
    impl Scratch {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn scratch() -> Scratch {
        let dir = std::env::temp_dir().join(format!("koko-acp-install-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }

    #[tokio::test]
    async fn a_download_is_installed_only_when_its_checksum_matches() {
        let dir = scratch();
        let staging = dir.path().join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        let download = staging.join("agent.bin");
        std::fs::write(&download, b"#!/bin/sh\necho agent\n").unwrap();
        let cmd = vec!["bin".to_string(), "agent".to_string()];
        let final_dir = dir.path().join("final");

        let refused = install_download(&download, Archive::Raw, &"0".repeat(64), &cmd, &staging, &final_dir).await.unwrap_err();
        assert!(refused.to_string().contains("doesn't match the checksum"), "{refused}");
        assert!(!final_dir.exists(), "nothing is installed");

        let sha = sha256_file(&download).unwrap();
        install_download(&download, Archive::Raw, &sha.to_uppercase(), &cmd, &staging, &final_dir).await.unwrap();
        let program = final_dir.join("bin").join("agent");
        assert!(program.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&program).unwrap().permissions().mode() & 0o777, 0o755);
        }
    }

    #[test]
    fn archives_that_escape_their_folder_are_refused() {
        assert!(check_listing("bin/\nbin/goose\n").is_ok());
        assert!(check_listing("bin/../../etc/passwd").is_err());
        assert!(check_listing("/usr/bin/sh").is_err());
        assert!(check_listing("C:\\Windows\\x.exe").is_err());
        assert_eq!(archive_kind("https://x.dev/a/goose-x86_64.tar.bz2?x=1"), Archive::TarBz2);
        assert_eq!(archive_kind("https://x.dev/releases/download/v1/tool-linux-amd64"), Archive::Raw);
    }

    /// A fake `npm` that records each call and lays out what a real install leaves behind.
    #[cfg(unix)]
    #[tokio::test]
    async fn npm_installs_the_exact_version_without_scripts_and_checks_signatures() {
        let dir = scratch();
        let log = dir.path().join("npm.log");
        let npm = dir.path().join("npm");
        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{log}"
if [ "$1" = install ]; then
  grep -q '"echo-acp": "1.2.3"' package.json || exit 3
  mkdir -p node_modules/echo-acp/bin
  printf '{{"name":"echo-acp","version":"1.2.3","bin":{{"echo-acp":"bin/cli.js"}}}}' > node_modules/echo-acp/package.json
  echo 'console.log(1)' > node_modules/echo-acp/bin/cli.js
fi
"#,
            log = log.display()
        );
        koko_protocol::process::write_executable(&npm, script.as_bytes()).unwrap();
        let entry: Entry = serde_json::from_value(serde_json::json!({
            "id": "echo", "name": "Echo", "version": "1.2.3",
            "distribution": { "npx": { "package": "echo-acp@1.2.3", "args": ["--acp"] } }
        }))
        .unwrap();
        let data = dir.path().join("data");
        let installed = install_npm(&data, &entry, Some(&npm)).await.unwrap();
        let calls = std::fs::read_to_string(&log).unwrap();
        let calls: Vec<&str> = calls.lines().collect();
        assert_eq!(calls, ["install --ignore-scripts --save-exact --no-fund --no-audit", "audit signatures"]);
        assert_eq!(installed.program, "node", "run from its folder, never `npx` at each start");
        assert!(installed.args[0].ends_with("tools/acp/echo/1.2.3/npm/node_modules/echo-acp/bin/cli.js"), "{:?}", installed.args);
        assert_eq!(installed.args[1], "--acp");

        // A failed signature check installs nothing.
        let bad = dir.path().join("npm-bad");
        koko_protocol::process::write_executable(
            &bad,
            br#"#!/bin/sh
if [ "$1" = audit ]; then echo "1 package has an invalid registry signature" >&2; exit 1; fi
mkdir -p node_modules/echo-acp
printf '{"name":"echo-acp","version":"2.0.0","bin":"cli.js"}' > node_modules/echo-acp/package.json
"#,
        )
        .unwrap();
        let mut newer = entry.clone();
        newer.version = "2.0.0".into();
        newer.distribution.npx.as_mut().unwrap().package = "echo-acp@2.0.0".into();
        let refused = install_npm(&data, &newer, Some(&bad)).await.unwrap_err();
        assert!(format!("{refused:#}").contains("signatures didn't verify"), "{refused:#}");
        assert!(!data.join("tools/acp/echo/2.0.0/npm").exists());
    }
}
