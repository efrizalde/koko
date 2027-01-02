//! Git status and GitHub pull requests through the user's `gh` CLI, which
//! already holds their credentials.

use koko_protocol::process::{NoWindow, SpawnError};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use koko_git::{Repo, RepoState, decode_patch, scrub_git_env};
use koko_protocol::methods::*;
use koko_protocol::model::{ProjectRootId, Thread, ThreadId, ThreadStatus};
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use serde_json::Value;
use tokio::process::Command;

/// Spawn `program` (stdin as `stdin` says, output piped). When the bare `gh` isn't on PATH,
/// `gh_locate::refresh` looks again where a new terminal would, and the spawn is retried once.
/// A failure is a `SpawnError` that keeps its cause ("run gh: program not found"), which
/// `friendly` and `problem::problem_from` read by type.
pub(crate) fn spawn(cwd: &Path, program: &str, args: &[&str], stdin: std::process::Stdio) -> Result<tokio::process::Child> {
    let mut stdin = Some(stdin);
    let mut start = || {
        // Git goes through the macOS stub check; `gh` spawns as named.
        let mut command =
            if koko_protocol::process::tool_name(program) == "git" { koko_git::git_command()? } else { Command::new(program).no_window() };
        if matches!(koko_protocol::process::tool_name(program).as_str(), "git" | "gh") {
            scrub_git_env(&mut command);
        }
        command
            .current_dir(cwd)
            .args(args)
            .stdin(stdin.take().unwrap_or_else(std::process::Stdio::null))
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
    };
    let child = match start() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && crate::gh_locate::refresh(program) => start(),
        other => other,
    };
    child.map_err(|error| SpawnError::new(program, error).into())
}

