//! Read-only commit history for the desktop graph: one streamed page at a
//! time, with branch lanes laid out over the *unfiltered* history so a
//! search keeps each match's lane context instead of collapsing the graph
//! onto the matches. The stream stops as soon as the page (plus one row
//! proving there is more) is filled, so a 100k-commit repository is never
//! loaded into memory to show its first page.

use std::process::Stdio;

use anyhow::{Result, anyhow};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::{LogEntry, Repo, scrub_git_env, spawn_error};
use koko_protocol::process::NoWindow;

/// One history row: the commit plus where it sits in the branch graph.
/// Lane indices are stable across pages of the same walk because the
/// layout is computed from the newest commit down, every time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub entry: LogEntry,
    /// This commit's own lane.
    pub lane: usize,
    /// Lanes that were waiting for this commit and merge into its node
    /// from above, its own lane included when a child claimed it.
    pub incoming: Vec<usize>,
    /// Lanes passing straight through this row.
    pub through: Vec<usize>,
    /// Lanes leaving the node toward its parents, first parent first.
    pub outgoing: Vec<usize>,
    /// Lanes this row's graph spans; the client falls back to a flat list
    /// when this grows past what a dock can draw honestly.
    pub lane_count: usize,
    pub is_head: bool,
}

/// One page of history and whether another page follows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryPage {
    pub entries: Vec<HistoryEntry>,
    pub has_more: bool,
}

/// Assigns lanes as commits arrive newest-first (`git log --topo-order`,
/// so a commit always precedes its parents). Each lane waits for one
/// hash; a commit claims the first lane waiting for it, other lanes
/// waiting for it merge in, and its parents claim lanes below it.
#[derive(Default)]
struct Layout {
    lanes: Vec<Option<String>>,
}

impl Layout {
    fn claim(&mut self, hash: &str) -> usize {
        if let Some(lane) = self.lanes.iter().position(|waiting| waiting.as_deref() == Some(hash)) {
            return lane;
        }
        if let Some(lane) = self.lanes.iter().position(|waiting| waiting.is_none()) {
            self.lanes[lane] = Some(hash.to_string());
            return lane;
        }
        self.lanes.push(Some(hash.to_string()));
        self.lanes.len() - 1
    }

    fn push(&mut self, entry: LogEntry, is_head: bool) -> HistoryEntry {
        let waiting: Vec<usize> =
            self.lanes.iter().enumerate().filter(|(_, hash)| hash.as_deref() == Some(entry.hash.as_str())).map(|(lane, _)| lane).collect();
        let lane = match waiting.first() {
            Some(&lane) => lane,
            None => self.claim(&entry.hash),
        };
        let incoming = waiting.clone();
        let through: Vec<usize> = self
            .lanes
            .iter()
            .enumerate()
            .filter(|(other, hash)| *other != lane && hash.is_some() && hash.as_deref() != Some(entry.hash.as_str()))
            .map(|(other, _)| other)
            .collect();
        // Every lane that waited for this commit is spent; the parents
        // below claim lanes afresh, the first parent preferring this one.
        for &spent in &waiting {
            self.lanes[spent] = None;
        }
        self.lanes[lane] = None;
        let mut outgoing = Vec::new();
        for (index, parent) in entry.parents.iter().enumerate() {
            if outgoing.iter().any(|&claimed: &usize| self.lanes[claimed].as_deref() == Some(parent.as_str())) {
                continue;
            }
            let claimed = if index == 0 && !self.lanes.iter().any(|hash| hash.as_deref() == Some(parent.as_str())) {
                self.lanes[lane] = Some(parent.clone());
                lane
            } else {
                self.claim(parent)
            };
            if !outgoing.contains(&claimed) {
                outgoing.push(claimed);
            }
        }
        let lane_count = [lane]
            .into_iter()
            .chain(incoming.iter().copied())
            .chain(through.iter().copied())
            .chain(outgoing.iter().copied())
            .max()
            .map(|widest| widest + 1)
            .unwrap_or(1);
        while self.lanes.last() == Some(&None) {
            self.lanes.pop();
        }
        HistoryEntry { entry, lane, incoming, through, outgoing, lane_count, is_head }
    }
}

/// Whether a commit matches a history search: message text or author
/// (case-insensitive substring), or a hash prefix.
fn matches(entry: &LogEntry, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    let query = query.to_lowercase();
    entry.hash.to_lowercase().starts_with(&query)
        || entry.author.to_lowercase().contains(&query)
        || entry.subject.to_lowercase().contains(&query)
        || entry.message.to_lowercase().contains(&query)
}

