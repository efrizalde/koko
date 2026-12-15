//! Bitbucket Cloud. Credentials are sent only to the fixed API origin.
use anyhow::{Context, Result, bail, ensure};
use koko_protocol::methods::*;
use reqwest::{Client, Method, Url};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

pub(crate) struct Repo(String);

fn text(v: &Value, path: &str) -> String {
    v.pointer(path).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn values(v: &Value) -> Result<&[Value]> {
    v["values"].as_array().map(Vec::as_slice).context("Bitbucket returned an invalid page.")
}

impl Repo {
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        let url = if let Some(path) = raw.strip_prefix("git@bitbucket.org:") {
            Url::parse(&format!("ssh://bitbucket.org/{path}")).ok()?
        } else {
            Url::parse(raw).ok()?
        };
        if !matches!(url.scheme(), "https" | "ssh") || url.host_str() != Some("bitbucket.org") || url.password().is_some() {
            return None;
        }
        let path = url.path().trim_matches('/').trim_end_matches(".git");
        (path.split('/').count() == 2
            && path
                .split('/')
                .all(|s| !s.is_empty() && s != "." && s != ".." && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))))
        .then(|| Self(path.to_owned()))
    }

    fn endpoint(&self, suffix: &str) -> Url {
        Url::parse(&format!("https://api.bitbucket.org/2.0/repositories/{}/pullrequests{suffix}", self.0)).expect("validated repository")
    }

    async fn request(&self, method: Method, url: Url, body: Option<Value>) -> Result<Vec<u8>> {
        static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        let client = CLIENT.get_or_init(|| {
            Client::builder()
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() < 3 && attempt.url().origin() == attempt.previous()[0].origin() {
                        attempt.follow()
                    } else {
                        attempt.stop()
                    }
                }))
                .build()
                .expect("Bitbucket HTTP client")
        });
        let mut req = client.request(method, url);
        if let Ok(token) = std::env::var("BITBUCKET_API_TOKEN") {
            let email = std::env::var("BITBUCKET_EMAIL").context("Bitbucket API tokens require BITBUCKET_EMAIL.")?;
            req = req.basic_auth(email, Some(token));
        } else if let Ok(token) = std::env::var("BITBUCKET_ACCESS_TOKEN") {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let mut res = req.send().await.context("Bitbucket request failed")?;
        match res.status().as_u16() {
            200..=299 => {}
            401 | 403 | 404 => bail!(
                "Bitbucket could not access this resource. Check repository access and configure BITBUCKET_EMAIL and BITBUCKET_API_TOKEN or BITBUCKET_ACCESS_TOKEN on the daemon."
            ),
            429 => bail!("Bitbucket rate limit reached. Try again later."),
            status => bail!("Bitbucket returned HTTP {status}."),
        }
        let mut buf = Vec::new();
        while let Some(chunk) = res.chunk().await.context("Bitbucket response interrupted")? {
            ensure!(buf.len() + chunk.len() <= 8 * 1024 * 1024, "Bitbucket response too large. Open this pull request in the browser.");
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    async fn get(&self, url: Url) -> Result<Value> {
        serde_json::from_slice(&self.request(Method::GET, url, None).await?).context("Bitbucket returned invalid JSON")
    }

    fn parse_pr(&self, v: &Value) -> Result<PullRequest> {
        let number = v["id"].as_u64().context("Bitbucket returned an invalid pull request")?;
        let state = match v["state"].as_str() {
            Some("MERGED") => "MERGED",
            Some("OPEN") => "OPEN",
            _ => "CLOSED",
        };
        let participants = v["participants"].as_array().map(Vec::as_slice).unwrap_or_default();
        let review_decision = if participants.iter().any(|p| p["state"] == "changes_requested") {
            Some("CHANGES_REQUESTED".into())
        } else if participants.iter().any(|p| p["approved"] == true) {
            Some("APPROVED".into())
        } else {
            None
        };
        Ok(PullRequest {
            number,
            title: text(v, "/title"),
            url: format!("https://bitbucket.org/{}/pull-requests/{number}", self.0),
            state: state.into(),
            head: text(v, "/source/branch/name"),
            base: text(v, "/destination/branch/name"),
            is_draft: v["draft"] == true,
            author: text(v, "/author/display_name"),
            updated_at: text(v, "/updated_on").parse().unwrap_or_else(|_| chrono::Utc::now()),
            created_at: text(v, "/created_on").parse().ok(),
            author_avatar_url: v.pointer("/author/links/avatar/href").and_then(Value::as_str).map(str::to_owned),
            author_is_bot: false,
            additions: None,
            deletions: None,
            review_decision,
            mergeable: None,
            merge_state_status: None,
            auto_merge: None,
            merge_queue: None,
            labels: vec![],
            checks_summary: None,
            repo: None,
        })
    }

    pub async fn list(&self, state: &str, limit: u32, branch: Option<&str>) -> Result<Vec<PullRequest>> {
        let states: &[&str] = match state {
            "open" => &["OPEN"],
            "merged" => &["MERGED"],
            "closed" => &["DECLINED", "SUPERSEDED"],
            "all" => &["OPEN", "MERGED", "DECLINED", "SUPERSEDED"],
            _ => bail!("Invalid Bitbucket filter"),
        };
        let mut url = self.endpoint("");
        for state in states {
            url.query_pairs_mut().append_pair("state", state);
        }
        url.query_pairs_mut().append_pair("pagelen", &limit.clamp(1, 100).to_string()).append_pair("sort", "-updated_on");
        if let Some(branch) = branch {
            url.query_pairs_mut()
                .append_pair("q", &format!("source.branch.name={} AND source.repository.full_name={}", json!(branch), json!(self.0)));
        }
        values(&self.get(url).await?)?.iter().map(|v| self.parse_pr(v)).collect()
    }

    pub async fn detail(&self, n: u64) -> Result<PrDetailResult> {
        let (pr, statuses, stats) = tokio::join!(
            self.get(self.endpoint(&format!("/{n}"))),
            self.get(self.endpoint(&format!("/{n}/statuses?pagelen=100"))),
            self.get(self.endpoint(&format!("/{n}/diffstat?pagelen=100")))
        );
        let v = pr?;
        let mut pull_request = self.parse_pr(&v)?;
        let mut changed_files = 0;
        if let Ok(stats) = stats
            && let Ok(rows) = values(&stats)
        {
            changed_files = stats["size"].as_u64().unwrap_or(rows.len() as u64) as u32;
            if stats["next"].is_null() {
                let sum = |key: &str| rows.iter().filter_map(|r| r[key].as_u64()).sum::<u64>() as u32;
                pull_request.additions = Some(sum("lines_added"));
                pull_request.deletions = Some(sum("lines_removed"));
            }
        }
        let checks_truncated = !statuses.as_ref().is_ok_and(|s| s["next"].is_null());
        let checks = statuses.iter().flat_map(|s| values(s).unwrap_or_default()).map(check).collect();
        let merged = pull_request.state == "MERGED";
        Ok(PrDetailResult {
            pull_request,
            body: text(&v, "/description"),
            head_sha: text(&v, "/source/commit/hash"),
            reviewers: v["reviewers"].as_array().into_iter().flatten().map(|u| text(u, "/display_name")).collect(),
            checks,
            changed_files,
            merge_state_status: None,
            reviews: vec![],
            comment_count: v["comment_count"].as_u64().map(|n| n as u32),
            merged_at: None,
            merged_by: merged.then(|| text(&v, "/closed_by/display_name")),
            closed_at: None,
            assignees: vec![],
            viewer: Some(PrViewer {
                can_merge: false,
                can_merge_as_admin: false,
                can_update_branch: false,
                can_enable_auto_merge: false,
                can_disable_auto_merge: false,
                can_mark_ready: false,
                // No permission signal is read for Bitbucket yet: no pencil.
                can_rename: false,
                merge_methods: vec![],
                login: None,
                is_author: false,
                can_approve: false,
                approval_counts: false,
                review_state: None,
                review_commit: None,
            }),
            behind_by: None,
            checks_truncated,
            timeline_counts: None,
            merge_blockers: vec![],
            reviews_truncated: false,
            merge_queue_required: false,
        })
    }

    pub async fn create(&self, cwd: &Path, title: &str, body: &str, base: &str, draft: bool) -> Result<PullRequest> {
        let head = crate::github::run(cwd, "git", &["symbolic-ref", "--short", "HEAD"]).await?;
        let body = json!({"title":title,"description":body,"draft":draft,"source":{"branch":{"name":head}},"destination":{"branch":{"name":base}}});
        let bytes = self.request(Method::POST, self.endpoint(""), Some(body)).await?;
        self.parse_pr(&serde_json::from_slice(&bytes)?)
    }

    pub async fn action(&self, p: &PrActionParams) -> Result<()> {
        ensure!(p.inline_comments.is_empty(), "Bitbucket inline reviews must be submitted in the browser.");
        let (suffix, body) = match p.action {
            PrActionKind::Comment => ("comments", Some(json!({"content":{"raw":p.body}}))),
            PrActionKind::Close => ("decline", None),
            PrActionKind::Approve if p.body.trim().is_empty() => ("approve", None),
            PrActionKind::RequestChanges if p.body.trim().is_empty() => ("request-changes", None),
            _ => bail!("Bitbucket requires this action in the browser. Your draft is kept."),
        };
        self.request(Method::POST, self.endpoint(&format!("/{}/{suffix}", p.number)), body).await?;
        Ok(())
    }

    pub async fn page(&self, p: &PrPageParams) -> Result<PrPageResult> {
        let page = match &p.cursor {
            Some(cursor) => cursor.parse()?,
            None => p.page,
        };
        ensure!((1..=1000).contains(&page), "Invalid Bitbucket page");
        let mut result =
            PrPageResult { checks: vec![], files: vec![], entries: vec![], page, has_more: false, timeline: vec![], next_cursor: None };
        let n = p.number;
        if matches!(p.kind, PrPageKind::Files) {
            let bytes = self.request(Method::GET, self.endpoint(&format!("/{n}/diff")), None).await?;
            result.files = files(&String::from_utf8_lossy(&bytes));
            return Ok(result);
        }
        let suffix = if matches!(p.kind, PrPageKind::Checks) { "statuses" } else { "comments" };
        let data = self.get(self.endpoint(&format!("/{n}/{suffix}?page={page}&pagelen=50"))).await?;
        result.has_more = !data["next"].is_null();
        for row in values(&data)? {
            if matches!(p.kind, PrPageKind::Checks) {
                result.checks.push(check(row));
                continue;
            }
            if row["deleted"] == true {
                continue;
            }
            let id = row["id"].as_u64().context("Invalid Bitbucket comment")?;
            let author = text(row, "/user/display_name");
            let body = text(row, "/content/raw");
            let url = text(row, "/links/html/href");
            if matches!(p.kind, PrPageKind::Timeline) {
                result.timeline.push(PrTimelineEvent {
                    id: id.to_string(),
                    kind: PrTimelineKind::Comment,
                    created_at: text(row, "/created_on"),
                    author,
                    avatar_url: None,
                    author_is_bot: false,
                    body,
                    state: None,
                    url: Some(url),
                    sha: None,
                    before_sha: None,
                    target: None,
                    inline_comments: vec![],
                    inline_count: None,
                });
            } else if matches!(p.kind, PrPageKind::ReviewComments) != row["inline"].is_null() && !matches!(p.kind, PrPageKind::Reviews) {
                let inline = &row["inline"];
                result.entries.push(PrReviewEntry {
                    id,
                    author,
                    body,
                    state: "COMMENTED".into(),
                    path: inline["path"].as_str().map(str::to_owned),
                    line: inline["to"].as_u64().or_else(|| inline["from"].as_u64()).map(|n| n as u32),
                    side: (!inline.is_null()).then(|| if inline["to"].is_null() { "LEFT".into() } else { "RIGHT".into() }),
                    url,
                    updated_at: text(row, "/updated_on"),
                    avatar_url: None,
                    author_is_bot: false,
                });
            }
        }
        if matches!(p.kind, PrPageKind::Timeline) && result.has_more {
            result.next_cursor = Some((page + 1).to_string());
        }
        Ok(result)
    }
}

fn check(row: &Value) -> PrCheck {
    let (status, conclusion) = match row["state"].as_str() {
        Some("SUCCESSFUL") => ("COMPLETED", "SUCCESS"),
        Some("FAILED") => ("COMPLETED", "FAILURE"),
        Some("STOPPED") => ("COMPLETED", "CANCELLED"),
        _ => ("IN_PROGRESS", ""),
    };
    PrCheck {
        name: text(row, "/name"),
        status: status.into(),
        conclusion: conclusion.into(),
        url: text(row, "/url"),
        is_required: None,
        allow_failure: false,
        workflow_name: None,
        started_at: None,
        completed_at: None,
    }
}

fn files(diff: &str) -> Vec<PrFile> {
    diff.split("\ndiff --git ")
        .filter_map(|part| {
            let part = part.strip_prefix("diff --git ").unwrap_or(part);
            let (old, new) = part.lines().next()?.strip_prefix("a/")?.split_once(" b/")?;
            let patch = part.find("\n@@").map(|i| &part[i + 1..]).unwrap_or_default();
            let status = if part.contains("\nnew file mode ") {
                "added"
            } else if part.contains("\ndeleted file mode ") {
                "removed"
            } else if old != new {
                "renamed"
            } else {
                "modified"
            };
            Some(PrFile {
                path: new.into(),
                old_path: (old != new).then(|| old.into()),
                status: status.into(),
                additions: patch.lines().filter(|l| l.starts_with('+')).count() as u32,
                deletions: patch.lines().filter(|l| l.starts_with('-')).count() as u32,
                patch: patch.into(),
                patch_truncated: patch.is_empty(),
                sha: None,
                generated: false,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_repository_and_state() {
        for url in ["https://user@bitbucket.org/team/api.git", "git@bitbucket.org:team/api.git", "ssh://git@bitbucket.org/team/api.git"] {
            let repo = Repo::parse(url).unwrap();
            let pr = repo
                .parse_pr(&json!({"id":42,"state":"DECLINED","source":{"branch":{"name":"feature"}},"participants":[{"approved":true}]}))
                .unwrap();
            assert_eq!(pr.url, "https://bitbucket.org/team/api/pull-requests/42");
            assert_eq!(pr.state, "CLOSED");
            assert_eq!(pr.head, "feature");
            assert_eq!(pr.review_decision.as_deref(), Some("APPROVED"));
        }
        for url in
            ["https://bitbucket.org.invalid/team/api", "https://bitbucket.org@evil.test/team/api", "git@bitbucket.org:team/api/extra"]
        {
            assert!(Repo::parse(url).is_none());
        }
    }

    #[test]
    fn unified_files_and_statuses() {
        let rows = files("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b b/c\nrename from b\nrename to c\n");
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].additions, rows[0].deletions), (1, 1));
        assert_eq!(rows[1].old_path.as_deref(), Some("b"));
        assert_eq!(check(&json!({"state":"FAILED"})).conclusion, "FAILURE");
    }
}