/// `args` for an error message: each one cut to a few words, so a failed `gh pr create` doesn't
/// quote the whole title and body of the pull request.
fn shown_args(args: &[&str]) -> String {
    const MAX: usize = 60;
    args.iter()
        .map(|arg| match arg.char_indices().nth(MAX) {
            Some((end, _)) => format!("{}…", &arg[..end]),
            None => arg.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) async fn run(cwd: &Path, program: &str, args: &[&str]) -> Result<String> {
    let out = spawn(cwd, program, args, std::process::Stdio::null())?.wait_with_output().await.with_context(|| format!("run {program}"))?;
    if !out.status.success() {
        return Err(failed(cwd, program, args, &out.stderr).await);
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

/// Pushes running now, keyed by thread and folder, so `git.push_cancel`
/// can stop the one its row started. A guard removes only its own entry:
/// a second push for the same thread replaces the entry (cancel then
/// reaches the newest) without the first guard evicting it on the way out.
type LivePushes = std::collections::HashMap<(ThreadId, Option<ProjectRootId>), (u64, tokio_util::sync::CancellationToken)>;

#[derive(Clone, Default)]
pub struct Pushes {
    live: std::sync::Arc<std::sync::Mutex<LivePushes>>,
    next: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

pub struct PushGuard {
    pushes: Pushes,
    key: (ThreadId, Option<ProjectRootId>),
    generation: u64,
    token: tokio_util::sync::CancellationToken,
}

impl Pushes {
    pub fn begin(&self, thread_id: ThreadId, root_id: Option<ProjectRootId>) -> PushGuard {
        let generation = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let token = tokio_util::sync::CancellationToken::new();
        let key = (thread_id, root_id);
        self.live.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(key, (generation, token.clone()));
        PushGuard { pushes: self.clone(), key, generation, token }
    }

    /// Tell the running push for this thread and folder to stop. False when
    /// none is running, so the push that already finished keeps its result.
    pub fn cancel(&self, thread_id: ThreadId, root_id: Option<ProjectRootId>) -> bool {
        let live = self.live.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match live.get(&(thread_id, root_id)) {
            Some((_, token)) => {
                token.cancel();
                true
            }
            None => false,
        }
    }
}

impl PushGuard {
    pub fn token(&self) -> &tokio_util::sync::CancellationToken {
        &self.token
    }
}

impl Drop for PushGuard {
    fn drop(&mut self) {
        let mut live = self.pushes.live.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if live.get(&self.key).is_some_and(|(generation, _)| *generation == self.generation) {
            live.remove(&self.key);
        }
    }
}

/// `run`, but a cancelled token stops the child instead of waiting it out.
/// Dropping the wait drops the child, and `spawn` sets kill-on-drop, so the
/// git process ends. Its transport may already have handed the push to the
/// remote, which is why a cancelled push never claims the remote is clean.
/// `Ok(None)` is the cancelled outcome, not a failure.
pub(crate) async fn run_cancellable(
    cwd: &Path,
    program: &str,
    args: &[&str],
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<Option<String>> {
    if cancel.is_cancelled() {
        return Ok(None);
    }
    let child = spawn(cwd, program, args, std::process::Stdio::null())?;
    let out = tokio::select! {
        biased;
        () = cancel.cancelled() => return Ok(None),
        out = child.wait_with_output() => out.with_context(|| format!("run {program}"))?,
    };
    if !out.status.success() {
        return Err(failed(cwd, program, args, &out.stderr).await);
    }
    Ok(Some(String::from_utf8_lossy(&out.stdout).trim_end().to_string()))
}

/// A failed call's error: the usual "{program} {args}: {stderr}" text. A `gh` call GitHub answered
/// 404 also carries the account `gh` asked as, read at failure time, so the words a client shows
/// can name it: GitHub answers 404 for a private repository the account cannot see, too.
async fn failed(cwd: &Path, program: &str, args: &[&str], stderr: &[u8]) -> anyhow::Error {
    let message = format!("{program} {}: {}", shown_args(args), String::from_utf8_lossy(stderr).trim());
    if koko_protocol::process::tool_name(program) == "gh" && matches!(classify(&message), Some((Some(GhErrorKind::NotFound), _))) {
        let account = active_gh_account(cwd, program).await;
        return GhNotFound { account, message }.into();
    }
    anyhow!(message)
}

/// GitHub answered a `gh` call with 404. `account` is the active `gh` account at failure time,
/// when it could be read unambiguously; the account name is shown only in local problem copy,
/// never logged. The display text is the failed call's usual message, so text readers see no change.
#[derive(Debug)]
pub(crate) struct GhNotFound {
    account: Option<String>,
    message: String,
}

impl std::fmt::Display for GhNotFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GhNotFound {}

impl GhNotFound {
    pub(crate) fn account(&self) -> Option<&str> {
        self.account.as_deref()
    }
}

/// How long reading the active account may take before the copy stays generic.
const GH_ACCOUNT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The account `gh` would ask as from `cwd`: `gh auth status`, read at failure time. `None` when
/// `gh` cannot say, or when several accounts could be the one (never a guess).
async fn active_gh_account(cwd: &Path, gh: &str) -> Option<String> {
    let child = spawn(cwd, gh, &["auth", "status"], std::process::Stdio::null()).ok()?;
    let out = tokio::time::timeout(GH_ACCOUNT_TIMEOUT, child.wait_with_output()).await.ok()?.ok()?;
    // `gh auth status` reports on stderr when nobody is signed in, and on stdout when somebody is.
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    // Spawned directly, not through `run`: this reader is itself called from `run`'s failure path.
    let host = match spawn(cwd, "git", &["remote", "get-url", "origin"], std::process::Stdio::null()) {
        Ok(child) => tokio::time::timeout(GH_ACCOUNT_TIMEOUT, child.wait_with_output())
            .await
            .ok()
            .and_then(|out| out.ok())
            .filter(|out| out.status.success())
            .and_then(|out| remote_host(&String::from_utf8_lossy(&out.stdout))),
        Err(_) => None,
    };
    parse_gh_auth_status(&text, host.as_deref())
}

/// The host of a git remote URL (`https://github.com/o/r.git`, `git@github.com:o/r.git`).
fn remote_host(url: &str) -> Option<String> {
    let url = url.trim();
    let host = if let Some(rest) = url.split("://").nth(1) { rest.split('/').next()? } else { url.split('@').nth(1)?.split(':').next()? };
    let host = host.rsplit('@').next().unwrap_or(host).split(':').next().unwrap_or_default();
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// One "Logged in to <host> account <name>" entry of `gh auth status`, and whether the
/// "- Active account: true" line that follows it marks it active.
fn parse_gh_auth_status(output: &str, host_hint: Option<&str>) -> Option<String> {
    let mut entries: Vec<(String, String, bool)> = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if let Some(rest) = line.split("Logged in to ").nth(1) {
            let mut words = rest.split_whitespace();
            let host = words.next().unwrap_or_default().to_ascii_lowercase();
            let name = rest
                .split(" account ")
                .nth(1)
                .or_else(|| rest.split(" as ").nth(1))
                .and_then(|after| after.split_whitespace().next())
                .unwrap_or_default()
                .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
            if !host.is_empty() && valid_gh_login(name) {
                entries.push((host, name.to_string(), false));
            }
        } else if line.contains("Active account: true")
            && let Some(last) = entries.last_mut()
        {
            last.2 = true;
        }
    }
    let pick = |candidates: &[(String, String, bool)]| -> Option<String> {
        let active: Vec<&(String, String, bool)> = candidates.iter().filter(|entry| entry.2).collect();
        match active.as_slice() {
            [only] => Some(only.1.clone()),
            [] if candidates.len() == 1 => Some(candidates[0].1.clone()),
            _ => None,
        }
    };
    match host_hint {
        Some(host) => pick(&entries.iter().filter(|entry| entry.0 == host).cloned().collect::<Vec<_>>()),
        None => pick(&entries),
    }
}

/// A GitHub login: letters, digits and single hyphens, never starting or ending with one.
fn valid_gh_login(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 39
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `run`, with `input` written to the program's standard input.
pub(crate) async fn run_stdin(cwd: &Path, program: &str, args: &[&str], input: &str) -> Result<String> {
    run_stdin_bytes(cwd, program, args, input.as_bytes()).await
}

/// `run_stdin` for input that is not text, such as a patch in a file's
/// original encoding.
async fn run_stdin_bytes(cwd: &Path, program: &str, args: &[&str], input: &[u8]) -> Result<String> {
    let mut child = spawn(cwd, program, args, std::process::Stdio::piped())?;
    let mut stdin = child.stdin.take().context("program stdin")?;
    // A program that fails before reading its input (signed out) closes the pipe: its exit status and stderr say why.
    match tokio::io::AsyncWriteExt::write_all(&mut stdin, input).await {
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => {}
        other => other.with_context(|| format!("write to {program}"))?,
    }
    drop(stdin);
    let out = child.wait_with_output().await.with_context(|| format!("run {program}"))?;
    if !out.status.success() {
        return Err(failed(cwd, program, args, &out.stderr).await);
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

/// Why a `gh` call failed, as far as Koko can tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GhErrorKind {
    GhMissing,
    GhAuth,
    RateLimited,
    Forbidden,
    NotFound,
    NoRemote,
}

/// The `Problem` a client shows for a `gh` failure of `kind`; `detail` is the full error chain.
pub(crate) fn gh_problem(kind: GhErrorKind, detail: String) -> Problem {
    gh_problem_with_account(kind, detail, None)
}

/// `gh_problem`, with the account a 404 was answered for when it is known: the copy names it,
/// explains that GitHub answers the same way for a private repository that account cannot see,
/// and offers the sign-in recovery. Without an account the copy stays generic.
pub(crate) fn gh_problem_with_account(kind: GhErrorKind, detail: String, account: Option<&str>) -> Problem {
    let action = |id: &str, label: &str, params: Value| Some(ProblemAction { id: id.into(), label: label.into(), params: Some(params) });
    let (rate_hint, rate_params) = rate_limit_wait(&detail);
    let retry = Some(ProblemAction {
        id: "retry".into(),
        label: "Check again".into(),
        params: if kind == GhErrorKind::RateLimited { rate_params } else { None },
    });
    let not_found_hint = match account {
        Some(name) => format!(
            "GitHub couldn't find this for the account `{name}`. GitHub answers the same way for a private repository that account can't see, so check the signed-in account or ask for access."
        ),
        None => "GitHub answers the same way for a private repository the signed-in account can't see. Check that origin points at GitHub and that the signed-in account can see the repository.".to_string(),
    };
    let (problem_kind, subject, title, hint, action, secondary) = match kind {
        GhErrorKind::GhMissing => (
            ProblemKind::ToolMissing,
            "gh",
            "Install GitHub CLI",
            "Koko uses your own GitHub sign-in through the GitHub CLI (gh). Install it, then check again.",
            action("install_tool", "Install GitHub CLI", serde_json::json!({ "tool": "gh" })),
            retry,
        ),
        GhErrorKind::GhAuth => (
            ProblemKind::SignedOut,
            "gh",
            "Sign in to GitHub",
            "The GitHub CLI (gh) isn't signed in. Sign in, then check again.",
            action("sign_in", "Sign in to GitHub", serde_json::json!({ "provider": "gh" })),
            retry,
        ),
        // Its own subject, not "gh": the fix is waiting, never signing in or
        // checking repository access. The kind stays Permission, the shape
        // provider rate limits already use, so no protocol change is needed.
        GhErrorKind::RateLimited => (ProblemKind::Permission, "gh_rate_limit", "GitHub rate limit reached", "", retry, None),
        GhErrorKind::Forbidden => (
            ProblemKind::Permission,
            "gh",
            "GitHub refused this",
            "The signed-in GitHub account can't do this in this repository. Check its access, then try again.",
            None,
            None,
        ),
        GhErrorKind::NotFound => (
            ProblemKind::NotFound,
            "gh",
            "GitHub couldn't find this",
            "",
            account.map(|_| ProblemAction {
                id: "sign_in".into(),
                label: "Sign in to GitHub".into(),
                params: Some(serde_json::json!({ "provider": "gh" })),
            }),
            account.map(|_| ProblemAction { id: "retry".into(), label: "Check again".into(), params: None }),
        ),
        GhErrorKind::NoRemote => (
            ProblemKind::NotFound,
            "github_remote",
            "This project isn't on GitHub",
            "Add a GitHub remote to this repository, then try again.",
            None,
            None,
        ),
    };
    Problem {
        kind: problem_kind,
        subject: Some(subject.into()),
        title: Some(title.into()),
        hint: Some(match kind {
            GhErrorKind::NotFound => not_found_hint,
            GhErrorKind::RateLimited => rate_hint,
            _ => hint.into(),
        }),
        action,
        secondary,
        detail: Some(detail),
        retryable: true,
    }
}

/// The words `classify` gives a missing `gh`.
pub(crate) const GH_MISSING: &str =
    "The GitHub CLI (gh) isn't installed. Install it from cli.github.com, run gh auth login, and try again.";

/// Whether lowercased `gh` failure text names a GitHub rate limit. Narrow
/// phrases only, so a real permission or sign-in failure keeps its guidance:
/// GitHub answers a primary limit with a 403 "API rate limit exceeded" and a
/// secondary limit with "exceeded a secondary rate limit", either of which
/// can also mention the sign-in command.
pub(crate) fn is_gh_rate_limit(lower: &str) -> bool {
    [
        "api rate limit",
        "rate limit exceeded",
        "rate limit reached",
        "secondary rate limit",
        "rate-limited",
        "rate limited",
        "http 429",
        "too many requests",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
}

/// The wait a rate-limit failure names: the hint saying when to check again,
/// and the retry action's params (`retry_at_ms` for a reset time the text
/// gives as a timestamp, `retry_after_seconds` for a named wait), so
/// background polling can pause until then instead of spending more budget.
fn rate_limit_wait(detail: &str) -> (String, Option<Value>) {
    let lower = detail.to_ascii_lowercase();
    // A named wait: "retry after 60 seconds", "try again in 5 minutes".
    for marker in ["retry after ", "try again in ", "wait "] {
        let Some(rest) = lower.split(marker).nth(1) else { continue };
        let mut words = rest.split_whitespace();
        let Some(Ok(amount)) = words.next().map(str::parse::<u64>) else { continue };
        let unit = words.next().unwrap_or_default().trim_end_matches(|c: char| !c.is_ascii_alphabetic());
        let (seconds, label) = match unit {
            "second" | "seconds" | "sec" | "secs" | "s" => (amount, "second"),
            "minute" | "minutes" | "min" | "mins" | "m" => (amount.saturating_mul(60), "minute"),
            "hour" | "hours" | "hr" | "hrs" | "h" => (amount.saturating_mul(3600), "hour"),
            _ => continue,
        };
        if seconds == 0 {
            continue;
        }
        let plural = if amount == 1 { "" } else { "s" };
        return (
            format!("Wait {amount} {label}{plural} for the limit to reset, then check again."),
            Some(serde_json::json!({ "retry_after_seconds": seconds })),
        );
    }
    // A named reset: "rate limit will reset at 2026-12-20T23:00:00Z", "resets at 23:00 UTC".
    for marker in ["reset at ", "resets at ", "reset time is ", "reset time: "] {
        let Some(at) = lower.find(marker) else { continue };
        let rest = &detail[at + marker.len()..];
        let when = rest.split(['.', ')', ';', '\n']).next().unwrap_or_default().trim().trim_end_matches(',');
        if !when.chars().any(|c| c.is_ascii_digit()) {
            continue;
        }
        let params = when
            .split_whitespace()
            .next()
            .and_then(|token| chrono::DateTime::parse_from_rfc3339(token).ok())
            .map(|reset| serde_json::json!({ "retry_at_ms": reset.timestamp_millis() }));
        return (format!("Wait until {when} for the limit to reset, then check again."), params);
    }
    if lower.contains("a few minutes") {
        return ("Wait a few minutes for the limit to reset, then check again.".into(), None);
    }
    ("Wait for the limit to reset, then check again.".into(), None)
}

/// One GitHub API quota pool (`core` or `graphql`) as `gh api rate_limit`
/// reports it. That endpoint itself spends no quota.
#[derive(Debug, Clone, Copy)]
struct QuotaPool {
    limit: u64,
    remaining: u64,
    /// Unix seconds when the pool refills.
    reset: i64,
}

/// The last slice of a pool background reads may not spend: two percent of
/// the limit, at least 25 and at most 250, so a manual read (a handful of
/// calls) still works after polling has spent everything else.
fn quota_reserve(limit: u64) -> u64 {
    (limit / 50).clamp(25, 250)
}

/// What one detail read is charged against the cached pools. The real cost
/// is a few core calls and a few GraphQL points; charging ten of each keeps
/// concurrent background reads from all passing on the same stale reading.
const BACKGROUND_READ_COST: u64 = 10;

/// The pools in a `gh api rate_limit` answer, or `None` when the answer
/// names neither pool (an older or self-hosted host): the guard then stays
/// out of the way rather than blocking reads it cannot measure.
fn parse_quota_pools(json: &str) -> Option<Vec<QuotaPool>> {
    let value: Value = serde_json::from_str(json).ok()?;
    let resources = value.get("resources")?;
    let pools: Vec<QuotaPool> = ["core", "graphql"]
        .into_iter()
        .filter_map(|name| {
            let pool = resources.get(name)?;
            Some(QuotaPool {
                limit: pool.get("limit")?.as_u64()?,
                remaining: pool.get("remaining")?.as_u64()?,
                reset: pool.get("reset")?.as_i64()?,
            })
        })
        .collect();
    (!pools.is_empty()).then_some(pools)
}

/// Charge one background read against `pools`, or refuse it when a pool is
/// down to its reserve. The refusal reads as a rate limit naming the reset,
/// so background polling pauses until then and nothing announces. A pool
/// whose reset has passed is stale, never a reason to refuse.
fn charge_background_read(pools: &mut [QuotaPool], now: i64) -> Result<()> {
    for pool in pools.iter() {
        if pool.reset > now && pool.remaining.saturating_sub(BACKGROUND_READ_COST) < quota_reserve(pool.limit) {
            let reset = chrono::DateTime::from_timestamp(pool.reset, 0)
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
                .unwrap_or_default();
            bail!("API rate limit exceeded for background checks. Rate limit will reset at {reset}.");
        }
    }
    for pool in pools.iter_mut() {
        pool.remaining = pool.remaining.saturating_sub(BACKGROUND_READ_COST);
    }
    Ok(())
}

/// How long a quota reading stands. Polling runs about once a minute, and
/// each allowed read charges the cached pools, so a minute-old reading
/// still bounds what background reads spend between probes.
const QUOTA_READING_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// Keep a background GitHub read out of the last slice of API quota. The
/// reading is cached per folder for a minute; a probe that fails or cannot
/// be read lets the read through, because the read itself will surface the
/// real failure (a missing or signed-out `gh`) in its own words.
pub(crate) async fn background_quota_guard(cwd: &Path) -> Result<()> {
    type Cache = std::collections::HashMap<PathBuf, (std::time::Instant, Option<Vec<QuotaPool>>)>;
    static CACHE: std::sync::Mutex<Option<Cache>> = std::sync::Mutex::new(None);
    let now = chrono::Utc::now().timestamp();
    {
        let mut cache = CACHE.lock().unwrap_or_else(|error| error.into_inner());
        let cache = cache.get_or_insert_with(Cache::new);
        if let Some((at, pools)) = cache.get_mut(cwd)
            && at.elapsed() < QUOTA_READING_TTL
        {
            return match pools {
                Some(pools) => charge_background_read(pools, now),
                None => Ok(()),
            };
        }
    }
    let pools = run(cwd, "gh", &["api", "rate_limit"]).await.ok().and_then(|json| parse_quota_pools(&json));
    let mut cache = CACHE.lock().unwrap_or_else(|error| error.into_inner());
    let cache = cache.get_or_insert_with(Cache::new);
    // Bound the cache: folders are few, and a stale entry is worthless.
    cache.retain(|_, (at, _)| at.elapsed() < QUOTA_READING_TTL);
    cache.insert(cwd.to_path_buf(), (std::time::Instant::now(), pools));
    let Some(entry) = cache.get_mut(cwd) else { return Ok(()) };
    match &mut entry.1 {
        Some(pools) => charge_background_read(pools, now),
        None => Ok(()),
    }
}

/// What a `gh` failure means and the words that say what to do next, or `None` when it is none
/// of the cases Koko knows. A known case with no client recovery has no kind.
pub(crate) fn classify(raw: &str) -> Option<(Option<GhErrorKind>, &'static str)> {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("gitlab ") || lower.starts_with("bitbucket ") {
        return None;
    }
    Some(if lower.contains("program not found") || lower.contains("no such file") || lower.contains("run gh:") {
        (Some(GhErrorKind::GhMissing), GH_MISSING)
    } else if is_gh_rate_limit(&lower) {
        // Before sign-in and permission: a rate-limit answer can carry the
        // sign-in command or arrive as a 403, and neither fix helps.
        (Some(GhErrorKind::RateLimited), "GitHub rate limit reached. Wait for the limit to reset, then check again.")
    } else if lower.contains("gh auth login") || lower.contains("not logged in") || lower.contains("http 401") {
        (Some(GhErrorKind::GhAuth), "gh isn't signed in. Run gh auth login and try again.")
    } else if lower.contains("workflow_dispatch") {
        (None, "This workflow can't be started by hand: its file has no workflow_dispatch trigger on that branch.")
    } else if lower.contains("http 403") {
        (
            Some(GhErrorKind::Forbidden),
            "GitHub refused this: the signed-in gh account can't do it in this repository. Check its access and try again.",
        )
    } else if lower.contains("http 404") {
        (
            Some(GhErrorKind::NotFound),
            "GitHub couldn't find this. GitHub answers the same way for a private repository the signed-in gh account can't see, so check that origin points at GitHub and that the account can see the repository.",
        )
    } else if lower.contains("none of the git remotes") || lower.contains("no git remotes") || lower.contains("not a git repository") {
        (Some(GhErrorKind::NoRemote), "This project has no GitHub remote. Add one, then try again.")
    } else {
        return None;
    })
}

/// `classify` for an error: a `gh` that could not be started is read from its `SpawnError` type,
/// anything else from its text (which older paths and `gh`'s own stderr only have as text).
pub(crate) fn classify_error(error: &anyhow::Error) -> Option<(Option<GhErrorKind>, &'static str)> {
    let spawn = error.chain().find_map(|cause| cause.downcast_ref::<SpawnError>());
    match spawn {
        Some(spawn) if spawn.tool() == "gh" && spawn.kind() == std::io::ErrorKind::NotFound => {
            Some((Some(GhErrorKind::GhMissing), GH_MISSING))
        }
        _ => classify(&format!("{error:#}")),
    }
}

/// The words for a 404 that names the account it was answered for.
fn not_found_lead(account: &str) -> String {
    format!(
        "GitHub couldn't find this for the account `{account}`. GitHub answers the same way for a private repository that account can't see, so check the signed-in account or ask for access."
    )
}

/// The 404 an error carries, when `run` read the account at failure time.
fn not_found(error: &anyhow::Error) -> Option<&GhNotFound> {
    error.chain().find_map(|cause| cause.downcast_ref::<GhNotFound>())
}

/// `gh`'s failure in words that say what to do next; the original text follows for the details.
/// Text that is already friendly is returned as it is.
pub(crate) fn friendly(error: anyhow::Error) -> anyhow::Error {
    let raw = format!("{error:#}");
    if let Some(account) = not_found(&error).and_then(|failure| failure.account.as_deref()) {
        let lead = not_found_lead(account);
        if !raw.starts_with(&lead) {
            return anyhow!("{lead} ({})", raw.lines().last().unwrap_or_default().trim());
        }
        return error;
    }
    match classify_error(&error) {
        Some((_, lead)) if !raw.starts_with(lead) => anyhow!("{lead} ({})", raw.lines().last().unwrap_or_default().trim()),
        _ => error,
    }
}

/// `friendly`'s message and the `Problem` a client recovers by, with the full error chain as its detail.
pub(crate) fn friendly_problem(error: anyhow::Error) -> (String, Option<Problem>) {
    let raw = format!("{error:#}");
    let problem = match not_found(&error) {
        Some(failure) => Some(gh_problem_with_account(GhErrorKind::NotFound, raw, failure.account.as_deref())),
        None => classify_error(&error).and_then(|(kind, _)| kind).map(|kind| gh_problem(kind, raw)),
    };
    (format!("{:#}", friendly(error)), problem)
}

/// Local branches of a project checkout, most recently committed first.
/// How long `git.branches { fetch }` waits for the remotes before listing what it has.
const BRANCH_FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

pub async fn branches(cwd: &Path, fetch: bool, include_remote: bool) -> Result<GitBranchesResult> {
    if !Repo::check(cwd).await? {
        return Ok(GitBranchesResult { current: None, branches: Vec::new(), remembered: None });
    }
    let repo = Repo::new(cwd);
    if fetch {
        match tokio::time::timeout(BRANCH_FETCH_TIMEOUT, repo.fetch_all()).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::debug!(cwd = %cwd.display(), %error, "branch list: fetch failed"),
            Err(_) => tracing::debug!(cwd = %cwd.display(), "branch list: fetch timed out"),
        }
    }
    let current = repo.current_branch().await;
    let mut branches: Vec<BranchInfo> = repo
        .branches()
        .await?
        .into_iter()
        .map(|b| BranchInfo {
            is_current: current.as_deref() == Some(b.name.as_str()),
            name: b.name,
            upstream: b.upstream,
            committed_at: b.committed_at,
            remote: false,
        })
        .collect();
    if include_remote {
        // `origin/feature` is listed only when there is no local `feature`; `git switch --track` would make that one.
        let local: std::collections::HashSet<String> = branches.iter().map(|b| b.name.clone()).collect();
        let remote = repo.remote_branches().await.unwrap_or_default();
        branches.extend(
            remote.into_iter().filter(|b| b.name.split_once('/').is_none_or(|(_, short)| !local.contains(short))).map(|b| BranchInfo {
                name: b.name,
                is_current: false,
                upstream: None,
                committed_at: b.committed_at,
                remote: true,
            }),
        );
    }
    Ok(GitBranchesResult { current, branches, remembered: None })
}

/// How long "gh isn't there" stands before the next ask runs `gh --version` again. A yes stands
/// for the daemon's life.
const GH_RECHECK: std::time::Duration = std::time::Duration::from_secs(30);

pub async fn gh_available() -> bool {
    static LAST: std::sync::Mutex<Option<(bool, std::time::Instant)>> = std::sync::Mutex::new(None);
    remembered(&LAST, GH_RECHECK, || async { run(&std::env::temp_dir(), "gh", &["--version"]).await.is_ok() }).await
}

/// `probe`'s answer, kept in `slot`: a yes for good, a no for `recheck`.
async fn remembered<F, Fut>(slot: &std::sync::Mutex<Option<(bool, std::time::Instant)>>, recheck: std::time::Duration, probe: F) -> bool
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let cached = *slot.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((answer, at)) = cached
        && (answer || at.elapsed() < recheck)
    {
        return answer;
    }
    let answer = probe().await;
    *slot.lock().unwrap_or_else(|error| error.into_inner()) = Some((answer, std::time::Instant::now()));
    answer
}

pub async fn status(cwd: &Path) -> Result<GitStatus> {
    let state = Repo::probe(cwd).await;
    // Git itself is missing: say so, with the typed error that offers Install Git, rather than "not a repository".
    if let RepoState::GitUnavailable(kind) = state {
        return Err(Repo::git_unavailable(kind).into());
    }
    if state != RepoState::Repo {
        return Ok(GitStatus {
            is_git: false,
            missing: state == RepoState::Missing,
            // Only git's own "not a repository" answer stays silent; anything else says why it is not known (#415).
            issue: match state {
                RepoState::Unsafe(message) => Some(message),
                RepoState::Failed(reason) => Some(format!("Git could not read this folder: {reason}")),
                RepoState::Missing => Some("This folder no longer exists.".to_string()),
                _ => None,
            },
            branch: None,
            dirty_files: 0,
            staged_files: 0,
            unstaged_files: 0,
            conflicted_files: 0,
            operation: None,
            remote: None,
            ahead: 0,
            behind: 0,
            upstream: None,
            remote_url: None,
            pull_request: None,
            files: Vec::new(),
            repos: Vec::new(),
        });
    }
    let repo = Repo::new(cwd);
    let branch = repo.current_branch().await;
    let porcelain = run(cwd, "git", &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).await.unwrap_or_default();
    let files = parse_porcelain_z(&porcelain);
    let dirty_files = files.len() as u32;
    let staged_files = files.iter().filter(|f| f.staged).count() as u32;
    let unstaged_files = files.iter().filter(|f| f.unstaged || f.untracked).count() as u32;
    let conflicted_files = files.iter().filter(|f| f.conflicted).count() as u32;
    let operation = operation_in_progress(cwd).await;
    let remote = push_remote(cwd).await;
    let upstream = run(cwd, "git", &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).await.ok();
    let (ahead, behind) = match &upstream {
        Some(_) => run(cwd, "git", &["rev-list", "--left-right", "--count", "@{u}...HEAD"])
            .await
            .ok()
            .and_then(|s| {
                let mut it = s.split_whitespace();
                Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
            })
            .map(|(behind, ahead)| (ahead, behind))
            .unwrap_or((0, 0)),
        None => (0, 0),
    };
    let remote_url = run(cwd, "git", &["remote", "get-url", "origin"]).await.ok();
    use crate::forge::Forge;
    let pull_request = match (&branch, remote_url.as_deref()) {
        (Some(branch), Some(url)) => match Forge::from_url(cwd, url).await {
            Ok(Forge::Gitlab(remote)) => crate::gitlab::branch_pr(cwd, remote, branch).await.ok().flatten(),
            Ok(Forge::Bitbucket(repo)) => repo.list("open", 1, Some(branch)).await.ok().and_then(|rows| rows.into_iter().next()),
            Ok(Forge::Github) if gh_available().await => {
                run(cwd, "gh", &["pr", "view", "--json", "number,title,url,state,headRefName,baseRefName,isDraft,author,updatedAt"])
                    .await
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| parse_pr(&v))
            }
            _ => None,
        },
        _ => None,
    };
    Ok(GitStatus {
        is_git: true,
        missing: false,
        issue: None,
        branch,
        dirty_files,
        staged_files,
        unstaged_files,
        conflicted_files,
        operation,
        remote,
        ahead,
        behind,
        upstream,
        remote_url,
        pull_request,
        files,
        repos: Vec::new(),
    })
}

/// The canonical repository root of the checkout `path` sits in, or `None`
/// when `path` is missing or not in a repository. Canonicalizing resolves
/// symlinked aliases, and the root (not the folder itself) is what makes a
/// subfolder or a sibling subfolder count as the same checkout while a
/// nested repository or a thread's own worktree does not.
async fn checkout_root(path: &Path) -> Option<PathBuf> {
    if !path.is_dir() {
        return None;
    }
    let top = Repo::new(path).toplevel().await.ok()?;
    std::fs::canonicalize(top).ok()
}

/// Every folder a running thread is working in: its cwd, its additional
/// folders, and its group members' checkouts (a member's own worktree when
/// it has one, else the shared source checkout).
fn running_paths(thread: &Thread) -> Vec<PathBuf> {
    let mut paths = vec![PathBuf::from(&thread.cwd)];
    paths.extend(thread.roots.iter().map(|root| PathBuf::from(&root.effective_path)));
    paths.extend(
        thread
            .members
            .iter()
            .map(|member| PathBuf::from(member.worktree.as_ref().map(|worktree| &worktree.path).unwrap_or(&member.source_path))),
    );
    paths
}

/// Switch `cwd`'s checkout to `branch`, creating it first when `create` is
/// set, and answer the fresh status. Refused while any thread in `threads`
/// is running in the same checkout: switching would move that thread's
/// files mid-turn. Also refused on a dirty tree, matching the desktop
/// switcher, which only offers switching from a clean tree.
pub async fn switch_branch(cwd: &Path, branch: &str, create: bool, threads: &[Thread]) -> Result<GitStatus> {
    if branch.is_empty() || branch.trim() != branch || branch.starts_with('-') {
        bail!("That is not a valid branch name.");
    }
    let root = checkout_root(cwd).await.ok_or_else(|| anyhow!("This folder is not a git repository."))?;
    let mut running: Vec<String> = Vec::new();
    for thread in threads {
        if !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            continue;
        }
        let mut in_checkout = false;
        for path in running_paths(thread) {
            if checkout_root(&path).await.as_ref() == Some(&root) {
                in_checkout = true;
                break;
            }
        }
        if in_checkout {
            let title = thread.title.trim();
            running.push(if title.is_empty() { "An untitled thread".to_string() } else { title.to_string() });
        }
    }
    if !running.is_empty() {
        let (names, verb, pronoun) = match running.as_slice() {
            [only] => (only.clone(), "is", "it"),
            [rest @ .., last] => (format!("{} and {last}", rest.join(", ")), "are", "them"),
            [] => unreachable!("checked non-empty above"),
        };
        bail!("Cannot switch branches while {names} {verb} running in this checkout. Wait for {pronoun} to finish first.");
    }
    if let Some(blocker) = write_blocker(cwd).await {
        bail!(blocker);
    }
    if status(cwd).await?.dirty_files > 0 {
        bail!("Commit or stash your changes before switching branches.");
    }
    let repo = Repo::new(cwd);
    if create {
        if !repo.is_valid_branch_name(branch).await {
            bail!("That is not a valid branch name.");
        }
        repo.create_branch(branch, None).await?;
    } else {
        repo.switch(branch).await?;
    }
    status(cwd).await
}

pub(crate) fn parse_pr(v: &Value) -> Option<PullRequest> {
    Some(PullRequest {
        number: v.get("number")?.as_u64()?,
        title: v.get("title")?.as_str()?.to_string(),
        url: v.get("url")?.as_str()?.to_string(),
        state: v.get("state").and_then(|s| s.as_str()).unwrap_or("OPEN").to_string(),
        head: v.get("headRefName").and_then(|s| s.as_str()).unwrap_or("").to_string(),
        base: v.get("baseRefName").and_then(|s| s.as_str()).unwrap_or("").to_string(),
        is_draft: v.get("isDraft").and_then(|b| b.as_bool()).unwrap_or(false),
        author: v.pointer("/author/login").and_then(|s| s.as_str()).unwrap_or("").to_string(),
        updated_at: v.get("updatedAt").and_then(|s| s.as_str()).and_then(|s| s.parse().ok()).unwrap_or_else(chrono::Utc::now),
        author_avatar_url: None,
        author_is_bot: false,
        created_at: None,
        additions: None,
        deletions: None,
        review_decision: None,
        mergeable: None,
        merge_state_status: None,
        auto_merge: None,
        merge_queue: None,
        labels: Vec::new(),
        checks_summary: None,
        repo: None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Bucket {
    Passed,
    Failed,
    Pending,
    Skipped,
}

/// Classify one `statusCheckRollup` entry (a CheckRun or a StatusContext).
pub(crate) fn check_bucket(v: &Value) -> Bucket {
    let s = |key: &str| v.get(key).and_then(Value::as_str).unwrap_or_default().to_ascii_uppercase();
    let is_run = v.get("__typename").and_then(Value::as_str) == Some("CheckRun") || v.get("status").is_some();
    if is_run {
        if s("status") != "COMPLETED" {
            return Bucket::Pending;
        }
        return match s("conclusion").as_str() {
            "SUCCESS" => Bucket::Passed,
            "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => Bucket::Failed,
            _ => Bucket::Skipped,
        };
    }
    match s("state").as_str() {
        "SUCCESS" => Bucket::Passed,
        "FAILURE" | "ERROR" => Bucket::Failed,
        "PENDING" | "EXPECTED" => Bucket::Pending,
        _ => Bucket::Skipped,
    }
}

/// The workflow run a check belongs to, when the source names it exactly:
/// (workflow id, triggering event, run id). The `gh` rollup carries none of
/// these, so its checks never match and always stay visible.
fn check_run_identity(v: &Value) -> Option<(u64, &str, u64)> {
    let run = v.pointer("/checkSuite/workflowRun")?;
    let workflow = run.pointer("/workflow/databaseId")?.as_u64()?;
    let event = run.get("event")?.as_str().filter(|s| !s.is_empty())?;
    Some((workflow, event, run.get("databaseId")?.as_u64()?))
}

/// Drop cancelled jobs from a workflow run that a newer run of the same
/// workflow and event replaced on this commit. Name-based deduplication
/// misses jobs cancelled before their names were evaluated, so they linger
/// as phantom failures beside the current round. Only cancelled jobs go:
/// a superseded failure stays, and so does every check whose run is not
/// named exactly, since hiding a current failure is the worse mistake.
/// Run ids grow with creation and a rerun keeps its id, so rerunning an
/// old round cannot make it the current one again.
pub(crate) fn without_superseded_cancelled(rollup: &[Value]) -> Vec<&Value> {
    let mut current: std::collections::HashMap<(u64, &str), u64> = std::collections::HashMap::new();
    for v in rollup {
        if let Some((workflow, event, run)) = check_run_identity(v) {
            let newest = current.entry((workflow, event)).or_default();
            *newest = (*newest).max(run);
        }
    }
    rollup
        .iter()
        .filter(|v| {
            let cancelled = v.get("conclusion").and_then(Value::as_str).is_some_and(|c| c.eq_ignore_ascii_case("CANCELLED"));
            if !cancelled {
                return true;
            }
            match check_run_identity(v) {
                Some((workflow, event, run)) => current.get(&(workflow, event)).is_none_or(|newest| run >= *newest),
                None => true,
            }
        })
        .collect()
}

pub(crate) fn summarize_checks(rollup: &[Value]) -> PrChecksSummary {
    let visible = without_superseded_cancelled(rollup);
    let mut out = PrChecksSummary { total: visible.len() as u32, ..Default::default() };
    for v in visible {
        match check_bucket(v) {
            Bucket::Passed => out.passed += 1,
            Bucket::Failed => out.failed += 1,
            Bucket::Pending => out.pending += 1,
            Bucket::Skipped => out.skipped += 1,
        }
    }
    out
}

/// Avatar URL for a GraphQL actor, which `gh --json` returns without one. GitHub
/// redirects `{host}/{login}.png` to the avatar CDN (also on Enterprise hosts).
pub(crate) fn avatar_url(pr_url: &str, login: &str, is_bot: bool) -> Option<String> {
    if login.is_empty() || is_bot || login.starts_with("app/") {
        return None;
    }
    let rest = pr_url.strip_prefix("https://").or_else(|| pr_url.strip_prefix("http://"))?;
    let host = rest.split('/').next().filter(|h| !h.is_empty())?;
    Some(format!("https://{host}/{login}.png?size=40"))
}

/// `autoMergeRequest` as `gh --json` returns it; null when auto-merge is off.
pub(crate) fn parse_auto_merge(v: Option<&Value>) -> Option<PrAutoMerge> {
    let v = v.filter(|v| v.is_object())?;
    let method = v.get("mergeMethod").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("SQUASH");
    Some(PrAutoMerge {
        enabled_by: v.pointer("/enabledBy/login").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned),
        merge_method: method.to_ascii_lowercase(),
    })
}

fn parse_time(v: &Value, key: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    v.get(key).and_then(Value::as_str).and_then(|s| s.parse().ok())
}

/// `parse_pr` plus the list and detail extras.
pub(crate) fn parse_pr_extended(v: &Value) -> Option<PullRequest> {
    let mut pr = parse_pr(v)?;
    pr.author_is_bot = v.pointer("/author/is_bot").and_then(Value::as_bool).unwrap_or(false);
    pr.author_avatar_url = avatar_url(&pr.url, &pr.author, pr.author_is_bot);
    pr.created_at = parse_time(v, "createdAt");
    pr.additions = v.get("additions").and_then(Value::as_u64).map(|n| n as u32);
    pr.deletions = v.get("deletions").and_then(Value::as_u64).map(|n| n as u32);
    pr.review_decision = v.get("reviewDecision").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    pr.mergeable = v.get("mergeable").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    pr.merge_state_status = v.get("mergeStateStatus").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    pr.auto_merge = parse_auto_merge(v.get("autoMergeRequest"));
    pr.labels = v
        .get("labels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(20)
        .filter_map(|l| {
            Some(PrLabel {
                name: l.get("name")?.as_str()?.to_owned(),
                color: l.get("color").and_then(Value::as_str).unwrap_or_default().to_owned(),
            })
        })
        .collect();
    pr.checks_summary = v.get("statusCheckRollup").and_then(Value::as_array).map(|a| summarize_checks(a));
    Some(pr)
}

pub async fn commit_all(cwd: &Path, message: &str) -> Result<String> {
    commit_all_excluding(cwd, message, &[]).await
}

pub async fn has_changes(cwd: &Path) -> bool {
    // A guard check, not display: settings that hide untracked files or
    // submodule changes must not make a dirty checkout read as clean.
    let args = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"];
    run(cwd, "git", &args).await.map(|s| !s.trim().is_empty()).unwrap_or(false)
}

/// `has_changes`, leaving out `exclude` (the nested members of a group folder).
pub async fn has_changes_excluding(cwd: &Path, exclude: &[String]) -> bool {
    Repo::new(cwd).status_porcelain(exclude).await.is_ok_and(|lines| !lines.is_empty())
}

/// `commit_all`, never adding `exclude` (the nested members of a group folder).
pub async fn commit_all_excluding(cwd: &Path, message: &str, exclude: &[String]) -> Result<String> {
    // Before staging: `git add -A` would mark a conflicted file resolved
    // with its markers still inside, and the commit would keep them.
    if let Some(blocker) = conflict_marker_blocker(cwd, CommitScope::All, exclude).await {
        bail!(blocker);
    }
    let excludes = koko_git::exclude_pathspecs(exclude);
    let mut add = vec!["add", "-A", "--", "."];
    add.extend(excludes.iter().map(String::as_str));
    run(cwd, "git", &add).await?;
    let cleanup = Repo::new(cwd).commit_message_cleanup().await;
    let mut commit = vec!["commit", "-q"];
    commit.extend(cleanup);
    commit.extend(["-m", message]);
    run(cwd, "git", &commit).await?;
    run(cwd, "git", &["rev-parse", "HEAD"]).await
}

/// A git operation in progress in this repository, by its marker in the git dir.
pub async fn operation_in_progress(cwd: &Path) -> Option<String> {
    let git_dir = run(cwd, "git", &["rev-parse", "--absolute-git-dir"]).await.ok()?;
    let dir = Path::new(&git_dir);
    for (marker, name) in [
        ("MERGE_HEAD", "merge"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("BISECT_LOG", "bisect"),
    ] {
        if dir.join(marker).exists() {
            return Some(name.to_string());
        }
    }
    None
}

/// How a paused operation is ended, for cleanup copy. A bisect ends with
/// reset; the rest finish or abort.
pub fn paused_operation_action(operation: &str) -> String {
    if operation == "bisect" { "reset the bisect".into() } else { format!("finish or abort the {operation}") }
}

/// Which files a commit would include, for the conflict marker check.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CommitScope {
    /// Every tracked change, as `git add -A` would stage it.
    All,
    /// Only what is already staged.
    Staged,
    /// Any dirty tracked file, staged or not (the shared write blocker).
    AnyDirty,
}

/// Counts of conflict marker lines by kind: start, base, end. The separator
/// line is not counted, so a lone separator in ordinary content stays valid.
fn marker_counts(content: &[u8], size: usize) -> [usize; 3] {
    let mut counts = [0; 3];
    for line in content.split(|byte| *byte == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        for (index, mark) in (*b"<|>").into_iter().enumerate() {
            // Exactly `size` marks, then a space or the end of the line.
            // A longer run is a different size, not this file's marker.
            if line.len() >= size && line[..size].iter().all(|byte| *byte == mark) && line.get(size).is_none_or(|byte| *byte == b' ') {
                counts[index] += 1;
            }
        }
    }
    counts
}

/// The `conflict-marker-size` attribute for each path, defaulting to 7.
/// Read from attributes directly, so a file marked binary for diffs (where
/// no diff ever showed the markers) is still checked by its content.
async fn marker_sizes(cwd: &Path, paths: &[String]) -> std::collections::HashMap<String, usize> {
    let mut sizes = std::collections::HashMap::new();
    if paths.is_empty() {
        return sizes;
    }
    let mut args = vec!["check-attr", "-z", "conflict-marker-size", "--"];
    args.extend(paths.iter().map(String::as_str));
    if let Ok(out) = run(cwd, "git", &args).await {
        let mut fields = out.split('\0');
        while let (Some(path), Some(_attr), Some(value)) = (fields.next(), fields.next(), fields.next()) {
            if let Ok(size) = value.parse::<usize>()
                && size > 0
            {
                sizes.insert(path.to_string(), size);
            }
        }
    }
    sizes
}

/// Marker counts the file already had before the merge: the most any one
/// pre-merge version held (HEAD, the incoming head, the index stages).
/// Marker lines already there, such as documentation about merges, are
/// not the unresolved merge's doing and must not block the commit.
async fn baseline_marker_counts(cwd: &Path, path: &str, size: usize) -> [usize; 3] {
    let mut baseline = [0; 3];
    for source in [
        format!("HEAD:{path}"),
        format!("MERGE_HEAD:{path}"),
        format!("CHERRY_PICK_HEAD:{path}"),
        format!("REVERT_HEAD:{path}"),
        format!(":1:{path}"),
        format!(":2:{path}"),
        format!(":3:{path}"),
    ] {
        if let Ok(content) = run(cwd, "git", &["show", &source]).await {
            let counts = marker_counts(content.as_bytes(), size);
            for index in 0..3 {
                baseline[index] = baseline[index].max(counts[index]);
            }
        }
    }
    baseline
}

/// Why this commit must pause: a file it would include is still unmerged,
/// or holds more conflict markers than it had before the merge. `None`
/// when clear, and always `None` outside a merge-like operation, so
/// marker-like content written on purpose commits normally.
async fn conflict_marker_blocker(cwd: &Path, scope: CommitScope, exclude: &[String]) -> Option<String> {
    let porcelain = run(cwd, "git", &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).await.ok()?;
    let files = parse_porcelain_z(&porcelain);
    if operation_in_progress(cwd).await.is_none() && !files.iter().any(|file| file.conflicted) {
        return None;
    }
    let excluded = |path: &str| {
        exclude.iter().any(|entry| {
            let entry = entry.trim_end_matches('/');
            path == entry || path.strip_prefix(entry).is_some_and(|rest| rest.starts_with('/'))
        })
    };
    let candidates: Vec<&GitFileStatus> = files
        .iter()
        .filter(|file| !file.untracked && !excluded(&file.path))
        .filter(|file| match scope {
            CommitScope::All | CommitScope::AnyDirty => true,
            CommitScope::Staged => file.staged,
        })
        .collect();
    // An unmerged file included in a commit-everything would be staged as
    // if resolved, whatever its content now holds.
    if scope == CommitScope::All {
        let unmerged: Vec<&str> = candidates.iter().filter(|file| file.conflicted).map(|file| file.path.as_str()).collect();
        if !unmerged.is_empty() {
            return Some(format!(
                "{} still {} unresolved merge conflicts. Resolve them before committing.",
                unmerged.join(", "),
                if unmerged.len() == 1 { "has" } else { "have" }
            ));
        }
    }
    let paths: Vec<String> = candidates.iter().map(|file| file.path.clone()).collect();
    let sizes = marker_sizes(cwd, &paths).await;
    let mut blocked: Vec<&str> = Vec::new();
    for file in candidates {
        let size = sizes.get(&file.path).copied().unwrap_or(7);
        let mut contents: Vec<Vec<u8>> = Vec::new();
        if scope != CommitScope::Staged
            && let Ok(content) = tokio::fs::read(cwd.join(&file.path)).await
        {
            contents.push(content);
        }
        if scope != CommitScope::All
            && (file.staged || file.conflicted)
            && let Ok(content) = run(cwd, "git", &["show", &format!(":{}", file.path)]).await
        {
            contents.push(content.into_bytes());
        }
        let mut baseline: Option<[usize; 3]> = None;
        for content in &contents {
            let counts = marker_counts(content, size);
            if counts == [0; 3] {
                continue;
            }
            let baseline = match baseline {
                Some(baseline) => baseline,
                None => {
                    let found = baseline_marker_counts(cwd, file.old_path.as_deref().unwrap_or(&file.path), size).await;
                    baseline = Some(found);
                    found
                }
            };
            if (0..3).any(|index| counts[index] > baseline[index]) {
                blocked.push(&file.path);
                break;
            }
        }
    }
    if blocked.is_empty() {
        None
    } else {
        Some(format!(
            "{} still {} unresolved conflict markers. Resolve them before committing.",
            blocked.join(", "),
            if blocked.len() == 1 { "contains" } else { "contain" }
        ))
    }
}

/// Why committing or pushing must pause here, named for the person: a detached
/// HEAD, unresolved conflicts, or a git operation in progress. `None` when clear.
pub async fn write_blocker(cwd: &Path) -> Option<String> {
    let status = status(cwd).await.ok()?;
    if !status.is_git {
        return Some(status.issue.clone().unwrap_or_else(|| "This folder is not a git repository.".to_string()));
    }
    // Name the file still holding conflict markers, not just a count.
    if (status.conflicted_files > 0 || status.operation.is_some())
        && let Some(blocker) = conflict_marker_blocker(cwd, CommitScope::AnyDirty, &[]).await
    {
        return Some(blocker);
    }
    if status.conflicted_files > 0 {
        return Some(format!(
            "{} {} merge conflicts. Resolve them before committing or pushing.",
            status.conflicted_files,
            if status.conflicted_files == 1 { "file has" } else { "files have" }
        ));
    }
    if let Some(operation) = &status.operation {
        return Some(format!("A git {operation} is in progress. Finish or abort it before committing or pushing."));
    }
    if status.branch.is_none() {
        return Some("HEAD is detached, so there is no branch to commit to or push. Switch to a branch first.".to_string());
    }
    None
}

/// The remote a push goes to: `origin` when present, else the first remote.
pub async fn push_remote(cwd: &Path) -> Option<String> {
    let remotes = run(cwd, "git", &["remote"]).await.ok()?;
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|name| !name.is_empty()).collect();
    names.iter().find(|name| **name == "origin").or_else(|| names.first()).map(|name| name.to_string())
}

/// Commits on HEAD that no remote branch has yet.
pub async fn unpushed_count(cwd: &Path) -> u32 {
    run(cwd, "git", &["rev-list", "--count", "HEAD", "--not", "--remotes"])
        .await
        .ok()
        .and_then(|count| count.trim().parse().ok())
        .unwrap_or(0)
}

/// Whether anything is staged (the index differs from HEAD).
pub async fn has_staged(cwd: &Path) -> bool {
    // A staged submodule update counts even when submodule changes are
    // hidden by setting; git itself would commit it.
    let args = ["diff", "--cached", "--name-only", "--ignore-submodules=none"];
    run(cwd, "git", &args).await.is_ok_and(|names| !names.trim().is_empty())
}

/// Commit with the exact `message`: every change when `include_unstaged`, else
/// the staged changes only (unstaged and untracked files stay in the tree).
pub async fn commit_changes(cwd: &Path, message: &str, include_unstaged: bool, exclude: &[String]) -> Result<String> {
    if include_unstaged {
        if let Some(blocker) = write_blocker(cwd).await {
            bail!(blocker);
        }
        return commit_all_excluding(cwd, message, exclude).await;
    }
    // Staged only: the marker check covers exactly the staged files, and
    // runs first so it can name the file instead of a generic blocker.
    if let Some(blocker) = conflict_marker_blocker(cwd, CommitScope::Staged, exclude).await {
        bail!(blocker);
    }
    if let Some(blocker) = write_blocker(cwd).await {
        bail!(blocker);
    }
    if !has_staged(cwd).await {
        bail!("Nothing is staged. Stage files first, or include unstaged changes.");
    }
    let cleanup = Repo::new(cwd).commit_message_cleanup().await;
    let mut commit = vec!["commit", "-q"];
    commit.extend(cleanup);
    commit.extend(["-m", message]);
    run(cwd, "git", &commit).await?;
    run(cwd, "git", &["rev-parse", "HEAD"]).await
}

/// Parse `git status --porcelain=v1 -z` into per-file staged/unstaged state.
/// The `-z` form keeps paths with spaces or quotes literal, and a staged
/// rename/copy carries its original path as the following NUL field.
pub(crate) fn parse_porcelain_z(porcelain: &str) -> Vec<GitFileStatus> {
    let mut files = Vec::new();
    let mut fields = porcelain.split('\0');
    while let Some(entry) = fields.next() {
        let mut chars = entry.chars();
        let (Some(x), Some(y), Some(' ')) = (chars.next(), chars.next(), chars.next()) else { continue };
        let path = chars.as_str().to_string();
        if path.is_empty() {
            continue;
        }
        let old_path = if x == 'R' || x == 'C' { fields.next().map(str::to_string) } else { None };
        let conflicted = x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D');
        files.push(GitFileStatus {
            path,
            old_path,
            staged: !conflicted && x != ' ' && x != '?',
            unstaged: !conflicted && y != ' ' && y != '?',
            untracked: x == '?' && y == '?',
            conflicted,
        });
    }
    files
}

/// A client-supplied path must stay inside the checkout: relative, no `..`,
/// no `.git` segment, no pathspec magic of its own (callers add `:(literal)`).
/// Paths from the changes list are relative to the repository top, with
/// forward slashes on every platform. Backslash segments are checked too, so
/// a Windows separator cannot smuggle a `..` or `.git` past this check, and
/// a drive prefix is not a relative path. The `.git` check ignores case,
/// matching case-insensitive filesystems.
fn safe_paths(paths: &[String]) -> Result<Vec<String>> {
    if paths.is_empty() {
        bail!("No files were named.");
    }
    let mut out: Vec<String> = Vec::new();
    for path in paths {
        let mut chars = path.chars();
        let drive = matches!((chars.next(), chars.next()), (Some(letter), Some(':')) if letter.is_ascii_alphabetic());
        let bad = path.is_empty()
            || drive
            || path.contains('\0')
            || path.split(['/', '\\']).any(|part| part.is_empty() || part == "." || part == ".." || part.eq_ignore_ascii_case(".git"));
        if bad {
            bail!("{path:?} is not a file inside this repository.");
        }
        if !out.contains(path) {
            out.push(path.clone());
        }
    }
    Ok(out)
}

/// The repository top the changes list names paths from. A project folder
/// can sit inside a larger repository, so file actions run here, not in
/// the project folder, where a top-relative path would match nothing or
/// the wrong file. When the top cannot be determined the action is
/// refused whole: acting on an unchecked path is worse than an error.
async fn repo_top(cwd: &Path) -> Result<PathBuf> {
    Repo::new(cwd)
        .toplevel()
        .await
        .map_err(|_| anyhow!("Could not find the top of this repository, so no files were changed. Refresh the changes and try again."))
}

/// Where `cwd` sits inside its repository, as git spells it (`pkg/`, or
/// empty at the top). Git resolves a symlinked folder to the same prefix
/// the status list used, so this is the folder bound for a client limited
/// to its own projects.
async fn folder_prefix(cwd: &Path) -> Result<String> {
    run(cwd, "git", &["rev-parse", "--show-prefix"])
        .await
        .map_err(|_| anyhow!("Could not find the top of this repository, so no files were changed. Refresh the changes and try again."))
}

/// Whether a top-relative `path` is inside the folder at `prefix`. The
/// prefix ends with a slash, so a sibling folder with a longer name that
/// merely starts the same way stays outside. Case is ignored, matching
/// case-insensitive filesystems where a tracked path and the folder on
/// disk can differ only in case.
fn within_folder(prefix: &str, path: &str) -> bool {
    prefix.is_empty() || path.to_lowercase().starts_with(&prefix.to_lowercase())
}

/// Refuse paths outside the project folder for a client limited to its
/// own projects, before anything changes. Resolving from the repository
/// top must not widen what such a client can reach, and a rename whose
/// original name sits outside the folder is outside too, since unstaging
/// or discarding it would restore that original.
async fn check_folder_limit(cwd: &Path, paths: &[String], limit_to_folder: bool) -> Result<()> {
    if !limit_to_folder {
        return Ok(());
    }
    let prefix = folder_prefix(cwd).await?;
    if prefix.is_empty() {
        return Ok(());
    }
    for path in paths {
        if !within_folder(&prefix, path) {
            bail!("{path} is outside this project folder, so it was not changed.");
        }
    }
    let current = status(cwd).await?;
    for path in paths {
        if let Some(old) = current.files.iter().find(|file| &file.path == path).and_then(|file| file.old_path.as_deref())
            && !within_folder(&prefix, old)
        {
            bail!("{path} was renamed from {old}, which is outside this project folder, so it was not changed.");
        }
    }
    Ok(())
}

/// The changes list for one caller. A client limited to its own projects
/// is only offered files inside the project folder, rename originals
/// included, with counts to match; everyone else sees the whole
/// repository, as the list always showed.
pub async fn status_for(cwd: &Path, limit_to_folder: bool) -> Result<GitStatus> {
    let mut current = status(cwd).await?;
    if !limit_to_folder || !current.is_git {
        return Ok(current);
    }
    let prefix = folder_prefix(cwd).await?;
    if prefix.is_empty() {
        return Ok(current);
    }
    current
        .files
        .retain(|file| within_folder(&prefix, &file.path) && file.old_path.as_deref().is_none_or(|old| within_folder(&prefix, old)));
    current.dirty_files = current.files.len() as u32;
    current.staged_files = current.files.iter().filter(|file| file.staged).count() as u32;
    current.unstaged_files = current.files.iter().filter(|file| file.unstaged || file.untracked).count() as u32;
    current.conflicted_files = current.files.iter().filter(|file| file.conflicted).count() as u32;
    Ok(current)
}

fn literal(path: &str) -> String {
    format!(":(literal){path}")
}

/// Why staging writes pause here. Unlike committing, staging a conflict
/// resolution and working on a detached HEAD are ordinary, so only a missing
/// repository blocks stage/unstage; discard and stash also pause while a git
/// operation is in progress.
async fn staging_blocker(cwd: &Path, destructive: bool) -> Option<String> {
    let status = status(cwd).await.ok()?;
    if !status.is_git {
        return Some(status.issue.clone().unwrap_or_else(|| "This folder is not a git repository.".to_string()));
    }
    if destructive && let Some(operation) = &status.operation {
        return Some(format!("A git {operation} is in progress. Finish or abort it first."));
    }
    None
}

/// Stage whole files (`git add -A`, so deletions and renames stage too).
/// Staging deliberately uses the real index; checkpoint snapshots keep their
/// own temporary index and still capture the full working tree.
pub async fn stage_paths(cwd: &Path, paths: &[String], limit_to_folder: bool) -> Result<GitStatus> {
    let paths = safe_paths(paths)?;
    if let Some(blocker) = staging_blocker(cwd, false).await {
        bail!(blocker);
    }
    check_folder_limit(cwd, &paths, limit_to_folder).await?;
    let top = repo_top(cwd).await?;
    let specs: Vec<String> = paths.iter().map(|p| literal(p)).collect();
    let mut args = vec!["add", "-A", "--"];
    args.extend(specs.iter().map(String::as_str));
    run(&top, "git", &args).await?;
    status_for(cwd, limit_to_folder).await
}

/// Unstage whole files, leaving the working tree as it is. Before the first
/// commit there is no HEAD to restore the index from, so the entry is
/// removed from the index instead.
pub async fn unstage_paths(cwd: &Path, paths: &[String], limit_to_folder: bool) -> Result<GitStatus> {
    let paths = safe_paths(paths)?;
    if let Some(blocker) = staging_blocker(cwd, false).await {
        bail!(blocker);
    }
    check_folder_limit(cwd, &paths, limit_to_folder).await?;
    let top = repo_top(cwd).await?;
    let specs: Vec<String> = paths.iter().map(|p| literal(p)).collect();
    let has_head = run(&top, "git", &["rev-parse", "--verify", "-q", "HEAD"]).await.is_ok();
    let mut args = if has_head { vec!["restore", "--staged", "--"] } else { vec!["rm", "-q", "--cached", "-r", "--"] };
    args.extend(specs.iter().map(String::as_str));
    run(&top, "git", &args).await?;
    status_for(cwd, limit_to_folder).await
}

/// Validate one renderer-built hunk patch for `path` (#109): both file
/// headers name that same safe relative path, read whole so a path with
/// spaces or non-ASCII bytes matches the form git wrote, or `/dev/null` on
/// one side for an added file. Exactly one hunk, and the body is bounded by the `@@`
/// header counts rather than prefix sniffing, so a deleted line whose text
/// starts with `--` cannot pose as a header. Rename, copy, mode and binary
/// patches fall back to whole-file staging, and a new file may only arrive
/// as a regular file: a hunk never stages a symlink or a gitlink in place
/// of the file it names.
/// One path as git quotes it in a patch header when it holds non-ASCII or
/// control bytes: C-style escapes inside double quotes, UTF-8 bytes as octal.
fn quoted_git_path(path: &str) -> String {
    let mut out = String::from("\"");
    for byte in path.bytes() {
        match byte {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\t' => out.push_str("\\t"),
            0x20..=0x7e => out.push(byte as char),
            _ => out.push_str(&format!("\\{byte:03o}")),
        }
    }
    out.push('"');
    out
}

/// Whether one `---`/`+++` header names `path` on its side. Git writes the
/// plain path, the plain path with a trailing tab when the path holds a
/// space, or the quoted path; `/dev/null` is the added or deleted side.
fn hunk_header_names(header: Option<&str>, prefix: &str, path: &str) -> bool {
    let Some(header) = header else { return false };
    if header == "/dev/null" {
        return true;
    }
    let plain = format!("{prefix}{path}");
    header == plain || header.strip_suffix('\t') == Some(plain.as_str()) || header == quoted_git_path(&plain)
}

/// One hunk header's position and line counts: `@@ -oldStart,oldCount
/// +newStart,newCount @@`. The trailing context after the second `@@` is
/// display text (a function name, or the decoded-as note) and never part
/// of the key.
#[derive(Clone, Copy, PartialEq, Eq)]
struct HunkKey {
    old_start: usize,
    old_count: usize,
    new_start: usize,
    new_count: usize,
}

fn parse_hunk_key(line: &str) -> Option<HunkKey> {
    if !line.starts_with("@@ ") {
        return None;
    }
    let mut parts = line.split_whitespace();
    if parts.next()? != "@@" {
        return None;
    }
    let parse = |part: Option<&str>, sign: char| -> Option<(usize, usize)> {
        let part = part?.strip_prefix(sign)?;
        match part.split_once(',') {
            Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
            None => Some((part.parse().ok()?, 1)),
        }
    };
    let (old_start, old_count) = parse(parts.next(), '-')?;
    let (new_start, new_count) = parse(parts.next(), '+')?;
    if parts.next()? != "@@" {
        return None;
    }
    Some(HunkKey { old_start, old_count, new_start, new_count })
}

/// The counted body lines of one display hunk, plus a trailing
/// no-newline marker. An empty context line reads as one space, the form
/// git writes, so the two spellings match.
fn hunk_body<'a>(lines: &mut std::iter::Peekable<impl Iterator<Item = &'a str>>, key: HunkKey) -> Option<Vec<String>> {
    let (mut old_left, mut new_left) = (key.old_count, key.new_count);
    let mut body = Vec::new();
    while old_left > 0 || new_left > 0 {
        let line = lines.next()?;
        if line.starts_with('\\') {
            body.push(line.to_string());
            continue;
        }
        match line.chars().next() {
            Some(' ') | None => {
                old_left = old_left.checked_sub(1)?;
                new_left = new_left.checked_sub(1)?;
            }
            Some('-') => old_left = old_left.checked_sub(1)?,
            Some('+') => new_left = new_left.checked_sub(1)?,
            _ => return None,
        }
        body.push(if line.is_empty() { " ".to_string() } else { line.to_string() });
    }
    if lines.peek().is_some_and(|line| line.starts_with('\\')) {
        body.push(lines.next()?.to_string());
    }
    Some(body)
}

/// Every hunk of a decoded display patch, in order.
fn display_hunks(patch: &str) -> Vec<(HunkKey, Vec<String>)> {
    let mut lines = patch.lines().peekable();
    let mut hunks = Vec::new();
    while let Some(line) = lines.next() {
        if let Some(key) = parse_hunk_key(line) {
            match hunk_body(&mut lines, key) {
                Some(body) => hunks.push((key, body)),
                None => break,
            }
        }
    }
    hunks
}

/// The header lines, key, and body of one renderer-built hunk fragment.
fn fragment_parts(patch: &str) -> Option<(Vec<&str>, HunkKey, Vec<String>)> {
    let mut lines = patch.lines().peekable();
    let mut header = Vec::new();
    while let Some(line) = lines.next() {
        if let Some(key) = parse_hunk_key(line) {
            let body = hunk_body(&mut lines, key)?;
            return Some((header, key, body));
        }
        header.push(line);
    }
    None
}

/// Every hunk of one raw patch section as bytes ready to apply: the
/// header cut at the second `@@` so no display note or decoded trailing
/// context rides along, then the counted body lines exactly as git
/// wrote them, in the file's own encoding.
fn raw_hunks(section: &[u8]) -> Vec<(HunkKey, Vec<u8>)> {
    let lines: Vec<&[u8]> = section.split_inclusive(|byte| *byte == b'\n').collect();
    let mut hunks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        // The key and the kept header are the ASCII prefix up to the
        // second `@@`; what follows it is context in the file encoding.
        let header_end = line.windows(3).skip(3).position(|window| window == b" @@").map(|at| at + 3 + 3);
        let key = header_end.and_then(|end| std::str::from_utf8(&line[..end]).ok()).and_then(parse_hunk_key);
        let (Some(header_end), Some(key)) = (header_end, key) else {
            i += 1;
            continue;
        };
        let mut hunk = line[..header_end].to_vec();
        hunk.push(b'\n');
        i += 1;
        let (mut old_left, mut new_left) = (key.old_count, key.new_count);
        let mut complete = true;
        while old_left > 0 || new_left > 0 {
            let Some(body_line) = lines.get(i) else {
                complete = false;
                break;
            };
            i += 1;
            if body_line.starts_with(b"\\") {
                hunk.extend_from_slice(body_line);
                continue;
            }
            let counted = match body_line.first() {
                Some(b' ') | Some(b'\n') | Some(b'\r') | None => match (old_left.checked_sub(1), new_left.checked_sub(1)) {
                    (Some(old), Some(new)) => {
                        old_left = old;
                        new_left = new;
                        true
                    }
                    _ => false,
                },
                Some(b'-') => match old_left.checked_sub(1) {
                    Some(old) => {
                        old_left = old;
                        true
                    }
                    None => false,
                },
                Some(b'+') => match new_left.checked_sub(1) {
                    Some(new) => {
                        new_left = new;
                        true
                    }
                    None => false,
                },
                _ => false,
            };
            if !counted {
                complete = false;
                break;
            }
            hunk.extend_from_slice(body_line);
        }
        if !complete {
            break;
        }
        if lines.get(i).is_some_and(|line| line.starts_with(b"\\")) {
            hunk.extend_from_slice(lines[i]);
            i += 1;
        }
        if !hunk.ends_with(b"\n") {
            hunk.push(b'\n');
        }
        hunks.push((key, hunk));
    }
    hunks
}

/// The raw hunk in `raw` whose decoded display form is exactly the
/// fragment the renderer sent, or `None` when the file moved since the
/// diff was read. Decoding runs per file section, as it did for the
/// display patch, so a later hunk keeps the section encoding even
/// though only the first hunk header carries the decoded-as note.
fn match_raw_hunk(raw: &[u8], key: HunkKey, body: &[String]) -> Option<Vec<u8>> {
    let mut sections: Vec<&[u8]> = Vec::new();
    let (mut start, mut pos) = (0, 0);
    while pos < raw.len() {
        let end = raw[pos..].iter().position(|byte| *byte == b'\n').map_or(raw.len(), |at| pos + at + 1);
        if pos > start && raw[pos..end].starts_with(b"diff --git ") {
            sections.push(&raw[start..pos]);
            start = pos;
        }
        pos = end;
    }
    if start < raw.len() || sections.is_empty() {
        sections.push(&raw[start..]);
    }
    for section in sections {
        let raw_hunks = raw_hunks(section);
        let shown = display_hunks(&decode_patch(section));
        if raw_hunks.len() != shown.len() {
            continue;
        }
        for ((raw_key, raw_hunk), (shown_key, shown_body)) in raw_hunks.into_iter().zip(shown) {
            if raw_key == key && shown_key == key && shown_body.as_slice() == body {
                return Some(raw_hunk);
            }
        }
    }
    None
}

/// One raw `git diff` for hunk matching. A failed read (no HEAD yet, the
/// path is gone) is no candidate, never an error of its own. The
/// no-index form exits 1 when the file differs, which is the answer.
async fn git_diff_bytes(cwd: &Path, args: &[String]) -> Option<Vec<u8>> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = spawn(cwd, "git", &args, std::process::Stdio::null()).ok()?.wait_with_output().await.ok()?;
    (out.status.success() || (out.status.code() == Some(1) && args.contains(&"--no-index"))).then_some(out.stdout)
}

/// The patch to apply for one display fragment, rebuilt from a fresh raw
/// diff of the same file so the index receives the file's original
/// bytes, never the decoded display text. Staging reads the index
/// against the working tree first, then HEAD against the working tree
/// (the uncommitted source the renderer staged from, which also covers
/// a partly staged file), then an untracked file against nothing.
/// Unstaging reads HEAD against the index, the staged source. `None`
/// when no current hunk decodes to the fragment: the file moved since
/// the diff was read, and nothing is applied.
async fn raw_hunk_patch(cwd: &Path, path: &str, patch: &str, reverse: bool) -> Option<Vec<u8>> {
    let (header, key, body) = fragment_parts(patch)?;
    let spec = literal(path);
    let base: Vec<String> =
        ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"].iter().map(|arg| arg.to_string()).collect();
    let mut candidates: Vec<Vec<String>> = Vec::new();
    if reverse {
        candidates.push([base, vec!["--cached".into(), "--".into(), spec.clone()]].concat());
    } else {
        candidates.push([base.clone(), vec!["--".into(), spec.clone()]].concat());
        candidates.push([base, vec!["HEAD".into(), "--".into(), spec.clone()]].concat());
    }
    for args in &candidates {
        if let Some(raw) = git_diff_bytes(cwd, args).await
            && let Some(hunk) = match_raw_hunk(&raw, key, &body)
        {
            let mut applied = header.join("\n").into_bytes();
            applied.push(b'\n');
            applied.extend_from_slice(&hunk);
            return Some(applied);
        }
    }
    if !reverse {
        let in_index = run(cwd, "git", &["ls-files", "-s", "--", &spec]).await.is_ok_and(|out| !out.trim().is_empty());
        if !in_index {
            let args: Vec<String> = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", path]
                .iter()
                .map(|arg| arg.to_string())
                .collect();
            if let Some(raw) = git_diff_bytes(cwd, &args).await
                && let Some(hunk) = match_raw_hunk(&raw, key, &body)
            {
                let mut applied = header.join("\n").into_bytes();
                applied.push(b'\n');
                applied.extend_from_slice(&hunk);
                return Some(applied);
            }
        }
    }
    None
}

fn validate_hunk_patch(patch: &str, path: &str) -> Result<()> {
    if patch.len() > 1024 * 1024 {
        bail!("That hunk is too large to stage on its own. Stage the whole file instead.");
    }
    let mut lines = patch.lines();
    let first = lines.next().unwrap_or_default();
    let plain_first = format!("diff --git a/{path} b/{path}");
    let quoted_first = format!("diff --git {} {}", quoted_git_path(&format!("a/{path}")), quoted_git_path(&format!("b/{path}")));
    if first != plain_first && first != quoted_first {
        bail!("That hunk does not name {path}. Refresh the changes and try again.");
    }
    let mut old_header: Option<&str> = None;
    let mut new_header: Option<&str> = None;
    let mut counts: Option<(usize, usize)> = None;
    for line in lines.by_ref() {
        if let Some(rest) = line.strip_prefix("--- ") {
            if old_header.is_some() || new_header.is_some() {
                bail!("That hunk carries more than one change. Refresh the changes and try again.");
            }
            old_header = Some(rest);
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            if new_header.is_some() || old_header.is_none() {
                bail!("That hunk carries more than one change. Refresh the changes and try again.");
            }
            new_header = Some(rest);
        } else if line.starts_with("@@ ") {
            counts = parse_hunk_key(line).map(|key| (key.old_count, key.new_count));
            if counts.is_none() {
                bail!("That hunk header is not readable. Refresh the changes and try again.");
            }
            break;
        } else if let Some(mode) = line.strip_prefix("new file mode ") {
            // Only a regular file stages by hunk. A symlink (120000) or
            // gitlink (160000) mode would put a different kind of entry in
            // the index than the file the hunk names, so it stages whole.
            if mode != "100644" && mode != "100755" {
                bail!("That change cannot be staged by hunk. Stage the whole file instead.");
            }
            continue;
        } else if let Some(rest) = line.strip_prefix("index ") {
            // `index <old>..<new>` with an optional regular file mode.
            let mut parts = rest.split_whitespace();
            let hashes = parts.next().unwrap_or_default();
            let mode = parts.next();
            if !hashes.contains("..") || parts.next().is_some() || mode.is_some_and(|mode| mode != "100644" && mode != "100755") {
                bail!("That change cannot be staged by hunk. Stage the whole file instead.");
            }
            continue;
        } else {
            bail!("That change cannot be staged by hunk. Stage the whole file instead.");
        }
    }
    if !hunk_header_names(old_header, "a/", path)
        || !hunk_header_names(new_header, "b/", path)
        || (old_header == Some("/dev/null") && new_header == Some("/dev/null"))
    {
        bail!("That hunk does not name {path}. Refresh the changes and try again.");
    }
    let Some((mut old_left, mut new_left)) = counts else {
        bail!("That hunk is empty. Refresh the changes and try again.");
    };
    for line in lines {
        if old_left == 0 && new_left == 0 {
            if line.starts_with("\\") {
                continue;
            }
            if line.is_empty() {
                continue;
            }
            bail!("That hunk carries more than one change. Refresh the changes and try again.");
        }
        match line.chars().next() {
            Some(' ') | None => {
                old_left = old_left.checked_sub(1).ok_or_else(|| anyhow!("That hunk does not match its header."))?;
                new_left = new_left.checked_sub(1).ok_or_else(|| anyhow!("That hunk does not match its header."))?;
            }
            Some('-') => old_left = old_left.checked_sub(1).ok_or_else(|| anyhow!("That hunk does not match its header."))?,
            Some('+') => new_left = new_left.checked_sub(1).ok_or_else(|| anyhow!("That hunk does not match its header."))?,
            Some('\\') => continue,
            _ => bail!("That hunk does not match its header. Refresh the changes and try again."),
        }
    }
    if old_left != 0 || new_left != 0 {
        bail!("That hunk is incomplete. Refresh the changes and try again.");
    }
    Ok(())
}

/// Stage or unstage one hunk: apply its patch to the index only, leaving the
/// working tree untouched. The renderer sends the decoded display
/// fragment, which for a legacy-encoded file is not the file bytes, so
/// the applied patch is rebuilt from a fresh raw diff (`raw_hunk_patch`)
/// and the display text, decoded-as note included, never reaches the
/// index. A hunk that no longer matches (part of it already staged, or
/// the file moved since the diff was read) fails whole, with nothing
/// applied.
pub async fn stage_patch(cwd: &Path, path: &str, patch: &str, reverse: bool, limit_to_folder: bool) -> Result<GitStatus> {
    let paths = safe_paths(&[path.to_string()])?;
    let path = &paths[0];
    if let Some(blocker) = staging_blocker(cwd, false).await {
        bail!(blocker);
    }
    check_folder_limit(cwd, &paths, limit_to_folder).await?;
    // The patch headers name the path from the repository top, so the raw
    // diff is read and the hunk applied there, not in the project folder.
    let top = repo_top(cwd).await?;
    validate_hunk_patch(patch, path)?;
    let mismatch = format!(
        "That hunk does not match the {} version anymore. Refresh the changes and try again.",
        if reverse { "staged" } else { "index" }
    );
    let Some(applied) = raw_hunk_patch(&top, path, patch, reverse).await else {
        bail!(mismatch);
    };
    let mut args = vec!["apply", "--cached", "--whitespace=nowarn"];
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    run_stdin_bytes(&top, "git", &args, &applied).await.map_err(|_| anyhow!(mismatch))?;
    status_for(cwd, limit_to_folder).await
}

/// Clear the read-only flag on `root` and, for a folder, everything inside
/// it. Windows refuses to delete a read-only file, so clearing the flag is
/// part of the confirmed deletion of a named untracked path, and it never
/// reaches past that path: symlinks are left alone, so a link inside the
/// folder cannot clear flags on its target outside it.
fn clear_readonly_tree(root: &Path) -> std::io::Result<()> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(path) = stack.pop() {
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if metadata.file_type().is_symlink() {
            continue;
        }
        let mut permissions = metadata.permissions();
        if permissions.readonly() {
            // On Unix, clearing read-only the plain way would make the
            // file world writable. Add owner write instead, plus owner
            // execute on folders so their contents can be removed.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = permissions.mode() | if metadata.is_dir() { 0o300 } else { 0o200 };
                permissions = std::fs::Permissions::from_mode(mode);
            }
            #[cfg(not(unix))]
            #[allow(clippy::permissions_set_readonly_false, reason = "Unix uses owner-only PermissionsExt above")]
            permissions.set_readonly(false);
            std::fs::set_permissions(&path, permissions)?;
        }
        if metadata.is_dir() {
            for entry in std::fs::read_dir(&path)? {
                stack.push(entry?.path());
            }
        }
    }
    Ok(())
}

/// Why a confirmed untracked deletion failed, in plain words. A file held
/// open by another program, or refused by the system, is named as locked or
/// refused, never as a path problem.
fn delete_error(path: &str, error: &std::io::Error) -> anyhow::Error {
    // Windows sharing and lock violations (32, 33) mean another program
    // holds the file. The same numbers mean other things elsewhere.
    let locked = error.kind() == std::io::ErrorKind::PermissionDenied || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)));
    if locked {
        anyhow!("{path} could not be deleted. It may be open in another program, or the system refused. Close it there, then try again.")
    } else {
        anyhow!("delete {path}: {error}")
    }
}

