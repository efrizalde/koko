//! Locate provider executables. Never installs anything.

use koko_protocol::process::{NoWindow, strip_spawn_env};
use std::path::{Path, PathBuf};

use koko_protocol::ProviderKind;

use crate::{DriverError, Result};

/// A second look for a program PATH missed, registered by the daemon: on Windows it re-reads the
/// registry Path and the usual tool folders and widens the process PATH, so an agent installed
/// after the daemon started is found without a restart. It says whether a retry is worth it.
type PathRefresher = fn(&str) -> bool;
static PATH_REFRESHER: std::sync::OnceLock<PathRefresher> = std::sync::OnceLock::new();

pub fn set_path_refresher(refresher: PathRefresher) {
    let _ = PATH_REFRESHER.set(refresher);
}

pub fn resolve(kind: ProviderKind, override_path: Option<&PathBuf>) -> Result<PathBuf> {
    resolve_with_home(kind, override_path, user_home().as_deref())
}

fn resolve_with_home(kind: ProviderKind, override_path: Option<&PathBuf>, home: Option<&Path>) -> Result<PathBuf> {
    if let Some(p) = override_path {
        let expanded = expand_tilde(p, home);
        if expanded.is_file() {
            return Ok(expanded);
        }
        return Err(DriverError::BinaryNotFound(expanded.display().to_string()));
    }
    let program = kind.default_binary();
    let found = which::which(program).ok().or_else(|| installed_location(kind));
    // A configured override never reaches here: it errors above rather than falling back to PATH.
    let found =
        found.or_else(|| PATH_REFRESHER.get().is_some_and(|refresh| refresh(program)).then(|| which::which(program).ok()).flatten());
    found.ok_or_else(|| DriverError::BinaryNotFound(program.to_string()))
}

fn user_home() -> Option<PathBuf> {
    home_from_env(std::env::var_os("HOME"), std::env::var_os("USERPROFILE"))
}

fn home_from_env(home: Option<std::ffi::OsString>, userprofile: Option<std::ffi::OsString>) -> Option<PathBuf> {
    #[cfg(windows)]
    let ordered = [userprofile, home];
    #[cfg(not(windows))]
    let ordered = [home, userprofile];
    ordered.into_iter().flatten().find(|value| !value.is_empty()).map(PathBuf::from)
}

/// Expand a leading `~` or `~/…` (and `~\…` on Windows) against `home`.
/// Leaves `~other/…` untouched.
pub(crate) fn expand_tilde(path: &Path, home: Option<&Path>) -> PathBuf {
    let Some(home) = home else { return path.to_path_buf() };
    let Some(text) = path.to_str() else { return path.to_path_buf() };
    if text == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = text.strip_prefix("~/") {
        return home.join(rest);
    }
    #[cfg(windows)]
    if let Some(rest) = text.strip_prefix("~\\") {
        return home.join(rest);
    }
    path.to_path_buf()
}

/// Where a harness's own installer puts its binary when that folder is not on
/// the daemon's PATH (a desktop app starts with a short PATH).
fn installed_location(kind: ProviderKind) -> Option<PathBuf> {
    let home = user_home();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let candidates = match kind {
        ProviderKind::Antigravity => antigravity_candidates(home.as_deref(), local_app_data.as_deref()),
        ProviderKind::GrokBuild => grok_candidates(home.as_deref(), std::env::var("GROK_HOME").ok().as_deref()),
        ProviderKind::Muse => muse_candidates(home.as_deref(), local_app_data.as_deref()),
        _ => return None,
    };
    candidates.into_iter().find(|path| path.is_file())
}

/// Grok Build's own folder: `$GROK_HOME` (a leading `~` is the home folder, and a relative path is
/// taken from it), else `~/.grok`. Grok keeps its config, sessions, skills and installed versions there.
pub fn grok_home(home: Option<&Path>, configured: Option<&str>) -> Option<PathBuf> {
    match configured.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let path = match (value, value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")), home) {
                ("~", _, Some(home)) => home.to_path_buf(),
                (_, Some(rest), Some(home)) => home.join(rest),
                _ => PathBuf::from(value),
            };
            match home {
                Some(home) if path.is_relative() => Some(home.join(path)),
                _ => Some(path),
            }
        }
        None => home.map(|home| home.join(".grok")),
    }
}