/// Collects one page from a newest-first commit stream. Layout runs on
/// every commit, matching or not; only matches count toward the page.
struct Pager {
    layout: Layout,
    query: String,
    offset: usize,
    limit: usize,
    matched: usize,
    entries: Vec<HistoryEntry>,
    has_more: bool,
}

impl Pager {
    fn new(query: &str, offset: usize, limit: usize) -> Self {
        Self {
            layout: Layout::default(),
            query: query.trim().to_string(),
            offset,
            limit: limit.max(1),
            matched: 0,
            entries: Vec::new(),
            has_more: false,
        }
    }

    /// Feed one commit; returns true when the page is complete and the
    /// stream may stop (one extra match proved `has_more`).
    fn push(&mut self, entry: LogEntry, is_head: bool) -> bool {
        let matched = matches(&entry, &self.query);
        let row = self.layout.push(entry, is_head);
        if !matched {
            return false;
        }
        self.matched += 1;
        if self.matched <= self.offset {
            return false;
        }
        if self.entries.len() < self.limit {
            self.entries.push(row);
            return false;
        }
        self.has_more = true;
        true
    }

    fn finish(self) -> HistoryPage {
        HistoryPage { entries: self.entries, has_more: self.has_more }
    }
}

/// `HEAD -> main, origin/main, tag: v1` into labels. Bare `HEAD` is
/// dropped: the row's `is_head` carries it, once.
fn parse_refs(decorations: &str) -> Vec<String> {
    decorations
        .split(", ")
        .map(str::trim)
        .filter(|label| !label.is_empty() && *label != "HEAD")
        .map(|label| label.strip_prefix("HEAD -> ").unwrap_or(label).to_string())
        .collect()
}

/// One streamed record: fields split by unit separators, the full
/// message last so its newlines cannot break the framing.
fn parse_record(record: &str) -> Option<LogEntry> {
    let mut fields = record.splitn(7, '\x1f');
    let hash = fields.next()?.trim().to_string();
    if hash.is_empty() {
        return None;
    }
    let parents = fields.next().unwrap_or("").split_whitespace().map(str::to_string).collect();
    let author = fields.next().unwrap_or("").to_string();
    let date = fields.next().unwrap_or("").to_string();
    let refs = parse_refs(fields.next().unwrap_or(""));
    let subject = fields.next().unwrap_or("").to_string();
    let message = fields.next().unwrap_or("").trim_end().to_string();
    Some(LogEntry { hash, author, date, subject, parents, refs, message })
}

