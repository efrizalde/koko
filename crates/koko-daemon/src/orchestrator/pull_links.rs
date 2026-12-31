//! Pull request cards in the transcript (#297 §6). When a turn ends, Koko
//! looks at the shell commands it ran, through the normalized tool-call events
//! every harness writes, and links each pull request once per turn with
//! `EventPayload::PullRequestLinked`; Create pull request links its own.
//!
//! - **Created:** a `gh pr create` printed the pull request's URL on a line of
//!   its own. As in T3 Code, nothing is taken when the same command also lists
//!   pull requests (`gh pr list`, `gh api`), names the URL's number elsewhere, or
//!   printed more URLs than it ran creates.
//! - **Pushed:** a `git push` updated a branch (not `--delete`, a tag or `--tags`
//!   alone), or a script did (the upstream moved to HEAD and its reflog says
//!   "update by push"). The branch must not be the remote's default branch, and
//!   the open pull request `gh` finds for it must have its head in the
//!   repository that was pushed to: `gh pr list --head` matches the branch name
//!   in every fork.
use super::*;
use serde_json::Value;
use std::collections::HashMap;

mod shell;
use shell::Command;

/// Turns whose upstream is being watched at once (`record_upstream`).
const UPSTREAM_BASELINES_KEPT: usize = 256;
/// A command's printed text read for links; `gh pr create` prints its URL last, on one short line.
const PRINTED_MAX: usize = 256 * 1024;
/// Pushed branches looked up with `gh` per turn.
const PUSHED_BRANCHES_READ: usize = 4;
/// How long reading the upstream baseline may hold a turn start. The baseline
/// only tells a script push from no push at the turn's end, so a repository
/// that does not answer in time records no baseline and the turn goes on.
const UPSTREAM_BASELINE_WAIT: Duration = Duration::from_secs(5);

/// The shell command a tool call ran, in any harness's shape: `command` or
/// `cmd` as a string or argv, at the top or under `metadata`, `rawInput`,
/// `raw_input`, `raw` or `input`. Empty for tools that are not shells.
pub(super) fn command_of(input: &Value) -> String {
    let nested = ["metadata", "rawInput", "raw_input", "raw", "input"].map(|key| input.get(key));
    for source in std::iter::once(Some(input)).chain(nested).flatten() {
        match source.get("command").or_else(|| source.get("cmd")) {
            Some(Value::String(text)) if !text.trim().is_empty() => return text.clone(),
            Some(Value::Array(words)) if !words.is_empty() => {
                return words.iter().filter_map(Value::as_str).map(quoted).collect::<Vec<_>>().join(" ");
            }
            _ => {}
        }
    }
    String::new()
}

/// One argv word as the shell would read it back: plain, or in single quotes.
fn quoted(word: &str) -> String {
    if !word.is_empty() && word.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c)) {
        word.to_owned()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

/// Every string a tool result holds (plain output, stdout and stderr, content
/// blocks), then the live stream, up to `PRINTED_MAX`.
fn printed_text(output: &Value, stream: Option<&str>) -> String {
    fn walk(value: &Value, out: &mut String) {
        if out.len() >= PRINTED_MAX {
            return;
        }
        match value {
            Value::String(text) => {
                out.push_str(text);
                out.push('\n');
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, out)),
            Value::Object(fields) => fields.values().for_each(|item| walk(item, out)),
            _ => {}
        }
    }
    let mut out = String::new();
    walk(output, &mut out);
    if let Some(stream) = stream {
        out.push_str(stream);
    }
    out
}

/// The GitHub pull request URLs in `text`, each once, in order.
pub(super) fn pull_urls(text: &str) -> Vec<(String, String, u64)> {
    let mut found: Vec<(String, String, u64)> = Vec::new();
    for (at, _) in text.match_indices("https://github.com/") {
        let rest = &text[at + "https://github.com/".len()..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))).unwrap_or(rest.len());
        let mut parts = rest[..end].split('/');
        let (Some(owner), Some(repo), Some("pull"), Some(number)) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let valid_name = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        // `pull/new/<branch>` is git's "open a pull request" hint, not a pull request.
        let Ok(number) = number.trim_end_matches('.').parse::<u64>() else { continue };
        if !valid_name(owner) || !valid_name(repo) || number == 0 {
            continue;
        }
        let repo = repo.to_owned();
        if !found.iter().any(|(o, r, n)| o == owner && *r == repo && *n == number) {
            found.push((owner.to_owned(), repo, number));
        }
    }
    found
}

