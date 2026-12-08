//! GitLab merge requests, issues, and CI/CD reads through GitLab's REST v4 API.
//!
//! The Git remote is the source of truth for the host and nested project path. Authentication is
//! delegated to the glab credential helper; the token never appears in arguments or diagnostics.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use koko_protocol::methods::*;
use reqwest::{Client, Method, StatusCode, Url, header::HeaderMap};
use serde_json::Value;
use url::form_urlencoded::byte_serialize;

const PAGE_SIZE: u32 = 30;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 64 * 1024;
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Remote {
    pub host: String,
    pub project_path: String,
    pub web_base: Url,
    pub api_base: Url,
}

impl Remote {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim().trim_end_matches('/');
        if raw.is_empty() || raw.contains('\n') || raw.contains('\r') || raw.split('/').any(|part| part == "..") {
            return None;
        }
        let (host, project_path): (String, String) = if let Some(rest) = raw.strip_prefix("git@") {
            let (host, path) = rest.split_once(':')?;
            (host.to_owned(), path.trim_start_matches('/').trim_end_matches(".git").to_owned())
        } else if let Some(rest) = raw.strip_prefix("ssh://") {
            let url = Url::parse(&format!("ssh://{rest}")).ok()?;
            if url.username() != "git" || url.password().is_some() {
                return None;
            }
            (url.host_str()?.to_owned(), url.path().trim_start_matches('/').trim_end_matches(".git").to_owned())
        } else {
            let url = Url::parse(raw).ok()?;
            if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            (url.host_str()?.to_owned(), url.path().trim_start_matches('/').trim_end_matches(".git").to_owned())
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let project_path = project_path.trim_matches('/');
        if host.is_empty() || project_path.is_empty() || !project_path.split('/').all(valid_segment) {
            return None;
        }
        let web_base = Url::parse(&format!("https://{host}/")).ok()?;
        let api_base = Url::parse(&format!("https://{host}/api/v4/")).ok()?;
        Some(Self { host, project_path: project_path.to_owned(), web_base, api_base })
    }

    fn project_id(&self) -> String {
        byte_serialize(self.project_path.as_bytes()).collect()
    }

    fn project_url(&self) -> Url {
        self.api_base.join(&format!("projects/{}/", self.project_id())).expect("validated GitLab project URL")
    }

    fn merge_request_url(&self, iid: u64) -> String {
        format!("{}{}/-/merge_requests/{iid}", self.web_base, self.project_path)
    }
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty() && segment != "." && segment != ".." && !segment.bytes().any(|b| b.is_ascii_control())
}

fn is_gitlab_host(host: &str, configured: &str) -> bool {
    host == "gitlab.com" || configured.lines().any(|entry| entry.trim().eq_ignore_ascii_case(host))
}

async fn remote(cwd: &Path) -> Result<Option<Remote>> {
    let raw = crate::github::run(cwd, "git", &["remote", "get-url", "origin"]).await.ok();
    let Some(remote) = raw.and_then(|raw| Remote::parse(&raw)) else {
        return Ok(None);
    };
    let configured = if remote.host == "gitlab.com" {
        String::new()
    } else {
        crate::github::run(cwd, "git", &["config", "--global", "--get-all", "koko.gitLabHost"]).await.unwrap_or_default()
    };
    Ok(is_gitlab_host(&remote.host, &configured).then_some(remote))
}

pub(crate) async fn is_remote(cwd: &Path) -> bool {
    remote(cwd).await.is_ok_and(|remote| remote.is_some())
}

struct Page {
    rows: Vec<Value>,
    has_more: bool,
    total: Option<u32>,
}

struct ClientState {
    remote: Remote,
    token: String,
    client: Client,
}

impl ClientState {
    async fn open(cwd: &Path) -> Result<Option<Self>> {
        let Some(remote) = remote(cwd).await? else { return Ok(None) };
        let input = format!("protocol=https\nhost={}\n\n", remote.host);
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            crate::github::run_stdin(cwd, "glab", &["auth", "git-credential", "get"], &input),
        )
        .await;
        let token =
            result.ok().and_then(Result::ok).and_then(|output| credential_password(&output).map(str::to_owned)).with_context(|| {
                format!(
                    "GitLab authentication is unavailable for {}. Install glab and run glab auth login --hostname {}.",
                    remote.host, remote.host
                )
            })?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .context("build GitLab HTTP client")?;
        Ok(Some(Self { remote, token, client }))
    }

    async fn json(&self, method: Method, url: Url, body: Option<Value>) -> Result<Value> {
        self.json_with_headers(method, url, body).await.map(|(value, _)| value)
    }

    async fn json_with_headers(&self, method: Method, url: Url, body: Option<Value>) -> Result<(Value, HeaderMap)> {
        let mut request = self.client.request(method, url).bearer_auth(&self.token).header("Accept", "application/json");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.context("request GitLab API")?;
        let status = response.status();
        if !status.is_success() {
            return Err(api_error(status));
        }
        let headers = response.headers().clone();
        let bytes = read_bounded(response, MAX_RESPONSE_BYTES).await?;
        let value = serde_json::from_slice(&bytes).context("parse GitLab API response")?;
        Ok((value, headers))
    }

    async fn page(&self, mut url: Url, page: u32, size: u32) -> Result<Page> {
        url.query_pairs_mut().append_pair("page", &page.to_string()).append_pair("per_page", &size.to_string());
        let (value, headers) = self.json_with_headers(Method::GET, url, None).await?;
        let Value::Array(rows) = value else {
            bail!("GitLab returned an invalid page.");
        };
        let total = headers.get("x-total").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
        let has_more = if let Some(next) = headers.get("x-next-page") {
            !next.is_empty()
        } else if let Some(link) = headers.get("link") {
            link.to_str().is_ok_and(|links| links.contains("rel=\"next\""))
        } else {
            rows.len() == size as usize
        };
        Ok(Page { rows, has_more, total })
    }

    async fn trace(&self, url: Url) -> Result<Option<String>> {
        let response =
            self.client.get(url).bearer_auth(&self.token).header("Accept", "text/plain").send().await.context("request GitLab trace")?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(api_error(status));
        }
        let bytes = read_bounded(response, MAX_LOG_BYTES).await?;
        Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
    }

    fn project_endpoint(&self, suffix: &str) -> Url {
        self.remote.project_url().join(suffix).expect("validated GitLab API endpoint")
    }
}

