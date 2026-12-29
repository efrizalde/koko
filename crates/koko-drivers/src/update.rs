//! Delegate harness updates to the installed CLI or its existing Homebrew or Scoop package.
//! Only the allowlisted command for the agent runs: its own `update` (OpenCode:
//! `upgrade`, pi: `update --self`), or `brew upgrade` or `scoop update` for its
//! allowlisted package. No package migrations, and never a command string from
//! settings or from the agent: arguments are fixed here, stdin is closed so a
//! confirmation prompt cannot hang the update, captured output is capped, and
//! the whole run is bounded by a timeout.
use anyhow::{Result, bail};
use koko_protocol::process::NoWindow;
use koko_protocol::{HarnessInstall, ProviderKind};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};

#[derive(Debug)]
pub struct UpdateCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: &'static [(&'static str, &'static str)],
    /// It writes a package manager's shared folder (npm, Homebrew, Scoop), so two of these never run at once.
    pub shared: bool,
}

/// Meta's launcher at `binary`, or where it links to. It keeps the program's version in a file beside itself; a
/// program without that file can't update itself.
pub(crate) fn muse_launcher(binary: &Path) -> Option<PathBuf> {
    let launcher = |path: PathBuf| path.parent().is_some_and(|dir| dir.join(".muse-version").is_file()).then_some(path);
    launcher(binary.to_path_buf()).or_else(|| launcher(std::fs::canonicalize(binary).ok()?))
}

/// The launcher has no update command: these settings make its next start check now and wait for the download,
/// without asking anyone to sign in.
const MUSE_UPDATE: &[(&str, &str)] =
    &[("MUSE_NO_AUTO_UPDATE", "0"), ("MUSE_SYNC_UPDATE", "1"), ("MUSE_UPDATE_INTERVAL_SECONDS", "0"), ("MUSE_LOGIN", "0")];

pub(crate) fn brew_package(kind: ProviderKind, path: &Path) -> Option<(PathBuf, String, bool)> {
    let components: Vec<_> = path.components().collect();
    for (index, component) in components.iter().enumerate() {
        let cask = component.as_os_str() == "Caskroom";
        if !cask && component.as_os_str() != "Cellar" {
            continue;
        }
        let package = components.get(index + 1)?.as_os_str().to_str()?;
        let valid = match kind {
            ProviderKind::ClaudeCode => matches!(package, "claude-code" | "claude-code@latest"),
            ProviderKind::Codex => package == "codex",
            ProviderKind::Opencode => package == "opencode",
            ProviderKind::Omp => package == "omp",
            // Grok Build's cask (T3 Code, 393a9f8950). A formula keg such as `node` holding an npm
            // global is not Grok's, so only the cask counts.
            ProviderKind::GrokBuild => cask && package == "grok-build",
            _ => false,
        };
        if valid {
            let prefix: PathBuf = components[..index].iter().collect();
            return Some((prefix.join("bin/brew"), package.into(), cask));
        }
    }
    None
}

/// The Scoop folder and app that own `path`: a program in `<scoop>/apps/<app>/`, or its shim, whose `.shim` file names
/// that program.
pub(crate) fn scoop_app(kind: ProviderKind, path: &Path) -> Option<(PathBuf, &'static str)> {
    let app = match kind {
        ProviderKind::ClaudeCode => "claude-code",
        ProviderKind::Codex => "codex",
        ProviderKind::Opencode => "opencode",
        _ => return None,
    };
    let marker = format!("/apps/{app}/");
    let root = |text: &str| {
        let text = text.replace('\\', "/");
        let root = PathBuf::from(&text[..text.find(&marker)?]);
        root.join("shims").join("scoop.cmd").is_file().then_some(root)
    };
    let shim = || {
        let text = std::fs::read_to_string(path.with_extension("shim")).ok()?;
        let target = text.lines().find_map(|line| line.trim().strip_prefix("path")?.trim_start().strip_prefix('='))?;
        root(target.trim().trim_matches('"'))
    };
    root(&path.to_string_lossy()).or_else(shim).map(|root| (root, app))
}