/// Delete one confirmed untracked path, file or folder.
fn delete_untracked(full: &Path, path: &str) -> Result<()> {
    let delete = || -> std::io::Result<()> {
        clear_readonly_tree(full)?;
        if full.is_dir() && !full.is_symlink() {
            std::fs::remove_dir_all(full)
        } else if full.exists() || full.is_symlink() {
            std::fs::remove_file(full)
        } else {
            Ok(())
        }
    };
    delete().map_err(|error| delete_error(path, &error))
}

/// Discard whole files. A tracked file returns to HEAD, staged and unstaged
/// changes both; a file only staged (never committed) and an untracked file
/// are deleted. A staged rename restores the original and removes the new
/// name. The client has already confirmed, naming each file.
///
/// Paths are handled one by one and the first failure stops the rest, so a
/// multi-file failure names what was discarded and what is still there. A
/// path whose deletion only partly completed, such as a folder that fails
/// midway, is listed as still there, never as discarded.
pub async fn discard_paths(cwd: &Path, paths: &[String], limit_to_folder: bool) -> Result<GitStatus> {
    let paths = safe_paths(paths)?;
    if let Some(blocker) = staging_blocker(cwd, true).await {
        bail!(blocker);
    }
    check_folder_limit(cwd, &paths, limit_to_folder).await?;
    // Every path, rename originals included, resolves from the top, so an
    // untracked file is deleted where the list named it, not under the
    // project folder.
    let top = repo_top(cwd).await?;
    let before = status(cwd).await?;
    let mut discarded: Vec<&str> = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        let entry = before.files.iter().find(|f| &f.path == path);
        if let Err(error) = discard_one(&top, path, entry).await {
            if paths.len() == 1 {
                return Err(error);
            }
            let message = error.to_string();
            let message = message.trim_end();
            let message = if message.ends_with(['.', '!', '?']) { message.to_string() } else { format!("{message}.") };
            let done = if discarded.is_empty() { "none".to_string() } else { discarded.join(", ") };
            bail!("{message} Discarded: {done}. Still there: {}.", paths[index..].join(", "));
        }
        discarded.push(path);
    }
    status_for(cwd, limit_to_folder).await
}