fn link(owner: String, repo: String, number: u64, reason: PullRequestLinkReason) -> PullRequestLink {
    let url = format!("https://github.com/{owner}/{repo}/pull/{number}");
    PullRequestLink { owner, repo, number, url, reason }
}

/// The pull requests a `gh pr create` printed: URLs on lines of their own, none
/// when the command also lists pull requests or printed more URLs than it ran
/// creates, and never one whose number the command's other parts name (`gh pr view 12`).
fn created_pulls(command: &Command, printed: &str) -> Vec<(String, String, u64)> {
    if command.creates == 0 || command.lists_pulls {
        return Vec::new();
    }
    let mut found: Vec<(String, String, u64)> = Vec::new();
    for line in printed.lines().map(str::trim).filter(|line| line.starts_with("https://github.com/") && !line.contains(char::is_whitespace))
    {
        for pull in pull_urls(line) {
            if !found.contains(&pull) && !names_number(&command.other_text, pull.2) {
                found.push(pull);
            }
        }
    }
    if found.len() > command.creates { Vec::new() } else { found }
}

/// Whether `text` holds `number` as a word of its own (`12`, `#12`, `/pull/12`), not inside another number.
fn names_number(text: &str, number: u64) -> bool {
    let digits = number.to_string();
    text.match_indices(&digits).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + digits.len()..].chars().next();
        before.is_none_or(|c| c.is_whitespace() || "#/=(\"'".contains(c))
            && after.is_none_or(|c| c.is_whitespace() || ")/;&|\"'".contains(c))
    })
}

/// A branch a turn pushed: its name on the remote, and the remote (a name or a URL).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Pushed {
    branch: String,
    remote: String,
}

/// `git` in `cwd`, its output when it succeeded and printed something.
async fn git(cwd: &Path, args: &[&str]) -> Option<String> {
    crate::github::run(cwd, "git", args).await.ok().filter(|out| !out.is_empty())
}

async fn current_branch(cwd: &Path) -> Option<String> {
    git(cwd, &["symbolic-ref", "--short", "-q", "HEAD"]).await
}

/// Where `branch` pushes by default: `branch.<b>.pushRemote`, `remote.pushDefault`, `branch.<b>.remote`, else `origin`.
async fn push_remote_of(cwd: &Path, branch: &str) -> String {
    for key in [format!("branch.{branch}.pushRemote"), "remote.pushDefault".to_owned(), format!("branch.{branch}.remote")] {
        if let Some(remote) = git(cwd, &["config", "--get", &key]).await {
            return remote;
        }
    }
    "origin".into()
}

/// The branches one typed `git push` updated, in the thread's checkout.
async fn pushed_branches(cwd: &Path, push: &shell::Push) -> Vec<Pushed> {
    // `git -C <dir> push` counts only when `dir` is this checkout.
    if let Some(dir) = &push.dir {
        let here = git(cwd, &["rev-parse", "--show-toplevel"]).await;
        if here.is_none() || git(&cwd.join(dir), &["rev-parse", "--show-toplevel"]).await != here {
            return Vec::new();
        }
    }
    let current = current_branch(cwd).await;
    let mut out = Vec::new();
    if push.refspecs.is_empty() {
        let Some(current) = current else { return out };
        let remote = match &push.remote {
            Some(remote) => remote.clone(),
            None => push_remote_of(cwd, &current).await,
        };
        // The name it lands under follows `push.default` (`@{push}`), else the branch's own.
        let branch = git(cwd, &["rev-parse", "--symbolic-full-name", &format!("{current}@{{push}}")])
            .await
            .and_then(|full| full.strip_prefix(&format!("refs/remotes/{remote}/")).map(str::to_owned))
            .unwrap_or(current);
        out.push(Pushed { branch, remote });
        return out;
    }
    for refspec in &push.refspecs {
        let Some((src, dst)) = shell::refspec_sides(refspec) else { continue };
        let local = if matches!(src, "HEAD" | "@") {
            let Some(current) = &current else { continue };
            current.clone()
        } else {
            let name = src.strip_prefix("refs/heads/").unwrap_or(src);
            // A tag, a commit or another kind of ref is not a branch with a pull request.
            if name.starts_with("refs/")
                || crate::github::run(cwd, "git", &["show-ref", "--verify", "-q", &format!("refs/heads/{name}")]).await.is_err()
            {
                continue;
            }
            name.to_owned()
        };
        let branch = match dst {
            None => local.clone(),
            Some(dst) => match dst.strip_prefix("refs/heads/") {
                Some(branch) => branch.to_owned(),
                None if dst.starts_with("refs/") => continue,
                None => dst.to_owned(),
            },
        };
        let remote = match &push.remote {
            Some(remote) => remote.clone(),
            None => push_remote_of(cwd, &local).await,
        };
        out.push(Pushed { branch, remote });
    }
    out
}