fn credential_password(output: &str) -> Option<&str> {
    output.lines().find_map(|line| line.strip_prefix("password=").filter(|value| !value.is_empty()))
}

async fn read_bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.context("read GitLab response")? {
        ensure!(chunk.len() <= limit - bytes.len(), "GitLab returned an oversized response.");
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn gitlab_state(state: &str) -> &str {
    if state == "open" { "opened" } else { state }
}

fn draft_title_body(title: &str) -> Option<&str> {
    ["draft:", "[draft]", "(draft)", "wip:", "[wip]", "(wip)"].iter().find_map(|prefix| {
        let start = title.get(..prefix.len())?;
        start.eq_ignore_ascii_case(prefix).then(|| title[prefix.len()..].trim_start())
    })
}

fn api_error(status: StatusCode) -> anyhow::Error {
    match status {
        StatusCode::UNAUTHORIZED => anyhow::anyhow!("GitLab authentication was rejected."),
        StatusCode::FORBIDDEN => anyhow::anyhow!("GitLab refused this operation for the configured account."),
        StatusCode::NOT_FOUND => anyhow::anyhow!("GitLab could not find this project or resource."),
        StatusCode::TOO_MANY_REQUESTS => anyhow::anyhow!("GitLab rate-limited this request; try again later."),
        _ => anyhow::anyhow!("GitLab returned HTTP {}.", status.as_u16()),
    }
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn bounded(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn time(value: &Value, key: &str) -> Option<DateTime<Utc>> {
    value.get(key).and_then(Value::as_str).and_then(|raw| raw.parse().ok())
}

fn author(value: &Value) -> (String, Option<String>) {
    let user = value.get("author").or_else(|| value.get("user")).unwrap_or(&Value::Null);
    (text(user, "username"), user.get("avatar_url").and_then(Value::as_str).map(str::to_owned))
}

fn labels(value: &Value) -> Vec<PrLabel> {
    value
        .get("labels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(50)
        .filter_map(|label| label.as_str().map(|name| PrLabel { name: name.to_owned(), color: String::new() }))
        .collect()
}

fn check_state(status: &str) -> Option<(&'static str, &'static str)> {
    Some(match status {
        "created" | "pending" | "preparing" | "waiting_for_resource" | "scheduled" => ("QUEUED", ""),
        "running" => ("IN_PROGRESS", ""),
        "success" => ("COMPLETED", "SUCCESS"),
        "failed" => ("COMPLETED", "FAILURE"),
        "canceled" => ("COMPLETED", "CANCELLED"),
        "skipped" => ("COMPLETED", "SKIPPED"),
        "manual" => ("COMPLETED", "MANUAL"),
        _ => return None,
    })
}

fn pipeline_summary(pipeline: Option<&Value>) -> Option<PrChecksSummary> {
    let (status, conclusion) = check_state(pipeline?.get("status")?.as_str()?)?;
    let mut summary = PrChecksSummary { total: 1, ..Default::default() };
    match conclusion {
        "SUCCESS" => summary.passed = 1,
        "FAILURE" | "CANCELLED" => summary.failed = 1,
        _ if status == "COMPLETED" => summary.skipped = 1,
        _ => summary.pending = 1,
    }
    Some(summary)
}

fn merge_state(value: &Value) -> Option<String> {
    Some(
        match value.get("detailed_merge_status")?.as_str()? {
            "mergeable" => "CLEAN",
            "conflict" => "DIRTY",
            "need_rebase" => "BEHIND",
            "draft_status" => "DRAFT",
            "checking" | "unchecked" | "preparing" | "approvals_syncing" => return None,
            _ => "BLOCKED",
        }
        .into(),
    )
}

fn parse_mr(remote: &Remote, value: &Value) -> Option<PullRequest> {
    let number = value.get("iid")?.as_u64()?;
    let url = value.get("web_url").and_then(Value::as_str).unwrap_or("");
    let (author, author_avatar_url) = author(value);
    let state = match text(value, "state").as_str() {
        "opened" => "OPEN",
        "merged" => "MERGED",
        "closed" => "CLOSED",
        other => other,
    }
    .to_owned();
    let draft = value
        .get("draft")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| value.get("work_in_progress").and_then(Value::as_bool).unwrap_or(false));
    Some(PullRequest {
        number,
        title: text(value, "title"),
        url: if url.is_empty() { remote.merge_request_url(number) } else { url.to_owned() },
        state,
        head: text(value, "source_branch"),
        base: text(value, "target_branch"),
        is_draft: draft,
        author,
        updated_at: time(value, "updated_at").unwrap_or_else(Utc::now),
        author_avatar_url,
        author_is_bot: false,
        created_at: time(value, "created_at"),
        additions: None,
        deletions: None,
        review_decision: None,
        mergeable: value.get("merge_status").and_then(Value::as_str).map(|s| s.to_ascii_uppercase()),
        merge_state_status: merge_state(value),
        auto_merge: None,
        labels: labels(value),
        checks_summary: pipeline_summary(value.get("head_pipeline")),
        repo: None,
    })
}

pub(crate) async fn pr_list(cwd: &Path, state: &str, limit: u32) -> Result<Vec<PullRequest>> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    ensure!(["open", "closed", "merged", "all"].contains(&state), "Choose open, closed, merged or all merge requests.");
    let mut url = client.project_endpoint("merge_requests");
    url.query_pairs_mut()
        .append_pair("state", gitlab_state(state))
        .append_pair("per_page", &limit.clamp(1, 100).to_string())
        .append_pair("order_by", "updated_at")
        .append_pair("sort", "desc");
    let value = client.json(Method::GET, url, None).await?;
    Ok(value.as_array().into_iter().flatten().filter_map(|mr| parse_mr(&client.remote, mr)).collect())
}

fn pipeline_check(value: &Value) -> Option<PrCheck> {
    let pipeline = value.get("head_pipeline")?;
    let (status, conclusion) = check_state(pipeline.get("status")?.as_str()?)?;
    let merge_status = value.get("detailed_merge_status").and_then(Value::as_str);
    Some(PrCheck {
        name: "GitLab CI".into(),
        status: status.into(),
        conclusion: conclusion.into(),
        url: text(pipeline, "web_url"),
        is_required: Some(matches!(merge_status, Some("ci_still_running" | "ci_must_pass"))),
        workflow_name: Some("GitLab CI".into()),
        started_at: None,
        completed_at: None,
    })
}

fn people(value: &Value) -> Vec<PrPerson> {
    value
        .get("assignees")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(20)
        .filter_map(|user| {
            let login = user.get("username").and_then(Value::as_str).filter(|s| !s.is_empty())?;
            Some(PrPerson {
                login: login.to_owned(),
                avatar_url: user.get("avatar_url").and_then(Value::as_str).map(str::to_owned),
                is_bot: false,
            })
        })
        .collect()
}

pub(crate) async fn pr_detail(cwd: &Path, number: u64) -> Result<PrDetailResult> {
    ensure!(number > 0, "Choose a merge request number greater than zero.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let value = client.json(Method::GET, client.project_endpoint(&format!("merge_requests/{number}")), None).await?;
    let pull_request = parse_mr(&client.remote, &value).context("GitLab returned an invalid merge request")?;
    let head_sha = text(&value, "sha");
    let comment_count = value.get("user_notes_count").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
    let timeline_counts = client
        .page(client.project_endpoint(&format!("merge_requests/{number}/commits")), 1, 1)
        .await
        .ok()
        .and_then(|page| page.total.or_else(|| (!page.has_more).then_some(page.rows.len() as u32)))
        .map(|commits| PrTimelineCounts { comments: comment_count.unwrap_or_default(), reviews: 0, commits });
    Ok(PrDetailResult {
        pull_request,
        body: bounded(&text(&value, "description"), MAX_TEXT_BYTES),
        head_sha,
        reviewers: value
            .get("reviewers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|user| user.get("username").and_then(Value::as_str).map(str::to_owned))
            .take(100)
            .collect(),
        checks: pipeline_check(&value).into_iter().collect(),
        changed_files: value.get("changes_count").and_then(Value::as_str).and_then(|s| s.parse().ok()).unwrap_or(0),
        merge_state_status: merge_state(&value),
        reviews: Vec::new(),
        comment_count,
        merged_at: time(&value, "merged_at"),
        merged_by: value.pointer("/merge_user/username").and_then(Value::as_str).map(str::to_owned),
        closed_at: time(&value, "closed_at"),
        assignees: people(&value),
        viewer: Some(PrViewer {
            can_merge: value.pointer("/user/can_merge").and_then(Value::as_bool).unwrap_or(false),
            can_merge_as_admin: false,
            can_update_branch: false,
            can_enable_auto_merge: false,
            can_disable_auto_merge: false,
            can_mark_ready: true,
            merge_methods: vec!["squash".into(), "merge".into()],
        }),
        behind_by: None,
        checks_truncated: false,
        timeline_counts,
    })
}

fn parse_file(value: &Value) -> Option<PrFile> {
    let path = value.get("new_path")?.as_str()?.to_owned();
    let old_path = value.get("old_path").and_then(Value::as_str).filter(|old| *old != path).map(str::to_owned);
    let diff = value.get("diff").and_then(Value::as_str).unwrap_or_default();
    let mut in_hunk = false;
    let (mut additions, mut deletions) = (0, 0);
    for line in diff.lines() {
        if line.starts_with("@@") {
            in_hunk = true;
        } else if in_hunk {
            additions += u32::from(line.starts_with('+'));
            deletions += u32::from(line.starts_with('-'));
        }
    }
    let omitted = ["collapsed", "too_large"].iter().any(|flag| value.get(flag).and_then(Value::as_bool) == Some(true));
    let patch_truncated = omitted || diff.len() > MAX_TEXT_BYTES;
    let patch = if diff.len() > MAX_TEXT_BYTES {
        // Cut between complete lines so the renderer never shows a partial changed line.
        diff.as_bytes()[..MAX_TEXT_BYTES].iter().rposition(|byte| *byte == b'\n').map_or("", |end| &diff[..end]).to_owned()
    } else {
        diff.to_owned()
    };
    let status = if value.get("new_file").and_then(Value::as_bool).unwrap_or(false) {
        "added"
    } else if value.get("deleted_file").and_then(Value::as_bool).unwrap_or(false) {
        "deleted"
    } else if value.get("renamed_file").and_then(Value::as_bool).unwrap_or(false) {
        "renamed"
    } else {
        "modified"
    };
    Some(PrFile { path, old_path, status: status.into(), additions, deletions, patch, patch_truncated, sha: None })
}

fn parse_note(value: &Value, url: &str) -> Option<PrReviewEntry> {
    let author = value.pointer("/author/username").and_then(Value::as_str).unwrap_or_default().to_owned();
    let body = bounded(&text(value, "body"), MAX_TEXT_BYTES);
    let id = value.get("id")?.as_u64()?;
    Some(PrReviewEntry {
        id,
        author,
        body,
        state: "COMMENTED".into(),
        path: None,
        line: None,
        side: None,
        url: if url.is_empty() { text(value, "web_url") } else { url.into() },
        updated_at: text(value, "updated_at"),
        avatar_url: value.pointer("/author/avatar_url").and_then(Value::as_str).map(str::to_owned),
        author_is_bot: false,
    })
}

fn timeline_event(remote: &Remote, number: u64, value: &Value, is_commit: bool) -> Option<PrTimelineEvent> {
    let created_at = time(value, "created_at")?.to_rfc3339();
    let (author, avatar_url) = author(value);
    let mut event = PrTimelineEvent {
        id: String::new(),
        kind: PrTimelineKind::Comment,
        created_at,
        author,
        avatar_url,
        author_is_bot: false,
        body: String::new(),
        state: None,
        url: None,
        sha: None,
        before_sha: None,
        target: None,
        inline_comments: Vec::new(),
        inline_count: None,
    };
    if is_commit {
        let sha = value.get("id")?.as_str()?;
        event.id = format!("commit:{sha}");
        event.kind = PrTimelineKind::Commit;
        event.author = text(value, "author_name");
        event.body = bounded(&text(value, "title"), MAX_TEXT_BYTES);
        event.url = value.get("web_url").and_then(Value::as_str).map(str::to_owned);
        event.sha = Some(sha.into());
    } else {
        let id = value.get("id")?.as_u64()?;
        event.id = id.to_string();
        event.url = Some(format!("{}#note_{id}", remote.merge_request_url(number)));
        let body = text(value, "body");
        if value.get("system").and_then(Value::as_bool) == Some(true) {
            event.kind = match body.as_str() {
                "merged" => PrTimelineKind::Merged,
                "closed" => PrTimelineKind::Closed,
                "reopened" => PrTimelineKind::Reopened,
                _ => {
                    event.target = Some(body.strip_prefix("requested review from ")?.to_owned());
                    PrTimelineKind::ReviewRequested
                }
            };
        } else {
            event.body = bounded(&body, MAX_TEXT_BYTES);
        }
    }
    Some(event)
}

pub(crate) async fn pr_page(cwd: &Path, p: &PrPageParams) -> Result<PrPageResult> {
    let page_number = match (p.kind, p.cursor.as_deref()) {
        (PrPageKind::Timeline, Some(cursor)) => cursor.parse().context("Invalid GitLab timeline cursor")?,
        _ => p.page,
    };
    ensure!(p.number > 0 && (1..=1000).contains(&page_number), "Choose a valid merge request page.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let endpoint = format!("merge_requests/{}", p.number);
    let url = |suffix: &str| client.project_endpoint(&format!("{endpoint}/{suffix}"));
    let mut result = PrPageResult {
        checks: Vec::new(),
        files: Vec::new(),
        entries: Vec::new(),
        page: page_number,
        has_more: false,
        timeline: Vec::new(),
        next_cursor: None,
    };
    match p.kind {
        PrPageKind::Files => {
            let page = client.page(url("diffs"), page_number, PAGE_SIZE).await?;
            result.has_more = page.has_more;
            result.files = page.rows.iter().filter_map(parse_file).collect();
        }
        PrPageKind::Checks => {
            let detail = client.json(Method::GET, client.project_endpoint(&endpoint), None).await?;
            if let Some(id) = detail.pointer("/head_pipeline/id").and_then(Value::as_u64) {
                let page = client.page(client.project_endpoint(&format!("pipelines/{id}/jobs")), page_number, PAGE_SIZE).await?;
                result.has_more = page.has_more;
                result.checks = page
                    .rows
                    .iter()
                    .filter_map(|job| {
                        let (status, conclusion) = check_state(job.get("status")?.as_str()?)?;
                        Some(PrCheck {
                            name: text(job, "name"),
                            status: status.into(),
                            conclusion: conclusion.into(),
                            url: text(job, "web_url"),
                            is_required: None,
                            workflow_name: Some("GitLab CI".into()),
                            started_at: job.get("started_at").and_then(Value::as_str).map(str::to_owned),
                            completed_at: job.get("finished_at").and_then(Value::as_str).map(str::to_owned),
                        })
                    })
                    .collect();
            }
        }
        PrPageKind::Timeline => {
            let mut notes_url = url("notes");
            notes_url.query_pairs_mut().append_pair("sort", "desc").append_pair("order_by", "created_at");
            let (notes, commits) =
                tokio::try_join!(client.page(notes_url, page_number, PAGE_SIZE), client.page(url("commits"), page_number, PAGE_SIZE),)?;
            result.timeline = notes
                .rows
                .iter()
                .filter_map(|note| timeline_event(&client.remote, p.number, note, false))
                .chain(commits.rows.iter().filter_map(|commit| timeline_event(&client.remote, p.number, commit, true)))
                .collect();
            result.timeline.sort_by(|a, b| a.created_at.cmp(&b.created_at));
            result.has_more = notes.has_more || commits.has_more;
            result.next_cursor = result.has_more.then(|| (page_number + 1).to_string());
        }
        PrPageKind::Comments | PrPageKind::Reviews | PrPageKind::ReviewComments => {
            let mut notes_url = url("notes");
            notes_url.query_pairs_mut().append_pair("sort", "asc");
            let page = client.page(notes_url, page_number, PAGE_SIZE).await?;
            result.entries = page
                .rows
                .iter()
                .filter(|note| note.get("system").and_then(Value::as_bool) != Some(true))
                .filter_map(|note| parse_note(note, ""))
                .collect();
            result.has_more = page.has_more;
        }
    }
    Ok(result)
}

fn parse_issue(_remote: &Remote, value: &Value) -> Option<Issue> {
    let number = value.get("iid")?.as_u64()?;
    let (author, author_avatar_url) = author(value);
    Some(Issue {
        number,
        title: text(value, "title"),
        url: value.get("web_url").and_then(Value::as_str).unwrap_or("").to_owned(),
        state: match value.get("state").and_then(Value::as_str) {
            Some("opened") => "OPEN".into(),
            Some(state) => state.to_ascii_uppercase(),
            None => String::new(),
        },
        state_reason: None,
        author,
        author_avatar_url,
        author_is_bot: false,
        created_at: time(value, "created_at").unwrap_or_else(Utc::now),
        updated_at: time(value, "updated_at").unwrap_or_else(Utc::now),
        labels: labels(value),
        assignees: people(value),
        milestone: value.pointer("/milestone/title").and_then(Value::as_str).map(str::to_owned),
        linked_pull_requests: Vec::new(),
        repo: None,
    })
}

pub(crate) async fn issue_list(cwd: &Path, p: &IssueListParams) -> Result<IssueListResult> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    ensure!(["open", "closed", "all"].contains(&p.state.as_str()), "Choose open, closed or all issues.");
    let mut url = client.project_endpoint("issues");
    url.query_pairs_mut()
        .append_pair("state", gitlab_state(&p.state))
        .append_pair("per_page", &p.limit.clamp(1, 100).to_string())
        .append_pair("page", &(p.offset / p.limit.max(1) + 1).to_string())
        .append_pair("order_by", "updated_at")
        .append_pair("sort", "desc");
    if let Some(search) = p.search.as_deref().filter(|s| !s.trim().is_empty()) {
        url.query_pairs_mut().append_pair("search", search);
    }
    let value = client.json(Method::GET, url, None).await?;
    let mut issues = value.as_array().into_iter().flatten().filter_map(|issue| parse_issue(&client.remote, issue)).collect::<Vec<_>>();
    issues.retain(|issue| p.labels.iter().all(|label| issue.labels.iter().any(|known| known.name == *label)));
    Ok(IssueListResult { issues, has_more: false, labels: Vec::new(), repos: Vec::new() })
}

pub(crate) async fn issue_detail(cwd: &Path, number: u64) -> Result<IssueDetailResult> {
    ensure!(number > 0, "Choose an issue number greater than zero.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let value = client.json(Method::GET, client.project_endpoint(&format!("issues/{number}")), None).await?;
    let issue = parse_issue(&client.remote, &value).context("GitLab returned an invalid issue")?;
    let mut notes_url = client.project_endpoint(&format!("issues/{number}/notes"));
    notes_url.query_pairs_mut().append_pair("per_page", "100").append_pair("sort", "asc");
    let notes = client.json(Method::GET, notes_url, None).await?;
    let comments = notes
        .as_array()
        .into_iter()
        .flatten()
        .filter(|note| note.get("system").and_then(Value::as_bool) != Some(true))
        .filter_map(|note| {
            Some(IssueComment {
                id: note.get("id")?.as_u64()?.to_string(),
                author_avatar_url: note.pointer("/author/avatar_url").and_then(Value::as_str).map(str::to_owned),
                author: note.pointer("/author/username").and_then(Value::as_str).unwrap_or_default().to_owned(),
                author_is_bot: false,
                body: bounded(&text(note, "body"), MAX_TEXT_BYTES),
                created_at: time(note, "created_at")?,
                url: text(note, "web_url"),
            })
        })
        .take(100)
        .collect::<Vec<_>>();
    Ok(IssueDetailResult {
        issue,
        body: bounded(&text(&value, "description"), MAX_TEXT_BYTES),
        comment_count: comments.len() as u32,
        comments,
        pull_requests: Vec::new(),
    })
}

pub(crate) async fn pr_create(cwd: &Path, title: &str, body: &str, base: &str, draft: bool) -> Result<PullRequest> {
    ensure!(!title.trim().is_empty(), "Write a merge request title first.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let source = crate::github::run(cwd, "git", &["symbolic-ref", "--short", "HEAD"]).await?;
    let title = if draft && draft_title_body(title).is_none() { format!("Draft: {title}") } else { title.to_owned() };
    let value = client
        .json(
            Method::POST,
            client.project_endpoint("merge_requests"),
            Some(serde_json::json!({
                "source_branch": source,
                "target_branch": base,
                "title": title,
                "description": body,
            })),
        )
        .await?;
    parse_mr(&client.remote, &value).context("GitLab created the merge request, but its response was invalid")
}

pub(crate) async fn pr_action(cwd: &Path, p: &PrActionParams) -> Result<()> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    match p.action {
        PrActionKind::Comment => {
            ensure!(!p.body.trim().is_empty(), "Write the comment first.");
            client
                .json(
                    Method::POST,
                    client.project_endpoint(&format!("merge_requests/{}/notes", p.number)),
                    Some(serde_json::json!({ "body": p.body })),
                )
                .await?;
        }
        PrActionKind::Merge => {
            ensure!(!p.head_sha.trim().is_empty(), "Refresh this merge request before merging.");
            ensure!(!p.admin, "GitLab merges use the project's configured merge rules.");
            let method = p.merge_method.as_deref().unwrap_or("squash");
            ensure!(matches!(method, "squash" | "merge"), "GitLab merge requests support squash or merge here.");
            client
                .json(
                    Method::PUT,
                    client.project_endpoint(&format!("merge_requests/{}/merge", p.number)),
                    Some(serde_json::json!({ "squash": method == "squash", "sha": p.head_sha, "auto_merge": false })),
                )
                .await?;
        }
        PrActionKind::Close => {
            client
                .json(
                    Method::PUT,
                    client.project_endpoint(&format!("merge_requests/{}", p.number)),
                    Some(serde_json::json!({ "state_event": "close" })),
                )
                .await?;
        }
        PrActionKind::MarkReady => {
            let endpoint = client.project_endpoint(&format!("merge_requests/{}", p.number));
            let value = client.json(Method::GET, endpoint.clone(), None).await?;
            let title = value.get("title").and_then(Value::as_str).context("GitLab returned no merge request title")?;
            if let Some(title) = draft_title_body(title) {
                client.json(Method::PUT, endpoint, Some(serde_json::json!({ "title": title }))).await?;
            }
        }
        _ => bail!("GitLab does not expose this merge-request action through Koko yet."),
    }
    Ok(())
}

pub(crate) async fn issue_comment(cwd: &Path, number: u64, body: &str) -> Result<IssueComment> {
    ensure!(number > 0, "Choose an issue number greater than zero.");
    ensure!(!body.trim().is_empty(), "Write the comment first.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let value = client
        .json(Method::POST, client.project_endpoint(&format!("issues/{number}/notes")), Some(serde_json::json!({ "body": body })))
        .await?;
    Ok(IssueComment {
        id: value.get("id").and_then(Value::as_u64).unwrap_or_default().to_string(),
        author: value.pointer("/author/username").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author_avatar_url: value.pointer("/author/avatar_url").and_then(Value::as_str).map(str::to_owned),
        author_is_bot: false,
        body: bounded(&text(&value, "body"), MAX_TEXT_BYTES),
        created_at: time(&value, "created_at").context("GitLab returned no comment timestamp")?,
        url: text(&value, "web_url"),
    })
}

pub(crate) async fn actions_runs(cwd: &Path, p: &ActionsRunsParams) -> Result<ActionsRunsResult> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let mut url = client.project_endpoint("pipelines");
    if let Some(branch) = p.branch.as_deref().filter(|s| !s.is_empty()) {
        url.query_pairs_mut().append_pair("ref", branch);
    }
    if let Some(status) = p.status.as_deref().filter(|s| !s.is_empty()) {
        let status = match status {
            "in_progress" => "running",
            "queued" => "pending",
            "failure" => "failed",
            "cancelled" => "canceled",
            other => other,
        };
        url.query_pairs_mut().append_pair("status", status);
    }
    let first = p.page.max(1);
    let mut result = ActionsRunsResult { runs: Vec::new(), total_count: 0, page: first, has_more: false, viewer: None, pulls: Vec::new() };
    for page in first..=first.saturating_add(p.pages.clamp(1, 5) - 1) {
        let next = client.page(url.clone(), page, p.per_page.clamp(1, 100)).await?;
        result.runs.extend(next.rows.iter().filter_map(parse_pipeline));
        result.total_count = next.total.map(u64::from).unwrap_or(result.total_count);
        result.has_more = next.has_more;
        if !next.has_more {
            break;
        }
    }
    Ok(result)
}

fn actions_status(status: &str) -> (&str, &str) {
    match status {
        "success" => ("completed", "success"),
        "failed" => ("completed", "failure"),
        "canceled" => ("completed", "cancelled"),
        "skipped" => ("completed", "skipped"),
        "running" => ("in_progress", ""),
        "created" | "pending" | "preparing" | "canceling" | "manual" | "scheduled" | "waiting_for_callback" | "waiting_for_resource" => {
            (status, "")
        }
        _ => ("unknown", ""),
    }
}

fn parse_pipeline(value: &Value) -> Option<WorkflowRun> {
    let id = value.get("id")?.as_u64()?;
    let (status, conclusion) = actions_status(value.get("status")?.as_str()?);
    Some(WorkflowRun {
        id,
        provider: Some("gitlab".into()),
        number: id,
        attempt: 1,
        workflow_name: "GitLab CI".into(),
        workflow_id: 0,
        workflow_path: ".gitlab-ci.yml".into(),
        title: value
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map_or_else(|| format!("Pipeline #{id}"), str::to_owned),
        head_branch: text(value, "ref"),
        head_sha: text(value, "sha"),
        event: text(value, "source"),
        status: status.into(),
        conclusion: conclusion.into(),
        url: value.get("web_url").and_then(Value::as_str).unwrap_or("").to_owned(),
        created_at: text(value, "created_at"),
        started_at: value.get("started_at").and_then(Value::as_str).map(str::to_owned),
        duration_seconds: value.get("duration").and_then(Value::as_u64),
        updated_at: text(value, "updated_at"),
        actor: value.pointer("/user/username").and_then(Value::as_str).unwrap_or_default().to_owned(),
        pull_requests: Vec::new(),
    })
}

pub(crate) async fn actions_run(cwd: &Path, p: &ActionsRunParams) -> Result<ActionsRunResult> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let run_id = if p.run_id == 0 {
        let job_id = p.job_id.filter(|id| *id > 0).context("Choose a pipeline or job number.")?;
        let job = client.json(Method::GET, client.project_endpoint(&format!("jobs/{job_id}")), None).await?;
        job.pointer("/pipeline/id").and_then(Value::as_u64).context("GitLab returned no pipeline for this job.")?
    } else {
        p.run_id
    };
    ensure!(run_id > 0, "Choose a pipeline number.");
    let endpoint = format!("pipelines/{run_id}");
    let (pipeline, mut jobs, triggers) = tokio::try_join!(
        client.json(Method::GET, client.project_endpoint(&endpoint), None),
        pipeline_jobs(&client, client.project_endpoint(&format!("{endpoint}/jobs")), false),
        pipeline_jobs(&client, client.project_endpoint(&format!("{endpoint}/bridges")), true),
    )?;
    jobs.extend(triggers);
    let run = parse_pipeline(&pipeline).context("GitLab returned an invalid pipeline")?;
    let stage_order = match pipeline.get("iid").and_then(Value::as_u64) {
        Some(iid) if !jobs.is_empty() => match pipeline_stages(&client, iid).await {
            Ok(stages) => stages,
            Err(error) => {
                tracing::debug!(%error, "GitLab pipeline stage order unavailable");
                Vec::new()
            }
        },
        _ => Vec::new(),
    };
    Ok(ActionsRunResult { run, jobs, workflow_jobs: Vec::new(), stage_order, attempts: Vec::new() })
}

async fn pipeline_jobs(client: &ClientState, url: Url, trigger: bool) -> Result<Vec<WorkflowJob>> {
    let mut jobs = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for page in 1.. {
        let next = client.page(url.clone(), page, 100).await?;
        let before = jobs.len();
        jobs.extend(next.rows.iter().filter_map(|row| parse_job(row, trigger)).filter(|job| ids.insert(job.id)));
        if !next.has_more {
            break;
        }
        ensure!(jobs.len() > before, "GitLab returned a pipeline job page without any new jobs.");
    }
    Ok(jobs)
}

async fn pipeline_stages(client: &ClientState, iid: u64) -> Result<Vec<String>> {
    let url = client.remote.web_base.join("api/graphql")?;
    let mut stages = Vec::new();
    let mut cursor = None;
    loop {
        let value = client
            .json(
                Method::POST,
                url.clone(),
                Some(serde_json::json!({
                    "query": "query($path: ID!, $iid: ID!, $after: String) {
                project(fullPath: $path) { pipeline(iid: $iid) { stages(first: 100, after: $after) {
                    nodes { name } pageInfo { hasNextPage endCursor }
                } } }
            }",
                    "variables": { "path": client.remote.project_path, "iid": iid.to_string(), "after": cursor },
                })),
            )
            .await?;
        let connection = value.pointer("/data/project/pipeline/stages").context("GitLab returned no pipeline stages")?;
        let nodes = connection.get("nodes").and_then(Value::as_array).context("GitLab returned invalid pipeline stages")?;
        stages.extend(nodes.iter().filter_map(|node| node.get("name").and_then(Value::as_str).map(str::to_owned)));
        if connection.pointer("/pageInfo/hasNextPage").and_then(Value::as_bool) != Some(true) {
            return Ok(stages);
        }
        let next = connection.pointer("/pageInfo/endCursor").and_then(Value::as_str).context("GitLab returned no stage cursor")?;
        ensure!(cursor.as_deref() != Some(next), "GitLab repeated its stage cursor");
        cursor = Some(next.to_owned());
    }
}

fn parse_job(value: &Value, trigger: bool) -> Option<WorkflowJob> {
    let id = value.get("id")?.as_u64()?;
    let (status, conclusion) = actions_status(value.get("status")?.as_str()?);
    Some(WorkflowJob {
        id,
        name: text(value, "name"),
        status: status.into(),
        conclusion: conclusion.into(),
        started_at: value.get("started_at").and_then(Value::as_str).map(str::to_owned),
        completed_at: value.get("finished_at").and_then(Value::as_str).map(str::to_owned),
        url: text(value, "web_url"),
        labels: value
            .get("tag_list")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        steps: Vec::new(),
        stage: value.get("stage").and_then(Value::as_str).map(str::to_owned),
        allow_failure: value.get("allow_failure").and_then(Value::as_bool).unwrap_or_default(),
        trigger,
        downstream_url: value.pointer("/downstream_pipeline/web_url").and_then(Value::as_str).map(str::to_owned),
    })
}

pub(crate) async fn actions_log(cwd: &Path, p: &ActionsLogParams) -> Result<ActionsLogResult> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let job_id = p.job_id;
    ensure!(job_id > 0, "Choose a CI job.");
    let raw = client.trace(client.project_endpoint(&format!("jobs/{job_id}/trace"))).await?;
    let lines = raw.as_deref().unwrap_or_default().lines().collect::<Vec<_>>();
    let total_lines = lines.len() as u32;
    let limit = p.limit.clamp(1, 2000);
    let offset = if p.excerpt { total_lines.saturating_sub(limit) } else { p.offset.min(total_lines) };
    let selected = lines.into_iter().skip(offset as usize).take(limit as usize).map(str::to_owned).collect();
    Ok(ActionsLogResult { available: raw.is_some(), lines: selected, offset, total_lines, error_lines: Vec::new(), clipped: false })
}

pub(crate) async fn actions_action(cwd: &Path, p: &ActionsActionParams) -> Result<()> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let (endpoint, body) = match p.action {
        ActionsActionKind::Rerun | ActionsActionKind::RerunFailed => (format!("pipelines/{}/retry", p.run_id), None),
        ActionsActionKind::Cancel => (format!("pipelines/{}/cancel", p.run_id), None),
        ActionsActionKind::RerunJob => (format!("jobs/{}/retry", p.job_id.context("Choose a CI job to retry.")?), None),
    };
    client.json(Method::POST, client.project_endpoint(&endpoint), body).await?;
    Ok(())
}

fn is_gitlab_workflow(workflow: &str) -> bool {
    matches!(workflow, "0" | ".gitlab-ci.yml") || workflow.eq_ignore_ascii_case("gitlab ci")
}

pub(crate) async fn actions_dispatch(cwd: &Path, p: &ActionsDispatchParams) -> Result<()> {
    ensure!(is_gitlab_workflow(&p.workflow), "GitLab exposes one CI configuration: .gitlab-ci.yml.");
    ensure!(!p.git_ref.trim().is_empty(), "Choose a Git ref.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let variables = p.inputs.iter().map(|(key, value)| serde_json::json!({ "key": key, "value": value })).collect::<Vec<_>>();
    client
        .json(Method::POST, client.project_endpoint("pipeline"), Some(serde_json::json!({ "ref": p.git_ref, "variables": variables })))
        .await?;
    Ok(())
}

pub(crate) async fn actions_workflows(cwd: &Path) -> Result<ActionsWorkflowsResult> {
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let project = client.json(Method::GET, client.project_endpoint(""), None).await?;
    Ok(ActionsWorkflowsResult {
        workflows: vec![Workflow { id: 0, name: "GitLab CI".into(), path: ".gitlab-ci.yml".into(), state: "active".into() }],
        default_branch: text(&project, "default_branch"),
    })
}

pub(crate) async fn actions_workflow(cwd: &Path, p: &ActionsWorkflowParams) -> Result<ActionsWorkflowResult> {
    let _client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    Ok(ActionsWorkflowResult { dispatchable: is_gitlab_workflow(&p.workflow), inputs: Vec::new() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gitlab_credentials_from_the_helper() {
        assert_eq!(credential_password("protocol=https\nusername=oauth2\npassword=fixture-token\n"), Some("fixture-token"));
        assert_eq!(credential_password("protocol=https\nusername=oauth2\npassword=\n"), None);
    }

    #[test]
    fn maps_open_state_and_draft_titles() {
        assert_eq!(gitlab_state("open"), "opened");
        assert_eq!(gitlab_state("closed"), "closed");
        assert_eq!(draft_title_body("Draft: Fix tests"), Some("Fix tests"));
        assert_eq!(draft_title_body("[WIP] Fix tests"), Some("Fix tests"));
        assert_eq!(draft_title_body("Fix tests"), None);
    }

    #[test]
    fn routes_only_gitlab_dot_com_and_configured_instances() {
        let configured = "code.example.com\ngitlab.example.com";
        for url in ["https://github.com/team/repo.git", "git@github.example.com:team/repo.git", "https://gitlab.other.test/team/repo"] {
            let host = Remote::parse(url).unwrap().host;
            assert!(!is_gitlab_host(&host, configured));
        }
        for url in ["git@gitlab.com:team/repo.git", "https://code.example.com/team/tools/repo.git"] {
            let host = Remote::parse(url).unwrap().host;
            assert!(is_gitlab_host(&host, configured));
        }
    }

    #[test]
    fn parses_gitlab_https_and_ssh_nested_group_remotes() {
        let https = Remote::parse("https://gitlab.example.com/platform/tools/koko.git").unwrap();
        let ssh = Remote::parse("git@gitlab.example.com:platform/tools/koko.git").unwrap();
        assert_eq!(https, ssh);
        assert_eq!(https.host, "gitlab.example.com");
        assert_eq!(https.project_path, "platform/tools/koko");
        assert_eq!(https.project_id(), "platform%2Ftools%2Fkoko");
    }

    #[test]
    fn rejects_credentials_and_non_https_http_remotes() {
        assert!(Remote::parse("https://user:secret@gitlab.example.com/a/b.git").is_none());
        assert!(Remote::parse("http://gitlab.example.com/a/b.git").is_none());
        assert!(Remote::parse("https://gitlab.example.com/a/../b.git").is_none());
    }

    #[test]
    fn counts_hunk_lines_and_marks_omitted_diffs() {
        let file = parse_file(&serde_json::json!({
            "old_path": "old.rs", "new_path": "new.rs", "renamed_file": true,
            "diff": "--- a/old.rs\n+++ b/new.rs\n@@ -1,2 +1,3 @@\n context\n---old content\n+++new content\n+extra\n"
        }))
        .unwrap();
        assert_eq!((file.additions, file.deletions, file.patch_truncated), (2, 1, false));
        assert_eq!(file.old_path.as_deref(), Some("old.rs"));
        let omitted = parse_file(&serde_json::json!({"new_path": "large.txt", "diff": "", "collapsed": true})).unwrap();
        assert!(omitted.patch.is_empty() && omitted.patch_truncated);
    }

    #[test]
    fn only_active_gitlab_pipelines_produce_pending_checks() {
        for absent in [serde_json::json!({}), serde_json::json!({"head_pipeline": null}), serde_json::json!({"head_pipeline": {}})] {
            assert!(pipeline_check(&absent).is_none());
            assert!(pipeline_summary(absent.get("head_pipeline")).is_none());
        }
        for status in ["manual", "skipped", "success", "failed", "canceled"] {
            let detail = serde_json::json!({"head_pipeline": {"status": status}});
            assert_eq!(pipeline_check(&detail).unwrap().status, "COMPLETED");
            assert_eq!(pipeline_summary(detail.get("head_pipeline")).unwrap().pending, 0);
        }
        let active = serde_json::json!({"detailed_merge_status": "ci_still_running", "head_pipeline": {"status": "running"}});
        assert_eq!(pipeline_check(&active).unwrap().is_required, Some(true));
        assert_eq!(pipeline_summary(active.get("head_pipeline")).unwrap().pending, 1);
        assert_eq!(merge_state(&active).as_deref(), Some("BLOCKED"));
        assert_eq!(merge_state(&serde_json::json!({"detailed_merge_status": "conflict"})).as_deref(), Some("DIRTY"));
    }

    #[test]
    fn timeline_projects_gitlab_commits_notes_and_review_requests() {
        let remote = Remote::parse("https://gitlab.example.com/a/b.git").unwrap();
        let comment = serde_json::json!({
            "id": 10, "created_at": "2026-12-07T01:02:03Z",
            "author": {"username": "ana"}, "body": "Looks good"
        });
        let event = timeline_event(&remote, 7, &comment, false).unwrap();
        assert_eq!(event.kind, PrTimelineKind::Comment);
        assert_eq!(event.id, "10");
        assert_eq!(event.url.as_deref(), Some("https://gitlab.example.com/a/b/-/merge_requests/7#note_10"));
        let requested = serde_json::json!({
            "id": 11, "created_at": "2026-12-07T01:02:04Z", "system": true, "body": "requested review from @ana"
        });
        assert_eq!(timeline_event(&remote, 7, &requested, false).unwrap().kind, PrTimelineKind::ReviewRequested);
        let commit = serde_json::json!({
            "id": "abc", "created_at": "2026-12-06T01:02:03Z", "author_name": "Ana", "title": "Fix tests"
        });
        let event = timeline_event(&remote, 7, &commit, true).unwrap();
        assert_eq!((event.kind, event.sha.as_deref(), event.body.as_str()), (PrTimelineKind::Commit, Some("abc"), "Fix tests"));
    }

    #[test]
    fn maps_merge_request_and_pipeline_statuses() {
        let remote = Remote::parse("https://gitlab.com/a/b.git").unwrap();
        let mr = parse_mr(
            &remote,
            &serde_json::json!({
                "iid": 7, "title": "Improve", "web_url": "https://gitlab.com/a/b/-/merge_requests/7",
                "state": "opened", "source_branch": "feature", "target_branch": "main", "draft": true,
                "author": {"username": "ana", "avatar_url": "https://gitlab.com/uploads/ana.png"},
                "head_pipeline": {"status": "failed", "web_url": "https://gitlab.com/a/b/-/pipelines/8"}
            }),
        )
        .unwrap();
        assert_eq!(
            (mr.number, mr.state, mr.head, mr.base, mr.is_draft),
            (7, "OPEN".to_string(), "feature".to_string(), "main".to_string(), true)
        );
        assert_eq!(mr.checks_summary.unwrap().failed, 1);
        let pipeline = parse_pipeline(&serde_json::json!({
            "id": 35580, "iid": 22, "name": "Android release", "status": "success", "ref": "main", "sha": "abc", "source": "push",
            "started_at": "2026-12-07T01:02:03Z", "duration": 34
        }))
        .unwrap();
        assert_eq!(pipeline.id, 35580);
        assert_eq!(pipeline.title, "Android release");
        assert_eq!((pipeline.status.as_str(), pipeline.conclusion.as_str()), ("completed", "success"));
        assert_eq!(pipeline.duration_seconds, Some(34));
    }

    #[test]
    fn gitlab_actions_distinguish_running_manual_and_terminal_jobs() {
        for (raw, status, conclusion) in [
            ("running", "in_progress", ""),
            ("manual", "manual", ""),
            ("waiting_for_resource", "waiting_for_resource", ""),
            ("failed", "completed", "failure"),
            ("canceled", "completed", "cancelled"),
            ("skipped", "completed", "skipped"),
        ] {
            let job = parse_job(
                &serde_json::json!({
                    "id": 4, "name": "trigger", "stage": "deploy", "status": raw, "allow_failure": true,
                    "downstream_pipeline": {"web_url": "https://gitlab.com/a/b/-/pipelines/9"}
                }),
                true,
            )
            .unwrap();
            assert_eq!((job.status.as_str(), job.conclusion.as_str()), (status, conclusion));
            assert_eq!(job.stage.as_deref(), Some("deploy"));
            assert_eq!(job.downstream_url.as_deref(), Some("https://gitlab.com/a/b/-/pipelines/9"));
            assert!(job.trigger && job.allow_failure);
        }
    }
}