pub async fn plan(kind: ProviderKind, binary: &Path, env: &BTreeMap<String, String>, cwd: &Path) -> Result<UpdateCommand> {
    plan_in(kind, binary, env, cwd, &crate::latest::Places::current()).await
}

async fn plan_in(
    kind: ProviderKind,
    binary: &Path,
    env: &BTreeMap<String, String>,
    cwd: &Path,
    places: &crate::latest::Places,
) -> Result<UpdateCommand> {
    if kind == ProviderKind::Acp {
        bail!("ACP agents update through their registry entry in Settings \u{203a} Agent providers.");
    }
    let canonical = std::fs::canonicalize(binary)?;
    // Koko runs Cursor through its SDK, pinned per release; only the Cursor CLI from Cursor's own installer
    // (`agent`, which Grok Build also names a command) is updated here.
    let cursor_cli = canonical.to_string_lossy().contains("cursor-agent");
    if kind == ProviderKind::Cursor && !cursor_cli {
        bail!("Each Koko release uses its own Cursor SDK version. Update it with `koko cursor install`.");
    }
    let paths = format!("{} {}", binary.display(), canonical.display());
    if ["/nix/store/", "/.local/share/mise/", "/.asdf/", "/.local/share/rtx/"].iter().any(|part| paths.contains(part)) {
        bail!("Managed or pinned installation. Update it through its version manager.");
    }
    if let Some((program, package, cask)) = brew_package(kind, &canonical) {
        if !program.is_file() {
            bail!("Homebrew was not found beside this installation. Update it from your terminal.");
        }
        let mut args = vec!["upgrade".into()];
        if cask {
            args.push("--cask".into());
        }
        args.push(package);
        return Ok(UpdateCommand { program, args, env: &[], shared: true });
    }
    if let Some((root, app)) = scoop_app(kind, binary) {
        let program = root.join("shims").join("scoop.cmd");
        return Ok(UpdateCommand { program, args: vec!["update".into(), app.into()], env: &[], shared: true });
    }
    if kind == ProviderKind::Muse {
        let Some(program) = muse_launcher(binary) else {
            bail!("This Muse Code was not installed by Meta's installer, so it can't update itself. Update it the way you installed it.");
        };
        return Ok(UpdateCommand { program, args: vec!["--version".into()], env: MUSE_UPDATE, shared: false });
    }
    let mut help = crate::binary::command(binary).no_window();
    help.arg("--help").current_dir(cwd).stdin(Stdio::null()).kill_on_drop(true);
    koko_protocol::process::apply_spawn_env(&mut help, env);
    // Reading the help must not start Grok Build's own updater beside the one Koko runs.
    help.env(crate::grok::DISABLE_AUTOUPDATER.0, crate::grok::DISABLE_AUTOUPDATER.1);
    let output = tokio::time::timeout(Duration::from_secs(10), crate::process_tree::output(&mut help))
        .await
        .map_err(|_| anyhow::anyhow!("Checking the updater timed out after {}.", plain_duration(Duration::from_secs(10))))??;
    // Some CLIs (including OpenCode) write successful help to stderr.
    let text = format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    // The allowlist: one fixed subcommand per agent, nothing read from
    // settings or from the agent's own output beyond advertising it.
    let command = match kind {
        ProviderKind::Opencode => "upgrade",
        _ => "update",
    };
    if !output.status.success() || !advertises(&text, command) {
        if let Some((name, reinstall)) = script_reinstall(kind, binary, places) {
            bail!(
                "Koko doesn't run downloaded install scripts, so it can't update {name} here. Update it with its original installer by running this in a terminal, then restart Koko: {reinstall}"
            );
        }
        bail!("This CLI does not advertise a supported self-updater. Update it with its original installer.");
    }
    let mut args = vec![command.into()];
    if kind == ProviderKind::Pi {
        // Older pi releases use `update` only for extensions. Never update those by accident.
        if !text.contains("--self") {
            bail!("This pi version does not advertise --self. Update the CLI through its package manager.");
        }
        args.push("--self".into());
    }
    let shared = crate::latest::detect(kind, binary, places).method == HarnessInstall::Npm;
    Ok(UpdateCommand { program: binary.to_owned(), args, env: &[], shared })
}