/// The branch a script pushed: the upstream moved to HEAD during the turn, and
/// its last reflog entry is a push (a fetch or pull moves it too).
async fn pushed_by_script(cwd: &Path, before: Option<String>) -> Option<Pushed> {
    let (after, head) = upstream_and_head(cwd).await;
    if after.is_none() || after == before || after != head {
        return None;
    }
    let tracking = git(cwd, &["rev-parse", "--symbolic-full-name", "@{upstream}"]).await?;
    let how = git(cwd, &["reflog", "show", "-n1", "--format=%gs", &tracking]).await?;
    if !how.starts_with("update by push") {
        return None;
    }
    let current = current_branch(cwd).await?;
    let remote = git(cwd, &["config", "--get", &format!("branch.{current}.remote")]).await.unwrap_or_else(|| "origin".into());
    let branch = tracking.strip_prefix(&format!("refs/remotes/{remote}/"))?.to_owned();
    Some(Pushed { branch, remote })
}

/// Whether `branch` is `remote`'s default branch (`refs/remotes/<remote>/HEAD`; `main` or `master` when git doesn't know).
async fn is_default_branch(cwd: &Path, remote: &str, branch: &str) -> bool {
    match git(cwd, &["symbolic-ref", "--short", "-q", &format!("refs/remotes/{remote}/HEAD")]).await {
        Some(head) => head.strip_prefix(&format!("{remote}/")) == Some(branch),
        None => matches!(branch, "main" | "master"),
    }
}

/// The GitHub owner and name of the repository a remote (a name or a URL) points at.
// Keep the host in the owner key for providers whose repository names may overlap.
fn review_link(pr: &methods::PullRequest, reason: PullRequestLinkReason) -> Option<PullRequestLink> {
    if let Some((owner, repo, number)) = pull_urls(&pr.url).into_iter().next() {
        return Some(link(owner, repo, number, reason));
    }
    let url = url::Url::parse(&pr.url).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let suffix = if url.host_str() == Some("bitbucket.org") { "/pull-requests/" } else { "/-/merge_requests/" };
    let (path, id) = url.path().trim_end_matches('/').rsplit_once(suffix)?;
    if id.parse::<u64>().ok()? != pr.number {
        return None;
    }
    let (group, repo) = path.rsplit_once('/')?;
    let owner = format!("{}{}", &url[url::Position::BeforeHost..url::Position::AfterPort], group);
    Some(PullRequestLink { owner, repo: repo.into(), number: pr.number, url: pr.url.clone(), reason })
}

/// `owner`, `repo` from `git@github.com:owner/repo.git`, `https://github.com/owner/repo` and the like.
fn github_repo(url: &str) -> Option<(String, String)> {
    let (_, rest) = url.split_once("github.com")?;
    let rest = rest.strip_prefix(':').or_else(|| rest.strip_prefix('/'))?;
    let mut parts = rest.trim_end_matches('/').split('/');
    let owner = parts.next()?;
    let repo = crate::forge::without_git_suffix(parts.next()?);
    (!owner.is_empty() && !repo.is_empty()).then(|| (owner.to_owned(), repo.to_owned()))
}

