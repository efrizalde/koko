//! Add a project to another machine (ADE-86 provisioning; payloads in `koko_protocol::provision`).
//!
//! **Any machine to any machine.** The source is whichever daemon a client (or an agent's thread) asked;
//! the target is another member. This module holds both halves that need the orchestrator:
//!
//! * **Source.** [`Orchestrator::provision_plan`] says what adding a project would do (the target's
//!   proposed folder, which env files exist), [`Orchestrator::provision_enqueue`] queues the work as one
//!   `provision` outbox item, and [`Orchestrator::provision_for_agent`] is the agent path: a delegation,
//!   fork or move to an online machine without the repository raises the card "os-kdi doesn't have koko
//!   yet" instead of failing (Full access approves it with the defaults), and the queued work waits for it.
//!   The delivery itself (bundles, sealing env files, progress) is `network::provision`.
//! * **Target.** `peer.provision.probe`, `prepare`, `chunk`, `import` and `finish`: every path is checked
//!   and spelled here, on the machine it belongs to, so POSIX and Windows paths never cross.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use chrono::Utc;
use koko_git::Repo;
use koko_protocol::methods::{Method, PeerProvisionProbeMethod};
use koko_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::remote_delegation::{CallFailure, Delivery, RemoteTarget, internal, remote_error_delivery};
use super::{DaemonAnswer, LiveSession, Orchestrator};
use crate::network::git_transfer;

/// How long a card waits for the user; the tool call that raised it waits as long.
pub(crate) const CARD_WAIT: Duration = Duration::from_secs(30 * 60);
/// How long a clone may go without git reporting progress before it is stopped as stalled.
/// A clone that keeps reporting progress is never cut off by a total time limit.
const CLONE_STALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Env files larger than this are left out (they are not env files).
pub(crate) const MAX_ENV_FILE_BYTES: u64 = 1024 * 1024;
const MAX_ENV_FILES: usize = 50;
/// How deep below the project folder env files are looked for (`apps/web/.env` is two).
const ENV_DEPTH: usize = 3;
/// The tool an agent asks with.
pub(crate) const ADD_TOOL: &str = "koko_project_add_to_machine";

/// A delegation to a machine may wait for the user's answer to the card, so its call may run that long.
pub(crate) fn call_budget(name: &str, arguments: &Value) -> Option<Duration> {
    let remote =
        name == "koko_agent_delegate" && arguments.get("machine").and_then(Value::as_str).is_some_and(|machine| !machine.trim().is_empty());
    (remote || name == ADD_TOOL).then_some(CARD_WAIT + Duration::from_secs(60))
}

/// What the agent path came to.
#[derive(Debug)]
pub(crate) enum AgentProvision {
    /// The target has the repository, or cannot be asked (offline, older): go on as before.
    NotNeeded,
    /// Queued before the work that needs it; that work waits for it.
    Queued {
        item: Box<OutboxItem>,
        target_name: String,
        project_name: String,
        path: Option<String>,
        env_files: Vec<String>,
        approved_by: &'static str,
    },
}

impl AgentProvision {
    /// The part of a tool result that tells the agent what happened, so it can tell the user.
    pub(crate) fn note(&self) -> Option<Value> {
        let AgentProvision::Queued { item, target_name, project_name, path, env_files, approved_by } = self else { return None };
        Some(json!({
            "operation_id": item.operation_id,
            "machine": target_name,
            "project": project_name,
            "path": path,
            "env_files": env_files,
            "approved_by": approved_by,
            "note": format!("{target_name} did not have {project_name}, so Koko is adding it there first; the work starts when it is ready."),
        }))
    }
}

// ---- paths on this machine (the target) ----

fn home_dir() -> Option<PathBuf> {
    directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf())
}

/// The path with links resolved and, on Windows, without the `\\?\` prefix canonicalizing adds, so it can
/// be compared with paths spelled the ordinary way. A path that does not exist is returned as given.
fn simple_canonical(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(real) => koko_git::simplify_path(&real),
        Err(_) => koko_git::simplify_path(path),
    }
}

/// A folder name to suggest on this machine, in the spelling it uses.
fn example_folder() -> &'static str {
    if cfg!(windows) { r"D:\projects" } else { "~/projects" }
}

/// A Windows path spelled one way for comparing: `\` separators, no `\\?\` prefix, lower case, no trailing `\`.
fn windows_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    let text = koko_git::simplify_path(Path::new(&text)).to_string_lossy().to_lowercase();
    text.trim_end_matches('\\').to_string()
}

fn path_same(windows: bool, a: &Path, b: &Path) -> bool {
    if windows { windows_key(a) == windows_key(b) } else { a == b }
}

/// Whether `path` is `prefix` or inside it; Windows paths compare without regard to case or spelling.
fn path_starts(windows: bool, path: &Path, prefix: &Path) -> bool {
    if windows {
        let (path, prefix) = (windows_key(path), windows_key(prefix));
        path == prefix || path.starts_with(&format!("{prefix}\\"))
    } else {
        path.starts_with(prefix)
    }
}

/// Where `path` really is: its deepest folder that exists, with links resolved, and the rest as given. A
/// folder that does not exist yet is checked where it will be made, not where its spelling says.
pub(crate) fn physical(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut rest = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(existing) {
            let mut real = koko_git::simplify_path(&real);
            real.extend(rest.iter().rev());
            return real;
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                existing = parent;
            }
            _ => return koko_git::simplify_path(path),
        }
    }
}

/// `root` joined with `rel`, refused when a link (or a Windows junction) anywhere below `root` would lead
/// out of it, so what is read or written there stays in the project. Parts that do not exist yet are fine.
pub(crate) fn inside(root: &Path, rel: &Path) -> Result<PathBuf, String> {
    let shown = rel.to_string_lossy().replace('\\', "/");
    let mut path = root.to_path_buf();
    for part in rel.components() {
        let Component::Normal(part) = part else { return Err(format!("{shown} is not a path inside the project.")) };
        path.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!("{shown} goes through a link, so Koko does not copy it."));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(format!("Koko could not look at {shown}: {error}")),
        }
    }
    if !path_starts(cfg!(windows), &physical(&path), &physical(root)) {
        return Err(format!("{shown} leads out of the project, so Koko does not copy it."));
    }
    Ok(root.join(rel))
}

/// Expand `~` and check that `raw` is a place a project may be written to on this machine. Returns the
/// folder as this machine spells it.
pub(crate) fn resolve_destination(raw: &str, data_dir: &Path) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Choose a folder.".into());
    }
    let home = home_dir();
    let path = match raw.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') => match &home {
            Some(home) => home.join(rest.trim_start_matches(['/', '\\'])),
            None => return Err("This machine has no home folder to put ~ in. Enter the full path.".into()),
        },
        _ => PathBuf::from(raw),
    };
    if !path.is_absolute() {
        return Err(format!("Enter the full path of the folder, like {}.", example_folder()));
    }
    if path.components().any(|component| matches!(component, Component::ParentDir | Component::CurDir)) {
        return Err("Enter the path without . or .. in it.".into());
    }
    // A link resolves to where it points, and that place is the one checked, also for a folder not made yet.
    let checked = physical(&path);
    if checked.parent().is_none() || checked.file_name().is_none() {
        return Err("That is the top of the drive. Choose a folder inside it.".into());
    }
    let (same, starts) =
        (|a: &Path, b: &Path| path_same(cfg!(windows), a, b), |path: &Path, prefix: &Path| path_starts(cfg!(windows), path, prefix));
    if let Some(home) = home.as_deref().map(simple_canonical) {
        if same(&checked, &home) || starts(&home, &checked) {
            return Err(format!("That folder holds your home folder. Choose a folder inside it, like {}.", example_folder()));
        }
        if cfg!(target_os = "macos") && starts(&checked, &home.join("Library")) {
            return Err("~/Library belongs to macOS and apps. Choose a folder like ~/projects.".into());
        }
    }
    let data = simple_canonical(data_dir);
    if starts(&checked, &data) || starts(&data, &checked) {
        return Err("That folder is Koko's own data folder. Choose another one.".into());
    }
    let system: &[&str] = if cfg!(windows) {
        &["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData"]
    } else if cfg!(target_os = "macos") {
        &["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/private", "/var", "/dev", "/Volumes/Recovery"]
    } else {
        &["/usr", "/bin", "/sbin", "/etc", "/var", "/proc", "/sys", "/dev", "/boot", "/lib", "/lib64", "/run", "/snap"]
    };
    if let Some(folder) = system.iter().map(Path::new).find(|folder| starts(&checked, folder)) {
        return Err(format!("{} is a system folder. Choose another folder, like {}.", folder.display(), example_folder()));
    }
    Ok(path)
}

/// A relative path inside a project (`/`-separated): no root, no `..`, nothing in `.git`.
pub(crate) fn safe_relative(rel: &str) -> Option<PathBuf> {
    let rel = rel.trim();
    if rel.is_empty() || rel.contains('\\') || rel.contains('\0') || rel.starts_with('/') || rel.contains(':') {
        return None;
    }
    let mut path = PathBuf::new();
    for part in rel.split('/').filter(|part| !part.is_empty()) {
        if part == ".." || part.eq_ignore_ascii_case(".git") {
            return None;
        }
        if part != "." {
            path.push(part);
        }
    }
    Some(path)
}

fn is_empty_dir(path: &Path) -> bool {
    std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none())
}