/// For a script install Koko recognises (#913), the agent's name and the vendor's own install command for this platform, to
/// run by hand. Koko never runs it: executing a freshly downloaded vendor script with the person's privileges is a
/// supply-chain step the app does not take on their behalf, however fixed the command. Re-running it is how these
/// installers update, so naming it exactly is the whole fix.
fn script_reinstall(kind: ProviderKind, binary: &Path, places: &crate::latest::Places) -> Option<(&'static str, &'static str)> {
    use crate::latest::Source;
    let windows = places.os == "windows";
    let pick = |shell, powershell| if windows { powershell } else { shell };
    match crate::latest::detect(kind, binary, places).source? {
        Source::Antigravity { .. } => {
            Some(("Antigravity CLI", pick(crate::antigravity::INSTALL_COMMAND_SHELL, crate::antigravity::INSTALL_COMMAND_POWERSHELL)))
        }
        Source::Grok { .. } => Some(("Grok Build", pick(crate::grok::INSTALL_COMMAND_SHELL, crate::grok::INSTALL_COMMAND_POWERSHELL))),
        Source::CursorInstallPage { .. } => {
            Some(("the Cursor CLI", pick(crate::cursor::acp::INSTALL_COMMAND_SHELL, crate::cursor::acp::INSTALL_COMMAND_POWERSHELL)))
        }
        _ => None,
    }
}

fn advertises(help: &str, command: &str) -> bool {
    help.lines().any(|line| {
        let words: Vec<_> = line.split_whitespace().take(2).collect();
        // Aliases are listed as `update|upgrade` or `upgrade, update`.
        words.iter().any(|word| word.split(['|', ',']).any(|part| part == command))
    })
}

/// The most updater output kept per stream; the tail is what explains a failure.
const MAX_CAPTURED_OUTPUT: usize = 8192;
/// The most of that tail a failure message carries.
const MAX_FAILURE_DETAIL: usize = 1500;

/// How long an updater may run. A CLI is a few hundred megabytes, which takes many minutes on a slow connection, and
/// most updaters print nothing while they download, so silence is no sign that one is stuck.
const RUN_TIMEOUT: Duration = Duration::from_secs(20 * 60);

/// What an updater's output says about where it is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Progress {
    /// The step in Koko's words: an updater's own lines are written for a terminal.
    pub step: Option<&'static str>,
    pub percent: Option<u8>,
}

impl Progress {
    /// Read one piece of output: the last step and the last percentage it names.
    fn read(text: &str) -> Self {
        let mut progress = Self::default();
        for line in text.split(['\n', '\r']).map(str::trim) {
            // Package managers' warnings name steps that are not theirs ("npm warn deprecated ... install").
            if line.starts_with("npm ") {
                continue;
            }
            let lower = line.to_lowercase();
            let says = |words: &[&str]| words.iter().any(|word| lower.contains(word));
            if says(&["download", "fetching"]) {
                progress = Self { step: Some("Downloading"), percent: None };
            } else if says(&["verif", "checksum", "hash of"]) {
                progress = Self { step: Some("Checking the download"), percent: None };
            } else if says(&["installing", "extracting", "unpacking", "pouring", "linking", "replacing"]) {
                progress = Self { step: Some("Installing"), percent: None };
            }
            progress.percent = percent(line).or(progress.percent);
        }
        progress
    }
}

/// The last `42%` or `42.5%` in a line.
fn percent(line: &str) -> Option<u8> {
    let before = &line[..line.rfind('%')?];
    let start =
        before.rfind(|c: char| !c.is_ascii_digit() && c != '.').map_or(0, |at| at + before[at..].chars().next().map_or(1, char::len_utf8));
    let value: f32 = before[start..].parse().ok()?;
    (0.0..=100.0).contains(&value).then_some(value as u8)
}