async fn discard_one(cwd: &Path, path: &str, entry: Option<&GitFileStatus>) -> Result<()> {
    match entry {
        Some(entry) if entry.untracked => delete_untracked(&cwd.join(path), path),
        Some(entry) => {
            if let Some(old) = &entry.old_path {
                // The original name may be back in the working tree as a new
                // untracked or ignored file. Restoring the rename over it
                // would overwrite a file the confirmation never named, so
                // refuse whole. A case-only rename names the same file on a
                // case-insensitive filesystem and stays discardable, and an
                // original still in the index is not a recreated file.
                if !old.eq_ignore_ascii_case(path) && std::fs::symlink_metadata(cwd.join(old)).is_ok() {
                    let in_index = run(cwd, "git", &["ls-files", "-z", "--error-unmatch", "--", &literal(old)])
                        .await
                        .is_ok_and(|out| out.split('\0').any(|name| name == old));
                    if !in_index {
                        bail!(
                            "{old} is back in the working tree. Discarding {path} would overwrite it, so nothing was discarded. Move {old} first, then discard {path}."
                        );
                    }
                }
                // A staged rename: bring the original back, drop the new name.
                run(cwd, "git", &["restore", "--source=HEAD", "--staged", "--worktree", "--", &literal(old)]).await?;
                let _ = run(cwd, "git", &["rm", "-q", "-f", "--cached", "--", &literal(path)]).await;
                let full = cwd.join(path);
                if full.exists() || full.is_symlink() {
                    std::fs::remove_file(&full).with_context(|| format!("delete {path}"))?;
                }
                Ok(())
            } else if run(cwd, "git", &["cat-file", "-e", &format!("HEAD:{path}")]).await.is_ok() {
                run(cwd, "git", &["restore", "--source=HEAD", "--staged", "--worktree", "--", &literal(path)]).await.map(|_| ())
            } else {
                // Staged but never committed: removing it is the discard.
                run(cwd, "git", &["rm", "-q", "-f", "--", &literal(path)]).await.map(|_| ())
            }
        }
        None => bail!("{path} has no changes to discard."),
    }
}

/// One stash write at a time per repository, so a Koko create, pop or drop
/// cannot shift the list between another action's identity check and the
/// action itself. Worktrees share one stash list, so the key is the common
/// git directory, not the checkout path.
async fn stash_write_guard(cwd: &Path) -> tokio::sync::OwnedMutexGuard<()> {
    let key = match run(cwd, "git", &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await {
        Ok(dir) => PathBuf::from(dir),
        Err(_) => cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf()),
    };
    static LOCKS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>>> =
        std::sync::OnceLock::new();
    let lock = {
        let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.entry(key).or_default().clone()
    };
    lock.lock_owned().await
}

/// Stash the working tree (staged and unstaged), optionally with untracked
/// files. Nothing to stash is named, not a silent success.
pub async fn stash_create(cwd: &Path, message: Option<&str>, include_untracked: bool) -> Result<GitStatus> {
    let _guard = stash_write_guard(cwd).await;
    if let Some(blocker) = staging_blocker(cwd, true).await {
        bail!(blocker);
    }
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    if let Some(message) = message.map(str::trim).filter(|m| !m.is_empty()) {
        args.extend(["-m", message]);
    }
    let out = run(cwd, "git", &args).await?;
    if out.contains("No local changes to save") {
        bail!("Nothing to stash. The working tree is clean{}.", if include_untracked { "" } else { " (untracked files are not included)" });
    }
    status(cwd).await
}

/// Stash entries, newest first, with messages and creation times.
pub async fn stash_list(cwd: &Path) -> Result<Vec<GitStash>> {
    if let Some(blocker) = staging_blocker(cwd, false).await {
        bail!(blocker);
    }
    let out = run(cwd, "git", &["stash", "list", "--format=%gd%x1f%H%x1f%ct%x1f%gs"]).await?;
    Ok(parse_stash_list(&out))
}