/// What `dest` holds, for the repositories `repos` (paired with their folders `rels` inside it).
async fn check_path(dest: &Path, repos: &[RepoIdentity], rels: &[String], name: &str) -> PathCheck {
    let shown = dest.to_string_lossy().into_owned();
    let check = |state, message: String| PathCheck { state, path: shown.clone(), message };
    if !dest.exists() {
        return check(PathState::Free, "New folder · it will be created".into());
    }
    if !dest.is_dir() {
        return check(PathState::NotEmpty, "That is a file, not a folder. Choose another name.".into());
    }
    if is_empty_dir(dest) {
        return check(PathState::Free, "Empty folder · it will be used".into());
    }
    let mut present = 0;
    for (index, repo) in repos.iter().enumerate() {
        let rel = rels.get(index).map(String::as_str).unwrap_or(".");
        let dir = match safe_relative(rel).and_then(|rel| inside(dest, &rel).ok()) {
            Some(dir) => dir,
            None => return check(PathState::Forbidden, "A member leads outside the project. Choose another folder.".into()),
        };
        if !dir.exists() || (dir.is_dir() && is_empty_dir(&dir)) {
            continue;
        }
        if !dir.is_dir() || !git_transfer::same_repo(repo, &git_transfer::identity_of(&dir).await) {
            return check(PathState::NotEmpty, format!("{rel} already holds other files. Choose an empty or new folder."));
        }
        present += 1;
    }
    if present == repos.len() && present > 0 {
        check(PathState::SameRepo, format!("Already has {name} · it will be added as it is"))
    } else if present > 0 {
        check(PathState::SameRepo, format!("Has {present} of {} repos · only the missing repos will be added", repos.len()))
    } else {
        check(PathState::NotEmpty, "This folder already holds other files. Choose an empty or new folder.".into())
    }
}

