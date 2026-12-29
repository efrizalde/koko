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
        let path = crate::forge::without_git_suffix(url.path().trim_matches('/'));
        (path.split('/').count() == 2
            && path
                .split('/')
                .all(|s| !s.is_empty() && s != "." && s != ".." && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))))
        .then(|| Self(path.to_owned()))
    }

    fn api(&self, suffix: &str) -> Url {
        Url::parse(&format!("https://api.bitbucket.org/2.0/repositories/{}{suffix}", self.0)).expect("validated repository")
    }

    fn endpoint(&self, suffix: &str) -> Url {
        self.api(&format!("/pullrequests{suffix}"))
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
            ensure!(buf.len() + chunk.len() <= 8 * 1024 * 1024, "Bitbucket response too large. Open it in the browser.");
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    /// The signed-in account's uuid, cached per credential (`forge::cached_viewer`).
    /// Without a credential, or when the lookup fails, it is unknown.
    async fn viewer(&self) -> Option<String> {
        let credential = std::env::var("BITBUCKET_API_TOKEN").or_else(|_| std::env::var("BITBUCKET_ACCESS_TOKEN")).ok()?;
        let key = crate::forge::viewer_key("bitbucket.org", &credential);
        let now = std::time::Instant::now();
        if let Some(id) = crate::forge::cached_viewer(&key, now) {
            return Some(id);
        }
        let url = Url::parse("https://api.bitbucket.org/2.0/user").ok()?;
        let id = text(&self.get(url).await.ok()?, "/uuid");
        if id.is_empty() {
            return None;
        }
        crate::forge::remember_viewer(key, id.clone(), now);
        Some(id)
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
        let (pr, statuses, stats, viewer) = tokio::join!(
            self.get(self.endpoint(&format!("/{n}"))),
            self.get(self.endpoint(&format!("/{n}/statuses?pagelen=100"))),
            self.get(self.endpoint(&format!("/{n}/diffstat?pagelen=100"))),
            self.viewer()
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
        let can_rename = can_rename(&v, viewer.as_deref());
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
                can_rename,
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
            PrActionKind::Rename => {
                // Bitbucket's title limit is 255 characters. The title rides
                // only in the request body, and a refusal never quotes it.
                let title = crate::forge::rename_title(p.title.as_deref(), 255, "pull request")?;
                self.request(Method::PUT, self.endpoint(&format!("/{}", p.number)), Some(json!({ "title": title })))
                    .await
                    .map_err(|error| anyhow::anyhow!(crate::forge::without_title(&error.to_string(), &title)))?;
                return Ok(());
            }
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
        started_at: row["created_on"].as_str().map(str::to_owned),
        completed_at: row["updated_on"].as_str().map(str::to_owned),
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

/// The Bitbucket repository a checkout points at, if any. No credentials are read here.
pub(crate) async fn repo(cwd: &Path) -> Option<Repo> {
    if let Ok(url) = crate::github::run(cwd, "git", &["remote", "get-url", "origin"]).await
        && let Some(repo) = Repo::parse(&url)
    {
        return Some(repo);
    }
    let names = crate::github::run(cwd, "git", &["remote"]).await.ok()?;
    let name = names.lines().next().filter(|s| !s.is_empty())?;
    Repo::parse(&crate::github::run(cwd, "git", &["remote", "get-url", "--", name]).await.ok()?)
}

const CREDENTIALS: &str = "Bitbucket pipelines need credentials on the daemon. Configure BITBUCKET_EMAIL and BITBUCKET_API_TOKEN or BITBUCKET_ACCESS_TOKEN, then try again.";

fn ensure_credentials() -> Result<()> {
    let api_token = std::env::var_os("BITBUCKET_API_TOKEN").is_some_and(|v| !v.is_empty());
    let access_token = std::env::var_os("BITBUCKET_ACCESS_TOKEN").is_some_and(|v| !v.is_empty());
    ensure!(api_token || access_token, "{CREDENTIALS}");
    if api_token {
        ensure!(std::env::var_os("BITBUCKET_EMAIL").is_some_and(|v| !v.is_empty()), "{CREDENTIALS}");
    }
    Ok(())
}

/// Pipeline and step states in the run vocabulary the other providers use.
fn pipeline_state(v: &Value) -> (&'static str, &'static str) {
    match (text(v, "/state/name").as_str(), text(v, "/state/result/name").as_str()) {
        ("COMPLETED", "SUCCESSFUL") => ("completed", "success"),
        ("COMPLETED", "FAILED" | "ERROR") => ("completed", "failure"),
        ("COMPLETED", "STOPPED") => ("completed", "cancelled"),
        ("COMPLETED", _) => ("completed", "skipped"),
        ("IN_PROGRESS", _) => ("in_progress", ""),
        _ => ("queued", ""),
    }
}

fn pipeline_commit(v: &Value) -> String {
    text(v, "/target/commit/hash")
}

impl Repo {
    fn parse_pipeline(&self, v: &Value) -> Option<WorkflowRun> {
        let number = v["build_number"].as_u64()?;
        let (status, conclusion) = pipeline_state(v);
        let selector = if text(v, "/target/selector/type") == "custom" { text(v, "/target/selector/pattern") } else { String::new() };
        let branch = [text(v, "/target/ref_name"), text(v, "/target/source"), text(v, "/target/branch")]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or_default();
        Some(WorkflowRun {
            id: number,
            provider: Some("bitbucket".into()),
            number,
            attempt: 1,
            workflow_name: "Bitbucket Pipelines".into(),
            workflow_id: 0,
            workflow_path: "bitbucket-pipelines.yml".into(),
            title: if selector.is_empty() { format!("Pipeline #{number}") } else { selector },
            head_branch: branch,
            head_sha: pipeline_commit(v),
            event: text(v, "/trigger/name").to_lowercase(),
            status: status.into(),
            conclusion: conclusion.into(),
            url: format!("https://bitbucket.org/{}/addon/pipelines/home#!/results/{number}", self.0),
            created_at: text(v, "/created_on"),
            started_at: v["created_on"].as_str().map(str::to_owned),
            duration_seconds: v["build_seconds_used"].as_u64().or_else(|| v["duration_in_seconds"].as_u64()),
            updated_at: [text(v, "/completed_on"), text(v, "/created_on")].into_iter().find(|s| !s.is_empty()).unwrap_or_default(),
            actor: text(v, "/creator/display_name"),
            pull_requests: vec![],
        })
    }

    /// A pipeline of this repository, verified against the commit a check reports on when one is named.
    async fn pipeline(&self, number: u64, head_sha: Option<&str>) -> Result<Value> {
        ensure!(number > 0, "Choose a pipeline number.");
        let v = self.get(self.api(&format!("/pipelines/{number}"))).await?;
        ensure!(v["build_number"].as_u64() == Some(number), "Bitbucket returned a different pipeline.");
        let full_name = text(&v, "/repository/full_name");
        ensure!(full_name.is_empty() || full_name.eq_ignore_ascii_case(&self.0), "That pipeline belongs to another repository.");
        if let Some(head_sha) = head_sha.filter(|s| !s.trim().is_empty()) {
            ensure!(pipeline_commit(&v).eq_ignore_ascii_case(head_sha.trim()), "That pipeline built a different commit than this check.");
        }
        Ok(v)
    }

    async fn steps(&self, number: u64) -> Result<Vec<Value>> {
        let mut steps = Vec::new();
        for page in 1..=10 {
            let data = self.get(self.api(&format!("/pipelines/{number}/steps/?pagelen=100&page={page}"))).await?;
            steps.extend(values(&data)?.iter().cloned());
            if data["next"].is_null() {
                break;
            }
        }
        Ok(steps)
    }

    fn parse_step(&self, number: u64, index: usize, v: &Value) -> WorkflowJob {
        let (status, conclusion) = pipeline_state(v);
        WorkflowJob {
            id: index as u64 + 1,
            name: {
                let name = text(v, "/name");
                if name.is_empty() { format!("Step {}", index + 1) } else { name }
            },
            status: status.into(),
            conclusion: conclusion.into(),
            started_at: v["created_on"].as_str().or_else(|| v["started_on"].as_str()).map(str::to_owned),
            completed_at: v["completed_on"].as_str().map(str::to_owned),
            url: format!("https://bitbucket.org/{}/addon/pipelines/home#!/results/{number}", self.0),
            labels: vec![],
            steps: vec![],
            stage: None,
            allow_failure: false,
            trigger: false,
            downstream_url: None,
            external_url: None,
        }
    }

    pub async fn actions_runs(&self, p: &ActionsRunsParams) -> Result<ActionsRunsResult> {
        ensure_credentials()?;
        let first = p.page.max(1);
        let mut runs = Vec::new();
        let mut total_count = 0;
        let mut has_more = false;
        for page in first..=first.saturating_add(p.pages.clamp(1, 5) - 1) {
            let mut url = self.api("/pipelines/");
            url.query_pairs_mut()
                .append_pair("pagelen", &p.per_page.clamp(1, 100).to_string())
                .append_pair("page", &page.to_string())
                .append_pair("sort", "-created_on");
            if let Some(branch) = p.branch.as_deref().filter(|s| !s.is_empty()) {
                url.query_pairs_mut().append_pair("target.ref_name", branch);
            }
            let data = self.get(url).await?;
            total_count = data["size"].as_u64().unwrap_or(total_count);
            has_more = !data["next"].is_null();
            runs.extend(values(&data)?.iter().filter_map(|v| self.parse_pipeline(v)));
            if !has_more {
                break;
            }
        }
        if let Some(branch) = p.branch.as_deref().filter(|s| !s.is_empty()) {
            runs.retain(|r| r.head_branch == branch);
        }
        if let Some(status) = p.status.as_deref().filter(|s| !s.is_empty()) {
            runs.retain(|r| r.status == status || r.conclusion == status);
        }
        if let Some(event) = p.event.as_deref().filter(|s| !s.is_empty()) {
            runs.retain(|r| r.event == event);
        }
        if p.workflow.as_deref().is_some_and(|w| !is_bitbucket_workflow(w)) {
            runs.clear();
        }
        Ok(ActionsRunsResult { runs, total_count, page: first, has_more, viewer: None, pulls: vec![] })
    }

    pub async fn actions_run(&self, p: &ActionsRunParams) -> Result<ActionsRunResult> {
        ensure_credentials()?;
        let number = if p.run_id == 0 { bail!("Choose a pipeline number.") } else { p.run_id };
        let (pipeline, steps) = tokio::try_join!(self.pipeline(number, p.head_sha.as_deref()), self.steps(number))?;
        let run = self.parse_pipeline(&pipeline).context("Bitbucket returned an invalid pipeline")?;
        let jobs = steps.iter().enumerate().map(|(i, v)| self.parse_step(number, i, v)).collect();
        Ok(ActionsRunResult { run, jobs, workflow_jobs: vec![], stage_order: vec![], attempts: vec![] })
    }

    pub async fn actions_log(&self, p: &ActionsLogParams) -> Result<ActionsLogResult> {
        ensure_credentials()?;
        let number = p.run_id.filter(|n| *n > 0).context("Choose the pipeline this step belongs to.")?;
        ensure!(p.job_id > 0, "Choose a pipeline step.");
        let (pipeline, steps) = tokio::try_join!(self.pipeline(number, None), self.steps(number))?;
        let step = steps.get((p.job_id - 1) as usize).context("That step is not in this pipeline.")?;
        let pipeline_uuid = text(&pipeline, "/uuid");
        let step_uuid = text(step, "/uuid");
        ensure!(!pipeline_uuid.is_empty() && !step_uuid.is_empty(), "Bitbucket returned no step log.");
        let encode = |uuid: &str| uuid.replace('{', "%7B").replace('}', "%7D");
        let bytes = self
            .request(Method::GET, self.api(&format!("/pipelines/{}/steps/{}/log", encode(&pipeline_uuid), encode(&step_uuid))), None)
            .await?;
        let raw = String::from_utf8_lossy(&bytes);
        let all: Vec<&str> = raw.lines().collect();
        let total_lines = all.len() as u32;
        let limit = p.limit.clamp(1, 2000);
        let offset = if p.excerpt { total_lines.saturating_sub(limit) } else { p.offset.min(total_lines) };
        let mut clipped = false;
        let lines = all
            .iter()
            .skip(offset as usize)
            .take(limit as usize)
            .map(|line| {
                if line.len() > 4096 {
                    clipped = true;
                    line.chars().take(4096).collect()
                } else {
                    (*line).to_owned()
                }
            })
            .collect::<Vec<_>>();
        let error_lines = all
            .iter()
            .enumerate()
            .filter(|(_, line)| line.contains("ERROR") || line.contains("error:"))
            .map(|(i, _)| i as u32)
            .take(50)
            .collect();
        let (status, _) = pipeline_state(step);
        Ok(ActionsLogResult { available: status == "completed" || !all.is_empty(), lines, offset, total_lines, error_lines, clipped })
    }

    pub async fn actions_action(&self, p: &ActionsActionParams) -> Result<ActionsActionResult> {
        ensure_credentials()?;
        let pipeline = self.pipeline(p.run_id, p.head_sha.as_deref()).await?;
        if matches!(p.action, ActionsActionKind::Cancel) {
            let uuid = text(&pipeline, "/uuid").replace('{', "%7B").replace('}', "%7D");
            ensure!(!uuid.is_empty(), "Bitbucket returned no pipeline to stop.");
            self.request(Method::POST, self.api(&format!("/pipelines/{uuid}/stopPipeline")), None).await?;
            return Ok(ActionsActionResult { run_id: Some(p.run_id) });
        }
        // Bitbucket has no re-run call: start a new pipeline on the same target.
        let target = rerun_target(&pipeline).context("Bitbucket did not say what this pipeline ran, so it cannot be run again here.")?;
        let variables: Vec<Value> = pipeline["variables"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v["secured"] != true && !text(v, "/key").is_empty())
            .map(|v| json!({"key": text(v, "/key"), "value": text(v, "/value")}))
            .collect();
        let mut body = json!({"target": target});
        if !variables.is_empty() {
            body["variables"] = json!(variables);
        }
        let bytes = self.request(Method::POST, self.api("/pipelines/"), Some(body)).await?;
        let created: Value = serde_json::from_slice(&bytes).context("Bitbucket returned an invalid pipeline")?;
        Ok(ActionsActionResult { run_id: created["build_number"].as_u64() })
    }

    pub async fn actions_workflows(&self) -> Result<ActionsWorkflowsResult> {
        ensure_credentials()?;
        let data = self.get(self.api("")).await?;
        Ok(ActionsWorkflowsResult {
            workflows: vec![Workflow {
                id: 0,
                name: "Bitbucket Pipelines".into(),
                path: "bitbucket-pipelines.yml".into(),
                state: "active".into(),
            }],
            default_branch: text(&data, "/mainbranch/name"),
        })
    }

    pub async fn actions_workflow(&self, p: &ActionsWorkflowParams) -> Result<ActionsWorkflowResult> {
        ensure_credentials()?;
        Ok(ActionsWorkflowResult { dispatchable: is_bitbucket_workflow(&p.workflow), inputs: vec![] })
    }

    pub async fn actions_dispatch(&self, p: &ActionsDispatchParams) -> Result<()> {
        ensure_credentials()?;
        ensure!(is_bitbucket_workflow(&p.workflow), "Bitbucket exposes one pipeline file: bitbucket-pipelines.yml.");
        ensure!(!p.git_ref.trim().is_empty(), "Choose a branch.");
        let variables: Vec<Value> = p.inputs.iter().map(|(key, value)| json!({"key": key, "value": value})).collect();
        let mut body = json!({"target": {"type": "pipeline_ref_target", "ref_type": "branch", "ref_name": p.git_ref.trim()}});
        if !variables.is_empty() {
            body["variables"] = json!(variables);
        }
        self.request(Method::POST, self.api("/pipelines/"), Some(body)).await?;
        Ok(())
    }
}

fn is_bitbucket_workflow(workflow: &str) -> bool {
    matches!(workflow, "0" | "bitbucket-pipelines.yml") || workflow.eq_ignore_ascii_case("bitbucket pipelines")
}

/// The target a re-run posts back: only the fields that name what ran, never the whole response.
fn rerun_target(pipeline: &Value) -> Option<Value> {
    let target = pipeline.get("target")?;
    let mut out = serde_json::Map::new();
    for key in ["type", "ref_type", "ref_name", "source", "destination"] {
        if let Some(value) = target.get(key).filter(|v| v.is_string()) {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(hash) = target.pointer("/commit/hash").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        out.insert("commit".into(), json!({"type": "commit", "hash": hash}));
    }
    if let Some(selector) = target.get("selector") {
        let mut kept = serde_json::Map::new();
        for key in ["type", "pattern"] {
            if let Some(value) = selector.get(key).filter(|v| v.is_string()) {
                kept.insert(key.into(), value.clone());
            }
        }
        if !kept.is_empty() {
            out.insert("selector".into(), Value::Object(kept));
        }
    }
    if let Some(id) = target.pointer("/pullrequest/id").and_then(Value::as_u64) {
        out.insert("pullrequest".into(), json!({"id": id}));
    }
    (!out.is_empty()).then(|| Value::Object(out))
}

/// Who gets the rename pencil: the pull request's author, whom Bitbucket lets
/// edit their own pull request. Write access would also allow it, but the only
/// permission listing Bitbucket offers needs repository admin, so other writers
/// rename in the browser rather than be offered a save that may always fail.
fn can_rename(pr: &Value, viewer: Option<&str>) -> bool {
    let author = text(pr, "/author/uuid");
    !author.is_empty() && viewer == Some(author.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_author_gets_the_rename_pencil() {
        let pr = json!({ "author": { "uuid": "{a1}", "display_name": "Ada" } });
        assert!(can_rename(&pr, Some("{a1}")));
        assert!(!can_rename(&pr, Some("{b2}")));
        assert!(!can_rename(&pr, None), "unknown viewer: no pencil");
        assert!(!can_rename(&json!({}), Some("")), "no author recorded never matches an empty id");
    }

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
        // A repository named with the suffix itself keeps it: only the clone suffix comes off.
        assert_eq!(Repo::parse("https://bitbucket.org/team/api.git.git").unwrap().0, "team/api.git");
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

    #[test]
    fn pipeline_runs_steps_and_rerun_target() {
        let repo = Repo::parse("https://bitbucket.org/team/api").unwrap();
        let pipeline = json!({
            "build_number": 42, "uuid": "{p}", "created_on": "2026-12-19T00:00:00Z",
            "state": {"name": "COMPLETED", "result": {"name": "FAILED"}},
            "repository": {"full_name": "team/api"},
            "target": {"type": "pipeline_pullrequest_target", "ref_name": "feature", "commit": {"hash": "abc", "links": {}},
                "selector": {"type": "pull-requests", "pattern": "**"}, "pullrequest": {"id": 7}, "extra": "drop"},
            "trigger": {"name": "PUSH"}, "creator": {"display_name": "Ana"}, "build_seconds_used": 61
        });
        let run = repo.parse_pipeline(&pipeline).unwrap();
        assert_eq!(
            (run.id, run.provider.as_deref(), run.conclusion.as_str(), run.head_sha.as_str()),
            (42, Some("bitbucket"), "failure", "abc")
        );
        assert!(run.url.ends_with("/results/42"));
        let step = repo.parse_step(42, 1, &json!({"name": "Test", "state": {"name": "COMPLETED", "result": {"name": "FAILED"}}}));
        assert_eq!((step.id, step.conclusion.as_str()), (2, "failure"));
        let target = rerun_target(&pipeline).unwrap();
        assert_eq!(target["commit"]["hash"], "abc");
        assert_eq!(target["pullrequest"]["id"], 7);
        assert!(target.get("extra").is_none() && target["commit"].get("links").is_none());
        assert!(is_bitbucket_workflow("bitbucket-pipelines.yml") && !is_bitbucket_workflow("ci.yml"));
    }
}