/// `GROK_HOME` as `grok` should see it: a leading `~` expanded, since Grok does not expand it itself
/// (T3 Code, a5f1c51e38). `None` when it is unset or needs no change.
pub fn grok_home_override(home: Option<&Path>, configured: Option<&str>) -> Option<PathBuf> {
    configured.map(str::trim).filter(|value| value.starts_with('~')).and_then(|value| grok_home(home, Some(value)))
}

/// Where Grok Build's installer is expected to put `grok` (`$GROK_HOME/bin`, `~/.grok/bin`, or the shared
/// `~/.local/bin`). Only used when `grok` is not on PATH.
pub(crate) fn grok_candidates(home: Option<&Path>, grok_home_var: Option<&str>) -> Vec<PathBuf> {
    let Some(home) = home else { return Vec::new() };
    let name = if cfg!(windows) { "grok.exe" } else { "grok" };
    let mut candidates = Vec::new();
    if let Some(grok) = grok_home(Some(home), grok_home_var).filter(|grok| *grok != home.join(".grok")) {
        candidates.push(grok.join("bin").join(name));
    }
    candidates.extend([home.join(".grok").join("bin").join(name), home.join(".local").join("bin").join(name)]);
    candidates
}

/// Where Meta's installer puts `muse`: `~/.local/bin`, and `%LOCALAPPDATA%\Programs\muse` on Windows.
pub(crate) fn muse_candidates(home: Option<&Path>, local_app_data: Option<&Path>) -> Vec<PathBuf> {
    let unix = home.map(|home| home.join(".local").join("bin").join("muse"));
    let windows = local_app_data.map(|local| local.join("Programs").join("muse").join("muse.cmd"));
    unix.into_iter().chain(windows).collect()
}

pub(crate) fn antigravity_candidates(home: Option<&Path>, local_app_data: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = home {
        paths.push(home.join(".local").join("bin").join("agy"));
    }
    if let Some(local) = local_app_data {
        paths.push(local.join("agy").join("bin").join("agy.exe"));
    }
    paths
}

/// A command that runs a provider binary.
///
/// On Windows, npm, pnpm and Yarn install a CLI as a `.cmd` shim that runs
/// `node <script>`. Rust starts a `.cmd` through `cmd.exe` and refuses any
/// argument it cannot pass through it safely ("batch file arguments are
/// invalid"), which includes every multi-line instructions argument. So the
/// shim is skipped: the command runs the shim's own target directly.
pub fn command(bin: impl AsRef<Path>) -> tokio::process::Command {
    let bin = bin.as_ref();
    #[cfg(windows)]
    if let Some(target) = unwrap_cmd_shim(bin) {
        let mut command = tokio::process::Command::new(target.program).no_window();
        command.args(target.args);
        strip_spawn_env(&mut command);
        return command;
    }
    let mut command = tokio::process::Command::new(bin).no_window();
    // A provider child never inherits Koko's control-plane variables or injection hooks, in
    // any casing. Deliberate per-child variables are set after this and still apply.
    strip_spawn_env(&mut command);
    command
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ShimTarget {
    pub program: PathBuf,
    pub args: Vec<PathBuf>,
}

#[cfg(windows)]
fn unwrap_cmd_shim(bin: &Path) -> Option<ShimTarget> {
    let ext = bin.extension()?.to_str()?.to_ascii_lowercase();
    if ext != "cmd" && ext != "bat" {
        return None;
    }
    let text = std::fs::read_to_string(bin).ok()?;
    let dir = bin.parent()?;
    let local_node = dir.join("node.exe");
    let node = if local_node.is_file() { Some(local_node) } else { which::which("node").ok() };
    shim_target(&text, dir, node.as_deref())
}

/// The program a package-manager `.cmd` shim runs. `node` is the Node.js to
/// use when the target is a script; `None` when the shim is not recognised,
/// its target is missing, or it needs a Node.js that cannot be found.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn shim_target(text: &str, dir: &Path, node: Option<&Path>) -> Option<ShimTarget> {
    // npm/Yarn (`cmd-shim`): `... "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*`
    // or, for a native target, `"%dp0%\node_modules\pkg\bin\tool.exe"   %*`.
    // pnpm: `node  "%~dp0\..\pkg\cli.js" %*` (its last `%*` line).
    let line = text.lines().rev().map(str::trim).find(|line| line.contains("%*"))?;
    let (start, quoted) = quoted_segments(line)
        .into_iter()
        .rev()
        .find(|(_, q)| relative_to_shim(q).is_some() && !q.to_ascii_lowercase().ends_with("node.exe"))?;
    let mut target = dir.to_path_buf();
    for part in relative_to_shim(quoted)?.split(['\\', '/']).filter(|part| !part.is_empty()) {
        target.push(part);
    }
    let before = line[..start].to_ascii_lowercase();
    let runs_node = before.contains("_prog") || before.contains("node");
    if !target.is_file() {
        return None;
    }
    let shim = match runs_node {
        true => ShimTarget { program: node?.to_path_buf(), args: vec![target] },
        false => ShimTarget { program: target, args: Vec::new() },
    };
    Some(shim)
}