/// The open pull request for a pushed branch, from `gh`.
async fn open_pull_for(gh: &str, cwd: &Path, pushed: &Pushed) -> Option<PullRequestLink> {
    use crate::forge::Forge;
    let url = git(cwd, &["remote", "get-url", "--push", &pushed.remote]).await.unwrap_or_else(|| pushed.remote.clone());
    let pushed_to = github_repo(&url);
    if pushed_to.is_none() {
        let pr = match Forge::from_url(cwd, &url).await {
            Ok(Forge::Gitlab(remote)) => crate::gitlab::branch_pr(cwd, remote, &pushed.branch).await.ok().flatten(),
            Ok(Forge::Bitbucket(repo)) => repo.list("open", 1, Some(&pushed.branch)).await.ok()?.into_iter().next(),
            _ => None,
        };
        if let Some(pr) = pr {
            return review_link(&pr, PullRequestLinkReason::Pushed);
        }
        if url.contains("://") || url.starts_with("git@") {
            return None;
        }
    }
    let fields = "number,url,headRefName,isCrossRepository,headRepositoryOwner,headRepository";
    let out = crate::github::run(cwd, gh, &["pr", "list", "--head", &pushed.branch, "--state", "open", "--limit", "20", "--json", fields])
        .await
        .map_err(|error| tracing::debug!(%error, "no open pull request read for the pushed branch"))
        .ok()?;
    pick_pull(&serde_json::from_str(&out).ok()?, &pushed.branch, pushed_to.as_ref())
}

/// The row of `gh pr list --head <branch>` whose head is `branch` in the
/// repository it was pushed to (`pushed_to`, when that is on GitHub), as T3
/// Code matches a branch to its pull request. A pull request from a fork whose
/// branch has the same name is not ours.
fn pick_pull(rows: &Value, branch: &str, pushed_to: Option<&(String, String)>) -> Option<PullRequestLink> {
    let same = |a: Option<&str>, b: &str| a.is_some_and(|a| a.eq_ignore_ascii_case(b));
    rows.as_array()?.iter().find_map(|row| {
        if row.get("headRefName")?.as_str()? != branch {
            return None;
        }
        let (owner, repo, number) = pull_urls(row.get("url")?.as_str()?).into_iter().next()?;
        let ours = match row.get("isCrossRepository")?.as_bool()? {
            // The head is in the pull request's own repository: ours unless we pushed to someone else's.
            false => pushed_to.is_none_or(|(to_owner, _)| same(Some(&owner), to_owner)),
            // The head is in a fork: ours only when that fork is where we pushed.
            true => pushed_to.is_some_and(|(to_owner, to_repo)| {
                same(row.pointer("/headRepositoryOwner/login").and_then(Value::as_str), to_owner)
                    && same(row.pointer("/headRepository/name").and_then(Value::as_str), to_repo)
            }),
        };
        ours.then(|| link(owner, repo, number, PullRequestLinkReason::Pushed))
    })
}

async fn upstream_and_head(cwd: &Path) -> (Option<String>, Option<String>) {
    let (upstream, head) = tokio::join!(
        crate::github::run(cwd, "git", &["rev-parse", "--verify", "-q", "@{upstream}"]),
        crate::github::run(cwd, "git", &["rev-parse", "--verify", "-q", "HEAD"]),
    );
    (upstream.ok().filter(|s| !s.is_empty()), head.ok().filter(|s| !s.is_empty()))
}

/// `read`'s answer, or `None` when it does not answer within `wait`.
async fn upstream_within<F: std::future::Future<Output = Option<String>>>(read: F, wait: Duration) -> Option<String> {
    tokio::time::timeout(wait, read).await.ok().flatten()
}

impl Orchestrator {
    /// Note the branch's upstream when a turn starts, so its end can tell a push
    /// made by a script (not a `git push` the agent typed) from no push.
    pub(super) async fn record_upstream(&self, thread: &Thread, turn_id: TurnId) {
        // Bounded: this runs before the message is delivered, and the git
        // reads behind it have no timeout of their own, so a hung repository
        // held the turn start for as long as git stayed hung. Past the wait
        // the reads are dropped, which kills the read-only git processes
        // (`kill_on_drop` in `github::spawn`), and no baseline is recorded.
        let read = async { upstream_and_head(Path::new(&thread.cwd)).await.0 };
        let upstream = upstream_within(read, UPSTREAM_BASELINE_WAIT).await;
        let mut all = self.inner.upstream_baselines.lock().unwrap_or_else(|p| p.into_inner());
        all.insert(turn_id, upstream);
        while all.len() > UPSTREAM_BASELINES_KEPT {
            let Some(oldest) = all.keys().min().copied() else { break };
            all.remove(&oldest);
        }
    }