pub(crate) fn parse_stash_list(out: &str) -> Vec<GitStash> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.splitn(4, '\u{1f}');
            let reference = parts.next()?;
            let index: u32 = reference.strip_prefix("stash@{")?.strip_suffix('}')?.parse().ok()?;
            let id = parts.next()?.to_string();
            let created_at: i64 = parts.next()?.parse().ok()?;
            let message = parts.next().unwrap_or_default().to_string();
            Some(GitStash { index, id, message, created_at })
        })
        .collect()
}

/// Apply, pop or drop the stash the reader picked. The number alone is not
/// identity: entries shift as stashes are created, popped or dropped, so the
/// picked commit id must still sit at that number or nothing runs. Apply
/// acts on the commit id itself; pop and drop need the numbered reference,
/// checked here under the per-repository stash write guard. A conflicted
/// apply/pop is reported in plain language with the conflicted files named,
/// and the entry is kept (git keeps it on a conflicted pop too), so nothing
/// is lost silently.
pub async fn stash_action(cwd: &Path, action: &str, index: u32, expected_id: Option<&str>) -> Result<GitStatus> {
    let Some(expected_id) = expected_id.map(str::trim).filter(|id| !id.is_empty()) else {
        bail!("Update Koko to apply, pop or drop a stash safely. Nothing was changed.");
    };
    let _guard = stash_write_guard(cwd).await;
    if let Some(blocker) = staging_blocker(cwd, true).await {
        bail!(blocker);
    }
    let reference = format!("stash@{{{index}}}");
    let picked = stash_list(cwd).await?.into_iter().find(|stash| stash.index == index);
    match picked {
        Some(stash) if stash.id == expected_id => {}
        _ => bail!("The stash list changed. Nothing was applied, popped or dropped. Pick again from the refreshed list."),
    }
    let target = if action == "apply" { expected_id } else { &reference };
    if let Err(error) = run(cwd, "git", &["stash", action, target]).await {
        let after = status(cwd).await.ok();
        let conflicted: Vec<String> =
            after.as_ref().map(|s| s.files.iter().filter(|f| f.conflicted).map(|f| f.path.clone()).collect()).unwrap_or_default();
        if !conflicted.is_empty() {
            bail!(
                "{} {reference} conflicted in {}. Resolve the conflicts, then stage those files. The stash entry was kept.",
                if action == "pop" { "Popping" } else { "Applying" },
                conflicted.join(", ")
            );
        }
        return Err(error);
    }
    status(cwd).await
}