/// A folder name for a project: what the user named it, without separators or characters Windows refuses.
pub(super) fn folder_name(name: &str) -> String {
    let cleaned: String =
        name.trim().chars().map(|c| if c.is_control() || r#"/\:*?"<>|"#.contains(c) { '-' } else { c }).collect::<String>();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c == ' ' || c == '-').to_string();
    if cleaned.is_empty() { "project".into() } else { cleaned }
}

/// The parent folder most of this machine's projects live in, else `~/projects`.
pub(super) fn projects_parent(projects: &[Project], data_dir: &Path) -> Option<PathBuf> {
    let mut counts: Vec<(PathBuf, usize, chrono::DateTime<Utc>)> = Vec::new();
    let data = simple_canonical(data_dir);
    for project in projects {
        let path = koko_git::simplify_path(Path::new(&project.path));
        let Some(parent) = path.parent() else { continue };
        // Never propose Koko's own data folder, nor a folder that holds it (both are refused as destinations).
        if path_starts(cfg!(windows), &path, &data) || path_starts(cfg!(windows), &data, parent) || parent.parent().is_none() {
            continue;
        }
        match counts.iter_mut().find(|(known, ..)| known == parent) {
            Some(entry) => {
                entry.1 += 1;
                entry.2 = entry.2.max(project.updated_at);
            }
            None => counts.push((parent.to_path_buf(), 1, project.updated_at)),
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then(b.2.cmp(&a.2)));
    counts.into_iter().map(|(parent, ..)| parent).next().or_else(|| home_dir().map(|home| home.join("projects")))
}

/// The OS name the network uses.
pub(crate) fn this_os() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

// ---- env files on this machine (the source) ----

/// Whether a file name is an env or secret file worth carrying.
pub(crate) fn is_env_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let template = [".example", ".sample", ".template", ".dist", ".defaults"].iter().any(|suffix| lower.ends_with(suffix));
    !template && (lower.starts_with(".env") || lower.ends_with(".env") || lower == ".dev.vars")
}

/// The git-ignored env files of the project at `root`: names and sizes only, never contents.
pub(crate) async fn detect_env_files(root: &Path) -> Vec<EnvFileCandidate> {
    let repo = Repo::new(root);
    // `--directory` lists an ignored folder (`node_modules/`) as one entry instead of everything in it.
    let listed = repo.output(&["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).await;
    let mut found = Vec::new();
    let Ok(out) = listed else { return found };
    if !out.success {
        return found;
    }
    for rel in out.stdout.split('\0').map(str::trim).filter(|rel| !rel.is_empty() && !rel.ends_with('/')) {
        let parts: Vec<&str> = rel.split('/').collect();
        if parts.len() > ENV_DEPTH + 1 || !parts.last().is_some_and(|name| is_env_name(name)) {
            continue;
        }
        if parts.iter().any(|part| crate::files::CREDENTIAL_DIRS.contains(&part.to_ascii_lowercase().as_str())) {
            continue;
        }
        let path = root.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_file() || meta.len() > MAX_ENV_FILE_BYTES {
            continue;
        }
        found.push(EnvFileCandidate { path: rel.to_string(), size: meta.len(), selected: true });
        if found.len() >= MAX_ENV_FILES {
            break;
        }
    }
    found.sort_by(|a, b| a.path.matches('/').count().cmp(&b.path.matches('/').count()).then(a.path.cmp(&b.path)));
    found
}

/// Scan each git root: a group folder is usually not itself a repository.
async fn project_env_files(project: &Project) -> Vec<EnvFileCandidate> {
    let mut files = Vec::new();
    let root = Path::new(&project.path);
    let rels = if project.kind.is_single() { vec!["."] } else { project.members.iter().map(|m| m.path.as_str()).collect() };
    for rel in rels {
        let Some(dir) = safe_relative(rel).and_then(|part| inside(root, &part).ok()) else { continue };
        for mut file in detect_env_files(&dir).await {
            if rel != "." {
                file.path = format!("{rel}/{}", file.path);
            }
            if !files.iter().any(|known: &EnvFileCandidate| known.path == file.path) {
                files.push(file);
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files.truncate(MAX_ENV_FILES);
    files
}

/// The source's `origin` URL with any user name or password removed.
pub(crate) fn strip_credentials(url: &str) -> String {
    let url = url.trim();
    match url.split_once("://") {
        Some((scheme, rest)) => {
            let (authority, path) = rest.split_once('/').map_or((rest, ""), |(authority, path)| (authority, path));
            let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
            if path.is_empty() { format!("{scheme}://{host}") } else { format!("{scheme}://{host}/{path}") }
        }
        // `git@github.com:owner/repo.git` names an SSH user, not a secret.
        None => url.to_string(),
    }
}

/// Why a clone failed, in terms a person can act on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloneFailureKind {
    Network,
    Authentication,
    NotFound,
    Disk,
    Cancelled,
    Other,
}

/// A failed clone: its class plus git's words without credentials.
#[derive(Debug, Clone)]
pub(crate) struct CloneFailure {
    pub kind: CloneFailureKind,
    pub detail: String,
}

/// Classify git's clone failure text. Order matters: hosts often answer
/// "repository not found" for a private repository, but an explicit auth
/// refusal is the more useful word, so auth needles run first.
pub(crate) fn classify_clone_failure(text: &str) -> CloneFailureKind {
    let text = text.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|needle| text.contains(needle));
    if has(&["no space left", "disk quota", "cannot create directory", "permission denied (os error 13)", "read-only file system"]) {
        CloneFailureKind::Disk
    } else if has(&[
        "authentication failed",
        "permission denied (publickey",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "access denied",
        "invalid username or password",
    ]) {
        CloneFailureKind::Authentication
    } else if has(&["repository not found", "not found", "does not exist", "404"]) {
        CloneFailureKind::NotFound
    } else if has(&[
        "could not resolve host",
        "unable to access",
        "network is unreachable",
        "timed out",
        "connection refused",
        "connection reset",
        "operation too slow",
        "early eof",
        "rpc failed",
    ]) {
        CloneFailureKind::Network
    } else {
        CloneFailureKind::Other
    }
}

/// How one clone runs. Defaults are a full clone with no progress listener and no cancel handle.
#[derive(Default)]
pub(crate) struct CloneOptions {
    /// Fetch only the newest commit (`--depth 1`) for a fast first look.
    pub shallow: bool,
    pub progress: Option<koko_git::CheckoutProgressCallback>,
    /// Set to `true` to stop the clone; its partial folder is removed.
    pub cancel: Option<tokio::sync::watch::Receiver<bool>>,
    /// Test seam for [`CLONE_STALL_TIMEOUT`].
    pub stall_timeout: Option<Duration>,
    /// Koko's data folder: a clone into a new folder records it there while it runs, so a clone
    /// cut off by shutdown is cleaned up at the next start ([`sweep_interrupted_clones`]).
    pub data_dir: Option<PathBuf>,
    /// The caller already created `dir` empty as this clone's claim on the folder, so two clones
    /// can never aim at one folder. It counts as created here: the shutdown record is written
    /// and a failed clone removes it. Only set it for a folder created just for this clone.
    pub claimed: bool,
}

/// Where running clones record the folder they are filling (#461).
const CLONE_INTENTS: &str = "clone-intents";

/// A running clone's claim on the folder it created, written before git starts and removed once the
/// clone has finished, either way. One still on disk at startup means the daemon stopped mid-clone.
#[derive(Serialize, Deserialize)]
struct CloneIntent {
    dir: PathBuf,
}

fn write_clone_intent(data_dir: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let folder = data_dir.join(CLONE_INTENTS);
    std::fs::create_dir_all(&folder)?;
    let path = folder.join(format!("{}.json", Uuid::now_v7()));
    let bytes = serde_json::to_vec(&CloneIntent { dir: dir.to_path_buf() }).map_err(std::io::Error::other)?;
    std::fs::write(&path, bytes)?;
    Ok(path)
}

/// Remove the partial folders of clones the daemon stopped in the middle of. A folder is removed
/// only when its record proves this daemon created it for a clone that never finished, and it is
/// not a registered project or group member (`in_use`): a record whose removal failed after a
/// clone that was then registered keeps its folder. Returns the folders removed.
pub(crate) fn sweep_interrupted_clones(data_dir: &Path, in_use: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(data_dir.join(CLONE_INTENTS)) else { return Vec::new() };
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let record = entry.path();
        let intent = std::fs::read(&record).ok().and_then(|bytes| serde_json::from_slice::<CloneIntent>(&bytes).ok());
        if let Some(CloneIntent { dir }) = intent
            && std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir())
            && !in_use(&dir)
        {
            match std::fs::remove_dir_all(&dir) {
                Ok(()) => removed.push(dir),
                Err(error) => {
                    // Keep the record so the next start tries again.
                    tracing::warn!(dir = %dir.display(), %error, "an interrupted clone's folder could not be removed");
                    continue;
                }
            }
        }
        if let Err(error) = std::fs::remove_file(&record) {
            tracing::warn!(record = %record.display(), %error, "an interrupted clone's record could not be removed");
        }
    }
    removed
}

/// Clone `url` into `dir`, whose parent exists and which does not (or which the caller just created
/// empty as its claim, see [`CloneOptions::claimed`]), with this machine's own git credentials and
/// no prompt (ssh in batch mode unless the user set their own ssh command). Progress streams to the listener,
/// cancellation stops git and removes the partial folder, and only a folder this clone created is ever removed.
/// A progressing clone has no total time limit; one silent for the stall timeout is stopped as network.
pub(crate) async fn clone_remote_with(dir: &Path, url: &str, options: CloneOptions) -> Result<(), CloneFailure> {
    let fail = |kind, detail: String| CloneFailure { kind, detail };
    let parent = dir.parent().ok_or_else(|| fail(CloneFailureKind::Other, "That folder has no parent.".into()))?;
    let name = dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let existed = dir.exists() && !options.claimed;
    // Recorded before git creates the folder; a clone into a folder that already exists claims nothing.
    let intent = match (&options.data_dir, existed) {
        (Some(data_dir), false) => match write_clone_intent(data_dir, dir) {
            Ok(path) => Some(path),
            Err(error) => {
                tracing::warn!(dir = %dir.display(), %error, "a clone's folder could not be recorded; shutdown cleanup will miss it");
                None
            }
        },
        _ => None,
    };
    let ssh_set = std::env::var_os("GIT_SSH_COMMAND").is_some() || Repo::new(parent).config_get("core.sshCommand").await.is_some();
    let env: Vec<(&str, &str)> = if ssh_set { Vec::new() } else { vec![("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")] };
    let mut args: Vec<&str> = vec!["clone", "--progress"];
    if options.shallow {
        args.extend(["--depth", "1"]);
    }
    args.extend(["--", url, &name]);
    let last_progress = Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
    let listener = options.progress.clone();
    let seen = last_progress.clone();
    let progress: koko_git::CheckoutProgressCallback = Arc::new(move |report| {
        *seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = std::time::Instant::now();
        if let Some(listener) = &listener {
            listener(report);
        }
    });
    let stall = options.stall_timeout.unwrap_or(CLONE_STALL_TIMEOUT);
    let repo = Repo::new(parent);
    let run = repo.output_env_progress(&args, &env, progress);
    tokio::pin!(run);
    let mut cancel = options.cancel;
    let result = loop {
        let tick = tokio::time::sleep(Duration::from_millis(250));
        tokio::pin!(tick);
        tokio::select! {
            out = &mut run => {
                break match out {
                    Ok(out) if out.success => Ok(()),
                    Ok(out) => {
                        let detail = redact(out.stderr.trim());
                        Err(fail(classify_clone_failure(&detail), detail))
                    }
                    Err(error) => {
                        let detail = redact(&format!("{error:#}"));
                        Err(fail(classify_clone_failure(&detail), detail))
                    }
                };
            }
            _ = async {
                match cancel.as_mut() {
                    Some(cancel) => { let _ = cancel.wait_for(|stop| *stop).await; }
                    None => std::future::pending::<()>().await,
                }
            } => break Err(fail(CloneFailureKind::Cancelled, "Clone cancelled.".into())),
            _ = &mut tick => {
                let silent = last_progress.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).elapsed();
                if silent >= stall {
                    break Err(fail(
                        CloneFailureKind::Network,
                        format!("The clone made no progress for {} seconds and was stopped.", stall.as_secs()),
                    ));
                }
            }
        }
    };
    // Dropping `run` above stops git's whole tree; give it a moment to let go
    // of the partial folder before removing only what this clone created.
    if result.is_err() && !existed && dir.exists() {
        for _ in 0..20 {
            if std::fs::remove_dir_all(dir).is_ok() || !dir.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    if let Some(intent) = intent
        && let Err(error) = std::fs::remove_file(&intent)
    {
        tracing::warn!(record = %intent.display(), %error, "a finished clone's record could not be removed");
    }
    result
}

/// Clone with default options; the error is git's text without credentials.
pub(crate) async fn clone_remote(dir: &Path, url: &str) -> Result<(), String> {
    clone_remote_with(dir, url, CloneOptions::default()).await.map_err(|failure| failure.detail)
}

fn redact(text: &str) -> String {
    text.split_whitespace()
        .map(|word| if word.contains("://") && word.contains('@') { strip_credentials(word) } else { word.to_string() })
        .collect::<Vec<_>>()
        .join(" ")
}

/// One repository of a source project.
#[derive(Debug, Clone)]
pub(crate) struct SourceRepo {
    pub rel: String,
    pub dir: PathBuf,
    pub identity: RepoIdentity,
    pub remote_url: Option<String>,
    pub branch: Option<String>,
    pub commit: Option<String>,
}

/// The repositories of a project on this machine: the folder itself, or each member of a group.
pub(crate) async fn source_repos(project: &Project) -> Vec<SourceRepo> {
    let root = PathBuf::from(&project.path);
    let rels: Vec<String> =
        if project.kind.is_single() { vec![".".into()] } else { project.members.iter().map(|member| member.path.clone()).collect() };
    let mut repos = Vec::new();
    for rel in rels {
        let dir = safe_relative(&rel).map(|part| root.join(part)).unwrap_or_else(|| root.clone());
        let repo = Repo::new(&dir);
        let branch = repo
            .output(&["symbolic-ref", "--short", "-q", "HEAD"])
            .await
            .ok()
            .filter(|out| out.success && !out.stdout.trim().is_empty())
            .map(|out| out.stdout.trim().to_string());
        repos.push(SourceRepo {
            identity: git_transfer::identity_of(&dir).await,
            remote_url: repo.config_get("remote.origin.url").await.map(|url| strip_credentials(&url)).filter(|url| !url.is_empty()),
            commit: repo.head().await,
            branch,
            rel,
            dir,
        });
    }
    repos
}

// ---- the idempotency record on the target ----

#[derive(Debug, Default, Serialize, Deserialize)]
struct Record {
    /// Where the project goes, as [`physical`] spells it.
    path: String,
    /// The machine that started the operation; only it continues it.
    #[serde(default)]
    peer: String,
    /// The repository folders this operation created (so a retry may continue in them).
    #[serde(default)]
    created: Vec<String>,
}

fn record_path(data_dir: &Path, operation_id: Uuid) -> PathBuf {
    data_dir.join("provision").join(format!("{operation_id}.json"))
}

fn load_record(data_dir: &Path, operation_id: Uuid) -> Record {
    std::fs::read(record_path(data_dir, operation_id)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn save_record(data_dir: &Path, operation_id: Uuid, record: &Record) -> std::io::Result<()> {
    let path = record_path(data_dir, operation_id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_vec(record).unwrap_or_default())
}

/// The record of `operation_id` for `peer` putting a project in `dest`: a fresh one when there is none, and a
/// refusal when another machine started it or it was for another folder, so a reused id never reaches (or
/// removes) a folder the operation did not make.
fn bound_record(data_dir: &Path, operation_id: Uuid, peer: &str, dest: &Path) -> Result<Record, RpcError> {
    let record = load_record(data_dir, operation_id);
    let here = physical(dest).to_string_lossy().into_owned();
    if record.path.is_empty() && record.created.is_empty() {
        return Ok(Record { path: here, peer: peer.to_string(), created: Vec::new() });
    }
    if record.peer != peer || !path_same(cfg!(windows), Path::new(&record.path), Path::new(&here)) {
        return Err(conflict("That operation was started for another folder. Add the project again."));
    }
    Ok(record)
}

fn conflict(message: impl Into<String>) -> RpcError {
    RpcError::new(codes::CONFLICT, message.into())
}

/// Check out `branch` (or detach) at `commit`, tracking `origin/<branch>` when the remote has it.
async fn check_out(repo: &Repo, branch: Option<&str>, commit: &str) -> Result<(), RpcError> {
    let out = match branch {
        Some(branch) => repo.output(&["checkout", "-q", "-B", branch, commit]).await,
        None => repo.output(&["checkout", "-q", "--detach", commit]).await,
    }
    .map_err(internal)?;
    if !out.success {
        return Err(conflict(format!("Koko could not check out the files: {}", redact(out.stderr.trim()))));
    }
    if let Some(branch) = branch {
        let upstream = format!("origin/{branch}");
        if repo.output(&["rev-parse", "--verify", "-q", &upstream]).await.is_ok_and(|out| out.success) {
            let _ = repo.output(&["branch", "-q", "--set-upstream-to", &upstream, branch]).await;
        }
    }
    Ok(())
}

impl Orchestrator {
    // ---- the source ----

    /// `projects.provision_plan`.
    /// Startup half of the clone intents (#461): remove partial folders of clones this daemon was
    /// stopped in the middle of, keeping any folder a project or group member now uses.
    pub(super) fn sweep_interrupted_clones(&self) {
        let projects = match self.inner.store.projects_list() {
            Ok(projects) => projects,
            Err(error) => {
                tracing::warn!(%error, "interrupted clones were not cleaned up: the project list could not be read");
                return;
            }
        };
        let used: Vec<PathBuf> = projects
            .iter()
            .flat_map(|project| {
                let root = PathBuf::from(&project.path);
                std::iter::once(root.clone()).chain(project.members.iter().map(move |member| root.join(&member.path)))
            })
            .map(|path| simple_canonical(&path))
            .collect();
        for dir in sweep_interrupted_clones(&self.inner.paths.root, |dir| used.contains(&simple_canonical(dir))) {
            tracing::info!(dir = %dir.display(), "removed the partial folder of a clone interrupted by shutdown");
        }
    }

    pub async fn provision_plan(&self, project_id: ProjectId, machine: &str, path: Option<String>) -> Result<ProvisionPlan, RpcError> {
        let hub = self.remote_hub().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "This daemon cannot reach other machines."))?.clone();
        let project = self.inner.store.project_get(project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
        let target = hub.resolve(machine).map_err(|reason| RpcError::new(codes::NOT_FOUND, reason))?;
        let members = hub.members();
        let os_of = |id: &str| members.iter().find(|member| member.id == id).map(|member| member.os.clone()).unwrap_or_default();
        let source = ProvisionMachine { id: hub.self_id(), name: hub.self_name(), os: this_os().into(), online: true };
        let target_view = ProvisionMachine {
            id: target.id.clone(),
            name: target.name.clone(),
            os: os_of(&target.id),
            online: target.online && !target.paused,
        };
        let repos = source_repos(&project).await;
        let mut plan = ProvisionPlan {
            project_id,
            project_name: project.name.clone(),
            kind: project.kind,
            source,
            target: target_view,
            repos: repos
                .iter()
                .map(|repo| ProvisionRepo { path: repo.rel.clone(), remote: repo.identity.remote.clone(), branch: repo.branch.clone() })
                .collect(),
            existing: Vec::new(),
            members: Vec::new(),
            suggested_path: None,
            target_home: None,
            path_check: None,
            env_files: project_env_files(&project).await,
            blocked: None,
        };
        if repos.iter().any(|repo| repo.identity.is_empty() || repo.commit.is_none()) || repos.is_empty() {
            // Git also finds "no commits" in a folder it refuses to open (another user owns it): say that instead.
            for repo in &repos {
                if let koko_git::RepoState::Unsafe(message) = Repo::probe(&repo.dir).await {
                    plan.blocked = Some(message);
                    return Ok(plan);
                }
            }
            // In a group, name the repositories that have nothing yet: the rest of the group is fine.
            let empty: Vec<String> = repos
                .iter()
                .filter(|repo| repo.identity.is_empty() || repo.commit.is_none())
                .map(|repo| project.members.iter().find(|m| m.path == repo.rel).map_or_else(|| repo.rel.clone(), |m| m.name.clone()))
                .collect();
            plan.blocked = Some(if project.kind.is_single() || empty.is_empty() {
                format!(
                    "{} has no git commits here yet, so there is nothing to copy. Commit once, then add it to {}.",
                    project.name, target.name
                )
            } else {
                format!(
                    "{} {} no git commits on this machine yet, so there is nothing to copy. Pull {} from {} remote or commit once, then add it to {}.",
                    empty.join(", "),
                    if empty.len() == 1 { "has" } else { "have" },
                    if empty.len() == 1 { "it" } else { "them" },
                    if empty.len() == 1 { "its" } else { "their" },
                    target.name
                )
            });
            return Ok(plan);
        }
        if let Some(features) = &target.features
            && !features.iter().any(|feature| feature == features::PROVISION_V1)
        {
            plan.blocked = Some(format!("{} needs a newer Koko to add projects. Update it from Settings → Machines.", target.name));
            return Ok(plan);
        }
        // The copy is matched to this project by repository identity. One registered before its first commit has none
        // stored yet, so the clients would never pair the two machines' projects: store it before the copy is made.
        if crate::network::repo_identity::refresh(&self.inner.store, &project).await {
            self.publish_projects();
        }
        if plan.target.online {
            let probe = PeerProvisionProbeParams {
                repos: repos.iter().map(|repo| repo.identity.clone()).collect(),
                members: repos.iter().map(|repo| repo.rel.clone()).collect(),
                kind: project.kind,
                name: project.name.clone(),
                path: path.clone(),
            };
            match hub.call(&target.id, PeerProvisionProbeMethod::NAME, serde_json::to_value(probe).map_err(internal)?).await {
                Ok(value) => {
                    let probe: PeerProvisionProbe = serde_json::from_value(value).map_err(internal)?;
                    if plan.target.os.is_empty() {
                        plan.target.os = probe.os.clone();
                    }
                    plan.existing = probe.existing;
                    plan.members = probe.members;
                    plan.suggested_path = Some(probe.suggested_path);
                    plan.target_home = probe.home;
                    plan.path_check = Some(probe.path_check);
                    return Ok(plan);
                }
                Err(CallFailure::Remote(error)) if error.code == codes::METHOD_NOT_FOUND => {
                    plan.blocked = Some(format!("{} needs a newer Koko to add projects. Update it from Settings → Machines.", target.name));
                    return Ok(plan);
                }
                Err(CallFailure::Remote(error)) => return Err(error),
                Err(_) => plan.target.online = false,
            }
        }
        // Offline: the target proposes and checks the folder when the work reaches it.
        plan.path_check = Some(PathCheck {
            state: PathState::Unknown,
            path: path.unwrap_or_default(),
            message: format!("{} is offline · it checks the folder when it returns", target.name),
        });
        Ok(plan)
    }

    /// `projects.provision` and the agent path: queue the work for `target`. A repeated operation id returns the first item.
    pub async fn provision_enqueue(
        &self,
        project: &Project,
        target: &RemoteTarget,
        choice: ProvisionChoice,
        operation_id: Uuid,
        origin: Option<Origin>,
    ) -> Result<OutboxItem, RpcError> {
        let hub = self.remote_hub().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "This daemon cannot reach other machines."))?.clone();
        if let Some(existing) = self.inner.store.outbox_get_by_operation(operation_id).map_err(internal)? {
            if existing.kind != OutboxKind::Provision {
                return Err(conflict("operation_id already belongs to other work. Use a fresh one."));
            }
            return Ok(existing);
        }
        // Agents provision without a plan, so the identity the clients pair the copy by is stored here too.
        if crate::network::repo_identity::refresh(&self.inner.store, project).await {
            self.publish_projects();
        }
        let env_files = match choice.env_files {
            Some(files) => {
                for file in &files {
                    if safe_relative(file).is_none_or(|path| path.as_os_str().is_empty()) {
                        return Err(RpcError::invalid_params(format!("{file} is not a path inside the project.")));
                    }
                }
                files
            }
            None => project_env_files(project).await.into_iter().filter(|file| file.selected).map(|file| file.path).collect(),
        };
        let request = ProvisionRequest {
            operation_id,
            project_id: project.id,
            project_name: project.name.clone(),
            path: choice.path.map(|path| path.trim().to_string()).filter(|path| !path.is_empty()),
            env_files,
        };
        let now = Utc::now();
        let item = OutboxItem {
            id: Uuid::now_v7(),
            operation_id,
            target: target.id.clone(),
            kind: OutboxKind::Provision,
            payload: serde_json::to_value(&request).map_err(internal)?,
            origin,
            state: OutboxState::Queued,
            attempts: 0,
            next_attempt_at: None,
            last_error: None,
            result: None,
            created_at: now,
            expires_at: now + chrono::Duration::days(self.outbox_expiry_days()),
            updated_at: now,
        };
        let item = self.inner.store.outbox_insert(&item).map_err(internal)?;
        hub.kick();
        Ok(item)
    }

    /// A fork or move the user sent to a machine without the repository: queue the provisioning first; the fork or move waits for it.
    pub(crate) async fn provision_before(
        &self,
        thread: &Thread,
        target: &RemoteTarget,
        choice: ProvisionChoice,
        operation_id: Uuid,
    ) -> Result<OutboxItem, RpcError> {
        let project = self.inner.store.project_get(thread.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
        self.provision_enqueue(&project, target, choice, super::derived_operation_id(operation_id, 0x9c), None).await
    }

    #[allow(clippy::too_many_arguments)]
    /// The agent path: before a delegation, fork or move goes to `target`, make sure it has the thread's project.
    pub(super) async fn provision_for_agent(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        target: &RemoteTarget,
        then: &str,
        reason: Option<String>,
        requested_path: Option<String>,
        operation_id: Uuid,
    ) -> Result<AgentProvision> {
        if !target.online || target.paused {
            return Ok(AgentProvision::NotNeeded);
        }
        let Some(project) = self.inner.store.project_get(thread.project_id)? else { return Ok(AgentProvision::NotNeeded) };
        // A queued provisioning for this target already covers it; the work waits for it.
        if let Some(existing) = self.inner.store.outbox_get_by_operation(operation_id)?.filter(|item| item.kind == OutboxKind::Provision) {
            return Ok(queued(existing, target, &project, None, Vec::new(), "earlier"));
        }
        let requested_path = requested_path.map(|path| path.trim().to_string()).filter(|path| !path.is_empty());
        let plan = self.provision_plan(project.id, &target.id, requested_path.clone()).await.map_err(|error| anyhow!(error.message))?;
        if !plan.existing.is_empty() || plan.blocked.is_some() || !plan.target.online {
            return Ok(AgentProvision::NotNeeded);
        }
        // A folder the agent named is checked by the target like one typed in the sheet; a refused one fails, never falls back.
        if let Some(asked) = &requested_path
            && let Some(check) = plan.path_check.as_ref().filter(|check| !matches!(check.state, PathState::Free | PathState::SameRepo))
        {
            bail!(
                "{} cannot take the project at {asked}: {}. Pass another path, or leave it out to use the proposed folder.",
                target.name,
                check.message
            );
        }
        if self.inner.store.outbox_provision_pending(&target.id)? {
            return Ok(AgentProvision::NotNeeded);
        }
        let default_path = plan
            .path_check
            .as_ref()
            .filter(|check| matches!(check.state, PathState::Free | PathState::SameRepo))
            .map(|check| check.path.clone())
            .or_else(|| plan.suggested_path.clone());
        let default_env: Vec<String> = plan.env_files.iter().filter(|file| file.selected).map(|file| file.path.clone()).collect();
        let origin = Some(Origin {
            machine_id: self.remote_hub().map(|hub| hub.self_id()).unwrap_or_default(),
            machine_name: self.remote_hub().map(|hub| hub.self_name()).unwrap_or_default(),
            thread_id: Some(thread.id),
            operation_id,
            kind: OriginKind::Delegation { task_id: operation_id.to_string() },
            permission_cap: thread.permission_mode,
            hops: Vec::new(),
        });

        if thread.permission_mode == PermissionMode::FullAccess && default_path.is_some() {
            let choice = ProvisionChoice { path: default_path.clone(), env_files: Some(default_env.clone()) };
            let item =
                self.provision_enqueue(&project, target, choice, operation_id, origin).await.map_err(|error| anyhow!(error.message))?;
            return Ok(queued(item, target, &project, default_path, default_env, "full_access"));
        }

        let input = ProvisionCardInput { plan: plan.clone(), then: then.to_string(), reason, operation_id };
        let summary = format!("Add {} to {}", project.name, target.name);
        let key = format!("provision:{operation_id}");
        let (card, answer) = self
            .ask_daemon_approval_within(
                thread.id,
                turn_id,
                live,
                key,
                PROJECT_PROVISION_TOOL,
                serde_json::to_value(&input)?,
                summary,
                Some(operation_id),
                CARD_WAIT,
            )
            .await?;
        let decision = match answer {
            DaemonAnswer::Decided(decision) => Some(decision),
            DaemonAnswer::TurnEnded => None,
            DaemonAnswer::Pending => self.close_unanswered_secret_card(thread.id, turn_id, live, card).await?,
        };
        let declined = || {
            anyhow!("The user chose not to add {} to {}. Do the work on this machine instead, or ask the user.", project.name, target.name)
        };
        // A card that ended without the user (timed out, turn ended) is not a choice not to add.
        if let Some(ApprovalDecision::Deny { reason }) = &decision
            && let Some(message) = koko_drivers::approval_end_message(reason.as_deref())
        {
            return Err(anyhow!("{message} Do the work on this machine instead, or ask the user."));
        }
        if decision.is_none() {
            // Timed out or the turn ended: either way nobody answered, and
            // which one is not distinguishable here.
            return Err(anyhow!(
                "The approval ended before the user answered. The tool did not run. Do the work on this machine instead, or ask the user."
            ));
        }
        let Some(ApprovalDecision::Submit { response }) = decision else { return Err(declined()) };
        let path = response.get("path").and_then(Value::as_str).map(str::to_string).or(default_path);
        let env_files: Vec<String> = response
            .get("env_files")
            .and_then(Value::as_array)
            .map(|files| files.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or(default_env);
        let choice = ProvisionChoice { path: path.clone(), env_files: Some(env_files.clone()) };
        let item = self.provision_enqueue(&project, target, choice, operation_id, origin).await.map_err(|error| anyhow!(error.message))?;
        Ok(queued(item, target, &project, path, env_files, "user"))
    }

    /// `koko_project_add_to_machine`: the agent asks for the thread's project on another machine.
    pub(super) async fn execute_add_to_machine(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        arguments: Value,
    ) -> Result<Value> {
        #[derive(Deserialize)]
        struct Args {
            machine: String,
            #[serde(default)]
            path: Option<String>,
            #[serde(default)]
            reason: Option<String>,
            #[serde(default)]
            request_key: Option<String>,
        }
        let args: Args = serde_json::from_value(arguments)
            .map_err(|error| anyhow!("Invalid arguments for {ADD_TOOL}: {error}. Pass machine (a name from koko_agent_capabilities)."))?;
        let hub = self.remote_hub().ok_or_else(|| anyhow!("This daemon cannot reach other machines."))?.clone();
        let target = hub.resolve(&args.machine).map_err(|reason| anyhow!(reason))?;
        if !target.online || target.paused {
            bail!(
                "{} is offline, so Koko cannot check its folders now. Ask the user to add the project from its menu (Add to another machine…).",
                target.name
            );
        }
        let key = args.request_key.unwrap_or_else(|| format!("{}:{}", thread.id, target.id));
        let digest = <sha2::Sha256 as sha2::Digest>::digest(format!("koko-provision-add\0{key}").as_bytes());
        let operation_id = Uuid::from_slice(&digest[..16]).unwrap_or_else(|_| Uuid::now_v7());
        match self.provision_for_agent(thread, turn_id, live, &target, "add", args.reason, args.path, operation_id).await? {
            AgentProvision::NotNeeded => {
                let project = self.inner.store.project_get(thread.project_id)?.map(|project| project.name).unwrap_or_default();
                Ok(json!({ "status": "already_there", "machine": target.name, "project": project }))
            }
            queued @ AgentProvision::Queued { .. } => {
                let mut note = queued.note().unwrap_or(Value::Null);
                if let Some(object) = note.as_object_mut() {
                    object.insert("status".into(), json!("queued"));
                    object.insert(
                        "note".into(),
                        json!("Koko is adding the project there now. Delegate to that machine as usual; the work waits until it is ready."),
                    );
                }
                Ok(note)
            }
        }
    }

    /// Wait for provisioning, including an acknowledgement that overtook a missing-checkout reply.
    pub(crate) fn remote_refusal(&self, item: &OutboxItem, error: &RpcError) -> Delivery {
        let needs_project = error.data.as_ref().and_then(|data| data.get("needs")).and_then(Value::as_str) == Some(NEEDS_PROJECT);
        if needs_project {
            let name = self.machine_name(&item.target);
            // Provision and delegation are delivered concurrently. The target can reject the
            // delegation before registering the clone, yet its reply can arrive after provisioning
            // settled. Retry that stale refusal once; the next claim gets a later updated_at.
            if self.inner.store.outbox_provision_pending(&item.target).unwrap_or(false)
                || self.inner.store.outbox_provision_completed_since(&item.target, item.updated_at).unwrap_or(false)
            {
                return Delivery::Retry(format!("Waiting for the project to be added to {name}"));
            }
            return Delivery::Failed(error.message.clone());
        }
        remote_error_delivery(error)
    }

    /// A provisioning settled: the work that waited for it goes now (or fails with the reason).
    pub(crate) fn provision_settled(&self, item: &OutboxItem) {
        if !item.state.is_settled() {
            return;
        }
        if let Ok(count) = self.inner.store.outbox_wake_waiting(&item.target)
            && count > 0
            && let Some(hub) = self.remote_hub()
        {
            hub.kick();
        }
    }

    // ---- the target ----

    /// The projects of this machine that already are `repos`.
    async fn provision_existing(
        &self,
        repos: &[RepoIdentity],
        members: &[String],
        kind: ProjectKind,
    ) -> Result<Vec<ProvisionExisting>, RpcError> {
        let view = |project: &Project| ProvisionExisting { project_id: project.id, name: project.name.clone(), path: project.path.clone() };
        if kind == ProjectKind::Group {
            let named: Vec<GroupRepo> = repos
                .iter()
                .zip(members.iter().chain(std::iter::repeat(&String::new())))
                .map(|(repo, name)| GroupRepo { name: name.clone(), repo: repo.clone() })
                .collect();
            if let Ok(candidate) = self.match_group(&named, None, None, "", super::group_transfer::MatchFor::Work).await {
                return Ok(vec![view(&candidate.project)]);
            }
            return Ok(Vec::new());
        }
        let Some(primary) = repos.first() else { return Ok(Vec::new()) };
        let mut found = Vec::new();
        for project in
            self.inner.store.projects_list().map_err(internal)?.into_iter().filter(|project| project.kind.is_single() && project.is_git)
        {
            let identity = match &project.repo {
                Some(identity) if !identity.is_empty() => identity.clone(),
                _ => git_transfer::identity_of(Path::new(&project.path)).await,
            };
            if git_transfer::same_repo(primary, &identity) {
                found.push(view(&project));
            }
        }
        Ok(found)
    }

    /// `peer.provision.probe`.
    pub(crate) async fn serve_provision_probe(&self, params: PeerProvisionProbeParams) -> Result<PeerProvisionProbe, RpcError> {
        let data_dir = self.inner.paths.root.clone();
        let existing = self.provision_existing(&params.repos, &params.members, params.kind).await?;
        let projects = self.inner.store.projects_list().map_err(internal)?;
        let parent =
            projects_parent(&projects, &data_dir).ok_or_else(|| conflict("This machine has no home folder to propose a folder in."))?;
        let base = folder_name(&params.name);
        // Reuse the closest group whose repositories are a subset of the source. Pair by identity,
        // not folder name, so a local rename never causes a second checkout of an existing member.
        let candidates = if params.kind == ProjectKind::Group { self.group_candidates().await? } else { Vec::new() };
        let partial = candidates
            .iter()
            .filter(|candidate| {
                !candidate.members.is_empty()
                    && candidate.members.iter().all(|member| params.repos.iter().any(|repo| git_transfer::same_repo(repo, &member.repo)))
            })
            .max_by_key(|candidate| candidate.members.len());
        let reuse = existing.first().map(|project| project.path.clone()).or_else(|| partial.map(|c| c.project.path.clone()));
        // A reused project may be stored in the verbatim `\\?\` form (a group added on Windows); people are shown the plain one.
        let mut suggested = reuse.as_ref().map(|path| koko_git::simplify_path(Path::new(path))).unwrap_or_else(|| parent.join(&base));
        if reuse.is_none() {
            for n in 2..50 {
                let check = check_path(&suggested, &params.repos, &params.members, &params.name).await;
                if check.state != PathState::NotEmpty {
                    break;
                }
                suggested = parent.join(format!("{base}-{n}"));
            }
        }
        let asked = params.path.as_deref().map(str::trim).filter(|path| !path.is_empty());
        let raw = asked.map(str::to_string).unwrap_or_else(|| suggested.to_string_lossy().into_owned());
        let mut members = Vec::new();
        let path_check = match resolve_destination(&raw, &data_dir) {
            Ok(dest) => {
                let candidate =
                    candidates.iter().find(|c| path_same(cfg!(windows), &physical(Path::new(&c.project.path)), &physical(&dest)));
                let mut used = Vec::new();
                if params.kind == ProjectKind::Group {
                    for (repo, rel) in params.repos.iter().zip(&params.members) {
                        let matched = candidate
                            .and_then(|c| c.members.iter().find(|m| !used.contains(&m.path) && git_transfer::same_repo(repo, &m.repo)));
                        let target_path = matched.map_or_else(|| rel.clone(), |m| m.path.clone());
                        used.push(target_path.clone());
                        let present = match safe_relative(&target_path).and_then(|part| inside(&dest, &part).ok()) {
                            Some(dir) if dir.join(".git").exists() => git_transfer::same_repo(repo, &git_transfer::identity_of(&dir).await),
                            _ => false,
                        };
                        members.push(ProvisionMember { path: rel.clone(), target_path, present });
                    }
                }
                let rels =
                    if members.is_empty() { params.members.clone() } else { members.iter().map(|m| m.target_path.clone()).collect() };
                if rels.iter().enumerate().any(|(i, rel)| rels[..i].contains(rel)) {
                    PathCheck {
                        state: PathState::NotEmpty,
                        path: raw,
                        message: "A missing repository's name is already used here. Choose another folder.".into(),
                    }
                } else {
                    check_path(&dest, &params.repos, &rels, &params.name).await
                }
            }
            Err(message) => PathCheck { state: PathState::Forbidden, path: raw, message },
        };
        Ok(PeerProvisionProbe {
            os: this_os().into(),
            home: home_dir().map(|home| home.to_string_lossy().into_owned()),
            existing,
            members,
            suggested_path: suggested.to_string_lossy().into_owned(),
            path_check,
        })
    }

    /// `peer.provision.prepare`: make the repository folder exist, cloning it from its remote when possible.
    pub(crate) async fn serve_provision_prepare(
        &self,
        peer: &str,
        params: PeerProvisionPrepareParams,
    ) -> Result<PeerProvisionPrepareResult, RpcError> {
        let data_dir = self.inner.paths.root.clone();
        let dest = resolve_destination(&params.path, &data_dir).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        let rel = safe_relative(&params.rel).ok_or_else(|| RpcError::invalid_params("rel must be a folder inside the project"))?;
        let dir = inside(&dest, &rel).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        let shown = dir.to_string_lossy().into_owned();
        let mut record = bound_record(&data_dir, params.operation_id, peer, &dest)?;
        save_record(&data_dir, params.operation_id, &record).map_err(internal)?;
        let ours = record.created.contains(&params.rel);
        if !ours && dir.exists() && !(dir.is_dir() && is_empty_dir(&dir)) {
            if dir.is_dir() && git_transfer::same_repo(&params.repo, &git_transfer::identity_of(&dir).await) {
                // The user's own checkout: used as it is, never checked out or changed.
                return Ok(PeerProvisionPrepareResult {
                    state: PrepareState::Existing,
                    path: shown,
                    full: false,
                    cloned: false,
                    clone_error: None,
                });
            }
            return Err(conflict(format!("{shown} already holds other files. Choose an empty or new folder.")));
        }
        if !ours {
            record.created.push(params.rel.clone());
            save_record(&data_dir, params.operation_id, &record).map_err(internal)?;
        }
        let repo = Repo::new(&dir);
        let mut cloned = false;
        let mut clone_error = None;
        if !dir.join(".git").exists() {
            // A folder this operation made and that holds no repository yet: start it again.
            if dir.exists() {
                let _ = std::fs::remove_dir_all(&dir);
            }
            let parent = dir.parent().ok_or_else(|| conflict("That folder has no parent."))?.to_path_buf();
            std::fs::create_dir_all(&parent).map_err(|error| conflict(format!("Koko could not create {}: {error}", parent.display())))?;
            if let Some(url) = params.remote_url.as_deref() {
                match clone_remote(&dir, url).await {
                    Ok(()) => cloned = true,
                    Err(error) => clone_error = Some(error),
                }
            }
            if !cloned {
                std::fs::create_dir_all(&dir).map_err(|error| conflict(format!("Koko could not create {shown}: {error}")))?;
                let init = repo.output(&["init", "-q"]).await.map_err(internal)?;
                if !init.success {
                    return Err(conflict(format!("Koko could not start a repository in {shown}: {}", init.stderr.trim())));
                }
            }
        }
        if git_transfer::has_commit(&repo, &params.commit).await {
            check_out(&repo, params.branch.as_deref(), &params.commit).await?;
            return Ok(PeerProvisionPrepareResult { state: PrepareState::Ready, path: shown, full: false, cloned, clone_error });
        }
        // A repository with no commits needs everything; a clone only what its remote lacks.
        let full = repo.head().await.is_none() && !cloned;
        Ok(PeerProvisionPrepareResult { state: PrepareState::NeedsBundle, path: shown, full, cloned, clone_error })
    }

    /// `peer.provision.chunk`.
    pub(crate) fn serve_provision_chunk(&self, params: PeerGitBundleParams) -> Result<PeerGitBundleResult, RpcError> {
        use base64::Engine;
        let data = base64::engine::general_purpose::STANDARD
            .decode(params.data.as_bytes())
            .map_err(|error| RpcError::invalid_params(format!("the chunk is not base64: {error}")))?;
        let path = git_transfer::staged_path(&self.inner.paths.root, params.operation_id);
        let received = git_transfer::append_chunk_within(&path, params.offset, params.total, &data, MAX_PROVISION_BUNDLE_BYTES)
            .map_err(|error| RpcError::invalid_params(format!("{error:#}")))?;
        Ok(PeerGitBundleResult { received })
    }

    /// `peer.provision.import`: import the staged bundle into a folder `prepare` made, and check it out.
    pub(crate) async fn serve_provision_import(
        &self,
        peer: &str,
        params: PeerProvisionImportParams,
    ) -> Result<PeerProvisionPrepareResult, RpcError> {
        let data_dir = self.inner.paths.root.clone();
        let dest = resolve_destination(&params.path, &data_dir).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        let rel = safe_relative(&params.rel).ok_or_else(|| RpcError::invalid_params("rel must be a folder inside the project"))?;
        let dir = inside(&dest, &rel).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        let record = bound_record(&data_dir, params.operation_id, peer, &dest)?;
        if !record.created.contains(&params.rel) {
            return Err(conflict("Koko did not make that folder for this operation, so it does not import into it."));
        }
        let staged = git_transfer::staged_path(&data_dir, params.transfer_id);
        let file =
            git_transfer::describe(&staged).map_err(|_| RpcError::new(codes::NOT_FOUND, "no bundle was staged for this transfer"))?;
        if file.size != params.total || file.sha256 != params.sha256 {
            return Err(conflict("the staged bundle is incomplete or damaged; send it again"));
        }
        let repo = Repo::new(&dir);
        let imported = git_transfer::import_bundle(&repo, &staged, params.transfer_id, &params.commit).await;
        let _ = std::fs::remove_file(&staged);
        match imported {
            Ok(_) => {}
            Err(git_transfer::ImportError::MissingBase(detail)) => {
                return Err(conflict(format!("the checkout lacks the commits this bundle builds on: {detail}"))
                    .with_data(json!({ "needs": "full_bundle" })));
            }
            Err(git_transfer::ImportError::Other(error)) => return Err(conflict(format!("{error:#}"))),
        }
        check_out(&repo, params.branch.as_deref(), &params.commit).await?;
        let _ = repo.delete_ref(&git_transfer::incoming_ref(params.transfer_id)).await;
        if let Some(url) = params.remote_url.as_deref()
            && repo.config_get("remote.origin.url").await.is_none()
        {
            let _ = repo.output(&["remote", "add", "origin", url]).await;
        }
        Ok(PeerProvisionPrepareResult {
            state: PrepareState::Ready,
            path: dir.to_string_lossy().into_owned(),
            full: false,
            cloned: false,
            clone_error: None,
        })
    }

    /// `peer.provision.finish` (the env files already opened): write them and register the project.
    pub(crate) async fn serve_provision_finish(
        &self,
        peer: &str,
        params: &PeerProvisionFinishParams,
        env_files: Vec<(String, Vec<u8>)>,
    ) -> Result<ProvisionResult, RpcError> {
        let data_dir = self.inner.paths.root.clone();
        let dest = resolve_destination(&params.path, &data_dir).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        if !dest.is_dir() {
            return Err(conflict(format!("{} does not exist yet; add the project again.", dest.display())));
        }
        bound_record(&data_dir, params.operation_id, peer, &dest)?;
        let (written, kept) = write_env_files(&dest, env_files)?;
        let path = dest.to_string_lossy().into_owned();
        let project = if params.kind == ProjectKind::Group {
            for member in &params.members {
                let rel = safe_relative(member).ok_or_else(|| RpcError::invalid_params("invalid group member"))?;
                inside(&dest, &rel).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
            }
            let mut project = self.add_group_project(path, Some(params.name.clone()), None, params.members.clone())?;
            let mut members: Vec<String> = project.members.iter().map(|m| m.path.clone()).collect();
            for member in &params.members {
                if !members.contains(member) {
                    members.push(member.clone());
                }
            }
            if let Some(members) = self.apply_group_update(&mut project, Some(members), None, None)? {
                self.inner.store.project_set_members(project.id, &members).map_err(internal)?;
                self.inner.store.project_update(&project).map_err(internal)?;
                self.publish_projects();
                self.spawn_repo_identity(project.id);
            }
            project
        } else {
            self.add_project(path, Some(params.name.clone()), None).map_err(|error| conflict(format!("{error:#}")))?
        };
        tracing::info!(project_id = %project.id, written = written.len(), kept = kept.len(), "a project was added to this machine from another one");
        Ok(ProvisionResult { project, env_written: written, env_kept: kept, cloned_from_remote: params.cloned_from_remote })
    }
}

/// Write the opened env files into `dest`, keeping any that are already there. Returns (written, kept).
fn write_env_files(dest: &Path, env_files: Vec<(String, Vec<u8>)>) -> Result<(Vec<String>, Vec<String>), RpcError> {
    let (mut written, mut kept) = (Vec::new(), Vec::new());
    for (rel, contents) in env_files {
        let Some(part) = safe_relative(&rel).filter(|part| !part.as_os_str().is_empty()) else {
            return Err(RpcError::invalid_params(format!("{rel} is not a path inside the project.")));
        };
        if !part.file_name().is_some_and(|name| is_env_name(&name.to_string_lossy())) {
            return Err(RpcError::new(codes::FORBIDDEN, format!("{rel} is not an env file, so Koko does not write it.")));
        }
        // Its folders must not lead out of the project (a link the repository checked out, say).
        inside(dest, part.parent().unwrap_or(Path::new(""))).map_err(|message| RpcError::new(codes::FORBIDDEN, message))?;
        let path = dest.join(&part);
        if std::fs::symlink_metadata(&path).is_ok() {
            kept.push(rel);
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| conflict(format!("Koko could not create the folder for {rel}: {error}")))?;
        }
        write_private(&path, &contents).map_err(|error| conflict(format!("Koko could not write {rel}: {error}")))?;
        written.push(rel);
    }
    Ok((written, kept))
}

/// A new file only its owner reads (never one that exists): 0600, or an owner-only ACL on Windows set
/// before anything is written to it.
fn write_private(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    #[cfg(windows)]
    if let Err(error) = crate::network::keys::restrict_to_current_user(path) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    file.write_all(contents)?;
    file.flush()
}

fn queued(
    item: OutboxItem,
    target: &RemoteTarget,
    project: &Project,
    path: Option<String>,
    env_files: Vec<String>,
    approved_by: &'static str,
) -> AgentProvision {
    AgentProvision::Queued {
        item: Box::new(item),
        target_name: target.name.clone(),
        project_name: project.name.clone(),
        path,
        env_files,
        approved_by,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clone_failures_are_classified_for_the_person() {
        assert_eq!(classify_clone_failure("fatal: could not resolve host: example.invalid"), CloneFailureKind::Network);
        assert_eq!(classify_clone_failure("fatal: Authentication failed for 'https://host/repo'"), CloneFailureKind::Authentication);
        assert_eq!(classify_clone_failure("remote: Repository not found."), CloneFailureKind::NotFound);
        assert_eq!(classify_clone_failure("fatal: write error: No space left on device"), CloneFailureKind::Disk);
        assert_eq!(classify_clone_failure("fatal: something else"), CloneFailureKind::Other);
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    #[tokio::test]
    async fn shallow_clone_reports_progress_and_cancel_cleans_up() {
        let root = std::env::temp_dir().join(format!("koko-clone-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let origin = root.join("origin");
        std::fs::create_dir_all(&origin).unwrap();
        git_ok(&origin, &["init", "-q", "-b", "main"]);
        git_ok(&origin, &["config", "user.email", "t@example.com"]);
        git_ok(&origin, &["config", "user.name", "T"]);
        for index in 0..30 {
            std::fs::write(origin.join(format!("file-{index}.txt")), "x".repeat(2048)).unwrap();
        }
        git_ok(&origin, &["add", "-A"]);
        git_ok(&origin, &["commit", "-q", "-m", "one"]);
        std::fs::write(origin.join("later.txt"), "later").unwrap();
        git_ok(&origin, &["add", "-A"]);
        git_ok(&origin, &["commit", "-q", "-m", "two"]);
        let url = format!("file://{}", origin.display());

        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let into = seen.clone();
        let progress: koko_git::CheckoutProgressCallback = Arc::new(move |report| into.lock().unwrap().push(report));
        let shallow_dir = root.join("shallow");
        clone_remote_with(&shallow_dir, &url, CloneOptions { shallow: true, progress: Some(progress), ..Default::default() })
            .await
            .unwrap();
        assert!(shallow_dir.join(".git/shallow").exists(), "shallow clone is shallow");
        assert!(shallow_dir.join("later.txt").exists(), "shallow clone is usable");
        assert!(!seen.lock().unwrap().is_empty(), "progress streamed: {:?}", seen.lock().unwrap());

        // Cancelled before it starts: no partial folder, classed cancelled.
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(true);
        let cancelled_dir = root.join("cancelled");
        let failure =
            clone_remote_with(&cancelled_dir, &url, CloneOptions { cancel: Some(cancel_rx), ..Default::default() }).await.unwrap_err();
        assert_eq!(failure.kind, CloneFailureKind::Cancelled);
        assert!(!cancelled_dir.exists(), "cancel removes the partial folder");
        drop(cancel_tx);

        // A folder the clone did not create is never removed on failure.
        let kept = root.join("kept");
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::write(kept.join("mine.txt"), "mine").unwrap();
        assert!(clone_remote_with(&kept, &url, CloneOptions::default()).await.is_err());
        assert!(kept.join("mine.txt").exists(), "pre-existing folder kept");

        // A recorded clone leaves no record once it finishes, either way (#461).
        let data = root.join("data");
        let recorded = root.join("recorded");
        clone_remote_with(&recorded, &url, CloneOptions { data_dir: Some(data.clone()), ..Default::default() }).await.unwrap();
        let (_cancel_tx, cancel_rx) = tokio::sync::watch::channel(true);
        let options = CloneOptions { data_dir: Some(data.clone()), cancel: Some(cancel_rx), ..Default::default() };
        assert!(clone_remote_with(&root.join("recorded-cancelled"), &url, options).await.is_err());
        let records = |data: &Path| std::fs::read_dir(data.join(CLONE_INTENTS)).map(|entries| entries.count()).unwrap_or(0);
        assert_eq!(records(&data), 0, "finished clones remove their record");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn startup_removes_only_folders_of_clones_that_never_finished() {
        let root = scratch();
        let data = root.join("data");
        // Stopped mid-clone: the record and a partial folder are left behind.
        let partial = root.join("partial");
        std::fs::create_dir_all(partial.join(".git")).unwrap();
        write_clone_intent(&data, &partial).unwrap();
        // A record whose folder became a project (its removal failed after a finished clone) keeps the folder.
        let registered = root.join("registered");
        std::fs::create_dir_all(&registered).unwrap();
        std::fs::write(registered.join("work.txt"), "work").unwrap();
        write_clone_intent(&data, &registered).unwrap();
        // A record whose folder is already gone just goes.
        write_clone_intent(&data, &root.join("gone")).unwrap();
        // A link at the recorded place is never followed into what it points at.
        let target = root.join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("keep.txt"), "keep").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, root.join("link")).unwrap();
            write_clone_intent(&data, &root.join("link")).unwrap();
        }

        let removed = sweep_interrupted_clones(&data, |dir| dir == registered);
        assert_eq!(removed, vec![partial.clone()]);
        assert!(!partial.exists());
        assert!(registered.join("work.txt").exists());
        assert!(target.join("keep.txt").exists());
        let left: Vec<_> = std::fs::read_dir(data.join(CLONE_INTENTS)).unwrap().flatten().collect();
        assert!(left.is_empty(), "every record settles: {left:?}");
        assert!(sweep_interrupted_clones(&data, |_| false).is_empty(), "a second start finds nothing");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_paths_compare_without_case_or_the_verbatim_prefix() {
        let simple = |text: &str| koko_git::simplify_path(Path::new(text));
        // What `canonicalize` gives for the data folder must match the way people spell a project path.
        let data = simple(r"\\?\D:\koko\network-test");
        assert!(path_starts(true, &simple(r"d:\Koko\Network-Test\x"), &data));
        assert!(path_starts(true, &data, &simple(r"D:\koko")), "a folder that holds the data folder");
        assert!(!path_starts(true, &simple(r"D:\koko\network-tests\x"), &data), "a sibling with the same prefix");
        assert!(path_same(true, &simple(r"\\?\D:\Work"), &simple(r"d:\work")));
        // Spelled with `/`, with the prefix, or with a trailing separator, a system folder is still one.
        let system = Path::new(r"C:\ProgramData");
        for spelled in ["C:/ProgramData/new", r"\\?\C:\ProgramData\new", r"c:\programdata\", "C:/PROGRAMDATA"] {
            assert!(path_starts(true, Path::new(spelled), system), "{spelled}");
        }
        assert!(path_same(true, Path::new("D:/work/"), Path::new(r"\\?\d:\Work")));
    }

    /// A scratch folder outside the system folders the destination check refuses (`/var` holds the macOS temp folder).
    #[cfg(unix)]
    fn scratch() -> PathBuf {
        let base = std::env::var_os("CARGO_TARGET_TMPDIR").map(PathBuf::from).unwrap_or_else(|| std::env::current_dir().unwrap());
        let dir = base.join(format!("koko-provision-links-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn new_folders_are_checked_where_their_links_lead() {
        let root = scratch();
        let data = root.join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(root.join("projects")).unwrap();
        std::os::unix::fs::symlink(&data, root.join("projects/link")).unwrap();
        let through = root.join("projects/link/new-project");
        let refused = resolve_destination(&through.to_string_lossy(), &data).unwrap_err();
        assert!(refused.contains("data folder"), "{refused}");
        assert!(resolve_destination(&root.join("projects/new-project").to_string_lossy(), &data).is_ok());
        std::fs::remove_dir_all(&root).ok();
    }

    #[cfg(unix)]
    #[test]
    fn env_files_never_go_through_a_link_out_of_the_project() {
        let root = scratch();
        let (project, outside) = (root.join("project"), root.join("outside"));
        std::fs::create_dir_all(project.join("apps/web")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join(".env"), "OUTSIDE=1\n").unwrap();
        std::os::unix::fs::symlink(&outside, project.join("config")).unwrap();
        // The source never reads a file through a linked folder.
        assert!(inside(&project, Path::new("config/.env")).is_err());
        assert_eq!(inside(&project, Path::new("apps/web/.env")).unwrap(), project.join("apps/web/.env"));
        assert_eq!(inside(&project, Path::new("")).unwrap(), project);
        assert_eq!(inside(&project, Path::new("new/deeper/.env")).unwrap(), project.join("new/deeper/.env"));
        // The target never writes one there: not beside an existing file, and not as a new one.
        std::fs::remove_file(outside.join(".env")).unwrap();
        let refused = write_env_files(&project, vec![("config/.env".into(), b"A=1\n".to_vec())]);
        assert!(refused.is_err());
        assert!(!outside.join(".env").exists(), "nothing was written outside the project");
        let refused = write_env_files(&project, vec![("config/deeper/.envrc".into(), b"A=1\n".to_vec())]);
        assert!(refused.is_err());
        assert!(!outside.join("deeper").exists());
        let (written, kept) = write_env_files(&project, vec![("apps/web/.env".into(), b"A=1\n".to_vec())]).unwrap();
        assert_eq!((written, kept), (vec!["apps/web/.env".to_string()], Vec::new()));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(project.join("apps/web/.env")).unwrap().permissions().mode() & 0o777, 0o600);
        // A project folder that is itself a link is fine: only links below it lead out.
        std::os::unix::fs::symlink(&project, root.join("alias")).unwrap();
        assert!(inside(&root.join("alias"), Path::new("apps/web/.env")).is_ok());
        std::fs::remove_dir_all(&root).ok();
    }

    #[cfg(windows)]
    #[test]
    fn env_files_get_an_owner_only_acl_on_windows() {
        let dir = std::env::temp_dir().join(format!("koko-provision-acl-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        // A folder everyone may read, whose files inherit that.
        let icacls = |args: &[&str]| {
            let out = std::process::Command::new("icacls").arg(&dir).args(args).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
        };
        icacls(&["/grant", "*S-1-1-0:(OI)(CI)R"]);
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, "x").unwrap();
        let sids = |path: &Path| {
            let out = std::process::Command::new("powershell")
                // Let Windows PowerShell load its own Security module, even under pwsh.
                .env_remove("PSModulePath")
                .env("KOKO_TEST_ACL_PATH", path)
                .args(["-NoProfile", "-NonInteractive", "-Command"])
                .arg("$ErrorActionPreference = 'Stop'; (Get-Acl -LiteralPath $env:KOKO_TEST_ACL_PATH).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }")
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        assert!(sids(&plain).contains("S-1-1-0"), "the folder passes Everyone on: {}", sids(&plain));
        let env = dir.join(".env");
        write_private(&env, b"SECRET=1\n").unwrap();
        let granted = sids(&env);
        assert!(!granted.contains("S-1-1-0"), "{granted}");
        assert_eq!(granted.lines().filter(|line| !line.trim().is_empty()).count(), 1, "only the owner: {granted}");
        assert_eq!(std::fs::read_to_string(&env).unwrap(), "SECRET=1\n");
        assert!(write_private(&env, b"OTHER=1\n").is_err(), "never overwrites");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn the_proposed_folder_never_lands_inside_the_data_folder_on_windows() {
        let data = std::env::temp_dir().join(format!("koko-provision-data-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&data).unwrap();
        let verbatim = std::fs::canonicalize(&data).unwrap();
        assert!(verbatim.to_string_lossy().starts_with(r"\\?\"), "canonicalize adds the prefix");
        assert!(resolve_destination(&data.join("x").to_string_lossy(), &data).is_err(), "inside the data folder");
        assert!(resolve_destination(&data.to_string_lossy().to_uppercase(), &data).is_err(), "different case");
        let project = |path: &Path| {
            let now = Utc::now();
            Project {
                repo: None,
                repos: Vec::new(),
                id: Uuid::now_v7(),
                name: "p".into(),
                path: path.to_string_lossy().into_owned(),
                is_git: true,
                worktrees_default: None,
                task_prefix: None,
                brief_in_all_threads: false,
                coordinator: None,
                space_id: None,
                created_at: now,
                updated_at: now,
                kind: ProjectKind::Single,
                members: Vec::new(),
                worktree_copy: Vec::new(),
                roots: Vec::new(),
                roots_revision: 0,
                worktree_seed: true,
                instructions_offer_dismissed: false,
            }
        };
        let inside = [project(&data.join("a")), project(&data.join("b"))];
        let parent = projects_parent(&inside, &data).expect("falls back to home");
        assert!(!path_starts(true, &parent, &simple_canonical(&data)), "{parent:?}");
        std::fs::remove_dir_all(&data).ok();
    }

    #[test]
    fn destinations_refuse_roots_home_and_system_folders() {
        let data = std::env::temp_dir().join(format!("koko-provision-data-{}", Uuid::now_v7()));
        let home = home_dir().unwrap();
        assert!(resolve_destination("", &data).is_err());
        assert!(resolve_destination("projects/x", &data).is_err(), "relative");
        assert!(resolve_destination("~", &data).is_err(), "home itself");
        assert!(resolve_destination(&home.parent().unwrap().to_string_lossy(), &data).is_err(), "above home");
        assert!(resolve_destination("~/projects/../x", &data).is_err(), "dot-dot");
        assert_eq!(resolve_destination("~/projects/koko", &data).unwrap(), home.join("projects/koko"));
        assert!(resolve_destination(&data.join("x").to_string_lossy(), &data).is_err(), "the data dir");
        if cfg!(unix) {
            assert!(resolve_destination("/", &data).is_err());
            assert!(resolve_destination("/usr/local/src/x", &data).is_err());
            assert!(resolve_destination("/etc/koko", &data).is_err());
        }
        if cfg!(windows) {
            assert!(resolve_destination(r"C:\", &data).is_err());
            assert!(resolve_destination(r"c:\windows\x", &data).is_err());
            assert!(resolve_destination(r"D:\code\koko", &data).is_ok());
        }
    }

    #[test]
    fn relative_paths_stay_inside() {
        assert_eq!(safe_relative(".").unwrap(), PathBuf::new());
        assert_eq!(safe_relative("apps/web/.env").unwrap(), PathBuf::from("apps").join("web").join(".env"));
        for bad in ["", "/etc/passwd", "../x", "a/../../b", ".git/config", "a\\b", "C:/x"] {
            assert!(safe_relative(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn env_names_and_credentials() {
        for name in [".env", ".env.local", ".env.production", "prod.env", ".envrc", ".dev.vars"] {
            assert!(is_env_name(name), "{name}");
        }
        for name in [".env.example", ".env.sample", ".env.template", "env.ts", "README.md"] {
            assert!(!is_env_name(name), "{name}");
        }
        assert_eq!(strip_credentials("https://user:token@github.com/o/r.git"), "https://github.com/o/r.git");
        assert_eq!(strip_credentials("git@github.com:o/r.git"), "git@github.com:o/r.git");
        assert_eq!(redact("fatal: could not read from https://x:secret@host/o/r"), "fatal: could not read from https://host/o/r");
        assert_eq!(folder_name("my/app: v2"), "my-app- v2");
        assert_eq!(folder_name(".."), "project");
    }

    #[tokio::test]
    async fn env_files_are_the_ignored_ones_without_templates_or_folders_like_node_modules() {
        let dir = std::env::temp_dir().join(format!("koko-provision-env-{}", Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("apps/web")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        let git = |args: &[&str]| {
            let out =
                std::process::Command::new("git").arg("-C").arg(&dir).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), ".env*\n!.env.example\nnode_modules/\n*.log\n").unwrap();
        std::fs::write(dir.join(".env"), "A=1\n").unwrap();
        std::fs::write(dir.join(".env.example"), "A=\n").unwrap();
        std::fs::write(dir.join("apps/web/.env.local"), "B=2\n").unwrap();
        std::fs::write(dir.join("node_modules/pkg/.env"), "C=3\n").unwrap();
        std::fs::write(dir.join("debug.log"), "x").unwrap();
        let found: Vec<String> = detect_env_files(&dir).await.into_iter().map(|file| file.path).collect();
        assert_eq!(found, vec![".env".to_string(), "apps/web/.env.local".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