    /// After a turn: link each pull request it created or pushed to, once.
    /// `gh` is the GitHub CLI to ask about a pushed branch; without it (or
    /// signed out) only links printed by `gh pr create` are recorded.
    pub(super) async fn link_turn_pull_requests(&self, thread: &Thread, turn_id: TurnId, gh: &str) {
        let baseline = self.inner.upstream_baselines.lock().unwrap_or_else(|p| p.into_inner()).remove(&turn_id);
        let (calls, mut linked) = match self.inner.store.turn_tool_calls_and_links(thread.id, turn_id) {
            Ok(found) => found,
            Err(error) => return tracing::warn!(thread_id = %thread.id, %error, "could not read the turn's tool calls"),
        };
        let mut created = Vec::new();
        let mut pushes = Vec::new();
        for (seq, call) in calls {
            let command = Command::read(&command_of(&call.input));
            if command.creates == 0 && command.pushes.is_empty() {
                continue;
            }
            let Ok(Some(result)) = self.inner.store.tool_call_result_through(thread.id, &call.id, Some(seq), EventSeq::MAX, true) else {
                continue;
            };
            if result.is_error {
                continue;
            }
            for pull in created_pulls(&command, &printed_text(&result.output, result.stream.as_deref())) {
                if !created.contains(&pull) {
                    created.push(pull);
                }
            }
            pushes.extend(command.pushes);
        }
        let mut links: Vec<PullRequestLink> =
            created.into_iter().map(|(owner, repo, number)| link(owner, repo, number, PullRequestLinkReason::Created)).collect();
        // Group threads run git in each member; only their `gh pr create` links are read.
        if !group_git::is_group(thread) {
            let cwd = Path::new(&thread.cwd);
            let mut branches: Vec<Pushed> = Vec::new();
            for push in &pushes {
                branches.extend(pushed_branches(cwd, push).await);
            }
            if let Some(before) = baseline {
                branches.extend(pushed_by_script(cwd, before).await);
            }
            let mut seen = Vec::new();
            for pushed in branches {
                if seen.contains(&pushed) || seen.len() >= PUSHED_BRANCHES_READ {
                    continue;
                }
                seen.push(pushed.clone());
                if is_default_branch(cwd, &pushed.remote, &pushed.branch).await {
                    continue;
                }
                if let Some(pull) = open_pull_for(gh, cwd, &pushed).await {
                    links.push(pull);
                }
            }
        }
        for link in links {
            self.record_pull_link(thread.id, turn_id, link, &mut linked);
        }
    }

    /// Koko's own Create pull request: link it to the thread's latest turn.
    pub(crate) fn link_created_pull_request(&self, thread_id: ThreadId, pr: &methods::PullRequest) {
        let Some(created) = review_link(pr, PullRequestLinkReason::Created) else { return };
        let Ok(Some(turn_id)) = self.inner.store.latest_turn_id(thread_id) else { return };
        let Ok((_, mut linked)) = self.inner.store.turn_tool_calls_and_links(thread_id, turn_id) else { return };
        self.record_pull_link(thread_id, turn_id, created, &mut linked);
    }