impl Repo {
    /// A page of commit history, newest first. `all_branches` walks every
    /// branch, remote, and tag (plus HEAD); otherwise only HEAD's history.
    /// `query` searches message, author, and hash prefix while the graph
    /// lanes keep their unfiltered context. Read-only.
    pub async fn history(&self, limit: usize, offset: usize, all_branches: bool, query: &str) -> Result<HistoryPage> {
        let head = self.head().await;
        if head.is_none() {
            // An unborn HEAD may still sit beside other branches; with no
            // refs at all there is simply no history yet.
            let refs =
                self.git(&["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]).await.unwrap_or_default();
            if refs.trim().is_empty() {
                return Ok(HistoryPage { entries: Vec::new(), has_more: false });
            }
        }
        let mut cmd = Command::new("git").no_window();
        scrub_git_env(&mut cmd);
        cmd.arg("-C").arg(&self.workdir).args([
            "log",
            "--no-show-signature",
            "--topo-order",
            "--format=%x1e%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1f%B",
        ]);
        if all_branches {
            cmd.args(["--branches", "--remotes", "--tags"]);
            if head.is_some() {
                cmd.arg("HEAD");
            }
        } else {
            cmd.arg("HEAD");
        }
        cmd.envs(self.env.iter().map(|(k, v)| (k, v))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(spawn_error)?;
        let mut stdout = child.stdout.take().expect("stdout piped");
        let mut stderr = child.stderr.take().expect("stderr piped");
        let stderr_task = tokio::spawn(async move {
            let mut text = String::new();
            let mut chunk = [0u8; 4096];
            while let Ok(read) = stderr.read(&mut chunk).await {
                if read == 0 || text.len() > 8192 {
                    break;
                }
                text.push_str(&String::from_utf8_lossy(&chunk[..read]));
            }
            text
        });

        let mut pager = Pager::new(query, offset, limit);
        let mut buffer: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 16384];
        let mut done = false;
        loop {
            let read = stdout.read(&mut chunk).await?;
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            // Drain every complete record; the tail may still be arriving.
            while let Some(next) = buffer.iter().skip(1).position(|byte| *byte == 0x1e).map(|at| at + 1) {
                let record: Vec<u8> = buffer.drain(..next).collect();
                if let Some(entry) = parse_record(&String::from_utf8_lossy(&record[1..])) {
                    let is_head = head.as_deref() == Some(entry.hash.as_str());
                    if pager.push(entry, is_head) {
                        done = true;
                        break;
                    }
                }
            }
            if done {
                break;
            }
        }
        if done {
            // The page is full; stop git rather than reading a large
            // repository's whole history for rows nobody asked for.
            let _ = child.kill().await;
            stderr_task.abort();
            return Ok(pager.finish());
        }
        let tail = String::from_utf8_lossy(&buffer);
        if let Some(entry) = parse_record(tail.trim_start_matches('\x1e')) {
            let is_head = head.as_deref() == Some(entry.hash.as_str());
            pager.push(entry, is_head);
        }
        let status = child.wait().await?;
        let stderr = stderr_task.await.unwrap_or_default();
        if !status.success() && pager.entries.is_empty() {
            return Err(anyhow!("git log failed: {}", stderr.trim()));
        }
        Ok(pager.finish())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commit(hash: &str, parents: &[&str], subject: &str) -> LogEntry {
        LogEntry {
            hash: hash.to_string(),
            author: "Ada".to_string(),
            date: "2026-12-17T00:00:00+00:00".to_string(),
            subject: subject.to_string(),
            parents: parents.iter().map(|parent| parent.to_string()).collect(),
            refs: Vec::new(),
            message: subject.to_string(),
        }
    }

    fn page(commits: Vec<LogEntry>, query: &str, offset: usize, limit: usize) -> HistoryPage {
        let mut pager = Pager::new(query, offset, limit);
        for entry in commits {
            if pager.push(entry, false) {
                break;
            }
        }
        pager.finish()
    }

    #[test]
    fn lanes_stay_correct_across_a_merge_and_convergence() {
        // M merges B into A; both descend from root R.
        let rows = page(
            vec![
                commit("m", &["a", "b"], "merge"),
                commit("a", &["r"], "main work"),
                commit("b", &["r"], "side work"),
                commit("r", &[], "root"),
            ],
            "",
            0,
            10,
        )
        .entries;
        assert_eq!(rows.iter().map(|row| row.lane).collect::<Vec<_>>(), [0, 0, 1, 0]);
        assert_eq!(rows[0].outgoing, [0, 1], "merge leaves toward both parents");
        assert_eq!(rows[1].through, [1], "the side lane passes the main commit");
        assert_eq!(rows[2].outgoing, [0], "the side lane converges toward the root's lane");
        assert_eq!(rows[3].incoming, [0]);
        assert!(rows[3].outgoing.is_empty(), "a root has nowhere to go");
    }

    #[test]
    fn octopus_merge_claims_a_lane_per_parent() {
        let rows = page(
            vec![
                commit("m", &["a", "b", "c"], "octopus"),
                commit("a", &["r"], "a"),
                commit("b", &["r"], "b"),
                commit("c", &["r"], "c"),
                commit("r", &[], "root"),
            ],
            "",
            0,
            10,
        )
        .entries;
        assert_eq!(rows[0].outgoing, [0, 1, 2]);
        assert_eq!(rows.iter().map(|row| row.lane).collect::<Vec<_>>(), [0, 0, 1, 2, 0]);
        assert_eq!(rows[2].outgoing, [0], "side parents converge on the root's lane");
        assert_eq!(rows[3].outgoing, [0]);
        assert_eq!(rows[4].incoming, [0]);
        assert_eq!(rows[0].lane_count, 3);
    }

    #[test]
    fn search_keeps_the_unfiltered_lane_context() {
        let commits = vec![
            commit("m", &["a", "b"], "merge"),
            commit("a", &["r"], "main work"),
            commit("b", &["r"], "needle on the side"),
            commit("r", &[], "root"),
        ];
        let found = page(commits, "NEEDLE", 0, 10).entries;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].lane, 1, "the match stays on its side lane, not collapsed to lane 0");
        assert_eq!(found[0].through, [0]);
    }

    #[test]
    fn search_matches_author_message_and_hash_prefix() {
        let mut by_message = commit("abc123", &[], "subject");
        by_message.message = "subject\n\nbody mentions quokka".to_string();
        let commits = vec![by_message, commit("def456", &["abc123"], "other")];
        assert_eq!(page(commits.clone(), "quokka", 0, 10).entries[0].entry.hash, "abc123");
        assert_eq!(page(commits.clone(), "ada", 0, 10).entries.len(), 2, "author, case-insensitive");
        assert_eq!(page(commits, "def4", 0, 10).entries[0].entry.hash, "def456");
    }

    #[test]
    fn a_first_page_of_a_huge_history_stops_early_and_stays_bounded() {
        let mut pager = Pager::new("", 0, 50);
        let mut fed = 0;
        for index in (0..100_000).rev() {
            fed += 1;
            let hash = format!("{index:040x}");
            let parent = if index == 0 { Vec::new() } else { vec![format!("{:040x}", index - 1)] };
            let entry = LogEntry { hash, parents: parent, ..commit("x", &[], "work") };
            if pager.push(entry, false) {
                break;
            }
        }
        let page = pager.finish();
        assert_eq!(page.entries.len(), 50);
        assert!(page.has_more);
        assert_eq!(fed, 51, "the stream stops once the page plus its proof row arrived");
    }

    #[test]
    fn paging_offsets_over_matches_only() {
        let commits: Vec<LogEntry> = (0..10).map(|index| commit(&format!("h{index}"), &[], "work")).collect();
        let second = page(commits, "work", 4, 3);
        assert_eq!(second.entries.iter().map(|row| row.entry.hash.as_str()).collect::<Vec<_>>(), ["h4", "h5", "h6"]);
        assert!(second.has_more);
    }

    async fn fixture_repo() -> (tempfile::TempDir, Repo) {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repo::new(dir.path());
        repo.git(&["init", "-q"]).await.unwrap();
        repo.git(&["symbolic-ref", "HEAD", "refs/heads/main"]).await.unwrap();
        repo.git(&["config", "core.autocrlf", "false"]).await.unwrap();
        repo.git(&["config", "user.email", "ada@example.com"]).await.unwrap();
        repo.git(&["config", "user.name", "Ada"]).await.unwrap();
        (dir, repo)
    }

    async fn write_commit(dir: &std::path::Path, repo: &Repo, file: &str, text: &str, message: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        repo.git(&["add", "."]).await.unwrap();
        repo.git(&["commit", "-q", "-m", message]).await.unwrap();
    }

    #[tokio::test]
    async fn history_reads_a_fixture_repository_with_branches_tags_and_search() {
        let (dir, repo) = fixture_repo().await;
        write_commit(dir.path(), &repo, "a.txt", "one\n", "root work").await;
        repo.git(&["tag", "v1"]).await.unwrap();
        repo.git(&["checkout", "-q", "-b", "side"]).await.unwrap();
        write_commit(dir.path(), &repo, "b.txt", "side\n", "side needle").await;
        repo.git(&["checkout", "-q", "main"]).await.unwrap();
        write_commit(dir.path(), &repo, "a.txt", "two\n", "main work").await;
        repo.git(&["merge", "-q", "--no-ff", "side", "-m", "merge side"]).await.unwrap();

        let all = repo.history(10, 0, true, "").await.unwrap();
        let subjects: Vec<&str> = all.entries.iter().map(|row| row.entry.subject.as_str()).collect();
        assert_eq!(subjects.first(), Some(&"merge side"));
        assert_eq!(subjects.last(), Some(&"root work"));
        assert!(subjects.contains(&"main work") && subjects.contains(&"side needle"), "{subjects:?}");
        assert!(all.entries[0].is_head);
        assert_eq!(all.entries[0].entry.parents.len(), 2);
        assert_eq!(all.entries[0].outgoing.len(), 2);
        assert!(all.entries[0].entry.refs.contains(&"main".to_string()), "{:?}", all.entries[0].entry.refs);
        assert!(all.entries[3].entry.refs.contains(&"tag: v1".to_string()), "{:?}", all.entries[3].entry.refs);
        assert!(!all.has_more);

        let found = repo.history(10, 0, true, "needle").await.unwrap();
        assert_eq!(found.entries.len(), 1);
        assert_eq!(found.entries[0].lane, 1, "search keeps the side lane");

        // Current-branch history after the merge contains the side commit
        // too; a branch that was never merged stays out until asked.
        repo.git(&["checkout", "-q", "-b", "unmerged", "v1"]).await.unwrap();
        write_commit(dir.path(), &repo, "c.txt", "c\n", "unmerged work").await;
        repo.git(&["checkout", "-q", "main"]).await.unwrap();
        let current = repo.history(10, 0, false, "").await.unwrap();
        assert!(!current.entries.iter().any(|row| row.entry.subject == "unmerged work"));
        let every = repo.history(10, 0, true, "unmerged").await.unwrap();
        assert_eq!(every.entries.len(), 1);

        // Rewritten history: amend the tip and the graph follows the new
        // parent chain, with no lane left waiting for the old hash.
        write_commit(dir.path(), &repo, "a.txt", "three\n", "main work rewritten").await;
        repo.git(&["commit", "-q", "--amend", "-m", "main work rewritten twice"]).await.unwrap();
        let rewritten = repo.history(10, 0, false, "").await.unwrap();
        assert_eq!(rewritten.entries[0].entry.subject, "main work rewritten twice");
        assert_eq!(rewritten.entries[0].lane, 0);
        assert_eq!(rewritten.entries[1].entry.hash, rewritten.entries[0].entry.parents[0]);
    }

    #[tokio::test]
    async fn signature_display_never_leaks_into_parsed_log_reads() {
        let (dir, repo) = fixture_repo().await;
        write_commit(dir.path(), &repo, "a.txt", "one\n", "root work").await;
        let root = repo.head().await.unwrap();
        let tree = repo.git(&["rev-parse", "HEAD^{tree}"]).await.unwrap();
        // A commit carrying a signature header, written as an object so the
        // test needs no signing key. With signature display on, git prints
        // the check ahead of the requested format for this commit.
        let object = format!(
            "tree {tree}\nparent {root}\nauthor Ada <ada@example.com> 1700000000 +0000\ncommitter Ada <ada@example.com> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fakefakefake\n -----END PGP SIGNATURE-----\n\nsigned work\n\nbody line\nKoko-Skipped: previews (123 bytes)\n"
        );
        let object_path = dir.path().join("signed-commit-object");
        std::fs::write(&object_path, object).unwrap();
        let signed = repo.git(&["hash-object", "-t", "commit", "-w", object_path.to_str().unwrap()]).await.unwrap();
        repo.git(&["update-ref", "HEAD", &signed]).await.unwrap();

        // A stand-in verifier, so the check text appears whether or not a
        // real gpg is installed: without one, git reports the missing
        // verifier on stderr only and this test would pass with the
        // suppression removed.
        let verifier = dir.path().join(if cfg!(windows) { "fake-gpg.bat" } else { "fake-gpg" });
        let script = if cfg!(windows) {
            "@echo gpg: fake signature check 1>&2\r\n@exit /b 1\r\n"
        } else {
            "#!/bin/sh\necho \"gpg: fake signature check\" >&2\nexit 1\n"
        };
        std::fs::write(&verifier, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&verifier, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let shown = Repo::new(dir.path()).with_env([
            ("GIT_CONFIG_COUNT".to_string(), "2".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "log.showSignature".to_string()),
            ("GIT_CONFIG_VALUE_0".to_string(), "true".to_string()),
            ("GIT_CONFIG_KEY_1".to_string(), "gpg.program".to_string()),
            ("GIT_CONFIG_VALUE_1".to_string(), verifier.to_string_lossy().into_owned()),
        ]);
        // Control: an unsuppressed read really does carry the check text,
        // so the parsed reads below fail if the suppression goes away.
        let control = shown.git(&["log", "-1", "--format=%H"]).await.unwrap();
        assert!(control.contains("gpg: fake signature check"), "{control}");
        let page = shown.history(10, 0, false, "").await.unwrap();
        assert_eq!(page.entries.len(), 2);
        assert_eq!(page.entries[0].entry.hash, signed, "plain hash, no signature text");
        assert!(page.entries[0].is_head);
        assert_eq!(page.entries[0].entry.subject, "signed work");
        assert!(!page.entries[0].entry.message.contains("gpg:"), "{}", page.entries[0].entry.message);
        assert_eq!(page.entries[1].entry.hash, root);
        assert!(!page.entries[1].entry.message.contains("gpg:"), "{}", page.entries[1].entry.message);

        let list = shown.log(10).await.unwrap();
        assert_eq!(list.iter().map(|entry| entry.hash.as_str()).collect::<Vec<_>>(), [signed.as_str(), root.as_str()]);
        let range = shown.log_range(&root, "HEAD", 10).await.unwrap();
        assert_eq!(range.len(), 1);
        assert_eq!(range[0].entry.hash, signed);
        assert_eq!(range[0].entry.subject, "signed work");
        assert_eq!(shown.snapshot_skipped(&signed).await.unwrap(), ["previews"]);
    }

    #[tokio::test]
    async fn history_of_an_empty_repository_is_empty_not_an_error() {
        let (_dir, repo) = fixture_repo().await;
        assert!(repo.history(10, 0, false, "").await.unwrap().entries.is_empty());
        assert!(repo.history(10, 0, true, "").await.unwrap().entries.is_empty());
    }
}