/// Rust refuses some arguments to a Windows `.cmd`/`.bat` (a newline, for
/// example) with "batch file arguments are invalid", which tells the user
/// nothing. `command` avoids that for package-manager shims; this explains the
/// error when a script could not be skipped.
pub(crate) fn explain_spawn_error(error: std::io::Error, program: &std::ffi::OsStr) -> std::io::Error {
    let path = Path::new(program);
    let is_script =
        path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if error.kind() != std::io::ErrorKind::InvalidInput || !is_script {
        return error;
    }
    std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        format!(
            "Koko can’t pass this conversation’s instructions to {}, a Windows command script. \
             Install the agent’s standalone version, or make sure Node.js is on PATH, then try again.",
            path.display()
        ),
    )
}

fn relative_to_shim(quoted: &str) -> Option<&str> {
    quoted.strip_prefix("%dp0%").or_else(|| quoted.strip_prefix("%~dp0"))
}

/// `"…"` segments of a line, with the byte offset of each opening quote.
fn quoted_segments(line: &str) -> Vec<(usize, &str)> {
    let mut segments = Vec::new();
    let mut open = None;
    for (index, ch) in line.char_indices() {
        if ch == '"' {
            match open.take() {
                Some(start) => segments.push((start, &line[start + 1..index])),
                None => open = Some(index),
            }
        }
    }
    segments
}

/// Run `<bin> --version` and return the first line, trimmed. Only a
/// successful exit counts: a wrapper or launcher that prints a version and
/// then fails is not a working install, so its output is not trusted.
pub async fn version_of(bin: &Path, args: &[&str]) -> Option<String> {
    // A version check must not start Grok Build's or agy's updater; other harnesses ignore the variables.
    let probe = || {
        let mut probe = command(bin).no_window();
        probe.args(args).env(crate::grok::DISABLE_AUTOUPDATER.0, crate::grok::DISABLE_AUTOUPDATER.1);
        probe.env(crate::antigravity::DISABLE_AUTO_UPDATE.0, crate::antigravity::DISABLE_AUTO_UPDATE.1);
        probe.env(crate::muse::DISABLE_AUTOUPDATER.0, crate::muse::DISABLE_AUTOUPDATER.1);
        probe
    };
    let run = async {
        // Linux refuses to run a file that a freshly forked child of another
        // thread still holds open for writing (ETXTBSY) until that child execs,
        // e.g. a harness just installed or updated. Retry briefly.
        for _ in 0..25 {
            match crate::process_tree::output(&mut probe()).await {
                Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await
                }
                result => return result,
            }
        }
        crate::process_tree::output(&mut probe()).await
    };
    let out = tokio::time::timeout(std::time::Duration::from_secs(10), run).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().next()?.trim();
    if line.is_empty() { None } else { Some(line.to_string()) }
}

/// Parse a leading `x.y.z` from a version line. Returns `(major, minor, patch)`.
pub fn parse_semver(line: &str) -> Option<(u64, u64, u64)> {
    let token = line.split(|c: char| !(c.is_ascii_digit() || c == '.')).find(|t| t.contains('.'))?;
    let mut it = token.split('.').map(|p| p.parse::<u64>().ok());
    Some((it.next()??, it.next()??, it.next().flatten().unwrap_or(0)))
}