    /// A thread that creates a pull request, or pushes to a branch with an open one, starts
    /// actively watching it (#492): a scheduled check stops settling the thread quietly, and a
    /// check that already did (its own link lands after the turn ended) lifts it back out.
    /// The watch is the list of pull request URLs under `pull_watch:<thread>`. It ends when
    /// the daemon sees the pull request merged or closed (`observe_pull_request`). A link
    /// event in the history alone starts no watch, so it never exempts a thread for good.
    pub(super) fn pull_request_linked_to(&self, thread_id: ThreadId, link: &PullRequestLink) {
        let store = &self.inner.store;
        let mut watches = self.pull_watches(thread_id).unwrap_or_default();
        if !watches.iter().any(|url| same_pull_url(url, &link.url)) {
            watches.push(link.url.clone());
            if let Err(error) =
                store.meta_set(&format!("{PULL_WATCH_PREFIX}{thread_id}"), &serde_json::to_string(&watches).unwrap_or_default())
            {
                tracing::warn!(%thread_id, %error, "could not record the pull request watch");
            }
        }
        let lifted = match store.meta_get(&format!("quiet_settled:{thread_id}")) {
            Ok(Some(_)) => self.lift_quiet_settle(thread_id),
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = lifted {
            tracing::warn!(%thread_id, %error, "could not lift a quiet scheduled check");
        }
    }

    /// The pull requests the thread actively watches, by URL.
    fn pull_watches(&self, thread_id: ThreadId) -> Result<Vec<String>> {
        let Some(raw) = self.inner.store.meta_get(&format!("{PULL_WATCH_PREFIX}{thread_id}"))? else { return Ok(Vec::new()) };
        Ok(serde_json::from_str(&raw).unwrap_or_default())
    }

    /// Whether the thread actively watches a pull request (`schedules.rs` quiet settle).
    pub(super) fn thread_watches_pull_request(&self, thread_id: ThreadId) -> Result<bool> {
        Ok(!self.pull_watches(thread_id)?.is_empty())
    }

    /// The daemon read this pull request (detail or list, including the followed pull
    /// request poll): a merged or closed one ends every thread's watch on it, so a later
    /// quiet check settles as usual. An open one changes nothing.
    pub(crate) fn observe_pull_request(&self, pr: &methods::PullRequest) {
        if pr.state.eq_ignore_ascii_case("OPEN") {
            return;
        }
        let store = &self.inner.store;
        let entries = match store.meta_list_prefix(PULL_WATCH_PREFIX) {
            Ok(entries) => entries,
            Err(error) => return tracing::warn!(%error, "could not read pull request watches"),
        };
        for (key, raw) in entries {
            let watches: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
            let kept: Vec<String> = watches.iter().filter(|url| !same_pull_url(url, &pr.url)).cloned().collect();
            if kept.len() != watches.len()
                && let Err(error) = store.meta_set(&key, &serde_json::to_string(&kept).unwrap_or_default())
            {
                tracing::warn!(%error, "could not end a pull request watch");
            }
        }
    }

    /// One event per pull request per turn: a push after `gh pr create` keeps the "created" link.
    fn record_pull_link(&self, thread_id: ThreadId, turn_id: TurnId, link: PullRequestLink, linked: &mut Vec<PullRequestLink>) {
        let key = |l: &PullRequestLink| (l.owner.to_ascii_lowercase(), l.repo.to_ascii_lowercase(), l.number);
        if linked.iter().any(|known| key(known) == key(&link)) {
            return;
        }
        match self.emit(thread_id, Some(turn_id), EventPayload::PullRequestLinked { link: link.clone() }) {
            Ok(_) => {
                self.pull_request_linked_to(thread_id, &link);
                linked.push(link);
            }
            Err(error) => tracing::warn!(%thread_id, %error, "could not link the pull request"),
        }
    }
}

/// `pull_watch:<thread>`: a JSON list of the pull request URLs the thread actively watches.
const PULL_WATCH_PREFIX: &str = "pull_watch:";

/// Two spellings of one pull request URL: case and a trailing slash do not split a watch.
fn same_pull_url(a: &str, b: &str) -> bool {
    a.trim_end_matches('/').eq_ignore_ascii_case(b.trim_end_matches('/'))
}

/// Each turn's upstream when it started (`record_upstream`).
pub(super) type UpstreamBaselines = std::sync::Mutex<HashMap<TurnId, Option<String>>>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_create_and_push_in_every_shell_shape() {
        let cases = [
            (json!({"command": "git add -A && git commit -m x && git push -u origin feat"}), 0, 1),
            (json!({"cmd": ["bash", "-lc", "gh pr create --fill --base main"]}), 1, 0),
            (json!({"cmd": ["/bin/zsh", "-lc", "git commit -m 'push it' && git push"]}), 0, 1),
            (json!({"rawInput": {"command": "cd api; /opt/homebrew/bin/gh -R acme/api pr create -t 'Fix'"}}), 1, 0),
            (json!({"command": "gh pr view 12 && git -C web push"}), 0, 1),
            (json!({"command": "echo 'gh pr create is how' > notes.md"}), 0, 0),
            (json!({"command": "git commit -m 'push the fix' && GH_PAGER= gh pr list"}), 0, 0),
            (json!({"file_path": "src/main.rs"}), 0, 0),
        ];
        for (input, creates, pushes) in cases {
            let read = Command::read(&command_of(&input));
            assert_eq!((read.creates, read.pushes.len()), (creates, pushes), "{input}");
        }
    }