async fn tail(mut stream: impl tokio::io::AsyncRead + Unpin, on_progress: &(dyn Fn(Progress) + Sync)) -> String {
    let mut bytes = Vec::new();
    let mut buf = [0; 4096];
    while let Ok(count) = stream.read(&mut buf).await {
        if count == 0 {
            break;
        }
        let progress = Progress::read(&String::from_utf8_lossy(&buf[..count]));
        if progress != Progress::default() {
            on_progress(progress);
        }
        bytes.extend_from_slice(&buf[..count]);
        if bytes.len() > MAX_CAPTURED_OUTPUT {
            bytes.drain(..bytes.len() - MAX_CAPTURED_OUTPUT);
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

use crate::process_tree::ProcessTree;

/// A duration in plain units for a person: "5 minutes", "10 seconds".
fn plain_duration(duration: Duration) -> String {
    let millis = duration.as_millis();
    if millis >= 60_000 && millis.is_multiple_of(60_000) {
        let minutes = millis / 60_000;
        format!("{minutes} minute{}", if minutes == 1 { "" } else { "s" })
    } else if millis >= 1_000 && millis.is_multiple_of(1_000) {
        let seconds = millis / 1_000;
        format!("{seconds} second{}", if seconds == 1 { "" } else { "s" })
    } else {
        format!("{millis} milliseconds")
    }
}

/// Run the updater to its end. Dropping the future stops it and everything it started.
pub async fn run(plan: &UpdateCommand, env: &BTreeMap<String, String>, cwd: &Path, on_progress: &(dyn Fn(Progress) + Sync)) -> Result<()> {
    run_with_timeout(plan, env, cwd, RUN_TIMEOUT, on_progress).await
}

async fn run_with_timeout(
    plan: &UpdateCommand,
    env: &BTreeMap<String, String>,
    cwd: &Path,
    timeout: Duration,
    on_progress: &(dyn Fn(Progress) + Sync),
) -> Result<()> {
    let mut command = Command::new(&plan.program).no_window();
    koko_protocol::process::apply_spawn_env(&mut command, env);
    command
        .args(&plan.args)
        .envs(plan.env.iter().copied())
        .env("CI", "1")
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    let tree = ProcessTree::new(child.id().expect("spawned updater"));
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let result =
        tokio::time::timeout(timeout, async { tokio::join!(child.wait(), tail(stdout, on_progress), tail(stderr, on_progress)) }).await;
    drop(tree);
    let (status, stdout, stderr) = match result {
        Ok(value) => value,
        Err(_) => {
            let _ = child.wait().await;
            bail!("Update timed out after {}. Check the installation in your terminal before retrying.", plain_duration(timeout));
        }
    };
    if !status?.success() {
        // Some updaters explain themselves on stdout. The end of the output is where the reason is.
        let output = if stderr.trim().is_empty() { stdout } else { stderr };
        let shown: Vec<char> = output.trim().chars().filter(|c| !c.is_control() || *c == '\n').collect();
        let detail: String = shown[shown.len().saturating_sub(MAX_FAILURE_DETAIL)..].iter().collect();
        bail!("Update failed. Run the harness updater in your terminal to resolve it. {}", detail.trim());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn native_updater_uses_arguments_and_reports_failure_without_installing_other_tools() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("fixture with spaces");
        koko_protocol::process::write_executable(
            &binary,
            "#!/bin/sh\ncase \"$1\" in\n--help) echo '  update  Update the CLI' >&2;;\nupdate) if read line; then exit 9; fi; printf done > updated;;\nesac\n",
        )
        .unwrap();
        let env = BTreeMap::new();
        let command = unbusy(|| plan(ProviderKind::Codex, &binary, &env, root.path())).await.unwrap();
        unbusy(|| run(&command, &env, root.path(), &|_| {})).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.path().join("updated")).unwrap(), "done");
        assert!(unbusy(|| plan(ProviderKind::Pi, &binary, &env, root.path())).await.unwrap_err().to_string().contains("--self"));
        std::fs::write(&binary, "#!/bin/sh\necho 'fixture permission denied' >&2\nexit 1\n").unwrap();
        let error = unbusy(|| run(&command, &env, root.path(), &|_| {})).await.unwrap_err();
        assert!(error.to_string().contains("fixture permission denied"), "{error}");
    }

    /// Linux refuses to run a file that another test's freshly forked child
    /// still holds open for writing (ETXTBSY) until that child execs. Retry.
    #[cfg(unix)]
    async fn unbusy<T, F: std::future::Future<Output = Result<T>>>(mut call: impl FnMut() -> F) -> Result<T> {
        for _ in 0..50 {
            match call().await {
                Err(error) if error.to_string().contains("Text file busy") => tokio::time::sleep(Duration::from_millis(20)).await,
                result => return result,
            }
        }
        call().await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reading_grok_s_help_never_starts_its_updater() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("grok");
        koko_protocol::process::write_executable(
            &binary,
            "#!/bin/sh\n[ \"$GROK_DISABLE_AUTOUPDATER\" = 1 ] || touch updater-started\necho '  update  Check for updates'\n",
        )
        .unwrap();
        let env = BTreeMap::new();
        let command = unbusy(|| plan(ProviderKind::GrokBuild, &binary, &env, root.path())).await.unwrap();
        assert_eq!(command.args, ["update"]);
        assert!(!root.path().join("updater-started").exists());
    }

    #[tokio::test]
    async fn only_metas_launcher_updates_muse() {
        let root = tempfile::tempdir().unwrap();
        let (launcher, env) = (root.path().join("muse"), BTreeMap::new());
        std::fs::write(&launcher, "").unwrap();
        assert!(plan(ProviderKind::Muse, &launcher, &env, root.path()).await.is_err());
        // The launcher keeps its version beside itself, and updates as it starts.
        std::fs::write(root.path().join(".muse-version"), "1.5.5-R11585.1").unwrap();
        let command = plan(ProviderKind::Muse, &launcher, &env, root.path()).await.unwrap();
        assert_eq!((command.args.as_slice(), command.env), (&["--version".to_string()][..], MUSE_UPDATE));
    }

    #[test]
    fn a_homebrew_grok_cask_updates_through_brew() {
        let (_, name, cask) = brew_package(ProviderKind::GrokBuild, Path::new("/opt/homebrew/Caskroom/grok-build/1.2.3,456/grok")).unwrap();
        assert_eq!((name.as_str(), cask), ("grok-build", true));
        assert!(brew_package(ProviderKind::GrokBuild, Path::new("/opt/homebrew/Cellar/node/22/lib/node_modules/grok/grok")).is_none());
        assert!(brew_package(ProviderKind::GrokBuild, Path::new("/opt/homebrew/Cellar/grok-build/1/bin/grok")).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_stops_the_launcher_and_its_background_children() {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("updater");
        koko_protocol::process::write_executable(&binary, "#!/bin/sh\n(sleep 0.2; touch escaped) &\nwait\n").unwrap();
        let command = UpdateCommand { program: binary, args: vec![], env: &[], shared: false };
        assert!(
            run_with_timeout(&command, &BTreeMap::new(), root.path(), Duration::from_millis(30), &|_| {})
                .await
                .unwrap_err()
                .to_string()
                .contains("timed out")
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!root.path().join("escaped").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_script_install_without_an_updater_is_not_executed() {
        let root = tempfile::tempdir().unwrap();
        let places = crate::latest::Places {
            home: Some(root.path().to_path_buf()),
            local_app_data: None,
            grok_home: None,
            os: "linux",
            arch: "x86_64",
        };
        let agy = root.path().join(".local/bin/agy");
        std::fs::create_dir_all(agy.parent().unwrap()).unwrap();
        koko_protocol::process::write_executable(&agy, "#!/bin/sh\necho '  login  Sign in'\n").unwrap();
        let env = BTreeMap::new();
        let error = unbusy(|| plan_in(ProviderKind::Antigravity, &agy, &env, root.path(), &places)).await.unwrap_err().to_string();
        assert!(error.contains("original installer"), "{error}");
        // #913: the refusal stays, and names the exact vendor command to run by hand instead of leaving the person to find it.
        assert!(error.contains("doesn't run downloaded install scripts"), "{error}");
        assert!(error.contains(crate::antigravity::INSTALL_COMMAND_SHELL), "{error}");
        assert!(!error.contains(crate::antigravity::INSTALL_COMMAND_POWERSHELL), "the command for this platform only: {error}");
        // The same CLI somewhere Koko does not recognise keeps the old answer.
        let other = root.path().join("elsewhere/agy");
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        koko_protocol::process::write_executable(&other, "#!/bin/sh\necho '  login  Sign in'\n").unwrap();
        let error = unbusy(|| plan_in(ProviderKind::Antigravity, &other, &env, root.path(), &places)).await.unwrap_err();
        assert!(error.to_string().contains("original installer"), "{error}");
        assert!(!error.to_string().contains("install.sh"), "no command is guessed for an install Koko does not recognise: {error}");
        // Cursor's SDK is not updated here; only the Cursor CLI from Cursor's installer is.
        let error = unbusy(|| plan_in(ProviderKind::Cursor, &other, &env, root.path(), &places)).await.unwrap_err();
        assert!(error.to_string().contains("Cursor SDK"), "{error}");
    }

    #[test]
    fn preserves_homebrew_channel_and_rejects_similar_package_names() {
        let (_, name, cask) =
            brew_package(ProviderKind::ClaudeCode, Path::new("/opt/homebrew/Caskroom/claude-code@latest/2.1/claude")).unwrap();
        assert_eq!(name, "claude-code@latest");
        assert!(cask);
        assert!(brew_package(ProviderKind::Codex, Path::new("/opt/homebrew/Cellar/not-codex/1/bin/codex")).is_none());
    }
    #[test]
    fn progress_is_read_from_what_updaters_print() {
        let read = |text: &str| (Progress::read(text).step, Progress::read(text).percent);
        // Antigravity prints its steps and nothing while it downloads.
        assert_eq!(read("\u{27f3} Checking for updates... (current version 1.6.4)\n"), (None, None));
        assert_eq!(read("\u{2713} Found new version 1.6.5.\n\u{27f3} Downloading update...\n"), (Some("Downloading"), None));
        // A bar redraws its line; the last value counts, and a new step starts without one.
        assert_eq!(read("downloading 12.5%\r\u{2588}\u{2588}42%"), (Some("Downloading"), Some(42)));
        assert_eq!(read("Downloading 100%\n==> Installing\n"), (Some("Installing"), None));
        assert_eq!(read("\u{2588}7%"), (None, Some(7)));
        assert_eq!(read("npm warn deprecated installing foo"), (None, None));
        assert_eq!(read("120% faster"), (None, None));
    }

    #[tokio::test]
    async fn a_scoop_app_updates_through_scoop() {
        let root = tempfile::tempdir().unwrap();
        let scoop = root.path().join("scoop");
        let shims = scoop.join("shims");
        std::fs::create_dir_all(&shims).unwrap();
        let app = scoop.join("apps").join("opencode").join("current").join("opencode.exe");
        std::fs::write(shims.join("opencode.shim"), format!("path = \"{}\"\n", app.display())).unwrap();
        let shim = shims.join("opencode.exe");
        std::fs::write(&shim, "").unwrap();
        assert!(scoop_app(ProviderKind::Opencode, &shim).is_none(), "no Scoop beside it");
        std::fs::write(shims.join("scoop.cmd"), "").unwrap();
        let command = plan(ProviderKind::Opencode, &shim, &BTreeMap::new(), root.path()).await.unwrap();
        assert!(command.program.ends_with("shims/scoop.cmd") && command.shared);
        assert_eq!(command.args, ["update", "opencode"]);
        assert!(scoop_app(ProviderKind::Pi, &shim).is_none());
    }

    #[test]
    fn timeouts_read_in_plain_units() {
        assert_eq!(plain_duration(Duration::from_secs(300)), "5 minutes");
        assert_eq!(plain_duration(Duration::from_secs(60)), "1 minute");
        assert_eq!(plain_duration(Duration::from_secs(10)), "10 seconds");
        assert_eq!(plain_duration(Duration::from_millis(30)), "30 milliseconds");
    }

    #[test]
    fn help_requires_an_actual_command_not_a_description() {
        assert!(advertises("  update|upgrade   Check for updates", "update"));
        assert!(advertises("  opencode upgrade [target]   upgrade", "upgrade"));
        assert!(advertises("  upgrade, update    Upgrade OpenCode to the latest or a specific version", "upgrade"));
        assert!(!advertises("  commit  Generate messages and update changelogs", "update"));
    }
}