pub fn at_least(found: &str, required: (u64, u64, u64)) -> bool {
    parse_semver(found).map(|v| v >= required).unwrap_or(false)
}

/// Why Auto must not run on this CLI version, or `None` when it may: at or
/// above `required`, or when the version cannot be read (a custom or wrapped
/// binary keeps today's behavior rather than locking the person out). The
/// refusal names both versions and says updating enables Auto, so a session
/// is never started under approval behavior the person did not pick.
pub(crate) fn auto_mode_refusal(kind: ProviderKind, version: Option<&str>, required: (u64, u64, u64)) -> Option<DriverError> {
    let found = parse_semver(version?)?;
    if found >= required {
        return None;
    }
    let name = crate::failure::label(kind);
    let detail = format!(
        "Auto needs {name} {}.{}.{} or newer; the installed version is {}.{}.{}. \
         Update {name} to enable Auto, or choose another permission mode.",
        required.0, required.1, required.2, found.0, found.1, found.2
    );
    Some(DriverError::problem(
        koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::UpdateNeeded, detail.clone())
            .with_subject(crate::failure::tool_name(kind))
            .with_copy(format!("Update {name} to use Auto"), detail)
            .with_action(
                koko_protocol::rpc::ProblemAction::new("update_agent", format!("Update {name}"))
                    .with_params(serde_json::json!({ "provider": crate::failure::tool_name(kind) })),
            ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NPM_NODE: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n";
    const NPM_NATIVE: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n";
    const PNPM: &str = "@SETLOCAL\r\n@IF NOT DEFINED NODE_PATH (\r\n  @SET \"NODE_PATH=C:\\pnpm\\global\\5\\node_modules\"\r\n)\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n)\r\n";

    fn file(dir: &Path, parts: &[&str]) -> PathBuf {
        let path = parts.iter().fold(dir.to_path_buf(), |path, part| path.join(part));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "").unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_version_check_never_starts_grok_s_updater() {
        let dir = tempfile::tempdir().unwrap();
        let grok = dir.path().join("grok");
        koko_protocol::process::write_executable(&grok, "#!/bin/sh\necho \"grok 1.0.92 updater=${GROK_DISABLE_AUTOUPDATER:-on}\"\n")
            .unwrap();
        let mut version = None;
        for _ in 0..50 {
            version = version_of(&grok, &["--version"]).await;
            if version.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(version.as_deref(), Some("grok 1.0.92 updater=1"));
    }

    #[tokio::test]
    async fn a_version_check_never_starts_agy_s_updater() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let agy = {
            let agy = dir.path().join("agy");
            koko_protocol::process::write_executable(&agy, "#!/bin/sh\necho \"agy 1.5.27 updater=${AGY_CLI_DISABLE_AUTO_UPDATE:-on}\"\n")
                .unwrap();
            agy
        };
        #[cfg(windows)]
        let agy = {
            let agy = dir.path().join("agy.cmd");
            std::fs::write(&agy, "@echo off\r\necho agy 1.5.27 updater=%AGY_CLI_DISABLE_AUTO_UPDATE%\r\n").unwrap();
            agy
        };
        let mut version = None;
        for _ in 0..50 {
            version = version_of(&agy, &["--version"]).await;
            if version.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(version.as_deref(), Some("agy 1.5.27 updater=true"));
    }

    #[tokio::test]
    async fn a_version_from_a_failed_launcher_is_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let (healthy, failing) = {
            let healthy = dir.path().join("healthy");
            koko_protocol::process::write_executable(&healthy, "#!/bin/sh\necho 'tool 1.2.3'\n").unwrap();
            let failing = dir.path().join("failing");
            koko_protocol::process::write_executable(&failing, "#!/bin/sh\necho 'tool 1.2.3'\nexit 1\n").unwrap();
            (healthy, failing)
        };
        #[cfg(windows)]
        let (healthy, failing) = {
            let healthy = dir.path().join("healthy.cmd");
            std::fs::write(&healthy, "@echo off\r\necho tool 1.2.3\r\n").unwrap();
            let failing = dir.path().join("failing.cmd");
            std::fs::write(&failing, "@echo off\r\necho tool 1.2.3\r\nexit /b 1\r\n").unwrap();
            (healthy, failing)
        };
        let mut version = None;
        for _ in 0..50 {
            version = version_of(&healthy, &["--version"]).await;
            if version.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(version.as_deref(), Some("tool 1.2.3"), "a healthy command is detected as before");
        assert_eq!(version_of(&failing, &["--version"]).await, None, "a nonzero exit is not discovered");
    }

    #[test]
    fn auto_refuses_only_a_readable_version_below_the_minimum() {
        let refusal = auto_mode_refusal(ProviderKind::ClaudeCode, Some("2.1.110 (Claude Code)"), (2, 1, 111)).unwrap();
        let text = refusal.to_string();
        assert!(text.contains("2.1.111") && text.contains("2.1.110") && text.contains("Update Claude Code to enable Auto"), "{text}");
        let refusal = auto_mode_refusal(ProviderKind::Codex, Some("codex-cli 0.123.9"), (0, 124, 0)).unwrap();
        let text = refusal.to_string();
        assert!(text.contains("0.124.0") && text.contains("0.123.9") && text.contains("Update Codex to enable Auto"), "{text}");
        for (kind, version, required) in [
            (ProviderKind::ClaudeCode, Some("2.1.111 (Claude Code)"), (2, 1, 111)),
            (ProviderKind::ClaudeCode, Some("2.2.0"), (2, 1, 111)),
            (ProviderKind::Codex, Some("codex-cli 0.124.0"), (0, 124, 0)),
            (ProviderKind::Codex, Some("codex-cli 1.0.0"), (0, 124, 0)),
            (ProviderKind::ClaudeCode, Some("custom build"), (2, 1, 111)),
            (ProviderKind::Codex, None, (0, 124, 0)),
        ] {
            assert!(auto_mode_refusal(kind, version, required).is_none(), "{kind:?} {version:?}");
        }
    }

    #[test]
    fn grok_is_looked_for_in_its_own_and_the_shared_bin_folder() {
        let home = Path::new("/home/me");
        let name = if cfg!(windows) { "grok.exe" } else { "grok" };
        assert_eq!(
            grok_candidates(Some(home), None),
            [home.join(".grok").join("bin").join(name), home.join(".local").join("bin").join(name)]
        );
        assert!(grok_candidates(None, None).is_empty());
        // A custom GROK_HOME is looked in first.
        assert_eq!(grok_candidates(Some(home), Some("~/tools/grok"))[0], home.join("tools/grok/bin").join(name));
    }

    #[test]
    fn grok_home_follows_grok_home_with_a_leading_tilde() {
        let home = Path::new("/home/me");
        assert_eq!(grok_home(Some(home), None), Some(home.join(".grok")));
        assert_eq!(grok_home(Some(home), Some("  ")), Some(home.join(".grok")));
        assert_eq!(grok_home(Some(home), Some("~")), Some(home.to_path_buf()));
        assert_eq!(grok_home(Some(home), Some("~/xai/grok")), Some(home.join("xai/grok")));
        assert_eq!(grok_home(Some(home), Some("/opt/grok")), Some(PathBuf::from("/opt/grok")));
        assert_eq!(grok_home(Some(home), Some("xai")), Some(home.join("xai")));
        assert_eq!(grok_home(None, None), None);
        assert_eq!(grok_home_override(Some(home), Some("~/xai")), Some(home.join("xai")));
        assert_eq!(grok_home_override(Some(home), Some("/opt/grok")), None);
        assert_eq!(grok_home_override(Some(home), None), None);
    }

    #[test]
    fn npm_shim_runs_its_script_with_node() {
        let dir = tempfile::tempdir().unwrap();
        let script = file(dir.path(), &["node_modules", "@anthropic-ai", "claude-code", "cli.js"]);
        let node = Path::new("C:/node/node.exe");
        assert_eq!(shim_target(NPM_NODE, dir.path(), Some(node)), Some(ShimTarget { program: node.to_path_buf(), args: vec![script] }));
        assert_eq!(shim_target(NPM_NODE, dir.path(), None), None, "a script needs Node.js");
    }

    #[test]
    fn npm_shim_runs_a_native_target_directly() {
        let dir = tempfile::tempdir().unwrap();
        let exe = file(dir.path(), &["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"]);
        assert_eq!(shim_target(NPM_NATIVE, dir.path(), None), Some(ShimTarget { program: exe, args: Vec::new() }));
    }

    #[test]
    fn pnpm_shim_runs_its_script_with_node() {
        let dir = tempfile::tempdir().unwrap();
        let script = file(dir.path(), &["global", "5", "node_modules", "@openai", "codex", "bin", "codex.js"]);
        let node = Path::new("C:/node/node.exe");
        assert_eq!(shim_target(PNPM, dir.path(), Some(node)), Some(ShimTarget { program: node.to_path_buf(), args: vec![script] }));
    }

    #[test]
    fn explains_refused_script_arguments() {
        let refused = || std::io::Error::new(std::io::ErrorKind::InvalidInput, "batch file arguments are invalid");
        let explained = explain_spawn_error(refused(), std::ffi::OsStr::new("C:/npm/claude.CMD")).to_string();
        assert!(explained.contains("claude.CMD") && explained.contains("Node.js"), "{explained}");
        assert_eq!(explain_spawn_error(refused(), std::ffi::OsStr::new("C:/x/claude.exe")).to_string(), "batch file arguments are invalid");
    }

    #[test]
    fn unknown_or_dangling_shims_are_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(shim_target(NPM_NODE, dir.path(), Some(Path::new("node"))), None, "missing target");
        assert_eq!(shim_target("@echo off\r\npython C:\\tools\\x.py %*\r\n", dir.path(), Some(Path::new("node"))), None);
        assert_eq!(shim_target("", dir.path(), None), None);
    }

    #[test]
    fn resolve_expands_leading_tilde_against_home() {
        let home = tempfile::tempdir().unwrap();
        let bin = file(home.path(), &[".local", "bin", "agy"]);
        assert_eq!(resolve_with_home(ProviderKind::Antigravity, Some(&PathBuf::from("~/.local/bin/agy")), Some(home.path())).unwrap(), bin);
        assert_eq!(expand_tilde(Path::new("~"), Some(home.path())), home.path());
        #[cfg(windows)]
        {
            let win_bin = file(home.path(), &["bin", "agy.exe"]);
            assert_eq!(
                resolve_with_home(ProviderKind::Antigravity, Some(&PathBuf::from(r"~\bin\agy.exe")), Some(home.path())).unwrap(),
                win_bin
            );
        }
        #[cfg(not(windows))]
        {
            // On Unix `\` is a valid filename character, not a path separator.
            assert_eq!(expand_tilde(Path::new(r"~\bin\agy.exe"), Some(home.path())), PathBuf::from(r"~\bin\agy.exe"));
        }
        // `~other/...` is a username reference, not the current user's home: leave it alone.
        assert_eq!(expand_tilde(Path::new("~other/bin/agy"), Some(home.path())), PathBuf::from("~other/bin/agy"));
        let missing = resolve_with_home(ProviderKind::Antigravity, Some(&PathBuf::from("~/missing/agy")), Some(home.path())).unwrap_err();
        assert!(matches!(missing, DriverError::BinaryNotFound(ref path) if path == &home.path().join("missing/agy").display().to_string()));
    }

    #[test]
    fn home_from_env_prefers_platform_variable_and_skips_empty() {
        let home = Some(std::ffi::OsString::from("/home/unix"));
        let profile = Some(std::ffi::OsString::from(r"C:\Users\win"));
        #[cfg(windows)]
        assert_eq!(home_from_env(home.clone(), profile.clone()), Some(PathBuf::from(r"C:\Users\win")));
        #[cfg(not(windows))]
        assert_eq!(home_from_env(home.clone(), profile.clone()), Some(PathBuf::from("/home/unix")));
        assert_eq!(home_from_env(Some(std::ffi::OsString::new()), profile.clone()), Some(PathBuf::from(r"C:\Users\win")));
        assert_eq!(home_from_env(home, Some(std::ffi::OsString::new())), Some(PathBuf::from("/home/unix")));
        assert_eq!(home_from_env(None, None), None);
    }
}