    #[test]
    fn a_create_links_only_the_urls_it_printed_as_new() {
        let create = Command::read("gh pr create --fill");
        assert_eq!(
            created_pulls(&create, "Creating pull request\n\nhttps://github.com/acme/app/pull/42\n"),
            [("acme".to_owned(), "app".to_owned(), 42)]
        );
        // Mentioned in prose, not printed as the result.
        assert_eq!(created_pulls(&create, "see https://github.com/acme/app/pull/41 for context"), []);
        // Two URLs from one create: something else printed one of them.
        assert_eq!(created_pulls(&create, "https://github.com/acme/app/pull/41\nhttps://github.com/acme/app/pull/42"), []);
        // A listing beside the create prints other pull requests.
        assert_eq!(created_pulls(&Command::read("gh pr create --fill; gh pr list"), "https://github.com/acme/app/pull/42"), []);
        // `gh pr view 12` printed an existing one.
        assert_eq!(
            created_pulls(&Command::read("gh pr view 12 --json url -q .url && gh pr create --fill"), "https://github.com/acme/app/pull/12"),
            []
        );
    }

    #[test]
    fn a_fork_branch_with_the_same_name_is_not_ours() {
        let fork = |number: u64, branch: &str, owner: &str| {
            json!({"number": number, "url": format!("https://github.com/efrizalde/koko/pull/{number}"), "headRefName": branch,
                   "isCrossRepository": true, "headRepositoryOwner": {"login": owner}, "headRepository": {"name": "koko"}})
        };
        let ours = |number: u64, branch: &str| {
            json!({"number": number, "url": format!("https://github.com/efrizalde/koko/pull/{number}"), "headRefName": branch,
                   "isCrossRepository": false, "headRepositoryOwner": {"login": "efrizalde"}, "headRepository": {"name": "koko"}})
        };
        let origin = ("efrizalde".to_owned(), "koko".to_owned());
        // #304: `gh pr list --head main` answered with a fork's `main`.
        assert_eq!(pick_pull(&json!([fork(304, "main", "threeanra")]), "main", Some(&origin)), None);
        assert_eq!(pick_pull(&json!([fork(304, "main", "threeanra")]), "main", None), None);
        let found = pick_pull(&json!([fork(9, "feat", "someone"), ours(5, "feat")]), "feat", Some(&origin));
        assert_eq!(found.map(|l| l.number), Some(5));
        // Pushed to our own fork of someone else's repository: its pull request has a cross-repository head.
        let mine = ("threeanra".to_owned(), "koko".to_owned());
        assert_eq!(pick_pull(&json!([ours(5, "feat"), fork(9, "feat", "threeanra")]), "feat", Some(&mine)).map(|l| l.number), Some(9));
        assert_eq!(github_repo("git@github.com:efrizalde/koko.git"), Some(origin.clone()));
        assert_eq!(github_repo("https://github.com/efrizalde/koko"), Some(origin));
        // A repository named with the suffix itself keeps it: only the clone suffix comes off.
        assert_eq!(github_repo("git@github.com:efrizalde/koko.git.git"), Some(("efrizalde".to_owned(), "koko.git".to_owned())));
    }

    #[test]
    fn finds_pull_request_urls_but_not_the_new_pull_request_hint() {
        let printed = "remote: Create a pull request for 'feat' on GitHub by visiting:\nremote:   https://github.com/acme/app/pull/new/feat\n\
                       https://github.com/acme/app/pull/42\nSee https://github.com/acme/app/pull/42.";
        assert_eq!(pull_urls(printed), vec![("acme".to_owned(), "app".to_owned(), 42)]);
        // The web URL names the repository literally, suffix included.
        assert_eq!(pull_urls("https://github.com/acme/app.git/pull/43"), vec![("acme".to_owned(), "app.git".to_owned(), 43)]);
    }

    #[tokio::test]
    async fn a_hung_upstream_read_records_no_baseline() {
        let ready = upstream_within(async { Some("abc".to_owned()) }, Duration::from_secs(5)).await;
        assert_eq!(ready.as_deref(), Some("abc"));
        let hung = upstream_within(std::future::pending::<Option<String>>(), Duration::from_millis(10)).await;
        assert_eq!(hung, None);
    }
}