/// Push the current branch as its own action. A force push uses
/// `--force-with-lease` and only when the confirmation names this exact
/// branch and remote. A non-fast-forward rejection is explained, not raw.
pub async fn push_branch(
    cwd: &Path,
    force: bool,
    confirm_branch: Option<&str>,
    confirm_remote: Option<&str>,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<GitPushResult> {
    if let Some(blocker) = write_blocker(cwd).await {
        bail!(blocker);
    }
    let branch = run(cwd, "git", &["symbolic-ref", "--short", "HEAD"]).await?;
    let Some(remote) = push_remote(cwd).await else {
        bail!("This repository has no remote to push {branch} to. Add one first.");
    };
    if force && (confirm_branch != Some(branch.as_str()) || confirm_remote != Some(remote.as_str())) {
        bail!(
            "Force push needs an explicit confirmation naming the branch and remote it overwrites: {branch} on {remote}. Nothing was pushed."
        );
    }
    if force {
        // Refresh the remote-tracking branch so the lease guards the remote
        // tip as it stands now, the one the confirmation agreed to overwrite.
        // The fetch talks to the remote too, so cancel stops it as well.
        let fetched = match cancel {
            Some(token) => run_cancellable(cwd, "git", &["fetch", &remote, &branch], token).await?,
            None => Some(run(cwd, "git", &["fetch", &remote, &branch]).await?),
        };
        if fetched.is_none() {
            return Ok(GitPushResult {
                branch,
                remote,
                ahead: unpushed_count(cwd).await,
                forced: force,
                cancelled: true,
                repos: Vec::new(),
            });
        }
    }
    let mut args = vec!["push", "-u"];
    if force {
        args.push("--force-with-lease");
    }
    args.extend([remote.as_str(), branch.as_str()]);
    // The checks above are local and quick. Stopping before the push
    // starts is the same cancelled result with nothing sent.
    let pushed = match cancel {
        Some(token) => run_cancellable(cwd, "git", &args, token).await,
        None => run(cwd, "git", &args).await.map(Some),
    };
    if let Ok(None) = pushed {
        return Ok(GitPushResult { branch, remote, ahead: unpushed_count(cwd).await, forced: force, cancelled: true, repos: Vec::new() });
    }
    if let Err(error) = pushed {
        let text = error.to_string();
        if text.contains("non-fast-forward") || text.contains("[rejected]") || text.contains("fetch first") {
            bail!(
                "Push rejected: {remote}/{branch} has commits this branch does not (non-fast-forward). Pull and integrate them first, or force push to overwrite {branch} on {remote}.\n{text}"
            );
        }
        return Err(error);
    }
    Ok(GitPushResult { branch, remote, ahead: unpushed_count(cwd).await, forced: force, cancelled: false, repos: Vec::new() })
}

/// Whether the repository has any remote at all.
pub async fn has_any_remote(cwd: &Path) -> bool {
    run(cwd, "git", &["remote"]).await.is_ok_and(|names| !names.trim().is_empty())
}

/// Whether `origin` points at GitHub.
pub async fn has_github_remote(cwd: &Path) -> bool {
    run(cwd, "git", &["remote", "get-url", "origin"]).await.is_ok_and(|url| url.contains("github.com"))
}

/// Commits of HEAD that the base does not have. The base is its remote
/// counterpart while the local branch is only behind it, so commits that
/// merely arrived on the base never count as this branch's work; unpushed
/// or diverged local base commits stay in the comparison.
pub async fn commits_ahead_of(cwd: &Path, base: &str) -> u32 {
    let Some(base_ref) = Repo::new(cwd).comparison_base(base).await else { return 0 };
    run(cwd, "git", &["rev-list", "--count", &format!("{base_ref}..HEAD")])
        .await
        .map(|count| count.trim().parse().unwrap_or(0))
        .unwrap_or(0)
}

/// Diff of what would go into a PR: committed changes vs the base branch plus the working tree.
/// The base resolves as in `commits_ahead_of`.
pub async fn diff_against_base(cwd: &Path, base: &str) -> Result<String> {
    let base_ref = Repo::new(cwd).comparison_base(base).await.unwrap_or_else(|| base.to_string());
    let merge_base = run(cwd, "git", &["merge-base", &base_ref, "HEAD"]).await.or_else(|_| Ok::<_, anyhow::Error>(base_ref.clone()))?;
    run(cwd, "git", &["diff", "--no-color", "--stat", "-p", &merge_base]).await
}

pub async fn default_base_with(gh: &str, cwd: &Path) -> String {
    if let Ok(s) = run(cwd, gh, &["repo", "view", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"]).await
        && !s.is_empty()
    {
        return s;
    }
    local_base(cwd).await
}

pub async fn local_base(cwd: &Path) -> String {
    if let Ok(s) = run(cwd, "git", &["symbolic-ref", "refs/remotes/origin/HEAD"]).await
        && let Some(b) = s.rsplit('/').next()
    {
        return b.to_string();
    }
    "main".into()
}

pub async fn push_current(cwd: &Path) -> Result<()> {
    let branch = run(cwd, "git", &["symbolic-ref", "--short", "HEAD"]).await?;
    run(cwd, "git", &["push", "-u", "origin", &branch]).await.map(|_| ())
}

pub async fn pr_create_with(gh: &str, cwd: &Path, title: &str, body: &str, base: &str, draft: bool) -> Result<PullRequest> {
    let mut args = vec!["pr", "create", "--title", title, "--body", body, "--base", base];
    if draft {
        args.push("--draft");
    }
    run(cwd, gh, &args).await?;
    let json = run(cwd, gh, &["pr", "view", "--json", "number,title,url,state,headRefName,baseRefName,isDraft,author,updatedAt"]).await?;
    parse_pr(&serde_json::from_str::<Value>(&json)?).ok_or_else(|| anyhow!("could not read the created pull request"))
}

/// Replace a pull request's description (`gh pr edit <n> --body-file -`).
pub async fn pr_edit_body(gh: &str, cwd: &Path, number: u64, body: &str) -> Result<()> {
    run_stdin(cwd, gh, &["pr", "edit", &number.to_string(), "--body-file", "-"], body).await.map(|_| ())
}

/// `owner/repo#128` from `https://github.com/owner/repo/pull/128`.
pub fn pr_reference(url: &str) -> Option<String> {
    let rest = url.split_once("github.com/")?.1;
    let mut parts = rest.trim_end_matches('/').split('/');
    let (owner, repo, kind, number) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    (kind == "pull" && !owner.is_empty() && !repo.is_empty() && number.parse::<u64>().is_ok()).then(|| format!("{owner}/{repo}#{number}"))
}

/// The block appended to each pull request of a change across repositories.
pub fn cross_link_block(chat_title: &str, references: &[String]) -> String {
    let mut block = format!("---\nPart of a change across {} repositories (Koko chat “{chat_title}”):\n", references.len());
    for reference in references {
        block.push_str(&format!("- {reference}\n"));
    }
    block
}

/// One pull request by number, read on this machine: how a `#<number>`
/// reference in a prompt resolves at send time.
pub async fn pr_view(cwd: &Path, number: u64) -> Result<PullRequest> {
    let forge = crate::forge::Forge::detect(cwd).await?;
    if matches!(forge, crate::forge::Forge::Github) {
        pr_view_with("gh", cwd, number).await
    } else {
        Ok(forge.detail(cwd, number).await?.pull_request)
    }
}

pub async fn pr_view_with(gh: &str, cwd: &Path, number: u64) -> Result<PullRequest> {
    let number = number.to_string();
    let json = run(
        cwd,
        gh,
        &[
            "pr",
            "view",
            &number,
            "--json",
            "number,title,url,state,headRefName,baseRefName,isDraft,author,updatedAt,createdAt,additions,deletions,reviewDecision,mergeable,mergeStateStatus,autoMergeRequest,labels,statusCheckRollup",
        ],
    )
    .await?;
    let v: Value = serde_json::from_str(&json)?;
    parse_pr_extended(&v).ok_or_else(|| anyhow::anyhow!("GitHub's answer for pull request #{number} could not be read"))
}

/// How long reading recent pull request titles for writing-style inference
/// may take before generation proceeds without them.
const RECENT_PR_TITLES_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The newest pull request titles of the repository at `cwd`, for
/// writing-style inference. Best-effort: no GitHub CLI, no GitHub remote,
/// an unreachable connection, or a slow answer all yield an empty list and
/// generation falls back cleanly.
pub async fn recent_pr_titles(cwd: &Path, limit: usize) -> Vec<String> {
    if !gh_available().await || !has_github_remote(cwd).await {
        return Vec::new();
    }
    let limit = limit.to_string();
    let args = ["pr", "list", "--state", "all", "--limit", &limit, "--json", "title"];
    let call = run(cwd, "gh", &args);
    match tokio::time::timeout(RECENT_PR_TITLES_TIMEOUT, call).await {
        Ok(Ok(json)) => parse_pr_titles(&json),
        _ => Vec::new(),
    }
}

/// Titles from `gh pr list --json title`; anything unreadable is dropped.
fn parse_pr_titles(json: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<Value>(json) else { return Vec::new() };
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("title").and_then(Value::as_str).map(str::trim).filter(|title| !title.is_empty()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub async fn pr_list_with(gh: &str, cwd: &Path, state: &str, limit: u32) -> Result<Vec<PullRequest>> {
    let limit = limit.to_string();
    let json = run(
        cwd,
        gh,
        &[
            "pr",
            "list",
            "--state",
            state,
            "--limit",
            &limit,
            "--json",
            "number,title,url,state,headRefName,baseRefName,isDraft,author,updatedAt,createdAt,additions,deletions,reviewDecision,mergeable,mergeStateStatus,autoMergeRequest,labels,statusCheckRollup",
        ],
    )
    .await?;
    let v: Value = serde_json::from_str(&json)?;
    Ok(v.as_array().map(|a| a.iter().filter_map(parse_pr_extended).collect()).unwrap_or_default())
}

pub(crate) fn configured_koko_repo() -> Result<String> {
    let repo = std::env::var("KOKO_REPO").context("Set KOKO_REPO to the Koko project repository.")?;
    if !valid_koko_repo(&repo) {
        bail!("Set KOKO_REPO to a GitHub owner/repository name.");
    }
    Ok(repo)
}

fn valid_koko_repo(repo: &str) -> bool {
    repo.split_once('/').is_some_and(|(owner, project)| {
        [owner, project].iter().all(|part| {
            !part.is_empty() && !matches!(*part, "." | "..") && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        })
    })
}
/// How long one `gh api` call for the star prompt may take before it counts as a failure.
const STAR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// What one `gh api` call for the star prompt came back with.
enum GhAnswer {
    /// Exit 0: GitHub answered 2xx (204 for both routes).
    Ok,
    /// GitHub answered 404.
    NotFound,
    /// `gh` is not installed, or not signed in (its exit code 4, or its sign-in hint).
    Unavailable,
    /// Anything else: GitHub refused, the network failed, the call timed out.
    Failed(String),
}

async fn gh_api(gh: &str, args: &[&str]) -> GhAnswer {
    // `spawn` finds a gh installed after the daemon started, like every other gh call.
    let child = match spawn(&std::env::temp_dir(), gh, args, std::process::Stdio::null()) {
        Ok(child) => child,
        Err(error) => {
            let text = format!("{error:#}");
            return match classify(&text) {
                Some((Some(GhErrorKind::GhMissing), _)) => GhAnswer::Unavailable,
                _ => GhAnswer::Failed(text),
            };
        }
    };
    let out = match tokio::time::timeout(STAR_TIMEOUT, child.wait_with_output()).await {
        Err(_) => return GhAnswer::Failed("gh api timed out".into()),
        Ok(Err(error)) => return GhAnswer::Failed(format!("run gh: {error}")),
        Ok(Ok(out)) => out,
    };
    if out.status.success() {
        return GhAnswer::Ok;
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.code() == Some(4) || stderr.contains("gh auth login") {
        GhAnswer::Unavailable
    } else if stderr.contains("HTTP 404") {
        GhAnswer::NotFound
    } else {
        GhAnswer::Failed(format!("gh {}: {}", args.join(" "), stderr.trim()))
    }
}

/// `github.starred`: `gh api user/starred/<repo>` answers 204 when starred and 404 when not. A missing or
/// signed-out `gh` reads as "not starred" (the prompt still shows, and Star opens the page); any other
/// failure is an error, which the client takes as "skip the prompt this session".
pub async fn starred_with(gh: &str) -> Result<GithubStarredResult> {
    starred_in(gh, &configured_koko_repo()?).await
}

async fn starred_in(gh: &str, repo: &str) -> Result<GithubStarredResult> {
    let route = format!("user/starred/{repo}");
    let (starred, can_star) = match gh_api(gh, &["api", &route]).await {
        GhAnswer::Ok => (true, true),
        GhAnswer::NotFound => (false, true),
        GhAnswer::Unavailable => (false, false),
        GhAnswer::Failed(message) => return Err(anyhow!(message)),
    };
    Ok(GithubStarredResult { starred, can_star, repository: Some(repo.to_owned()) })
}

/// `github.star`: `gh api -X PUT user/starred/<repo>`.
pub async fn star_with(gh: &str) -> Result<()> {
    star_in(gh, &configured_koko_repo()?).await
}

async fn star_in(gh: &str, repo: &str) -> Result<()> {
    let route = format!("user/starred/{repo}");
    match gh_api(gh, &["api", "-X", "PUT", &route]).await {
        GhAnswer::Ok => Ok(()),
        GhAnswer::Unavailable => Err(anyhow!("GitHub CLI is not installed or not signed in")),
        GhAnswer::NotFound => Err(anyhow!("GitHub could not find {repo}")),
        GhAnswer::Failed(message) => Err(anyhow!(message)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn koko_repo_requires_two_literal_path_segments() {
        assert!(valid_koko_repo("koko-test/project"));
        for invalid in ["", "project", "koko-test/", "koko-test/..", "koko-test/project/extra", "https://github.com/koko-test/project"] {
            assert!(!valid_koko_repo(invalid), "{invalid}");
        }
    }

    #[test]
    fn pr_titles_parse_for_style_inference_and_drop_the_unreadable() {
        assert_eq!(
            parse_pr_titles(r#"[{"title":"feat: one"},{"title":"  fix: two  "},{"title":""},{"other":1},7]"#),
            vec!["feat: one".to_string(), "fix: two".to_string()]
        );
        assert!(parse_pr_titles("not json").is_empty());
        assert!(parse_pr_titles("{}").is_empty());
    }

    #[test]
    fn buckets_cover_every_conclusion_and_state() {
        let run = |status: &str, conclusion: &str| check_bucket(&json!({"__typename":"CheckRun","status":status,"conclusion":conclusion}));
        assert_eq!(run("IN_PROGRESS", ""), Bucket::Pending);
        assert_eq!(run("QUEUED", ""), Bucket::Pending);
        assert_eq!(run("COMPLETED", "SUCCESS"), Bucket::Passed);
        for c in ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"] {
            assert_eq!(run("COMPLETED", c), Bucket::Failed, "{c}");
        }
        for c in ["SKIPPED", "NEUTRAL", "STALE", ""] {
            assert_eq!(run("COMPLETED", c), Bucket::Skipped, "{c}");
        }
        let ctx = |state: &str| check_bucket(&json!({"__typename":"StatusContext","state":state}));
        assert_eq!(ctx("SUCCESS"), Bucket::Passed);
        assert_eq!(ctx("FAILURE"), Bucket::Failed);
        assert_eq!(ctx("ERROR"), Bucket::Failed);
        assert_eq!(ctx("PENDING"), Bucket::Pending);
        assert_eq!(ctx("EXPECTED"), Bucket::Pending);
    }

    #[test]
    fn cancelled_jobs_from_a_superseded_run_leave_the_summary_and_list() {
        let check = |name: &str, conclusion: &str, workflow: u64, event: &str, run: u64| {
            json!({"__typename":"CheckRun","name":name,"status":"COMPLETED","conclusion":conclusion,
                "checkSuite":{"workflowRun":{"databaseId":run,"event":event,"workflow":{"databaseId":workflow,"name":"CI"}}}})
        };
        let rollup = vec![
            // The replaced round: its cancelled job is the phantom, its failure stays.
            check("Tests (1/4)", "CANCELLED", 10, "pull_request", 100),
            check("lint", "FAILURE", 10, "pull_request", 100),
            // The current round: cancelled and failed jobs both still show.
            check("Tests (1/4)", "SUCCESS", 10, "pull_request", 200),
            check("docs", "CANCELLED", 10, "pull_request", 200),
            check("build", "FAILURE", 10, "pull_request", 200),
            // Another workflow and another event on the same commit are untouched,
            // even though their runs are older than the current CI round.
            check("release", "CANCELLED", 20, "pull_request", 50),
            check("push-ci", "CANCELLED", 10, "push", 60),
            // No exact run identity (the `gh` rollup shape): never hidden.
            json!({"__typename":"CheckRun","name":"external","status":"COMPLETED","conclusion":"CANCELLED","workflowName":"CI"}),
            json!({"__typename":"StatusContext","context":"deploy/preview","state":"FAILURE"}),
        ];
        let names: Vec<_> =
            without_superseded_cancelled(&rollup).into_iter().filter_map(|v| v.get("name").and_then(Value::as_str)).collect();
        assert_eq!(names, ["lint", "Tests (1/4)", "docs", "build", "release", "push-ci", "external"]);
        let s = summarize_checks(&rollup);
        assert_eq!((s.total, s.passed, s.failed, s.pending, s.skipped), (8, 1, 7, 0, 0));
    }

    #[test]
    fn a_rerun_of_the_old_round_does_not_become_current_again() {
        // The rerun keeps run 100 and starts after run 200 finished; only the
        // run id orders rounds, so its cancelled job stays superseded.
        let check = |name: &str, conclusion: &str, run: u64, started: &str| {
            json!({"__typename":"CheckRun","name":name,"status":"COMPLETED","conclusion":conclusion,"startedAt":started,
                "checkSuite":{"workflowRun":{"databaseId":run,"event":"pull_request","workflow":{"databaseId":10,"name":"CI"}}}})
        };
        let rollup =
            vec![check("Tests", "SUCCESS", 200, "2026-10-28T02:00:00Z"), check("Tests (2/4)", "CANCELLED", 100, "2026-10-28T03:00:00Z")];
        let visible = without_superseded_cancelled(&rollup);
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0]["name"], "Tests");
        // With no newer round, a lone cancelled run is the current one.
        assert_eq!(without_superseded_cancelled(&rollup[1..]).len(), 1);
    }

    #[test]
    fn list_entry_reduces_rollup_to_a_summary() {
        let v = json!({
            "number": 5, "title": "t", "url": "https://github.com/o/r/pull/5", "author": {"login": "ana", "is_bot": false},
            "additions": 12, "deletions": 3, "reviewDecision": "APPROVED", "mergeable": "CONFLICTING", "mergeStateStatus": "DIRTY",
            "autoMergeRequest": {"enabledBy": {"login": "kevin"}, "mergeMethod": "SQUASH"},
            "labels": [{"name": "bug", "color": "d73a4a"}],
            "statusCheckRollup": [
                {"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},
                {"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"},
                {"__typename":"CheckRun","status":"IN_PROGRESS"},
                {"__typename":"StatusContext","state":"SUCCESS"},
            ],
        });
        let pr = parse_pr_extended(&v).unwrap();
        let s = pr.checks_summary.unwrap();
        assert_eq!((s.total, s.passed, s.failed, s.pending, s.skipped), (4, 2, 1, 1, 0));
        assert_eq!(pr.additions, Some(12));
        assert_eq!(pr.mergeable.as_deref(), Some("CONFLICTING"));
        assert_eq!(pr.merge_state_status.as_deref(), Some("DIRTY"));
        let auto = pr.auto_merge.unwrap();
        assert_eq!((auto.enabled_by.as_deref(), auto.merge_method.as_str()), (Some("kevin"), "squash"));
        assert_eq!(pr.labels[0].name, "bug");
        assert_eq!(pr.author_avatar_url.as_deref(), Some("https://github.com/ana.png?size=40"));
    }

    #[test]
    fn background_reads_stay_out_of_the_last_quota_slice() {
        let json = r#"{"resources":{"core":{"limit":5000,"remaining":120,"reset":2000000000},"graphql":{"limit":5000,"remaining":4000,"reset":2000000000},"search":{"limit":30,"remaining":30,"reset":2000000000}}}"#;
        let mut pools = parse_quota_pools(json).unwrap();
        assert_eq!(pools.len(), 2, "search is not a pool a detail read spends");
        // Reserve for a 5000 limit is 100. At 120 remaining one read is
        // charged down to 110, the next to 100, and the one after refuses:
        // what is left belongs to a person asking.
        assert!(charge_background_read(&mut pools, 1_900_000_000).is_ok());
        assert!(charge_background_read(&mut pools, 1_900_000_000).is_ok());
        let refused = charge_background_read(&mut pools, 1_900_000_000).unwrap_err().to_string();
        assert!(refused.contains("reset at 2033-05-18T03:33:20Z"), "{refused}");
        // The refusal reaches clients as the rate-limit problem background
        // polling already pauses on, with the reset as its retry time.
        let (_, problem) = friendly_problem(anyhow!("{refused}"));
        let problem = problem.unwrap();
        assert_eq!(problem.subject.as_deref(), Some("gh_rate_limit"));
        assert_eq!(problem.action.unwrap().params.unwrap()["retry_at_ms"], 2_000_000_000_000_i64);
        // A stale reading whose reset has passed never refuses.
        assert!(charge_background_read(&mut pools, 2_000_000_001).is_ok());
        // An answer naming no pool cannot be measured and stays out of the way.
        assert!(parse_quota_pools("{}").is_none());
        assert!(parse_quota_pools("not json").is_none());
        // The reserve is two percent, floored and capped.
        assert_eq!(quota_reserve(5000), 100);
        assert_eq!(quota_reserve(60), 25);
        assert_eq!(quota_reserve(100_000), 250);
    }

    #[test]
    fn pr_errors_get_a_problem_and_next_steps() {
        let kind = |text: &str| friendly_problem(anyhow!("{text}")).1.map(|p| (p.kind, p.subject.unwrap_or_default()));
        let (missing, problem) = friendly_problem(anyhow!("run gh: program not found"));
        assert!(missing.starts_with(GH_MISSING) && missing.ends_with("(run gh: program not found)"), "{missing}");
        let problem = problem.unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::ToolMissing, Some("gh")));
        let action = problem.action.unwrap();
        assert_eq!((action.id.as_str(), action.params), ("install_tool", Some(serde_json::json!({"tool": "gh"}))));
        assert_eq!(problem.secondary.unwrap().id, "retry");
        assert_eq!(problem.detail.as_deref(), Some("run gh: program not found"));
        assert!(problem.retryable);
        let (auth, problem) = friendly_problem(anyhow!("gh pr list: To get started with GitHub CLI, please run:  gh auth login"));
        assert!(auth.starts_with("gh isn't signed in"), "{auth}");
        let problem = problem.unwrap();
        assert_eq!(problem.kind, ProblemKind::SignedOut);
        assert_eq!(problem.action.unwrap().params, Some(serde_json::json!({"provider": "gh"})));
        assert_eq!(kind("gh pr view 3: HTTP 403: Resource not accessible by integration"), Some((ProblemKind::Permission, "gh".into())));
        // A 403 rate limit is its own problem, not a permission problem, and
        // the reset the text names rides in the hint and the retry params.
        let (message, problem) = friendly_problem(anyhow!(
            "gh pr list: HTTP 403: API rate limit exceeded for user ID 7. Rate limit will reset at 2026-12-20T23:00:00Z."
        ));
        assert!(message.starts_with("GitHub rate limit reached."), "{message}");
        let problem = problem.unwrap();
        assert_eq!(
            (problem.kind, problem.subject.as_deref(), problem.title.as_deref()),
            (ProblemKind::Permission, Some("gh_rate_limit"), Some("GitHub rate limit reached"))
        );
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("2026-12-20T23:00:00Z")), "{:?}", problem.hint);
        let action = problem.action.unwrap();
        assert_eq!(action.id, "retry");
        assert!(
            action.params.as_ref().is_some_and(|params| params["retry_at_ms"].as_i64().is_some_and(|ms| ms > 0)),
            "{:?}",
            action.params
        );
        assert!(problem.secondary.is_none());
        // A rate limit mentioning the sign-in command is not signed out, and
        // a named wait is carried the same way.
        let (message, problem) = friendly_problem(anyhow!(
            "gh api x: You have exceeded a secondary rate limit. Please wait 5 minutes before you try again, or run gh auth login."
        ));
        assert!(message.starts_with("GitHub rate limit reached."), "{message}");
        let problem = problem.unwrap();
        assert_eq!(problem.subject.as_deref(), Some("gh_rate_limit"));
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("Wait 5 minutes")), "{:?}", problem.hint);
        assert_eq!(problem.action.unwrap().params, Some(serde_json::json!({ "retry_after_seconds": 300 })));
        // No reset named: the hint still says wait, with no invented time.
        let (_, problem) = friendly_problem(anyhow!("gh pr list: HTTP 429: Too many requests"));
        let problem = problem.unwrap();
        assert_eq!(problem.hint.as_deref(), Some("Wait for the limit to reset, then check again."));
        assert_eq!(problem.action.unwrap().params, None);
        assert_eq!(kind("gh api x: HTTP 404: Not Found"), Some((ProblemKind::NotFound, "gh".into())));
        assert_eq!(
            kind("gh pr list: none of the git remotes configured for this repository point to a known GitHub host"),
            Some((ProblemKind::NotFound, "github_remote".into()))
        );
        assert_eq!(friendly_problem(anyhow!("gh pr list: boom")), ("gh pr list: boom".to_string(), None));
        // Friendly text passes through again unchanged, so a second mapping never nests it.
        assert_eq!(friendly_problem(anyhow!("{missing}")).0, missing);
    }

    #[test]
    fn a_404_names_the_account_it_was_answered_for() {
        let known = GhNotFound { account: Some("work-account".into()), message: "gh pr list: HTTP 404: Not Found".into() };
        let (message, problem) = friendly_problem(known.into());
        assert!(message.starts_with("GitHub couldn't find this for the account `work-account`."), "{message}");
        assert!(message.contains("private repository"), "{message}");
        let problem = problem.unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::NotFound, Some("gh")));
        let hint = problem.hint.unwrap();
        assert!(hint.contains("`work-account`") && hint.contains("private repository"), "{hint}");
        let action = problem.action.unwrap();
        assert_eq!((action.id.as_str(), action.params), ("sign_in", Some(serde_json::json!({"provider": "gh"}))));
        assert_eq!(problem.secondary.unwrap().id, "retry");
        assert_eq!(problem.detail.as_deref(), Some("gh pr list: HTTP 404: Not Found"));

        // No account read: the generic copy, no guessed name and no sign-in offer.
        let unknown = GhNotFound { account: None, message: "gh pr list: HTTP 404: Not Found".into() };
        let (message, problem) = friendly_problem(unknown.into());
        assert!(message.starts_with("GitHub couldn't find this. GitHub answers the same way for a private repository"), "{message}");
        let problem = problem.unwrap();
        assert!(problem.hint.unwrap().contains("private repository"));
        assert!(problem.action.is_none() && problem.secondary.is_none());

        // A bare 404 text with no account read at failure time reads the same generic way.
        let (_, problem) = friendly_problem(anyhow!("gh api x: HTTP 404: Not Found"));
        let problem = problem.unwrap();
        assert_eq!(problem.kind, ProblemKind::NotFound);
        assert!(problem.action.is_none());

        // Non-404 failures are unchanged by the account reading.
        let (message, problem) = friendly_problem(anyhow!("gh pr view 3: HTTP 403: Resource not accessible by integration"));
        assert!(message.starts_with("GitHub refused this"), "{message}");
        assert_eq!(problem.unwrap().kind, ProblemKind::Permission);
    }

    #[test]
    fn auth_status_names_only_an_unambiguous_active_account() {
        let one = "github.com\n  ✓ Logged in to github.com account ana (keyring)\n  - Active account: true\n";
        assert_eq!(parse_gh_auth_status(one, None).as_deref(), Some("ana"));
        let two = "github.com\n  ✓ Logged in to github.com account ana (keyring)\n  - Active account: false\n  ✓ Logged in to github.com account work-ana (keyring)\n  - Active account: true\n";
        assert_eq!(parse_gh_auth_status(two, None).as_deref(), Some("work-ana"));
        // Two hosts, each with an active account: the repository's host decides, else no guess.
        let hosts = "github.com\n  ✓ Logged in to github.com account ana (keyring)\n  - Active account: true\nghe.example.com\n  ✓ Logged in to ghe.example.com account ana-work (keyring)\n  - Active account: true\n";
        assert_eq!(parse_gh_auth_status(hosts, Some("ghe.example.com")).as_deref(), Some("ana-work"));
        assert_eq!(parse_gh_auth_status(hosts, None), None);
        assert_eq!(parse_gh_auth_status(hosts, Some("other.example.com")), None);
        // The older wording, a signed-out status, and a name that is not a login.
        assert_eq!(parse_gh_auth_status("✓ Logged in to github.com as ana (keyring)\n", None).as_deref(), Some("ana"));
        assert_eq!(parse_gh_auth_status("You are not logged in to any GitHub hosts.\n", None), None);
        assert_eq!(parse_gh_auth_status("✓ Logged in to github.com account -bad- (keyring)\n", None), None);
        assert_eq!(remote_host("git@github.com:ana/repo.git").as_deref(), Some("github.com"));
        assert_eq!(remote_host("https://ghe.example.com/ana/repo.git").as_deref(), Some("ghe.example.com"));
    }

    #[tokio::test]
    async fn a_spawn_failure_keeps_its_cause() {
        let error = run(&std::env::temp_dir(), "koko-no-such-program-7f3a", &["--version"]).await.unwrap_err();
        let text = format!("{error:#}");
        assert!(text.starts_with("run koko-no-such-program-7f3a: "), "{text}");
        assert!(text.len() > "run koko-no-such-program-7f3a: ".len(), "{text}");
    }

    #[tokio::test]
    async fn a_missing_gh_is_asked_again_after_the_recheck_time() {
        use std::sync::atomic::{AtomicU32, Ordering};
        let slot = std::sync::Mutex::new(None);
        let probes = AtomicU32::new(0);
        let ask = |answer: bool| {
            let probes = &probes;
            move || async move {
                probes.fetch_add(1, Ordering::SeqCst);
                answer
            }
        };
        let long = std::time::Duration::from_secs(3600);
        assert!(!remembered(&slot, long, ask(false)).await);
        assert!(!remembered(&slot, long, ask(true)).await, "a fresh no stands");
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        // Once the no is older than the recheck time, gh is asked again, and then the yes stands for good.
        assert!(remembered(&slot, std::time::Duration::ZERO, ask(true)).await);
        assert!(remembered(&slot, std::time::Duration::ZERO, ask(false)).await);
        assert_eq!(probes.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn auto_merge_is_absent_when_null() {
        assert!(parse_auto_merge(Some(&json!(null))).is_none());
        assert!(parse_auto_merge(None).is_none());
        let rebase = parse_auto_merge(Some(&json!({"mergeMethod":"REBASE"}))).unwrap();
        assert_eq!((rebase.enabled_by, rebase.merge_method.as_str()), (None, "rebase"));
    }

    #[test]
    fn avatar_urls_skip_bots_and_follow_the_host() {
        assert_eq!(avatar_url("https://github.com/o/r/pull/1", "ana", false).as_deref(), Some("https://github.com/ana.png?size=40"));
        assert_eq!(
            avatar_url("https://ghe.example.com/o/r/pull/1", "ana", false).as_deref(),
            Some("https://ghe.example.com/ana.png?size=40")
        );
        assert!(avatar_url("https://github.com/o/r/pull/1", "dependabot", true).is_none());
        assert!(avatar_url("https://github.com/o/r/pull/1", "app/renovate", false).is_none());
        assert!(avatar_url("https://github.com/o/r/pull/1", "", false).is_none());
    }
}

#[cfg(test)]
mod group_link_tests {
    use super::*;

    #[test]
    fn cross_link_block_names_every_pull_request() {
        assert_eq!(pr_reference("https://github.com/acme/api/pull/128").as_deref(), Some("acme/api#128"));
        assert_eq!(pr_reference("https://github.com/acme/api/issues/3"), None);
        assert_eq!(
            cross_link_block("Add SSO to the admin console", &["acme/api#128".into(), "acme/web#77".into()]),
            "---\nPart of a change across 2 repositories (Koko chat “Add SSO to the admin console”):\n- acme/api#128\n- acme/web#77\n"
        );
    }
}

// The fake `gh` is a shell script; nothing here reaches GitHub.
#[cfg(all(test, unix))]
mod star_tests {
    use super::*;

    /// A fake `gh` that logs its arguments, then exits with `code` and prints `stderr`.
    fn fake(code: u8, stderr: &str) -> (Cleanup, String, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("koko-star-{}", uuid::Uuid::now_v7()));
        let log = dir.join("gh.log");
        let body = format!("#!/bin/sh\necho \"$@\" >> \"{}\"\necho '{stderr}' >&2\nexit {code}\n", log.display());
        let gh = crate::test_support::script(&dir, "gh", &body, "");
        (Cleanup(dir), gh.to_string_lossy().into_owned(), log)
    }

    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn starred_reads_204_and_404_and_treats_a_missing_or_signed_out_gh_as_not_starred() {
        let (_dir, gh, log) = fake(0, "");
        let yes = starred_in(&gh, "koko-test/project").await.unwrap();
        assert_eq!((yes.starred, yes.can_star), (true, true));
        assert_eq!(std::fs::read_to_string(&log).unwrap().trim(), "api user/starred/koko-test/project");

        let (_dir, gh, _) = fake(1, "gh: Not Found (HTTP 404)");
        let no = starred_in(&gh, "koko-test/project").await.unwrap();
        assert_eq!((no.starred, no.can_star), (false, true));

        let (_dir, gh, _) = fake(4, "To get started with GitHub CLI, please run:  gh auth login");
        let signed_out = starred_in(&gh, "koko-test/project").await.unwrap();
        assert_eq!((signed_out.starred, signed_out.can_star), (false, false));

        let missing = starred_in("/nonexistent/koko-test/gh", "koko-test/project").await.unwrap();
        assert_eq!((missing.starred, missing.can_star), (false, false));

        let (_dir, gh, _) = fake(1, "gh: Server Error (HTTP 502)");
        assert!(starred_in(&gh, "koko-test/project").await.is_err(), "another failure is an error: the client skips this session");
    }

    #[tokio::test]
    async fn a_404_reads_the_active_account_at_failure_time() {
        // A fake `gh`: the pull request call answers 404, `auth status` names the active account.
        let dir = std::env::temp_dir().join(format!("koko-notfound-{}", uuid::Uuid::now_v7()));
        let body = "#!/bin/sh\nif [ \"$1\" = auth ]; then\n  echo 'github.com'\n  echo '  Logged in to github.com account ana (keyring)'\n  echo '  - Active account: true'\n  exit 0\nfi\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n";
        let gh = crate::test_support::script(&dir, "gh", body, "");
        let _cleanup = Cleanup(dir.clone());
        let error = run(&dir, &gh.to_string_lossy(), &["pr", "list"]).await.unwrap_err();
        let (message, problem) = friendly_problem(error);
        assert!(message.starts_with("GitHub couldn't find this for the account `ana`."), "{message}");
        assert_eq!(problem.unwrap().action.unwrap().id, "sign_in");

        // `auth status` cannot say: the copy stays generic.
        let body = "#!/bin/sh\nif [ \"$1\" = auth ]; then echo 'You are not logged in to any GitHub hosts.' >&2; exit 1; fi\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n";
        let gh = crate::test_support::script(&dir, "gh", body, "");
        let error = run(&dir, &gh.to_string_lossy(), &["pr", "list"]).await.unwrap_err();
        let (message, problem) = friendly_problem(error);
        assert!(message.starts_with("GitHub couldn't find this. GitHub answers the same way"), "{message}");
        assert!(problem.unwrap().action.is_none());
    }

    #[tokio::test]
    async fn star_puts_only_the_configured_repository_and_reports_failures() {
        let (_dir, gh, log) = fake(0, "");
        star_in(&gh, "koko-test/project").await.unwrap();
        assert_eq!(std::fs::read_to_string(&log).unwrap().trim(), "api -X PUT user/starred/koko-test/project");

        let (_dir, gh, _) = fake(4, "gh auth login");
        assert!(star_in(&gh, "koko-test/project").await.unwrap_err().to_string().contains("not signed in"));
        assert!(star_in("/nonexistent/koko-test/gh", "koko-test/project").await.is_err());
        let (_dir, gh, _) = fake(1, "gh: Forbidden (HTTP 403)");
        assert!(star_in(&gh, "koko-test/project").await.unwrap_err().to_string().contains("403"));
    }

    #[tokio::test]
    async fn status_names_why_git_could_not_read_a_folder_instead_of_calling_it_plain() {
        let root = std::env::temp_dir().join(format!("koko-status-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let plain = status(&root).await.unwrap();
        assert!(!plain.is_git && plain.issue.is_none() && !plain.missing, "{plain:?}");
        std::fs::write(root.join(".git"), "garbage\n").unwrap();
        let unread = status(&root).await.unwrap();
        assert!(!unread.is_git);
        assert!(unread.issue.as_deref().is_some_and(|issue| issue.starts_with("Git could not read this folder:")), "{unread:?}");
        assert!(!unread.missing, "a folder git cannot read still exists");
        let gone = status(&root.join("gone")).await.unwrap();
        assert_eq!(gone.issue.as_deref(), Some("This folder no longer exists."));
        // A deleted folder is told apart from a plain one by type, not by its wording (#479).
        assert!(gone.missing && !gone.is_git);
        let wire = serde_json::to_value(&gone).unwrap();
        assert_eq!(wire["missing"], true);
        assert!(serde_json::to_value(&plain).unwrap().get("missing").is_none(), "left out when false, for older clients");
        std::fs::remove_dir_all(&root).unwrap();
    }
}

// Commit and push as separate actions (#303): staged-only commits, named
// blockers, explained rejections, and a confirmed force push.
#[cfg(test)]
mod commit_push_tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn repo(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-{name}-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        git(&dir, &["config", "core.autocrlf", "false"]);
        git(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        git(&dir, &["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        dir
    }

    #[tokio::test]
    async fn staged_only_commit_uses_the_exact_message_and_leaves_unstaged_behind() {
        let dir = repo("staged");
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        std::fs::write(dir.join("b.txt"), "untracked\n").unwrap();
        let status = status(&dir).await.unwrap();
        assert_eq!((status.staged_files, status.unstaged_files), (1, 1));
        commit_changes(&dir, "Exact subject\n\nExact body.", false, &[]).await.unwrap();
        assert_eq!(git(&dir, &["log", "-1", "--format=%B"]), "Exact subject\n\nExact body.");
        assert_eq!(git(&dir, &["status", "--porcelain"]), "?? b.txt");
        assert_eq!(unpushed_count(&dir).await, 2, "no remote: every commit is unpushed");
        // Nothing staged now: named, not silent.
        let error = commit_changes(&dir, "Nope", false, &[]).await.unwrap_err().to_string();
        assert!(error.contains("Nothing is staged"), "{error}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn commit_keeps_hash_lines_when_cleanup_is_strip() {
        let dir = repo("cleanup-strip");
        git(&dir, &["config", "commit.cleanup", "strip"]);
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        commit_changes(&dir, "#123 Staged\n\nBody.", false, &[]).await.unwrap();
        assert_eq!(git(&dir, &["log", "-1", "--format=%B"]), "#123 Staged\n\nBody.");
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        commit_changes(&dir, "#456 Everything\n\nBody.", true, &[]).await.unwrap();
        assert_eq!(git(&dir, &["log", "-1", "--format=%B"]), "#456 Everything\n\nBody.");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn staged_and_change_checks_ignore_settings_that_hide_changes() {
        let sub = repo("hide-sub");
        let dir = repo("hide-main");
        let sub_path = sub.to_str().unwrap().to_owned();
        git(&dir, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &sub_path, "sub"]);
        git(&dir, &["commit", "-q", "-m", "add sub"]);
        git(&dir, &["config", "status.showUntrackedFiles", "no"]);
        git(&dir, &["config", "diff.ignoreSubmodules", "all"]);
        git(&dir, &["config", "submodule.sub.ignore", "all"]);
        assert!(!has_changes(&dir).await, "genuinely clean");
        assert!(!has_staged(&dir).await);

        std::fs::write(dir.join("new.txt"), "hi\n").unwrap();
        assert!(has_changes(&dir).await, "hidden untracked file is still a change");
        std::fs::remove_file(dir.join("new.txt")).unwrap();

        // Stage a submodule update: it counts as staged even though the
        // setting hides it from a plain diff.
        std::fs::write(dir.join("sub/a.txt"), "two\n").unwrap();
        git(&dir.join("sub"), &["config", "user.name", "Test"]);
        git(&dir.join("sub"), &["config", "user.email", "test@example.com"]);
        git(&dir.join("sub"), &["commit", "-q", "-am", "edit"]);
        git(&dir, &["add", "sub"]);
        assert!(has_staged(&dir).await, "staged submodule update counts as staged");
        assert!(has_changes(&dir).await);
        commit_changes(&dir, "bump sub", false, &[]).await.unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&sub).unwrap();
    }

    #[tokio::test]
    async fn blockers_name_detached_head_conflicts_and_operations() {
        let dir = repo("blockers");
        git(&dir, &["checkout", "-q", "--detach"]);
        assert!(write_blocker(&dir).await.unwrap().contains("detached"));
        git(&dir, &["checkout", "-q", "main"]);
        std::fs::write(dir.join(".git/MERGE_HEAD"), git(&dir, &["rev-parse", "HEAD"])).unwrap();
        assert!(write_blocker(&dir).await.unwrap().contains("merge is in progress"));
        std::fs::remove_file(dir.join(".git/MERGE_HEAD")).unwrap();
        assert_eq!(write_blocker(&dir).await, None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn porcelain_z_keeps_spaced_paths_and_rename_origins() {
        let files = parse_porcelain_z("M  staged.txt\0 M both words.txt\0?? new file.txt\0R  renamed.txt\0old.txt\0UU clash.txt\0");
        assert_eq!(files.len(), 5);
        assert!(files[0].staged && !files[0].unstaged);
        assert_eq!(files[1].path, "both words.txt");
        assert!(files[1].unstaged);
        assert!(files[2].untracked);
        assert_eq!(files[3].old_path.as_deref(), Some("old.txt"));
        assert!(files[4].conflicted && !files[4].staged);
        let stashes = parse_stash_list(
            "stash@{0}\u{1f}abc123\u{1f}1700000000\u{1f}On main: work\nstash@{2}\u{1f}def456\u{1f}1699999999\u{1f}WIP on main: abc init\n",
        );
        assert_eq!(stashes.len(), 2);
        assert_eq!((stashes[0].index, stashes[0].id.as_str()), (0, "abc123"));
        assert_eq!((stashes[1].index, stashes[1].id.as_str()), (2, "def456"));
    }

    #[tokio::test]
    async fn stage_unstage_and_discard_work_per_file() {
        let dir = repo("staging");
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        let status = stage_paths(&dir, &["a.txt".into()], false).await.unwrap();
        assert_eq!((status.staged_files, status.unstaged_files), (1, 1));
        assert!(status.files.iter().find(|f| f.path == "a.txt").unwrap().staged);
        assert!(status.files.iter().find(|f| f.path == "b.txt").unwrap().untracked);
        // Unstage leaves the working tree alone.
        let status = unstage_paths(&dir, &["a.txt".into()], false).await.unwrap();
        assert_eq!(status.staged_files, 0);
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "two\n");
        // Stage both, then change a.txt again: discard removes staged and
        // unstaged changes together, and deletes the staged new file.
        stage_paths(&dir, &["a.txt".into(), "b.txt".into()], false).await.unwrap();
        std::fs::write(dir.join("a.txt"), "three\n").unwrap();
        let status = discard_paths(&dir, &["a.txt".into(), "b.txt".into()], false).await.unwrap();
        assert_eq!(status.dirty_files, 0);
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");
        assert!(!dir.join("b.txt").exists());
        // Untracked discard deletes; escaping paths are refused.
        std::fs::write(dir.join("c.txt"), "scratch\n").unwrap();
        discard_paths(&dir, &["c.txt".into()], false).await.unwrap();
        assert!(!dir.join("c.txt").exists());
        for bad in ["../outside.txt", "/etc/passwd", ".git/config", "", "..\\outside.txt", "C:\\outside.txt", ".GIT/config"] {
            assert!(stage_paths(&dir, &[bad.into()], false).await.is_err(), "{bad}");
        }
        let error = discard_paths(&dir, &["a.txt".into()], false).await.unwrap_err().to_string();
        assert!(error.contains("no changes to discard"), "{error}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn file_actions_work_from_a_project_inside_a_larger_repository() {
        // The project folder is one package of a larger repository. The
        // changes list names paths from the repository top, and every
        // action below takes those paths exactly as a client sends them.
        let dir = repo("nested-project");
        let pkg = dir.join("pkg");
        std::fs::create_dir_all(&pkg).unwrap();
        let lines: String = (1..=20).map(|n| format!("line {n}\n")).collect();
        std::fs::write(pkg.join("a.txt"), &lines).unwrap();
        std::fs::write(pkg.join("gone.txt"), "gone\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "package"]);

        let changed = lines.replace("line 2\n", "line two\n").replace("line 19\n", "line nineteen\n");
        std::fs::write(pkg.join("a.txt"), &changed).unwrap();
        std::fs::remove_file(pkg.join("gone.txt")).unwrap();
        std::fs::write(pkg.join("new.txt"), "new\n").unwrap();
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("root-new.txt"), "new\n").unwrap();
        let listed = status(&pkg).await.unwrap();
        let listed_paths: Vec<&str> = listed.files.iter().map(|file| file.path.as_str()).collect();
        for path in ["pkg/a.txt", "pkg/gone.txt", "pkg/new.txt", "a.txt", "root-new.txt"] {
            assert!(listed_paths.contains(&path), "{path} listed from the top: {listed_paths:?}");
        }

        // Hunk staging and unstaging from the project folder.
        let patch = git(&dir, &["diff", "--", "pkg/a.txt"]);
        let mut fragment: Vec<&str> = Vec::new();
        let mut hunks = 0;
        for line in patch.lines() {
            if line.starts_with("@@ ") {
                hunks += 1;
                if hunks == 2 {
                    break;
                }
            }
            fragment.push(line);
        }
        let fragment = fragment.join("\n");
        let status = stage_patch(&pkg, "pkg/a.txt", &fragment, false, false).await.unwrap();
        let file = status.files.iter().find(|file| file.path == "pkg/a.txt").unwrap();
        assert!(file.staged && file.unstaged, "one hunk staged from the package: {file:?}");
        assert!(git(&dir, &["diff", "--cached"]).contains("line two"));
        let status = stage_patch(&pkg, "pkg/a.txt", &fragment, true, false).await.unwrap();
        let file = status.files.iter().find(|file| file.path == "pkg/a.txt").unwrap();
        assert!(!file.staged && file.unstaged, "hunk unstaged again: {file:?}");

        // Stage a deletion, a new file, and a file above the project
        // folder, then unstage the one above it, all from the package.
        let status = stage_paths(&pkg, &["pkg/gone.txt".into(), "pkg/new.txt".into(), "a.txt".into()], false).await.unwrap();
        for path in ["pkg/gone.txt", "pkg/new.txt", "a.txt"] {
            assert!(status.files.iter().find(|file| file.path == path).unwrap().staged, "{path} staged: {status:?}");
        }
        let status = unstage_paths(&pkg, &["a.txt".into()], false).await.unwrap();
        assert!(!status.files.iter().find(|file| file.path == "a.txt").unwrap().staged, "above-folder file unstaged");
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "two\n");

        // Discard the staged deletion, the staged new file, and an
        // untracked file above the folder, then the tracked change.
        discard_paths(&pkg, &["pkg/gone.txt".into(), "pkg/new.txt".into(), "root-new.txt".into()], false).await.unwrap();
        assert_eq!(std::fs::read_to_string(pkg.join("gone.txt")).unwrap(), "gone\n", "deletion discarded");
        assert!(!pkg.join("new.txt").exists(), "staged new file discarded");
        assert!(!dir.join("root-new.txt").exists(), "untracked file above the folder discarded where it was listed");
        discard_paths(&pkg, &["pkg/a.txt".into(), "a.txt".into()], false).await.unwrap();
        assert_eq!(std::fs::read_to_string(pkg.join("a.txt")).unwrap(), lines);
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");

        // A client limited to this project is not offered files above it
        // and cannot change them through the repository top, while files
        // inside the folder still work.
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(pkg.join("a.txt"), &changed).unwrap();
        let offered = status_for(&pkg, true).await.unwrap();
        assert_eq!(offered.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["pkg/a.txt"], "{offered:?}");
        assert_eq!(offered.dirty_files, 1);
        let error = stage_paths(&pkg, &["a.txt".into()], true).await.unwrap_err().to_string();
        assert!(error.contains("outside this project folder"), "{error}");
        let error = discard_paths(&pkg, &["a.txt".into()], true).await.unwrap_err().to_string();
        assert!(error.contains("outside this project folder"), "{error}");
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "two\n", "nothing above the folder changed");
        assert!(git(&dir, &["diff", "--cached", "--name-only"]).is_empty(), "nothing staged");
        let status = stage_paths(&pkg, &["pkg/a.txt".into()], true).await.unwrap();
        assert_eq!(status.files.len(), 1, "limited list after staging: {status:?}");
        unstage_paths(&pkg, &["pkg/a.txt".into()], true).await.unwrap();
        discard_paths(&pkg, &["pkg/a.txt".into()], true).await.unwrap();

        // A rename into the folder still names its original above it:
        // limited discard refuses, unlimited discard restores the original.
        git(&dir, &["mv", "a.txt", "pkg/moved.txt"]);
        let error = discard_paths(&pkg, &["pkg/moved.txt".into()], true).await.unwrap_err().to_string();
        assert!(error.contains("renamed from a.txt"), "{error}");
        assert!(pkg.join("moved.txt").exists(), "rename untouched");
        discard_paths(&pkg, &["pkg/moved.txt".into()], false).await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n", "original restored at the top");
        assert!(!pkg.join("moved.txt").exists());

        // No repository top, no change: a plain folder refuses plainly.
        let plain = std::env::temp_dir().join(format!("koko-nested-plain-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::write(plain.join("a.txt"), "scratch\n").unwrap();
        let error = discard_paths(&plain, &["a.txt".into()], false).await.unwrap_err().to_string();
        assert!(error.contains("not a git repository"), "{error}");
        assert!(plain.join("a.txt").exists(), "nothing deleted without a repository top");
        std::fs::remove_dir_all(&plain).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn discarding_readonly_untracked_files_and_folders_works() {
        let dir = repo("discard-readonly");
        let readonly = |path: &Path| {
            let mut permissions = std::fs::metadata(path).unwrap().permissions();
            permissions.set_readonly(true);
            std::fs::set_permissions(path, permissions).unwrap();
        };
        // One read-only untracked file, and read-only files inside a folder.
        // Windows refuses to delete these until the flag is cleared.
        std::fs::write(dir.join("locked-flag.txt"), "scratch\n").unwrap();
        readonly(&dir.join("locked-flag.txt"));
        std::fs::create_dir_all(dir.join("folder/sub")).unwrap();
        std::fs::write(dir.join("folder/one.txt"), "one\n").unwrap();
        std::fs::write(dir.join("folder/sub/two.txt"), "two\n").unwrap();
        readonly(&dir.join("folder/one.txt"));
        readonly(&dir.join("folder/sub/two.txt"));
        discard_paths(&dir, &["locked-flag.txt".into(), "folder/one.txt".into(), "folder/sub/two.txt".into()], false).await.unwrap();
        assert!(!dir.join("locked-flag.txt").exists());
        assert!(!dir.join("folder/one.txt").exists());
        assert!(!dir.join("folder/sub/two.txt").exists());
        // The folder itself, read-only files and all, deletes as one path.
        std::fs::write(dir.join("folder/three.txt"), "three\n").unwrap();
        readonly(&dir.join("folder/three.txt"));
        delete_untracked(&dir.join("folder"), "folder").unwrap();
        assert!(!dir.join("folder").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_multi_file_discard_failure_accounts_for_every_file() {
        let dir = repo("discard-partial");
        std::fs::write(dir.join("gone.txt"), "scratch\n").unwrap();
        std::fs::write(dir.join("later.txt"), "scratch\n").unwrap();
        // a.txt is clean, so it fails after gone.txt was discarded and
        // before later.txt is touched. The error accounts for all three.
        let error = discard_paths(&dir, &["gone.txt".into(), "a.txt".into(), "later.txt".into()], false).await.unwrap_err().to_string();
        assert!(error.contains("Discarded: gone.txt. Still there: a.txt, later.txt."), "{error}");
        assert!(!dir.join("gone.txt").exists());
        assert!(dir.join("later.txt").exists());
        let status = status(&dir).await.unwrap();
        assert!(!status.files.iter().any(|f| f.path == "gone.txt"), "refreshed status matches the report");
        assert!(status.files.iter().any(|f| f.path == "later.txt"), "refreshed status matches the report");
        // Failing on the first file still accounts for the rest.
        let error = discard_paths(&dir, &["a.txt".into(), "later.txt".into()], false).await.unwrap_err().to_string();
        assert!(error.contains("Discarded: none. Still there: a.txt, later.txt."), "{error}");
        assert!(dir.join("later.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn discarding_a_staged_rename_never_overwrites_a_recreated_original() {
        let dir = repo("discard-rename-recreated");
        std::fs::rename(dir.join("a.txt"), dir.join("b.txt")).unwrap();
        git(&dir, &["add", "-A"]);
        // A new file takes the original name after the rename is staged.
        // Discarding the rename names b.txt only, so it must not restore
        // a.txt over the new file.
        std::fs::write(dir.join("a.txt"), "scratch\n").unwrap();
        let error = discard_paths(&dir, &["b.txt".into()], false).await.unwrap_err().to_string();
        assert!(error.contains("a.txt is back in the working tree"), "{error}");
        assert!(error.contains("Move a.txt first"), "{error}");
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "scratch\n");
        assert!(dir.join("b.txt").exists());
        assert!(git(&dir, &["diff", "--cached", "--name-status"]).starts_with('R'), "rename still staged");
        // With the recreated file moved away, the same discard restores the
        // original and drops the new name.
        std::fs::remove_file(dir.join("a.txt")).unwrap();
        let status = discard_paths(&dir, &["b.txt".into()], false).await.unwrap();
        assert_eq!(status.dirty_files, 0);
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n");
        assert!(!dir.join("b.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_locked_file_is_named_as_locked_not_as_a_path_problem() {
        let locked = delete_error("held.txt", &std::io::Error::from(std::io::ErrorKind::PermissionDenied)).to_string();
        assert!(locked.contains("held.txt could not be deleted"), "{locked}");
        assert!(locked.contains("open in another program"), "{locked}");
        assert!(locked.contains("system refused"), "{locked}");
        let other = delete_error("held.txt", &std::io::Error::from(std::io::ErrorKind::NotFound)).to_string();
        assert!(other.starts_with("delete held.txt:"), "{other}");
    }

    #[tokio::test]
    async fn stage_and_unstage_one_hunk_leave_the_rest_unstaged() {
        let dir = repo("hunk");
        let before: String = (1..=20).map(|n| format!("line {n}\n")).collect();
        std::fs::write(dir.join("a.txt"), &before).unwrap();
        git(&dir, &["commit", "-q", "-am", "lines"]);
        let after = before.replace("line 2\n", "line two\n").replace("line 19\n", "line nineteen\n");
        std::fs::write(dir.join("a.txt"), &after).unwrap();
        let patch = git(&dir, &["diff", "--", "a.txt"]);
        // The first hunk only, bounded by its header counts.
        let mut fragment: Vec<&str> = Vec::new();
        let mut hunks = 0;
        for line in patch.lines() {
            if line.starts_with("@@ ") {
                hunks += 1;
                if hunks == 2 {
                    break;
                }
            }
            fragment.push(line);
        }
        let fragment = fragment.join("\n");
        let status = stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        let file = status.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert!(file.staged && file.unstaged, "one hunk staged, one left: {file:?}");
        assert!(git(&dir, &["diff", "--cached"]).contains("line two"));
        assert!(!git(&dir, &["diff", "--cached"]).contains("nineteen"));
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), after, "working tree untouched");
        // Applying the same hunk again fails whole and changes nothing.
        assert!(stage_patch(&dir, "a.txt", &fragment, false, false).await.is_err());
        // A patch naming another path is refused before git sees it.
        let foreign = fragment.replace("a.txt", "b.txt");
        let error = stage_patch(&dir, "a.txt", &foreign, false, false).await.unwrap_err().to_string();
        assert!(error.contains("does not name a.txt"), "{error}");
        // Unstage the hunk in reverse: back to fully unstaged.
        let status = stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        let file = status.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert!(!file.staged && file.unstaged, "{file:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn hunk_staging_names_space_and_quoted_paths_and_refuses_a_second_file() {
        let dir = repo("hunk-paths");
        for path in ["my file.txt", "café.txt", "evil.txt"] {
            std::fs::write(dir.join(path), "one\n").unwrap();
        }
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "paths"]);
        // Git ends the file headers of a space path with a tab and quotes a
        // non-ASCII path. Both real fragments stage their own file only.
        for path in ["my file.txt", "café.txt"] {
            std::fs::write(dir.join(path), "two\n").unwrap();
            let fragment = git(&dir, &["diff", "--", path]);
            let status = stage_patch(&dir, path, &fragment, false, false).await.unwrap();
            assert!(status.files.iter().find(|f| f.path == path).unwrap().staged, "{path}: {status:?}");
            stage_patch(&dir, path, &fragment, true, false).await.unwrap();
            std::fs::write(dir.join(path), "one\n").unwrap();
        }
        // A second file section after the hunk is refused whole: nothing is
        // staged, for the named file or the smuggled one.
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("evil.txt"), "two\n").unwrap();
        let fragment = git(&dir, &["diff", "--", "a.txt"]);
        let smuggled = format!("{fragment}\n{}", git(&dir, &["diff", "--", "evil.txt"]));
        let error = stage_patch(&dir, "a.txt", &smuggled, false, false).await.unwrap_err().to_string();
        assert!(error.contains("more than one change"), "{error}");
        assert!(git(&dir, &["diff", "--cached", "--name-only"]).is_empty(), "nothing staged");
        // A repeated file header is refused the same way.
        let repeated = fragment.replacen("+++ b/a.txt", "--- a/evil.txt\n+++ b/a.txt", 1);
        let error = stage_patch(&dir, "a.txt", &repeated, false, false).await.unwrap_err().to_string();
        assert!(error.contains("more than one change"), "{error}");
        assert!(git(&dir, &["diff", "--cached", "--name-only"]).is_empty(), "nothing staged");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn hunk_staging_refuses_a_symlink_or_gitlink_mode() {
        let dir = repo("hunk-modes");
        std::fs::write(dir.join("new.txt"), "plain\n").unwrap();
        // A crafted added-file hunk must not put a symlink or a gitlink in
        // the index under the named file. Nothing stages either way.
        for (mode, body) in [("120000", "/etc/passwd"), ("160000", "Subproject commit 0000000000000000000000000000000000000000")] {
            let patch =
                format!("diff --git a/new.txt b/new.txt\nnew file mode {mode}\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+{body}\n");
            let error = stage_patch(&dir, "new.txt", &patch, false, false).await.unwrap_err().to_string();
            assert!(error.contains("Stage the whole file instead"), "{mode}: {error}");
            assert!(git(&dir, &["ls-files", "-s", "--", "new.txt"]).is_empty(), "{mode}: nothing staged");
        }
        // The same file as a regular added file still stages by hunk, and
        // unstages in reverse.
        let patch = "diff --git a/new.txt b/new.txt\nnew file mode 100644\nindex 0000000..b9bca01\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+plain\n";
        let status = stage_patch(&dir, "new.txt", patch, false, false).await.unwrap();
        assert!(status.files.iter().find(|f| f.path == "new.txt").unwrap().staged, "{status:?}");
        assert!(git(&dir, &["ls-files", "-s", "--", "new.txt"]).starts_with("100644"));
        stage_patch(&dir, "new.txt", patch, true, false).await.unwrap();
        assert!(git(&dir, &["ls-files", "-s", "--", "new.txt"]).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn raw_hunk_matching_strips_the_decoded_as_note() {
        // The display fragment for a Windows-1252 added line, note and
        // all, matches the raw hunk; what would be applied carries the
        // original byte and no note.
        let raw: &[u8] = b"diff --git a/a.txt b/a.txt\nindex 1234567..89abcde 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,4 @@\n one\n+caf\xE9\n two\n three\n";
        let fragment = "diff --git a/a.txt b/a.txt\nindex 1234567..89abcde 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,4 @@ [Koko: decoded as Windows-1252]\n one\n+café\n two\n three\n";
        let (_, key, body) = fragment_parts(fragment).unwrap();
        let applied = match_raw_hunk(raw, key, &body).unwrap();
        assert!(applied.windows(5).any(|window| window == b"caf\xE9\n"), "{applied:?}");
        assert!(!String::from_utf8_lossy(&applied).contains("decoded as"), "{applied:?}");
        assert!(!applied.windows(6).any(|window| window == "café\n".as_bytes()), "no UTF-8 re-encode: {applied:?}");
    }

    #[tokio::test]
    async fn hunk_staging_preserves_legacy_encoding_bytes() {
        // The fragment the renderer sends, built the way it builds it:
        // the raw diff decoded for display, one hunk cut out of it.
        fn display_fragment(dir: &Path, hunk_index: usize) -> String {
            let out = std::process::Command::new("git").current_dir(dir).args(["diff", "--no-color", "--", "a.txt"]).output().unwrap();
            assert!(out.status.success(), "git diff: {}", String::from_utf8_lossy(&out.stderr));
            let decoded = decode_patch(&out.stdout);
            let mut lines = decoded.lines().peekable();
            let mut header: Vec<&str> = Vec::new();
            let mut index = 0;
            while let Some(line) = lines.next() {
                if let Some(key) = parse_hunk_key(line) {
                    let body = hunk_body(&mut lines, key).unwrap();
                    if index == hunk_index {
                        return format!("{}\n{line}\n{}\n", header.join("\n"), body.join("\n"));
                    }
                    index += 1;
                } else if index == 0 {
                    header.push(line);
                }
            }
            panic!("hunk {hunk_index} missing from {decoded}");
        }
        fn index_blob(dir: &Path) -> Vec<u8> {
            let out = std::process::Command::new("git").current_dir(dir).args(["show", ":a.txt"]).output().unwrap();
            assert!(out.status.success(), "git show: {}", String::from_utf8_lossy(&out.stderr));
            out.stdout
        }

        // Windows-1252, one byte per character, ASCII context: staging
        // used to succeed and silently write UTF-8 bytes to the index.
        let dir = repo("hunk-1252");
        let before: &[u8] = b"one\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), before).unwrap();
        git(&dir, &["commit", "-q", "-am", "plain"]);
        let after: &[u8] = b"one\ncaf\xE9 r\xE9sum\xE9\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), after).unwrap();
        let fragment = display_fragment(&dir, 0);
        assert!(fragment.contains("café résumé") && fragment.contains("[Koko: decoded as Windows-1252]"), "{fragment}");
        stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        assert_eq!(index_blob(&dir), after, "staged blob keeps the original bytes");
        stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        assert_eq!(index_blob(&dir), before, "unstaging restores the prior index entry byte for byte");
        std::fs::remove_dir_all(&dir).unwrap();

        // CP949, two bytes per character, legacy context lines, and the
        // second hunk staged: its header carries no decoded-as note, so
        // the encoding has to come from the section, not the fragment.
        let dir = repo("hunk-cp949");
        let korean: &[u8] = b"\xBE\xC8\xB3\xE7\xC7\xCF\xBC\xBC\xBF\xE4 \xBC\xBC\xB0\xE8\n";
        let mut before = korean.to_vec();
        for n in 2..=20 {
            before.extend_from_slice(format!("line {n}\n").as_bytes());
        }
        std::fs::write(dir.join("a.txt"), &before).unwrap();
        git(&dir, &["commit", "-q", "-am", "korean"]);
        let mut after = before.clone();
        // Second hunk only in the staged blob: an added Korean line
        // near the end, the first hunk left unstaged.
        let tail = b"line 19\nline 20\n";
        assert!(after.ends_with(tail));
        after.truncate(after.len() - tail.len());
        after.extend_from_slice(b"line 19\n\xBE\xC8\xB3\xE7\xC8\xF7 \xB0\xA1\xBC\xBC\xBF\xE4\nline 20\n");
        let mut worktree = korean.to_vec();
        worktree.extend_from_slice(b"line two\n");
        worktree.extend_from_slice(&after[korean.len() + b"line 2\n".len()..]);
        std::fs::write(dir.join("a.txt"), &worktree).unwrap();
        let fragment = display_fragment(&dir, 1);
        assert!(fragment.contains("안녕히 가세요"), "{fragment}");
        assert!(!fragment.contains("decoded as"), "second hunk header has no note: {fragment}");
        stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        assert_eq!(index_blob(&dir), after, "staged blob keeps the original bytes, first hunk unstaged");
        stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        assert_eq!(index_blob(&dir), before, "unstaging restores the prior index entry byte for byte");
        std::fs::remove_dir_all(&dir).unwrap();

        // An encoding the detector cannot name still stages byte exact:
        // the display shows replacement characters, the index gets the
        // bytes that were always in the file.
        let dir = repo("hunk-unknown-encoding");
        let before: &[u8] = b"one\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), before).unwrap();
        git(&dir, &["commit", "-q", "-am", "plain"]);
        let after: &[u8] = b"one\n\x93\xFA\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), after).unwrap();
        let fragment = display_fragment(&dir, 0);
        assert!(fragment.contains("encoding could not be determined"), "{fragment}");
        stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        assert_eq!(index_blob(&dir), after, "staged blob keeps the original bytes");
        stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        assert_eq!(index_blob(&dir), b"one\ntwo\nthree\n", "unstaging restores the prior index entry byte for byte");
        std::fs::remove_dir_all(&dir).unwrap();

        // A Shift_JIS character with two codes (the extension code 879C
        // beside the standard 81BE) cannot be re-encoded from the decoded
        // text alone. The raw hunk still stages the code the file held.
        let dir = repo("hunk-shift-jis-ambiguous");
        let before: &[u8] = b"one\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), before).unwrap();
        git(&dir, &["commit", "-q", "-am", "plain"]);
        let after: &[u8] = b"one\n\x87\x9C\ntwo\nthree\n";
        std::fs::write(dir.join("a.txt"), after).unwrap();
        let fragment = display_fragment(&dir, 0);
        stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        assert_eq!(index_blob(&dir), after, "staged blob keeps the extension code, not the standard one");
        stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        assert_eq!(index_blob(&dir), before, "unstaging restores the prior index entry byte for byte");
        std::fs::remove_dir_all(&dir).unwrap();

        // CRLF line endings ride along in the raw body lines: the staged
        // blob keeps both the legacy byte and the carriage returns.
        let dir = repo("hunk-legacy-crlf");
        let before: &[u8] = b"one\r\ntwo\r\nthree\r\n";
        std::fs::write(dir.join("a.txt"), before).unwrap();
        git(&dir, &["commit", "-q", "-am", "crlf"]);
        let after: &[u8] = b"one\r\ncaf\xE9\r\ntwo\r\nthree\r\n";
        std::fs::write(dir.join("a.txt"), after).unwrap();
        let fragment = display_fragment(&dir, 0);
        stage_patch(&dir, "a.txt", &fragment, false, false).await.unwrap();
        assert_eq!(index_blob(&dir), after, "staged blob keeps the legacy byte and CRLF endings");
        stage_patch(&dir, "a.txt", &fragment, true, false).await.unwrap();
        assert_eq!(index_blob(&dir), before, "unstaging restores the prior index entry byte for byte");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn stash_create_list_apply_pop_and_drop() {
        let dir = repo("stash");
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        std::fs::write(dir.join("b.txt"), "untracked\n").unwrap();
        // Without the untracked option b.txt stays; with a message it is listed.
        let status = stash_create(&dir, Some("work in progress"), false).await.unwrap();
        assert_eq!(status.dirty_files, 1);
        let stashes = stash_list(&dir).await.unwrap();
        assert_eq!(stashes.len(), 1);
        assert!(stashes[0].message.contains("work in progress"), "{}", stashes[0].message);
        assert!(stashes[0].created_at > 0);
        assert!(!stashes[0].id.is_empty());
        // Apply keeps the entry; dropping then removes it.
        stash_action(&dir, "apply", 0, Some(&stashes[0].id)).await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "two\n");
        assert_eq!(stash_list(&dir).await.unwrap().len(), 1);
        stash_action(&dir, "drop", 0, Some(&stashes[0].id)).await.unwrap();
        assert!(stash_list(&dir).await.unwrap().is_empty());
        // Including untracked takes b.txt too; pop restores and drops.
        stash_create(&dir, None, true).await.unwrap();
        assert!(!dir.join("b.txt").exists());
        let stashes = stash_list(&dir).await.unwrap();
        stash_action(&dir, "pop", 0, Some(&stashes[0].id)).await.unwrap();
        assert!(dir.join("b.txt").exists());
        assert!(stash_list(&dir).await.unwrap().is_empty());
        // A missing entry and a pick without identity are named, not silent.
        let error = stash_action(&dir, "apply", 0, Some("gone")).await.unwrap_err().to_string();
        assert!(error.contains("stash list changed"), "{error}");
        let error = stash_action(&dir, "apply", 0, None).await.unwrap_err().to_string();
        assert!(error.contains("Update Koko"), "{error}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_shifted_stash_list_refuses_the_old_pick() {
        let dir = repo("stash-shifted");
        for (content, message) in [("two\n", "first"), ("three\n", "second")] {
            std::fs::write(dir.join("a.txt"), content).unwrap();
            stash_create(&dir, Some(message), false).await.unwrap();
        }
        let picked = stash_list(&dir).await.unwrap().into_iter().find(|stash| stash.message.contains("first")).unwrap();
        assert_eq!(picked.index, 1);
        // A third stash shifts the picked entry from 1 to 2.
        std::fs::write(dir.join("a.txt"), "four\n").unwrap();
        stash_create(&dir, Some("third"), false).await.unwrap();
        let before = stash_list(&dir).await.unwrap();
        assert_eq!(before.len(), 3);
        for action in ["apply", "pop", "drop"] {
            let error = stash_action(&dir, action, picked.index, Some(&picked.id)).await.unwrap_err().to_string();
            assert!(error.contains("stash list changed"), "{action}: {error}");
            assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\n", "{action} applied nothing");
            let after = stash_list(&dir).await.unwrap();
            assert_eq!(
                after.iter().map(|stash| stash.id.as_str()).collect::<Vec<_>>(),
                before.iter().map(|stash| stash.id.as_str()).collect::<Vec<_>>(),
                "{action} dropped nothing"
            );
        }
        // The same pick at its current number still drops exactly that entry.
        stash_action(&dir, "drop", 2, Some(&picked.id)).await.unwrap();
        let after = stash_list(&dir).await.unwrap();
        assert_eq!(after.len(), 2);
        assert!(after.iter().all(|stash| stash.id != picked.id));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_conflicted_pop_names_the_files_and_keeps_the_entry() {
        let dir = repo("stash-conflict");
        std::fs::write(dir.join("a.txt"), "stashed\n").unwrap();
        stash_create(&dir, Some("clash"), false).await.unwrap();
        let stashes = stash_list(&dir).await.unwrap();
        std::fs::write(dir.join("a.txt"), "committed\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "other"]);
        let error = stash_action(&dir, "pop", 0, Some(&stashes[0].id)).await.unwrap_err().to_string();
        assert!(error.contains("conflicted in a.txt") && error.contains("kept"), "{error}");
        assert_eq!(stash_list(&dir).await.unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A repository mid-merge: `a.txt` conflicted between main and side.
    /// `before` is the file content both branches started from, with the
    /// word `line` in it for each branch to change its own way.
    fn conflicted_repo(name: &str, attributes: Option<&str>, before: &str) -> std::path::PathBuf {
        let dir = repo(name);
        if let Some(attributes) = attributes {
            std::fs::write(dir.join(".gitattributes"), attributes).unwrap();
        }
        std::fs::write(dir.join("a.txt"), before).unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "base"]);
        git(&dir, &["checkout", "-q", "-b", "side"]);
        std::fs::write(dir.join("a.txt"), before.replace("line", "side")).unwrap();
        git(&dir, &["commit", "-q", "-a", "-m", "side"]);
        git(&dir, &["checkout", "-q", "main"]);
        std::fs::write(dir.join("a.txt"), before.replace("line", "main")).unwrap();
        git(&dir, &["commit", "-q", "-a", "-m", "main"]);
        let merge = std::process::Command::new("git").current_dir(&dir).args(["merge", "side"]).output().unwrap();
        assert!(!merge.status.success(), "merge should conflict");
        assert_eq!(git(&dir, &["status", "--porcelain"]), "UU a.txt");
        dir
    }

    #[tokio::test]
    async fn committing_everything_refuses_unresolved_conflict_markers() {
        for (name, attributes) in [("markers", None), ("markers-binary", Some("a.txt -diff\n"))] {
            let dir = conflicted_repo(name, attributes, "line\n");
            assert!(std::fs::read_to_string(dir.join("a.txt")).unwrap().contains("<<<<<<<"), "{name}");
            let head = git(&dir, &["rev-parse", "HEAD"]);
            let error = commit_all(&dir, "Merge side").await.unwrap_err().to_string();
            assert!(error.contains("a.txt") && error.contains("unresolved"), "{name}: {error}");
            assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head, "{name}: no commit created");
            // Refused before staging, so the conflict is still visible as one.
            assert_eq!(git(&dir, &["status", "--porcelain"]), "UU a.txt", "{name}");
            // Staged-only gets the same check for the files it includes.
            git(&dir, &["add", "a.txt"]);
            let error = commit_changes(&dir, "Merge side", false, &[]).await.unwrap_err().to_string();
            assert!(error.contains("a.txt") && error.contains("conflict markers"), "{name}: {error}");
            assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head, "{name}: still no commit");
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[tokio::test]
    async fn preexisting_markers_and_a_lone_separator_commit_normally() {
        let before = "<<<<<<< example\nold\n=======\nolder\n>>>>>>> example\nline\n";
        let dir = conflicted_repo("markers-before", None, before);
        // Resolve the real conflict, keeping the marker example that was
        // already in the file, plus a lone separator in ordinary content.
        std::fs::write(dir.join("a.txt"), format!("{}resolved\n=======\n", before.replace("line\n", ""))).unwrap();
        git(&dir, &["add", "a.txt"]);
        commit_all(&dir, "Merge side").await.unwrap();
        assert_eq!(git(&dir, &["status", "--porcelain"]), "");
        assert!(git(&dir, &["show", "HEAD:a.txt"]).contains("<<<<<<< example"));
        std::fs::remove_dir_all(&dir).unwrap();

        // Outside a merge, marker-like content written on purpose is fine.
        let dir = repo("markers-docs");
        std::fs::write(dir.join("a.txt"), before).unwrap();
        commit_all(&dir, "Document merges").await.unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_custom_conflict_marker_size_is_honored() {
        let dir = conflicted_repo("markers-size", Some("a.txt conflict-marker-size=11\n"), "line\n");
        assert!(std::fs::read_to_string(dir.join("a.txt")).unwrap().contains("<<<<<<<<<<<"), "11-wide markers");
        git(&dir, &["add", "a.txt"]);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        let error = commit_all(&dir, "Merge side").await.unwrap_err().to_string();
        assert!(error.contains("a.txt") && error.contains("conflict markers"), "{error}");
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
        // Seven-wide marker lines are not this file's markers, so a
        // resolved file holding them as content commits normally.
        std::fs::write(dir.join("a.txt"), "<<<<<<< example\nold\n=======\nolder\n>>>>>>> example\nresolved\n").unwrap();
        commit_all(&dir, "Merge side").await.unwrap();
        assert_eq!(git(&dir, &["status", "--porcelain"]), "");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn push_is_separate_explains_non_fast_forward_and_force_needs_confirmation() {
        let bare = std::env::temp_dir().join(format!("koko-bare-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "-q", "--bare"]);
        let dir = repo("push");
        git(&dir, &["remote", "add", "origin", bare.to_str().unwrap()]);
        let pushed = push_branch(&dir, false, None, None, None).await.unwrap();
        assert_eq!((pushed.branch.as_str(), pushed.remote.as_str(), pushed.ahead), ("main", "origin", 0));

        // Another clone advances the remote; this branch diverges.
        let other = repo("push-other");
        git(&other, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&other, &["fetch", "-q", "origin"]);
        git(&other, &["reset", "-q", "--hard", "origin/main"]);
        std::fs::write(other.join("c.txt"), "theirs\n").unwrap();
        git(&other, &["add", "."]);
        git(&other, &["commit", "-q", "-m", "theirs"]);
        git(&other, &["push", "-q", "origin", "main"]);
        std::fs::write(dir.join("d.txt"), "mine\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "mine"]);

        let error = push_branch(&dir, false, None, None, None).await.unwrap_err().to_string();
        assert!(error.contains("non-fast-forward") && error.contains("origin/main"), "{error}");
        // Force without the exact confirmation names what it would overwrite.
        let error = push_branch(&dir, true, Some("main"), Some("upstream"), None).await.unwrap_err().to_string();
        assert!(error.contains("main on origin") && error.contains("Nothing was pushed"), "{error}");
        let forced = push_branch(&dir, true, Some("main"), Some("origin"), None).await.unwrap();
        assert!(forced.forced && forced.ahead == 0);
        assert_eq!(git(&bare, &["log", "-1", "--format=%s", "main"]), "mine");
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&other).unwrap();
        std::fs::remove_dir_all(&bare).unwrap();
    }

    #[tokio::test]
    async fn cancelling_a_push_stops_the_child_and_reports_cancelled() {
        // The registry reaches the running push by thread and folder, and
        // only that one.
        let pushes = Pushes::default();
        let thread = uuid::Uuid::now_v7();
        let guard = pushes.begin(thread, None);
        assert!(!pushes.cancel(uuid::Uuid::now_v7(), None));
        assert!(pushes.cancel(thread, None));
        assert!(guard.token().is_cancelled());
        drop(guard);
        assert!(!pushes.cancel(thread, None), "a finished push is not there to cancel");

        // A cancelled token ends the child instead of waiting it out.
        let dir = repo("push-cancel-run");
        let token = tokio_util::sync::CancellationToken::new();
        let stop = token.clone();
        let started = std::time::Instant::now();
        let waiting = run_cancellable(&dir, "sleep", &["30"], &token);
        tokio::pin!(waiting);
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_millis(200)) => stop.cancel(),
            _ = &mut waiting => panic!("sleep finished on its own"),
        }
        assert_eq!(waiting.await.unwrap(), None);
        assert!(started.elapsed() < std::time::Duration::from_secs(10), "cancel waited {:?}", started.elapsed());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_push_cancelled_before_it_sends_leaves_the_commit_local() {
        let bare = std::env::temp_dir().join(format!("koko-bare-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "-q", "--bare"]);
        let dir = repo("push-cancelled");
        git(&dir, &["remote", "add", "origin", bare.to_str().unwrap()]);
        let token = tokio_util::sync::CancellationToken::new();
        token.cancel();
        let result = push_branch(&dir, false, None, None, Some(&token)).await.unwrap();
        assert!(result.cancelled && result.ahead > 0, "{result:?}");
        // Nothing reached the remote, and the commit is still here.
        assert!(git(&bare, &["branch", "--list"]).trim().is_empty());
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "init");
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&bare).unwrap();
    }

    #[tokio::test]
    async fn switching_branches_is_refused_while_a_thread_runs_in_the_checkout() {
        use serde_json::json;
        fn thread(title: &str, status: &str, cwd: &Path) -> Thread {
            serde_json::from_value(json!({
                "id": uuid::Uuid::now_v7(), "project_id": uuid::Uuid::now_v7(), "title": title,
                "provider": {"kind": "claude-code", "instance": "default"},
                "permission_mode": "supervised", "status": status, "cwd": cwd.to_string_lossy(),
                "pinned": false, "created_at": "2026-12-12T00:00:00Z",
                "updated_at": "2026-12-12T00:00:00Z", "last_seq": 1
            }))
            .unwrap()
        }
        let dir = repo("switch-guard");
        for sub in ["sub/a", "sub/b"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
            std::fs::write(dir.join(sub).join("keep.txt"), "keep\n").unwrap();
        }
        std::fs::write(dir.join(".gitignore"), "nested/\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "subs"]);
        git(&dir, &["branch", "other"]);
        // A nested repository and the thread's own worktree are other checkouts.
        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        git(&nested, &["init", "-q"]);
        let worktree = std::env::temp_dir().join(format!("koko-switch-guard-wt-{}", uuid::Uuid::now_v7()));
        git(&dir, &["worktree", "add", "-q", "-b", "own", worktree.to_str().unwrap()]);
        let unrelated = repo("switch-guard-unrelated");

        // Root, subfolder, and sibling subfolder all refuse, naming the work,
        // for a switch and for a branch creation alike.
        for (from, running) in [(&dir, &dir), (&dir, &dir.join("sub/a")), (&dir.join("sub/a"), &dir.join("sub/b"))] {
            let threads = [thread("Busy work", "running", running)];
            let error = switch_branch(from, "other", false, &threads).await.unwrap_err().to_string();
            assert!(error.contains("Busy work is running in this checkout"), "{error}");
            assert_eq!(git(&dir, &["branch", "--show-current"]), "main");
        }
        let threads = [thread("Busy work", "awaiting-approval", &dir)];
        let error = switch_branch(&dir, "created", true, &threads).await.unwrap_err().to_string();
        assert!(error.contains("Busy work is running"), "{error}");
        assert!(git(&dir, &["branch", "--list", "created"]).is_empty());
        #[cfg(unix)]
        {
            let alias = std::env::temp_dir().join(format!("koko-switch-guard-link-{}", uuid::Uuid::now_v7()));
            std::os::unix::fs::symlink(&dir, &alias).unwrap();
            let threads = [thread("Busy work", "running", &alias.join("sub/a"))];
            let error = switch_branch(&dir, "other", false, &threads).await.unwrap_err().to_string();
            assert!(error.contains("Busy work is running"), "{error}");
            std::fs::remove_file(&alias).unwrap();
        }

        // Nested, unrelated, missing, own-worktree, and idle threads allow it.
        for running in [
            thread("Nested", "running", &nested),
            thread("Elsewhere", "running", &unrelated),
            thread("Gone", "running", &dir.join("sub/missing")),
            thread("Own worktree", "running", &worktree),
            thread("Idle here", "idle", &dir),
        ] {
            let status = switch_branch(&dir, "other", false, &[running]).await.unwrap();
            assert_eq!(status.branch.as_deref(), Some("other"));
            switch_branch(&dir, "main", false, &[]).await.unwrap();
        }

        // Creating works when nothing runs here, and a dirty tree refuses.
        let status = switch_branch(&dir, "created", true, &[]).await.unwrap();
        assert_eq!(status.branch.as_deref(), Some("created"));
        switch_branch(&dir, "main", false, &[]).await.unwrap();
        std::fs::write(dir.join("a.txt"), "dirty\n").unwrap();
        let error = switch_branch(&dir, "other", false, &[]).await.unwrap_err().to_string();
        assert!(error.contains("Commit or stash"), "{error}");
        git(&dir, &["checkout", "--", "a.txt"]);
        git(&dir, &["worktree", "remove", worktree.to_str().unwrap()]);
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&unrelated).unwrap();
    }
}
